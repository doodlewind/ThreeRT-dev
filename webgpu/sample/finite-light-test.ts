// A black dielectric isolates the direct highlight from diffuse colour.
// Each pair has the same camera and light position. Only the radius changes.
import * as T from "three/webgpu";
import { diskWGSL } from "../../packages/three/src/hybrid/passes/hits/highlights.ts";
import { lights } from "three/tsl";
import { createHybridPass } from "@threert/three/hybrid";

declare const __threertGpuCanvas: HTMLCanvasElement;
declare const __THREERT_SHOT_DIR__: string;
declare const __native: { sys: { exit(code: number): void; shot(path: string): void } };
const next = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()));

// The two shoulders are equally far from the highlight. A circular
// approximation would give identical results at this grazing angle.
async function checkFootprint(device: GPUDevice) {
  const module = device.createShaderModule({ code: `
${diskWGSL}
@group(0) @binding(0) var<storage,read_write> weights: array<f32>;
@compute @workgroup_size(1) fn check() {
  let nh = sqrt(1.0 - 0.02*0.02);
  let nv = 0.1 * nh;
  weights[0] = diskSpecularWeight(0.01, 1.0, 0.1, 0.1, 1.0, 0.01);
  weights[1] = diskSpecularWeight(0.01, nh, 0.1, nv + 0.02*sqrt(0.99), 1.0, 0.01);
  weights[2] = diskSpecularWeight(0.01, nh, 0.1, nv, 1.0, 0.01);
  weights[3] = diskSpecularWeight(0.01, nh, 0.1, nv, 1.0, 0.0);
  weights[4] = diskSpecularWeight(1.0, nh, 0.1, nv, 1.0, 0.01);
}` });
  // Area quadrature of D(N.H) / D(N.H_center), 192 radial rings and
  // 1024 angles on a face-on uniform source. V.H_center = 0.1.
  const expected = [0.175425, 0.446000, 4.051455, 1, 1];
  const size = expected.length * 4;
  const result = device.createBuffer({ size, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC });
  const read = device.createBuffer({ size, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
  const pipeline = device.createComputePipeline({ layout: "auto", compute: { module, entryPoint: "check" } });
  const encoder = device.createCommandEncoder();
  const pass = encoder.beginComputePass();
  pass.setPipeline(pipeline);
  pass.setBindGroup(0, device.createBindGroup({
    layout: pipeline.getBindGroupLayout(0), entries: [{ binding: 0, resource: { buffer: result } }],
  }));
  pass.dispatchWorkgroups(1);
  pass.end();
  encoder.copyBufferToBuffer(result, 0, read, 0, size);
  device.queue.submit([encoder.finish()]);
  await read.mapAsync(GPUMapMode.READ);
  const values = new Float32Array(read.getMappedRange());
  expected.forEach((reference, i) => {
    if (!(Math.abs(values[i] / reference - 1) <= (i < 3 ? 0.02 : 0)))
      throw Error("projected highlight weight " + i + " was " + values[i]);
  });
  read.unmap();
  read.destroy();
  result.destroy();
}

async function main() {
  const renderer = new T.WebGPURenderer({ canvas: __threertGpuCanvas, antialias: false });
  renderer.setSize(innerWidth, innerHeight, false);
  await renderer.init();
  await checkFootprint((renderer.backend as unknown as { device: GPUDevice }).device);
  const scene = new T.Scene();
  const camera = new T.PerspectiveCamera(45, innerWidth / innerHeight, 0.1, 30);
  camera.position.z = 4;
  const plane = new T.PlaneGeometry(9, 6);
  const material = new T.MeshStandardMaterial({ color: 0, roughness: 0.2 });
  const receiver = new T.Mesh(plane, material);
  receiver.castShadow = receiver.receiveShadow = true;
  scene.add(receiver);
  let pass = createHybridPass(renderer, {
    finiteLightSpecular: true, lightRadius: 0, denoiser: "off", upscaler: "off", rayScale: 1, shadows: true, shadowSamples: 1,
    reflectionSamples: 0, diffuseSamples: 0, aoSamples: 0,
  });
  async function draw(name: string) {
    await next();
    pass.render(scene, camera);
    if (!pass.stats.active) throw Error("No active hybrid pass " + pass.stats.rasterReason);
    __native.sys.shot(__THREERT_SHOT_DIR__ + "/disk-" + name + ".png");
  }
  const control = new T.PointLight(0x00ff00, 3);
  control.position.copy(camera.position);
  scene.add(control);
  for (const light of [new T.PointLight(0xff0000, 5), new T.SpotLight(0xff0000, 5)]) {
    const kind = light instanceof T.SpotLight ? "spot" : "point";
    light.position.set(0, 0, 4);
    light.castShadow = true;
    light.userData.radius = 0;
    scene.add(light);
    await draw(kind + "-zero");
    light.userData.radius = 0.48;
    await draw(kind + "-wide");
    delete light.userData.radius;
    await draw(kind + "-removed");
    scene.remove(light);
  }
  await next();
  pass.dispose();

  // A separate clearcoat lobe and a receiver behind the camera exercise
  // the material and ray versions of the distribution independently.
  const coat = new T.MeshPhysicalMaterial({ color: 0, roughness: 1, specularIntensity: 0,
    clearcoat: 1, clearcoatRoughness: 0.2 });
  const light = new T.PointLight(0xff0000, 5);
  light.position.copy(camera.position);
  scene.remove(control);
  scene.add(light);
  receiver.material = coat;
  pass = createHybridPass(renderer, { finiteLightSpecular: true, lightRadius: 0, denoiser: "off",
    rayScale: 1, shadows: false, reflectionSamples: 4, diffuseSamples: 0, aoSamples: 0, reflectionMode: "hardware" });
  async function pair(name: string) {
    light.userData.radius = 0;
    await draw(name + "-zero");
    light.userData.radius = 0.48;
    await draw(name + "-wide");
  }
  await pair("coat");
  pass.setDirectSpecularVisible(false);
  await draw("coat-hidden");
  pass.setDirectSpecularVisible(true);
  await draw("coat-restored");
  const mirror = new T.MeshStandardNodeMaterial({ metalness: 1, roughness: 0 });
  mirror.lightsNode = lights([]);
  const panel = new T.Mesh(plane, mirror);
  scene.add(panel);
  receiver.rotation.y = Math.PI;
  receiver.position.z = 5;
  light.position.z = 1;
  await pair("mirror-coat");
  receiver.material = material;
  await pair("mirror-base");
  pass.setDirectSpecularVisible(false);
  await draw("mirror-base-hidden");
  await next();
  pass.dispose();

  // No finite radius option. The red diffuse lobe must survive toggling
  // the white direct highlight, without changing the material.
  pass = createHybridPass(renderer, { denoiser: "off", upscaler: "off", rayScale: 1,
    shadows: true, shadowSamples: 1, reflectionSamples: 0, diffuseSamples: 0, aoSamples: 0 });
  scene.remove(panel);
  receiver.rotation.y = 0;
  receiver.position.z = 0;
  material.color.setRGB(1, 0, 0);
  light.color.setRGB(1, 1, 1);
  light.position.copy(camera.position);
  light.castShadow = true;
  await draw("base-lit");
  pass.setDirectSpecularVisible(false);
  await draw("base-hidden");
  pass.setDirectSpecularVisible(true);
  await draw("base-restored");
  await next();
  pass.dispose();
  mirror.dispose();
  coat.dispose();
  material.dispose();
  plane.dispose();
  renderer.dispose();
  console.log("finite light checks passed");
  __native.sys.exit(0);
}
main().catch(error => { console.error(String(error), error.stack); __native.sys.exit(1); });
