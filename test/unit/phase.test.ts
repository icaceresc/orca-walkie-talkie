import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { WalkieState } from '../../src/protocol.ts'
import { guideFor, hintFor, phaseOf, STEPS, stepStates, type Phase } from '../../panel/phase.ts'
import type { GuideInput } from '../../panel/phase.ts'

const guideEs = (i: GuideInput) => guideFor(i, 'es')
const hintEs = (i: GuideInput) => hintFor(i, 'es')

const state = (over: Partial<WalkieState> = {}): WalkieState => ({ status: 'idle', ask: null, answer: null, ...over }) as WalkieState

test('phaseOf: the recording wins, then the engine, then the bot', () => {
  const idle = { state: state(), listening: false, engine: 'idle' as const }
  assert.equal(phaseOf(idle), 'idle')
  assert.equal(phaseOf({ ...idle, state: null }), 'idle')
  assert.equal(phaseOf({ ...idle, listening: true, state: state({ status: 'speaking' }) }), 'listening')
  assert.equal(phaseOf({ ...idle, engine: 'transcribing', state: state({ status: 'waiting' }) }), 'transcribing')
  assert.equal(phaseOf({ ...idle, engine: 'loading' }), 'loading')
  assert.equal(phaseOf({ ...idle, state: state({ status: 'sending' }) }), 'sending')
  assert.equal(phaseOf({ ...idle, state: state({ status: 'waiting' }) }), 'thinking')
  assert.equal(phaseOf({ ...idle, state: state({ status: 'speaking' }) }), 'speaking')
  assert.equal(phaseOf({ ...idle, state: state({ status: 'error' }) }), 'error')
  assert.equal(phaseOf({ ...idle, state: state({ ask: {} as WalkieState['ask'] }) }), 'asking')
  // A question does not hide that the bot is thinking or speaking.
  assert.equal(phaseOf({ ...idle, state: state({ status: 'speaking', ask: {} as WalkieState['ask'] }) }), 'speaking')
})

test('the stepper follows a turn: listening -> transcribing -> thinking -> speaking; outside a turn nothing is lit', () => {
  const only = (phase: Phase) => STEPS.map((s) => stepStates(phase)[s]).join(',')
  assert.equal(only('listening'), 'active,todo,todo,todo')
  assert.equal(only('transcribing'), 'done,active,todo,todo')
  assert.equal(only('loading'), 'done,active,todo,todo')
  assert.equal(only('sending'), 'done,done,active,todo')
  assert.equal(only('thinking'), 'done,done,active,todo')
  assert.equal(only('speaking'), 'done,done,done,active')
  for (const outside of ['idle', 'asking', 'error'] as const) assert.equal(only(outside), 'todo,todo,todo,todo')
})

const base = { hasText: false, hasAnswer: false, canAccept: false }

test('while recording every button says what it does: Square and Cross send, Triangle keeps the text, Circle discards', () => {
  assert.deepEqual(guideEs({ ...base, phase: 'listening' }), { talk: 'Enviar', send: 'Enviar', listen: 'Dejar texto', cancel: 'Descartar' })
  assert.match(hintEs({ ...base, phase: 'listening' }), /□ envía.*○ descarta.*△ deja el texto/)
})

test('while the words are transcribed or sent no button claims to do anything', () => {
  for (const phase of ['loading', 'transcribing', 'sending'] as const) {
    assert.deepEqual(guideEs({ ...base, phase, hasText: true, hasAnswer: true }), { talk: null, send: null, listen: null, cancel: null })
  }
})

test('idle: Square talks; Cross, Triangle and Circle appear only when they have something to act on', () => {
  assert.deepEqual(guideEs({ ...base, phase: 'idle' }), { talk: 'Hablar', send: null, listen: null, cancel: null })
  assert.deepEqual(guideEs({ ...base, phase: 'idle', hasText: true, hasAnswer: true }), { talk: 'Seguir', send: 'Enviar', listen: 'Escuchar', cancel: 'Borrar' })
  assert.equal(hintEs({ ...base, phase: 'idle' }), '□ para hablar')
  assert.match(hintEs({ ...base, phase: 'idle', hasText: true }), /✕ envía.*○ borra/)
})

test('speaking: Triangle and Circle stop the reading, also with an unsent message (the next Circle deletes it)', () => {
  assert.deepEqual(guideEs({ ...base, phase: 'speaking' }), { talk: 'Hablar', send: null, listen: 'Callar', cancel: 'Callar' })
  assert.equal(guideEs({ ...base, phase: 'speaking', hasText: true }).cancel, 'Callar')
})

test('Triangle goes on with a long answer, and after an error Cross tries again', () => {
  assert.equal(guideEs({ ...base, phase: 'idle', hasAnswer: true, hasMore: true }).listen, 'Seguir oyendo')
  assert.equal(guideEs({ ...base, phase: 'idle', hasAnswer: true, hasMore: true, speaking: true }).listen, 'Callar')
  assert.equal(guideEs({ ...base, phase: 'error', hasText: true }).send, 'Reintentar')
  assert.match(hintEs({ ...base, phase: 'error', hasText: true }), /✕ reintenta/)
  assert.doesNotMatch(hintEs({ ...base, phase: 'error' }), /✕/)
})

test('a question: Cross accepts the marked option only when there is one and the box is empty', () => {
  assert.equal(guideEs({ ...base, phase: 'asking', canAccept: true }).send, 'Elegir')
  assert.equal(guideEs({ ...base, phase: 'asking', canAccept: true, askMulti: true }).send, 'Marcar')
  assert.equal(guideEs({ ...base, phase: 'asking', canAccept: true, askMulti: true, askTicked: 2 }).listen, 'Confirmar')
  assert.notEqual(guideEs({ ...base, phase: 'asking', canAccept: true, askMulti: true, askTicked: 0 }).listen, 'Confirmar')
  assert.equal(guideEs({ ...base, phase: 'asking', canAccept: false }).send, null)
  assert.equal(guideEs({ ...base, phase: 'asking', canAccept: true, hasText: true }).send, 'Enviar')
  assert.equal(guideEs({ ...base, phase: 'asking' }).talk, 'Responder')
  assert.match(hintEs({ ...base, phase: 'asking', canAccept: true }), /✕ elige/)
  assert.match(hintEs({ ...base, phase: 'asking', canAccept: true, askMulti: true }), /✕ marca · △ confirma/)
})

test('every phase has a guide and a hint', () => {
  for (const phase of ['idle', 'loading', 'listening', 'transcribing', 'sending', 'thinking', 'speaking', 'asking', 'error'] as const) {
    assert.ok(hintEs({ ...base, phase }).length > 0, phase)
    assert.ok(guideEs({ ...base, phase }), phase)
  }
})

test('a question with words already in the box: the hint no longer promises to accept (Cross sends the words)', () => {
  assert.match(hintEs({ ...base, phase: 'asking', canAccept: true, hasText: true }), /✕ envía/)
  assert.doesNotMatch(hintEs({ ...base, phase: 'asking', canAccept: true, hasText: true }), /acepta/)
})

test('0.5.1: Circle never says "Cancelar": it names Descartar, Borrar or Callar, or says nothing and is off', () => {
  const phases = ['idle', 'loading', 'listening', 'transcribing', 'sending', 'thinking', 'speaking', 'asking', 'error'] as const
  const seen = new Set<string | null>()
  for (const phase of phases) {
    for (const hasText of [false, true]) {
      for (const speaking of [false, true]) {
        for (const hasAnswer of [false, true]) {
          const label = guideEs({ phase, hasText, hasAnswer, canAccept: true, speaking }).cancel
          seen.add(label)
          assert.ok(label === null || ['Descartar', 'Borrar', 'Callar'].includes(label), `${phase}: ${label}`)
        }
      }
    }
  }
  assert.deepEqual([...seen].sort(), ['Borrar', 'Callar', 'Descartar', null].sort())
  assert.equal(guideEs({ ...base, phase: 'listening' }).cancel, 'Descartar')
  assert.equal(guideEs({ ...base, phase: 'idle', hasText: true }).cancel, 'Borrar')
  assert.equal(guideEs({ ...base, phase: 'speaking' }).cancel, 'Callar')
  // The bot cannot be stopped while it thinks: Circle is off, not "Detener".
  assert.equal(guideEs({ ...base, phase: 'thinking' }).cancel, null)
  assert.equal(guideEs({ ...base, phase: 'transcribing' }).cancel, null)
})

test('0.5.1: another bot is being read aloud: Triangle and Circle stop it, words in the box or not', () => {
  const g = guideEs({ ...base, phase: 'idle', speaking: true, hasAnswer: true })
  assert.deepEqual([g.listen, g.cancel], ['Callar', 'Callar'])
  assert.equal(guideEs({ ...base, phase: 'idle', speaking: true, hasText: true }).cancel, 'Callar')
  assert.equal(guideEs({ ...base, phase: 'thinking', speaking: true }).cancel, 'Callar')
  assert.equal(guideEs({ ...base, phase: 'listening', speaking: true }).cancel, 'Descartar')
})

test('the buttons and hints speak English too, with the same shape as in Spanish', () => {
  const i = { ...base, phase: 'idle' as const }
  assert.deepEqual(guideFor(i, 'en'), { talk: 'Talk', send: null, listen: null, cancel: null })
  assert.deepEqual(guideFor({ ...i, hasText: true, hasAnswer: true }, 'en'), { talk: 'Continue', send: 'Send', listen: 'Listen', cancel: 'Delete' })
  assert.deepEqual(guideFor({ ...base, phase: 'listening' }, 'en'), { talk: 'Send', send: 'Send', listen: 'Keep text', cancel: 'Discard' })
  assert.equal(hintFor(i, 'en'), '□ to talk')
  // Another bot's voice makes Triangle and Circle "Silence" in each language.
  assert.equal(guideFor({ ...base, phase: 'idle', speaking: true, hasAnswer: true }, 'en').listen, 'Silence')
  assert.equal(guideFor({ ...base, phase: 'idle', speaking: true, hasAnswer: true }, 'es').listen, 'Callar')
  for (const phase of ['idle', 'listening', 'loading', 'transcribing', 'sending', 'thinking', 'speaking', 'asking', 'error'] as const) {
    const input = { ...base, phase, hasText: true, hasAnswer: true, canAccept: true }
    assert.ok(hintFor(input, 'en').length > 0 && hintFor(input, 'es').length > 0, phase)
  }
})
