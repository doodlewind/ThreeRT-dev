import assert from "node:assert/strict";
import test from "node:test";
import * as T from "three/webgpu";
import { setOutlinesApart } from "../src/hybrid/scene/outlines.ts";

type Draw = Parameters<typeof setOutlinesApart>[0][number];
/** A draw as the scene is gathered. `program` names what moves its vertices. */
function draw(geometry: T.BufferGeometry, side: T.Side, program?: string, at = new T.Vector3(), scale = 1): Draw {
  const o = new T.Mesh(geometry);
  o.position.copy(at);
  o.scale.setScalar(scale);
  o.updateMatrixWorld();
  const count = geometry.index?.count ?? geometry.getAttribute("position").count;
  return { o, mask: 54, faces: side === T.BackSide ? 0x300 : 0x100, triangles: count / 3, parts: [{ side, vertex: program ? { name: program } : undefined }] };
}
/** The masks after the outlines are found. */
function masks(...draws: Draw[]) {
  setOutlinesApart(draws, draws.flatMap((d, i) => (d.parts[0]!.side === T.BackSide ? [i] : [])));
  return draws.map(d => d.mask);
}
const { FrontSide, BackSide, DoubleSide } = T;
const ball = new T.SphereGeometry(1, 16, 12), at = new T.Vector3(40, 2, -7);

test("back faces around the same shape are its outline, whichever is drawn first", () => {
  assert.deepEqual(masks(draw(ball, FrontSide, undefined, at), draw(ball, BackSide, undefined, at, 1.05)), [54, 0]);
  assert.deepEqual(masks(draw(ball, BackSide, "wider", at), draw(ball, DoubleSide, undefined, at)), [0, 54]);
  assert.deepEqual(masks(draw(ball, FrontSide), draw(new T.SphereGeometry(1.08, 16, 12), BackSide)), [54, 0]);
  // It has moved up a bit, as one that is scaled from the feet does.
  assert.deepEqual(masks(draw(ball, FrontSide), draw(ball, BackSide, undefined, new T.Vector3(0, 0.1, 0), 1.1)), [54, 0]);
});

test("other back faces stay in the rays", () => {
  const box = new T.BoxGeometry(1, 1, 1);
  // A room with a box in it that has its geometry.
  assert.deepEqual(masks(draw(box, BackSide, undefined, undefined, 10), draw(box, FrontSide), draw(box, FrontSide, undefined, at)), [54, 54, 54]);
  // A sheet with a color for each side, also where a program moves it.
  assert.deepEqual(masks(draw(ball, FrontSide, "wind"), draw(ball, BackSide, "wind")), [54, 54]);
  // The inside of a shell.
  assert.deepEqual(masks(draw(ball, FrontSide), draw(ball, BackSide, undefined, undefined, 0.95)), [54, 54]);
  // Two outlines are none of each other, and another shape has none.
  assert.deepEqual(masks(draw(ball, BackSide), draw(ball, BackSide, undefined, undefined, 1.05)), [54, 54]);
  assert.deepEqual(masks(draw(box, FrontSide), draw(ball, BackSide, undefined, undefined, 1.05)), [54, 54]);
});

test("an outline casts the shadow it is asked for, and the application has the last word", () => {
  const mesh = draw(ball, FrontSide), casts = draw(ball, BackSide, "wider"), kept = draw(ball, BackSide, "wider");
  casts.mask = 55;
  kept.o.userData.threeRTTraced = true;
  const draws = [mesh, casts, kept, draw(ball, BackSide, "wider")];
  const found: Draw[] = [];
  setOutlinesApart(draws, [1, 2, 3], d => found.push(d));
  assert.deepEqual(draws.map(d => d.mask), [54, 1, 54, 0]);
  assert.equal(draws[1]!.faces, 0);
  // The draw that is kept for the next frame has not changed.
  assert.ok(casts.mask === 55 && found[0] === casts && found.length === 2);
});

test("copies have an outline each, and vertices that change are measured again", () => {
  const copies = (side: T.Side, count: number, scale: number) => {
    const d = draw(ball, side), o = new T.InstancedMesh(ball, undefined, count);
    for (let i = 0; i < count; i++) o.setMatrixAt(i, new T.Matrix4().makeScale(scale, scale, scale).setPosition(3 * i, 0, 0));
    return { ...d, o };
  };
  assert.deepEqual(masks(copies(FrontSide, 4, 1), copies(BackSide, 4, 1.05)), [54, 0]);
  assert.deepEqual(masks(copies(FrontSide, 4, 1), copies(BackSide, 3, 1.05)), [54, 54]);
  const grown = ball.clone(), position = grown.getAttribute("position");
  assert.deepEqual(masks(draw(ball, FrontSide), draw(grown, BackSide)), [54, 54]);
  grown.scale(1.1, 1.1, 1.1);
  position.needsUpdate = true;
  assert.deepEqual(masks(draw(ball, FrontSide), draw(grown, BackSide)), [54, 0]);
  assert.equal(grown.boundingBox, null);
});
