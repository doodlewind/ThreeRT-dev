// Reads of storage buffers at a hit. All programs share the bindings of the buffers, as words of 32 bits. A program has
// the number of each buffer that it reads, and finds a value by the rules that WGSL has for the memory of a type.
import * as THREE from "three/webgpu";
import { T, type Node } from "./tsl-compat.ts";

type Member = { name: string; type: string; atomic: boolean };
type Read = (index: Node, stride: number, offset: number, type: string) => Node;

export const isStorageElement = (n: Node): boolean => n.isArrayElementNode === true && n.node?.isStorageBufferNode === true;
/** A member of a struct in a buffer. The rest of the struct is not read for it. */
export const isStorageMember = (n: Node): boolean => n.isMemberNode === true && isStorageElement(n.structNode);

const roundUp = (n: number, multiple: number) => Math.ceil(n / multiple) * multiple;

/** The scalar or vectors of a type, the words that it takes, and what its place is a multiple of. */
function shape(type: string) {
  if (/^(float|int|uint)$/.test(type)) return { part: type, parts: 1, size: 1, align: 1 };
  const [, kind, digit] = /^([iu]?vec|mat)([234])$/.exec(type === "color" ? "vec3" : type) ?? [];
  if (!kind) return;
  const n = Number(digit), align = n === 3 ? 4 : n;
  return kind === "mat" ? { part: `vec${n}`, parts: n, size: n * align, align } : { part: kind + n, parts: 1, size: n, align };
}

/** What stands for an element of a buffer or for a member of it, or nothing where a hit cannot read it. */
export function storageValue(node: Node, type: string, read: Read): Node | undefined {
  const element = isStorageMember(node) ? node.structNode : node;
  const struct = element.node.structTypeNode;
  const value = (type: string, stride: number, offset: number): Node | undefined => {
    const s = shape(type);
    if (!s) return;
    const parts = Array.from({ length: s.parts }, (_, k) => read(element.indexNode, stride, offset + k * s.align, s.part));
    return s.parts > 1 ? T[type](...parts) : parts[0];
  };
  if (!struct) return value(type, roundUp(shape(type)?.size ?? 0, shape(type)?.align ?? 1), 0);

  const members: Member[] = struct.membersLayout, offsets: number[] = [];
  let end = 0, align = 1;
  for (const member of members) {
    const s = shape(member.type);
    if (!s) return;
    offsets.push(roundUp(end, s.align));
    end = offsets.at(-1)! + s.size;
    align = Math.max(align, s.align);
  }
  const at = (k: number) => members[k] && !members[k].atomic ? value(members[k].type, roundUp(end, align), offsets[k]!) : undefined;
  if (node !== element) return at(members.findIndex(m => m.name === node.property));
  const values = members.map((_, k) => at(k));
  if (values.includes(undefined)) return;
  return T.nodeObject(new (THREE as Node).StructNode(struct, Object.fromEntries(members.map((m, k) => [m.name, values[k]]))));
}

/** A scalar or vector in the element of a buffer with this index. `stride` and `offset` are in words. */
export class StorageRead extends THREE.Node {
  readonly indexNode: Node;
  private readonly binding: () => number;
  private readonly stride: number;
  private readonly start: number;
  private readonly element: string;
  constructor(index: Node, binding: () => number, stride: number, offset: number, type: string) {
    super(type);
    this.indexNode = index;
    this.binding = binding;
    this.stride = stride;
    this.start = offset;
    this.element = type;
  }
  /** (A variable gets a value with more than one use. As with a texture, no use of it shall read the buffer again.) */
  override analyze(builder: THREE.NodeBuilder) {
    super.analyze(builder);
    (builder as Node).increaseUsage(this);
  }
  override generate(builder: THREE.NodeBuilder) {
    // Setup and analysis also visit inputs an optimized graph never
    // emits. Allocate only when generating an actual read.
    const binding = this.binding();
    const index = this.indexNode.build(builder, "uint");
    const size = Number(this.element.at(-1)) || 1;
    const words = `rtStorage(m,${binding}u,${index},${this.stride}u,${this.start}u,${size}u).${"xyzw".slice(0, size)}`;
    const type = this.element.startsWith("u") ? "u32" : this.element.startsWith("i") ? "i32" : "f32";
    if (type === "u32") return words;
    return `bitcast<${size === 1 ? type : "vec" + size + "<" + type + ">"}>(${words})`;
  }
}
