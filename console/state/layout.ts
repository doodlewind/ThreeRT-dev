// The state of a game as a row of numbers, for a renderer in another language.
//
// A game says nothing extra for this: its state is an object of numbers, booleans, and objects and lists of them, and the
// object itself is what the layout is made from. There is one description of the row, and both sides are made of it: the
// script that writes it, and the structs that read it, with the game's own names. Nobody counts places by hand.
//
// The first number is a digest of all names and kinds. A program that was built for another state finds that out at the
// first frame instead of reading the wrong numbers.

export type Shape =
  | { kind: "number" }
  | { kind: "boolean" }
  | { kind: "object"; fields: [name: string, shape: Shape][] }
  | { kind: "list"; of: Shape; count: number };
export interface Field { path: string; kind: "number" | "boolean" }
export interface Layout {
  shape: Shape;
  /** All of them in the order of the row. The digest stands before the first one. */
  fields: Field[];
  /** Numbers in the row, with the digest. */
  length: number;
  digest: number;
}

const kindOf = (v: unknown) => (Array.isArray(v) ? "a list" : v === null ? "null" : `a ${typeof v}`);
/** What a value is made of. `at` names it in errors. */
export function shape(value: unknown, at = "state"): Shape {
  if (typeof value === "number") return { kind: "number" };
  if (typeof value === "boolean") return { kind: "boolean" };
  if (Array.isArray(value)) {
    if (!value.length) throw new Error(`${at} is an empty list: its length and what is in it have to be known from the start`);
    const all = value.map((v, i) => shape(v, `${at}[${i}]`)), of = all[0]!;
    all.forEach((s, i) => { if (JSON.stringify(s) !== JSON.stringify(of)) throw new Error(`${at}[${i}] is not made like ${at}[0]`); });
    return { kind: "list", of, count: value.length };
  }
  if (value && typeof value === "object" && [Object.prototype, null].includes(Object.getPrototypeOf(value))) {
    const fields = Object.entries(value).map(([name, v]): [string, Shape] => {
      if (!/^[A-Za-z][A-Za-z0-9]*$/.test(name)) throw new Error(`${at}.${name}: letters and digits only, as other languages have to say it too`);
      return [name, shape(v, `${at}.${name}`)];
    });
    if (!fields.length) throw new Error(`${at} is empty`);
    return { kind: "object", fields };
  }
  throw new Error(`${at} is ${value && typeof value === "object" ? `a ${value.constructor?.name}` : kindOf(value)}: a state is numbers, booleans, plain objects and lists of a fixed length`);
}
function walk(s: Shape, path: string, out: Field[]) {
  if (s.kind === "object") for (const [name, f] of s.fields) walk(f, path ? `${path}.${name}` : name, out);
  else if (s.kind === "list") for (let i = 0; i < s.count; i++) walk(s.of, `${path}[${i}]`, out);
  else out.push({ path, kind: s.kind });
}
/** The layout of a state, from the state itself. */
export function layout(state: unknown): Layout {
  const s = shape(state), fields: Field[] = [];
  if (s.kind !== "object") throw new Error("a state is an object");
  walk(s, "", fields);
  // FNV-1a. 24 bits, which a 32-bit float holds as they are, and never 0, which empty memory has.
  let hash = 0x811c9dc5;
  for (const c of fields.map(f => `${f.path}:${f.kind}`).join("\n")) hash = Math.imul(hash ^ c.charCodeAt(0), 0x01000193) >>> 0;
  return { shape: s, fields, length: fields.length + 1, digest: ((hash ^ (hash >>> 24)) & 0xffffff) || 1 };
}

/** The module `threert:state` of a script: `write(state, row)`, and the row's `length`. */
export function script({ fields, length, digest }: Layout): string {
  const lines: string[] = [];
  // An item of a list once, not for each of its numbers.
  let open = "";
  for (const [i, { path, kind }] of fields.entries()) {
    const cut = path.lastIndexOf("]") + 1, item = path.slice(cut) ? path.slice(0, cut) : "";
    if (item !== open) {
      if (open) lines.push("  }");
      if (item) lines.push(`  {\n    const o = s.${item}`);
      open = item;
    }
    const from = item ? `o${path.slice(cut)}` : `s.${path}`;
    lines.push(`  ${item ? "  " : ""}out[${i + 1}] = ${kind === "boolean" ? `${from} ? 1 : 0` : from}`);
  }
  if (open) lines.push("  }");
  return `export const length = ${length}
export const digest = ${digest}
export function write(s, out) {
  out[0] = ${digest}
${lines.join("\n")}
}
`;
}

/** One row, for tools. A script has `write` of `threert:state`, which reads no names. */
export function row({ shape: whole, length, digest }: Layout, state: unknown): Float32Array {
  const out = new Float32Array(length);
  let at = 0;
  out[at++] = digest;
  const put = (s: Shape, v: any) => {
    if (s.kind === "object") for (const [name, f] of s.fields) put(f, v[name]);
    else if (s.kind === "list") for (let i = 0; i < s.count; i++) put(s.of, v[i]);
    else out[at++] = Number(v);
  };
  put(whole, state);
  return out;
}

const RESERVED = new Set("as async await box break const continue crate do dyn else enum extern false final fn for gen if impl in let loop macro match mod move mut override priv pub ref return self static struct super trait true try type typeof unsafe unsized use virtual where while yield".split(" "));
const snake = (s: string) => { const n = s.replace(/[A-Z]+/g, (c, i: number) => (i ? "_" : "") + c.toLowerCase()); return RESERVED.has(n) ? `r#${n}` : n; };
const pascal = (s: string) => s[0]!.toUpperCase() + s.slice(1);
const ONE: Record<string, string> = { people: "person", children: "child", men: "man", women: "woman", feet: "foot", vertices: "vertex", indices: "index", axes: "axis" };
const one = (s: string) => ONE[s.toLowerCase()] ?? s.replace(/ies$/, "y").replace(/(s|x|ch|sh)es$/, "$1").replace(/([^s])s$/, "$1");
/** Places, directions and colours are plain arrays for whoever calculates with them. */
const PLAIN = ["x,y", "x,y,z", "x,y,z,w", "r,g,b", "r,g,b,a"];

/** Structs of the same names in Rust, and `State::read`, which takes a row apart. */
export function rust({ shape: whole, fields, length, digest }: Layout, from: string): string {
  const structs = new Map<string, { name: string; text: string }>(), names = new Set<string>();
  /** The type of a shape, and how it is read. */
  function type(s: Shape, name: string, parent: string): { type: string; read: string } {
    if (s.kind === "number") return { type: "f32", read: "r.number()" };
    if (s.kind === "boolean") return { type: "bool", read: "r.flag()" };
    if (s.kind === "list") {
      const of = type(s.of, one(name), parent);
      return { type: `[${of.type}; ${s.count}]`, read: `std::array::from_fn(|_| ${of.read})` };
    }
    if (parent && PLAIN.includes(s.fields.map(f => f[0]).join()) && s.fields.every(f => f[1].kind === "number")) return { type: `[f32; ${s.fields.length}]`, read: "std::array::from_fn(|_| r.number())" };
    const key = JSON.stringify(s), known = structs.get(key);
    if (known) return { type: known.name, read: `${known.name}::take(r)` };
    let own = pascal(name);
    if (names.has(own)) own = parent + own;
    for (let i = 2; names.has(own); i++) own = pascal(name) + i;
    names.add(own);
    const parts = s.fields.map(([n, f]) => ({ name: snake(n), ...type(f, n, own) }));
    structs.set(key, { name: own, text: `#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct ${own} {
${parts.map(p => `    pub ${p.name}: ${p.type},`).join("\n")}
}
impl ${own} {
    fn take(r: &mut Row) -> Self {
        Self {
${parts.map(p => `            ${p.name}: ${p.read},`).join("\n")}
        }
    }
}` });
    return { type: own, read: `${own}::take(r)` };
  }
  type(whole, "state", "");
  const big = [...structs.values()].some(({ text }) => [...text.matchAll(/; (\d+)\]/g)].some(m => +m[1]! > 32));
  if (big) throw new Error("Rust's Default ends at lists of 32");
  return `//! The state of ${from} as its script writes it. Made by console/state of ThreeRT from the game's own state: change the
//! game and build again, not this file.
#![allow(dead_code, clippy::excessive_precision)]
#![cfg_attr(rustfmt, rustfmt_skip)]

/// Numbers in a row.
pub const LENGTH: usize = ${length};
/// The first number of a row: of the names and kinds of all others.
pub const DIGEST: f32 = ${digest}.0;
/// What each number is, for messages.
pub const NAMES: [&str; LENGTH] = [
    "digest",
${fields.map(f => `    "${f.path}",`).join("\n")}
];

struct Row<'a>(&'a [f32]);
impl Row<'_> {
    fn number(&mut self) -> f32 {
        let (first, rest) = self.0.split_first().unwrap();
        self.0 = rest;
        *first
    }
    fn flag(&mut self) -> bool {
        self.number() != 0.0
    }
}

${[...structs.values()].map(s => s.text).join("\n\n")}

impl State {
    /// Fails if the script was built for another state, or if a number is none.
    pub fn read(row: &[f32]) -> Result<Self, String> {
        if row.len() != LENGTH || row[0] != DIGEST {
            return Err(format!("the script and the program are not of one build: {} numbers of {:?}, not {LENGTH} of {DIGEST:?}", row.len(), row.first()));
        }
        if let Some(n) = row.iter().position(|v| !v.is_finite()) {
            return Err(format!("{} is {}", NAMES[n], row[n]));
        }
        Ok(Self::take(&mut Row(&row[1..])))
    }
}
`;
}

/** What a game knows from the start and never changes, as constants in Rust: numbers, text, objects and lists of them. */
export function constants(facts: Record<string, unknown>): string {
  const structs = new Map<string, string>();
  const say = (n: number) => { if (!Number.isFinite(n)) throw new Error(`a fact is ${n}`); const f = String(n); return /[.e]/.test(f) ? f : `${f}.0`; };
  function take(v: unknown, name: string, at: string): { type: string; value: string } {
    if (typeof v === "number") return { type: "f32", value: say(v) };
    if (typeof v === "boolean") return { type: "bool", value: String(v) };
    if (typeof v === "string") return { type: "&str", value: JSON.stringify(v).replace(/\\u([0-9a-f]{4})/g, "\\u{$1}") };
    if (Array.isArray(v)) {
      const all = v.map((o, i) => take(o, one(name), `${at}[${i}]`)), types = new Set(all.map(a => a.type));
      if (types.size !== 1) throw new Error(`${at} is a list of ${types.size ? [...types].join(" and ") : "nothing"}: one kind of thing, please`);
      return { type: `[${all[0]!.type}; ${v.length}]`, value: `[${all.map(a => a.value).join(", ")}]` };
    }
    if (v && typeof v === "object") {
      const parts = Object.entries(v).map(([n, f]) => ({ name: snake(n), ...take(f, n, `${at}.${n}`) })), own = pascal(name);
      const text = `#[derive(Clone, Copy, Debug)]\npub struct ${own} {\n${parts.map(p => `    pub ${p.name}: ${p.type.replaceAll("&str", "&'static str")},`).join("\n")}\n}`;
      if ((structs.get(own) ?? text) !== text) throw new Error(`${at} is not made like another ${own}`);
      structs.set(own, text);
      return { type: own, value: `${own} { ${parts.map(p => `${p.name}: ${p.value}`).join(", ")} }` };
    }
    throw new Error(`${at} is ${kindOf(v)}: a fact is numbers, text, objects and lists`);
  }
  const all = Object.entries(facts).map(([name, v]) => { const { type, value } = take(v, name, name); return `pub const ${name.replace(/(?<=[a-z0-9])[A-Z]/g, "_$&").toUpperCase()}: ${type} = ${value};`; });
  return `\n/// What the game knows from the start.\npub mod facts {\n${[...structs.values(), ...all].join("\n\n").replace(/^(?=.)/gm, "    ")}\n}\n`;
}

/** Where two rows of one layout differ most, for tests and replays. */
export function differ({ fields }: Layout, a: ArrayLike<number>, b: ArrayLike<number>): { path: string; by: number } {
  let path = "digest", by = Math.abs(a[0]! - b[0]!);
  fields.forEach((f, i) => { const d = Math.abs(a[i + 1]! - b[i + 1]!); if (!(d <= by)) { by = d; path = f.path; } });
  return { path, by };
}
