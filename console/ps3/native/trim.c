// trim.c: the PPU's side of trim.h. Keeps a copy of the places of the still
// parts in main memory, where the SPUs reach them, and hands out jobs.
#include "trim.h"
#include <malloc.h>
#include <stdlib.h>
#include <string.h>

_Static_assert(sizeof(trim_job) == 64 && sizeof(trim_view) == 160, "as the SPUs read them");

#define ROOM (4u * 1024 * 1024)          // of indices, a frame
#define ADDRESS WORK_ADDRESS

typedef struct extent { u16 reach, clusters; } extent;
typedef struct range { u32 from, to, stride, still; s16 (*place)[4]; } range;

static trim_view views[TRIM_VIEWS] __attribute__((aligned(128)));
static const pack_part *parts;
static u32 part_count, range_count, view_count, pass;
static range *ranges;
static s16 (**places)[4];                // of each part
static extent (*extents)[PACK_LEVELS];
static const u8 *source;                 // the indices, and
static const pack_cluster *clusters;     // what they come in
static u8 *lists;
static u32 lists_offset, lists_used, kept_before[TRIM_PASSES], kept[TRIM_PASSES];
static bool ready;

static int by_start(const void *a, const void *b) {
  u32 x = ((const range *)a)->from, y = ((const range *)b)->from;
  return x < y ? -1 : x > y;
}

bool trim_open(const pack_part *all, u32 count, u32 first, u32 still, const pack_material *materials, const pack_layout *layouts, u32 vertex_bytes) {
  parts = all + first;
  part_count = still;
  ranges = calloc(count, sizeof *ranges);
  places = calloc(still, sizeof *places);
  extents = calloc(still, sizeof *extents);
  if (!ranges || !places || !extents) return false;
  for (u32 i = 0; i < count; i++) {
    const pack_layout *l = &layouts[materials[all[i].material].layout];
    ranges[i] = (range){ all[i].vertices, vertex_bytes, l->stride, i - first < still, NULL };
  }
  qsort(ranges, count, sizeof *ranges, by_start);
  range_count = 0;
  for (u32 i = 0; i < count; i++) {      // parts may share their vertices
    if (range_count && ranges[i].from == ranges[range_count - 1].from) { ranges[range_count - 1].still |= ranges[i].still; continue; }
    if (range_count) ranges[range_count - 1].to = ranges[i].from;
    ranges[range_count++] = ranges[i];
  }
  u32 bytes = 0, n = 0;
  for (u32 i = 0; i < range_count; i++) if (ranges[i].still) ranges[n++] = ranges[i];
  range_count = n;
  for (u32 i = 0; i < range_count; i++) bytes += ((ranges[i].to - ranges[i].from) / ranges[i].stride * 8 + 15) & ~15u;
  u8 *memory = memalign(128, bytes);
  lists = gpu_main(ROOM * GPU_SLOTS, &lists_offset);
  if (!memory || !lists) {
    host_log("trim: no room for %u KiB of places", bytes >> 10);
    range_count = part_count = 0;
    return false;
  }
  for (u32 i = 0; i < range_count; i++) {
    ranges[i].place = (void *)memory;
    memory += ((ranges[i].to - ranges[i].from) / ranges[i].stride * 8 + 15) & ~15u;
  }
  for (u32 i = 0; i < still; i++) {
    u32 lo = 0, hi = range_count;
    while (hi - lo > 1) { u32 mid = (lo + hi) / 2; if (ranges[mid].from <= parts[i].vertices) lo = mid; else hi = mid; }
    places[i] = ranges[lo].place;
  }
  host_log("trim: %u KiB of places", bytes >> 10);
  return true;
}

// The place comes first in a vertex. A block may end inside one.
void trim_vertices(const u8 *data, u32 at, u32 bytes) {
  static u8 rest[8];
  static u32 rest_bytes, next;           // of the vertex the last block cut; the range to go on with
  static s16 *rest_to;
  if (!at) next = rest_bytes = 0;
  if (rest_bytes) {
    memcpy(rest + rest_bytes, data, 8 - rest_bytes);
    memcpy(rest_to, rest, 8);
    rest_bytes = 0;
  }
  for (u32 i = next; i < range_count && ranges[i].from < at + bytes; i++) {
    const range *r = &ranges[i];
    if (r->to <= at) { next = i + 1; continue; }
    u32 n = (r->to - r->from) / r->stride, k = at > r->from ? (at - r->from + r->stride - 1) / r->stride : 0;
    for (; k < n; k++) {
      u32 from = r->from + k * r->stride;
      if (from + 8 > at + bytes) {
        if (from < at + bytes) {
          rest_bytes = at + bytes - from;
          rest_to = r->place[k];
          memcpy(rest, data + from - at, rest_bytes);
        }
        break;
      }
      memcpy(r->place[k], data + from - at, 8);
    }
  }
}

void trim_ready(const u8 *indices, const pack_cluster *all) {
  source = indices;
  clusters = all;
  if (!range_count || !indices || !all) return;
  for (u32 i = 0; i < part_count; i++)
    for (int l = 0; l < PACK_LEVELS; l++) {
      u32 count = parts[i].level[l].count, reach = 0, n = 0;
      if (!count || parts[i].level[l].clusters == ~0u || count > TRIM_INDICES) continue;
      if (l && parts[i].level[l].first == parts[i].level[l - 1].first) { extents[i][l] = extents[i][l - 1]; continue; }
      const u16 *index = (const u16 *)indices + parts[i].level[l].first;
      for (u32 k = 0; k < count; k++) if (index[k] >= reach) reach = index[k] + 1u;
      for (u32 k = 0; k < count; n++) k += clusters[parts[i].level[l].clusters + n].count * 3u;
      if (reach <= TRIM_REACH && n <= TRIM_CLUSTERS) extents[i][l] = (extent){ (u16)reach, (u16)n };
    }
  work.views = ADDRESS(views);
  ready = true;
}
bool trim_running(void) { return ready && work_running(); }
u32 trim_index_offset(void) { return lists_offset + gpu.slot * ROOM; }
u32 trim_kept(int i) { return kept[i]; }

int trim_begin(const trim_view *v) {
  trim_view *to = &views[++view_count % TRIM_VIEWS];
  *to = *v;
  to->pass = pass++;
  return (int)to->pass;
}

u32 *trim_draw(u32 *p, u32 part, int level, bool two_sided) {
  const extent *e = &extents[part][level];
  u32 count = parts[part].level[level].count, bytes = (count * 2 + 127) & ~127u;
  trim_job *j = e->clusters && lists_used + bytes <= ROOM ? work_next(WORK_TRIM) : NULL;
  if (!j) return NULL;
  while ((uintptr_t)p & 15) *p++ = 0;
  u32 words = (5 + ((count + 255) >> 8) + 3) & ~3u;
  for (u32 i = 0; i < words; i += 4) { p[i] = 0; p[i + 1] = 0; p[i + 2] = 0; p[i + 3] = 0; }
  const pack_part *q = &parts[part];
  for (int i = 0; i < 3; i++) j->center[i] = q->center[i];
  j->unit = q->unit;
  j->places = ADDRESS(places[part]);
  j->indices = ADDRESS(source + q->level[level].first * 2);
  j->clusters = ADDRESS(clusters + q->level[level].clusters);
  j->out = ADDRESS(lists + gpu.slot * ROOM + lists_used);
  j->first = lists_used / 2;
  j->block = ADDRESS(p);
  j->count = count;
  j->reach = e->reach;
  j->cluster_count = e->clusters;
  j->words = (u16)words;
  j->view = (u16)view_count;
  j->two_sided = two_sided;
  lists_used += bytes;
  work_push(WORK_TRIM);
  return p + words;
}

void trim_finish(void) {
  lists_used = pass = 0;
  for (int i = 0; i < TRIM_PASSES; i++) {
    u32 n = 0;
    for (int k = 0; k < WORK_SPUS; k++) n += work_tallies[k].kept[i];
    kept[i] = n - kept_before[i];
    kept_before[i] = n;
  }
}
