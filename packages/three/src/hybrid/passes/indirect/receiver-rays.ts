import { raysWGSL, shadowQuery } from "../hits/alpha.ts";
import { counterWGSL } from "../../shared/counters.ts";
import { emitterFeedbackWGSL } from "../reflections/emitter-feedback.ts";
import { emitterSampling } from "../reflections/emitter-sampling.ts";
import { hitQueueWGSL } from "../hits/hit-queue-wgsl.ts";
import { historyWGSL, lightBlendWGSL } from "../history/history-filter.ts";
import { cellTraces, cellWGSL, pixelsWGSL } from "../../shared/pixels.ts";
import { probeLookupWGSL } from "./probes.ts";
import { radianceWGSL } from "./radiance.ts";
import { rayBudget, reflectionLimitWGSL, tally, tallyReceiver } from "../../shared/sampling.ts";
import { leavesProxy, rayOriginWGSL } from "../shadows/shadows.ts";
import { thinDeclarations } from "../reflections/thin-reflections.ts";
import type { ViewProgram } from "../../shared/program.ts";

// The rays of the receivers on the screen, for their reflections and, without probes, for their diffuse light. The two
// stay together because a rough surface uses every ray for both lobes, weighted by the density of all of them.

const sampleArguments = "position: vec3f, bias: f32, n: vec3f, mapped: vec3f, width: f32, metalness: f32, cell: vec2u, samples: u32, mirrors: u32, sharedWeight: bool";
const continues = (view: ViewProgram) => view.radianceCache || view.bounces > 1;
const glossWeightWGSL = /* wgsl */ `
// The visible-normal PDF is D*G1/(4*N.V). Cancel D and use
// the path tracer's Smith visibility. Normalize Schlick at the
// macro normal so a metal does not dominate nearby dielectric taps.
fn glossWeight(gloss: vec3f, view: vec3f, d: vec3f, nv: f32, gv: f32, a: f32, guideF0: f32) -> f32 {
  let nl = saturate(dot(gloss,d));
  let grazing = pow(1.0-saturate(dot(view,normalize(view+d))), 5.0);
  let smith = 2.0*(nv+gv)*nl*vis_smith_joint_approx(a*a,nv,nl);
  return smith * mix(guideF0,1.0,grazing) / mix(guideF0, 1.0, pow(1.0-nv, 5.0));
}
`;
// Either traces a ray and queues its hit, or adds the light that it brought.
const sampleDirections = (view: ViewProgram, queues: boolean) => /* wgsl */ `  let frame = basis(n);
  // What is smoother than three.js draws counts as a mirror wherever light
  // is weighted or filtered, but its rays keep to the lobe that it has.
  let rough = select(width, 0.045, width <= MIRROR_WIDTH);
  let a = select(rough * rough, max(width * width, 1e-5), width <= MIRROR_WIDTH);
  // A bias keeps the ray clear of its receiver. The BRDF and reprojection
  // both use the true surface-to-eye vector, including at close range.
  let origin = position + n * bias;
  let diffuseCell = cell / u32(diffuseStride / stride);
  ${queues ? "keepOrigin(cell, origin);" : ""}
  let view = normalize(params.eye - position * params.perspective);
  // A steep perturbation can point behind the eye at grazing angles.
  // Keep the geometric frame for diffuse light, ray bias and sidedness.
  let gloss = select(n, mapped, dot(view, mapped) > 0.0);
  let glossyFrame = basis(gloss);
  let reflectionCell = cell / u32(reflectionStride / stride);
  let cones = reflectionCones(origin, gloss, view, a, mirrors, sharedWeight);
  let guided = cones.mass.x > 0.0;
  let nv = clamp(dot(gloss,view), 1e-4, 1.0);
  let gv = sqrt(mix(nv*nv, 1.0, a*a));
  // Estimate the angular shape only. Use the standard dielectric F0,
  // and keep the mean of the F0=0 and F0=1 curves for colored metals
  // sharing one RGB lobe. Three applies the actual colored BRDF later.
  let guideF0 = mix(0.04, 0.5, saturate(metalness));
  ${queues ? "" : "var specWeight = 0.0;"}
  // Keep a single call site for the full path and material switch. Drivers
  // may inline the entire scene into each caller. Preserve both sequences
  // and their independent sample counts (including zero).
  for (var ray = 0u; ray < samples + mirrors; ray++) {
    let mirror = ray >= samples;
    var fromCone = false;
    var d: vec3f;
    ${!queues ? "var weight = 1.0; var pdfRatio = 1.0; var chosen = 4u;" : ""}
    ${continues(view) ? `// On separate grids the diffuse prefix may be absent at a mirror
    // receiver. Reserve its logical slots so the mirror sequence stays fixed.
    let sampleSlot = ray + select(0u, params.diffuseRays - samples, mirror && sharedWeight && diffuseStride != reflectionStride);
    ${queues ? "" : "diffuseSeed = pathSeed(cell, sampleSlot, mirror);"}` : ""}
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
        // A width of zero asks for the mirror direction itself.
        if (rough > MIRROR_WIDTH || mirrors > 1u || (width > 0.0 && params.historyLimit != 0u)) {
          h = sample_vndf(view,glossyFrame,a,point.x,point.y);
        }
        d = reflect(-view,h);
      }
      if (dot(n,d) <= 0.0 || dot(gloss,d) <= 0.0) { continue; }
      ${queues ? "" : "chosen = selected;"}
    } else {
      let xy = disk(ray, samples, diffuseCell, 4u);
      d = frame * vec3f(xy, sqrt(max(0.0, 1.0 - dot(xy, xy))));
    }${queues ? "" : `
    // Both sequences cover the hemisphere of a rough surface. Weight every
    // ray by the density of all of them and let it light both lobes.
    let cosine = saturate(dot(n,d)) / PI;
    let shares = rough > 0.25;
    var lobe = 0.0;
    if ((mirror || shares) && dot(gloss,d) > 0.0) {
      let h = normalize(view+d);
      let nh = saturate(dot(gloss,h));
      if (guided) { pdfRatio = reflectionPdfRatio(cones, d, chosen, mirrors, a*a, nh, nv+gv); }
      weight = glossWeight(gloss, view, d, nv, gv, a, guideF0);
      lobe = d_ggx(a*a,nh) / (2.0*(nv+gv));
    } else { weight = 0.0; }
    let glossy = f32(mirrors) * lobe / pdfRatio;
    let even = f32(samples) * cosine;
    let pooled = max(glossy + even, 1e-12);
    let diffuseShare = select(select(cosine / max(even,1e-12), 0.0, mirror), cosine / pooled, shares);
    let glossShare = select(select(0.0, pdfRatio / f32(max(1u,mirrors)), mirror), lobe / pooled, shares);
    specWeight += weight * glossShare;`}`;

const indirectWGSL = (view: ViewProgram) => /* wgsl */ `
fn indirect(${sampleArguments}) -> mat2x4f {
  var diffuse = vec3f(0);
  var specular = vec4f(0);
  var hits = 0.0;
${sampleDirections(view, false)}
    ${view.materialBinning ? "" : "primaryEmitter = 0u; primaryEmission = 0.0;"}
    ${view.materialBinning ? `let hit = rayLight(sampleAddress(cell, ${continues(view) ? "sampleSlot" : "ray"}));` :
      `${view.radianceCache ? "beginPath(cell, sampleSlot, mirror, select(1.0, a, mirror), ray == 0u || ray == samples);" : ""}
    let hit = incoming(origin, d, select(${view.bounces}u,params.reflectionBounces,mirror), mirror, isSharp(mirror, a));`}
    if (diffuseShare > 0.0) {
      // A single ray cannot distinguish a rare outlier from a bright
      // diffuse return. With spatial support, keep the same emergency
      // ceiling as a smooth reflector and test the footprint at resolve.
      diffuse += limitLight(hit.rgb, onScreen(${view.filterIrradiance ? "BRIGHTEST_RAY" : "6.0"})) * diffuseShare;
    }
    if (mirror || glossShare > 0.0) {
      let light = limitLight(hit.rgb, onScreen(BRIGHTEST_RAY));
      ${view.materialBinning ? "" : `// Only the ordinary sequence trains the distribution. Undo MIS
      // here so that successfully guiding a light cannot erase its vote.
      if (mirror && primaryEmitter != 0u && !fromCone) {
        learnEmitter(origin, light, weight, rough);
      }`}
      if (mirror && hit.w > 0.0) { hits += pdfRatio; }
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

/** One dispatch for all of it, or with a queue one that traces, those of the queue, and one that adds the light up. A
 * finer grid of the shadows does not concern them. */
export function receiverRaysWGSL({ grid, ...others }: ViewProgram) {
  const view: ViewProgram = { ...others, grid: { ...grid, dispatch: grid.receivers, mixed: grid.diffuse !== grid.reflection } };
  const { thinReflections: thin, materialBinning: queued, emitterFeedback, radianceCache, screenProbes: probes, coverage } = view;
  const candidates = view.solidReflections ? "solid" : !!coverage;
  const counted = !!view.counters?.sampling, adaptive = view.sampling === "adaptive", leaves = leavesProxy(view);
  // With a queue the ray itself finds out whether it began inside of a stand-in.
  const later = queued && leaves && !view.origins;
  const begin = (name: string) => /* wgsl */ `
@compute @workgroup_size(8, 8)
fn ${name}(@builtin(global_invocation_id) ${queued ? "local" : "thread"}: vec3u) {
  let size = textureDimensions(depth);
  ${queued ? `if (any(local.xy >= rayTile.size)) { return; }
  let thread = local + vec3u(rayTile.corner,0u);` : ""}
  ${cellWGSL(queued ? undefined : "diffuseOut", view)}`;
  const entry = (queues: boolean) => /* wgsl */ `${begin(queues ? "traceHits" : "indirectLight")}
  let traceDiffuse = ${cellTraces(view, grid.diffuse)};
  let traceReflection = ${cellTraces(view, grid.reflection)};
  ${emitterFeedback ? "placeEmitters(pixel, size);" : ""}
  let z = textureLoad(depth, pixel, 0);
  let material = receiver(pixel);
  ${queues ? "" : "var radiance: mat2x4f;"}
  if (z < 1.0 && material.w >= 0.0) {
    let world = unproject(pixel, size, z);
    let normal = normalize(material.xyz);
    let bias = receiverBias(world, normal, size);
    let lobe = ${view.guide ? "lobeAt(pixel, material)" : "vec4f(normal,material.w)"};
    let metalness = ${view.motion ? "movementAt(textureLoad(normals,pixel,0)).info.w" : "0.0"};
    ${adaptive ? "let flags = u32(textureLoad(velocity,pixel,0).w);" : ""}
    let mostDiffuse = select(0u, params.diffuseRays, traceDiffuse);
    let allowed = select(0u, params.reflectionRays, traceReflection${view.reflectionRoughness ? " && lobe.w < params.reflectionLimit" : ""});
    let mostMirrors = reflectionLimit(allowed, lobe.w);
    let samples = ${rayBudget(view.sampling, "diffuse", "mostDiffuse")};
    let mirrors = ${rayBudget(view.sampling, "reflection", "mostMirrors")};
    ${tallyReceiver(counted && grid.shadow !== grid.dispatch, adaptive)}
    ${tally(counted, "diffuseRays", "samples")}
    ${tally(counted, "diffuseLimit", "mostDiffuse")}
    ${adaptive ? tally(counted, "reflectionBypasses", "u32(allowed > 0u && mirrors == 0u)") : ""}
    ${tally(counted, "reflectionSamples", "mirrors")}
    ${tally(counted, "reflectionLimit", "mostMirrors")}
    ${tally(counted, "singleReflection", "select(0u,1u,mirrors == 1u)")}
    ${tally(counted, "fullReflection", "select(0u,1u,mirrors > 0u && mirrors == mostMirrors)")}
    ${leaves && !later ? `var pos = world.xyz;
    if (samples + mirrors > 0u) { pos = rayOrigin(pixel, size, z, pos, normal, bias) - normal * bias; }` : "let pos = world.xyz;"}
    ${queues ? "if (samples + mirrors > 0u) { traceDirections(pos, bias, normal, lobe.xyz, lobe.w, metalness, id.xy, samples, mirrors, true); }"
      : "if (samples + mirrors > 0u) { radiance = indirect(pos, bias, normal, lobe.xyz, lobe.w, metalness, id.xy, samples, mirrors, true); }"}
  }
  ${queues ? "" : `// The unfiltered diffuse alpha also carries the reflection sample weight.
  if (traceDiffuse || traceReflection) { textureStore(diffuseOut, id.xy, radiance[0]); }
  if (traceReflection) { textureStore(specularOut, id.xy, radiance[1]); }`}
}
`;
  // Every pixel of a pane has one ray in the mirror direction, and the filter widens it to the lobe. A ray for four pixels
  // would flicker on ripples: it moves with the subpixel shift of the camera, and there is no history to average it.
  const paneArguments = "ray.position, ray.bias, ray.normal, ray.normal, 0.0, 0.0, pixel, 0u, 1u, false";
  const paneEntry = (queues: boolean) => /* wgsl */ `
@compute @workgroup_size(8, 8)
fn ${queues ? "tracePanes" : "lightPanes"}(@builtin(global_invocation_id) thread: vec3u) {
  ${queued ? `if (any(thread.xy >= rayTile.size)) { return; }
  let pixel = thread.xy + rayTile.corner;` : `let pixel = thread.xy;
  if (any(pixel >= textureDimensions(thinOutput))) { return; }`}
  var ray: PaneRay;
  let found = paneRay(vec2i(pixel), textureDimensions(depth), &ray);
  ${queues ? `if (found) { traceDirections(${paneArguments}); }`
    : `var reflected = vec4f(0);
  if (found) { reflected = paneLight(indirect(${paneArguments})[1]); }
  textureStore(thinOutput, pixel, reflected);`}
}
`;
  return /* wgsl */ `
${raysWGSL(view.paths!("receivers", queued, view.solidReflections), shadowQuery(candidates, view.solidReflections ? "none" : view.shadowTint))}
${pixelsWGSL(view)}
${leaves ? rayOriginWGSL(view.origins, view.proxyTolerance) : ""}
${view.counters ? counterWGSL : ""}
${radianceCache ? radianceWGSL(view) : ""}
${probes ? probeLookupWGSL(view) : ""}
${thin ? thinDeclarations : ""}
${reflectionLimitWGSL(probes)}
// The emitter draw must not reuse the GGX pair.
fn emitterPoint(cell: vec2u) -> vec2f {
  return progressivePoint(0u, 1u, cell, 31u);
}
${emitterFeedbackWGSL(emitterFeedback)}
${emitterSampling}
${glossWeightWGSL}
${queued ? `${hitQueueWGSL("shadeHits", candidates, radianceCache, later ? view.proxyTolerance : 0)}
// Sorting must not change the sample sequence, so it comes from the place of the ray.
fn startPath(address: u32, mirror: bool, spread: f32, leads: bool) {
  ${continues(view) ? `let cell = cellOf(address);
  let sampleIndex = sampleOf(address);
  diffuseSeed = pathSeed(cell, sampleIndex, mirror);` : ""}
  ${radianceCache ? "beginPath(cell, sampleIndex, mirror, spread, leads);" : ""}
}
fn missLight(d: vec3f) -> vec4f { return vec4f(distantRadiance(d,0u),0); }
fn pathSegments(mirror: bool) -> u32 { return select(${view.bounces}u,params.reflectionBounces,mirror); }
fn finishPath(address: u32, origin: vec3f, light: vec3f, spread: f32, vote: f32) {
  ${emitterFeedback ? `if (vote <= 0.0 || primaryEmitter == 0u) { return; }
  let size = textureDimensions(depth);
  placeEmitters(sourcePixel(vec2i(cellOf(address)), size), size);
  learnEmitter(origin, limitLight(light, onScreen(BRIGHTEST_RAY)), vote, sqrt(spread));` : ""}
}
fn traceDirections(${sampleArguments}) {${later ? "\n  leaving = n;" : ""}
${sampleDirections(view, true)}
    ${emitterFeedback ? `// Only the ordinary sequence trains the distribution.
    let vote = select(0.0, glossWeight(gloss, view, d, nv, gv, a, guideF0), mirror && !fromCone && rough > MIRROR_WIDTH);` : "let vote = 0.0;"}
    _ = traceHit(origin, d, sampleAddress(cell, ${continues(view) ? "sampleSlot" : "ray"}), mirror, select(1.0, a, mirror), ray == 0u || ray == samples, saturate(vote));
  }
}
${entry(true)}${thin ? paneEntry(true) : ""}` : ""}
@group(0) var diffuseOut: texture_storage_2d<rgba16float, write>;
@group(0) var specularOut: texture_storage_2d<rgba16float, write>;
${indirectWGSL(view)}
${entry(false)}${thin ? paneEntry(false) : ""}
`;
}

/** The history of the diffuse light from these rays. */
export const diffuseHistoryWGSL = (view: ViewProgram) => historyWGSL(view, {
  entry: "accumulateDiffuse",
  age: "params.diffuseAge",
  half: view.grid.diffuse === 2,
  format: "rgba16float",
  blend: lightBlendWGSL(view.grid.diffuse, view.filterIrradiance),
  errors: view.sampling === "adaptive",
});
