// trim.c: the PPU's side of trim.h: hands out jobs.
#include "trim.h"
#include "streams.h"
#include <malloc.h>
#include <stdlib.h>
#include <string.h>

_Static_assert(sizeof(trim_job) == 64 && sizeof(trim_view) == 160, "as the SPUs read them");

#define ROOM (4u * 1024 * 1024)          // of indices, a frame
#define ADDRESS WORK_ADDRESS

typedef struct extent { u16 reach, clusters; } extent;

static trim_view views[TRIM_VIEWS] __attribute__((aligned(128)));
static const pack_part *parts;
static u32 part_first, part_count, view_count, pass;
static extent (*extents)[PACK_LEVELS];
static const u8 *source;                 // the indices, and
static const pack_cluster *clusters;     // what they come in
static u8 *lists;
static u32 lists_offset, lists_used, kept_before[TRIM_PASSES], kept[TRIM_PASSES];
static bool ready;

void trim_open(const pack_part *all, u32 first, u32 still, const u8 *indices, const pack_cluster *every) {
  parts = all + first;
  part_first = first;
  part_count = still;
  source = indices;
  clusters = every;
  if (!still || !indices || !every) return;
  extents = calloc(still, sizeof *extents);
  lists = gpu_main(ROOM * GPU_SLOTS, &lists_offset);
  if (!extents || !lists) { host_log("trim: no room"); return; }
  for (u32 i = 0; i < part_count; i++)
    for (int l = 0; l < PACK_LEVELS; l++) {
      u32 count = parts[i].level[l].count, reach = 0, n = 0;
      if (!count || !streams[first + i].places || parts[i].level[l].clusters == ~0u || count > TRIM_INDICES) continue;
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
  for (int i = 0; i < 3; i++) j->center[i] = q->origin[i];
  j->unit = q->unit;
  j->places = ADDRESS(streams[part_first + part].places);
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
