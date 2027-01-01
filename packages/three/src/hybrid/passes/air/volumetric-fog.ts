/// <reference types="@webgpu/types" />
import * as THREE from "three/webgpu";
import { backgroundIntensity, densityFogFactor, int, mix, positionView, rangeFogFactor, screenUV, texture3D, uniform, vec3, vec4 } from "three/tsl";
import { raysWGSL, shadowQuery } from "../hits/alpha.ts";
import type { Resources } from "../../graph/graph.ts";
import { lightWalkWGSL } from "../../tables/lights/light-grid.ts";
import { lampAt, lightListsWGSL } from "../../tables/lights/light-table.ts";
import type { HybridStats } from "../../settings/options.ts";
import type { Feature, FeatureScene, FeatureSetup, FeatureView } from "../../view/feature.ts";
import { pixelsWGSL } from "../../shared/pixels.ts";
import type { EffectShader, FeatureSwitches, ViewProgram } from "../../shared/program.ts";
import type { ViewRecording } from "../../shared/recording.ts";
import type { ViewParams } from "../../shared/view.ts";
import { cellShiftWGSL, cellsWGSL, type CellPlan } from "../../shared/cells.ts";
import { airLightWGSL, type AirPasses } from "./light-volume.ts";

// The scene's fog, lit by the scene. Cells fill the view up to some distance. Each of them has the light that it turns
// towards the camera: of every lamp and the sun, with a shadow ray each, and of the surroundings from the light volume.
// The sum of the cells in front of a surface takes the place of the color of the fog. How dense it is stays with three.js.

/** Pixels along a side of a cell. */
const cell = 16;
/** Where the cells end, in metres. From there on the fog has its own color. */
const end = 60;
const plan: CellPlan = { slices: 64, octave: 32, depth: end / 3 }, { slices, octave, depth } = plan;
/** The mean cosine of the angle by which fog turns the light. */
const anisotropy = 0.2;
const passes = { lightFog: "fog light", sumFog: "fog sum" };

export class VolumetricFog implements Feature {
  static create({ device, options, diffuse }: FeatureSetup) {
    return options.volumetricFog && diffuse ? new VolumetricFog(device) : undefined;
  }

  static shaders(view: ViewProgram): EffectShader[] {
    return [
      { label: "fog", code: fogRaysWGSL(view), passes: { lightFog: passes.lightFog } },
      { label: "fog sum", code: fogSumWGSL(view), passes: { sumFog: passes.sumFog } },
    ];
  }

  private readonly device: GPUDevice;
  /** The light of the cells in this frame and in the last one. */
  private cells: GPUTexture[] = [];
  /** The average from the camera to a cell. */
  private readonly sum = new THREE.Storage3DTexture(1, 1, 1);
  private sampler?: GPUSampler;
  private turn = 0;
  private readonly backdrop = uniform(new THREE.Color()).setGroup(THREE.TSL.renderGroup);
  private readonly backdropNode = this.backdrop.div(backgroundIntensity.max(1e-6));
  private readonly color = uniform(new THREE.Color()).setGroup(THREE.TSL.renderGroup);
  /** Density, start and end. */
  private readonly density = uniform(new THREE.Vector3()).setGroup(THREE.TSL.renderGroup);
  /** The depth where the cells begin. */
  private readonly start = uniform(0).setGroup(THREE.TSL.renderGroup);
  /** How much of a surface at the end of the cells the fog hides. */
  private readonly filled = uniform(0).setGroup(THREE.TSL.renderGroup);

  constructor(device: GPUDevice) {
    this.device = device;
    this.sum.type = THREE.HalfFloatType;
    this.sum.generateMipmaps = false;
  }

  wanted({ fog, scene }: FeatureScene) { return fog && !scene.fogNode; }
  /** The light of the surroundings comes from there. */
  allowed(_: FeatureView, { lightVolume }: FeatureSwitches) { return lightVolume; }

  record(view: ViewRecording, resources: Resources, params: ViewParams) {
    const { graph } = view, { measureCells, lightFog, sumFog } = view.kernels<typeof passes & AirPasses>();
    const width = Math.ceil(view.width / cell), height = Math.ceil(view.height / cell);
    const { image } = this.sum as unknown as { image: { width: number; height: number; depth: number } };
    if (image.width !== width || image.height !== height || !this.cells.length) {
      this.cells.forEach(texture => texture.destroy());
      this.cells = [0, 1].map(() => this.device.createTexture({ label: "ThreeRT light in fog", dimension: "3d", format: "rgba16float",
        size: [width, height, slices], usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING }));
      this.sum.setSize(width, height, slices);
    }
    this.sampler ??= this.device.createSampler({ magFilter: "linear", minFilter: "linear" });
    const { fogDensity, fogStart, fogEnd, linearFog, cellStart } = params, far = end + cellStart;
    this.color.value.fromArray(params.fogColor);
    this.density.value.set(fogDensity, fogStart, fogEnd);
    this.start.value = cellStart;
    this.filled.value = linearFog ? THREE.MathUtils.smoothstep(far, fogStart, fogEnd) : 1 - Math.exp(-((fogDensity * far) ** 2));

    const cellDepth = graph.createTexture({ name: "depth of fog cells", width, height, format: "r32float" });
    graph.addDispatch(measureCells, { ...resources, cellDepthOut: cellDepth }, width, height);
    const [now, last] = [this.turn, 1 - this.turn].map(i => graph.import("light in fog", this.cells[i]!));
    graph.addDispatch(lightFog, { ...resources, cellDepth, volumeSampler: this.sampler, fogPast: last, fogOut: now },
      Math.ceil(width / 4), Math.ceil(height / 4), slices / 4);
    graph.addDispatch(sumFog, { ...resources, cellDepth, fogLight: now, fogOut: view.import("fog in front", this.sum) },
      Math.ceil(width / 8), Math.ceil(height / 8));
    this.turn = 1 - this.turn;
  }

  rest() { this.invalidate(); }
  /** The average of the last frames takes the change in by itself, in some 20 of them. */
  lightJumped() {}

  invalidate() {
    this.cells.forEach(texture => texture.destroy());
    this.cells = [];
  }

  /** three.js clears the picture to a plain background. To have fog in front of it, it has to be drawn. */
  plain({ background, backgroundNode }: THREE.Scene, renderer: THREE.WebGPURenderer) {
    const { autoClear, autoClearColor } = renderer;
    if (backgroundNode || !autoClearColor || (background ? !(background instanceof THREE.Color) : !autoClear || renderer.getClearAlpha() < 1)) return;
    if (background) this.backdrop.value.copy(background as THREE.Color);
    else renderer.getClearColor(this.backdrop.value);
    return this.backdropNode;
  }

  /** What stands for the color of the fog in front of a surface. */
  inFront(fog: THREE.Fog | THREE.FogExp2) {
    const { density: { x, y, z }, filled, color } = this;
    const factor = (fog as THREE.Fog).isFog ? rangeFogFactor(y, z) : densityFogFactor(x);
    // Behind the cells their light has a share of the whole.
    const at = vec3(screenUV, this.away().max(0).div(depth).add(1).log2().mul(octave / slices));
    return mix(color, texture3D(this.sum, at).level(int(0)).rgb, filled.div(factor.max(filled).max(1e-6)));
  }

  /** For the background, and for a sky that the application draws around everything. three.js leaves both without fog,
   * and behind the cells they have none, but the light of the cells is in front of them like of all the rest. */
  overSky(color: THREE.Node<"vec4">, { name, side, fog, blending }: THREE.Material & { fog?: boolean }) {
    const background = name === "Background.material";
    if (!background && (side !== THREE.BackSide || fog !== false || blending === THREE.AdditiveBlending)) return color;
    const lit = texture3D(this.sum, vec3(screenUV, 1)).level(int(0)).rgb;
    const share = background ? this.filled : this.away().greaterThan(end).select(this.filled, 0);
    return vec4(mix(color.rgb, lit, share), color.a);
  }

  /** How far a surface is from where the cells begin. */
  private away() {
    return positionView.z.negate().sub(this.start);
  }

  report(stats: HybridStats) {
    const { width, height } = (this.sum as unknown as { image: { width: number; height: number } }).image;
    stats.volumetricFogBytes = this.cells.length ? width * height * slices * 24 : 0;
  }

  dispose() {
    this.invalidate();
    this.sum.dispose();
  }
}

const fogWGSL = (pictures: boolean) => /* wgsl */ `
${cellShiftWGSL}
${airLightWGSL}
@group(0) var fogPast: texture_3d<f32>;
@group(0) var fogOut: texture_storage_3d<rgba16float, write>;

// The share of the light from a direction that goes on towards the camera.
fn phase(cosine: f32) -> f32 {
  const g = ${anisotropy};
  let d = 1.0 + g * g - 2.0 * g * cosine;
  return (1.0 - g * g) / (4.0 * PI * d * sqrt(d));
}
// What the lamps and the sun send towards the camera from here. A cell cannot show how bright it is right at a lamp: a
// lamp counts as at least as far away as the cell is wide.
fn lampsInFog(p: vec3f, ray: vec3f, cellWidth: f32) -> vec3f {
  let list = lightList(0u);
  var light = vec3f(0);
  var walk = walkLights(list, p);
  for (var i = nextLight(&walk); i != NO_LIGHT; i = nextLight(&walk)) {
    let lamp = ${lampAt(pictures, "i", "p")};
    let kind = lightKind(lamp);
    if (kind > AREA_LIGHT) { continue; }
    let to = towardsLight(lamp, p);
    let away = max(length(to), 1e-4);
    var d = to / away;
    var radius = lamp.radius;
    var strength = 1.0;
    if (kind == LOCAL_LIGHT) {
      strength = rangeWindow(lamp, away) * coneWindow(lamp, dot(d, lamp.direction)) / max(pow(length(vec2f(away, cellWidth)), lamp.decay), 0.01);
    } else if (kind == AREA_LIGHT) {
      let sum = rectangleIrradiance(lamp, p);
      strength = length(sum);
      if (strength < 1e-7) { continue; }
      d = sum / strength;
      radius = 0.5 * away * sqrt(strength / PI);
    }
    var arriving = lamp.color * strength * phase(dot(ray, d));
    if (all(arriving <= vec3f(0))) { continue; }
    if (lamp.shadow > 0.0) {
      let limit = select(params.shadowDistance, lampDistance(away, radius, vec2f(0)), kind != DISTANT_LIGHT);
      arriving *= mix(vec3f(1), lightVisibility(p, d, limit, lightCasters(lamp)), lamp.shadow);
    }
    light += arriving;
  }
  return light;
}

@compute @workgroup_size(4, 4, 4)
fn lightFog(@builtin(global_invocation_id) cell: vec3u) {
  let grid = cellGrid();
  if (any(cell >= grid)) { return; }
  // Behind every surface of its column. A lookup reaches half a slice further.
  if (sliceDepth(max(f32(cell.z) - 0.5, 0.0)) > textureLoad(cellDepth, cell.xy, 0).r) {
    textureStore(fogOut, cell, vec4f(0));
    return;
  }
  var last = vec4f(0);
  let before = cellBefore(cell);
  if (all(before >= vec3f(0)) && all(before < vec3f(1))) { last = textureSampleLevel(fogPast, volumeSampler, before, 0.0); }
  // A cell without a past takes several places at once.
  let count = select(4u, 1u, last.a > 0.0);
  var light = vec3f(0);
  for (var i = 0u; i < count; i++) {
    var at = vec3f(cell) + cellShift(params.frame - i);
    let front = cellFront(at);
    if (at.z > front && at.z < front + 1.0) { at.z = front; }
    let p = cellPoint(at);
    // The point itself can be at the eye.
    let ray = select(-params.eye, normalize(cellPoint(vec3f(at.xy, f32(SLICES))) - params.eye), params.perspective != 0.0);
    light += lampsInFog(p, ray, max(distance(p, cellPoint(at + 1.0)), 0.01)) +
      airLight(at.xy / vec2f(grid.xy), sliceDepth(max(at.z, 0.0)), ray, ${3 * anisotropy});
  }
  light /= f32(count);
  if (last.a > 0.0) { light = mix(light, last.rgb / last.a, 0.9); }
  textureStore(fogOut, cell, vec4f(min(light, vec3f(65000)), 1.0));
}
`;

const sumWGSL = /* wgsl */ `
@group(0) var fogLight: texture_3d<f32>;
@group(0) var fogOut: texture_storage_3d<rgba16float, write>;
// How much of the light of a surface three.js takes away between two depths.
fn fogBetween(near: f32, far: f32) -> f32 {
  if (params.linearFog != 0u) {
    return smoothstep(params.fogStart, params.fogEnd, far) - smoothstep(params.fogStart, params.fogEnd, near);
  }
  let first = params.fogDensity * near;
  let d = params.fogDensity * far;
  let more = d * d - first * first;
  return exp(-first * first) * select(1.0 - exp(-more), more, more < 1e-3);
}
@compute @workgroup_size(8, 8)
fn sumFog(@builtin(global_invocation_id) id: vec3u) {
  if (any(id.xy >= cellGrid().xy)) { return; }
  var sum = vec3f(0);
  var weights = 0.0;
  var average = vec3f(0);
  for (var z = 0u; z < SLICES; z++) {
    let cell = textureLoad(fogLight, vec3u(id.xy, z), 0);
    // Behind a surface it stays as it was at the surface.
    if (cell.a > 0.0) {
      let middle = params.cellStart + sliceDepth(f32(z) + 0.5);
      let near = fogBetween(params.cellStart + sliceDepth(f32(z)), middle);
      let share = weights + near;
      average = select(cell.rgb, (sum + cell.rgb * near) / max(share, 1e-20), share > 1e-20);
      let own = near + fogBetween(middle, params.cellStart + sliceDepth(f32(z) + 1.0));
      sum += cell.rgb * own;
      weights += own;
    }
    textureStore(fogOut, vec3u(id.xy, z), vec4f(average, 1.0));
  }
}
`;

const fogRaysWGSL = (view: ViewProgram) => /* wgsl */ `
${raysWGSL(view.coverage, shadowQuery(!!view.coverage, view.shadowTint))}
${pixelsWGSL(view)}
${lightListsWGSL}
${lightWalkWGSL}${view.pictures}
${cellsWGSL(plan)}
${fogWGSL(!!view.pictures)}
`;

const fogSumWGSL = (view: ViewProgram) => /* wgsl */ `
${pixelsWGSL(view)}
${cellsWGSL(plan)}
${sumWGSL}
`;
