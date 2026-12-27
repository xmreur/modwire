import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { runCli } from "../../cli/index.ts";

describe("modwire-cli code generators", () => {
  test("modwire new scaffolds a complete project with modwire and modwire-cli", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "modwire-new-test-"));
    try {
      const code = await runCli([
        "new",
        "billing-api",
        "--cwd",
        tmpDir,
        "--skip-install",
      ]);
      expect(code).toBe(0);

      const projectDir = path.join(tmpDir, "billing-api");
      expect(existsSync(path.join(projectDir, "package.json"))).toBe(true);
      expect(existsSync(path.join(projectDir, "tsconfig.json"))).toBe(true);
      expect(existsSync(path.join(projectDir, "src/app.module.ts"))).toBe(true);
      expect(existsSync(path.join(projectDir, "src/main.ts"))).toBe(true);
      expect(existsSync(path.join(projectDir, "tests/app.test.ts"))).toBe(true);

      const mainContent = await readFile(
        path.join(projectDir, "src/main.ts"),
        "utf8",
      );
      expect(mainContent).toContain("ModwireFactory.create");
      expect(mainContent).toContain("app.listen");
      expect(mainContent).toContain("docs: true");

      const pkg = JSON.parse(
        await readFile(path.join(projectDir, "package.json"), "utf8"),
      ) as {
        name: string;
        dependencies: Record<string, string>;
        devDependencies: Record<string, string>;
      };
      expect(pkg.name).toBe("billing-api");
      expect(pkg.dependencies.modwire).toBeDefined();
      expect(pkg.devDependencies["modwire-cli"]).toBeDefined();
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  test("modwire generate (g) creates module, controller, provider, middleware, and resource schematics", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "modwire-gen-test-"));
    try {
      // 1. Module
      expect(await runCli(["g", "mo", "auth", "--cwd", tmpDir])).toBe(0);
      expect(existsSync(path.join(tmpDir, "src/auth/auth.module.ts"))).toBe(true);

      // 2. Controller (with spec)
      expect(await runCli(["g", "co", "users", "--cwd", tmpDir])).toBe(0);
      expect(existsSync(path.join(tmpDir, "src/users/users.controller.ts"))).toBe(
        true,
      );
      expect(
        existsSync(path.join(tmpDir, "src/users/users.controller.test.ts")),
      ).toBe(true);

      // 3. Request-scoped provider (no-spec)
      expect(
        await runCli([
          "g",
          "pr",
          "request-context",
          "--scope",
          "request",
          "--no-spec",
          "--cwd",
          tmpDir,
        ]),
      ).toBe(0);
      const svcContent = await readFile(
        path.join(tmpDir, "src/request-context/request-context.service.ts"),
        "utf8",
      );
      expect(svcContent).toContain('@Injectable({ scope: "request" })');
      expect(
        existsSync(
          path.join(tmpDir, "src/request-context/request-context.service.test.ts"),
        ),
      ).toBe(false);

      // 4. Middleware (flat functional + class-based DI)
      expect(
        await runCli([
          "g",
          "mi",
          "timing",
          "--flat",
          "--path",
          "src/common",
          "--cwd",
          tmpDir,
        ]),
      ).toBe(0);
      expect(
        existsSync(path.join(tmpDir, "src/common/timing.middleware.ts")),
      ).toBe(true);

      expect(
        await runCli([
          "g",
          "mi",
          "auth-guard",
          "--class",
          "--scope",
          "request",
          "--cwd",
          tmpDir,
        ]),
      ).toBe(0);
      const classMwContent = await readFile(
        path.join(tmpDir, "src/auth-guard/auth-guard.middleware.ts"),
        "utf8",
      );
      expect(classMwContent).toContain("implements ModwireMiddleware");
      expect(classMwContent).toContain('@Injectable({ scope: "request" })');

      // 5. Full CRUD resource
      expect(await runCli(["g", "res", "products", "--cwd", tmpDir])).toBe(0);
      expect(
        existsSync(path.join(tmpDir, "src/products/products.types.ts")),
      ).toBe(true);
      expect(
        existsSync(path.join(tmpDir, "src/products/products.service.ts")),
      ).toBe(true);
      expect(
        existsSync(path.join(tmpDir, "src/products/products.controller.ts")),
      ).toBe(true);
      expect(
        existsSync(path.join(tmpDir, "src/products/products.module.ts")),
      ).toBe(true);
      expect(
        existsSync(path.join(tmpDir, "src/products/products.test.ts")),
      ).toBe(true);

      // 6. Dry-run writes nothing
      expect(
        await runCli(["g", "res", "invoices", "--dry-run", "--cwd", tmpDir]),
      ).toBe(0);
      expect(existsSync(path.join(tmpDir, "src/invoices"))).toBe(false);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  test("modwire g auto-wires generated resources, controllers, and providers into nearest @Module()", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "modwire-wire-test-"));
    try {
      expect(
        await runCli(["new", "wired-app", "--cwd", tmpDir, "--skip-install"]),
      ).toBe(0);
      const appDir = path.join(tmpDir, "wired-app");

      // Generate a resource -> auto-wired into src/app.module.ts imports with prefix on @Module
      expect(await runCli(["g", "res", "orders", "--cwd", appDir])).toBe(0);
      const ordersModInitial = await readFile(
        path.join(appDir, "src/orders/orders.module.ts"),
        "utf8",
      );
      expect(ordersModInitial).toContain('prefix: "/orders"');

      // Singular resource + nested sub-module resource inherit parent module prefix cleanly
      expect(
        await runCli([
          "g",
          "res",
          "auth",
          "--skip-import",
          "--no-spec",
          "--cwd",
          appDir,
        ]),
      ).toBe(0);
      expect(
        await runCli(["g", "res", "auth/sessions", "--no-spec", "--cwd", appDir]),
      ).toBe(0);
      const authModContent = await readFile(
        path.join(appDir, "src/auth/auth.module.ts"),
        "utf8",
      );
      const sessionsModContent = await readFile(
        path.join(appDir, "src/auth/sessions/sessions.module.ts"),
        "utf8",
      );
      const sessionsCtrlContent = await readFile(
        path.join(appDir, "src/auth/sessions/sessions.controller.ts"),
        "utf8",
      );
      expect(authModContent).toContain('prefix: "/auth"');
      expect(authModContent).toContain(
        'import { SessionsModule } from "./sessions/sessions.module.ts";',
      );
      expect(authModContent).toContain("imports: [SessionsModule]");
      expect(sessionsModContent).toContain('prefix: "/sessions"');
      expect(sessionsCtrlContent).toContain('@Controller("/")');
      const appModContent = await readFile(
        path.join(appDir, "src/app.module.ts"),
        "utf8",
      );
      expect(appModContent).toContain(
        'import { OrdersModule } from "./orders/orders.module.ts";',
      );
      expect(appModContent).toContain("imports: [OrdersModule]");

      // Generate a provider inside src/orders -> auto-wired into src/orders/orders.module.ts providers
      expect(
        await runCli([
          "g",
          "pr",
          "orders/pricing",
          "--flat",
          "--no-spec",
          "--cwd",
          appDir,
        ]),
      ).toBe(0);
      const ordersModContent = await readFile(
        path.join(appDir, "src/orders/orders.module.ts"),
        "utf8",
      );
      expect(ordersModContent).toContain(
        'import { PricingService } from "./pricing.service.ts";',
      );
      expect(ordersModContent).toContain("PricingService");
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  test("modwire new --pm adapts scaffolded project files for pnpm/npm/yarn vs bun", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "modwire-pm-test-"));

    try {
      expect(
        await runCli([
          "new",
          "node-api",
          "--cwd",
          tmpDir,
          "--pm",
          "pnpm",
          "--skip-install",
        ]),
      ).toBe(0);
      const nodePkg = JSON.parse(
        await readFile(path.join(tmpDir, "node-api/package.json"), "utf8"),
      ) as {
        scripts: Record<string, string>;
        devDependencies: Record<string, string>;
      };
      expect(nodePkg.scripts.start).toBe("tsx src/main.ts");
      expect(nodePkg.scripts.test).toBe("tsx --test");
      expect(nodePkg.devDependencies.tsx).toBeDefined();
      expect(nodePkg.devDependencies["@types/node"]).toBeDefined();

      const nodeTest = await readFile(
        path.join(tmpDir, "node-api/tests/app.test.ts"),
        "utf8",
      );
      expect(nodeTest).toContain('from "node:test"');

      expect(
        await runCli([
          "new",
          "bun-api",
          "--cwd",
          tmpDir,
          "--pm",
          "bun",
          "--skip-install",
        ]),
      ).toBe(0);
      const bunPkg = JSON.parse(
        await readFile(path.join(tmpDir, "bun-api/package.json"), "utf8"),
      ) as { scripts: Record<string, string> };
      expect(bunPkg.scripts.start).toBe("bun run src/main.ts");
      expect(bunPkg.scripts.test).toBe("bun test");
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  test("modwire g resource --no-crud scaffolds minimal module, controller, service, and test without CRUD boilerplate", async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), "modwire-nocrud-"));
    try {
      expect(
        await runCli([
          "g",
          "res",
          "auth",
          "--no-crud",
          "--skip-import",
          "--cwd",
          tmpDir,
        ]),
      ).toBe(0);

      expect(existsSync(path.join(tmpDir, "src/auth/auth.types.ts"))).toBe(
        false,
      );
      expect(existsSync(path.join(tmpDir, "src/auth/auth.module.ts"))).toBe(
        true,
      );
      expect(existsSync(path.join(tmpDir, "src/auth/auth.controller.ts"))).toBe(
        true,
      );
      expect(existsSync(path.join(tmpDir, "src/auth/auth.service.ts"))).toBe(
        true,
      );
      expect(existsSync(path.join(tmpDir, "src/auth/auth.test.ts"))).toBe(true);

      const ctrl = await readFile(
        path.join(tmpDir, "src/auth/auth.controller.ts"),
        "utf8",
      );
      expect(ctrl).toContain('@Controller("/")');
      expect(ctrl).not.toContain("findAll");
      expect(ctrl).not.toContain("@Post(");

      const svc = await readFile(
        path.join(tmpDir, "src/auth/auth.service.ts"),
        "utf8",
      );
      expect(svc).toContain("export class AuthService {}");
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});
