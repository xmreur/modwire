import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

export interface GeneratedFile {
  readonly path: string; // relative to target root
  readonly content: string;
}

export interface WriteFilesOptions {
  readonly rootDir: string;
  readonly dryRun?: boolean;
  readonly force?: boolean;
}

export async function writeGeneratedFiles(
  files: readonly GeneratedFile[],
  options: WriteFilesOptions,
): Promise<string[]> {
  const written: string[] = [];

  for (const file of files) {
    const absPath = path.resolve(options.rootDir, file.path);
    if (!options.force && existsSync(absPath)) {
      throw new Error(
        `File already exists: ${file.path}. Pass --force to overwrite.`,
      );
    }
  }

  for (const file of files) {
    const absPath = path.resolve(options.rootDir, file.path);
    const label = options.dryRun ? "DRY-RUN" : "CREATE";
    console.log(`${label} ${file.path} (${Buffer.byteLength(file.content)} bytes)`);

    if (!options.dryRun) {
      await mkdir(path.dirname(absPath), { recursive: true });
      await writeFile(absPath, file.content, "utf8");
    }
    written.push(absPath);
  }

  return written;
}
