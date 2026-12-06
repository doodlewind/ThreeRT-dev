/* QuickJS zero-copy TypedArray bindings for `globalThis.__pica3d` (Nintendo 3DS PICA200).
 * Implements the exact shared ThreeNativeBridge contract (`console/js/bridge.ts`) so
 * `ConsoleRenderer` and `console/showcase/demos.ts` run unmodified on Old 3DS & New 3DS.
 */
#include "pica3d_js.h"

#include <3ds.h>
#include <string.h>

typedef struct {
  Pica3dEngine *engine;
  pica3d_poll_control_fn poll_control;
  void *control_ctx;
} Pica3dJsBinding;

static Pica3dJsBinding g_binding;

static const uint8_t *get_typed_bytes(JSContext *ctx, JSValueConst val, size_t *out_len) {
  size_t off = 0, len = 0, bpe = 0;
  JSValue ab = JS_GetTypedArrayBuffer(ctx, val, &off, &len, &bpe);
  if (JS_IsException(ab)) {
    JS_GetException(ctx); /* clear exception */
    return NULL;
  }
  size_t ab_size = 0;
  uint8_t *ptr = JS_GetArrayBuffer(ctx, &ab_size, ab);
  JS_FreeValue(ctx, ab);
  if (!ptr || off + len > ab_size) return NULL;
  if (out_len) *out_len = len;
  return ptr + off;
}

static JSValue js_create_geometry(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
  (void)this_val;
  if (!g_binding.engine || argc < 2) return JS_NewInt32(ctx, 0);
  size_t vbytes = 0;
  const uint8_t *vptr = get_typed_bytes(ctx, argv[0], &vbytes);
  int32_t vcount = 0;
  JS_ToInt32(ctx, &vcount, argv[1]);
  if (!vptr || vcount <= 0 || vbytes < (size_t)vcount * 16u * sizeof(float)) {
    return JS_NewInt32(ctx, 0);
  }
  const uint16_t *idx16 = NULL;
  const uint32_t *idx32 = NULL;
  uint32_t icount = 0;
  if (argc >= 3 && !JS_IsNull(argv[2]) && !JS_IsUndefined(argv[2])) {
    size_t off = 0, ilen = 0, bpe = 0;
    JSValue ab = JS_GetTypedArrayBuffer(ctx, argv[2], &off, &ilen, &bpe);
    if (!JS_IsException(ab)) {
      size_t ab_size = 0;
      uint8_t *ptr = JS_GetArrayBuffer(ctx, &ab_size, ab);
      JS_FreeValue(ctx, ab);
      if (ptr && off + ilen <= ab_size) {
        if (bpe == 2) {
          idx16 = (const uint16_t *)(ptr + off);
          icount = (uint32_t)(ilen / 2);
        } else if (bpe == 4) {
          idx32 = (const uint32_t *)(ptr + off);
          icount = (uint32_t)(ilen / 4);
        }
      }
    } else {
      JS_GetException(ctx);
    }
  }
  int32_t id = pica3d_create_geometry(g_binding.engine, (const float *)vptr,
                                      (uint32_t)vcount, idx16, idx32, icount);
  return JS_NewInt32(ctx, id);
}

static JSValue js_create_dynamic_geometry(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
  (void)this_val;
  if (!g_binding.engine || argc < 1) return JS_NewInt32(ctx, 0);
  int32_t max_v = 0;
  JS_ToInt32(ctx, &max_v, argv[0]);
  if (max_v <= 0) return JS_NewInt32(ctx, 0);
  return JS_NewInt32(ctx, pica3d_create_dynamic_geometry(g_binding.engine, (uint32_t)max_v));
}

static JSValue js_update_geometry(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
  (void)this_val;
  if (!g_binding.engine || argc < 3) return JS_FALSE;
  int32_t geo_id = 0, vcount = 0;
  JS_ToInt32(ctx, &geo_id, argv[0]);
  size_t vbytes = 0;
  const uint8_t *vptr = get_typed_bytes(ctx, argv[1], &vbytes);
  JS_ToInt32(ctx, &vcount, argv[2]);
  if (!vptr || vcount < 0 || vbytes < (size_t)vcount * 16u * sizeof(float)) return JS_FALSE;
  return JS_NewBool(ctx, pica3d_update_geometry(g_binding.engine, geo_id,
                                                (const float *)vptr, (uint32_t)vcount));
}

static JSValue js_dispose_geometry(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
  (void)this_val;
  if (g_binding.engine && argc >= 1) {
    int32_t id = 0;
    JS_ToInt32(ctx, &id, argv[0]);
    pica3d_dispose_geometry(g_binding.engine, id);
  }
  return JS_UNDEFINED;
}

static JSValue js_create_texture(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
  (void)this_val;
  if (!g_binding.engine || argc < 5) return JS_NewInt32(ctx, 0);
  size_t len = 0;
  const uint8_t *ptr = get_typed_bytes(ctx, argv[0], &len);
  int32_t w = 0, h = 0;
  JS_ToInt32(ctx, &w, argv[1]);
  JS_ToInt32(ctx, &h, argv[2]);
  bool repeat = JS_ToBool(ctx, argv[3]) > 0;
  bool linear = JS_ToBool(ctx, argv[4]) > 0;
  if (!ptr || w <= 0 || h <= 0) return JS_NewInt32(ctx, 0);
  return JS_NewInt32(ctx, pica3d_create_texture(g_binding.engine, ptr, (uint32_t)len,
                                                (uint32_t)w, (uint32_t)h, repeat, linear));
}

static JSValue js_dispose_texture(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
  (void)this_val;
  if (g_binding.engine && argc >= 1) {
    int32_t id = 0;
    JS_ToInt32(ctx, &id, argv[0]);
    pica3d_dispose_texture(g_binding.engine, id);
  }
  return JS_UNDEFINED;
}

static JSValue js_begin_frame(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
  (void)this_val;
  if (!g_binding.engine || argc < 4) return JS_UNDEFINED;
  double r = 0, g = 0, b = 0, a = 1;
  JS_ToFloat64(ctx, &r, argv[0]);
  JS_ToFloat64(ctx, &g, argv[1]);
  JS_ToFloat64(ctx, &b, argv[2]);
  JS_ToFloat64(ctx, &a, argv[3]);
  pica3d_begin_frame(g_binding.engine, (float)r, (float)g, (float)b, (float)a);
  return JS_UNDEFINED;
}

static JSValue js_set_sky(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
  (void)this_val;
  if (!g_binding.engine || argc < 1) return JS_UNDEFINED;
  bool enabled = JS_ToBool(ctx, argv[0]) > 0;
  const float *params = NULL;
  if (enabled && argc >= 2) {
    size_t len = 0;
    const uint8_t *p = get_typed_bytes(ctx, argv[1], &len);
    if (p && len >= 15u * sizeof(float)) params = (const float *)p;
  }
  pica3d_set_sky(g_binding.engine, enabled, params);
  return JS_UNDEFINED;
}

static JSValue js_set_camera(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
  (void)this_val;
  if (!g_binding.engine || argc < 1) return JS_UNDEFINED;
  size_t len = 0;
  const uint8_t *p = get_typed_bytes(ctx, argv[0], &len);
  if (p && len >= 31u * sizeof(float)) pica3d_set_camera(g_binding.engine, (const float *)p);
  return JS_UNDEFINED;
}

static JSValue js_set_lights(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
  (void)this_val;
  if (!g_binding.engine || argc < 1) return JS_UNDEFINED;
  size_t len = 0;
  const uint8_t *p = get_typed_bytes(ctx, argv[0], &len);
  if (p && len >= 36u * sizeof(float)) pica3d_set_lights(g_binding.engine, (const float *)p);
  return JS_UNDEFINED;
}

static JSValue js_set_fog(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
  (void)this_val;
  if (!g_binding.engine || argc < 4) return JS_UNDEFINED;
  double r = 0, g = 0, b = 0, d = 0;
  JS_ToFloat64(ctx, &r, argv[0]);
  JS_ToFloat64(ctx, &g, argv[1]);
  JS_ToFloat64(ctx, &b, argv[2]);
  JS_ToFloat64(ctx, &d, argv[3]);
  pica3d_set_fog(g_binding.engine, (float)r, (float)g, (float)b, (float)d);
  return JS_UNDEFINED;
}

static JSValue js_set_environment(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
  (void)this_val;
  if (g_binding.engine && argc >= 1) {
    int32_t id = 0;
    JS_ToInt32(ctx, &id, argv[0]);
    pica3d_set_environment(g_binding.engine, id);
  }
  return JS_UNDEFINED;
}

static JSValue js_set_bloom(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
  (void)this_val;
  if (!g_binding.engine || argc < 3) return JS_UNDEFINED;
  bool en = JS_ToBool(ctx, argv[0]) > 0;
  double th = 0.6, in = 0.5;
  JS_ToFloat64(ctx, &th, argv[1]);
  JS_ToFloat64(ctx, &in, argv[2]);
  pica3d_set_bloom(g_binding.engine, en, (float)th, (float)in);
  return JS_UNDEFINED;
}

static JSValue js_set_mirror(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
  (void)this_val;
  if (!g_binding.engine || argc < 1) return JS_UNDEFINED;
  bool en = JS_ToBool(ctx, argv[0]) > 0;
  if (!en) {
    pica3d_set_mirror(g_binding.engine, false, 0, 0, 0, 0, NULL);
    return JS_UNDEFINED;
  }
  double py = 0, refl = 0.5;
  int32_t gid = 0, tid = 0;
  const float *params = NULL;
  if (argc >= 2) JS_ToFloat64(ctx, &py, argv[1]);
  if (argc >= 3) JS_ToFloat64(ctx, &refl, argv[2]);
  if (argc >= 4) JS_ToInt32(ctx, &gid, argv[3]);
  if (argc >= 5) JS_ToInt32(ctx, &tid, argv[4]);
  if (argc >= 6) {
    size_t len = 0;
    const uint8_t *p = get_typed_bytes(ctx, argv[5], &len);
    if (p && len >= 28u * sizeof(float)) params = (const float *)p;
  }
  pica3d_set_mirror(g_binding.engine, en, (float)py, (float)refl, gid, tid, params);
  return JS_UNDEFINED;
}

static JSValue js_draw_mesh(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
  (void)this_val;
  if (!g_binding.engine || argc < 4) return JS_UNDEFINED;
  int32_t gid = 0, tid = 0, flags = 0, mr = 0, em = 0, nrm = 0;
  JS_ToInt32(ctx, &gid, argv[0]);
  JS_ToInt32(ctx, &tid, argv[1]);
  size_t len = 0;
  const uint8_t *p = get_typed_bytes(ctx, argv[2], &len);
  JS_ToInt32(ctx, &flags, argv[3]);
  if (argc >= 5) JS_ToInt32(ctx, &mr, argv[4]);
  if (argc >= 6) JS_ToInt32(ctx, &em, argv[5]);
  if (argc >= 7) JS_ToInt32(ctx, &nrm, argv[6]);
  if (p && len >= 30u * sizeof(float)) {
    pica3d_draw_mesh(g_binding.engine, gid, tid, (const float *)p,
                     (uint32_t)flags, mr, em, nrm);
  }
  return JS_UNDEFINED;
}

static JSValue js_draw_instanced(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
  (void)this_val;
  if (!g_binding.engine || argc < 7) return JS_UNDEFINED;
  int32_t gid = 0, tid = 0, count = 0, flags = 0;
  JS_ToInt32(ctx, &gid, argv[0]);
  JS_ToInt32(ctx, &tid, argv[1]);
  size_t mlen = 0, clen = 0, plen = 0;
  const uint8_t *mptr = get_typed_bytes(ctx, argv[2], &mlen);
  const uint8_t *cptr = (!JS_IsNull(argv[3]) && !JS_IsUndefined(argv[3]))
                        ? get_typed_bytes(ctx, argv[3], &clen) : NULL;
  JS_ToInt32(ctx, &count, argv[4]);
  const uint8_t *pptr = get_typed_bytes(ctx, argv[5], &plen);
  JS_ToInt32(ctx, &flags, argv[6]);
  if (mptr && pptr && count > 0 &&
      mlen >= (size_t)count * 16u * sizeof(float) &&
      plen >= 14u * sizeof(float)) {
    const float *cols = (cptr && clen >= (size_t)count * 3u * sizeof(float))
                        ? (const float *)cptr : NULL;
    pica3d_draw_instanced(g_binding.engine, gid, tid, (const float *)mptr,
                          cols, (uint32_t)count, (const float *)pptr, (uint32_t)flags);
  }
  return JS_UNDEFINED;
}

static JSValue js_draw_unlit(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
  (void)this_val;
  if (!g_binding.engine || argc < 4) return JS_UNDEFINED;
  int32_t gid = 0, prim = 0, flags = 0;
  JS_ToInt32(ctx, &gid, argv[0]);
  JS_ToInt32(ctx, &prim, argv[1]);
  size_t len = 0;
  const uint8_t *p = get_typed_bytes(ctx, argv[2], &len);
  JS_ToInt32(ctx, &flags, argv[3]);
  if (p && len >= 22u * sizeof(float)) {
    pica3d_draw_unlit(g_binding.engine, gid, prim, (const float *)p, (uint32_t)flags);
  }
  return JS_UNDEFINED;
}

static JSValue js_end_frame(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
  (void)ctx; (void)this_val; (void)argc; (void)argv;
  if (g_binding.engine) pica3d_end_frame(g_binding.engine);
  return JS_UNDEFINED;
}

static JSValue js_get_stats(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
  (void)this_val; (void)argc; (void)argv;
  Pica3dStats st;
  memset(&st, 0, sizeof st);
  if (g_binding.engine) pica3d_get_stats(g_binding.engine, &st);
  JSValue obj = JS_NewObject(ctx);
  JS_SetPropertyStr(ctx, obj, "drawCalls", JS_NewUint32(ctx, st.draw_calls));
  JS_SetPropertyStr(ctx, obj, "triangles", JS_NewUint32(ctx, st.triangles));
  JS_SetPropertyStr(ctx, obj, "points", JS_NewUint32(ctx, st.points));
  JS_SetPropertyStr(ctx, obj, "lines", JS_NewUint32(ctx, st.lines));
  JS_SetPropertyStr(ctx, obj, "geometries", JS_NewUint32(ctx, st.geometries));
  JS_SetPropertyStr(ctx, obj, "textures", JS_NewUint32(ctx, st.textures));
  JS_SetPropertyStr(ctx, obj, "vramBytes", JS_NewUint32(ctx, st.vram_bytes));
  JS_SetPropertyStr(ctx, obj, "tvWidth", JS_NewUint32(ctx, st.tv_width));
  JS_SetPropertyStr(ctx, obj, "tvHeight", JS_NewUint32(ctx, st.tv_height));
  JS_SetPropertyStr(ctx, obj, "renderMs", JS_NewFloat64(ctx, st.render_ms));
  return obj;
}

static JSValue js_spu_marching_cubes(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
  (void)this_val;
  if (!g_binding.engine || argc < 7) return JS_NewInt32(ctx, 0);
  int32_t gid = 0, grid_n = 16, mode = 1;
  double half = 2.0, iso = 1.0, time_s = 0.0;
  JS_ToInt32(ctx, &gid, argv[0]);
  JS_ToInt32(ctx, &grid_n, argv[1]);
  JS_ToFloat64(ctx, &half, argv[2]);
  JS_ToFloat64(ctx, &iso, argv[3]);
  JS_ToFloat64(ctx, &time_s, argv[4]);
  JS_ToInt32(ctx, &mode, argv[5]);
  size_t blen = 0;
  const uint8_t *bptr = get_typed_bytes(ctx, argv[6], &blen);
  uint32_t bcount = (uint32_t)(blen / (4u * sizeof(float)));
  if (!bptr || bcount == 0) return JS_NewInt32(ctx, 0);
  uint32_t verts = pica3d_compute_marching_cubes(g_binding.engine, gid, (uint32_t)grid_n,
                                                 (float)half, (float)iso, (float)time_s,
                                                 (uint32_t)mode, (const float *)bptr, bcount);
  return JS_NewUint32(ctx, verts);
}

static JSValue js_spu_init_particles(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
  (void)this_val;
  if (!g_binding.engine || argc < 3) return JS_FALSE;
  int32_t count = 1024;
  double r_in = 5.0, r_out = 26.0;
  JS_ToInt32(ctx, &count, argv[0]);
  JS_ToFloat64(ctx, &r_in, argv[1]);
  JS_ToFloat64(ctx, &r_out, argv[2]);
  if (count < 0) count = 0;
  return JS_NewBool(ctx, pica3d_compute_init_particles(g_binding.engine, (uint32_t)count,
                                                       (float)r_in, (float)r_out));
}

static JSValue js_spu_step_particles(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
  (void)this_val;
  if (!g_binding.engine || argc < 5) return JS_NewInt32(ctx, 0);
  int32_t gid = 0, count = 0;
  double time_s = 0, curl = 0.5, swirl = 0.1;
  JS_ToInt32(ctx, &gid, argv[0]);
  JS_ToInt32(ctx, &count, argv[1]);
  JS_ToFloat64(ctx, &time_s, argv[2]);
  JS_ToFloat64(ctx, &curl, argv[3]);
  JS_ToFloat64(ctx, &swirl, argv[4]);
  if (count <= 0) return JS_NewInt32(ctx, 0);
  uint32_t n = pica3d_compute_step_particles(g_binding.engine, gid, (uint32_t)count,
                                             (float)time_s, (float)curl, (float)swirl);
  return JS_NewUint32(ctx, n);
}

static JSValue js_get_spu_stats(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
  (void)this_val; (void)argc; (void)argv;
  Pica3dComputeStats st;
  pica3d_get_compute_stats(g_binding.engine, &st);
  JSValue obj = JS_NewObject(ctx);
  JS_SetPropertyStr(ctx, obj, "activeSpus", JS_NewUint32(ctx, st.active_spus));
  JS_SetPropertyStr(ctx, obj, "lastMs", JS_NewFloat64(ctx, st.last_ms));
  JS_SetPropertyStr(ctx, obj, "lastVerts", JS_NewUint32(ctx, st.last_verts));
  JS_SetPropertyStr(ctx, obj, "totalDispatches", JS_NewUint32(ctx, st.total_dispatches));
  return obj;
}

static JSValue js_load_scene(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
  (void)ctx; (void)this_val; (void)argc; (void)argv;
  return JS_FALSE;
}
static JSValue js_unload_scene(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
  (void)ctx; (void)this_val; (void)argc; (void)argv;
  return JS_UNDEFINED;
}
static JSValue js_set_scene_opts(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
  (void)ctx; (void)this_val; (void)argc; (void)argv;
  return JS_UNDEFINED;
}
static JSValue js_get_scene_info(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
  (void)this_val; (void)argc; (void)argv;
  JSValue obj = JS_NewObject(ctx);
  JS_SetPropertyStr(ctx, obj, "loaded", JS_FALSE);
  JS_SetPropertyStr(ctx, obj, "cameras", JS_NewArray(ctx));
  return obj;
}
static JSValue js_now_ms(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
  (void)this_val; (void)argc; (void)argv;
  return JS_NewFloat64(ctx, (double)osGetTime());
}
static JSValue js_get_control(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
  (void)this_val; (void)argc; (void)argv;
  if (!g_binding.poll_control) return JS_NULL;
  const char *s = g_binding.poll_control(g_binding.control_ctx);
  return s ? JS_NewString(ctx, s) : JS_NULL;
}

bool pica3d_js_install(JSContext *ctx, Pica3dEngine *engine,
                       pica3d_poll_control_fn poll_control, void *control_ctx) {
  if (!ctx || !engine) return false;
  g_binding.engine = engine;
  g_binding.poll_control = poll_control;
  g_binding.control_ctx = control_ctx;

  JSValue global = JS_GetGlobalObject(ctx);
  JSValue obj = JS_NewObject(ctx);

#define BIND(name, fn, nargs) \
  JS_SetPropertyStr(ctx, obj, name, JS_NewCFunction(ctx, fn, name, nargs))

  BIND("createGeometry", js_create_geometry, 3);
  BIND("createDynamicGeometry", js_create_dynamic_geometry, 1);
  BIND("updateGeometry", js_update_geometry, 3);
  BIND("disposeGeometry", js_dispose_geometry, 1);
  BIND("createTexture", js_create_texture, 5);
  BIND("disposeTexture", js_dispose_texture, 1);
  BIND("beginFrame", js_begin_frame, 4);
  BIND("setSky", js_set_sky, 2);
  BIND("setCamera", js_set_camera, 1);
  BIND("setLights", js_set_lights, 1);
  BIND("setFog", js_set_fog, 4);
  BIND("setEnvironment", js_set_environment, 1);
  BIND("setBloom", js_set_bloom, 3);
  BIND("setMirror", js_set_mirror, 6);
  BIND("drawMesh", js_draw_mesh, 7);
  BIND("drawInstanced", js_draw_instanced, 7);
  BIND("drawUnlit", js_draw_unlit, 4);
  BIND("endFrame", js_end_frame, 0);
  BIND("getStats", js_get_stats, 0);
  BIND("spuMarchingCubes", js_spu_marching_cubes, 7);
  BIND("spuInitParticles", js_spu_init_particles, 3);
  BIND("spuStepParticles", js_spu_step_particles, 5);
  BIND("getSpuStats", js_get_spu_stats, 0);
  BIND("loadScene", js_load_scene, 1);
  BIND("unloadScene", js_unload_scene, 0);
  BIND("setSceneOpts", js_set_scene_opts, 6);
  BIND("getSceneInfo", js_get_scene_info, 0);
  BIND("nowMs", js_now_ms, 0);
  BIND("getControl", js_get_control, 0);
#undef BIND

  JS_SetPropertyStr(ctx, global, "__pica3d", obj);
  JS_FreeValue(ctx, global);
  return true;
}
