import { mapShadowGraphs, type ShadowGraphs } from "../../three-compat.ts";
import type { Material, Node, WebGPURenderer } from "three/webgpu";
import { context, materialReference } from "three/tsl";

type Binding = ReturnType<typeof materialReference> & {
  isMaterialReferenceNode: true;
  material: Material | null;
  name: string | null;
  setName(name: string): void;
};

// Three evaluates a caster or cutout graph on a temporary material. Resolve
// implicit references there against the original material, including nodes
// created lazily inside Fn(). Never write values onto the shared proxy.
class SourceReferences extends Map<Node, () => Node> {
  private readonly source: Material;
  constructor(source: Material) { super(); this.source = source; }

  override get(node: Node) {
    const ref = node as Binding;
    if (!ref.isMaterialReferenceNode || ref.material !== null || !(ref.properties[0] in this.source)) return;
    let bind = super.get(node);
    if (!bind) {
      const bound = materialReference(ref.property, ref.uniformType, this.source) as Binding;
      if (ref.group) bound.setGroup(ref.group);
      if (ref.name) bound.setName(ref.name);
      this.set(node, bind = () => bound);
    }
    return bind;
  }
}

const boundGraphs = new WeakMap<Material, WeakMap<Node, Node>>();
export function sourceGraph(source: Material, node: Node | null): Node | null {
  if (!node) return null;
  let graphs = boundGraphs.get(source);
  if (!graphs) boundGraphs.set(source, graphs = new WeakMap());
  let bound = graphs.get(node);
  if (!bound) {
    bound = context(node, { overrideNodes: new SourceReferences(source) });
    graphs.set(node, bound);
  }
  return bound;
}

type Owner = { count: number; restore(): void };
const owners = new WeakMap<WebGPURenderer, Owner>();

// r187's shadow override forwards maps and a few built-in fields, but
// materialReference() also accepts arbitrary instance properties. Scope this
// adapter to the lifetime of the renderer integration and its active passes.
export function retainShadowSources(renderer: WebGPURenderer) {
  let owner = owners.get(renderer);
  if (!owner) {
    const cache = new WeakMap<ShadowGraphs, ShadowGraphs>();
    const restore = mapShadowGraphs(renderer, (source, base) => {
      if (!base.colorNode && !base.depthNode && !base.positionNode) return base;
      let bound = cache.get(base);
      if (!bound) {
        bound = { ...base, colorNode: sourceGraph(source, base.colorNode),
          depthNode: sourceGraph(source, base.depthNode), positionNode: sourceGraph(source, base.positionNode) };
        cache.set(base, bound);
      }
      return bound;
    });
    owners.set(renderer, owner = { count: 0, restore });
  }
  owner.count++;
  let held = true;
  return () => {
    if (!held) return;
    held = false;
    if (--owner.count === 0) {
      owners.delete(renderer);
      owner.restore();
    }
  };
}
