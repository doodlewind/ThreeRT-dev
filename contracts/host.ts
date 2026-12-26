// A host contract: what a program that runs ThreeRT pages promises them, as
// JSON (threert.host.json, docs/HOSTS.md).
//
//   platform   the operating system it runs on
//   form       the place a page has there
//                takeover  the whole screen (a phone, a handheld, a console)
//                window    a window among others
//                widget    a thing on the desktop without a window around it
//                embedded  a part of another program, which loads and stops it
//   sections   parts of threert.json that only this host understands, each with
//              its JSON Schema: how a program that runs many small projects (a
//              player and its songs) says what one of them has to bring
//
// A program and an operating system may have several hosts, and one page can
// run in many. Follows PocketJS (contracts/spec/profile.ts, hosts/).
import { CAPABILITY_RE, IMPLIES, unknownCapabilities, type CapabilityId } from "./capabilities.ts";
import { checkSchema, sentence, type JsonSchema } from "./schema.ts";

export const HOST_FORMAT = "threert-host/1" as const;
/** The name of the file. */
export const HOST_FILE = "threert.host.json";
export const FORMS = ["takeover", "window", "widget", "embedded"] as const;
export type Form = typeof FORMS[number];
export const PLATFORMS = ["macos", "windows", "ios", "android", "linux", "web", "any"] as const;
/** `console`: a renderer of console/, which has three.js's scenes, materials and TSL and no WebGPU device. */
export const RENDERERS = ["webgpu", "hybrid", "console"] as const;
export type HostRenderer = typeof RENDERERS[number];
/** What WebGPURenderer can do on every host (`rendererRequirements`, android/runtime/platform.ts); more depends on the device, and only "hybrid" has it. */
export const WEBGPU_FEATURES = ["tsl", "compute", "custom-postfx", "native-scene"] as const;
/** Width and height in CSS pixels. */
export type Size = readonly [number, number];

export interface HostContract {
  $schema?: string;
  format: typeof HOST_FORMAT;
  id: string;
  /** One sentence for people. */
  about?: string;
  platform: typeof PLATFORMS[number];
  form: Form;
  display: {
    /** Sizes the page can have. The first is the one a page gets that names none. */
    logicalViewports: readonly Size[];
    /** Any size between these as well. */
    dynamicViewport?: { min: Size; max: Size };
  };
  /** `renderer` values of threert.json the host has. */
  renderers: readonly HostRenderer[];
  /** What every page has there. */
  capabilities: readonly CapabilityId[];
  /** What a page has on some devices or for some people: it asks at run time (ThreeRT.has). */
  varies?: readonly CapabilityId[];
  /** Own parts of threert.json, by name. */
  sections?: Record<string, HostSection>;
}
export interface HostSection {
  /** The part's JSON Schema: a path beside the contract, or the schema itself. */
  schema: string | JsonSchema;
  /** Which threert.json has it: a project's (the default, one of them is needed) or a collection's (never needed). */
  in?: "project" | "collection";
}

const size: JsonSchema = { type: "array", items: { type: "integer", minimum: 1, maximum: 16384 }, minItems: 2, maxItems: 2 };
const ids: JsonSchema = { type: "array", items: { type: "string", pattern: CAPABILITY_RE.source, description: "a capability id such as input.pointer" }, uniqueItems: true };

export const HOST_SCHEMA: JsonSchema = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  $id: "https://raw.githubusercontent.com/meshy-dev/ThreeRT/main/contracts/schema/threert-host-1.json",
  title: "ThreeRT host contract, format 1",
  type: "object", additionalProperties: false,
  required: ["format", "id", "platform", "form", "display", "renderers", "capabilities"],
  properties: {
    $schema: { type: "string" },
    format: { const: HOST_FORMAT },
    id: { type: "string", pattern: "^[a-z][a-z0-9]*(-[a-z0-9]+)*$", description: "lowercase words with hyphens" },
    about: { type: "string", minLength: 1, maxLength: 200 },
    platform: { enum: PLATFORMS },
    form: { enum: FORMS },
    display: {
      type: "object", additionalProperties: false, required: ["logicalViewports"],
      properties: {
        logicalViewports: { type: "array", items: size, minItems: 1, uniqueItems: true },
        dynamicViewport: { type: "object", additionalProperties: false, required: ["min", "max"], properties: { min: size, max: size } },
      },
    },
    renderers: { type: "array", items: { enum: RENDERERS }, minItems: 1, uniqueItems: true },
    capabilities: ids,
    varies: ids,
    sections: {
      type: "object",
      propertyNames: { type: "string", pattern: "^[a-z][a-zA-Z0-9]{1,31}$", description: "a name such as song" },
      additionalProperties: {
        type: "object", additionalProperties: false, required: ["schema"],
        properties: {
          schema: { anyOf: [{ type: "string", pattern: "^(?!\\.{0,2}/)(?!.*/\\.{0,2}/)[^\\\\:%?#]+\\.json$", description: "the path of a JSON Schema beside the contract or below it" }, { type: "object" }] },
          in: { enum: ["project", "collection"] },
        },
      },
    },
  },
};

/** `taken`: the fields ThreeRT itself reads from threert.json, whose names a host's section cannot have. */
export function validateHost(raw: unknown, taken: ReadonlySet<string> = new Set()): string[] {
  const problems = checkSchema(raw, HOST_SCHEMA).map(sentence);
  if (problems.length) return problems;
  const h = raw as HostContract, all = [...h.capabilities, ...h.varies ?? []];
  for (const id of h.varies ?? []) if (h.capabilities.includes(id)) problems.push(`${id} is in both capabilities and varies`);
  for (const [id, needs] of Object.entries(IMPLIES)) if (all.includes(id) && !all.includes(needs)) problems.push(`${id} needs ${needs}`);
  // Only a host that defines ids of its own may list ones the registry does not have, and never under ThreeRT's prefixes.
  for (const id of unknownCapabilities(all)) {
    if (/^(input|display|frame|ui|audio|storage|memory|widget)\./.test(id)) problems.push(`${id} is not a capability ThreeRT defines`);
  }
  const d = h.display.dynamicViewport;
  if (d && (d.min[0] > d.max[0] || d.min[1] > d.max[1])) problems.push("display.dynamicViewport: min is larger than max");
  if (d && !fits(h.display.logicalViewports[0], { display: { logicalViewports: [], dynamicViewport: d } })) problems.push("display.logicalViewports[0] is outside dynamicViewport");
  for (const name of Object.keys(h.sections ?? {})) if (taken.has(name)) problems.push(`sections.${name} is a field of threert.json already`);
  return problems;
}

/** Whether a page of this size can be shown. */
export function fits(size: Size, h: Pick<HostContract, "display">): boolean {
  const d = h.display.dynamicViewport;
  return h.display.logicalViewports.some(v => v[0] === size[0] && v[1] === size[1]) ||
    !!d && size[0] >= d.min[0] && size[1] >= d.min[1] && size[0] <= d.max[0] && size[1] <= d.max[1];
}
