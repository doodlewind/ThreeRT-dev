// streams.h: where vertices are. Of the still parts the place of each, its first
// eight bytes, is in main memory alone: the SPUs read it there (trim.h), and so
// does the RSX. The rest of them, and all of the parts that move, are in video
// memory, which is the smaller of the two for a large scene.
#ifndef THREERT_STREAMS_H
#define THREERT_STREAMS_H
#include <stdio.h>
#include "gpu.h"
#include "pack.h"

enum { STREAM_PLACE = 8 };               // bytes
typedef struct stream {
  s16 (*places)[4];                      // of a still part, else NULL
  u32 place, rest;                       // for the RSX: in main memory, and in video memory
} stream;
extern stream *streams;                  // of each part of the pack

// Reads the vertices of a pack from where `f` stands, `bytes` of them. Parts
// `first` to `first + still` of `count` stand where the pack has them.
bool streams_read(FILE *f, u32 bytes, const pack_part *parts, u32 count, u32 first, u32 still,
                  const pack_material *materials, const pack_layout *layouts, void (*read)(u32 bytes));
#endif
