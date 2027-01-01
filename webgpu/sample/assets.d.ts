/// <reference path="../../packages/three/src/virtual/addons.d.ts" />
declare module "*.glb" {
  const data: Uint8Array<ArrayBuffer>;
  export default data;
}
