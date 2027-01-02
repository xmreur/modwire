# CLI Reference (`modwire-cli`)

`modwire-cli` provides the `modwire` (and short alias `mw`) commands for scaffolding, code generation, incremental development, TypeScript 7 OpenAPI analysis, and production builds.

It runs natively on **Node.js 22+**, **Bun**, and **Deno**, and automatically detects your **project's runtime** (`bun`, `deno`, or `node`) when launching `dev`, `run`, and `build` (override anytime via `MODWIRE_RUNTIME=bun|node|deno`).

## Installation

```bash
bun add -g modwire-cli   # or: npm i -g modwire-cli / pnpm add -g modwire-cli
```

---

## Project & Code Generation

### `modwire new <name>` (alias: `n`)

Scaffolds a complete Modwire project and prompts for your preferred package manager (`bun`, `pnpm`, `yarn`, or `npm`). Tailors `package.json`, `tsconfig.json`, and `tests/app.test.ts` to the selected runtime (`bun:test` for Bun; `tsx` + `node:test` for Node.js).

```bash
modwire new my-api
modwire new my-api --pm pnpm --no-docs
modwire new my-api --skip-install --dry-run
```

| Flag | Description |
| --- | --- |
| `--pm <bun\|pnpm\|yarn\|npm>` | Package manager to use (skips interactive prompt) |
| `--no-docs` | Skip enabling Scalar `/docs` in `src/main.ts` |
| `--skip-install` | Skip running `<pm> install` |
| `--local <modwire-dir>` | Point dependencies to a local Modwire checkout |
| `--dry-run` | Preview files without writing to disk |
| `--force` | Overwrite an existing directory |

### `modwire generate <schematic> <name>` (alias: `g`)

Generates clean, zero-dead-code files and **automatically imports and registers** them into the nearest `@Module()` (unless `--skip-import` is passed).

| Schematic | Aliases | Generated Files | Auto-Wires Into |
| --- | --- | --- | --- |
| `module` | `mo` | `<name>.module.ts` | Nearest `@Module()` `imports` |
| `controller` | `co` | `<name>.controller.ts`, `<name>.controller.test.ts` | Nearest `@Module()` `controllers` |
| `provider` | `pr`, `service`, `s` | `<name>.service.ts`, `<name>.service.test.ts` | Nearest `@Module()` `providers` |
| `middleware` | `mi` | `<name>.middleware.ts` | — |
| `resource` | `res` | `<name>.service.ts`, `<name>.controller.ts`, `<name>.module.ts`, `<name>.test.ts` (+ `<name>.types.ts` when CRUD is enabled) | Nearest `@Module()` `imports` |

#### Resource Naming, CRUD Prompt & Plug-and-Play Sub-Modules

- When running `modwire g resource <name>` interactively, the CLI asks `Would you like to generate CRUD entry points? (Y/n)`.
  - **Yes (`--crud`)**: generates full CRUD endpoints, service methods, and `<name>.types.ts`.
  - **No (`--no-crud`)**: generates minimal `<name>.service.ts`, `<name>.controller.ts`, `<name>.module.ts`, and `<name>.test.ts` with no CRUD boilerplate or unused types file.
  - Non-interactive environments (CI, tests) and `--dry-run` skip the prompt and default to CRUD unless `--no-crud` is passed.
- Resource prefixes match the exact name you pass: `mw g res auth` → `prefix: "/auth"`, `mw g res users` → `prefix: "/users"`.
- Resources place `prefix: "/<name>"` on `@Module(...)` and `@Controller("/")` on their controller, so nested sub-modules automatically inherit their parent's prefix:

```bash
mw g res auth --no-crud    # Minimal auth module (prefix: "/auth"), wired into AppModule
mw g res orders --crud     # Full CRUD orders module (prefix: "/orders"), wired into AppModule
mw g res auth/sessions     # Creates src/auth/sessions/* (prefix: "/sessions"), wired into AuthModule -> /auth/sessions
```

#### Generator Flags

| Flag | Description |
| --- | --- |
| `--path <dir>` | Base directory (default: `src`) |
| `--scope <singleton\|request\|transient>` | DI scope for `provider` or `middleware --class` |
| `--class` | Generate DI class middleware (`implements ModwireMiddleware`) instead of function `Middleware` |
| `--crud` / `--no-crud` | Generate or skip CRUD entry points for `resource` (skips interactive prompt) |
| `--flat` | Generate files directly in `--path` without creating a subfolder |
| `--no-spec` | Skip generating `.test.ts` files |
| `--skip-import` | Do not auto-wire into the nearest `@Module()` |
| `--dry-run` | Preview file writes and `@Module()` edits without modifying disk |
| `--force` | Overwrite existing files |

---

## Development, Checking, OpenAPI & Build

All analysis commands default to `src/main.ts` (falling back to `src/index.ts`, then `index.ts`) and scope root-module & global-prefix detection strictly to that entry app so unrelated test fixtures or secondary apps are never mixed in.

### `modwire dev`
Watches TypeScript files, incrementally re-analyzes with TypeScript 7 `Snapshot.update()`, writes `.modwire/metadata.json` and `.modwire/context.d.ts`, restarts the app cleanly (`SIGTERM` → `SIGKILL` guard), enables `MODWIRE_DEV=1` request logging, and exits cleanly on `Ctrl-C`.

```bash
modwire dev [--entry src/main.ts] [--tsconfig tsconfig.json]
```

### `modwire check`
Runs full TypeScript 7 type checking, decorator & metadata validation, updates `.modwire/context.d.ts`, and exits non-zero on any error diagnostic.

```bash
modwire check [--entry src/main.ts] [--tsconfig tsconfig.json]
```

### `modwire openapi`
Extracts metadata, writes `.modwire/metadata.json` and `.modwire/context.d.ts`, and outputs the OpenAPI 3.1 JSON specification to `--out` (or stdout).

```bash
modwire openapi --out openapi.json --title "My API" --version "1.0.0"
```

### `modwire client`
Generates a zero-dependency, end-to-end typed Fetch SDK directly from `.modwire/metadata.json` (paths, params, query, headers, JSON & `multipart/form-data` bodies, SSE streams, responses, and standardized `ApiError` types).

```bash
# Analyze project + generate typed Fetch client
modwire client --out sdk/client.ts

# Generate instantly from existing .modwire/metadata.json (skips TS analysis)
modwire client --skip-analyze --out sdk/client.ts
modwire client --metadata .modwire/metadata.json --name createApiClient --out sdk/client.ts
```

```ts
import { ApiError, createClient } from "./sdk/client.ts";

const api = createClient({
  baseUrl: "http://localhost:3000",
  headers: () => ({ authorization: `Bearer ${token}` }),
});

const item = await api.items.create({ body: { name: "Widget" } });
```

### `modwire build`
Runs type checking + metadata extraction, bundles the production app into `--outdir` (default: `dist`) using `Bun.build` (for Bun projects) or `tsc` (for Node.js / Deno projects), and copies `metadata.json` alongside the bundle.

```bash
modwire build [--entry src/main.ts] [--outdir dist]
```

### `modwire run`
Ensures `.modwire/metadata.json` exists (unless `--skip-analyze`) and executes the entry point using the project's runtime.

```bash
modwire run [--entry src/main.ts] [--skip-analyze]
```

### `modwire --version` (aliases: `-v`, `version`)
Prints the installed `modwire-cli` version and exits.

```bash
modwire --version   # or: mw -v / mw version
```
