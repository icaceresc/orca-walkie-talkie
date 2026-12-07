// walkie-pad: Walkie Talkie for Orca's DualSense helper. A thin HID pipe between the plugin worker
// (src/pad.ts) and a DualSense on USB or Bluetooth. The worker decides what to show (which button,
// which colour, which vibration); this helper refuses anything outside that small set and keeps
// its own safety bounds, because it is the one program HidHide lets near the controller.
//
// Built by scripts/install-pad.ps1 with the C# 5 compiler of .NET Framework 4 (csc.exe, part of
// Windows) to %LOCALAPPDATA%\walkie\pad\walkie-pad.exe; that one file is the only program
// added to HidHide's application list, so only it can see the cloaked controller.
//
// Input is passive: the helper opens its own shared handle and reads the copy of each input report
// that Windows gives every reader; it never takes the device exclusively. It reports only when the
// button bytes change, and the first sample of each connection is sent as a baseline (buttons held
// at connect time are not presses). Reports are checked before use: USB 0x01 (64 bytes), Bluetooth
// simple 0x01 (10 bytes, with or without Windows' padding), Bluetooth full 0x31 (78 bytes with a
// valid CRC-32, seed 0xA1).
//
// Output (#1 of the review): over Bluetooth any output report can switch the controller from its
// simple input mode to the full one for every reader (DSX and games included). So over Bluetooth
// nothing is written, and no feature report is read, until a valid full 0x31 input report has
// been seen on that connection (someone else, such as DSX, already switched it). A valid simple
// 0x01 report seen later on that connection revokes it again (the controller went back to simple
// mode) until the next full report; the permission is checked again right before each WriteFile,
// under the same lock the revoke takes, and each revoke starts a new mode: writes queued before it
// are dropped, so a quick simple -> full switch never replays them.
// Over USB there is one mode and output is allowed at once.
// Each write is checked: report id by transport (USB 0x02 / 48 bytes, Bluetooth 0x31 / 78 bytes
// with its CRC, seed 0xA2), and only the exact flag sets the plugin builds (src/pad.ts
// buildOutput): rumble none, 0x03, or 0x02 with vibration-2 (flag2 0x04); lightbar none, colour
// (0x04) or release (0x08); motor values only with rumble flags, a colour only with its flag;
// every other byte must be 0, and a report must change something.
// Writes run on their own thread with overlapped I/O: 1 s to complete, then cancelled with 0.25 s
// more to settle, so a stuck write never blocks reading, `tap` or `quit`. The report's memory
// stays owned until the system really finishes with it (a write that does not settle hands it to
// a reaper thread, which also reads its late outcome: one that lands counts as on again and is
// reported as `late`). A write that timed out or was cancelled may still have reached the
// controller: it is answered `ok:false,"uncertain":true`, and whatever it turned on is counted as
// on (what it turned off is not counted as off), so the bounds below still cover it. At most 4
// unsettled writes per connection: then the plugin's writes are refused, the helper's clean-ups
// still go through.
// Effects are bounded here too: motors left on are stopped after 0.5 s, a colour after 16 minutes
// (a failed stop is tried again after 0.25 s, 3 times per generation), and on quit or when the
// worker goes away (stdin closes) whatever this helper left on is turned off: writes still queued
// get 0.5 s, unsettled ones 0.75 s to land, then the clean-up runs, tried again while the 4 s quit
// budget allows; if a write is still unsettled, `auto quit ok:false` says so.
// A bound or clean-up decides at execution time: it does nothing if the connection changed, a
// newer write of that channel happened, the channel is no longer on, or it is not due yet.
//
// Commands, one per line on stdin (lines longer than 512 characters are refused):
//   write <id> <conn> <hex>  writes one output report for connection <conn>; answered by `written`
//   tap <vk>                 presses and releases one key, only F13-F24, and not while a modifier
//                            key (Shift, Ctrl, Alt, Win) is held; answered by `tapped`
//   dump <n>                 sends the next n raw input reports as hex (diagnostics, at most 50)
//   quit                     finishes pending writes, turns off what it left on, exits (EOF too)
// Answers, one JSON object per line on stdout:
//   {"event":"ready","version":3,"orca":<pid>}
//   {"event":"pad","connected":true,"conn":<n>,"transport":"usb"|"bt","inLen":64,"outLen":48,"featLen":64}
//   {"event":"pad","connected":false,"message":".."}
//   {"event":"output","conn":<n>,"allowed":true,"firmware":"<hex>"}   output allowed on this connection
//   {"event":"output","conn":<n>,"allowed":false}   revoked (Bluetooth back in simple mode) until allowed again
//   {"event":"input","conn":<n>,"baseline":true|false,"hex":"<first 16 bytes>","foreground":"<hwnd>","orcaFront":true|false}
//   {"event":"report","hex":"<whole report>"}     (after dump)
//   {"event":"written","id":"<id>","ok":true|false,"uncertain":true,"bytes":<n>,"message":".."}
//                                                 (`uncertain` only when it may still have been applied)
//   {"event":"auto","what":"motors"|"light"|"quit","conn":<n>,"ok":true|false,"message":".."}   (the helper's own bound)
//   {"event":"late","conn":<n>,"message":".."}   an unsettled write reached the controller after all
//   {"event":"tapped","ok":true|false,"message":".."}
//   {"event":"error","message":".."}
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using Microsoft.Win32.SafeHandles;

static class Native {
  [StructLayout(LayoutKind.Sequential)]
  public struct HIDD_ATTRIBUTES { public int Size; public ushort VendorID; public ushort ProductID; public ushort VersionNumber; }

  [StructLayout(LayoutKind.Sequential)]
  public struct HIDP_CAPS {
    public ushort Usage, UsagePage, InputReportByteLength, OutputReportByteLength, FeatureReportByteLength;
    [MarshalAs(UnmanagedType.ByValArray, SizeConst = 17)] public ushort[] Reserved;
    public ushort NumberLinkCollectionNodes, NumberInputButtonCaps, NumberInputValueCaps, NumberInputDataIndices;
    public ushort NumberOutputButtonCaps, NumberOutputValueCaps, NumberOutputDataIndices;
    public ushort NumberFeatureButtonCaps, NumberFeatureValueCaps, NumberFeatureDataIndices;
  }

  [StructLayout(LayoutKind.Sequential)]
  public struct SP_DEVICE_INTERFACE_DATA { public int cbSize; public Guid InterfaceClassGuid; public int Flags; public IntPtr Reserved; }

  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public struct PROCESSENTRY32 {
    public uint dwSize, cntUsage, th32ProcessID; public IntPtr th32DefaultHeapID; public uint th32ModuleID, cntThreads, th32ParentProcessID;
    public int pcPriClassBase; public uint dwFlags; [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)] public string szExeFile;
  }

  [DllImport("hid.dll")] public static extern void HidD_GetHidGuid(out Guid guid);
  [DllImport("hid.dll", SetLastError = true)] public static extern bool HidD_GetAttributes(SafeFileHandle h, ref HIDD_ATTRIBUTES a);
  [DllImport("hid.dll", SetLastError = true)] public static extern bool HidD_GetPreparsedData(SafeFileHandle h, out IntPtr data);
  [DllImport("hid.dll")] public static extern bool HidD_FreePreparsedData(IntPtr data);
  [DllImport("hid.dll")] public static extern int HidP_GetCaps(IntPtr data, ref HIDP_CAPS caps);
  [DllImport("hid.dll", SetLastError = true)] public static extern bool HidD_GetFeature(SafeFileHandle h, byte[] buffer, int length);
  [DllImport("setupapi.dll", SetLastError = true)] public static extern IntPtr SetupDiGetClassDevs(ref Guid g, IntPtr enumerator, IntPtr parent, uint flags);
  [DllImport("setupapi.dll", SetLastError = true)] public static extern bool SetupDiEnumDeviceInterfaces(IntPtr set, IntPtr info, ref Guid g, uint index, ref SP_DEVICE_INTERFACE_DATA data);
  [DllImport("setupapi.dll", SetLastError = true, CharSet = CharSet.Unicode)] public static extern bool SetupDiGetDeviceInterfaceDetail(IntPtr set, ref SP_DEVICE_INTERFACE_DATA data, IntPtr detail, int size, out int required, IntPtr info);
  [DllImport("setupapi.dll")] public static extern bool SetupDiDestroyDeviceInfoList(IntPtr set);
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] public static extern SafeFileHandle CreateFile(string name, uint access, uint share, IntPtr security, uint disposition, uint flags, IntPtr template);
  [DllImport("kernel32.dll", SetLastError = true)] public static extern bool ReadFile(SafeFileHandle h, byte[] buffer, int count, out int read, IntPtr overlapped);
  [DllImport("kernel32.dll", SetLastError = true)] public static extern bool WriteFile(IntPtr h, IntPtr buffer, int count, IntPtr written, IntPtr overlapped);
  [DllImport("kernel32.dll", SetLastError = true)] public static extern bool GetOverlappedResult(IntPtr h, IntPtr overlapped, out int transferred, bool wait);
  [DllImport("kernel32.dll", SetLastError = true)] public static extern bool CancelIoEx(IntPtr h, IntPtr overlapped);
  [DllImport("kernel32.dll", SetLastError = true)] public static extern IntPtr CreateEvent(IntPtr security, bool manualReset, bool initialState, IntPtr name);
  [DllImport("kernel32.dll")] public static extern uint WaitForSingleObject(IntPtr h, uint ms);
  [DllImport("kernel32.dll", SetLastError = true)] public static extern IntPtr CreateToolhelp32Snapshot(uint flags, uint pid);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] public static extern bool Process32First(IntPtr snap, ref PROCESSENTRY32 e);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] public static extern bool Process32Next(IntPtr snap, ref PROCESSENTRY32 e);
  [DllImport("kernel32.dll")] public static extern bool CloseHandle(IntPtr h);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] public static extern short GetAsyncKeyState(int vk);
  [DllImport("user32.dll")] public static extern void keybd_event(byte vk, byte scan, uint flags, UIntPtr extra);

  public const uint GENERIC_READ = 0x80000000, GENERIC_WRITE = 0x40000000, SHARE_RW = 3, OPEN_EXISTING = 3;
  public const uint FILE_FLAG_OVERLAPPED = 0x40000000;
  public const uint DIGCF_PRESENT = 2, DIGCF_DEVICEINTERFACE = 0x10, TH32CS_SNAPPROCESS = 2;
  public const uint WAIT_OBJECT_0 = 0, INFINITE = 0xFFFFFFFF;
  public const int ERROR_IO_PENDING = 997;
}

/** The report formats, as pure functions (no device): what is accepted in, and out. */
static class Reports {
  public const int USB_IN = 64, BT_SIMPLE_IN = 10, BT_FULL_IN = 78;
  public const int USB_OUT = 48, BT_OUT = 78, COMMON = 47;
  public const byte FLAG0_COMPATIBLE = 0x01, FLAG0_HAPTICS = 0x02, FLAG1_LIGHT = 0x04, FLAG1_RELEASE = 0x08, FLAG2_RUMBLE2 = 0x04;

  static readonly uint[] table = MakeTable();
  static uint[] MakeTable() {
    var t = new uint[256];
    for (uint n = 0; n < 256; n++) {
      uint c = n;
      for (int k = 0; k < 8; k++) c = (c & 1) != 0 ? 0xEDB88320u ^ (c >> 1) : c >> 1;
      t[n] = c;
    }
    return t;
  }
  /** CRC-32 (zlib) of `seed` followed by the first `count` bytes of `data`. */
  public static uint Crc(byte seed, byte[] data, int count) {
    uint crc = 0xFFFFFFFFu;
    crc = table[(crc ^ seed) & 0xFF] ^ (crc >> 8);
    for (int i = 0; i < count; i++) crc = table[(crc ^ data[i]) & 0xFF] ^ (crc >> 8);
    return crc ^ 0xFFFFFFFFu;
  }
  static uint Le32(byte[] b, int at) { return (uint)(b[at] | (b[at + 1] << 8) | (b[at + 2] << 16) | (b[at + 3] << 24)); }

  /**
   * Where the three button bytes of an input report start, or -1 if it is not a report to use.
   * `full`: a valid Bluetooth full report. `badCrc`: a full report whose CRC does not match.
   */
  public static int Buttons(string transport, byte[] b, int n, out bool full, out bool badCrc) {
    full = false;
    badCrc = false;
    if (n < 1) return -1;
    if (transport == "usb") return b[0] == 0x01 && n >= USB_IN ? 8 : -1;
    if (b[0] == 0x01) return n >= BT_SIMPLE_IN ? 5 : -1;
    if (b[0] == 0x31 && n >= BT_FULL_IN) {
      if (Crc(0xA1, b, BT_FULL_IN - 4) != Le32(b, BT_FULL_IN - 4)) { badCrc = true; return -1; }
      full = true;
      return 9;
    }
    return -1;
  }

  /** Where the common block (flags, motors, lightbar) starts in an output report of this transport. */
  public static int Common(string transport) { return transport == "usb" ? 1 : 3; }

  /** Null if the worker's report is one of the few this helper writes; else why not. */
  public static string CheckOutput(string transport, byte[] r) {
    int c = Common(transport);
    if (transport == "usb") {
      if (r.Length != USB_OUT) return "a USB report has " + USB_OUT + " bytes, not " + r.Length;
      if (r[0] != 0x02) return "over USB only report 0x02 is written";
    } else {
      if (r.Length != BT_OUT) return "a Bluetooth report has " + BT_OUT + " bytes, not " + r.Length;
      if (r[0] != 0x31) return "over Bluetooth only report 0x31 is written";
      if ((r[1] & 0x0F) != 0 || r[2] != 0x10) return "bad Bluetooth header";
      for (int i = c + COMMON; i < BT_OUT - 4; i++) if (r[i] != 0) return "padding must be 0";
      if (Crc(0xA2, r, BT_OUT - 4) != Le32(r, BT_OUT - 4)) return "bad Bluetooth CRC";
    }
    for (int i = 0; i < COMMON; i++) {
      if (r[c + i] == 0 || i == 0 || i == 1 || i == 2 || i == 3 || i == 38 || i == 44 || i == 45 || i == 46) continue;
      return "byte " + (c + i) + " may not be set (only motors, lightbar and their flags)";
    }
    // Exactly the flag sets the plugin builds (src/pad.ts buildOutput), so every effect is tracked.
    byte f0 = r[c], f1 = r[c + 1], f2 = r[c + 38];
    bool noRumble = f0 == 0 && f2 == 0;
    bool rumble1 = f0 == (FLAG0_COMPATIBLE | FLAG0_HAPTICS) && f2 == 0;
    bool rumble2 = f0 == FLAG0_HAPTICS && f2 == FLAG2_RUMBLE2;
    if (!noRumble && !rumble1 && !rumble2) return "rumble flags must be 0x03, or 0x02 with vibration 2 (flag2 0x04)";
    if (noRumble && (r[c + 2] != 0 || r[c + 3] != 0)) return "motor values without their flags";
    if (f1 != 0 && f1 != FLAG1_LIGHT && f1 != FLAG1_RELEASE) return "lightbar flags must be colour (0x04) or release (0x08)";
    if (f1 != FLAG1_LIGHT && (r[c + 44] != 0 || r[c + 45] != 0 || r[c + 46] != 0)) return "a colour without its flag";
    if (noRumble && f1 == 0) return "the report changes nothing";
    return null;
  }

  /** The helper's own clean-up report: motors to 0 and/or the lightbar released. */
  public static byte[] Neutral(string transport, int seq, bool motors, byte rumbleFlag0, byte rumbleFlag2, bool light) {
    var r = new byte[transport == "usb" ? USB_OUT : BT_OUT];
    int c = Common(transport);
    if (transport == "usb") r[0] = 0x02;
    else { r[0] = 0x31; r[1] = (byte)((seq & 0x0F) << 4); r[2] = 0x10; }
    if (motors) { r[c] = rumbleFlag0; r[c + 38] = rumbleFlag2; }
    if (light) r[c + 1] = FLAG1_RELEASE;
    if (transport != "usb") {
      uint crc = Crc(0xA2, r, BT_OUT - 4);
      r[74] = (byte)crc; r[75] = (byte)(crc >> 8); r[76] = (byte)(crc >> 16); r[77] = (byte)(crc >> 24);
    }
    return r;
  }
}

class Pad {
  public int Conn;
  public string Path;
  public string Transport;
  public int InLen, OutLen, FeatLen;
  public SafeFileHandle Reader, Writer;
  /**
   * Output allowed: USB at once; Bluetooth while the last valid report of this connection was a
   * full one (a simple report revokes it).
   */
  public volatile bool Output;
  /** Feature report 0x20, read once per connection when output is first allowed. */
  public string Firmware;
  // What this helper may have left on, on this connection (after a confirmed or uncertain write).
  public bool Motors, Light;
  public byte RumbleFlag0 = Reports.FLAG0_COMPATIBLE | Reports.FLAG0_HAPTICS, RumbleFlag2;
  public int Seq;
  /** Bumped by every write that changes a channel's tracked state: older bound jobs are superseded. */
  public int MotorsGen, LightGen;
  /** When the helper's own bound of each channel is due (Program.Now). */
  public long MotorsDue, LightDue;
  /** Failed automatic stops of the current generation, retried a few times. */
  public int MotorsTries, LightTries;
  /** Bumped by each revoke: writes queued before it are dropped (no replay after simple -> full). */
  public int Mode;
  /** Writes of this connection that never settled (their reaper still waits). */
  public int Stuck;
}

/** A write. `Auto` ("motors", "light", "quit"): the helper's own, built when it executes. */
class Job { public string Id; public int Conn; public byte[] Data; public string Auto; public int Gen; public int Mode; }

static class Program {
  const ushort SONY = 0x054C;
  static readonly ushort[] Products = { 0x0CE6, 0x0DF2 }; // DualSense, DualSense Edge
  const string BT_HID = "00001124-0000-1000-8000-00805f9b34fb";
  const int MAX_LINE = 512, MAX_QUEUE = 8;
  const int VERSION = 3;
  /** A write gets WRITE_MS, then CANCEL_MS after CancelIoEx to settle; at most MAX_STUCK never settle. */
  const uint WRITE_MS = 1000, CANCEL_MS = 250;
  const int MAX_STUCK = 4;
  /**
   * On quit: queued writes still start for DRAIN_MS; unsettled writes get UNRESOLVED_MS to land;
   * the writer (and its clean-up, retried while time allows) gets QUIT_MS, inside the worker's 5 s.
   */
  const int DRAIN_MS = 500, UNRESOLVED_MS = 750, QUIT_MS = 4000;
  /** A failed automatic stop is tried again after AUTO_RETRY_MS, at most AUTO_RETRIES times per generation. */
  const int AUTO_RETRY_MS = 250, AUTO_RETRIES = 3;
  const int MOTORS_MAX_MS = 500, LIGHT_MAX_MS = 16 * 60 * 1000;
  /** Timers may fire a little early: a bound this close to its due time counts as due. */
  const int DUE_SLACK_MS = 50;
  const int DONE = 0, FAILED = 1, UNCERTAIN = 2;
  static readonly object outGate = new object();
  static readonly object padGate = new object();
  static readonly object jobGate = new object();
  static readonly Queue<Job> jobs = new Queue<Job>();
  static readonly Stopwatch clock = Stopwatch.StartNew();
  static bool stopping;
  static long stopAt;
  static Pad pad;
  static int conns;
  static int dumps;
  static int orca;
  static Timer motorsTimer, lightTimer;

  static long Now() { return clock.ElapsedMilliseconds; }
  static void Send(string json) { lock (outGate) { Console.Out.Write(json + "\n"); Console.Out.Flush(); } }
  static string Quote(string s) {
    var b = new StringBuilder("\"");
    foreach (char c in s ?? "") {
      if (c == '"' || c == '\\') b.Append('\\').Append(c);
      else if (c < 0x20) b.Append("\\u").Append(((int)c).ToString("x4"));
      else b.Append(c);
    }
    return b.Append('"').ToString();
  }
  static string Hex(byte[] data, int count) {
    var b = new StringBuilder(count * 2);
    for (int i = 0; i < count && i < data.Length; i++) b.Append(data[i].ToString("x2"));
    return b.ToString();
  }

  static int Main() {
    Console.OutputEncoding = new UTF8Encoding(false);
    orca = FindOrca();
    motorsTimer = new Timer(_ => Bound("motors"), null, Timeout.Infinite, Timeout.Infinite);
    lightTimer = new Timer(_ => Bound("light"), null, Timeout.Infinite, Timeout.Infinite);
    Send("{\"event\":\"ready\",\"version\":" + VERSION + ",\"orca\":" + orca + "}");
    var reader = new Thread(ReadLoop);
    reader.IsBackground = true;
    reader.Start();
    var writer = new Thread(WriteLoop);
    writer.IsBackground = true;
    writer.Start();
    var stdin = new BufferedStream(Console.OpenStandardInput());
    while (true) {
      bool tooLong;
      string line = ReadLine(stdin, out tooLong);
      if (line == null) break;
      if (tooLong) { Send("{\"event\":\"error\",\"message\":\"line too long: ignored\"}"); continue; }
      var f = line.Trim().Split(' ');
      try {
        if (f[0] == "quit") break;
        else if (f[0] == "write" && f.Length == 4) Enqueue(f[1], f[2], f[3]);
        else if (f[0] == "tap" && f.Length == 2) Tap(f[1]);
        else if (f[0] == "dump" && f.Length == 2) dumps = Math.Max(0, Math.Min(50, int.Parse(f[1])));
        else if (f[0].Length > 0) Send("{\"event\":\"error\",\"message\":" + Quote("unknown command " + f[0]) + "}");
      } catch (Exception e) {
        Send("{\"event\":\"error\",\"message\":" + Quote(e.Message) + "}");
      }
    }
    // Quit or the worker went away: the writer finishes what is queued (for DRAIN_MS), then undoes
    // what is left on; every write is bounded, so this ends well inside the worker's 5 s grace.
    lock (jobGate) { stopping = true; stopAt = Now(); Monitor.PulseAll(jobGate); }
    writer.Join(QUIT_MS);
    Close(null);
    return 0;
  }

  /** One command line, at most MAX_LINE characters; null at the end of input. */
  static string ReadLine(Stream s, out bool tooLong) {
    tooLong = false;
    var b = new StringBuilder();
    while (true) {
      int c = s.ReadByte();
      if (c < 0) return b.Length > 0 && !tooLong ? b.ToString() : null;
      if (c == '\n') return tooLong ? "" : b.ToString();
      if (tooLong) continue;
      if (b.Length >= MAX_LINE) { tooLong = true; b.Length = 0; continue; }
      if (c != '\r') b.Append((char)c);
    }
  }

  // ------------------------------------------------------------------ Orca's window

  /** Orca: the nearest ancestor process that has a main window (worker -> Orca). */
  static int FindOrca() {
    var parents = new Dictionary<uint, uint>();
    IntPtr snap = Native.CreateToolhelp32Snapshot(Native.TH32CS_SNAPPROCESS, 0);
    if (snap == IntPtr.Zero || snap == new IntPtr(-1)) return 0;
    try {
      var e = new Native.PROCESSENTRY32();
      e.dwSize = (uint)Marshal.SizeOf(typeof(Native.PROCESSENTRY32));
      if (Native.Process32First(snap, ref e)) {
        do { parents[e.th32ProcessID] = e.th32ParentProcessID; } while (Native.Process32Next(snap, ref e));
      }
    } finally { Native.CloseHandle(snap); }
    uint p = (uint)Process.GetCurrentProcess().Id;
    for (int i = 0; i < 6; i++) {
      uint parent;
      if (!parents.TryGetValue(p, out parent) || parent == 0) break;
      p = parent;
      try { if (Process.GetProcessById((int)p).MainWindowHandle != IntPtr.Zero) return (int)p; } catch { }
    }
    return 0;
  }

  // ------------------------------------------------------------------ devices

  static List<string> HidPaths() {
    var paths = new List<string>();
    Guid g;
    Native.HidD_GetHidGuid(out g);
    IntPtr set = Native.SetupDiGetClassDevs(ref g, IntPtr.Zero, IntPtr.Zero, Native.DIGCF_PRESENT | Native.DIGCF_DEVICEINTERFACE);
    if (set == new IntPtr(-1)) return paths;
    try {
      var data = new Native.SP_DEVICE_INTERFACE_DATA();
      data.cbSize = Marshal.SizeOf(typeof(Native.SP_DEVICE_INTERFACE_DATA));
      for (uint i = 0; Native.SetupDiEnumDeviceInterfaces(set, IntPtr.Zero, ref g, i, ref data); i++) {
        int required;
        Native.SetupDiGetDeviceInterfaceDetail(set, ref data, IntPtr.Zero, 0, out required, IntPtr.Zero);
        if (required <= 0) continue;
        IntPtr detail = Marshal.AllocHGlobal(required);
        try {
          Marshal.WriteInt32(detail, IntPtr.Size == 8 ? 8 : 6);
          if (Native.SetupDiGetDeviceInterfaceDetail(set, ref data, detail, required, out required, IntPtr.Zero))
            paths.Add(Marshal.PtrToStringUni(new IntPtr(detail.ToInt64() + 4)));
        } finally { Marshal.FreeHGlobal(detail); }
      }
    } finally { Native.SetupDiDestroyDeviceInfoList(set); }
    return paths;
  }

  /** The first DualSense this process can open (HidHide hides it from any program not on its list). */
  static Pad Open(out string why) {
    why = "no DualSense found (not connected, or hidden by HidHide from this program)";
    foreach (var path in HidPaths()) {
      var probe = Native.CreateFile(path, 0, Native.SHARE_RW, IntPtr.Zero, Native.OPEN_EXISTING, 0, IntPtr.Zero);
      if (probe.IsInvalid) continue;
      try {
        var a = new Native.HIDD_ATTRIBUTES();
        a.Size = Marshal.SizeOf(typeof(Native.HIDD_ATTRIBUTES));
        if (!Native.HidD_GetAttributes(probe, ref a) || a.VendorID != SONY || Array.IndexOf(Products, a.ProductID) < 0) continue;
        IntPtr pre;
        if (!Native.HidD_GetPreparsedData(probe, out pre)) continue;
        var caps = new Native.HIDP_CAPS();
        try { Native.HidP_GetCaps(pre, ref caps); } finally { Native.HidD_FreePreparsedData(pre); }
        if (caps.UsagePage != 0x01 || caps.InputReportByteLength == 0) continue;
        // Shared handles: DSX and games keep their own; nothing is opened exclusively. The reader is
        // synchronous (one thread reads); the writer is overlapped, so a stuck write can be cancelled.
        var r = Native.CreateFile(path, Native.GENERIC_READ, Native.SHARE_RW, IntPtr.Zero, Native.OPEN_EXISTING, 0, IntPtr.Zero);
        if (r.IsInvalid) { why = "the DualSense could not be opened for reading (error " + Marshal.GetLastWin32Error() + ")"; continue; }
        var w = Native.CreateFile(path, Native.GENERIC_READ | Native.GENERIC_WRITE, Native.SHARE_RW, IntPtr.Zero, Native.OPEN_EXISTING, Native.FILE_FLAG_OVERLAPPED, IntPtr.Zero);
        var p = new Pad();
        p.Path = path;
        p.Transport = path.ToLowerInvariant().Contains(BT_HID) || caps.InputReportByteLength > 64 ? "bt" : "usb";
        p.InLen = caps.InputReportByteLength;
        p.OutLen = caps.OutputReportByteLength;
        p.FeatLen = caps.FeatureReportByteLength;
        p.Reader = r;
        p.Writer = w.IsInvalid ? null : w;
        return p;
      } finally { probe.Dispose(); }
    }
    return null;
  }

  /** Feature report 0x20 (firmware information), read on the reader's handle: the worker decodes it. */
  static string Firmware(Pad p) {
    if (p.FeatLen < 2) return "";
    var buf = new byte[p.FeatLen];
    buf[0] = 0x20;
    try { return Native.HidD_GetFeature(p.Reader, buf, buf.Length) ? Hex(buf, buf.Length) : ""; } catch { return ""; }
  }

  /** Closes the pad's handles (only `which`, or whichever is current when null). */
  static void Close(Pad which) {
    lock (padGate) {
      if (pad == null || (which != null && pad != which)) return;
      try { pad.Reader.Dispose(); } catch { }
      // A write in progress holds its own reference: the handle really closes when it ends.
      try { if (pad.Writer != null) pad.Writer.Dispose(); } catch { }
      motorsTimer.Change(Timeout.Infinite, Timeout.Infinite);
      lightTimer.Change(Timeout.Infinite, Timeout.Infinite);
      pad = null;
    }
  }

  // ------------------------------------------------------------------ input

  static void ReadLoop() {
    bool announced = false;
    string lastWhy = null;
    while (true) {
      string why;
      var p = Open(out why);
      if (p == null) {
        if (announced || why != lastWhy) Send("{\"event\":\"pad\",\"connected\":false,\"message\":" + Quote(why) + "}");
        announced = false;
        lastWhy = why;
        Thread.Sleep(3000);
        continue;
      }
      lock (padGate) { p.Conn = ++conns; pad = p; }
      announced = true;
      lastWhy = null;
      Send("{\"event\":\"pad\",\"connected\":true,\"conn\":" + p.Conn + ",\"transport\":\"" + p.Transport + "\",\"inLen\":" + p.InLen + ",\"outLen\":" + p.OutLen + ",\"featLen\":" + p.FeatLen + "}");
      if (p.Transport == "usb") AllowOutput(p);
      var buf = new byte[p.InLen];
      byte[] last = null;
      int badCrc = 0;
      while (true) {
        int n;
        if (!Native.ReadFile(p.Reader, buf, buf.Length, out n, IntPtr.Zero) || n == 0) break;
        if (dumps > 0) { dumps--; Send("{\"event\":\"report\",\"hex\":\"" + Hex(buf, n) + "\"}"); }
        bool full, crcFailed;
        int at = Reports.Buttons(p.Transport, buf, n, out full, out crcFailed);
        if (crcFailed && ++badCrc == 20) Send("{\"event\":\"error\",\"message\":\"Bluetooth full reports keep failing their CRC check: they are ignored\"}");
        if (at < 0) continue;
        if (full && !p.Output) AllowOutput(p);
        else if (!full && p.Transport == "bt" && buf[0] == 0x01 && p.Output) RevokeOutput(p);
        // Bluetooth simple reports count in the high bits of the third byte: mask them out.
        byte third = (byte)(buf[0] == 0x01 && p.Transport == "bt" ? buf[at + 2] & 0x03 : buf[at + 2]);
        var now = new byte[] { buf[at], buf[at + 1], third };
        if (last != null && now[0] == last[0] && now[1] == last[1] && now[2] == last[2]) continue;
        bool baseline = last == null; // the state at connect time: buttons already held are not presses
        last = now;
        IntPtr fg = Native.GetForegroundWindow();
        uint pid;
        Native.GetWindowThreadProcessId(fg, out pid);
        bool orcaFront = orca != 0 && pid == (uint)orca;
        int count = Math.Min(n, 16);
        if (buf[0] == 0x01 && p.Transport == "bt") count = Reports.BT_SIMPLE_IN;
        Send("{\"event\":\"input\",\"conn\":" + p.Conn + ",\"baseline\":" + (baseline ? "true" : "false") + ",\"hex\":\"" + Hex(buf, count) + "\",\"foreground\":\"" + fg.ToInt64() + "\",\"orcaFront\":" + (orcaFront ? "true" : "false") + "}");
      }
      Close(p);
    }
  }

  /**
   * From now on this connection may be written (and, over Bluetooth, its firmware read). A bound
   * that came due while output was revoked runs now.
   */
  static void AllowOutput(Pad p) {
    if (p.Firmware == null) p.Firmware = Firmware(p);
    lock (padGate) {
      p.Output = true;
      if (pad == p) {
        long now = Now();
        if (p.Motors) motorsTimer.Change(Math.Max(0, p.MotorsDue - now), Timeout.Infinite);
        if (p.Light) lightTimer.Change(Math.Max(0, p.LightDue - now), Timeout.Infinite);
      }
    }
    Send("{\"event\":\"output\",\"conn\":" + p.Conn + ",\"allowed\":true,\"firmware\":\"" + p.Firmware + "\"}");
  }

  /** A Bluetooth controller back in simple mode: no writes until a full report is seen again. */
  static void RevokeOutput(Pad p) {
    // Under the same lock as the last check before WriteFile: a write is either refused or was
    // already submitted; and everything queued before is fenced off by the new mode.
    lock (padGate) { p.Output = false; p.Mode++; }
    Send("{\"event\":\"output\",\"conn\":" + p.Conn + ",\"allowed\":false}");
  }

  // ------------------------------------------------------------------ output

  static void Written(string id, bool ok, int bytes, string message, bool uncertain = false) {
    Send("{\"event\":\"written\",\"id\":" + Quote(id) + ",\"ok\":" + (ok ? "true" : "false") + (uncertain ? ",\"uncertain\":true" : "") + (ok ? ",\"bytes\":" + bytes : "") + (message == null ? "" : ",\"message\":" + Quote(message)) + "}");
  }

  static void Enqueue(string id, string connText, string hex) {
    if (id.Length == 0 || id.Length > 16) throw new ArgumentException("bad write id");
    foreach (char ch in id) if (!char.IsLetterOrDigit(ch)) throw new ArgumentException("bad write id");
    int conn;
    if (!int.TryParse(connText, out conn)) { Written(id, false, 0, "bad connection number"); return; }
    if (hex.Length % 2 != 0 || hex.Length > Reports.BT_OUT * 2) { Written(id, false, 0, "bad report"); return; }
    var data = new byte[hex.Length / 2];
    for (int i = 0; i < data.Length; i++) {
      int v;
      if (!int.TryParse(hex.Substring(i * 2, 2), System.Globalization.NumberStyles.AllowHexSpecifier, null, out v)) { Written(id, false, 0, "bad report"); return; }
      data[i] = (byte)v;
    }
    Pad p;
    int mode;
    lock (padGate) { p = pad; mode = p == null ? 0 : p.Mode; }
    if (p == null) { Written(id, false, 0, "no DualSense"); return; }
    string bad = Reports.CheckOutput(p.Transport, data);
    if (bad != null) { Written(id, false, 0, bad); return; }
    lock (jobGate) {
      if (stopping) { Written(id, false, 0, "quitting"); return; }
      if (jobs.Count >= MAX_QUEUE) { Written(id, false, 0, "too many writes waiting"); return; }
      jobs.Enqueue(new Job { Id = id, Conn = conn, Data = data, Mode = mode });
      Monitor.Pulse(jobGate);
    }
  }

  /** The write thread: queued writes in order; on quit, what is queued (for DRAIN_MS), then the clean-up. */
  static void WriteLoop() {
    while (true) {
      Job job;
      bool late;
      lock (jobGate) {
        while (jobs.Count == 0 && !stopping) Monitor.Wait(jobGate);
        if (jobs.Count == 0) break;
        job = jobs.Dequeue();
        late = stopping && Now() - stopAt > DRAIN_MS;
      }
      if (!late) Execute(job);
      else if (job.Auto == null) Written(job.Id, false, 0, "quitting");
      // A late bound is skipped: the clean-up below covers whatever is still on.
    }
    Cleanup();
  }

  /**
   * Writes one checked report to the connection it was meant for; answers `written` or `auto`.
   * The helper's own jobs are built here, from the state at this moment, and skipped silently when
   * a newer write, another connection or a confirmed stop has superseded them (then -1); else the
   * outcome. A failed automatic stop is re-armed for the same generation, a few times.
   */
  static int Execute(Job job) {
    Pad p;
    SafeFileHandle h = null;
    bool added = false;
    string why = null;
    int mode = 0;
    lock (padGate) {
      p = pad;
      if (job.Auto == "motors" || job.Auto == "light") {
        bool motors = job.Auto == "motors";
        if (p == null || p.Conn != job.Conn || !p.Output) return -1;
        if ((motors ? p.MotorsGen : p.LightGen) != job.Gen) return -1;
        if (!(motors ? p.Motors : p.Light)) return -1;
        if (Now() + DUE_SLACK_MS < (motors ? p.MotorsDue : p.LightDue)) return -1;
        job.Data = Reports.Neutral(p.Transport, p.Seq + 1, motors, p.RumbleFlag0, p.RumbleFlag2, !motors);
      } else if (job.Auto == "quit") {
        if (p == null || p.Conn != job.Conn || !p.Output || (!p.Motors && !p.Light)) return -1;
        job.Data = Reports.Neutral(p.Transport, p.Seq + 1, p.Motors, p.RumbleFlag0, p.RumbleFlag2, p.Light);
      }
      if (p == null || p.Writer == null) why = "no DualSense";
      else if (p.Conn != job.Conn) why = "written for an earlier connection: dropped";
      else if (!p.Output) why = "Bluetooth controller in simple mode: the plugin only reads";
      else if (job.Auto == null && job.Mode != p.Mode) why = "queued before the controller went back to simple mode: dropped";
      else if (Reports.CheckOutput(p.Transport, job.Data) != null) why = "not a report of this connection";
      else if (p.OutLen < job.Data.Length) why = "the controller takes output reports of " + p.OutLen + " bytes";
      // Clean-up writes (the helper's own) always get their chance; the plugin's stop at the cap.
      else if (job.Auto == null && Thread.VolatileRead(ref p.Stuck) >= MAX_STUCK) why = "the controller has stopped taking writes (earlier ones never finished)";
      else {
        mode = p.Mode;
        h = p.Writer;
        try { h.DangerousAddRef(ref added); } catch (ObjectDisposedException) { why = "no DualSense"; }
        if (why == null && !added) why = "no DualSense";
      }
    }
    int bytes = 0, outcome = FAILED;
    if (why == null) {
      var report = new byte[Math.Max(p.OutLen, job.Data.Length)];
      Array.Copy(job.Data, report, job.Data.Length);
      outcome = WriteReport(p, h, report, job.Data, mode, out bytes, out why);
      if (outcome != FAILED) Track(p, job.Data, outcome == DONE);
    }
    bool ok = outcome == DONE;
    if (job.Auto != null) Send("{\"event\":\"auto\",\"what\":\"" + job.Auto + "\",\"conn\":" + job.Conn + ",\"ok\":" + (ok ? "true" : "false") + (outcome == UNCERTAIN ? ",\"uncertain\":true" : "") + (why == null ? "" : ",\"message\":" + Quote(why)) + "}");
    else Written(job.Id, ok, bytes, why, outcome == UNCERTAIN);
    if (!ok && p != null && (job.Auto == "motors" || job.Auto == "light")) RetryBound(p, job.Auto, job.Gen);
    return outcome;
  }

  /** A failed automatic stop: tried again soon, while nothing newer happened on that channel. */
  static void RetryBound(Pad p, string what, int gen) {
    lock (padGate) {
      if (pad != p) return;
      bool motors = what == "motors";
      if ((motors ? p.MotorsGen : p.LightGen) != gen || !(motors ? p.Motors : p.Light)) return;
      int tries = motors ? ++p.MotorsTries : ++p.LightTries;
      if (tries > AUTO_RETRIES) return;
      (motors ? motorsTimer : lightTimer).Change(AUTO_RETRY_MS, Timeout.Infinite);
    }
  }

  /**
   * One overlapped write with a time limit. `sh` comes with a reference added by the caller; this
   * releases it. DONE: every byte written. FAILED: nothing reached the controller. UNCERTAIN: timed
   * out, cancelled or partial, so it may have been applied. The OVERLAPPED block, the buffer and the
   * event are freed only once the system is done with them: a write that does not settle after
   * cancelling is handed to a reaper thread that frees them when it completes.
   */
  static int WriteReport(Pad p, SafeFileHandle sh, byte[] report, byte[] data, int mode, out int bytes, out string why) {
    bytes = 0;
    why = null;
    IntPtr h = sh.DangerousGetHandle();
    int evAt = 2 * IntPtr.Size + 8, size = evAt + IntPtr.Size;
    IntPtr ov = Marshal.AllocHGlobal(size), buf = Marshal.AllocHGlobal(report.Length);
    IntPtr ev = Native.CreateEvent(IntPtr.Zero, true, false, IntPtr.Zero);
    bool owned = true;
    try {
      if (ev == IntPtr.Zero) { why = "could not create an event"; return FAILED; }
      for (int i = 0; i < size; i++) Marshal.WriteByte(ov, i, 0);
      Marshal.WriteIntPtr(ov, evAt, ev);
      Marshal.Copy(report, 0, buf, report.Length);
      // Checked again at the last moment, under the lock a revoke takes: the overlapped WriteFile
      // only submits the report, so holding it here is short.
      bool submitted;
      int error = 0;
      lock (padGate) {
        if (!p.Output || p.Mode != mode) { why = "Bluetooth controller back in simple mode: not written"; return FAILED; }
        submitted = Native.WriteFile(h, buf, report.Length, IntPtr.Zero, ov);
        if (!submitted) error = Marshal.GetLastWin32Error();
      }
      if (!submitted && error != Native.ERROR_IO_PENDING) { why = "WriteFile error " + error; return FAILED; }
      int n;
      if (Native.WaitForSingleObject(ev, WRITE_MS) == Native.WAIT_OBJECT_0) {
        if (!Native.GetOverlappedResult(h, ov, out n, false)) { why = "write failed (error " + Marshal.GetLastWin32Error() + ")"; return FAILED; }
        bytes = n;
        if (n == report.Length) return DONE;
        why = "only " + n + " of " + report.Length + " bytes were written";
        return UNCERTAIN;
      }
      Native.CancelIoEx(h, ov);
      if (Native.WaitForSingleObject(ev, CANCEL_MS) == Native.WAIT_OBJECT_0) {
        // It may have completed while being cancelled: then it was written after all.
        if (Native.GetOverlappedResult(h, ov, out n, false) && n == report.Length) { bytes = n; return DONE; }
        why = "the controller did not take the report within " + WRITE_MS + " ms: cancelled, it may still have been applied";
        return UNCERTAIN;
      }
      owned = false;
      Reap(p, data, report.Length, ov, buf, ev);
      why = "the controller did not take the report within " + WRITE_MS + " ms and the write did not cancel: it may still be applied";
      return UNCERTAIN;
    } finally {
      if (owned) {
        Marshal.FreeHGlobal(ov);
        Marshal.FreeHGlobal(buf);
        if (ev != IntPtr.Zero) Native.CloseHandle(ev);
      }
      // The handle reference goes back now: closing the handle (disconnect or exit) also cancels a
      // write that is still pending, while its memory stays with the reaper.
      sh.DangerousRelease();
    }
  }

  /**
   * Waits for a write that never settled. When it completes, its outcome is read from the OVERLAPPED
   * block (Internal = NTSTATUS, InternalHigh = bytes; the handle may be closed by then): if it
   * landed, what it turned on counts as on again (bounds re-armed) and `late` is reported. Then its
   * memory is freed.
   */
  static void Reap(Pad p, byte[] data, int length, IntPtr ov, IntPtr buf, IntPtr ev) {
    Interlocked.Increment(ref p.Stuck);
    var t = new Thread(() => {
      Native.WaitForSingleObject(ev, Native.INFINITE);
      bool landed = Marshal.ReadIntPtr(ov, 0) == IntPtr.Zero && Marshal.ReadIntPtr(ov, IntPtr.Size).ToInt64() == length;
      Marshal.FreeHGlobal(ov);
      Marshal.FreeHGlobal(buf);
      Native.CloseHandle(ev);
      if (landed) {
        Track(p, data, false);
        Send("{\"event\":\"late\",\"conn\":" + p.Conn + ",\"message\":\"a write that had timed out reached the controller late\"}");
      }
      Interlocked.Decrement(ref p.Stuck);
    });
    t.IsBackground = true;
    t.Start();
  }

  /**
   * After a write that may have reached the controller: what this helper may have left on, and its
   * own time limit for it. A confirmed write sets the state; an uncertain one only adds what it
   * turned on (a stop that may not have happened does not count as stopped).
   */
  static void Track(Pad p, byte[] r, bool certain) {
    int c = Reports.Common(p.Transport);
    lock (padGate) {
      if (pad != p) return;
      if (p.Transport != "usb") p.Seq = r[1] >> 4;
      if (r[c] != 0) {
        bool on = r[c + 2] != 0 || r[c + 3] != 0;
        if (on) {
          p.Motors = true;
          p.MotorsGen++;
          p.MotorsTries = 0;
          p.RumbleFlag0 = r[c];
          p.RumbleFlag2 = (byte)(r[c + 38] & Reports.FLAG2_RUMBLE2);
          p.MotorsDue = Now() + MOTORS_MAX_MS;
          motorsTimer.Change(MOTORS_MAX_MS, Timeout.Infinite);
        } else if (certain) {
          p.Motors = false;
          p.MotorsGen++;
          p.MotorsTries = 0;
          motorsTimer.Change(Timeout.Infinite, Timeout.Infinite);
        }
      }
      if (r[c + 1] == Reports.FLAG1_LIGHT) {
        p.Light = true;
        p.LightGen++;
        p.LightTries = 0;
        p.LightDue = Now() + LIGHT_MAX_MS;
        lightTimer.Change(LIGHT_MAX_MS, Timeout.Infinite);
      } else if (r[c + 1] == Reports.FLAG1_RELEASE && certain) {
        p.Light = false;
        p.LightGen++;
        p.LightTries = 0;
        lightTimer.Change(Timeout.Infinite, Timeout.Infinite);
      }
    }
  }

  /**
   * The helper's own limit: motors (or a colour) this helper left on for too long are turned off.
   * Only the connection and generation are recorded here; Execute decides when it runs.
   */
  static void Bound(string what) {
    Job job;
    lock (padGate) {
      var p = pad;
      if (p == null || !p.Output || (what == "motors" ? !p.Motors : !p.Light)) return;
      job = new Job { Id = "auto", Conn = p.Conn, Auto = what, Gen = what == "motors" ? p.MotorsGen : p.LightGen };
    }
    lock (jobGate) {
      if (stopping) return;
      jobs.Enqueue(job);
      Monitor.Pulse(jobGate);
    }
  }

  /**
   * On the way out: motors to 0 and the lightbar released, only if this helper left them on. Writes
   * that never settled get UNRESOLVED_MS to land first (one that lands counts as on); a failed
   * clean-up is tried again while the quit budget allows; and if some write is still unresolved at
   * the end, that is reported instead of claiming the controller is neutral.
   */
  static void Cleanup() {
    Pad p;
    lock (padGate) { p = pad; }
    if (p == null) return;
    long until = Now() + UNRESOLVED_MS;
    while (Thread.VolatileRead(ref p.Stuck) > 0 && Now() < until) Thread.Sleep(25);
    for (int attempt = 0; attempt < 3; attempt++) {
      int outcome = Execute(new Job { Id = "quit", Conn = p.Conn, Auto = "quit" });
      if (outcome != FAILED && outcome != UNCERTAIN) break;
      if (Now() - stopAt > QUIT_MS - (WRITE_MS + CANCEL_MS) - 250) break;
      Thread.Sleep(100);
    }
    int left = Thread.VolatileRead(ref p.Stuck);
    if (left > 0) Send("{\"event\":\"auto\",\"what\":\"quit\",\"conn\":" + p.Conn + ",\"ok\":false,\"message\":\"" + left + " earlier write(s) never finished: the controller may still change after this helper exits\"}");
  }

  /** One key, only F13-F24: the touchpad reaches the plugin's open key the way DSX's mapping does. */
  static void Tap(string vkText) {
    int vk;
    if (!int.TryParse(vkText, System.Globalization.NumberStyles.AllowHexSpecifier, null, out vk) || vk < 0x7C || vk > 0x87) {
      Send("{\"event\":\"tapped\",\"ok\":false,\"message\":\"only F13-F24 may be tapped\"}");
      return;
    }
    // A held Shift, Ctrl, Alt or Win would turn the key into another shortcut: skip it, and never
    // release the person's keys.
    foreach (int m in new[] { 0x10, 0x11, 0x12, 0x5B, 0x5C }) {
      if ((Native.GetAsyncKeyState(m) & 0x8000) != 0) {
        Send("{\"event\":\"tapped\",\"ok\":false,\"message\":\"a modifier key is held: the key was not pressed\"}");
        return;
      }
    }
    Native.keybd_event((byte)vk, 0, 0, UIntPtr.Zero);
    Native.keybd_event((byte)vk, 0, 2, UIntPtr.Zero);
    Send("{\"event\":\"tapped\",\"ok\":true}");
  }
}
