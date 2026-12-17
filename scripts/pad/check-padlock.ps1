# Counts what a program that already had the controller open receives before, during and after the
# overlay. It stands for the game: it makes a virtual Xbox 360 pad of its own on the ViGEm bus (which
# DSX already installed), opens it through XInput, and moves its left stick by a hair, 20 times a second.
# Nothing is installed, and the pad goes away when the script ends. A second counter is a program
# that opens the controller anew every second.
#   powershell -NoProfile -File scripts\pad\check-padlock.ps1            (-Compile: only checks itself)
# Before: turn on HidHide's hiding and the setting "Controller while the overlay is open", and close
# any game. Then open the overlay when it says so, wait ten seconds, and close it.
param([switch]$Compile, [int]$Seconds = 120)
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System; using System.Runtime.InteropServices; using System.Text; using System.Threading; using Microsoft.Win32.SafeHandles;
public static class PadCheck {
  [StructLayout(LayoutKind.Sequential)] struct IFACE { public int cbSize; public Guid g; public int flags; public IntPtr r; }
  [DllImport("setupapi.dll")] static extern IntPtr SetupDiGetClassDevs(ref Guid g, IntPtr e, IntPtr w, int f);
  [DllImport("setupapi.dll")] static extern bool SetupDiEnumDeviceInterfaces(IntPtr s, IntPtr d, ref Guid g, int i, ref IFACE o);
  [DllImport("setupapi.dll", CharSet = CharSet.Unicode)] static extern bool SetupDiGetDeviceInterfaceDetail(IntPtr s, ref IFACE i, IntPtr d, int n, out int need, IntPtr x);
  [DllImport("setupapi.dll")] static extern bool SetupDiDestroyDeviceInfoList(IntPtr s);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern SafeFileHandle CreateFile(string n, uint a, uint s, IntPtr x, uint d, uint f, IntPtr t);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool DeviceIoControl(SafeFileHandle h, uint c, byte[] i, int n, byte[] o, int m, out int got, IntPtr v);
  [StructLayout(LayoutKind.Sequential)] struct STATE { public uint packet; public ushort buttons; public byte lt, rt; public short lx, ly, rx, ry; }
  [DllImport("xinput1_4.dll")] static extern uint XInputGetState(uint i, out STATE s);
  delegate bool Each(IntPtr h, IntPtr p);
  [DllImport("user32.dll")] static extern bool EnumWindows(Each e, IntPtr p);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);

  // ViGEmBus: CTL_CODE(0x2A, function, METHOD_BUFFERED, FILE_WRITE_DATA). Every message starts with its size.
  static uint Code(uint f) { return (0x2Au << 16) | (2u << 14) | (f << 2); }
  static SafeFileHandle bus; static int serial;
  static bool Io(uint f, byte[] b) { int n; return DeviceIoControl(bus, Code(f), b, b.Length, b, b.Length, out n, IntPtr.Zero); }
  static byte[] Message(params int[] v) { var b = new byte[v.Length * 4]; Buffer.BlockCopy(v, 0, b, 0, b.Length); return b; }

  public static string Plug() {
    var g = new Guid("96E42B22-F5E9-42F8-B043-ED0F932F014F");
    IntPtr set = SetupDiGetClassDevs(ref g, IntPtr.Zero, IntPtr.Zero, 0x12);
    var i = new IFACE(); i.cbSize = Marshal.SizeOf(typeof(IFACE));
    try {
      for (int k = 0; SetupDiEnumDeviceInterfaces(set, IntPtr.Zero, ref g, k, ref i); k++) {
        int need; SetupDiGetDeviceInterfaceDetail(set, ref i, IntPtr.Zero, 0, out need, IntPtr.Zero);
        IntPtr d = Marshal.AllocHGlobal(need); string path;
        try { Marshal.WriteInt32(d, IntPtr.Size == 8 ? 8 : 6); if (!SetupDiGetDeviceInterfaceDetail(set, ref i, d, need, out need, IntPtr.Zero)) continue; path = Marshal.PtrToStringUni(d + 4); } finally { Marshal.FreeHGlobal(d); }
        bus = CreateFile(path, 0xC0000000, 3, IntPtr.Zero, 3, 0x80, IntPtr.Zero);
        if (bus.IsInvalid) continue;
        if (Io(0x803, Message(8, 1))) goto found;
        bus.Dispose();
      }
      return "the ViGEm bus was not found";
    } finally { SetupDiDestroyDeviceInfoList(set); }
    found:
    // Size, serial, Xbox 360 wired (0), vendor 045E and product 028E.
    for (serial = 60; serial < 80; serial++) if (Io(0x801, Message(16, serial, 0, 0x028E045E))) return null;
    return "the bus did not take a pad (error " + Marshal.GetLastWin32Error() + ")";
  }

  public static volatile int Sent, Old, New; public static volatile bool Stop; static short wanted;
  /// A value no real stick gives: the right one held at 777, 1234.
  static bool Ours(uint i, out STATE s) { return XInputGetState(i, out s) == 0 && s.rx == 777 && s.ry == 1234; }
  public static void Move() {
    new Thread(() => {
      while (!Stop) {
        wanted = (short)(wanted == 300 ? 600 : 300);
        var b = new byte[20]; BitConverter.GetBytes(20).CopyTo(b, 0); BitConverter.GetBytes(serial).CopyTo(b, 4);
        BitConverter.GetBytes(wanted).CopyTo(b, 12); BitConverter.GetBytes((short)777).CopyTo(b, 16); BitConverter.GetBytes((short)1234).CopyTo(b, 18);
        if (Io(0xA02, b)) Sent++;
        Thread.Sleep(50);
      }
      bus.Dispose(); // takes the pad away
    }) { IsBackground = true }.Start();
    new Thread(() => {
      short last = 0;
      while (!Stop) { STATE s; for (uint i = 0; i < 4; i++) if (Ours(i, out s)) { if (s.lx != last) { last = s.lx; Old++; } break; } Thread.Sleep(10); }
    }) { IsBackground = true }.Start();
  }
  /// What a program that starts now sees: 0 if it finds the pad.
  public static int Once() { STATE s; for (int t = 0; t < 10; t++) { for (uint i = 0; i < 4; i++) if (Ours(i, out s)) return 0; Thread.Sleep(50); } return 1; }
  public static bool Overlay() {
    bool found = false;
    EnumWindows((h, p) => { var s = new StringBuilder(64); GetWindowText(h, s, 64); if (IsWindowVisible(h) && s.ToString().StartsWith("WalkieOverlay")) found = true; return !found; }, IntPtr.Zero);
    return found;
  }
}
'@
if ($Compile) { "ok, overlay open: $([PadCheck]::Overlay())"; exit 0 }
$why = [PadCheck]::Plug()
if ($why) { throw "No virtual pad: $why." }
try {
  Start-Sleep -Seconds 2
  [PadCheck]::Move()
  # The one that opens it anew: a process each time, with this same code.
  $fresh = Start-Job -ArgumentList $PSCommandPath {
    param($me)
    $code = [regex]::Match([IO.File]::ReadAllText($me), "(?s)@'\r?\n(.*?)\r?\n'@").Groups[1].Value
    $dll = Join-Path $env:TEMP "walkie-padcheck-$PID.dll"
    Add-Type -TypeDefinition $code -OutputAssembly $dll
    try { while ($true) { powershell.exe -NoProfile -Command "Add-Type -Path '$dll'; exit [PadCheck]::Once()"; "$([DateTime]::UtcNow.Ticks) $LASTEXITCODE"; Start-Sleep -Seconds 1 } }
    finally { Remove-Item -LiteralPath $dll -ErrorAction SilentlyContinue }
  }
  $rows = @(); $seen = @(); $phase = 'before'; $from = Get-Date; $sent = 0; $old = 0
  function Add-Row { $script:rows += [pscustomobject]@{ When = $script:phase; Seconds = [math]::Round(((Get-Date) - $script:from).TotalSeconds, 1); Moved = [PadCheck]::Sent - $script:sent; 'Already open' = [PadCheck]::Old - $script:old; Start = $script:from.ToUniversalTime().Ticks; End = [DateTime]::UtcNow.Ticks } ; $script:from = Get-Date; $script:sent = [PadCheck]::Sent; $script:old = [PadCheck]::Old }
  Start-Sleep -Seconds 5
  if ([PadCheck]::Old -eq 0) { throw 'The virtual pad is not heard even with the overlay closed: is it already open, or is the pad hidden?' }
  Write-Output "Open the overlay now, over any window. Moved $([PadCheck]::Sent), heard $([PadCheck]::Old)."
  $end = (Get-Date).AddSeconds($Seconds)
  while ((Get-Date) -lt $end -and -not [PadCheck]::Overlay()) { Start-Sleep -Milliseconds 100 }
  if (-not [PadCheck]::Overlay()) { throw 'The overlay did not open in time.' }
  Add-Row; $phase = 'opening (first 10 s)'
  Write-Output 'Overlay open. Wait for the next line before closing it.'
  Start-Sleep -Seconds 10
  Add-Row; $phase = 'during'
  Start-Sleep -Seconds 10
  Write-Output 'Close it now.'
  while ((Get-Date) -lt $end -and [PadCheck]::Overlay()) { Start-Sleep -Milliseconds 100 }
  Add-Row; $phase = 'closing (first 10 s)'
  Start-Sleep -Seconds 10
  Add-Row; $phase = 'after'
  Start-Sleep -Seconds 10
  Add-Row
  $seen = @(Receive-Job $fresh | ForEach-Object { $t, $c = "$_" -split ' '; [pscustomobject]@{ T = [long]$t; Found = $c -eq '0' } })
  $rows | ForEach-Object { $r = $_; $in = @($seen | Where-Object { $_.T -ge $r.Start -and $_.T -le $r.End }); [pscustomobject]@{ When = $r.When; Seconds = $r.Seconds; Moved = $r.Moved; 'Already open heard' = $r.'Already open'; 'Opened anew' = "$(@($in | Where-Object Found).Count) of $($in.Count)" } } | Format-Table -AutoSize
  $during = $rows | Where-Object When -eq 'during'; $after = $rows | Where-Object When -eq 'after'
  if ($during.'Already open' -eq 0 -and $after.'Already open' -gt 0) { 'PASS: nothing while it was open, and back after it.' } else { 'FAIL: see "during" (must be 0) and "after" (must not).' }
} finally {
  [PadCheck]::Stop = $true
  if ($fresh) { Stop-Job $fresh; Remove-Job $fresh }
  Start-Sleep -Milliseconds 300
}
