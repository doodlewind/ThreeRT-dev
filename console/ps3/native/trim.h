// trim.h: triangles that would leave no mark are taken out of the index lists
// before the RSX reads them. The SPUs do it, draw by draw, while the PPU is
// still writing the frame's commands: a draw's block in the command list is
// left empty and an SPU fills it in. Included by both sides of work.h.
#ifndef THREERT_TRIM_H
#define THREERT_TRIM_H
#include <stdint.h>

enum {
  TRIM_VIEWS = 64,
  TRIM_PASSES = 4,           // views a frame, told apart in the tally
  TRIM_REACH = 8192,         // most vertices of a level
  TRIM_INDICES = 15 * 1024,  // and most indices
  TRIM_CLUSTERS = 255,
};

// How a camera sees. x and y come out in sixteenths of a pixel from the middle
// of its target, y down, as the RSX rounds them.
typedef struct trim_view {
  float x[4], y[4], w[4];    // rows from the world to there, x and y times w
  float eye[4];
  float plane[4][4];         // the four sides; what is outside is negative
  float wide, high;          // half the target, in sixteenths
  float close;               // nearer than this a triangle is left alone
  int32_t turn;              // 0 when front faces run clockwise there, -1 when not
  int16_t sample[2][2];      // where in a pixel samples lie, x and y in sixteenths; the same twice for one
  uint32_t parallel, pass;
} trim_view;                 // 160 bytes

typedef struct trim_job {
  float center[3], unit;
  uint32_t places, indices, clusters;    // addresses; places are four int16 a vertex
  uint32_t out, first;                   // where its indices go, and their number there
  uint32_t block;                        // its commands, 16-byte aligned
  uint32_t count;                        // of indices
  uint16_t reach, cluster_count;
  uint16_t words, view, two_sided, pad;
  uint32_t end[2];
} trim_job;                  // 64 bytes

#ifndef __SPU__
#include "gpu.h"
#include "pack.h"
#include "work.h"
// Parts `first` to `first + still` of `count` stand where the pack has them and
// can be trimmed. Their places are kept as `bytes` of vertex data go by, `at`
// bytes in.
bool trim_open(const pack_part *parts, u32 count, u32 first, u32 still, const pack_material *materials, const pack_layout *layouts, u32 vertex_bytes);
void trim_vertices(const u8 *data, u32 at, u32 bytes);
void trim_ready(const u8 *indices, const pack_cluster *clusters);
bool trim_running(void);
// The next pass of the frame, and its number; draws from here on are seen from it.
int trim_begin(const trim_view *v);
// Commands for one level of the still part `part`, or NULL when it has to be
// drawn whole.
u32 *trim_draw(u32 *p, u32 part, int level, bool two_sided);
u32 trim_index_offset(void);             // of the lists it writes
void trim_finish(void);                  // after work_finish
u32 trim_kept(int pass);                 // triangles, of the last finished frame
#endif
#endif
