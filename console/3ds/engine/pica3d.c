/* ThreeRT Nintendo 3DS Hardware PICA200 3D Engine (`pica3d.c`).
 *
 * Implements the shared ThreeRT console scene-graph contract on DMP PICA200:
 *   - Hardware Fragment Lighting (C3D_LightEnv + 4 roughness-tiered Blinn-Phong LUTs + Fresnel LUT)
 *   - 6-Stage TEV Combiner pipelines for PBR (+ sphere-map HDRI env reflection + emissive map),
 *     Living Earth (Day/Night hemisphere terminator), Atmospheric Fresnel Rim, and Unlit/Sky
 *   - Hardware 8-bit Stencil Planar Mirror (GPU_RB_DEPTH24_STENCIL8)
 *   - Morton-tiled GPU_RGB565 / GPU_RGBA4 textures with auto-POT downscaling for Old 3DS budgets
 *   - Native Stereoscopic 3D support via osGet3DSliderState() + Mtx_PerspStereoTilt()
 */
#include "pica3d.h"

#include <3ds.h>
#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#define MAX_GEOS        64
#define MAX_TEXS        48
#define MAX_DRAW_CMDS   256
#define MAX_UNLIT_CMDS  32
#define MAX_TEX_DIM_SQ  256
#define MAX_TEX_DIM_W   512
#define MAX_TEX_DIM_H   256
#define SKY_SEG_U       16
#define SKY_SEG_V       8

typedef struct {
  bool used;
  bool dynamic;
  bool dynamic_is_triangles;
  Pica3dVertex *vbo;
  uint32_t vert_count;
  uint32_t max_verts;
  uint16_t *ibo;
  uint32_t index_count;
  /* Lazily built triangle-ribbon VBO for PRIM_LINES / PRIM_LINE_STRIP */
  Pica3dVertex *ribbon_vbo;
  uint32_t ribbon_verts;
  size_t mem_bytes;
} PicaGeo;

typedef struct {
  bool used;
  C3D_Tex tex;
  uint32_t width;
  uint32_t height;
  bool has_alpha;
  size_t mem_bytes;
} PicaTex;

typedef struct {
  int32_t geo_id;
  int32_t tex_id;
  int32_t mr_tex_id;
  int32_t em_tex_id;
  int32_t nrm_tex_id;
  uint32_t flags;
  float model[16];
  float color[4];
  float emissive[3];
  float roughness;
  float metalness;
  float env_int;
  float uv_xform[4];
} MeshDrawCmd;

typedef struct {
  int32_t geo_id;
  int32_t prim_type;
  uint32_t flags;
  float model[16];
  float color[4];
  float point_size;
  float atten_scale;
} UnlitDrawCmd;

struct Pica3dEngine {
  /* Shaders */
  DVLB_s *pbr_dvlb;
  shaderProgram_s pbr_prog;
  int pbr_loc_proj;
  int pbr_loc_mv;
  int pbr_loc_color;
  int pbr_loc_uvx;
  int pbr_loc_misc;

  DVLB_s *unlit_dvlb;
  shaderProgram_s unlit_prog;
  int unlit_loc_mvp;
  int unlit_loc_color;

  C3D_AttrInfo attr_info;

  /* Hardware Fragment Lighting LUTs */
  C3D_LightEnv light_env;
  C3D_Light lights[4];
  C3D_LightLut lut_spec[4];   /* shininess = 10, 28, 72, 180 */
  C3D_LightLut lut_fresnel;   /* Schlick Fresnel (1 - N.V)^4 */
  C3D_LightLutDA lut_atten;   /* Point-light quadratic falloff */

  /* Resources */
  PicaGeo geos[MAX_GEOS];
  PicaTex texs[MAX_TEXS];
  uint32_t geo_count;
  uint32_t tex_count;
  size_t tracked_mem_bytes;

  /* Sky dome dynamic gradient sphere */
  Pica3dVertex *sky_vbo;
  uint16_t *sky_ibo;
  uint32_t sky_vcount;
  uint32_t sky_icount;

  /* Frame state recorded during JS render() */
  bool has_frame;
  float clear_rgba[4];
  bool sky_enabled;
  float sky_params[15];
  float cam_params[32];
  float light_params[36];
  float fog_rgb[3];
  float fog_density;
  int32_t env_tex_id;
  bool bloom_enabled;
  float bloom_threshold;
  float bloom_intensity;

  /* Planar mirror */
  bool mirror_enabled;
  float mirror_plane_y;
  float mirror_reflectivity;
  int32_t mirror_geo_id;
  int32_t mirror_tex_id;
  float mirror_params[28];

  /* Draw lists */
  MeshDrawCmd mesh_cmds[MAX_DRAW_CMDS];
  uint32_t mesh_cmd_count;
  UnlitDrawCmd unlit_cmds[MAX_UNLIT_CMDS];
  uint32_t unlit_cmd_count;

  /* Stats */
  Pica3dStats stats;
};

static inline float clamp01(float x) {
  return x < 0.0f ? 0.0f : (x > 1.0f ? 1.0f : x);
}

static inline uint32_t pack_rgba_u32(float r, float g, float b, float a) {
  uint32_t ri = (uint32_t)(clamp01(r) * 255.0f + 0.5f);
  uint32_t gi = (uint32_t)(clamp01(g) * 255.0f + 0.5f);
  uint32_t bi = (uint32_t)(clamp01(b) * 255.0f + 0.5f);
  uint32_t ai = (uint32_t)(clamp01(a) * 255.0f + 0.5f);
  /* C3D_RenderTargetClear expects R in MSB: 0xRRGGBBAA */
  return (ri << 24) | (gi << 16) | (bi << 8) | ai;
}

static inline uint32_t pack_tev_color(float r, float g, float b, float a) {
  uint32_t ri = (uint32_t)(clamp01(r) * 255.0f + 0.5f);
  uint32_t gi = (uint32_t)(clamp01(g) * 255.0f + 0.5f);
  uint32_t bi = (uint32_t)(clamp01(b) * 255.0f + 0.5f);
  uint32_t ai = (uint32_t)(clamp01(a) * 255.0f + 0.5f);
  /* C3D_TexEnvColor expects ABGR (R in LSB, A in MSB). */
  return (ai << 24) | (bi << 16) | (gi << 8) | ri;
}

static void mtx_from_three(C3D_Mtx *out, const float *m) {
  /* Three.js column-major m[col*4 + row] -> citro3d row-major FVec4_New(x,y,z,w). */
  for (int r = 0; r < 4; r++) {
    out->r[r] = FVec4_New(m[0 * 4 + r], m[1 * 4 + r], m[2 * 4 + r], m[3 * 4 + r]);
  }
}

static float fresnel_lut_fn(float x, float power) {
  float inv = 1.0f - clamp01(x);
  return 0.04f + 0.96f * powf(inv, power);
}

static void build_sky_dome_mesh(Pica3dEngine *e) {
  uint32_t rings = SKY_SEG_V + 1;
  uint32_t slices = SKY_SEG_U + 1;
  e->sky_vcount = rings * slices;
  e->sky_icount = SKY_SEG_V * SKY_SEG_U * 6;
  e->sky_vbo = (Pica3dVertex *)linearAlloc(e->sky_vcount * sizeof(Pica3dVertex));
  e->sky_ibo = (uint16_t *)linearAlloc(e->sky_icount * sizeof(uint16_t));
  if (!e->sky_vbo || !e->sky_ibo) return;

  uint32_t vi = 0;
  for (uint32_t iy = 0; iy <= SKY_SEG_V; iy++) {
    float v = (float)iy / (float)SKY_SEG_V;
    float phi = v * 3.14159265f;
    float sy = cosf(phi);
    float sr = sinf(phi);
    for (uint32_t ix = 0; ix <= SKY_SEG_U; ix++) {
      float u = (float)ix / (float)SKY_SEG_U;
      float theta = u * 6.2831853f;
      Pica3dVertex *vert = &e->sky_vbo[vi++];
      vert->px = sr * cosf(theta) * 55.0f;
      vert->py = sy * 55.0f;
      vert->pz = sr * sinf(theta) * 55.0f;
      vert->nx = 0; vert->ny = 1; vert->nz = 0;
      vert->u = u; vert->v = v;
      vert->r = 0.05f; vert->g = 0.08f; vert->b = 0.14f; vert->a = 1.0f;
    }
  }
  uint32_t ii = 0;
  for (uint32_t iy = 0; iy < SKY_SEG_V; iy++) {
    for (uint32_t ix = 0; ix < SKY_SEG_U; ix++) {
      uint16_t a = (uint16_t)(iy * slices + ix);
      uint16_t b = (uint16_t)(a + 1);
      uint16_t c = (uint16_t)((iy + 1) * slices + ix);
      uint16_t d = (uint16_t)(c + 1);
      e->sky_ibo[ii++] = a; e->sky_ibo[ii++] = b; e->sky_ibo[ii++] = c;
      e->sky_ibo[ii++] = b; e->sky_ibo[ii++] = d; e->sky_ibo[ii++] = c;
    }
  }
  GSPGPU_FlushDataCache(e->sky_ibo, e->sky_icount * sizeof(uint16_t));
}

static void update_sky_dome_colors(Pica3dEngine *e) {
  if (!e->sky_vbo) return;
  const float *sp = e->sky_params;
  float zr = sp[0], zg = sp[1], zb = sp[2];
  float hr = sp[3], hg = sp[4], hb = sp[5];
  float gr = sp[6], gg = sp[7], gb = sp[8];
  float sx = sp[9], sy_d = sp[10], sz = sp[11];
  float sun_r = sp[12], sun_g = sp[13], sun_b = sp[14];

  for (uint32_t i = 0; i < e->sky_vcount; i++) {
    Pica3dVertex *v = &e->sky_vbo[i];
    float dx = v->px / 55.0f;
    float dy = v->py / 55.0f;
    float dz = v->pz / 55.0f;
    float r, g, b;
    if (dy >= 0.0f) {
      float t = powf(clamp01(dy), 0.55f);
      r = hr + (zr - hr) * t;
      g = hg + (zg - hg) * t;
      b = hb + (zb - hb) * t;
    } else {
      float t = powf(clamp01(-dy), 0.55f);
      r = hr + (gr - hr) * t;
      g = hg + (gg - hg) * t;
      b = hb + (gb - hb) * t;
    }
    float sun_dot = dx * sx + dy * sy_d + dz * sz;
    if (sun_dot > 0.0f) {
      float halo = powf(sun_dot, 12.0f) * 0.45f;
      r += sun_r * halo;
      g += sun_g * halo;
      b += sun_b * halo;
    }
    v->r = clamp01(r);
    v->g = clamp01(g);
    v->b = clamp01(b);
    v->a = 1.0f;
  }
  GSPGPU_FlushDataCache(e->sky_vbo, e->sky_vcount * sizeof(Pica3dVertex));
}

Pica3dEngine *pica3d_create(const Pica3dShaders *shaders) {
  if (!shaders || !shaders->pbr_shbin || !shaders->unlit_shbin) return NULL;
  Pica3dEngine *e = (Pica3dEngine *)calloc(1, sizeof(Pica3dEngine));
  if (!e) return NULL;

  e->pbr_dvlb = DVLB_ParseFile((u32 *)shaders->pbr_shbin, shaders->pbr_shbin_size);
  e->unlit_dvlb = DVLB_ParseFile((u32 *)shaders->unlit_shbin, shaders->unlit_shbin_size);
  if (!e->pbr_dvlb || !e->unlit_dvlb) {
    pica3d_destroy(e);
    return NULL;
  }

  shaderProgramInit(&e->pbr_prog);
  shaderProgramSetVsh(&e->pbr_prog, &e->pbr_dvlb->DVLE[0]);
  e->pbr_loc_proj  = shaderInstanceGetUniformLocation(e->pbr_prog.vertexShader, "projection");
  e->pbr_loc_mv    = shaderInstanceGetUniformLocation(e->pbr_prog.vertexShader, "modelView");
  e->pbr_loc_color = shaderInstanceGetUniformLocation(e->pbr_prog.vertexShader, "matColor");
  e->pbr_loc_uvx   = shaderInstanceGetUniformLocation(e->pbr_prog.vertexShader, "uvTransform");
  e->pbr_loc_misc  = shaderInstanceGetUniformLocation(e->pbr_prog.vertexShader, "miscParams");

  shaderProgramInit(&e->unlit_prog);
  shaderProgramSetVsh(&e->unlit_prog, &e->unlit_dvlb->DVLE[0]);
  e->unlit_loc_mvp   = shaderInstanceGetUniformLocation(e->unlit_prog.vertexShader, "mvp");
  e->unlit_loc_color = shaderInstanceGetUniformLocation(e->unlit_prog.vertexShader, "matColor");

  /* Shared 4-attribute layout matching Pica3dVertex (pos3, nrm3, uv2, col4). */
  AttrInfo_Init(&e->attr_info);
  AttrInfo_AddLoader(&e->attr_info, 0, GPU_FLOAT, 3);
  AttrInfo_AddLoader(&e->attr_info, 1, GPU_FLOAT, 3);
  AttrInfo_AddLoader(&e->attr_info, 2, GPU_FLOAT, 2);
  AttrInfo_AddLoader(&e->attr_info, 3, GPU_FLOAT, 4);

  /* Precompute hardware Fragment Lighting LUTs */
  LightLut_Phong(&e->lut_spec[0], 10.0f);
  LightLut_Phong(&e->lut_spec[1], 28.0f);
  LightLut_Phong(&e->lut_spec[2], 72.0f);
  LightLut_Phong(&e->lut_spec[3], 180.0f);
  LightLut_FromFunc(&e->lut_fresnel, fresnel_lut_fn, 3.8f, false);
  LightLutDA_Quadratic(&e->lut_atten, 0.2f, 24.0f, 0.12f, 0.04f);

  C3D_LightEnvInit(&e->light_env);
  for (int i = 0; i < 4; i++) {
    C3D_LightInit(&e->lights[i], &e->light_env);
    C3D_LightColor(&e->lights[i], 0.0f, 0.0f, 0.0f);
  }

  build_sky_dome_mesh(e);
  e->stats.tv_width = 400;
  e->stats.tv_height = 240;
  return e;
}

void pica3d_reset(Pica3dEngine *e) {
  if (!e) return;
  for (int i = 1; i < MAX_GEOS; i++) {
    if (e->geos[i].used) pica3d_dispose_geometry(e, i);
  }
  for (int i = 1; i < MAX_TEXS; i++) {
    if (e->texs[i].used) pica3d_dispose_texture(e, i);
  }
  e->has_frame = false;
  e->mesh_cmd_count = 0;
  e->unlit_cmd_count = 0;
  e->env_tex_id = 0;
  e->mirror_enabled = false;
  e->sky_enabled = false;
}

void pica3d_destroy(Pica3dEngine *e) {
  if (!e) return;
  pica3d_reset(e);
  if (e->sky_vbo) linearFree(e->sky_vbo);
  if (e->sky_ibo) linearFree(e->sky_ibo);
  if (e->pbr_dvlb) {
    shaderProgramFree(&e->pbr_prog);
    DVLB_Free(e->pbr_dvlb);
  }
  if (e->unlit_dvlb) {
    shaderProgramFree(&e->unlit_prog);
    DVLB_Free(e->unlit_dvlb);
  }
  free(e);
}

/* --------------------------------------------------------------------------
 * Geometry management
 * -------------------------------------------------------------------------- */
static int32_t alloc_geo_slot(Pica3dEngine *e) {
  for (int32_t i = 1; i < MAX_GEOS; i++) {
    if (!e->geos[i].used) return i;
  }
  return 0;
}

static void pack_verts_16_to_12(Pica3dVertex *dst, const float *src16, uint32_t count) {
  for (uint32_t i = 0; i < count; i++) {
    const float *s = src16 + (size_t)i * 16;
    Pica3dVertex *d = &dst[i];
    d->px = s[0]; d->py = s[1]; d->pz = s[2];
    d->nx = s[3]; d->ny = s[4]; d->nz = s[5];
    d->u  = s[6]; d->v  = s[7];
    d->r  = s[8]; d->g  = s[9]; d->b  = s[10]; d->a = s[11];
  }
}

int32_t pica3d_create_geometry(Pica3dEngine *e, const float *interleaved16,
                               uint32_t vert_count, const uint16_t *indices16,
                               const uint32_t *indices32, uint32_t index_count) {
  if (!e || !interleaved16 || vert_count == 0) return 0;
  int32_t id = alloc_geo_slot(e);
  if (id <= 0) return 0;

  size_t vbytes = (size_t)vert_count * sizeof(Pica3dVertex);
  Pica3dVertex *vbo = (Pica3dVertex *)linearAlloc(vbytes);
  if (!vbo) return 0;
  pack_verts_16_to_12(vbo, interleaved16, vert_count);
  GSPGPU_FlushDataCache(vbo, vbytes);

  uint16_t *ibo = NULL;
  size_t ibytes = 0;
  if ((indices16 || indices32) && index_count > 0) {
    ibytes = (size_t)index_count * sizeof(uint16_t);
    ibo = (uint16_t *)linearAlloc(ibytes);
    if (!ibo) {
      linearFree(vbo);
      return 0;
    }
    if (indices16) {
      memcpy(ibo, indices16, ibytes);
    } else {
      for (uint32_t i = 0; i < index_count; i++) {
        ibo[i] = (uint16_t)(indices32[i] & 0xFFFFu);
      }
    }
    GSPGPU_FlushDataCache(ibo, ibytes);
  }

  PicaGeo *g = &e->geos[id];
  memset(g, 0, sizeof *g);
  g->used = true;
  g->vbo = vbo;
  g->vert_count = vert_count;
  g->max_verts = vert_count;
  g->ibo = ibo;
  g->index_count = ibo ? index_count : 0;
  g->mem_bytes = vbytes + ibytes;
  e->geo_count++;
  e->tracked_mem_bytes += g->mem_bytes;
  return id;
}

int32_t pica3d_create_dynamic_geometry(Pica3dEngine *e, uint32_t max_verts) {
  if (!e || max_verts == 0) return 0;
  if (max_verts > 45000) max_verts = 45000;
  int32_t id = alloc_geo_slot(e);
  if (id <= 0) return 0;

  size_t vbytes = (size_t)max_verts * sizeof(Pica3dVertex);
  Pica3dVertex *vbo = (Pica3dVertex *)linearAlloc(vbytes);
  if (!vbo) return 0;
  memset(vbo, 0, vbytes);

  PicaGeo *g = &e->geos[id];
  memset(g, 0, sizeof *g);
  g->used = true;
  g->dynamic = true;
  g->vbo = vbo;
  g->vert_count = 0;
  g->max_verts = max_verts;
  g->mem_bytes = vbytes;
  e->geo_count++;
  e->tracked_mem_bytes += g->mem_bytes;
  return id;
}

bool pica3d_update_geometry(Pica3dEngine *e, int32_t geo_id,
                            const float *interleaved16, uint32_t vert_count) {
  if (!e || geo_id <= 0 || geo_id >= MAX_GEOS || !interleaved16) return false;
  PicaGeo *g = &e->geos[geo_id];
  if (!g->used || !g->vbo) return false;
  if (vert_count > g->max_verts) vert_count = g->max_verts;
  pack_verts_16_to_12(g->vbo, interleaved16, vert_count);
  g->vert_count = vert_count;
  GSPGPU_FlushDataCache(g->vbo, (size_t)vert_count * sizeof(Pica3dVertex));
  if (g->ribbon_vbo) {
    linearFree(g->ribbon_vbo);
    g->ribbon_vbo = NULL;
    g->ribbon_verts = 0;
  }
  return true;
}

Pica3dVertex *pica3d_map_dynamic_vbo(Pica3dEngine *e, int32_t geo_id, uint32_t *out_max_verts) {
  if (!e || geo_id <= 0 || geo_id >= MAX_GEOS) return NULL;
  PicaGeo *g = &e->geos[geo_id];
  if (!g->used || !g->vbo) return NULL;
  if (out_max_verts) *out_max_verts = g->max_verts;
  return g->vbo;
}

void pica3d_commit_dynamic_vbo(Pica3dEngine *e, int32_t geo_id, uint32_t vert_count, bool is_triangles) {
  if (!e || geo_id <= 0 || geo_id >= MAX_GEOS) return;
  PicaGeo *g = &e->geos[geo_id];
  if (!g->used || !g->vbo) return;
  if (vert_count > g->max_verts) vert_count = g->max_verts;
  g->vert_count = vert_count;
  g->dynamic_is_triangles = is_triangles;
  if (vert_count > 0) {
    GSPGPU_FlushDataCache(g->vbo, (size_t)vert_count * sizeof(Pica3dVertex));
  }
}

void pica3d_dispose_geometry(Pica3dEngine *e, int32_t geo_id) {
  if (!e || geo_id <= 0 || geo_id >= MAX_GEOS) return;
  PicaGeo *g = &e->geos[geo_id];
  if (!g->used) return;
  if (e->tracked_mem_bytes >= g->mem_bytes) e->tracked_mem_bytes -= g->mem_bytes;
  if (g->vbo) linearFree(g->vbo);
  if (g->ibo) linearFree(g->ibo);
  if (g->ribbon_vbo) linearFree(g->ribbon_vbo);
  memset(g, 0, sizeof *g);
  if (e->geo_count > 0) e->geo_count--;
}

/* --------------------------------------------------------------------------
 * Texture management (auto-POT resize + Morton 8x8 swizzle -> RGB565 / RGBA4)
 * -------------------------------------------------------------------------- */
static uint32_t choose_pot_dim(uint32_t src, uint32_t max_dim) {
  uint32_t p = 8;
  while (p < src && p < max_dim) p <<= 1;
  return p > max_dim ? max_dim : p;
}

static inline uint32_t morton8(uint32_t x, uint32_t y) {
  return (x & 1u) | ((y & 1u) << 1) | ((x & 2u) << 1) | ((y & 2u) << 2) |
         ((x & 4u) << 2) | ((y & 4u) << 3);
}

int32_t pica3d_create_texture(Pica3dEngine *e, const uint8_t *src,
                              uint32_t byte_len, uint32_t width, uint32_t height,
                              bool repeat, bool linear) {
  if (!e || !src || width == 0 || height == 0) return 0;
  int32_t id = 0;
  for (int32_t i = 1; i < MAX_TEXS; i++) {
    if (!e->texs[i].used) { id = i; break; }
  }
  if (id <= 0) return 0;

  bool is_rgb = (byte_len == width * height * 3u);
  bool is_rgba = (byte_len >= width * height * 4u);
  if (!is_rgb && !is_rgba) return 0;

  /* Scan alpha to choose 16-bit RGB565 (sharper colors) vs 16-bit RGBA4 (translucent clouds/shadows). */
  bool has_alpha = false;
  if (is_rgba) {
    uint32_t total = width * height;
    uint32_t stride = total > 4096 ? (total / 2048) : 1;
    for (uint32_t i = 0; i < total; i += stride) {
      if (src[i * 4u + 3u] < 250) { has_alpha = true; break; }
    }
  }

  uint32_t max_w = (width > height) ? MAX_TEX_DIM_W : MAX_TEX_DIM_SQ;
  uint32_t max_h = (width > height) ? MAX_TEX_DIM_H : MAX_TEX_DIM_SQ;
  uint32_t tw = choose_pot_dim(width, max_w);
  uint32_t th = choose_pot_dim(height, max_h);

  PicaTex *pt = &e->texs[id];
  memset(pt, 0, sizeof *pt);
  GPU_TEXCOLOR fmt = has_alpha ? GPU_RGBA4 : GPU_RGB565;
  if (!C3D_TexInit(&pt->tex, (u16)tw, (u16)th, fmt)) {
    return 0;
  }
  C3D_TexSetFilter(&pt->tex, linear ? GPU_LINEAR : GPU_NEAREST,
                   linear ? GPU_LINEAR : GPU_NEAREST);
  GPU_TEXTURE_WRAP_PARAM wrap = repeat ? GPU_REPEAT : GPU_CLAMP_TO_EDGE;
  C3D_TexSetWrap(&pt->tex, wrap, wrap);

  uint16_t *dst = (uint16_t *)pt->tex.data;
  uint32_t tiles_x = tw >> 3;
  for (uint32_t y = 0; y < th; y++) {
    /* Flip V on upload so UV v=0 samples source row 0 (matches PS3 RSX & Vita GXM). */
    uint32_t sy = (uint32_t)(((uint64_t)y * height) / th);
    uint32_t fy = (th - 1u) - y;
    uint32_t tile_y = fy >> 3;
    uint32_t in_ty = fy & 7u;
    for (uint32_t x = 0; x < tw; x++) {
      uint32_t sx = (uint32_t)(((uint64_t)x * width) / tw);
      uint32_t r, g, b, a;
      if (is_rgb) {
        const uint8_t *p = src + ((size_t)sy * width + sx) * 3u;
        r = p[0]; g = p[1]; b = p[2]; a = 255u;
      } else {
        const uint8_t *p = src + ((size_t)sy * width + sx) * 4u;
        r = p[0]; g = p[1]; b = p[2]; a = p[3];
      }
      uint16_t packed;
      if (has_alpha) {
        packed = (uint16_t)(((r >> 4) << 12) | ((g >> 4) << 8) | ((b >> 4) << 4) | (a >> 4));
      } else {
        packed = (uint16_t)(((r >> 3) << 11) | ((g >> 2) << 5) | (b >> 3));
      }
      uint32_t tile_idx = tile_y * tiles_x + (x >> 3);
      dst[(tile_idx << 6) + morton8(x & 7u, in_ty)] = packed;
    }
  }
  C3D_TexFlush(&pt->tex);

  pt->used = true;
  pt->width = tw;
  pt->height = th;
  pt->has_alpha = has_alpha;
  pt->mem_bytes = (size_t)tw * th * 2u;
  e->tex_count++;
  e->tracked_mem_bytes += pt->mem_bytes;
  return id;
}

void pica3d_dispose_texture(Pica3dEngine *e, int32_t tex_id) {
  if (!e || tex_id <= 0 || tex_id >= MAX_TEXS) return;
  PicaTex *pt = &e->texs[tex_id];
  if (!pt->used) return;
  if (e->tracked_mem_bytes >= pt->mem_bytes) e->tracked_mem_bytes -= pt->mem_bytes;
  C3D_TexDelete(&pt->tex);
  memset(pt, 0, sizeof *pt);
  if (e->tex_count > 0) e->tex_count--;
}

/* --------------------------------------------------------------------------
 * Frame command recording
 * -------------------------------------------------------------------------- */
void pica3d_begin_frame(Pica3dEngine *e, float r, float g, float b, float a) {
  if (!e) return;
  e->clear_rgba[0] = r;
  e->clear_rgba[1] = g;
  e->clear_rgba[2] = b;
  e->clear_rgba[3] = a;
  e->mesh_cmd_count = 0;
  e->unlit_cmd_count = 0;
  e->has_frame = true;
}

void pica3d_set_sky(Pica3dEngine *e, bool enabled, const float *params15) {
  if (!e) return;
  e->sky_enabled = enabled;
  if (enabled && params15) {
    memcpy(e->sky_params, params15, sizeof e->sky_params);
  }
}

void pica3d_set_camera(Pica3dEngine *e, const float *params32) {
  if (!e || !params32) return;
  memcpy(e->cam_params, params32, sizeof e->cam_params);
}

void pica3d_get_camera_basis(const Pica3dEngine *e, float right[3], float up[3]) {
  if (!e) {
    right[0] = 1; right[1] = 0; right[2] = 0;
    up[0] = 0; up[1] = 1; up[2] = 0;
    return;
  }
  right[0] = e->cam_params[19]; right[1] = e->cam_params[20]; right[2] = e->cam_params[21];
  up[0]    = e->cam_params[22]; up[1]    = e->cam_params[23]; up[2]    = e->cam_params[24];
  float rl = right[0]*right[0] + right[1]*right[1] + right[2]*right[2];
  if (rl < 1e-4f) { right[0] = 1; right[1] = 0; right[2] = 0; }
  float ul = up[0]*up[0] + up[1]*up[1] + up[2]*up[2];
  if (ul < 1e-4f) { up[0] = 0; up[1] = 1; up[2] = 0; }
}

void pica3d_set_lights(Pica3dEngine *e, const float *params36) {
  if (!e || !params36) return;
  memcpy(e->light_params, params36, sizeof e->light_params);
}

void pica3d_set_fog(Pica3dEngine *e, float r, float g, float b, float density) {
  if (!e) return;
  e->fog_rgb[0] = r; e->fog_rgb[1] = g; e->fog_rgb[2] = b;
  e->fog_density = density;
}

void pica3d_set_environment(Pica3dEngine *e, int32_t tex_id) {
  if (!e) return;
  e->env_tex_id = tex_id;
}

void pica3d_set_bloom(Pica3dEngine *e, bool enabled, float threshold, float intensity) {
  if (!e) return;
  e->bloom_enabled = enabled;
  e->bloom_threshold = threshold;
  e->bloom_intensity = intensity;
}

void pica3d_set_mirror(Pica3dEngine *e, bool enabled, float plane_y, float reflectivity,
                       int32_t geo_id, int32_t tex_id, const float *params28) {
  if (!e) return;
  e->mirror_enabled = enabled;
  e->mirror_plane_y = plane_y;
  e->mirror_reflectivity = reflectivity;
  e->mirror_geo_id = geo_id;
  e->mirror_tex_id = tex_id;
  if (enabled && params28) {
    memcpy(e->mirror_params, params28, sizeof e->mirror_params);
  }
}

void pica3d_draw_mesh(Pica3dEngine *e, int32_t geo_id, int32_t tex_id,
                      const float *params30, uint32_t flags,
                      int32_t mr_tex_id, int32_t em_tex_id, int32_t nrm_tex_id) {
  if (!e || !params30 || e->mesh_cmd_count >= MAX_DRAW_CMDS) return;
  MeshDrawCmd *c = &e->mesh_cmds[e->mesh_cmd_count++];
  c->geo_id = geo_id;
  c->tex_id = tex_id;
  c->mr_tex_id = mr_tex_id;
  c->em_tex_id = em_tex_id;
  c->nrm_tex_id = nrm_tex_id;
  c->flags = flags;
  memcpy(c->model, params30, 16 * sizeof(float));
  c->color[0] = params30[16]; c->color[1] = params30[17];
  c->color[2] = params30[18]; c->color[3] = params30[19];
  c->emissive[0] = params30[20]; c->emissive[1] = params30[21]; c->emissive[2] = params30[22];
  c->roughness = params30[23];
  c->metalness = params30[24];
  c->env_int   = params30[25];
  c->uv_xform[0] = params30[26]; c->uv_xform[1] = params30[27];
  c->uv_xform[2] = params30[28]; c->uv_xform[3] = params30[29];
}

void pica3d_draw_instanced(Pica3dEngine *e, int32_t geo_id, int32_t tex_id,
                           const float *matrices, const float *colors, uint32_t count,
                           const float *params14, uint32_t flags) {
  if (!e || !matrices || !params14 || count == 0) return;
  for (uint32_t i = 0; i < count && e->mesh_cmd_count < MAX_DRAW_CMDS; i++) {
    MeshDrawCmd *c = &e->mesh_cmds[e->mesh_cmd_count++];
    c->geo_id = geo_id;
    c->tex_id = tex_id;
    c->mr_tex_id = 0;
    c->em_tex_id = 0;
    c->nrm_tex_id = 0;
    c->flags = flags;
    memcpy(c->model, matrices + (size_t)i * 16, 16 * sizeof(float));
    float cr = params14[0], cg = params14[1], cb = params14[2], ca = params14[3];
    if (colors) {
      cr *= colors[i * 3 + 0];
      cg *= colors[i * 3 + 1];
      cb *= colors[i * 3 + 2];
    }
    c->color[0] = cr; c->color[1] = cg; c->color[2] = cb; c->color[3] = ca;
    c->emissive[0] = params14[4]; c->emissive[1] = params14[5]; c->emissive[2] = params14[6];
    c->roughness = params14[7];
    c->metalness = params14[8];
    c->env_int   = params14[9];
    c->uv_xform[0] = params14[10]; c->uv_xform[1] = params14[11];
    c->uv_xform[2] = params14[12]; c->uv_xform[3] = params14[13];
  }
}

void pica3d_draw_unlit(Pica3dEngine *e, int32_t geo_id, int32_t prim_type,
                       const float *params22, uint32_t flags) {
  if (!e || !params22 || e->unlit_cmd_count >= MAX_UNLIT_CMDS) return;
  UnlitDrawCmd *c = &e->unlit_cmds[e->unlit_cmd_count++];
  c->geo_id = geo_id;
  c->prim_type = prim_type;
  c->flags = flags;
  memcpy(c->model, params22, 16 * sizeof(float));
  c->color[0] = params22[16]; c->color[1] = params22[17];
  c->color[2] = params22[18]; c->color[3] = params22[19];
  c->point_size = params22[20];
  c->atten_scale = params22[21];
}

void pica3d_end_frame(Pica3dEngine *e) {
  (void)e;
}

/* --------------------------------------------------------------------------
 * PICA200 Hardware Execution
 * -------------------------------------------------------------------------- */
static void bind_vbo(const Pica3dEngine *e, const Pica3dVertex *vbo) {
  C3D_BufInfo *buf = C3D_GetBufInfo();
  BufInfo_Init(buf);
  BufInfo_Add(buf, vbo, sizeof(Pica3dVertex), 4, 0x3210);
  C3D_SetAttrInfo((C3D_AttrInfo *)&e->attr_info);
}

static void draw_geo_triangles(Pica3dEngine *e, const PicaGeo *g, bool count_stats) {
  if (!g || !g->used || !g->vbo || g->vert_count == 0) return;
  bind_vbo(e, g->vbo);
  if (g->ibo && g->index_count >= 3) {
    C3D_DrawElements(GPU_TRIANGLES, (int)g->index_count, C3D_UNSIGNED_SHORT, g->ibo);
    if (count_stats) {
      e->stats.draw_calls++;
      e->stats.triangles += g->index_count / 3;
    }
  } else if (g->vert_count >= 3) {
    C3D_DrawArrays(GPU_TRIANGLES, 0, (int)g->vert_count);
    if (count_stats) {
      e->stats.draw_calls++;
      e->stats.triangles += g->vert_count / 3;
    }
  }
}

/* Convert PRIM_LINES / PRIM_LINE_STRIP vertices into a thin 3D ribbon VBO for PICA200. */
static void ensure_line_ribbon(PicaGeo *g, int32_t prim_type) {
  if (g->ribbon_vbo || !g->vbo || g->vert_count < 2) return;
  uint32_t segs = (prim_type == PICA3D_PRIM_LINES) ? (g->vert_count / 2) : (g->vert_count - 1);
  if (segs == 0) return;
  uint32_t nverts = segs * 6;
  Pica3dVertex *rb = (Pica3dVertex *)linearAlloc((size_t)nverts * sizeof(Pica3dVertex));
  if (!rb) return;

  float half_w = 0.045f;
  uint32_t out = 0;
  for (uint32_t s = 0; s < segs; s++) {
    uint32_t ia = (prim_type == PICA3D_PRIM_LINES) ? (s * 2) : s;
    uint32_t ib = ia + 1;
    Pica3dVertex a = g->vbo[ia];
    Pica3dVertex b = g->vbo[ib];
    float dx = b.px - a.px, dz = b.pz - a.pz;
    /* Perpendicular thickness vector (prefer vertical + radial offset so ring looks crisp from any angle) */
    float px = -dz, py = 0.0f, pz = dx;
    float plen = sqrtf(px * px + pz * pz);
    if (plen > 1e-4f) {
      px = (px / plen) * half_w;
      pz = (pz / plen) * half_w;
      py = half_w * 0.55f;
    } else {
      px = half_w; py = 0.0f; pz = 0.0f;
    }

    Pica3dVertex a0 = a, a1 = a, b0 = b, b1 = b;
    a0.px -= px; a0.py -= py; a0.pz -= pz;
    a1.px += px; a1.py += py; a1.pz += pz;
    b0.px -= px; b0.py -= py; b0.pz -= pz;
    b1.px += px; b1.py += py; b1.pz += pz;

    rb[out++] = a0; rb[out++] = b0; rb[out++] = b1;
    rb[out++] = a0; rb[out++] = b1; rb[out++] = a1;
  }
  GSPGPU_FlushDataCache(rb, (size_t)out * sizeof(Pica3dVertex));
  g->ribbon_vbo = rb;
  g->ribbon_verts = out;
}

static void setup_lights_for_view(Pica3dEngine *e, const C3D_Mtx *view) {
  const float *lp = e->light_params;
  /* Hemisphere average ambient (boosted slightly for 3DS screen gamma) */
  float amb_r = clamp01((lp[30] + lp[33]) * 0.55f + 0.08f);
  float amb_g = clamp01((lp[31] + lp[34]) * 0.55f + 0.08f);
  float amb_b = clamp01((lp[32] + lp[35]) * 0.55f + 0.10f);
  C3D_LightEnvAmbient(&e->light_env, amb_r, amb_g, amb_b);

  /* Light 0: Primary Directional Light (Three.js dir points toward light -> view-space vec, w=0). */
  C3D_FVec d_world = FVec4_New(lp[0], lp[1], lp[2], 0.0f);
  C3D_FVec d_view = Mtx_MultiplyFVec4(view, d_world);
  C3D_LightPosition(&e->lights[0], &d_view);
  C3D_LightColor(&e->lights[0], clamp01(lp[3] * 0.85f), clamp01(lp[4] * 0.85f), clamp01(lp[5] * 0.85f));
  C3D_LightTwoSideDiffuse(&e->lights[0], true);

  /* Lights 1..3: Point lights (params at [6..13], [14..21], [22..29]) */
  for (int i = 0; i < 3; i++) {
    const float *pl = lp + 6 + i * 8;
    float lr = pl[4], lg = pl[5], lb = pl[6];
    if (lr + lg + lb > 0.005f) {
      C3D_FVec p_world = FVec4_New(pl[0], pl[1], pl[2], 1.0f);
      C3D_FVec p_view = Mtx_MultiplyFVec4(view, p_world);
      C3D_LightPosition(&e->lights[1 + i], &p_view);
      C3D_LightColor(&e->lights[1 + i], clamp01(lr * 0.65f), clamp01(lg * 0.65f), clamp01(lb * 0.65f));
      C3D_LightDistAttn(&e->lights[1 + i], &e->lut_atten);
      C3D_LightTwoSideDiffuse(&e->lights[1 + i], true);
    } else {
      C3D_LightColor(&e->lights[1 + i], 0.0f, 0.0f, 0.0f);
    }
  }
}

static void configure_mesh_pipeline(Pica3dEngine *e, const MeshDrawCmd *c,
                                    const C3D_Mtx *proj, const C3D_Mtx *mv,
                                    bool mirrored) {
  C3D_BindProgram(&e->pbr_prog);
  C3D_FVUnifMtx4x4(GPU_VERTEX_SHADER, e->pbr_loc_proj, proj);
  C3D_FVUnifMtx4x4(GPU_VERTEX_SHADER, e->pbr_loc_mv, mv);

  bool is_earth = (c->flags & PICA3D_FLAG_EARTH) != 0;
  bool is_atmo  = (c->flags & PICA3D_FLAG_ATMO) != 0;
  bool is_unlit = (c->flags & PICA3D_FLAG_UNLIT) != 0;

  PicaTex *albedo = (c->tex_id > 0 && c->tex_id < MAX_TEXS && e->texs[c->tex_id].used)
                    ? &e->texs[c->tex_id] : NULL;
  PicaTex *env    = (e->env_tex_id > 0 && e->env_tex_id < MAX_TEXS && e->texs[e->env_tex_id].used)
                    ? &e->texs[e->env_tex_id] : NULL;
  PicaTex *em_tex = (c->em_tex_id > 0 && c->em_tex_id < MAX_TEXS && e->texs[c->em_tex_id].used)
                    ? &e->texs[c->em_tex_id] : NULL;

  C3D_FVUnifSet(GPU_VERTEX_SHADER, e->pbr_loc_color,
                clamp01(c->color[0]), clamp01(c->color[1]),
                clamp01(c->color[2]), clamp01(c->color[3]));
  C3D_FVUnifSet(GPU_VERTEX_SHADER, e->pbr_loc_uvx,
                c->uv_xform[0], c->uv_xform[1], c->uv_xform[2], c->uv_xform[3]);
  C3D_FVUnifSet(GPU_VERTEX_SHADER, e->pbr_loc_misc, 0.0f, is_earth ? 1.0f : 0.0f, 0.0f, 0.0f);

  /* Depth & culling */
  bool depth_test  = (c->flags & PICA3D_FLAG_DEPTH_TEST) != 0;
  bool depth_write = (c->flags & PICA3D_FLAG_DEPTH_WRITE) != 0;
  C3D_DepthTest(depth_test, depth_test ? GPU_GREATER : GPU_ALWAYS,
                depth_write ? GPU_WRITE_ALL : GPU_WRITE_COLOR);

  if (c->flags & PICA3D_FLAG_DOUBLE_SIDED) {
    C3D_CullFace(GPU_CULL_NONE);
  } else {
    bool back_only = (c->flags & PICA3D_FLAG_BACK_SIDE) != 0;
    if (mirrored) back_only = !back_only;
    C3D_CullFace(back_only ? GPU_CULL_FRONT_CCW : GPU_CULL_BACK_CCW);
  }

  /* Blending */
  if (c->flags & PICA3D_FLAG_ADDITIVE) {
    C3D_AlphaBlend(GPU_BLEND_ADD, GPU_BLEND_ADD, GPU_SRC_ALPHA, GPU_ONE,
                   GPU_SRC_ALPHA, GPU_ONE);
  } else if (c->flags & PICA3D_FLAG_TRANSPARENT) {
    C3D_AlphaBlend(GPU_BLEND_ADD, GPU_BLEND_ADD, GPU_SRC_ALPHA, GPU_ONE_MINUS_SRC_ALPHA,
                   GPU_SRC_ALPHA, GPU_ONE_MINUS_SRC_ALPHA);
  } else {
    C3D_AlphaBlend(GPU_BLEND_ADD, GPU_BLEND_ADD, GPU_ONE, GPU_ZERO, GPU_ONE, GPU_ZERO);
  }

  /* Reset combiner stages */
  for (int i = 0; i < 6; i++) C3D_TexEnvInit(C3D_GetTexEnv(i));
  C3D_TexEnvBufUpdate(C3D_Both, 0);

  if (is_atmo) {
    /* Atmospheric Fresnel Rim Glow: hardware Fresnel LUT in FRAGMENT_PRIMARY_COLOR.a! */
    C3D_Material mtl = {
      { 0.35f, 0.55f, 0.95f },
      { 0.45f, 0.72f, 1.00f },
      { 0.0f, 0.0f, 0.0f },
      { 0.0f, 0.0f, 0.0f },
      { 0.12f, 0.28f, 0.58f },
    };
    C3D_LightEnvMaterial(&e->light_env, &mtl);
    C3D_LightEnvLut(&e->light_env, GPU_LUT_FR, GPU_LUTINPUT_NV, false, &e->lut_fresnel);
    C3D_LightEnvFresnel(&e->light_env, GPU_PRI_ALPHA_FRESNEL);
    C3D_LightEnvBind(&e->light_env);

    C3D_TexEnv *t0 = C3D_GetTexEnv(0);
    C3D_TexEnvSrc(t0, C3D_RGB, GPU_PRIMARY_COLOR, GPU_FRAGMENT_PRIMARY_COLOR, 0);
    C3D_TexEnvFunc(t0, C3D_RGB, GPU_MODULATE);
    C3D_TexEnvSrc(t0, C3D_Alpha, GPU_FRAGMENT_PRIMARY_COLOR, GPU_PRIMARY_COLOR, 0);
    C3D_TexEnvFunc(t0, C3D_Alpha, GPU_MODULATE);
    return;
  }

  if (is_unlit) {
    C3D_LightEnvBind(NULL);
    C3D_TexEnv *t0 = C3D_GetTexEnv(0);
    if (albedo) {
      C3D_TexBind(0, &albedo->tex);
      C3D_TexEnvSrc(t0, C3D_Both, GPU_TEXTURE0, GPU_PRIMARY_COLOR, 0);
      C3D_TexEnvFunc(t0, C3D_Both, GPU_MODULATE);
    } else {
      C3D_TexEnvSrc(t0, C3D_Both, GPU_PRIMARY_COLOR, 0, 0);
      C3D_TexEnvFunc(t0, C3D_Both, GPU_REPLACE);
    }
    return;
  }

  /* Select roughness LUT tier (0=rough, 3=mirror-smooth) */
  int lut_idx = (c->roughness < 0.18f) ? 3 : (c->roughness < 0.38f) ? 2 : (c->roughness < 0.65f) ? 1 : 0;
  float spec_str = clamp01(0.18f + (1.0f - c->roughness) * 0.72f + c->metalness * 0.25f);
  float diff_str = clamp01(1.0f - c->metalness * 0.55f);

  C3D_Material mtl = {
    { 0.55f, 0.55f, 0.58f },
    { diff_str, diff_str, diff_str },
    { spec_str, spec_str, spec_str },
    { 0.0f, 0.0f, 0.0f },
    { clamp01(c->emissive[0]), clamp01(c->emissive[1]), clamp01(c->emissive[2]) },
  };
  C3D_LightEnvMaterial(&e->light_env, &mtl);
  C3D_LightEnvLut(&e->light_env, GPU_LUT_D0, GPU_LUTINPUT_NH, false, &e->lut_spec[lut_idx]);
  C3D_LightEnvFresnel(&e->light_env, GPU_NO_FRESNEL);
  C3D_LightEnvBind(&e->light_env);

  if (is_earth && albedo && em_tex) {
    /* Living Earth Day/Night Terminator on 6-stage TEV:
     * TEX0 = Day map, TEX1 = Night city lights (using surface UV via miscParams.y=1). */
    C3D_TexBind(0, &albedo->tex);
    C3D_TexBind(1, &em_tex->tex);

    /* Stage 0: Day lit = TEX0 * FRAGMENT_PRIMARY_COLOR */
    C3D_TexEnv *t0 = C3D_GetTexEnv(0);
    C3D_TexEnvSrc(t0, C3D_RGB, GPU_TEXTURE0, GPU_FRAGMENT_PRIMARY_COLOR, 0);
    C3D_TexEnvFunc(t0, C3D_RGB, GPU_MODULATE);
    C3D_TexEnvSrc(t0, C3D_Alpha, GPU_PRIMARY_COLOR, 0, 0);
    C3D_TexEnvFunc(t0, C3D_Alpha, GPU_REPLACE);

    /* Stage 1: Day + Ocean Specular (save into PREVIOUS_BUFFER) */
    C3D_TexEnv *t1 = C3D_GetTexEnv(1);
    C3D_TexEnvSrc(t1, C3D_RGB, GPU_PREVIOUS, GPU_FRAGMENT_SECONDARY_COLOR, 0);
    C3D_TexEnvFunc(t1, C3D_RGB, GPU_ADD);
    C3D_TexEnvBufUpdate(C3D_RGB, 1 << 1);

    /* Stage 2: Night mask = TEX1 * (1 - FRAGMENT_PRIMARY_COLOR) */
    C3D_TexEnv *t2 = C3D_GetTexEnv(2);
    C3D_TexEnvSrc(t2, C3D_RGB, GPU_TEXTURE1, GPU_FRAGMENT_PRIMARY_COLOR, 0);
    C3D_TexEnvOpRgb(t2, GPU_TEVOP_RGB_SRC_COLOR, GPU_TEVOP_RGB_ONE_MINUS_SRC_COLOR, 0);
    C3D_TexEnvFunc(t2, C3D_RGB, GPU_MODULATE);

    /* Stage 3: Combine Day(PREVIOUS_BUFFER) + Night(PREVIOUS) */
    C3D_TexEnv *t3 = C3D_GetTexEnv(3);
    C3D_TexEnvSrc(t3, C3D_RGB, GPU_PREVIOUS_BUFFER, GPU_PREVIOUS, 0);
    C3D_TexEnvFunc(t3, C3D_RGB, GPU_ADD);
    return;
  }

  /* Standard PBR pipeline (Damaged Helmet, Liquid Metal, Kinetic Wave pillars, Moon, Clouds) */
  int stage = 0;

  /* Stage 0: Base Albedo */
  C3D_TexEnv *t0 = C3D_GetTexEnv(stage++);
  if (albedo) {
    C3D_TexBind(0, &albedo->tex);
    C3D_TexEnvSrc(t0, C3D_Both, GPU_TEXTURE0, GPU_PRIMARY_COLOR, 0);
    C3D_TexEnvFunc(t0, C3D_Both, GPU_MODULATE);
  } else {
    C3D_TexEnvSrc(t0, C3D_Both, GPU_PRIMARY_COLOR, 0, 0);
    C3D_TexEnvFunc(t0, C3D_Both, GPU_REPLACE);
  }

  /* Stage 1: Hardware Per-Pixel Diffuse + Ambient */
  C3D_TexEnv *t1 = C3D_GetTexEnv(stage++);
  C3D_TexEnvSrc(t1, C3D_RGB, GPU_PREVIOUS, GPU_FRAGMENT_PRIMARY_COLOR, 0);
  C3D_TexEnvFunc(t1, C3D_RGB, GPU_MODULATE);
  C3D_TexEnvSrc(t1, C3D_Alpha, GPU_PREVIOUS, 0, 0);
  C3D_TexEnvFunc(t1, C3D_Alpha, GPU_REPLACE);

  /* Stage 2: Hardware Per-Pixel Blinn-Phong Specular */
  C3D_TexEnv *t2 = C3D_GetTexEnv(stage++);
  C3D_TexEnvSrc(t2, C3D_RGB, GPU_PREVIOUS, GPU_FRAGMENT_SECONDARY_COLOR, 0);
  C3D_TexEnvFunc(t2, C3D_RGB, GPU_ADD);
  C3D_TexEnvSrc(t2, C3D_Alpha, GPU_PREVIOUS, 0, 0);
  C3D_TexEnvFunc(t2, C3D_Alpha, GPU_REPLACE);

  /* Stage 3: Real-time HDRI Environment Sphere-Map Reflection on TEX1 */
  float env_weight = clamp01((c->metalness * 0.65f + (1.0f - c->roughness) * 0.28f) *
                             clamp01(c->env_int * 0.75f));
  if (env && env_weight > 0.08f && !(c->flags & PICA3D_FLAG_TRANSPARENT)) {
    C3D_TexBind(1, &env->tex);
    C3D_TexEnv *t3 = C3D_GetTexEnv(stage++);
    C3D_TexEnvSrc(t3, C3D_RGB, GPU_TEXTURE1, GPU_PREVIOUS, GPU_CONSTANT);
    C3D_TexEnvFunc(t3, C3D_RGB, GPU_INTERPOLATE);
    C3D_TexEnvColor(t3, pack_tev_color(env_weight, env_weight, env_weight, 1.0f));
    C3D_TexEnvSrc(t3, C3D_Alpha, GPU_PREVIOUS, 0, 0);
    C3D_TexEnvFunc(t3, C3D_Alpha, GPU_REPLACE);
  }

  /* Stage 4: Emissive Texture Map (e.g. Damaged Helmet visor glow!) on TEX2 */
  if (em_tex && stage < 6) {
    C3D_TexBind(2, &em_tex->tex);
    C3D_TexEnv *t4 = C3D_GetTexEnv(stage++);
    C3D_TexEnvSrc(t4, C3D_RGB, GPU_PREVIOUS, GPU_TEXTURE2, 0);
    C3D_TexEnvFunc(t4, C3D_RGB, GPU_ADD);
    C3D_TexEnvSrc(t4, C3D_Alpha, GPU_PREVIOUS, 0, 0);
    C3D_TexEnvFunc(t4, C3D_Alpha, GPU_REPLACE);
  }
}

static void render_eye(Pica3dEngine *e, C3D_RenderTarget *target,
                       float iod, bool count_stats) {
  C3D_RenderTargetClear(target, C3D_CLEAR_ALL,
                        pack_rgba_u32(e->clear_rgba[0], e->clear_rgba[1],
                                      e->clear_rgba[2], e->clear_rgba[3]),
                        0);
  C3D_FrameDrawOn(target);
  C3D_SetViewport(0, 0, 240, 400);
  C3D_SetScissor(GPU_SCISSOR_DISABLE, 0, 0, 0, 0);
  C3D_StencilTest(false, GPU_ALWAYS, 0, 0xFF, 0x00);

  /* Reconstruct right-handed view & PICA200 tilted (stereo) projection from camBuf. */
  C3D_FVec eye = FVec3_New(e->cam_params[16], e->cam_params[17], e->cam_params[18]);
  C3D_FVec fwd = FVec3_New(e->cam_params[25], e->cam_params[26], e->cam_params[27]);
  C3D_FVec up  = FVec3_New(e->cam_params[22], e->cam_params[23], e->cam_params[24]);
  C3D_FVec tgt = FVec3_Add(eye, fwd);
  float tan_half_fov = e->cam_params[28] > 0.05f ? e->cam_params[28] : 0.42f;
  float aspect = e->cam_params[29] > 0.2f ? e->cam_params[29] : (400.0f / 240.0f);
  float fovy = 2.0f * atanf(tan_half_fov);
  float eye_dist = sqrtf(eye.x * eye.x + eye.y * eye.y + eye.z * eye.z);
  float focal = eye_dist > 1.5f ? eye_dist : 5.0f;

  C3D_Mtx view, proj;
  Mtx_LookAt(&view, eye, tgt, up, false);
  Mtx_PerspStereoTilt(&proj, fovy, aspect, 0.15f, 95.0f, iod, focal, false);

  /* 1. Sky Dome */
  if (e->sky_enabled && e->sky_vbo && e->sky_ibo) {
    C3D_LightEnvBind(NULL);
    C3D_BindProgram(&e->unlit_prog);
    C3D_Mtx sky_view = view;
    sky_view.r[0].w = 0.0f; sky_view.r[1].w = 0.0f; sky_view.r[2].w = 0.0f;
    C3D_Mtx sky_mvp;
    Mtx_Multiply(&sky_mvp, &proj, &sky_view);
    C3D_FVUnifMtx4x4(GPU_VERTEX_SHADER, e->unlit_loc_mvp, &sky_mvp);
    C3D_FVUnifSet(GPU_VERTEX_SHADER, e->unlit_loc_color, 1.0f, 1.0f, 1.0f, 1.0f);
    C3D_DepthTest(false, GPU_ALWAYS, GPU_WRITE_COLOR);
    C3D_CullFace(GPU_CULL_NONE);
    C3D_AlphaBlend(GPU_BLEND_ADD, GPU_BLEND_ADD, GPU_ONE, GPU_ZERO, GPU_ONE, GPU_ZERO);
    for (int i = 0; i < 6; i++) C3D_TexEnvInit(C3D_GetTexEnv(i));
    C3D_TexEnv *t0 = C3D_GetTexEnv(0);
    C3D_TexEnvSrc(t0, C3D_Both, GPU_PRIMARY_COLOR, 0, 0);
    C3D_TexEnvFunc(t0, C3D_Both, GPU_REPLACE);
    bind_vbo(e, e->sky_vbo);
    C3D_DrawElements(GPU_TRIANGLES, (int)e->sky_icount, C3D_UNSIGNED_SHORT, e->sky_ibo);
  }

  /* Configure hardware view-space lights for this eye */
  setup_lights_for_view(e, &view);

  /* 2. Hardware Stenciled Planar Mirror Pass (Demo 2) */
  if (e->mirror_enabled && e->mirror_geo_id > 0 && e->mirror_geo_id < MAX_GEOS &&
      e->geos[e->mirror_geo_id].used) {
    const PicaGeo *mgeo = &e->geos[e->mirror_geo_id];
    C3D_Mtx m_model, m_mv;
    mtx_from_three(&m_model, e->mirror_params);
    Mtx_Multiply(&m_mv, &view, &m_model);

    /* 2a. Write stencil = 1 on mirror surface (color & depth write off) */
    C3D_LightEnvBind(NULL);
    C3D_BindProgram(&e->unlit_prog);
    C3D_Mtx m_mvp;
    Mtx_Multiply(&m_mvp, &proj, &m_mv);
    C3D_FVUnifMtx4x4(GPU_VERTEX_SHADER, e->unlit_loc_mvp, &m_mvp);
    C3D_FVUnifSet(GPU_VERTEX_SHADER, e->unlit_loc_color, 0, 0, 0, 0);
    C3D_DepthTest(true, GPU_GREATER, (GPU_WRITEMASK)0);
    C3D_CullFace(GPU_CULL_NONE);
    C3D_StencilTest(true, GPU_ALWAYS, 1, 0xFF, 0xFF);
    C3D_StencilOp(GPU_STENCIL_KEEP, GPU_STENCIL_KEEP, GPU_STENCIL_REPLACE);
    draw_geo_triangles(e, mgeo, false);

    /* 2b. Draw reflected meshes where stencil == 1 across y = planeY */
    C3D_Mtx refl;
    Mtx_Identity(&refl);
    refl.r[1].y = -1.0f;
    refl.r[1].w = 2.0f * e->mirror_plane_y;
    C3D_Mtx view_refl;
    Mtx_Multiply(&view_refl, &view, &refl);

    C3D_StencilTest(true, GPU_EQUAL, 1, 0xFF, 0x00);
    C3D_StencilOp(GPU_STENCIL_KEEP, GPU_STENCIL_KEEP, GPU_STENCIL_KEEP);

    for (uint32_t i = 0; i < e->mesh_cmd_count; i++) {
      const MeshDrawCmd *c = &e->mesh_cmds[i];
      if (!(c->flags & PICA3D_FLAG_REFLECTABLE)) continue;
      if (c->geo_id <= 0 || c->geo_id >= MAX_GEOS || !e->geos[c->geo_id].used) continue;
      C3D_Mtx model, mv;
      mtx_from_three(&model, c->model);
      Mtx_Multiply(&mv, &view_refl, &model);
      configure_mesh_pipeline(e, c, &proj, &mv, true);
      draw_geo_triangles(e, &e->geos[c->geo_id], count_stats);
    }

    /* 2c. Blend semi-transparent mirror floor on top of reflection */
    C3D_StencilTest(false, GPU_ALWAYS, 0, 0xFF, 0x00);
    MeshDrawCmd floor_cmd;
    memset(&floor_cmd, 0, sizeof floor_cmd);
    floor_cmd.geo_id = e->mirror_geo_id;
    floor_cmd.tex_id = e->mirror_tex_id;
    floor_cmd.flags = PICA3D_FLAG_DEPTH_TEST | PICA3D_FLAG_DEPTH_WRITE |
                      PICA3D_FLAG_TRANSPARENT | PICA3D_FLAG_DOUBLE_SIDED;
    memcpy(floor_cmd.model, e->mirror_params, 16 * sizeof(float));
    floor_cmd.color[0] = e->mirror_params[16];
    floor_cmd.color[1] = e->mirror_params[17];
    floor_cmd.color[2] = e->mirror_params[18];
    floor_cmd.color[3] = clamp01(1.0f - e->mirror_reflectivity * 0.65f);
    floor_cmd.roughness = e->mirror_params[20];
    floor_cmd.metalness = e->mirror_params[21];
    floor_cmd.env_int   = e->mirror_params[22];
    floor_cmd.uv_xform[0] = e->mirror_params[24];
    floor_cmd.uv_xform[1] = e->mirror_params[25];
    floor_cmd.uv_xform[2] = e->mirror_params[26];
    floor_cmd.uv_xform[3] = e->mirror_params[27];
    configure_mesh_pipeline(e, &floor_cmd, &proj, &m_mv, false);
    draw_geo_triangles(e, mgeo, count_stats);
  }

  /* 3. Main Meshes (opaque first, then transparent — already sorted by ConsoleRenderer) */
  for (uint32_t i = 0; i < e->mesh_cmd_count; i++) {
    const MeshDrawCmd *c = &e->mesh_cmds[i];
    if (c->geo_id <= 0 || c->geo_id >= MAX_GEOS || !e->geos[c->geo_id].used) continue;
    C3D_Mtx model, mv;
    mtx_from_three(&model, c->model);
    Mtx_Multiply(&mv, &view, &model);
    configure_mesh_pipeline(e, c, &proj, &mv, false);
    draw_geo_triangles(e, &e->geos[c->geo_id], count_stats);
  }

  /* 4. Unlit Points (3D star triangles) & Lines (3D ribbons) */
  if (e->unlit_cmd_count > 0) {
    C3D_LightEnvBind(NULL);
    C3D_BindProgram(&e->unlit_prog);
    for (int i = 0; i < 6; i++) C3D_TexEnvInit(C3D_GetTexEnv(i));
    C3D_TexEnvBufUpdate(C3D_Both, 0);
    C3D_TexEnv *t0 = C3D_GetTexEnv(0);
    C3D_TexEnvSrc(t0, C3D_Both, GPU_PRIMARY_COLOR, 0, 0);
    C3D_TexEnvFunc(t0, C3D_Both, GPU_REPLACE);
    C3D_CullFace(GPU_CULL_NONE);

    for (uint32_t i = 0; i < e->unlit_cmd_count; i++) {
      const UnlitDrawCmd *c = &e->unlit_cmds[i];
      if (c->geo_id <= 0 || c->geo_id >= MAX_GEOS || !e->geos[c->geo_id].used) continue;
      PicaGeo *g = &e->geos[c->geo_id];

      C3D_Mtx model, mv, mvp;
      mtx_from_three(&model, c->model);
      Mtx_Multiply(&mv, &view, &model);
      Mtx_Multiply(&mvp, &proj, &mv);
      C3D_FVUnifMtx4x4(GPU_VERTEX_SHADER, e->unlit_loc_mvp, &mvp);
      C3D_FVUnifSet(GPU_VERTEX_SHADER, e->unlit_loc_color,
                    clamp01(c->color[0]), clamp01(c->color[1]),
                    clamp01(c->color[2]), clamp01(c->color[3]));

      bool dt = (c->flags & PICA3D_FLAG_DEPTH_TEST) != 0;
      bool dw = (c->flags & PICA3D_FLAG_DEPTH_WRITE) != 0;
      C3D_DepthTest(dt, dt ? GPU_GREATER : GPU_ALWAYS, dw ? GPU_WRITE_ALL : GPU_WRITE_COLOR);
      if (c->flags & PICA3D_FLAG_ADDITIVE) {
        C3D_AlphaBlend(GPU_BLEND_ADD, GPU_BLEND_ADD, GPU_SRC_ALPHA, GPU_ONE,
                       GPU_SRC_ALPHA, GPU_ONE);
      } else if (c->flags & PICA3D_FLAG_TRANSPARENT) {
        C3D_AlphaBlend(GPU_BLEND_ADD, GPU_BLEND_ADD, GPU_SRC_ALPHA, GPU_ONE_MINUS_SRC_ALPHA,
                       GPU_SRC_ALPHA, GPU_ONE_MINUS_SRC_ALPHA);
      } else {
        C3D_AlphaBlend(GPU_BLEND_ADD, GPU_BLEND_ADD, GPU_ONE, GPU_ZERO, GPU_ONE, GPU_ZERO);
      }

      if (c->prim_type == PICA3D_PRIM_POINTS) {
        /* Dynamic starfield triangles emitted by pica3d_compute_step_particles */
        if (g->dynamic_is_triangles && g->vert_count >= 3) {
          bind_vbo(e, g->vbo);
          C3D_DrawArrays(GPU_TRIANGLES, 0, (int)g->vert_count);
          if (count_stats) {
            e->stats.draw_calls++;
            e->stats.points += g->vert_count / 3;
          }
        }
      } else if (c->prim_type == PICA3D_PRIM_LINES || c->prim_type == PICA3D_PRIM_LINE_STRIP) {
        ensure_line_ribbon(g, c->prim_type);
        if (g->ribbon_vbo && g->ribbon_verts >= 3) {
          bind_vbo(e, g->ribbon_vbo);
          C3D_DrawArrays(GPU_TRIANGLES, 0, (int)g->ribbon_verts);
          if (count_stats) {
            e->stats.draw_calls++;
            e->stats.lines += g->ribbon_verts / 6;
          }
        }
      }
    }
  }

  /* Leave clean state for pocket-3ds-pica 2D UI compositing right after this callback */
  C3D_LightEnvBind(NULL);
  C3D_StencilTest(false, GPU_ALWAYS, 0, 0xFF, 0x00);
  C3D_TexEnvBufUpdate(C3D_Both, 0);
}

bool pica3d_execute_pass(Pica3dEngine *e, C3D_RenderTarget *target_left,
                         C3D_RenderTarget *target_right) {
  if (!e || !e->has_frame || !target_left) return false;
  uint64_t t0 = osGetTime();

  e->stats.draw_calls = 0;
  e->stats.triangles = 0;
  e->stats.points = 0;
  e->stats.lines = 0;
  e->stats.geometries = e->geo_count;
  e->stats.textures = e->tex_count;
  e->stats.vram_bytes = (uint32_t)e->tracked_mem_bytes;

  if (e->sky_enabled) {
    update_sky_dome_colors(e);
  }

  float slider = osGet3DSliderState();
  bool stereo = (target_right != NULL && gfxIs3D() && slider > 0.02f);
  float iod = stereo ? (slider * 0.14f) : 0.0f;

  render_eye(e, target_left, -iod, true);
  if (stereo) {
    render_eye(e, target_right, +iod, false);
  }

  uint64_t t1 = osGetTime();
  e->stats.render_ms = (float)(t1 - t0);
  return true;
}

void pica3d_get_stats(const Pica3dEngine *e, Pica3dStats *out) {
  if (!e || !out) return;
  *out = e->stats;
}
