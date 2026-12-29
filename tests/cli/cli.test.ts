import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ProjectAnalyzer } from "../../cli/compiler/analyzer.ts";
import { runCli } from "../../cli/index.ts";

const REPO_ROOT = path.resolve(import.meta.dir, "../..");
const FIXTURE_FILE = path.resolve(
  import.meta.dir,
  "../openapi/fixtures/sample-app.ts",
);

async function setupTempProject(tmpDir: string): Promise<void> {
  await symlink(
    path.join(REPO_ROOT, "node_modules"),
    path.join(tmpDir, "node_modules"),
  );
  await writeFile(
    path.join(tmpDir, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: {
        lib: ["ESNext"],
        target: "ESNext",
        module: "Preserve",
        moduleResolution: "bundler",
        allowImportingTsExtensions: true,
        noEmit: true,
        strict: true,
        skipLibCheck: true,
        types: ["bun"],
        experimentalDecorators: true,
        emitDecoratorMetadata: true,
      },
    }),
    "utf8",
  );
}

describe("modwire CLI", () => {
  test("check command validates fixture without errors", async () => {
    const warnings: string[] = [];
    const origError = console.error;
    console.error = (...args: unknown[]) => {
      warnings.push(args.map(String).join(" "));
    };
    try {
      const code = await runCli(["check", "--entry", FIXTURE_FILE]);
      expect(code).toBe(0);
    } finally {
      console.error = origError;
    }
    expect(warnings.some((w) => w.includes("MODWIRE_DYNAMIC_RESPONSE"))).toBe(
      true,
    );
  });

  test("openapi command writes .modwire/metadata.json and OpenAPI 3.1 output file", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "modwire-cli-test-"));
    const warnings: string[] = [];
    const origError = console.error;
    console.error = (...args: unknown[]) => {
      warnings.push(args.map(String).join(" "));
    };
    try {
      const outPath = path.join(tmpDir, "openapi.json");
      const code = await runCli([
        "openapi",
        "--cwd",
        tmpDir,
        "--entry",
        FIXTURE_FILE,
        "--out",
        outPath,
        "--title",
        "CLI Generated API",
        "--version",
        "0.5.0",
      ]);

      expect(code).toBe(0);
      expect(warnings.some((w) => w.includes("MODWIRE_DYNAMIC_RESPONSE"))).toBe(
        true,
      );

      const spec = JSON.parse(await readFile(outPath, "utf8")) as {
        openapi: string;
        info: { title: string; version: string };
        paths: Record<string, unknown>;
      };
      expect(spec.openapi).toBe("3.1.0");
      expect(spec.info).toEqual({ title: "CLI Generated API", version: "0.5.0" });
      expect(spec.paths["/api/v1/users"]).toBeDefined();

      const metaRaw = await readFile(
        path.join(tmpDir, ".modwire", "metadata.json"),
        "utf8",
      );
      const meta = JSON.parse(metaRaw) as { version: number; routes: unknown[] };
      expect(meta.version).toBe(1);
      expect(meta.routes.length).toBe(6);
    } finally {
      console.error = origError;
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  test("build command bundles production JS + metadata and runs cleanly without TS compiler", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "modwire-build-test-"));
    try {
      await setupTempProject(tmpDir);
      const entryFile = path.join(tmpDir, "src", "main.ts");
      await Bun.write(
        entryFile,
        `import { App, Controller, Get, Module } from "${path.join(REPO_ROOT, "src/index.ts")}";

@Controller("/ping")
class PingController {
  @Get("/")
  ping(): { pong: boolean } {
    return { pong: true };
  }
}

@Module({ controllers: [PingController] })
class AppModule {}

const app = new App({ module: AppModule });
await app.init();
const res = await app.fetch(new Request("http://localhost/ping"));
console.log(await res.text());
await app.close();
`,
      );

      const code = await runCli([
        "build",
        "--cwd",
        tmpDir,
        "--entry",
        entryFile,
        "--outdir",
        "dist",
      ]);
      expect(code).toBe(0);
      expect(existsSync(path.join(tmpDir, "dist/main.js"))).toBe(true);
      expect(existsSync(path.join(tmpDir, "dist/metadata.json"))).toBe(true);
      expect(existsSync(path.join(tmpDir, ".modwire/metadata.json"))).toBe(true);

      // Execute the compiled bundle directly to prove it runs cleanly
      const proc = Bun.spawn(["bun", "run", path.join(tmpDir, "dist/main.js")], {
        cwd: tmpDir,
        stdout: "pipe",
        stderr: "pipe",
      });
      const exitCode = await proc.exited;
      const stdout = await new Response(proc.stdout).text();
      expect(exitCode).toBe(0);
      expect(stdout.trim()).toBe('{"pong":true}');
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  test("run command prepares metadata and executes the application entry point", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "modwire-run-test-"));
    try {
      await setupTempProject(tmpDir);
      const entryFile = path.join(tmpDir, "index.ts");
      await Bun.write(
        entryFile,
        `import { Controller, Get, Module, ModwireFactory } from "${path.join(REPO_ROOT, "src/index.ts")}";

@Controller("/status")
class StatusController {
  @Get("/")
  status(): { alive: boolean } {
    return { alive: true };
  }
}

@Module({ controllers: [StatusController] })
class AppModule {}

const app = await ModwireFactory.create(AppModule);
const res = await app.fetch(new Request("http://localhost/status"));
if (res.status !== 200) process.exit(1);
await app.close();
`,
      );

      const code = await runCli(["run", "--cwd", tmpDir, "--entry", entryFile]);
      expect(code).toBe(0);
      expect(existsSync(path.join(tmpDir, ".modwire/metadata.json"))).toBe(true);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  test("ProjectAnalyzer incremental Snapshot.update() picks up file edits without recreating the API", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "modwire-inc-test-"));
    const analyzer = new ProjectAnalyzer();
    try {
      const file = path.join(tmpDir, "app.ts");
      const srcImport = path.join(REPO_ROOT, "src/index.ts");

      await writeFile(
        file,
        `import { Controller, Get, Module } from "${srcImport}";

@Controller("/v1")
class V1Controller {
  @Get("/one")
  one(): { a: number } { return { a: 1 }; }
}

@Module({ controllers: [V1Controller] })
class AppModule {}
`,
        "utf8",
      );

      const first = await analyzer.analyze({
        cwd: tmpDir,
        rootFiles: [file],
        incremental: true,
      });
      expect(first.routes.map((r) => r.path)).toEqual(["/v1/one"]);

      // Edit file on disk to add a second route
      await writeFile(
        file,
        `import { Controller, Get, Module } from "${srcImport}";

@Controller("/v1")
class V1Controller {
  @Get("/one")
  one(): { a: number } { return { a: 1 }; }

  @Get("/two")
  two(): { b: string } { return { b: "ok" }; }
}

@Module({ controllers: [V1Controller] })
class AppModule {}
`,
        "utf8",
      );

      const second = await analyzer.analyze({
        cwd: tmpDir,
        rootFiles: [file],
        incremental: true,
        changedFiles: [file],
      });
      expect(second.routes.map((r) => r.path)).toEqual(["/v1/one", "/v1/two"]);
    } finally {
      await analyzer.close();
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  test("extracts middleware ctx.set() custom properties and generates .modwire/context.d.ts", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "modwire-ctx-dts-"));
    try {
      const typesFile = path.join(tmpDir, "auth.types.ts");
      const entryFile = path.join(tmpDir, "main.ts");
      const srcImport = path.join(REPO_ROOT, "src/index.ts");

      await writeFile(
        typesFile,
        `export interface AuthUser {
  id: string;
  email: string;
}
`,
        "utf8",
      );

      await writeFile(
        entryFile,
        `import {
  Controller,
  Get,
  Module,
  UseMiddleware,
  type Middleware,
} from "${srcImport}";
import type { AuthUser } from "./auth.types.ts";

const authMw: Middleware = async (ctx, next) => {
  const user: AuthUser = { id: "1", email: "ada@example.com" };
  ctx.set("user", user);
  ctx.set("tenantId", "acme");
  return next();
};

@Controller("/me")
@UseMiddleware(authMw)
class MeController {
  @Get("/")
  me(): { ok: boolean } {
    return { ok: true };
  }
}

@Module({ controllers: [MeController] })
class AppModule {}
`,
        "utf8",
      );

      const code = await runCli([
        "check",
        "--cwd",
        tmpDir,
        "--entry",
        entryFile,
        "--tsconfig",
        path.join(REPO_ROOT, "tsconfig.json"),
      ]);
      expect(code).toBe(0);

      const dtsPath = path.join(tmpDir, ".modwire/context.d.ts");
      expect(existsSync(dtsPath)).toBe(true);
      const dts = await readFile(dtsPath, "utf8");
      expect(dts).toContain("declare global");
      expect(dts).toContain("interface ModwireContextExtensions");
      expect(dts).toContain('user: import("../auth.types.ts").AuthUser;');
      expect(dts).toContain("tenantId: string;");

      // Verify TypeScript 7 actually merges .modwire/context.d.ts against compiled dist/index.d.ts
      // so both ctx.get("user") and ctx.user are typed as AuthUser with zero casts
      const distImport = path.join(REPO_ROOT, "dist/index.js");
      await writeFile(
        path.join(tmpDir, "tsconfig.json"),
        JSON.stringify({
          compilerOptions: {
            target: "ESNext",
            module: "Preserve",
            moduleResolution: "bundler",
            experimentalDecorators: true,
            emitDecoratorMetadata: true,
            strict: true,
            noEmit: true,
            skipLibCheck: true,
          },
          include: ["./**/*.ts", "./.modwire/**/*.d.ts"],
        }),
        "utf8",
      );
      await writeFile(
        entryFile,
        `import {
  Controller,
  Ctx,
  Get,
  Module,
  UseMiddleware,
  type Middleware,
  type RequestContext,
} from "${distImport}";
import type { AuthUser } from "./auth.types.ts";

const authMw: Middleware = async (ctx, next) => {
  const user: AuthUser = { id: "1", email: "ada@example.com" };
  ctx.set("user", user);
  ctx.set("tenantId", "acme");
  return next();
};

@Controller("/me")
@UseMiddleware(authMw)
class MeController {
  @Get("/")
  me(@Ctx() ctx: RequestContext): { email: string; id: string; tenant: string } {
    const user = ctx.get("user");
    return { email: user.email, id: ctx.user.id, tenant: ctx.tenantId };
  }
}

@Module({ controllers: [MeController] })
class AppModule {}
`,
        "utf8",
      );

      const secondCheck = await runCli([
        "check",
        "--cwd",
        tmpDir,
        "--entry",
        entryFile,
      ]);
      expect(secondCheck).toBe(0);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  test("qualifies intersection, union, and generic types in .modwire/context.d.ts so ctx.get() is never any", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "modwire-ctx-complex-"));
    try {
      const typesFile = path.join(tmpDir, "query-types.ts");
      const entryFile = path.join(tmpDir, "main.ts");
      const distImport = path.join(REPO_ROOT, "dist/index.js");

      await writeFile(
        typesFile,
        `export interface UserVisible {
  id: string;
  email: string;
}

export interface SessionVisible {
  id: string;
  tokenHash: string;
}

export type SessionRelations<With extends { readonly user?: true }> = {
  [K in keyof With]: K extends "user" ? UserVisible : never;
};
`,
        "utf8",
      );

      await writeFile(
        path.join(tmpDir, "tsconfig.json"),
        JSON.stringify({
          compilerOptions: {
            target: "ESNext",
            module: "Preserve",
            moduleResolution: "bundler",
            experimentalDecorators: true,
            emitDecoratorMetadata: true,
            strict: true,
            noEmit: true,
            skipLibCheck: true,
          },
          include: ["./**/*.ts", "./.modwire/**/*.d.ts"],
        }),
        "utf8",
      );

      await writeFile(
        entryFile,
        `import {
  Controller,
  Post,
  Module,
  UseMiddleware,
  type Middleware,
} from "${distImport}";
import type { SessionRelations, SessionVisible, UserVisible } from "./query-types.ts";

declare function loadSession(): Promise<
  (SessionVisible & SessionRelations<{ readonly user: true }>) | null
>;
declare function loadMaybeUser(): UserVisible | null;

const authMw: Middleware = async (ctx, next) => {
  const session = await loadSession();
  if (!session) throw new Error("unauthorized");
  ctx.set("session", session);
  const maybeUser = loadMaybeUser();
  ctx.set("maybeUser", maybeUser);
  const roles: Array<UserVisible> = [session.user];
  ctx.set("users", roles);
  return next();
};

@Controller("/auth")
@UseMiddleware(authMw)
class AuthController {
  @Post("/verify")
  verify(): { ok: boolean } {
    return { ok: true };
  }
}

@Module({ controllers: [AuthController] })
class AppModule {}
`,
        "utf8",
      );

      const firstCheck = await runCli([
        "check",
        "--cwd",
        tmpDir,
        "--entry",
        entryFile,
      ]);
      expect(firstCheck).toBe(0);

      const dtsPath = path.join(tmpDir, ".modwire/context.d.ts");
      expect(existsSync(dtsPath)).toBe(true);
      const dts = await readFile(dtsPath, "utf8");
      expect(dts).toContain(
        'session: import("../query-types.ts").SessionVisible & import("../query-types.ts").SessionRelations<{ readonly user: true; }>;',
      );
      expect(dts).toContain(
        'maybeUser: null | import("../query-types.ts").UserVisible;',
      );
      expect(dts).toContain(
        'users: Array<import("../query-types.ts").UserVisible>;',
      );

      // Now verify that ctx.get("session") resolves to the real intersection type (NOT `any`)
      await writeFile(
        entryFile,
        `import {
  Controller,
  Ctx,
  Post,
  Module,
  UseMiddleware,
  type Middleware,
  type RequestContext,
} from "${distImport}";
import type { SessionRelations, SessionVisible, UserVisible } from "./query-types.ts";

declare function loadSession(): Promise<
  (SessionVisible & SessionRelations<{ readonly user: true }>) | null
>;
declare function loadMaybeUser(): UserVisible | null;

const authMw: Middleware = async (ctx, next) => {
  const session = await loadSession();
  if (!session) throw new Error("unauthorized");
  ctx.set("session", session);
  const maybeUser = loadMaybeUser();
  ctx.set("maybeUser", maybeUser);
  const roles: Array<UserVisible> = [session.user];
  ctx.set("users", roles);
  return next();
};

type AssertNotAny<T> = 0 extends 1 & T ? never : true;

@Controller("/auth")
@UseMiddleware(authMw)
class AuthController {
  @Post("/verify")
  verify(@Ctx() ctx: RequestContext): { email: string; tokenHash: string } {
    const session = ctx.get("session");
    const _sessionNotAny: AssertNotAny<typeof session> = true;
    const _userNotAny: AssertNotAny<typeof session.user> = true;
    void _sessionNotAny;
    void _userNotAny;
    return { email: session.user.email, tokenHash: session.tokenHash };
  }
}

@Module({ controllers: [AuthController] })
class AppModule {}
`,
        "utf8",
      );

      const secondCheck = await runCli([
        "check",
        "--cwd",
        tmpDir,
        "--entry",
        entryFile,
      ]);
      expect(secondCheck).toBe(0);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  test("modwire openapi defaults to src/main.ts and does not mix unrelated modules or prefixes from other files", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "modwire-root-iso-"));
    try {
      const srcDir = path.join(tmpDir, "src");
      const testsDir = path.join(tmpDir, "tests");
      await mkdir(srcDir, { recursive: true });
      await mkdir(testsDir, { recursive: true });
      const srcImport = path.join(REPO_ROOT, "src/index.ts");

      await writeFile(
        path.join(tmpDir, "tsconfig.json"),
        JSON.stringify({
          compilerOptions: {
            target: "ESNext",
            module: "Preserve",
            moduleResolution: "bundler",
            experimentalDecorators: true,
            emitDecoratorMetadata: true,
            noEmit: true,
            skipLibCheck: true,
          },
        }),
        "utf8",
      );

      await writeFile(
        path.join(srcDir, "main.ts"),
        `import { Controller, Get, Module, ModwireFactory } from "${srcImport}";

@Controller("/users")
export class UsersController {
  @Get("/")
  list(): { ok: boolean } { return { ok: true }; }
}

@Module({ controllers: [UsersController] })
export class AppModule {}

export async function bootstrap() {
  const app = await ModwireFactory.create(AppModule);
  app.setGlobalPrefix("/api/v1");
  return app;
}
`,
        "utf8",
      );

      // Unrelated fixture in tests/ with its own @Module and global prefix
      await writeFile(
        path.join(testsDir, "fixture.ts"),
        `import { Controller, Get, Module, ModwireFactory } from "${srcImport}";

@Controller("/fixture-only")
class FixtureController {
  @Get("/")
  ping(): { fixture: boolean } { return { fixture: true }; }
}

@Module({ prefix: "/api/v1", controllers: [FixtureController] })
class FixtureModule {}

export async function runFixture() {
  const app = await ModwireFactory.create(FixtureModule);
  app.setGlobalPrefix("/wrong");
  return app;
}
`,
        "utf8",
      );

      const outFile = path.join(tmpDir, "openapi.json");
      // No --entry passed -> must default to src/main.ts and ignore tests/fixture.ts
      const code = await runCli([
        "openapi",
        "--cwd",
        tmpDir,
        "--out",
        outFile,
      ]);
      expect(code).toBe(0);

      const doc = JSON.parse(await readFile(outFile, "utf8")) as {
        paths: Record<string, unknown>;
      };
      expect(Object.keys(doc.paths)).toEqual(["/api/v1/users"]);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  test("modwire --version, -v, and version print the CLI version from cli/package.json", async () => {
    const cliPkg = JSON.parse(
      await readFile(path.join(REPO_ROOT, "cli/package.json"), "utf8"),
    ) as { version: string };

    const logs: string[] = [];
    const origLog = console.log;
    console.log = (...args: unknown[]) => {
      logs.push(args.map(String).join(" "));
    };
    try {
      expect(await runCli(["--version"])).toBe(0);
      expect(await runCli(["-v"])).toBe(0);
      expect(await runCli(["version"])).toBe(0);
    } finally {
      console.log = origLog;
    }

    expect(logs).toEqual([cliPkg.version, cliPkg.version, cliPkg.version]);
  });
});
