import { watch } from "node:fs";
import path from "node:path";
import { ProjectAnalyzer } from "../compiler/analyzer.ts";
import {
  formatDiagnosticsReport,
  hasErrorDiagnostics,
} from "../compiler/diagnostics.ts";
import {
  getEntryRunCommand,
  spawnManagedProcess,
  type ManagedProcess,
} from "./runtime.ts";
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

  let child: ManagedProcess | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const pendingChanges = new Set<string>();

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
        await child.terminate();
      }

      const { command, args } = getEntryRunCommand(entry, options.cwd);
      child = spawnManagedProcess(command, args, {
        cwd: options.cwd,
        env: {
          ...process.env,
          MODWIRE_DEV: "1",
        },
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
    let shuttingDown = false;
    const shutdown = async () => {
      if (shuttingDown) return;
      shuttingDown = true;
      if (timer) {
        clearTimeout(timer);
        timer = undefined;
      }
      watcher.close();
      try {
        if (child) {
          await child.terminate();
        }
      } catch {
        // Ignore child termination errors during shutdown
      }
      try {
        await analyzer.close();
      } catch {
        // Ignore already-closed TS 7 IPC connection on SIGINT
      }
      resolve(0);
    };

    process.once("SIGINT", () => void shutdown());
    process.once("SIGTERM", () => void shutdown());
  });
}
