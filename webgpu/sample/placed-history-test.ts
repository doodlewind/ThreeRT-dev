/// <reference types="@webgpu/types" />
// Probe the real prepass, binary16 attachment and temporal shader together.
// A depth or RGB comparison cannot catch two identical tiles sharing an ID.
import * as T from "three/webgpu";
import { positionLocal, uv, vec3 } from "three/tsl";
import { createHybridPass } from "@threert/three/hybrid";
import { hitRowsWGSL, placeOf } from "../../packages/three/src/hybrid/tables/materials/hit-rows.ts";
import { Shader, type Bindable } from "../../packages/three/src/hybrid/graph/shader.ts";

type View = { device: GPUDevice; temporal: { guides: GPUTexture[]; parity: number } };
declare const __threertGpuCanvas: HTMLCanvasElement;
declare const __native: { sys: { exit(code: number): void }; gpu: { profileHybrid?: (pass: View) => void } };
const next = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
function check(ok: unknown, reason: string) {
  if (!ok) throw Error(reason);
}

async function readWords(device: GPUDevice, code: string, inputs: Record<string, Bindable>, size: number, groups: number) {
  const kernel = new Shader("read words", code).kernel("main");
  const dst = device.createBuffer({ size, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
  const read = device.createBuffer({ size, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
  const enc = device.createCommandEncoder();
  const compute = enc.beginComputePass();
  compute.setPipeline(kernel.pipeline(device));
  compute.setBindGroup(0, kernel.group(device, kernel.bindings.map(({ name }) => name === "result" ? dst : inputs[name])));
  compute.dispatchWorkgroups(groups);
  compute.end();
  enc.copyBufferToBuffer(dst, 0, read, 0, size);
  device.queue.submit([enc.finish()]);
  await read.mapAsync(GPUMapMode.READ);
  const words = new Uint32Array(read.getMappedRange()).slice();
  read.unmap();
  read.destroy();
  dst.destroy();
  return words;
}

async function readTiles({ device, temporal }: View) {
  const guide = temporal.guides[temporal.parity];
  const code = `
    @group(0) var guide:texture_2d<u32>;
    @group(0) var<storage,read_write> result:array<vec2u>;
    @compute @workgroup_size(64)
    fn main(@builtin(global_invocation_id) p:vec3u) {
      let tile=vec2u(p.x%64u,p.x/64u);
      let xy=(2u*tile+vec2u(1))*textureDimensions(guide)/vec2u(128,80);
      result[p.x]=textureLoad(guide,xy,0).zw & vec2u(0xffffffu,0xffffffffu);
    }
  `;
  return readWords(device, code, { guide }, 64 * 40 * 8, 40);
}

// An odd offset above 2^24 rounds in f32. Exercise the actual hit lookup
// without allocating millions of triangles or building a large BLAS.
async function checkLargeHit(device: GPUDevice) {
  const rows = new Float32Array(2 * 24), first = 2 ** 24 + 257; // normal record
  rows[8] = placeOf(1, true); // the second row holds the shared material
  rows[9] = -17; // triangles per copy
  rows[24 + 8] = placeOf(first);
  const buffer = device.createBuffer({ size: rows.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
  device.queue.writeBuffer(buffer, 0, rows);
  const code = `${hitRowsWGSL(true)}
    @group(0) var<storage, read_write> result: vec4u;
    @compute @workgroup_size(1)
    fn main() {
      let hit = resolveHit(0u, 0u, 17000024u);
      let normal = placeOf(hit.row.geometry.x) + hit.copyOffset + hit.triangle;
      result = vec4u(hit.instance, hit.triangle, hit.copyOffset, normal);
    }
  `;
  try {
    const words = await readWords(device, code, { materials: buffer, groupMaterials: buffer }, 16, 1);
    check(
      words[0] === 1_000_001 && words[1] === 7 && words[2] === 17_000_017 && words[3] === first + 17_000_024,
      "large hit lost precision " + words
    );
  } finally {
    buffer.destroy();
  }
}

async function main() {
  let view!: View;
  __native.gpu.profileHybrid = pass => {
    view = pass;
  };
  const r = new T.WebGPURenderer({ canvas: __threertGpuCanvas, antialias: false });
  r.setSize(innerWidth, innerHeight, false);
  await r.init();
  const camera = new T.OrthographicCamera(-32, 32, 20, -20, 0.1, 20);
  camera.position.z = 3;
  const scene = new T.Scene();
  const back = new T.Mesh(new T.PlaneGeometry(68, 44), new T.MeshStandardMaterial());
  back.position.z = -0.25;
  scene.add(back);
  const material = new T.MeshStandardNodeMaterial();
  material.positionNode = positionLocal.add(vec3(0, 0, 0.01));
  const field = new T.InstancedMesh(new T.PlaneGeometry(0.8, 0.8), material, 2051);
  field.frustumCulled = false;
  const matrix = new T.Matrix4();
  for (let i = 0; i < field.count; i++)
    field.setMatrixAt(i, matrix.makeTranslation((i % 64) - 31.5, 19.5 - Math.floor(i / 64), 0));
  scene.add(field);
  const pass = createHybridPass(r, {
    shadows: false,
    aoSamples: 1,
    denoiser: "temporal",
    rayScale: 1,
    reflectionMode: "hardware",
  });
  for (const cutout of [false, true]) {
    if (cutout) {
      material.opacityNode = uv().x.add(0.5);
      material.alphaTest = 0.65;
      material.needsUpdate = true;
    }
    await pass.compileAsync(scene, camera);
    let previous = 0;
    for (const count of [2051, 129, 63, 2051]) {
      field.count = count;
      for (let i = 0; i < 2; i++) {
        await next();
        pass.render(scene, camera);
        const s = pass.stats;
        check(s.active, "inactive " + JSON.stringify(s));
        if (!i && !cutout && !previous) check(s.motionUploadBytes === 34 * 64, "first upload " + s.motionUploadBytes);
        if (i) check(!s.motionUploadBytes, "unchanged motion re-uploaded");
      }
      const words = await readTiles(view);
      const base = words[0],
        background = words[words.length - 2];
      check(
        base > 0 && base !== previous && background > 0 && (background < base || background >= base + count),
        "history alias " + [count, base, previous, background]
      );
      for (let i = 0; i < 64 * 40; i++) {
        check(words[2 * i] === (i < count ? base + i : background), "wrong ID " + [count, i, base, words[2 * i]]);
        if (i < count) check(words[2 * i + 1] === 2, "wrong age " + [count, i, words[2 * i + 1]]);
      }
      previous = base;
    }
  }
  await checkLargeHit(view.device);
  pass.dispose();

  // Adaptive validation can share a world transform without sharing a
  // history ID. Check it on the same cutout field.
  const adaptive = createHybridPass(r, {
    shadows: false,
    aoSamples: 0,
    diffuseSamples: 1,
    reflectionSamples: 2,
    samplingCounters: true,
    raySampling: "adaptive",
    denoiser: "temporal",
  });
  for (let i = 0; i < 2; i++) {
    await next();
    adaptive.render(scene, camera);
    const s = adaptive.stats;
    check(s.active && s.radianceCache, "adaptive placement inactive " + JSON.stringify(s));
    check(s.motionUploadBytes === (i ? 0 : 34 * 64), "adaptive upload " + s.motionUploadBytes);
  }
  const counters = await adaptive.readSamplingCounters();
  check(
    counters &&
      counters.receivers > 0 &&
      counters.reflectionBypasses === counters.receivers &&
      counters.reflectionSamples === 0,
    "rough receivers traced extra reflections"
  );
  const words = await readTiles(view);
  check(words[0] > 0, "missing adaptive field");
  for (let i = 0; i < field.count; i++)
    check(words[2 * i] === words[0] + i && words[2 * i + 1] === 2, "adaptive history alias " + i);
  material.color.r = 0.4;
  await next();
  adaptive.render(scene, camera);
  const edited = await readTiles(view);
  for (let i = 0; i < field.count; i++)
    check(edited[2 * i] !== words[2 * i] && edited[2 * i + 1] === 1, "stale shared color " + i);
  material.roughness = 0.25;
  await next();
  adaptive.render(scene, camera);
  const glossy = await adaptive.readSamplingCounters();
  check(
    glossy && glossy.reflectionSamples > 0 && glossy.reflectionBypasses < glossy.receivers,
    "glossy receivers kept a stale reflection bypass"
  );
  adaptive.dispose();
  r.dispose();
  console.log("placed history checks passed");
  __native.sys.exit(0);
}
main().catch(e => {
  console.error(String(e), e.stack);
  __native.sys.exit(1);
});
