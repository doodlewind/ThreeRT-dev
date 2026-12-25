// threert init <dir>: a new project from templates/game, or another of templates/ with --template.
import { cpSync, existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, join, relative } from "node:path";
import { REPO } from "./bundle.ts";
import { loadManifest } from "./manifest.ts";

const TEMPLATES = join(REPO, "templates");
const SKIP = new Set([".threert", "build", "node_modules"]);

/** "my-cool_game" → "My Cool Game". */
export function titleOf(folder: string) {
  return folder.replace(/[-_.]+/g, " ").trim().replace(/\b\w/g, c => c.toUpperCase()).slice(0, 30) || "My Game";
}

/** "My Cool Game" → com.example.mycoolgame */
export function idOf(name: string) {
  const word = name.toLowerCase().replace(/[^a-z0-9]/g, "");
  return `com.example.${/^[a-z]/.test(word) ? word : "game" + word}`;
}

export function init(dir: string, opts: { name?: string; id?: string; template?: string }) {
  const kind = opts.template ?? "game", template = join(TEMPLATES, kind);
  if (!readdirSync(TEMPLATES).includes(kind)) throw new Error(`No template ${kind}: ${readdirSync(TEMPLATES).filter(t => !t.startsWith(".")).join(", ")}`);
  if (existsSync(dir) && readdirSync(dir).length) throw new Error(`${dir} is not empty`);
  const name = opts.name ?? titleOf(basename(dir));
  const id = opts.id ?? idOf(name);
  cpSync(template, dir, { recursive: true, filter: src => !SKIP.has(basename(src)) || src === template });
  try {
    const manifest = JSON.parse(readFileSync(join(dir, "threert.json"), "utf8"));
    writeFileSync(join(dir, "threert.json"), JSON.stringify({ ...manifest, name, id, version: "0.1.0", build: 1 }, null, 2) + "\n");
    const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
    pkg.name = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "game";
    writeFileSync(join(dir, "package.json"), JSON.stringify(pkg, null, 2) + "\n");
    loadManifest(dir);
  } catch (e) {
    rmSync(dir, { recursive: true, force: true });
    throw e;
  }
  const where = relative(process.cwd(), dir) || ".";
  console.log(`Created ${name} (${id}) in ${where}

  cd ${where}
  npm install                # types for the editor; the runtime brings three.js
${kind === "widget" ? `  threert run macos          # builds it and puts it on the desktop
  threert check              # the hosts it fits` : `  threert dev android        # or ios: the game from a dev server, reloaded on save
  threert build android --release`}

Edit threert.json to change the name, id, icon or input. threert doctor checks this machine.`);
}
