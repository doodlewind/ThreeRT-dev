// areas.c: see areas.h.
#include "areas.h"
#include <malloc.h>
#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/file.h>
#include <sys/thread.h>
#include <unistd.h>

enum { EMPTY, COMING, HERE };
typedef struct held {
  int area, state;
  u32 at, bytes;                       // in the room
  u32 used;                            // the last frame that drew it or wanted it
  int rank;                            // how far down the list of what is wanted, this frame
  bool dropped;                        // it is to go, for something nearer the top
  bool alone;                          // nothing else would be drawn there: without it there is a hole
  u8 *head;
  const areas_part *parts;
  const areas_texture *textures;
} held;
typedef struct seen { u32 key; u16 part, held, want; } seen;

u32 areas_drawn, areas_triangles, areas_missing;
static u32 by_file[AREAS_FILES];                // triangles, last frame
static u32 lost;                               // pieces that were alone, and had to go
static u32 holes;                              // where not even the last resort was there, over all frames
typedef struct source {
  s32 file;
  u32 count;
  areas_entry *entries;
  areas_material *materials;
  areas_layout *layouts;
  program_pair *programs;
  s16 *where;                          // a piece's index in `all`, or -1
} source;
static source files[AREAS_FILES];
static u8 *room;
static u32 room_offset, room_bytes, room_used;
static held all[AREAS_MOST_HELD];
static int held_count, order[AREAS_MOST_HELD];   // by place in the room
static scene_area wanted[AREAS_MOST_WANTED];
static int wanted_count;
static float tune_draws = 4096;              // for finding what the RSX trips over
static seen draws[4096];
static u32 draw_count, solid_count;

// One piece at a time goes to the thread and comes back.
#define QUEUE 32
static volatile int queue[QUEUE];                 // indices in `all`
static volatile u32 queue_in, queue_out;
static volatile bool failed;
static float fetch_ms, fetch_mib;
static u8 *stage;
#define STAGE (1u << 20)

static bool read_at(s32 file, u64 at, void *to, u32 bytes) {
  u64 got = 0;
  return sysLv2FsLSeek64(file, at, SEEK_SET, &got) == 0 && sysLv2FsRead(file, to, bytes, &got) == 0 && got == bytes;
}
static bool known(int area) { return area >= 0 && area < AREAS_FILES * AREAS_STEP && (u32)(area % AREAS_STEP) < files[area / AREAS_STEP].count; }
static const areas_entry *entry(int area) { return &files[area / AREAS_STEP].entries[area % AREAS_STEP]; }
static s16 *where(int area) { return &files[area / AREAS_STEP].where[area % AREAS_STEP]; }
static void fetch(void *unused) {
  (void)unused;
  for (;;) {
    if (queue_out == queue_in) { usleep(1000); continue; }
    host_sync();
    int i = queue[queue_out % QUEUE];
    held *h = &all[i];
    const areas_entry *e = entry(h->area);
    const s32 file = files[h->area / AREAS_STEP].file;
    u64 t = host_ticks(), at = (u64)e->block * AREAS_BLOCK;
    bool ok = read_at(file, at, h->head, e->head);
    at += (e->head + AREAS_BLOCK - 1) & ~(u64)(AREAS_BLOCK - 1);
    for (u32 done = 0; ok && done < e->video; done += STAGE) {
      u32 n = e->video - done < STAGE ? e->video - done : STAGE;
      ok = read_at(file, at + done, stage, n);
      if (ok) memcpy(room + h->at + done, stage, n);
    }
    failed = !ok;
    fetch_ms += (host_ms(host_ticks() - t) - fetch_ms) * 0.2f;
    fetch_mib += (float)e->video / 1048576;
    host_sync();
    h->state = HERE;
    host_sync();
    queue_out++;
  }
}

static bool open_one(source *s, const char *path, program_pair (*find)(const char *, const char *)) {
  areas_header h;
  if (sysLv2FsOpen(path, SYS_O_RDONLY, &s->file, 0, NULL, 0) != 0) return false;
  if (!read_at(s->file, 0, &h, sizeof h) || h.magic != AREAS_MAGIC || h.areas > AREAS_STEP) { host_log("areas: %s is not one of ours", path); return false; }
  s->entries = memalign(128, h.areas * sizeof *s->entries);
  s->materials = memalign(128, h.materials * sizeof *s->materials);
  s->layouts = memalign(128, h.layouts * sizeof *s->layouts);
  s->programs = calloc(h.materials, sizeof *s->programs);
  s->where = malloc(h.areas * sizeof *s->where);
  if (!s->entries || !s->materials || !s->layouts || !s->programs || !s->where) return false;
  if (!read_at(s->file, h.directory_at, s->entries, h.areas * sizeof *s->entries)
      || !read_at(s->file, h.materials_at, s->materials, h.materials * sizeof *s->materials)
      || !read_at(s->file, h.layouts_at, s->layouts, h.layouts * sizeof *s->layouts)) { host_log("areas: the tables of %s are short", path); return false; }
  // A file that is still on its way has its tables and its first pieces. The others are as if there were none.
  sysFSStat stat = { 0 };
  u32 absent = 0;
  sysLv2FsFStat(s->file, &stat);
  for (u32 i = 0; i < h.areas; i++) {
    areas_entry *e = &s->entries[i];
    s->where[i] = -1;
    if (!e->head || (u64)e->block * AREAS_BLOCK + ((e->head + AREAS_BLOCK - 1) & ~(AREAS_BLOCK - 1)) + e->video <= (u64)stat.st_size) continue;
    e->head = e->parts = 0;
    absent++;
  }
  if (absent) host_log("areas: %u pieces of %s are not there yet", absent, path);
  for (u32 i = 0; i < h.materials; i++) {
    const areas_material *m = &s->materials[i];
    s->programs[i] = find(m->vertex, m->fragment);
    if (!s->programs[i].v || !s->programs[i].f) { host_log("areas: no program %.16s, %.16s", m->vertex, m->fragment); return false; }
  }
  s->count = h.areas;
  host_log("areas: %u pieces in %s", h.areas, path);
  return true;
}
bool areas_open(const char *directory, u32 bytes, program_pair (*find)(const char *, const char *)) {
  int opened = 0;
  for (int i = 0; i < AREAS_FILES; i++) {
    char path[192];
    snprintf(path, sizeof path, "%s/areas%d.pak", directory, i);
    opened += open_one(&files[i], path, find);
  }
  if (!opened) return false;
  host_tune_add("areas", &tune_draws);
  stage = memalign(1 << 16, STAGE);
  room_bytes = bytes & ~0xffffu;
  room = gpu_vram(room_bytes, 65536, &room_offset);
  sys_ppu_thread_t thread;
  if (!stage || !room || sysThreadCreate(&thread, fetch, NULL, 1300, 64 * 1024, 0, "areas") != 0) return false;
  host_log("areas: %u MiB to hold them in", room_bytes >> 20);
  return true;
}

void areas_want(const scene_area *list, int count) {
  if (count > AREAS_MOST_WANTED) count = AREAS_MOST_WANTED;
  memcpy(wanted, list, (size_t)count * sizeof *list);
  wanted_count = count;
}

static void give_up(int i) {
  held *h = &all[i];
  int k = 0;
  while (order[k] != i) k++;
  memmove(&order[k], &order[k + 1], (size_t)(held_count - k - 1) * sizeof *order);
  held_count--;
  room_used -= h->bytes;
  *where(h->area) = -1;
  free(h->head);
  h->head = NULL;
  h->state = EMPTY;
}
// The stretch that is being cleared for a piece no gap was wide enough for.
static struct { int area; u32 at, bytes; } plan = { -1, 0, 0 };
#define LARGE (1u << 20)
#define FP_DISCARDS 0x80u
static u32 end_of(const held *h) { return h->at + h->bytes; }
static bool gone(const held *h) { return h->state == HERE && gpu.frame - h->used > GPU_SLOTS + 1; }
// What stands in last is small, many, and stays: strewn over the room it would leave no stretch for a large one. It has
// the high end for itself, from the moment one is asked for.
#define SHELF (16u << 20)
static u32 shelf;
static bool shelved;                         // the one a place is looked for now
static u32 lowest(void) { return shelved ? room_bytes - shelf : 0; }
static u32 highest(void) { return shelved ? room_bytes : room_bytes - shelf; }
// The narrowest gap that is wide enough, and which place in the order it has. Large ones stand at the low end, so
// that small ones do not cut up the room.
static bool gap(int area, u32 bytes, u32 *at, int *place) {
  u32 best = ~0u;
  for (int k = 0; k <= held_count; k++) {
    u32 from = k ? end_of(&all[order[k - 1]]) : 0, to = k < held_count ? all[order[k]].at : room_bytes;
    if (from < lowest()) from = lowest();
    if (to > highest()) to = highest();
    if (to <= from) continue;
    if (plan.area >= 0 && plan.area != area && from < plan.at + plan.bytes && to > plan.at) {
      // The wider side of what is left beside the stretch.
      u32 low = plan.at > from ? plan.at - from : 0, high = to > plan.at + plan.bytes ? to - plan.at - plan.bytes : 0;
      if (low >= high) to = from + low; else from = to - high;  // may be nothing
    }
    if (to - from < bytes || to - from >= best) continue;
    best = to - from;
    *at = bytes >= LARGE ? from : to - bytes;
    *place = k;
  }
  return best != ~0u;
}
// Finds the stretch whose pieces are worth the least, and lets go of those.
enum { NEVER, LATER, NOW };
static int clear_for(int area, u32 bytes, int rank) {
  float least = 1e30f;
  int first = -1, count = 0;
  for (int k = 0; k <= held_count; k++) {
    u32 from = k ? end_of(&all[order[k - 1]]) : 0;
    if (from < lowest()) from = lowest();
    if (from + bytes > highest()) break;
    if (k < held_count && end_of(&all[order[k]]) <= from) continue;
    float cost = 0;
    int j = k;
    for (; j < held_count && all[order[j]].at < from + bytes && cost < least; j++) {
      const held *h = &all[order[j]];
      if (h->state != HERE) break;
      bool idle = gpu.frame - h->used > 2 || h->dropped;
      if (!idle && h->rank <= rank + 8) break;
      // Those nobody wants cost next to nothing, the longer ago the less.
      // A hole costs more than any size: what is alone is often small.
      cost += idle ? (float)h->bytes / (float)(gpu.frame - h->used + 64) : (float)h->bytes * (1 + 400.0f / (float)(h->rank + 1)) + (h->alone ? 1e9f : 0);
    }
    if (j < held_count && all[order[j]].at < from + bytes) continue;
    if (cost < least) { least = cost; first = k; count = j - k; }
  }
  if (first < 0) return NEVER;
  plan.area = area;
  plan.at = first ? end_of(&all[order[first - 1]]) : 0;
  if (plan.at < lowest()) plan.at = lowest();
  plan.bytes = bytes;
  // Those no picture has any more go at once, which is all of them most of the time.
  int left = 0;
  for (int k = count - 1; k >= 0; k--) {
    int i = order[first + k];
    lost += all[i].alone && gpu.frame - all[i].used <= 2;
    all[i].dropped = true;
    if (gone(&all[i])) give_up(i); else left++;
  }
  return left ? LATER : NOW;
}
// Once no picture has them any more. Those of a plan that was given up go too: they are not drawn, and would never come back.
static void clear_step(void) {
  for (int k = 0; k < held_count;) {
    if (all[order[k]].dropped && gone(&all[order[k]])) give_up(order[k]);
    else k++;
  }
}
static bool searched;
static int search_from;
// Whether `area` is on its way now, will be, or finds no room.
static int hold(int area, int rank) {
  const areas_entry *e = entry(area);
  u32 bytes = (e->video + 4095) & ~4095u, at;
  int place;
  if (bytes > room_bytes) return NEVER;
  if (held_count == AREAS_MOST_HELD) {
    int oldest = -1;
    for (int k = 0; k < held_count; k++) if (gone(&all[order[k]]) && (oldest < 0 || all[order[k]].used < all[oldest].used)) oldest = order[k];
    if (oldest < 0) return NEVER;
    give_up(oldest);
  }
  if (!gap(area, bytes, &at, &place)) {
    if (plan.area >= 0) return LATER;
    // The search goes through all that is held: one a frame, and those that found nothing wait for their turn again.
    if (searched || rank < search_from) return LATER;
    searched = true;
    search_from = rank + 1;
    int when = clear_for(area, bytes, rank);
    if (when != NEVER) search_from = 0;
    if (when != NOW || !gap(area, bytes, &at, &place)) return when;
  }
  if (plan.area == area) plan.area = -1;
  int i = 0;
  while (all[i].state != EMPTY) i++;
  held *h = &all[i];
  *h = (held){ .area = area, .state = COMING, .at = at, .bytes = bytes, .used = gpu.frame, .rank = rank, .head = memalign(128, e->head + 128) };
  if (!h->head) { h->state = EMPTY; return NEVER; }
  h->parts = (const areas_part *)h->head;
  h->textures = (const areas_texture *)(h->head + e->parts * sizeof(areas_part));
  memmove(&order[place + 1], &order[place], (size_t)(held_count - place) * sizeof *order);
  order[place] = i;
  held_count++;
  room_used += bytes;
  *where(area) = (s16)i;
  queue[queue_in % QUEUE] = i;
  host_sync();
  queue_in++;
  return NOW;
}
static void bind(int unit, const held *h, const areas_texture *p);
static held *find_held(float number) {
  int area = (int)number;
  return known(area) && *where(area) >= 0 ? &all[*where(area)] : NULL;
}
static const held *ready(float area) {
  const held *h = find_held(area);
  return h && h->state == HERE && !h->dropped ? h : NULL;
}
// It is wanted in this frame, as the number `rank` of all.
static void keep(held *h, int rank, bool alone) {
  if (!h || h->dropped) return;
  h->alone = alone || (h->used == gpu.frame && h->alone);
  if (h->used != gpu.frame || rank < h->rank) h->rank = rank;
  h->used = gpu.frame;
}
void areas_step(void) {
  if (!room) return;
  if (failed) { host_log("areas: a piece could not be read"); failed = false; }
  for (int i = 0; i < wanted_count; i++) {
    held *h = find_held(wanted[i].area);
    held *other = find_held(wanted[i].instead);
    const bool drawn = wanted[i].hidden <= 0, stands = ready(wanted[i].instead) || ready(wanted[i].last - 1);
    keep(h, i, drawn && !stands);
    keep(find_held(wanted[i].last - 1), i, true);
    if (h && h->state == HERE && !h->dropped) continue;
    keep(other, i, drawn && !ready(wanted[i].last - 1));
  }
  static struct { int area; const held *from; } units[16];
  for (int i = 0; i < wanted_count; i++) {
    int unit = (int)wanted[i].unit - 1;
    if (unit < 0 || unit > 15) continue;
    held *h = find_held(wanted[i].area);
    if (h && h->state == HERE) { units[unit].area = h->area; units[unit].from = h; }
    else if (units[unit].from && (units[unit].from->area != units[unit].area || units[unit].from->state != HERE)) units[unit].from = NULL;
    if (units[unit].from) { ((held *)units[unit].from)->used = gpu.frame; bind(unit, units[unit].from, units[unit].from->textures); }
  }
  areas_missing = 0;
  clear_step();
  bool planned = false;
  searched = false;
  for (int i = 0; i < wanted_count; i++) {
    int area = (int)wanted[i].area;
    if (!known(area) || !entry(area)->head) continue;
    planned |= area == plan.area;
    if (*where(area) >= 0) continue;
    shelved = (int)wanted[i].last - 1 == area;
    if (shelved && room_bytes > 4 * SHELF) shelf = SHELF;
    // One that finds no room is not missing: nobody should wait for it.
    if (queue_in - queue_out >= QUEUE - 1 || hold(area, i) != NEVER) areas_missing += wanted[i].hidden <= 0;
  }
  if (!searched) search_from = 0;
  // The car has gone on, and nobody wants that one any more.
  if (!planned && plan.area >= 0) plan.area = -1;
}

static bool within(const areas_seen *v, const float *c, const float *half, const float *at) {
  for (int i = 0; i < v->planes; i++) {
    const float *p = v->plane[i];
    float d = p[0] * (c[0] + at[0]) + p[1] * (c[1] + at[1]) + p[2] * (c[2] + at[2]) + p[3];
    if (d < -(fabsf(p[0]) * half[0] + fabsf(p[1]) * half[1] + fabsf(p[2]) * half[2])) return false;
  }
  return true;
}
static int by_key(const void *a, const void *b) {
  u32 x = ((const seen *)a)->key, y = ((const seen *)b)->key;
  return x < y ? -1 : x > y;
}
void areas_gather(const areas_seen *v) {
  draw_count = solid_count = areas_drawn = areas_triangles = 0;
  memset(by_file, 0, sizeof by_file);
  if (!room) return;
  for (int w = 0; w < wanted_count; w++) {
    const scene_area *a = &wanted[w];
    if (a->hidden > 0) continue;
    const held *h = ready(a->area);
    if (!h) h = ready(a->instead);
    if (!h) h = ready(a->last - 1);
    if (!h && (!known((int)a->area) || !entry((int)a->area)->head)) continue;
    const areas_entry *e = entry(h ? h->area : (int)a->area);
    float c[3], half[3];
    for (int k = 0; k < 3; k++) { c[k] = (e->low[k] + e->high[k]) * 0.5f; half[k] = (e->high[k] - e->low[k]) * 0.5f; }
    if (!within(v, c, half, a->at)) continue;
    if (!h) { holes += a->last > 0; continue; }
    const source *f = &files[h->area / AREAS_STEP];
    for (u32 i = 0; i < e->parts && draw_count < 4096; i++) {
      const areas_part *p = &h->parts[i];
      if (!within(v, p->center, p->half, a->at)) continue;
      float d = 0;
      for (int k = 0; k < 3; k++) {
        float out = fabsf(v->eye[k] - p->center[k] - a->at[k]) - p->half[k];
        if (out > 0) d += out * out;
      }
      u32 flags = f->materials[p->material].flags, group = flags & PACK_SKY ? 2 : flags & (PACK_BLEND | PACK_ADD) ? 3 : flags & PACK_ALPHA_TEST ? 1 : 0;
      union { float f; u32 u; } far = { sqrtf(d) + 1 };
      // Steps of a quarter of an octave, by material inside a step.
      u32 key = far.u >> 21;
      if (group == 3) key = 0x3ff - (key & 0x3ff);
      if (group == 2) key = (u32)w;                // skies cover each other in the order they are asked for
      draws[draw_count++] = (seen){ group << 28 | (key & 0x3ff) << 12 | ((u32)(f - files) << 9) | (p->material & 0x1ff), (u16)i, (u16)(h - all), (u16)w };
      solid_count += group < 3;
      by_file[f - files] += p->count / 3;
    }
  }
  qsort(draws, draw_count, sizeof *draws, by_key);
}
static void bind(int unit, const held *h, const areas_texture *p) {
  gpu_texture t;
  gpu_texture_init(&t, p->format, p->width, p->height, p->mips, p->pitch, GCM_LOCATION_RSX, room_offset + h->at + p->offset);
  if (p->dimension == 3) { t.t.dimension = GCM_TEXTURE_DIMS_3D; t.t.depth = p->depth; }
  if (p->dimension == 6) t.t.cubemap = GCM_TRUE;
  if (p->wrap & 1) t.wrap_u = GCM_TEXTURE_REPEAT;
  if (p->wrap & 2) t.wrap_v = GCM_TEXTURE_REPEAT;
  t.aniso = p->aniso;
  t.gamma = p->gamma;
  gpu_bind_texture(unit, &t);
}
void areas_draw(bool blended) {
  gcmContextData *g = gpu.list;
  const areas_material *material = NULL;
  const program_pair *q = NULL;
  int from = -1, texture[4] = { -1, -1, -1, -1 };
  u32 mask = 0;
  const areas_layout *l = NULL;
  if (draw_count > (u32)tune_draws) draw_count = (u32)tune_draws;
  if (solid_count > draw_count) solid_count = draw_count;
  for (u32 i = blended ? solid_count : 0, end = blended ? draw_count : solid_count; i < end; i++) {
    const seen *s = &draws[i];
    const held *h = &all[s->held];
    const areas_part *p = &h->parts[s->part];
    if (g->current + 400 > g->end) { host_log("areas: the frame's list is full"); break; }
    const source *f = &files[h->area / AREAS_STEP];
    if (material != &f->materials[p->material]) {
      const areas_material *m = material = &f->materials[p->material];
      q = &f->programs[p->material];
      gpu_use(q->v, q->f);
      mask = q->v->vp->input_mask;
      l = &f->layouts[m->layout];
      gpu_attributes_off(0xffffu & ~mask);
      for (u32 k = 0; k < l->count; k++)
        if (mask >> l->attribute[k].index & 1) gpu_attribute_format(l->attribute[k].index, (u8)l->stride, l->attribute[k].size, l->attribute[k].type);
      rsxSetCullFaceEnable(g, m->flags & PACK_TWO_SIDED ? GCM_FALSE : GCM_TRUE);
      const bool fringe = m->flags & AREAS_FRINGE, blend = fringe || m->flags & (PACK_BLEND | PACK_ADD);
      rsxSetBlendEnable(g, blend);
      if (blend) rsxSetBlendFunc(g, m->flags & (PACK_ADD | PACK_PREMULTIPLIED) ? GCM_ONE : GCM_SRC_ALPHA,
                                 m->flags & PACK_ADD ? GCM_ONE : GCM_ONE_MINUS_SRC_ALPHA, GCM_ZERO, GCM_ONE);
      rsxSetDepthWriteEnable(g, m->flags & PACK_NO_DEPTH_WRITE ? GCM_FALSE : GCM_TRUE);
      // A program that discards by itself has another use for its alpha.
      const bool test = m->flags & PACK_ALPHA_TEST && !(q->f->fp->fp_control & FP_DISCARDS);
      rsxSetAlphaTestEnable(g, test ? GCM_TRUE : GCM_FALSE);
      if (test) rsxSetAlphaFunc(g, GCM_GEQUAL, fringe ? 48 : 128);
      rsxSetPolygonOffset(g, -1.0f, -4.0f);
      rsxSetPolygonOffsetFillEnable(g, m->flags & PACK_OFFSET ? GCM_TRUE : GCM_FALSE);
    }
    if (from != s->held) {
      from = s->held;
      for (int k = 0; k < 4; k++) texture[k] = -1;
      gpu_index_buffer(room_offset + h->at, GCM_LOCATION_RSX);
    }
    for (int k = 0; k < 4; k++) {
      if (p->texture[k] < 0 || p->texture[k] == texture[k] || !(q->f->samplers >> k & 1)) continue;
      texture[k] = p->texture[k];
      bind(k, h, &h->textures[texture[k]]);
    }
    const float *at = wanted[s->want].at;
    const float place[4] = { p->origin[0] + at[0], p->origin[1] + at[1], p->origin[2] + at[2], p->unit };
    gpu_draw_constants(0, 1, place);
    gpu_draw_constants(4, 2, p->value[0]);
    u32 *c = g->current;
    for (u32 k = 0; k < l->count; k++)
      if (mask >> l->attribute[k].index & 1) c = gpu_emit_attribute(c, l->attribute[k].index, room_offset + h->at + p->vertices + l->attribute[k].offset, GCM_LOCATION_RSX);
    c = gpu_emit_invalidate(c);
    g->current = gpu_emit_indexed(c, p->indices, p->count);
    areas_drawn++;
    areas_triangles += p->count / 3;
  }
}
int areas_status(char *to, size_t bytes) {
  const u32 *n = by_file;
  return snprintf(to, bytes, "{\"held\":%d,\"missing\":%u,\"used\":%u,\"room\":%u,\"draws\":%u,\"triangles\":%u,\"fetch\":%.0f,\"read\":%.0f,\"holes\":%u,\"lost\":%u,\"wanted\":%d,"
                  "\"files\":[%u,%u,%u,%u,%u,%u,%u,%u]}",
                  held_count, areas_missing, room_used >> 20, room_bytes >> 20, areas_drawn, areas_triangles, (double)fetch_ms, (double)fetch_mib, holes, lost, wanted_count,
                  n[0], n[1], n[2], n[3], n[4], n[5], n[6], n[7]);
}
