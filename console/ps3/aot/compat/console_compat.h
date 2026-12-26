// Forced into every unit of the compiled app: what newlib on this console
// leaves out and the tsn runtime expects.
#ifndef CONSOLE_COMPAT_H
#define CONSOLE_COMPAT_H
#include <time.h>
#ifndef CLOCK_MONOTONIC
#define CLOCK_MONOTONIC ((clockid_t)4)
#endif
#ifndef O_CLOEXEC
#define O_CLOEXEC 0
#endif
int aot_clock_gettime(clockid_t id, struct timespec *out);
#define clock_gettime aot_clock_gettime
#endif
