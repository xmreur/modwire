# Middleware & Request Context

Modwire uses a **single unified middleware pipeline** — there are no separate guards, interceptors, or pipes to juggle. Every cross-cutting concern (auth, logging, timing, CORS, rate limiting, request context enrichment) is a middleware.

## Execution Order (Onion Model)

Middleware executes in strict outer-to-inner order and unwinds inner-to-outer:

```text
App middleware
  → Outer Module middleware
    → Inner Module middleware
      → Controller middleware (@Controller({ middleware }) / @UseMiddleware on class)
        → Route middleware (@UseMiddleware on method)
          → Controller Handler
```

- Calling `next()` more than once in the same middleware throws an error (double-`next()` guard).
- Returning a `Response` early short-circuits downstream middleware and the handler.
- Throwing an `HttpError` or `AppError` routes directly to the error handler while preserving any headers/cookies already set on `ctx`.
- Built-in `/openapi.json` and `/docs` endpoints pass through app-level middleware so `enableCors()` and `enableSecurityHeaders()` apply automatically.

---

## Function Middleware vs Class DI Middleware

### Function Middleware (`Middleware`)

Best for stateless middleware that does not need constructor DI:

```ts
import type { Middleware } from "modwire";

export const timingMiddleware: Middleware = async (ctx, next) => {
  const start = performance.now();
  const res = await next();
  ctx.setHeader("x-response-time", `${(performance.now() - start).toFixed(1)}ms`);
  return res;
};
```

### Class DI Middleware (`ModwireMiddleware`)

Implement `ModwireMiddleware` and decorate with `@Injectable()` when you need injected services (`Database`, `AuthService`, `ConfigService`, etc.):

```ts
import {
  Injectable,
  UnauthorizedError,
  type ModwireMiddleware,
  type NextFunction,
  type RequestContext,
} from "modwire";
import { AuthService } from "./auth.service.ts";

@Injectable()
export class AuthMiddleware implements ModwireMiddleware {
  constructor(private readonly auth: AuthService) {}

  async use(ctx: RequestContext, next: NextFunction): Promise<Response> {
    const header = ctx.headers.get("authorization");
    if (!header?.startsWith("Bearer ")) {
      throw new UnauthorizedError("Missing bearer token");
    }

    const user = await this.auth.verifyToken(header.slice(7));
    ctx.set("user", user);
    return next();
  }
}
```

### Attaching Middleware

```ts
// 1. App-level (runs on all routes, /openapi.json, /docs, and 404/405)
app.use(timingMiddleware, AuthMiddleware);

// 2. Module-level (cascades to module controllers & imported sub-modules)
@Module({
  middleware: [AuthMiddleware],
  controllers: [UsersController],
})
export class UsersModule {}

// 3. Controller-level & Route-level
@Controller("/projects")
@UseMiddleware(AuthMiddleware)
export class ProjectsController {
  @Delete("/:id")
  @UseMiddleware(AdminOnlyMiddleware)
  remove(@Param("id") id: string) {
    /* ... */
  }
}
```

> **OpenAPI bonus**: `modwire-cli` automatically scans attached middleware (`@Module`, `@Controller`, `@UseMiddleware`) to document thrown `401`/`403` errors and `components.securitySchemes` (`bearerAuth`, `basicAuth`, `apiKeyAuth`, `cookieAuth`) in your OpenAPI 3.1 spec.

---

## `RequestContext` API

Inject via `@Ctx() ctx: RequestContext` in controllers or receive as the first argument of any middleware:

| Member | Type | Description |
| --- | --- | --- |
| `ctx.request` | `Request` | Raw Web Fetch `Request`. |
| `ctx.method` | `HttpMethod` | Uppercase HTTP method (`"GET"`, `"POST"`, etc.). |
| `ctx.ip` | `string \| undefined` | Real socket client IP populated by Bun/Node/Deno adapters (or `app.fetch(req, { remoteAddress })`). |
| `ctx.url` | `URL` | Lazily parsed request URL. |
| `ctx.query` | `URLSearchParams` | Query parameters (`ctx.getQuery(key)` / `ctx.queryObject()`). |
| `ctx.params` | `Record<string, string>` | Decoded path parameters. |
| `ctx.headers` | `Headers` | Request headers. |
| `ctx.cookies` | `Record<string, string>` | Lazily parsed request cookies. |
| `ctx.config` | `Readonly<Record<string, unknown>>` | App configuration object. |
| `ctx.state` | `Map<string \| symbol, unknown>` | General per-request state map. |
| `ctx.body<T>(options?)` | `Promise<T>` | Lazily parses the bounded request body (cached after first call). |
| `ctx.bodyStream()` | `ReadableStream<Uint8Array> \| null` | Raw request body stream without buffering. |
| `ctx.set(key, value)` | `this` | Attaches a custom property directly onto `ctx` (rejects protected keys). |
| `ctx.get(key)` | `T \| undefined` | Reads a custom property attached via `ctx.set()`. |
| `ctx.resolve(token, module?)` | `Promise<T>` | Resolves a provider from the DI container (respecting request scope). |
| `ctx.status(code)` | `this` | Sets response status code. |
| `ctx.setHeader(name, value)` | `this` | Sets a response header (preserved on both normal & error responses). |
| `ctx.appendHeader(name, value)` | `this` | Appends a response header. |
| `ctx.setCookie(name, value, opts?)` | `this` | Appends a serialized `Set-Cookie` header. |
| `ctx.json(data, init?)` | `Response` | Builds a JSON `Response`. |
| `ctx.text(data, init?)` | `Response` | Builds a `text/plain` `Response`. |
| `ctx.empty(status?)` | `Response` | Builds an empty `Response` (default `204`). |

---

## Typed Custom Properties on `ctx`

Middlewares can attach any non-protected property directly onto `ctx` via `ctx.set(key, value)`:

```ts
// src/auth/auth.middleware.ts
export interface AuthUser {
  id: string;
  email: string;
}

export const authMiddleware: Middleware = async (ctx, next) => {
  const user: AuthUser = { id: "1", email: "ada@example.com" };
  ctx.set("user", user);
  ctx.set("tenantId", "acme");
  return next();
};
```

### Automatic Type Generation (`.modwire/context.d.ts`)

When you run `modwire dev` or `modwire check`, the TypeScript 7 analyzer scans middleware `ctx.set(...)` and `ctx.<prop> = ...` writes and automatically emits `.modwire/context.d.ts`:

```ts
// Auto-generated by modwire — do not edit
declare global {
  interface ModwireContextExtensions {
    tenantId: string;
    user: import("../src/auth/auth.middleware.ts").AuthUser;
  }
}

export {};
```

In any controller or downstream middleware, `ctx.user`, `ctx.get("user")`, and `ctx.tenantId` are immediately typed with full autocomplete — **zero casts and zero manual declaration boilerplate**:

```ts
@Controller("/me")
@UseMiddleware(authMiddleware)
export class MeController {
  @Get("/")
  me(@Ctx() ctx: RequestContext) {
    const user = ctx.get("user"); // typed as AuthUser
    return { id: user.id, tenantId: ctx.tenantId };
  }
}
```

### Manual Global Augmentation

If you aren't using the CLI analyzer (or want to declare types manually), augment `ModwireContextExtensions` in a `.d.ts` file:

```ts
declare global {
  interface ModwireContextExtensions {
    user: AuthUser;
    tenantId: string;
  }
}

export {};
```

### Protected Keys

Built-in `RequestContext` members (`request`, `method`, `ip`, `params`, `headers`, `cookies`, `body`, `bodyStream`, `resolve`, `status`, `setHeader`, `setCookie`, `__proto__`, `constructor`, `prototype`, etc.) are listed in `PROTECTED_CONTEXT_KEYS` and rejected at **both compile time (`ProtectedContextKey`) and runtime (`ModwireError("PROTECTED_CONTEXT_PROPERTY")`)**.
