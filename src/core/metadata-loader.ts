import type { ExtractedAppMetadata } from "../openapi/metadata.ts";

/**
 * Automatically discovers and loads precompiled Modwire metadata from:
 * 1. `process.env.MODWIRE_METADATA_PATH`
 * 2. `<cwd>/.modwire/metadata.json`
 * 3. `<cwd>/metadata.json` (production bundle layout)
 *
 * Gracefully returns `undefined` in non-filesystem runtimes (e.g. edge workers).
 */
export async function autoLoadMetadata(
  cwd?: string,
): Promise<ExtractedAppMetadata | undefined> {
  try {
    const fs = await import("node:fs");
    const fsp = await import("node:fs/promises");
    const path = await import("node:path");

    const baseDir = cwd ?? (typeof process !== "undefined" ? process.cwd() : ".");
    const candidates: string[] = [];

    const envPath =
      typeof process !== "undefined"
        ? process.env.MODWIRE_METADATA_PATH
        : undefined;
    if (envPath) {
      candidates.push(path.resolve(baseDir, envPath));
    }

    candidates.push(path.resolve(baseDir, ".modwire", "metadata.json"));
    candidates.push(path.resolve(baseDir, "metadata.json"));

    for (const candidate of candidates) {
      if (fs.existsSync(candidate)) {
        const raw = await fsp.readFile(candidate, "utf8");
        const parsed = JSON.parse(raw) as ExtractedAppMetadata;
        if (parsed && parsed.version === 1 && Array.isArray(parsed.routes)) {
          return parsed;
        }
      }
    }
  } catch {
    // Non-FS runtime or unreadable metadata file — safely ignore.
  }

  return undefined;
}
