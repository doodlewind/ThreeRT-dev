// streams.h: where vertices are. Of the still parts the place of each, its first
// eight bytes, is in main memory alone: the SPUs read it there (trim.h), and so
// does the RSX. The rest of them is in video memory, and so are the parts that move
// as far as there is room. A large scene fills that first: then they are in main memory.
#ifndef THREERT_STREAMS_H
#define THREERT_STREAMS_H
#include <stdio.h>
#include "gpu.h"
#include "pack.h"

enum { STREAM_PLACE = 8 };               // bytes
typedef struct stream {
  s16 (*places)[4];                      // of a still part, else NULL
  u32 place, rest;                       // for the RSX: in main memory, and in `where`
  u8 where;                              // GCM_LOCATION_RSX or GCM_LOCATION_CELL
} stream;
extern stream *streams;                  // of each part of the pack

// Reads the vertices of a pack from where `f` stands, `bytes` of them. Parts
// `first` to `first + still` of `count` stand where the pack has them.
bool streams_read(FILE *f, u32 bytes, const pack_part *parts, u32 count, u32 first, u32 still,
                  const pack_material *materials, const pack_layout *layouts, void (*read)(u32 bytes));
#endif
