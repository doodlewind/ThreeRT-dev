// areas.h: worlds that do not fit into memory at once. areas0.pak to areas7.pak
// have them in pieces, each with its own meshes and pictures. The app says every frame which
// it wants, the first ones most; a thread fetches them into video memory while
// the game goes on, and what nobody wants gives its place up.
#ifndef THREERT_AREAS_H
#define THREERT_AREAS_H
#include "gpu.h"
#include "pack.h"

#define AREAS_MAGIC 0x41524541u  // AREA
#define AREAS_BLOCK 4096u        // the pieces begin on multiples of this
#define AREAS_FILES 8            // piece i of file n is number n * AREAS_STEP + i
#define AREAS_STEP 8192
enum { AREAS_MOST_WANTED = 2048, AREAS_MOST_HELD = 2048 };

// A material's flag beside PACK_*: leaves whose edges blend with what was drawn before them. They write their depth.
enum { AREAS_FRINGE = 1u << 16 };
// The file: this, then the tables it names, then the pieces.
typedef struct areas_header { uint32_t magic, areas, materials, layouts, directory_at, materials_at, layouts_at, pad; } areas_header;
typedef struct areas_attribute { uint8_t index, offset, size, type; } areas_attribute;
typedef struct areas_layout { uint32_t count, stride; areas_attribute attribute[12]; } areas_layout;
typedef struct areas_material {
  char vertex[16], fragment[16];
  uint32_t flags, layout;              // PACK_*
} areas_material;
// `block` is where it is in the file, in AREAS_BLOCKs: first `head` bytes for the
// CPU, its parts and then its textures, then `video` bytes for the RSX.
typedef struct areas_entry { uint32_t block, head, video, parts, textures, pad; float low[3], high[3]; } areas_entry;
// Offsets are into the video bytes.
// Dimension 2, 3, or 6 for the faces of a cube, each from a multiple of 128 on.
typedef struct areas_texture { uint8_t format, mips, wrap, aniso, gamma, dimension, depth, pad; uint16_t width, height; uint32_t offset, pitch; } areas_texture;
typedef struct areas_part {
  float origin[3], unit;               // places are origin + int16 * unit
  float center[3], half[3];            // the box around it
  float value[2][4];                   // the material's, in o[4] and o[5]
  uint32_t material, vertices, indices, count;
  int16_t texture[4];                  // of the piece, for units 0 to 3; -1 for none
} areas_part;

// One the app wants, over there. While it is not in memory, `instead` stands in
// for it if that one is. Hidden: fetch it, but do not draw it. With a `unit` over 0
// its first texture is bound to unit - 1 for the frame, for whatever else is drawn;
// until it is there, what was bound last stays.
// `last` less one is what stands in when neither is there, 0 for none: something small that is always kept.
typedef struct scene_area { float area, instead, at[3], hidden, unit, last; } scene_area;

typedef struct program_pair { const gpu_vertex_program *v; gpu_fragment_program *f; } program_pair;
// `room` bytes of video memory are theirs. False without a file.
bool areas_open(const char *directory, u32 room, program_pair (*find)(const char *vertex, const char *fragment));
void areas_want(const scene_area *list, int count);
// Before a frame's drawing: takes what has arrived, asks for more.
void areas_step(void);
// Parts that the planes do not leave out: near ones first, then what PACK_SKY is
// on, then those that blend, from the back.
typedef struct areas_seen { const float (*plane)[4]; int planes; const float *eye; } areas_seen;
void areas_gather(const areas_seen *from);
void areas_draw(bool blended);
extern u32 areas_drawn, areas_triangles, areas_missing;
int areas_status(char *to, size_t bytes);
#endif
