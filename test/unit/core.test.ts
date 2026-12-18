// The Orca-free core with fakes (test/unit/fakes.ts): CLI, voice, storage, settings.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { WalkieCore, ANSWER_TIMEOUT_MS, FOLLOW_MS, DEFAULT_SETTINGS, MAILBOX_GRACE_MS, readSettings, type WalkieState } from '../../src/core.ts'
import { answerMail, FakeCliError, fakeCli, fakeStore, fakeTimers, gate, instantSleep, tick } from './fakes.ts'

/** A voice whose `speak` lasts until `finish()` or `stop()`. */
function fakeVoice(options: { instant?: boolean } = {}) {
  const spoken: { text: string; lang: string; volume: number }[] = []
  let release: (() => void) | null = null
  const voice = {
    speaking: false,
    stops: 0,
    speak(text: string, lang: 'es' | 'en', s: { volume: number }) {
      spoken.push({ text, lang, volume: s.volume })
      if (options.instant) return Promise.resolve(true)
      voice.speaking = true
      return new Promise<boolean>((resolve) => {
        release = () => {
          voice.speaking = false
          release = null
          resolve(true)
        }
      })
    },
    stop() {
      voice.stops++
      release?.()
    },
    finish() {
      release?.()
    }
  }
  return { voice, spoken }
}

function setup(options: { storage?: Record<string, unknown>; settings?: Record<string, unknown>; now?: () => number; slowVoice?: boolean } = {}) {
  const f = fakeCli()
  const s = fakeStore(options.storage)
  const t = fakeTimers()
  const { voice, spoken } = fakeVoice({ instant: !options.slowVoice })
  const settings: Record<string, unknown> = { volume: 15, ...options.settings }
  const states: WalkieState[] = []
  const core = new WalkieCore({
    cli: f.cli,
    voice,
    store: s.store,
    settings: { get: async () => ({ ...settings }), set: async (k, v) => void (settings[k] = v) },
    now: options.now,
    setTimer: t.setTimer,
    sleep: instantSleep
  })
  core.onChange((st) => void states.push(st))
  return { core, f, s, t, voice, spoken, settings, states }
}

const tabChats = [
  { id: 'home-Orion', title: 'Home', lastActivityAt: 1, home: true, closed: false },
  { id: 'c-garden', title: 'Garden', lastActivityAt: 8, home: false, closed: false },
  { id: 'c-notab', title: 'Old notes', lastActivityAt: 9, home: false, closed: false }
]

test('tabs: agent list fails while on another chat: the press goes back to Home', async () => {
  let now = 1_000_000
  const t = setup({ now: () => now })
  await t.core.start()
  t.f.cli.chats.Orion = tabChats
  t.f.cli.agents = ['c-garden']
  await t.core.stepChat(1)
  assert.equal(t.core.state().chat?.title, 'Garden')
  now += 60_000
  t.f.cli.agentsError = new FakeCliError('timeout', 'too slow')
  const r = await t.core.stepChat(1)
  assert.deepEqual([r.moved, r.state.chat?.home, r.state.chat?.total], [true, true, 1])
  assert.match(r.state.notice ?? '', /too slow/)
})

test('tabs: with one Walkie chat per bot, Home comes first after it, with or without a tab', async () => {
  const t = setup({ settings: { chat: 'dedicated' }, storage: { journal: { v: 1, handle: null, closing: [], pending: {}, held: [], seen: [], answers: {}, chats: { Orion: 'c-walkie' } } } })
  await t.core.start()
  t.f.cli.chats.Orion = [...tabChats, { id: 'c-walkie', title: 'Walkie', lastActivityAt: 7, home: false, closed: false }]
  t.f.cli.agents = ['c-garden']
  const titles: (string | undefined)[] = []
  for (let i = 0; i < 3; i++) titles.push((await t.core.stepChat(1)).state.chat?.title)
  assert.deepEqual(titles, ['Home', 'Garden', 'Walkie'])
})

test('settings: defaults, and wrong values keep the default', () => {
  assert.deepEqual(readSettings({}), DEFAULT_SETTINGS)
  const s = readSettings({ chat: 'dedicated', engine: 'nope', rate: 20, volume: 'loud', voiceEs: '  ', autoRead: false })
  assert.deepEqual([s.chat, s.engine, s.rate, s.volume, s.voiceEs, s.autoRead], ['dedicated', 'edge', 20, 100, 'es-AR-ElenaNeural', false])
})

test('1.2.4: a long wait ends quietly: no "No answer" error on the card', async () => {
  let now = 1_000
  const t = setup({ now: () => now })
  await t.core.start()
  await t.core.setDraft('hola')
  await t.core.send()
  await tick()
  assert.equal(t.core.state().status, 'waiting')
  now += ANSWER_TIMEOUT_MS + 1
  t.f.timeout()
  await tick(60)
  assert.notEqual(t.core.state().status, 'error')
  assert.doesNotMatch(t.core.state().detail, /No answer|Sin respuesta/)
})

test('1.2.2: a background start does not wait for a slow bot list', async () => {
  const t = setup()
  const slow = gate()
  const list = t.f.cli.listBots
  t.f.cli.listBots = async () => {
    await slow.promise
    return list()
  }
  await t.core.start({ background: true }) // returns while the Orca CLI is still busy
  assert.equal(t.core.state().selected, null)
  slow.open()
  await tick()
  assert.equal(t.core.state().selected, 'Orion')
})

test('loads bots, selects the first active one and cycles skipping paused bots', async () => {
  const t = setup()
  await t.core.start()
  assert.equal(t.core.state().selected, 'Orion')
  await tick()
  assert.equal(t.core.state().detail, 'Ready.')
  assert.equal((await t.core.nextBot()).selected, 'Atlas')
  await tick()
  assert.equal((await t.core.nextBot()).selected, 'Orion')
  await tick()
  assert.equal((await t.core.previousBot()).selected, 'Atlas')
  await tick()
  assert.deepEqual(t.spoken.map((s) => `${s.text}/${s.lang}`), ['Atlas/en', 'Orion/es', 'Atlas/en'], 'each name in its language')
  // Rapid switching ends on the bot it lands on; nothing older speaks after it.
  t.core.select('Orion', true)
  t.core.select('Atlas', true)
  t.core.select('Orion', true)
  await tick()
  assert.deepEqual(t.spoken.slice(3).map((s) => s.text), ['Orion'])
  assert.equal(t.s.data.selected, 'Orion')
  await t.core.dispose()
})

test('send -> waiting -> answer read aloud, with no mailbox', async () => {
  const t = setup()
  await t.core.start()
  t.core.setDraft('Hola Orion, ¿qué color usarías para un avatar?')
  const { outcome, state } = await t.core.send()
  assert.equal(outcome, 'sent')
  assert.deepEqual([state.status, state.detail, state.draft], ['waiting', 'Waiting for Orion…', ''])
  assert.ok(t.states.some((s) => s.status === 'sending'))
  const [sent] = t.f.sent
  assert.deepEqual([sent.chat, sent.body], ['home-Orion', 'Hola Orion, ¿qué color usarías para un avatar?'], 'the words as they are, with no note around them')
  t.f.chats.say('home-Orion', 'Elijo el **rojo bermellón**: se lee a 32 px.')
  await tick()
  assert.equal(t.core.state().answer?.text, 'Elijo el **rojo bermellón**: se lee a 32 px.')
  assert.deepEqual(t.spoken.at(-1), { text: 'Elijo el rojo bermellón: se lee a 32 px.', lang: 'es', volume: 15 })
  assert.equal(t.core.state().detail, 'Done.')
  assert.equal(t.f.count('create'), 0, 'a message needs no mailbox')
  await t.core.dispose()
})

test('onArrival: told once per answer, after the state change, for the first answer and for a bot not selected', async () => {
  const t = setup()
  await t.core.start()
  const told: string[] = []
  t.core.onArrival((bot) => told.push(`${bot}:${t.core.state().answer?.text ?? '-'}`))
  t.core.setDraft('Hola Orion')
  const { outcome } = await t.core.send()
  assert.equal(outcome, 'sent')
  t.f.chats.say('home-Orion', 'first ever')
  await tick()
  assert.deepEqual(told, ['Orion:first ever'])
  await t.core.dispose()
})

test('#8 a send keeps text typed while it was sending', async () => {
  const t = setup({ settings: { autoRead: false } })
  await t.core.start()
  t.core.setDraft('first')
  t.f.cli.sendGate = gate()
  const sending = t.core.send()
  await tick()
  t.core.setDraft('follow-up')
  t.f.cli.sendGate.open()
  const { outcome, state } = await sending
  assert.equal(outcome, 'sent')
  assert.equal(state.draft, 'follow-up')
  assert.equal(t.s.data.draft, 'follow-up')
  await t.core.dispose()
})

test('#8 a failed send keeps the text; the text and revision sent are what count', async () => {
  const t = setup()
  await t.core.start()
  t.core.setDraft('what the box shows', 4)
  t.f.cli.sendErrors.push(new FakeCliError('bot_busy', 'Orion is busy'))
  let r = await t.core.send('what the box shows', 4)
  assert.equal(r.outcome, 'failed')
  assert.equal(r.state.detail, 'Could not send to Orion: Orion is busy')
  assert.equal(r.state.draft, 'what the box shows')
  r = await t.core.send('what the box shows', 4)
  assert.equal(r.outcome, 'sent')
  assert.ok(t.f.sent.at(-1)!.body.endsWith('what the box shows'))
  assert.equal(r.state.draft, '', 'revision 4 was the one sent: cleared')
  assert.equal((await t.core.send('   ', 5)).outcome, 'empty')
  await t.core.dispose()
})

test('#8/B one Send at a time; a second press (panel and shortcut) is a no-op', { timeout: 3000 }, async () => {
  const t = setup({ settings: { autoRead: false } })
  await t.core.start()
  t.core.setDraft('hola', 1)
  t.f.cli.sendGate = gate()
  const first = t.core.send('hola', 1)
  await tick()
  const second = await t.core.send() // the Orca shortcut for the same press
  assert.equal(second.outcome, 'busy')
  t.f.cli.sendGate.open()
  assert.equal((await first).outcome, 'sent')
  const third = await t.core.send() // arriving after the first finished
  assert.equal(third.outcome, 'already', 'revision 1 was sent: nothing to send twice')
  assert.equal(t.f.sent.length, 1)
  assert.equal(third.state.status, 'waiting', 'no error shown for the no-op')
  await t.core.dispose()
})

test('#9 Stop during one answer never lets a queued answer start', async () => {
  const t = setup({ slowVoice: true })
  await t.core.start()
  await t.core.send('Hello Orion')
  t.core.select('Atlas')
  await t.core.send('Hello Atlas')
  t.f.chats.say('home-Orion', 'first answer')
  t.f.chats.say('home-Atlas', 'second answer')
  await tick()
  assert.deepEqual(t.spoken.map((s) => s.text), ['Orion: first answer.'], 'the second waits in the queue')
  assert.equal(t.core.state().speaking, true)
  t.core.stop()
  await tick()
  assert.deepEqual(t.spoken.map((s) => s.text), ['Orion: first answer.'], 'the queued answer was cancelled')
  assert.equal(t.core.state().speaking, false)
  await t.core.dispose()
})

test('#9 switching bots cancels queued speech; speaking is set for any bot', async () => {
  const t = setup({ slowVoice: true })
  await t.core.start()
  await t.core.send('Hi Orion')
  t.core.select('Atlas')
  t.f.chats.say('home-Orion', 'answer')
  await tick()
  const state = t.core.state()
  assert.equal(state.selected, 'Atlas')
  assert.equal(state.status, 'idle', 'the selected bot is not the one speaking')
  assert.equal(state.speaking, true, 'but Stop applies')
  await t.core.nextBot() // switch: stops Orion, announces the next bot
  await tick()
  assert.deepEqual(t.spoken.map((s) => s.text), ['Orion: answer.', 'Orion'])
  t.voice.finish()
  await tick()
  assert.equal(t.core.state().speaking, false)
  await t.core.dispose()
})

test('#10 a dedicated chat the CLI lists as closed (or no longer lists) is dropped', async () => {
  const t = setup({ settings: { chat: 'dedicated', autoRead: false }, storage: { journal: { v: 1, handle: null, closing: [], pending: {}, held: [], seen: [], answers: {}, chats: { Orion: 'old-chat' } } } })
  await t.core.start()
  t.f.cli.chats.Orion = [{ id: 'old-chat', title: 'x', lastActivityAt: 1, home: false, closed: true }]
  await t.core.send('Hola')
  assert.ok(t.f.log.includes('send Orion from term_1 chat new'))
  assert.equal(t.f.sent[0].subject, 'Walkie')
  t.f.deliver('term_1', answerMail('msg_1', 'Orion', 'ok', { chatId: 'new-chat' }))
  await tick()
  t.f.cli.chats.Orion = [{ id: 'new-chat', title: 'x', lastActivityAt: 2, home: false, closed: false }]
  await t.core.send('Otra')
  assert.deepEqual([t.f.sent[1].chat, t.f.sent[1].from], ['new-chat', ''], 'straight to the chat that was opened')
  await t.core.dispose()
})

test('#10 if bot chats fails, the known chat is kept', async () => {
  const t = setup({ settings: { chat: 'dedicated' }, storage: { journal: { v: 1, handle: null, closing: [], pending: {}, held: [], seen: [], answers: {}, chats: { Orion: 'c1' } } } })
  await t.core.start()
  t.f.cli.chatsError = new FakeCliError('timeout')
  assert.equal((await t.core.send('Hola')).outcome, 'sent')
  assert.equal(t.f.sent[0].chat, 'c1')
  await t.core.dispose()
})

test('V4 Talk only asks the UI to focus its box; nothing presses keys', async () => {
  let now = 1_000
  const t = setup({ now: () => now })
  await t.core.start()
  const heard: unknown[] = []
  t.core.onFocus((r) => void heard.push(r))
  t.core.requestFocus()
  assert.deepEqual(heard, [{ at: 1_000 }])
  assert.deepEqual(t.core.state().focus, { at: 1_000 })
  t.core.focusDone(true)
  assert.equal(t.core.state().focus, null)
  assert.equal('startDictation' in t.core.state(), false)
  await t.core.dispose()
})

test('V7 dedicated mode: a second send before the new chat is known is refused with a clear message', async () => {
  const t = setup({ settings: { chat: 'dedicated', autoRead: false } })
  await t.core.start()
  assert.equal((await t.core.send('Primera')).outcome, 'sent')
  const r = await t.core.send('Segunda')
  assert.equal(r.outcome, 'wait')
  assert.equal(r.state.notice, "Wait for Orion's first answer in its dedicated chat.")
  assert.equal(t.f.sent.length, 1)
  t.f.deliver('term_1', answerMail('msg_1', 'Orion', 'ok', { chatId: 'orion-dedicated' }))
  await tick()
  t.f.cli.chats.Orion = [{ id: 'orion-dedicated', title: 'x', lastActivityAt: 1, home: false, closed: false }]
  assert.equal((await t.core.send('Segunda')).outcome, 'sent')
  assert.equal(t.f.sent[1].chat, 'orion-dedicated')
  await t.core.dispose()
})

test('V7 a stored dedicated chat that is the Home Chat is never used as dedicated', async () => {
  const t = setup({ settings: { chat: 'dedicated', autoRead: false }, storage: { journal: { v: 1, handle: null, closing: [], pending: {}, held: [], seen: [], answers: {}, chats: { Orion: 'home-id' } } } })
  await t.core.start()
  t.f.cli.chats.Orion = [{ id: 'home-id', title: 'Home', lastActivityAt: 1, home: true, closed: false }]
  await t.core.send('Hola')
  assert.equal(t.f.sent[0].chat, 'new')
  assert.deepEqual(t.core.journal().chats, {})
  await t.core.dispose()
})

test('V8 two answers from one bot in one batch are both read, each with its own text', async () => {
  const t = setup()
  await t.core.start()
  await t.core.send('Uno')
  await t.core.send('Dos')
  t.f.chats.say('home-Orion', 'first')
  t.f.chats.say('home-Orion', 'second')
  await tick()
  assert.deepEqual(t.spoken.map((x) => x.text), ['first.', 'second.'])
  assert.equal(t.core.state().answer?.text, 'second', 'Listen replays the last one')
  await t.core.dispose()
})

test('listen reads the last answer again; toggleAutoRead flips the setting', async () => {
  const t = setup({ storage: { selected: 'Atlas', journal: { v: 1, handle: null, closing: [], pending: {}, held: [], seen: [], answers: { Atlas: { text: '# Done\n\nAll **good**.', subject: 'x', at: 1, messageId: 'm' } }, chats: {} } } })
  await t.core.start()
  await t.core.listen()
  await tick()
  assert.equal(t.spoken.at(-1)?.text, 'Done. All good.')
  assert.equal((await t.core.toggleAutoRead()).autoRead, false)
  assert.equal(t.settings.autoRead, false)
  await t.core.dispose()
})

test('an answer from another bot is read with its name first', async () => {
  const t = setup()
  await t.core.start()
  await t.core.send('Hello Orion')
  t.core.select('Atlas')
  t.f.chats.say('home-Orion', 'Use red.')
  await tick()
  assert.equal(t.spoken.at(-1)?.text, 'Orion: Use red.')
  await t.core.dispose()
})

test('a restart with pending answers keeps waiting in the same mailbox', async () => {
  const t = setup({ storage: { journal: { v: 1, handle: 'term_old', closing: [], pending: { msg_9: { bot: 'Atlas', at: Date.now(), mailbox: 'term_old', chatMode: 'home', chatId: null } }, held: [], seen: [], answers: {}, chats: {} } } })
  await t.core.start()
  await tick()
  assert.ok(t.f.log.includes('peek term_old'))
  t.f.deliver('term_old', answerMail('msg_9', 'Atlas', 'Tu saldo está al día.'))
  await tick()
  assert.equal(t.spoken.at(-1)?.text, 'Atlas: Tu saldo está al día.')
  await t.core.dispose()
})

test('final V5 a revision is sent once across paths: the panel request after the shortcut is a no-op', async () => {
  const t = setup({ settings: { autoRead: false } })
  await t.core.start()
  t.core.setDraft('hola', 1)
  assert.equal((await t.core.send()).outcome, 'sent') // the Orca shortcut, with the worker's revision
  const panel = await t.core.send('hola', 1) // the panel's request for the same press, arriving later
  assert.equal(panel.outcome, 'already')
  assert.equal(t.f.sent.length, 1)
  // A newer revision is a new message; a failed send releases its revision for a retry.
  t.core.setDraft('otra cosa', 2)
  t.f.cli.sendErrors.push(new FakeCliError('bot_busy'))
  assert.equal((await t.core.send('otra cosa', 2)).outcome, 'failed')
  assert.equal((await t.core.send('otra cosa', 2)).outcome, 'sent')
  assert.equal(t.f.sent.length, 2)
  assert.equal(t.core.state().revision, 2, 'the UI continues counting from here after a reload')
  await t.core.dispose()
})
