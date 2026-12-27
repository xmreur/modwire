# Getting Started with Modwire

## Prerequisites

- **Runtime**: **Bun `>= 1.5`**, **Node.js `>= 22`**, or **Deno**
- **TypeScript**: `^7` (peer dependency used by `modwire-cli` for static analysis)

## 1. Create a New Project

Install `modwire-cli` globally (or invoke it via `bunx` / `npx`) and scaffold a project:

```bash
bun add -g modwire-cli   # or: npm i -g modwire-cli / pnpm add -g modwire-cli
modwire new my-api
```

`modwire new` asks which package manager you want (`bun`, `pnpm`, `yarn`, or `npm`) and tailors `package.json`, `tsconfig.json`, and `tests/app.test.ts` to match (pass `--pm bun` or `--pm pnpm` to skip the prompt).

Generated structure:

```text
my-api/
├── package.json
├── tsconfig.json
├── .gitignore
├── src/
│   ├── app.module.ts     # Root @Module() with HealthController
│   └── main.ts           # ModwireFactory.create() + app.listen()
└── tests/
    └── app.test.ts       # Fast in-memory HTTP test via app.fetch()
```

Start the development server:

```bash
cd my-api
bun run dev               # or: pnpm run dev / npm run dev
```

When `modwire dev` runs, it automatically:
1. Analyzes your TypeScript source using TypeScript 7 (`Snapshot.update()` incrementally on every file save).
2. Writes `.modwire/metadata.json` (routes, JSON Schemas, thrown errors, security schemes) and `.modwire/context.d.ts` (typed custom `ctx` properties).
3. Serves interactive **Scalar API docs** at `http://127.0.0.1:3000/docs` and the **OpenAPI 3.1 spec** at `http://127.0.0.1:3000/openapi.json`.
4. Prints a startup route table and colored request/error logs for every request.

## 2. Generate Features & Sub-Modules

Use `modwire generate` (alias `mw g`) to scaffold modules, controllers, services, middleware, and full CRUD resources. Generated modules, controllers, and providers are **automatically wired into the nearest `@Module()`**:

```bash
# Full CRUD resource -> creates src/tasks/* with @Module({ prefix: "/tasks" }) and imports into AppModule
mw g resource tasks

# Nested sub-module -> creates src/auth/* and src/auth/sessions/*
mw g resource auth
mw g resource auth/sessions   # Auto-wired into AuthModule; inherits /auth -> /auth/sessions

# Individual schematics
mw g controller billing
mw g provider cache --scope singleton
mw g middleware auth-guard --class
```

See [CLI Reference](cli.md) for all schematics and flags (`--dry-run`, `--flat`, `--no-spec`, `--skip-import`).

## 3. Add Validation, Middleware & Database

- **Validation**: Pass any Standard Schema v1 validator (e.g. Zod, Valibot, ArkType) or `createJsonSchemaValidator()` to `@Body(schema)`, `@Query("page", schema)`, or `@Param("id", schema)` — or enable `autoValidate: true` on `ModwireFactory.create()`. See [OpenAPI 3.1 & Validation](openapi-and-validation.md).
- **Middleware & Typed Context**: Attach middleware via `app.use()`, `@Module({ middleware })`, `@Controller({ middleware })`, or `@UseMiddleware()`. Write custom properties via `ctx.set("user", user)` and `modwire dev` automatically types `ctx.user` across your app. See [Middleware & Request Context](middleware-and-context.md).
- **Database**: Wire NeoORM, Prisma, Drizzle, TypeORM, or Bun's native SQL/SQLite drivers in one line with `DatabaseModule.forRoot(db, { global: true })`. See [Database Module](database.md).

## 4. Test Without Starting a Server

Every Modwire app exposes the standard Fetch API `app.fetch(request)`:

```ts
import { describe, expect, test } from "bun:test";
import { ModwireFactory } from "modwire";
import { AppModule } from "../src/app.module.ts";

describe("my-api", () => {
  test("GET /api/v1/health returns ok", async () => {
    const app = await ModwireFactory.create(AppModule, { metadata: false });
    app.setGlobalPrefix("/api/v1");

    const res = await app.fetch(new Request("http://localhost/api/v1/health"));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: "ok", service: "my-api" });

    await app.close();
  });
});
```

Run tests with `bun test` (or `pnpm test` / `npm test`). See [Testing & Plugins](testing-and-plugins.md).

## 5. Build for Production

```bash
bun run build        # Emits dist/main.js + dist/metadata.json
bun run dist/main.js
```

Production builds require **zero TypeScript source files** and **zero TypeScript compiler** at runtime. See [Runtime Adapters & Deployment](adapters-and-deployment.md).
