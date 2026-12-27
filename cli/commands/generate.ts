import { autoWireIntoModule } from "../generators/auto-wire.ts";
import { writeGeneratedFiles, type GeneratedFile } from "../generators/fs-writer.ts";
import { resolveTargetNames } from "../generators/naming.ts";
import {
  renderControllerFiles,
  renderMiddlewareFile,
  renderModuleFile,
  renderProviderFiles,
  renderResourceFiles,
} from "../generators/templates.ts";
import { isInteractiveTerminal, promptYesNo } from "./runtime.ts";

export type SchematicKind =
  | "module"
  | "controller"
  | "provider"
  | "middleware"
  | "resource";

const SCHEMATIC_ALIASES: Record<string, SchematicKind> = {
  module: "module",
  mo: "module",
  controller: "controller",
  co: "controller",
  provider: "provider",
  pr: "provider",
  service: "provider",
  s: "provider",
  middleware: "middleware",
  mi: "middleware",
  resource: "resource",
  res: "resource",
};

export interface GenerateCommandOptions {
  readonly cwd: string;
  readonly schematic?: string;
  readonly name?: string;
  readonly basePath?: string;
  readonly scope?: string;
  readonly asClass?: boolean;
  readonly crud?: boolean;
  readonly flat?: boolean;
  readonly noSpec?: boolean;
  readonly skipImport?: boolean;
  readonly dryRun?: boolean;
  readonly force?: boolean;
}

export async function runGenerateCommand(
  options: GenerateCommandOptions,
): Promise<number> {
  if (!options.schematic || !options.name) {
    console.error(
      "Usage: modwire generate <module|controller|provider|service|middleware|resource> <name> [options]",
    );
    return 1;
  }

  const kind = SCHEMATIC_ALIASES[options.schematic.toLowerCase()];
  if (!kind) {
    console.error(
      `Unknown schematic "${options.schematic}". Valid schematics: module (mo), controller (co), provider/service (pr/s), middleware (mi), resource (res).`,
    );
    return 1;
  }

  const scope = options.scope ?? "singleton";
  if (scope !== "singleton" && scope !== "request" && scope !== "transient") {
    console.error(
      `Invalid --scope "${scope}". Expected: singleton, request, or transient.`,
    );
    return 1;
  }

  const baseDir = options.basePath ?? "src";
  const names = resolveTargetNames(options.name, baseDir, Boolean(options.flat));
  const includeSpec = !options.noSpec;

  let files: GeneratedFile[];
  switch (kind) {
    case "module":
      files = [renderModuleFile(names)];
      break;
    case "controller":
      files = renderControllerFiles(names, includeSpec);
      break;
    case "provider":
      files = renderProviderFiles(names, scope, includeSpec);
      break;
    case "middleware":
      files = [renderMiddlewareFile(names, { asClass: options.asClass, scope })];
      break;
    case "resource": {
      const includeCrud =
        options.crud !== undefined
          ? options.crud
          : !options.dryRun && isInteractiveTerminal()
            ? await promptYesNo(
                "Would you like to generate CRUD entry points?",
                true,
              )
            : true;
      files = renderResourceFiles(names, includeSpec, includeCrud);
      break;
    }
  }

  await writeGeneratedFiles(files, {
    rootDir: options.cwd,
    dryRun: options.dryRun,
    force: options.force,
  });

  if (!options.skipImport) {
    if (kind === "resource" || kind === "module") {
      const modFile = files.find((f) => f.path.endsWith(".module.ts"));
      if (modFile) {
        await autoWireIntoModule({
          rootDir: options.cwd,
          baseDir,
          generatedFilePath: modFile.path,
          symbolName: `${names.pascal}Module`,
          field: "imports",
          dryRun: options.dryRun,
        });
      }
    } else if (kind === "controller") {
      const ctrlFile = files.find((f) => f.path.endsWith(".controller.ts"));
      if (ctrlFile) {
        await autoWireIntoModule({
          rootDir: options.cwd,
          baseDir,
          generatedFilePath: ctrlFile.path,
          symbolName: `${names.pascal}Controller`,
          field: "controllers",
          dryRun: options.dryRun,
        });
      }
    } else if (kind === "provider") {
      const svcFile = files.find((f) => f.path.endsWith(".service.ts"));
      if (svcFile) {
        await autoWireIntoModule({
          rootDir: options.cwd,
          baseDir,
          generatedFilePath: svcFile.path,
          symbolName: `${names.pascal}Service`,
          field: "providers",
          dryRun: options.dryRun,
        });
      }
    }
  }

  return 0;
}
