# Walkie Talkie for Orca: permission to take the controller away from programs that already had it
# open, while the overlay is open. Windows only lets an administrator restart a device, so this asks
# once and makes two things:
#   - %ProgramFiles%\Walkie Talkie for Orca\restart-pads.ps1, which only an administrator can change
#   - the Windows task WalkieTalkieForOrcaController, with no schedule: it runs that file, only when
#     the plugin asks, and the file only restarts virtual pads of ViGEm and the DualSense
# No service, nothing running in the background. DSX and HidHide are not touched.
#   powershell -NoProfile -File scripts\install-padlock.ps1            (-WhatIf: say it, change nothing)
#   powershell -NoProfile -File scripts\install-padlock.ps1 -Remove    (undo both things)
[CmdletBinding(SupportsShouldProcess = $true)]
param(
  [switch]$Remove,
  [string]$User = [Security.Principal.WindowsIdentity]::GetCurrent().Name,
  [string]$Data = (Join-Path $env:LOCALAPPDATA 'walkie')
)
$ErrorActionPreference = 'Stop'
$task = 'WalkieTalkieForOrcaController'
$dir = Join-Path $env:ProgramFiles 'Walkie Talkie for Orca'
$file = Join-Path $dir 'restart-pads.ps1'
if ($User -match '"' -or $Data -match '"') { throw 'Unexpected quote in a name. Nothing was changed.' }

$what = if ($Remove) { "remove the task $task and $file" } else { "make $file and the task $task, which restarts only this PC's virtual pads and DualSense, as $User" }
if (-not $PSCmdlet.ShouldProcess('this PC', $what)) { exit 0 }

$admin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $admin) {
  Write-Output "Windows will ask for permission to $what."
  $again = "-NoProfile -ExecutionPolicy Bypass -File `"$PSCommandPath`" -User `"$User`" -Data `"$Data`"" + $(if ($Remove) { ' -Remove' })
  $p = Start-Process powershell.exe -Verb RunAs -ArgumentList $again -Wait -PassThru -WindowStyle Hidden
  if ($p.ExitCode -ne 0) { throw "It was not done (exit $($p.ExitCode))." }
  Write-Output 'Done.'
  exit 0
}

Unregister-ScheduledTask -TaskName $task -Confirm:$false -ErrorAction SilentlyContinue
if ($Remove) {
  if (Test-Path -LiteralPath $file) { Remove-Item -LiteralPath $file -Force }
  if ((Test-Path -LiteralPath $dir) -and -not (Get-ChildItem -LiteralPath $dir -Force)) { Remove-Item -LiteralPath $dir -Force }
  exit 0
}
New-Item -ItemType Directory -Force -Path $dir | Out-Null
Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'pad\restart-pads.ps1') -Destination $file -Force
$action = New-ScheduledTaskAction -Execute "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe" -Argument "-NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File `"$file`" -Request `"$(Join-Path $Data 'padlock-restart.txt')`""
$principal = New-ScheduledTaskPrincipal -UserId $User -LogonType Interactive -RunLevel Highest
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Minutes 1) -MultipleInstances Queue
Register-ScheduledTask -TaskName $task -Action $action -Principal $principal -Settings $settings -Description 'Walkie Talkie for Orca: restarts the virtual pad or the DualSense when its overlay opens and closes. It has no schedule.' | Out-Null
exit 0
