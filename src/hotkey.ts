/**
 * The plugin's keys, F13-F19 with no modifier, Windows-wide (the DualSense through DSX; Ctrl+Alt
 * chords type characters on layouts where Ctrl+Alt is AltGr): `GlobalHotkey` runs the
 * PowerShell helper that owns the hotkey (src/hotkey-script.ts); `Layer` decides what a press
 * does. Orca-free: the worker injects how to show and hide the panel.
 */
import { spawn } from 'node:child_process'
import { HOTKEY_SCRIPT } from './hotkey-script.ts'
import type { HelperProcess, SpawnHelper } from './speaker.ts'

/** What the helper saw when the hotkey fired: the window in front, and whether it is Orca's. */
export type HotkeyAction = 'open' | 'previousBot' | 'nextBot' | 'talk' | 'send' | 'listen' | 'cancel'
export const HOTKEY_ACTIONS: readonly HotkeyAction[] = ['open', 'previousBot', 'nextBot', 'talk', 'send', 'listen', 'cancel']
/** The key each action is meant to have (the helper may give `open` another one). */
export const DEFAULT_KEYS: Record<HotkeyAction, string> = { open: 'F13', previousBot: 'F14', nextBot: 'F15', talk: 'F16', send: 'F17', listen: 'F18', cancel: 'F19' }

/** What the helper saw when a key fired: which action, the window in front, and whether it is Orca's. */
export type HotkeyPress = { action: HotkeyAction; foreground: string; orcaFront: boolean }

export const spawnHotkeyHelper: SpawnHelper = () =>
  spawn(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(HOTKEY_SCRIPT, 'utf16le').toString('base64')],
    { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] }
  )

export type GlobalHotkeyOptions = {
  onPress: (press: HotkeyPress) => void
  spawn?: SpawnHelper
  log?: (message: string) => void
  /** Told once when the hotkey cannot be registered (another program owns it). */
  onUnavailable?: (message: string) => void
  /** Pause before restarting a helper that died; restarts stop after `maxRestarts`. */
  restartMs?: number
  maxRestarts?: number
  /** Pause before looking again for Orca's window when there was none; doubles each time, up to a minute. */
  windowMs?: number
  frontMs?: number
}

type Message = { id?: string; event?: string; registered?: boolean; keys?: Record<string, string>; missing?: string[]; action?: string; message?: string; foreground?: string; orcaFront?: boolean; focused?: boolean; orca?: number; bounds?: { x: number; y: number; w: number; h: number } }

export type ScreenBounds = { x: number; y: number; w: number; h: number }

/**
 * Keeps the helper running while the worker lives: started by `start`, restarted (a few times)
 * if it dies, stopped by `dispose` (closing its stdin releases the hotkey).
 */
export class GlobalHotkey {
  private readonly options: GlobalHotkeyOptions
  private readonly spawnHelper: SpawnHelper
  private readonly log: (message: string) => void
  private child: HelperProcess | null = null
  private buffer = ''
  private nextId = 1
  private restarts = 0
  /** Times in a row that Orca had no window yet. */
  private windowless = 0
  private disposed = false
  private restartTimer: ReturnType<typeof setTimeout> | null = null
  /** The key each action got from the helper (e.g. open: 'F13'); empty until it is ready. */
  private keys: Partial<Record<HotkeyAction, string>> = {}
  private readonly waiters = new Map<string, { resolve: (message: Message | null) => void; timer: ReturnType<typeof setTimeout> }>()

  constructor(options: GlobalHotkeyOptions) {
    this.options = options
    this.spawnHelper = options.spawn ?? spawnHotkeyHelper
    this.log = options.log ?? (() => {})
  }

  get running(): boolean {
    return this.child !== null
  }

  /** The key registered for an action while the helper runs (the DualSense touchpad taps `open`'s). */
  key(action: HotkeyAction): string | undefined {
    return this.child ? this.keys[action] : undefined
  }

  start(): void {
    if (this.disposed || this.child) return
    const child = this.spawnHelper()
    this.child = child
    this.buffer = ''
    child.stdout?.setEncoding('utf8')
    child.stdout?.on('data', (chunk) => this.onData(child, chunk))
    child.stdin?.on('error', (error) => this.stopChild(child, `pipe broke: ${error.message}`, true))
    child.on('error', (error) => this.onExit(child, `could not start: ${error.message}`, true))
    child.on('exit', (code) => this.onExit(child, `exited (${code})`, true))
  }

  /** Brings a window forward (`'0'` = Orca's); false when it could not, or no helper runs. */
  front(hwnd: string): Promise<boolean> {
    if (!/^\d+$/.test(hwnd)) return Promise.resolve(false)
    return this.command('front', ` ${hwnd}`).then((m) => m?.focused === true)
  }

  /** Presses Win+H (voice typing on/off) if Orca is in front; false when it did not. */
  dictate(): Promise<boolean> {
    return this.command('dictate', '').then((m) => m?.focused === true)
  }

  /**
   * Saves a half-size picture of the monitor `hwnd` is on (`'0'`: the one in front) to `file`, and
   * says where that monitor is; null when it could not.
   */
  capture(hwnd: string, file: string): Promise<ScreenBounds | null> {
    if (!/^\d+$/.test(hwnd) || file.includes('\n') || file.includes('\r')) return Promise.resolve(null)
    return this.command('capture', ` ${hwnd} ${file}`, 8_000).then((m) => m?.bounds ?? null)
  }

  /** Puts the visible window whose title contains `marker` on top of everything and in front. */
  place(marker: string): Promise<boolean> {
    if (!/^[\w-]+$/.test(marker)) return Promise.resolve(false)
    return this.command('place', ` ${marker}`, 5_000).then((m) => m?.focused === true)
  }

  private command(name: 'front' | 'dictate' | 'capture' | 'place', arg: string, deadlineMs?: number): Promise<Message | null> {
    const child = this.child
    if (!child) return Promise.resolve(null)
    const id = String(this.nextId++)
    return new Promise<Message | null>((resolve) => {
      const timer = setTimeout(() => {
        this.waiters.delete(id)
        resolve(null)
        // A stalled helper could still act later: replace it.
        if (this.child === child) this.stopChild(child, `missed the ${name} deadline`, true)
      }, deadlineMs ?? this.options.frontMs ?? 3_000)
      timer.unref?.()
      this.waiters.set(id, { resolve, timer })
      try {
        child.stdin?.write(`${name} ${id}${arg}\n`, (error) => {
          if (error) this.stopChild(child, `pipe broke: ${error.message}`, true)
        })
      } catch (error) {
        this.stopChild(child, `pipe broke: ${(error as Error).message}`, true)
      }
    })
  }

  dispose(): void {
    this.disposed = true
    if (this.restartTimer) clearTimeout(this.restartTimer)
    this.restartTimer = null
    if (this.child) this.stopChild(this.child, 'disposed', false)
  }

  private onData(child: HelperProcess, chunk: string): void {
    if (child !== this.child) return
    this.buffer += chunk
    let newline: number
    while ((newline = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, newline).trim()
      this.buffer = this.buffer.slice(newline + 1)
      if (!line) continue
      let message: Message
      try {
        message = JSON.parse(line) as Message
      } catch {
        this.log(`hotkey helper said: ${line.slice(0, 200)}`)
        continue
      }
      if (message.event === 'ready') {
        const keys = message.keys ?? {}
        this.keys = Object.fromEntries(HOTKEY_ACTIONS.filter((a) => keys[a]).map((a) => [a, keys[a]]))
        const missing = (message.missing ?? []).filter((a) => HOTKEY_ACTIONS.includes(a as HotkeyAction)) as HotkeyAction[]
        if (message.registered) {
          this.windowless = 0
          this.log(`global keys registered: ${HOTKEY_ACTIONS.filter((a) => keys[a]).map((a) => `${a} ${keys[a]}`).join(', ')}`)
          const problems: string[] = []
          if (keys.open && keys.open !== DEFAULT_KEYS.open) problems.push(`open/close is ${keys.open} instead of F13 (map the touchpad to ${keys.open} in DSX)`)
          if (missing.length) problems.push(`no key for ${missing.map((a) => `${a} (${DEFAULT_KEYS[a]})`).join(', ')}`)
          if (problems.length) this.options.onUnavailable?.(`Another program owns some keys: ${problems.join('; ')}.`)
        } else {
          const why = message.message || 'the keys could not be registered'
          if (message.orca === 0) {
            // Orca is starting, or started in the tray: its window comes later, and the keys with it.
            this.log(`global keys: ${why}; looking again`)
            if (++this.windowless === 5) this.options.onUnavailable?.(`The keys F13-F19 are not available: ${why}.`)
            this.stopChild(child, 'has no window to work with', false)
            this.later(Math.min(60_000, (this.options.windowMs ?? 3_000) * 2 ** (this.windowless - 1)))
            return
          }
          this.log(`global keys unavailable: ${why}`)
          this.options.onUnavailable?.(`The keys F13-F19 are not available: ${why}.`)
          // Without keys the helper has nothing to do: stop it and do not retry.
          this.stopChild(child, 'hotkey unavailable', false)
          return
        }
      } else if (message.event === 'stopped') {
        this.stopChild(child, 'hotkey thread ended', true)
        return
      } else if (message.event === 'hotkey') {
        // A helper that delivers presses is healthy: allow restarts again later.
        this.restarts = 0
        const action = HOTKEY_ACTIONS.find((a) => a === message.action)
        if (action) this.options.onPress({ action, foreground: String(message.foreground ?? '0'), orcaFront: message.orcaFront === true })
      } else if (message.id && (message.event === 'done' || message.event === 'error')) {
        const waiter = this.waiters.get(String(message.id))
        if (!waiter) continue
        this.waiters.delete(String(message.id))
        clearTimeout(waiter.timer)
        if (message.event === 'error') this.log(`hotkey helper: ${message.message ?? 'error'}`)
        waiter.resolve(message.event === 'done' ? message : null)
      }
    }
  }

  private onExit(child: HelperProcess, why: string, restart: boolean): void {
    if (child !== this.child) return
    this.child = null
    for (const [id, waiter] of this.waiters) {
      clearTimeout(waiter.timer)
      waiter.resolve(null)
      this.waiters.delete(id)
    }
    this.log(`hotkey helper ${why}`)
    if (!restart || this.disposed) return
    if (this.restarts >= (this.options.maxRestarts ?? 3)) {
      this.log('hotkey helper: giving up after repeated restarts')
      return
    }
    this.restarts++
    this.later(this.options.restartMs ?? 5_000)
  }

  /** Starts another helper in `ms`. */
  private later(ms: number): void {
    if (this.disposed) return
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null
      this.start()
    }, ms)
    this.restartTimer.unref?.()
  }

  /** Stops only this helper, by its own handle. */
  private stopChild(child: HelperProcess, why: string, restart: boolean): void {
    this.onExit(child, why, restart)
    try {
      child.stdin?.end()
    } catch {}
    try {
      child.kill()
    } catch {}
  }
}

export type LayerDeps = {
  /** Brings a window forward (`'0'` = Orca's). */
  front: (hwnd: string) => Promise<boolean>
  /** Shows the panel and focuses its message box; true when the panel was shown. */
  show: () => Promise<boolean>
  /** Hides the panel the layer showed. */
  hide: () => Promise<void>
  log?: (message: string) => void
}

/**
 * One press of the global hotkey. Open (Orca in front, the layer shown by a press): close it and
 * give focus back to the window that was in front before. Anything else: remember the window in
 * front, bring Orca forward and show the panel. Deciding by the window in front (not only a flag)
 * means a press from the game always opens, even if the layer was left open behind it.
 */
export class Layer {
  private readonly deps: LayerDeps
  private open = false
  private shown = false
  private previous: string | null = null
  private busy = false
  private disposed = false

  constructor(deps: LayerDeps) {
    this.deps = deps
  }

  get isOpen(): boolean {
    return this.open
  }

  /** The worker is going away: presses still running stop before their next step. */
  dispose(): void {
    this.disposed = true
  }

  async press(press: HotkeyPress): Promise<'opened' | 'closed' | 'busy' | 'failed'> {
    if (this.busy || this.disposed) return 'busy'
    this.busy = true
    try {
      if (this.open && press.orcaFront) {
        this.open = false
        const previous = this.previous
        const shown = this.shown
        this.previous = null
        this.shown = false
        // Focus first: the right to move it comes from the press and fades with new input.
        if (previous) {
          const back = await this.deps.front(previous)
          if (!back) this.deps.log?.('could not give focus back to the previous window')
        }
        if (shown && !this.disposed) await this.deps.hide().catch((error) => this.deps.log?.(`hide failed: ${(error as Error).message}`))
        return 'closed'
      }
      const previous = !press.orcaFront && press.foreground !== '0' ? press.foreground : this.open ? this.previous : null
      const front = await this.deps.front('0')
      if (!front) this.deps.log?.('could not bring Orca to the front')
      if (this.disposed) return 'busy'
      // The panel may already be showing from an earlier press: showing it again keeps it open.
      const shown = await this.deps.show().catch((error) => {
        this.deps.log?.(`show failed: ${(error as Error).message}`)
        return false
      })
      // The layer counts as open only once the panel was shown; else the next press opens again.
      if (!shown && !this.shown) return 'failed'
      this.open = true
      this.previous = previous
      this.shown = true
      return 'opened'
    } finally {
      this.busy = false
    }
  }
}
