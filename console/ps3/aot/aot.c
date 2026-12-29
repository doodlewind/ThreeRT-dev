// aot.c: the C side of host.ts, and the frame boundary between the two.
#define TSN2_MULTI 1
#define TSN2_GETM_PROTO 1
#define TSN2_CTR 1
#include "tsn2.h"
#include "tsn2_console_host.h"
#include "aot.h"

#if defined(__linux__) || defined(__APPLE__)
#include <sys/mman.h>
#define PAGES 1
#endif
#ifdef __vita__
#include <errno.h>
#include <unistd.h>
ssize_t readlink(const char *path, char *buf, size_t size) {
  (void)path; (void)buf; (void)size;
  errno = ENOSYS;
  return -1;
}
void rust_vita_log(const char *line) { if (line) aot_log(line); }
// The runtime's last section has to end inside the segment that may be written.
__attribute__((used, section("tsn2_zz_tail,\"aw\",%nobits//"))) uint64_t aot_tail[2];
#endif

extern int aot_start(int argc, char **argv, void *stack);
extern bool tsn2_turn_on;
extern size_t tsn2_turn_slack, tsn2_nursery_max;

static aot_config config;
static TsnV frame_fn = TSN2_UNDEF;
static char error[256];

static const char *take_error(void) {
  char *text = tsn2_node_cstr(tsn2_catch());
  snprintf(error, sizeof error, "%s", text ? text : "unknown error");
  free(text);
  return error;
}

TsnV __tsn2_host_frame(TsnV fn) {
  static bool rooted;
  if (!rooted) { tsn2_gc_root(&frame_fn); rooted = true; }
  frame_fn = fn;
  return TSN2_UNDEF;
}
TsnV __tsn2_host_submit(TsnV channel, TsnV data, TsnV count) {
  if (config.submit && tsn2_is_bytes(data)) {
    TsnTA2 *t = tsn2_ta(data);
    config.submit(config.user, tsn2_node_int(channel), tsn2_ta_ptr(t), tsn2_ta_bytes(t), tsn2_node_int(count));
  }
  return TSN2_UNDEF;
}
TsnV __tsn2_host_receive(TsnV channel, TsnV into) {
  if (!config.receive || !tsn2_is_bytes(into)) return tsn2_num(0);
  TsnTA2 *t = tsn2_ta(into);
  return tsn2_num((double)config.receive(config.user, tsn2_node_int(channel), tsn2_ta_ptr(t), tsn2_ta_bytes(t)));
}
static FILE *open_asset(TsnV name) {
  char path[256], *n = tsn2_node_cstr(name);
  snprintf(path, sizeof path, "%s%s", config.root ? config.root : "", n);
  free(n);
  return fopen(path, "rb");
}
TsnV __tsn2_host_size(TsnV name) {
  FILE *f = open_asset(name);
  if (!f) return tsn2_num(-1);
  fseek(f, 0, SEEK_END);
  double n = (double)ftell(f);
  fclose(f);
  return tsn2_num(n);
}
TsnV __tsn2_host_load(TsnV name, TsnV into) {
  if (!tsn2_is_bytes(into)) return tsn2_num(-1);
  FILE *f = open_asset(name);
  if (!f) return tsn2_num(-1);
  TsnTA2 *t = tsn2_ta(into);
  size_t n = fread(tsn2_ta_ptr(t), 1, tsn2_ta_bytes(t), f);
  fclose(f);
  return tsn2_num((double)n);
}
TsnV __tsn2_host_file(TsnV name) {
  FILE *f = open_asset(name);
  if (!f) return tsn2_abuf_new(NULL, 0);
  fseek(f, 0, SEEK_END);
  size_t n = (size_t)ftell(f);
  TsnV v = TSN2_UNDEF;
#ifdef PAGES
  // For as long as the app runs: the collector leaves alone what is not its own.
  void *pages = n ? mmap(NULL, n, PROT_READ | PROT_WRITE, MAP_PRIVATE, fileno(f), 0) : MAP_FAILED;
  if (pages != MAP_FAILED) {
    v = tsn2_abuf_new(NULL, 0);
    tsn2_abuf(v)->p = pages;
    tsn2_abuf(v)->len = n;
  }
#endif
  if (v == TSN2_UNDEF) {
    v = tsn2_abuf_new(NULL, n);
    rewind(f);
    if (fread(tsn2_abuf(v)->p, 1, n, f) != n) v = tsn2_abuf_new(NULL, 0);
  }
  fclose(f);
  return v;
}
TsnV __tsn2_host_log(TsnV text) {
  char *t = tsn2_node_cstr(text);
  aot_log(t);
  free(t);
  return TSN2_UNDEF;
}

__attribute__((noinline)) const char *aot_boot(const aot_config *c) {
  static char *argv[] = { "app", NULL };
  config = *c;
  char kib[24];
  snprintf(kib, sizeof kib, "%uK", c->nursery_kib ? c->nursery_kib : 512u);
  setenv("TSN2_GC_NURSERY", kib, 1);
  setenv("TSN2_GC_OLD_MIN", "4M", 1);
  // Every later call comes from the same stack, below this frame's caller.
  int rc = aot_start(1, argv, c->stack ? c->stack : (char *)__builtin_frame_address(1));
  tsn2_flush();
  // The small runtime does not read the variables above, and its own budget grows beyond what it has set aside.
  if (sizeof(void *) == 4) tsn2_gc.young_budget = tsn2_nursery_max = (size_t)(c->nursery_kib ? c->nursery_kib : 512u) << 10;
  tsn2_turn_on = true;
  tsn2_turn_slack = 128u << 10;
  if (tsn2_pend) return take_error();
  if (rc) return "the app stopped while starting";
  return frame_fn == TSN2_UNDEF ? "the app registered no frame function" : NULL;
}
const char *aot_frame(const double *args, int count) {
  TsnV v[16];
  if (count > 16) count = 16;
  for (int i = 0; i < count; i++) v[i] = tsn2_num(args[i]);
  tsn2_call(frame_fn, TSN2_UNDEF, count, v);
  return tsn2_pend ? take_error() : NULL;
}
void aot_idle(void) { tsn2_gc_turn(); }
void aot_get_stats(aot_stats *s) {
  s->minor = (uint32_t)tsn2_gc.n_minor;
  s->major = (uint32_t)tsn2_gc.n_major;
  s->live_kib = (uint32_t)(tsn2_gc.used >> 10);
  s->allocated_kib = (uint32_t)(tsn2_gc.alloc_bytes >> 10);
  s->max_minor_us = (uint32_t)(tsn2_gc.max_minor / 1000);
  s->max_major_us = (uint32_t)(tsn2_gc.max_major / 1000);
}
