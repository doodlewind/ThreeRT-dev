/// <reference types="@webgpu/types" />
import assert from "node:assert/strict";
import test from "node:test";
import { Access, RenderGraph } from "../src/hybrid/graph/graph.ts";
import { Shader } from "../src/hybrid/graph/shader.ts";

Object.assign(globalThis, {
  GPUTextureUsage: { COPY_SRC: 1, COPY_DST: 2, TEXTURE_BINDING: 4, STORAGE_BINDING: 8, RENDER_ATTACHMENT: 16 },
  GPUShaderStage: { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 },
});

function fixture() {
  const log: string[] = [], textures: { label: string; usage: number; alive: boolean }[] = [];
  const formats: GPUTextureFormat[][] = [], layouts: GPUBindGroupLayoutEntry[][] = [], shaders: string[] = [];
  let groups = 0;
  const device = {
    createTexture({ label, usage }: GPUTextureDescriptor) {
      const texture = { label: label!, usage, alive: true, createView: () => ({}), destroy() { texture.alive = false; } };
      textures.push(texture);
      return texture;
    },
    createBindGroupLayout({ entries }: GPUBindGroupLayoutDescriptor) { layouts.push([...entries]); return {}; },
    createPipelineLayout: () => ({}),
    createShaderModule({ code }: GPUShaderModuleDescriptor) { shaders.push(code); return {}; },
    createComputePipeline: () => ({}),
    createRenderPipeline({ fragment }: GPURenderPipelineDescriptor) { formats.push([...fragment!.targets].map(t => t!.format)); return {}; },
    createBindGroup: () => { groups++; return {}; },
    createCommandEncoder: () => encoder,
    queue: { submit() { log.push("submit"); } },
  } as unknown as GPUDevice;
  const encoder = {
    finish() {},
    beginComputePass({ label }: GPUComputePassDescriptor) {
      log.push(label!);
      return { setPipeline() {}, setBindGroup() {}, dispatchWorkgroups() {}, end() {} };
    },
    beginRenderPass({ label, colorAttachments }: GPURenderPassDescriptor) {
      log.push([label, ...[...colorAttachments].map(a => a!.loadOp)].join(" "));
      return { setPipeline() {}, setBindGroup() {}, draw() {}, end() {} };
    },
  } as unknown as GPUCommandEncoder;
  return { device, encoder, log, textures, layouts, formats, shaders, groups: () => groups, graph: new RenderGraph(device) };
}
const external = () => ({ createView: () => ({}) }) as unknown as GPUTexture;
const size = { width: 8, height: 8, format: "rgba16float" } as const;

test("only the passes that something outside the graph depends on run", () => {
  const { graph, log } = fixture();
  graph.beginRecording(1);
  const out = graph.import("out", external());
  const used = graph.createTexture({ ...size, name: "used" }), unused = graph.createTexture({ ...size, name: "unused" });
  const pass = (name: string) => graph.addComputePass(name).setRenderFunc(() => {});
  pass("used").useTexture(used, Access.writeAll);
  pass("unused").useTexture(unused, Access.writeAll);
  pass("after unused").useTexture(unused).useTexture(graph.createTexture({ ...size, name: "end" }), Access.writeAll);
  pass("visible").useTexture(used).useTexture(out, Access.write);
  graph.addUnsafePass("hidden effect").allowPassCulling(false).setRenderFunc(() => { log.push("hidden effect"); });
  graph.endRecordingAndExecute();
  assert.deepEqual(log, ["used", "visible", "hidden effect", "submit"]);
});

test("a pass that submits its own commands comes after those that were recorded before it", () => {
  const { graph, log } = fixture(), out = external();
  const pass = (name: string) => graph.addComputePass(name).useTexture(graph.import("out", out), Access.write).setRenderFunc(() => {});
  const draw = (name: string) => graph.addExternalPass(name, () => { log.push(name); });
  graph.beginRecording(1);
  draw("ray scene");
  pass("rays");
  pass("filter");
  draw("picture");
  draw("interface");
  pass("upscaler");
  graph.endRecordingAndExecute();
  assert.deepEqual(log, ["ray scene", "rays", "filter", "submit", "picture", "interface", "upscaler", "submit"]);
  // A draw that fails ends the recording, and the next one works.
  log.length = 0;
  graph.beginRecording(2);
  pass("rays");
  graph.addExternalPass("broken", () => { throw new Error("lost"); });
  pass("filter");
  assert.throws(() => graph.endRecordingAndExecute(), /lost/);
  graph.beginRecording(3);
  pass("rays");
  graph.endRecordingAndExecute();
  assert.deepEqual(log, ["rays", "submit", "rays", "submit"]);
});

test("what a partial write keeps counts only if its result does", () => {
  const { graph, log } = fixture();
  for (const read of [false, true]) {
    log.length = 0;
    graph.beginRecording(1);
    const out = graph.import("out", external()), map = graph.createTexture({ ...size, name: "map" });
    const pass = (name: string) => graph.addComputePass(name).setRenderFunc(() => {});
    pass("first half").useTexture(map, Access.write);
    // It has to run for its other output.
    pass("second half").useTexture(map, Access.write).useTexture(out, Access.write);
    if (read) pass("reader").useTexture(map).useTexture(out, Access.write);
    graph.endRecordingAndExecute();
    assert.deepEqual(log, read ? ["first half", "second half", "reader", "submit"] : ["second half", "submit"]);
  }
});

test("textures share memory once their last reader has run, and stay the same from frame to frame", () => {
  const { graph, textures, device } = fixture();
  const seen: (GPUTexture | undefined)[][] = [];
  const out = external();
  const record = (frame: number) => {
    const now: (GPUTexture | undefined)[] = [];
    graph.beginRecording(frame);
    const [a, b, c] = ["a", "b", "c"].map(name => graph.createTexture({ ...size, name }));
    graph.addComputePass("a").useTexture(a, Access.writeAll).setRenderFunc(() => { now.push(a.resource); });
    graph.addComputePass("b").useTexture(a).useTexture(b, Access.writeAll).setRenderFunc(() => { now.push(b.resource); });
    graph.addComputePass("c").useTexture(b).useTexture(c, Access.writeAll).setRenderFunc(() => { now.push(c.resource); });
    graph.addComputePass("out").useTexture(c).useTexture(graph.import("out", out), Access.write).setRenderFunc(() => {});
    graph.endRecordingAndExecute();
    assert.equal(a.resource, undefined);
    seen.push(now);
  };
  record(1);
  record(2);
  record(3);
  assert.equal(textures.length, 2);
  assert.equal(seen[0][0], seen[0][2]);
  assert.notEqual(seen[0][0], seen[0][1]);
  assert.deepEqual(seen[2].map(t => textures.indexOf(t as never)), seen[1].map(t => textures.indexOf(t as never)));
  assert.equal(textures[0].usage, 4 | 8);
  for (const frame of [13, 14]) {
    graph.beginRecording(frame);
    graph.endRecordingAndExecute();
    assert.equal(textures.some(t => t.alive), frame === 13);
  }
  assert.ok(device);
});

test("a kernel takes only the resources that its functions reach, and binds again only for other ones", () => {
  const { graph, shaders, layouts, groups, log } = fixture();
  const kernel = new Shader("reduce", `
@group(0) var depth: texture_depth_2d;
@group(0) var picture: texture_storage_2d<rgba16float, write>;
@group(0) var<storage, read> unused: array<u32>;
@group(0) var<storage, read_write> ranges: array<vec2f>;
fn other() { let x = unused[0]; }
fn nearest() -> f32 { return textureLoad(depth, vec2u(), 0); }
@compute @workgroup_size(8, 8) fn main() { ranges[0].x = nearest(); textureStore(picture, vec2u(), vec4f()); }`).kernel("main");
  const depth = external(), sides = [external(), external()], ranges = {} as GPUBuffer;
  const run = (frame: number) => {
    graph.beginRecording(frame);
    graph.addDispatch(kernel, {
      depth: graph.import("depth", depth), picture: graph.import("picture", sides[frame & 1]), ranges: graph.import("ranges", ranges),
    }, 1);
    graph.endRecordingAndExecute();
  };
  for (let frame = 0; frame < 6; frame++) run(frame);
  assert.equal(log.length, 12);
  assert.equal(groups(), 2);
  assert.equal(shaders.length, 1);
  assert.deepEqual([...shaders[0].matchAll(/@group.*/g)].map(String), [
    "@group(0) @binding(0) var depth: texture_depth_2d;",
    "@group(0) @binding(1) var picture: texture_storage_2d<rgba16float, write>;",
    "@group(0) @binding(2) var<storage, read> unused: array<u32>;",
    "@group(0) @binding(3) var<storage, read_write> ranges: array<vec2f>;",
  ]);
  assert.deepEqual(layouts, [[
    { binding: 0, visibility: 4, texture: { sampleType: "depth" } },
    { binding: 1, visibility: 4, storageTexture: { format: "rgba16float" } },
    { binding: 3, visibility: 4, buffer: { type: "storage" } },
  ]]);
});

test("a full-screen draw replaces its targets, and a raster pass can also keep them", () => {
  const { graph, log, textures, layouts, formats } = fixture();
  const shader = new Shader("resolve", `
@group(0) var image: texture_2d<f32>;
@group(0) var linear: sampler;
@vertex fn corner(@builtin(vertex_index) i: u32) -> @builtin(position) vec4f { return vec4f(); }
@fragment fn motion() -> @location(0) vec4f { return textureLoad(image, vec2u(), 0); }
@fragment fn blend() -> @location(0) vec4f { return textureSample(image, linear, vec2f()); }`);
  const linear = {} as GPUSampler, blend = shader.blit("corner", "blend", ["rgba8unorm", "r32float"]);
  graph.beginRecording(1);
  const motion = graph.createTexture({ ...size, name: "motion" }), out = graph.import("out", external());
  graph.addBlit(shader.blit("corner", "motion", ["rgba16float"], "motion"), { image: graph.import("in", external()) }, motion);
  graph.addBlit(blend, { image: motion, linear }, out, graph.import("depth", external()));
  graph.addRasterPass("lines").setRenderAttachment(out, 0).setRenderFunc(({ raster }) => raster.draw(2));
  graph.endRecordingAndExecute();
  assert.deepEqual(log, ["motion clear", "resolve clear clear", "lines load", "submit"]);
  assert.deepEqual(formats, [["rgba16float"], ["rgba8unorm", "r32float"]]);
  assert.deepEqual(textures.map(({ usage }) => usage), [4 | 16]);
  assert.deepEqual(layouts, [
    [{ binding: 0, visibility: 2, texture: { sampleType: "unfilterable-float" } }],
    [{ binding: 0, visibility: 2, texture: { sampleType: "float" } }, { binding: 1, visibility: 2, sampler: {} }],
  ]);
  assert.equal(shader.blit("corner", "blend", ["rgba8unorm", "r32float"]), blend);
  assert.notEqual(shader.blit("corner", "blend", ["rgba16float"]), blend);
  graph.beginRecording(2);
  assert.throws(() => graph.addComputePass("rays").setRenderAttachment(graph.import("out", external()), 0), /"rays" is not a raster pass/);
});

test("a pipeline is compiled once, and a late one does not replace the one in use", async () => {
  const { device } = fixture(), made: ((pipeline: GPUComputePipeline) => void)[] = [];
  device.createComputePipelineAsync = () => new Promise(resolve => made.push(resolve));
  const kernel = new Shader("late", "@compute @workgroup_size(1) fn main() {}").kernel("main");
  const jobs = [kernel.compileAsync(device), kernel.compileAsync(device)];
  const now = kernel.pipeline(device);
  await Promise.resolve();
  assert.equal(made.length, 1);
  made[0]({} as GPUComputePipeline);
  await Promise.all(jobs);
  assert.equal(kernel.pipeline(device), now);
  await kernel.compileAsync(device);
  assert.equal(made.length, 1);
});

test("a name counts as a resource only where nothing hides it", () => {
  const shader = new Shader("names", `
@group(0) var<storage, read> cells: array<u32>;
@group(0) var<storage, read> lights: array<u32>;
@group(0) var<uniform> params: vec4u;
@group(0) var<storage, read> notes: array<u32>;
struct Table { notes: u32 }
fn hidden(cells: u32) -> u32 { return cells; }
fn local() -> u32 { let lights = lights[0]; return lights; }
fn block() -> u32 { { let params = 1u; } return params.x; }
/* notes[0] */ fn member(table: Table) -> u32 { return table.notes; } // notes[1]
@compute @workgroup_size(1) fn a() { _ = hidden(1u) + member(Table()); }
@compute @workgroup_size(1) fn b() { _ = local(); }
@compute @workgroup_size(1) fn c() { _ = block(); }
@compute @workgroup_size(1) fn d() { let local = 1u; _ = local; }`);
  const names = (entry: string) => shader.kernel(entry).bindings.map(({ name }) => name);
  assert.deepEqual(["a", "b", "c", "d"].map(names), [[], ["lights"], ["params"], []]);
});

test("a texture needs a format that filters only for a kernel that samples it", () => {
  const shader = new Shader("types", `
@group(0) var image: texture_2d<f32>;
@group(0) var layers: texture_2d_array<f32>;
@group(0) var ids: texture_2d<u32>;
@group(0) var linear: sampler;
@compute @workgroup_size(1) fn load() { _ = textureLoad(image, vec2u() % textureDimensions(image), 0) + textureLoad(layers, vec2u(), 0, 0); _ = textureLoad(ids, vec2u(), 0); }
@compute @workgroup_size(1) fn sample() { _ = textureSampleLevel(image, linear, vec2f(), 0.0); }`);
  const layouts = (entry: string) => shader.kernel(entry).bindings.map(({ layout }) => layout);
  assert.deepEqual(layouts("load"), [
    { texture: { sampleType: "unfilterable-float" } },
    { texture: { sampleType: "unfilterable-float", viewDimension: "2d-array" } },
    { texture: { sampleType: "uint" } },
  ]);
  assert.deepEqual(layouts("sample"), [{ texture: { sampleType: "float" } }, { sampler: {} }]);
});

test("a table has a group of its own, which is made again for another list", () => {
  const { graph, encoder, layouts, shaders, groups } = fixture(), set: number[] = [];
  const kernel = new Shader("tables", `
@group(0) var<uniform> count: u32;
@group(1) var images: binding_array<texture_2d<f32>, 64>;
@group(1) var filters: binding_array<sampler, 8>;
@group(0) var<storage, read_write> sums: array<vec4f>;
@compute @workgroup_size(1) fn main() { sums[0] = textureSampleLevel(images[count], filters[0], vec2f(), 0.0); }`).kernel("main");
  const begin = encoder.beginComputePass.bind(encoder);
  encoder.beginComputePass = descriptor => Object.assign(begin(descriptor), { setBindGroup: (i: number) => { set.push(i); } });
  const count = {} as GPUBuffer, sums = {} as GPUBuffer, filters = [{} as GPUSampler];
  const frame = (images: GPUTexture[]) => {
    graph.beginRecording(1);
    graph.addDispatch(kernel, { count, images, filters, sums: graph.import("sums", sums) }, 1);
    graph.endRecordingAndExecute();
    return groups();
  };
  const images = [external(), external()];
  assert.equal(frame(images), 2);
  assert.equal(frame(images), 2);
  assert.equal(frame([...images]), 4);
  assert.deepEqual(set, [0, 1, 0, 1, 0, 1]);
  assert.deepEqual(layouts.map(entries => entries.map(({ visibility, ...rest }) => rest)), [
    [{ binding: 0, buffer: { type: "uniform" } }, { binding: 1, buffer: { type: "storage" } }],
    [{ binding: 0, texture: { sampleType: "float" }, count: 64 }, { binding: 1, sampler: {}, count: 8 }],
  ]);
  assert.match(shaders[0], /^enable wgpu_binding_array;/);
  assert.match(shaders[0], /@group\(1\) @binding\(1\) var filters: binding_array<sampler, 8>;/);
});

test("mistakes name the pass and the resource, and the next recording works", () => {
  const { graph, log, textures } = fixture();
  graph.beginRecording(1);
  const old = graph.createTexture({ ...size, name: "rays" });
  assert.throws(() => graph.addComputePass("filter").useTexture(old), /"filter" reads what no pass has written, "rays"/);
  assert.throws(() => graph.addComputePass("twice").useTexture(old, Access.write).useTexture(old, Access.write), /"twice" writes twice to "rays"/);
  assert.throws(() => graph.endRecordingAndExecute(), /has no function/);
  const shader = new Shader("blur", "@group(0) var image: texture_2d<f32>;\n@compute @workgroup_size(1) fn main() { _ = textureLoad(image, vec2u(), 0); }");
  assert.throws(() => graph.addDispatch(shader.kernel("main"), { picture: old }, 1), /"blur" has no resource for "image"/);
  assert.throws(() => shader.kernel("mian"), /"blur" has no entry point "mian"/);
  assert.throws(() => new Shader("copy", "@group(0) var a: sampler;\n@group(0) var a: sampler;"), /"copy" declares "a" twice/);
  graph.beginRecording(1);
  assert.throws(() => graph.addComputePass("late").useTexture(old, Access.write), /"late" uses a resource of an earlier recording, "rays"/);
  graph.beginRecording(1);
  graph.addComputePass("fails").allowPassCulling(false).useTexture(graph.createTexture({ ...size, name: "rays" }), Access.writeAll)
    .setRenderFunc(() => { throw new Error("lost"); });
  assert.throws(() => graph.endRecordingAndExecute(), /lost/);
  graph.beginRecording(2);
  log.length = 0;
  graph.addComputePass("works").allowPassCulling(false).useTexture(graph.createTexture({ ...size, name: "rays" }), Access.writeAll).setRenderFunc(() => {});
  graph.endRecordingAndExecute();
  assert.deepEqual(log, ["works", "submit"]);
  assert.equal(textures.length, 1);
});

test("a texture of the graph can be copied", () => {
  const { graph, encoder, textures } = fixture(), copies: string[] = [];
  Object.assign(encoder, { copyTextureToTexture: (from: { texture: { label: string } }, to: { texture: { label: string } }) =>
    copies.push(`${from.texture.label} to ${to.texture.label}`) });
  graph.beginRecording(1);
  const now = graph.createTexture({ ...size, name: "now" }), before = graph.createTexture({ ...size, name: "before" });
  graph.addComputePass("write").useTexture(now, Access.writeAll).setRenderFunc(() => {});
  graph.addTextureCopy(now, before);
  graph.addComputePass("read").useTexture(before).useTexture(graph.import("out", external()), Access.write).setRenderFunc(() => {});
  graph.endRecordingAndExecute();
  assert.deepEqual(copies, ["now to before"]);
  assert.deepEqual(textures.map(({ label, usage }) => [label, usage]), [
    ["now", GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.COPY_SRC],
    ["before", GPUTextureUsage.COPY_DST | GPUTextureUsage.TEXTURE_BINDING],
  ]);
});
