// work.c: the PPU's side of work.h.
#include "work.h"
#include <sys/spu.h>

_Static_assert(sizeof(work_control) == 128 && sizeof(work_tally) == 128, "as the SPUs read them");

extern const u8 work_spu_bin[];
work_control work __attribute__((aligned(128)));
work_tally work_tallies[WORK_SPUS] __attribute__((aligned(128)));
static u8 jobs[WORK_QUEUES][WORK_JOBS][64] __attribute__((aligned(128)));
static bool running;
float work_wait_ms, work_busy_ms[WORK_QUEUES];
u32 work_rays;

bool work_open(void) {
  static sysSpuImage image;
  sys_spu_group_t group;
  for (int q = 0; q < WORK_QUEUES; q++) work.jobs[q] = WORK_ADDRESS(jobs[q]);
  work.tally = WORK_ADDRESS(work_tallies);
  host_sync();
  sysSpuInitialize(6, 0);
  sysSpuThreadGroupAttribute attributes;
  sysSpuThreadGroupAttributeInitialize(attributes);
  sysSpuThreadGroupAttributeName(attributes, "work");
  bool ok = sysSpuImageImport(&image, work_spu_bin, 0) == 0 && sysSpuThreadGroupCreate(&group, WORK_SPUS, 100, &attributes) == 0;
  for (u32 i = 0; ok && i < WORK_SPUS; i++) {
    sys_spu_thread_t thread;
    sysSpuThreadAttribute attribute;
    sysSpuThreadArgument argument;
    sysSpuThreadAttributeInitialize(attribute);
    sysSpuThreadAttributeName(attribute, "work");
    sysSpuThreadArgumentInitialize(argument);
    argument.arg0 = WORK_ADDRESS(&work);
    argument.arg1 = i;
    ok = sysSpuThreadInitialize(&thread, group, i, &image, &attribute, &argument) == 0;
  }
  running = ok && sysSpuThreadGroupStart(group) == 0;
  host_log("work: %s", running ? "the SPUs are at it" : "no SPUs");
  return running;
}
bool work_running(void) { return running; }

void *work_next(int queue) {
  if (!running || work_left(queue) >= WORK_JOBS - 8) return NULL;
  return jobs[queue][work.total[queue] % WORK_JOBS];
}
u32 work_left(int queue) { return work.total[queue] - ((volatile work_control *)&work)->next[queue]; }
void work_push(int queue) {
  __asm__ volatile("lwsync" : : : "memory");
  ((volatile work_control *)&work)->total[queue] = work.total[queue] + 1;
}

static u32 done(int queue) {
  u32 n = 0;
  for (int i = 0; i < WORK_SPUS; i++) n += ((volatile work_tally *)&work_tallies[i])->done[queue];
  return n;
}
void work_finish(void) {
  static u32 rays_before, busy_before[WORK_QUEUES];
  if (!running) return;
  u64 t = host_ticks();
  for (int q = 0; q < WORK_LATER; q++)
    while (done(q) != work.total[q]) {
      host_relax();
      if (host_seconds(host_ticks() - t) > 0.5) {
        // Their blocks in the list are empty, so those triangles are not drawn.
        host_log("work: %u of %u jobs done in queue %d, giving up", done(q), work.total[q], q);
        running = false;
        return;
      }
    }
  work_wait_ms = host_ms(host_ticks() - t);
  u32 rays = 0, busy[WORK_QUEUES] = { 0 };
  for (int i = 0; i < WORK_SPUS; i++) {
    rays += work_tallies[i].rays;
    for (int q = 0; q < WORK_QUEUES; q++) busy[q] += work_tallies[i].busy[q];
  }
  work_rays = rays - rays_before;
  rays_before = rays;
  for (int q = 0; q < WORK_QUEUES; q++) {
    work_busy_ms[q] = host_ms(busy[q] - busy_before[q]);
    busy_before[q] = busy[q];
  }
}
