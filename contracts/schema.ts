// The part of JSON Schema (2020-12) the contracts are written in, and its
// check. Contracts are published as schemas so editors and other tools can
// read them; this is the same check without a dependency, for the CLI, hosts
// and tests. A keyword it does not know is an error, never ignored.

export interface JsonSchema {
  $schema?: string; $id?: string; $ref?: string; $defs?: Record<string, JsonSchema>;
  title?: string; description?: string; examples?: unknown[]; default?: unknown;
  type?: "object" | "array" | "string" | "number" | "integer" | "boolean" | "null";
  const?: unknown; enum?: readonly unknown[]; anyOf?: JsonSchema[];
  properties?: Record<string, JsonSchema>; required?: readonly string[]; additionalProperties?: boolean | JsonSchema; propertyNames?: JsonSchema; minProperties?: number;
  items?: JsonSchema; minItems?: number; maxItems?: number; uniqueItems?: boolean;
  minLength?: number; maxLength?: number; pattern?: string;
  minimum?: number; maximum?: number; exclusiveMinimum?: number;
}

export interface Problem {
  /** JSON pointer into the document: "/song/recordings/0/duration". */
  path: string;
  message: string;
}

const KEYWORDS = new Set(["$schema", "$id", "$ref", "$defs", "title", "description", "examples", "default", "type", "const", "enum", "anyOf",
  "properties", "required", "additionalProperties", "propertyNames", "minProperties", "items", "minItems", "maxItems", "uniqueItems",
  "minLength", "maxLength", "pattern", "minimum", "maximum", "exclusiveMinimum"]);
const own = (o: object, k: string) => Object.prototype.hasOwnProperty.call(o, k);
const step = (path: string, key: string | number) => `${path}/${String(key).replace(/~/g, "~0").replace(/\//g, "~1")}`;
const typeOf = (v: unknown) => v === null ? "null" : Array.isArray(v) ? "array" : typeof v;
const show = (v: unknown) => JSON.stringify(v);

export function checkSchema(value: unknown, schema: JsonSchema, path = "", root: JsonSchema = schema): Problem[] {
  for (const key of Object.keys(schema)) if (!KEYWORDS.has(key)) throw new Error(`The schema uses ${key}, which this check does not know`);
  const out: Problem[] = [], bad = (message: string, at = path) => { out.push({ path: at, message }); };
  if (schema.$ref) {
    const name = /^#\/\$defs\/([^/]+)$/.exec(schema.$ref)?.[1], target = name && root.$defs?.[name];
    if (!target) throw new Error(`The schema has no ${schema.$ref}`);
    out.push(...checkSchema(value, target, path, root));
  }
  const type = typeOf(value);
  if (schema.type && !(schema.type === type || (schema.type === "integer" && Number.isInteger(value)))) {
    bad(`must be ${/^[aio]/.test(schema.type) ? "an" : "a"} ${schema.type}`);
    return out;
  }
  if (own(schema, "const") && show(value) !== show(schema.const)) bad(`must be ${show(schema.const)}`);
  if (schema.enum && !schema.enum.some(v => show(v) === show(value))) bad(`must be one of ${schema.enum.map(show).join(", ")}`);
  if (schema.anyOf) {
    const tries = schema.anyOf.map(s => checkSchema(value, s, path, root));
    // The nearest miss says more than "none of them".
    if (!tries.some(t => !t.length)) out.push(...tries.sort((a, b) => depth(b) - depth(a) || a.length - b.length)[0]);
  }
  if (type === "string") {
    const s = value as string, n = [...s].length;
    if (schema.minLength !== undefined && n < schema.minLength) bad(schema.minLength === 1 ? "must not be empty" : `must have at least ${schema.minLength} characters`);
    if (schema.maxLength !== undefined && n > schema.maxLength) bad(`must have at most ${schema.maxLength} characters`);
    if (schema.pattern && !new RegExp(schema.pattern, "u").test(s)) bad(schema.description ? `must be ${schema.description}` : `must match ${schema.pattern}`);
  } else if (type === "number") {
    const n = value as number;
    if (schema.minimum !== undefined && n < schema.minimum) bad(`must be at least ${schema.minimum}`);
    if (schema.maximum !== undefined && n > schema.maximum) bad(`must be at most ${schema.maximum}`);
    if (schema.exclusiveMinimum !== undefined && n <= schema.exclusiveMinimum) bad(`must be more than ${schema.exclusiveMinimum}`);
  } else if (type === "array") {
    const a = value as unknown[];
    if (schema.minItems !== undefined && a.length < schema.minItems) bad(`must have at least ${schema.minItems} item${schema.minItems === 1 ? "" : "s"}`);
    if (schema.maxItems !== undefined && a.length > schema.maxItems) bad(`must have at most ${schema.maxItems} items`);
    if (schema.uniqueItems && new Set(a.map(show)).size !== a.length) bad("must not repeat an item");
    if (schema.items) a.forEach((v, i) => out.push(...checkSchema(v, schema.items!, step(path, i), root)));
  } else if (type === "object") {
    const o = value as Record<string, unknown>;
    for (const key of schema.required ?? []) if (!own(o, key)) bad(`needs ${key}`);
    if (schema.minProperties !== undefined && Object.keys(o).length < schema.minProperties) bad(`must have at least ${schema.minProperties} member${schema.minProperties === 1 ? "" : "s"}`);
    for (const [key, v] of Object.entries(o)) {
      const at = step(path, key), known = schema.properties && own(schema.properties, key) ? schema.properties[key] : undefined;
      if (schema.propertyNames) for (const p of checkSchema(key, schema.propertyNames, at, root)) out.push({ path: at, message: `the name ${p.message}` });
      if (known) out.push(...checkSchema(v, known, at, root));
      else if (schema.additionalProperties === false) bad("is not a known field", at);
      else if (schema.additionalProperties && schema.additionalProperties !== true) out.push(...checkSchema(v, schema.additionalProperties, at, root));
    }
  }
  return out;
}
/** The keywords of a schema this check does not know, with their places: a host's own schema is refused before anything is checked with it. */
export function unknownKeywords(schema: unknown, path = ""): Problem[] {
  if (!schema || typeof schema !== "object" || Array.isArray(schema)) return [{ path, message: "must be a schema (an object)" }];
  const out: Problem[] = [], s = schema as Record<string, unknown>;
  for (const [key, v] of Object.entries(s)) {
    const at = step(path, key);
    if (!KEYWORDS.has(key)) out.push({ path: at, message: "is not a keyword ThreeRT's check knows" });
    else if (key === "$ref") { if (typeof v !== "string" || !/^#\/\$defs\/[^/]+$/.test(v)) out.push({ path: at, message: "must be #/$defs/<name>" }); }
    else if (key === "properties" || key === "$defs") for (const [name, one] of Object.entries(v as object ?? {})) out.push(...unknownKeywords(one, step(at, name)));
    else if (key === "anyOf") (Array.isArray(v) ? v : [v]).forEach((one, i) => out.push(...unknownKeywords(one, step(at, i))));
    else if (key === "items" || key === "propertyNames" || (key === "additionalProperties" && typeof v !== "boolean")) out.push(...unknownKeywords(v, at));
  }
  return out;
}
const depth = (problems: Problem[]) => Math.max(0, ...problems.map(p => p.path.split("/").length));

/** "/song/bpm must be at least 20" */
export const sentence = (p: Problem) => `${p.path ? p.path.slice(1).replace(/\//g, ".").replace(/\.(\d+)(?=\.|$)/g, "[$1]") : "it"} ${p.message}`;
