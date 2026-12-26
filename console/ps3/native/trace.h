// trace.h: rays through the still scene, on the SPUs. The scene is a hierarchy
// of boxes over one level of its triangles (tools/bvh.py), and every corner
// carries the light that was baked for it. The SPUs add that light up as it is
// now, with the sun's own by shadow rays, so whatever a ray hits already has
// its colour. Included by both sides of work.h.
#ifndef THREERT_TRACE_H
#define THREERT_TRACE_H
#include <stdint.h>
#include "work.h"

enum {
  TRACE_BLOCK = 64,          // triangles to light in a job
  TRACE_TILE = 16,           // edge of the piece of a round picture a job traces
  TRACE_ROUND_MOST = 64,     // edge of a round picture
  TRACE_ROUND_LEAST = 8,     // and of its last level
  TRACE_SKY = 32, TRACE_SIDES = 6,               // edge of a side of the sky
  TRACE_MIRROR_W = 640, TRACE_MIRROR_H = 360,    // at most
  TRACE_STRIP_W = 64, TRACE_STRIP_H = 24,        // the piece of a mirror a job traces
  TRACE_FRAMES = 8,
};

// Places are centre + int16 * unit. A triangle is 32 bytes: nine int16, the
// square roots of its corners' colours, and what these are times, as the
// exponent of a float. Its light, 32 bytes too, is three albedos and then
// seven channels a corner, all as square roots.
typedef struct trace_scene {
  float centre[3], unit;
  uint32_t nodes, triangles, lights;     // addresses, on lines of 256 bytes
  uint32_t count;                        // of triangles
} trace_scene;

typedef struct trace_frame {
  trace_scene scene;
  float light[8][4];                     // what a full channel gives; the first to what faces up, then away from it
  float glare[4];                        // what the sun gives a surface square to it
  float sun[4];                          // towards it; w is 0 when it gives nothing
  float haze[4];                         // colour of the far; w: log2 of what comes through at a distance of 1
  float gain[8];                         // of the light; then of each side of the sky
  uint32_t sky, serial;                  // its sides in a row: x, -x, y, -y, z, -z
  uint32_t colors, depths;               // of the mirror
  // The eye behind the mirror, its axes up to the edges of the picture, the
  // mirror, and what makes a depth of one over a distance.
  float eye[4], right[4], up[4], forward[4], plane[4], depth[4];
  uint32_t wide, high, pad[2];           // the mirror's pixels
  float zenith[4];
} trace_frame;                           // 384 bytes

enum { TRACE_LIGHT, TRACE_ROUND, TRACE_MIRROR };
typedef struct trace_job {
  uint32_t kind, frame, serial;
  uint32_t first, count;                 // LIGHT: triangles
  uint32_t out, left;                    // ROUND: the picture, and a line that counts the jobs left of it
  float at[3];
  uint16_t size, x, y, pad;              // ROUND, MIRROR: where in the picture
  uint32_t end[4];
} trace_job;                             // 64 bytes

#ifndef __SPU__
#include "gpu.h"
#include "scene.h"
#define TRACE_ROUNDS 7                   // round pictures a frame
bool trace_open(const trace_scene *s);   // its addresses are the caller's
bool trace_running(void);
// The light rays find this frame, before any are sent.
void trace_begin(const scene_baked *baked, const scene_view *view);
// After the frame's rays: lights the scene anew if its light has moved on.
void trace_light(void);
// Everything around a place, octahedral, with softer and softer levels; alpha
// is one over the distance. The last level is the light that falls on a matte
// surface there, by the way it faces. Ready when the RSX gets to the frame.
const gpu_texture *trace_round(const float *at, u32 size);
// What a plane mirrors, seen from an eye behind it: colours as the square root
// of a quarter with how much of the way lies before the plane in alpha, and
// depths. Where there is nothing it is black and as far as can be.
typedef struct trace_view { float eye[3], right[3], up[3], forward[3], plane[4], near, far; } trace_view;
// `share` of its pixels along each side are traced: 1, 0.8, 0.6 ...
bool trace_mirror(const trace_view *v, float share, const gpu_texture **colors, const gpu_texture **depths);
// Where the RSX has to copy a side of the sky, and that it will.
u32 trace_sky(int side, float exposure);
#endif
#endif
