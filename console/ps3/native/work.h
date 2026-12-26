// work.h: jobs for the SPUs. One program on five of them takes jobs of 64
// bytes off three queues: rays the frame waits for, then triangle lists, then
// what may take its time. Included by both sides.
#ifndef THREERT_WORK_H
#define THREERT_WORK_H
#include <stdint.h>

enum { WORK_SPUS = 5, WORK_JOBS = 4096 };        // jobs a frame's worth and more
enum { WORK_RAYS, WORK_TRIM, WORK_LATER, WORK_QUEUES };
typedef struct work_control {
  uint32_t next[WORK_QUEUES], total[WORK_QUEUES], jobs[WORK_QUEUES], views, tally, pad[21];
} work_control;                                  // 128 bytes, a line the SPUs reserve
typedef struct work_tally {
  uint32_t done[WORK_QUEUES], rays, kept[4];
  uint32_t busy[WORK_QUEUES], pad[21];           // in ticks of the timebase
} work_tally;

#ifndef __SPU__
#include "host.h"
#define WORK_ADDRESS(p) ((u32)(uintptr_t)(p))
extern work_control work;
extern work_tally work_tallies[WORK_SPUS];
bool work_open(void);                            // starts the SPUs
bool work_running(void);
void *work_next(int queue);                      // room for a job, or NULL
void work_push(int queue);                       // hands over what work_next returned
u32 work_left(int queue);                        // jobs nobody has taken yet
void work_finish(void);                          // waits for all but the last queue
extern float work_wait_ms, work_busy_ms[WORK_QUEUES];
extern u32 work_rays;                            // of the last finished frame
#endif
#endif
