import { strict as assert } from "node:assert";
import { test } from "node:test";
import * as T from "three/webgpu";
import { checkHybridOptions, emptyStats, rayTracingOptions } from "../src/hybrid/settings/options.ts";
import { executePrepass, RetainedPrepass, rigidReceiver } from "../src/hybrid/view/draws/retained-prepass.ts";

test("retained prepass is optional and only admits rigid opaque geometry", () => {
  assert.equal(rayTracingOptions({ retainedPrepass: false }).retainedPrepass, false);
  assert.throws(() => checkHybridOptions({ retainedPrepass: 1 as unknown as boolean }), /retainedPrepass/);
  const g = new T.BoxGeometry(), m = new T.MeshStandardMaterial();
  const mesh = new T.Mesh(g, m);
  assert.ok(rigidReceiver(mesh, g, m));
  assert.ok(rigidReceiver(new T.InstancedMesh(g, m, 2), g, m));
  assert.ok(!rigidReceiver(new T.SkinnedMesh(g, m), g, m));
  assert.ok(!rigidReceiver(new T.Mesh(g, [m, m]), g, m));
  assert.ok(!rigidReceiver(mesh, g, new T.MeshStandardNodeMaterial()));
  assert.ok(!rigidReceiver(mesh, g, new T.MeshPhysicalMaterial({ transmission: .8 })));
  m.alphaTest = .4;
  assert.ok(!rigidReceiver(mesh, g, m));
  m.alphaTest = 0;
  m.transparent = true;
  assert.ok(!rigidReceiver(mesh, g, m));
  m.transparent = false;
  mesh.onBeforeRender = () => {};
  assert.ok(!rigidReceiver(mesh, g, m));
});

test("a native bundle invalidates Three's current bindings before an ordinary draw", () => {
  const bundle = {} as GPURenderBundle;
  const sets = { pipeline: {}, attributes: { 0: {} }, bindingGroups: [{}], index: {} };
  const state = {
    currentPass: { executeBundles(items: GPURenderBundle[]) { assert.deepEqual(items, [bundle]); } } as GPURenderPassEncoder,
    currentSets: sets,
  };
  executePrepass(state, bundle);
  assert.deepEqual(state.currentSets, { attributes: {}, bindingGroups: [], pipeline: null, index: null });
});

function mockPass(list: () => void) {
  const noop = () => {};
  const proto = { _renderObjects: list };
  const host = Object.assign(Object.create(proto), {
    _currentRenderContext: {}, _currentRenderObjectFunction: noop,
    _bindings: { updateForRender: noop, updateSharedForRender: noop },
    _nodes: { needsRefresh: noop, updateBefore: noop, updateForRender: noop, updateAfter: noop },
    _geometries: { updateForRender: noop }, _objects: { get: noop }, _pipelines: { isReady: noop },
    backend: { draw: noop, get: () => ({ currentPass: { executeBundles: noop }, currentSets: {} }),
      pipelineUtils: { createBundleEncoder: noop } },
    info: { update: noop },
  });
  return { host, proto, pass: new RetainedPrepass(host), noop };
}

test("a failed private draw restores the renderer's inherited list method and drops transient state", () => {
  const { host, proto, pass, noop } = mockPass(() => { throw Error("injected draw error"); });
  assert.throws(() => pass.render(noop, emptyStats(), () => {
    assert.notEqual(host._renderObjects, proto._renderObjects);
    host._renderObjects();
  }), /injected draw error/);
  assert.equal(pass.active, false);
  assert.equal(Object.hasOwn(host, "_renderObjects"), false);
  assert.equal(host._renderObjects, proto._renderObjects);

  Object.preventExtensions(host);
  pass.render(noop, emptyStats(), () => assert.equal(host._renderObjects, proto._renderObjects));
});

test("retained prepass suspends nested lists and skips occlusion queries and application bundles", () => {
  const states: boolean[] = [];
  const { host, pass, noop } = mockPass(() => {
    states.push(pass.active);
    if (states.length === 1) {
      host._renderObjects();
      states.push(pass.active);
    }
  });
  Object.defineProperty(host, "_renderObjects", { configurable: true, value: host._renderObjects });
  const before = Object.getOwnPropertyDescriptor(host, "_renderObjects");
  pass.render(noop, emptyStats(), () => {
    host._renderObjects();
    host._currentRenderContext.occlusionQueryCount = 1;
    host._renderObjects();
    host._currentRenderContext.occlusionQueryCount = 0;
    host._currentRenderBundle = {};
    host._renderObjects();
  });
  assert.deepEqual(states, [true, false, true, false, false]);
  assert.deepEqual(Object.getOwnPropertyDescriptor(host, "_renderObjects"), before);
  assert.equal(pass.active, false);
});
