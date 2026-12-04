import { defineHostConfig } from "@pocketjs/framework/host-config";

// Three.js r187 hardware GXM 3D showcase for PlayStation Vita with PocketJS 2x Retina SolidJS HUD.
export default defineHostConfig({
  hosts: ["vita"],
  app: {
    id: "dev.pocket-nexus.vita-three-showcase",
    title: "Three.js r187 Vita Showcase",
    version: "0.1.0",
    entry: "main.tsx",
    output: "vita-three-showcase",
    framework: "solid",
    viewport: {
      fixed: { logical: [[480, 272]], presentation: "integer-fit" },
    },
    features: [
      "text.glyphs.baked",
      "input.buttons",
      "input.analog.left",
      "input.touch",
    ],
  },
});
