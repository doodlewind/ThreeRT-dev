// Bounded, secondary-ray evaluation of the r188 VolumeNodeMaterial graph.
// Three still runs the complete primary volumetric lighting model. Reuse
// the same positionRay callback, current uniforms and scene light records.
import * as T from "three/webgpu";
import { float, positionWorld, vec3 } from "three/tsl";
import { compileNodeMaterial } from "../../../tsl.ts";
import { volumeIn } from "./layout.ts";
import { lampAt } from "../lights/light-table.ts";

type Field = (args:{positionRay:T.Node<"vec3">})=>T.Node<"float"> | T.Node<"vec3">;

export function compileVolume(material: T.VolumeNodeMaterial) {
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
  return {version:material.version,program,used,jitter};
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

// No surface normal or N.L in a volume. Three's analytic volume response
// receives distance-bearing lights, with a 0.01 density to extinction scale.
export const volumeWGSL = (cases:string, pictures:boolean) => /* wgsl */ `
fn incidentMedium(p: vec3f, lights: u32) -> vec3f {
  let list = lightList(lights);
  var radiance = vec3f(0);
  var walk = walkLights(list,p);
  for (var at = nextLight(&walk); at != NO_LIGHT; at = nextLight(&walk)) {
    let lamp = ${lampAt(pictures, "at", "p")};
    let kind = lightKind(lamp);
    if (kind == AREA_LIGHT) {
      let projected = length(rectangleIrradiance(lamp,p))/PI;
      radiance += pow(max(lamp.color*projected,vec3f(0)),vec3f(1.5));
      continue;
    }
    if (kind != LOCAL_LIGHT) { continue; }
    let delta = lamp.position-p;
    let dist = max(length(delta),0.0001);
    let l = delta/dist;
    let amount = lightFalloff(lamp,dist,dot(l,lamp.direction));
    if (amount <= 0.0) { continue; }
    var light = lamp.color*amount;
    if (lamp.shadow > 0.0) {
      light *= mix(vec3f(1),lightVisibility(p,l,lampDistance(dist,lamp.radius,vec2f(0)),lightCasters(lamp)),saturate(lamp.shadow));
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
  rayModel = mat4x3f(${volumeIn("m").world.map(column => column + ".xyz").join()});
  rayInverse = mat4x3f(${volumeIn("m").inverse.map(column => column + ".xyz").join()});
  var i: MatIn;
  i.view = -direction;
  i.n = -direction;
  i.op = rayModel[3];
  i.time = params.time;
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
    scattering = max(vec3f(0),value.base*incidentMedium(point,u32(${volumeIn("props").lights})))*0.01;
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
