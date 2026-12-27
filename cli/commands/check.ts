import { ProjectAnalyzer } from "../compiler/analyzer.ts";
import {
  formatDiagnosticsReport,
  hasErrorDiagnostics,
} from "../compiler/diagnostics.ts";
import { resolveEntryFile, writeContextTypesArtifact } from "./shared.ts";

export interface CheckCommandOptions {
  readonly cwd: string;
  readonly tsconfig?: string;
  readonly entry?: string;
}

export async function runCheckCommand(
  options: CheckCommandOptions,
): Promise<number> {
  const entry = resolveEntryFile(options.cwd, options.entry);
  const analyzer = new ProjectAnalyzer();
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
      console.error(
        `Check failed: ${metadata.diagnostics.filter((d) => d.severity === "error").length} error(s) found.`,
      );
      return 1;
    }

    await writeContextTypesArtifact(options.cwd, metadata);

    console.log(
      `Check passed: ${metadata.routes.length} route(s), ${Object.keys(metadata.schemas).length} schema(s), ${metadata.diagnostics.length} warning(s).`,
    );
    return 0;
  } finally {
    await analyzer.close();
  }
}
