// Every light that reaches a point must be in the grid cell of that point.
// Compare the lights a cell lists with a loop over the whole list.
import * as T from "three/webgpu";
import { RenderGraph } from "../../packages/three/src/hybrid/graph/graph.ts";
import { lightWalkWGSL } from "../../packages/three/src/hybrid/lights/light-grid.ts";
import { lightListsWGSL, MaterialLights } from "../../packages/three/src/hybrid/lights/lights.ts";
import { Shader } from "../../packages/three/src/hybrid/graph/shader.ts";
import { ViewParams } from "../../packages/three/src/hybrid/view/view.ts";
import { localFalloff } from "../../packages/three/src/hybrid/materials/volumes.ts";

declare const __threertGpuCanvas: HTMLCanvasElement;
declare const __native: { sys: { exit(code: number): void } };

const points = 1 << 16;
const checkGrid = new Shader("light grid check", /* wgsl */ `
${lightListsWGSL}
${localFalloff}
${lightWalkWGSL(true)}
@group(0) var<storage, read> points: array<vec4f>;
// The share of the light that the cell leaves out, the lights it lists, the
// lights that arrive, and whether the order is wrong or a sky light is missing.
@group(0) var<storage, read_write> results: array<vec4f>;

@compute @workgroup_size(64) fn check(@builtin(global_invocation_id) id: vec3u) {
  let p = points[id.x].xyz;
  let list = u32(points[id.x].w);
  let count = u32(listedVector(list, 0u).w);
  var walk = walkLights(count, lightCell(list, p));
  var next = nextLight(&walk);
  var missed = 0.0;
  var total = 0.0;
  var listed = 0.0;
  var arriving = 0.0;
  var wrong = 0.0;
  for (var i = 0u; i < count; i++) {
    let light = listedLight(list + 1u + i);
    let kind = listedSource(light).w;
    let delta = light.source.xyz - p;
    let dist = max(length(delta), 0.0001);
    let found = next == i;
    if (found) { listed += 1.0; next = nextLight(&walk); }
    if (kind != 1.0) {
      if (!found) { wrong = 1.0; }
      continue;
    }
    let amount = localAttenuation(light.falloff, dist, dot(delta / dist, light.spot.xyz));
    if (amount > 0.0 && !found && all(light.energy.rgb == vec3f(0))) { wrong = 1.0; }
    let energy = amount * max(light.energy.r, max(light.energy.g, light.energy.b));
    arriving += f32(energy > 0.0);
    total += energy;
    if (!found) { missed += energy; }
  }
  if (next != NO_LIGHT) { wrong = 1.0; }
  results[id.x] = vec4f(missed / max(total, 1e-30), listed, arriving, wrong);
}`).kernel("check");

let seed = 7;
const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
const spread = (size: number) => size * (random() - 0.5);

type Scene = { name: string; count: number; size: number; range: (i: number) => number; eye: T.Vector3; center?: T.Vector3 };
function sceneLights({ count, size, range, center = new T.Vector3() }: Scene) {
  return Array.from({ length: count }, (_, i) => {
    const spot = i % 3 === 1;
    const light = i % 40 === 7 ? new T.DirectionalLight(0xffffff, 2) : i % 40 === 13 ? new T.HemisphereLight(0x8899aa, 0x221100)
      : spot ? new T.SpotLight(0xffffff, 1 + 50 * random(), range(i), 0.05 + 1.4 * random(), random(), 2)
      : new T.PointLight(0xffffff, i % 40 === 21 ? 0 : 1 + 50 * random(), range(i), 1 + random());
    light.position.set(spread(size), spread(size) * 0.2, spread(size)).add(center);
    if (light instanceof T.SpotLight) {
      light.target.position.set(spread(size), spread(size), spread(size)).add(center);
      light.target.updateMatrixWorld();
    }
    light.updateMatrixWorld();
    return light;
  });
}

async function check(device: GPUDevice, scene: Scene) {
  const lists = new MaterialLights();
  const camera = new T.PerspectiveCamera();
  camera.position.copy(scene.eye);
  camera.updateMatrixWorld();
  const params = ViewParams.create();
  lists.begin();
  lists.scene.push(...sceneLights(scene));
  lists.finishScene([], params, camera);
  lists.upload(device);

  const data = new Float32Array(points * 4);
  for (let i = 0; i < points; i++) {
    // Near the camera, over the scene and far outside it. A quarter of the
    // points lie on round coordinates, where cells meet.
    const size = [0.02, 0.3, 1, 20][i % 4]! * scene.size;
    const p = [spread(size), spread(size) * 0.3, spread(size)].map((v, k) => v + ((i % 4 < 2 ? scene.eye : scene.center)?.getComponent(k) ?? 0));
    data.set(i % 16 < 4 ? p.map(v => Math.round(v * 2) / 2) : p, 4 * i);
    data[4 * i + 3] = params.lightList;
  }
  const { STORAGE, COPY_DST, COPY_SRC, MAP_READ } = GPUBufferUsage;
  const input = device.createBuffer({ size: data.byteLength, usage: STORAGE | COPY_DST });
  const output = device.createBuffer({ size: data.byteLength, usage: STORAGE | COPY_SRC });
  const read = device.createBuffer({ size: data.byteLength, usage: MAP_READ | COPY_DST });
  device.queue.writeBuffer(input, 0, data);
  const encoder = device.createCommandEncoder(), graph = new RenderGraph(device);
  graph.beginRecording(0);
  lists.updateGrid(graph);
  graph.addDispatch(checkGrid, { points: input, results: graph.import("results", output),
    materialLights: graph.import("lights", lists.rows.buffer!) }, points / 64);
  graph.endRecordingAndExecute(encoder);
  encoder.copyBufferToBuffer(output, 0, read, 0, data.byteLength);
  device.queue.submit([encoder.finish()]);
  await read.mapAsync(GPUMapMode.READ);
  const results = new Float32Array(read.getMappedRange());
  let missed = 0, listed = 0, arriving = 0;
  for (let i = 0; i < points; i++) {
    const at = 4 * i;
    if (results[at + 3] !== 0) throw Error(`${scene.name}: wrong list at ${data.slice(at, at + 3).join(" ")}`);
    missed = Math.max(missed, results[at]!);
    if (i % 4 === 2) { listed += results[at + 1]!; arriving += results[at + 2]!; }
  }
  console.log(`${scene.name}: ${scene.count} lights, ${(listed * 4 / points).toFixed(1)} listed, ` +
    `${(arriving * 4 / points).toFixed(1)} arrive, at most ${(missed * 100).toFixed(3)}% left out`);
  if (!(missed <= 0.0101)) throw Error(`${scene.name}: ${missed} of the light is missing`);
  read.unmap();
  for (const buffer of [input, output, read, lists.rows.buffer!]) buffer.destroy();
}

async function main() {
  const renderer = new T.WebGPURenderer({ canvas: __threertGpuCanvas, antialias: false });
  await renderer.init();
  const { device } = renderer.backend as unknown as { device: GPUDevice };
  const street = (i: number) => 4 + i % 11;
  const scenes: Scene[] = [
    { name: "one light", count: 1, size: 10, range: () => 5, eye: new T.Vector3(1, 2, 3) },
    { name: "street", count: 100, size: 120, range: street, eye: new T.Vector3(3.7, 1.6, -8.2) },
    { name: "city", count: 700, size: 900, range: street, eye: new T.Vector3(-130, 40, 210) },
    { name: "far from the origin", count: 60, size: 40, range: street, eye: new T.Vector3(5003, 2, -7001), center: new T.Vector3(5000, 0, -7000) },
    { name: "seen from afar", count: 60, size: 40, range: street, eye: new T.Vector3(2000, 100, 2000) },
    { name: "without a range", count: 129, size: 200, range: () => 0, eye: new T.Vector3(0, 2, 0) },
    { name: "one huge range", count: 100, size: 120, range: i => i === 50 ? 1e6 : street(i), eye: new T.Vector3(3.7, 1.6, -8.2) },
    { name: "one far away", count: 100, size: 120, range: i => i === 50 ? Infinity : street(i), eye: new T.Vector3(-9e4, 5, 0) },
    { name: "mixed", count: 300, size: 200, range: i => i % 5 ? street(i) : 0, eye: new T.Vector3(20, 2, 0) },
  ];
  for (const scene of scenes) await check(device, scene);
  console.log("light grid checks passed");
  __native.sys.exit(0);
}
main().catch(error => {
  console.error("light grid check failed", error);
  __native.sys.exit(1);
});
