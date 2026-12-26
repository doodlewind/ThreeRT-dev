// The showcase's painted textures. A build paints them once and keeps their
// texels beside the assets: a loop over 65536 texels takes QuickJS a second here.
import * as THREE from "three";
import * as painted from "../../showcase/textures.ts";

declare const __asset: (name: string) => Uint8Array | undefined;
declare const __keep: ((name: string, bytes: Uint8Array) => void) | undefined;

const kept = <A extends unknown[]>(name: string, paint: (...args: A) => THREE.DataTexture) => (...args: A): THREE.DataTexture => {
  const file = `painted.${[name, ...args.filter((a) => typeof a === "number")].join("-")}`;
  const texels = __asset(file);
  if (!texels) {
    const made = paint(...args), { data, width, height } = made.image as { data: Uint8Array; width: number; height: number };
    const copy = new Uint8Array(12 + data.length);
    new Uint32Array(copy.buffer, 0, 3).set([width, height, made.wrapT]);
    copy.set(data, 12);
    __keep?.(file, copy);
    return made;
  }
  const [width, height, wrapT] = new Uint32Array(texels.buffer, texels.byteOffset, 3);
  const t = new THREE.DataTexture(texels.subarray(12), width, height, THREE.RGBAFormat);
  t.wrapS = THREE.RepeatWrapping;
  t.wrapT = wrapT as THREE.Wrapping;
  t.magFilter = THREE.LinearFilter;
  t.needsUpdate = true;
  return t;
};
export const createMarbleTileTexture = kept("marble", painted.createMarbleTileTexture);
export const createPlanetTexture = kept("planet", painted.createPlanetTexture);
export const createRingTexture = kept("ring", painted.createRingTexture);
export const createTechPanelTexture = kept("panel", painted.createTechPanelTexture);
export const createOutdoorStudioEnvMap = kept("studio", painted.createOutdoorStudioEnvMap);
export const createCloudTexture = kept("clouds", painted.createCloudTexture);
