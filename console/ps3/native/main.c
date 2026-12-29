// main.c: the frame loop of the native PS3 host. A compiled TypeScript app
// runs the game; scene.c draws what it submits. Nothing here is about a game.
#include "../aot/aot.h"
#include "gpu.h"
#include "scene.h"
#include "voices.h"
#include <lv2/process.h>
#include <math.h>
#include <stdio.h>
#include <string.h>
#include <sys/process.h>
#include <sysutil/sysutil.h>
#include <unistd.h>

SYS_PROCESS_PARAM(1001, 0x100000);

static volatile bool quit;
static void system_event(u64 status, u64 param, void *user) {
  (void)param; (void)user;
  if (status == SYSUTIL_EXIT_GAME) quit = true;
}

typedef struct average { float value, peak; } average;
static void track(average *a, float v) {
  a->value += (v - a->value) * 0.05f;
  a->peak = v > a->peak ? v : a->peak * 0.995f;
}

// Submissions go through scene.c. A record on the last channel is a request
// to the host itself.
static void submit(void *user, int channel, const void *data, size_t bytes, int count) {
  (void)user;
  if (channel == 255) quit = true;
  else if (channel == SOUND_FRAME && bytes >= sizeof(sound_frame)) voices_frame(data);
  else if (channel == SOUND_RECORDING) voices_record(data, bytes, count);
  else if (channel == SOUND_VOICES) voices_play(data, count < 0 || (size_t)count * sizeof(sound_voice) > bytes ? 0 : count);
  else scene_submit(channel, data, bytes, count);
}

static size_t receive(void *user, int channel, void *into, size_t bytes) {
  (void)user;
  return scene_glance(channel, into, bytes);
}

int main(void) {
  host_log_open();
  host_log("%s", HOST_APPID);
  sysUtilRegisterCallback(SYSUTIL_EVENT_SLOT0, system_event, NULL);
  host_pad_open();
  // Anyone on the network may talk to the shell, so a title has to ask for it
  // with a file. device.py puts it there.
  bool shell = access(HOST_DIR "/shell", F_OK) == 0 && shell_open(8623);
  if (!gpu_open() || !scene_open(HOST_DIR)) {
    host_log("could not start the renderer");
    return 1;
  }
  voices_open(HOST_DIR "/sounds.pak");             // a title may be silent
  u64 t0 = host_ticks();
  const char *error = aot_boot(&(aot_config){ .root = HOST_DIR "/", .submit = submit, .receive = receive, .nursery_kib = 512 });
  host_log("app started in %.0f ms, %u MiB of main memory left%s%s", (double)host_ms(host_ticks() - t0), host_memory_left() >> 20, error ? ": " : "", error ? error : "");

  average game = { 0, 0 }, draw = { 0, 0 }, frame = { 0, 0 }, rsx = { 0, 0 }, idle = { 0, 0 };
  static float fixed_step;
  host_tune_add("step", &fixed_step);
  u64 last = host_ticks();
  u32 frames = 0;
  while (!quit && !error) {
    host_stage = "system";
    sysUtilCheckCallback();
    host_pad pad;
    host_pad_read(&pad);
    shell_input(&pad);
    if (shell_exit_wanted() || gpu.stuck) break;
    if ((pad.buttons & (PAD_L1 | PAD_R1 | PAD_START)) == (PAD_L1 | PAD_R1 | PAD_START)) break;

    u64 now = host_ticks();
    double dt = host_seconds(now - last);
    last = now;
    track(&frame, (float)(dt * 1000));
    if (dt > 0.25) dt = 1.0 / 59.94;
    // Time goes on by what the screen shows, however the timer jittered.
    else if (gpu.refreshes - 1 < 8) dt = gpu.refreshes / 59.94;
    if (fixed_step > 0) dt = (double)fixed_step;

    const double args[6] = { dt, pad.buttons, pad.lx, pad.ly, pad.rx, pad.ry };
    host_stage = "app";
    u64 t = host_ticks();
    error = aot_frame(args, 6);
    if (error) { host_log("app: %s", error); break; }
    track(&game, host_ms(host_ticks() - t));

    host_stage = "begin";
    gpu_begin();
    t = host_ticks();
    host_stage = "draw";
    scene_draw();
    track(&draw, host_ms(host_ticks() - t));
    host_stage = "end";
    gpu_end();
    track(&rsx, gpu.gpu_ms);
    t = host_ticks();
    host_stage = "idle";
    aot_idle();
    track(&idle, host_ms(host_ticks() - t));

    host_stage = "reload";
    if (shell_reload_wanted()) {
      scene_reload();
      shell_reloaded();
      last = host_ticks();
    }
    host_stage = "shot";
    if (shell_shot_wanted()) {
      host_shot shot;
      gpu_read_display(&shot);
      shell_shot_ready(&shot);
      last = host_ticks();
    }
    if (++frames % 15 == 0) {
      aot_stats heap;
      aot_get_stats(&heap);
      const char *names[24];
      float ms[24];
      char passes[512] = "", *p = passes;
      int n = gpu_timings(names, ms, 24);
      for (int i = 0; i < n && p < passes + 460; i++) p += sprintf(p, "%s\"%s\":%.2f", i ? "," : "", names[i], (double)ms[i]);
      shell_status("{\"ok\":true,\"frame\":%u,\"tv\":[%u,%u],\"ms\":%.2f,\"peak\":%.2f,\"game\":%.2f,\"gamePeak\":%.2f,"
                   "\"draw\":%.2f,\"gc\":%.2f,\"gcPeak\":%.2f,\"rsx\":%.2f,\"rsxPeak\":%.2f,\"passes\":{%s},"
                   "\"scene\":%s,\"heap\":[%u,%u,%u,%u],\"vram\":%u}",
                   gpu.frame, gpu.tv_width, gpu.tv_height, (double)frame.value, (double)frame.peak,
                   (double)game.value, (double)game.peak, (double)draw.value, (double)idle.value, (double)idle.peak,
                   (double)rsx.value, (double)rsx.peak, passes, scene_status(),
                   heap.live_kib, heap.minor, heap.major, heap.max_minor_us, gpu.vram_free >> 20);
    }
  }
  host_log("closing after %u frames", gpu.frame);
  if (gpu.stuck) sysProcessExit(1);               // waiting for it would never end
  voices_close();
  gpu_close();
  if (shell) shell_close();
  host_pad_close();
  return 0;
}
