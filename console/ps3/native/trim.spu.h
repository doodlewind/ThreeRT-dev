// trim.spu.h: the SPUs' side of trim.h. Brings in the places and indices of a
// level, turns the places into pixels and copies out the triangles that face
// the eye and touch a sample.
static uint32_t block[TRIM_INDICES / 256 + 16] ALIGNED;
static trim_job job ALIGNED;
static trim_view view ALIGNED;
static uint32_t view_id = ~0u;


// Codes of a vertex: left, right, above, below; close to the eye or far aside.
enum { ASIDE = 15, KEEP = 16 };
static void project(void) {
  vf m[3][4];
  const float *rows[3] = { view.x, view.y, view.w };
  for (int i = 0; i < 3; i++) {
    for (int k = 0; k < 3; k++) m[i][k] = spu_splats(rows[i][k] * job.unit);
    m[i][3] = spu_splats(dot(rows[i], job.center) + rows[i][3]);
  }
  const vf wide = spu_splats(view.wide), high = spu_splats(view.high), close = spu_splats(view.close);
  const vf most = spu_splats(16000.0f), shift = spu_splats(32768.5f), one = spu_splats(1.0f);
  const vs32 back = spu_splats(-32768);
  const vu8 px = { 0, 1, 128, 128, 8, 9, 128, 128, 16, 17, 128, 128, 24, 25, 128, 128 };
  const vu8 py = { 2, 3, 128, 128, 10, 11, 128, 128, 18, 19, 128, 128, 26, 27, 128, 128 };
  const vu8 pz = { 4, 5, 128, 128, 12, 13, 128, 128, 20, 21, 128, 128, 28, 29, 128, 128 };
  // x and y of a vertex from the low halves of two integers.
  const vu8 low = { 2, 3, 18, 19, 6, 7, 22, 23, 10, 11, 26, 27, 14, 15, 30, 31 };
  const vu8 front = { 0, 1, 2, 3, 18, 19, 128, 128, 4, 5, 6, 7, 22, 23, 128, 128 };
  const vu8 rear = { 8, 9, 10, 11, 26, 27, 128, 128, 12, 13, 14, 15, 30, 31, 128, 128 };
  for (uint32_t i = 0; i < (job.reach + 1u) / 2; i += 2) {
    vs16 a = space.trim.places[i], b = space.trim.places[i + 1];
    vf x = spu_convtf((vs32)spu_shuffle(a, b, px), 16), y = spu_convtf((vs32)spu_shuffle(a, b, py), 16), z = spu_convtf((vs32)spu_shuffle(a, b, pz), 16);
    vf X = spu_madd(x, m[0][0], spu_madd(y, m[0][1], spu_madd(z, m[0][2], m[0][3])));
    vf Y = spu_madd(x, m[1][0], spu_madd(y, m[1][1], spu_madd(z, m[1][2], m[1][3])));
    vf W = spu_madd(x, m[2][0], spu_madd(y, m[2][1], spu_madd(z, m[2][2], m[2][3])));
    vf r = spu_re(W);
    r = spu_madd(spu_nmsub(r, W, one), r, r);
    vf sx = spu_mul(X, r), sy = spu_mul(Y, r), far = spu_mul(wide, W), tall = spu_mul(high, W);
    vu32 code = spu_and(spu_cmpgt(spu_sub(spu_splats(0.0f), far), X), 1);
    code = spu_or(code, spu_and(spu_cmpgt(X, far), 2));
    code = spu_or(code, spu_and(spu_cmpgt(spu_sub(spu_splats(0.0f), tall), Y), 4));
    code = spu_or(code, spu_and(spu_cmpgt(Y, tall), 8));
    vu32 odd = spu_or(spu_cmpgt(close, W), spu_or(spu_cmpabsgt(sx, most), spu_cmpabsgt(sy, most)));
    code = spu_or(code, spu_and(odd, KEEP));
    vs32 ix = spu_add(spu_convts(spu_add(sx, shift), 0), back), iy = spu_add(spu_convts(spu_add(sy, shift), 0), back);
    vs16 xy = (vs16)spu_shuffle(ix, iy, low);
    space.trim.places[i] = spu_shuffle(xy, (vs16)code, front);
    space.trim.places[i + 1] = spu_shuffle(xy, (vs16)code, rear);
  }
}

// What pack.h says of clusters: the box against the sides, the cone against the eye.
static int hidden(const int16_t *q, const float (*side)[4], const float *eye, int cut) {
  const uint8_t *half = (const uint8_t *)(q + 4);
  const int8_t *axis = (const int8_t *)(q + 6);
  float c[3] = { q[0], q[1], q[2] };
  if (cut) {
    float h[3] = { half[0] * 256.0f, half[1] * 256.0f, half[2] * 256.0f };
    for (int i = 0; i < 4; i++) {
      const float *s = side[i];
      if (dot(s, c) + s[3] + __builtin_fabsf(s[0]) * h[0] + __builtin_fabsf(s[1]) * h[1] + __builtin_fabsf(s[2]) * h[2] < 0) return 1;
    }
  }
  if (axis[3] == 127 || view.parallel || job.two_sided) return 0;
  const float k = 1 / 128.0f;
  float a[3] = { axis[0] * k, axis[1] * k, axis[2] * k }, limit = axis[3] * k, back = q[3] * (4 * 128 / 127.0f);
  float u[3] = { c[0] - a[0] * back - eye[0], c[1] - a[1] * back - eye[1], c[2] - a[2] * back - eye[2] };
  float ua = dot(u, a);
  return ua > 0 && ua * ua >= limit * limit * dot(u, u);
}

// Copies the good triangles of a run behind those in `out`; `at` counts bytes.
static uint32_t copy(const uint16_t *index, uint32_t triangles, uint32_t at) {
  const vs16 grow = spu_splats((short)1);
  const int16_t (*s)[2] = view.sample;
  const vs16 one = { s[0][0], s[0][1], s[0][0], s[0][1], s[0][0], s[0][1], s[0][0], s[0][1] };
  const vs16 two = { s[1][0], s[1][1], s[1][0], s[1][1], s[1][0], s[1][1], s[1][0], s[1][1] };
  const vs32 turn = spu_splats(view.turn);
  const vu32 one_sided = spu_splats(job.two_sided ? 0u : ~0u);
  const vu8 six = { 255, 255, 255, 255, 255, 255, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0 };
  const vu8 join = { 0, 1, 2, 3, 16, 17, 128, 128, 128, 128, 128, 128, 128, 128, 128, 128 };
  vu8 now = space.trim.out[at >> 4];
  for (; triangles; triangles--, index += 3) {
    uint32_t i0 = index[0], i1 = index[1], i2 = index[2];
    vs16 a = spu_rlqwbyte(space.trim.places[i0 >> 1], (i0 & 1) * 8), b = spu_rlqwbyte(space.trim.places[i1 >> 1], (i1 & 1) * 8), c = spu_rlqwbyte(space.trim.places[i2 >> 1], (i2 & 1) * 8);
    vs16 lo = spu_sel(a, b, spu_cmpgt(a, b)), hi = spu_sel(b, a, spu_cmpgt(a, b));
    lo = spu_sel(lo, c, spu_cmpgt(lo, c));
    hi = spu_sel(c, hi, spu_cmpgt(hi, c));
    vu16 all = (vu16)spu_and(spu_and(a, b), c), any = (vu16)spu_or(spu_or(a, b), c);
    // No sample between the least and the most of x, or of y.
    lo = spu_sub(spu_sub(lo, grow), grow);
    hi = spu_add(hi, grow);
    vu16 e = spu_cmpeq(spu_rlmaska(spu_sub(lo, one), -4), spu_rlmaska(spu_sub(hi, one), -4));
    vu16 f = spu_cmpeq(spu_rlmaska(spu_sub(lo, two), -4), spu_rlmaska(spu_sub(hi, two), -4));
    vu32 none = spu_and(spu_or((vu32)e, spu_rl((vu32)e, 16)), spu_or((vu32)f, spu_rl((vu32)f, 16)));
    vs16 d = spu_sub(b, a), g = (vs16)spu_rl((vu32)spu_sub(c, a), 16);
    vs32 area = spu_sub(spu_mule(d, g), spu_mulo(d, g));
    area = spu_sub(spu_xor(area, turn), turn);
    // Rounding may have turned a thin one over: by no more than its size.
    vs16 size = spu_sub(hi, lo);
    area = spu_add(area, spu_add(spu_mule(size, grow), spu_mulo(size, grow)));
    vu32 away = spu_andc(one_sided, spu_cmpgt(area, 0));
    // The codes lie in the second word.
    vu32 close = spu_cmpgt(spu_and(spu_rlqwbyte((vu32)any, 4), (uint32_t)KEEP << 16), 0);
    vu32 aside = spu_cmpgt(spu_and(spu_rlqwbyte((vu32)all, 4), (uint32_t)ASIDE << 16), 0);
    vu32 drop = spu_or(aside, spu_andc(spu_or(away, none), close));
    uint32_t keep = ~spu_extract(drop, 0) & 6;
    vu8 t = spu_shuffle((vu8)spu_promote(i0 << 16 | i1, 0), (vu8)spu_promote(i2 << 16, 0), join);
    // Six bytes over one quadword or two: turned round, the rest is in front.
    int by = -(int)(at & 15);
    vu8 moved = spu_rlqwbyte(t, by), here = spu_rlmaskqwbyte(six, by);
    now = spu_sel(now, moved, here);
    space.trim.out[at >> 4] = now;
    uint32_t next = at + keep;
    vu8 over = (vu8)spu_splats((uint32_t)-(int)((next >> 4) != (at >> 4)));
    now = spu_sel(now, moved, over);
    at = next;
  }
  space.trim.out[at >> 4] = now;
  return at;
}

static void trim_run(uint32_t from) {
  space_has_lines = 0;
  bring(&job, from, sizeof job);
  settle();
  if (job.view != view_id) {
    bring(&view, control.views + (job.view & (TRIM_VIEWS - 1)) * sizeof view, sizeof view);
    view_id = job.view;
  }
  uint32_t skew = job.indices & 15;
  bring(space.trim.places, job.places, job.reach * 8u);
  bring(space.trim.indices, job.indices - skew, job.count * 2 + skew);
  bring(space.trim.clusters, job.clusters, job.cluster_count * 16u);
  settle();
  project();

  // The sides and the eye in the part's own units.
  float side[4][4], eye[3], k = 1 / job.unit;
  int cut = 0;
  for (int i = 0; i < 4; i++) {
    const float *s = view.plane[i];
    for (int j = 0; j < 3; j++) side[i][j] = s[j];
    side[i][3] = (dot(s, job.center) + s[3]) * k;
    cut |= side[i][3] < 32767 * (__builtin_fabsf(s[0]) + __builtin_fabsf(s[1]) + __builtin_fabsf(s[2]));
  }
  for (int i = 0; i < 3; i++) eye[i] = (view.eye[i] - job.center[i]) * k;
  const uint16_t *index = (const uint16_t *)((const char *)space.trim.indices + skew);
  uint32_t at = 0, bytes = 0;
  for (uint32_t i = 0; i < job.cluster_count; i++) {
    const int16_t *q = (const int16_t *)&space.trim.clusters[i];
    uint32_t triangles = ((const uint8_t *)q)[11];
    if (!hidden(q, side, eye, cut)) bytes = copy(index + at, triangles, bytes);
    at += triangles * 3;
  }

  uint32_t count = bytes / 2, n = 0;
  if (count) {
    uint32_t first = job.first, batches = (count + 255) >> 8, left = count;
    block[n++] = 1u << 18 | 0x1808;
    block[n++] = 5;
    block[n++] = 0x40000000u | batches << 18 | 0x1824;
    for (; left > 256; left -= 256, first += 256) block[n++] = 0xff000000u | first;
    block[n++] = (left - 1) << 24 | first;
    block[n++] = 1u << 18 | 0x1808;
    block[n++] = 0;
    send(space.trim.out, job.out, bytes);
  }
  while (n < job.words) block[n++] = 0;                    // nothing, to the RSX
  send(block, job.block, job.words * 4u);
  tally.kept[view.pass & (TRIM_PASSES - 1)] += count / 3;
  settle();                                                // the next job uses the same space
}
