import type { Layout } from "threert-vc4/tsl";

/** One vertex: `Geometry::pack` in threert-vc4's src/three/scene.rs. */
export const vertex: Layout = {
  words: 8,
  attributes: {
    position: { word: 0, format: "f32", size: 3 },
    normal: { word: 3, format: "i16n", size: 3 },
    uv: { word: 5, format: "i16", size: 2, scale: "uvScale", offset: "uvOffset" },
    tangent: { word: 6, format: "u8n", size: 4 },
    color: { word: 7, format: "u8n", size: 4 },
  },
};
