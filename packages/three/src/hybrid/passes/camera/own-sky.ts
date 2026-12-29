// A material can have a strength of its own for the environment: three.js takes that from `envMapIntensity` when the
// material carries the environment of the scene as its `envMap`. It is still the same sky, so its light comes from the
// rays, which find what blocks it. They bring it as strong as the scene has it, together with the light of everything
// else. What the open sky would give is the most of it that can be sky, and only that much follows the material.
import * as T from "three/webgpu";
import { uniform } from "three/tsl";
import { gatheredRadiance, skyRatio } from "../../shared/receiver.ts";
import type { Builder } from "../../../three-compat.ts";

type Light = T.Node<"vec3">;

// Three shares a shader between materials whose maps differ, so each draw has to compare them.
const ratio = uniform(1).onObjectUpdate(({ material, scene }) => skyRatio(material, scene));

/** Whether the rays bring the environment of a draw. */
export const sharesSky = ratio.greaterThan(0);

/** Whether that depends on the draw. */
export function carriesMap(material: T.Material) {
  const m = material as T.MeshStandardMaterial & T.MeshStandardNodeMaterial;
  return !!m.isMeshStandardMaterial && !!m.envMap && !m.envNode;
}

/** What the open sky gives the gloss, the clear coat if there is one, and the diffuse light, as strong as the scene has
 * it. Three makes a lighting model anew for each material. */
const open = new WeakMap<T.LightingModel, Light[]>();

function lobes(builder: Builder) {
  const { irradiance } = builder.context as unknown as { irradiance: Light };
  return [...gatheredRadiance(builder as unknown as T.NodeBuilder), irradiance];
}

/** Notes the light of the environment as it comes in. */
export function noteSky(builder: Builder) {
  const { lightingModel: model, materialLightings } = builder.context;
  if (!model || !carriesMap(builder.material)) return;
  for (const source of materialLightings ?? []) {
    if (!(source instanceof T.EnvironmentNode)) continue;
    const { setup } = source;
    source.setup = b => {
      const gathered = lobes(b as unknown as Builder), before = gathered.map(lobe => lobe.toVar());
      const result = setup.call(source, b);
      open.set(model, gathered.map((lobe, i) => lobe.sub(before[i]!).div(ratio.max(1e-4)).toVar()));
      return result;
    };
  }
}

/** The light of the rays for the diffuse lobe, or for the gloss or the coat by its index, with the sky in it as strong
 * as the material has it. */
export function ownStrength(builder: Builder, light: Light, lobe: "diffuse" | number): Light {
  const sky = open.get(builder.context.lightingModel!)?.at(lobe === "diffuse" ? -1 : lobe);
  return sky ? raise(light, sky) : light;
}

const raise = (light: Light, sky: Light) => light.add(light.min(sky).mul(ratio.sub(1)));

/** Around steps that put light from the rays in place of what a see-through surface has gathered. They work at the
 * strength of the scene. A map of another kind stays as it is. */
export function keepStrength(builder: Builder, replace: () => void) {
  const model = builder.context.lightingModel;
  if (!model || !carriesMap(builder.material)) return replace();
  const { indirect } = model;
  let before: Light[];
  model.indirect = function (b) {
    lobes(b as unknown as Builder).forEach((lobe, i) => lobe.assign(sharesSky.select(raise(lobe, open.get(model)![i]!), before[i]!)));
    indirect.call(this, b);
  };
  replace();
  const replaced = model.indirect;
  model.indirect = function (b) {
    const gathered = lobes(b as unknown as Builder);
    before = gathered.map(lobe => lobe.toVar());
    gathered.forEach((lobe, i) => lobe.subAssign(open.get(model)![i]!.mul(ratio.sub(1))));
    replaced.call(this, b);
  };
}
