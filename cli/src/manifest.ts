// threert.json: what a game project tells the shells about itself.
//
// One file names the app on all platforms (display name, application id,
// version), says where the game's code and files are, and declares how the
// game is played, adapted and scaled (android/INPUT.md, android/catalog/manifest.ts).
// The Android build, the iOS build and hosted catalog sources read the same
// validated contract, staged next to a standalone bundle as app.json.
import { createHash } from "node:crypto";
import { createReadStream, readFileSync, existsSync, statSync } from "node:fs";
import { join, resolve, relative, isAbsolute } from "node:path";
import {
  normalizeQuality,
  rendererRequirements,
  validateManifestSchema,
  type ManifestCheck,
  type ThreeRTManifest,
  type ResolutionHeight,
} from "../../android/catalog/manifest.ts";
import { hudWays, validateHostFields } from "../../contracts/project.ts";

export type { ThreeRTManifest } from "../../android/catalog/manifest.ts";

/** Where the pictures of the app itself are staged, apart from the game's files, which may have an icon.png of their own. */
export const APP_ICON = "threert-app/icon.png", APP_SPLASH = "threert-app/splash.png";

export interface AppManifest extends ThreeRTManifest {
  build: number;
  entry: string;
  resolution: ResolutionHeight;
}

/** Every problem with a parsed threert.json, as sentences. Empty when it is valid. */
export function validateManifest(raw: unknown, root?: string, opts: Pick<ManifestCheck, "embedded" | "sections"> = {}): string[] {
  const isObj = !!raw && typeof raw === "object" && !Array.isArray(raw);
  const m = isObj ? (raw as Record<string, unknown>) : {};
  const isHosted = m.origin !== undefined;
  const problems = validateManifestSchema(raw, { ...opts, requireBuild: !(isHosted || opts.embedded) });
  if (!isObj) return problems;

  if (!isHosted && root) {
    const huds = m.hud === undefined || validateHostFields(m).length ? [] : hudWays(m)!;
    for (const [key, kind, value] of [
      ...([["entry", "file"], ["assets", "dir"], ["icon", "file"], ["pgo", "file"], ["root", "dir"], ["html", "file"], ["poster", "file"]] as const).map(([k, kind]) => [k, kind, m[k]] as const),
      ...huds.map(w => ["hud", "file", w.entry] as const),
    ]) {
      if (value === undefined) continue;
      if (key === "poster" && typeof value === "string" && value.startsWith("https://")) continue;
      if (typeof value !== "string" || !value) continue;
      const path = resolve(root, value);
      const inside = relative(root, path);
      if (isAbsolute(value) || inside.startsWith("..") || isAbsolute(inside)) {
        problems.push(`${key} must stay inside the project`);
        continue;
      }
      if (!existsSync(path)) {
        problems.push(`${key} ${value} does not exist`);
        continue;
      }
      if (kind === "dir" ? !statSync(path).isDirectory() : !statSync(path).isFile()) {
        problems.push(`${key} ${value} must be a ${kind === "dir" ? "folder" : "file"}`);
      }
    }
  }
  if (typeof m.root === "string" && root) {
    const inRoot = (value: unknown) => typeof value !== "string" || !relative(resolve(root, m.root as string), resolve(root, value)).startsWith("..");
    if (!inRoot(m.assets)) problems.push("assets must be inside root");
    if (!inRoot(m.entry)) problems.push("entry must be inside root");
  }
  if (typeof m.icon === "string" && !m.icon.toLowerCase().endsWith(".png")) {
    problems.push("icon must be a PNG");
  }
  const splash = m.splash as Record<string, unknown> | undefined;
  if (!isHosted && root && splash && typeof splash === "object" && typeof splash.image === "string" && splash.image) {
    const path = resolve(root, splash.image);
    const inside = relative(root, path);
    if (isAbsolute(splash.image) || inside.startsWith("..") || isAbsolute(inside)) problems.push("splash.image must stay inside the project");
    else if (!existsSync(path) || !statSync(path).isFile()) problems.push(`splash.image ${splash.image} does not exist`);
  }
  return problems;
}

/** Reads and validates <root>/threert.json. Throws one error listing every problem. */
export function loadManifest(root: string): AppManifest {
  const file = join(root, "threert.json");
  if (!existsSync(file)) throw new Error(`No threert.json in ${root}. Run threert init to start a project.`);
  let raw: unknown;
  try { raw = JSON.parse(readFileSync(file, "utf8")); }
  catch (e) { throw new Error(`threert.json is not valid JSON: ${(e as Error).message}`); }
  const problems = validateManifest(raw, root);
  if (problems.length) throw new Error(`threert.json:\n  ${problems.join("\n  ")}`);
  const m = raw as ThreeRTManifest;
  const { quality: _legacy, ...app } = m;
  // What takes a page alone finds it as `html`, whether the project names it there or as one of its HUDs.
  // (A page that is the entry is built, and not read as it is.)
  const html = m.html ?? hudWays(m)?.find(w => w.needs[0] === "ui.html" && w.entry !== m.entry)?.entry;
  return { ...app, ...html ? { html } : {}, build: m.build!, entry: m.entry!, ...normalizeQuality(m) };
}

/** The script that a build without the project's Vite starts from. */
export function scriptEntry(root: string, m: AppManifest) {
  if (/\.html?$/i.test(m.entry)) {
    throw new Error(`${m.entry} is a page, and this build takes a script alone. Name the game's script as "entry" and the page as "html"`);
  }
  return resolve(root, m.entry);
}

/** The profile used by the project's input schemes, for app.json and files.json. */
export function projectInput(m: AppManifest, controls = m.controls) {
  return {
    input: m.input,
    ...(controls ? { controls } : {}),
    ...(m.guide ? { guide: m.guide } : {}),
    ...(m.companion ? { companion: m.companion } : {}),
  };
}

/** The part of the manifest the shells read at launch (staged as app.json). */
export function shellConfig(m: AppManifest) {
  const renderer = rendererRequirements(m);
  return {
    name: m.name,
    id: m.id,
    version: m.version,
    build: m.build,
    ...normalizeQuality(m),
    ...projectInput(m),
    ...(renderer ? { renderer } : {}),
    ...(m.shortName ? { shortName: m.shortName } : {}),
    ...(m.limits ? { limits: m.limits } : {}),
    ...(m.trial ? { trial: m.trial } : {}),
    ...(m.cover ? { cover: m.cover } : {}),
    ...(typeof m.splash === "object" ? { splash: { ...m.splash, ...(m.splash.image ? { image: APP_SPLASH } : {}) } } : {}),
  };
}

// Bind the staged requirements to the exact script the host will evaluate.
// This catches stale build folders. Authenticating a release is the publisher's job.
export function entryDigest(m: Pick<ReturnType<typeof shellConfig>, "id" | "version" | "build" | "renderer">, source: Uint8Array | string) {
  const metadata = [m.id, m.version, m.build, m.renderer ?? {}];
  return createHash("sha256").update(JSON.stringify(metadata)).update("\0").update(source).digest("hex");
}

export function stagedApp(m: AppManifest, source: Uint8Array | string) {
  const app = shellConfig(m);
  return { ...app, entryDigest: entryDigest(app, source) };
}

// Mobile apps share a shell even when their game IDs and signing identities differ.
// Hash only the host inputs so a probe and game built together can be matched.
export async function nativeHostDigest(target: string, files: string[]) {
  const host = createHash("sha256").update(target);
  for (const file of files) {
    const hash = createHash("sha256");
    for await (const chunk of createReadStream(file)) hash.update(chunk);
    host.update(hash.digest());
  }
  return host.digest("hex");
}
