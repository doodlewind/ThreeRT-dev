#ifndef THREERT_3DS_DEVSHELL_H
#define THREERT_3DS_DEVSHELL_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#define THREERT_3DS_DEVSHELL_PORT 9333
#define THREERT_3DS_DEFAULT_BUNDLE "sdmc:/threert/app.pkb"
#define THREERT_3DS_LOG_PATH       "sdmc:/threert/threert.log"

typedef struct {
  const char *profile_id;
  const char *ip_str;
  bool is_new_3ds;
  bool app_running;
  uint32_t frame;
  uint32_t reloads;
  uint32_t fps_x10;
  uint32_t vertices;
  uint32_t commands;
  uint32_t linear_free;
  uint32_t vram_free;
  size_t bundle_bytes;
  const char *last_error;
} threert_3ds_devshell_state;

typedef struct {
  void *ctx;
  /* Called when a new .pkb has been streamed to `path` on SD card. Returns 0 on success. */
  int (*on_reload)(void *ctx, const char *path, size_t len, char *err_out, size_t err_cap);
  /* Called when SHOT <screen> is requested. Writes raw rotated BGR8 pixels into linear buf;
   * caller frees `*out_linear_buf` with linearFree(). Returns 0 on success. */
  int (*on_shot)(void *ctx, bool bottom, uint8_t **out_linear_buf,
                 uint32_t *out_w, uint32_t *out_h, size_t *out_bytes);
  /* Called when CONTROL <json> arrives. */
  void (*on_control)(void *ctx, const char *json);
  /* Called when EXIT arrives. */
  void (*on_exit)(void *ctx);
} threert_3ds_devshell_callbacks;

typedef struct {
  uint32_t *soc_buf;
  bool soc_ready;
  int listen_fd;
  bool active;
  char ip_str[32];
  uint32_t inject_buttons;
  uint16_t inject_analog;
  uint32_t inject_remaining;
} threert_3ds_devshell;

int threert_3ds_devshell_init(threert_3ds_devshell *shell, uint16_t port);
void threert_3ds_devshell_poll(threert_3ds_devshell *shell,
                               const threert_3ds_devshell_state *state,
                               const threert_3ds_devshell_callbacks *callbacks);
bool threert_3ds_devshell_take_input(threert_3ds_devshell *shell,
                                     uint32_t *buttons_out,
                                     uint16_t *analog_out);
void threert_3ds_devshell_shutdown(threert_3ds_devshell *shell);

#endif
