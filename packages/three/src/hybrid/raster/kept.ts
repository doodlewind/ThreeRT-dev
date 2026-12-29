// What a compute pass keeps of a list, in the order it had. One kernel asks every entry whether it stays, the next one
// where it goes among those that do. Of two surfaces that lie in one plane the same one is then in front in every picture.

/** Entries that one workgroup asks. */
export const GROUP = 64;
/** Groups that are counted together. */
export const BUCKET = 32;

/** A list has a row of groups in `kept`, and a row of buckets, both of its own. */
export const keptWGSL = /* wgsl */ `
// A bit for every entry of a group that stays, and how many those are in every ${BUCKET} groups.
@group(0) var<storage, read_write> kept: array<vec2u>;
@group(0) var<storage, read_write> buckets: array<atomic<u32>>;
var<workgroup> low: atomic<u32>;
var<workgroup> high: atomic<u32>;
var<workgroup> start: atomic<u32>;
const NONE = 0xffffffffu;

fn keep(local: u32) {
  if (local < 32u) { atomicOr(&low, 1u << local); } else { atomicOr(&high, 1u << (local - 32u)); }
}

// How many entries of the group stay. One invocation asks that, after a barrier.
fn countKept(group: u32, groups: u32, bucket: u32) -> u32 {
  let bits = vec2u(atomicLoad(&low), atomicLoad(&high));
  let count = countOneBits(bits.x) + countOneBits(bits.y);
  kept[groups + group] = bits;
  if (count > 0u) { atomicAdd(&buckets[bucket + group / ${BUCKET}u], count); }
  return count;
}

// The place of an entry among those that stay, or NONE.
fn placeKept(local: u32, group: u32, groups: u32, first: u32) -> u32 {
  let bits = kept[groups + group];
  let bucket = group / ${BUCKET}u;
  // What is before the group: all of them count together, since a single one would wait for each number it reads.
  if (any(bits != vec2u(0u))) {
    var before = 0u;
    for (var i = local; i < bucket; i += ${GROUP}u) { before += atomicLoad(&buckets[first + i]); }
    let i = bucket * ${BUCKET}u + local;
    if (i < group) { let b = countOneBits(kept[groups + i]); before += b.x + b.y; }
    if (before > 0u) { atomicAdd(&start, before); }
  }
  workgroupBarrier();
  let base = atomicLoad(&start);
  let word = select(bits.x, bits.y, local >= 32u);
  let bit = 1u << (local & 31u);
  if ((word & bit) == 0u) { return NONE; }
  return base + countOneBits(word & (bit - 1u)) + select(0u, countOneBits(bits.x), local >= 32u);
}
`;
