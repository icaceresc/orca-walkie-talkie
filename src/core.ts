/**
 * The Walkie Talkie for Orca cycle, free of Orca: bot list and selection, draft, send, mailbox wait,
 * answer matching, speaking, auto-read and status. Everything outside comes in as adapters
 * (CLI, voice, storage, settings, log, timers); changes go out through `onChange` and
 * `onFocus`. src/worker.ts wires it to Orca; another host (a game overlay) can wire it too.
 * Nothing here imports `orca`, the panel or the host API.
 */
import { botKey, type AgentPlace, type Ask, type Bot, type Chat } from './bots.ts'
import { Mailbox, sleep, type MailboxCli, type StorePort, type StoredAnswer, type Timer } from './mailbox.ts'
import { detectLang, leadOf, speakable, subjectOf, type Lang } from './text.ts'
import { edgeVoice, isVoice, sampleFor, VOICES, voiceFor, type VoiceOption } from './voices.ts'
import { resolveLang, t, type LanguageSetting } from '../panel/i18n.ts'

export { ANSWER_TIMEOUT_MS, MAILBOX_GRACE_MS } from './mailbox.ts'

export type Status = 'idle' | 'sending' | 'waiting' | 'speaking' | 'error'
export type BotView = {
  /** Names the bot among all (two may share a name): what `selected`, `waitingFor` and the requests use. */
  key: string
  name: string
  /** The paired server it lives on; null: this computer. */
  server: string | null
  specialty: string
  paused: boolean
  /** The id of the bot's voice (see src/voices.ts). */
  voice: string
  /** The bot has asked its owner something that is still open ("Needs you"). */
  asking: boolean
}
/** What a bot asks its owner: the question, its choice buttons and the ones marked as recommended. */
export type AskView = {
  item: number
  eventId: string
  context: string
  decisions: {
    question: string
    options: { label: string; recommended: boolean }[]
    /** Orca lets the owner tick several options of this one. */
    multi: boolean
    /** What was picked for it so far (option labels, or the person's own words); null while open. */
    picked: string[] | null
    /** The options ticked so far (indexes), for a multi one. */
    ticked: number[]
  }[]
  /** The decision the screen and the D-pad are on (0-based). */
  current: number
  /** The highlighted option of that decision (0-based); -1: none (no option is marked, nothing moved to one yet). */
  cursor: number
  /** Open questions of the bot, this one included. */
  pending: number
  /** Cross can confirm: the chat to answer in is known and the current decision has options. */
  canAccept: boolean
}
/** The chat the next message goes to: its title and place among the bot's open chats (`total` 0: not read yet). */
export type ChatView = { title: string; home: boolean; index: number; total: number }
/** The last answer of a bot, as it arrived (Markdown). */
export type AnswerView = { text: string; subject: string; at: number }
/** Talk: the UI shows itself and focuses its message box (dictation is the person's Win+H). */
export type FocusRequest = { at: number }
/** `answered`/`picked`: the words answered the open question (all of it / one decision of it); `changed`: it is no longer the one they were meant for, so they stay in the box. */
export type SendOutcome = 'sent' | 'already' | 'empty' | 'no-bot' | 'busy' | 'wait' | 'failed' | 'answered' | 'picked' | 'changed'
/**
 * Result of a step on a bot's question: `answered` (all of it was sent), `picked` (one decision is
 * set, others are open), `ticked` (an option of a multiple one was ticked or unticked), or why not.
 */
export type AnswerOutcome = 'answered' | 'picked' | 'ticked' | 'none' | 'no-recommended' | 'changed' | 'busy' | 'failed'
/**
 * What came of stopping the bot's agent: `stopped` only when Orca shows it no longer works;
 * `unsupported`: Orca gives a plugin no way to stop that kind of agent.
 */
export type StopOutcome = { outcome: 'stopped' | 'unconfirmed' | 'unsupported' | 'idle' | 'failed' | 'no-bot'; bot: string; error?: string }
/** The D-pad on a question: left/right change the decision, up/down the option. */
export type AskDirection = 'left' | 'right' | 'up' | 'down'
/** Where the person is in an open question. */
type AskNav = { eventId: string; current: number; cursor: number[]; picks: (string[] | null)[]; ticked: number[][] }

export type WalkieState = {
  bots: BotView[]
  /** The selected bot's key. */
  selected: string | null
  /** The selected bot's chat; null with no bot. */
  chat: ChatView | null
  draft: string
  /** The draft's revision (the UI's edit counter); a UI continues counting from it. */
  revision: number
  /** The language of the interface text: Orca's own, or the one the setting forces. */
  lang: Lang
  /** What the selected bot is doing. */
  status: Status
  /** One plain sentence about `status` ("Waiting for Orion…", or an error's reason). */
  detail: string
  answer: AnswerView | null
  /** The selected bot's open question to its owner, if any. */
  ask: AskView | null
  /** The voices to choose from. */
  voiceOptions: readonly VoiceOption[]
  /** Bots with an answer still pending. */
  waitingFor: string[]
  /** When the question the selected bot still has to answer was sent; null: none. */
  waitingSince: number | null
  /** What Orca says the agent of that bot is doing (`working`, `done`…); null: not asked yet. */
  agent: string | null
  /** Triangle goes on with the rest of the selected bot's answer (only its main part was read). */
  more: boolean
  /** The speaking rate, in percent over normal (0, 25, 50, 100). */
  rate: number
  /** The microphone Talk records from; empty until the transcriber says it. */
  mic: string
  /** Something is being read aloud (any bot, or a bot name): Stop applies. */
  speaking: boolean
  autoRead: boolean
  /** Something worth saying once (a voice fallback); null when nothing. */
  notice: string | null
  /** Set when Talk asked the UI to focus its message box. */
  focus: FocusRequest | null
}

export type Settings = {
  chat: 'home' | 'dedicated'
  autoRead: boolean
  engine: 'edge' | 'windows'
  /** Filled per reading from the bot's own voice (src/voices.ts), not a setting. */
  voiceEs: string
  voiceEn: string
  /** The interface language, filled per reading (for the notices the voice raises). */
  ui?: Lang
  /** Percent; 0 is normal speed. */
  rate: number
  /** 0-100. */
  volume: number
  spokenHint: boolean
  /** Where Talk's words come from: the local Whisper engine, or Windows voice typing (Win+H). */
  dictation: 'local' | 'windows'
  /** Language the local engine listens for: both Spanish and English, or one of them. */
  dictationLanguage: 'auto' | 'es' | 'en'
  /** The interface language: Orca's own (auto), or English or Spanish. */
  language: LanguageSetting
  /** What the open/close key does with another app in front: show the overlay over it, or bring Orca forward. */
  overlay: 'auto' | 'off'
  /** While the overlay is open: hide the controller from the game (HidHide), or leave it. */
  overlayPadLock: 'auto' | 'off'
}

export const DEFAULT_SETTINGS: Settings = {
  chat: 'home',
  autoRead: true,
  engine: 'edge',
  voiceEs: 'es-AR-ElenaNeural',
  voiceEn: 'en-US-AvaNeural',
  rate: 0,
  volume: 100,
  spokenHint: true,
  dictation: 'local',
  dictationLanguage: 'auto',
  language: 'auto',
  overlay: 'auto',
  overlayPadLock: 'off'
}

/** Reads settings from any JSON-ish record, keeping defaults for missing or wrong values. */
export function readSettings(all: Record<string, unknown>): Settings {
  const s = { ...DEFAULT_SETTINGS }
  if (all.chat === 'home' || all.chat === 'dedicated') s.chat = all.chat
  if (all.engine === 'edge' || all.engine === 'windows') s.engine = all.engine
  if (all.dictation === 'local' || all.dictation === 'windows') s.dictation = all.dictation
  if (all.dictationLanguage === 'auto' || all.dictationLanguage === 'es' || all.dictationLanguage === 'en') s.dictationLanguage = all.dictationLanguage
  if (all.overlay === 'auto' || all.overlay === 'off') s.overlay = all.overlay
  if (all.overlayPadLock === 'auto' || all.overlayPadLock === 'off') s.overlayPadLock = all.overlayPadLock
  if (all.language === 'auto' || all.language === 'es' || all.language === 'en') s.language = all.language
  if (typeof all.rate === 'number' && Number.isFinite(all.rate)) s.rate = all.rate
  if (typeof all.volume === 'number' && Number.isFinite(all.volume)) s.volume = all.volume
  for (const key of ['autoRead', 'spokenHint'] as const) {
    if (typeof all[key] === 'boolean') s[key] = all[key] as boolean
  }
  return s
}

// ------------------------------------------------------------------ adapters

/** The CLI side: src/bots.ts OrcaCli fits it. */
export type CliPort = MailboxCli & {
  listBots(): Promise<Bot[]>
  /** `server` (here and below): the paired server to ask, with the bot's id as `bot`. */
  listChats(bot: string, server?: string): Promise<Chat[]>
  /** The bot's open questions to its owner; absent in fakes that do not ask. */
  listAsks?(bot: string, server?: string): Promise<Ask[]>
  /** What the agent of a chat is doing, and the interrupt of one that runs in a terminal. */
  agentPlace?(chatId: string, server?: string): Promise<AgentPlace>
  interruptTerminal?(handle: string, server?: string): Promise<void>
}

/** The voice: src/speech Narrator fits it. Settings carry the engine, voices, rate and volume. */
export type VoicePort = {
  readonly speaking: boolean
  speak(text: string, lang: Lang, settings: Settings): Promise<boolean>
  stop(): void
  dispose?(): void
}

export type SettingsPort = { get(): Promise<Record<string, unknown>>; set(key: string, value: unknown): Promise<void> }

export type CoreDeps = {
  cli: CliPort
  /** The bots Orca keeps on this computer, read from their folders (no Orca command): the list at start until `bot list` answers. */
  localBots?: () => Promise<Bot[]>
  voice: VoicePort
  store: StorePort
  settings: SettingsPort
  log?: (message: string) => void
  now?: () => number
  setTimer?: (fn: () => void, ms: number) => Timer
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>
}

// ------------------------------------------------------------------ the core

/** A focus request older than this is stale for a UI that loads later. */
const FOCUS_TTL_MS = 10_000
/** How often the selected bot is asked whether it has an open question for its owner. */
export const ASK_POLL_MS = 20_000
const BOTS_RETRY_MS = 15_000
/** After an answer the questions are read again at once and once more after this (a new one may follow). */
export const ASK_AGAIN_MS = 2_000
/** The speeds the panel offers, in percent over normal: 1, 1.25, 1.5 and 2 times. */
export const RATES = [0, 25, 50, 100] as const
/** The chats of a bot are read again when they are older than this. */
const CHATS_FRESH_MS = 30_000
/** How long an interrupted agent gets to show it stopped, and how often it is asked. */
const STOP_WAIT_MS = 3_000
const STOP_CHECK_MS = 500
/** Each poll also reads this many of the other bots' questions (round robin), so every bot is seen. */
const OTHER_ASKS_PER_POLL = 2
/** The bot list is read again every this many polls (new, paused or removed bots). */
const BOTS_EVERY_POLLS = 15
/** Answers that arrive while the owner dictates wait their turn; this many at most. */
const DEFERRED_MAX = 5
/** Answered questions remembered (by event id) so a restart does not offer them again. */
const ANSWERED_MAX = 200

const realTimer = (fn: () => void, ms: number): Timer => {
  const t = setTimeout(fn, ms)
  t.unref?.()
  return { cancel: () => clearTimeout(t) }
}

/** The line read aloud when a bot asks its owner something. */
function askLine(bot: string, ask: Ask, lang: Lang): string {
  const parts = ask.decisions.map((d) => {
    const options = d.options.map((o) => (o.recommended ? `${o.label}, ${t(lang, 'say.recommended')}` : o.label))
    return options.length ? `${d.question} ${t(lang, d.multi ? 'say.optionsMulti' : 'say.options')}: ${options.join('; ')}.` : d.question
  })
  const body = parts.length ? parts.join(' ') : ask.context
  const accept = ask.decisions.length && ask.decisions.every((d) => d.options.some((o) => o.recommended))
  const tail = accept ? t(lang, 'say.accepts') : ''
  return `${bot} ${t(lang, 'say.asks')}: ${body}${tail}`
}

const HINT: Record<Lang, string> = {
  es: '(Dictado por voz por tu dueño con Walkie Talkie for Orca; tu respuesta se leerá en voz alta, así que mejor corta y en texto simple, sin tablas ni código, con lo principal en las primeras tres frases.)',
  en: '(Dictated by voice by your owner through Walkie Talkie for Orca; your answer will be read aloud, so a short, plain answer without tables or code is best, with the main point in the first three sentences.)'
}

export class WalkieCore {
  private bots: Bot[] = []
  private selected: string | null = null
  private draft = ''
  private draftRev = 0
  /** The newest revision sent (or being sent); a send at or below it is a no-op. */
  private sentRev = -1
  private errors: Record<string, string> = {}
  private sendingBot: string | null = null
  private speakingBot: string | null = null
  private speakingAny = false
  private speechGen = 0
  private notice: string | null = null
  private focus: FocusRequest | null = null
  private settings: Settings = { ...DEFAULT_SETTINGS }
  /** Orca's UI language as the panel reported it (BCP-47); null until a panel has. */
  private locale: string | null = null
  private speechQueue: Promise<unknown> = Promise.resolve()
  private disposed = false
  /** The open chats of each bot besides its main one, newest first, and when they were read. */
  private chatLists: Record<string, { at: number; list: Chat[] }> = {}
  /** The chat picked for each bot; absent: its main one. Never saved: opening starts on the main chat. */
  private chatPick: Record<string, { id: string; title: string }> = {}
  private chatStepping = false
  /** The part of each bot's answer that was not read yet (Triangle goes on with it). */
  private rest: Record<string, { text: string; lang: Lang }> = {}
  private mic = ''
  /** What Orca last said of the agent of a bot whose answer is awaited. */
  private agents: Record<string, string | null> = {}
  /** Each bot's chosen voice (id), by bot key; a bot not here has its starting voice. */
  private voices: Record<string, string> = {}
  /** The open questions of each bot to its owner, as last read from Orca; the first is the one shown. */
  private asks: Record<string, Ask[]> = {}
  /** Where the person is in each bot's open question (decision, option, picks); reset by a new one. */
  private nav: Record<string, AskNav> = {}
  /** Questions already answered from here: never offered again, though Orca may still list them. */
  private answered = new Set<string>()
  /** Per bot: the newest question read started, and the newest one whose result was kept. */
  private askSeq: Record<string, number> = {}
  private askApplied: Record<string, number> = {}
  /** Questions already read aloud, so a poll does not repeat them. */
  private announced = new Set<string>()
  private answering = false
  /** The owner is dictating: nothing is read aloud until it ends (see beginDictation). */
  private dictating = false
  private deferred: { text: string; lang: Lang; bot: string | null; voiceBot: string | null; valid?: () => boolean }[] = []
  /** Answers that arrived while the owner dictated: read, with the then-current naming, afterwards. */
  private deferredAnswers: { bot: string; text: string }[] = []
  private pollTimer: Timer | null = null
  private botsTimer: Timer | null = null
  private againTimer: Timer | null = null
  private pollCursor = 0
  private polls = 0
  private readonly setTimer: (fn: () => void, ms: number) => Timer
  private readonly mailbox: Mailbox
  private readonly changeListeners = new Set<(state: WalkieState) => void>()
  private readonly arrivals = new Set<(bot: string) => void>()
  private readonly focusListeners = new Set<(request: FocusRequest) => void>()
  private readonly deps: CoreDeps
  private readonly log: (message: string) => void
  private readonly now: () => number

  constructor(deps: CoreDeps) {
    this.deps = deps
    this.log = deps.log ?? (() => {})
    this.now = deps.now ?? Date.now
    this.setTimer = deps.setTimer ?? realTimer
    this.mailbox = new Mailbox({
      cli: deps.cli,
      store: deps.store,
      log: this.log,
      now: this.now,
      lang: () => this.ui,
      setTimer: deps.setTimer,
      sleep: deps.sleep,
      events: {
        answer: (bot, answer) => this.onAnswer(bot, answer),
        expired: (bot, reason, quiet) => {
          if (quiet) this.log(`stopped waiting for ${bot}: ${reason}`)
          else this.errors[bot] = reason
          this.changed()
        },
        changed: () => void this.changed()
      }
    })
  }

  // ---------------------------------------------------------------- events

  /** A bot's answer just arrived (any bot, the first one too); told after the new state went out. */
  onArrival(listener: (bot: string) => void): () => void {
    this.arrivals.add(listener)
    return () => this.arrivals.delete(listener)
  }

  /** Called with the new state after every change. */
  onChange(listener: (state: WalkieState) => void): () => void {
    this.changeListeners.add(listener)
    return () => this.changeListeners.delete(listener)
  }

  /** Called when Talk asks the UI to focus its message box. */
  onFocus(listener: (request: FocusRequest) => void): () => void {
    this.focusListeners.add(listener)
    return () => this.focusListeners.delete(listener)
  }

  private changed(): WalkieState {
    const state = this.state()
    if (!this.disposed) for (const listener of this.changeListeners) listener(state)
    return state
  }

  // ---------------------------------------------------------------- lifecycle

  /**
   * Loads what must survive restarts, resumes waiting for pending answers, lists the bots. `background` lets the worker signal ready without
   * waiting for the Orca CLI (it can take a minute when Orca is busy; the list fills in when it answers).
   */
  async start(options: { background?: boolean } = {}): Promise<void> {
    await this.reloadSettings()
    const get = async <T>(key: string, fallback: T): Promise<T> => {
      try {
        const value = await this.deps.store.get(key)
        return value === null || value === undefined ? fallback : (value as T)
      } catch {
        return fallback
      }
    }
    const locale = await get<unknown>('locale', null)
    if (typeof locale === 'string') this.locale = locale
    this.selected = await get<string | null>('selected', null)
    this.draft = await get('draft', '')
    const voices = await get<Record<string, unknown>>('voices', {})
    this.voices = Object.fromEntries(Object.entries(voices ?? {}).filter(([, v]) => isVoice(v))) as Record<string, string>
    const answered = await get<unknown>('answeredAsks', [])
    this.answered = new Set(Array.isArray(answered) ? answered.filter((x): x is string => typeof x === 'string') : [])
    // What was known when it last ran: shown at once while Orca (slow at times) answers; replaced by the first good read.
    const cached = await get<{ bots?: unknown; asks?: unknown }>('lastKnown', {})
    if (Array.isArray(cached?.bots)) {
      this.bots = cached.bots.filter((b): b is Bot => !!b && typeof b === 'object' && typeof (b as Bot).name === 'string').map((b) => ({ name: b.name, id: String(b.id ?? ''), paused: b.paused === true, specialty: String(b.specialty ?? ''), ...(typeof b.server?.on === 'string' ? { server: { name: String(b.server.name ?? b.server.on), on: b.server.on } } : {}) }))
    }
    if (cached?.asks && typeof cached.asks === 'object') {
      for (const [bot, a] of Object.entries(cached.asks as Record<string, unknown>)) {
        const ask = a as Ask | null
        if (ask && typeof ask.eventId === 'string' && typeof ask.item === 'number' && Array.isArray(ask.decisions) && !this.answered.has(ask.eventId)) this.asks[bot] = [ask]
      }
    }
    // Nothing known yet (a first start, or the command never answered): the bots' own folders, at once.
    if (!this.bots.length && this.deps.localBots) {
      try {
        this.bots = await this.deps.localBots()
        if (this.bots.length) this.log(`${this.bots.length} bots read from their folders`)
      } catch (error) {
        this.log(`bots folders unreadable: ${(error as Error).message}`)
      }
    }
    this.pickDefault()
    // Told at once: a panel that opened while the worker was starting shows what is known, not "No bots".
    if (this.bots.length) this.changed()
    await this.mailbox.load()
    const bots = this.refreshBots().catch((error) => {
      this.log(`bot list failed: ${(error as Error).message}`)
      if (options.background) this.retryBots()
    })
    // The selected bot's question is read once the list is known (it may name the selected bot).
    if (options.background) void bots.then(() => this.pollAsks())
    else {
      await bots
      void this.pollAsks()
    }
  }

  /** The first bot list failed (Orca busy): try again every BOTS_RETRY_MS until it works. */
  private retryBots(): void {
    if (this.disposed) return
    this.botsTimer = this.setTimer(() => {
      this.refreshBots().catch(() => this.retryBots())
    }, BOTS_RETRY_MS)
  }

  /** Reads the selected bot's open question now and again every ASK_POLL_MS. */
  private async pollAsks(): Promise<void> {
    if (this.disposed) return
    this.pollTimer?.cancel()
    try {
      if (this.selected) await this.refreshAsk(this.selected)
      // The other bots' open questions too, a few per poll (a slow Orca makes each read slow): what is
      // known stays on screen when a read fails, and a card never goes empty because Orca was busy.
      const others = this.bots.filter((b) => !b.paused && botKey(b) !== this.selected).map(botKey)
      for (let i = 0; i < Math.min(OTHER_ASKS_PER_POLL, others.length) && !this.disposed; i++) {
        await this.refreshAsk(others[(this.pollCursor + i) % others.length])
      }
      this.pollCursor = others.length ? (this.pollCursor + OTHER_ASKS_PER_POLL) % others.length : 0
      await this.lookAtAgent()
      if (++this.polls % BOTS_EVERY_POLLS === 0 && !this.disposed) await this.refreshBots().catch(() => {})
    } finally {
      if (!this.disposed) this.pollTimer = this.setTimer(() => void this.pollAsks(), ASK_POLL_MS)
    }
  }

  /** A slow answer: whether the bot is still at it, as Orca tells. */
  private async lookAtAgent(): Promise<void> {
    const bot = this.selected
    const chat = bot ? this.mailbox.waitingChat(bot) : undefined
    if (!bot || chat === undefined || !this.deps.cli.agentPlace || this.disposed) return
    const [who, ...server] = this.where(bot)
    try {
      const chatId = chat ?? (await this.deps.cli.listChats(who, ...server)).find((c) => c.home && !c.closed)?.id
      const state = chatId ? (await this.deps.cli.agentPlace(chatId, ...server)).state : null
      if (this.mailbox.waitingSince(bot) === null) return
      this.agents[bot] = state
      this.changed()
    } catch (error) {
      this.log(`agent of ${bot} unavailable: ${(error as Error).message}`)
    }
  }

  /** Stops speech, waiting and the helper. Pending questions stay journaled with their mailbox. */
  async dispose(): Promise<void> {
    this.pollTimer?.cancel()
    this.botsTimer?.cancel()
    this.againTimer?.cancel()
    this.speechGen++
    this.deps.voice.stop()
    this.deps.voice.dispose?.()
    this.disposed = true
    await this.mailbox.dispose()
  }

  /** The language of the interface text now: the forced one, else Orca's, else English. */
  get ui(): Lang {
    return resolveLang(this.settings.language, this.locale)
  }

  /** The panel tells Orca's UI language (BCP-47); it decides the interface text when the setting is auto. */
  setLocale(locale: string): WalkieState {
    if (typeof locale === 'string' && locale.trim() && locale !== this.locale) {
      this.locale = locale.trim().slice(0, 35)
      this.save('locale', this.locale)
    }
    return this.changed()
  }

  async reloadSettings(): Promise<WalkieState> {
    try {
      this.settings = readSettings(await this.deps.settings.get())
    } catch (error) {
      this.log(`settings unavailable: ${(error as Error).message}`)
    }
    return this.changed()
  }

  private save(key: string, value: unknown): void {
    void this.deps.store.set(key, value).catch((error) => this.log(`storage ${key}: ${(error as Error).message}`))
  }

  /** The bots and open questions known now, kept for the next start. */
  private saveLastKnown(): void {
    const asks = Object.fromEntries(Object.entries(this.asks).filter(([, a]) => a.length).map(([bot, a]) => [bot, a[0]]))
    this.save('lastKnown', { bots: this.bots, asks })
  }

  /** A message is going out right now (to any bot, not only the selected one). */
  get isSending(): boolean {
    return this.sendingBot !== null
  }

  // ---------------------------------------------------------------- state

  state(): WalkieState {
    const bot = this.selected
    let status: Status = 'idle'
    const ui = this.ui
    let detail = t(ui, 'detail.ready')
    const stored = bot ? this.mailbox.answers[bot] : undefined
    const answer = stored ? { text: stored.text, subject: stored.subject, at: stored.at } : null
    if (!bot) {
      detail = t(ui, this.bots.length ? 'detail.pick' : 'detail.noBots')
    } else if (this.speakingBot === bot) {
      status = 'speaking'
      detail = t(ui, 'detail.reading', { bot: this.nameOf(bot) })
    } else if (this.sendingBot === bot) {
      status = 'sending'
      detail = t(ui, 'detail.sending', { bot: this.nameOf(bot) })
    } else if (this.mailbox.pendingBots().includes(bot)) {
      status = 'waiting'
      detail = t(ui, 'detail.waiting', { bot: this.nameOf(bot) })
    } else if (this.errors[bot]) {
      status = 'error'
      detail = this.errors[bot]
    } else if (answer) {
      detail = t(ui, 'detail.done')
    }
    const focus = this.focus && this.now() - this.focus.at < FOCUS_TTL_MS ? this.focus : null
    return {
      bots: this.bots.map((b): BotView => ({
        key: botKey(b),
        name: b.name,
        server: b.server?.name ?? null,
        specialty: b.specialty,
        paused: b.paused,
        voice: voiceFor(botKey(b), this.voices, b.name),
        asking: !!this.asks[botKey(b)]?.length
      })),
      selected: bot,
      chat: bot ? this.chatView(bot) : null,
      draft: this.draft,
      revision: this.draftRev,
      lang: ui,
      status,
      detail,
      answer,
      ask: bot ? this.askView(bot) : null,
      voiceOptions: VOICES,
      waitingFor: this.mailbox.pendingBots(),
      waitingSince: bot ? this.mailbox.waitingSince(bot) : null,
      agent: (bot && this.agents[bot]) ?? null,
      more: !!bot && !!this.rest[bot],
      rate: this.settings.rate,
      mic: this.mic,
      speaking: this.speakingAny || this.deps.voice.speaking,
      autoRead: this.settings.autoRead,
      notice: this.notice,
      focus
    }
  }

  /** The journal, for tests and diagnostics. */
  journal() {
    return this.mailbox.snapshot()
  }

  async refreshBots(): Promise<WalkieState> {
    const listed = await this.deps.cli.listBots()
    // An empty answer never wipes a list that is known.
    if (listed.length || !this.bots.length) this.bots = listed
    this.saveLastKnown()
    this.pickDefault()
    return this.changed()
  }

  /** The selected bot is one of the known ones; else the first active one. */
  private pickDefault(): void {
    if (!this.bots.length) return // nothing known: what was selected stays until the bots are known
    if (!this.selected || !this.find(this.selected)) {
      // One saved by its name alone is the bot with that name, if it moved to a server.
      const bot = this.bots.find((b) => b.name === this.selected) ?? this.bots.find((b) => !b.paused) ?? this.bots[0]
      this.selected = botKey(bot)
      this.save('selected', this.selected)
    }
  }

  /**
   * The UI's message box, synced on every edit. `revision` is the UI's edit counter; without one
   * each call is a new revision.
   */
  setDraft(text: string, revision?: number): WalkieState {
    this.draft = text.slice(0, 20_000)
    this.draftRev = typeof revision === 'number' ? revision : this.draftRev + 1
    this.save('draft', this.draft)
    return this.state()
  }

  /** Adds dictated words to the draft (a space between) and tells the UI; returns the new draft. */
  appendDraft(text: string): string {
    const words = text.trim()
    if (!words) return this.draft
    const base = this.draft.trimEnd()
    this.setDraft(base ? `${base} ${words}` : words)
    this.changed()
    return this.draft
  }

  /** Deletes the unsent draft; false when there was none. */
  clearDraft(): boolean {
    const had = this.draft.trim().length > 0
    this.setDraft('')
    if (had) this.changed()
    return had
  }

  /** The settings in force (a copy). */
  get currentSettings(): Settings {
    return { ...this.settings }
  }

  /** Names of the bots, for the transcriber's vocabulary. */
  get botNames(): string[] {
    return [...new Set(this.bots.map((b) => b.name))]
  }

  private find(key: string): Bot | undefined {
    return this.bots.find((b) => botKey(b) === key)
  }

  /** What the bot is called on screen and aloud. */
  private nameOf(key: string): string {
    return this.find(key)?.name ?? key
  }

  /** How the CLI's reads name the bot: its name here, or its id and its server. */
  private where(key: string): [string, string?] {
    const bot = this.find(key)
    return bot?.server ? [bot.id, bot.server.on] : [key]
  }

  /** How mail to the bot is addressed. */
  private addressOf(key: string): { bot: string; remote?: { name: string; id: string; on: string } } {
    const bot = this.find(key)
    return bot?.server ? { bot: key, remote: { name: bot.name, id: bot.id, on: bot.server.on } } : { bot: key }
  }

  // ---------------------------------------------------------------- bots

  nextBot(): Promise<WalkieState> {
    return this.step(1)
  }

  previousBot(): Promise<WalkieState> {
    return this.step(-1)
  }

  /** Moves the selection `delta` bots, skipping paused ones, and says the new name. */
  async step(delta: number): Promise<WalkieState> {
    if (!this.bots.length) await this.refreshBots().catch(() => {})
    const active = this.bots.filter((b) => !b.paused)
    if (!active.length) return this.changed()
    const at = active.findIndex((b) => botKey(b) === this.selected)
    const next = active[(((at < 0 ? 0 : at + delta) % active.length) + active.length) % active.length]
    return this.select(botKey(next), true)
  }

  select(key: string, announce = false): WalkieState {
    const bot = this.find(key)
    if (!bot) return this.changed()
    this.selected = key
    this.save('selected', key)
    if (announce) {
      // Switching cancels what is reading and anything queued, then says the new name.
      this.stop()
      const twin = bot.server && this.bots.some((b) => b !== bot && b.name === bot.name)
      void this.say(twin ? `${bot.name}, ${bot.server!.name}` : bot.name, detectLang(bot.specialty, this.ui), null, key)
    }
    // The new bot's open question (read aloud right after its name, once).
    void this.refreshAsk(key)
    return this.changed()
  }

  // ---------------------------------------------------------------- chats

  private chatView(bot: string): ChatView {
    const list = this.chatLists[bot]?.list
    const pick = this.chatPick[bot]
    const main = this.settings.chat === 'dedicated' ? 'Walkie' : t(this.ui, 'chat.main')
    return { title: pick ? pick.title || t(this.ui, 'chat.untitled') : main, home: !pick, index: pick ? (list ?? []).findIndex((c) => c.id === pick.id) + 1 : 0, total: list ? list.length + 1 : 0 }
  }

  /** L2 / R2: the previous or next open chat of the bot; the main one first, then the newest. Says its title. */
  async stepChat(delta: number): Promise<{ moved: boolean; state: WalkieState }> {
    const bot = this.selected
    if (!bot || this.chatStepping || this.sendingBot || this.answering || this.dictating) return { moved: false, state: this.changed() }
    this.chatStepping = true
    try {
      const list = await this.openChats(bot)
      if (this.selected !== bot || this.dictating) return { moved: false, state: this.changed() }
      if (!list.length) {
        this.showNotice(t(this.ui, 'notice.oneChat', { bot: this.nameOf(bot) }))
        return { moved: false, state: this.state() }
      }
      const n = list.length + 1
      const at = list.findIndex((c) => c.id === this.chatPick[bot]?.id) + 1
      const next = (((at + delta) % n) + n) % n
      if (next === 0) delete this.chatPick[bot]
      else this.chatPick[bot] = { id: list[next - 1].id, title: list[next - 1].title }
      const { title } = this.chatView(bot)
      this.stop()
      void this.say(title, detectLang(title, this.ui), null, bot)
      this.announce(bot)
      return { moved: true, state: this.changed() }
    } catch (error) {
      this.showNotice(t(this.ui, 'notice.chatsFailed', { bot: this.nameOf(bot), error: (error as Error).message }))
      return { moved: false, state: this.state() }
    } finally {
      this.chatStepping = false
    }
  }

  private async openChats(bot: string): Promise<Chat[]> {
    const known = this.chatLists[bot]
    if (known && this.now() - known.at < CHATS_FRESH_MS) return known.list
    const main = this.settings.chat === 'dedicated' ? this.mailbox.chats[bot] : undefined
    const list = (await this.deps.cli.listChats(...this.where(bot)))
      .filter((c) => !c.closed && (this.settings.chat === 'dedicated' ? c.id !== main : !c.home))
      .sort((a, b) => b.lastActivityAt - a.lastActivityAt)
    this.chatLists[bot] = { at: this.now(), list }
    return list
  }

  /** The panel opens: every bot is on its main chat again. */
  mainChats(): WalkieState {
    this.chatPick = {}
    return this.changed()
  }

  /**
   * Sends `text` at `revision` (else the draft at its revision) to the selected bot and starts
   * waiting for its answer. One send at a time: another one meanwhile is refused ("Still
   * sending…"). The draft is cleared only if its revision is still the one sent, so text typed
   * during the send stays. A second press of one Send (panel and shortcut) finds the lock or an
   * empty draft and does nothing.
   * `answerTo`: the question the words may answer (its event id), null for none (they go as a
   * message even with a question open); absent, whichever is open.
   */
  async send(text?: string, revision?: number, answerTo?: string | null): Promise<{ outcome: SendOutcome; state: WalkieState }> {
    const message = (text ?? this.draft).trim()
    // The draft at its revision, or the UI's text at its revision. Text without a revision is a
    // message of its own: not tied to the draft, never "already sent".
    const rev = text === undefined ? this.draftRev : revision
    const bot = this.selected
    if (this.sendingBot || this.answering) return { outcome: 'busy', state: this.changed() }
    // Each revision is sent once, whichever path (panel or Orca shortcut) asks first.
    if (rev !== undefined && rev <= this.sentRev) return { outcome: 'already', state: this.changed() }
    if (!bot) return { outcome: 'no-bot', state: this.fail(null, t(this.ui, 'err.pickFirst')) }
    if (!message) return { outcome: 'empty', state: this.changed() }
    // A question is open (with its chat known): the words answer it, with its context.
    const open = answerTo === null ? null : this.askOf(bot)
    if (typeof answerTo === 'string' && open?.eventId !== answerTo) {
      this.showNotice(t(this.ui, 'notice.questionChanged'))
      return { outcome: 'changed', state: this.changed() }
    }
    if (open?.chatId && open.decisions.length > 0 && this.navOf(bot)) return this.answerWithWords(bot, open, message, rev)
    const claimed = this.sentRev
    if (rev !== undefined) this.sentRev = rev
    this.sendingBot = bot
    delete this.errors[bot]
    this.changed()
    try {
      const lang = detectLang(message, this.ui)
      const picked = this.chatPick[bot]?.id ?? null
      const chatMode = picked ? 'dedicated' : this.settings.chat
      const chatId = picked ?? (chatMode === 'dedicated' ? await this.dedicatedChat(bot) : null)
      if (chatMode === 'dedicated' && !chatId && this.mailbox.awaitingNewChat(bot)) {
        // A second "new chat" before the first is answered would split the conversation.
        this.sendingBot = null
        this.sentRev = claimed
        this.notice = t(this.ui, 'err.waitFirst', { bot: this.nameOf(bot) })
        return { outcome: 'wait', state: this.changed() }
      }
      await this.mailbox.ask({
        ...this.addressOf(bot),
        subject: chatMode === 'dedicated' && !chatId ? 'Walkie' : subjectOf(message),
        body: this.settings.spokenHint ? `${HINT[lang]}\n\n${message}` : message,
        chatMode,
        chatId
      })
      this.sendingBot = null
      if (rev !== undefined && this.draftRev === rev) {
        this.draft = ''
        this.save('draft', '')
      }
      delete this.agents[bot]
      this.log(`sent to ${bot}`)
      return { outcome: 'sent', state: this.changed() }
    } catch (error) {
      this.sendingBot = null
      // Not sent: the same text can be sent again.
      this.sentRev = claimed
      // The chat may have been closed: they are read again at the next step.
      delete this.chatLists[bot]
      return { outcome: 'failed', state: this.fail(bot, t(this.ui, 'err.sendFailed', { bot: this.nameOf(bot), error: (error as Error).message })) }
    }
  }

  /** The bot's dedicated chat if the CLI still lists it open; else null (a new one is made). */
  private async dedicatedChat(bot: string): Promise<string | null> {
    const known = this.mailbox.chats[bot]
    if (!known) return null
    try {
      const chat = (await this.deps.cli.listChats(...this.where(bot))).find((c) => c.id === known)
      if (chat && !chat.closed && !chat.home) return known
      this.log(`dedicated chat ${known} of ${bot} is ${chat ? (chat.home ? 'its Home Chat' : 'closed') : 'gone'}; a new one will be made`)
      await this.mailbox.dropChat(bot)
      return null
    } catch (error) {
      this.log(`bot chats failed, keeping ${known}: ${(error as Error).message}`)
      return known
    }
  }

  private fail(bot: string | null, reason: string): WalkieState {
    if (bot) this.errors[bot] = reason
    else this.notice = reason
    this.log(reason)
    return this.changed()
  }

  // ---------------------------------------------------------------- answers

  private onAnswer(bot: string, answer: StoredAnswer): void {
    delete this.errors[bot]
    delete this.agents[bot]
    delete this.rest[bot]
    this.log(`answer from ${bot} (${answer.messageId}, ${answer.text.length} chars)`)
    this.changed()
    for (const listener of [...this.arrivals]) listener(bot)
    if (this.settings.autoRead) void this.read(bot, bot !== this.selected, answer.text)
    // The answer may carry a new question for the owner.
    void this.refreshAsk(bot)
  }

  // ---------------------------------------------------------------- voice

  /**
   * Reads an answer: `text` (the one that just arrived) or, for Listen, the bot's last answer.
   * `named` starts with the bot's name (an answer from another bot). A long one is read in its main
   * part; the rest waits for Triangle.
   */
  read(bot: string, named = false, text?: string): Promise<unknown> {
    if (this.dictating && text !== undefined) {
      this.deferredAnswers.push({ bot, text })
      if (this.deferredAnswers.length > DEFERRED_MAX) this.deferredAnswers.shift()
      return Promise.resolve()
    }
    const full = text ?? this.mailbox.answers[bot]?.text
    if (!full) return Promise.resolve()
    // A text with no clear language is read in the interface language (the owner's).
    const lang = detectLang(full, this.ui)
    const { lead, rest } = leadOf(speakable(full, lang))
    if (rest) this.rest[bot] = { text: rest, lang }
    else delete this.rest[bot]
    const spoken = rest ? `${lead} ${t(lang, 'say.more')}` : lead
    return this.say(named ? `${this.nameOf(bot)}: ${spoken}` : spoken, lang, bot)
  }

  /**
   * Queues speech so nothing talks over anything else. Each item belongs to the speech generation
   * it was queued in; Stop and bot switches start a new one, so older items never run.
   */
  private say(text: string, lang: Lang, bot: string | null, voiceBot: string | null = bot, valid?: () => boolean): Promise<unknown> {
    if (this.dictating) {
      // Only answers wait for the owner to finish; names and prompts of the moment are dropped.
      if (bot !== null && text.trim()) {
        this.deferred.push({ text, lang, bot, voiceBot, valid })
        if (this.deferred.length > DEFERRED_MAX) this.deferred.shift()
      }
      return Promise.resolve()
    }
    const gen = this.speechGen
    const job = async () => {
      if (gen !== this.speechGen || this.disposed || !text.trim() || (valid && !valid())) return
      this.speakingBot = bot
      this.speakingAny = true
      this.changed()
      try {
        this.log(`speaking (${lang}): ${text.slice(0, 80)}${text.length > 80 ? '…' : ''}`)
        await this.deps.voice.speak(text, lang, this.voiceSettings(voiceBot))
      } catch (error) {
        if (bot) this.errors[bot] = t(this.ui, 'err.readFailed', { error: (error as Error).message })
        this.log(`speech failed: ${(error as Error).message}`)
      } finally {
        if (gen === this.speechGen) {
          this.speakingBot = null
          this.speakingAny = false
          this.changed()
        }
      }
    }
    const next = this.speechQueue.then(job, job)
    this.speechQueue = next.catch(() => {})
    return next
  }

  /** Listen / Stop: stops speech, or reads the selected bot's last answer again. */
  async listen(): Promise<WalkieState> {
    if (this.deps.voice.speaking || this.speakingAny) return this.stop()
    const bot = this.selected
    if (!bot) return this.changed()
    const rest = this.rest[bot]
    if (rest) {
      delete this.rest[bot]
      void this.say(rest.text, rest.lang, bot)
      return this.changed()
    }
    if (!this.mailbox.answers[bot]) {
      // In the language of the bot (a Spanish bot is not answered in English).
      const lang = detectLang(this.find(bot)?.specialty ?? '', this.ui)
      void this.say(t(lang, 'say.noAnswer', { bot: this.nameOf(bot) }), lang, null)
    }
    else void this.read(bot)
    return this.changed()
  }

  /** The settings for reading as `bot`: its voice in Spanish and the paired one in English. */
  private voiceSettings(bot: string | null): Settings {
    const key = bot ?? this.selected ?? ''
    const id = voiceFor(key, this.voices, this.nameOf(key))
    return { ...this.settings, voiceEs: edgeVoice(id, 'es'), voiceEn: edgeVoice(id, 'en'), ui: this.ui }
  }

  // ---------------------------------------------------------------- voices

  /** Gives `bot` the voice `id` (one of VOICES), remembers it and lets it say a sample. */
  setVoice(bot: string, id: string): WalkieState {
    if (!this.find(bot) || !isVoice(id)) return this.changed()
    this.voices[bot] = id
    this.save('voices', this.voices)
    this.stop()
    void this.say(sampleFor(this.nameOf(bot), this.ui), this.ui, null, bot)
    return this.changed()
  }

  // ---------------------------------------------------------------- dictation

  /**
   * The owner starts talking: what is being read is cut at once and nothing is read until
   * `endDictation` (answers that arrive meanwhile wait and are read then).
   */
  beginDictation(): void {
    this.dictating = true
    this.mailbox.expectSend(true)
    this.deferred = []
    this.deferredAnswers = []
    this.stop()
  }

  /** The owner finished (sent, cancelled or kept the text): reads what arrived meanwhile. */
  endDictation(): void {
    if (!this.dictating) return
    this.dictating = false
    this.mailbox.expectSend(false)
    const waiting = this.deferred
    const answers = this.deferredAnswers
    this.deferred = []
    this.deferredAnswers = []
    for (const item of waiting) void this.say(item.text, item.lang, item.bot, item.voiceBot, item.valid)
    for (const item of answers) void this.read(item.bot, item.bot !== this.selected, item.text)
    this.changed()
  }

  /** True while the owner dictates (nothing is read aloud). */
  get isDictating(): boolean {
    return this.dictating
  }

  /** Stops what is being read and everything queued. */
  stop(): WalkieState {
    this.speechGen++
    this.deps.voice.stop()
    // A reading that was cut starts over, it does not go on with the rest.
    if (this.speakingBot) delete this.rest[this.speakingBot]
    this.speakingBot = null
    this.speakingAny = false
    return this.changed()
  }

  async setAutoRead(value: boolean): Promise<WalkieState> {
    this.settings.autoRead = value
    await this.deps.settings.set('autoRead', value).catch((error) => this.log(`autoRead: ${(error as Error).message}`))
    return this.changed()
  }

  /** The speaking rate, one of RATES; used from the next reading on. */
  async setRate(value: number): Promise<WalkieState> {
    if (!RATES.some((r) => r === value)) return this.changed()
    this.settings.rate = value
    await this.deps.settings.set('rate', value).catch((error) => this.log(`rate: ${(error as Error).message}`))
    return this.changed()
  }

  /** The microphone the transcriber uses, for the screen. */
  setMic(name: string): WalkieState {
    if (name) this.mic = name
    return this.changed()
  }

  toggleAutoRead(): Promise<WalkieState> {
    return this.setAutoRead(!this.settings.autoRead)
  }

  showNotice(message: string): void {
    this.notice = message
    this.log(message)
    this.changed()
  }

  dismissNotice(): WalkieState {
    this.notice = null
    return this.changed()
  }

  // ---------------------------------------------------------------- questions (Needs you)

  /** The open questions of `bot`; in a chat that was picked, only the ones of that chat. */
  private asksOf(bot: string): Ask[] {
    const pick = this.chatPick[bot]
    const all = this.asks[bot] ?? []
    return pick ? all.filter((a) => a.chatId === pick.id) : all
  }

  /** The question of `bot` that is shown. */
  private askOf(bot: string): Ask | null {
    return this.asksOf(bot)[0] ?? null
  }

  private askView(bot: string): AskView | null {
    const ask = this.askOf(bot)
    const nav = this.navOf(bot)
    if (!ask || !nav) return null
    const current = ask.decisions[nav.current]
    return {
      item: ask.item,
      eventId: ask.eventId,
      context: ask.context,
      decisions: ask.decisions.map((d, i) => ({
        question: d.question,
        options: d.options.map((o) => ({ ...o })),
        multi: d.multi === true,
        picked: nav.picks[i] ? [...nav.picks[i]!] : null,
        ticked: [...nav.ticked[i]]
      })),
      current: nav.current,
      cursor: nav.cursor[nav.current] ?? -1,
      pending: this.asksOf(bot).length,
      canAccept: ask.chatId !== null && !!current && current.options.length > 0 && (nav.cursor[nav.current] ?? -1) >= 0
    }
  }

  /** Where the person is in `bot`'s open question; a different question starts from its marked options. */
  private navOf(bot: string): AskNav | null {
    const ask = this.askOf(bot)
    if (!ask) {
      delete this.nav[bot]
      return null
    }
    let nav = this.nav[bot]
    if (!nav || nav.eventId !== ask.eventId) {
      nav = this.nav[bot] = {
        eventId: ask.eventId,
        current: 0,
        cursor: ask.decisions.map((d) => d.options.findIndex((o) => o.recommended)),
        picks: ask.decisions.map(() => null),
        ticked: ask.decisions.map(() => [])
      }
    }
    return nav
  }

  private markAnswered(eventId: string): void {
    this.answered.add(eventId)
    // Remembered across restarts: Orca keeps listing the card until the bot moves the item.
    const list = [...this.answered].slice(-ANSWERED_MAX)
    this.answered = new Set(list)
    this.save('answeredAsks', list)
  }

  /**
   * Reads `bot`'s open question from Orca. A new one for the selected bot is read aloud once
   * (when auto-read is on). Answered ones are never offered again. A failed read keeps the last
   * one known for showing (`strict` throws instead, for acting on it). A read that finishes after
   * a newer one started is dropped, so an old answer never brings back a question.
   */
  async refreshAsk(bot: string, strict = false): Promise<Ask | null> {
    const list = this.deps.cli.listAsks
    if (!list) return null
    const seq = (this.askSeq[bot] = (this.askSeq[bot] ?? 0) + 1)
    try {
      const open = (await list.call(this.deps.cli, ...this.where(bot))).filter((a) => !this.answered.has(a.eventId))
      if (seq < (this.askApplied[bot] ?? 0)) return this.askOf(bot)
      this.askApplied[bot] = seq
      const before = this.askOf(bot)
      const count = this.asks[bot]?.length ?? 0
      // The one on screen stays while it is open; else the newest with buttons, else the newest.
      const buttons = (a: Ask) => a.decisions.some((d) => d.options.length > 0)
      const ask = open.find((a) => a.eventId === before?.eventId && buttons(a)) ?? open.find(buttons) ?? open.find((a) => a.eventId === before?.eventId) ?? open[0] ?? null
      this.asks[bot] = ask ? [ask, ...open.filter((a) => a !== ask)] : []
      if (ask?.eventId !== before?.eventId) this.log(ask ? `${bot} asks (item ${ask.item}, ${ask.decisions.length} decision(s))` : `${bot}: no open question`)
      this.announce(bot)
      if (ask?.eventId !== before?.eventId || open.length !== count) {
        this.saveLastKnown()
        this.changed()
      }
      return this.askOf(bot)
    } catch (error) {
      this.log(`questions of ${bot} unavailable: ${(error as Error).message}`)
      if (strict) throw error
      return this.askOf(bot)
    }
  }

  /** Reads the selected bot's question aloud, once. */
  private announce(bot: string): void {
    const ask = this.askOf(bot)
    if (!ask || bot !== this.selected || this.announced.has(ask.eventId)) return
    this.announced.add(ask.eventId)
    if (!this.settings.autoRead) return
    const lang = detectLang(ask.decisions.map((d) => d.question).join(' ') || ask.context, this.ui)
    void this.say(speakable(askLine(this.nameOf(bot), ask, lang), lang), lang, bot, bot, () => this.askOf(bot)?.eventId === ask.eventId)
  }

  /** Says `text` at once (a move on a question), in the question's language, when reading aloud is on. */
  private sayNow(bot: string, text: string, lang: Lang): void {
    if (!this.settings.autoRead || !text.trim()) return
    this.stop()
    void this.say(text, lang, null, bot)
  }

  /** Reads the decision `nav.current`: its place ("2 of 3") and question; with its options when asked. */
  private sayDecision(bot: string, ask: Ask, nav: AskNav, withOptions: boolean): void {
    const d = ask.decisions[nav.current]
    const lang = detectLang(d.question, this.ui)
    const place = ask.decisions.length > 1 ? `${t(lang, 'say.questionOf', { n: String(nav.current + 1), total: String(ask.decisions.length) })} ` : ''
    const options = withOptions && d.options.length ? ` ${t(lang, d.multi ? 'say.optionsMulti' : 'say.options')}: ${d.options.map((o) => o.label).join('; ')}.` : ''
    this.sayNow(bot, speakable(`${place}${d.question}${options}`, lang), lang)
  }

  /** The D-pad: left/right change the decision, up/down the option. Moves nothing it cannot. */
  askMove(direction: AskDirection): { moved: boolean; state: WalkieState } {
    const bot = this.selected
    const ask = bot ? this.askOf(bot) : null
    const nav = bot ? this.navOf(bot) : null
    if (!bot || !ask || !nav || this.answering || this.sendingBot) return { moved: false, state: this.changed() }
    if (direction === 'left' || direction === 'right') {
      const n = ask.decisions.length
      if (n < 2) return { moved: false, state: this.changed() }
      nav.current = (nav.current + (direction === 'right' ? 1 : -1) + n) % n
      this.sayDecision(bot, ask, nav, true)
      return { moved: true, state: this.changed() }
    }
    const d = ask.decisions[nav.current]
    if (d.options.length < 2) return { moved: false, state: this.changed() }
    const from = nav.cursor[nav.current] ?? -1
    const at = from < 0 ? (direction === 'down' ? 0 : d.options.length - 1) : (from + (direction === 'down' ? 1 : -1) + d.options.length) % d.options.length
    nav.cursor[nav.current] = at
    const o = d.options[at]
    const lang = detectLang(d.question, this.ui)
    const marks = [o.recommended ? t(lang, 'say.marked') : '', d.multi && nav.ticked[nav.current].includes(at) ? t(lang, 'say.ticked') : ''].filter(Boolean)
    this.sayNow(bot, speakable(marks.length ? `${o.label}, ${marks.join(', ')}` : o.label, lang), lang)
    return { moved: true, state: this.changed() }
  }

  /** Jumps to decision `index` (a tap on its tab). */
  askGoto(index: number): { moved: boolean; state: WalkieState } {
    const bot = this.selected
    const ask = bot ? this.askOf(bot) : null
    const nav = bot ? this.navOf(bot) : null
    if (!bot || !ask || !nav || !Number.isInteger(index) || index < 0 || index >= ask.decisions.length || index === nav.current) return { moved: false, state: this.changed() }
    nav.current = index
    this.sayDecision(bot, ask, nav, false)
    return { moved: true, state: this.changed() }
  }

  /**
   * Cross: confirms the highlighted option of the decision on screen. In a multiple one it ticks
   * or unticks it (the tick button then confirms the set). Once every decision is picked, the
   * answer goes to the chat the question was asked in.
   */
  acceptAsk(eventId?: string): Promise<{ outcome: AnswerOutcome; state: WalkieState }> {
    return this.askStep({ kind: 'cursor' }, eventId)
  }

  /** A tap on option `label` of decision `index`: picks it (a multiple decision ticks or unticks it). */
  chooseOption(index: number, label: string, eventId?: string): Promise<{ outcome: AnswerOutcome; state: WalkieState }> {
    return this.askStep({ kind: 'option', index, label }, eventId)
  }

  /** Confirms the ticked options of the multiple decision on screen. */
  submitTicked(eventId?: string): Promise<{ outcome: AnswerOutcome; state: WalkieState }> {
    return this.askStep({ kind: 'ticked' }, eventId)
  }

  /** Circle held: the decision on screen is answered no. Words waiting in the box are another matter and stay. */
  rejectAsk(eventId: string): Promise<{ outcome: AnswerOutcome; state: WalkieState }> {
    return this.askStep({ kind: 'no' }, eventId)
  }

  /** The decision on screen is a multiple one with something ticked (the tick button can confirm). */
  get canSubmitTicked(): boolean {
    const bot = this.selected
    const ask = bot ? this.askOf(bot) : null
    const nav = bot ? this.navOf(bot) : null
    return !!ask && !!nav && ask.decisions[nav.current]?.multi === true && nav.ticked[nav.current].length > 0
  }

  private async askStep(
    step: { kind: 'cursor' } | { kind: 'ticked' } | { kind: 'no' } | { kind: 'option'; index: number; label: string },
    shownEventId?: string
  ): Promise<{ outcome: AnswerOutcome; state: WalkieState }> {
    const bot = this.selected
    if (!bot) return { outcome: 'none', state: this.changed() }
    if (this.answering || this.sendingBot) return { outcome: 'busy', state: this.changed() }
    const ask = this.askOf(bot)
    const nav = this.navOf(bot)
    if (!ask || !nav) return { outcome: 'none', state: this.changed() }
    // The question the person has in front of them: that one, and only that one, gets answered.
    if (shownEventId !== undefined && shownEventId !== ask.eventId) {
      this.showNotice(t(this.ui, 'notice.questionChanged'))
      return { outcome: 'changed', state: this.changed() }
    }
    if (step.kind !== 'option' && step.kind !== 'no' && this.draft.trim()) return { outcome: 'changed', state: this.changed() }
    if (!ask.chatId) {
      this.showNotice(t(this.ui, 'notice.unknownChat'))
      return { outcome: 'failed', state: this.changed() }
    }
    this.answering = true
    try {
      if (step.kind === 'no') {
        nav.picks[nav.current] = [t(detectLang(ask.decisions[nav.current]?.question ?? ask.context, this.ui), 'say.no')]
        return await this.advanceAsk(bot, ask, nav, true)
      }
      // Every decision already picked (a send failed before): this press sends it again.
      if (step.kind !== 'option' && nav.picks.every((p) => p !== null)) return await this.finishAsk(bot, ask, nav)
      if (step.kind === 'option') {
        const index = step.index
        const d = ask.decisions[index]
        const at = d ? d.options.findIndex((o) => o.label === step.label) : -1
        if (!d || at < 0) return { outcome: 'none', state: this.changed() }
        nav.current = index
        nav.cursor[index] = at
        if (d.multi) return this.tick(nav, index, at)
        nav.picks[index] = [d.options[at].label]
        return await this.advanceAsk(bot, ask, nav)
      }
      const index = nav.current
      const d = ask.decisions[index]
      if (!d.options.length) {
        this.showNotice(t(this.ui, 'notice.wantsWords'))
        return { outcome: 'no-recommended', state: this.changed() }
      }
      if (step.kind === 'ticked') {
        const ticked = nav.ticked[index]
        if (!d.multi || !ticked.length) {
          this.showNotice(t(this.ui, 'notice.tickFirst'))
          return { outcome: 'no-recommended', state: this.changed() }
        }
        nav.picks[index] = [...ticked].sort((x, y) => x - y).map((i) => d.options[i].label)
        return await this.advanceAsk(bot, ask, nav)
      }
      const at = nav.cursor[index] ?? -1
      if (at < 0) {
        // Nothing is marked and nothing was moved to: never pick blind.
        this.showNotice(t(this.ui, 'notice.noMarked'))
        return { outcome: 'no-recommended', state: this.changed() }
      }
      if (d.multi) return this.tick(nav, index, at)
      nav.picks[index] = [d.options[at].label]
      return await this.advanceAsk(bot, ask, nav)
    } finally {
      this.answering = false
    }
  }

  private tick(nav: AskNav, index: number, at: number): { outcome: AnswerOutcome; state: WalkieState } {
    const ticked = nav.ticked[index]
    const where = ticked.indexOf(at)
    if (where >= 0) ticked.splice(where, 1)
    else ticked.push(at)
    nav.picks[index] = null
    return { outcome: 'ticked', state: this.changed() }
  }

  /** The decision just set: on to the next one still open, or send the whole answer. */
  private async advanceAsk(bot: string, ask: Ask, nav: AskNav, keepDraft = false): Promise<{ outcome: AnswerOutcome; state: WalkieState }> {
    const n = ask.decisions.length
    for (let k = 1; k <= n; k++) {
      const next = (nav.current + k) % n
      if (nav.picks[next] === null) {
        nav.current = next
        this.sayDecision(bot, ask, nav, true)
        return { outcome: 'picked', state: this.changed() }
      }
    }
    return this.finishAsk(bot, ask, nav, keepDraft)
  }

  /** Sends what every decision picked to the chat the question was asked in. `keepDraft`: words in the box do not stand in the way. */
  private async finishAsk(bot: string, ask: Ask, nav: AskNav, keepDraft = false): Promise<{ outcome: AnswerOutcome; state: WalkieState }> {
    // The card may have changed meanwhile: look again before answering it.
    let fresh: Ask | null
    try {
      fresh = await this.refreshAsk(bot, true)
    } catch (error) {
      return { outcome: 'failed', state: this.fail(bot, t(this.ui, 'err.checkFailed', { bot: this.nameOf(bot), error: (error as Error).message })) }
    }
    if (this.selected !== bot || !fresh) return { outcome: 'none', state: this.changed() }
    if (fresh.eventId !== ask.eventId) {
      this.showNotice(t(this.ui, 'notice.questionChanged'))
      return { outcome: 'changed', state: this.changed() }
    }
    // Words typed while the question was being checked win: they are the answer, not this pick.
    if (!keepDraft && this.draft.trim()) return { outcome: 'changed', state: this.changed() }
    const chatId = ask.chatId
    if (!chatId) {
      this.showNotice(t(this.ui, 'notice.unknownChat'))
      return { outcome: 'failed', state: this.changed() }
    }
    // The notices are in the interface language; what goes to the bot follows the question's own.
    const es = detectLang(ask.decisions.map((d) => d.question).join(' ') || ask.context, this.ui) === 'es'
    const lang: Lang = es ? 'es' : 'en'
    const lines = ask.decisions.map((d, i) => {
      const said = (nav.picks[i] ?? []).join(', ').replace(/[.!?\s]+$/, '')
      return es ? `Sobre «${d.question}»: ${said}.` : `On "${d.question}": ${said}.`
    })
    const message = lines.join('\n')
    this.sendingBot = bot
    delete this.errors[bot]
    this.changed()
    try {
      await this.mailbox.ask({
        ...this.addressOf(bot),
        subject: es ? `Re: ${ask.title || 'tu pregunta'}` : `Re: ${ask.title || 'your question'}`,
        body: this.settings.spokenHint ? `${HINT[lang]}\n\n${message}` : message,
        // The answer goes where the question was asked.
        chatMode: 'dedicated',
        chatId
      })
    } catch (error) {
      this.sendingBot = null
      return { outcome: 'failed', state: this.fail(bot, t(this.ui, 'err.answerFailed', { bot: this.nameOf(bot), error: (error as Error).message })) }
    }
    this.sendingBot = null
    this.markAnswered(ask.eventId)
    this.asks[bot] = this.asks[bot].filter((a) => a.eventId !== ask.eventId)
    delete this.nav[bot]
    this.log(`answered ${bot}'s question (item ${ask.item}): ${nav.picks.map((p) => (p ?? []).join('+')).join(' | ')}`)
    // The next one, if it is known, shows now; a new one as soon as Orca lists it.
    this.announce(bot)
    void this.refreshAsk(bot)
    this.againTimer?.cancel()
    this.againTimer = this.setTimer(() => void this.refreshAsk(bot), ASK_AGAIN_MS)
    return { outcome: 'answered', state: this.changed() }
  }

  // ---------------------------------------------------------------- the agent

  /**
   * Stops the turn of the selected bot's agent, where Orca allows it, and says what really happened:
   * `stopped` only once Orca shows the agent no longer works. Nothing is sent in place of a stop.
   */
  async stopAgent(): Promise<StopOutcome> {
    const bot = this.selected
    const name = bot ? this.nameOf(bot) : ''
    const { agentPlace, interruptTerminal } = this.deps.cli
    if (!bot) return { outcome: 'no-bot', bot: '' }
    if (!agentPlace || !interruptTerminal) return { outcome: 'unsupported', bot: name }
    const [who, ...server] = this.where(bot)
    const look = (chatId: string) => agentPlace.call(this.deps.cli, chatId, ...server)
    try {
      const chatId = this.chatPick[bot]?.id ?? (await this.deps.cli.listChats(who, ...server)).find((c) => c.home && !c.closed)?.id
      if (!chatId) throw new Error(t(this.ui, 'err.noChat'))
      const agent = await look(chatId)
      if (agent.state !== 'working') return { outcome: 'idle', bot: name }
      if (!agent.terminal) return { outcome: 'unsupported', bot: name }
      await interruptTerminal.call(this.deps.cli, agent.terminal, ...server)
      for (let waited = 0; waited < STOP_WAIT_MS; waited += STOP_CHECK_MS) {
        if ((await look(chatId)).state !== 'working') return { outcome: 'stopped', bot: name }
        await (this.deps.sleep ?? sleep)(STOP_CHECK_MS)
      }
      return { outcome: 'unconfirmed', bot: name }
    } catch (error) {
      return { outcome: 'failed', bot: name, error: (error as Error).message }
    }
  }

  /**
   * The person's words (typed, or said with Square) answer the decision on screen of the open
   * question, instead of going to the bot as a message of their own. The words are consumed: the
   * draft is cleared and a failed send of the whole answer keeps them in place.
   */
  private async answerWithWords(bot: string, ask: Ask, message: string, rev: number | undefined): Promise<{ outcome: SendOutcome; state: WalkieState }> {
    const nav = this.navOf(bot)!
    if (rev !== undefined) this.sentRev = rev
    this.answering = true
    try {
      nav.picks[nav.current] = [message]
      if (rev !== undefined && this.draftRev === rev) {
        this.draft = ''
        this.save('draft', '')
      }
      const { outcome, state } = await this.advanceAsk(bot, ask, nav)
      return { outcome: outcome === 'answered' ? 'answered' : outcome === 'failed' ? 'failed' : 'picked', state }
    } finally {
      this.answering = false
    }
  }

  // ---------------------------------------------------------------- talk

  /** Talk: asks the UI to show itself and focus its message box. */
  requestFocus(): FocusRequest {
    const request = { at: this.now() }
    this.focus = request
    for (const listener of this.focusListeners) listener(request)
    this.changed()
    return request
  }

  focusDone(focused: boolean): void {
    this.focus = null
    if (!focused) this.log('the message box could not take focus')
  }
}
