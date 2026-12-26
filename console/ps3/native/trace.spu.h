// trace.spu.h: the SPUs' side of trace.h: rays, sixteen or four at a time. The
// scene stays in main memory; lines of it are kept here while there is room.

enum { WAYS = 4, SETS = LINES / WAYS, TRACE_TAG = 3, SKY_TAG = 4 };
#define lines space.lines
static vu32 line_tags[SETS];             // the addresses of a set's four lines, over 256
static uint8_t line_next[SETS];

static __attribute__((noinline)) const vu8 *line_miss(uint32_t address) {
  uint32_t line = address >> 8, set = (line ^ line >> 7) & (SETS - 1);
  uint32_t way = line_next[set]++ & (WAYS - 1), at = set * WAYS + way;
  mfc_get(&lines[at * (LINE_BYTES / 16)], line << 8, LINE_BYTES, TRACE_TAG, 0, 0);
  line_tags[set] = spu_insert(line, line_tags[set], way);
  mfc_write_tag_mask(1 << TRACE_TAG);
  mfc_read_tag_status_all();
  return (const vu8 *)((const char *)lines + at * LINE_BYTES + (address & (LINE_BYTES - 1)));
}
// Where a record is here, or nothing.
static inline const vu8 *line_find(uint32_t address) {
  uint32_t line = address >> 8, set = (line ^ line >> 7) & (SETS - 1);
  uint32_t hit = spu_extract(spu_gather(spu_cmpeq(line_tags[set], line)), 0);
  uint32_t at = set * WAYS + (spu_extract(spu_cntlz(spu_promote(hit, 0)), 0) - 28);
  uint32_t place = (uint32_t)lines + at * LINE_BYTES + (address & (LINE_BYTES - 1));
  return (const vu8 *)(hit ? place : 0);
}
static inline const vu8 *record(uint32_t address) {
  const vu8 *p = line_find(address);
  return LIKELY(p != 0) ? p : line_miss(address);
}
static void lines_clear(void) {
  for (int i = 0; i < SETS; i++) line_tags[i] = spu_splats(~0u);
  space_has_lines = 1;
}

// ---- rays ----

#define QUADS 4                          // four rays each
// All from one place, in the units of the scene's places. What is nearer than
// `from` is not hit.
typedef struct rays { vf o[3], d[QUADS][3], from[QUADS]; vu32 on[QUADS]; } rays;
typedef struct hits { vf t[QUADS], u[QUADS], v[QUADS]; vu32 id[QUADS]; } hits; // t starts as the farthest wanted; id as none
#define NONE (~0u)

static inline vf inverse(vf a) {
  vf r = spu_re(a);
  return spu_madd(spu_nmsub(a, r, spu_splats(1.0f)), r, r);
}
static inline vf least(vf a, vf b) { return spu_sel(a, b, spu_cmpgt(a, b)); }
static inline vf most(vf a, vf b) { return spu_sel(b, a, spu_cmpgt(a, b)); }
static inline uint32_t any(vu32 a) { return spu_extract(spu_gather(a), 0); }
static inline vu32 or4(const vu32 *a) { return spu_or(spu_or(a[0], a[1]), spu_or(a[2], a[3])); }

#define W(a) 4 * (a), 4 * (a) + 1, 4 * (a) + 2, 4 * (a) + 3
#define ALL(a) { W(a), W(a), W(a), W(a) }
#define HIGH(a, b, c, d) { 2 * (a), 2 * (a) + 1, 128, 128, 2 * (b), 2 * (b) + 1, 128, 128, 2 * (c), 2 * (c) + 1, 128, 128, 2 * (d), 2 * (d) + 1, 128, 128 }
static const vu8 word[8] = { ALL(0), ALL(1), ALL(2), ALL(3), ALL(4), ALL(5), ALL(6), ALL(7) };

static inline __attribute__((always_inline)) void triangle(const rays *restrict r, hits *restrict h, const vu32 *restrict on, const vu8 *restrict q, uint32_t id, const int quads) {
  const vu8 pa = HIGH(0, 1, 2, 2), pb = HIGH(3, 4, 5, 5), pc = HIGH(6, 7, 8, 8);
  const vf zero = spu_splats(0.0f), one = spu_splats(1.0f);
  vf a = spu_convtf((vs32)spu_shuffle(q[0], q[1], pa), 16);
  vf b = spu_sub(spu_convtf((vs32)spu_shuffle(q[0], q[1], pb), 16), a);
  vf c = spu_sub(spu_convtf((vs32)spu_shuffle(q[0], q[1], pc), 16), a);
  vf ax = spu_shuffle(a, a, word[0]), ay = spu_shuffle(a, a, word[1]), az = spu_shuffle(a, a, word[2]);
  vf bx = spu_shuffle(b, b, word[0]), by = spu_shuffle(b, b, word[1]), bz = spu_shuffle(b, b, word[2]);
  vf cx = spu_shuffle(c, c, word[0]), cy = spu_shuffle(c, c, word[1]), cz = spu_shuffle(c, c, word[2]);
  vf sx = spu_sub(r->o[0], ax), sy = spu_sub(r->o[1], ay), sz = spu_sub(r->o[2], az);
  vf qx = spu_msub(sy, bz, spu_mul(sz, by)), qy = spu_msub(sz, bx, spu_mul(sx, bz)), qz = spu_msub(sx, by, spu_mul(sy, bx));
  vf tt = spu_madd(cx, qx, spu_madd(cy, qy, spu_mul(cz, qz)));
  vu32 who = spu_splats(id);
#define TEST(i) \
  vf dx##i = r->d[i][0], dy##i = r->d[i][1], dz##i = r->d[i][2]; \
  vf px##i = spu_msub(dy##i, cz, spu_mul(dz##i, cy)), py##i = spu_msub(dz##i, cx, spu_mul(dx##i, cz)), pz##i = spu_msub(dx##i, cy, spu_mul(dy##i, cx)); \
  vf k##i = inverse(spu_madd(bx, px##i, spu_madd(by, py##i, spu_mul(bz, pz##i)))); \
  vf u##i = spu_mul(spu_madd(sx, px##i, spu_madd(sy, py##i, spu_mul(sz, pz##i))), k##i); \
  vf v##i = spu_mul(spu_madd(dx##i, qx, spu_madd(dy##i, qy, spu_mul(dz##i, qz))), k##i); \
  vf t##i = spu_mul(tt, k##i); \
  vu32 out##i = spu_or(spu_or(spu_cmpgt(zero, u##i), spu_cmpgt(zero, v##i)), spu_cmpgt(spu_add(u##i, v##i), one)); \
  vu32 in##i = spu_andc(spu_and(on[i], spu_and(spu_cmpgt(t##i, r->from[i]), spu_cmpgt(h->t[i], t##i))), out##i);
#define KEEP(i) \
  h->t[i] = spu_sel(h->t[i], t##i, in##i); h->u[i] = spu_sel(h->u[i], u##i, in##i); \
  h->v[i] = spu_sel(h->v[i], v##i, in##i); h->id[i] = spu_sel(h->id[i], who, in##i);
  if (quads == 1) { TEST(0) KEEP(0) return; }
  TEST(0) TEST(1) TEST(2) TEST(3)
  KEEP(0) KEEP(1) KEEP(2) KEEP(3)
#undef TEST
#undef KEEP
}

static __attribute__((noinline)) void triangle_one(const rays *r, hits *h, const vu32 *on, const vu8 *q, uint32_t id) { triangle(r, h, on, q, id, 1); }
static __attribute__((noinline)) void triangle_all(const rays *r, hits *h, const vu32 *on, const vu8 *q, uint32_t id) { triangle(r, h, on, q, id, QUADS); }

// Rays from one place that go the same way along every axis: `way` has a bit
// for each axis they go down. A box is tested once for all of them, by the
// least and the most their directions come to; only triangles see each ray.
static inline __attribute__((always_inline)) void walk(const trace_scene *s, const rays *restrict r, hits *restrict h, const vu32 *restrict on, uint32_t way, const int quads) {
  static vf later[64];                   // where to go on, and how near that is
  const vf none = spu_splats(1e30f);
  // What the rays not asked for would do must not count.
  vf low[3], high[3], start = none;
  for (int k = 0; k < 3; k++) { low[k] = spu_splats(1e37f); high[k] = spu_splats(-1e37f); }
  for (int i = 0; i < quads; i++) {
    for (int k = 0; k < 3; k++) {
      vf v = inverse(r->d[i][k]);
      low[k] = spu_sel(low[k], v, spu_and(on[i], spu_cmpgt(low[k], v)));
      high[k] = spu_sel(high[k], v, spu_and(on[i], spu_cmpgt(v, high[k])));
    }
    start = spu_sel(start, r->from[i], spu_and(on[i], spu_cmpgt(start, r->from[i])));
  }
  start = least(start, spu_rlqwbyte(start, 8));
  start = least(start, spu_rlqwbyte(start, 4));
  // x, y, z of each, and in the last lane what a distance of its own comes to.
  const vu8 across = { 0, 1, 2, 3, 16, 17, 18, 19, 128, 128, 128, 128, 128, 128, 128, 128 };
  const vu8 third = { 0, 1, 2, 3, 4, 5, 6, 7, 16, 17, 18, 19, 128, 128, 128, 128 };
  vf L, H, from;
  for (int k = 0; k < 3; k++) {
    low[k] = least(low[k], spu_rlqwbyte(low[k], 8)); low[k] = least(low[k], spu_rlqwbyte(low[k], 4));
    high[k] = most(high[k], spu_rlqwbyte(high[k], 8)); high[k] = most(high[k], spu_rlqwbyte(high[k], 4));
  }
  L = spu_insert(1.0f, spu_shuffle(spu_shuffle(low[0], low[1], across), low[2], third), 3);
  H = spu_insert(1.0f, spu_shuffle(spu_shuffle(high[0], high[1], across), high[2], third), 3);
  from = spu_shuffle(spu_shuffle(r->o[0], r->o[1], across), r->o[2], third);
  const vf near_low = spu_insert(-spu_extract(start, 0), spu_mul(from, L), 3), near_high = spu_insert(-spu_extract(start, 0), spu_mul(from, H), 3);
  vf far_low = spu_mul(from, L), far_high = spu_mul(from, H);
#define FARTHEST() do { \
    vf m = spu_splats(-1e30f); \
    for (int i = 0; i < quads; i++) m = spu_sel(m, h->t[i], spu_and(on[i], spu_cmpgt(h->t[i], m))); \
    m = most(m, spu_rlqwbyte(m, 8)); m = most(m, spu_rlqwbyte(m, 4)); \
    limit = spu_shuffle(m, m, word[0]); \
    far_low = spu_insert(-spu_extract(m, 0), far_low, 3); far_high = spu_insert(-spu_extract(m, 0), far_high, 3); \
  } while (0)
  vf limit;
  FARTHEST();
  // The sides of a child's box the rays come to first, and those they leave by.
#define SIDE(c, k, up) 2 * (6 * (c) + (k) + 3 * (up)), 2 * (6 * (c) + (k) + 3 * (up)) + 1, 128, 128
#define SIDES(c, u, v, w) { SIDE(c, 0, u), SIDE(c, 1, v), SIDE(c, 2, w), 128, 128, 128, 128 }
  const unsigned char X = way & 1, Y = way >> 1 & 1, Z = way >> 2 & 1;
  const vu8 enter0 = SIDES(0, X, Y, Z), enter1 = SIDES(1, X, Y, Z), leave0 = SIDES(0, !X, !Y, !Z), leave1 = SIDES(1, !X, !Y, !Z);
  const vu8 ends = { W(0), W(1), W(4), W(5) }, rest = { W(2), W(3), W(6), W(7) }, turn = { W(1), W(0), W(3), W(2) };
  const vu32 nodes = spu_splats(s->nodes), triangles = spu_splats(s->triangles), kept = spu_splats((uint32_t)lines);
  const vf ix = inverse(r->d[0][0]), iy = inverse(r->d[0][1]), iz = inverse(r->d[0][2]);
  const vf ox = spu_mul(r->o[0], ix), oy = spu_mul(r->o[1], iy), oz = spu_mul(r->o[2], iz);
  uint32_t sp = 0, at = 0;
  const vu8 *q = record(s->nodes);
  for (;;) {
    for (;;) {
      const vu8 q0 = q[0], q1 = q[1];
      // Where both children would be here, and whether they are.
      const vu32 ref = (vu32)q1;
      const vu32 address = spu_add(spu_sl(spu_and(ref, 0x0fffffff), 5), spu_sel(nodes, triangles, (vu32)spu_rlmaska((vs32)ref, -31)));
      const vu32 line = spu_rlmask(address, -8), set = spu_and(spu_xor(line, spu_rlmask(address, -15)), SETS - 1), row = spu_sl(set, 4);
      const vu32 tag0 = *(const vu32 *)((const char *)line_tags + spu_extract(row, 2)), tag1 = *(const vu32 *)((const char *)line_tags + spu_extract(row, 3));
      const vu32 got = spu_shuffle(spu_gather(spu_cmpeq(tag0, spu_shuffle(line, line, word[2]))), spu_gather(spu_cmpeq(tag1, spu_shuffle(line, line, word[3]))),
                                   ((vu8){ 128, 128, 128, 128, 128, 128, 128, 128, W(0), W(4) }));
      const vu32 slot = spu_add(spu_sl(set, 10), spu_sl((vu32)spu_cntlz(got), 8));
      const vu32 place = spu_add(spu_add(slot, spu_and(address, LINE_BYTES - 1)), spu_add(kept, (uint32_t)-28 * LINE_BYTES));
      const vu32 absent = spu_cmpeq(got, 0);
      // The boxes.
      const vf e0 = spu_convtf((vs32)spu_shuffle(q0, q1, enter0), 16), e1 = spu_convtf((vs32)spu_shuffle(q0, q1, enter1), 16);
      const vf l0 = spu_convtf((vs32)spu_shuffle(q0, q1, leave0), 16), l1 = spu_convtf((vs32)spu_shuffle(q0, q1, leave1), 16);
      vf n;
      if (quads == 1) {
        // Four rays, each by itself.
#define NEAR(e) most(most(spu_msub(spu_shuffle(e, e, word[0]), ix, ox), spu_msub(spu_shuffle(e, e, word[1]), iy, oy)), most(spu_msub(spu_shuffle(e, e, word[2]), iz, oz), r->from[0]))
#define FAR(l) least(least(spu_msub(spu_shuffle(l, l, word[0]), ix, ox), spu_msub(spu_shuffle(l, l, word[1]), iy, oy)), least(spu_msub(spu_shuffle(l, l, word[2]), iz, oz), h->t[0]))
        vf n0 = NEAR(e0), n1 = NEAR(e1);
        n0 = spu_sel(n0, none, spu_orc(spu_cmpgt(n0, FAR(l0)), on[0]));
        n1 = spu_sel(n1, none, spu_orc(spu_cmpgt(n1, FAR(l1)), on[0]));
        n = least(spu_shuffle(n0, n1, ends), spu_shuffle(n0, n1, rest));
        n = least(n, spu_shuffle(n, n, turn));
      } else {
        const vf n0 = least(spu_msub(e0, L, near_low), spu_msub(e0, H, near_high)), n1 = least(spu_msub(e1, L, near_low), spu_msub(e1, H, near_high));
        const vf f0 = most(spu_msub(l0, L, far_low), spu_msub(l0, H, far_high)), f1 = most(spu_msub(l1, L, far_low), spu_msub(l1, H, far_high));
        vf f = least(spu_shuffle(f0, f1, ends), spu_shuffle(f0, f1, rest));
        n = most(spu_shuffle(n0, n1, ends), spu_shuffle(n0, n1, rest));
        n = most(n, spu_shuffle(n, n, turn));
        f = least(f, spu_shuffle(f, f, turn));
        n = spu_sel(n, none, spu_cmpgt(n, f));
      }
      // The nearer goes first; the other waits, if it is there at all.
      const vf a = spu_shuffle(n, n, word[0]), b = spu_shuffle(n, n, word[2]);
      const vu32 second = spu_cmpgt(a, b);
      const vu32 r0 = spu_shuffle(ref, ref, word[2]), r1 = spu_shuffle(ref, ref, word[3]);
      const vf other = spu_sel(b, a, second);
      later[sp] = spu_sel((vf)spu_sel(r1, r0, second), other, ((vu32){ 0, ~0u, ~0u, ~0u }));
      sp -= spu_extract(spu_cmpgt(none, other), 0);
      const vu32 go = spu_sel(r0, r1, second);
      const vu32 stop = spu_or(spu_or((vu32)spu_rlmaska((vs32)go, -31), spu_cmpeq((vu32)spu_sel(a, b, second), (vu32)none)),
                               spu_sel(spu_shuffle(absent, absent, word[2]), spu_shuffle(absent, absent, word[3]), second));
      const vu32 there = spu_sel(spu_shuffle(place, place, word[2]), spu_shuffle(place, place, word[3]), second);
      at = spu_extract(go, 0);
      q = (const vu8 *)spu_extract(there, 0);
      if (UNLIKELY(spu_extract(stop, 0))) {
        if (spu_extract(spu_sel(a, b, second), 0) == 1e30f) goto next;
        if (at >> 31) break;
        q = record(s->nodes + at * 32);
      }
    }
  leaf:
    {
      uint32_t id = at & 0x0fffffff, last = id + (at >> 28 & 7);
      q = record(s->triangles + id * 32);
      for (;;) {
        if (quads == 1) triangle_one(r, h, on, q, id); else triangle_all(r, h, on, q, id);
        if (id == last) break;
        q = record(s->triangles + ++id * 32);
      }
      FARTHEST();
    }
  next:
    do {
      if (!sp) return;
      sp--;
    } while (!spu_extract(spu_cmpgt(limit, later[sp]), 1));
    at = spu_extract((vu32)later[sp], 0);
    if (at >> 31) goto leaf;
    q = record(s->nodes + at * 32);
  }
}
static __attribute__((noinline)) void walk_one(const trace_scene *s, const rays *r, hits *h, const vu32 *on, uint32_t way) { walk(s, r, h, on, way, 1); }
static __attribute__((noinline)) void walk_all(const trace_scene *s, const rays *r, hits *h, const vu32 *on, uint32_t way) { walk(s, r, h, on, way, QUADS); }
// The first `quads` of them: one when they go far apart, or all.
static void trace(const trace_scene *s, const rays *r, hits *h, int quads) {
  const vf zero = spu_splats(0.0f);
  vu32 way[QUADS], on[QUADS], same[QUADS];
  for (int i = 0; i < quads; i++) {
    way[i] = spu_or(spu_or(spu_and(spu_cmpgt(zero, r->d[i][0]), 1), spu_and(spu_cmpgt(zero, r->d[i][1]), 2)), spu_and(spu_cmpgt(zero, r->d[i][2]), 4));
    on[i] = r->on[i];
  }
  for (;;) {
    uint32_t w = 8;
    for (int i = quads - 1; i >= 0; i--) {
      uint32_t left = any(on[i]);
      if (left) w = spu_extract(way[i], spu_extract(spu_cntlz(spu_promote(left, 0)), 0) - 28);
    }
    if (w == 8) return;
    for (int i = 0; i < quads; i++) {
      same[i] = spu_and(on[i], spu_cmpeq(way[i], w));
      on[i] = spu_andc(on[i], same[i]);
    }
    if (quads == 1) walk_one(s, r, h, same, w); else walk_all(s, r, h, same, w);
  }
}

// ---- light ----

static trace_frame frame ALIGNED;
static trace_job ray_job ALIGNED;
static uint32_t frame_serial;
static vu32 sky[TRACE_SKY * TRACE_SKY * TRACE_SIDES / 4] ALIGNED;  // ARGB, square roots of a quarter

// What a job is at work on.
static union {
  struct { vu8 shape[TRACE_BLOCK * 2], given[TRACE_BLOCK * 2]; };
  vu8 texels[TRACE_TILE * TRACE_TILE / 2];
  vu8 halves[TRACE_ROUND_MOST * TRACE_ROUND_MOST / 2];
  struct { vu32 colors[TRACE_STRIP_W * TRACE_STRIP_H / 4]; vf depths[TRACE_STRIP_W * TRACE_STRIP_H / 4]; };
} desk ALIGNED;

#define BYTE(a) 128, 128, 128, (a)
static inline vf splat(float f) { return spu_splats(f); }
static inline vf root(vf a) {            // of what is not negative
  vf r = spu_rsqrte(a);
  r = spu_mul(r, spu_nmsub(spu_mul(a, r), spu_mul(r, splat(0.5f)), splat(1.5f)));
  return spu_and(spu_mul(a, r), (vf)spu_cmpgt(a, splat(0)));
}
static inline vf exp2_of(vf x) {         // of what is not above zero
  x = most(x, splat(-60));
  vs32 i = spu_convts(x, 0);             // towards zero
  vf f = spu_sub(x, spu_convtf(i, 0));
  vf p = spu_madd(f, splat(0.0096181f), splat(0.0555041f));
  p = spu_madd(spu_madd(spu_madd(p, f, splat(0.2402265f)), f, splat(0.6931472f)), f, splat(1));
  return (vf)spu_add((vs32)p, spu_sl(i, 23));
}
static inline float value(vf a) { return spu_extract(a, 0); }

// What the sky shows that way.
static vf sky_at(float x, float y, float z) {
  float ax = __builtin_fabsf(x), ay = __builtin_fabsf(y), az = __builtin_fabsf(z), u, v, k;
  int side;
  if (az > ax && az > ay) { side = 4 + (z < 0); k = az; u = x; v = z < 0 ? y : -y; }
  else if (ax > ay) { side = x < 0; k = ax; u = x < 0 ? y : -y; v = z; }
  else { side = 2 + (y < 0); k = ay; u = y < 0 ? -x : x; v = z; }
  k = value(inverse(spu_promote(k, 0))) * (TRACE_SKY / 2);
  u = u * k + (TRACE_SKY / 2 - 0.5f);
  v = (TRACE_SKY / 2 - 0.5f) - v * k;
  const float end = TRACE_SKY - 1.001f;
  u = u < 0 ? 0 : u > end ? end : u;
  v = v < 0 ? 0 : v > end ? end : v;
  int i = (int)u, j = (int)v;
  enum { ROW = TRACE_SKY * TRACE_SIDES * 4 };
  const uint8_t *p = (const uint8_t *)sky + j * ROW + (side * TRACE_SKY + i) * 4;
  float a = u - (float)i, b = v - (float)j;
  const vu8 first = { BYTE(1), BYTE(2), BYTE(3), BYTE(128) };
#define TEXEL(q) ({ const uint8_t *e_ = (q); vu8 t_ = (vu8)spu_promote(*(const uint32_t *)e_, 0); spu_convtf((vs32)spu_shuffle(t_, t_, first), 0); })
  vf up = spu_madd(spu_sub(TEXEL(p + 4), TEXEL(p)), splat(a), TEXEL(p));
  vf low = spu_madd(spu_sub(TEXEL(p + ROW + 4), TEXEL(p + ROW)), splat(a), TEXEL(p + ROW));
  vf c = spu_madd(spu_sub(low, up), splat(b), up);
  return spu_mul(spu_mul(c, c), splat(frame.gain[1 + side] * (4.0f / 65025)));
}

// Colours of what four rays hit, `far` away, with `alpha`. `way` holds
// their directions, for those that hit nothing; without it these are black.
static void shade(const hits *h, int q, vf far, vf alpha, const vf *way, vf to[4]) {
  const vf air = exp2_of(spu_mul(spu_mul(far, far), splat(frame.haze[3])));
  const vf haze = { frame.haze[0], frame.haze[1], frame.haze[2], 0 };
  for (int i = 0; i < 4; i++) {
    uint32_t id = spu_extract(h->id[q], i);
    if (id == NONE) {
      to[i] = !way ? splat(0) : sky_at(spu_extract(way[0], i), spu_extract(way[1], i), spu_extract(way[2], i));
      continue;
    }
    const vu8 e = record(frame.scene.triangles + id * 32)[1];
    float u = spu_extract(h->u[q], i), v = spu_extract(h->v[q], i);
    vf a = spu_convtf((vs32)spu_shuffle(e, e, ((vu8){ BYTE(2), BYTE(3), BYTE(4), BYTE(128) })), 0);
    vf b = spu_convtf((vs32)spu_shuffle(e, e, ((vu8){ BYTE(5), BYTE(6), BYTE(7), BYTE(128) })), 0);
    vf c = spu_convtf((vs32)spu_shuffle(e, e, ((vu8){ BYTE(8), BYTE(9), BYTE(10), BYTE(128) })), 0);
    vf k = (vf)spu_sl(spu_splats((uint32_t)spu_extract(e, 11)), 23);
    c = spu_madd(spu_sub(c, a), splat(v), spu_madd(spu_sub(b, a), splat(u), a));
    c = spu_mul(spu_mul(c, c), spu_mul(k, splat(frame.gain[0] * (1 / 65025.0f))));
    c = spu_madd(spu_sub(c, haze), splat(spu_extract(air, i)), haze);
    to[i] = spu_insert(spu_extract(alpha, i), c, 3);
  }
}

// The grid that places are rounded to is all that says how large a scene is.
// Nearer than this many of its steps to a surface is on it.
#define CLOSE 3.0f

// Works out what triangles look like in the frame's light.
static void light_run(void) {
#define SEVEN(a) { (a), (a) + 1, (a) + 2, (a) + 3, (a) + 4, (a) + 5, (a) + 6 }
  static const vu8 channels[3] = { SEVEN(9), SEVEN(16), SEVEN(23) };
  vu8 *const shape = desk.shape, *const given = desk.given;
  const uint32_t at = frame.scene.triangles + ray_job.first * 32, count = ray_job.count;
  bring(shape, at, count * 32);
  bring(given, frame.scene.lights + ray_job.first * 32, count * 32);
  settle();
  const float k = 1 / frame.scene.unit;
  const vf sun = { frame.sun[0], frame.sun[1], frame.sun[2], 0 }, glare = { frame.glare[0], frame.glare[1], frame.glare[2], 0 };
  const vf above = { frame.zenith[0], frame.zenith[1], frame.zenith[2], 0 };
  vf light[8];
  for (int i = 0; i < 8; i++) light[i] = spu_insert(0.0f, *(const vf *)frame.light[i], 3);
  for (uint32_t n = 0; n < count; n++) {
    const vu8 *q = &shape[n * 2], *g = &given[n * 2];
    const vu8 first = HIGH(0, 1, 2, 2), second = HIGH(3, 4, 5, 5), third = HIGH(6, 7, 8, 8);
    vf p[3] = { spu_convtf((vs32)spu_shuffle(q[0], q[1], first), 16), spu_convtf((vs32)spu_shuffle(q[0], q[1], second), 16),
                spu_convtf((vs32)spu_shuffle(q[0], q[1], third), 16) };
    const vu8 yzx = { W(1), W(2), W(0), W(3) };
    vf e = spu_sub(p[1], p[0]), f = spu_sub(p[2], p[0]);
    vf normal = spu_nmsub(spu_shuffle(e, e, yzx), f, spu_mul(e, spu_shuffle(f, f, yzx)));
    normal = spu_shuffle(normal, normal, yzx);
    vf d = spu_mul(normal, normal);
    float size = spu_extract(d, 0) + spu_extract(d, 1) + spu_extract(d, 2);
    normal = spu_mul(normal, splat(value(spu_rsqrte(splat(size + 1e-6f)))));
    vf s = spu_mul(normal, sun);
    float facing = spu_extract(s, 0) + spu_extract(s, 1) + spu_extract(s, 2);
    vf seen = splat(0);
    if (frame.sun[3] > 0 && facing > 0) {
      // From just inside its corners, and a little off the surface.
      vf mid = spu_madd(spu_add(spu_add(p[0], p[1]), p[2]), splat(1 / 3.0f), spu_mul(normal, splat(CLOSE)));
      rays r;
      hits h;
      vf from[4];
      for (int i = 0; i < 3; i++) from[i] = spu_madd(spu_sub(p[i], mid), splat(0.8f), mid);
      from[3] = mid;
      const vu8 ab = { W(0), W(4), W(1), W(5) }, cd = { W(2), W(6), W(3), W(7) }, low = { W(0), W(1), W(4), W(5) }, high = { W(2), W(3), W(6), W(7) };
      vf x = spu_shuffle(from[0], from[1], ab), y = spu_shuffle(from[2], from[3], ab);
      r.o[0] = spu_shuffle(x, y, low);
      r.o[1] = spu_shuffle(x, y, high);
      r.o[2] = spu_shuffle(spu_shuffle(from[0], from[1], cd), spu_shuffle(from[2], from[3], cd), low);
      for (int i = 0; i < 3; i++) r.d[0][i] = splat(frame.sun[i] * k);
      r.from[0] = splat(0);
      r.on[0] = spu_splats(~0u);
      h.t[0] = splat(1e30f);
      h.id[0] = spu_splats(NONE);
      trace(&frame.scene, &r, &h, 1);
      seen = spu_and(splat(facing), (vf)spu_cmpeq(h.id[0], NONE));
    }
    // How far up it faces decides between the first two.
    vf high = spu_mul(normal, above);
    vf dome = spu_madd(spu_sub(light[0], light[1]), splat(0.5f + 0.5f * (spu_extract(high, 0) + spu_extract(high, 1) + spu_extract(high, 2))), light[1]);
    vf c[3], top = splat(0);
    for (int i = 0; i < 3; i++) {
      const vu8 paint = spu_slqwbyte(g[0], (uint32_t)i * 3), own = spu_shuffle(g[0], g[1], channels[i]);
      vf t = spu_mul(spu_convtf((vs32)spu_shuffle(own, own, ((vu8){ BYTE(0), BYTE(1), BYTE(2), BYTE(3) })), 0), splat(1 / 255.0f));
      vf o = spu_mul(spu_convtf((vs32)spu_shuffle(own, own, ((vu8){ BYTE(4), BYTE(5), BYTE(6), BYTE(128) })), 0), splat(1 / 255.0f));
      vf a = spu_mul(spu_convtf((vs32)spu_shuffle(paint, paint, ((vu8){ BYTE(0), BYTE(1), BYTE(2), BYTE(128) })), 0), splat(1 / 255.0f));
      t = spu_mul(t, t);
      o = spu_mul(o, o);
      vf sum = spu_mul(glare, splat(spu_extract(seen, i)));
      sum = spu_madd(dome, spu_shuffle(t, t, word[0]), sum);
      sum = spu_madd(light[2], spu_shuffle(t, t, word[1]), sum);
      sum = spu_madd(light[3], spu_shuffle(t, t, word[2]), sum);
      sum = spu_madd(light[4], spu_shuffle(t, t, word[3]), sum);
      sum = spu_madd(light[5], spu_shuffle(o, o, word[0]), sum);
      sum = spu_madd(light[6], spu_shuffle(o, o, word[1]), sum);
      sum = spu_madd(light[7], spu_shuffle(o, o, word[2]), sum);
      c[i] = spu_mul(sum, spu_mul(a, a));
      top = most(top, c[i]);
    }
    top = most(top, spu_rlqwbyte(top, 8));
    top = most(top, spu_rlqwbyte(top, 4));
    // The power of two above the greatest, held in one byte.
    int power = (int)(spu_extract((vu32)top, 0) >> 23) + 1;
    power = power < 90 ? 90 : power > 160 ? 160 : power;
    const vf over = (vf)spu_splats((uint32_t)(254 - power) << 23);
    vu32 b[3];
    for (int i = 0; i < 3; i++) b[i] = spu_convtu(spu_madd(root(spu_mul(c[i], over)), splat(255), splat(0.5f)), 0);
    const vu8 two = { 128, 128, 3, 7, 11, 19, 23, 27, 128, 128, 128, 128, 128, 128, 128, 128 };
    const vu8 rest = { 0, 1, 2, 3, 4, 5, 6, 7, 19, 23, 27, 128, 128, 128, 128, 128 };
    vu8 packed = spu_shuffle(spu_shuffle((vu8)b[0], (vu8)b[1], two), (vu8)b[2], rest);
    packed = (vu8)spu_insert((unsigned char)power, packed, 11);
    const vu8 keep = { 0, 1, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31 };
    shape[n * 2 + 1] = spu_shuffle(q[1], packed, keep);
  }
  send(shape, at, count * 32);
  settle();
}

// ---- round pictures ----

// Floats of 16 bits and back, for what is not negative. Tiny ones become zero.
static inline vu32 to_half(vf a) {
  a = least(a, splat(65000));
  vu32 h = spu_rlmask((vu32)spu_sub((vs32)a, spu_splats(112 << 23)), -13);
  return spu_and(h, spu_cmpgt(a, splat(6.2e-5f)));
}
static inline vf from_half(vu32 h) {
  return (vf)spu_and(spu_add(spu_sl(h, 13), spu_splats(112u << 23)), spu_cmpgt(h, 0));
}
static const vu8 pack_half = { 2, 3, 6, 7, 10, 11, 14, 15, 18, 19, 22, 23, 26, 27, 30, 31 };

// Takes one off a counter in main memory and returns what is left.
static uint32_t count_down(uint32_t address) {
  static uint32_t line[32] ALIGNED;
  uint32_t left;
  do {
    mfc_getllar(line, address, 0, 0);
    mfc_read_atomic_status();
    left = --line[0];
    mfc_putllc(line, address, 0, 0);
  } while (mfc_read_atomic_status() & MFC_PUTLLC_STATUS);
  return left;
}

// Halves a picture until it is small, each level by a kernel of four by four.
// The square closes on itself: what lies over an edge is found on the same
// edge, as far from its middle on the other side.
static inline vu32 half_texel(vf c) {
  vu32 h = to_half(c);
  return spu_shuffle(h, h, pack_half);
}
// What falls on a matte surface, for each way it can face: all the ways of the
// last level, each by its share of the sphere and its cosine. A texel on the
// rim stands for the rim itself, where the two sides meet.
static void matten(uint64_t *texel) {
  enum { N = TRACE_ROUND_LEAST, ALL = N * N };
  static vf way[ALL], from[ALL];         // w: the share
  for (int side = 0; side < 2; side++)
    for (int i = 0; i < ALL; i++) {
      int x = i % N, y = i / N;
      float a = (float)(2 * x + 1 - N) / N, b = (float)(2 * y + 1 - N) / N;
      if (side) {
        if (x == 0 || x == N - 1) a = x ? 1 : -1;
        if (y == 0 || y == N - 1) b = y ? 1 : -1;
      }
      float p = a < 0 ? -a : a, q = b < 0 ? -b : b, z = 1 - p - q;
      if (z < 0) { a = (1 - q) * (a < 0 ? -1 : 1); b = (1 - p) * (b < 0 ? -1 : 1); }
      vf d = { a, b, z, 0 }, n = spu_rsqrte(splat(a * a + b * b + z * z));
      (side ? way : from)[i] = spu_sel(spu_mul(d, n), spu_mul(n, spu_mul(n, n)), ((vu32){ 0, 0, 0, ~0u }));
    }
  static vf light[ALL];
  const vu8 apart = { 128, 128, 0, 1, 128, 128, 2, 3, 128, 128, 4, 5, 128, 128, 6, 7 };
  for (int i = 0; i < ALL; i++) {
    vu32 t = (vu32)spu_promote(texel[i], 0);
    light[i] = from_half(spu_shuffle(t, t, apart));
  }
  for (int i = 0; i < ALL; i++) {
    vf sum = splat(0), all = splat(0);
    for (int j = 0; j < ALL; j++) {
      vf m = spu_mul(way[i], from[j]);
      vf c = splat(spu_extract(m, 0) + spu_extract(m, 1) + spu_extract(m, 2));
      c = spu_mul(most(c, splat(0)), spu_shuffle(from[j], from[j], word[3]));
      sum = spu_madd(light[j], c, sum);
      all = spu_add(all, c);
    }
    texel[i] = spu_extract((vector unsigned long long)half_texel(spu_mul(sum, inverse(all))), 0);
  }
}
static void soften(void) {
  uint32_t n = ray_job.size, pitch = n * 8, out = ray_job.out;
  uint64_t *texel = (uint64_t *)desk.halves;
  bring(desk.halves, out, n * pitch);
  settle();
  out += n * pitch;
  for (; n > TRACE_ROUND_LEAST; n /= 2) {
    const int m = (int)n / 2, last = (int)n - 1, edge = n == ray_job.size;     // the first level has texels on its very edge
    const vf weight[4] = { splat(1 / 8.0f), splat(3 / 8.0f), splat(3 / 8.0f), splat(1 / 8.0f) };
    static vf line[4][TRACE_ROUND_MOST / 2];
    static uint64_t small[TRACE_ROUND_MOST / 2 * TRACE_ROUND_MOST / 2] ALIGNED;
    for (int y = 0; y < m; y++) {
      for (int j = 0; j < 4; j++) {
        if (y && j < 2) { for (int x = 0; x < m; x++) line[j][x] = line[j + 2][x]; continue; }
        int v = 2 * y - 1 + j;
        for (int x = 0; x < m; x++) {
          vf sum = splat(0);
          for (int i = 0; i < 4; i++) {
            int a = 2 * x - 1 + i, b = v;
            if (a < 0) { a = edge ? 1 : 0; b = last - b; } else if (a > last) { a = edge ? last - 1 : last; b = last - b; }
            if (b < 0) { b = edge ? 1 : 0; a = last - a; } else if (b > last) { b = edge ? last - 1 : last; a = last - a; }
            vu32 t = (vu32)spu_promote(texel[b * (int)n + a], 0);
            const vu8 apart = { 128, 128, 0, 1, 128, 128, 2, 3, 128, 128, 4, 5, 128, 128, 6, 7 };
            sum = spu_madd(from_half(spu_shuffle(t, t, apart)), weight[i], sum);
          }
          line[j][x] = sum;
        }
      }
      for (int x = 0; x < m; x++) {
        vf c = spu_madd(line[0][x], weight[0], spu_madd(line[1][x], weight[1], spu_madd(line[2][x], weight[2], spu_mul(line[3][x], weight[3]))));
        small[y * m + x] = spu_extract((vector unsigned long long)half_texel(c), 0);
      }
    }
    if (m == TRACE_ROUND_LEAST) matten(small);
    // Next to each other as the RSX wants them: every level has the pitch of the first.
    for (int y = 0; y < m; y++) mfc_put(&small[y * m], out + (uint32_t)y * pitch, (uint32_t)m * 8, TAG, 0, 0);
    settle();
    out += (uint32_t)m * pitch;
    for (int i = 0; i < m * m; i++) texel[i] = small[i];
  }
}

static void round_run(void) {
  vu8 *const texels = desk.texels;
  const float k = 1 / frame.scene.unit, step = 2.0f / (float)(ray_job.size - 1);
  const vf across = { 0, 1, 0, 1 }, down = { 0, 0, 1, 1 }, zero = splat(0), one = splat(1);
  const vu32 sign = spu_splats(0x80000000u);
  rays r;
  for (int i = 0; i < 3; i++) r.o[i] = splat((ray_job.at[i] - frame.scene.centre[i]) * k);
  r.from[0] = zero;
  r.on[0] = spu_splats(~0u);
  for (int y = 0; y < TRACE_TILE; y += 2)
    for (int x = 0; x < TRACE_TILE; x += 2) {
      vf a = spu_msub(spu_add(splat((float)(ray_job.x + x)), across), splat(step), one);
      vf b = spu_msub(spu_add(splat((float)(ray_job.y + y)), down), splat(step), one);
      vf z = spu_sub(spu_sub(one, spu_andc(a, (vf)sign)), spu_andc(b, (vf)sign)), t = most(spu_sub(zero, z), zero);
      vf way[3] = { spu_sub(a, spu_or(t, spu_and(a, (vf)sign))), spu_sub(b, spu_or(t, spu_and(b, (vf)sign))), z };
      vf l = spu_madd(way[0], way[0], spu_madd(way[1], way[1], spu_mul(z, z))), n = spu_rsqrte(l);
      n = spu_mul(n, spu_nmsub(spu_mul(l, n), spu_mul(n, splat(0.5f)), splat(1.5f)));
      for (int i = 0; i < 3; i++) {
        way[i] = spu_mul(way[i], n);
        // No ray runs quite along an axis.
        vf small = spu_and((vf)spu_cmpgt(splat(1e-5f), spu_andc(way[i], (vf)sign)), splat(1e-5f));
        way[i] = spu_add(way[i], small);
        r.d[0][i] = spu_mul(way[i], splat(k));
      }
      hits h;
      h.t[0] = splat(1e30f);
      h.id[0] = spu_splats(NONE);
      h.u[0] = h.v[0] = zero;
      trace(&frame.scene, &r, &h, 1);
      vf c[4];
      shade(&h, 0, h.t[0], least(inverse(h.t[0]), splat(k / CLOSE)), way, c);
      texels[y * (TRACE_TILE / 2) + x / 2] = spu_shuffle((vu8)to_half(c[0]), (vu8)to_half(c[1]), pack_half);
      texels[(y + 1) * (TRACE_TILE / 2) + x / 2] = spu_shuffle((vu8)to_half(c[2]), (vu8)to_half(c[3]), pack_half);
    }
  tally.rays += TRACE_TILE * TRACE_TILE;
  for (uint32_t y = 0; y < TRACE_TILE; y++)
    mfc_put(&texels[y * (TRACE_TILE / 2)], ray_job.out + ((ray_job.y + y) * ray_job.size + ray_job.x) * 8, TRACE_TILE * 8, TAG, 0, 0);
  settle();
  if (!count_down(ray_job.left)) soften();
}

// ---- a mirror ----

static void mirror_run(void) {
  vu32 *const colors = desk.colors;
  vf *const depths = desk.depths;
  const float k = 1 / frame.scene.unit;
  const vf across = { 0.5f, 1.5f, 0.5f, 1.5f }, down = { 0.5f, 0.5f, 1.5f, 1.5f }, zero = splat(0);
  const vu32 sign = spu_splats(0x80000000u);
  // From just above it, or what lies in it would be all there is to see.
  const float height = CLOSE * frame.scene.unit - (dot(frame.plane, frame.eye) + frame.plane[3]);
  uint32_t count = 0;
  rays r;
  for (int i = 0; i < 3; i++) r.o[i] = splat((frame.eye[i] - frame.scene.centre[i]) * k);
  for (int y = 0; y < TRACE_STRIP_H; y += 4)
    for (int x = 0; x < TRACE_STRIP_W; x += 4) {
      hits h;
      for (int q = 0; q < QUADS; q++) {
        vf a = spu_madd(spu_add(splat((float)(ray_job.x + x + (q & 1) * 2)), across), splat(2.0f / (float)frame.wide), splat(-1));
        vf b = spu_nmsub(spu_add(splat((float)(ray_job.y + y + (q >> 1) * 2)), down), splat(2.0f / (float)frame.high), splat(1));
        vf rise = zero;
        for (int i = 0; i < 3; i++) {
          vf d = spu_madd(a, splat(frame.right[i]), spu_madd(b, splat(frame.up[i]), splat(frame.forward[i])));
          rise = spu_madd(d, splat(frame.plane[i]), rise);
          vf small = spu_and((vf)spu_cmpgt(splat(1e-5f), spu_andc(d, (vf)sign)), splat(1e-5f));
          r.d[q][i] = spu_mul(spu_add(d, small), splat(k));
        }
        r.on[q] = spu_cmpgt(rise, splat(1e-4f));
        r.from[q] = spu_mul(splat(height), inverse(most(rise, splat(1e-4f))));
        h.t[q] = splat(1e30f);
        h.id[q] = spu_splats(NONE);
        h.u[q] = h.v[q] = zero;
        count += spu_extract(spu_cntb((vu8)spu_gather(r.on[q])), 3);
      }
      if (any(or4(r.on))) trace(&frame.scene, &r, &h, QUADS);
      for (int q = 0; q < QUADS; q++) {
        vf c[4], near = inverse(h.t[q]);
        // The rays are as long as they go forward: close enough for the air.
        shade(&h, q, h.t[q], spu_mul(r.from[q], near), 0, c);
        vu32 packed[4];
        for (int i = 0; i < 4; i++) {
          vf s = root(spu_mul(c[i], splat(0.25f)));
          s = spu_sel(s, c[i], ((vu32){ 0, 0, 0, ~0u }));
          packed[i] = spu_convtu(spu_madd(least(s, splat(1)), splat(255), splat(0.5f)), 0);
        }
        const vu8 two = { 15, 3, 7, 11, 31, 19, 23, 27, 128, 128, 128, 128, 128, 128, 128, 128 };
        const vu8 join = { 0, 1, 2, 3, 4, 5, 6, 7, 16, 17, 18, 19, 20, 21, 22, 23 };
        vu8 top = spu_shuffle((vu8)packed[0], (vu8)packed[1], two), low = spu_shuffle((vu8)packed[2], (vu8)packed[3], two);
        vf z = spu_madd(near, splat(frame.depth[1]), splat(frame.depth[0]));
        z = spu_sel(z, splat(1), spu_cmpeq(h.id[q], NONE));
        int at = ((y + (q >> 1) * 2) * TRACE_STRIP_W + x) / 4, row = TRACE_STRIP_W / 4;
        const vu8 high = { W(2), W(3), W(6), W(7) }, whole = { W(0), W(1), W(4), W(5) };
        if (q & 1) {
          colors[at] = (vu32)spu_shuffle((vu8)colors[at], top, join);
          colors[at + row] = (vu32)spu_shuffle((vu8)colors[at + row], low, join);
          depths[at] = spu_shuffle(depths[at], z, whole);
          depths[at + row] = spu_shuffle(depths[at + row], z, ((vu8){ W(0), W(1), W(6), W(7) }));
        } else {
          colors[at] = (vu32)top;
          colors[at + row] = (vu32)low;
          depths[at] = z;
          depths[at + row] = spu_shuffle(z, z, high);
        }
      }
    }
  tally.rays += count;
  for (uint32_t y = 0; y < TRACE_STRIP_H; y++) {
    uint32_t to = ((ray_job.y + y) * TRACE_MIRROR_W + ray_job.x) * 4;
    mfc_put(&colors[y * (TRACE_STRIP_W / 4)], frame.colors + to, TRACE_STRIP_W * 4, TAG, 0, 0);
    mfc_put(&depths[y * (TRACE_STRIP_W / 4)], frame.depths + to, TRACE_STRIP_W * 4, TAG, 0, 0);
  }
  settle();
}

static void trace_run(uint32_t from) {
  bring(&ray_job, from, sizeof ray_job);
  settle();
  if (ray_job.serial != frame_serial) {
    bring(&frame, ray_job.frame, sizeof frame);
    settle();
    bring(sky, frame.sky, sizeof sky);
    settle();
    frame_serial = ray_job.serial;
    space_has_lines = 0;                 // the colours in them are old
  }
  if (!space_has_lines) lines_clear();
  if (ray_job.kind == TRACE_LIGHT) light_run(); else if (ray_job.kind == TRACE_ROUND) round_run(); else mirror_run();
}
#undef lines
