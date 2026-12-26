// ThreeRT's console showcase on VideoCore IV: the six scenes of
// console/showcase, drawn by threert-vc4's runtime. A finger turns the view and
// two zoom. hud.tsx has buttons for the rest; without them a tap on the right or
// left third shows the next or the last scene, and one between stops the turning.
import * as THREE from "three";
import { registerConsoleRenderer } from "../../js/capabilities.ts";
import { ConsoleRenderer } from "../../js/renderer.ts";
import { createHdriPresets, createShowcaseDemos } from "../../showcase/demos.ts";

interface Control {
  demo?: number; hdri?: number; yaw?: number; pitch?: number; distance?: number; simTime?: number;
  bloom?: boolean; mirror?: boolean; autoRotate?: boolean;
  /** Seconds until the next scene; 0 stays. */
  tour?: number;
}

registerConsoleRenderer();
const renderer = new ConsoleRenderer();
renderer.toneMappingExposure = 1.06;
const presets = createHdriPresets();
const demos = createShowcaseDemos(renderer, presets);
const camera = new THREE.PerspectiveCamera(46, 16 / 9, 0.15, 95);

let demo = demos[0]!, index = -1, time = 0, shown = 0;
let yaw = 0, pitch = 0, distance = 6, turning = true, tour = 0;
const HDRI: Record<string, number> = { mercury: 1, helmet: 0, matgrid: 0 };
function select(next: number): void {
  index = ((next % demos.length) + demos.length) % demos.length;
  demo = demos[index]!;
  [yaw, pitch, distance, shown] = [demo.defaultYaw, demo.defaultPitch, demo.defaultDistance, 0];
  const hdri = HDRI[demo.id];
  if (hdri !== undefined) demo.applyHdri?.(presets[hdri]!);
}
select(0);

const NAMES: Record<string, string> = { showroom: "Chrome & Gold", helmet: "Damaged Helmet", mercury: "Liquid Metal", galaxy: "Living Earth", instanced: "Instanced Wave", matgrid: "Material Grid" };
/** What a HUD shows of this, and does to it. */
export interface Showcase {
  /** Whether a tap on the picture does what the buttons would. */
  taps: boolean;
  turning: boolean;
  glow: boolean;
  title(): string;
  step(by: number): void;
}
export const showcase: Showcase = {
  taps: true,
  title: () => NAMES[demo.id] ?? demo.title,
  step: (by) => select(index + by),
  get turning() { return turning; },
  set turning(on) { turning = on; },
  get glow() { return renderer.bloomEnabled; },
  set glow(on) { renderer.bloomEnabled = on; },
};

let last = "";
function control(raw: string | null): void {
  if (!raw || raw === last) return;
  last = raw;
  const c = JSON.parse(raw) as Control;
  if (c.demo !== undefined && c.demo !== index) select(c.demo);
  if (c.hdri !== undefined) demo.applyHdri?.(presets[c.hdri % presets.length]!);
  yaw = c.yaw ?? yaw;
  pitch = c.pitch ?? pitch;
  distance = c.distance ?? distance;
  time = c.simTime ?? time;
  turning = c.autoRotate ?? turning;
  tour = c.tour ?? tour;
  renderer.bloomEnabled = c.bloom ?? renderer.bloomEnabled;
  renderer.mirrorEnabled = c.mirror ?? renderer.mirrorEnabled;
}

/** What the fingers did since they came down: x, y in 0..1 of the picture. */
let fingers: number[] = [], start: number[] = [], held = 0, moved = false;
function touch(now: ArrayLike<number>, seconds: number): void {
  const count = now.length >> 1, before = fingers.length >> 1;
  if (showcase.taps && count === 0 && before > 0 && !moved && held < 0.35) {
    if (start[0]! > 0.66) select(index + 1);
    else if (start[0]! < 0.34) select(index - 1);
    else turning = !turning;
  }
  if (before === 0 && count > 0) { start = Array.from(now); held = 0; moved = false; }
  held += seconds;
  if (count > 0 && Math.hypot(now[0]! - start[0]!, now[1]! - start[1]!) > 0.02) moved = true;
  if (count === before && count === 1) {
    yaw -= (now[0]! - fingers[0]!) * 4.5;
    pitch = Math.max(-0.25, Math.min(1.25, pitch + (now[1]! - fingers[1]!) * 2.6));
  } else if (count === before && count >= 2) {
    const span = (f: ArrayLike<number>) => Math.hypot((f[2]! - f[0]!) * 1.78, f[3]! - f[1]!);
    distance = Math.max(3, Math.min(16, distance * (span(fingers) / Math.max(0.05, span(now)))));
    moved = true;
  }
  if (count > 0) shown = 0;
  fingers = Array.from(now);
}

globalThis.__v3d3d!.frame = (seconds, touches) => {
  control(renderer.pollControl());
  touch(touches, seconds);
  shown += seconds;
  if (tour > 0 && shown > tour) select(index + 1);
  if (turning && fingers.length === 0) yaw += seconds * 0.28;
  time += seconds;
  demo.update(time, seconds);
  camera.position.set(Math.sin(yaw) * Math.cos(pitch) * distance, demo.targetY + Math.sin(pitch) * distance, Math.cos(yaw) * Math.cos(pitch) * distance);
  camera.lookAt(0, demo.targetY, 0);
  renderer.setSky(demo.sky);
  renderer.setMirror(demo.mirror);
  renderer.setBloom(demo.bloom);
  renderer.render(demo.scene, camera);
};
