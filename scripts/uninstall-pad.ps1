# Walkie Talkie for Orca: undoes scripts\install-pad.ps1. Removes walkie-pad.exe from HidHide's application
# list and deletes %LOCALAPPDATA%\walkie\pad\walkie-pad.exe (and the pad folder if it is empty).
# Nothing else in HidHide, DSX or ViGEm is touched. Disable or reload the plugin first so the helper
# is not running (Windows cannot delete a running program).
# The program is deleted only after HidHide confirms the entry is gone, so a failed removal never
# leaves an authorization for a file that no longer exists.
#   powershell -NoProfile -File scripts\uninstall-pad.ps1          (add -WhatIf for a dry run)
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
$exe = Join-Path $Dir 'walkie-pad.exe'

Assert-PadPath -Dir $Dir -Exe $exe
if (Test-PadInUse -Exe $exe) { throw "$exe is running (the plugin uses it): disable the plugin first. Nothing was changed." }

if (Test-Path -LiteralPath $HidHideCli) {
  $entries = Get-PadAppList -Cli $HidHideCli
  if (Test-PadListed -Entries $entries -Exe $exe) {
    if ($PSCmdlet.ShouldProcess($exe, 'HidHide --app-unreg')) {
      $r = Invoke-PadCli $HidHideCli @('--app-unreg', $exe)
      $code = $r.Code
      $out = $r.Out
      $entries = Get-PadAppList -Cli $HidHideCli
      if ($code -ne 0 -or (Test-PadListed -Entries $entries -Exe $exe)) {
        throw "HidHide did not remove $exe (exit $($code): $($out -join ' ')). It may need an administrator PowerShell. The program was kept, so this can be run again."
      }
      Write-Output "HidHide: removed $exe from the application list."
    } elseif (-not $WhatIfPreference) {
      Write-Output "HidHide: the entry for $exe was kept, so the program was kept too."
      exit 0
    }
  } else {
    Write-Output "HidHide: $exe was not on the application list."
  }
} elseif ((Test-Path -LiteralPath (Join-Path $env:ProgramFiles 'Nefarius Software Solutions\HidHide')) -or (Get-Service -Name 'HidHide' -ErrorAction SilentlyContinue)) {
  # A HidHide folder without a usable command-line tool: the entry cannot be checked, so the program stays.
  throw "HidHide seems to be installed (folder or driver service) but its command-line tool was not found ($HidHideCli). Nothing was changed and the program was kept; pass -HidHideCli with the tool's path."
} else {
  Write-Output 'HidHide is not installed: no application list to change.'
}
if (Test-Path -LiteralPath $exe) {
  if ($PSCmdlet.ShouldProcess($exe, 'delete')) {
    Remove-Item -LiteralPath $exe
    Write-Output "Deleted $exe"
  }
}
if ((Test-Path -LiteralPath $Dir) -and -not (Get-ChildItem -LiteralPath $Dir -Force)) {
  if ($PSCmdlet.ShouldProcess($Dir, 'remove the empty folder')) { Remove-Item -LiteralPath $Dir }
}
