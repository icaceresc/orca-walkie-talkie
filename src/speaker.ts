/**
 * One Windows PowerShell 5.1 helper that plays MP3s and speaks with Windows voices. Started on first use (a cold start costs ~1.5 s), stopped after `idleMs` without work
 * and on dispose. Every command has a deadline; a helper that misses one, breaks its pipe or does
 * not stop in time is killed (only that one, by its own handle) and its waiters fail.
 */
import { spawn } from 'node:child_process'
import { SPEAKER_SCRIPT } from './speaker-script.ts'

/** The part of a ChildProcess this class uses; tests pass a fake. */
export type HelperProcess = {
  stdin: {
    write(chunk: string, callback?: (error?: Error | null) => void): unknown
    end(): void
    on(event: 'error', listener: (error: Error) => void): unknown
  } | null
  stdout: { setEncoding(encoding: 'utf8'): unknown; on(event: 'data', listener: (chunk: string) => void): unknown } | null
  on(event: 'exit', listener: (code: number | null) => void): unknown
  on(event: 'error', listener: (error: Error) => void): unknown
  kill(): boolean
}
export type SpawnHelper = () => HelperProcess

export type HelperMessage = {
  id: string
  event: 'ready' | 'voice' | 'done' | 'error'
  code?: string
  message?: string
  stopped?: boolean
  voice?: string
  matched?: boolean
  voices?: { name: string; culture: string; enabled: boolean }[]
}

export const spawnPowerShell: SpawnHelper = () =>
  spawn(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(SPEAKER_SCRIPT, 'utf16le').toString('base64')],
    { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] }
  )

const b64 = (s: string) => Buffer.from(s, 'utf8').toString('base64')

export class HelperError extends Error {
  code: string
  constructor(code: string, message: string) {
    super(message)
    this.code = code
  }
}

type Kind = 'play' | 'say' | 'voices'
type Waiter = {
  kind: Kind
  child: HelperProcess
  resolve: (message: HelperMessage) => void
  reject: (error: Error) => void
  onVoice?: (message: HelperMessage) => void
  timer: ReturnType<typeof setTimeout>
}

export type SpeakerOptions = {
  spawn?: SpawnHelper
  idleMs?: number
  /** How long Stop may take before the helper is killed. */
  stopMs?: number
  log?: (message: string) => void
}

export class Speaker {
  private readonly spawnHelper: SpawnHelper
  private readonly idleMs: number
  private readonly stopMs: number
  private readonly log: (message: string) => void
  private child: HelperProcess | null = null
  private buffer = ''
  private nextId = 1
  private readonly waiters = new Map<string, Waiter>()
  private idleTimer: ReturnType<typeof setTimeout> | null = null
  /** The Stop watchdog and the play/say commands outstanding when Stop was issued. */
  private stopWatch: { timer: ReturnType<typeof setTimeout>; ids: Set<string> } | null = null

  constructor(options: SpeakerOptions = {}) {
    this.spawnHelper = options.spawn ?? spawnPowerShell
    this.idleMs = options.idleMs ?? 120_000
    this.stopMs = options.stopMs ?? 3_000
    this.log = options.log ?? (() => {})
  }

  /** True while the helper process runs. */
  get running(): boolean {
    return this.child !== null
  }

  /** Plays an MP3 file at `volume` (0-100); resolves when it ends or is stopped. */
  async play(file: string, volume: number): Promise<{ stopped: boolean }> {
    const done = await this.command('play', (id) => `play ${id} ${clampInt(volume, 0, 100)} ${b64(file)}`, 180_000)
    return { stopped: done.stopped === true }
  }

  /** Speaks with a Windows voice of `lang` (else the default voice); resolves when done. */
  async say(lang: string, text: string, rate: number, volume: number): Promise<{ stopped: boolean; voice: string; matched: boolean }> {
    let voice = ''
    let matched = false
    const done = await this.command(
      'say',
      (id) => `say ${id} ${lang.replace(/[^a-z]/gi, '') || 'en'} ${clampInt(rate / 10, -10, 10)} ${clampInt(volume, 0, 100)} ${b64(text)}`,
      60_000 + text.length * 150,
      (m) => ((voice = m.voice ?? ''), (matched = m.matched === true))
    )
    return { stopped: done.stopped === true, voice, matched }
  }

  async voices(): Promise<NonNullable<HelperMessage['voices']>> {
    return (await this.command('voices', (id) => `voices ${id}`, 15_000)).voices ?? []
  }

  /**
   * Ends what is playing or speaking. If those commands (only those) have not ended within
   * `stopMs`, the helper is killed; the watchdog disarms as soon as they end.
   */
  stop(): void {
    const child = this.child
    if (!child) return
    this.write(child, 'stop')
    const ids = [...this.waiters].filter(([, w]) => w.child === child && (w.kind === 'play' || w.kind === 'say')).map(([id]) => id)
    if (!ids.length) return
    if (this.stopWatch) {
      for (const id of ids) this.stopWatch.ids.add(id)
      return
    }
    const watch = {
      ids: new Set(ids),
      timer: setTimeout(() => {
        if (this.stopWatch === watch) this.stopWatch = null
        if (this.child === child && [...watch.ids].some((id) => this.waiters.has(id))) this.kill(child, 'did not stop in time')
      }, this.stopMs)
    }
    watch.timer.unref?.()
    this.stopWatch = watch
  }

  /** A command ended: disarm the Stop watchdog once everything it watches has ended. */
  private settled(id: string): void {
    const watch = this.stopWatch
    if (!watch) return
    watch.ids.delete(id)
    if (!watch.ids.size) {
      clearTimeout(watch.timer)
      this.stopWatch = null
    }
  }

  /** Stops the helper now (deactivate). */
  dispose(): void {
    if (this.child) this.kill(this.child, 'disposed')
  }

  private command(kind: Kind, line: (id: string) => string, deadlineMs: number, onVoice?: (m: HelperMessage) => void): Promise<HelperMessage> {
    const child = this.ensureChild()
    const id = String(this.nextId++)
    this.cancelIdle()
    return new Promise<HelperMessage>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.waiters.get(id)?.child === child) this.kill(child, `missed the ${kind} deadline`)
      }, deadlineMs)
      timer.unref?.()
      this.waiters.set(id, { kind, child, resolve, reject, onVoice, timer })
      this.write(child, line(id))
    })
  }

  private write(child: HelperProcess, line: string): void {
    try {
      child.stdin?.write(`${line}\n`, (error) => {
        if (error) this.kill(child, `pipe broke: ${error.message}`)
      })
    } catch (error) {
      this.kill(child, `pipe broke: ${(error as Error).message}`)
    }
  }

  private ensureChild(): HelperProcess {
    if (this.child) return this.child
    const child = this.spawnHelper()
    this.child = child
    this.buffer = ''
    this.log('speaker helper started')
    child.stdout?.setEncoding('utf8')
    child.stdout?.on('data', (chunk) => this.onData(chunk))
    child.stdin?.on('error', (error) => this.kill(child, `pipe broke: ${error.message}`))
    child.on('error', (error) => this.onExit(child, `could not start: ${error.message}`))
    child.on('exit', (code) => this.onExit(child, `exited (${code})`))
    return child
  }

  private onData(chunk: string): void {
    this.buffer += chunk
    let newline: number
    while ((newline = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, newline).trim()
      this.buffer = this.buffer.slice(newline + 1)
      if (!line) continue
      let message: HelperMessage
      try {
        message = JSON.parse(line) as HelperMessage
      } catch {
        this.log(`speaker helper said: ${line.slice(0, 200)}`)
        continue
      }
      const id = String(message.id)
      const waiter = this.waiters.get(id)
      if (!waiter) continue
      if (message.event === 'voice') {
        waiter.onVoice?.(message)
        continue
      }
      if (message.event !== 'done' && message.event !== 'error') continue
      this.waiters.delete(id)
      clearTimeout(waiter.timer)
      this.settled(id)
      if (message.event === 'error') waiter.reject(new HelperError(message.code ?? 'helper_error', message.message ?? 'speaker helper error'))
      else waiter.resolve(message)
      if (!this.waiters.size) this.scheduleIdle()
    }
  }

  /** Fails the waiters of `child` and forgets it if it is the current helper. */
  private onExit(child: HelperProcess, why: string): void {
    for (const [id, waiter] of this.waiters) {
      if (waiter.child !== child) continue
      clearTimeout(waiter.timer)
      waiter.reject(new HelperError('helper_stopped', `the speaker helper ${why}`))
      this.waiters.delete(id)
    }
    if (this.child !== child) return
    this.child = null
    this.cancelIdle()
    if (this.stopWatch) clearTimeout(this.stopWatch.timer)
    this.stopWatch = null
    this.log(`speaker helper ${why}`)
  }

  private kill(child: HelperProcess, why: string): void {
    this.onExit(child, why)
    try {
      child.stdin?.end()
    } catch {}
    try {
      child.kill()
    } catch {}
  }

  private scheduleIdle(): void {
    this.cancelIdle()
    const child = this.child
    if (!child) return
    this.idleTimer = setTimeout(() => {
      if (!this.waiters.size && this.child === child) this.kill(child, 'stopped after idling')
    }, this.idleMs)
    this.idleTimer.unref?.()
  }

  private cancelIdle(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer)
    this.idleTimer = null
  }
}

function clampInt(value: number, min: number, max: number): number {
  const n = Math.round(Number.isFinite(value) ? value : 0)
  return Math.max(min, Math.min(max, n))
}
