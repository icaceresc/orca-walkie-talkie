/**
 * While the overlay is open the game must not hear the controller. DSX shows the DualSense to
 * games as a virtual Xbox 360 pad, and HidHide (already installed for that) can hide a device
 * from every program it does not know. So for as long as the overlay is open, and only then, the
 * virtual pad's USB device is hidden, and shown again when it closes.
 *
 * Nothing permanent changes: no DSX setting, no application list, no cloak switch. The device
 * paths hidden are written to a small file first, so a crash is undone by the next start. Only
 * what this module hid is ever shown again; a device the person hid themselves is never touched.
 *
 * Tried live (HidHide 1.5): hiding the pad's HID node does not stop XInput; hiding its USB parent
 * does (a program that is not in HidHide's list then sees no controller), and unhiding gives it back.
 */
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { spawn } from 'node:child_process'
import path from 'node:path'

export type PadLockRun = (args: string[]) => Promise<{ code: number | null; stdout: string }>

export type PadLockDeps = {
  /** Runs HidHideCLI with these arguments. */
  run: PadLockRun
  /** Where the paths hidden by this module are remembered (a crash is undone from it). */
  file: string
  /**
   * Of these USB devices, the ones that are DSX's virtual pad (they hang off the ViGEm bus), never a
   * real Xbox controller: those have the same vendor and product ids. Anything it does not confirm stays visible.
   */
  confirmVirtual: (paths: string[]) => Promise<string[]>
  log?: (message: string) => void
}

/** What the lock did when asked to engage. */
export type PadLockResult = 'locked' | 'nothing' | 'off' | 'failed'

/** The virtual Xbox 360 pad DSX (and ViGEm) present: vendor 045E, product 028E. */
const VIRTUAL_PAD = /^USB\\VID_045E&PID_028E\\/i

/** The USB devices of the present virtual Xbox 360 pads in `HidHideCLI --dev-gaming` output. */
export function virtualPads(json: string): string[] {
  let groups: unknown
  try {
    groups = JSON.parse(json)
  } catch {
    return []
  }
  const found = new Set<string>()
  for (const group of Array.isArray(groups) ? groups : []) {
    const devices = group && typeof group === 'object' && Array.isArray((group as { devices?: unknown }).devices) ? ((group as { devices: unknown[] }).devices) : []
    for (const device of devices) {
      if (!device || typeof device !== 'object') continue
      const d = device as { present?: unknown; baseContainerDeviceInstancePath?: unknown }
      if (d.present === true && typeof d.baseContainerDeviceInstancePath === 'string' && VIRTUAL_PAD.test(d.baseContainerDeviceInstancePath)) found.add(d.baseContainerDeviceInstancePath)
    }
  }
  return [...found]
}

/** The paths already hidden, from `HidHideCLI --dev-list` output (`--dev-hide "<path>"` lines). */
export function hiddenPaths(text: string): Set<string> {
  const set = new Set<string>()
  for (const match of text.matchAll(/--dev-hide\s+"([^"]+)"/g)) set.add(match[1].toUpperCase())
  return set
}

export class PadLock {
  private readonly deps: PadLockDeps
  private readonly log: (message: string) => void
  private busy: Promise<unknown> = Promise.resolve()

  constructor(deps: PadLockDeps) {
    this.deps = deps
    this.log = deps.log ?? (() => {})
  }

  /** Hides the virtual pad(s) from the game. Safe to call twice. */
  engage(): Promise<PadLockResult> {
    return this.serial(async () => {
      try {
        const cloak = await this.deps.run(['--cloak-state'])
        if (cloak.code !== 0) return 'failed'
        // With the cloak off HidHide hides nothing; whether it is on is the person's choice.
        if (!/--cloak-on/.test(cloak.stdout)) {
          this.log('pad lock: HidHide hiding is off; the game keeps the controller')
          return 'off'
        }
        const gaming = await this.deps.run(['--dev-gaming'])
        const list = await this.deps.run(['--dev-list'])
        if (gaming.code !== 0 || list.code !== 0) return 'failed'
        const already = hiddenPaths(list.stdout)
        const mine = this.remembered()
        const candidates = virtualPads(gaming.stdout).filter((p) => !already.has(p.toUpperCase()) && !mine.includes(p))
        const sure = new Set((await this.deps.confirmVirtual(candidates)).map((p) => p.toUpperCase()))
        for (const p of candidates) if (!sure.has(p.toUpperCase())) this.log(`pad lock: ${p} is not DSX's virtual pad (a real controller?); it is not hidden`)
        const todo = candidates.filter((p) => sure.has(p.toUpperCase())).filter((p) => !already.has(p.toUpperCase()) && !mine.includes(p))
        if (!todo.length) return mine.length ? 'locked' : 'nothing'
        // Written first: if this process dies before the hide is undone, the next start undoes it.
        this.remember([...mine, ...todo])
        const hidden: string[] = []
        for (const p of todo) {
          const r = await this.deps.run(['--dev-hide', p])
          if (r.code === 0) hidden.push(p)
          else this.log(`pad lock: could not hide ${p}`)
        }
        this.remember([...mine, ...hidden])
        this.log(hidden.length ? `pad lock: the game no longer hears the controller (${hidden.length} device)` : 'pad lock: nothing hidden')
        return hidden.length ? 'locked' : 'failed'
      } catch (error) {
        this.log(`pad lock failed: ${(error as Error).message}`)
        return 'failed'
      }
    })
  }

  /** Shows again what this module hid; what could not be shown stays remembered for the next try. */
  release(): Promise<void> {
    return this.serial(async () => {
      const mine = this.remembered()
      if (!mine.length) return
      const left: string[] = []
      for (const p of mine) {
        try {
          const r = await this.deps.run(['--dev-unhide', p])
          if (r.code !== 0) left.push(p)
        } catch {
          left.push(p)
        }
      }
      this.remember(left)
      this.log(left.length ? `pad lock: could not show ${left.length} device(s) again; the next start tries again` : 'pad lock: the game hears the controller again')
    })
  }

  /** A start: undo what an earlier run left hidden (it crashed or was stopped while the overlay was open). */
  recover(): Promise<void> {
    return this.release()
  }

  private serial<T>(job: () => Promise<T>): Promise<T> {
    const next = this.busy.then(job, job)
    this.busy = next.catch(() => {})
    return next
  }

  private remembered(): string[] {
    try {
      if (!existsSync(this.deps.file)) return []
      const data = JSON.parse(readFileSync(this.deps.file, 'utf8')) as { hidden?: unknown }
      return Array.isArray(data.hidden) ? data.hidden.filter((p): p is string => typeof p === 'string') : []
    } catch {
      return []
    }
  }

  private remember(paths: string[]): void {
    try {
      if (!paths.length) return void rmSync(this.deps.file, { force: true })
      mkdirSync(path.dirname(this.deps.file), { recursive: true })
      writeFileSync(this.deps.file, JSON.stringify({ hidden: [...new Set(paths)] }), 'utf8')
    } catch (error) {
      this.log(`pad lock: could not write ${this.deps.file}: ${(error as Error).message}`)
    }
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
function runPowerShell(script: string): Promise<{ code: number | null; stdout: string }> {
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
