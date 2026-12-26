// trace.c: the PPU's side of trace.h.
#include "trace.h"
#include <math.h>
#include <string.h>

_Static_assert(sizeof(trace_job) == 64 && sizeof(trace_frame) == 384, "as the SPUs read them");

static trace_frame frames[TRACE_FRAMES] __attribute__((aligned(128)));
static u32 left[GPU_SLOTS][TRACE_ROUNDS][32] __attribute__((aligned(128)));
static trace_scene scene;
static trace_frame *now;
static u32 serial, rounds, next;         // round pictures of this frame; the triangle to light next
static bool ready, lighting;
static u8 *sky, *pictures;
static u32 sky_offset, pictures_offset;
static float sky_exposure[TRACE_SIDES];
static gpu_texture texture[GPU_SLOTS][TRACE_ROUNDS], mirror[GPU_SLOTS][2];     // its colours, its depths
static u8 *mirrors[GPU_SLOTS][2];

enum { PICTURE = 65536 };                // bytes of a round one with its levels

bool trace_open(const trace_scene *s) {
  scene = *s;
  sky = gpu_shared(TRACE_SKY * TRACE_SKY * TRACE_SIDES * 4, 128, &sky_offset);
  pictures = gpu_main(PICTURE * TRACE_ROUNDS * GPU_SLOTS, &pictures_offset);
  const u32 size = TRACE_MIRROR_W * TRACE_MIRROR_H * 4;
  u32 mirrors_offset;
  u8 *all = gpu_main(size * 2 * GPU_SLOTS, &mirrors_offset);
  if (!sky || !pictures || !all) return false;
  for (u32 i = 0; i < 2 * GPU_SLOTS; i++) {
    gpu_texture *t = &mirror[i / 2][i % 2];
    gpu_texture_init(t, (i % 2 ? GCM_TEXTURE_FORMAT_X32_FLOAT : GCM_TEXTURE_FORMAT_A8R8G8B8) | GCM_TEXTURE_FORMAT_LIN | GCM_TEXTURE_FORMAT_NRM,
                     TRACE_MIRROR_W, TRACE_MIRROR_H, 1, TRACE_MIRROR_W * 4, GCM_LOCATION_CELL, mirrors_offset + i * size);
    t->min = t->mag = i % 2 ? GCM_TEXTURE_NEAREST : GCM_TEXTURE_LINEAR;
    mirrors[i / 2][i % 2] = all + i * size;
  }
  memset(sky, 0, TRACE_SKY * TRACE_SKY * TRACE_SIDES * 4);
  memset(pictures, 0, PICTURE * TRACE_ROUNDS * GPU_SLOTS);
  for (int i = 0; i < TRACE_SIDES; i++) sky_exposure[i] = 1;
  ready = true;
  host_log("trace: %u triangles", scene.count);
  return true;
}
bool trace_running(void) { return ready && work_running(); }

static bool differs(const float *a, const float *b, int n) {
  float most = 0, off = 0;
  for (int i = 0; i < n; i++) { most = fmaxf(most, fabsf(a[i])); off = fmaxf(off, fabsf(a[i] - b[i])); }
  return off > 0.01f * most;
}

void trace_begin(const scene_baked *b, const scene_view *view) {
  const float exposure = b->exposure;
  rounds = 0;
  if (!trace_running()) return;
  trace_frame *f = now = &frames[++serial % TRACE_FRAMES];
  f->scene = scene;
  memcpy(f->light, b->light, sizeof f->light + sizeof f->glare);
  memcpy(f->sun, view->sun, 12);
  memcpy(f->zenith, view->zenith, 12);
  f->sun[3] = b->glare[0] + b->glare[1] + b->glare[2] > 0;
  for (int i = 0; i < 4; i++) f->haze[i] = b->haze[i] * (i < 3 ? exposure : 1);
  f->gain[0] = exposure;
  for (int i = 0; i < TRACE_SIDES; i++) f->gain[1 + i] = exposure / sky_exposure[i];
  f->sky = WORK_ADDRESS(sky);
  f->serial = serial;
}

void trace_light(void) {
  static float light[36], towards[4], up[3];     // what the scene was last lit with
  if (!trace_running()) return;
  const trace_frame *f = now;
  // Once through all triangles whenever their light has moved on.
  if (!lighting && (differs(f->light[0], light, 36) || differs(f->zenith, up, 3) || (f->sun[3] > 0 && differs(f->sun, towards, 4)))) {
    memcpy(light, f->light, sizeof light);
    memcpy(towards, f->sun, sizeof towards);
    memcpy(up, f->zenith, sizeof up);
    lighting = true;
    next = 0;
  }
  if (lighting && work_left(WORK_LATER) < 32)
    for (int i = 0; i < 256 && next < scene.count; i++) {
      trace_job *j = work_next(WORK_LATER);
      if (!j) break;
      u32 count = scene.count - next < TRACE_BLOCK ? scene.count - next : TRACE_BLOCK;
      *j = (trace_job){ .kind = TRACE_LIGHT, .frame = WORK_ADDRESS(f), .serial = serial, .first = next, .count = count };
      next += count;
      work_push(WORK_LATER);
    }
  if (next == scene.count) lighting = false;
}

const gpu_texture *trace_round(const float *at, u32 size) {
  if (rounds == TRACE_ROUNDS || !trace_running()) return NULL;
  u32 n = rounds++, offset = (gpu.slot * TRACE_ROUNDS + n) * PICTURE, tiles = size / TRACE_TILE;
  u8 levels = 1;
  for (u32 s = size; s > TRACE_ROUND_LEAST; s /= 2) levels++;
  left[gpu.slot][n][0] = tiles * tiles;
  for (u32 i = 0; i < tiles * tiles; i++) {
    trace_job *j = work_next(WORK_RAYS);
    if (!j) return NULL;
    *j = (trace_job){ .kind = TRACE_ROUND, .frame = WORK_ADDRESS(now), .serial = serial, .out = WORK_ADDRESS(pictures + offset),
                      .left = WORK_ADDRESS(left[gpu.slot][n]), .at = { at[0], at[1], at[2] }, .size = (u16)size,
                      .x = (u16)(i % tiles * TRACE_TILE), .y = (u16)(i / tiles * TRACE_TILE) };
    work_push(WORK_RAYS);
  }
  gpu_texture *t = &texture[gpu.slot][n];
  gpu_texture_init(t, GCM_TEXTURE_FORMAT_W16_Z16_Y16_X16_FLOAT | GCM_TEXTURE_FORMAT_LIN | GCM_TEXTURE_FORMAT_NRM,
                   (u16)size, (u16)size, levels, size * 8, GCM_LOCATION_CELL, pictures_offset + offset);
  return t;
}

bool trace_mirror(const trace_view *v, float share, const gpu_texture **colors, const gpu_texture **depths) {
  if (!trace_running()) return false;
  now->wide = (u32)(TRACE_MIRROR_W * share + 1) / TRACE_STRIP_W * TRACE_STRIP_W;
  now->high = now->wide * TRACE_MIRROR_H / TRACE_MIRROR_W;
  memcpy(now->eye, v->eye, 12);
  memcpy(now->right, v->right, 12);
  memcpy(now->up, v->up, 12);
  memcpy(now->forward, v->forward, 12);
  memcpy(now->plane, v->plane, 16);
  // As the RSX has it: 1 far away, 0 at the near end.
  now->depth[0] = 0.5f + 0.5f * (v->far + v->near) / (v->far - v->near);
  now->depth[1] = -v->far * v->near / (v->far - v->near);
  now->colors = WORK_ADDRESS(mirrors[gpu.slot][0]);
  now->depths = WORK_ADDRESS(mirrors[gpu.slot][1]);
  for (u32 y = 0; y < now->high; y += TRACE_STRIP_H)
    for (u32 x = 0; x < now->wide; x += TRACE_STRIP_W) {
      trace_job *j = work_next(WORK_RAYS);
      if (!j) return false;
      *j = (trace_job){ .kind = TRACE_MIRROR, .frame = WORK_ADDRESS(now), .serial = serial, .x = (u16)x, .y = (u16)y };
      work_push(WORK_RAYS);
    }
  for (int i = 0; i < 2; i++) {
    mirror[gpu.slot][i].t.width = (u16)now->wide;
    mirror[gpu.slot][i].t.height = (u16)now->high;
  }
  *colors = &mirror[gpu.slot][0];
  *depths = &mirror[gpu.slot][1];
  return true;
}

u32 trace_sky(int side, float exposure) {
  sky_exposure[side] = exposure;
  return sky_offset + (u32)side * TRACE_SKY * 4;
}
