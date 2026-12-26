# Architecture

Modwire is built around explicit architecture, a portable Web Fetch core, and compile-time TypeScript 7 analysis.

## Portable Fetch Core & Runtime Adapters

The framework core (`src/core`, `src/http`, `src/modules`, `src/controllers`, `src/routing`, `src/container`, `src/middleware`, `src/openapi`) depends only on standard Web APIs (`Request`, `Response`, `Headers`, `URL`, `ReadableStream`).

Runtime-specific HTTP servers live in separate adapters:
- `modwire/adapters/bun` — `Bun.serve` (default on Bun)
- `modwire/adapters/node` — `node:http` (default on Node.js)
- `modwire/adapters/deno` — `Deno.serve` (default on Deno)

Calling `app.listen(port)` automatically selects the matching adapter for the active runtime, or you can pass a custom `ServerAdapter` via `AppOptions.adapter`.

## Six-Stage Lifecycle

1. **Metadata Registration** — Decorators write typed records into framework-owned `WeakMap` registries (`design:paramtypes` captured via an internal shim with zero `reflect-metadata` dependency).
2. **Module Compilation** — Explicit `imports` are walked, circular module dependencies are detected, provider visibility and `exports` are computed, and route prefixes + module middleware cascade outer-to-inner.
3. **DI Validation & Singleton Initialization** — Missing dependencies (with cross-module export hints), circular dependencies, and scope compatibility (`singleton` cannot depend on `request`, even transitively through `transient`) are enforced before any traffic is served.
4. **Route Compilation** — Internal segment radix trees (`static > :param > *wildcard`) are precompiled per HTTP method with flat middleware chains. There is intentionally no public `Router` API.
5. **Request Execution (`app.fetch()`)** — Matches route (`404` vs `405` + `HEAD` fallback), runs the unified middleware pipeline (`App → Module → Controller → Route → Handler`), normalizes return values to `Response`, and routes errors through the centralized error handler.
6. **Graceful Shutdown (`app.close()`)** — Stops any active server and runs `onModuleDestroy()` / `onApplicationShutdown()` in reverse creation order.
