/** Cells that fill the view: columns over the picture, cut into slices that are thicker farther away. */
export interface CellPlan {
  slices: number;
  /** The slices get twice as thick over this many. */
  octave: number;
  /** The depth of the first of these octaves in metres. */
  depth: number;
}

/** Where the cells are. A shader that reads the surfaces also has `cellDepth`, the farthest one of each column. */
export const cellsWGSL = ({ slices, octave, depth }: CellPlan) => /* wgsl */ `
@group(0) var cellDepth: texture_2d<f32>;
const SLICES = ${slices}u;
fn cellGrid() -> vec3u { return vec3u(textureDimensions(cellDepth), SLICES); }
// In metres from the camera, or from the near plane of an orthographic one.
fn sliceDepth(slice: f32) -> f32 { return ${depth}.0 * (exp2(slice / ${octave}.0) - 1.0); }
fn depthSlice(depth: f32) -> f32 { return ${octave}.0 * log2(max(depth, 0.0) / ${depth}.0 + 1.0); }
fn clipDepth(clip: vec4f, worldFromClip: mat4x4f) -> f32 {
  return select(clip.z * length(worldFromClip[2].xyz), clip.w, params.perspective != 0.0);
}
// How far away the surface at a pixel is.
fn surfaceDepth(p: vec2i) -> f32 {
  let z = textureLoad(depth, p, 0);
  if (z >= 1.0) { return 1e8; }
  let at = unproject(p, textureDimensions(depth), z);
  return select(z * length(params.worldFromClip[2].xyz), abs(at.w), params.perspective != 0.0);
}
fn cellPoint(at: vec3f) -> vec3f {
  let uv = at.xy / vec2f(cellGrid().xy);
  let away = sliceDepth(max(at.z, 0.0));
  if (params.perspective == 0.0) { return worldFromDepth(params.worldFromClip, uv, away / length(params.worldFromClip[2].xyz)).xyz; }
  let world = worldFromDepth(params.worldFromClip, uv, 0.5);
  return params.eye + (world.xyz / world.w - params.eye) * away * abs(world.w);
}
// Where a cell was in the last frame, from zero to one on each axis. Outside of that there was none.
fn cellBefore(cell: vec3u) -> vec3f {
  if (params.hasPreviousView == 0u) { return vec3f(-1); }
  let clip = params.previousClipFromWorld * vec4f(cellPoint(vec3f(cell) + 0.5), 1.0);
  if (clip.w <= 0.0) { return vec3f(-1); }
  return vec3f(clip.xy / clip.w * vec2f(0.5, -0.5) + 0.5, depthSlice(clipDepth(clip, params.previousWorldFromClip)) / f32(SLICES));
}
`;

/** The whole grid moves within a cell from frame to frame, and the history averages its places. */
export const cellShiftWGSL = /* wgsl */ `
fn halton(index: u32, base: u32) -> f32 {
  var i = index;
  var share = 1.0;
  var sum = 0.0;
  while (i > 0u) {
    share /= f32(base);
    sum += share * f32(i % base);
    i /= base;
  }
  return sum;
}
fn cellShift(frame: u32) -> vec3f {
  let i = frame & 1023u;
  return vec3f(halton(i, 2u), halton(i, 3u), halton(i, 5u));
}
// The slice of the surface in the way of a point, less half of one. A point just behind it moves here.
fn cellFront(at: vec3f) -> f32 {
  let size = vec2f(textureDimensions(depth));
  let pixel = clamp(at.xy / vec2f(cellGrid().xy) * size, vec2f(0), size - 1.0);
  return depthSlice(surfaceDepth(vec2i(pixel))) - 0.5;
}
`;
