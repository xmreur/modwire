import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline/promises";

export type CliRuntime = "bun" | "deno" | "node";
export type PackageManager = "bun" | "pnpm" | "yarn" | "npm";

export const PACKAGE_MANAGERS: readonly PackageManager[] = [
  "bun",
  "pnpm",
  "yarn",
  "npm",
];

export interface ManagedProcess {
  readonly child: ChildProcess;
  readonly exited: Promise<number>;
  terminate(timeoutMs?: number): Promise<void>;
}

export function isPackageManager(value: string): value is PackageManager {
  return (PACKAGE_MANAGERS as readonly string[]).includes(value);
}

export function isCommandAvailable(command: string): boolean {
  const res = spawnSync(command, ["--version"], {
    stdio: "ignore",
    timeout: 2000,
  });
  return res.status === 0;
}

/**
 * Detects the currently executing JavaScript runtime (`bun`, `deno`, or `node`).
 */
export function detectRuntime(): CliRuntime {
  if (typeof (globalThis as { Bun?: unknown }).Bun !== "undefined") {
    return "bun";
  }
  if (typeof (globalThis as { Deno?: unknown }).Deno !== "undefined") {
    return "deno";
  }
  return "node";
}

/**
 * Detects the preferred package manager without prompting:
 * `npm_config_user_agent` -> lockfile -> installed on PATH (`bun` -> `pnpm` -> `yarn` -> `npm`).
 */
export function detectPackageManager(cwd?: string): PackageManager {
  const ua = process.env.npm_config_user_agent ?? "";
  if (ua.startsWith("bun/")) return "bun";
  if (ua.startsWith("pnpm/")) return "pnpm";
  if (ua.startsWith("yarn/")) return "yarn";
  if (ua.startsWith("npm/")) return "npm";

  if (cwd) {
    if (
      existsSync(path.join(cwd, "bun.lock")) ||
      existsSync(path.join(cwd, "bun.lockb"))
    ) {
      return "bun";
    }
    if (existsSync(path.join(cwd, "pnpm-lock.yaml"))) return "pnpm";
    if (existsSync(path.join(cwd, "yarn.lock"))) return "yarn";
  }

  for (const pm of PACKAGE_MANAGERS) {
    if (isCommandAvailable(pm)) {
      return pm;
    }
  }
  return detectRuntime() === "bun" ? "bun" : "npm";
}

/**
 * Prompts the user interactively to pick a package manager.
 */
export async function promptForPackageManager(): Promise<PackageManager> {
  const installed = new Set<PackageManager>(
    PACKAGE_MANAGERS.filter((pm) => isCommandAvailable(pm)),
  );
  const defaultPm =
    PACKAGE_MANAGERS.find((pm) => installed.has(pm)) ?? "bun";
  const defaultIdx = PACKAGE_MANAGERS.indexOf(defaultPm) + 1;

  console.log("\nWhich package manager would you like to use?");
  PACKAGE_MANAGERS.forEach((pm, i) => {
    const badges: string[] = [];
    if (installed.has(pm)) badges.push("installed");
    if (pm === defaultPm) badges.push("default");
    const suffix = badges.length > 0 ? ` (${badges.join(", ")})` : "";
    console.log(`  ${i + 1}) ${pm}${suffix}`);
  });

  const rl = createInterface({
    input: process.stdin,
    output: process.stdout,
  });

  try {
    const answer = (
      await rl.question(`Select [1-4] (default: ${defaultIdx}): `)
    )
      .trim()
      .toLowerCase();

    if (answer !== "") {
      if (isPackageManager(answer)) {
        return answer;
      }
      const idx = Number.parseInt(answer, 10);
      const byIdx = PACKAGE_MANAGERS[idx - 1];
      if (byIdx) {
        return byIdx;
      }
    }

    return defaultPm;
  } finally {
    rl.close();
  }
}

export function isInteractiveTerminal(): boolean {
  if (!process.stdin.isTTY || !process.stdout.isTTY) return false;
  if (
    process.env.CI ||
    process.env.NODE_ENV === "test" ||
    process.env.BUN_TEST ||
    process.argv.some((arg) => arg === "test" || arg.endsWith(".test.ts"))
  ) {
    return false;
  }
  return true;
}

/**
 * Prompts the user with a yes/no question in an interactive terminal.
 */
export async function promptYesNo(
  question: string,
  defaultYes = true,
): Promise<boolean> {
  const hint = defaultYes ? "(Y/n)" : "(y/N)";
  const rl = createInterface({
    input: process.stdin,
    output: process.stdout,
  });

  try {
    const answer = (await rl.question(`${question} ${hint}: `))
      .trim()
      .toLowerCase();
    if (answer === "") return defaultYes;
    if (answer === "y" || answer === "yes") return true;
    if (answer === "n" || answer === "no") return false;
    return defaultYes;
  } finally {
    rl.close();
  }
}

/**
 * Resolves the package manager for `modwire new`:
 * 1. Explicit `--pm <name>` flag
 * 2. Interactive prompt (whenever running in a TTY)
 * 3. Smart non-interactive detection (`bun` -> `pnpm` -> `yarn` -> `npm`)
 */
export async function resolvePackageManager(options: {
  readonly cwd?: string;
  readonly explicitPm?: string;
  readonly interactive?: boolean;
}): Promise<PackageManager> {
  if (options.explicitPm) {
    if (!isPackageManager(options.explicitPm)) {
      throw new Error(
        `Unsupported package manager "${options.explicitPm}". Choose one of: ${PACKAGE_MANAGERS.join(", ")}`,
      );
    }
    return options.explicitPm;
  }

  if (options.interactive !== false && isInteractiveTerminal()) {
    return promptForPackageManager();
  }

  return detectPackageManager(options.cwd);
}

/**
 * Walks upward from `startDir` looking for `node_modules/.bin/<binName>`.
 */
export function findLocalBin(
  startDir: string,
  binName: string,
): string | undefined {
  const isWin = process.platform === "win32";
  const candidateName = isWin ? `${binName}.cmd` : binName;
  let dir = path.resolve(startDir);
  while (true) {
    const candidate = path.join(dir, "node_modules", ".bin", candidateName);
    if (existsSync(candidate)) {
      return candidate;
    }
    const parent = path.dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

/**
 * Detects the target runtime for the user's project (`bun`, `deno`, or `node`).
 *
 * Because `modwire` ships with a `#!/usr/bin/env node` shebang, the CLI process
 * itself often runs under Node.js even when invoked inside a Bun project (e.g.
 * `bun run dev` or `bun modwire dev`). Inspecting the project markers ensures
 * we spawn the right runtime with full `emitDecoratorMetadata` support.
 */
export function detectProjectRuntime(cwd: string): CliRuntime {
  const override = process.env.MODWIRE_RUNTIME?.toLowerCase();
  if (override === "bun" || override === "deno" || override === "node") {
    return override;
  }

  const cliRuntime = detectRuntime();
  if (cliRuntime === "bun" || cliRuntime === "deno") {
    return cliRuntime;
  }

  const ua = process.env.npm_config_user_agent ?? "";
  if (ua.startsWith("bun/") && isCommandAvailable("bun")) {
    return "bun";
  }

  if (
    (existsSync(path.join(cwd, "deno.json")) ||
      existsSync(path.join(cwd, "deno.jsonc"))) &&
    isCommandAvailable("deno")
  ) {
    return "deno";
  }

  if (
    (existsSync(path.join(cwd, "bun.lock")) ||
      existsSync(path.join(cwd, "bun.lockb")) ||
      existsSync(path.join(cwd, "bunfig.toml"))) &&
    isCommandAvailable("bun")
  ) {
    return "bun";
  }

  const pkgPath = path.join(cwd, "package.json");
  if (existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as {
        scripts?: Record<string, string>;
        dependencies?: Record<string, string>;
        devDependencies?: Record<string, string>;
      };
      const usesBun =
        Boolean(pkg.devDependencies?.["@types/bun"]) ||
        Boolean(pkg.dependencies?.["@types/bun"]) ||
        Boolean(pkg.scripts?.start?.trim().startsWith("bun ")) ||
        Boolean(pkg.scripts?.test?.trim().startsWith("bun "));
      if (usesBun && isCommandAvailable("bun")) {
        return "bun";
      }
    } catch {
      // Ignore malformed package.json
    }
  }

  return "node";
}

/**
 * Resolves the command + arguments to execute a Modwire application entry file
 * on the project's runtime (`bun`, `deno`, or `node` with `tsx` fallback for `.ts`).
 */
export function getEntryRunCommand(
  entry: string,
  cwd: string,
): { readonly command: string; readonly args: readonly string[] } {
  const cliRuntime = detectRuntime();
  const projectRuntime = detectProjectRuntime(cwd);

  if (projectRuntime === "bun") {
    return {
      command: cliRuntime === "bun" ? process.execPath : "bun",
      args: ["run", entry],
    };
  }
  if (projectRuntime === "deno") {
    return {
      command: cliRuntime === "deno" ? process.execPath : "deno",
      args: ["run", "-A", entry],
    };
  }

  if (
    entry.endsWith(".ts") ||
    entry.endsWith(".mts") ||
    entry.endsWith(".cts")
  ) {
    const tsxBin = findLocalBin(cwd, "tsx");
    if (tsxBin) {
      return { command: tsxBin, args: [entry] };
    }
  }
  return { command: process.execPath, args: [entry] };
}

/**
 * Portable child process spawner backed by `node:child_process` with a
 * `SIGTERM` -> `SIGKILL` timeout guard (works identically on Node, Bun, and Deno).
 */
export function spawnManagedProcess(
  command: string,
  args: readonly string[],
  options: {
    readonly cwd: string;
    readonly env?: NodeJS.ProcessEnv;
  },
): ManagedProcess {
  const child = spawn(command, [...args], {
    cwd: options.cwd,
    env: options.env ?? process.env,
    stdio: "inherit",
  });

  let settled = false;
  const exited = new Promise<number>((resolve) => {
    child.once("error", (err) => {
      settled = true;
      console.error(`Failed to launch "${command}":`, err.message);
      resolve(1);
    });
    child.once("exit", (code, signal) => {
      settled = true;
      if (typeof code === "number") {
        resolve(code);
      } else {
        resolve(signal ? 1 : 0);
      }
    });
  });

  const terminate = async (timeoutMs = 3000): Promise<void> => {
    if (settled) return;
    child.kill("SIGTERM");
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        exited,
        new Promise<void>((resolve) => {
          killTimer = setTimeout(() => {
            if (!settled) {
              child.kill("SIGKILL");
            }
            resolve();
          }, timeoutMs);
        }),
      ]);
    } finally {
      if (killTimer) clearTimeout(killTimer);
    }
  };

  return { child, exited, terminate };
}
