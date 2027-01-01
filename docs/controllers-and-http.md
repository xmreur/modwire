# Controllers, Routing & HTTP

Controllers are the **only** public route-definition abstraction in Modwire. Each `@Controller()` class is registered in a `@Module()` and compiled into an internal segment radix tree per HTTP method.

## Controllers & HTTP Method Decorators

```ts
import {
  Body,
  BodyLimit,
  Controller,
  Delete,
  Get,
  Header,
  HttpCode,
  Param,
  Patch,
  Post,
  Put,
  Query,
} from "modwire";

@Controller("/articles")
export class ArticlesController {
  @Get("/")
  list(@Query("page") page = 1, @Query("tag") tag?: string) {
    return { page, tag };
  }

  @Get("/:id")
  findOne(@Param("id") id: string) {
    return { id };
  }

  @Post("/")
  @HttpCode(201)
  @Header("x-resource", "article")
  create(@Body() body: { title: string }) {
    return { id: "1", title: body.title };
  }

  @Put("/:id")
  replace(@Param("id") id: string, @Body() body: { title: string }) {
    return { id, title: body.title };
  }

  @Patch("/:id")
  update(@Param("id") id: string, @Body() body: { title?: string }) {
    return { id, ...body };
  }

  @Delete("/:id")
  remove(@Param("id") id: string): void {
    // void / undefined return -> 204 No Content automatically
  }
}
```

### Supported Method Decorators
`@Get`, `@Post`, `@Put`, `@Patch`, `@Delete`, `@Options`, `@Head` (all default to `"/"` if path is omitted).

### `@Controller()` Options

```ts
@Controller({
  path: "/admin",
  middleware: [AdminGuardMiddleware],
  scope: "request", // optional: "singleton" | "request" | "transient"
})
export class AdminController {}
```

### Order-Independent Decorators

Method decorators (`@Get`, `@HttpCode`, `@Header`, `@BodyLimit`, `@UseMiddleware`, `@ApiOperation`, `@ApiResponse`) produce identical results regardless of vertical stacking order.

---

## Route Matching & Precedence

Routes are compiled into an internal segment radix tree:

1. **Static segments** (`/users/me`) win over
2. **Parameter segments** (`/users/:id`) which win over
3. **Terminal wildcards** (`/files/*path`)

Additional built-in HTTP behaviors:
- **URL decoding**: `:param` values are decoded with `decodeURIComponent`; malformed percent-encoding returns `400 BadRequestError`.
- **Automatic `HEAD` fallback**: A `HEAD` request to a `GET` route runs the handler and strips the body while preserving status and headers.
- **`404` vs `405`**: Unmatched paths return `404 NOT_FOUND`; matched paths with an unsupported HTTP method return `405 METHOD_NOT_ALLOWED` with an `Allow` header.
- **Startup conflict detection**: Duplicate routes, conflicting param names at the same segment (`/:id` vs `/:userId`), and non-terminal wildcards throw `RouteConflictError` at `app.init()`.

---

## Parameter Decorators

| Decorator | Extracts | Supports Standard Schema? |
| --- | --- | --- |
| `@Param("id", schema?)` | Path parameter (`@Param()` returns full params object) | Yes |
| `@Query("page", schema?)` | Query param (`@Query()` returns full query object) | Yes |
| `@Body(schema?)` | Lazily parsed request body (extracts non-file text fields when combined with `@UploadedFile()`/`@UploadedFiles()`) | Yes |
| `@UploadedFile(field?, options?)` | Validated Web `File` from `multipart/form-data` (default field `"file"`) | — |
| `@UploadedFiles(field?, options?)` | Validated `File[]` from `multipart/form-data` (omit field to collect all files) | — |
| `@Headers("x-api-key")` | Request header (`@Headers()` returns all headers) | Yes |
| `@Cookies("session")` | Parsed cookie value (`@Cookies()` returns all cookies) | Yes |
| `@Ctx()` | Full `RequestContext` instance | — |
| `@Req()` | Raw Web Fetch `Request` object | — |

---

## Response Normalization & Cookies

Controller return values are automatically normalized to Web Fetch `Response`:

| Handler Return Value | Resulting HTTP Response |
| --- | --- |
| `Response` | Returned as-is (with `ctx` headers/cookies merged) |
| `undefined` / `void` | `204 No Content` (unless `@HttpCode()` or `ctx.status()` overrides it) |
| `string` | `200` `text/plain; charset=utf-8` |
| `Uint8Array` / `ArrayBuffer` | `200` `application/octet-stream` |
| Plain object / array / number / boolean / `null` | `200` `application/json; charset=utf-8` |

### Setting Headers & Cookies

```ts
@Get("/session")
setSession(@Ctx() ctx: RequestContext) {
  ctx
    .status(200)
    .setHeader("x-trace-id", "abc")
    .setCookie("sid", "token-123", {
      httpOnly: true,
      secure: true,
      sameSite: "Lax",
      path: "/",
      maxAge: 3600,
    })
    .setCookie("theme", "dark", { path: "/" });

  return { ok: true };
}
```

Multiple `Set-Cookie` headers are always preserved via `headers.getSetCookie()` across both normal and error responses (never comma-merged).

---

## Request Body Parsing, Size Limits & Streaming

Body parsing is **lazy** — Modwire only reads `request.body` when a handler uses `@Body()` or calls `ctx.body()`.

### Supported Content Types

- `application/json` & `*+json` → parsed JSON (`400 INVALID_JSON` on syntax error)
- `application/x-www-form-urlencoded` → `Record<string, string | string[]>`
- `multipart/form-data` → `FormData`
- `text/*` → `string`
- Other binary types → `ArrayBuffer`

### Bounded Body Size Protection (`413 PayloadTooLargeError`)

To prevent memory exhaustion, `parseRequestBody()` enforces a **1 MiB default limit** (`DEFAULT_MAX_BODY_BYTES = 1024 * 1024`) in two stages:
1. **Fast-path header check**: Rejects declared `Content-Length > maxBodyBytes` immediately before reading a single byte.
2. **Streaming byte count**: Reads `request.body.getReader()` chunk-by-chunk and immediately calls `reader.cancel()` on overflow — protecting against omitted/spoofed `Content-Length` headers and chunked streams across JSON, form, multipart, text, and binary bodies.

### Configuring Body Limits

```ts
// 1. App-wide limit
const app = await ModwireFactory.create(AppModule, {
  maxBodyBytes: 2 * 1024 * 1024, // 2 MiB (pass Infinity to disable)
});

// 2. Per-route declarative override (works with @Body())
@Controller("/uploads")
export class UploadsController {
  @Post("/avatar")
  @BodyLimit(10 * 1024 * 1024) // 10 MiB for this route only
  uploadAvatar(@Body() form: FormData) {
    return { received: form.has("file") };
  }

  // 3. Per-call override via ctx.body()
  @Post("/custom")
  async customLimit(@Ctx() ctx: RequestContext) {
    const data = await ctx.body<{ payload: string }>({ maxBodyBytes: 512 * 1024 });
    return { size: data.payload.length };
  }

  // 4. Zero-buffering streaming upload via ctx.bodyStream()
  @Post("/stream")
  async streamUpload(@Ctx() ctx: RequestContext) {
    const stream = ctx.bodyStream(); // ReadableStream<Uint8Array> | null
    let bytes = 0;
    if (stream) {
      for await (const chunk of stream) {
        bytes += chunk.byteLength;
      }
    }
    return { bytes };
  }
}
```

---

## File Upload Decorators (`@UploadedFile()` / `@UploadedFiles()`)

Use `@UploadedFile()` and `@UploadedFiles()` for typed `multipart/form-data` uploads with per-route size, MIME, and file-count validation. Both decorators inject native Web Fetch `File` / `File[]` objects and automatically generate OpenAPI 3.1 `multipart/form-data` (`format: binary`) schemas with `encoding.<field>.contentType` and `400`/`413`/`415` error responses.

```ts
import { Body, Controller, Post, UploadedFile, UploadedFiles } from "modwire";

@Controller("/media")
export class MediaController {
  @Post("/avatar")
  async uploadAvatar(
    @UploadedFile("avatar", {
      maxSize: 5 * 1024 * 1024, // 5 MiB (auto-raises route body ceiling)
      allowedMimeTypes: ["image/png", "image/jpeg", "image/webp"],
    })
    avatar: File,
    @UploadedFile("banner", { required: false }) banner?: File,
    @Body() fields?: { displayName: string; bio?: string },
  ) {
    return {
      avatarName: avatar.name,
      avatarSize: avatar.size,
      hasBanner: banner !== undefined,
      fields,
    };
  }

  @Post("/attachments")
  uploadAttachments(
    @UploadedFiles("attachments", {
      minCount: 1,
      maxCount: 5,
      maxSize: 2 * 1024 * 1024,
      maxTotalSize: 10 * 1024 * 1024,
      allowedMimeTypes: ["application/pdf", "image/*"],
    })
    attachments: File[],
  ) {
    return { files: attachments.map((f) => ({ name: f.name, size: f.size })) };
  }
}
```

- **Standardized error responses**:
  - `400` (`MISSING_FILE`, `TOO_FEW_FILES`, `TOO_MANY_FILES`, `INVALID_MULTIPART`)
  - `413` (`FILE_TOO_LARGE`, `FILES_TOO_LARGE`, `PAYLOAD_TOO_LARGE`)
  - `415` (`UNSUPPORTED_MEDIA_TYPE`, `INVALID_FILE_TYPE`)
- **Automatic body-limit ceiling**: Declaring `maxSize` or `maxTotalSize` automatically raises the route's bounded body ceiling above the 1 MiB default (while explicit `@BodyLimit(...)` remains the hard override).
- **Companion `@Body()` fields**: When `@Body()` is combined with `@UploadedFile()` / `@UploadedFiles()`, it receives non-file text fields as a plain object (`Record<string, string | string[]>`), supporting Standard Schema validation (`@Body(MySchema)`) and OpenAPI field merging. Routes with only `@Body() form: FormData` still receive raw `FormData`.

---

## Server-Sent Events (`@Sse()` & `ctx.sse()`)

Modwire supports typed `text/event-stream` responses with automatic heartbeat keep-alive (`15_000` ms default) and abort-signal cleanup across Bun, Node.js, Deno, and Edge runtimes.

### Declarative `@Sse()` with Async Generators

```ts
import { Controller, Param, Sse, type SseEvent } from "modwire";

@Controller("/jobs")
export class JobsController {
  @Sse("/:id/progress", { heartbeatMs: 15_000 })
  async *watchProgress(
    @Param("id") id: string,
  ): AsyncGenerator<SseEvent<{ jobId: string; percent: number }>> {
    try {
      for (const percent of [25, 50, 75, 100]) {
        yield { event: "progress", id: String(percent), data: { jobId: id, percent } };
        await new Promise((r) => setTimeout(r, 250));
      }
    } finally {
      // Runs automatically when the generator completes OR the client disconnects
    }
  }
}
```

### Imperative Push & `POST` SSE via `ctx.sse()`

`ctx.sse()` works on any HTTP method (including `@Post()` for AI/LLM token streaming) and accepts either a push producer `(stream: SseStream<T>)` or an `AsyncIterable`:

```ts
import { Body, Controller, Ctx, Get, Post, RequestContext } from "modwire";

@Controller("/live")
export class LiveController {
  @Get("/notifications")
  subscribe(@Ctx() ctx: RequestContext) {
    return ctx.sse<{ text: string }>(
      (stream) => {
        const timer = setInterval(() => {
          stream.send({ event: "notice", data: { text: "ping" } });
        }, 5_000);
        // Clean up timer when stream.close() is called or client disconnects
        return () => clearInterval(timer);
      },
      { heartbeatMs: 15_000, retry: 3_000 },
    );
  }

  @Post("/chat")
  chat(@Body() body: { prompt: string }, @Ctx() ctx: RequestContext) {
    async function* tokens() {
      for (const token of body.prompt.split(" ")) {
        yield { event: "token", data: { token } };
      }
    }
    return ctx.sse(tokens(), { heartbeatMs: false });
  }
}
```
