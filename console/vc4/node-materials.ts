// An app's own node materials on VideoCore IV. The device has no compiler: this
// lowers `colorNode`, `positionNode` and the others to a graph of scalar
// operations, whose digest names the program that `tools/build.ts` made from the
// same graph. What the nodes read from outside, `time` or a `uniform()`, goes to
// the runtime as plain numbers before each draw.
import * as THREE from "three/webgpu";
import { type Binding, digest, own } from "threert-vc4/tsl";
import type { ConsoleNodeBinding, ConsoleNodeMaterials } from "../js/renderer.ts";
import { vertex } from "./layout.ts";

declare const console: { warn(text: string): void };
interface Made extends ConsoleNodeBinding { readonly from: Binding }

export class NodeMaterials implements ConsoleNodeMaterials {
  private readonly known = new WeakMap<THREE.Material, Map<string, Made | null>>();
  /** Time, camera and object, as node updates read them. */
  readonly frame = new THREE.NodeFrame();
  private readonly define?: (digest: string, graph: string) => void;
  /** `define` gets each new graph once, for the build. */
  constructor(define?: (digest: string, graph: string) => void) { this.define = define; }

  begin(scene: THREE.Scene, camera: THREE.Camera, seconds?: number): void {
    this.frame.update(seconds);
    this.frame.renderId++;
    this.frame.scene = scene;
    this.frame.camera = camera;
  }

  bind(material: THREE.Material, object: THREE.Object3D): ConsoleNodeBinding | null {
    if (!(material as THREE.NodeMaterial).isNodeMaterial) return null;
    let all = this.known.get(material);
    if (!all) this.known.set(material, (all = new Map()));
    const key = `${material.version} ${material.side} ${(object as THREE.InstancedMesh).isInstancedMesh ?? false}`;
    let made = all.get(key);
    if (made === undefined) {
      made = this.make(material as THREE.NodeMaterial, object);
      all.clear();
      all.set(key, made);
    }
    if (!made) return null;
    this.frame.material = material as THREE.NodeMaterial;
    this.frame.object = object;
    for (const node of made.from.updates) this.frame.updateNode(node);
    made.from.values(made.values);
    return made;
  }

  private make(material: THREE.NodeMaterial, object: THREE.Object3D): Made | null {
    const nodes = Object.keys(material).filter((k) => /Node$/.test(k) && (material as unknown as Record<string, unknown>)[k]);
    if (!nodes.length) return null;
    try {
      // `alphaTest` as a number is a node of its own.
      const shown = material.alphaTest > 0 && !material.alphaTestNode ? Object.assign(Object.create(material) as THREE.NodeMaterial, { alphaTestNode: THREE.TSL.materialAlphaTest }) : material;
      const { own: graph, binding } = own(shown, object, vertex);
      const name = digest(graph), results = new Set(Object.keys(graph.results));
      this.define?.(name, JSON.stringify(graph));
      return { digest: name, values: new Float32Array(binding.count), textures: binding.textures.map(({ node, normal }) => ({ get texture() { return node.value; }, normal })), has: (result) => results.has(result), moves: !!graph.position, from: binding };
    } catch (error) {
      console.warn(`${material.name || material.type} is drawn without its ${nodes.join(", ")}: ${error instanceof Error ? error.message : error}`);
      return null;
    }
  }
}
