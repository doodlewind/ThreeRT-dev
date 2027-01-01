// What may be one draw with others, and what of a material may differ between them.
import * as T from "three/webgpu";

/** Why a mesh has a draw of its own. */
export type Reason = "material" | "nodes" | "transparent" | "callbacks" | "morph" | "instanced" | "several materials" | "geometry" | "off" | "detached" | "moved by a shear";

type Lit = T.MeshPhysicalMaterial & Record<string, unknown>;

/** The node material that three.js itself would draw each of these with. */
const classes: Record<string, new () => T.NodeMaterial> = {
  MeshStandardMaterial: T.MeshStandardNodeMaterial, MeshPhysicalMaterial: T.MeshPhysicalNodeMaterial, MeshBasicMaterial: T.MeshBasicNodeMaterial,
  MeshLambertMaterial: T.MeshLambertNodeMaterial, MeshPhongMaterial: T.MeshPhongNodeMaterial,
};
/** What each object can have a value of its own for. Everything else has to be the same. */
const own = new Set(["color", "roughness", "metalness", "emissive", "emissiveIntensity"]);
const names = new Set(["uuid", "name", "id", "version", "userData", "_listeners", "type", "isMaterial"]);
/** What an application is likely to change without `needsUpdate`, and is looked at in every frame. */
const watched = ["visible", "opacity", "transparent", "side", "alphaTest", "envMapIntensity", "map", "normalMap", "roughnessMap", "metalnessMap", "emissiveMap", "envMap", "depthWrite", "depthTest", "wireframe"] as const;

/** Numbers of a material that a row has: its color, roughness, metalness and what it emits. */
export const VALUES = 8;

const plain = T.Material.prototype;

function reasonOf(m: Lit): Reason | undefined {
  if ((m as unknown as T.NodeMaterial).isNodeMaterial) return "nodes";
  if (m.transparent || m.transmission > 0 || m.alphaHash) return "transparent";
  if (m.onBeforeCompile !== plain.onBeforeCompile || m.onBeforeRender !== plain.onBeforeRender) return "nodes";
  if (!classes[m.type]) return "material";
  if (m.displacementMap || m.clippingPlanes?.length || m.stencilWrite || m.wireframe || m.blending !== T.NormalBlending) return "material";
}

const words = (v: unknown): unknown => {
  const o = v as { isTexture?: boolean; isColor?: boolean; uuid?: string; toArray?(): unknown; getHexString?(): string } | null;
  if (typeof v !== "object" || !o) return typeof v === "function" ? undefined : v;
  return o.isTexture ? o.uuid : o.toArray ? o.toArray() : undefined;
};

/** A material of the application, and what was last seen of it. */
export class Look {
  readonly material: Lit;
  /** Materials with the same words can be one. Undefined: this one cannot. */
  key?: string;
  reason?: Reason;
  readonly values = new Float64Array(VALUES);
  /** The frame in which a value last changed, and in which anything was last compared. */
  changed = -1;
  seen = -1;
  private version = -1;
  private readonly state: unknown[] = [];
  constructor(material: T.Material) { this.material = material as Lit; }

  /** Looks what became of it. True if it may have to go with others now. */
  look(frame: number): boolean {
    if (this.seen === frame) return false;
    this.seen = frame;
    const m = this.material, { values: v, state } = this;
    let other = m.version !== this.version;
    for (let i = 0; i < watched.length; i++) {
      const now = m[watched[i]];
      if (state[i] !== now) { state[i] = now; other = true; }
    }
    if (other) { this.version = m.version; this.describe(); }
    const c = m.color, e = m.emissive, k = e ? m.emissiveIntensity ?? 1 : 0, rough = m.roughness ?? 1, metal = m.metalness ?? 0;
    if (v[0] !== c.r || v[1] !== c.g || v[2] !== c.b || v[3] !== rough || v[4] !== metal ||
      (e && (v[5] !== e.r * k || v[6] !== e.g * k || v[7] !== e.b * k))) {
      v[0] = c.r; v[1] = c.g; v[2] = c.b; v[3] = rough; v[4] = metal;
      if (e) { v[5] = e.r * k; v[6] = e.g * k; v[7] = e.b * k; }
      this.changed = frame;
    }
    return other;
  }

  private describe() {
    const m = this.material;
    this.reason = reasonOf(m);
    this.key = this.reason ? undefined : m.type + JSON.stringify(Object.keys(m).filter((k) => !own.has(k) && !names.has(k)).map((k) => [k, words(m[k])]));
  }

  /** The material that draws all that have these words. Color, roughness, metalness and light of each come as nodes. */
  shared(): T.NodeMaterial {
    const from = this.material, to = new classes[from.type]() as T.NodeMaterial & Record<string, unknown>;
    for (const key of Object.keys(from)) if (!names.has(key) && key !== "defines") to[key] = from[key];
    to.name = "Batch";
    const lit = to as unknown as Lit;
    // Of these the nodes multiply what the maps say.
    for (const [key, value] of [["color", new T.Color(1, 1, 1)], ["emissive", new T.Color(1, 1, 1)], ["emissiveIntensity", 1], ["roughness", 1], ["metalness", 1]] as const)
      if (from[key] !== undefined) (lit as Record<string, unknown>)[key] = value;
    return to;
  }
}

const object = T.Object3D.prototype as T.Object3D & { onBeforeShadow: unknown; onAfterShadow: unknown };

/** Why this mesh is drawn as three.js does, whatever its material. */
export function single(mesh: T.Mesh, skinned: boolean): Reason | undefined {
  const o = mesh as T.Mesh & { isInstancedMesh?: boolean; isBatchedMesh?: boolean; isSkinnedMesh?: boolean; count?: number; occlusionTest?: boolean; bindMode?: string; onBeforeShadow: unknown; onAfterShadow: unknown };
  if (mesh.userData.threeRTBatch === false) return "off";
  if (o.isInstancedMesh || o.isBatchedMesh || (o.count ?? 1) !== 1) return "instanced";
  if (Array.isArray(mesh.material)) return "several materials";
  if (o.onBeforeRender !== object.onBeforeRender || o.onAfterRender !== object.onAfterRender || o.onBeforeShadow !== object.onBeforeShadow || o.onAfterShadow !== object.onAfterShadow ||
    o.occlusionTest || o.customDepthMaterial || o.customDistanceMaterial) return "callbacks";
  const g = mesh.geometry as T.BufferGeometry & { isInstancedBufferGeometry?: boolean; indirect?: unknown };
  if (mesh.morphTargetInfluences?.length || Object.keys(g.morphAttributes).length) return "morph";
  if (g.isInstancedBufferGeometry || g.indirect || !g.attributes.position || !g.attributes.normal || g.attributes.tangent) return "geometry";
  if (o.isSkinnedMesh && (!skinned || o.bindMode !== T.AttachedBindMode)) return "detached";
}
