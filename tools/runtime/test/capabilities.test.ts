import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  createThreeRTRuntime,
  type RendererPlugin,
} from "../../../runtime/js/core/capabilities.ts";

function makePlugin(
  id: string,
  paradigm: "path-tracing" | "raster",
  priority: number,
  features: string[],
): RendererPlugin<{ id: string; options?: Record<string, unknown> }> {
  return {
    descriptor: {
      id,
      paradigm,
      priority,
      features,
      installed: true,
    },
    create(options) {
      return { id, options };
    },
  };
}

describe("ThreeRT capability negotiation & plugin registries", () => {
  it("auto-selects the highest-priority installed renderer on an RT-capable Mac", () => {
    const rt = createThreeRTRuntime("macos");
    rt.registerRenderer(makePlugin("webgpu", "raster", 80, ["tsl", "compute", "npr", "custom-postfx"]));
    rt.registerRenderer(makePlugin("path", "path-tracing", 100, ["hw-rt", "metalfx", "oidn", "physical-gi"]));

    const resolved = rt.resolveRenderer();
    assert.equal(resolved.descriptor.id, "path");
    assert.equal(resolved.matchedBy, "auto");
    assert.deepEqual(rt.capabilities.installedRenderers, ["path", "webgpu"]);
  });

  it("lets NPR / toon apps explicitly choose rasterization even when path tracing is installed", () => {
    const rt = createThreeRTRuntime("macos");
    rt.registerRenderer(makePlugin("path", "path-tracing", 100, ["hw-rt", "metalfx", "oidn"]));
    rt.registerRenderer(makePlugin("webgpu", "raster", 80, ["tsl", "compute", "npr", "custom-postfx"]));

    const byParadigm = rt.resolveRenderer({ paradigm: "raster" });
    assert.equal(byParadigm.descriptor.id, "webgpu");
    assert.equal(byParadigm.matchedBy, "paradigm");

    const byFeatures = rt.resolveRenderer({
      paradigm: "raster",
      requiredFeatures: ["npr", "custom-postfx"],
    });
    assert.equal(byFeatures.descriptor.id, "webgpu");
  });

  it("keeps lean ~10 MB webgpu-only builds self-consistent with unbundled path schema metadata", () => {
    const rt = createThreeRTRuntime("macos");
    // Unbundled `path` advertised strictly as metadata (installed: false, 0 bytes linked).
    rt.advertiseRenderer({
      id: "path",
      paradigm: "path-tracing",
      priority: 100,
      features: ["hw-rt", "metalfx", "oidn"],
      installed: false,
      bundleId: "threert-path",
    });
    rt.registerRenderer(makePlugin("webgpu", "raster", 80, ["tsl", "compute", "npr"]));

    // Default auto selects the installed lean webgpu renderer.
    assert.equal(rt.resolveRenderer().descriptor.id, "webgpu");

    // Photoreal app preferring path -> webgpu seamlessly resolves to webgpu.
    const fallbackChain = rt.resolveRenderer({ prefer: ["path", "webgpu", "rsx"] });
    assert.equal(fallbackChain.descriptor.id, "webgpu");
    assert.equal(fallbackChain.matchedBy, "prefer");

    // Strict path-tracing request surfaces the unbundled candidate id cleanly.
    assert.throws(
      () => rt.resolveRenderer({ paradigm: "path-tracing", fallback: "throw" }),
      /threert-path/,
    );

    // Capabilities snapshot lists both descriptors while distinguishing installed vs unbundled.
    assert.deepEqual(rt.capabilities.installedRenderers, ["webgpu"]);
    assert.deepEqual(
      rt.capabilities.renderers.map((r) => [r.id, r.installed]),
      [
        ["path", false],
        ["webgpu", true],
      ],
    );
  });

  it("says how files reach the GPU: through script alone, unless the host tells", () => {
    const rt = createThreeRTRuntime("windows");
    assert.deepEqual(rt.capabilities.streaming, []);
    rt.setStreamingFeatures(["direct"]);
    assert.deepEqual(rt.capabilities.streaming, ["direct"]);
  });

  it("resolves console backends (PS3 RSX / 3DS PICA) through the same preference schema", () => {
    const ps3Rt = createThreeRTRuntime("ps3");
    ps3Rt.setComputeCapabilities({ backend: "cell-spu", workers: 6 });
    ps3Rt.registerRenderer(
      makePlugin("rsx", "raster", 50, ["fp16-hdr", "bayer-lod", "spu-mlaa", "slab-stream", "npr"]),
    );
    assert.equal(ps3Rt.capabilities.compute.backend, "cell-spu");
    assert.equal(ps3Rt.capabilities.compute.workers, 6);
    assert.equal(ps3Rt.resolveRenderer({ prefer: ["path", "webgpu", "rsx"] }).descriptor.id, "rsx");

    const n3dsRt = createThreeRTRuntime("3ds");
    n3dsRt.registerRenderer(makePlugin("pica", "raster", 30, ["stereo-3d", "npr"]));
    assert.equal(
      n3dsRt.resolveRenderer({ requiredFeatures: ["stereo-3d"], fallback: "throw" }).descriptor.id,
      "pica",
    );
  });

  it("dispatches generic compute kernels to native SPU/WebGPU plugins with transparent JS fallback", () => {
    const rt = createThreeRTRuntime("ps3");
    const out = new Float32Array(16);

    // Without a native kernel registered, falls back cleanly to portable JS.
    const fbRes = rt.compute.dispatch(
      "demo.traffic",
      { writeBuffers: { matrices: out }, count: 240 },
      (job) => {
        out[0] = 42;
        return job.count;
      },
    );
    assert.equal(fbRes.backend, "js-fallback");
    assert.equal(fbRes.dispatched, 240);
    assert.equal(out[0], 42);

    // Register a PS3 6-SPU native kernel plugin without modifying any core renderer code.
    rt.compute.register({
      id: "demo.traffic",
      backend: "cell-spu",
      priority: 100,
      run(job) {
        out[0] = 99;
        return { backend: "cell-spu", dispatched: job.count, elapsedMs: 0.18 };
      },
    });
    const spuRes = rt.compute.dispatch(
      "demo.traffic",
      { writeBuffers: { matrices: out }, count: 240 },
      () => 0,
    );
    assert.equal(spuRes.backend, "cell-spu");
    assert.equal(spuRes.dispatched, 240);
    assert.equal(out[0], 99);
  });

  it("filters render extensions by slot and target renderer without polluting core", () => {
    const rt = createThreeRTRuntime("ps3");
    rt.extensions.register({
      id: "tokyo.heightfield-shadow",
      slot: "shadow",
      targetRenderers: ["rsx", "gxm"],
      hooks: { shadowSoftMeters: 3.2 },
    });
    rt.extensions.register({
      id: "universal.stats-overlay",
      slot: "postfx",
      hooks: { enabled: true },
    });

    assert.deepEqual(
      rt.extensions.list("shadow", "rsx").map((e) => e.id),
      ["tokyo.heightfield-shadow"],
    );
    assert.deepEqual(rt.extensions.list("shadow", "path"), []);
    assert.deepEqual(
      rt.extensions.list("postfx", "webgpu").map((e) => e.id),
      ["universal.stats-overlay"],
    );
  });
});
