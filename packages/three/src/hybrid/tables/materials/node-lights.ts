import * as T from "three/webgpu";
import { cameraViewMatrix, cameraWorldMatrix, lights, positionWorld, vec4 } from "three/tsl";
import { compileNodeMaterial, type TSLMaterial } from "../../../tsl.ts";
import { registeredLightNode, type Analytic, type Registered, failureMessage } from "../../../three-compat.ts";
import type { NodeMaterialFrame } from "../../../types.ts";

type Term = { direct: boolean; program: TSLMaterial };
type Source = {
  ctor: Registered;
  references: [string, unknown][];
  node?: Analytic;
  terms?: Term[];
  failure?: string;
  retry?: boolean;
};
class UnsupportedLightInput extends Error {}
type Direct = { lightColor: T.Node<"vec3">; lightDirection: T.Node<"vec3"> };

// Some NodeMaterial subclasses override setupLighting only to choose
// a subset of scene lights before delegating to the inherited model.
// Accept exactly the LightingContextNode returned by that model. Any
// post-light blend, replacement BRDF or dependency on other builder state
// stays in the normal material fallback.
export class LightingSelection {
  private sceneLights?: T.Light[];
  private readonly cache = new WeakMap<
    T.NodeMaterial,
    {
      version: number;
      source: readonly T.Light[];
      selected?: T.LightsNode | null;
      failure?: string;
    }
  >();
  begin() {
    this.sceneLights = undefined;
  }

  failure(material: T.Material) {
    const base = material instanceof T.NodeMaterialInstance ? material.nodeMaterial : material;
    return base instanceof T.NodeMaterial ? this.cache.get(base)?.failure : undefined;
  }

  select(material: T.Material, frame: NodeMaterialFrame) {
    const base = material instanceof T.NodeMaterialInstance ? material.nodeMaterial : material;
    if (
      !(base instanceof T.NodeMaterial) ||
      !base.lights ||
      base.lightsNode ||
      base.setupLighting === T.NodeMaterial.prototype.setupLighting ||
      !frame.scene ||
      !frame.camera
    )
      return;
    if (!this.sceneLights) {
      const items = (this.sceneLights = [] as T.Light[]);
      const camera = frame.camera;
      frame.scene.traverseVisible(o => {
        if (o instanceof T.Light && o.layers.test(camera.layers)) items.push(o);
      });
    }
    const items = this.sceneLights;
    const prior = this.cache.get(base);
    if (
      prior &&
      prior.version === base.version &&
      (prior.source === items ||
        (!prior.failure && items.length === prior.source.length && items.every((l, i) => prior.source[i] === l)))
    ) {
      return prior.selected;
    }
    try {
      const selected = this.trace(base, items);
      this.cache.set(base, { version: base.version, source: items, selected });
      return selected;
    } catch (error) {
      // Share an exception across draws in this view only. A later view can
      // have the same light identities after an application resource loads.
      this.cache.set(base, { version: base.version, source: items, failure: failureMessage("setupLighting", error) });
    }
  }

  private trace(base: T.NodeMaterial, items: T.Light[]) {
    // Supply the light list in isolation. Emission and the environment
    // are already evaluated separately by the secondary surface shader.
    const probe = Object.create(base) as T.NodeMaterial;
    const builder = { lightsNode: lights(items.slice()), material: probe, renderer: { lighting: { enabled: true } } };
    let model: T.LightingModel | undefined, selected: T.LightsNode | undefined;
    Object.defineProperties(probe, {
      emissive: { value: null },
      emissiveNode: { value: null },
      setupMaterialLightings: { value: () => [] },
      setupLightingModel: {
        value: () => {
          selected = builder.lightsNode;
          return (model = base.setupLightingModel());
        },
      },
    });
    const result = probe.setupLighting(builder as unknown as T.NodeBuilder);
    if (
      !(result instanceof T.LightingContextNode) ||
      !selected ||
      !model ||
      result.lightingModel !== model ||
      result.node !== selected ||
      selected.constructor !== T.LightsNode
    )
      return;
    const list = selected.getLights();
    if (list.some(l => !items.includes(l))) return;
    return list.length === items.length && list.every((l, i) => items[i] === l) ? null : selected;
  }
}

// r187 stores the class from Light.registerNode on the light prototype.
// An AnalyticLightNode may emit several independent lights, or nothing
// before an optional field/texture has been supplied. Never infer this
// from a light's class name, intensity, map name or game metadata.
export class RegisteredLights {
  private readonly sources = new WeakMap<T.Light, Source>();

  failure(light: T.Light) {
    return this.sources.get(light)?.failure;
  }

  get(light: T.Light, frame: NodeMaterialFrame) {
    const ctor = registeredLightNode(light);
    if (!ctor || light.castShadow) {
      this.sources.delete(light);
      return;
    }
    const fields = light as T.Light & Record<string, unknown>;
    let source = this.sources.get(light);
    if (!source || source.retry || source.ctor !== ctor || source.references.some(([k, v]) => fields[k] !== v)) {
      // A replaced texture/field changes the graph. In-place uniforms and
      // texture content changes only require a parameter/binding refresh.
      source = { ctor, references: Object.entries(fields).filter(([, v]) => v == null || typeof v === "object") };
      try {
        const node = (source.node = new ctor(light));
        source.terms = compileTerms(node);
        if (!source.terms) source.failure = "unsupported analytic light graph";
      } catch (error) {
        // The caller already deduplicates a light within the current frame.
        // A missing builder capability is permanent for this graph. An
        // exception from an application constructor or setup is not.
        source.failure = failureMessage("light setup", error);
        source.retry = !(error instanceof UnsupportedLightInput);
      }
      this.sources.set(light, source);
    }
    if (!source.node || !source.terms) return;
    if (source.terms.length) {
      try {
        source.node.update(frame as unknown as T.NodeFrame);
        source.failure = undefined;
      } catch (error) {
        source.failure = failureMessage("light update", error);
        return;
      }
    }
    return source.terms;
  }
}

function compileTerms(node: Analytic) {
  const inputs: { color: T.Node<"vec3">; direction?: T.Node<"vec3"> }[] = [];
  // Expose only the two lighting operations that have an exact equivalent
  // at a surface hit. A request for other builder state rejects this entire
  // light instead of accepting a partial set of operations.
  function limited<V extends object>(value: V) {
    return new Proxy(value, {
      get(target, key) {
        if (!Object.hasOwn(target, key)) throw new UnsupportedLightInput("unsupported light input " + String(key));
        return Reflect.get(target, key);
      },
      set() {
        throw new UnsupportedLightInput("unsupported light write");
      },
    });
  }
  const context = limited({
    positionView: cameraViewMatrix.mul(vec4(positionWorld, 1)).xyz,
    irradiance: limited({
      addAssign(color: T.Node<"vec3">) {
        inputs.push({ color });
      },
    }),
  });
  const lightsNode = limited({
    setupDirectLight(_builder: unknown, source: Analytic, data: Direct) {
      if (source !== node || !data.lightDirection?.isNode || !data.lightColor?.isNode)
        throw new UnsupportedLightInput("custom light data");
      inputs.push({ color: data.lightColor, direction: cameraWorldMatrix.transformDirection(data.lightDirection) });
    },
  });
  const result = node.setup(limited({ context, lightsNode, isRayTraced: true }) as unknown as T.NodeBuilder);
  if (result != null) return;
  const terms: Term[] = [];
  for (const { color, direction } of inputs) {
    if (!color?.isNode) return;
    // Reuse the surface compiler's uniform, texture and helper handling.
    // Two vec3 outputs carry the evaluated energy and world direction.
    const m = new T.MeshStandardNodeMaterial();
    m.colorNode = color;
    if (direction) m.emissiveNode = direction;
    const program = compileNodeMaterial(m, { hybrid: { extraParameters: true } });
    if (
      program.dropped.length ||
      program.approximations.length ||
      program.discards ||
      program.perObject ||
      !program.used.includes("colorNode") ||
      (direction && !program.used.includes("emissiveNode"))
    )
      return;
    terms.push({ direct: !!direction, program });
  }
  return terms;
}
