// Synchronous, single-threaded controller. Rust owns the grids and the output.
// A state pointer is borrowed only through the duration of one FFI call.
#define TSN2_MULTI 1
#define TSN2_GETM_PROTO 1
#define TSN2_CTR 1
#include "tsn2.h"
#include "tsn2_console_host.h"
#include <errno.h>
#include <math.h>
#ifdef __vita__
ssize_t readlink(const char *path, char *buf, size_t bufsiz) {
  (void)path; (void)buf; (void)bufsiz;
  errno = ENOSYS;
  return -1;
}
// Keep the end of the tsn2_ic section inside Vita's writable segment.
__attribute__((used, section("tsn2_zz_tail,\"aw\",%nobits//"))) uint64_t __vita_rw_tail_pad[2];
#endif

extern bool tsn2_turn_on;
extern size_t tsn2_turn_slack, tsn2_nursery_max;
extern uint64_t tsn2_turn_n, tsn2_turn_late;
extern int aot_start(int argc, char **argv, void *stack);
extern float ed_ground(const void *grid, float x, float y);
extern int ed_inside(const void *grid, float x, float y, float r);
// Floats per packet, as in game.ts and walk.rs: the walk's state, then its light.
#define STATE 146
#define LIGHT 19
#define PACKET (STATE + LIGHT)
static const void *grid;
static float *out;
static TsnV tick = TSN2_UNDEF;
static char error[192];
static char *argv[] = {"eboot.bin", NULL};
static const char *failure(void) {
  TsnV e=tsn2_catch();
  char *message=tsn2_node_cstr(e);
  snprintf(error,sizeof(error),"%s",message ? message : "AOT error");
  free(message);
  return error;
}
TsnV __tsn2_ed_register(TsnV fn) {
  tsn2_gc_root(&tick);
  tick = fn;
  return tsn2_num(0);
}
TsnV __tsn2_ed_ground(TsnV x,TsnV y) {
  return tsn2_num(ed_ground(grid,tsn2_tonum(x),tsn2_tonum(y)));
}
TsnV __tsn2_ed_inside(TsnV x,TsnV y,TsnV r) {
  return tsn2_num(ed_inside(grid,tsn2_tonum(x),tsn2_tonum(y),tsn2_tonum(r)));
}
static int copy(float *to,TsnV value,size_t count) {
  if (!tsn2_is_bytes(value)) return 0;
  TsnTA2 *ta=tsn2_ta(value);
  if(tsn2_ta_bytes(ta)!=count*sizeof(float)) return 0;
  memcpy(to,tsn2_ta_ptr(ta),count*sizeof(float));
  return 1;
}
TsnV __tsn2_ed_emit(TsnV state,TsnV light) {
  if (out && copy(out,state,STATE) && copy(out+STATE,light,LIGHT)) out=NULL;
  return tsn2_num(0);
}
// The Vita runtime reserves 8 MiB for the nursery. The desktop policy grows
// its collection trigger up to 16 MiB or more, spilling short-lived objects into
// old space. Keep the reservation intact and bound each batch between turns.
void ed_nursery(uint32_t kib) {
  if (kib < 128 || kib > 16384) return;
  tsn2_gc.young_budget = tsn2_nursery_max = (size_t)kib << 10;
}
void ed_gc_counters(uint32_t out_gc[7]) {
  out_gc[0]=(uint32_t)tsn2_gc.n_minor;
  out_gc[1]=(uint32_t)tsn2_gc.n_major;
  out_gc[2]=(uint32_t)tsn2_turn_n;
  out_gc[3]=(uint32_t)tsn2_turn_late;
  out_gc[4]=(uint32_t)tsn2_gc.used;
  out_gc[5]=(uint32_t)(tsn2_gc.alloc_bytes >> 10);
  out_gc[6]=(uint32_t)(tsn2_gc.young_budget >> 10);
}
const char *ed_boot(const void *nav,void *stack) {
  grid=nav;
  int rc=aot_start(1,argv,stack);
  tsn2_turn_on=true;
  tsn2_turn_slack=128u<<10;
  grid=NULL;
  if(tsn2_pend) return failure();
  return rc==0 && tick!=TSN2_UNDEF ? NULL : "Could not start controller";
}
const char *ed_drive(const void *nav,float *state,const float *axes,uint32_t pad,float dt,uint32_t jump) {
  TsnV args[7]={tsn2_num(dt),tsn2_num(pad),tsn2_num(axes[0]),tsn2_num(axes[1]),
                tsn2_num(axes[2]),tsn2_num(axes[3]),tsn2_num(jump)};
  grid=nav;
  out=state;
  tsn2_call(tick,TSN2_UNDEF,7,args);
  int incomplete=out!=NULL;
  out=NULL;
  grid=NULL;
  if(tsn2_pend) return failure();
  // Rust closes this turn after submitting the scene. All the floats
  // are owned by Rust by then and the only live callback is rooted.
  if (incomplete) return "Missing controller state";
  for(int i=0;i<PACKET;i++) if(!isfinite(state[i])) {
    snprintf(error,sizeof(error),"Non-finite controller field %d",i);
    return error;
  }
  return NULL;
}
