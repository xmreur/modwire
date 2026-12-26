# Modwire

A modular, explicit, high-performance TypeScript backend framework built around a portable Fetch API core (`app.fetch(request): Promise<Response>`), zero-dependency constructor dependency injection, a single unified middleware pipeline, and automatic OpenAPI 3.1 generation powered by TypeScript 7.

## Features

- **Portable Fetch Core**: Zero runtime-specific APIs in core (`App.fetch(request)` works in tests without starting a server; Bun server adapter lives in `modwire/adapters/bun`).
- **Explicit Module Architecture**: Compose features via `@Module({ imports, controllers, providers, exports, prefix, middleware })` with strict visibility boundaries and circular dependency detection.
- **Controller-Only Routing**: `@Controller()`, `@Get`, `@Post`, `@Put`, `@Patch`, `@Delete`, `@Options`, `@Head`, `@HttpCode`, `@Header`, and parameter decorators (`@Param`, `@Query`, `@Body`, `@Headers`, `@Cookies`, `@Ctx`, `@Req`) backed by an internal segment radix tree.
- **Dependency Injection**: `singleton`, `request`, and `transient` scopes with transitive scope-compatibility enforcement, `createToken<T>()`, `@Injectable()`, `@Inject()`, `@Optional()`, `useClass` / `useValue` / `useFactory` / `useExisting`, and lifecycle hooks (`OnModuleInit`, `OnModuleDestroy`, `OnApplicationShutdown`) — **without** `reflect-metadata`.
- **Unified Middleware Pipeline**: Predictable onion-model execution (`App → Module → Controller → Handler`).
- **Automatic OpenAPI 3.1**: Native TypeScript 7 (`typescript/async`) static analyzer extracts routes, nested/nullable/union/recursive schemas, JSDoc comments, and standardized `FrameworkError` responses automatically.
- **Official CLI (`modwire` / `mw`)**: `check`, `openapi`, `build`, `run`, and `dev`.
- **Extensible & Modular**: Plugin API (`providers`, `middleware`, `onInit`, `extendOpenApi`, `onClose`), Standard Schema v1 validation (+ zero-dep JSON Schema validator), and built-in `ConfigService`, `ConsoleLogger`, CORS, security headers, and rate limiting.

## Quick Start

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

@Controller("/users")
class UsersController {
  constructor(private readonly users: UsersService) {}

  @Get("/")
  findAll(): User[] {
    return this.users.findAll();
  }

  @Get("/:id")
  findOne(@Param("id") id: string): User {
    return this.users.findOne(id);
  }

  @Post("/")
  @HttpCode(201)
  create(@Body() body: { name: string }): User {
    return this.users.create(body.name);
  }
}

@Module({
  controllers: [UsersController],
  providers: [UsersService],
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

## CLI (`modwire-cli`)

The CLI is packaged separately as `modwire-cli` (providing `modwire` and `mw` binaries):

```bash
bun add -d modwire-cli   # or: bun add -g modwire-cli
```

```bash
# Project & Code Generation
modwire new my-app                           # Scaffold a new Modwire project
modwire g module auth                        # Generate a @Module()
modwire g controller users                   # Generate a @Controller() + test
modwire g provider audit --scope request     # Generate an @Injectable() service
modwire g middleware timing                  # Generate a Middleware
modwire g resource products                  # Generate full CRUD module (types, service, controller, module, test)

# Development, Checking, OpenAPI & Build
modwire check                                # Type-check and validate decorators/metadata
modwire openapi --out openapi.json           # Generate OpenAPI 3.1 spec + .modwire/metadata.json
modwire dev                                  # Watch source files, regenerate metadata, and restart
modwire build                                # Extract metadata and bundle for production in dist/
modwire run                                  # Start the application
```

## Development Scripts

```bash
bun test                               # Run unit, integration, OpenAPI, and CLI tests
bun run typecheck                      # Run strict TypeScript 7 type checking
bun run lint                           # Lint all files
bun run examples/basic-app.ts          # Run basic example
bun run tests/benchmarks/http.bench.ts # Run HTTP throughput benchmark
```
