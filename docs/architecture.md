# Architecture

Modwire is designed around four core invariants:

1. **Zero runtime dependencies**: Core `modwire` ships with no third-party packages (`reflect-metadata` is replaced by a tiny internal `WeakMap` shim).
2. **Portable Web Fetch core**: Everything in `src/core`, `src/http`, `src/modules`, `src/controllers`, `src/routing`, `src/container`, `src/middleware`, `src/openapi`, and `src/validation` relies exclusively on standard Web APIs (`Request`, `Response`, `Headers`, `URL`, `ReadableStream`).
3. **Explicit over implicit**: No filesystem-based route discovery; module imports, exports, dependency visibility, and middleware order are declared explicitly.
4. **Controller-only routing**: There is intentionally no public `Router` API — `@Controller()` classes registered inside `@Module()` are the single routing abstraction.

## Layered Architecture

```mermaid
flowchart TB
    subgraph Adapters["Runtime Adapters (src/adapters/*)"]
        Bun["modwire/adapters/bun\n(Bun.serve)"]
        Node["modwire/adapters/node\n(node:http)"]
        Deno["modwire/adapters/deno\n(Deno.serve)"]
        Edge["Serverless / Tests\n(app.fetch direct)"]
    end

    subgraph Core["Portable Fetch Core (modwire)"]
        App["App & ModwireFactory"]
        Mod["ModuleCompiler\n(Graph, Visibility, Global, Prefixes)"]
        DI["DI Container & RequestContainer\n(Singleton / Request / Transient)"]
        Route["Internal Segment Radix Tree\n(static > :param > *wildcard)"]
        Pipe["Unified Middleware Pipeline\n(App → Module → Controller → Route → Handler)"]
        HTTP["Bounded Body Parser, Cookies, Validation, Error Formatter"]
    end

    subgraph CLI["Compile-Time CLI (modwire-cli)"]
        TS7["TypeScript 7 Static Analyzer\n(typescript/async + Snapshot.update)"]
        Meta[".modwire/metadata.json\n(OpenAPI 3.1 + Coercion/Validation)"]
        CtxDts[".modwire/context.d.ts\n(Typed RequestContextExtensions)"]
    end

    Bun --> App
    Node --> App
    Deno --> App
    Edge --> App
    App --> Mod
    App --> DI
    App --> Route
    App --> Pipe
    Pipe --> HTTP
    TS7 --> Meta
    TS7 --> CtxDts
    Meta -. "autoLoadMetadata()" .-> App
```

## Six-Stage Application Lifecycle

### 1. Metadata Registration (Class Load Time)
Decorators (`@Module`, `@Controller`, `@Get`–`@Head`, `@HttpCode`, `@Header`, `@BodyLimit`, `@UseMiddleware`, `@Injectable`, `@Inject`, `@Optional`, `@ApiOperation`, `@ApiResponse`) write typed records into framework-owned `WeakMap` stores in `MetadataRegistry`.

TypeScript's `experimentalDecorators` + `emitDecoratorMetadata` emits `design:paramtypes`, which Modwire captures via an internal `Reflect.metadata` shim without requiring the `reflect-metadata` package. Method and class decorators are strictly **order-independent**.

### 2. Module Compilation (`app.init()`)
`ModuleCompiler` walks explicit `imports` starting from the root `@Module()`:
- Detects circular module imports with exact cycle traces.
- Deduplicates diamond imports of shared modules.
- Computes provider visibility (`ownProviders` + direct `imports`' exports + `@Module({ global: true })` exports).
- Cascades module `prefix` and `middleware` outer-to-inner to imported sub-modules and controllers.

### 3. DI Validation & Singleton Initialization (`app.init()`)
Before serving any traffic, `Container.validate()` verifies the entire graph:
- Rejects missing providers with consumer name, parameter index, module name, and a cross-module export hint if the token exists in another module.
- Detects circular dependency chains with exact cycle traces.
- Enforces transitive scope compatibility: `singleton` providers and explicit `scope: "singleton"` controllers/middleware throw `ScopeCompatibilityError` if any transitive dependency (including through `transient`) is `request`-scoped. Unspecified controller/middleware scopes auto-promote to `request`.
- Instantiates singletons and invokes `onModuleInit()` in creation order.

### 4. Route Compilation (`app.init()`)
`RouteCompiler` precompiles one internal segment radix tree per HTTP method with flat middleware chains:
- Match precedence: **static segment > `:param` segment > `*wildcard` segment**.
- Rejects duplicate routes, conflicting parameter names at the same segment level, and non-terminal wildcards at startup.
- Automatically supports `HEAD` fallback to `GET` routes and distinguishes `404 Not Found` from `405 Method Not Allowed` (with an `Allow` header).

### 5. Request Execution (`app.fetch(request, info?)`)

```mermaid
sequenceDiagram
    participant Client
    participant Logger as Dev Logger (Outermost)
    participant App as App.fetch()
    participant Pipe as Middleware Pipeline
    participant Handler as Controller Handler
    participant ReqDI as RequestContainer

    Client->>Logger: Request
    Logger->>App: match route / create RequestContext
    App->>Pipe: App → Module → Controller → Route
    Pipe->>Handler: extract & validate params/body
    Handler-->>Pipe: value or Response
    Pipe-->>App: Response (headers + cookies merged)
    App->>ReqDI: finally: destroy() (reverse onModuleDestroy)
    App-->>Logger: Response (or standardized error JSON)
    Logger-->>Client: Response
```

- Built-in request logging wraps error handling so `404`, `405`, `413`, `422`, `429`, and `500` responses are always logged.
- Middleware-set headers and `Set-Cookie` headers (preserved via `headers.getSetCookie()`) are merged onto both normal and error responses.
- Built-in `/openapi.json` and `/docs` endpoints run through app-level middleware so CORS and security headers apply consistently.
- `RequestContainer.destroy()` runs in `finally` at the end of every request (success or error), invoking `onModuleDestroy()` in reverse creation order on all request-scoped instances.

### 6. Graceful Shutdown (`app.close()`)
Stops any active server handle, invokes `onModuleDestroy()` and `onApplicationShutdown()` on singletons in reverse creation order, and runs plugin `onClose()` hooks.

## Compile-Time Metadata Separation

Runtime execution never imports TypeScript or `modwire-cli`. Instead, `modwire-cli` runs TypeScript 7's Go-backed async compiler (`typescript/async`) during `dev`, `check`, `openapi`, or `build` to emit:

- **`.modwire/metadata.json`** — routes, JSON Schemas, parameter types, thrown error hints, and detected OpenAPI security schemes (auto-loaded at startup by `ModwireFactory.create()` via guarded dynamic `node:fs` import so non-FS edge runtimes skip cleanly).
- **`.modwire/context.d.ts`** — `declare module "modwire"` augmentation of `RequestContextExtensions` inferred from middleware `ctx.set()` / `ctx.<prop> = ...` assignments.
