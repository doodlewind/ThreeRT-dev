// The PixiJS 3D host (`pixi/`) for the tools: bundling a page for it, and running it.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { build } from "esbuild";

const root = join(import.meta.dirname, "..", "..");

/** `entry` and all it imports as one script for the host. */
export async function buildPixiPage(entry: string, outfile: string): Promise<void> {
  await build({
    entryPoints: [entry],
    outfile,
    bundle: true,
    format: "iife",
    platform: "browser",
    target: "es2022",
    minify: true,
    legalComments: "none",
    logLevel: "warning",
    // (Classes keep their names: messages say which material is drawn otherwise.)
    keepNames: true,
    define: { "process.env.NODE_ENV": '"production"' },
  });
}

export function pixiHost(): string {
  const bin = resolve(root, "pixi", process.env.CARGO_TARGET_DIR || "target", "release", "threert-pixi");
  if (!existsSync(bin)) throw new Error(`${bin} is not built: node tools/build.ts --renderer pixi`);
  return bin;
}

/** Runs the host with `args` in the repository's root; its warnings and errors, as lines. */
export function runPixi(args: string[]): string[] {
  const res = spawnSync(pixiHost(), args, { cwd: root, encoding: "utf8", maxBuffer: 1 << 26 });
  const said = `${res.stdout}${res.stderr}`;
  if (res.status !== 0) throw new Error(`threert-pixi ${args.join(" ")}: exit ${res.status ?? res.signal}\n${said}`);
  return said.split("\n").filter((line) => /^\[(warn|error)\]/.test(line));
}
