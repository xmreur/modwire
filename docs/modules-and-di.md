# Modules & Dependency Injection

Modwire organizes applications into explicit `@Module()` graphs with strict provider visibility and zero-dependency constructor injection.

## Defining Modules

Decorate a class with `@Module(options)`:

```ts
import { Module } from "modwire";
import { UsersController } from "./users.controller.ts";
import { UsersService } from "./users.service.ts";
import { AuditMiddleware } from "./audit.middleware.ts";

@Module({
  prefix: "/users",
  imports: [SharedModule],
  controllers: [UsersController],
  providers: [UsersService],
  exports: [UsersService],
  middleware: [AuditMiddleware],
})
export class UsersModule {}
```

### `@Module()` Options

| Option | Type | Description |
| --- | --- | --- |
| `imports` | `Constructor[]` | Child/feature modules whose `exports` become visible to this module. |
| `controllers` | `Constructor[]` | `@Controller()` classes mounted under this module's prefix & middleware. |
| `providers` | `Provider[]` | Classes or provider objects registered in this module's DI scope. |
| `exports` | `(InjectionToken \| Constructor)[]` | Providers (or entire imported modules) exposed to importing modules. |
| `prefix` | `string` | Route prefix cascaded to this module's controllers and imported sub-modules. |
| `middleware` | `MiddlewareInput[]` | Function or DI class middleware cascaded outer-to-inner to controllers & sub-modules. |
| `global` | `boolean` | When `true`, `exports` become visible to every module in the graph without re-importing. |

### Plug-and-Play Sub-Modules & Prefix Cascading

Putting `prefix` on `@Module()` and `@Controller("/")` on its controller makes every module plug-and-play:

```ts
// src/auth/sessions/sessions.module.ts
@Module({
  prefix: "/sessions",
  controllers: [SessionsController], // @Controller("/")
  providers: [SessionsService],
})
export class SessionsModule {}

// src/auth/auth.module.ts
@Module({
  prefix: "/auth",
  imports: [SessionsModule],
  controllers: [AuthController], // @Controller("/")
  providers: [AuthService],
})
export class AuthModule {}
```

- `AuthController` mounts at `/auth`
- `SessionsController` automatically inherits `/auth` and mounts at `/auth/sessions`
- `SessionsModule` can still be tested standalone in `new App({ module: SessionsModule })` at `/sessions`

### Re-Exporting Modules

Listing an imported module class inside `exports` forwards all of its exported tokens:

```ts
@Module({
  imports: [CoreModule],
  exports: [CoreModule],
})
export class SharedFacadeModule {}
```

### Global Modules (`global: true`)

For cross-cutting infrastructure (such as `DatabaseModule.forRoot(db, { global: true })` or `ConfigModule`), set `global: true` on `@Module()` and import it once in `AppModule`:

```ts
@Module({
  global: true,
  providers: [MetricsService],
  exports: [MetricsService],
})
export class MetricsModule {}
```

**Precedence rules:**
1. A module's own `providers` take precedence over direct `imports` and global exports.
2. Direct `imports` take precedence over global exports.
3. Two different global modules exporting the same token throw `ModuleCompilationError` at `app.init()`.

---

## Dependency Injection

Modwire captures constructor parameter types via TypeScript's `experimentalDecorators` + `emitDecoratorMetadata` using an internal `WeakMap` shim — **no `reflect-metadata` import or dependency is required**.

### Class Providers (`@Injectable()`)

```ts
import { Injectable } from "modwire";

@Injectable()
export class MailerService {
  send(to: string, subject: string) {
    /* ... */
  }
}

@Injectable()
export class UsersService {
  constructor(private readonly mailer: MailerService) {}
}
```

### Typed Injection Tokens (`createToken<T>()`, `@Inject()`, `@Optional()`)

Use `createToken<T>()` for interfaces, primitives, or third-party clients that have no runtime class:

```ts
import { createToken, Inject, Injectable, Module, Optional } from "modwire";

export interface CacheClient {
  get(key: string): Promise<string | null>;
}

export const CACHE_TOKEN = createToken<CacheClient>("CACHE_CLIENT");

@Injectable()
export class ProfileService {
  constructor(
    @Inject(CACHE_TOKEN) @Optional() private readonly cache?: CacheClient,
  ) {}
}
```

### All Provider Forms

```ts
@Module({
  providers: [
    // 1. Class shorthand (singleton by default)
    UsersService,

    // 2. Explicit class provider
    { provide: AbstractRepo, useClass: PostgresRepo, scope: "singleton" },

    // 3. Value provider
    { provide: API_KEY_TOKEN, useValue: process.env.API_KEY! },

    // 4. Sync or async factory provider
    {
      provide: CACHE_TOKEN,
      inject: [ConfigService, { token: LOGGER_TOKEN, optional: true }],
      scope: "singleton",
      useFactory: async (config: ConfigService, logger?: Logger) => {
        logger?.info("Connecting cache");
        return connectCache(config.getOrThrow("cacheUrl"));
      },
    },

    // 5. Alias provider (shares the exact same instance as target token)
    { provide: ALIAS_TOKEN, useExisting: UsersService },
  ],
})
export class AppModule {}
```

---

## Scopes & Scope Compatibility

| Scope | Behavior |
| --- | --- |
| `"singleton"` *(default)* | Created once during `app.init()` and shared across all requests. |
| `"request"` | Created once per HTTP request inside a `RequestContainer`, isolated across concurrent requests, and destroyed when the request completes. |
| `"transient"` | A brand-new instance is created for every injection site. |

```ts
@Injectable({ scope: "request" })
export class RequestContextService {
  readonly requestId = crypto.randomUUID();
}
```

### Strict Transitive Scope Safety

At `app.init()`, Modwire enforces scope safety across the entire dependency graph:

- A **`singleton` provider** cannot depend on a `request`-scoped provider (directly or transitively through `transient`) — throws `ScopeCompatibilityError`.
- An **explicit `scope: "singleton"` controller or middleware** also throws `ScopeCompatibilityError` if any transitive dependency is `request`-scoped.
- A controller or middleware with **no explicit scope** automatically promotes to `"request"` when it depends on a `request`-scoped provider.

---

## Lifecycle Hooks

Providers, controllers, and class middleware can implement any of three lifecycle interfaces:

```ts
import {
  Injectable,
  type OnApplicationShutdown,
  type OnModuleDestroy,
  type OnModuleInit,
} from "modwire";

@Injectable()
export class WorkerService
  implements OnModuleInit, OnModuleDestroy, OnApplicationShutdown
{
  async onModuleInit() {
    // Runs during app.init() in dependency creation order
  }

  async onModuleDestroy() {
    // Singletons: runs during app.close() in reverse creation order
    // Request-scoped: runs in finally at the end of EVERY request in reverse creation order
  }

  async onApplicationShutdown() {
    // Runs on singletons during app.close() after onModuleDestroy()
  }
}
```

### Request-Scoped Cleanup Guarantee

Every request-scoped provider, controller, and middleware created during `app.fetch()` is tracked by `RequestContainer`. In `App.fetch()`'s `finally` block, `RequestContainer.destroy()` invokes `onModuleDestroy()` in **reverse creation order** on both normal (`2xx`) and error (`4xx`/`5xx`) paths — even if one destroy hook throws, all remaining instances are still cleaned up.

## Actionable DI Diagnostics

Startup validation catches wiring issues before accepting traffic:
- **Missing provider**: Reports consumer class, parameter index, module name, and a **cross-module export hint** if the token exists in another module but wasn't exported/imported.
- **Circular dependencies**: Reports exact cycle traces (`ServiceA -> ServiceB -> ServiceA` or `ModuleA -> ModuleB -> ModuleA`).
- **Missing decorator metadata**: Clear `DependencyResolutionError` if a class with constructor params is missing `@Injectable()`/`@Controller()` or `@Inject()`.
