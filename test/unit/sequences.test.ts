// Random sequences of presses, questions, slow or failing sends and restarts, on the whole worker
// with a made-up Orca and a made-up clock. After every step: a message reaches a bot at most once,
// only where it was said to or where the person chose, and none disappears unless it was deleted.
// A failure prints the seed and the steps: SEQ_SEED=<seed> node --test test/unit/sequences.test.ts
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { OrcaCli, type RunOptions, type RunResult } from '../../src/bots.ts'
import { createActivate, type WorkerDeps } from '../../src/worker.ts'
import type { PadButton, PadPress } from '../../src/pad.ts'
import type { WalkieState } from '../../src/protocol.ts'

const SEEDS = 60
const STEPS = 50

/** mulberry32 */
const random = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}
const ok = (result: unknown): RunResult => ({ code: 0, stdout: JSON.stringify({ ok: true, result }), stderr: '' })
const refused = (code: string): RunResult => ({ code: 1, stdout: JSON.stringify({ ok: false, error: { code, message: code } }), stderr: '' })
const flush = async () => {
  for (let i = 0; i < 25; i++) await new Promise((r) => setImmediate(r))
}

/** Where a message goes: a bot's chat, or the answer to a question. */
type Target = { bot: string; chat: string | null; ask: string | null }
type Said = {
  for: Target
  deleted?: boolean
  /** Added to or pointed elsewhere: Orca gets another message. */
  changed?: boolean
  /** What Orca got with it without being able to confirm it. */
  unconfirmed?: string | null
  arrived: number
}
type Question = { id: string; parts: number }
type Delivery = 'ok' | 'refused' | 'arrived, unconfirmed' | 'lost, unconfirmed'

async function run(seed: number, steps: string[]): Promise<void> {
  const next = random(seed)
  const pick = <T>(of: readonly T[]): T => of[Math.floor(next() * of.length)]
  let clock = 1_000_000
  let timers: { at: number; fn: () => void }[] = []
  let storage: Record<string, unknown> = {}
  const questions: Record<string, Question | null> = { Orion: null, Atlas: null }
  const said = new Map<string, Said>()
  const byId = new Map<string, { messageId: string; content: string }>()
  let problems: string[] = []
  let delivery: Delivery = 'ok'
  let slow = false
  let held: (() => void)[] = []
  let count = 0
  let generation = 0
  const tokens = (text: string) => [...text.matchAll(/w\d+/g)].map((m) => m[0])

  const arrive = (args: string[], body: string, how: Delivery) => {
    const value = (flag: string) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : null)
    const id = value('--retry-request')!
    const bot = value('--to')!.slice(4)
    const chat = value('--chat')
    const content = JSON.stringify([bot, chat, body])
    const known = byId.get(id)
    if (known && how === 'ok') for (const word of tokens(body)) said.get(word)!.unconfirmed = null
    if (known) return known.content === content ? ok({ messageId: known.messageId }) : refused('request_mismatch')
    if (process.env.SEQ_LOG) steps.push(`  -> ${id.slice(0, 4)} ${content}`)
    byId.set(id, { messageId: `msg_${byId.size + 1}`, content })
    const ask = chat?.startsWith('for-') ? chat.slice(4) : null
    for (const word of tokens(body)) {
      const s = said.get(word)
      if (!s) { problems.push(`${word} was never said`); continue }
      if (s.deleted) problems.push(`${word} was deleted and arrived`)
      // An answer in parts goes out whole again when another part gets another answer, if it was not confirmed.
      const otherPart = /^On "part/.test(body) && s.unconfirmed && s.unconfirmed !== content
      if (s.arrived && !s.changed && !otherPart) problems.push(`${word} arrived twice (now ${content})`)
      s.arrived++
      s.changed = false
      s.unconfirmed = how === 'ok' ? null : content
      if (bot !== s.for.bot || ask !== s.for.ask || (ask === null && chat !== s.for.chat)) problems.push(`${word} was for ${JSON.stringify(s.for)} and went to ${bot} ${chat}`)
    }
    return ok({ messageId: byId.get(id)!.messageId })
  }

  /** The question on screen, and since when. */
  let onScreen: string | null = null
  let askAt = -Infinity
  /** The box on screen, the words that were ever in it, and when some last came back to it. */
  let shown = ''
  let backAt = -Infinity
  const inBox = new Set<string>()
  const paint = (s: WalkieState) => {
    const id = s.ask?.eventId ?? null
    if (id !== onScreen) askAt = clock
    onScreen = id
    for (const t of tokens(s.draft)) {
      if (inBox.has(t) && !tokens(shown).includes(t)) backAt = clock
      inBox.add(t)
    }
    shown = s.draft
  }
  const start = async () => {
    const mine = ++generation
    let onPress!: (p: PadPress) => void
    let onRelease!: (b: PadButton) => void
    const events: { event: string; payload: unknown }[] = []
    const handlers = new Map<string, (input: never) => unknown>()
    const never = new Promise<never>(() => {})
    const cli = async (args: string[], options: RunOptions): Promise<RunResult> => {
      if (mine !== generation) return never
      const verb = args.slice(0, 2).join(' ')
      if (verb === 'bot list') return ok({ bots: [{ name: 'Orion' }, { name: 'Atlas' }] })
      if (verb === 'bot chats') return ok({ chats: ['home', 'garden'].map((c) => ({ id: `${c}-${args.includes('Atlas') ? 'Atlas' : 'Orion'}`, title: c, home: c === 'home', lastActivityAt: 1 })) })
      if (verb === 'bot item') {
        const q = questions[args.includes('Atlas') ? 'Atlas' : 'Orion']
        const decisions = Array.from({ length: q?.parts ?? 0 }, (_, i) => ({ question: `part ${i}?`, replies: [{ label: 'yes', recommended: true }, { label: 'later' }] }))
        return ok({ items: q ? [{ number: 1, title: q.id, status: 'needs_you', chat: { id: `for-${q.id}` }, question: { eventId: q.id, gist: '', decisions } }] : [] })
      }
      if (verb === 'terminal create') return ok({ terminal: { handle: 'term_mail' } })
      if (verb === 'orchestration check') return new Promise((r) => options.signal?.addEventListener('abort', () => r(ok({ messages: [] }))))
      if (verb !== 'orchestration send') return ok({})
      const how = delivery
      if (slow) {
        await new Promise<void>((r) => held.push(r))
        // A process that was killed may have handed the message over first.
        if (mine !== generation) return never
      }
      if (how === 'refused') return refused('bot_paused')
      if (how === 'lost, unconfirmed') return refused('timeout')
      const result = arrive(args, options.input ?? '', how)
      return how === 'ok' ? result : refused('timeout')
    }
    const deps: WorkerDeps = {
      cli: new OrcaCli({ run: cli, worktree: 'id:w' }),
      now: () => clock,
      setTimer: (fn, ms) => {
        const t = { at: clock + ms, fn: () => void (mine === generation && fn()) }
        timers.push(t)
        return { cancel: () => void (timers = timers.filter((x) => x !== t)) }
      },
      sleep: (ms, signal) => new Promise((r) => { timers.push({ at: clock + ms, fn: r }); signal?.addEventListener('abort', () => r()) }),
      voice: { speaking: false, speak: async () => true, stop() {} },
      stt: {
        recording: false,
        available: () => true,
        warm: async () => {},
        start: async () => ({ mic: 'Mic' }),
        stop: async () => ({ text: `w${++count}`, language: 'en', ms: 1 }),
        cancel() {}, onLevel() {}, onPartial() {}, onLoading() {}, dispose() {}
      },
      pad: () => ({ available: () => true, onPress: (l) => void (onPress = l), onRelease: (l: (b: PadButton) => void) => void (onRelease = l), feedback() {}, tap() {}, dispose() {} })
    }
    const orca = {
      storage: { get: async (k: string) => structuredClone(storage[k] ?? null), set: async (k: string, v: unknown) => void (mine === generation && (storage[k] = structuredClone(v))) },
      settings: { get: async (k?: string) => (k ? null : { autoRead: false, spokenHint: false }), set: async () => {}, onDidChange() {} },
      panels: { handle: (n: string, h: (input: never) => unknown) => void handlers.set(n, h), post: (event: string, payload: unknown) => { events.push({ event, payload }); if (event === 'state' && mine === generation) paint(payload as WalkieState) } },
      commands: { register() {} },
      host: { call: async () => ({}) },
      log() {}
    }
    await createActivate(() => deps)(orca as never)
    const request = async (name: string, input: unknown = {}) => handlers.get(name)!(input as never)
    return {
      request,
      events,
      state: async () => (await request('state.get')) as WalkieState,
      listening: async () => ((await request('listening.get')) as { on: boolean }).on,
      down: (button: PadButton) => onPress({ button, foreground: '1', orcaFront: true }),
      up: (button: PadButton) => onRelease(button)
    }
  }

  let w = await start()
  /** Time goes by; the panel says it is there every second. */
  const wait = async (ms: number) => {
    const end = clock + ms
    for (;;) {
      await w.request('ui.visible', { visible: true })
      await flush()
      const due = timers.filter((t) => t.at <= end).sort((a, b) => a.at - b.at)[0]
      const at = Math.min(end, clock + 1_000, due?.at ?? Infinity)
      clock = Math.max(clock, at)
      for (const t of timers.filter((x) => x.at <= clock)) {
        timers = timers.filter((x) => x !== t)
        t.fn()
      }
      await flush()
      if (clock >= end) return
    }
  }
  /** The message being said and who it is for. */
  let recording: Target | null = null
  const look = () => w.state()
  const tap = async (button: PadButton, hold = 40) => {
    w.down(button)
    await wait(hold)
    w.up(button)
    await flush()
  }
  /** The words just said: whose they are, decided when their recording started. */
  const heard = (before: number, target: Target) => {
    for (let i = before + 1; i <= count; i++) said.set(`w${i}`, { for: target, arrived: 0 })
  }

  const actions: Record<string, () => Promise<void>> = {
    talk: async () => {
      const s = await look()
      const was = recording
      const before = count
      if (was) {
        // What is said now is registered before it can leave.
        said.set(`w${before + 1}`, { for: was, arrived: 0 })
        for (const t of tokens(s.draft)) said.get(t)!.changed = true
      }
      await tap('square')
      if (was) {
        recording = null
        if (count === before) said.delete(`w${before + 1}`)
      } else if (await w.listening()) {
        const own = tokens((await w.state()).draft)[0]
        const onScreen = s.ask && clock - askAt >= 600 ? s.ask.eventId : null
        recording = own ? said.get(own)!.for : { bot: s.selected!, chat: s.chat!.home ? null : `garden-${s.selected}`, ask: onScreen }
      }
    },
    keep: async () => {
      if (!recording) return
      const before = count
      for (const t of tokens((await w.state()).draft)) said.get(t)!.changed = true
      await tap('triangle')
      heard(before, recording)
      recording = null
    },
    cross: async () => {
      if (recording) return actions.talk()
      const pressed = await look()
      // The only press that may send words elsewhere: no question on screen, and the notice says what it does.
      const free = pressed.draftFor?.lost && !pressed.ask && /✕ sends them to Orion|✕ sends them to Atlas/.test(pressed.notice ?? '')
      const mine = tokens(pressed.draft).map((t) => said.get(t)!)
      const was = mine.map((m) => m.for)
      if (free) for (const m of mine) Object.assign(m, { for: { ...m.for, ask: null }, changed: true })
      const early = clock - backAt < 600 && !pressed.draftFor?.aside
      const left = new Map([...said].map(([k, s]) => [k, s.arrived]))
      await tap('cross')
      if (free && (await w.state()).draftFor?.lost) mine.forEach((m, i) => (m.for = was[i]))
      if (early) for (const t of tokens(pressed.draft)) if (said.get(t)!.arrived > left.get(t)!) problems.push(`${t} left by a press that came too soon`)
    },
    circle: () => circle(40),
    hold: () => circle(700),
    r1: () => tap('r1'),
    r2: () => tap('r2'),
    here: async () => {
      const s = await look()
      if (!s.draftFor?.elsewhere || !s.draft) return
      const ask = s.ask && clock - askAt >= 600 ? s.ask.eventId : null
      const target = { bot: s.selected!, chat: s.chat!.home ? null : `garden-${s.selected}`, ask }
      await w.request('draft.here')
      for (const t of tokens(s.draft)) Object.assign(said.get(t)!, { for: target, changed: true })
      if (recording) recording = target
    },
    question: async () => {
      const bot = pick(['Orion', 'Atlas'])
      questions[bot] = { id: `q${clock}`, parts: pick([1, 2]) }
      await seen()
    },
    close: async () => {
      questions[pick(['Orion', 'Atlas'])] = null
      if (next() < 0.5) await seen() // else Orca knows and the plugin does not yet
    },
    send: async () => {
      delivery = pick(['ok', 'ok', 'refused', 'arrived, unconfirmed', 'lost, unconfirmed'] as const)
      slow = next() < 0.4
      steps.push(`  (${delivery}${slow ? ', slow' : ''})`)
    },
    arrive: async () => {
      const going = held
      held = []
      for (const go of going) go()
      await flush()
    },
    restart: async () => {
      generation++ // killed: nothing it had under way goes on
      held = []
      timers = []
      recording = null
      w = await start()
      askAt = -Infinity // it was on screen before: nothing new came under the thumb
      await wait(50)
    }
  }
  const seen = async () => {
    await wait(20_000)
  }
  const circle = async (hold: number) => {
    const s = await look()
    const early = clock - backAt < 600
    const from = w.events.length
    await tap('circle', hold)
    const what = w.events.slice(from).filter((e) => e.event === 'cancelled').map((e) => (e.payload as { what: string }).what)
    if (what.includes('deleted')) {
      if (early) problems.push('Circle deleted a message that had just come back')
      for (const t of tokens(s.draft)) said.get(t)!.deleted = true
    }
    if (what.includes('discarded')) recording = null
  }

  await wait(1_000)
  const names = ['talk', 'talk', 'talk', 'keep', 'cross', 'cross', 'cross', 'circle', 'hold', 'r1', 'r2', 'here', 'question', 'question', 'close', 'send', 'send', 'arrive', 'arrive', 'restart']
  for (let i = 0; i < STEPS; i++) {
    const name = pick(names)
    const pause = pick([310, 310, 700, 1_100])
    steps.push(`${name}, ${pause} ms`)
    if (process.env.SEQ_LOG) steps.push(`  [${onScreen}] ${JSON.stringify(storage.draftFor)} ${(await w.state()).notice}`)
    const before = shown
    await actions[name]()
    await flush()
    const s = await look()
    if (name === 'restart') backAt = -Infinity
    // Words that are being sent are still somewhere: the storage has them all.
    const kept = JSON.stringify([storage.draft, storage.draftFor, storage.asksNav])
    for (const [word, m] of said) {
      if (!m.arrived && !m.deleted && !new RegExp(`\\b${word}\\b`).test(kept)) problems.push(`${word} disappeared (box before: "${before}", now: "${s.draft}")`)
    }
    assert.deepEqual(problems, [])
    await wait(pause)
  }
  generation++
}

test('random sequences: each message arrives at most once, only where it is for, and none disappears', async () => {
  const only = Number(process.env.SEQ_SEED)
  for (const seed of only ? [only] : Array.from({ length: SEEDS }, (_, i) => i + 1)) {
    const steps: string[] = []
    try {
      await run(seed, steps)
    } catch (error) {
      throw new Error(`seed ${seed}, after:\n${steps.join('\n')}\n${(error as Error).message}`, { cause: error })
    }
  }
})
