// tsn puts console/ps3/aot/host.ts in the place of this module. `types` has node's own too, for the tools.
declare module "node:wasi" {
  export * from "console-host";
}
