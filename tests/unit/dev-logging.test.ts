import { describe, expect, test } from "bun:test";
import {
  App,
  Controller,
  formatStartupBanner,
  Get,
  Module,
  TooManyRequestsError,
} from "../../src/index.ts";

describe("Built-in Dev Server Logging", () => {
  test("logs successful, 404, 429, and 500 responses when logging is enabled", async () => {
    const lines: string[] = [];

    @Controller("/demo")
    class DemoController {
      @Get("/ok")
      ok() {
        return { ok: true };
      }

      @Get("/rate")
      rate() {
        throw new TooManyRequestsError("Slow down");
      }

      @Get("/boom")
      boom() {
        throw new Error("Unexpected failure");
      }
    }

    @Module({ controllers: [DemoController] })
    class DemoModule {}

    const app = new App({
      module: DemoModule,
      logging: {
        enabled: true,
        format: "json",
        ignorePaths: ["/demo/ignored"],
        sink: (line) => lines.push(line),
      },
    });
    await app.init();

    await app.fetch(new Request("http://localhost/demo/ok"));
    await app.fetch(new Request("http://localhost/demo/rate"));
    await app.fetch(new Request("http://localhost/demo/boom"));
    await app.fetch(new Request("http://localhost/does-not-exist"));
    await app.fetch(new Request("http://localhost/demo/ignored"));

    expect(lines).toHaveLength(4);

    const parsed = lines.map(
      (l) =>
        JSON.parse(l) as {
          method: string;
          path: string;
          status: number;
          error?: { code: string; message: string };
        },
    );

    expect(parsed[0]).toMatchObject({ method: "GET", path: "/demo/ok", status: 200 });
    expect(parsed[1]).toMatchObject({
      method: "GET",
      path: "/demo/rate",
      status: 429,
      error: { code: "TOO_MANY_REQUESTS", message: "Slow down" },
    });
    expect(parsed[2]).toMatchObject({
      method: "GET",
      path: "/demo/boom",
      status: 500,
      error: { code: "Error", message: "Unexpected failure" },
    });
    expect(parsed[3]).toMatchObject({
      method: "GET",
      path: "/does-not-exist",
      status: 404,
      error: { code: "NOT_FOUND" },
    });

    await app.close();
  });

  test("auto-enables logging when MODWIRE_DEV=1 and respects logging: false", async () => {
    @Controller("/ping")
    class PingController {
      @Get("/")
      ping() {
        return "pong";
      }
    }

    @Module({ controllers: [PingController] })
    class PingModule {}

    const prev = process.env.MODWIRE_DEV;
    try {
      process.env.MODWIRE_DEV = "1";
      const devApp = new App({ module: PingModule });
      expect(devApp.isLoggingEnabled()).toBe(true);

      const silentApp = new App({ module: PingModule, logging: false });
      expect(silentApp.isLoggingEnabled()).toBe(false);
    } finally {
      if (prev === undefined) delete process.env.MODWIRE_DEV;
      else process.env.MODWIRE_DEV = prev;
    }
  });

  test("formatStartupBanner renders server URL, OpenAPI URL, and route table", () => {
    const prevNoColor = process.env.NO_COLOR;
    try {
      process.env.NO_COLOR = "1";
      const banner = formatStartupBanner({
        url: "http://127.0.0.1:3000/",
        openApiPath: "/openapi.json",
        bootMs: 12,
        routes: [
          {
            method: "GET",
            path: "/api/v1/tasks",
            controller: "TasksController",
            handler: "findAll",
            scope: "singleton",
            module: "TasksModule",
          },
        ],
      });
      expect(banner).toContain("Modwire ready in 12ms");
      expect(banner).toContain("http://127.0.0.1:3000");
      expect(banner).toContain("http://127.0.0.1:3000/openapi.json");
      expect(banner).toContain("/api/v1/tasks");
      expect(banner).toContain("TasksController.findAll");
    } finally {
      if (prevNoColor === undefined) delete process.env.NO_COLOR;
      else process.env.NO_COLOR = prevNoColor;
    }
  });
});
