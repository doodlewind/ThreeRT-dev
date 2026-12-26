// Node materials of an app's own on VideoCore IV: displacement over time, noise
// in a loop, triplanar texture, instances moved by `instanceIndex`, a dissolving
// shell with two sides, an `outputNode`, and beside them a skinned mesh, a
// wireframe and the sun's shadow map.
import * as THREE from "three/webgpu";
import * as TSL from "three/tsl";
import { registerConsoleRenderer } from "../../js/capabilities.ts";
import { ConsoleRenderer } from "../../js/renderer.ts";
import { NodeMaterials } from "../node-materials.ts";

registerConsoleRenderer();
const renderer = new ConsoleRenderer();
renderer.toneMappingExposure = 1.1;
renderer.nodeMaterials = new NodeMaterials((digest, graph) => globalThis.__v3d3d?.defineNodes?.(digest, graph));
renderer.setSky({ enabled: true, zenith: 0x2f6bb0, horizon: 0xbcd3e6, ground: 0x4a4640, sunColor: 0xfff0d4 });

const { cameraPosition, color, Discard, Fn, float, frontFacing, instanceIndex, Loop, mix, normalLocal, normalView, normalWorld, output, positionLocal, positionViewDirection, positionWorld, sin, smoothstep, texture, time, triplanarTexture, uniform, uv, varying, vec3, vec4 } = TSL;
const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(42, 16 / 9, 0.1, 60);
scene.add(new THREE.HemisphereLight(0x9fc4e8, 0x6b5f52, 0.9));
const sun = new THREE.DirectionalLight(0xfff1dc, 3);
sun.position.set(4, 7, 3.5);
sun.castShadow = true;
Object.assign(sun.shadow.camera, { left: -7, right: 7, top: 7, bottom: -7, near: 1, far: 18 });
scene.add(sun, sun.target);

const add = <T extends THREE.Mesh>(mesh: T, x: number, y: number, z: number): T => {
  mesh.position.set(x, y, z);
  mesh.castShadow = mesh.receiveShadow = true;
  scene.add(mesh);
  return mesh;
};
/** Value noise from sines: four octaves, each turned a little. */
const clouds = Fn(([place]: [THREE.Node<"vec3">]) => {
  const p = place.toVar(), sum = float(0).toVar(), size = float(0.5).toVar();
  Loop(4, () => {
    sum.addAssign(sin(p.x.add(sin(p.y.mul(1.3)))).mul(sin(p.z.add(sin(p.x.mul(1.1))))).mul(size));
    p.assign(vec3(p.y.mul(0.8).add(p.z.mul(0.6)), p.z.mul(0.8).sub(p.y.mul(0.6)), p.x).mul(2.03).add(1.7));
    size.mulAssign(0.5);
  });
  return sum;
});

const floor = new THREE.MeshStandardNodeMaterial({ roughness: 0.55 });
const tile = positionWorld.xz.mul(0.8), line = smoothstep(0.46, 0.49, tile.fract().sub(0.5).abs()), joint = line.x.max(line.y);
const shade = sin(tile.x.floor().mul(4.1).add(tile.y.floor().mul(7.7))).mul(0.5).add(0.5);
floor.colorNode = mix(mix(color(0x8c8377), color(0xb8ad9d), shade), color(0x3a3631), joint);
floor.roughnessNode = joint.mul(0.4).add(0.45);
add(new THREE.Mesh(new THREE.PlaneGeometry(24, 24).rotateX(-Math.PI / 2), floor), 0, 0, 0).castShadow = false;

// Waves run over a sphere; its colour follows the height that the vertices got.
const swell = new THREE.MeshStandardNodeMaterial({ roughness: 0.25, metalness: 0.1 });
const height = clouds(positionLocal.mul(3).add(vec3(0, time.mul(0.6), 0))).mul(0.22);
swell.positionNode = positionLocal.add(normalLocal.mul(height));
swell.colorNode = mix(color(0x0a4f8f), color(0xbff3ff), varying(height).mul(3).add(0.5).saturate());
swell.emissiveNode = normalView.dot(positionViewDirection).oneMinus().saturate().pow(3).mul(color(0x2aa0ff));
add(new THREE.Mesh(new THREE.SphereGeometry(0.9, 64, 40), swell), -3.3, 1.15, 0);

// A checked rock without texture coordinates.
const pixels = new Uint8Array(64 * 64 * 4);
for (let i = 0; i < 64 * 64; i++) {
  const [x, y] = [i % 64, i >> 6], v = (((x >> 3) + (y >> 3)) & 1 ? 205 : 96) + ((x * 7 + y * 13) % 23);
  pixels.set([v, v * 0.86, v * 0.68, 255], i * 4);
}
const checks = new THREE.DataTexture(pixels, 64, 64);
checks.colorSpace = THREE.SRGBColorSpace;
checks.wrapS = checks.wrapT = THREE.RepeatWrapping;
checks.magFilter = THREE.LinearFilter;
const rock = new THREE.MeshStandardNodeMaterial({ roughness: 0.8 });
rock.colorNode = triplanarTexture(texture(checks), null, null, float(0.8));
add(new THREE.Mesh(new THREE.DodecahedronGeometry(0.85, 1), rock), -1.1, 0.8, 0.3);

// A shell that dissolves; its inside has another colour.
const edge = uniform(0);
const shell = new THREE.MeshStandardNodeMaterial({ side: THREE.DoubleSide, roughness: 0.35, metalness: 0.6 });
const grain = clouds(positionLocal.mul(4.5)).add(0.5);
shell.colorNode = Fn(() => {
  Discard(grain.lessThan(edge));
  return frontFacing.select(color(0xd8a23a), color(0x8a1f2d));
})();
shell.emissiveNode = smoothstep(edge.add(0.07), edge, grain).mul(color(0xff7a1a)).mul(3);
const hollow = add(new THREE.Mesh(new THREE.SphereGeometry(0.85, 48, 32), shell), 1.1, 0.95, 0.2);

// The finished light in stripes.
const stripes = new THREE.MeshStandardNodeMaterial({ color: 0xe8e4da, roughness: 0.4 });
stripes.outputNode = vec4(output.rgb.mul(mix(vec3(0.25, 0.5, 1), vec3(1), smoothstep(-0.1, 0.1, sin(uv().x.mul(60).add(time.mul(2)))))), output.a);
const knot = add(new THREE.Mesh(new THREE.TorusKnotGeometry(0.52, 0.17, 128, 16), stripes), 3.2, 1.0, 0.1);

// 160 posts, one draw: each finds its own height.
const posts = new THREE.MeshStandardNodeMaterial({ roughness: 0.45 });
const beat = sin(time.mul(2).add(float(instanceIndex).mul(0.35))).mul(0.5).add(0.5);
posts.positionNode = positionLocal.add(vec3(0, beat.mul(0.35), 0));
posts.colorNode = mix(color(0x283d6b), color(0xffb35c), varying(beat));
const row = add(new THREE.InstancedMesh(new THREE.BoxGeometry(0.16, 0.7, 0.16), posts, 160), 0, 0, -3.2);
for (let i = 0; i < row.count; i++) row.setMatrixAt(i, new THREE.Matrix4().makeRotationY(i * 0.3).setPosition(((i % 32) - 15.5) * 0.27, 0.1, (i >> 5) * -0.32));

// Light from the edge, over the plain material's own colour.
const glass = new THREE.MeshBasicNodeMaterial({ transparent: true, depthWrite: false });
glass.colorNode = color(0x66ccff);
glass.opacityNode = normalWorld.dot(cameraPosition.sub(positionWorld).normalize()).abs().oneMinus().pow(2).mul(0.8).add(0.08);
add(new THREE.Mesh(new THREE.IcosahedronGeometry(0.5, 4), glass), 0.1, 0.5, 2.0).castShadow = false;

// No nodes of its own: a wireframe, and an arm that four bones bend.
add(new THREE.Mesh(new THREE.TorusGeometry(0.45, 0.16, 10, 28), new THREE.MeshStandardMaterial({ color: 0x1c3a2a, wireframe: true })), 2.0, 0.65, 2.0).castShadow = false;
const arm = new THREE.CylinderGeometry(0.1, 0.24, 2, 20, 24).translate(0, 1, 0), up = arm.getAttribute("position"), joints: number[] = [], weights: number[] = [];
for (let i = 0; i < up.count; i++) {
  const at = Math.min(up.getY(i) * 2, 2.999), k = Math.floor(at);
  joints.push(k, k + 1, 0, 0);
  weights.push(1 - (at - k), at - k, 0, 0);
}
arm.setAttribute("skinIndex", new THREE.Uint16BufferAttribute(joints, 4));
arm.setAttribute("skinWeight", new THREE.Float32BufferAttribute(weights, 4));
const bones = [0, 1, 2, 3].map((n) => { const b = new THREE.Bone(); b.position.y = n ? 0.5 : 0; return b; });
bones.forEach((b, n) => { if (n) bones[n - 1]!.add(b); });
const limb = add(new THREE.SkinnedMesh(arm, new THREE.MeshStandardMaterial({ color: 0xc7503e, roughness: 0.5 })), -2.1, 0, 2.0);
limb.add(bones[0]!);
limb.bind(new THREE.Skeleton(bones));

let yaw = 0.12, pitch = 0.3, distance = 9.5, seconds = 0, last = "", from: number[] = [];
(globalThis as { frame?: unknown }).frame = (passed: number, touches: Float32Array): void => {
  const raw = renderer.pollControl();
  if (raw && raw !== last) {
    last = raw;
    const c = JSON.parse(raw) as { simTime?: number; yaw?: number; pitch?: number; distance?: number };
    [seconds, yaw, pitch, distance] = [c.simTime ?? seconds, c.yaw ?? yaw, c.pitch ?? pitch, c.distance ?? distance];
  }
  if (from.length === touches.length && touches.length === 2) {
    yaw -= (touches[0]! - from[0]!) * 4.5;
    pitch = Math.max(0.04, Math.min(1.4, pitch + (touches[1]! - from[1]!) * 2.6));
  }
  from = Array.from(touches);
  seconds += passed;
  edge.value = 0.36 + 0.24 * Math.sin(seconds * 0.7);
  hollow.rotation.y = seconds * 0.4;
  knot.rotation.set(seconds * 0.3, seconds * 0.5, 0);
  bones.forEach((b, n) => { b.rotation.z = Math.sin(seconds * 1.6 - n * 0.7) * (n ? 0.45 : 0.15); });
  const flat = Math.cos(pitch) * distance;
  camera.position.set(Math.sin(yaw) * flat, 0.7 + Math.sin(pitch) * distance, Math.cos(yaw) * flat);
  camera.lookAt(0, 0.7, 0);
  renderer.render(scene, camera);
};
