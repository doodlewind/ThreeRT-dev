// voices.h: sound. sounds.pak has recordings; the app says every frame which of them play, how loud, how fast and
// through what, and a thread mixes them. Loud, fast and bright move to what was asked for within a frame.
#ifndef THREERT_VOICES_H
#define THREERT_VOICES_H
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#define VOICES_MAGIC 0x534f554eu     // SOUN
// Channels for the app beside those of scene.h: one sound_frame, and right after it the sound_voices.
// A recording the app made itself comes in two: with count 0 what it is, a sound_recording, and with count 1 its int16s.
enum { SOUND_FRAME = 32, SOUND_VOICES = 33, SOUND_RECORDING = 34 };
enum { VOICES_MOST = 48, VOICES_MADE = 64, VOICES_BUSES = 4, VOICES_BLOCK = 256 };
// The file: this, `count` records, then their samples. PCM is int16; ADPCM (IMA) comes in blocks of VOICES_BLOCK
// frames, of each channel its first sample, its step and then a nibble for each frame, the lower first.
typedef struct sounds_header { uint32_t magic, count; } sounds_header;
typedef struct sounds_entry { char name[24]; uint32_t rate, channels, frames, offset, bytes, adpcm; } sounds_entry;

enum { FILTER_NONE, FILTER_LOW, FILTER_HIGH, FILTER_BAND, FILTER_SHELF };     // as Web Audio has them
typedef struct sound_filter { float type, frequency, q, gain; } sound_filter; // gain in dB, for the shelf
// A voice is known by its id: one that is new begins at `from` seconds, one that is missing ends.
typedef struct sound_voice { float id, sound, bus, loops, left, right, rate, from; sound_filter filter; } sound_voice;
typedef struct sound_bus { float gain, echo, delay, pad; sound_filter filter[3]; } sound_bus;   // echo: how much of it comes back once more
typedef struct sound_recording { float id, rate, channels, frames; } sound_recording;     // ids go on where the file's end
typedef struct sound_frame { float gain, pad[3]; sound_bus bus[VOICES_BUSES]; } sound_frame;

bool voices_open(const char *path);
void voices_frame(const sound_frame *f);
void voices_play(const sound_voice *list, int count);
void voices_record(const void *data, size_t bytes, int count);
void voices_close(void);
#endif
