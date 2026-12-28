// Runs a compiled app without a console around it: frame after frame, until it says that it is through. Its log is the
// output (replay.ts).
#include "aot.h"
#include <stdio.h>
#include <string.h>

static int done;
void aot_log(const char *line) {
  puts(line);
  if (!strncmp(line, "replayed ", 9)) done = 1;
}
int main(void) {
  const aot_config config = { .root = "", .stack = __builtin_frame_address(0) };
  const char *error = aot_boot(&config);
  const double args[8] = { 1.0 / 30 };
  for (int i = 0; !error && !done && i < 1 << 20; i++) {
    error = aot_frame(args, 6);
    aot_idle();
  }
  if (!error && done) return 0;
  fprintf(stderr, "%s\n", error ? error : "the app does not end");
  return 1;
}
