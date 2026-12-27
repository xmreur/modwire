import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { generateOpenApiDocument } from "modwire";
import { ProjectAnalyzer } from "../compiler/analyzer.ts";
import {
  formatDiagnosticsReport,
  hasErrorDiagnostics,
} from "../compiler/diagnostics.ts";
import { resolveEntryFile, writeMetadataArtifact } from "./shared.ts";

export interface OpenApiCommandOptions {
  readonly cwd: string;
  readonly tsconfig?: string;
  readonly entry?: string;
  readonly out?: string;
  readonly title?: string;
  readonly version?: string;
}

export async function runOpenApiCommand(
  options: OpenApiCommandOptions,
): Promise<number> {
  const entry = resolveEntryFile(options.cwd, options.entry);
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

    const doc = generateOpenApiDocument(metadata, {
      title: options.title,
      version: options.version,
    });
    const json = `${JSON.stringify(doc, null, 2)}\n`;

    if (options.out) {
      const outPath = path.resolve(options.cwd, options.out);
      await mkdir(path.dirname(outPath), { recursive: true });
      await writeFile(outPath, json, "utf8");
      console.log(`OpenAPI 3.1 specification written to ${outPath}`);
    } else {
      process.stdout.write(json);
    }

    return 0;
  } finally {
    await analyzer.close();
  }
}
