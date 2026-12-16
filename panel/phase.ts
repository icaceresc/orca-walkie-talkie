// What the panel shows is one phase at a time (listening, transcribing, thinking, speaking, ...),
// and what each controller button does depends on it. Both are decided here, from the worker's
// state and two flags the panel keeps, so the screen, the buttons' labels and the tests agree.
// No DOM, no Orca: plain functions.
import type { DraftFor, WalkieState } from '../src/protocol.ts'
import { t, type Lang } from './i18n.ts'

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
  /** They lost their destination and a question is on screen: the buttons are the question's, Circle deletes them. */
  aside?: boolean
  /** The selected bot has an answer to read again. */
  hasAnswer: boolean
  /** Only the main part of that answer was read: Triangle goes on with the rest. */
  hasMore?: boolean
  /** An answer to a question could not be sent: Cross sends it again. */
  canRetry?: boolean
  /** Some bot's voice is being read aloud right now (not only the selected one's). */
  speaking?: boolean
  /** The selected bot asked a question and Cross can choose its highlighted option. */
  canAccept: boolean
  /** The decision on screen lets several options be ticked. */
  askMulti?: boolean
  /** Options ticked so far in it (Triangle then confirms them). */
  askTicked?: number
}

/**
 * What each of the four buttons does in this phase, in the words the panel shows. Square is a
 * toggle (one tap starts, the next tap sends), never a hold or a double tap.
 */
export function guideFor(i: GuideInput, lang: Lang): Guide {
  const guide = phaseGuide(i.aside ? { ...i, hasText: false } : i, lang)
  if (i.aside && i.hasText && !guide.cancel && !['loading', 'transcribing', 'sending'].includes(i.phase)) guide.cancel = t(lang, 'verb.delete')
  const silence = t(lang, 'verb.silence')
  // Another bot's answer is being read while this phase has nothing of its own for Triangle and Circle.
  if (i.speaking && i.phase !== 'listening' && !['loading', 'transcribing', 'sending'].includes(i.phase)) {
    if (!guide.listen || guide.listen !== t(lang, 'verb.confirm')) guide.listen = silence
    // The voice comes first; the words in the box wait for the next press.
    guide.cancel = silence
  }
  return guide
}

function phaseGuide(i: GuideInput, lang: Lang): Guide {
  const listen = i.hasMore ? t(lang, 'verb.more') : i.hasAnswer ? t(lang, 'verb.listen') : null
  const v = (key: 'send' | 'retry' | 'keepText' | 'discard' | 'talk' | 'listen' | 'silence' | 'delete' | 'answer' | 'choose' | 'tick' | 'confirm' | 'continue') => t(lang, `verb.${key}`)
  switch (i.phase) {
    case 'listening':
      return { talk: v('send'), send: v('send'), listen: v('keepText'), cancel: v('discard') }
    case 'loading':
    case 'transcribing':
      return { talk: null, send: null, listen: null, cancel: null }
    case 'sending':
      return { talk: null, send: null, listen: null, cancel: null }
    case 'thinking':
      return { talk: v('talk'), send: i.hasText ? v('send') : null, listen, cancel: i.hasText ? v('delete') : null }
    case 'speaking':
      return { talk: v('talk'), send: i.hasText ? v('send') : null, listen: v('silence'), cancel: v('silence') }
    case 'asking':
      return {
        talk: v('answer'),
        send: i.hasText ? v('send') : i.canAccept ? v(i.askMulti ? 'tick' : 'choose') : null,
        listen: !i.hasText && i.askMulti && (i.askTicked ?? 0) > 0 ? v('confirm') : listen,
        cancel: i.hasText ? v('delete') : null
      }
    case 'error':
    case 'idle':
    default:
      return {
        talk: i.hasText ? v('continue') : v('talk'),
        send: i.phase === 'error' && (i.hasText || i.canRetry) ? v('retry') : i.hasText ? v('send') : i.canAccept ? v(i.askMulti ? 'tick' : 'choose') : null,
        listen,
        cancel: i.hasText ? v('delete') : null
      }
  }
}

/** One short line under the status: the two actions that matter most in this phase. */
export function hintFor(i: GuideInput, lang: Lang): string {
  if (i.aside) i = { ...i, hasText: false }
  switch (i.phase) {
    case 'listening':
      return t(lang, 'hint.listening')
    case 'loading':
      return t(lang, 'hint.loading')
    case 'transcribing':
      return t(lang, 'hint.transcribing')
    case 'sending':
      return t(lang, 'hint.sending')
    case 'thinking':
      return t(lang, 'hint.thinking')
    case 'speaking':
      return t(lang, 'hint.speaking')
    case 'asking':
      if (i.hasText) return t(lang, 'hint.askingText')
      return t(lang, i.canAccept ? (i.askMulti ? 'hint.askingMulti' : 'hint.askingAccept') : 'hint.asking')
    case 'error':
      return t(lang, i.hasText || i.canRetry ? 'hint.errorRetry' : 'hint.error')
    default:
      if (i.hasText) return t(lang, 'hint.idleText')
      return t(lang, i.hasMore ? 'hint.idleMore' : i.hasAnswer ? 'hint.idleAnswer' : 'hint.idle')
  }
}

/** An answer that takes longer than this says for how long, and what the bot is doing. */
const SLOW_S = 20

/** One short plain line for what the selected bot is doing. */
export function statusLine(s: WalkieState, listening: boolean, lang: Lang, now = Date.now()): string {
  const bot = s.bots.find((b) => b.key === s.selected)?.name ?? s.selected
  if (listening) return t(lang, 'status.listening')
  if (!bot) return t(lang, s.bots.length ? 'status.pickWithL1R1' : 'status.createBot')
  switch (s.status) {
    case 'sending':
      return t(lang, 'status.sending', { bot })
    case 'waiting': {
      const seconds = s.waitingSince ? Math.floor((now - s.waitingSince) / 1000) : 0
      if (seconds >= SLOW_S) {
        const time = seconds < 60 ? `${seconds} s` : `${Math.floor(seconds / 60)} min`
        return t(lang, s.agent && s.agent !== 'working' ? 'status.notWorking' : s.agent ? 'status.stillWorking' : 'status.stillWaiting', { bot, time })
      }
      return t(lang, 'status.thinking', { bot })
    }
    case 'speaking':
      return t(lang, 'status.speaking', { bot })
    case 'error':
      return t(lang, 'status.error', { detail: s.detail })
    default:
      if (s.ask) return t(lang, 'status.asking', { bot })
      return t(lang, s.answer ? 'status.readyAnswer' : 'status.ready')
  }
}

/** The line over the message box: who the words are for, when that is not what is on screen, and how many more wait. */
export function draftForLine(draftFor: DraftFor | null, waiting: number, lang: Lang, whose: string[] = []): string | null {
  const more = waiting > 0 ? t(lang, whose.length ? 'panel.draftsWaitingFor' : 'panel.draftsWaiting', { n: String(waiting), who: whose.join(', ') }) : ''
  if (!draftFor?.elsewhere) return more || null
  const who = [draftFor.bot, draftFor.server, draftFor.chat].filter(Boolean).join(' · ')
  const line = t(lang, draftFor.lost ? 'panel.draftLost' : draftFor.answers ? 'panel.draftAnswer' : 'panel.draftMessage', { who })
  return more ? `${line} · ${more}` : line
}
