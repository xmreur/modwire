import { chmod, copyFile, rm } from "node:fs/promises";
import path from "node:path";

const ROOT = path.resolve(import.meta.dir, "..");
const DIST_DIR = path.join(ROOT, "dist");
const CLI_DIST_DIR = path.join(ROOT, "cli", "dist");

await rm(DIST_DIR, { recursive: true, force: true });
await rm(CLI_DIST_DIR, { recursive: true, force: true });

// 1. Build ESM JS outputs for `modwire` (core + runtime adapters + database)
const coreBuild = await Bun.build({
  entrypoints: [
    path.join(ROOT, "src/index.ts"),
    path.join(ROOT, "src/adapters/bun/index.ts"),
    path.join(ROOT, "src/adapters/node/index.ts"),
    path.join(ROOT, "src/adapters/deno/index.ts"),
    path.join(ROOT, "src/database/index.ts"),
    path.join(ROOT, "src/database/bun/index.ts"),
    path.join(ROOT, "src/cache/index.ts"),
    path.join(ROOT, "src/queues/index.ts"),
    path.join(ROOT, "src/ws/index.ts"),
    path.join(ROOT, "src/events/index.ts"),
  ],
  root: path.join(ROOT, "src"),
  outdir: DIST_DIR,
  target: "bun",
  format: "esm",
  splitting: true,
  sourcemap: "external",
  external: ["node:*", "bun:*"],
});

if (!coreBuild.success) {
  for (const log of coreBuild.logs) console.error(log);
  process.exit(1);
}

// 2. Emit .d.ts type declarations for `modwire` via TypeScript 7
const dtsProc = Bun.spawn(
  ["./node_modules/.bin/tsc", "-p", "tsconfig.build.json"],
  {
    cwd: ROOT,
    stdout: "inherit",
    stderr: "inherit",
  },
);
const dtsCode = await dtsProc.exited;
if (dtsCode !== 0) {
  process.exit(dtsCode);
}

// 3. Build `modwire-cli` portable ESM executable (works on Node.js, Bun, and Deno).
// Keep `splitting: true` so dynamic command imports stay lazy and lightweight commands
// (`--help`, `new`, `g`) never eagerly load `modwire` or `typescript/async`.
const cliBuild = await Bun.build({
  entrypoints: [path.join(ROOT, "cli/index.ts")],
  outdir: CLI_DIST_DIR,
  target: "node",
  format: "esm",
  splitting: true,
  sourcemap: "external",
  external: ["modwire", "typescript", "typescript/*", "node:*"],
});

if (!cliBuild.success) {
  for (const log of cliBuild.logs) console.error(log);
  process.exit(1);
}

await chmod(path.join(CLI_DIST_DIR, "index.js"), 0o755);
await copyFile(path.join(ROOT, "LICENSE"), path.join(ROOT, "cli", "LICENSE"));

console.log(
  `Built modwire (${coreBuild.outputs.length} JS files + .d.ts) and modwire-cli (${cliBuild.outputs.length} files).`,
);
