// A worker mounted on Orca's mock host with everything outside it scripted: the `orca` CLI, the
// voice, the transcriber, the keys and the controller. Invented bots only.
import { mockHost, mountWorker } from 'orca/testing'
import { OrcaCli, type RunOptions, type RunResult } from '../../src/bots.ts'
import type { HotkeyPress } from '../../src/hotkey.ts'
import type { PadButton, PadPress } from '../../src/pad.ts'
import type { WalkieState } from '../../src/protocol.ts'
import type { SttLost } from '../../src/stt.ts'
import { createActivate, deactivate, type WorkerDeps } from '../../src/worker.ts'

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))
export const settle = () => sleep(25)

export const ok = (result: unknown): RunResult => ({ code: 0, stdout: JSON.stringify({ ok: true, result }), stderr: '' })
/** The value of a flag of a CLI call. */
export const after = (args: string[], flag: string) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : null)
export const refused = (code: string, message = code): RunResult => ({ code: 1, stdout: JSON.stringify({ ok: false, error: { code, message } }), stderr: '' })

export const question = (id: string, over: Record<string, unknown> = {}) => ({
  number: 7,
  title: `Question ${id}`,
  status: 'needs_you',
  chat: { id: 'chat-item' },
  question: { eventId: id, gist: '', decisions: [{ question: `¿Sigo con ${id}?`, replies: [{ label: 'Sí', recommended: true }, { label: 'Más tarde' }] }] },
  ...over
})

export type Options = {
  bots?: unknown[]
  items?: unknown[]
  settings?: Record<string, unknown>
  storage?: Record<string, unknown>
  transcript?: string
  /** No controller plugged in. */
  noPad?: boolean
  noStt?: boolean
  overlay?: WorkerDeps['overlay']
  /** Timers of at least this long are fired by hand (`fireTimers`), not by the clock. */
  holdTimersFrom?: number
  /** Answers a CLI call itself (undefined: the default answer). */
  cli?: (args: string[], options: RunOptions) => RunResult | Promise<RunResult> | undefined
  voice?: Partial<WorkerDeps['voice']>
  /** The worker's own pauses (looking again whether an agent stopped); absent: the clock. */
  sleep?: WorkerDeps['sleep']
  /** What the transcriber's `start` does before it opens the microphone (throw to fail). */
  onStart?: () => Promise<void> | void
  /** What the transcriber's `stop` does before it gives the words (wait, or throw to fail). */
  onStop?: () => Promise<void> | void
}

/** Mounts, runs `body` and always stops the worker, so a failed assertion never leaves it running. */
export async function withWalkie(options: Options, body: (w: Awaited<ReturnType<typeof mountWalkie>>) => Promise<void>): Promise<void> {
  const w = await mountWalkie(options)
  try {
    await body(w)
  } finally {
    await w.worker.deactivate()
  }
}

async function mountWalkie(options: Options = {}) {
  const calls: string[][] = []
  const spoken: string[] = []
  const feedback: string[] = []
  const taps: string[] = []
  const sttCalls: string[] = []
  const stops = { count: 0 }
  const world = { items: options.items ?? [], transcript: options.transcript ?? 'Hola, ¿cómo va todo?' }
  let sends = 0
  let onPress: (p: PadPress) => void = () => {}
  let onRelease: (b: PadButton) => void = () => {}
  let onConnection: (connected: boolean) => void = () => {}
  let onKey: (p: HotkeyPress) => void = () => {}
  let onLoading: (loading: boolean) => void = () => {}
  let onMic: (mic: string) => void = () => {}
  let onLost: (lost: SttLost) => void = () => {}
  const held: { fn: () => void; ms: number }[] = []

  const run = async (args: string[], runOptions: RunOptions): Promise<RunResult> => {
    calls.push(args)
    const own = await options.cli?.(args, runOptions)
    if (own) return own
    const verb = args.slice(0, 2).join(' ')
    if (verb === 'bot list') return ok({ bots: options.bots ?? [{ name: 'Orion', specialty: 'Design' }, { name: 'Atlas', specialty: 'Finance butler' }] })
    if (verb === 'bot item') return ok({ items: args.includes('Orion') ? world.items : [] })
    if (verb === 'bot chats') return ok({ chats: [] })
    if (verb === 'plugin list') return ok({ plugins: [{ key: 'local.walkie', status: 'running' }] })
    if (verb === 'terminal create') return ok({ terminal: { handle: 'term_mail' } })
    if (verb === 'orchestration send') return ok({ messageId: `msg_${++sends}` })
    if (verb === 'orchestration check') return new Promise((resolve) => runOptions.signal?.addEventListener('abort', () => resolve(ok({ messages: [] }))))
    return ok({})
  }
  const stt = {
    recording: false,
    available: () => true,
    warm: async () => void sttCalls.push('warm'),
    async start() {
      sttCalls.push('start')
      await options.onStart?.()
      stt.recording = true
      return { mic: 'Test microphone' }
    },
    async stop() {
      sttCalls.push('stop')
      stt.recording = false
      await options.onStop?.()
      return { text: world.transcript, language: 'es', ms: 5 }
    },
    cancel() {
      sttCalls.push('cancel')
      stt.recording = false
    },
    onLevel() {},
    onPartial() {},
    onLoading: (l: (loading: boolean) => void) => void (onLoading = l),
    onMic: (l: (mic: string) => void) => void (onMic = l),
    onLost: (l: (lost: SttLost) => void) => void (onLost = l),
    dispose() {}
  }
  const main = {
    default: createActivate(() => ({
      cli: new OrcaCli({ run, worktree: 'id:repo::C:/src/app' }),
      voice: { speaking: false, speak: async (text: string) => (spoken.push(text), true), stop: () => void stops.count++, ...options.voice },
      hotkey: (press) => ((onKey = press), { front: async () => true, key: (a) => (a === 'open' ? 'F13' : undefined), dispose: () => {} }),
      stt: options.noStt ? undefined : stt,
      overlay: options.overlay,
      ...(options.sleep ? { sleep: options.sleep } : {}),
      ...(options.holdTimersFrom === undefined
        ? {}
        : {
            setTimer: (fn: () => void, ms: number) => {
              if (ms < options.holdTimersFrom!) {
                const t = setTimeout(fn, ms)
                return { cancel: () => clearTimeout(t) }
              }
              const t = { fn, ms }
              held.push(t)
              return { cancel: () => void (held.includes(t) && held.splice(held.indexOf(t), 1)) }
            }
          }),
      pad: options.noPad
        ? undefined
        : () => ({
            available: () => true,
            onPress: (l) => void (onPress = l),
            onRelease: (l: (b: PadButton) => void) => void (onRelease = l),
            onConnection: (l: (connected: boolean) => void) => void (onConnection = l),
            feedback: (kind) => void feedback.push(kind),
            tap: (k) => void taps.push(k),
            dispose: () => {}
          })
    })),
    deactivate
  }
  const host = mockHost({ settings: { volume: 15, ...options.settings }, storage: options.storage as never, results: { 'commands.run': { ran: true } } })
  const worker = await mountWorker(main, { host })
  const state = async () => (await worker.request('state.get')) as WalkieState
  for (let i = 0; i < 100 && !(await state()).bots.length; i++) await sleep(10)
  await sleep(30)
  const FRONT = { foreground: '99', orcaFront: true }
  const BEHIND = { foreground: '4242', orcaFront: false }
  return {
    worker, host, world, calls, spoken, feedback, taps, sttCalls, stops, state,
    sent: () => calls.filter((c) => c[1] === 'send' && c[0] === 'orchestration'),
    show: (visible = true) => worker.request('ui.visible', { visible }),
    listening: async () => ((await worker.request('listening.get')) as { on: boolean }).on,
    down: (button: PadButton, where: 'front' | 'behind' = 'front') => onPress({ button, ...(where === 'front' ? FRONT : BEHIND) }),
    up: (button: PadButton) => onRelease(button),
    /** One short press of a controller button. */
    tap: (button: PadButton, where: 'front' | 'behind' = 'front') => {
      onPress({ button, ...(where === 'front' ? FRONT : BEHIND) })
      onRelease(button)
    },
    key: (action: HotkeyPress['action'], where: 'front' | 'behind' = 'front') => onKey({ action, ...(where === 'front' ? FRONT : BEHIND) }),
    connection: (connected: boolean) => onConnection(connected),
    /** The transcriber starts (true) or ends loading its model. */
    loading: (loading: boolean) => onLoading(loading),
    /** The transcriber says which microphone Windows gives it. */
    micName: (mic: string) => onMic(mic),
    sttLost: (lost: SttLost) => onLost(lost),
    fireTimers: (ms: number) => {
      const due = held.filter((t) => t.ms === ms)
      for (const t of due) {
        held.splice(held.indexOf(t), 1)
        t.fn()
      }
      return due.length
    }
  }
}

export type Sent = { to: string | null; chat: string | null; id: string | null; body: string }
/** `orchestration send`, recorded; `answer` decides what Orca says to the n-th one. */
export const sends = (answer: (n: number) => RunResult | Promise<RunResult> | undefined = () => undefined) => {
  const list: Sent[] = []
  return {
    list,
    cli: (args: string[], options: RunOptions) => {
      if (args[0] !== 'orchestration' || args[1] !== 'send') return undefined
      list.push({ to: after(args, '--to'), chat: after(args, '--chat'), id: after(args, '--retry-request'), body: options.input ?? '' })
      return answer(list.length) ?? ok({ messageId: `msg_${list.length}` })
    }
  }
}

/** Past the worker's 300 ms "same press" window. */
export const nextPress = () => sleep(340)
