/**
 * While the overlay is open only this plugin hears the controller, and when it closes everybody does
 * again. HidHide hides a device from every program that is not in its list, but only when it is
 * opened: one that already had it open goes on reading it. Restarting the device cuts those too, and
 * hidden as it is they cannot open it again. So, for as long as the overlay is open and only then:
 *
 * - DSX's virtual pad (what games see) and a DualSense seen without DSX are hidden, then restarted.
 *   A restart needs an administrator: a Windows task made once by scripts/install-padlock.ps1 does it.
 *   Without it the devices are only hidden, and the panel says what is not covered.
 * - Closing shows them again and restarts them, so that programs find them.
 * - What was hidden is written to a file first. A small process outside Orca (the watcher) undoes it
 *   if the plugin dies or hangs, then ends; a start undoes what is left after the power went out.
 *
 * Nothing permanent changes: no DSX setting, no HidHide application list or switch. Only what this
 * module hid is ever shown again. A real Xbox controller is never touched.
 *
 * Tried live (HidHide 1.5): hiding the pad's HID node does not stop XInput; hiding its USB parent does.
 * The restart was written from Windows' documentation and has not been tried on a device.
 */
import { existsSync, mkdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import path from 'node:path'

export type PadLockRun = (args: string[]) => Promise<{ code: number | null; stdout: string }>
/** `none`: the permission was never given. */
export type RestartResult = 'done' | 'none' | 'failed'

export type PadLockDeps = {
  /** Runs HidHideCLI with these arguments. */
  run: PadLockRun
  /** What this module hid is remembered here (a crash is undone from it). Its time is the sign of life the watcher looks at. */
  file: string
  /** The program that reads the controller for this plugin. A DualSense is only hidden if HidHide lets it through. */
  reader?: string
  /**
   * Of these USB devices, the ones that are virtual pads (they hang off the ViGEm bus), never a real
   * Xbox controller: those have the same vendor and product ids. Anything it does not confirm stays visible.
   */
  confirmVirtual: (paths: string[]) => Promise<string[]>
  /** Restarts these devices, so that no program keeps them open. */
  restart?: (paths: string[]) => Promise<RestartResult>
  /** Starts the watcher of the lock `id`; nothing is hidden without it. */
  watch?: (id: string) => Promise<void>
  log?: (message: string) => void
  beatMs?: number
}

/**
 * `locked`: nobody else hears the controller. `partial`: the permission to restart it is missing, and
 * `stuck`: it could not be restarted; programs that had it open go on hearing it. `off`: HidHide hides
 * nothing now. `nothing`: no controller to hide.
 */
export type PadLockResult = 'locked' | 'partial' | 'stuck' | 'nothing' | 'off' | 'failed'

/** What ViGEm presents (DSX and others): an Xbox 360 pad, or a DualShock 4. */
const VIRTUAL_PAD = /^USB\\VID_(045E&PID_028E|054C&PID_05C4)\\/i
/** A DualSense or DualSense Edge by USB: its HID part and the whole device. */
const DUALSENSE = /^HID\\VID_054C&PID_(0CE6|0DF2)&MI_03\\/i
const DUALSENSE_USB = /^USB\\VID_054C&PID_(0CE6|0DF2)\\/i

type Device = { present?: unknown; deviceInstancePath?: unknown; baseContainerDeviceInstancePath?: unknown }
function present(json: string): Device[] {
  let groups: unknown
  try {
    groups = JSON.parse(json)
  } catch {
    return []
  }
  return (Array.isArray(groups) ? groups : []).flatMap((g) => {
    const devices = (g as { devices?: unknown } | null)?.devices
    return Array.isArray(devices) ? devices.filter((d): d is Device => !!d && typeof d === 'object' && (d as Device).present === true) : []
  })
}

/** The USB devices of the present pads that may be virtual, in `HidHideCLI --dev-gaming` output. */
export function virtualPads(json: string): string[] {
  return [...new Set(present(json).map((d) => d.baseContainerDeviceInstancePath).filter((p): p is string => typeof p === 'string' && VIRTUAL_PAD.test(p)))]
}

/** The present DualSense controllers by USB: their HID part, which is what programs open, and the whole device. */
export function dualSenses(json: string): { hid: string; usb: string | null }[] {
  return present(json).flatMap(({ deviceInstancePath: hid, baseContainerDeviceInstancePath: usb }) =>
    typeof hid === 'string' && DUALSENSE.test(hid) ? [{ hid, usb: typeof usb === 'string' && DUALSENSE_USB.test(usb) ? usb : null }] : [])
}

/** The paths already hidden, from `HidHideCLI --dev-list` output (`--dev-hide "<path>"` lines). */
export function hiddenPaths(text: string): Set<string> {
  const set = new Set<string>()
  for (const match of text.matchAll(/--dev-hide\s+"([^"]+)"/g)) set.add(match[1].toUpperCase())
  return set
}

type Journal = { id: string; hidden: string[]; restart: string[] }

export class PadLock {
  private readonly deps: PadLockDeps
  private readonly log: (message: string) => void
  private busy: Promise<unknown> = Promise.resolve()
  private beat: ReturnType<typeof setInterval> | null = null
  private last: PadLockResult = 'locked'

  constructor(deps: PadLockDeps) {
    this.deps = deps
    this.log = deps.log ?? (() => {})
  }

  /** Takes the controller away from every other program. Safe to call twice. */
  engage(): Promise<PadLockResult> {
    return this.serial(async () => {
      if (this.beat) return this.last
      try {
        this.last = await this.take()
      } catch (error) {
        this.log(`pad lock failed: ${(error as Error).message}`)
        this.last = 'failed'
      }
      if (!this.beat) return this.last
      if (this.last === 'failed') await this.undo()
      return this.last
    })
  }

  private async take(): Promise<PadLockResult> {
    const { run } = this.deps
    await this.undo() // what could not be given back earlier
    const cloak = await run(['--cloak-state'])
    const inverse = await run(['--inv-state'])
    if (cloak.code !== 0 || inverse.code !== 0) return 'failed'
    // With the cloak off HidHide hides nothing, and inverted its list means the opposite. Both are the person's choice.
    if (!/--cloak-on/.test(cloak.stdout) || /--inv-on/.test(inverse.stdout)) {
      this.log('pad lock: HidHide hiding is off; every program keeps the controller')
      return 'off'
    }
    const gaming = await run(['--dev-gaming'])
    const list = await run(['--dev-list'])
    if (gaming.code !== 0 || list.code !== 0) return 'failed'
    const already = hiddenPaths(list.stdout)
    const free = (p: string) => !already.has(p.toUpperCase())
    const seen = virtualPads(gaming.stdout)
    const sure = new Set((seen.length ? await this.deps.confirmVirtual(seen) : []).map((p) => p.toUpperCase()))
    for (const p of seen) if (!sure.has(p.toUpperCase())) this.log(`pad lock: ${p} is not a virtual pad (a real controller?); it is left alone`)
    const pads = seen.filter((p) => sure.has(p.toUpperCase()))
    const virtual = pads.filter(free)
    let real = dualSenses(gaming.stdout).filter((d) => free(d.hid))
    if (real.length && !(await this.readerAllowed())) {
      this.log('pad lock: the DualSense is left alone: HidHide would hide it from this plugin too')
      real = []
      if (!virtual.length) return 'failed'
    }
    const hidden = [...virtual, ...real.flatMap((d) => [d.hid, ...(d.usb && free(d.usb) ? [d.usb] : [])])]
    if (!hidden.length) return 'nothing'
    // With a virtual pad DSX is reading the DualSense: restarting it would take the virtual one away.
    const restart = pads.length ? virtual : real.map((d) => d.hid)
    const id = randomUUID()
    // Written, and watched, before anything is hidden.
    this.remember({ id, hidden, restart })
    this.beat = setInterval(() => this.alive(), this.deps.beatMs ?? 2_000)
    this.beat.unref?.()
    await this.deps.watch?.(id)
    for (const p of hidden) {
      if ((await run(['--dev-hide', p])).code !== 0) {
        this.log(`pad lock: could not hide ${p}`)
        return 'failed'
      }
    }
    const cut = restart.length ? ((await this.deps.restart?.(restart)) ?? 'none') : 'done'
    this.log(`pad lock: ${hidden.length} device(s) hidden, restart: ${cut}`)
    if (cut === 'none') return 'partial'
    return cut === 'done' && !(pads.length && real.length) ? 'locked' : 'stuck'
  }

  /** Whether HidHide lets this plugin's reader see what it hides. */
  private async readerAllowed(): Promise<boolean> {
    const { reader, run } = this.deps
    if (!reader) return false
    const apps = await run(['--app-list'])
    return apps.code === 0 && [...apps.stdout.matchAll(/--app-reg\s+"([^"]+)"/g)].some((m) => m[1].toUpperCase() === reader.toUpperCase())
  }

  /** Gives back what this module took; what could not be given back stays remembered for the next try. */
  release(): Promise<void> {
    return this.serial(() => this.undo())
  }

  private async undo(): Promise<void> {
    if (this.beat) clearInterval(this.beat)
    this.beat = null
    const mine = this.remembered()
    if (!mine) return
    const left: string[] = []
    for (const p of mine.hidden) {
      const r = await this.deps.run(['--dev-unhide', p]).catch(() => ({ code: 1 }))
      if (r.code !== 0) left.push(p)
    }
    // The programs that were cut off find it again.
    if (mine.restart.length) await this.deps.restart?.(mine.restart).catch(() => 'failed')
    // Last: until here the watcher would go on with it.
    this.remember(left.length ? { ...mine, hidden: left } : null)
    this.log(left.length ? `pad lock: could not show ${left.length} device(s) again; the watcher, or the next start, tries again` : 'pad lock: every program hears the controller again')
  }

  /** A start: undo what an earlier run left hidden. */
  recover(): Promise<void> {
    return this.release()
  }

  private serial<T>(job: () => Promise<T>): Promise<T> {
    const next = this.busy.then(job, job)
    this.busy = next.catch(() => {})
    return next
  }

  private alive(): void {
    try {
      utimesSync(this.deps.file, new Date(), new Date())
    } catch {}
  }

  private remembered(): Journal | null {
    try {
      if (!existsSync(this.deps.file)) return null
      const data = JSON.parse(readFileSync(this.deps.file, 'utf8')) as Partial<Record<keyof Journal, unknown>>
      const texts = (v: unknown) => (Array.isArray(v) ? v.filter((p): p is string => typeof p === 'string') : [])
      const hidden = texts(data.hidden)
      return hidden.length ? { id: typeof data.id === 'string' ? data.id : '', hidden, restart: texts(data.restart) } : null
    } catch {
      return null
    }
  }

  private remember(journal: Journal | null): void {
    if (!journal) return void rmSync(this.deps.file, { force: true })
    mkdirSync(path.dirname(this.deps.file), { recursive: true })
    writeFileSync(this.deps.file, JSON.stringify(journal), 'utf8')
  }
}

/** The Windows task of scripts/install-padlock.ps1, and where it reads which devices to restart. */
export const RESTART_TASK = 'WalkieTalkieForOrcaController'
export const RESTART_LIST = 'padlock-restart.txt'

/** Asks the task to restart `$list`; leaves `done`, `none` (there is no task) or `failed` in `$said`. Shared by the plugin and the watcher. */
const RESTART_PS = `
function Restart-Pads([string]$request, [string[]]$list) {
  if (-not (Get-ScheduledTask -TaskName '${RESTART_TASK}' -ErrorAction SilentlyContinue)) { return 'none' }
  [IO.File]::WriteAllLines($request, $list)
  $null = & schtasks.exe /run /tn '${RESTART_TASK}'
  if ($LASTEXITCODE -ne 0) { return 'failed' }
  for ($i = 0; $i -lt 60; $i++) {
    Start-Sleep -Milliseconds 250
    if ((Get-ScheduledTask -TaskName '${RESTART_TASK}').State -notin 'Running', 'Queued') { break }
  }
  if ((Get-ScheduledTaskInfo -TaskName '${RESTART_TASK}').LastTaskResult -eq 0) { 'done' } else { 'failed' }
}`

const quoted = (text: string) => `'${text.replace(/'/g, "''")}'`

/** Restarts devices through the task; `dir`: the plugin's folder in LOCALAPPDATA. */
export function taskRestart(dir: string, run: typeof runPowerShell = runPowerShell): (paths: string[]) => Promise<RestartResult> {
  return async (paths) => {
    const { code, stdout } = await run(`${RESTART_PS}
Restart-Pads ${quoted(path.join(dir, RESTART_LIST))} @(${paths.map(quoted).join(',')})`)
    const said = stdout.trim().split(/\r?\n/).at(-1)
    return code === 0 && (said === 'done' || said === 'none') ? said : 'failed'
  }
}

/**
 * The watcher: ends by itself when the lock `$Id` is gone from its file. If the plugin's process ends,
 * or gives no sign of life for `$Looks` looks in a row, it does what the plugin would have done.
 */
export const WATCHER = `param([int]$Owner, [string]$Id, [string]$File, [string]$HidHide, [int]$Every = 1000, [int]$Looks = 15)
$ErrorActionPreference = 'Stop'
${RESTART_PS}
function Read-Lock { try { $j = Get-Content -LiteralPath $File -Raw -Encoding UTF8 | ConvertFrom-Json; if ($j.id -eq $Id) { $j } } catch { if (Test-Path -LiteralPath $File) { 'busy' } } }
$stamp = $null; $same = 0
while ($true) {
  $lock = Read-Lock
  if (-not $lock) { exit 0 }
  $now = (Get-Item -LiteralPath $File -ErrorAction SilentlyContinue).LastWriteTimeUtc
  # Counted in looks, not in time: a PC that slept is not a plugin that hung.
  if ($now -eq $stamp) { $same++ } else { $same = 0; $stamp = $now }
  if ($same -ge $Looks -or -not (Get-Process -Id $Owner -ErrorAction SilentlyContinue)) { break }
  Start-Sleep -Milliseconds $Every
}
for ($try = 0; $try -lt 10; $try++) {
  $lock = Read-Lock
  if (-not $lock) { exit 0 }
  if ($lock -ne 'busy') {
    $bad = 0
    foreach ($p in $lock.hidden) { try { $null = & $HidHide --dev-unhide $p; if ($LASTEXITCODE -ne 0) { $bad++ } } catch { $bad++ } }
    if ($bad -eq 0) {
      if (@($lock.restart).Count) { try { $null = Restart-Pads (Join-Path (Split-Path $File) '${RESTART_LIST}') @($lock.restart) } catch { } }
      if (Read-Lock) { Remove-Item -LiteralPath $File -Force }
      exit 0
    }
  }
  Start-Sleep -Milliseconds $Every
}
exit 1
`

/** Starts the watcher as a child of Windows itself, not of Orca: closing Orca, with all it started, does not end it. */
export function startWatcher(options: { file: string; hidHide: string; owner?: number; every?: number; looks?: number }, run: typeof runPowerShell = runPowerShell): (id: string) => Promise<void> {
  return async (id) => {
    const script = path.join(path.dirname(options.file), 'padlock-watch.ps1')
    writeFileSync(script, WATCHER, 'utf8')
    const command = `powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File "${script}" -Owner ${options.owner ?? process.pid} -Id ${id} -File "${options.file}" -HidHide "${options.hidHide}" -Every ${options.every ?? 1_000} -Looks ${options.looks ?? 15}`
    const { code, stdout } = await run(`$ErrorActionPreference = 'Stop'
$quiet = New-CimInstance -ClassName Win32_ProcessStartup -ClientOnly -Property @{ ShowWindow = [uint16]0 }
$r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = ${quoted(command)}; ProcessStartupInformation = $quiet }
if ($r.ReturnValue -ne 0) { exit 1 }
Write-Output $r.ProcessId`)
    if (code !== 0 || !/^\d+$/.test(stdout.trim())) throw new Error('the watcher did not start')
  }
}

/** Runs the HidHide command line: no shell, no window, ten seconds at most. */
export function hidHideRunner(exe: string): PadLockRun {
  return (args) =>
    new Promise((resolve) => {
      let out = ''
      let done = false
      const finish = (code: number | null) => {
        if (done) return
        done = true
        clearTimeout(timer)
        resolve({ code, stdout: out })
      }
      const child = spawn(exe, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] })
      const timer = setTimeout(() => {
        child.kill()
        finish(null)
      }, 10_000)
      child.stdout.on('data', (chunk: Buffer) => {
        if (out.length < 1 << 20) out += chunk.toString('utf8')
      })
      child.on('error', () => finish(null))
      child.on('close', (code) => finish(code))
    })
}

/** A device instance path as HidHide prints it for a USB pad: nothing else may reach the PowerShell text. */
const SAFE_INSTANCE = /^USB\\VID_[0-9A-F]{4}&PID_[0-9A-F]{4}\\[0-9A-Za-z&]+$/i

const VIGEM_SCRIPT = (paths: string[]) => `
$ErrorActionPreference = 'Stop'
$buses = @(Get-PnpDevice -PresentOnly -ErrorAction SilentlyContinue | Where-Object { $_.InstanceId -like 'ROOT\\USB\\*' -and $_.FriendlyName -like '*Virtual Gamepad Emulation Bus*' })
$hubs = @()
foreach ($b in $buses) { $hubs += @((Get-PnpDeviceProperty -InstanceId $b.InstanceId -KeyName 'DEVPKEY_Device_Children' -ErrorAction SilentlyContinue).Data) }
foreach ($c in @(${paths.map((p) => `'${p}'`).join(',')})) {
  $parent = (Get-PnpDeviceProperty -InstanceId $c -KeyName 'DEVPKEY_Device_Parent' -ErrorAction SilentlyContinue).Data
  if ($parent -and ($hubs -contains $parent)) { Write-Output $c }
}`

/**
 * Which of `paths` hang off the ViGEm virtual USB hub (what DSX creates), asked of Windows' device tree.
 * A real controller sits under a real hub, so it is never confirmed; a failure confirms nothing.
 */
export function viGEmConfirm(run: (script: string) => Promise<{ code: number | null; stdout: string }> = runPowerShell): (paths: string[]) => Promise<string[]> {
  return async (paths) => {
    const safe = paths.filter((p) => SAFE_INSTANCE.test(p))
    if (!safe.length) return []
    try {
      const result = await run(VIGEM_SCRIPT(safe))
      if (result.code !== 0) return []
      const said = new Set(result.stdout.split(/\r?\n/).map((l) => l.trim().toUpperCase()).filter(Boolean))
      return safe.filter((p) => said.has(p.toUpperCase()))
    } catch {
      return []
    }
  }
}

/** Runs a PowerShell script (encoded, no profile, no window), twenty seconds at most. */
export function runPowerShell(script: string): Promise<{ code: number | null; stdout: string }> {
  return new Promise((resolve) => {
    let out = ''
    let done = false
    const finish = (code: number | null) => {
      if (done) return
      done = true
      clearTimeout(timer)
      resolve({ code, stdout: out })
    }
    const encoded = Buffer.from(script, 'utf16le').toString('base64')
    const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] })
    const timer = setTimeout(() => {
      child.kill()
      finish(null)
    }, 20_000)
    child.stdout.on('data', (chunk: Buffer) => {
      if (out.length < 1 << 20) out += chunk.toString('utf8')
    })
    child.on('error', () => finish(null))
    child.on('close', (code) => finish(code))
  })
}

/** HidHideCLI.exe where its installer puts it, when it is there. */
export function hidHidePath(env: NodeJS.ProcessEnv = process.env, exists: (file: string) => boolean = existsSync): string | null {
  const root = env.ProgramFiles ?? 'C:\\Program Files'
  const file = path.win32.join(root, 'Nefarius Software Solutions', 'HidHide', 'x64', 'HidHideCLI.exe')
  return exists(file) ? file : null
}
