// The page the iOS shell drives (android/native/src/ios.rs). Main thread only.
// Calls return NULL, or an error message to release with threert_free.
#pragma once
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

typedef void (*threert_sink)(const char *message, void *context);

void threert_set_sink(threert_sink sink, void *context);
char *threert_start(void *metal_layer, int width, int height, float scale, const char *boot_json, const char *runtime_js);
char *threert_eval(const char *code, const char *url);
char *threert_event(const char *json, const uint8_t *data, size_t length);
char *threert_frame(bool *presented);
// Milliseconds until the page wants threert_frame again; INFINITY when nothing is planned.
double threert_rest(void);
// Called from any thread when work done elsewhere is ready for the page. Set once, before the first page.
void threert_set_waker(void (*waker)(void *context), void *context);
char *threert_resize(int width, int height, float scale);
char *threert_visible(bool visible);
// Behind other windows (or not any more): animation frames wait, timers and sound go on.
char *threert_covered(bool covered);
void threert_stop(void);
void threert_free(char *message);
