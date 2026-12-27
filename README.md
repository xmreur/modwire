# Modwire

[![CI](https://github.com/xmreur/modwire/actions/workflows/ci.yml/badge.svg)](https://github.com/xmreur/modwire/actions/workflows/ci.yml)

A modular, explicit, high-performance TypeScript backend framework built around a **portable Fetch API core** (`app.fetch(request): Promise<Response>`), **zero-dependency constructor dependency injection**, a **single unified middleware pipeline**, and **automatic OpenAPI 3.1 generation** powered by TypeScript 7.

## Why Modwire?

- **Zero runtime dependencies**: No `reflect-metadata`, no third-party routers, no heavy runtime bloat.
- **Portable Fetch API core**: Core modules run anywhere Web Fetch APIs exist (`Request`, `Response`, `Headers`, `URL`, `ReadableStream`). Runtime-specific HTTP servers live in separate adapters (`bun`, `node`, `deno`).
- **Explicit module architecture**: Compose features with `@Module()` using strict visibility boundaries, re-exports, opt-in `global: true` modules, cascading prefixes/middleware, and compile-time circular dependency detection.
- **Controller-only routing**: `@Controller()` + HTTP method decorators compiled into an internal segment radix tree (`static > :param > *wildcard`) with `HEAD` fallback and automatic `404`/`405` responses.
- **Strict DI & full lifecycle**: `singleton`, `request`, and `transient` scopes with transitive scope compatibility checks, `createToken<T>()`, `@Inject()`, `@Optional()`, and `OnModuleInit` / `OnModuleDestroy` (including per-request cleanup for request-scoped instances) / `OnApplicationShutdown`.
- **Single unified middleware pipeline**: Predictable onion-model execution (`App → Module → Controller → Route → Handler`) supporting both function `Middleware` and DI class `ModwireMiddleware`, plus typed `RequestContextExtensions` via `ctx.set()` and auto-generated `.modwire/context.d.ts`.
- **Automatic OpenAPI 3.1 & Scalar UI**: Native TypeScript 7 (`typescript/async`) static analyzer extracts routes, nested/union/recursive schemas, JSDoc, thrown `HttpError`/`AppError` responses, and `securitySchemes` automatically — with zero TS compiler needed in production.
- **Built-in database & security primitives**: `modwire/database` (NeoORM, Prisma, Drizzle, TypeORM, Bun native SQL/SQLite), bounded request body limits (`@BodyLimit`, `413 PayloadTooLargeError`), hardened CORS, rate limiting, `ConfigService`, `ConsoleLogger`, and Standard Schema v1 + JSON Schema 2020-12 validation.
- **Portable CLI (`modwire-cli`)**: Works on Node.js 22+, Bun, and Deno — `new`, `generate` (`g`), `dev`, `check`, `openapi`, `build`, `run`.

## Quick Start

```bash
# Install the CLI globally (or locally with your preferred package manager)
bun add -g modwire-cli   # or: npm i -g modwire-cli / pnpm add -g modwire-cli

# Scaffold a new project (prompts for bun / pnpm / yarn / npm)
modwire new my-api
cd my-api
bun run dev
```

Or wire an app manually:

```ts
import {
  Body,
  Controller,
  Get,
  HttpCode,
  Injectable,
  Module,
  ModwireFactory,
  NotFoundError,
  Param,
  Post,
} from "modwire";

interface User {
  id: string;
  name: string;
}

@Injectable()
class UsersService {
  private readonly users = new Map<string, User>([
    ["1", { id: "1", name: "Ada Lovelace" }],
  ]);

  findAll(): User[] {
    return [...this.users.values()];
  }

  findOne(id: string): User {
    const user = this.users.get(id);
    if (!user) throw new NotFoundError(`User "${id}" not found`);
    return user;
  }

  create(name: string): User {
    const id = String(this.users.size + 1);
    const user: User = { id, name };
    this.users.set(id, user);
    return user;
  }
}

@Controller("/")
class UsersController {
  constructor(private readonly users: UsersService) {}

  /** List all users */
  @Get("/")
  findAll(): User[] {
    return this.users.findAll();
  }

  /** Fetch a user by ID */
  @Get("/:id")
  findOne(@Param("id") id: string): User {
    return this.users.findOne(id);
  }

  /** Create a new user */
  @Post("/")
  @HttpCode(201)
  create(@Body() body: { name: string }): User {
    return this.users.create(body.name);
  }
}

@Module({
  prefix: "/users",
  controllers: [UsersController],
  providers: [UsersService],
})
class UsersModule {}

@Module({
  imports: [UsersModule],
})
class AppModule {}

async function bootstrap() {
  const app = await ModwireFactory.create(AppModule, {
    openapi: { title: "Users API", version: "1.0.0", docs: true },
  });
  app.setGlobalPrefix("/api/v1");
  app.enableCors();
  app.enableSecurityHeaders();
  await app.listen(3000);
}

bootstrap();
```

Open `http://127.0.0.1:3000/docs` for interactive Scalar API docs and `http://127.0.0.1:3000/openapi.json` for the generated OpenAPI 3.1 spec.

## Packages & Subpath Exports

| Import | Purpose |
| --- | --- |
| `modwire` | Core runtime (`App`, `ModwireFactory`, `RequestContext`, decorators, DI, validation, testing, config, logging, security, OpenAPI) |
| `modwire/database` | Portable DI database module (`Database`, `DatabaseModule`, `@InjectDb`, `PrismaAdapter`, `DrizzleAdapter`, `TypeOrmAdapter`) |
| `modwire/database/bun` | Zero-dependency Bun native drivers (`BunSqlDriver`, `BunSqliteDriver`) |
| `modwire/cache` | Portable pluggable caching module (`CacheModule`, `CacheService`, `MemoryCacheStore`, `RedisCacheStore`, `cacheMiddleware`) |
| `modwire/queues` | Portable background job queues & workers (`QueueModule`, `Queue`, `@InjectQueue`, `MemoryQueueDriver`, `RedisQueueDriver`) |
| `modwire/ws` | First-class WebSocket gateways (`WsModule`, `@WebSocketGateway`, `@OnMessage`, `WsServer`, native Bun/Node/Deno adapters) |
| `modwire/events` | Typed in-process & distributed event bus (`EventsModule`, `EventBus`, `@OnEvent`, wildcards, `RedisEventTransport`) |
| `modwire/adapters/bun` | Bun HTTP server adapter (`Bun.serve`) |
| `modwire/adapters/node` | Node.js HTTP server adapter (`node:http`) |
| `modwire/adapters/deno` | Deno HTTP server adapter (`Deno.serve`) |
| `modwire-cli` | Standalone CLI (`modwire` / `mw`) for scaffolding, code generation, dev server, TypeScript 7 OpenAPI analysis, and builds |

## Documentation

| Guide | Topics Covered |
| --- | --- |
| [Getting Started](docs/getting-started.md) | Installation, `modwire new`, project layout, `modwire dev`, generating resources & sub-modules, production builds |
| [Architecture](docs/architecture.md) | Portable Fetch core, 6-stage lifecycle, segment radix tree routing, compile-time metadata flow |
| [Modules & Dependency Injection](docs/modules-and-di.md) | `@Module()`, visibility & `global: true`, provider types, scopes, `createToken()`, lifecycle hooks (singleton & request) |
| [Controllers, Routing & HTTP](docs/controllers-and-http.md) | `@Controller()`, route/param decorators, response normalization, cookies, `maxBodyBytes`, `@BodyLimit()`, `ctx.bodyStream()` |
| [Middleware & Request Context](docs/middleware-and-context.md) | Unified pipeline, function vs DI class middleware, `RequestContext` API, typed `ctx.set()` / `.modwire/context.d.ts` |
| [Errors, Security, Config & Logging](docs/errors-and-security.md) | Standardized errors, `AppError`, CORS, security headers, rate limiting, `ConfigService`, `ConsoleLogger`, dev logging |
| [OpenAPI 3.1 & Validation](docs/openapi-and-validation.md) | TS 7 static analysis, auto error & security inference, Scalar UI, Standard Schema v1, JSON Schema 2020-12, `autoCoerce`, `autoValidate` |
| [Database Module](docs/database.md) | `DatabaseModule.forRoot()`, `@InjectDb()`, NeoORM, Prisma, Drizzle, TypeORM, Bun SQL/SQLite drivers, `ping()`, retries |
| [Caching Module](docs/caching.md) | `CacheModule.forRoot()` / `forRootAsync()`, `MemoryCacheStore` (LRU), `RedisCacheStore`, `wrap()` stampede protection, `cacheMiddleware` |
| [Background Queues & Workers](docs/queues.md) | `QueueModule.forRoot()` / `register()`, `@InjectQueue()`, DI `QueueWorker`, retries/backoff/delays, `MemoryQueueDriver`, `RedisQueueDriver` |
| [WebSockets](docs/websockets.md) | `@WebSocketGateway()`, `@OnConnect`/`@OnMessage`/`@OnDisconnect`, `onUpgrade` auth, `WsServer` rooms/broadcasting, Bun/Node/Deno |
| [Events](docs/events.md) | `EventsModule.forRoot()` / `register()`, `EventBus<AppEvents>`, `@OnEvent` & wildcards, `emitSync()`, `RedisEventTransport` |
| [Testing & Plugins](docs/testing-and-plugins.md) | `app.fetch()`, `Test.createTestingModule()`, `.overrideProvider()`, adapter testing, `ModwirePlugin` |
| [CLI Reference](docs/cli.md) | All `modwire` / `mw` commands, schematics, auto-wiring, multi-runtime support, flags |
| [Runtime Adapters & Deployment](docs/adapters-and-deployment.md) | `ModwireFactory`, Bun/Node/Deno adapters, custom `ServerAdapter`, edge Fetch, production bundling, graceful shutdown |
| [Roadmap](docs/roadmap.md) | Shipped capabilities and planned modular extensions |

## Development Scripts (Contributing)

```bash
bun test                               # Run unit, integration, OpenAPI, and CLI tests
bun run typecheck                      # Strict TypeScript 7 type check
bun run lint                           # Lint all source and test files
bun run build                          # Build dist/ and cli/dist/
bun run tests/benchmarks/http.bench.ts # HTTP throughput benchmark
```

## License

MIT
