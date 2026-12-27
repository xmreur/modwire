# Errors, Security, Config & Logging

Modwire ships with a standardized error contract, hardened security middleware, typed configuration, and structured/dev logging — all with zero external dependencies.

## Standardized Error Contract

Every framework error (`HttpError`) and application domain error (`AppError`) serializes to the same JSON shape:

```json
{
  "status": 404,
  "code": "NOT_FOUND",
  "message": "User \"42\" not found",
  "details": null
}
```

Unexpected non-`HttpError` exceptions return `500 INTERNAL_SERVER_ERROR` with `message: "Internal server error"` and `details: null` by default (preventing stack-trace leaks in production). Set `includeErrorDetails: true` in `AppOptions` / `ModwireFactory.create()` during development to include error details.

### Built-in `HttpError` Classes

| Class | Status | Default Code |
| --- | --- | --- |
| `BadRequestError` | `400` | `BAD_REQUEST` |
| `UnauthorizedError` | `401` | `UNAUTHORIZED` |
| `ForbiddenError` | `403` | `FORBIDDEN` |
| `NotFoundError` | `404` | `NOT_FOUND` |
| `MethodNotAllowedError` | `405` | `METHOD_NOT_ALLOWED` (sets `Allow` header) |
| `ConflictError` | `409` | `CONFLICT` |
| `PayloadTooLargeError` | `413` | `PAYLOAD_TOO_LARGE` |
| `UnprocessableEntityError` | `422` | `UNPROCESSABLE_ENTITY` (or `VALIDATION_ERROR`) |
| `TooManyRequestsError` | `429` | `TOO_MANY_REQUESTS` |
| `InternalServerError` | `500` | `INTERNAL_SERVER_ERROR` |

### Custom Domain Errors (`AppError`)

Extend `AppError` to define domain-specific HTTP errors that are automatically documented in OpenAPI 3.1:

```ts
import { AppError } from "modwire";

export class InsufficientBalanceError extends AppError {
  static override readonly defaultStatus = 402;
  static override readonly defaultCode = "INSUFFICIENT_BALANCE";
}

// Usage:
throw new InsufficientBalanceError("Need more credits", {
  details: { required: 10 },
});
```

### Custom Error Handler

```ts
const app = await ModwireFactory.create(AppModule, {
  errorHandler: (error, ctx) => {
    if (error instanceof HttpError) {
      return error.toResponse();
    }
    return ctx.json({ error: "Something went wrong" }, { status: 500 });
  },
});
```

Middleware-set headers (e.g. `x-request-id`) and `Set-Cookie` headers are automatically preserved on error responses.

---

## Security Middleware

### CORS (`corsMiddleware` / `app.enableCors()`)

```ts
// Open public API (wildcard "*", no credentials)
app.enableCors();

// Credentialed API (explicit origin required!)
app.enableCors({
  origin: ["https://app.example.com"], // or string, or (origin) => boolean
  credentials: true,
  methods: ["GET", "POST", "PUT", "PATCH", "DELETE"],
  allowedHeaders: ["content-type", "authorization"],
  exposedHeaders: ["x-request-id"],
  maxAge: 86400,
});
```

**Security guarantees:**
- Passing `credentials: true` without an explicit non-wildcard `origin` (or with `"*"` / `["*"]` / `[]`) throws `ModwireError("INVALID_CORS_CONFIG")` immediately at startup.
- Untrusted `Origin` headers receive **neither** `Access-Control-Allow-Origin` **nor** `Access-Control-Allow-Credentials`.
- Handles `OPTIONS` preflight requests (`204 No Content`) and appends `Vary: Origin` for non-wildcard origins.

### Security Headers (`securityHeadersMiddleware` / `app.enableSecurityHeaders()`)

```ts
app.enableSecurityHeaders({
  frameOptions: "DENY",              // "DENY" | "SAMEORIGIN" | false
  referrerPolicy: "no-referrer",     // string | false
  hstsMaxAge: 31_536_000,            // optional Strict-Transport-Security max-age
  contentSecurityPolicy: "default-src 'self'",
});
```

Always sets `X-Content-Type-Options: nosniff` and `Cross-Origin-Opener-Policy: same-origin`.

### Rate Limiting (`rateLimitMiddleware`)

In-memory sliding-window rate limiter with bounded bucket eviction (zero background timers):

```ts
import { rateLimitMiddleware } from "modwire";

app.use(
  rateLimitMiddleware({
    max: 100,
    windowMs: 60_000,
    maxBuckets: 10_000,  // hard memory cap (default: 10,000)
    trustProxy: false,   // default: false — ignores spoofable X-Forwarded-For!
    // keyGenerator: (req, ctx) => ctx.user?.id ?? ctx.ip ?? "global",
  }),
);
```

- **Safe default keying**: By default (`trustProxy: false`), `X-Forwarded-For` is ignored and clients are keyed by `ctx.ip` (populated from the real socket address by the Bun, Node.js, and Deno adapters). Enable `trustProxy: true` only when running behind a trusted reverse proxy.
- **Full rate-limit headers on both `2xx` and `429`**: Every response includes `X-RateLimit-Limit`, `X-RateLimit-Remaining`, and `X-RateLimit-Reset`; `429 TooManyRequestsError` responses also include `Retry-After`.

---

## Configuration (`createConfigModule` & `ConfigService`)

```ts
import { ConfigService, createConfigModule, Injectable, Module } from "modwire";

interface AppConfig {
  port: number;
  databaseUrl: string;
}

const ConfigModule = createConfigModule<AppConfig>({
  values: {
    port: Number(process.env.PORT ?? 3000),
    databaseUrl: process.env.DATABASE_URL ?? "",
  },
  validate: (raw) => {
    if (!raw.databaseUrl) throw new Error("DATABASE_URL is required");
    return raw;
  },
});

@Injectable()
export class BillingService {
  constructor(private readonly config: ConfigService<AppConfig>) {}

  getUrl() {
    return this.config.getOrThrow("databaseUrl");
  }
}

@Module({
  imports: [ConfigModule],
  providers: [BillingService],
})
export class BillingModule {}
```

---

## Logging

### Built-in Dev Server Logging

`App` includes outermost request logging (wrapping error handling so `404`/`405`/`413`/`422`/`429`/`500` are always logged):
- **Auto-enabled** when `MODWIRE_DEV=1` (set automatically by `modwire dev`).
- **Silent by default** in tests (`bun test`).
- Configurable via `AppOptions.logging`:

```ts
const app = await ModwireFactory.create(AppModule, {
  logging: {
    format: "json",              // "pretty" | "json"
    includeStack: false,
    ignorePaths: ["/health"],
  },
});
// Or disable explicitly: { logging: false }
```

### Structured `ConsoleLogger` & `requestLoggerMiddleware`

```ts
import { ConsoleLogger, requestLoggerMiddleware } from "modwire";

const logger = new ConsoleLogger({
  level: "info",   // "debug" | "info" | "warn" | "error"
  format: "json",  // "pretty" | "json"
});

app.use(requestLoggerMiddleware(logger));
```
