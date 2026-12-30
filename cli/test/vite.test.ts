// Packages that a project's own Vite builds, with a real Vite: THREERT_TEST_VITE names an installed Vite project. ThreeRT
// itself does not depend on Vite.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createContext, runInContext, runInNewContext } from "node:vm";
import { buildSync } from "esbuild";
import * as android from "../src/android.ts";
import * as ios from "../src/ios.ts";
import { resolveDevPath } from "../src/dev.ts";
import { loadManifest } from "../src/manifest.ts";
import { packageProject, watchPackage, type Built } from "../src/package.ts";

const installed = process.env.THREERT_TEST_VITE;
const real = { skip: !installed && "Set THREERT_TEST_VITE to an installed Vite project", timeout: 60000 };

const page = `<!doctype html>
<html><head>
<script>window.said = ["early " + document.readyState + " " + !!document.getElementById("hud")]; var shared = 1;</script>
<script src="/vendor/legacy.js"></script>
<script src="./vendor/late.js" defer></script>
<script src="https://example.com/count.js" async></script>
<script src="/gone.js"></script>
<script type="application/json" id="data">{}</script>
</head><body><p id="hud">HUD</p><script type="module" src="/src/main.ts"></script></body></html>
`;
const main = `import * as THREE from "three";
import { float } from "three/tsl";
import { WebGPURenderer } from "three/webgpu";
import word from "@words/one";
import text from "./note.txt?raw";
import picture from "./mark.svg";
import "./look.css";
const levels = import.meta.glob("./levels/*.json", { eager: true, import: "default" });
if (import.meta.hot) said.push("hot");
const later = await import("./later.ts");
said.push(word, text, picture, Object.keys(levels).join(), later.default, import.meta.env.MODE, import.meta.env.VITE_MARK, new URL("/models/a.bin", import.meta.url).href,
  [THREE.WebGPURenderer, WebGPURenderer, float].join(), \`\${shared} \${legacy} \${document.readyState}\`);
`;
const files: Record<string, string> = {
  "package.json": JSON.stringify({ type: "module", devDependencies: { vite: "*" } }),
  "vite.config.ts": `import { fileURLToPath } from "node:url";
export default {
  resolve: { alias: [{ find: /^three$/, replacement: "three/webgpu" }, { find: "@words", replacement: fileURLToPath(new URL("./src/words", import.meta.url)) }] },
  build: { assetsInlineLimit: 0, rollupOptions: { input: { other: "other.html" }, output: { manualChunks: (id: string) => id.includes("later") ? "later" : undefined } } },
};`,
  ".env.production": "VITE_MARK=marked\n",
  "index.html": page,
  "public/vendor/legacy.js": 'said.push("legacy " + shared); var legacy = 2;',
  "public/vendor/late.js": 'said.push("late " + document.readyState);',
  "public/models/a.bin": "abc", "public/models/large.bin": "abcd", "public/icon.png": "the game's own", "public/.hidden": "",
  "src/main.ts": main, "src/words/one.ts": 'export default "one";', "src/later.ts": 'export default "later";', "src/note.txt": "note", "src/look.css": "p { color: red }",
  "src/mark.svg": '<svg xmlns="http://www.w3.org/2000/svg"/>', "src/levels/a.json": "1", "src/levels/b.json": "2", "icon.png": "the app's",
};

function project(t: TestContext, more: Record<string, string> = {}, manifest: Record<string, unknown> = {}) {
  const root = mkdtempSync(join(tmpdir(), "threert vite "));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 3 }));
  mkdirSync(join(root, "node_modules"));
  symlinkSync(dirname(createRequire(resolve(installed!, "package.json")).resolve("vite/package.json")), join(root, "node_modules/vite"), process.platform === "win32" ? "junction" : "dir");
  const save = (name: string, text: string) => { mkdirSync(dirname(join(root, name)), { recursive: true }); writeFileSync(join(root, name), text); };
  for (const [name, text] of Object.entries({ ...files, ...more })) save(name, text);
  save("threert.json", JSON.stringify({ name: "Fixture", id: "com.example.fixture", version: "1.0.0", build: 1, entry: "index.html", input: { gamepad: { needs: ["input.buttons"] } }, ...manifest }));
  return { root, save, m: loadManifest(root) };
}

/** What a client does with a package: its page as a document, then game.js as a function (android/runtime/player.ts). */
async function play(out: string, evaluates = true) {
  const bundled = (path: string) => buildSync({ entryPoints: [join(import.meta.dirname, "../..", path)], platform: "browser", format: "iife", globalName: "api", bundle: true, write: false }).outputFiles[0].text;
  const { Event, UIEvent, EventTarget } = runInNewContext(bundled("runtime/js/core/events.ts") + "\napi;", { __native: { sys: { now: () => performance.now() } } });
  const events = new EventTarget(), errors: string[] = [];
  const guest: any = createContext({ Event, UIEvent, EventTarget, URL, Blob, performance, atob, btoa, setTimeout, clearTimeout, navigator: { userAgent: "" }, location: new URL("https://app.example/index.html"), innerWidth: 960, innerHeight: 540,
    addEventListener: events.addEventListener.bind(events), dispatchEvent: events.dispatchEvent.bind(events), _fire: events._fire.bind(events), reportError: (e: unknown) => errors.push(String(e)),
    fetch: async (url: string) => { const file = join(out, new URL(url).pathname); return new Response(existsSync(file) ? readFileSync(file) : "said.push('unchecked')"); },
    console: { ...console, error: (text: string) => errors.push(text) }, __androidPost: () => {}, __native: { c2d: { _writeFile: true, create: () => 1, release() {} } }, THREE: { WebGPURenderer: "renderer" }, TSL: { float: "float" } });
  guest.window = guest;
  runInContext(bundled("runtime/js/canvas2d.ts"), guest);
  guest.api.installCanvas2D();
  guest.__androidSurfaces = guest.__c2dSurfaces;
  runInContext(bundled("android/runtime/dom.ts"), guest);
  guest.api.installDocument(readFileSync(join(out, "index.html"), "utf8"));
  const Module = runInContext("Object.getPrototypeOf(async () => {}).constructor", guest);
  const game = new Module("__trtMeta", "__trtDeps", "__trtNS", "__trtLoad", '"use strict";\n' + readFileSync(join(out, "game.js"), "utf8"));
  if (!evaluates) guest.eval = undefined;
  await game({ url: "https://app.example/game.js" }, [], {}, () => {});
  return { said: Array.from<string>(guest.said), errors };
}

test("a package has what the project's own Vite builds of its page", real, async t => {
  const { root, m } = project(t, {}, { needs: { "public/models/large.bin": { watts: 20 } } });
  assert.deepEqual([android.paged(root, m), ios.paged(root, m)], [true, true]);
  const exclude = ["public/models/large.bin"], { out } = await packageProject(root, m, { exclude });
  const plan = JSON.parse(readFileSync(join(out, "files.json"), "utf8")), names = Object.keys(plan.files).sort();
  const picture = names.find(name => /^assets\/mark.*\.svg$/.test(name))!, sheet = names.find(name => /^assets\/.*\.css$/.test(name))!;
  assert.deepEqual(names, [picture, sheet, "game.js", "icon.png", "index.html", "models/a.bin", "vendor/late.js", "vendor/legacy.js"].sort());
  assert.match(readFileSync(join(out, sheet), "utf8"), /color:\s*red/);
  assert.ok(readFileSync(join(out, "index.html"), "utf8").includes(`href="/${sheet}"`));
  const { said, errors } = await play(out), after = "1 2 interactive";
  assert.deepEqual(said, ["early loading true", "legacy 1", "late interactive", "one", "note", "/" + picture, "./levels/a.json,./levels/b.json", "later", "production", "marked",
    "https://app.example/models/a.bin", "renderer,renderer,float", after]);
  assert.deepEqual(errors, ["https://example.com/count.js", "/gone.js"].map(src => `The page's script ${src} is not in the package`));
  assert.ok(!existsSync(join(root, "dist")), "the project's own output is left alone");

  // For a player that can evaluate nothing: the page's scripts are code of the package, and do the same.
  const built = await packageProject(root, m, { exclude, compiled: true, out: join(root, "compiled") });
  assert.doesNotMatch(readFileSync(join(built.out, "game.js"), "utf8"), /\beval\b|new Function/);
  assert.deepEqual(await play(built.out, false), { said, errors });
});

test("a script of a Vite project has the project's page, or the one it names", real, async t => {
  const { root, m } = project(t, { "index.html": "<!doctype html><html><head></head><body><p id=hud>a</p></body></html>", "src/main.ts": 'import "./look.css";\nglobalThis.said = [import.meta.env.MODE];' },
    { entry: "src/main.ts", assets: "public/models" });
  assert.ok(android.paged(root, m));
  const { out } = await packageProject(root, m), html = readFileSync(join(out, "index.html"), "utf8");
  assert.match(html, /<link rel="stylesheet" href="assets\/[^"]+\.css">\n<\/head><body><p id=hud>a/);
  assert.deepEqual((await play(out)).said, ["production"]);
  assert.ok(existsSync(join(out, "models/a.bin")) && !existsSync(join(out, "public")), "it has the public folder once");
});

test("names that a package needs and pages it has no place for are told", real, async t => {
  const { root, save, m } = project(t, { "index.html": '<script type="module">globalThis.said = [];</script>', "public/game.js": "" });
  await assert.rejects(packageProject(root, m), /The game has game\.js at its site root/);
  rmSync(join(root, "public/game.js"));
  save("ui/play.html", '<script type="module">globalThis.said = [];</script>');
  await assert.rejects(packageProject(root, { ...m, entry: "ui/play.html" }), /ui\/play\.html is not in the root folder of its Vite project/);
  save("play.html", '<script type="module">globalThis.said = ["play"];</script>');
  const { out } = await packageProject(root, { ...m, entry: "play.html" });
  assert.deepEqual((await play(out)).said, ["play"]);
});

test("the dev server follows what the project's Vite sees", real, async t => {
  const { root, save, m } = project(t, { "index.html": '<link rel="stylesheet" href="/look.css"><p>one</p><script type="module" src="/src/main.ts"></script>', "look.css": "p { color: red }",
    "vite.config.ts": 'export default { build: { rollupOptions: { external: ["elsewhere"] } } };',
    "src/main.ts": 'import word from "./word.ts";\nglobalThis.said = [word];', "src/word.ts": 'export default "one";' });
  // Where it builds, apart from other tests.
  const temp = join(root, "temp"), kept = { ...process.env };
  mkdirSync(temp);
  Object.assign(process.env, { TMPDIR: temp, TEMP: temp, TMP: temp });
  t.after(() => { process.env = kept; });
  const told: [string | undefined, Built | undefined][] = [];
  let heard = () => {}, out = "";
  // One change may be built more than once, as its file is seen to change more than once.
  const next = async (error?: RegExp, is = () => true) => {
    for (;;) {
      while (!told.length) await new Promise<void>((done, fail) => { heard = done; t.signal.onabort = () => fail(t.signal.reason); });
      const [said, built] = told.shift()!;
      if (built) out = built.out;
      if (error ? said && error.test(said) : is()) { if (!error) assert.equal(said, undefined); return built; }
    }
  };
  const said = (word: string) => () => readFileSync(join(out, "game.js"), "utf8").includes(word);
  const ctx = await watchPackage(root, m, join(root, ".threert/dev"), (...what) => { told.push(what as typeof told[0]); heard(); });
  try {
    const built = await next();
    assert.equal(readdirSync(temp).filter(name => name.startsWith(".threert-vite-")).length, 1);
    const site = { project: root, ...built!, without: [] };
    assert.equal(resolveDevPath(site, "/models/a.bin"), join(root, "public/models/a.bin"), "read where it lies");
    assert.equal(resolveDevPath(site, "/index.html"), join(out, "index.html"));
    assert.deepEqual((await play(out)).said, ["one"]);

    save("src/word.ts", 'export default "two";');
    await next(undefined, said("two"));
    assert.deepEqual((await play(out)).said, ["two"]);
    save("src/word.ts", "export default ;");
    assert.equal(await next(/src\/word\.ts:1:\d+/), undefined);
    // One that Vite builds, and that makes no package: the game that runs has its files.
    const before = readdirSync(out, { recursive: true });
    save("src/word.ts", 'export default "two";');
    save("src/main.ts", 'import word from "./word.ts";\nimport "elsewhere";\nglobalThis.said = [word];');
    assert.equal(await next(/Could not resolve "elsewhere"/), undefined);
    assert.deepEqual(readdirSync(out, { recursive: true }), before);
    assert.deepEqual((await play(out)).said, ["two"]);
    save("src/main.ts", 'import word from "./word.ts";\nglobalThis.said = [word];');
    save("src/word.ts", 'export default "three";');
    await next(undefined, said("three"));
    save("index.html", '<p>two</p><script type="module" src="/src/main.ts"></script>');
    await next(undefined, () => readFileSync(join(out, "index.html"), "utf8").includes("<p>two</p>"));
    assert.ok(!Object.keys(JSON.parse(readFileSync(join(out, "files.json"), "utf8")).files).some(name => name.endsWith(".css")), "the styles are gone with their link");

    told.length = 0;
    await ctx.rebuild();
    await next();
  } finally { await ctx.dispose(); }
  assert.deepEqual(readdirSync(temp).filter(name => name.startsWith(".threert-vite-")), [], "its temporary folder is gone");
});
