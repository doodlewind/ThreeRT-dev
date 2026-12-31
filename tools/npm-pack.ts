// The npm packages: @threert/scene, @threert/gameplay, @threert/voxel, @threert/three and @threert/sculpt as they are
// published, in out/npm/<name>/.
//   node tools/npm-pack.ts                      build and check all five
//   node tools/npm-pack.ts --publish [--tag t]  then publish the ones whose version npm does not have yet (the npm
//                                               workflow does; from a terminal npm asks for the account's second factor)
//   node tools/npm-pack.ts --version x.y.z      another version than the root package.json's (a trial; not written back)
//
// In this repository the packages are their sources: `exports` names src/index.ts, and the tools, the tests and the
// clients' SDK bundle from there, with no build step. npm gets JavaScript and declarations instead. For each package:
//   out/npm/<name>/dist/     tsc's output of src/ (one .js and one .d.ts a source file; .ts specifiers become .js)
//   out/npm/<name>/package.json   the package's own, without `private`, with the version (the root package.json's:
//                            they are released together), its `exports` on dist/, and @threert/scene as a peer of
//                            gameplay and voxel: the scene classes are one copy in a program (instanceof, the engine)
//   README.md, LICENSE       the package's README and the repository's licence
// @threert/scene reads the render presets from presets/*.json, outside the package; here they become modules of the
// package (src/presets/<name>.ts), so the published code and its declarations are whole.
//
// The check: the three tarballs installed into an empty project, a scene and a game built from them in Node, and a
// file that uses them typechecked without skipLibCheck (what a user's tsc reads of the declarations), with a bundler's
// module resolution and with Node's.
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dirname, "..");
const out = join(root, "out/npm");
const args = process.argv.slice(2);
const opt = (k: string) => (args.includes(k) ? args[args.indexOf(k) + 1] : undefined);
const version: string = opt("--version") ?? JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version;
if (!/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(version ?? "")) throw new Error(`version ${version}: the root package.json's "version" (or --version) is x.y.z`);
const SDK_NAMES = ["scene", "gameplay", "voxel"]; // scene first: the others are built against its declarations
const NAMES = [...SDK_NAMES, "three", "sculpt"];
const REPO = "https://github.com/meshy-dev/ThreeRT";
const run = (cmd: string, argv: string[], cwd: string, stdio: "inherit" | "pipe" = "inherit") => {
  // On Windows npm is a .cmd shim, which execFileSync cannot invoke directly.
  if (cmd === "npm" && process.platform === "win32") {
    argv = [process.env.npm_execpath ?? join(process.execPath, "../node_modules/npm/bin/npm-cli.js"), ...argv];
    cmd = process.execPath;
  }
  return execFileSync(cmd, argv, { cwd, stdio: stdio === "pipe" ? ["ignore", "pipe", "pipe"] : "inherit", encoding: "utf8" });
};
/** A step whose own output says what went wrong: no stack on top of it. */
const step = (what: string, cmd: string, argv: string[], cwd: string) => {
  try { run(cmd, argv, cwd); } catch { console.error(`npm-pack: ${what} failed`); process.exit(1); }
};
const tsc = join(root, "node_modules/typescript/bin/tsc");

function build(name: string): string {
  const src = join(root, "packages", name);
  const dir = join(out, name);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const stage = join(dir, "src");
  cpSync(join(src, "src"), stage, { recursive: true });

  if (name === "scene") {
    // The presets: JSON outside the package, as modules inside it.
    const file = join(stage, "presets.ts");
    let text = readFileSync(file, "utf8");
    const imports = [...text.matchAll(/from "\.\.\/\.\.\/\.\.\/presets\/([a-z-]+)\.json" with \{ type: "json" \};/g)];
    const presets = readdirSync(join(root, "presets")).filter((f) => f.endsWith(".json")).map((f) => f.slice(0, -5));
    if (imports.length === 0 || imports.length !== presets.length) throw new Error(`packages/scene/src/presets.ts imports ${imports.length} presets, presets/ has ${presets.length}: tools/npm-pack.ts follows the imports' form`);
    mkdirSync(join(stage, "presets"));
    for (const m of imports) {
      writeFileSync(join(stage, "presets", `${m[1]}.ts`), `// presets/${m[1]}.json\nexport default ${readFileSync(join(root, "presets", `${m[1]}.json`), "utf8").trim()};\n`);
      text = text.replace(m[0], `from "./presets/${m[1]}.ts";`);
    }
    writeFileSync(file, text);
  }

  writeFileSync(join(dir, "tsconfig.json"), JSON.stringify({
    compilerOptions: {
      target: "es2023", module: "esnext", moduleResolution: "bundler",
      lib: SDK_NAMES.includes(name) ? ["es2023"] : ["es2023", "dom"],
      types: ["node"], // console, TextEncoder, structuredClone: every host has them
      strict: true, skipLibCheck: true, verbatimModuleSyntax: true, erasableSyntaxOnly: true, isolatedModules: true,
      allowImportingTsExtensions: true, rewriteRelativeImportExtensions: true,
      declaration: true, rootDir: "src", outDir: "dist",
      // The other SDK packages: against the scene package as published (built before them).
      paths: name === "scene" || !SDK_NAMES.includes(name) ? undefined : { "@threert/scene": ["../scene/dist/index.d.ts"] },
    },
    include: ["src"],
  }, null, 2));
  step(`${name}: tsc`, process.execPath, [tsc, "-p", dir], root);
  // tsc turns the sources' ".ts" specifiers into ".js" in the JavaScript and leaves them in the declarations.
  for (const f of readdirSync(join(dir, "dist"), { recursive: true }) as string[]) {
    if (!f.endsWith(".d.ts")) continue;
    const file = join(dir, "dist", f);
    writeFileSync(file, readFileSync(file, "utf8").replace(/(\bfrom\s+|\bimport\(\s*|^import\s+)"(\.{1,2}\/[^"]+)\.ts"/gm, '$1"$2.js"'));
  }
  rmSync(stage, { recursive: true });
  rmSync(join(dir, "tsconfig.json"));

  const own = JSON.parse(readFileSync(join(src, "package.json"), "utf8"));
  const peers = Object.keys(own.dependencies ?? {});
  for (const p of peers) if (!NAMES.includes(p.replace("@threert/", ""))) throw new Error(`${own.name} depends on ${p}: only the packages released with it are handled here`);
  const peerDeps: Record<string, string> = {
    ...(own.peerDependencies ?? {}),
    ...Object.fromEntries(peers.map((p) => [p, `^${version}`])),
  };
  const pkg = {
    name: own.name,
    version,
    description: own.description,
    keywords: own.keywords,
    license: own.license,
    homepage: "https://threert.dev",
    repository: { type: "git", url: `git+${REPO}.git`, directory: `packages/${name}` },
    bugs: `${REPO}/issues`,
    type: "module",
    exports: Object.fromEntries(Object.entries(own.exports as Record<string, string>).map(([entry, file]) => {
      const to = /^\.\/src\/(.+)\.ts$/.exec(file)?.[1];
      if (!to || !existsSync(join(dir, "dist", `${to}.js`))) throw new Error(`packages/${name}/package.json exports ${entry} as ${file}: no such file in dist/`);
      return [entry, { types: `./dist/${to}.d.ts`, default: `./dist/${to}.js` }];
    })),
    main: "./dist/index.js",
    types: "./dist/index.d.ts",
    files: ["dist"],
    peerDependencies: Object.keys(peerDeps).length ? peerDeps : undefined,
    publishConfig: { access: "public" },
  };
  for (const k of ["description", "keywords", "license"] as const) if (!pkg[k]) throw new Error(`packages/${name}/package.json has no ${k}`);
  writeFileSync(join(dir, "package.json"), JSON.stringify(pkg, null, 2) + "\n");
  for (const [from, to] of [[join(src, "README.md"), "README.md"], [join(root, "LICENSE"), "LICENSE"]]) {
    if (!existsSync(from)) throw new Error(`${from} is missing`);
    cpSync(from, join(dir, to));
  }
  const files = readdirSync(join(dir, "dist"), { recursive: true }).length;
  console.log(`${own.name}@${version}: ${files} files in dist/`);
  return dir;
}

/** The tarballs in an empty project: imported in Node, and typechecked the way a user's project would. */
function check(dirs: string[]): void {
  const project = join(out, "check");
  rmSync(project, { recursive: true, force: true });
  mkdirSync(project, { recursive: true });
  const tarballs = dirs.map((d) => join(project, run("npm", ["pack", d, "--pack-destination", project, "--silent"], project, "pipe").trim().split("\n").pop()!));
  writeFileSync(join(project, "package.json"), JSON.stringify({ name: "check", private: true, type: "module" }));
  run("npm", ["install", "--silent", "--no-audit", "--no-fund", "--ignore-scripts", ...tarballs], project);
  writeFileSync(join(project, "use.ts"), `import { Scene, PerspectiveCamera, Mesh, BoxGeometry, MeshStandardMaterial, DirectionalLight, SkyAtmosphere, resolvePreset } from "@threert/scene";
import { defineGame, describeGame, host, hud, type GameDefinition, type Hud, type Input } from "@threert/gameplay";
import { VoxelGrid } from "@threert/voxel";

const game = defineGame({
  state: { lit: false },
  setup() {
    const scene = new Scene();
    const sun = new DirectionalLight(0xffffff, 80000).setSunAngles(32, 35);
    scene.add(sun);
    scene.environment = new SkyAtmosphere({ sun });
    const box = new Mesh(new BoxGeometry(1, 1, 1), new MeshStandardMaterial({ color: 0xc81e1e, roughness: 0.4 }));
    box.id = "box";
    scene.add(box);
    const camera = new PerspectiveCamera(36, 16 / 9, 0.1, 500);
    camera.position.set(0, 2, 6);
    scene.add(camera);
    return { scene, camera };
  },
  handlers: { click(tx) { tx.state.lit = !tx.state.lit; } },
  pointer: "look",
  frame(f) {
    const input: Input = f.input;
    const view: Hud = { crosshair: { style: "dot" }, items: [{ type: "text", anchor: "top-left", text: input.down("W") ? "walking" : "still" }] };
    hud.set(view);
  },
});
// The host channel: nobody listens in Node, so a post is dropped; a listener is typed by its message.
const off = host.on("net.messages", (m) => void m.list.length);
off();
const about = describeGame(game as GameDefinition<unknown>);
const built = game.setup({} as Parameters<typeof game.setup>[0]);
if (!about.handlers.includes("click") || about.pointer !== "look" || host.post({ t: "net.close", id: "none" }) !== false || !(built.scene instanceof Scene) || typeof resolvePreset("preview") !== "object" || new VoxelGrid(0.1).size !== 0.1) throw new Error("the packages did not load as expected");
`);
  // What a user's compiler makes of the declarations: strict, nothing skipped, no Node or DOM types given; resolved
  // as a bundler does, and as Node does.
  for (const [module, moduleResolution] of [["esnext", "bundler"], ["nodenext", "nodenext"]]) {
    writeFileSync(join(project, "tsconfig.json"), JSON.stringify({ compilerOptions: { target: "es2023", module, moduleResolution, lib: ["es2023"], types: [], strict: true, noEmit: true, skipLibCheck: false, erasableSyntaxOnly: true }, include: ["use.ts"] }));
    step(`the check's typecheck (${moduleResolution})`, process.execPath, [tsc, "-p", project], project);
  }
  step("the check's run", process.execPath, ["use.ts"], project);
  console.log("check: the tarballs install, typecheck (strict, no skipLibCheck, no Node or DOM types) and build a scene and a game (with input, a HUD and the host channel) in Node");
}

/** The peers `three` and `@types/three` from this repository's node_modules, so that a check needs no network for them and typechecks strictly. */
function linkThree(project: string): void {
  const dirLink = process.platform === "win32" ? "junction" : "dir";
  mkdirSync(join(project, "node_modules/@types"), { recursive: true });
  symlinkSync(join(root, "node_modules/three"), join(project, "node_modules/three"), dirLink);
  symlinkSync(join(root, "node_modules/@types/three"), join(project, "node_modules/@types/three"), dirLink);
}

function checkThree(threeDir: string): void {
  const project = join(out, "check-three");
  rmSync(project, { recursive: true, force: true });
  mkdirSync(project, { recursive: true });
  const tarball = join(project, run("npm", ["pack", threeDir, "--pack-destination", project, "--silent"], project, "pipe").trim().split("\n").pop()!);
  writeFileSync(join(project, "package.json"), JSON.stringify({ name: "check-three", private: true, type: "module" }));
  run("npm", ["install", "--silent", "--no-audit", "--no-fund", "--ignore-scripts", "--legacy-peer-deps", tarball], project);
  linkThree(project);
  writeFileSync(join(project, "use-three.ts"), `import * as THREE from "three";
import { PathTracedRenderer, type PathTracedRendererParameters, ThreeRTSkyAtmosphere, PMREMGenerator } from "@threert/three/path";
import { PathTracedRenderer as RootRenderer } from "@threert/three";
import { MeshStandardNodeMaterial } from "three/webgpu";
import { float, fwidth, positionWorld, sin, uv } from "three/tsl";
import { PathTracedRenderer as TSLPathTracedRenderer, compileNodeMaterial } from "@threert/three/tsl";
import { rayTraced } from "@threert/three/nodes";
import { createHybridPass, enableHybridRayTracing, enableRayTracing, rayTracingOptions } from "@threert/three/hybrid";
import { VirtualBatch, VirtualStore } from "@threert/three/virtual";
import { buildVirtualMesh, ready } from "@threert/three/virtual/build";
import { sliceMesh } from "@threert/three/virtual/slice-build";
import { unpackSlice } from "@threert/three/virtual/slice";
import { preparePreview } from "@threert/three/preview";
import { installGroup, library, type ContentStore, type ContentStatus } from "@threert/three/content";

const readStatus = async (store: ContentStore): Promise<ContentStatus> => (await library(store)).status;
if (![sliceMesh, unpackSlice, preparePreview, installGroup, library].every(fn => typeof fn === "function"))
  throw new Error("Missing preview or content entry point");

if (typeof VirtualStore !== "function" || typeof VirtualBatch !== "function") throw new Error("Missing @threert/three/virtual entry point");
if (RootRenderer !== PathTracedRenderer) throw new Error("@threert/three and its ./path entry export different renderers");
if (typeof createHybridPass !== "function" || typeof enableHybridRayTracing !== "function" || enableRayTracing !== enableHybridRayTracing || rayTracingOptions({ quality: "ultra" }).rayScale !== 1) throw new Error("Missing @threert/three/hybrid entry point");

const calls: string[] = [];
const engine = {
  geometry() { calls.push("geometry"); },
  material() { calls.push("material"); },
  texture() { calls.push("texture"); },
  shader() { calls.push("shader"); },
  volumeFunction() { calls.push("volumeFunction"); },
  particleFunction() { calls.push("particleFunction"); },
  particleData() { calls.push("particleData"); },
  object() { calls.push("object"); },
  remove() { calls.push("remove"); },
  transform() { calls.push("transform"); },
  matrix() { calls.push("matrix"); },
  visible() { calls.push("visible"); },
  power() { calls.push("power"); },
  customData() { calls.push("customData"); },
  instances() { calls.push("instances"); },
  camera() { calls.push("camera"); },
  light() { calls.push("light"); },
  environment() { calls.push("environment"); },
  settings() { calls.push("settings"); },
};

const parameters: PathTracedRendererParameters = { engine };
const renderer = new PathTracedRenderer(parameters);
if (!renderer.isPathTracedRenderer) throw new Error("Missing path tracer marker");
renderer.setSize(640, 360);
const pmrem = new PMREMGenerator(renderer);
pmrem.dispose();

const scene = new THREE.Scene();
const sun = new THREE.DirectionalLight(0xffffff, 50000);
sun.position.set(3, 6, 4);
scene.add(sun);
scene.add(new ThreeRTSkyAtmosphere({ sun }));
scene.add(new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial({ color: 0x4488ff })));

const camera = new THREE.PerspectiveCamera(45, 16 / 9, 0.1, 100);
camera.position.set(0, 1, 4);
renderer.render(scene, camera);
if (!calls.includes("geometry") || !calls.includes("material") || !calls.includes("environment") || !calls.includes("settings")) {
  throw new Error("@threert/three tarball did not drive engine as expected");
}
if (calls.includes("shader")) throw new Error("@threert/three sent a material function for a scene without one");

// A node material (TSL), compiled by the package's ./tsl entry.
const banded = new MeshStandardNodeMaterial();
banded.roughnessNode = sin(positionWorld.y.mul(8)).mul(0.4).add(0.5);
scene.add(new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), banded));
const nodes = new TSLPathTracedRenderer(parameters);
nodes.render(scene, camera);
if (!calls.includes("shader")) throw new Error("@threert/three/tsl did not compile a node material into a material function");

// A node of the path tracer's own (./nodes): the rasterizer's reads screen-space derivatives, and is not built here.
const edged = new MeshStandardNodeMaterial();
edged.roughnessNode = rayTraced(fwidth(uv().x), float(0.5));
const made = compileNodeMaterial(edged);
if (made.dropped.length !== 0 || !made.code.includes("o.roughness = 0.5;")) throw new Error("@threert/three/nodes: rayTraced did not give the compiler the path tracer's node");

// A mesh cut into clusters (./virtual/build), as a build script does it.
await ready;
const ball = new THREE.SphereGeometry(1, 48, 24), vertices = ball.getAttribute("position").count;
const built = buildVirtualMesh({ position: ball.getAttribute("position").array as Float32Array, normal: ball.getAttribute("normal").array as Float32Array, index: new Uint32Array(ball.index!.array) });
if (vertices === 0 || built.bytes.length === 0 || built.record.steps.length < 2) throw new Error("@threert/three/virtual/build did not cut a mesh into clusters with coarser ones over them");
`);
  for (const [module, moduleResolution] of [["esnext", "bundler"], ["nodenext", "nodenext"]]) {
    writeFileSync(join(project, "tsconfig.json"), JSON.stringify({
      compilerOptions: {
        target: "es2023", module, moduleResolution, lib: ["es2023", "dom"], types: [],
        strict: true, noEmit: true, skipLibCheck: true, erasableSyntaxOnly: true,
      },
      include: ["use-three.ts"],
    }));
    step(`@threert/three check's typecheck (${moduleResolution})`, process.execPath, [tsc, "-p", project], project);
  }
  step("@threert/three check's run", process.execPath, ["use-three.ts"], project);
  // ./nodes is what an application's materials import in a browser preview too: it loads three.js, nothing of the package.
  const nodes = readFileSync(join(project, "node_modules/@threert/three/dist/nodes.js"), "utf8");
  const loads = [...nodes.matchAll(/^(?:import|export)\b[^;]*?\bfrom\s+"([^"]+)"/gm)].map((m) => m[1]!);
  if (loads.length === 0) throw new Error("@threert/three/nodes: no import found in dist/nodes.js (this check reads them by their form)");
  const others = loads.filter((from) => !from.startsWith("three/"));
  if (others.length > 0) throw new Error(`@threert/three/nodes loads ${others.join(", ")}: it is to load three.js alone`);
  console.log("check-three: @threert/three tarball installs, typechecks (bundler + nodenext), renders a THREE.Scene, compiles a node material and cuts a mesh into clusters in Node, and its ./nodes entry loads three.js alone");
}

function checkSculpt(dir: string): void {
  const project = join(out, "check-sculpt");
  rmSync(project, { recursive: true, force: true });
  mkdirSync(project, { recursive: true });
  const tarball = join(project, run("npm", ["pack", dir, "--pack-destination", project, "--silent"], project, "pipe").trim().split("\n").pop()!);
  writeFileSync(join(project, "package.json"), JSON.stringify({ name: "check-sculpt", private: true, type: "module" }));
  run("npm", ["install", "--silent", "--no-audit", "--no-fund", "--ignore-scripts", "--legacy-peer-deps", tarball], project);
  linkThree(project);
  writeFileSync(join(project, "use-sculpt.ts"), `import { blend, box, cylinder, mesh, ready } from "@threert/sculpt";

await ready;
const post = blend(0.03, box(0.34, 0.12, 0.34, 0.02).at(0, 0.06, 0), cylinder(0.11, 0.8, { r: 0.03 }).at(0, 0.5, 0)).paint(1);
const m = mesh(post, { cell: 0.02 });
if (m.index.length < 300 || m.position.length !== m.normal.length) throw new Error("@threert/sculpt did not mesh a solid");
`);
  for (const [module, moduleResolution] of [["esnext", "bundler"], ["nodenext", "nodenext"]]) {
    writeFileSync(join(project, "tsconfig.json"), JSON.stringify({ compilerOptions: { target: "es2023", module, moduleResolution, lib: ["es2023", "dom"], types: [], strict: true, noEmit: true, skipLibCheck: true, erasableSyntaxOnly: true }, include: ["use-sculpt.ts"] }));
    step(`@threert/sculpt check's typecheck (${moduleResolution})`, process.execPath, [tsc, "-p", project], project);
  }
  step("@threert/sculpt check's run", process.execPath, ["use-sculpt.ts"], project);
  console.log("check-sculpt: @threert/sculpt tarball installs, typechecks (bundler + nodenext) and meshes a solid in Node");
}

const dirs = NAMES.map(build);
check(dirs.slice(0, SDK_NAMES.length));
checkThree(dirs[SDK_NAMES.length]);
checkSculpt(dirs[SDK_NAMES.length + 1]);

if (args.includes("--publish")) {
  const tag = opt("--tag") ?? "latest";
  for (const dir of dirs) {
    const { name } = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
    let published = "";
    try { published = run("npm", ["view", `${name}@${version}`, "version"], dir, "pipe").trim(); } catch { /* E404: not there yet */ }
    if (published === version) { console.log(`${name}@${version}: already on npm`); continue; }
    step(`${name}: npm publish`, "npm", ["publish", "--access", "public", "--tag", tag], dir);
    console.log(`${name}@${version}: published (${tag})`);
  }
} else console.log(`out/npm/{${NAMES.join(",")}}: built and checked; --publish sends them`);
