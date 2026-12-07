import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { WalkieState } from '../../src/protocol.ts'
import { guideFor, hintFor, phaseOf, STEPS, stepStates, type Phase } from '../../panel/phase.ts'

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
  assert.deepEqual(guideFor({ ...base, phase: 'listening' }), { talk: 'Enviar', send: 'Enviar', listen: 'Dejar texto', cancel: 'Descartar' })
  assert.match(hintFor({ ...base, phase: 'listening' }), /□ envía.*○ descarta.*△ deja el texto/)
})

test('while the words are transcribed or sent no button claims to do anything', () => {
  for (const phase of ['loading', 'transcribing', 'sending'] as const) {
    assert.deepEqual(guideFor({ ...base, phase, hasText: true, hasAnswer: true }), { talk: null, send: null, listen: null, cancel: null })
  }
})

test('idle: Square talks; Cross, Triangle and Circle appear only when they have something to act on', () => {
  assert.deepEqual(guideFor({ ...base, phase: 'idle' }), { talk: 'Hablar', send: null, listen: null, cancel: null })
  assert.deepEqual(guideFor({ ...base, phase: 'idle', hasText: true, hasAnswer: true }), { talk: 'Seguir', send: 'Enviar', listen: 'Escuchar', cancel: 'Borrar' })
  assert.equal(hintFor({ ...base, phase: 'idle' }), '□ para hablar')
  assert.match(hintFor({ ...base, phase: 'idle', hasText: true }), /✕ envía.*○ borra/)
})

test('speaking: Triangle stops the reading; Circle stops it too, unless there is an unsent message (it deletes that first, as the worker does)', () => {
  assert.deepEqual(guideFor({ ...base, phase: 'speaking' }), { talk: 'Hablar', send: null, listen: 'Callar', cancel: 'Callar' })
  assert.equal(guideFor({ ...base, phase: 'speaking', hasText: true }).cancel, 'Borrar')
})

test('a question: Cross accepts the marked option only when there is one and the box is empty', () => {
  assert.equal(guideFor({ ...base, phase: 'asking', canAccept: true }).send, 'Aceptar ★')
  assert.equal(guideFor({ ...base, phase: 'asking', canAccept: false }).send, null)
  assert.equal(guideFor({ ...base, phase: 'asking', canAccept: true, hasText: true }).send, 'Enviar')
  assert.equal(guideFor({ ...base, phase: 'asking' }).talk, 'Responder')
  assert.match(hintFor({ ...base, phase: 'asking', canAccept: true }), /✕ acepta ★/)
})

test('every phase has a guide and a hint', () => {
  for (const phase of ['idle', 'loading', 'listening', 'transcribing', 'sending', 'thinking', 'speaking', 'asking', 'error'] as const) {
    assert.ok(hintFor({ ...base, phase }).length > 0, phase)
    assert.ok(guideFor({ ...base, phase }), phase)
  }
})

test('a question with words already in the box: the hint no longer promises to accept (Cross sends the words)', () => {
  assert.match(hintFor({ ...base, phase: 'asking', canAccept: true, hasText: true }), /✕ envía/)
  assert.doesNotMatch(hintFor({ ...base, phase: 'asking', canAccept: true, hasText: true }), /acepta/)
})

test('0.5.1: Circle never says "Cancelar": it names Descartar, Borrar or Callar, or says nothing and is off', () => {
  const phases = ['idle', 'loading', 'listening', 'transcribing', 'sending', 'thinking', 'speaking', 'asking', 'error'] as const
  const seen = new Set<string | null>()
  for (const phase of phases) {
    for (const hasText of [false, true]) {
      for (const speaking of [false, true]) {
        for (const hasAnswer of [false, true]) {
          const label = guideFor({ phase, hasText, hasAnswer, canAccept: true, speaking }).cancel
          seen.add(label)
          assert.ok(label === null || ['Descartar', 'Borrar', 'Callar'].includes(label), `${phase}: ${label}`)
        }
      }
    }
  }
  assert.deepEqual([...seen].sort(), ['Borrar', 'Callar', 'Descartar', null].sort())
  assert.equal(guideFor({ ...base, phase: 'listening' }).cancel, 'Descartar')
  assert.equal(guideFor({ ...base, phase: 'idle', hasText: true }).cancel, 'Borrar')
  assert.equal(guideFor({ ...base, phase: 'speaking' }).cancel, 'Callar')
  // The bot cannot be stopped while it thinks: Circle is off, not "Detener".
  assert.equal(guideFor({ ...base, phase: 'thinking' }).cancel, null)
  assert.equal(guideFor({ ...base, phase: 'transcribing' }).cancel, null)
})

test('0.5.1: another bot is being read aloud: Triangle and Circle stop it, unless words in the box come first', () => {
  const g = guideFor({ ...base, phase: 'idle', speaking: true, hasAnswer: true })
  assert.deepEqual([g.listen, g.cancel], ['Callar', 'Callar'])
  assert.equal(guideFor({ ...base, phase: 'idle', speaking: true, hasText: true }).cancel, 'Borrar')
  assert.equal(guideFor({ ...base, phase: 'thinking', speaking: true }).cancel, 'Callar')
  assert.equal(guideFor({ ...base, phase: 'listening', speaking: true }).cancel, 'Descartar')
})
