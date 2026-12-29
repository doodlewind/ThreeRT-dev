import * as THREE from "three/webgpu";
import { Discard, Fn, context, frontFacing, mrt, negateOnBackSide, normalWorldGeometry, output, positionWorld, uniform, vec3, vec4 } from "three/tsl";
import { cameFromInWorld } from "../../../came-from.ts";
import { isBatched } from "../../scene/batched.ts";
import { cutout as hasCutout, type Surface } from "../../scene/sections.ts";
import { sourceGraph } from "../../shared/source.ts";
import {
  packNormal,
  createReceiver,
  hasCoat,
  ownGloss,
  packReceiver,
  receiverRoughness,
  reflectionSurface,
  sharpGloss,
  materialAlbedo,
  syncReceiver,
  updatesMaterial,
} from "../../shared/receiver.ts";
import { surfaceLayout } from "./gbuffer.ts";
import type { SpecularAA } from "./specular-aa.ts";
import type { TextureBias } from "./texture-bias.ts";
import type { MotionTable } from "../../tables/motion.ts";
import { flow, type Builder, type Context } from "../../../three-compat.ts";

type Entry = {
  frame: number;
  view: number;
  version: number;
  material: THREE.MeshBasicNodeMaterial | THREE.MeshStandardNodeMaterial;
  origin?: THREE.Node | null;
  /** It runs the vertex programs of its source. */
  placed?: boolean;
  /** A variant for one material goes with it. */
  source?: THREE.Material;
  release?: () => void;
};

/** Variants that are kept for materials without an object in the scene. */
const IDLE_MATERIALS = 64;
/** Frames until those are looked for again, as objects can leave the scene. */
const RECHECK = 60;

// Three invokes these callbacks for every renderer.render/renderObject.
// The geometry pass is internal: a second call can advance simulation,
// render a portal recursively, or hand a game's uniforms a normal material.
// Restore even inherited properties and their exact descriptors on failure.
export function mutePrepassCallbacks(object: THREE.Object3D) {
  if (callsBack(object)) return mute(object, prototypeOf(object));
}

// A batch notes in a callback of its own that the list of its draws changes.
const prototypeOf = (object: THREE.Object3D) =>
  (object as THREE.BatchedMesh).isBatchedMesh ? THREE.BatchedMesh.prototype : THREE.Object3D.prototype;

/** Whether the application has a render callback on the object. */
export function callsBack(object: THREE.Object3D) {
  const proto = prototypeOf(object);
  return object.onBeforeRender !== proto.onBeforeRender || object.onAfterRender !== proto.onAfterRender;
}

function mute(object: THREE.Object3D, proto: THREE.Object3D) {
  const restore: (()=>void)[] = [];
  for (const key of ["onBeforeRender","onAfterRender"] as const) {
    if (object[key] === proto[key]) continue;
    const d = Object.getOwnPropertyDescriptor(object,key);
    if (d && !d.configurable && !d.writable) continue;
    if (!d && !Object.isExtensible(object)) continue;
    Object.defineProperty(object,key,{value:proto[key],configurable:d?.configurable ?? true,writable:true});
    restore.push(()=>{ if (d) Object.defineProperty(object,key,d); else Reflect.deleteProperty(object,key); });
  }
  return () => { for (const reset of restore) reset(); };
}

// Thin surfaces have an independent render context and bundle identity.
export const paneMRT = mrt({ output });

// The standard pipeline and a meshlet batch submit the same draw arguments.
type Item = Parameters<THREE.StandardDrawingPipeline["pushRenderItem"]>;
type Guide = (object: THREE.Object3D, geometry: THREE.BufferGeometry, material: THREE.Material) => THREE.Material | undefined;
export class GuidePipeline extends THREE.StandardDrawingPipeline {
  private readonly guide: Guide;
  mixed = false;

  constructor(guide: Guide) {
    super();
    this.guide = guide;
  }

  override pushRenderItem(...args: Item) {
    const [list, object, geometry, source, order, z, group, clip] = args;
    const material = this.guide(object, geometry, source);
    if (material) super.pushRenderItem(list, object, geometry, material, order, z, group, clip);
    else if (!source.transparent) this.mixed = true;
  }
}

type Pulled = { source?: THREE.Material; row?: THREE.Node<"float">; surface?: THREE.Node<"float"> };

// R32F holds an exact 24-bit instance ID. Split it into three exact
// integers when custom offsets share the RGBA16F attachment. The sign
// records the raster face and w distinguishes these IDs from offsets.
// An instance that only shows its back is turned round for the rays.
function meshletSurface(surface: THREE.Node<"float">, scalar: boolean, turned: boolean) {
  const id = scalar ? vec3(surface, 0, 0) :
    vec3(surface.mod(2048), surface.div(2048).floor().mod(2048), surface.div(4194304).floor());
  return vec4(turned ? id : frontFacing.select(id, id.negate()), 1);
}

// Panes are sorted by depth alone, so only the pixels with a reflection of their own may write.
const sharpPixels = (source: THREE.Material) => Fn(() => {
  const surface = vec4(reflectionSurface(source)).toVar();
  Discard(surface.z.greaterThanEqual(sharpGloss));
  return surface;
})();
/** Fully clear glass shows no reflection. */
const CLEAR = 1e-4;

const cutoutNodes = ["alphaTestNode", "maskNode", "colorNode", "opacityNode"] as const;

/** Whether the camera draws an object with the vertex programs of its material, and not with vertices that are computed. */
const drawsItself = (m: Surface, object?: THREE.Object3D) =>
  !!m.vertexNode || (!!object && isBatched(object) && !!(m.positionNode || m.displacementMap));

/** Then they run here as they do for its own draw. */
function syncVertices(normal: Entry["material"], source: Surface, runs: boolean) {
  const { displacementMap = null, displacementScale, displacementBias, positionNode = null, vertexNode = null } =
    runs ? source : ({} as Partial<Surface>);
  const nodes = { vertexNode: sourceGraph(source, vertexNode), positionNode: sourceGraph(source, positionNode), displacementMap };
  const fields = normal as unknown as Record<string, unknown>;
  for (const [name, value] of Object.entries(nodes)) {
    if ((fields[name] ?? null) === value) continue;
    fields[name] = value;
    normal.needsUpdate = true;
  }
  Object.assign(normal, { displacementScale, displacementBias });
}

// Shared by side and shading for ordinary draws. A group needs the source
// material's own motion index. For cutouts use Three's normal diffuse/alpha
// setup, then replace only outputNode. fragmentNode would bypass discard.
export class NormalMaterials {
  /** For the guide of the glass. */
  readonly pane: boolean;
  constructor(pane = false) { this.pane = pane; }
  private readonly entries = new Map<number | string, Entry>();
  /** What the materials of one kind write. Three.js builds one shader for all that have the same nodes. */
  private readonly outputs = new Map<string, THREE.Node>();
  /** How many entries `end` last left idle, and when it looks at them again. */
  private idle = IDLE_MATERIALS;
  private recheck = 0;
  private frame = 0;
  private view = 0;
  private origins = false;
  private scalar = false;
  private moves = false;
  private attachments = false;
  private cachePerFrame = false;
  /** The rays of a surface with a clear coat are for the coat. */
  private apart = false;

  private surfaces?: ReadonlySet<THREE.Material>;
  private albedos?: ReadonlySet<THREE.Material>;

  begin(layout = surfaceLayout(), sources?: {
    reflectionSurfaces?: ReadonlySet<THREE.Material>;
    albedoSurfaces?: ReadonlySet<THREE.Material>;
  }, cachePerFrame = false, frame = this.frame + 1, apart = false) {
    // Age by animation frame, but synchronize once for each camera.
    this.frame = frame;
    this.view++;
    this.origins = layout.origins;
    this.scalar = layout.scalar;
    this.moves = layout.vertexMotion;
    this.surfaces = layout.guide || this.pane ? sources?.reflectionSurfaces : undefined;
    this.albedos = layout.albedo ? sources?.albedoSurfaces : undefined;
    this.attachments = layout.names.length > 1;
    this.cachePerFrame = cachePerFrame;
    this.apart = apart;
  }

  get(
    source: THREE.Material,
    geometry: THREE.BufferGeometry,
    grouped: boolean,
    motion?: MotionTable,
    discards = false,
    vertices?: { delta?: THREE.Node<"vec3">; position?: THREE.Node<"vec3"> },
    object?: THREE.Object3D,
    pulled?: Pulled
  ) {
    const delta = vertices?.delta ?? (pulled && this.moves && (pulled.source ?? source).userData.threeRTMorph ? cameFromInWorld : undefined);
    const position = vertices?.position;
    const mat = source as THREE.MeshStandardMaterial;
    const flat = !!mat.flatShading || !geometry.hasAttribute("normal");
    const id = this.origins ? pulled?.surface : undefined;
    const origin = this.origins && !this.scalar && !id ? ((source as Surface).receivedShadowPositionNode ?? null) : null;
    // A meshlet batch draws with its own material. Eligibility was decided
    // for the application's material behind it.
    const original = pulled?.source ?? source;
    const surface = !!this.surfaces?.has(original) && !updatesMaterial(object);
    const albedo = !!this.albedos?.has(original) && !updatesMaterial(object);
    const shaded = surface || albedo;
    const placed = !pulled && drawsItself(source as Surface, object);
    const cutout = hasCutout(mat) || discards || (this.pane && surface);
    const coat = shaded && hasCoat(source), apart = coat && surface && this.apart;
    // 48 geometry variants per material and shading output combination.
    const base = mat.side + (flat ? 3 : 0) + (grouped ? 6 : 0) + (cutout ? 12 : 0) + (this.attachments ? 24 : 0);
    const flags = Number(surface) + 2 * Number(albedo) + 4 * Number(coat) + 8 * Number(apart);
    const variant = grouped || cutout || origin || shaded || pulled || placed ? base + 48 * (flags + 16 * (mat.id + 1)) : base;
    const key = pulled ? variant + (this.scalar ? "r" : "s") + (delta ? "m" : "") + (id?.id ?? "") + ":" + (pulled.row?.id ?? "") :
      delta || position ? variant + ":" + (delta?.id ?? "") + ":" + (position?.id ?? "") : variant;
    const entry = this.entries.get(key) ??
      this.create(key, source, { flat, grouped, shaded, position, pulled, motion, output: cutout || this.attachments, own: variant !== base });
    const normal = entry.material;
    if (this.cachePerFrame && entry.view === this.view) return normal;
    entry.frame = this.frame;
    entry.view = this.view;
    if ((shaded || placed) && entry.version !== source.version) {
      normal.needsUpdate = true;
      entry.version = source.version;
    }
    if (shaded) syncReceiver(normal as THREE.MeshStandardNodeMaterial, source, cutout, albedo);
    if (placed || entry.placed) syncVertices(normal, source as Surface, placed);
    entry.placed = placed;
    if (entry.origin !== origin) {
      entry.origin = origin;
      const outputs = () => mrt({
        ...(origin && { shadowDelta: vec4(vec3(sourceGraph(source, origin) as THREE.Node<"vec3">).sub(positionWorld), 0) }),
        ...(id && { shadowDelta: meshletSurface(id, this.scalar, mat.side === THREE.BackSide && !grouped) }),
        ...(delta && { vertexDelta: vec4(delta, 1) }),
        ...(surface && { reflectionSurface: reflectionSurface(source, apart) }),
        ...(albedo && { materialAlbedo: materialAlbedo(source) }),
      });
      normal.mrtNode = origin || id || delta || (shaded && ownGloss(source)) ? outputs()
        : shaded && !this.pane ? this.share("mrt" + flags, outputs) : null;
      normal.needsUpdate = true;
    }
    if (cutout) {
      if (normal.alphaHash !== mat.alphaHash || normal.alphaToCoverage !== mat.alphaToCoverage ||
          normal.wireframe !== !!mat.wireframe) {
        normal.alphaHash = mat.alphaHash;
        normal.alphaToCoverage = mat.alphaToCoverage;
        normal.wireframe = !!mat.wireframe;
        normal.needsUpdate = true;
      }
      if (normal.map !== mat.map || normal.alphaMap !== mat.alphaMap || normal.vertexColors !== mat.vertexColors) {
        normal.map = mat.map;
        normal.alphaMap = mat.alphaMap;
        normal.vertexColors = mat.vertexColors;
        normal.needsUpdate = true;
      }
      if ((source as THREE.NodeMaterial).isNodeMaterial) {
        const graph = source as Surface;
        for (let i = 0; i < cutoutNodes.length; i++) {
          const slot = cutoutNodes[i];
          // A custom fragment replaces the entire diffuse flow. Evaluate
          // just that graph in the override so its control flow still runs.
          const value = graph.fragmentNode && discards ? (slot === "colorNode" ? graph.fragmentNode : null) : graph[slot];
          const node = value ? sourceGraph(source, value) : null;
          if (normal[slot] !== node) {
            Object.assign(normal, { [slot]: node });
            normal.needsUpdate = true;
          }
        }
      }
      normal.alphaTest = this.pane ? Math.max(mat.alphaTest, CLEAR) : mat.alphaTest;
      normal.opacity = mat.opacity;
    }
    return normal;
  }

  private share<N extends THREE.Node>(key: string, make: () => N) {
    let node = this.outputs.get(key) as N | undefined;
    if (!node) this.outputs.set(key, node = make());
    return node;
  }

  private create(key: number | string, source: THREE.Material, { flat, grouped, shaded, position, pulled, motion, output, own }: {
    flat: boolean; grouped: boolean; shaded: boolean; output: boolean;
    /** It goes with the source material. */
    own: boolean;
    position?: THREE.Node<"vec3">; pulled?: Pulled; motion?: MotionTable;
  }) {
    const mat = source as THREE.MeshStandardMaterial;
    const normal = shaded ? createReceiver(source) : new THREE.MeshBasicNodeMaterial();
    normal.side = mat.side;
    if (pulled) {
      // Indirect draws have placeholder attributes. Use the color draw's
      // vertex pulls and world matrices to produce the same surface.
      const draw = source as THREE.NodeMaterial;
      normal.contextNode = draw.contextNode;
      normal.positionNode = draw.positionNode;
    } else if (position) normal.positionNode = position;
    normal.fog = normal.toneMapped = false;
    // Geometry and coverage only. MeshBasicNodeMaterial normally sets
    // lights=true even though its outgoing color is unlit.
    normal.lights = false;
    Object.assign(normal, { flatShading: flat });
    const group = grouped ? mat : undefined;
    const write = () => {
      const n = flat ? normalWorldGeometry : negateOnBackSide(normalWorldGeometry);
      if (motion) return motion.pack(n, group, pulled?.row);
      if (this.pane && shaded) return sharpPixels(source);
      const width = uniform(1).onObjectUpdate(({ object }) => {
        const m = group ?? ((object as THREE.Mesh).material as THREE.MeshStandardMaterial);
        return this.pane ? receiverRoughness(m) : packReceiver(m, object ?? undefined);
      });
      return this.pane ? vec4(packNormal(n), width, 1) : vec4(n, width);
    };
    // A group has its own row in the motion data, and a draw of many objects has one for each.
    const sharp = this.pane && shaded;
    const data = group || pulled || (sharp && ownGloss(source)) ? write()
      : this.share(["data", flat, !!motion, sharp, sharp && hasCoat(source)].join(), write);
    if (output) normal.outputNode = data;
    else normal.fragmentNode = data;
    const entry: Entry = { frame: -1, view: -1, version: source.version, material: normal };
    this.entries.set(key, entry);
    if (own) {
      entry.source = source;
      entry.release = () => this.drop(key);
      source.addEventListener("dispose", entry.release);
    }
    return entry;
  }

  /** `inScene` finds the materials of all receivers, in the picture or not. */
  end(inScene: () => ReadonlySet<THREE.Material> = () => new Set()) {
    this.cachePerFrame = false;
    let idle: [number | string, Entry][] = [];
    for (const item of this.entries) {
      const [key, entry] = item;
      if ((typeof key === "string" || key >= 48) && this.frame - entry.frame > 1) idle.push(item);
    }
    // Whoever left the picture often comes back, and building the material again takes longer than a frame has left.
    if (idle.length > this.idle || (idle.length > IDLE_MATERIALS && this.frame >= this.recheck)) {
      this.recheck = this.frame + RECHECK;
      const materials = inScene(), { length } = idle;
      idle = idle.filter(([, { source }]) => !source || !materials.has(source)).sort((a, b) => a[1].frame - b[1].frame);
      const old = idle.slice(0, Math.max(0, idle.length - IDLE_MATERIALS));
      for (const [key] of old) this.drop(key);
      this.idle = length - old.length;
    } else this.idle = Math.max(IDLE_MATERIALS, idle.length);
  }

  private drop(key: number | string) {
    const entry = this.entries.get(key);
    if (!entry) return;
    entry.source?.removeEventListener("dispose", entry.release!);
    entry.material.dispose();
    this.entries.delete(key);
  }

  dispose() {
    for (const key of [...this.entries.keys()]) this.drop(key);
    this.outputs.clear();
  }
}

/** The application's context for the surface data of the prepass: its coordinates, without its light and its output. */
export class SurfaceContext {
  node?: Context;
  /** The application changes no coordinates. A context that does can move camera-dependent uniforms into the object
   * group, including high-precision model-view matrices. */
  standard = false;
  /** Of the last update. */
  specularAA?: SpecularAA;
  private source?: Context;
  private version = -1;
  private readonly textures?: TextureBias;

  constructor(textures?: TextureBias) {
    this.textures = textures;
  }

  update(original: Context, aa?: SpecularAA) {
    if (this.source === original && this.version === original.version && this.specularAA === aa) return this.node!;
    const { getOutput, shadow, shadowLight, ao, indirectDiffuse, indirectSpecular, ...coordinates } = flow(original);
    this.standard = Object.keys(coordinates).length === 0;
    this.specularAA = aa;
    this.source = original;
    this.version = original.version;
    return this.node = context({
      ...coordinates,
      // The camera's draw has it too, see depth-seed.ts.
      invariant: true,
      ...(this.textures && { getTextureBias: this.textures.getTextureBias }),
      ...(aa && {
        // The unlit material writes its guide after getOutput.
        getOutput(input: THREE.Node<"vec4">, builder: Builder) {
          aa.filterMaterial(builder.material);
          return input;
        },
      }),
    });
  }
}
