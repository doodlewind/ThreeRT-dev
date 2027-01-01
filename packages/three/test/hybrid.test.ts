import assert from "node:assert/strict";
import test from "node:test";
import * as THREE from "three/webgpu";
import { createHybridPass, enableHybridRayTracing, rayTracingOptions, renderRasterView } from "@threert/three/hybrid";
import { RayGeometry } from "../src/hybrid/tables/rays/geometry.ts";
import { contentOf } from "../src/hybrid/scene/geometry-content.ts";
import { CHANGED, InstanceTracker } from "../src/hybrid/scene/instances.ts";
import { HitNormals } from "../src/hybrid/tables/normals.ts";
import { HitAttributes } from "../src/hybrid/scene/attributes.ts";
import { reflectionWGSL } from "../src/hybrid/passes/reflections/reflections.ts";
import { historyAttachment } from "../src/hybrid/passes/upscale/reconstruction.ts";
import { rayBudget, samplingWGSL, tally } from "../src/hybrid/shared/sampling.ts";
import { MotionTable } from "../src/hybrid/tables/motion.ts";
import { HitCorners } from "../src/hybrid/tables/textures/surface.ts";
import { Rows } from "../src/hybrid/graph/rows.ts";
import { isMarked, placeOf } from "../src/hybrid/tables/materials/hit-rows.ts";

test("HDR history takes only the resolved linear beauty, regardless of depth or attachment order", () => {
  const target = new THREE.RenderTarget(16, 12, { type: THREE.HalfFloatType, count: 2, samples: 4,
    depthTexture: new THREE.DepthTexture(16,12) });
  const [normal, beauty] = target.textures;
  normal.name = "normal";
  assert.equal(historyAttachment(target,true), undefined);
  beauty.name = "output";
  assert.equal(historyAttachment(target,true), beauty);
  normal.name = "output";
  assert.equal(historyAttachment(target,true), undefined);
  normal.name = "normal";
  target.resolveColorBuffer = false;
  assert.equal(historyAttachment(target,true), undefined);
  target.samples = 0;
  assert.equal(historyAttachment(target,true), beauty);
  beauty.colorSpace = THREE.SRGBColorSpace;
  assert.equal(historyAttachment(target,true), undefined);
  beauty.colorSpace = THREE.LinearSRGBColorSpace;
  beauty.type = THREE.UnsignedByteType;
  assert.equal(historyAttachment(target,true), undefined);
  target.dispose();
});

/** What a frame does with a mesh that it draws. */
function begin(tracker: InstanceTracker, mesh: THREE.Mesh, frame: number, pos: GPUBuffer, idx: GPUBuffer, mask = 7, history?: object) {
  const record = tracker.of(mesh);
  record.look(frame);
  return tracker.begin(record, frame, contentOf(mesh.geometry).look(), pos, idx, mask, history);
}

test("instanced snapshots catch direct writes, consumed ranges and per-instance tints", () => {
  const mesh = new THREE.InstancedMesh(new THREE.BoxGeometry(), new THREE.MeshStandardMaterial(), 4);
  const tracker = new InstanceTracker();
  const pos = {} as GPUBuffer, idx = {} as GPUBuffer;
  // View into a larger backing store, as in a shared asset arena.
  const attr = mesh.instanceMatrix;
  const pool = new Float32Array(attr.array.length + 17);
  pool.set(attr.array, 9);
  attr.array = pool.subarray(9, 9 + attr.array.length);
  mesh.setColorAt(3, new THREE.Color(0xff0000));
  let frame = 0;
  const gather = () => {
    const batch = begin(tracker, mesh, ++frame, pos, idx)!;
    const changed = Array.from(batch.slots).flatMap((v, i) => v === CHANGED ? [i] : []);
    batch.slots.set([4, 3, 2, 1]);
    tracker.commit(frame);
    return changed;
  };
  assert.deepEqual(gather(), [0, 1, 2, 3]);
  attr.needsUpdate = true;
  pool[0] = 10;
  assert.deepEqual(gather(), []);
  mesh.setMatrixAt(3, new THREE.Matrix4().makeTranslation(0, 1, 0));
  attr.addUpdateRange(48, 16);
  attr.needsUpdate = true;
  attr.clearUpdateRanges();
  attr.array[12] = 5; // not covered by the old range
  mesh.instanceColor!.array[4] = 0.25;
  assert.deepEqual(gather(), [0, 1, 3]);
  assert.deepEqual(gather(), []);
  mesh.instanceColor = null;
  assert.deepEqual(gather(), [0, 1, 2, 3]);
  assert.deepEqual(gather(), []);
  assert.equal(mesh.getMatrixAt, THREE.InstancedMesh.prototype.getMatrixAt);
  assert.equal(attr.array.buffer, pool.buffer);
});

test("reuse requires a continuous successful pass and the same world, bindings, mask and history", () => {
  const mesh = new THREE.InstancedMesh(new THREE.BoxGeometry(), new THREE.MeshStandardMaterial(), 3);
  const tracker = new InstanceTracker();
  const idx = {} as GPUBuffer;
  let frame = 0, mask = 1, history = {}, pos = {} as GPUBuffer;
  const gather = (commit = true) => {
    const batch = begin(tracker, mesh, ++frame, pos, idx, mask, history)!;
    const reused = batch.slots[0] !== CHANGED;
    batch.slots.fill(5);
    if (commit) tracker.commit(frame);
    return reused;
  };
  assert.equal(gather(), false);
  assert.equal(gather(false), true);
  assert.equal(gather(), false);
  frame++; // hidden or skipped
  assert.equal(gather(), false);
  for (const edit of [
    () => { mask = 2; }, () => { history = {}; }, () => { pos = {} as GPUBuffer; },
    () => { mesh.matrixWorld.makeTranslation(2, 0, 0); },
    () => { mesh.material.needsUpdate = true; },
    () => { mesh.geometry.getAttribute("position").needsUpdate = true; },
    () => { mesh.geometry.setIndex(mesh.geometry.index!.clone()); },
    () => { mesh.instanceMatrix = new THREE.InstancedBufferAttribute(mesh.instanceMatrix.array.slice(), 16); },
  ]) {
    assert.equal(gather(), true);
    edit();
    assert.equal(gather(), false);
  }
  mesh.geometry.index!.setUsage(THREE.DynamicDrawUsage);
  assert.equal(begin(tracker, mesh, ++frame, pos, idx, mask), undefined);
  mesh.geometry.index!.setUsage(THREE.StaticDrawUsage);
  const pose = mesh.getMatrixAt.bind(mesh);
  mesh.getMatrixAt = (i, matrix) => pose(i, matrix);
  assert.equal(begin(tracker, mesh, ++frame, pos, idx, mask), undefined);
});

test("shrinking an instance pool retains the prefix and never resurrects released slots", () => {
  const mesh = new THREE.InstancedMesh(new THREE.BoxGeometry(), new THREE.MeshStandardMaterial(), 4);
  const tracker = new InstanceTracker();
  const pos = {} as GPUBuffer, idx = {} as GPUBuffer;
  const gather = (frame: number) => {
    const batch = begin(tracker, mesh, frame, pos, idx)!;
    tracker.commit(frame);
    return batch.slots;
  };
  gather(1).set([8, 3, 5, 2]);
  mesh.count = 2;
  mesh.setMatrixAt(0, new THREE.Matrix4().makeTranslation(2, 0, 0));
  const smaller = gather(2);
  assert.deepEqual([...smaller.slice(0, 2)], [CHANGED, 3]);
  smaller[0] = 8;
  mesh.count = 4;
  assert.deepEqual([...gather(3)], [8, 3, CHANGED, CHANGED]);
});

test("motion IDs reject replacement buffers, material edits, missing frames and float32 exhaustion", () => {
  const g = new THREE.BoxGeometry();
  const mesh = new THREE.Mesh(g, new THREE.MeshStandardMaterial());
  const motion = new MotionTable();
  function frame() {
    motion.begin();
    const objects = motion.register(mesh, 1);
    motion.add(mesh, objects, 0, mesh.matrixWorld);
    return objects.instances[0].id;
  }
  const first = frame();
  mesh.matrixWorld.makeTranslation(1, 2, 3);
  assert.equal(frame(), first);
  assert.equal(motion.moving, 1);
  g.setAttribute("position", g.getAttribute("position").clone());
  const replaced = frame();
  assert.notEqual(replaced, first);
  g.setIndex(g.index!.clone());
  const reindexed = frame();
  assert.notEqual(reindexed, replaced);
  mesh.material.needsUpdate = true;
  const edited = frame();
  assert.notEqual(edited, reindexed);
  motion.begin();
  assert.notEqual(frame(), edited);
  Reflect.set(motion, "next", 2 ** 24 - 1);
  assert.equal(frame(), 1);
  assert.equal(motion.renewed, true);
  assert.equal(frame(), 1);
  assert.equal(motion.renewed, false);
  motion.dispose();
});

test("retained motion runs write the same rows as individual visits after stops, edits and resizing", () => {
  const mesh = new THREE.InstancedMesh(new THREE.PlaneGeometry(), new THREE.MeshStandardMaterial(), 96);
  const other = new THREE.Mesh(new THREE.PlaneGeometry(), new THREE.MeshBasicMaterial());
  const trial = (runs: boolean) => {
    const motion = new MotionTable(true);
    const gpu = new Float32Array(97 * 16);
    motion.rows.buffer = {size:gpu.byteLength} as GPUBuffer;
    const device = {queue:{writeBuffer(_b: GPUBuffer, offset: number, data: Float32Array, first: number, count: number) {
      gpu.set(data.subarray(first,first+count),offset/4);
    }}} as unknown as GPUDevice;
    return (count: number, move: boolean, prefix: boolean) => {
      motion.begin();
      if (prefix) motion.add(other,motion.register(other,1),0,other.matrixWorld);
      const batch = motion.register(mesh,count);
      for (let i=0; i<count;) {
        if (!batch.instances[i] || (move && i === 4)) {
          motion.add(mesh,batch,i,new THREE.Matrix4().makeTranslation(i,move ? 2 : 0,0));
          i++;
        } else {
          let end = i + 1;
          while (end < count && batch.instances[end] && !(move && end === 4)) end++;
          if (runs && end > i+1) motion.retainRange(batch,i,end);
          else for (let j=i; j<end; j++) motion.retain(batch,j);
          i = end;
        }
      }
      motion.rows.upload(device);
      return [motion.moving, gpu.slice(0,motion.rows.bytes/4)];
    };
  };
  const scalar = trial(false), ranged = trial(true);
  const step = (count: number, move = false, prefix = false) =>
    assert.deepEqual(ranged(count,move,prefix), scalar(count,move,prefix));
  step(1);
  step(40);
  step(40,true);
  step(40);
  step(40,false,true);
  mesh.material.color.r = 0.5;
  step(40,false,true);
  step(1);
  step(96);
  step(96,true);
  step(96);
});

test("color history follows individual tints, unversioned material edits and retained rows", () => {
  const motion = new MotionTable(true);
  const material = new THREE.MeshStandardMaterial({ map: new THREE.Texture() });
  const mesh = new THREE.InstancedMesh(new THREE.BoxGeometry(), material, 2);
  mesh.setColorAt(0, new THREE.Color(0xff0000));
  mesh.setColorAt(1, new THREE.Color(0x00ff00));
  const frame = (changed = -1) => {
    motion.begin();
    const set = motion.register(mesh, 2);
    for (let i = 0; i < 2; i++) {
      if (changed === i || !set.instances[i]) motion.add(mesh, set, i, mesh.matrixWorld);
      else motion.retain(set, i);
    }
    return set.instances.map(row => row.id);
  };
  const first = frame();
  assert.deepEqual(frame(), first);
  mesh.setColorAt(1, new THREE.Color(0xffaa11));
  const edited = frame(1);
  assert.equal(edited[0], first[0]);
  assert.notEqual(edited[1], first[1]);
  assert.deepEqual(frame(), edited);
  material.emissive.r = 4;
  const glowing = frame();
  assert.ok(glowing.every((id, i) => id !== edited[i]));
  material.map!.needsUpdate = true;
  const mapped = frame();
  assert.ok(mapped.every((id, i) => id !== glowing[i]));
  assert.deepEqual(frame(), mapped);
  motion.dispose();
});

test("camera color reuse follows UV animation and attribute versions independently of transform uploads", () => {
  const motion = new MotionTable(true);
  const g = new THREE.PlaneGeometry();
  const map = new THREE.Texture();
  const m = new THREE.MeshStandardMaterial({map,vertexColors:true});
  const mesh = new THREE.InstancedMesh(g,m,2);
  const colors = new THREE.InterleavedBuffer(new Float32Array(16),4);
  g.setAttribute("color",new THREE.InterleavedBufferAttribute(colors,3,1));
  const frame = () => {
    motion.begin();
    const batch = motion.register(mesh,2);
    for (let i=0;i<2;i++) {
      if (!batch.instances[i]) motion.add(mesh,batch,i,mesh.matrixWorld);
      else motion.retain(batch,i);
    }
    return batch.instances.map(row => row.id);
  };
  let before = frame();
  const changed = () => {
    const ids = frame();
    assert.ok(ids.every((id,i) => id !== before[i]));
    assert.deepEqual(frame(),ids);
    before=ids;
  };
  map.offset.x=.5; changed();
  map.repeat.y=2; changed();
  map.rotation=.5; changed();
  map.matrixAutoUpdate=false; changed();
  map.matrix.elements[6]=.75; changed();
  map.offset.x=.75;
  assert.deepEqual(frame(),before);
  colors.needsUpdate=true; changed();
  g.getAttribute("uv").needsUpdate=true; changed();
  g.setAttribute("uv1",g.attributes.uv.clone()); map.channel=1; changed();
  g.getAttribute("uv").needsUpdate=true;
  assert.deepEqual(frame(),before);
  g.getAttribute("uv1").needsUpdate=true; changed();
  g.getAttribute("normal").needsUpdate=true; changed();
  m.normalMap=map; changed();
  m.normalScale.x=.32; changed();
  m.vertexColors=false; changed();
  colors.needsUpdate=true;
  assert.deepEqual(frame(),before);
  m.map=new THREE.RenderTarget(8,8).texture;
  assert.notDeepEqual(frame(),frame());
  motion.dispose();
});

test("an oversized skipped view does not poison subsequent material or motion uploads", () => {
  const rows = new Rows(4);
  const calls: number[][] = [];
  const buffer = { size: 64 } as GPUBuffer;
  rows.buffer = buffer;
  const device = { queue: { writeBuffer(_b: GPUBuffer, offset: number, _a: Float32Array, _start: number, words: number) {
    calls.push([offset, words]);
  } } } as unknown as GPUDevice;
  rows.set(70, new Float32Array([1, 2, 3, 4]));
  assert.ok(rows.bytes > buffer.size);
  rows.begin();
  rows.set(0, new Float32Array([1, 1, 1, 1]));
  assert.equal(rows.bytes, 16);
  assert.equal(rows.upload(device), 64);
  assert.deepEqual(calls, [[0, 16]]);
  rows.begin();
  rows.set(0, new Float32Array([1, 1, 1, 1]));
  assert.equal(rows.upload(device), 0);
});

test("sparse rows skip large gaps, preserve canceled/out-of-order changes and retry a failed upload", () => {
  const rows = new Rows(16);
  const gpu = new Float32Array(1024 * 16);
  rows.buffer = { size: gpu.byteLength } as GPUBuffer;
  let calls = 0, fail = false;
  const device = { queue: {
    writeBuffer(_b: GPUBuffer, offset: number, data: Float32Array, first: number, count: number) {
      if (++calls === 2 && fail) throw Error("upload failed");
      gpu.set(data.subarray(first, first + count), offset / 4);
    },
  } } as unknown as GPUDevice;
  const edit = (slot: number, value: number) => rows.set(slot, new Float32Array(16).fill(value));
  edit(0, 4); edit(1, 5); edit(1000, 6);
  fail = true;
  assert.throws(() => rows.upload(device), /upload failed/);
  fail = false;
  calls = 0;
  rows.begin();
  rows.retain(1000);
  assert.equal(rows.bytes, 1001 * 64);
  assert.equal(rows.upload(device), 3 * 64);
  assert.equal(calls, 2);
  assert.deepEqual([gpu[0], gpu[16], gpu[1000 * 16]], [4, 5, 6]);
  rows.begin();
  edit(1, 7); edit(1000, 8);
  rows.begin(); // no upload for the previous frame
  edit(540, 9);
  rows.upload(device);
  assert.deepEqual([gpu[16], gpu[540 * 16], gpu[1000 * 16]], [7, 9, 8]);
  assert.equal(rows.upload(device), 0);
});

test("hybrid forwards to an ordinary WebGPURenderer without native ray queries", () => {
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera();
  let draws = 0;
  const renderer = {
    backend: { device: {} },
    render(s: THREE.Scene, c: THREE.Camera) {
      assert.equal(this, renderer);
      assert.equal(s, scene);
      assert.equal(c, camera);
      draws++;
    },
  };
  const pass = createHybridPass(renderer as unknown as THREE.WebGPURenderer, { reflectionSamples: 2 });
  assert.equal(pass.available, false);
  assert.equal(pass.bounceAvailable, false);
  pass.render(scene, camera);
  assert.equal(pass.stats.active, false);
  assert.equal(pass.stats.instances, 0);
  pass.enabled = false;
  pass.render(scene, camera);
  assert.equal(draws, 2);
  pass.dispose();
  pass.dispose();
  assert.throws(() => pass.render(scene, camera), /disposed/);
  assert.equal(draws, 2);
});

test("failed pass initialization releases the native scene and preserves the original error", () => {
  let destroyed = 0;
  const error = new Error("failed to register the profiler");
  const device = {
    createRayScene() {
      return {
        errorOf() {},
        profileHybrid() { throw error; },
        destroy() { destroyed++; },
      };
    },
  };
  const renderer = { backend: { device } } as unknown as THREE.WebGPURenderer;
  assert.throws(() => createHybridPass(renderer), cause => cause === error);
  assert.equal(destroyed, 1);
});

test("hit tables use a host's native records and encode in JS when it declines", () => {
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute("position", new THREE.Float32BufferAttribute([0,0,0, 1,0,0, 0,1,0], 3));
  geometry.setAttribute("color", new THREE.Float32BufferAttribute([1,0,0, 0,1,0, 0,0,2], 3));
  geometry.setAttribute("uv", new THREE.Float32BufferAttribute([0,0, 1,0, 0,1], 2));
  const encode = (accept: boolean) => {
    const calls: string[] = [];
    const host = (name: string) => (...args: unknown[]) => {
      calls.push(name);
      // A native packer fills the records it accepts (here: a marker in the first word it owns).
      if (accept) (args.find(a => a instanceof Uint32Array) as Uint32Array).fill(7);
      return accept ? 1 : 0;
    };
    const tables = [new HitNormals(), new HitCorners()] as const;
    const words: Uint32Array[] = [];
    for (const table of tables) {
      table.buffer = { size: 4096, destroy() {} } as GPUBuffer;
      const data = new Uint32Array(1024);
      const device = {
        hitRecords: { normals: host("normals"), colors: host("colors"), uv: host("uv") },
        queue: { writeBuffer(_: GPUBuffer, offset: number, src: Uint32Array, start: number, count: number) {
          data.set(src.subarray(start, start + count), offset / 4);
        } },
      } as unknown as GPUDevice;
      table.begin();
      if (table instanceof HitNormals) table.add(geometry);
      else table.add(geometry, true, true);
      table.layout(4096);
      table.upload(device);
      words.push(data.slice(0, table.bytes / 4));
    }
    return { calls, words };
  };
  const native = encode(true), js = encode(false);
  assert.deepEqual(native.calls, ["normals", "colors", "uv"]);
  assert.deepEqual(js.calls, ["normals", "colors", "uv"]);
  assert.ok(native.words.every(w => w.length && w.every(x => x === 7)));
  // Declined: the JS encoders wrote the records (face normal +Z; colours scaled by the brightest channel, 2).
  assert.equal(js.words[0][3] >>> 20, 1022);
  assert.equal(js.words[1][0] & 0xff, 128);
  assert.equal(js.words[1][2] >>> 16 & 0xff, 255);
  assert.equal(new Float32Array(js.words[1].buffer)[3], 2);
  assert.ok(js.words.every(w => w.some(x => x !== 7)));
});

test("a triangle's record has its corners' uv, the tangent, how dense the uv is, and its handedness", () => {
  // One unit of uv for one of length, a mirrored one, one that leans, one without an extent in uv and one without an area.
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute("position", new THREE.Float32BufferAttribute([0,0,0, 1,0,0, 0,1,0, 0,0,0, 0,2,0, 0,0,4,
    1,1,1, 0.25,1,0.5, 1,3,-2, 0,0,0, 1,0,0, 0,1,0, 0,0,0, 1,0,0, 2,0,0], 3));
  geometry.setAttribute("uv", new THREE.Float32BufferAttribute([0,0, 1,0, 0,1, 0,0, 0.5,0, 0,-8,
    0.25,0.5, 2,0.125, 0.75,0.875, 0.5,0.5, 0.5,0.5, 0.5,0.5, 0,0, 1,0, 0,1], 2));
  const table = new HitCorners(), data = new Uint32Array(40);
  table.buffer = { size: 4096, destroy() {} } as GPUBuffer;
  const device = { queue: { writeBuffer(_: GPUBuffer, offset: number, src: Uint32Array, start: number, count: number) {
    data.set(src.subarray(start, start + count), offset / 4);
  } } } as unknown as GPUDevice;
  table.begin();
  table.add(geometry, true, false);
  table.layout(4096);
  table.upload(device);
  // (webgpu/src/ray/pack.rs has the same triangles and words.)
  const st = geometry.getAttribute("uv").array, numbers = new Float32Array(data.buffer);
  for (const [i, word] of [0x20407ffe, 0x7244fe7f, 0x1444ef29, 0x00007f7f, 0x00007ffe].entries()) {
    assert.deepEqual([...numbers.slice(8*i, 8*i + 6)], [...st.slice(6*i, 6*i + 6)]);
    assert.deepEqual([...data.slice(8*i + 6, 8*i + 8)], [word, 0]);
  }
  // A quarter of the texture for a unit along u, and two of it along v: the larger one in quarters of an octave from 2^-16
  // on, and three octaves from u to v in twelfths, with 64 in the middle.
  assert.deepEqual([data[14] >>> 16 & 127, data[14] >>> 23 & 127, data[14] >>> 30], [4 * (16 + 1), 64 + 12 * 3, 1]);
  // The last bit tells that the mesh has tangents of its own.
  const words = data.slice();
  geometry.setAttribute("tangent", new THREE.Float32BufferAttribute(new Float32Array(60), 4));
  geometry.getAttribute("uv").needsUpdate = true;
  table.begin();
  table.add(geometry, true, false);
  table.layout(4096);
  table.upload(device);
  assert.deepEqual([...data], [...words].map((w, i) => i % 8 === 6 ? (w | 1 << 31) >>> 0 : w));
  // The largest and the smallest density stand for those beyond them. Without uv there is none, and so no tangent.
  const place = geometry.getAttribute("position"), code = (scale: number) => {
    for (const [i, v] of [0,0,0, scale,0,0, 0,scale,0].entries()) place.array[i] = v;
    place.needsUpdate = true;
    table.begin();
    table.add(geometry, true, false, 1);
    table.layout(4096);
    table.upload(device);
    return data[6] >>> 16 & 0x3fff;
  };
  assert.deepEqual([1e-9, 1e-5, 1, 1e5, 1e9].map(code), [127, 127, 64, 1, 1].map(k => 64 << 7 | k));
  geometry.setAttribute("uv1", geometry.getAttribute("uv")).deleteAttribute("uv");
  assert.equal(code(1), 0);
  table.dispose();
});

test("hit normals share geometry, retain pending updates and upload only the edited range", () => {
  const table = new HitNormals();
  // Preallocate a fake buffer to test the table without a native device.
  let disposed = false;
  table.buffer = { size: 64, destroy() { disposed = true; } } as GPUBuffer;
  const data = new Uint32Array(16);
  const device = { queue: {
    writeBuffer(_: GPUBuffer, offset: number, src: Uint32Array, start: number, count: number) {
      data.set(src.subarray(start, start + count), offset / 4);
    },
  } } as unknown as GPUDevice;
  const a = new THREE.BufferGeometry();
  a.setAttribute("position", new THREE.Float32BufferAttribute([0,0,0, 1,0,0, 0,1,0], 3));
  const b = a.clone().setIndex([0, 1, 2]);
  const gather = () => {
    table.begin();
    const A = table.add(a), B = table.add(b);
    assert.equal(table.add(a), A);
    table.layout(64);
    assert.equal(A.offset, 0);
    assert.equal(B.offset, 1);
    assert.equal(table.bytes, 32);
  };
  gather();
  assert.equal(table.upload(device), 32);
  assert.equal(data[3] >>> 20, 1022); // face normal +Z
  assert.equal(data[7], data[3]);
  gather();
  assert.equal(table.upload(device), 0);
  b.index!.set([0, 2, 1]);
  b.index!.needsUpdate = true;
  gather(); // The host skips this frame before submitting a draw.
  gather();
  assert.equal(table.upload(device), 16);
  assert.equal(data[7] >>> 20, 0); // -Z
  assert.equal(data[3] >>> 20, 1022);
  gather();
  assert.equal(table.upload(device), 0);
  table.dispose();
  assert.ok(disposed);
});

test("quality presets share sample counts, explicit effect switches take precedence", () => {
  assert.equal(rayTracingOptions().rayScale, 0.5);
  assert.equal(rayTracingOptions({ quality: "low" }).renderScale, 0.5);
  assert.equal(rayTracingOptions({ quality: "ultra" }).reflectionBounces, 2);
  assert.equal(rayTracingOptions({ quality: "high" }).rayScale, 0.5);
  const opts = rayTracingOptions({ quality: "ultra", reflections: false, reflectionSamples: 8,
    ambientOcclusion: false, globalIllumination: false, shadows: false, denoiser: "off", rayScale: 0.5 });
  assert.deepEqual([opts.reflectionSamples, opts.aoSamples, opts.diffuseSamples, opts.shadows, opts.denoiser,
    opts.rayScale], [0, 0, 0, false, "off", 0.5]);
  assert.throws(() => rayTracingOptions({ quality: "__proto__" as never }), RangeError);
});

test("sampling budgets and sample counters are independently opt-in", async () => {
  const renderer = { backend: {} } as THREE.WebGPURenderer;
  const invalid = { raySampling: "random" as never };
  assert.throws(() => rayTracingOptions(invalid), /raySampling/);
  assert.throws(() => createHybridPass(renderer, invalid), /raySampling/);
  for (const raySampling of ["sobol", "adaptive"] as const) {
    const options = rayTracingOptions({ raySampling, reflectionSamples: 2, samplingCounters: true });
    assert.equal(options.raySampling, raySampling);
    assert.equal(options.reflectionSamples, 2);
    const pass = createHybridPass(renderer, options);
    assert.equal(await pass.readSamplingCounters(), null);
    assert.equal(pass.stats.raySampling, null);
    pass.dispose();
    const declarations = samplingWGSL(raySampling);
    assert.ok(declarations.includes("sobol_pair"));
    assert.doesNotMatch(declarations, /atomic|rayCounts\[/);
    assert.equal(rayBudget(raySampling, "diffuse", "limit"), raySampling === "adaptive" ? "diffuseCount(limit, flags)" : "limit");
    assert.match(tally(true, "shadowRays", "count"), /atomicAdd/);
    assert.equal(tally(false, "shadowRays", "count"), "");
  }
});

test("reflection shortcuts and GPU diagnostics are opt-in and independent", async () => {
  const renderer = { backend: {} } as THREE.WebGPURenderer;
  const invalid = { reflectionMode: "maybe" as never };
  assert.throws(() => rayTracingOptions(invalid), /reflectionMode/);
  assert.throws(() => createHybridPass(renderer, invalid), /reflectionMode/);
  for (const mode of ["hardware", "screen-first", "hit-reuse"] as const) {
    const opts = rayTracingOptions({ reflectionMode: mode, reflectionCounters: true, reflections: false });
    assert.equal(opts.reflectionMode, mode);
    assert.equal(opts.reflectionSamples, 0);
    const pass = createHybridPass(renderer, opts);
    assert.equal(pass.available, false);
    assert.equal(await pass.readReflectionCounters(), null);
    assert.equal(await pass.readReflectionDebug("variance"), null);
    pass.dispose();
    const plain = reflectionWGSL(mode, false);
    assert.doesNotMatch(Object.values(plain).join(""), /atomic/);
    assert.equal(plain.code.includes("previousColor"), mode !== "hardware");
    assert.equal(plain.before.includes("screenHit"), mode === "screen-first");
    assert.equal(plain.hit.includes("projectHit"), mode === "hit-reuse");
    assert.match(reflectionWGSL(mode, true).before, /atomicAdd/);
  }
});

test("enableHybridRayTracing wraps a single renderer before init and restores its methods", () => {
  class Mock {
    initialized = false;
    backend = { device: {} };
    draws = 0;
    closes = 0;
    target: false | THREE.RenderTarget = false;
    getRenderTarget() { return this.target; }
    render(_s: THREE.Scene, _c: THREE.Camera) { this.draws++; }
    dispose() { this.closes++; }
  }
  const r = new Mock(), base = Mock.prototype.render;
  const renderer = r as unknown as THREE.WebGPURenderer;
  const scene = new THREE.Scene(), camera = new THREE.PerspectiveCamera();
  const first = enableHybridRayTracing(renderer);
  assert.equal(first.available, false);
  assert.equal(new Mock().render, base);
  assert.notEqual(r.render, base);
  r.render(scene, camera);
  r.initialized = true;
  r.target = new THREE.RenderTarget(64, 32);
  r.render(scene, camera);
  assert.equal(first.stats.rasterReason, null);
  r.target.texture.userData.threeRTMainView = true;
  r.render(scene, camera);
  assert.equal(first.stats.rasterReason, "ray-query-unavailable");
  r.target.dispose();
  r.target = false;
  first.enabled = false;
  r.render(scene, camera);
  first.enabled = true;
  r.render(scene, camera);
  assert.equal(first.stats.active, false);
  assert.equal(r.draws, 5);
  const second = enableHybridRayTracing(renderer, { quality: "ultra" });
  assert.equal(first.enabled, false);
  first.dispose();
  assert.notEqual(r.render, base);
  r.dispose();
  assert.equal(second.enabled, false);
  assert.equal(r.closes, 1);
  assert.equal(r.render, base);
  assert.equal(Object.hasOwn(r, "render"), false);
  assert.equal(Object.hasOwn(r, "dispose"), false);
  r.render = base.bind(r);
  const bound = r.render;
  enableHybridRayTracing(renderer).dispose();
  assert.equal(r.render, bound);
});

test("ray-only source buffers follow geometry disposal and attribute replacement", () => {
  const freed: THREE.BufferAttribute[] = [];
  const table = new RayGeometry({ delete(a) { freed.push(a); } });
  const p = new THREE.Float32BufferAttribute([0,0,0, 1,0,0, 0,1,0], 3);
  const i = new THREE.Uint16BufferAttribute([0,1,2], 1);
  const a = new THREE.BufferGeometry().setAttribute("position", p).setIndex(i);
  const b = new THREE.BufferGeometry().setAttribute("position", p).setIndex(i);
  table.track(a, p, i);
  table.track(a, p, i);
  table.track(b, p, i);

  a.dispose();
  a.dispose();
  assert.deepEqual(freed, []);
  const changed = p.clone();
  b.setAttribute("position", changed).setIndex(null);
  table.track(b, changed, null);
  assert.deepEqual(freed, [p, i]);

  // A prepared position and a sliced index have their own lifetime.
  table.track(b, p.clone(), i.clone());
  assert.deepEqual(freed, [p, i]);
  table.dispose();
  b.dispose();
  assert.deepEqual(freed, [p, i, changed]);
});

test("detaching ray passes keeps pre-existing and newly adopted raster buffers", () => {
  const g = new THREE.PlaneGeometry(), h = new THREE.PlaneGeometry();
  const p = g.getAttribute("position") as THREE.BufferAttribute;
  const q = h.getAttribute("position") as THREE.BufferAttribute;
  const raster = new WeakSet<THREE.BufferAttribute>();
  const freed: THREE.BufferAttribute[] = [];
  const attributes = {has: (a: THREE.BufferAttribute) => a===p, delete(a: THREE.BufferAttribute){freed.push(a);}};
  const first = new RayGeometry(attributes,raster), second = new RayGeometry(attributes,raster);
  first.track(g,p,g.index);
  first.track(h,q,null);
  second.track(h,q,null);
  raster.add(g.index!);
  first.dispose();
  assert.deepEqual(freed,[]);
  second.dispose();
  assert.deepEqual(freed,[q]);
});

test("ray geometry packs interleaved vertices and caches poses without changing the raster source", () => {
  const table = new RayGeometry();
  const g = new THREE.BufferGeometry();
  const inter = new THREE.InterleavedBuffer(new Float32Array([1,2,3,9, 2,3,4,9, 3,4,5,9]), 4);
  g.setAttribute("position", new THREE.InterleavedBufferAttribute(inter, 3, 0));
  g.setAttribute("normal", new THREE.Float32BufferAttribute([0,0,1,0,0,1,0,0,1],3));
  g.morphAttributes.position = [new THREE.Float32BufferAttribute([2,0,0,0,0,0,0,0,0],3)];
  g.morphAttributes.normal = [new THREE.Float32BufferAttribute([1,0,0,0,0,0,0,0,0],3)];
  g.morphTargetsRelative = true;
  const a = new THREE.Mesh(g), b = new THREE.Mesh(g);
  table.begin();
  const packed = table.get(a);
  assert.equal(table.get(b), packed);
  assert.equal(table.preparedBytes, 36);
  assert.deepEqual(Array.from(packed.attributes.position.array), [1,2,3,2,3,4,3,4,5]);
  table.end();
  a.morphTargetInfluences![0] = 0.5;
  table.begin();
  const pose = table.get(a);
  assert.notEqual(pose, table.get(b));
  assert.equal(table.preparedBytes, 36);
  assert.equal(pose.attributes.position.getX(0), 2);
  assert.ok(Math.abs(pose.attributes.normal.getX(0) - 1 / Math.sqrt(5)) < 1e-6);
  assert.equal(g.attributes.position.getX(0), 1);
  table.end();
  table.begin();
  assert.equal(table.get(a), pose);
  assert.equal(table.preparedBytes, 0);
  table.end();
  inter.array[0] = 0;
  inter.needsUpdate = true;
  table.begin();
  assert.equal(table.get(a).attributes.position.getX(0), 1);
  assert.equal(table.preparedBytes, 36);
  table.end();
  table.dispose();
});

test("bone transforms deform positions and rotate normals without translating them", () => {
  const g = new THREE.BufferGeometry();
  g.setAttribute("position", new THREE.Float32BufferAttribute([1,0,0,0,0,0,1,0,1],3));
  g.setAttribute("normal", new THREE.Float32BufferAttribute([1,0,0,1,0,0,1,0,0],3));
  g.setAttribute("skinIndex", new THREE.Uint16BufferAttribute(new Uint16Array(12),4));
  g.setAttribute("skinWeight", new THREE.Float32BufferAttribute([1,0,0,0,1,0,0,0,1,0,0,0],4));
  const mesh = new THREE.SkinnedMesh(g), bone = new THREE.Bone();
  mesh.add(bone);
  mesh.bind(new THREE.Skeleton([bone]));
  const table = new RayGeometry();
  const render = () => {
    mesh.updateMatrixWorld();
    table.begin();
    const pose = table.get(mesh);
    table.end();
    return pose;
  };
  const pose = render();
  assert.equal(pose.attributes.position.getX(0), 1);
  render();
  assert.equal(table.preparedBytes, 0);
  bone.rotation.z = Math.PI/2;
  bone.position.x = 7;
  assert.equal(render(), pose);
  assert.equal(table.preparedBytes, 36);
  assert.equal(pose.attributes.position.getX(0), 7);
  assert.equal(pose.attributes.position.getY(0), 1);
  assert.ok(Math.abs(pose.attributes.normal.getX(0)) < 1e-6);
  assert.equal(pose.attributes.normal.getY(0), 1);
  table.dispose();
});

test("hit corner layouts keep UV and tint flags independent and reuse static rows", () => {
  const corners = new HitCorners();
  const data = new Uint32Array(64);
  corners.buffer = { size: data.byteLength } as GPUBuffer;
  const device = { queue: {
    writeBuffer(_: GPUBuffer, offset: number, src: Uint32Array, start: number, count: number) {
      data.set(src.subarray(start, start + count), offset / 4);
    },
  } } as unknown as GPUDevice;
  const g = new THREE.BufferGeometry();
  const p = new THREE.Float32BufferAttribute([0,0,0, 1,0,0, 0,1,0, 1,1,0], 3);
  const tint = new THREE.Uint8BufferAttribute([255,0,0,255, 0,255,0,255, 0,0,255,255, 255,255,255,255],4,true);
  g.setAttribute("position", p);
  g.setAttribute("color", tint);
  g.setAttribute("uv", new THREE.Float32BufferAttribute([0,0, 1,0, 0,1, 1,1],2));
  g.setIndex([0,1,2, 1,3,2]);
  const gather = () => {
    corners.begin();
    assert.equal(corners.add(g,false,false), undefined);
    const both = corners.add(g,true,true)!;
    assert.deepEqual([both.offset,both.textured,both.colored],[0,true,true]);
    assert.equal(corners.add(g,true,true),both);
    assert.equal(corners.add(g,true,false)?.offset,6);
    assert.equal(corners.add(g,false,true)?.offset,10);
    corners.layout(data.byteLength);
    return corners.upload(device);
  };
  assert.equal(gather(),192);
  assert.equal(gather(),0);
  assert.deepEqual([...data.slice(0,3)],[255,65280,16711680]);
  assert.deepEqual([...data.slice(12,15)],[65280,16777215,16711680]);
  assert.deepEqual(data.slice(4,12),data.slice(24,32));
  assert.deepEqual(data.slice(16,24),data.slice(32,40));
  assert.deepEqual(data.slice(0,4),data.slice(40,44));
  assert.deepEqual(data.slice(12,16),data.slice(44,48));
  tint.setXYZ(0,0,1,1);
  tint.needsUpdate = true;
  // The rows between the two that have colours stay as they are.
  assert.equal(gather(),128);
  assert.equal(data[0],0xffff00);
  assert.equal(data[40],0xffff00);
  assert.equal(gather(),0);
  g.deleteAttribute("uv");
  g.deleteAttribute("color");
  corners.begin();
  assert.equal(corners.add(g,true,true),undefined);
  corners.layout(data.byteLength);
  assert.equal(corners.upload(device),0);
  const hdr = new THREE.InterleavedBuffer(new Float32Array([2,0,0,0, 0,2,0,0, 0,0,2,0, 1,1,1,0]),4);
  g.setAttribute("color",new THREE.InterleavedBufferAttribute(hdr,3,0));
  corners.begin();
  const only = corners.add(g,true,true)!;
  assert.deepEqual([only.offset,only.textured,only.colored],[0,false,true]);
  assert.equal(corners.upload(device),32);
  assert.equal(new Float32Array(data.buffer)[3],2);
  assert.equal(data[0],255);
  hdr.setUsage(THREE.DynamicDrawUsage);
  corners.begin();
  corners.add(g,false,true);
  assert.equal(corners.upload(device),32);
});

/** Hit tables on a device that keeps what is written. */
function hitTables() {
  const tables = { normals: new HitNormals(), corners: new HitCorners(), attributes: new HitAttributes() };
  const made = Object.values(tables).map(table => ({ table, words: new Uint32Array(1 << 14) }));
  for (const { table, words } of made) table.buffer = { size: words.byteLength, words, destroy() {} } as unknown as GPUBuffer;
  const device = { queue: {
    writeBuffer({ words }: GPUBuffer & { words: Uint32Array }, offset: number, src: Uint32Array, start: number, count: number) {
      words.set(src.subarray(start, start + count), offset / 4);
    },
  } } as unknown as GPUDevice;
  return {
    ...tables,
    /** Gives the bytes that a frame has written into each table. */
    frame(add: () => void) {
      for (const { table } of made) table.begin();
      add();
      return made.map(({ table, words }) => { table.layout(words.byteLength); return table.upload(device); });
    },
    read(table: HitNormals | HitCorners | HitAttributes, at: number, count: number) {
      return [...made.find(m => m.table === table)!.words.slice(at * 4, (at + count) * 4)];
    },
  };
}

test("hit tables have the triangles that are drawn, wherever these are in the geometry", () => {
  const long = new THREE.PlaneGeometry(4, 5, 8, 10), corners = long.index!.count, total = corners / 3;
  const place = long.getAttribute("position"), n = place.count;
  for (let i = 0; i < n; i++) place.setZ(i, Math.sin(i * 7) / 3);
  long.computeVertexNormals();
  long.setAttribute("color", new THREE.Float32BufferAttribute(Float32Array.from({ length: 3 * n }, (_, i) => i / (3 * n)), 3));
  long.setAttribute("uv1", new THREE.Float32BufferAttribute(Float32Array.from({ length: 2 * n }, (_, i) => i), 2));
  for (const geometry of [long, long.toNonIndexed()]) {
    const { normals, corners, attributes, frame, read } = hitTables(), whole = hitTables();
    whole.frame(() => {
      whole.normals.add(geometry);
      whole.corners.add(geometry, true, true, 0, true);
      whole.attributes.add(geometry, undefined, 2);
    });
    const vertices = 2 + geometry.getAttribute("uv1").count, indexed = Number(!!geometry.index);
    /** Draws some triangles, and compares their records with those of the whole geometry. */
    const draw = (start: number, count: number, records = count) => {
      geometry.setDrawRange(3 * start, 3 * count);
      let slots!: [NonNullable<ReturnType<HitNormals["add"]>>, NonNullable<ReturnType<HitCorners["add"]>>, NonNullable<ReturnType<HitAttributes["add"]>>];
      const bytes = frame(() => {
        const { drawRange } = geometry;
        slots = [normals.add(geometry, 1, drawRange), corners.add(geometry, true, true, 0, true, 1, false, drawRange)!, attributes.add(geometry, undefined, 2, drawRange)!];
        assert.equal(normals.add(geometry, 1, drawRange), slots[0]);
      });
      const [a, b, c] = slots;
      assert.deepEqual(read(normals, a.offset + start - a.first, count), whole.read(whole.normals, start, count));
      assert.deepEqual(read(corners, b.offset + 4 * (start - b.first), 4 * count), whole.read(whole.corners, 4 * start, 4 * count));
      assert.deepEqual([a.length, b.length, c.length], [records, 4 * records, vertices + indexed * records]);
      if (indexed) assert.deepEqual(read(attributes, c.offset + 2 + start - c.first, count), whole.read(whole.attributes, 2 + start, count));
      else assert.equal(c.first, 0);
      return bytes.map(n => n / 16);
    };
    assert.deepEqual(draw(20, 10), [10, 40, vertices + indexed * 10]);
    assert.deepEqual(draw(20, 10), [0, 0, 0]);
    // Another level of detail, and a part of it.
    assert.deepEqual(draw(100, 30), [30, 120, indexed && vertices + 30]);
    assert.deepEqual(draw(105, 20, 30), [0, 0, 0]);
    // One that goes on beyond the end.
    geometry.setDrawRange(3 * (total - 4), Infinity);
    frame(() => assert.deepEqual([normals.add(geometry, 1, geometry.drawRange)].map(b => [b.first, b.end]), [[total - 4, total]]));
  }
});

test("a drawn range that grows or shrinks takes new records now and then only", () => {
  const { normals, frame } = hitTables(), geometry = new THREE.PlaneGeometry(1, 1, 16, 16), total = geometry.index!.count / 3;
  let records = 0, writes = 0, slot!: ReturnType<HitNormals["add"]>;
  const draw = (start: number, count: number) => {
    geometry.setDrawRange(3 * start, 3 * count);
    const [bytes] = frame(() => { slot = normals.add(geometry, 1, geometry.drawRange); });
    records += bytes / 16;
    writes += Number(bytes > 0);
    assert.ok(slot.first <= start && slot.end >= start + count);
    assert.equal(normals.bytes, 16 * (slot.offset + slot.length));
  };
  for (let count = 1; count <= total; count++) draw(0, count);
  assert.ok(writes < 20 && records < 4 * total, `${writes} writes of ${records} records`);
  // One that moves on.
  writes = records = 0;
  for (let start = 0; start < 400; start++) draw(start, 100);
  assert.ok(writes < 12 && records < 1600 && slot.length <= 150, `${writes} writes of ${records} records`);
  // What is no longer drawn goes, but not for a single frame.
  draw(0, total);
  draw(0, 10);
  assert.equal(slot.length, total);
  draw(0, total);
  assert.equal(slot.length, total);
  draw(0, 10);
  draw(0, 10);
  assert.equal(slot.length, 10);
});

test("two draws of different parts of a geometry have one block from the next frame on", () => {
  const { normals, frame, read } = hitTables(), geometry = new THREE.TorusGeometry(1, 0.3, 8, 12), whole = hitTables();
  whole.frame(() => whole.normals.add(geometry));
  const parts = [{ start: 6, count: 30 }, { start: 90, count: 60 }];
  const gather = () => {
    let slots: ReturnType<HitNormals["add"]>[] = [];
    const [bytes] = frame(() => { slots = parts.map(part => normals.add(geometry, 1, part)); });
    slots.forEach((slot, i) => {
      const { start, count } = parts[i];
      assert.deepEqual(read(normals, slot.offset + start / 3 - slot.first, count / 3), whole.read(whole.normals, start / 3, count / 3));
    });
    return { slots, records: bytes / 16 };
  };
  assert.equal(gather().records, 10 + 48);
  const { slots, records } = gather();
  assert.deepEqual([slots[0] === slots[1], slots[0].first, slots[0].end, records], [true, 2, 50, 0]);
  assert.equal(gather().records, 0);
});

test("triangle records survive traversal changes, binding pressure and skipped frames", t => {
  if (!("GPUBufferUsage" in globalThis)) {
    Object.defineProperty(globalThis, "GPUBufferUsage", { value: { COPY_SRC: 4, COPY_DST: 8, STORAGE: 128 }, configurable: true });
    t.after(() => { delete (globalThis as { GPUBufferUsage?: unknown }).GPUBufferUsage; });
  }
  const table = new HitCorners();
  let copied = 0;
  const writes: number[] = [];
  let fail = false;
  type Fake = { size: number; words: Uint32Array<ArrayBuffer>; destroy(): void };
  const fake = (size: number): Fake => ({ size, words: new Uint32Array(size / 4), destroy() {} });
  const first = fake(80);
  let gpu = first.words;
  table.buffer = first as unknown as GPUBuffer;
  const device = {
    limits: { maxStorageBufferBindingSize: 1 << 20 },
    createBuffer({ size, label }: { size: number; label?: string }) { const b = fake(size); if (label === "ThreeRT hit table") gpu = b.words; return b; },
    createCommandEncoder: () => ({
      copyBufferToBuffer(from: Fake, at: number, to: Fake, offset: number, size: number) {
        copied += size;
        to.words.set(from.words.subarray(at / 4, (at + size) / 4), offset / 4);
      },
      finish() {},
    }),
    queue: {
      submit() {},
      writeBuffer(_: GPUBuffer, offset: number, src: Uint32Array, start: number, count: number) {
        if (fail) throw new Error("submission canceled");
        writes.push(count * 4);
        gpu.set(src.subarray(start, start + count), offset / 4);
      },
    },
  } as unknown as GPUDevice;
  const model = (red: number) => new THREE.BufferGeometry()
    .setAttribute("position", new THREE.Float32BufferAttribute([0,0,0, 1,0,0, 0,1,0], 3))
    .setAttribute("color", new THREE.Uint8BufferAttribute([red,0,0, red,0,0, red,0,0],3,true));
  const [a,b,c,d,e,f] = [11,22,33,44,55,66].map(model);
  function gather(geometry: THREE.BufferGeometry[], limit = gpu.byteLength) {
    table.begin();
    const records = geometry.map(g => table.add(g, false, true)!);
    table.layout(limit);
    return records.map(r => r.offset);
  }
  function submit(expected: number) {
    writes.length = 0;
    assert.equal(table.upload(device), expected);
    assert.equal(writes.reduce((n,v) => n + v, 0), expected);
  }
  assert.deepEqual(gather([a,b,c,d]), [0,1,2,3]);
  submit(64);
  assert.deepEqual(gather([d,b,c,a,b]), [3,1,2,0,1]);
  submit(0);
  assert.deepEqual(gather([d,a,c]), [3,0,2]);
  submit(0);
  assert.deepEqual(gather([a,e,c,d]), [0,1,2,3]);
  submit(16);
  assert.deepEqual([gpu[0],gpu[4],gpu[8],gpu[12]], [11,55,33,44]);
  // Fit a smaller binding without counting the hole left by e.
  assert.deepEqual(gather([c,a,d], 48), [1,0,2]);
  // The GPU moves what it has. The host writes nothing again. The two behind the hole go by way of another buffer.
  submit(0);
  assert.equal(copied, 64);
  assert.deepEqual([gpu[0],gpu[4],gpu[8]], [11,33,44]);
  assert.deepEqual(gather([e,c,a,d]), [3,1,0,2]);
  submit(16);
  // The stale b must not read c's current record. The next gather can
  // still submit updates even when the oversized frame was never uploaded.
  gather([a,b,c,d,e,f]);
  assert.ok(table.bytes > table.buffer.size);
  assert.deepEqual(gather([a,b,c,d,e]), [0,4,1,2,3]);
  submit(16);
  assert.equal(gpu[16],22);
  b.getAttribute("color").setX(0,1);
  b.getAttribute("color").needsUpdate = true;
  gather([a,b,c,d,e]);
  fail = true;
  assert.throws(() => table.upload(device), /canceled/);
  fail = false;
  gather([e,d,c,b,a]);
  // Only what was not written is due.
  submit(16);
  assert.equal(gpu[16],255);
  gather([]);
  assert.equal(table.bytes,0);
  submit(0);
  assert.deepEqual(gather([d]), [0]);
  submit(16);
  assert.equal(gpu[0],44);
  // A larger table takes over what the smaller one had.
  copied = 0;
  assert.deepEqual(gather([d,a,b,c,e,f], 1 << 20), [0,1,2,3,4,5]);
  submit(80);
  assert.equal(copied, 16);
  assert.deepEqual([0,1,2,3,4,5].map(i => gpu[i * 4]), [44,11,255,33,55,66]);
});

test("a row tells neighbouring records apart, however large the table is", () => {
  const rows = new Rows(1);
  const writes: Uint32Array[] = [];
  rows.buffer = { size: 1 << 20 } as GPUBuffer;
  const device = { queue: { writeBuffer(_: GPUBuffer, _at: number, src: Float32Array, start: number, count: number) {
    writes.push(new Uint32Array(src.slice(start, start + count).buffer));
  } } } as unknown as GPUDevice;
  // A float ends to count one by one at 2 ** 24.
  for (const record of [0, 1, 2 ** 24, 2 ** 24 + 1, 2 ** 28 - 2, 2 ** 28 - 1]) for (const mark of [false, true]) {
    const place = placeOf(record, mark);
    assert.ok(place >= 2 && Number.isFinite(place));
    assert.equal(isMarked(place), mark);
    writes.length = 0;
    rows.begin();
    rows.set(0, Float32Array.of(place));
    rows.upload(device);
    assert.equal(writes.length, 1, `${record} ${mark} is another value than the last`);
    assert.equal(writes[0][0] & 0x1fffffff, record);
  }
  assert.equal(isMarked(0), false);
});

test("a newcomer takes the smallest gap that holds it, and nothing else moves", () => {
  const table = new HitNormals();
  table.buffer = { size: 1 << 16 } as GPUBuffer;
  table.reserve = 1 << 16;
  const written: number[] = [];
  const device = { queue: { writeBuffer(_: GPUBuffer, offset: number, _src: Uint32Array, _start: number, count: number) {
    written.push(offset / 16, count / 4);
  } } } as unknown as GPUDevice;
  const of = (triangles: number) => new THREE.BufferGeometry()
    .setAttribute("position", new THREE.BufferAttribute(new Float32Array(triangles * 9), 3));
  const [a, b, c, d, e, f] = [4, 8, 1, 3, 2, 3].map(of);
  const frame = (...models: THREE.BufferGeometry[]) => {
    written.length = 0;
    table.begin();
    const blocks = models.map(g => table.add(g));
    table.layout(1 << 16);
    table.upload(device);
    return blocks.map(x => x.offset);
  };
  assert.deepEqual(frame(a, b, c, d, e), [0, 4, 12, 13, 16]);
  assert.deepEqual(written, [0, 18]);
  assert.deepEqual(frame(a, c, e), [0, 12, 16]);
  assert.deepEqual(written, []);
  // The gap of three is right for it. One scan from the front would have cut into the gap of eight.
  assert.deepEqual(frame(a, c, e, f, b), [0, 12, 16, 13, 4]);
  assert.deepEqual(written, [4, 8, 13, 3]);
});

test("edited normals do not re-upload distant clean geometry after a reorder", () => {
  const table = new HitNormals();
  const buffer = new Uint32Array(2048);
  table.buffer = { size: buffer.byteLength } as GPUBuffer;
  const writes: number[] = [];
  const device = { queue: {
    writeBuffer(_: GPUBuffer, offset: number, src: Uint32Array, start: number, count: number) {
      writes.push(offset);
      buffer.set(src.subarray(start, start + count), offset / 4);
    },
  } } as unknown as GPUDevice;
  const a = new THREE.PlaneGeometry(), b = new THREE.PlaneGeometry(2,2,16,8), c = a.clone();
  const frame = (...models: THREE.BufferGeometry[]) => {
    writes.length = 0;
    table.begin();
    const ranges = models.map(g => table.add(g));
    table.layout(buffer.byteLength);
    table.upload(device);
    return ranges.map(r => r.offset);
  };
  assert.deepEqual(frame(a,b,c), [0,2,258]);
  assert.deepEqual(writes,[0]);
  assert.deepEqual(frame(c,b,a), [258,2,0]);
  assert.deepEqual(writes,[]);
  a.getAttribute("position").needsUpdate = true;
  c.getAttribute("normal").needsUpdate = true;
  frame(b,c,a);
  assert.deepEqual(writes,[0,258*16]);
  a.setIndex([0,1,2]);
  const offsets = frame(b,a,c);
  assert.equal(new Set(offsets).size,3);
  assert.deepEqual(writes,[0]);
});

test("the HDR raster draw isolates its pass and preserves application hooks and errors", () => {
  type Hook = (...args: unknown[]) => void;
  const target = new THREE.RenderTarget(16, 16);
  let hook: Hook | null = null, canvas = true;
  const ids: unknown[] = [];
  const get = () => hook;
  const renderer = {
    getRenderTarget: () => canvas ? null : target,
    getRenderObjectFunction: get,
    setRenderObjectFunction: (fn: Hook | null) => { hook = fn; },
    renderObject: (...args: unknown[]) => { ids.push(args.at(-1)); },
  } as unknown as THREE.WebGPURenderer;
  const scene = new THREE.Scene();
  renderRasterView(renderer, scene, () => assert.equal(get(),null));
  canvas = false;
  assert.throws(() => renderRasterView(renderer, scene, () => {
    get()!(...new Array(8));
    get()!(...new Array(8), "depth");
    throw new Error("canceled draw");
  }), /canceled draw/);
  assert.deepEqual(ids,["threeRT:raster","threeRT:raster:depth"]);
  assert.equal(get(), null);
  const custom = () => {};
  hook = custom;
  renderRasterView(renderer, scene, () => assert.equal(get(), custom));
  assert.equal(get(), custom);
  target.dispose();
});
