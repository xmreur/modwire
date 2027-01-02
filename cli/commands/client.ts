import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import type { ExtractedAppMetadata } from "modwire";
import { ProjectAnalyzer } from "../compiler/analyzer.ts";
import {
  formatDiagnosticsReport,
  hasErrorDiagnostics,
} from "../compiler/diagnostics.ts";
import { generateClientCode } from "../generators/client-generator.ts";
import {
  METADATA_DIR,
  METADATA_FILE,
  resolveEntryFile,
  writeMetadataArtifact,
} from "./shared.ts";

export interface ClientCommandOptions {
  readonly cwd: string;
  readonly tsconfig?: string;
  readonly entry?: string;
  readonly metadata?: string;
  readonly skipAnalyze?: boolean;
  readonly out?: string;
  readonly name?: string;
}

async function loadMetadataFromFile(
  filePath: string,
): Promise<ExtractedAppMetadata> {
  if (!existsSync(filePath)) {
    throw new Error(
      `Metadata file not found: ${filePath}. Run \`modwire check\` or \`modwire openapi\` first, or omit --skip-analyze.`,
    );
  }
  const raw = await readFile(filePath, "utf8");
  const parsed = JSON.parse(raw) as ExtractedAppMetadata;
  if (
    !parsed ||
    typeof parsed !== "object" ||
    !Array.isArray(parsed.routes) ||
    !parsed.schemas
  ) {
    throw new Error(`Invalid Modwire metadata file: ${filePath}`);
  }
  return parsed;
}

export async function runClientCommand(
  options: ClientCommandOptions,
): Promise<number> {
  let metadata: ExtractedAppMetadata;

  if (options.metadata) {
    const metadataPath = path.resolve(options.cwd, options.metadata);
    metadata = await loadMetadataFromFile(metadataPath);
  } else if (options.skipAnalyze) {
    const defaultMetaPath = path.resolve(
      options.cwd,
      METADATA_DIR,
      METADATA_FILE,
    );
    metadata = await loadMetadataFromFile(defaultMetaPath);
  } else {
    const entry = resolveEntryFile(options.cwd, options.entry);
    const analyzer = new ProjectAnalyzer();
    try {
      metadata = await analyzer.analyze({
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

  const code = generateClientCode(metadata, {
    factoryName: options.name,
  });

  if (options.out) {
    const outPath = path.resolve(options.cwd, options.out);
    await mkdir(path.dirname(outPath), { recursive: true });
    await writeFile(outPath, code, "utf8");
    console.log(
      `Typed Fetch client written to ${outPath} (${metadata.routes.length} route(s))`,
    );
  } else {
    process.stdout.write(code);
  }

  return 0;
}
