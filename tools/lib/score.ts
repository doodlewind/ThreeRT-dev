// The music of the PixiJS 3D launch film: a piano, plucked and bowed strings, a cymbal and a bass drum, played from
// recordings of the real instruments. The recordings are the CC0 libraries VCSL and VSCO 2 CE; the few that are used
// are fetched once into out/pixi/samples.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const RATE = 48000;
/** Seconds a bar: the film's shots are whole bars long. */
export const BAR = 1.8;
const STEP = BAR / 8;

const VCSL = "https://raw.githubusercontent.com/sgossner/VCSL/c1ea7bcc3c7309650ab0da9d15c9cd1fbc4a4c7e/";
const VSCO = "https://raw.githubusercontent.com/sgossner/VSCO-2-CE/440300901dfe9275fd84e0b7763af1f8443ae62e/";
const PITCHES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"];

interface Instrument {
  /** The recorded notes. */
  notes: string[];
  /** What the library calls middle C. */
  middle: 3 | 4;
  file(note: string): string;
  /** Bowed: the sound swells in, and is played ahead of its beat by this many seconds. */
  ahead?: number;
  /** Seconds a note rings on after its length. */
  release: number;
}

const PIANO: Omit<Instrument, "file"> = { notes: [1, 2, 3, 4, 5, 6].flatMap((o) => [`C${o}`, `E${o}`, `G#${o}`]), middle: 4, release: 0.5 };
const INSTRUMENTS = {
  piano: { ...PIANO, file: (n) => `${VCSL}Chordophones/Zithers/Grand Piano, Steinway B/Sus/JHPiano_Sus_Close_${n}_vl2_rr1.wav` },
  bright: { ...PIANO, file: (n) => `${VCSL}Chordophones/Zithers/Grand Piano, Steinway B/Sus/JHPiano_Sus_Close_${n}_vl3_rr1.wav` },
  bass: { notes: ["E0", "G0", "A#0", "C1", "D1"], middle: 3, release: 0.25, file: (n) => `${VSCO}Strings/Solo Contrabass/Pizz/BKCtbss_Pizz_${n}_v1_rr1.wav` },
  pluck: { notes: ["E1", "G1", "B1", "D2", "F2", "A2", "C3", "E3", "G3"], middle: 3, release: 0.3, file: (n) => `${VSCO}Strings/Cello Section/pizzT/pizzT_${n}_v1_RR1.wav` },
  cello: { notes: ["C1", "E1", "G1", "B1", "D2", "F2", "A2"], middle: 3, ahead: 0.1, release: 0.9, file: (n) => `${VSCO}Strings/Cello Section/susvib/susvib_${n}_v1_1.wav` },
  viola: { notes: ["E2", "G2", "B2", "D3", "F3", "A3"], middle: 3, ahead: 0.27, release: 0.9, file: (n) => `${VSCO}Strings/Viola Section/susvib/ViolaEns_susvib_${n}_v1_1.wav` },
  violin: { notes: ["B2", "D3", "F#3", "A3", "C4", "E4", "G4", "B4", "D5"], middle: 3, ahead: 0.27, release: 0.9, file: (n) => `${VSCO}Strings/Violin Section/susVib/VlnEns_susVib_${n}_v1.wav` },
} satisfies Record<string, Instrument>;
type Name = keyof typeof INSTRUMENTS;
const SWELL = `${VCSL}Idiophones/Struck Idiophones/Suspended Cymbal 1/susCymb1_cresc_2s.wav`;
const DRUM = `${VCSL}Membranophones/Struck Membranophones/Bass Drum 1/BDrumNew_hit_v3_rr1_Sum.wav`;

const midi = (note: string, middle: number) => PITCHES.indexOf(note.slice(0, -1)) + 12 * (Number(note.slice(-1)) - middle) + 60;

// Chords, low to high: the first is the bass, all five are the piano's figure.
const Bm = [47, 54, 59, 62, 66];
const G = [43, 50, 59, 62, 66];
const D = [38, 50, 57, 62, 66];
const DF = [42, 50, 57, 62, 66];
const A = [45, 52, 57, 61, 64];
const As = [45, 52, 57, 62, 64];
const Em = [40, 52, 59, 62, 67];
const FIGURE = [0, 1, 2, 3, 4, 3, 2, 3];

/** How much plays: a piano alone, with plucked strings, with bowed ones, all of it. */
type Part = "alone" | "pluck" | "bowed" | "full" | "last";
/** A bar: its chord, its part and its tune as [eighth, note]. */
const BARS: [chord: number[], part: Part, tune: [number, number][]][] = [
  // reveal
  [Bm, "alone", [[0, 78], [6, 76]]], [G, "alone", [[0, 74], [4, 71]]], [D, "alone", [[0, 69], [4, 74], [6, 76]]], [A, "alone", [[0, 76], [4, 73]]],
  // worlds
  [Bm, "pluck", [[0, 78], [3, 81], [6, 78]]], [G, "pluck", [[0, 79], [3, 78], [6, 74]]], [DF, "pluck", [[0, 78], [3, 76], [6, 74]]], [A, "pluck", [[0, 76], [4, 73], [6, 74]]], [Em, "pluck", [[0, 71], [4, 74], [6, 76]]],
  // bunnies
  [G, "bowed", [[0, 78], [6, 76]]], [A, "bowed", [[0, 76], [4, 81]]], [Bm, "bowed", [[0, 78], [4, 76], [6, 74]]],
  // wipe
  [G, "full", [[0, 83], [3, 81], [6, 78]]], [A, "full", [[0, 81], [3, 78], [6, 76]]], [Bm, "full", [[0, 78], [3, 81], [6, 86]]], [DF, "full", [[0, 85], [3, 81], [6, 78]]],
  // floor
  [G, "bowed", [[0, 79], [4, 78]]], [Em, "bowed", [[0, 76], [4, 74]]], [A, "bowed", [[0, 76], [4, 73]]],
  // code
  [Bm, "alone", [[0, 78], [6, 76]]], [G, "alone", [[0, 74]]], [As, "alone", [[0, 74], [4, 73]]],
  // end
  [D, "full", [[0, 81], [3, 78], [6, 74]]], [G, "bowed", [[0, 79], [3, 78], [6, 74]]], [D, "last", [[0, 74]]],
];

/** Writes the music as `file`, `BARS.length` bars long. */
export async function score(file: string, samples: string): Promise<void> {
  mkdirSync(samples, { recursive: true });
  const recordings = new Map<string, Promise<Float32Array>>();
  /** A recording as stereo floats, from where it is first heard, its loudest sample at 1. */
  const recording = (url: string): Promise<Float32Array> => {
    let got = recordings.get(url);
    if (!got) {
      got = (async () => {
        const kept = join(samples, url.slice(url.lastIndexOf("/") + 1));
        if (!existsSync(kept)) {
          const res = await fetch(encodeURI(url).replaceAll("#", "%23"));
          if (!res.ok) throw new Error(`${url}: ${res.status}`);
          writeFileSync(kept, Buffer.from(await res.arrayBuffer()));
        }
        const res = spawnSync("ffmpeg", ["-v", "error", "-t", "9", "-i", kept, "-ac", "2", "-ar", String(RATE), "-f", "f32le", "-"], { maxBuffer: 1 << 28 });
        if (res.status !== 0) throw new Error(`${kept}: ${res.stderr}`);
        const all = new Float32Array(new Uint8Array(res.stdout).buffer);
        const peak = all.reduce((most, v) => Math.max(most, Math.abs(v)), 0);
        const heard = Math.max(0, all.findIndex((v) => Math.abs(v) > peak * 0.02) >> 1) * 2;
        return all.subarray(heard).map((v) => v / peak);
      })();
      recordings.set(url, got);
    }
    return got;
  };

  const seconds = BARS.length * BAR;
  const track = new Float32Array(Math.round(seconds * RATE) * 2);
  const waiting: Promise<void>[] = [];
  const lay = (url: string, at: number, length: number, release: number, gain: number, pan: number, speed = 1, swell = 0) => {
    waiting.push(recording(url).then((from) => {
      const start = Math.round(at * RATE);
      for (let i = Math.max(0, -start); i < (length + release) * RATE; i++) {
        const [x, to] = [i * speed, (start + i) * 2];
        const n = Math.floor(x) * 2;
        if (n + 3 >= from.length || to + 1 >= track.length) return;
        const t = i / RATE;
        const level = gain * Math.min(1, t / (swell || 0.002)) * (t > length ? (1 - (t - length) / release) ** 2 : 1);
        for (const side of [0, 1]) track[to + side]! += (from[n + side]! + (from[n + 2 + side]! - from[n + side]!) * (x % 1)) * level * (1 + (side ? pan : -pan));
      }
    }));
  };
  // A player is never quite on the beat, nor twice as loud.
  let seed = 7;
  const loose = () => ((seed = (seed * 48271) % 2147483647) / 1073741823.5) - 1;
  const play = (name: Name, note: number, at: number, length: number, gain: number, pan: number) => {
    const by: Instrument = INSTRUMENTS[name];
    const away = (n: string) => Math.abs(midi(n, by.middle) - note);
    const nearest = by.notes.reduce((best, n) => (away(n) < away(best) ? n : best));
    const speed = 2 ** ((note - midi(nearest, by.middle)) / 12);
    lay(by.file(nearest), at - (by.ahead ?? 0) + loose() * 0.007, length + (by.ahead ?? 0), by.release, gain * (1 + loose() * 0.1), pan, speed, by.ahead ? 0.12 : 0);
  };

  BARS.forEach(([chord, part, tune], bar) => {
    const t = bar * BAR;
    const [alone, full, last] = [part === "alone", part === "full", part === "last"];
    const keys: Name = full ? "bright" : "piano";
    if (last) chord.forEach((note, i) => play("piano", note, t + i * 0.05, BAR, 0.2, 0));
    else FIGURE.forEach((k, step) => play("piano", chord[k]!, t + step * STEP, (8 - step) * STEP, (step === 0 ? 0.2 : 0.11) * (alone ? 1.15 : 1), -0.15 + k * 0.06));
    tune.forEach(([step, note], i) => {
      const length = ((tune[i + 1]?.[0] ?? 8) - step) * STEP + 0.15;
      play(keys, note, t + step * STEP, length, alone ? 0.3 : 0.34, 0.1);
      if (full) play(keys, note - 12, t + step * STEP, length, 0.2, 0.05);
      if (full) play("violin", note, t + step * STEP, length, 0.13, -0.3);
    });
    if (alone) return;
    const root = chord[0]! > 45 ? chord[0]! - 12 : chord[0]!;
    // The low D rings on every instrument at once.
    const weight = root === 38 ? 0.7 : 1;
    play("bass", root, t, BAR * 0.9, 0.22 * weight, 0.05);
    if (last) play("cello", 38, t, BAR, 0.11, 0.25);
    else {
      play("bass", root, t + 5 * STEP, STEP * 3, 0.13, 0.05);
      for (const [step, k] of [[1, 2], [2, 3], [4, 2], [6, 3], [7, 1]] as const) play("pluck", chord[k]!, t + step * STEP, STEP * 2, 0.13, 0.35);
    }
    if (part === "pluck") return;
    const bow = full ? 0.17 : 0.11;
    if (!last) play("cello", chord[0]!, t, BAR, bow * weight, 0.25);
    play("viola", chord[2]!, t, BAR, bow * 0.8, 0.15);
    play("viola", chord[3]!, t, BAR, bow * 0.7, 0.15);
    play("violin", chord[4]!, t, BAR, bow * 0.7, -0.3);
    if (full) lay(DRUM, t, 1.5, 0.3, 0.3 * weight, 0);
  });
  // The cymbal swells for 2 s into the bars the film turns on.
  for (const [bar, gain] of [[4, 0.05], [12, 0.1], [22, 0.08]] as const) lay(SWELL, bar * BAR - 2, 4, 1.5, gain, -0.1);
  await Promise.all(waiting);

  // A room around it, 2.2 s long, then loudness for the web.
  const room = new Float32Array(2.2 * RATE * 2);
  const dull = [0, 0];
  for (let i = 0; i < room.length; i++) {
    const t = (i >> 1) / RATE;
    dull[i & 1]! += (loose() - dull[i & 1]!) * (0.45 * Math.exp(-t * 1.6) + 0.04);
    room[i] = dull[i & 1]! * Math.exp(-t * 3.1) * Math.min(1, t / 0.012);
  }
  const energy = Math.sqrt(room.reduce((sum, v) => sum + v * v, 0) / 2);
  const [dry, hall] = [`${file}.dry.f32`, `${file}.room.f32`];
  writeFileSync(dry, new Uint8Array(track.buffer));
  writeFileSync(hall, new Uint8Array(room.map((v) => v / energy).buffer));
  const raw = (path: string) => ["-f", "f32le", "-ar", String(RATE), "-ac", "2", "-i", path];
  const mix = `[0:a]asplit[a][b];[b]highpass=f=180[c];[c][1:a]afir=gtype=none:irnorm=-1:dry=1:wet=1[w];[a][w]amix=normalize=0:weights=1 0.3:duration=first,highpass=f=32`;
  const ends = `afade=t=out:st=${seconds - 1.4}:d=1.4`;
  const run = (args: string[]) => {
    const res = spawnSync("ffmpeg", ["-hide_banner", "-y", ...raw(dry), ...raw(hall), ...args], { encoding: "utf8" });
    if (res.status !== 0) throw new Error(`ffmpeg: ${res.stderr}`);
    return res.stderr;
  };
  const loud = Number([...run(["-filter_complex", `${mix},ebur128`, "-f", "null", "-"]).matchAll(/I:\s+(-?[\d.]+) LUFS/g)].at(-1)![1]);
  run(["-filter_complex", `${mix},volume=${(-16 - loud).toFixed(2)}dB,alimiter=limit=0.84:level=0,${ends}`, "-ar", String(RATE), "-c:a", "pcm_s16le", file]);
  for (const path of [dry, hall]) rmSync(path);
}
