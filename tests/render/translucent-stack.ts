// Translucency pass, depth of a stack: eight half-opaque translucent quads one behind another over a black wall, each
// emitting what makes its share of the pixel a quarter of a nit (quad k, counted from the camera, emits 2^(k + 1) / 4
// nits and is seen through k half-opaque quads at half its own opacity). Front to back the eight sum to 2 nits. The
// pass keeps a pixel's nearest TL_LAYERS hits (translucent.wgsl): with four it would read 1.
import { BoxGeometry, MaterialFunction, Mesh, MeshStandardMaterial, ParticleFunction, Particles } from "@threert/scene";
import { CENTER, camera, result, sceneWithSky, type TestMeta } from "./lib.ts";

export const test: TestMeta = {
  id: "translucent/stack", features: ["particles", "translucency"], reference: "analytic", temporal: false,
  metric: { kind: "radiance", region: CENTER, expected: 2, tolerance: 0.02 },
  note: "eight quads of opacity 0.5 from z = 1.4 back to z = 0, each a quarter of a nit of the pixel; wall at z = -1, camera at z = 5",
};

const STACK = new ParticleFunction("test_tlstack", {
  code: `
    let k = f32(i.index);
    o.center = vec3<f32>(0.0, 0.0, 1.4 - 0.2 * k);
    o.u = vec3<f32>(0.5, 0.0, 0.0);
    o.v = vec3<f32>(0.0, 0.5, 0.0);
    o.custom = vec4<f32>(vec3<f32>(0.25 * exp2(k + 1.0)), 0.0);`,
});

const EMIT = new MaterialFunction("test_tlstack_emit", {
  code: `
    o.base = vec3<f32>(0.0);
    o.emissive = i.custom.rgb;
    o.opacity = 0.5;`,
});

export default function () {
  const scene = sceneWithSky(0);
  const wall = new Mesh(new BoxGeometry(8, 8, 0.1), new MeshStandardMaterial({ name: "wall", color: 0x000000 }));
  wall.position.set(0, 0, -1);
  const mat = new MeshStandardMaterial({ name: "tl", transparent: true });
  mat.shader = EMIT.with({});
  return result(scene, camera(scene, [0, 0, 5], [0, 0, 0]), [wall, new Particles({ count: 8, emitter: STACK.with({}), material: mat })]);
}
