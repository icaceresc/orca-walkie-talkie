// What the panel shows is one phase at a time (listening, transcribing, thinking, speaking, ...),
// and what each controller button does depends on it. Both are decided here, from the worker's
// state and two flags the panel keeps, so the screen, the buttons' labels and the tests agree.
// No DOM, no Orca: plain functions.
import type { WalkieState } from '../src/protocol.ts'

export type Phase = 'idle' | 'loading' | 'listening' | 'transcribing' | 'sending' | 'thinking' | 'speaking' | 'asking' | 'error'

/** The local engine's own state, as the worker reports it. */
export type EnginePhase = 'idle' | 'loading' | 'transcribing'

export type PhaseInput = {
  state: WalkieState | null
  /** The microphone is recording (the worker said so). */
  listening: boolean
  engine: EnginePhase
}

/** The one thing the screen is about right now. The person's own recording comes first, then the engine. */
export function phaseOf({ state, listening, engine }: PhaseInput): Phase {
  if (listening) return 'listening'
  if (engine === 'transcribing') return 'transcribing'
  if (engine === 'loading') return 'loading'
  if (!state) return 'idle'
  if (state.status === 'sending') return 'sending'
  if (state.status === 'waiting') return 'thinking'
  if (state.status === 'speaking') return 'speaking'
  if (state.status === 'error') return 'error'
  return state.ask ? 'asking' : 'idle'
}

/** The four steps of a turn, in order, as the stepper shows them. */
export const STEPS = ['listening', 'transcribing', 'thinking', 'speaking'] as const
export type Step = (typeof STEPS)[number]

/** Which step a phase belongs to (sending is the start of thinking); null outside a turn. */
export function stepOf(phase: Phase): Step | null {
  switch (phase) {
    case 'listening':
      return 'listening'
    case 'transcribing':
    case 'loading':
      return 'transcribing'
    case 'sending':
    case 'thinking':
      return 'thinking'
    case 'speaking':
      return 'speaking'
    default:
      return null
  }
}

export type StepState = 'done' | 'active' | 'todo'

/** Each step as done, active or still to come. Outside a turn they are all "todo". */
export function stepStates(phase: Phase): Record<Step, StepState> {
  const at = stepOf(phase)
  const index = at ? STEPS.indexOf(at) : -1
  const out = {} as Record<Step, StepState>
  STEPS.forEach((step, i) => {
    out[step] = index < 0 ? 'todo' : i < index ? 'done' : i === index ? 'active' : 'todo'
  })
  return out
}

export type Guide = {
  /** What each button does now, as a short verb; null when the button does nothing in this phase. */
  talk: string | null
  send: string | null
  listen: string | null
  cancel: string | null
}

export type GuideInput = {
  phase: Phase
  /** Words are in the box. */
  hasText: boolean
  /** The selected bot has an answer to read again. */
  hasAnswer: boolean
  /** Some bot's voice is being read aloud right now (not only the selected one's). */
  speaking?: boolean
  /** The selected bot asked a question and Cross can accept its marked option. */
  canAccept: boolean
}

/**
 * What each of the four buttons does in this phase, in the words the panel shows. Square is a
 * toggle (one tap starts, the next tap sends), never a hold or a double tap.
 */
export function guideFor(i: GuideInput): Guide {
  const guide = phaseGuide(i)
  // Another bot's answer is being read while this phase has nothing of its own for Triangle and Circle.
  if (i.speaking && i.phase !== 'listening' && !['loading', 'transcribing', 'sending'].includes(i.phase)) {
    if (!guide.listen) guide.listen = 'Callar'
    if (!guide.cancel) guide.cancel = 'Callar'
    if (guide.listen === 'Escuchar') guide.listen = 'Callar'
  }
  return guide
}

function phaseGuide(i: GuideInput): Guide {
  switch (i.phase) {
    case 'listening':
      return { talk: 'Enviar', send: 'Enviar', listen: 'Dejar texto', cancel: 'Descartar' }
    case 'loading':
    case 'transcribing':
      return { talk: null, send: null, listen: null, cancel: null }
    case 'sending':
      return { talk: null, send: null, listen: null, cancel: null }
    case 'thinking':
      return { talk: 'Hablar', send: i.hasText ? 'Enviar' : null, listen: i.hasAnswer ? 'Escuchar' : null, cancel: i.hasText ? 'Borrar' : null }
    case 'speaking':
      return { talk: 'Hablar', send: i.hasText ? 'Enviar' : null, listen: 'Callar', cancel: i.hasText ? 'Borrar' : 'Callar' }
    case 'asking':
      return {
        talk: 'Responder',
        send: i.hasText ? 'Enviar' : i.canAccept ? 'Aceptar ★' : null,
        listen: i.hasAnswer ? 'Escuchar' : null,
        cancel: i.hasText ? 'Borrar' : null
      }
    case 'error':
    case 'idle':
    default:
      return {
        talk: i.hasText ? 'Seguir' : 'Hablar',
        send: i.hasText ? 'Enviar' : null,
        listen: i.hasAnswer ? 'Escuchar' : null,
        cancel: i.hasText ? 'Borrar' : null
      }
  }
}

/** One short line under the status: the two actions that matter most in this phase. */
export function hintFor(i: GuideInput): string {
  switch (i.phase) {
    case 'listening':
      return '□ envía · ○ descarta · △ deja el texto'
    case 'loading':
      return 'La primera vez tarda unos segundos'
    case 'transcribing':
      return 'Pasando tu voz a texto'
    case 'sending':
      return 'Enviando tu mensaje'
    case 'thinking':
      return '□ hablar de nuevo'
    case 'speaking':
      return i.hasText ? '△ calla · ○ borra el texto · □ hablar' : '△ o ○ callan · □ hablar'
    case 'asking':
      if (i.hasText) return '✕ envía · □ sigue · ○ borra'
      return i.canAccept ? '✕ acepta ★ · □ respondé hablando' : '□ respondé hablando'
    case 'error':
      return '□ probá de nuevo'
    default:
      if (i.hasText) return '✕ envía · □ sigue · ○ borra'
      return i.hasAnswer ? '□ hablar · △ escuchar' : '□ para hablar'
  }
}
