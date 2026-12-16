/**
 * Local speech-to-text: one Python process (src/stt/server.py, Whisper through faster-whisper,
 * installed by scripts/install-stt.ps1) that records the default microphone and transcribes
 * Spanish or English on this PC. Started on the first Talk, stopped after `idleMs` without use
 * so it gives the GPU back (a game may need it). Every command has a deadline; a process that
 * misses one is killed (only that one, by its own handle) and its waiters fail.
 */
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { collapseRepeats } from './text.ts'

export type SttMessage =
  /** It takes commands (and records) already; the model is still loading. */
  | { event: 'up'; mic: string }
  | { event: 'ready'; model: string; device: string; compute: string }
  | { event: 'started'; mic: string }
  | { event: 'level'; rms: number }
  | { event: 'partial'; text: string }
  | { event: 'text'; text: string; language: string; ms: number; seconds?: number }
  | { event: 'error'; message: string; fatal?: boolean; code?: string; mic?: string }
  | { event: 'cancelled' }

/** The part of a ChildProcess this class uses; tests pass a fake. */
export type SttProcess = {
  stdin: { write(chunk: string): unknown; end(): void; on(event: 'error', listener: (error: Error) => void): unknown } | null
  stdout: { setEncoding(encoding: 'utf8'): unknown; on(event: 'data', listener: (chunk: string) => void): unknown } | null
  on(event: 'exit', listener: (code: number | null) => void): unknown
  on(event: 'error', listener: (error: Error) => void): unknown
  kill(): boolean
}
export type SpawnStt = () => SttProcess

/** A recording that ended by itself: the microphone stopped giving sound, or the transcriber died. */
export type SttLost = { reason: 'mic-lost' | 'engine'; mic: string }
export type Transcript = { text: string; language: string; ms: number }

/** What the worker needs from a transcriber. */
export type SttPort = {
  /** True when the local engine is installed (nothing is started to know). */
  available(): boolean
  start(options: { language: string; hotwords: string }): Promise<{ mic: string }>
  /** Loads the model now (the open key does it) so the first Talk starts at once. */
  warm(): Promise<void>
  stop(): Promise<Transcript>
  cancel(): void
  readonly recording: boolean
  onLevel(listener: (rms: number) => void): void
  onPartial(listener: (text: string) => void): void
  /** A recording ended by itself (microphone unplugged, process gone); what was heard can still be asked for with `stop`. */
  onLost?(listener: (lost: SttLost) => void): void
  /** Called once when the engine is loading (first use) so the UI can say so. */
  onLoading(listener: (loading: boolean) => void): void
  /** The microphone Windows gives it, told before the first recording. */
  onMic?(listener: (mic: string) => void): void
  dispose(): void
}

export const STT_ROOT = join(process.env.LOCALAPPDATA ?? '', 'walkie', 'stt')
export const STT_PYTHON = join(STT_ROOT, 'venv', 'Scripts', 'python.exe')
const SERVER = fileURLToPath(new URL('./stt/server.py', import.meta.url))

export const spawnServer: SpawnStt = () =>
  spawn(STT_PYTHON, ['-I', '-u', SERVER], {
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'ignore'],
    env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' }
  })

/** `code`: `no-mic` (Windows has none), `mic-failed` (`mic` did not open), else the transcriber itself. */
export class SttError extends Error {
  readonly code: string
  readonly mic: string
  constructor(message: string, code = 'engine', mic = '') {
    super(message)
    this.code = code
    this.mic = mic
  }
}

export type LocalSttOptions = {
  spawn?: SpawnStt
  /** Overrides the installed check (tests). */
  installed?: () => boolean
  /** Unload the model after this long without use. */
  idleMs?: number
  /** First start loads a 1.6 GB model: generous. */
  loadMs?: number
  /** Transcribing the longest recording. */
  transcribeMs?: number
  log?: (message: string) => void
}

type Waiter = { events: SttMessage['event'][]; resolve: (m: SttMessage) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }

export class LocalStt implements SttPort {
  private readonly spawnServer: SpawnStt
  private readonly isInstalled: () => boolean
  private readonly idleMs: number
  private readonly loadMs: number
  private readonly transcribeMs: number
  private readonly log: (message: string) => void
  private child: SttProcess | null = null
  /** The process takes commands; the model is loaded. */
  private up: Promise<void> | null = null
  private ready: Promise<void> | null = null
  private loaded = false
  private buffer = ''
  private waiters: Waiter[] = []
  private idleTimer: ReturnType<typeof setTimeout> | null = null
  private levelListeners: ((rms: number) => void)[] = []
  private partialListeners: ((text: string) => void)[] = []
  private loadingListeners: ((loading: boolean) => void)[] = []
  private lostListeners: ((lost: SttLost) => void)[] = []
  private micListeners: ((mic: string) => void)[] = []
  private mic = ''
  private disposed = false
  recording = false

  constructor(options: LocalSttOptions = {}) {
    this.spawnServer = options.spawn ?? spawnServer
    this.isInstalled = options.installed ?? (() => existsSync(STT_PYTHON))
    this.idleMs = options.idleMs ?? 10 * 60_000
    this.loadMs = options.loadMs ?? 180_000
    this.transcribeMs = options.transcribeMs ?? 90_000
    this.log = options.log ?? (() => {})
  }

  available(): boolean {
    return !this.disposed && this.isInstalled()
  }
  onLevel(listener: (rms: number) => void): void {
    this.levelListeners.push(listener)
  }
  onPartial(listener: (text: string) => void): void {
    this.partialListeners.push(listener)
  }
  onLoading(listener: (loading: boolean) => void): void {
    this.loadingListeners.push(listener)
  }
  onLost(listener: (lost: SttLost) => void): void {
    this.lostListeners.push(listener)
  }

  onMic(listener: (mic: string) => void): void {
    this.micListeners.push(listener)
  }

  /** Records at once, also while the model loads: what is said meanwhile is transcribed when it is ready. */
  async start(options: { language: string; hotwords: string }): Promise<{ mic: string }> {
    if (this.disposed) throw new SttError('the transcriber was closed')
    this.clearIdle()
    this.ensure().catch(() => {})
    try {
      await this.up
      const started = this.wait(['started'], 15_000)
      this.send({ cmd: 'start', language: options.language, hotwords: options.hotwords })
      const message = (await started) as Extract<SttMessage, { event: 'started' }>
      this.recording = true
      this.mic = message.mic
      return { mic: message.mic }
    } catch (error) {
      this.armIdle()
      throw error
    }
  }

  async warm(): Promise<void> {
    if (this.disposed) return
    this.clearIdle()
    try {
      await this.ensure()
    } finally {
      if (!this.recording) this.armIdle()
    }
  }

  async stop(): Promise<Transcript> {
    if (!this.child || !this.recording) return { text: '', language: '', ms: 0 }
    this.recording = false
    const done = this.wait(['text'], this.transcribeMs + (this.loaded ? 0 : this.loadMs))
    this.send({ cmd: 'stop' })
    try {
      const message = (await done) as Extract<SttMessage, { event: 'text' }>
      return { text: collapseRepeats(message.text), language: message.language, ms: message.ms }
    } finally {
      this.armIdle()
    }
  }

  cancel(): void {
    if (!this.child) return
    this.recording = false
    try {
      this.send({ cmd: 'cancel' })
    } catch {}
    this.armIdle()
  }

  dispose(): void {
    this.disposed = true
    this.clearIdle()
    this.recording = false
    const child = this.child
    if (child) {
      try {
        child.stdin?.write(JSON.stringify({ cmd: 'quit' }) + '\n')
        child.stdin?.end()
      } catch {}
      const timer = setTimeout(() => this.kill(child), 2_000)
      timer.unref?.()
      child.on('exit', () => clearTimeout(timer))
    }
    this.fail(new SttError('the transcriber was closed'))
    this.child = null
    this.up = null
    this.ready = null
  }

  // ---------------------------------------------------------------------------------------

  private ensure(): Promise<void> {
    if (this.child && this.ready) return this.ready
    if (!this.isInstalled()) return (this.up = Promise.reject(new SttError('the local transcriber is not installed (run scripts/install-stt.ps1)')))
    const child = this.spawnServer()
    this.child = child
    this.buffer = ''
    child.stdout?.setEncoding('utf8')
    child.stdout?.on('data', (chunk) => this.onData(chunk))
    child.stdin?.on('error', () => {})
    child.on('error', (error) => this.onGone(child, `could not start: ${error.message}`))
    child.on('exit', (code) => this.onGone(child, `stopped (${code})`))
    for (const l of this.loadingListeners) l(true)
    this.log('transcriber: loading the model')
    this.loaded = false
    const up = this.wait(['up', 'ready'], this.loadMs).then(() => {})
    up.catch(() => {})
    this.up = up
    const ready = this.wait(['ready'], this.loadMs).then(
      (message) => {
        const m = message as Extract<SttMessage, { event: 'ready' }>
        this.log(`transcriber: ready (${m.model} on ${m.device}, ${m.compute})`)
        this.loaded = true
        for (const l of this.loadingListeners) l(false)
      },
      (error) => {
        for (const l of this.loadingListeners) l(false)
        this.kill(child)
        throw error
      }
    )
    this.ready = ready
    return ready
  }

  private send(command: Record<string, unknown>): void {
    if (!this.child?.stdin) throw new SttError('the transcriber is not running')
    this.child.stdin.write(JSON.stringify(command) + '\n')
  }

  private wait(events: SttMessage['event'][], ms: number): Promise<SttMessage> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiters = this.waiters.filter((w) => w.timer !== timer)
        const child = this.child
        reject(new SttError(`the transcriber did not answer in ${Math.round(ms / 1000)} s`))
        if (child) this.kill(child)
      }, ms)
      this.waiters.push({ events, resolve, reject, timer })
    })
  }

  private onData(chunk: string): void {
    this.buffer += chunk
    let at: number
    while ((at = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, at).trim()
      this.buffer = this.buffer.slice(at + 1)
      if (!line) continue
      let message: SttMessage
      try {
        message = JSON.parse(line) as SttMessage
      } catch {
        continue
      }
      this.onMessage(message)
    }
  }

  private onMessage(message: SttMessage): void {
    if (message.event === 'level') {
      for (const l of this.levelListeners) l(message.rms)
      return
    }
    if (message.event === 'partial') {
      for (const l of this.partialListeners) l(collapseRepeats(message.text))
      return
    }
    if (message.event === 'error' && message.code === 'mic-lost') {
      // The recording it belongs to still holds what was heard: `stop` gives it.
      if (this.recording) for (const l of this.lostListeners) l({ reason: 'mic-lost', mic: message.mic || this.mic })
      return
    }
    if (message.event === 'error') {
      this.log(`transcriber error: ${message.message}`)
      // A microphone that fails says nothing of the model, which goes on loading.
      this.fail(new SttError(message.message, message.code, message.mic), !message.fatal)
      if (message.fatal && this.child) this.kill(this.child)
      return
    }
    if (message.event === 'up' && message.mic) for (const l of this.micListeners) l(message.mic)
    const waiting = this.waiters.filter((w) => w.events.includes(message.event))
    // `ready` is for everyone waiting for the process; an answer is for the first who asked.
    for (const waiter of message.event === 'ready' ? waiting : waiting.slice(0, 1)) {
      this.waiters.splice(this.waiters.indexOf(waiter), 1)
      clearTimeout(waiter.timer)
      waiter.resolve(message)
    }
  }

  /** Fails who waits for an answer; `keepLoading`: not who waits for the process or its model. */
  private fail(error: Error, keepLoading = false): void {
    const waiters = this.waiters.filter((w) => !keepLoading || !w.events.includes('ready'))
    this.waiters = this.waiters.filter((w) => !waiters.includes(w))
    for (const w of waiters) {
      clearTimeout(w.timer)
      w.reject(error)
    }
  }

  private onGone(child: SttProcess, why: string): void {
    if (this.child !== child) return
    this.log(`transcriber ${why}`)
    this.child = null
    this.up = null
    this.ready = null
    const wasRecording = this.recording
    this.recording = false
    this.clearIdle()
    this.fail(new SttError(`the transcriber ${why}`))
    if (wasRecording) for (const l of this.lostListeners) l({ reason: 'engine', mic: this.mic })
  }

  private readonly killed = new WeakSet<SttProcess>()

  private kill(child: SttProcess): void {
    if (this.killed.has(child)) return
    this.killed.add(child)
    try {
      child.kill()
    } catch {}
  }

  private armIdle(): void {
    this.clearIdle()
    if (this.disposed || !this.child) return
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null
      const child = this.child
      if (!child || this.recording) return
      this.log('transcriber: unloaded after idling')
      try {
        child.stdin?.write(JSON.stringify({ cmd: 'quit' }) + '\n')
      } catch {}
      const timer = setTimeout(() => this.kill(child), 2_000)
      timer.unref?.()
      child.on('exit', () => clearTimeout(timer))
    }, this.idleMs)
    this.idleTimer.unref?.()
  }

  private clearIdle(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer)
    this.idleTimer = null
  }
}
