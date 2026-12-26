// The part of threert.json that says where a project can run (docs/HOSTS.md).
// android/catalog/manifest.ts checks it with the rest of the file.
import { CAPABILITY_RE, unknownCapabilities, type CapabilityId } from "./capabilities.ts";
import { parseRef } from "./ref.ts";
import { checkSchema, sentence, type JsonSchema } from "./schema.ts";
import type { Size } from "./host.ts";

/** `fixed`: the page has one size and is scaled as a whole. `dynamic`: it lays itself out for the size it gets, any size where it names no `min` or `max`. */
export type Viewport = { fixed: Size } | { dynamic: { initial: Size; min?: Size; max?: Size } };

/**
 * One way to show the game's HUD: its buttons, its readouts, its menus. `needs` is what the host has to have for it,
 * `ui.html` or `ui.components` and whatever else this way is made for (`display.auxiliary`). Without needs, the game
 * draws it in its own scene.
 */
export interface HudWay { id: string; needs: CapabilityId[] }

export interface HostFields {
  /** Ids of the hosts it is made for. Without them, every host whose contract fits. */
  hosts?: string[];
  viewport?: Viewport;
  /** The ways it can show its HUD, the one it likes best first. */
  hud?: HudWay[];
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
    type: "array", minItems: 1, items: {
      type: "object", additionalProperties: false, required: ["id", "needs"],
      properties: { id: { type: "string", pattern: "^[a-z][a-z0-9]*(-[a-z0-9]+)*$", description: "lowercase words with hyphens" }, needs: ids },
    },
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
  const { requires = [], enhances = [], hud = [], viewport } = m as HostFields;
  if (new Set(hud.map(w => w.id)).size < hud.length) problems.push("hud: two ways have the same id");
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
