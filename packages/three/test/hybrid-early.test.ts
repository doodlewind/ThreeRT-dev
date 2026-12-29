import { strict as assert } from "node:assert";
import { test } from "node:test";
import * as T from "three/webgpu";
import { EarlyDraws, SpareTime } from "../src/hybrid/view/draws/early.ts";
import { NormalMaterials } from "../src/hybrid/passes/surfaces/prepass.ts";
import { surfaceLayout } from "../src/hybrid/passes/surfaces/gbuffer.ts";
import { drawsAlike } from "../src/hybrid/passes/surfaces/depth-seed.ts";
import { compileDraws, compilesDraws, fillVolumes, type Draw } from "../src/three-compat.ts";

type Item = { object: T.Object3D; geometry: T.BufferGeometry; material: T.Material; z: number; group: { count: number } | null };

function meshAt(x: number, material: T.Material | T.Material[] = new T.MeshStandardMaterial()) {
  const mesh = new T.Mesh(new T.BoxGeometry(), material);
  mesh.position.x = x;
  mesh.updateMatrixWorld();
  return mesh;
}

/** Three's own list of what a camera draws, from the pipeline that the renderer has at the moment. */
function list(renderer: T.WebGPURenderer, scene: T.Scene, camera: T.Camera) {
  const items: Item[] = [], pipeline = renderer.drawingPipeline as T.StandardDrawingPipeline;
  const into = { pushLight() {}, push: (object: Item["object"], geometry: Item["geometry"], material: Item["material"], _order: number, z: number, group: Item["group"]) =>
    { items.push({ object, geometry, material, z, group }); } };
  pipeline.begin(camera, {} as never);
  pipeline.project(scene, camera, 0, into as never, {} as never);
  return items.sort((a, b) => a.z - b.z);
}

function stage(t: { mock: { method(o: object, name: string, f: () => number): unknown } }) {
  const scene = new T.Scene(), camera = new T.PerspectiveCamera(), time = new SpareTime(), early = new EarlyDraws(time);
  const own = new T.StandardDrawingPipeline(), state = { key: 1, clock: 0, cost: 0 };
  const renderer = { sortObjects: true, backend: {}, contextNode: { id: 1, version: 1 }, getMRT: () => null,
    _nodes: { getCacheKey: () => state.key }, drawingPipeline: own } as unknown as T.WebGPURenderer;
  for (const pipeline of [own, early]) pipeline.renderer = renderer as never;
  t.mock.method(performance, "now", () => state.clock);
  camera.position.z = 5;
  camera.updateMatrixWorld();
  const frame = () => {
    const shown: T.Object3D[] = [], ahead: T.Object3D[] = [];
    time.begin();
    early.render(renderer, scene, camera, ((object, _s, c, _g, _m, group) => {
      const outside = group?.count === 0;
      assert.equal(early.drawing, outside);
      (outside ? ahead : shown).push(object);
      if (outside) state.clock += state.cost;
      object.onBeforeRender(renderer as never, scene, c, null!, null!, null!);
    }) as Draw, draw => {
      for (const { object, geometry, material, group } of list(renderer, scene, camera))
        draw(object, scene, camera, geometry, material, group as never, null!, null!);
    });
    assert.equal(renderer.drawingPipeline, own);
    return { shown, ahead };
  };
  return { scene, camera, time, state, frame, early, renderer, own };
}

test("the first frame of a scene takes along everything, wherever it is", t => {
  const { scene, camera, frame, state, time } = stage(t);
  const near = meshAt(0), far = meshAt(500), hidden = meshAt(500), wide = meshAt(500), layer = meshAt(500);
  let calls = 0;
  near.onBeforeRender = far.onBeforeRender = () => { calls++; };
  hidden.visible = false;
  wide.frustumCulled = false;
  layer.layers.set(3);
  scene.add(far, near, hidden, wide, layer);
  state.cost = 50;
  assert.deepEqual(frame(), { shown: [near, wide], ahead: [far] });
  assert.equal(calls, 1, "the game hears of what is in the picture");
  assert.equal(time.objects, 1);
  assert.equal(time.spent, 50);
  assert.deepEqual(frame(), { shown: [near, wide], ahead: [] });
  // Turning to it is an ordinary draw, and what leaves the picture is known.
  camera.position.x = 500;
  camera.updateMatrixWorld();
  camera.matrixWorldInverse.copy(camera.matrixWorld).invert();
  assert.deepEqual(frame(), { shown: [far, wide], ahead: [] });
});

test("what comes later waits for time, and a slow one is paid off first", t => {
  const { scene, frame, state } = stage(t);
  frame();
  const late = [500, 510, 520].map(x => meshAt(x));
  scene.add(...late);
  state.cost = 5;
  const order = Array.from({ length: 7 }, () => frame().ahead);
  assert.deepEqual(order.flat(), late);
  assert.deepEqual(order.map(a => a.length), [1, 0, 1, 0, 0, 1, 0]);
  for (let i = 0; i < 5; i++) frame();
  state.cost = 0.5;
  scene.add(...[1, 2, 3, 4, 5, 6].map(i => meshAt(500 + i)));
  assert.deepEqual([frame(), frame(), frame()].map(f => f.ahead.length), [4, 2, 0]);
});

test("a change of what the shader is made from has the object go through again", t => {
  const { scene, frame, state } = stage(t);
  const far: T.Mesh = meshAt(500), several = meshAt(600, [new T.MeshStandardMaterial(), new T.MeshBasicMaterial()]);
  several.geometry.clearGroups();
  several.geometry.addGroup(0, 6, 0);
  several.geometry.addGroup(6, 6, 1);
  scene.add(meshAt(0), far, several);
  assert.deepEqual(frame().ahead, [far, several, several], "all of its materials");
  assert.deepEqual(frame().ahead, []);
  (far.material as T.Material).needsUpdate = true;
  assert.deepEqual(frame().ahead, [far]);
  far.geometry = new T.SphereGeometry();
  assert.deepEqual(frame().ahead, [far]);
  (several.material as T.Material[])[1].needsUpdate = true;
  assert.deepEqual(frame().ahead, [several, several]);
  assert.deepEqual(frame().ahead, []);
  // Another lamp or another sky. The first draw of a frame tells.
  state.key++;
  state.cost = 0.1;
  frame();
  assert.deepEqual(frame().ahead, [far, several, several]);
  assert.deepEqual(frame().ahead, []);
});

test("an occlusion query and the camera of a nested render only see what is in the picture", t => {
  const { scene, frame, early, renderer, own } = stage(t);
  const query = meshAt(500) as T.Mesh & { occlusionTest: boolean };
  query.occlusionTest = true;
  scene.add(query);
  assert.deepEqual(frame().ahead, []);
  const other = new T.PerspectiveCamera(), inner = new T.Scene().add(meshAt(500)) as T.Scene;
  early.render(renderer, scene, new T.PerspectiveCamera(), () => {}, () => {
    assert.deepEqual(list(renderer, inner, other), []);
  });
  assert.equal(renderer.drawingPipeline, own);
});

test("the depth of the G-buffer comes before the objects of the camera's own list", t => {
  const { scene, camera, early, renderer } = stage(t), lead = meshAt(0), box = meshAt(0);
  scene.add(box);
  const drawn = (bundles: unknown[] = []) => {
    const lists: T.Object3D[][] = [];
    const project = (from: T.Scene, eye: T.Camera) => {
      const items: T.Object3D[] = [];
      lists.push(items);
      const into = { bundles: from === scene ? bundles : [], begin() {}, finish() {}, pushLight() {},
        push: (object: T.Object3D) => { items.push(object); }, unshift: (object: T.Object3D) => { items.unshift(object); } };
      const pipeline = renderer.drawingPipeline as T.StandardDrawingPipeline;
      pipeline.begin(eye, {});
      pipeline.beginRenderList(into);
      pipeline.project(from, eye, 0, into, {} as never);
      pipeline.finishRenderList(into);
    };
    early.render(renderer, scene, camera, () => {}, () => {
      project(scene, camera);
      project(new T.Scene().add(meshAt(0)) as T.Scene, camera);
    }, lead);
    return lists;
  };
  const [own, nested] = drawn();
  assert.deepEqual(own, [lead, box]);
  assert.ok(early.led);
  assert.ok(!nested.includes(lead));
  // Three replays those first, whatever is in them.
  assert.deepEqual(drawn([{}])[0], [box]);
  assert.ok(!early.led);
});

test("the depth is only for surfaces that both passes draw alike", () => {
  const alike = (change: (m: T.MeshStandardMaterial, o: T.Mesh) => void) => {
    const m = new T.MeshStandardMaterial(), o = new T.Mesh(new T.BoxGeometry(), m);
    change(m, o);
    return drawsAlike(o, m);
  };
  const offset = (factor: number, units: number) => alike(m => { Object.assign(m, { polygonOffset: true, polygonOffsetFactor: factor, polygonOffsetUnits: units }); });
  assert.ok(alike(() => {}));
  assert.ok(alike(m => { m.depthTest = false; m.depthFunc = T.GreaterDepth; }));
  assert.ok(offset(-2, -8));
  assert.ok(drawsAlike(new T.BatchedMesh(1, 3), new T.MeshStandardMaterial()), "a batch has a callback of its own");
  assert.ok(!offset(1, 0) && !offset(-1, 4));
  assert.ok(!alike(m => { m.colorWrite = false; }));
  assert.ok(!alike(m => { m.stencilWrite = true; }));
  assert.ok(!alike(m => { m.blending = T.AdditiveBlending; }));
  assert.ok(!alike(m => { m.depthFunc = T.EqualDepth; }));
  assert.ok(!alike(m => { m.onBeforeRender = () => {}; }));
  assert.ok(!alike((_, o) => { o.onBeforeRender = () => {}; }));
  assert.ok(!alike((_, o) => { o.onAfterRender = () => {}; }));
});

test("the prepass writes with the same nodes for all materials of a kind", () => {
  const normals = new NormalMaterials(), geometry = new T.PlaneGeometry(), map = new T.Texture();
  const plain = [new T.MeshStandardMaterial({ map }), new T.MeshStandardMaterial({ map })];
  const coated = [new T.MeshPhysicalMaterial({ clearcoat: 1 }), new T.MeshPhysicalMaterial({ clearcoat: 1 })];
  const own = [new T.MeshStandardNodeMaterial(), new T.MeshStandardNodeMaterial()];
  for (const m of own) m.receivedShadowPositionNode = new T.Node<"vec3">("vec3");
  const all = [...plain, ...coated, ...own];
  normals.begin(surfaceLayout({ guide: true, origins: true }), { reflectionSurfaces: new Set<T.Material>(all) });
  const outputs = (source: T.Material) => {
    const { mrtNode, outputNode, fragmentNode } = normals.get(source, geometry, false) as T.NodeMaterial;
    return { mrtNode, data: outputNode ?? fragmentNode };
  };
  const [a, b, coatA, coatB, ownA, ownB] = all.map(outputs);
  assert.ok(a.mrtNode && a.data);
  assert.equal(a.mrtNode, b.mrtNode);
  assert.equal(a.data, b.data);
  assert.equal(coatA.mrtNode, coatB.mrtNode);
  assert.notEqual(coatA.mrtNode, a.mrtNode, "a coat has a gloss of its own");
  assert.notEqual(ownA.mrtNode, ownB.mrtNode, "the shadow origin is part of the material");
  normals.end();
  normals.dispose();

  // Only a pane whose map can make it rough leaves out pixels.
  const panes = new NormalMaterials(true), glass = [0, 1, 2].map(() => new T.MeshStandardMaterial({ transparent: true, roughnessMap: map }));
  panes.begin(surfaceLayout(), { reflectionSurfaces: new Set<T.Material>(glass.slice(1)) });
  const [clear, mapA, mapB] = glass.map(m => panes.get(m, geometry, false) as T.NodeMaterial).map(m => m.outputNode ?? m.fragmentNode);
  assert.ok(clear && mapA);
  assert.notEqual(clear, mapA);
  assert.equal(mapA, mapB);
  panes.end();
  panes.dispose();
});

test("the G-buffer keeps the materials of objects outside the picture, and lets go of those that have left the scene", () => {
  const normals = new NormalMaterials(), geometry = new T.BoxGeometry();
  const materials = Array.from({ length: 100 }, () => new T.MeshStandardMaterial({ alphaTest: 0.5 }));
  let inScene = new Set<T.Material>(materials), looked = 0, frame = 0, kept = 100;
  const next = () => {
    normals.begin(surfaceLayout(), undefined, false, ++frame);
    normals.end(() => (looked++, inScene));
  };
  normals.begin(surfaceLayout(), undefined, false, ++frame);
  for (const m of materials) normals.get(m, geometry, false).addEventListener("dispose", () => { kept--; });
  normals.end();
  for (let i = 0; i < 50; i++) next();
  assert.equal(kept, 100);
  assert.equal(looked, 1);
  inScene = new Set();
  for (let i = 0; i < 60; i++) next();
  assert.equal(kept, 64);
  normals.dispose();
  assert.equal(kept, 0);
});

test("a 3D texture that is not loaded yet is bound as one", () => {
  type Texture = { dimension: string; format: string };
  const data = new Map<T.Texture, { texture?: Texture }>();
  const backend = {
    made: 0,
    get(texture: T.Texture) {
      if (!data.has(texture)) data.set(texture, {});
      return data.get(texture)!;
    },
    createDefaultTexture(texture: T.Texture) {
      this.get(texture).texture = { dimension: "2d", format: texture.format === T.RedFormat ? "r8unorm" : "rgba8unorm" };
    },
    createTexture(texture: T.Texture, { format }: { format: string }) {
      this.made++;
      this.get(texture).texture = { dimension: "3d", format };
    },
  };
  const renderer = { backend } as unknown as T.WebGPURenderer;
  // Every pass of a renderer asks for it.
  fillVolumes(renderer);
  fillVolumes(renderer);
  const bound = (texture: T.Texture) => {
    backend.createDefaultTexture(texture);
    return backend.get(texture).texture!;
  };
  const volume = (format: T.PixelFormat = T.RGBAFormat) => Object.assign(new T.Data3DTexture(), { format });
  assert.equal(bound(new T.Texture()).dimension, "2d");
  assert.equal(bound(new T.DataArrayTexture()).dimension, "2d");
  const red = bound(volume(T.RedFormat));
  assert.deepEqual(red, { dimension: "3d", format: "r8unorm" });
  assert.equal(bound(volume(T.RedFormat)), red);
  assert.deepEqual(bound(volume()), { dimension: "3d", format: "rgba8unorm" });
  assert.equal(backend.made, 2);
});

/** The order in which r188 compiles: all draws at first, then one after the other with a wait between them. */
function compiler() {
  class Host {
    drawingPipeline = new T.StandardDrawingPipeline();
    sortObjects = true;
    backend = {};
    context = "game";
    readonly built: string[] = [];
    private readonly stack: { context: string }[] = [];
    private items: { state: object; name: string }[] = [];
    renderObject(object: T.Object3D) {
      this.items.push({ state: this._getPrecompilationState(), name: object.name });
    }
    _getPrecompilationState() { return { context: this.context }; }
    _beginPreCompile(state: { context: string }) {
      this.stack.push({ context: this.context });
      this.context = state.context;
    }
    _finishPreCompile() { this.context = this.stack.pop()!.context; }
    async compile(scene: T.Scene, camera: T.Camera, note: () => string) {
      this.items = [];
      const { items } = this, first = this._getPrecompilationState();
      this.drawingPipeline.renderer = this as never;
      this._beginPreCompile(first);
      try {
        for (const { object } of list(this as never, scene, camera)) this.renderObject(object);
      } finally { this._finishPreCompile(); }
      for (const { state, name } of items) {
        this._beginPreCompile(state as { context: string });
        this.built.push([name, this.context, note()].join());
        this._finishPreCompile();
        await undefined;
      }
    }
  }
  const host = new Host();
  return { host, renderer: host as unknown as T.WebGPURenderer };
}

test("a compile builds what the pass draws, with the state of the pass and in the picture or not", async () => {
  const { host, renderer } = compiler(), scene = new T.Scene(), camera = new T.PerspectiveCamera();
  assert.ok(compilesDraws(renderer));
  assert.ok(!compilesDraws({} as T.WebGPURenderer));
  for (const [name, x] of [["near", 0], ["far", 500]] as const) scene.add(Object.assign(meshAt(x), { name }));
  let place = "none";
  const { drawingPipeline } = host, note = () => place;
  const pass = (name: string) => compileDraws(renderer, () => host.compile(scene, camera, note), ((...args) => {
    host.context = name;
    try { renderer.renderObject(...args); } finally { host.context = "game"; }
  }) as Draw, () => {
    const before = place;
    place = name;
    return () => { place = before; };
  });
  // Both wait between their objects.
  const jobs = [pass("depth"), pass("color")];
  const untouched = () => {
    assert.equal(host.drawingPipeline, drawingPipeline);
    assert.ok(!Object.hasOwn(host, "renderObject") && !Object.hasOwn(host, "_getPrecompilationState"));
    assert.equal(host.context, "game");
    assert.equal(place, "none");
  };
  untouched();
  await Promise.all(jobs);
  untouched();
  assert.deepEqual(host.built.sort(), ["far,color,color", "far,depth,depth", "near,color,color", "near,depth,depth"]);
  // What the game compiles by itself afterwards has nothing of it.
  host.built.length = 0;
  await host.compile(scene, camera, note);
  assert.equal(host.built.length, 1);
  assert.match(host.built[0], /,game,none$/);
});

test("a compile that fails leaves the renderer as it was", () => {
  const { host, renderer } = compiler(), { drawingPipeline } = host;
  assert.throws(() => compileDraws(renderer, () => { throw new Error("no device"); }, (() => {}) as Draw, () => () => {}), /no device/);
  assert.equal(host.drawingPipeline, drawingPipeline);
  assert.ok(!Object.hasOwn(host, "renderObject") && !Object.hasOwn(host, "_getPrecompilationState"));
});
