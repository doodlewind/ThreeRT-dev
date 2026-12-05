#ifndef THREERT_3DS_PICA3D_H
#define THREERT_3DS_PICA3D_H

#include <citro3d.h>
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

/* Flags matching console/js/renderer.ts (identical across PS3, PS Vita, and 3DS). */
#define PICA3D_FLAG_DOUBLE_SIDED  (1u << 0)
#define PICA3D_FLAG_BACK_SIDE     (1u << 1)
#define PICA3D_FLAG_TRANSPARENT   (1u << 2)
#define PICA3D_FLAG_ADDITIVE      (1u << 3)
#define PICA3D_FLAG_WIREFRAME     (1u << 4)
#define PICA3D_FLAG_DEPTH_WRITE   (1u << 5)
#define PICA3D_FLAG_DEPTH_TEST    (1u << 6)
#define PICA3D_FLAG_REFLECTABLE   (1u << 7)
#define PICA3D_FLAG_UNLIT         (1u << 8)
#define PICA3D_FLAG_NORMAL_VIS    (1u << 9)
#define PICA3D_FLAG_POINT_SPRITE  (1u << 10)
#define PICA3D_FLAG_EARTH         (1u << 11)
#define PICA3D_FLAG_ATMO          (1u << 12)

#define PICA3D_PRIM_TRIANGLES     0
#define PICA3D_PRIM_POINTS        1
#define PICA3D_PRIM_LINES         2
#define PICA3D_PRIM_LINE_STRIP    3

/* Compact 48-byte PICA200 vertex: pos(3), normal(3), uv(2), color(4).
 * Input from JS ConsoleRenderer is 16 floats (64 bytes, with tan4 at [12..15]). */
typedef struct {
  float px, py, pz;
  float nx, ny, nz;
  float u, v;
  float r, g, b, a;
} Pica3dVertex;

typedef struct {
  uint32_t draw_calls;
  uint32_t triangles;
  uint32_t points;
  uint32_t lines;
  uint32_t geometries;
  uint32_t textures;
  uint32_t vram_bytes;
  uint32_t tv_width;
  uint32_t tv_height;
  float render_ms;
} Pica3dStats;

typedef struct {
  uint32_t active_spus;
  float last_ms;
  uint32_t last_verts;
  uint32_t total_dispatches;
} Pica3dComputeStats;

typedef struct {
  const void *pbr_shbin;
  uint32_t pbr_shbin_size;
  const void *unlit_shbin;
  uint32_t unlit_shbin_size;
} Pica3dShaders;

typedef struct Pica3dEngine Pica3dEngine;

Pica3dEngine *pica3d_create(const Pica3dShaders *shaders);
void pica3d_destroy(Pica3dEngine *e);
void pica3d_reset(Pica3dEngine *e);

/* Resource management */
int32_t pica3d_create_geometry(Pica3dEngine *e, const float *interleaved16,
                               uint32_t vert_count, const uint16_t *indices16,
                               const uint32_t *indices32, uint32_t index_count);
int32_t pica3d_create_dynamic_geometry(Pica3dEngine *e, uint32_t max_verts);
bool pica3d_update_geometry(Pica3dEngine *e, int32_t geo_id,
                            const float *interleaved16, uint32_t vert_count);
void pica3d_dispose_geometry(Pica3dEngine *e, int32_t geo_id);

/* Direct dynamic VBO access for native ARM11 compute (Marching Cubes / Particles). */
Pica3dVertex *pica3d_map_dynamic_vbo(Pica3dEngine *e, int32_t geo_id, uint32_t *out_max_verts);
void pica3d_commit_dynamic_vbo(Pica3dEngine *e, int32_t geo_id, uint32_t vert_count, bool is_triangles);

int32_t pica3d_create_texture(Pica3dEngine *e, const uint8_t *rgba_or_rgb,
                              uint32_t byte_len, uint32_t width, uint32_t height,
                              bool repeat, bool linear);
void pica3d_dispose_texture(Pica3dEngine *e, int32_t tex_id);

/* Frame submission (recorded during JS render(), executed in pocket_pica_config.scene). */
void pica3d_begin_frame(Pica3dEngine *e, float r, float g, float b, float a);
void pica3d_set_sky(Pica3dEngine *e, bool enabled, const float *params15);
void pica3d_set_camera(Pica3dEngine *e, const float *params32);
void pica3d_set_lights(Pica3dEngine *e, const float *params36);
void pica3d_set_fog(Pica3dEngine *e, float r, float g, float b, float density);
void pica3d_set_environment(Pica3dEngine *e, int32_t tex_id);
void pica3d_set_bloom(Pica3dEngine *e, bool enabled, float threshold, float intensity);
void pica3d_set_mirror(Pica3dEngine *e, bool enabled, float plane_y, float reflectivity,
                       int32_t geo_id, int32_t tex_id, const float *params28);
void pica3d_draw_mesh(Pica3dEngine *e, int32_t geo_id, int32_t tex_id,
                      const float *params30, uint32_t flags,
                      int32_t mr_tex_id, int32_t em_tex_id, int32_t nrm_tex_id);
void pica3d_draw_instanced(Pica3dEngine *e, int32_t geo_id, int32_t tex_id,
                           const float *matrices, const float *colors, uint32_t count,
                           const float *params14, uint32_t flags);
void pica3d_draw_unlit(Pica3dEngine *e, int32_t geo_id, int32_t prim_type,
                       const float *params22, uint32_t flags);
void pica3d_end_frame(Pica3dEngine *e);

/* Executed inside pocket_pica_config.scene callback on primary display (left + optional stereo right). */
bool pica3d_execute_pass(Pica3dEngine *e, C3D_RenderTarget *target_left,
                         C3D_RenderTarget *target_right);

void pica3d_get_stats(const Pica3dEngine *e, Pica3dStats *out);

/* Native ARM11 compute (Marching Cubes + 3D Starfield triangles) */
uint32_t pica3d_compute_marching_cubes(Pica3dEngine *e, int32_t geo_id,
                                       uint32_t grid_n, float bounds_half,
                                       float iso_level, float time_s,
                                       uint32_t color_mode,
                                       const float *balls_xyzw, uint32_t ball_count);
bool pica3d_compute_init_particles(Pica3dEngine *e, uint32_t count, float inner_r, float outer_r);
uint32_t pica3d_compute_step_particles(Pica3dEngine *e, int32_t geo_id,
                                       uint32_t count, float time_s,
                                       float curl_amp, float swirl_speed);
void pica3d_get_compute_stats(const Pica3dEngine *e, Pica3dComputeStats *out);

/* Camera basis getter for billboarded star triangles */
void pica3d_get_camera_basis(const Pica3dEngine *e, float right[3], float up[3]);

#endif
