// Sheets that get their vertices from data on the GPU look like sheets that have them as attributes of the CPU: in a mirror,
// in their shadows and to the camera, whichever way a program reads the data, and after every way in which it can change.
import * as T from "three/webgpu";
import * as TSL from "three/tsl";
import { createHybridPass } from "@threert/three/hybrid";
declare const __threertGpuCanvas: HTMLCanvasElement;
declare const __THREERT_SHOT_DIR__: string;
declare const __native: { sys: { exit(code: number): void; shot(path: string): void } };
// (Half of these are not in the declarations of three.js, or not with the types they are used with here.)
const { Fn, attribute, attributeArray, buffer, float, instanceIndex, instancedArray, int, ivec2, positionLocal, screenCoordinate, storage, struct,
  texture, texture3D, textureLoad, textureStore, transformNormalToView, uvec2, uv, varying, vec3, vec4, vertexIndex } = TSL as any;
const next = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
function check(ok: unknown, message: string): asserts ok { if (!ok) throw new Error(message); }
const shot = (name: string) => __native.sys.shot(`${__THREERT_SHOT_DIR__}/gpu-vertices-${name}.png`);

const side = 9, count = side * side, size = 0.9;
const sheet = () => new T.PlaneGeometry(size, size, side - 1, side - 1);
const rest = sheet().getAttribute("position");
const height = (k: number, phase: number) => 0.16 * Math.sin((k % side) * 0.8 + phase) * (1 - 0.5 * Math.floor(k / side) / side);

/** The sheet at a phase: what every way has to show. */
class Shape {
  readonly heights = new Float32Array(count);
  readonly positions = new Float32Array(4 * count);
  readonly normals = new Float32Array(4 * count);
  set(phase: number) {
    const v = new T.Vector3();
    for (let k = 0; k < count; k++) {
      this.heights[k] = height(k, phase);
      this.positions.set([rest.getX(k), rest.getY(k), this.heights[k]!, 1], 4 * k);
      v.set(-Math.cos((k % side) * 0.8 + phase), 0.2, 1).normalize().toArray(this.normals, 4 * k);
    }
    return this;
  }
}

interface Sheet {
  object: T.Object3D;
  /** Puts the shape where the vertices have it from. */
  show(shape: Shape): void;
}
type Way = (material: T.MeshPhysicalNodeMaterial, renderer: T.WebGPURenderer) => Sheet;
const fill = (a: T.BufferAttribute | T.DataTexture, values: ArrayLike<number>) => {
  (a instanceof T.BufferAttribute ? a.array : a.image.data as Float32Array).set(values);
  a.needsUpdate = true;
};
/** Without the fourth components. */
const three = (values: Float32Array) => values.filter((_, i) => i % 4 < 3);
/** Where a sheet has its normals from: those of the plane, or those of its shape, in the geometry or in the `normalNode`. */
type Normals = "plane" | "geometry" | "node" | "node only";
const attributed = (material: T.MeshPhysicalNodeMaterial, normals: Normals): Sheet => {
  const g = sheet(), object = new T.Mesh(g, material), node = normals.startsWith("node");
  if (node) {
    g.setAttribute("shape", new T.BufferAttribute(new Float32Array(3 * count), 3));
    material.normalNode = varying(transformNormalToView(attribute("shape")));
  }
  if (normals === "node only") g.deleteAttribute("normal");
  return {
    object,
    show(shape) {
      fill(g.getAttribute("position") as T.BufferAttribute, three(shape.positions));
      if (normals !== "plane") fill(g.getAttribute(node ? "shape" : "normal") as T.BufferAttribute, three(shape.normals));
    },
  };
};
/** A storage buffer that only a compute shader writes, from what the CPU has. */
const computed = (renderer: T.WebGPURenderer, type = "vec4") => {
  const source = storage(new T.StorageBufferAttribute(count, 4), "vec4", count).toReadOnly(), target = attributeArray(count, type);
  const copy = Fn(() => { target.element(instanceIndex).assign(type === "vec3" ? source.element(instanceIndex).xyz : source.element(instanceIndex)); })().compute(count);
  return { target, write(values: Float32Array) { fill(source.value, values); renderer.compute(copy); } };
};
const lifted = (z: any) => vec3(positionLocal.xy, z);
const texels = (values: Float32Array) => Float32Array.from({ length: 4 * count }, (_, i) => (i % 4 ? 0 : values[i >> 2]!));
/** The texel of a vertex. */
const texel = ivec2(int(vertexIndex).mod(side), int(vertexIndex).div(side));
const float4 = <Image extends T.DataTexture | T.Data3DTexture>(t: Image): Image =>
  Object.assign(t, { format: T.RGBAFormat, type: T.FloatType, minFilter: T.NearestFilter, magFilter: T.NearestFilter });

const ways: [name: string, normals: Normals, way: Way][] = [
  ["storage", "plane", (m, renderer) => {
    const { target, write } = computed(renderer, "vec3");
    m.positionNode = target.element(vertexIndex);
    return { object: new T.Mesh(sheet(), m), show: shape => write(shape.positions) };
  }],
  ["attribute of a node", "plane", (m, renderer) => {
    const { target, write } = computed(renderer);
    m.positionNode = target.toAttribute().xyz;
    return { object: new T.Mesh(sheet(), m), show: shape => write(shape.positions) };
  }],
  ["struct", "plane", m => {
    const a = new Float32Array(8 * count), points = instancedArray(a, struct({ color: "vec3", place: "vec3" }));
    m.positionNode = points.element(vertexIndex).get("place");
    return {
      object: new T.Mesh(sheet(), m),
      show({ positions }) { for (let k = 0; k < count; k++) (points.value.array as Float32Array).set(positions.subarray(4 * k, 4 * k + 3), 8 * k + 4); points.value.needsUpdate = true; },
    };
  }],
  ["attribute of the geometry", "plane", (m, renderer) => {
    const { target, write } = computed(renderer), g = sheet();
    g.setAttribute("place", target.value);
    m.positionNode = attribute("place").xyz;
    return { object: new T.Mesh(g, m), show: shape => write(shape.positions) };
  }],
  ["vertices of the geometry", "geometry", (m, renderer) => {
    const p = computed(renderer, "vec3"), n = computed(renderer, "vec3"), g = sheet();
    g.setAttribute("position", p.target.value);
    g.setAttribute("normal", n.target.value);
    return { object: new T.Mesh(g, m), show(shape) { p.write(shape.positions); n.write(shape.normals); } };
  }],
  ["normals from the position", "node only", (m, renderer) => {
    const p = computed(renderer), n = computed(renderer), g = sheet();
    g.deleteAttribute("normal");
    m.positionNode = Fn(({ material }: any) => {
      const normal = vec3().toVar();
      normal.assign(n.target.element(vertexIndex).xyz);
      material.normalNode = transformNormalToView(normal).toVarying();
      return p.target.element(vertexIndex).xyz;
    })();
    return { object: new T.Mesh(g, m), show(shape) { p.write(shape.positions); n.write(shape.normals); } };
  }],
  ["normals at the vertices", "node", (m, renderer) => {
    const p = computed(renderer), n = computed(renderer);
    m.positionNode = p.target.element(vertexIndex).xyz;
    m.normalNode = varying(transformNormalToView(n.target.element(vertexIndex).xyz));
    return { object: new T.Mesh(sheet(), m), show(shape) { p.write(shape.positions); n.write(shape.normals); } };
  }],
  ["uniform buffer", "plane", m => {
    const values = new Float32Array(4 * count);
    m.positionNode = lifted(buffer(values, "vec4", count).element(vertexIndex).x);
    return { object: new T.Mesh(sheet(), m), show: shape => values.set(texels(shape.heights)) };
  }],
  ["render target", "plane", (m, renderer) => {
    const data = float4(new T.DataTexture(new Float32Array(4 * count), side, side)), quad = new T.QuadMesh(new T.MeshBasicNodeMaterial());
    const target = new T.RenderTarget(side, side, { type: T.FloatType, minFilter: T.NearestFilter, magFilter: T.NearestFilter });
    (quad.material as T.MeshBasicNodeMaterial).fragmentNode = textureLoad(data, ivec2(screenCoordinate));
    m.positionNode = lifted(textureLoad(target.texture, texel).x);
    return {
      object: new T.Mesh(sheet(), m),
      show(shape) {
        fill(data, texels(shape.heights));
        renderer.setRenderTarget(target);
        quad.render(renderer);
        renderer.setRenderTarget(null);
      },
    };
  }],
  ["storage texture", "plane", (m, renderer) => {
    const image = new T.StorageTexture(side, side), source = storage(new T.StorageBufferAttribute(count, 1), "float", count).toReadOnly();
    image.type = T.FloatType;
    image.minFilter = image.magFilter = T.NearestFilter;
    const copy = Fn(() => {
      textureStore(image, uvec2(instanceIndex.mod(side), instanceIndex.div(side)), vec4(source.element(instanceIndex), 0, 0, 1)).toWriteOnly();
    })().compute(count);
    m.positionNode = lifted(textureLoad(image, texel).x);
    return { object: new T.Mesh(sheet(), m), show(shape) { fill(source.value, shape.heights); renderer.compute(copy); } };
  }],
  // Its texture is another one for every shape.
  ["volume", "plane", m => {
    const make = (values: Float32Array) => {
      const t = float4(new T.Data3DTexture(texels(values), side, side, 1));
      t.needsUpdate = true;
      return t;
    };
    const field = texture3D(make(new Float32Array(count)), vec3(uv(), 0.5), 0);
    m.positionNode = lifted(field.x);
    // (The top row of a plane has the largest coordinate.)
    return {
      object: new T.Mesh(sheet(), m),
      show({ heights }) { field.value = make(Float32Array.from(heights, (_, k) => heights[(side - 1 - Math.floor(k / side)) * side + (k % side)]!)); },
    };
  }],
  ["instances", "plane", (m, renderer) => {
    // Both halves of the sheet are a copy.
    const { target, write } = computed(renderer), half = new T.PlaneGeometry(size, size / 2, side - 1, (side - 1) / 2);
    m.positionNode = target.element(vertexIndex.add(instanceIndex.mul((side * (side - 1)) / 2))).xyz;
    const object = new T.InstancedMesh(half, m, 2);
    for (let i = 0; i < 2; i++) object.setMatrixAt(i, new T.Matrix4());
    return { object, show: shape => write(shape.positions) };
  }],
];

function room() {
  const scene = new T.Scene(), sun = new T.DirectionalLight(0xffffff, 3);
  scene.background = new T.Color(0x8fa8c0);
  const floor = new T.Mesh(new T.PlaneGeometry(16, 14), new T.MeshStandardMaterial({ color: 0xb8b8b8, roughness: 1 }));
  floor.rotation.x = -Math.PI / 2;
  floor.receiveShadow = true;
  const mirror = new T.Mesh(new T.BoxGeometry(8, 3.4, 0.1), new T.MeshStandardMaterial({ metalness: 1, roughness: 0.02 }));
  mirror.position.set(0, 1.8, -3.4);
  sun.position.set(3, 6, 4);
  sun.castShadow = true;
  scene.add(floor, mirror, sun, new T.AmbientLight(0xffffff, 0.4));
  return scene;
}

async function main() {
  // (An application asks for this limit, because a device can have no storage buffers in the vertex stage.)
  const requiredLimits = { maxStorageBuffersInVertexStage: 1 };
  const renderer = new T.WebGPURenderer({ canvas: __threertGpuCanvas, antialias: false, requiredLimits });
  renderer.setSize(innerWidth, innerHeight, false);
  await renderer.init();
  const camera = new T.PerspectiveCamera(42, innerWidth / innerHeight, 0.1, 50);
  camera.position.set(0, 2.6, 5.6);
  camera.lookAt(0, 1, -1);
  for (const kind of ["cpu", "gpu"]) {
    const scene = room(), shape = new Shape();
    const sheets = ways.map(([, normals, way], i) => {
      // (The coat of a hit has the normal of the vertices too, where the camera sees the one of the geometry under a `normalNode`.)
      const material = new T.MeshPhysicalNodeMaterial({ color: new T.Color().setHSL(i / ways.length, 0.6, 0.5), roughness: 0.4,
        clearcoat: normals.startsWith("node") ? 0 : 1, clearcoatRoughness: 0.05, side: T.DoubleSide });
      const made = kind === "gpu" ? way(material, renderer) : attributed(material, normals);
      const { object } = made;
      object.position.set((i % 6) * 1.15 - 2.9, i < 6 ? 1.6 : 0.6, i < 6 ? -1.4 : 0.4);
      object.rotation.y = 0.5;
      object.castShadow = object.receiveShadow = true;
      object.frustumCulled = false;
      scene.add(object);
      return made;
    });
    const pass = createHybridPass(renderer, { rayScale: 1, reflectionSamples: 1, diffuseSamples: 1, aoSamples: 4, denoiser: "off", diagnostics: true });
    const other = computed(renderer);
    for (const [step, phase] of [0, 1.7, 1.7, 3.1].entries()) {
      // For the third picture a shader runs that has nothing to do with the sheets.
      if (step === 2) other.write(shape.positions);
      else for (const { show } of sheets) show(shape.set(phase));
      await next();
      pass.render(scene, camera);
      const { stats, diagnostics } = pass;
      check(stats.active && !stats.skippedMeshes, `${kind} ${step}: ${stats.rasterReason} ${stats.skippedMeshes}`);
      sheets.forEach(({ object }, i) => {
        const row = diagnostics!.draws.find(d => d.objectId === object.id);
        const whole = row?.coverage === "full" || row?.issues.every(issue => issue.needs?.join() === "normalNode is evaluated at the vertices");
        check(whole, `${kind}, ${ways[i]![0]}: ${row?.coverage} ${JSON.stringify(row?.issues)}`);
      });
      if (kind === "gpu") {
        const expected = step === 2 ? 0 : count * (ways.length - 1) + side * (side + 1);
        check(stats.deformedVertices === expected, `step ${step} computed ${stats.deformedVertices} vertices, not ${expected}`);
      }
      shot(`${kind}-${step}`);
    }
    await next();
    pass.dispose();
  }
  await next();
  console.log("gpu vertices checks passed");
  __native.sys.exit(0);
}
main().catch(error => { console.error(String(error), error.stack); __native.sys.exit(1); });
