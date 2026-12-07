// 0.4.0: a bot's open question answered with Cross, one voice per bot, silence while the owner
// dictates, and the bots' Orca avatars.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { readFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { forgetAvatarIndex, readAvatar } from '../../src/avatars.ts'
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

test('Cross accepts the recommended option: the answer goes to the item chat and is not offered again', async () => {
  const t = setup({ settings: { autoRead: false, spokenHint: false } })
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
  const t = setup({ settings: { autoRead: false, spokenHint: false } })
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
  const t = setup({ settings: { autoRead: false, spokenHint: false }, storage: { locale: 'es-AR' } })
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

test('several decisions are answered together; one without a marked option stops the whole answer', async () => {
  const t = setup({ settings: { autoRead: false, spokenHint: false } })
  const two = ask({
    decisions: [
      { question: '¿Publico?', options: [{ label: 'Sí', recommended: true }, { label: 'No', recommended: false }] },
      { question: '¿Cuándo?', options: [{ label: 'Hoy', recommended: false }, { label: 'Mañana', recommended: true }] }
    ]
  })
  t.f.cli.asks.Orion = [two]
  await t.core.start()
  assert.equal((await t.core.acceptAsk()).outcome, 'answered')
  assert.equal(t.f.sent[0].body, 'Sobre «¿Publico?»: Sí.\nSobre «¿Cuándo?»: Mañana.')
  t.f.cli.asks.Orion = [ask({ eventId: 'ev2', decisions: [two.decisions[0], { question: '¿Dónde?', options: [{ label: 'Acá', recommended: false }] }] })]
  await t.core.refreshAsk('Orion')
  assert.equal((await t.core.acceptAsk()).outcome, 'no-recommended')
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
  const t = setup({ settings: { autoRead: false, spokenHint: false } })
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
  t.f.deliver('term_1', answerMail(t.f.sent[0].id, 'Orion', 'Perfecto, funciona.'))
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
  t.f.deliver('term_1', answerMail(t.f.sent[0].id, 'Orion', 'Elijo el rojo bermellón.'))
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
  t.f.deliver('term_1', answerMail(t.f.sent[0].id, 'Orion', 'Primera respuesta larga.'))
  await tick()
  assert.equal(t.voice.speaking, true, 'the bot is talking')
  t.core.beginDictation()
  assert.equal(t.voice.speaking, false, 'cut at the instant the owner starts recording')
  assert.equal(t.core.state().speaking, false)
  // While recording: an answer arrives and a bot switch is announced: nothing is said.
  t.core.setDraft('Otra')
  await t.core.send()
  t.f.deliver('term_1', answerMail(t.f.sent[1].id, 'Orion', 'Segunda respuesta.'))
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
