import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { frame, project } from "../src/preview/projection.ts";
import { publishPreviews, writeAsset, type PreviewMedia } from "../src/preview/build.ts";

test("still projection keeps the six directions, screen axes and camera handedness", () => {
  const faces = Array.from({ length: 6 }, (_, i) =>
    Uint32Array.from({ length: 64 }, (_, j) => (i + 1) * 100 + j));
  const sample = (yaw: number, pitch: number, w = 1, h = 1) => {
    const dest = new Uint32Array(w * h);
    project(frame(w, h, 4, yaw, pitch, 1), faces, 8, dest);
    return [...dest];
  };
  const id = (a: number) => Math.floor(a / 100);
  assert.deepEqual([0, 90, 180, 270, -90, 720].map(y => id(sample(y, 0)[0])), [1, 2, 3, 4, 4, 1]);
  assert.equal(id(sample(0, 80)[0]), 5);
  assert.equal(id(sample(0, -80)[0]), 6);
  const across = sample(0, 0, 11, 1);
  assert.deepEqual(across.map(id), [4,1,1,1,1,1,1,1,1,1,2]);
  assert.ok(across[3] < across[7]);
  const down = sample(0, 0, 1, 11);
  assert.deepEqual(down.map(id), [5,1,1,1,1,1,1,1,1,1,6]);
  assert.ok(down[3] < down[7]);
  for (let yaw = -360; yaw < 360; yaw += 23) {
    for (let pitch = -80; pitch <= 80; pitch += 10) {
      assert(sample(yaw, pitch, 13, 17).every(pixel => pixel > 0));
    }
  }
});

test("a still variant requires a complete default, six faces and a unique key", async t => {
  const dir = mkdtempSync(join(tmpdir(), "stills-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const thumb = new Uint8Array([9]), faces = Array.from({ length: 6 }, (_, i) => new Uint8Array([i + 1]));
  const asset = writeAsset(dir, "sample", thumb, "raw");
  const limit = { transfer: 1, unpacked: 1, gpu: 1 };
  const scenes = [{ key: "one", budget: limit, resources: [asset] }];
  const dusk = { key: "dusk", faces, pitch: -12 };
  const run = (variants: PreviewMedia["variants"], main = faces) => publishPreviews({
    scenes, limit, root: join(dir, "site"), source: dir, prefix: "/preview/",
    media: () => ({ thumb, poster: thumb, card: thumb, faces: main, variants }), page: () => "<p>Sample</p>"
  });
  assert.equal((await run(undefined))[0].variants, undefined);
  const result = (await run([dusk]))[0];
  assert.equal(result.variants![0].pitch, -12);
  assert.equal(result.variants![0].photoBytes, 6);
  assert.equal(result.variants![0].faces.length, 6);
  assert.equal(result.faces[3], result.variants![0].faces[3]);
  await assert.rejects(run([dusk], []), /selection/);
  await assert.rejects(run([dusk, dusk]), /selection/);
  await assert.rejects(run([{...dusk, key: "../a"}]), /variant/);
  await assert.rejects(run([{...dusk, pitch: NaN}]), /variant/);
  await assert.rejects(run([{...dusk, faces: faces.slice(1)}]), /variant/);
});
