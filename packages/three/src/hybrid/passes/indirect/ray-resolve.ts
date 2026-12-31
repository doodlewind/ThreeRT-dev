import { occlusionTaps, sparseTapsWGSL } from "../shadows/occlusion.ts";
import { pixelsWGSL, sameSurfaceWGSL } from "../../shared/pixels.ts";
import { probeLookupWGSL } from "./probes.ts";
import { cellGroup, rayCellsWGSL } from "../../shared/ray-cells.ts";
import { lightRangeWGSL } from "../reflections/reflection-filter.ts";
import { slotsWGSL, viewLayers } from "../../shared/shadow-channels.ts";
import { unrolled } from "../../shared/unrolled.ts";
import type { ViewProgram } from "../../shared/program.ts";
import { filteredHere } from "../../shared/signals.ts";

/** Expands the rays of a grid to the pixels, along the surfaces they were traced on. */
export function resolveWGSL(view: ViewProgram) {
  const { grid, colored, lightSlots, diffuseRays, filterIrradiance, guide, screenProbes: probes, interleavedAO, interleavedGI } = view;
  const { reflectionDenoising: filterReflections } = view, bounce = !!view.paths;
  // Adds the shadows in a ray cell to those of the pixel. Nearly all cells have the same lights.
  const addShadows = (near: string) => `var alike = true;
      ${unrolled("i", viewLayers(lightSlots), `
        let same = ${lightSlots ? `${near}.lights[i] == lights[i]` : "true"};
        alike &= same;
        let part = select(0.0, w, same);
        sums[i] += unpack4x8unorm(${near}.shadows[i]) * part;
        support[i] += vec4f(part);
      `)}${colored ? `
      if (alike) {
        for (var slot = 0u; slot < used; slot++) { colors[slot] += textureLoad(chromaIn, q / stride, slot, 0) * w; }
      }` : ""}`;
  // For those that do not: what they have of these lights is in other channels.
  const addOthers = `for (var i = 0u; i < LAYERS; i++) {
        if (there[i] == lights[i]) { continue; }
        let shadows = shadowsOf(lights[i], i, there, raw, q / stride);
        sums[i] += shadows.value * shadows.known * w;
        support[i] += shadows.known * w;
      }${colored ? `
      for (var slot = 0u; slot < used; slot++) {
        let light = lightIn(lights, slotChannel(slot));
        for (var other = 0u; other < SLOTS; other++) {
          if (lightIn(there, slotChannel(other)) == light) { colors[slot] += textureLoad(chromaIn, q / stride, other, 0) * w; break; }
        }
      }` : ""}`;

  const signals = (step: 1 | 2) => {
    const shadows = grid.shadow === step;
    const indirect = diffuseRays && grid.diffuse === step;
    const reflections = bounce && grid.reflection === step;
    return shadows || indirect || reflections ? { shadows, indirect, reflections } : undefined;
  };
  const radius = (step: 1 | 2) => step === 1 && !filteredHere(view.denoiser) ? 0 : interleavedAO ? 1 : view.raySpread ?? 2;
  const cells = (step: 1 | 2) => {
    const here = signals(step);
    return here ? rayCellsWGSL(step, here, lightSlots, radius(step)) : "";
  };
  const steps = ([1, 2] as const).filter(signals);
  /** Nobody looks at the cells of such a grid where no reflection ray is in reach. */
  const onlyReflections = (step: 1 | 2) => {
    const { shadows, indirect } = signals(step)!;
    return !shadows && !indirect;
  };

  // Share the plane and normal tests across signals on the same grid. In a
  // mixed dispatch the raw textures use full pixel coordinates. The diffuse
  // alpha channel holds specular support even when diffuse RGB was skipped.
  const taps = (step: 1 | 2) => {
    const here = signals(step);
    if (!here) return "";
    const { shadows: mask, indirect: gi, reflections: spec } = here;
    // At full rate every pixel has a ray of its own.
    const besides = (away: string) => step === 2 ? ` + otherSurface(${away})` : "";
    const sums = gi && !filterIrradiance;
    // Without diffuse light there is nothing to look for around a surface that has no rays.
    const seen = !gi && view.reflectionRoughness ? "reflects && rough < params.reflectionLimit" : "reflects";
    const gate = spec && !onlyReflections(step);
    // Some drivers mix up the numbers of a structure that is copied as a whole.
    const near = "(*near)";
    return /* wgsl */ `${sums ? `
  var total = 0.0;` : ""}${mask && lightSlots ? `
  var others = 0u;` : ""}
  const radius${step} = ${radius(step)}i;
  let place${step} = vec2i(thread.xy) / ${step}i + radius${step};
  for (var y = -radius${step}; y <= radius${step}${onlyReflections(step) ? ` && ${seen}` : ""}; y++) {
    for (var x = -radius${step}; x <= radius${step}; x++) {
      let logical = p / ${step}i + vec2i(x,y);
      let tile = clamp(logical,vec2i(0),(vec2i(size)-1)/${step}i);
      let q = gridPixel(tile, size, ${step}i);
      let near = &cells${step}[(place${step}.y + y) * SIDE${step} + place${step}.x + x];
      if (${near}.width < 0.0) { continue; }
      let plane = dot(${near}.position - surface.xyz, n) * slope;
      let similarity = dot(n, ${near}.normal);
      let deltaPixel = vec2f(q-p)/${step}.0;
      let r2 = dot(deltaPixel,deltaPixel);
      let area = exp2(-0.25 * r2);
      let w = area * sameSurface(plane, similarity)${besides("deltaPixel")};${sums ? `
      total += w;` : ""}
      ${mask ? `${addShadows(near)}${lightSlots ? `
      others |= u32(!alike) << u32((y + radius${step}) * (2 * radius${step} + 1) + x + radius${step});` : ""}` : ""}
      ${gi ? filterIrradiance ? `// A clamped border must not count one ray as multiple witnesses.
      if (all(tile == logical)) {
        let energy = halves(${near}.diffuse).rgb * w;
        let level = max(energy.x,max(energy.y,energy.z));
        brightest = select(brightest,vec4f(energy,w),level>peak);
        peak = max(peak,level);
        diffuse += vec4f(energy,w);
      }` : `diffuse += halves(${near}.diffuse) * w;` : ""}
      ${spec ? `${gate ? `if (${seen}) {\n      ` : ""}let sample = halves(${near}.specular);
      let gap = rough - ${near}.lobe.w;
      ${guide ? `// Limit cross-edge reuse by either normal, without counting a smooth geometric normal twice.
      let alignment = min(similarity, dot(centerLobe.xyz, ${near}.lobe.xyz));` : ""}
      let share = area * sameSurface(plane, ${guide ? "alignment" : "similarity"}) * exp2(-sharp * r2 - 32.0 * gap * gap)${besides("deltaPixel")};
      let ws = ${near}.sent * share;
${filterReflections ? `      // A ray that was sent to a lamp is bright and counts for little, so it is no outlier. What it adds is compressed.
      specular += vec4f(compressLight(sample.rgb * ${near}.sent, compression) * share, sample.w * ws);
      shares += share;` : "      specular += sample * ws;"}
      specWeight += ws;
      hitWeight += select(0.0,ws,sample.w > 0.0);${gate ? "\n      }" : ""}` : ""}
    }
  }${mask && lightSlots ? `
  // On their own, so that the loop above has no branches.
  for (; others != 0u; others &= others - 1u) {
    let i = i32(countTrailingZeros(others));
    let side = 2 * radius${step} + 1;
    let q = gridPixel(clamp(p / ${step}i + vec2i(i % side, i / side) - radius${step}, vec2i(0), (vec2i(size) - 1) / ${step}i), size, ${step}i);
    let away = vec2f(q - p) / ${step}.0;
    let plane = dot(unproject(q, size, textureLoad(depth, q, 0)).xyz - surface.xyz, n) * slope;
    let w = exp2(-0.25 * dot(away, away)) * sameSurface(plane, dot(n, receiver(q).xyz))${besides("away")};
    let there = lightsNow(q);
    ${addOthers}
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
${slotsWGSL(lightSlots, view.stillOcclusion)}
${probes ? probeLookupWGSL(view) : ""}
${filterReflections ? lightRangeWGSL : ""}
${interleavedAO ? sparseTapsWGSL(interleavedGI) : ""}
${sameSurfaceWGSL}
// What the four nearest cells count for whatever their surface is, so that no pixel is without light.
fn otherSurface(away: vec2f) -> f32 {
  let near = max(vec2f(0), 1.0 - abs(away));
  return OTHER_SURFACE * near.x * near.y;
}
${cells(1)}${cells(2)}
var<workgroup> surfaces: atomic<u32>;${bounce ? `
var<workgroup> mirrored: atomic<u32>;` : ""}
@compute @workgroup_size(${cellGroup}, ${cellGroup})
fn resolve(@builtin(global_invocation_id) id: vec3u, @builtin(workgroup_id) group: vec3u,
    @builtin(local_invocation_id) thread: vec3u, @builtin(local_invocation_index) index: u32) {
  let size = textureDimensions(depth);
  let p = vec2i(id.xy);
  let z = select(1.0, textureLoad(depth, p, 0), all(id.xy < size));
  let geometry = receiver(p);
  let empty = z >= 1.0 || geometry.w < 0.0;${bounce ? `
  let centerLobe = lobeAt(p, geometry);
  let rough = centerLobe.w;` : ""}
  // A group in the sky reads no cells.
  if (!empty) { atomicStore(&surfaces, 1u); }
  if (workgroupUniformLoad(&surfaces) != 0u) {${steps.map(step => `
    for (var i = i32(index); i < SIDE${step} * SIDE${step}; i += ${cellGroup ** 2}) {
      cells${step}[i] = readCell${step}(vec2i(group.xy * ${cellGroup / step}u) + vec2i(i % SIDE${step}, i / SIDE${step}) - ${radius(step)}, size);${signals(step)!.reflections ? `
      if (cells${step}[i].sent > 0.0) { atomicStore(&mirrored, 1u); }` : ""}
    }`).join("")}
  }
  ${bounce ? `// Rough surfaces with the light of the probes send no rays. Where no ray is in reach of the group, there is nothing to add up.
  let reflects = workgroupUniformLoad(&mirrored) != 0u;` : "workgroupBarrier();"}
  if (any(id.xy >= size)) { return; }
  if (empty) {
    for (var i = 0u; i < textureNumLayers(visibility); i++) { textureStore(visibility, p, i, vec4f(1.0)); }
    ${colored ? "for (var i = 0u; i < SLOTS; i++) { textureStore(chroma,p,i,vec4f(1)); }" : ""}
    ${bounce ? `
    textureStore(diffuseOut, p, vec4f(0));
    textureStore(specularOut, p, vec4f(0));` : interleavedGI ? "textureStore(diffuseOut, p, vec4f(0));" : ""}
    return;
  }
  let surface = unproject(p, size, z);
  let n = normalize(geometry.xyz);
  let slope = f32(size.y) / max(0.001, surface.w);
  let lights = lightsNow(p);
  var sums: array<vec4f, LAYERS>;
  var support: array<vec4f, LAYERS>;
  ${colored ? `var colors: array<vec4f, SLOTS>;
  var used = 0u;
  while (used < SLOTS && lightIn(lights, slotChannel(used)) < params.lightCount) { used++; }` : ""}
  ${bounce ? `
  ${diffuseRays ? "var diffuse = vec4f(0);" : ""}${filterIrradiance ? `
  var brightest = vec4f(0);
  var peak = 0.0;` : ""}
  var specular = vec4f(0);
  var specWeight = 0.0;${filterReflections ? "\n  var shares = 0.0;" : ""}
  var hitWeight = 0.0;
  // A smooth mirror should retain narrow lines and contact detail. Broader
  // lobes need the larger footprint used for diffuse illumination.${filterReflections ? `
  // This estimate enters the history, so keep nearly all of its light. A
  // mirror has no noise to hold back.
  let compression = 0.1 * params.exposure * smoothstep(MIRROR_WIDTH,0.16,rough);` : ""}
  let sharp = (1.0 - smoothstep(MIRROR_WIDTH, 0.29, rough)) * select(1.45, select(0.70,1.22,params.accumulates != 0u), reflectionStride == 2);` : ""}
  ${taps(1)}${taps(2)}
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
  ${!diffuseRays ? "" : filterIrradiance ? `// Leave the brightest tap out of the estimate of its support.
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
  textureStore(diffuseOut, p, vec4f(select(vec3f(-1), irradiance, any(around.weights > vec4f(0))), rough));` : !diffuseRays ? "textureStore(diffuseOut, p, vec4f(vec3f(0), rough));" : `textureStore(diffuseOut, p, vec4f(incident / max(${filterIrradiance ? "diffuse.w" : "total"}, 1e-6), rough));`}
  // Misses still contribute to radiance normalization, never to hit depth.
  let reflected = ${filterReflections ? `vec4f(expandLight(specular.rgb / max(shares, 1e-6), compression) * (shares / max(specWeight, 1e-6)), specular.w / max(hitWeight, 1e-6))`
    : "specular / max(vec4f(vec3f(specWeight),hitWeight),vec4f(1e-6))"};${probes ? `
  let share = glossHere(rough, specWeight > 0.0);
  if (share > 0.0) {
    textureStore(specularOut, p, vec4f(mix(reflected.rgb, probeGloss(p, around, at, centerLobe, irradiance), share), reflected.w));
    return;
  }` : ""}
  textureStore(specularOut, p, reflected);` : ""}
}
`;
}
