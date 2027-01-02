#!/usr/bin/env node
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

function getCliVersion(): string {
  const candidates = [
    new URL("./package.json", import.meta.url),
    new URL("../package.json", import.meta.url),
  ];
  for (const candidate of candidates) {
    const filePath = fileURLToPath(candidate);
    if (!existsSync(filePath)) continue;
    try {
      const pkg = JSON.parse(readFileSync(filePath, "utf8")) as {
        name?: string;
        version?: string;
      };
      if (pkg.name === "modwire-cli" && typeof pkg.version === "string") {
        return pkg.version;
      }
    } catch {
      // Ignore unreadable package.json candidate
    }
  }
  return "0.0.0";
}

const HELP_TEXT = `modwire (mw) — Official Modwire Framework CLI (modwire-cli)

Usage:
  modwire <command> [args] [options]

Project & Code Generation:
  new (n) <name>                   Create a new Modwire project
  generate (g) <schematic> <name>  Generate a Modwire schematic:
                                     module (mo)
                                     controller (co)
                                     provider / service (pr / s)
                                     middleware (mi)
                                     resource (res)

Runtime & Build Commands:
  run                              Prepare required metadata and start the application
  dev                              Run in development mode with watching and recompilation
  build                            Compile metadata and build the application for production
  check                            Validate TypeScript, decorators, and metadata extraction
  openapi                          Generate the OpenAPI 3.1 specification
  client                           Generate a zero-dependency typed Fetch SDK from metadata

Common Options:
  --cwd <dir>                      Working directory (default: process.cwd())
  --entry <file>                   Application entry point (default: src/main.ts or src/index.ts)
  --tsconfig <file>                Path to tsconfig.json
  --out <file>                     Output file path (for openapi, client)
  --metadata <file>                Existing .modwire/metadata.json path (for client)
  --name <factoryName>             Client factory function name (for client, default: createClient)
  --outdir <dir>                   Output directory (for build, default: dist)
  --title <title>                  OpenAPI info.title
  --version <ver>                  OpenAPI info.version

Generator Options:
  --path <dir>                     Base directory for generated files (default: src)
  --scope <scope>                  Provider/middleware scope: singleton | request | transient
  --class                          Generate class-based DI middleware (for g middleware)
  --crud / --no-crud               Include or skip CRUD entry points (for g resource)
  --flat                           Generate files directly in --path without a subfolder
  --no-spec                        Skip generating unit/integration test files
  --skip-import                    Skip auto-registering into the nearest @Module()
  --no-docs                        Skip Scalar /docs controller (for new)
  --pm <bun|pnpm|yarn|npm>         Package manager to use (for new)
  --skip-install                   Skip running package install (for new)
  --local <modwire-dir>            Point new project dependencies to a local modwire checkout
  --dry-run                        Preview generated files without writing to disk
  --force                          Overwrite existing files
  -v, --version                    Show CLI version
  -h, --help                       Show help
`;

const BOOLEAN_FLAGS = new Set([
  "help",
  "class",
  "crud",
  "no-crud",
  "flat",
  "no-spec",
  "skip-import",
  "no-docs",
  "skip-install",
  "skip-analyze",
  "dry-run",
  "force",
]);

function parseArgs(argv: readonly string[]): {
  command: string | undefined;
  positionals: string[];
  flags: Record<string, string | boolean>;
} {
  const positionals: string[] = [];
  const flags: Record<string, string | boolean> = {};

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "-h" || arg === "--help") {
      flags.help = true;
    } else if (arg === "-v") {
      flags.version = true;
    } else if (arg.startsWith("--")) {
      const eqIdx = arg.indexOf("=");
      if (eqIdx !== -1) {
        flags[arg.slice(2, eqIdx)] = arg.slice(eqIdx + 1);
      } else {
        const key = arg.slice(2);
        const next = argv[i + 1];
        if (!BOOLEAN_FLAGS.has(key) && next && !next.startsWith("-")) {
          flags[key] = next;
          i++;
        } else {
          flags[key] = true;
        }
      }
    } else {
      positionals.push(arg);
    }
  }

  const [command, ...rest] = positionals;
  return { command, positionals: rest, flags };
}

export async function runCli(argv: readonly string[]): Promise<number> {
  const { command, positionals, flags } = parseArgs(argv);

  if ((!command && flags.version === true) || command === "version") {
    console.log(getCliVersion());
    return 0;
  }

  if (!command || flags.help) {
    console.log(HELP_TEXT);
    return 0;
  }

  const cwd = typeof flags.cwd === "string" ? flags.cwd : process.cwd();
  const entry = typeof flags.entry === "string" ? flags.entry : undefined;
  const tsconfig =
    typeof flags.tsconfig === "string" ? flags.tsconfig : undefined;

  switch (command) {
    case "new":
    case "n": {
      const { runNewCommand } = await import("./commands/new.ts");
      return runNewCommand({
        cwd,
        name: positionals[0],
        dir: typeof flags.dir === "string" ? flags.dir : undefined,
        local: typeof flags.local === "string" ? flags.local : undefined,
        pm:
          typeof flags.pm === "string"
            ? flags.pm
            : typeof flags["package-manager"] === "string"
              ? flags["package-manager"]
              : undefined,
        noDocs: flags["no-docs"] === true,
        skipInstall: flags["skip-install"] === true,
        dryRun: flags["dry-run"] === true,
        force: flags.force === true,
      });
    }
    case "generate":
    case "g": {
      const { runGenerateCommand } = await import("./commands/generate.ts");
      return runGenerateCommand({
        cwd,
        schematic: positionals[0],
        name: positionals[1],
        basePath: typeof flags.path === "string" ? flags.path : undefined,
        scope: typeof flags.scope === "string" ? flags.scope : undefined,
        asClass: flags.class === true,
        crud:
          flags.crud === true
            ? true
            : flags["no-crud"] === true
              ? false
              : undefined,
        flat: flags.flat === true,
        noSpec: flags["no-spec"] === true,
        skipImport: flags["skip-import"] === true,
        dryRun: flags["dry-run"] === true,
        force: flags.force === true,
      });
    }
    case "check": {
      const { runCheckCommand } = await import("./commands/check.ts");
      return runCheckCommand({ cwd, entry, tsconfig });
    }
    case "openapi": {
      const { runOpenApiCommand } = await import("./commands/openapi.ts");
      return runOpenApiCommand({
        cwd,
        entry,
        tsconfig,
        out: typeof flags.out === "string" ? flags.out : undefined,
        title: typeof flags.title === "string" ? flags.title : undefined,
        version: typeof flags.version === "string" ? flags.version : undefined,
      });
    }
    case "client": {
      const { runClientCommand } = await import("./commands/client.ts");
      return runClientCommand({
        cwd,
        entry,
        tsconfig,
        metadata:
          typeof flags.metadata === "string" ? flags.metadata : undefined,
        skipAnalyze: flags["skip-analyze"] === true,
        out: typeof flags.out === "string" ? flags.out : undefined,
        name: typeof flags.name === "string" ? flags.name : undefined,
      });
    }
    case "build": {
      const { runBuildCommand } = await import("./commands/build.ts");
      return runBuildCommand({
        cwd,
        entry,
        tsconfig,
        outdir: typeof flags.outdir === "string" ? flags.outdir : undefined,
      });
    }
    case "run": {
      const { runRunCommand } = await import("./commands/run.ts");
      return runRunCommand({
        cwd,
        entry,
        tsconfig,
        skipAnalyze: flags["skip-analyze"] === true,
      });
    }
    case "dev": {
      const { runDevCommand } = await import("./commands/dev.ts");
      return runDevCommand({ cwd, entry, tsconfig });
    }
    default:
      console.error(`Unknown command: "${command}"\n`);
      console.log(HELP_TEXT);
      return 1;
  }
}

function isEntrypoint(): boolean {
  if ("main" in import.meta && (import.meta as { main?: boolean }).main) {
    return true;
  }
  const argv1 = process.argv[1];
  if (!argv1) return false;
  try {
    return (
      realpathSync(argv1) === realpathSync(fileURLToPath(import.meta.url))
    );
  } catch {
    return false;
  }
}

if (isEntrypoint()) {
  const code = await runCli(process.argv.slice(2));
  process.exit(code);
}
