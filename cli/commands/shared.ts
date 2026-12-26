import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import type { ExtractedAppMetadata } from "modwire";

export const METADATA_DIR = ".modwire";
export const METADATA_FILE = "metadata.json";

const DEFAULT_ENTRY_CANDIDATES = [
  "src/main.ts",
  "src/index.ts",
  "index.ts",
];

export function resolveEntryFile(cwd: string, explicitEntry?: string): string {
  if (explicitEntry) {
    const abs = path.resolve(cwd, explicitEntry);
    if (!existsSync(abs)) {
      throw new Error(`Entry file not found: ${abs}`);
    }
    return abs;
  }

  for (const candidate of DEFAULT_ENTRY_CANDIDATES) {
    const abs = path.resolve(cwd, candidate);
    if (existsSync(abs)) {
      return abs;
    }
  }

  throw new Error(
    `Could not find application entry point in ${cwd}. Tried: ${DEFAULT_ENTRY_CANDIDATES.join(", ")}. Pass --entry <file>.`,
  );
}

export async function writeMetadataArtifact(
  cwd: string,
  metadata: ExtractedAppMetadata,
): Promise<string> {
  const dir = path.resolve(cwd, METADATA_DIR);
  await mkdir(dir, { recursive: true });
  const filePath = path.join(dir, METADATA_FILE);
  await writeFile(filePath, `${JSON.stringify(metadata, null, 2)}\n`, "utf8");
  return filePath;
}
