/**
 * The Walkie Talkie for Orca cycle, free of Orca: bot list and selection, draft, send, mailbox wait,
 * answer matching, speaking, auto-read and status. Everything outside comes in as adapters
 * (CLI, voice, storage, settings, log, timers); changes go out through `onChange` and
 * `onFocus`. src/worker.ts wires it to Orca; another host (a game overlay) can wire it too.
 * Nothing here imports `orca`, the panel or the host API.
 */
import { randomUUID } from 'node:crypto'
import { botKey, CliError, UNSURE_CODES, type AgentPlace, type Ask, type Bot, type BotList, type Chat } from './bots.ts'
import { Turns, type LastText, type Place, type TurnsCli } from './turns.ts'
import { Mailbox, sleep, type AskRequest, type MailboxCli, type StorePort, type Timer } from './mailbox.ts'
import { Box, sameAim, type Aim, type Retry, type Words } from './box.ts'
import { detectLang, speakable, subjectOf, type Lang } from './text.ts'
import { edgeVoice, isVoice, sampleFor, VOICES, voiceFor, type VoiceOption } from './voices.ts'
import { resolveLang, t, type LanguageSetting } from '../panel/i18n.ts'

export { ANSWER_TIMEOUT_MS, FOLLOW_MS, MAILBOX_GRACE_MS } from './mailbox.ts'

export type Status = 'idle' | 'sending' | 'waiting' | 'speaking' | 'error'
export type BotView = {
  /** Names the bot among all (two may share a name): what `selected`, `waitingFor` and the requests use. */
  key: string
  name: string
  /** The paired server it lives on; null: this computer. */
  server: string | null
  /** That server does not answer now: what is shown is the last known. */
  away: boolean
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
/** The chat on screen, where the next message goes: its title and place among the bot's open chats (`total` 0: not read yet). `id` null: the main one. */
export type ChatView = { id: string | null; title: string; home: boolean; index: number; total: number }
/**
 * Who the words in the box (or being said) are for. `elsewhere`: not what is on screen now.
 * `lost`: the question or the chat is gone; a Cross after the notice sends them to the same bot as a
 * message. `aside`: and a question is on screen, so a Cross acts on that one, not on these words.
 */
export type DraftFor = { bot: string; server: string | null; chat: string | null; answers: boolean; elsewhere: boolean; lost: 'question' | 'chat' | null; aside: boolean }
/** The last text of the bot in the chat on screen, whole (Markdown). `arrived`: it answers something said from here. */
export type AnswerView = { text: string; at: number; arrived: boolean }
/** Talk: the UI shows itself and focuses its message box (dictation is the person's Win+H). */
export type FocusRequest = { at: number }
/** `answered`/`picked`: the words answered the open question (all of it / one decision of it); `changed`: it is no longer the one they were meant for, so they stay in the box; `returned`: the message in the box came back an instant ago. */
export type SendOutcome = 'returned' | 'sent' | 'already' | 'empty' | 'no-bot' | 'busy' | 'wait' | 'failed' | 'answered' | 'picked' | 'changed'
/**
 * Result of a step on a bot's question: `answered` (all of it was sent), `picked` (one decision is
 * set, others are open), `ticked` (an option of a multiple one was ticked or unticked), or why not.
 */
export type AnswerOutcome = 'answered' | 'picked' | 'ticked' | 'none' | 'no-recommended' | 'changed' | 'busy' | 'failed'
/**
 * What came of stopping the bot's agent: `stopped` only when Orca shows it no longer works;
 * `asked`: the agent of a chat was asked to stop and wait (Orca has no way to make it);
 * `unsupported`: Orca gives a plugin no way to stop that kind of agent.
 */
export type StopOutcome = { outcome: 'stopped' | 'asked' | 'unconfirmed' | 'unsupported' | 'idle' | 'failed' | 'no-bot'; bot: string; error?: string }
/** The D-pad on a question: left/right change the decision, up/down the option. */
export type AskDirection = 'left' | 'right' | 'up' | 'down'
/** What a chat said last; `mailed`: it came as mail, and stays until the chat says something other than `over`. */
type ChatText = { text: string; asked: Lang | null; at: number; arrived: boolean; mailed?: boolean; over?: string | null }
/** An answer to read aloud: of which bot and chat (null: its main one). */
type Reading = { bot: string; chat: string | null; title: string; text: string; asked: Lang | null }
/** Where the person is in an open question. */
type AskNav = { eventId: string; bot: string; current: number; cursor: number[]; picks: (string[] | null)[]; ticked: number[][]; spoken: Record<number, Words>; retry?: Retry }

export type WalkieState = {
  bots: BotView[]
  /** The selected bot's key. */
  selected: string | null
  /** The selected bot's chat; null with no bot. */
  chat: ChatView | null
  draft: string
  /** Who the draft is for; null with none. */
  draftFor: DraftFor | null
  /** Messages that wait for the box to be free, or for their bot to be on screen (a send that failed), and whose they are. */
  draftsWaiting: number
  draftsWaitingFor: string[]
  /** The draft's revision (the UI's edit counter); a UI continues counting from it. */
  revision: number
  /** The language of the interface text: Orca's own, or the one the setting forces. */
  lang: Lang
  /** What the selected bot is doing. */
  status: Status
  /** One plain sentence about `status` ("Waiting for Orion…", or an error's reason). */
  detail: string
  answer: AnswerView | null
  /** The chat on screen is being read (`answer` is then what it said before, if known), or could not be read. */
  reading: boolean
  unread: boolean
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
  if (typeof all.autoRead === 'boolean') s.autoRead = all.autoRead
  return s
}

// ------------------------------------------------------------------ adapters

/** The CLI side: src/bots.ts OrcaCli fits it. */
export type CliPort = MailboxCli & TurnsCli & {
  listBots(): Promise<BotList>
  /** `server` (here and below): the paired server to ask, with the bot's id as `bot`. */
  listChats(bot: string, server?: string): Promise<Chat[]>
  /** The sessions `agent list` names on that computer. */
  listAgentIds(server?: string): Promise<string[]>
  /** The bot's open questions to its owner; absent in fakes that do not ask. */
  listAsks?(bot: string, server?: string): Promise<Ask[]>
  /** What the agent of a chat is doing, and the interrupt of one that runs in a terminal. */
  agentPlace?(chatId: string, server?: string): Promise<AgentPlace>
  interruptTerminal?(handle: string, server?: string): Promise<void>
  /** Puts a message in the turn a chat agent is running. */
  steer?(chatId: string, text: string, server?: string): Promise<void>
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

/** What was looked up while a message was said serves for as long as a recording lasts. */
const READY_MS = 150_000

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
/** Words whose question or chat is gone go elsewhere only with a press this long after it was said. */
export const LOST_READ_MS = 1_000
/** A message that came back to the box by itself is not sent or deleted by a press before this: the thumb was already moving. */
export const BOX_SETTLE_MS = 600
/** How often, and for how long, an agent that was asked to stop is looked at. */
const ASKED_CHECK_MS = 3_000
const ASKED_WAIT_MS = 120_000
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

/** The first words of a message, to name it. */
const excerpt = (text: string) => (text.length > 40 ? `${text.slice(0, 39).trimEnd()}…` : text)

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

/** Names a chat of a bot (null: its main one) among all. */
const slot = (bot: string, chat: string | null) => `${bot}\n${chat ?? ''}`

export class WalkieCore {
  private bots: Bot[] = []
  private selected: string | null = null
  /** The bot the person picked; another one is shown only while that one is not listed. */
  private wanted: string | null = null
  private readonly box = new Box()
  /** The message going out now; it is no longer in the box. */
  private out: Words | null = null
  /** Who what is being said is for, from the press that started it. */
  private saying: Aim | null = null
  private draftRev = 0
  /** The newest revision sent (or being sent); a send at or below it is a no-op. */
  private sentRev = -1
  private errors: Record<string, string> = {}
  private sendingBot: string | null = null
  /** The question whose whole answer is going out: the words in it are not back until that fails. */
  private sendingAnswer: string | null = null
  private speakingBot: string | null = null
  private speakingAny = false
  private speechGen = 0
  private notice: string | null = null
  /** The message in the box the notice talks about: once it is not there, neither is the notice. */
  private noticeAbout: Words | null = null
  /** The last notice, and it said these words lost their destination: a press may now send them. Any change of screen undoes it. */
  private told: { words: Words; at: number } | null = null
  /** The bot, chat and question on screen at the last change. */
  private view = ''
  /** The box was last changed by the plugin (words dictated, a message that came back), and when one came back. */
  private boxByCore = false
  private returnedAt = -Infinity
  private focus: FocusRequest | null = null
  private settings: Settings = { ...DEFAULT_SETTINGS }
  /** Orca's UI language as the panel reported it (BCP-47); null until a panel has. */
  private locale: string | null = null
  private speechQueue: Promise<unknown> = Promise.resolve()
  private disposed = false
  /** The chats whose agent was asked to stop and has not yet. */
  private stopping = new Set<string>()
  /** The chats of each bot that L2 and R2 go through after its main one, and when they were read. */
  private chatLists: Record<string, { at: number; list: Chat[] }> = {}
  /** The chat picked for each bot; absent: its main one. Never saved: opening starts on the main chat. */
  private chatPick: Record<string, { id: string; title: string }> = {}
  /** A change of chat waiting for the list of chats; `aim`: of the words that started meanwhile. */
  private chatStep: { bot: string; done: Promise<void>; aim?: Aim } | null = null
  /** The main chat of each bot as Orca last listed it, and when. */
  private mains: Record<string, { id: string | null; at: number }> = {}
  /** The last text of each chat that was read, by `slot`; null: it has none. */
  private texts: Record<string, ChatText | null> = {}
  /** Per chat: the newest read whose result was kept. */
  private textApplied: Record<string, number> = {}
  /** The reads the screen waits for, by chat; the chats whose last one failed; the ones being looked at again quietly. */
  private readonly loading = new Map<string, Promise<void>>()
  private readonly unread = new Set<string>()
  private readonly glancing = new Set<string>()
  /** The chat on screen when a read was last started for it, and whether Triangle waits for one. */
  private shownSlot: string | null = null
  private wantsReading = false
  private loaded = false
  private mic = ''
  /** What Orca last said of the agent of a bot whose answer is awaited. */
  private agents: Record<string, string | null> = {}
  /** Each bot's chosen voice (id), by bot key; a bot not here has its starting voice. */
  private voices: Record<string, string> = {}
  /** The open questions of each bot to its owner, as last read from Orca; the first is the one shown. */
  private asks: Record<string, Ask[]> = {}
  /** Where the person is in each open question (decision, option, picks), by its event id. */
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
  private deferredAnswers: Reading[] = []
  private pollTimer: Timer | null = null
  private botsTimer: Timer | null = null
  private againTimer: Timer | null = null
  private pollCursor = 0
  private polls = 0
  private readonly setTimer: (fn: () => void, ms: number) => Timer
  /** Messages go straight to the bot's chat; the mailbox is for what has no open chat to go to. */
  private readonly turns: Turns
  private readonly mailbox: Mailbox
  /** Where what is being said will go, looked up while it is said. */
  private ready: { bot: string; chat: string | null; at: number; place: Promise<Place | null> } | null = null
  /** Messages that may have left are being looked for in their chats; each one, until it is known. */
  private checking: Promise<void> | null = null
  private readonly looking = new Map<Words, Promise<'there' | 'absent' | 'unknown'>>()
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
    this.turns = new Turns({
      cli: deps.cli,
      store: deps.store,
      log: this.log,
      now: this.now,
      sleep: deps.sleep,
      events: {
        answer: (turn, { text, asked, last, order, id }) => {
          const chat = this.chatOf(turn.bot, turn.aim.chat?.id ?? null)
          this.keepText(slot(turn.bot, chat), last.text === null ? { text, asked } : last, order)
          this.onAnswer({ bot: turn.bot, chat, title: turn.aim.chat?.title ?? '', text, asked }, id)
        },
        silent: (bot) => {
          this.showNotice(t(this.ui, 'notice.silent', { bot: this.nameOf(bot) }))
          const lang = detectLang(this.find(bot)?.specialty ?? '', this.ui)
          if (this.settings.autoRead) void this.say(t(lang, 'say.silent', { bot: this.nameOf(bot) }), lang, bot)
        },
        refused: ({ aim, text, bot }) => {
          this.box.place({ text, aim }, true)
          this.showNotice(t(this.ui, 'notice.behind', { bot: this.nameOf(bot), words: excerpt(text) }))
          void this.saveDraft()
          this.nextDraft()
        },
        lost: (bot) => this.showNotice(t(this.ui, 'notice.turnLost', { bot: this.nameOf(bot) })),
        changed: () => void this.changed()
      }
    })
    this.mailbox = new Mailbox({
      cli: deps.cli,
      store: deps.store,
      log: this.log,
      now: this.now,
      lang: () => this.ui,
      setTimer: deps.setTimer,
      sleep: deps.sleep,
      events: {
        answer: (bot, { text, asked = null, chatId, messageId }) => {
          const chat = this.chatOf(bot, chatId ?? null)
          this.keepText(slot(bot, chat), { text, asked }, this.turns.order(), true)
          this.onAnswer({ bot, chat, title: '', text, asked }, messageId)
        },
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
    this.lookAgain()
    const state = this.state()
    if (!this.disposed) for (const listener of this.changeListeners) listener(state)
    return state
  }

  /** The bot, chat or question on screen changed: what a press was allowed to do, it no longer is. */
  private lookAgain(): void {
    const bot = this.selected
    const view = JSON.stringify([bot, bot && this.chatPick[bot]?.id, bot && this.askOf(bot)?.eventId])
    if (view !== this.view) {
      this.view = view
      this.told = null
      // What it said a press would do was about the screen before.
      if (this.noticeAbout?.aim?.lost) this.setNotice(null)
    }
    if (this.noticeAbout && this.noticeAbout !== this.box.words) this.setNotice(null)
    const now = this.viewSlot
    if (!this.loaded || now === this.shownSlot) return
    this.shownSlot = now
    if (bot) void this.readText(bot, this.chatPick[bot]?.id ?? null)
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
    this.selected = this.wanted = await get<string | null>('selected', null)
    const draft = await get('draft', '')
    const kept = await get<{ box?: Words; waiting?: Words[]; out?: Words | null }>('draftFor', {})
    const words = (w: unknown): w is Words => !!w && typeof (w as Words).text === 'string'
    // A draft an older version left (or changed) has no destination of its own: the bot that was picked.
    if (draft.trim()) this.box.words = words(kept.box) && kept.box.text === draft ? kept.box : { text: draft, aim: this.selected ? { bot: this.selected, chat: null, ask: null } : null }
    this.box.waiting = (Array.isArray(kept.waiting) ? kept.waiting : []).filter(words)
    // One that was going out when it stopped may have left: the person decides, and is told.
    if (words(kept.out)) this.box.place(kept.out, !this.box.empty)
    this.box.next()
    const nav = await get<Record<string, AskNav>>('asksNav', {})
    for (const [id, n] of Object.entries(nav ?? {})) if (n && typeof n.bot === 'string' && n.eventId === id && Array.isArray(n.picks) && Array.isArray(n.cursor) && Array.isArray(n.ticked)) this.nav[id] = { ...n, spoken: n.spoken ?? {} }
    if (words(kept.out) && kept.out.aim?.ask) {
      // It was being sent as a part of an answer: it is in the box again, not taken.
      const { eventId, decision } = kept.out.aim.ask
      if (this.nav[eventId] && !this.nav[eventId].spoken[decision]) this.nav[eventId].picks[decision] = null
    }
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
    this.sortBox()
    // Told at once: a panel that opened while the worker was starting shows what is known, not "No bots".
    if (this.bots.length) this.changed()
    if (this.box.words.retry) this.tellBox()
    else {
      const out = this.box.waiting.find((w) => w.retry)
      if (out) this.showNotice(t(this.ui, 'notice.outBehind', { bot: this.nameOf(out.aim?.bot ?? ''), words: excerpt(out.text) }))
    }
    await this.mailbox.load()
    await this.turns.load()
    this.loaded = true
    if (this.bots.length) this.changed()
    const bots = this.refreshBots().catch((error) => {
      this.log(`bot list failed: ${(error as Error).message}`)
      if (options.background) this.retryBots()
    })
    // The selected bot's question is read once the list is known (it may name the selected bot).
    if (options.background) void bots.then(() => (void this.checkDoubts(), this.pollAsks()))
    else {
      await bots
      await this.checkDoubts()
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
      if (this.selected) void this.readText(this.selected, this.chatPick[this.selected]?.id ?? null, true)
      this.pollCursor = others.length ? (this.pollCursor + OTHER_ASKS_PER_POLL) % others.length : 0
      await this.lookAtAgent()
      // Not waited for: a chat whose server does not answer holds back nobody's questions.
      void this.checkDoubts()
      void this.turns.look()
      if (++this.polls % BOTS_EVERY_POLLS === 0 && !this.disposed) await this.refreshBots().catch(() => {})
    } finally {
      if (!this.disposed) this.pollTimer = this.setTimer(() => void this.pollAsks(), ASK_POLL_MS)
    }
  }

  /** A slow answer: whether the bot is still at it, as Orca tells. */
  private async lookAtAgent(): Promise<void> {
    const bot = this.selected
    const chat = bot ? (this.turns.pending.filter((p) => p.bot === bot).at(-1)?.chat.id ?? this.mailbox.waitingChat(bot)) : undefined
    if (!bot || chat === undefined || !this.deps.cli.agentPlace || this.disposed) return
    const [, ...server] = this.where(bot)
    try {
      const chatId = chat ?? (await this.chatsOf(bot)).find((c) => c.home && !c.closed)?.id
      const state = chatId ? (await this.deps.cli.agentPlace(chatId, ...server)).state : null
      if (this.waitingSince(bot) === null) return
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
    this.turns.dispose()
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
      void this.save('locale', this.locale)
    }
    return this.changed()
  }

  async reloadSettings(): Promise<WalkieState> {
    const { chat } = this.settings
    try {
      this.settings = readSettings(await this.deps.settings.get())
    } catch (error) {
      this.log(`settings unavailable: ${(error as Error).message}`)
    }
    if (this.loaded && chat !== this.settings.chat) {
      // Another chat is the main one now.
      for (const key of Object.keys(this.texts)) if (key.endsWith('\n')) delete this.texts[key]
      this.shownSlot = null
    }
    return this.changed()
  }

  private save(key: string, value: unknown): Promise<void> {
    return this.deps.store.set(key, value).catch((error) => this.log(`storage ${key}: ${(error as Error).message}`))
  }

  /** The bots and open questions known now, kept for the next start. */
  private saveLastKnown(): void {
    const asks = Object.fromEntries(Object.entries(this.asks).filter(([, a]) => a.length).map(([bot, a]) => [bot, a[0]]))
    void this.save('lastKnown', { bots: this.bots, asks })
  }

  /** A message is going out right now (to any bot, not only the selected one). */
  get isSending(): boolean {
    return this.sendingBot !== null
  }

  private get waitingBots(): string[] {
    return [...new Set([...this.turns.pending.map((p) => p.bot), ...this.mailbox.pendingBots()])]
  }

  private waitingSince(bot: string): number | null {
    const all = [this.turns.pending.find((p) => p.bot === bot)?.at, this.mailbox.waitingSince(bot)].filter((at): at is number => typeof at === 'number')
    return all.length ? Math.min(...all) : null
  }

  // ---------------------------------------------------------------- state

  state(): WalkieState {
    const bot = this.selected
    let status: Status = 'idle'
    const ui = this.ui
    let detail = t(ui, 'detail.ready')
    const at = this.viewSlot
    const reading = !!at && this.loading.has(at)
    const unread = !!at && this.unread.has(at)
    const stored = this.shown
    const answer = stored ? { text: stored.text, at: stored.at, arrived: stored.arrived } : null
    if (!bot) {
      detail = t(ui, this.bots.length ? 'detail.pick' : 'detail.noBots')
    } else if (this.speakingBot === bot) {
      status = 'speaking'
      detail = t(ui, 'detail.reading', { bot: this.nameOf(bot) })
    } else if (this.sendingBot === bot) {
      status = 'sending'
      detail = t(ui, 'detail.sending', { bot: this.nameOf(bot) })
    } else if (this.waitingBots.includes(bot)) {
      status = 'waiting'
      detail = t(ui, 'detail.waiting', { bot: this.nameOf(bot) })
    } else if (this.errors[bot]) {
      status = 'error'
      detail = this.errors[bot]
    } else if (reading || unread) {
      detail = t(ui, reading ? 'detail.readingChat' : 'detail.chatUnread', { bot: this.nameOf(bot) })
    } else if (answer) {
      detail = t(ui, 'detail.done')
    }
    const focus = this.focus && this.now() - this.focus.at < FOCUS_TTL_MS ? this.focus : null
    return {
      bots: this.bots.map((b): BotView => ({
        key: botKey(b),
        name: b.name,
        server: b.server?.name ?? null,
        away: b.away === true,
        specialty: b.specialty,
        paused: b.paused,
        voice: voiceFor(botKey(b), this.voices, b.name),
        asking: !!this.asks[botKey(b)]?.length
      })),
      selected: bot,
      chat: bot ? this.chatView(bot) : null,
      draft: this.box.text,
      draftFor: this.draftView(),
      draftsWaiting: this.box.waiting.length,
      draftsWaitingFor: [...new Set(this.box.waiting.map((w) => this.nameOf(w.aim?.bot ?? '')))],
      revision: this.draftRev,
      lang: ui,
      status,
      detail,
      answer,
      reading,
      unread,
      ask: bot ? this.askView(bot) : null,
      voiceOptions: VOICES,
      waitingFor: this.waitingBots,
      waitingSince: bot ? this.waitingSince(bot) : null,
      agent: (bot && this.agents[bot]) ?? null,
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
    // The bots of a server that does not answer now are left out of the list: they are still there.
    const away = this.bots.filter((b) => b.server && [b.server.name, b.server.on].some((n) => listed.unreachable?.includes(n)) && !listed.some((l) => botKey(l) === botKey(b)))
    // An empty answer never wipes a list that is known.
    if (listed.length || !this.bots.length) this.bots = [...listed, ...away.map((b) => ({ ...b, away: true }))]
    this.saveLastKnown()
    this.pickDefault()
    this.sortBox()
    for (const bot of new Set(Object.values(this.nav).map((n) => n.bot))) if (this.bots.length && !this.find(bot)) this.dropClosed(bot, [])
    return this.changed()
  }

  /** The selected bot is one of the known ones; else the first active one. */
  private pickDefault(): void {
    if (!this.bots.length) return // nothing known: what was selected stays until the bots are known
    if (this.wanted && this.find(this.wanted)) this.selected = this.wanted
    else if (!this.selected || !this.find(this.selected)) {
      // One saved by its name alone is the bot with that name, if it moved to a server. Another one is
      // only shown: the pick stays for when that bot is listed again.
      const bot = this.bots.find((b) => b.name === this.wanted) ?? this.bots.find((b) => !b.paused) ?? this.bots[0]
      this.selected = botKey(bot)
    }
  }

  /**
   * The UI's message box, synced on every edit. `revision` is the UI's edit counter; without one
   * each call is a new revision. The first words fix who the message is for: the bot and chat on
   * screen, and `answerTo` (the question it may answer; null: none; absent: whichever is open).
   */
  setDraft(text: string, revision?: number, answerTo?: string | null, unseen = false): WalkieState {
    // An edit that arrives after its own send: those words already left.
    if (typeof revision === 'number' && revision <= this.sentRev) return this.state()
    const rev = typeof revision === 'number' ? revision : this.draftRev + 1
    if (this.boxByCore && text !== this.box.text && (unseen || rev <= this.draftRev)) {
      // Typed over a message that had just come to the box, without having seen it: it is not an edit of that one.
      if (!text.trim()) return this.changed()
      this.box.setAside()
    }
    const before = this.box.words
    this.box.write(text.slice(0, 20_000), this.saying ?? this.aimNow(answerTo))
    this.draftRev = Math.max(rev, this.sentRev + 1)
    this.boxByCore = false
    this.returnedAt = -Infinity
    void this.saveDraft()
    if (this.box.empty && this.box.words !== before) this.nextDraft()
    return this.state()
  }

  private async saveDraft(): Promise<void> {
    await Promise.all([
      this.save('draft', this.box.text),
      this.save('draftFor', { box: this.box.words, waiting: this.box.waiting, out: this.out }),
      this.save('asksNav', Object.fromEntries(Object.entries(this.nav).filter(([, n]) => n.retry || Object.keys(n.spoken).length || n.picks.some((p) => p !== null))))
    ])
  }

  /** Adds dictated words to the message they belong to; false when that one is not in the box (they wait behind it). */
  appendDraft(text: string): boolean {
    if (!text.trim()) return true
    const there = this.box.place({ text: text.trim(), aim: this.saying ?? this.box.aim ?? this.aimNow() })
    this.draftRev++
    this.boxByCore = true
    void this.saveDraft()
    this.changed()
    return there
  }

  /** Deletes the unsent draft; false when there was none. One that waited behind it comes to the box. */
  clearDraft(): boolean {
    const had = !this.box.empty
    this.box.take()
    this.draftRev++
    void this.saveDraft()
    this.nextDraft()
    if (had) this.changed()
    return had
  }

  /** The box is free: a message that could not be sent before comes back to it, and is told. */
  private nextDraft(): void {
    if (this.saying || this.out || !this.box.next((w) => !this.strayed(w))) return
    this.returned()
    this.tellBox()
  }

  /** Its bot does not answer (away, or a send nobody confirmed) and another one is on screen: it must not take the buttons from that one. */
  private strayed({ aim, retry, stuck }: Words): boolean {
    const bot = aim && aim.bot !== this.selected ? this.find(aim.bot) : undefined
    return !!bot && (!!retry || !!stuck || bot.away === true)
  }

  /** A message that cannot reach its bot leaves the box to the one on screen, and comes back with its own. */
  private sortBox(): void {
    if (this.saying || this.out) return
    if (!this.box.empty && this.strayed(this.box.words)) {
      this.box.setAside()
      this.draftRev++
      void this.saveDraft()
    }
    if (this.box.empty) this.nextDraft()
  }

  /** The message in the box may have arrived: what is said now is another one. */
  get doubtful(): boolean {
    return !this.box.empty && !!this.box.words.retry
  }

  /** The box got a message the person did not just put there: a press meant for what was there before must not act on it. */
  private returned(other = true): void {
    // The UI may still show the one that was going out: the same words keep their revision.
    if (other) this.draftRev = Math.max(this.draftRev, this.sentRev) + 1
    this.boxByCore = true
    this.returnedAt = this.now()
    void this.saveDraft()
  }

  /** The message in the box came back less than BOX_SETTLE_MS ago: no press sends it or deletes it yet. */
  get justReturned(): boolean {
    return !this.box.empty && this.now() - this.returnedAt < BOX_SETTLE_MS
  }

  /** The words in the box lost their destination and a question is on screen: a press acts on the question, never on them. */
  get aside(): boolean {
    return !this.box.empty && !!this.box.aim?.lost && !!this.selected && !!this.askOf(this.selected)
  }

  /** The person says something else: what is in the box waits behind it, whole. */
  setAside(): void {
    this.box.setAside()
    this.draftRev++
    void this.saveDraft()
    this.changed()
  }

  /** Says what the message in the box is and what can be done with it. */
  tellBox(): void {
    const { aim, retry } = this.box.words
    if (aim?.lost) return this.tellLost(this.box.words)
    this.showBoxNotice(t(this.ui, retry ? 'notice.mayHaveLeft' : 'notice.draftBack', { bot: this.nameOf(aim?.bot ?? '') }))
  }

  /** The destination of `words` is gone: it is said, with where they are. Only a press after this one sends them elsewhere. */
  private tellLost(words: Words): void {
    const { aim, retry } = words
    if (!aim?.lost) return
    const bot = this.nameOf(aim.bot)
    const what = t(this.ui, retry ? 'lost.maybe' : aim.lost === 'question' ? 'lost.question' : 'lost.chat', { bot })
    if (words !== this.box.words) return this.showNotice(`${what} ${t(this.ui, 'lost.behind', { words: excerpt(words.text) })}`)
    this.showBoxNotice(`${what} ${t(this.ui, this.aside ? 'lost.aside' : aim.lost === 'question' ? 'lost.sendBot' : 'lost.sendMain', { bot })}`)
    if (!this.aside) this.told = { words, at: this.now() }
  }

  /** The bot, the chat and the question the person has in front of them now. */
  private aimNow(answerTo?: string | null): Aim | null {
    const bot = this.selected
    if (!bot) return null
    const pick = this.chatPick[bot]
    const open = this.askOf(bot)
    const eventId = answerTo === undefined ? open?.eventId : answerTo
    // A question whose chat is unknown, or with nothing to decide, cannot be answered from here.
    const none = !eventId || (open?.eventId === eventId && (!open.chatId || !open.decisions.length))
    return { bot, chat: pick ? { ...pick } : null, ask: none ? null : { eventId, decision: open?.eventId === eventId ? this.navFor(bot, open).current : 0 } }
  }

  private draftView(): DraftFor | null {
    const aim = this.saying ?? this.box.aim
    if (!aim) return null
    const seen = this.aimNow()
    return {
      bot: this.nameOf(aim.bot),
      server: this.find(aim.bot)?.server?.name ?? null,
      // The main one is named when another chat of that bot is on screen.
      chat: aim.chat ? aim.chat.title || t(this.ui, 'chat.untitled') : seen?.bot === aim.bot && seen.chat ? this.mainChat : null,
      answers: !!aim.ask,
      elsewhere: !!aim.lost || !sameAim(aim, seen),
      lost: aim.lost ?? null,
      aside: this.aside
    }
  }

  /** The box holds a message for someone or something other than what the person is about to talk to. */
  draftIsForAnother(answerTo: string | null): boolean {
    const aim = this.box.aim
    if (this.box.empty || !aim) return false
    if (aim.lost || this.chatStep) return true
    const now = this.aimNow(answerTo)
    // With no question in view the message goes on as what it was.
    return !sameAim(now && !now.ask ? { ...now, ask: aim.ask } : now, aim)
  }

  /** The person says it: the draft is for what is on screen, with what is being added to it now. */
  aimDraftHere(answerTo: string | null): WalkieState {
    if (!this.box.empty || this.saying) {
      const aim = this.aimNow(answerTo)
      if (!this.box.empty) this.box.aimAt(aim)
      if (this.saying) this.saying = aim
      this.setNotice(null)
      void this.saveDraft()
    }
    return this.changed()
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
    this.selected = this.wanted = key
    void this.save('selected', key)
    this.sortBox()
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

  private get mainChat(): string {
    return this.settings.chat === 'dedicated' ? 'Walkie' : t(this.ui, 'chat.main')
  }

  private chatView(bot: string): ChatView {
    const list = this.chatLists[bot]?.list
    const pick = this.chatPick[bot]
    return { id: pick?.id ?? null, title: pick ? pick.title || t(this.ui, 'chat.untitled') : this.mainChat, home: !pick, index: pick ? (list ?? []).findIndex((c) => c.id === pick.id) + 1 : 0, total: list ? list.length + 1 : 0 }
  }

  /** L2 / R2: the previous or next open chat of the bot; the main one first, then the newest. Says its title. */
  async stepChat(delta: number): Promise<{ moved: boolean; state: WalkieState }> {
    const bot = this.selected
    if (!bot || this.chatStep || this.answering || this.saying) return { moved: false, state: this.changed() }
    let done!: () => void
    const step: { bot: string; done: Promise<void>; aim?: Aim } = { bot, done: new Promise<void>((r) => (done = r)) }
    this.chatStep = step
    try {
      const { list, unseen } = await this.openChats(bot)
      const failed = unseen && t(this.ui, 'notice.chatsFailed', { bot: this.nameOf(bot), error: unseen.message })
      // With another chat on screen and nothing else to show, the press still goes back to the main one.
      if (!list.length && !this.chatPick[bot]) {
        this.showNotice(failed ?? t(this.ui, 'notice.oneChat', { bot: this.nameOf(bot) }))
        return { moved: false, state: this.state() }
      }
      if (failed) this.showNotice(failed)
      const n = list.length + 1
      const at = list.findIndex((c) => c.id === this.chatPick[bot]?.id) + 1
      const next = (((at + delta) % n) + n) % n
      if (next === 0) delete this.chatPick[bot]
      else this.chatPick[bot] = { id: list[next - 1].id, title: list[next - 1].title }
      const pick = this.chatPick[bot]
      if (step.aim) {
        // Words started while the chats were being read are for the chat this press was going to.
        const { ask } = step.aim
        step.aim.chat = pick ? { ...pick } : null
        if (pick && ask && this.asks[bot]?.find((a) => a.eventId === ask.eventId)?.chatId !== pick.id) step.aim.ask = null
        void this.saveDraft()
      }
      if (this.selected !== bot) return { moved: false, state: this.changed() }
      const { title } = this.chatView(bot)
      this.stop()
      void this.say(title, detectLang(title, this.ui), null, bot)
      this.announce(bot)
      return { moved: true, state: this.changed() }
    } catch (error) {
      // That chat was never reached: the words wait for the person to say where they go.
      if (step.aim) step.aim.lost = 'chat'
      this.showNotice(t(this.ui, 'notice.chatsFailed', { bot: this.nameOf(bot), error: (error as Error).message }))
      return { moved: false, state: this.state() }
    } finally {
      this.chatStep = null
      done()
    }
  }

  /**
   * The chats after the main one: the Home Chat (when it is not the main one), then the ones with a
   * tab, newest first. Orca tells no plugin which chats have a tab, so it is the ones `agent list`
   * names. `unseen`: it did not answer, so only Home is here and the next press asks again.
   */
  private async openChats(bot: string): Promise<{ list: Chat[]; unseen?: Error }> {
    const known = this.chatLists[bot]
    if (known && this.now() - known.at < CHATS_FRESH_MS) return { list: known.list }
    const dedicated = this.settings.chat === 'dedicated'
    const main = dedicated ? this.mailbox.chats[bot] : undefined
    let unseen: Error | undefined
    const [chats, ids] = await Promise.all([
      this.chatsOf(bot),
      this.deps.cli.listAgentIds(this.where(bot)[1]).catch((error: Error) => ((unseen = error), [] as string[]))
    ])
    const tabs = new Set(ids)
    const list = chats
      .filter((c) => !c.closed && (dedicated ? c.id !== main : !c.home) && (c.home || tabs.has(c.id)))
      .sort((a, b) => Number(b.home) - Number(a.home) || b.lastActivityAt - a.lastActivityAt)
    this.chatLists[bot] = { at: unseen ? -Infinity : this.now(), list }
    return { list, unseen }
  }

  /** The panel opens: every bot is on its main chat again. */
  mainChats(): WalkieState {
    this.chatPick = {}
    this.shownSlot = null // it may have said something while nobody looked
    return this.changed()
  }

  /** The chat on screen is read again (it is being shown somewhere else). */
  lookAtChat(): WalkieState {
    this.shownSlot = null
    return this.changed()
  }

  /** The chats of `bot` as Orca lists them now. */
  private async chatsOf(bot: string): Promise<Chat[]> {
    const list = await this.deps.cli.listChats(...this.where(bot))
    this.mains[bot] = { id: list.find((c) => c.home && !c.closed)?.id ?? null, at: this.now() }
    return list
  }

  /** The id of the main chat of `bot`; null: it has none yet. */
  private async mainId(bot: string): Promise<string | null> {
    if (this.settings.chat === 'dedicated') return this.mailbox.chats[bot] ?? null
    const known = this.mains[bot]
    if (known?.id && this.now() - known.at < CHATS_FRESH_MS) return known.id
    return (await this.chatsOf(bot)).find((c) => c.home && !c.closed)?.id ?? null
  }

  /** A chat of `bot` as the screen names it: null for its main one. */
  private chatOf(bot: string, id: string | null): string | null {
    return id === (this.settings.chat === 'dedicated' ? this.mailbox.chats[bot] : this.mains[bot]?.id) ? null : id
  }

  // ---------------------------------------------------------------- what a chat says

  private get viewSlot(): string | null {
    const bot = this.selected
    return bot && slot(bot, this.chatPick[bot]?.id ?? null)
  }

  /** The last text of the chat on screen, if it is known. */
  private get shown(): ChatText | null {
    const bot = this.selected
    const at = this.viewSlot
    if (!bot || !at) return null
    if (this.texts[at] || this.chatPick[bot] || !(at in this.texts)) return this.texts[at] ?? null
    // A chat that says nothing: the bot may have answered by mail before the last start.
    const mail = this.mailbox.answers[bot]
    return mail ? { text: mail.text, asked: mail.asked ?? null, at: mail.at, arrived: false } : null
  }

  /** Reads the last text of a chat of `bot` (null: its main one). A read that ends after a newer one, or after a newer answer, is dropped. `quiet`: the screen does not wait for it. */
  private readText(bot: string, chat: string | null, quiet = false): Promise<void> {
    const at = slot(bot, chat)
    if (this.disposed || (quiet && (this.loading.has(at) || this.glancing.has(at)))) return Promise.resolve()
    const seq = this.turns.order()
    const late = () => seq < (this.textApplied[at] ?? 0)
    const read = async () => {
      try {
        const id = chat ?? (await this.mainId(bot))
        const last = id ? await this.turns.last(id, this.where(bot)[1]) : { text: null, asked: null }
        if (late()) return
        // A long turn left no text in what Orca gives: what was read before still holds.
        if (last.beyond) {
          if (!this.texts[at]) throw new Error('its last text is too far back')
          return
        }
        this.textApplied[at] = seq
        this.unread.delete(at)
        this.keepText(at, last)
      } catch (error) {
        this.log(`chat of ${bot} unreadable: ${(error as Error).message}`)
        if (!late() && !quiet) this.unread.add(at)
      }
    }
    if (quiet) this.glancing.add(at)
    const done: Promise<void> = read().finally(() => {
      if (quiet) this.glancing.delete(at)
      if (this.loading.get(at) === done) this.loading.delete(at)
      if (!this.disposed) this.changed()
    })
    if (!quiet) this.loading.set(at, done)
    return done
  }

  /** What a chat says now. `arrived`: the number of the read that brought an answer; `mailed`: it came by mail, so the chat does not have it. */
  private keepText(at: string, { text, asked }: LastText, arrived?: number, mailed = false): void {
    const had = this.texts[at]
    if (arrived !== undefined) {
      this.loading.delete(at)
      this.unread.delete(at)
      // Something newer was read already: it stays.
      if (arrived < (this.textApplied[at] ?? 0) && had && had.text !== text) return
      this.textApplied[at] = Math.max(arrived, this.textApplied[at] ?? 0)
      this.texts[at] = { text: text!, asked, at: this.now(), arrived: true, ...(mailed ? { mailed } : {}) }
    } else if (had?.mailed && (had.over === undefined || had.over === text)) had.over = text
    else if (text === null) this.texts[at] = null
    else if (had?.text !== text) this.texts[at] = { text, asked, at: this.now(), arrived: false }
  }

  /**
   * Sends the draft (or `text` at `revision`) to whom it is for, and starts waiting for the answer.
   * One send at a time: another one meanwhile is refused ("Still sending…"). What is going out
   * leaves the box at once, so the next message never mixes with it; it comes back if it could not
   * be sent. A second press of one Send (panel and shortcut) does nothing.
   * `answerTo`: the question `text` may answer when it is not the draft, as in `setDraft`.
   */
  async send(text?: string, revision?: number, answerTo?: string | null): Promise<{ outcome: SendOutcome; state: WalkieState }> {
    const asked = this.draftRev
    if (this.chatStep) await this.chatStep.done
    // It is being looked for in its chat (the UI's newer text is another message, which does not wait).
    const looked = text === undefined || (revision !== undefined && revision <= this.draftRev) ? this.looking.get(this.box.words) : undefined
    const found = looked && (await looked)
    // Meanwhile it was found there, or the person changed or deleted it: this press was for what is gone.
    if (this.draftRev !== asked) return { outcome: found === 'there' ? 'already' : 'changed', state: this.changed() }
    // The draft at its revision, or the UI's text at its revision. Text without a revision is a
    // message of its own: not tied to the draft, never "already sent".
    const rev = text === undefined ? this.draftRev : revision
    if (this.sendingBot || this.answering) return { outcome: 'busy', state: this.changed() }
    // Each revision is sent once, whichever path (panel or Orca shortcut) asks first.
    if (rev !== undefined && rev <= this.sentRev) return { outcome: 'already', state: this.changed() }
    const message = (text ?? this.box.text).trim()
    if (!this.selected && !this.box.aim) return { outcome: 'no-bot', state: this.fail(null, t(this.ui, 'err.pickFirst')) }
    if (!message) return { outcome: 'empty', state: this.changed() }
    // What the UI sends is its box: the edit may not have arrived on its own yet.
    const boxed = text === undefined || (rev !== undefined && rev >= this.draftRev)
    if (boxed && text !== undefined) this.setDraft(text, rev, answerTo)
    const words: Words = boxed ? this.box.words : { text: message, aim: (rev === undefined ? null : this.box.aim) ?? this.aimNow(answerTo) }
    const from = words.aim
    if (!from) return { outcome: 'no-bot', state: this.fail(null, t(this.ui, 'err.pickFirst')) }
    if (from.lost) {
      // Never with a question on screen, and only after the last notice, about these words, was there to read.
      if (this.aside || this.told?.words !== words || this.now() - this.told.at < LOST_READ_MS) {
        this.tellLost(words)
        return { outcome: 'changed', state: this.changed() }
      }
      this.box.aimAt({ bot: from.bot, chat: from.lost === 'chat' ? null : from.chat, ask: null })
    }
    const { bot } = words.aim!
    const claimed = this.sentRev
    if (rev !== undefined) this.sentRev = rev
    if (boxed) this.box.take()
    // What was being said is this message: what is typed from now on is another one.
    if (this.saying === from) this.saying = null
    this.out = words
    this.sendingBot = bot
    delete this.errors[bot]
    void this.saveDraft()
    this.changed()
    let outcome: SendOutcome = 'failed'
    try {
      outcome = this.bots.length && !this.find(bot) ? this.refuse(bot, t(this.ui, 'err.botGone', { bot })) : words.aim!.ask ? await this.answerWithWords(words, message) : await this.deliver(words, message)
    } finally {
      this.sendingBot = null
      this.out = null
      if (outcome !== 'sent' && outcome !== 'answered' && outcome !== 'picked') {
        // Not sent: the same text can be sent again, from the box or, if it is taken, after what is in it.
        this.sentRev = claimed
        // While the person is saying the next thing, the box is that one's.
        if (boxed) this.back(words, outcome, !this.box.empty || !!this.saying || this.strayed(words))
      }
      void this.saveDraft()
      if (outcome !== 'failed') this.nextDraft()
    }
    return { outcome, state: this.changed() }
  }

  /** `words` did not leave: they are in the box again, or behind what is in it, and the notice says which. */
  private back(words: Words, outcome: SendOutcome, busy: boolean): void {
    const there = this.box.place(words, busy)
    if (there) this.returned(false)
    if (words.aim?.lost) this.tellLost(words)
    else if (!there) this.showNotice(t(this.ui, this.strayed(words) ? 'notice.strayed' : 'notice.behind', { bot: this.nameOf(words.aim?.bot ?? ''), words: excerpt(words.text) }))
    else if (words.retry && outcome === 'failed') this.tellBox()
  }

  /** A failure of `bot`, for the line of that bot. */
  private refuse(bot: string, reason: string): 'failed' {
    this.fail(bot, reason)
    return 'failed'
  }

  /**
   * Mails one message under an id that stays with `holder` while its outcome is not known (saved
   * before it goes, so a restart keeps it): the same words again are the same message for Orca.
   * `parts`: the words that go inside it; they may have left too.
   */
  private async mail(holder: { retry?: Retry }, text: string, request: AskRequest, parts: Words[] = []): Promise<void> {
    const again = holder.retry?.text === text
    const retry = again ? holder.retry! : (holder.retry = { id: randomUUID(), text })
    const had = parts.map((p) => p.retry)
    for (const p of parts) p.retry = retry
    await this.saveDraft()
    try {
      const messageId = await this.mailbox.ask(request, retry.id)
      delete holder.retry
      if (!messageId) this.showNotice(t(this.ui, 'notice.leftBefore', { bot: this.nameOf(request.bot) }))
    } catch (error) {
      const { code } = error as { code?: string }
      // A refusal says nothing of an earlier try that may have left.
      if (!again && code && !UNSURE_CODES.has(code)) {
        delete holder.retry
        parts.forEach((p, i) => (p.retry = had[i]))
      }
      throw error
    }
  }

  /** Mails `message` to the bot and chat of its words. */
  private async deliver(words: Words, message: string): Promise<SendOutcome> {
    const aim = words.aim!
    const { bot } = aim
    delete words.stuck
    try {
      // One that may have left is looked for first: it only goes out again if it is not there.
      if (words.retry?.chat && words.retry.text === message) {
        const found = await this.settle(words, aim)
        if (found === 'there') return 'sent'
        if (found === 'unknown') return this.refuse(bot, t(this.ui, 'err.unsure', { bot: this.nameOf(bot) }))
      }
      // One that may have left by mail goes again the same way, under its id: the chat it opened may be there by now.
      const place = words.retry?.text === message ? null : await this.placeFor(aim)
      if (!place) return await this.openByMail(words, message)
      await this.put(words, aim, place, message)
      delete this.agents[bot]
      this.log(`sent to ${bot}`)
      return 'sent'
    } catch (error) {
      delete this.chatLists[bot]
      words.stuck = UNSURE_CODES.has((error as { code?: string }).code ?? '')
      if (aim.chat && (await this.chatIsGone(bot, aim.chat.id))) {
        aim.lost = 'chat'
        return 'changed'
      }
      return this.refuse(bot, t(this.ui, 'err.sendFailed', { bot: this.nameOf(bot), error: (error as Error).message }))
    }
  }

  /**
   * Puts `message` in a chat, once: while its outcome is not known, `holder` (saved before it goes)
   * keeps what is needed to look for it there. `parts`: the words that go inside it.
   */
  private async put(holder: { retry?: Retry }, aim: Aim, place: Place, message: string, parts: Words[] = []): Promise<void> {
    const chat = this.turns.aimed(place, message)
    const retry: Retry = (holder.retry = { id: '', text: message, chat })
    const had = parts.map((p) => p.retry)
    for (const p of parts) p.retry = retry
    await this.saveDraft()
    try {
      await this.turns.send({ ...aim }, chat, message)
      delete holder.retry
    } catch (error) {
      const { code, requestId } = error as { code?: string; requestId?: string }
      if (code && !UNSURE_CODES.has(code)) {
        delete holder.retry
        parts.forEach((p, i) => (p.retry = had[i]))
        throw error
      }
      retry.id = requestId ?? ''
      if ((await this.settle(holder, aim, parts)) !== 'there') throw error
    }
  }

  /** Orca opens a chat for a bot only for mail: the first message of a bot with no main chat, or no chat of its own for this plugin yet, goes that way. */
  private async openByMail(words: Words, message: string): Promise<SendOutcome> {
    const { bot } = words.aim!
    const own = this.settings.chat === 'dedicated'
    if (own && this.mailbox.awaitingNewChat(bot)) {
      // A second "new chat" before the first is answered would split the conversation.
      this.setNotice(t(this.ui, 'err.waitFirst', { bot: this.nameOf(bot) }))
      return 'wait'
    }
    await this.mail(words, message, { ...this.addressOf(bot), subject: own ? 'Walkie' : subjectOf(message), body: message, chatMode: this.settings.chat, chatId: null })
    delete this.agents[bot]
    this.log(`mailed to ${bot}`)
    return 'sent'
  }

  /** The chat a message goes to, as it is now; null: the bot has none yet. */
  private async findPlace(aim: Aim): Promise<Place | null> {
    const [, on] = this.where(aim.bot)
    let id: string | null
    if (!aim.chat && this.settings.chat === 'dedicated') id = await this.dedicatedChat(aim.bot)
    else {
      const open = (await this.chatsOf(aim.bot)).filter((c) => !c.closed)
      id = (aim.chat ? open.find((c) => c.id === aim.chat!.id) : open.find((c) => c.home))?.id ?? null
      if (aim.chat && !id) throw new CliError('chat_closed', 'that chat is closed')
    }
    return id ? this.turns.place(id, on) : null
  }

  private prepare(aim: Aim): void {
    const place = this.findPlace(aim)
    place.catch(() => {}) // the send looks again, and says what fails
    this.ready = { bot: aim.bot, chat: aim.chat?.id ?? null, at: this.now(), place }
  }

  private async placeFor(aim: Aim): Promise<Place | null> {
    const { ready } = this
    this.ready = null
    if (ready && ready.bot === aim.bot && ready.chat === (aim.chat?.id ?? null) && this.now() - ready.at < READY_MS) {
      const place = await ready.place.catch(() => null)
      if (place) return place
    }
    return this.findPlace(aim)
  }

  /**
   * Whether what `words` sent, which may have left, is in its chat: if it is, its answer is waited
   * for; if it is not, it can go out again. Orca repeats a send it knows without doubling it.
   */
  private async settle(words: { retry?: Retry }, aim: Aim, parts: Words[] = []): Promise<'there' | 'absent' | 'unknown'> {
    const { retry } = words
    const known = () => {
      delete words.retry
      for (const p of parts) if (p.retry === retry) delete p.retry
    }
    const chat = retry!.chat!
    let unsure = false
    if (retry!.id) {
      try {
        await this.turns.send({ ...aim }, chat, retry!.text, retry!.id)
        if (words.retry !== retry) return 'unknown' // what is in the box now is another message
        known()
        return 'there'
      } catch (error) {
        unsure = UNSURE_CODES.has((error as { code?: string }).code ?? '')
      }
    }
    let found = await this.turns.find(chat, retry!.text)
    // Orca has that request and does not know how it ended: not seeing the message proves nothing.
    if (unsure && found === 'absent') found = 'unknown'
    if (words.retry !== retry) return 'unknown' // it was edited or deleted meanwhile
    if (found === 'there') this.turns.begin({ ...aim }, chat, retry!.text, null)
    if (found !== 'unknown') known()
    return found
  }

  /** The messages that may have left are looked for in their chats: the ones that arrived leave the box. */
  private checkDoubts(): Promise<void> {
    if (this.checking || this.sendingBot || this.disposed) return this.checking ?? Promise.resolve()
    const doubts = [this.box.words, ...this.box.waiting].filter((w) => w.retry?.chat && w.aim)
    if (!doubts.length) return Promise.resolve()
    // Each on its own: a server that does not answer holds nobody else's.
    const look = async (words: Words) => {
      const { bot, ask } = words.aim!
      const found = await this.settle(words, ask ? this.answerAim(bot, words.retry!.chat!.id) : words.aim!)
      if (found === 'there') {
        if (words === this.box.words) {
          // A Send of what the panel still shows finds it already sent.
          this.sentRev = this.draftRev++
          this.boxByCore = true
        }
        // They went inside an answer: it is given.
        if (ask) this.closeAsk(bot, ask.eventId)
        this.box.drop(words)
        this.showNotice(t(this.ui, 'notice.leftBefore', { bot: this.nameOf(words.aim!.bot) }))
      } else if (found === 'absent' && words === this.box.words) this.tellBox()
      if (found !== 'unknown') void this.saveDraft()
      return found
    }
    const run = async () => {
      for (const words of doubts) this.looking.set(words, look(words).finally(() => this.looking.delete(words)))
      await Promise.all(this.looking.values())
    }
    this.checking = run().finally(() => {
      this.checking = null
      this.nextDraft()
      this.changed()
    })
    return this.checking
  }

  private async chatIsGone(bot: string, id: string): Promise<boolean> {
    try {
      const chat = (await this.chatsOf(bot)).find((c) => c.id === id)
      if (chat && !chat.closed) return false
      if (this.chatPick[bot]?.id === id) delete this.chatPick[bot]
      return true
    } catch {
      return false
    }
  }

  /** The bot's dedicated chat if the CLI still lists it open; else null (a new one is made). */
  private async dedicatedChat(bot: string): Promise<string | null> {
    const known = this.mailbox.chats[bot]
    if (!known) return null
    try {
      const chat = (await this.chatsOf(bot)).find((c) => c.id === known)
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
    // The line of a bot that is not on screen would not be seen.
    if (bot !== this.selected || !bot) this.setNotice(reason)
    this.log(reason)
    return this.changed()
  }

  // ---------------------------------------------------------------- answers

  private onAnswer(answer: Reading, id: string): void {
    const { bot, text } = answer
    delete this.errors[bot]
    delete this.agents[bot]
    this.log(`answer from ${bot} (${id}, ${text.length} chars)`)
    this.changed()
    for (const listener of [...this.arrivals]) listener(bot)
    if (this.settings.autoRead) this.readAnswer(answer)
    // The answer may carry a new question for the owner.
    void this.refreshAsk(bot)
  }

  // ---------------------------------------------------------------- voice

  /** Reads an answer that arrived, whole. One from another bot or chat than the one on screen says whose it is. */
  private readAnswer(answer: Reading): void {
    if (this.dictating) {
      this.deferredAnswers.push(answer)
      if (this.deferredAnswers.length > DEFERRED_MAX) this.deferredAnswers.shift()
      return
    }
    const { bot, chat, text, asked } = answer
    const here = slot(bot, chat) === this.viewSlot
    const title = chat ? answer.title || this.chatLists[bot]?.list.find((c) => c.id === chat)?.title || t(this.ui, 'chat.untitled') : bot === this.selected ? this.mainChat : ''
    void this.readWhole(bot, text, asked, here ? '' : `${[this.nameOf(bot), title].filter(Boolean).join(', ')}: `)
  }

  /** The whole text aloud: in its language or, if it does not tell, in the one the person spoke, else the interface's. */
  private readWhole(bot: string, text: string, asked: Lang | null, whose = ''): Promise<unknown> {
    const lang = detectLang(text, asked ?? this.ui)
    return this.say(`${whose}${speakable(text, lang)}`, lang, bot)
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

  /** Listen / Stop: stops speech, or reads the last text of the chat on screen from its start; one still being looked up is read as soon as it is known. */
  async listen(): Promise<WalkieState> {
    if (this.deps.voice.speaking || this.speakingAny || this.wantsReading) return this.stop()
    const bot = this.selected
    const at = this.viewSlot
    if (!bot || !at) return this.changed()
    const coming = this.loading.get(at) ?? (this.unread.has(at) ? this.readText(bot, this.chatPick[bot]?.id ?? null) : null)
    if (coming) {
      const gen = this.speechGen
      this.wantsReading = true
      this.changed()
      await coming
      // Pressed again, or the person went on to something else.
      if (gen !== this.speechGen) return this.changed()
      this.wantsReading = false
      if (this.viewSlot !== at || this.dictating) return this.changed()
    }
    const { shown } = this
    if (shown) void this.readWhole(bot, shown.text, shown.asked)
    else {
      // In the language of the bot (a Spanish bot is not answered in English).
      const lang = detectLang(this.find(bot)?.specialty ?? '', this.ui)
      void this.say(t(lang, this.unread.has(at) ? 'say.chatUnread' : 'say.noAnswer', { bot: this.nameOf(bot) }), lang, null)
    }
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
    void this.save('voices', this.voices)
    this.stop()
    void this.say(sampleFor(this.nameOf(bot), this.ui), this.ui, null, bot)
    return this.changed()
  }

  // ---------------------------------------------------------------- dictation

  /**
   * The owner starts talking: what is being read is cut at once and nothing is read until
   * `endDictation` (answers that arrive meanwhile wait and are read then). `answerTo`: as in `setDraft`.
   */
  beginDictation(answerTo?: string | null): void {
    this.dictating = true
    if (!this.saying && this.doubtful) this.setAside()
    const free = this.box.empty
    // A message already in the box goes on, unless it may have arrived; else this is who it is for, whatever the person looks at next.
    if (!this.saying) this.saying = free || !this.box.aim ? this.aimNow(answerTo) : this.box.aim
    if (free && this.saying && this.chatStep?.bot === this.saying.bot) this.chatStep.aim = this.saying
    // The chat a message goes to is looked up meanwhile.
    if (this.saying && !this.saying.ask && !this.chatStep) this.prepare(this.saying)
    this.deferred = []
    this.deferredAnswers = []
    this.stop()
  }

  /** The owner finished (sent, cancelled or kept the text): reads what arrived meanwhile. */
  endDictation(): void {
    if (!this.dictating) return
    this.dictating = false
    this.saying = null
    this.nextDraft()
    const waiting = this.deferred
    const answers = this.deferredAnswers
    this.deferred = []
    this.deferredAnswers = []
    for (const item of waiting) void this.say(item.text, item.lang, item.bot, item.voiceBot, item.valid)
    for (const item of answers) this.readAnswer(item)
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
    this.wantsReading = false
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

  /** Every notice goes through here: a new one takes back what the last one allowed. */
  private setNotice(message: string | null, about: Words | null = null): void {
    this.notice = message
    this.noticeAbout = about
    this.told = null
  }

  /** A notice about the message in the box: it goes when that message does. */
  showBoxNotice(message: string): void {
    this.lookAgain()
    this.setNotice(message, this.box.empty ? null : this.box.words)
    this.log(message)
    this.changed()
  }

  showNotice(message: string): void {
    this.setNotice(message)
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
    return ask ? this.navFor(bot, ask) : null
  }

  private navFor(bot: string, ask: Ask): AskNav {
    let nav = this.nav[ask.eventId]
    if (nav && nav.picks.length !== ask.decisions.length) {
      // The question was rewritten: what was picked for its parts no longer fits.
      delete this.nav[ask.eventId]
      this.release(nav)
      nav = undefined as unknown as AskNav
    }
    if (!nav) {
      nav = this.nav[ask.eventId] = {
        eventId: ask.eventId,
        bot,
        current: 0,
        cursor: ask.decisions.map((d) => d.options.findIndex((o) => o.recommended)),
        picks: ask.decisions.map(() => null),
        ticked: ask.decisions.map(() => []),
        spoken: {}
      }
    }
    return nav
  }

  private markAnswered(eventId: string): void {
    this.answered.add(eventId)
    // Remembered across restarts: Orca keeps listing the card until the bot moves the item.
    const list = [...this.answered].slice(-ANSWERED_MAX)
    this.answered = new Set(list)
    void this.save('answeredAsks', list)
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
      this.dropClosed(bot, open)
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

  /** The questions of `bot` that closed: the words for them lost their destination, and the ones already taken as a part of the answer come back. */
  private dropClosed(bot: string, open: Ask[]): void {
    const closed = (eventId: string) => !open.some((a) => a.eventId === eventId)
    const lost: Words[] = []
    for (const words of [this.box.words, ...this.box.waiting]) {
      const { aim } = words
      if (!aim?.ask || aim.lost || aim.bot !== bot || !closed(aim.ask.eventId)) continue
      aim.lost = 'question'
      lost.push(words)
    }
    for (const nav of Object.values(this.nav)) {
      if (nav.bot !== bot || !closed(nav.eventId) || nav.eventId === this.sendingAnswer) continue
      delete this.nav[nav.eventId]
      lost.push(...this.release(nav))
    }
    if (!lost.length) return
    void this.saveDraft()
    // Words still being added to are told about when the person ends.
    if (!this.saying) this.tellLost(lost.includes(this.box.words) ? this.box.words : lost[0])
  }

  /** The words said to the parts of a question that cannot be answered any more. */
  private release(nav: AskNav): Words[] {
    const words = Object.values(nav.spoken)
    for (const w of words) {
      if (w.aim) w.aim.lost = 'question'
      if (this.box.place(w, !!this.saying)) this.returned()
    }
    return words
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
    if (bot !== this.selected || this.askOf(bot)?.eventId !== ask.eventId) return // not the one on screen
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
    const from = nav.cursor[nav.current] ?? -1
    if (d.options.length < (from < 0 ? 1 : 2)) return { moved: false, state: this.changed() }
    const at = from < 0 ? (direction === 'down' ? 0 : d.options.length - 1) : (from + (direction === 'down' ? 1 : -1) + d.options.length) % d.options.length
    nav.cursor[nav.current] = at
    // The person thinks again: what was picked for this part is not what goes out, the next Cross is.
    nav.picks[nav.current] = null
    void this.saveDraft()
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
    if (step.kind !== 'option' && step.kind !== 'no' && !this.box.empty && !this.aside) return { outcome: 'changed', state: this.changed() }
    if (!ask.chatId) {
      this.showNotice(t(this.ui, 'notice.unknownChat'))
      return { outcome: 'failed', state: this.changed() }
    }
    this.answering = true
    try {
      // The words said for this part give way to what is picked now.
      if (step.kind === 'no') {
        delete nav.spoken[nav.current]
        // No option is marked any more: a Cross after a failure says the same no again.
        nav.cursor[nav.current] = -1
        nav.picks[nav.current] = [t(detectLang(ask.decisions[nav.current]?.question ?? ask.context, this.ui), 'say.no')]
        return await this.advanceAsk(bot, ask, nav, nav)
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
        delete nav.spoken[index]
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
        delete nav.spoken[index]
        nav.picks[index] = [...ticked].sort((x, y) => x - y).map((i) => d.options[i].label)
        return await this.advanceAsk(bot, ask, nav)
      }
      const at = nav.cursor[index] ?? -1
      if (at < 0) {
        // Nothing is marked and nothing was moved to: never pick blind.
        this.showNotice(t(this.ui, 'notice.noMarked'))
        return { outcome: 'no-recommended', state: this.changed() }
      }
      delete nav.spoken[index]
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
  private async advanceAsk(bot: string, ask: Ask, nav: AskNav, holder?: { retry?: Retry }): Promise<{ outcome: AnswerOutcome; state: WalkieState }> {
    const n = ask.decisions.length
    for (let k = 1; k <= n; k++) {
      const next = (nav.current + k) % n
      if (nav.picks[next] === null) {
        nav.current = next
        void this.saveDraft()
        this.sayDecision(bot, ask, nav, true)
        return { outcome: 'picked', state: this.changed() }
      }
    }
    return this.finishAsk(bot, ask, nav, holder)
  }

  /** Sends what every decision picked to the chat the question was asked in. `holder`: the words that complete it, or the question for a press that words in the box do not stop. */
  private async finishAsk(bot: string, ask: Ask, nav: AskNav, holder?: { retry?: Retry }): Promise<{ outcome: AnswerOutcome; state: WalkieState }> {
    // The card may have changed meanwhile: look again before answering it, and at its chat.
    const chat = ask.chatId ? this.askPlace(bot, ask.chatId) : Promise.resolve(null)
    chat.catch(() => {}) // said when it is needed
    try {
      await this.refreshAsk(bot, true)
    } catch (error) {
      return { outcome: 'failed', state: this.fail(bot, t(this.ui, 'err.checkFailed', { bot: this.nameOf(bot), error: (error as Error).message })) }
    }
    if (!this.asks[bot]?.some((a) => a.eventId === ask.eventId)) {
      if (!this.askOf(bot)) return { outcome: 'none', state: this.changed() }
      this.showNotice(t(this.ui, 'notice.questionChanged'))
      return { outcome: 'changed', state: this.changed() }
    }
    // Words typed while the question was being checked win: they are the answer, not this pick.
    if (!holder && !this.box.empty && !this.box.aim?.lost && this.box.aim?.ask?.eventId === ask.eventId) return { outcome: 'changed', state: this.changed() }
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
    this.sendingAnswer = ask.eventId
    delete this.errors[bot]
    this.changed()
    const by = holder ?? nav
    const parts = Object.values(nav.spoken)
    try {
      if (!(await this.putAnswer(by, this.answerAim(bot, chatId), chat, message, parts))) await this.mail(by, message, {
        ...this.addressOf(bot),
        subject: es ? `Re: ${ask.title || 'tu pregunta'}` : `Re: ${ask.title || 'your question'}`,
        body: message,
        // The answer goes where the question was asked.
        chatMode: 'dedicated',
        chatId
      }, parts)
    } catch (error) {
      this.sendingBot = null
      this.sendingAnswer = null
      // It closed meanwhile: now its words do come back.
      this.dropClosed(bot, this.asks[bot] ?? [])
      return { outcome: 'failed', state: this.fail(bot, t(this.ui, 'err.answerFailed', { bot: this.nameOf(bot), error: (error as Error).message })) }
    }
    this.sendingBot = null
    this.sendingAnswer = null
    delete this.agents[bot]
    this.closeAsk(bot, ask.eventId)
    void this.saveDraft()
    this.log(`answered ${bot}'s question (item ${ask.item}): ${nav.picks.map((p) => (p ?? []).join('+')).join(' | ')}`)
    // The next one, if it is known, shows now; a new one as soon as Orca lists it.
    this.announce(bot)
    void this.refreshAsk(bot)
    this.againTimer?.cancel()
    this.againTimer = this.setTimer(() => void this.refreshAsk(bot), ASK_AGAIN_MS)
    return { outcome: 'answered', state: this.changed() }
  }

  /** The answer is given: the question is not offered again, though Orca lists it until the bot moves its item. */
  private closeAsk(bot: string, eventId: string): void {
    this.markAnswered(eventId)
    this.asks[bot] = (this.asks[bot] ?? []).filter((a) => a.eventId !== eventId)
    delete this.nav[eventId]
  }

  /** Who an answer to a question asked in chat `id` is for: that chat. */
  private answerAim(bot: string, id: string): Aim {
    const chat = this.chatOf(bot, id)
    return { bot, chat: chat ? { id: chat, title: this.chatLists[bot]?.list.find((c) => c.id === chat)?.title ?? '' } : null, ask: null }
  }

  /** The chat a question was asked in, as it is now; null: Orca does not list it open. */
  private async askPlace(bot: string, id: string): Promise<{ place: Place; title: string } | null> {
    const chat = (await this.chatsOf(bot)).find((c) => c.id === id && !c.closed)
    return chat ? { place: await this.turns.place(id, this.where(bot)[1]), title: chat.title } : null
  }

  /** Puts an answer straight in the chat of its question; false: it has to go by mail (that chat is closed or unknown, or it may have left that way). */
  private async putAnswer(holder: { retry?: Retry }, aim: Aim, chat: Promise<{ place: Place; title: string } | null>, message: string, parts: Words[]): Promise<boolean> {
    const { retry } = holder
    if (retry?.text === message) {
      if (!retry.chat) return false
      const found = await this.settle(holder, aim, parts)
      if (found === 'there') return true
      if (found === 'unknown') throw new Error(t(this.ui, 'err.unsure', { bot: this.nameOf(aim.bot) }))
    }
    const to = await chat
    if (!to) return false
    // Which chat is the main one is known by now.
    const now = this.answerAim(aim.bot, to.place.id)
    await this.put(holder, now.chat ? { ...now, chat: { ...now.chat, title: to.title } } : now, to.place, message, parts)
    return true
  }

  // ---------------------------------------------------------------- the agent

  /**
   * Stops the turn of the selected bot's agent, where Orca allows it, and says what really happened:
   * `stopped` only once Orca shows the agent no longer works. The agent of a chat can only be asked:
   * `asked` now, and `later` gets `stopped` or `unconfirmed` when Orca shows it (or does not).
   */
  async stopAgent(later?: (outcome: StopOutcome) => void): Promise<StopOutcome> {
    const bot = this.selected
    const pick = bot ? this.chatPick[bot] : undefined
    const name = bot ? (pick ? `${this.nameOf(bot)} · ${pick.title || t(this.ui, 'chat.untitled')}` : this.nameOf(bot)) : ''
    const { agentPlace, interruptTerminal, steer } = this.deps.cli
    if (!bot) return { outcome: 'no-bot', bot: '' }
    if (!agentPlace) return { outcome: 'unsupported', bot: name }
    const [, ...server] = this.where(bot)
    const look = async (chatId: string) => (await agentPlace.call(this.deps.cli, chatId, ...server)).state
    let chatId: string | undefined
    let watching = false
    try {
      const main = this.settings.chat === 'dedicated' ? this.mailbox.chats[bot] : undefined
      const id = pick?.id ?? main ?? (await this.chatsOf(bot)).find((c) => c.home && !c.closed)?.id
      if (!id) throw new Error(t(this.ui, 'err.noChat'))
      if (this.stopping.has(id)) return { outcome: 'asked', bot: name }
      this.stopping.add((chatId = id))
      const heard = this.turns.heard(id, ...server)
      const agent = await agentPlace.call(this.deps.cli, id, ...server)
      // Nothing is sent to an agent at rest: it would start a turn.
      if (agent.state !== 'working') return { outcome: 'idle', bot: name }
      if (agent.terminal) {
        if (!interruptTerminal) return { outcome: 'unsupported', bot: name }
        await interruptTerminal.call(this.deps.cli, agent.terminal, ...server)
        return { outcome: (await this.seenStopped(() => look(id), STOP_CHECK_MS, STOP_WAIT_MS)) ? 'stopped' : 'unconfirmed', bot: name }
      }
      if (!steer) return { outcome: 'unsupported', bot: name }
      await steer.call(this.deps.cli, id, t((await heard) ?? this.mailbox.askedLang(bot) ?? this.ui, 'say.pleaseStop'), ...server)
      watching = true
      void this.seenStopped(() => look(id), ASKED_CHECK_MS, ASKED_WAIT_MS).then((stopped) => {
        this.stopping.delete(id)
        if (!this.disposed) later?.({ outcome: stopped ? 'stopped' : 'unconfirmed', bot: name })
      })
      return { outcome: 'asked', bot: name }
    } catch (error) {
      return { outcome: 'failed', bot: name, error: (error as Error).message }
    } finally {
      if (!watching && chatId) this.stopping.delete(chatId)
    }
  }

  /** Asks `look` every `every` ms, for `total` at most, until it no longer says `working`. A read that fails proves nothing. */
  private async seenStopped(look: () => Promise<string | null>, every: number, total: number): Promise<boolean> {
    for (let waited = 0; waited < total && !this.disposed; waited += every) {
      const state = await look().catch(() => 'working')
      if (state !== null && state !== 'working') return true
      await (this.deps.sleep ?? sleep)(every)
    }
    return false
  }

  /**
   * The person's words answer the decision of the question they were said to, instead of going to
   * the bot as a message of their own. A question that is no longer open takes none of them.
   */
  private async answerWithWords(words: Words, message: string): Promise<SendOutcome> {
    const aim = words.aim!
    const { bot } = aim
    const ask = this.asks[bot]?.find((a) => a.eventId === aim.ask!.eventId)
    const at = aim.ask!.decision
    const gone = (): SendOutcome => {
      aim.lost = 'question'
      return 'changed'
    }
    if (!ask?.chatId || !ask.decisions[at]) return gone()
    const nav = this.navFor(bot, ask)
    const before = nav.picks[at]
    this.answering = true
    try {
      nav.picks[at] = [message]
      nav.current = at
      const { outcome } = await this.advanceAsk(bot, ask, nav, words)
      if (outcome === 'answered') return 'answered'
      if (outcome === 'picked') {
        // Kept like a draft: if the question closes before the rest is answered, these words come back.
        nav.spoken[at] = words
        nav.cursor[at] = -1
        return 'picked'
      }
      nav.picks[at] = before
      return outcome === 'failed' ? 'failed' : gone()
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
