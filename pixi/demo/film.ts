// The launch film's shots: a camera, a wipe, the words and what the game does, by time. `--query shot=<name>` plays
// one (tools/film-pixi.ts records them all and cuts them together). Lengths and the worlds' changes are whole bars of
// its music: 1.8 s.

import type { BunnyHop } from "./game.ts";
import type { Room } from "./room.ts";

export interface Frame {
  from: readonly [number, number, number];
  to: readonly [number, number, number];
  fov: number;
  /** Metres to what is sharp; the distance to `to` unless given. */
  focus?: number;
  /** 0: everything is sharp. */
  fStop?: number;
  split?: number;
  lamp?: number;
  /** Over the demo's own. */
  exposure?: number;
  /** Darkens the foot of the picture, for words over something bright. */
  shade?: boolean;
  caption?: Caption;
}

export interface Caption {
  title: string;
  line?: string;
  alpha: number;
  /** Large and in the middle, the picture dimmed behind it. */
  card?: "title" | "code";
}

export interface Shot {
  seconds: number;
  seed?: number;
  world?: number;
  play(time: number, on: { game: BunnyHop; room: Room }): Frame;
}

type V = readonly [number, number, number];
const clamp = (t: number) => Math.min(1, Math.max(0, t));
const ease = (t: number) => clamp(t) ** 3 * (clamp(t) * (clamp(t) * 6 - 15) + 10);
const lerp = (a: V, b: V, t: number): V => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
const mix = (a: number, b: number, t: number) => a + (b - a) * t;
const words = (time: number, from: number, to: number, title: string, line?: string): Caption | undefined => {
  const alpha = Math.min(clamp((time - from) / 0.35), clamp((to - time) / 0.35));
  return alpha > 0 ? { title, line, alpha } : undefined;
};
/** Into world `n` at `at`, once. */
const change = (game: BunnyHop, time: number, times: readonly (readonly [at: number, world: number])[]) => {
  const due = times.filter(([at]) => time >= at).pop();
  if (due && game.world !== due[1]) game.enter(due[1]);
};

const WIDE: V = [-0.42, 1.1, 1.95];
const LOOK: V = [0, 0.93, 0.05];

export const SHOTS: Record<string, Shot> = {
  still: {
    seconds: 1,
    play: () => ({ from: WIDE, to: LOOK, fov: 42, split: Number(new URLSearchParams(location.search).get("split") ?? 0) }),
  },
  // A 2D game, flat on the screen; then what it is on, and what it does to the room.
  reveal: {
    seconds: 7.2,
    play: (time, { room }) => {
      const out = ease((time - 1.7) / 4);
      const [x, y, z] = room.tv;
      const facing: V = [x - 0.581 * 0.33, y, z + 0.814 * 0.33];
      return {
        from: lerp(facing, WIDE, out),
        to: lerp([x, y, z], LOOK, ease((time - 1.9) / 3.6)),
        fov: 42,
        caption: words(time, 0.3, 2.3, "A PixiJS 2D game.") ?? words(time, 4.4, 7, "The room is PixiJS 3D.", "ThreeRT path-traces it."),
      };
    },
  },
  worlds: {
    seconds: 9,
    world: 0,
    seed: 11,
    play: (time, { game }) => {
      change(game, time, [[1.8, 1], [3.6, 2], [5.4, 3], [7.2, 4]]);
      const t = time / 9;
      return {
        from: lerp([-0.72, 1.02, 1.72], [-0.12, 1.12, 1.72], t),
        to: lerp([-0.1, 0.92, 0.05], [0.02, 0.92, 0.05], t),
        fov: 40,
        fStop: 8,
        caption: words(time, 0.4, 4.2, "Every sprite is a light source.", "The game's RenderTexture lights the scene, live."),
      };
    },
  },
  bunnies: {
    seconds: 5.4,
    world: 1,
    seed: 5,
    play: (time, { game }) => {
      change(game, time, [[1.8, 0], [3.6, 2]]);
      const t = time / 5.4;
      const from = lerp([-0.36, 0.86, 0.98], [-0.2, 0.84, 0.92], t);
      return { from, to: [0.0, 0.79, 0.2], fov: 30, focus: mix(0.82, 0.76, t), fStop: 2.8, caption: words(time, 0.3, 5.1, "Refraction. Reflection. Soft shadows.") };
    },
  },
  wipe: {
    seconds: 7.2,
    world: 3,
    seed: 3,
    play: (time) => {
      const split = time < 1 ? 1 : time < 4 ? mix(1, 0.14, ease((time - 1) / 3)) : time < 5.7 ? mix(0.14, 0.62, ease((time - 4) / 1.6)) : mix(0.62, 0, ease((time - 5.7) / 1.2));
      const t = time / 7.2;
      return { from: lerp([-0.5, 1.12, 1.98], [-0.34, 1.1, 1.9], t), to: LOOK, fov: 42, split };
    },
  },
  floor: {
    seconds: 5.4,
    world: 4,
    seed: 21,
    play: (time, { game }) => {
      change(game, time, [[1.8, 1], [3.6, 0]]);
      const t = time / 5.4;
      return {
        from: lerp([-0.98, 0.5, 2.15], [-0.7, 0.56, 2.05], t),
        to: [-0.08, 0.33, 0.6],
        fov: 40,
        focus: 1.25,
        fStop: 5.6,
        lamp: 1 - 0.8 * ease((time - 0.8) / 1.2),
        exposure: 1.9,
        shade: true,
        caption: words(time, 0.3, 5.1, "Pixi draws it. Pixi lights it.", "One canvas, one GPU device, no copies through the CPU."),
      };
    },
  },
  code: {
    seconds: 5.4,
    world: 2,
    seed: 9,
    play: (time) => ({ from: [-0.36, 0.86, 0.98], to: [0.0, 0.79, 0.2], fov: 30, focus: 0.4, fStop: 1.4, caption: { title: "", alpha: ease(time / 0.6), card: "code" } }),
  },
  end: {
    seconds: 5.4,
    world: 0,
    seed: 7,
    play: (time) => ({
      from: lerp(WIDE, [-0.5, 1.12, 2.1], time / 5.4),
      to: LOOK,
      fov: 42,
      caption: { title: "PixiJS 3D  +  ThreeRT", line: "Hardware path tracing for PixiJS 3D scenes", alpha: ease((time - 0.4) / 0.8), card: "title" },
    }),
  },
};
