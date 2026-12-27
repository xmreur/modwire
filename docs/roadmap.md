# Roadmap

## Completed (v0.1 Foundation)

- Core portable Fetch runtime (`App`, `ModwireFactory`, `RequestContext`, lifecycle hooks)
- Explicit `@Module()` graph with visibility boundaries, re-exports, and prefix/middleware cascading
- `@Controller()` routing on an internal segment radix tree (all 7 HTTP methods, `HEAD` fallback, `404`/`405`)
- Constructor DI (`singleton`, `request`, `transient`) with zero `reflect-metadata` dependency and scope compatibility enforcement
- Unified middleware pipeline (`App → Module → Controller → Route → Handler`) with class-based DI middleware
- Official `modwire-cli` (`new`, `generate`/`g` with `@Module()` auto-wiring, `dev` with TS 7 `Snapshot.update()`, `check`, `openapi`, `build`, `run`)
- Automatic OpenAPI 3.1 generation (interprocedural controller/service/middleware error scanning + built-in Scalar UI)
- Runtime adapters for Bun, Node.js, and Deno
- Standard Schema v1 validation, `autoCoerce`, `autoValidate`, `Test.createTestingModule()`, plugins, and built-in `Config`, `Logger`, and `Security` utilities
- Modular `modwire/database` (NeoORM default integration, ORM pass-through, multi-connection tokens, health checks) and `modwire/database/bun` (`BunSqlDriver` & `BunSqliteDriver`)

## Planned Future Modules

These official modular packages are intentionally deferred beyond the core framework release so the core stays lean and zero-dependency:

- **Caching**: Pluggable cache module (in-memory LRU, Redis)
- **Queues**: Background job queues & workers
- **Events**: Typed in-process & distributed event bus
- **WebSockets**: First-class WebSocket gateways built on runtime adapters
