import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Box, type Aim } from '../../src/box.ts'
import { WalkieCore } from '../../src/core.ts'
import { parseBots, type BotList } from '../../src/bots.ts'
import { draftForLine } from '../../panel/phase.ts'
import { BOTS, FakeCliError, fakeCli, fakeStore, fakeTimers, gate, instantSleep, tick } from './fakes.ts'

const orion: Aim = { bot: 'Orion', chat: null, ask: null }
const atlas: Aim = { bot: 'Atlas', chat: null, ask: null }

function setup(storage: Record<string, unknown> = {}) {
  const f = fakeCli()
  const s = fakeStore(storage)
  const t = fakeTimers()
  const core = new WalkieCore({
    cli: f.cli,
    voice: { speaking: false, speak: async () => true, stop() {} },
    store: s.store,
    settings: { get: async () => ({ autoRead: false, spokenHint: false }), set: async () => {} },
    setTimer: t.setTimer,
    sleep: instantSleep
  })
  return { f, s, t, core }
}

test('box: the first words fix the destination, later edits keep it, an empty box has none', () => {
  const b = new Box()
  b.write('Hola', orion)
  b.write('Hola a todos', atlas)
  assert.equal(b.aim, orion)
  b.write('', atlas)
  assert.equal(b.aim, null)
})

test('box: words for someone else wait behind, whole, and come back when it is free', () => {
  const b = new Box()
  b.write('Hola', orion)
  assert.equal(b.place({ text: 'qué tal', aim: { ...orion } }), true)
  assert.equal(b.place({ text: 'Otra cosa', aim: atlas }), false)
  assert.equal(b.text, 'Hola qué tal')
  assert.equal(b.next(), false, 'taken')
  b.take()
  assert.equal(b.next(), true)
  assert.deepEqual([b.text, b.aim], ['Otra cosa', atlas])
})

test('a bot that only a server out of reach has stays listed, and nothing picks another one or forgets it', async () => {
  const t = setup({ selected: 'Nova@studio' })
  const nova = { name: 'Nova', id: 'n', paused: false, specialty: '', server: { name: 'Studio', on: 'studio' } }
  let list: BotList = [...BOTS, nova]
  t.f.cli.listBots = async () => list
  await t.core.start()
  list = Object.assign([...BOTS], { unreachable: ['Studio'] })
  await t.core.refreshBots()
  const s = t.core.state()
  assert.deepEqual([s.selected, s.bots.find((b) => b.key === 'Nova@studio')?.away], ['Nova@studio', true])
  // Gone from a server that does answer: another one is shown, the pick is kept for when it is back.
  list = [...BOTS]
  await t.core.refreshBots()
  assert.equal(t.core.state().selected, 'Orion')
  assert.equal(t.s.data.selected, 'Nova@studio')
  list = [...BOTS, nova]
  await t.core.refreshBots()
  assert.equal(t.core.state().selected, 'Nova@studio')
  await t.core.dispose()
})

test('words for a bot that is gone are kept and never sent to the one on screen', async () => {
  const t = setup({ selected: 'Vega', draft: 'Hola', draftFor: { box: { text: 'Hola', aim: { ...orion, bot: 'Vega' } } } })
  await t.core.start()
  assert.equal(t.core.state().selected, 'Orion')
  assert.equal((await t.core.send()).outcome, 'failed')
  assert.deepEqual([t.f.sent.length, t.core.state().draft], [0, 'Hola'])
  assert.match(t.core.state().notice ?? '', /Vega/)
  await t.core.dispose()
})

test('parseBots gives the servers that did not answer', () => {
  const list = parseBots({ bots: [{ name: 'Orion', id: '1' }], unreachable: [{ name: 'Studio' }] })
  assert.deepEqual(list.unreachable, ['Studio'])
})

test('what is going out is not in the box; Circle then deletes nothing, and a late edit of it does not come back', async () => {
  const t = setup()
  await t.core.start()
  const wait = gate()
  t.f.cli.sendGate = wait
  t.core.setDraft('Hola', 1)
  const sending = t.core.send('Hola', 1)
  await tick()
  assert.equal(t.core.state().draft, '')
  assert.equal(t.core.clearDraft(), false)
  t.core.setDraft('Hola', 1) // the panel's own sync of it, late
  assert.equal(t.core.state().draft, '')
  wait.open()
  assert.equal((await sending).outcome, 'sent')
  assert.equal(t.core.state().draft, '')
  await t.core.dispose()
})

test('a failed send of a bot that is no longer on screen is told', async () => {
  const t = setup()
  await t.core.start()
  const wait = gate()
  t.f.cli.sendGate = wait
  t.f.cli.sendErrors.push(new FakeCliError('boom', 'no route'))
  t.core.setDraft('Hola', 1)
  const sending = t.core.send()
  await tick()
  t.core.select('Atlas')
  wait.open()
  assert.equal((await sending).outcome, 'failed')
  const s = t.core.state()
  assert.match(s.notice ?? '', /Orion.*no route/)
  assert.deepEqual([s.draft, s.draftFor?.bot, s.draftFor?.elsewhere], ['Hola', 'Orion', true])
  await t.core.dispose()
})

test('words said to one decision of a question that closes before the rest is answered come back', async () => {
  const t = setup()
  t.f.cli.asks.Orion = [{ bot: 'Orion', item: 1, title: '', eventId: 'e1', chatId: 'c1', context: '', decisions: [{ question: 'A?', options: [] }, { question: 'B?', options: [] }] }] as never
  await t.core.start()
  await tick()
  t.core.setDraft('Primera', 1)
  assert.equal((await t.core.send()).outcome, 'picked')
  assert.equal(t.core.state().draft, '')
  t.f.cli.asks.Orion = []
  await t.core.refreshAsk('Orion')
  const s = t.core.state()
  assert.deepEqual([s.draft, s.draftFor?.lost], ['Primera', 'question'])
  assert.equal(t.f.sent.length, 0)
  await t.core.dispose()
})

test('the line over the box appears only when the words are not for what is on screen', () => {
  const view = { bot: 'Orion', server: null, chat: null, answers: false, elsewhere: false, lost: null, aside: false }
  assert.equal(draftForLine(null, 0, 'en'), null)
  assert.equal(draftForLine(view, 0, 'en'), null)
  assert.equal(draftForLine({ ...view, elsewhere: true, server: 'Studio', chat: 'Garden' }, 0, 'en'), 'Message for Orion · Studio · Garden')
  assert.equal(draftForLine({ ...view, elsewhere: true, answers: true }, 1, 'es'), 'Respuesta a la pregunta de Orion · 1 más sin enviar')
})
