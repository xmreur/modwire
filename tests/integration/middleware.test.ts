import { describe, expect, test } from "bun:test";
import {
  App,
  Controller,
  Ctx,
  DependencyResolutionError,
  Get,
  Injectable,
  Module,
  UnauthorizedError,
  UseMiddleware,
  type Middleware,
  type ModwireMiddleware,
  type NextFunction,
  type RequestContext,
} from "../../src/index.ts";

describe("Enhanced Middleware Registration (Class DI & Route-Level)", () => {
  test("supports class-based DI middleware and route-level @UseMiddleware in App -> Module -> Controller -> Route -> Handler order", async () => {
    const trace: string[] = [];
    let reqCounter = 0;

    @Injectable()
    class AuthService {
      isValid(token: string | null): boolean {
        return token === "Bearer ok";
      }
    }

    @Injectable({ scope: "request" })
    class RequestTracker {
      readonly id = ++reqCounter;
    }

    @Injectable()
    class AuthMiddleware implements ModwireMiddleware {
      constructor(private readonly auth: AuthService) {}

      async use(ctx: RequestContext, next: NextFunction): Promise<Response> {
        trace.push("route:auth");
        if (!this.auth.isValid(ctx.headers.get("authorization"))) {
          throw new UnauthorizedError("Invalid token");
        }
        return next();
      }
    }

    @Injectable({ scope: "request" })
    class TrackingMiddleware implements ModwireMiddleware {
      constructor(private readonly tracker: RequestTracker) {}

      async use(ctx: RequestContext, next: NextFunction): Promise<Response> {
        trace.push(`ctrl:track#${this.tracker.id}`);
        ctx.setHeader("x-track-id", String(this.tracker.id));
        return next();
      }
    }

    const appMw: Middleware = async (_ctx, next) => {
      trace.push("app");
      return next();
    };
    const modMw: Middleware = async (_ctx, next) => {
      trace.push("mod");
      return next();
    };

    @UseMiddleware(TrackingMiddleware)
    @Controller("/items")
    class ItemsController {
      @Get("/public")
      publicRoute() {
        trace.push("handler:public");
        return { public: true };
      }

      @Get("/private")
      @UseMiddleware(AuthMiddleware)
      privateRoute() {
        trace.push("handler:private");
        return { secret: true };
      }
    }

    @Module({
      providers: [AuthService, RequestTracker],
      controllers: [ItemsController],
      middleware: [modMw],
    })
    class AppModule {}

    const app = new App({
      module: AppModule,
      middleware: [appMw],
    });
    await app.init();

    // 1. Public route skips route-level AuthMiddleware
    const pubRes = await app.fetch(new Request("http://localhost/items/public"));
    expect(pubRes.status).toBe(200);
    expect(pubRes.headers.get("x-track-id")).toBe("1");
    expect(trace).toEqual(["app", "mod", "ctrl:track#1", "handler:public"]);

    // 2. Private route runs AuthMiddleware and rejects missing token with 401
    trace.length = 0;
    const unauthRes = await app.fetch(
      new Request("http://localhost/items/private"),
    );
    expect(unauthRes.status).toBe(401);
    expect(trace).toEqual(["app", "mod", "ctrl:track#2", "route:auth"]);

    // 3. Private route with valid token executes full chain with fresh request-scoped middleware
    trace.length = 0;
    const okRes = await app.fetch(
      new Request("http://localhost/items/private", {
        headers: { authorization: "Bearer ok" },
      }),
    );
    expect(okRes.status).toBe(200);
    expect(okRes.headers.get("x-track-id")).toBe("3");
    expect(await okRes.json()).toEqual({ secret: true });
    expect(trace).toEqual([
      "app",
      "mod",
      "ctrl:track#3",
      "route:auth",
      "handler:private",
    ]);

    await app.close();
  });

  test("validates class middleware dependencies at app.init()", async () => {
    @Injectable()
    class MissingService {}

    @Injectable()
    class BrokenMiddleware implements ModwireMiddleware {
      constructor(public readonly missing: MissingService) {}
      use(_ctx: RequestContext, next: NextFunction) {
        return next();
      }
    }

    @Controller("/broken")
    class BrokenController {
      @Get("/")
      @UseMiddleware(BrokenMiddleware)
      index() {
        return { ok: true };
      }
    }

    @Module({ controllers: [BrokenController] })
    class BrokenModule {}

    const app = new App({ module: BrokenModule });
    await expect(app.init()).rejects.toThrow(DependencyResolutionError);
  });

  test("ctx.set() attaches custom properties directly onto ctx and rejects protected keys", async () => {
    const setUserMw: Middleware = async (ctx, next) => {
      ctx.set("authUser", { id: "u1", role: "admin" });
      ctx.set("tenantId", "acme");
      return next();
    };

    const badOverwriteMw: Middleware = async (ctx, next) => {
      // Runtime guard even if bypassed with `as never`
      ctx.set("request" as never, "hijacked");
      return next();
    };

    @Controller("/ctx-ext")
    class CtxExtController {
      @Get("/ok")
      @UseMiddleware(setUserMw)
      ok(@Ctx() ctx: RequestContext) {
        return {
          viaProp: (ctx as unknown as Record<string, unknown>).authUser,
          viaGet: ctx.get<string>("tenantId"),
        };
      }

      @Get("/bad")
      @UseMiddleware(badOverwriteMw)
      bad() {
        return { ok: true };
      }
    }

    @Module({ controllers: [CtxExtController] })
    class CtxExtModule {}

    const app = new App({ module: CtxExtModule, includeErrorDetails: true });
    await app.init();

    const okRes = await app.fetch(new Request("http://localhost/ctx-ext/ok"));
    expect(okRes.status).toBe(200);
    expect(await okRes.json()).toEqual({
      viaProp: { id: "u1", role: "admin" },
      viaGet: "acme",
    });

    const badRes = await app.fetch(new Request("http://localhost/ctx-ext/bad"));
    expect(badRes.status).toBe(500);
    const badBody = (await badRes.json()) as {
      details?: { message?: string };
    };
    expect(badBody.details?.message).toContain(
      'Cannot overwrite protected RequestContext property "request"',
    );

    await app.close();
  });
});
