// Random sequences of presses, questions, slow or failing sends and restarts, on the whole worker
// with a made-up Orca and a made-up clock. After every step: a message reaches a bot at most once,
// only where it was said to or where the person chose, none disappears unless it was deleted, and an
// answer carries the option that was highlighted, goes to the chat that asked and is given once. The
// text on screen is always of the chat on screen, and its last one once it was read. What arrived, which questions are open and what
// each chat holds is asked of the made-up Orca, never of the plugin.
// A failure prints the seed and the steps: SEQ_SEED=<seed> node --test test/unit/sequences.test.ts
// SEQ_SEEDS=<how many> runs more of them.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { OrcaCli, type RunOptions, type RunResult } from '../../src/bots.ts'
import { createActivate, type WorkerDeps } from '../../src/worker.ts'
import type { PadButton, PadPress } from '../../src/pad.ts'
import type { WalkieState } from '../../src/protocol.ts'
import { FakeChats } from './chats.ts'

const SEEDS = Number(process.env.SEQ_SEEDS) || 150
const STEPS = 60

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
type Target = { bot: string; chat: string | null; ask: string | null; part?: number }
type Said = {
  for: Target
  deleted?: boolean
  /** The part of the question they answered got another answer. */
  replaced?: boolean
  /** Added to or pointed elsewhere: Orca gets another message. */
  changed?: boolean
  /** What Orca got with it without being able to confirm it. */
  unconfirmed?: string | null
  arrived: number
}
/** `chat`: where it was asked; one `for-…` is not listed by Orca, so its answer goes by mail. */
type Question = { id: string; parts: number; chat: string }
type Delivery = 'ok' | 'refused' | 'arrived, unconfirmed' | 'lost, unconfirmed'

async function run(seed: number, steps: string[]): Promise<void> {
  const next = random(seed)
  const pick = <T>(of: readonly T[]): T => of[Math.floor(next() * of.length)]
  let clock = 1_000_000
  let timers: { at: number; fn: () => void }[] = []
  let storage: Record<string, unknown> = {}
  const questions: Record<string, Question | null> = { Orion: null, Atlas: null }
  const said = new Map<string, Said>()
  const chats = new FakeChats()
  /** The last option given to each part of a question. */
  const chosen: Record<string, string> = {}
  /** The questions whose answer got to their bot. */
  const given = new Set<string>()
  /** The questions whose answer Orca confirmed to the plugin that is running. */
  const confirmed = new Set<string>()
  /** Where each question was asked, and the last answer that got there since its options last changed. */
  const askedIn: Record<string, string> = {}
  const lastAnswer: Record<string, string> = {}
  const byId = new Map<string, { messageId: string; content: string }>()
  let problems: string[] = []
  let delivery: Delivery = 'ok'
  let slow = false
  /** Orca does not let the chats be read. */
  let blind = false
  /** Reads of chats take long: each gives what the chat said when it was asked. */
  let lazy = false
  let reading: (() => void)[] = []
  let texts = 0
  /** The sends under way: `go` ends them, `lands` is the message getting there by itself. */
  let held: { go: () => void; lands: () => void }[] = []
  let count = 0
  let killed = false
  let generation = 0
  const tokens = (text: string) => [...text.matchAll(/w\d+/g)].map((m) => m[0])

  /** A message got to a bot: it had to be there, once. */
  const land = (bot: string, chat: string | null, body: string, how: Delivery) => {
    const content = JSON.stringify([bot, chat, body])
    if (process.env.SEQ_LOG) steps.push(`  -> ${content}`)
    const ask = /^On "part \d of (q\d+)\?"/.exec(body)?.[1] ?? null
    if (ask) {
      if (lastAnswer[ask] === content) problems.push(`${ask} got the same answer twice: ${body}`)
      lastAnswer[ask] = content
      if ((chat ?? `home-${bot}`) !== askedIn[ask]) problems.push(`${ask} was asked in ${askedIn[ask]} and answered in ${chat}`)
      given.add(ask)
    }
    for (const word of tokens(body)) {
      const s = said.get(word)
      if (!s) { problems.push(`${word} was never said`); continue }
      if (s.deleted) problems.push(`${word} was deleted and arrived`)
      // An answer in parts goes out whole again when another part gets another answer, if it was not confirmed.
      const otherPart = /^On "part/.test(body) && s.unconfirmed && s.unconfirmed !== content
      if (s.arrived && !s.changed && !otherPart) problems.push(`${word} arrived twice (now ${content})`)
      s.arrived++
      s.changed = false
      s.unconfirmed = how === 'ok' && !killed ? null : content
      if (bot !== s.for.bot || ask !== s.for.ask || (ask === null && chat !== s.for.chat)) problems.push(`${word} was for ${JSON.stringify(s.for)} and went to ${bot} ${chat}`)
    }
  }
  /** Orca told the plugin that it got there. */
  const confirm = (body: string) => {
    if (killed) return
    for (const word of tokens(body)) said.get(word)!.unconfirmed = null
    for (const [, ask] of body.matchAll(/ of (q\d+)\?"/g)) confirmed.add(ask)
  }
  /** `agent send`: straight into a chat. */
  const direct = (args: string[], how: Delivery): RunResult => {
    const again = args.includes('--retry-request')
    const [place, bot] = args[2].replace('orca_session_id:', '').split('-')
    if (!again) land(bot, place === 'home' ? null : `${place}-${bot}`, args[3], how)
    const result = chats.run(args) as RunResult
    if (how === 'ok' && result.code === 0) confirm(args[3])
    return result
  }
  /** `orchestration send`: the answers to questions of a chat Orca does not list. */
  const arrive = (args: string[], body: string, how: Delivery) => {
    const value = (flag: string) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : null)
    const id = value('--retry-request')!
    const bot = value('--to')!.slice(4)
    const chat = value('--chat')
    if (!chat?.startsWith('for-')) problems.push(`a message for ${chat} of ${bot} went by mail`)
    const content = JSON.stringify([bot, chat, body])
    const known = byId.get(id)
    if (known && how === 'ok' && known.content === content) confirm(body)
    if (known) return known.content === content ? ok({ messageId: known.messageId }) : refused('request_mismatch')
    byId.set(id, { messageId: `msg_${byId.size + 1}`, content })
    land(bot, chat, body, how)
    if (how === 'ok') confirm(body)
    return ok({ messageId: byId.get(id)!.messageId })
  }

  /** The question on screen, and since when. */
  let onScreen: string | null = null
  let askAt = -Infinity
  /** The box on screen, the words that were ever in it, and when some last came back to it. */
  let shown = ''
  let backAt = -Infinity
  const inBox = new Set<string>()
  /** The last text shown of each chat: they are numbered. */
  const newest: Record<string, number> = {}
  const paint = (s: WalkieState) => {
    const id = s.ask?.eventId ?? null
    if (id !== onScreen) askAt = clock
    onScreen = id
    const [, at, n] = /^(\S+) says (\d+)$/.exec(s.answer?.text ?? '') ?? []
    if (at && Number(n) < (newest[at] ?? 0)) problems.push(`${at} went back from ${newest[at]} to ${n}`)
    if (at) newest[at] = Number(n)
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
        const decisions = Array.from({ length: q?.parts ?? 0 }, (_, i) => ({ question: `part ${i} of ${q!.id}?`, replies: [{ label: 'yes', recommended: true }, { label: 'later' }, { label: 'never' }] }))
        return ok({ items: q ? [{ number: 1, title: q.id, status: 'needs_you', chat: { id: q.chat }, question: { eventId: q.id, gist: '', decisions } }] : [] })
      }
      if (verb === 'terminal create') return ok({ terminal: { handle: 'term_mail' } })
      if (verb === 'orchestration check') return new Promise((r) => options.signal?.addEventListener('abort', () => r(ok({ messages: [] }))))
      if (verb === 'agent read') {
        const now = blind ? refused('runtime_unavailable') : chats.run(args, options)!
        if (!lazy) return now
        await new Promise<void>((r) => reading.push(r))
        return mine === generation ? now : never
      }
      if (verb === 'agent wait') return chats.run(args, options)!
      const mail = verb === 'orchestration send'
      if (!mail && verb !== 'agent send') return ok({})
      const how = delivery
      for (const [, part, ask, reply] of (mail ? (options.input ?? '') : args[3]).matchAll(/^On "part (\d) of (q\d+)\?": (.*)\.$/gm)) {
        const again = mail ? byId.has(args[args.indexOf('--retry-request') + 1]) : args.includes('--retry-request')
        if (confirmed.has(ask) && !again) problems.push(`${ask} was answered again`)
        const want = chosen[`${ask} ${part}`]
        if (!tokens(reply).length && reply !== want) problems.push(`part ${part} of ${ask} got "${reply}" and "${want}" was chosen`)
      }
      const lands = () => (mail ? arrive(args, options.input ?? '', how) : direct(args, how))
      if (slow) {
        await new Promise<void>((r) => held.push({ go: r, lands }))
        if (mine !== generation) return never
      }
      if (how === 'refused') return refused('bot_paused')
      const result = how === 'lost, unconfirmed' ? null : lands()
      if (how === 'ok') return result!
      // A CLI that gives up by itself says under which request the message went.
      const id = mail || next() < 0.5 ? null : result ? (JSON.parse(result.stdout) as { result?: { receipt: { requestId: string } } }).result?.receipt.requestId : 'req_none'
      return id ? { code: 1, stdout: JSON.stringify({ ok: false, error: { code: 'runtime_timeout', message: 'timeout', data: { orchestrationRequestId: id } } }), stderr: '' } : refused('timeout')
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
        stop: async () => {
          const word = `w${++count}`
          // It may end by itself, at two minutes: the words are known here in any case.
          if (recording && !said.has(word)) said.set(word, { for: recording, arrived: 0 })
          return { text: word, language: 'en', ms: 1 }
        },
        cancel() {}, onLevel() {}, onPartial() {}, onLoading() {}, dispose() {}
      },
      pad: () => ({ available: () => true, onPress: (l) => void (onPress = l), onRelease: (l: (b: PadButton) => void) => void (onRelease = l), feedback() {}, tap() {}, dispose() {} })
    }
    const orca = {
      storage: { get: async (k: string) => structuredClone(storage[k] ?? null), set: async (k: string, v: unknown) => void (mine === generation && (storage[k] = structuredClone(v))) },
      settings: { get: async (k?: string) => (k ? null : { autoRead: false }), set: async () => {}, onDidChange() {} },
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

  /** The message being said and who it is for. */
  let recording: Target | null = null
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
  const look = () => w.state()
  const tap = async (button: PadButton, hold = 40) => {
    w.down(button)
    await wait(hold)
    w.up(button)
    await flush()
  }
  /** Another answer for a part of a question: the words it had, no longer in the box, give way. */
  const answered = ({ ask, part }: Target, by?: string) => {
    const unsent = JSON.stringify(storage.draftFor)
    for (const [word, s] of said) if (ask && word !== by && s.for.ask === ask && s.for.part === part && !tokens(unsent).includes(word)) s.replaced = true
  }
  const choose = ({ ask: at, status }: WalkieState, label: string) => {
    const ask = at!
    // While an answer is going out no press changes it.
    if (status === 'sending') return
    const part = `${ask.eventId} ${ask.current}`
    if (chosen[part] !== label) delete lastAnswer[ask.eventId]
    chosen[part] = label
    answered({ bot: '', chat: null, ask: ask.eventId, part: ask.current })
  }
  /** The words just said: whose they are, decided when their recording started. */
  const heard = (before: number, target: Target) => {
    for (let i = before + 1; i <= count; i++) said.set(`w${i}`, { for: target, arrived: 0 })
  }

  /** Cross, or Send in the panel: the words in the box leave if they may. */
  const leave = async (by: () => Promise<unknown>) => {
    const pressed = await look()
    // The only press that may send words elsewhere: no question on screen, and the notice says what it does.
    const free = pressed.draftFor?.lost && !pressed.ask && /✕ sends them to Orion|✕ sends them to Atlas/.test(pressed.notice ?? '')
    // Those words did lose their question: Orca no longer has it open.
    if (free) for (const m of tokens(pressed.draft).map((t) => said.get(t)!)) if (m.for.ask && questions[m.for.bot]?.id === m.for.ask && !given.has(m.for.ask)) problems.push(`${m.for.ask} is still open`)
    const mine = tokens(pressed.draft).map((t) => said.get(t)!)
    const was = mine.map((m) => m.for)
    if (free) for (const m of mine) Object.assign(m, { for: { ...m.for, ask: null }, changed: true })
    const early = clock - backAt < 600 && !pressed.draftFor?.aside
    const left = new Map([...said].map(([k, s]) => [k, s.arrived]))
    await by()
    if (free && (await w.state()).draftFor?.lost) mine.forEach((m, i) => (m.for = was[i]))
    if (early) for (const t of tokens(pressed.draft)) if (said.get(t)!.arrived > left.get(t)!) problems.push(`${t} left by a press that came too soon`)
  }

  /** Each text names its chat. */
  const tell = (chat: string) => `${chat} says ${++texts}`
  const letRead = async () => {
    while (reading.length) {
      const going = reading
      reading = []
      // In any order.
      for (const go of going.sort(() => next() - 0.5)) go()
      await flush()
    }
  }

  const actions: Record<string, () => Promise<void>> = {
    talk: async () => {
      const s = await look()
      const was = recording
      const before = count
      if (was) {
        // What is said now is registered before it can leave.
        said.set(`w${before + 1}`, { for: was, arrived: 0 })
      }
      await tap('square')
      if (was) {
        recording = null
        if (count === before) said.delete(`w${before + 1}`)
      } else if (await w.listening()) {
        const own = tokens((await w.state()).draft)[0]
        const onScreen = s.ask && clock - askAt >= 600 ? s.ask.eventId : null
        recording = own ? said.get(own)!.for : { bot: s.selected!, chat: s.chat!.home ? null : `garden-${s.selected}`, ask: onScreen, part: s.ask?.current }
        answered(recording)
      }
    },
    keep: async () => {
      if (!recording) return
      const before = count
      await tap('triangle')
      heard(before, recording)
      recording = null
    },
    cross: async () => {
      if (recording) return actions.talk()
      const s = await look()
      const { ask, draft, draftFor } = s
      // With nothing in the box that a press may send, it gives the highlighted option.
      if (ask && (!draft || draftFor?.aside) && ask.cursor >= 0) choose(s, ask.decisions[ask.current].options[ask.cursor].label)
      await leave(() => tap('cross'))
    },
    press: async () => {
      const { draft, revision, ask } = await look()
      await leave(async () => {
        void w.request('send', { text: draft, revision, eventId: ask?.eventId }) // it answers when the send ends
        await flush()
      })
    },
    type: async () => {
      const s = await look()
      const mine = tokens(s.draft)
      const word = `w${++count}`
      const ask = s.ask && clock - askAt >= 600 ? s.ask.eventId : null
      said.set(word, { for: mine.length ? said.get(mine[0])!.for : (recording ?? { bot: s.selected!, chat: s.chat!.home ? null : `garden-${s.selected}`, ask, part: s.ask?.current }), arrived: 0 })
      answered(said.get(word)!.for, word)
      for (const t of mine) said.get(t)!.changed = true
      inBox.add(word)
      shown = `${s.draft} ${word}`.trim() // typed, not come back
      await w.request('draft.set', { text: shown, revision: s.revision + 1 })
    },
    erase: async () => {
      const s = await look()
      for (const t of tokens(s.draft)) said.get(t)!.deleted = true
      await w.request('draft.set', { text: '', revision: s.revision + 1 })
    },
    up: () => tap('up'),
    down: () => tap('down'),
    right: () => tap('right'),
    say: async () => {
      for (const chat of [...chats.working]) if (next() < 0.7) chats.say(chat, ...(next() < 0.2 ? ['NO_REPLY'] : next() < 0.3 ? [tell(chat), tell(chat)] : [tell(chat)]))
      await flush()
    },
    /** The person writes in a chat from Orca. */
    byHand: async () => {
      chats.type(`${pick(['home', 'garden'])}-${pick(['Orion', 'Atlas'])}`, `by hand ${++texts}`)
      await flush()
    },
    /** What was read of the chat on screen is how it ends. */
    read: async () => {
      blind = lazy = false
      await letRead()
      await wait(20_000)
      await flush()
      const s = await look()
      const at = s.chat!.home ? `home-${s.selected}` : `garden-${s.selected}`
      const want = (chats.entries[at] ?? []).flatMap((e) => (e.kind === 'message' && e.role === 'assistant' && e.text !== 'NO_REPLY' ? [e.text] : [])).at(-1) ?? null
      if ((s.answer?.text ?? null) !== want) problems.push(`${at} ends in "${want}" and shows "${s.answer?.text}"`)
      if (s.reading || s.unread) problems.push(`${at} was read and it does not say so`)
    },

    circle: () => circle(40),
    hold: () => circle(700),
    r1: () => tap('r1'),
    r2: () => tap('r2'),
    here: async () => {
      const s = await look()
      if (!s.draftFor?.elsewhere || !s.draft) return
      const ask = s.ask && clock - askAt >= 600 ? s.ask.eventId : null
      const target = { bot: s.selected!, chat: s.chat!.home ? null : `garden-${s.selected}`, ask, part: s.ask?.current }
      await w.request('draft.here')
      for (const t of tokens(s.draft)) Object.assign(said.get(t)!, { for: target, changed: true })
      answered(target) // they take the place of what that part had
      if (recording) recording = target
    },
    question: async () => {
      const bot = pick(['Orion', 'Atlas'])
      const id = `q${clock}`
      questions[bot] = { id, parts: pick([1, 2]), chat: pick([`home-${bot}`, `garden-${bot}`, `for-${id}`]) }
      askedIn[id] = questions[bot]!.chat
      await seen()
    },
    close: async () => {
      questions[pick(['Orion', 'Atlas'])] = null
      if (next() < 0.5) await seen() // else Orca knows and the plugin does not yet
    },
    send: async () => {
      delivery = pick(['ok', 'ok', 'refused', 'arrived, unconfirmed', 'lost, unconfirmed'] as const)
      slow = next() < 0.4
      blind = next() < 0.25
      lazy = next() < 0.25
      steps.push(`  (${delivery}${slow ? ', slow' : ''}${blind ? ', chats unreadable' : ''}${lazy ? ', chats read slowly' : ''})`)
    },
    arrive: async () => {
      const going = held
      held = []
      for (const { go } of going) go()
      await flush()
      await letRead()
    },
    restart: async () => {
      generation++ // killed: nothing it had under way goes on, but Orca may already have it
      killed = true
      for (const { lands } of held) if (next() < 0.5) lands()
      killed = false
      held = []
      reading = []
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
    if (hold > 600 && s.ask && !recording) choose(s, 'No, do not do it')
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
  const names = ['talk', 'talk', 'talk', 'keep', 'cross', 'cross', 'cross', 'circle', 'hold', 'r1', 'r2', 'here', 'question', 'question', 'close', 'send', 'send', 'arrive', 'arrive', 'restart', 'press', 'type', 'erase', 'up', 'down', 'down', 'right', 'say', 'say', 'byHand', 'read', 'read']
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
      if (!m.arrived && !m.deleted && !m.replaced && !new RegExp(`\\b${word}\\b`).test(kept)) problems.push(`${word} disappeared (box before: "${before}", now: "${s.draft}", waiting: ${s.draftsWaiting}, saved: ${kept.slice(0, 600)})`)
    }
    if (s.ask && confirmed.has(s.ask.eventId)) problems.push(`${s.ask.eventId} was answered and it is asked again`)
    const here = s.chat && `${s.chat.home ? 'home' : 'garden'}-${s.selected} says `
    if (s.answer && !s.answer.text.startsWith(here!)) problems.push(`"${s.answer.text}" is shown as if ${here}it`)
    assert.deepEqual(problems, [])
    await wait(pause)
    if (recording && !(await w.listening())) recording = null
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
