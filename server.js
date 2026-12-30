const http = require('http'), fs = require('fs'), path = require('path'), os = require('os');
const crypto = require('crypto');
const run = require('util').promisify(require('child_process').execFile);

const DRIVE = process.argv[2] || 'D:';
const PORT = 8080;
const MP3 = process.env.FORMAT === 'mp3'; // vyžaduje ffmpeg
const CACHE = path.join(os.tmpdir(), 'cdplayer');
const UA = { 'User-Agent': 'HomeCdPlayer/1.0 (personal use)' };
fs.mkdirSync(CACHE, { recursive: true });

const ps = (...a) => run('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File',
  path.join(__dirname, 'cd.ps1'), ...a.map(String)]);

let disc = null;

// Local music library: scan only the source explicitly selected in the UI.
let libraryFiles = [];
let libraryScannedAt = 0;
const AUDIO_EXT = new Set(['.mp3']);
// Native Windows only: Node.js reads the selected Windows folders directly.
async function windowsCommand(command) {
  if (process.platform !== 'win32') {
    throw new Error('This library scanner requires the Node.js server to run directly on Windows.');
  }
  const result = await run('powershell.exe', [
    '-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', command
  ], { windowsHide: true, timeout: 15000, maxBuffer: 1024 * 1024 });
  return result.stdout.trim();
}

// Read common ID3v2 metadata and embedded APIC artwork from MP3 files.
function decodeId3Text(buf, encoding = 3) {
  if (!buf || !buf.length) return '';
  try {
    if (encoding === 0) return buf.toString('latin1').replace(/\0+$/g, '').trim();
    if (encoding === 1) return buf.toString('utf16le').replace(/^\uFEFF/, '').replace(/\0+$/g, '').trim();
    if (encoding === 2) {
      const swapped = Buffer.alloc(buf.length - (buf.length % 2));
      for (let i = 0; i < swapped.length; i += 2) { swapped[i] = buf[i + 1]; swapped[i + 1] = buf[i]; }
      return swapped.toString('utf16le').replace(/\0+$/g, '').trim();
    }
    return buf.toString('utf8').replace(/\0+$/g, '').trim();
  } catch { return ''; }
}
function synchsafe(b, offset) {
  return ((b[offset] & 0x7f) << 21) | ((b[offset + 1] & 0x7f) << 14) |
    ((b[offset + 2] & 0x7f) << 7) | (b[offset + 3] & 0x7f);
}
function readMp3Metadata(file) {
  const meta = { title: path.basename(file, path.extname(file)), artist: '', album: '', year: '', genre: '', track: '', coverMime: '', cover: null };
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const head = Buffer.alloc(10);
    if (fs.readSync(fd, head, 0, 10, 0) === 10 && head.toString('ascii', 0, 3) === 'ID3') {
      const version = head[3], tagSize = Math.min(synchsafe(head, 6), 32 * 1024 * 1024);
      const tag = Buffer.alloc(tagSize);
      fs.readSync(fd, tag, 0, tagSize, 10);
      let pos = 0;
      while (pos + 10 <= tag.length) {
        const id = tag.toString('ascii', pos, pos + 4);
        if (!/^[A-Z0-9]{4}$/.test(id)) break;
        const size = version === 4 ? synchsafe(tag, pos + 4) : tag.readUInt32BE(pos + 4);
        if (!size || pos + 10 + size > tag.length) break;
        const frame = tag.subarray(pos + 10, pos + 10 + size);
        const textFrames = { TIT2: 'title', TPE1: 'artist', TALB: 'album', TYER: 'year', TDRC: 'year', TCON: 'genre', TRCK: 'track' };
        if (textFrames[id] && frame.length > 1) meta[textFrames[id]] = decodeId3Text(frame.subarray(1), frame[0]);
        if (id === 'APIC' && frame.length > 5 && !meta.cover) {
          const enc = frame[0];
          const mimeEnd = frame.indexOf(0, 1);
          if (mimeEnd > 1) {
            const mime = frame.toString('latin1', 1, mimeEnd);
            const descStart = mimeEnd + 2;
            let imageStart;
            if (enc === 0 || enc === 3) {
              const end = frame.indexOf(0, descStart);
              imageStart = end < 0 ? -1 : end + 1;
            } else {
              imageStart = -1;
              for (let j = descStart; j + 1 < frame.length; j += 2) {
                if (frame[j] === 0 && frame[j + 1] === 0) { imageStart = j + 2; break; }
              }
            }
            if (imageStart > 0 && imageStart < frame.length) {
              meta.coverMime = mime.startsWith('image/') ? mime : 'image/jpeg';
              meta.cover = Buffer.from(frame.subarray(imageStart));
            }
          }
        }
        pos += 10 + size;
      }
    }
    // ID3v1 fallback for files without equivalent ID3v2 fields.
    const stat = fs.fstatSync(fd);
    if (stat.size >= 128) {
      const tail = Buffer.alloc(128);
      fs.readSync(fd, tail, 0, 128, stat.size - 128);
      if (tail.toString('ascii', 0, 3) === 'TAG') {
        const v1 = (a, b) => tail.toString('latin1', a, b).replace(/\0/g, '').trim();
        if (!meta.title || meta.title === path.basename(file, path.extname(file))) meta.title = v1(3, 33) || meta.title;
        meta.artist ||= v1(33, 63); meta.album ||= v1(63, 93); meta.year ||= v1(93, 97);
      }
    }
  } catch (e) {
    console.warn('MP3 metadata read failed:', path.basename(file), e.message);
  } finally { if (fd !== undefined) fs.closeSync(fd); }
  return meta;
}

async function getLibrarySources() {
  if (process.platform !== 'win32') {
    throw new Error('Run server.js with Windows Node.js, not inside WSL or Linux.');
  }

  let musicPath = path.join(os.homedir(), 'Music');
  try {
    const winMusic = await windowsCommand("[Environment]::GetFolderPath([Environment+SpecialFolder]::MyMusic)");
    if (winMusic) musicPath = winMusic;
  } catch (e) {
    console.warn('Could not resolve Windows Music folder; using the standard Music folder:', e.message);
  }

  let usb = [];
  try {
    // .NET DriveInfo avoids relying on the optional CIM/WMI service.
    const command = "$items = [System.IO.DriveInfo]::GetDrives() | Where-Object { $_.IsReady -and $_.DriveType -eq [System.IO.DriveType]::Removable } | ForEach-Object { [PSCustomObject]@{ id=$_.Name.Substring(0,2); name=($_.VolumeLabel + ' (' + $_.Name.Substring(0,2) + ')'); path=$_.RootDirectory.FullName } }; ConvertTo-Json -InputObject @($items) -Compress";
    const output = await windowsCommand(command);
    const parsed = output ? JSON.parse(output) : [];
    usb = (Array.isArray(parsed) ? parsed : [parsed]).filter(d => d && d.id && d.path && fs.existsSync(d.path));
    usb = usb.map(d => ({ id: d.id, name: d.name || `USB Drive (${d.id})`, path: d.path }));
  } catch (e) {
    console.warn('USB drive detection failed:', e.message);
  }
  return { music: fs.existsSync(musicPath) ? musicPath : null, usb };
}
async function scanLibrary(source, drive) {
  const available = await getLibrarySources();
  let root;
  if (source === 'music') {
    if (!available.music) throw new Error('Windows Music folder was not found.');
    root = { name: 'Music Folder', path: available.music };
  } else if (source === 'usb') {
    root = available.usb.find(x => x.id.toLowerCase() === String(drive || '').toLowerCase());
    if (!root) throw new Error('USB drive is not available. Reconnect it and refresh the source list.');
    root = { name: root.name, path: root.path };
  } else {
    throw new Error('Choose Music Folder or a USB Drive first.');
  }

  const found = [], seen = new Set();
  function walk(dir, depth = 0) {
    if (depth > 20) return;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); }
    catch (e) { if (depth === 0) throw new Error(`Cannot read selected source: ${e.message}`); return; }
    for (const ent of entries) {
      if (ent.isSymbolicLink() || ent.name.startsWith('$') || ent.name === 'System Volume Information' || ent.name === '$RECYCLE.BIN') continue;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(full, depth + 1);
      else if (ent.isFile() && AUDIO_EXT.has(path.extname(ent.name).toLowerCase())) {
        let stat;
        try { stat = fs.statSync(full); } catch { continue; }
        const key = full.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        const id = found.length;
        const metadata = readMp3Metadata(full);
        found.push({ id, name: metadata.title || path.basename(full, path.extname(full)), file: full, source: root.name, size: stat.size, metadata });
      }
    }
  }
  walk(root.path);
  libraryFiles = found;
  libraryScannedAt = Date.now();
  return found.map(({ id, name, source, size, metadata }) => ({
    id, name, source, size,
    metadata: { title: metadata.title, artist: metadata.artist, album: metadata.album, year: metadata.year, genre: metadata.genre, track: metadata.track, hasCover: !!metadata.cover }
  }));
}

async function loadDisc() {
  const toc = JSON.parse((await ps('toc', DRIVE)).stdout);
  const leadout = toc.pop();
  const audio = toc.filter(t => !t.data);
  if (!audio.length) throw new Error('No audio tracks on this disc.');
  // CD s datovou částí na konci: audio končí o 11400 sektorů dřív
  const last = audio[audio.length - 1];
  const next = toc[toc.indexOf(last) + 1];
  const end = next ? next.lba - 11400 : leadout.lba;
  const tracks = audio.map((t, i) => ({
    n: t.n, lba: t.lba, sectors: (audio[i + 1] ? audio[i + 1].lba : end) - t.lba }));

  const hex = (v, w) => v.toString(16).toUpperCase().padStart(w, '0');
  const offs = Array(100).fill(0);
  offs[0] = end + 150;
  tracks.forEach(t => offs[t.n] = t.lba + 150);
  const id = crypto.createHash('sha1')
    .update(hex(tracks[0].n, 2) + hex(last.n, 2) + offs.map(o => hex(o, 8)).join(''))
    .digest('base64').replace(/\+/g, '.').replace(/\//g, '_').replace(/=/g, '-');

  if (disc && disc.id === id && disc.found) return disc;
  const d = { id, tracks, album: 'Unknown album', artist: '', releases: [], found: false };
  try {
    const q = [tracks[0].n, last.n, offs[0], ...tracks.map(t => t.lba + 150)].join('+');
    const res = await fetch(`https://musicbrainz.org/ws/2/discid/${id}?toc=${q}&fmt=json&inc=recordings+artist-credits+release-groups`,
      { headers: UA, signal: AbortSignal.timeout(10000) });
    const list = (await res.json()).releases || [];
    const rel = list.find(r => r['cover-art-archive']?.front) || list[0];
    if (rel) {
      const media = rel.media.find(m => m.discs?.some(x => x.id === id))
        || rel.media.find(m => m['track-count'] === tracks.length) || rel.media[0];
      d.found = true;
      d.releases = [rel, ...list.filter(r => r !== rel)].slice(0, 5)
        .map(r => ({ id: r.id, group: r['release-group']?.id }));
      d.album = rel.title;
      d.artist = (rel['artist-credit'] || []).map(a => a.name + (a.joinphrase || '')).join('');
      tracks.forEach((t, i) => t.title = media.tracks?.[i]?.title);
    }
  } catch (e) { console.log('MusicBrainz nedostupný:', e.message); }
  return disc = d;
}

async function image(url) {
  try {
    const r = await fetch(url, { headers: UA, signal: AbortSignal.timeout(15000) });
    if (r.ok) return Buffer.from(await r.arrayBuffer());
    console.log('Obal', r.status, url);
  } catch (e) { console.log('Obal', e.cause?.code || e.message, url); }
}
async function itunes(term) {
  try {
    const r = await fetch('https://itunes.apple.com/search?entity=album&limit=1&term=' + encodeURIComponent(term),
      { signal: AbortSignal.timeout(10000) });
    const url = (await r.json()).results?.[0]?.artworkUrl100;
    return url && image(url.replace('100x100', '600x600'));
  } catch (e) { console.log('iTunes:', e.message); }
}
// vlastní cover.jpg > uložený obal > Cover Art Archive > iTunes; q = ruční hledání
async function cover(d, q) {
  const own = path.join(__dirname, 'cover.jpg'), file = path.join(CACHE, d.id + '.cover');
  if (!q && fs.existsSync(own)) return fs.readFileSync(own);
  if (!q && fs.existsSync(file)) return fs.readFileSync(file);
  let img = q && await itunes(q);
  if (!q) {
    for (const r of d.releases) {
      img = await image(`https://coverartarchive.org/release/${r.id}/front-500`)
        || (r.group && await image(`https://coverartarchive.org/release-group/${r.group}/front-500`));
      if (img) break;
    }
    if (!img && d.found) img = await itunes(`${d.artist} ${d.album}`);
  }
  if (img) fs.writeFileSync(file, img);
  return img;
}

async function lyrics(d, t) {
  if (!d.found || !t.title) return [];
  const get = async url => {
    const r = await fetch(url, { headers: UA, signal: AbortSignal.timeout(10000) });
    if (!r.ok) throw new Error('lrc.red ' + r.status);
    return r;
  };
  const q = encodeURIComponent(`${d.artist} ${t.title}`);
  const { hits } = await (await get('https://lrc.red/search.json?q=' + q)).json();
  // stejný název a délka do 7 s, ať nedostaneme jinou verzi
  const norm = x => x.toLowerCase().replace(/\(.*?\)|[^\p{L}\p{N}]/gu, '');
  const len = t.sectors / 75;
  const hit = hits.filter(h => norm(h.title) === norm(t.title) && Math.abs(h.duration - len) < 7)
    .sort((a, b) => Math.abs(a.duration - len) - Math.abs(b.duration - len))[0];
  if (!hit) return [];
  const xml = await (await get(`https://lrc.red/s/${encodeURIComponent(hit.isrc)}.ttml`)).text();
  const secs = v => v.replace(/s$/, '').split(':').reduce((a, x) => a * 60 + Number(x), 0);
  const ent = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
  return [...xml.matchAll(/<p\b([^>]*)>([\s\S]*?)<\/p>/g)].map(([, attr, body]) => {
    const begin = /\bbegin="([^"]+)"/.exec(attr)?.[1];
    const text = body.replace(/<span[^>]*x-(translation|roman)[^>]*>[\s\S]*?<\/span>/g, '')
      .replace(/<[^>]+>/g, '')
      .replace(/&(amp|lt|gt|quot|apos);/g, (m, e) => ent[e])
      .replace(/&#(\d+);/g, (m, n) => String.fromCodePoint(n))
      .replace(/\s+/g, ' ').trim();
    return { time: begin ? secs(begin) : null, text };
  }).filter(l => l.text);
}

// nahrání stopy do PS5 přes FTP (na PS5 musí běžet FTP server)
const FTP_PORT = process.env.FTP_PORT || 2121;
const PS5_DIR = process.env.PS5_DIR || '/data/music';
async function upload(d, t, ip) {
  const clean = x => x.replace(/[<>:"\/\\|?*\x00-\x1f]/g, '_').slice(0, 80).trim();
  const file = await rip(d, t);
  const name = `${String(t.n).padStart(2, '0')} ${clean(t.title || 'Track')}${path.extname(file)}`;
  const dir = [...PS5_DIR.split('/').filter(Boolean), clean(`${d.artist} - ${d.album}`), name];
  const url = `ftp://${ip}:${FTP_PORT}/${dir.map(encodeURIComponent).join('/')}`;
  await run('curl', ['-sS', '--connect-timeout', '8', '--ftp-create-dirs', '-T', file, url]);
}

// internetové rádio jde přes PC, aby na něm fungoval ekvalizér
async function radio(req, res, link, kbps, depth = 0) {
  const fail = m => res.writeHead(502, { 'Content-Type': 'text/plain' }).end(m);
  if (!/^https?:\/\//i.test(link || '')) return fail('Use an http:// or https:// link.');
  const ctrl = new AbortController(), timer = setTimeout(() => ctrl.abort(), 10000);
  res.on('close', () => ctrl.abort());
  const r = await fetch(link, { headers: UA, signal: ctrl.signal });
  clearTimeout(timer);
  const type = r.headers.get('content-type') || '';
  if (!r.ok) return fail('Station answered ' + r.status);
  if (/mpegurl|scpls/i.test(type) || /\.(m3u8?|pls)$/i.test(new URL(r.url).pathname)) {
    const text = await r.text();
    const next = !text.includes('#EXT-X') && /https?:\/\/\S+/.exec(text)?.[0];
    return next && depth < 2 ? radio(req, res, next, kbps, depth + 1) : fail('This playlist type is not supported.');
  }
  if (!/^(audio\/|application\/ogg)/i.test(type)) { ctrl.abort(); return fail('That link is not an audio stream.'); }
  const { pipeline, Readable } = require('stream'), source = Readable.fromWeb(r.body);
  res.writeHead(200, { 'Content-Type': kbps ? 'audio/mpeg' : type, 'Cache-Control': 'no-store' });
  if (!kbps) return pipeline(source, res, () => {});
  const ff = require('child_process').spawn('ffmpeg',
    ['-loglevel', 'error', '-i', 'pipe:0', '-vn', '-b:a', kbps + 'k', '-f', 'mp3', 'pipe:1']);
  ff.on('error', () => { console.log('ffmpeg is missing'); res.destroy(); });
  res.on('close', () => ff.kill());
  pipeline(source, ff.stdin, () => {});
  pipeline(ff.stdout, res, () => {});
}

// jen jedno čtení z mechaniky najednou
let progress = '';
let queue = Promise.resolve();
const jobs = new Map();
function rip(d, t) {
  const base = path.join(CACHE, `${d.id}-${t.n}`), file = base + (MP3 ? '.mp3' : '.wav');
  if (fs.existsSync(file)) return Promise.resolve(file);
  if (!jobs.has(file)) {
    const job = queue.then(async () => {
      console.log('Čtu stopu', t.n);
      const part = base + '.part.wav', total = t.sectors * 2352 + 44, started = Date.now();
      fs.rmSync(part, { force: true });
      const timer = setInterval(() => {
        const size = fs.existsSync(part) ? fs.statSync(part).size : 0;
        progress = `Reading track ${t.n}: ${Math.floor(size / total * 100)} %`;
        console.log(progress);
      }, 3000);
      try { await ps('rip', DRIVE, t.lba, t.sectors, part); }
      finally { clearInterval(timer); progress = ''; }
      console.log(`Track ${t.n} ready in ${Math.round((Date.now() - started) / 1000)} s`);
      if (MP3) {
        await run('ffmpeg', ['-y', '-i', base + '.part.wav', '-b:a', '256k', base + '.part.mp3']);
        fs.unlinkSync(base + '.part.wav');
      }
      fs.renameSync(base + (MP3 ? '.part.mp3' : '.part.wav'), file);
      return file;
    }).finally(() => jobs.delete(file));
    queue = job.catch(() => {});
    jobs.set(file, job);
  }
  return jobs.get(file);
}

const KBPS = { medium: 192, low: 96 }; // high = bez úprav
async function encode(file, kbps) {
  const out = `${file}.${kbps}.mp3`;
  if (fs.existsSync(out)) return out;
  if (!jobs.has(out)) jobs.set(out, run('ffmpeg', ['-y', '-i', file, '-b:a', kbps + 'k', out + '.part.mp3'])
    .then(() => { fs.renameSync(out + '.part.mp3', out); return out; })
    .finally(() => jobs.delete(out)));
  return jobs.get(out);
}

function sendFile(req, res, file) {
  const size = fs.statSync(file).size;
  const m = /bytes=(\d*)-(\d*)/.exec(req.headers.range || '');
  let a = 0, b = size - 1;
  if (m) {
    if (m[1]) { a = +m[1]; if (m[2]) b = Math.min(+m[2], b); }
    else a = Math.max(0, size - +m[2]);
  }
  if (a > b) return res.writeHead(416).end();
  res.writeHead(m ? 206 : 200, {
    'Content-Type': file.endsWith('.mp3') ? 'audio/mpeg' : 'audio/wav', 'Accept-Ranges': 'bytes',
    'Content-Length': b - a + 1, ...(m && { 'Content-Range': `bytes ${a}-${b}/${size}` }) });
  fs.createReadStream(file, { start: a, end: b }).pipe(res);
}

http.createServer(async (req, res) => {
  try {
    const url = req.url.split('?')[0];
    const track = /^\/track\/([\w.-]+)\/(\d+)$/.exec(url);
    if (url === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(fs.readFileSync(path.join(__dirname, 'index.html')));
    } else if (url === '/api/library/sources') {
      const sources = await getLibrarySources();
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ musicAvailable: !!sources.music, usb: sources.usb.map(({ id, name }) => ({ id, name })) }));
    } else if (url === '/api/library/scan') {
      const params = new URL(req.url, 'http://localhost').searchParams;
      const files = await scanLibrary(params.get('source'), params.get('drive'));
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ files, scannedAt: libraryScannedAt }));
    } else if (/^\/library-cover\/\d+$/.test(url)) {
      const id = Number(url.split('/').pop()), item = libraryFiles[id];
      if (!item?.metadata?.cover) return res.writeHead(404).end('No embedded artwork.');
      res.writeHead(200, { 'Content-Type': item.metadata.coverMime || 'image/jpeg', 'Cache-Control': 'no-store' });
      res.end(item.metadata.cover);
    } else if (/^\/library-track\/\d+$/.test(url)) {
      const id = Number(url.split('/').pop()), item = libraryFiles[id];
      if (!item || !fs.existsSync(item.file)) return res.writeHead(404).end('Track not found. Rescan the library.');
      sendFile(req, res, item.file);
    } else if (url === '/api/disc') {
      const d = await loadDisc();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(d));
    } else if (url === '/cover' && disc) {
      const img = await cover(disc, new URL(req.url, 'http://x').searchParams.get('q'));
      if (!img) return res.writeHead(404).end();
      res.writeHead(200, { 'Content-Type': img[0] === 0x89 ? 'image/png' : 'image/jpeg', 'Cache-Control': 'no-store' });
      res.end(img);
    } else if (url === '/lyrics' && disc) {
      const t = disc.tracks.find(t => t.n === +new URL(req.url, 'http://x').searchParams.get('n'));
      if (!t) return res.writeHead(404).end();
      const lines = await lyrics(disc, t);
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' }).end(JSON.stringify(lines));
    } else if (url === '/download' && req.method === 'POST' && disc) {
      const t = disc.tracks.find(t => t.n === +new URL(req.url, 'http://x').searchParams.get('n'));
      if (!t) return res.writeHead(404).end();
      await upload(disc, t, process.env.PS5_IP || req.socket.remoteAddress.replace('::ffff:', ''));
      res.writeHead(204).end();
    } else if (url === '/radio') {
      await radio(req, res, new URL(req.url, 'http://x').searchParams.get('url'),
        KBPS[new URL(req.url, 'http://x').searchParams.get('q')]);
    } else if (url === '/progress') {
      res.writeHead(200, { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' }).end(progress);
    } else if (track && disc?.id === track[1]) {
      const i = disc.tracks.findIndex(t => t.n === +track[2]);
      if (i < 0) return res.writeHead(404).end();
      const d = disc, kbps = KBPS[new URL(req.url, 'http://x').searchParams.get('q')];
      let file = await rip(d, d.tracks[i]);
      if (kbps) file = await encode(file, kbps);
      sendFile(req, res, file);
      if (d.tracks[i + 1]) rip(d, d.tracks[i + 1]).catch(() => {}); // přednačtení
    } else res.writeHead(404).end();
  } catch (e) {
    console.error(e.message);
    if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end((e.stderr || e.message).split('\n')[0]);
  }
}).listen(PORT, '0.0.0.0', () => {
  Object.values(os.networkInterfaces()).flat()
    .filter(i => i.family === 'IPv4' && !i.internal)
    .forEach(i => console.log(`Otevři na PS5: http://${i.address}:${PORT}`));
});
