// 0.4.0: a bot's open question answered with Cross, one voice per bot, silence while the owner
// dictates, and the bots' Orca avatars.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { readFileSync } from 'node:fs'
import { symlink } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { forgetAvatarIndex, readAvatar, readLocalBots, readServerAvatar } from '../../src/avatars.ts'
import { parseAsks, type Ask } from '../../src/bots.ts'
import { ASK_POLL_MS, WalkieCore, type WalkieState, type Settings } from '../../src/core.ts'
import { defaultVoiceFor, edgeVoice, VOICES, voiceFor } from '../../src/voices.ts'
import { answerMail, FakeCliError, fakeCli, fakeStore, fakeTimers, gate, instantSleep, tick } from './fakes.ts'

const ask = (over: Partial<Ask> = {}): Ask => ({
  bot: 'Orion',
  item: 7,
  title: 'Avatar nuevo',
  eventId: 'ev1',
  chatId: 'chat-item',
  context: 'Tengo dos versiones.',
  decisions: [{ question: '¿Cuál dejo?', options: [{ label: 'La roja', recommended: true }, { label: 'La azul', recommended: false }] }],
  ...over
})

function setup(options: { settings?: Record<string, unknown>; storage?: Record<string, unknown>; slow?: boolean } = {}) {
  const f = fakeCli()
  const s = fakeStore(options.storage)
  const t = fakeTimers()
  const spoken: { text: string; lang: string; es: string; en: string }[] = []
  let release: (() => void) | null = null
  const voice = {
    speaking: false,
    stops: 0,
    speak(text: string, lang: 'es' | 'en', st: Settings) {
      spoken.push({ text, lang, es: st.voiceEs, en: st.voiceEn })
      if (!options.slow) return Promise.resolve(true)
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
    }
  }
  const settings: Record<string, unknown> = { volume: 15, ...options.settings }
  const core = new WalkieCore({
    cli: f.cli,
    voice,
    store: s.store,
    settings: { get: async () => ({ ...settings }), set: async (k, v) => void (settings[k] = v) },
    setTimer: t.setTimer,
    sleep: instantSleep
  })
  const states: WalkieState[] = []
  core.onChange((st) => void states.push(st))
  return { core, f, s, t, voice, spoken, states }
}

// ------------------------------------------------------------------ questions

test('parseAsks reads the live shape: only needs-you items with a question, buttons and the marked one', () => {
  const fixture = JSON.parse(readFileSync(new URL('../fixtures/needs-you.json', import.meta.url), 'utf8'))
  const asks = parseAsks(fixture.result, 'Sage')
  assert.equal(asks.length, 1)
  assert.deepEqual(asks[0], {
    bot: 'Sage',
    item: 125,
    title: 'Post de ejemplo',
    eventId: 'e2634',
    chatId: 'chat-item-1',
    context: 'Contexto.',
    decisions: [{ question: '¿Publico el post a las 15:00?', options: [{ label: 'Publicá', recommended: true }, { label: 'Esperá', recommended: false }] }]
  })
})

test('a question of the selected bot shows in the state, is read aloud once and badges the bot', async () => {
  const t = setup()
  t.f.cli.asks.Orion = [ask()]
  await t.core.start()
  await tick()
  const state = t.core.state()
  assert.equal(state.ask?.item, 7)
  assert.equal(state.ask?.canAccept, true)
  assert.equal(state.bots.find((b) => b.name === 'Orion')?.asking, true)
  assert.equal(state.bots.find((b) => b.name === 'Atlas')?.asking, false)
  assert.equal(t.spoken.length, 1)
  assert.match(t.spoken[0].text, /^Orion pregunta: ¿Cuál dejo\? Opciones: La roja, recomendada; La azul\. Cruz acepta la recomendada\.$/)
  // The poll finds the same question: not read again.
  t.t.fire(ASK_POLL_MS)
  await tick()
  assert.equal(t.spoken.length, 1)
  await t.core.dispose()
})

test('1.2.5: the questions of every bot are listed, not just the selected one, and a failed read keeps the last known', async () => {
  const t = setup({ settings: { autoRead: false } })
  t.f.cli.asks.Atlas = [ask({ bot: 'Atlas', item: 9 })]
  await t.core.start()
  await tick()
  assert.equal(t.core.state().selected, 'Orion')
  // Atlas is read on the first polls (two other bots per poll), without selecting it.
  t.t.fire(ASK_POLL_MS)
  await tick(40)
  assert.equal(t.core.state().bots.find((b) => b.name === 'Atlas')?.asking, true)
  assert.equal(t.core.state().bots.find((b) => b.name === 'Sleepy')?.asking, false, 'a paused bot is not polled')
  assert.equal(t.f.count('bot asks Sleepy'), 0)
  // Orca is slow or failing: the question stays shown.
  t.f.cli.asksError = new FakeCliError('timeout')
  t.t.fire(ASK_POLL_MS)
  await tick(40)
  assert.equal(t.core.state().bots.find((b) => b.name === 'Atlas')?.asking, true)
  await t.core.dispose()
})

test('1.2.5: a start with a slow Orca shows the last known bots and questions at once', async () => {
  const known = { bots: [{ name: 'Orion', id: '1', paused: false, specialty: 'x' }, { name: 'Atlas', id: '3', paused: false, specialty: 'y' }], asks: { Atlas: ask({ bot: 'Atlas', item: 9 }) } }
  const t = setup({ settings: { autoRead: false }, storage: { selected: 'Orion', lastKnown: known } })
  const slow = gate()
  t.f.cli.listBots = async () => {
    await slow.promise
    return known.bots
  }
  await t.core.start({ background: true }) // ready now, Orca still answering
  const state = t.core.state()
  assert.deepEqual(state.bots.map((b) => [b.name, b.asking]), [['Orion', false], ['Atlas', true]])
  slow.open()
  await tick(40)
  assert.equal(t.core.state().bots.length, 2)
  await t.core.dispose()
})

test('1.2.7: the bots come from their own folders when `orca bot list` never answers, and the panel is not kept waiting', async () => {
  const root = mkdtempSync(path.join(process.cwd(), 'scratch-bots-'))
  try {
    for (const [dir, meta] of [['punky', { id: 'p1', name: 'Punky' }], ['wall-e', { id: 'w1', name: 'WALL-E' }], ['broken', 'not json']] as const) {
      mkdirSync(path.join(root, dir))
      writeFileSync(path.join(root, dir, 'bot.json'), typeof meta === 'string' ? meta : JSON.stringify(meta))
    }
    mkdirSync(path.join(root, 'no-meta'))
    assert.deepEqual((await readLocalBots(root)).map((b) => [b.name, b.id, b.paused]), [['Punky', 'p1', false], ['WALL-E', 'w1', false]])
    assert.deepEqual(await readLocalBots(path.join(root, 'missing')), [])

    const t = setup({ settings: { autoRead: false } })
    const never = gate()
    t.f.cli.listBots = async () => {
      await never.promise // the command that takes a minute
      return []
    }
    const again = new WalkieCore({ cli: t.f.cli, voice: t.voice, store: t.s.store, settings: { get: async () => ({}), set: async () => {} }, setTimer: t.t.setTimer, sleep: instantSleep, localBots: () => readLocalBots(root) })
    const told: string[][] = []
    again.onChange((s) => void told.push(s.bots.map((b) => b.name)))
    await again.start({ background: true })
    assert.deepEqual(told.find((l) => l.length), ['Punky', 'WALL-E'], 'the panel is told the known bots at once')
    assert.deepEqual(again.state().bots.map((b) => b.name), ['Punky', 'WALL-E'])
    assert.equal(again.state().selected, 'Punky')
    never.open()
    await tick(40)
    assert.deepEqual(again.state().bots.map((b) => b.name), ['Punky', 'WALL-E'], 'an empty answer never wipes the known list')
    await again.dispose()
    await t.core.dispose()
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('Cross accepts the recommended option: the answer goes to the item chat and is not offered again', async () => {
  const t = setup({ settings: { autoRead: false } })
  t.f.cli.asks.Orion = [ask()]
  await t.core.start()
  const { outcome, state } = await t.core.acceptAsk()
  assert.equal(outcome, 'answered')
  assert.equal(t.f.sent.length, 1)
  assert.equal(t.f.sent[0].bot, 'Orion')
  assert.equal(t.f.sent[0].chat, 'chat-item', 'the answer goes where the question was asked')
  assert.equal(t.f.sent[0].body, 'Sobre «¿Cuál dejo?»: La roja.')
  assert.equal(t.f.sent[0].subject, 'Re: Avatar nuevo')
  assert.equal(state.ask, null)
  assert.equal(state.status, 'waiting')
  // Orca still lists the question until the bot moves the item: the poll must not bring it back.
  t.t.fire(ASK_POLL_MS)
  await tick()
  assert.equal(t.core.state().ask, null)
  assert.equal((await t.core.acceptAsk()).outcome, 'none')
  assert.equal(t.f.sent.length, 1)
  await t.core.dispose()
})

test('Cross from the panel names the question it shows: a different one is not answered', async () => {
  const t = setup({ settings: { autoRead: false } })
  t.f.cli.asks.Orion = [ask()]
  await t.core.start()
  const refused = await t.core.acceptAsk('some-older-question')
  assert.equal(refused.outcome, 'changed')
  assert.equal(t.f.sent.length, 0)
  const shown = t.core.state().ask!.eventId
  assert.equal((await t.core.acceptAsk(shown)).outcome, 'answered')
  await t.core.dispose()
})

test('a tap chooses another option; an unmarked question is never answered by Cross', async () => {
  const t = setup({ settings: { autoRead: false }, storage: { locale: 'es-AR' } })
  const plain = ask({ decisions: [{ question: '¿Cuál dejo?', options: [{ label: 'Una', recommended: false }, { label: 'Otra', recommended: false }] }] })
  t.f.cli.asks.Orion = [plain]
  await t.core.start()
  assert.equal(t.core.state().ask?.canAccept, false)
  const refused = await t.core.acceptAsk()
  assert.equal(refused.outcome, 'no-recommended')
  assert.equal(t.f.sent.length, 0)
  assert.match(t.core.state().notice ?? '', /No hay una opción marcada/)
  const chosen = await t.core.chooseOption(0, 'Otra')
  assert.equal(chosen.outcome, 'answered')
  assert.equal(t.f.sent[0].body, 'Sobre «¿Cuál dejo?»: Otra.')
  await t.core.dispose()
})

test('several decisions are answered one after another; one without a marked option is never picked blind', async () => {
  const t = setup({ settings: { autoRead: false } })
  const two = ask({
    decisions: [
      { question: '¿Publico?', options: [{ label: 'Sí', recommended: true }, { label: 'No', recommended: false }] },
      { question: '¿Cuándo?', options: [{ label: 'Hoy', recommended: false }, { label: 'Mañana', recommended: true }] }
    ]
  })
  t.f.cli.asks.Orion = [two]
  await t.core.start()
  // Cross confirms the highlighted option of the question on screen, then moves to the next one.
  assert.equal((await t.core.acceptAsk()).outcome, 'picked')
  assert.equal(t.core.state().ask?.current, 1)
  assert.equal(t.f.sent.length, 0)
  assert.equal((await t.core.acceptAsk()).outcome, 'answered')
  assert.equal(t.f.sent[0].body, 'Sobre «¿Publico?»: Sí.\nSobre «¿Cuándo?»: Mañana.')
  t.f.cli.asks.Orion = [ask({ eventId: 'ev2', decisions: [two.decisions[0], { question: '¿Dónde?', options: [{ label: 'Acá', recommended: false }] }] })]
  await t.core.refreshAsk('Orion')
  assert.equal((await t.core.acceptAsk()).outcome, 'picked')
  assert.equal((await t.core.acceptAsk()).outcome, 'no-recommended', 'nothing is marked in the second one: no blind pick')
  assert.equal(t.f.sent.length, 1)
  await t.core.dispose()
})

test('an answer is taken from Orca as it is now: a question answered elsewhere is not answered again', async () => {
  const t = setup({ settings: { autoRead: false } })
  t.f.cli.asks.Orion = [ask()]
  await t.core.start()
  t.f.cli.asks.Orion = [] // the owner tapped the card in Orca meanwhile
  assert.equal((await t.core.acceptAsk()).outcome, 'none')
  assert.equal(t.f.sent.length, 0)
  assert.equal(t.core.state().ask, null)
  await t.core.dispose()
})

test('a failed send keeps the question; a failed read keeps the last one known', async () => {
  const t = setup({ settings: { autoRead: false } })
  t.f.cli.asks.Orion = [ask()]
  await t.core.start()
  t.f.cli.sendErrors.push(new (await import('./fakes.ts')).FakeCliError('boom', 'no se pudo'))
  const failed = await t.core.acceptAsk()
  assert.equal(failed.outcome, 'failed')
  assert.equal(t.core.state().ask?.item, 7, 'it can be answered again')
  t.f.cli.asksError = new (await import('./fakes.ts')).FakeCliError('down')
  assert.equal((await t.core.refreshAsk('Orion'))?.item, 7)
  await t.core.dispose()
})

test('a question with no chat is never answered (it would land in the wrong chat); a bot with no question has nothing to accept', async () => {
  const t = setup({ settings: { autoRead: false }, storage: { locale: 'es-AR' } })
  t.f.cli.asks.Orion = [ask({ chatId: null })]
  await t.core.start()
  assert.equal(t.core.state().ask?.canAccept, false)
  assert.equal((await t.core.acceptAsk()).outcome, 'failed')
  assert.equal(t.f.sent.length, 0)
  assert.match(t.core.state().notice ?? '', /en qué chat/)
  t.core.select('Atlas')
  assert.equal((await t.core.acceptAsk()).outcome, 'none')
  await t.core.dispose()
})

test('review 1: when Orca cannot be asked, Cross never sends the cached option', async () => {
  const t = setup({ settings: { autoRead: false } })
  t.f.cli.asks.Orion = [ask()]
  await t.core.start()
  t.f.cli.asksError = new FakeCliError('down', 'sin conexión')
  const result = await t.core.acceptAsk()
  assert.equal(result.outcome, 'failed')
  assert.equal(t.f.sent.length, 0)
  assert.equal(t.core.state().ask?.item, 7, 'it is still shown, so it can be answered when Orca answers')
  await t.core.dispose()
})

test('review 2: a question that replaced the one on screen is shown, never answered blind', async () => {
  const t = setup({ settings: { autoRead: false } })
  t.f.cli.asks.Orion = [ask()]
  await t.core.start()
  t.f.cli.asks.Orion = [ask({ eventId: 'ev2', decisions: [{ question: '¿Y esta?', options: [{ label: 'Nunca', recommended: true }] }] })]
  const first = await t.core.acceptAsk()
  assert.equal(first.outcome, 'changed')
  assert.equal(t.f.sent.length, 0)
  assert.equal(t.core.state().ask?.eventId, 'ev2')
  // A tap made on the old card (its eventId) does not answer the new one either.
  assert.equal((await t.core.chooseOption(0, 'Nunca', 'ev1')).outcome, 'changed')
  assert.equal(t.f.sent.length, 0)
  // Now it is on screen: Cross answers it.
  assert.equal((await t.core.acceptAsk()).outcome, 'answered')
  assert.equal(t.f.sent[0].body, 'Sobre «¿Y esta?»: Nunca.')
  await t.core.dispose()
})

test('review 2: words typed while the question is being checked win: nothing is answered', async () => {
  const t = setup({ settings: { autoRead: false } })
  t.f.cli.asks.Orion = [ask()]
  await t.core.start()
  const g = gate()
  const real = t.f.cli.listAsks.bind(t.f.cli)
  t.f.cli.listAsks = async (bot: string) => {
    await g.promise
    return real(bot)
  }
  const pending = t.core.acceptAsk()
  await tick()
  t.core.setDraft('Mejor la verde')
  g.open()
  assert.equal((await pending).outcome, 'changed')
  assert.equal(t.f.sent.length, 0)
  await t.core.dispose()
})

test('review 1: a read that finishes after a newer one never brings a question back', async () => {
  const t = setup({ settings: { autoRead: false } })
  await t.core.start()
  const slow = gate()
  const real = t.f.cli.listAsks.bind(t.f.cli)
  let calls = 0
  t.f.cli.listAsks = async (bot: string) => {
    calls++
    if (calls === 1) {
      const old = [ask()] // what Orca said before the owner answered in the app
      await slow.promise
      return old
    }
    return real(bot)
  }
  const oldRead = t.core.refreshAsk('Orion') // started first, finishes last
  await tick()
  await t.core.refreshAsk('Orion') // newer: nothing open any more
  slow.open()
  await oldRead
  assert.equal(t.core.state().ask, null)
  await t.core.dispose()
})

test('review 5: an answered question stays answered after a restart while Orca still lists it', async () => {
  const t = setup({ settings: { autoRead: false } })
  t.f.cli.asks.Orion = [ask()]
  await t.core.start()
  assert.equal((await t.core.acceptAsk()).outcome, 'answered')
  await t.core.dispose()
  const again = setup({ settings: { autoRead: false }, storage: structuredClone(t.s.data) })
  again.f.cli.asks.Orion = [ask()]
  await again.core.start()
  assert.equal(again.core.state().ask, null)
  assert.equal((await again.core.acceptAsk()).outcome, 'none')
  await again.core.dispose()
})

test('review 7: a question answered while the owner dictated is not announced afterwards', async () => {
  const t = setup({ slow: true })
  t.f.cli.asks.Orion = [ask()]
  t.core.beginDictation()
  await t.core.start()
  await tick()
  assert.equal(t.spoken.length, 0, 'held while dictating')
  t.f.cli.asks.Orion = []
  await t.core.refreshAsk('Orion')
  t.core.endDictation()
  await tick()
  assert.equal(t.spoken.length, 0, 'the question is gone: its announcement is dropped')
  await t.core.dispose()
})

test('review 8: a text with no clear language is read in the interface language (Spanish here), never by the other voice', async () => {
  const t = setup({ storage: { selected: 'Orion', locale: 'es-419' } })
  await t.core.start()
  t.core.setDraft('Hola')
  await t.core.send()
  t.f.chats.say('home-Orion', 'Perfecto, funciona.')
  await tick()
  assert.deepEqual([t.spoken.at(-1)?.lang, t.spoken.at(-1)?.es], ['es', 'es-AR-TomasNeural'])
  await t.core.dispose()
})

// ------------------------------------------------------------------ voices

test('every bot starts with a stable Spanish voice picked from its name', () => {
  const names = ['Nova', 'Orion', 'Atlas', 'Echo', 'Sage', 'Iris', 'Vega', 'Juno']
  const ids = names.map(defaultVoiceFor)
  assert.ok(new Set(ids).size >= 4, 'the names spread over the voices')
  assert.ok(ids.every((id) => /^es-[A-Z]{2}-/.test(id) && VOICES.some((v) => v.id === id)))
  assert.equal(defaultVoiceFor('Nuevo'), defaultVoiceFor('Nuevo'))
  assert.ok(VOICES.every((v) => /^es-/.test(v.id) && /^en-/.test(v.en)), 'Spanish voices paired with English ones, never the reverse')
  assert.equal(edgeVoice('es-AR-TomasNeural', 'es'), 'es-AR-TomasNeural')
  assert.equal(edgeVoice('es-AR-TomasNeural', 'en'), 'en-US-AndrewNeural')
  assert.equal(voiceFor('Orion', { Orion: 'no-such-voice' }), defaultVoiceFor('Orion'))
})

test('each bot reads with its own voice; English text uses the paired English voice, Spanish never an English one', async () => {
  const t = setup({ storage: { selected: 'Orion' } })
  await t.core.start()
  t.core.setDraft('Hola')
  await t.core.send()
  t.f.chats.say('home-Orion', 'Elijo el rojo bermellón.')
  await tick()
  assert.equal(t.spoken.at(-1)?.es, defaultVoiceFor('Orion'))
  assert.match(t.spoken.at(-1)!.es, /^es-/)
  t.core.select('Atlas', true)
  await tick()
  assert.equal(t.spoken.at(-1)?.text, 'Atlas')
  assert.equal(t.spoken.at(-1)?.es, defaultVoiceFor('Atlas'), 'the name is said with the bot\'s own voice')
  assert.equal(t.spoken.at(-1)?.en, edgeVoice(defaultVoiceFor('Atlas'), 'en'))
  await t.core.dispose()
})

test('the voice chosen in the panel is validated, remembered across restarts and tried out', async () => {
  const t = setup({ storage: { locale: 'es' } })
  await t.core.start()
  assert.equal(t.core.state().bots.find((b) => b.name === 'Orion')?.voice, defaultVoiceFor('Orion'))
  t.core.setVoice('Orion', 'en-US-AvaNeural') // an English voice is not an option
  t.core.setVoice('Nobody', 'es-AR-ElenaNeural')
  await tick()
  assert.equal(t.s.writes.filter((w) => w.key === 'voices').length, 0)
  t.core.setVoice('Orion', 'es-MX-DaliaNeural')
  await tick()
  assert.equal(t.core.state().bots.find((b) => b.name === 'Orion')?.voice, 'es-MX-DaliaNeural')
  assert.deepEqual(t.s.data.voices, { Orion: 'es-MX-DaliaNeural' })
  assert.deepEqual([t.spoken.at(-1)?.text, t.spoken.at(-1)?.es], ['Hola, soy Orion. Así voy a sonar.', 'es-MX-DaliaNeural'])
  await t.core.dispose()
  const again = setup({ storage: { voices: { Orion: 'es-MX-DaliaNeural', Atlas: 'xx' } } })
  await again.core.start()
  const bots = again.core.state().bots
  assert.equal(bots.find((b) => b.name === 'Orion')?.voice, 'es-MX-DaliaNeural')
  assert.equal(bots.find((b) => b.name === 'Atlas')?.voice, defaultVoiceFor('Atlas'), 'an invalid saved voice is ignored')
  await again.core.dispose()
})

// ------------------------------------------------------------------ silence while dictating

test('beginDictation cuts the reading at once; answers wait and are read after the send, names are dropped', async () => {
  const t = setup({ slow: true, storage: { selected: 'Orion' } })
  await t.core.start()
  t.core.setDraft('Hola')
  await t.core.send()
  t.f.chats.say('home-Orion', 'Primera respuesta larga.')
  await tick()
  assert.equal(t.voice.speaking, true, 'the bot is talking')
  t.core.beginDictation()
  assert.equal(t.voice.speaking, false, 'cut at the instant the owner starts recording')
  assert.equal(t.core.state().speaking, false)
  // While recording: an answer arrives and a bot switch is announced: nothing is said.
  t.core.setDraft('Otra')
  await t.core.send()
  t.f.chats.say('home-Orion', 'Segunda respuesta.')
  await tick()
  t.core.select('Atlas', true)
  await tick()
  const before = t.spoken.length
  assert.equal(t.core.state().speaking, false)
  assert.equal(t.core.isDictating, true)
  t.core.endDictation()
  await tick()
  assert.equal(t.core.isDictating, false)
  const after = t.spoken.slice(before).map((s) => s.text)
  assert.deepEqual(after, ['Orion: Segunda respuesta.'], 'the answer is read now, the bot name was not')
  await t.core.dispose()
})

test('endDictation with nothing waiting is a no-op, and a second begin starts clean', async () => {
  const t = setup({ slow: true })
  await t.core.start()
  t.core.endDictation()
  t.core.beginDictation()
  t.core.beginDictation()
  t.core.endDictation()
  t.core.endDictation()
  await tick()
  assert.equal(t.spoken.length, 0)
  await t.core.dispose()
})

// ------------------------------------------------------------------ avatars

test('readAvatar finds the bot by the name in its bot.json and returns its picture and color', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'walkie-avatars-'))
  forgetAvatarIndex()
  try {
    const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from('x'.repeat(20))])
    mkdirSync(path.join(root, 'nova'))
    writeFileSync(path.join(root, 'nova', 'bot.json'), JSON.stringify({ name: 'Nova', avatar: 'upload:abc', avatarColor: '#c9b8e8' }))
    writeFileSync(path.join(root, 'nova', 'avatar.png'), png)
    mkdirSync(path.join(root, 'echo'))
    writeFileSync(path.join(root, 'echo', 'bot.json'), JSON.stringify({ name: 'Echo', avatar: 'preset:robot', avatarColor: 'blue' }))
    writeFileSync(path.join(root, 'echo', 'avatar.png'), png)
    mkdirSync(path.join(root, 'fake'))
    writeFileSync(path.join(root, 'fake', 'bot.json'), JSON.stringify({ name: 'Fake', avatar: 'upload:z' }))
    writeFileSync(path.join(root, 'fake', 'avatar.png'), 'not a picture')
    const nova = await readAvatar('nova', root)
    assert.equal(nova.color, '#c9b8e8')
    assert.ok(nova.image?.startsWith('data:image/png;base64,'))
    assert.deepEqual(await readAvatar('Echo', root), { color: null, image: null }, 'no uploaded picture: its initial is drawn')
    assert.deepEqual(await readAvatar('Fake', root), { color: null, image: null }, 'not an image: ignored')
    assert.deepEqual(await readAvatar('Nobody', root), { color: null, image: null })
    assert.deepEqual(await readAvatar('Nova', path.join(root, 'missing')), { color: null, image: null })
    // review 9: an oversize picture, and a name that is a path, give nothing.
    mkdirSync(path.join(root, 'big'))
    writeFileSync(path.join(root, 'big', 'bot.json'), JSON.stringify({ name: 'Big', avatar: 'upload:b' }))
    writeFileSync(path.join(root, 'big', 'avatar.png'), Buffer.concat([png, Buffer.alloc(7 * 1024 * 1024)]))
    forgetAvatarIndex()
    assert.deepEqual(await readAvatar('Big', root), { color: null, image: null })
    assert.deepEqual(await readAvatar('../nova', root), { color: null, image: null })
    assert.deepEqual(await readAvatar('nova\\..\\echo', root), { color: null, image: null })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('readServerAvatar: the copy of the picture of a bot on a server, by its name and the server\'s', async () => {
  const base = mkdtempSync(path.join(os.tmpdir(), 'walkie-copies-'))
  const root = path.join(base, 'avatars')
  const none = { color: null, image: null }
  const png = (mark: string) => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from(mark.repeat(20))])
  const url = (b: Buffer) => `data:image/png;base64,${b.toString('base64')}`
  try {
    mkdirSync(path.join(root, 'sub'), { recursive: true })
    writeFileSync(path.join(root, 'Nova@Studio.png'), png('a'))
    writeFileSync(path.join(root, 'nova@attic.png'), png('b'))
    writeFileSync(path.join(root, 'Echo@Studio.jpg'), Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('x'.repeat(20))]))
    writeFileSync(path.join(root, 'Fake@Studio.png'), 'not a picture')
    writeFileSync(path.join(root, 'Big@Studio.png'), Buffer.concat([png('c'), Buffer.alloc(7 * 1024 * 1024)]))
    writeFileSync(path.join(base, 'Out@Studio.png'), png('d'))
    writeFileSync(path.join(root, 'sub', 'In@Studio.png'), png('e'))
    assert.deepEqual(await readServerAvatar('Nova', ['studio'], root), { color: null, image: url(png('a')) }, 'capitals do not matter')
    assert.deepEqual(await readServerAvatar('Nova', ['Attic'], root), { color: null, image: url(png('b')) }, 'another bot of the same name has its own')
    assert.deepEqual(await readServerAvatar('Nova', ['srv-1', 'Studio'], root), { color: null, image: url(png('a')) }, 'either name of the server')
    assert.ok((await readServerAvatar('Echo', ['Studio'], root)).image?.startsWith('data:image/jpeg;base64,'))
    for (const [name, server] of [['Nova', 'Cellar'], ['Fake', 'Studio'], ['Big', 'Studio'], ['../Out', 'Studio'], ['..\\Out', 'Studio'], ['sub/In', 'Studio'], ['sub\\In', 'Studio'], ['*', 'Studio']]) {
      assert.deepEqual(await readServerAvatar(name, [server], root), none, `${name}@${server}`)
    }
    assert.deepEqual(await readServerAvatar('Nova', ['Studio'], path.join(base, 'missing')), none)
    // A link that leaves the folder is not followed.
    const linked = await symlink(path.join(base, 'Out@Studio.png'), path.join(root, 'Link@Studio.png')).then(() => true, () => false)
    if (linked) assert.deepEqual(await readServerAvatar('Link', ['Studio'], root), none)
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

// ------------------------------------------------------------------ 1.2.0: D-pad, several choices, voice answers

const two = () =>
  ask({
    decisions: [
      { question: '¿Publico?', options: [{ label: 'Sí', recommended: true }, { label: 'No', recommended: false }] },
      { question: '¿Dónde?', options: [{ label: 'Blog', recommended: false }, { label: 'Redes', recommended: false }, { label: 'Mail', recommended: false }], multi: true }
    ]
  })

test('1.2.0: parseAsks keeps the multiple flag of a decision', () => {
  const asks = parseAsks(
    {
      items: [{
        number: 3, status: 'needs_you', title: 't', chat: { id: 'c' },
        question: { eventId: 'e', gist: 'g', decisions: [{ question: '¿Cuáles?', replies: [{ label: 'A' }, { label: 'B' }], multi: true }, { question: '¿Uno?', replies: [{ label: 'C' }] }] }
      }]
    },
    'Orion'
  )
  assert.equal(asks[0].decisions[0].multi, true)
  assert.equal(asks[0].decisions[1].multi, undefined)
})

test('1.2.0: left and right change the question, up and down the option; the screen state says where', async () => {
  const t = setup({ settings: { autoRead: false } })
  t.f.cli.asks.Orion = [two()]
  await t.core.start()
  let ask1 = t.core.state().ask!
  assert.deepEqual([ask1.current, ask1.cursor], [0, 0], 'it starts on the first question, on the marked option')
  assert.equal(t.core.askMove('down').moved, true)
  assert.equal(t.core.state().ask!.cursor, 1)
  t.core.askMove('down')
  assert.equal(t.core.state().ask!.cursor, 0, 'it wraps')
  t.core.askMove('up')
  assert.equal(t.core.state().ask!.cursor, 1)
  t.core.askMove('right')
  ask1 = t.core.state().ask!
  assert.deepEqual([ask1.current, ask1.cursor], [1, -1], 'nothing is marked in the second: no highlighted option yet')
  t.core.askMove('down')
  assert.equal(t.core.state().ask!.cursor, 0)
  t.core.askMove('left')
  assert.equal(t.core.state().ask!.current, 0)
  t.core.askMove('left')
  assert.equal(t.core.state().ask!.current, 1, 'it wraps')
  assert.equal(t.core.askGoto(0).moved, true)
  assert.equal(t.core.state().ask!.current, 0)
  assert.equal(t.core.askGoto(9).moved, false)
  await t.core.dispose()
})

test('1.2.0: the D-pad with nothing to move on changes nothing', async () => {
  const t = setup({ settings: { autoRead: false } })
  assert.equal(t.core.askMove('down').moved, false)
  t.f.cli.asks.Orion = [ask()]
  await t.core.start()
  assert.equal(t.core.askMove('right').moved, false, 'one question only')
  await t.core.dispose()
})

test('1.2.0: a move on the question is read aloud: its place, then the option with its marks', async () => {
  const t = setup({ storage: { locale: 'es-AR' } })
  t.f.cli.asks.Orion = [two()]
  await t.core.start()
  await tick()
  t.spoken.length = 0
  t.core.askMove('right')
  await tick()
  assert.match(t.spoken[0].text, /^Pregunta 2 de 2\. ¿Dónde\? Opciones, podés elegir varias: Blog; Redes; Mail\.$/)
  t.core.askMove('left')
  t.core.askMove('down')
  await tick()
  assert.equal(t.spoken.at(-1)!.text, 'No.')
  await t.core.dispose()
})

test('1.2.0: Cross confirms the highlighted option; in a multiple question it ticks, and Triangle confirms the set', async () => {
  const t = setup({ settings: { autoRead: false } })
  t.f.cli.asks.Orion = [two()]
  await t.core.start()
  t.core.askMove('down') // "No"
  assert.equal((await t.core.acceptAsk()).outcome, 'picked')
  assert.deepEqual([t.core.state().ask!.current, t.core.state().ask!.decisions[0].picked], [1, ['No']])
  // A multiple question: highlight with the D-pad, Cross ticks and unticks.
  t.core.askMove('down')
  assert.equal((await t.core.acceptAsk()).outcome, 'ticked') // Blog
  t.core.askMove('down')
  t.core.askMove('down')
  assert.equal((await t.core.acceptAsk()).outcome, 'ticked') // Mail
  t.core.askMove('up')
  t.core.askMove('up')
  assert.equal((await t.core.acceptAsk()).outcome, 'ticked') // Blog off
  assert.deepEqual(t.core.state().ask!.decisions[1].ticked, [2])
  assert.equal(t.core.canSubmitTicked, true)
  assert.equal(t.f.sent.length, 0, 'ticking sends nothing')
  const done = await t.core.submitTicked()
  assert.equal(done.outcome, 'answered')
  assert.equal(t.f.sent.length, 1)
  assert.equal(t.f.sent[0].body, 'Sobre «¿Publico?»: No.\nSobre «¿Dónde?»: Mail.')
  assert.equal(t.f.sent[0].chat, 'chat-item', 'the answer goes where the question was asked')
  assert.equal(t.core.state().ask, null)
  await t.core.dispose()
})

test('1.2.0: several options ticked go together, in the order of the options', async () => {
  const t = setup({ settings: { autoRead: false } })
  t.f.cli.asks.Orion = [ask({ decisions: [{ question: '¿Cuáles?', options: [{ label: 'A', recommended: false }, { label: 'B', recommended: false }, { label: 'C', recommended: false }], multi: true }] })]
  await t.core.start()
  const view = () => t.core.state().ask!
  assert.equal(view().canAccept, false, 'nothing is highlighted yet')
  assert.equal((await t.core.chooseOption(0, 'C')).outcome, 'ticked')
  assert.equal((await t.core.chooseOption(0, 'A')).outcome, 'ticked')
  assert.deepEqual(view().decisions[0].ticked, [2, 0])
  assert.equal((await t.core.submitTicked()).outcome, 'answered')
  assert.equal(t.f.sent[0].body, 'Sobre «¿Cuáles?»: A, C.')
  await t.core.dispose()
})

test('1.2.0: confirming a multiple question with nothing ticked asks for a tick first', async () => {
  const t = setup({ settings: { autoRead: false }, storage: { locale: 'es-AR' } })
  t.f.cli.asks.Orion = [ask({ decisions: [{ question: '¿Cuáles?', options: [{ label: 'A', recommended: false }, { label: 'B', recommended: false }], multi: true }] })]
  await t.core.start()
  assert.equal(t.core.canSubmitTicked, false)
  assert.equal((await t.core.submitTicked()).outcome, 'no-recommended')
  assert.match(t.core.state().notice ?? '', /Marcá al menos una opción/)
  assert.equal(t.f.sent.length, 0)
  await t.core.dispose()
})

test('1.2.0: a spoken answer replies to the question on screen, in the question chat, with its context', async () => {
  const t = setup({ settings: { autoRead: false } })
  t.f.cli.asks.Orion = [two()]
  await t.core.start()
  t.core.setDraft('Sí, pero esperá a mañana', 1)
  const sent = await t.core.send()
  assert.equal(sent.outcome, 'picked', 'the first of two questions is set; the second is still open')
  assert.equal(t.f.sent.length, 0)
  assert.equal(t.core.state().draft, '', 'the words were taken as the answer')
  assert.deepEqual([t.core.state().ask!.current, t.core.state().ask!.decisions[0].picked], [1, ['Sí, pero esperá a mañana']])
  t.core.setDraft('En el blog y por mail.', 2)
  assert.equal((await t.core.send()).outcome, 'answered')
  assert.equal(t.f.sent.length, 1)
  assert.equal(t.f.sent[0].body, 'Sobre «¿Publico?»: Sí, pero esperá a mañana.\nSobre «¿Dónde?»: En el blog y por mail.')
  assert.equal(t.f.sent[0].chat, 'chat-item')
  assert.equal(t.core.state().ask, null)
  await t.core.dispose()
})

test('1.2.0: a spoken answer to a one-question card is sent at once; with no question open it is a normal message', async () => {
  const t = setup({ settings: { autoRead: false } })
  t.f.cli.asks.Orion = [ask()]
  await t.core.start()
  t.core.setDraft('La azul', 1)
  assert.equal((await t.core.send()).outcome, 'answered')
  assert.equal(t.f.sent[0].body, 'Sobre «¿Cuál dejo?»: La azul.')
  t.core.setDraft('Hola de nuevo', 2)
  assert.equal((await t.core.send()).outcome, 'sent')
  assert.equal(t.f.sent[1].body, 'Hola de nuevo')
  await t.core.dispose()
})

test('1.2.0: words that answer and fail to send come back to the box, still for that question: Cross sends them again', async () => {
  const t = setup({ settings: { autoRead: false } })
  t.f.cli.asks.Orion = [ask()]
  await t.core.start()
  t.f.cli.sendErrors.push(new FakeCliError('boom', 'no se pudo'))
  t.core.setDraft('La azul', 1)
  assert.equal((await t.core.send()).outcome, 'failed')
  assert.equal(t.core.state().ask!.decisions[0].picked, null)
  assert.deepEqual([t.core.state().draft, t.core.state().draftFor?.answers], ['La azul', true])
  assert.equal((await t.core.send()).outcome, 'answered')
  assert.equal(t.core.state().draft, '')
  assert.equal(t.f.sent[0].body, 'Sobre «¿Cuál dejo?»: La azul.')
  await t.core.dispose()
})

test('1.2.0: a new card starts over: nothing carries from the old one', async () => {
  const t = setup({ settings: { autoRead: false } })
  t.f.cli.asks.Orion = [two()]
  await t.core.start()
  t.core.askMove('right')
  await t.core.chooseOption(1, 'Redes')
  t.f.cli.asks.Orion = [ask({ eventId: 'ev9' })]
  await t.core.refreshAsk('Orion')
  const view = t.core.state().ask!
  assert.deepEqual([view.eventId, view.current, view.cursor, view.decisions[0].picked, view.decisions[0].ticked], ['ev9', 0, 0, null, []])
  await t.core.dispose()
})
