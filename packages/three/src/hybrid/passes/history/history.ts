// Reprojection must validate the texel the later passes actually read.
// Store the same binary16 velocity, even for fixed-rate lighting.
export const historyCoordinates = /* wgsl */ `
fn historyVelocity(displacement: vec2f) -> vec2f {
  return quantizeToF16(clamp(displacement,vec2f(-32000),vec2f(32000)) + params.previousJitter - params.jitter);
}

fn historyPixel(p: vec2i, size: vec2u, motion: vec2f) -> vec2i {
  let delta = floor(motion + params.jitter - params.previousJitter + 0.5);
  return clamp(p + vec2i(delta), vec2i(0), vec2i(size)-1);
}

// The age of a surface is the number of frames that had a ray on it. One without does not count and is marked by another
// half, since the past of the surface says more than the rays beside it: the light stays as it was.
fn markedAge(frames: u32, ray: bool) -> f32 { return f32(frames) + select(0.5, 0.0, ray); }
fn staysAsItWas(age: f32) -> bool { return age >= 1.0 && fract(age) > 0.0; }
`;

// A shadow and a sharp reflection belong to the very surface that a frame samples. The light that arrives from all around
// belongs to the whole pixel, whatever part of it the jitter shows, or a detailed wall loses its history all the time. So
// it adds up on the pixels themselves: what stands still has it at its own pixel, and what moves has it between four.
export const lightPlaces = /* wgsl */ `
struct Past { base: vec2i, weights: vec4f }
fn pastPixels(p: vec2i, motion: vec2f) -> Past {
  let t = fract(motion);
  return Past(p + vec2i(floor(motion)), vec4f((1.0-t.x)*(1.0-t.y), t.x*(1.0-t.y), (1.0-t.x)*t.y, t.x*t.y));
}
fn pastPixel(past: Past, i: u32) -> vec2i { return past.base + vec2i(i32(i & 1u),i32(i >> 1u)); }
`;

/** For the passes after the reprojection, which has left in `lightPast` which of the four pixels count, and for how many
 * frames the light has added up. */
export const lightPastWGSL = /* wgsl */ `
${lightPlaces}
@group(0) var lightPast: texture_2d<u32>;
fn lightAge(p: vec2i) -> f32 { return f32(textureLoad(lightPast,p,0).x >> 4u); }
fn pastOf(p: vec2i, motion: vec2f) -> Past {
  var past = pastPixels(p,motion);
  past.weights *= vec4f((vec4u(textureLoad(lightPast,p,0).x) >> vec4u(0u,1u,2u,3u)) & vec4u(1u));
  past.weights /= max(dot(past.weights,vec4f(1)),1e-6);
  return past;
}
// The one that counts for the most, for what has no mean.
fn mainPixel(p: vec2i, past: Past) -> vec2i {
  var q = p;
  var most = 0.0;
  for (var i = 0u; i < 4u; i++) {
    if (past.weights[i] > most) { most = past.weights[i]; q = pastPixel(past,i); }
  }
  return q;
}
fn pastLight(image: texture_2d<f32>, past: Past) -> vec4f {
  var light = vec4f(0);
  for (var i = 0u; i < 4u; i++) {
    if (past.weights[i] > 0.0) { light += textureLoad(image,pastPixel(past,i),0)*past.weights[i]; }
  }
  return light;
}
`;

/** Where a point was before its vertices moved, for the rows of the motion table. */
export const previousPoseWGSL = (deformed: boolean) => /* wgsl */ `
${deformed ? "@group(0) var vertexDelta: texture_2d<f32>;" : ""}
fn previousPose(p: vec2i, world: vec3f) -> vec4f {
  return vec4f(world${deformed ? " + textureLoad(vertexDelta,p,0).xyz" : ""},1);
}
`;

// Adaptive feedback lives in existing temporal textures. The motion pass
// writes an exact integer to velocity.w. The history of the diffuse light has a
// spare alpha channel for two 5-bit RMS residuals (at most 1023 in binary16),
// its own in the low bits and that of the reflections above.
export const classifyHistory = (bounce: boolean, lightSlots: number) => /* wgsl */ `
fn budgetFlags(q: vec2i, speed: f32, info: vec4f, facing: f32, response: f32, measured: bool) -> u32 {
  // The mask includes light intensity / AO strength. Recover occlusion
  // before testing the two flat ends of each visibility distribution.
  let mask = textureLoad(previousMask,q,0,0);
  var flags = 0u;
  ${lightSlots ? "" : `for (var i = 0u; i < min(3u, params.lightCount); i++) {
    let occlusion = (1.0 - mask[i]) / max(params.lights[i].shadow, 1e-4);
    if (occlusion > 0.025 && occlusion < 0.975) { flags |= 1u << i; }
  }`}
  let ao = (1.0 - mask.w) / max(params.occlusionStrength,1e-4);
  if (ao > 0.08 && ao < 0.92) { flags |= FULL_AO; }
  ${bounce ? `let residual = u32(textureLoad(previousDiffuse,q,0).a);
  let diffuse = f32(residual & 31u) / 31.0;
  let specular = f32(residual >> 5u) / 31.0;
  if (diffuse * (1.0-saturate(info.w)) > 0.36) { flags |= FULL_DIFFUSE; }
  if (info.w < 0.92) { flags |= SECOND_DIFFUSE; }
  // A mirror's lobe has very little directional variance. Glossy surfaces
  // can show a fast-moving light even when their own motion is zero.
  let rough = saturate(info.y);
  let grazing = 1.0 - saturate(facing);
  let estimate = (1.0-rough) * mix(max(0.1,info.w),1.0,grazing*grazing);
  let contribution = select(estimate,response,response >= 0.0);
  // A cold frame stores a maximum residual before it has a comparison.
  // A stationary mirror can use one warm tap before its first residual.
  // After moving a whole ray cell, the previous footprint can miss narrow
  // highlights even when reprojection still finds the same receiver.
  let sharp = rough <= MIRROR_WIDTH;
  let moved = speed >= f32(reflectionStride);
  if (!sharp || measured || moved) {
    let risk = specular * (0.65 + contribution) + min(speed * 0.015,0.19);
    // Low-contrast broad lobes need extra samples chiefly when moving or
    // changing. Preserve the full budget on high residuals and cold pixels.
    let broad = rough >= 0.55 && info.w < 0.25 && facing > 0.22;
    // A bright but stable mirror can use one tap. A moving reflection
    // or a high-frequency pattern can still promote it via its residual.
    let second = select(risk > 0.08 || (!sharp && contribution > 0.16),
                        risk > 0.2 || speed > 3.0, broad);
    if (second) { flags |= SECOND_REFLECTION; }
    if (risk > 0.34 || (moved && !broad)) { flags |= FULL_REFLECTION; }
  }` : ""}
  // Never reduce freshly uncovered or moving receivers. Reprojection
  // bypasses this classifier entirely for rejected history. Keep the full
  // glossy budget for unstable highlights and material changes.
  if (params.rayBudgetLevel >= 1u && measured && speed < 0.5) {
    flags &= ~(FULL_AO | FULL_DIFFUSE | SECOND_DIFFUSE);
    if (params.rayBudgetLevel >= 2u) {
      flags &= ~7u;
      if ((flags & FULL_REFLECTION) == 0u) { flags &= ~SECOND_REFLECTION; }
    }
  }
  ${lightSlots ? "" : `// A different lamp must receive its first full budget even in a
  // stationary region. The old channel describes a different shadow.
  for (var i = 0u; i < min(3u, params.lightCount); i++) {
    if (params.shadowHistory[0][i] == 0.0) { flags |= 1u << i; }
  }`}
  // So must any other signal that starts over. The errors of the reflections
  // are in the history of the diffuse light.
  if (params.occlusionHistory == 0.0) { flags |= FULL_AO; }
  ${bounce ? `if (params.diffuseAge < 2.0) { flags |= FULL_DIFFUSE | SECOND_DIFFUSE; }
  if (min(params.diffuseAge,params.reflectionAge) < 2.0) { flags |= FULL_REFLECTION | SECOND_REFLECTION; }` : ""}
  return flags;
}
`;

/** Where the last frame showed what a pixel reflects now. */
export const mirrorHistoryWGSL = (guide: boolean) => /* wgsl */ `
${reflectionFootprint(guide)}
// Approximate a local mirror only when the old receiver is still visible
// on the same surface. Curvature shortens the virtual image distance.
// Motion of the reflected object itself still needs neighbourhood clamping.
// xy is the place, and z is one if there is one apart from that of the surface.
fn mirrorHistory(p: vec2i, q: vec2i, size: vec2u, rough: f32, dist: f32) -> vec3f {
  // Beyond this width the direction of a lobe says less about its light than its surface does.
  if (rough > 0.6 || !(dist > 0.0 && dist < 65504.0)) { return vec3f(0); }
  let attr = textureLoad(normals,p,0);
  let row = movementAt(attr);
  ${guide ? `let surface = textureLoad(reflectionSurface,p,0);
  let tag = reflectionTag(surface);
  let lobe = resolvedLobe(surface,vec4f(decodeOct(attr.xy),row.info.y));` : ""}
  let n = ${guide ? "lobe.xyz" : "decodeOct(attr.xy)"};
  let visible = unproject(p,size,textureLoad(depth,p,0));
  let dir = normalize(visible.xyz * params.perspective - params.eye);
  let pose = previousPose(p,visible.xyz);
  let prev = vec3f(dot(row.x,pose),dot(row.y,pose),dot(row.z,pose));
  let pixel = 2.0 * abs(visible.w) * length(params.worldFromClip[0].xyz) / f32(size.x);
  let right = textureLoad(normals,min(p+vec2i(1,0),vec2i(size)-1),0);
  let down = textureLoad(normals,min(p+vec2i(0,1),vec2i(size)-1),0);
  if (rowId(right) != rowId(attr) || rowId(down) != rowId(attr)) { return vec3f(0); }
  ${guide ? `let nr = reflectionLobe(min(p+vec2i(1,0),vec2i(size)-1),vec4f(decodeOct(right.xy),0)).xyz;
  let nd = reflectionLobe(min(p+vec2i(0,1),vec2i(size)-1),vec4f(decodeOct(down.xy),0)).xyz;` :
  `let nr = decodeOct(right.xy);
  let nd = decodeOct(down.xy);`}
  let curvature = max(length(nr-n),length(nd-n)) / max(pixel,1e-6);
  let virtualDist = virtual_distance(dist,curvature,dot(n,-dir));
  let image = virtual_image(visible.xyz,dir,virtualDist,n,prev-visible.xyz);
  let clip = params.previousClipFromWorld * vec4f(image,1.0);
  if (clip.w <= 0.0) { return vec3f(0); }
  let coord = (clip.xy / clip.w * vec2f(0.5,-0.5) + 0.5) * vec2f(size);
  let parallax = length(coord - (vec2f(q)+0.5));
  if (parallax < 0.05) { return vec3f(0); }
  let candidate = vec2i(floor(coord));
  if (any(candidate < vec2i(0)) || any(candidate >= vec2i(size))) { return vec3f(0); }
  let guide = textureLoad(oldGuide,candidate,0);
  ${guide ? "if (!sameReflection(tag,guide.w)) { return vec3f(0); }" : ""}
  if (shownId(guide) != u32(row.info.x) || dot(decodeOct(attr.xy),decodeOct(unpack2x16snorm(guide.y))) < 0.96) { return vec3f(0); }
  let uv = (vec2f(candidate)+0.5) / vec2f(size);
  let old = worldFromDepth(params.previousWorldFromClip,uv,bitcast<f32>(guide.x));
  if (abs(dot(old.xyz/old.w-prev,decodeOct(attr.xy))) > max(0.0005, pixel * 2.0)) { return vec3f(0); }
  let prevDist = textureLoad(previousSpecular,candidate,0).a;
  if (abs(prevDist-dist) > max(0.2*dist,pixel*4.0)) { return vec3f(0); }
  return vec3f(coord-0.5,1.0);
}
`;

export const reflectionFootprint = (guide: boolean) => /* wgsl */ `
// A single mesh can have parallel faces at different depths. Transform
// the old receiver plane once so each tap only needs a dot product with
// its pixel and device-depth offsets. Coplanar slopes cancel exactly.
fn historyPlane(q: vec2i, size: vec2u, depthBits: u32, normal: vec3f) -> vec4f {
  let m = params.previousWorldFromClip;
  let uv = (vec2f(q)+0.5)/vec2f(size);
  let h = worldFromDepth(m,uv,bitcast<f32>(depthBits));
  let plane = vec4f(normal,-dot(normal,h.xyz)/h.w) * m;
  let stepXY = vec2f(2,-2)/vec2f(size);
  // One pixel in the tap's plane, with the same near-field floor as reprojection.
  let tolerance = max(0.0005*abs(h.w),length(m[1].xyz)*abs(stepXY.y));
  return vec4f(plane.xy*stepXY,plane.z,tolerance);
}

fn onHistoryPlane(plane: vec4f, offset: vec2i, centre: u32, tap: u32) -> bool {
  let delta = vec3f(vec2f(offset),bitcast<f32>(tap)-bitcast<f32>(centre));
  return abs(dot(plane.xyz,delta)) <= plane.w;
}

// Repeatedly rounding subpixel image motion biases a pan in one direction.
// Renormalize around the validated texel. A neighbouring receiver or a
// discontinuity in reflected distance must not bleed into this pixel.
fn previousReflection(coord: vec2f, q: vec2i, centre: vec4f) -> vec4f {
  let d = coord-vec2f(q);
  if (all(abs(d)<vec2f(0.01))) { return centre; }
  let axis = vec2i(sign(d));
  let f = abs(d);
  let origin = textureLoad(oldGuide,q,0);
  let normal = decodeOct(unpack2x16snorm(origin.y));
  let size = textureDimensions(previousSpecular);
  let plane = historyPlane(q,size,origin.x,normal);
  let end = vec2i(size)-1;
  var total = (1.0-f.x)*(1.0-f.y);
  var sum = centre*total;
  for (var i=1u; i<4u; i++) {
    let offset = vec2i(i32(i&1u),i32(i>>1u));
    let k = q + axis*offset;
    let w = select(1.0-f,f,offset!=vec2i(0));
    if (w.x*w.y <= 0.0 || any(k<vec2i(0)) || any(k>end)) { continue; }
    let sample = textureLoad(previousSpecular,k,0);
    let guide = textureLoad(oldGuide,k,0);
    ${guide ? "if (!sameReflection(guide.w,origin.w)) { continue; }" : ""}
    if (shownId(guide) != shownId(origin) || !onHistoryPlane(plane,k-q,origin.x,guide.x) ||
        dot(normal,decodeOct(unpack2x16snorm(guide.y)))<0.96 ||
        abs(sample.a-centre.a)>0.2*centre.a) { continue; }
    sum += sample*w.x*w.y;
    total += w.x*w.y;
  }
  return sum/total;
}
`;
