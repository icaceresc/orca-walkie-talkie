/**
 * Direct messages to a bot's chat: each one goes in as a message of the person, and the answer is
 * what the bot writes in that turn, word for word. No Orca imports; the CLI and storage come in as
 * ports, like the mailbox's (src/mailbox.ts), which is only left for what has no chat to go to.
 *
 * - `agent send` gives a request id, `agent wait` says when the turn that took the message ended,
 *   `agent read` gives the chat's entries. Entries have no ids: a message is found by its text,
 *   after the point where the chat ended before it went (`tail`), so an older equal one is not it.
 * - A send whose outcome is not known is never repeated blindly: `find` looks for it in the chat.
 * - A turn being waited for is saved, so a restart goes on with it.
 */
import { UNSURE_CODES, type ChatEntry, type ChatRead, type TurnWait } from './bots.ts'
import type { Aim } from './box.ts'
import { sleep, type StorePort } from './mailbox.ts'
import { t, type Lang } from '../panel/i18n.ts'
import { clearLang } from './text.ts'

export type TurnsCli = {
  /** Answers the request id. `request`: the id of an earlier try, which is only repeated, never sent twice. */
  sendToChat(chatId: string, text: string, options: { on?: string; request?: string }): Promise<string>
  waitTurn(request: string, seconds: number, on?: string, signal?: AbortSignal): Promise<TurnWait>
  readChat(chatId: string, limit: number, on?: string): Promise<ChatRead>
}
/**
 * Where a message goes. `tail`: the last messages that chat had before it, and `at` when they were
 * read. `skip`: how many equal messages sent before this one were not in the chat yet at that time.
 */
export type Place = { id: string; on?: string; tail: string[]; at?: number; skip?: number }
/** `aim`: who the message was for, to give it back if the chat refuses it. */
export type Turn = { key: string; bot: string; aim: Aim; chat: Place; text: string; at: number; request: string | null }
/** A chat whose bot may go on by itself after its answer ("on it", and later the result). */
type Follow = { turn: Turn; texts: number; at: number }
/** The last text a chat has from its bot; `asked`: the language the person last spoke there, when it is clear. `beyond`: it is further back than Orca gives. */
export type LastText = { text: string | null; asked: Lang | null; beyond?: true }
/** `text`: the last text of the turn. `last`: how the chat ends, which may be later, in the read of number `order`. */
export type TurnAnswer = { text: string; asked: Lang | null; last: LastText; order: number; id: string }

export const TURNS_KEY = 'turns'
/** `agent wait` takes at most this. */
const WAIT_S = 600
/** The most entries `agent read` gives. */
const READ_MAX = 100
/** How often a chat is looked at when there is no request to wait for, or Orca cannot tell. */
export const TURN_LOOK_MS = 3_000
const GIVE_UP_MS = 6 * 60 * 60_000
/** Errors for this long, and not one good answer: the turn cannot be followed. */
const BROKEN_MS = 10 * 60_000
/** Equal messages are told apart among the last ones sent. */
const RECENT = 20
const FOLLOW_MS = 60 * 60_000

export type TurnsEvents = {
  answer(turn: Turn, answer: TurnAnswer): void
  /** The turn ended with nothing written for the person. */
  silent(bot: string): void
  /** The chat refused the message before any turn: it was not read. */
  refused(turn: Turn): void
  /** It can no longer be followed: what there is is in its chat. */
  lost(bot: string): void
  changed(): void
}
export type TurnsDeps = { cli: TurnsCli; store: StorePort; events: TurnsEvents; log?: (message: string) => void; now?: () => number; sleep?: (ms: number, signal?: AbortSignal) => Promise<void> }

const same = (a: string, b: string) => a.replace(/\s+/g, ' ').trim() === b.replace(/\s+/g, ' ').trim()
const TAIL = 12
const signed = (role: string, text: string) => `${role}:${text.length}:${text.slice(0, 80)}`
const sign = (e: ChatEntry) => signed(e.role, e.text)
const messages = (read: ChatRead) => read.entries.flatMap((e, i) => (e.kind === 'message' ? [{ e, i }] : []))

/** How a chat ends now. What is still being written is left out: it will not read the same later. */
export function tailOf(read: ChatRead): string[] {
  const all = messages(read)
  if (read.state === 'working' && all.at(-1)?.e.role === 'assistant') all.pop()
  return all.slice(-TAIL).map(({ e }) => sign(e))
}

/**
 * How many of the messages `all` come before or in `tail`. Orca gives the newest entries only (it
 * cuts by number and by size), so part of the tail may be gone. 'out': all of it is, and
 * everything in `all` came later. null: that point is not there and nothing was cut.
 */
function past(all: string[], tail: string[], limited: boolean): number | 'out' | null {
  if (!tail.length) return limited ? 'out' : 0
  const fits = (part: string[], at: number) => part.every((s, k) => all[at + k] === s)
  // A short tail was the whole chat: it can only be at its start.
  for (let at = 0; at + tail.length <= (tail.length < TAIL ? tail.length : all.length); at++) if (fits(tail, at)) return at + tail.length
  if (!limited) return null
  for (let gone = 1; gone < tail.length; gone++) if (fits(tail.slice(gone), 0)) return tail.length - gone
  return 'out'
}

/** The person's messages after `chat.tail`, `mine` the ones equal to `text`; null: that point cannot be found. */
function saidAfter(read: ChatRead, text: string, chat: Place): { out: boolean; said: { i: number; text: string; mine: boolean }[]; own: number | null } | null {
  const all = messages(read)
  const from = past(all.map(({ e }) => sign(e)), chat.tail, read.limited)
  if (from === null) return null
  const said = all.slice(from === 'out' ? 0 : from).flatMap(({ e, i }) => (e.role === 'user' ? [{ i, text: e.text, mine: same(e.text, text) }] : []))
  const mine = said.filter((s) => s.mine)
  // With the tail gone, some of the equal ones before it may be gone too.
  const own = mine[chat.skip ?? 0] ?? (from === 'out' ? mine.at(-1) : undefined)
  return { out: from === 'out', said, own: own?.i ?? null }
}

export type Texts = {
  texts: string[]
  /** Somebody else's message is there after the texts: what comes later is not about this one. */
  closed: boolean
  /** The message itself is in what Orca gave. */
  found: boolean
  /** Messages that came right behind this one, before the bot wrote anything. */
  behind: string[]
}
/**
 * The bot's texts after the message of `turn`, in order, up to the next message of somebody else.
 * A message pushed out by its own long turn is before everything that is left.
 */
export function textsAfter(read: ChatRead, turn: Pick<Turn, 'text' | 'chat'>): Texts {
  const got: Texts = { texts: [], closed: false, found: false, behind: [] }
  const after = saidAfter(read, turn.text, turn.chat)
  if (!after) return got
  got.found = after.own !== null
  // Orca may keep it written another way: then it is the first one that came after the tail.
  const from = after.own ?? (after.out ? -1 : after.said[turn.chat.skip ?? 0]?.i)
  if (from === undefined) return got
  for (const e of read.entries.slice(from + 1)) {
    if (e.kind !== 'message') continue
    if (e.role === 'user') {
      if (got.texts.length) return { ...got, closed: true }
      got.behind.push(e.text)
    // Orca puts a note of its own in the place of a text too big for it to give.
    } else if ((e.role === 'assistant' || e.shortened) && e.text.trim()) got.texts.push(e.text)
  }
  return got
}

/** Mail of other agents gets into a chat as if the person wrote it, with this header. */
const MAIL = /^─+ From: /
/** The language of the last thing the person said that tells one; null: nothing there does. */
export function personLang(read: ChatRead): Lang | null {
  for (const { e } of messages(read).reverse()) {
    // What this plugin says by itself is not the person's.
    if (e.role !== 'user' || MAIL.test(e.text) || same(e.text, t('en', 'say.pleaseStop')) || same(e.text, t('es', 'say.pleaseStop'))) continue
    const lang = clearLang(e.text)
    if (lang) return lang
  }
  return null
}

/** The last text of the bot in what was read of its chat. */
export function lastText(read: ChatRead): LastText {
  const said = messages(read).filter(({ e }) => e.role !== 'user' && (e.role === 'assistant' || e.shortened) && e.text.trim())
  const text = written(said.map(({ e }) => e.text)).at(-1) ?? null
  return { text, asked: personLang(read), ...(text === null && read.limited ? { beyond: true as const } : {}) }
}

/** Why Orca lost track of a message for good. */
const GONE: ReadonlySet<string> = new Set(['removed', 'edited', 'session_gone'])
/** What a bot writes when it has nothing to say to who wrote to it. */
const written = (texts: string[]) => texts.filter((x) => x.trim() !== 'NO_REPLY')

export class Turns {
  private waiting: Turn[] = []
  private follow: Record<string, Follow> = {}
  /** The last messages sent, and when their turns ended. */
  private recent: { turn: Turn; ended?: number }[] = []
  private looking = false
  private reads = 0
  private readonly cli: TurnsCli
  private readonly store: StorePort
  private readonly events: TurnsEvents
  private readonly log: (message: string) => void
  private readonly now: () => number
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>
  private readonly abort = new AbortController()

  constructor(deps: TurnsDeps) {
    this.cli = deps.cli
    this.store = deps.store
    this.events = deps.events
    this.log = deps.log ?? (() => {})
    this.now = deps.now ?? Date.now
    this.sleep = deps.sleep ?? sleep
  }

  /** The turns still waited for, oldest first. */
  get pending(): readonly Turn[] {
    return this.waiting
  }

  async load(): Promise<void> {
    const s = (await this.store.get(TURNS_KEY).catch(() => null)) as { waiting?: Turn[]; follow?: Record<string, Follow> } | null
    this.follow = s?.follow ?? {}
    this.waiting = Array.isArray(s?.waiting) ? s.waiting : []
    this.recent = this.waiting.map((turn) => ({ turn }))
    for (const turn of [...this.waiting]) void this.wait(turn)
  }

  dispose(): void {
    this.abort.abort()
  }

  private save(): Promise<void> {
    if (this.abort.signal.aborted) return Promise.resolve()
    return this.store.set(TURNS_KEY, { waiting: this.waiting, follow: this.follow }).catch((error) => this.log(`storage ${TURNS_KEY}: ${(error as Error).message}`))
  }

  /** The chat as it is now, to know later what came after. */
  async place(id: string, on?: string): Promise<Place> {
    const at = this.now()
    return { id, ...(on ? { on } : {}), tail: tailOf(await this.cli.readChat(id, READ_MAX, on)), at }
  }

  /** The number of a read that starts now: of two, the greater one is the newer, whichever ends first. */
  order(): number {
    return ++this.reads
  }

  /** The last text of the bot in a chat, as it is now. */
  async last(id: string, on?: string): Promise<LastText> {
    return lastText(await this.cli.readChat(id, READ_MAX, on))
  }

  /** The language the person last spoke in a chat: as it reads now, else as last sent there from here. */
  async heard(id: string, on?: string): Promise<Lang | null> {
    const read = await this.cli.readChat(id, READ_MAX, on).catch(() => null)
    const sent = this.recent.filter(({ turn }) => turn.chat.id === id).map(({ turn }) => clearLang(turn.text))
    return (read && personLang(read)) ?? sent.filter(Boolean).at(-1) ?? null
  }

  /** `chat` as the place of `text`: equal messages sent before it that were still in the queue when the chat was read are not it. */
  aimed(chat: Place, text: string): Place {
    const skip = this.recent.filter(({ turn, ended }) => {
      if (turn.chat.id !== chat.id || !same(turn.text, text) || (ended !== undefined && ended < (chat.at ?? 0))) return false
      const from = past(chat.tail, turn.chat.tail, chat.tail.length >= TAIL)
      return from !== 'out' && from !== null && !chat.tail.slice(from).some((s) => s.startsWith('user:') && s === signed('user', turn.text))
    }).length
    return skip ? { ...chat, skip } : chat
  }

  /** Sends `text`; its turn is then waited for. */
  async send(aim: Aim, chat: Place, text: string, request?: string): Promise<void> {
    const id = await this.cli.sendToChat(chat.id, text, { on: chat.on, request })
    this.begin(aim, chat, text, id)
  }

  /** The message is in the chat: its answer is waited for. */
  begin(aim: Aim, chat: Place, text: string, request: string | null): void {
    const at = this.now()
    const turn: Turn = { key: `${chat.id}:${request ?? at}`, bot: aim.bot, aim, chat, text, at, request }
    // A restart in the middle of a send can find the same message twice: as sent, and as waited for.
    if (this.waiting.some((t) => t.key === turn.key || (t.text === text && JSON.stringify(t.chat) === JSON.stringify(chat)))) return
    // What the bot still had to say about an older message ends with this one.
    delete this.follow[chat.id]
    this.waiting.push(turn)
    this.recent = [...this.recent, { turn }].slice(-RECENT)
    void this.save()
    void this.wait(turn)
  }

  /** Whether a message that may have left is in its chat. `unknown`: Orca does not say, or it may be in the queue, which a read does not show. */
  async find(chat: Place, text: string): Promise<'there' | 'absent' | 'unknown'> {
    try {
      const read = await this.cli.readChat(chat.id, READ_MAX, chat.on)
      const after = saidAfter(read, text, chat)
      if (after && after.own !== null) return 'there'
      const busy = read.state === 'working' || read.entries.some((e) => e.pending)
      return busy || !after || after.out ? 'unknown' : 'absent'
    } catch (error) {
      this.log(`chat ${chat.id} unreadable: ${(error as Error).message}`)
      return 'unknown'
    }
  }

  private async wait(turn: Turn): Promise<void> {
    const { signal } = this.abort
    const { chat } = turn
    let tries = 0
    let brokenSince: number | null = null
    const over = () => signal.aborted || !this.waiting.includes(turn)
    const lost = () => this.end(turn, () => this.events.lost(turn.bot))
    while (!over()) {
      if (this.now() - turn.at > GIVE_UP_MS) return lost()
      try {
        // Orca tells when the turn ends; without a request, or if it cannot tell, the chat does.
        const told = turn.request ? await this.cli.waitTurn(turn.request, WAIT_S, chat.on, signal) : null
        if (over()) return
        brokenSince = null
        if (told?.status === 'timed_out') { tries = 0; continue }
        if (told?.status === 'refused') return this.end(turn, () => this.events.refused(turn))
        // The conversation was replaced, or the person changed or took the message out of the queue in Orca.
        if (told?.status === 'fenced' || (told?.status === 'unproven' && GONE.has(told.reason ?? ''))) return lost()
        const ended = told?.status === 'done' || told?.status === 'shared'
        const order = this.order()
        const read = await this.cli.readChat(chat.id, READ_MAX, chat.on)
        if (over()) return
        tries++
        const got = textsAfter(read, turn)
        if (ended) {
          // Nothing written yet: the chat may take an instant to show it, unless it is already on to the next message.
          if (written(got.texts).length || got.behind.length || tries > 1) return this.finish(turn, read, order, told.outcome)
        } else if (read.state !== 'working') {
          // With no state Orca does not know: only after looking for a while is it taken as ended.
          if (got.found && got.texts.length && (read.state === 'done' || tries > 3)) return this.finish(turn, read, order, null)
          if (tries > 3) return got.found ? this.finish(turn, read, order, null) : lost()
        }
      } catch (error) {
        if (over()) return
        tries++
        brokenSince ??= this.now()
        this.log(`turn of ${turn.bot} unavailable: ${(error as Error).message}`)
        if (!UNSURE_CODES.has((error as { code?: string }).code ?? '') && tries > 5 && this.now() - brokenSince > BROKEN_MS) return lost()
      }
      await this.sleep(Math.min(60_000, TURN_LOOK_MS * Math.max(1, tries)), signal)
    }
  }

  /** The turn ended: what is in the chat is its answer. A chat takes its messages in order, so the ones sent there before ended too, and are told first. */
  private finish(turn: Turn, read: ChatRead, order: number, outcome: string | null): void {
    const before = this.waiting.slice(0, this.waiting.indexOf(turn)).filter((t) => t.chat.id === turn.chat.id)
    for (const t of [...before, turn]) {
      const { texts, closed, found, behind } = textsAfter(read, t)
      this.log(`turn of ${t.bot} ended (${(t === turn && outcome) || 'seen in its chat'}): ${texts.length} texts`)
      if (t !== turn && !found && !texts.length) { this.end(t, () => this.events.lost(t.bot)); continue }
      // Another message of ours came in before the bot wrote: the answer is told with that one.
      if (behind.some((b) => this.waiting.some((o) => o !== t && o.chat.id === t.chat.id && same(o.text, b)))) { this.end(t, () => {}); continue }
      // Somebody else's turn is already going on and nothing was written before it.
      const none = !texts.length && behind.length > 0
      if (found && !closed && !none) this.follow[t.chat.id] = { turn: t, texts: texts.length, at: this.now() }
      this.end(t, () => this.tell(t, written(texts), read, order))
    }
  }

  private tell(turn: Turn, texts: string[], read: ChatRead, order: number): void {
    if (!texts.length) return this.events.silent(turn.bot)
    void this.save()
    this.events.answer(turn, { text: texts.at(-1)!, asked: clearLang(turn.text) ?? personLang(read), last: lastText(read), order, id: turn.key })
  }

  private end(turn: Turn, then: () => void): void {
    this.waiting = this.waiting.filter((t) => t !== turn)
    for (const r of this.recent) if (r.turn === turn) r.ended = this.now()
    void this.save()
    then()
    this.events.changed()
  }

  /** The chats whose bot may have gone on by itself: what it wrote since is another answer. */
  async look(): Promise<void> {
    if (this.looking) return
    this.looking = true
    await Promise.all(Object.entries(this.follow).map(([id, f]) => this.lookAt(id, f)))
    this.looking = false
  }

  private async lookAt(id: string, f: Follow): Promise<void> {
    if (this.now() - f.at > FOLLOW_MS) {
      delete this.follow[id]
      return void this.save()
    }
    try {
      const order = this.order()
      const read = await this.cli.readChat(id, READ_MAX, f.turn.chat.on)
      if (this.abort.signal.aborted || this.follow[id] !== f || read.state === 'working') return
      const { texts, closed, found } = textsAfter(read, f.turn)
      const more = found ? written(texts.slice(f.texts)) : []
      if (closed || !found) delete this.follow[id]
      else if (texts.length > f.texts) Object.assign(f, { texts: texts.length, at: this.now() })
      if (closed || !found || more.length) void this.save()
      if (more.length) this.tell(f.turn, more, read, order)
    } catch (error) {
      this.log(`chat ${id} unreadable: ${(error as Error).message}`)
    }
  }
}
