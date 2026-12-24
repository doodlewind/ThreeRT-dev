// One secondary material table, indexed by stable TLAS slots. Shared shader
// types, tangent normals and BSDF math come from the native GPU library.
import * as THREE from "three/webgpu";
import { gradientWGSL } from "./hybrid-environment.ts";
import { SkyMap } from "./hybrid-occlusion.ts";
import { compileNodeMaterial, type TSLMaterial } from "./tsl.ts";
import { directLighting, hitModel, modelFunctions, modelLighting, modelMap, modelMapNames, modelProperties, type HitModel } from "./hybrid-models.ts";
import type { NodeMaterialFrame } from "./types.ts";
import { gatherWGSL } from "./hybrid-radiance.ts";
import { reflectionWGSL, screenLightWGSL, type ReflectionMode } from "./hybrid-reflections.ts";
import { decalsWGSL, type Decal } from "./hybrid-decals.ts";
import { fieldsWGSL } from "./hybrid-fields.ts";
import { customBlendCode } from "./hybrid-blend.ts";
import { coverageWGSL, traceQuery, softParticleGap } from "./hybrid-alpha.ts";
import { transmits, nodeCoverage, cutout as hasCutout, type BlendLayer } from "./hybrid-sections.ts";
import { failureMessage, problem, type HybridDraw, type HybridInspector, type HybridIssue } from "./hybrid-diagnostics.ts";
import { physicalFields, physicalLighting, physicalMaps, physicalProperties, propertyFloats, indirectLighting, spectral, storeVec4 } from "./hybrid-physical.ts";
import { HitAttributes, attributesWGSL, channelsWGSL, drawInstances, resolver, inputShape, type Dependency } from "./hybrid-attributes.ts";
import { SurfaceDispatch, SurfacePrograms } from "./hybrid-programs.ts";
import { sameInputs, surfaceRevision } from "./hybrid-material-cache.ts";
import { HitMedia, mediaWGSL, volumeCapacity } from "./hybrid-media.ts";
import { lightWalkWGSL } from "./hybrid-light-grid.ts";
import { compileVolume, localFalloff, volumeShape } from "./hybrid-volumes.ts";
import { inputsWGSL, storageBinding, storageWGSL, surfaceMapMask } from "./hybrid-inputs.ts";
import type { ParticleBatch } from "./hybrid-particles.ts";
import { hitQueueWGSL } from "./hybrid-hit-queue-wgsl.ts";
import { hitRowsWGSL } from "./hybrid-hit-rows.ts";
import { HitNormals } from "./hybrid-normals.ts";
import type { EmissionHistory } from "./hybrid-light-history.ts";
import { emitterSampling } from "./hybrid-emitter-sampling.ts";
import { diskWGSL } from "./hybrid-highlights.ts";
import { LightWriter, MaterialLights, ShadowLayers, lightListsWGSL, type LightResult } from "./hybrid-lights.ts";
import { attributeBuffer } from "./three-compat.ts";
import { LightingSelection, RegisteredLights } from "./hybrid-node-lights.ts";
import { HitTextures, HitCorners, mapSamplerBinding, Rows } from "./hybrid-surface.ts";

type Surface = THREE.MeshPhysicalNodeMaterial;
type Program = {
  reads: Dependency[];
  objectKeys?: WeakMap<THREE.Object3D,object>; fn?: TSLMaterial; result?: TSLMaterial; failure?: string;
  reduced?: { mask: number; fn: TSLMaterial };
};

function matchesInputs(entry: Program, geometry: THREE.BufferGeometry, count: number) {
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
  values: Float32Array;
  uv: boolean;
  uvMask: number;
  entry: Program;
  fn?: TSLMaterial;
  bindingFailure?: string;
  lights?: ReturnType<MaterialLights["add"]>;
};
const instanceFloats = 24;
const layerBase: Record<Exclude<BlendLayer, "custom">, number> = { normal: 2, additive: 5, node: 8, multiply: 11, subtract: 14 };
const surfaceMaps = [
  "map", "alphaMap", "normalMap", "emissiveMap", "metalnessMap", "roughnessMap",
  "clearcoatMap", "clearcoatRoughnessMap", ...physicalMaps,
] as const;

function mapChannels(m: Surface) {
  let mask = 0;
  for (const slot of surfaceMaps) {
    const channel = m[slot]?.channel;
    if (channel && channel < 4) mask |= 1 << channel;
  }
  const specular = (m as unknown as THREE.MeshPhongMaterial).specularMap;
  if (specular?.channel && specular.channel < 4) mask |= 1 << specular.channel;
  return mask;
}

// A secondary ray may estimate a surface footprint for shading. The same
// estimate cannot safely decide whether a ray passes through a cutout.
function hitOptions(m:Surface, visibilityOnly:boolean) {
  const opaque = !hasCutout(m) && !m.transparent && !m.maskNode && !m.maskShadowNode &&
    !m.opacityNode && !m.alphaToCoverage && m.blending !== THREE.CustomBlending;
  return {extraParameters:true, extraResources:true,
    surfaceFootprint:opaque || (!visibilityOnly && m.opacityNode ? "rgb" as const : false)};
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
  private channels = false;
  private particles = false;
  private soft = false;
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
  private solidCoverage = false;
  private spatialCoverage = false;
  private customBlending = false;
  private readonly seen = new Map<object,MaterialInfo>();
  private lightLists?: MaterialLights;
  readonly shadowLayers = new ShadowLayers();
  readonly lightWriter: LightWriter;
  private readonly registered = new RegisteredLights();
  private readonly selection = new LightingSelection();
  private readonly lightTerms = new Map<THREE.Light, LightResult>();
  private readonly lightSlots = new Set<number>();
  private readonly rows = new Rows(instanceFloats);
  private readonly materials = new Rows(propertyFloats, true);
  private physicalFlags = 0;
  private mapFlags = 0;
  materialBinning = false;
  get projectedLighting() { return !!(this.physicalFlags & directLighting); }
  private readonly groups = new Rows(instanceFloats);
  private readonly pointer = new Float32Array(instanceFloats);
  private readonly visibilityOnly: boolean;
  private parts = 0;
  candidates = false;
  solidCandidates = false;
  layers = false;
  tintedShadows = false;
  /** The rays read the environment even though they shade nothing (hybrid-occlusion.ts). */
  sky = false;
  decals = false;
  coverage = "";
  private readonly next = new Float32Array(instanceFloats);
  private readonly tinted = new Float32Array(instanceFloats);
  private readonly properties = new Float32Array(propertyFloats);
  private readonly overflow = new Float32Array(propertyFloats);
  private lightProps?: Float32Array;
  private readonly valuePool: Float32Array[] = [];
  private nextValue = 0;
  private readonly storage: THREE.BufferAttribute[] = [];
  private readonly bindings: GPUBuffer[] = [];
  private nextProperty = 0;
  private readonly frame: NodeMaterialFrame;
  private readonly reflection: ReturnType<typeof reflectionWGSL>;
  private readonly reflectionKey: string;
  private readonly rotation = new THREE.Matrix4();
  version = 0;
  code = "";
  shaderKey = "";
  // Rays read the radiance cache and fill it.
  sharesRadiance = false;
  // Diffuse light comes from probes instead of a ray per receiver.
  usesProbes = false;
  private program = "";
  dispatch?: SurfaceDispatch;
  uploadBytes = 0;
  dropped = 0;
  partial = 0;
  private sceneLit = 0;

  private readonly renderer: THREE.WebGPURenderer;

  constructor(renderer: THREE.WebGPURenderer, device: GPUDevice, get: (t: THREE.Texture) => GPUTexture,
      mode: ReflectionMode = "hardware", counters = false, visibilityOnly = false, previous?: BounceMaterials) {
    // Programs refer to the same Three materials, but the preview's texture
    // layout, motion-independent rows and resident switch are disposable.
    if (previous) {
      this.cache = previous.cache;
      this.volumePrograms = previous.volumePrograms;
      // A preview of a subset may use the existing masked cases too.
      this.program = previous.program;
      this.dispatch = previous.dispatch;
      this.coverage = previous.coverage;
      this.code = previous.code;
      this.shaderKey = previous.shaderKey;
    }
    this.renderer = renderer;
    this.functions = new SurfacePrograms(previous?.functions);
    this.visibilityOnly = previous?.visibilityOnly ?? visibilityOnly;
    this.lightWriter = previous?.lightWriter ?? new LightWriter();
    this.reflection = previous?.reflection ?? reflectionWGSL(mode, counters);
    this.reflectionKey = previous?.reflectionKey ?? `${mode}:${Number(counters)}`;
    this.textures = new HitTextures(renderer, device, get);
    this.frame = { camera: null, scene: null, renderer, material: null, object: null, time: 0 };
  }

  begin(scene: THREE.Scene, camera: THREE.Camera, params: Float32Array, time: number) {
    this.emissions?.begin();
    this.shadowLayers.begin(camera);
    this.lightLists?.begin();
    this.lightTerms.clear();
    this.selection.begin();
    this.lightSlots.clear();
    this.rows.begin();
    this.groups.begin();
    this.parts = 0;
    this.solidCandidates = this.candidates = this.layers = this.tintedShadows = false;
    this.decals = false;
    params[99] = 0;
    this.materials.begin();
    this.nextProperty = 0;
    this.nextValue = 0;
    this.storage.length = 0;
    this.physicalFlags = this.mapFlags = 0;
    this.normals.begin();
    this.corners.begin();
    this.attributes.begin();
    this.channels = this.particles = this.soft = false;
    this.gpuNormals = undefined;
    this.textures.begin();
    this.functions.begin();
    this.coverageSlots.clear();
    this.coveragePrograms.clear();
    this.discards.clear();
    this.solidCoverage = this.spatialCoverage = this.customBlending = false;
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
      params[96] = SkyMap.accepts(env, [THREE.EquirectangularReflectionMapping, THREE.EquirectangularRefractionMapping]) ? 1 : 0;
    } else params[96] = !this.visibilityOnly && env && ((env as THREE.CubeTexture).isCubeTexture ||
      env.mapping === THREE.EquirectangularReflectionMapping ||
      env.mapping === THREE.EquirectangularRefractionMapping) ? this.textures.add(env) : 0;
    params[97] = scene.environmentIntensity;
    params[98] = time;
    const m = this.rotation.makeRotationFromEuler(scene.environmentRotation).transpose().elements;
    for (let i = 0; i < 12; i++) params[100+i] = m[i];
  }

  volume(o: THREE.Mesh, m: THREE.VolumeNodeMaterial, params: Float32Array, row?: HybridDraw) {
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
      if (!fn.hybridSurface) return bad("volume graph");
      const maps = fn.textures.map(t=>this.textures.add(t));
      if (maps.some(x=>!x)) return bad("volume texture");
      this.frame.object=o;
      this.frame.material=m;
      const values = fn.params(this.frame);
      if (!values.every(Number.isFinite)) return bad("volume uniform");
      props.fill(0);
      props.set(values);
      props.set(maps,32);
    } catch (e) { return bad(String(e)); }
    // A program-only row has no surface BRDF. Its eight vec4s following
    // parameters/textures carry the real object transform and inverse.
    o.matrixWorld.toArray(props,40);
    const inverse = new THREE.Matrix4().copy(o.matrixWorld).invert();
    inverse.toArray(props,56);
    const box = new THREE.Matrix4().makeScale(shape.half.x,shape.half.y,shape.half.z).setPosition(shape.center);
    inverse.premultiply(box.invert());
    const list = this.materialLights(m, m.lightsNode);
    if (list) {
      if (!list.offset) return bad("custom volume lighting");
      props[72]=list.offset;
      row?.compiled.push("lightsNode");
      if (list.missing.length) row?.issues.push(problem("node","lightsNode",list.missing));
      if (list.area) row?.issues.push(problem("area-light","lightsNode"));
    }
    const slot = this.functions.use(cached.program);
    this.volumeSlots.add(slot);
    const index = this.nextProperty++;
    this.volumeRows++;
    this.materials.set(index,props);
    this.media.addProgram(inverse,params,index,slot,Math.min(64,steps)*(shape.sphere ? 1 : -1));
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
        if (!program.hybridSurface) return { missing: "unsupported light program" };
        const maps = program.textures.map(t=>this.textures.add(t));
        if (maps.some(t => !t)) return { missing: "light texture unavailable" };
        bindings.push({program,direct,maps,values:program.params(frame)});
      }
    } catch (error) {
      return { missing: failureMessage("light bindings", error) };
    }
    const rows = bindings.map(({program,direct,maps,values})=>{
      const props = this.lightProps ??= new Float32Array(propertyFloats);
      props.fill(0);
      this.parameters(props,values);
      props.set(maps,32);
      const properties = this.nextProperty++;
      this.materials.set(properties,props);
      const slot = this.functions.use(program);
      this.lightSlots.add(slot);
      return {program:slot,properties,direct};
    });
    return rows;
  }

  private lists() {
    return this.lightLists ??= new MaterialLights(this.evaluateLight, this.shadowLayers, this.lightWriter);
  }

  private materialLights(material: THREE.Material, node?: THREE.LightsNode | null) {
    return (node ? this.lists() : this.lightLists)?.bind(material, node);
  }

  get sceneLights() { return this.lightLists?.scene; }
  get materialLightsChanged() { return this.lightLists?.materialChanged ?? false; }

  sceneLight(light: THREE.Light) {
    // r188 keeps LightProbe for loading old scenes, but the camera no
    // longer evaluates it. An explicit material-local list is still checked.
    if (light.constructor !== THREE.LightProbe) this.lists().scene.push(light);
  }

  finishLights(lights: readonly THREE.Light[], params: Float32Array, camera: THREE.Camera) {
    this.lightLists?.finishScene(lights,params,camera);
    if (this.lightLists?.sceneMissing.length || this.lightLists?.sceneArea) this.partial += this.sceneLit;
  }

  alphaIssue(material: THREE.Material, geometry: THREE.BufferGeometry, layer?: BlendLayer, count = 1, particles?: ParticleBatch, discards = false, colorMorph = false, program?: Program) {
    const m = material as Surface;
    if (!hasCutout(m) && !layer && !discards) return;
    if (particles?.plan.program.surface) {
      const fn = particles.plan.program;
      if (!fn.hybridSurface) return "effect-input";
      if (fn.textures.some(t => !this.textures.add(t))) return "alpha-map";
    } else if (nodeCoverage(m) || discards) {
      const fn = (program ?? this.compileMaterial(m,geometry,count)).fn;
      if (!fn) return "custom-alpha";
      // The texture table is shared by all draws of this program in one
      // view. Retry missing bindings, and validate mesh UVs and colors below.
      if (!this.coveragePrograms.has(fn)) {
        if (missingCoverage(fn)) return "custom-alpha";
        if (fn.textures.some(t => !this.textures.add(t))) return "alpha-map";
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

  compileMaterial(mat: Surface, geometry: THREE.BufferGeometry, count: number) {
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
      if (matchesInputs(entry, geometry, count)) return entry;
    }
    const entry: Program = { reads: [] };
    if (variants.nodes) {
      try {
        const attribute = resolver(geometry,count,entry.reads);
        const result = entry.result = compileNodeMaterial(mat, { hybrid: { attribute, ...hitOptions(mat,this.visibilityOnly) } });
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

  // The ordinary 32-float parameters stay inline. Larger graphs use the
  // existing storage binding, without raising the device's binding limit.
  private parameters(props: Float32Array, values: number[]) {
    if (values.length <= 32) return props.set(values);
    props.set(values.slice(0,32));
    for (let start=32;start<values.length;start+=32) {
      this.overflow.fill(0,0,32);
      this.overflow.set(values.slice(start,start+32));
      // Dynamic array indexing uses the first row plus a block offset.
      // Keep the first three direct addresses for small literal lookups
      // and the fourth lane for the resource table.
      if (start<128) props[100+start/32-1] = this.nextProperty;
      this.materials.set(this.nextProperty++,this.overflow);
    }
  }

  // The common layout is unchanged. Only a surface with additional
  // textures or storage nodes needs a row of indirect resource IDs.
  private resources(props:Float32Array, maps:number[], buffers:THREE.BufferAttribute[] = []) {
    if (maps.length<=8 && !buffers.length) return props.set(maps,32);
    props.set(maps.slice(0,8),32);
    const extra=this.overflow;
    extra.fill(0,0,32);
    extra.set(maps.slice(8));
    for (let k=0;k<buffers.length;k++) {
      const source=buffers[k]!;
      let id=this.storage.indexOf(source);
      if (id<0) id=this.storage.push(source)-1;
      extra[8+k]=id;
    }
    props[103]=this.nextProperty;
    this.materials.set(this.nextProperty++,extra);
  }

  private allocRow() {
    let row = this.valuePool[this.nextValue];
    if (!row) {
      row = new Float32Array(instanceFloats);
      this.valuePool[this.nextValue] = row;
    } else row.fill(0);
    this.nextValue++;
    return row;
  }

  private material(mat: Surface, geometry: THREE.BufferGeometry, object: THREE.Mesh, particles?: ParticleBatch,
      program?: Program): MaterialInfo {
    const result = particles?.plan.program;
    let entry: Program;
    if (result) {
      entry = { reads: [], result, fn: result.surface ? result : undefined };
    } else {
      // CPU conversion can change the layout. A vertex callback can even
      // replace an attribute in place, leaving the attributes object intact.
      // Revalidate declared inputs through the same cache as classification.
      const current = program && this.cache.get(mat);
      entry = program && current?.version === mat.version && current.displacement === mat.displacementMap &&
        current.entries.includes(program) &&
        (!program.reads.length || matchesInputs(program, geometry, drawInstances(object)))
        ? program : this.compileMaterial(mat, geometry, drawInstances(object));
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
    // Keep the low six program flags unchanged. Coverage is tested in
    // candidate space even for shadow-only views without a shading program.
    const spatial = (mat.alphaHash ? 64 : 0) | (mat.wireframe && !particles ? 128 : 0) |
      (mat.alphaToCoverage && !mat.transparent && !mat.alphaTest && !mat.alphaTestNode ? 256 : 0);
    if (spatial) this.spatialCoverage = true;
    const customBlend = customBlendCode(mat);
    if (customBlend !== undefined) this.customBlending = true;
    const replacesAlpha = mat.opacityNode || mat.fragmentNode || (mat.outputNode && !cutout && !entry.fn?.afterLighting && entry.fn?.used.includes("outputNode"));
    const alpha = (cutout || mat.transparent || customBlend !== undefined || mat instanceof THREE.PointsMaterial) && !replacesAlpha ? this.textures.add(mat.alphaMap) : 0;
    storeVec4(props, 48, replacesAlpha ? 1 : mat.opacity ?? 1, mat.alphaTest ?? 0, alpha, 0);
    if (this.visibilityOnly && !coverage && !mat.maskShadowNode && !mat.castShadowNode) {
      const row = this.allocRow();
      if (mat.color) mat.color.toArray(row);
      row[18] = customBlend ?? 0;
      row[12] = (cutout || mat.transparent || customBlend !== undefined) ? this.textures.add(mat.map) : 0;
      row[16] = -1;
      row[17] = index;
      row[23] = spatial;
      this.materials.set(index, props);
      const info = { values: row, uv: !!(row[12] || alpha), uvMask, entry };
      this.seen.set(key, info);
      return info;
    }
    let { fn } = entry;
    let bindingFailure: string | undefined;
    if (fn) {
      this.frame.material = mat;
      this.frame.object = particles?.plan.object ?? object;
      try {
        const maps = fn.textures.map(t => this.textures.add(t));
        const mask = maps.reduce((bits, slot, i) => slot ? bits : bits | (1 << i), 0);
        if (mask) {
          // A temporarily missing probe or a full texture table should only
          // drop slots using that texture. Retry the full program next frame.
          if (entry.reduced?.mask !== mask) {
            const unavailable = new Set(fn.textures.filter((_, i) => !maps[i]));
            entry.reduced = { mask, fn: compileNodeMaterial(mat, { hybrid: { unavailable, ...hitOptions(mat,this.visibilityOnly), attribute: resolver(geometry,drawInstances(object),entry.reads) } }) };
          }
          fn = entry.reduced.fn.hybridSurface ? entry.reduced.fn : undefined;
        }
        if (fn) {
          this.parameters(props,fn.params(this.frame));
          this.resources(props,mask ? fn.textures.map(t => this.textures.add(t)) : maps,fn.storage);
        }
      } catch (error) {
        bindingFailure = failureMessage("material bindings", error);
        fn = undefined;
      }
    }
    let model = hitModel(mat,fn);
    const selected = model === "fallback" && !this.visibilityOnly && hitModel(mat,fn,true) !== "fallback"
      ? this.selection.select(mat,this.frame) : undefined;
    if (selected !== undefined) model = hitModel(mat,fn,true);
    const unlit = model === "unlit";
    const e = unlit ? mat.color : mat.emissive;
    const power = unlit ? 1 : (mat.emissiveIntensity ?? 1);
    const emissionNode = fn?.shown || fn?.used.includes("emissiveNode");
    if (this.emissions && e && !emissionNode && !(unlit && fn?.used.includes("colorNode"))) {
      this.emissions.recordSource(mat.id, e, power, unlit ? mat.map : mat.emissiveMap);
    }
    // Values outside [0,1] read an explicit color attribute without the
    // implicit material.vertexColors multiplication. >0.5 still means unlit.
    const explicit = fn?.vertexColors && !mat.vertexColors;
    const mode = unlit ? (explicit ? 2 : 1) : (explicit ? -1 : 0);
    const row = this.allocRow();
    storeVec4(row, 0, mat.color?.r ?? 1, mat.color?.g ?? 1, mat.color?.b ?? 1, unlit ? 1 : mat.metalness ?? 0);
    storeVec4(row, 4,
      emissionNode ? 1 : (e?.r ?? 0) * power,
      emissionNode ? 1 : (e?.g ?? 0) * power,
      emissionNode ? 1 : (e?.b ?? 0) * power,
      fn ? this.functions.use(fn) : 0
    );
    storeVec4(row, 8, 0, mat.flatShading ? 1 : 0, mat.roughness ?? 1, mode);
    storeVec4(row, 12,
      this.textures.add(fn?.shown || fn?.rgbFallback || fn?.used.includes("colorNode") ? null : mat.map),
      this.textures.add(emissionNode ? null : mat.emissiveMap),
      this.textures.add(fn?.used.includes("roughnessNode") ? null : mat.roughnessMap),
      this.textures.add(fn?.used.includes("metalnessNode") ? null : mat.metalnessMap)
    );
    storeVec4(row, 16,
      -1,
      index,
      fn?.used.includes("transmissionNode") ? 1 : mat.transmission ?? 0,
      Math.max(1.0001, mat.ior ?? 1.5)
    );
    // colorNode replaces the base map on visible surfaces. Three's shadow
    // override still multiplies map.a and colorNode.a. A negative base slot
    // is ignored by mapAt except for the explicit shadow lookup.
    if (fn?.rgbFallback || fn?.used.includes("colorNode")) {
      if (!unlit && !fn.rgbFallback) row.fill(1,0,3);
      if (mat.map && (coverage || mat.maskShadowNode || mat.castShadowNode)) {
        row[12] = -Math.max(0,this.textures.add(mat.map));
      }
    }
    if (customBlend !== undefined) row[18] = customBlend;
    row[23] = spatial;
    if (fn && (coverage || particles)) row[23] |= 1;
    if (fn?.used.includes("maskShadowNode")) row[23] |= 8;
    if (fn?.used.includes("castShadowNode")) {
      row[23] |= 32;
      if ((this.frame.renderer as THREE.WebGPURenderer).shadowMap.transmitted) row[23] |= 16;
    }
    if (transmits(mat)) {
      if (mat.transparent) row[23] |= 2;
      if (mat.thickness > 0 || fn?.used.includes("thicknessNode")) row[23] |= 4;
    }
    storeVec4(props, 40,
      mat.normalScale?.x ?? 1,
      mat.normalScale?.y ?? 1,
      fn?.used.includes("normalNode") ? 0 : this.textures.add(mat.normalMap),
      mat.specularIntensity ?? 1
    );
    storeVec4(props, 44,
      mat.attenuationColor?.r ?? 1,
      mat.attenuationColor?.g ?? 1,
      mat.attenuationColor?.b ?? 1,
      Number.isFinite(mat.attenuationDistance) ? mat.attenuationDistance : 0
    );
    const unsupportedEnv = !this.visibilityOnly && (model === "phong" || model === "lambert" || model === "direct") &&
      !!(mat.envMap || fn?.used.includes("envNode"));
    if (!unsupportedEnv && (mat.envMap as THREE.CubeTexture)?.isCubeTexture && !fn?.used.includes("envNode")) {
      props[51] = this.textures.add(mat.envMap);
    }
    storeVec4(props, 52,
      mat.clearcoat ?? 0,
      mat.clearcoatRoughness ?? 0,
      fn?.used.includes("clearcoatNode") ? 0 : this.textures.add(mat.clearcoatMap),
      fn?.used.includes("clearcoatRoughnessNode") ? 0 : this.textures.add(mat.clearcoatRoughnessMap)
    );
    const extended = physicalProperties(mat, props, this.textures, fn?.used);
    this.mapFlags |= surfaceMapMask(row, props);
    this.physicalFlags |= extended.flags | modelProperties(model,mat,props,this.textures);
    this.materials.set(index, props);
    // A reduced program can need different interpolants. The tangent
    // frame is reconstructed from the same corner UVs.
    const uv = !!(extended.uv || (model==="phong" && props[97]) || alpha || row[12] || row[13] || row[14] || row[15] || props[42] || props[54] || props[55] ||
      fn?.inputs.uv || fn?.inputs.tangentFrame);
    const lit = !this.visibilityOnly && !unlit && model !== "matcap" && model !== "normal";
    const lights = lit ? this.materialLights(mat, selected ?? mat.lightsNode) : undefined;
    if (lights) row[23] |= lights.offset << 10;
    const missingMap = !this.visibilityOnly && !props[97] && (model === "toon" || modelMap(model,mat));
    if ((!fn && (entry.failure || entry.fn)) || (!this.visibilityOnly && model === "fallback")) this.dropped++;
    else if (lights?.missing.length || lights?.area || fn?.dropped.length || fn?.approximations.length || result?.dropped.length || missingMap || unsupportedEnv) this.partial++;
    else if (lit && !lights) this.sceneLit++;
    const info = { model: this.visibilityOnly ? undefined : model, unsupportedEnv, values: row, uv, uvMask, entry, fn, lights, bindingFailure };
    this.seen.set(key, info);
    return info;
  }

  // Geometry records may move during compaction. Only write their final
  // addresses into the instance rows after the complete view is known.
  reserve(material: THREE.Material, geometry: THREE.BufferGeometry, object: THREE.Mesh, section?: SelectedSection,
      particles?: ParticleBatch, copies=1, colorMorph=false, source=geometry) {
    const mat = material as Surface;
    const decal = section?.decal, layer = section?.layer;
    const info = this.material(mat, geometry, object, particles, section?.program);
    const tangentChannel = (mat.normalMap ?? mat.bumpMap ?? mat.clearcoatNormalMap ?? mat.anisotropyMap)?.channel;
    const { values, uv, uvMask, fn } = info;
    if (particles) {
      this.particles = true;
      const normal = this.normals.particles(geometry,particles.count*particles.stride);
      particles.block = normal;
      // A negative attribute address is the record width for an analytic
      // quad. Its UV and particle index come from the hardware primitive ID.
      values[20] = -particles.stride;
      values[21] = particles.plan.line ? 2 : Number(particles.plan.object instanceof THREE.Points);
      if (fn?.inputs.particleDepth) {
        this.soft = true;
        values[21] += 4;
      }
      if (fn) this.coverageSlots.add(values[7]);
      if (particles.corners) {
        // For translated copies, the prototype needs only one set of UVs
        // and normals. The per-copy record holds its pivot and attributes.
        const g = particles.plan.geometry;
        values[21] += 8*particles.stride;
        values[22] = particles.corners/3;
        return {values,normal:this.normals.add(g),copies:normal,extra:undefined,info,
          attr:g.hasAttribute("uv") ? this.corners.add(g,true,false,tangentChannel) : undefined};
      }
      return {values,normal,extra:undefined,attr:undefined,info};
    }
    // The input attributes and indices are shared even when the pose is not.
    // UV tangents, edge metrics and morphed colors are rewritten by compute
    // and need their own hit records.
    const extra = this.attributes.add(source, fn?.attributes, uvMask);
    const corners = copies===1 && !uv && !mat.wireframe && !colorMorph ? source : geometry;
    if (uvMask && extra) this.channels = true;
    if (decal && fn) this.functions.use(fn,true);
    const clipped = !!(values[23] & 41) && !decal && (hasCutout(material) || fn?.discards || !transmits(material) || !!(values[23] & 16));
    if (clipped) {
      this.coverageSlots.add(values[7]);
      if (!layer) this.solidCoverage = true;
    }
    const tint = material.vertexColors || values[11] < 0 || values[11] > 1;
    return {
      values, extra, info, shadowReceiver: info.model === "shadow" && object.receiveShadow, normal: this.visibilityOnly && !clipped && !mat.wireframe ? undefined : this.normals.add(geometry,copies),
      attr: uv || tint || mat.wireframe ? this.corners.add(corners, uv, tint, tangentChannel, !!mat.wireframe,copies,colorMorph && material.vertexColors) : undefined,
    };
  }

  describe(inspector: HybridInspector, row: HybridDraw, material: THREE.Material, geometry: THREE.BufferGeometry, info: MaterialInfo) {
    const mat = material as Surface;
    if (this.visibilityOnly && !info.fn?.discards && !nodeCoverage(mat) && !mat.maskShadowNode && !mat.castShadowNode) return;
    const cached = info.entry;
    const applied = !!info?.values[7];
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
    } else if (mat.envMap) {
      if ((mat.envMap as THREE.CubeTexture).isCubeTexture) check(mat.envMap, "envMap");
      else notes.push(problem("material-feature", "envMap"));
    }
    const current = info.fn ?? cached?.result;
    inspector.shade(row, current, applied, notes);
    if (cached?.result?.vertex && !row.compiled.includes("positionNode")) row.compiled.push("positionNode");
  }

  layout(limit: number) {
    // A probed slot can be discarded or only used by the full lighting
    // pass. Auto layouts only contain resources reachable by this entry.
    if (this.storage.length && !this.functions.usesStorage(this.visibilityOnly ? this.coverageSlots : undefined)) {
      this.storage.length = 0;
    }
    this.normals.layout(limit);
    this.corners.layout(limit);
    this.attributes.layout(limit);
  }

  surface({ values, normal, attr, extra, copies, shadowReceiver }: ReturnType<BounceMaterials["reserve"]>, firstTriangle = 0, decal?: Decal, side = 0, layer?: BlendLayer, copyOffset=0) {
    const row = this.next;
    row.set(values);
    if (shadowReceiver) row[23] |= 512;
    if (copies) row[20] = -1-copies.offset;
    if (extra) { row[20] = 1+extra.offset; row[21] = firstTriangle; }
    row[8] = normal ? normal.offset + firstTriangle + copyOffset : 0;
    if (decal) {
      // Projected hits have neither a motion identity nor glass optics.
      row[9] = decal.order;
      row[18] = -decal.depth;
      row[19] = decal.minNormalDot + 2 * side;
    }
    if (layer === "custom") row[18] += side;
    else if (layer) row[18] = layerBase[layer] + side;
    if (attr) {
      // The signs tag all three layouts without losing the zero offset.
      const offset = attr.offset + (firstTriangle+copyOffset) * attr.stride;
      row[16] = attr.textured ? offset : -1 - offset;
      if (attr.colored) row[17] = -1 - row[17];
    }
    return row;
  }

  retain(slot: number) { this.rows.retain(slot); }

  // A negative normal offset points at groupMaterials. A zero stride
  // indexes by geometry. Full copies index by primitive, with a negative
  // stride when a single row can describe all their per-copy offsets.
  startGroup(slot: number, trianglesPerCopy = 0, shared = false) {
    this.pointer[8] = -1 - this.parts;
    this.pointer[9] = shared ? -trianglesPerCopy : trianglesPerCopy;
    this.rows.set(slot, this.pointer);
  }

  add(surface: Float32Array, slot: number, tint?: THREE.InstancedBufferAttribute, index = 0, id = 0, group = false) {
    const row = tint || id || index ? this.tinted : surface;
    if (row !== surface) row.set(surface);
    if (row[20] >= 0) row[22] = index;
    // Only the sign of geometry.y is needed for flat shading. For hit reuse
    // its magnitude identifies the exact same instance in the motion table.
    if (id) row[9] = surface[9] ? id : -id;
    if (tint) {
      const rgb = row[11] > 0.5 ? 4 : 0;
      row[rgb] *= tint.getX(index);
      row[rgb + 1] *= tint.getY(index);
      row[rgb + 2] *= tint.getZ(index);
      // Unlit point quads have no dielectric IOR. Preserve vertex alpha
      // beside the per-instance RGB without duplicating their material.
      if (tint.itemSize === 4 && rgb === 4 && row[18] >= 2) row[19] = -1-tint.getW(index);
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
    if (this.visibilityOnly && !this.candidates) {
      this.program = this.coverage = this.code = this.shaderKey = "";
      this.materialBinning = false;
      this.dispatch = undefined;
      return 0;
    }
    const { rows, groups, materials, normals, corners, textures, attributes } = this;
    const lists = this.lightLists?.rows;
    const listed = !!lists?.bytes;
    const before = lists?.buffer;
    const a = rows.buffer, b = materials.buffer, c = normals.buffer, d = corners.buffer, e = groups.buffer, f = attributes.buffer;
    const lightBytes = listed ? this.lightLists!.upload(device) : 0;
    this.uploadBytes = lightBytes + rows.upload(device) + materials.upload(device) + textures.upload() +
      corners.upload(device) + attributes.upload(device) + (this.parts ? groups.upload(device) : 0);
    const bytes = this.visibilityOnly && !this.coverageSlots.size && !normals.bytes ? 0 : this.gpuNormals ?? normals.upload(device);
    if (before !== lists?.buffer || a !== rows.buffer || b !== materials.buffer || c !== normals.buffer ||
        d !== corners.buffer || e !== groups.buffer || f !== attributes.buffer) this.version++;
    return bytes;
  }

  updateLights(device: GPUDevice, encoder: GPUCommandEncoder) {
    this.lightLists?.updateGrid(device, encoder);
  }

  // Only split a mixed program automatically. A shared material alone,
  // regular alpha maps or a large instance count don't warrant a new pass.
  get separateCoverage() {
    return this.coverageSlots.size > 0 && this.coverageSlots.size < this.functions.size;
  }

  // A resident switch can retain cases for surfaces that have left the
  // view. The active pipeline must cover every case still in use, including
  // global lighting and volume programs that cannot be skipped per mesh.
  canReuseForSubset(ready: SurfaceDispatch) {
    return this.functions.count < this.functions.size && this.dispatch?.layout === ready.layout &&
      !ready.missing(this.functions, this.coverageSlots);
  }

  // Global programs have no individual TLAS instance that we can omit.
  pendingSurfaces(ready: SurfaceDispatch) {
    const missing = ready.missing(this.functions, this.coverageSlots);
    if (missing) {
      for (const id of missing) if (this.lightSlots.has(id) || this.volumeSlots.has(id)) return;
    }
    return missing;
  }

  get slots() { return this.rows.bytes / (4 * instanceFloats); }
  get dispersive() { return !!(this.physicalFlags & spectral); }

  // Code generation needs the table layout, never a BLAS, upload or draw.
  assemble(groups = this.parts > 0, diffuseBounces = 1, reflectionBounces = 1,
      chooseBinning?: (recommended: boolean) => boolean) {
    this.materialBinning = false;
    if (this.visibilityOnly && !this.candidates) {
      this.program = this.coverage = this.code = this.shaderKey = "";
      this.dispatch = undefined;
      return;
    }
    const { textures, corners, attributes } = this;
    // Texture allocation also runs when probing a node that can still fail.
    // An inferred pipeline layout only binds 3D views for reachable programs.
    if (textures.volumes && !this.functions.usesFields(this.visibilityOnly ? this.coverageSlots : undefined)) {
      textures.discardFields();
    }
    const listed = !!this.lightLists?.rows.bytes;
    const mediumLayout = Math.min(2,this.media.count);
    const reflected = diffuseBounces > 1 && reflectionBounces > 1;
    const programs = this.functions.finish();
    if (chooseBinning && !this.visibilityOnly)
      this.materialBinning = chooseBinning(this.separateCoverage && this.functions.textureHeavy);
    let layout = `${this.lightWriter.finiteLightSpecular},${this.materialBinning},${diffuseBounces},${reflected},${this.sharesRadiance},${listed},${textures.bindings},${!!textures.packed},${textures.cubes},${textures.volumes},${!!corners.bytes},${groups},${this.candidates},${this.decals},${this.layers},${this.tintedShadows},${this.physicalFlags},${this.mapFlags},${!!attributes.bytes},${this.channels},${this.particles},${this.soft},${this.soft && this.solidCandidates},${this.media.fog},${mediumLayout},vol`;
    if (this.volumeSlots.size === 1) {
      for (const s of this.volumeSlots) layout += "," + s;
    } else if (this.volumeSlots.size > 1) {
      const sorted = Array.from(this.volumeSlots).sort((a,b)=>a-b);
      for (let i = 0; i < sorted.length; i++) layout += "," + sorted[i];
    }
    layout += `,mask,${this.customBlending},${this.spatialCoverage},${this.solidCoverage},${!!this.coverageSlots.size},${this.coverageSlots.has(0)},light`;
    if (this.lightSlots.size === 1) {
      for (const s of this.lightSlots) layout += "," + s;
    } else if (this.lightSlots.size > 1) {
      const sorted = Array.from(this.lightSlots).sort((a,b)=>a-b);
      for (let i = 0; i < sorted.length; i++) layout += "," + sorted[i];
    }
    layout += `,storage,${this.storage.length}`;
    const variant = layout + "," + programs;
    // A masked mesh leaving the view does not require a new switch. Check
    // coverage for every still active case, including a change to opaque.
    if (this.program === variant && this.dispatch && !this.dispatch.missing(this.functions, this.coverageSlots)) return;
    this.program = variant;
    const coverageKey = this.coverageSlots.size
      ? (this.coverageSlots.size === 1
        ? String(this.coverageSlots.values().next().value)
        : Array.from(this.coverageSlots).sort((a,b)=>a-b).join(","))
      : "";
    this.shaderKey = Number(this.visibilityOnly) + "|" + this.reflectionKey + "|" + variant + "|" + coverageKey;
    this.dispatch = new SurfaceDispatch(layout, this.functions, this.coverageSlots);
    const tables = tablesWGSL(textures.bindings, !!textures.packed, textures.cubes, textures.volumes, !!corners.bytes, groups, !!attributes.bytes, this.channels);
    const { functions } = this;
    const custom = this.coverageSlots.size > 0;
    const helpers = Array.from(functions.programs, fn => fn.helpers).join("\n");
    const inputs = !this.visibilityOnly || custom
      ? storageWGSL(this.storage.length) +
        inputsWGSL(helpers, !!corners.bytes, this.physicalFlags, !!attributes.bytes, this.particles, this.mapFlags)
      : "";
    // Tinted shadows consume RGB too. The visibility-only entry has no
    // full surface stage to keep color-only resource bindings reachable.
    const alphaOnly = !this.tintedShadows && !this.visibilityOnly;
    const test = custom ? shadeWGSL("candidateSurface",functions.cases(false,this.coverageSlots,alphaOnly)) : "";
    this.coverage = this.candidates ? (this.visibilityOnly ? tables+inputs : "") + test +
      coverageWGSL({corners:!!corners.bytes, layers:this.layers || this.tintedShadows, custom, particles:this.particles,
        solidCoverage:this.solidCoverage, spatial:this.spatialCoverage, customBlending:this.customBlending}) : "";
    if (!this.visibilityOnly) {
      this.code = tables + inputs + bounceWGSL(functions.cases(false),functions.cases(true),this.reflection,
        this.candidates,this.decals,this.layers,this.physicalFlags,this.media.fog,mediumLayout,listed,functions.cases(false,this.volumeSlots),this.soft,this.solidCandidates,functions.outputCases(),
        this.physicalFlags & directLighting ? functions.directCases() : "",functions.cases(false,this.lightSlots),diffuseBounces,reflected,this.materialBinning,this.lightWriter.finiteLightSpecular,this.sharesRadiance);
    }
  }

  // Use the same decisions for preflight and bind group creation. Preview
  // knows whether sections are needed before there are any TLAS rows.
  private bindTables(groups: boolean, entries?: GPUBindGroupEntry[], visit?: (binding: number) => void) {
    if (this.visibilityOnly && !this.candidates) return 0;
    let count = 0;
    const bind = (binding: number, buffer: GPUBuffer) => {
      count++;
      visit?.(binding);
      entries?.push({ binding, resource: { buffer } });
    };
    bind(6, this.rows.buffer!);
    if (!this.visibilityOnly || this.coverageSlots.size) bind(11, this.normals.buffer!);
    if (groups) bind(39, this.groups.buffer!);
    if (this.corners.bytes) bind(12, this.corners.buffer!);
    bind(13, this.materials.buffer!);
    if (this.attributes.bytes) bind(50,this.attributes.buffer!);
    if (this.lightLists?.rows.bytes) bind(52,this.lightLists.rows.buffer!);
    for (let k=0;k<this.storage.length;k++) bind(storageBinding+k,this.bindings[k]!);
    // HitTextures binds a single UV transform table (14) for all 2D maps.
    if (this.textures.count) {
      visit?.(14);
      count++;
    }
    return count;
  }

  storageBuffers(groups = this.parts > 0, visit?: (binding: number) => void) {
    return this.bindTables(groups, undefined, visit);
  }

  bind(entries: GPUBindGroupEntry[]) {
    if (this.bindTables(this.parts > 0,entries)) this.textures.bind(entries);
  }

  dispose() {
    this.storage.length = this.bindings.length = 0;
    this.emissions = undefined;
    this.textures.dispose();
    this.rows.buffer?.destroy();
    this.lightLists?.rows.buffer?.destroy();
    this.lightLists = undefined;
    this.lightTerms.clear();
    this.selection.begin();
    this.groups.buffer?.destroy();
    this.materials.buffer?.destroy();
    this.normals.dispose();
    this.corners.dispose();
    this.attributes.dispose();
    this.seen.clear();
    this.valuePool.length = 0;
    this.lightProps = undefined;
    this.frame.camera = this.frame.scene = this.frame.material = this.frame.object = null;
  }
}

// 40..47 are direct cube bindings. The r187 CubeTextureNode already
// adjusts handedness in setupUV. Environment maps use the same flip below.
function cubeWGSL(count: number) {
  const names = Array.from({ length: count }, (_, i) => i);
  return /* wgsl */ `
${names.map(i => `@group(0) @binding(${40+i}) var probe${i}: texture_cube<f32>;`).join("\n")}
fn cubeAt(slot: f32, direction: vec3f, level: f32) -> vec4f {
  switch u32(-slot) {
    ${names.map(i => `case ${i+1}u: { return textureSampleLevel(probe${i}, linearSampler, direction, level); }`).join("\n")}
    default: { return vec4f(0); }
  }
}
`;
}

function mapsWGSL(count: number, packed: boolean, channels: boolean) {
  if (!count && !packed) return `
fn mapOffset(slot: f32, uv: vec2f, transform: bool, level: f32, offset: vec2f) -> vec4f { return vec4f(1.0); }
fn mapSize(slot: f32, level: u32) -> vec2u { return vec2u(1); }
fn modelTexture(model: vec4f, uv: vec2f, meshUV: bool) -> vec4f { return vec4f(1); }
fn loadAt(slot: f32, pos: vec2i, level: u32) -> vec4f { return vec4f(0); }
`;
  const names = Array.from({ length: count }, (_, i) => i);
  return /* wgsl */ `
struct UvTransform { x: vec4f, y: vec4f }
@group(0) @binding(14) var<storage,read> transforms: array<UvTransform>;
${names.map(i => `@group(0) @binding(${16 + i}) var image${i}: texture_2d<f32>;
@group(0) @binding(${mapSamplerBinding+i}) var filter${i}: sampler;`).join("\n")}

${packed ? `@group(0) @binding(${16+count}) var compactMaps: texture_2d_array<f32>;` : ""}

fn mapSize(slot: f32, level: u32) -> vec2u {
  switch u32(slot) {
    ${names.map(i => `case ${i+1}u: { return textureDimensions(image${i},level); }`).join("\n")}
    default: { return ${packed ? "textureDimensions(compactMaps,0)" : "vec2u(1)"}; }
  }
}
fn loadAt(slot: f32, pos: vec2i, level: u32) -> vec4f {
  switch u32(slot) {
    ${names.map(i => `case ${i+1}u: { return textureLoad(image${i},pos,level); }`).join("\n")}
    default: { return ${packed ? "textureLoad(compactMaps,pos,i32(transforms[u32(slot)-1u].y.w),0)" : "vec4f(0)"}; }
  }
}
fn wrapUV(x: f32, mode: u32) -> f32 {
  if (mode == 2u) { return 1.0 - abs(fract(x * 0.5) * 2.0 - 1.0); }
  return select(saturate(x), fract(x), mode == 1u);
}

// Gradient and MatCap coordinates are generated by the lighting model.
// They use the texture matrix and addressing, independent of the mesh UV set.
fn modelTexture(model: vec4f, uv: vec2f, meshUV: bool) -> vec4f {
  let slot = model.y;
  let t = transforms[u32(slot)-1u];
  let flags = u32(t.x.w);
  var inputUV = uv;
  ${channels ? "if (meshUV) { inputUV = uvChannel(uv, (flags >> 4u)&3u); }" : ""}
  let p = vec3f(inputUV,1);
  let xy = vec2f(dot(t.x.xyz,p), dot(t.y.xyz,p));
  if (model.w < 0.5) { return mapOffset(slot,xy,false,0.0,vec2f(0)); }
  let st = vec2f(wrapUV(xy.x,flags&3u),wrapUV(xy.y,(flags>>2u)&3u));
  let dims = mapSize(slot,0u);
  return loadAt(slot,vec2i(min(vec2u(st*vec2f(dims)),dims-1u)),0u);
}
// Select the map only once. Repeated dynamic mapSize/loadAt switches for
// nearest and mip interpolation blow up when inlined into every TSL sample.
fn mapOffset(slot: f32, uv: vec2f, transform: bool, level: f32, offset: vec2f) -> vec4f {
  if (slot <= 0.0) { return vec4f(1.0); }
  let t = transforms[u32(slot)-1u];
  let p = vec3f(${channels ? "uvChannel(uv, (u32(t.x.w) >> 4u)&3u)" : "uv"} + offset, 1);
  let xy = select(uv, vec2f(dot(t.x.xyz, p), dot(t.y.xyz, p)), transform);
  let flags = u32(t.x.w);
  let st = vec2f(wrapUV(xy.x, flags & 3u), wrapUV(xy.y, (flags >> 2u) & 3u));
  let lod = clamp(level,0.0,f32(flags >> 9u));
  switch u32(slot) {
    ${names.map(i => `case ${i + 1}u: { return textureSampleLevel(image${i}, filter${i}, st, lod); }`).join("\n")}
    default: {
      ${packed ? `if ((flags & 64u) != 0u) {
        let size = textureDimensions(compactMaps,0);
        return textureLoad(compactMaps,vec2i(min(vec2u(st*vec2f(size)),size-1u)),i32(t.y.w),0);
      }
      return textureSampleLevel(compactMaps, linearSampler, st, i32(t.y.w), 0.0);` : "return vec4f(1);"}
    }
  }
}
`;
}

const tablesWGSL = (textures: number, packed: boolean, cubes: number, fields: number, uv: boolean, groups: boolean, extra: boolean, channels: boolean) => /* wgsl */ `
${hitRowsWGSL(groups)}
struct Material { mp: array<vec4f,8>, mt: array<vec4f,2>, detail: vec4f, attenuation: vec4f, coverage: vec4f, coat: vec4f, ${physicalFields}, spill: vec4f }
${uv ? "@group(0) @binding(12) var<storage, read> corners: array<vec4u>;" : ""}
@group(0) @binding(13) var<storage, read> properties: array<Material>;
${packed || cubes ? "@group(0) @binding(15) var linearSampler: sampler;" : ""}
${extra ? attributesWGSL : ""}
${channels ? channelsWGSL : "fn setChannels(row: MaterialRow, tri: u32, b: vec2f) {}"}
${mapsWGSL(textures, packed, channels)}
${cubeWGSL(cubes)}
${fieldsWGSL(fields)}
fn mapLevel(slot: f32, uv: vec2f, transform: bool, level: f32) -> vec4f { return mapOffset(slot,uv,transform,level,vec2f(0)); }
fn mapAt(slot: f32, uv: vec2f, transform: bool) -> vec4f { return mapLevel(slot, uv, transform, 0.0); }
`;

// Avoid inlining every surface program a second time inside a projection
// query. Ordinary decals only evaluate the very small standard material.
const shadeWGSL = (name: string, cases: string) => /* wgsl */ `
fn ${name}(i: MatIn, row: MaterialRow, m: Material) -> HitMaterial {
  let layer = standardSurface(i, row, m);
  ${cases ? `
  let base = layer.value;
  var o = base;
  var coat = layer.coat;
  var fx = layer.fx;
  var localEnv = layer.localEnv;
  switch u32(row.emission.w) {
    ${cases}
    default: {}
  }
  // Generated normalMap nodes and classic tangent maps agree at the
  // geometric horizon, including degenerate or reversed tangent frames.
  if (!(dot(o.normal,i.ng) > 0.0)) { o.normal = i.n; }
  if (!(dot(fx.coatNormal,i.ng) > 0.0)) { fx.coatNormal = i.n; }
  return HitMaterial(o, saturate(coat), localEnv, fx);` : "return layer;"}
}`;

const sampleArguments = "position: vec3f, bias: f32, n: vec3f, mapped: vec3f, width: f32, metalness: f32, cell: vec2u, samples: u32, mirrors: u32, sharedWeight: bool";
const sampleDirections = (continued: boolean, enqueue: boolean) => /* wgsl */ `  let frame = basis(n);
  // A polished standard material reaches us as 0.045 in the motion table
  // or its binary16 neighbour in the G-buffer. Use Three's exact minimum
  // for the whole mirror class so all modes trace identical grazing rays.
  let rough = select(width, 0.045, width <= MIRROR_WIDTH);
  let a = rough * rough;
  // A bias keeps the ray clear of its receiver. The BRDF and reprojection
  // both use the true surface-to-eye vector, including at close range.
  let origin = position + n * bias;
  let diffuseCell = cell / u32(diffuseStride / stride);
  ${enqueue ? "rayValues[cellAddress(cell)] = vec4f(origin,0);" : ""}
  let view = normalize(params.eye.xyz - position * params.eye.w);
  // A steep perturbation can point behind the eye at grazing angles.
  // Keep the geometric frame for diffuse light, ray bias and sidedness.
  let gloss = select(n, mapped, dot(view, mapped) > 0.0);
  let glossyFrame = basis(gloss);
  let reflectionCell = cell / u32(reflectionStride / stride);
  let cones = reflectionCones(origin, gloss, view, a, mirrors, sharedWeight);
  let guided = cones.mass.x > 0.0;
${!enqueue ? `
  let nv = clamp(dot(gloss,view), 1e-4, 1.0);
  let gv = sqrt(mix(nv*nv, 1.0, a*a));
  var specWeight = 0.0;
  // Estimate the angular shape only. Use the standard dielectric F0,
  // and keep the mean of the F0=0 and F0=1 curves for colored metals
  // sharing one RGB lobe. Three applies the actual colored BRDF later.
  let guideF0 = mix(0.04, 0.5, saturate(metalness));
  let referenceF = mix(guideF0, 1.0, pow(1.0-nv, 5.0));` : ""}
  // Keep a single call site for the full path and material switch. Drivers
  // may inline the entire scene into each caller. Preserve both sequences
  // and their independent sample counts (including zero).
  for (var ray = 0u; ray < samples + mirrors; ray++) {
    let mirror = ray >= samples;
    var fromCone = false;
    var d: vec3f;
    ${!enqueue ? "var weight = 1.0; var pdfRatio = 1.0; var chosen = 4u;" : ""}
    ${continued ? `// On separate grids the diffuse prefix may be absent at a mirror
    // receiver. Reserve its logical slots so the mirror sequence stays fixed.
    let sampleSlot = ray + select(0u, u32(params.bounce.x) - samples, mirror && diffuseStride != reflectionStride);
    ${enqueue ? "" : "diffuseSeed = pathSeed(cell, sampleSlot, mirror);"}` : ""}
    if (mirror) {
      // A single tap without history can't resolve a subpixel lobe.
      var h = gloss;
      var selected = 4u; // the ordinary visible-normal sequence
      var point: vec2f;
      if (guided && ray + 1u == samples + mirrors) {
        point = emitterPoint(reflectionCell);
        fromCone = true;
        // With one ray, split the sample interval between both strategies.
        // Remap either half to a full uniform variate before sampling.
        if (mirrors == 1u) {
          fromCone = point.x < 0.5;
          point.x = fract(2.0 * point.x);
        }
      } else {
        point = specularPoint(ray-samples,mirrors-u32(guided),reflectionCell);
      }
      if (fromCone) {
        let sample = sampleCone(cones, point);
        d = sample.direction;
        selected = sample.selected;
        h = normalize(view+d);
      } else {
        if (rough > MIRROR_WIDTH || mirrors > 1u || params.history.z != 0.0) {
          h = sample_vndf(view,glossyFrame,a,point.x,point.y);
        }
        d = reflect(-view,h);
      }
      if (dot(n,d) <= 0.0 || dot(gloss,d) <= 0.0) { continue; }
      ${enqueue ? "" : "chosen = selected;"}
    } else {
      let xy = disk(ray, samples, diffuseCell, 4u);
      d = frame * vec3f(xy, sqrt(max(0.0, 1.0 - dot(xy, xy))));
    }${enqueue ? "" : `
    // Both sequences cover the hemisphere of a rough surface. Weight every
    // ray by the density of all of them and let it light both lobes.
    let cosine = saturate(dot(n,d)) / PI;
    let shares = rough > 0.25;
    var lobe = 0.0;
    if ((mirror || shares) && dot(gloss,d) > 0.0) {
      let h = normalize(view+d);
      let nh = saturate(dot(gloss,h));
      if (guided) { pdfRatio = reflectionPdfRatio(cones, d, chosen, mirrors, a*a, nh, nv+gv); }
      // The visible-normal PDF is D*G1/(4*N.V). Cancel D and use
      // the path tracer's Smith visibility. Normalize Schlick at the
      // macro normal so a metal does not dominate nearby dielectric taps.
      let nl = saturate(dot(gloss,d));
      let grazing = pow(1.0-saturate(dot(view,h)), 5.0);
      let smith = 2.0*(nv+gv)*nl*vis_smith_joint_approx(a*a,nv,nl);
      weight = smith * mix(guideF0,1.0,grazing) / referenceF;
      lobe = d_ggx(a*a,nh) / (2.0*(nv+gv));
    } else { weight = 0.0; }
    let glossy = f32(mirrors) * lobe / pdfRatio;
    let even = f32(samples) * cosine;
    let pooled = max(glossy + even, 1e-12);
    let diffuseShare = select(select(cosine / max(even,1e-12), 0.0, mirror), cosine / pooled, shares);
    let glossShare = select(select(0.0, pdfRatio / f32(max(1u,mirrors)), mirror), lobe / pooled, shares);
    specWeight += weight * glossShare;`}`;

const bounceWGSL = (cases: string, decalCases: string,
    reflection: ReturnType<typeof reflectionWGSL>, candidates: boolean, decals: boolean, layers: boolean, physicalFlags: number,
    sceneFog: boolean, localMedia: number, listed: boolean, volumes: string, soft: boolean, solidCandidates: boolean,
    outputCases: string, directCases: string, lightCases: string, diffuseBounces: number, reflected: boolean, queued: boolean,
    finiteLightSpecular: boolean, sharesRadiance: boolean, continued = sharesRadiance || diffuseBounces > 1) => /* wgsl */ `
${finiteLightSpecular ? diskWGSL : ""}
${emitterSampling}
@group(0) @binding(7) var diffuseOut: texture_storage_2d<rgba16float, write>;
@group(0) @binding(8) var specularOut: texture_storage_2d<rgba16float, write>;
@group(0) @binding(9) var diffuseIn: texture_2d<f32>;
@group(0) @binding(10) var specularIn: texture_2d<f32>;
${soft ? softParticleGap(solidCandidates) : ""}
${shadeWGSL("surface", cases)}
${outputCases ? `fn finalColor(i: MatIn, row: MaterialRow, m: Material, litOutput: vec4f) -> vec4f {
  let hit = i;
  switch u32(row.emission.w) {
    ${outputCases}
    default: { return litOutput; }
  }
}` : ""}
${decals ? shadeWGSL("decalSurface", decalCases) : ""}

${physicalLighting}
${localFalloff}
${lightWalkWGSL(listed)}
${physicalFlags & modelLighting ? modelFunctions : ""}
${listed ? lightListsWGSL : ""}
${lightCases ? `
fn lightTerm(i: MatIn, program: u32, m: Material) -> mat2x3f {
  var base: MatOut;
  base.base = vec3f(1);
  base.emissive = vec3f(1);
  var o = base;
  switch program {
    ${lightCases}
    default: {}
  }
  return mat2x3f(o.base, o.emissive);
}` : ""}
${directCases ? `
struct DirectResponse { diffuse: vec3f, specular: vec3f }
fn directModel(hit: MatIn, m: Material, program: u32, rtSurface: MatOut, rtLightDirection: vec3f,
    rtLightColor: vec3f, previous: DirectResponse) -> DirectResponse {
  var rtResponse = previous;
  switch program {
    ${directCases}
    default: {}
  }
  return rtResponse;
}` : ""}

// Evaluate the same GGX distribution, Smith visibility and Fresnel functions
// used by the path tracer. Bound the width at a finite light's angular radius.
fn lighting(p: vec3f, m: MatOut, ng: vec3f, view: vec3f, f0: vec3f, coat: vec2f, baseWeight: f32,
    fx: PhysicalHit, tangent: vec3f, transmit: f32, open: f32, flags: u32${directCases || lightCases ? ", point: MatIn" : ""}${directCases ? ", props: Material, program: u32" : ""}) -> vec4f {
  let n = m.normal;
  ${directCases ? "var custom: DirectResponse;" : ""}
  ${physicalFlags & modelLighting ? `let model = u32(fx.model.x);
  if (model == MATCAP) { return vec4f(m.base * captureColor(fx.model,n,view),1); }
  if (model == NORMAL_VIEW) { return vec4f(normalColor(n,view),1); }
  if (model == SHADOW_MASK && (flags & 512u) == 0u) { return vec4f(m.base,0); }
  var unshadowed = 1.0;` : ""}
  let nov = max(1e-4, dot(view, n));
  let diffuse = m.base * (1.0-m.metallic) * (1.0-transmit) / PI;
  let f90 = mix(m.specular,1.0,m.metallic);
  let sheen = max(fx.sheen.r,max(fx.sheen.g,fx.sheen.b));
  let sheenV = clothAlbedo(fx.sheenRoughness,nov);
  var ambient = mix(params.ground.rgb, params.sky.rgb, 0.5 + 0.5 * dot(n, params.up.xyz));
  var count = u32(params.settings.w);
  var cell = 0u;
  ${listed ? `let localIndex = flags >> 10u;
  let list = select(u32(params.sky.w),localIndex,localIndex != 0u);
  if (list != 0u) {
    let header = listedVector(list,0u);
    ambient = header.rgb;
    count = u32(header.w);
    cell = lightCell(list,p);
  }` : ""}
  let indirectDiffuse = diffuse*(1.0-saturate(sheen*sheenV)) + fx.sheen*sheenV/PI;
  let diffuseWeight = 1.0-fx.backdrop.a;
  let irradianceWeight = baseWeight * indirectDiffuse * (saturate(fx.ao)*diffuseWeight);
  var light = irradianceWeight * (fx.irradiance + open * ambient) + baseWeight * fx.backdrop.rgb * fx.backdrop.a;
  var walk = walkLights(count,cell);
  for (var i = nextLight(&walk); i != NO_LIGHT; i = nextLight(&walk)) {
    var source: vec4f;
    var energy: vec4f;
    var falloff: vec4f;
    var spot: vec3f;
    var radius: f32;
    var casterMask: u32;
    ${listed ? `if (list != 0u) {
      let local = listedLight(list+1u+i);
      source = listedSource(local);
      energy = local.energy;
      falloff = local.falloff;
      spot = local.spot.xyz;
      casterMask = listedMask(local);
      radius = local.spot.w;
      ${lightCases ? `if (source.w < -1.0) {
        let term = lightTerm(point,u32(source.x),properties[u32(source.y)]);
        if (source.w == -2.0) {
          light += irradianceWeight * term[0];
          continue;
        }
        source = vec4f(term[1],0);
        energy = vec4f(term[0],0);
        radius = 0.0;
      }` : ""}
      if (source.w < 0.0) {
        light += open * irradianceWeight * mix(falloff.rgb, energy.rgb, 0.5 + 0.5 * dot(n,source.xyz));
        continue;
      }
    } else` : ""} {
      source = params.lights[i];
      energy = params.intensities[i];
      falloff = params.falloff[i];
      spot = params.spotDirections[i].xyz;
      casterMask = shadowMask(i);
      radius = params.radii[i];
    }
    // Keep bindings stable while a light is switched off. A conventional
    // lobe contributes exactly zero here, including any cast shadow. A
    // catcher still needs its mask and a custom direct model may use the
    // direction alone, so both must retain the original invocation.
    if (all(energy.rgb == vec3f(0))${physicalFlags & modelLighting ? " && model != SHADOW_MASK" : ""}${directCases ? " && model != DIRECT_MODEL" : ""}) { continue; }
    let delta = source.xyz - p * min(1.0,source.w);
    let dist = max(length(delta), 0.0001);
    var l = delta / dist;
    var attenuation = 1.0;
    ${listed ? `if (source.w == 2.0) {
      ${physicalFlags & modelLighting ? "if (model != 0u && model != SSS) { continue; }" : ""}
      let vector = rectangleIrradiance(delta,falloff.xyz,spot);
      attenuation = length(vector);
      if (attenuation < 1e-7) { continue; }
      l = vector/attenuation;
      radius = .5*dist*sqrt(attenuation/PI);
    } else` : ""} if (source.w > 0.5) {
      attenuation = localAttenuation(falloff, dist, dot(l,spot));
    }
    let nol = max(0.0, dot(n,l));
    let col = saturate(dot(fx.coatNormal,l));
    let frontLit = max(nol,coat.x*col) > 0.0 && dot(ng,l) > 0.0;
    if (attenuation > 0.0 && (frontLit${physicalFlags & modelLighting ? " || model == TOON || model == SSS || model == SHADOW_MASK" : ""}${directCases ? " || model == DIRECT_MODEL" : ""})) {
      let limit = select(params.settings.z, lampDistance(dist, radius, vec2f(0)), source.w > 0.5);
      var visibility = vec3f(1);
      if (energy.w > 0.0) {
        let side = select(-ng,ng,dot(ng,l)>=0.0);
        visibility = lightVisibility(p + side * params.settings.x, l, limit, casterMask);
      }
      ${physicalFlags & modelLighting ? `if (model == SHADOW_MASK) {
        // ShadowMaskModel keeps the receiver color and multiplies the
        // per-light shadow masks. No BRDF, irradiance or ambient fill.
        unshadowed *= mix(1.0,visibility.r,saturate(energy.w));
        continue;
      }` : ""}
      ${directCases ? `if (model == DIRECT_MODEL) {
        let color = energy.rgb * attenuation * mix(vec3f(1), visibility, energy.w);
        custom = directModel(point,props,program,m,l,color,custom);
        continue;
      }` : ""}
      let h = unitOr(view + l,n);
      ${finiteLightSpecular ? `let disk = source.w == 1.0 && radius > 0.0 && dot(fx.grain,fx.grain) < 1e-6 &&
        fx.retro <= 0.0${listed ? " && localIndex == 0u" : ""};
      let spread = select(radius / dist, 0.0, disk);` : "let spread = radius / dist;"}
      let a = clamp(max(m.roughness*m.roughness, spread), 0.035, 1.0);
      var response = vec3f(0);
      ${physicalFlags & modelLighting ? `if (model == TOON) {
        response = diffuse * diffuseWeight * toonIrradiance(fx.model,dot(n,l));
      } else if (model == PHONG || model == LAMBERT) {
        response = diffuse * diffuseWeight * nol;
        if (model == PHONG) { response += phongLobe(fx,n,h,view) * m.specular * nol; }
      } else` : ""} if (frontLit && nol > 0.0) {
        var spec = specularBRDF(f0,f90,fx,n,tangent,view,l,h,a,nov,nol);
        ${finiteLightSpecular ? `if (disk) {
          spec *= diskSpecularWeight(a,saturate(dot(n,h)),saturate(dot(view,h)),dot(n,view),dist*dist,radius);
        }` : ""}
        if (fx.retro > 0.0) {
          let v = reflect(-view,n);
          let retro = specularBRDF(f0,f90,fx,n,tangent,v,l,unitOr(v+l,n),a,nov,nol);
          spec = mix(spec,retro,saturate(fx.retro));
        }
        response = diffuse * diffuseWeight * roughDiffuse(fx.diffuseRoughness,nov,nol,dot(view,l)) + spec;
        if (sheen > 0.0) {
          let energy = max(sheenV,clothAlbedo(fx.sheenRoughness,nol));
          response = response*(1.0-saturate(sheen*energy)) + cloth(fx,saturate(dot(n,h)),nov,nol);
        }
        response *= baseWeight*nol;
      }
      ${physicalFlags & modelLighting ? "if (model == SSS) { response += subsurface(fx,n,view,l) * diffuseWeight * baseWeight; }" : ""}
      if (frontLit && coat.x > 0.0 && col > 0.0) {
        let ca = clamp(max(coat.y * coat.y, spread), 0.035, 1.0);
        let cov = max(1e-4,dot(view,fx.coatNormal));
        let cnh = saturate(dot(fx.coatNormal,h));
        let vh = saturate(dot(view,h));
        let lobe = clearcoat_ggx(ca*ca,cnh,cov,col,vh);
        ${finiteLightSpecular ? "let weight = diskSpecularWeight(ca,cnh,vh,dot(fx.coatNormal,view),dist*dist,select(0.0,radius,disk));" : ""}
        response += vec3f(col * coat.x * lobe${finiteLightSpecular ? " * weight" : ""});
      }
      light += response * energy.rgb * attenuation * mix(vec3f(1), visibility, energy.w);
    }
  }
  ${physicalFlags & modelLighting ? "if (model == SHADOW_MASK) { return vec4f(m.base,1.0-unshadowed); }" : ""}
  ${directCases ? `if (model == DIRECT_MODEL) {
    return vec4f(mix(custom.diffuse,fx.backdrop.rgb,fx.backdrop.a)+custom.specular,1);
  }` : ""}
  return vec4f(light,1);
}

${gradientWGSL}
fn environment(d: vec3f) -> vec3f {
  let local = (params.envBasis * d).xyz;
  let tint = skyMultiplier(d);
  let radiance = tint * params.env.y;
  if (params.env.x < 0.0) { return cubeAt(params.env.x, vec3f(-local.x, local.yz), 0.0).rgb * radiance; }
  let st = env_uv(vec3f(local.z, local.y, -local.x));
  return mapAt(params.env.x, vec2f(st.x,1.0-st.y), false).rgb * radiance;
}

// Ambient and hemisphere lights as radiance. Integrated over the cosine
// lobe they give Three's irradiance, and since r188 they also light gloss.
fn ambientRadiance(d: vec3f, list: u32) -> vec3f {
  ${listed ? `if (list != 0u) {
    var light = listedVector(list,0u).rgb;
    let skies = u32(listedVector(list,2u).z);
    for (var i = 0u; i < skies; i++) {
      let l = listedLight(list+1u+i);
      light += select(l.falloff.rgb,l.energy.rgb,dot(d,l.source.xyz) > 0.0);
    }
    return light / PI;
  }` : ""}
  return select(params.ground.rgb,params.sky.rgb,dot(d,params.up.xyz) > 0.0) / PI;
}

// Everything a ray can find beyond the geometry. A traced lobe replaces all
// of Three's indirect light, so this is the only place that adds it. The list
// names the lights of the surface the ray left.
fn distantRadiance(d: vec3f, list: u32) -> vec3f {
  let ambient = ambientRadiance(d,list);
  if (params.env.x == 0.0) { return ambient; }
  return environment(d) + ambient;
}

// Soft shoulder on isolated, extremely bright indirect samples. Preserve
// hue and leave ordinary HDR colours and sharp reflections alone.
fn limitRadiance(value: vec3f, ceiling: f32) -> vec3f {
  let peak = max(max(value.r, value.g), value.b);
  let knee = ceiling * 0.5;
  let e = max(peak-knee, 0.0);
  return value * select(1.0, (knee + knee*e/(knee+e))/max(peak,1e-6), e > 0.0);
}

${decals ? decalsWGSL : ""}
${reflection.code}
${sharesRadiance && reflection.lightsHits ? screenLightWGSL : ""}
${continued ? indirectLighting(!!(physicalFlags & modelLighting)) : ""}
${sceneFog || localMedia ? mediaWGSL(sceneFog,localMedia,volumes,listed) : ""}
${physicalFlags & spectral ? "var<private> splitSpectrum: bool;" : ""}
${continued ? `var<private> diffuseSeed: u32;
fn pathSeed(cell: vec2u, sampleSlot: u32, mirror: bool) -> u32 {
  let spacing = select(diffuseStride, reflectionStride, mirror);
  let logical = cell / u32(spacing / stride);
  return hash_hp(logical.x ^ (logical.y << 16u) ^ (sampleSlot * 0x9e3779b9u));
}` : ""}
${queued ? hitQueueWGSL(candidates, diffuseBounces, sharesRadiance) : ""}
fn spectralPath(start: vec3f, dir: vec3f, segments: u32, specularRay: bool, band: f32) -> vec4f {${reflection.before}
  var result = vec3f(0);
  var throughput = vec3f(1);
  var origin = start;
  var d = dir;
  var step = 0u;
  var firstHit = 0.0;
  var localFallback = vec4f(0);
  ${sharesRadiance ? `// Until the path bends it can start or end at a distance.
  var begin = pathFrom;
  var reach = pathEnd();` : "let begin = 0.0; let reach = params.up.w;"}
  var lights = ${sharesRadiance ? "select(u32(params.sky.w),pathLights,pathLights != 0u)" : "u32(params.sky.w)"};
  // Layer crossings and refractions do not consume the specular bounce budget.
  ${layers ? "var sheets = 0u; var lastSheet = -1.0; let layerBudget = u32(params.spotDirections[0].w);" : ""}
  let crossingBudget = u32(params.spotDirections[1].w);
  var crossings = 0u;
  ${sceneFog || localMedia ? "var travelled = 0.0;" : ""}
  for (var ix = 0u; ix < segments + crossingBudget${layers ? " + layerBudget" : ""}; ix++) {
    ${layers ? "let passed = max(begin, lastSheet);" : ""}
    ${queued ? "var hit = firstIntersection; if (ix > 0u) {" : ""}
    var q: ray_query;
    ${reflection.event("pathQueries")}
    ${layers ? `let pathMask = select(select(4u,16u,crossings>=crossingBudget),
      select(32u,2u,crossings>=crossingBudget),sheets>=layerBudget);` :
      "let pathMask = select(4u,16u,crossings>=crossingBudget);"}
    ${layers ? `// A blended sheet does not bend the ray. Advance tMin on the
    // original ray instead of nudging a rounded world position, which
    // can hit the same sheet twice at large distances or grazing angles.
    let advance = max(max(1e-5,params.settings.x*0.05),passed*2.3841858e-7);
    let lower = select(begin,min(passed + advance,reach),lastSheet>=0.0);
    lastSheet = -1.0;` : ""}
    ${traceQuery("q", "pathMask", "reach", "d", candidates, false, layers, "pathMask", layers ? "lower" : "begin")}
    ${queued ? `let next = rayQueryGetCommittedIntersection(&q);
    hit = SurfaceIntersection(next.kind,next.t,next.instance_custom_data,next.geometry_index,next.primitive_index,
      next.barycentrics,next.front_face,next.object_to_world,next.world_to_object);
    }` : "let hit = rayQueryGetCommittedIntersection(&q);"}
    ${localMedia ? `// Evaluate the bounded field once, including on a sky ray.
    // Keep the march outside both branches, before loading the surface.
    ${sceneFog ? `var inFog = false;
    if (hit.kind != 0u) {
      let opt = resolveHit(hit.instance_custom_data,hit.geometry_index,hit.primitive_index).row.optics;
      inFog = (u32(properties[u32(select(opt.y,-1.0-opt.y,opt.y<0.0))].bump.w) & 1u) == 0u;
    }` : ""}
    let endpoint = origin+d*select(hit.t,reach,hit.kind==0u);
    let air = mediumSegment(origin+d*${layers ? "passed" : "begin"},endpoint,travelled,${sceneFog ? "inFog" : "false"});
    result += throughput * air.rgb;
    throughput *= air.w;` : ""}
    if (hit.kind == 0u) {
      result += throughput * select(${sharesRadiance ? "farLight(d,lights,reach < params.up.w)" : "distantRadiance(d,lights)"}, localFallback.xyz, localFallback.w > 0.0);
      break;
    }
    if (ix == 0u) { firstHit = min(hit.t, 65504.0); }
    let resolved = resolveHit(hit.instance_custom_data, hit.geometry_index, hit.primitive_index);
    var row = resolved.row;${reflection.hit}
    let p = origin + d * hit.t;
    rayFront = hit.front_face;
    rayModel = hit.object_to_world;
    rayInverse = hit.world_to_object;
    ${soft ? "var" : "let"} h = readSurface(resolved, hit.barycentrics, p, d, step+1u);
    ${soft ? "if (row.inputs.x < 0.0 && (u32(row.inputs.y) & 4u) != 0u) { h.input.power = nextOpaqueDistance(p,d); }" : ""}
    let ng = h.input.ng;
    let props = properties[u32(select(row.optics.y, -1.0-row.optics.y, row.optics.y < 0.0))];
    ${sharesRadiance ? `if (begin > 0.0 && (u32(props.bump.w) >> 1u) == select(1u,2u,hit.front_face)) {
      pathBehind = true;
      break;
    }` : ""}
    ${sceneFog && !localMedia ? `// The air in front of a surface belongs to the ray. The cache holds
    // what leaves the surface, so this comes before any use of it.
    let air = mediumSegment(origin+d*${layers ? "passed" : "begin"},p,travelled,(u32(props.bump.w) & 1u) == 0u);
    result += throughput * air.rgb;
    throughput *= air.w;` : ""}
    ${sceneFog ? (layers ? "travelled += hit.t - passed;" : "travelled += hit.t - begin;") : ""}
    ${sharesRadiance ? `// Opaque lit surfaces share their light between rays. A narrow lobe or
    // a nearby hit needs more detail than a cell holds. It only shares the
    // indirect light that arrives.
    let cacheable = row.geometry.w <= 0.5 && (u32(row.inputs.w) & 2u) == 0u${layers ? " && row.optics.z < 2.0" : ""};
    if (cacheable && !pathShades && hit.t * pathSpread > cellWidth(p)) {
      let light = hitLight(p, ng, d, false);
      if (gridRays && (pathTrains || light.w == 0.0)) {
        markCell(findCell(p, ng, d, true, false), pathMarks | ASKS_LEAVING, p, ng, u32(row.inputs.w) >> 10u);
      }
      countLookup(light.w > 0.0);
      if (light.w > 0.0) {
        result += throughput * light.rgb;
        break;
      }
    }
` : ""}
    let layer = surface(h.input, h.row, props);
    let finish = ${decals ? "projected(p, ng, -d, layer, step+1u)" : "layer"};
    ${sharesRadiance ? "var" : "let"} m = finish.value;
    let coat = finish.coat;
    let fx = finish.fx;
    let tangent = h.input.t*fx.grain.x + h.input.b*fx.grain.y;
    let nov = saturate(dot(-d, m.normal));
    let coatF = coat.x * f_schlick(vec3f(0.04), vec3f(1), saturate(dot(-d,fx.coatNormal))).x;
    let baseWeight = 1.0 - coatF;
    let sheet = ${layers ? "row.optics.z >= 2.0" : "false"};
    var coverage = 1.0;
    if (sheet || (u32(row.inputs.w) & 2u) != 0u) {
      setChannels(row,resolved.triangle,hit.barycentrics);
      let vertexAlpha = select(1.0,-1.0-row.optics.w,sheet && row.optics.w < 0.0);
      coverage = saturate(vertexAlpha * m.opacity * h.input.custom.a * props.coverage.x * mapAt(props.coverage.z,h.uv,true).r);
      ${layers ? `if (sheet) {
        lastSheet = hit.t;
        if (coverage <= 0.0 && row.optics.z < 17.0) { continue; }
      }` : ""}
    }
    // Continue through primary transmission and sheets, stopping at
    // the first scattering event. A window can hide a bright source.
    ${queued ? "" : "if (step == 0u && specularRay) { noteEmitter(hit.instance_custom_data, hit.primitive_index, p, throughput * coverage * baseWeight * m.emissive); }"}
    // Share lighting and its shadow queries across opaque and layered hits
    // so drivers only inline the secondary material program once.
    ${sharesRadiance ? "var" : "let"} f0 = specularBase(m,fx);
    let transmission = select(saturate(fx.transmission * (1.0-m.metallic)),0.0,sheet);
    ${sharesRadiance ? `// A mirror looks different to every ray.
    let polished = coat.x > 0.0 || (m.roughness < 0.25 && max(f0.r,max(f0.g,f0.b)) > 0.1);
    let stores = pathShades && cacheable && !polished && transmission <= 0.0;
    // Rays from all directions read a cell. Spread the gloss over all of them,
    // or it keeps the highlight that one direction happens to see.
    if (stores${physicalFlags & modelLighting ? " && fx.model.x == 0.0" : ""}) {
      let gloss = glossShare(saturate(f0),clamp(m.roughness,0.02,1.0),clamp(nov,1e-4,1.0));
      m.base = m.base * (1.0-m.metallic) * (1.0-gloss) + gloss;
      m.metallic = 0.0;
      m.specular = 0.0;
      f0 = vec3f(0);
    }` : ""}
    ${continued ? `// The first segment selects the budget. The material at this hit
    // selects the next lobe. A diffuse receiver can see the environment
    // reflected in a metal wall, even with one primary reflection segment.
    let standard = finish.localEnv.w == 0.0 && coat.x == 0.0 && fx.backdrop.a == 0.0 && nov > 0.0${physicalFlags & modelLighting ? " && fx.model.x == 0.0" : ""};
    ${physicalFlags & modelLighting ? "let model = u32(fx.model.x);" : ""}
    let matte = ${physicalFlags & modelLighting ? "model == 0u || model == LAMBERT || model == PHONG || model == SSS" : "true"};
    let solid = !sheet && transmission <= 0.0 && coverage >= 1.0;
    let scatters = matte && !specularRay;
    let onward = step + 1u < segments && ${reflected ? `(!specularRay || step + 1u < ${diffuseBounces}u)` : "!specularRay"} && solid && (standard || scatters)${sharesRadiance ? " && !stores" : ""};` : ""}
    ${sharesRadiance ? `var arriving = vec4f(0);
    var response = vec3f(0);` : ""}
    var lit = vec4f(0.0,0.0,0.0,1.0);
    if (row.geometry.w <= 0.5) {
      // Ambient light fills a surface where the path ends. A path that
      // carries on finds it at the far end, behind any occluder.
      ${sharesRadiance ? "var" : "let"} fill = ${continued ? "select(1.0,0.0,onward)" : "1.0"};
      ${sharesRadiance ? `// The cache knows how much of it gets here, and what other surfaces add.
      if (cacheable && !(onward && standard)) {
        ${reflection.lightsHits ? "if (specularRay) { arriving = screenLight(p, d); }" : ""}
        // Next to the surface the ray left, a cell can reach behind it.
        if (arriving.w == 0.0 && (stores || hit.t > gatherWidth(p))) {
          arriving = hitLight(p, ng, d, true);
          if (pathMarks != 0u && (pathTrains || arriving.w == 0.0)) { markCell(findCell(p, ng, d, true, true), pathMarks | ASKS_ARRIVING, p, ng, u32(row.inputs.w) >> 10u); }
        }
      }
      if (stores && arriving.w == 0.0) { arriving = vec4f(openLight(ng), 1.0); }
      if (arriving.w > 0.0) { fill = 0.0; }` : ""}
      lit = lighting(p,m,ng,-d,f0,coat,baseWeight,fx,tangent,transmission,fill,u32(row.inputs.w)${directCases || lightCases ? ",h.input" : ""}${directCases ? ",props,u32(h.row.emission.w)" : ""});
      ${sharesRadiance ? `if (arriving.w > 0.0) {
        // Rays and a material's own environment bring the light of a lobe too.
        let gloss = finish.localEnv.w == 0.0;
        let continues = step + 1u < segments && !onward && transmission <= 0.0 && coverage >= 1.0;
        response = evenResponse(m,fx,f0,coatF,nov,transmission,
          vec3f(select(1.0,0.0,onward),
            select(0.0,1.0,gloss && !(continues && m.roughness <= 0.22)),
            select(0.0,1.0,gloss && !(continues && coat.x > 0.0 && coat.y <= 0.22))));
        if (!stores) { lit += vec4f(response * arriving.rgb,0.0); }
      }` : ""}
    }
    ${layers ? `if (sheet) {
      // An additive emitter leaves the background untouched.
      let additive = row.optics.z >= 5.0 && row.optics.z < 8.0;
      var radiance = baseWeight * m.emissive + lit.rgb;
      var alpha = coverage * lit.a;
      ${outputCases ? `let adjusted = finalColor(h.input,h.row,props,vec4f(radiance,alpha));
      radiance = adjusted.rgb;
      alpha = saturate(adjusted.a);` : ""}
      if (customLayer(row.optics.z)) {
        let blend = customBlend(row.optics.z,radiance,alpha);
        result += throughput * blend.added;
        throughput *= blend.weight;
      }
      else if (row.optics.z >= 14.0) { throughput *= max(vec3f(0),1.0-alpha*radiance); }
      else if (row.optics.z >= 11.0) { throughput *= mix(vec3f(1),radiance,alpha); }
      else {
        result += throughput * alpha * radiance;
        if (!additive) { throughput *= 1.0-alpha; }
      }
      sheets++;
      ${reflection.event("transparentLayers")}
      if (all(abs(throughput) < vec3f(0.001))) { ${reflection.event("attenuatedStops")} break; }
      continue;
    }` : ""}
    ${outputCases ? `var radiance = baseWeight*m.emissive;
    if (row.geometry.w > 0.5) {
      result += throughput * coverage * finalColor(h.input,h.row,props,vec4f(radiance,coverage)).rgb;
      break;
    }` : `result += throughput * coverage * baseWeight * m.emissive;
    if (row.geometry.w > 0.5) { break; }`}
    let shaded = lit.rgb;
    ${outputCases ? `let adjusted = finalColor(h.input,h.row,props,vec4f(radiance+shaded,coverage));
    if ((u32(row.inputs.w) & 2u) != 0u) { coverage = saturate(adjusted.a); }
    result += throughput * coverage * adjusted.rgb;` : "result += throughput * coverage * shaded;"}
    localFallback = finish.localEnv;
    if (transmission > 0.0 || coverage < 1.0) {
      if (crossings >= crossingBudget) { break; }
      crossings++;
      ${reflection.event("transmissionCrossings")}
      var ior = fx.ior;
      ${physicalFlags & spectral ? `if (fx.dispersion > 0.0 && transmission*coverage > 0.0 && specularRay) {
        splitSpectrum = true;
        ior = max(1.0,ior + band*(ior-1.0)*fx.dispersion*0.025);
      }` : ""}
      let eta = select(1.0/ior, ior, hit.front_face);
      let normal = select(ng,m.normal,dot(m.normal,-d)>1e-4 && dot(ng,m.normal)>0.0);
      let fresnel = fresnel_dielectric(saturate(dot(-d,normal)), eta);
      var next = refract(d, normal, 1.0/eta);
      if (dot(next,next) > 0.1 && dot(next,ng) > 0.0) { next = refract(d,ng,1.0/eta); }
      if (dot(next,next) < 0.1 && coverage > 0.0 && transmission > 0.0) {
        d = reflect(d,ng);
        origin = p + ng * params.settings.x;
      } else {
        // Carry uncovered background and transmission on one continuation
        // ray. Zero coverage must leave both color and direction unchanged.
        var transmitted = baseWeight * transmission * (1.0-fresnel) * select(vec3f(1.0),m.base,hit.front_face);
        if (fx.attenuation.w > 0.0) {
          let thickness = max(0.0,fx.thickness)/max(length(rayInverse*vec4f(next,0)),1e-6);
          let lengthInGlass = select(select(${layers ? "hit.t - passed" : "hit.t"},0.0,hit.front_face),
            select(0.0,thickness,hit.front_face), (u32(row.inputs.w) & 4u) != 0u);
          transmitted *= pow(clamp(fx.attenuation.rgb,vec3f(0.0001),vec3f(1)),vec3f(lengthInGlass/fx.attenuation.w));
        }
        throughput *= mix(vec3f(1),transmitted,coverage);
        if (all(abs(throughput)<vec3f(0.0001))) { ${reflection.event("attenuatedStops")} break; }
        d = unitOr(mix(d,next,coverage*transmission),d);
        origin = p - ng * params.settings.x;
      }
      ${sharesRadiance ? "begin = 0.0; reach = params.up.w;" : ""}
      continue;
    }
    step++;
    ${listed ? `let ownLights = u32(row.inputs.w) >> 10u;
    lights = select(u32(params.sky.w),ownLights,ownLights != 0u);` : ""}
    ${continued ? `if (onward) {
      let pair = sobol_pair(u32(params.radii.w), hash_hp(diffuseSeed ^ step));
      if (standard) {
        let bounce = indirectSample(m,saturate(f0),-d,pair);
        throughput *= bounce.weight * saturate(fx.ao);
        if (dot(ng,bounce.direction) <= 0.0 || all(abs(throughput) < vec3f(0.001))) { break; }
        ${reflected ? reflection.event("reflectedSegments") : ""}
        d = bounce.direction;
        ${sharesRadiance ? "pathSpread = max(pathSpread, m.roughness * m.roughness);" : ""}
        origin = p + ng * params.settings.x;
        continue;
      }
      // Keep the cosine estimate for layered and non-standard diffuse
      // hits. Their reflection paths still use the lobes below.
      if (scatters) {
        let weight = baseWeight * (1.0 - m.metallic) * saturate(fx.ao) * (1.0 - fx.backdrop.a);
        throughput *= weight * saturate(m.base) * (1.0 - saturate(f0));
        if (all(abs(throughput) < vec3f(0.001))) { break; }
        let phi = 2.0 * PI * pair.y;
        let xy = sqrt(pair.x) * vec2f(cos(phi), sin(phi));
        d = basis(m.normal) * vec3f(xy, sqrt(max(0.0, 1.0 - pair.x)));
        ${sharesRadiance ? "pathSpread = 1.0;" : ""}
        if (dot(ng, d) <= 0.0) { break; }
        origin = p + ng * params.settings.x;
        localFallback = vec4f(0);
        continue;
      }
    }` : ""}
    // One continuation ray shared by the two lobes. At the final segment
    // a local probe supplies only the unresolved specular term.
    let baseSpec = baseWeight * reflectedColor(f0,mix(m.specular,1.0,m.metallic),nov,fx.film) * saturate(fx.ao) * (1.0-saturate(m.roughness));
    let coatSpec = vec3f(coatF * (1.0-coat.y));
    let baseRay = step < segments && m.roughness <= 0.22;
    let coatRay = step < segments && coat.x > 0.0 && coat.y <= 0.22;
    if (localFallback.w > 0.0) {
      result += throughput * localFallback.xyz * (select(baseSpec,vec3f(0),baseRay) + select(coatSpec,vec3f(0),coatRay));
    }
    ${sharesRadiance ? `if (stores) {
      pathShaded = Shaded(max(result, vec3f(0)), response, true);
      break;
    }` : ""}
    if (!baseRay && !coatRay) { break; }
    throughput *= select(vec3f(0),baseSpec,baseRay) + select(vec3f(0),coatSpec,coatRay);
    if (all(abs(throughput)<vec3f(0.0001))) { ${reflection.event("attenuatedStops")} break; }
    ${reflection.event("reflectedSegments")}
    d = reflect(d, select(m.normal,fx.coatNormal,coatRay && (!baseRay || coatSpec.x > max(baseSpec.r,max(baseSpec.g,baseSpec.b)))));
    origin = p + ng * params.settings.x;
  }
  return vec4f(result, firstHit);
}

// One ordinary path for all non-dispersive hits, even in a scene that
// contains glass. Split only a specular path that actually crossed a prism.
fn incoming(start: vec3f, dir: vec3f, segments: u32, specularRay: bool) -> vec4f {
  ${physicalFlags & spectral ? `splitSpectrum = false;
  var rgb = vec4f(0);
  for (var lane = 0u; lane < 3u; lane++) {
    let band = select(0.0,select(-1.0,1.0,lane==2u),lane!=0u);
    let color = spectralPath(start,dir,segments,specularRay,band);
    if (lane == 0u) {
      if (!splitSpectrum) { return color; }
      rgb = color;
    } else if (lane == 1u) {
      ${reflection.event("spectralRays")}
      rgb.r = color.r;
    }
    else {
      ${reflection.event("spectralRays")}
      rgb.b = color.b;
    }
  }
  return rgb;` : "return spectralPath(start,dir,segments,specularRay,0.0);"}
}
${sharesRadiance ? gatherWGSL(queued ? `var q: ray_query;
  ${traceQuery("q", "4u", "pathEnd()", "d", candidates, false, false, "4u", "pathFrom")}
  let hit = rayQueryGetCommittedIntersection(&q);
  if (hit.kind == 0u) { return vec4f(farLight(d,select(u32(params.sky.w),pathLights,pathLights != 0u),pathEnd() < params.up.w),0); }
  firstIntersection = SurfaceIntersection(hit.kind,hit.t,hit.instance_custom_data,hit.geometry_index,hit.primitive_index,
    hit.barycentrics,hit.front_face,hit.object_to_world,hit.world_to_object);` : "") : ""}

${queued ? `fn traceDirections(${sampleArguments}) {
${sampleDirections(continued, true)}
    classifyHit(origin, d, sampleAddress(cell, ${continued ? "sampleSlot" : "ray"}), mirror, select(1.0, a, mirror), ray == 0u || ray == samples);
  }
}` : ""}
fn indirect(pane: bool, ${sampleArguments}) -> mat2x4f {
  var diffuse = vec3f(0);
  var specular = vec4f(0);
  var hits = 0.0;
${sampleDirections(continued, false)}
    ${queued ? "" : "primaryEmitter = 0u; primaryEmission = 0.0;"}
    ${queued ? `let hit = rayValues[sampleAddress(cell, ${continued ? "sampleSlot" : "ray"})];` :
      `${sharesRadiance ? "beginPath(cell, sampleSlot, mirror, select(1.0, a, mirror), ray == 0u || ray == samples);" : ""}
    let hit = incoming(origin, d, select(${diffuseBounces}u,u32(params.bounce.z),mirror), mirror);`}
    if (diffuseShare > 0.0) {
      // A single ray cannot distinguish a rare outlier from a bright
      // diffuse return. With spatial support, keep the same emergency
      // ceiling as a smooth reflector and test the footprint at resolve.
      diffuse += limitRadiance(hit.rgb, select(6.0,48.0,filterIrradiance)) * diffuseShare;
    }
    if (mirror || glossShare > 0.0) {
      let ceiling = mix(48.0, 5.0, smoothstep(0.0,0.34,rough));
      var light = limitRadiance(hit.rgb, ceiling);
      ${queued ? "" : `// Only the ordinary sequence trains the distribution. Undo MIS
      // here so that successfully guiding a light cannot erase its vote.
      if (mirror && primaryEmitter != 0u && !fromCone) {
        learnEmitter(origin, light, weight, rough);
      }`}
      if (mirror && hit.w > 0.0) { hits += pdfRatio; }
      // Three keeps the primary sky on transparent draws. Return only
      // the change to it, including attenuation on an unobstructed ray.
      if (pane) { light -= limitRadiance(distantRadiance(d,u32(params.sky.w)), ceiling); }
      specular += vec4f(light * weight * glossShare, select(0.0, hit.w * pdfRatio, mirror));
    }
  }
  // A miss has no hit distance. Counting it as a zero-distance hit would
  // move the virtual image whenever the sample budget changed.
  let resolved = specular / vec4f(vec3f(max(specWeight, 1e-5)), max(1e-30, hits));
  // Keep RGB normalized for passes that bypass spatial reconstruction.
  // Diffuse alpha carries the mean glossy sample weight to the resolve.
  return mat2x4f(vec4f(diffuse * PI, specWeight), resolved);
}
`;
