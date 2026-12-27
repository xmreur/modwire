import { existsSync } from "node:fs";
import path from "node:path";
import { ProjectAnalyzer } from "../compiler/analyzer.ts";
import {
  formatDiagnosticsReport,
  hasErrorDiagnostics,
} from "../compiler/diagnostics.ts";
import { getEntryRunCommand, spawnManagedProcess } from "./runtime.ts";
import {
  METADATA_DIR,
  METADATA_FILE,
  resolveEntryFile,
  writeMetadataArtifact,
} from "./shared.ts";

export interface RunCommandOptions {
  readonly cwd: string;
  readonly entry?: string;
  readonly tsconfig?: string;
  readonly skipAnalyze?: boolean;
}

export async function runRunCommand(
  options: RunCommandOptions,
): Promise<number> {
  const entry = resolveEntryFile(options.cwd, options.entry);
  const metaFile = path.resolve(options.cwd, METADATA_DIR, METADATA_FILE);

  if (!options.skipAnalyze && !existsSync(metaFile)) {
    const analyzer = new ProjectAnalyzer();
    try {
      const metadata = await analyzer.analyze({
        cwd: options.cwd,
        tsconfigPath: options.tsconfig,
        rootFiles: [entry],
      });
      if (metadata.diagnostics.length > 0) {
        console.error(formatDiagnosticsReport(metadata.diagnostics));
      }
      if (hasErrorDiagnostics(metadata.diagnostics)) {
        return 1;
      }
      await writeMetadataArtifact(options.cwd, metadata);
    } finally {
      await analyzer.close();
    }
  }

  const { command, args } = getEntryRunCommand(entry, options.cwd);
  const proc = spawnManagedProcess(command, args, { cwd: options.cwd });
  return proc.exited;
}
