// Cuts the moving pictures of the landing page's features from the launch films and their takes, which are not in the
// repository:  bun site/tools/features.ts <folder>   with these in it
//   library.mp4   The Great Library, the film (1080p60)          workers.mp4   the film about workers (1080p60)
//   tokyo.mp4     the flight over Tokyo with its instruments     mega-off.mp4, mega-on.mp4   the lantern, seconds 13.5 to
//                 (kite63-film.mp4, 16.8 s)                      18 of its take with the stand-in, 11 to 18 with clusters
//   tessellation.mp4, batching.mp4   the films about these, for a still each
// -> site/media/features/. Nothing is sped up. The lantern runs forth and back, so that it has no jump where it begins anew.
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import sharp from "sharp";

const from = resolve(process.argv[2] ?? "."), to = resolve(import.meta.dirname, "../media/features");
const film = (name: string) => { const path = join(from, name + ".mp4"); if (!existsSync(path)) throw new Error("There is no " + path); return path; };
mkdirSync(to, { recursive: true });
const run = promisify(execFile), ffmpeg = (...args: string[]) => run("ffmpeg", ["-v", "error", "-y", ...args], { encoding: "buffer", maxBuffer: 1 << 26 });
const h264 = (crf: number) => ["-an", "-c:v", "libx264", "-preset", "slow", "-crf", String(crf), "-profile:v", "high", "-pix_fmt", "yuv420p",
  "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-movflags", "+faststart"];
type Part = { left: number; top: number; width: number; height: number };
async function still(clip: string, at: number, name: string, width = 1600, part: Part = { left: 0, top: 0, width: 1920, height: 1080 }) {
  const { stdout } = await ffmpeg("-ss", String(at), "-i", clip, "-frames:v", "1", "-f", "image2pipe", "-c:v", "png", "-");
  await sharp(stdout).extract(part).resize(width).webp({ quality: 84 }).toFile(join(to, name + ".webp"));
}

// The features one after another, `SECONDS` each. js/features.js has the same number.
const SECONDS = 4, off = film("mega-off"), on = film("mega-on");
const cut = (k: number, at: number, filter = "null") => `[${k}:v]trim=start=${at}:duration=${SECONDS},setpts=PTS-STARTPTS,${filter},fps=30,scale=1280:720:flags=lanczos,setsar=1,format=yuv420p,settb=1/30`;
/** Without the figures at the foot of the film. */
const hall = "crop=1536:864:192:0";
const reel = join(to, "reel.mp4");
const reels = ffmpeg("-i", film("library"), "-i", film("tokyo"), "-i", off, "-i", on, "-i", film("workers"), "-filter_complex", [
  cut(0, 20.9, hall) + "[a]", cut(1, 2) + "[b]",
  // The edge runs over the picture in the middle of it: the rays of before, then those of now.
  cut(2, 0) + "[c0]", cut(3, 2.5) + "[c1]", `[c0][c1]xfade=transition=wiperight:duration=1.2:offset=1.2,trim=duration=${SECONDS}[c]`,
  cut(1, 8.6) + "[d]", cut(4, 18.6) + "[e]", "[a][b][c][d][e]concat=n=5:v=1,fps=30[v]",
].join(";"), "-map", "[v]", ...h264(31), reel).then(() => Promise.all([
  ffmpeg("-i", reel, "-vf", "scale=768:-2:flags=lanczos", ...h264(31), join(to, "reel-sm.mp4")),
  still(reel, 1.6, "reel", 1280, { left: 0, top: 0, width: 1280, height: 720 }),
]));

// A comparison has both sides in one file, the left one on top (js/threert.js, clip).
const both = `[0:v]trim=start=0:end=4.5,setpts=PTS-STARTPTS,fps=30,scale=W:-2:flags=lanczos,split[a][b];[b]reverse[br];[a][br]concat=n=2:v=1[l];` +
  `[1:v]trim=start=2.5:end=7,setpts=PTS-STARTPTS,fps=30,scale=W:-2:flags=lanczos,split[c][d];[d]reverse[dr];[c][dr]concat=n=2:v=1[r];[l][r]vstack,format=yuv420p[v]`;
const lantern = ([["mega", 1280, 24], ["mega-sm", 768, 26]] as const).map(([name, width, crf]) =>
  ffmpeg("-i", off, "-i", on, "-filter_complex", both.replaceAll("W:", width + ":"), "-map", "[v]", ...h264(crf), join(to, name + ".mp4")));

const clips = ([
  ["virtual", "tokyo", 1.6, 4.6, 2.2], ["speed", "tokyo", 5.4, 11.3, 4.6], ["workers", "workers", 19.2, 3.7, 0.8],
] as const).map(async ([name, source, at, seconds, poster]) => {
  const clip = join(to, name + ".mp4");
  await ffmpeg("-ss", String(at), "-t", String(seconds), "-i", film(source), "-vf", "fps=30,scale=1280:-2:flags=lanczos", ...h264(name === "speed" ? 31 : 29), clip);
  await ffmpeg("-i", clip, "-vf", "scale=768:-2:flags=lanczos", ...h264(31), join(to, name + "-sm.mp4"));
  await still(film(source), at + poster, name);
});
await Promise.all([reels, ...lantern, ...clips, still(off, 0, "mega-off"), still(on, 2.5, "mega-on"),
  // Without what the films say over them.
  still(film("tessellation"), 16.5, "tessellation", 960, { left: 400, top: 180, width: 1066, height: 800 }),
  still(film("batching"), 32, "batching", 960, { left: 360, top: 60, width: 960, height: 720 })]);
for (const name of ["reel", "reel-sm", "mega", "mega-sm", "virtual", "virtual-sm", "speed", "speed-sm", "workers", "workers-sm"])
  console.log(name.padEnd(12), (statSync(join(to, name + ".mp4")).size / 1e6).toFixed(1) + " MB");
