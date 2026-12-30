# disc-stream on the PS5 itself

A small payload that runs the player on a jailbroken PS5, without the PC. It plays the songs you saved with
**Download track** or **Download album**, and audio files of nearly every kind on USB drives.

It uses the normal `index.html` (built in, not a copy) and answers the same requests as `server.js` does for the local library.

## Use

1. Build `disc-stream.elf` (see [Build](#build)) or use a ready-made one. Send it to the ELF loader on the console (port 9021), with your payload sender or:

   ```
   nc -q0 <PS5 address> 9021 < disc-stream.elf
   ```

2. The browser opens with your songs. A **disc-stream** tile is added to the home screen, which opens the same page.

The payload has to be sent again after the console has been turned off. Without it the tile opens an empty page. Add it to
your autoloader if you have one.

**CDs still need the PC.** Type the PC's address once and press *Play a CD from the PC*. It is remembered.

## Folders

`/data/music` (the default `PS5_DIR`) and the USB drives `/mnt/usb0` to `/mnt/usb7`, with their subfolders.

## Formats

Every file type on VLC's list of audio files, played with mostly the same libraries as VLC:

| Kind | Files |
|---|---|
| Common | MP3, AAC, M4A, M4B, FLAC, ALAC, WAV, AIFF, OGG, Opus, WMA |
| Other lossless | APE, WavPack, TAK, TTA, Shorten, DSD (DSF, DFF), W64, CAF, AU |
| Surround (played in stereo) | AC-3, E-AC-3, DTS, TrueHD, MLP |
| Older and rare | MP1, MP2, Musepack, Speex, AMR, GSM, RealAudio, ATRAC (OMA), QCP, VQF, VOC, MKA |
| Tracker modules | MOD, XM, S3M, IT and about 20 more |
| MIDI | MID, KAR, RMI, and DOOM's MUS |
| Game music | NSF, SPC, VGM, VGZ, GBS, HES, KSS, AY, SAP, GYM |
| Commodore 64 | SID |

The browser gets MP3 and plain WAV as they are. Everything else is turned into WAV (16-bit stereo, at most 48 kHz) while it plays,
and seeking works.

- Files with copy protection (some M4P, AAX and WMA) do not play.
- Musepack SV4 to SV6 does not play. SV7 and SV8 do.
- Game music and SID files that do not tell their length play for 2:30 a tune. All tunes in a file are played after each other.
- MIDI has built-in instruments. To use others, put a SoundFont at `/data/music/instruments.sf2`.

## Good to know

- It only listens on the console itself (`127.0.0.1:8084`), so nothing on the network can reach your files.
- It only reads your music. The one thing it writes is the tile, in `/user/app/DSTR00001`.
- The equalizer and effects are hidden here, because `index.html` only connects them to the CD and radio player.

## Build

Linux or WSL with `clang`, `lld`, `gcc`, `make`, `cmake`, `nasm`, `pkg-config`, `git` and `curl`, and the [PS5 payload SDK](https://github.com/ps5-payload-dev/sdk):

```
PS5_PAYLOAD_SDK=/opt/ps5-payload-sdk ./build.sh
```

The first time, `codecs.sh` fetches and builds the decoders, which takes about 10 minutes. Build again after changing `index.html`. `./build.sh test` builds the same server for your PC: put songs in `test-music/`,
run `./disc-stream-test` and open `http://127.0.0.1:8084/`.

The home screen tile works the way [websrv](https://github.com/ps5-payload-dev/websrv) by John Törnblom does it.

## Licenses of the decoders

`disc-stream.elf` contains [FFmpeg](https://ffmpeg.org) (LGPL-2.1+), [libopenmpt](https://lib.openmpt.org) (BSD),
[libgme](https://github.com/libgme/game-music-emu) (LGPL-2.1+), [libsidplayfp](https://github.com/libsidplayfp/libsidplayfp) (GPL-2.0+),
[TinySoundFont](https://github.com/schellingb/TinySoundFont) (MIT) and the instruments TimGM6mb by Tim Brechbill (GPL-2.0).
The finished file as a whole is therefore under the GPL-2.0 (`LICENSE-elf.txt`). `codecs.sh` names the exact versions and gets their source.
This does not change the license of your own files.
