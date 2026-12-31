# SPDX-License-Identifier: MIT - Copyright (c) 2026 8BiTw0LF
"""Reads audio CDs on Linux, with nothing but Python 3. Called by cd.js:
     cd.py toc DRIVE                      the table of contents as JSON, the lead-out last
     cd.py rip DRIVE START COUNT OUT.wav  COUNT sectors from START
   VERIFY=1 reads every block until two reads match."""
import ctypes, errno, fcntl, json, os, struct, sys

READTOCHDR, READTOCENTRY, READAUDIO = 0x5305, 0x5306, 0x530E    # linux/cdrom.h
LBA, LEADOUT, SECTOR, BLOCK = 1, 0xAA, 2352, 26


class TocEntry(ctypes.Structure):
    _fields_ = [('track', ctypes.c_uint8), ('adr_ctrl', ctypes.c_uint8), ('format', ctypes.c_uint8),
                ('lba', ctypes.c_int32), ('datamode', ctypes.c_uint8)]


class ReadAudio(ctypes.Structure):
    _fields_ = [('lba', ctypes.c_int32), ('format', ctypes.c_uint8), ('frames', ctypes.c_int), ('buf', ctypes.c_void_p)]


def drive_open(name):
    names = [name] if name else ['/dev/cdrom', '/dev/sr0', '/dev/sr1']
    names = [n for n in names if os.path.exists(n)] or names[:1]
    try:
        return os.open(names[0], os.O_RDONLY | os.O_NONBLOCK)
    except PermissionError:
        sys.exit(f'No access to {names[0]}. See Troubleshooting in README.md')
    except OSError:
        sys.exit(f'Cannot open drive {names[0]}')


def toc(fd):
    head = bytearray(2)
    try:
        fcntl.ioctl(fd, READTOCHDR, head)
        tracks = []
        for n in [*range(head[0], head[1] + 1), LEADOUT]:
            e = TocEntry(track=n, format=LBA)
            fcntl.ioctl(fd, READTOCENTRY, e)
            tracks.append({'n': n, 'lba': e.lba, 'data': n != LEADOUT and bool(e.adr_ctrl >> 4 & 4)})
        return tracks
    except OSError:
        sys.exit('No readable CD in the drive')


def read(fd, lba, frames):
    """The sound, or None if the drive could not read it."""
    buf = ctypes.create_string_buffer(frames * SECTOR)
    try:
        fcntl.ioctl(fd, READAUDIO, ReadAudio(lba, LBA, frames, ctypes.addressof(buf)))
        return buf.raw
    except OSError as e:
        if e.errno in (errno.ENOMEDIUM, errno.ENODEV):
            sys.exit('The CD was taken out')
        return None


def rip(fd, start, count, out):
    verify = os.environ.get('VERIFY') == '1'
    with open(out, 'wb') as f:
        size = count * SECTOR
        f.write(struct.pack('<4sI8sIHHIIHH4sI', b'RIFF', 36 + size, b'WAVEfmt ', 16, 1, 2, 44100, 176400, 4, 16, b'data', size))
        done = 0
        while done < count:
            frames, last = min(BLOCK, count - done), None
            for _ in range(10):
                data = read(fd, start + done, frames)
                if data and (not verify or data == last):
                    break
                last = data
            else:
                sys.exit(f'Sector {start + done} cannot be read reliably, clean the CD')
            f.write(data)
            done += frames


if __name__ == '__main__':
    action, drive = sys.argv[1:3]
    fd = drive_open(drive)
    if action == 'toc':
        print(json.dumps(toc(fd)))
    else:
        rip(fd, int(sys.argv[3]), int(sys.argv[4]), sys.argv[5])
