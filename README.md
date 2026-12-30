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
