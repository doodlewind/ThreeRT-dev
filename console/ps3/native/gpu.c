// gpu.c: see gpu.h.
//
// Each frame records into its own list in shared memory. The main FIFO only
// calls the list, writes the fence and flips, so recording never waits for the
// RSX to drain, and the RSX starts the next scene while a flip is pending.
#include "gpu.h"
#include <malloc.h>
#include <stdlib.h>
#include <string.h>
#include <sysutil/video.h>
#include <unistd.h>

#define FIFO_BYTES (512u * 1024u)
#define SHARED_BYTES (24u * 1024u * 1024u)
#define FENCE_LABEL 64
#define IDLE_LABEL 65
#define PACE_LABEL 66
#define MARKS 24
#define PARAMS 192

gpu_state gpu;

static void *shared;
static u32 shared_used;
static gcmContextData lists[GPU_SLOTS];
static u32 *list_begin[GPU_SLOTS], list_offset[GPU_SLOTS];
static u8 *dynamic[GPU_SLOTS];
static u32 dynamic_offset[GPU_SLOTS], dynamic_used;
static volatile u32 *fence;
static u32 display_offset[GPU_DISPLAYS], display_pitch;
static gpu_target display[GPU_DISPLAYS];
static u32 display_next, display_last;
static u32 tile_next, compress_next, cull_next;
static u8 *shot_pixels;
static u32 shot_offset;

static gpu_param params[PARAMS];
static int param_count;

static struct { const char *name[MARKS]; int count; } marks[GPU_SLOTS];
static const char *timing_name[MARKS];
static float timing_ms[MARKS];
static int timing_count;

// Flips keep their distance on the RSX's side: before each one it waits for its
// number, which the refresh handler writes when the one before has been up for
// long enough. A picture done early or late then moves nothing.
static volatile u32 refreshes, flips, flip_at[4];
static volatile u32 *pace_label;
static void release(void) {
  u32 stay = gpu.pace ? gpu.pace - 1 : 0;
  if (refreshes - flip_at[flips & 3] >= stay) *pace_label = flips + 1;
}
static void on_refresh(const u32 head) { refreshes++; release(); }
static void on_flip(const u32 head) { flip_at[(flips + 1) & 3] = refreshes; flips++; release(); }

static u32 align_up(u32 v, u32 a) { return (v + a - 1) & ~(a - 1); }

gpu_param *gpu_param_named(const char *name) {
  char base[sizeof params[0].name];
  size_t n = strcspn(name, "[");
  if (n >= sizeof base) n = sizeof base - 1;
  memcpy(base, name, n);
  base[n] = 0;
  for (int i = 0; i < param_count; i++) if (!strcmp(params[i].name, base)) return &params[i];
  if (param_count == PARAMS) { host_log("gpu: too many parameters at %s", base); return &params[0]; }
  gpu_param *p = &params[param_count++];
  memcpy(p->name, base, n + 1);
  p->rows = 1;
  return p;
}

void *gpu_main(u32 bytes, u32 *offset) {
  const u32 step = 1024 * 1024;
  bytes = (bytes + step - 1) & ~(step - 1);
  void *at = memalign(step, bytes);
  if (!at || gcmMapMainMemory(at, bytes, offset) != 0) { host_log("gpu: cannot share %u KiB", bytes >> 10); return NULL; }
  return at;
}
void *gpu_vram(u32 bytes, u32 align, u32 *offset) {
  void *p = rsxMemalign(align < 64 ? 64 : align, bytes);
  if (!p) { host_log("gpu: no video memory for %u KiB", bytes >> 10); return NULL; }
  gpu.vram_free -= bytes;
  if (offset) rsxAddressToOffset(p, offset);
  return p;
}
void *gpu_shared(u32 bytes, u32 align, u32 *offset) {
  u32 at = align_up(shared_used, align < 128 ? 128 : align);
  if (at + bytes > SHARED_BYTES) { host_log("gpu: no shared memory for %u KiB", bytes >> 10); return NULL; }
  shared_used = at + bytes;
  void *p = (u8 *)shared + at;
  if (offset) gcmAddressToOffset(p, offset);
  return p;
}
void *gpu_scratch(u32 bytes, u32 align, u32 *offset) {
  u32 at = align_up(dynamic_used, align < 16 ? 16 : align);
  if (at + bytes > GPU_DYNAMIC) return NULL;
  dynamic_used = at + bytes;
  *offset = dynamic_offset[gpu.slot] + at;
  return dynamic[gpu.slot] + at;
}

void gpu_texture_init(gpu_texture *t, u8 format, u16 w, u16 h, u8 mips, u32 pitch, u8 location, u32 offset) {
  memset(t, 0, sizeof *t);
  t->t.format = format;
  t->t.mipmap = mips;
  t->t.dimension = GCM_TEXTURE_DIMS_2D;
  t->t.cubemap = GCM_FALSE;
  t->t.remap = GCM_TEXTURE_REMAP_MODE(
    GCM_TEXTURE_REMAP_ORDER_XYXY,
    GCM_TEXTURE_REMAP_COLOR_A, GCM_TEXTURE_REMAP_COLOR_R, GCM_TEXTURE_REMAP_COLOR_G, GCM_TEXTURE_REMAP_COLOR_B,
    GCM_TEXTURE_REMAP_TYPE_REMAP, GCM_TEXTURE_REMAP_TYPE_REMAP,
    GCM_TEXTURE_REMAP_TYPE_REMAP, GCM_TEXTURE_REMAP_TYPE_REMAP);
  t->t.width = w;
  t->t.height = h;
  t->t.depth = 1;
  t->t.location = location;
  t->t.pitch = pitch;
  t->t.offset = offset;
  t->min = mips > 1 ? GCM_TEXTURE_LINEAR_MIPMAP_LINEAR : GCM_TEXTURE_LINEAR;
  t->mag = GCM_TEXTURE_LINEAR;
  t->wrap_u = t->wrap_v = GCM_TEXTURE_CLAMP_TO_EDGE;
  t->aniso = GCM_TEXTURE_MAX_ANISO_1;
  t->compare = GCM_TEXTURE_ZFUNC_NEVER;
}

static bool tile(u32 offset, u32 bytes, u32 pitch, u8 mode) {
  if (tile_next >= 12) return false;
  u32 tag = 0;
  if (mode != GCM_COMPMODE_DISABLED) {
    // One tag covers 64 KiB of compressed surface.
    tag = compress_next;
    compress_next += bytes >> 16;
    if (compress_next > GCM_ZCULL_COMPRESSION_TAG_BASE_MAX) mode = GCM_COMPMODE_DISABLED;
  }
  s32 e = gcmSetTileInfo((u8)tile_next, GCM_LOCATION_RSX, offset, bytes, pitch, mode, (u16)tag, (u8)(tile_next & 3));
  if (e == 0) e = gcmBindTile((u8)tile_next);
  if (e) { host_log("gpu: tile %u failed %08x", tile_next, (unsigned)e); return false; }
  tile_next++;
  return true;
}

bool gpu_target_init(gpu_target *t, u16 w, u16 h, bool color, u8 color_format, bool depth, bool msaa, bool tiled) {
  memset(t, 0, sizeof *t);
  t->width = w;
  t->height = h;
  t->msaa = msaa;
  u32 samples = msaa ? 2 : 1, across = w * samples;
  gcmSurface *s = &t->surface;
  s->type = GCM_SURFACE_TYPE_LINEAR;
  s->antiAlias = msaa ? GCM_SURFACE_DIAGONAL_CENTERED_2 : GCM_SURFACE_CENTER_1;
  s->colorFormat = color ? color_format : GCM_SURFACE_R5G5B5;
  s->colorTarget = color ? GCM_SURFACE_TARGET_0 : GCM_SURFACE_TARGET_NONE;
  // A shadow map is all fill: half the depth is twice as fast.
  s->depthFormat = color ? GCM_SURFACE_ZETA_Z24S8 : GCM_SURFACE_ZETA_Z16;
  s->depthPitch = 64;
  s->width = w;
  s->height = h;
  for (int i = 0; i < 4; i++) { s->colorLocation[i] = GCM_LOCATION_RSX; s->colorPitch[i] = 64; }
  s->depthLocation = GCM_LOCATION_RSX;
  if (color) {
    u32 texel = color_format == GCM_SURFACE_F_W16Z16Y16X16 ? 8 : 4;
    u32 pitch = tiled ? gcmGetTiledPitchSize(across * texel) : align_up(across * texel, 64);
    u32 bytes = align_up(pitch * align_up(h, 32), tiled ? 65536 : 128), offset;
    t->color.memory = gpu_vram(bytes, tiled ? 65536 : 128, &offset);
    if (!t->color.memory) return false;
    if (tiled) tile(offset, bytes, pitch, msaa ? GCM_COMPMODE_C32_2X1 : GCM_COMPMODE_DISABLED);
    s->colorOffset[0] = offset;
    s->colorPitch[0] = pitch;
    void *memory = t->color.memory;
    u8 format = color_format == GCM_SURFACE_F_W16Z16Y16X16 ? GCM_TEXTURE_FORMAT_W16_Z16_Y16_X16_FLOAT : GCM_TEXTURE_FORMAT_A8R8G8B8;
    gpu_texture_init(&t->color, format | GCM_TEXTURE_FORMAT_LIN | GCM_TEXTURE_FORMAT_NRM,
                     (u16)across, h, 1, pitch, GCM_LOCATION_RSX, offset);
    t->color.memory = memory;
  }
  if (depth) {
    u32 texel = color ? 4 : 2, pitch = tiled ? gcmGetTiledPitchSize(across * texel) : align_up(across * texel, 64);
    u32 bytes = align_up(pitch * align_up(h, 32), tiled ? 65536 : 128), offset;
    void *memory = gpu_vram(bytes, tiled ? 65536 : 128, &offset);
    if (!memory) return false;
    // A depth buffer that is only tested compresses; one that is sampled as a
    // shadow map must stay readable by the texture units.
    if (tiled) tile(offset, bytes, pitch, !color ? GCM_COMPMODE_DISABLED
      : msaa ? GCM_COMPMODE_Z32_SEPSTENCIL_DIAGONAL : GCM_COMPMODE_Z32_SEPSTENCIL_REGULAR);
    s->depthOffset = offset;
    s->depthPitch = pitch;
    gpu_texture_init(&t->depth, (color ? GCM_TEXTURE_FORMAT_DEPTH24_D8 : GCM_TEXTURE_FORMAT_DEPTH16) | GCM_TEXTURE_FORMAT_LIN | GCM_TEXTURE_FORMAT_NRM,
                     (u16)across, h, 1, pitch, GCM_LOCATION_RSX, offset);
    t->depth.memory = memory;
    if (tiled) {
      u32 zw = align_up(w, 64), zh = align_up(h, 64), size = zw * zh * samples;
      // Where not all of it fits, its left side has the most to gain.
      if (cull_next + size > GCM_ZCULL_RAM_SIZE_MAX) {
        zw = ((GCM_ZCULL_RAM_SIZE_MAX - cull_next) / (zh * samples)) & ~63u;
        if (zw > 1024) zw = 1024;
        size = zw * zh * samples;
      }
      s32 e = -1;
      if (zw) {
        static int index;
        e = gcmBindZcull((u8)index, offset, zw, zh, cull_next, color ? GCM_ZCULL_Z24S8 : GCM_ZCULL_Z16, s->antiAlias,
                         GCM_ZCULL_LESS, GCM_ZCULL_LONES, GCM_SCULL_SFUNC_LESS, 0x80, 0xff);
        if (e == 0) { index++; cull_next += align_up(size, GCM_ZCULL_ALIGN_CULLSTART); }
      }
      if (e) host_log("gpu: no zcull for %ux%u (%08x)", w, h, (unsigned)e);
    }
  }
  return true;
}

void gpu_target_resize(gpu_target *t, u16 w, u16 h) {
  t->width = t->surface.width = w;
  t->height = t->surface.height = h;
  t->color.t.width = t->depth.t.width = t->msaa ? (u16)(w * 2) : w;
  t->color.t.height = t->depth.t.height = h;
}

void gpu_vertex_program_init(gpu_vertex_program *p, void *file) {
  free(p->links);
  p->vp = file;
  p->count = 0;
  u32 bytes;
  rsxVertexProgramGetUCode(p->vp, &p->ucode, &bytes);
  int n = rsxVertexProgramGetNumConst(p->vp);
  const rsxProgramConst *c = rsxVertexProgramGetConsts(p->vp);
  p->links = calloc((size_t)n + 1, sizeof *p->links);
  for (int i = 0; i < n; i++) {
    if (c[i].is_internal || c[i].index >= GPU_BONE_CONSTANTS) continue;
    const char *name = (const char *)file + c[i].name_off, *row = strchr(name, '[');
    gpu_link *l = &p->links[p->count++];
    *l = (gpu_link){ gpu_param_named(name), (u16)(row ? atoi(row + 1) : 0), (u16)c[i].index };
    if (l->row >= l->param->rows) l->param->rows = l->row + 1;
  }
}
bool gpu_fragment_program_init(gpu_fragment_program *p, void *file) {
  free(p->links);
  p->fp = file;
  p->used = ~0u;
  p->count = 0;
  p->samplers = 0;
  void *ucode;
  u32 bytes;
  rsxFragmentProgramGetUCode(p->fp, &ucode, &bytes);
  bool fits = p->room >= bytes;
  if (!fits) p->room = align_up(bytes, 128);
  for (int s = 0; s < GPU_SLOTS; s++) {
    if (!fits) p->memory[s] = gpu_vram(p->room, 128, &p->offset[s]);
    if (!p->memory[s]) return false;
    memcpy(p->memory[s], ucode, bytes);
  }
  int n = rsxFragmentProgramGetNumConst(p->fp);
  const rsxProgramConst *c = rsxFragmentProgramGetConsts(p->fp);
  p->links = calloc((size_t)n + 1, sizeof *p->links);
  for (int i = 0; i < n; i++) {
    if (c[i].is_internal || c[i].index > 0xffff) continue;
    const char *name = (const char *)file + c[i].name_off, *row = strchr(name, '[');
    gpu_link *l = &p->links[p->count++];
    *l = (gpu_link){ gpu_param_named(name), (u16)(row ? atoi(row + 1) : 0), (u16)c[i].index };
    if (l->row >= l->param->rows) l->param->rows = l->row + 1;
  }
  int attributes = rsxFragmentProgramGetNumAttrib(p->fp);
  const rsxProgramAttrib *a = rsxFragmentProgramGetAttribs(p->fp);
  for (int i = 0; i < attributes; i++)
    if (a[i].type >= PARAM_SAMPLER1D && a[i].type <= PARAM_SAMPLERRECT) p->samplers |= (u16)(1u << a[i].index);
  host_sync();
  return true;
}

bool gpu_open(void) {
  shared = memalign(1024 * 1024, SHARED_BYTES);
  if (!shared || rsxInit(&gpu.fifo, FIFO_BYTES, SHARED_BYTES, shared) != 0) { host_log("gpu: rsxInit failed"); return false; }
  shared_used = align_up(FIFO_BYTES, 1024 * 1024);
  gcmConfiguration config;
  gcmGetConfiguration(&config);
  gpu.vram_free = config.localSize;
  fence = gcmGetLabelAddress(FENCE_LABEL);
  *fence = 0;
  *gcmGetLabelAddress(IDLE_LABEL) = 0;
  pace_label = gcmGetLabelAddress(PACE_LABEL);
  *pace_label = 1;

  videoState state;
  videoResolution size;
  memset(&state, 0, sizeof state);
  videoGetState(0, 0, &state);
  videoGetResolution(state.displayMode.resolution, &size);
  gpu.tv_width = size.width;
  gpu.tv_height = size.height;
  display_pitch = align_up(size.width * 4u, 64);
  videoConfiguration video;
  memset(&video, 0, sizeof video);
  video.resolution = state.displayMode.resolution;
  video.format = VIDEO_BUFFER_FORMAT_XRGB;
  video.pitch = display_pitch;
  video.aspect = state.displayMode.aspect;
  videoConfigure(0, &video, NULL, 0);
  gcmSetFlipMode(GCM_FLIP_VSYNC);
  for (u32 i = 0; i < GPU_DISPLAYS; i++) {
    if (!gpu_target_init(&display[i], size.width, size.height, true, GCM_SURFACE_A8R8G8B8, false, false, false)) return false;
    display_offset[i] = display[i].surface.colorOffset[0];
    display_pitch = display[i].surface.colorPitch[0];
    memset(display[i].color.memory, 0, display_pitch * size.height);
    gcmSetDisplayBuffer((u8)i, display_offset[i], display_pitch, size.width, size.height);
  }
  gcmResetFlipStatus();
  gcmSetVBlankHandler(on_refresh);
  gcmSetFlipHandler(on_flip);
  for (int s = 0; s < GPU_SLOTS; s++) {
    list_begin[s] = gpu_shared(GPU_LIST_WORDS * 4, 1024 * 1024, &list_offset[s]);
    dynamic[s] = gpu_shared(GPU_DYNAMIC, 4096, &dynamic_offset[s]);
    if (!list_begin[s] || !dynamic[s]) return false;
  }
  shot_pixels = gpu_shared(display_pitch * size.height, 4096, &shot_offset);
  host_log("gpu: %ux%u, %u MiB video memory, io %u MiB", size.width, size.height, config.localSize >> 20, config.ioSize >> 20);
  return true;
}

// Until the frame has been drawn and shown.
static void wait_shown(u32 frame) {
  u64 t = host_ticks();
  for (u32 spin = 0; (s32)(*fence - frame) < 0 || (s32)(flips - frame) < 0; spin++) {
    if (spin < 4096) host_relax();
    else usleep(30);
    if (host_seconds(host_ticks() - t) > 5) {
      gcmControlRegister volatile *c = gcmGetControlRegister();
      host_log("gpu: stuck at frame %u, fence %u, flips %u, pace %u, put %08x get %08x", frame, *fence, flips, *pace_label, c->put, c->get);
      // The commands around the one it stopped at, for a listing by hand.
      for (int s = 0; s < GPU_SLOTS; s++) {
        u32 at = c->get - list_offset[s];
        if (at >= GPU_LIST_WORDS * 4) continue;
        host_log("gpu: word %u of %u", at / 4, (u32)(lists[s].current - lists[s].begin));
        for (int row = -12; row < 4; row++) {
          s32 w = (s32)(at / 4) + row * 8;
          if (w < 0) continue;
          const u32 *q = list_begin[s] + w;
          host_log("  %6d: %08x %08x %08x %08x %08x %08x %08x %08x", w, q[0], q[1], q[2], q[3], q[4], q[5], q[6], q[7]);
        }
      }
      gpu.stuck = true;
      break;
    }
  }
  gpu.wait_ms = host_ms(host_ticks() - t);
}

gcmContextData *gpu_begin(void) {
  gpu.frame++;
  gpu.slot = gpu.frame % GPU_SLOTS;
  if (gpu.frame > GPU_SLOTS) wait_shown(gpu.frame - GPU_SLOTS);
  gpu.refreshes = gpu.frame > GPU_SLOTS + 1 ? flip_at[(gpu.frame - GPU_SLOTS) & 3] - flip_at[(gpu.frame - GPU_SLOTS - 1) & 3] : 1;
  int n = marks[gpu.slot].count;
  if (n > 1) {
    u64 first = gcmGetTimeStamp(gpu.slot * MARKS), last = first, waited = 0;
    for (int i = 1; i < n; i++) {
      u64 at = gcmGetTimeStamp(gpu.slot * MARKS + (u32)i);
      timing_name[i - 1] = marks[gpu.slot].name[i];
      timing_ms[i - 1] = (float)(at - last) * 1e-6f;
      if (!strcmp(timing_name[i - 1], "wait")) waited += at - last;
      last = at;
    }
    timing_count = n - 1;
    gpu.gpu_ms = (float)(last - first - waited) * 1e-6f;
  }
  marks[gpu.slot].count = 0;
  dynamic_used = 0;
  gcmContextData *c = &lists[gpu.slot];
  c->begin = c->current = list_begin[gpu.slot];
  c->end = list_begin[gpu.slot] + GPU_LIST_WORDS - 16;
  c->callback = NULL;
  gpu.list = c;
  gpu_mark("begin");
  return c;
}

void gpu_end(void) {
  gcmContextData *c = gpu.list, *f = gpu.fifo;
  gpu_mark("end");
  if (c->current > c->end) host_log("gpu: the frame's list overflowed");
  rsxSetReturnCommand(c);
  // Start over near the end of the segment. Two frames of about fifty words
  // are in flight, so the beginning finished long ago.
  if (f->current + 256 > f->end) {
    u32 offset;
    gcmAddressToOffset(f->begin, &offset);
    rsxSetJumpCommand(f, offset);
    f->current = f->begin;
  }
  host_sync();
  rsxSetCallCommand(f, list_offset[gpu.slot]);
  rsxSetWriteBackendLabel(f, FENCE_LABEL, gpu.frame);
  rsxSetWaitLabel(f, PACE_LABEL, gpu.frame);
  host_stage = "flip";
  for (int i = 0; i < 4000 && gcmSetFlip(f, (u8)display_next) != 0; i++) usleep(50);
  host_stage = "flush";
  rsxFlushBuffer(f);
  display_last = display_next;
  display_next = (display_next + 1) % GPU_DISPLAYS;
}

void gpu_idle(void) {
  // Its own label: rsxFinish counts commands read, not pixels done.
  static u32 asked;
  if (gpu.stuck) return;
  asked++;
  rsxSetWriteBackendLabel(gpu.fifo, IDLE_LABEL, asked);
  rsxFlushBuffer(gpu.fifo);
  volatile u32 *done = gcmGetLabelAddress(IDLE_LABEL);
  u64 t = host_ticks();
  while (*done != asked) {
    usleep(30);
    if (host_seconds(host_ticks() - t) < 5) continue;
    gcmControlRegister volatile *c = gcmGetControlRegister();
    u32 at = 0;
    gcmAddressToOffset(gpu.fifo->current, &at);
    host_log("gpu: not idle at frame %u, fence %u, put %08x get %08x, written to %08x", gpu.frame, *fence, c->put, c->get, at);
    gpu.stuck = true;
    break;
  }
}
void gpu_close(void) {
  if (!gpu.fifo) return;
  gpu.pace = 0;
  gcmSetWaitFlip(gpu.fifo);
  gpu_idle();
  gcmSetFlipHandler(NULL);
  gcmSetVBlankHandler(NULL);
}

void gpu_use(const gpu_vertex_program *vp, gpu_fragment_program *fp) {
  gcmContextData *c = gpu.list;
  rsxLoadVertexProgram(c, vp->vp, vp->ucode);
  for (int i = 0; i < vp->count; i++) {
    const gpu_link *l = &vp->links[i];
    u32 *p = c->current;
    p[0] = GPU_METHOD(0x1efc, 5);
    p[1] = l->at;
    memcpy(p + 2, l->param->v[l->row], 16);
    c->current = p + 6;
  }
  if (fp->used != gpu.frame) {
    fp->used = gpu.frame;
    for (int i = 0; i < fp->count; i++) {
      const gpu_link *l = &fp->links[i];
      const u32 *places = (const u32 *)((const u8 *)fp->fp + l->at), *v = (const u32 *)l->param->v[l->row];
      for (u32 k = 1; k <= places[0]; k++) {
        u32 *to = (u32 *)((u8 *)fp->memory[gpu.slot] + places[k]);
        // The fragment unit reads the halves of each word swapped.
        for (int j = 0; j < 4; j++) to[j] = v[j] >> 16 | v[j] << 16;
      }
    }
  }
  rsxLoadFragmentProgramLocation(c, fp->fp, fp->offset[gpu.slot], GCM_LOCATION_RSX);
}

void gpu_bind_texture(int unit, const gpu_texture *t) {
  gcmContextData *c = gpu.list;
  rsxLoadTexture(c, (u8)unit, &t->t);
  rsxTextureControl(c, (u8)unit, GCM_TRUE, 0, (u16)((t->t.mipmap - 1) << 8), t->aniso);
  rsxTextureFilter(c, (u8)unit, (u16)(t->bias & 0x1fff), t->min, t->mag, GCM_TEXTURE_CONVOLUTION_QUINCUNX);
  rsxTextureWrapMode(c, (u8)unit, t->wrap_u, t->wrap_v, GCM_TEXTURE_CLAMP_TO_EDGE,
                     GCM_TEXTURE_UNSIGNED_REMAP_NORMAL, t->compare, t->gamma);
}
void gpu_unbind_texture(int unit) {
  rsxTextureControl(gpu.list, (u8)unit, GCM_FALSE, 0, 0, GCM_TEXTURE_MAX_ANISO_1);
}

void gpu_viewport(int x, int y, int w, int h) {
  gcmContextData *c = gpu.list;
  // Clip space is y up; images start at the top.
  f32 scale[4] = { (f32)w * 0.5f, (f32)h * -0.5f, 0.5f, 0 };
  f32 offset[4] = { (f32)x + (f32)w * 0.5f, (f32)y + (f32)h * 0.5f, 0.5f, 0 };
  rsxSetViewport(c, (u16)x, (u16)y, (u16)w, (u16)h, 0.0f, 1.0f, scale, offset);
  rsxSetScissor(c, (u16)x, (u16)y, (u16)w, (u16)h);
}
void gpu_target_begin(const gpu_target *t) {
  gcmContextData *c = gpu.list;
  rsxSetSurface(c, &t->surface);
  // A fragment's place counts from the top, as images do.
  c->current[0] = GPU_METHOD(0x1d88, 1);
  c->current[1] = t->height;
  c->current += 2;
  rsxSetViewportClip(c, 0, t->width, t->height);
  rsxSetAntialiasingControl(c, t->msaa, GCM_FALSE, GCM_FALSE, 0xffff);
  gpu_viewport(0, 0, t->width, t->height);
}
void gpu_display_begin(void) {
  // With two buffers this one is on the screen until the last flip is done.
  gpu_mark("filters");
  gcmSetWaitFlip(gpu.list);
  gpu_mark("wait");
  gpu_target_begin(&display[display_next]);
}

void gpu_fullscreen(void) {
  gcmContextData *c = gpu.list;
  static const f32 corner[3][4] = { { -1, -1, 1, 1 }, { -1, 3, 1, 1 }, { 3, -1, 1, 1 } };
  gpu_attributes_off(0xffff);
  rsxDrawVertexBegin(c, GCM_TYPE_TRIANGLES);
  for (int i = 0; i < 3; i++) rsxDrawVertex4f(c, 0, corner[i]);
  rsxDrawVertexEnd(c);
}
void gpu_draw_constants(int first, int rows, const float *v) {
  rsxLoadVertexProgramParameterBlock(gpu.list, (u32)(GPU_DRAW_CONSTANTS + first), (u32)rows, v);
}
void gpu_bone_constants(int rows, const float *v) {
  rsxLoadVertexProgramParameterBlock(gpu.list, GPU_BONE_CONSTANTS, (u32)rows, v);
}
void gpu_index_buffer(u32 offset, u8 location) {
  u32 *p = gpu.list->current;
  p[0] = GPU_METHOD(NV_INDEX_ADDRESS, 2);
  p[1] = offset;
  p[2] = GCM_INDEX_TYPE_16B << 4 | location;
  gpu.list->current = p + 3;
}
void gpu_attribute_format(int index, u8 stride, u8 size, u8 type) {
  u32 *p = gpu.list->current;
  p[0] = GPU_METHOD(NV_VERTEX_FORMAT + index * 4, 1);
  p[1] = (u32)stride << 8 | (u32)size << 4 | type;
  gpu.list->current = p + 2;
}
void gpu_attribute(int index, u32 offset, u8 stride, u8 size, u8 type, u8 location) {
  gpu_attribute_format(index, stride, size, type);
  gpu.list->current = gpu_emit_attribute(gpu.list->current, index, offset, location);
}
void gpu_attributes_off(u32 mask) {
  u32 *p = gpu.list->current;
  for (int i = 0; i < 16; i++) if (mask >> i & 1) { *p++ = GPU_METHOD(NV_VERTEX_FORMAT + i * 4, 1); *p++ = VTX_F32; }
  *p++ = GPU_METHOD(NV_VERTEX_BASE_OFFSET, 1);
  *p++ = 0;
  gpu.list->current = p;
}

void gpu_mark(const char *name) {
  int k = marks[gpu.slot].count;
  if (k == MARKS) return;
  marks[gpu.slot].name[k] = name;
  marks[gpu.slot].count = k + 1;
  // Any report carries the clock. The dedicated clock report faults.
  rsxSetReport(gpu.list, GCM_ZPASS_PIXEL_CNT, gpu.slot * MARKS + (u32)k);
}
int gpu_timings(const char **names, float *ms, int most) {
  int n = timing_count < most ? timing_count : most;
  memcpy(names, timing_name, (size_t)n * sizeof *names);
  memcpy(ms, timing_ms, (size_t)n * sizeof *ms);
  return n;
}

void gpu_read_display(host_shot *shot) {
  rsxSetTransferImage(gpu.fifo, GCM_TRANSFER_LOCAL_TO_MAIN, shot_offset, display_pitch, 0, 0,
                      display_offset[display_last], display_pitch, 0, 0, gpu.tv_width, gpu.tv_height, 4);
  gpu_idle();
  *shot = (host_shot){ shot_pixels, gpu.tv_width, gpu.tv_height, display_pitch };
}
