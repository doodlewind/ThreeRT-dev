// Pack the values Three updates per object or frame into parameter rows.
import * as THREE from "three/webgpu";
import type { NodeMaterialFrame } from "./types.ts";
import type { HitBuilder } from "./tsl-builder.ts";
import type { Node, Uniform } from "./tsl-compat.ts";

export interface Param {
  uniform: Uniform;
  slot: number;
  at: number;
  width: number;
  columns?: number;
  /** How many integers it is, each kept as two halves. */
  integers?: number;
  /** A dynamically indexed uniformArray occupies consecutive aligned rows. */
  array?: { source: Node; length: number };
}

/** Two objects no scene has, placed differently: what a node makes of each tells whether its value is an object's. */
const PROBES: [THREE.Object3D, THREE.Object3D] = [new THREE.Object3D(), new THREE.Object3D()];

PROBES[1].position.set(1, 2, 3);

PROBES[1].rotation.set(0.4, 0.5, 0.6);

PROBES[1].scale.set(2, 3, 4);

PROBES[1].updateMatrixWorld(true);

const perObject = new WeakMap<object, boolean>();

/**
 * Whether a node three.js updates has a value of each object. three.js updates such a node as it draws each object
 * (`updateType` "object"), and so it does some whose value is not the object's (a texture's matrix). Told by what the
 * node does with two objects: a reference that follows the object (`userData`, `reference` without an object of its
 * own) follows each, and a uniform whose update is given the object (`onObjectUpdate`) has another value for each.
 * One that asks of an object what these two have not is taken to be an object's.
 */
export function ofEachObject(n: Node, builder: HitBuilder): boolean {
  let v = perObject.get(n);
  if (v === undefined) {
    v = false;
    if (n.updateType === "object") {
      const frame = (object: THREE.Object3D) => ({
        object,
        material: builder.material ?? null,
        camera: builder.camera ?? null,
        scene: builder.scene ?? null,
        renderer: builder.renderer ?? null,
        time: 0,
      });
      const now = () => {
        const x = n.value;
        return x !== null && typeof x === "object"
          ? typeof x.toArray === "function"
            ? x.toArray().join(",")
            : JSON.stringify(x)
          : String(x);
      };
      try {
        if (n.updateReference(frame(PROBES[0])) !== n.updateReference(frame(PROBES[1]))) v = true;
        else if (n.isUniformNode === true && typeof n.update === "function") {
          n.update(frame(PROBES[0]));
          const first = now();
          n.update(frame(PROBES[1]));
          v = now() !== first;
        }
      } catch {
        v = true;
      }
    }
    perObject.set(n, v);
  }
  return v;
}

/** Whether a node has one value for all objects of a draw: it is updated once, or refers to a thing of its own. */
function ofOneThing(n: Node, builder: HitBuilder) {
  return n.updateType !== "object" || (n.update === THREE.ReferenceNode.prototype.update && !ofEachObject(n, builder));
}

/**
 * The parameter floats of a function as its uniforms are now (`hit`: its builder's parameters and textures), for
 * the object in `frame.object` where the function is an object's (a particle function). `out`: those of an earlier call,
 * to be written again. `next`: only the object is another one than in that call.
 */
export function paramsOf(builder: HitBuilder): (frame: NodeMaterialFrame, out?: number[], next?: boolean) => number[] {
  const hit = builder.hit;
  // (A particle function's parameters are its object's: every node is updated, for the frame's object.)
  const updates = [...hit.updates]
    .filter(n => typeof n.update === "function" && !n.isUniformGroup &&
      (builder.kind === "particle" || builder.hybrid || !ofEachObject(n, builder)))
    .map(n => ({ n, fixed: builder.kind === "particle" && ofOneThing(n, builder) }));
  return (frame, out = new Array<number>(Math.max(32, hit.slots.length * 4)).fill(0), next = false) => {
    if (!next) for (const [k, compiled] of hit.textures.entries()) {
      const t = builder.fields[k]?.value ?? compiled;
      if (t.matrixAutoUpdate === true) t.updateMatrix();
    }
    // What three.js updates itself (the camera's position, a reference to the material or the object) is updated
    // the way its renderer would: the node told what it follows, then updated. (A value of each object has no
    // object to follow in a material's parameters: such a value is not among them, `HitBuilder.param`.)
    for (const { n, fixed } of updates) {
      if (next && fixed) continue;
      n.updateReference(frame);
      n.update(frame);
    }
    for (const p of hit.params) {
      if (p.array) {
        const values = p.array.source.array;
        if (values.length !== p.array.length) throw new Error("uniformArray size changed, set material.needsUpdate");
        for (let j = 0; j < values.length; j++) {
          const at = (p.slot + j) * 4,
            value = values[j];
          if (p.array.source.elementType === "int" || p.array.source.elementType === "uint") {
            out[at] = value & 0xffff;
            out[at + 1] = value >>> 16;
          } else if (p.width === 1) out[at] = value;
          else value.toArray(out, at);
        }
        continue;
      }
      const n = p.uniform.node;
      const v = n.value;
      if (p.integers) {
        // The lower halves come first, then the upper ones: in the same row, or for more than two in the next.
        const n = p.integers, all: number[] = n > 1 ? v.toArray() : [Number(v)];
        for (let c = 0; c < n; c++) {
          const at = p.slot * 4 + p.at + c;
          out[at] = all[c]! & 0xffff;
          out[at + (p.columns ? 4 : n)] = all[c]! >>> 16;
        }
        continue;
      }
      if (p.width === 1 && typeof v === "number") {
        out[p.slot * 4 + p.at] = v;
        continue;
      }
      if (p.width === 2 && v?.isVector2) {
        out[p.slot * 4 + p.at] = v.x;
        out[p.slot * 4 + p.at + 1] = v.y;
        continue;
      }
      const a: number[] =
        typeof v === "number"
          ? [v]
          : typeof v === "boolean"
            ? [v ? 1 : 0]
            : v === null || v === undefined
              ? []
              : v.isColor
                ? [v.r, v.g, v.b]
                : (v.elements ?? v.toArray());
      if (p.columns) {
        for (let c = 0; c < p.columns; c++)
          for (let r = 0; r < p.columns; r++) out[(p.slot + c) * 4 + r] = a[c * p.columns + r] ?? 0;
      } else {
        for (let c = 0; c < p.width; c++) out[p.slot * 4 + p.at + c] = a[c] ?? 0;
      }
    }
    return out;
  };
}
