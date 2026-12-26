# Getting Started with Modwire

## Prerequisites

- **Bun** `>= 1.5` (primary runtime) or Node.js / Deno
- **TypeScript** `^7`

## Create a New Project

```bash
bun add -g modwire-cli
modwire new my-api
cd my-api
bun run dev
```

This scaffolds:
- `src/app.module.ts` — root `@Module()` with a starter `HealthController`
- `src/main.ts` — NestJS-style bootstrap using `ModwireFactory.create()` + `app.listen()`
- `tests/app.test.ts` — HTTP test using `app.fetch()`

When `bun run dev` runs, Modwire automatically:
1. Analyzes your TypeScript source using TypeScript 7 (`Snapshot.update()` incrementally on every save).
2. Writes `.modwire/metadata.json` for OpenAPI 3.1 and parameter coercion.
3. Serves interactive Scalar docs at `http://127.0.0.1:3000/docs` and the OpenAPI 3.1 spec at `http://127.0.0.1:3000/openapi.json`.
4. Prints a startup route table and colored request/error logs for every request.

## Generate Features

```bash
modwire g resource tasks                        # CRUD types, service, controller, module, test + auto-wires into AppModule
modwire g controller billing                    # Controller + test + auto-wires
modwire g provider cache --scope singleton      # Injectable service + test + auto-wires
modwire g middleware auth-guard --class         # Class-based DI middleware
```

## Production Build

```bash
bun run build   # Compiles metadata and bundles dist/main.js + dist/metadata.json
bun run dist/main.js
```

Production builds require zero TypeScript source files and zero TypeScript compiler at runtime.
