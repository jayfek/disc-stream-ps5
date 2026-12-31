param([string]$Action, [string]$Drive, [int]$Start, [int]$Count, [string]$Out)
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System; using System.IO; using System.Runtime.InteropServices; using Microsoft.Win32.SafeHandles;
public static class Cd {
  [DllImport("kernel32.dll", SetLastError=true, CharSet=CharSet.Unicode)]
  static extern SafeFileHandle CreateFile(string n, uint a, uint s, IntPtr sec, uint d, uint f, IntPtr t);
  [DllImport("kernel32.dll", SetLastError=true)]
  static extern bool DeviceIoControl(SafeFileHandle h, uint code, byte[] i, int il, byte[] o, int ol, out int ret, IntPtr ov);
  static SafeFileHandle Open(string d) {
    var h = CreateFile(@"\\.\" + d, 0x80000000, 3, IntPtr.Zero, 3, 0, IntPtr.Zero);
    if (h.IsInvalid) throw new Exception("Cannot open drive " + d);
    return h;
  }
  public static string Toc(string d) {
    using (var h = Open(d)) {
      var b = new byte[804]; int r;
      if (!DeviceIoControl(h, 0x24000, null, 0, b, b.Length, out r, IntPtr.Zero)) throw new Exception("No readable CD in the drive");
      int n = b[3] - b[2] + 1; var s = "";
      for (int i = 0; i <= n; i++) {
        int p = 4 + i * 8;
        int lba = (b[p+5] * 60 + b[p+6]) * 75 + b[p+7] - 150;
        if (i > 0) s += ",";
        s += "{\"n\":" + b[p+2] + ",\"lba\":" + lba + ",\"data\":" + ((b[p+1] & 4) != 0 ? "true" : "false") + "}";
      }
      return "[" + s + "]";
    }
  }
  public static void Rip(string d, int start, int count, string path) {
    using (var h = Open(d)) using (var f = new BinaryWriter(File.Create(path))) {
      int len = count * 2352;
      f.Write("RIFF".ToCharArray()); f.Write(36 + len); f.Write("WAVEfmt ".ToCharArray());
      f.Write(16); f.Write((short)1); f.Write((short)2); f.Write(44100); f.Write(176400);
      f.Write((short)4); f.Write((short)16); f.Write("data".ToCharArray()); f.Write(len);
      var buf = new byte[26 * 2352]; var prev = new byte[26 * 2352];
      for (int done = 0; done < count; ) {
        int c = Math.Min(26, count - done); var q = new byte[16]; int r = 0;
        BitConverter.GetBytes((long)(start + done) * 2048).CopyTo(q, 0);
        BitConverter.GetBytes(c).CopyTo(q, 8);
        BitConverter.GetBytes(2).CopyTo(q, 12);
        // with VERIFY=1 a block only counts when two reads in a row match
        int size = c * 2352; bool ok = false, have = false;
        for (int t = 0; t < 10 && !ok; t++) {
          if (!DeviceIoControl(h, 0x2403E, q, 16, buf, size, out r, IntPtr.Zero) || r != size) { have = false; continue; }
          if (Environment.GetEnvironmentVariable("VERIFY") != "1") { ok = true; break; }
          if (have) {
            ok = true;
            for (int i = 0; i < size; i++) if (buf[i] != prev[i]) { ok = false; break; }
          }
          if (!ok) { Array.Copy(buf, prev, size); have = true; }
        }
        if (!ok) throw new Exception("Sector " + (start + done) + " cannot be read reliably, clean the CD");
        f.Write(buf, 0, c * 2352); done += c;
      }
    }
  }
}
'@
if ($Action -eq 'toc') { [Cd]::Toc($Drive) } else { [Cd]::Rip($Drive, $Start, $Count, $Out) }
