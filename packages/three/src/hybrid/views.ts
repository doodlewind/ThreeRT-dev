import * as T from "three/webgpu";
import { invalidatePassSamples, failureMessage } from "../three-compat.ts";

type Target = NonNullable<ReturnType<T.WebGPURenderer["getRenderTarget"]>>;
type View = { target: Target; scene: T.Object3D; camera: T.Camera };
type Write = View & { epoch: number; ambiguous: boolean };
type Link = {
  isPassTextureNode?: boolean;
  passNode?: T.PassNode;
  textureName?: string;
  previousTexture?: boolean;
  isTextureNode?: boolean;
  value?: T.Texture;
};
type Sources = {
  version: number;
  revision: number;
  passes: T.PassNode[];
  producers: T.PassNode[];
  textures: Link[];
  overlays: Link[];
};

export function isRayTracingView(target: Target | null) {
  return !target || target.texture?.userData?.threeRTMainView === true;
}

function foreground(color: T.Node | null, alpha: T.Node | null) {
  if (!(alpha instanceof T.SplitNode) || alpha.components !== "w") return;
  if (color instanceof T.SplitNode && color.components === "xyz") color = color.node;
  if (color instanceof T.RenderOutputNode) color = color.colorNode;
  if (color instanceof T.TextureNode && color === alpha.node) return color;
}

// The second full-size pass may be a weapon, HUD or another view. Only
// discard it as a candidate when the exact same sample supplies its alpha.
function over(node: T.Node) {
  if (node instanceof T.MathNode && node.method === T.MathNode.MIX) {
    const layer = foreground(node.bNode, node.cNode);
    if (layer) return { layer, background: node.aNode };
  }
  // Premultiplied over: fg + bg * (1 - fg.a). Keep independent masks,
  // additive passes and cross-fades ambiguous.
  if (!(node instanceof T.OperatorNode) || node.op !== "+") return;
  for (const [color, product] of [
    [node.aNode, node.bNode],
    [node.bNode, node.aNode],
  ] as const) {
    if (!(product instanceof T.OperatorNode) || product.op !== "*") continue;
    for (const [weight, background] of [
      [product.aNode, product.bNode],
      [product.bNode, product.aNode],
    ] as const) {
      if (!(weight instanceof T.MathNode) || weight.method !== T.MathNode.ONE_MINUS) continue;
      const layer = foreground(color, weight.aNode);
      if (layer) return { layer, background };
    }
  }
}

// Walk the public output graph once per revision. Never run TSL closures to
// discover their inputs. Keep nodes, not textures: passes can swap targets.
function sources(root: T.Node, revision: number): Sources {
  const passes = new Set<T.PassNode>(),
    textures: Link[] = [],
    overlays: Link[] = [];
  const producers = new Set<T.PassNode>();
  const seen = new Set<T.Node>(),
    todo = [root];
  while (todo.length) {
    const node = todo.pop()!;
    if (seen.has(node)) continue;
    seen.add(node);
    const blend = over(node);
    if (blend) {
      overlays.push(blend.layer);
      todo.push(blend.background);
      continue;
    }
    const link = node as Link;
    if (node instanceof T.PassNode) {
      producers.add(node);
      if (node.scope === T.PassNode.COLOR) passes.add(node);
    } else if (link.isPassTextureNode && link.passNode instanceof T.PassNode) {
      if (!link.previousTexture) producers.add(link.passNode);
      // Sampling just a depth, velocity or previous-frame attachment does
      // not request the pass's current lit color.
      if (
        link.passNode.scope === T.PassNode.COLOR &&
        !link.previousTexture &&
        (link.textureName ?? link.value?.name) === "output"
      )
        passes.add(link.passNode);
    } else {
      if (link.isTextureNode && !link.isPassTextureNode) textures.push(link);
      for (const child of node.getChildren()) todo.push(child);
    }
  }
  return { version: root.version, revision, passes: [...passes], producers: [...producers], textures, overlays };
}

// A single owner per renderer. A PassNode draws *inside* the final QuadMesh
// render, so it can be recognized on frame one. With a manually filled HDR
// target the producing draw has already happened. Learn only from an actual
// presentation and require the same scene, camera and target on reuse.
export class HybridViews {
  private readonly graphs = new WeakMap<T.Node, Sources>();
  private readonly writes = new WeakMap<Target, Write>();
  private readonly samples = new WeakMap<Target, number>();
  private readonly size = new T.Vector2();
  private epoch = 0;
  private inside = false;
  private current?: View;
  private next?: View;
  private failure?: string;

  /** Cause of a failed presentation probe, cleared on the next presentation. */
  get viewFailure() {
    return this.failure;
  }

  matches(target: Target | null, scene: T.Object3D, camera: T.Camera) {
    if (!target) return true;
    const flag = target.texture?.userData?.threeRTMainView;
    if (flag !== undefined) return flag === true;
    const view = this.inside ? this.current : this.next;
    return !!view && view.target === target && view.scene === scene && view.camera === camera;
  }

  scene(target: Target | null, scene: T.Scene, camera: T.Camera) {
    if (target?.depthTexture) this.samples.set(target, target.samples || 1);
    if (!this.inside) {
      if (!target) {
        this.next = undefined;
        this.epoch++;
      } else {
        const write = this.writes.get(target);
        if (write && write.target === target && write.epoch === this.epoch) {
          if (write.camera !== camera || write.scene !== scene) write.ambiguous = true;
        } else {
          this.writes.set(target, { target, scene, camera, epoch: this.epoch, ambiguous: false });
        }
      }
    }
    return this.matches(target, scene, camera);
  }

  // A draw to a cube face, array layer or mip is not a new base-color
  // source. Invalidate failed writes too, even when the app catches the
  // error and still presents the old texture.
  draw(renderer: T.WebGPURenderer, scene: T.Scene, camera: T.Camera, submit: (main: boolean) => void) {
    const target = renderer.getRenderTarget();
    if (target && (renderer.getActiveCubeFace?.() || renderer.getActiveMipmapLevel?.())) {
      this.writes.delete(target);
      if (this.next?.target === target) this.next = undefined;
      return submit(false);
    }
    if (target && this.next?.target === target && !this.fullSize(target, renderer)) this.next = undefined;
    try {
      submit(this.scene(target, scene, camera));
    } catch (error) {
      if (target) this.writes.delete(target);
      this.next = undefined;
      throw error;
    }
  }

  private fullSize(target: Target, renderer: T.WebGPURenderer) {
    const v = target.viewport;
    if (
      target.depth !== 1 ||
      target.scissorTest ||
      (target.texture as T.CubeTexture).isCubeTexture ||
      v.x ||
      v.y ||
      v.z !== target.width ||
      v.w !== target.height
    )
      return false;
    renderer.getDrawingBufferSize(this.size);
    return target.width === this.size.x && target.height === this.size.y;
  }

  private refreshSamples(renderer: T.WebGPURenderer, graph: Sources) {
    for (const pass of graph.producers) {
      const previous = this.samples.get(pass.renderTarget);
      if (previous === undefined || previous === (pass.renderTarget.samples || 1)) continue;
      invalidatePassSamples(renderer, pass);
    }
  }

  private select(graph: Sources, renderer: T.WebGPURenderer) {
    // A texture's value can also be a lazy getter implemented by a custom
    // node. Give Three control of that graph if it needs a live builder.
    try {
      return this.selectView(graph, renderer);
    } catch (error) {
      this.failure = failureMessage("presentation input", error);
    }
  }

  private selectView(graph: Sources, renderer: T.WebGPURenderer) {
    if (graph.overlays.some(node => node.value?.renderTarget?.texture.userData.threeRTMainView === true)) return;
    let view: View | undefined;
    for (const p of graph.passes) {
      const target = p.renderTarget;
      if (target.texture.userData.threeRTMainView === false) continue;
      if (view && view.target !== target) return;
      view = { target, scene: p.scene, camera: p.camera };
    }
    // A manually rendered texture blended into the output may be a map,
    // reflection or UI. Only consider a unique full-size scene source.
    for (const node of graph.textures) {
      const target = node.value?.renderTarget;
      if (!target || view?.target === target || target.texture.userData.threeRTMainView === false) continue;
      if (!node.value || (node.value as T.DepthTexture).isDepthTexture) continue;
      // A named MRT beauty attachment need not be attachment zero.
      const output = target.textures.find(t => t.name === "output") ?? target.texture;
      if (node.value !== output) continue;
      const write = this.writes.get(target);
      if (
        !write ||
        write.ambiguous ||
        write.epoch !== this.epoch ||
        !write.target.depthBuffer ||
        this.writes.get(write.target) !== write ||
        write.target.texture.userData.threeRTMainView === false ||
        !this.fullSize(target, renderer) ||
        view?.target === write.target
      )
        continue;
      if (view) return;
      view = write;
    }
    return view;
  }

  private graph(renderer: T.WebGPURenderer, quad: T.QuadMesh) {
    const material = quad.material;
    if (Array.isArray(material)) return;
    const nodeMaterial = material as T.NodeMaterial;
    const root = nodeMaterial.fragmentNode ?? nodeMaterial.outputNode ?? nodeMaterial.colorNode;
    if (root?.isNode) {
      // Custom third-party nodes sometimes need a live builder even to
      // enumerate children. Preserve their normal render in that case.
      try {
        let graph = this.graphs.get(root);
        if (!graph || graph.version !== root.version || graph.revision !== material.version) {
          graph = sources(root, material.version);
          this.graphs.set(root, graph);
        }
        this.refreshSamples(renderer, graph);
        return graph;
      } catch (error) {
        this.graphs.delete(root);
        this.failure = failureMessage("presentation graph", error);
        return;
      }
    }
    // MeshBasicMaterial is also a legal QuadMesh blit. Read the live
    // map every time because ping-pong render targets can switch it.
    if ((material instanceof T.MeshBasicMaterial || material instanceof T.MeshBasicNodeMaterial) && material.map) {
      return {
        version: 0,
        revision: material.version,
        passes: [],
        producers: [],
        textures: [{ value: material.map }],
        overlays: [],
      };
    }
  }

  present(renderer: T.WebGPURenderer, quad: T.QuadMesh, draw: () => void) {
    if (this.inside) return draw();
    this.failure = undefined;
    const target = renderer.getRenderTarget();
    const graph = this.graph(renderer, quad);
    if (target) {
      // A post-processing quad can write a depthless intermediate. Follow
      // its color back to a real scene draw in this presentation, and only
      // promote that draw if a later canvas quad actually samples the result.
      this.writes.delete(target);
      if (this.next?.target === target) this.next = undefined;
      try {
        draw();
      } catch (error) {
        this.next = undefined;
        throw error;
      }
      if (renderer.getActiveCubeFace?.() || renderer.getActiveMipmapLevel?.() || !this.fullSize(target, renderer))
        return;
      const view = graph && this.select(graph, renderer);
      if (!view || view.target === target) return;
      const write = this.writes.get(view.target);
      if (
        write &&
        write.epoch === this.epoch &&
        !write.ambiguous &&
        write.target === view.target &&
        write.scene === view.scene &&
        write.camera === view.camera &&
        this.fullSize(write.target, renderer)
      ) {
        this.writes.set(target, write);
      }
      return;
    }
    const view = graph && this.select(graph, renderer);
    this.inside = true;
    this.current = view;
    this.next = undefined;
    try {
      draw();
      if (view && this.writes.get(view.target) === view) this.next = view;
    } finally {
      this.epoch++;
      this.inside = false;
      this.current = undefined;
    }
  }
}

/** RT shades the normal beauty output. Three still owns the complete MRT
 * shader, attachment order, blend modes and extra per-material outputs. */
export function hasBeautyOutput(renderer: T.WebGPURenderer) {
  const mrt = renderer.getMRT();
  if (!mrt) return true;
  const target = renderer.getRenderTarget();
  return !!(target && mrt.isMRTNode && mrt.has("output") && target.textures.some(t => t.name === "output"));
}
