# Rights and licenses

disc-stream is under the [MIT license](LICENSE), © 2026 jayfek and 8BiTw0LF. You may use, change and share it as long as the copyright notice and
the license text stay with it. The finished PS5 app holds work by others too, listed here. The full texts are in [`licenses/`](licenses).

## 1. The files

| Files | Owner | License |
|---|---|---|
| `server.js`, `cd.ps1`, `index.html`, `README.md`, `screenshots/`, `default-track-icon.png`, `.github/` | © 2026 [jayfek](https://github.com/jayfek/disc-stream-ps5), with changes © 2026 8BiTw0LF | [MIT](LICENSE) |
| `cd.js`, `cd.py`, the source in `ps5-app/` | © 2026 8BiTw0LF, with changes © 2026 jayfek | [MIT](LICENSE) |
| `instruments.sf2` (TimGM6mb), a [separate download](https://github.com/8BiTw0LF/disc-stream-ps5/raw/main/ps5-app/instruments.sf2) | © 2004 Tim Brechbill, 2010 David Bolton | [GPL-2.0](licenses/GPL-2.0.txt) |
| `disc-stream.elf`, the finished PS5 app | see part 2 | [GPL-3.0](licenses/GPL-3.0.txt) or later |

## 2. `disc-stream.elf`

The finished PS5 app is built from `ps5-app/` with the libraries below. Its program code as a whole is under the
[GNU General Public License, version 3](licenses/GPL-3.0.txt) or later, because the start code of the PS5 payload SDK is. The parts under the
MIT license keep that license on their own.

| Part | Version | Owner | License |
|---|---|---|---|
| [PS5 payload SDK](https://github.com/ps5-payload-dev/sdk) (start code) | 0.50 | John Törnblom | [GPL-3.0-or-later](licenses/GPL-3.0.txt) |
| [FFmpeg](https://github.com/FFmpeg/FFmpeg) | 7.1.6 | the FFmpeg developers | [LGPL-2.1-or-later](licenses/LGPL-2.1.txt) |
| [libsidplayfp](https://github.com/libsidplayfp/libsidplayfp) with reSID | 2.16.1 | Leandro Nini, Antti Lankila, Simon White, Dag Lem and others | [GPL-2.0-or-later](licenses/GPL-2.0.txt) |
| [Game_Music_Emu](https://github.com/libgme/game-music-emu) | 0.6.6 | Shay Green and others | [LGPL-2.1-or-later](licenses/LGPL-2.1.txt) |
| emu2413 (in Game_Music_Emu) | 1.5.9 | Mitsutaka Okazaki | [MIT](licenses/emu2413-MIT.txt) |
| [libopenmpt](https://github.com/OpenMPT/openmpt) | 0.8.9 | OpenMPT Project Developers and Contributors, Olivier Lapicque | [BSD-3-Clause](licenses/libopenmpt-BSD-3-Clause.txt) |
| miniz (in libopenmpt) | | RAD Game Tools, Valve Software, Rich Geldreich, Tenacious Software | [MIT](licenses/miniz-MIT.txt) |
| minimp3, stb_vorbis (in libopenmpt) | | lieff; Sean Barrett | public domain |
| [TinySoundFont](https://github.com/schellingb/TinySoundFont) | `a3621a1` | Bernhard Schelling, Steve Folta | [MIT](licenses/TinySoundFont-MIT.txt) |
| TinyMidiLoader (in TinySoundFont) | | Bernhard Schelling | [zlib](licenses/TinyMidiLoader-zlib.txt) |
| libc++, libc++abi, libunwind (from the SDK) | | the LLVM project | [Apache-2.0 with LLVM exception](licenses/LLVM-Apache-2.0-with-exception.txt) |

**Source code:** `ps5-app/` holds the app's own source. `ps5-app/codecs.sh` names the exact version of every library, fetches its source and builds it.
None of the libraries are changed.

## 3. Names and content

- This project is not made, supported or approved by Sony. PlayStation and PS5 are trademarks of Sony Interactive Entertainment Inc.
- All other names belong to their owners. They are only used to say what the software works with.
- The project contains no music, lyrics or album covers. Names, covers and lyrics are fetched from MusicBrainz, Cover Art Archive, iTunes and
  lrc.red while you use it, and belong to their owners.
- The software comes without any warranty.
