import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { Script } from "node:vm";
import { desktopArgs } from "../../../cli/src/desktop.ts";
import { parseArgs } from "../../../cli/threert.ts";
import { bundleHybridEntry, reconstructionHint } from "../../hybrid-entry.ts";
import { viteProject } from "../../hybrid-vite.ts";

const cli = resolve(import.meta.dirname, "../../build.ts");
const desktop = resolve(import.meta.dirname, "../../../cli/threert.ts");
const sample = 'import { WebGPURenderer } from "three/webgpu"; console.log(WebGPURenderer);';
const manifest = JSON.stringify({ type: "module", devDependencies: { vite: "*" }, scripts: { build: "vite build" } });
function pageOf(code: string) {
  const first = code.split("\n", 1)[0];
  assert.ok(first.startsWith("Object.assign(__native.sys,"));
  return JSON.parse(first.slice("Object.assign(__native.sys,".length, -2));
}

function fixture(t: TestContext) {
  const parent = realpathSync(tmpdir());
  const root = mkdtempSync(join(parent, "threert vite "));
  t.after(() => {
    if (dirname(realpathSync(root)) === parent) rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });
  const save = (name: string, contents: string) => {
    const file = join(root, name);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, contents);
    return file;
  };
  const entry = save("src/main.ts", sample);
  const out = join(root, "out");
  return { root, save, entry, out };
}

test("only unconfigured built-in demos may use reference capture defaults", () => {
  const hint = (defaults = {}) => JSON.parse(reconstructionHint(defaults, "demo").split("reconstruction ")[1]);
  assert.deepEqual(hint(), { upscaler: "auto", referenceStill: true });
  assert.deepEqual(hint({ quality: "high" }), { upscaler: "auto" });
  assert.deepEqual(hint({ upscaler: "dlss" }), { upscaler: "dlss" });
  assert.equal(reconstructionHint(), reconstructionHint({ quality: "high" }, "demo"));
});

test("hybrid bundles carry both device hints through the final build", async t => {
  const { save } = fixture(t);
  const entry = save("src/main.ts", sample);
  const defaults = { upscaler: "off", denoiser: "dlss-rr", reflectionSamples: 3 } as const;
  const code = await bundleHybridEntry(entry, { defaults, bundler: "esbuild" });
  assert.equal(code.trimEnd().split("\n").at(-1), '// threert:reconstruction {"upscaler":"off","denoiser":"dlss-rr"}');
});

test("Vite auto-detection stops at project and package boundaries and respects --bundler", t => {
  const { root, save, entry } = fixture(t);
  save("vite.config.mts", "throw Error('unexpected config execution')");
  save("package.json", "{}");
  assert.equal(viteProject(entry), undefined);
  save("package.json", JSON.stringify({ dependencies: { vite: "8" } }));
  assert.equal(viteProject(entry), root);
  assert.equal(viteProject(entry, root, "esbuild"), undefined);
  assert.equal(viteProject(entry, dirname(entry)), undefined);
  save("src/package.json", "{}");
  assert.equal(viteProject(entry), undefined);
  assert.equal(viteProject(entry, undefined, "vite"), dirname(entry));
  const args = desktopArgs(
    parseArgs(["build", "--renderer", "hybrid", "--project", root, "--entry", "src/main.ts", "--bundler", "esbuild"])
  );
  assert.deepEqual(args.slice(2, 4), ["--bundler", "esbuild"]);
  const sibling = resolve("../external-game/src/main.ts");
  const direct = desktopArgs(parseArgs(["build", "--renderer", "hybrid", "--entry", sibling]));
  assert.ok(!direct.includes("--base") && direct.includes(sibling));
  const bounded = desktopArgs(parseArgs(["build", "--renderer", "hybrid", "--entry", sibling, "--project", root]));
  assert.equal(bounded[bounded.indexOf("--base") + 1], root);
});

test("desktop project assets are served relative to the declared site root", t => {
  const { root, save, out } = fixture(t);
  save("src/scene/data.txt", "asset");
  const app = {
    name: "Nested", id: "com.example.nested", version: "1.0.0", build: 1,
    renderer: "hybrid", root: "src", entry: "src/main.ts", assets: "src/scene",
    input: { gamepad: { needs: ["input.buttons"] }, touch: { needs: ["input.touch"], controls: "page" } },
  };
  const args = ["build", "desktop", "--renderer", "hybrid", "--project", root, "--out", out, "--js-only"];
  for (const hybrid of [undefined, { quality: "high" }]) {
    save("threert.json", JSON.stringify({ ...app, hybrid }));
    const result = spawnSync(process.execPath, [desktop, ...args], { encoding: "utf8", windowsHide: true });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    const { files } = pageOf(readFileSync(join(out, "sample.js"), "utf8"));
    assert.deepEqual(Object.keys(files), ["/scene/data.txt"]);
    const staged = JSON.parse(readFileSync(join(out, "app.json"), "utf8"));
    assert.equal(staged.id, app.id);
    assert.equal(staged.renderer, undefined);
  }
});

test("a desktop build shows the page that threert.json names, unless told another", t => {
  const { root, save, out } = fixture(t);
  save("web/page.html", "<title>Mine</title><main>hud</main>");
  const other = save("other.html", "<main>other</main>");
  save("threert.json", JSON.stringify({ name: "Game", id: "com.example.game", version: "1", build: 1,
    entry: "src/main.ts", html: "web/page.html", input: { gamepad: { needs: ["input.buttons"] } } }));
  const page = (...args: string[]) => {
    const r = spawnSync(process.execPath, [cli, "--renderer", "hybrid", "--js-only", "--project", root, "--out", out, ...args], { encoding: "utf8" });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    return pageOf(readFileSync(join(out, "sample.js"), "utf8")).html;
  };
  assert.match(page(), /<main>hud<\/main>/);
  assert.match(page("--html", other), /<main>other<\/main>/);
});

test("standalone CLI entries respect nested package boundaries and asset mounts", async t => {
  const { root, save } = fixture(t);
  save("package.json", manifest);
  save("vite.config.mjs", "throw Error('unexpected parent Vite config')");
  save("game/package.json", "{}");
  save("game/src/main.ts", sample);
  save("game/public/models/cube.txt", "cube");
  const result = spawnSync(
    process.execPath,
    [
      desktop,
      "build",
      "--renderer",
      "hybrid",
      "--js-only",
      "--entry",
      "game/src/main.ts",
      "--assets",
      "game/public/models",
    ],
    { cwd: root, encoding: "utf8", windowsHide: true }
  );
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.doesNotMatch(result.stdout, /Running Vite/);
  const out = join(root, ".threert/desktop");
  const line = readFileSync(join(out, "sample.js"), "utf8").split("\n", 1)[0];
  const { files } = pageOf(line);
  assert.deepEqual(Object.keys(files), ["/public/models/cube.txt"]);
  assert.equal(readFileSync(join(out, "_assets", files["/public/models/cube.txt"][0]), "utf8"), "cube");

  // Without its own manifest a loose script still keeps its local URLs.
  const loose = save("loose/src/main.ts", sample);
  const asset = save("loose/public/models/piece.txt", "piece");
  const plain = await bundleHybridEntry(loose, { out, bundler: "esbuild", assets: dirname(asset) });
  assert.deepEqual(Object.keys(pageOf(plain).files), ["/public/models/piece.txt"]);
  const page = save("loose/ui/start.html", "<main>custom UI</main>");
  const withPage = pageOf(
    await bundleHybridEntry(loose, { out, bundler: "esbuild", html: page, assets: dirname(asset) })
  );
  assert.equal(withPage.documentURL, "http://localhost/ui/start.html");
  assert.deepEqual(withPage.files, pageOf(plain).files);
  await assert.rejects(
    bundleHybridEntry(join(root, "game/src/main.ts"), {
      out,
      bundler: "esbuild",
      assets: dirname(asset),
    }),
    /inside the project/
  );
});

test("a worker is packaged as one script, and what a module names beside itself comes along", async t => {
  const { root, save, out } = fixture(t);
  const entry = save("src/main.ts", [
    sample, 'import { decoder } from "decoder";',
    'const solver = new Worker(new URL("./sim/solver.ts", import.meta.url), { type: "module" });',
    'const table = new URL("./table.bin?v=1", import.meta.url), absent = new URL("./absent.bin", import.meta.url);',
    'console.log(solver, table.href, absent.href, decoder.href, "new Worker(new URL(\\"./quoted.ts\\", import.meta.url))");',
  ].join("\n"));
  save("src/table.bin", "table");
  save("src/sim/solver.ts", 'import { step } from "./step.ts"; const wasm: URL = new URL("./step.wasm", import.meta.url); postMessage([step, wasm.href, () => new Worker(new URL("./solver.ts", import.meta.url))]);');
  save("src/sim/step.ts", 'export const step = "marker-step";');
  save("src/sim/step.wasm", "wasm");
  save("node_modules/decoder/package.json", JSON.stringify({ name: "decoder", main: "lib/index.js", type: "module" }));
  save("node_modules/decoder/lib/index.js", 'export const decoder = new URL("../bin/decoder.js", import.meta.url);');
  save("node_modules/decoder/bin/decoder.js", "var Decoder = {};");
  const code = await bundleHybridEntry(entry, { out, base: root, bundler: "esbuild" }), { files } = pageOf(code);
  const read = (path: string) => readFileSync(join(out, "_assets", files[path][0]), "utf8");
  const [worker, wasm, decoder] = ["solver.js", "step.wasm", "decoder.js"].map(name => Object.keys(files).find(path => new RegExp(`^/_files/\\w{8}/${name}$`).test(path))!);
  assert.deepEqual(Object.keys(files).sort(), ["/src/table.bin", worker, wasm, decoder].sort());
  assert.deepEqual([read("/src/table.bin"), read(wasm), read(decoder)], ["table", "wasm", "var Decoder = {};"]);
  assert.equal(files[worker][1], "text/javascript");
  for (const path of [worker, decoder]) assert.ok(code.includes(path), path);
  // (It may start itself again: that is the same script.)
  const script = read(worker);
  new Script(script);
  assert.match(script, /marker-step/);
  assert.ok(script.includes(wasm) && script.includes(worker));
  save("src/sim/step.ts", 'export const step = await Promise.resolve("marker-wait");');
  const { files: again } = pageOf(await bundleHybridEntry(entry, { out, base: root, bundler: "esbuild" }));
  assert.match(readFileSync(join(out, "_assets", again[worker][0]), "utf8"), /await Promise/);
});

test("explicit esbuild skips Vite, the HTML adapter and automatic public assets", async t => {
  const { root, save, entry, out } = fixture(t);
  save("package.json", manifest);
  save("vite.config.js", "throw Error('unexpected config execution')");
  save("index.html", "<main id='unused'></main>");
  save("public/info.txt", "plain");
  const code = await bundleHybridEntry(entry, { base: root, out, bundler: "esbuild" });
  new Script(code);
  assert.deepEqual(pageOf(code), { files: {} });
  assert.ok(code.includes("__native.sys.documentReady();"));
  assert.ok(!existsSync(out));
});

test("the Meshlet probe cannot stand in for an application's renderer import", async t => {
  const { save } = fixture(t);
  const entry = save("src/main.ts", "globalThis.entered = true;");
  await assert.rejects(bundleHybridEntry(entry, { renderer: { requiredFeatures: ["meshlet"] } }),
    /Expected a source entry importing WebGPURenderer or HybridRenderer/);
});

test("an invalid entry, linked asset destination or overlapping output cannot modify the project", async t => {
  const { root, save, entry, out } = fixture(t);
  const assets = join(root, "assets");
  save("assets/data.txt", "original");
  const outside = save("outside.ts", sample);
  await assert.rejects(bundleHybridEntry(outside, { base: dirname(entry), out }), /inside the project/);
  const link = process.platform === "win32" ? "junction" : "dir";
  const alias = join(root, "output-alias");
  symlinkSync(assets, alias, link);
  await assert.rejects(bundleHybridEntry(entry, { base: root, assets, out: alias }), /outside the asset folder/);
  const conflict = join(root, "conflict");
  save("conflict/_assets/data.txt", "original");
  await assert.rejects(
    bundleHybridEntry(entry, { base: root, assets: join(conflict, "_assets"), out: conflict }),
    /outside the asset folder/
  );
  assert.deepEqual(readdirSync(join(conflict, "_assets")), ["data.txt"]);
  mkdirSync(out);
  symlinkSync(assets, join(out, "_assets"), link);
  await assert.rejects(bundleHybridEntry(entry, { base: root, assets, out }), /dedicated _assets/);
  assert.deepEqual(readdirSync(assets), ["data.txt"]);
  const original = save("runtime.js", sample);
  const result = spawnSync(
    process.execPath,
    [cli, "--renderer", "hybrid", "--js-only", "--entry", original, "--base", root, "--out", root],
    { encoding: "utf8", windowsHide: true }
  );
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Refusing to overwrite/);
  assert.equal(readFileSync(original, "utf8"), sample);
  save("src/main.ts", sample + ' import "../runtime.js";');
  const imported = spawnSync(
    process.execPath,
    [cli, "--renderer", "hybrid", "--js-only", "--entry", entry, "--base", root, "--out", root],
    { encoding: "utf8", windowsHide: true }
  );
  assert.notEqual(imported.status, 0);
  assert.match(imported.stderr, /Refusing to overwrite imported source/);
  assert.equal(readFileSync(original, "utf8"), sample);
  assert.ok(!existsSync(join(root, "sample.js")));
  const config = save("app.json", '{"title":"original"}');
  save("src/main.ts", sample + ' import config from "../app.json"; console.log(config);');
  // Linking a loose script leaves the imported JSON file alone.
  await bundleHybridEntry(entry, { base: root, out: root });
  save("threert.json", JSON.stringify({ name: "Game", id: "com.example.game", version: "1", build: 1,
    entry: "src/main.ts", input: { gamepad: { needs: ["input.buttons"] } } }));
  const metadata = spawnSync(
    process.execPath,
    [cli, "--renderer", "hybrid", "--js-only", "--project", root, "--out", root],
    { encoding: "utf8", windowsHide: true }
  );
  assert.notEqual(metadata.status, 0);
  assert.match(metadata.stderr, /Refusing to overwrite imported source/);
  assert.equal(readFileSync(config, "utf8"), '{"title":"original"}');
});

test("missing Vite is actionable and config errors clean up the isolated directory", async t => {
  const { root, save, entry, out } = fixture(t);
  save("package.json", manifest);
  save("node_modules/vite/package.json", JSON.stringify({ type: "module", exports: "./index.js" }));
  await assert.rejects(bundleHybridEntry(entry, { base: root, out }), /Vite is missing.*Install/);
  // This module deliberately fails inside the project process. No network or
  // external installs are required for the failure and cleanup checks.
  save(
    "node_modules/vite/index.js",
    [
      'export const version = "8", normalizePath = p => p;',
      'export function build({configFile}) { if (configFile === false) throw Error("test failure during build"); }',
    ].join("\n")
  );
  save("out/keep.txt", "before");
  save("out/runtime.js", "previous-runtime");
  const result = spawnSync(
    process.execPath,
    [cli, "--renderer", "hybrid", "--js-only", "--entry", entry, "--out", out, "--bundler=auto"],
    { encoding: "utf8", windowsHide: true }
  );
  assert.notEqual(result.status, 0);
  assert.match(result.stdout, /No vite.config.*production defaults/);
  assert.match(result.stderr, /test failure during build/);
  assert.ok(!readdirSync(out).some(name => name.startsWith(".threert-vite-")));
  assert.equal(readFileSync(join(out, "keep.txt"), "utf8"), "before");
  assert.equal(readFileSync(join(out, "runtime.js"), "utf8"), "previous-runtime");
});

test("a page is an entry only where Vite builds it, and brings its own markup", async t => {
  const { root, save, out } = fixture(t);
  const page = save("index.html", '<script type="module" src="/src/main.ts"></script>');
  await assert.rejects(bundleHybridEntry(page, { out }), /built by its project's Vite/);
  save("package.json", manifest);
  await assert.rejects(bundleHybridEntry(page, { out, bundler: "esbuild" }), /built by its project's Vite/);
  await assert.rejects(bundleHybridEntry(page, { out, html: page }), /a page already/);
  const args = desktopArgs(parseArgs(["build", "game/index.html", "--renderer", "hybrid", "--project", root]));
  assert.equal(args[args.indexOf("--entry") + 1], join(root, "game/index.html"));
});

// Set THREERT_TEST_VITE to an installed Vite project's root to exercise the
// actual production bundler. ThreeRT itself has no runtime dependency on Vite.
const installed = process.env.THREERT_TEST_VITE;
test(
  "project Vite handles aliases, virtual modules, globs, env, CSS and generated assets",
  {
    skip: !installed && "Set THREERT_TEST_VITE to an installed Vite project",
  },
  async t => {
    const { root, save, entry, out } = fixture(t);
    const app = createRequire(resolve(installed!, "package.json"));
    mkdirSync(join(root, "node_modules"));
    symlinkSync(
      dirname(app.resolve("vite/package.json")),
      join(root, "node_modules/vite"),
      process.platform === "win32" ? "junction" : "dir"
    );
    save("package.json", manifest);
    save(".env.production", "VITE_MARKER=marker-production\n");
    save(
      "vite.config.mjs",
      [
        'import { fileURLToPath } from "node:url";',
        'import { writeFileSync } from "node:fs";',
        'import { join } from "node:path";',
        'const alias = fileURLToPath(new URL("./src/alias.ts", import.meta.url));',
        "let output;",
        "export default {",
        '  resolve: { alias: [{find: /^three$/, replacement: "three/webgpu"}, {find:"@fixture", replacement:alias}] },',
        '  build: { manifest: true, assetsInlineLimit: 0, rollupOptions: {input: { browser: "missing.html" }} },',
        '  plugins: [{name:"fixture", configResolved(c) { output = c.build.outDir; },',
        '    resolveId(id) { if (id === "virtual:fixture") return "\\0fixture"; },',
        '    load(id) { if (id === "\\0fixture") return "export default 12345678"; },',
        '    transform(code,id) { if (id === alias) return code.replace("before", "marker-after"); },',
        '    closeBundle() { writeFileSync(join(output,"plugin.txt"), "generated"); }',
        "  }]",
        "};",
      ].join("\n")
    );
    const html = '<main id="fixture"></main><script>throw Error("inert")</script>';
    save("index.html", html);
    save("dist/keep.txt", "original");
    save("public/level one.txt", "payload");
    save("public/.env", "non-public");
    save("src/alias.ts", 'export default "before"');
    save("src/data/scene.ts", 'export default "marker-scene"');
    save("src/mark.svg", '<svg xmlns="http://www.w3.org/2000/svg"/>');
    save("src/styles.css", "body { color: red }");
    save("src/solver.ts", 'import * as step from "./data/scene"; import("./data/scene").then(late => postMessage([step, late]));');
    save(
      "src/main.ts",
      [
        'import * as THREE from "three";',
        'import { HybridRenderer } from "@threert/three/hybrid";',
        'import { float } from "three/tsl";',
        'import feature from "virtual:fixture";',
        'import alias from "@fixture";',
        'import "./styles.css";',
        'const files = import.meta.glob("./data/*.ts", { eager: true });',
        'if (import.meta.hot) console.log("marker-hot");',
        'const logo = new URL("./mark.svg", import.meta.url);',
        'new Worker(new URL("./solver.ts", import.meta.url), { type: "module" });',
        "console.log(HybridRenderer, THREE.WebGPURenderer, float, feature, alias, files, import.meta.env.VITE_MARKER, logo, import.meta.url);",
      ].join("\r\n")
    );
    const code = await bundleHybridEntry(entry, { out, assets: join(root, "public") });
    new Script(code);
    const [manifestLine] = code.split("\n", 1);
    const { files, html: markup, css, documentURL } = pageOf(code);
    assert.equal(markup, "<html><head></head><body>" + html + "</body></html>");
    assert.equal(documentURL, "http://localhost/index.html");
    assert.match(css, /body\s*\{\s*color:\s*red/);
    assert.ok(code.includes("__native.sys.documentReady();"));
    assert.deepEqual(files["/level one.txt"], [createHash("sha256").update("payload").digest("hex"), "text/plain"]);
    assert.deepEqual(files["/level one.txt"], files["/public/level one.txt"]);
    assert.equal(readFileSync(join(out, "_assets", files["/plugin.txt"][0]), "utf8"), "generated");
    for (const ext of [".svg", ".css"]) assert.ok(Object.keys(files).some(file => file.endsWith(ext)));
    const [solver, ...others] = Object.keys(files).filter(file => file.endsWith(".js"));
    assert.match(solver, /^\/assets\/solver-.*\.js$/);
    assert.deepEqual(others, [], "a worker is one script");
    assert.match(readFileSync(join(out, "_assets", files[solver][0]), "utf8"), /marker-scene/);
    assert.ok(!files["/.env"] && !files["/public/.env"] && !files["/.vite/manifest.json"]);
    for (const marker of [
      "12345678",
      "marker-after",
      "marker-scene",
      "marker-production",
      "http://localhost/assets/entry.js",
    ]) {
      assert.ok(code.includes(marker), marker);
    }
    assert.ok(!code.includes("marker-hot"));
    assert.equal(readFileSync(join(root, "dist/keep.txt"), "utf8"), "original");
    assert.deepEqual(readdirSync(out), ["_assets"]);

    // The existing ThreeRT manifest and the options travel through the same
    // native linker. A browser build manifest never replaces the asset map.
    save(
      "threert.json",
      JSON.stringify({
        name: "Fixture",
        id: "com.example.fixture",
        version: "1.0.0",
        build: 1,
        entry: "src/main.ts",
        assets: "public",
        rendererRequirements: { requiredFeatures: ["meshlet"] },
        input: { gamepad: { needs: ["input.buttons"] } },
      })
    );
    const args = desktopArgs(
      parseArgs([
        "build",
        "--renderer",
        "hybrid",
        "--project",
        root,
        "--out",
        out,
        "--bundler",
        "vite",
        "--target-fps",
        "48",
        "--js-only",
      ])
    );
    const result = spawnSync(process.execPath, [cli, ...args], { encoding: "utf8", windowsHide: true });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    const rebuilt = readFileSync(join(out, "sample.js"), "utf8");
    assert.equal(rebuilt.split("\n", 1)[0], manifestLine);
    assert.ok(rebuilt.includes("targetFps:48"));
    assert.match(rebuilt, /Meshlet draw/);
    assert.deepEqual(JSON.parse(readFileSync(join(out, "app.json"), "utf8")).renderer, { requiredFeatures: ["meshlet"] });
    assert.ok(existsSync(join(out, "runtime.js")));
    assert.ok(existsSync(join(out, "hud.js")));
    const alt = save("ui/start.html", "<main>alternate</main>");
    const alternate = pageOf(await bundleHybridEntry(entry, { html: alt, out }));
    assert.equal(alternate.documentURL, "http://localhost/ui/start.html");
    assert.match(alternate.html, /<main>alternate<\/main>/);
    assert.equal(alternate.css, css);
    assert.ok(!readdirSync(out).some(name => name.startsWith(".threert-vite-")));

    // The page as the entry: Vite joins its modules and styles, and its classic scripts stay in it.
    save("src/more.ts", 'console.log("marker-more")');
    save("linked.css", "main { color: blue }");
    const start = save("ui/game.html", '<link rel="stylesheet" href="../linked.css"><main></main><script>window.early = 1</script>' +
      '<script type="module" src="/src/main.ts"></script><script type="module">import "/src/more.ts"</script>');
    const built = await bundleHybridEntry(start, { out });
    new Script(built);
    const own = pageOf(built);
    assert.equal(own.documentURL, "http://localhost/ui/game.html");
    assert.match(own.html, /<script>window\.early = 1<\/script>/);
    assert.equal(own.css, undefined);
    const sheet = /<link rel="stylesheet"[^>]* href="([^"]+)"/.exec(own.html)![1];
    const styles = readFileSync(join(out, "_assets", own.files[sheet][0]), "utf8");
    assert.match(styles, /color:\s*blue/);
    assert.match(styles, /color:\s*red/);
    assert.ok(built.includes("marker-more") && built.includes("__native.sys.loadPage(__native.sys._run)"));
    const still = save("still.html", "<main></main>");
    await assert.rejects(bundleHybridEntry(still, { out }), /Vite build failed/);

    // Build from the parent of a nested Vite project. Both projects declare
    // Vite. The inner project owns its config, publicDir and source modules.
    save("game/package.json", manifest);
    save("game/vite.config.mjs", 'export default { define: { GAME: JSON.stringify("child-marker") } };');
    save("game/public/models/tile.txt", "tile");
    const inner = save("game/src/main.ts", sample + " console.log(GAME);");
    const nested = spawnSync(
      process.execPath,
      [
        desktop,
        "build",
        "--renderer",
        "hybrid",
        "--js-only",
        "--entry",
        "game/src/main.ts",
        "--assets",
        "game/public/models",
        "--out",
        "game/out",
      ],
      { cwd: root, encoding: "utf8", windowsHide: true }
    );
    assert.equal(nested.status, 0, nested.stdout + nested.stderr);
    const script = readFileSync(join(root, "game/out/sample.js"), "utf8");
    assert.ok(script.includes("child-marker"));
    const nestedFiles = pageOf(script).files;
    assert.deepEqual(Object.keys(nestedFiles).sort(), ["/models/tile.txt", "/public/models/tile.txt"]);
    assert.deepEqual(nestedFiles["/models/tile.txt"], nestedFiles["/public/models/tile.txt"]);

    const imported = save("game/src/sample.js", "export default 42;");
    save("game/src/main.ts", sample + ' import value from "./sample.js"; console.log(value);');
    const collision = spawnSync(
      process.execPath,
      [cli, "--renderer", "hybrid", "--js-only", "--entry", inner, "--out", dirname(inner)],
      { encoding: "utf8", windowsHide: true }
    );
    assert.notEqual(collision.status, 0);
    assert.match(collision.stderr, /Refusing to overwrite imported source/);
    assert.equal(readFileSync(imported, "utf8"), "export default 42;");
    assert.ok(!existsSync(join(dirname(inner), "runtime.js")));
  }
);
