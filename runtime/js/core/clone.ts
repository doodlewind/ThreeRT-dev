// Values on their way to another place (HTML, "safe passing of structured data"): `structuredClone`, messages and a page's
// history all go through here, so the same values pass everywhere. A value is copied as it is walked (`copy`). Where that
// cannot be, since it leaves the page or something is handed over with it, it is told as a list first (`serialize`).
import { DOMExceptionImpl as DOMException, Event, EventTarget } from "./events.ts";
import { atob, btoa, URL } from "./web.ts";

const refuse = (why: string) => new DOMException(why, "DataCloneError");

/** Objects of a class, but for those that hold any others: what one is made from again, and how. */
interface Kind { name: string; take(v: any): unknown; make(kept: any): unknown }
const kinds = new Map<unknown, Kind | null>(), named = new Map<string, Kind>();
export function cloneable<T, K>(name: string, of: { prototype: T }, take: (v: T) => K, make: (kept: K) => T) {
  const kind = { name, take, make };
  kinds.set(of.prototype, kind);
  named.set(name, kind);
}
for (const { prototype } of [EventTarget, Event, URL, Promise, WeakMap, WeakSet]) kinds.set(prototype, null);

const g = globalThis as any;
for (const of of [Object.getPrototypeOf(Uint8Array), DataView]) {
  cloneable("view", of, (v: any) => [v[Symbol.toStringTag], v.buffer, v.byteOffset, v.length ?? v.byteLength], ([type, buffer, offset, length]) => new g[type](buffer, offset, length));
}
for (const of of [Boolean, Number, String, BigInt]) cloneable<object, unknown>("boxed", of, v => v.valueOf(), Object);
cloneable("date", Date, v => v.getTime(), time => new Date(time));
cloneable("regexp", RegExp, v => [v.source, v.flags], ([source, flags]) => new RegExp(source, flags));
cloneable("DOMException", DOMException, v => [v.message, v.name], ([message, name]) => new DOMException(message, name));
const errors = [EvalError, RangeError, ReferenceError, SyntaxError, TypeError, URIError].map(of => of.name);
cloneable("error", Error, ({ name, message, stack }) => [errors.includes(name) ? name : "Error", message, stack] as const, ([type, message, stack]) =>
  Object.defineProperty(new g[type](message), "stack", { value: stack, writable: true, configurable: true }));

/** Of an object that is no array: undefined for one that is only its properties. */
function kindOf(v: object): Kind | undefined {
  for (let at = Object.getPrototypeOf(v); at && at !== Object.prototype; at = Object.getPrototypeOf(at)) {
    const kind = kinds.get(at);
    if (kind) return kind;
    if (kind === null) throw refuse(`#<${v.constructor?.name}> could not be cloned.`);
  }
}
/** Whether it is more than a word. */
const isObject = (v: unknown): v is object => {
  if (typeof v === "function" || typeof v === "symbol") throw refuse(`${String(v)} could not be cloned.`);
  return typeof v === "object" && v !== null;
};
const attached = (v: ArrayBuffer) => {
  if ((v as any).detached) throw refuse("An ArrayBuffer is detached and could not be cloned.");
  return v;
};
const put = (to: any, key: string, value: unknown) => {
  if (key === "__proto__") Object.defineProperty(to, key, { value, writable: true, enumerable: true, configurable: true });
  else to[key] = value;
};

// (Of an array only the items go. A browser also keeps properties it was given by name, but to look for them takes several
// times as long as to copy the items, and nobody gives it any.)
export function copy(value: any): any {
  const seen = new Map<object, object>();
  const keep = <T extends object>(v: object, to: T) => { seen.set(v, to); return to; };
  const walk = (v: any): any => {
    if (!isObject(v)) return v;
    const known = seen.get(v);
    if (known) return known;
    if (Array.isArray(v)) {
      const { length } = v, to = keep(v, [] as unknown[]);
      for (let i = 0; i < length; i++) {
        const x = v[i];
        if (x !== undefined || i in v) to[i] = walk(x);
      }
      to.length = length;
      return to;
    }
    if (v instanceof Map) { const to = keep(v, new Map()); for (const [key, x] of [...v]) to.set(walk(key), walk(x)); return to; }
    if (v instanceof Set) { const to = keep(v, new Set()); for (const x of [...v]) to.add(walk(x)); return to; }
    if (v instanceof ArrayBuffer) return keep(v, attached(v).slice(0));
    const kind = kindOf(v);
    if (kind) return keep(v, kind.make(walk(kind.take(v))) as object);
    const to = keep(v, {});
    for (const key of Object.keys(v)) put(to, key, walk((v as any)[key]));
    return to;
  };
  return walk(value);
}

/** A value where it is used: itself, or the place in the list of one that takes more to say. (None: a hole in an array.) */
type Said = string | number | boolean | null | [at?: number];
type Row = [kind: string, ...parts: any[]];
export interface Parts {
  value: Said;
  list: Row[];
  /** The bytes of the value, its own from now on. (With `lent`, those that were not handed over are still the sender's.) */
  buffers: ArrayBuffer[];
  /** What was handed over besides buffers, in the order it was named: what `HELD` had. */
  held: unknown[];
}
/** Where an object that can be handed over has what it stands for. Null: it was handed over. */
export const HELD: unique symbol = Symbol("held");

/** `lent`: whoever gets the parts copies the bytes before the sender goes on. */
export function serialize(value: unknown, transfer: readonly unknown[] = [], lent = false): Parts {
  const list: Row[] = [], buffers: ArrayBuffer[] = [], held: unknown[] = [], places = new Map<unknown, [number]>();
  const add = (row: Row): [number] => [list.push(row) - 1];
  transfer.forEach((v: any, i) => {
    if (places.has(v)) throw refuse(`Value at index ${i} is a duplicate of an earlier one.`);
    if (v instanceof ArrayBuffer) places.set(v, add(["buffer", buffers.push(attached(v)) - 1]));
    else if (v?.[HELD]) places.set(v, add(["held", held.push(v) - 1]));
    else throw refuse(v?.[HELD] === null ? `Value at index ${i} was transferred before.` : `Value at index ${i} does not have a transferable type.`);
  });
  const moved = buffers.length;

  const say = (v: any): Said => {
    if (!isObject(v)) {
      if (typeof v === "number" && (!Number.isFinite(v) || Object.is(v, -0))) return add(["number", Object.is(v, -0) ? "-0" : String(v)]);
      return v === undefined ? add(["undefined"]) : typeof v === "bigint" ? add(["bigint", String(v)]) : v as Said;
    }
    let place = places.get(v);
    if (!place) {
      // (Its place is known before what is in it is told, so that this can point back there.)
      const row: Row = [""];
      places.set(v, place = add(row));
      row.push(...tell(v, row));
    }
    return place;
  };
  const tell = (v: object, row: Row): unknown[] => {
    if (Array.isArray(v)) { row[0] = "array"; return [Array.from(v, (x, i) => x !== undefined || i in v ? say(x) : [])]; }
    if (v instanceof Map) { row[0] = "map"; return [[...v].map(([key, x]) => [say(key), say(x)])]; }
    if (v instanceof Set) { row[0] = "set"; return [[...v].map(say)]; }
    if (v instanceof ArrayBuffer) { row[0] = "buffer"; return [buffers.push(lent ? attached(v) : attached(v).slice(0)) - 1]; }
    const kind = kindOf(v);
    row[0] = kind ? "kind" : "object";
    return kind ? [kind.name, say(kind.take(v))] : [Object.keys(v).map(key => [key, say((v as any)[key])])];
  };

  const said = say(value);
  // Nothing is taken from the sender before all of it could be told. (Older engines cannot take a buffer: it keeps its own.)
  for (let i = 0; i < moved; i++) buffers[i] = (buffers[i] as any).transfer?.() ?? buffers[i].slice(0);
  held.forEach((v: any, i) => { held[i] = v[HELD]; v[HELD] = null; });
  return { value: said, list, buffers, held };
}

/** `objects` stand for what was handed over (`Parts.held`) from now on. */
export function deserialize({ value, list, buffers }: Parts, objects: unknown[] = []): any {
  const made: unknown[] = Array(list.length);
  const get = (said: Said): any => {
    if (said === null || typeof said !== "object") return said;
    const at = said[0]!;
    return at in made ? made[at] : make(at, list[at]);
  };
  const make = (at: number, [kind, a, b]: Row): unknown => {
    const keep = <T>(v: T) => { made[at] = v; return v; };
    switch (kind) {
      case "number": return keep(Number(a));
      case "bigint": return keep(BigInt(a));
      case "object": { const v = keep({}); for (const [key, x] of a) put(v, key, get(x)); return v; }
      case "array": { const v = keep([] as unknown[]); (a as Said[]).forEach((x, i) => { if (!Array.isArray(x) || x.length) v[i] = get(x); }); v.length = a.length; return v; }
      case "map": { const v = keep(new Map()); for (const [key, x] of a) v.set(get(key), get(x)); return v; }
      case "set": { const v = keep(new Set()); for (const x of a) v.add(get(x)); return v; }
      case "buffer": return keep(buffers[a]);
      case "held": return keep(objects[a]);
      case "kind": return keep(named.get(a)!.make(get(b)));
      default: return keep(undefined);
    }
  };
  return get(value);
}

/** A value as text, for another page. */
export function pack(value: unknown): string {
  const { list, buffers, value: said } = serialize(value);
  return JSON.stringify({ value: said, list, buffers: buffers.map(buffer => {
    let bytes = "";
    for (const byte of new Uint8Array(buffer)) bytes += String.fromCharCode(byte);
    return btoa(bytes);
  }) });
}

export function unpack(text: string): unknown {
  const { buffers, ...rest } = JSON.parse(text);
  return deserialize({ ...rest, buffers: buffers.map((bytes: string) => Uint8Array.from(atob(bytes), c => c.charCodeAt(0)).buffer) });
}
