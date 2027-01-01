import { customBlendWGSL } from "../../scene/blend.ts";
import { blendModes, decalIn, hasFlags, hitFlags, hitIn, isLayer, layerIn, materialIn, materialOf, openings, particleIn, shadowPrograms, spatialFlags, stochastic } from "../../tables/materials/layout.ts";

// What the variables of these shaders have.
const row = hitIn("row"), layer = layerIn("row"), decal = decalIn("row"), particle = particleIn("row"), props = materialIn("props"), m = openings.fields("m");

/** An effect that only the rays for reflections meet. It has none of the other bits for paths. */
export const mirrorMask = 64;

// A fully opaque frame still uses one Proceed with ForceOpaque. Mixed
// frames visit only the BLAS geometries marked non-opaque at build time.
// `pixel` is that at the candidate c, for the level of its maps. Without it a cutout keeps its full detail.
// `sides` is DRAWN_SIDES (shared/pixels.ts) for a ray that sees of a surface what the camera would.
/** Whether a ray tests what is neither solid nor missing: with false all is solid, with "solid" it passes everything else. */
export type Candidates = boolean | "solid";
// `passes` runs for each candidate `c` in the way of the ray. After a `continue` it does not stop there.
export function traceQuery(query: string, mask: string, distance: string, direction: string, candidates: Candidates, any = false, skipLayers = false, coverageMask = mask, minimum = "0.0", pixel = "mat2x3f()", sides = "", passes = "") {
  const flags = (any ? 4 : 0) | (candidates === "solid" ? 0x80 : Number(!candidates));
  const init = `rayQueryInitialize(&${query}, scene, RayDesc(${flags}u${sides && ` | ${sides}`}, ${mask}, ${minimum}, ${distance}, origin, ${direction}));`;
  if (candidates !== true) return init + `\n    rayQueryProceed(&${query});`;
  return /* wgsl */ `${init}
    while (rayQueryProceed(&${query})) {
      let c = rayQueryGetCandidateIntersection(&${query});
      let resolved = resolveHit(c.instance_custom_data, c.geometry_index, c.primitive_index);
      ${skipLayers ? `if (sheets >= layerBudget && ${isLayer("resolved.row")}) { continue; }` : ""}
      if (covered(resolved, c.barycentrics, c.front_face, ${coverageMask}, origin+${direction}*c.t, ${direction}, c.object_to_world, c.world_to_object, ${pixel})) {
        ${passes}
        rayQueryConfirmIntersection(&${query});
      }
    }`;
}

// Estimate a ray's footprint from the primary camera at the hit. Rays have
// no adjacent fragment derivatives. Quantize in object space so a moving
// mesh carries its coverage pattern with it, even outside the camera frustum.
function spatialCoverageWGSL(corners: boolean) {
  return /* wgsl */ `
fn coverageNoise(cell: vec3f) -> f32 {
  let c = bitcast<vec3u>(vec3i(cell));
  var h = c.x*0x8da6b343u ^ c.y*0xd8163841u ^ c.z*0xcb1ab31fu;
  h = (h ^ (h >> 16u)) * 0x7feb352du;
  h = (h ^ (h >> 15u)) * 0x846ca68bu;
  return (f32((h ^ (h >> 16u)) & 0xffffffu)+0.5) / 16777216.0;
}
fn alphaThreshold(local: vec3f, pixel: f32) -> f32 {
  let level = clamp(log2(20.0 / max(pixel,1e-12)),-24.0,24.0);
  let pos = local * exp2(floor(level));
  let t = fract(level);
  let x = mix(coverageNoise(floor(pos)),coverageNoise(floor(2.0*pos)),t);
  // CDF of two interpolated uniforms. Without it half-way levels
  // systematically thin out low-opacity surfaces.
  let a = min(t,1.0-t);
  let tail = max(2.0*a*(1.0-a),1e-8);
  if (x < a) { return x*x/tail; }
  if (x > 1.0-a) { return 1.0-(1.0-x)*(1.0-x)/tail; }
  return (x-0.5*a)/(1.0-a);
}
fn spatiallyCovered(row: MaterialRow, triangle: u32, b: vec2f, p: vec3f, d: vec3f,
    model: mat4x3f, inverse: mat4x3f, alpha: f32) -> bool {
  if (alpha < 0.0) { return false; }
  let bits = u32(${row.flags});
  let size = vec2f(textureDimensions(depth));
  let lens = max(length(params.worldFromClip[0].xyz)/size.x,length(params.worldFromClip[1].xyz)/size.y);
  let pixel = max(1e-8,2.0*lens*length(params.eye - p*params.perspective));
  ${corners ? `if ((bits & ${hitFlags.wireframe}u) != 0u) {
    let fields = 2u*u32(!isMarked(${row.corners})) + u32(${row.material} < 0.0);
    let start = placeOf(${row.corners});
    let packed = corners[start + (1u+fields)*triangle + fields];
    let x = unpack2x16float(packed.x);
    let y = unpack2x16float(packed.y);
    let z = unpack2x16float(packed.z);
    let scale = bitcast<f32>(packed.w & ~7u);
    let open = vec3f((vec3u(packed.w) >> vec3u(0,1,2)) & vec3u(1));
    let u = model * vec4f(vec3f(x.x,y.x,z.x)*scale,0);
    let v = model * vec4f(vec3f(x.y,y.y,z.y)*scale,0);
    let area = abs(dot(cross(u,v),d));
    let edges = vec3f(length(cross(v-u,d)),length(cross(v,d)),length(cross(u,d)));
    if (all(area * vec3f(1.0-b.x-b.y,b) > edges * (0.5*pixel) * (1.0+open))) { return false; }
  }` : ""}
  if ((bits & ${stochastic}u) != 0u && alpha < 1.0) {
    let localPixel = pixel * max(length(inverse[0]),max(length(inverse[1]),length(inverse[2])));
    return alpha >= alphaThreshold(inverse * vec4f(p,1),localPixel);
  }
  return true;
}
`;
}

type CoverageLayout = {
  corners: boolean; layers: boolean; custom: boolean; particles: boolean;
  solidCoverage: boolean; spatial: boolean; customBlending: boolean; fades: boolean;
  channels: boolean; clusters: boolean;
};

export function coverageWGSL({corners,layers,custom,particles,solidCoverage,spatial,customBlending,fades,channels,clusters}: CoverageLayout) {
  return /* wgsl */ `
${spatial ? spatialCoverageWGSL(corners) : ""}
// Specialize all candidate, shadow and continuation tests together. A
// normal transparent layer never needs a second material evaluation for
// destination-dependent factors, even at zero opacity.
fn customLayer(z: f32) -> bool { return ${customBlending ? `z >= ${blendModes.custom}.0` : "false"}; }
fn sampleCoverage(hit: ResolvedHit, b: vec2f, m: vec4f, inverse: mat4x3f, pixel: mat2x3f) -> vec4f {
  let row = hit.row;
  var triangle = hit.triangle;
  ${particles && corners ? `if (isMarked(${particle.stride}) && ${particle.triangles} > 0.0) { triangle %= u32(${particle.triangles}); }` : ""}
  setChannels(row,triangle,b);
  var opacity = ${m.opacity};
  var coords = vec2f(0);
  var tint = vec3f(1);
  var covers = mat2x2f();${channels ? `
  // The size as below, instead of the sides at the surface that was read last.
  uvSize = length(pixel[1]) * max(length(inverse[0]),max(length(inverse[1]),length(inverse[2])));` : ""}
  ${particles ? `if (isMarked(${particle.stride}) && ${particle.triangles} == 0.0) {
    coords = billboardUV(triangle,b);
    let size = length(pixel[1]) * particleDensity(row,triangle);
    covers = mat2x2f(size.x,0,0,size.y);
  }` + (corners ? " else {" : "") : ""}
  ${corners ? `
  let colored = ${row.material} < 0.0${clusters ? " && !clustered(triangle)" : ""};
  let textured = !isMarked(${row.corners});
  var at = placeOf(${row.corners}) +
    (hit.copyOffset + triangle) * (2u*u32(textured) + u32(colored)${spatial ? ` + ((u32(${row.flags})>>${Math.log2(hitFlags.wireframe)}u)&1u)` : ""});
  let weights = vec3f(1.0-b.x-b.y, b);
  if (colored) {
    let packed = corners[at];
    opacity *= 1.0 - dot(weights, vec3f(packed.xyz >> vec3u(24)) / 255.0);
    tint = (unpack4x8unorm(packed.x).rgb * weights.x + unpack4x8unorm(packed.y).rgb * b.x +
      unpack4x8unorm(packed.z).rgb * b.y) * bitcast<f32>(packed.w);
    at += 1u;
  }
  if (textured) {
    let uv = ${clusters ? "cornerUV(at, hit.copyOffset + triangle, weights)" : "surfaceUV(at, weights)"};
    coords = uv.at;
    // As large as on a surface that faces the ray: a cutout keeps its detail at a flat angle.
    let size = length(pixel[1]) * max(length(inverse[0]),max(length(inverse[1]),length(inverse[2]))) * uvDensity(uv.word);
    covers = mat2x2f(size.x,0,0,size.y);
  }` : ""}
  ${particles && corners ? "}" : ""}
  // r187 MaterialNode.OPACITY converts alphaMap to float (red channel).
  let color = mapGrad(${row.map}, coords, true, covers, vec2f(0));
  opacity *= color.a * mapGrad(${m.alphaMap}, coords, true, covers, vec2f(0)).r;${channels ? `
  uvSize = -1.0;` : ""}
  return vec4f(color.rgb * tint, saturate(opacity));
}
fn coverageOf(row: MaterialRow) -> vec4f {
  let colored = ${row.material} < 0.0;
  ${fades ? "let m =" : "return"} ${openings.of(`properties[u32(select(${row.material}, -1.0-${row.material}, colored))]`)};
  ${fades ? `return vec4f(${m.opacity} * instanceOpacity(row), m.yzw);` : ""}
}
${layers ? `
${customBlendWGSL}
// The blend equation is encoded in groups of three, with Three's side (0..2).
fn acceptsFace(row: MaterialRow, front: bool) -> bool {
  let side = (u32(${layer.blend}) - ${blendModes.normal}u) % 3u;
  return side == 2u || (front == (side == 0u));
}` : ""}
// The optional candidate program contains only materials that actually
// control coverage. A light query may interrupt an ongoing glass path.
fn candidateSample(hit: ResolvedHit, b: vec2f, front: bool, p: vec3f, d: vec3f,
    model: mat4x3f, inverse: mat4x3f, shadow: bool, pixel: mat2x3f) -> vec4f {
  let row = hit.row;
  ${custom ? `let bits = u32(${row.flags});
  if ((bits & select(${hitFlags.coverage}u,${shadowPrograms}u,shadow)) != 0u) {
    let prior = hitState();
    rayModel = model;
    rayInverse = inverse;
    rayFront = front;
    rayPixel = pixel;
    let h = readSurface(hit,b,p,d,1u);
    // (A derivative always has a pixel.)
    if (all(pixel[1] == vec3f(0))) { rayPixel = pixelFrom(p,d) * pixelGrowth(distance(params.eye,p)); }
    let props = ${materialOf("row")};
    let finish = candidateSurface(h.input,h.row,props);
    let m = finish.value;
    var opacity = m.opacity * h.input.custom.a * ${fades ? "instanceOpacity(row) * " : ""}${props.opacity} * mapAt(${props.alphaMap},h.uv,true).r;
    if (shadow && ${row.map} < 0.0) { opacity *= mapAt(-${row.map},h.uv,true).a; }
    let a = saturate(opacity);
    restoreHit(prior);
    let fx = finish.fx;
    let keep = select(fx.keep,fx.shadowKeep,shadow && (bits & ${hitFlags.maskShadowNode}u) != 0u);
    if (!keep || select(fx.drop,fx.shadowDrop,shadow)) { return vec4f(-1); }
    if (shadow && (bits & ${hitFlags.tintsShadow}u) != 0u) {
      let ink = saturate(a*fx.shadowInk.a);
      return vec4f(fx.shadowInk.rgb,select(0.0,ink,ink > fx.cut));
    }
    let color = select(m.base,m.emissive,${row.unlit} > 0.5);
    // Straight opacity alone does not cut holes in an opaque material.
    let opaque = ${layer.blend} < ${blendModes.normal}.0 && (bits & ${stochastic}u) == 0u && fx.cut <= 0.0;
    return vec4f(color,select(-1.0,select(a,1.0,opaque),opaque || a > fx.cut || (fx.cut <= 0.0 && customLayer(${layer.blend}))));
  }` : ""}
  let props = coverageOf(row);
  let sample = sampleCoverage(hit,b,props,inverse,pixel);
  let pigment = select(${row.color},${row.emissive},${row.unlit} > 0.5);
  return vec4f(pigment*sample.rgb,select(-1.0,sample.a,sample.a > ${openings.fields("props").alphaTest} || (${openings.fields("props").alphaTest} <= 0.0 && customLayer(${layer.blend}))));
}
fn candidateColor(hit: ResolvedHit, b: vec2f, front: bool, p: vec3f, d: vec3f,
    model: mat4x3f, inverse: mat4x3f, shadow: bool, pixel: mat2x3f) -> vec4f {
  let color = candidateSample(hit,b,front,p,d,model,inverse,shadow,pixel);
  ${spatial ? `if (${hasFlags("hit.row", spatialFlags)} && !spatiallyCovered(hit.row,hit.copyOffset+hit.triangle,b,p,d,model,inverse,color.a)) { return vec4f(-1); }` : ""}
  return color;
}
fn covered(hit: ResolvedHit, b: vec2f, front: bool, mask: u32, p: vec3f, d: vec3f,
    model: mat4x3f, inverse: mat4x3f, pixel: mat2x3f) -> bool {
  let row = hit.row;
  if (${decal.depth} < 0.0 || (mask < 4u && ${row.transmission} > 0.0) ||
      (mask == 16u && ${row.transmission} > 0.0 && ${layer.blend} < ${blendModes.normal}.0)) { return false; }
  // A shadow-specific mask has priority over the material mask only on light rays.
  ${layers ? `if (${isLayer("row")} && !acceptsFace(row,front)) { return false; }` : ""}
  // One dispatch for all programmable coverage. Drivers inline this
  // material switch into each query. Keep the constant mask test so
  // translucent-only programs disappear from opaque shadow and AO paths.
  ${spatial || layers || custom ? `if (${[
    spatial && hasFlags("row", spatialFlags),
    layers && `customLayer(${layer.blend})`,
    custom && "("+(solidCoverage ? "" : "mask >= 4u && ")+`(u32(${row.flags}) & select(${hitFlags.coverage}u,${shadowPrograms}u,mask==1u)) != 0u)`,
  ].filter(Boolean).join(" || ")}) {
    let a = candidateColor(hit,b,front,p,d,model,inverse,mask==1u,pixel).a;
    return a > 0.0 || (a == 0.0 && customLayer(${layer.blend}));
  }` : ""}
  let m = coverageOf(row);
  // Fully invisible texels must not consume a scarce compositing layer.
  ${layers ? `if (${isLayer("row")}) {
    if (${m.opacity} <= 0.0) { return false; }
    if (${row.material} < 0.0 || ${row.map} > 0.0 || ${m.alphaMap} > 0.0) {
      return sampleCoverage(hit,b,m,inverse,pixel).a > ${m.alphaTest};
    }
    return ${m.opacity} > ${m.alphaTest};
  }` : ""}
  if (${m.alphaTest} <= 0.0) { return true; }
  return sampleCoverage(hit,b,m,inverse,pixel).a > ${m.alphaTest};
}
`;
}

// Only a committed soft billboard asks for the next opaque distance.
// Candidate alpha uses an unbounded gap. Intervening transparent sheets
// must not act as an opaque depth buffer, including another soft particle.
export const softParticleGap = (candidates:boolean) => /* wgsl */ `
fn nextOpaqueDistance(origin: vec3f, d: vec3f) -> f32 {
  var q: ray_query;
  ${traceQuery("q","2u","params.secondaryDistance","d",candidates,false,false,"2u","0.0","mat2x3f()","DRAWN_SIDES")}
  let h = rayQueryGetCommittedIntersection(&q);
  return select(1e20,h.t,h.kind != 0u);
}
`;

export const lampDistanceWGSL = /* wgsl */ `
// A lamp is a ball that shines from its surface. A ray towards a point of the disk through its centre ends there,
// so that nothing within the ball, like the glass of a bulb, stands in the way. At the lamp it keeps the same
// distance to other surfaces as at its origin.
fn lampDistance(distance: f32, radius: f32, offset: vec2f) -> f32 {
  let far = dot(offset, offset);
  let along = distance * distance / (distance * distance + far);
  return max(0.0, distance * sqrt(along) - sqrt(max(0.0, radius * radius - far * along)) - params.normalBias);
}
`;

/** What transparent surfaces do to the light that passes them: nothing, dim it, or dim and color it. */
export type ShadowTint = "none" | "gray" | "color";

// Thin sheets have no volumetric path length. Multiply the colored
// transmittance of every accepted candidate. The product is independent of
// BVH traversal order. Any opaque blocker still terminates the ray early.
export function shadowQuery(candidates: Candidates, tint: ShadowTint, sides = "") {
  const through = { none: "vec3f(1)", gray: "vec3f(dot(through, vec3f(0.2126, 0.7152, 0.0722)))", color: "through" }[tint];
  return /* wgsl */ `
${lampDistanceWGSL}
fn lightVisibility(origin: vec3f, direction: vec3f, distance: f32, casterMask: u32) -> vec3f {
  var query: ray_query;
  ${tint !== "none" ? `
  var through = vec3f(1);
  rayQueryInitialize(&query, scene, RayDesc(4u${sides && ` | ${sides}`},casterMask,0.0,distance,origin,direction));
  while (rayQueryProceed(&query)) {
    let c = rayQueryGetCandidateIntersection(&query);
    let resolved = resolveHit(c.instance_custom_data, c.geometry_index, c.primitive_index);
    let row = resolved.row;
    let ink = ${hasFlags("row", hitFlags.tintsShadow)};
    if (${isLayer("row")} || (ink && ${row.transmission} >= 0.0)) {
      if (${isLayer("row")} &&
          ((${layer.blend} >= ${blendModes.additive}.0 && ${layer.blend} < ${blendModes.node}.0) || !acceptsFace(row,c.front_face))) { continue; }
      let sampled = candidateColor(resolved,c.barycentrics,c.front_face,
        origin+direction*c.t,direction,c.object_to_world,c.world_to_object,true,mat2x3f());
      if (sampled.a < 0.0) { continue; }
      let dye = saturate(sampled.rgb);
      let filterColor = mix(vec3f(1),dye,sampled.a);
      if (customLayer(${layer.blend})) { through *= saturate(customBlend(${layer.blend},dye,sampled.a).weight); }
      else if (${layer.blend} >= ${blendModes.subtract}.0) { through *= 1.0-sampled.a*dye; }
      else if (${layer.blend} >= ${blendModes.multiply}.0) { through *= filterColor; }
      else { through *= select((1.0-sampled.a)*filterColor,filterColor,ink); }
      if (max(max(through.r,through.g),through.b) < 0.001) { return vec3f(0); }
    } else if (covered(resolved,c.barycentrics,c.front_face,1u,origin+direction*c.t,direction,c.object_to_world,c.world_to_object,mat2x3f())) {
      rayQueryConfirmIntersection(&query);
    }
  }` : traceQuery("query", "casterMask", "distance", "direction", candidates, true, false, "1u", "0.0", "mat2x3f()", sides)}
  return select(${through}, vec3f(0), rayQueryGetCommittedIntersection(&query).kind != 0u);
}
`;
}

/** The scene of the rays, with the text that tests what they meet and the visibility of a light. */
export const raysWGSL = (hits: string, visibility: string) => /* wgsl */ `
enable wgpu_ray_query;
@group(0) var scene: acceleration_structure;
${hits}
// Mask bits 1/64/128 select shadow cameras, 2 AO and 4 secondary shading.
${visibility}
`;
