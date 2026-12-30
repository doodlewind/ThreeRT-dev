import { test } from "node:test";
import { runInNewContext } from "node:vm";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { validateManifest, loadManifest, shellConfig } from "../src/manifest.ts";
import { manifestToCatalogGame } from "../../android/catalog/manifest.ts";
import { bundle, stageIdentity } from "../src/bundle.ts";
import { mimeOf, resolveDevPath } from "../src/dev.ts";
import * as android from "../src/android.ts";
import * as ios from "../src/ios.ts";
import { init, titleOf, idOf } from "../src/init.ts";
import { parseArgs } from "../threert.ts";
import { desktopArgs } from "../src/desktop.ts";
import { beyond, excluded, mounts, packageProject, watchPackage } from "../src/package.ts";
import { fileName } from "../src/macos.ts";

test("desktop markup resolves relative to the project and still needs an application", () => {
  const root = project({ "src/main.ts": "", "ui/page.html": "" });
  const args = desktopArgs(parseArgs(["build", "--renderer", "hybrid", "--project", root, "--html", "ui/page.html"]));
  assert.deepEqual(args.slice(-2), ["--html", join(root, "ui/page.html")]);
  assert.throws(() => desktopArgs(parseArgs(["build", "--renderer", "hybrid", "--html"])), /needs a value/);
});

test("desktop builds forward the project entry, staged assets and render options", () => {
  const root = project({ "src/main.ts": "", "museum/horse.glb": "" }, { assets: "museum" });
  const args = desktopArgs(parseArgs(["build", "--renderer", "hybrid", "--project", root,
    "--quality=ultra", "--reflection-mode", "hit-reuse", "--effects", "world", "--denoiser", "temporal", "--ray-sampling", "adaptive", "--reflection-samples", "3", "--diffuse-bounces", "2", "--shadow-lights=11", "--bounces=3", "--transparent-layers", "13", "--transmission-crossings=7", "--shadow-ray-scale", "0.5", "--diffuse-ray-scale", "0.5", "--reflection-ray-scale", "1",
    "--render-scale", "0.75", "--upscaler", "fsr", "--js-only"]));
  assert.deepEqual(args, ["--renderer", "hybrid", "--quality", "ultra", "--reflection-mode", "hit-reuse", "--effects", "world", "--denoiser", "temporal", "--ray-sampling", "adaptive", "--reflection-samples", "3",
    "--diffuse-bounces", "2", "--shadow-lights", "11", "--bounces", "3", "--transparent-layers", "13", "--transmission-crossings", "7",
    "--shadow-ray-scale", "0.5", "--diffuse-ray-scale", "0.5", "--reflection-ray-scale", "1",
    "--render-scale", "0.75", "--upscaler", "fsr", "--js-only", "--project", root, "--entry", join(root, "src/main.ts"),
    "--out", join(root, ".threert/desktop"), "--assets", join(root, "museum")]);
  assert.throws(() => desktopArgs(parseArgs(["build", "android", "--renderer", "hybrid"])), /desktop/);
  assert.throws(() => desktopArgs(parseArgs(["build", "--renderer", "hybrid", "--entry", "--js-only"])), /needs a value/);
  assert.throws(() => desktopArgs(parseArgs(["build", "--renderer", "hybrid", "--qualities", "ultra"])), /desktop/);
});

test("desktop builds forward the primary pixel ceiling and dynamic resolution controls", () => {
  const flags = ["--renderer", "hybrid", "--upscaler", "temporal", "--target-fps", "60", "--max-render-pixels", "2073600"];
  assert.deepEqual(desktopArgs(parseArgs(["build", "desktop", ...flags])), flags);
});

test("project quality settings reach the builder alongside explicit desktop flags", () => {
  const hybrid = { quality: "high", renderScale: 0.6, upscaler: "fsr", rayScale: 0.5,
    targetFps: 60, reflectionSamples: 0, globalIllumination: false };
  const root = project({ "src/main.ts": "", "play.ts": "" }, { renderer: "hybrid", hybrid });
  const flags = ["build", "desktop", "--renderer", "hybrid", "--project", root];
  const args = desktopArgs(parseArgs([...flags, "--quality", "low", "--ray-scale", "1"]));
  assert.equal(args[args.indexOf("--project") + 1], root);
  const alternate = desktopArgs(parseArgs([...flags, "--entry", "play.ts"]));
  assert.equal(alternate[alternate.indexOf("--project") + 1], root);
  assert.equal(alternate[alternate.indexOf("--entry") + 1], join(root, "play.ts"));
  assert.equal(args[args.indexOf("--quality") + 1], "low");
  assert.equal(args[args.indexOf("--ray-scale") + 1], "1");
  assert.ok(args.includes(join(root, ".threert", "desktop-vendor")));
  assert.ok(desktopArgs(parseArgs([...flags, "--upscaler", "off"])).includes(join(root, ".threert", "desktop")));
  for (const [key, value] of Object.entries({ quality: "balanced", rayScale: 0.75, renderScale: 0,
    targetFps: -1, maxRenderPixels: 1.5, globalIllumination: 1, upscaler: "bad" })) {
    const invalid = { ...loadManifest(root), hybrid: { [key]: value } };
    assert.ok(validateManifest(invalid).some(problem => problem.includes("hybrid." + key)), key);
  }
});

test("desktop can build the Vulkan FSR runtime and select the SDK upscaler", () => {
  const flags = ["--renderer", "hybrid", "--upscaler", "fsr"];
  const opts = ["build", "game.ts", ...flags];
  assert.ok(desktopArgs(parseArgs(opts)).includes(join(process.cwd(), ".threert", "desktop-vendor")));
  assert.ok(desktopArgs(parseArgs([...opts, "--js-only"])).includes(join(process.cwd(), ".threert", "desktop")));
  const sdk = ["--renderer", "hybrid", "--with-fsr"];
  assert.deepEqual(desktopArgs(parseArgs(["build", "desktop", ...sdk])), sdk);
});

test("a switch cannot consume the application path or take a value", () => {
  const opts = ["build","game.ts","--renderer","hybrid"];
  assert.ok(!desktopArgs(parseArgs(opts)).includes("--analyze"));
  const args = desktopArgs(parseArgs([...opts,"--analyze","--js-only"]));
  assert.ok(args.includes("--analyze") && args.includes("--js-only"));
  assert.throws(()=>desktopArgs(parseArgs([...opts,"--analyze=false"])),/takes no value/);
});

test("analyze supports a positional hybrid entry and rejects conflicting paths", () => {
  const root = project({ "play.ts": "" }, { entry: "play.ts" });
  const args = desktopArgs(parseArgs(["build","play.ts","--renderer","hybrid","--project",root,
    "--analyze","--analyze-frame","12"]));
  assert.deepEqual(args, ["--renderer","hybrid","--analyze","--analyze-frame","12",
    "--project",root,"--entry",join(root,"play.ts"),"--out",join(root,".threert/desktop")]);
  assert.throws(() => desktopArgs(parseArgs(["build","a.ts","--renderer","hybrid","--entry","b.ts"])), /positional/);
  const timeline = desktopArgs(parseArgs(["build","play.ts","--renderer","hybrid","--project",root,
    "--analyze-frames","30"]));
  assert.deepEqual(timeline.slice(0,4), ["--renderer","hybrid","--analyze-frames","30"]);
  assert.throws(() => desktopArgs(parseArgs(["build","a.ts","--renderer","hybrid","--analyze-frame"])), /needs a value/);
});

const input = { gamepad: { needs: ["input.buttons"] }, touch: { needs: ["input.touch"], controls: "page" } };

function project(files: Record<string, string>, manifest: Record<string, unknown> = {}) {
  const root = mkdtempSync(join(tmpdir(), "threert-cli-"));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(root, path, ".."), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  writeFileSync(join(root, "threert.json"), JSON.stringify({ name: "Test Game", id: "com.example.test", version: "1.0.0", build: 1, entry: "src/main.ts", input, ...manifest }));
  return root;
}

test("a valid manifest has no problems and defaults to 720p", () => {
  const root = project({ "src/main.ts": "" });
  assert.deepEqual(validateManifest(JSON.parse(readFileSync(join(root, "threert.json"), "utf8")), root), []);
  const m = loadManifest(root);
  assert.equal(m.resolution, 720);
  assert.deepEqual(Object.keys(shellConfig(m)), ["name", "id", "version", "build", "resolution", "input"]);
});

test("the manifest rejects bad ids, reserved ids, paths outside the project and unknown fields", () => {
  const root = project({ "src/main.ts": "", "icon.jpg": "" });
  const problems = (extra: Record<string, unknown>) => validateManifest({ name: "G", id: "com.example.g", version: "1", build: 1, entry: "src/main.ts", input, ...extra }, root);
  assert.match(problems({ id: "Com.Example" }).join(), /reverse-DNS/);
  assert.match(problems({ id: "nodots" }).join(), /reverse-DNS/);
  assert.match(problems({ id: "dev.threert.game" }).join(), /belongs to ThreeRT/);
  assert.match(problems({ entry: "../outside.ts" }).join(), /inside the project/);
  assert.match(problems({ entry: "src/missing.ts" }).join(), /does not exist/);
  assert.match(problems({ icon: "icon.jpg" }).join(), /PNG/);
  assert.match(problems({ resolution: 600 }).join(), /resolution/);
  assert.match(problems({ build: 0 }).join(), /build/);
  assert.match(problems({ version: "v1" }).join(), /version/);
  assert.match(problems({ colour: "red" }).join(), /unknown field colour/);
  assert.match(problems({ input: { touch: { needs: ["input.mouse"] } } }).join(), /input/);
  assert.deepEqual(problems({ splash: "threert" }), []);
  assert.match(problems({ splash: "orange" }).join(), /splash must be/);
  assert.match(problems({ splash: { image: "splash.jpg" } }).join(), /splash.image must be a PNG/);
  assert.match(problems({ splash: { image: "missing.png" } }).join(), /splash.image missing.png does not exist/);
  assert.match(problems({ splash: { image: "../outside.png" } }).join(), /splash.image must stay inside/);
  assert.match(problems({ splash: { background: "red" } }).join(), /splash.background/);
  assert.match(problems({ splash: { fit: "stretch" } }).join(), /splash.fit/);
  assert.match(problems({ splash: { sound: "boom.wav" } }).join(), /unknown field splash.sound/);
  assert.throws(() => loadManifest(join(root, "nowhere")), /No threert.json/);
});

test("bundling maps three.js onto the runtime and stages the game's files", async () => {
  const root = project({
    "src/main.ts": `import * as THREE from "three/webgpu";\nimport { uniform } from "three/tsl";\nimport { OrbitControls } from "three/addons/controls/OrbitControls.js";\nconsole.log(THREE.REVISION, uniform, OrbitControls);\n`,
    "assets/level.json": "{}",
    "assets/.hidden": "secret",
    "icon.png": "png",
    "art/title.png": "title",
  }, { assets: "assets", icon: "icon.png", splash: { image: "art/title.png", background: "#101418", fit: "cover" } });
  const m = loadManifest(root);
  const out = await bundle(root, m, { release: true });
  const code = readFileSync(join(out.out, "game.js"), "utf8");
  assert.match(code, /globalThis\.THREE/);
  assert.match(code, /globalThis\.TSL/);
  assert.match(code, /class extends \w+\.Controls/, "the addon is bundled against the runtime's THREE");
  assert.ok(!/from\s*["']three/.test(code), "no import statements remain");
  assert.ok(existsSync(join(out.out, "assets/level.json")));
  assert.ok(!existsSync(join(out.out, "assets/.hidden")));
  assert.equal(readFileSync(join(out.out, "threert-app/icon.png"), "utf8"), "png");
  const app = JSON.parse(readFileSync(join(out.out, "app.json"), "utf8"));
  assert.equal(app.id, "com.example.test");
  // app.json names the splash image where it is staged.
  assert.equal(readFileSync(join(out.out, "threert-app/splash.png"), "utf8"), "title");
  assert.deepEqual(app.splash, { image: "threert-app/splash.png", background: "#101418", fit: "cover" });
});

test("bundling refuses three.js paths the runtime does not provide", async () => {
  const root = project({ "src/main.ts": `import { Mesh } from "three/src/objects/Mesh.js";\nconsole.log(Mesh);\n` });
  await assert.rejects(bundle(root, loadManifest(root)), /Import three.js as "three"/);
  const missing = project({ "src/main.ts": `import x from "three/addons/nothing/Here.js";\nconsole.log(x);\n` });
  await assert.rejects(bundle(missing, loadManifest(missing)), /no addon/);
});

test("the dev server serves the build and the asset folder, nothing else", () => {
  const root = project({ "src/main.ts": "", "assets/a.png": "a", "secret.txt": "no" }, { assets: "assets" });
  const out = join(root, ".threert/dev");
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, "game.js"), "");
  const m = loadManifest(root);
  const site = { project: root, out, folders: [{ from: join(root, m.assets!), at: m.assets! }], without: [] };
  assert.equal(resolveDevPath(site, "/game.js"), join(out, "game.js"));
  assert.equal(resolveDevPath(site, "/assets/a.png?x=1"), join(root, "assets/a.png"));
  for (const bad of ["/secret.txt", "/threert.json", "/assets/../secret.txt", "/assets/%2e%2e/secret.txt", "/.threert/dev/game.js", "/", "/assets//a.png", "/assets/a.png%00"])
    assert.equal(resolveDevPath(site, bad), undefined, bad);
});

test("the dev server has the assets of a page where its package has them", () => {
  const root = project({ "web/main.ts": "", "web/page.html": "", "web/scene/a.bin": "a", "web/scene/whole.bin": "b" }, { entry: "web/main.ts", root: "web", html: "web/page.html", assets: "web/scene" });
  const site = { project: root, out: join(root, ".threert/dev"), folders: mounts(root, loadManifest(root)), without: excluded(["web/scene/whole*.bin"]).map(({ is }) => is) };
  assert.equal(resolveDevPath(site, "/scene/a.bin"), join(root, "web/scene/a.bin"));
  for (const bad of ["/web/scene/a.bin", "/scene/whole.bin", "/page.html", "/scenery/a.bin", "/scene/../page.html"])
    assert.equal(resolveDevPath(site, bad), undefined, bad);
});

test("a file has the same type from the dev server as from the app that carries it", () => {
  const read = (file: string) => readFileSync(join(import.meta.dirname, "../..", file), "utf8");
  const types = [
    ...read("android/app/src/dev/threert/play/Bundled.java").matchAll(/case ("[^>]+) -> "(\w+\/[^"]+)"/g),
    ...read("macos/ThreeRT/Resources.swift").matchAll(/case ("[^:]+): return "(\w+\/[^"]+)"/g),
  ].flatMap(([, names, type]) => names.match(/\w+/g)!.map(name => [name, type]));
  assert.ok(types.length > 30);
  for (const [name, type] of types) assert.equal(mimeOf("a." + name).split(";")[0], type, name);
});

test("the app of a game with a page is its package, any other a script alone", () => {
  const root = project({ "src/main.ts": "", "page.html": "", "hud.tsx": "" });
  const m = (extra: Record<string, unknown>) => {
    writeFileSync(join(root, "threert.json"), JSON.stringify({ ...plain, ...extra }));
    return loadManifest(root);
  };
  const plain = JSON.parse(readFileSync(join(root, "threert.json"), "utf8"));
  for (const [extra, page] of [
    [{}, false], [{ hud: "hud.tsx" }, false],
    [{ html: "page.html" }, true], [{ hud: ["hud.tsx", "page.html"] }, true], [{ renderer: "hybrid" }, true],
  ] as const) for (const { paged } of [android, ios]) assert.equal(paged(root, m(extra)), page, JSON.stringify(extra));
  rmSync(root, { recursive: true, force: true });
});

test("init names the project from its folder and refuses a folder in use", () => {
  assert.equal(titleOf("star-hop_2"), "Star Hop 2");
  assert.equal(idOf("Star Hop 2"), "com.example.starhop2");
  assert.equal(idOf("3D Racer"), "com.example.game3dracer");
  const parent = mkdtempSync(join(tmpdir(), "threert-init-"));
  const dir = join(parent, "moon-dash");
  const log = console.log;
  console.log = () => {};
  try { init(dir, {}); } finally { console.log = log; }
  const m = loadManifest(dir);
  assert.equal(m.name, "Moon Dash");
  assert.equal(m.id, "com.example.moondash");
  assert.equal(JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).name, "moon-dash");
  assert.ok(!existsSync(join(dir, ".threert")) && !existsSync(join(dir, "node_modules")));
  assert.throws(() => init(dir, {}), /not empty/);
  assert.throws(() => init(join(parent, "bad"), { id: "dev.threert.bad" }), /belongs to ThreeRT/);
  assert.ok(!existsSync(join(parent, "bad")), "a failed init leaves nothing behind");
  rmSync(parent, { recursive: true, force: true });
});

test("init --template widget makes a project for the desktop, and it fits that host", async () => {
  const parent = mkdtempSync(join(tmpdir(), "threert-init-")), dir = join(parent, "tide-table");
  const log = console.log;
  console.log = () => {};
  try { init(dir, { template: "widget" }); } finally { console.log = log; }
  const m = loadManifest(dir);
  assert.equal(m.name, "Tide Table");
  assert.deepEqual((m as { hosts?: string[] }).hosts, ["macos-widget"]);
  assert.ok(!existsSync(join(dir, "build")));
  const { plan } = await import("../src/macos.ts"), made = await plan(m);
  assert.deepEqual([made.viewport.size, made.viewport.fixed], [[320, 340], true]);
  await assert.rejects(plan({ ...m, requires: ["input.gamepad.haptics.none"] } as typeof m), /does not fit macos-widget/);
  assert.throws(() => init(join(parent, "x"), { template: "poster" }), /No template poster: game, raytraced, widget/);
  rmSync(parent, { recursive: true, force: true });
});

test("init --template raytraced makes a project for an iPhone app of its own", async () => {
  const parent = mkdtempSync(join(tmpdir(), "threert-init-")), dir = join(parent, "night-train");
  const log = console.log;
  let said = "";
  console.log = (line: string) => { said += line; };
  try { init(dir, { template: "raytraced" }); } finally { console.log = log; }
  assert.match(said, /threert run ios --team/);
  const m = loadManifest(dir);
  assert.deepEqual([m.name, m.id, m.renderer], ["Night Train", "com.example.nighttrain", "hybrid"]);
  const { out } = await packageProject(dir, m);
  assert.ok(existsSync(join(out, "assets/room.json")) && existsSync(join(out, "game.js")));
  rmSync(parent, { recursive: true, force: true });
});

test("an app leaves out the files that its devices never read", async () => {
  const root = project({ "src/main.ts": "console.log(1);", "scene/a.bin": "a", "scene/light0.bin": "b", "scene/light1.bin": "c", "scene/deep/light2.bin": "d" }, { assets: "scene", renderer: "hybrid" });
  const m = loadManifest(root), staged = join(root, "app");
  await packageProject(root, m, { out: staged, exclude: beyond({ ...m, needs: { "scene/light*.bin": { watts: 20 }, "scene/a.bin": { watts: 5 } } }, 8) });
  assert.ok(existsSync(join(staged, "scene/a.bin")) && existsSync(join(staged, "scene/deep/light2.bin")), "* stays within a folder");
  assert.ok(!existsSync(join(staged, "scene/light0.bin")) && !existsSync(join(staged, "scene/light1.bin")));
  assert.deepEqual(Object.keys(JSON.parse(readFileSync(join(staged, "files.json"), "utf8")).files).filter(f => f.includes("light")), ["scene/deep/light2.bin"]);
  await assert.rejects(packageProject(root, m, { out: staged, exclude: ["scene/gone.bin"] }), /Nothing in scene to exclude at scene\/gone.bin/);
  const problems = (needs: unknown) => validateManifest({ ...JSON.parse(readFileSync(join(root, "threert.json"), "utf8")), needs }, root);
  assert.deepEqual(problems({ "scene/light*.bin": { watts: 20 } }), []);
  assert.match(problems({ "../x": { watts: 20 } }).join(), /needs: \.\.\/x is not a path inside the project/);
  assert.match(problems({ "scene/a.bin": { watts: 0 } }).join(), /needs\["scene\/a\.bin"\]/);
  assert.match(problems(["scene/a.bin"]).join(), /needs must be an object/);
});

test("an iPhone app asks for what signs it before it builds anything", { skip: process.platform !== "darwin" }, async () => {
  const ios = await import("../src/ios.ts"), root = project({ "src/main.ts": "" }), team = process.env.THREERT_TEAM;
  delete process.env.THREERT_TEAM;
  try {
    await assert.rejects(ios.build(root, { ...loadManifest(root), renderer: "hybrid" }, {}), /--team/);
    await assert.rejects(ios.build(root, { ...loadManifest(root), renderer: "hybrid" }, { team: "ABCDE12345", identity: "x" }), /signed by Xcode/);
    await assert.rejects(ios.build(root, loadManifest(root), { archive: true }), /for games with a page or ray tracing/);
    const paged = { ...loadManifest(root), html: "page.html" };
    await assert.rejects(ios.build(root, paged, { iphone: true }), /--team/);
    await assert.rejects(ios.build(root, paged, { team: "ABCDE12345" }), /add --iphone/);
  } finally { if (team !== undefined) process.env.THREERT_TEAM = team; }
  assert.ok(!existsSync(join(root, ".threert")));
});

test("the templates have the same types", () => {
  const types = (template: string) => readFileSync(new URL(`../../templates/${template}/src/threert.d.ts`, import.meta.url), "utf8");
  assert.equal(types("widget"), types("game"));
});

test("arguments take values for the options that need them", () => {
  const args = parseArgs(["dev", "android", "--device", "abc", "--port=9000", "--release", "--project", "game"]);
  assert.deepEqual(args._, ["dev", "android"]);
  assert.equal(args.flags.get("device"), "abc");
  assert.equal(args.flags.get("port"), "9000");
  assert.equal(args.flags.get("release"), true);
  assert.equal(args.flags.get("project"), "game");
});

test("bundled and catalog games have one normalized quality contract", () => {
  const gpu = [{ post: "full" }, { rasterQuality: "performance" }];
  const quality = { maxResolution: 900, gpu };
  const root = project({ "src/main.ts": "" }, { quality });
  const m = loadManifest(root);
  const staged = shellConfig(m);
  const hosted = manifestToCatalogGame({ ...m, resolution: undefined, quality: { ...m.quality, maxResolution: 900 } }, "test");
  assert.deepEqual(m.quality, { gpu });
  assert.deepEqual(staged.quality, hosted.quality);
  assert.equal(staged.resolution, 900);
  assert.equal(hosted.resolution, staged.resolution);
  assert.equal("graphics" in staged, false, "derived presets cannot be supplied by an app");
  assert.match(validateManifest({ ...m, resolution: 720, quality }).join(), /disagree/);
  assert.match(validateManifest({ ...m, graphics: { auto: "rapid" } }).join(), /unknown field graphics/);
  assert.equal("quality" in shellConfig({ ...m, quality: { maxResolution: 900 } }), false);
});

test("projects for the desktop clients describe a hybrid renderer, a web page and a package", () => {
  const root = project({ "web/main.ts": "", "web/page.html": "", "web/scene/a.bin": "", "poster.webp": "" });
  const problems = (extra: Record<string, unknown>) => validateManifest({ name: "G", id: "com.example.g", version: "1", build: 1, entry: "web/main.ts", input, ...extra }, root);
  assert.deepEqual(problems({ description: "A street.", root: "web", html: "web/page.html", assets: "web/scene", renderer: "hybrid",
    hybrid: { quality: "medium", renderScale: 0.75, maxShadowLights: 11, diffuseBounces: 2, shadows: false }, poster: "poster.webp", web: "https://example.com/play/", package: "https://example.com/threert/" }), []);
  assert.match(problems({ renderer: "webgl2" }).join(), /renderer/);
  assert.match(problems({ hybrid: { quality: "medium" } }).join(), /hybrid/);
  assert.match(problems({ renderer: "hybrid", hybrid: { sparkle: 1 } }).join(), /hybrid\.sparkle/);
  for (const key of ["reflections", "shadows"]) {
    for (const value of [1, "true", null]) {
      assert.ok(problems({ renderer: "hybrid", hybrid: { [key]: value } }).includes(`hybrid.${key} must be a boolean`));
    }
  }
  for (const diffuseBounces of [0, 5, -1, 2.5, "2", false, null]) {
    assert.match(problems({ renderer: "hybrid", hybrid: { diffuseBounces } }).join(), /hybrid\.diffuseBounces/);
  }
  for (const maxShadowLights of [0, -1, 1.5, 12, "8", false, null]) {
    assert.match(problems({ renderer: "hybrid", hybrid: { maxShadowLights } }).join(), /hybrid\.maxShadowLights/);
  }
  assert.match(problems({ web: "http://example.com/" }).join(), /https/);
  assert.match(problems({ package: "ftp://example.com/" }).join(), /https/);
  assert.match(problems({ root: "web", assets: "poster.webp" }).join(), /inside root|root/);
  assert.match(problems({ description: "" }).join(), /description/);
});

test("package bundles one module, keeps assets under the site root and lists every file", async () => {
  const root = project({
    "web/main.ts": "import * as THREE from 'three';\nconst r = await fetch('/scene/a.bin');\nconsole.log(new THREE.Vector3(), r);\n",
    "web/page.html": "<!doctype html><title>Street</title>",
    "web/scene/a.bin": "abc",
    "web/scene/.hidden": "x",
  }, { entry: "web/main.ts", root: "web", html: "web/page.html", assets: "web/scene", renderer: "hybrid", hybrid: { quality: "medium" } });
  const m = loadManifest(root);
  const result = await packageProject(root, m);
  const plan = JSON.parse(readFileSync(join(result.out, "files.json"), "utf8"));
  assert.deepEqual(Object.keys(plan.files).sort(), ["game.js", "index.html", "scene/a.bin"]);
  assert.equal(plan.renderer, "hybrid");
  assert.deepEqual(plan.hybrid, {
    renderScale: 2 / 3, rayScale: 0.5, shadowSamples: 1, aoSamples: 0,
    diffuseSamples: 2, reflectionSamples: 2, reflectionBounces: 1,
    maxTransparentLayers: 4, maxTransmissionCrossings: 4,
  });
  assert.deepEqual(plan.hybridV2, { shadowRayScale: 1 });
  assert.equal(plan.files["scene/a.bin"].sha256, "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  const code = readFileSync(join(result.out, "game.js"), "utf8");
  assert.equal(plan.modules["game.js"].length, code.length);
  assert.doesNotMatch(code, /from\s*["']three["']/);
  assert.equal(readFileSync(join(result.out, "index.html"), "utf8"), "<!doctype html><title>Street</title>");
  rmSync(root, { recursive: true, force: true });
});

test("a package links the styles that the code imports, after the page's own", async () => {
  const linked = async (html: string, code = 'import "./look.css";\n') => {
    const root = project({ "src/main.ts": code, "src/look.css": "p { color: red }", "page.html": html }, { html: "page.html" });
    const { out } = await packageProject(root, loadManifest(root));
    const page = readFileSync(join(out, "index.html"), "utf8"), files = Object.keys(JSON.parse(readFileSync(join(out, "files.json"), "utf8")).files).sort();
    rmSync(root, { recursive: true, force: true });
    return { page, files };
  };
  const link = '<link rel="stylesheet" href="game.css">\n';
  const { page, files } = await linked("<!doctype html><html><head><style>p{}</style></head><body><p>a</p></body></html>");
  assert.equal(page, "<!doctype html><html><head><style>p{}</style>" + link + "</head><body><p>a</p></body></html>");
  assert.deepEqual(files, ["game.css", "game.js", "index.html"]);
  assert.equal((await linked("<!doctype html>\n<p>a</p>")).page, "<!doctype html>\n" + link + "<p>a</p>", "a page without a head");
  assert.equal((await linked("<p>a</p>", "console.log(1);\n")).page, "<p>a</p>", "no styles, nothing to link");
});

test("the dev server's package follows the code and the page", async () => {
  const root = project({ "src/main.ts": 'import "./look.css";\nconsole.log("one");\n', "src/look.css": "p { color: red }", "page.html": "<p>one</p>" }, { html: "page.html" });
  const out = join(root, ".threert/dev"), said: (string | undefined)[] = [];
  let heard = () => {};
  const next = async (n: number) => { while (said.length < n) await new Promise<void>(done => { heard = done; }); return said[n - 1]; };
  const ctx = await watchPackage(root, loadManifest(root), out, error => { said.push(error); heard(); });
  const has = (file: string) => readFileSync(join(out, file), "utf8");
  try {
    assert.equal(await next(1), undefined);
    assert.match(has("game.js"), /"one"/);
    assert.match(has("index.html"), /game\.css">\n<p>one/);
    writeFileSync(join(root, "page.html"), "<p>two</p>");
    writeFileSync(join(root, "src/main.ts"), 'console.log("two");\n');
    await ctx.rebuild();
    assert.equal(said.at(-1), undefined);
    assert.equal(has("index.html"), "<p>two</p>", "the styles are gone with their import");
    const plan = JSON.parse(has("files.json"));
    assert.deepEqual(Object.keys(plan.files).sort(), ["game.js", "index.html"]);
    assert.equal(plan.modules["game.js"].length, has("game.js").length);
    writeFileSync(join(root, "src/main.ts"), "console.log(;\n");
    await ctx.rebuild().catch(() => {});
    assert.match(said.at(-1)!, /main\.ts:1/);
  } finally { await ctx.dispose(); }
  rmSync(root, { recursive: true, force: true });
});

test("the dev loop starts the game again when it can be built, and only then", { timeout: 60000 }, async () => {
  const root = project({ "src/main.ts": 'console.log("one");\n', "page.html": "<p>a</p>", "assets/a.json": "1" }, { html: "page.html", assets: "assets" });
  // A device that says when a game is started on it.
  const code = `
    const [{ dev }, { loadManifest }] = await Promise.all([import(${JSON.stringify(new URL("../src/dev.ts", import.meta.url).href)}), import(${JSON.stringify(new URL("../src/manifest.ts", import.meta.url).href)})]);
    const root = process.argv[1], none = () => {};
    await dev(root, loadManifest(root), { label: "Android", WATTS: 10, paged: () => true, device: () => "one", build: async () => "app", install: none, installed: () => true,
      forward: () => "", unforward: none, launch: () => console.log("STARTED"), logs: none, stopLogs: none }, { port: 0 });`;
  const child = spawn(process.execPath, ["--input-type=module", "-e", code, root], { stdio: ["ignore", "pipe", "pipe"] });
  let said = "";
  for (const from of [child.stdout, child.stderr]) from.on("data", (text: Buffer) => { said += text; });
  const starts = () => said.split("STARTED").length - 1;
  const until = async (done: () => boolean) => { while (!done()) { assert.equal(child.exitCode, null, said); await new Promise(go => setTimeout(go, 20)); } };
  try {
    await until(() => starts() === 1 && said.includes("Save a file to reload"));
    writeFileSync(join(root, "assets/a.json"), "2");
    await until(() => starts() === 2);
    writeFileSync(join(root, "src/main.ts"), "console.log(;\n");
    await until(() => said.includes("does not build"));
    writeFileSync(join(root, "assets/a.json"), "3");
    await new Promise(go => setTimeout(go, 600));
    assert.equal(starts(), 2, "there is no script to start with");
    writeFileSync(join(root, "src/main.ts"), 'console.log("two");\n');
    await until(() => starts() === 3);
  } finally {
    child.kill();
    await once(child, "exit");
  }
  rmSync(root, { recursive: true, force: true });
});

test("a page as the entry asks for the Vite that builds it, or for the script", async () => {
  const root = project({ "index.html": "", "hud.html": "" }, { entry: "index.html" });
  const m = loadManifest(root);
  assert.equal(m.html, undefined, "it is built, and not read as it is");
  await assert.rejects(bundle(root, m), /this build takes a script alone/);
  await assert.rejects(packageProject(root, m), /Declare vite in package\.json/);
  await assert.rejects(packageProject(root, { ...m, html: "hud.html" }), /The entry is a page already/);
  rmSync(root, { recursive: true, force: true });
});

test("a game's file does not take the place of the package's, or the app's of the game's", async () => {
  const root = project({ "web/main.ts": "", "web/files.json": "{}", "app/icon.png": "the app's", "game/main.ts": "", "game/icon.png": "the game's" }, { entry: "web/main.ts", root: "web", assets: "web" });
  await assert.rejects(packageProject(root, loadManifest(root)), /The game has files\.json at its site root/);
  const m = { ...loadManifest(root), entry: "game/main.ts", root: "game", assets: "game", icon: "app/icon.png" };
  const { out } = await packageProject(root, m);
  stageIdentity(root, m, out);
  assert.equal(readFileSync(join(out, "icon.png"), "utf8"), "the game's");
  assert.equal(readFileSync(join(out, "threert-app/icon.png"), "utf8"), "the app's");
  assert.throws(() => stageIdentity(root, m, out), /The game has an app\.json/);
  rmSync(root, { recursive: true, force: true });
});

test("package refuses an entry that exports", async () => {
  const root = project({ "src/main.ts": "export const x = 1;\n" });
  await assert.rejects(packageProject(root, loadManifest(root)), /entry must be the game itself/);
  rmSync(root, { recursive: true, force: true });
});

test("downloadable projects carry their controls, guide and deck together with the code", async t => {
  const guide = { hint: "Walk", rows: [["Left stick", "Walk"]] };
  const companion = { defaultTab: "controls", deck: [{ label: "Tour", action: "KeyM" }] };
  const root = project({ "src/main.ts": "globalThis.ready = true" }, { guide, companion });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const m = loadManifest(root);
  const { out } = await packageProject(root, m);
  const plan = JSON.parse(readFileSync(join(out, "files.json"), "utf8"));
  assert.equal(plan.build, m.build);
  assert.deepEqual(plan.input, m.input);
  assert.deepEqual(plan.controls, { gamepad: "standard" });
  assert.deepEqual(plan.guide, guide);
  assert.deepEqual(plan.companion, companion);

  const code = readFileSync(join(out, "game.js"), "utf8");
  const original = () => [];
  const events = new EventTarget();
  const env = () => ({
    navigator: { userAgent: "Android ThreeRT/0.6", getGamepads: original },
    performance, __inputEvent() {}, addEventListener: events.addEventListener.bind(events),
    removeEventListener: events.removeEventListener.bind(events),
  });
  const old: any = env();
  runInNewContext(code, old);
  old.__pad({ type: "axis", lx: -.86, ly: .34, rx: .5, ry: -.75 });
  assert.deepEqual(Array.from(old.navigator.getGamepads()[0].axes), [-.86, .34, .5, -.75]);
  events.dispatchEvent(new Event("blur"));
  assert.equal(old.navigator.getGamepads().length, 0);
  events.dispatchEvent(new Event("pagehide"));
  assert.equal(old.__pad, undefined);
  assert.equal(old.navigator.getGamepads, original);

  const existing = () => {};
  const current = { ...env(), __pad: existing };
  runInNewContext(code, current);
  assert.equal(current.__pad, existing);
  assert.equal(current.navigator.getGamepads, original);
  const web = { navigator: { userAgent: "Android", getGamepads: original } };
  runInNewContext(code, web);
  assert.equal(web.navigator.getGamepads, original);
  for (const profile of [{ input: { touch: m.input.touch } }, { controls: { stick: "wasd" as const } }]) {
    await packageProject(root, { ...m, ...profile });
    const result = JSON.parse(readFileSync(join(out, "files.json"), "utf8"));
    assert.deepEqual(result.controls, "controls" in profile ? profile.controls : undefined);
    assert.doesNotMatch(readFileSync(join(out, "game.js"), "utf8"), /__pad/);
  }
});

test("a Mac app's name is one file in the folder it is built to", () => {
  assert.deepEqual(["Desk Clock", "../../x", "..", "a/b:c", "/", "Café №5"].map(fileName), ["Desk Clock", "x", "App", "a b c", "App", "Café №5"]);
});
