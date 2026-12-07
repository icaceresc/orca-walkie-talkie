import test from 'node:test'
import assert from 'node:assert/strict'
import { importOnce, IMPORTED_KEY, parseImport, type ImportIo } from '../../src/importer.ts'

const FILE = JSON.stringify({
  v: 1,
  settings: { chat: 'dedicated', autoRead: false, engine: 'edge', rate: 10, volume: 250, dictation: 'nope', padIntensity: 'strong', extra: 'x' },
  storage: { selected: 'Orion', voices: { Orion: 'es-AR-TomasNeural', Atlas: 'made-up' } }
})

function io(files: Record<string, string>, storage: Record<string, unknown> = {}) {
  const set: Record<string, unknown> = {}
  const logs: string[] = []
  const port: ImportIo = {
    readFile: async (p) => {
      if (!(p in files)) throw new Error('ENOENT')
      return files[p]
    },
    getStorage: async (k) => storage[k] ?? null,
    setStorage: async (k, v) => void (storage[k] = v),
    setSetting: async (k, v) => void (set[k] = v),
    log: (m) => void logs.push(m)
  }
  return { port, set, storage, logs }
}

test('parseImport keeps only known keys with valid values and ignores an unknown chat value', () => {
  const r = parseImport(JSON.parse(FILE))!
  assert.deepEqual(r.settings, { chat: 'dedicated', engine: 'edge', padIntensity: 'strong', autoRead: false, rate: 10 })
  assert.equal(r.selected, 'Orion')
  assert.deepEqual(r.voices, { Orion: 'es-AR-TomasNeural' })
  assert.equal(parseImport({ v: 1, settings: { chat: 'removed-value' } })!.settings.chat, undefined)
  assert.equal(parseImport({ v: 2 }), null)
  assert.equal(parseImport('x'), null)
})

test('importOnce imports once, never overwrites existing choices and marks the install', async () => {
  const t = io({ f: FILE })
  assert.equal(await importOnce('f', t.port), 5)
  assert.equal(t.set.padIntensity, 'strong')
  assert.equal(t.storage.selected, 'Orion')
  assert.equal(t.storage[IMPORTED_KEY], true)
  assert.equal(await importOnce('f', t.port), 0, 'the second start does nothing')
  const own = io({ f: FILE }, { selected: 'Atlas' })
  assert.equal(await importOnce('f', own.port), 0)
  assert.equal(own.storage.selected, 'Atlas')
})

test('a fresh install only: any earlier choice stops the import, an interrupted import resumes', async () => {
  const voiced = io({ f: FILE }, { journal: { v: 1 } })
  assert.equal(await importOnce('f', voiced.port), 0)
  assert.deepEqual(voiced.set, {})
  const flaky = io({ f: FILE })
  let calls = 0
  const real = flaky.port.setStorage
  flaky.port.setStorage = async (k, v) => {
    if (k === 'imported' && ++calls === 1) throw new Error('disk full') // the marker write fails once
    return real(k, v)
  }
  assert.equal(await importOnce('f', flaky.port), 0)
  flaky.storage.selected = 'Atlas' // a normal start saved its default bot meanwhile
  assert.ok((await importOnce('f', flaky.port)) > 0, 'the interrupted import resumes')
  assert.equal(flaky.storage.imported, true)
  assert.equal(await importOnce('f', flaky.port), 0, 'and then it is done')
})

test('bot names and voice maps are validated', () => {
  const r = parseImport({ v: 1, storage: { selected: 'x'.repeat(81), voices: ['es-AR-TomasNeural'] } })!
  assert.equal(r.selected, null)
  assert.deepEqual(r.voices, {})
  const ok = parseImport({ v: 1, storage: { voices: { 'a\nb': 'es-AR-TomasNeural', Atlas: 'es-AR-TomasNeural' } } })!
  assert.deepEqual(ok.voices, { Atlas: 'es-AR-TomasNeural' })
})

test('no file, or a broken one, changes nothing and does not mark the install', async () => {
  const none = io({})
  assert.equal(await importOnce('f', none.port), 0)
  assert.equal(none.storage[IMPORTED_KEY], undefined)
  const broken = io({ f: '{nope' })
  assert.equal(await importOnce('f', broken.port), 0)
  assert.match(broken.logs[0], /import failed/)
  assert.equal(broken.storage[IMPORTED_KEY], undefined)
})
