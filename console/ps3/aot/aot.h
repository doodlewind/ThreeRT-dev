// aot.h: a TypeScript app compiled ahead of time by tsn, as the native host
// sees it. The app registers one frame function; the host calls it, hands it
// numbers and receives typed arrays. Nothing here knows what the app is.
#ifndef THREERT_AOT_H
#define THREERT_AOT_H
#include <stddef.h>
#include <stdint.h>

// One channel the app writes with `host.submit(channel, data, count)`.
typedef void (*aot_sink)(void *user, int channel, const void *data, size_t bytes, int count);

// What the app asks for with `host.receive(channel, into)`. Returns bytes written.
typedef size_t (*aot_source)(void *user, int channel, void *into, size_t bytes);

typedef struct aot_config {
  const char *root;       // what the paths of `host.load(name)` begin with, such as "files/"
  aot_sink submit;
  aot_source receive;
  void *user;
  uint32_t nursery_kib;   // allocation between two minor collections
  void *stack;            // an address above every later call; NULL: the caller's frame
} aot_config;

// Runs the module bodies. NULL on success, else the error text.
const char *aot_boot(const aot_config *config);
// Calls the registered frame function with plain numbers.
const char *aot_frame(const double *args, int count);
// Collects at a frame boundary when a collection is near. Call it where the
// frame has slack.
void aot_idle(void);

typedef struct aot_stats {
  uint32_t minor, major, live_kib, allocated_kib, max_minor_us, max_major_us;
} aot_stats;
void aot_get_stats(aot_stats *out);

// Provided by the host.
void aot_log(const char *line);
#endif
