// scene.c: see scene.h.
//
// Passes: sun depth (near and far halves of one map), the mirror, depth, the
// forward pass, sky and blended parts, bloom, then the picture with the quads.
// The forward pass writes display colour, so antialiasing resolves tones the
// eye sees; what glows is told by its nearness to white.
#include "scene.h"
#include "gpu.h"
#include "pack.h"
#include "trace.h"
#include "streams.h"
#include "trim.h"
#include "areas.h"
#include <altivec.h>
#include <malloc.h>
#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define MOST_BONES 60
#define MOST_DRAWS 8192
#define MOST_SKIES 16
#define PROGRAMS 96
#define SHADOW_SIZE 1024
#define WIDTH 1440              // of the forward pass at most
#define HEIGHT 810
#define LEAST 0.54f
#define MIRROR_W 640
#define MIRROR_H 360
// The soft picture of the mirror: for ground that is wet but not a puddle.
#define SOFT_W 96
#define SOFT_H 54
#define AREAS_SPARE (3u << 20)

enum { UNIT_SHADOW = 8, UNIT_MIRROR = 9, UNIT_MIRROR_SOFT = 10, UNIT_ABOVE = 11, UNIT_AROUND = 15 };
// Rows of the per-draw constants, as shaders/engine.cg lists them.
enum { O_PART, O_MATRIX, O_VALUE = 4, O_POSE = 8, O_HIGH = 9, O_CAST = 10, O_LIGHT = 8, O_COLOR = 11, O_AROUND = 14 };

typedef struct program { char name[16]; gpu_vertex_program v; gpu_fragment_program f; bool vertex, ok; } program;
typedef struct draw { u32 key; u16 part; u8 node, lights, level, takes, pad[2]; } draw;      // takes: a program of that pass, instead of the usual one
typedef struct list { draw *d; u32 count, triangles; int pass; } list;
typedef struct material { program *v[PACK_PASSES], *f[PACK_PASSES]; } material;

static char root[128];
static pack_texture *texture_info;
static gpu_texture *textures;
static pack_material *materials;
static material *linked;
static pack_layout *layouts;
static pack_model *models;
static pack_part *parts;
static pack_cells *cells;
static const pack_cluster *clusters;
static const pack_group4 *groups;
static const pack_run *runs, *links;
static vector bool int *coarse;                  // of each group, for the view that is gathered
static const u8 *index_data;
static u32 texture_count, material_count, layout_count, model_count, part_count, group_count, run_count, link_count;
static u32 indices;
static trace_scene ray_scene;
static program programs[PROGRAMS];
static int program_count;
static gpu_texture *hud;

static scene_view view;
static scene_baked baked;
static scene_light lights[SCENE_MOST_LIGHTS];
static scene_node nodes[SCENE_MOST_NODES];
static float node_scale[SCENE_MOST_NODES];        // how many times its size a node's matrix makes it
static scene_pose poses[SCENE_MOST_POSES];
static float bones[SCENE_MOST_POSES][MOST_BONES * 3][4] __attribute__((aligned(16)));
static const float (*pose_rows)[4];
static scene_quad quads[SCENE_MOST_QUADS];
static int light_count, node_count, pose_count, quad_count;
static gpu_param *app_param[SCENE_MOST_PARAMS];
static int app_rows[SCENE_MOST_PARAMS], app_params;
static u32 model_ids[SCENE_MOST_MODELS];
// For finding what the GPU trips over: which passes run, and which parts.
static float tune_app[4];
static float tune_passes = 127, tune_scale, tune_detail = 1, tune_trim = 1, tune_rays = 1;
// Of a prepared scene: two pixels of error in a picture this fine look the same on a television as one, for a quarter less to do.
static float tune_still = 0.5f, tune_relief = PACK_RELIEF;
static u32 wide = WIDTH, high = HEIGHT;           // of this frame
static float fine = 1;                            // how much of the packed detail so many lines show

static gpu_target shadow, main_target, mirror, half, soft, bloom[3], glance, sky_side;
static u8 *glances[GPU_SLOTS];
static u32 glance_offset[GPU_SLOTS];
static float glanced[GPU_SLOTS];
static program *quad_v, *quad_f, *post_v, *down_f, *blur_f, *present_f, *small_f, *soft_f, *average_f, *traced_f;
static bool mirrored;                             // there is a mirror, and the eye is before it
static const gpu_texture *traced_colors, *traced_depths;   // what rays found in it, if they did
static bool traced;
static gpu_texture black;
static float traced_share = 1;
static list camera_list, mirror_list, near_list, far_list, side_list, above_list;
// Traced pictures of what is around some nodes, and which one each node uses.
typedef struct vista { const gpu_texture *picture; float at[4]; int node; } vista;
static vista vistas[TRACE_ROUNDS];
static int vista_count;
static u8 around[SCENE_MOST_NODES];
static bool shiny[SCENE_MOST_MODELS];             // models with a program that looks at one
static u32 still_skies[MOST_SKIES];               // parts of model 0 that rays see behind everything
static int still_sky_count;
// What nodes keep from the ground, from above: where each is in that picture, and how far its shadow gets.
#define ABOVE_SIZE 768                            // twice that of console/still/src/above.rs
static gpu_target over;
static float over_row[3][4];                      // from the world: across, down, and metres over the ground
static struct { float at[2], far; } spots[SCENE_MOST_NODES];
static int spot_count;
static draw *sort_space;
static scene_window windows[SCENE_MOST_WINDOWS];
static gpu_target panes[SCENE_MOST_WINDOWS];
static int window_count;
static char status[768] = "{}";

static float dot3(const float *a, const float *b) { return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]; }
static void cross(float *to, const float *a, const float *b) {
  for (int i = 0, j = 1, k = 2; i < 3; j = k, k = i, i++) to[i] = a[j] * b[k] - a[k] * b[j];
}

// ---- files ----

static void *read_file(const char *name, u32 *bytes) {
  char path[192];
  snprintf(path, sizeof path, "%s/%s", root, name);
  FILE *f = fopen(path, "rb");
  if (!f) { host_log("scene: %s is missing", path); return NULL; }
  fseek(f, 0, SEEK_END);
  long n = ftell(f);
  fseek(f, 0, SEEK_SET);
  void *p = memalign(128, (size_t)n + 128);
  if (p && fread(p, 1, (size_t)n, f) != (size_t)n) { free(p); p = NULL; }
  fclose(f);
  if (bytes) *bytes = (u32)n;
  return p;
}
static bool load_program(program *p) {
  char file[48];
  snprintf(file, sizeof file, "shaders/%.16s.%s", p->name, p->vertex ? "vpo" : "fpo");
  void *data = read_file(file, NULL);
  if (!data) return false;
  void *old = p->vertex ? (void *)p->v.vp : (void *)p->f.fp;
  if (p->vertex) gpu_vertex_program_init(&p->v, data);
  else if (!gpu_fragment_program_init(&p->f, data)) return false;
  free(old);
  return true;
}
static program *find_program(const char *name, bool vertex) {
  if (!name[0]) return NULL;
  for (int i = 0; i < program_count; i++)
    if (programs[i].vertex == vertex && !strncmp(programs[i].name, name, 16)) return programs[i].ok ? &programs[i] : NULL;
  if (program_count == PROGRAMS) return NULL;
  program *p = &programs[program_count++];
  strncpy(p->name, name, sizeof p->name);
  p->vertex = vertex;
  p->ok = load_program(p);
  return p->ok ? p : NULL;
}
static program_pair find_pair(const char *vertex, const char *fragment) {
  program *v = find_program(vertex, true), *f = find_program(fragment, false);
  return (program_pair){ v ? &v->v : NULL, f ? &f->f : NULL };
}
void scene_reload(void) {
  gpu_idle();
  int ok = 0;
  for (int i = 0; i < program_count; i++) ok += load_program(&programs[i]);
  host_log("scene: %d of %d programs read again", ok, program_count);
}

// ---- loading ----

static void progress(float done) {
  gcmContextData *c = gpu_begin();
  gpu_display_begin();
  rsxSetColorMask(c, GCM_COLOR_MASK_R | GCM_COLOR_MASK_G | GCM_COLOR_MASK_B | GCM_COLOR_MASK_A);
  u32 w = gpu.tv_width, h = gpu.tv_height, x = w * 3 / 8, y = h * 9 / 10;
  const struct { u32 color, x, y, w, h; } box[3] = {
    { 0xff0b0c0f, 0, 0, w, h }, { 0xff24262b, x, y, w / 4, 4 }, { 0xffd9a566, x, y, (u32)((float)w / 4 * done), 4 },
  };
  for (int i = 0; i < 3; i++) {
    if (!box[i].w) continue;
    rsxSetScissor(c, (u16)box[i].x, (u16)box[i].y, (u16)box[i].w, (u16)box[i].h);
    rsxSetClearColor(c, box[i].color);
    rsxClearSurface(c, GCM_CLEAR_R | GCM_CLEAR_G | GCM_CLEAR_B | GCM_CLEAR_A);
  }
  gpu_end();
}

static u32 load_total, load_done;
static void loaded(u32 bytes) {
  u32 before = load_done;
  load_done += bytes;
  if (before >> 23 != load_done >> 23) progress((float)load_done / (float)load_total);
}
static bool load_pack(const char *name, u32 *texels_offset) {
  char path[192];
  snprintf(path, sizeof path, "%s/%s", root, name);
  FILE *f = fopen(path, "rb");
  if (!f) { host_log("scene: no %s", name); return false; }
  static pack_header h;
  if (fread(&h, sizeof h, 1, f) != 1 || h.magic != PACK_MAGIC) { host_log("scene: not a scene file"); fclose(f); return false; }
  const u32 block = 1u << 20;
  void *buffer = memalign(128, block);
  u32 texels = 0;
  load_total = load_done = 0;
  for (u32 i = 0; i < h.sections; i++) load_total += h.section[i].bytes;
  u64 t0 = host_ticks();
  for (u32 i = 0; i < h.sections; i++) {
    const pack_section *s = &h.section[i];
    fseek(f, (long)s->offset, SEEK_SET);
    if (s->tag == PACK_VERTICES) {
      const pack_model *still = model_count ? &models[0] : &(pack_model){ .count = 0 };
      if (!streams_read(f, s->bytes, parts, part_count, still->first, still->count, materials, layouts, loaded)) {
        host_log("scene: no room for %u KiB of vertices", s->bytes >> 10);
        return false;
      }
      continue;
    }
    bool video = s->tag == PACK_TEXELS;
    u32 offset = 0;
    // The RSX reads indices from main memory, which has the room.
    u8 *to = video ? gpu_vram(s->bytes + 128, 128, &offset) : s->tag == PACK_INDICES ? gpu_main(s->bytes + 128, &offset) : memalign(256, s->bytes + 16);
    if (!to) { host_log("scene: no room for section %u, %u KiB", i, s->bytes >> 10); return false; }
    for (u32 at = 0; at < s->bytes;) {
      u32 n = s->bytes - at < block ? s->bytes - at : block;
      if (fread(video ? buffer : to + at, 1, n, f) != n) { host_log("scene: short read in section %u", i); return false; }
      if (video) memcpy(to + at, buffer, n);
      at += n;
      loaded(n);
    }
    switch (s->tag) {
      case PACK_TEXTURES: texture_info = (void *)to; texture_count = s->count; break;
      case PACK_TEXELS: texels = offset; break;
      case PACK_MATERIALS: materials = (void *)to; material_count = s->count; break;
      case PACK_LAYOUTS: layouts = (void *)to; layout_count = s->count; break;
      case PACK_MODELS: models = (void *)to; model_count = s->count; break;
      case PACK_PARTS: parts = (void *)to; part_count = s->count; break;
      case PACK_INDICES: indices = offset; index_data = to; break;
      case PACK_CLUSTERS: clusters = (void *)to; break;
      case PACK_CELLS: cells = (void *)to; break;
      case PACK_GROUPS: groups = (void *)to; group_count = s->count; coarse = memalign(128, s->count * 16); break;
      case PACK_RUNS: runs = (void *)to; run_count = s->count; break;
      case PACK_LINKS: links = (void *)to; link_count = s->count; break;
      case PACK_POSES: pose_rows = (void *)to; break;
      case PACK_RAYS: memcpy(ray_scene.centre, to, 16); break;
      case PACK_NODES: ray_scene.nodes = WORK_ADDRESS(to); break;
      case PACK_TRIANGLES: ray_scene.triangles = WORK_ADDRESS(to); ray_scene.count = s->count; break;
      case PACK_LIT: ray_scene.lights = WORK_ADDRESS(to); break;
    }
  }
  fclose(f);
  free(buffer);
  host_sync();
  host_log("scene: %s, %u MiB in %.1f s", name, load_total >> 20, host_seconds(host_ticks() - t0));
  if (texels_offset) *texels_offset = texels;
  return true;
}
static void make_textures(u32 texels) {
  textures = calloc(texture_count, sizeof *textures);
  for (u32 i = 0; i < texture_count; i++) {
    const pack_texture *p = &texture_info[i];
    gpu_texture *t = &textures[i];
    gpu_texture_init(t, p->format, p->width, p->height, p->mips, p->pitch, GCM_LOCATION_RSX, texels + p->offset);
    if (p->dimension == 3) { t->t.dimension = GCM_TEXTURE_DIMS_3D; t->t.depth = p->depth; }
    if (p->dimension == 6) t->t.cubemap = GCM_TRUE;
    if (p->wrap) t->wrap_u = t->wrap_v = GCM_TEXTURE_REPEAT;
    t->aniso = p->aniso;
    t->gamma = p->gamma;
    if (!strcmp(p->name, "hud")) hud = t;
  }
}

static bool link_materials(void) {
  linked = calloc(material_count, sizeof *linked);
  for (u32 i = 0; i < material_count; i++) {
    for (int k = 0; k < PACK_PASSES; k++) {
      linked[i].v[k] = find_program(materials[i].program[k][0], true);
      linked[i].f[k] = find_program(materials[i].program[k][1], false);
      if (materials[i].program[k][0][0] && (!linked[i].v[k] || !linked[i].f[k])) {
        host_log("scene: material %s has no program for pass %d", materials[i].name, k);
        return false;
      }
    }
    // Fall back to fewer lights rather than to no picture.
    for (int k = PACK_FORWARD_1; k <= PACK_MATTE_3; k++)
      if (k != PACK_MATTE && !linked[i].v[k]) { linked[i].v[k] = linked[i].v[k - 1]; linked[i].f[k] = linked[i].f[k - 1]; }
  }
  for (u32 i = 0; i < model_count && i < SCENE_MOST_MODELS; i++)
    for (u32 k = models[i].first; k < models[i].first + models[i].count; k++) {
      for (int pass = PACK_FORWARD; pass <= PACK_FAR_LIT; pass++) {
        const program *f = linked[parts[k].material].f[pass];
        shiny[i] |= f && f->f.samplers >> UNIT_AROUND & 1;
      }
      if (!i && materials[parts[k].material].flags & PACK_SKY && still_sky_count < MOST_SKIES) still_skies[still_sky_count++] = k;
    }
  bool any = false;
  for (u32 i = 0; i < material_count; i++) any |= linked[i].v[PACK_ABOVE] != NULL;
  if (any) {
    if (!gpu_target_init(&over, ABOVE_SIZE, ABOVE_SIZE, true, GCM_SURFACE_A8R8G8B8, false, false, false)) return false;
    above_list.d = malloc(MOST_DRAWS * sizeof(draw));
  }
  return true;
}

bool scene_open(const char *directory) {
  snprintf(root, sizeof root, "%s", directory);
  progress(0);
  // The forward target first: it gets the tiles and the depth culling memory.
  if (!gpu_target_init(&main_target, WIDTH, HEIGHT, true, GCM_SURFACE_A8R8G8B8, true, true, true)
      || !gpu_target_init(&shadow, SHADOW_SIZE * 2, SHADOW_SIZE, false, 0, true, false, true)
      || !gpu_target_init(&mirror, MIRROR_W, MIRROR_H, true, GCM_SURFACE_A8R8G8B8, true, false, true)
      || !gpu_target_init(&half, MIRROR_W / 4, MIRROR_H / 4, true, GCM_SURFACE_A8R8G8B8, false, false, false)
      || !gpu_target_init(&panes[0], WINDOW_W, WINDOW_H, true, GCM_SURFACE_A8R8G8B8, true, false, false)
      || !gpu_target_init(&panes[1], WINDOW_W, WINDOW_H, true, GCM_SURFACE_A8R8G8B8, true, false, false)
      || !gpu_target_init(&soft, SOFT_W, SOFT_H, true, GCM_SURFACE_A8R8G8B8, false, false, false)
      || !gpu_target_init(&bloom[0], WIDTH / 4, HEIGHT / 4, true, GCM_SURFACE_A8R8G8B8, false, false, false)
      || !gpu_target_init(&bloom[1], WIDTH / 8, HEIGHT / 8, true, GCM_SURFACE_A8R8G8B8, false, false, false)
      || !gpu_target_init(&bloom[2], WIDTH / 8, HEIGHT / 8, true, GCM_SURFACE_A8R8G8B8, false, false, false)
      || !gpu_target_init(&glance, GLANCE_W, GLANCE_H, true, GCM_SURFACE_A8R8G8B8, false, false, false)
      || !gpu_target_init(&sky_side, TRACE_SKY, TRACE_SKY, true, GCM_SURFACE_A8R8G8B8, false, false, false)) return false;
  shadow.depth.compare = GCM_TEXTURE_ZFUNC_GEQUAL; // the unit compares stored with given, not given with stored
  u32 texels = 0;
  if (!load_pack("scene.pak", &texels)) return false;
  if (model_count) trim_open(parts, models[0].first, models[0].count, index_data, clusters);
  make_textures(texels);
  if (!link_materials()) return false;
  host_log("scene: %u textures, %u materials, %u models, %u parts", texture_count, material_count, model_count, part_count);
  if (load_pack("rays.pak", NULL) && ray_scene.count) trace_open(&ray_scene);
  work_open();
  quad_v = find_program("quad", true);
  quad_f = find_program("quad", false);
  post_v = find_program("post", true);
  down_f = find_program("down", false);
  blur_f = find_program("blur", false);
  // Of a pack whose ground shows some of the mirror as a rough film does.
  small_f = find_program("small", false);
  soft_f = find_program("soft", false);
  present_f = find_program("present", false);
  average_f = find_program("average", false);
  traced_f = find_program("traced", false);
  if (!quad_v || !quad_f || !post_v || !down_f || !blur_f || !present_f || !average_f || !traced_f) return false;
  u32 offset;
  void *none = gpu_shared(4 * 4 * 4, 128, &offset);
  if (!none) return false;
  memset(none, 0, 4 * 4 * 4);
  gpu_texture_init(&black, GCM_TEXTURE_FORMAT_A8R8G8B8 | GCM_TEXTURE_FORMAT_LIN | GCM_TEXTURE_FORMAT_NRM, 4, 4, 1, 16, GCM_LOCATION_CELL, offset);
  for (int i = 0; i < GPU_SLOTS; i++) {
    glances[i] = gpu_shared(GLANCE_W * GLANCE_H * 4, 128, &glance_offset[i]);
    if (!glances[i]) return false;
    memset(glances[i], 0, GLANCE_W * GLANCE_H * 4);
  }
  // What the renderer has not taken, but for a little that programs read again may need.
  areas_open(root, gpu.vram_free - AREAS_SPARE, find_pair);
  host_tune_add("a", &tune_app[0]);
  host_tune_add("b", &tune_app[1]);
  host_tune_add("c", &tune_app[2]);
  host_tune_add("d", &tune_app[3]);
  host_tune_add("passes", &tune_passes);
  host_tune_add("scale", &tune_scale);
  host_tune_add("trim", &tune_trim);
  host_tune_add("rays", &tune_rays);
  host_tune_add("detail", &tune_detail);
  host_tune_add("still", &tune_still);   // of a prepared scene alone
  host_tune_add("relief", &tune_relief);
  camera_list.d = malloc(MOST_DRAWS * sizeof(draw));
  mirror_list.d = malloc(MOST_DRAWS * sizeof(draw));
  near_list.d = malloc(MOST_DRAWS * sizeof(draw));
  far_list.d = malloc(MOST_DRAWS * sizeof(draw));
  side_list.d = malloc(MOST_DRAWS / 64 * sizeof(draw));
  sort_space = malloc(MOST_DRAWS * sizeof(draw));
  host_log("scene: %d programs, %u MiB of video memory left, %u of main memory", program_count, gpu.vram_free >> 20, host_memory_left() >> 20);
  return true;
}

// ---- the app's side ----

static void names(const char *text, size_t bytes) {
  app_params = 0;
  for (const char *p = text; p < text + bytes && *p && app_params < SCENE_MOST_PARAMS; p += strlen(p) + 1) {
    char name[64];
    snprintf(name, sizeof name, "%s", p);
    char *colon = strchr(name, ':');
    if (colon) *colon = 0;
    gpu_param *q = gpu_param_named(name);
    app_rows[app_params] = colon ? atoi(colon + 1) : 1;
    if (app_rows[app_params] > GPU_PARAM_ROWS) app_rows[app_params] = GPU_PARAM_ROWS;
    app_param[app_params++] = q;
  }
}
static void model_names(const char *text, size_t bytes) {
  int k = 0;
  for (const char *p = text; p < text + bytes && *p && k < SCENE_MOST_MODELS; p += strlen(p) + 1, k++) {
    u32 i = 0;
    while (i < model_count && strcmp(models[i].name, p)) i++;
    if (i == model_count) host_log("scene: no model named %s", p);
    model_ids[k] = i;
  }
}
static int copy(void *to, int most, size_t size, const void *data, size_t bytes, int count) {
  static bool told;
  if (count > most) {
    if (!told) host_log("scene: %d records are more than the %d there is room for", count, most);
    told = true;
    count = most;
  }
  if (count < 0 || (size_t)count * size > bytes) count = (int)(bytes / size);
  memcpy(to, data, (size_t)count * size);
  return count;
}
void scene_submit(int channel, const void *data, size_t bytes, int count) {
  switch (channel) {
    case SCENE_NAMES: names(data, bytes); break;
    case SCENE_MODELS: model_names(data, bytes); break;
    case SCENE_VIEW: copy(&view, 1, sizeof view, data, bytes, 1); break;
    case SCENE_LIGHTS: light_count = copy(lights, SCENE_MOST_LIGHTS, sizeof lights[0], data, bytes, count); break;
    case SCENE_NODES: node_count = copy(nodes, SCENE_MOST_NODES, sizeof nodes[0], data, bytes, count); break;
    case SCENE_POSES: pose_count = copy(poses, SCENE_MOST_POSES, sizeof poses[0], data, bytes, count); break;
    case SCENE_QUADS: quad_count = copy(quads, SCENE_MOST_QUADS, sizeof quads[0], data, bytes, count); break;
    case SCENE_WINDOWS: window_count = copy(windows, SCENE_MOST_WINDOWS, sizeof windows[0], data, bytes, count); break;
    case SCENE_AREAS: areas_want(data, count < 0 ? 0 : (size_t)count * sizeof(scene_area) > bytes ? (int)(bytes / sizeof(scene_area)) : count); break;
    case SCENE_BAKED: copy(&baked, 1, sizeof baked, data, bytes, 1); break;
    case SCENE_PARAMS: {
      const float *f = data;
      size_t left = bytes / 16;
      for (int i = 0; i < app_params && left >= (size_t)app_rows[i]; i++) {
        memcpy(app_param[i]->v, f, (size_t)app_rows[i] * 16);
        f += app_rows[i] * 4;
        left -= (size_t)app_rows[i];
      }
      break;
    }
  }
}

// ---- cameras and culling ----

typedef struct camera { float row[4][4], plane[6][4], eye[3], scale; int planes; bool parallel; } camera;   // the first four planes are the sides

static void side(camera *c, int a, float sign) {
  float *p = c->plane[c->planes++];
  for (int i = 0; i < 4; i++) p[i] = c->row[3][i] + sign * c->row[a][i];
  float n = 1 / sqrtf(dot3(p, p) + 1e-20f);
  for (int i = 0; i < 4; i++) p[i] *= n;
}
static void look(camera *c, const float *right, const float *up, const float *forward, const float *eye, float fov, float aspect, float n, float f, float shows) {
  float t = 1 / tanf(fov * (float)M_PI / 360);
  const float *axis[3] = { right, up, forward };
  float k[3] = { t / aspect, t, (f + n) / (f - n) };
  for (int i = 0; i < 3; i++) {
    for (int j = 0; j < 3; j++) c->row[i][j] = axis[i][j] * k[i];
    c->row[i][3] = -dot3(axis[i], eye) * k[i];
  }
  c->row[2][3] -= 2 * f * n / (f - n);
  for (int j = 0; j < 3; j++) c->row[3][j] = forward[j];
  c->row[3][3] = -dot3(forward, eye);
  memcpy(c->eye, eye, 12);
  c->planes = 0;
  side(c, 0, 1); side(c, 0, -1); side(c, 1, 1); side(c, 1, -1); side(c, 2, -1);
  c->parallel = false;
  // Detail is packed for 720 lines and 49 degrees.
  c->scale = view.detail * tune_detail * t / 2.1943f * shows;
}
static void perspective(camera *c, const float *right, const float *up, const float *forward, const float *eye, float shows) {
  look(c, right, up, forward, eye, view.fov, (float)WIDTH / HEIGHT, view.near, view.far, shows);
}
// Orthographic, along the sun, held to whole texels so edges stay still.
static void sunlight(camera *c, float reach) {
  const float *z = view.sun;
  // Its rows level: what is flat or upright then slopes along one axis of the
  // map, which is what the hardware's offset goes by. Any will do for a sun
  // overhead.
  const float other[3] = { fabsf(z[0]) < 0.5f, fabsf(z[0]) >= 0.5f, 0 };
  float x[3];
  cross(x, view.zenith, z);
  if (dot3(x, x) < 1e-6f) cross(x, other, z);
  float n = 1 / sqrtf(dot3(x, x));
  for (int i = 0; i < 3; i++) x[i] *= n;
  float y[3];
  cross(y, z, x);
  float focus[3], ahead = reach * 0.62f;
  for (int i = 0; i < 3; i++) focus[i] = view.eye[i] + view.forward[i] * ahead;
  float texel = 2 * reach / SHADOW_SIZE;
  float cx = floorf(dot3(x, focus) / texel) * texel, cy = floorf(dot3(y, focus) / texel) * texel;
  float step = view.shadow_depth / 32, cz = floorf(dot3(z, focus) / step) * step, k = 1 / reach, d = 1 / view.shadow_depth;
  for (int j = 0; j < 3; j++) { c->row[0][j] = x[j] * k; c->row[1][j] = y[j] * k; c->row[2][j] = -z[j] * d; c->row[3][j] = 0; }
  c->row[0][3] = -cx * k; c->row[1][3] = -cy * k; c->row[2][3] = cz * d; c->row[3][3] = 1;
  c->planes = 0;
  side(c, 0, 1); side(c, 0, -1); side(c, 1, 1); side(c, 1, -1);
  memcpy(c->eye, view.eye, 12);
  c->parallel = true;
  c->scale = view.detail * tune_detail * 0.8f;
}

static bool inside(const camera *c, const float *center, const float *half_size) {
  for (int i = 0; i < c->planes; i++) {
    const float *p = c->plane[i];
    float d = dot3(p, center) + p[3];
    float r = fabsf(p[0]) * half_size[0] + fabsf(p[1]) * half_size[1] + fabsf(p[2]) * half_size[2];
    if (d < -r) return false;
  }
  return true;
}
static int level_at(float distance) {
  union { float f; u32 u; } v = { distance };
  int e = (int)(v.u >> 23) - 128;                 // floor(log2 distance) - 1
  return e < 0 ? 0 : e >= PACK_LEVELS ? PACK_LEVELS - 1 : e;
}
static draw *add(list *l, u32 pass, float distance, u32 part, u32 node, u32 light, int level) {
  if (l->count == MOST_DRAWS) return NULL;
  // The logarithm of the distance, from 1/64 to 1024.
  union { float f; u32 u; } v = { fmaxf(distance, 0.015625f) };
  u32 far = (v.u - (121u << 23)) >> 12, m = parts[part].material & 63;
  if (far > 0x7fff) far = 0x7fff;
  // Near to far in steps of half an octave, by material inside a step.
  v.f = distance + 1;
  u32 step = pass == 1 ? (v.u >> 22) - 254 : 0;
  if (step > 14) step = 14;
  if (pass == 1 && parts[part].under >= PACK_BURIED) step = 15;
  if (pass == 3) far = 0x7fff - far;              // blended parts from the back
  draw *d = &l->d[l->count++];
  d->key = pass << 30 | step << 26 | m << 20 | light << 18 | far;
  d->part = (u16)part;
  d->node = (u8)node;
  d->lights = (u8)light;
  d->level = (u8)level;
  d->takes = 0;
  return d;
}

static int active_lights(const pack_part *p) {
  int n = 0;
  while (n < 3 && p->light[n] != 255) n++;
  int on = 0;
  for (int i = 0; i < n; i++) {
    const float *c = lights[p->light[i]].color;
    if (p->light[i] < light_count && (c[0] > 0 || c[1] > 0 || c[2] > 0)) on = i + 1;
  }
  return on;
}
static const u8 *cell_bits(void) {
  if (!cells) return NULL;
  u32 at = 0;
  for (int i = 2; i >= 0; i--) {
    float k = floorf((view.eye[i] - cells->first[i]) / cells->step[i] + 0.5f);
    if (k < 0 || k >= (float)cells->count[i]) return NULL;
    at = at * cells->count[i] + (u32)k;
  }
  const u8 *cell = (const u8 *)(cells + 1) + at * cells->bytes;
  return cell[cells->bytes - 1] ? cell : NULL;    // the last byte says the cell was surveyed
}

static float part_distance(const camera *c, const float *center, const pack_part *p) {
  float d = 0;
  for (int i = 0; i < 3; i++) {
    float e = fabsf(c->eye[i] - center[i]) - p->half[i];
    if (e > 0) d += e * e;
  }
  return sqrtf(d);
}
// What the frame's poses come to, one set of matrices each. Blending the
// matrices gives the same surface as blending the posed vertices.
static inline vector float splat(float f) {
  union { float f[4]; vector float v; } a = { { f, f, f, f } };
  return a.v;
}
static void blend_poses(void) {
  for (int n = 0; n < node_count; n++) {
    int k = (int)nodes[n].pose;
    u32 id = model_ids[(int)nodes[n].model & 63];
    if (k < 0 || k >= pose_count || id >= model_count || !models[id].bones) continue;
    u32 rows = models[id].bones * 3;
    vector float *to = (vector float *)bones[k];
    for (int f = 0; f < 4; f++) {
      const vector float *from = (const vector float *)&pose_rows[models[id].poses + (u32)poses[k].frame[f] * rows];
      vector float w = splat(poses[k].weight[f]), zero = splat(0);
      if (f && poses[k].weight[f] == 0) continue;
      for (u32 i = 0; i < rows; i++) to[i] = vec_madd(from[i], w, f ? to[i] : zero);
    }
  }
}
static void measure_nodes(void) {
  for (int n = 0; n < node_count; n++) {
    float most = 0;
    for (int j = 0; j < 3; j++) {
      const float c[3] = { nodes[n].matrix[0][j], nodes[n].matrix[1][j], nodes[n].matrix[2][j] };
      most = fmaxf(most, dot3(c, c));
    }
    node_scale[n] = sqrtf(most);
  }
}
// Whether any of a node can be in view.
static bool node_inside(const camera *c, int n, const pack_model *m, const float *at) {
  float r = m->radius * node_scale[n], half_size[3] = { r, r, r };
  return r >= 1e5f || inside(c, at, half_size);
}
// How far down the light's way, so what is lit first is drawn first.
static float sun_order(const float *at) {
  float e[3] = { view.eye[0] - at[0], view.eye[1] - at[1], view.eye[2] - at[2] };
  return fmaxf(view.shadow_depth + dot3(e, view.sun), 0);
}
// From a place as seen from the eye into the picture of the sun's depths: `cast0` to `cast4` of a program (threert-vc4's
// compiler/src/cg.ts, `compileRsx`). Of a node the first three are along its own axes.
static float cast_row[5][4];
// Which groups are good enough for a view: their error is under two pixels there (`tune_still`).
static void decide(const camera *c) {
  vector float eye[3] = { splat(c->eye[0]), splat(c->eye[1]), splat(c->eye[2]) }, scale = splat(c->scale * tune_still), zero = splat(0);
  for (u32 i = 0; i < group_count; i++) {
    const pack_group4 *g = &groups[i];
    __asm__ volatile("dcbt 0,%0" : : "r"((const char *)g + 512));
    vector float d = zero, away = vec_madd(vec_ld(0, g->reach), scale, zero);
    for (int a = 0; a < 3; a++) {
      vector float out = vec_max(vec_max(vec_sub(vec_ld(0, g->low[a]), eye[a]), vec_sub(eye[a], vec_ld(0, g->high[a]))), zero);
      d = vec_madd(out, out, d);
    }
    coarse[i] = vec_cmpge(d, vec_madd(away, away, zero));
  }
  u32 *good = (u32 *)coarse;
  for (u32 i = 0; i < link_count; i++) good[links[i].into] &= good[links[i].made];
}
// Whether any of it is on a part.
static bool near_shadow(const pack_part *p) {
  float at[3], reach[3];
  if (!spot_count) return false;
  for (int r = 0; r < 3; r++) {
    at[r] = dot3(over_row[r], p->center) + over_row[r][3];
    reach[r] = 0;
    for (int k = 0; k < 3; k++) reach[r] += fabsf(over_row[r][k]) * p->half[k];
  }
  if (at[2] - reach[2] > 1.1f) return false;            // no shadow gets a metre up a wall
  for (int i = 0; i < spot_count; i++)
    if (fabsf(spots[i].at[0] - at[0]) < reach[0] + spots[i].far && fabsf(spots[i].at[1] - at[1]) < reach[1] + spots[i].far) return true;
  return false;
}
// Whether all of a part is on the far side of the plane that the picture is mirrored in: there one looks under the ground.
static bool under_plane(const pack_part *p) {
  const float *n = view.plane;
  return dot3(n, p->center) + n[3] + fabsf(n[0]) * p->half[0] + fabsf(n[1]) * p->half[1] + fabsf(n[2]) * p->half[2] < 0;
}
static void gather_world(list *l, const camera *c, const u8 *bits, bool sun) {
  const bool upside = l == &mirror_list;
  const pack_model *m = &models[0];
  const u32 *good = (const u32 *)coarse;
  // The eye's own picture has other programs under shadows from above, and where the sun's have ended (`e_cast`).
  const int near = l != &camera_list ? 0 : mirrored ? PACK_NEAR : PACK_NEAR_DRY, beyond = l != &camera_list ? 0 : mirrored ? PACK_BEYOND : PACK_BEYOND_DRY, flat = l != &camera_list ? 0 : mirrored ? PACK_FLAT : PACK_FLAT_DRY;
  const float ends = view.shadows > 0 ? view.shadow_far * 1.3f : 0;
  if (group_count && !sun) decide(c);
  for (u32 i = 0; i < m->count; i++) {
    if (bits && !(i & 7) && !bits[i >> 3]) { i += 7; continue; }
    if (bits && !(bits[i >> 3] >> (i & 7) & 1)) continue;
    if (i < run_count && !sun && ((runs[i].made != PACK_NO_GROUP && !good[runs[i].made]) || (runs[i].into != PACK_NO_GROUP && good[runs[i].into]))) continue;
    const pack_part *p = &parts[m->first + i];
    __asm__ volatile("dcbt 0,%0; dcbt 0,%1" : : "r"(p + 2), "r"((const char *)(p + 3) - 16));
    u32 flags = materials[p->material].flags;
    if (sun ? flags & (PACK_NO_SHADOW | PACK_BLEND | PACK_ADD) : !linked[p->material].v[PACK_FORWARD]) continue;
    if (flags & PACK_WET && !mirrored) continue;
    // Ground that mirrors is not in the mirror.
    if (upside && (!linked[p->material].v[PACK_MIRROR] || under_plane(p))) continue;
    if (!inside(c, p->center, p->half)) continue;
    float d = part_distance(c, p->center, p);
    int level = level_at(d / c->scale);
    if (!p->level[level].count) continue;
    int k = sun ? 0 : active_lights(p);
    if (sun) d = sun_order(p->center);
    draw *made = add(l, flags & PACK_SKY ? 2 : flags & (PACK_BLEND | PACK_ADD) ? 3 : 1, d, m->first + i, 255, (u32)k, level);
    // All of a material's together: a change of programs puts the whole vertex program into the list.
    if (made && near && linked[p->material].v[near] && near_shadow(p)) { made->takes = (u8)near; made->key |= 3u << 18; }
    else if (made && beyond && d >= ends && linked[p->material].v[beyond]) { made->takes = (u8)beyond; made->key |= 2u << 18; }
    else if (made && flat && d >= tune_relief && linked[p->material].v[flat]) { made->takes = (u8)flat; made->key |= 1u << 18; }
  }
}
static void gather_nodes(list *l, const camera *c, u32 hidden, bool sun) {
  for (int n = 0; n < node_count; n++) {
    const scene_node *o = &nodes[n];
    if ((u32)o->flags & hidden) continue;
    u32 id = model_ids[(int)o->model & 63];
    if (id >= model_count) continue;
    const pack_model *m = &models[id];
    const float at[3] = { o->matrix[0][3], o->matrix[1][3], o->matrix[2][3] };
    if (!node_inside(c, n, m, at)) continue;
    for (u32 i = m->first; i < m->first + m->count; i++) {
      u32 flags = materials[parts[i].material].flags;
      if (sun && flags & (PACK_NO_SHADOW | PACK_BLEND | PACK_ADD)) continue;
      float e[3] = { at[0] - c->eye[0], at[1] - c->eye[1], at[2] - c->eye[2] }, d = sqrtf(dot3(e, e));
      int level = level_at(d / (c->scale * fmaxf(node_scale[n], 1e-6f)));
      if (!parts[i].level[level].count) continue;
      add(l, flags & PACK_SKY ? 2 : flags & (PACK_BLEND | PACK_ADD) ? 3 : 1, sun ? sun_order(at) : d, i, (u32)n, 0, level);
    }
  }
}
// Nodes whose shadow may be in the picture from above.
static void gather_above(const camera *c) {
  above_list.count = 0;
  spot_count = 0;
  if (!above_list.d) return;
  for (int r = 0; r < 3; r++) {
    const char *name[3] = { "p_over0", "p_over1", "p_over2" };
    memcpy(over_row[r], gpu_param_named(name[r])->v[0], 16);
    over_row[r][3] -= dot3(over_row[r], view.eye);      // the app counts from the eye
  }
  const float across = sqrtf(dot3(over_row[0], over_row[0]));
  if (across <= 0) return;
  for (int n = 0; n < node_count; n++) {
    const scene_node *o = &nodes[n];
    u32 id = model_ids[(int)o->model & 63];
    if (o->high < 0 || id >= model_count) continue;
    const pack_model *m = &models[id];
    const float at[3] = { o->matrix[0][3], o->matrix[1][3], o->matrix[2][3] };
    float x = dot3(over_row[0], at) + over_row[0][3], y = dot3(over_row[1], at) + over_row[1][3], far = m->radius * node_scale[n] * 2.2f * across;
    if (fmaxf(fabsf(x - 0.5f), fabsf(y - 0.5f)) > 0.5f + far) continue;
    bool any = false;
    float e[3] = { at[0] - c->eye[0], at[1] - c->eye[1], at[2] - c->eye[2] }, d = sqrtf(dot3(e, e));
    for (u32 i = m->first; i < m->first + m->count; i++) {
      if (!linked[parts[i].material].v[PACK_ABOVE]) continue;
      // Nobody sees its edge as clearly as that of the thing itself.
      int level = level_at(d * 4 / c->scale);
      if (!parts[i].level[level].count) continue;
      any = true;
      add(&above_list, materials[parts[i].material].flags & PACK_BLEND ? 3 : 1, d, i, (u32)n, 0, level);
    }
    if (any) {
      spots[spot_count].at[0] = x;
      spots[spot_count].at[1] = y;
      spots[spot_count++].far = far;
    }
  }
}
// Near to far inside a material: what is close hides what is not.
static void sort_draws(list *l) {
  static u32 bin[3][2048];
  memset(bin, 0, sizeof bin);
  for (u32 i = 0; i < l->count; i++) {
    u32 k = l->d[i].key;
    bin[0][k & 2047]++; bin[1][k >> 11 & 2047]++; bin[2][k >> 22]++;
  }
  draw *from = l->d, *to = sort_space;
  for (int b = 0; b < 3; b++) {
    u32 at = 0, shift = (u32)b * 11;
    for (int i = 0; i < 2048; i++) { u32 n = bin[b][i]; bin[b][i] = at; at += n; }
    for (u32 i = 0; i < l->count; i++) to[bin[b][from[i].key >> shift & 2047]++] = from[i];
    draw *t = from; from = to; to = t;
  }
  l->d = from;
  sort_space = to;
}

// ---- drawing ----

static struct { const program *v, *f; int material, pose, trimmed, around, still; u32 mask; } bound;

static void set_rows(const char *name, const float (*rows)[4], int n) {
  memcpy(gpu_param_named(name)->v, rows, (size_t)n * 16);
}
// How the attributes lie, the places of what stands still apart from the rest.
static void bind_layout(const pack_layout *l, u32 mask, bool still) {
  gpu_attributes_off(0xffffu & ~mask);
  for (u32 i = 0; i < l->count; i++) {
    const pack_attribute *a = &l->attribute[i];
    u32 stride = a->key ? l->posed : !still ? l->stride : a->offset < STREAM_PLACE ? STREAM_PLACE : l->stride - STREAM_PLACE;
    if (mask >> a->index & 1) gpu_attribute_format(a->index, (u8)stride, a->size, a->type);
  }
}
// And where those of one part begin, bent as `pose` has it.
static u32 *emit_streams(u32 *p, const pack_layout *l, u32 mask, const stream *s, const pack_part *part, const scene_pose *pose) {
  for (u32 i = 0; i < l->count; i++) {
    const pack_attribute *a = &l->attribute[i];
    if (!(mask >> a->index & 1)) continue;
    if (a->key) p = gpu_emit_attribute(p, a->index, s->rest + part->poses + (u32)pose->frame[a->key - 1] * part->pose + a->offset, s->where);
    else if (!s->places) p = gpu_emit_attribute(p, a->index, s->rest + a->offset, s->where);
    else if (a->offset < STREAM_PLACE) p = gpu_emit_attribute(p, a->index, s->place + a->offset, GCM_LOCATION_CELL);
    else p = gpu_emit_attribute(p, a->index, s->rest + a->offset - STREAM_PLACE, GCM_LOCATION_RSX);
  }
  return gpu_emit_invalidate(p);
}
// The scene's own indices, or the lists the SPUs make of them.
static void use_indices(bool trimmed) {
  if (bound.trimmed == trimmed) return;
  bound.trimmed = trimmed;
  gpu_index_buffer(trimmed ? trim_index_offset() : indices, GCM_LOCATION_CELL);
}
static void draw_list(list *l, const camera *c, int pass, u32 first, u32 last) {
  gcmContextData *g = gpu.list;
  bound.v = bound.f = NULL;
  bound.material = bound.pose = bound.trimmed = bound.around = bound.still = -1;
  bool trim = tune_trim > 0 && trim_running();
  bool colour = pass != PACK_DEPTH;
  for (u32 i = first; i < last; i++) {
    // A program, the constants and the commands of one draw, and the filters after the last one. The RSX's library has
    // nobody to ask for more room and stops the title for good.
    if (g->current + 8192 > g->end) {
      static bool said;
      if (!said) host_log("scene: the frame's list is full at draw %u of %u", i, last);
      said = true;
      break;
    }
    const draw *d = &l->d[i];
    const pack_part *p = &parts[d->part];
    if (i + 4 < last) __asm__ volatile("dcbt 0,%0" : : "r"(&parts[l->d[i + 4].part]));
    const pack_material *m = &materials[p->material];
    const scene_node *o = d->node == 255 ? NULL : &nodes[d->node];
    int level = d->level;
    int which = pass;
    if (pass == PACK_FORWARD) {
      int lit = d->lights == 0 ? 0 : d->lights == 1 ? 1 : 2;
      which = PACK_FORWARD + lit;
      if (!mirrored && linked[p->material].v[PACK_MATTE + lit]) which = PACK_MATTE + lit;
      int far = d->lights ? PACK_FAR_LIT : PACK_FAR;
      if ((level >= PACK_FAR_LEVEL || p->under >= PACK_BURIED) && linked[p->material].v[far]) which = far;
      if (d->takes) which = d->takes;
    }
    if (pass == PACK_MIRROR && d->lights && linked[p->material].v[PACK_MIRROR_LIT]) which = PACK_MIRROR_LIT;
    const program *v = linked[p->material].v[which], *f = linked[p->material].f[which];
    if (!v || (pass == PACK_DEPTH && !c->parallel && m->flags & PACK_NO_PREPASS)) continue;
    bool fresh = false;
    if (v != bound.v || f != bound.f) {
      gpu_use(&v->v, (gpu_fragment_program *)&f->f);
      bound.v = v; bound.f = f;
      bound.mask = v->v.vp->input_mask;
      fresh = true;
    }
    if (bound.material != (int)p->material) {
      if (bound.material < 0 || materials[bound.material].layout != m->layout) fresh = true;
      bound.material = (int)p->material;
      if (colour || m->flags & PACK_ALPHA_TEST)
        for (int k = 0; k < 8; k++) if (m->texture[k] >= 0 && f->f.samplers >> k & 1) gpu_bind_texture(k, &textures[m->texture[k]]);
      rsxSetCullFaceEnable(g, m->flags & PACK_TWO_SIDED || pass == PACK_ABOVE ? GCM_FALSE : GCM_TRUE);
      if (colour) {
        bool blend = m->flags & (PACK_BLEND | PACK_ADD);
        rsxSetBlendEnable(g, blend);
        if (blend) rsxSetBlendFunc(g, m->flags & (PACK_ADD | PACK_PREMULTIPLIED) ? GCM_ONE : GCM_SRC_ALPHA,
                                   m->flags & PACK_ADD ? GCM_ONE : GCM_ONE_MINUS_SRC_ALPHA, GCM_ZERO, GCM_ONE);
        rsxSetDepthWriteEnable(g, m->flags & PACK_NO_DEPTH_WRITE ? GCM_FALSE : GCM_TRUE);
      }
      rsxSetAlphaTestEnable(g, m->flags & PACK_ALPHA_TEST ? GCM_TRUE : GCM_FALSE);
      if (m->flags & PACK_ALPHA_TEST) rsxSetAlphaFunc(g, GCM_GEQUAL, 128);
      if (m->flags & PACK_OFFSET) rsxSetPolygonOffset(g, -1.0f, -4.0f);
      if (pass != PACK_DEPTH) rsxSetPolygonOffsetFillEnable(g, m->flags & PACK_OFFSET ? GCM_TRUE : GCM_FALSE);
    }
    const stream *from = &streams[d->part];
    if (bound.still != !!from->places) { bound.still = !!from->places; fresh = true; }
    if (fresh) bind_layout(&layouts[m->layout], bound.mask, bound.still);

    float constant[9][4];
    static const scene_pose first = { .weight = { 1 } };
    const scene_pose *bent = &first;
    constant[O_PART][0] = p->origin[0]; constant[O_PART][1] = p->origin[1]; constant[O_PART][2] = p->origin[2]; constant[O_PART][3] = p->unit;
    if (o) {
      memcpy(constant[O_MATRIX], o->matrix, 48);
      memcpy(constant[O_VALUE], o->value, 64);
      const pack_model *q = &models[model_ids[(int)o->model & 63]];
      int pose = (int)o->pose;
      if (pose >= 0 && pose < pose_count) bent = &poses[pose];
      memcpy(constant[O_POSE], bent->weight, 16);
      gpu_draw_constants(0, p->pose ? 9 : 8, constant[0]);
      if (pass == PACK_ABOVE) gpu_draw_constants(O_HIGH, 1, (const float[4]){ o->high });
      if (colour && f->f.samplers >> UNIT_SHADOW & 1) {
        float row[3][4];
        for (int r = 0; r < 3; r++) {
          for (int k = 0; k < 3; k++) row[r][k] = cast_row[r][0] * o->matrix[0][k] + cast_row[r][1] * o->matrix[1][k] + cast_row[r][2] * o->matrix[2][k];
          row[r][3] = cast_row[r][3];
        }
        gpu_draw_constants(O_CAST, 3, row[0]);
      }
      if (q->bones && pose >= 0 && pose < pose_count && pose != bound.pose) {
        gpu_bone_constants((int)q->bones * 3, bones[pose][0]);
        bound.pose = pose;
      }
    } else {
      gpu_draw_constants(0, 1, constant[0]);
      if (colour) gpu_draw_constants(O_VALUE, 1, p->value);
      if (d->lights) {
        float light[6][4] = { { 0 } };           // O_LIGHT, then O_COLOR
        for (int k = 0; k < 3; k++) {
          // One that is missing stands with the first and gives nothing, so
          // that no program has to look towards nowhere.
          const scene_light *s = &lights[p->light[k < d->lights ? k : 0]];
          memcpy(light[k], s->at, 12);
          light[k][3] = 1 / s->radius;
          if (k < d->lights) memcpy(light[O_COLOR - O_LIGHT + k], s->color, 12);
        }
        gpu_draw_constants(O_LIGHT, 6, light[0]);
      }
    }
    if (f->f.samplers >> UNIT_AROUND & 1) {
      int which = o ? around[d->node] : 0;
      if (which != bound.around) {
        bound.around = which;
        gpu_bind_texture(UNIT_AROUND, vistas[which].picture);
        gpu_draw_constants(O_AROUND, 1, vistas[which].at);
      }
    }
    g->current = emit_streams(g->current, &layouts[m->layout], bound.mask, from, p, bent);
    if (!o && trim) {
      use_indices(true);
      u32 *next = trim_draw(g->current, d->part - models[0].first, level, m->flags & PACK_TWO_SIDED);
      if (next) { g->current = next; continue; }
    }
    use_indices(false);
    g->current = gpu_emit_indexed(g->current, p->level[level].first, p->level[level].count);
    l->triangles += p->level[level].count / 3;
  }
}
// Tells the SPUs of a view before its lists are drawn. `turned` is one whose
// front faces run clockwise.
static void trim_view_of(list *l, const camera *c, u32 w, u32 h, u32 samples, bool turned) {
  trim_view v = { .wide = (float)w * 8, .high = (float)h * 8, .close = c->parallel ? 0 : view.near,
                  .turn = turned ? 0 : -1, .parallel = c->parallel };
  for (int i = 0; i < 4; i++) v.sample[i >> 1][i & 1] = samples == 1 ? 8 : i < 2 ? 4 : 12;
  for (int i = 0; i < 4; i++) {
    v.x[i] = c->row[0][i] * v.wide;
    v.y[i] = c->row[1][i] * -v.high;
    v.w[i] = c->row[3][i];
  }
  memcpy(v.eye, c->eye, 12);
  memcpy(v.plane, c->plane, sizeof v.plane);
  l->triangles = 0;
  l->pass = trim_begin(&v);
}
static void camera_params(const camera *c) {
  set_rows("e_view", c->row, 4);
  float eye[1][4] = { { c->eye[0], c->eye[1], c->eye[2], 1 } };
  set_rows("e_eye", (const float (*)[4])eye, 1);
}
static void opaque_state(void) {
  gcmContextData *g = gpu.list;
  rsxSetDepthTestEnable(g, GCM_TRUE);
  rsxSetDepthFunc(g, GCM_LEQUAL);
  rsxSetDepthWriteEnable(g, GCM_TRUE);
  rsxSetBlendEnable(g, GCM_FALSE);
  rsxSetAlphaTestEnable(g, GCM_FALSE);
  rsxSetCullFaceEnable(g, GCM_FALSE);
  rsxSetCullFace(g, GCM_CULL_BACK);
  rsxSetPolygonOffsetFillEnable(g, GCM_FALSE);
}
static const u32 ALL_COLOURS = GCM_COLOR_MASK_A | GCM_COLOR_MASK_R | GCM_COLOR_MASK_G | GCM_COLOR_MASK_B;
static void draw_windows(void) {
  gcmContextData *g = gpu.list;
  for (int i = 0; i < window_count; i++) {
    const scene_window *w = &windows[i];
    u16 across = (u16)fminf(w->width, WINDOW_W), down = (u16)fminf(w->height, WINDOW_H);
    if (w->fresh > 0 && across && down) {
      camera c;
      look(&c, w->right, w->up, w->forward, w->eye, w->fov, (float)across / down, w->near, view.far, 1);
      gpu_target_resize(&panes[i], across, down);
      gpu_target_begin(&panes[i]);
      opaque_state();
      rsxSetColorMask(g, ALL_COLOURS);
      rsxSetClearDepthStencil(g, 0xffffff00u);
      rsxSetClearColor(g, 0);
      rsxClearSurface(g, GCM_CLEAR_R | GCM_CLEAR_G | GCM_CLEAR_B | GCM_CLEAR_A | GCM_CLEAR_Z | GCM_CLEAR_S);
      camera_params(&c);
      areas_gather(&(areas_seen){ c.plane, c.planes, c.eye });
      areas_draw(false);
      areas_draw(true);
    }
    if (w->unit > 0 && panes[i].color.t.width) gpu_bind_texture((int)w->unit, &panes[i].color);
  }
  if (window_count) { rsxInvalidateTextureCache(g, GCM_INVALIDATE_TEXTURE); gpu_mark("windows"); }
}

// Where the sun's two maps are for this view: what follows needs that whether they are drawn or not.
static camera sun_near, sun_far;
static void aim_sun(void) {
  if (dot3(view.sun, view.sun) < 0.5f) { view.sun[0] = view.sun[2] = 0; view.sun[1] = 1; }
  // Metres to each side of their middle, and before and behind it.
  if (view.shadow_near <= 0) view.shadow_near = 16;
  if (view.shadow_far <= 0) view.shadow_far = 62;
  if (view.shadow_depth <= 0) view.shadow_depth = 110;
  sunlight(&sun_near, view.shadow_near);
  sunlight(&sun_far, view.shadow_far);
  // World to the map: u over both halves, v down, depth in 0..1.
  float rows[5][4];
  for (int j = 0; j < 4; j++) {
    rows[0][j] = sun_near.row[0][j] * 0.25f; rows[1][j] = sun_near.row[1][j] * -0.5f; rows[2][j] = sun_near.row[2][j] * 0.5f;
  }
  rows[0][3] += 0.25f; rows[1][3] += 0.5f; rows[2][3] += 0.5f;
  float s = view.shadow_near / view.shadow_far;
  rows[3][0] = s; rows[3][1] = s;
  // u' = 0.5 + (u - 0.25) s + shift
  rows[3][2] = 0.75f - 0.25f * s + (sun_far.row[0][3] - sun_near.row[0][3] * s) * 0.25f;
  rows[3][3] = 0.5f - 0.5f * s + (sun_far.row[1][3] - sun_near.row[1][3] * s) * -0.5f;
  rows[4][0] = (sun_far.row[2][3] - sun_near.row[2][3]) * 0.5f;
  rows[4][1] = 1.0f / (SHADOW_SIZE * 2); rows[4][2] = 1.0f / SHADOW_SIZE; rows[4][3] = 0;
  set_rows("e_shadow", (const float (*)[4])rows, 5);
  memcpy(cast_row, rows, sizeof cast_row);
  // The same for what only the far half holds.
  for (int j = 0; j < 4; j++) {
    rows[0][j] = sun_far.row[0][j] * 0.25f; rows[1][j] = sun_far.row[1][j] * -0.5f; rows[2][j] = sun_far.row[2][j] * 0.5f;
  }
  rows[0][3] += 0.75f; rows[1][3] += 0.5f; rows[2][3] += 0.5f;
  set_rows("e_shadow_far", (const float (*)[4])rows, 3);
  // And from what the eye sees. A place is in one of them as far from it as the farther one is wide, and a third more.
  for (int r = 0; r < 3; r++) cast_row[r][3] += dot3(cast_row[r], view.eye);
  cast_row[4][1] = 1 / (1.69f * view.shadow_far * view.shadow_far);
  cast_row[4][2] = -1 / sqrtf(dot3(cast_row[2], cast_row[2]));
  cast_row[4][3] = 0;
  set_rows("e_cast", (const float (*)[4])cast_row, 5);
}
static void draw_shadows(void) {
  gcmContextData *g = gpu.list;
  gpu_target_begin(&shadow);
  rsxSetColorMask(g, 0);
  opaque_state();
  rsxSetClearDepthStencil(g, 0xffff);
  rsxClearSurface(g, GCM_CLEAR_Z);
  rsxSetPolygonOffsetFillEnable(g, GCM_TRUE);
  const struct { camera *c; list *l; int x; const char *name; } half_map[2] = {
    { &sun_near, &near_list, 0, "sun near" }, { &sun_far, &far_list, SHADOW_SIZE, "sun far" },
  };
  for (int i = 0; i < 2; i++) {
    list *l = half_map[i].l;
    l->count = 0;
    if (view.world > 0) gather_world(l, half_map[i].c, NULL, true);
    gather_nodes(l, half_map[i].c, 4, true);
    sort_draws(l);
    gpu_viewport(half_map[i].x, 0, SHADOW_SIZE, SHADOW_SIZE);
    camera_params(half_map[i].c);
    rsxSetPolygonOffset(g, 1.6f, 2.0f);
    trim_view_of(l, half_map[i].c, SHADOW_SIZE, SHADOW_SIZE, 1, false);
    draw_list(l, half_map[i].c, PACK_DEPTH, 0, l->count);
    gpu_mark(half_map[i].name);
  }
  rsxSetColorMask(g, ALL_COLOURS);
  rsxInvalidateTextureCache(g, GCM_INVALIDATE_TEXTURE);
}

static void draw_above(const camera *eye) {
  gcmContextData *g = gpu.list;
  gather_above(eye);
  if (!spot_count) return;
  sort_draws(&above_list);
  camera c = { .parallel = true, .scale = eye->scale };
  for (int j = 0; j < 4; j++) {
    c.row[0][j] = 2 * over_row[0][j] - (j == 3);
    c.row[1][j] = (j == 3) - 2 * over_row[1][j];
  }
  c.row[3][3] = 1;
  memcpy(c.eye, view.eye, 12);
  gpu_target_begin(&over);
  opaque_state();
  rsxSetColorMask(g, ALL_COLOURS);
  rsxSetDepthTestEnable(g, GCM_FALSE);
  rsxSetClearColor(g, 0xffffffffu);
  rsxClearSurface(g, GCM_CLEAR_R | GCM_CLEAR_G | GCM_CLEAR_B | GCM_CLEAR_A);
  camera_params(&c);
  draw_list(&above_list, &c, PACK_ABOVE, 0, above_list.count);
  rsxInvalidateTextureCache(g, GCM_INVALIDATE_TEXTURE);
  gpu_mark("above");
}

static void see_mirror(camera *c) {
  const float *n = view.plane;
  float axis[3][3], eye[3];
  const float *from[3] = { view.right, view.up, view.forward };
  for (int a = 0; a < 3; a++) {
    float k = 2 * dot3(n, from[a]);
    for (int i = 0; i < 3; i++) axis[a][i] = from[a][i] - k * n[i];
  }
  float k = 2 * (dot3(n, view.eye) + n[3]);
  for (int i = 0; i < 3; i++) eye[i] = view.eye[i] - k * n[i];
  perspective(c, axis[0], axis[1], axis[2], eye, MIRROR_H / 720.0f);
  c->scale *= view.mirror;
  // What stands still can be left to the rays.
  trace_view v = { .near = view.near, .far = view.far };
  float t = tanf(view.fov * (float)M_PI / 360);
  for (int i = 0; i < 3; i++) {
    v.eye[i] = eye[i];
    v.right[i] = axis[0][i] * t * WIDTH / HEIGHT;
    v.up[i] = axis[1][i] * t;
    v.forward[i] = axis[2][i];
  }
  memcpy(v.plane, n, 16);
  traced = view.world > 0 && tune_rays > 0 && trace_mirror(&v, traced_share, &traced_colors, &traced_depths);
}
static void draw_mirror(const u8 *bits, const camera *seen) {
  gcmContextData *g = gpu.list;
  camera c = *seen;
  mirror_list.count = 0;
  if (view.world > 0 && !traced) gather_world(&mirror_list, &c, bits, false);
  gather_nodes(&mirror_list, &c, 2, false);
  sort_draws(&mirror_list);
  gpu_target_begin(&mirror);
  opaque_state();
  rsxSetColorMask(g, ALL_COLOURS);
  rsxSetClearDepthStencil(g, 0xffffff00u);
  rsxSetClearColor(g, 0);
  rsxClearSurface(g, GCM_CLEAR_R | GCM_CLEAR_G | GCM_CLEAR_B | GCM_CLEAR_A | GCM_CLEAR_Z | GCM_CLEAR_S);
  if (traced) {
    // Their depths go along, so what moves takes its place among them.
    rsxSetDepthFunc(g, GCM_ALWAYS);
    gpu_bind_texture(0, traced_colors);
    gpu_bind_texture(1, traced_depths);
    gpu_use(&post_v->v, &traced_f->f);
    gpu_fullscreen();
    rsxSetDepthFunc(g, GCM_LEQUAL);
  }
  rsxSetUserClipPlaneControl(g, GCM_USER_CLIP_PLANE_GE, 0, 0, 0, 0, 0);
  rsxSetFrontFace(g, GCM_FRONTFACE_CW);
  camera_params(&c);
  trim_view_of(&mirror_list, &c, MIRROR_W, MIRROR_H, 1, true);
  draw_list(&mirror_list, &c, PACK_MIRROR, 0, mirror_list.count);
  rsxSetFrontFace(g, GCM_FRONTFACE_CCW);
  rsxSetUserClipPlaneControl(g, 0, 0, 0, 0, 0, 0);
  rsxInvalidateTextureCache(g, GCM_INVALIDATE_TEXTURE);
  gpu_mark("mirror");
}
// For the programs whose numbers go by pixels of the picture that they draw. And where something above the plane of the mirror is in
// that one's picture: so far down it for a metre up and a metre away.
static void set_screen(u32 wide, u32 high) {
  const float row[1][4] = { { 1.0f / (float)wide, 1.0f / (float)high, 0, dot3(view.up, view.plane) / tanf(view.fov * (float)M_PI / 360) } };
  set_rows("e_screen", row, 1);
}

// The middle of a node in the world. The vertices of one with bones are where
// it was modelled; every bone brings the middle of them to about the same place.
static void middle_of(const scene_node *o, const pack_model *m, float *at) {
  const float *c = parts[m->first].center;
  float p[3] = { c[0], c[1], c[2] };
  int pose = (int)o->pose;
  if (m->bones && pose >= 0 && pose < pose_count) {
    memset(p, 0, sizeof p);
    for (u32 b = 0; b < m->bones * 3; b++) p[b % 3] += (dot3(bones[pose][b], c) + bones[pose][b][3]) / (float)m->bones;
  }
  for (int i = 0; i < 3; i++) at[i] = dot3(o->matrix[i], p) + o->matrix[i][3];
}

// Sees in every direction what is around the eye, for still parts that mirror
// it, and around the nearest nodes that do. The others share the nearest's.
static void look_around(const camera *c) {
  float far[TRACE_ROUNDS];
  const int first = shiny[0] && view.world > 0;
  const float zoom = 1 / tanf(view.fov * (float)M_PI / 360);
  vista_count = first;
  if (first) { vistas[0].node = -1; memcpy(vistas[0].at, view.eye, 12); far[0] = 0; }
  memset(around, first, sizeof around);
  for (int n = 0; n < node_count; n++) {
    const scene_node *o = &nodes[n];
    u32 id = model_ids[(int)o->model & 63];
    if ((u32)o->flags & 1 || id >= model_count || id >= SCENE_MOST_MODELS || !shiny[id]) continue;
    const pack_model *m = &models[id];
    float at[3];
    middle_of(o, m, at);
    if (!node_inside(c, n, m, at)) continue;
    float e[3] = { at[0] - c->eye[0], at[1] - c->eye[1], at[2] - c->eye[2] }, d = dot3(e, e);
    int i = vista_count;
    if (i == TRACE_ROUNDS && far[--i] <= d) continue;
    if (vista_count < TRACE_ROUNDS) vista_count++;
    for (; i > first && far[i - 1] > d; i--) { vistas[i] = vistas[i - 1]; far[i] = far[i - 1]; }
    vistas[i].node = n;
    memcpy(vistas[i].at, at, 12);
    far[i] = d;
  }
  for (int i = 0; i < vista_count; i++) {
    // A sharp one for what is at least a quarter as high as the screen, and for the eye's.
    int n = vistas[i].node;
    float r = n < 0 ? 1 : models[model_ids[(int)nodes[n].model & 63]].radius * node_scale[n] * zoom;
    u32 size = r * r > far[i] / 16 ? 64 : 32;
    const gpu_texture *t = trace_round(vistas[i].at, size);
    if (!t) { vista_count = i; break; }
    vistas[i].picture = t;
    vistas[i].at[3] = (float)(size - 1) / (float)(2 * size);
    if (n >= 0) around[n] = (u8)i;
  }
  if (vista_count > first) return;
  memset(around, 0, sizeof around);
  if (vista_count) return;
  // Without rays there is the colour of the haze.
  static gpu_texture plain;
  u32 offset;
  float *f = gpu_scratch(16 * 16, 128, &offset);
  if (!f) return;
  for (int i = 0; i < 64; i++) f[i] = i % 4 < 3 ? baked.haze[i % 4] * baked.exposure : 0;
  gpu_texture_init(&plain, GCM_TEXTURE_FORMAT_W32_Z32_Y32_X32_FLOAT | GCM_TEXTURE_FORMAT_LIN | GCM_TEXTURE_FORMAT_NRM,
                   4, 4, 1, 64, GCM_LOCATION_CELL, offset);
  plain.min = plain.mag = GCM_TEXTURE_NEAREST;
  vistas[0] = (vista){ .picture = &plain };
  memset(around, 0, sizeof around);
}
// One side of the sky a frame, for the rays that leave the scene.
static void draw_sky_side(void) {
  static int side;
  static const float axes[TRACE_SIDES][3][3] = {   // right, up, forward
    { { 0, -1, 0 }, { 0, 0, 1 }, { 1, 0, 0 } }, { { 0, 1, 0 }, { 0, 0, 1 }, { -1, 0, 0 } },
    { { 1, 0, 0 }, { 0, 0, 1 }, { 0, 1, 0 } }, { { -1, 0, 0 }, { 0, 0, 1 }, { 0, -1, 0 } },
    { { 1, 0, 0 }, { 0, -1, 0 }, { 0, 0, 1 } }, { { 1, 0, 0 }, { 0, 1, 0 }, { 0, 0, -1 } },
  };
  gcmContextData *g = gpu.list;
  camera c = { .planes = 0 };
  const float n = view.near, f = view.far;
  for (int i = 0; i < 3; i++) {
    float k = i < 2 ? 1 : (f + n) / (f - n);
    for (int j = 0; j < 3; j++) c.row[i][j] = axes[side][i][j] * k;
    c.row[i][3] = -dot3(axes[side][i], view.eye) * k;
  }
  c.row[2][3] -= 2 * f * n / (f - n);
  memcpy(c.row[3], axes[side][2], 12);
  c.row[3][3] = -dot3(axes[side][2], view.eye);
  memcpy(c.eye, view.eye, 12);
  c.scale = 1;
  side_list.count = 0;
  if (view.world > 0) for (int i = 0; i < still_sky_count; i++) add(&side_list, 2, 0, still_skies[i], 255, 0, 0);
  for (int i = 0; i < node_count; i++) {
    u32 id = model_ids[(int)nodes[i].model & 63];
    if (id >= model_count || (u32)nodes[i].flags & 2) continue;
    for (u32 k = models[id].first; k < models[id].first + models[id].count; k++)
      if (materials[parts[k].material].flags & PACK_SKY) add(&side_list, 2, 0, k, (u32)i, 0, 0);
  }
  gpu_target_begin(&sky_side);
  opaque_state();
  rsxSetDepthTestEnable(g, GCM_FALSE);
  rsxSetColorMask(g, ALL_COLOURS);
  rsxSetClearColor(g, 0);
  rsxClearSurface(g, GCM_CLEAR_R | GCM_CLEAR_G | GCM_CLEAR_B | GCM_CLEAR_A);
  camera_params(&c);
  draw_list(&side_list, &c, PACK_MIRROR, 0, side_list.count);
  rsxSetTransferImage(g, GCM_TRANSFER_LOCAL_TO_MAIN, trace_sky(side, baked.exposure), TRACE_SKY * TRACE_SIDES * 4, 0, 0,
                      sky_side.surface.colorOffset[0], sky_side.surface.colorPitch[0], 0, 0, TRACE_SKY, TRACE_SKY, 4);
  side = (side + 1) % TRACE_SIDES;
}

static void post_state(void) {
  gcmContextData *g = gpu.list;
  rsxSetDepthTestEnable(g, GCM_FALSE);
  rsxSetDepthWriteEnable(g, GCM_FALSE);
  rsxSetBlendEnable(g, GCM_FALSE);
  rsxSetAlphaTestEnable(g, GCM_FALSE);
  rsxSetCullFaceEnable(g, GCM_FALSE);
  rsxSetPolygonOffsetFillEnable(g, GCM_FALSE);
  rsxSetColorMask(g, ALL_COLOURS);
}
// Draws `f` over the target, reading `from` on unit 0.
static void filter(const gpu_target *to, const program *f, const gpu_texture *from, float x, float y) {
  gpu_target_begin(to);
  gpu_bind_texture(0, from);
  gpu_use(&post_v->v, (gpu_fragment_program *)&f->f);
  float step[4] = { x, y, 0, 0 };
  gpu_draw_constants(0, 1, step);
  gpu_fullscreen();
  rsxInvalidateTextureCache(gpu.list, GCM_INVALIDATE_TEXTURE);
}

static void draw_quads(void) {
  gcmContextData *g = gpu.list;
  if (!quad_count || !hud) return;
  u32 offset;
  struct corner { float x, y, u, v; u8 rgba[4]; } *q = gpu_scratch((u32)quad_count * 4 * 20, 64, &offset);
  if (!q) return;
  for (int i = 0; i < quad_count; i++) {
    const scene_quad *s = &quads[i];
    u8 c[4];
    for (int k = 0; k < 4; k++) c[k] = (u8)(fminf(fmaxf(s->rgba[k], 0), 1) * 255.0f + 0.5f);
    for (int k = 0; k < 4; k++, q++) {
      bool r = k == 1 || k == 2, b = k >= 2;
      q->x = (s->x + (r ? s->w : 0)) * (2.0f / 1280) - 1;
      q->y = 1 - (s->y + (b ? s->h : 0)) * (2.0f / 720);
      q->u = r ? s->u1 : s->u0;
      q->v = b ? s->v1 : s->v0;
      memcpy(q->rgba, c, 4);
    }
  }
  host_sync();
  rsxSetBlendEnable(g, GCM_TRUE);
  rsxSetBlendFunc(g, GCM_SRC_ALPHA, GCM_ONE_MINUS_SRC_ALPHA, GCM_ZERO, GCM_ONE);
  gpu_bind_texture(0, hud);
  gpu_use(&quad_v->v, &quad_f->f);
  gpu_attributes_off(0xffff);
  gpu_attribute(0, offset, 20, 4, VTX_F32, GCM_LOCATION_CELL);
  gpu_attribute(3, offset + 16, 20, 4, VTX_U8N, GCM_LOCATION_CELL);
  rsxDrawVertexArray(g, GCM_TYPE_QUADS, 0, (u32)quad_count * 4);
}

// As many pixels as the budget pays for. About two thirds of a frame's work
// grows with them. Quick to give way, slow to take back.
static void choose_size(void) {
  static float scale = 1;
  // A mirror that comes on is work no measured frame has had yet.
  static bool before;
  if (mirrored && !before) {
    scale *= 0.9f;
    traced_share = fminf(traced_share, 0.7f);
  }
  before = mirrored;
  gpu.pace = view.budget > 0 ? (u32)ceilf(view.budget * 0.05994f) : 0;
  float t = gpu.gpu_ms;
  if (view.budget > 0 && t > 1) {
    float pays = (view.budget - 0.35f * t) / (0.65f * t);
    if (pays < 1) scale *= sqrtf(fmaxf(pays, 0.8f));
    else if (pays > 1.05f) scale *= 1.004f;
  } else scale = 1;
  scale = fminf(fmaxf(scale, LEAST), 1);
  float s = tune_scale > 0 ? tune_scale : scale;
  // In eights: the glow costs twice as much where four pixels do not meet in one.
  wide = ((u32)(WIDTH * s) + 8) & ~15u;
  high = (wide * HEIGHT / WIDTH + 4) & ~7u;
  // Fewer lines show less of the detail. The size goes up and down with the load: did the levels follow every step, what
  // is close to where one begins would come and go.
  float lines = fminf((float)high / 720, 1);
  if (lines < fine * 0.85f || lines > fine * 1.12f || lines == 1) fine = lines;
  gpu_target_resize(&main_target, (u16)wide, (u16)high);
  gpu_target_resize(&bloom[0], (u16)(wide / 4), (u16)(high / 4));
  for (int i = 1; i < 3; i++) gpu_target_resize(&bloom[i], (u16)(wide / 8), (u16)(high / 8));
}

// As many rays as the frame has time for: when the SPUs hold the next frame up,
// the mirror gets fewer. It gets more when a quarter of the time is left over.
static void choose_rays(void) {
  static float idle;
  static int calm;
  const float whole = (float)(gpu.pace ? gpu.pace : 1) * (1000 / 59.94f);
  idle += (gpu.wait_ms - idle) * 0.05f;
  if (gpu.wait_ms < whole / 16 && work_wait_ms > whole / 32) {
    traced_share = fmaxf(traced_share - 0.1f, 0.5f);
    calm = 0;
  } else if (idle < whole / 4) calm = 0;
  else if (++calm > 60) {
    traced_share = fminf(traced_share + 0.1f, 1);
    calm = 0;
  }
  if (tune_rays > 0 && tune_rays < 1) traced_share = tune_rays;
}

void scene_draw(void) {
  gcmContextData *g = gpu.list;
  areas_step();
  mirrored = view.mirror > 0 && dot3(view.plane, view.eye) + view.plane[3] > 0;
  choose_size();
  choose_rays();
  rsxSetFrontFace(g, GCM_FRONTFACE_CCW);
  rsxSetFrontPolygonMode(g, GCM_POLYGON_MODE_FILL);
  rsxSetBackPolygonMode(g, GCM_POLYGON_MODE_FILL);
  rsxSetShadeModel(g, GCM_SHADE_MODEL_SMOOTH);
  rsxSetStencilTestEnable(g, GCM_FALSE);
  rsxSetBlendEquation(g, GCM_FUNC_ADD, GCM_FUNC_ADD);
  rsxSetZMinMaxControl(g, GCM_TRUE, GCM_FALSE, GCM_FALSE);
  rsxInvalidateTextureCache(g, GCM_INVALIDATE_TEXTURE);
  rsxInvalidateVertexCache(g);
  for (u32 i = 0; i < texture_count; i++)
    if (texture_info[i].name[0] == '@') gpu_bind_texture(atoi(texture_info[i].name + 1), &textures[i]);

  camera c;
  perspective(&c, view.right, view.up, view.forward, view.eye, fine);
  trace_begin(&baked, &view);
  camera behind;
  if (mirrored) see_mirror(&behind);
  measure_nodes();
  blend_poses();
  look_around(&c);
  trace_light();
  const u8 *bits = cell_bits();
  float sun[1][4] = { { view.sun[0], view.sun[1], view.sun[2], view.shadows } };
  set_rows("e_sun", (const float (*)[4])sun, 1);
  set_rows("e_plane", (const float (*)[4])&view.plane, 1);
  set_screen(wide, high);
  set_rows("e_lens", (const float (*)[4])&view.lens, 1);
  rsxSetZCullControl(g, GCM_ZCULL_LESS, GCM_ZCULL_LONES);

  u32 run = (u32)tune_passes;
  if (trace_running()) draw_sky_side();
  near_list.count = far_list.count = mirror_list.count = 0;
  aim_sun();
  if (view.shadows > 0 && run & 1) draw_shadows();
  gpu_bind_texture(UNIT_SHADOW, &shadow.depth);
  if (above_list.d) {
    set_screen(ABOVE_SIZE, ABOVE_SIZE);
    draw_above(&c);
    set_screen(wide, high);
    gpu_bind_texture(UNIT_ABOVE, &over.color);
  }
  const bool seen = mirrored && run & 2, rough = small_f && soft_f;
  if (seen) {
    draw_mirror(bits, &behind);
    if (rough) {
      post_state();
      set_screen(half.width, half.height);
      filter(&half, small_f, &mirror.color, 0, 0);
      set_screen(soft.width, soft.height);
      filter(&soft, soft_f, &half.color, 0, 0);
      set_screen(wide, high);
      gpu_mark("mirror soft");
    }
  }
  gpu_bind_texture(UNIT_MIRROR, seen ? &mirror.color : &black);
  gpu_bind_texture(UNIT_MIRROR_SOFT, !seen ? &black : rough ? &soft.color : &mirror.color);

  draw_windows();
  camera_list.count = 0;
  if (view.world > 0) gather_world(&camera_list, &c, bits, false);
  gather_nodes(&camera_list, &c, 1, false);
  sort_draws(&camera_list);
  u32 opaque = 0;
  while (opaque < camera_list.count && camera_list.d[opaque].key >> 30 == 1) opaque++;
  gpu_target_begin(&main_target);
  opaque_state();
  rsxSetColorMask(g, ALL_COLOURS);
  rsxSetClearDepthStencil(g, 0xffffff00u);
  rsxSetClearColor(g, 0);
  rsxClearSurface(g, GCM_CLEAR_R | GCM_CLEAR_G | GCM_CLEAR_B | GCM_CLEAR_A | GCM_CLEAR_Z | GCM_CLEAR_S);
  rsxSetZCullEnable(g, GCM_TRUE, GCM_FALSE);
  camera_params(&c);
  trim_view_of(&camera_list, &c, wide, high, 2, false);
  if (view.prepass > 0 && run & 4) {
    rsxSetColorMask(g, 0);
    draw_list(&camera_list, &c, PACK_DEPTH, 0, opaque);
    rsxSetColorMask(g, ALL_COLOURS);
    gpu_mark("depth");
  }
  if (run & 8) draw_list(&camera_list, &c, PACK_FORWARD, 0, opaque);
  gpu_mark("opaque");
  areas_gather(&(areas_seen){ c.plane, c.planes, c.eye });
  if (run & 64) areas_draw(false);
  gpu_mark("areas");
  if (run & 64) areas_draw(true);
  if (run & 16) draw_list(&camera_list, &c, PACK_FORWARD, opaque, camera_list.count);
  gpu_mark("blended");
  rsxInvalidateTextureCache(g, GCM_INVALIDATE_TEXTURE);

  post_state();
  if (view.lens[0] > 0) {
    filter(&bloom[0], down_f, &main_target.color, 1.0f / (float)wide, 1.0f / (float)high);
    filter(&bloom[1], average_f, &bloom[0].color, 2.0f / (float)wide, 2.0f / (float)high);
    filter(&bloom[2], blur_f, &bloom[1].color, 1.0f / 128, 0);
    filter(&bloom[1], blur_f, &bloom[2].color, 0, 1.0f / 72);
    gpu_mark("bloom");
  }
  glanced[gpu.slot] = view.number;
  filter(&glance, average_f, &main_target.color, 0.25f / GLANCE_W, 0.25f / GLANCE_H);
  rsxSetTransferImage(g, GCM_TRANSFER_LOCAL_TO_MAIN, glance_offset[gpu.slot], GLANCE_W * 4, 0, 0,
                      glance.surface.colorOffset[0], glance.surface.colorPitch[0], 0, 0, GLANCE_W, GLANCE_H, 4);
  gpu_display_begin();
  gpu_bind_texture(0, run & 64 && above_list.d ? &over.color : &main_target.color);      // `passes` 127 shows the other
  gpu_bind_texture(1, &bloom[1].color);
  gpu_use(&post_v->v, &present_f->f);
  float step[4] = { 0.25f / (float)wide, 0, 0, 0 };
  gpu_draw_constants(0, 1, step);
  gpu_fullscreen();
  draw_quads();
  gpu_mark("present");
  work_finish();
  trim_finish();
  const list *all[4] = { &camera_list, &mirror_list, &near_list, &far_list };
  u32 triangles[4];
  for (int i = 0; i < 4; i++) triangles[i] = all[i]->count ? all[i]->triangles + trim_kept(all[i]->pass) : 0;
  char pieces[384];
  areas_status(pieces, sizeof pieces);
  snprintf(status, sizeof status, "{\"areas\":%s,\"size\":[%u,%u],\"draws\":%u,\"triangles\":%u,\"mirror\":[%u,%u],\"sun\":[%u,%u,%u,%u],\"words\":%u,\"spu\":[%.2f,%.2f,%.2f],\"rays\":%u,\"wait\":%.2f,\"free\":%.2f,\"share\":%.2f,\"eye\":[%.2f,%.2f,%.2f],\"forward\":[%.3f,%.3f,%.3f],\"fov\":%.1f}",
           pieces, wide, high, camera_list.count, triangles[0], mirror_list.count, triangles[1], near_list.count, triangles[2],
           far_list.count, triangles[3], (u32)(g->current - g->begin),
           (double)(work_busy_ms[0] / WORK_SPUS), (double)(work_busy_ms[1] / WORK_SPUS), (double)(work_busy_ms[2] / WORK_SPUS), work_rays, (double)work_wait_ms,
           (double)gpu.wait_ms, (double)traced_share,
           (double)view.eye[0], (double)view.eye[1], (double)view.eye[2], (double)view.forward[0], (double)view.forward[1], (double)view.forward[2], (double)view.fov);
}
size_t scene_glance(int channel, void *into, size_t bytes) {
  // This slot's copy is rewritten only when the RSX reaches the newest frame.
  u32 slot = gpu.frame % GPU_SLOTS;
  if (channel == SCENE_MISSING) { float left = (float)areas_missing; if (bytes >= sizeof left) memcpy(into, &left, sizeof left); return bytes >= sizeof left ? sizeof left : 0; }
  if (channel == SCENE_TOLD) { size_t told = sizeof tune_app < bytes ? sizeof tune_app : bytes; memcpy(into, tune_app, told); return told; }
  size_t n = channel == SCENE_GLANCE ? GLANCE_W * GLANCE_H * 4 : channel == SCENE_GLANCED ? sizeof glanced[0] : 0;
  if (n > bytes) n = bytes;
  memcpy(into, channel == SCENE_GLANCE ? (const void *)glances[slot] : &glanced[slot], n);
  return n;
}
const char *scene_status(void) { return status; }
