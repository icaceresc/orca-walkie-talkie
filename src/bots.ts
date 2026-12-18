/**
 * The only place that runs the `orca` CLI. Orca's plugin API has no bot or mail methods, so the
 * worker drives the CLI with argument arrays (never a shell), `--json` and a timeout. This module
 * keeps no state: the mailbox's lifecycle and journal belong to src/mailbox.ts.
 *
 * Live contract (verified on Orca 1.4.282 from an environment like a plugin worker's):
 * - Every `orca orchestration` command needs a sender terminal (`no_active_sender_terminal`
 *   otherwise). The mailbox is a terminal this plugin opens itself (`terminal create`), named with
 *   `--from` to send and `--terminal` to check.
 * - `send` answers `{ messageId }`; the bot's answer arrives in the mailbox as a message whose
 *   `payload.requestId` is that `messageId`, `payload.botAnswer.from` the bot's name and `from`
 *   `orca_session_id:<chat id>`. Mail that reaches a closed mailbox is lost.
 * - `terminal close` of a handle that no longer exists fails with `terminal_handle_stale`;
 *   `check` on such a handle answers an empty batch.
 * - A chat takes messages of the person (checked on 1.4.311 and 1.4.312): `agent send` answers
 *   `receipt.requestId`, `agent wait` with it a `status` (done, also with `turn: shared`; timed_out,
 *   unproven, fenced, refused; it exits with an error code for all but done), and `agent read` the
 *   newest entries, cut by number and by size, without the messages still in the queue.
 * - `check --peek` returns unread mail without marking it; a plain `check` marks its batch handled.
 */
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import path from 'node:path'

export type RunResult = { code: number | null; stdout: string; stderr: string }
export type RunOptions = { input?: string; timeoutMs: number; signal?: AbortSignal }
/** Runs `orca <args>`; injectable so tests never touch the real CLI. */
export type Runner = (args: string[], options: RunOptions) => Promise<RunResult>

export type Bot = {
  name: string
  id: string
  paused: boolean
  specialty: string
  /** The paired Orca server the bot lives on (its shown name, and what the CLI calls it); absent: this computer. */
  server?: { name: string; on: string }
  /** Its server does not answer now: kept as last known. */
  away?: boolean
}
/** What `bot list` gives: the bots, and the servers whose bots it left out because they do not answer now. */
export type BotList = Bot[] & { unreachable?: string[] }
/** Names a bot among all, two with the same name included: the name here, `name@server` for one on a server. */
export const botKey = (b: Pick<Bot, 'name' | 'server'>): string => (b.server ? `${b.name}@${b.server.on}` : b.name)
export type Mail = {
  messageId: string
  /** True only for a bot's answer (`payload.botAnswer`); other mail is never taken as one. */
  isAnswer: boolean
  /** The question's `messageId` this answers (`payload.requestId`). */
  requestId: string | null
  /** The answering bot (`payload.botAnswer.from`). */
  bot: string | null
  /** The chat it came from (`from: orca_session_id:<chat id>`). */
  chatId: string | null
  subject: string
  text: string
}
export type Chat = { id: string; title: string; lastActivityAt: number; home: boolean; closed: boolean }
/** An agent as `orca agent show` gives it; `terminal`: the handle of the terminal it runs in (null: a chat). */
export type AgentPlace = { state: string | null; terminal: string | null }
/** What a chat's agent said (`agent read`): the newest entries, oldest first, word for word. `limited`: there are older ones. `state`: of its latest turn. */
export type ChatEntry = { kind: string; role: string; text: string; /** A question or permission still open. */ pending?: boolean; /** Too big for Orca to give whole. */ shortened?: boolean }
export type ChatRead = { entries: ChatEntry[]; state: string | null; limited: boolean }
/** How the turn that took a message goes (`agent wait`): done (also one shared with another message), timed_out, unproven (`reason`), fenced or refused. */
export type TurnWait = { status: string; outcome: string | null; reason?: string }
/** One choice button of a "Needs you" question; `recommended` is the one the bot marked. */
export type AskOption = { label: string; recommended: boolean }
/** One question of a card; `multi`: Orca lets the owner pick several of its options in one reply. */
export type AskDecision = { question: string; options: AskOption[]; multi?: boolean }
/** What a bot asks its owner on an item set to "Needs you" (`orca bot item set --ask --option`). */
export type Ask = {
  bot: string
  /** The item number (per computer). */
  item: number
  title: string
  /** The question's event id: a new question has a new one. */
  eventId: string
  /** The chat the item belongs to: the answer goes there. */
  chatId: string | null
  /** The short context line the bot wrote above the question. */
  context: string
  decisions: AskDecision[]
}

export class CliError extends Error {
  code: string
  /** The request of a send whose outcome is not known: with it the same send is repeated, never sent twice. */
  requestId?: string
  constructor(code: string, message: string, requestId?: string) {
    super(message)
    this.code = code
    if (requestId) this.requestId = requestId
  }
}

/** Codes that say a mailbox terminal no longer exists. Never inferred from message text. */
export const DEAD_MAILBOX_CODES: ReadonlySet<string> = new Set(['no_active_sender_terminal', 'terminal_handle_stale', 'terminal_not_found'])

const DEFAULT_TIMEOUT_MS = 20_000
const MAILBOX_TITLE = 'Walkie Talkie for Orca'
/** Variables that would route the CLI to another pane's mailbox or another Orca server. v1 is local. */
const ROUTING_ENV = ['ORCA_TERMINAL_HANDLE', 'ORCA_ENVIRONMENT', 'ORCA_PAIRING_CODE']

/** `ORCA_CLI_COMMAND`, else Orca's own `orca.exe`, else `orca` on PATH. */
export function resolveOrcaCli(
  env: Record<string, string | undefined> = process.env,
  exists: (file: string) => boolean = existsSync
): string {
  const fromEnv = env.ORCA_CLI_COMMAND?.trim()
  // A .cmd or .bat needs a shell, which this module never uses.
  if (fromEnv && !/\.(cmd|bat)$/i.test(fromEnv)) return fromEnv
  if (env.LOCALAPPDATA) {
    const exe = path.win32.join(env.LOCALAPPDATA, 'Programs', 'orca', 'resources', 'bin', 'orca.exe')
    if (exists(exe)) return exe
  }
  return 'orca'
}

/** The child environment: this process's, without the routing variables. */
export function cliEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const out = { ...env }
  for (const key of Object.keys(out)) if (ROUTING_ENV.includes(key.toUpperCase())) delete out[key]
  return out
}

/** A Runner over `child_process.spawn`, no shell, stdout and stderr capped at 4 MiB. */
export function createRunner(command = resolveOrcaCli(), spawnFn: typeof spawn = spawn): Runner {
  return (args, { input, timeoutMs, signal }) =>
    new Promise((resolve, reject) => {
      const child = spawnFn(command, args, { shell: false, windowsHide: true, env: cliEnv(), stdio: ['pipe', 'pipe', 'pipe'] })
      const cap = 4 * 1024 * 1024
      let stdout = ''
      let stderr = ''
      let settled = false
      const finish = (error: Error | null, code: number | null = null) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
        if (error) reject(error)
        else resolve({ code, stdout, stderr })
      }
      const kill = () => {
        try {
          child.kill()
        } catch {}
      }
      const timer = setTimeout(() => {
        kill()
        finish(new CliError('timeout', `orca ${args.slice(0, 2).join(' ')} took longer than ${timeoutMs} ms`))
      }, timeoutMs)
      const onAbort = () => {
        kill()
        finish(new CliError('cancelled', 'cancelled'))
      }
      if (signal?.aborted) return onAbort()
      signal?.addEventListener('abort', onAbort, { once: true })
      child.stdout?.setEncoding('utf8')
      child.stderr?.setEncoding('utf8')
      child.stdout?.on('data', (d: string) => {
        if (stdout.length < cap) stdout += d
      })
      child.stderr?.on('data', (d: string) => {
        if (stderr.length < cap) stderr += d
      })
      child.on('error', (e) => finish(new CliError('spawn_failed', `could not run ${command}: ${e.message}`)))
      child.on('close', (code) => finish(null, code))
      child.stdin?.on('error', () => {})
      child.stdin?.end(input ?? '')
    })
}

// ---------------------------------------------------------------------------------------------
// Parsing: isolated, fed by the live samples in test/fixtures.

type Json = null | boolean | number | string | Json[] | { [key: string]: Json }
const isObject = (v: unknown): v is Record<string, Json> => !!v && typeof v === 'object' && !Array.isArray(v)
const str = (v: unknown): string | null => (typeof v === 'string' && v ? v : null)

/** The `result` of a `--json` answer, or a CliError from `{ ok: false, error }` or bad output. */
export function parseEnvelope(run: RunResult, what: string): Record<string, Json> {
  const json = lastJson(run.stdout)
  if (isObject(json)) {
    if (json.ok === false || isObject(json.error)) {
      const error = isObject(json.error) ? json.error : {}
      const data = isObject(error.data) ? error.data : {}
      throw new CliError(str(error.code) ?? 'action_failed', str(error.message) ?? `${what} failed`, str(data.orchestrationRequestId) ?? str(data.requestId) ?? undefined)
    }
    if (isObject(json.result)) return json.result
    return json
  }
  const detail = (run.stderr || run.stdout).trim().split('\n').pop() ?? ''
  throw new CliError('bad_output', `${what} gave no JSON (exit ${run.code})${detail ? `: ${detail.slice(0, 200)}` : ''}`)
}

/** The whole output as JSON, else its last line that parses. */
function lastJson(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {}
  for (const line of text.trim().split(/\r?\n/).reverse()) {
    try {
      return JSON.parse(line)
    } catch {}
  }
  return undefined
}

export function parseBots(result: Record<string, Json>): BotList {
  const list = Array.isArray(result.bots) ? result.bots : []
  const unreachable = (Array.isArray(result.unreachable) ? result.unreachable : []).filter(isObject).flatMap((s) => [str(s.name), str(s.on)].filter((n) => n !== null))
  const bots: BotList = list.filter(isObject).flatMap((b) => {
    const name = str(b.name)
    if (!name) return []
    const on = isObject(b.server) ? (str(b.server.on) ?? str(b.server.name)) : null
    const server = on && isObject(b.server) ? { name: str(b.server.name) ?? on, on } : null
    return [{ name, id: str(b.id) ?? name, paused: b.paused === true, specialty: str(b.specialty) ?? '', ...(server ? { server } : {}) }]
  })
  return unreachable.length ? Object.assign(bots, { unreachable }) : bots
}

export function parseTerminalHandle(result: Record<string, Json>): string {
  const terminal = isObject(result.terminal) ? result.terminal : result
  const handle = str(terminal.handle)
  if (!handle) throw new CliError('bad_output', 'terminal create gave no handle')
  return handle
}

export function parseMessageId(result: Record<string, Json>): string {
  const id = str(result.messageId)
  if (!id) throw new CliError('bad_output', 'send gave no messageId')
  return id
}

/** Every message in a `check` answer. Only `payload.botAnswer` mail counts as an answer. */
export function parseMail(result: Record<string, Json>): Mail[] {
  const list = Array.isArray(result.messages) ? result.messages : []
  return list.filter(isObject).flatMap((m) => {
    const messageId = str(m.id)
    if (!messageId) return []
    const p = isObject(m.payload) ? m.payload : {}
    const botAnswer = isObject(p.botAnswer) ? p.botAnswer : null
    const chat = /^orca_session_id:(.+)$/.exec(str(m.from) ?? '')
    return [{
      messageId,
      isAnswer: botAnswer !== null && !!str(botAnswer.from) && !!str(p.requestId),
      requestId: str(p.requestId),
      bot: botAnswer ? str(botAnswer.from) : null,
      chatId: chat ? chat[1] : null,
      subject: str(m.subject) ?? '',
      text: typeof m.body === 'string' ? m.body.replace(/^﻿/, '') : ''
    }]
  })
}

export function parseChats(result: Record<string, Json>): Chat[] {
  const list = Array.isArray(result.chats) ? result.chats : []
  return list.filter(isObject).flatMap((c) => {
    const id = str(c.id)
    if (!id) return []
    return [{
      id,
      title: str(c.title) ?? '',
      lastActivityAt: typeof c.lastActivityAt === 'number' ? c.lastActivityAt : 0,
      home: c.home === true,
      closed: c.closed === true
    }]
  })
}

/** The Orca session ids in an `agent list` answer. */
export function parseAgentIds(result: Record<string, Json>): string[] {
  if (!Array.isArray(result.agents)) throw new CliError('bad_output', 'agent list gave no agents')
  return result.agents.filter(isObject).flatMap((a) => str(a.orcaSessionId) ?? [])
}

export function parseChatRead(result: Record<string, Json>): ChatRead {
  const entries = (Array.isArray(result.entries) ? result.entries : []).filter(isObject).map((e) => ({ kind: str(e.kind) ?? '', role: str(e.role) ?? '', text: typeof e.text === 'string' ? e.text : '', ...(e.pending === true ? { pending: true } : {}), ...(e.shortened === true ? { shortened: true } : {}) }))
  return { entries, state: str(result.state), limited: result.limited === true }
}

export function parseRequestId(result: Record<string, Json>): string {
  const id = isObject(result.receipt) ? str(result.receipt.requestId) : null
  if (!id) throw new CliError('bad_output', 'agent send gave no requestId')
  return id
}

export function parseAgentPlace(result: Record<string, Json>): AgentPlace {
  const places = (Array.isArray(result.places) ? result.places : []).filter(isObject)
  const place = places.find((p) => p.state === 'working') ?? places[0] ?? {}
  // Only an agent that runs in a terminal has a handle; a chat has none.
  const terminal = (str(place.kind) ?? str(result.kind)) === 'terminal' ? Object.values(place).find((v) => typeof v === 'string' && v.startsWith('term_')) : null
  return { state: str(place.state), terminal: str(terminal) }
}

/** The questions in an `orca bot item list --status needs-you` answer (items without one are skipped). */
export function parseAsks(result: Record<string, Json>, bot: string): Ask[] {
  const items = Array.isArray(result.items) ? result.items : []
  return items.filter(isObject).flatMap((item) => {
    const question = isObject(item.question) ? item.question : null
    const eventId = question ? str(question.eventId) : null
    const number = typeof item.number === 'number' ? item.number : null
    if (!question || !eventId || number === null || item.status !== 'needs_you') return []
    const chat = isObject(item.chat) ? item.chat : null
    const decisions = (Array.isArray(question.decisions) ? question.decisions : []).filter(isObject).flatMap((d) => {
      const text = str(d.question)
      if (!text) return []
      const options = (Array.isArray(d.replies) ? d.replies : []).filter(isObject).flatMap((r) => {
        const label = str(r.label)
        return label ? [{ label, recommended: r.recommended === true }] : []
      })
      return [{ question: text, options, ...(d.multi === true || d.multiSelect === true ? { multi: true } : {}) }]
    })
    return [{
      bot,
      item: number,
      title: str(item.title) ?? '',
      eventId,
      chatId: chat ? str(chat.id) : null,
      context: str(question.gist) ?? '',
      decisions
    }]
  })
}

// ---------------------------------------------------------------------------------------------

/**
 * `bot`: a name, or an id with `on` (the paired server it lives on). `request`: a UUID for this
 * message; sending it again with the same one and the same content gives the first send's answer
 * instead of a second message (checked on Orca 1.4.311; other content is refused).
 */
export type SendRequest = { from: string; bot: string; on?: string; subject: string; body: string; chat?: string; request?: string }
/** Errors that do not say whether the message went out: Orca may have taken it. */
export const UNSURE_CODES: ReadonlySet<string> = new Set(['timeout', 'bad_output', 'runtime_timeout', 'runtime_unavailable', 'remote_runtime_unavailable', 'invalid_runtime_response', 'delivery_in_progress', 'operation_unknown'])

/** `agent send` gives up by itself after a minute, and then says under which request: it has to get to say it. */
const CHAT_SEND_TIMEOUT_MS = 70_000
/** A press of L2 or R2 waits for `agent list`; it answers in well under a second. */
const AGENT_LIST_TIMEOUT_MS = 8_000

const at = (server?: string): string[] => (server ? ['--environment', server] : [])

export type OrcaCliOptions = {
  run: Runner
  /**
   * The `--worktree` selector where the mailbox terminal opens, or a function that finds it
   * (null: no workspace). Not `active`: from a plugin worker that names the workspace holding
   * the worker's current directory, which is Orca's install folder.
   */
  worktree?: string | (() => Promise<string | null>)
}

/** The CLI commands Walkie Talkie for Orca uses, one method each, no state. */
export class OrcaCli {
  private readonly run: Runner
  private readonly worktree: string | (() => Promise<string | null>)

  constructor(options: OrcaCliOptions) {
    this.run = options.run
    this.worktree = options.worktree ?? 'active'
  }

  private async call(args: string[], what: string, options: Partial<RunOptions> = {}) {
    const run = await this.run([...args, '--json'], { timeoutMs: DEFAULT_TIMEOUT_MS, ...options })
    return parseEnvelope(run, what)
  }

  async listBots(): Promise<BotList> {
    return parseBots(await this.call(['bot', 'list'], 'bot list'))
  }

  /** `server` (here and below): the paired server to ask, with the bot's id; absent, this computer. */
  async listChats(bot: string, server?: string): Promise<Chat[]> {
    return parseChats(await this.call(['bot', 'chats', '--bot', bot, ...at(server)], 'bot chats'))
  }

  /** The chats and terminal agents Orca shows in its workspaces; a chat it has a tab for is one of them. */
  async listAgentIds(server?: string): Promise<string[]> {
    return parseAgentIds(await this.call(['agent', 'list', ...at(server)], 'agent list', { timeoutMs: AGENT_LIST_TIMEOUT_MS }))
  }

  /** The questions `bot` has put to its owner and nobody answered (items in "Needs you"). */
  async listAsks(bot: string, server?: string): Promise<Ask[]> {
    return parseAsks(await this.call(['bot', 'item', 'list', '--bot', bot, '--everyone', '--status', 'needs-you', ...at(server)], 'bot item list'), bot)
  }

  /** What the agent of a chat is doing, and where. */
  async agentPlace(chatId: string, server?: string): Promise<AgentPlace> {
    return parseAgentPlace(await this.call(['agent', 'show', `orca_session_id:${chatId}`, ...at(server)], 'agent show'))
  }

  /** Interrupts the turn of an agent that runs in a terminal. Orca has no command for a chat (`--interrupt` elsewhere only takes a worker's dispatch). */
  async interruptTerminal(handle: string, server?: string): Promise<void> {
    await this.call(['terminal', 'send', '--terminal', handle, '--interrupt', ...at(server)], 'terminal send --interrupt')
  }

  /** Puts `text` in the turn a chat agent is running (Orca has no stop for it: this only asks). */
  async steer(chatId: string, text: string, server?: string): Promise<void> {
    await this.call(['agent', 'send', `orca_session_id:${chatId}`, text, '--now', ...at(server)], 'agent send')
  }

  /**
   * Puts `text` in a chat as a message of the person (behind the turn it is in, if any) and answers
   * its request id. `request`: an earlier try's id; Orca only repeats that one, or refuses with
   * `retry_not_replayable` when it never got it.
   */
  async sendToChat(chatId: string, text: string, options: { on?: string; request?: string } = {}): Promise<string> {
    const args = ['agent', 'send', `orca_session_id:${chatId}`, ...(text.startsWith('--') ? [`--text=${text}`] : [text]), ...(options.request ? ['--retry-request', options.request] : []), ...at(options.on)]
    return parseRequestId(await this.call(args, 'agent send', { timeoutMs: CHAT_SEND_TIMEOUT_MS }))
  }

  /** Waits up to `seconds` (600 at most) for the turn that took a message to end. */
  async waitTurn(request: string, seconds: number, server?: string, signal?: AbortSignal): Promise<TurnWait> {
    const result = await this.call(['agent', 'wait', request, '--timeout', String(seconds), ...at(server)], 'agent wait', { timeoutMs: seconds * 1000 + 30_000, signal })
    const reason = str(result.reason)
    return { status: str(result.status) ?? 'unproven', outcome: str(result.outcome), ...(reason ? { reason } : {}) }
  }

  /** The newest `limit` entries (100 at most) of a chat. */
  async readChat(chatId: string, limit: number, server?: string): Promise<ChatRead> {
    return parseChatRead(await this.call(['agent', 'read', `orca_session_id:${chatId}`, '--limit', String(limit), ...at(server)], 'agent read'))
  }

  /** Opens a mailbox terminal and answers its handle. */
  async createMailbox(): Promise<string> {
    const worktree = typeof this.worktree === 'string' ? this.worktree : await this.worktree()
    if (!worktree) throw new CliError('no_workspace', 'open a workspace in Orca first: the reply mailbox opens there as a terminal tab')
    const result = await this.call(['terminal', 'create', '--worktree', worktree, '--title', MAILBOX_TITLE, '--shell', 'cmd.exe'], 'terminal create')
    return parseTerminalHandle(result)
  }

  /** Closes a mailbox terminal: `closed`, or `gone` when it no longer exists. Throws otherwise. */
  async closeMailbox(handle: string): Promise<'closed' | 'gone'> {
    try {
      await this.call(['terminal', 'close', '--terminal', handle], 'terminal close')
      return 'closed'
    } catch (error) {
      if ((error as CliError).code === 'terminal_handle_stale') return 'gone'
      throw error
    }
  }

  /** Mails a question to a bot from the mailbox `from`; answers its messageId. */
  async send(request: SendRequest): Promise<string> {
    const args = ['orchestration', 'send', '--to', `bot:${request.bot}`, '--type', 'question', '--subject', request.subject,
      '--body-file', '-', '--from', request.from]
    if (request.chat) args.push('--chat', request.chat)
    // This computer's Orca carries it, and the answer comes back to this mailbox.
    if (request.on) args.push('--on', request.on)
    if (request.request) args.push('--retry-request', request.request)
    return parseMessageId(await this.call(args, 'send', { input: request.body }))
  }

  /** Waits up to `waitMs` for unread mail and returns it without marking it handled. */
  async peek(handle: string, waitMs: number, signal?: AbortSignal): Promise<Mail[]> {
    const result = await this.call(
      ['orchestration', 'check', '--terminal', handle, '--peek', '--wait', '--timeout-ms', String(waitMs)],
      'check',
      { timeoutMs: waitMs + 30_000, signal }
    )
    return parseMail(result)
  }

  /** Marks the oldest unread batch handled and returns it. */
  async consume(handle: string): Promise<Mail[]> {
    return parseMail(await this.call(['orchestration', 'check', '--terminal', handle], 'check'))
  }

  /** Shows this plugin's panel in Orca's right sidebar (`orca plugin open`). */
  async openPanel(pluginKey: string, panel: string): Promise<void> {
    await this.call(['plugin', 'open', pluginKey, '--panel', panel], 'plugin open')
  }

  /** This plugin's key (`local.walkie` for a dev folder, `<owner>.walkie` installed). */
  async findPluginKey(id: string): Promise<string | null> {
    const result = await this.call(['plugin', 'list'], 'plugin list')
    const list = Array.isArray(result.plugins) ? result.plugins.filter(isObject) : []
    const mine = list
      .map((p) => ({ key: str(p.key) ?? str(p.pluginKey) ?? '', status: str(p.status) ?? '' }))
      .filter((p) => p.key === id || p.key.endsWith(`.${id}`))
    const live = mine.find((p) => p.status === 'running' || p.status === 'idle') ?? mine[0]
    return live?.key ?? null
  }
}
