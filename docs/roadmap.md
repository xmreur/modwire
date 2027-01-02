# Roadmap

## Shipped (v0.1 Foundation)

- **Portable Fetch Core**: `App`, `ModwireFactory`, `RequestContext`, lazy bounded body parsing (`maxBodyBytes`, `@BodyLimit`, `ctx.bodyStream()`, `413 PayloadTooLargeError`), and multi-cookie preservation (`getSetCookie()`).
- **Explicit Module Graph**: `@Module()` with strict visibility boundaries, module re-exports, opt-in `global: true` modules, and cascading prefixes & middleware.
- **Controller-Only Routing**: Internal segment radix tree (`static > :param > *wildcard`), all 7 HTTP methods, `HEAD` fallback, `404`/`405`, and order-independent decorators.
- **Zero-Dependency Constructor DI**: `singleton`, `request`, and `transient` scopes, transitive scope-compatibility enforcement, `createToken<T>()`, `@Inject()`, `@Optional()`, and full lifecycle hooks (`OnModuleInit`, `OnModuleDestroy` for both singletons and request-scoped instances, `OnApplicationShutdown`).
- **Unified Middleware & Typed Context**: `App → Module → Controller → Route → Handler` pipeline, function `Middleware` & DI class `ModwireMiddleware`, `ctx.set()`/`ctx.get()` with protected-key guards, `RequestContextExtensions`, and auto-generated `.modwire/context.d.ts`.
- **Portable `modwire-cli` (Node.js 22+, Bun, Deno)**: `new` (interactive PM selection + runtime-tailored templates), `generate` (`g`) with `@Module()` auto-wiring and plug-and-play sub-module nesting (`mw g res auth/sessions`), `dev` (TS 7 `Snapshot.update()` + clean `Ctrl-C` shutdown), `check`, `openapi`, `build`, and `run`.
- **Automatic OpenAPI 3.1 & Validation**: TypeScript 7 static analyzer with interprocedural error & auth `securitySchemes` inference, built-in Scalar `/docs`, Standard Schema v1 support, full JSON Schema 2020-12 validator, `autoCoerce`, and `autoValidate`.
- **Security, Config, Logging & Testing**: Hardened CORS (`credentials: true` explicit-origin check), security headers, socket-IP rate limiting (`trustProxy` + `Retry-After`/`X-RateLimit-*` on 429), `ConfigService`, `ConsoleLogger`, built-in dev logging, `Test.createTestingModule().overrideProvider()`, and `ModwirePlugin`.
- **Database Module (`modwire/database` & `modwire/database/bun`)**: `DatabaseModule.forRoot()` / `forRootAsync()`, `@InjectDb()`, NeoORM first-class support, `PrismaAdapter`, `DrizzleAdapter`, `TypeOrmAdapter`, `BunSqlDriver`, `BunSqliteDriver` (WAL/foreignKeys/busyTimeout, concurrent transaction serialization, nested savepoints), `ping(timeoutMs)`, and startup `retry` backoff.
- **Caching Module (`modwire/cache`)**: `CacheModule.forRoot()` / `forRootAsync()`, `@InjectCache()`, bounded O(1) LRU `MemoryCacheStore`, zero-dependency multi-client `RedisCacheStore` (Bun `RedisClient`, `ioredis`, `node-redis`, Upstash), stampede-safe `CacheService.wrap()`, `ping(timeoutMs)`, and `cacheMiddleware()`.
- **Queues Module (`modwire/queues`)**: `QueueModule.forRoot()` / `forRootAsync()` / `register()`, `@InjectQueue()`, DI `QueueWorker` & inline workers, priority/delay/deduplication/retries/backoff/timeouts, `MemoryQueueDriver`, zero-dependency `RedisQueueDriver`, producer-only mode, and graceful shutdown draining.
- **WebSockets Module (`modwire/ws`)**: `WsModule.forRoot()` / `register()`, `@WebSocketGateway()`, `@OnConnect`/`@OnMessage`/`@OnDisconnect`/`@OnError`, `onUpgrade` auth guards, `WsServer` rooms & broadcasting, Standard Schema validation, and native Bun/Node.js (zero-dep RFC 6455)/Deno runtime adapter upgrades.
- **Events Module (`modwire/events`)**: `EventsModule.forRoot()` / `forRootAsync()` / `register()`, typed `EventBus<TEvents>`, `@OnEvent` & dot-wildcard matching, `emit()` / `emitSync()` / `waitFor()`, `MemoryEventTransport`, and zero-dependency distributed `RedisEventTransport`.
- **Runtime Adapters**: `modwire/adapters/bun`, `modwire/adapters/node`, and `modwire/adapters/deno`.

## Next Roadmap (v0.2+)

### End-to-End Type-Safe Client, Streaming & Validation
- [x] **Typed Fetch Client Generator (`modwire client`)**: Generate a zero-dependency, end-to-end typed Fetch SDK directly from `.modwire/metadata.json` (paths, params, bodies, responses, and standardized error types).
- [x] **File Upload Decorators (`@UploadedFile()` / `@UploadedFiles()`)**: First-class typed multipart uploads with per-route size/MIME limits and automatic `multipart/form-data` OpenAPI 3.1 `format: binary` schemas.
- [x] **Server-Sent Events (`ctx.sse()` / `@Sse()`)**: Typed `text/event-stream` streaming responses with heartbeat keep-alive and abort-signal cleanup.
- [x] **Full Standard Schema JSON Constraint Extraction**: Extend static OpenAPI constraint extraction across all Standard Schema libraries (Zod, Valibot, ArkType, TypeBox, etc.) and their full constraint sets.

### Scheduling (`modwire/schedule`)
- [ ] **Cron & Scheduled Tasks**: Explicit `@Cron(...)` and `@Interval(...)` tasks with constructor DI, overlap protection (`preventOverlap: true`), timezone support, and clean teardown on `app.close()`.

### CLI & Developer Experience (`modwire-cli`)
- [ ] **New Code Generation Schematics**: `modwire g gateway`, `modwire g worker`, and `modwire g listener` with automatic `@Module()` / `WsModule.register()` / `QueueModule.register()` / `EventsModule.register()` wiring.
- [ ] **Interactive Route & DI Graph Inspector (`modwire inspect`)**: Inspect the compiled module graph, full route table (with effective middleware chains & OpenAPI status codes), and provider scopes.
- [ ] **Static `MODWIRE_MISSING_CONTEXT_KEY` Diagnostic**: Warn/error in `modwire check` and `modwire dev` when a handler reads a non-nullable `ctx.get("<key>")` without a middleware that sets `"<key>"` attached to that route/controller/module/app.

### HTTP, API Versioning & Edge Runtime
- [ ] **API Versioning (`app.enableVersioning(...)`)**: First-class controller-level and per-route versioning (`@Version(...)`), configured in `main.ts` via `app.enableVersioning({ type: VersioningType.URI })` or `VersioningType.HEADER`, reflected automatically in OpenAPI.
- [ ] **Response Compression Middleware (`compressionMiddleware`)**: Zero-dependency streaming `gzip` / `deflate` / `br` using Web `CompressionStream` with `minBytes` threshold and `Accept-Encoding` negotiation.
- [ ] **Static File Serving Helper (`staticMiddleware`)**: Path-traversal-safe static asset serving with `ETag`, `Cache-Control`, and `Range` support.
- [ ] **Edge Runtime Adapter (`modwire/adapters/edge`)**: One-liner `createFetchHandler(AppModule)` with lazy cold-start `app.init()` for Cloudflare Workers, Vercel Edge, and Deno Deploy.

### Security & Distributed Rate Limiting
- [ ] **CSRF Protection Middleware (`csrfMiddleware`)**: Double-submit cookie and origin-check protection for cookie-authenticated apps.
- [ ] **Pluggable Rate-Limit Stores**: Allow `rateLimitMiddleware({ store })` to use `CacheService` (e.g. `RedisCacheStore`) or a custom store for distributed multi-instance rate limiting.
