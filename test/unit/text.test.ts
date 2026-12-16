import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { chunk, collapseRepeats, detectLang, speakable, subjectOf, leadOf } from '../../src/text.ts'

const liveBody = (name: string): string =>
  JSON.parse(JSON.parse(readFileSync(new URL(`../fixtures/${name}.json`, import.meta.url), 'utf8')).stdout).result.messages[0].body

test('strips emphasis from a live answer and keeps its words', () => {
  assert.equal(
    speakable(liveBody('check1')),
    'Elijo el verde musgo: queda claro sobre fondo oscuro y no cansa la vista. Listo.'
  )
})

test('reads a live bullet list with bold and a bare URL as sentences, without the URL', () => {
  const text = speakable(liveBody('check2'))
  assert.ok(text.startsWith('Pick one idea first: a short sentence'))
  assert.ok(text.includes('spoken aloud. Keep one tone across answers:'))
  assert.ok(!/https?:|\*\*|example\.com/.test(text), text)
  assert.ok(text.endsWith('A good reference.'), text)
})

test('markdown: headings, links, inline code, fenced code, tables, lists, quotes, emojis', () => {
  const md = [
    '# Plan de hoy 🚀',
    '',
    'Hola **Ana**, mirá [la guía](https://x.com/a) y `npm test`.',
    '',
    '```ts',
    'const a = 1',
    '```',
    '',
    '| Col | Val |',
    '|---|---|',
    '| a | 1 |',
    '',
    '- uno',
    '- dos',
    '',
    '---',
    '',
    '> cita _suave_ ~~no~~',
    '',
    'Visitá https://example.com/x?y=1 ahora 👍🏽.'
  ].join('\n')
  assert.equal(
    speakable(md),
    'Plan de hoy. Hola Ana, mirá la guía y npm test. Código omitido. Col, Val. a, 1. uno. dos. cita suave no. Visitá ahora.'
  )
})

test('fenced code says "code omitted" in English answers, also when unclosed', () => {
  assert.equal(speakable('Run this:\n\n```sh\nnpm test\n```\n\nThen it is done.', 'en'), 'Run this: Code omitted. Then it is done.')
  assert.equal(speakable('Here is the code:\n\n```js\nlet x = 1', 'en'), 'Here is the code: Code omitted.')
})

test('detects Spanish and English answers', () => {
  assert.equal(detectLang('Para un avatar elijo el rojo: se lee de un vistazo.'), 'es')
  assert.equal(detectLang('Listo, ya está hecho.'), 'es')
  assert.equal(detectLang('¿Qué hora es?'), 'es')
  assert.equal(detectLang('Pick one idea first: a short sentence and a single accent color.'), 'en')
  assert.equal(detectLang('Done. The tests pass and the branch is ready.'), 'en')
  assert.equal(detectLang('OK'), 'en')
})

test('chunks at sentence ends, then commas or spaces, never past the limit', () => {
  const text = 'Primera frase corta. Segunda frase, un poco más larga que la primera. Tercera.'
  assert.deepEqual(chunk(text, 40), ['Primera frase corta.', 'Segunda frase, un poco más larga que la', 'primera. Tercera.'])
  for (const piece of chunk(text, 40)) assert.ok(piece.length <= 40, piece)
  assert.deepEqual(chunk('Hola. '.repeat(5), 20), ['Hola. Hola. Hola.', 'Hola. Hola.'])
  assert.deepEqual(chunk('x'.repeat(30), 20), ['x'.repeat(20), 'x'.repeat(10)])
  assert.deepEqual(chunk('   '), [])
  const long = Array.from({ length: 50 }, (_, i) => `Sentence number ${i} is here.`).join(' ')
  const pieces = chunk(long, 600)
  assert.ok(pieces.length > 1 && pieces.every((p) => p.length <= 600))
  assert.equal(pieces.join(' '), long)
})

test('subject is the first words, without trailing punctuation', () => {
  assert.equal(subjectOf('Hola Orion, ¿qué color usarías para un avatar nuevo de Nova en la app?'), 'Hola Orion, ¿qué color usarías para un avatar')
  assert.equal(subjectOf('Listo.'), 'Listo')
  assert.equal(subjectOf('   '), 'Walkie message')
})

test('collapseRepeats: the Nova, Nova, Nora, Nora loop becomes what was said', () => {
  const loop = Array.from({ length: 15 }, () => 'Nova, Nova, Nora, Nora,').join(' ')
  assert.equal(collapseRepeats(`Decile a Nova que revise el panel. ${loop}`), 'Decile a Nova que revise el panel. Nova, Nova, Nora, Nora,')
  // A single word looping, and a loop cut short at the end.
  assert.equal(collapseRepeats('Hola ' + 'gracias '.repeat(20)), 'Hola gracias')
  assert.equal(collapseRepeats('Mirá esto, uno dos tres uno dos tres uno dos tres uno dos'), 'Mirá esto, uno dos tres')
  // Differences in case and punctuation do not hide the loop.
  assert.equal(collapseRepeats('Okay. okay, OKAY! okay okay fin'), 'Okay. fin')
})

test('collapseRepeats: speech with natural repetition is left alone', () => {
  for (const said of [
    'Muy muy bien',
    'No, no, no, hacelo así',
    'Nova, Nova, ¿me escuchás?',
    'Sí sí sí',
    'Probá otra vez, probá otra vez, por favor',
    'Hola Orion, ¿cómo va el avatar?',
    ''
  ]) assert.equal(collapseRepeats(said), said)
})

test('leadOf: three sentences first, the rest after; short answers stay whole', () => {
  const body = 'El plan está listo. Cuesta 1.250 pesos. Empieza el lunes. Después hay que revisar los papeles del contrato con calma, y avisarle al taller que mande a alguien. También falta pintar la puerta del fondo y cambiar dos lámparas.'
  const { lead, rest } = leadOf(body)
  assert.equal(lead, 'El plan está listo. Cuesta 1.250 pesos. Empieza el lunes.')
  assert.equal(`${lead} ${rest}`, body)
  // A tail too short to be worth a press is read with the rest.
  assert.equal(leadOf('Una. Dos. Tres. Cuatro.').rest, '')
  // A wall of text without stops is cut at a comma or a space, never mid-word.
  const wall = Array.from({ length: 200 }, (_, i) => `palabra${i}`).join(' ')
  const cut = leadOf(wall)
  assert.ok(cut.lead.length <= 450)
  assert.equal(`${cut.lead} ${cut.rest}`, wall)
})
