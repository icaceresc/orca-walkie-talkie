# Restarts game controllers, so that no program keeps them open. Run as administrator by the Windows
# task that scripts\install-padlock.ps1 makes; it lives in Program Files, where only an administrator
# can change it. It reads instance ids, one per line, and restarts only present ones that are:
#   - a virtual pad that hangs off the ViGEm bus (never a real Xbox controller), or
#   - the HID part of a DualSense by USB.
# Anything else in the list is ignored. -List prints what it would restart and changes nothing.
param([Parameter(Mandatory = $true)][string]$Request, [switch]$List)
$ErrorActionPreference = 'Stop'
$env:PSModulePath = "$PSHOME\Modules"
$asked = @(Get-Content -LiteralPath $Request -TotalCount 8 | ForEach-Object { "$_".Trim() } | Where-Object { $_ })
$hubs = @(Get-PnpDevice -PresentOnly -ErrorAction SilentlyContinue |
  Where-Object { $_.InstanceId -like 'ROOT\USB\*' -and $_.FriendlyName -like '*Virtual Gamepad Emulation Bus*' } |
  ForEach-Object { (Get-PnpDeviceProperty -InstanceId $_.InstanceId -KeyName 'DEVPKEY_Device_Children' -ErrorAction SilentlyContinue).Data })
$bad = 0
foreach ($id in $asked) {
  if ($id -notmatch '^(USB|HID)\\VID_[0-9A-F]{4}&PID_[0-9A-F]{4}(&MI_03)?\\[0-9A-Z&]+$') { $bad++; continue }
  if (-not (Get-PnpDevice -PresentOnly -InstanceId $id -ErrorAction SilentlyContinue)) { continue }
  if ($id -notmatch '^HID\\VID_054C&PID_(0CE6|0DF2)&MI_03\\') {
    $parent = (Get-PnpDeviceProperty -InstanceId $id -KeyName 'DEVPKEY_Device_Parent' -ErrorAction SilentlyContinue).Data
    if ($id -notmatch '^USB\\VID_(045E&PID_028E|054C&PID_05C4)\\' -or -not $parent -or $hubs -notcontains $parent) { $bad++; continue }
  }
  if ($List) { Write-Output $id; continue }
  # 3010: Windows wants the PC restarted, because some program did not let go of the device.
  & "$env:SystemRoot\System32\pnputil.exe" /restart-device $id | Out-Null
  if ($LASTEXITCODE -ne 0) { $bad++ }
}
exit $bad
