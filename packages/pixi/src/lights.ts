import type { Light, PointLight, SpotLight } from "@pixi/3d";
import { linearRgb } from "./color.ts";
import type { LightDesc } from "./engine.ts";

/**
 * A light as the engine's; null for an ambient one, which is sky (`environment.ts`). Both take three.js's units.
 * `authored`: shadows as the light's `castShadow` says. Otherwise every light casts them: Pixi's flag is what a shadow
 * map costs, and its point lights have none to turn on.
 */
export function lightDesc(light: Light, authored: boolean): LightDesc | null {
  const common = { color: linearRgb(light.color), intensity: light.intensity, castShadow: authored ? light.castShadow : true };
  switch (light.type) {
    case "directional":
      return { ...common, type: "directional", angularDiameter: 0.5357 };
    case "point": {
      const { radius, range } = light as PointLight;
      return { ...common, type: "point", radius: Math.max(radius, 0.01), range };
    }
    case "spot": {
      const { radius, range, coneAngle, penumbra } = light as SpotLight;
      return { ...common, type: "spot", radius: Math.max(radius, 0.01), range, angle: (coneAngle * Math.PI) / 180, penumbra };
    }
    default:
      return null;
  }
}
