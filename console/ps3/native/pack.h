// pack.h: the scene file tools/scenepack.py writes and scene.c reads. Big-endian,
// every section on a 64 KiB boundary so it streams straight to its place.
#ifndef THREERT_PACK_H
#define THREERT_PACK_H
#include <stdint.h>

#define PACK_MAGIC 0x52504b3bu   // RPK;
enum {
  PACK_TEXTURES = 0x54455853,   // TEXS pack_texture[]
  PACK_TEXELS = 0x5445584c,     // TEXL, video memory
  PACK_MATERIALS = 0x4d415453,  // MATS pack_material[]
  PACK_LAYOUTS = 0x4c41594f,    // LAYO pack_layout[]
  PACK_MODELS = 0x4d4f444c,     // MODL pack_model[]
  PACK_PARTS = 0x50415254,      // PART pack_part[]
  PACK_VERTICES = 0x56455254,   // VERT, video memory
  PACK_INDICES = 0x494e4458,    // INDX uint16, main memory the RSX can read
  PACK_CLUSTERS = 0x434c5553,   // CLUS pack_cluster[]
  PACK_CELLS = 0x43454c4c,      // CELL pack_cells, then bitmaps
  PACK_GROUPS = 0x47525053,     // GRPS pack_group4[]
  PACK_RUNS = 0x52554e53,       // RUNS pack_run[], one for each of the first parts of model 0
  PACK_LINKS = 0x4c494e4b,      // LINK pack_run[]: which group stands on which
  PACK_POSES = 0x504f5345,      // POSE float[4], three rows a bone, frame after frame
  // rays.pak, a file of its own that a console without the memory can go without (trace.h).
  PACK_RAYS = 0x52415953,       // RAYS float[4]: centre and unit of what follows
  PACK_NODES = 0x4e4f4445,      // NODE 32 bytes each, the root first
  PACK_TRIANGLES = 0x54524953,  // TRIS 32 bytes each, in the order of the leaves
  PACK_LIT = 0x4c495445,        // LITE 32 bytes each: their baked light
};
typedef struct pack_section { uint32_t tag, offset, bytes, count; } pack_section;
typedef struct pack_header { uint32_t magic, sections, pad[2]; pack_section section[15]; } pack_header;

// A texture named "@12..." stays bound to that unit for the whole frame, and
// scene_quads show the one named "hud". Units 8 to 10 and 15 are the renderer's:
// sun shadows, the mirror, the soft mirror (shaders/mirror.cg), and what is
// around the thing that is drawn (shaders/around.cg).
typedef struct pack_texture {
  char name[24];
  uint8_t format, mips, wrap, aniso;   // wrap 1 repeats; format is the GCM code
  uint8_t gamma, dimension, depth, pad;
  uint16_t width, height;
  uint32_t offset, pitch;              // into TEXL; pitch 0 for swizzled
} pack_texture;

// A program name is a file beside the pack: shaders/NAME.vpo and NAME.fpo.
// FORWARD_1 and FORWARD_3 add that many local lights to FORWARD. A material may
// name cheaper programs for level PACK_FAR_LEVEL on: FAR without local lights,
// FAR_LIT with up to three. MIRROR_LIT is to MIRROR what FAR_LIT is to FAR.
// The MATTE ones take the place of the first three in a frame without a mirror.
// ABOVE draws what a node keeps from the ground into a picture of that from above, where the app says with `p_over0` to
// `p_over2` (console/still/app/materials.ts), and what stands still in that takes its NEAR program, or without a mirror
// NEAR_DRY. What stands still where the sun's maps have ended takes BEYOND, or without a mirror BEYOND_DRY;
// and what is farther than a relief shows, PACK_RELIEF metres, takes FLAT, or without a mirror FLAT_DRY.
// A part that something hides for the most (`under`, PACK_BURIED) comes after the others and is drawn as from afar: the
// RSX would shade all of it, for the little that shows between what lies on top.
enum { PACK_FORWARD, PACK_FORWARD_1, PACK_FORWARD_3, PACK_MATTE, PACK_MATTE_1, PACK_MATTE_3, PACK_FAR, PACK_FAR_LIT, PACK_MIRROR, PACK_MIRROR_LIT, PACK_DEPTH, PACK_ABOVE, PACK_NEAR, PACK_NEAR_DRY, PACK_BEYOND, PACK_BEYOND_DRY, PACK_FLAT, PACK_FLAT_DRY, PACK_PASSES };
enum {
  PACK_TWO_SIDED = 1, PACK_BLEND = 2, PACK_ADD = 4, PACK_NO_DEPTH_WRITE = 8,
  PACK_ALPHA_TEST = 16, PACK_NO_PREPASS = 32, PACK_OFFSET = 64, PACK_NO_SHADOW = 256,
  // Behind everything: drawn after what is solid, and what rays find where they
  // hit nothing. They look all around, below the eye too, by its MIRROR program.
  PACK_SKY = 128,
  // With BLEND: the program has multiplied its colour with its alpha already.
  PACK_PREMULTIPLIED = 512,
  PACK_WET = 1024,                      // there only while something mirrors
};
typedef struct pack_material {
  char name[24];
  char program[PACK_PASSES][2][16];    // vertex, fragment; empty for none
  int16_t texture[8];                  // units 0 to 7, -1 for none
  uint32_t flags;
  uint32_t layout;
} pack_material;

// The place comes first in every vertex, as int16. Something that bends has a row
// of `posed` bytes for each vertex in each of its poses, with its place and where it
// faces, apart from what stays the same. Its programs read up to four of those at
// once: `key` says which of them an attribute is from, from 1, and 0 is the vertex's own.
typedef struct pack_attribute { uint8_t index, key, offset, size, type, pad[3]; } pack_attribute;
typedef struct pack_layout { uint32_t count, stride, posed; pack_attribute attribute[12]; } pack_layout;

// Some texels of a map a few metres wide share a pixel there.
#define PACK_RELIEF 24.0f
enum { PACK_LEVELS = 8, PACK_FAR_LEVEL = 4, PACK_BURIED = 192 };
typedef struct pack_part {
  float center[3], unit;               // positions are origin + int16 * unit
  float half[3];                       // the box around it is center +- half
  float value[4];                      // the material's, in o[4]
  uint32_t material, vertices;         // byte offset into VERT
  uint8_t light[3];                    // up to three local lights, strongest first; 255 for none
  uint8_t under;                       // how much of it something right over it hides, 255 for all
  // Level i serves distances from 2^(i+1), level 0 everything nearer, in a
  // picture of 720 lines or more that is 49 degrees high. With another angle,
  // fewer lines or another `detail` in the view they change over elsewhere.
  // All levels index the same vertices. No indices: not drawn from there on.
  // clusters: the first of those the indices are in, ~0 for none. A program
  // that moves vertices is for parts with none.
  struct { uint32_t first, count, clusters; } level[PACK_LEVELS];
  float origin[3];                     // the center too, or common to neighbours so that their edges meet
  // Of something that bends: bytes from its vertices to its first pose, that
  // follows them, and from one pose to the next. A node says which of them.
  uint32_t poses, pose;
} pack_part;

// A still scene that was prepared once for all devices (packages/three/src/prepare)
// has its detail in groups of triangles, not in levels of a part. A group is good
// enough where its error is less than a pixel: that far from the box around it,
// `reach` at the packed detail. And only if all groups are that it stands on: the
// links name those pairs, in an order in which each is known before it is asked for.
// A part is a run: made by one group, replaced by another. It is drawn where the
// first is good enough and the second is not, so that neighbours never leave a gap.
// All its levels are the same. Groups come in fours.
enum { PACK_NO_GROUP = 0xffff };
typedef struct pack_group4 { float low[3][4], high[3][4], reach[4]; } pack_group4;
typedef struct pack_run { uint16_t made, into; } pack_run;

// Up to 84 triangles that lie together and face one way, in the part's int16
// units. None faces an eye that is behind the apex, center - axis * back, and
// off the axis by less than the cutoff says.
typedef struct pack_cluster {
  int16_t center[3], back;             // back in fours
  uint8_t half[3], count;              // half in 256ths, rounded up
  int8_t axis[3], cutoff;              // over 127; a cutoff of 127 means it has no cone
} pack_cluster;

// Model 0 is the still scene: it has no nodes, and its parts are where they
// are. A model with bones has its frames in POSE from row `poses`; a frame is
// three rows of a matrix for each bone.
typedef struct pack_model { char name[24]; uint32_t first, count; float radius; uint32_t bones, poses; } pack_model;

// Parts of model 0 that can be seen from a cell of a grid, straight or in the
// mirror, one bit each. Cells follow each other along x, then y, then z;
// `first` is the middle of the first. An eye outside the grid sees all parts.
typedef struct pack_cells { uint32_t count[3]; float first[3], step[3]; uint32_t parts, bytes, pad; } pack_cells;
#endif
