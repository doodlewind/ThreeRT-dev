// Fat lines on the path tracer: three.js's `LineSegments2`, `Line2` and `Wireframe` (examples/jsm/lines), a mesh
// whose geometry is a `LineSegmentsGeometry`: a start and an end for each segment, with a `LineMaterial` or a
// `Line2NodeMaterial` that says how wide they are.
//
// A width in pixels is the view's to place: an object's segments are one particle system of the engine, a quad each
// that the engine places every frame on the GPU (renderer/shaders/particles.wgsl) where the segment is on the
// screen, and the material function cuts the quad to the segment's outline there: every pixel within half the width
// of it, so its ends are round and a line of several meets itself at its joints. Where the segments are, their
// colours and their distances along the line are the particles' rows of data, read where a quad is placed and where
// it is hit, which the engine takes in place: a line that moves, or of which more or fewer segments are drawn, is
// not a scene built again.
//
// A width in the world's units (`worldUnits`) is the same from anywhere: those segments are geometry that stands, a
// round tube each (`fatLineTubes`). A dashed one's are, as three.js draws them, flat bands that face the view with
// square ends: quads of the same system as a width in pixels, as wide in the world.
//
// three.js's own lines (`THREE.Line`, `LineSegments`, `LineLoop`) are the same quads of the same system: three.js's
// renderers draw them one pixel of the picture wide whatever the material's `linewidth` says, and so they are here.
// Their segments are between the entries of the geometry's index (else its vertices) as the object's kind joins
// them, their dashes a `LineDashedMaterial`'s by the geometry's `lineDistance`, their colours the geometry's `color`.

import * as THREE from "three";
import type { AttachedMaterialShader } from "./addons.ts";
import type { ExtractedGeometry } from "./geometry.ts";
import { pointLens } from "./points.ts";
import type { CompiledParticleFunction, NodeMaterialFrame } from "./types.ts";

type Attribute = THREE.BufferAttribute | THREE.InterleavedBufferAttribute;

/**
 * What a line's material says of its lines: a fat line's, whichever of three.js's two it is (a `LineMaterial`, a
 * `Line2NodeMaterial`), or a thin line's (a `LineBasicMaterial`, a `LineDashedMaterial`, their node materials).
 */
export interface LineStyle {
  /** The width: logical pixels, or with `worldUnits` the world's units. */
  linewidth: number;
  worldUnits: boolean;
  dashed: boolean;
  dashScale: number;
  dashSize: number;
  gapSize: number;
  dashOffset: number;
  /**
   * How a segment shows its two ends' colours, where the material shows the geometry's: from one to the other along
   * it (a `LineMaterial`, as three.js's WebGL renderer draws it, and a thin line), or each over its half (a
   * `Line2NodeMaterial`, as its WebGPU renderer does).
   */
  colors: "none" | "blend" | "halves";
}

const number = (v: unknown, otherwise: number): number => (typeof v === "number" && Number.isFinite(v) ? v : otherwise);

/** Whether an object is one of three.js's fat lines: a mesh of a `LineSegmentsGeometry`. */
export function isFatLine(obj: THREE.Object3D): obj is THREE.Mesh {
  return (obj as THREE.Mesh).isMesh === true && ((obj as THREE.Mesh).geometry as { isLineSegmentsGeometry?: boolean } | undefined)?.isLineSegmentsGeometry === true;
}

/** A fat line's style as its material has it now (`geometry`: whose colours it may show). */
export function fatLineStyle(material: THREE.Material | null | undefined, geometry: THREE.BufferGeometry): LineStyle {
  const m = (material ?? {}) as { linewidth?: unknown; worldUnits?: unknown; dashed?: unknown; dashScale?: unknown; scale?: unknown; dashSize?: unknown; gapSize?: unknown; dashOffset?: unknown; vertexColors?: unknown; isLine2NodeMaterial?: boolean };
  const colored = m.vertexColors === true && geometry.getAttribute("instanceColorStart") !== undefined && geometry.getAttribute("instanceColorEnd") !== undefined;
  return {
    linewidth: Math.max(0, number(m.linewidth, 1)),
    worldUnits: m.worldUnits === true,
    dashed: m.dashed === true,
    // (A `LineMaterial` names it `dashScale`, a `Line2NodeMaterial` `scale`, as a `LineDashedMaterial` does.)
    dashScale: number(m.dashScale, number(m.scale, 1)),
    dashSize: number(m.dashSize, 1),
    gapSize: number(m.gapSize, 1),
    dashOffset: number(m.dashOffset, 0),
    colors: !colored ? "none" : m.isLine2NodeMaterial === true ? "halves" : "blend",
  };
}

/**
 * The segments three.js draws of a fat line's geometry. `capacity`: all it has (its `instanceStart`'s), each a
 * particle of the object's system; the first `drawn` are drawn (its `instanceCount`).
 */
export function fatLineSegments(geometry: THREE.BufferGeometry): { capacity: number; drawn: number } {
  const start = geometry.getAttribute("instanceStart") as Attribute | undefined;
  const end = geometry.getAttribute("instanceEnd") as Attribute | undefined;
  const capacity = start && end ? Math.min(start.count, end.count) : 0;
  const count = (geometry as THREE.InstancedBufferGeometry).instanceCount;
  const drawn = typeof count === "number" && Number.isFinite(count) ? Math.min(capacity, Math.max(0, Math.floor(count))) : capacity;
  return { capacity, drawn };
}

const version = (a: Attribute | undefined): number => {
  if (!a) return -1;
  return (a as THREE.InterleavedBufferAttribute).isInterleavedBufferAttribute === true ? (a as THREE.InterleavedBufferAttribute).data.version : (a as THREE.BufferAttribute).version;
};

/** What a fat line's segments are made of, as a string that changes when they do: its attributes' versions. */
export function fatLineVersion(geometry: THREE.BufferGeometry): string {
  const of = (name: string) => version(geometry.getAttribute(name) as Attribute | undefined);
  return `${of("instanceStart")},${of("instanceEnd")},${of("instanceDistanceStart")},${of("instanceDistanceEnd")},${of("instanceColorStart")},${of("instanceColorEnd")}`;
}

/** Whether an object is one of three.js's own lines: a `THREE.Line`, a `LineSegments` or a `LineLoop`. */
export function isThinLine(obj: THREE.Object3D): obj is THREE.Line {
  return (obj as THREE.Line).isLine === true;
}

/**
 * A thin line's style as its material has it now (`geometry`: whose colours it may show). Its width is one pixel of
 * the picture, `pixelRatio` of which are a logical one: three.js's renderers draw these lines so, and do not read
 * the material's `linewidth`. A `LineDashedMaterial`'s line is dashed (`scale`, `dashSize`, `gapSize`).
 */
export function thinLineStyle(material: THREE.Material | null | undefined, geometry: THREE.BufferGeometry, pixelRatio: number): LineStyle {
  const m = (material ?? {}) as { isLineDashedMaterial?: boolean; isLineDashedNodeMaterial?: boolean; scale?: unknown; dashSize?: unknown; gapSize?: unknown; dashOffset?: unknown; vertexColors?: unknown };
  return {
    linewidth: 1 / (pixelRatio > 0 ? pixelRatio : 1),
    worldUnits: false,
    dashed: m.isLineDashedMaterial === true || m.isLineDashedNodeMaterial === true,
    dashScale: number(m.scale, 1),
    dashSize: number(m.dashSize, 3),
    gapSize: number(m.gapSize, 1),
    // (A `LineDashedNodeMaterial` has one; a `LineDashedMaterial` does not.)
    dashOffset: number(m.dashOffset, 0),
    colors: m.vertexColors === true && geometry.getAttribute("color") !== undefined ? "blend" : "none",
  };
}

/**
 * The segments three.js draws of a thin line's geometry, between the entries of its index (else its vertices) as
 * the object's kind joins them: each to the next (a `THREE.Line`), two by two (a `LineSegments`), or each to the
 * next and the last to the first (a `LineLoop`). `capacity`: all the geometry has, each a particle of the object's
 * system; `drawn` of them from `first` are drawn (its `drawRange`). `ends(k)`: the two vertices the k-th is between.
 * `version`: what changes when which vertices a segment is between does, other than by the index.
 */
export function thinLineSegments(line: THREE.Line): { capacity: number; first: number; drawn: number; ends: (k: number) => readonly [number, number]; version: string } {
  const geometry = line.geometry;
  const index = geometry.getIndex();
  const position = geometry.getAttribute("position") as Attribute | undefined;
  const entries = index ? index.count : (position?.count ?? 0);
  const range = geometry.drawRange;
  const start = Math.min(entries, Math.max(0, Math.floor(range.start) || 0));
  const count = Number.isFinite(range.count) ? Math.min(entries - start, Math.max(0, Math.floor(range.count))) : entries - start;
  const vertex = index ? (entry: number) => index.getX(entry) : (entry: number) => entry;
  if ((line as THREE.LineSegments).isLineSegments === true) {
    // Two by two from where the range starts: one that starts at an odd entry pairs them the other way (as many
    // particles either way: the last of them may then have no second end, and is not drawn).
    const odd = start & 1;
    return { capacity: entries >> 1, first: (start - odd) >> 1, drawn: count >> 1, ends: (k) => [vertex(odd + 2 * k), vertex(odd + 2 * k + 1)], version: `segments:${odd}` };
  }
  if ((line as THREE.LineLoop).isLineLoop === true) {
    // Each entry of the range to the next and its last to its first: which segments there are is the range's.
    return { capacity: entries, first: 0, drawn: count > 1 ? count : 0, ends: (k) => [vertex(start + k), vertex(start + ((k + 1) % Math.max(count, 1)))], version: `loop:${start}:${count}` };
  }
  return { capacity: Math.max(0, entries - 1), first: start, drawn: Math.max(0, count - 1), ends: (k) => [vertex(k), vertex(k + 1)], version: "strip" };
}

/** What a thin line's segments are made of, as a string that changes when they do: its attributes' versions, and which vertices each is between. */
export function thinLineVersion(line: THREE.Line): string {
  const geometry = line.geometry;
  const of = (name: string) => version(geometry.getAttribute(name) as Attribute | undefined);
  const index = geometry.getIndex();
  return `${of("position")},${index ? index.version : -1},${of("lineDistance")},${of("color")}:${thinLineSegments(line).version}`;
}

/** The engine's particle function that places the segments of a line the view places: one whose width is in pixels, and a dashed one of the world's units. */
export const LINES_FUNCTION = "three_lines";

/**
 * The body of the function (`o`: its `POut`). p[0]: the width in logical pixels, whether the line is dashed, how many
 * segments are drawn, the camera's near plane; p[1]: half the screen in logical pixels, whether the width is in
 * the world's units instead, and the first segment drawn; p[2]: the camera's projection across and up, and 1 where
 * it is a perspective (`pointLens`). A particle's rows: its start and its end, in the object's space.
 *
 * The quad holds the segment's outline on the screen: half the width to either side of it, and past each end (the
 * round caps; a dashed line has none). Half the width is a number of pixels, so under a perspective it is more of
 * the world at the further end: the quad is as wide as the wider end needs, and where its ends are of different
 * depths the function tells the surface how much narrower each end is (`o.custom.xy`), with the segment's length on
 * the screen in half widths (`z`). An end behind the camera's near plane is brought to it, as three.js does, and
 * the surface is told what of the segment is left (`w`: up to there from the start, or, negative, from the end).
 *
 * A width in the world's units (a dashed line's): a band of that width from end to end, across the segment and
 * across the way from the camera to its middle, so it faces the view; as wide at both ends, and nothing past them.
 */
const LINES_CODE = `    let q_right = cross(i.fwd, i.up);
    var q_s = (i.matrix * vec4<f32>(pdata(i, 0u).xyz, 1.0)).xyz;
    var q_e = (i.matrix * vec4<f32>(pdata(i, 1u).xyz, 1.0)).xyz;
    let q_persp = p[2].z > 0.5;
    var q_ds = dot(q_s - i.cam, i.fwd);
    var q_de = dot(q_e - i.cam, i.fwd);
    var q_shown = f32(i.index) >= p[1].w && f32(i.index) < p[1].w + p[0].z && p[0].x > 0.0;
    var q_kept = 0.0;
    if (q_persp) {
        let q_near = p[0].w;
        if (q_ds < q_near && q_de < q_near) {
            q_shown = false;
        } else if (q_de < q_near) {
            q_kept = (q_ds - q_near) / (q_ds - q_de);
            q_e = mix(q_s, q_e, q_kept);
            q_de = q_near;
        } else if (q_ds < q_near) {
            q_kept = (q_de - q_near) / (q_de - q_ds);
            q_s = mix(q_e, q_s, q_kept);
            q_ds = q_near;
            q_kept = -q_kept;
        }
    }
    if (p[1].z > 0.5) {
        let q_side = cross(q_e - q_s, 0.5 * (q_s + q_e) - i.cam);
        let q_wide = length(q_side);
        o.center = 0.5 * (q_s + q_e);
        o.u = 0.5 * (q_e - q_s);
        o.v = q_side * (0.5 * p[0].x / max(q_wide, 1e-20));
        o.visible = q_shown && q_wide > 0.0;
        o.custom = vec4<f32>(1.0, 1.0, 0.0, q_kept);
    } else {
    // Where each end is on the screen, in logical pixels from its middle; what a pixel spans in the world is the
    // depth over \`q_scale\` (under an orthographic camera, one over it).
    let q_w = vec2<f32>(select(1.0, q_ds, q_persp), select(1.0, q_de, q_persp));
    let q_scale = p[1].xy * p[2].xy;
    let q_ps = vec2<f32>(dot(q_s - i.cam, q_right), dot(q_s - i.cam, i.up)) * q_scale / q_w.x;
    let q_pe = vec2<f32>(dot(q_e - i.cam, q_right), dot(q_e - i.cam, i.up)) * q_scale / q_w.y;
    let q_len = length(q_pe - q_ps);
    var q_dir = vec2<f32>(1.0, 0.0);
    if (q_len > 1e-6) { q_dir = (q_pe - q_ps) / q_len; }
    let q_half = 0.5 * p[0].x;
    // (Half the width across the segment and along it, in the view's plane, a unit of depth away.)
    let q_across = (q_right * (q_dir.y / q_scale.x) - i.up * (q_dir.x / q_scale.y)) * q_half;
    let q_along = (q_right * (q_dir.x / q_scale.x) + i.up * (q_dir.y / q_scale.y)) * q_half;
    let q_cap = select(1.0, 0.0, p[0].y > 0.5);
    let q_a = q_s - q_along * (q_w.x * q_cap);
    let q_b = q_e + q_along * (q_w.y * q_cap);
    let q_wide = max(q_w.x, q_w.y);
    o.center = 0.5 * (q_a + q_b);
    o.u = 0.5 * (q_b - q_a);
    o.v = q_across * q_wide;
    o.visible = q_shown;
    o.custom = vec4<f32>(q_w.x / q_wide, q_w.y / q_wide, q_len / max(q_half, 1e-9), q_kept);
    }
`;

const screen = new THREE.Vector2();
const lens = new THREE.Vector3();

/** Whether a geometry has a distance along the line for each segment's two ends (`computeLineDistances`). */
function hasDistances(geometry: THREE.BufferGeometry): boolean {
  return geometry.getAttribute("instanceDistanceStart") !== undefined && geometry.getAttribute("instanceDistanceEnd") !== undefined;
}

/**
 * What a kind of line gives the function it is placed by: its style as its material has it now, which of its
 * segments are drawn, and its segments as the particles' rows (`rows`: where a segment's start and its end are,
 * each with its distance along the line, then their colours where `colors`), with what those are made of.
 */
interface LineSource {
  style(frame: NodeMaterialFrame): LineStyle;
  drawn(object: THREE.Object3D): { first: number; drawn: number };
  rows(object: THREE.Object3D, count: number, colors: boolean, element?: (k:number)=>number): Float32Array;
  version(object: THREE.Object3D): string;
}

/** A fat line: the segments of its `LineSegmentsGeometry`, the first `instanceCount` of them drawn. */
const FAT: LineSource = {
  style: (frame) => fatLineStyle(frame.material, (frame.object as THREE.Mesh).geometry),
  drawn: (object) => ({ first: 0, drawn: fatLineSegments((object as THREE.Mesh).geometry).drawn }),
  rows(object, count, colors) {
    const g = (object as THREE.Mesh).geometry;
    const rows = colors ? 4 : 2;
    const out = new Float32Array(count * rows * 4);
    const start = g.getAttribute("instanceStart") as Attribute | undefined;
    const end = g.getAttribute("instanceEnd") as Attribute | undefined;
    if (!start || !end) return out;
    const distances = hasDistances(g);
    const ds = distances ? (g.getAttribute("instanceDistanceStart") as Attribute) : undefined;
    const de = distances ? (g.getAttribute("instanceDistanceEnd") as Attribute) : undefined;
    const cs = colors ? (g.getAttribute("instanceColorStart") as Attribute | undefined) : undefined;
    const ce = colors ? (g.getAttribute("instanceColorEnd") as Attribute | undefined) : undefined;
    const n = Math.min(count, start.count, end.count);
    for (let k = 0; k < n; k++) {
      const at = k * rows * 4;
      out[at] = start.getX(k);
      out[at + 1] = start.getY(k);
      out[at + 2] = start.getZ(k);
      out[at + 3] = ds && k < ds.count ? ds.getX(k) : 0;
      out[at + 4] = end.getX(k);
      out[at + 5] = end.getY(k);
      out[at + 6] = end.getZ(k);
      out[at + 7] = de && k < de.count ? de.getX(k) : 0;
      if (rows === 2) continue;
      const has = cs !== undefined && ce !== undefined && k < cs.count && k < ce.count;
      out[at + 8] = has ? cs.getX(k) : 1;
      out[at + 9] = has ? cs.getY(k) : 1;
      out[at + 10] = has ? cs.getZ(k) : 1;
      out[at + 12] = has ? ce.getX(k) : 1;
      out[at + 13] = has ? ce.getY(k) : 1;
      out[at + 14] = has ? ce.getZ(k) : 1;
    }
    return out;
  },
  version: (object) => fatLineVersion((object as THREE.Mesh).geometry),
};

/**
 * A thin line: the segments between its geometry's vertices (`thinLineSegments`), each end with the vertex's
 * `lineDistance` (0 where the geometry has none: three.js draws such a dashed line whole) and its `color`.
 */
const THIN: LineSource = {
  style: (frame) => thinLineStyle(frame.material, (frame.object as THREE.Line).geometry, (frame.renderer as { getPixelRatio(): number }).getPixelRatio()),
  drawn: (object) => thinLineSegments(object as THREE.Line),
  rows(object, count, colors, element) {
    const line = object as THREE.Line;
    const g = line.geometry;
    const rows = colors ? 4 : 2;
    const out = new Float32Array(count * rows * 4);
    const position = g.getAttribute("position") as Attribute | undefined;
    if (!position) return out;
    const distance = g.getAttribute("lineDistance") as Attribute | undefined;
    const color = colors ? (g.getAttribute("color") as Attribute | undefined) : undefined;
    const segments = thinLineSegments(line);
    const n = Math.min(count, segments.capacity);
    for (let k = 0; k < n; k++) {
      const [a, b] = segments.ends(element ? element(k) : k);
      // (An entry of the index that is no vertex, or a segment past a loop's range: nothing to place.)
      if (!(a >= 0 && a < position.count && b >= 0 && b < position.count)) continue;
      const at = k * rows * 4;
      out[at] = position.getX(a);
      out[at + 1] = position.getY(a);
      out[at + 2] = position.getZ(a);
      out[at + 3] = distance && a < distance.count ? distance.getX(a) : 0;
      out[at + 4] = position.getX(b);
      out[at + 5] = position.getY(b);
      out[at + 6] = position.getZ(b);
      out[at + 7] = distance && b < distance.count ? distance.getX(b) : 0;
      if (rows === 2) continue;
      for (const [end, v] of [[8, a], [12, b]] as const) {
        const has = color !== undefined && v < color.count;
        out[at + end] = has ? color.getX(v) : 1;
        out[at + end + 1] = has ? color.getY(v) : 1;
        out[at + end + 2] = has ? color.getZ(v) : 1;
      }
    }
    return out;
  },
  version: (object) => thinLineVersion(object as THREE.Line),
};

/**
 * The particle function of a line the view places: two rows of data a segment, its start and its end in the
 * object's space, each with its distance along the line (0 where the geometry has none); with `colors` two more,
 * the colour of each (linear).
 */
function linesFunction(colors: boolean, source: LineSource): CompiledParticleFunction {
  const rows = colors ? 4 : 2;
  return {
    name: LINES_FUNCTION,
    code: LINES_CODE,
    helpers: "",
    params(frame: NodeMaterialFrame): number[] {
      const out = new Array<number>(32).fill(0);
      const style = source.style(frame);
      const drawn = source.drawn(frame.object as THREE.Object3D);
      out[0] = style.linewidth;
      out[1] = style.dashed ? 1 : 0;
      out[2] = drawn.drawn;
      out[3] = number((frame.camera as THREE.PerspectiveCamera | null)?.near, 0);
      (frame.renderer as { getSize(v: THREE.Vector2): THREE.Vector2 }).getSize(screen);
      out[4] = screen.x * 0.5;
      out[5] = screen.y * 0.5;
      out[6] = style.worldUnits ? 1 : 0;
      out[7] = drawn.first;
      if (frame.camera) pointLens(frame.camera, lens);
      else lens.set(1, 1, 1);
      out[8] = lens.x;
      out[9] = lens.y;
      out[10] = lens.z;
      return out;
    },
    rows,
    data: (object, count, element) => source.rows(object, count, colors, element),
    dataVersion: (object) => source.version(object),
    own: true,
  };
}

/** The lines function of a fat line, for segments without a colour at each end, and with. */
export const LINES: readonly [CompiledParticleFunction, CompiledParticleFunction] = [linesFunction(false, FAT), linesFunction(true, FAT)];
/** The same of a thin line. */
export const THIN_LINES: readonly [CompiledParticleFunction, CompiledParticleFunction] = [linesFunction(false, THIN), linesFunction(true, THIN)];

/**
 * A material function of this layer's own, attached to a material that has none (`PathTracedRenderer.syncMaterial`).
 * `cutout`: its opacity is where the surface is and is not: a material that does not blend is alpha-tested against
 * it.
 */
export interface BuiltinMaterialShader extends AttachedMaterialShader {
  cutout?: boolean;
  /** The material is drawn as a line's: unlit, and by its properties alone (a node material's nodes are not compiled). */
  line?: boolean;
  /** Which of its forms this is, where a material may be drawn with more than one at once (on two objects). */
  variant?: string;
}

/**
 * What cuts a line's quad to its segment (`LINES_CODE`) and shows its colours and its dashes. The material's
 * parameters: m.mp[0] whether it is dashed, how its ends' colours show (0 not, 1 from one to the other, 2 each over
 * its half), the dash's size and the gap's; m.mp[1] the dashes' scale and offset, and whether the material blends
 * (one that does not is drawn whole whatever its opacity, as three.js draws it).
 *
 * At a hit, `i.uv` is where on the quad: along it from its start's edge, and across. Under a perspective what is
 * straight in the world is not on the screen, so where the hit is along the line there, in half widths from the
 * start (`q_x`), comes of the two ends' depths as a rasteriser's interpolation does; and from it where it is
 * between the segment's ends in the world (`q_g`), which is what the colours and the distance along the line go by.
 */
/** Shared by path and hybrid line hits. q_g is the fraction along the original segment. */
export function lineCoordinates(custom: string, solid: string) {
  return `    let q_h = max(mix(${custom}.x, ${custom}.y, i.uv.x), 1e-6);
    let q_y = (1.0 - 2.0 * i.uv.y) / q_h;
    var q_in = abs(q_y) <= 1.0;
    var q_g = i.uv.x;
    if (${solid}) {
        let q_l = ${custom}.z;
        let q_x = i.uv.x * ${custom}.y * (q_l + 2.0) / q_h - 1.0;
        // (Past an end by this many half widths: within the half disc there.)
        let q_past = max(-q_x, q_x - q_l);
        if (q_past > 0.0 && q_past * q_past + q_y * q_y > 1.0) { q_in = false; }
        q_g = clamp(q_x * ${custom}.x / max(${custom}.y * q_l - q_x * (${custom}.y - ${custom}.x), 1e-9), 0.0, 1.0);
    }
    // (What the near plane left of the segment.)
    if (${custom}.w > 0.0) { q_g = q_g * ${custom}.w; } else if (${custom}.w < 0.0) { q_g = 1.0 + ${custom}.w * (1.0 - q_g); }`;
}

const LINE_SHAPE_CODE = `${lineCoordinates("i.custom","m.mp[0].x < 0.5")}
    if (q_in && m.mp[0].x > 0.5) {
        let q_d = mix(particle_row(i, 0u).w, particle_row(i, 1u).w, q_g) * m.mp[1].x + m.mp[1].y;
        let q_period = m.mp[0].z + m.mp[0].w;
        if (q_d - q_period * floor(q_d / q_period) > m.mp[0].z) { q_in = false; }
    }
    if (m.mp[0].y > 0.5) {
        let q_c0 = particle_row(i, 2u).rgb;
        let q_c1 = particle_row(i, 3u).rgb;
        var q_c = mix(q_c0, q_c1, q_g);
        if (m.mp[0].y > 1.5) { q_c = select(q_c1, q_c0, q_g < 0.5); }
        o.emissive = base.emissive * q_c;
        o.base = base.base * q_c;
    }
    o.opacity = select(0.0, select(1.0, base.opacity, m.mp[1].z > 0.5), q_in);`;

/** The material function of a fat line the view places (`LINES`), with its parameters as the material is now. */
export function lineShape(style: LineStyle, blends: boolean): BuiltinMaterialShader {
  const params = new Array<number>(32).fill(0);
  params[0] = style.dashed ? 1 : 0;
  params[1] = style.colors === "none" ? 0 : style.colors === "blend" ? 1 : 2;
  params[2] = style.dashSize;
  params[3] = style.gapSize;
  params[4] = style.dashScale;
  params[5] = style.dashOffset;
  params[6] = blends ? 1 : 0;
  return { name: "three_line_shape", code: LINE_SHAPE_CODE, helpers: "", params, textures: new Array<THREE.Texture | null>(8).fill(null), cutout: true, line: true, variant: style.colors };
}

/** Sides a tube has around, and the rings of a cap between its end's and its point. */
const SIDES = 12;
const CAP_RINGS = 2;
/**
 * The radius of a tube's corners for a line of half width 1: a tube of `SIDES` flat sides is as wide, seen from all
 * around, as the round one on average (from 0.98 to 1.01 of it).
 */
const CORNER = Math.PI / (SIDES * Math.sin(Math.PI / SIDES));

const a3 = new THREE.Vector3();
const b3 = new THREE.Vector3();
const axis = new THREE.Vector3();
const side = new THREE.Vector3();
const other = new THREE.Vector3();
const scale3 = new THREE.Vector3();
const at3 = new THREE.Vector3();
const turn = new THREE.Quaternion();

/**
 * The scale an object has in the world, as a string: what its tubes are made for (`fatLineTubes`), which changes
 * when they are to be made again.
 */
export function tubeScale(object: THREE.Object3D): string {
  object.matrixWorld.decompose(at3, turn, scale3);
  return `${scale3.x.toPrecision(6)},${scale3.y.toPrecision(6)},${scale3.z.toPrecision(6)}`;
}

/**
 * A fat line in the world's units as geometry: a round tube each segment three.js draws, `linewidth` wide in the
 * world whatever the object's scale (three.js: the width is not the object's), closed at each end by half a ball
 * so the segments of a line meet at its joints. (Not a dashed line's: `LINES`.) Where the material shows the
 * geometry's colours a vertex has its end's: with `halves`, each end's colour over its half of the segment.
 *
 * The vertices are in the object's space: made round in the world as the object is scaled now (`tubeScale`).
 */
export function fatLineTubes(object: THREE.Mesh, style: LineStyle): ExtractedGeometry | null {
  const g = object.geometry;
  const start = g.getAttribute("instanceStart") as Attribute | undefined;
  const end = g.getAttribute("instanceEnd") as Attribute | undefined;
  const { drawn } = fatLineSegments(g);
  if (!start || !end || drawn === 0 || !(style.linewidth > 0)) return null;
  object.matrixWorld.decompose(at3, turn, scale3);
  const sx = scale3.x || 1;
  const sy = scale3.y || 1;
  const sz = scale3.z || 1;
  const colored = style.colors !== "none";
  const cs = colored ? (g.getAttribute("instanceColorStart") as Attribute) : undefined;
  const ce = colored ? (g.getAttribute("instanceColorEnd") as Attribute) : undefined;
  const halves = style.colors === "halves";
  const radius = 0.5 * style.linewidth * CORNER;
  // Rings of `SIDES` vertices along a segment, each (where along it from the start's end, how far past that end in
  // radii, its radius in radii, which end's colour): the ends', a middle one for each half where the colours are
  // halves, and past each end its cap's: a point, and `CAP_RINGS` rings between.
  const rings: [number, number, number, 0 | 1][] = [];
  const cap = Array.from({ length: CAP_RINGS + 1 }, (_, k) => ((k + 1) / (CAP_RINGS + 1)) * 0.5 * Math.PI).map((a) => [Math.sin(a), Math.cos(a)] as const);
  for (const [past, wide] of [...cap].reverse()) rings.push([0, -past, past === 1 ? 0 : wide, 0]);
  rings.push([0, 0, 1, 0]);
  if (halves) rings.push([0.5, 0, 1, 0], [0.5, 0, 1, 1]);
  rings.push([1, 0, 1, 1]);
  for (const [past, wide] of cap) rings.push([1, past, past === 1 ? 0 : wide, 1]);
  const ringVerts = rings.length * SIDES;
  // The bands between rings: two triangles a side, one where a ring is a point; between two rings that are one
  // place in two colours there is nothing to draw.
  const bands: [number, 0 | 1 | 2][] = [];
  for (let r = 0; r + 1 < rings.length; r++) {
    if (rings[r]![0] === rings[r + 1]![0] && rings[r]![1] === rings[r + 1]![1]) continue;
    bands.push([r, rings[r]![2] === 0 ? 1 : rings[r + 1]![2] === 0 ? 2 : 0]);
  }
  const segmentIndices = bands.reduce((n, [, point]) => n + SIDES * (point === 0 ? 6 : 3), 0);
  const positions = new Float32Array(drawn * ringVerts * 3);
  const normals = new Float32Array(drawn * ringVerts * 3);
  const uvs = new Float32Array(drawn * ringVerts * 2);
  const colors = colored ? new Float32Array(drawn * ringVerts * 3) : null;
  const indices = new Uint32Array(drawn * segmentIndices);
  for (let k = 0; k < drawn; k++) {
    // (The segment as the object's scale has it in the world: the tube is round there.)
    a3.set(start.getX(k) * sx, start.getY(k) * sy, start.getZ(k) * sz);
    b3.set(end.getX(k) * sx, end.getY(k) * sy, end.getZ(k) * sz);
    axis.subVectors(b3, a3);
    const length = axis.length();
    if (!(length > 1e-9)) {
      // (A segment without length is its two caps: a ball.)
      axis.set(0, 1, 0);
    } else {
      axis.divideScalar(length);
    }
    side.set(Math.abs(axis.y) < 0.9 ? 0 : 1, Math.abs(axis.y) < 0.9 ? 1 : 0, 0);
    side.crossVectors(axis, side).normalize();
    other.crossVectors(axis, side);
    const base = k * ringVerts;
    for (let r = 0; r < rings.length; r++) {
      const [along, past, wide, which] = rings[r]!;
      for (let j = 0; j < SIDES; j++) {
        const angle = (j / SIDES) * 2 * Math.PI;
        const c = Math.cos(angle);
        const s = Math.sin(angle);
        const nx = side.x * c + other.x * s;
        const ny = side.y * c + other.y * s;
        const nz = side.z * c + other.z * s;
        const v = base + r * SIDES + j;
        const px = a3.x + axis.x * (along * length + past * radius) + nx * wide * radius;
        const py = a3.y + axis.y * (along * length + past * radius) + ny * wide * radius;
        const pz = a3.z + axis.z * (along * length + past * radius) + nz * wide * radius;
        positions[v * 3] = px / sx;
        positions[v * 3 + 1] = py / sy;
        positions[v * 3 + 2] = pz / sz;
        // (Out from the axis, and along it over a cap.)
        const out = past === 0 ? 0 : Math.sign(past) * Math.sqrt(Math.max(0, 1 - wide * wide));
        normals[v * 3] = nx * wide + axis.x * out;
        normals[v * 3 + 1] = ny * wide + axis.y * out;
        normals[v * 3 + 2] = nz * wide + axis.z * out;
        if (colors) {
          const from = which === 0 ? cs! : ce!;
          const has = k < from.count;
          colors[v * 3] = has ? from.getX(k) : 1;
          colors[v * 3 + 1] = has ? from.getY(k) : 1;
          colors[v * 3 + 2] = has ? from.getZ(k) : 1;
        }
      }
    }
    let at = k * segmentIndices;
    for (const [r, point] of bands) {
      for (let j = 0; j < SIDES; j++) {
        const j1 = (j + 1) % SIDES;
        const p = base + r * SIDES;
        const q = p + SIDES;
        if (point !== 2) {
          indices[at++] = p + j;
          indices[at++] = q + j;
          indices[at++] = q + j1;
        }
        if (point !== 1) {
          indices[at++] = p + j;
          indices[at++] = point === 2 ? q + j : q + j1;
          indices[at++] = p + j1;
        }
      }
    }
  }
  return { positions, normals, uvs, indices, groups: null, colors, dynamic: false };
}
