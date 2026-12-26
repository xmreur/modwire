import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  App,
  Controller,
  Get,
  Injectable,
  Module,
  ModwireFactory,
  type ExtractedAppMetadata,
  type ModwireMiddleware,
  type NextFunction,
  type RequestContext,
} from "../../src/index.ts";

describe("NestJS-style Automatic Bootstrap (ModwireFactory & app.listen)", () => {
  test("ModwireFactory.create supports fluent setGlobalPrefix, enableCors, enableSecurityHeaders, class use(), and built-in Scalar /docs", async () => {
    @Injectable()
    class TagMiddleware implements ModwireMiddleware {
      async use(_ctx: RequestContext, next: NextFunction): Promise<Response> {
        const res = await next();
        const headers = new Headers(res.headers);
        headers.set("x-boot-mw", "ok");
        return new Response(res.body, { status: res.status, headers });
      }
    }

    @Controller("/ping")
    class PingController {
      @Get("/")
      ping() {
        return { pong: true };
      }
    }

    @Module({ controllers: [PingController] })
    class AppModule {}

    const metadata: ExtractedAppMetadata = {
      version: 1,
      generatedAt: new Date().toISOString(),
      routes: [],
      schemas: {},
      diagnostics: [],
    };

    const app = await ModwireFactory.create(AppModule, {
      metadata,
      openapi: {
        title: "Bootstrap API",
        version: "1.0.0",
        docs: true,
      },
    });

    app.setGlobalPrefix("/api/v1");
    app.enableCors();
    app.enableSecurityHeaders();
    app.use(TagMiddleware);

    // Global prefix applied to controller routes
    const pingRes = await app.fetch(new Request("http://localhost/api/v1/ping"));
    expect(pingRes.status).toBe(200);
    expect(await pingRes.json()).toEqual({ pong: true });
    expect(pingRes.headers.get("access-control-allow-origin")).toBe("*");
    expect(pingRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(pingRes.headers.get("x-boot-mw")).toBe("ok");

    // OpenAPI spec & Scalar docs served at root with app middleware (CORS) applied
    const specRes = await app.fetch(new Request("http://localhost/openapi.json"));
    expect(specRes.status).toBe(200);
    expect(specRes.headers.get("access-control-allow-origin")).toBe("*");
    expect((await specRes.json() as { info: { title: string } }).info.title).toBe(
      "Bootstrap API",
    );

    const docsRes = await app.fetch(new Request("http://localhost/docs"));
    expect(docsRes.status).toBe(200);
    expect(docsRes.headers.get("content-type")).toContain("text/html");
    const html = await docsRes.text();
    expect(html).toContain("@scalar/api-reference");
    expect(html).toContain('data-url="/openapi.json"');

    await app.close();
  });

  test("auto-loads metadata from MODWIRE_METADATA_PATH and serves live traffic via app.listen(0)", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "modwire-boot-test-"));
    const metaPath = path.join(tmpDir, "metadata.json");
    const prevEnv = process.env.MODWIRE_METADATA_PATH;

    try {
      const metadata: ExtractedAppMetadata = {
        version: 1,
        generatedAt: new Date().toISOString(),
        routes: [],
        schemas: {},
        diagnostics: [],
      };
      await writeFile(metaPath, JSON.stringify(metadata), "utf8");
      process.env.MODWIRE_METADATA_PATH = metaPath;

      @Controller("/hello")
      class HelloController {
        @Get("/")
        hello() {
          return { message: "hi" };
        }
      }

      @Module({ controllers: [HelloController] })
      class AppModule {}

      const app = await App.create(AppModule, {
        openapi: { title: "Auto-Loaded API", version: "1.0.0", docs: "/reference" },
      });

      const handle = await app.listen({
        port: 0,
        gracefulShutdown: false,
        banner: false,
      });

      const res = await fetch(`${handle.url}hello`);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ message: "hi" });

      const specRes = await fetch(`${handle.url}openapi.json`);
      expect(specRes.status).toBe(200);

      const docsRes = await fetch(`${handle.url}reference`);
      expect(docsRes.status).toBe(200);
      expect(await docsRes.text()).toContain("@scalar/api-reference");

      // app.close() stops the active server cleanly
      await app.close();
    } finally {
      if (prevEnv === undefined) delete process.env.MODWIRE_METADATA_PATH;
      else process.env.MODWIRE_METADATA_PATH = prevEnv;
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});
