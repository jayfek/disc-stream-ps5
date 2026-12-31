// SPDX-License-Identifier: MIT - Copyright (c) 2026 8BiTw0LF
// Reads audio CDs on macOS and Linux. Windows uses cd.ps1. Both give the same: toc(), rip() and folder().
const fs = require('fs'), path = require('path');
const run = require('util').promisify(require('child_process').execFile);

const SECTOR = 2352, NO_CD = 'No readable CD in the drive.';

// ---- Linux: cd.py asks the drive itself
const python = async (...a) => {
  try { return (await run('python3', [path.join(__dirname, 'cd.py'), ...a.map(String)])).stdout; }
  catch (e) { throw new Error(e.code === 'ENOENT' ? 'python3 is missing. Install it to read CDs.' : (e.stderr || e.message).trim().split('\n').pop()); }
};
const linux = {
  toc: async drive => JSON.parse(await python('toc', drive)),
  rip: (drive, lba, sectors, out) => python('rip', drive, lba, sectors, out),
  async folder(drive) {
    const real = p => { try { return fs.realpathSync(p); } catch { return p; } };
    const disk = drive && real(drive);
    const mount = fs.readFileSync('/proc/mounts', 'utf8').split('\n').map(l => l.split(' '))
      .find(([device, dir]) => dir && (disk ? real(device) === disk : /^\/dev\/sr\d/.test(device)));
    return mount ? mount[1].replace(/\\([0-7]{3})/g, (m, o) => String.fromCharCode(parseInt(o, 8))) : null;
  }
};

// ---- macOS: the system shows an audio CD as a folder with one AIFF file per track, and the table of contents in .TOC.plist
function plist(xml) {
  const tokens = xml.replace(/<\?[\s\S]*?\?>|<!DOCTYPE[^>]*>|<!--[\s\S]*?-->/g, '')
    .match(/<(key|integer|string|data|real|date)>[\s\S]*?<\/\1>|<\/?(?:dict|array|plist)[^>]*>|<\w+\s*\/>/g) || [];
  let at = 0;
  const value = () => {
    const t = tokens[at++] || '';
    if (/^<plist/.test(t)) return value();
    if (/^<(dict|array)\s*\/>/.test(t)) return t.includes('dict') ? {} : [];
    if (t.startsWith('<dict')) {
      const o = {};
      while (at < tokens.length && tokens[at] !== '</dict>') { const k = tokens[at++].replace(/<[^>]+>/g, ''); o[k] = value(); }
      at++;
      return o;
    }
    if (t.startsWith('<array')) {
      const list = [];
      while (at < tokens.length && tokens[at] !== '</array>') list.push(value());
      at++;
      return list;
    }
    if (/^<(true|false)/.test(t)) return t.startsWith('<true');
    const text = t.replace(/<[^>]+>/g, '');
    return t.startsWith('<integer') ? Number(text) : text;
  };
  return value();
}

function volume(drive) {
  const all = drive ? [path.resolve('/Volumes', drive)] : fs.readdirSync('/Volumes').map(v => path.join('/Volumes', v));
  const found = all.find(v => fs.existsSync(path.join(v, '.TOC.plist')));
  if (!found) throw new Error(NO_CD + ' Wait until it shows up in Finder.');
  return found;
}

// Where the sound begins in an AIFF file, and whether its samples have to be turned around for WAV
async function aiff(file) {
  const h = Buffer.alloc(12);
  await file.read(h, 0, 12, 0);
  if (h.toString('latin1', 0, 4) !== 'FORM') throw new Error('The track is not an AIFF file.');
  let swap = true;
  for (let at = 12; ;) {
    const c = Buffer.alloc(30), { bytesRead } = await file.read(c, 0, 30, at);
    if (bytesRead < 16) throw new Error('The track has no sound.');
    const id = c.toString('latin1', 0, 4), size = c.readUInt32BE(4);
    if (id === 'COMM' && size >= 22 && c.toString('latin1', 26, 30) === 'sowt') swap = false;
    if (id === 'SSND') return { start: at + 16 + c.readUInt32BE(8), swap };
    at += 8 + size + size % 2;
  }
}

const mac = {
  async toc(drive) {
    const sessions = plist(fs.readFileSync(path.join(volume(drive), '.TOC.plist'), 'utf8')).Sessions || [];
    const tracks = sessions.flatMap(s => s['Track Array'] || []).filter(t => t.Point >= 1 && t.Point <= 99)
      .map(t => ({ n: t.Point, lba: t['Start Block'] - 150, data: !!t.Data })).sort((a, b) => a.n - b.n);
    if (!tracks.length) throw new Error(NO_CD);
    return [...tracks, { n: 170, lba: Math.max(...sessions.map(s => s['Leadout Block'] || 0)) - 150, data: false }];
  },
  async rip(drive, lba, sectors, out) {
    const track = (await this.toc(drive)).find(t => t.lba === lba), dir = volume(drive);
    const name = track && fs.readdirSync(dir).find(f => /\.(aiff?|aifc)$/i.test(f) && !f.startsWith('.') && parseInt(f, 10) === track.n);
    if (!name) throw new Error('The CD was changed. Reload it.');
    const from = await fs.promises.open(path.join(dir, name)), to = await fs.promises.open(out, 'w');
    try {
      const { start, swap } = await aiff(from), length = sectors * SECTOR, head = Buffer.alloc(44);
      head.write('RIFF', 0, 'latin1'); head.writeUInt32LE(36 + length, 4); head.write('WAVEfmt ', 8, 'latin1');
      head.writeUInt32LE(16, 16); head.writeUInt16LE(1, 20); head.writeUInt16LE(2, 22); head.writeUInt32LE(44100, 24);
      head.writeUInt32LE(176400, 28); head.writeUInt16LE(4, 32); head.writeUInt16LE(16, 34);
      head.write('data', 36, 'latin1'); head.writeUInt32LE(length, 40);
      await to.write(head, 0, 44, 0);
      const block = Buffer.alloc(64 * SECTOR);
      for (let done = 0; done < length;) {
        const want = Math.min(block.length, length - done);
        let got = 0;
        while (got < want) {
          const { bytesRead } = await from.read(block, got, want - got, start + done + got);
          if (!bytesRead) throw new Error(`Sector ${lba + Math.floor((done + got) / SECTOR)} cannot be read, clean the CD`);
          got += bytesRead;
        }
        const piece = block.subarray(0, got);
        if (swap) piece.swap16();
        await to.write(piece, 0, got, 44 + done);
        done += got;
      }
    } finally { await from.close(); await to.close(); }
  },
  async folder(drive) {
    if (drive) return path.resolve('/Volumes', drive);
    return /^\/dev\/\S+ on (.+) \((?:cd9660|udf)\b/m.exec((await run('mount')).stdout)?.[1] || null;
  }
};

module.exports = process.platform === 'darwin' ? mac : linux;
module.exports.mac = mac; // for tests
