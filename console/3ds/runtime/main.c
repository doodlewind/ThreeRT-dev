/* ThreeRT Nintendo 3DS Console Runtime:
 * - Hardware DMP PICA200 3D PBR + Stenciled Mirror + Stereoscopic 3D engine (`globalThis.__pica3d`)
 * - Dual-screen PocketJS UI (400x240 top + 320x240 bottom touch) composited over 3D
 * - Persistent Wi-Fi TCP DevShell (port 9333): STATUS, SHOT, RELOAD, CONTROL, INPUT, LOG, UPLOAD, EXIT
 * - Automatically detects Old 3DS vs New 3DS and adapts clock speed + QuickJS heap limit
 */
#include <3ds.h>
#include <citro3d.h>
#include <pocket_guest_quickjs.h>
#include <pocket_pica_driver.h>
#include <pocket_qjs_program.h>
#include "pocket_profile.h"
#include "package_source.h"
#include "input.h"
#include "input_source.h"
#include "vshader_shbin.h"
#include "pbr3d_shbin.h"
#include "unlit3d_shbin.h"
#include "pica3d.h"
#include "pica3d_js.h"
#include "devshell.h"

#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>

unsigned int __stacksize__ = 512 * 1024;

static volatile bool g_running = true;

static void log_line(const char *fmt, ...) {
  mkdir("sdmc:/threert", 0777);
  FILE *fp = fopen(THREERT_3DS_LOG_PATH, "a");
  if (!fp) return;
  va_list ap;
  va_start(ap, fmt);
  vfprintf(fp, fmt, ap);
  va_end(ap);
  fputc('\n', fp);
  fclose(fp);
}

static void on_js_log(void *ctx, pocket_qjs_log_level level, const uint8_t *msg, size_t len) {
  (void)ctx;
  const char *tag = level == POCKET_QJS_ERROR ? "ERR" :
                    level == POCKET_QJS_WARN  ? "WRN" : "LOG";
  log_line("[JS %s] %.*s", tag, (int)len, (const char *)msg);
}

typedef struct {
  pocket_pica_renderer *renderer;
  pocket_pica_display *primary;
  pocket_pica_display *auxiliary;
  C3D_RenderTarget *top;
  C3D_RenderTarget *top_right;
  C3D_RenderTarget *bottom;
  Pica3dEngine *pica3d;
  pocket_3ds_input_source input;
  threert_3ds_devshell devshell;
  pocket_3ds_file_source file;
  bool file_open;
  pocket_runtime *runtime;
  PocketQjsProgram *program;
  pocket_guest_quickjs *guest;
  JSRuntime *js_runtime;
  JSContext *js_context;
  size_t heap_limit;
  size_t bundle_bytes;
  bool is_new_3ds;
  bool app_running;
  uint32_t frame;
  uint32_t reloads;
  uint32_t fps_x10;
  uint64_t fps_window_start;
  uint32_t fps_window_frames;
  char last_error[256];
  char control_json[512];
  bool control_dirty;
} host_state;

static int32_t compose(void *context, pocket_runtime *runtime) {
  host_state *s = (host_state *)context;
  pocket_renderer_id renderer_id =
    pocket_runtime_add_renderer(runtime, pocket_pica_renderer_vtable(), s->renderer);
  if (renderer_id == POCKET_RENDERER_INVALID ||
      pocket_runtime_add_display(runtime, pocket_pica_display_vtable(), s->primary, renderer_id) ||
      pocket_runtime_add_display(runtime, pocket_pica_display_vtable(), s->auxiliary, renderer_id) ||
      pocket_runtime_add_input_source(runtime, pocket_3ds_input_source_vtable(), &s->input)) {
    return -1;
  }
  s->runtime = runtime;
  return 0;
}

static void release(void *context) {
  ((host_state *)context)->runtime = NULL;
}

static const char *guest_error(void *guest) {
  return pocket_guest_quickjs_error(guest);
}

/* Hardware PICA200 3D scene pass callback invoked by pocket-3ds-pica right before 2D UI draw.
 * Returns `false` so PocketJS alpha-blends its HUD on top of the 3D frame. */
static bool on_pica_scene(void *ctx, uint32_t role,
                          C3D_RenderTarget *target, C3D_RenderTarget *right) {
  host_state *s = (host_state *)ctx;
  if (role == POCKET_DISPLAY_ROLE_PRIMARY) {
    if (!s->pica3d || !pica3d_execute_pass(s->pica3d, target, right)) {
      C3D_RenderTargetClear(target, C3D_CLEAR_ALL, 0x08101CFFu, 0);
      if (right && gfxIs3D()) {
        C3D_RenderTargetClear(right, C3D_CLEAR_ALL, 0x08101CFFu, 0);
      }
    }
  } else {
    C3D_RenderTargetClear(target, C3D_CLEAR_ALL, 0x0B101AFFu, 0);
  }
  return false;
}

static void teardown_app(host_state *s) {
  s->app_running = false;
  if (s->program) {
    pocket_qjs_program_destroy(s->program);
    s->program = NULL;
  }
  if (s->guest) {
    pocket_guest_quickjs_destroy(s->guest);
    s->guest = NULL;
  }
  if (s->js_context) {
    JS_FreeContext(s->js_context);
    s->js_context = NULL;
  }
  if (s->js_runtime) {
    JS_FreeRuntime(s->js_runtime);
    s->js_runtime = NULL;
  }
  if (s->renderer) {
    pocket_pica_renderer_reset(s->renderer);
  }
  if (s->pica3d) {
    pica3d_reset(s->pica3d);
  }
  if (s->file_open) {
    pocket_3ds_file_source_close(&s->file);
    s->file_open = false;
  }
  s->bundle_bytes = 0;
}

static const char *poll_control_cb(void *ctx) {
  host_state *s = (host_state *)ctx;
  if (!s || !s->control_dirty) return NULL;
  s->control_dirty = false;
  return s->control_json;
}

static JSValue js_get_device_info(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
  (void)this_val; (void)argc; (void)argv;
  host_state *s = (host_state *)JS_GetContextOpaque(ctx);
  if (!s) return JS_NULL;
  char buf[320];
  snprintf(buf, sizeof buf,
           "{\"model\":\"%s\",\"ip\":\"%s\",\"port\":%d,\"linearFree\":%lu,\"vramFree\":%lu,\"reloads\":%lu,\"slider3d\":%.2f}",
           s->is_new_3ds ? "New 3DS" : "Old 3DS",
           s->devshell.ip_str,
           THREERT_3DS_DEVSHELL_PORT,
           (unsigned long)linearSpaceFree(),
           (unsigned long)vramSpaceFree(),
           (unsigned long)s->reloads,
           (double)osGet3DSliderState());
  return JS_NewString(ctx, buf);
}

static JSValue js_poll_control(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
  (void)this_val; (void)argc; (void)argv;
  const char *ctrl = poll_control_cb(JS_GetContextOpaque(ctx));
  return ctrl ? JS_NewString(ctx, ctrl) : JS_NULL;
}

static void install_host_bridges(host_state *s) {
  JS_SetContextOpaque(s->js_context, s);
  JSValue global = JS_GetGlobalObject(s->js_context);
  JSValue obj = JS_NewObject(s->js_context);
  JS_SetPropertyStr(s->js_context, obj, "getDeviceInfo",
                    JS_NewCFunction(s->js_context, js_get_device_info, "getDeviceInfo", 0));
  JS_SetPropertyStr(s->js_context, obj, "pollControl",
                    JS_NewCFunction(s->js_context, js_poll_control, "pollControl", 0));
  JS_SetPropertyStr(s->js_context, global, "__threert3ds", obj);
  JS_FreeValue(s->js_context, global);

  if (s->pica3d) {
    pica3d_js_install(s->js_context, s->pica3d, poll_control_cb, s);
  }
}

static int boot_bundle_path(host_state *s, const char *path, char *err_buf, size_t err_cap) {
  teardown_app(s);
  s->last_error[0] = '\0';

  if (pocket_3ds_file_source_open(&s->file, path) != 0) {
    snprintf(err_buf, err_cap, "Cannot open %s", path);
    snprintf(s->last_error, sizeof s->last_error, "%s", err_buf);
    log_line("boot failed: %s", err_buf);
    return -1;
  }
  s->file_open = true;
  struct stat st;
  if (stat(path, &st) == 0 && st.st_size > 0) {
    s->bundle_bytes = (size_t)st.st_size;
  }

  s->js_runtime = JS_NewRuntime();
  if (!s->js_runtime) {
    snprintf(err_buf, err_cap, "JS_NewRuntime failed");
    goto fail;
  }
  JS_SetMaxStackSize(s->js_runtime, 384u * 1024u);
  JS_SetMemoryLimit(s->js_runtime, s->heap_limit);
  s->js_context = JS_NewContext(s->js_runtime);
  if (!s->js_context) {
    snprintf(err_buf, err_cap, "JS_NewContext failed");
    goto fail;
  }
  s->guest = pocket_guest_quickjs_attach(s->js_context, POCKET_QJS_CANONICAL);
  if (!s->guest) {
    snprintf(err_buf, err_cap, "pocket_guest_quickjs_attach failed");
    goto fail;
  }
  pocket_guest_quickjs_set_log_hook(s->guest, on_js_log, NULL);
  install_host_bridges(s);

  pocket_3ds_input_source_set(&s->input, 0, 0x8080, NULL, 0, 0x8080);
  const pocket_qjs_program_host host = {
    .struct_size = sizeof host,
    .profile = pocket_profile.facts,
    .profile_hash = pocket_profile.profile_hash,
    .guest = pocket_guest_quickjs_vtable(),
    .guest_context = s->guest,
    .guest_error = guest_error,
    .compose = compose,
    .release = release,
    .context = s,
  };
  s->program = pocket_qjs_program_create_host(&host);
  if (!s->program) {
    snprintf(err_buf, err_cap, "pocket_qjs_program_create_host failed");
    goto fail;
  }

  const pocket_profile_display *view = pocket_profile.facts->display;
  if (!pocket_qjs_program_boot_source(s->program, pocket_3ds_file_source_vtable(), &s->file,
                                      (int)view->logical[0], (int)view->logical[1],
                                      view->raster_density, s->heap_limit,
                                      400u * 240u * 4u + 320u * 240u * 4u)) {
    const char *pe = pocket_qjs_program_error(s->program);
    const char *ge = pocket_guest_quickjs_error(s->guest);
    snprintf(err_buf, err_cap, "%s", (ge && ge[0]) ? ge : (pe && pe[0]) ? pe : "boot failed");
    goto fail;
  }

  s->app_running = true;
  s->reloads++;
  log_line("boot OK: %s (%lu bytes, reload #%lu, linearFree=%lu, vramFree=%lu)",
           path, (unsigned long)s->bundle_bytes, (unsigned long)s->reloads,
           (unsigned long)linearSpaceFree(), (unsigned long)vramSpaceFree());
  return 0;

fail:
  snprintf(s->last_error, sizeof s->last_error, "%s", err_buf);
  log_line("boot error: %s", err_buf);
  teardown_app(s);
  return -1;
}

static int cb_reload(void *ctx, const char *tmp_path, size_t len, char *err_out, size_t err_cap) {
  host_state *s = (host_state *)ctx;
  (void)len;
  teardown_app(s);
  remove(THREERT_3DS_DEFAULT_BUNDLE);
  if (rename(tmp_path, THREERT_3DS_DEFAULT_BUNDLE) != 0) {
    remove(tmp_path);
    snprintf(err_out, err_cap, "rename to %s failed", THREERT_3DS_DEFAULT_BUNDLE);
    snprintf(s->last_error, sizeof s->last_error, "%s", err_out);
    return -1;
  }
  return boot_bundle_path(s, THREERT_3DS_DEFAULT_BUNDLE, err_out, err_cap);
}

static int cb_shot(void *ctx, bool bottom, uint8_t **out_linear_buf,
                   uint32_t *out_w, uint32_t *out_h, size_t *out_bytes) {
  host_state *s = (host_state *)ctx;
  C3D_RenderTarget *target = bottom ? s->bottom : s->top;
  if (!target) return -1;
  uint32_t w = bottom ? 320u : 400u;
  uint32_t h = 240u;
  size_t bytes = (size_t)w * h * 3u;
  uint8_t *lin = (uint8_t *)linearAlloc(bytes);
  if (!lin) return -1;
  uint32_t flags = GX_TRANSFER_FLIP_VERT(0) | GX_TRANSFER_OUT_TILED(0) |
                   GX_TRANSFER_RAW_COPY(0) |
                   GX_TRANSFER_IN_FORMAT(GX_TRANSFER_FMT_RGBA8) |
                   GX_TRANSFER_OUT_FORMAT(GX_TRANSFER_FMT_RGB8) |
                   GX_TRANSFER_SCALING(GX_TRANSFER_SCALE_NO);
  C3D_SyncDisplayTransfer((u32 *)target->frameBuf.colorBuf,
                          GX_BUFFER_DIM(h, w),
                          (u32 *)lin,
                          GX_BUFFER_DIM(h, w),
                          flags);
  GSPGPU_InvalidateDataCache(lin, bytes);
  *out_linear_buf = lin;
  *out_w = w;
  *out_h = h;
  *out_bytes = bytes;
  return 0;
}

static void cb_control(void *ctx, const char *json) {
  host_state *s = (host_state *)ctx;
  snprintf(s->control_json, sizeof s->control_json, "%s", json ? json : "");
  s->control_dirty = true;
}

static void cb_exit(void *ctx) {
  (void)ctx;
  g_running = false;
}

int main(int argc, char **argv) {
  host_state s;
  memset(&s, 0, sizeof s);

  gfxInitDefault();
  gfxSet3D(true); /* Enable native stereoscopic 3D when user slides 3D depth slider up */
  APT_CheckNew3DS(&s.is_new_3ds);
  if (s.is_new_3ds) {
    osSetSpeedupEnable(true);
    s.heap_limit = 48u * 1024u * 1024u;
  } else {
    s.heap_limit = 22u * 1024u * 1024u;
  }

  mkdir("sdmc:/threert", 0777);
  FILE *clear_fp = fopen(THREERT_3DS_LOG_PATH, "wb");
  if (clear_fp) fclose(clear_fp);

  if (threert_3ds_devshell_init(&s.devshell, THREERT_3DS_DEVSHELL_PORT) == 0) {
    log_line("ThreeRT 3DS boot: model=%s ip=%s:%d linearFree=%lu vramFree=%lu",
             s.is_new_3ds ? "new3ds" : "old3ds", s.devshell.ip_str,
             THREERT_3DS_DEVSHELL_PORT,
             (unsigned long)linearSpaceFree(), (unsigned long)vramSpaceFree());
  } else {
    log_line("ThreeRT 3DS boot: model=%s devshell init failed",
             s.is_new_3ds ? "new3ds" : "old3ds");
  }

  bool romfs_ok = false;
  struct stat st_init;
  if (stat(THREERT_3DS_DEFAULT_BUNDLE, &st_init) != 0 || st_init.st_size == 0) {
    romfs_ok = R_SUCCEEDED(romfsInit());
  }
  if (!C3D_Init(C3D_DEFAULT_CMDBUF_SIZE)) {
    log_line("C3D_Init failed");
    goto shutdown;
  }
  s.top = C3D_RenderTargetCreate(240, 400, GPU_RB_RGBA8, GPU_RB_DEPTH24_STENCIL8);
  s.top_right = C3D_RenderTargetCreate(240, 400, GPU_RB_RGBA8, GPU_RB_DEPTH24_STENCIL8);
  s.bottom = C3D_RenderTargetCreate(240, 320, GPU_RB_RGBA8, GPU_RB_DEPTH24_STENCIL8);
  if (!s.top || !s.bottom) {
    log_line("C3D_RenderTargetCreate failed");
    goto shutdown;
  }

  const Pica3dShaders sh = {
    .pbr_shbin = pbr3d_shbin,
    .pbr_shbin_size = pbr3d_shbin_size,
    .unlit_shbin = unlit3d_shbin,
    .unlit_shbin_size = unlit3d_shbin_size,
  };
  s.pica3d = pica3d_create(&sh);
  if (s.pica3d) {
    log_line("PICA200 3D PBR engine ready (stereo=%s, vramFree=%lu)",
             s.top_right ? "yes" : "no", (unsigned long)vramSpaceFree());
  } else {
    log_line("Warning: pica3d_create failed; running 2D UI only");
  }

  const pocket_pica_config gpu = {
    .shader = vshader_shbin,
    .shader_size = vshader_shbin_size,
    .texture_budget = s.is_new_3ds ? (16u * 1024u * 1024u) : (8u * 1024u * 1024u),
    .context = &s,
    .scene = on_pica_scene,
  };
  s.renderer = pocket_pica_renderer_create(&gpu);
  if (!s.renderer) {
    log_line("pocket_pica_renderer_create failed");
    goto shutdown;
  }
  s.primary = pocket_pica_display_create(s.renderer, POCKET_DISPLAY_ROLE_PRIMARY,
                                         s.top, s.top_right, 400, 240);
  s.auxiliary = pocket_pica_display_create(s.renderer, POCKET_DISPLAY_ROLE_AUXILIARY,
                                           s.bottom, NULL, 320, 240);
  if (!s.primary || !s.auxiliary) {
    log_line("pocket_pica_display_create failed");
    goto shutdown;
  }

  pocket_3ds_hid_init();

  char boot_err[256] = {0};
  const char *initial_path = NULL;
  struct stat st;
  if (argc > 1 && argv[1] && argv[1][0]) {
    initial_path = argv[1];
  } else if (stat(THREERT_3DS_DEFAULT_BUNDLE, &st) == 0 && st.st_size > 0) {
    initial_path = THREERT_3DS_DEFAULT_BUNDLE;
  } else if (romfs_ok) {
    initial_path = "romfs:/app.pkb";
  }
  if (initial_path) {
    boot_bundle_path(&s, initial_path, boot_err, sizeof boot_err);
  } else {
    snprintf(s.last_error, sizeof s.last_error, "Waiting for RELOAD over TCP %s:%d",
             s.devshell.ip_str, THREERT_3DS_DEVSHELL_PORT);
  }

  const threert_3ds_devshell_callbacks cbs = {
    .ctx = &s,
    .on_reload = cb_reload,
    .on_shot = cb_shot,
    .on_control = cb_control,
    .on_exit = cb_exit,
  };

  s.fps_window_start = osGetTime();
  while (aptMainLoop() && g_running) {
    hidScanInput();
    const uint32_t exit_keys = KEY_L | KEY_R | KEY_START;
    if ((hidKeysHeld() & exit_keys) == exit_keys) break;

    if (s.app_running && s.runtime) {
      uint32_t touch = 0;
      uint32_t buttons = pocket_3ds_hid_buttons();
      uint16_t analog = pocket_3ds_hid_analog();
      size_t count = pocket_3ds_hid_touch(&touch);
      uint32_t inj_btn = 0;
      uint16_t inj_ana = 0x8080;
      if (threert_3ds_devshell_take_input(&s.devshell, &inj_btn, &inj_ana)) {
        buttons |= inj_btn;
        analog = inj_ana;
      }
      pocket_3ds_input_source_set(&s.input, buttons, analog, &touch, count,
                                  pocket_3ds_hid_right_analog());
      if (pocket_runtime_tick(s.runtime) != 0) {
        const char *ge = s.guest ? pocket_guest_quickjs_error(s.guest) : NULL;
        snprintf(s.last_error, sizeof s.last_error, "%s",
                 (ge && ge[0]) ? ge : "Runtime frame failed");
        log_line("frame error: %s", s.last_error);
        teardown_app(&s);
      }
    } else {
      if (C3D_FrameBegin(C3D_FRAME_SYNCDRAW)) {
        C3D_RenderTargetClear(s.top, C3D_CLEAR_ALL, 0x1A0B10FFu, 0);
        C3D_RenderTargetClear(s.bottom, C3D_CLEAR_ALL, 0x0B101AFFu, 0);
        C3D_FrameEnd(0);
      }
    }

    s.frame++;
    s.fps_window_frames++;
    uint64_t now = osGetTime();
    uint64_t elapsed = now - s.fps_window_start;
    if (elapsed >= 500) {
      s.fps_x10 = (uint32_t)((s.fps_window_frames * 10000ULL) / elapsed);
      s.fps_window_frames = 0;
      s.fps_window_start = now;
    }

    Pica3dStats pst;
    memset(&pst, 0, sizeof pst);
    if (s.pica3d) pica3d_get_stats(s.pica3d, &pst);

    const threert_3ds_devshell_state ds = {
      .profile_id = pocket_profile.facts ? (const char *)pocket_profile.facts->id : "3ds-runtime",
      .ip_str = s.devshell.ip_str,
      .is_new_3ds = s.is_new_3ds,
      .app_running = s.app_running,
      .frame = s.frame,
      .reloads = s.reloads,
      .fps_x10 = s.fps_x10,
      .vertices = pst.triangles > 0 ? pst.triangles * 3u : pocket_pica_renderer_vertices(s.renderer),
      .commands = pst.draw_calls > 0 ? pst.draw_calls : pocket_pica_renderer_commands(s.renderer),
      .linear_free = linearSpaceFree(),
      .vram_free = vramSpaceFree(),
      .bundle_bytes = s.bundle_bytes,
      .last_error = s.last_error,
    };
    threert_3ds_devshell_poll(&s.devshell, &ds, &cbs);

    gspWaitForVBlank();
  }

  pocket_3ds_hid_shutdown();
shutdown:
  teardown_app(&s);
  if (s.pica3d) pica3d_destroy(s.pica3d);
  if (s.renderer) pocket_pica_renderer_destroy(s.renderer);
  if (s.bottom) C3D_RenderTargetDelete(s.bottom);
  if (s.top_right) C3D_RenderTargetDelete(s.top_right);
  if (s.top) C3D_RenderTargetDelete(s.top);
  C3D_Fini();
  if (romfs_ok) romfsExit();
  threert_3ds_devshell_shutdown(&s.devshell);
  gfxExit();
  return 0;
}
