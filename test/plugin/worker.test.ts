// The Orca adapter (src/worker.ts) over Orca's mock host (`orca plugin test`): commands, panel
// requests and posts, storage and settings. The CLI and the voice are fakes.
import { FakeChats, homeOf } from '../unit/chats.ts'
import { assert, hostError, mockHost, mountWorker as mountRaw, test } from 'orca/testing'
import { OrcaCli, type RunOptions, type RunResult } from '../../src/bots.ts'
import type { WalkieState, SendOutcome } from '../../src/protocol.ts'
import type { HotkeyPress } from '../../src/hotkey.ts'
import { createActivate, deactivate, findWorkspace, type WorkerDeps } from '../../src/worker.ts'
import type { PadPress } from '../../src/pad.ts'
import { statusLine } from '../../panel/phase.ts'

/** The worker is ready before the bot list is (it loads in the background): wait for the list, as a person would. */
const mount = async (...args: Parameters<typeof mountRaw>) => {
  const worker = await mountRaw(...args)
  for (let i = 0; i < 100; i++) {
    const state = (await worker.request('state.get')) as WalkieState
    if (state.bots.length) break
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  await new Promise((resolve) => setTimeout(resolve, 30)) // the first question read follows the list
  return worker
}

const ok = (result: unknown): RunResult => ({ code: 0, stdout: JSON.stringify({ ok: true, result }), stderr: '' })

type Extra = { items?: unknown[]; avatar?: WorkerDeps['avatar']; pad?: WorkerDeps['pad']; overlay?: WorkerDeps['overlay']; padLock?: WorkerDeps['padLock'] }
function setup(hotkey?: WorkerDeps['hotkey'], stt?: WorkerDeps['stt'], more: Extra | WorkerDeps['pad'] = {}) {
  const extra: Extra = typeof more === 'function' ? { pad: more } : more
  const calls: string[][] = []
  const chats = new FakeChats()
  const spoken: string[] = []
  const stops = { count: 0 }
  let sends = 0
  let sendGate: Promise<void> | null = null
  const run = async (args: string[], options: RunOptions): Promise<RunResult> => {
    calls.push(args)
    const verb = args.slice(0, 2).join(' ')
    if (verb === 'bot list') return ok({ bots: [{ name: 'Orion', specialty: 'Design' }, { name: 'Atlas', specialty: 'Finance butler' }] })
    if (verb === 'bot item') return ok({ items: extra.items ?? [] })
    if (verb === 'plugin list') return ok({ plugins: [{ key: 'local.walkie', status: 'running' }] })
    if (verb === 'plugin open') return ok({})
    if (verb === 'terminal create') return ok({ terminal: { handle: 'term_mail' } })
    if (verb === 'orchestration send') {
      if (sendGate) await sendGate
      return ok({ messageId: `msg_${++sends}` })
    }
    if (verb === 'bot chats') return ok({ chats: [homeOf(args[args.indexOf('--bot') + 1])] })
    if (verb === 'agent send' && sendGate) await sendGate
    if (verb === 'orchestration check') {
      return new Promise((resolve) => options.signal?.addEventListener('abort', () => resolve(ok({ messages: [] }))))
    }
    return chats.run(args, options) ?? ok({})
  }
  const main = {
    default: createActivate(() => ({
      cli: new OrcaCli({ run, worktree: 'id:repo::C:/src/app' }),
      voice: {
        speaking: false,
        speak: async (text: string) => {
          spoken.push(text)
          return true
        },
        stop: () => void stops.count++
      },
      hotkey,
      stt,
      avatar: extra.avatar,
      pad: extra.pad,
      overlay: extra.overlay,
      padLock: extra.padLock
    })),
    deactivate
  }
  const host = mockHost({ settings: { volume: 15 } })
  return {
    main,
    host,
    calls,
    spoken,
    stops,
    sends: () => calls.filter((c) => c[1] === 'send').length,
    holdSends() {
      let open!: () => void
      sendGate = new Promise((r) => (open = r))
      return () => {
        sendGate = null
        open()
      }
    }
  }
}

type SendResult = { outcome: SendOutcome; state: WalkieState }

test('panel requests and commands reach the core; state goes to panels', async () => {
  const t = setup()
  const worker = await mount(t.main, { host: t.host })
  let state = (await worker.request('state.get')) as WalkieState
  assert.equal(state.selected, 'Orion')
  assert.equal(await worker.command('nextBot'), 'Atlas')
  assert.equal(t.host.data().storage.selected, 'Atlas')
  await new Promise((r) => setTimeout(r, 310))
  state = (await worker.request('bot.step', { delta: -1 })) as WalkieState
  assert.equal(state.selected, 'Orion')

  const sent = (await worker.request('send', { text: 'Hola Orion', revision: 1 })) as SendResult
  assert.equal(sent.outcome, 'sent')
  assert.equal(sent.state.status, 'waiting')
  assert.equal(statusLine(sent.state, false, 'en'), 'Orion is thinking', 'the panel says it')
  assert.equal(await worker.command('toggleAutoRead'), 'Auto-read off')
  assert.equal(t.host.data().settings.autoRead, false)
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('the status bar item that keeps the worker running is hidden on start, and nothing shows or changes it', async () => {
  const t = setup()
  const worker = await mount(t.main, { host: t.host })
  const hidden = [{ id: 'keep-alive', visible: false }]
  assert.equal(t.host.calls[0]?.method, 'statusBar.update', 'the first thing it asks Orca')
  assert.deepEqual(t.host.callsOf('statusBar.update'), hidden)
  await worker.request('ui.locale', { locale: 'es-AR' })
  await worker.request('send', { text: 'Hola Orion', revision: 1 })
  for (const id of ['talk', 'send', 'listen', 'cancel', 'previousBot', 'nextBot', 'toggleAutoRead']) await worker.command(id)
  await new Promise((r) => setTimeout(r, 310))
  await worker.request('bot.step', { delta: 1 })
  assert.deepEqual(t.host.callsOf('statusBar.update'), hidden)
  await worker.deactivate()
})

test('a status bar item that cannot be hidden is logged and the plugin goes on', async () => {
  const t = setup()
  const host = mockHost({ settings: { volume: 15 }, results: { 'statusBar.update': () => { throw hostError('unavailable', 'this Orca has no status bar') } } })
  const worker = await mount(t.main, { host })
  assert.ok(worker.logs.some((line) => /status bar item not hidden: .*no status bar/.test(line)), worker.logs.join('\n'))
  assert.equal(((await worker.request('state.get')) as WalkieState).selected, 'Orion')
  await worker.deactivate()
})

test('V5 the shortcut sends what the box shows: the panel syncs every edit with its revision', async () => {
  const t = setup()
  const worker = await mount(t.main, { host: t.host })
  await worker.request('draft.set', { text: 'H', revision: 1 })
  await worker.request('draft.set', { text: 'Hola', revision: 2 })
  assert.equal(await worker.command('send'), 'Waiting for Orion…')
  assert.equal(t.sends(), 1)
  assert.ok(t.calls.find((c) => c[1] === 'send'))
  assert.equal(((await worker.request('state.get')) as WalkieState).draft, '')
  await worker.deactivate()
})

test('V5 one press reaching both paths sends once: the second finds the lock or an empty draft', async () => {
  const t = setup()
  const worker = await mount(t.main, { host: t.host })
  await worker.request('draft.set', { text: 'Hola', revision: 3 })
  const release = t.holdSends()
  const fromPanel = worker.request('send', { text: 'Hola', revision: 3 })
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(await worker.command('send'), 'Walkie Talkie for Orca: repeated press ignored.', 'the shortcut of the same press is dropped')
  release()
  assert.equal(((await fromPanel) as SendResult).outcome, 'sent')
  await worker.command('send') // the same press, arriving after the send finished
  assert.equal(t.sends(), 1)
  await worker.deactivate()
})

test('V5 text typed while sending stays: only the sent revision is cleared', async () => {
  const t = setup()
  const worker = await mount(t.main, { host: t.host })
  const release = t.holdSends()
  const sending = worker.request('send', { text: 'Primero', revision: 1 })
  await new Promise((r) => setTimeout(r, 10))
  await worker.request('draft.set', { text: 'Y ahora', revision: 2 })
  release()
  assert.equal(((await sending) as SendResult).state.draft, 'Y ahora')
  await worker.deactivate()
})

test('V5 talk, listen and bot switching run once per press within 300 ms', async () => {
  const t = setup()
  const worker = await mount(t.main, { host: t.host })
  await worker.request('bot.step', { delta: 1 })
  assert.match(String(await worker.command('nextBot')), /repeated press ignored/)
  assert.equal(((await worker.request('state.get')) as WalkieState).selected, 'Atlas')
  assert.match(String(await worker.command('talk')), /Win\+H/)
  assert.match(String(await worker.command('talk')), /repeated press ignored/)
  await worker.deactivate()
})

test('V4 talk opens the panel and asks it to focus the box; nothing presses keys', async () => {
  const t = setup()
  const worker = await mount(t.main, { host: t.host })
  assert.equal(await worker.command('talk'), 'Walkie Talkie for Orca: panel shown; now press Win+H to dictate.')
  assert.ok(t.calls.some((c) => c.join(' ') === 'plugin open local.walkie --panel walkie --json'))
  const focus = worker.posts.find((p) => p.event === 'focus')?.payload as { at: number }
  assert.equal(typeof focus.at, 'number')
  assert.deepEqual(Object.keys(focus), ['at'])
  await worker.deactivate()
})

test('Talk with the helper: focus confirmed, Win+H on; Talk again: Win+H off, then the box is sent', async () => {
  let dictates = 0
  const t = setup(() => ({ front: async () => true, dictate: async () => (++dictates, true), dispose: () => {} }))
  const worker = await mount(t.main, { host: t.host })
  const talking = worker.command('talk')
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(dictates, 0, 'no Win+H before the box has focus')
  await worker.request('focus.done', { focused: true })
  assert.match(String(await talking), /listening/)
  assert.equal(dictates, 1)
  assert.deepEqual(worker.posts.filter((p) => p.event === 'listening').map((p) => p.payload), [{ on: true }])
  assert.deepEqual(await worker.request('listening.get'), { on: true, phase: 'idle' })
  await worker.request('draft.set', { text: 'Hola Orion', revision: 1 })
  await new Promise((r) => setTimeout(r, 310))
  await worker.command('talk')
  assert.equal(dictates, 2, 'Talk again turns voice typing off')
  assert.equal(t.sends(), 1)
  assert.deepEqual(worker.posts.filter((p) => p.event === 'listening').map((p) => p.payload), [{ on: true }, { on: false }])
  await worker.deactivate()
})

test('Talk with the helper: a box that cannot take focus never gets Win+H', async () => {
  let dictates = 0
  const t = setup(() => ({ front: async () => true, dictate: async () => (++dictates, true), dispose: () => {} }))
  const worker = await mount(t.main, { host: t.host })
  const talking = worker.command('talk')
  await new Promise((r) => setTimeout(r, 20))
  await worker.request('focus.done', { focused: false })
  assert.match(String(await talking), /could not take focus/)
  assert.equal(dictates, 0)
  await worker.deactivate()
})

test('A the mailbox opens in the focused workspace only if it is local, else the first local one', async () => {
  const rows = [
    { id: 'ssh1::/x', kind: 'worktree', name: 'x', path: '/x', branch: null, hostId: 'ssh:box' },
    { id: 'repo2::C:/b', kind: 'worktree', name: 'b', path: 'C:/b', branch: 'main', hostId: 'local' },
    { id: 'repo3::C:/c', kind: 'folder', name: 'c', path: 'C:/c', branch: null, hostId: null }
  ]
  const find = async (workspaceId: string | null) => {
    const host = mockHost({
      capabilities: ['workspace:read'],
      results: {
        'workspace.readContext': workspaceId ? { workspaceId, branch: 'main', displayName: 'w', terminals: [] } : null,
        'workspace.list': { workspaces: rows, truncated: false }
      }
    })
    let found: string | null = 'unset'
    await mountRaw({ default: (orca) => void findWorkspace(orca).then((w) => (found = w)) }, { host })
    await new Promise((r) => setTimeout(r, 10))
    return found
  }
  assert.equal(await find('repo3::C:/c'), 'id:repo3::C:/c', 'a focused local workspace')
  assert.equal(await find('ssh1::/x'), 'id:repo2::C:/b', 'a focused SSH workspace is not used')
  assert.equal(await find(null), 'id:repo2::C:/b')
})

test('final V5 the shortcut and the panel never send one revision twice', async () => {
  const t = setup()
  const worker = await mount(t.main, { host: t.host })
  await worker.request('draft.set', { text: 'Hola', revision: 5 })
  assert.equal(await worker.command('send'), 'Waiting for Orion…')
  const late = (await worker.request('send', { text: 'Hola', revision: 5 })) as SendResult
  assert.equal(late.outcome, 'already')
  await worker.request('draft.set', { text: 'Hola', revision: 5 })
  await new Promise((r) => setTimeout(r, 310))
  assert.equal(await worker.command('send'), 'Already sent')
  assert.equal(t.sends(), 1)
  await worker.deactivate()
})

test('the global key (F13) from the game brings Orca forward with the panel; from Orca it gives focus back and hides it', async () => {
  let press!: (p: HotkeyPress) => void
  const fronted: string[] = []
  let disposed = false
  const t = setup((onPress) => {
    press = onPress
    return { front: async (hwnd) => (fronted.push(hwnd), true), dispose: () => void (disposed = true) }
  })
  const worker = await mount(t.main, { host: t.host })
  const settle = () => new Promise((r) => setTimeout(r, 20))
  press({ action: 'open', foreground: '4242', orcaFront: false })
  await settle()
  assert.deepEqual(fronted, ['0'])
  assert.ok(t.calls.some((c) => c[0] === 'plugin' && c[1] === 'open' && c.includes('walkie')))
  assert.ok(((await worker.request('state.get')) as WalkieState).focus, 'the box is asked to take focus')
  assert.equal(t.host.callsOf('commands.run').length, 0)
  // A second press right after the first is the same touchpad press seen twice (DSX's F13 and ours).
  press({ action: 'open', foreground: '99', orcaFront: true })
  await settle()
  assert.deepEqual(fronted, ['0'], 'an echo inside 400 ms does nothing')
  await new Promise((r) => setTimeout(r, 420))
  press({ action: 'open', foreground: '99', orcaFront: true })
  await settle()
  assert.deepEqual(fronted, ['0', '4242'])
  assert.deepEqual(t.host.callsOf('commands.run'), [{ action: 'sidebar.right.toggle' }])
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
  assert.equal(disposed, true)
})

test('F14-F18 act with Orca in front, are ignored otherwise, and Orca gets no in-app keybindings', async () => {
  let press!: (p: HotkeyPress) => void
  const t = setup((onPress) => {
    press = onPress
    return { front: async () => true, dispose: () => {} }
  })
  const worker = await mount(t.main, { host: t.host })
  const settle = () => new Promise((r) => setTimeout(r, 20))
  const state = async () => (await worker.request('state.get')) as WalkieState
  assert.equal((await state()).selected, 'Orion')

  press({ action: 'nextBot', foreground: '4242', orcaFront: false })
  await settle()
  assert.equal((await state()).selected, 'Orion', 'the game in front: ignored')

  press({ action: 'nextBot', foreground: '99', orcaFront: true })
  await settle()
  assert.equal((await state()).selected, 'Atlas')
  await new Promise((r) => setTimeout(r, 310))
  press({ action: 'previousBot', foreground: '99', orcaFront: true })
  await settle()
  assert.equal((await state()).selected, 'Orion')

  press({ action: 'talk', foreground: '99', orcaFront: true })
  await settle()
  assert.ok((await state()).focus, 'talk asks the box to take focus')

  await worker.request('draft.set', { text: 'Hola', revision: 1 })
  press({ action: 'send', foreground: '99', orcaFront: true })
  await settle()
  assert.equal(t.sends(), 1)
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('DualSense directo: buttons run the F-key actions once, the touchpad presses F13, feedback follows the cycle', async () => {
  let key!: (p: HotkeyPress) => void
  let button!: (p: PadPress) => void
  const feedback: string[] = []
  const taps: string[] = []
  let padDisposed = false
  const t = setup(
    (onPress) => {
      key = onPress
      return { front: async () => true, key: (action) => (action === 'open' ? 'F13' : undefined), dispose: () => {} }
    },
    undefined,
    () => ({
      available: () => true,
      onPress: (listener) => void (button = listener),
      feedback: (kind, outputs) => void feedback.push(`${kind}${outputs?.light === false ? ' (no light)' : ''}`),
      tap: (k) => void taps.push(k),
      dispose: () => void (padDisposed = true)
    })
  )
  // Setting padFeedback "vibration": the light stays out of it.
  const worker = await mount(t.main, { host: mockHost({ settings: { padFeedback: 'vibration' } }) })
  const settle = () => new Promise((r) => setTimeout(r, 20))
  const state = async () => (await worker.request('state.get')) as WalkieState

  button({ button: 'r1', foreground: '4242', orcaFront: false })
  await settle()
  assert.equal((await state()).selected, 'Orion', 'the game in front: ignored')
  button({ button: 'r1', foreground: '99', orcaFront: true })
  await settle()
  assert.equal((await state()).selected, 'Atlas')

  // Touchpad from anywhere: presses the open/close key, which the key helper owns.
  button({ button: 'touchpad', foreground: '4242', orcaFront: false })
  assert.deepEqual(taps, ['F13'])

  // Cross and the F17 Echo sends for the same press: one send.
  await worker.request('draft.set', { text: 'Hola', revision: 1 })
  button({ button: 'cross', foreground: '99', orcaFront: true })
  key({ action: 'send', foreground: '99', orcaFront: true })
  await settle()
  assert.equal(t.sends(), 1)
  assert.ok(feedback.includes('thinking (no light)'), `feedback: ${feedback.join(', ')}`)

  // Circle cancels an unsent message.
  await worker.request('draft.set', { text: 'Borrar esto', revision: 3 })
  button({ button: 'circle', foreground: '99', orcaFront: true })
  await settle()
  assert.equal((await state()).draft, '')
  assert.equal(feedback.at(-1), 'cancelled (no light)')
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
  assert.equal(padDisposed, true)
})

/** A transcriber stand-in: records what the worker asks and answers with `transcript`. */
function fakeStt(transcript = 'Hola Orion, ¿cómo va el avatar?', stopGate: Promise<void> | null = null) {
  const calls: string[] = []
  let level: (rms: number) => void = () => {}
  let partial: (text: string) => void = () => {}
  const stt = {
    recording: false,
    available: () => true,
    async warm() {
      calls.push('warm')
    },
    async start(options: { language: string; hotwords: string }) {
      calls.push(`start ${options.language} [${options.hotwords}]`)
      stt.recording = true
      return { mic: 'Test microphone' }
    },
    async stop() {
      calls.push('stop')
      if (stopGate) await stopGate
      stt.recording = false
      return { text: transcript, language: 'es', ms: 5 }
    },
    cancel() {
      calls.push('cancel')
      stt.recording = false
    },
    onLevel(l: (rms: number) => void) {
      level = l
    },
    onPartial(l: (text: string) => void) {
      partial = l
    },
    onLoading() {},
    dispose() {
      calls.push('dispose')
    }
  }
  return { stt, calls, level: (rms: number) => level(rms), partial: (text: string) => partial(text) }
}

test('Local Talk: records without focus or keys; level and partial reach the panel; Triangle keeps the text without sending', async () => {
  const f = fakeStt()
  const t = setup(undefined, f.stt)
  const worker = await mount(t.main, { host: t.host })
  assert.match(String(await worker.command('talk')), /listening \(local transcription\)/)
  assert.match(f.calls[0], /^start auto \[Orion, Atlas\]$/)
  assert.deepEqual(worker.posts.filter((p) => p.event === 'listening').map((p) => p.payload), [{ on: true, local: true }])
  f.level(0.2)
  f.partial('Hola Orion')
  assert.deepEqual(worker.posts.find((p) => p.event === 'level')?.payload, { rms: 0.2 })
  assert.deepEqual(worker.posts.find((p) => p.event === 'partial')?.payload, { text: 'Hola Orion' })
  assert.equal(t.sends(), 0)
  await new Promise((r) => setTimeout(r, 310))
  await worker.command('listen')
  assert.equal(t.sends(), 0, 'Triangle never sends')
  assert.equal(((await worker.request('state.get')) as WalkieState).draft, 'Hola Orion, ¿cómo va el avatar?')
  assert.deepEqual(worker.posts.filter((p) => p.event === 'listening').map((p) => p.payload), [{ on: true, local: true }, { on: false, local: true }])
  await worker.deactivate()
})

test('Local Talk: Talk again or Send stops, transcribes into the box and sends once', async () => {
  for (const ending of ['talk', 'send']) {
    const f = fakeStt('Dibujame un avatar nuevo.')
    const t = setup(undefined, f.stt)
    const worker = await mount(t.main, { host: t.host })
    await worker.command('talk')
    await new Promise((r) => setTimeout(r, 310))
    await worker.command(ending)
    assert.deepEqual(f.calls.slice(1), ['stop'])
    assert.equal(t.sends(), 1, `${ending} sends the transcript once`)
    assert.equal(((await worker.request('state.get')) as WalkieState).draft, '')
    await worker.deactivate()
  }
})

test('Local Talk: an empty recording says so and Send with nothing to send says so', async () => {
  const f = fakeStt('')
  const t = setup(undefined, f.stt)
  const worker = await mount(t.main, { host: t.host })
  await worker.command('talk')
  await new Promise((r) => setTimeout(r, 310))
  await worker.command('talk')
  assert.equal(t.sends(), 0)
  assert.match(((await worker.request('state.get')) as WalkieState).notice ?? '', /Nothing to send|I heard nothing/)
  await worker.deactivate()
})

test('Local Talk: the dictation setting "windows" keeps the Win+H route; the open key warms the transcriber', async () => {
  const f = fakeStt()
  let press: (p: HotkeyPress) => void = () => {}
  const t = setup((onPress) => ((press = onPress), { front: async () => true, dictate: async () => true, dispose: () => {} }), f.stt)
  const worker = await mount(t.main, { host: t.host })
  press({ action: 'open', foreground: '0', orcaFront: false })
  await new Promise((r) => setTimeout(r, 20))
  assert.ok(f.calls.includes('warm'))
  await worker.deactivate()
})

test('Cancel (F19) while recording: the audio is discarded, nothing is transcribed or sent, the text before stays', async () => {
  const f = fakeStt()
  let press!: (p: HotkeyPress) => void
  const t = setup((onPress) => ((press = onPress), { front: async () => true, dispose: () => {} }), f.stt)
  const worker = await mount(t.main, { host: t.host })
  const settle = () => new Promise((r) => setTimeout(r, 20))
  await worker.request('draft.set', { text: 'Antes.', revision: 1 })
  await worker.command('talk')
  assert.equal(((await worker.request('listening.get')) as { on: boolean }).on, true)
  press({ action: 'cancel', foreground: '99', orcaFront: true })
  await settle()
  assert.ok(!f.calls.includes('stop'), 'no transcription')
  assert.ok(f.calls.includes('cancel'), 'the engine discards the audio')
  assert.equal(t.sends(), 0)
  assert.deepEqual(worker.posts.filter((p) => p.event === 'listening').map((p) => p.payload), [{ on: true, local: true }, { on: false, local: true }])
  assert.deepEqual(worker.posts.find((p) => p.event === 'cancelled')?.payload, { what: 'discarded' })
  assert.equal(((await worker.request('state.get')) as WalkieState).draft, 'Antes.')
  // Second press: the unsent text goes.
  await new Promise((r) => setTimeout(r, 310))
  press({ action: 'cancel', foreground: '99', orcaFront: true })
  await settle()
  assert.equal(((await worker.request('state.get')) as WalkieState).draft, '')
  // Third press: nothing left.
  await new Promise((r) => setTimeout(r, 310))
  assert.match(String(await worker.command('cancel')), /nothing to cancel/)
  assert.equal(t.sends(), 0)
  await worker.deactivate()
})

test('Cancel while the voice model is still loading: the recording never starts', async () => {
  const f = fakeStt()
  let release!: () => void
  const slow = new Promise<void>((r) => (release = r))
  const realStart = f.stt.start
  f.stt.start = async (o) => {
    await slow
    return realStart(o)
  }
  const t = setup(undefined, f.stt)
  const worker = await mount(t.main, { host: t.host })
  const talking = worker.command('talk')
  await new Promise((r) => setTimeout(r, 20))
  await new Promise((r) => setTimeout(r, 300))
  assert.match(String(await worker.command('cancel')), /recording discarded/)
  release()
  assert.match(String(await talking), /cancelled before recording/)
  assert.ok(f.calls.includes('cancel'))
  assert.equal(((await worker.request('listening.get')) as { on: boolean }).on, false)
  await worker.deactivate()
})

test('Cancel with Windows voice typing: Win+H off and the typed text deleted', async () => {
  let dictates = 0
  const t = setup(() => ({ front: async () => true, dictate: async () => (++dictates, true), dispose: () => {} }))
  const worker = await mount(t.main, { host: t.host })
  const talking = worker.command('talk')
  await new Promise((r) => setTimeout(r, 20))
  await worker.request('focus.done', { focused: true })
  await talking
  await worker.request('draft.set', { text: 'dictado a medias', revision: 1 })
  await new Promise((r) => setTimeout(r, 310))
  await worker.command('cancel')
  assert.equal(dictates, 2, 'voice typing turned off')
  assert.equal(((await worker.request('state.get')) as WalkieState).draft, '')
  assert.equal(t.sends(), 0)
  await worker.deactivate()
})

const needsYou = (over: Record<string, unknown> = {}) => ({
  number: 7,
  title: 'Avatar nuevo',
  status: 'needs_you',
  chat: { id: 'chat-item' },
  question: {
    eventId: 'ev1',
    gist: 'Dos versiones.',
    decisions: [{ question: '¿Cuál dejo?', replies: [{ label: 'La roja', recommended: true }, { label: 'La azul', recommended: false }] }]
  },
  ...over
})

test('Cross (send) with a bot question and an empty box accepts the marked option; with words in the box it answers with them', async () => {
  const t = setup(undefined, undefined, { items: [needsYou()] })
  const worker = await mount(t.main, { host: t.host })
  await worker.request('ui.visible', { visible: true })
  assert.equal(((await worker.request('state.get')) as WalkieState).ask?.item, 7)
  assert.equal(await worker.command('send'), "Answered Orion's question.")
  const send = t.calls.find((c) => c[1] === 'send')!
  assert.equal(send[send.indexOf('--chat') + 1], 'chat-item')
  assert.equal(((await worker.request('state.get')) as WalkieState).ask, null)
  await worker.deactivate()

  // Words in the box win over the marked option: they answer the question, in its chat, with its context.
  const u = setup(undefined, undefined, { items: [needsYou()] })
  const w2 = await mount(u.main, { host: u.host })
  await w2.request('ui.visible', { visible: true })
  await w2.request('draft.set', { text: 'Mejor la verde', revision: 1 })
  await w2.command('send')
  const sent = u.calls.find((c) => c[1] === 'send')!
  assert.equal(sent[sent.indexOf('--chat') + 1], 'chat-item')
  assert.match(sent.join(' '), /Re: Avatar nuevo/)
  assert.equal(((await w2.request('state.get')) as WalkieState).ask, null)
  await w2.deactivate()
})

test('the panel can accept or choose an option, pick a voice and ask for an avatar', async () => {
  const t = setup(undefined, undefined, { items: [needsYou()], avatar: async (name) => ({ color: '#c9b8e8', image: `data:image/png;base64,${name}` }) })
  const worker = await mount(t.main, { host: t.host })
  assert.deepEqual(await worker.request('avatar.get', { name: 'Orion' }), { color: '#c9b8e8', image: 'data:image/png;base64,Orion' })
  const voiced = (await worker.request('voice.set', { bot: 'Orion', voice: 'es-MX-DaliaNeural' })) as WalkieState
  assert.equal(voiced.bots.find((b) => b.name === 'Orion')?.voice, 'es-MX-DaliaNeural')
  assert.equal(t.host.data().storage.voices && JSON.stringify(t.host.data().storage.voices), '{"Orion":"es-MX-DaliaNeural"}')
  const chosen = (await worker.request('ask.choose', { index: 0, label: 'La azul' })) as WalkieState
  assert.equal(chosen.ask, null)
  assert.equal(t.sends(), 1)
  await worker.deactivate()
  const bare = setup()
  const w3 = await mount(bare.main, { host: bare.host })
  assert.deepEqual(await w3.request('avatar.get', { name: 'Orion' }), { color: null, image: null }, 'no avatar source: the initial is drawn')
  await w3.deactivate()
})

test('Talk cuts the reading at once and nothing is read until the message is sent; Cancel gives the voice back', async () => {
  const f = fakeStt('Dibujame un avatar nuevo.')
  const t = setup(undefined, f.stt)
  const worker = await mount(t.main, { host: t.host })
  const before = t.stops.count
  await worker.command('talk')
  assert.ok(t.stops.count > before, 'the voice is stopped as recording starts')
  await new Promise((r) => setTimeout(r, 310))
  await worker.command('talk')
  assert.equal(t.sends(), 1)
  await worker.deactivate()

  const g = fakeStt()
  const u = setup(undefined, g.stt)
  const w2 = await mount(u.main, { host: u.host })
  await w2.command('talk')
  await new Promise((r) => setTimeout(r, 310))
  await w2.command('cancel')
  assert.equal(u.sends(), 0)
  await w2.deactivate()
})

test('review 3: a Cross while the recording is being transcribed does not answer the bot\'s question', async () => {
  let open!: () => void
  const f = fakeStt('Mejor la verde.', new Promise<void>((r) => (open = r)))
  const t = setup(undefined, f.stt, { items: [needsYou()] })
  const worker = await mount(t.main, { host: t.host })
  await worker.request('ui.visible', { visible: true })
  await worker.command('talk')
  await new Promise((r) => setTimeout(r, 310))
  const finishing = worker.command('talk') // Square again: stop, transcribe, send
  await new Promise((r) => setTimeout(r, 320))
  assert.equal(await worker.command('send'), 'Walkie Talkie for Orca: still finishing the message.')
  open()
  await finishing
  assert.equal(t.sends(), 1, 'only the dictated message was sent')
  const send = t.calls.find((c) => c[1] === 'send')!
  assert.equal(send[send.indexOf('--chat') + 1], 'chat-item', 'the dictated words answered the question, in its chat')
  await worker.deactivate()
})

test('review 4: a dictated send refused as busy still gives the voice back', async () => {
  const f = fakeStt('Segundo mensaje.')
  const t = setup(undefined, f.stt)
  const worker = await mount(t.main, { host: t.host })
  await worker.request('draft.set', { text: 'Primero', revision: 1 })
  const release = t.holdSends()
  const first = worker.request('send', { text: 'Primero', revision: 1 })
  await new Promise((r) => setTimeout(r, 10))
  await worker.command('talk')
  await new Promise((r) => setTimeout(r, 310))
  await worker.command('talk') // the send is refused: another is still going
  release()
  await first
  // Nothing is stuck: the next recording starts and ends normally, and an answer is read again.
  await new Promise((r) => setTimeout(r, 310))
  assert.match(String(await worker.command('talk')), /listening/)
  await worker.deactivate()
})

test('review 9: avatar.get answers only for bots Orca lists (a name is never a path)', async () => {
  const asked: string[] = []
  const t = setup(undefined, undefined, { avatar: async (name) => (asked.push(name), { color: null, image: 'data:image/png;base64,x' }) })
  const worker = await mount(t.main, { host: t.host })
  assert.deepEqual(await worker.request('avatar.get', { name: '../../secrets' }), { color: null, image: null })
  assert.deepEqual(asked, [])
  await worker.request('avatar.get', { name: 'Atlas' })
  assert.deepEqual(asked, ['Atlas'])
  await worker.deactivate()
})

test('the controller says "accepted" when Cross answers a bot\'s question', async () => {
  const feedback: string[] = []
  const t = setup(undefined, undefined, {
    items: [needsYou()],
    pad: () => ({
      available: () => true,
      onPress: () => {},
      feedback: (kind) => void feedback.push(kind),
      tap: () => {},
      dispose: () => {}
    })
  })
  const worker = await mount(t.main, { host: t.host })
  await worker.request('ui.visible', { visible: true })
  assert.equal(await worker.command('send'), "Answered Orion's question.")
  assert.ok(feedback.includes('accepted'), feedback.join(','))
  await worker.deactivate()
})

test('review 6: Cross while the microphone is still opening does not answer the question', async () => {
  const f = fakeStt()
  let open!: () => void
  const realStart = f.stt.start
  f.stt.start = async (o) => {
    await new Promise<void>((r) => (open = r))
    return realStart(o)
  }
  const t = setup(undefined, f.stt, { items: [needsYou()] })
  const worker = await mount(t.main, { host: t.host })
  const talking = worker.command('talk')
  await new Promise((r) => setTimeout(r, 320))
  assert.equal(await worker.command('send'), 'Walkie Talkie for Orca: still finishing the message.')
  assert.equal(t.sends(), 0)
  open()
  await talking
  await worker.deactivate()
})

test('review 4: the touchpad read directly and DSX\'s own F13 are one press, whichever comes first', async () => {
  let key!: (p: HotkeyPress) => void
  let button!: (p: PadPress) => void
  const taps: string[] = []
  const t = setup(
    (onPress) => {
      key = onPress
      return { front: async () => true, key: () => 'F13', dispose: () => {} }
    },
    undefined,
    { pad: () => ({ available: () => true, onPress: (l) => void (button = l), feedback: () => {}, tap: (k) => void taps.push(k), dispose: () => {} }) }
  )
  const worker = await mount(t.main, { host: t.host })
  // DSX's F13 first, then the controller's own touchpad press: no second key.
  key({ action: 'open', foreground: '1', orcaFront: false })
  await new Promise((r) => setTimeout(r, 20))
  button({ button: 'touchpad', foreground: '1', orcaFront: false })
  await new Promise((r) => setTimeout(r, 20))
  assert.deepEqual(taps, [])
  // Later, a touchpad press alone presses the key once.
  await new Promise((r) => setTimeout(r, 420))
  button({ button: 'touchpad', foreground: '1', orcaFront: false })
  assert.deepEqual(taps, ['F13'])
  await worker.deactivate()
})

/** A controller stand-in that records the feedback kinds it is asked to play. */
function padRecorder() {
  const feedback: string[] = []
  let button!: (p: PadPress) => void
  const pad = () => ({
    available: () => true,
    onPress: (listener: (p: PadPress) => void) => void (button = listener),
    feedback: (kind: string) => void feedback.push(kind),
    tap: () => {},
    dispose: () => {}
  })
  return { feedback, pad, press: (name: PadPress['button']) => button({ button: name, foreground: '99', orcaFront: true }) }
}

test('0.5.0 pad: a spoken turn goes blue -> cyan (transcribing) -> purple (thinking); then the turn is sent', async () => {
  const f = fakeStt('Dibujame un avatar nuevo.')
  const r = padRecorder()
  const t = setup(undefined, f.stt, r.pad)
  const worker = await mount(t.main, { host: mockHost({ settings: { padFeedback: 'full' } }) })
  const settle = (ms = 30) => new Promise((res) => setTimeout(res, ms))
  r.press('square')
  await settle(330)
  r.press('square')
  await settle(80)
  const turn = r.feedback.filter((k) => ['listening', 'transcribing', 'thinking'].includes(k))
  assert.deepEqual(turn, ['listening', 'transcribing', 'thinking'], r.feedback.join(','))
  assert.equal(t.sends(), 1)
  await worker.deactivate()
})

test('0.5.0 pad: Triangle keeps the text: the cyan is let go, or purple returns while an earlier reply is still awaited', async () => {
  const f = fakeStt('Dibujame un avatar nuevo.')
  const r = padRecorder()
  const t = setup(undefined, f.stt, r.pad)
  const worker = await mount(t.main, { host: mockHost({ settings: { padFeedback: 'full' } }) })
  const settle = (ms = 30) => new Promise((res) => setTimeout(res, ms))
  r.press('square')
  await settle(330)
  r.press('triangle')
  await settle(80)
  assert.deepEqual(r.feedback.filter((k) => k !== 'idle'), ['listening', 'transcribing'], r.feedback.join(','))
  assert.equal(r.feedback.at(-1), 'idle', 'nothing awaited: the cyan ends once the text is in the box')
  // Send it; the bot has not answered, so the next recording ends back in purple, not dark.
  await settle(330)
  r.press('cross')
  await settle(80)
  assert.equal(t.sends(), 1)
  r.feedback.length = 0
  await settle(330)
  r.press('square')
  await settle(330)
  r.press('triangle')
  await settle(80)
  assert.deepEqual(r.feedback, ['listening', 'thinking', 'transcribing', 'thinking'], 'purple returns after the cyan')
  await worker.deactivate()
})

test('0.5.0 pad: an empty recording, an empty Cross and a pointless Circle say "blocked"; L1/R1 tick "switched"', async () => {
  const f = fakeStt('')
  const r = padRecorder()
  const t = setup(undefined, f.stt, r.pad)
  const worker = await mount(t.main, { host: mockHost({ settings: { padFeedback: 'full' } }) })
  const settle = (ms = 30) => new Promise((res) => setTimeout(res, ms))
  r.press('cross')
  await settle()
  assert.deepEqual(r.feedback, ['blocked'], 'nothing to send')
  await settle(450)
  r.press('circle')
  await settle()
  assert.deepEqual(r.feedback, ['blocked', 'blocked'], 'nothing to cancel')
  r.press('r1')
  await settle()
  assert.equal(r.feedback.at(-1), 'switched')
  r.feedback.length = 0
  await settle(450)
  r.press('square')
  await settle(330)
  r.press('square')
  await settle(80)
  assert.deepEqual(r.feedback.filter((k) => k !== 'idle'), ['listening', 'transcribing', 'blocked'], 'an empty recording: cyan then "no"')
  await worker.deactivate()
})

test('0.5.0 pad: a tick or a "no" never wipes the colour of a recording in progress', async () => {
  const f = fakeStt()
  const r = padRecorder()
  const t = setup(undefined, f.stt, r.pad)
  const worker = await mount(t.main, { host: mockHost({ settings: { padFeedback: 'full' } }) })
  const settle = (ms = 30) => new Promise((res) => setTimeout(res, ms))
  r.press('square')
  await settle(330)
  r.feedback.length = 0
  r.press('r1')
  r.press('l1')
  await settle()
  assert.deepEqual(r.feedback.filter((k) => k === 'switched' || k === 'blocked'), [])
  r.press('circle')
  await settle()
  assert.equal(r.feedback.at(-1), 'cancelled')
  await worker.deactivate()
})

test('0.5.0 review: while the recording is turned into words, Circle and Square do nothing (the dictated message is still sent once)', async () => {
  let open!: () => void
  const f = fakeStt('Dibujame un avatar nuevo.', new Promise<void>((r) => (open = r)))
  const r = padRecorder()
  const t = setup(undefined, f.stt, r.pad)
  const worker = await mount(t.main, { host: t.host })
  await worker.command('talk')
  await new Promise((res) => setTimeout(res, 310))
  const finishing = worker.command('talk') // Square again: stop, transcribe, send
  await new Promise((res) => setTimeout(res, 320))
  assert.equal(await worker.command('cancel'), 'Walkie Talkie for Orca: still finishing the message.')
  assert.equal(await worker.command('talk'), 'Walkie Talkie for Orca: still finishing the message.')
  assert.equal(f.calls.filter((c) => c.startsWith('start')).length, 1, 'no second recording')
  assert.ok(!f.calls.includes('cancel'))
  open()
  await finishing
  assert.equal(t.sends(), 1)
  await worker.deactivate()
})

test('0.5.0 review: switching bot while a message goes out to another one does not flash the controller', async () => {
  const r = padRecorder()
  const t = setup(undefined, undefined, r.pad)
  const worker = await mount(t.main, { host: mockHost({ settings: { padFeedback: 'full' } }) })
  const settle = (ms = 30) => new Promise((res) => setTimeout(res, ms))
  await worker.request('draft.set', { text: 'Hola', revision: 1 })
  r.press('cross')
  r.press('r1')
  await settle(100)
  assert.ok(r.feedback.includes('thinking'))
  assert.ok(!r.feedback.includes('switched'), r.feedback.join(','))
  assert.ok(!r.feedback.includes('idle'), r.feedback.join(','))
  await worker.deactivate()
})

test('0.5.1 pad: the vibration strength setting reaches the controller (default medium, soft and strong on request)', async () => {
  for (const [setting, gain] of [[undefined, 2], ['soft', 1], ['medium', 2], ['strong', 3], ['bogus', 2]] as const) {
    const seen: (number | undefined)[] = []
    const t = setup(undefined, undefined, () => ({
      available: () => true,
      onPress: () => {},
      feedback: (_kind, outputs) => void seen.push(outputs?.gain),
      tap: () => {},
      dispose: () => {}
    }))
    const worker = await mount(t.main, { host: mockHost({ settings: { padFeedback: 'both', ...(setting ? { padIntensity: setting } : {}) } }) })
    await new Promise((r) => setTimeout(r, 30))
    await worker.request('draft.set', { text: 'Hola', revision: 1 })
    await worker.command('send')
    await new Promise((r) => setTimeout(r, 30))
    assert.ok(seen.length > 0, 'the send says "thinking"')
    assert.ok(seen.every((g) => g === gain), `${setting ?? 'unset'}: ${seen.join(',')}`)
    await worker.deactivate()
  }
})

test('1.0.2 language: the panel reports Orca\'s language; the command answers and the state follow it, and the setting forces one', async () => {
  const t = setup()
  const worker = await mount(t.main, { host: t.host })
  let state = (await worker.request('state.get')) as WalkieState
  assert.equal(state.lang, 'en', 'English until a panel reports Orca\'s language')
  state = (await worker.request('ui.locale', { locale: 'es-AR' })) as WalkieState
  assert.equal(state.lang, 'es')
  assert.equal(t.host.data().storage.locale, 'es-AR')
  await worker.request('draft.set', { text: 'Hola', revision: 1 })
  await worker.request('send', { text: 'Hola', revision: 1 })
  assert.equal(((await worker.request('state.get')) as WalkieState).detail, 'Esperando a Orion…')
  assert.equal(await worker.command('toggleAutoRead'), 'Lectura automática desactivada')
  assert.match(String(await worker.command('cancel')), /^Walkie Talkie for Orca: (nada|no hay)/i)
  await worker.deactivate()

  // The forced language wins over Orca's.
  const forced = setup()
  const w2 = await mount(forced.main, { host: mockHost({ settings: { volume: 15, language: 'en' } }) })
  const s2 = (await w2.request('ui.locale', { locale: 'es-AR' })) as WalkieState
  assert.equal(s2.lang, 'en')
  assert.equal(await w2.command('toggleAutoRead'), 'Auto-read off')
  await w2.deactivate()
})

/** An overlay stand-in: `isOpen` follows open and close; what the worker posts to panels is kept. */
function fakeOverlay(result: 'opened' | 'failed' = 'opened') {
  const log: string[] = []
  const posted: [string, unknown][] = []
  let config!: Parameters<NonNullable<WorkerDeps['overlay']>>[0]
  let open = false
  const port = {
    get isOpen() {
      return open
    },
    open: async (foreground: string) => {
      log.push(`open ${foreground}`)
      open = result === 'opened'
      return result
    },
    close: async () => {
      log.push('close')
      const was = open
      open = false
      return was
    },
    broadcast: (event: string, payload: unknown) => void posted.push([event, payload])
  } as unknown as ReturnType<NonNullable<WorkerDeps['overlay']>>
  return { make: ((c) => ((config = c), port)) as NonNullable<WorkerDeps['overlay']>, log, posted, config: () => config, setOpen: (v: boolean) => void (open = v) }
}

test('1.1 overlay: F13 from the game opens it over the game (Orca stays where it is); F13 again closes it; Orca in front keeps the panel', async () => {
  let press!: (p: HotkeyPress) => void
  const fronted: string[] = []
  const ov = fakeOverlay()
  const t = setup(
    (onPress) => {
      press = onPress
      return { front: async (hwnd) => (fronted.push(hwnd), true), dispose: () => {} }
    },
    undefined,
    { overlay: ov.make }
  )
  const worker = await mount(t.main, { host: t.host })
  const settle = () => new Promise((r) => setTimeout(r, 20))
  press({ action: 'open', foreground: '4242', orcaFront: false })
  await settle()
  assert.deepEqual(ov.log, ['open 4242'])
  assert.deepEqual(fronted, [], 'Orca is not brought forward')
  assert.ok(!t.calls.some((c) => c[0] === 'plugin' && c[1] === 'open'), "Orca's panel is not opened")
  await new Promise((r) => setTimeout(r, 420))
  press({ action: 'open', foreground: '777', orcaFront: false }) // the overlay's own window is in front
  await settle()
  assert.deepEqual(ov.log, ['open 4242', 'close'])
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()

  // The setting can turn it off: the key brings Orca forward, the old way.
  const off = fakeOverlay()
  let press2!: (p: HotkeyPress) => void
  const fronted2: string[] = []
  const t2 = setup(
    (onPress) => {
      press2 = onPress
      return { front: async (hwnd) => (fronted2.push(hwnd), true), dispose: () => {} }
    },
    undefined,
    { overlay: off.make }
  )
  const w2 = await mount(t2.main, { host: mockHost({ settings: { volume: 15, overlay: 'off' } }) })
  press2({ action: 'open', foreground: '4242', orcaFront: false })
  await settle()
  assert.deepEqual(off.log, [])
  assert.deepEqual(fronted2, ['0'])
  await w2.deactivate()
})

/** A pad lock stand-in that records what the worker asks of it. */
function fakePadLock(result: 'locked' | 'nothing' = 'locked') {
  const log: string[] = []
  return {
    log,
    make: (() => ({
      engage: async () => (log.push('engage'), result),
      release: async () => void log.push('release'),
      recover: async () => void log.push('recover')
    })) as NonNullable<WorkerDeps['padLock']>
  }
}

test('1.2.0 pad lock: the controller is hidden from the game only while the overlay is open, and shown again whichever way it closes', async () => {
  let press!: (p: HotkeyPress) => void
  const ov = fakeOverlay()
  const lock = fakePadLock()
  const t = setup(
    (onPress) => {
      press = onPress
      return { front: async () => true, dispose: () => {} }
    },
    undefined,
    { overlay: ov.make, padLock: lock.make }
  )
  const worker = await mount(t.main, { host: mockHost({ settings: { volume: 15, overlayPadLock: 'auto' } }) })
  const settle = () => new Promise((r) => setTimeout(r, 20))
  assert.deepEqual(lock.log, ['recover'], 'a start undoes what an earlier run left hidden')
  press({ action: 'open', foreground: '4242', orcaFront: false })
  await settle()
  assert.deepEqual(lock.log, ['recover', 'engage'])
  // The overlay closes by itself (its Esc, its window): the controller comes back to the game.
  ov.setOpen(false)
  ov.config().onClosed(null)
  await settle()
  assert.deepEqual(lock.log, ['recover', 'engage', 'release'])
  await worker.deactivate()
  assert.equal(lock.log.at(-1), 'release', 'stopping the plugin never leaves the controller hidden')
  assert.deepEqual(worker.refusals, [])

  // Overlay off the lock, or the overlay not opening: nothing is hidden.
  const ov2 = fakeOverlay()
  const lock2 = fakePadLock()
  let press2!: (p: HotkeyPress) => void
  const t2 = setup(
    (onPress) => {
      press2 = onPress
      return { front: async () => true, dispose: () => {} }
    },
    undefined,
    { overlay: ov2.make, padLock: lock2.make }
  )
  const w2 = await mount(t2.main, { host: mockHost({ settings: { volume: 15, overlayPadLock: 'off' } }) })
  press2({ action: 'open', foreground: '4242', orcaFront: false })
  await settle()
  assert.ok(!lock2.log.includes('engage'), 'the setting leaves the controller to the game')
  await w2.deactivate()

  const ov3 = fakeOverlay('failed')
  const lock3 = fakePadLock()
  let press3!: (p: HotkeyPress) => void
  const t3 = setup(
    (onPress) => {
      press3 = onPress
      return { front: async () => true, dispose: () => {} }
    },
    undefined,
    { overlay: ov3.make, padLock: lock3.make }
  )
  const w3 = await mount(t3.main, { host: mockHost({ settings: { volume: 15, overlayPadLock: 'auto' } }) })
  press3({ action: 'open', foreground: '4242', orcaFront: false })
  await settle()
  assert.ok(!lock3.log.includes('engage'), 'no overlay, nothing hidden')
  await w3.deactivate()

  // Not asked for: the controller is left alone (the setting is off by default).
  const ov4 = fakeOverlay()
  const lock4 = fakePadLock()
  let press4!: (p: HotkeyPress) => void
  const t4 = setup((onPress) => {
    press4 = onPress
    return { front: async () => true, dispose: () => {} }
  }, undefined, { overlay: ov4.make, padLock: lock4.make })
  const w4 = await mount(t4.main, { host: t4.host })
  press4({ action: 'open', foreground: '4242', orcaFront: false })
  await settle()
  assert.ok(!lock4.log.includes('engage'), 'off by default: nothing is hidden unless the person turned it on')
  await w4.deactivate()
})

test('pad lock: the panel says what is not covered, once; with everything covered, or the setting off, it says nothing', async () => {
  const cases = [['partial', /install-padlock\.ps1/], ['stuck', /still hear it/], ['off', /HidHide is not hiding/], ['nothing', /no controller/], ['failed', /could not set/], [null, /not installed/], ['locked', null]] as const
  for (const [result, says] of cases) {
    const ov = fakeOverlay()
    let press!: (p: HotkeyPress) => void
    const make = (() => (result ? { engage: async () => result, release: async () => {}, recover: async () => {} } : null)) as NonNullable<WorkerDeps['padLock']>
    const t = setup((onPress) => ((press = onPress), { front: async () => true, dispose: () => {} }), undefined, { overlay: ov.make, padLock: make })
    const worker = await mount(t.main, { host: mockHost({ settings: { volume: 15, overlayPadLock: 'auto' } }) })
    const notice = async () => ((await worker.request('state.get')) as WalkieState).notice
    press({ action: 'open', foreground: '4242', orcaFront: false })
    await new Promise((r) => setTimeout(r, 20))
    if (says) assert.match((await notice()) ?? '', says)
    else assert.equal(await notice(), null)
    await worker.deactivate()
  }
})

test('1.1 overlay: while it is open the keys and buttons act with the game in front, what is posted to panels reaches it, and its Esc closes it', async () => {
  let press!: (p: HotkeyPress) => void
  const ov = fakeOverlay()
  const t = setup(
    (onPress) => {
      press = onPress
      return { front: async () => true, dispose: () => {} }
    },
    undefined,
    { overlay: ov.make }
  )
  const worker = await mount(t.main, { host: t.host })
  const settle = () => new Promise((r) => setTimeout(r, 20))
  const state = async () => (await worker.request('state.get')) as WalkieState
  press({ action: 'nextBot', foreground: '4242', orcaFront: false })
  await settle()
  assert.equal((await state()).selected, 'Orion', 'overlay closed, game in front: ignored')
  ov.setOpen(true)
  press({ action: 'nextBot', foreground: '4242', orcaFront: false })
  await settle()
  assert.equal((await state()).selected, 'Atlas', 'overlay open: acts')
  assert.ok(ov.posted.some(([event, payload]) => event === 'state' && (payload as WalkieState).selected === 'Atlas'), 'the overlay hears the new state')
  // The overlay's page reaches the same handlers as Orca's panel, plus its own close.
  const handlers = ov.config().handlers
  assert.ok(handlers.has('state.get') && handlers.has('send') && handlers.has('ui.locale') && handlers.has('overlay.close'))
  assert.equal(((await handlers.get('state.get')!(undefined)) as WalkieState).selected, 'Atlas')
  assert.deepEqual(await handlers.get('overlay.close')!(undefined), { ok: true })
  assert.deepEqual(ov.log, ['close'])
  assert.equal(await worker.command('toggleAutoRead'), 'Auto-read off')
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('1.1 overlay: if it cannot open, the key brings Orca forward as before; Talk does not open the Orca panel while it is open', async () => {
  let press!: (p: HotkeyPress) => void
  const fronted: string[] = []
  const ov = fakeOverlay('failed')
  const t = setup(
    (onPress) => {
      press = onPress
      return { front: async (hwnd) => (fronted.push(hwnd), true), dispose: () => {} }
    },
    undefined,
    { overlay: ov.make }
  )
  const worker = await mount(t.main, { host: t.host })
  const settle = () => new Promise((r) => setTimeout(r, 30))
  press({ action: 'open', foreground: '4242', orcaFront: false })
  await settle()
  assert.deepEqual(ov.log, ['open 4242'])
  assert.deepEqual(fronted, ['0'], 'fell back to Orca')
  assert.ok(t.calls.some((c) => c[0] === 'plugin' && c[1] === 'open'))
  const opened = t.calls.filter((c) => c[0] === 'plugin' && c[1] === 'open').length
  ov.setOpen(true)
  await worker.command('talk')
  assert.equal(t.calls.filter((c) => c[0] === 'plugin' && c[1] === 'open').length, opened, "the overlay is the panel: Orca's is left alone")
  await worker.deactivate()
})

// ------------------------------------------------------------------ 1.2.0: D-pad and questions

const twoQuestions = () =>
  needsYou({
    question: {
      eventId: 'ev2',
      gist: 'Dos cosas.',
      decisions: [
        { question: '¿Publico?', replies: [{ label: 'Sí', recommended: true }, { label: 'No', recommended: false }] },
        { question: '¿Dónde?', replies: [{ label: 'Blog' }, { label: 'Redes' }], multi: true }
      ]
    }
  })

test('1.2.0 D-pad: it moves on a question only while the panel is open (or the overlay), never otherwise', async () => {
  let button!: (p: PadPress) => void
  const feedback: string[] = []
  const t = setup(undefined, undefined, {
    items: [twoQuestions()],
    pad: () => ({ available: () => true, onPress: (listener) => void (button = listener), feedback: (kind) => void feedback.push(kind), tap: () => {}, dispose: () => {} })
  })
  const worker = await mount(t.main, { host: t.host })
  const settle = () => new Promise((r) => setTimeout(r, 20))
  const ask = async () => ((await worker.request('state.get')) as WalkieState).ask!

  // No panel has said it is open: the D-pad does nothing, in a game or in Orca.
  button({ button: 'right', foreground: '4242', orcaFront: false })
  button({ button: 'right', foreground: '99', orcaFront: true })
  await settle()
  assert.equal((await ask()).current, 0)

  // The panel says it is shown, and Orca is in front: it moves.
  await worker.request('ui.visible', { visible: true })
  button({ button: 'right', foreground: '4242', orcaFront: false })
  await settle()
  assert.equal((await ask()).current, 0, 'the game in front: still ignored')
  button({ button: 'right', foreground: '99', orcaFront: true })
  await settle()
  assert.equal((await ask()).current, 1)
  button({ button: 'down', foreground: '99', orcaFront: true })
  await settle()
  assert.equal((await ask()).cursor, 0)
  assert.ok(feedback.includes('switched'))

  // The panel hides: nothing moves again.
  await worker.request('ui.visible', { visible: false })
  button({ button: 'left', foreground: '99', orcaFront: true })
  await settle()
  assert.equal((await ask()).current, 1)
  await worker.deactivate()
})

test('1.2.0 D-pad: with no question open it does nothing, and the panel requests move, tick and confirm', async () => {
  let button!: (p: PadPress) => void
  const t = setup(undefined, undefined, {
    items: [],
    pad: () => ({ available: () => true, onPress: (listener) => void (button = listener), feedback: () => {}, tap: () => {}, dispose: () => {} })
  })
  const worker = await mount(t.main, { host: t.host })
  await worker.request('ui.visible', { visible: true })
  button({ button: 'down', foreground: '99', orcaFront: true })
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(((await worker.request('state.get')) as WalkieState).ask, null)
  await worker.deactivate()

  const u = setup(undefined, undefined, { items: [twoQuestions()] })
  const w2 = await mount(u.main, { host: u.host })
  await w2.request('ui.visible', { visible: true })
  const ask = async () => ((await w2.request('state.get')) as WalkieState).ask!
  assert.equal(((await w2.request('ask.move', { direction: 'right' })) as WalkieState).ask!.current, 1)
  assert.equal(((await w2.request('ask.goto', { index: 0 })) as WalkieState).ask!.current, 0)
  // First question picked with Cross, then the multiple one ticked from the panel and confirmed.
  await w2.command('send')
  assert.equal((await ask()).decisions[0].picked?.[0], 'Sí')
  const ticked = (await w2.request('ask.choose', { index: 1, label: 'Redes' })) as WalkieState
  assert.deepEqual(ticked.ask!.decisions[1].ticked, [1])
  const done = (await w2.request('ask.submit', {})) as WalkieState
  assert.equal(done.ask, null)
  const send = u.calls.find((c) => c[1] === 'send')!
  assert.equal(send[send.indexOf('--chat') + 1], 'chat-item')
  await w2.deactivate()
})

test('1.2.0: Triangle confirms the ticked options of a multiple question instead of reading the answer again', async () => {
  const t = setup(undefined, undefined, { items: [twoQuestions()] })
  const worker = await mount(t.main, { host: t.host })
  await worker.request('ui.visible', { visible: true })
  await worker.request('ask.choose', { index: 0, label: 'No' }) // first question: picked, on to the multiple one
  await worker.request('ask.choose', { index: 1, label: 'Blog' })
  assert.equal(t.sends(), 0)
  await worker.command('listen')
  assert.equal(t.sends(), 1)
  assert.equal(((await worker.request('state.get')) as WalkieState).ask, null)
  await worker.deactivate()
})
