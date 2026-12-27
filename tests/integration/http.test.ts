import { describe, expect, test } from "bun:test";
import {
  App,
  AppError,
  Body,
  BodyLimit,
  Controller,
  Cookies,
  Ctx,
  Delete,
  Get,
  Head,
  Header,
  Headers,
  HttpCode,
  Injectable,
  Module,
  NotFoundError,
  Options,
  Param,
  Patch,
  Post,
  Put,
  Query,
  Req,
  RequestContext,
  UseMiddleware,
  type Middleware,
} from "../../src/index.ts";

class InsufficientBalanceError extends AppError {
  static override readonly defaultStatus = 402;
  static override readonly defaultCode = "INSUFFICIENT_BALANCE";
}

describe("HTTP Execution Integration (app.fetch)", () => {
  test("supports multi-module prefixes, all HTTP methods, parameter decorators, and response types", async () => {
    @Injectable()
    class UsersStore {
      private readonly items = new Map<string, { id: string; name: string }>([
        ["1", { id: "1", name: "Alice" }],
      ]);

      list() {
        return [...this.items.values()];
      }
      find(id: string) {
        return this.items.get(id);
      }
      create(name: string) {
        const id = String(this.items.size + 1);
        const user = { id, name };
        this.items.set(id, user);
        return user;
      }
      update(id: string, name: string) {
        const user = { id, name };
        this.items.set(id, user);
        return user;
      }
      remove(id: string) {
        this.items.delete(id);
      }
    }

    @Controller("/users")
    class UsersController {
      constructor(private readonly store: UsersStore) {}

      @Get("/")
      @Header("X-Resource", "users")
      findAll(@Query("tag") tag?: string | string[]) {
        return { users: this.store.list(), tag };
      }

      @Get("/:id")
      findOne(@Param("id") id: string) {
        const user = this.store.find(id);
        if (!user) throw new NotFoundError(`User ${id} not found`);
        return user;
      }

      @Post("/")
      @HttpCode(201)
      create(
        @Body() body: { name: string },
        @Headers("x-client") client?: string,
        @Cookies("session") session?: string,
      ) {
        return {
          user: this.store.create(body.name),
          client,
          session,
        };
      }

      @Put("/:id")
      replace(@Param("id") id: string, @Body() body: { name: string }) {
        return this.store.update(id, body.name);
      }

      @Patch("/:id")
      patch(@Param("id") id: string, @Body() body: { name: string }) {
        return this.store.update(id, body.name);
      }

      @Delete("/:id")
      remove(@Param("id") id: string) {
        this.store.remove(id);
        return undefined; // -> 204
      }

      @Options("/")
      options() {
        return "OK";
      }

      @Head("/ping")
      @Header("X-Ping", "pong")
      ping() {
        return "ignored-body";
      }

      @Get("/stream")
      stream() {
        return new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode("chunk-1"));
            controller.enqueue(new TextEncoder().encode("-chunk-2"));
            controller.close();
          },
        });
      }

      @Get("/custom-response")
      custom(@Ctx() ctx: RequestContext, @Req() req: Request) {
        ctx.setCookie("sid", "abc123", { httpOnly: true, path: "/" });
        ctx.setCookie("prefs", "dark", { path: "/" });
        return new Response(`url:${new URL(req.url).pathname}`, { status: 202 });
      }
    }

    @Module({
      controllers: [UsersController],
      providers: [UsersStore],
    })
    class UsersModule {}

    @Module({
      prefix: "/api/v1",
      imports: [UsersModule],
    })
    class AppModule {}

    const app = new App({ module: AppModule });
    await app.init();

    // GET list + repeated query params + @Header
    const listRes = await app.fetch(
      new Request("http://localhost/api/v1/users?tag=a&tag=b"),
    );
    expect(listRes.status).toBe(200);
    expect(listRes.headers.get("x-resource")).toBe("users");
    expect(await listRes.json()).toEqual({
      users: [{ id: "1", name: "Alice" }],
      tag: ["a", "b"],
    });

    // HEAD fallback to GET strips body but preserves headers
    const headFallback = await app.fetch(
      new Request("http://localhost/api/v1/users", { method: "HEAD" }),
    );
    expect(headFallback.status).toBe(200);
    expect(headFallback.headers.get("x-resource")).toBe("users");
    expect(await headFallback.text()).toBe("");

    // Explicit HEAD route
    const headExplicit = await app.fetch(
      new Request("http://localhost/api/v1/users/ping", { method: "HEAD" }),
    );
    expect(headExplicit.status).toBe(200);
    expect(headExplicit.headers.get("x-ping")).toBe("pong");
    expect(await headExplicit.text()).toBe("");

    // POST with JSON body, header, cookie, and @HttpCode(201)
    const createRes = await app.fetch(
      new Request("http://localhost/api/v1/users", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-client": "cli",
          cookie: "session=xyz; theme=dark",
        },
        body: JSON.stringify({ name: "Bob" }),
      }),
    );
    expect(createRes.status).toBe(201);
    expect(await createRes.json()).toEqual({
      user: { id: "2", name: "Bob" },
      client: "cli",
      session: "xyz",
    });

    // PUT & PATCH
    const putRes = await app.fetch(
      new Request("http://localhost/api/v1/users/2", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "Bobby" }),
      }),
    );
    expect(await putRes.json()).toEqual({ id: "2", name: "Bobby" });

    const patchRes = await app.fetch(
      new Request("http://localhost/api/v1/users/2", {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "Robert" }),
      }),
    );
    expect(await patchRes.json()).toEqual({ id: "2", name: "Robert" });

    // DELETE -> 204
    const delRes = await app.fetch(
      new Request("http://localhost/api/v1/users/2", { method: "DELETE" }),
    );
    expect(delRes.status).toBe(204);

    // OPTIONS -> plain string
    const optRes = await app.fetch(
      new Request("http://localhost/api/v1/users", { method: "OPTIONS" }),
    );
    expect(optRes.status).toBe(200);
    expect(optRes.headers.get("content-type")).toContain("text/plain");
    expect(await optRes.text()).toBe("OK");

    // ReadableStream response
    const streamRes = await app.fetch(
      new Request("http://localhost/api/v1/users/stream"),
    );
    expect(await streamRes.text()).toBe("chunk-1-chunk-2");

    // Raw Response + multiple ctx.setCookie headers preserved separately
    const customRes = await app.fetch(
      new Request("http://localhost/api/v1/users/custom-response"),
    );
    expect(customRes.status).toBe(202);
    const setCookies = customRes.headers.getSetCookie();
    expect(setCookies).toHaveLength(2);
    expect(setCookies[0]).toContain("sid=abc123");
    expect(setCookies[0]).toContain("HttpOnly");
    expect(setCookies[1]).toContain("prefs=dark");
    expect(await customRes.text()).toBe("url:/api/v1/users/custom-response");

    // 404 Not Found
    const notFound = await app.fetch(
      new Request("http://localhost/api/v1/users/999"),
    );
    expect(notFound.status).toBe(404);
    expect(await notFound.json()).toEqual({
      status: 404,
      code: "NOT_FOUND",
      message: "User 999 not found",
      details: null,
    });

    // 405 Method Not Allowed with Allow header
    const notAllowed = await app.fetch(
      new Request("http://localhost/api/v1/users", { method: "DELETE" }),
    );
    expect(notAllowed.status).toBe(405);
    expect(notAllowed.headers.get("allow")).toContain("GET");
    expect(notAllowed.headers.get("allow")).toContain("POST");

    // Invalid JSON -> 400 INVALID_JSON
    const badJson = await app.fetch(
      new Request("http://localhost/api/v1/users", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{not-json",
      }),
    );
    expect(badJson.status).toBe(400);
    expect((await badJson.json() as { code: string }).code).toBe("INVALID_JSON");

    await app.close();
  });

  test("executes middleware in strict App -> Module -> Controller -> Handler order and guards double next()", async () => {
    const trace: string[] = [];

    const mkMw = (name: string): Middleware => async (_ctx, next) => {
      trace.push(`before:${name}`);
      const res = await next();
      trace.push(`after:${name}`);
      const headers = new globalThis.Headers(res.headers);
      headers.set(`x-${name}`, "1");
      return new Response(res.body, { status: res.status, headers });
    };

    const doubleNextMw: Middleware = async (_ctx, next) => {
      await next();
      return next();
    };

    @UseMiddleware(mkMw("ctrl"))
    @Controller("/order")
    class OrderController {
      @Get("/")
      index() {
        trace.push("handler");
        return { ok: true };
      }
    }

    @UseMiddleware(doubleNextMw)
    @Controller("/double")
    class DoubleNextController {
      @Get("/")
      index() {
        return { ok: true };
      }
    }

    @Module({
      controllers: [OrderController, DoubleNextController],
      middleware: [mkMw("child-mod")],
    })
    class ChildModule {}

    @Module({
      imports: [ChildModule],
      middleware: [mkMw("root-mod")],
    })
    class RootModule {}

    const app = new App({
      module: RootModule,
      middleware: [mkMw("app")],
    });
    await app.init();

    const res = await app.fetch(new Request("http://localhost/order"));
    expect(res.status).toBe(200);
    expect(trace).toEqual([
      "before:app",
      "before:root-mod",
      "before:child-mod",
      "before:ctrl",
      "handler",
      "after:ctrl",
      "after:child-mod",
      "after:root-mod",
      "after:app",
    ]);
    expect(res.headers.get("x-app")).toBe("1");
    expect(res.headers.get("x-ctrl")).toBe("1");

    const doubleRes = await app.fetch(new Request("http://localhost/double"));
    expect(doubleRes.status).toBe(500);
    expect((await doubleRes.json() as { code: string }).code).toBe(
      "MIDDLEWARE_NEXT_CALLED_TWICE",
    );
  });

  test("isolates request-scoped providers across concurrent HTTP requests", async () => {
    let seq = 0;

    @Injectable({ scope: "request" })
    class RequestTracker {
      readonly id = ++seq;
      value = "";
    }

    @Controller("/concurrent")
    class ConcurrentController {
      constructor(private readonly tracker: RequestTracker) {}

      @Get("/:name")
      async handle(@Param("name") name: string) {
        this.tracker.value = name;
        // Yield to event loop so concurrent requests interleave
        await Bun.sleep(15);
        return { id: this.tracker.id, value: this.tracker.value };
      }
    }

    @Module({
      providers: [RequestTracker],
      controllers: [ConcurrentController],
    })
    class AppModule {}

    const app = new App({ module: AppModule });
    await app.init();

    const [resA, resB] = await Promise.all([
      app.fetch(new Request("http://localhost/concurrent/alice")),
      app.fetch(new Request("http://localhost/concurrent/bob")),
    ]);

    const bodyA = (await resA.json()) as { id: number; value: string };
    const bodyB = (await resB.json()) as { id: number; value: string };

    expect(bodyA.value).toBe("alice");
    expect(bodyB.value).toBe("bob");
    expect(bodyA.id).not.toBe(bodyB.id);
  });

  test("invokes onModuleDestroy() in reverse creation order for request-scoped providers and controllers on both success and error paths", async () => {
    const events: string[] = [];

    @Injectable({ scope: "request" })
    class ReqResourceA {
      onModuleDestroy() {
        events.push("destroy:A");
      }
    }

    @Injectable({ scope: "request" })
    class ReqResourceB {
      constructor(readonly a: ReqResourceA) {}
      onModuleDestroy() {
        events.push("destroy:B");
      }
    }

    @Controller("/req-destroy")
    class ReqDestroyController {
      constructor(readonly b: ReqResourceB) {}

      onModuleDestroy() {
        events.push("destroy:Controller");
      }

      @Get("/ok")
      ok() {
        events.push("handler:ok");
        return { ok: true };
      }

      @Get("/fail")
      fail() {
        events.push("handler:fail");
        throw new Error("boom");
      }
    }

    @Module({
      providers: [ReqResourceA, ReqResourceB],
      controllers: [ReqDestroyController],
    })
    class ReqDestroyModule {}

    const app = new App({ module: ReqDestroyModule });
    await app.init();

    // Success path
    const okRes = await app.fetch(new Request("http://localhost/req-destroy/ok"));
    expect(okRes.status).toBe(200);
    expect(events).toEqual([
      "handler:ok",
      "destroy:Controller",
      "destroy:B",
      "destroy:A",
    ]);

    // Error path still cleans up all request-scoped instances
    events.length = 0;
    const failRes = await app.fetch(
      new Request("http://localhost/req-destroy/fail"),
    );
    expect(failRes.status).toBe(500);
    expect(events).toEqual([
      "handler:fail",
      "destroy:Controller",
      "destroy:B",
      "destroy:A",
    ]);

    await app.close();
  });

  test("handles AppError, masks unexpected errors by default, and supports custom errorHandler", async () => {
    @Controller("/errors")
    class ErrorsController {
      @Get("/domain")
      domain() {
        throw new InsufficientBalanceError("Need more credits", {
          details: { required: 10 },
        });
      }

      @Get("/crash")
      crash() {
        throw new Error("Sensitive database password");
      }
    }

    @Module({ controllers: [ErrorsController] })
    class AppModule {}

    const app = new App({ module: AppModule });
    await app.init();

    const domainRes = await app.fetch(new Request("http://localhost/errors/domain"));
    expect(domainRes.status).toBe(402);
    expect(await domainRes.json()).toEqual({
      status: 402,
      code: "INSUFFICIENT_BALANCE",
      message: "Need more credits",
      details: { required: 10 },
    });

    const crashRes = await app.fetch(new Request("http://localhost/errors/crash"));
    expect(crashRes.status).toBe(500);
    expect(await crashRes.json()).toEqual({
      status: 500,
      code: "INTERNAL_SERVER_ERROR",
      message: "Internal server error",
      details: null,
    });

    const customApp = new App({
      module: AppModule,
      errorHandler: (err) =>
        new Response(JSON.stringify({ custom: true, err: String(err) }), {
          status: 503,
        }),
    });
    await customApp.init();
    const customRes = await customApp.fetch(
      new Request("http://localhost/errors/crash"),
    );
    expect(customRes.status).toBe(503);
    expect((await customRes.json() as { custom: boolean }).custom).toBe(true);
  });

  test("enforces maxBodyBytes across JSON, multipart, and chunked streams with 413 PAYLOAD_TOO_LARGE, and supports ctx.bodyStream()", async () => {
    @Controller("/upload")
    class UploadController {
      @Post("/json")
      json(@Body() body: unknown) {
        return { received: body };
      }

      @Post("/text")
      text(@Body() body: string) {
        return { length: body.length };
      }

      @Post("/multipart")
      multipart(@Body() body: FormData) {
        return { field: body.get("name") };
      }

      @BodyLimit(512)
      @Post("/decorated-limit")
      decoratedLimit(@Body() body: string) {
        return { length: body.length };
      }

      @Post("/large-override")
      async largeOverride(@Ctx() ctx: RequestContext) {
        const text = await ctx.body<string>({ maxBodyBytes: 512 });
        return { length: text.length };
      }

      @Post("/stream")
      async stream(@Ctx() ctx: RequestContext) {
        const bodyStream = ctx.bodyStream();
        let total = 0;
        if (bodyStream) {
          const reader = bodyStream.getReader();
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            total += value.byteLength;
          }
        }
        return { streamedBytes: total };
      }
    }

    @Module({ controllers: [UploadController] })
    class UploadModule {}

    const app = new App({ module: UploadModule, maxBodyBytes: 64 });
    await app.init();

    // 1. Within limit succeeds
    const okRes = await app.fetch(
      new Request("http://localhost/upload/json", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ok: true }),
      }),
    );
    expect(okRes.status).toBe(200);
    expect(await okRes.json()).toEqual({ received: { ok: true } });

    // 2. Declared Content-Length over limit -> 413 immediately
    const overDeclared = await app.fetch(
      new Request("http://localhost/upload/json", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "content-length": "999999",
        },
        body: JSON.stringify({ ok: true }),
      }),
    );
    expect(overDeclared.status).toBe(413);
    expect(((await overDeclared.json()) as { code: string }).code).toBe(
      "PAYLOAD_TOO_LARGE",
    );

    // 3. Streaming body WITHOUT Content-Length cancels early on overflow -> 413
    let chunksPulled = 0;
    const hugeStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        chunksPulled++;
        controller.enqueue(new Uint8Array(40).fill(97)); // 'a' * 40 per chunk
        if (chunksPulled >= 100) {
          controller.close();
        }
      },
    });
    const overStream = await app.fetch(
      new Request("http://localhost/upload/text", {
        method: "POST",
        headers: { "content-type": "text/plain" },
        body: hugeStream,
      }),
    );
    expect(overStream.status).toBe(413);
    expect(chunksPulled).toBeLessThan(10); // cancelled early, never read all 100 chunks

    // 4. Multipart form-data over limit -> 413
    const form = new FormData();
    form.set("name", "x".repeat(200));
    const overMultipart = await app.fetch(
      new Request("http://localhost/upload/multipart", {
        method: "POST",
        body: form,
      }),
    );
    expect(overMultipart.status).toBe(413);

    // 5. @BodyLimit() decorator overrides app maxBodyBytes for @Body()
    const decoratedOk = await app.fetch(
      new Request("http://localhost/upload/decorated-limit", {
        method: "POST",
        headers: { "content-type": "text/plain" },
        body: "d".repeat(200),
      }),
    );
    expect(decoratedOk.status).toBe(200);
    expect(await decoratedOk.json()).toEqual({ length: 200 });

    const decoratedTooLarge = await app.fetch(
      new Request("http://localhost/upload/decorated-limit", {
        method: "POST",
        headers: { "content-type": "text/plain" },
        body: "d".repeat(600),
      }),
    );
    expect(decoratedTooLarge.status).toBe(413);

    // 6. Per-call override allows larger body on specific route
    const overrideRes = await app.fetch(
      new Request("http://localhost/upload/large-override", {
        method: "POST",
        headers: { "content-type": "text/plain" },
        body: "b".repeat(200),
      }),
    );
    expect(overrideRes.status).toBe(200);
    expect(await overrideRes.json()).toEqual({ length: 200 });

    // 6. ctx.bodyStream() streams without buffering or hitting maxBodyBytes
    const streamRes = await app.fetch(
      new Request("http://localhost/upload/stream", {
        method: "POST",
        headers: { "content-type": "application/octet-stream" },
        body: new Uint8Array(256),
      }),
    );
    expect(streamRes.status).toBe(200);
    expect(await streamRes.json()).toEqual({ streamedBytes: 256 });

    await app.close();
  });
});
