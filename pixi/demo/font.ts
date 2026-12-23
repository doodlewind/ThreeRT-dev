// A 5 x 7 pixel font: `label("SCORE 01", 0xffffff)` is a container of sprites, one a letter.

import { Container, Sprite, type Texture } from "pixi.js";
import { pixelTexture } from "./bunny.ts";

// Seven rows of five bits a glyph.
const GLYPHS: Record<string, string> = {
  A: "0e11111f111111", B: "1e11111e11111e", C: "0e11101010110e", D: "1e11111111111e", E: "1f10101e10101f", F: "1f10101e101010", G: "0e11101711110f",
  H: "1111111f111111", I: "0e04040404040e", J: "0702020202120c", K: "11121418141211", L: "1010101010101f", M: "111b1515111111", N: "11111915131111",
  O: "0e11111111110e", P: "1e11111e101010", Q: "0e11111115120d", R: "1e11111e141211", S: "0f10100e01011e", T: "1f040404040404", U: "1111111111110e",
  V: "11111111110a04", W: "1111111515150a", X: "11110a040a1111", Y: "1111110a040404", Z: "1f01020408101f",
  0: "0e11131519110e", 1: "040c040404040e", 2: "0e11010204081f", 3: "1f02040201110e", 4: "02060a121f0202", 5: "1f101e0101110e", 6: "0608101e11110e",
  7: "1f010204080808", 8: "0e11110e11110e", 9: "0e11110f01020c", "!": "04040404040004", "-": "0000001f000000", ".": "00000000000c0c", ":": "000c0c000c0c00",
  "/": "00010204081000", "+": "0004041f040400",
};

const textures = new Map<string, Texture>();

function glyph(letter: string): Texture | null {
  let texture = textures.get(letter);
  const code = GLYPHS[letter];
  if (!texture && code) {
    const rows = code.match(/../g)!.map((hex) => parseInt(hex, 16).toString(2).padStart(5, "0").replace(/0/g, ".").replace(/1/g, "w"));
    textures.set(letter, (texture = pixelTexture(rows, { w: [255, 255, 255] })));
  }
  return texture ?? null;
}

/** A line of the font that is written again only when its words change. */
export class PixelLabel extends Container {
  private shown = "";
  private readonly ink: number;
  private readonly shade: number | null;

  constructor(text: string, ink = 0xffffff, scale = 1, shade: number | null = 0x000000) {
    super();
    this.ink = ink;
    this.shade = shade;
    this.scale.set(scale);
    this.text = text;
  }

  set text(text: string) {
    if (text === this.shown) return;
    this.shown = text;
    for (const child of this.removeChildren()) child.destroy();
    for (const [offset, tint] of [[1, this.shade], [0, this.ink]] as const) {
      if (tint === null) continue;
      [...text].forEach((letter, i) => {
        const texture = glyph(letter);
        if (!texture) return;
        const sprite = new Sprite(texture);
        sprite.tint = tint;
        sprite.position.set(i * 6 + offset, offset);
        this.addChild(sprite);
      });
    }
  }

  /** The width of the line in the font's pixels, before `scale`. */
  get span(): number {
    return this.shown.length * 6 - 1;
  }
}
