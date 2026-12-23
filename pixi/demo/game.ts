// BUNNY HOP: an endless runner in plain PixiJS 2D (`Graphics`, `Sprite`, `Container`), 320 x 240. It knows nothing of
// the room it is played in: its picture is a `RenderTexture`, and what is bright in it is what lights the room.

import { Container, Graphics, Sprite, type Texture } from "pixi.js";
import { BUNNY, BUNNY_COLORS, pixelTexture } from "./bunny.ts";
import { PixelLabel } from "./font.ts";

export const WIDTH = 320;
export const HEIGHT = 240;
const GROUND = 192;
const GRAVITY = 900;
const JUMP = 330;
const WORLD_SECONDS = 11;

interface World {
  name: string;
  sky: [number, number];
  sun: number;
  far: number;
  near: number;
  ground: number;
  edge: number;
  crate: number;
}

/** Each a light for the room as much as a place. */
export const WORLDS: World[] = [
  { name: "SUNSET STRIP", sky: [0xff1f7a, 0xffa23c], sun: 0xfff08a, far: 0xc2186a, near: 0x7a1266, ground: 0x3d0b4f, edge: 0xff5fb0, crate: 0xffd23c },
  { name: "AQUA PARK", sky: [0x0a4bff, 0x35f0ff], sun: 0xf0ffff, far: 0x1a7be8, near: 0x0b4fb8, ground: 0x062a78, edge: 0x6ffbff, crate: 0xff7ac0 },
  { name: "NEON JUNGLE", sky: [0x06913f, 0xc6ff3a], sun: 0xffffb0, far: 0x1fa84a, near: 0x0a6a38, ground: 0x043a26, edge: 0x9dff5a, crate: 0xff9a2e },
  { name: "LAVA CORE", sky: [0xa8060a, 0xff7a10], sun: 0xffe05a, far: 0xc22a08, near: 0x6e0c0c, ground: 0x330508, edge: 0xffb02e, crate: 0x7ae0ff },
  { name: "STAR GARDEN", sky: [0x3a10b8, 0xc05cff], sun: 0xffffff, far: 0x5a2ad0, near: 0x35128c, ground: 0x1a0850, edge: 0xe08cff, crate: 0x7affc8 },
];

const CARROT = ["...g.g..", "..ggggg.", "...ggg..", "..ooooo.", "..ohooo.", "..oohoo.", "...ooo..", "...oho..", "....o...", "....o..."];
const CARROT_COLORS: Record<string, [number, number, number]> = { g: [70, 230, 90], o: [255, 120, 20], h: [255, 190, 90] };

/** Numbers from a seed: a recording plays the same game every time. */
export function randomFrom(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const mix = (a: number, b: number, t: number) => {
  let out = 0;
  for (const shift of [16, 8, 0]) out |= Math.round(((a >> shift) & 255) * (1 - t) + ((b >> shift) & 255) * t) << shift;
  return out;
};

interface Thing {
  node: Container;
  kind: "crate" | "carrot" | "cloud";
  x: number;
  y: number;
  width: number;
  height: number;
  speed: number;
}

interface Spark {
  node: Sprite;
  vx: number;
  vy: number;
  life: number;
}

export class BunnyHop {
  readonly stage = new Container();
  /** The game plays itself until someone presses. */
  demo = true;
  world = 0;
  score = 0;
  best = 4200;

  private readonly random: () => number;
  private readonly backdrop = new Container();
  private readonly things = new Container();
  private readonly sparks = new Container();
  private readonly flash = new Graphics().rect(0, 0, WIDTH, HEIGHT).fill(0xffffff);
  private readonly ears: Sprite;
  private readonly shadow = new Graphics().ellipse(0, 0, 12, 2.5).fill({ color: 0x000000, alpha: 0.35 });
  private readonly carrot: Texture = pixelTexture(CARROT, CARROT_COLORS);
  private readonly dot: Texture = pixelTexture(["w"], { w: [255, 255, 255] });
  private readonly scoreText = new PixelLabel("", 0xffffff, 1);
  private readonly bestText = new PixelLabel("", 0xffffff, 1);
  private readonly banner = new PixelLabel("", 0xffffff, 2);
  private readonly prompt = new PixelLabel("PRESS SPACE", 0xffffff, 1);
  private layers: { node: Container; speed: number; span: number }[] = [];
  private list: Thing[] = [];
  private live: Spark[] = [];

  private y = GROUND;
  private vy = 0;
  private jumps = 0;
  private speed = 120;
  private time = 0;
  private worldTime = 0;
  private bannerTime = 2;
  private gap = 160;
  private over = 0;
  private glare = 0;

  constructor(seed = 7, world = 0) {
    this.random = randomFrom(seed);
    this.ears = new Sprite(pixelTexture(BUNNY, BUNNY_COLORS));
    this.ears.anchor.set(0.5, 1);
    this.stage.addChild(this.backdrop, this.shadow, this.things, this.ears, this.sparks, this.scoreText, this.bestText, this.banner, this.prompt, this.flash);
    this.scoreText.position.set(16, 14);
    this.bestText.position.set(WIDTH - 16 - 59, 14);
    this.prompt.position.set((WIDTH - 65) / 2, 216);
    this.enter(world);
    this.glare = 0;
  }

  /** Space, a click, a gamepad's button. */
  press(): void {
    if (this.over > 0) return;
    if (this.demo) {
      this.demo = false;
      this.score = 0;
    }
    this.jump();
  }

  /** The next world: its colours are the room's light from the next frame on. */
  enter(world: number): void {
    this.world = ((world % WORLDS.length) + WORLDS.length) % WORLDS.length;
    this.worldTime = 0;
    this.bannerTime = 2.4;
    this.glare = 0.55;
    const { name } = WORLDS[this.world]!;
    this.banner.text = name;
    this.banner.position.set(Math.round((WIDTH - this.banner.span * 2) / 2), 62);
    this.paint(WORLDS[this.world]!);
  }

  update(dt: number): void {
    dt = Math.min(dt, 0.05);
    this.time += dt;
    this.worldTime += dt;
    if (this.worldTime > WORLD_SECONDS && !this.over) this.enter(this.world + 1);
    if (this.over > 0) {
      this.over -= dt;
      if (this.over <= 0) this.restart();
    }
    const run = this.over > 0 ? 0 : this.speed * dt;
    this.speed = Math.min(210, this.speed + dt * 1.5);
    if (!this.over) this.score += run * 0.5;

    for (const { node, speed, span } of this.layers) node.x = -(((this.time * this.speed * speed) % span) + span) % span;
    this.spawn(run);
    this.move(run, dt);
    this.fall(dt);
    this.burn(dt);

    this.glare = Math.max(0, this.glare - dt * 0.9);
    this.flash.alpha = this.glare;
    this.flash.visible = this.glare > 0;
    this.bannerTime -= dt;
    this.banner.visible = this.bannerTime > 0 || this.over > 0;
    this.prompt.visible = this.demo && this.time % 1.2 < 0.8;
    this.best = Math.max(this.best, this.score);
    this.scoreText.text = String(Math.floor(this.score)).padStart(6, "0");
    this.bestText.text = `HI ${String(Math.floor(this.best)).padStart(6, "0")}`;
  }

  private jump(): void {
    if (this.jumps >= 2) return;
    this.jumps++;
    this.vy = -JUMP * (this.jumps === 2 ? 0.85 : 1);
    for (let i = 0; i < 6; i++) this.spark(72, this.y - 1, 0xffffff, 40, -30);
  }

  private restart(): void {
    this.over = 0;
    this.demo = true;
    this.score = 0;
    this.speed = 120;
    for (const thing of this.list) thing.node.destroy();
    this.list = [];
    this.gap = 200;
    this.enter(this.world);
  }

  private spawn(run: number): void {
    this.gap -= run;
    if (this.gap > 0) return;
    const at = WIDTH + 24;
    const tall = this.random() < 0.35 ? 2 : 1;
    const colour = WORLDS[this.world]!.crate;
    const crate = new Graphics();
    for (let i = 0; i < tall; i++) {
      crate.rect(0, -18 * (i + 1), 18, 18).fill(mix(colour, 0x000000, 0.55));
      crate.rect(1, -18 * (i + 1) + 1, 16, 16).fill(colour);
      crate.rect(4, -18 * (i + 1) + 4, 10, 10).fill(mix(colour, 0x000000, 0.3));
      crate.rect(4, -18 * (i + 1) + 4, 10, 2).fill(mix(colour, 0xffffff, 0.6));
    }
    this.put("crate", crate, at, GROUND, 18, 18 * tall, 1);
    const carrots = 3 + Math.floor(this.random() * 3);
    for (let i = 0; i < carrots; i++) {
      const sprite = new Sprite(this.carrot);
      sprite.scale.set(1.5);
      const t = i / (carrots - 1);
      this.put("carrot", sprite, at + 9 + (t - 0.5) * 90 - 6, GROUND - 42 - tall * 12 - 26 * Math.sin(t * Math.PI), 12, 15, 1);
    }
    this.gap = 170 + this.random() * 120;
  }

  private put(kind: Thing["kind"], node: Container, x: number, y: number, width: number, height: number, speed: number): void {
    node.position.set(x, y);
    this.things.addChild(node);
    this.list.push({ node, kind, x, y, width, height, speed });
  }

  private move(run: number, dt: number): void {
    const keep: Thing[] = [];
    for (const thing of this.list) {
      thing.x -= run * thing.speed;
      thing.node.x = Math.round(thing.x);
      if (thing.kind === "carrot") thing.node.y = Math.round(thing.y + Math.sin(this.time * 6 + thing.x * 0.05) * 2);
      if (thing.kind === "crate" && this.demo && !this.over && this.y >= GROUND && thing.x - 72 < 34 + this.speed * 0.06 && thing.x > 72) this.jump();
      const near = thing.x < 72 + 9 && thing.x + thing.width > 72 - 9;
      if (near && !this.over) {
        if (thing.kind === "carrot" && this.y - 34 < thing.y + thing.height && this.y > thing.y) {
          this.score += 100;
          for (let i = 0; i < 10; i++) this.spark(thing.x + 6, thing.y + 7, i % 2 ? 0xffb03c : 0xffffff, 90, 0);
          thing.node.destroy();
          continue;
        }
        if (thing.kind === "crate" && this.y > thing.y - thing.height + 4) this.crash();
      }
      if (thing.x < -40) thing.node.destroy();
      else keep.push(thing);
    }
    this.list = keep;
    void dt;
  }

  private crash(): void {
    this.over = 1.8;
    this.glare = 0.8;
    this.banner.text = "GAME OVER";
    this.banner.position.set(Math.round((WIDTH - this.banner.span * 2) / 2), 62);
    for (let i = 0; i < 40; i++) this.spark(72, this.y - 18, [0xffffff, 0xffd23c, 0xff5a2e][i % 3]!, 190, -60);
  }

  private fall(dt: number): void {
    this.vy += GRAVITY * dt;
    this.y += this.vy * dt;
    if (this.y >= GROUND) {
      this.y = GROUND;
      this.vy = 0;
      this.jumps = 0;
    }
    const grounded = this.y >= GROUND;
    const hop = grounded && !this.over ? Math.abs(Math.sin(this.time * 14)) : 0;
    this.ears.visible = this.over <= 0;
    this.ears.position.set(72, Math.round(this.y - hop * 5));
    this.ears.scale.set(1, grounded ? 1 - (1 - hop) * 0.06 : 1.06);
    this.ears.rotation = grounded ? 0 : Math.max(-0.22, Math.min(0.22, this.vy * 0.0007));
    this.shadow.position.set(72, GROUND + 2);
    this.shadow.scale.set(Math.max(0.35, 1 - (GROUND - this.y) / 130), 1);
  }

  private spark(x: number, y: number, tint: number, speed: number, lift: number): void {
    const node = new Sprite(this.dot);
    const size = 2 + Math.floor(this.random() * 2);
    node.scale.set(size);
    node.tint = tint;
    node.position.set(x, y);
    this.sparks.addChild(node);
    const angle = this.random() * Math.PI * 2;
    const pace = speed * (0.4 + this.random() * 0.6);
    this.live.push({ node, vx: Math.cos(angle) * pace, vy: Math.sin(angle) * pace + lift, life: 0.35 + this.random() * 0.4 });
  }

  private burn(dt: number): void {
    this.live = this.live.filter((spark) => {
      spark.life -= dt;
      if (spark.life <= 0) {
        spark.node.destroy();
        return false;
      }
      spark.vy += 320 * dt;
      spark.node.x += spark.vx * dt;
      spark.node.y += spark.vy * dt;
      return true;
    });
  }

  /** The backdrop of a world: a sky in bands, a sun, two ranges of hills and the ground, each at its own pace. */
  private paint(world: World): void {
    for (const child of this.backdrop.removeChildren()) child.destroy({ children: true });
    this.layers = [];
    const sky = new Graphics();
    const bands = 14;
    for (let i = 0; i < bands; i++) sky.rect(0, Math.floor((i * GROUND) / bands), WIDTH, Math.ceil(GROUND / bands) + 1).fill(mix(world.sky[0], world.sky[1], i / (bands - 1)));
    const sun = new Graphics();
    for (let y = -34; y <= 34; y += 2) {
      if (y > 4 && (y / 2) % 4 === 0) continue;
      const half = Math.round(Math.sqrt(Math.max(0, 34 * 34 - y * y)));
      sun.rect(226 - half, 112 + y, half * 2, 2).fill(mix(world.sun, world.sky[1], Math.max(0, y) / 60));
    }
    this.backdrop.addChild(sky, sun);
    if (this.world === 4) {
      const stars = new Graphics();
      for (let i = 0; i < 50; i++) stars.rect(Math.floor(this.random() * WIDTH), Math.floor(this.random() * 130), i % 4 ? 1 : 2, i % 4 ? 1 : 2).fill(0xffffff);
      this.backdrop.addChild(stars);
    }
    this.layer(0.05, 160, (g, x) => {
      for (const [dx, dy, w] of [[10, 34, 34], [16, 29, 18], [92, 52, 44], [102, 46, 20]] as const) g.rect(x + dx, dy, w, 6).fill({ color: 0xffffff, alpha: 0.7 });
    });
    this.layer(0.16, 160, (g, x) => {
      for (let i = 0; i < 40; i++) {
        const h = Math.round((26 + 20 * Math.sin((i / 40) * Math.PI * 2) + 9 * Math.sin((i / 40) * Math.PI * 6)) / 3) * 3;
        g.rect(x + i * 4, GROUND - h - 6, 4, h + 6).fill(world.far);
      }
    });
    this.layer(0.42, 128, (g, x) => {
      for (let i = 0; i < 32; i++) {
        const h = Math.round((12 + 9 * Math.sin((i / 32) * Math.PI * 4 + 1)) / 2) * 2;
        g.rect(x + i * 4, GROUND - h, 4, h).fill(world.near);
      }
      for (const dx of [22, 86]) {
        g.rect(x + dx, GROUND - 38, 4, 38).fill(world.near);
        for (const [ox, oy, w] of [[-10, -42, 24], [-14, -38, 10], [8, -38, 10], [-4, -46, 12]] as const) g.rect(x + dx + ox, GROUND + oy, w, 4).fill(world.near);
      }
    });
    this.layer(1, 32, (g, x) => {
      g.rect(x, GROUND, 32, HEIGHT - GROUND).fill(world.ground);
      g.rect(x, GROUND, 32, 4).fill(world.edge);
      g.rect(x, GROUND + 4, 16, 3).fill(mix(world.edge, world.ground, 0.5));
      g.rect(x + 6, GROUND + 14, 9, 3).fill(mix(world.ground, world.edge, 0.25));
      g.rect(x + 20, GROUND + 26, 7, 3).fill(mix(world.ground, world.edge, 0.2));
    });
  }

  private layer(speed: number, span: number, draw: (g: Graphics, x: number) => void): void {
    const node = new Graphics();
    for (let x = 0; x < WIDTH + span; x += span) draw(node, x);
    this.backdrop.addChild(node);
    this.layers.push({ node, speed, span });
  }
}
