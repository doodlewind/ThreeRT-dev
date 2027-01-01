// One secondary material table, indexed by stable TLAS slots. Shared shader
// types, tangent normals and BSDF math come from the native GPU library.
import * as THREE from "three/webgpu";
import { SkyMap } from "./lights/environment.ts";
import { compileNodeMaterial, LATE_DISCARD, type TSLMaterial } from "../../tsl.ts";
import { directLighting, hitModel, modelMap, modelMapNames, modelProperties, type HitModel } from "./materials/models.ts";
import type { NodeMaterialFrame } from "../../types.ts";
import { reflectionWGSL } from "../passes/reflections/reflections.ts";
import type { ReflectionMode } from "../settings/options.ts";
import { pathsWGSL, shadeWGSL, tablesWGSL, type PathLayout } from "../passes/hits/paths.ts";
import type { PathUse } from "../shared/program.ts";
import type { Decal } from "../scene/decals.ts";
import { customBlendCode } from "../scene/blend.ts";
import { isMarked, placeOf, type Groups } from "./materials/hit-rows.ts";
import {
  blendModes, decalAt, environmentAt, groupAt, hitAt, hitFlags, HitRow, inlineParameters, inlineTextures, layerAt, lightListShift, materialAt, MaterialProperties,
  moreAt, MoreParameters, MoreResources, particleAt, particleFlags, particleStrideShift, shadowPrograms, volumeAt,
} from "./materials/layout.ts";
import { coverageWGSL, type ShadowTint } from "../passes/hits/alpha.ts";
import { transmits, nodeCoverage, cutout as hasCutout, type BlendLayer } from "../scene/sections.ts";
import { problem, type HybridDraw, type HybridInspector, type HybridIssue } from "./diagnostics.ts";
import { physicalCoordinates, physicalMaps, physicalProperties, spectral, storeVec3 } from "./materials/physical.ts";
import { HitAttributes, drawInstances, resolver, inputShape, hasTrait, type Dependency, type MeshTrait, type MeshTraits } from "../scene/attributes.ts";
import { HitShader, listed, Needs, SurfacePrograms, traits, type Asked } from "./materials/programs.ts";
import { sameInputs, surfaceRevision } from "./materials/material-cache.ts";
import { HitMedia } from "./materials/media.ts";
import type { Light } from "../shared/light.ts";
import { volumeCapacity, type ViewParams } from "../shared/view.ts";
import type { RenderGraph, Resources } from "../graph/graph.ts";
import { compileVolume, volumeShape } from "./materials/volumes.ts";
import { inputsWGSL, storageWGSL, surfaceMapMask } from "./materials/inputs.ts";
import type { ObjectColors } from "../scene/batched.ts";
import { type ParticleBatch, usesObject } from "../passes/prepare/particles.ts";
import { environmentBlock, environments } from "./materials/environments.ts";
import { skyRatio } from "../shared/receiver.ts";
import { HitNormals } from "./normals.ts";
import type { EmissionHistory } from "./lights/light-history.ts";
import { LightLists, type LightResult } from "./lights/light-lists.ts";
import { lampPicturesWGSL } from "./lights/light-table.ts";
import { castsShadow, LightWriter, ShadowLayers, turnProjection, type DirectLight } from "./lights/lights.ts";
import { attributeBuffer, failureMessage } from "../../three-compat.ts";
import { LightingSelection, RegisteredLights } from "./materials/node-lights.ts";
import { HitTextures, HitCorners } from "./textures/surface.ts";
import { Rows } from "../graph/rows.ts";
import type { DrawRange } from "../scene/triangles.ts";

type Surface = THREE.MeshPhysicalNodeMaterial;
type Program = {
  reads: Dependency[];
  mesh: MeshTraits;
  objectKeys?: WeakMap<THREE.Object3D,object>; fn?: TSLMaterial; result?: TSLMaterial; failure?: string;
  reduced?: { mask: number; fn: TSLMaterial };
};

function matchesInputs(entry: Program, geometry: THREE.BufferGeometry, count: number, object?: THREE.Object3D) {
  for (const trait in entry.mesh) {
    if (hasTrait(object, trait as MeshTrait) !== entry.mesh[trait as MeshTrait]) return false;
  }
  for (let i = 0; i < entry.reads.length; i++) {
    const d = entry.reads[i];
    if (inputShape(geometry, count, d.name, d.source, d.instanced) !== d.signature) return false;
  }
  return true;
}

// Classification can supply a program for reservation within this collection.
type SelectedSection = { program?: Program; decal?: Decal; layer?: BlendLayer };

type MaterialInfo = {
  model?: HitModel;
  unsupportedEnv?: boolean;
  readonly values: Float32Array;
  uv: boolean;
  uvMask: number;
  entry: Program;
  fn?: TSLMaterial;
  bindingFailure?: string;
  lights?: ReturnType<LightLists["add"]>;
  /** What it asks of the shader, besides its program. */
  readonly needs: Needs;
};
/** What a section of a mesh shows to a ray. */
export type HitRecord = {
  values: Float32Array;
  info: MaterialInfo;
  normal?: ReturnType<HitNormals["add"]>;
  copies?: ReturnType<HitNormals["add"]>;
  extra?: ReturnType<HitAttributes["add"]>;
  attr?: ReturnType<HitCorners["add"]>;
  shadowReceiver: boolean;
  /** What this section asks of the shader, besides its material. */
  traits: number;
};
const noSlots: ReadonlySet<number> = new Set();
const hitNumbers = HitRow.size / 4, materialNumbers = MaterialProperties.size / 4;
const surfaceMaps = [
  "map", "alphaMap", "normalMap", "emissiveMap", "metalnessMap", "roughnessMap",
  "clearcoatMap", "clearcoatRoughnessMap", ...physicalMaps,
] as const;

function mapChannels(m: Surface) {
  let mask = 0;
  for (const slot of surfaceMaps) {
    // (A bump map reads the first one, whatever it says.)
    const channel = slot === "bumpMap" ? 0 : m[slot]?.channel;
    if (channel && channel < 4) mask |= 1 << channel;
  }
  const specular = (m as unknown as THREE.MeshPhongMaterial).specularMap;
  if (specular?.channel && specular.channel < 4) mask |= 1 << specular.channel;
  return mask;
}

// A secondary ray may estimate a surface footprint for shading. The same
// estimate cannot safely decide whether a ray passes through a cutout,
// which only gets the levels of its textures from it, like in the view.
/** The buffers that a program reads now. An application can put another one into a node or a geometry. */
const buffersOf = (fn: TSLMaterial, geometry: THREE.BufferGeometry) => (fn.storage ?? []).map(({ node, attribute }) =>
  (attribute ? geometry.getAttribute(attribute) : node.value) as THREE.BufferAttribute);

function hitOptions(m:Surface, visibilityOnly:boolean) {
  const opaque = !hasCutout(m) && !m.transparent && !m.maskNode && !m.maskShadowNode &&
    !m.opacityNode && !m.alphaToCoverage && m.blending !== THREE.CustomBlending;
  return {extraParameters:true, extraResources:true,
    surfaceFootprint:opaque || (!visibilityOnly && (m.opacityNode ? "rgb" as const : "levels" as const))};
}

export function missingCoverage(fn?:TSLMaterial) {
  return fn?.dropped.find(d=>d.slot === "colorNode" ? !fn.rgbFallback :
    ["opacityNode","fragmentNode","outputNode","alphaTestNode","maskNode"].includes(d.slot));
}

export class BounceMaterials {
  readonly media = new HitMedia();
  emissions?: EmissionHistory;
  private readonly volumePrograms = new WeakMap<THREE.VolumeNodeMaterial,ReturnType<typeof compileVolume>>();
  private readonly volumeSlots = new Set<number>();
  private volumeRows = 0;
  readonly normals = new HitNormals();
  readonly corners = new HitCorners();
  readonly textures: HitTextures;
  readonly attributes = new HitAttributes();
  /** Room for so many triangles, each with its normals, texture coordinates and vertex colours. */
  setReserve(triangles: number) {
    this.normals.reserve = triangles * 16;
    this.corners.reserve = triangles * 48;
  }
  private gpuNormals?: number;
  private readonly cache = new WeakMap<Surface, {
    version: number;
    displacement: Surface["displacementMap"];
    nodes: boolean;
    inputs?: unknown[];
    entries: Program[];
  }>();
  readonly functions: SurfacePrograms;
  private readonly coverageSlots = new Set<number>();
  private readonly coveragePrograms = new Set<TSLMaterial>();
  readonly discards = new Set<THREE.Material>();
  private readonly seen = new Map<object,MaterialInfo>();
  /** For rays that shade what they hit. */
  private readonly lightLists?: LightLists;
  readonly shadowLayers = new ShadowLayers();
  readonly lightWriter: LightWriter;
  private readonly registered = new RegisteredLights();
  private readonly selection = new LightingSelection();
  private readonly lightTerms = new Map<THREE.Light, LightResult>();
  private readonly lightSlots = new Set<number>();
  private readonly rows = new Rows(hitNumbers);
  private readonly materials = new Rows(materialNumbers, true);
  materialBinning = false;
  /** What the surfaces of the view ask of the shader. */
  readonly needs = new Needs();
  /** The same with its programs. Complete once the scene has been gone through. */
  readonly asked: Asked;
  /** What the shader has: that, or more. */
  private shape: Readonly<Needs> = this.needs;
  private readonly wider = new Needs();
  private readonly groups = new Rows(hitNumbers);
  private readonly pointer = new Float32Array(hitNumbers);
  private readonly visibilityOnly: boolean;
  private parts = 0;
  /** Shadows have a color where Three gives them one. */
  get shadowTint(): ShadowTint {
    if (!this.shape.has(traits.tintedShadows)) return "none";
    return (this.frame.renderer as THREE.WebGPURenderer).shadowMap.transmitted ? "color" : "gray";
  }
  /** The rays read the environment even though they shade nothing (passes/shadows/occlusion.ts). */
  sky = false;
  /** Rays meet clusters of virtual meshes (rays/clusters.ts), whose corners are in these buffers once there are any. */
  clusters?: { readonly buffers?: readonly [vertices: GPUBuffer, triangles: GPUBuffer] };
  private pool?: GPUBuffer;
  private readonly next = new Float32Array(hitNumbers);
  private readonly tinted = new Float32Array(hitNumbers);
  private readonly properties = new Float32Array(materialNumbers);
  private readonly overflow = new Float32Array(materialNumbers);
  private lightProps?: Float32Array;
  // Both live until the next view begins, and are then used again.
  private readonly infos: MaterialInfo[] = [];
  private readonly records: HitRecord[] = [];
  private nextInfo = 0;
  private nextRecord = 0;
  private readonly storage: THREE.BufferAttribute[] = [];
  private readonly bindings: GPUBuffer[] = [];
  /** How many buffers of materials all shaders can have next to at most eight tables here and three of the passes. */
  private readonly buffers: number;
  private nextProperty = 0;
  private readonly frame: NodeMaterialFrame;
  private readonly reflection: ReturnType<typeof reflectionWGSL>;
  private readonly reflectionKey: string;
  private readonly rotation = new THREE.Matrix4();
  version = 0;
  /** The shader of the view. `assemble` decides it. */
  shader?: HitShader;
  get coverage() { return this.shader?.coverage ?? ""; }
  get pictures() { return this.shader?.pictures ?? ""; }
  get paths() { return this.shader?.paths; }
  shaderKey = "";
  /** Rays that miss everything meet an environment. */
  seesSky = false;
  // Rays read the radiance cache and fill it.
  sharesRadiance = false;
  /** One that is there, which the view is to have. */
  private ready?: HitShader;
  /** The last one that was written. */
  private written?: HitShader;
  private assembled: [diffuseBounces: number, reflectionBounces: number] = [1, 1];
  uploadBytes = 0;
  dropped = 0;
  partial = 0;
  private sceneLit = 0;

  private readonly renderer: THREE.WebGPURenderer;
  private readonly float32Filterable: boolean;

  constructor(renderer: THREE.WebGPURenderer, device: GPUDevice, get: (t: THREE.Texture) => GPUTexture,
      mode: ReflectionMode = "hardware", counters = false, visibilityOnly = false, previous?: BounceMaterials) {
    // Programs refer to the same Three materials, but the preview's texture
    // layout, motion-independent rows and resident switch are disposable.
    if (previous) {
      this.cache = previous.cache;
      this.volumePrograms = previous.volumePrograms;
      this.written = previous.written;
    }
    this.renderer = renderer;
    this.float32Filterable = device.features?.has("float32-filterable");
    this.buffers = Math.max(4, device.limits.maxStorageBuffersPerShaderStage - 11);
    this.functions = new SurfacePrograms(previous?.functions);
    this.asked = { needs: this.needs, programs: this.functions, masks: this.coverageSlots, lights: this.lightSlots };
    this.visibilityOnly = previous?.visibilityOnly ?? visibilityOnly;
    this.lightWriter = previous?.lightWriter ?? new LightWriter();
    if (!this.visibilityOnly) this.lightLists = new LightLists(this.evaluateLight, this.shadowLayers, this.lightWriter, this.projectedTexture);
    this.reflection = previous?.reflection ?? reflectionWGSL(mode, counters);
    this.reflectionKey = previous?.reflectionKey ?? `${mode}:${Number(counters)}`;
    this.textures = new HitTextures(renderer, device, get);
    this.frame = { camera: null, scene: null, renderer, material: null, object: null, time: 0 };
  }

  begin(scene: THREE.Scene, camera: THREE.Camera, params: ViewParams, time: number) {
    this.emissions?.begin();
    this.shadowLayers.begin(camera);
    this.lightLists?.begin();
    this.lightTerms.clear();
    this.selection.begin();
    this.lightSlots.clear();
    this.rows.begin();
    this.groups.begin();
    this.parts = 0;
    this.clusters = undefined;
    this.needs.clear();
    this.aim();
    params.decalDepth = 0;
    this.materials.begin();
    this.nextProperty = 0;
    this.nextInfo = this.nextRecord = 0;
    this.storage.length = 0;
    this.normals.begin();
    this.corners.begin();
    this.attributes.begin();
    this.gpuNormals = undefined;
    this.textures.begin();
    this.functions.begin();
    this.coverageSlots.clear();
    this.coveragePrograms.clear();
    this.discards.clear();
    this.volumeSlots.clear();
    this.volumeRows = 0;
    this.seen.clear();
    this.dropped = this.partial = this.sceneLit = 0;
    this.frame.scene = scene;
    if (!this.visibilityOnly) this.media.begin(scene,params);
    this.frame.camera = camera;
    this.frame.time = time;
    const env = scene.environmentNode?.isNode ? null : scene.environment;
    if (this.visibilityOnly && this.sky) {
      params.environment = SkyMap.accepts(env, [THREE.EquirectangularReflectionMapping, THREE.EquirectangularRefractionMapping]) ? 1 : 0;
    } else params.environment = !this.visibilityOnly && env && ((env as THREE.CubeTexture).isCubeTexture ||
      env.mapping === THREE.EquirectangularReflectionMapping ||
      env.mapping === THREE.EquirectangularRefractionMapping) ? this.textures.add(env) : 0;
    this.seesSky = params.environment !== 0;
    params.environmentIntensity = scene.environmentIntensity;
    params.time = time;
    const { elements } = this.rotation.makeRotationFromEuler(scene.environmentRotation).transpose();
    for (let i = 0; i < 12; i++) params.environmentRotation[i] = elements[i];
  }

  volume(o: THREE.Mesh, m: THREE.VolumeNodeMaterial, params: ViewParams, mirrored: boolean, row?: HybridDraw) {
    const bad = (needs: string) => {
      this.media.skipped++;
      if (row) {
        row.role = "raster";
        row.coverage = "risk";
        row.issues.push(problem("volume-input","VolumeNodeMaterial",[needs]));
      }
    };
    if (this.media.count >= volumeCapacity) return bad("volume budget");
    const shape = volumeShape(o);
    const steps = m.steps;
    if (!shape || !o.matrixWorld.determinant() || !Number.isInteger(steps) || steps <= 0 ||
        m.positionNode || m.vertexNode || m.fragmentNode || m.outputNode) return bad("world volume bounds or override");
    let cached = this.volumePrograms.get(m);
    const props = this.properties;
    try {
      if (!cached || cached.version !== m.version) {
        cached = compileVolume(m);
        this.volumePrograms.set(m,cached);
      }
      const fn = cached.program;
      if (!fn.hybridSurface || this.functions.refused.has(fn.name)) return bad("volume graph");
      const maps = fn.textures.map(t=>this.textures.add(t));
      if (maps.some(x=>!x)) return bad("volume texture");
      this.frame.object=o;
      this.frame.material=m;
      const values = fn.params(this.frame);
      if (!values.every(Number.isFinite)) return bad("volume uniform");
      props.fill(0);
      props.set(values,volumeAt.mp);
      props.set(maps,volumeAt.mt);
    } catch (e) { return bad(String(e)); }
    // It has no surface, but the transform of the real object.
    o.matrixWorld.toArray(props,volumeAt.world);
    const inverse = new THREE.Matrix4().copy(o.matrixWorld).invert();
    inverse.toArray(props,volumeAt.inverse);
    const box = new THREE.Matrix4().makeScale(shape.half.x,shape.half.y,shape.half.z).setPosition(shape.center);
    inverse.premultiply(box.invert());
    const list = this.materialLights(m, m.lightsNode);
    if (list) {
      if (!list.offset) return bad("custom volume lighting");
      props[volumeAt.lights]=list.offset;
      row?.compiled.push("lightsNode");
      if (list.missing.length) row?.issues.push(problem("node","lightsNode",list.missing));
      if (list.area) row?.issues.push(problem("area-light","lightsNode"));
    }
    const slot = this.functions.use(cached.program);
    this.volumeSlots.add(slot);
    const index = this.nextProperty++;
    this.volumeRows++;
    this.materials.set(index,props);
    this.media.addProgram(inverse,params,index,slot,Math.min(64,steps)*(shape.sphere ? 1 : -1),mirrored);
    this.partial++;
    if (row) {
      row.role = "volume";
      row.coverage = "partial";
      row.compiled.push(...cached.used);
      row.issues.push(problem("volume"));
      if (steps > 64) row.issues.push(problem("volume","steps",["64"]));
      if (m.depthNode) row.issues.push(problem("volume","depthNode",["primary depth"]));
      if (cached.jitter) row.issues.push(problem("node","offsetNode",cached.jitter.needs));
    }
  }

  private readonly evaluateLight = (light: THREE.Light): LightResult => {
    if (!this.lightTerms.has(light)) this.lightTerms.set(light, this.bindLight(light));
    return this.lightTerms.get(light);
  };

  private bindLight(light: THREE.Light): LightResult {
    const frame = {...this.frame,object:null,material:null};
    const terms = this.registered.get(light,frame);
    if (!terms) {
      const missing = this.registered.failure(light);
      return missing ? { missing } : undefined;
    }
    const bindings: {program:TSLMaterial;direct:boolean;maps:number[];values:number[]}[] = [];
    try {
      for (const {program,direct} of terms) {
        if (!program.hybridSurface || this.functions.refused.has(program.name)) return { missing: "unsupported light program" };
        const maps = program.textures.map(t=>this.textures.add(t));
        if (maps.some(t => !t)) return { missing: "light texture unavailable" };
        bindings.push({program,direct,maps,values:program.params(frame)});
      }
    } catch (error) {
      return { missing: failureMessage("light bindings", error) };
    }
    const rows = bindings.map(({program,direct,maps,values})=>{
      const props = this.lightProps ??= new Float32Array(materialNumbers);
      props.fill(0);
      this.parameters(props,values);
      props.set(maps,materialAt.mt);
      const properties = this.nextProperty++;
      this.materials.set(properties,props);
      const slot = this.functions.use(program);
      this.lightSlots.add(slot);
      return {program:slot,properties,direct};
    });
    return rows;
  }

  private readonly projectedTexture = (light: THREE.SpotLight) => {
    turnProjection(light, this.frame.camera!);
    return this.textures.add(light.map);
  };

  private materialLights(material: THREE.Material, node?: THREE.LightsNode | null) {
    return this.lightLists?.bind(material, node);
  }

  /** One of the lights that the parameters of the view hold, with the mask of what casts its shadow. */
  writeLight(light: DirectLight, data: Light) {
    this.lightWriter.write(light, data, castsShadow(light) ? this.shadowLayers.light(light) : 0);
  }

  get sceneLights() { return this.lightLists?.scene; }
  get materialLightsChanged() { return this.lightLists?.materialChanged ?? false; }

  sceneLight(light: THREE.Light) {
    // r188 keeps LightProbe for loading old scenes, but the camera no
    // longer evaluates it. An explicit material-local list is still checked.
    if (light.constructor !== THREE.LightProbe) this.lightLists?.scene.push(light);
  }

  finishLights(camera: THREE.Camera) {
    this.lightLists?.finishScene(camera);
    if (this.lightLists?.projected) this.ask(traits.lampPictures);
    if (this.lightLists?.sceneMissing.length || this.lightLists?.sceneArea) this.partial += this.sceneLit;
  }

  alphaIssue(material: THREE.Material, geometry: THREE.BufferGeometry, layer?: BlendLayer, count = 1, particles?: ParticleBatch, discards = false, colorMorph = false, program?: Program, object?: THREE.Object3D) {
    const m = material as Surface;
    if (!hasCutout(m) && !layer && !discards) return;
    if (particles?.plan.program.surface) {
      const fn = particles.plan.program;
      if (!fn.hybridSurface || this.functions.refused.has(fn.name)) return "effect-input";
      if (fn.textures.some(t => !this.textures.add(t))) return "alpha-map";
      if (buffersOf(fn, geometry).some(b => this.words(b) < 0)) return "effect-input";
    } else if (nodeCoverage(m) || discards) {
      const fn = (program ?? this.compileMaterial(m,geometry,count,object)).fn;
      if (!fn) return "custom-alpha";
      // The texture table is shared by all draws of this program in one
      // view. Retry missing bindings, and validate mesh UVs and colors below.
      if (!this.coveragePrograms.has(fn)) {
        if (missingCoverage(fn)) return "custom-alpha";
        if (fn.textures.some(t => !this.textures.add(t))) return "alpha-map";
        if (buffersOf(fn, geometry).some(b => this.words(b) < 0)) return "custom-alpha";
        this.coveragePrograms.add(fn);
      }
    }
    const color = geometry.getAttribute("color");
    if (m.vertexColors && ((geometry.morphAttributes.color?.length && !colorMorph) || color instanceof THREE.InstancedBufferAttribute)) {
      return "alpha-vertex-color";
    }
    const base = m.colorNode || m.fragmentNode ? null : m.map;
    const opacity = m.opacityNode || m.fragmentNode ? null : m.alphaMap;
    if (base && inputShape(geometry,count,base.channel ? "uv"+base.channel : "uv") !== 2) return "alpha-uv";
    if (opacity && inputShape(geometry,count,opacity.channel ? "uv"+opacity.channel : "uv") !== 2) return "alpha-uv";
    if (base && ((base as THREE.CubeTexture).isCubeTexture || !this.textures.add(base))) return "alpha-map";
    if (opacity && ((opacity as THREE.CubeTexture).isCubeTexture || !this.textures.add(opacity))) return "alpha-alphaMap";
  }

  compileMaterial(mat: Surface, geometry: THREE.BufferGeometry, count: number, object?: THREE.Object3D) {
    const entry = this.findProgram(mat, geometry, count, object), error = entry.fn && this.functions.refused.get(entry.fn.name);
    if (error) {
      entry.fn = undefined;
      entry.failure = error;
    }
    return entry;
  }

  /** Whether a slot of a material beside those of its coverage may leave out pixels. What an `outputNode` does is only
   * known if a hit can run it. */
  discardsLate(mat: Surface) {
    const programs = this.cache.get(mat)?.entries ?? [];
    return programs.some(({ result }) => result?.dropped.some(d => d.needs.includes(LATE_DISCARD))) ||
      (!!mat.outputNode && !programs.some(({ result }) => result?.used.includes("outputNode")));
  }

  private findProgram(mat: Surface, geometry: THREE.BufferGeometry, count: number, object?: THREE.Object3D) {
    let variants = this.cache.get(mat);
    if (!variants || variants.version !== mat.version || variants.displacement !== mat.displacementMap) {
      // A preview and the live draw share this decision. Geometry-dependent
      // variants still have to match their attribute layouts below.
      const { nodes, inputs } = surfaceRevision(mat, hitOptions(mat, this.visibilityOnly).surfaceFootprint);
      const entries = variants?.inputs && variants.displacement === mat.displacementMap && sameInputs(variants.inputs, inputs)
        ? variants.entries : [];
      variants = { version: mat.version, displacement: mat.displacementMap, nodes, inputs, entries };
      this.cache.set(mat, variants);
    }
    for (const entry of variants.entries) {
      if (matchesInputs(entry, geometry, count, object)) return entry;
    }
    const entry: Program = { reads: [], mesh: {} };
    if (variants.nodes) {
      try {
        const attribute = resolver(geometry,count,entry.reads);
        const mesh = (trait: MeshTrait) => entry.mesh[trait] ??= hasTrait(object, trait);
        const result = entry.result = compileNodeMaterial(mat, { hybrid: { attribute, mesh, float32Filterable: this.float32Filterable, ...hitOptions(mat,this.visibilityOnly) } });
        if (result.perObject) entry.objectKeys = new WeakMap();
        if (result.hybridSurface) entry.fn = result;
        else if ((!result.vertex && !result.shadowVertex) || result.surface || result.dropped.length) entry.failure = result.surface ? "unsupported hit attributes" : "no supported surface slot";
        if (!entry.fn || result.dropped.length) variants.inputs = undefined;
      } catch (error) {
        variants.inputs = undefined;
        entry.failure = String(error);
      }
    }
    variants.entries.push(entry);
    return entry;
  }

  get programmed() {
    let count = this.volumeRows;
    for (const info of this.seen.values()) if (info.fn) count++;
    return count;
  }

  // The parameters of an ordinary program stay in its row. Larger graphs use the
  // existing storage binding, without raising the device's binding limit.
  private parameters(props: Float32Array, values: number[]) {
    const { overflow } = this, step = inlineParameters;
    if (values.length <= step) return props.set(values,materialAt.mp);
    props.set(values.slice(0,step),materialAt.mp);
    for (let start=step,row=0;start<values.length;start+=step,row++) {
      overflow.fill(0,0,MoreParameters.size/4);
      overflow.set(values.slice(start,start+step));
      // Dynamic array indexing uses the first row plus a block offset.
      // Small literal lookups have the first three directly.
      if (row<3) props[materialAt.spill+row] = this.nextProperty;
      this.materials.set(this.nextProperty++,overflow);
    }
  }

  // The common layout is unchanged. Only a surface with additional
  // textures or storage nodes needs a row of indirect resource IDs.
  private resources(props:Float32Array, maps:number[], buffers:number[]) {
    if (maps.length<=inlineTextures && !buffers.length) return props.set(maps,materialAt.mt);
    props.set(maps.slice(0,inlineTextures),materialAt.mt);
    const extra=this.overflow;
    extra.fill(0,0,MoreResources.size/4);
    extra.set(maps.slice(inlineTextures),moreAt.textures);
    extra.set(buffers,moreAt.buffers);
    props[materialAt.spill+3]=this.nextProperty;
    this.materials.set(this.nextProperty++,extra);
  }

  /** The number of a buffer in the shaders, or -1 if there is no room for another. */
  private words(source: THREE.BufferAttribute) {
    const id=this.storage.indexOf(source);
    return id>=0 || this.storage.length>=this.buffers ? id : (this.needs.words=this.storage.push(source))-1;
  }

  private allocInfo(entry: Program, uvMask: number) {
    let info = this.infos[this.nextInfo];
    if (!info) this.infos[this.nextInfo] = info = { values: new Float32Array(hitNumbers), uv: false, uvMask, entry, needs: new Needs() };
    this.nextInfo++;
    info.values.fill(0);
    info.uv = false;
    info.uvMask = uvMask;
    info.entry = entry;
    info.needs.clear();
    info.model = info.unsupportedEnv = info.fn = info.bindingFailure = info.lights = undefined;
    return info;
  }

  private allocRecord(info: MaterialInfo) {
    const { values } = info;
    let record = this.records[this.nextRecord];
    if (!record) this.records[this.nextRecord] = record = { values, info, shadowReceiver: false, traits: 0 };
    this.nextRecord++;
    record.values = values;
    record.info = info;
    record.traits = 0;
    record.normal = record.copies = record.extra = record.attr = undefined;
    return record;
  }

  // The program with its values, textures and buffers in the properties of a material.
  private bindProgram(info: MaterialInfo, program: TSLMaterial, props: Float32Array, mat: Surface, geometry: THREE.BufferGeometry, object: THREE.Mesh,
      particles?: ParticleBatch): TSLMaterial | undefined {
    const { entry } = info;
    let fn: TSLMaterial | undefined = program;
    this.frame.material = mat;
    this.frame.object = particles?.plan.object ?? object;
    try {
      const buffers = buffersOf(fn, geometry), words = buffers.map(b => this.words(b));
      const maps = fn.textures.map(t => this.textures.add(t));
      const mask = [...maps, ...words.map(id => id + 1)].reduce((bits, slot, i) => slot ? bits : bits | (1 << i), 0);
      if (mask) {
        // A temporarily missing probe, a full texture table or too many
        // buffers should only drop slots using them. Retry the full program next frame.
        if (entry.reduced?.mask !== mask) {
          const unavailable = new Set([...fn.textures.filter((_, i) => !maps[i]), ...buffers.filter((_, i) => words[i]! < 0)]);
          const context = particles?.plan.context ?? { hybrid: { float32Filterable: this.float32Filterable, ...hitOptions(mat,this.visibilityOnly), attribute: resolver(geometry,drawInstances(object),entry.reads), mesh: trait => hasTrait(object, trait) } };
          entry.reduced = { mask, fn: compileNodeMaterial(mat, { ...context, hybrid: { ...context.hybrid, unavailable } }) };
        }
        fn = entry.reduced.fn.hybridSurface && !this.functions.refused.has(entry.reduced.fn.name) ? entry.reduced.fn : undefined;
      }
      if (fn) {
        const read = mask ? buffersOf(fn, geometry).map(b => this.words(b)) : words;
        this.parameters(props,fn.params(this.frame));
        this.resources(props,mask ? fn.textures.map(t => this.textures.add(t)) : maps,read);
        info.needs.words = Math.max(0, ...read.map(id => id + 1));
      }
      return fn;
    } catch (error) {
      info.bindingFailure = failureMessage("material bindings", error);
    }
  }

  private material(mat: Surface, geometry: THREE.BufferGeometry, object: THREE.Mesh, particles?: ParticleBatch,
      program?: Program): MaterialInfo {
    const result = particles?.plan.program;
    let entry: Program;
    if (result) {
      entry = { reads: [], mesh: {}, result, fn: result.surface ? result : undefined };
    } else {
      // CPU conversion can change the layout. A vertex callback can even
      // replace an attribute in place, leaving the attributes object intact.
      // Revalidate declared inputs through the same cache as classification.
      const current = program && this.cache.get(mat);
      entry = program && current?.version === mat.version && current.displacement === mat.displacementMap &&
        current.entries.includes(program) &&
        (!program.reads.length || matchesInputs(program, geometry, drawInstances(object), object))
        ? program : this.compileMaterial(mat, geometry, drawInstances(object), object);
    }
    let key: object = particles ?? entry;
    if (entry.objectKeys) {
      let objectKey = entry.objectKeys.get(object);
      if (!objectKey) {
        objectKey = {};
        entry.objectKeys.set(object, objectKey);
      }
      key = objectKey;
    }
    const cached = this.seen.get(key);
    if (cached) return cached;
    const index = this.nextProperty++;
    const uvMask = mapChannels(mat);
    const props = this.properties;
    props.fill(0);
    const cutout = hasCutout(mat) || entry.fn?.discards;
    const coverage = nodeCoverage(mat) || entry.fn?.discards;
    // Tested in candidate space even for shadow-only views without a shading program.
    const spatial = (mat.alphaHash ? hitFlags.alphaHash : 0) | (mat.wireframe && !particles ? hitFlags.wireframe : 0) |
      (mat.alphaToCoverage && !mat.transparent && !mat.alphaTest && !mat.alphaTestNode ? hitFlags.alphaToCoverage : 0);
    const customBlend = customBlendCode(mat);
    const tests = (spatial ? traits.spatialCoverage : 0) | (customBlend !== undefined ? traits.customBlending : 0);
    this.needs.traits |= tests;
    const replacesAlpha = mat.opacityNode || mat.fragmentNode || (mat.outputNode && !cutout && !entry.fn?.afterLighting && entry.fn?.used.includes("outputNode"));
    const alpha = (cutout || mat.transparent || customBlend !== undefined || mat instanceof THREE.PointsMaterial) && !replacesAlpha ? this.textures.add(mat.alphaMap) : 0;
    props[materialAt.opacity] = replacesAlpha ? 1 : mat.opacity ?? 1;
    props[materialAt.alphaTest] = mat.alphaTest ?? 0;
    props[materialAt.alphaMap] = alpha;
    if (this.visibilityOnly && !coverage && !mat.maskShadowNode && !mat.castShadowNode) {
      const info = this.allocInfo(entry, uvMask), row = info.values;
      if (mat.color) mat.color.toArray(row, hitAt.color);
      row[layerAt.blend] = customBlend ?? 0;
      row[hitAt.map] = (cutout || mat.transparent || customBlend !== undefined) ? this.textures.add(mat.map) : 0;
      row[hitAt.corners] = placeOf(0, true);
      row[hitAt.material] = index;
      row[hitAt.flags] = spatial;
      this.materials.set(index, props);
      info.uv = !!(row[hitAt.map] || alpha);
      info.needs.traits = tests;
      this.seen.set(key, info);
      return info;
    }
    const info = this.allocInfo(entry, uvMask), row = info.values, { needs } = info;
    const fn = info.fn = entry.fn && this.bindProgram(info, entry.fn, props, mat, geometry, object, particles);
    let model = hitModel(mat,fn);
    const selected = model === "fallback" && !this.visibilityOnly && hitModel(mat,fn,true) !== "fallback"
      ? this.selection.select(mat,this.frame) : undefined;
    if (selected !== undefined) model = hitModel(mat,fn,true);
    const unlit = model === "unlit";
    const e = unlit ? mat.color : mat.emissive;
    // Without its nodes it is black. Its field is mostly white, which would light the scene.
    const dark = unlit && !fn && !!entry.result && this.functions.refused.has(entry.result.name);
    const power = dark ? 0 : unlit ? 1 : (mat.emissiveIntensity ?? 1);
    const emissionNode = fn?.shown || fn?.used.includes("emissiveNode");
    if (this.emissions && e && !emissionNode && !(unlit && fn?.used.includes("colorNode"))) {
      this.emissions.recordSource(mat.id, e, power, unlit ? mat.map : mat.emissiveMap);
    }
    // Values outside [0,1] read an explicit color attribute without the
    // implicit material.vertexColors multiplication. >0.5 still means unlit.
    const explicit = fn?.vertexColors && !mat.vertexColors;
    const mode = unlit ? (explicit ? 2 : 1) : (explicit ? -1 : 0);
    storeVec3(row, hitAt.color, mat.color?.r ?? 1, mat.color?.g ?? 1, mat.color?.b ?? 1);
    row[hitAt.metalness] = unlit ? 1 : mat.metalness ?? 0;
    if (emissionNode) storeVec3(row, hitAt.emissive, 1, 1, 1);
    else storeVec3(row, hitAt.emissive, (e?.r ?? 0) * power, (e?.g ?? 0) * power, (e?.b ?? 0) * power);
    row[hitAt.program] = fn ? this.functions.use(fn) : 0;
    row[hitAt.flatShading] = mat.flatShading ? 1 : 0;
    row[hitAt.roughness] = mat.roughness ?? 1;
    row[hitAt.unlit] = mode;
    row[hitAt.map] = this.textures.add(fn?.shown || fn?.rgbFallback || fn?.used.includes("colorNode") ? null : mat.map);
    row[hitAt.emissiveMap] = this.textures.add(emissionNode ? null : mat.emissiveMap);
    row[hitAt.roughnessMap] = this.textures.add(fn?.used.includes("roughnessNode") ? null : mat.roughnessMap);
    row[hitAt.metalnessMap] = this.textures.add(fn?.used.includes("metalnessNode") ? null : mat.metalnessMap);
    row[hitAt.corners] = placeOf(0, true);
    row[hitAt.material] = index;
    row[hitAt.transmission] = fn?.used.includes("transmissionNode") ? 1 : mat.transmission ?? 0;
    row[hitAt.ior] = Math.max(1.0001, mat.ior ?? 1.5);
    // colorNode replaces the base map on visible surfaces. Three's shadow
    // override still multiplies map.a and colorNode.a. A negative base slot
    // is ignored by mapAt except for the explicit shadow lookup.
    if (fn?.rgbFallback || fn?.used.includes("colorNode")) {
      if (!unlit && !fn.rgbFallback) storeVec3(row, hitAt.color, 1, 1, 1);
      if (mat.map && (coverage || mat.maskShadowNode || mat.castShadowNode)) {
        row[hitAt.map] = -Math.max(0,this.textures.add(mat.map));
      }
    }
    if (fn?.ownColor) storeVec3(row, unlit ? hitAt.emissive : hitAt.color, 1, 1, 1);
    if (customBlend !== undefined) row[layerAt.blend] = customBlend;
    let flags = spatial;
    if (fn && (coverage || particles || (fn.ownColor && (mat.transparent || customBlend !== undefined)))) flags |= hitFlags.coverage;
    if (fn?.used.includes("maskShadowNode")) flags |= hitFlags.maskShadowNode;
    if (fn?.used.includes("castShadowNode")) {
      flags |= hitFlags.castShadowNode;
      if ((this.frame.renderer as THREE.WebGPURenderer).shadowMap.transmitted) flags |= hitFlags.tintsShadow;
    }
    if (transmits(mat)) {
      if (mat.transparent) flags |= hitFlags.blends;
      if (mat.thickness > 0 || fn?.used.includes("thicknessNode")) flags |= hitFlags.thick;
    }
    props[materialAt.normalScale] = mat.normalScale?.x ?? 1;
    props[materialAt.normalScale + 1] = mat.normalScale?.y ?? 1;
    props[materialAt.normalMap] = fn?.used.includes("normalNode") ? 0 : this.textures.add(mat.normalMap);
    props[materialAt.specularIntensity] = mat.specularIntensity ?? 1;
    storeVec3(props, materialAt.attenuationColor, mat.attenuationColor?.r ?? 1, mat.attenuationColor?.g ?? 1, mat.attenuationColor?.b ?? 1);
    props[materialAt.attenuationDistance] = Number.isFinite(mat.attenuationDistance) ? mat.attenuationDistance : 0;
    const ownNode = !!fn?.used.includes("envNode"), ownEnv = this.visibilityOnly ? undefined :
      environmentBlock(mat, model, ownNode, this.frame.renderer as THREE.WebGPURenderer, this.frame.scene, this.textures, this.overflow);
    if (ownEnv) {
      props[materialAt.environment] = this.nextProperty;
      this.materials.set(this.nextProperty++, this.overflow);
      needs.physical = environments;
    }
    const masksEnv = !!ownEnv && !!this.overflow[environmentAt.specularMap], unsupportedEnv = info.unsupportedEnv = !this.visibilityOnly && ownEnv === false;
    props[materialAt.clearcoat] = mat.clearcoat ?? 0;
    props[materialAt.clearcoatRoughness] = mat.clearcoatRoughness ?? 0;
    props[materialAt.clearcoatMap] = fn?.used.includes("clearcoatNode") ? 0 : this.textures.add(mat.clearcoatMap);
    props[materialAt.clearcoatRoughnessMap] = fn?.used.includes("clearcoatRoughnessNode") ? 0 : this.textures.add(mat.clearcoatRoughnessMap);
    const features = physicalProperties(mat, props, this.textures, fn?.used);
    needs.traits = tests;
    needs.maps = surfaceMapMask(row, props);
    needs.physical |= features | modelProperties(model,mat,props,this.textures);
    this.needs.physical |= needs.physical;
    this.needs.maps |= needs.maps;
    this.materials.set(index, props);
    // A reduced program can need different interpolants. The tangent
    // frame is reconstructed from the same corner UVs.
    info.uv = !!(physicalCoordinates(mat, features, fn?.used) || (model==="phong" && props[materialAt.modelMap]) || masksEnv || alpha ||
      row[hitAt.map] || row[hitAt.emissiveMap] || row[hitAt.roughnessMap] || row[hitAt.metalnessMap] ||
      props[materialAt.normalMap] || props[materialAt.clearcoatMap] || props[materialAt.clearcoatRoughnessMap] ||
      fn?.inputs.uv || fn?.inputs.tangentFrame);
    const lit = !this.visibilityOnly && !unlit && model !== "matcap" && model !== "normal";
    const lights = info.lights = lit ? this.materialLights(mat, selected ?? mat.lightsNode) : undefined;
    if (lights) flags |= lights.offset << lightListShift;
    row[hitAt.flags] = flags;
    const missingMap = !this.visibilityOnly && !props[materialAt.modelMap] && (model === "toon" || modelMap(model,mat));
    if ((!fn && (entry.failure || entry.fn)) || (!this.visibilityOnly && model === "fallback")) this.dropped++;
    else if (lights?.missing.length || lights?.area || fn?.dropped.length || fn?.approximations.length || result?.dropped.length || missingMap || unsupportedEnv) this.partial++;
    else if (lit && !lights) this.sceneLit++;
    if (!this.visibilityOnly) info.model = model;
    this.seen.set(key, info);
    return info;
  }

  // Geometry records may move during compaction. Only write their final
  // addresses into the instance rows after the complete view is known.
  // Without `drawn` there are records for all of the geometry.
  reserve(material: THREE.Material, geometry: THREE.BufferGeometry, object: THREE.Mesh, section?: SelectedSection,
      particles?: ParticleBatch, copies=1, colorMorph=false, source=geometry, drawn?: DrawRange): HitRecord {
    const mat = material as Surface;
    const decal = section?.decal, layer = section?.layer;
    const info = this.material(mat, geometry, object, particles, section?.program);
    const tangentChannel = (mat.normalMap ?? mat.clearcoatNormalMap ?? mat.anisotropyMap)?.channel;
    const { values, uv, uvMask, fn } = info, record = this.allocRecord(info);
    record.shadowReceiver = object.receiveShadow;
    if (particles) {
      record.traits = traits.particles;
      const normal = this.normals.particles(geometry,particles.count*particles.stride);
      particles.block = normal;
      // The UV and the index of an analytic quad come from the hardware primitive ID.
      values[particleAt.stride] = placeOf(particles.stride, true);
      let kind = particles.plan.line ? particleFlags.line : particles.plan.object instanceof THREE.Points ? particleFlags.points : 0;
      if (fn?.inputs.particleDepth) {
        record.traits |= traits.soft;
        kind |= particleFlags.soft;
      }
      if (fn) this.coverageSlots.add(values[hitAt.program]);
      if (particles.corners) {
        // For translated copies, the prototype needs only one set of UVs
        // and normals. The per-copy record holds its pivot and attributes.
        const g = particles.plan.geometry;
        kind |= particles.stride << particleStrideShift;
        values[particleAt.triangles] = particles.corners/3;
        record.normal = this.normals.add(g);
        record.copies = normal;
        if (g.hasAttribute("uv")) record.attr = this.corners.add(g,true,false,tangentChannel);
      } else {
        record.normal = normal;
        if (usesObject(fn)) kind |= particleFlags.object;
      }
      values[particleAt.kind] = kind;
      if (record.attr) record.traits |= traits.corners;
      this.needs.traits |= record.traits;
      return record;
    }
    // The input attributes and indices are shared even when the pose is not.
    // UV tangents, edge metrics and morphed colors are rewritten by compute
    // and need their own hit records.
    const extra = record.extra = this.attributes.add(source, fn?.attributes, uvMask, drawn);
    const corners = copies===1 && !uv && !mat.wireframe && !colorMorph && geometry.index === source.index ? source : geometry;
    if (extra) record.traits |= traits.attributes | (uvMask ? traits.channels : 0);
    if (decal && fn) this.functions.use(fn,true);
    const flags = values[hitAt.flags];
    const clipped = !!(flags & shadowPrograms) && !decal && (hasCutout(material) || fn?.discards || !transmits(material) || !!(flags & hitFlags.tintsShadow));
    if (clipped) {
      this.coverageSlots.add(values[hitAt.program]);
      if (!layer) record.traits |= traits.solidCoverage;
    }
    const tint = material.vertexColors || values[hitAt.unlit] < 0 || values[hitAt.unlit] > 1;
    if (!this.visibilityOnly || clipped || mat.wireframe) record.normal = this.normals.add(geometry,copies,drawn);
    if (uv || tint || mat.wireframe) record.attr = this.corners.add(corners, uv, tint, tangentChannel, !!mat.wireframe,copies,colorMorph && material.vertexColors,drawn);
    if (record.attr) record.traits |= traits.corners;
    this.needs.traits |= record.traits;
    return record;
  }

  /** The record of a geometry whose material and attributes are those of another one. `known`: what it had last. */
  like(record: HitRecord, geometry: THREE.BufferGeometry, known?: HitRecord): HitRecord {
    const { normal, attr } = record;
    const like = known ?? { ...record, normal: undefined, attr: undefined };
    like.values = record.values;
    like.info = record.info;
    like.shadowReceiver = record.shadowReceiver;
    like.traits = record.traits;
    like.normal = !normal ? undefined : like.normal && this.normals.keep(like.normal) ? like.normal : this.normals.add(geometry);
    like.attr = !attr ? undefined
      : like.attr && like.attr.textured === attr.textured && like.attr.colored === attr.colored && this.corners.keep(like.attr) ? like.attr
      : this.corners.add(geometry, attr.textured, attr.colored);
    return like;
  }

  describe(inspector: HybridInspector, row: HybridDraw, material: THREE.Material, geometry: THREE.BufferGeometry, info: MaterialInfo) {
    const mat = material as Surface;
    if (this.visibilityOnly && !info.fn?.discards && !nodeCoverage(mat) && !mat.maskShadowNode && !mat.castShadowNode) return;
    const cached = info.entry;
    const applied = !!info?.values[hitAt.program];
    const notes: HybridIssue[] = [];
    const model = info.model;
    if (model) row.hitModel = model;
    if (model === "fallback") {
      const failure = this.selection.failure(material);
      notes.push(problem("material-model", material.type, failure ? [failure] : undefined));
    }
    if (model === "toon" && !modelMap("toon",material)) {
      notes.push(problem("toon-step","gradientMap",["fwidth"]));
    }
    if (model && !info.lights && this.lightLists?.sceneMissing.length && model !== "unlit" && model !== "matcap" && model !== "normal") {
      notes.push(problem("scene-light","lights",this.lightLists.sceneMissing.slice()));
    }
    if ((info.lights?.area ?? (!info.lights && this.lightLists?.sceneArea)) &&
        model && model !== "unlit" && model !== "matcap" && model !== "normal") {
      notes.push(problem("area-light",info.lights ? "lightsNode" : "lights"));
    }
    if (info.lights?.offset) row.compiled.push("lightsNode");
    if (info.lights?.missing.length) notes.push(problem("node","lightsNode",info.lights.missing));
    if (cached?.failure || (cached?.fn && !applied)) {
      notes.push(problem("node-fallback", undefined, [info.bindingFailure ?? cached.failure ?? "uniform or texture unavailable"]));
    }
    const check = (t: THREE.Texture | null | undefined, slot: string) => {
      if (!t) return;
      const status = this.textures.status(t);
      if (status === "packed-texture") row.packedTextures.push(slot);
      else if (status) notes.push(problem(status, slot, [t.name || t.type.toString()]));
    };
    for (const slot of ["map","alphaMap","normalMap","emissiveMap","metalnessMap","roughnessMap",
        "clearcoatMap","clearcoatRoughnessMap", ...physicalMaps] as const) check(mat[slot], slot);
    if (model==="phong" || model==="toon" || model==="matcap") {
      const texture = modelMap(model,material);
      const slot = modelMapNames[model];
      if ((texture as THREE.CubeTexture)?.isCubeTexture) notes.push(problem("texture",slot,["2D"]));
      else check(texture,slot);
    }
    cached?.result?.textures.forEach((t,i) => check(t, "texture[" + i + "]"));
    if (info.uv && !info.uvMask && !geometry.hasAttribute("uv")) notes.push(problem("texture", "uv", ["missing uv0"]));
    for (let k=1;k<=3;k++) if ((info.uvMask & (1<<k)) && inputShape(geometry,1,"uv"+k) !== 2) {
      notes.push(problem("texture","uv"+k,["missing uv"+k+"; using uv0"]));
    }
    if (info.unsupportedEnv) {
      notes.push(problem("material-feature",info.fn?.used.includes("envNode") ? "envNode" : "envMap"));
    } else if (mat.envMap && mat.envMap === this.frame.scene?.environment && skyRatio(mat, this.frame.scene) !== 1) {
      notes.push(problem("material-feature", "envMap"));
    }
    const current = info.fn ?? cached?.result;
    inspector.shade(row, current, applied, notes);
    const placing = mat.vertexNode ? "vertexNode" : "positionNode";
    if (cached?.result?.vertex && !row.compiled.includes(placing)) row.compiled.push(placing);
  }

  layout(limit: number) {
    // A probed slot can be discarded or only used by the full lighting
    // pass. Auto layouts only contain resources reachable by this entry.
    if (this.storage.length && !this.functions.usesStorage(this.visibilityOnly ? this.coverageSlots : undefined)) {
      this.storage.length = this.needs.words = 0;
    }
    // Only soft particles ask what else is in front of them.
    if (!this.needs.has(traits.soft)) this.needs.traits &= ~traits.solidCandidates;
    this.normals.layout(limit);
    this.corners.layout(limit);
    this.attributes.layout(limit);
  }

  surface({ values, normal, attr, extra, copies, shadowReceiver }: HitRecord, firstTriangle = 0, decal?: Decal, side = 0, layer?: BlendLayer, copyOffset=0) {
    const row = this.next;
    row.set(values);
    if (shadowReceiver) row[hitAt.flags] |= hitFlags.receivesShadow;
    if (copies) row[hitAt.attributes] = placeOf(copies.offset, true);
    if (extra) { row[hitAt.attributes] = placeOf(1 + extra.offset); row[hitAt.firstTriangle] = firstTriangle - extra.first; }
    row[hitAt.normals] = placeOf(normal ? normal.offset + firstTriangle - normal.first + copyOffset : 0);
    if (decal) {
      // Projected hits have neither a motion identity nor glass optics.
      row[decalAt.order] = decal.order;
      row[decalAt.depth] = -decal.depth;
      row[decalAt.facing] = decal.minNormalDot + 2 * side;
    }
    if (layer === "custom") row[layerAt.blend] += side;
    else if (layer) row[layerAt.blend] = blendModes[layer] + side;
    if (attr) {
      // The mark and the sign tag all three layouts without losing the zero offset.
      const offset = attr.offset + (firstTriangle-attr.first+copyOffset) * attr.stride;
      row[hitAt.corners] = placeOf(offset, !attr.textured);
      if (attr.colored) row[hitAt.material] = -1 - row[hitAt.material];
    }
    return row;
  }

  retain(slot: number) { this.rows.retain(slot); }

  // A marked normal offset points at groupMaterials. A zero stride
  // indexes by geometry. Full copies index by primitive, with a negative
  // stride when a single row can describe all their per-copy offsets.
  startGroup(slot: number, trianglesPerCopy = 0, shared = false) {
    this.pointer[groupAt.first] = placeOf(this.parts, true);
    this.pointer[groupAt.triangles] = shared ? -trianglesPerCopy : trianglesPerCopy;
    this.rows.set(slot, this.pointer);
  }

  /** After `startGroup`, for sections with triangles of several records: `runs` has for each section the number of its first
   * record and how many triangles a record has. The records follow. */
  addRuns(runs: Uint32Array) {
    const first = this.parts + runs.length / 2;
    for (let i = 0; i < runs.length; i += 2) {
      this.pointer[groupAt.first] = placeOf(first + runs[i], true);
      this.pointer[groupAt.triangles] = runs[i + 1];
      this.groups.set(this.parts++, this.pointer);
    }
  }

  /** Where the next record of a group goes. */
  get groupRow() { return this.parts; }

  /** The next records of a group are there from the last frame. */
  retainGroup(count: number) {
    this.parts += count;
    this.groups.retain(this.parts - 1);
  }

  add(surface: Float32Array, slot: number, tint?: THREE.InstancedBufferAttribute, index = 0, id = 0, group = false) {
    const row = tint || id || index ? this.tinted : surface;
    if (row !== surface) row.set(surface);
    if (!isMarked(row[hitAt.attributes])) row[hitAt.copy] = index;
    // Only the sign is needed for flat shading. For hit reuse its magnitude
    // identifies the exact same instance in the motion table.
    if (id) row[hitAt.flatShading] = surface[hitAt.flatShading] ? id : -id;
    if (tint) {
      const unlit = row[hitAt.unlit] > 0.5, rgb = unlit ? hitAt.emissive : hitAt.color;
      row[rgb] *= tint.getX(index);
      row[rgb + 1] *= tint.getY(index);
      row[rgb + 2] *= tint.getZ(index);
      // How opaque a point or an object of a batch is stands with the index of refraction (`instanceOpacity`), so
      // the material needs no copy. A point is unlit and has no such index.
      const alpha = tint.itemSize === 4 && unlit && row[layerAt.blend] >= 2 ? tint.getW(index) : (tint as ObjectColors).alphas?.[index] ?? 1;
      if (alpha !== 1 && row[decalAt.depth] >= 0)
        row[hitAt.ior] = unlit ? -1 - alpha : -4 * Math.round(1023 * THREE.MathUtils.clamp(alpha, 0, 1)) - THREE.MathUtils.clamp(row[hitAt.ior], 1, 3.9);
    }
    if (group) this.groups.set(this.parts++, row);
    else this.rows.set(slot, row);
  }

  get maxBytes() {
    let size = Math.max(this.rows.bytes, this.lightLists?.rows.extent ?? 0, this.groups.bytes, this.materials.bytes, this.normals.bytes, this.corners.bytes, this.attributes.bytes);
    for (const a of this.storage) size=Math.max(size,a.count*(a.itemSize===3?4:a.itemSize)*4);
    return size;
  }

  // A particle dispatch writes both geometry and hit records before BLAS.
  // Allocate the common table once and leave GPU-only ranges untouched.
  prepareParticles(device: GPUDevice) {
    const before = this.normals.buffer;
    this.gpuNormals = this.normals.upload(device);
    if (before !== this.normals.buffer) this.version++;
    return this.normals.buffer!;
  }


  upload(device: GPUDevice) {
    this.uploadBytes = 0;
    // Borrow the buffer created by Three, never copy it through JS or own
    // its lifetime. Its contents can change while the binding stays valid.
    if (this.bindings.length!==this.storage.length) this.version++;
    this.bindings.length=this.storage.length;
    for (let k=0;k<this.storage.length;k++) {
      const source=this.storage[k]!;
      const gpu = attributeBuffer(this.renderer, source, 3);
      if (this.bindings[k]!==gpu) { this.version++; this.bindings[k]=gpu; }
    }
    const pool = this.clusters?.buffers?.[0];
    if (pool !== this.pool) { this.version++; this.pool = pool; }
    if (!this.hits) return 0;
    const { rows, groups, materials, normals, corners, textures, attributes } = this;
    const lists = this.lightLists;
    const before = lists?.rows.buffer;
    const a = rows.buffer, b = materials.buffer, c = normals.buffer, d = corners.buffer, e = groups.buffer, f = attributes.buffer;
    const lightBytes = lists?.upload(device) ?? 0;
    this.uploadBytes = lightBytes + rows.upload(device) + materials.upload(device) + textures.upload() +
      corners.upload(device) + attributes.upload(device) + (this.parts ? groups.upload(device) : 0);
    const bytes = this.visibilityOnly && !this.coverageSlots.size && !normals.bytes ? 0 : this.gpuNormals ?? normals.upload(device);
    if (before !== lists?.rows.buffer || a !== rows.buffer || b !== materials.buffer || c !== normals.buffer ||
        d !== corners.buffer || e !== groups.buffer || f !== attributes.buffer) this.version++;
    return bytes;
  }

  updateLights(graph: RenderGraph) {
    this.lightLists?.updateGrid(graph);
  }

  /** Adds to what the view asks of the shader (`traits`). */
  ask(bits: number) { this.needs.traits |= bits; }

  /** Whether something without an instance is among these slots: it cannot stay out of the way of the rays. */
  isGlobal(slots: ReadonlySet<number>) {
    for (const slot of slots) if (this.lightSlots.has(slot) || this.volumeSlots.has(slot)) return true;
    return false;
  }

  /** What the view is to have: a shader that is there, or one for all that it asks for, and what `also` has. */
  aim(ready?: HitShader, also?: Readonly<Needs>) {
    this.ready = ready;
    this.shape = ready?.needs ?? this.needs;
    if (ready || !also) return;
    this.shape = this.wider;
    this.wider.clear();
    this.wider.add(this.needs);
    this.wider.add(also);
  }

  get slots() { return this.rows.bytes / HitRow.size; }
  get dispersive() { return !!(this.shape.physical & spectral); }

  // Code generation needs the table layout, never a BLAS, upload or draw.
  assemble(diffuseBounces = 1, reflectionBounces = 1, chooseBinning?: (recommended: boolean) => boolean) {
    this.assembled = [diffuseBounces, reflectionBounces];
    this.materialBinning = false;
    const { textures, ready, shape, functions, coverageSlots, lightSlots, volumeSlots } = this;
    if (!this.hits) {
      this.shader = ready ?? new HitShader("", shape, { key: "", programs: [] }, noSlots, noSlots);
      this.shaderKey = "";
      return;
    }
    // Texture allocation also runs when probing a node that can still fail.
    // An inferred pipeline layout only binds 3D views for reachable programs.
    if (textures.own.length && !functions.usesFields(this.visibilityOnly ? coverageSlots : undefined)) {
      textures.discardFields();
    }
    const mediumLayout = Math.min(2,this.media.count);
    const reflected = diffuseBounces > 1 && reflectionBounces > 1;
    if (!ready) functions.finish();
    if (chooseBinning && !this.visibilityOnly)
      // With the radiance cache most rays need no shading, and the others would hold them up. Without it every hit is
      // shaded, which only pays off apart if the materials have programs.
      this.materialBinning = chooseBinning(this.sharesRadiance || (ready ?? functions).size > 0);
    const layout = [Number(this.visibilityOnly), this.reflectionKey, this.lightWriter.finiteLightSpecular, this.materialBinning, diffuseBounces, reflected,
      this.sharesRadiance, textures.bindings, !!textures.packed, textures.cubes,
      textures.own.map(({ type, levels }) => type === "texture_3d<f32>" ? levels : type + levels).join("/"),
      this.media.fog, mediumLayout, listed(volumeSlots)].join();
    const shader = ready ?? new HitShader(layout, shape, functions, coverageSlots, lightSlots), { written } = this;
    // (In a view with other textures or volumes this is not the key of a shader that is there.)
    this.shaderKey = layout + "|" + shader.content;
    this.shader = ready ?? (written?.layout === layout && written.content === shader.content ? written : undefined);
    if (this.shader) return;
    this.shader = this.written = shader;
    const has = (trait: number) => shape.has(trait), { physical: physicalFlags, maps } = shape, { programs } = shader;
    const corners = has(traits.corners), extra = has(traits.attributes), particles = has(traits.particles), fades = has(traits.fades);
    const channels = has(traits.channels), candidates = has(traits.candidates), layers = has(traits.layers), soft = has(traits.soft);
    const clusters = has(traits.clusters);
    const groups: Groups = has(traits.groups) && (has(traits.runs) ? "runs" : true);
    // Programs ask by themselves what a pixel covers of uv1 to uv3. (Some may belong to meshes out of view.)
    const code = programs.flatMap(fn => [fn.code, fn.helpers, fn.afterLighting, fn.directLighting]).join("\n");
    const sides = channels || code.includes("attributePixel("), tints = /\brayTint\b/.test(code);
    const tables = tablesWGSL(code, textures.bindings, !!textures.packed, textures.cubes, textures.own, corners, groups, extra, channels, sides, fades, clusters);
    const inputs = (programs: readonly { helpers: string }[]) => storageWGSL(shape.words) + inputsWGSL(
      programs.map(fn => fn.helpers).join("\n"), corners, physicalFlags, extra, particles, maps, fades, channels, sides, tints, clusters);
    const masked = programs.filter(fn => coverageSlots.has(fn.slot));
    const custom = coverageSlots.size > 0;
    // Tinted shadows consume RGB too. The visibility-only entry has no
    // full surface stage to keep color-only resource bindings reachable.
    const tinted = has(traits.tintedShadows), alphaOnly = !tinted && !this.visibilityOnly;
    const test = candidates ? (custom ? shadeWGSL("candidateSurface",functions.cases(false,coverageSlots,alphaOnly)) : "") +
      coverageWGSL({corners, layers:layers || tinted, custom, particles, solidCoverage:has(traits.solidCoverage),
        spatial:has(traits.spatialCoverage), customBlending:has(traits.customBlending), fades, channels, clusters}) : "";
    shader.coverage = test && tables + (custom || particles ? inputs(masked) : "") + test;
    if (this.visibilityOnly) return;
    const pictures = has(traits.lampPictures);
    if (pictures) shader.pictures = (test ? "" : tables) + lampPicturesWGSL;
    const path: PathLayout = {
      surfaces: functions.cases(false), decalSurfaces: functions.cases(true), volumes: functions.cases(false,volumeSlots),
      lights: functions.cases(false,lightSlots), directs: physicalFlags & directLighting ? functions.directCases() : "", outputs: functions.outputCases(), pictures,
      reflection: this.reflection, candidates, solidCandidates: has(traits.solidCandidates),
      decals: has(traits.decals), layers, particles, soft, fades, physicalFlags, sceneFog: this.media.fog, localMedia: mediumLayout,
      finiteLightSpecular: this.lightWriter.finiteLightSpecular, sharesRadiance: this.sharesRadiance, bounces: diffuseBounces, reflected,
    };
    const common = tables + inputs(programs);
    shader.paths = (use, queued, solid) => solid
      ? common + pathsWGSL({ ...path, candidates: "solid", layers: false, decals: false, soft: false }, use, queued)
      : common + test + pathsWGSL(path, use, queued);
  }

  /** For a view that does not compile. Finds the programs to blame and assembles it without them. */
  leaveOut(errorOf: () => string | null) {
    const { assembled, materialBinning } = this, assemble = () => this.assemble(...assembled, () => materialBinning);
    const found = this.functions.refuse(() => { assemble(); return errorOf(); });
    assemble();
    return found;
  }

  /** The number of storage buffers a trace reads. */
  get storageBuffers() {
    return Object.keys(this.tables()).length + Number(this.hits && !!this.textures.count);
  }

  private get hits() {
    return !this.visibilityOnly || this.shape.has(traits.candidates);
  }

  private tables(): Record<string, GPUBuffer | undefined> {
    const { shape, ready, rows: { buffer } } = this;
    // The view may have nothing for some of what its shader can read.
    return this.hits ? {
      materials: buffer,
      properties: this.materials.buffer,
      ...(!this.visibilityOnly || (ready ? ready.masks : this.coverageSlots).size || shape.has(traits.particles)) && { triangles: this.normals.buffer ?? buffer },
      ...shape.has(traits.groups) && { groupMaterials: this.groups.buffer ?? buffer },
      ...shape.has(traits.corners) && { corners: this.corners.buffer ?? buffer },
      ...shape.has(traits.attributes) && { interpolants: this.attributes.buffer ?? buffer },
      // (Until the first mesh of them is there nothing reads them.)
      ...shape.has(traits.clusters) && { clusterVertices: this.clusters?.buffers?.[0] ?? buffer, clusterTriangles: this.clusters?.buffers?.[1] ?? buffer },
      ...this.lightLists && { lightRows: this.lightLists.rows.buffer },
      ...Object.fromEntries(Array.from({ length: shape.words }, (_, k) => [`rtWords${k}`, this.bindings[k] ?? buffer])),
    } : {};
  }

  /** What a ray reads at its hits, by the names in the shader. */
  inputs(): Resources {
    return this.hits ? { ...this.tables(), ...this.textures.resources() } : {};
  }

  dispose() {
    this.storage.length = this.bindings.length = 0;
    this.emissions = undefined;
    this.textures.dispose();
    this.rows.buffer?.destroy();
    this.lightLists?.rows.buffer?.destroy();
    this.lightTerms.clear();
    this.selection.begin();
    this.groups.buffer?.destroy();
    this.materials.buffer?.destroy();
    this.normals.dispose();
    this.corners.dispose();
    this.attributes.dispose();
    this.seen.clear();
    this.infos.length = this.records.length = 0;
    this.lightProps = undefined;
    this.frame.camera = this.frame.scene = this.frame.material = this.frame.object = null;
  }
}
