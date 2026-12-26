# modwire-cli

Official CLI, TypeScript 7 OpenAPI analyzer, and NestJS-style code generator for the **Modwire** backend framework.

## Installation

```bash
bun add -d modwire-cli
# or globally
bun add -g modwire-cli
```

## Commands

```bash
# Project & Code Generation
modwire new <project-name>
modwire g module <name>
modwire g controller <name>
modwire g provider <name> [--scope singleton|request|transient]
modwire g middleware <name> [--class] [--flat]
modwire g resource <name>

# Development, OpenAPI & Production
modwire dev [--entry src/main.ts]
modwire check [--entry src/main.ts]
modwire openapi [--out openapi.json]
modwire build [--outdir dist]
modwire run [--entry src/main.ts]
```
