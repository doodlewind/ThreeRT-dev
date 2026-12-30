// Compiles a page ahead of time: the scripts its host evaluates and the modules its package loads become one static
// library of machine code, for a host whose `jsc` crate is built with the `tsn` feature (runtime/crates/jsc).
//
//   node tools/tsn/build.ts --out <dir> --target <triple> --script <file> … [--package <dir>]
//   … cargo build … --features tsn      with THREERT_TSN_PAGE=<dir> and the link arguments page.json names
//
//   --script <file>    a script the host evaluates, exactly as it will hand it over (its text is its identity)
//   --package <dir>    a built package (.threert/package): the modules of its files.json, with their edits applied
//   --wasm <file>      a WebAssembly module the page may instantiate
//   --target <triple>  aarch64-apple-darwin (default), aarch64-apple-ios or aarch64-apple-ios-sim
//   --opt <level>      the C compiler's (default -O2)
//   --cflag=<flag>     one more for the C compiler
//   --jobs <n>         C compilers at a time (default: the machine's cores less four)
//
//   THREERT_TSN        a tsn release's folder (bin/tsn, lib, rt); its version must be VERSION below. Without it that release
//                      is fetched once, into ~/.cache/threert-tsn
//
// Nothing is compiled at run time. The host hands over a script's source as it always does; the library is asked for the
// unit with that SHA-256, and a source it does not have is an error.
import { transformSync } from "esbuild";
import { createHash } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import { availableParallelism, homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { moduleBody, PARAMETERS, type Modules } from "../../android/runtime/modules.ts";

const VERSION = "0.7.0", ASSET = "tsn-darwin-aarch64.tar.gz", ASSET_SHA256 = "9878a6992cd652e2bad933c1b3fcc9a0044a11bcf7093ac09489b53666971274";
const here = import.meta.dirname;

/** What a page runs. `source` is the text the host passes to `eval`, or that a module loader would compile. */
export interface Unit { name: string; source: string; parameters?: string[] }
export interface Options {
  out: string; units: Unit[]; target?: string; opt?: string; cflags?: string[]; jobs?: number; tsn?: string;
  /** WebAssembly modules (files) the page may instantiate: they are compiled with it, and found by their bytes. */
  wasm?: string[];
  log?: (line: string) => void;
}
/** `notices`: a folder with the licences of what of tsn is in the library. They go with every program that links it. */
export interface Page { target: string; library: string; notices: string; linkArgs: string[]; units: { name: string; sha256: string; length: number }[] }

/** The digest a unit is found by. */
export const digest = (source: string) => createHash("sha256").update(source, "utf8").digest("hex");

/** The modules of a built package, as its loader evaluates them. */
export function packageUnits(dir: string): Unit[] {
  const files = JSON.parse(readFileSync(join(dir, "files.json"), "utf8")) as { modules: Modules };
  return Object.entries(files.modules).map(([name, plan]) => {
    const source = readFileSync(join(dir, name), "utf8");
    if (digest(source) !== plan.sha256) throw new Error(`${name} is not the file its package describes`);
    return { name, source: moduleBody(source, plan), parameters: PARAMETERS };
  });
}

// What the language itself defines. tsn compiles these names to its own functions. Any other name a script uses and does
// not declare is looked up on the global object when it runs: the page's runtime defines `fetch`, `performance` and the
// rest, and scripts share names of their own there. (tsn would take a name of Node's for its version of it, and one that
// no script of the program declares for an error.)
const LANGUAGE = new Set(`undefined NaN Infinity eval arguments Object Function Array String Number Boolean Symbol BigInt Math JSON Reflect
 Proxy Promise Map Set WeakMap WeakSet WeakRef FinalizationRegistry Date RegExp Error AggregateError EvalError RangeError ReferenceError
 SyntaxError TypeError URIError ArrayBuffer SharedArrayBuffer Atomics DataView Int8Array Uint8Array Uint8ClampedArray Int16Array
 Uint16Array Int32Array Uint32Array Float16Array Float32Array Float64Array BigInt64Array BigUint64Array Iterator parseInt parseFloat isNaN
 isFinite encodeURI encodeURIComponent decodeURI decodeURIComponent escape unescape
 await break case catch class const continue debugger default delete do else enum export extends false finally for function if implements
 import in instanceof interface let new null package private protected public return static super switch this throw true try typeof var
 void while with yield`.split(/\s+/));
// The modules of tsn's library that define Node's and the web's names. They would be compiled into every page that has a
// property called `fetch`.
const UNUSED = ["process", "crypto", "buffer", "url", "events", "stream/web", "internal/messaging", "internal/navigator", "internal/structured_clone",
  "internal/fetch", "internal/fetch_net", "internal/blob", "internal/blob_stream", "internal/webstreams",
  "internal/event_target", "internal/crypto_jwk", "internal/crypto_keys", "internal/intl", "internal/errors", "internal/validators"];

/** What a game's `new WebAssembly.Module` says of a module that is not in `Options.wasm`. */
const UNKNOWN_WASM = "the app was built without this module. Play the game in the simulator (threert run ios), which keeps each module it uses, and build it again";

// The program's way to page.c. tsn takes natives (`__tsn2_…`) only from modules of its library, so this takes the place of one.
const HOST_MODULE = "node:wasi";
const HOST_SOURCE = `declare function __tsn2_host_unit(key: string, name: string, run: unknown): void;
declare function __tsn2_host_builtins(parse: unknown, stringify: unknown, constructors: unknown[]): void;
declare function __tsn2_host_global(): any;
export const unit = (key: string, name: string, run: unknown) => __tsn2_host_unit(key, name, run);
export const builtins = (parse: unknown, stringify: unknown, constructors: unknown[]) => __tsn2_host_builtins(parse, stringify, constructors);
export const global: any = __tsn2_host_global();
`;
const NATIVES = "extern TsnV __tsn2_host_unit(TsnV, TsnV, TsnV), __tsn2_host_builtins(TsnV, TsnV, TsnV), __tsn2_host_global(void);\n";
const VIEWS = "Int8Array Uint8Array Uint8ClampedArray Int16Array Uint16Array Int32Array Uint32Array Float32Array Float64Array BigInt64Array BigUint64Array";

/** The words of a script that may be names of the global object: esbuild replaces one only where the script has not declared it. */
export const namesOf = (source: string) => [...new Set(source.match(/[A-Za-z_$][\w$]*/g))].filter(name => !LANGUAGE.has(name));

/** A unit as a module of the program: one function, called when the host evaluates the source it was made from. */
function moduleOf(unit: Unit): string {
  const wrap = (async: string) => `export default ${async}function (${(unit.parameters ?? []).join(", ")}) {\n${unit.source}\n}`;
  const define = Object.fromEntries(namesOf(unit.source).filter(n => n !== "__page").map(name => [name, `__page.${name}`]));
  const compile = (code: string) => transformSync(code, { define, format: "esm", target: "esnext", legalComments: "none", logLevel: "silent" }).code;
  let code: string;
  try { code = compile(wrap("")); }
  // A module with a top-level await (android/runtime/modules.ts makes the same second attempt).
  catch (error) { if (!unit.parameters) throw new Error(`${unit.name}: ${error}`); code = compile(wrap("async ")); }
  return `import { global as __page } from "${HOST_MODULE}";\n${code}`;
}

const replaceOnce = (text: string, from: string, to: string, what: string) => {
  if (text.split(from).length !== 2) throw new Error(`tsn's output changed: ${what} not found once`);
  return text.replace(from, () => to);
};

/** The runtime's headers, with what a page in an app needs different. */
function headers(tsn: string, out: string, target: string) {
  rmSync(out, { recursive: true, force: true });
  cpSync(join(tsn, "rt"), out, { recursive: true, filter: f => !f.endsWith("/prof") });
  // An iPhone app may reserve about 7 GB of addresses in all, and tsn asks for 16 GB at the start.
  if (target.includes("ios")) {
    const f = join(out, "tsn2_gc.h");
    writeFileSync(f, replaceOnce(readFileSync(f, "utf8"), "#define TSN2_HEAP_RESERVE (16ull << 30)", "#define TSN2_HEAP_RESERVE (2ull << 30)", "the heap's reservation"));
  }
}

// tsn writes a WebAssembly module as one file, every function in it: 31 MB for a physics engine, and one core at work. Cut
// between its functions, it is as many files as the machine has work for. What stands before the first function (types,
// declarations, data) goes into each, what stands after the last (the module's tables) into the last.
const PART = 1_000_000;
export function wasmParts(code: string, name: string): string[] {
  const head = new RegExp(`^static [^\\n]*\\b${name}_f\\d+\\([^\\n]*\\) \\{`, "gm"), ends: number[] = [];
  let first = -1;
  for (let m; (m = head.exec(code));) {
    if (first < 0) first = m.index;
    else if (m.index !== ends.at(-1)) throw new Error(`tsn's output changed: ${name} has more than functions between its functions`);
    const line = code.indexOf("\n", m.index);
    ends.push(head.lastIndex = code[line - 1] === "}" ? line + 1 : code.indexOf("\n}\n", m.index) + 3);
  }
  if (first < 0) return [code];
  const shared = (text: string) => text.replace(new RegExp(`^static (?=[^\\n]*\\b${name}_f\\d+\\()`, "gm"), '__attribute__((visibility("hidden"))) ');
  const before = shared(code.slice(0, first)), parts: string[] = [];
  let at = first;
  for (const end of ends) if (end - at >= PART || end === ends.at(-1)) { parts.push(before + shared(code.slice(at, end))); at = end; }
  parts[parts.length - 1] += code.slice(at);
  return parts;
}

// A module's body runs once and three.js' is 5 MB of C in one function: the optimizer's time grows faster than its size
// (140 s of the 10 s its neighbours take). Such a function is compiled as written.
const HUGE = 400_000;
function plainHuge(code: string): string {
  let done = "", at = 0;
  for (const m of code.matchAll(/^TSN2_UFN [^\n]*\) \{/gm)) {
    if (code.indexOf("\n}\n", m.index) - m.index < HUGE) continue;
    done += code.slice(at, m.index) + "__attribute__((optnone, noinline)) ";
    at = m.index;
  }
  return done + code.slice(at);
}

/** The text of `static let <name> = """…"""` in a Swift file: a script the client keeps there. */
export function swiftString(source: string, name: string): string {
  const m = source.match(new RegExp(`static let ${name} = """\\n([\\s\\S]*?)\\n( *)"""`));
  if (!m) throw new Error(`no multi-line string ${name}`);
  const text = m[1].split("\n").map(l => l.startsWith(m[2]) ? l.slice(m[2].length) : l).join("\n").replace(/\\\n/g, "");
  if (/\\/.test(text)) throw new Error(`${name} has escapes this does not read`);
  return text;
}

/** Cargo's environment for a build that links the page. (A build script cannot pass linker flags to the crates above it.) */
export function targetFlags(page: Page): Record<string, string> {
  const name = `CARGO_TARGET_${page.target.toUpperCase().replaceAll("-", "_")}_RUSTFLAGS`;
  return { [name]: [process.env[name], ...page.linkArgs.map(a => `-Clink-arg=${a}`)].filter(Boolean).join(" ") };
}

async function pool(jobs: number, work: (() => Promise<void>)[]) {
  const queue = [...work];
  await Promise.all(Array.from({ length: jobs }, async () => { for (let next; (next = queue.shift());) await next(); }));
}
const command = (cmd: string, args: string[]) => new Promise<void>((done, fail) => {
  const child = spawn(cmd, args, { stdio: ["ignore", "ignore", "pipe"] });
  let text = "";
  child.stderr.on("data", d => { text += d; });
  child.on("error", fail);
  child.on("close", code => code ? fail(new Error(`${cmd} ${args.at(-1)}: ${text.slice(0, 4000)}`)) : done());
});
const read = (cmd: string, args: string[]) => execFileSync(cmd, args, { encoding: "utf8", maxBuffer: 1 << 30 }).trim();

/** The release above, from its GitHub page. */
function fetched(log: (line: string) => void): string {
  const home = join(homedir(), ".cache/threert-tsn", VERSION), dir = join(home, `tsn-v${VERSION}-darwin-aarch64`);
  if (existsSync(join(dir, "VERSION"))) return dir;
  if (process.platform !== "darwin" || process.arch !== "arm64") throw new Error("Compiling ahead of time needs a Mac with Apple silicon");
  const url = `https://github.com/typenoon/tsn/releases/download/v${VERSION}/${ASSET}`, part = join(home, "part"), file = join(part, ASSET);
  log(`tsn ${VERSION} from ${url}`);
  rmSync(part, { recursive: true, force: true });
  mkdirSync(part, { recursive: true });
  execFileSync("curl", ["-fL", "--retry", "3", "--progress-bar", "-o", file, url], { stdio: ["ignore", "ignore", "inherit"] });
  const got = createHash("sha256").update(readFileSync(file)).digest("hex");
  if (got !== ASSET_SHA256) throw new Error(`${file} is not tsn ${VERSION}: its SHA-256 is ${got}`);
  execFileSync("tar", ["-xzf", file, "-C", part]);
  renameSync(join(part, basename(dir)), dir);
  rmSync(part, { recursive: true, force: true });
  return dir;
}

export async function buildPage(options: Options): Promise<Page> {
  const { units, target = "aarch64-apple-darwin", opt = "-O2", wasm = [], log = () => {} } = options;
  const out = resolve(options.out), tsn = resolve(options.tsn ?? process.env.THREERT_TSN ?? fetched(log));
  const jobs = options.jobs ?? Math.max(2, availableParallelism() - 4);
  const found = existsSync(join(tsn, "VERSION")) ? readFileSync(join(tsn, "VERSION"), "utf8").trim().replace(/^v/, "") : "none";
  if (found !== VERSION) throw new Error(`tsn ${VERSION} is needed, found ${found} in ${tsn}: set THREERT_TSN`);
  const time = (() => { let t = performance.now(); return () => { const s = ((performance.now() - t) / 1000).toFixed(1); t = performance.now(); return s + " s"; }; })();

  // 1. The program: a module per unit, and an entry that hands page.c each one's digest.
  const src = join(out, "src"), lib = join(out, "lib"), c = join(out, "c"), rt = join(out, "rt"), objects = join(out, "obj", target);
  for (const dir of [src, lib, c]) rmSync(dir, { recursive: true, force: true });
  for (const dir of [src, objects]) mkdirSync(dir, { recursive: true });
  cpSync(join(tsn, "lib"), lib, { recursive: true });
  for (const name of UNUSED) writeFileSync(join(lib, "node", name + ".ts"), "export {};\n");
  writeFileSync(join(lib, "node/wasi.ts"), HOST_SOURCE);
  // (Its `validate` throws for a module it does not know, by the end of this message. The answer is no: it cannot run here.)
  const wasmModule = join(lib, "node/internal/webassembly.ts");
  writeFileSync(wasmModule, replaceOnce(readFileSync(wasmModule, "utf8"), "not supported: WebAssembly module not known at build time", UNKNOWN_WASM, "the error for an unknown WebAssembly module"));
  const seen = new Map<string, Unit>();
  for (const unit of units) seen.set(digest(unit.source), unit);
  const table = [...seen].map(([sha256, unit]) => ({ name: unit.name, sha256, length: unit.source.length, unit }));
  table.forEach(({ unit }, i) => writeFileSync(join(src, `unit${i}.js`), moduleOf(unit)));
  writeFileSync(join(src, "entry.ts"), [`import { unit, builtins, global } from "${HOST_MODULE}";`,
    ...table.map((_, i) => `import u${i} from "./unit${i}.js";`),
    `builtins(JSON.parse, JSON.stringify, [${VIEWS.split(" ").join(", ")}]);`,
    // The page's runtime starts from a bare engine, and asks what is missing.
    `const language = ${JSON.stringify([...LANGUAGE, "globalThis", "WebAssembly"])};`,
    `for (const name of Object.getOwnPropertyNames(global)) if (!language.includes(name)) delete global[name];`,
    ...table.map(({ sha256, name }, i) => `unit(${JSON.stringify(sha256)}, ${JSON.stringify(name)}, u${i});`), ""].join("\n"));

  // 2. JavaScript to C, in units a C compiler can take side by side.
  execFileSync(join(tsn, "bin/tsn"), ["build", join(src, "entry.ts")], { cwd: out, stdio: ["ignore", "ignore", "inherit"],
    env: { ...process.env, TSN_HOME: tsn, TSN_LIB: lib, TSN_OUT: join(out, "main.c"), TSN_V2_SPLIT: c, TSN_V2_WASM: wasm.map(f => resolve(f)).join(":"), TSN_NO_TYPECHECK: "1", TSN_NO_TELEMETRY: "1", DO_NOT_TRACK: "1" } });
  rmSync(join(out, "main.c"), { force: true });
  log(`${table.length} units to C: ${time()}`);

  // 3. The program's main becomes a function page.c calls: the host has its own, and its own event loop.
  headers(tsn, rt, target);
  let main = readFileSync(join(c, "main.c"), "utf8");
  main = replaceOnce(main, "__attribute__((hot)) int main(int argc, char **argv) {\n  tsn2_gc_stack_base(__builtin_frame_address(0));",
    "int threert_tsn_program(int argc, char **argv, void *stack) {\n  tsn2_gc_stack_base(stack);", "main()");
  main = replaceOnce(main, "  return tsn2_exit();\n}", "  return 0;\n}", "the end of main()");
  writeFileSync(join(c, "main.c"), main);
  // (page.c's natives are declared where they are used; the library's own are in tsn's headers.)
  for (const file of readdirSync(c).filter(f => f.endsWith(".c"))) {
    const code = readFileSync(join(c, file), "utf8");
    if (code.includes("__tsn2_host_")) writeFileSync(join(c, file), replaceOnce(code, '#include "tsn2_node.h"\n', '#include "tsn2_node.h"\n' + NATIVES, `${file}'s includes`));
  }
  for (const file of readdirSync(c)) {
    const name = file.match(/^(wasm[0-9a-f]{16})\.c$/)?.[1];
    if (!name) continue;
    const code = readFileSync(join(c, file), "utf8"), parts = wasmParts(code, name);
    // (tsn also takes in what it finds in the scripts. Of those a few bytes only ask what the engine can do.)
    const [, size, status] = code.match(/_def = \{ \w+, \w+, (\d+), (0|TSN2_WASM_\w+|"[^"]*"),/) ?? [], from = wasm.find(f => statSync(f).size === Number(size));
    if (from) log(status === "0" ? `${basename(from)}: ${(Number(size) / 1024).toFixed(0)} KB of WebAssembly` : `${basename(from)} will not load: ${status === "TSN2_WASM_SIMD" ? "it uses SIMD" : status}`);
    rmSync(join(c, file));
    parts.forEach((part, i) => writeFileSync(join(c, `${name}-${i}.c`), part));
  }
  const defs = readFileSync(join(c, "rt.defs"), "utf8").trim().split(/\s+/).filter(Boolean);
  const wants = defs.filter(d => /TSN2_(NET|OSSL|ICU|ICUSEG|SQLITE)=/.test(d));
  if (wants.length) throw new Error(`the page needs a library of tsn's that this build does not link: ${wants.join(" ")}`);

  // 4. C to objects, whose machine code is made in the next step. An object is kept under the digest of all that made it.
  const ios = target.includes("ios"), sim = target.endsWith("-sim");
  const sdk = read("xcrun", ["--sdk", !ios ? "macosx" : sim ? "iphonesimulator" : "iphoneos", "--show-sdk-path"]);
  const clang = read("xcrun", ["--find", "clang"]);
  const flags = ["-target", !ios ? "arm64-apple-macos13.0" : `arm64-apple-ios17.0${sim ? "-simulator" : ""}`, "-isysroot", sdk, "-std=gnu17", "-w",
    "-ffp-contract=off", "-fno-strict-aliasing", "-DTSN2_MULTI", "-DTHREERT_TSN_ABI=1", "-flto=thin", ...defs, ...options.cflags ?? [], "-I", rt];
  const base = createHash("sha256").update([VERSION, read(clang, ["--version"]), ...flags.filter(f => f !== rt)].join("\0"))
    .update(readFileSync(join(rt, "tsn2_gc.h"))).digest("hex");
  const sources = readdirSync(c).filter(f => f.endsWith(".c")).map(f => ({ file: join(c, f), level: opt, extra: [] as string[] }));
  sources.push({ file: join(rt, "tsn2_rt.c"), level: opt, extra: ["-DTSN2_RT_IMPL"] }, { file: join(here, "page.c"), level: opt, extra: [] });
  const made: string[] = [];
  await pool(jobs, sources.sort((a, b) => statSync(b.file).size - statSync(a.file).size).map(({ file, level, extra }) => async () => {
    const code = plainHuge(readFileSync(file, "utf8"));
    if (dirname(file) === c) writeFileSync(file, code);
    const key = createHash("sha256").update(base).update([level, ...extra].join("\0")).update(code).digest("hex").slice(0, 32);
    const object = join(objects, `${basename(file, ".c")}-${key}.o`);
    made.push(object);
    if (existsSync(object)) return;
    await command(clang, [...flags, ...extra, level, "-o", object + ".part", "-c", file]);
    renameSync(object + ".part", object);
  }));
  for (const old of readdirSync(objects)) if (old.endsWith(".o") && !made.includes(join(objects, old))) rmSync(join(objects, old));
  log(`${made.length} units of C to ${target}: ${time()}`);

  // 5. One object of them all, optimized across the units: a function of one inlines the runtime's helpers of another
  // (EdinburghRT's frame: 8 % fewer instructions). Done here, a host links the library like any other.
  const whole = join(objects, "page.o");
  await command(clang, [...flags.slice(0, 4), "-r", "-nostdlib", "-flto=thin", `-Wl,-cache_path_lto,${join(objects, "lto")}`, "-Wl,-exported_symbol,_trt_*",
    "-o", whole, ...made.sort()]);
  log(`one object: ${time()}`);

  // 6. Tables of the runtime that this program has no use for are looked up as weak symbols. Defined as nothing (address
  // 0), they need no permission from the final link.
  const absent = read("xcrun", ["nm", "-u", "-j", whole]).split("\n").filter(name => name.startsWith("_tsn2_")).sort();
  const weak = readdirSync(rt).filter(f => f.endsWith(".h")).map(f => readFileSync(join(rt, f), "utf8")).join("\n");
  for (const name of absent) if (!new RegExp(`\\b${name.slice(1)}\\b[^;\\n]*TSN2_WEAK_REF`).test(weak)) throw new Error(`undefined symbol ${name}`);
  const nothing = join(out, "absent.s"), absentObject = join(objects, "absent.o");
  writeFileSync(nothing, absent.map(n => `.globl ${n}\n${n} = 0\n`).join("") + ".subsections_via_symbols\n");
  await command(clang, [...flags.slice(0, 4), "-o", absentObject, "-c", nothing]);
  const library = join(out, "libthreert_page.a");
  rmSync(library, { force: true });
  execFileSync("xcrun", ["libtool", "-static", "-no_warning_for_no_symbols", "-o", library, whole, absentObject], { stdio: ["ignore", "ignore", "inherit"] });
  // (A string constant in static data is its address with a tag in the high bits; chained fixups have no room for those.)
  const notices = join(out, "notices");
  rmSync(notices, { recursive: true, force: true });
  mkdirSync(notices);
  for (const file of ["LICENSE-MIT", "LICENSE-APACHE", "THIRD_PARTY_NOTICES.md"]) cpSync(join(tsn, file), join(notices, file));
  const page: Page = { target, library, notices, linkArgs: ["-Wl,-no_fixup_chains"], units: table.map(({ name, sha256, length }) => ({ name, sha256, length })) };
  writeFileSync(join(out, "page.json"), JSON.stringify(page, null, 1) + "\n");
  log(`${basename(library)}: ${(statSync(library).size / 1e6).toFixed(1)} MB, ${time()}`);
  return page;
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
  const argv = process.argv.slice(2);
  const all = (name: string) => argv.flatMap((a, i) => a === name && argv[i + 1] ? [argv[i + 1]] : []);
  const one = (name: string) => all(name).at(-1);
  const out = one("--out");
  const wasm = all("--wasm"), units: Unit[] = [...all("--script").map(file => ({ name: basename(file), source: readFileSync(file, "utf8") })), ...all("--package").flatMap(packageUnits)];
  if (!out || !units.length) { console.error("usage: node tools/tsn/build.ts --out <dir> [--target <triple>] --script <file> … [--package <dir>]"); process.exit(2); }
  await buildPage({ out, units, wasm, target: one("--target"), opt: one("--opt"), cflags: argv.filter(a => a.startsWith("--cflag=")).map(a => a.slice(8)), jobs: one("--jobs") ? Number(one("--jobs")) : undefined, log: console.log });
}
