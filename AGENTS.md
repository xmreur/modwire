# AGENTS.md

Guidelines for AI coding agents and contributors working on **Modwire** (`modwire` + `modwire-cli`).

## Git Workflow & Branching (Required)

- **Never commit new features, bug fixes, or refactors directly to `main`.**
- Always create a dedicated branch off `main` using a conventional prefix before making changes:
  - `feat/<short-name>` — new features or capabilities (e.g. `feat/websockets`, `feat/cache-module`)
  - `fix/<short-name>` — bug fixes (e.g. `fix/cookie-parsing`, `fix/cli-global-install`)
  - `refactor/<short-name>` — internal restructuring without behavior changes
  - `docs/<short-name>` — documentation-only updates
  - `test/<short-name>` — test-only additions or improvements
  - `chore/<short-name>` — build scripts, dependencies, or release maintenance
- Use Conventional Commits (`feat:`, `fix:`, `refactor:`, `docs:`, `test:`, `chore:`) with optional scopes like `feat(cli):` or `fix(di):`.
- Keep changes focused per branch and open a PR into `main` once all checks pass.

## Repository Layout

Single repository with a Bun workspace publishing two separate npm packages:

- **`modwire`** (repo root — [package.json](package.json))
  - `src/core/` — `App`, `ModwireFactory`, `RequestContext`, `MetadataRegistry`, errors, metadata auto-loader
  - `src/modules/` — `@Module()` and `ModuleCompiler` (explicit graph, visibility, exports, prefix/middleware cascading)
  - `src/controllers/` — `@Controller()`, `@UseMiddleware()`, HTTP method & parameter decorators
  - `src/routing/` — **internal** segment radix-tree route compiler & matcher (never export as a public `Router`)
  - `src/container/` — DI container (`singleton`, `request`, `transient`), `Token<T>`, providers, scope compatibility enforcement
  - `src/middleware/` — unified middleware pipeline (`App → Module → Controller → Route → Handler`) and `ModwireMiddleware`
  - `src/http/` — cookie parsing/serialization, lazy body parsing, response normalization
  - `src/openapi/` — OpenAPI 3.1 generator, automatic error schemas, Scalar renderer, optional escape-hatch decorators
  - `src/validation/` — Standard Schema v1 runner, `$ref`-aware JSON Schema validator, primitive param coercion
  - `src/testing/` — `Test.createTestingModule()` with graph-wide `.overrideProvider()`
  - `src/config/`, `src/logging/`, `src/security/` — modular built-in utilities
  - `src/adapters/{bun,node,deno}/` — runtime-specific HTTP server adapters
- **`modwire-cli`** (`cli/` — [cli/package.json](cli/package.json))
  - `cli/index.ts` — CLI entrypoint (`modwire` / `mw`) with lazy command imports
  - `cli/commands/` — `new`, `generate` (`g`), `dev`, `check`, `openapi`, `build`, `run`
  - `cli/compiler/` — TypeScript 7 (`typescript/async`) static analyzer, `Snapshot.update()` incremental support, type-to-JSON-Schema converter
  - `cli/generators/` — naming helpers, safe file writer, templates, `@Module()` auto-wiring
- `tests/` — `unit/`, `integration/`, `openapi/`, `cli/`, `benchmarks/`
- `docs/` — architecture, getting-started, OpenAPI/validation, testing/plugins, roadmap
- `scripts/build-packages.ts` — builds ESM JS + `.d.ts` into `dist/` and `cli/dist/`

## Architectural Constraints

1. **Zero runtime dependencies in `modwire`**: Never add third-party runtime packages to root `dependencies` (no `reflect-metadata`, no external routers).
2. **Portable Fetch API core**: Core modules (`src/core`, `src/http`, `src/modules`, `src/controllers`, `src/routing`, `src/container`, `src/middleware`, `src/openapi`, `src/validation`) must stay runtime-independent. Runtime-specific server APIs belong exclusively under `src/adapters/*`.
3. **No public `Router` API**: Controllers registered inside `@Module()` are the only public route-definition abstraction.
4. **Explicit over implicit**: No filesystem-based module discovery; module imports, exports, and dependency visibility are explicit.
5. **CLI/runtime separation**: Files inside `cli/` must import from `"modwire"` (never relative `../src/` paths) and keep command imports lazy in `cli/index.ts` so `modwire new` / `modwire g` / `--help` stay fast.
6. **Strict TypeScript 7**: Respect `strict`, `noUncheckedIndexedAccess`, `noImplicitOverride`, `verbatimModuleSyntax` (always use `import type` for type-only imports), `experimentalDecorators`, and `emitDecoratorMetadata`.
7. **Accurate OpenAPI**: Never silently emit misleading schemas; report unsupported/ambiguous constructs via `AnalyzerDiagnostic`.

## Verification Commands

Run before committing or finishing any task:

```bash
bun test                               # Run all unit, integration, OpenAPI, and CLI tests
bun run typecheck                      # TypeScript 7 strict type check (bun check)
bun run lint                           # Lint all source and test files (bun lint)
bun run build                          # Build dist/ (.js + .d.ts) and cli/dist/
```

Optional checks for performance or packaging changes:

```bash
bun run tests/benchmarks/http.bench.ts # HTTP throughput benchmark
bun pm pack --dry-run                  # Verify modwire tarball contents
cd cli && bun pm pack --dry-run        # Verify modwire-cli tarball contents
```

## Development Rules & Conventions

### Decorators, DI & Scopes
- **No `reflect-metadata` dependency**: Constructor injection uses `experimentalDecorators` + `emitDecoratorMetadata` captured by Modwire's internal `WeakMap` shim in `src/core/metadata.ts`, overridden by explicit `@Inject(TOKEN)` and `@Optional()`.
- **Order-independent decorators**: Method and class decorators (`@HttpCode`, `@Header`, `@UseMiddleware`, `@ApiOperation`, `@ApiResponse`) must produce identical results regardless of vertical stacking order.
- **Idiomatic TypeScript over wrapper helpers**: Prefer clean class/interface signatures (`implements ModwireMiddleware`, `Middleware`, `Provider`, `ModwirePlugin`) rather than artificial `define*()` wrapper functions.
- **Strict scope safety**: Enforce transitive scope compatibility at `app.init()`. `singleton` providers and explicit `scope: "singleton"` controllers/middleware must throw `ScopeCompatibilityError` if any transitive dependency (including through `transient`) is `request`-scoped. Unspecified controller/middleware scopes auto-promote to `request`.
- **Actionable DI errors**: Missing provider errors must report the consumer, parameter index, module, and a cross-module export hint if the token exists in another module.

### Middleware, HTTP & Error Handling
- **Single unified middleware pipeline**: Keep one pipeline (`App → Module (outer → inner) → Controller → Route → Handler`) supporting both function `Middleware` and `@Injectable()` class `ModwireMiddleware` — do not add overlapping concepts (guards, interceptors, pipes).
- **Standardized error contract**: All framework and `AppError` responses must follow `{ status, code, message, details }` and mask unexpected `500` error details outside dev mode (`includeErrorDetails`).
- **Preserve headers across normal and error paths**: Middleware-set headers (e.g. `x-request-id`) and cookies must be merged onto both normal and error responses. Always use `headers.getSetCookie()` when copying `Set-Cookie` headers so multiple cookies are never comma-merged.
- **Outermost dev logging**: Built-in request logging wraps `errorHandler` in `App.fetch()` so `404`/`405`/`422`/`429`/`500` responses are always logged. Auto-enable under `MODWIRE_DEV=1` and keep silent by default in tests (`bun test`).
- **Apply app middleware to `/openapi.json` & `/docs`**: Route built-in OpenAPI and Scalar endpoints through app-level middleware so `enableCors()` and security headers apply cleanly.
- **Bounded in-memory state**: Stateful middleware (such as `rateLimitMiddleware`) must evict expired entries and enforce a cap (`maxBuckets`) without leaking background timers.

### Bootstrapping & Runtime Portability
- **Fluent post-create configuration**: `app.use()`, `app.enableCors()`, `app.enableSecurityHeaders()`, and `app.setGlobalPrefix()` must work cleanly between `ModwireFactory.create()` and `app.listen()`, and throw `APP_ALREADY_LISTENING` once listening.
- **Safe metadata auto-loading**: `autoLoadMetadata()` must use guarded dynamic `node:fs` imports so non-FS edge runtimes gracefully skip file loading without crashing.
- **Adapter auto-selection**: `app.listen()` dynamically loads `bun` → `deno` → `node` adapters without importing runtime-specific APIs at module load time in core.

### TypeScript 7 Analyzer, OpenAPI & CLI
- **Incremental `Snapshot.update()`**: In `modwire dev`, always update the retained TS 7 snapshot with `ensurePrograms: true`, `fileNotifications`, and a `fileSystem: { kind: "layer" }` overlay for changed files, and guard child restarts with a `SIGTERM` → `SIGKILL` timeout.
- **Automatic interprocedural OpenAPI inference**: `ProjectAnalyzer` must follow controller → service → helper calls and attached middleware (`@Module`, `@Controller`, `@UseMiddleware`) to automatically document thrown `HttpError`/`AppError` responses and `components.securitySchemes` (`bearerAuth`, `basicAuth`, `apiKeyAuth`, `cookieAuth`) + per-operation `security` without requiring manual decorators.
- **Runtime/OpenAPI parity**: Keep `autoCoerce` (default `true` when metadata is loaded), `$ref`-aware `autoValidate`, and Standard Schema v1 (`~standard`) aligned with extracted OpenAPI types.
- **Global CLI reliability**: `cli/index.ts` must lazy-import commands so `--help`, `new`, and `g` start fast; `cli/package.json` must list `modwire` and `typescript` in `dependencies` and ship `cli/LICENSE` via `scripts/build-packages.ts`.
- **Clean code generation**: `modwire g` schematics must auto-wire generated modules, controllers, and providers into the nearest `@Module()` (unless `--skip-import`), generate zero dead code, and support `--dry-run`.

### Testing & Repo Hygiene
- Keep tests fast and isolated by using `app.fetch(new Request(...))` and `Test.createTestingModule()` rather than opening real sockets unless testing an adapter.
- Use `port: 0` with `gracefulShutdown: false` and `banner: false` in adapter tests, and always call `await app.close()` / `await handle.stop()` in `finally`.
- Do not commit generated artifacts (`dist/`, `cli/dist/`, `.modwire/`, `openapi.json`, `cli/LICENSE`).
