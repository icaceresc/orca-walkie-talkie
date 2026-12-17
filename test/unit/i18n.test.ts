// The interface follows Orca's language (or the "Interface language" setting): both tables say
// the same things, the panel's marked text has its words, and the core and the status line use them.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { WalkieCore, type WalkieState } from '../../src/core.ts'
import { langOfLocale, resolveLang, t, voiceLabel, type MessageKey } from '../../panel/i18n.ts'
import { statusLine } from '../../panel/phase.ts'
import { fakeCli, fakeStore, fakeTimers, instantSleep, tick } from './fakes.ts'

const source = readFileSync(new URL('../../panel/i18n.ts', import.meta.url), 'utf8')
const keysOf = (table: string) => [...table.matchAll(/^ {2}'([\w.]+)': /gm)].map((m) => m[1])
const en = source.slice(source.indexOf('const EN = {'), source.indexOf('const ES:'))
const es = source.slice(source.indexOf('const ES:'), source.indexOf('const TABLES'))

test('both languages have the same keys, none repeated, and the same placeholders', () => {
  const enKeys = keysOf(en)
  const esKeys = keysOf(es)
  assert.equal(new Set(enKeys).size, enKeys.length, 'no key twice in English')
  assert.equal(new Set(esKeys).size, esKeys.length, 'no key twice in Spanish')
  assert.deepEqual([...enKeys].sort(), [...esKeys].sort())
  for (const key of enKeys as MessageKey[]) {
    const holes = (text: string) => [...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort().join(',')
    assert.equal(holes(t('en', key)), holes(t('es', key)), key)
    assert.ok(t('en', key).length > 0 && t('es', key).length > 0, key)
  }
})

test('the panel marks only words that exist in both languages', () => {
  const html = readFileSync(new URL('../../panel/index.html', import.meta.url), 'utf8')
  const used = [...html.matchAll(/data-i18n(?:-title|-aria|-placeholder)?="([\w.]+)"/g)].map((m) => m[1])
  assert.ok(used.length > 25)
  for (const key of used) assert.doesNotThrow(() => assert.ok(t('en', key as MessageKey) && t('es', key as MessageKey)), key)
  const known = new Set(keysOf(en))
  for (const key of used) assert.ok(known.has(key), `${key} is not a message`)
})

test('the button map on screen names every button, in both languages', () => {
  const html = readFileSync(new URL('../../panel/index.html', import.meta.url), 'utf8')
  const guide = html.slice(html.indexOf('<ul id="guide"'), html.indexOf('</ul>', html.indexOf('<ul id="guide"')))
  for (const button of ['□', '✕', '△', '○', 'Options', 'L1 R1', 'L2 R2', '↑↓ ←→', '▭']) assert.ok(guide.includes(`>${button}<`), button)
  const keys = [...guide.matchAll(/data-i18n="([\w.]+)"/g)].map((m) => m[1] as MessageKey)
  assert.equal(keys.length, 10)
  for (const key of keys) assert.notEqual(t('en', key), t('es', key), key)
  assert.match(t('es', 'guide.no'), /Mantenido.*no/)
})

test('Spanish for any Spanish locale, English for the rest; a forced language wins', () => {
  for (const locale of ['es', 'es-AR', 'es-419', 'ES-mx', 'es_ES']) assert.equal(langOfLocale(locale), 'es', locale)
  for (const locale of ['en', 'en-US', 'pt-BR', 'zh-CN', 'esperanto', '', null, undefined]) assert.equal(langOfLocale(locale), 'en', String(locale))
  assert.equal(resolveLang('auto', 'es-AR'), 'es')
  assert.equal(resolveLang('en', 'es-AR'), 'en')
  assert.equal(resolveLang('es', 'en-US'), 'es')
  assert.equal(resolveLang('auto', null), 'en')
})

test('placeholders are filled, and an unknown one is left as it is', () => {
  assert.equal(t('en', 'status.sending', { bot: 'Orion' }), 'Sending to Orion')
  assert.equal(t('es', 'status.sending', { bot: 'Orion' }), 'Enviando a Orion')
  assert.equal(t('en', 'status.sending'), 'Sending to {bot}')
  assert.equal(voiceLabel('Álvaro · España', 'en'), 'Álvaro · Spain')
  assert.equal(voiceLabel('Álvaro · España', 'es'), 'Álvaro · España')
})

function setup(options: { settings?: Record<string, unknown>; storage?: Record<string, unknown> } = {}) {
  const f = fakeCli()
  const s = fakeStore(options.storage)
  const t = fakeTimers()
  const spoken: { text: string; lang: string }[] = []
  const voice = {
    speaking: false,
    speak: async (text: string, lang: 'es' | 'en') => {
      spoken.push({ text, lang })
      return true
    },
    stop() {}
  }
  const settings: Record<string, unknown> = { autoRead: false, ...options.settings }
  const core = new WalkieCore({
    cli: f.cli,
    voice,
    store: s.store,
    settings: { get: async () => ({ ...settings }), set: async (k, v) => void (settings[k] = v) },
    setTimer: t.setTimer,
    sleep: instantSleep
  })
  return { core, f, s, spoken, settings }
}

test('the state carries the interface language: English until Orca\'s is known, then Orca\'s', async () => {
  const x = setup()
  await x.core.start()
  await tick()
  assert.equal(x.core.state().lang, 'en')
  assert.equal(x.core.state().detail, 'Ready.')
  x.core.setLocale('es-AR')
  assert.equal(x.core.state().lang, 'es')
  assert.equal(x.core.state().detail, 'Listo.')
  await tick()
  assert.equal(x.s.data.locale, 'es-AR', 'remembered, so its messages are right before a panel opens')
  await x.core.dispose()
  const again = setup({ storage: { locale: 'es-AR' } })
  await again.core.start()
  assert.equal(again.core.state().lang, 'es')
  await again.core.dispose()
})

test('the Interface language setting forces one, and changing it updates the state', async () => {
  const x = setup({ settings: { language: 'en' } })
  await x.core.start()
  x.core.setLocale('es-AR')
  assert.equal(x.core.state().lang, 'en', 'forced English')
  x.settings.language = 'es'
  await x.core.reloadSettings()
  assert.equal(x.core.state().lang, 'es')
  x.settings.language = 'auto'
  await x.core.reloadSettings()
  x.core.setLocale('en-US')
  assert.equal(x.core.state().lang, 'en')
  x.settings.language = 'bogus'
  await x.core.reloadSettings()
  assert.equal(x.core.state().lang, 'en', 'a wrong value is the default')
  await x.core.dispose()
})

test('what the plugin says by itself, such as a voice sample, is in the interface language', async () => {
  const x = setup({ storage: { locale: 'es-AR', selected: 'Orion' } })
  await x.core.start()
  x.core.setVoice('Orion', 'es-MX-DaliaNeural')
  await tick()
  assert.deepEqual(x.spoken.at(-1), { text: 'Hola, soy Orion. Así voy a sonar.', lang: 'es' })
  x.core.setLocale('en-US')
  x.core.setVoice('Orion', 'es-MX-JorgeNeural')
  await tick()
  assert.deepEqual(x.spoken.at(-1), { text: "Hi, I'm Orion. This is how I will sound.", lang: 'en' })
  await x.core.dispose()
})

test('the status line is in the interface language', () => {
  const state = { selected: 'Orion', bots: [{ name: 'Orion' }], status: 'waiting', detail: '', ask: null, answer: null } as unknown as WalkieState
  assert.equal(statusLine(state, false, 'en'), 'Orion is thinking')
  assert.equal(statusLine(state, false, 'es'), 'Orion está pensando')
  assert.equal(statusLine(state, true, 'en'), 'Listening… speak now')
  assert.equal(statusLine({ ...state, selected: null }, false, 'en'), 'Pick a bot with L1 / R1')
  assert.equal(statusLine({ ...state, selected: null, bots: [] }, false, 'es'), 'Creá un bot en Orca')
})

test('the setting has an English and a Spanish default that read back', () => {
  const manifest = JSON.parse(readFileSync(new URL('../../orca-plugin.json', import.meta.url), 'utf8'))
  const setting = manifest.contributes.settings.find((s: { key: string }) => s.key === 'language')
  assert.deepEqual(setting.enum, ['auto', 'en', 'es'])
  assert.equal(setting.default, 'auto')
})
