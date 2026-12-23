// Builds Composite.bin, the HRIR sphere of src/node/panner.rs:
//   node composite.mjs Composite.wav IRC_1003_C.bin Composite.bin
// Composite.wav holds the impulse responses browsers use (WebKit, Source/WebCore/platform/audio/resources): 240
// stereo responses of 256 frames, by azimuth in steps of 15 degrees counter-clockwise from the front, and within
// one azimuth by the elevations below. IRC_1003_C.bin is the sphere upstream ships; its points are the same
// directions (x right, y up, z to the back), and only its mesh is used.
import { readFileSync, writeFileSync } from "node:fs";

const [wavPath, spherePath, outPath] = process.argv.slice(2);
const ELEVATIONS = [0, 15, 30, 45, 60, 75, 90, -45, -30, -15];
const FRAMES = 256;

const wav = readFileSync(wavPath);
let at = 12;
while (wav.toString("latin1", at, at + 4) !== "data") at += 8 + wav.readUInt32LE(at + 4);
const samples = at + 8;
if (wav.readUInt32LE(24) !== 44100 || wav.readUInt32LE(at + 4) < 240 * FRAMES * 4) throw new Error("unexpected Composite.wav");

const sphere = readFileSync(spherePath);
const [length, points, indices] = [8, 12, 16].map((o) => sphere.readUInt32LE(o));
const header = Buffer.from(sphere.subarray(0, 20 + indices * 4));
header.writeUInt32LE(FRAMES, 8);
const out = [header];
for (let p = 0; p < points; p++) {
  const o = 20 + indices * 4 + p * (12 + length * 8);
  const [x, y, z] = [0, 4, 8].map((d) => sphere.readFloatLE(o + d));
  const steps = (radians) => Math.round(radians * 12 / Math.PI);
  const elevation = ELEVATIONS.indexOf(steps(Math.asin(Math.max(-1, Math.min(1, y)))) * 15);
  const azimuth = elevation === 6 ? 0 : (steps(Math.atan2(-x, -z)) + 24) % 24;
  const point = Buffer.alloc(12 + FRAMES * 8);
  sphere.copy(point, 0, o, o + 12);
  for (let ear = 0; ear < 2; ear++) for (let i = 0; i < FRAMES; i++) {
    const frame = (azimuth * 10 + elevation) * FRAMES + i;
    point.writeFloatLE(wav.readInt16LE(samples + frame * 4 + ear * 2) / 32768, 12 + (ear * FRAMES + i) * 4);
  }
  out.push(point);
}
writeFileSync(outPath, Buffer.concat(out));
