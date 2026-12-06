/* Native ARM11 compute for ThreeRT 3DS:
 * - Marching Cubes liquid-metal metaballs (reusing shared console/ps3/engine/mc_tables.h)
 * - 3D Cosmos curl-noise starfield emitting tiny camera-facing triangles for PICA200
 *   (since PICA200 rasterizes triangles rather than GL_POINTS).
 */
#include "pica3d.h"
#include "mc_tables.h"

#include <3ds.h>
#include <math.h>
#include <stdlib.h>
#include <string.h>

#define MAX_MC_GRID   24
#define MAX_PARTICLES 2048

typedef struct {
  float bx, by, bz;
  float phase;
  float speed;
  float size;
  float r, g, b;
} StarSeed;

static StarSeed g_stars[MAX_PARTICLES];
static uint32_t g_star_count = 0;
static Pica3dComputeStats g_compute_stats = { 1, 0.0f, 0, 0 };

/* Pre-allocated cached-RAM scalar field slab for Marching Cubes (zero per-frame malloc). */
static float g_mc_field[(MAX_MC_GRID + 1) * (MAX_MC_GRID + 1) * (MAX_MC_GRID + 1)];

static inline float fast_inv_sqrt(float x) {
  return (x > 1e-12f) ? (1.0f / sqrtf(x)) : 0.0f;
}

static inline float eval_field(float x, float y, float z,
                               const float *balls, uint32_t nballs) {
  float v = 0.0f;
  for (uint32_t i = 0; i < nballs; i++) {
    float dx = x - balls[i * 4 + 0];
    float dy = y - balls[i * 4 + 1];
    float dz = z - balls[i * 4 + 2];
    float r2 = balls[i * 4 + 3];
    float d2 = dx * dx + dy * dy + dz * dz + 0.015f;
    v += r2 / d2;
  }
  return v;
}

static inline void eval_grad(float x, float y, float z,
                             const float *balls, uint32_t nballs,
                             float *nx, float *ny, float *nz) {
  float gx = 0.0f, gy = 0.0f, gz = 0.0f;
  for (uint32_t i = 0; i < nballs; i++) {
    float dx = x - balls[i * 4 + 0];
    float dy = y - balls[i * 4 + 1];
    float dz = z - balls[i * 4 + 2];
    float r2 = balls[i * 4 + 3];
    float d2 = dx * dx + dy * dy + dz * dz + 0.015f;
    float inv = 1.0f / d2;
    float w = 2.0f * r2 * inv * inv;
    gx += dx * w;
    gy += dy * w;
    gz += dz * w;
  }
  float inv = fast_inv_sqrt(gx * gx + gy * gy + gz * gz);
  if (inv > 0.0f) {
    *nx = gx * inv;
    *ny = gy * inv;
    *nz = gz * inv;
  } else {
    *nx = 0.0f; *ny = 1.0f; *nz = 0.0f;
  }
}

static inline void mc_color(uint32_t mode, float px, float py, float pz,
                            float nx, float ny, float nz, float time_s,
                            float *r, float *g, float *b) {
  if (mode == 1) {
    /* Iridescent liquid mercury chrome */
    float s = 0.5f + 0.5f * sinf(px * 1.4f + py * 1.8f + time_s * 1.1f);
    *r = 0.80f + 0.16f * s + 0.04f * fabsf(nx);
    *g = 0.84f + 0.12f * (0.5f + 0.5f * ny);
    *b = 0.90f + 0.10f * (1.0f - s) + 0.04f * fabsf(nz);
  } else if (mode == 2) {
    /* Molten gold */
    float s = 0.5f + 0.5f * ny;
    *r = 0.98f;
    *g = 0.74f + 0.18f * s;
    *b = 0.30f + 0.18f * s;
  } else {
    float s = 0.5f + 0.5f * sinf((px + py + pz) * 1.2f + time_s);
    *r = 0.68f + 0.25f * s;
    *g = 0.82f + 0.14f * (0.5f + 0.5f * ny);
    *b = 0.96f;
  }
}

uint32_t pica3d_compute_marching_cubes(Pica3dEngine *e, int32_t geo_id,
                                       uint32_t grid_n, float bounds_half,
                                       float iso_level, float time_s,
                                       uint32_t color_mode,
                                       const float *balls_xyzw, uint32_t ball_count) {
  uint64_t t0 = osGetTime();
  uint32_t max_verts = 0;
  Pica3dVertex *out = pica3d_map_dynamic_vbo(e, geo_id, &max_verts);
  if (!out || max_verts < 3 || !balls_xyzw || ball_count == 0) return 0;

  if (grid_n < 8) grid_n = 8;
  if (grid_n > MAX_MC_GRID) grid_n = MAX_MC_GRID;

  uint32_t n1 = grid_n + 1;
  float step = (2.0f * bounds_half) / (float)grid_n;

  for (uint32_t iz = 0; iz <= grid_n; iz++) {
    float z = -bounds_half + (float)iz * step;
    for (uint32_t iy = 0; iy <= grid_n; iy++) {
      float y = -bounds_half + (float)iy * step;
      uint32_t row = (iz * n1 + iy) * n1;
      for (uint32_t ix = 0; ix <= grid_n; ix++) {
        float x = -bounds_half + (float)ix * step;
        g_mc_field[row + ix] = eval_field(x, y, z, balls_xyzw, ball_count);
      }
    }
  }

  static const uint8_t c_dx[8] = {0, 1, 1, 0, 0, 1, 1, 0};
  static const uint8_t c_dy[8] = {0, 0, 1, 1, 0, 0, 1, 1};
  static const uint8_t c_dz[8] = {0, 0, 0, 0, 1, 1, 1, 1};
  static const uint8_t e_a[12] = {0, 1, 2, 3, 4, 5, 6, 7, 0, 1, 2, 3};
  static const uint8_t e_b[12] = {1, 2, 3, 0, 5, 6, 7, 4, 4, 5, 6, 7};

  uint32_t vcount = 0;
  for (uint32_t iz = 0; iz < grid_n; iz++) {
    float z0 = -bounds_half + (float)iz * step;
    for (uint32_t iy = 0; iy < grid_n; iy++) {
      float y0 = -bounds_half + (float)iy * step;
      for (uint32_t ix = 0; ix < grid_n; ix++) {
        float val[8];
        uint32_t cube_idx = 0;
        for (int c = 0; c < 8; c++) {
          uint32_t idx = ((iz + c_dz[c]) * n1 + (iy + c_dy[c])) * n1 + (ix + c_dx[c]);
          val[c] = g_mc_field[idx];
          if (val[c] >= iso_level) cube_idx |= (1u << c);
        }
        uint16_t edge_mask = MC_EDGE_TABLE[cube_idx];
        if (edge_mask == 0) continue;

        float x0 = -bounds_half + (float)ix * step;
        float vx[12], vy[12], vz[12];
        for (int ed = 0; ed < 12; ed++) {
          if (!(edge_mask & (1u << ed))) continue;
          int a = e_a[ed], b = e_b[ed];
          float va = val[a], vb = val[b];
          float denom = vb - va;
          float t = (fabsf(denom) > 1e-6f) ? ((iso_level - va) / denom) : 0.5f;
          if (t < 0.0f) t = 0.0f;
          if (t > 1.0f) t = 1.0f;
          float ax = x0 + (float)c_dx[a] * step;
          float ay = y0 + (float)c_dy[a] * step;
          float az = z0 + (float)c_dz[a] * step;
          float bx = x0 + (float)c_dx[b] * step;
          float by = y0 + (float)c_dy[b] * step;
          float bz = z0 + (float)c_dz[b] * step;
          vx[ed] = ax + t * (bx - ax);
          vy[ed] = ay + t * (by - ay);
          vz[ed] = az + t * (bz - az);
        }

        const int8_t *tri = MC_TRI_TABLE[cube_idx];
        for (int t = 0; tri[t] != -1; t += 3) {
          if (vcount + 3 > max_verts) goto done_mc;
          /* Reverse winding to match outward CCW front faces */
          int ids[3] = { tri[t + 0], tri[t + 2], tri[t + 1] };
          for (int k = 0; k < 3; k++) {
            int ed = ids[k];
            Pica3dVertex *v = &out[vcount++];
            v->px = vx[ed];
            v->py = vy[ed];
            v->pz = vz[ed];
            eval_grad(v->px, v->py, v->pz, balls_xyzw, ball_count, &v->nx, &v->ny, &v->nz);
            v->u = 0.5f + 0.25f * v->nx;
            v->v = 0.5f + 0.25f * v->ny;
            mc_color(color_mode, v->px, v->py, v->pz, v->nx, v->ny, v->nz, time_s,
                     &v->r, &v->g, &v->b);
            v->a = 1.0f;
          }
        }
      }
    }
  }

done_mc:
  pica3d_commit_dynamic_vbo(e, geo_id, vcount, true);
  uint64_t t1 = osGetTime();
  g_compute_stats.active_spus = 1;
  g_compute_stats.last_ms = (float)(t1 - t0);
  g_compute_stats.last_verts = vcount;
  g_compute_stats.total_dispatches++;
  return vcount;
}

static uint32_t xorshift32(uint32_t *st) {
  uint32_t x = *st;
  x ^= x << 13;
  x ^= x >> 17;
  x ^= x << 5;
  *st = x;
  return x;
}

static float rand01(uint32_t *st) {
  return (float)(xorshift32(st) & 0xFFFFFFu) / 16777216.0f;
}

bool pica3d_compute_init_particles(Pica3dEngine *e, uint32_t count, float inner_r, float outer_r) {
  (void)e;
  if (count > MAX_PARTICLES) count = MAX_PARTICLES;
  g_star_count = count;
  uint32_t rng = 0x3D51A7E9u;
  for (uint32_t i = 0; i < count; i++) {
    float u = rand01(&rng);
    float v = rand01(&rng);
    float theta = u * 6.2831853f;
    float cos_phi = 2.0f * v - 1.0f;
    float sin_phi = sqrtf(fmaxf(0.0f, 1.0f - cos_phi * cos_phi));
    float rad = inner_r + powf(rand01(&rng), 0.7f) * (outer_r - inner_r);
    g_stars[i].bx = rad * sin_phi * cosf(theta);
    g_stars[i].by = rad * cos_phi;
    g_stars[i].bz = rad * sin_phi * sinf(theta);
    g_stars[i].phase = rand01(&rng) * 6.2831853f;
    g_stars[i].speed = 0.06f + 0.14f * rand01(&rng);
    float sz = rand01(&rng);
    g_stars[i].size = (sz > 0.90f) ? 0.13f : (sz > 0.65f ? 0.085f : 0.055f);

    /* Authentic stellar color temperature distribution (O/B blue-white, A/F white, K/M gold) */
    float temp = rand01(&rng);
    if (temp < 0.25f) {
      g_stars[i].r = 0.74f; g_stars[i].g = 0.86f; g_stars[i].b = 1.00f;
    } else if (temp < 0.75f) {
      g_stars[i].r = 0.96f; g_stars[i].g = 0.97f; g_stars[i].b = 1.00f;
    } else {
      g_stars[i].r = 1.00f; g_stars[i].g = 0.88f; g_stars[i].b = 0.70f;
    }
  }
  return true;
}

uint32_t pica3d_compute_step_particles(Pica3dEngine *e, int32_t geo_id,
                                       uint32_t count, float time_s,
                                       float curl_amp, float swirl_speed) {
  uint64_t t0 = osGetTime();
  uint32_t max_verts = 0;
  Pica3dVertex *out = pica3d_map_dynamic_vbo(e, geo_id, &max_verts);
  if (!out || max_verts < 3) return 0;

  if (count > g_star_count) count = g_star_count;
  uint32_t max_stars = max_verts / 3;
  if (count > max_stars) count = max_stars;

  float cr[3], cu[3];
  pica3d_get_camera_basis(e, cr, cu);

  uint32_t vcount = 0;
  for (uint32_t i = 0; i < count; i++) {
    const StarSeed *st = &g_stars[i];
    float ang = time_s * swirl_speed * st->speed;
    float ca = cosf(ang), sa = sinf(ang);
    float px = st->bx * ca - st->bz * sa;
    float py = st->by + sinf(time_s * 0.45f + st->phase) * curl_amp * 0.35f;
    float pz = st->bx * sa + st->bz * ca;

    float twinkle = 0.72f + 0.28f * sinf(time_s * 2.1f + st->phase * 3.0f);
    float r = st->r * twinkle;
    float g = st->g * twinkle;
    float b = st->b * twinkle;
    float s = st->size;

    /* Tiny camera-facing equilateral triangle per star (renders crisply on PICA200). */
    Pica3dVertex *v0 = &out[vcount++];
    v0->px = px + cu[0] * s;
    v0->py = py + cu[1] * s;
    v0->pz = pz + cu[2] * s;
    v0->nx = 0; v0->ny = 1; v0->nz = 0;
    v0->u = 0; v0->v = 0;
    v0->r = r; v0->g = g; v0->b = b; v0->a = 1.0f;

    Pica3dVertex *v1 = &out[vcount++];
    v1->px = px - cr[0] * (s * 0.866f) - cu[0] * (s * 0.5f);
    v1->py = py - cr[1] * (s * 0.866f) - cu[1] * (s * 0.5f);
    v1->pz = pz - cr[2] * (s * 0.866f) - cu[2] * (s * 0.5f);
    v1->nx = 0; v1->ny = 1; v1->nz = 0;
    v1->u = 0; v1->v = 0;
    v1->r = r; v1->g = g; v1->b = b; v1->a = 1.0f;

    Pica3dVertex *v2 = &out[vcount++];
    v2->px = px + cr[0] * (s * 0.866f) - cu[0] * (s * 0.5f);
    v2->py = py + cr[1] * (s * 0.866f) - cu[1] * (s * 0.5f);
    v2->pz = pz + cr[2] * (s * 0.866f) - cu[2] * (s * 0.5f);
    v2->nx = 0; v2->ny = 1; v2->nz = 0;
    v2->u = 0; v2->v = 0;
    v2->r = r; v2->g = g; v2->b = b; v2->a = 1.0f;
  }

  pica3d_commit_dynamic_vbo(e, geo_id, vcount, true);
  uint64_t t1 = osGetTime();
  g_compute_stats.active_spus = 1;
  g_compute_stats.last_ms = (float)(t1 - t0);
  g_compute_stats.last_verts = vcount;
  g_compute_stats.total_dispatches++;
  return count;
}

void pica3d_get_compute_stats(const Pica3dEngine *e, Pica3dComputeStats *out) {
  (void)e;
  if (out) *out = g_compute_stats;
}
