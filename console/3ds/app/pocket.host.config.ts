import { defineHostConfig } from "@pocketjs/framework/host-config";

export default defineHostConfig({
  host: "3ds-runtime",
  app: {
    id: "dev.threert.console-3ds",
    title: "ThreeRT 3DS",
    version: "0.1.0",
    entry: "main.tsx",
    output: "threert-3ds",
    framework: "solid",
    viewport: { fixed: { logical: [400, 240], presentation: "native" } },
    surfaces: { auxiliary: { fixed: { logical: [320, 240], presentation: "native" } } },
    features: [
      "text.glyphs.baked",
      "input.buttons",
      "display.auxiliary",
      "input.touch.auxiliary",
      "input.analog.left",
    ],
  },
});
