// shell.c: the developer shell. One client at a time, on its own thread, so a
// slow connection costs the frame loop nothing.
#include "host.h"
#include <lv2/process.h>
#include <arpa/inet.h>
#include <net/net.h>
#include <net/poll.h>
#include <net/socket.h>
#include <netinet/in.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/thread.h>
#include <unistd.h>

host_tune *host_tune_at(int i);

static sys_ppu_thread_t thread;
static int listener = -1;
static volatile bool running, exit_wanted, reload_wanted;
static volatile int shot_state;   // 0 idle, 1 wanted, 2 ready
static host_shot shot;
static char status[1024] = "{}";
static volatile int inject_frames;
const char *volatile host_stage = "start";
static host_pad inject;

static bool wait_for(int fd, int events, int ms) {
  struct pollfd p = { .fd = fd, .events = (short)events };
  return netPoll(&p, 1, ms) > 0 && (p.revents & events);
}
static bool send_all(int fd, const void *data, size_t n) {
  const u8 *p = data;
  while (n) {
    if (!wait_for(fd, POLLOUT, 4000)) return false;
    ssize_t k = netSend(fd, p, n > 65536 ? 65536 : n, 0);
    if (k <= 0) return false;
    p += k;
    n -= (size_t)k;
  }
  return true;
}
static bool reply(int fd, const char *format, ...) {
  char line[1200];
  va_list args;
  va_start(args, format);
  int n = vsnprintf(line, sizeof line, format, args);
  va_end(args);
  return send_all(fd, line, (size_t)(n < (int)sizeof line ? n : (int)sizeof line - 1));
}
static void send_log(int fd) {
  FILE *f = fopen(HOST_LOG, "rb");
  if (!f) { reply(fd, "OK 0\n"); return; }
  fseek(f, 0, SEEK_END);
  long n = ftell(f);
  fseek(f, 0, SEEK_SET);
  static u8 block[16384];
  reply(fd, "OK %ld\n", n);
  while (n > 0) {
    size_t k = fread(block, 1, n < (long)sizeof block ? (size_t)n : sizeof block, f);
    if (!k || !send_all(fd, block, k)) break;
    n -= (long)k;
  }
  fclose(f);
}
static void send_shot(int fd) {
  shot_state = 1;
  for (int i = 0; i < 4000 && shot_state != 2; i++) usleep(1000);
  if (shot_state != 2) { shot_state = 0; reply(fd, "{\"ok\":false,\"error\":\"no frame\"}\n"); return; }
  u32 head[5] = { 0x504a5341u /* PJSA */, shot.width, shot.height, shot.pitch, shot.pitch * shot.height };
  if (send_all(fd, head, sizeof head)) send_all(fd, shot.pixels, head[4]);
  shot_state = 0;
}
static void serve(int fd) {
  char line[256];
  size_t n = 0;
  while (n + 1 < sizeof line) {
    char c;
    if (!wait_for(fd, POLLIN, 2000) || netRecv(fd, &c, 1, 0) != 1) return;
    if (c == '\n') break;
    if (c != '\r') line[n++] = c;
  }
  line[n] = 0;
  char name[64];
  float value;
  if (!strcmp(line, "PING") || !strcmp(line, "STATUS")) reply(fd, "%s\n", status);
  else if (!strcmp(line, "LOG")) send_log(fd);
  else if (!strcmp(line, "SHOT")) send_shot(fd);
  else if (!strcmp(line, "WHERE")) reply(fd, "%s\n", host_stage);
  else if (!strcmp(line, "EXIT")) { reply(fd, "{\"ok\":true}\n"); exit_wanted = true; }
  else if (!strcmp(line, "RELOAD")) {
    reload_wanted = true;
    for (int i = 0; i < 4000 && reload_wanted; i++) usleep(1000);
    reply(fd, "{\"ok\":%s}\n", reload_wanted ? "false" : "true");
  } else if (!strncmp(line, "INPUT ", 6)) {
    unsigned buttons = 0, lx = 128, ly = 128, rx = 128, ry = 128, frames = 1;
    if (sscanf(line + 6, "%x %u %u %u %u %u", &buttons, &lx, &ly, &rx, &ry, &frames) < 1) {
      reply(fd, "{\"ok\":false}\n");
      return;
    }
    #define AXIS(v) ((v) == 128 ? 0.f : ((float)(v) - 128) / 127.f)
    inject = (host_pad){ buttons, AXIS(lx), AXIS(ly), AXIS(rx), AXIS(ry), true };
    host_sync();
    inject_frames = (int)(frames > 7200 ? 7200 : frames);
    reply(fd, "{\"ok\":true}\n");
  } else if (sscanf(line, "SET %63s %f", name, &value) == 2) {
    host_tune *t = NULL;
    for (int i = 0; (t = host_tune_at(i)); i++) if (!strcmp(t->name, name)) break;
    if (t) *t->value = value;
    reply(fd, "{\"ok\":%s}\n", t ? "true" : "false");
  } else if (!strcmp(line, "GET")) {
    host_tune *t;
    for (int i = 0; (t = host_tune_at(i)); i++) reply(fd, "%s %g\n", t->name, (double)*t->value);
  } else reply(fd, "{\"ok\":false,\"error\":\"unknown command\"}\n");
}
static void loop(void *arg) {
  (void)arg;
  u64 asked = 0;
  while (running) {
    // A frame loop that hangs must not keep the console.
    if (exit_wanted && !asked) asked = host_ticks();
    if (asked && host_seconds(host_ticks() - asked) > 6) sysProcessExit(1);
    if (!wait_for(listener, POLLIN, 200)) continue;
    struct sockaddr_in peer;
    socklen_t length = sizeof peer;
    int fd = netAccept(listener, (struct sockaddr *)&peer, &length);
    if (fd < 0) { usleep(20000); continue; }
    int one = 1;
    netSetSockOpt(fd, SOL_SOCKET, SO_NBIO, &one, sizeof one);
    serve(fd);
    netShutdown(fd, 1);
    netClose(fd);
  }
  sysThreadExit(0);
}
bool shell_open(u16 port) {
  if (netInitialize() < 0) return false;
  listener = netSocket(AF_INET, SOCK_STREAM, IPPROTO_TCP);
  if (listener < 0) return false;
  int one = 1;
  netSetSockOpt(listener, SOL_SOCKET, SO_REUSEADDR, &one, sizeof one);
  struct sockaddr_in at;
  memset(&at, 0, sizeof at);
  at.sin_len = sizeof at;
  at.sin_family = AF_INET;
  at.sin_port = htons(port);
  at.sin_addr.s_addr = htonl(INADDR_ANY);
  if (netBind(listener, (struct sockaddr *)&at, sizeof at) < 0 || netListen(listener, 4) < 0) {
    netClose(listener);
    listener = -1;
    return false;
  }
  running = true;
  // Below the frame loop's priority: smaller numbers run first.
  return sysThreadCreate(&thread, loop, NULL, 1400, 64 * 1024, THREAD_JOINABLE, "shell") == 0;
}
void shell_close(void) {
  if (listener < 0) return;
  running = false;
  u64 result;
  sysThreadJoin(thread, &result);
  netClose(listener);
  listener = -1;
  netDeinitialize();
}
void shell_status(const char *format, ...) {
  char next[sizeof status];
  va_list args;
  va_start(args, format);
  vsnprintf(next, sizeof next, format, args);
  va_end(args);
  memcpy(status, next, sizeof status);
}
bool shell_input(host_pad *pad) {
  if (inject_frames <= 0) return false;
  *pad = inject;
  inject_frames--;
  return true;
}
bool shell_shot_wanted(void) { return shot_state == 1; }
void shell_shot_ready(const host_shot *s) {
  shot = *s;
  host_sync();
  shot_state = 2;
}
bool shell_exit_wanted(void) { return exit_wanted; }
bool shell_reload_wanted(void) { return reload_wanted; }
void shell_reloaded(void) { reload_wanted = false; }
