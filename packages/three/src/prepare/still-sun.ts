// The sun's shadows close to the camera. What is worked out ahead has them only at corners, and so with soft and ragged
// edges. This is a map of what stands around the camera, drawn again only when that or the sun has moved some way: a
// prepared scene stands still, and to draw its map takes a weak GPU as long as half a picture.
import * as T from "three/webgpu";
import { BasicShadowFilter, Fn, If, float, lightShadowMatrix, renderGroup, shadow, smoothstep, texture, uniform, vec2, vec3, vec4 } from "three/tsl";

type Scalar = T.Node<"float">;
type Vector = T.Node<"vec3">;
export type SunOptions = {
  /** Texels to a side, and the metres that they cover. */
  size?: number; reach?: number;
  /** How far the camera goes before the map is drawn again, in metres, and how far the sun, in radians. */
  stride?: number; turn?: number;
};

export class StillSun {
  readonly reach: number;
  /** To be put into the scene: three.js draws a map for what reads it, and this does so in no pixel. */
  readonly anchor: T.Mesh;
  /** Off, the light is that of the corners alone. */
  enabled = true;
  private readonly light = new T.DirectionalLight();
  private readonly depth: T.DepthTexture;
  private readonly matrix: T.Node<"mat4">;
  private readonly stride: number;
  private readonly turn: number;
  private readonly centre = uniform(new T.Vector3()).setGroup(renderGroup);
  private readonly on = uniform(0).setGroup(renderGroup);
  private readonly drawn = { towards: new T.Vector3(), centre: new T.Vector3(1e9) };

  constructor({ size = 2048, reach = 64, stride = 6, turn = 0.007 }: SunOptions = {}) {
    this.reach = reach;
    this.stride = stride;
    this.turn = Math.cos(turn);
    const { light } = this, { shadow: map } = light, half = reach / 2;
    light.castShadow = true;
    map.mapSize.setScalar(size);
    Object.assign(map.camera, { left: -half, right: half, top: half, bottom: -half, near: 0.5, far: 330 });
    map.camera.updateProjectionMatrix();
    map.autoUpdate = false;
    map.normalBias = 0.028;
    map.bias = -0.0004;
    // The hardware blends four comparisons.
    (map as unknown as { filterNode: unknown }).filterNode = BasicShadowFilter;
    const node = shadow(light), depth = (this.depth = new T.DepthTexture(size, size)), target = new T.RenderTarget(size, size, { depthTexture: depth });
    Object.assign(depth, { name: "ShadowDepthTexture", compareFunction: T.LessEqualCompare, minFilter: T.LinearFilter, magFilter: T.LinearFilter });
    Object.assign(node, { setupRenderTarget: () => ({ shadowMap: target, depthTexture: depth }) });
    this.matrix = lightShadowMatrix(light) as unknown as T.Node<"mat4">;
    const material = new T.MeshBasicNodeMaterial({ transparent: true, depthWrite: false, fog: false });
    material.opacityNode = Fn(() => {
      const none = float(0).toVar();
      If(this.on.lessThan(0), () => { none.assign(node as unknown as Scalar); });
      return none;
    })() as unknown as Scalar;
    this.anchor = new T.Mesh(new T.PlaneGeometry(1e-6, 1e-6), material);
    this.anchor.frustumCulled = false;
  }

  /** How much of the sun gets to a place: `corner` where the map does not reach. At the corners, then for the pixels. */
  through(world: Vector, face: Vector, facing: Scalar, corner: Scalar, varying: <N>(node: N) => N): Scalar {
    const { light: { shadow: { normalBias, bias } }, reach, centre, on, depth, matrix } = this;
    const near = varying(smoothstep(reach * 0.38, reach * 0.47, world.sub(centre as unknown as Vector).length()).oneMinus().mul(on)) as unknown as Scalar;
    const place = varying(matrix.mul(vec4(world.add(face.mul(normalBias)), 1)).xyz.mul(vec3(1, -1, 1)).add(vec3(0, 1, bias))) as unknown as Vector, lit = corner.toVar() as unknown as Scalar & { assign(v: unknown): void };
    // What faces away has no use for the map. Reading one place of it again and again takes a phone no time.
    If(on.greaterThan(0), () => {
      const cast = texture(depth, facing.greaterThan(0).select(place.xy, vec2(0))).compare(place.z) as unknown as Scalar;
      lit.assign(corner.mul(near.oneMinus()).add(cast.mul(near)));
    });
    return lit;
  }

  /** Before each picture: where the camera is, and where the sun. */
  follow(camera: T.Camera, towards: T.Vector3, shines = true) {
    const { drawn, light, reach, stride } = this;
    this.anchor.visible = this.enabled && shines;
    this.on.value = Number(this.anchor.visible);
    if (!this.anchor.visible) { drawn.centre.setScalar(1e9); return; }
    camera.getWorldDirection(ahead);
    const flat = Math.hypot(ahead.x, ahead.z) || 1, { x, y, z } = camera.position, cx = x + (ahead.x / flat) * reach * 0.3, cz = z + (ahead.z / flat) * reach * 0.3;
    if (Math.hypot(cx - drawn.centre.x, cz - drawn.centre.z) <= stride && drawn.towards.dot(towards) > this.turn) return;
    drawn.centre.set(cx, y, cz);
    drawn.towards.copy(towards);
    // On whole texels, so that its shadows stay still.
    const step = reach / light.shadow.mapSize.x, right = new T.Vector3().crossVectors(light.up, towards).normalize(), up = new T.Vector3().crossVectors(towards, right), at = new T.Vector3(cx, y - 1.5, cz);
    for (const axis of [right, up]) at.addScaledVector(axis, Math.round(at.dot(axis) / step) * step - at.dot(axis));
    light.target.position.copy(at);
    light.position.copy(at).addScaledVector(towards, 140);
    light.updateMatrixWorld();
    light.target.updateMatrixWorld();
    light.shadow.needsUpdate = true;
    this.centre.value.copy(at);
  }
}
const ahead = new T.Vector3();
