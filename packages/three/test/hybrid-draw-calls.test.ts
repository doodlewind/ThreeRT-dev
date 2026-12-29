import { strict as assert } from "node:assert";
import { test } from "node:test";
import * as T from "three/webgpu";
import { choosers, type Chosen } from "../src/hybrid/view/draws/calls.ts";
import { MeshDraws } from "../src/hybrid/view/draws/draws.ts";

/** What r188 itself does with a draw, on a pass that only writes down what it is told. */
function fixture() {
  const buffers = new Map<object, object>(), log: string[] = [];
  const backend = Object.assign(Object.create(T.WebGPUBackend.prototype), { get: (key: object) => ({ buffer: buffers.get(key) }) });
  const renderer = { backend, info: { frame: 0 } } as unknown as T.WebGPURenderer;
  const pass = Object.fromEntries(["setPipeline", "setIndexBuffer", "setVertexBuffer", "draw", "drawIndexed", "drawIndirect", "drawIndexedIndirect"]
    .map(name => [name, (...args: unknown[]) => { log.push([name, ...args.map(a => typeof a === "object" ? (a as { label: string }).label : a)].join(" ")); }]));
  const info = { render: { triangles: 0 }, update(_: object, count: number, copies: number) { this.render.triangles += count / 3 * copies; } };
  const sets = { attributes: [], bindingGroups: [], pipeline: null, index: null };
  const camera = new T.PerspectiveCamera(), geometry = new T.BoxGeometry(), mesh = new T.Mesh(geometry);
  const position = geometry.getAttribute("position"), index = geometry.getIndex();
  buffers.set(position, { label: "positions" });
  buffers.set(index!, { label: "index" });
  /** One mesh, as a camera draws it. Says what the pass was told. */
  const draw = (eye: T.Camera = camera, indexed = true) => {
    log.length = 0;
    const ro = { object: mesh, material: mesh.material, geometry, camera: eye, group: null, context: { stencil: false }, getIndex: () => indexed ? index : null, getIndirect: () => null };
    backend._draw(ro, info, {}, "pipeline", [], [position], { vertexCount: 36, firstVertex: 0, instanceCount: 1 }, pass, sets);
    return log.slice();
  };
  return { renderer, backend, camera, draw, info };
}
const calls = { label: "calls" } as GPUBuffer, list = { label: "list" } as GPUBuffer, packed = { label: "packed" } as GPUBuffer;
const whole = ["setIndexBuffer index uint16", "setVertexBuffer 0 positions", "drawIndexed 36 1 0 0 0"];

test("a camera draws what is chosen for it, and every other draw stays as it is", () => {
  const { renderer, camera, draw, info } = fixture(), all = choosers(renderer)!;
  let chosen: Chosen | undefined;
  all.set(camera, () => chosen);
  assert.deepEqual(draw(), ["setPipeline pipeline", ...whole]);
  assert.deepEqual(draw(), ["drawIndexed 36 1 0 0 0"], "all is still set");
  assert.equal(info.render.triangles, 24);

  chosen = { calls, offset: 40, index: list, triangles: 5 };
  assert.deepEqual(draw(), ["setIndexBuffer list uint32", "drawIndexedIndirect calls 40"]);
  assert.equal(info.render.triangles, 29);
  assert.deepEqual(draw(camera, false), ["setIndexBuffer list uint32", "drawIndexedIndirect calls 40"], "without an index of its own");
  // The shadow of the same mesh.
  assert.deepEqual(draw(new T.PerspectiveCamera()), [whole[0], whole[2]], "the index is set again, and nothing else");

  chosen = { calls, offset: 20, values: [{ slot: 0, buffer: packed, offset: 64, size: 128 }] };
  assert.deepEqual(draw(), ["setVertexBuffer 0 packed 64 128", "drawIndexedIndirect calls 20"]);
  chosen = undefined;
  assert.deepEqual(draw(), whole.slice(1), "the values are set again, and nothing else");
  chosen = { calls, offset: 20 };
  assert.deepEqual(draw(camera, false), ["drawIndirect calls 20"]);
});

test("all views of a renderer share one place in its draw calls", () => {
  const { renderer, backend, camera } = fixture(), own = backend._draw;
  const view = () => new MeshDraws(renderer, {} as GPUDevice, { rays: {} as never, retained: false, diagnostic: () => false, guide: () => undefined, select: () => undefined });
  const [one, two] = [view(), view()], hooked = backend._draw, all = choosers(renderer)!;
  assert.notEqual(hooked, own);
  one.dispose();
  view().dispose();
  assert.equal(backend._draw, hooked);

  const scene = new T.Scene(), other = view();
  assert.equal(all.size, 0, "nobody draws");
  two.begin(scene, camera);
  other.begin(scene, new T.PerspectiveCamera());
  assert.equal(all.size, 2);
  other.end();
  other.end();
  assert.ok(all.has(camera));
  two.end();
  assert.equal(all.size, 0);
});

test("a renderer without such a place has no list of triangles", () => {
  const renderer = { backend: {} } as T.WebGPURenderer;
  assert.equal(choosers(renderer), undefined);
  const view = new MeshDraws(renderer, {} as GPUDevice, { rays: {} as never, visibleTriangles: "covered", retained: false, diagnostic: () => false, guide: () => undefined, select: () => undefined });
  assert.equal(view.list, undefined);
  assert.equal(view.recordCopies({} as never, new T.PerspectiveCamera()), 0);
});
