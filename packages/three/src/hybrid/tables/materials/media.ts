// A constant-density local medium attached to a regular Object3D. Local
// half-extents or radius are one. The ray parameter stays in world units,
// including under nonuniform scale, a moving parent and a negative determinant.
import { marchActive, volumeWGSL } from "./volumes.ts";
import { volumeCapacity, type ViewParams } from "../../shared/view.ts";
import * as THREE from "three/webgpu";
import { cameraPosition, cameraWorldMatrix, positionView, positionWorld, uniform, vec4, wgslFn } from "three/tsl";

export interface HybridVolume {
  shape?: "box" | "sphere";
  /** Extinction coefficient per scene unit. */
  density: number;
  /** In-scattered radiance for an optically thick segment. */
  color: THREE.ColorRepresentation;
  intensity?: number;
}

// Work in the normalized parameter of the world segment, so intersections
// of different local coordinate systems may be compared directly.
const interval = /* wgsl */ `
fn mediumInterval(startPoint: vec3f, endPoint: vec3f, worldToLocal: mat4x4f, shape: f32) -> vec2f {
  let a = (worldToLocal*vec4f(startPoint,1)).xyz;
  let d = (worldToLocal*vec4f(endPoint-startPoint,0)).xyz;
  var entry = 0.0;
  var exit = 1.0;
  if (shape >= 0.0) {
    let dd = max(dot(d,d),1e-20);
    let center = -dot(a,d)/dd;
    let nearest = a+d*center;
    let chordHalf = sqrt(max(0.0,(1.0-dot(nearest,nearest))/dd));
    entry = max(entry,center-chordHalf);
    exit = min(exit,center+chordHalf);
  } else {
    for (var k=0u; k<3u; k++) {
      if (abs(d[k]) < 1e-10) {
        if (abs(a[k]) > 1.0) { return vec2f(0); }
      } else {
        let x = (-1.0-a[k])/d[k];
        let y = (1.0-a[k])/d[k];
        entry = max(entry,min(x,y));
        exit = min(exit,max(x,y));
      }
    }
  }
  return vec2f(entry,exit);
}
`;

// Sweep at most 2N endpoints. Integration order follows the ray, never
// scene traversal order. Mix only the fields present in the current span.
// The camera and secondary paths share this analytic solution.
function sweep(programs:boolean) {
  return /* wgsl */ `
  var rgb = vec3f(0);
  var through = vec3f(1);
  var cursor = 0.0;
  for (var boundary=0u; boundary<=2u*count && cursor<1.0; boundary++) {
    var stop = 1.0;
    var homogeneous = vec4f(0);
    ${programs ? "var activeFields = 0u; var rate = 0.0;" : ""}
    for (var k=0u; k<count; k++) {
      let span = spans[k];
      if (span.y <= cursor || span.y <= span.x) { continue; }
      if (span.x > cursor) {
        stop = min(stop,span.x);
        continue;
      }
      stop = min(stop,span.y);
      let source = sources[k];
      ${programs ? `if (source.w == 0.0) {
        activeFields |= 1u << k;
        rate = max(rate,abs(source.z)/(span.y-span.x));
        continue;
      }` : ""}
      homogeneous += abs(source.w)*vec4f(source.rgb,1);
    }
    let width = stop-cursor;
    ${programs ? marchActive : ""}if (homogeneous.a > 0.0) {
      let t = exp(-homogeneous.a*width*pathLength);
      rgb += through*(1.0-t)*homogeneous.rgb/homogeneous.a;
      through *= t;
    }
    cursor = stop;
  }
`;
}

const cameraInterval = wgslFn(interval) as unknown as (
  start: THREE.Node<"vec3">, end: THREE.Node<"vec3">, inverse: THREE.Node<"mat4">,
  shape: THREE.Node<"float">) => THREE.Node<"vec2">;
type CameraFold = (distance:THREE.Node<"float">,...args:THREE.Node[])=>THREE.Node<"vec4">;
const folds = new Map<number,CameraFold>();
function cameraFold(n:number) {
  const cached = folds.get(n);
  if (cached) return cached;
  const ids = Array.from({length:n},(_,k)=>k);
  const fold = wgslFn(/* wgsl */ `
fn foldMedia${n}(pathLength: f32, ${ids.map(k=>`s${k}: vec2f, c${k}: vec4f`).join(", ")}) -> vec4f {
  const count = ${n}u;
  let spans = array<vec2f,${n}>(${ids.map(k=>"s"+k).join(",")});
  let sources = array<vec4f,${n}>(${ids.map(k=>"c"+k).join(",")});
  ${sweep(false)}
  return vec4f(rgb,through.x);
}`) as unknown as CameraFold;
  folds.set(n,fold);
  return fold;
}

const medium = () => ({
  inverse: uniform(new THREE.Matrix4()),
  scattering: uniform(new THREE.Vector4()),
});

export class HitMedia {
  private readonly color = new THREE.Color();
  private readonly entries: ReturnType<typeof medium>[] = [];
  count = 0;
  private analytic = 0;
  get cameraCount() { return this.analytic; }
  skipped = 0;
  fog = false;

  begin(scene: THREE.Scene, params: ViewParams) {
    this.count = this.analytic = this.skipped = 0;
    const f = scene.fog, linear = f instanceof THREE.Fog, exponential = f instanceof THREE.FogExp2;
    this.fog = linear || exponential;
    if (linear || exponential) f.color.toArray(params.fogColor);
    params.linearFog = Number(linear);
    params.fogStart = linear ? f.near : 0;
    params.fogEnd = linear ? Math.max(f.near+1e-5,f.far) : 0;
    params.fogDensity = exponential ? Math.max(0,f.density) : 0;
    params.mediaCount = params.mirroredMedia = 0;
  }

  add(o: THREE.Object3D, volume: HybridVolume, params: ViewParams) {
    if (volume.density === 0) return;
    if (this.count >= volumeCapacity || !(volume.density > 0) || !Number.isFinite(volume.density) ||
        !Number.isFinite(volume.intensity ?? 1) || !o.matrixWorld.determinant() ||
        (volume.shape !== undefined && volume.shape !== "sphere" && volume.shape !== "box") ||
        volume.color == null) {
      this.skipped++;
      return;
    }
    const entry = this.entries[this.analytic++] ??= medium();
    const field = params.media[this.count];
    entry.inverse.value.copy(o.matrixWorld).invert().toArray(field.worldToLocal);
    const {r,g,b} = this.color.set(volume.color).multiplyScalar(Math.max(0,volume.intensity ?? 1));
    entry.scattering.value.set(r,g,b,volume.shape === "box" ? -volume.density : volume.density).toArray(field.scattering);
    params.mediaCount = ++this.count;
  }

  // A nonzero signed scattering.w describes homogeneous media. A zero
  // marks a bounded material program. Keep the camera's own ray marcher.
  addProgram(inverse: THREE.Matrix4, params: ViewParams, index: number, slot: number, steps: number, mirrored: boolean) {
    const { worldToLocal, scattering } = params.media[this.count];
    inverse.toArray(worldToLocal);
    scattering.set([index,slot,steps,0]);
    if (mirrored) params.mirroredMedia |= 1 << this.count;
    params.mediaCount = ++this.count;
  }

  // Three owns the primary view's scene.fog. Only add bounded media, up to
  // this surface, preserving the camera shader's coverage.
  camera(input: THREE.Node<"vec4">, object: THREE.Object3D, material: THREE.Material, camera: THREE.Camera) {
    if (!this.analytic || !(object instanceof THREE.Mesh) || object.userData.threeRTComposite ||
        material.userData.threeRTComposite || !material.depthTest || material.blending === THREE.AdditiveBlending) return input;
    const start = camera instanceof THREE.OrthographicCamera
      ? positionWorld.sub(cameraWorldMatrix.mul(vec4(0,0,positionView.z,0)).xyz) : cameraPosition;
    const args: THREE.Node[] = [];
    for (let k=0;k<this.analytic;k++) {
      const a = this.entries[k];
      args.push(cameraInterval(start,positionWorld,a.inverse,a.scattering.w),a.scattering);
    }
    const air = cameraFold(this.analytic)(positionWorld.sub(start).length(),...args).toVar();
    return vec4(input.rgb.mul(air.a).add(air.rgb),input.a);
  }
}

// With a single field there are no boundaries from other fields. Keep
// intervals and samples in registers and skip the active-set sweep. Both
// paths share the same bounds, sampling and local lighting functions.
function singleMedium(program:boolean) {
  return /* wgsl */ `
  let field = params.media[0];
  let source = field.scattering;
  let span = mediumInterval(a,b,field.worldToLocal,${program ? "source.z" : "source.w"});
  if (span.y > span.x${program ? " && (mirror || params.mirroredMedia == 0u)" : ""}) {
    let pathLength = length(b-a);
    let width = span.y-span.x;
    ${program ? `
    let steps = abs(source.z);
    let stepSize = pathLength*width/steps;
    let direction = (b-a)/max(pathLength,1e-8);
    let start = mix(a,b,span.x);
    let phase = saturate(mediumAt(0u,start,direction).opacity);
    for (var j=0u; j<u32(steps); j++) {
      let point = start+(f32(j)+phase)*stepSize*direction;
      let sample = densityAt(0u,point,direction);
      medium.rgb += medium.w*sample.source*stepSize;
      medium.w *= exp(-sample.extinction*stepSize);
      if (all(medium.w < vec3f(.001))) { break; }
    }` : `
    let t = exp(-abs(source.w)*width*pathLength);
    medium = Air(source.rgb*(1.0-t),vec3f(t));`}
  }`;
}

export const mediaWGSL = (fog: boolean, local: number, cases = "", pictures = false) => /* wgsl */ `
struct Air { rgb: vec3f, w: vec3f }
${local ? interval : ""}
${cases ? volumeWGSL(cases, pictures) : ""}
${fog ? `
// Three.Fog and FogExp2 have nonlinear distance laws. Use the ratio of
// transmittances at successive endpoints so a transparent interface cannot
// restart the fog or make it denser merely by splitting one segment.
fn sceneTransmission(distance: f32) -> f32 {
  if (params.linearFog != 0u) { return 1.0-smoothstep(params.fogStart,params.fogEnd,distance); }
  let optical = params.fogDensity*distance;
  return exp(-optical*optical);
}` : ""}
fn mediumSegment(a: vec3f, b: vec3f, distance: f32, sceneFog: bool${cases && ", mirror: bool"}) -> Air {
  var medium = Air(vec3f(0),vec3f(1));
  ${local === 1 ? singleMedium(!!cases) : local ? `
  let count = params.mediaCount;
  let pathLength = length(b-a);
  var spans: array<vec2f,${volumeCapacity}>;
  var sources: array<vec4f,${volumeCapacity}>;
  ${cases ? `let direction = (b-a)/max(pathLength,1e-8);
  var phase: array<f32,${volumeCapacity}>;` : ""}
  for (var j=0u; j<count; j++) {
    let field = params.media[j];
    let source = field.scattering;
    sources[j] = source;
    ${cases && "if (!mirror && (params.mirroredMedia & (1u << j)) != 0u) { continue; }"}
    let shape = select(source.w,source.z,source.w == 0.0);
    let span = mediumInterval(a,b,field.worldToLocal,shape);
    spans[j] = span;
    ${cases ? `if (source.w == 0.0 && span.x < span.y) {
      phase[j] = saturate(mediumAt(j,mix(a,b,span.x),direction).opacity);
    }` : ""}
  }
  ${sweep(!!cases)}
  medium = Air(rgb,through);` : ""}
  ${fog ? `
  if (sceneFog) {
    let past = sceneTransmission(distance);
    let t = saturate(sceneTransmission(distance+length(b-a))/max(1e-7,past));
    medium = Air(medium.rgb*t + params.fogColor*(1.0-t),medium.w*t);
  }` : ""}
  return medium;
}
`;
