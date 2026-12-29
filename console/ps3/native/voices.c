// voices.c: see voices.h.
#include "voices.h"
#include "host.h"
#include <audio/audio.h>
#include <malloc.h>
#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/event_queue.h>
#include <sys/thread.h>
#include <sysmodule/sysmodule.h>
#include <unistd.h>

#define RATE 48000.0f
#define ECHO 16384                    // samples a bus remembers, a third of a second
typedef struct biquad { float b0, b1, b2, a1, a2; } biquad;
typedef struct memory { float x1, x2, y1, y2; } memory;
typedef struct voice {
  sound_voice now;                    // what was asked for
  float left, right, rate;            // what is heard
  double at;                          // in frames of the recording
  bool on, leaving, over;             // over: it has come to its end, and waits to be forgotten
  biquad filter;
  memory past[2];
  int32_t block;                      // the ADPCM block that is unpacked
  int16_t unpacked[2][VOICES_BLOCK + 1];
} voice;
typedef struct bus { biquad filter[3]; memory past[3][2]; float gain, echo, *line; u32 head; } bus;

static sounds_entry *entries;
static const u8 **data;               // where each one's samples are
static volatile u32 count;
static u32 most;
static sound_recording coming;
static voice voices[VOICES_MOST];
static bus buses[VOICES_BUSES];
// The app's thread writes one of these while the mixer reads the other.
static struct { sound_frame frame; sound_voice voice[VOICES_MOST]; int voices; } asked[2];
static volatile u32 front;
static sound_frame next_frame;
static float master;
static volatile bool running;
static sys_ppu_thread_t thread;
static u32 port;
static audioPortConfig config;
static sys_event_queue_t queue;
static sys_ipc_key_t key;

static biquad design(const sound_filter *f) {
  biquad q = { 1, 0, 0, 0, 0 };
  int type = (int)f->type;
  if (type == FILTER_NONE) return q;
  float w = 2 * (float)M_PI * fminf(fmaxf(f->frequency, 10), RATE * 0.48f) / RATE, c = cosf(w), s = sinf(w), a0;
  if (type == FILTER_SHELF) {
    float a = powf(10, f->gain / 40), k = s * 0.70710678f * 2 * sqrtf(a);
    a0 = (a + 1) - (a - 1) * c + k;
    q = (biquad){ a * ((a + 1) + (a - 1) * c + k), -2 * a * ((a - 1) + (a + 1) * c), a * ((a + 1) + (a - 1) * c - k),
                  2 * ((a - 1) - (a + 1) * c), (a + 1) - (a - 1) * c - k };
  } else {
    // Web Audio's Q is in decibels for the low and the high pass.
    float k = s / (2 * (type == FILTER_BAND ? fmaxf(f->q, 0.01f) : powf(10, f->q / 20)));
    a0 = 1 + k;
    if (type == FILTER_LOW) q = (biquad){ (1 - c) / 2, 1 - c, (1 - c) / 2, -2 * c, 1 - k };
    else if (type == FILTER_HIGH) q = (biquad){ (1 + c) / 2, -1 - c, (1 + c) / 2, -2 * c, 1 - k };
    else q = (biquad){ k, 0, -k, -2 * c, 1 - k };
  }
  q.b0 /= a0; q.b1 /= a0; q.b2 /= a0; q.a1 /= a0; q.a2 /= a0;
  return q;
}
static inline float pass(const biquad *q, memory *m, float x) {
  float y = q->b0 * x + q->b1 * m->x1 + q->b2 * m->x2 - q->a1 * m->y1 - q->a2 * m->y2;
  m->x2 = m->x1; m->x1 = x; m->y2 = m->y1; m->y1 = y;
  return y;
}

static const int16_t steps[89] = {
  7, 8, 9, 10, 11, 12, 13, 14, 16, 17, 19, 21, 23, 25, 28, 31, 34, 37, 41, 45, 50, 55, 60, 66, 73, 80, 88, 97, 107, 118, 130, 143, 157, 173, 190, 209, 230,
  253, 279, 307, 337, 371, 408, 449, 494, 544, 598, 658, 724, 796, 876, 963, 1060, 1166, 1282, 1411, 1552, 1707, 1878, 2066, 2272, 2499, 2749, 3024, 3327,
  3660, 4026, 4428, 4871, 5358, 5894, 6484, 7132, 7845, 8630, 9493, 10442, 11487, 12635, 13899, 15289, 16818, 18500, 20350, 22385, 24623, 27086, 29794, 32767 };
static const int8_t turns[8] = { -1, -1, -1, -1, 2, 4, 6, 8 };
static void unpack(voice *v, const sounds_entry *e, const u8 *from, int32_t block) {
  const u32 size = 4 + VOICES_BLOCK / 2;
  for (u32 c = 0; c < e->channels; c++) {
    const u8 *p = from + ((u32)block * e->channels + c) * size;
    int value = (int16_t)(p[0] << 8 | p[1]), index = p[2];
    for (int i = 0; i < VOICES_BLOCK; i++) {
      int n = i & 1 ? p[4 + (i >> 1)] >> 4 : p[4 + (i >> 1)] & 15, step = steps[index];
      int d = step >> 3;
      if (n & 4) d += step;
      if (n & 2) d += step >> 1;
      if (n & 1) d += step >> 2;
      value += n & 8 ? -d : d;
      value = value > 32767 ? 32767 : value < -32768 ? -32768 : value;
      index += turns[n & 7];
      index = index < 0 ? 0 : index > 88 ? 88 : index;
      v->unpacked[c][i] = (int16_t)value;
    }
  }
  v->block = block;
}
static inline float sample(voice *v, const sounds_entry *e, const u8 *from, u32 at, u32 c) {
  if (!e->adpcm) return (float)((const int16_t *)from)[at * e->channels + c];
  int32_t block = (int32_t)(at / VOICES_BLOCK);
  if (block != v->block) unpack(v, e, from, block);
  return v->unpacked[c][at % VOICES_BLOCK];
}

// Which voices there are changes between blocks only.
static void listen(void) {
  const u32 which = front;
  const sound_voice *list = asked[which].voice;
  const int n = asked[which].voices;
  for (int i = 0; i < VOICES_MOST; i++) if (voices[i].on) voices[i].leaving = true;
  for (int k = 0; k < n; k++) {
    voice *v = NULL, *free_one = NULL;
    for (int i = 0; i < VOICES_MOST; i++) {
      if (voices[i].on && voices[i].now.id == list[k].id) { v = &voices[i]; break; }
      if (!voices[i].on && !free_one) free_one = &voices[i];
    }
    if (!v) {
      if (!free_one || (u32)list[k].sound >= count || !entries[(int)list[k].sound].frames) continue;
      v = free_one;
      const sounds_entry *e = &entries[(int)list[k].sound];
      memset(v->past, 0, sizeof v->past);
      v->left = v->right = 0;
      v->rate = list[k].rate;
      v->at = fmod((double)list[k].from * e->rate, e->frames);
      v->block = -1;
      v->on = true;
      v->over = false;
    }
    v->leaving = false;
    v->now = list[k];
    v->filter = design(&list[k].filter);
  }
  for (int b = 0; b < VOICES_BUSES; b++)
    for (int k = 0; k < 3; k++) buses[b].filter[k] = design(&asked[which].frame.bus[b].filter[k]);
}
static void mix(float *out) {
  static float sum[VOICES_BUSES][2][AUDIO_BLOCK_SAMPLES];
  bool heard[VOICES_BUSES] = { false };
  const sound_frame *f = &asked[front].frame;
  const float ease = 0.0016f;                      // a few hundredths of a second
  memset(sum, 0, sizeof sum);
  for (int i = 0; i < VOICES_MOST; i++) {
    voice *v = &voices[i];
    if (!v->on) continue;
    const sounds_entry *e = &entries[(int)v->now.sound];
    const u8 *from = data[(int)v->now.sound];
    float left = v->leaving ? 0 : v->now.left / 32768, right = v->leaving ? 0 : v->now.right / 32768;
    if (v->leaving && (v->over || v->left + v->right < 1e-9f)) { v->on = false; continue; }
    if (v->over) continue;
    int b = (int)v->now.bus & (VOICES_BUSES - 1);
    float *l = sum[b][0], *r = sum[b][1];
    const bool filtered = v->now.filter.type > 0;
    const float base = (float)e->rate / RATE;
    heard[b] = true;
    for (int k = 0; k < AUDIO_BLOCK_SAMPLES; k++) {
      v->left += (left - v->left) * ease;
      v->right += (right - v->right) * ease;
      v->rate += (v->now.rate - v->rate) * ease;
      u32 at = (u32)v->at, then = at + 1 < e->frames ? at + 1 : v->now.loops > 0 ? 0 : at;
      float t = (float)(v->at - at), x = sample(v, e, from, at, 0), y = x;
      if (e->channels > 1) y = sample(v, e, from, at, 1);
      float x2 = then / VOICES_BLOCK == at / VOICES_BLOCK || !e->adpcm ? sample(v, e, from, then, 0) : x;
      float y2 = e->channels < 2 ? x2 : then / VOICES_BLOCK == at / VOICES_BLOCK || !e->adpcm ? sample(v, e, from, then, 1) : y;
      x += (x2 - x) * t;
      y += (y2 - y) * t;
      if (filtered) {
        x = pass(&v->filter, &v->past[0], x);
        y = e->channels > 1 ? pass(&v->filter, &v->past[1], y) : x;
      }
      l[k] += x * v->left;
      r[k] += y * v->right;
      v->at += (double)(v->rate * base);
      if (v->at >= e->frames) {
        if (v->now.loops > 0) v->at -= e->frames;
        else { v->over = true; break; }
      }
    }
  }
  memset(out, 0, AUDIO_BLOCK_SAMPLES * 2 * sizeof *out);
  for (int b = 0; b < VOICES_BUSES; b++) {
    bus *q = &buses[b];
    const sound_bus *s = &f->bus[b];
    if (!heard[b] && q->echo < 1e-4f) continue;
    u32 back = (u32)(fminf(fmaxf(s->delay, 0.001f), 0.33f) * RATE);
    for (int k = 0; k < AUDIO_BLOCK_SAMPLES; k++) {
      q->gain += (s->gain - q->gain) * ease;
      q->echo += (s->echo - q->echo) * ease;
      float x = sum[b][0][k], y = sum[b][1][k];
      for (int n = 0; n < 3; n++) if (s->filter[n].type > 0) { x = pass(&q->filter[n], &q->past[n][0], x); y = pass(&q->filter[n], &q->past[n][1], y); }
      x *= q->gain;
      y *= q->gain;
      float old = q->line[(q->head - back) & (ECHO - 1)];
      q->line[q->head++ & (ECHO - 1)] = (x + y) * 0.5f;
      out[2 * k] += x + old * q->echo;
      out[2 * k + 1] += y + old * q->echo;
    }
  }
  for (int k = 0; k < AUDIO_BLOCK_SAMPLES * 2; k++) {
    if (!(k & 1)) master += (f->gain - master) * ease;
    // Straight up to two thirds, and then it bends.
    float x = out[k] * master, a = fabsf(x);
    out[k] = a < 0.64f ? x : copysignf(0.64f + 0.22f * tanhf((a - 0.64f) / 0.22f), x);
  }
}
static void play(void *unused) {
  (void)unused;
  float *ring = (float *)(uintptr_t)config.audioDataStart;
  u32 seen = ~0u;
  while (running) {
    sys_event_t event;
    if (sysEventQueueReceive(queue, &event, 20000) != 0) continue;
    if (seen != front) { seen = front; }
    listen();
    u64 at = *(u64 *)(uintptr_t)config.readIndex;
    mix(ring + ((at + 1) % config.numBlocks) * AUDIO_BLOCK_SAMPLES * 2);
  }
  sysThreadExit(0);
}

bool voices_open(const char *path) {
  FILE *f = fopen(path, "rb");
  if (!f) return false;
  sounds_header h;
  bool ok = fread(&h, sizeof h, 1, f) == 1 && h.magic == VOICES_MAGIC;
  if (ok) {
    most = h.count + VOICES_MADE;
    entries = calloc(most, sizeof *entries);
    data = calloc(most, sizeof *data);
    ok = entries && data && fread(entries, sizeof *entries, h.count, f) == h.count;
  }
  if (ok) {
    long at = ftell(f);
    fseek(f, 0, SEEK_END);
    long bytes = ftell(f) - at;
    fseek(f, at, SEEK_SET);
    u8 *samples = memalign(128, (size_t)bytes);
    ok = samples && fread(samples, (size_t)bytes, 1, f) == 1;
    for (u32 i = 0; ok && i < h.count; i++) data[i] = samples + entries[i].offset;
    count = h.count;
  }
  fclose(f);
  for (int b = 0; ok && b < VOICES_BUSES; b++) ok = (buses[b].line = calloc(ECHO, sizeof(float))) != NULL;
  if (!ok) { host_log("voices: %s cannot be used", path); return false; }
  audioPortParam p = { .numChannels = AUDIO_PORT_2CH, .numBlocks = AUDIO_BLOCK_8, .attrib = 0, .level = 1 };
  sysModuleLoad(SYSMODULE_AUDIO);
  if (audioInit() != 0 || audioPortOpen(&p, &port) != 0 || audioGetPortConfig(port, &config) != 0
      || audioCreateNotifyEventQueue(&queue, &key) != 0 || audioSetNotifyEventQueue(key) != 0) { host_log("voices: no sound output"); return false; }
  sysEventQueueDrain(queue);
  running = true;
  if (audioPortStart(port) != 0 || sysThreadCreate(&thread, play, NULL, 400, 64 * 1024, THREAD_JOINABLE, "voices") != 0) { running = false; return false; }
  host_log("voices: %u recordings", count);
  return true;
}
void voices_frame(const sound_frame *f) { next_frame = *f; }
void voices_play(const sound_voice *list, int n) {
  if (!running) return;
  u32 back = front ^ 1;
  asked[back].frame = next_frame;
  asked[back].voices = n < VOICES_MOST ? n : VOICES_MOST;
  memcpy(asked[back].voice, list, (size_t)asked[back].voices * sizeof *list);
  host_sync();
  front = back;
}
// The mixer sees a recording when it is all there.
void voices_record(const void *from, size_t bytes, int step) {
  if (!running) return;
  if (!step) { if (bytes >= sizeof coming) memcpy(&coming, from, sizeof coming); return; }
  const u32 frames = (u32)coming.frames, channels = (u32)coming.channels, size = frames * channels * 2;
  if ((u32)coming.id != count || count == most || channels < 1 || channels > 2 || !frames || bytes < size) { host_log("voices: recording %d cannot be used", (int)coming.id); return; }
  u8 *own = malloc(size);
  if (!own) { host_log("voices: no room for recording %d", (int)coming.id); return; }
  memcpy(own, from, size);
  entries[count] = (sounds_entry){ .rate = (u32)coming.rate, .channels = channels, .frames = frames, .bytes = size };
  data[count] = own;
  host_sync();
  count++;
}
void voices_close(void) {
  if (!running) return;
  running = false;
  u64 result;
  sysThreadJoin(thread, &result);
  audioPortStop(port);
  audioRemoveNotifyEventQueue(key);
  audioPortClose(port);
  sysEventQueueDestroy(queue, 0);
  audioQuit();
}
