// The PixiJS bunny (its examples' sprite, MIT: THIRD_PARTY_NOTICES.md), as rows of palette letters: the sprite of the game and the
// figures that stand in the room.

import { BufferImageSource, Texture } from "pixi.js";

export const BUNNY_COLORS: Record<string, [number, number, number]> = {
  k: [0, 0, 0],
  d: [133, 94, 3],
  b: [184, 131, 4],
  l: [235, 166, 5],
  w: [255, 255, 255],
};

export const BUNNY = [
  "......kkkkk....kkkkk......",
  ".....kbllllk..klllllk.....",
  ".....kbwwwlk..kbwwwlk.....",
  ".....kbwwwlk..kbwwwlk.....",
  ".....kbwwwlk..kbwwwlk.....",
  ".....kbwwwbk..kbwwwlk.....",
  ".....kbbwbbbkkbbbwblk.....",
  ".....kbbbbbbbbbbbbblk.....",
  ".....kbbbbbbbbbbbbblk.....",
  ".....kbbbbbbbbbbbbblk.....",
  ".....kbbbkbbbbbbkbblk.....",
  ".....kbbbkbbbbbbkbblk.....",
  ".....kbbbbbbbbbbbbblk.....",
  ".....kbbbbbkkkkbbbblk.....",
  ".kkkkbbbbbbbwwbbbbbblkkkk.",
  "kddddbbbbbbbwwbbbbbbbllllk",
  "kdddddbbbbbbbbbbbbbbbbbbbk",
  ".kkkkddbbbbbbbbbbbbbbkkkk.",
  ".....kddbbblllllbbbbk.....",
  ".....kddbblwwwwwllbbk.....",
  ".....kddblwwwwwwwlbbk.....",
  ".....kddblwwwwwwwlbbk.....",
  ".....kddblwwwwwwwlbbk.....",
  ".....kddblwwwwwwwlbbk.....",
  ".....kddblwwwwwwwlbbk.....",
  ".....kddblwwwwwwwlbbk.....",
  ".....kddbblwwwwwlbbbk.....",
  ".....kddbbblllllbbbbk.....",
  ".....kddbbbbbbbbbbbbk.....",
  ".....kddbbbddddddbbbk.....",
  ".....kddbbddddddddbbk.....",
  ".....kddbkkkkkkkkddbk.....",
  ".....kddk........kddk.....",
  ".....kddk........kddk.....",
  ".....kddk........kddk.....",
  ".....kddk........kddk.....",
  "......kk..........kk......",
];

/** Rows of palette letters as a texture with hard pixels; `.` and unknown letters are clear. */
export function pixelTexture(rows: readonly string[], colors: Record<string, [number, number, number]>): Texture {
  const [width, height] = [Math.max(...rows.map((r) => r.length)), rows.length];
  const data = new Uint8Array(width * height * 4);
  rows.forEach((row, y) =>
    [...row].forEach((letter, x) => {
      const color = colors[letter];
      if (color) data.set([...color, 255], (y * width + x) * 4);
    }),
  );
  return new Texture({ source: new BufferImageSource({ resource: data, width, height, format: "rgba8unorm", scaleMode: "nearest", alphaMode: "no-premultiply-alpha" }) });
}
