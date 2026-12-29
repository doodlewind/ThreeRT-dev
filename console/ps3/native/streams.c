// streams.c: see streams.h.
#include "streams.h"
#include <malloc.h>
#include <stdlib.h>
#include <string.h>

typedef struct range { u32 from, to, stride, still, place, rest, main; } range;
// Bytes of video memory that stay free.
enum { SPARE = 10 << 20 };

stream *streams;

static int by_start(const void *a, const void *b) {
  u32 x = ((const range *)a)->from, y = ((const range *)b)->from;
  return x < y ? -1 : x > y;
}

bool streams_read(FILE *f, u32 bytes, const pack_part *parts, u32 count, u32 first, u32 still,
                  const pack_material *materials, const pack_layout *layouts, void (*read)(u32 bytes)) {
  enum { WINDOW = 1 << 20, STAGE = 1 << 16 };
  range *ranges = calloc(count + 1, sizeof *ranges);
  streams = calloc(count, sizeof *streams);
  u8 *window = memalign(128, WINDOW), *stage = memalign(128, STAGE);
  if (!ranges || !streams || !window || !stage) return false;
  for (u32 i = 0; i < count; i++)
    ranges[i] = (range){ .from = parts[i].vertices, .stride = layouts[materials[parts[i].material].layout].stride, .still = i - first < still };
  qsort(ranges, count, sizeof *ranges, by_start);
  // Parts may share their vertices, or begin among those of another.
  u32 n = 0;
  for (u32 i = 0; i < count; i++) {
    if (n && ranges[i].from == ranges[n - 1].from) { ranges[n - 1].still &= ranges[i].still; continue; }
    ranges[n++] = ranges[i];
  }
  u32 places = 0, rest = 0, moving = 0;
  for (u32 i = 0; i < n; i++) {
    range *r = &ranges[i];
    r->to = i + 1 < n ? ranges[i + 1].from : bytes;
    u32 many = (r->to - r->from) / r->stride;
    r->place = places;
    r->rest = rest;
    // An even number of places, so that the SPUs can fetch any. A part that
    // begins among the vertices of another begins at an even one.
    if (r->still) { places += (many * STREAM_PLACE + 15) & ~15u; rest += many * (r->stride - STREAM_PLACE); }
  }
  for (u32 i = 0; i < n; i++) {
    range *r = &ranges[i];
    if (r->still) continue;
    const u32 size = (r->to - r->from + 15) & ~15u, from = (rest + 15) & ~15u;
    r->main = from + size + SPARE > gpu.vram_free;
    r->rest = r->main ? moving : from;
    if (r->main) moving += size; else rest = from + size;
  }
  u32 place_offset = 0, rest_offset = 0, moving_offset = 0;
  u8 *place_at = places ? gpu_main(places, &place_offset) : NULL, *rest_at = gpu_vram(rest + 128, 128, &rest_offset), *moving_at = moving ? gpu_main(moving, &moving_offset) : NULL;
  if ((places && !place_at) || !rest_at || (moving && !moving_at)) return false;
  for (u32 i = 0; i < count; i++) {
    u32 lo = 0, hi = n;
    while (hi - lo > 1) { u32 mid = (lo + hi) / 2; if (ranges[mid].from <= parts[i].vertices) lo = mid; else hi = mid; }
    const range *r = &ranges[lo];
    streams[i] = (stream){ r->still ? (void *)(place_at + r->place) : NULL, place_offset + r->place, (r->main ? moving_offset : rest_offset) + r->rest,
                           r->main ? GCM_LOCATION_CELL : GCM_LOCATION_RSX };
  }

  // The window holds what is in the file from `at` to `end`.
  u32 at = 0, end = 0;
  for (u32 i = 0; i < n; i++) {
    const range *r = &ranges[i];
    const u32 keep = r->stride - STREAM_PLACE;
    u32 step = r->still ? (keep ? STAGE / keep : WINDOW / r->stride) * r->stride : STAGE, k = 0;
    if (step > WINDOW / 2) step = WINDOW / 2 / r->stride * r->stride;
    for (u32 from = r->from; from < r->to;) {
      u32 size = r->to - from < step ? r->to - from : step;
      if (from + size > end) {
        memmove(window, window + (from - at), end - from);
        at = from;
        u32 have = end - from, more = bytes - end < WINDOW - have ? bytes - end : WINDOW - have;
        if (fread(window + have, 1, more, f) != more) { host_log("streams: short read"); return false; }
        end += more;
        read(more);
      }
      const u8 *data = window + (from - at);
      if (r->still) {
        u32 many = size / r->stride;
        for (u32 j = 0; j < many; j++, data += r->stride) {
          memcpy(place_at + r->place + (k + j) * STREAM_PLACE, data, STREAM_PLACE);
          memcpy(stage + j * keep, data + STREAM_PLACE, keep);
        }
        memcpy(rest_at + r->rest + k * keep, stage, many * keep);
        k += many;
      } else memcpy((r->main ? moving_at : rest_at) + r->rest + (from - r->from), data, size);
      from += size;
    }
  }
  host_sync();
  host_log("streams: %u KiB of places and %u of what moves in main memory, %u KiB in video memory", places >> 10, moving >> 10, rest >> 10);
  free(stage);
  free(window);
  free(ranges);
  return true;
}
