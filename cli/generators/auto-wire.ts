import { existsSync, readdirSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";

export type ModuleArrayField = "imports" | "controllers" | "providers";

export interface AutoWireOptions {
  readonly rootDir: string;
  readonly baseDir: string;
  readonly generatedFilePath: string; // relative to rootDir
  readonly symbolName: string;
  readonly field: ModuleArrayField;
  readonly dryRun?: boolean;
}

function toPosixRelativeImport(fromFile: string, toFile: string): string {
  let rel = path.relative(path.dirname(fromFile), toFile).replaceAll("\\", "/");
  if (!rel.startsWith(".")) {
    rel = `./${rel}`;
  }
  return rel;
}

async function findNearestModuleFile(
  rootDir: string,
  baseDir: string,
  generatedAbsPath: string,
  excludeSelf: boolean,
): Promise<string | undefined> {
  const stopDir = path.resolve(rootDir, baseDir);
  let currentDir = path.dirname(generatedAbsPath);

  while (true) {
    if (existsSync(currentDir)) {
      const entries = readdirSync(currentDir)
        .filter((f) => f.endsWith(".module.ts"))
        .sort();

      // Prefer app.module.ts last if a more specific feature module exists in the same dir
      const ordered = [
        ...entries.filter((f) => f !== "app.module.ts"),
        ...entries.filter((f) => f === "app.module.ts"),
      ];

      for (const file of ordered) {
        const abs = path.join(currentDir, file);
        if (excludeSelf && abs === generatedAbsPath) continue;
        const content = await readFile(abs, "utf8");
        if (/@Module\s*\(/.test(content)) {
          return abs;
        }
      }
    }

    if (currentDir === stopDir || path.dirname(currentDir) === currentDir) {
      break;
    }
    currentDir = path.dirname(currentDir);
  }

  // Fallback to <baseDir>/app.module.ts or <baseDir>/app.ts
  for (const fallback of ["app.module.ts", "app.ts"]) {
    const abs = path.join(stopDir, fallback);
    if (abs === generatedAbsPath || !existsSync(abs)) continue;
    const content = await readFile(abs, "utf8");
    if (/@Module\s*\(/.test(content)) {
      return abs;
    }
  }

  return undefined;
}

function insertImportStatement(
  content: string,
  symbolName: string,
  importSpecifier: string,
): string {
  const symbolRegex = new RegExp(`\\b${symbolName}\\b`);
  const importLine = `import { ${symbolName} } from "${importSpecifier}";`;

  // Skip if already imported from the same specifier or symbol already imported
  if (content.includes(importLine)) return content;

  const lines = content.split("\n");
  let lastImportIdx = -1;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (/^\s*import\s/.test(line)) {
      // Handle multi-line import blocks
      let endIdx = i;
      while (endIdx < lines.length && !lines[endIdx]!.includes("from ")) {
        endIdx++;
      }
      const block = lines.slice(i, endIdx + 1).join("\n");
      if (symbolRegex.test(block) && block.includes(importSpecifier)) {
        return content;
      }
      lastImportIdx = endIdx;
      i = endIdx;
    }
  }

  if (lastImportIdx >= 0) {
    lines.splice(lastImportIdx + 1, 0, importLine);
    return lines.join("\n");
  }

  return `${importLine}\n${content}`;
}

function insertIntoModuleDecorator(
  content: string,
  field: ModuleArrayField,
  symbolName: string,
): string | null {
  const modMatch = /@Module\s*\(\s*\{/.exec(content);
  if (!modMatch) return null;

  const openBraceIdx = modMatch.index + modMatch[0].length - 1;
  let depth = 0;
  let closeBraceIdx = -1;
  for (let i = openBraceIdx; i < content.length; i++) {
    const ch = content[i];
    if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) {
        closeBraceIdx = i;
        break;
      }
    }
  }
  if (closeBraceIdx === -1) return null;

  const objectBody = content.slice(openBraceIdx + 1, closeBraceIdx);
  const fieldRegex = new RegExp(`\\b${field}\\s*:\\s*\\[([\\s\\S]*?)\\]`);
  const fieldMatch = fieldRegex.exec(objectBody);

  if (fieldMatch) {
    const inner = fieldMatch[1]!;
    if (new RegExp(`\\b${symbolName}\\b`).test(inner)) {
      return content; // already wired
    }
    const trimmed = inner.trim();
    const updatedInner =
      trimmed.length === 0
        ? symbolName
        : trimmed.endsWith(",")
          ? `${trimmed} ${symbolName}`
          : `${trimmed}, ${symbolName}`;

    const replaced = `${field}: [${updatedInner}]`;
    const newBody =
      objectBody.slice(0, fieldMatch.index) +
      replaced +
      objectBody.slice(fieldMatch.index + fieldMatch[0].length);
    return (
      content.slice(0, openBraceIdx + 1) + newBody + content.slice(closeBraceIdx)
    );
  }

  // Property does not exist in @Module({ ... }) — insert it cleanly
  const trimmedBody = objectBody.trim();
  const newBody =
    trimmedBody.length === 0
      ? `\n  ${field}: [${symbolName}],\n`
      : `\n  ${field}: [${symbolName}],${objectBody.startsWith("\n") ? objectBody : `\n  ${trimmedBody}\n`}`;

  return (
    content.slice(0, openBraceIdx + 1) + newBody + content.slice(closeBraceIdx)
  );
}

/**
 * Automatically imports and registers a generated module, controller, or provider
 * into the nearest `@Module()` file.
 */
export async function autoWireIntoModule(
  options: AutoWireOptions,
): Promise<string | undefined> {
  const generatedAbsPath = path.resolve(
    options.rootDir,
    options.generatedFilePath,
  );
  const excludeSelf = options.field === "imports";
  const targetModulePath = await findNearestModuleFile(
    options.rootDir,
    options.baseDir,
    generatedAbsPath,
    excludeSelf,
  );
  if (!targetModulePath) return undefined;

  const original = await readFile(targetModulePath, "utf8");
  const specifier = toPosixRelativeImport(targetModulePath, generatedAbsPath);
  const withImport = insertImportStatement(
    original,
    options.symbolName,
    specifier,
  );
  const updated = insertIntoModuleDecorator(
    withImport,
    options.field,
    options.symbolName,
  );

  if (!updated || updated === original) {
    return undefined;
  }

  const relTarget = path.relative(options.rootDir, targetModulePath);
  const label = options.dryRun ? "DRY-RUN UPDATE" : "UPDATE";
  console.log(`${label} ${relTarget}`);

  if (!options.dryRun) {
    await writeFile(targetModulePath, updated, "utf8");
  }

  return targetModulePath;
}
