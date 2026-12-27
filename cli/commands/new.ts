import { existsSync } from "node:fs";
import path from "node:path";
import { writeGeneratedFiles } from "../generators/fs-writer.ts";
import { toKebabCase } from "../generators/naming.ts";
import { renderNewProjectFiles } from "../generators/templates.ts";
import {
  resolvePackageManager,
  spawnManagedProcess,
  type PackageManager,
} from "./runtime.ts";

export interface NewCommandOptions {
  readonly cwd: string;
  readonly name?: string;
  readonly dir?: string;
  readonly local?: string;
  readonly pm?: string;
  readonly noDocs?: boolean;
  readonly skipInstall?: boolean;
  readonly dryRun?: boolean;
  readonly force?: boolean;
}

export async function runNewCommand(options: NewCommandOptions): Promise<number> {
  if (!options.name) {
    console.error("Usage: modwire new <project-name> [options]");
    return 1;
  }

  const projectName = toKebabCase(options.name);
  if (!projectName) {
    console.error(`Invalid project name: "${options.name}"`);
    return 1;
  }

  const targetDir = path.resolve(options.cwd, options.dir ?? projectName);
  if (!options.force && !options.dryRun && existsSync(targetDir)) {
    console.error(
      `Directory already exists: ${targetDir}. Pass --force to write into it.`,
    );
    return 1;
  }

  let pm: PackageManager;
  try {
    pm = await resolvePackageManager({
      cwd: options.cwd,
      explicitPm: options.pm,
      interactive: !options.dryRun,
    });
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    return 1;
  }

  const localRoot = options.local
    ? path.resolve(options.cwd, options.local)
    : undefined;
  const modwireDep = localRoot ? `file:${localRoot}` : "^0.1.0";
  const modwireCliDep = localRoot
    ? `file:${path.join(localRoot, "cli")}`
    : "^0.1.0";

  const files = renderNewProjectFiles({
    projectName,
    modwireDep,
    modwireCliDep,
    includeDocs: !options.noDocs,
    packageManager: pm,
  });

  await writeGeneratedFiles(files, {
    rootDir: targetDir,
    dryRun: options.dryRun,
    force: options.force,
  });

  if (!options.dryRun && !options.skipInstall) {
    console.log(`\nInstalling dependencies in ${targetDir} using ${pm}...`);
    const proc = spawnManagedProcess(pm, ["install"], { cwd: targetDir });
    const exitCode = await proc.exited;
    if (exitCode !== 0) {
      console.error(`${pm} install failed.`);
      return exitCode;
    }
  }

  console.log(`\nProject "${projectName}" created in ${targetDir}`);
  console.log(
    `Next steps:\n  cd ${path.relative(options.cwd, targetDir) || "."}\n  ${pm} run dev`,
  );
  return 0;
}
