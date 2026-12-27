import { describe, expect, test } from "bun:test";
import {
  App,
  ConfigService,
  ConsoleLogger,
  Controller,
  corsMiddleware,
  createConfigModule,
  createJsonSchemaValidator,
  createToken,
  Get,
  Inject,
  Module,
  rateLimitMiddleware,
  requestLoggerMiddleware,
  securityHeadersMiddleware,
  type ModwirePlugin,
} from "../../src/index.ts";

describe("Plugins, Config, Logging & Security Utilities", () => {
  test("plugins register providers, middleware, lifecycle hooks, and OpenAPI extensions", async () => {
    const PLUGIN_TOKEN = createToken<string>("PLUGIN_TOKEN");
    let closed = false;

    const myPlugin: ModwirePlugin = {
      name: "demo-plugin",
      providers: [{ provide: PLUGIN_TOKEN, useValue: "from-plugin" }],
      middleware: [
        async (_ctx, next) => {
          const res = await next();
          const headers = new Headers(res.headers);
          headers.set("x-plugin", "active");
          return new Response(res.body, { status: res.status, headers });
        },
      ],
      extendOpenApi(doc) {
        return {
          ...doc,
          info: { ...doc.info, description: "Extended by demo-plugin" },
        };
      },
      onClose() {
        closed = true;
      },
    };

    @Controller("/plugin")
    class PluginController {
      constructor(@Inject(PLUGIN_TOKEN) private readonly val: string) {}

      @Get("/")
      check() {
        return { val: this.val };
      }
    }

    @Module({ controllers: [PluginController] })
    class AppModule {}

    const app = new App({
      module: AppModule,
      plugins: [myPlugin],
      metadata: {
        version: 1,
        generatedAt: new Date().toISOString(),
        routes: [],
        schemas: {},
        diagnostics: [],
      },
      openapi: true,
    });
    await app.init();

    const res = await app.fetch(new Request("http://localhost/plugin"));
    expect(res.headers.get("x-plugin")).toBe("active");
    expect(await res.json()).toEqual({ val: "from-plugin" });

    expect(app.getOpenApiDocument().info.description).toBe(
      "Extended by demo-plugin",
    );

    await app.close();
    expect(closed).toBe(true);
  });

  test("createConfigModule validates and injects ConfigService", async () => {
    const configSchema = createJsonSchemaValidator<{ port: number; env: string }>({
      type: "object",
      properties: {
        port: { type: "integer" },
        env: { type: "string" },
      },
      required: ["port", "env"],
    });

    const ConfigModule = createConfigModule({
      values: { port: 8080, env: "production" },
      schema: configSchema,
    });

    @Controller("/cfg")
    class CfgController {
      constructor(private readonly cfg: ConfigService<{ port: number; env: string }>) {}

      @Get("/")
      show() {
        return {
          port: this.cfg.getOrThrow("port"),
          env: this.cfg.get("env"),
        };
      }
    }

    @Module({
      imports: [ConfigModule],
      controllers: [CfgController],
    })
    class AppModule {}

    const app = new App({ module: AppModule });
    await app.init();

    const res = await app.fetch(new Request("http://localhost/cfg"));
    expect(await res.json()).toEqual({ port: 8080, env: "production" });
  });

  test("ConsoleLogger, requestLoggerMiddleware, CORS, security headers, and rate limiting work together", async () => {
    const logs: string[] = [];
    const logger = new ConsoleLogger({
      level: "info",
      format: "json",
      sink: (line) => logs.push(line),
    });

    @Controller("/secure")
    class SecureController {
      @Get("/")
      index() {
        return { ok: true };
      }
    }

    @Module({ controllers: [SecureController] })
    class AppModule {}

    const app = new App({
      module: AppModule,
      middleware: [
        requestLoggerMiddleware(logger),
        corsMiddleware({
          origin: ["https://app.example.com"],
          credentials: true,
        }),
        securityHeadersMiddleware({ hstsMaxAge: 3600 }),
        rateLimitMiddleware({ max: 2, windowMs: 60_000 }),
      ],
    });
    await app.init();

    // Preflight OPTIONS
    const preflight = await app.fetch(
      new Request("http://localhost/secure", {
        method: "OPTIONS",
        headers: {
          origin: "https://app.example.com",
          "access-control-request-method": "GET",
          "access-control-request-headers": "authorization",
        },
      }),
    );
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("access-control-allow-origin")).toBe(
      "https://app.example.com",
    );
    expect(preflight.headers.get("access-control-allow-credentials")).toBe("true");

    // 1st & 2nd requests succeed with security + rate-limit headers
    const r1 = await app.fetch(
      new Request("http://localhost/secure", {
        headers: { origin: "https://app.example.com" },
      }),
    );
    expect(r1.status).toBe(200);
    expect(r1.headers.get("x-content-type-options")).toBe("nosniff");
    expect(r1.headers.get("x-frame-options")).toBe("DENY");
    expect(r1.headers.get("strict-transport-security")).toContain("max-age=3600");
    expect(r1.headers.get("x-ratelimit-remaining")).toBe("1");

    const r2 = await app.fetch(new Request("http://localhost/secure"));
    expect(r2.status).toBe(200);
    expect(r2.headers.get("x-ratelimit-remaining")).toBe("0");

    // 3rd request hits 429 Too Many Requests with Retry-After and X-RateLimit-* headers
    const r3 = await app.fetch(new Request("http://localhost/secure"));
    expect(r3.status).toBe(429);
    expect(r3.headers.get("retry-after")).toBeTruthy();
    expect(r3.headers.get("x-ratelimit-limit")).toBe("2");
    expect(r3.headers.get("x-ratelimit-remaining")).toBe("0");
    expect(r3.headers.get("x-ratelimit-reset")).toBeTruthy();
    expect((await r3.json() as { code: string }).code).toBe("TOO_MANY_REQUESTS");

    // Structured JSON logs recorded
    expect(logs.length).toBeGreaterThanOrEqual(3);
    const parsedLog = JSON.parse(logs[0]!) as { level: string; status: number };
    expect(parsedLog.level).toBe("info");
  });

  test("corsMiddleware refuses credentials: true without an explicit origin and never echoes untrusted origins", async () => {
    expect(() => corsMiddleware({ credentials: true })).toThrow(
      /credentials: true/,
    );
    expect(() => corsMiddleware({ origin: "*", credentials: true })).toThrow(
      /credentials: true/,
    );
    expect(() => corsMiddleware({ origin: ["*"], credentials: true })).toThrow(
      /credentials: true/,
    );
    expect(() => corsMiddleware({ origin: [], credentials: true })).toThrow(
      /credentials: true/,
    );

    @Controller("/cors-strict")
    class CorsStrictController {
      @Get("/")
      index() {
        return { ok: true };
      }
    }

    @Module({ controllers: [CorsStrictController] })
    class CorsStrictModule {}

    const app = new App({
      module: CorsStrictModule,
      middleware: [
        corsMiddleware({
          origin: "https://trusted.example",
          credentials: true,
        }),
      ],
    });
    await app.init();

    const evilRes = await app.fetch(
      new Request("http://localhost/cors-strict", {
        headers: { origin: "https://evil.example" },
      }),
    );
    expect(evilRes.headers.get("access-control-allow-origin")).toBeNull();
    expect(evilRes.headers.get("access-control-allow-credentials")).toBeNull();

    const trustedRes = await app.fetch(
      new Request("http://localhost/cors-strict", {
        headers: { origin: "https://trusted.example" },
      }),
    );
    expect(trustedRes.headers.get("access-control-allow-origin")).toBe(
      "https://trusted.example",
    );
    expect(trustedRes.headers.get("access-control-allow-credentials")).toBe(
      "true",
    );

    await app.close();
  });

  test("rateLimitMiddleware ignores spoofed X-Forwarded-For by default, isolates by socket remoteAddress, and supports trustProxy: true", async () => {
    @Controller("/rl")
    class RlController {
      @Get("/")
      index() {
        return { ok: true };
      }
    }

    @Module({ controllers: [RlController] })
    class RlModule {}

    // Default (trustProxy: false) -> uses remoteAddress, ignores X-Forwarded-For spoofing
    const strictApp = new App({
      module: RlModule,
      middleware: [rateLimitMiddleware({ max: 1, windowMs: 60_000 })],
    });
    await strictApp.init();

    const first = await strictApp.fetch(
      new Request("http://localhost/rl", {
        headers: { "x-forwarded-for": "1.1.1.1" },
      }),
      { remoteAddress: "10.0.0.1" },
    );
    expect(first.status).toBe(200);

    // Same socket IP spoofing a different X-Forwarded-For -> still 429!
    const spoofed = await strictApp.fetch(
      new Request("http://localhost/rl", {
        headers: { "x-forwarded-for": "2.2.2.2" },
      }),
      { remoteAddress: "10.0.0.1" },
    );
    expect(spoofed.status).toBe(429);
    expect(spoofed.headers.get("retry-after")).toBeTruthy();
    expect(spoofed.headers.get("x-ratelimit-remaining")).toBe("0");

    // Different socket IP -> separate bucket, succeeds!
    const otherClient = await strictApp.fetch(
      new Request("http://localhost/rl"),
      { remoteAddress: "10.0.0.2" },
    );
    expect(otherClient.status).toBe(200);
    await strictApp.close();

    // trustProxy: true -> keys by X-Forwarded-For
    const proxyApp = new App({
      module: RlModule,
      middleware: [
        rateLimitMiddleware({ max: 1, windowMs: 60_000, trustProxy: true }),
      ],
    });
    await proxyApp.init();

    const p1 = await proxyApp.fetch(
      new Request("http://localhost/rl", {
        headers: { "x-forwarded-for": "203.0.113.10, 10.0.0.1" },
      }),
      { remoteAddress: "10.0.0.1" },
    );
    expect(p1.status).toBe(200);

    const p2 = await proxyApp.fetch(
      new Request("http://localhost/rl", {
        headers: { "x-forwarded-for": "203.0.113.20, 10.0.0.1" },
      }),
      { remoteAddress: "10.0.0.1" },
    );
    expect(p2.status).toBe(200);

    const p1Again = await proxyApp.fetch(
      new Request("http://localhost/rl", {
        headers: { "x-forwarded-for": "203.0.113.10" },
      }),
      { remoteAddress: "10.0.0.1" },
    );
    expect(p1Again.status).toBe(429);
    await proxyApp.close();
  });
});
