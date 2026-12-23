// "Every sprite is a light": a PixiJS 2D game on a television in a PixiJS 3D room, path-traced by ThreeRT.
//
// Space or a click jumps. Drag looks around, C wipes between Pixi's raster renderer and the path tracer, L is the lamp,
// N the next world. `?shot=<name>` plays a shot of film.ts instead.

import { Camera3D } from "@pixi/3d";
import { BloomEffect } from "@pixi/3d/extras";
import { PathTracedView3D } from "@threert/pixi";
import { autoDetectRenderer, Container } from "pixi.js";
import { Tube } from "./crt.ts";
import { SHOTS } from "./film.ts";
import { BunnyHop } from "./game.ts";
import { Hud } from "./hud.ts";
import { makePoster } from "./poster.ts";
import { buildRoom } from "./room.ts";

const host = globalThis as unknown as { __threertGpuCanvas: HTMLCanvasElement; __threertReady?: () => void; __native?: { sys?: { exit?: (code: number) => void } } };

/** The view's light, by eye: how bright the tube is to the camera, and the night outside. */
const EXPOSURE = 2.2;

async function main(): Promise<void> {
  const query = new URLSearchParams(location.search);
  const renderer = await autoDetectRenderer({ preference: "webgpu", canvas: host.__threertGpuCanvas, width: innerWidth, height: innerHeight, resolution: devicePixelRatio, autoDensity: true, antialias: true, background: 0x000000 });
  const shot = SHOTS[query.get("shot") ?? ""];
  const exposure = Number(query.get("exposure") ?? EXPOSURE);
  const game = new BunnyHop(Number(query.get("seed") ?? shot?.seed ?? 7), Number(query.get("world") ?? shot?.world ?? 0));
  const tube = new Tube();

  const camera = new Camera3D({ fov: 34, near: 0.05, far: 60 });
  const view = new PathTracedView3D({
    autoResize: true,
    camera,
    toneMapping: "aces",
    exposure,
    environment: { skyColor: 0x24365c, groundColor: 0x0c0a10, intensity: Number(query.get("sky") ?? 0.7) },
    background: 0x05060a,
    passes: [new BloomEffect({ threshold: 1, intensity: 0.5 })],
    split: Number(query.get("split") ?? 0),
    path: { pictureLight: Number(query.get("light") ?? 260), overrides: { post: { bloom: { intensity: 0.35 }, vignette: 0.25 } } },
  });
  const room = await buildRoom(view.root, tube.picture, makePoster(renderer));

  const stage = new Container();
  const hud = new Hud(view, shot ? "film" : query.get("hud") === "0" ? "none" : "play");
  stage.addChild(view, hud);

  const eye = { yaw: 0, pitch: 0, zoom: 0, wantYaw: 0, wantPitch: 0, wipe: view.split, wantWipe: view.split, lamp: 1, wantLamp: 1 };
  addEventListener("keydown", (e: KeyboardEvent) => {
    if (e.repeat) return;
    if (e.code === "Space") game.press();
    else if (e.code === "KeyC") eye.wantWipe = eye.wantWipe > 0 ? 0 : 0.5;
    else if (e.code === "KeyL") eye.wantLamp = eye.wantLamp > 0 ? 0 : 1;
    else if (e.code === "KeyN") game.enter(game.world + 1);
  });
  let drag: { x: number; y: number; moved: boolean; wipe: boolean } | null = null;
  const canvas = host.__threertGpuCanvas;
  canvas.addEventListener("pointerdown", (e: PointerEvent) => {
    const onHandle = eye.wipe > 0 && Math.abs(e.clientX - eye.wipe * innerWidth) < 24;
    drag = { x: e.clientX, y: e.clientY, moved: false, wipe: onHandle };
  });
  canvas.addEventListener("pointermove", (e: PointerEvent) => {
    if (!drag) return;
    const [dx, dy] = [e.clientX - drag.x, e.clientY - drag.y];
    if (Math.hypot(dx, dy) > 4) drag.moved = true;
    if (!drag.moved) return;
    if (drag.wipe) eye.wipe = eye.wantWipe = Math.min(0.98, Math.max(0.02, e.clientX / innerWidth));
    else {
      eye.wantYaw = Math.max(-0.75, Math.min(0.75, eye.wantYaw - dx * 0.004));
      eye.wantPitch = Math.max(-0.12, Math.min(0.4, eye.wantPitch + dy * 0.003));
    }
    [drag.x, drag.y] = [e.clientX, e.clientY];
  });
  addEventListener("pointerup", () => {
    if (drag && !drag.moved) game.press();
    drag = null;
  });
  addEventListener("resize", () => renderer.resize(innerWidth, innerHeight));

  const lampPower = room.lamp.intensity;
  const cornerPower = room.corner.intensity;
  let last = performance.now();
  let time = Number(query.get("at") ?? 0);
  let frames = 0;
  const look = (from: readonly number[], to: readonly number[], fov: number, focus: number, fStop: number) => {
    camera.position.set(from[0]!, from[1]!, from[2]!);
    camera.lookAt({ x: to[0]!, y: to[1]!, z: to[2]! });
    camera.fov = fov;
    view.path.depthOfField = fStop > 0 ? { focusDistance: focus, fStop } : null;
  };

  const frame = () => {
    requestAnimationFrame(frame);
    const now = performance.now();
    const dt = Math.min((now - last) / 1000, 0.1);
    last = now;
    time += dt;
    game.update(dt);
    if (shot) {
      const at = shot.play(time, { game, room });
      const distance = at.focus ?? Math.hypot(...at.from.map((v, i) => v - at.to[i]!));
      look(at.from, at.to, at.fov, distance, at.fStop ?? 0);
      view.split = at.split ?? 0;
      eye.lamp = at.lamp ?? 1;
      hud.say(at.caption, innerWidth, innerHeight, time, at.shade);
      view.exposure = exposure * (at.exposure ?? 1);
    } else {
      const ease = 1 - Math.exp(-dt * 7);
      eye.yaw += (eye.wantYaw - eye.yaw) * ease;
      eye.pitch += (eye.wantPitch - eye.pitch) * ease;
      eye.wipe += (eye.wantWipe - eye.wipe) * ease;
      if (eye.wantWipe === 0 && eye.wipe < 0.002) eye.wipe = 0;
      eye.lamp += (eye.wantLamp - eye.lamp) * ease;
      const yaw = -0.22 + eye.yaw + 0.03 * Math.sin(time * 0.25);
      const target = [0, 0.93, 0.05];
      const reach = 1.95;
      const lift = 0.09 + eye.pitch;
      look([target[0]! + reach * Math.sin(yaw) * Math.cos(lift), target[1]! + reach * Math.sin(lift), target[2]! + reach * Math.cos(yaw) * Math.cos(lift)], target, 42, reach, 0);
      view.split = eye.wipe;
    }
    room.lamp.intensity = lampPower * eye.lamp;
    room.corner.intensity = cornerPower * eye.lamp;
    tube.draw(renderer, game.stage, time);
    hud.update(view, dt);
    renderer.render(stage);
    if (++frames === 1) host.__threertReady?.();
  };
  frame();
}

main().catch((e: Error) => {
  console.error(String(e), e.stack);
  host.__native?.sys?.exit?.(1);
});
