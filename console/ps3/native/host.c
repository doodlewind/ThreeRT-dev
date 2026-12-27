// host.c: log, clock and pads.
#include "host.h"
#include <ppu-lv2.h>
#include <io/pad.h>
#include <math.h>
#include <stdarg.h>
#include <stdio.h>
#include <string.h>
#include <sys/mutex.h>
#include <sys/systime.h>
#include <time.h>

u64 host_tick_rate = 79800000;
static FILE *log_file;
static sys_mutex_t log_lock;

void host_log_open(void) {
  host_tick_rate = sysGetTimebaseFrequency();
  sys_mutex_attr_t attr;
  sysMutexAttrInitialize(attr);
  sysMutexCreate(&log_lock, &attr);
  log_file = fopen(HOST_LOG, "wb");
}
void host_log(const char *format, ...) {
  static u64 start;
  if (!start) start = host_ticks();
  if (!log_file) return;
  va_list args;
  va_start(args, format);
  sysMutexLock(log_lock, 0);
  fprintf(log_file, "%8.3f ", host_seconds(host_ticks() - start));
  vfprintf(log_file, format, args);
  fputc('\n', log_file);
  fflush(log_file);
  sysMutexUnlock(log_lock);
  va_end(args);
}
void aot_log(const char *line) { host_log("app: %s", line); }

int aot_clock_gettime(clockid_t id, struct timespec *out) {
  if (id == CLOCK_REALTIME) {
    u64 sec, nsec;
    sysGetCurrentTime(&sec, &nsec);
    out->tv_sec = (time_t)sec;
    out->tv_nsec = (long)nsec;
    return 0;
  }
  u64 t = host_ticks(), sec = t / host_tick_rate;
  out->tv_sec = (time_t)sec;
  out->tv_nsec = (long)((t - sec * host_tick_rate) * 1000000000ull / host_tick_rate);
  return 0;
}

void host_pad_open(void) { ioPadInit(7); }
void host_pad_close(void) { ioPadEnd(); }

// A radial dead zone, then a curve that starts slowly from its edge.
static void stick(u16 h, u16 v, float *x, float *y) {
  float a = ((float)(h & 255) - 127.5f) / 127.5f, b = ((float)(v & 255) - 127.5f) / 127.5f;
  float r = sqrtf(a * a + b * b);
  if (r < 0.2f) { *x = *y = 0; return; }
  float t = (fminf(r, 1.0f) - 0.2f) / 0.8f;
  *x = a / r * t;
  *y = b / r * t;
}
void host_pad_read(host_pad *out) {
  static host_pad last;
  static int port = -1;
  padInfo info;
  memset(&info, 0, sizeof info);
  ioPadGetInfo(&info);
  if (port >= 0 && !info.status[port]) { port = -1; memset(&last, 0, sizeof last); }
  for (int i = 0; i < 7; i++) {
    if (!info.status[i]) continue;
    padData d;
    memset(&d, 0, sizeof d);
    if (ioPadGetData(i, &d) != 0 || d.len <= 0) continue;
    host_pad p = { .connected = true };
    #define BIT(name, mask) if (d.name) p.buttons |= mask
    BIT(BTN_SELECT, PAD_SELECT); BIT(BTN_L3, PAD_L3); BIT(BTN_R3, PAD_R3); BIT(BTN_START, PAD_START);
    BIT(BTN_UP, PAD_UP); BIT(BTN_RIGHT, PAD_RIGHT); BIT(BTN_DOWN, PAD_DOWN); BIT(BTN_LEFT, PAD_LEFT);
    BIT(BTN_L2, PAD_L2); BIT(BTN_R2, PAD_R2); BIT(BTN_L1, PAD_L1); BIT(BTN_R1, PAD_R1);
    BIT(BTN_TRIANGLE, PAD_TRIANGLE); BIT(BTN_CIRCLE, PAD_CIRCLE);
    BIT(BTN_CROSS, PAD_CROSS); BIT(BTN_SQUARE, PAD_SQUARE);
    #undef BIT
    stick(d.ANA_L_H, d.ANA_L_V, &p.lx, &p.ly);
    stick(d.ANA_R_H, d.ANA_R_V, &p.rx, &p.ry);
    bool used = p.buttons || p.lx || p.ly || p.rx || p.ry;
    // The last pad that did something drives, wherever it reconnects.
    if (port < 0 || i == port || used) { port = i; last = p; }
    if (used) break;
  }
  *out = last;
}

static host_tune tunes[HOST_TUNES];
static int tune_count;
// "name value" lines in tune.txt beside the app apply from the first frame.
void host_tune_add(const char *name, float *value) {
  if (tune_count == HOST_TUNES) return;
  tunes[tune_count++] = (host_tune){ name, value };
  FILE *f = fopen(HOST_DIR "/tune.txt", "r");
  if (!f) return;
  char line[96], key[64];
  float v;
  while (fgets(line, sizeof line, f))
    if (sscanf(line, "%63s %f", key, &v) == 2 && !strcmp(key, name)) { *value = v; host_log("tune: %s %g", name, (double)v); }
  fclose(f);
}
host_tune *host_tune_at(int i) { return i < tune_count ? &tunes[i] : NULL; }
u32 host_memory_left(void) {
  struct { u32 all, left; } memory = { 0, 0 };
  lv2syscall1(352, (u64)(uintptr_t)&memory);
  return memory.left;
}
