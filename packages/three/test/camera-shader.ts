import * as T from "three/webgpu";
import { context } from "three/tsl";

/** Builds the fragment shader of a material on the CPU, with the overrides the camera pass installs. */
export function cameraShader(material: T.NodeMaterial, sources: T.Light[], overrides: (lights: T.LightsNode) => Map<T.Node, unknown>,
  receiveShadow = false, scene: { environmentNode?: T.Node; fogNode?: T.Node } = {}) {
  const mesh = new T.Mesh(new T.PlaneGeometry(), material);
  const target = new T.RenderTarget(1, 1);
  const renderer = new T.WebGPURenderer({ canvas: { width: 1, height: 1, style: {} } as HTMLCanvasElement });
  Object.assign(renderer, {
    getRenderTarget: () => target, getMRT: () => null,
    shadowMap: { enabled: true, type: T.PCFShadowMap }, hasFeature: () => false, hasCompatibility: () => false,
    _bindings: { getSharedBindGroup: (group: unknown) => group },
  });
  const builder = new T.WGSLNodeBuilder(mesh, renderer) as T.WGSLNodeBuilder & {
    build(): void; scene: T.Scene; fragmentShader: string; lightsNode: T.LightsNode; context: object;
  };
  const lights = new T.LightsNode().setLights(sources);
  mesh.receiveShadow = receiveShadow;
  const node = context({ overrideNodes: overrides(lights) });
  try {
    builder.camera = new T.PerspectiveCamera();
    builder.scene = new T.Scene();
    builder.lightsNode = lights;
    Object.assign(builder, scene);
    Object.assign(builder.context, (node as unknown as { value: object }).value);
    builder.build();
    return builder.fragmentShader;
  } finally {
    mesh.geometry.dispose();
    (material as T.MeshStandardNodeMaterial).normalMap?.dispose();
    material.dispose();
    target.dispose();
    renderer.dispose();
  }
}
