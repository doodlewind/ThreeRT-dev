// Bounded, secondary-ray evaluation of the r188 VolumeNodeMaterial graph.
// Three still runs the complete primary volumetric lighting model. Reuse
// the same positionRay callback, current uniforms and scene light records.
import * as T from "three/webgpu";
import { float, positionWorld, vec3 } from "three/tsl";
import { compileNodeMaterial } from "./tsl.ts";

type Field = (args:{positionRay:T.Node<"vec3">})=>T.Node<"float"> | T.Node<"vec3">;
type Source = T.VolumeNodeMaterial & {scatteringEmissiveNode?: Field;scatteringAnisotropyNode?: unknown};

export function compileVolume(m: T.VolumeNodeMaterial) {
  const material = m as Source;
  const graph = new T.MeshStandardNodeMaterial();
  const args = {positionRay:positionWorld};
  const density = material.scatteringNode as unknown as Field | null;
  const emission = material.scatteringEmissiveNode;
  const used:string[] = [];
  if (density) used.push("scatteringNode");
  if (emission) used.push("scatteringEmissiveNode");
  graph.colorNode = density ? vec3(density(args) as T.Node<"vec3">) : vec3(1);
  graph.emissiveNode = emission ? vec3(emission(args) as T.Node<"vec3">) : vec3(0);
  graph.opacityNode = material.offsetNode ?? float(0);
  let program = compileNodeMaterial(graph,{hybrid:{}});
  // A screen-space jitter seed has no stable corresponding pixel after
  // a bounce. Use a midpoint, with an explicit per-slot diagnostic.
  const jitter = program.dropped.find(d=>d.slot==="opacityNode");
  if (jitter) {
    graph.opacityNode = float(.5);
    program = compileNodeMaterial(graph,{hybrid:{}});
    program.approximations.push("offsetNode uses the step midpoint");
  } else if (material.offsetNode) used.push("offsetNode");
  if (material.scatteringAnisotropyNode) program.approximations.push("scatteringAnisotropyNode uses isotropic secondary scattering");
  graph.dispose();
  if (program.discards) throw new Error("Volume samples cannot discard a surface");
  const bad = program.dropped[0];
  if (bad) {
    const slot = bad.slot === "colorNode" ? "scatteringNode" : "scatteringEmissiveNode";
    throw new Error(slot+" requires "+bad.needs.join(", "));
  }
  const { uv, normal, tangentFrame, instanceIndex } = program.inputs;
  if (uv || normal || tangentFrame || instanceIndex || program.vertexColors || program.attributes?.length) {
    throw new Error("Volume samples have a position, no surface attributes");
  }
  return {version:m.version,program,used,jitter};
}

type Shape = { center:T.Vector3;half:T.Vector3;sphere:boolean;position:T.BufferAttribute;version:number };
const shapes = new WeakMap<T.BufferGeometry,Shape>();
export function volumeShape(o: T.Mesh) {
  if (o instanceof T.InstancedMesh || o instanceof T.SkinnedMesh || o.geometry.morphAttributes.position?.length) return;
  const g = o.geometry;
  if (!(g instanceof T.BoxGeometry || g instanceof T.SphereGeometry)) return;
  if (g instanceof T.SphereGeometry && (g.parameters.phiLength < Math.PI*2 || g.parameters.thetaLength < Math.PI)) return;
  const position = g.getAttribute("position");
  if (!(position instanceof T.BufferAttribute) || position instanceof T.StorageBufferAttribute) return;
  const known = shapes.get(g);
  if (known && known.position === position && known.version === position.version &&
      position.usage !== T.DynamicDrawUsage) return known;
  const b = new T.Box3().setFromBufferAttribute(position);
  const center = b.getCenter(new T.Vector3());
  const half = b.getSize(new T.Vector3()).multiplyScalar(.5);
  const sphere = g instanceof T.SphereGeometry;
  if (sphere) {
    let radius = 0;
    const p = new T.Vector3();
    for (let k=0;k<position.count;k++) radius = Math.max(radius,p.fromBufferAttribute(position,k).distanceToSquared(center));
    half.setScalar(Math.sqrt(radius));
  }
  if (!(Math.min(half.x,half.y,half.z)>0)) return;
  const result = {sphere,center,half,position,version:position.version};
  shapes.set(g,result);
  return result;
}

export const localFalloff = /* wgsl */ `
fn localAttenuation(f: vec4f, dist: f32, cosine: f32) -> f32 {
  var attenuation = 1.0 / max(pow(dist, f.y), 0.01);
  if (f.x > 0.0) {
    let cutoff = saturate(1.0 - pow(dist / f.x, 4.0));
    attenuation *= cutoff * cutoff;
  }
  if (f.z > -1.0) {
    attenuation *= smoothstep(f.z, max(f.z + 0.00001, f.w), cosine);
  }
  return attenuation;
}
`;

// No surface normal or N.L in a volume. Three's analytic volume response
// receives distance-bearing lights, with a 0.01 density to extinction scale.
export const volumeWGSL = (cases:string,listed:boolean) => /* wgsl */ `
fn incidentMedium(p: vec3f, local: u32) -> vec3f {
  var count = u32(params.settings.w);
  var cell = 0u;
  ${listed ? `let list = select(u32(params.sky.w),local,local != 0u);
  if (list != 0u) {
    count = u32(listedVector(list,0u).w);
    cell = lightCell(list,p);
  }` : ""}
  var radiance = vec3f(0);
  var walk = walkLights(count,cell);
  for (var i = nextLight(&walk); i != NO_LIGHT; i = nextLight(&walk)) {
    var source: vec4f;
    var energy: vec4f;
    var falloff: vec4f;
    var spot: vec3f;
    var casterMask: u32;
    var radius: f32;
    ${listed ? `if (list != 0u) {
      let light = listedLight(list+1u+i);
      source = listedSource(light);
      energy = light.energy;
      falloff = light.falloff;
      spot = light.spot.xyz;
      casterMask = listedMask(light);
      radius = light.spot.w;
    } else` : ""} {
      source = params.lights[i];
      energy = params.intensities[i];
      falloff = params.falloff[i];
      spot = params.spotDirections[i].xyz;
      casterMask = shadowMask(i);
      radius = params.radii[i];
    }
    if (source.w < 0.5) { continue; }
    let delta = source.xyz-p;
    ${listed ? `if (source.w == 2.0) {
      let projected = length(rectangleIrradiance(delta,falloff.xyz,spot))/PI;
      radiance += pow(max(energy.rgb*projected,vec3f(0)),vec3f(1.5));
      continue;
    }` : ""}
    let dist = max(length(delta),0.0001);
    let l = delta/dist;
    let amount = localAttenuation(falloff,dist,dot(l,spot));
    if (amount <= 0.0) { continue; }
    var light = energy.rgb*amount;
    if (energy.w > 0.0) {
      light *= mix(vec3f(1),lightVisibility(p,l,lampDistance(dist,radius,vec2f(0)),casterMask),saturate(energy.w));
    }
    radiance += light;
  }
  return radiance;
}
fn mediumSample(i: MatIn, m: Material, program: u32) -> MatOut {
  let base = MatOut(vec3f(1),1.0,0.0,0.0,false,vec3f(1),i.n,1.0);
  var o = base;
  switch program {
    ${cases}
    // No field means neither extinction nor emission. For an emission-only
    // program this also lets the compiler eliminate the entire light loop.
    default: { o.base = vec3f(0); }
  }
  return o;
}

// Surface intersections can split a field, and several fields may
// overlap. Evaluate one point at a time for the current active set.
fn mediumAt(k: u32, point: vec3f, direction: vec3f) -> MatOut {
  let info = params.media[k].scattering;
  let m = properties[u32(info.x)];
  let savedModel = rayModel;
  let savedInverse = rayInverse;
  rayModel = mat4x3f(m.detail.xyz,m.attenuation.xyz,m.coverage.xyz,m.coat.xyz);
  rayInverse = mat4x3f(m.spec.xyz,m.specMaps.xyz,m.sheen.xyz,m.grain.xyz);
  var i: MatIn;
  i.view = -direction;
  i.n = -direction;
  i.op = rayModel[3];
  i.time = params.env.z;
  i.wp = point;
  let value = mediumSample(i,m,u32(info.y));
  rayModel = savedModel;
  rayInverse = savedInverse;
  return value;
}

struct Density { extinction: vec3f, source: vec3f }
fn densityAt(k: u32, point: vec3f, direction: vec3f) -> Density {
  let value = mediumAt(k,point,direction);
  var scattering = vec3f(0);
  if (any(value.base > vec3f(0))) {
    let props = properties[u32(params.media[k].scattering.x)];
    scattering = max(vec3f(0),value.base*incidentMedium(point,u32(props.film.x)))*0.01;
  }
  return Density(scattering,scattering+0.01*max(vec3f(0),value.emissive));
}
`;

export const marchActive = /* wgsl */ `
    if (activeFields != 0u) {
      // Keep the finest requested step spacing in an overlap. The
      // interval shrinks the budget proportionally when another volume
      // starts/ends inside this one. Never restart all 64 steps per span.
      let steps = u32(clamp(ceil(rate*width-1e-5),1.0,64.0));
      let stepSize = pathLength*width/f32(steps);
      let start = mix(a,b,cursor);
      for (var j=0u; j<steps; j++) {
        var sigma = vec3f(homogeneous.a);
        var emission = vec3f(0);
        var bits = activeFields;
        while (bits != 0u) {
          let k = firstTrailingBit(bits);
          bits &= bits-1u;
          let point = start+(f32(j)+phase[k])*stepSize*direction;
          let field = densityAt(k,point,direction);
          sigma += field.extinction;
          emission += field.source;
        }
        let attenuation = exp(-sigma*stepSize);
        let weight = select(vec3f(stepSize),(1.0-attenuation)/max(sigma,vec3f(1e-8)),sigma*stepSize > vec3f(1e-4));
        // Match r187's sampled source term. Constant media have a closed
        // form integral and do not depend on the neighboring step counts.
        rgb += through*(homogeneous.rgb*weight+emission*stepSize);
        through *= attenuation;
        if (all(through < vec3f(.001))) { break; }
      }
    } else `;
