import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import { PassThrough } from 'node:stream'
import { test } from 'node:test'
import {
  CliError,
  cliEnv,
  createRunner,
  OrcaCli,
  parseEnvelope,
  parseMail,
  resolveOrcaCli,
  type RunOptions,
  type RunResult
} from '../../src/bots.ts'

/** A sample from test/fixtures (live from Orca 1.4.282 unless its `note` says synthetic). */
const live = (name: string): RunResult => {
  const j = JSON.parse(readFileSync(new URL(`../fixtures/${name}.json`, import.meta.url), 'utf8'))
  return { code: j.code, stdout: j.stdout, stderr: j.stderr }
}
const ok = (result: unknown): RunResult => ({ code: 0, stdout: JSON.stringify({ ok: true, result }), stderr: '' })
const fail = (code: string, message = code): RunResult => ({ code: 1, stdout: JSON.stringify({ ok: false, error: { code, message } }), stderr: '' })
const MAILBOX = 'term_aaaaaaaa-0000-4000-8000-000000000001'

type Call = { args: string[]; options: RunOptions }
function fakeRunner(script: (args: string[]) => RunResult | Promise<RunResult>) {
  const calls: Call[] = []
  const run = async (args: string[], options: RunOptions) => {
    calls.push({ args, options })
    return script(args)
  }
  return { run, calls }
}

test('resolves the CLI: ORCA_CLI_COMMAND, then the orca.exe Orca installs, then orca', () => {
  assert.equal(resolveOrcaCli({ ORCA_CLI_COMMAND: 'C:\\o\\orca.exe' }, () => false), 'C:\\o\\orca.exe')
  const exe = 'C:\\L\\Programs\\orca\\resources\\bin\\orca.exe'
  assert.equal(resolveOrcaCli({ ORCA_CLI_COMMAND: 'C:\\o\\orca.cmd', LOCALAPPDATA: 'C:\\L' }, (f) => f === exe), exe)
  assert.equal(resolveOrcaCli({ LOCALAPPDATA: 'C:\\L' }, () => false), 'orca')
})

test('A: the CLI child env drops routing to other panes and servers (local only)', () => {
  const env = cliEnv({ PATH: 'p', ORCA_TERMINAL_HANDLE: 't', ORCA_ENVIRONMENT: 'server', ORCA_PAIRING_CODE: 'orca://pair?x', Orca_Environment: 'x', ORCA_CLI_COMMAND: 'c' })
  assert.deepEqual(env, { PATH: 'p', ORCA_CLI_COMMAND: 'c' })
})

test('lists bots tolerantly', async () => {
  const { run, calls } = fakeRunner(() =>
    ok({ bots: [{ id: 'b1', name: 'Orion', paused: false, specialty: 'Design' }, { id: 'b2', name: 'Sleepy', paused: true }, { name: '' }, 'junk'] })
  )
  assert.deepEqual(await new OrcaCli({ run }).listBots(), [
    { name: 'Orion', id: 'b1', paused: false, specialty: 'Design' },
    { name: 'Sleepy', id: 'b2', paused: true, specialty: '' }
  ])
  assert.deepEqual(calls[0].args, ['bot', 'list', '--json'])
})

test('lists the sessions agent list names, on this computer or on a server', async () => {
  const { run, calls } = fakeRunner(() => ok({ agents: [{ orcaSessionId: 'c-1', kind: 'chat' }, { kind: 'terminal' }, 'junk'], truncated: false }))
  const cli = new OrcaCli({ run })
  assert.deepEqual(await cli.listAgentIds(), ['c-1'])
  await cli.listAgentIds('studio')
  assert.deepEqual(calls.map((c) => c.args), [['agent', 'list', '--json'], ['agent', 'list', '--environment', 'studio', '--json']])
  await assert.rejects(new OrcaCli({ run: fakeRunner(() => ok({})).run }).listAgentIds(), { code: 'bad_output' })
})

test('mailbox commands: create in a resolved workspace, send with --from and stdin, peek and consume', async () => {
  const { run, calls } = fakeRunner((args) => {
    if (args[0] === 'terminal') return live('termcreate')
    if (args[1] === 'send') return live('send1')
    return live('check2')
  })
  const cli = new OrcaCli({ run, worktree: async () => 'id:repo::C:/src/app' })
  assert.equal(await cli.createMailbox(), MAILBOX)
  assert.deepEqual(calls[0].args, ['terminal', 'create', '--worktree', 'id:repo::C:/src/app', '--title', 'Walkie Talkie for Orca', '--shell', 'cmd.exe', '--json'])
  assert.equal(await cli.send({ from: MAILBOX, bot: 'Orion', subject: 'Walkie', body: 'Hola Orion', chat: 'new' }), 'msg_000000000001')
  assert.deepEqual(calls[1].args, [
    'orchestration', 'send', '--to', 'bot:Orion', '--type', 'question', '--subject', 'Walkie',
    '--body-file', '-', '--from', MAILBOX, '--chat', 'new', '--json'
  ])
  assert.equal(calls[1].options.input, 'Hola Orion')
  assert.equal((await cli.peek(MAILBOX, 1000)).length, 1)
  assert.deepEqual(calls[2].args, ['orchestration', 'check', '--terminal', MAILBOX, '--peek', '--wait', '--timeout-ms', '1000', '--json'])
  assert.equal(calls[2].options.timeoutMs, 31_000)
  await cli.consume(MAILBOX)
  assert.deepEqual(calls[3].args, ['orchestration', 'check', '--terminal', MAILBOX, '--json'])
  await assert.rejects(new OrcaCli({ run, worktree: async () => null }).createMailbox(), (e: CliError) => e.code === 'no_workspace')
})

test('close: closed, gone on terminal_handle_stale (live code), other errors thrown', async () => {
  const cli = (r: RunResult) => new OrcaCli({ run: fakeRunner(() => r).run })
  assert.equal(await cli(live('termclose')).closeMailbox(MAILBOX), 'closed')
  assert.equal(await cli(fail('terminal_handle_stale')).closeMailbox(MAILBOX), 'gone')
  await assert.rejects(cli(fail('timeout')).closeMailbox(MAILBOX), (e: CliError) => e.code === 'timeout')
})

test('#7 parses the live answer: requestId, bot, chat and the full Markdown body', () => {
  const [a] = parseMail(parseEnvelope(live('check2'), 'check'))
  assert.deepEqual({ ...a, text: a.text.slice(0, 30) }, {
    messageId: 'msg_000000000002',
    isAnswer: true,
    requestId: 'msg_000000000003',
    bot: 'Orion',
    chatId: 'aaaaaaaa-0000-4000-8000-000000000002',
    subject: 'Re: Walkie test 2',
    text: '- **Pick one idea first:** a s'
  })
  assert.deepEqual(parseMail(parseEnvelope(live('check3'), 'check')), [])
})

test('#7 a wrong-bot answer keeps its real sender; a status without botAnswer is not an answer', () => {
  const [wrong] = parseMail(parseEnvelope(live('check-wrong-bot'), 'check'))
  assert.equal(wrong.isAnswer, true)
  assert.equal(wrong.bot, 'Atlas')
  assert.equal(wrong.requestId, 'msg_000000000001')
  const [note] = parseMail(parseEnvelope(live('check-not-answer'), 'check'))
  assert.equal(note.isAnswer, false)
  assert.equal(note.bot, null)
  // A thread id alone (older mail shape) never makes an answer.
  const [old] = parseMail({ messages: [{ id: 'm', from_handle: 'run:r', subject: 'Re: x', body: 'hola', thread_id: 'q1', payload: '{"botRequest":{"from":"Sage"}}' }] })
  assert.equal(old.isAnswer, false)
  assert.equal(old.requestId, null)
})

test('errors: { ok: false } becomes a CliError; garbage output names the command', () => {
  assert.throws(() => parseEnvelope(live('probe-send'), 'send'), (e: CliError) => e.code === 'no_active_sender_terminal')
  assert.throws(
    () => parseEnvelope({ code: 1, stdout: 'boom', stderr: 'error: x\n' }, 'bot list'),
    (e: CliError) => e.code === 'bad_output' && /bot list.*error: x/.test(e.message)
  )
  assert.deepEqual(parseEnvelope({ code: 0, stdout: 'warning\n{"ok":true,"result":{"a":1}}\n', stderr: '' }, 'x'), { a: 1 })
})

test('finds this plugin key and opens its panel', async () => {
  const { run, calls } = fakeRunner((args) =>
    args[1] === 'list' ? ok({ plugins: [{ key: 'acme.other', status: 'running' }, { pluginKey: 'local.walkie', status: 'running' }] }) : ok({})
  )
  const cli = new OrcaCli({ run })
  assert.equal(await cli.findPluginKey('walkie'), 'local.walkie')
  await cli.openPanel('local.walkie', 'walkie')
  assert.deepEqual(calls[1].args, ['plugin', 'open', 'local.walkie', '--panel', 'walkie', '--json'])
})

// createRunner over a fake spawn: argument array, no shell, stdin body, timeout kill.
class FakeChild extends EventEmitter {
  stdin = new PassThrough()
  stdout = new PassThrough()
  stderr = new PassThrough()
  killed = false
  input = ''
  constructor() {
    super()
    this.stdin.on('data', (d) => (this.input += d))
  }
  kill() {
    this.killed = true
    queueMicrotask(() => this.emit('close', null))
    return true
  }
}
function fakeSpawn(behave: (child: FakeChild) => void) {
  const spawned: { command: string; args: string[]; options: Record<string, unknown>; child: FakeChild }[] = []
  const spawnFn = ((command: string, args: string[], options: Record<string, unknown>) => {
    const child = new FakeChild()
    spawned.push({ command, args, options, child })
    queueMicrotask(() => behave(child))
    return child
  }) as never
  return { spawnFn, spawned }
}

test('createRunner: no shell, args as an array, body on stdin, local-only env', async () => {
  process.env.ORCA_ENVIRONMENT = 'elsewhere'
  try {
    const { spawnFn, spawned } = fakeSpawn((child) => {
      child.stdin.on('finish', () => {
        child.stdout.end('{"ok":true,"result":{"messageId":"msg_1"}}\n')
        child.stderr.end('{"_keepalive":true}\n')
        setImmediate(() => child.emit('close', 0))
      })
    })
    const run = createRunner('C:\\orca.exe', spawnFn)
    const subject = 'a "quoted" & piped | subject'
    const result = await run(['orchestration', 'send', '--subject', subject], { input: 'cuerpo ñ', timeoutMs: 5000 })
    assert.equal(result.code, 0)
    assert.match(result.stdout, /msg_1/)
    assert.deepEqual(spawned[0].args, ['orchestration', 'send', '--subject', subject])
    assert.equal(spawned[0].options.shell, false)
    assert.equal((spawned[0].options.env as Record<string, string>).ORCA_ENVIRONMENT, undefined)
    assert.equal(spawned[0].child.input, 'cuerpo ñ')
  } finally {
    delete process.env.ORCA_ENVIRONMENT
  }
})

test('createRunner: kills the process on timeout and on abort', async () => {
  const { spawnFn, spawned } = fakeSpawn(() => {})
  const run = createRunner('orca', spawnFn)
  await assert.rejects(run(['orchestration', 'check'], { timeoutMs: 20 }), (e: CliError) => e.code === 'timeout')
  assert.equal(spawned[0].child.killed, true)
  const controller = new AbortController()
  const pending = run(['orchestration', 'check'], { timeoutMs: 10_000, signal: controller.signal })
  await new Promise((r) => setImmediate(r))
  controller.abort()
  await assert.rejects(pending, (e: CliError) => e.code === 'cancelled')
  assert.equal(spawned[1].child.killed, true)
})
