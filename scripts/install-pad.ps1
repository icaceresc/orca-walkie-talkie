# Walkie Talkie for Orca: DualSense directo. Builds the helper walkie-pad.exe from scripts\pad\walkie-pad.cs with
# the C# compiler that ships with Windows (.NET Framework 4) and, if HidHide is installed, adds that
# one program to HidHide's application list so it can see the controller HidHide hides.
# Changes exactly two things: the file %LOCALAPPDATA%\walkie\pad\walkie-pad.exe, and one
# entry in HidHide's application list. DSX, ViGEm, the hidden-device list and the cloak setting are
# not touched. Undo with scripts\uninstall-pad.ps1.
#   powershell -NoProfile -File scripts\install-pad.ps1            (add -WhatIf for a dry run)
# -Dir and -HidHideCli exist for dry runs against test paths; the defaults are the real ones.
[CmdletBinding(SupportsShouldProcess = $true)]
param(
  [string]$Dir = (Join-Path $env:LOCALAPPDATA 'walkie\pad'),
  [string]$HidHideCli = $(
    # HidHide installs its CLI at the install root (current layout) or in x64\ (older ones).
    $root = Join-Path $env:ProgramFiles 'Nefarius Software Solutions\HidHide'
    $found = @('HidHideCLI.exe', 'x64\HidHideCLI.exe') | ForEach-Object { Join-Path $root $_ } | Where-Object { Test-Path -LiteralPath $_ } | Select-Object -First 1
    if ($found) { $found } else { Join-Path $root 'HidHideCLI.exe' }
  )
)
$ErrorActionPreference = 'Stop'
# ---- shared with the other pad script (kept identical; changes nothing) ----
# A native command with its output and exit code; stderr folded in without PowerShell 5.1 turning
# it into a terminating error.
function Invoke-PadCli([string]$Cli, [string[]]$Arguments) {
  $saved = $ErrorActionPreference
  $ErrorActionPreference = 'Continue'
  try { $out = & $Cli @Arguments 2>&1 | ForEach-Object { "$_" } } finally { $ErrorActionPreference = $saved }
  [pscustomobject]@{ Code = $LASTEXITCODE; Out = @($out) }
}
# HidHide's application list as full paths, one per `--app-reg "<path>"` line. A list that cannot
# be read stops the script: nothing is decided on a guess.
function Get-PadAppList([string]$Cli) {
  $r = Invoke-PadCli $Cli @('--app-list')
  if ($r.Code -ne 0) { throw "HidHide's application list could not be read (exit $($r.Code): $($r.Out -join ' ')). It may need an administrator PowerShell. Nothing was changed in HidHide." }
  foreach ($line in $r.Out) {
    if ($line -match '^\s*--app-reg\s+"([^"]+)"\s*$' -or $line -match '^\s*--app-reg\s+(\S.*?)\s*$') { $Matches[1] }
  }
}
# The exact program is on the list (whole path, case-insensitive), not a path that merely contains it.
function Test-PadListed([string[]]$Entries, [string]$Exe) {
  foreach ($entry in @($Entries)) { if ([string]::Equals($entry, $Exe, [StringComparison]::OrdinalIgnoreCase)) { return $true } }
  return $false
}
# The program, its folder and every folder above it up to the drive root must be ordinary entries:
# never build into or delete through a junction or symbolic link at any level.
function Assert-PadPath([string]$Dir, [string]$Exe) {
  if (-not [IO.Path]::IsPathRooted($Dir)) { throw "Not an absolute folder: $Dir. Nothing was changed." }
  $paths = @($Exe)
  for ($path = [IO.Path]::GetFullPath($Dir); $path; $path = [IO.Path]::GetDirectoryName($path)) { $paths += $path }
  foreach ($path in $paths) {
    if ($path -and (Test-Path -LiteralPath $path)) {
      $item = Get-Item -LiteralPath $path -Force
      if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw "$path is a junction or link: refusing to build or delete through it. Nothing was changed." }
    }
  }
}
# The program is open by a running process (Windows keeps a running .exe locked).
function Test-PadInUse([string]$Exe) {
  if (-not (Test-Path -LiteralPath $Exe)) { return $false }
  try { [IO.File]::Open($Exe, 'Open', 'ReadWrite', 'None').Close(); return $false } catch { return $true }
}
# ---- end shared ----
$csc = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
$src = Join-Path $PSScriptRoot 'pad\walkie-pad.cs'
$exe = Join-Path $Dir 'walkie-pad.exe'

if (-not (Test-Path -LiteralPath $csc)) { throw "The .NET Framework 4 C# compiler was not found at $csc; nothing was changed." }
Assert-PadPath -Dir $Dir -Exe $exe
if (Test-PadInUse -Exe $exe) { throw "$exe is running (the plugin uses it): disable or reload the plugin, then run this again. Nothing was changed." }

if ($PSCmdlet.ShouldProcess($exe, 'build walkie-pad.exe')) {
  New-Item -ItemType Directory -Force -Path $Dir | Out-Null
  Assert-PadPath -Dir $Dir -Exe $exe
  & $csc /nologo /target:exe /optimize+ "/out:$exe" $src
  if ($LASTEXITCODE -ne 0) { throw "csc failed ($LASTEXITCODE); HidHide was not touched." }
  Write-Output "Built $exe"
}

if (-not (Test-Path -LiteralPath $HidHideCli)) {
  # A HidHide folder without a usable command-line tool is not "not installed": do not guess.
  if (Test-Path -LiteralPath (Join-Path $env:ProgramFiles 'Nefarius Software Solutions\HidHide')) {
    throw "HidHide's folder exists but its command-line tool was not found ($HidHideCli). HidHide was not touched; pass -HidHideCli with the tool's path."
  }
  Write-Output 'HidHide is not installed: nothing to register (every program already sees the DualSense).'
  exit 0
}
$entries = Get-PadAppList -Cli $HidHideCli
if (Test-PadListed -Entries $entries -Exe $exe) {
  Write-Output "HidHide: $exe is already on the application list; nothing changed there."
  exit 0
}
if ($PSCmdlet.ShouldProcess($exe, 'HidHide --app-reg')) {
  $r = Invoke-PadCli $HidHideCli @('--app-reg', $exe)
  $code = $r.Code
  $out = $r.Out
  $entries = Get-PadAppList -Cli $HidHideCli
  if ($code -ne 0 -or -not (Test-PadListed -Entries $entries -Exe $exe)) {
    throw "HidHide did not register $exe (exit $($code): $($out -join ' ')). It may need an administrator PowerShell. The program was built; nothing else was changed."
  }
  Write-Output "HidHide: registered $exe (only this program was added)."
}
