# disc-stream Local Music Player
**Play your audio CDs from a Windows, macOS or Linux computer in the PS5 browser (or any other device´s browser on your home network) And control it wirelessly!**

The PC reads the disc and runs a small NodeJS server. The console only opens a web page, so technically **no jailbreak is needed for listening**. But if you want the best experience in PS5, id consider doing it. Lyrics are being fetched from lrc.red 

![Player](screenshots/player.png)

## Features

- Plays audio CDs as uncompressed WAV (44.1 kHz / 16-bit), or MP3 at 192 / 96 kbps
- Track names and cover art (MusicBrainz, Cover Art Archive, iTunes as a fallback)
- Synced lyrics from lrc.red, animated or as a plain text box
- 10-band equalizer, effects (pitch, speed, reverb, echo and more) and a visualizer
- Internet radio from a direct stream, `.m3u` or `.pls` link (probably will be useless but i tought it would be a cool idea, turns out it only looked cool inside my head duh)
- Fullscreen mode, moving background, customizable look **NOTE: To make FULLSCREEN work in PS5, use different browser than the standard one** 
- Optional: save tracks to a jailbroken PS5 over FTP
![Library](screenshots/playerv2.PNG)
![SettingsPage](screenshots/discstreamlogo.PNG)
  

## Requirements

- Computer with Windows, macOS or Linux and a CD/DVD drive
- [Node.js](https://nodejs.org) 18 or newer (no npm packages)
- Linux only: Python 3 (usually already there) to read CDs, and `curl` to save tracks to the PS5
- Optional: [ffmpeg](https://ffmpeg.org) for MP3 quality modes
- PC and console on the same network

## Quick start

1. Download `server.js`, `index.html`, `default-track-icon.png`, `cd.ps1`, `cd.js` and `cd.py` into one folder.
2. Insert an audio CD.
3. In that folder run:

   ```
   node server.js
   ```

   Windows uses drive `D:`. For another drive, add its letter: `node server.js E:`. macOS and Linux find the drive themselves.
   With more than one drive, name it: `node server.js /dev/sr1` on Linux, `node server.js "Audio CD"` (its name in Finder) on macOS.

4. Windows: allow Node.js through the firewall for **private** networks. macOS: allow incoming connections, and access to your folders, when it asks. Linux: if you use a firewall, open port 8080.
5. Open the address printed in the window (for example `http://192.168.1.20:8080`) on your PS5. Use `http://`, not `https://`.

The first play of a track takes a while because it is read from the disc. The next one should be faster untill you swap the CD

## Settings

Set these before starting the server. Windows Command Prompt: `set VERIFY=1`. macOS and Linux, on the same line: `VERIFY=1 node server.js`.

| Variable | Meaning | Default |
|---|---|---|
| `FORMAT=mp3` | Cache and save tracks as MP3 (needs ffmpeg) | WAV |
| `VERIFY=1` | Read every block until two reads match (much slower). Not on macOS, where the system reads the disc | off |
| `PS5_IP` | Console address for saving tracks | the device that pressed the button |
| `FTP_PORT` | FTP port on the console | `2121` |
| `PS5_DIR` | Target folder on the console | `/data/music` |

To use your own cover art, put `cover.jpg` next to `server.js`.

## Jailbroken PS5 extras (hopefully works) 

- **Save tracks:** start an FTP server on the console, such as [ftpsrv](https://github.com/ps5-payload-dev/ftpsrv), then use the **More** tab.
- **Play without the PC:** [`ps5-app`](ps5-app/README.md) runs the player on the console itself, for saved tracks and music on USB drives.

## Troubleshooting

- **Linux, "No access to /dev/sr0":** run `sudo usermod -aG cdrom $USER` (on Arch the group is `optical`), then log out and in.
- **macOS, "No readable CD":** wait until the CD shows up in Finder, then press *Reload CD*.
- **TLS / "wrong version number" error:** the address was opened with `https://`.
- **FTP "connection refused":** the FTP server is not running or uses another port.
- **No sound with effects on:** reload the page and leave the equalizer off.

## Security

The server has **no password**. Use it only on a home network you trust and never expose it to the internet. Anyone on the network can use it, including the radio proxy, which fetches the links it is given.

## Credits

[MusicBrainz](https://musicbrainz.org), [Cover Art Archive](https://coverartarchive.org), [lrc.red](https://lrc.red) and the iTunes Search API.

This repository contains no music, lyrics or cover art. Use it with discs you own.
