import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { CAPABILITIES, CAPABILITY_RE, unknownCapabilities } from "../capabilities.ts";
import { fits, HOST_SCHEMA, validateHost, WEBGPU_FEATURES, type HostContract } from "../host.ts";
import { hudWays, validateCollection, validateHostFields } from "../project.ts";
import { parseRef, placeOf, readRef, within, writeRef, type Ref } from "../ref.ts";
import { resolve, type Resolvable } from "../resolve.ts";
import { checkSchema, sentence, unknownKeywords, type JsonSchema } from "../schema.ts";
import { KNOWN_FIELDS, validateManifestSchema } from "../../android/catalog/manifest.ts";
import { CAPABILITIES as INPUT } from "../../android/catalog/capabilities.ts";

const repo = join(import.meta.dirname, "../.."), read = (path: string) => readFileSync(join(repo, path), "utf8");
const host = (id: string): HostContract => JSON.parse(read(`hosts/${id}/threert.host.json`));
const ids = readdirSync(join(repo, "hosts"));

const player: HostContract = {
  format: "threert-host/1", id: "song-player", platform: "any", form: "embedded", display: { logicalViewports: [[960, 540]] }, renderers: ["webgpu"],
  capabilities: ["display.clear", "song.clock"], varies: ["song.words"],
  sections: { song: { schema: { type: "object", required: ["title"], properties: { title: { type: "string", minLength: 1 }, bpm: { type: "number", minimum: 20 } }, additionalProperties: false } }, playlist: { in: "collection", schema: { type: "object" } } },
};
const codes = (m: Resolvable, h: HostContract) => { const r = resolve(m, h); return (r.ok ? r.plan.notes : r.diagnostics).map(d => d.code); };

test("every id is well formed, and the input ids are the ones the clients admit titles with", () => {
  for (const id of Object.keys(CAPABILITIES)) assert.match(id, CAPABILITY_RE);
  assert.deepEqual(unknownCapabilities(INPUT), []);
  assert.deepEqual([...INPUT].sort(), Object.keys(CAPABILITIES).filter(id => id.startsWith("input.") || id === "display.auxiliary").sort());
});

test("the hosts of this repository are valid, and what they say of input is what their clients report", () => {
  for (const id of ids) {
    const h = host(id);
    assert.deepEqual(validateHost(h, KNOWN_FIELDS), [], id);
    assert.equal(h.id, id);
    assert.deepEqual(unknownCapabilities([...h.capabilities, ...h.varies ?? []]), [], id);
  }
  const reported = (path: string) => new Set([...read(path).matchAll(/"((?:input|display)\.[a-z.]+)"/g)].map(m => m[1]));
  const said = (id: string) => new Set([...host(id).capabilities, ...host(id).varies ?? []].filter(c => (INPUT as readonly string[]).includes(c)));
  assert.deepEqual([...said("android")].sort(), [...reported("android/app/src/dev/threert/play/Capabilities.java")].sort());
  const apple = reported("macos/ThreeRT/Controls.swift");
  assert.deepEqual([...new Set([...said("macos-window"), ...said("ios")])].sort(), [...apple].sort());
  assert.deepEqual([...said("windows-window")].sort(), [...said("macos-window")].sort());
});

test("what the hosts say of memory is what the runtime reports on their systems", () => {
  const [apple, others] = [...read("runtime/crates/system/src/memory.rs").matchAll(/const FEATURES: &\[&str\] = &\[(.*?)\];/g)].map(m => [...m[1].matchAll(/"(\w+)"/g)].map(f => f[1]));
  assert.deepEqual([apple, others], [["footprint", "gpu", "available"], ["footprint", "available"]]);
  const memory = (all: readonly string[] = []) => all.filter(c => c.startsWith("memory."));
  // A console's runtime is its own (console/), and says nothing of memory.
  for (const id of ids.filter(id => !host(id).renderers.includes("console"))) {
    const { platform, capabilities, varies } = host(id);
    // A browser tells nothing: packages/three/src/start.ts estimates and counts.
    if (platform === "web") { assert.deepEqual(memory([...capabilities, ...varies ?? []]), ["memory.budget", "memory.held"], id); continue; }
    const features = ["macos", "ios"].includes(platform) ? apple : others;
    // What the GPU has left is the driver's to say. Where it shares main memory, that is always an answer.
    const gpu = ["memory.available.gpu"], shared = platform !== "windows";
    assert.deepEqual(memory(capabilities), [...features.map(f => (f === "gpu" ? "memory.footprint.gpu" : `memory.${f}`)), ...shared ? gpu : []], id);
    assert.deepEqual(memory(varies), shared ? [] : gpu, id);
  }
});

test("the published schema is the one the check uses", () => {
  assert.deepEqual(JSON.parse(read("contracts/schema/threert-host-1.json")), JSON.parse(JSON.stringify(HOST_SCHEMA)));
});

test("a host contract is refused for ids, sizes and sections that cannot be", () => {
  const bad = (change: Partial<HostContract>) => validateHost({ ...player, ...change }, KNOWN_FIELDS).join("\n");
  assert.equal(bad({}), "");
  assert.match(bad({ capabilities: ["widget.glow"] }), /widget\.glow is not a capability ThreeRT defines/);
  assert.match(bad({ varies: ["song.clock"] }), /both capabilities and varies/);
  assert.match(bad({ capabilities: ["memory.free"] }), /memory\.free is not a capability ThreeRT defines/);
  assert.match(bad({ capabilities: ["memory.footprint.gpu"] }), /memory\.footprint\.gpu needs memory\.footprint/);
  assert.equal(bad({ capabilities: ["memory.available.gpu"] }), "");
  assert.match(bad({ capabilities: ["input.touch.auxiliary"] }), /needs display\.auxiliary/);
  assert.match(bad({ sections: { input: { schema: {} } } }), /sections\.input is a field/);
  for (const path of ["../../secret.txt", "../secret.json", "a/../../x.json", "./x.json", "a//x.json", "/x.json", "a/%2e%2e/x.json", "C:/x.json", "a\\x.json", "x.json?y=.json"]) assert.match(bad({ sections: { song: { schema: path } } }), /schema must be the path/, path);
  for (const path of ["song.json", "schema/song.json", "schema/v1.2/a..b.json", ".schema/song.json"]) assert.equal(bad({ sections: { song: { schema: path } } }), "", path);
  assert.match(bad({ display: { logicalViewports: [[10, 10]], dynamicViewport: { min: [20, 20], max: [40, 40] } } }), /outside dynamicViewport/);
  assert.match(bad({ form: "kiosk" as never }), /form must be one of/);
  assert.match(bad({ colour: "red" } as never), /colour is not a known field/);
});

test("a project resolves to a plan, or to every reason why not", () => {
  const widget = host("macos-widget");
  const r = resolve({ viewport: { fixed: [420, 560] }, requires: ["widget.shape"], enhances: ["widget.drop", "input.touch"] }, widget);
  assert.ok(r.ok);
  assert.deepEqual(r.plan.viewport, { size: [420, 560], fixed: true, min: [420, 560], max: [420, 560] });
  assert.deepEqual(r.plan.without, ["input.touch"]);
  assert.deepEqual(r.plan.host, { id: "macos-widget", platform: "macos", form: "widget" });
  // All of them at once, each with its code and place.
  const no = resolve({ hosts: ["macos-widget"], viewport: { fixed: [420, 560] }, requires: ["widget.shape", "song.clock"] }, host("ios"));
  assert.ok(!no.ok);
  assert.deepEqual(no.diagnostics.map(d => [d.code, d.path]), [["host.unlisted", "/hosts"], ["capability.missing", "/requires/0"], ["capability.unknown", "/requires/1"], ["viewport.unhosted", "/viewport/fixed"]]);
});

test("ray tracing falls back to raster, sizes to the nearest one, and what depends on the device is said", () => {
  const hybrid = resolve({ renderer: "hybrid" }, host("macos-widget"));
  assert.ok(hybrid.ok && hybrid.plan.renderer === "webgpu");
  const large = resolve({ viewport: { dynamic: { initial: [4000, 300], min: [200, 200], max: [5000, 5000] } } }, host("macos-widget"));
  assert.ok(large.ok);
  assert.deepEqual(large.plan.viewport, { size: [1920, 300], fixed: false, min: [200, 200], max: [1920, 1200] });
  assert.deepEqual(codes({ requires: ["input.buttons"] }, host("macos-window")), ["capability.varies"]);
  const pad = { input: { gamepad: { needs: ["input.buttons"] } } };
  assert.deepEqual(codes(pad, host("macos-window")), ["input.varies"]);
  assert.deepEqual(codes(pad, host("macos-widget")), ["input.unavailable"]);
  assert.deepEqual(codes({ input: { keyboard: { needs: ["input.pointer"] } } }, host("macos-widget")), []);
});

test("a HUD is the first file the host can draw, and a host without one says what is missing", () => {
  const zero = host("videocore"), fold = { entry: "hud-fold.tsx", needs: ["display.auxiliary"] };
  const shown = (m: Resolvable, id: string) => { const r = resolve(m, host(id)); return r.ok ? r.plan.hud : r.diagnostics.filter(d => d.code.startsWith("hud.")).map(d => [d.code, d.path]); };
  assert.equal(shown({ hud: ["index.html", "hud.tsx"] }, "macos-window"), "index.html");
  assert.equal(shown({ renderer: "console", hud: ["index.html", "hud.tsx"] }, "videocore"), "hud.tsx");
  assert.equal(shown({ renderer: "console", hud: "hud.tsx" }, "videocore"), "hud.tsx");
  assert.equal(shown({ html: "index.html" }, "macos-window"), "index.html");
  // Made for more than its kind of file: another one follows for the hosts without it.
  assert.deepEqual(hudWays({ hud: [fold] }), [{ entry: "hud-fold.tsx", needs: ["ui.components", "display.auxiliary"] }]);
  assert.equal(shown({ renderer: "console", hud: [fold, "hud.tsx"] }, "videocore"), "hud.tsx");
  // A game whose HUD is a page alone, whether it says so or has markup and says nothing.
  assert.deepEqual(shown({ renderer: "console", hud: "index.html" }, "videocore"), [["hud.unavailable", "/hud"]]);
  assert.deepEqual(shown({ renderer: "console", html: "index.html" }, "videocore"), [["hud.unavailable", "/html"]]);
  assert.deepEqual(shown({ renderer: "console", entry: "index.html" }, "videocore"), [["hud.unavailable", "/entry"]]);
  const no = resolve({ renderer: "console", hud: ["index.html"] }, zero), folded = resolve({ renderer: "console", hud: [fold] }, zero);
  assert.ok(!no.ok && !folded.ok);
  assert.equal(no.diagnostics[0].message, "videocore draws none of its HUDs (index.html needs ui.html). It draws components: a HUD for it is a .tsx (docs/HUD.md)");
  assert.equal(folded.diagnostics[0].message, "videocore draws none of its HUDs (hud-fold.tsx needs display.auxiliary)");
  // Nothing said, or that there is nothing to draw.
  assert.deepEqual(codes({ renderer: "console" }, zero), ["hud.undeclared"]);
  assert.deepEqual(codes({ renderer: "console", hud: [] }, zero), []);
  // What depends on the device is chosen there, and only a project that says so hears of it.
  const two = { entry: "two.html", needs: ["display.auxiliary"] };
  assert.deepEqual(codes({ hud: [two] }, host("android")), ["hud.varies"]);
  assert.equal(shown({ hud: [two, "index.html"] }, "android"), "index.html");
  assert.deepEqual(codes({ html: "index.html" }, host("android")), []);
  assert.deepEqual(codes({ renderer: "console" }, host("macos-window")), ["renderer.unavailable"]);
  const bad = (hud: unknown) => validateHostFields({ hud }).join("\n");
  assert.equal(bad(["index.html", fold]), "");
  assert.match(bad("hud.vue"), /must be a page \(\.html\) or components \(\.tsx, \.jsx\)/);
  assert.match(bad(["index.html", "index.html"]), /twice/);
  assert.match(bad([{ needs: ["ui.html"] }]), /needs entry/);
  assert.match(bad([{ entry: "hud.tsx", needs: ["ui.pocket"] }]), /ui\.pocket is not a capability/);
});

test("a dynamic page takes any size it does not limit, and gets one the host has", () => {
  const both: HostContract = { ...host("macos-widget"), display: { logicalViewports: [[480, 480], [2500, 1500]], dynamicViewport: { min: [48, 48], max: [1920, 1200] } } };
  const sized = (dynamic: object, h: HostContract) => { const r = resolve({ viewport: { dynamic } } as Resolvable, h); return r.ok ? r.plan.viewport : r.diagnostics[0].message; };
  assert.deepEqual(sized({ initial: [300, 200] }, host("macos-widget")), { size: [300, 200], fixed: false, min: [48, 48], max: [1920, 1200] });
  assert.deepEqual(sized({ initial: [300, 200], min: [200, 200] }, host("macos-widget")), { size: [300, 200], fixed: false, min: [200, 200], max: [1920, 1200] });
  assert.deepEqual(sized({ initial: [300, 200] }, host("macos-window")), { size: [960, 540], fixed: true, min: [960, 540], max: [960, 540] });
  assert.equal(sized({ initial: [300, 200], max: [400, 400] }, host("macos-window")), "macos-window has no size from 1 × 1 to 400 × 400");
  // One of the host's fixed sizes, outside its range.
  assert.deepEqual(sized({ initial: [2500, 1500] }, both), { size: [2500, 1500], fixed: true, min: [2500, 1500], max: [2500, 1500] });
  assert.deepEqual(sized({ initial: [2400, 1400], min: [2000, 1300], max: [3000, 2000] }, both), { size: [2500, 1500], fixed: true, min: [2500, 1500], max: [2500, 1500] });
});

test("what the renderer has to do is asked of the host", () => {
  const rays = { requiredFeatures: ["tsl", "hw-rt"] };
  assert.deepEqual(codes({ rendererRequirements: rays }, host("macos-widget")), ["renderer.unavailable"]);
  assert.deepEqual(codes({ renderer: rays }, host("macos-widget")), ["renderer.unavailable"]);
  assert.deepEqual(codes({ rendererRequirements: rays }, host("macos-window")), ["renderer.varies"]);
  assert.deepEqual(codes({ rendererRequirements: { requiredFeatures: ["compute"] } }, host("macos-widget")), []);
  assert.deepEqual(codes({ rendererRequirements: { paradigm: "path-tracing", fallback: "throw" } }, host("macos-window")), ["renderer.unavailable"]);
  assert.deepEqual(codes({ rendererRequirements: { paradigm: "path-tracing" } }, host("macos-window")), []);
  const said = /features: ?\[([^[\]]*?),? ?\.\.\./.exec(read("android/runtime/platform.ts"))![1];
  assert.deepEqual([...said.matchAll(/['"]([\w-]+)['"]/g)].map(m => m[1]), [...WEBGPU_FEATURES]);
});

test("a host with sections takes the projects that bring one", () => {
  const song = { title: "Night Drive" };
  assert.deepEqual(codes({}, player), ["section.missing"]);
  assert.deepEqual(codes({ song: { ...song, bpm: 3 } } as Resolvable, player), ["section.invalid"]);
  assert.deepEqual(codes({ hosts: ["song-player"], requires: ["song.clock"], enhances: ["song.words", "song.smell"], song } as Resolvable, player), ["capability.unavailable"]);
  const manifest = { name: "Night Drive", entry: "theme.js", hosts: ["song-player"], requires: ["song.clock"], song };
  assert.deepEqual(validateManifestSchema(manifest, { embedded: true, sections: ["song"] }), []);
  // Alone it is not an app, and nobody has said what `song` is.
  assert.match(validateManifestSchema(manifest).join("\n"), /unknown field song[\s\S]*id must be/);
});

test("fields that say where a project runs", () => {
  assert.deepEqual(validateHostFields({ hosts: ["macos-widget"], viewport: { dynamic: { initial: [300, 200] } }, requires: ["widget.shape"] }), []);
  const bad = (m: object) => validateHostFields(m as Record<string, unknown>).join("\n");
  assert.match(bad({ requires: ["song.clock"] }), /name the host that has it/);
  assert.match(bad({ requires: ["widget.shape"], enhances: ["widget.shape"] }), /both requires and enhances/);
  assert.match(bad({ viewport: { fixed: [0, 10] } }), /viewport\.fixed\[0\] must be at least 1/);
  assert.match(bad({ viewport: { dynamic: { initial: [10, 10], min: [20, 5] } } }), /between min and max/);
  assert.match(bad({ hosts: [] }), /at least 1 item/);
});

test("references to projects", () => {
  const same = ["songs/yoru", "github:a/b", "github:a/b/songs/夜@v1.2", "github:a-b/c.d@main"];
  for (const text of same) assert.equal(writeRef(parseRef(text)!), text);
  for (const text of ["", "/etc", "../x", "a/../b", "a//b", ".git/x", "a\\b", "https://x.y", "github:a", "github:/b", "github:a/..", "github:a/b/../c", "github:a/b@", "github:a/b@../x", "github:-a/b", 3]) assert.equal(parseRef(text), undefined, String(text));
  assert.deepEqual(readRef("https://github.com/a/b/tree/main/songs/night%20drive?tab=readme"), { kind: "github", owner: "a", repo: "b", path: "songs/night drive", at: "main" });
  assert.deepEqual(readRef(" github.com/a/b.git "), { kind: "github", owner: "a", repo: "b", path: "" });
  assert.deepEqual(readRef("a/b"), { kind: "github", owner: "a", repo: "b", path: "" });
  assert.equal(readRef("https://example.com/a/b"), undefined);
  assert.equal(readRef("https://github.com/a/b/tree/main/%2e%2e/x"), undefined);
  const base = parseRef("github:A/B/sets@v1") as Ref;
  assert.equal(writeRef(within(base, parseRef("songs/x")!)), "github:A/B/sets/songs/x@v1");
  assert.equal(writeRef(within(base, parseRef("github:c/d")!)), "github:c/d");
  assert.equal(placeOf(base), "github:a/b/sets");
});

test("a collection lists projects and is none", () => {
  const good = { name: "Drives", contents: ["songs/one", "github:a/b/songs/two@v1"], playlist: {} };
  assert.deepEqual(validateCollection(good, ["playlist"]), []);
  assert.match(validateCollection(good).join("\n"), /playlist is not a known field/);
  assert.match(validateCollection({ ...good, entry: "x.js" }, ["playlist"]).join("\n"), /contents and no entry/);
  assert.match(validateCollection({ name: "x", contents: ["../up"] }).join("\n"), /contents\[0\] must be a folder/);
  assert.match(validateManifestSchema(good).join("\n"), /contents belongs to a collection/);
});

test("the schema check names the place and refuses keywords it does not know", () => {
  const schema: JsonSchema = { type: "object", properties: { list: { type: "array", items: { $ref: "#/$defs/n" } }, either: { anyOf: [{ type: "string" }, { type: "object", required: ["a"], properties: { a: { type: "integer" } } }] } }, additionalProperties: false, $defs: { n: { type: "number", exclusiveMinimum: 0 } } };
  assert.deepEqual(checkSchema({ list: [1, 0, "x"], other: 1 }, schema).map(sentence), ["list[1] must be more than 0", "list[2] must be a number", "other is not a known field"]);
  assert.deepEqual(checkSchema({ either: { a: 1.5 } }, schema).map(sentence), ["either.a must be an integer"]);
  assert.throws(() => checkSchema(1, { oneOf: [] } as JsonSchema), /oneOf/);
  assert.deepEqual(unknownKeywords(schema), []);
  assert.deepEqual(unknownKeywords({ properties: { oneOf: { type: "string" }, a: { items: { oneOf: [] } } }, $ref: "other.json" }).map(p => p.path), ["/properties/a/items/oneOf", "/$ref"]);
  assert.ok(fits([480, 480], host("macos-widget")) && !fits([10, 10], host("macos-widget")));
});
