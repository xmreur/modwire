import { copyFile, mkdir } from "node:fs/promises";
import path from "node:path";
import { ProjectAnalyzer } from "../compiler/analyzer.ts";
import {
  formatDiagnosticsReport,
  hasErrorDiagnostics,
} from "../compiler/diagnostics.ts";
import { METADATA_FILE, resolveEntryFile, writeMetadataArtifact } from "./shared.ts";

export interface BuildCommandOptions {
  readonly cwd: string;
  readonly entry?: string;
  readonly tsconfig?: string;
  readonly outdir?: string;
}

export async function runBuildCommand(
  options: BuildCommandOptions,
): Promise<number> {
  const entry = resolveEntryFile(options.cwd, options.entry);
  const outdir = path.resolve(options.cwd, options.outdir ?? "dist");

  const analyzer = new ProjectAnalyzer();
  let metadataPath: string;
  try {
    const metadata = await analyzer.analyze({
      cwd: options.cwd,
      tsconfigPath: options.tsconfig,
      rootFiles: [entry],
      includeTypeCheckDiagnostics: true,
    });

    if (metadata.diagnostics.length > 0) {
      console.error(formatDiagnosticsReport(metadata.diagnostics));
    }
    if (hasErrorDiagnostics(metadata.diagnostics)) {
      return 1;
    }

    metadataPath = await writeMetadataArtifact(options.cwd, metadata);
  } finally {
    await analyzer.close();
  }

  await mkdir(outdir, { recursive: true });

  const buildResult = await Bun.build({
    entrypoints: [entry],
    outdir,
    target: "bun",
    sourcemap: "external",
  });

  if (!buildResult.success) {
    for (const log of buildResult.logs) {
      console.error(log);
    }
    return 1;
  }

  await copyFile(metadataPath, path.join(outdir, METADATA_FILE));
  console.log(`Built production bundle in ${outdir}`);
  return 0;
}
