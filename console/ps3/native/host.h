// host.h: what the native PS3 host offers its own parts. The app reaches the
// host through aot.h and the renderer channels in scene.h.
#ifndef THREERT_HOST_H
#define THREERT_HOST_H
#include <ppu-types.h>
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#ifndef HOST_APPID
#error "HOST_APPID names the installed title"
#endif
#define HOST_DIR "/dev_hdd0/game/" HOST_APPID "/USRDIR"
#define HOST_LOG "/dev_hdd0/tmp/" HOST_APPID ".log"

static inline void host_sync(void) { __asm__ volatile("sync" ::: "memory"); }
static inline void host_relax(void) { __asm__ volatile("or 27,27,27" ::: "memory"); }
static inline u64 host_ticks(void) {
  u64 t;
  __asm__ volatile("mftb %0" : "=r"(t));
  return t;
}
extern u64 host_tick_rate;
u32 host_memory_left(void);               // bytes of main memory that no one has taken yet
static inline double host_seconds(u64 ticks) { return (double)ticks / (double)host_tick_rate; }
static inline float host_ms(u64 ticks) { return (float)(ticks * 1000) / (float)host_tick_rate; }

void host_log_open(void);
void host_log(const char *format, ...) __attribute__((format(printf, 1, 2)));

// Pads. Button bits follow the order Pocket consoles use.
enum {
  PAD_SELECT = 1 << 0, PAD_L3 = 1 << 1, PAD_R3 = 1 << 2, PAD_START = 1 << 3,
  PAD_UP = 1 << 4, PAD_RIGHT = 1 << 5, PAD_DOWN = 1 << 6, PAD_LEFT = 1 << 7,
  PAD_L2 = 1 << 8, PAD_R2 = 1 << 9, PAD_L1 = 1 << 10, PAD_R1 = 1 << 11,
  PAD_TRIANGLE = 1 << 12, PAD_CIRCLE = 1 << 13, PAD_CROSS = 1 << 14, PAD_SQUARE = 1 << 15,
};
typedef struct host_pad { u32 buttons; float lx, ly, rx, ry; bool connected; } host_pad;
void host_pad_open(void);
void host_pad_read(host_pad *out);
void host_pad_close(void);

// Numbers a tool can read and set over the network while the app runs.
#define HOST_TUNES 64
typedef struct host_tune { const char *name; float *value; } host_tune;
void host_tune_add(const char *name, float *value);

// A TCP shell on its own thread: STATUS, LOG, SHOT, INPUT, SET, GET, RELOAD, WHERE, EXIT.
// It never touches the RSX; the frame loop serves screenshots between frames.
typedef struct host_shot { const void *pixels; u32 width, height, pitch; } host_shot;
bool shell_open(u16 port);
void shell_close(void);
void shell_status(const char *format, ...) __attribute__((format(printf, 1, 2)));
bool shell_input(host_pad *pad);         // true while injected input is active
bool shell_shot_wanted(void);
void shell_shot_ready(const host_shot *shot);
// Where the frame loop is, for the WHERE command: the answer when it hangs.
extern const char *volatile host_stage;
bool shell_exit_wanted(void);
bool shell_reload_wanted(void);          // new shader files are in place
void shell_reloaded(void);
#endif
