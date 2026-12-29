import assert from "node:assert/strict";
import test from "node:test";
import { ParticleSets } from "../src/hybrid/passes/prepare/particle-sets.ts";
import type { ParticleBatch } from "../src/hybrid/passes/prepare/particles.ts";

Object.assign(globalThis, { GPUBufferUsage: { STORAGE: 1, VERTEX: 2 } });

let ids = 0, live = 0;
const device = { createBuffer: ({ size }: { size: number }) => { live++; return { size, destroy() { live--; } }; } } as unknown as GPUDevice;
const limits = { maxStorageBufferBindingSize: 1 << 30, maxBufferSize: 1 << 30 } as GPUSupportedLimits;
/** An effect without a program: only how large it is, and where it is put. */
function effect(vertices: number) {
  const o = {
    vertices, revision: 1, rested: 0, start: -1, world: false, buffer: undefined as GPUBuffer | undefined, mesh: { id: ++ids },
    place(buffer: GPUBuffer, start: number, world: boolean) {
      if (o.buffer === buffer && o.start === start && o.world === world) return;
      Object.assign(o, { buffer, start, world });
      o.revision++;
    },
    move() { o.rested = 0; o.revision++; },
  };
  return o;
}
type Effect = ReturnType<typeof effect>;
/** One frame, of which every effect that is not in `moves` rests. */
function frame(sets: ParticleSets, effects: Effect[], moves: Effect[] = [], mask = 64, apart: Effect[] = [], at = limits) {
  sets.begin(at);
  for (const o of effects) {
    if (moves.includes(o)) o.move(); else o.rested++;
    sets.add(o as unknown as ParticleBatch, mask, apart.includes(o));
  }
  return [...sets.arrange(device)];
}

test("effects share a ray structure, in which each has a section of its own", () => {
  const sets = new ParticleSets(), [a, b, c] = [6, 12, 30].map(effect);
  const [set, ...others] = frame(sets, [a, b, c], [a, b, c]);
  assert.equal(others.length, 0);
  assert.deepEqual([...set.sections], [0, 6, 1, 6, 12, 1, 18, 30, 1]);
  assert.deepEqual([a.start, b.start, c.start, set.vertices, set.world], [0, 6, 18, 48, true]);
  assert.ok([a, b, c].every(o => o.buffer === set.buffer && o.world));
  const { revision, sections, key } = set;
  frame(sets, [a, b, c]);
  assert.equal(set.revision, revision, "nothing changed");
  frame(sets, [a, b, c], [b]);
  assert.ok(set.revision > revision && set.sections === sections, "one moved and all have their places");
  a.vertices = 12;
  const moved = frame(sets, [a, b, c], [a]);
  assert.deepEqual([...moved[0].sections], [0, 12, 1, 12, 12, 1, 24, 30, 1]);
  assert.ok(moved[0] === set && set.key === key && set.sections !== sections && set.buffer!.size >= 54 * 12);
  // The one in the middle has left, and what follows takes its place.
  const before = set.revision;
  frame(sets, [a, c]);
  assert.ok(set.revision > before && c.start === 12);
  sets.dispose();
  assert.equal(live, 0);
});

test("effects with other rays or a space of their own have structures of their own", () => {
  const sets = new ParticleSets(), [a, b, c, d] = [6, 6, 6, 6].map(effect);
  sets.begin(limits);
  sets.add(a as unknown as ParticleBatch, 64, false);
  sets.add(b as unknown as ParticleBatch, 1, false);
  sets.add(c as unknown as ParticleBatch, 64, true);
  sets.add(d as unknown as ParticleBatch, 64, false);
  const all = [...sets.arrange(device)];
  assert.equal(new Set(all.map(s => s.key)).size, 3);
  assert.deepEqual(all.map(s => [s.mask, s.world, s.members.length]).sort(), [[1, true, 1], [64, false, 1], [64, true, 2]]);
  assert.deepEqual([c.world, c.start, d.world, d.start], [false, 0, true, 6]);
  // No longer in the scene.
  assert.equal(frame(sets, [a]).length, 1);
  assert.equal(live, 1);
  sets.dispose();
  assert.equal(live, 0);
});

test("effects that rest are not built with those that move", () => {
  const sets = new ParticleSets(), [a, b, c] = [6, 6, 6].map(effect), all = [a, b, c];
  frame(sets, all, all);
  for (let i = 0; i < 29; i++) assert.equal(frame(sets, all, [a]).length, 1);
  const [moving, resting] = frame(sets, all, [a]);
  assert.deepEqual([moving.members.length, resting.members.length], [1, 2]);
  const { revision } = resting;
  for (let i = 0; i < 40; i++) frame(sets, all, [a]);
  assert.equal(resting.revision, revision);
  // One of them moves again.
  frame(sets, all, [a, c]);
  assert.deepEqual([moving.members.length, resting.members.length], [2, 1]);
  // When all of them rest, nothing is built any more.
  const last = [moving.revision, resting.revision];
  for (let i = 0; i < 80; i++) frame(sets, all);
  assert.deepEqual([moving.revision, resting.revision], last);
  sets.dispose();
  const still = new ParticleSets(), pair = [6, 6].map(effect);
  frame(still, pair, pair);
  const [set] = frame(still, pair), built = set.revision;
  for (let i = 0; i < 80; i++) assert.deepEqual(frame(still, pair), [set]);
  assert.equal(set.revision, built, "a still scene is built once");
  still.dispose();
  assert.equal(live, 0);
});

test("a structure is no larger than the device allows", () => {
  const sets = new ParticleSets(), effects = [60, 60, 60, 60].map(effect);
  const small = { maxStorageBufferBindingSize: 150 * 12, maxBufferSize: 1 << 20 } as GPUSupportedLimits;
  const all = frame(sets, effects, effects, 64, [], small);
  assert.deepEqual(all.map(s => s.members.length), [2, 2]);
  // Growing leaves room for more, within the limit.
  effects[0].vertices = 80;
  frame(sets, effects, effects, 64, [], small);
  assert.ok(all[0].buffer!.size <= 150 * 12 && all[0].buffer!.size >= 140 * 12);
  sets.dispose();
  assert.equal(live, 0);
});
