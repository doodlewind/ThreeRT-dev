import { strict as assert } from "node:assert";
import { test } from "node:test";
import { RayUpdates, RAY_STRIDE, RAY_REBOUND } from "../../../webgpu/js/ray-updates.ts";

const matrix = [1,0,0,0, 0,1,0,0, 0,0,1,0, 0,0,0,1];
/** The host's answer to a build with so many commands. */
const built = (commands: number) => [commands, 0, 0, 0, 0] as const;

test("row-major and column-major transforms share slots, layouts and retry semantics", () => {
  const updates = new RayUpdates();
  const world = [1,2,3,0, 4,5,6,0, 7,8,10,0, 11,12,13,1];
  const packed = new Float32Array([99,99, 1,4,7,11, 2,5,8,12, 3,6,10,13]);
  const sections = new Uint32Array([0, 3, 1]);
  const addPacked = () => updates.addRowMajor(7, 3, 3, 0, 0, 0, 0, 0, 7, packed, 2, sections, true);
  const add = () => updates.add(7, 3, 3, 0, 0, 0, 0, 0, 7, world, sections, true);
  updates.begin();
  const slot = add();
  updates.build(() => built(1));
  updates.begin();
  assert.equal(addPacked(), slot);
  assert.throws(add, /Duplicate/);
  assert.equal(updates.build(() => assert.fail("layout conversion changed a record")), -1);
  sections[2] = 2;
  packed[5] = 42;
  updates.begin();
  addPacked();
  assert.throws(() => updates.build(() => { throw Error("retry"); }), /retry/);
  updates.begin();
  assert.equal(addPacked(), slot);
  updates.build((data, length, layout) => {
    assert.equal(length, RAY_STRIDE);
    assert.equal(new Float32Array(data.buffer, data.byteOffset)[12], 42);
    assert.deepEqual(layout, new Uint32Array([slot, 1, 0, 3, 2]));
    return built(0);
  });
  updates.begin();
  world[12] = 42;
  assert.equal(add(), slot);
  assert.equal(updates.build(() => assert.fail("unexpected retry")), -1);
});

test("retained slots participate in removals, duplicate checks and failed transactions", () => {
  const u = new RayUpdates();
  const add = (key: number) => u.add(key, 3, 3, 0, 0, 0, 0, 0, 1, matrix);
  u.begin();
  const a = add(1), b = add(2);
  assert.throws(() => u.retain(b), /Uncommitted/);
  u.build(() => built(1));
  u.begin();
  u.retain(b);
  assert.throws(() => add(2), /Duplicate/);
  assert.throws(() => u.retain(b), /Duplicate/);
  assert.throws(() => u.build(() => { throw new Error("reject"); }), /reject/);
  u.begin();
  u.retain(b);
  u.retain(a);
  assert.equal(u.build(() => assert.fail("unexpected update")), -1);
  u.begin();
  u.retain(a);
  u.build((data, count) => {
    assert.equal(count, RAY_STRIDE);
    assert.equal(data[0], 0x80000000 + b);
    return built(0);
  });
  u.begin();
  assert.throws(() => u.retain(b), /Uncommitted/);
  u.retain(a);
  assert.equal(add(3), b);
  u.build(() => built(0));
  assert.equal(u.changes, 1);
});

test("retained runs use actual slot ids and respect holes, duplicates and rollback", () => {
  const u = new RayUpdates();
  const add = (key: number) => u.add(key, 3, 3, 0, 0, 0, 0, 0, 1, matrix);
  u.begin();
  const slots = new Int32Array([add(1), add(2), add(3), add(4), add(5)]);
  assert.throws(() => u.retainRange(slots, 0, 5), /Uncommitted/);
  u.build(() => built(1));
  u.begin();
  const shuffled = new Int32Array([0, 4, 1, 3, 2]);
  assert.equal(u.retainRange(shuffled, 1, 4), 4);
  assert.throws(() => u.retain(3), /Duplicate/);
  u.retain(0);
  assert.throws(() => u.retainRange(slots, 0, 1), /Duplicate/);
  assert.throws(() => u.build(() => { throw Error("retry"); }), /retry/);
  u.begin();
  u.retainRange(slots, 0, 5);
  assert.equal(u.build(() => assert.fail("unchanged retry")), -1);
  u.begin();
  u.retainRange(shuffled, 0, 4);
  u.build(() => built(1));
  assert.equal(u.changes, 1);
  u.begin();
  assert.throws(() => u.retainRange(slots, 2, 3), /Uncommitted/);
  assert.throws(() => u.retainRange(slots, 0, 6), RangeError);
  assert.throws(() => u.retainRange(slots, -1, 1), RangeError);
  assert.throws(() => u.retainRange(slots, 0, 0), RangeError);
  assert.equal(add(6), 2);
  u.retainRange(shuffled, 0, 4);
  u.build(() => built(0));
  assert.equal(u.changes, 1);
});

test("one moved instance out of 100,000 sends just its slot despite reordering", () => {
  const u = new RayUpdates();
  const add = (i: number) => u.add(i, 6, 3, 1, 0, 0, 0, 0, 5, matrix);
  u.begin();
  for (let i = 0; i < 100_000; i++) add(i);
  u.build((_, len) => { assert.equal(len, RAY_STRIDE * 100_000); return built(RAY_REBOUND | 1); });
  assert.equal(u.version, 1);
  u.begin();
  for (let i = 99_999; i >= 0; i--) {
    matrix[12] = i === 773 ? 42 : 0;
    assert.equal(add(i), i);
  }
  assert.equal(u.build((words, len) => {
    assert.equal(len, RAY_STRIDE);
    assert.equal(words[0], 773);
    assert.equal(new Float32Array(words.buffer)[12], 42);
    return built(0);
  }), 0);
  assert.equal(u.version, 1);
  assert.equal(u.changes, 1);
  u.begin();
  for (let i = 0; i < 100_000; i++) { matrix[12] = i === 773 ? 42 : 0; add(i); }
  assert.equal(u.build(() => assert.fail("unexpected native build")), -1);
});

test("failed or abandoned gathers keep pending writes and removals", () => {
  const u = new RayUpdates();
  const add = (key: number, version = 0) => u.add(key, 19, 3, version, 0, 0, 0, 0, 1, matrix);
  u.begin();
  add(123); add(456);
  u.build(() => built(RAY_REBOUND | 1));
  u.begin(); add(123, 1);
  u.begin(); add(123, 1);
  assert.throws(() => u.build(() => { throw Error("rejected"); }), /rejected/);
  u.begin(); add(123, 1);
  u.build((data, count) => {
    assert.equal(count, 2 * RAY_STRIDE);
    assert.equal(data[0], 0);
    assert.equal(data[RAY_STRIDE], 0x80000001);
    return built(1);
  });
  u.begin(); add(123, 1);
  assert.equal(add(789), 1);
  assert.throws(() => add(789), /Duplicate/);
  u.build(() => built(0));
  assert.equal(u.changes, 1);
  assert.equal(u.version, 1);
});

test("abandoned additions return new and recycled slots without publishing removals", () => {
  const u = new RayUpdates();
  const add = (key: number) => u.add(key, 3, 3, 0, 0, 0, 0, 0, 1, matrix);
  u.begin();
  const live = add(10), recycled = add(20);
  u.build(() => built(1));
  u.begin();
  u.retain(live);
  u.build(() => built(0));
  for (let k = 1; k <= 12; k++) {
    u.begin();
    assert.equal(add(100 + k), recycled);
    assert.equal(add(200 + k), 2);
    // Simulate alternating early exits and rejected native builds. Neither
    // may publish the removal of 10 or hold on to a speculative key.
    if (k % 2) assert.throws(() => u.build(() => { throw Error("retry"); }), /retry/);
  }
  u.begin();
  u.retain(live);
  assert.equal(add(30), recycled);
  assert.equal(add(40), 2);
  u.build((rows, words) => {
    assert.equal(words, 2 * RAY_STRIDE);
    assert.deepEqual([rows[0], rows[RAY_STRIDE]], [recycled, 2]);
    return built(0);
  });
});

test("retrying a rejected build in place sends each removal once", () => {
  const u = new RayUpdates();
  const add = (key: number) => u.add(key, 3, 3, 0, 0, 0, 0, 0, 1, matrix);
  u.begin();
  add(1);
  u.build(() => built(1));
  u.begin();
  const replacement = add(2);
  assert.throws(() => u.build(() => { throw Error("rejected"); }), /rejected/);
  u.build((rows, used) => {
    assert.equal(used, 2 * RAY_STRIDE);
    assert.deepEqual([rows[0], rows[RAY_STRIDE]], [replacement, 0x80000000]);
    return built(0);
  });
  u.begin();
  u.retain(replacement);
  assert.equal(add(3), 0);
  assert.notEqual(add(4), 0);
});

test("only edited layouts join ray updates and rejected ranges never replace the last layout", () => {
  const u = new RayUpdates(), groups = new Uint32Array([0, 3, 1, 3, 3, 0]);
  const frame = (sections?: Uint32Array) => {
    u.begin();
    u.add(17, 42, 6, 0, 0, 0, 0, 0, 7, matrix);
    u.add(23, 42, 6, 0, 0, 0, 0, 0, 7, matrix, sections);
  };
  frame(groups);
  u.build((_, count, ranges) => {
    assert.equal(count, 2 * RAY_STRIDE);
    assert.deepEqual([...ranges!], [1, 2, ...groups]);
    return built(2);
  });
  frame(groups.slice());
  assert.equal(u.build(() => assert.fail()), -1);
  groups[2] = 0;
  frame(groups);
  assert.throws(() => u.build(() => { throw Error("rejected"); }), /rejected/);
  frame(groups);
  u.build((_, count, ranges) => {
    assert.equal(count, RAY_STRIDE);
    assert.deepEqual([...ranges!], [1, 2, ...groups]);
    return built(1);
  });
  frame();
  u.build((_, count, ranges) => {
    assert.equal(count, RAY_STRIDE);
    assert.equal(ranges, undefined);
    return built(0);
  });
  frame();
  assert.equal(u.build(() => assert.fail()), -1);
});

test("deforming is an instance hint, preserves masks and commits only after success", () => {
  const u = new RayUpdates();
  const add = (hint: boolean, revision = 1) => u.add(7, 3, 3, revision, 0, 0, 0, 0, 0xff, matrix, undefined, hint);
  u.begin();
  assert.equal(add(false), 0);
  assert.equal(u.build(() => built(RAY_REBOUND | 1)), 1);
  assert.equal(u.version, 1);
  u.begin();
  add(true);
  assert.throws(() => u.build(() => { throw new Error("reject"); }), /reject/);
  u.begin();
  add(true);
  assert.equal(u.build((data, length) => {
    assert.equal(length, 21);
    assert.equal(data[0], 1 << 29);
    assert.equal(data[8], 255);
    return [1, 0, 1, 0, 0];
  }), 1);
  u.begin();
  add(true, 2);
  assert.equal(u.build(() => [1, 1, 1, 0, 0]), 1);
  assert.equal(u.refits, 1);
  assert.equal(u.qualityRebuilds, 0);
  assert.equal(u.version, 1);
  u.begin();
  add(true, 3);
  assert.equal(u.build(() => [1, 0, 1, 1, 0]), 1);
  assert.equal(u.qualityRebuilds, 1);
  u.begin();
  add(true, 3);
  assert.equal(u.build(() => assert.fail("unchanged")), -1);
  assert.equal(u.live, 1);
  assert.equal(u.refits, 0);
  assert.equal(u.qualityRebuilds, 0);
  u.begin();
  add(false, 3);
  u.build((data) => { assert.equal(data[0], 0); return built(1); });
  assert.equal(u.changes, 1);
});

test("a retained batch visits non-contiguous live slots once and sends one ID only on movement", () => {
  const u = new RayUpdates();
  const add = (key: number) => u.add(key, 3, 3, 0, 0, 0, 0, 0, 1, matrix);
  u.begin();
  const a = add(1), other = add(2), b = add(3);
  const slots = new Int32Array([b, -1, a]);
  u.build(() => built(1));
  assert.ok(u.bindBatch(8, slots, 3));
  u.begin();
  assert.equal(u.retainBatch(9, slots, true), undefined);
  assert.deepEqual([u.holds(8, slots), u.holds(9, slots), u.holds(8, slots.slice())], [true, false, false]);
  assert.equal(u.retainBatch(8, slots, false), b);
  assert.throws(() => u.retain(a), /Duplicate/);
  assert.throws(() => u.retainRange(slots, 0, 1), /Duplicate/);
  assert.throws(() => u.retainBatch(8, slots, true), /Duplicate/);
  u.retain(other);
  assert.equal(u.build(() => assert.fail("static group submitted a packet")), -1);
  u.begin();
  u.retainRange(slots, 2, 3);
  assert.throws(() => u.retainBatch(8, slots, false), /Duplicate/);

  u.begin();
  assert.equal(u.retainBatch(8, slots, true), b);
  assert.throws(() => u.build(() => { throw Error("retry"); }), /retry/);
  u.build((words, count, sections, ids) => {
    assert.equal(count, RAY_STRIDE);
    assert.equal(words[0], 0x8000_0000 + other);
    assert.equal(sections, undefined);
    assert.deepEqual(ids, new Uint32Array([8]));
    return [0, 0, 2, 0, 2];
  });
  assert.equal(u.changes, 3);
  u.begin();
  u.retainBatch(8, slots, true);
  assert.equal(u.build((_, count, sections, ids) => {
    assert.equal(count, 0);
    assert.equal(sections, undefined);
    assert.deepEqual(ids, new Uint32Array([8]));
    return [RAY_REBOUND, 0, 2, 0, 1];
  }), 0);
  assert.equal(u.version, 1);
  assert.equal(u.changes, 1);

  // Return to the pre-move pose via the old path. Comparing only to
  // the last JS packet would suppress the necessary update.
  u.begin();
  assert.equal(add(1), a);
  u.retain(b);
  u.build((words, count, _, ids) => {
    assert.equal(count, RAY_STRIDE);
    assert.equal(words[0], a);
    assert.equal(ids, undefined);
    return built(0);
  });
  u.begin();
  assert.equal(u.holds(8, slots), false);
  assert.equal(u.retainBatch(8, slots, true), undefined);
  assert.equal(add(1), a);
  assert.equal(add(3), b);
  u.build((words, count) => {
    assert.equal(count, RAY_STRIDE);
    assert.equal(words[0], b);
    return built(0);
  });
});

test("copies come to a retained batch and go from it, while the others are visited once", () => {
  const u = new RayUpdates();
  const add = (key: number) => u.add(key, 3, 3, 0, 0, 0, 0, 0, 1, matrix);
  u.begin();
  const slots = new Int32Array([add(1), add(2), add(3), -1]);
  u.build(() => built(1));
  assert.ok(u.bindBatch(8, slots, 4));
  const next = () => {
    u.begin();
    assert.equal(u.retainBatch(8, slots, true), 2);
    u.leave(1);
    assert.throws(() => u.leave(1), /Not a copy/);
    assert.throws(() => u.leave(5), /Not a copy/);
    return add(4);
  };
  // A frame that is given up has taken nobody away.
  next();
  assert.throws(() => u.build(() => { throw Error("abandon"); }), /abandon/);
  u.abort();
  u.begin();
  assert.equal(u.retainBatch(8, slots, false), 2);
  assert.equal(u.build(() => assert.fail("nothing has changed")), -1);
  assert.ok(u.holds(8, slots));

  const came = next(), sent: number[][] = [];
  u.build((words, count, _, ids) => {
    assert.deepEqual(ids, new Uint32Array([8]));
    for (let i = 0; i < count; i += RAY_STRIDE) sent.push([words[i], words[i + 1]]);
    return built(1);
  });
  assert.deepEqual(sent, [[came, 3], [0x8000_0000 + 1, 0]]);
  // It has not got the one that came before it is told.
  assert.ok(u.holds(8, slots));
  slots.set([-1, slots[2], came], 1);
  assert.equal(u.rebindBatch(9, slots, [3]), false);
  assert.ok(u.rebindBatch(8, slots, [1, 3]) && u.rebindBatch(8, slots, [3]));
  const rests = () => {
    u.begin();
    assert.equal(u.retainBatch(8, slots, false), 3);
    assert.equal(u.build(() => assert.fail("nothing has changed")), -1);
  };
  rests();
  // The one that went can come back, in the slot that it left.
  u.begin();
  u.retainBatch(8, slots, false);
  assert.equal(add(2), 1);
  assert.equal(u.build(() => built(0)), 0);
  assert.ok(u.bindBatch(7, new Int32Array([1]), 1));
  // That is another batch's now.
  slots[1] = 1;
  assert.equal(u.rebindBatch(8, slots, [1]), false);
  slots[1] = -1;
  u.begin();
  u.retainBatch(8, slots, false);
  u.leave(3);
  // Something else has gone in the same frame.
  assert.equal(u.build((words, count) => {
    assert.deepEqual([count, words[0], words[RAY_STRIDE]], [2 * RAY_STRIDE, 0x8000_0000 + 1, 0x8000_0000 + 3]);
    return built(0);
  }), 0);
  slots[3] = -1;
  rests();
});

test("aborted retained moves leave the JS shadow intact and slot reuse retires the old owner", () => {
  const u = new RayUpdates();
  const add = (key: number) => u.add(key, 3, 3, 0, 0, 0, 0, 0, 1, matrix);
  u.begin();
  const slots = new Int32Array([add(1)]);
  u.build(() => built(1));
  assert.ok(u.bindBatch(2, slots, 1));
  u.begin();
  u.retainBatch(2, slots, true);
  assert.throws(() => u.build(() => { throw Error("abandon"); }), /abandon/);
  u.abort();
  u.begin();
  add(1);
  assert.equal(u.build(() => assert.fail("aborted move was published")), -1);
  u.begin();
  u.build(() => built(1));
  u.begin();
  assert.equal(add(3), slots[0]);
  assert.equal(u.retainBatch(2, slots, false), undefined);
});

test("whatever comes, goes and is given up, the scene has what the last frame had", () => {
  const u = new RayUpdates(), scene = new Map<number, number>();
  let seed = 7, wanted = new Set<number>(), left = 0, refused = 0;
  const random = (n: number) => (seed = seed * 48271 % 2147483647) % n;
  for (let frame = 0; frame < 400; frame++) {
    wanted = new Set([...wanted].filter(() => random(6)));
    // The groups of a mesh that move on their own have negative numbers.
    for (let n = random(9); n > 0; n--) wanted.add(random(60) - 30);
    u.begin();
    for (const key of wanted) u.add(key, 3, 3, 0, 0, 0, 0, 0, 1, matrix);
    // Some frames end before they are built, and some builds are refused.
    if (!random(7)) continue;
    const refuse = !random(7);
    const build = () => u.build((data, length) => {
      if (refuse) throw new Error("refused");
      for (let i = 0; i < length; i += RAY_STRIDE) {
        const slot = data[i] & 0x7fffffff;
        // A slot that is let go of has its number and no geometry.
        if (data[i + 1]) scene.set(slot, data[i + 1]); else { scene.delete(slot); left++; }
      }
      return built(1);
    });
    if (refuse) { try { build(); } catch { refused++; } continue; }
    build();
    assert.equal(scene.size, wanted.size, `frame ${frame}`);
  }
  assert.ok(left > 50 && refused > 10);
});
