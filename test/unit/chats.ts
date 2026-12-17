// The chats of a made-up Orca, with the answers of `orca agent send`, `agent wait` and `agent read`
// in the shape the real ones have (read on Orca 1.4.311 and 1.4.312). The tests write what the bot says.
import type { RunOptions, RunResult } from '../../src/bots.ts'

type Entry = { kind: 'message'; role: 'user' | 'assistant'; text: string } | { kind: 'tool'; name: string; state: string }
/** `gone`: why Orca cannot follow it any more. */
type Receipt = { chat: string; text: string; status: 'queued' | 'running' | 'done' | 'refused' | 'gone'; outcome: string; delivery: string; turn?: 'shared'; gone?: { status: 'fenced' | 'unproven'; reason: string } }

const ok = (result: unknown, code = 0): RunResult => ({ code, stdout: JSON.stringify({ ok: true, result }), stderr: '' })
const error = (code: string, message: string, data?: unknown): RunResult => ({ code: 1, stdout: JSON.stringify({ ok: false, error: { code, message, ...(data ? { data } : {}) } }), stderr: '' })
const flag = (args: string[], name: string) => (args.includes(name) ? args[args.indexOf(name) + 1] : null)

export class FakeChats {
  readonly entries: Record<string, Entry[]> = {}
  readonly working = new Set<string>()
  readonly receipts = new Map<string, Receipt>()
  private wakers = new Set<() => void>()
  private n = 0

  /** A message gets in as the person's; its request id. */
  accept(chat: string, text: string): string {
    const id = `req_${++this.n}`
    const busy = this.working.has(chat)
    // A busy chat keeps it in a queue that `agent read` does not show.
    this.receipts.set(id, { chat, text, status: 'queued', outcome: 'success', delivery: busy ? 'admitted_queued' : 'admitted_submitted' })
    if (!busy) this.next(chat)
    return id
  }

  /** The person writes by hand in the chat; with `now` it goes into the turn that is running. */
  type(chat: string, text: string, now = false): void {
    if (now) (this.entries[chat] ??= []).push({ kind: 'message', role: 'user', text })
    else this.accept(chat, text)
  }

  /** The queued messages of a chat go into the turn that is running: Orca answers them together. */
  join(chat: string): void {
    for (const r of this.receipts.values()) {
      if (r.chat !== chat || r.status !== 'queued') continue
      Object.assign(r, { status: 'running', turn: 'shared' })
      this.entries[chat].push({ kind: 'message', role: 'user', text: r.text })
    }
  }

  /** The bot writes in the middle of its turn. */
  partial(chat: string, text: string): void {
    ;(this.entries[chat] ??= []).push({ kind: 'message', role: 'assistant', text })
  }

  /** Orca loses track of the messages of a chat: its conversation was replaced, or they were taken out of the queue. */
  lose(chat: string, gone: NonNullable<Receipt['gone']>): void {
    for (const r of this.receipts.values()) if (r.chat === chat && (r.status === 'queued' || r.status === 'running')) Object.assign(r, { status: 'gone', gone })
    if (gone.status === 'fenced') {
      this.entries[chat] = []
      this.working.delete(chat)
    }
    for (const wake of [...this.wakers]) wake()
  }

  private next(chat: string): void {
    const r = [...this.receipts.values()].find((x) => x.chat === chat && x.status === 'queued')
    if (!r) return
    r.status = 'running'
    this.working.add(chat)
    ;(this.entries[chat] ??= []).push({ kind: 'message', role: 'user', text: r.text })
  }

  /** The bot writes `texts` in `chat` and its turns there end. */
  say(chat: string, ...texts: string[]): void {
    for (const text of texts) (this.entries[chat] ??= []).push({ kind: 'tool', name: 'Bash', state: 'completed' }, { kind: 'message', role: 'assistant', text })
    this.end(chat)
  }

  end(chat: string, outcome = 'success', status: 'done' | 'refused' = 'done'): void {
    this.working.delete(chat)
    for (const r of this.receipts.values()) if (r.chat === chat && r.status === 'running') Object.assign(r, { status, outcome })
    this.next(chat)
    for (const wake of [...this.wakers]) wake()
  }

  wait(id: string, signal?: AbortSignal): Promise<Record<string, unknown>> {
    const told = () => {
      const r = this.receipts.get(id)
      if (!r) return { requestId: id, status: 'unproven', reason: 'receipt_unavailable' }
      if (r.status === 'running' || r.status === 'queued') return null
      return { requestId: id, orcaSessionId: r.chat, ...(r.gone ?? (r.status === 'done' ? { status: 'done', turn: r.turn ?? 'own', outcome: r.outcome } : { status: 'refused', reason: 'rejected_before_turn' })) }
    }
    return new Promise((resolve) => {
      const look = () => {
        const now = signal?.aborted ? {} : told()
        if (!now) return
        this.wakers.delete(look)
        resolve(now)
      }
      this.wakers.add(look)
      signal?.addEventListener('abort', look, { once: true })
      look()
    })
  }

  read(chat: string, limit: number) {
    const all = this.entries[chat] ?? []
    const last = all.at(-1)
    // It says `done` only when the last thing there is the bot's answer; a turn that failed has no state.
    const state = this.working.has(chat) ? 'working' : last?.kind === 'message' && last.role === 'assistant' ? 'done' : null
    return { orcaSessionId: chat, kind: 'chat', agent: 'claude', source: 'chat', entries: all.slice(-limit), limited: all.length > limit, ...(state ? { state } : {}) }
  }

  /** What the CLI prints for `args`; undefined: it is not one of these commands. */
  run(args: string[], options: Partial<RunOptions> = {}): RunResult | Promise<RunResult> | undefined {
    if (args[0] !== 'agent') return undefined
    const id = args[2] ?? ''
    const chat = id.replace('orca_session_id:', '')
    if (args[1] === 'send') {
      const again = flag(args, '--retry-request')
      if (again && !this.receipts.has(again)) return error('retry_not_replayable', `Mutation request ${again} has no receipt to replay; it may already have taken effect, so it was not run again.`, { requestId: again, reason: 'receipt_absent', effectsApplied: false })
      const request = again ?? this.accept(chat, args[3].startsWith('--text=') ? args[3].slice(7) : args[3])
      return ok({ status: 'accepted', receipt: { v: 1, kind: 'chat', orcaSessionId: chat, requestId: request, delivery: this.receipts.get(request)!.delivery }, ...(again ? { replayed: true } : {}) })
    }
    if (args[1] === 'wait') return this.wait(id, options.signal).then((r) => ok(r, r.status === 'done' ? 0 : 1))
    if (args[1] === 'read') return ok(this.read(chat, Number(flag(args, '--limit') ?? 20)))
    return undefined
  }
}

/** The main chat of a bot, as `bot chats` lists it. */
export const homeOf = (bot: string) => ({ id: `home-${bot}`, title: 'Home', lastActivityAt: 1, home: true, closed: false })
