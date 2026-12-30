const http = require('http'), fs = require('fs'), path = require('path'), os = require('os');
const crypto = require('crypto');
const run = require('util').promisify(require('child_process').execFile);

const WINDOWS = process.platform === 'win32', MAC = process.platform === 'darwin';
const DRIVE = process.argv[2] || (WINDOWS ? 'D:' : ''); // macOS and Linux find the drive themselves
const PORT = 8080;
const MP3 = process.env.FORMAT === 'mp3'; // vyžaduje ffmpeg
const CACHE = path.join(os.tmpdir(), 'cdplayer');
const UA = { 'User-Agent': 'HomeCdPlayer/1.0 (personal use)' };
fs.mkdirSync(CACHE, { recursive: true });

const ps = (...a) => run('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File',
  path.join(__dirname, 'cd.ps1'), ...a.map(String)]);
// cd.ps1 on Windows, cd.js on macOS and Linux. folder: where the files of a data CD are, if there is one
const cd = WINDOWS ? {
  toc: async drive => JSON.parse((await ps('toc', drive)).stdout),
  rip: (...a) => ps('rip', ...a),
  folder: async drive => /^[A-Za-z]:/.test(drive) ? drive.slice(0, 2) + path.sep : path.resolve(drive)
} : require('./cd');

let disc = null;

// Local music library: Music, Downloads and removable USB drives only.
// Linux names these folders in the user's language, for example ~/Musik
function userFolder(name, key) {
  const home = os.homedir();
  if (!WINDOWS && !MAC) try {
    const dirs = fs.readFileSync(path.join(process.env.XDG_CONFIG_HOME || path.join(home, '.config'), 'user-dirs.dirs'), 'utf8');
    const dir = new RegExp(`^XDG_${key}_DIR="(.+)"`, 'm').exec(dirs)?.[1].replace('$HOME', home).replace(/\/$/, '');
    if (dir && dir !== home) return dir;
  } catch {}
  return path.join(home, name);
}
const folders = dir => {
  try { return fs.readdirSync(dir, { withFileTypes: true }).filter(e => e.isDirectory()).map(e => ({ name: e.name, path: path.join(dir, e.name) })); }
  catch { return []; }
};
let libraryFiles = [];
let libraryScannedAt = 0;
const AUDIO_EXT = new Set(['.mp3']);
async function scanLibrary() {
  const roots = [
    { name: 'Music', path: userFolder('Music', 'MUSIC'), kind: 'folder' },
    { name: 'Downloads', path: userFolder('Downloads', 'DOWNLOAD'), kind: 'folder' }
  ];
  // Windows DriveType=2 means removable media (USB flash drives).
  if (WINDOWS) {
    try {
      const out = await run('powershell', ['-NoProfile', '-Command',
        "Get-CimInstance Win32_LogicalDisk -Filter 'DriveType=2' | Select-Object -ExpandProperty DeviceID | ConvertTo-Json -Compress"]);
      let drives = JSON.parse(out.stdout || '[]');
      if (typeof drives === 'string') drives = [drives];
      for (const drive of drives) roots.push({ name: `USB (${drive})`, path: drive + '\\\\', kind: 'usb' });
    } catch (e) { console.log('USB detection:', e.message); }
  } else {
    // the startup disk is only a link in /Volumes, and links are left out
    const user = os.userInfo().username;
    for (const dir of MAC ? ['/Volumes'] : ['/media/' + user, '/run/media/' + user])
      for (const d of folders(dir)) roots.push({ name: `USB (${d.name})`, path: d.path, kind: 'usb' });
  }
  const found = [], seen = new Set();
  function walk(dir, root, depth = 0) {
    if (depth > 20) return;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const ent of entries) {
      // Avoid symlink traversal and hidden/system directories.
      if (ent.isSymbolicLink() || ent.name.startsWith('$') || ent.name.startsWith('._')) continue; // ._ files: macOS leaves them on USB drives
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(full, root, depth + 1);
      else if (ent.isFile() && AUDIO_EXT.has(path.extname(ent.name).toLowerCase())) {
        let stat;
        try { stat = fs.statSync(full); } catch { continue; }
        const key = WINDOWS || MAC ? full.toLowerCase() : full;
        if (seen.has(key)) continue;
        seen.add(key);
        const id = found.length;
        found.push({ id, name: path.basename(full, path.extname(full)),
          file: full, source: root.name, size: stat.size });
      }
    }
  }
  for (const root of roots) walk(root.path, root);
  libraryFiles = found;
  libraryScannedAt = Date.now();
  return found.map(({ id, name, source, size }) => ({ id, name, source, size }));
}

// MP3 files on a burned data CD are ordinary files, not CD-DA audio tracks.
// Keep their file paths private (non-enumerable) so /api/disc never exposes PC paths.
async function loadMp3DataDisc() {
  const root = await cd.folder(DRIVE);
  if (!root) return null;
  const found = [];
  function walk(dir, depth = 0) {
    if (depth > 8) return;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const ent of entries) {
      if (ent.isSymbolicLink() || ent.name.startsWith('$') || ent.name.startsWith('._')) continue;
      const file = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(file, depth + 1);
      else if (ent.isFile() && path.extname(ent.name).toLowerCase() === '.mp3') {
        try {
          const st = fs.statSync(file);
          found.push({ file, size: st.size, mtimeMs: st.mtimeMs });
        } catch { /* disk changed while scanning */ }
      }
    }
  }
  walk(root);
  if (!found.length) return null;
  found.sort((a, b) => path.relative(root, a.file).localeCompare(path.relative(root, b.file), undefined, { numeric: true, sensitivity: 'base' }));
  const stamp = found.map(x => `${path.relative(root, x.file)}|${x.size}|${x.mtimeMs}`).join('\n');
  const id = 'data-' + crypto.createHash('sha1').update(stamp).digest('hex').slice(0, 32);
  if (disc?.id === id) return disc;

  const tracks = await Promise.all(found.map(async (x, i) => {
    const base = path.basename(x.file, path.extname(x.file));
    const title = base.replace(/^\s*\d{1,3}\s*[-_.]\s*/, '').trim() || `Track ${i + 1}`;
    let duration = 0;
    // ffprobe is optional. Playback still works without it; the browser reads duration itself.
    try {
      const out = await run('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=noprint_wrappers=1:nokey=1', x.file]);
      const n = Number.parseFloat(out.stdout);
      if (Number.isFinite(n) && n > 0) duration = n;
    } catch { /* ffprobe not installed */ }
    const t = { n: i + 1, title, sectors: Math.round(duration * 75) };
    Object.defineProperty(t, 'file', { value: x.file, enumerable: false });
    return t;
  }));
  console.log(`Data CD: found ${tracks.length} MP3 file(s) in ${root}`);
  return disc = { id, tracks, album: 'Unknown', artist: 'Unknown artist', releases: [], found: false, dataDisc: true };
}

async function loadDisc() {
  let toc = null;
  try { toc = await cd.toc(DRIVE); }
  catch (e) { console.log('CD TOC unavailable; trying data-disc files:', e.message); }

  if (Array.isArray(toc)) {
    const leadout = toc[toc.length - 1];
    const entries = toc.slice(0, -1);
    const audio = entries.filter(t => !t.data);
    if (audio.length) {
      // Standard Audio CD / mixed-mode disc path remains unchanged.
      const last = audio[audio.length - 1];
      const next = entries[entries.indexOf(last) + 1];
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
  }

  const dataDisc = await loadMp3DataDisc();
  if (dataDisc) return dataDisc;
  throw new Error('No audio tracks or MP3 files found on this disc.');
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
  const file = d.dataDisc ? await cacheDataTrack(d, t) : (t.file || await rip(d, t));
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
      try { await cd.rip(DRIVE, t.lba, t.sectors, part); }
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
  // Always write converted audio into the temp cache; optical data CDs are read-only.
  const key = crypto.createHash('sha1').update(`${path.resolve(file)}|${kbps}`).digest('hex');
  const out = path.join(CACHE, `${key}.mp3`);
  if (fs.existsSync(out)) return out;
  if (!jobs.has(out)) jobs.set(out, run('ffmpeg', ['-y', '-i', file, '-b:a', kbps + 'k', out + '.part.mp3'])
    .then(() => { fs.renameSync(out + '.part.mp3', out); return out; })
    .finally(() => jobs.delete(out)));
  return jobs.get(out);
}

// Copy MP3s from a read-only optical disc to the PC cache before streaming.
// This avoids random seeks against the CD drive while the browser requests byte ranges.
async function copyOpticalFileSequential(source, destination, expectedSize) {
  // Avoid copyFile's large/random reads on some optical drives. Read forward in
  // small blocks and retry the exact block if the drive briefly returns EIO.
  const input = await fs.promises.open(source, 'r');
  let output;
  try {
    output = await fs.promises.open(destination, 'w');
    const chunkSize = 64 * 1024;
    const buffer = Buffer.allocUnsafe(chunkSize);
    let position = 0;
    while (position < expectedSize) {
      const wanted = Math.min(chunkSize, expectedSize - position);
      let bytesRead = 0, lastError;
      for (let attempt = 1; attempt <= 6; attempt++) {
        try {
          const result = await input.read(buffer, 0, wanted, position);
          bytesRead = result.bytesRead;
          if (bytesRead !== wanted) throw new Error(`Short read at ${position}: ${bytesRead}/${wanted} bytes`);
          lastError = null;
          break;
        } catch (e) {
          lastError = e;
          if (attempt < 6) await new Promise(resolve => setTimeout(resolve, 500 * attempt));
        }
      }
      if (lastError) throw lastError;
      let written = 0;
      while (written < bytesRead) {
        const result = await output.write(buffer, written, bytesRead - written, position + written);
        if (!result.bytesWritten) throw new Error(`Short cache write at ${position + written}`);
        written += result.bytesWritten;
      }
      position += bytesRead;
    }
    await output.sync();
  } finally {
    await input.close().catch(() => {});
    if (output) await output.close().catch(() => {});
  }
}

async function cacheDataTrack(d, t) {
  const source = t.file;
  if (!source) throw new Error('Data CD track path is missing.');
  const key = crypto.createHash('sha1').update(`${d.id}|${t.n}|${source}`).digest('hex');
  const target = path.join(CACHE, `data-${key}.mp3`);
  try {
    const [srcStat, dstStat] = await Promise.all([
      fs.promises.stat(source), fs.promises.stat(target).catch(() => null)
    ]);
    if (dstStat && dstStat.size === srcStat.size) return target;
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
  }

  if (!jobs.has(target)) {
    const job = (async () => {
      let lastError;
      for (let attempt = 1; attempt <= 3; attempt++) {
        const part = `${target}.${process.pid}.${attempt}.part`;
        try {
          await fs.promises.rm(part, { force: true });
          const srcStat = await fs.promises.stat(source);
          await copyOpticalFileSequential(source, part, srcStat.size);
          const copiedStat = await fs.promises.stat(part);
          if (copiedStat.size !== srcStat.size) throw new Error(`Copied MP3 size mismatch (${copiedStat.size}/${srcStat.size}).`);
          await fs.promises.rename(part, target);
          console.log(`Cached data-CD track ${t.n} on PC (${copiedStat.size} bytes)`);
          return target;
        } catch (e) {
          lastError = e;
          await fs.promises.rm(part, { force: true }).catch(() => {});
          if (attempt < 3) await new Promise(resolve => setTimeout(resolve, 700 * attempt));
        }
      }
      throw new Error(`Cannot copy MP3 from ${source}: ${lastError?.code || lastError?.message || 'read error'}. Check the disc surface and optical drive.`);
    })().finally(() => jobs.delete(target));
    jobs.set(target, job);
  }
  return jobs.get(target);
}

function sendFile(req, res, file) {
  let size;
  try { size = fs.statSync(file).size; }
  catch (e) {
    console.error(`Audio file unavailable: ${file}: ${e.message}`);
    if (!res.headersSent) res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Audio file is unavailable. Rescan the disc or library.');
    return;
  }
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

  const stream = fs.createReadStream(file, { start: a, end: b });
  stream.on('error', e => {
    console.error(`Audio stream read error (${file}): ${e.code || e.message}`);
    if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Audio read failed. Try playing the track again.');
    else if (!res.destroyed) res.destroy();
  });
  res.on('close', () => { if (!stream.destroyed) stream.destroy(); });
  stream.pipe(res);
}

http.createServer(async (req, res) => {
  try {
    const url = req.url.split('?')[0];
    const track = /^\/track\/([\w.-]+)\/(\d+)$/.exec(url);
    if (url === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(fs.readFileSync(path.join(__dirname, 'index.html')));
    } else if (url === '/api/library') {
      const files = await scanLibrary();
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ files, scannedAt: libraryScannedAt }));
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
      let file = d.dataDisc
        ? await cacheDataTrack(d, d.tracks[i])
        : (d.tracks[i].file || await rip(d, d.tracks[i]));
      if (kbps) file = await encode(file, kbps);
      sendFile(req, res, file);
      if (!d.tracks[i].file && d.tracks[i + 1] && !d.tracks[i + 1].file) rip(d, d.tracks[i + 1]).catch(() => {}); // CD přednačtení
    } else res.writeHead(404).end();
  } catch (e) {
    console.error(e.message);
    if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end((e.stderr || e.message).split('\n')[0]);
  }
}).listen(PORT, '0.0.0.0', () => {
  const logo = String.raw` ____ ___ ____   ____     ____ _____ ____  _____    _    __  __
|  _ \_ _/ ___| / ___|   / ___|_   _|  _ \| ____|  / \  |  \/  |
| | | | |\___ \| |   ____\___ \ | | | | |_) |  _|   / _ \ | |\/| |
| |_| | | ___) | |__|_____|__) || | |  _ <| |___ / ___ \ | |  | |
|____/___|____/ \____|   |____/ |_| |_| \_\_____/_/   \_\_|  |_|`;
  const green = '\x1b[32m';
  const reset = '\x1b[0m';
  console.log('\n' + logo + '\n');
  console.log(`${green}Open this IP in your PS5:${reset}`);
  Object.values(os.networkInterfaces()).flat()
    .filter(i => i.family === 'IPv4' && !i.internal)
    .forEach(i => console.log(`${green}http://${i.address}:${PORT}${reset}`));
  console.log('');
});
