import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { createHash } from "node:crypto";
import { zipSync, strToU8 } from "fflate";
import { build } from "esbuild";
import { stageIdentity, threeGlobals } from "../src/bundle.ts";
import { packageProject } from "../src/package.ts";
import { catalogEntry } from "../../tools/renderer-entry.ts";
import { entryDigest, loadManifest, nativeHostDigest, stagedApp, type AppManifest } from "../src/manifest.ts";
import { downloadGame, enroll, inspectGame } from "../../tools/game-delivery.ts";
import { createThreeRTRuntime } from "../../runtime/js/core/capabilities.ts";

const project: Omit<AppManifest, "resolution"> = { name: "Game", id: "org.example.game", version: "1", build: 1, entry: "main.ts",
  input: { touch: { needs: ["input.touch"], controls: "page" } } };
const meshlet = { requiredFeatures: ["meshlet", "hw-rt"] };
const cli = join(import.meta.dirname, "../threert.ts");

test("desktop project startup awaits admission before importing any game dependency", async t => {
  const root = mkdtempSync(join(tmpdir(), "threert-desktop-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const out = join(root, "out");
  mkdirSync(join(root, "web"));
  writeFileSync(join(root, "web/before.ts"), "globalThis.sideEffect = true;");
  writeFileSync(join(root, "web/main.ts"), `
    import "./before.ts";
    import { HybridRenderer } from "@threert/three/hybrid";
    import { WebGPURenderer } from "three/webgpu";
    await Promise.resolve();
    globalThis.entered = HybridRenderer === WebGPURenderer;
  `);
  for (const feature of ["meshlet", "compute"]) {
    const rendererRequirements = { requiredFeatures: [feature] };
    writeFileSync(join(root, "threert.json"), JSON.stringify({
      ...project, root: "web", entry: "web/main.ts", renderer: "hybrid", rendererRequirements,
    }));
    const result = spawnSync(process.execPath, [cli, "build",
      "--project", root, "--renderer", "hybrid", "--js-only", "--out", out], { encoding: "utf8", windowsHide: true });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    const app = JSON.parse(readFileSync(join(out, "app.json"), "utf8"));
    const script = readFileSync(join(out, "sample.js"), "utf8");
    assert.deepEqual(app.renderer, rendererRequirements);
    assert.equal(app.entryDigest, entryDigest(app, script));
    assert.equal(script.includes("Meshlet draw"), feature === "meshlet");
    const logs: string[] = [], exits: number[] = [];
    const sys = { now: () => 0, readAsset() {}, log(...args: unknown[]) { logs.push(args.join(" ")); },
      wakeAt() {}, requestFrame() {}, exit(code: number) { exits.push(code); } };
    const gpu = { windowInfo: () => [1600, 1200], windowCanvas: () => 1, canvasResize() {}, canvasCreate: () => 2 };
    const context: Record<string, unknown> = {
      WebAssembly: undefined, __native: { sys, gpu }, __boot: { url: "http://localhost/", width: 800, height: 600, dpr: 2 },
    };
    runInNewContext(readFileSync(join(out, "runtime.js"), "utf8"), context);
    runInNewContext(script, context);
    await new Promise(resolve => setImmediate(resolve));
    if (feature === "meshlet") {
      assert.deepEqual(exits, [1]);
      assert.match(logs.join("\n"), /Meshlet unavailable.*WebAssembly/);
      assert.ok(!("sideEffect" in context) && !("entered" in context));
    } else {
      assert.deepEqual(exits, []);
      assert.equal(context.sideEffect, true);
      assert.equal(context.entered, true);
    }
  }
});

test("project builds preserve hard requirements and reject malformed renderer settings", async t => {
  const cwd = mkdtempSync(join(tmpdir(), "threert-project-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const root = join(cwd, "game"), out = join(cwd, "bundle");
  mkdirSync(root);
  const manifest = (rendererRequirements: unknown, renderer?: unknown) => {
    writeFileSync(join(root, "threert.json"), JSON.stringify({ ...project, renderer, rendererRequirements }));
    return loadManifest(root);
  };
  writeFileSync(join(root, "main.ts"), 'import "./before.ts"; globalThis.entered = true;');
  writeFileSync(join(root, "before.ts"), "globalThis.sideEffect = true;");
  for (const renderer of [null, [], "webgpu", { fallback: "yes" }, { prefer: [] }, { paradigm: "bogus" },
    { requiredFeature: "meshlet" }, ...[[], ["a", "a"], [" "], ["", 5], false].map(requiredFeatures => ({ requiredFeatures }))]) {
    assert.throws(() => manifest(renderer), /renderer/);
  }
  assert.throws(() => manifest(meshlet, meshlet), /only once/);
  assert.deepEqual(stagedApp(manifest(undefined, meshlet), "script").renderer, meshlet);
  const code = (pref?: unknown, mode?: string) => {
    manifest(pref, mode);
    const result = spawnSync(process.execPath, [cli, "bundle", "--project", "game", "--release", "--out", "bundle"],
      { cwd, encoding: "utf8", windowsHide: true });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    const app = JSON.parse(readFileSync(join(out, "app.json"), "utf8"));
    const script = readFileSync(join(out, "game.js"), "utf8");
    assert.deepEqual(app.renderer, pref);
    assert.equal(app.entryDigest, entryDigest(app, script));
    return script;
  };
  const host = [join(root, "main.ts"), join(root, "before.ts")];
  assert.notEqual(await nativeHostDigest("ios-device", host), await nativeHostDigest("ios-simulator", host));
  const plain = code();
  assert.equal(code(undefined, "webgpu"), plain);
  writeFileSync(join(root, "main.ts"), 'import "./before.ts"; await Promise.resolve(); globalThis.entered = true;');
  const guard = code({ requiredFeatures: ["compute"] }, "hybrid");
  assert.doesNotMatch(plain + guard, /Meshlet draw|meshopt_clusterizer/);
  const probe = code(meshlet);
  assert.match(probe, /Meshlet draw/);

  const rt = createThreeRTRuntime("android");
  const errors: string[] = [];
  const context = { ThreeRT: rt, THREE: {}, setTimeout, clearTimeout,
    __androidPost: (msg: string) => errors.push(JSON.parse(msg).message) };
  const checkpoint = () => new Promise(resolve => setImmediate(resolve));
  runInNewContext(guard, context);
  await checkpoint();
  assert.match(errors[0], /renderer/);
  assert.ok(!("sideEffect" in context) && !("entered" in context));
  rt.registerRenderer({ descriptor: { id: "raster", installed: true, priority: 1, paradigm: "raster",
    features: ["compute"] }, create() {} });
  runInNewContext(probe, context);
  await checkpoint();
  assert.match(errors[1], /Meshlet unavailable/);
  assert.ok(!("sideEffect" in context) && !("entered" in context));
  runInNewContext(guard, context);
  await checkpoint();
  assert.equal(errors.length, 2);
  assert.ok("sideEffect" in context && "entered" in context);
});

test("a downloadable package keeps its renderer mode and guards the entire game module", async t => {
  const root = mkdtempSync(join(tmpdir(), "threert-package-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, "main.ts"), 'import "./before.ts"; await Promise.resolve(); globalThis.entered = true;');
  writeFileSync(join(root, "before.ts"), "globalThis.sideEffect = true;");
  const rendererRequirements = { requiredFeatures: ["compute"] };
  const app = { ...project, resolution: 720, renderer: "hybrid", rendererRequirements } as const;
  const { out } = await packageProject(root, app);
  const plan = JSON.parse(readFileSync(join(out, "files.json"), "utf8"));
  assert.equal(plan.renderer, "hybrid");
  assert.deepEqual(plan.rendererRequirements, rendererRequirements);
  const module = () => "(async () => {\n" + readFileSync(join(out, "game.js"), "utf8") + "\n})()";
  const rt = createThreeRTRuntime("android");
  const context = { ThreeRT: rt };
  await assert.rejects(runInNewContext(module(), context), /renderer/);
  assert.ok(!("sideEffect" in context) && !("entered" in context));
  rt.registerRenderer({ descriptor: { id: "raster", installed: true, priority: 1, paradigm: "raster",
    features: ["compute"] }, create() {} });
  await packageProject(root, { ...app, rendererRequirements: meshlet });
  await assert.rejects(runInNewContext(module(), { ...context, THREE: {}, setTimeout, clearTimeout }), /Meshlet unavailable/);
  await packageProject(root, app);
  await runInNewContext(module(), context);
  assert.ok("sideEffect" in context && "entered" in context);
  writeFileSync(join(root, "main.ts"), "export default 1;");
  await assert.rejects(packageProject(root, app), /entry must be the game itself/);
});

test("a ray traced Android app is staged as its package, with what the shell shows of it", async t => {
  const root = mkdtempSync(join(tmpdir(), "threert-app-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "art"));
  writeFileSync(join(root, "main.ts"), "globalThis.entered = true;");
  writeFileSync(join(root, "art/icon.png"), "icon");
  writeFileSync(join(root, "art/front.png"), "splash");
  const app: AppManifest = { ...project, resolution: 1080, renderer: "hybrid", icon: "art/icon.png",
    splash: { image: "art/front.png", background: "#070a12", fit: "cover" } };
  const { out } = await packageProject(root, app, { release: true, out: join(root, "staged") });
  stageIdentity(root, app, out);
  const read = (name: string) => readFileSync(join(out, name), "utf8");
  assert.equal(read("threert-app/icon.png"), "icon");
  assert.equal(read("threert-app/splash.png"), "splash");
  assert.equal(JSON.parse(read("files.json")).renderer, "hybrid");
  const staged = JSON.parse(read("app.json"));
  assert.equal(staged.id, app.id);
  assert.deepEqual(staged.splash, { image: "threert-app/splash.png", background: "#070a12", fit: "cover" });
  assert.ok(existsSync(join(out, "game.js")));
});

test("stage requirements from the actual desktop, Android and iOS package, reject mismatched scripts", () => {
  const m = { ...project, resolution: 720, renderer: meshlet } as const;
  const app = stagedApp(m, "script");
  for (const [ext, platform, prefix] of [["zip", "windows", ""], ["apk", "android", "assets/"], ["ipa", "ios", "Payload/Game.app/"]]) {
    const mobile = ext !== "zip";
    const artifact = (script: string, renderer: object, version = app.version, native = "a".repeat(64)) => zipSync({
      [prefix + (mobile ? "app/app.json" : "app.json")]: strToU8(JSON.stringify({ ...app, platform, renderer, version })),
      [prefix + (mobile ? "app/game.js" : "sample.js")]: strToU8(script),
      [prefix + "runtime.js"]: strToU8("runtime"),
      ...(mobile ? { [prefix + "renderer.sha256"]: strToU8(native) } : {}),
      [prefix + (mobile ? "three.js" : "threert-hybrid.exe")]: strToU8("host"),
    });
    const file = "test." + ext;
    const build = inspectGame(file, artifact("script", meshlet));
    assert.deepEqual(build.renderer, meshlet);
    assert.equal(build.backend, mobile ? "raster" : "webgpu");
    assert.equal(build.platform, platform);
    if (mobile) {
      assert.notEqual(inspectGame(file, artifact("script", meshlet, "1", "b".repeat(64))).runtime, build.runtime);
      assert.throws(() => inspectGame(file, artifact("script", meshlet, "1", "bad")), /fingerprint/);
    }
    assert.throws(() => inspectGame(file, artifact("stale", meshlet)), /do not match/);
    assert.throws(() => inspectGame(file, artifact("script", {})), /do not match/);
    assert.throws(() => inspectGame(file, artifact("script", meshlet, "2")), /do not match/);
  }
});

test("a mixed hosted catalog checks the selected game before the first network request", async t => {
  const root = mkdtempSync(join(tmpdir(), "threert-catalog-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const entry = join(root, "player.js");
  writeFileSync(entry, 'fetch("index.html");');
  const contents = catalogEntry(entry, [meshlet, { requiredFeatures: ["hw-rt"] }]);
  const code = await build({ stdin: { contents, resolveDir: root }, bundle: true, write: false,
    format: "iife", platform: "browser", target: "es2019", plugins: [threeGlobals()] });
  const rt = createThreeRTRuntime("android");
  rt.registerRenderer({ descriptor: { id: "raster", installed: true, priority: 1, paradigm: "raster",
    features: ["compute"] }, create() {} });
  const errors: string[] = [], requests: string[] = [];
  async function launch(rendererRequirements?: object) {
    runInNewContext(code.outputFiles[0].text, {
      ThreeRT: rt, __boot: { game: { rendererRequirements } }, fetch: (url: string) => requests.push(url),
      __androidPost: (msg: string) => errors.push(JSON.parse(msg).message),
    });
    await new Promise(resolve => setImmediate(resolve));
  }
  await launch({ requiredFeatures: ["hw-rt"] });
  assert.match(errors[0], /hw-rt/);
  await launch({ requiredFeature: "meshlet" });
  assert.match(errors[1], /unknown field renderer/);
  assert.deepEqual(requests, []);
  await launch();
  assert.deepEqual(requests, ["index.html"]);
  assert.equal(errors.length, 2);
});

test("provision separately, pin the selected build and verify the bytes before installing", async t => {
  const dir = mkdtempSync(join(tmpdir(), "threert-device-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const profile = { platform: "windows", runtime: "host", expiresAt: Date.now() + 60000, renderers: [
    { id: "webgpu", paradigm: "raster", priority: 1, installed: true, features: ["meshlet"] },
  ] } as const;
  const store = join(dir, "store"), secret = join(dir, "token"), out = join(dir, "game.zip");
  assert.throws(() => enroll(store, profile, join(store, "token")), /outside/);
  assert.throws(() => enroll(store, { ...profile, expiresAt: 1 }, secret), /Expired/);
  enroll(store, profile, secret);
  const token = readFileSync(secret, "utf8");
  const sha = (text: string) => createHash("sha256").update(text).digest("hex");
  assert.deepEqual(JSON.parse(readFileSync(join(store, "games/devices", sha(token) + ".json"), "utf8")), profile);
  const item = { id: project.id, version: "1", build: 1, platform: profile.platform, runtime: profile.runtime,
    backend: "webgpu", renderer: {}, sha256: sha("bundle"), format: "zip" };
  let body = "truncated";
  t.mock.method(globalThis, "fetch", async (url: URL, options: RequestInit) => {
    const headers = new Headers(options.headers);
    assert.equal(headers.get("authorization"), "Bearer " + token);
    assert.equal(options.redirect, "error");
    if (url.pathname === "/games") return Response.json([item]);
    assert.equal(url.pathname, "/games/" + project.id);
    assert.equal(headers.get("if-match"), '"' + item.sha256 + '"');
    return new Response(body);
  });
  const get = (origin = "https://store.test") => downloadGame(origin, project.id, secret, out);
  await assert.rejects(get("http://store.test"), /HTTPS/);
  await assert.rejects(get(), /hash mismatch/);
  assert.equal(existsSync(out), false);
  body = "bundle";
  assert.deepEqual(await get(), item);
  assert.equal(readFileSync(out, "utf8"), body);
  await assert.rejects(get(), /EEXIST/);
});
