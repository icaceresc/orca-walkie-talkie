// The Windows PowerShell 5.1 helper src/hotkey.ts starts (passed with -EncodedCommand): it owns
// the plugin's keys, Windows-wide (RegisterHotKey), all F13-F19 with no modifier, because on
// layouts such as English International Ctrl+Alt is AltGr and Ctrl+Alt chords type characters
// (ç, þ, ø). F13 opens/closes; F14 previous bot, F15 next bot, F16 talk, F17 send, F18 listen/stop, F19 cancel
// (the worker runs those only while Orca is in front). A registered key never reaches the window
// in front, so nothing is typed. If another program owns F13, open/close takes the first free key
// of F20-F24. The only key it sends is Win+H (Windows voice typing), on the worker's `dictate`
// command, and only if Orca's window is in front at that moment (checked right before the keys).
// Commands, one per line on stdin:
//   front <id> <hwnd>    brings that window to the front (0 = Orca's window)
//   dictate <id>         presses Win+H if Orca is in front ({"event":"done","focused":true|false})
//   capture <id> <hwnd> <png>  saves a picture of the monitor that window is on (0 = the one in front) as a PNG
//                        at half size; answers {"event":"done","bounds":{"x":..,"y":..,"w":..,"h":..}}
//   place <id> <marker>  puts the visible window whose title contains <marker> on top of everything and
//                        in front, and answers {"event":"done","focused":true|false}
// Answers, one JSON object per line on stdout:
//   {"event":"ready","registered":true|false,"keys":{"open":"F13",..},"missing":[..],"message":..}
//   {"event":"hotkey","action":"open"|"previousBot"|..,"foreground":"<hwnd>","orcaFront":true|false}
//   {"event":"stopped"}   the hotkey thread ended (the helper should be restarted)
//   {"id":..,"event":"done","focused":true|false}  /  {"id":..,"event":"error","message":..}
// Orca's window is the main window of the nearest ancestor process that has one (the helper's
// parent is the plugin worker, whose parent is Orca). It exits when stdin closes, which also
// releases the keys.
export const HOTKEY_SCRIPT = String.raw`$ErrorActionPreference = 'Stop'
$utf8 = New-Object System.Text.UTF8Encoding($false)
[Console]::OutputEncoding = $utf8
Add-Type -TypeDefinition @'
using System;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Imaging;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

public static class WalkieHotkey {
  [DllImport("user32.dll", SetLastError = true)] static extern bool RegisterHotKey(IntPtr hWnd, int id, uint mods, uint vk);
  [DllImport("user32.dll")] static extern bool UnregisterHotKey(IntPtr hWnd, int id);
  [DllImport("user32.dll")] static extern int GetMessage(out MSG msg, IntPtr hWnd, uint min, uint max);
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] static extern bool ShowWindowAsync(IntPtr hWnd, int cmd);
  [DllImport("user32.dll")] static extern bool IsIconic(IntPtr hWnd);
  [DllImport("user32.dll")] static extern bool IsWindow(IntPtr hWnd);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
  [DllImport("user32.dll")] static extern void keybd_event(byte vk, byte scan, uint flags, UIntPtr extra);
  [DllImport("user32.dll")] static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] static extern IntPtr MonitorFromWindow(IntPtr hWnd, uint flags);
  [DllImport("user32.dll")] static extern IntPtr MonitorFromPoint(POINT pt, uint flags);
  [DllImport("user32.dll")] static extern bool GetMonitorInfo(IntPtr hMon, ref MONITORINFO info);
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc proc, IntPtr lParam);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr hWnd, StringBuilder text, int max);
  [DllImport("user32.dll")] static extern bool SetWindowPos(IntPtr hWnd, IntPtr after, int x, int y, int cx, int cy, uint flags);
  public delegate bool EnumProc(IntPtr hWnd, IntPtr lParam);
  [StructLayout(LayoutKind.Sequential)] public struct POINT { public int x; public int y; }
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int left; public int top; public int right; public int bottom; }
  [StructLayout(LayoutKind.Sequential)] public struct MONITORINFO { public int size; public RECT monitor; public RECT work; public uint flags; }
  [StructLayout(LayoutKind.Sequential)] public struct MSG { public IntPtr hwnd; public uint message; public IntPtr wParam; public IntPtr lParam; public uint time; public int x; public int y; }

  const uint MOD_NOREPEAT = 0x4000, VK_F13 = 0x7C, WM_HOTKEY = 0x312;
  /** Hotkey id i + 1 is Actions[i] on F13 + i. */
  public static readonly string[] Actions = { "open", "previousBot", "nextBot", "talk", "send", "listen", "cancel" };
  static readonly object gate = new object();
  public static string Registration = null;
  /** JSON object action -> key name, and JSON array of actions with no key. */
  public static string Keys = "{}";
  public static string Missing = "[]";
  public static int Orca = 0;

  public static void Write(string line) { lock (gate) { Console.Out.WriteLine(line); Console.Out.Flush(); } }

  static string Name(uint vk) { return "F" + (vk - VK_F13 + 13); }

  /** Registers the keys on a background thread that pumps its messages; returns once it knows. */
  public static void Start() {
    var known = new ManualResetEvent(false);
    var t = new Thread(() => {
      int n = Actions.Length;
      var key = new uint[n];
      int error = 0;
      // Retried for 3 s: a reloading worker's old helper may still hold them.
      for (int i = 0; i < 15; i++) {
        bool all = true;
        for (int j = 0; j < n; j++) {
          if (key[j] != 0) continue;
          uint vk = VK_F13 + (uint)j;
          if (RegisterHotKey(IntPtr.Zero, j + 1, MOD_NOREPEAT, vk)) key[j] = vk;
          else { error = Marshal.GetLastWin32Error(); all = false; }
        }
        if (all) break;
        Thread.Sleep(200);
      }
      for (uint vk = VK_F13 + 7; vk <= VK_F13 + 11 && key[0] == 0; vk++) {
        if (RegisterHotKey(IntPtr.Zero, 1, MOD_NOREPEAT, vk)) key[0] = vk;
      }
      var keys = new System.Collections.Generic.List<string>();
      var missing = new System.Collections.Generic.List<string>();
      for (int j = 0; j < n; j++) {
        if (key[j] != 0) keys.Add("\"" + Actions[j] + "\":\"" + Name(key[j]) + "\"");
        else missing.Add("\"" + Actions[j] + "\"");
      }
      Keys = "{" + string.Join(",", keys) + "}";
      Missing = "[" + string.Join(",", missing) + "]";
      bool any = keys.Count > 0;
      Registration = missing.Count == 0 ? "" : ("RegisterHotKey failed (" + error + "): another program owns some of F13-F24");
      known.Set();
      if (!any) return;
      MSG msg;
      while (GetMessage(out msg, IntPtr.Zero, 0, 0) > 0) {
        if (msg.message != WM_HOTKEY) continue;
        int id = msg.wParam.ToInt32();
        if (id < 1 || id > n) continue;
        IntPtr fg = GetForegroundWindow();
        // Windows may still name a window that was just minimized: nothing is in front then.
        if (IsIconic(fg)) fg = IntPtr.Zero;
        uint pid;
        GetWindowThreadProcessId(fg, out pid);
        bool orcaFront = Orca != 0 && pid == (uint)Orca;
        Write("{\"event\":\"hotkey\",\"action\":\"" + Actions[id - 1] + "\",\"foreground\":\"" + fg.ToInt64() + "\",\"orcaFront\":" + (orcaFront ? "true" : "false") + "}");
      }
      for (int j = 0; j < n; j++) if (key[j] != 0) UnregisterHotKey(IntPtr.Zero, j + 1);
      Write("{\"event\":\"stopped\"}");
    });
    t.IsBackground = true;
    t.Start();
    known.WaitOne();
  }

  /** Win+H (voice typing on or off), only while a window of Orca's process is in front. */
  public static bool Dictate() {
    if (Orca == 0) return false;
    uint pid;
    GetWindowThreadProcessId(GetForegroundWindow(), out pid);
    if (pid != (uint)Orca) return false;
    const byte LWIN = 0x5B, H = 0x48; const uint UP = 2;
    keybd_event(LWIN, 0, 0, UIntPtr.Zero);
    keybd_event(H, 0, 0, UIntPtr.Zero);
    keybd_event(H, 0, UP, UIntPtr.Zero);
    keybd_event(LWIN, 0, UP, UIntPtr.Zero);
    return true;
  }

  /** Pixels, not scaled units: the monitor's real size is what the picture and the window need. */
  public static void DpiAware() { try { SetProcessDPIAware(); } catch { } }

  /** Saves a half-size PNG of the monitor hWnd is on (0: the window in front); returns its bounds as JSON. */
  public static string Capture(IntPtr hWnd, string path) {
    if (hWnd == IntPtr.Zero) hWnd = GetForegroundWindow();
    IntPtr mon;
    if (hWnd != IntPtr.Zero && IsWindow(hWnd)) mon = MonitorFromWindow(hWnd, 2);
    else { POINT origin; origin.x = 0; origin.y = 0; mon = MonitorFromPoint(origin, 1); }
    MONITORINFO info = new MONITORINFO();
    info.size = Marshal.SizeOf(typeof(MONITORINFO));
    if (!GetMonitorInfo(mon, ref info)) throw new Exception("the monitor could not be read");
    int x = info.monitor.left, y = info.monitor.top, w = info.monitor.right - x, h = info.monitor.bottom - y;
    if (w < 64 || h < 64) throw new Exception("the monitor has no size");
    using (Bitmap full = new Bitmap(w, h, PixelFormat.Format32bppRgb)) {
      using (Graphics g = Graphics.FromImage(full)) g.CopyFromScreen(x, y, 0, 0, new Size(w, h));
      using (Bitmap half = new Bitmap(w / 2, h / 2, PixelFormat.Format32bppRgb)) {
        using (Graphics g = Graphics.FromImage(half)) {
          g.InterpolationMode = System.Drawing.Drawing2D.InterpolationMode.HighQualityBilinear;
          g.DrawImage(full, 0, 0, w / 2, h / 2);
        }
        half.Save(path, ImageFormat.Png);
      }
    }
    return "{\"x\":" + x + ",\"y\":" + y + ",\"w\":" + w + ",\"h\":" + h + "}";
  }

  /** The first visible top-level window whose title contains the marker. */
  public static IntPtr FindByTitle(string marker) {
    IntPtr found = IntPtr.Zero;
    EnumWindows((hWnd, l) => {
      if (!IsWindowVisible(hWnd)) return true;
      StringBuilder text = new StringBuilder(256);
      GetWindowText(hWnd, text, 256);
      if (text.ToString().Contains(marker)) { found = hWnd; return false; }
      return true;
    }, IntPtr.Zero);
    return found;
  }

  /** Puts a window on top of every other and in front. HWND_TOPMOST = -1; SWP_NOMOVE | SWP_NOSIZE | SWP_SHOWWINDOW. */
  public static bool Top(IntPtr hWnd) {
    if (hWnd == IntPtr.Zero || !IsWindow(hWnd)) return false;
    SetWindowPos(hWnd, new IntPtr(-1), 0, 0, 0, 0, 0x0001 | 0x0002 | 0x0040);
    return Front(hWnd);
  }

  public static IntPtr OrcaWindow() {
    if (Orca == 0) return IntPtr.Zero;
    try { return Process.GetProcessById(Orca).MainWindowHandle; } catch { return IntPtr.Zero; }
  }

  /**
   * Brings a window forward; the hotkey that just fired lets this process do it. Never attaches
   * input queues (a hung window could block this thread); activation is asynchronous, so the
   * result is confirmed by polling for up to 500 ms.
   */
  public static bool Front(IntPtr hWnd) {
    if (hWnd == IntPtr.Zero || !IsWindow(hWnd)) return false;
    if (IsIconic(hWnd)) ShowWindowAsync(hWnd, 9);
    SetForegroundWindow(hWnd);
    for (int i = 0; i < 10; i++) {
      if (GetForegroundWindow() == hWnd) return true;
      Thread.Sleep(50);
    }
    return false;
  }
}
'@ -ReferencedAssemblies System.Drawing

function Send-Line($obj) { [WalkieHotkey]::Write(($obj | ConvertTo-Json -Compress)) }

# Orca: the nearest ancestor process with a main window.
$p = $PID
for ($i = 0; $i -lt 6 -and $p; $i++) {
  $row = Get-CimInstance Win32_Process -Filter "ProcessId=$p"
  if (-not $row) { break }
  $p = [int]$row.ParentProcessId
  $proc = Get-Process -Id $p -ErrorAction SilentlyContinue
  if ($proc -and $proc.MainWindowHandle -ne 0) { [WalkieHotkey]::Orca = $p; break }
}

[WalkieHotkey]::DpiAware()

# Without Orca's window (e.g. a headless Orca) the hotkey would only swallow the chord: do not take it.
if ([WalkieHotkey]::Orca -eq 0) { [WalkieHotkey]::Registration = "Orca's window was not found" }
else { [WalkieHotkey]::Start() }
# Keys and Missing are JSON built in C#: written as they are.
$reg = if ([WalkieHotkey]::Keys -ne '{}') { 'true' } else { 'false' }
$msgJson = ConvertTo-Json ([string][WalkieHotkey]::Registration) -Compress
[WalkieHotkey]::Write('{"event":"ready","registered":' + $reg + ',"keys":' + [WalkieHotkey]::Keys + ',"missing":' + [WalkieHotkey]::Missing + ',"orca":' + [WalkieHotkey]::Orca + ',"message":' + $msgJson + '}')

$reader = New-Object System.IO.StreamReader([Console]::OpenStandardInput(), $utf8)
while ($true) {
  $line = $reader.ReadLine()
  if ($null -eq $line) { break }
  $f = $line.Trim().Split(' ')
  try {
    switch ($f[0]) {
      'front' {
        $h = [Int64]$f[2]
        $target = if ($h -eq 0) { [WalkieHotkey]::OrcaWindow() } else { [IntPtr]$h }
        Send-Line @{ id = $f[1]; event = 'done'; focused = [WalkieHotkey]::Front($target) }
      }
      'dictate' { Send-Line @{ id = $f[1]; event = 'done'; focused = [WalkieHotkey]::Dictate() } }
      'capture' {
        $g = $line.Trim().Split([char[]]' ', 4)
        $bounds = [WalkieHotkey]::Capture([IntPtr][Int64]$g[2], $g[3])
        [WalkieHotkey]::Write('{"id":"' + $f[1] + '","event":"done","bounds":' + $bounds + '}')
      }
      'place' {
        $found = [WalkieHotkey]::FindByTitle($f[2])
        Send-Line @{ id = $f[1]; event = 'done'; focused = ($found -ne [IntPtr]::Zero -and [WalkieHotkey]::Top($found)) }
      }
      default { Send-Line @{ id = $f[1]; event = 'error'; message = "unknown command $($f[0])" } }
    }
  } catch {
    Send-Line @{ id = $f[1]; event = 'error'; message = $_.Exception.Message }
  }
}
`
