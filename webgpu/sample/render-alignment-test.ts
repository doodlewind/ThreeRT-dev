import * as T from "three/webgpu";
import {
  Fn,
  attribute,
  cameraViewMatrix,
  fwidth,
  instanceIndex,
  lights,
  positionLocal,
  positionWorld,
  screenSize,
  storage,
  texture,
  texture3D,
  uniform,
  uniformArray,
  uv,
  vec3,
  vec4,
} from "three/tsl";
import { enableHybridRayTracing } from "@threert/three/hybrid";

declare const __threertGpuCanvas: HTMLCanvasElement;
declare const __THREERT_SHOT_DIR__: string;
declare const __native: { sys: { shot(file: string): void; exit(code: number): void } };
const next = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
function check(ok: unknown, why: string) {
  if (!ok) throw Error(why);
}

class Field extends T.Light {
  map = new T.DataTexture(new Uint8Array([255, 0, 0, 255]), 1, 1);
  strength = uniform(0);
}
class FieldNode extends T.AnalyticLightNode<Field> {
  override setup(builder: T.NodeBuilder) {
    const light = this.light!;
    const uv = positionWorld.xy.mul(0.1).add(0.5);
    const ctx = builder.context as unknown as { irradiance: T.Node<"vec3"> };
    ctx.irradiance.addAssign(texture(light.map, uv).rgb.mul(light.strength));
    return null;
  }
}
class Fill extends T.Light {
  gain = uniform(0);
}
class FillNode extends T.AnalyticLightNode<Fill> {
  override setup(builder: T.NodeBuilder) {
    const dir = cameraViewMatrix.transformDirection(vec3(0, 0, -1));
    const data = { lightColor: vec3(0, this.light!.gain, 0), lightDirection: dir };
    (builder as T.NodeBuilder & { lightsNode: T.LightsNode }).lightsNode.setupDirectLight(builder, this, data);
    return null;
  }
}

async function main() {
  Field.registerNode(FieldNode);
  Fill.registerNode(FillNode);
  const r = new T.WebGPURenderer({ canvas: __threertGpuCanvas, antialias: false });
  r.setSize(innerWidth, innerHeight, false);
  await r.init();
  const camera = new T.OrthographicCamera(-3, 3, 2, -2, 0.1, 20);
  camera.position.z = 2;
  const scene = new T.Scene();
  const background = (scene.backgroundNode = vec4(0, 0, 0, 1));
  const field = new Field(),
    fill = new Fill();
  field.map.needsUpdate = true;
  scene.add(field, fill);
  const mirrorMaterial = new T.MeshStandardNodeMaterial({ metalness: 1, roughness: 0.025 });
  mirrorMaterial.lightsNode = lights([]);
  const mirror = new T.Mesh(new T.PlaneGeometry(8, 6), mirrorMaterial);
  scene.add(mirror);
  const geometry = new T.PlaneGeometry(1.8, 3);
  const panels = [-2, 0, 2].map(x => {
    const m = new T.MeshStandardNodeMaterial({ roughness: 1 });
    const o = new T.Mesh(geometry, m);
    o.position.set(x, 0, 4);
    o.rotation.y = Math.PI;
    scene.add(o);
    return o;
  });
  panels[0].material.lightsNode = lights([field]);
  panels[1].material.lightsNode = lights([fill]);
  // Exceed the old eight vec4 slots. Changing the last uniform must
  // affect this panel only, without overwriting its neighbors or maps.
  const weights = Array.from({ length: 17 }, () => uniform(new T.Vector3(0.015, 0.015, 0.015)));
  panels[2].material.colorNode = weights.reduce<T.Node<"vec3">>((sum, x) => sum.add(x), vec3(0));
  let before = 0,
    after = 0,
    objectBefore = 0,
    objectAfter = 0;
  scene.onBeforeRender = () => before++;
  scene.onAfterRender = () => after++;
  mirror.onBeforeRender = (_r, _s, _c, _g, m) => {
    check(m === mirror.material, "private normal material reached the app");
    objectBefore++;
  };
  mirror.onAfterRender = () => objectAfter++;
  const rt = enableHybridRayTracing(r, {
    reflectionSamples: 1,
    aoSamples: 0,
    rayScale: 1,
    lightRadius: 0,
    reflectionMode: "hardware",
    denoiser: "off",
    diagnostics: true,
  });
  async function shot(name: string, expected = 4, partial = 0) {
    await next();
    before = after = objectBefore = objectAfter = 0;
    r.render(scene, camera);
    const counts = [before, after, objectBefore, objectAfter];
    check(
      counts.every(n => n === 1),
      "draw callbacks " + counts.join(",")
    );
    check(
      scene.backgroundNode === background && !r.getRenderTarget() && !r.getMRT() && !r.getRenderObjectFunction(),
      "state leaked"
    );
    if (rt.enabled) {
      check(
        rt.stats.active && rt.diagnostics?.counts.full === expected && rt.diagnostics.counts.partial === partial,
        JSON.stringify(rt.diagnostics?.draws)
      );
    }
    __native.sys.shot(__THREERT_SHOT_DIR__ + "/alignment-" + name + ".png");
  }
  field.strength.value = 2;
  await shot("field");
  fill.gain.value = 2;
  await shot("both");
  weights[16].value.setScalar(0.7);
  await shot("uniform");
  field.strength.value = 0;
  await shot("fill");
  rt.enabled = false;
  await shot("off");
  rt.enabled = true;
  scene.remove(...panels, field, fill);
  const probe = new T.LightProbe();
  probe.sh.coefficients[0].setScalar(3);
  const positions = new T.InstancedBufferAttribute(new Float32Array([-2, 0, 2]), 1);
  const g = new T.InstancedBufferGeometry();
  g.setIndex(geometry.index);
  for (const [name, stream] of Object.entries(geometry.attributes)) g.setAttribute(name, stream);
  g.setAttribute("center", positions);
  g.instanceCount = 3;
  const offsets = Array.from({ length: 43 }, () => new T.Vector3());
  const colors = offsets.map(() => new T.Vector3());
  colors[40].x = colors[41].y = colors[42].z = 1;
  const index = instanceIndex.add(40);
  const m = new T.MeshStandardNodeMaterial({ side: T.DoubleSide, roughness: 1 });
  m.positionNode = positionLocal
    .add(vec3(attribute("center", "float"), 0, 0))
    .add(uniformArray<"vec3">(offsets, "vec3").element(index));
  m.colorNode = uniformArray<"vec3">(colors, "vec3").element(index);
  const mesh = new T.Mesh(g, m);
  mesh.position.z = 4;
  scene.add(probe, mesh);
  // r188 ignores scene LightProbe objects. The reflected panels must stay
  // dark until an active light illuminates their per-instance colors.
  await shot("probe", 2);
  scene.remove(probe);
  const ambient = new T.AmbientLight(0xffffff, Math.PI);
  m.lightsNode = lights([ambient]);
  m.needsUpdate = true;
  await shot("instances", 2);
  colors[40].z = 1;
  offsets[41].y = 4;
  await shot("shift", 2);
  ambient.intensity *= 0.1;
  g.instanceCount = 2;
  await shot("shrink", 2);
  g.instanceCount = 0;
  await shot("empty", 1);
  // In this orthographic view, one attribute unit spans 1.8 world units
  // of a six-unit image. Each axis must produce the same pixel footprint.
  const grid = new T.MeshBasicNodeMaterial({ side: T.DoubleSide });
  grid.colorNode = vec3(
    fwidth(uv().x)
      .mul(screenSize.x)
      .mul(1.8 / 6),
    fwidth(uv().y)
      .mul(screenSize.y)
      .mul(3 / 4),
    0
  );
  const card = new T.Mesh(geometry, grid);
  card.position.z = 4;
  scene.add(card);
  await shot("footprint", 1, 1);
  // Estimate the RGB footprint only. The unmodified opacity graph cuts
  // out both sides of the card. Changing it must update the same program.
  const extent = uniform(0.22);
  grid.alphaTest = 0.5;
  grid.opacityNode = uv().x.sub(0.5).abs().lessThan(extent).select(1, 0);
  grid.needsUpdate = true;
  await shot("cutout", 1, 1);
  extent.value = 0.5;
  await shot("uncut", 1, 1);
  grid.alphaTest = 0;
  grid.opacityNode = null;
  // One draw gathers a GPU-written vector through a read-only index
  // buffer. The ninth texture supplies blue. The CPU array stays zero.
  const colorsGPU = new T.StorageBufferAttribute(new Float32Array(8), 4);
  const indices = new T.StorageBufferAttribute(new Uint32Array([1]), 1);
  const writer = storage(colorsGPU, "vec4");
  const colorGPU = storage(colorsGPU, "vec4").toReadOnly();
  const lookup = storage(indices, "uint").toReadOnly();
  const phase = uniform(0);
  const write = Fn(() => {
    writer.element(instanceIndex).assign(vec4(phase.oneMinus(), phase, 0, 1).mul(instanceIndex.toFloat()));
  })().compute(2);
  const maps = Array.from({ length: 9 }, (_, i) => {
    const t = new T.DataTexture(new Uint8Array([0, 0, i === 8 ? 255 : 0, 255]), 1, 1);
    t.needsUpdate = true;
    return t;
  });
  const lightMap = maps.reduce<T.Node<"vec3">>((v, t) => v.add(texture(t, uv()).rgb), vec3(0));
  const volume = new T.Data3DTexture(new Uint8Array([255, 255, 255, 255]), 1, 1, 1);
  volume.needsUpdate = true;
  grid.colorNode = colorGPU.element(lookup.element(0)).rgb.add(lightMap.mul(texture3D(volume, vec3(0.5), 0).r));
  grid.needsUpdate = true;
  r.compute(write);
  await shot("storage", 2);
  phase.value = 1;
  r.compute(write);
  await shot("compute", 2);
  check(!colorsGPU.array.some(x => x !== 0), "storage test used CPU data");
  check(rt.stats.pipelineSource === "cache", "a GPU write rebuilt the pipeline");
  // Render a two-sided cutout atlas, repaint the same GPU image and
  // switch it to a second target without rebuilding the material.
  const atlas = new T.RenderTarget(48, 32, { type: T.HalfFloatType });
  const alternate = new T.RenderTarget(17, 21);
  const ink = uniform(new T.Vector3(1, 0, 0));
  const paint = new T.NodeMaterial();
  paint.fragmentNode = vec4(ink, uv().x.greaterThan(0.5).select(1, 0));
  const brush = new T.QuadMesh(paint);
  const paintInto = (dst: T.RenderTarget) => {
    r.setRenderTarget(dst);
    try {
      brush.render(r);
    } finally {
      r.setRenderTarget(null);
    }
  };
  const source = texture(atlas.texture, uv());
  grid.colorNode = source;
  grid.alphaTest = 0.4;
  grid.needsUpdate = true;
  paintInto(atlas);
  await shot("atlas", 2);
  ink.value.set(0, 1, 0);
  paintInto(atlas);
  await shot("repaint", 2);
  ink.value.set(0, 0, 1);
  paintInto(alternate);
  source.value = alternate.texture;
  await shot("swap", 2);
  check(rt.stats.pipelineSource === "cache", "a target swap rebuilt the pipeline");
  // An overflow texture is copied into an array. Render target writes
  // must refresh that layer even when Texture.version does not change.
  const extra = Array.from({ length: 3 }, () => maps[0]!.clone());
  const prefix = extra.reduce<T.Node<"vec3">>((a, t) => a.add(texture(t, uv()).rgb), lightMap);
  grid.colorNode = vec4(prefix.mul(uniform(0)).add(source.rgb), source.a);
  grid.needsUpdate = true;
  await shot("packed", 2);
  check(rt.stats.packedTextures > 0, "expected an overflow texture");
  ink.value.set(1, 0, 0);
  paintInto(alternate);
  await shot("packed-update", 2);
  check(rt.stats.textureCopies > 0, "rendered atlas was not refreshed");
  for (const t of extra) t.dispose();
  atlas.dispose();
  alternate.dispose();
  paint.dispose();
  volume.dispose();
  for (const t of maps) t.dispose();
  rt.dispose();
  console.log("render alignment checks passed");
  __native.sys.exit(0);
}
main().catch(e => {
  console.error(String(e), e.stack);
  __native.sys.exit(1);
});
