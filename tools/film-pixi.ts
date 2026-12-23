// The launch film of the PixiJS 3D host: records the shots of pixi/demo/film.ts one after another, frame by frame
// (nothing is dropped, however long a frame takes), writes its music and cuts them together with ffmpeg.
//   node tools/build.ts --renderer pixi && node tools/film-pixi.ts [--size 1920x1080] [--spp 4] [--fps 60] [--shots reveal,worlds] [--cut]
// `--cut` records nothing and cuts what is there. Out: out/pixi/film/film.mp4 (not committed).
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SHOTS } from "../pixi/demo/film.ts";
import { runPixi } from "./lib/pixi.ts";

const ORDER = ["reveal", "worlds", "bunnies", "wipe", "floor", "code", "end"];
const RATE = 48000;
/** Seconds a beat: four are a bar of 1.8 s, which the shots' lengths and cuts are counted in. */
const BEAT = 0.45;

const out = join(import.meta.dirname, "..", "out", "pixi", "film");
const arg = (name: string, value: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1]! : value;
};

/** An arcade tune, `seconds` long: drums, bass, chords and a lead, in square and triangle waves. */
function music(seconds: number, quiet: readonly (readonly [from: number, to: number])[]): Float32Array {
  const track = new Float32Array(Math.ceil(seconds * RATE) * 2);
  const hertz = (note: number) => 440 * 2 ** ((note - 69) / 12);
  const calm = (t: number) => quiet.some(([from, to]) => t >= from - 1e-6 && t < to - 1e-6);
  const play = (at: number, length: number, pan: number, wave: (t: number) => number) => {
    const start = Math.round(at * RATE);
    for (let i = 0; i < length * RATE; i++) {
      const to = (start + i) * 2;
      if (to + 1 >= track.length) return;
      const v = wave(i / RATE) * Math.min(1, i / 60, (length * RATE - i) / 200);
      track[to]! += v * (1 - pan) * 0.5;
      track[to + 1]! += v * (1 + pan) * 0.5;
    }
  };
  const square = (f: number, duty: number) => (t: number) => ((t * f) % 1 < duty ? 1 : -1);
  const triangle = (f: number) => (t: number) => 4 * Math.abs(((t * f) % 1) - 0.5) - 1;
  let seed = 1;
  const noise = () => ((seed = (seed * 48271) % 2147483647) / 1073741823.5 - 1);
  // Am F C G, a bar each.
  const chords = [[57, 60, 64], [53, 57, 60], [48, 52, 55], [55, 59, 62]];
  const lead = [76, 0, 79, 81, 0, 79, 76, 74, 72, 0, 76, 77, 0, 76, 72, 69, 67, 0, 72, 76, 0, 79, 76, 72, 74, 0, 79, 83, 0, 81, 79, 74];
  const bars = Math.ceil(seconds / (BEAT * 4));
  for (let bar = 0; bar < bars; bar++) {
    const chord = chords[bar % 4]!;
    for (let step = 0; step < 16; step++) {
      const t = bar * BEAT * 4 + step * (BEAT / 4);
      const soft = calm(t);
      const arp = chord[[0, 1, 2, 1][step % 4]!]! + 12;
      play(t, BEAT / 4, step % 2 ? 0.45 : -0.45, (x) => square(hertz(arp), 0.25)(x) * 0.075 * Math.exp(-x * 9));
      if (step % 2 === 0) {
        const note = chord[0]! - 24 + (step % 4 === 2 ? 12 : 0);
        play(t, BEAT / 2, 0, (x) => triangle(hertz(note))(x) * (soft ? 0.16 : 0.34) * Math.exp(-x * 3));
        const high = lead[(bar % 4) * 8 + step / 2]!;
        if (high && !soft) play(t, BEAT * 0.48, 0.12, (x) => square(hertz(high) * (1 + 0.004 * Math.sin(x * 38)), 0.5)(x) * 0.085 * Math.exp(-x * 4));
      }
      if (soft) continue;
      if (step % 4 === 0) play(t, 0.2, 0, (x) => Math.sin(2 * Math.PI * (48 * x + 9 * (1 - Math.exp(-x * 34)) / 3.4)) * 0.62 * Math.exp(-x * 15));
      if (step % 8 === 4) play(t, 0.16, 0, (x) => noise() * 0.2 * Math.exp(-x * 24));
      if (step % 4 === 2) play(t, 0.05, 0.25, (x) => noise() * 0.075 * Math.exp(-x * 70));
    }
  }
  const fade = 1.6 * RATE;
  for (let i = 0; i < track.length; i++) track[i] = Math.tanh(track[i]! * 1.15) * Math.min(1, (track.length / 2 - (i >> 1)) / fade);
  return track;
}

function wav(samples: Float32Array): Buffer {
  const data = Buffer.alloc(44 + samples.length * 2);
  data.write("RIFF", 0);
  data.writeUInt32LE(36 + samples.length * 2, 4);
  data.write("WAVEfmt ", 8);
  data.writeUInt32LE(16, 16);
  data.writeUInt16LE(1, 20);
  data.writeUInt16LE(2, 22);
  data.writeUInt32LE(RATE, 24);
  data.writeUInt32LE(RATE * 4, 28);
  data.writeUInt16LE(4, 32);
  data.writeUInt16LE(16, 34);
  data.write("data", 36);
  data.writeUInt32LE(samples.length * 2, 40);
  samples.forEach((v, i) => data.writeInt16LE(Math.round(Math.max(-1, Math.min(1, v)) * 32000), 44 + i * 2));
  return data;
}

mkdirSync(out, { recursive: true });
const [size, spp, fps] = [arg("size", "1920x1080"), arg("spp", "4"), arg("fps", "60")];
const wanted = arg("shots", ORDER.join(",")).split(",");
if (!process.argv.includes("--cut")) {
  for (const name of wanted) {
    const shot = SHOTS[name];
    if (!shot) throw new Error(`no shot ${name}: ${Object.keys(SHOTS).join(", ")}`);
    const started = performance.now();
    const said = runPixi(["--query", `shot=${name}`, "--size", `${size}@1`, "--spp", spp, "--fps", fps, "--duration", String(shot.seconds), "--record", join(out, `${name}.mp4`)]);
    for (const line of said) console.warn(line);
    console.log(`[film] ${name}: ${shot.seconds} s in ${((performance.now() - started) / 1000).toFixed(0)} s`);
  }
}
const missing = ORDER.filter((name) => !existsSync(join(out, `${name}.mp4`)));
if (missing.length) {
  console.log(`[film] not cut: ${missing.join(", ")} still to record`);
} else {
  const starts = new Map<string, number>();
  let seconds = 0;
  for (const name of ORDER) {
    starts.set(name, seconds);
    seconds += SHOTS[name]!.seconds;
  }
  const code = starts.get("code")!;
  writeFileSync(join(out, "music.wav"), wav(music(seconds, [[0, 1.8], [code, code + 3.6]])));
  const inputs = ORDER.flatMap((name) => ["-i", join(out, `${name}.mp4`)]);
  const film = join(out, "film.mp4");
  const graph = `${ORDER.map((_, i) => `[${i}:v]`).join("")}concat=n=${ORDER.length}:v=1[all];[all]fade=t=in:d=0.25,fade=t=out:st=${seconds - 0.6}:d=0.6,format=yuv420p[v]`;
  const res = spawnSync("ffmpeg", ["-loglevel", "error", "-y", ...inputs, "-i", join(out, "music.wav"), "-filter_complex", graph, "-map", "[v]", "-map", `${ORDER.length}:a`, "-c:v", "libx264", "-preset", "slow", "-crf", "17", "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-c:a", "aac", "-b:a", "224k", "-movflags", "+faststart", film], { stdio: "inherit" });
  if (res.status !== 0) throw new Error("ffmpeg failed");
  console.log(`[film] ${film}: ${seconds.toFixed(1)} s`);
}
