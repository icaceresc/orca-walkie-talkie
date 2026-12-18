// Shared fakes for the unit tests: an `orca` CLI the test drives step by step, and storage.
import { OrcaCli, type Ask, type Bot, type Chat, type ChatRead, type Mail, type TurnWait } from '../../src/bots.ts'
import { FakeChats, homeOf } from './chats.ts'

export class FakeCliError extends Error {
  code: string
  constructor(code: string, message = code) {
    super(message)
    this.code = code
  }
}

type Gate = { promise: Promise<void>; open(): void }
export function gate(): Gate {
  let open!: () => void
  const promise = new Promise<void>((resolve) => (open = resolve))
  return { promise, open }
}

/** A bot's answer as `check` returns it (live shape: payload.requestId + payload.botAnswer). */
export function answerMail(requestId: string, bot: string, text: string, options: { chatId?: string; id?: string } = {}): Mail {
  return {
    messageId: options.id ?? `ans_${requestId}_${bot}`,
    isAnswer: true,
    requestId,
    bot,
    chatId: options.chatId ?? 'home-chat',
    subject: 'Re: question',
    text
  }
}

/** Mail that is not a bot answer (a status note on the same thread). */
export function noteMail(requestId: string, id = `note_${requestId}`): Mail {
  return { messageId: id, isAnswer: false, requestId, bot: null, chatId: null, subject: 'FYI', text: 'not an answer' }
}

export const BOTS: Bot[] = [
  { name: 'Orion', id: '1', paused: false, specialty: 'Ayuda con recetas de cocina' },
  { name: 'Sleepy', id: '2', paused: true, specialty: 'Paused' },
  { name: 'Atlas', id: '3', paused: false, specialty: 'Travel planner for my owner' }
]

/** A fake CLI: every call is logged; mail is delivered by the test; failures are scripted. */
export function fakeCli() {
  const log: string[] = []
  let handles = 0
  let sends = 0
  const unread = new Map<string, Mail[]>()
  const wakers = new Set<() => void>()
  const sent: { from: string; bot: string; subject: string; body: string; chat?: string; id: string }[] = []
  /** The id each send went out under. */
  const requests: (string | undefined)[] = []
  const chats = new FakeChats()
  const direct = new OrcaCli({ run: async (args, options) => chats.run(args, options)! })
  const cli = {
    sendGate: null as Gate | null,
    sendErrors: [] as FakeCliError[],
    createErrors: [] as FakeCliError[],
    closeGate: null as Gate | null,
    closeResults: [] as ('closed' | 'gone' | FakeCliError)[],
    peekErrors: [] as FakeCliError[],
    consumeErrors: [] as FakeCliError[],
    consumeGate: null as Gate | null,
    chats: {} as Record<string, Chat[]>,
    chatsError: null as FakeCliError | null,
    /** The open questions of each bot (what `bot item list --status needs-you` would give). */
    asks: {} as Record<string, Ask[]>,
    asksError: null as FakeCliError | null,
    async listAsks(bot: string): Promise<Ask[]> {
      log.push(`bot asks ${bot}`)
      if (cli.asksError) throw cli.asksError
      return structuredClone(cli.asks[bot] ?? [])
    },
    async listBots(): Promise<Bot[]> {
      log.push('bot list')
      return BOTS
    },
    /** The sessions `agent list` names; null: every chat above has a tab. */
    agents: null as string[] | null,
    agentsError: null as FakeCliError | null,
    async listAgentIds(): Promise<string[]> {
      log.push('agent list')
      if (cli.agentsError) throw cli.agentsError
      return cli.agents ?? Object.values(cli.chats).flat().map((c) => c.id)
    },
    async listChats(bot: string): Promise<Chat[]> {
      log.push(`bot chats ${bot}`)
      if (cli.chatsError) throw cli.chatsError
      return cli.chats[bot] ?? [homeOf(bot)]
    },
    /** A message straight to a chat; it counts as `sent`, like the mailed ones. */
    async sendToChat(chat: string, body: string, options: { on?: string; request?: string } = {}): Promise<string> {
      requests.push(options.request)
      const bot = chat.replace('home-', '')
      log.push(`send ${bot} direct`)
      if (cli.sendGate) await cli.sendGate.promise
      const error = cli.sendErrors.shift()
      if (error) throw error
      const id = await direct.sendToChat(chat, body, options)
      sent.push({ from: '', bot, subject: '', body, chat, id })
      return id
    },
    waitTurn: (request: string, seconds: number, on?: string, signal?: AbortSignal): Promise<TurnWait> => direct.waitTurn(request, seconds, on, signal),
    readChat: (chat: string, limit: number): Promise<ChatRead> => direct.readChat(chat, limit),
    async createMailbox(): Promise<string> {
      log.push('create')
      const error = cli.createErrors.shift()
      if (error) throw error
      return `term_${++handles}`
    },
    async closeMailbox(handle: string): Promise<'closed' | 'gone'> {
      log.push(`close ${handle}`)
      if (cli.closeGate) await cli.closeGate.promise
      const result = cli.closeResults.shift() ?? 'closed'
      if (result instanceof Error) throw result
      return result
    },
    async send(request: { from: string; bot: string; subject: string; body: string; chat?: string; request?: string }): Promise<string> {
      requests.push(request.request)
      log.push(`send ${request.bot} from ${request.from}${request.chat ? ` chat ${request.chat}` : ''}`)
      const id = `msg_${++sends}`
      if (cli.sendGate) await cli.sendGate.promise
      const error = cli.sendErrors.shift()
      if (error) throw error
      const { request: _, ...message } = request
      sent.push({ ...message, id })
      return id
    },
    async peek(handle: string, _waitMs: number, signal?: AbortSignal): Promise<Mail[]> {
      log.push(`peek ${handle}`)
      const error = cli.peekErrors.shift()
      if (error) throw error
      for (;;) {
        const mail = unread.get(handle) ?? []
        if (mail.length) return [...mail]
        if (signal?.aborted) return []
        await new Promise<void>((resolve) => {
          const wake = () => {
            wakers.delete(wake)
            signal?.removeEventListener('abort', wake)
            resolve()
          }
          wakers.add(wake)
          signal?.addEventListener('abort', wake, { once: true })
        })
        if (signal?.aborted) return []
        if (!(unread.get(handle) ?? []).length) return [] // a wait that timed out
      }
    },
    async consume(handle: string): Promise<Mail[]> {
      log.push(`consume ${handle}`)
      if (cli.consumeGate) await cli.consumeGate.promise
      const error = cli.consumeErrors.shift()
      if (error) throw error
      const mail = unread.get(handle) ?? []
      unread.set(handle, [])
      return mail
    }
  }
  return {
    cli,
    /** The bots' chats, where the test writes their answers. */
    chats,
    log,
    sent,
    requests,
    /** Puts mail in a mailbox and wakes waiting peeks. */
    deliver(handle: string, ...mail: Mail[]) {
      unread.set(handle, [...(unread.get(handle) ?? []), ...mail])
      for (const wake of [...wakers]) wake()
    },
    /** Ends waiting peeks with nothing (their timeout). */
    timeout() {
      for (const wake of [...wakers]) wake()
    },
    unread: (handle: string) => unread.get(handle) ?? [],
    count: (prefix: string) => log.filter((l) => l.startsWith(prefix)).length
  }
}

/** In-memory storage that records every write; reads and writes can be made to fail. */
export function fakeStore(initial: Record<string, unknown> = {}) {
  const data: Record<string, unknown> = structuredClone(initial)
  const writes: { key: string; value: unknown }[] = []
  const f = {
    data,
    writes,
    /** Errors thrown by the next reads / writes, in order. */
    readErrors: [] as Error[],
    writeErrors: [] as Error[],
    store: {
      get: async (key: string) => {
        const error = f.readErrors.shift()
        if (error) throw error
        return key in data ? structuredClone(data[key]) : null
      },
      set: async (key: string, value: unknown) => {
        const error = f.writeErrors.shift()
        if (error) throw error
        writes.push({ key, value: structuredClone(value) })
        data[key] = structuredClone(value)
      }
    }
  }
  return f
}

/** Timers the test fires by hand. */
export function fakeTimers() {
  const timers: { fn: () => void; ms: number }[] = []
  return {
    timers,
    setTimer: (fn: () => void, ms: number) => {
      const t = { fn, ms }
      timers.push(t)
      return { cancel: () => void (timers.includes(t) && timers.splice(timers.indexOf(t), 1)) }
    },
    fire(ms: number) {
      // A long wait counts from a moment already past, so it may be a few ms short.
      const slack = ms >= 10 * 60_000 ? 1_000 : 0
      const due = timers.filter((t) => t.ms <= ms && t.ms >= ms - slack)
      for (const t of due) {
        timers.splice(timers.indexOf(t), 1)
        t.fn()
      }
      return due.length
    }
  }
}

/** Lets queued promise chains run. */
export async function tick(n = 20): Promise<void> {
  for (let i = 0; i < n; i++) await new Promise((r) => setImmediate(r))
}

export const instantSleep = async () => {}
