import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";

export type CliRuntime = "bun" | "deno" | "node";
export type PackageManager = "bun" | "pnpm" | "yarn" | "npm";

export interface ManagedProcess {
  readonly child: ChildProcess;
  readonly exited: Promise<number>;
  terminate(timeoutMs?: number): Promise<void>;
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
 * Detects the active package manager from `npm_config_user_agent`, lockfiles,
 * or current runtime (defaults to `bun` on Bun, `npm` on Node/Deno).
 */
export function detectPackageManager(cwd?: string): PackageManager {
  const ua = process.env.npm_config_user_agent ?? "";
  if (ua.startsWith("bun/")) return "bun";
  if (ua.startsWith("pnpm/")) return "pnpm";
  if (ua.startsWith("yarn/")) return "yarn";
  if (ua.startsWith("npm/")) return "npm";

  if (cwd) {
    if (existsSync(path.join(cwd, "bun.lock")) || existsSync(path.join(cwd, "bun.lockb"))) {
      return "bun";
    }
    if (existsSync(path.join(cwd, "pnpm-lock.yaml"))) return "pnpm";
    if (existsSync(path.join(cwd, "yarn.lock"))) return "yarn";
  }

  return detectRuntime() === "bun" ? "bun" : "npm";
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
 * Resolves the command + arguments to execute a Modwire application entry file
 * on the active runtime (`bun`, `deno`, or `node` with `tsx` fallback for `.ts`).
 */
export function getEntryRunCommand(
  entry: string,
  cwd: string,
): { readonly command: string; readonly args: readonly string[] } {
  const runtime = detectRuntime();
  if (runtime === "bun") {
    return { command: process.execPath, args: ["run", entry] };
  }
  if (runtime === "deno") {
    return { command: process.execPath, args: ["run", "-A", entry] };
  }

  // Node.js: run compiled JS directly; for TS files, prefer local `tsx` so
  // experimentalDecorators + emitDecoratorMetadata work seamlessly.
  if (entry.endsWith(".ts") || entry.endsWith(".mts") || entry.endsWith(".cts")) {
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
