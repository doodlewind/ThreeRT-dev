// The picture in the frame: drawn with Pixi's `Graphics`, once.

import { Container, Graphics, RenderTexture, type Renderer, Sprite } from "pixi.js";
import { BUNNY, BUNNY_COLORS, pixelTexture } from "./bunny.ts";
import { PixelLabel } from "./font.ts";

export function makePoster(renderer: Renderer): RenderTexture {
  const [width, height] = [512, 760];
  const art = new Container();
  const ground = new Graphics().rect(0, 0, width, height).fill(0xf3e9d8);
  ground.circle(256, 330, 178).fill(0xe91e63);
  for (let i = 0; i < 7; i++) ground.rect(70, 372 + i * 22, 372, 4 + i * 2.4).fill(0xf3e9d8);
  const bunny = new Sprite(pixelTexture(BUNNY, BUNNY_COLORS));
  bunny.anchor.set(0.5, 1);
  bunny.scale.set(9);
  bunny.position.set(256, 545);
  const title = new PixelLabel("BUNNY HOP", 0x23162c, 6, null);
  title.position.set((width - title.span * 6) / 2, 600);
  const line = new PixelLabel("2D - 3D - PATH TRACED", 0xe91e63, 2.4, null);
  line.position.set((width - line.span * 2.4) / 2, 682);
  art.addChild(ground, bunny, title, line);
  const target = RenderTexture.create({ width, height, resolution: 1 });
  renderer.render({ container: art, target, clearColor: 0xffffff });
  art.destroy({ children: true });
  return target;
}
