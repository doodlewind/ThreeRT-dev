// The part of threert.json that says where a project can run (docs/HOSTS.md).
// android/catalog/manifest.ts checks it with the rest of the file.
import { CAPABILITY_RE, unknownCapabilities, type CapabilityId } from "./capabilities.ts";
import { parseRef } from "./ref.ts";
import { checkSchema, sentence, type JsonSchema } from "./schema.ts";
import type { Size } from "./host.ts";

/** `fixed`: the page has one size and is scaled as a whole. `dynamic`: it lays itself out for the size it gets, any size where it names no `min` or `max`. */
export type Viewport = { fixed: Size } | { dynamic: { initial: Size; min?: Size; max?: Size } };

/** One of the game's HUDs, by its file. The file's kind says what draws it; `needs` is what else this one is made for (`display.auxiliary`). */
export interface HudFile { entry: string; needs?: CapabilityId[] }
/** A HUD's file and everything its host has to have. */
export interface HudWay { entry: string; needs: CapabilityId[] }

const KINDS: [RegExp, CapabilityId][] = [[/\.html?$/i, "ui.html"], [/\.[jt]sx$/i, "ui.components"]];
const drawnBy = (entry: string) => KINDS.find(([kind]) => kind.test(entry))?.[1];

/**
 * The HUDs a project has, the one it likes best first (docs/HUD.md). Without `hud`, a project with `html` has it in
 * there, and one whose entry is a page in that. An empty list: the game draws what it has to say in its own scene, and needs nothing of a host.
 */
export function hudWays(m: { hud?: HostFields["hud"]; html?: unknown; entry?: unknown }): HudWay[] | undefined {
  if (m.hud === undefined) {
    const page = m.html ?? (drawnBy(String(m.entry)) === "ui.html" ? m.entry : undefined);
    return page ? [{ entry: String(page), needs: ["ui.html"] }] : undefined;
  }
  return (typeof m.hud === "string" ? [m.hud] : m.hud).map(one => {
    const { entry, needs = [] } = typeof one === "string" ? { entry: one } : one, kind = drawnBy(entry);
    return { entry, needs: [...new Set([...kind ? [kind] : [], ...needs])] };
  });
}

export interface HostFields {
  /** Ids of the hosts it is made for. Without them, every host whose contract fits. */
  hosts?: string[];
  viewport?: Viewport;
  /** The file of its HUD: a page, or a tree of components. Several files are several HUDs, the one it likes best first. */
  hud?: string | (string | HudFile)[];
  /** It cannot run without these. */
  requires?: CapabilityId[];
  /** It uses these where they are (`ThreeRT.has`) and does without elsewhere. */
  enhances?: CapabilityId[];
}

/** A repository of projects (contracts/ref.ts). */
export interface Collection {
  $schema?: string;
  name: string;
  description?: string;
  author?: string | { name: string; url?: string };
  license?: string;
  poster?: string;
  contents: string[];
}

const size: JsonSchema = { type: "array", items: { type: "integer", minimum: 1, maximum: 16384 }, minItems: 2, maxItems: 2 };
const ids: JsonSchema = { type: "array", items: { type: "string", pattern: CAPABILITY_RE.source, description: "a capability id such as widget.shape" }, uniqueItems: true };
const hudFile: JsonSchema = { type: "string", pattern: "\\.([hH][tT][mM][lL]?|[jJtT][sS][xX])$", description: "a page (.html) or components (.tsx, .jsx)" };
export const HOST_FIELDS: Record<keyof HostFields, JsonSchema> = {
  hosts: { type: "array", items: { type: "string", pattern: "^[a-z][a-z0-9]*(-[a-z0-9]+)*$", description: "the id of a host" }, minItems: 1, uniqueItems: true },
  viewport: {
    anyOf: [
      { type: "object", additionalProperties: false, required: ["fixed"], properties: { fixed: size } },
      { type: "object", additionalProperties: false, required: ["dynamic"], properties: { dynamic: {
        type: "object", additionalProperties: false, required: ["initial"], properties: { initial: size, min: size, max: size } } } },
    ],
  },
  hud: {
    anyOf: [hudFile, { type: "array", items: { anyOf: [hudFile, { type: "object", additionalProperties: false, required: ["entry"], properties: { entry: hudFile, needs: ids } }] } }],
  },
  requires: ids,
  enhances: ids,
};
const COLLECTION: Record<string, JsonSchema> = {
  $schema: { type: "string" },
  name: { type: "string", minLength: 1, maxLength: 80 },
  description: { type: "string", minLength: 1, maxLength: 400 },
  author: { anyOf: [{ type: "string", minLength: 1, maxLength: 80 }, { type: "object", additionalProperties: false, required: ["name"], properties: { name: { type: "string", minLength: 1, maxLength: 80 }, url: { type: "string", pattern: "^https://", description: "an https address" } } }] },
  license: { type: "string", minLength: 1, maxLength: 80 },
  poster: { type: "string", minLength: 1 },
  contents: { type: "array", items: { type: "string", minLength: 1 }, minItems: 1, maxItems: 500, uniqueItems: true },
};

export function validateHostFields(m: Record<string, unknown>): string[] {
  const problems: string[] = [];
  for (const [key, schema] of Object.entries(HOST_FIELDS)) if (m[key] !== undefined) problems.push(...checkSchema(m[key], schema, "/" + key).map(sentence));
  if (problems.length) return problems;
  const { requires = [], enhances = [], viewport } = m as HostFields, hud = m.hud === undefined ? [] : hudWays(m)!;
  if (new Set(hud.map(w => w.entry)).size < hud.length) problems.push("hud names a file twice");
  for (const id of requires) if (enhances.includes(id)) problems.push(`${id} is in both requires and enhances`);
  // A project that names no host has nobody to define other ids.
  if (!m.hosts) for (const id of unknownCapabilities([...new Set([...requires, ...enhances, ...hud.flatMap(w => w.needs)])])) problems.push(`${id} is not a capability ThreeRT defines; name the host that has it in hosts`);
  if (viewport && "dynamic" in viewport) {
    const { initial, min = initial, max = initial } = viewport.dynamic;
    if ([0, 1].some(i => min[i] > initial[i] || initial[i] > max[i])) problems.push("viewport.dynamic: initial must lie between min and max");
  }
  return problems;
}

export const isCollection = (raw: unknown): raw is Collection => !!raw && typeof raw === "object" && "contents" in raw;

/** `sections`: names a host adds to a collection's file. */
export function validateCollection(raw: unknown, sections: readonly string[] = []): string[] {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return ["threert.json must be an object"];
  const m = raw as Record<string, unknown>, problems: string[] = [];
  if (m.entry !== undefined) problems.push("a collection has contents and no entry; put the project in a folder of its own");
  const { entry: _, ...rest } = m;
  for (const name of sections) delete rest[name];
  problems.push(...checkSchema(rest, { type: "object", additionalProperties: false, required: ["name", "contents"], properties: COLLECTION }).map(sentence));
  if (Array.isArray(m.contents)) m.contents.forEach((text, i) => {
    if (typeof text === "string" && text && !parseRef(text)) problems.push(`contents[${i}] must be a folder of this repository or github:owner/repo/folder@version, not ${JSON.stringify(text)}`);
  });
  return problems;
}
