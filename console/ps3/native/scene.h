// scene.h: a forward renderer for one packed scene. The app describes a frame
// with typed arrays on these channels; scene.c knows meshes, lights and
// passes, never what they stand for. Any axis may point up, and a unit of
// length is whatever the app says: only view.detail ties it to the levels.
#ifndef THREERT_SCENE_H
#define THREERT_SCENE_H
#include <stdbool.h>
#include <stddef.h>

enum {
  // Once, at start: "name\0name:rows\0...", the parameters SCENE_PARAMS writes.
  SCENE_NAMES = 0,
  // scene_view, one record.
  SCENE_VIEW = 1,
  // Four floats for every row of every name.
  SCENE_PARAMS = 2,
  // scene_light records: local lights, in the order the pack numbered them.
  SCENE_LIGHTS = 3,
  // scene_node records.
  SCENE_NODES = 4,
  // scene_quad records over the finished picture, in a 1280 by 720 space.
  SCENE_QUADS = 5,
  // Model names once, in the order nodes refer to them: "name\0name\0...".
  SCENE_MODELS = 6,
  // scene_pose records, before the nodes that use them.
  SCENE_POSES = 7,
  // scene_baked, one record: what the baked light of rays.pak comes to now.
  SCENE_BAKED = 8,
  // scene_area records (areas.h): pieces of a world too large for the memory, the most wanted first.
  SCENE_AREAS = 9,
  // scene_window records: pictures of the areas from elsewhere, such as what a car's mirrors show.
  SCENE_WINDOWS = 10,
};
// What the app can read back.
enum {
  // The last picture before the quads as 32 by 18 cells of A, R, G, B bytes:
  // enough to set the exposure by. Two frames old.
  SCENE_GLANCE = 0,
  // The `number` of the view that this picture was drawn from: one float.
  SCENE_GLANCED = 1,
  // How many of the areas it wants are not there yet: one float.
  SCENE_MISSING = 2,
  // Four floats that device.py sets by the names a, b, c and d, for an app that wants to be told something.
  SCENE_TOLD = 3,
};
// Records of each that count. What is over is left out, and the log says so.
enum {
  SCENE_MOST_PARAMS = 64, SCENE_MOST_MODELS = 64, SCENE_MOST_LIGHTS = 64, SCENE_MOST_NODES = 96,
  SCENE_MOST_WINDOWS = 2, WINDOW_W = 512, WINDOW_H = 256, SCENE_MOST_POSES = 48, SCENE_MOST_QUADS = 512,
};
#define GLANCE_W 32
#define GLANCE_H 18
typedef struct scene_view {
  float right[3], up[3], forward[3], eye[3];
  float fov, near, far, detail;         // degrees from top to bottom; 1 is the packed detail (pack.h)
  float sun[3], shadows;                // towards the one light that casts shadows; 0 turns its maps off
  float shadow_near, shadow_far, shadow_depth, prepass;
  float plane[4];                       // reflects what lies above n.p + d = 0, for an eye above it
  // Draw model 0. Draw the mirror, with this share of the detail its pixels
  // could show: 1 for a clean one, less for one that is only seen blurred.
  float world, mirror;
  // Milliseconds of the RSX a picture may take. Its resolution follows, from
  // 1440 by 810 down to six tenths of that, and it stays on for as many whole
  // refreshes. 0 for neither.
  float budget, number;                 // `number` is the app's, to know the picture again
  // On the finished picture: strength of the glow around what is bright, 0 for
  // none; how much darker the corners are; the value glow begins at, of 1, and
  // how fast it grows from there.
  float lens[4];
  float zenith[3], pad2;                // the world's way up, whichever axis that is
} scene_view;
// Its picture is on `unit` for the programs that ask for it, and stays as it was while it is not `fresh`.
typedef struct scene_window { float right[3], up[3], forward[3], eye[3], fov, near, width, height, unit, fresh, pad[2]; } scene_window;
typedef struct scene_light { float at[3], radius, color[3], pad; } scene_light;   // black is off, and costs nothing
typedef struct scene_node {
  // flags: 1 hides it from the camera, 2 from the mirror, 4 casts none. `high`: metres from its origin down to the ground that
  // its ABOVE program draws a shadow on, or less than 0 for none.
  float model, pose, flags, high;
  float matrix[3][4];
  float value[4][4];                    // the material's to interpret
} scene_node;
// The colours of what rays hit. Exposure is apart from the rest: it changes from
// frame to frame, and the light is added up again only when it does.
typedef struct scene_baked {
  float light[8][4];                    // what a full channel gives; the first to what faces the zenith, then away from it
  float glare[4];                       // what the sun gives a surface square to it
  float haze[4];                        // colour of the far; log2 of what comes through at a distance of 1: exp2(w * d * d), as in FogExp2
  float exposure, pad[3];
} scene_baked;
// How a model bends: four poses of its own, and how much of each.
typedef struct scene_pose { float frame[4], weight[4]; } scene_pose;
typedef struct scene_quad { float x, y, w, h, u0, v0, u1, v1, rgba[4]; } scene_quad;

bool scene_open(const char *root);
void scene_submit(int channel, const void *data, size_t bytes, int count);
void scene_draw(void);
size_t scene_glance(int channel, void *into, size_t bytes);
void scene_reload(void);                 // reads the shader files again
const char *scene_status(void);
#endif
