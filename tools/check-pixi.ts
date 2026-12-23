// Renders PixiJS 3D scenes with the native host (`node tools/build.ts --renderer pixi` first) and measures them:
//   1. a live RenderTexture on a surface: the way up and round and the colours that Pixi's own renderer shows, and a
//      Pixi graphic over the view
//   2. the picture as a light: a floor takes its colour, and the next one's when Pixi draws another
//   3. placement: a box under a turned, scaled parent is where Pixi's own renderer has it; a hidden mesh is not drawn
//   4. a page's clock is the recording's: the same command twice is the same picture
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { PNG } from "pngjs";
import { buildPixiPage, runPixi } from "./lib/pixi.ts";

const root = join(import.meta.dirname, "..");
const out = join(root, "out", "pixi");
mkdirSync(out, { recursive: true });
await Promise.all([buildPixiPage(join(root, "pixi/js/index.ts"), join(out, "runtime.js")), buildPixiPage(join(root, "pixi/check/scene.ts"), join(out, "check.js"))]);

const SIZE = 256;
function shot(name: string, query: string, frames = 24): PNG {
  const file = join(out, `check-${name}.png`);
  const said = runPixi(["--script", join(out, "check.js"), "--query", query, "--size", `${SIZE}x${SIZE}@1`, "--spp", "4", "--frames", String(frames), "--shot", file]);
  if (said.length) throw new Error(`${name}: ${said.join("\n")}`);
  return PNG.sync.read(readFileSync(file));
}
/** The mean of seven by seven pixels. */
function mean(png: PNG, x: number, y: number): [number, number, number] {
  const sum: [number, number, number] = [0, 0, 0];
  for (let dy = -3; dy <= 3; dy++) for (let dx = -3; dx <= 3; dx++) for (let k = 0; k < 3; k++) sum[k]! += png.data[((y + dy) * png.width + x + dx) * 4 + k]! / 49;
  return sum;
}
function expect(what: string, ok: boolean, got: unknown): void {
  if (!ok) throw new Error(`[check:pixi] ${what}: got ${JSON.stringify(got)}`);
}

const lit = (c: number[]) => c.map((v) => (v > 200 ? 1 : v < 40 ? 0 : -1)).join("");
const quarters = (png: PNG) => [[90, 90], [166, 90], [90, 166], [166, 166]].map(([x, y]) => lit(mean(png, x!, y!))).join(" ");
const picture = shot("picture", "part=picture");
const shown = { traced: quarters(picture), raster: quarters(shot("picture-raster", "part=picture&split=1")) };
// (A plane of Pixi's has the picture's first row at its foot.)
expect("the picture's quarters, as Pixi draws them", shown.traced === shown.raster && shown.traced === "001 111 100 010", shown);
expect("Pixi's graphic over the view", lit(mean(picture, 16, 16)) === "101", mean(picture, 16, 16));
console.log("[check:pixi] 1/4 a live RenderTexture on a surface OK");

const red = mean(shot("light-red", "part=light"), 128, 150);
const blue = mean(shot("light-blue", "part=light&after=20", 40), 128, 150);
expect("a floor under a red picture", red[0] > 60 && red[0] > red[2] * 4, red);
expect("the floor twenty frames after the picture turned blue", blue[2] > 60 && blue[2] > blue[0] * 4, blue);
console.log("[check:pixi] 2/4 the picture lights the scene OK");

const [traced, raster] = [shot("place-traced", "part=place"), shot("place-raster", "part=place&split=1")];
const box = (png: PNG) => {
  const b = { x0: SIZE, y0: SIZE, x1: 0, y1: 0 };
  for (let y = 40; y < SIZE; y++) {
    for (let x = 0; x < SIZE; x++) {
      if (png.data[(y * SIZE + x) * 4 + 1]! < 40) continue;
      [b.x0, b.x1, b.y0, b.y1] = [Math.min(b.x0, x), Math.max(b.x1, x), Math.min(b.y0, y), Math.max(b.y1, y)];
    }
  }
  return b;
};
const [ours, theirs] = [box(traced), box(raster)];
expect("the box's bounds, traced and as Pixi draws them", (Object.keys(ours) as (keyof typeof ours)[]).every((k) => Math.abs(ours[k] - theirs[k]) <= 2) && ours.x1 > ours.x0, { ours, theirs });
console.log("[check:pixi] 3/4 placement OK");

const again = shot("place-again", "part=place");
expect("the same picture from the same command", again.data.equals(traced.data), "another");
console.log("[check:pixi] 4/4 deterministic capture OK");
