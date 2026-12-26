import { watch } from "node:fs";
import path from "node:path";
import { ProjectAnalyzer } from "../compiler/analyzer.ts";
import {
  formatDiagnosticsReport,
  hasErrorDiagnostics,
} from "../compiler/diagnostics.ts";
import { resolveEntryFile, writeMetadataArtifact } from "./shared.ts";

export interface DevCommandOptions {
  readonly cwd: string;
  readonly entry?: string;
  readonly tsconfig?: string;
}

const useColor =
  process.env.NO_COLOR === undefined && process.env.FORCE_COLOR !== "0";
const cyan = (s: string) => (useColor ? `\x1b[36m${s}\x1b[0m` : s);
const dim = (s: string) => (useColor ? `\x1b[2m${s}\x1b[0m` : s);
const yellow = (s: string) => (useColor ? `\x1b[33m${s}\x1b[0m` : s);
const red = (s: string) => (useColor ? `\x1b[31m${s}\x1b[0m` : s);
const tag = () => cyan("[modwire]");

export async function runDevCommand(
  options: DevCommandOptions,
): Promise<number> {
  const entry = resolveEntryFile(options.cwd, options.entry);
  const watchDir = path.dirname(entry);
  const analyzer = new ProjectAnalyzer();

  let child: ReturnType<typeof Bun.spawn> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const pendingChanges = new Set<string>();

  const terminateChild = async (
    proc: ReturnType<typeof Bun.spawn>,
    timeoutMs = 3000,
  ): Promise<void> => {
    proc.kill("SIGTERM");
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        proc.exited,
        new Promise<void>((resolve) => {
          killTimer = setTimeout(() => {
            proc.kill("SIGKILL");
            resolve();
          }, timeoutMs);
        }),
      ]);
    } finally {
      if (killTimer) clearTimeout(killTimer);
    }
  };

  const restart = async (changedFiles?: readonly string[]): Promise<void> => {
    try {
      const start = performance.now();
      if (changedFiles && changedFiles.length > 0) {
        const display = changedFiles
          .map((f) => path.relative(options.cwd, f))
          .join(", ");
        console.log(
          `\n${tag()} ${yellow("Reloading")} ${dim(`(${display})`)}`,
        );
      }

      const metadata = await analyzer.analyze({
        cwd: options.cwd,
        tsconfigPath: options.tsconfig,
        rootFiles: [entry],
        incremental: true,
        changedFiles,
      });

      const ms = (performance.now() - start).toFixed(0);
      const warnCount = metadata.diagnostics.filter(
        (d) => d.severity === "warning",
      ).length;

      if (metadata.diagnostics.length > 0) {
        console.error(formatDiagnosticsReport(metadata.diagnostics));
      }

      if (hasErrorDiagnostics(metadata.diagnostics)) {
        console.error(
          `${tag()} ${red("Compilation failed")} ${dim(`(${ms}ms) — waiting for changes...`)}`,
        );
        return;
      }

      await writeMetadataArtifact(options.cwd, metadata);

      console.log(
        `${tag()} Analyzed ${metadata.routes.length} route(s), ${Object.keys(metadata.schemas).length} schema(s)` +
          (warnCount > 0 ? yellow(`, ${warnCount} warning(s)`) : "") +
          ` ${dim(`(${ms}ms)`)}`,
      );

      if (child) {
        await terminateChild(child);
      }

      child = Bun.spawn(["bun", "run", entry], {
        cwd: options.cwd,
        env: {
          ...process.env,
          MODWIRE_DEV: "1",
        },
        stdout: "inherit",
        stderr: "inherit",
        stdin: "inherit",
      });
    } catch (err) {
      console.error(`${tag()} ${red("Dev error:")}`, err);
    }
  };

  await restart();

  const watcher = watch(watchDir, { recursive: true }, (_event, filename) => {
    if (!filename || !filename.endsWith(".ts")) return;
    pendingChanges.add(path.resolve(watchDir, filename));
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      const batch = [...pendingChanges];
      pendingChanges.clear();
      void restart(batch);
    }, 100);
  });

  return new Promise<number>((resolve) => {
    const shutdown = async () => {
      watcher.close();
      if (child) {
        await terminateChild(child);
      }
      await analyzer.close();
      resolve(0);
    };

    process.once("SIGINT", () => void shutdown());
    process.once("SIGTERM", () => void shutdown());
  });
}
