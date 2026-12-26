// work.spu.c: what runs on each SPU. Takes jobs off the queues of work.h until
// the console is switched off.
#include <spu_intrinsics.h>
#include <spu_mfcio.h>
#include "work.h"

#define ALIGNED __attribute__((aligned(128)))
#define LIKELY(x) __builtin_expect(!!(x), 1)
#define UNLIKELY(x) __builtin_expect(!!(x), 0)
typedef vector signed short vs16;
typedef vector unsigned short vu16;
typedef vector signed int vs32;
typedef vector unsigned int vu32;
typedef vector float vf;
typedef vector unsigned char vu8;

static work_control control ALIGNED;
static work_tally tally ALIGNED;
static uint32_t control_at;

enum { TAG = 1 };
static void bring(volatile void *to, uint32_t from, uint32_t bytes) {
  for (uint32_t at = 0; at < bytes; at += 16384) {
    uint32_t n = bytes - at < 16384 ? bytes - at : 16384;
    mfc_get((volatile char *)to + at, from + at, (n + 15) & ~15u, TAG, 0, 0);
  }
}
static void send(volatile void *from, uint32_t to, uint32_t bytes) {
  for (uint32_t at = 0; at < bytes; at += 16384) {
    uint32_t n = bytes - at < 16384 ? bytes - at : 16384;
    mfc_put((volatile char *)from + at, to + at, (n + 15) & ~15u, TAG, 0, 0);
  }
}
static void settle(void) {
  mfc_write_tag_mask(1 << TAG);
  mfc_read_tag_status_all();
}
static inline float dot(const float *a, const float *b) { return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]; }

// The two kinds of work share most of the memory here: the lines of the scene
// that rays have been through, or a level of a part.
#include "trim.h"
#include "trace.h"
enum { LINES = 512, LINE_BYTES = 256 };
typedef struct trim_space {
  vs16 places[TRIM_REACH / 2 + 8];       // then x, y, code of two vertices
  vu8 indices[TRIM_INDICES / 8 + 16], out[TRIM_INDICES / 8 + 16];
  vs16 clusters[TRIM_CLUSTERS + 1];      // as pack.h has them
} trim_space;
static union {
  vu8 lines[LINES * LINE_BYTES / 16];
  trim_space trim;
} space ALIGNED;
static int space_has_lines;
#include "trim.spu.h"
#include "trace.spu.h"

// Sleeps until there is a job. The line comes back when the PPU writes to it.
static uint32_t take(int *queue) {
  for (;;) {
    mfc_getllar(&control, control_at, 0, 0);
    mfc_read_atomic_status();
    int q = 0;
    while (q < WORK_QUEUES && control.next[q] == control.total[q]) q++;
    if (q < WORK_QUEUES) {
      uint32_t mine = control.next[q];
      control.next[q] = mine + 1;
      mfc_putllc(&control, control_at, 0, 0);
      *queue = q;
      if (!(mfc_read_atomic_status() & MFC_PUTLLC_STATUS)) return mine;
      continue;
    }
    // The reservation just made is lost as soon as the line changes.
    spu_writech(SPU_WrEventMask, MFC_LLR_LOST_EVENT);
    mfc_getllar(&control, control_at, 0, 0);
    mfc_read_atomic_status();
    for (q = 0; q < WORK_QUEUES && control.next[q] == control.total[q];) q++;
    if (q == WORK_QUEUES) {
      spu_readch(SPU_RdEventStat);
      spu_writech(SPU_WrEventAck, MFC_LLR_LOST_EVENT);
    }
  }
}

int main(uint64_t control_address, uint64_t number, uint64_t c, uint64_t d) {
  (void)c; (void)d;
  control_at = (uint32_t)control_address;
  spu_writech(SPU_WrDec, ~0u);
  for (;;) {
    int queue;
    uint32_t n = take(&queue), from = control.jobs[queue] + (n & (WORK_JOBS - 1)) * 64, began = spu_readch(SPU_RdDec);
    if (queue == WORK_TRIM) trim_run(from); else trace_run(from);
    tally.done[queue]++;
    tally.busy[queue] += began - spu_readch(SPU_RdDec);
    // Counted once everything it stands for has arrived.
    mfc_putf(&tally, control.tally + (uint32_t)number * sizeof tally, sizeof tally, TAG, 0, 0);
  }
}
