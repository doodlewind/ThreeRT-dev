// The parameters of a pass are declared once, here in script. The text of the shader's struct and the place of every
// field follow from that, and code reads and writes them by name:
//
//   const Fog = struct("Fog", { color: vec3f, density: f32 });
//   const fog = Fog.create();          // memory with the layout of a uniform buffer
//   fog.density = 0.1;                 // numbers are assigned,
//   scene.fog.color.toArray(fog.color) // vectors and matrices are arrays over that memory
//   device.queue.writeBuffer(buffer, 0, Fog.bytes(fog));

type Words = Float32Array<ArrayBuffer> | Uint32Array<ArrayBuffer>;

/** A type of the shading language. Sizes are in bytes. */
export interface Type<V = unknown> {
  readonly name: string;
  readonly size: number;
  readonly align: number;
  /** Its value in script, at this byte of the memory. */
  view(memory: ArrayBuffer, offset: number): V;
}
/** The value is the number itself, so a struct has a property for it in place of a view. */
export interface Scalar extends Type<Words> { readonly scalar: true }

type Fields = Readonly<Record<string, Type>>;
type Names<F, S> = { [K in keyof F]: F[K] extends Scalar ? S extends true ? K : never : S extends true ? never : K }[keyof F];
/** Numbers can be assigned. The others are changed in place. */
export type Block<F extends Fields = Fields> =
  { [K in Names<F, true>]: number } & { readonly [K in Names<F, false>]: F[K] extends Type<infer V> ? V : never };
export type View<S> = S extends Struct<infer F> ? Block<F> : never;

const floats = (words: number) => (memory: ArrayBuffer, offset: number) => new Float32Array(memory, offset, words);
const integers = (words: number) => (memory: ArrayBuffer, offset: number) => new Uint32Array(memory, offset, words);

export const f32: Scalar = { name: "f32", size: 4, align: 4, view: floats(1), scalar: true };
/** Also for what is on or off, as 1 or 0. */
export const u32: Scalar = { name: "u32", size: 4, align: 4, view: integers(1), scalar: true };
export const vec2f = { name: "vec2f", size: 8, align: 8, view: floats(2) };
export const vec3f = { name: "vec3f", size: 12, align: 16, view: floats(3) };
export const vec4f = { name: "vec4f", size: 16, align: 16, view: floats(4) };
export const vec2u = { name: "vec2u", size: 8, align: 8, view: integers(2) };
export const vec4u = { name: "vec4u", size: 16, align: 16, view: integers(4) };
/** Three columns, each with an unused fourth word. */
export const mat3x3f = { name: "mat3x3f", size: 48, align: 16, view: floats(12) };
export const mat4x4f = { name: "mat4x4f", size: 64, align: 16, view: floats(16), columns: 4 };

const roundUp = (n: number, multiple: number) => Math.ceil(n / multiple) * multiple;

/** Vectors lie in one array after each other. Structs are an array of blocks. */
export function array<F extends Fields>(element: Struct<F>, count: number): Type<readonly Block<F>[]>;
export function array(element: typeof vec4f, count: number): Type<Float32Array<ArrayBuffer>>;
export function array(element: typeof vec4u, count: number): Type<Uint32Array<ArrayBuffer>>;
export function array(element: Type, count: number): Type {
  const { size: stride, align } = element;
  // A uniform buffer has room for a multiple of 16 bytes between two elements, which no smaller type fills.
  if (stride % 16) throw new Error(`An array of ${element.name} has gaps in a uniform buffer`);
  return {
    name: `array<${element.name}, ${count}>`, size: stride * count, align,
    view: element instanceof Struct
      ? (memory, offset) => Array.from({ length: count }, (_, i) => element.view(memory, offset + i * stride))
      : (memory, offset) => new (element === vec4u ? Uint32Array : Float32Array)(memory, offset, stride / 4 * count),
    ...(element instanceof Struct && { element }),
  };
}

const MEMORY = Symbol("memory"), START = Symbol("start"), FLOATS = Symbol("floats"), INTEGERS = Symbol("integers");
interface Place { [MEMORY]: ArrayBuffer; [START]: number; [FLOATS]: Float32Array; [INTEGERS]: Uint32Array }

export class Struct<F extends Fields = Fields> implements Type<Block<F>> {
  readonly name: string;
  readonly size: number;
  readonly align: number;
  /** The declaration, after those of the structs that it has inside. */
  readonly wgsl: string;
  readonly fields: F;
  /** Where each field starts, counted in numbers of four bytes. For tables whose rows are written as one array. */
  readonly words: { readonly [K in keyof F]: number };
  private readonly offsets = new Map<PropertyKey, number>();
  private readonly prototype: object;
  private readonly views: [string, Type, number][] = [];

  constructor(name: string, fields: F) {
    this.name = name;
    this.fields = fields;
    this.prototype = {};
    const inner = new Set<string>();
    let end = 0, align = 4;
    for (const [key, type] of Object.entries<Type & { element?: Struct }>(fields)) {
      const offset = roundUp(end, type.align);
      this.offsets.set(key, offset);
      const struct = type instanceof Struct ? type : type.element;
      if (struct) inner.add(struct.wgsl);
      if (type === f32 || type === u32) {
        const words = type === f32 ? FLOATS : INTEGERS, word = offset / 4;
        Object.defineProperty(this.prototype, key, {
          enumerable: true,
          get(this: Place) { return this[words][this[START] + word]; },
          set(this: Place, value: number) { this[words][this[START] + word] = value; },
        });
      } else this.views.push([key, type, offset]);
      end = offset + type.size;
      align = Math.max(align, type.align);
    }
    this.align = align;
    this.size = roundUp(end, align);
    this.words = Object.fromEntries(Array.from(this.offsets, ([key, offset]) => [key, offset / 4])) as { [K in keyof F]: number };
    this.wgsl = `${[...inner].join("")}struct ${name} {\n${Object.entries(fields).map(([key, type]) => `  ${key}: ${type.name},\n`).join("")}}\n`;
  }

  /** Where a field starts, in bytes. */
  offset(field: keyof F) {
    return this.offsets.get(field)!;
  }

  create() {
    return this.view(new ArrayBuffer(roundUp(this.size, 16)));
  }

  view(memory: ArrayBuffer, offset = 0): Block<F> {
    const block = Object.create(this.prototype) as Place;
    block[MEMORY] = memory;
    block[START] = offset / 4;
    block[FLOATS] = new Float32Array(memory);
    block[INTEGERS] = new Uint32Array(memory);
    // Not writable, or an assignment would leave the memory as it was.
    for (const [key, type, at] of this.views) Object.defineProperty(block, key, { enumerable: true, value: type.view(memory, offset + at) });
    return block as unknown as Block<F>;
  }

  /** A function that reads a block from a table of `vec4u`, whose rows can also hold blocks of other structs. */
  reader(name: string, table: string, rowSize: number) {
    const words = Object.entries(this.fields).map(([key, type]) => {
      const word = this.offset(key) / 4, at = word % 4;
      const value = `row${word >> 2}.${"xyzw".slice(at, at + type.size / 4)}`;
      return type.name.includes("u") ? value : `bitcast<${type.name}>(${value})`;
    });
    const vectors = Array.from({ length: Math.ceil(this.size / 16) }, (_, i) => `  let row${i} = ${table}[${rowSize / 16}u * row + ${i}u];\n`);
    return `fn ${name}(row: u32) -> ${this.name} {\n${vectors.join("")}  return ${this.name}(${words.join(", ")});\n}\n`;
  }

  /** A function that reads a block of a uniform buffer from its place there, field by field. A copy of the whole struct has wrong
   * numbers behind each `vec3f` on an Adreno 740 (driver 676.53): a distant light had the kind and the size of a lamp. */
  loader(name: string, place: string, parameters = "") {
    return `fn ${name}(${parameters}) -> ${this.name} { return ${this.name}(${Object.keys(this.fields).map(key => `${place}.${key}`).join(", ")}); }\n`;
  }

  /** The memory of a block, up to `size`. */
  bytes(block: Block<F>, size = this.size) {
    const { [MEMORY]: memory, [START]: start } = block as unknown as Place;
    return new Uint8Array(memory, start * 4, size);
  }

  copy(block: Block<F>) {
    const copy = this.create();
    this.set(copy, block);
    return copy;
  }

  /** Gives a block the values of another one, and tells whether that changed any. */
  set(block: Block<F>, from: Block<F>) {
    const { [INTEGERS]: to, [START]: at } = block as unknown as Place;
    const { [INTEGERS]: words, [START]: start } = from as unknown as Place;
    let changed = false;
    for (let i = 0; i < this.size / 4; i++) {
      if (to[at + i] === words[start + i]) continue;
      to[at + i] = words[start + i];
      changed = true;
    }
    return changed;
  }
}

/** Declares a struct of the shading language. */
export const struct = <const F extends Fields>(name: string, fields: F) => new Struct(name, fields);

/** The text that shaders have for each field of a row. A matrix has that of its columns. */
export type Texts<F extends Fields> = { readonly [K in keyof F]: F[K] extends { columns: number } ? readonly string[] : string };

/** The rows of a storage buffer, as vectors. Shaders load and select whole rows of a table, and one table has rows of several
 * structs. So their text has only the vectors, each with a name, and what a row has in them is written by its fields:
 *
 *   const row = HitVectors.fields("row");      // the variable that has the row
 *   `if (${row.roughness} > 0.5) { … }`        // row.geometry.z
 *
 * An array of the struct is one here too, and keeps its name. */
export class Vectors<F extends Fields = Fields> {
  readonly wgsl: string;
  /** What the shaders have in place of the struct's fields. */
  readonly members: readonly string[];
  private readonly row: Struct<F>;
  /** What each vector is called after the name of a variable. */
  private readonly places: string[] = [];

  constructor(name: string, row: Struct<F>, vectors: readonly string[]) {
    this.row = row;
    const arrays = new Map(Object.entries(row.fields).filter(([, type]) => type.name.startsWith("array")).map(([key, type]) => [key, type.size / 16]));
    this.members = vectors;
    for (const member of vectors) {
      const count = arrays.get(member);
      if (count && row.offset(member) !== 16 * this.places.length) throw new Error(`${member} is elsewhere in ${row.name}`);
      this.places.push(...count ? Array.from({ length: count }, (_, i) => `${member}[${i}]`) : [member]);
    }
    if (16 * this.places.length !== row.size) throw new Error(`${row.name} has ${row.size / 16} vectors, and ${this.places.length} have a name`);
    this.wgsl = `struct ${name} { ${vectors.map(member => `${member}: ${arrays.has(member) ? `array<vec4f,${arrays.get(member)}>` : "vec4f"}`).join(", ")} }`;
  }

  /** What the row in a variable has. `block` is another struct that this row can have. */
  fields(variable: string): Texts<F>;
  fields<G extends Fields>(variable: string, block: Struct<G>): Texts<G>;
  fields(variable: string, block: Struct = this.row): Texts<Fields> {
    return Object.fromEntries(Object.entries(block.fields).map(([key, type]) => {
      const word = block.offset(key) / 4, vector = word >> 2;
      if (type.name.startsWith("array")) return [key, `${variable}.${key}`];
      const texts = this.places.slice(vector, vector + Math.ceil(type.size / 16)).map(place => `${variable}.${place}`);
      return [key, type === mat4x4f ? texts : texts[0] + components(word, type)];
    })) as Texts<Fields>;
  }

  /** Fields that stand in one vector, for shaders that use them together. */
  part<K extends keyof F & string>(...fields: K[]) {
    const words = fields.map(field => this.row.offset(field) / 4), place = this.places[words[0]! >> 2]!;
    if (words.some(word => word >> 2 !== words[0]! >> 2)) throw new Error(`${fields.join(", ")} are not in one vector`);
    const inside = fields.map((field, i) => components(words[i]!, this.row.fields[field]!)), all = "." + inside.map(part => part.slice(1)).join("");
    return {
      /** All of them, of the row in a variable. */
      of: (variable: string) => `${variable}.${place}${all === ".xyzw" ? "" : all}`,
      /** Each of them, where a variable has that vector alone. */
      fields: (vector: string) => Object.fromEntries(fields.map((field, i) => [field, vector + inside[i]])) as { readonly [P in K]: string },
    };
  }
}
const components = (word: number, type: Type) => type.size < 16 ? "." + "xyzw".slice(word % 4, word % 4 + type.size / 4) : "";
