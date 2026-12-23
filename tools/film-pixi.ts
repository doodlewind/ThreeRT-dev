// The launch film of the PixiJS 3D host: records the shots of pixi/demo/film.ts one after another, frame by frame
// (nothing is dropped, however long a frame takes), writes its music and cuts them together with ffmpeg.
//   node tools/build.ts --renderer pixi && node tools/film-pixi.ts [--size 1920x1080] [--spp 4] [--fps 60] [--shots reveal,worlds] [--cut]
// `--cut` records nothing and cuts what is there. Out: out/pixi/film/film.mp4 (not committed).
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { SHOTS } from "../pixi/demo/film.ts";
import { runPixi } from "./lib/pixi.ts";
import { score } from "./lib/score.ts";

const ORDER = ["reveal", "worlds", "bunnies", "wipe", "floor", "code", "end"];

const out = join(import.meta.dirname, "..", "out", "pixi", "film");
const arg = (name: string, value: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1]! : value;
};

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
  const seconds = ORDER.reduce((sum, name) => sum + SHOTS[name]!.seconds, 0);
  await score(join(out, "music.wav"), join(out, "..", "samples"));
  const inputs = ORDER.flatMap((name) => ["-i", join(out, `${name}.mp4`)]);
  const film = join(out, "film.mp4");
  const graph = `${ORDER.map((_, i) => `[${i}:v]`).join("")}concat=n=${ORDER.length}:v=1[all];[all]fade=t=in:d=0.25,fade=t=out:st=${seconds - 0.6}:d=0.6,format=yuv420p[v]`;
  const res = spawnSync("ffmpeg", ["-loglevel", "error", "-y", ...inputs, "-i", join(out, "music.wav"), "-filter_complex", graph, "-map", "[v]", "-map", `${ORDER.length}:a`, "-c:v", "libx264", "-preset", "slow", "-crf", "17", "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-c:a", "aac", "-b:a", "224k", "-movflags", "+faststart", film], { stdio: "inherit" });
  if (res.status !== 0) throw new Error("ffmpeg failed");
  console.log(`[film] ${film}: ${seconds.toFixed(1)} s`);
}
