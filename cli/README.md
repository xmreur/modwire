# modwire-cli

Official CLI, TypeScript 7 OpenAPI 3.1 analyzer, and NestJS-style code generator for the **Modwire** backend framework.

Works across **Node.js 22+**, **Bun**, and **Deno**.

## Installation

```bash
# Global install (provides `modwire` and `mw` commands)
bun add -g modwire-cli     # or: npm i -g modwire-cli / pnpm add -g modwire-cli

# Or local devDependency
bun add -d modwire-cli
```

## Commands

### Project & Code Generation

```bash
# Scaffold a new project (prompts for bun / pnpm / yarn / npm, or pass --pm)
modwire new my-api
modwire new my-api --pm pnpm --no-docs

# Generate schematics (auto-wires into nearest @Module() unless --skip-import)
modwire g module auth                          # @Module()
modwire g controller users                     # @Controller() + test
modwire g provider audit --scope request       # @Injectable() service + test
modwire g middleware timing                    # Function Middleware
modwire g middleware auth-guard --class        # DI class ModwireMiddleware
modwire g resource orders                      # Resource module (prompts for CRUD entry points)
modwire g resource auth --no-crud              # Minimal resource module without CRUD boilerplate
modwire g resource auth/sessions               # Nested sub-module auto-wired into AuthModule
```

### Development, Validation, OpenAPI & Production

```bash
modwire dev [--entry src/main.ts]              # Incremental TS 7 watch + auto-restart
modwire check [--entry src/main.ts]            # Type-check + decorator/metadata validation + context.d.ts
modwire openapi [--out openapi.json]           # Emit .modwire/metadata.json, context.d.ts & OpenAPI 3.1
modwire build [--outdir dist]                  # Bundle production JS + metadata (no TS compiler at runtime)
modwire run [--entry src/main.ts]              # Prepare metadata and execute the application
```

## Common Flags

| Flag | Description |
| --- | --- |
| `--entry <file>` | Application entry point (defaults to `src/main.ts`, then `src/index.ts`, `index.ts`) |
| `--cwd <dir>` | Working directory (default: `process.cwd()`) |
| `--tsconfig <file>` | Custom `tsconfig.json` path |
| `--pm <bun\|pnpm\|yarn\|npm>` | Package manager for `new` (skips interactive prompt) |
| `--scope <singleton\|request\|transient>` | DI scope for `g provider` / `g middleware --class` |
| `--class` | Generate a DI class middleware (`implements ModwireMiddleware`) |
| `--crud` / `--no-crud` | Generate or skip CRUD entry points for `g resource` (skips interactive prompt) |
| `--flat` | Generate files directly in `--path` without a subfolder |
| `--no-spec` | Skip generating test files |
| `--skip-import` | Skip auto-wiring into the nearest `@Module()` |
| `--dry-run` | Preview generated files and module updates without writing to disk |
| `--force` | Overwrite existing files |
| `-v`, `--version` | Print the installed `modwire-cli` version |
| `-h`, `--help` | Show CLI help |

For full documentation, see [docs/cli.md](https://github.com/xmreur/modwire/blob/main/docs/cli.md).

## License

MIT
