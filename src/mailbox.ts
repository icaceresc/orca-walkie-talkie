/**
 * The reply mailbox: one owner for the mailbox terminal, the questions waiting for an answer,
 * the answers and the dedicated chats. No Orca imports; the CLI and storage come in as ports.
 *
 * - Everything that must survive a restart lives in one journal. Every change goes through
 *   `commit`: one at a time, on a copy, written whole, and made current only once written (or,
 *   for changes that already happened outside, such as a send the CLI accepted, kept in memory
 *   and written with the next commit).
 * - Opening and retiring the mailbox run one at a time; a close finishes by handle identity and
 *   is forgotten only when the CLI says the terminal is closed or gone.
 * - Mail is read with `check --peek --wait` (not marked), journaled, then marked with a plain
 *   `check`; a restart in between reads it again and skips what the journal has seen.
 *   Known limitation: the plain `check` marks the whole unread batch, so mail that arrives between
 *   the peek and that check is marked before it is journaled. It is journaled right after; only a
 *   crash in that gap loses it. The CLI gives no way to mark just the peeked mail.
 * - A bot's answer that matches nothing yet (its send has not returned) is held for a while and
 *   matched when the send registers its messageId.
 * - After dispose nothing new starts and nothing is written; dispose waits (bounded) for a
 *   consuming check already under way to be journaled.
 */
import { randomUUID } from 'node:crypto'
import { t, type Lang } from '../panel/i18n.ts'
import { DEAD_MAILBOX_CODES, UNSURE_CODES, type Mail } from './bots.ts'
import { clearLang } from './text.ts'

export type MailboxCli = {
  createMailbox(): Promise<string>
  closeMailbox(handle: string): Promise<'closed' | 'gone'>
  send(request: { from: string; bot: string; on?: string; subject: string; body: string; chat?: string; request?: string }): Promise<string>
  peek(handle: string, waitMs: number, signal?: AbortSignal): Promise<Mail[]>
  consume(handle: string): Promise<Mail[]>
}
export type StorePort = { get(key: string): Promise<unknown>; set(key: string, value: unknown): Promise<void> }
export type Timer = { cancel(): void }

export type ChatMode = 'home' | 'dedicated'
/** Where a bot of a paired server is reached. */
export type RemoteBot = { name: string; id: string; on: string }
export type PendingRequest = {
  /** The bot's key (src/bots.ts botKey): its name, for a bot of this computer. */
  bot: string
  remote?: RemoteBot
  at: number
  /** The mailbox it was sent from; its answer can only arrive there. */
  mailbox: string
  chatMode: ChatMode
  /** The chat it went to, when known (a dedicated chat id); null for the Home Chat or a new chat. */
  chatId: string | null
  /** What was sent, kept so the question can be asked again if its mailbox disappears (older journals lack them). */
  subject?: string
  body?: string
  /** How many times it was asked again from a new mailbox. */
  resent?: number
}
/** `asked`: the language of what the person said, when it is clear; for an answer that does not tell its own. */
export type StoredAnswer = { text: string; subject: string; at: number; messageId: string; asked?: Lang }
export type Journal = {
  v: 1
  handle: string | null
  /** Mailboxes retired but not yet confirmed closed. */
  closing: string[]
  pending: Record<string, PendingRequest>
  held: { mail: Mail; at: number }[]
  /** Mail ids already handled (bounded). */
  seen: string[]
  answers: Record<string, StoredAnswer>
  chats: Record<string, string>
  /** Questions already answered once: a bot may say "on it" first and the result later. `at`: the last answer. */
  follow?: Record<string, { request: PendingRequest; at: number; answers: number }>
  /** Sends whose outcome is not known (on their way, or never confirmed), by the id they went out under: one may be answered. */
  unsure?: { id: string; at: number; request: PendingRequest }[]
}

export const JOURNAL_KEY = 'journal'
/**
 * A question with no answer after this long is no longer waited for, quietly (bots that work on a
 * long task answer late; the answer is in the bot's chat anyway).
 */
export const ANSWER_TIMEOUT_MS = 6 * 60 * 60_000
/**
 * After an answer the bot may send another one (the result, after "on it"): the mailbox goes on
 * reading for this long since the last one, and for at most FOLLOW_MAX of them. The same time is
 * kept for a send whose outcome is not known.
 */
export const FOLLOW_MS = 60 * 60_000
export const FOLLOW_MAX = 10
const UNSURE_MAX = 5
/** With nothing more to wait for, the mailbox stays open this long, then closes. */
export const MAILBOX_GRACE_MS = 30_000
/** An answer that matches no question yet is kept this long, and at most HOLD_MAX of them. */
export const HOLD_MS = 10 * 60_000
export const HOLD_MAX = 20
/** Longest answer text kept, shown or journaled. */
export const MAX_TEXT = 20_000
/** How long dispose waits for work already under way. */
export const DISPOSE_WAIT_MS = 3_000
const SEEN_MAX = 200
const PEEK_WAIT_MS = 60_000
const CLOSE_ATTEMPTS = 3
/** A question is asked again from a new mailbox at most this many times. */
const MAX_RESENDS = 2

export type MailboxEvents = {
  answer(bot: string, answer: StoredAnswer): void
  /** `quiet`: just no longer waited for (not an error to show). */
  expired(bot: string, reason: string, quiet?: boolean): void
  changed(): void
}

export type MailboxDeps = {
  cli: MailboxCli
  store: StorePort
  events: MailboxEvents
  log?: (message: string) => void
  now?: () => number
  setTimer?: (fn: () => void, ms: number) => Timer
  /** The interface language for the reasons it reports; English when absent. */
  lang?: () => Lang
  /** Waits between retries; tests pass an instant one. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>
}

const emptyJournal = (): Journal => ({ v: 1, handle: null, closing: [], pending: {}, held: [], seen: [], answers: {}, chats: {} })

const realTimer = (fn: () => void, ms: number): Timer => {
  const t = setTimeout(fn, ms)
  t.unref?.()
  return { cancel: () => clearTimeout(t) }
}

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve()
    const timer = setTimeout(done, ms)
    function done() {
      clearTimeout(timer)
      signal?.removeEventListener('abort', done)
      resolve()
    }
    signal?.addEventListener('abort', done, { once: true })
  })
}

/** `promise`, or nothing after `ms` (real time). */
function bounded(promise: Promise<unknown>, ms: number): Promise<unknown> {
  return Promise.race([promise.catch(() => {}), new Promise((r) => setTimeout(r, ms).unref?.())])
}

export type AskRequest = { bot: string; remote?: RemoteBot; subject: string; body: string; chatMode: ChatMode; chatId: string | null }
const sendTo = (r: { bot: string; remote?: RemoteBot }) => (r.remote ? { bot: r.remote.id, on: r.remote.on } : { bot: r.bot })
const sameBot = (a: string | null, b: string) => !!a && a.toLowerCase() === b.toLowerCase()
const capMail = (m: Mail): Mail => (m.text.length > MAX_TEXT ? { ...m, text: m.text.slice(0, MAX_TEXT) } : m)

export class ShuttingDown extends Error {
  code = 'shutting_down'
  constructor(lang: Lang = 'en') {
    super(t(lang, 'err.restarting'))
  }
}

export class Mailbox {
  private j: Journal = emptyJournal()
  private readonly cli: MailboxCli
  private readonly store: StorePort
  private readonly events: MailboxEvents
  private readonly log: (message: string) => void
  private readonly now: () => number
  private readonly setTimer: (fn: () => void, ms: number) => Timer
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>
  private readonly lang: () => Lang
  private lifecycle: Promise<unknown> = Promise.resolve()
  private commits: Promise<unknown> = Promise.resolve()
  private readonly closingNow = new Set<string>()
  /** Bots with a `--chat new` send under way (no messageId yet). */
  private readonly newChatSends = new Set<string>()
  private inflight = 0
  private expecting = false
  /** Sends under way (from the CLI call to the journaled receipt); dispose drains them. */
  private readonly asks = new Set<Promise<unknown>>()
  /** A consuming check's batch: already marked handled by Orca, not yet journaled. Never dropped. */
  private unjournaled: Mail[] = []
  private readonly followTimers = new Map<string, Timer>()
  private unsureTimer: Timer | null = null
  /** The ids of the sends the CLI is running now. */
  private readonly sending = new Set<string>()
  private waiting: Promise<void> | null = null
  private waitAbort: AbortController | null = null
  private closeTimer: Timer | null = null
  private loaded = false
  private ready: Promise<void> = Promise.resolve()
  /** No new CLI work starts. */
  private stopping = false
  /** Nothing is written any more. */
  private dead = false

  constructor(deps: MailboxDeps) {
    this.cli = deps.cli
    this.store = deps.store
    this.events = deps.events
    this.log = deps.log ?? (() => {})
    this.now = deps.now ?? Date.now
    this.setTimer = deps.setTimer ?? realTimer
    this.sleep = deps.sleep ?? sleep
    this.lang = deps.lang ?? (() => 'en')
  }

  // ------------------------------------------------------------------ reading

  get answers(): Readonly<Record<string, StoredAnswer>> {
    return this.j.answers
  }

  /** The language of the last message mailed to `bot`, if it is clear: `agent read` shows it as any other mail. */
  askedLang(bot: string): Lang | null {
    const sent = [...Object.values(this.j.pending), ...Object.values(this.j.follow ?? {}).map((f) => f.request)]
    return clearLang(sent.filter((r) => r.bot === bot).sort((a, b) => b.at - a.at)[0]?.body ?? '')
  }

  get chats(): Readonly<Record<string, string>> {
    return this.j.chats
  }

  get handle(): string | null {
    return this.j.handle
  }

  pendingBots(): string[] {
    return [...new Set(Object.values(this.j.pending).map((p) => p.bot))]
  }

  /** When the oldest question `bot` still has to answer was sent; null: none. */
  waitingSince(bot: string): number | null {
    const mine = Object.values(this.j.pending).filter((p) => p.bot === bot).map((p) => p.at)
    return mine.length ? Math.min(...mine) : null
  }

  /** The chat the last question to `bot` went to; null: its main one (or a new one), undefined: nothing pending. */
  waitingChat(bot: string): string | null | undefined {
    return Object.values(this.j.pending).filter((p) => p.bot === bot).at(-1)?.chatId
  }

  /**
   * A message is being said: the mailbox opens now, so the send does not wait for it, and stays
   * open until `expectSend(false)`. One that cannot open is tried again, and reported, by the send.
   */
  expectSend(on: boolean): void {
    if (on === this.expecting) return
    this.expecting = on
    if (!on) return this.scheduleClose()
    this.closeTimer?.cancel()
    this.closeTimer = null
    void this.ready
      .then(() => (this.loaded && !this.stopping && this.expecting ? this.lock(() => this.open()) : undefined))
      .catch((error) => this.log(`mailbox not opened ahead: ${(error as Error).message}`))
      .finally(() => this.scheduleClose())
  }

  /** A question to a new dedicated chat of `bot` has not been answered yet (its chat is unknown). */
  awaitingNewChat(bot: string): boolean {
    if (this.newChatSends.has(bot)) return true
    return Object.values(this.j.pending).some((p) => p.bot === bot && p.chatMode === 'dedicated' && !p.chatId)
  }

  /** Something may still arrive. */
  private awaiting(): boolean {
    return Object.keys(this.j.pending).length > 0 || Object.keys(this.j.follow ?? {}).length > 0 || !!this.j.unsure?.length
  }

  /** Each answered question stops being read FOLLOW_MS after its last answer. */
  private armFollow(): void {
    const follow = this.j.follow ?? {}
    for (const [id, timer] of this.followTimers) if (!follow[id]) { timer.cancel(); this.followTimers.delete(id) }
    for (const [id, f] of Object.entries(follow)) {
      this.followTimers.get(id)?.cancel()
      this.followTimers.set(id, this.setTimer(() => void this.endFollow([id]), Math.max(1, f.at + FOLLOW_MS - this.now())))
    }
  }

  private async endFollow(ids: string[]): Promise<void> {
    for (const id of ids) { this.followTimers.get(id)?.cancel(); this.followTimers.delete(id) }
    if (this.stopping) return
    await this.commit((j) => { for (const id of ids) delete j.follow?.[id] }, true)
    this.settle()
  }

  /** A send with no known outcome stops being waited for FOLLOW_MS after it. */
  private armUnsure(): void {
    this.unsureTimer?.cancel()
    this.unsureTimer = null
    const first = this.j.unsure?.[0]
    if (!first || this.stopping) return
    this.unsureTimer = this.setTimer(() => void this.endUnsure(), Math.max(1, first.at + FOLLOW_MS - this.now()))
  }

  private async endUnsure(): Promise<void> {
    if (this.stopping) return
    const [first] = this.j.unsure ?? []
    await this.commit((j) => void (j.unsure = j.unsure?.filter((u) => u.id !== first?.id)), true)
    this.armUnsure()
    this.settle()
  }

  /** Nothing more may arrive: the reading stops and the mailbox closes a while later. */
  private settle(): void {
    if (this.awaiting()) return
    this.waitAbort?.abort()
    if (!this.waiting) this.scheduleClose()
  }

  /** A copy of the journal, for tests and diagnostics. */
  snapshot(): Journal {
    return structuredClone(this.j)
  }

  // ------------------------------------------------------------------ journal

  /**
   * One journal change at a time: `change` runs on a copy of the current journal, the copy is
   * written, then it becomes current. When the write fails, `keep` decides: true keeps the change
   * in memory (it is written with the next commit), false drops it and rejects.
   */
  private commit<T>(change: (j: Journal) => T, keep: boolean): Promise<T> {
    const run = async () => {
      const next = structuredClone(this.j)
      const result = change(next)
      if (this.dead) {
        if (keep) this.j = next
        return result
      }
      try {
        await this.store.set(JOURNAL_KEY, next)
      } catch (error) {
        this.log(`journal write failed: ${(error as Error).message}`)
        if (!keep) throw error
      }
      this.j = next
      return result
    }
    const done = this.commits.then(run, run)
    this.commits = done.catch(() => {})
    return done
  }

  // ------------------------------------------------------------------ lifecycle

  /**
   * Loads the journal, finishes closes, resumes waiting. A storage read that fails is not taken
   * for "nothing stored": it is retried in the background and nothing is written until it works.
   */
  async load(): Promise<void> {
    if (await this.tryLoad()) return
    this.ready = (async () => {
      for (let attempt = 1; !this.stopping; attempt++) {
        await this.sleep(Math.min(30_000, 1_000 * 2 ** attempt))
        if (!this.stopping && (await this.tryLoad())) return
      }
    })()
  }

  private async tryLoad(): Promise<boolean> {
    let stored: unknown
    try {
      stored = await this.store.get(JOURNAL_KEY)
    } catch (error) {
      this.log(`journal read failed: ${(error as Error).message}`)
      return false
    }
    const s = stored as Partial<Journal> | null
    const j = s && typeof s === 'object' && s.v === 1 ? { ...emptyJournal(), ...s, v: 1 as const } : emptyJournal()
    j.unsure = (j.unsure ?? []).filter((u) => u.request)
    this.pruneHeld(j)
    for (const a of Object.values(j.answers)) if (a.text.length > MAX_TEXT) a.text = a.text.slice(0, MAX_TEXT)
    this.j = j
    this.loaded = true
    for (const handle of this.j.closing) void this.closeHandle(handle)
    this.armFollow()
    this.armUnsure()
    if (this.j.handle && this.awaiting()) this.ensureWaiting()
    else if (this.j.handle || Object.keys(this.j.pending).length) {
      await this.expire(Object.keys(this.j.pending), t(this.lang(), 'err.mailboxLost'))
      await this.lock(() => this.retire())
    }
    return true
  }

  /**
   * Stops: nothing new starts, a consuming check already under way is journaled (waited for at
   * most DISPOSE_WAIT_MS), an idle mailbox is closed, then nothing more is written. Questions still
   * pending stay journaled with their open mailbox.
   */
  async dispose(): Promise<void> {
    this.stopping = true
    this.closeTimer?.cancel()
    for (const timer of this.followTimers.values()) timer.cancel()
    this.unsureTimer?.cancel()
    this.waitAbort?.abort()
    // A consuming check or a send already issued finishes and is journaled (bounded).
    await bounded(Promise.allSettled([this.waiting, ...this.asks]), DISPOSE_WAIT_MS)
    if (this.unjournaled.length) this.log(`${this.unjournaled.length} handled mail not journaled at shutdown`)
    if (this.loaded && !this.awaiting() && this.inflight === 0) {
      await bounded(this.lock(() => this.retire()), DISPOSE_WAIT_MS)
    }
    await bounded(this.commits, DISPOSE_WAIT_MS)
    this.dead = true
  }

  /** Runs mailbox open/retire transitions one at a time. */
  private lock<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.lifecycle.then(fn, fn)
    this.lifecycle = next.catch(() => {})
    return next
  }

  /** Under the lock: the open mailbox, opened (and journaled) first if needed. */
  private async open(): Promise<string> {
    if (this.j.handle) return this.j.handle
    if (this.stopping) throw new ShuttingDown(this.lang())
    const handle = await this.cli.createMailbox()
    if (this.dead) {
      // Shut down meanwhile: nothing records this terminal, so close it now.
      void this.cli.closeMailbox(handle).catch(() => {})
      throw new ShuttingDown(this.lang())
    }
    await this.commit((j) => void (j.handle = handle), true)
    this.log(`mailbox opened: ${handle}`)
    return handle
  }

  /** Under the lock: retires the open mailbox (only `expected`, when given) and closes it. */
  private async retire(expected?: string): Promise<void> {
    const handle = this.j.handle
    if (!handle || (expected && handle !== expected)) return
    await this.commit((j) => {
      j.handle = null
      // What was expected in it can no longer arrive.
      for (const [id, f] of Object.entries(j.follow ?? {})) if (f.request.mailbox === handle) delete j.follow![id]
      j.unsure = (j.unsure ?? []).filter((u) => u.request.mailbox !== handle)
      if (!j.closing.includes(handle)) j.closing.push(handle)
    }, true)
    void this.closeHandle(handle)
  }

  /** Closes one retired mailbox, retrying a few times; forgets it once closed or gone. */
  private async closeHandle(handle: string): Promise<void> {
    if (this.closingNow.has(handle) || this.dead) return
    this.closingNow.add(handle)
    try {
      for (let attempt = 1; attempt <= CLOSE_ATTEMPTS; attempt++) {
        try {
          const result = await this.cli.closeMailbox(handle)
          this.log(result === 'closed' ? `mailbox closed: ${handle}` : `mailbox already gone: ${handle}`)
          if (!this.dead) await this.commit((j) => void (j.closing = j.closing.filter((h) => h !== handle)), true)
          return
        } catch (error) {
          this.log(`mailbox close failed (${handle}, try ${attempt}): ${(error as Error).message}`)
          // Shutting down: the close stays journaled and the next start retries it.
          if (this.stopping) return
          if (attempt < CLOSE_ATTEMPTS) await this.sleep(1_000 * 2 ** (attempt - 1))
        }
      }
    } finally {
      this.closingNow.delete(handle)
    }
  }

  private scheduleClose(): void {
    this.closeTimer?.cancel()
    this.closeTimer = null
    if (this.stopping || this.expecting || this.inflight || this.awaiting() || !this.j.handle) return
    const handle = this.j.handle
    this.closeTimer = this.setTimer(() => {
      this.closeTimer = null
      if (this.stopping || this.expecting || this.inflight || this.awaiting()) return
      void this.lock(() => this.retire(handle))
    }, MAILBOX_GRACE_MS)
  }

  // ------------------------------------------------------------------ sending

  /**
   * Sends a question and registers it; answers its messageId. Once the CLI has accepted the
   * send it is never repeated: if the journal write then fails, the question stays registered in
   * memory (and is written with the next commit) and the answer is still awaited. `id`: what Orca
   * knows this message by; given again for a send that may have left, it does not go out twice.
   * An empty messageId: it had already gone out, and its answer cannot arrive here.
   */
  async ask(request: AskRequest, id: string = randomUUID()): Promise<string> {
    if (this.stopping) throw new ShuttingDown(this.lang())
    const run = this.askTracked(request, id)
    this.asks.add(run)
    try {
      return await run
    } finally {
      this.asks.delete(run)
    }
  }

  private async askTracked(request: AskRequest, id: string): Promise<string> {
    await this.ready
    if (!this.loaded) throw new Error('storage is not readable yet; try again')
    const newChat = request.chatMode === 'dedicated' && !request.chatId
    this.inflight++
    this.sending.add(id)
    if (newChat) this.newChatSends.add(request.bot)
    this.closeTimer?.cancel()
    this.closeTimer = null
    try {
      for (let attempt = 1; ; attempt++) {
        const from = await this.lock(() => this.open())
        if (this.stopping) throw new ShuttingDown(this.lang())
        const pending: PendingRequest = { bot: request.bot, at: this.now(), mailbox: from, chatMode: request.chatMode, chatId: request.chatId, subject: request.subject, body: request.body.slice(0, MAX_TEXT), ...(request.remote ? { remote: request.remote } : {}) }
        // Journaled before it goes: if this stops halfway, its answer is still expected here.
        const others = (j: Journal) => (j.unsure ?? []).filter((u) => u.id !== id)
        const earlier = this.j.unsure?.find((u) => u.id === id)
        await this.commit((j) => void (j.unsure = [...others(j), { id, at: pending.at, request: pending }].slice(-UNSURE_MAX)), true)
        let messageId: string
        try {
          messageId = await this.cli.send({
            from,
            request: id,
            ...sendTo(request),
            subject: request.subject,
            body: request.body,
            chat: request.chatMode === 'dedicated' ? (request.chatId ?? 'new') : undefined
          })
        } catch (error) {
          const code = (error as { code?: string }).code ?? ''
          const known = !!code && !UNSURE_CODES.has(code)
          this.sending.delete(id)
          const early = await this.commit((j) => {
            if (known) j.unsure = earlier ? [earlier, ...others(j)] : others(j)
            return known ? [] : this.adoptHeld(j)
          }, true)
          this.armUnsure()
          this.tell(early)
          if (!known) this.ensureWaiting()
          if (attempt === 1 && code === 'request_mismatch') {
            // Orca keeps this id for a message it took before, from a mailbox that is gone.
            this.log(`${id} had already gone out`)
            return ''
          }
          if (attempt === 1 && !this.stopping && DEAD_MAILBOX_CODES.has(code)) {
            this.log(`mailbox ${from} is gone (${code}); opening a new one`)
            const lost = Object.entries(this.j.pending).filter(([, p]) => p.mailbox === from).map(([id]) => id)
            await this.expire(lost, t(this.lang(), 'err.mailboxClosed'))
            await this.lock(() => this.retire(from))
            this.sending.add(id)
            continue
          }
          throw error
        }
        const accepted = await this.commit((j) => {
          j.unsure = others(j)
          // Answered before Orca said it had left: nobody waits for the first answer.
          if (j.follow?.[messageId]) return []
          j.pending[messageId] = pending
          this.pruneHeld(j)
          return this.reconcileHeld(j, messageId)
        }, true)
        this.armUnsure()
        this.tell(accepted)
        this.ensureWaiting()
        return messageId
      }
    } finally {
      this.inflight--
      this.sending.delete(id)
      if (newChat) this.newChatSends.delete(request.bot)
      this.scheduleClose()
      this.events.changed()
    }
  }

  // ------------------------------------------------------------------ answers

  private ensureWaiting(): void {
    if (this.waiting || this.stopping) return
    const controller = new AbortController()
    this.waitAbort = controller
    this.waiting = this.waitLoop(controller.signal).finally(() => {
      this.waiting = null
      this.waitAbort = null
      if (this.stopping) return
      if (this.awaiting() && this.j.handle) return this.ensureWaiting()
      this.scheduleClose()
      this.events.changed()
    })
  }

  private async waitLoop(signal: AbortSignal): Promise<void> {
    let failures = 0
    while (!signal.aborted) {
      await this.expireOld()
      const handle = this.j.handle
      if (!this.unjournaled.length && (!handle || !this.awaiting())) return
      try {
        // A consumed batch whose journal write failed is written first, before reading more.
        if (this.unjournaled.length) {
          await this.ingestConsumed()
          failures = 0
          continue
        }
        if (!handle) return
        const mail = await this.cli.peek(handle, PEEK_WAIT_MS, signal)
        if (signal.aborted) return
        if (mail.length) {
          // Journal first (a failed write throws here, so nothing is marked), then mark the batch
          // handled and journal anything that came meanwhile (see the limitation above).
          await this.ingest(mail)
          // Shutting down: leave the batch unread for the next start rather than marking it now.
          if (this.stopping || signal.aborted) return
          this.unjournaled.push(...(await this.cli.consume(handle)))
          await this.ingestConsumed()
        }
        failures = 0
      } catch (error) {
        if (signal.aborted) return
        // The mailbox terminal is gone (closed, its workspace removed, Orca restarted): the bot's reply
        // can no longer reach it, so open a new one and ask again rather than wait for nothing.
        if (DEAD_MAILBOX_CODES.has((error as { code?: string }).code ?? '') && (await this.recover(handle).catch(() => false))) {
          failures = 0
          continue
        }
        failures++
        this.log(`mailbox read failed (${failures}): ${(error as Error).message}`)
        await this.sleep(Math.min(60_000, 2_000 * 2 ** Math.min(failures - 1, 5)), signal)
      }
    }
  }

  /**
   * `lost` mailbox is gone: retire it, open a new one and ask its waiting questions again from there
   * (the original messages told the bots to reply to a terminal that no longer exists). A question that
   * cannot be asked again is given up with the mailbox-closed reason. True when a new mailbox took over.
   */
  private async recover(lost: string | null): Promise<boolean> {
    if (!lost || this.stopping || this.j.handle !== lost) return false
    this.log(`mailbox ${lost} is gone; asking its questions again from a new one`)
    await this.lock(() => this.retire(lost))
    const mine = Object.entries(this.j.pending).filter(([, p]) => p.mailbox === lost)
    const giveUp: string[] = []
    for (const [id, p] of mine) {
      if (this.stopping) return true
      if (p.body === undefined || (p.resent ?? 0) >= MAX_RESENDS) {
        giveUp.push(id)
        continue
      }
      try {
        const from = await this.lock(() => this.open())
        const messageId = await this.cli.send({
          from,
          ...sendTo(p),
          subject: p.subject ?? '',
          body: p.body,
          chat: p.chatMode === 'dedicated' ? (p.chatId ?? 'new') : undefined
        })
        await this.commit((j) => {
          const old = j.pending[id]
          if (!old) return
          delete j.pending[id]
          j.pending[messageId] = { ...old, mailbox: from, resent: (old.resent ?? 0) + 1 }
        }, true)
        this.log(`asked ${p.bot} again from ${from} (${id} -> ${messageId})`)
      } catch (error) {
        this.log(`could not ask ${p.bot} again: ${(error as Error).message}`)
        giveUp.push(id)
      }
    }
    await this.expire(giveUp, t(this.lang(), 'err.mailboxClosed'))
    return true
  }

  /** Journals the consumed batch; it stays in memory until that write works. */
  private async ingestConsumed(): Promise<void> {
    await this.ingest(this.unjournaled)
    this.unjournaled = []
  }

  /** Journals a batch: answers that match a question are accepted, others held or skipped. */
  private async ingest(mail: Mail[]): Promise<void> {
    if (!mail.some((m) => !this.j.seen.includes(m.messageId))) return
    const accepted = await this.commit((j) => {
      const out: [string, StoredAnswer][] = []
      for (const m of mail) {
        if (j.seen.includes(m.messageId)) continue
        j.seen.push(m.messageId)
        if (!m.isAnswer) {
          this.log(`mail that is not a bot answer: ${m.messageId} "${m.subject}"`)
          continue
        }
        const id = m.requestId ?? ''
        const request = j.pending[id] ?? j.follow?.[id]?.request ?? this.doubtful(j, m)
        if (request && this.matches(m, request)) out.push(this.accept(j, id, request, m))
        else {
          j.held.push({ mail: capMail(m), at: this.now() })
          this.log(`answer that matches no question yet: ${m.messageId} from ${m.bot} for ${m.requestId}`)
        }
      }
      if (j.seen.length > SEEN_MAX) j.seen = j.seen.slice(-SEEN_MAX)
      this.pruneHeld(j)
      return out
    }, false)
    if (this.dead) return
    this.tell(accepted)
    this.events.changed()
  }

  private tell(accepted: [string, StoredAnswer][]): void {
    if (accepted.length) this.armFollow()
    if (!this.dead) for (const [bot, answer] of accepted) this.events.answer(bot, answer)
  }

  /** An answer to no question known here is for the send whose outcome was never known. */
  private doubtful(j: Journal, m: Mail): PendingRequest | undefined {
    return m.requestId ? j.unsure?.find((u) => !this.sending.has(u.id) && this.matches(m, u.request))?.request : undefined
  }

  private adoptHeld(j: Journal): [string, StoredAnswer][] {
    const out: [string, StoredAnswer][] = []
    j.held = j.held.filter(({ mail }) => {
      const request = this.doubtful(j, mail)
      if (request) out.push(this.accept(j, mail.requestId!, request, mail))
      return !request
    })
    return out
  }

  private matches(m: Mail, request: PendingRequest): boolean {
    if (!sameBot(m.bot, request.remote?.name ?? request.bot) && !(request.remote && m.bot === request.remote.id)) return false
    if (request.chatId && m.chatId !== request.chatId) return false
    return true
  }

  private accept(j: Journal, id: string, request: PendingRequest, m: Mail): [string, StoredAnswer] {
    delete j.pending[id]
    const answers = (j.follow?.[id]?.answers ?? 0) + 1
    j.follow = { ...j.follow, [id]: { request, at: this.now(), answers } }
    if (answers >= FOLLOW_MAX) delete j.follow[id]
    const asked = clearLang(request.body ?? '')
    const answer: StoredAnswer = { text: m.text.slice(0, MAX_TEXT), subject: m.subject, at: this.now(), messageId: m.messageId, ...(asked ? { asked } : {}) }
    j.answers[request.bot] = answer
    // A question sent to a new dedicated chat tells us that chat's id.
    if (request.chatMode === 'dedicated' && !request.chatId && m.chatId) j.chats[request.bot] = m.chatId
    return [request.bot, answer]
  }

  /** Accepts a held answer to a question that has just been registered. */
  private reconcileHeld(j: Journal, id: string): [string, StoredAnswer][] {
    const request = j.pending[id]
    const at = j.held.findIndex((h) => h.mail.requestId === id && this.matches(h.mail, request))
    if (at < 0) return []
    const [held] = j.held.splice(at, 1)
    return [this.accept(j, id, request, held.mail)]
  }

  /** Keeps held answers younger than HOLD_MS, at most HOLD_MAX (the newest). */
  private pruneHeld(j: Journal): void {
    const now = this.now()
    j.held = j.held.filter((h) => now - h.at < HOLD_MS).slice(-HOLD_MAX)
  }

  /** Gives up the questions `ids` with `reason`. */
  private async expire(ids: string[], reason: string | ((p: PendingRequest) => string), quiet = false): Promise<void> {
    if (!ids.length) return
    const gone = await this.commit((j) => {
      const out: PendingRequest[] = []
      for (const id of ids) {
        if (j.pending[id]) out.push(j.pending[id])
        delete j.pending[id]
      }
      return out
    }, true)
    for (const p of gone) this.events.expired(p.bot, typeof reason === 'string' ? reason : reason(p), quiet)
  }

  /** Gives up questions past the deadline and forgets held answers past theirs. */
  private async expireOld(): Promise<void> {
    const now = this.now()
    const late = Object.entries(this.j.pending).filter(([, p]) => now - p.at >= ANSWER_TIMEOUT_MS).map(([id]) => id)
    await this.expire(late, (p) => t(this.lang(), 'err.noAnswer', { bot: p.remote?.name ?? p.bot, minutes: String(Math.round(ANSWER_TIMEOUT_MS / 60_000)) }), true)
    if (this.j.held.some((h) => now - h.at >= HOLD_MS)) await this.commit((j) => this.pruneHeld(j), true)
    if (late.length) this.events.changed()
  }

  // ------------------------------------------------------------------ chats

  /** Forgets a dedicated chat the CLI no longer lists (or lists as closed, or as a Home Chat). */
  async dropChat(bot: string): Promise<void> {
    if (!(bot in this.j.chats)) return
    await this.commit((j) => void delete j.chats[bot], true)
  }
}
