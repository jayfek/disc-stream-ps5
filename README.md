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

## Three ways to use disc-stream

**Option A — PC server + PS5 browser (no jailbreak needed)**
Your PC reads the CD and runs a Node.js server. You open the web player in the PS5 browser.

**Option B — PS5 app (jailbroken PS5)**
The player runs directly on the console, for saved tracks and music on USB drives.

**Option C - Different PS5 Browser**
I personally made this whilst using [Parallax Browser](https://github.com/rikleigh/parallax-browser) and this project works best on it. You can also use different homebrew browser to get the best results.

---

## Option A: PC server + PS5 browser

### Requirements

- Computer with Windows, macOS or Linux and a CD/DVD drive
- [Node.js](https://nodejs.org) 18 or newer (no npm packages)
- Linux only: Python 3 (usually already there) to read CDs, and `curl` to save tracks to the PS5
- Optional: [ffmpeg](https://ffmpeg.org) for MP3 quality modes
- PC and console on the same network

### Quick start

1. Download `server.js`, `index.html`, `default-track-icon.png`, `cd.ps1`, `cd.js` and `cd.py` into one folder.
2. Insert an audio CD.
3. In that folder run:
**node server.js**
... and thats it! It will show you the IP to open, and done. Happy listening!

## Option B: PS5 app (jailbroken PS5)
### How to download and install

1. Go to the **[Releases](../../releases/latest)** page.
2. Download **`DSTR00001.zip`**.
5. Run **ShadowMountPlus** on the console. It scans `/data/homebrew/`, registers the app, and the **disc-stream** icon appears on the home screen.
6. Launch it from the home screen.

### Important notes

- **Port 8080:** the app listens on port 8080. Before launching, turn off any payloads that use this port (e.g. Payload Manager's web UI).
- **USB path:** if you use a USB drive instead of `/data/homebrew/`, place the folder in `homebrew/` on the USB drive.
- **Do not rename the folder:** the folder name must stay `DSTR00001` (it is the app's title ID).
- **Do not unzip inside another folder:** the path must be `/data/homebrew/DSTR00001/eboot.bin`, not `/data/homebrew/DSTR00001/DSTR00001/eboot.bin`.

### Troubleshooting

- **Icon appears but nothing happens on launch:** check that `param.json` is inside `sce_sys/` (not in the root of `DSTR00001/`) and that `deeplinkUri` is `http://127.0.0.1:8080/`.
- **Payload Manager opens instead of the player:** another payload is using port 8080 — turn it off and relaunch.
- **Icon does not appear:** make sure ShadowMountPlus is running and the folder path is correct.

---

## Jailbroken PS5 extras (hopefully works) 

- **Save tracks:** start an FTP server on the console, such as [ftpsrv](https://github.com/ps5-payload-dev/ftpsrv), then use the **More** tab.
- **Play without the PC:** [`ps5-app`](ps5-app/README.md) runs the player on the console itself, for saved tracks and music on USB drives.

## Troubleshooting (PC server)

- **Linux, "No access to /dev/sr0":** run `sudo usermod -aG cdrom $USER` (on Arch the group is `optical`), then log out and in.
- **macOS, "No readable CD":** wait until the CD shows up in Finder, then press *Reload CD*.
- **TLS / "wrong version number" error:** the address was opened with `https://`.
- **FTP "connection refused":** the FTP server is not running or uses another port.
- **No sound with effects on:** reload the page and leave the equalizer off.

## Security

The server has **no password**. Use it only on a home network you trust and never expose it to the internet. Anyone on the network can use it, including the radio proxy, which fetches the links it is given.

## Credits

[Cover Art Archive](https://coverartarchive.org), [lrc.red](https://lrc.red) and the iTunes Search API. Special thanks to **8BiTw0LF** and **Claude** for making the PS5 APP working 🙏


This repository contains no music, lyrics or cover art. Use it with discs you own.
