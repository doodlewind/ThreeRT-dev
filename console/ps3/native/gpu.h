// gpu.h: the RSX, below any idea of a scene. Memory, targets, programs whose
// parameters are bound by name, one command list per frame, fences and flips.
#ifndef THREERT_GPU_H
#define THREERT_GPU_H
#include "host.h"
#include <rsx/gcm_sys.h>
#include <rsx/rsx.h>

#define GPU_SLOTS 2          // frames recorded ahead of the RSX
#define GPU_DISPLAYS 2
#define GPU_LIST_WORDS (512u * 1024u)
#define GPU_DYNAMIC (512u * 1024u)

typedef struct gpu_texture {
  gcmTexture t;
  u8 min, mag, wrap_u, wrap_v, aniso, compare, gamma;
  s16 bias;                  // lod bias in 1/256
  void *memory;
} gpu_texture;

typedef struct gpu_target {
  gcmSurface surface;
  gpu_texture color, depth;  // the same memory as textures
  u16 width, height;         // in pixels, before antialiasing
  bool msaa;
} gpu_target;

// A named set of vec4 registers. Programs read every parameter they declare
// from here, so one write reaches all of them.
#define GPU_PARAM_ROWS 20
typedef struct gpu_param { char name[28]; int rows; float v[GPU_PARAM_ROWS][4]; } gpu_param;
gpu_param *gpu_param_named(const char *name);

typedef struct gpu_link { gpu_param *param; u16 row; u16 at; } gpu_link;
typedef struct gpu_vertex_program {
  const rsxVertexProgram *vp;
  void *ucode;
  gpu_link *links;
  int count;
} gpu_vertex_program;
typedef struct gpu_fragment_program {
  const rsxFragmentProgram *fp;
  u32 *memory[GPU_SLOTS];
  u32 offset[GPU_SLOTS], room;
  gpu_link *links;           // `at` indexes `places`: a count, then byte offsets
  int count;
  u32 used;                  // the last frame that patched it
  u16 samplers;              // units it reads
} gpu_fragment_program;

typedef struct gpu_state {
  gcmContextData *list;      // the frame's commands
  gcmContextData *fifo;
  u32 frame, slot;
  u32 tv_width, tv_height;
  float wait_ms, gpu_ms;     // the CPU's wait for a slot; the RSX's work, its own waits left out
  u32 pace;                  // refreshes a picture stays: 2 is 30 a second. 0 shows it when done
  u32 refreshes;             // how long the last picture shown really stayed
  u32 vram_free;
  bool stuck;                // the GPU stopped answering
} gpu_state;
extern gpu_state gpu;

bool gpu_open(void);
void gpu_close(void);

void *gpu_main(u32 bytes, u32 *offset);          // main memory mapped for the RSX
void *gpu_vram(u32 bytes, u32 align, u32 *offset);
// Main memory the RSX reads. Holds what the CPU writes each frame. Large
// vertex arrays belong in video memory: the RSX hangs on many draws from here.
void *gpu_shared(u32 bytes, u32 align, u32 *offset);
// Per-frame memory in the current slot. NULL when the frame used it up.
void *gpu_scratch(u32 bytes, u32 align, u32 *offset);

void gpu_texture_init(gpu_texture *t, u8 format, u16 w, u16 h, u8 mips, u32 pitch, u8 location, u32 offset);
bool gpu_target_init(gpu_target *t, u16 w, u16 h, bool color, u8 color_format, bool depth, bool msaa, bool tiled);
// Uses only the first w by h pixels from here on, as a target and as a texture.
void gpu_target_resize(gpu_target *t, u16 w, u16 h);
void gpu_vertex_program_init(gpu_vertex_program *p, void *file);
// On a program that was loaded before, this replaces it in place.
bool gpu_fragment_program_init(gpu_fragment_program *p, void *file);

// Waits until the RSX is done with this slot and opens its list.
gcmContextData *gpu_begin(void);
// Closes the list and queues it with a flip to the display buffer it drew.
void gpu_end(void);
void gpu_idle(void);

void gpu_use(const gpu_vertex_program *vp, gpu_fragment_program *fp);
void gpu_bind_texture(int unit, const gpu_texture *t);
void gpu_unbind_texture(int unit);
void gpu_target_begin(const gpu_target *t);
void gpu_display_begin(void);
void gpu_viewport(int x, int y, int w, int h);
// One triangle over the viewport; position in ATTR0.
void gpu_fullscreen(void);
// Per-draw constants, registers c[240] and up in every vertex program.
#define GPU_DRAW_CONSTANTS 240
void gpu_draw_constants(int first, int rows, const float *v);
// Bone matrices, three rows each, registers c[60] to c[239]. Parameters stay below.
#define GPU_BONE_CONSTANTS 60
void gpu_bone_constants(int rows, const float *v);

// Marks a point in the frame. Timings of the last finished frame are in ms.
void gpu_mark(const char *name);
int gpu_timings(const char **names, float *ms, int most);

// Copies the last presented image to main memory. Stalls the RSX.
void gpu_read_display(host_shot *shot);

// Raw methods for the draw loops.
#define GPU_METHOD(method, count) (((u32)(count) << 18) | (method))
#define GPU_METHOD_NI(method, count) (GPU_METHOD(method, count) | 0x40000000u)
enum {
  NV_VERTEX_ADDRESS = 0x1680, NV_VERTEX_FORMAT = 0x1740, NV_VERTEX_CACHE_INVALIDATE = 0x1714, NV_VERTEX_BASE_OFFSET = 0x1738,
  NV_INDEX_ADDRESS = 0x181c, NV_BEGIN_END = 0x1808, NV_DRAW_INDEXED = 0x1824,
};
enum { VTX_S16N = 1, VTX_F32 = 2, VTX_F16 = 3, VTX_U8N = 4, VTX_S16 = 5, VTX_CMP = 6, VTX_U8 = 7 };

// Where an attribute is read from; gpu_attribute_format says how it lies there.
static inline u32 *gpu_emit_attribute(u32 *p, int index, u32 offset, u8 location) {
  *p++ = GPU_METHOD(NV_VERTEX_ADDRESS + index * 4, 1);
  *p++ = (u32)location << 31 | offset;
  return p;
}
// What was fetched under the same numbers is of other vertices.
static inline u32 *gpu_emit_invalidate(u32 *p) {
  *p++ = GPU_METHOD(NV_VERTEX_CACHE_INVALIDATE, 1);
  *p++ = 0;
  return p;
}
// Triangles; `first` is in indices from the bound index buffer.
static inline u32 *gpu_emit_indexed(u32 *p, u32 first, u32 count) {
  *p++ = GPU_METHOD(NV_BEGIN_END, 1);
  *p++ = 5;
  u32 batches = (count + 255) >> 8;
  *p++ = GPU_METHOD_NI(NV_DRAW_INDEXED, batches);
  while (count > 256) { *p++ = 0xff000000u | first; first += 256; count -= 256; }
  *p++ = ((count - 1) << 24) | first;
  *p++ = GPU_METHOD(NV_BEGIN_END, 1);
  *p++ = 0;
  return p;
}
void gpu_index_buffer(u32 offset, u8 location);
void gpu_attribute_format(int index, u8 stride, u8 size, u8 type);
void gpu_attribute(int index, u32 offset, u8 stride, u8 size, u8 type, u8 location);
void gpu_attributes_off(u32 mask);
#endif
