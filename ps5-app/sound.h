/* Any audio file as 16-bit stereo with a known length, from which one can read at any place. */
#pragma once
#include <stddef.h>
#include <stdint.h>
#ifdef __cplusplus
extern "C" {
#endif
typedef struct sound sound;
typedef struct { int rate; long long frames; } sound_format;

int sound_name(const char *path);   /* 1: the ending is one of an audio file */
/* know: from an earlier sound_format_of, spares finding out the length again; or NULL. why: the reason when it returns NULL */
sound *sound_open(const char *path, const sound_format *know, char *why, size_t size);
sound_format sound_format_of(const sound *s);
void sound_seek(sound *s, long long frame);
void sound_read(sound *s, int16_t *to, int frames);   /* silence when the file ends too early */
void sound_close(sound *s);

/* instruments for MIDI: a .sf2 file of the user's, before the first sound_open. Otherwise the built-in ones */
void sound_instruments(const char *path);
#ifdef __cplusplus
}
#endif
