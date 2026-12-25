import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { FILES, PARTS, ROOT, stale } from "../build.ts";
import * as draw from "../draw.ts";
import { copies, drawsTheMark } from "../find.ts";
import { inscribed, MARK, pathOf, SMALL, TURN, turning } from "../mark.ts";

test("every file with the mark is as brand/build.ts writes it", async () => {
  assert.deepEqual(await stale(), [], "run: npm run brand");
});

test("nobody else draws the mark", () => {
  const ours = (f: string) => f.startsWith("brand/") || f in FILES || f in PARTS;
  assert.deepEqual(copies(ROOT, ours), [], "take it from brand/mark.ts, or have brand/build.ts write the file (brand/README.md)");
});

test("a copy is found in any language, and other drawings are not", () => {
  assert.ok(drawsTheMark(draw.mark()) && drawsTheMark(draw.markSmall()));
  assert.ok(drawsTheMark("float[][] M = {{18.39f, 59.5f}, {4.78f, 4.5f}, {59.22f, 20.21f}};"));
  assert.ok(!drawsTheMark("M18.39 1 L2 2"), "one number is chance");
  assert.ok(!drawsTheMark(`18.39 ${" ".repeat(400)} 4.78 ${" ".repeat(400)} 59.22`), "far apart is chance");
});

test("the light is a line: no version fills it", () => {
  const all = { mark: draw.mark(), light: draw.markLight(), mono: draw.markMono(), small: draw.markSmall(), moving: draw.markMoving(), avatar: draw.avatar(), icon: draw.appIcon(), bleed: draw.appIcon("bleed"), mac: draw.appIcon("mac"), closing: draw.closing() };
  for (const [name, svg] of Object.entries(all)) for (const [path] of svg.matchAll(/<path [^>]*>/g)) assert.match(path, / fill="none"/, name);
  // (the lockup's two filled paths are its letters)
  assert.equal([...draw.lockup().matchAll(/<path [^>]*>/g)].filter(([p]) => !p.includes(`fill="none"`)).length, 2);
});

test("a turn begins and ends at rest, a third of the way round", () => {
  assert.deepEqual(turning(0), { u: 0.5, ghosts: [] });
  assert.deepEqual(turning(1 + TURN.ghosts * TURN.lag), { u: 1.5, ghosts: [] });
  const round = (t: ReturnType<typeof pathOf>) => t.map((p) => p.map(draw.num).join()).sort();
  for (const { mesh } of [MARK, SMALL]) {
    assert.deepEqual(round(inscribed(mesh, 1.5)), round(pathOf(mesh)));
    assert.deepEqual(round(inscribed(mesh, 1)), round(mesh));
  }
  const half = turning(0.5).ghosts;
  assert.equal(half.length, TURN.ghosts);
  assert.ok(half.every((g, i) => i === 0 || (g.u <= half[i - 1].u && g.opacity < half[i - 1].opacity)), "older is further behind and fainter");
});

test("in a still picture the afterimages are all from one side of the mesh's corners, so they cannot cross into a net", () => {
  const { u, ghosts } = draw.still();
  assert.equal(ghosts.length, 10);
  assert.ok(ghosts.every((g) => g.u > 1 && g.u < u));
});

test("another repository: its copies are written, checked, and a hand-drawn one is reported", () => {
  const dir = mkdtempSync(join(tmpdir(), "brand-")), sync = (...more: string[]) => spawnSync("node", [join(ROOT, "brand/sync.ts"), dir, ...more], { encoding: "utf8" });
  execFileSync("git", ["init", "-q"], { cwd: dir });
  writeFileSync(join(dir, "brand.json"), JSON.stringify({ files: { "public/icon.svg": "favicon.svg", "Shape.swift": "macos/ThreeRT/MarkShape.swift" } }));
  assert.equal(sync("--check").status, 1);
  assert.equal(sync().status, 0);
  assert.equal(readFileSync(join(dir, "public/icon.svg"), "utf8"), draw.markSmall());
  assert.equal(readFileSync(join(dir, "Shape.swift"), "utf8"), readFileSync(join(ROOT, "macos/ThreeRT/MarkShape.swift"), "utf8"));
  assert.equal(sync("--check").status, 0);
  writeFileSync(join(dir, "logo.html"), draw.markSmall());
  const found = sync("--check");
  assert.equal(found.status, 1);
  assert.match(found.stderr, /logo\.html draws ThreeRT's mark itself/);
});
