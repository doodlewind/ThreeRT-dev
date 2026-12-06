export * from "./bridge.ts";
export { ConsoleRenderer, RSXRenderer } from "./renderer.ts";
export {
  detectConsoleBackend,
  registerConsoleRenderer,
  type ConsoleBackendProfile,
} from "./capabilities.ts";
