// Unified threert.json contract shared by standalone packaged apps (cli/),
// hosted catalog sidecars (android/catalog/games/*/threert.json), UI, and runtime.
// Pure TypeScript with no Node fs imports so both build tools and JSC guests share it.
import { validateInput, type TitleInput } from "./capabilities.ts";
import { hybridSettingError } from "../../packages/three/src/hybrid/settings/settings.ts";
import type { RendererPreference } from "../../runtime/js/core/capabilities.ts";
import { rendererPreference } from "../../runtime/js/core/requirements.ts";
import { validateHostFields, type HostFields } from "../../contracts/project.ts";

export const RESOLUTIONS = [540, 720, 900, 1080] as const;
export type ResolutionHeight = typeof RESOLUTIONS[number];

export const COVER_MOTIFS = [
  "racing", "coast", "snow", "anatomy", "arena", "tactical", "siege", "arcade", "minimal",
] as const;
export type CoverMotif = typeof COVER_MOTIFS[number];

export interface CoverSpec {
  motif: CoverMotif;
  accent?: string;
}

export type PageFileKind = "script" | "worker" | "style" | "markup";

export type PageFile = { path: string; kind: PageFileKind };

/** Canonical paths in the same version directory as the hosted entry. */
export function validPageFile(file: PageFile): boolean {
  if (!file || typeof file.path !== "string" ||
      !/^(?:[a-zA-Z0-9_-]+\/)*[a-zA-Z0-9_-]+(?:\.[a-zA-Z0-9_-]+)*\.(?:js|mjs|css|html)$/.test(file.path)) return false;
  switch (file.kind) {
    case "style": return file.path.endsWith(".css");
    case "markup": return file.path.endsWith(".html");
    case "script": return file.path.endsWith(".js");
    case "worker": return /\.m?js$/.test(file.path);
    default: return false;
  }
}

export interface OriginSpec {
  mode?: "native" | "external-lobby";
  slug: string;
  upstreamVersion?: string;
  playUrl?: string;
  pageUrl?: string;
  entrySha256?: string;
  renderer?: "webgpu" | "webgl";
  pinnedAssets?: string[];
  /** Stylesheets, templates, classic scripts (in load order) and standalone workers. */
  pageFiles?: PageFile[];
  rank?: number;
  players?: number;
  multiplayer?: boolean;
}

/**
 * What a shell shows while the game starts, until its first frame. Without it,
 * the ThreeRT mark turns as it does at the end of threert.dev. With it, the
 * publisher's own image, or only a colour so the game's first frame can be
 * its own splash.
 */
export interface SplashSpec {
  /** A PNG shown instead of the ThreeRT mark: in a project, a path inside it; in a catalog sidecar, beside it. */
  image?: string;
  /** #rrggbb behind the image, and the window colour at launch. Default black. */
  background?: string;
  /** The whole image, letterboxed (contain, the default), or the screen filled edge to edge (cover). */
  fit?: "contain" | "cover";
}

export interface LimitsSpec {
  minMemoryMB?: number;
  requires?: ("float16-filterable" | "web-audio")[];
}

export const GAMEPAD_BUTTONS = [
  "a", "b", "x", "y", "l1", "r1", "l2", "r2",
  "up", "down", "left", "right", "start", "select", "l3", "r3",
] as const;
export type GamepadButton = typeof GAMEPAD_BUTTONS[number];

export type ControlTarget =
  | string
  | { click: string | string[]; label?: string }
  | { touch: string; fallback?: [number, number]; label?: string }
  /** A key a held button presses in ever longer pulses, steady after `ramp` seconds: a tap only nudges. */
  | { key: string; ramp: number; label?: string };

export type AimSpec =
  | "pointer"
  | "relative"
  | "arrows"
  | {
      mode: "touch-zone";
      selector: string;
      origin?: [number, number];
      bounds?: [number, number, number, number];
    };

export interface ControlsSpec {
  /** The page handles these buttons itself. Explicit bindings replace individual buttons. */
  gamepad?: "standard";
  stick?: "wasd" | "arrows" | "pointer";
  aim?: AimSpec;
  menuConfirm?: string[];
  bindings?: Partial<Record<GamepadButton, ControlTarget>>;
  /** With `aim: "relative"`, overrides `bindings` while nothing holds pointer lock (the game's menus). */
  menuBindings?: Partial<Record<GamepadButton, ControlTarget>>;
}

export interface GuideSpec {
  /** Labels for rows of existing kbd elements, only in controller mode. */
  gamepadKeycaps?: { id: string; rows: string[][] };
  hint: string;
  start?: string;
  rows?: [string, string][];
}

export interface CompanionSpec {
  defaultTab?: "touchpad" | "deck" | "controls" | "perf";
  deck?: { label: string; action: ControlTarget }[];
}

export interface GeometryLodSpec {
  ratio: number;
  tolerance: number;
  minIndices?: number;
  unindexedOnly?: boolean;
  preserveAttributes?: string[];
}

export interface GpuQualityStep {
  label?: string;
  post?: "full" | "inline-tonemap";
  exposure?: number;
  shadows?: "full" | "stable" | "off";
  rasterQuality?: "standard" | "performance";
  localLights?: number;
  reflectionHz?: number;
  probeHz?: number;
  detailPixels?: number;
  instancePixels?: number;
  particleLayers?: number;
  omitObjects?: string[];
  geometryLod?: GeometryLodSpec;
  staticBatching?: boolean;
  shaderFastMath?: boolean;
}

export interface CpuQualityStep {
  label?: string;
  animDecimation?: number;
  audioVoices?: number;
  deferBackgroundPreload?: boolean;
}

export interface QualityLadderSpec {
  /** @deprecated Read-only input alias for top-level resolution. */
  maxResolution?: ResolutionHeight;
  /** Initial value of the page's graphics selector in adaptive modes.
   * Set before the page restores its own preferences. */
  pageSelect?: { id: string; auto?: string; quality?: string; performance?: string };
  /** High-density, display-only 2D instruments. Never supply a canvas
   * that is itself read for pixel data, textures, printing or export. */
  hudCanvases?: string[];
  /** Geometry layout and query invariants apply at every quality level. */
  geometry?: {
    packedAttributes?: string[];
    /** Side-effect-free spatial queries. Position, index and morph
     * attribute edits must bump their Three.js versions via needsUpdate. */
    versionedQueries?: boolean;
  };
  gpu?: GpuQualityStep[];
  cpu?: CpuQualityStep[];
}

export interface TrialMatchSpec {
  selector: string;
  pattern?: string;
  nonZeroNumber?: boolean;
  hidden?: boolean;
}

export interface TrialBootStep {
  label?: string;
  whenExists?: string;
  whenVisible?: string;
  whenHidden?: string;
  whenText?: { selector?: string; pattern: string; negate?: boolean };
  click?: string | string[];
  press?: ControlTarget | ControlTarget[];
  release?: string | string[];
  move?: [number, number];
  requireTouchControls?: string[];
  recordWidthOf?: string;
  activeWhenWidthDecreased?: string;
  activeWhen?: TrialMatchSpec | TrialMatchSpec[];
  waitMs?: number;
  retryAfterMs?: number;
  timeoutMs?: number;
}

export interface TrialRetryRule {
  whenVisible?: string;
  whenHidden?: string;
  whenText?: { selector: string; pattern: string };
  click?: string;
  tapKey?: string;
  delayMs?: number;
  cooldownMs?: number;
  countRound?: boolean;
}

export interface TrialPulseTrack {
  kind: "key";
  target: ControlTarget;
  /** Hold forever if periodSec is omitted; otherwise active when (t % periodSec) is in [startSec, endSec). */
  periodSec?: number;
  startSec?: number;
  endSec?: number;
}

export interface TrialOrbitTrack {
  kind: "pointer-orbit";
  centerX: number;
  centerY: number;
  ampX: number;
  ampY: number;
  freqX: number;
  freqY: number;
  useCosY?: boolean;
}

export type TrialTrack = TrialPulseTrack | TrialOrbitTrack;

export interface TrialTelemetrySpec {
  clockSelector?: string;
  speedSelector?: string;
}

export interface TrialSpec {
  /** Wall time for a cold start including network and GPU pipeline creation. */
  bootTimeoutMs?: number;
  waitHidden?: string;
  waitBodyNotMatching?: string;
  boot: TrialBootStep[];
  retry?: TrialRetryRule[];
  loop?: TrialTrack[];
  telemetry?: TrialTelemetrySpec;
}

/** Where it can run (`hosts`, `viewport`, `hud`, `requires`, `enhances`): docs/HOSTS.md. */
export interface ThreeRTManifest extends HostFields {
  $schema?: string;
  schemaVersion?: 1;
  id: string;
  aliases?: string[];
  name: string;
  shortName?: string;
  author?: string;
  genre?: string;
  badge?: string;
  version: string;
  build?: number;
  entry?: string;
  assets?: string;
  icon?: string;
  cover?: string | CoverSpec;
  splash?: "threert" | SplashSpec;
  resolution?: ResolutionHeight;
  origin?: OriginSpec;
  input: TitleInput;
  limits?: LimitsSpec;
  controls?: ControlsSpec;
  guide?: GuideSpec;
  companion?: CompanionSpec;
  quality?: QualityLadderSpec;
  trial?: TrialSpec | "guest";
  pgo?: string;
  /** One or two sentences for a library card (the desktop clients' GitHub projects). */
  description?: string;
  /** The folder served as the site root, inside the project (default: the project itself). */
  root?: string;
  /** The page's markup and styles: an HTML file inside the project (default: an empty page). */
  html?: string;
  /** "webgpu" (default), or "hybrid": three.js WebGPURenderer with ThreeRT's ray-traced
   * lighting in the desktop clients (webgpu/HYBRID.md); raster where there are no ray queries.
   * "console": a renderer of console/, on hosts without a WebGPU device. */
  renderer?: "webgpu" | "hybrid" | "console" | RendererPreference;
  /** Required device features and renderer preferences, independent of the source Web API. */
  rendererRequirements?: RendererPreference;
  /** Ray tracing settings for "hybrid" (packages/three/src/hybrid.ts RayTracingOptions). */
  hybrid?: Record<string, string | number | boolean>;
  /** A 16:9 picture for libraries: a PNG, JPEG or WebP inside the project, or an https URL. */
  poster?: string;
  /** The project's own web build, for browsers. */
  web?: string;
  /** Where `threert package` output is published: the https URL of its folder (or its files.json). */
  package?: string;
  /** An SPDX expression ("MIT", "CC-BY-4.0"). */
  license?: string;
}

const ID_RE = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*)+$/;
const VERSION_RE = /^\d+(\.\d+){0,2}$/;
const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const SHA256_RE = /^[0-9a-f]{64}$/;

/** What ThreeRT itself reads. Another name is a host's section (docs/HOSTS.md), or a mistake. */
export const KNOWN_FIELDS: ReadonlySet<string> = new Set([
  "$schema", "schemaVersion", "id", "aliases", "name", "shortName", "author", "genre", "badge",
  "version", "build", "entry", "assets", "icon", "cover", "splash", "resolution", "origin",
  "input", "limits", "controls", "guide", "companion", "quality", "trial", "pgo",
  "description", "root", "html", "renderer", "rendererRequirements", "hybrid", "poster", "web", "package",
  "license", "hosts", "viewport", "hud", "requires", "enhances", "contents",
]);

/** A renderer object is shorthand for rendererRequirements. Keep the project's
 * renderer mode and the hosted origin's Web API separate from these constraints. */
export function rendererRequirements(m: { renderer?: unknown; rendererRequirements?: unknown }): RendererPreference | undefined {
  if (typeof m.renderer === "string") {
    if (m.renderer !== "webgpu" && m.renderer !== "hybrid" && m.renderer !== "console") {
      throw new TypeError('renderer must be "webgpu", "hybrid", "console" or a renderer requirements object');
    }
  } else if (m.renderer !== undefined) {
    if (m.rendererRequirements !== undefined) throw new TypeError("Specify renderer requirements only once, in renderer or rendererRequirements");
    return rendererPreference(m.renderer);
  }
  return m.rendererRequirements === undefined ? undefined : rendererPreference(m.rendererRequirements);
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v);
}

export function validateControlTarget(target: unknown, where: string): string[] {
  if (typeof target === "string") {
    return target.trim().length > 0 ? [] : [`${where} must not be empty`];
  }
  if (!isRecord(target)) return [`${where} must be a key/action string or {click}/{touch}/{key} object`];
  const hasClick = "click" in target;
  const hasTouch = "touch" in target;
  const hasKey = "key" in target;
  if (+hasClick + +hasTouch + +hasKey !== 1) return [`${where} must specify one of click, touch or key`];
  if (hasKey) {
    if (typeof target.key !== "string" || !target.key.trim()) return [`${where}.key must be a non-empty key code`];
    if (typeof target.ramp !== "number" || !(target.ramp > 0 && target.ramp <= 2)) {
      return [`${where}.ramp must be seconds in (0, 2]`];
    }
  }
  if (hasClick) {
    const c = target.click;
    const ok = (typeof c === "string" && c.trim().length > 0) ||
      (Array.isArray(c) && c.length > 0 && c.every(s => typeof s === "string" && s.trim().length > 0));
    if (!ok) return [`${where}.click must be a non-empty selector or list of selectors`];
  }
  if (hasTouch) {
    if (typeof target.touch !== "string" || !target.touch.trim()) {
      return [`${where}.touch must be a non-empty CSS selector`];
    }
    if (target.fallback !== undefined) {
      const f = target.fallback;
      if (!Array.isArray(f) || f.length !== 2 || !f.every(n => typeof n === "number" && n >= 0 && n <= 1)) {
        return [`${where}.fallback must be [x, y] in 0..1`];
      }
    }
  }
  return [];
}

export function validateSplash(splash: unknown): string[] {
  if (splash === undefined || splash === "threert") return [];
  if (!isRecord(splash)) return ['splash must be "threert" or an object with image, background and fit'];
  const problems: string[] = [];
  for (const key of Object.keys(splash)) {
    if (key !== "image" && key !== "background" && key !== "fit") problems.push(`unknown field splash.${key}`);
  }
  if (splash.image !== undefined && (typeof splash.image !== "string" || !splash.image.toLowerCase().endsWith(".png"))) {
    problems.push("splash.image must be a PNG");
  }
  if (splash.background !== undefined && (typeof splash.background !== "string" || !/^#[0-9a-fA-F]{6}$/.test(splash.background))) {
    problems.push("splash.background must be a colour such as #101418");
  }
  if (splash.fit !== undefined && splash.fit !== "contain" && splash.fit !== "cover") {
    problems.push('splash.fit must be "contain" or "cover"');
  }
  return problems;
}

export const MAX_QUALITY_STEPS = 8;

function validateQuality(value: unknown, problems: string[], resolution: unknown) {
  if (!isRecord(value)) {
    problems.push("quality must be an object");
    return;
  }
  function fields(record: Record<string,unknown>, path: string, known: string[]) {
    for (const name of Object.keys(record)) if (!known.includes(name)) problems.push(`unknown field ${path}.${name}`);
  }
  function flags(record: Record<string,unknown>, path: string, names: string[]) {
    for (const name of names) if (record[name] !== undefined && typeof record[name] !== "boolean")
      problems.push(`${path}.${name} must be boolean`);
  }
  function numbers(record: Record<string,unknown>, path: string, names: string[], integer = false) {
    for (const name of names) {
      const n = record[name];
      if (n !== undefined && (typeof n !== "number" || !Number.isFinite(n) || n < 0 || integer && !Number.isSafeInteger(n)))
        problems.push(`${path}.${name} must be a non-negative ${integer ? "integer" : "finite number"}`);
    }
  }
  function names(list: unknown, path: string, patterns = false) {
    if (list === undefined) return;
    if (!Array.isArray(list) || (!patterns && !list.length) || new Set(list).size !== list.length ||
        !list.every(s => typeof s === "string" && s.trim() && (patterns ? /^[^*]+\*?$/.test(s) : !s.includes("*"))))
      problems.push(`${path} must contain unique, non-empty names${patterns ? " or prefixes ending in *" : ""}`);
  }

  fields(value, "quality", ["maxResolution", "gpu", "cpu", "geometry", "pageSelect", "hudCanvases"]);
  if (value.hudCanvases !== undefined) {
    const ids = value.hudCanvases;
    if (!Array.isArray(ids) || !ids.length || ids.length > 8 || new Set(ids).size !== ids.length ||
        !ids.every(id => typeof id === "string" && /^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(id)))
      problems.push("quality.hudCanvases needs one to eight unique element ids");
  }
  if (value.pageSelect !== undefined) {
    const select = value.pageSelect;
    if (!isRecord(select)) problems.push("quality.pageSelect must be an object");
    else {
      const modes = ["auto", "quality", "performance"];
      fields(select, "quality.pageSelect", ["id", ...modes]);
      if (typeof select.id !== "string" || !/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(select.id))
        problems.push("quality.pageSelect needs a select element id");
      if (!modes.some(key => select[key] !== undefined)) problems.push("quality.pageSelect needs at least one mode");
      for (const key of modes) {
        const v = select[key];
        if (v !== undefined && (typeof v !== "string" || !v.trim() || v.length > 64))
          problems.push("quality.pageSelect values must be short strings");
      }
    }
  }
  if (value.maxResolution !== undefined) {
    if (!RESOLUTIONS.includes(value.maxResolution as ResolutionHeight))
      problems.push(`quality.maxResolution must be one of ${RESOLUTIONS.join(", ")}`);
    if (resolution !== undefined && value.maxResolution !== resolution)
      problems.push("resolution and quality.maxResolution disagree");
  }
  if (value.geometry !== undefined) {
    const layout = value.geometry;
    if (!isRecord(layout)) problems.push("quality.geometry must be an object");
    else {
      fields(layout, "quality.geometry", ["packedAttributes", "versionedQueries"]);
      names(layout.packedAttributes, "quality.geometry.packedAttributes");
      flags(layout, "quality.geometry", ["versionedQueries"]);
    }
  }
  for (const axis of ["gpu", "cpu"]) {
    const steps = value[axis];
    if (steps === undefined) continue;
    if (!Array.isArray(steps) || steps.length < 1 || steps.length > MAX_QUALITY_STEPS) {
      problems.push(`quality.${axis} must be an array of 1 to ${MAX_QUALITY_STEPS} steps`);
      continue;
    }
    steps.forEach((step, idx) => {
      const path = `quality.${axis}[${idx}]`;
      if (!isRecord(step)) {
        problems.push(`${path} must be an object`);
        return;
      }
      if (step.label !== undefined && (typeof step.label !== "string" || !step.label.trim()))
        problems.push(`${path}.label must be a non-empty string`);
      if (axis === "cpu") {
        fields(step, path, ["label", "animDecimation", "audioVoices", "deferBackgroundPreload"]);
        numbers(step, path, ["animDecimation", "audioVoices"], true);
        flags(step, path, ["deferBackgroundPreload"]);
        return;
      }
      fields(step, path, ["label", "post", "exposure", "shadows", "rasterQuality", "localLights", "reflectionHz",
        "probeHz", "detailPixels", "instancePixels", "particleLayers", "omitObjects", "geometryLod", "staticBatching", "shaderFastMath"]);
      flags(step, path, ["staticBatching", "shaderFastMath"]);
      numbers(step, path, ["localLights"], true);
      numbers(step, path, ["reflectionHz", "probeHz", "detailPixels", "instancePixels", "particleLayers"]);
      if (step.post !== undefined && step.post !== "full" && step.post !== "inline-tonemap")
        problems.push(`${path}.post must be "full" or "inline-tonemap"`);
      if (step.exposure !== undefined && (typeof step.exposure !== "number" || !Number.isFinite(step.exposure) || step.exposure < 0.1 || step.exposure > 8))
        problems.push(`${path}.exposure must be a finite number between 0.1 and 8`);
      if (step.shadows !== undefined && !["full", "stable", "off"].includes(step.shadows as string))
        problems.push(`${path}.shadows must be "full", "stable" or "off"`);
      if (step.rasterQuality !== undefined && !["standard", "performance"].includes(step.rasterQuality as string))
        problems.push(`${path}.rasterQuality must be "standard" or "performance"`);
      names(step.omitObjects, path + ".omitObjects", true);
      const lod = step.geometryLod;
      if (lod !== undefined) {
        if (!isRecord(lod) || typeof lod.ratio !== "number" || !(lod.ratio > 0 && lod.ratio <= 1) ||
            typeof lod.tolerance !== "number" || !Number.isFinite(lod.tolerance) || lod.tolerance <= 0) {
          problems.push(`${path}.geometryLod requires ratio in (0,1] and tolerance > 0`);
        } else {
          fields(lod, path + ".geometryLod", ["ratio", "tolerance", "minIndices", "unindexedOnly", "preserveAttributes"]);
          flags(lod, path + ".geometryLod", ["unindexedOnly"]);
          numbers(lod, path + ".geometryLod", ["minIndices"], true);
          names(lod.preserveAttributes, path + ".geometryLod.preserveAttributes");
        }
      }
    });
  }
}

export interface ManifestCheck {
  requireBuild?: boolean;
  /** For a host that embeds it: no app is made of it, so it needs no id, version, build or input. */
  embedded?: boolean;
  /** Names of the parts its host adds (docs/HOSTS.md). */
  sections?: readonly string[];
}

/** Pure schema validation (no filesystem checks). */
export function validateManifestSchema(raw: unknown, opts: ManifestCheck = {}): string[] {
  if (!isRecord(raw)) return ["threert.json must be an object"];
  const m = raw;
  const problems: string[] = [];

  for (const key of Object.keys(m)) {
    if (!KNOWN_FIELDS.has(key) && !opts.sections?.includes(key)) problems.push(`unknown field ${key}`);
  }
  if (m.contents !== undefined) problems.push("contents belongs to a collection, which has no entry");
  if (m.license !== undefined && (typeof m.license !== "string" || !m.license.trim() || m.license.length > 80)) {
    problems.push("license must be an SPDX expression such as MIT or CC-BY-4.0");
  }
  problems.push(...validateHostFields(m));
  if (m.description !== undefined && (typeof m.description !== "string" || !m.description.trim() || m.description.length > 400)) {
    problems.push("description must be 1 to 400 characters");
  }
  try { rendererRequirements(m); } catch (error) { problems.push((error as Error).message); }
  if (m.hybrid !== undefined) {
    if (!isRecord(m.hybrid)) problems.push("hybrid must be an object of ray tracing settings");
    else {
      if (m.renderer !== "hybrid") problems.push('hybrid needs renderer "hybrid"');
      for (const [key, value] of Object.entries(m.hybrid)) {
        const error = hybridSettingError(key, value, "hybrid." + key);
        if (error) problems.push(error);
      }
    }
  }
  for (const key of ["web", "package"] as const) {
    const value = m[key];
    if (value === undefined) continue;
    let ok = false;
    try { const u = new URL(String(value)); ok = typeof value === "string" && u.protocol === "https:" && !u.username && !u.password; } catch {}
    if (!ok) problems.push(`${key} must be an https URL`);
  }
  for (const key of ["root", "html", "poster"] as const) {
    if (m[key] !== undefined && (typeof m[key] !== "string" || !(m[key] as string).trim())) problems.push(`${key} must be a path`);
  }
  if (m.schemaVersion !== undefined && m.schemaVersion !== 1) {
    problems.push("schemaVersion must be 1");
  }
  const maxName = m.origin ? 60 : 40;
  if (typeof m.name !== "string" || !m.name.trim() || m.name.length > maxName) {
    problems.push(`name must be 1 to ${maxName} characters`);
  }
  if (m.shortName !== undefined && (typeof m.shortName !== "string" || !m.shortName.trim() || m.shortName.length > 30)) {
    problems.push("shortName must be 1 to 30 characters");
  }
  if (opts.embedded && m.id === undefined) {
    // The host knows it by where it lives (contracts/ref.ts).
  } else if (typeof m.id !== "string" || !ID_RE.test(m.id) || m.id.length > 150) {
    problems.push("id must be a lowercase reverse-DNS name such as com.example.mygame (letters, digits and _; each part starts with a letter)");
  } else if (m.id.startsWith("dev.threert.")) {
    problems.push("id dev.threert.* belongs to ThreeRT's own apps; use your own domain");
  }
  if (m.aliases !== undefined) {
    if (!Array.isArray(m.aliases) || !m.aliases.every(a => typeof a === "string" && SLUG_RE.test(a))) {
      problems.push("aliases must be lowercase kebab-case identifiers");
    }
  }
  if (!(opts.embedded && m.version === undefined) && (typeof m.version !== "string" || !VERSION_RE.test(m.version))) {
    problems.push("version must look like 1, 1.2 or 1.2.3");
  }

  const isHosted = m.origin !== undefined;
  const needBuild = opts.requireBuild ?? !(isHosted || opts.embedded);
  if (needBuild || m.build !== undefined) {
    if (!Number.isInteger(m.build) || (m.build as number) < 1 || (m.build as number) > 2100000000) {
      problems.push("build must be a whole number from 1");
    }
  }

  if (m.resolution !== undefined && !RESOLUTIONS.includes(m.resolution as ResolutionHeight)) {
    problems.push(`resolution must be one of ${RESOLUTIONS.join(", ")}`);
  }

  let externalLobby = false;
  if (isHosted) {
    if (!isRecord(m.origin)) {
      problems.push("origin must be an object");
    } else {
      const o = m.origin;
      if (o.mode !== undefined && o.mode !== "native" && o.mode !== "external-lobby") {
        problems.push('origin.mode must be "native" or "external-lobby"');
      }
      externalLobby = o.mode === "external-lobby";
      if (typeof o.slug !== "string" || !SLUG_RE.test(o.slug)) {
        problems.push("origin.slug must be a lowercase slug");
      }
      if (!externalLobby) {
        if (typeof o.playUrl !== "string" || !o.playUrl.startsWith("https://")) {
          problems.push("origin.playUrl must be an https:// URL");
        }
        if (typeof o.entrySha256 !== "string" || !SHA256_RE.test(o.entrySha256)) {
          problems.push("origin.entrySha256 must be a 64-character lowercase hex SHA-256 digest");
        }
        if (o.renderer !== "webgpu" && o.renderer !== "webgl") {
          problems.push('origin.renderer must be "webgpu" or "webgl"');
        }
      } else if (typeof o.pageUrl !== "string" || !o.pageUrl.startsWith("https://")) {
        problems.push("origin.pageUrl must be an https:// URL for external-lobby titles");
      }
      if (o.pageFiles !== undefined && (!Array.isArray(o.pageFiles) || o.pageFiles.length > 32 ||
          new Set(o.pageFiles.map(f => f?.path)).size !== o.pageFiles.length ||
          o.pageFiles.some(f => !validPageFile(f) || f.path === m.entry || f.path === "index.html"))) {
        problems.push("origin.pageFiles must be distinct relative scripts, stylesheets or HTML templates");
      }
      if (o.pinnedAssets !== undefined) {
        if (!Array.isArray(o.pinnedAssets) || !o.pinnedAssets.every(p => typeof p === "string" && p.length > 0 && !p.startsWith("/"))) {
          problems.push("origin.pinnedAssets must be relative asset paths");
        }
      }
    }
  }

  if (!externalLobby) {
    if (typeof m.entry !== "string" || !m.entry.trim()) {
      problems.push("entry must be a path inside the project");
    }
  }

  if (m.cover !== undefined) {
    if (typeof m.cover === "string") {
      if (!m.cover.trim()) problems.push("cover path must not be empty");
    } else if (isRecord(m.cover)) {
      if (!COVER_MOTIFS.includes(m.cover.motif as CoverMotif)) {
        problems.push(`cover.motif must be one of ${COVER_MOTIFS.join(", ")}`);
      }
    } else {
      problems.push("cover must be a path or { motif } object");
    }
  }

  problems.push(...validateSplash(m.splash));

  if (!(opts.embedded && m.input === undefined)) problems.push(...validateInput(m.input, "input"));

  if (m.controls !== undefined) {
    if (!isRecord(m.controls)) {
      problems.push("controls must be an object");
    } else {
      const c = m.controls;
      if (c.gamepad !== undefined) {
        if (c.gamepad !== "standard") problems.push('controls.gamepad must be "standard"');
        if (!isRecord(m.input) || !m.input.gamepad) problems.push("controls.gamepad requires input.gamepad");
        if (c.stick || c.aim || c.menuBindings || c.menuConfirm)
          problems.push("controls.gamepad cannot also synthesize stick, aim or menu input");
      }
      if (c.stick !== undefined && !["wasd", "arrows", "pointer"].includes(c.stick as string)) {
        problems.push('controls.stick must be "wasd", "arrows" or "pointer"');
      }
      if (c.aim !== undefined) {
        if (typeof c.aim === "string") {
          if (!["pointer", "relative", "arrows"].includes(c.aim)) {
            problems.push('controls.aim must be "pointer", "relative", "arrows" or a touch-zone object');
          }
        } else if (isRecord(c.aim)) {
          if (c.aim.mode !== "touch-zone" || typeof c.aim.selector !== "string" || !c.aim.selector.trim()) {
            problems.push('controls.aim object must have mode: "touch-zone" and a non-empty selector');
          }
        } else {
          problems.push("controls.aim is invalid");
        }
      }
      if (c.menuConfirm !== undefined) {
        if (!Array.isArray(c.menuConfirm) || !c.menuConfirm.every(s => typeof s === "string" && s.trim().length > 0)) {
          problems.push("controls.menuConfirm must be an array of CSS selectors");
        }
      }
      for (const field of ["bindings", "menuBindings"] as const) {
        const map = c[field];
        if (map === undefined) continue;
        if (!isRecord(map)) {
          problems.push(`controls.${field} must be an object`);
          continue;
        }
        const validButtons = new Set<string>(GAMEPAD_BUTTONS);
        for (const [btn, target] of Object.entries(map)) {
          if (!validButtons.has(btn)) {
            problems.push(`controls.${field} has unknown button ${btn}`);
          } else {
            problems.push(...validateControlTarget(target, `controls.${field}.${btn}`));
          }
        }
      }
      if (c.menuBindings !== undefined && c.aim !== "relative") {
        problems.push('controls.menuBindings needs aim: "relative" (menus are told apart by pointer lock)');
      }
    }
  }

  if (m.guide !== undefined) {
    if (!isRecord(m.guide) || typeof m.guide.hint !== "string" || !m.guide.hint.trim()) {
      problems.push("guide must be an object with a non-empty hint");
    } else if (m.guide.rows !== undefined) {
      if (!Array.isArray(m.guide.rows) || !m.guide.rows.every(r =>
        Array.isArray(r) && r.length === 2 && typeof r[0] === "string" && typeof r[1] === "string")) {
        problems.push("guide.rows must be [input, action] string pairs");
      }
    }
  }

  if (isRecord(m.guide) && m.guide.gamepadKeycaps !== undefined) {
    const caps = m.guide.gamepadKeycaps;
    if (!isRecord(m.input) || !m.input.gamepad || !isRecord(caps) ||
        typeof caps.id !== "string" || !/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(caps.id) ||
        !Array.isArray(caps.rows) || !caps.rows.length || caps.rows.length > 16 ||
        !caps.rows.every(row => Array.isArray(row) && row.length && row.length <= 8 &&
          row.every(label => typeof label === "string" && label.length <= 24 && label.trim())))
      problems.push("guide.gamepadKeycaps requires a controller, an element id and rows of short labels");
  }

  if (m.companion !== undefined) {
    if (!isRecord(m.companion)) {
      problems.push("companion must be an object");
    } else if (m.companion.defaultTab !== undefined &&
        (typeof m.companion.defaultTab !== "string" || !["touchpad", "deck", "controls", "perf"].includes(m.companion.defaultTab))) {
      problems.push("companion.defaultTab must be touchpad, deck, controls or perf");
    } else if (m.companion.deck !== undefined) {
      if (!Array.isArray(m.companion.deck)) {
        problems.push("companion.deck must be an array");
      } else {
        if (m.companion.deck.length > 32) problems.push("companion.deck supports at most 32 actions");
        m.companion.deck.forEach((item, idx) => {
          if (!isRecord(item) || typeof item.label !== "string" || !item.label.trim()) {
            problems.push(`companion.deck[${idx}] needs a non-empty label`);
          } else {
            problems.push(...validateControlTarget(item.action, `companion.deck[${idx}].action`));
          }
        });
      }
    }
  }

  if (m.quality !== undefined) validateQuality(m.quality, problems, m.resolution);

  if (m.trial !== undefined && m.trial !== "guest") {
    if (!isRecord(m.trial) || !Array.isArray(m.trial.boot) || m.trial.boot.length === 0) {
      problems.push('trial must be "guest" or an object with a non-empty boot step array');
    }
  }

  if (m.pgo !== undefined && (typeof m.pgo !== "string" || !m.pgo.trim())) {
    problems.push("pgo must be a relative path string");
  }

  return problems;
}

/** A downloadable project without a synthetic mapping handles controller
 * input itself. The declaration still controls whether it can start. */
export function projectControls(input?: TitleInput, controls?: ControlsSpec): ControlsSpec | undefined {
  return controls ?? (input?.gamepad ? { gamepad: "standard" } : undefined);
}

/** Flatten string-explainable bindings for native Android Legend / KeyDeck display. */
export function flatControlsSummary(controls?: ControlsSpec): Record<string, string> | undefined {
  if (!controls) return undefined;
  const out: Record<string, string> = {};
  if (controls.stick) out.stick = controls.stick;
  if (typeof controls.aim === "string") out.aim = controls.aim;
  else if (controls.aim?.mode === "touch-zone") out.aim = "relative";
  if (controls.bindings) {
    for (const [btn, target] of Object.entries(controls.bindings)) {
      if (typeof target === "string") out[btn] = target;
      else if (target && "label" in target && target.label) out[btn] = target.label;
      else if (target && "key" in target) out[btn] = target.key;
      else if (target && "touch" in target) out[btn] = "Touch action";
      else if (target && "click" in target) out[btn] = "Action";
    }
  }
  return out;
}

/** Resolve legacy input once at the same boundary for hosted and bundled games.
 * Both callers validate conflicts before projecting the manifest. */
export function normalizeQuality(m: Pick<ThreeRTManifest, "resolution" | "quality">) {
  const { maxResolution, ...quality } = m.quality ?? {};
  const resolution = m.resolution ?? maxResolution ?? 720;
  return { resolution, ...(Object.keys(quality).length ? { quality } : {}) };
}

function deriveGraphicsPresets(quality?: QualityLadderSpec) {
  const gpu = quality?.gpu;
  if (!gpu?.length) return undefined;
  const low = gpu[gpu.length - 1];
  const perf = low?.rasterQuality === "performance" ? "rapid" : "mobile";
  return { auto: perf, quality: "mobile", performance: perf };
}

/** Normalizes a validated ThreeRTManifest into the runtime catalog game record consumed by Android/UI/Player. */
export function manifestToCatalogGame(m: ThreeRTManifest, sourceId: string, slugOverride?: string) {
  const externalLobby = m.origin?.mode === "external-lobby";
  const slug = slugOverride ?? m.origin?.slug ?? m.id;
  const { resolution, quality } = normalizeQuality(m);
  const requirements = rendererRequirements(m);
  return {
    id: m.id,
    slug,
    ...(m.aliases?.length ? { aliases: m.aliases } : {}),
    title: m.name,
    ...(m.shortName ? { shortTitle: m.shortName } : {}),
    ...(m.author ? { author: m.author } : {}),
    ...(m.genre ? { genre: m.genre } : {}),
    ...(m.badge ? { badge: m.badge } : externalLobby ? { badge: "Room required" } : {}),
    source: sourceId,
    version: m.origin?.upstreamVersion ?? m.version,
    manifestVersion: m.version,
    // With no explicit ceiling, hosted games follow the display tier.
    // Standalone bundles keep the documented 720p project default.
    ...(!m.origin || m.resolution !== undefined || m.quality?.maxResolution !== undefined ? { resolution } : {}),
    ...(externalLobby ? { roomRequired: true } : {}),
    ...(m.origin?.multiplayer !== undefined ? { multiplayer: m.origin.multiplayer } : {}),
    ...(m.origin?.rank !== undefined ? { rank: m.origin.rank } : {}),
    ...(m.origin?.players !== undefined ? { players: m.origin.players } : {}),
    ...(m.origin?.pageUrl ? { pageUrl: m.origin.pageUrl } : {}),
    ...(m.origin?.playUrl ? { playUrl: m.origin.playUrl } : {}),
    ...(m.origin?.renderer ? { renderer: m.origin.renderer } : {}),
    ...(requirements ? { rendererRequirements: requirements } : {}),
    ...(!externalLobby && m.entry ? { entry: m.entry } : {}),
    ...(m.origin?.entrySha256 ? { entrySha256: m.origin.entrySha256 } : {}),
    ...(m.origin?.pageFiles?.length ? { pageFiles: m.origin.pageFiles } : {}),
    ...(m.origin?.pinnedAssets?.length ? { pinnedAssets: m.origin.pinnedAssets } : {}),
    ...(typeof m.cover === "object" && m.cover ? { coverMotif: m.cover.motif, ...(m.cover.accent ? { coverAccent: m.cover.accent } : {}) } : {}),
    ...(typeof m.splash === "object" && m.splash ? { splash: m.splash } : {}),
    input: m.input,
    ...(m.limits ? { limits: m.limits } : {}),
    ...(m.guide?.hint ? { hint: m.guide.hint } : {}),
    ...(m.guide?.start ? { start: m.guide.start } : {}),
    ...(m.guide ? { guide: m.guide } : {}),
    ...(m.controls ? {
      controls: flatControlsSummary(m.controls),
      controlSpec: m.controls,
    } : {}),
    ...(m.companion ? { companion: m.companion } : {}),
    ...(quality ? { quality, graphics: deriveGraphicsPresets(quality) } : {}),
    ...(m.trial === "guest" ? { hasTrial: true, guestTrial: true } : m.trial ? { trialSpec: m.trial, hasTrial: true } : {}),
  };
}
