import { coverageWGSL } from "../tracing/coverage.ts";
import { occlusionTaps, sparseTapsWGSL } from "./occlusion.ts";
import { pixelsWGSL } from "../view/pixels.ts";
import { probeLookupWGSL } from "./probes.ts";
import { lightRangeWGSL } from "./reflection-filter.ts";
import { slotsWGSL } from "../view/shadow-channels.ts";
import type { ViewProgram } from "../view/program.ts";
import { filteredHere } from "../view/signals.ts";

/** Expands the rays of a grid to the pixels, along the surfaces they were traced on. */
export function resolveWGSL(view: ViewProgram) {
  const { grid, colored, lightSlots, filterIrradiance, guide, screenProbes: probes, interleavedAO, interleavedGI } = view;
  const { reflectionDenoising: filterReflections, coverageRepair: recovery } = view, bounce = !!view.paths;
  // Adds the shadows in a ray cell to those of the pixel. Nearly all cells have the same lights.
  const addShadows = (cell: string, weight: string) => `for (var i = 0u; i < LAYERS; i++) {
        let part = select(0.0, ${weight}, there[i] == lights[i]);
        sums[i] += textureLoad(raw, ${cell}, i, 0) * part;
        support[i] += vec4f(part);
      }${colored ? `
      if (all(there == lights)) {
        for (var slot = 0u; slot < used; slot++) { colors[slot] += textureLoad(chromaIn, ${cell}, slot, 0) * ${weight}; }
      }` : ""}`;
  // For those that do not: what they have of these lights is in other channels.
  const addOthers = (cell: string, weight: string) => `for (var i = 0u; i < LAYERS; i++) {
        if (there[i] == lights[i]) { continue; }
        let shadows = shadowsOf(lights[i], i, there, raw, ${cell});
        sums[i] += shadows.value * shadows.known * ${weight};
        support[i] += shadows.known * ${weight};
      }${colored ? `
      for (var slot = 0u; slot < used; slot++) {
        let light = lightIn(lights, slotChannel(slot));
        for (var other = 0u; other < SLOTS; other++) {
          if (lightIn(there, slotChannel(other)) == light) { colors[slot] += textureLoad(chromaIn, ${cell}, other, 0) * ${weight}; break; }
        }
      }` : ""}`;

  // Share the plane and normal tests across signals on the same grid. In a
  // mixed dispatch the raw textures use full pixel coordinates. The diffuse
  // alpha channel holds specular support even when diffuse RGB was skipped.
  const taps = (step: 1 | 2) => {
    const mask = grid.shadow === step;
    const gi = bounce && !probes && grid.diffuse === step;
    const spec = bounce && grid.reflection === step;
    if (!mask && !gi && !spec) return "";
    return /* wgsl */ `
  var total${step} = 0.0;${mask && lightSlots ? `
  var others = 0u;` : ""}
  const radius${step} = ${step === 1 && !filteredHere(view.denoiser) ? 0 : interleavedAO ? 1 : 2}i;
  for (var y = -radius${step}; y <= radius${step}; y++) {
    for (var x = -radius${step}; x <= radius${step}; x++) {
      let logical = p / ${step}i + vec2i(x,y);
      let tile = clamp(logical,vec2i(0),(vec2i(size)-1)/${step}i);
      let q = gridPixel(tile, size, ${step}i);
      let cell = q / stride;
      let d = textureLoad(depth, q, 0);
      let neighbour = receiver(q);
      if (d >= 1.0 || neighbour.w < 0.0) { continue; }
      let delta = unproject(q, size, d).xyz - surface.xyz;
      ${mask && step === 2 ? `let separation = dot(delta,delta);
      if (separation < nearest2) {
        nearest = q;
        nearest2 = separation;
      }` : ""}
      let similarity = max(dot(n, neighbour.xyz), 0.0);
      let deltaPixel = vec2f(q-p)/${step}.0;
      let r2 = dot(deltaPixel,deltaPixel);
      let area = tapArea(r2, dot(delta, n) * slope);
      let w = area * pow(similarity, 32.0);
      total${step} += w;
      ${mask ? `let there = lightsNow(q);
      ${addShadows("cell", "w")}${lightSlots ? `
      others |= u32(any(there != lights)) << u32((y + radius${step}) * (2 * radius${step} + 1) + x + radius${step});` : ""}` : ""}
      ${gi || spec ? `let indirectLight = textureLoad(diffuseIn, cell, 0);
      ${gi ? filterIrradiance ? `// A clamped border must not count one ray as multiple witnesses.
      if (all(tile == logical)) {
        let energy = indirectLight.rgb * w;
        let level = max(energy.x,max(energy.y,energy.z));
        brightest = select(brightest,vec4f(energy,w),level>peak);
        peak = max(peak,level);
        diffuse += vec4f(energy,w);
      }` : "diffuse += indirectLight * w;" : ""}` : ""}
      ${spec ? `let sample = textureLoad(specularIn, cell, 0);
      let nextLobe = ${guide ? "reflectionLobe(q,neighbour)" : "neighbour"};
      let gap = rough - nextLobe.w;
      ${guide ? `// Limit cross-edge reuse by either normal, without counting a smooth geometric normal twice.
      let alignment = min(similarity, saturate(dot(centerLobe.xyz, nextLobe.xyz)));
      let planeWeight = area * pow(alignment, 32.0);` : ""}
      let ws = ${guide ? "planeWeight" : "w"} * indirectLight.a * exp2(-sharp * r2 - 32.0 * gap * gap);
${filterReflections ? "      specular += vec4f(compressLight(sample.rgb,compression),sample.w) * ws;" : "      specular += sample * ws;"}
      specWeight += ws;
      hitWeight += select(0.0,ws,sample.w > 0.0);` : ""}
    }
  }${mask && lightSlots ? `
  // On their own, so that the loop above has no branches.
  for (; others != 0u; others &= others - 1u) {
    let i = i32(countTrailingZeros(others));
    let side = 2 * radius${step} + 1;
    let q = gridPixel(clamp(p / ${step}i + vec2i(i % side, i / side) - radius${step}, vec2i(0), (vec2i(size) - 1) / ${step}i), size, ${step}i);
    let away = vec2f(q - p) / ${step}.0;
    let w = tapArea(dot(away, away), dot(unproject(q, size, textureLoad(depth, q, 0)).xyz - surface.xyz, n) * slope)
      * pow(max(dot(n, receiver(q).xyz), 0.0), 32.0);
    let there = lightsNow(q);
    let cell = q / stride;
    ${addOthers("cell", "w")}
  }` : ""}
`;
  };
  return /* wgsl */ `
${pixelsWGSL(view)}
@group(0) var raw: texture_2d_array<f32>;
@group(0) var visibility: texture_storage_2d_array<rgba8unorm, write>;
${colored ? `@group(0) var chromaIn: texture_2d_array<f32>;
@group(0) var chroma: texture_storage_2d_array<rgba8unorm,write>;` : ""}
${bounce || interleavedGI ? `@group(0) var diffuseIn: texture_2d<f32>;
@group(0) var diffuseOut: texture_storage_2d<rgba16float, write>;` : ""}
${bounce ? `@group(0) var specularIn: texture_2d<f32>;
@group(0) var specularOut: texture_storage_2d<rgba16float, write>;` : ""}
${slotsWGSL(lightSlots)}
${recovery ? coverageWGSL : ""}
${probes ? probeLookupWGSL : ""}
${filterReflections ? lightRangeWGSL : ""}
${interleavedAO ? sparseTapsWGSL(interleavedGI) : ""}
fn tapArea(r2: f32, plane: f32) -> f32 { return exp2(-0.25 * r2 - 4.0 * plane * plane); }
// Cross-bilateral resolve. Test distance to the local tangent plane rather
// than raw depth so a grazing floor can filter across several pixels without
// bleeding a foreground silhouette into the shadows behind it.
@compute @workgroup_size(8, 8)
fn resolve(@builtin(global_invocation_id) id: vec3u) {
  let size = textureDimensions(depth);
  if (any(id.xy >= size)) { return; }
  let p = vec2i(id.xy);
  let z = textureLoad(depth, p, 0);
  if (z >= 1.0 || receiver(p).w < 0.0) {
    for (var i = 0u; i < textureNumLayers(visibility); i++) { textureStore(visibility, p, i, vec4f(1.0)); }
    ${colored ? "for (var i = 0u; i < SLOTS; i++) { textureStore(chroma,p,i,vec4f(1)); }" : ""}
    ${bounce ? `
    textureStore(diffuseOut, p, vec4f(0));
    textureStore(specularOut, p, vec4f(0));` : interleavedGI ? "textureStore(diffuseOut, p, vec4f(0));" : ""}
    return;
  }
  let surface = unproject(p, size, z);
  let n = normalize(receiver(p).xyz);
  let slope = f32(size.y) / max(0.001, surface.w);
  let lights = lightsNow(p);
  var sums: array<vec4f, LAYERS>;
  var support: array<vec4f, LAYERS>;
  ${grid.shadow === 2 ? `// A narrow bevel can miss the ray grid and reject every normal.
  // Look for the nearest surface in the same 5×5 footprint. The
  // inverse projection maps two ray cells (four pixels) to a world
  // distance at this depth. Reject distant background samples.
  let reach = params.worldFromClip[1].xyz * (8.0 * surface.w / f32(size.y));
  var nearest = vec2i(-1);
  var nearest2 = dot(reach,reach);` : ""}
  ${colored ? `var colors: array<vec4f, SLOTS>;
  var used = 0u;
  while (used < SLOTS && lightIn(lights, slotChannel(used)) < params.lightCount) { used++; }` : ""}
  ${bounce ? `
  var diffuse = vec4f(0);${filterIrradiance ? `
  var brightest = vec4f(0);
  var peak = 0.0;` : ""}
  var specular = vec4f(0);
  var specWeight = 0.0;
  var hitWeight = 0.0;
  // A smooth mirror should retain narrow lines and contact detail. Broader
  // lobes need the larger footprint used for diffuse illumination.
  let centerLobe = ${guide ? "reflectionLobe(p,receiver(p))" : "receiver(p)"};
  let rough = centerLobe.w;${filterReflections ? `
  // This estimate enters the history, so keep nearly all of its light. A
  // mirror has no noise to hold back.
  let compression = 0.1 * params.exposure * smoothstep(MIRROR_WIDTH,0.16,rough);` : ""}
  let sharp = (1.0 - smoothstep(MIRROR_WIDTH, 0.29, rough)) * select(1.45, select(0.70,1.22,params.accumulates != 0u), reflectionStride == 2);` : ""}
  ${taps(1)}${taps(2)}
  ${recovery ? `// An invalid support weight is distinct from a legitimate black
  // return. Never brighten a tested ray based on its colour.
  if (total2 < 0.0025) { requestCoverage(p,size); }` : ""}
  ${grid.shadow === 2 ? `// Only repair unsupported shadows. Leave AO and both indirect
  // lobes alone, including their original normalization.
  if (total2 <= 1e-4 && nearest.x >= 0) {
    sums = array<vec4f, LAYERS>();
    support = array<vec4f, LAYERS>();
    ${colored ? "colors = array<vec4f, SLOTS>();" : ""}
    let there = lightsNow(nearest);
    let cell = nearest / stride;
    ${addShadows("cell", "1.0")}
    ${lightSlots ? addOthers("cell", "1.0") : ""}
    sums[0].w = 1.0;
  }` : ""}
  ${colored ? `for (var slot = 0u; slot < SLOTS; slot++) {
    let channel = slotChannel(slot);
    let weight = support[channel >> 2u][channel & 3u];
    textureStore(chroma, p, slot, select(vec4f(1), colors[slot] / max(weight, 1e-6), weight > 1e-4));
  }` : ""}
  var masks = select(vec4f(1), sums[0] / max(support[0], vec4f(1e-6)), support[0] > vec4f(1e-4));
  ${interleavedAO ? occlusionTaps(interleavedGI) : ""}
  textureStore(visibility, p, 0u, masks);
  for (var i = 1u; i < LAYERS; i++) {
    textureStore(visibility, p, i, select(vec4f(1), sums[i] / max(support[i], vec4f(1e-6)), support[i] > vec4f(1e-4)));
  }
  ${bounce ? `
  // Carry the receiver's own roughness to the temporal filter. Resolved
  // diffuse alpha is free until adaptive history writes its residuals.
  ${filterIrradiance ? `// Leave the brightest tap out of the estimate of its support.
  // For an isolated tap the original ceiling is in radiance units:
  // convert it to weighted irradiance. A broad return can retain
  // energy supported by other rays without changing its hue.
  let rest = max(diffuse.rgb-brightest.rgb,vec3f(0));
  let ceiling = onScreen(6.0 * PI) * brightest.w + max(rest.r,max(rest.g,rest.b));
  let incident = rest + limitLight(brightest.rgb,ceiling);` : "let incident = diffuse.rgb;"}
  ${probes ? `let at = Probe(surface.xyz, abs(surface.w), n, 0u);
  let around = probesAround(p, at, size);
  let irradiance = probeIrradiance(around, n);
  // A negative value is no light at all, which is not darkness.
  textureStore(diffuseOut, p, vec4f(select(vec3f(-1), irradiance, any(around.weights > vec4f(0))), rough));` : `textureStore(diffuseOut, p, vec4f(incident / max(${filterIrradiance ? "diffuse.w" : "total" + grid.diffuse}, 1e-6), rough));`}
  // Misses still contribute to radiance normalization, never to hit depth.
  let reflected = specular / max(vec4f(vec3f(specWeight),hitWeight),vec4f(1e-5));${probes ? `
  let share = glossHere(rough, specWeight > 0.0);
  if (share > 0.0) {
    let rays = ${filterReflections ? "expandLight(reflected.rgb,compression)" : "reflected.rgb"};
    textureStore(specularOut, p, vec4f(mix(rays, probeGloss(p, around, at, centerLobe, irradiance), share), reflected.w));
    return;
  }` : ""}
  textureStore(specularOut, p, ${filterReflections ? "vec4f(expandLight(reflected.rgb,compression),reflected.w)" : "reflected"});` : ""}
}
`;
}
