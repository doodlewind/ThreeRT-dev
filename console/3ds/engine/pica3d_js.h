#ifndef THREERT_3DS_PICA3D_JS_H
#define THREERT_3DS_PICA3D_JS_H

#include "pica3d.h"
#include <quickjs.h>
#include <stdbool.h>

typedef const char *(*pica3d_poll_control_fn)(void *ctx);

bool pica3d_js_install(JSContext *ctx, Pica3dEngine *engine,
                       pica3d_poll_control_fn poll_control, void *control_ctx);

#endif
