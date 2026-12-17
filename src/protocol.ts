// The panel <-> worker contract, declared once: panel/panel.ts and src/worker.ts both read it.
// The state itself is the core's (src/core.ts).
import type { WalkieState, FocusRequest, SendOutcome } from './core.ts'

export type { AnswerView, AskView, BotView, DraftFor, WalkieState, FocusRequest, SendOutcome, Status } from './core.ts'
import type { AvatarInfo } from './avatars.ts'

/** The one-shot actions the panel's own keys run. */
export type PanelAction = 'talk' | 'send' | 'listen' | 'previousBot' | 'nextBot' | 'stop' | 'cancel'

declare module 'orca' {
  interface PluginRequests {
    'state.get': { output: WalkieState }
    /** The panel tells Orca's UI language (BCP-47), which picks the interface text unless a language is forced. */
    'ui.locale': { input: { locale: string }; output: WalkieState }
    'bots.refresh': { output: WalkieState }
    /** The panel's box after every edit, with the panel's edit counter. `unseen`: typed before the panel showed the message that had just come to the box. */
    'draft.set': { input: { text: string; revision: number; unseen?: boolean }; output: { ok: true } }
    /** The draft is for the bot, chat and question on screen now (the person said so). */
    'draft.here': { output: WalkieState }
    /** Sends the panel's box text at its revision to whom it is for. */
    /** `eventId`: the question on the panel's screen (null: none), the only one these words may answer. */
    send: { input: { text: string; revision: number; eventId?: string | null }; output: { outcome: SendOutcome; state: WalkieState } }
    /** The panel handled a focus request (`focused` says whether its box got focus). */
    /** A bot's avatar (the picture Orca shows) and color; `name`: its key, as in the next ones. */
    'avatar.get': { input: { name: string }; output: AvatarInfo }
    /** Gives a bot a voice (an id from WalkieState.voiceOptions) and plays a sample. */
    'voice.set': { input: { bot: string; voice: string }; output: WalkieState }
    /** Cross on a question: answers it with the recommended options. */
    'ask.accept': { input: { eventId?: string }; output: WalkieState }
    /** A tap on one option of one decision of the question. */
    'ask.choose': { input: { index: number; label: string; eventId?: string }; output: WalkieState }
    /** The D-pad or the arrow keys on a question: left/right change the question, up/down the option. */
    'ask.move': { input: { direction: 'left' | 'right' | 'up' | 'down' }; output: WalkieState }
    /** A tap on a question's dot or arrow: shows that question. */
    'ask.goto': { input: { index: number }; output: WalkieState }
    /** Confirms the options ticked in a multiple question. */
    'ask.submit': { input: { eventId?: string }; output: WalkieState }
    /** The panel is shown or hidden: the D-pad only moves on a question while it can be seen. */
    'ui.visible': { input: { visible: boolean }; output: { ok: true } }
    'focus.done': { input: { focused: boolean }; output: { ok: true } }
    /** Talk: show, focus the box and turn voice typing on; when it listens, turn it off and send. */
    talk: { output: { result: string; listening: boolean } }
    'listening.get': { output: { on: boolean; local?: boolean; phase?: 'idle' | 'loading' | 'transcribing' } }
    listen: { output: WalkieState }
    stop: { output: WalkieState }
    /** Cancel: discards the recording, else deletes the unsent draft, else stops the reading. */
    cancel: { output: WalkieState }
    'bot.step': { input: { delta: number }; output: WalkieState }
    /** L2 / R2: the previous (-1) or next chat of the selected bot. */
    'chat.step': { input: { delta: number }; output: WalkieState }
    'bot.select': { input: { name: string }; output: WalkieState }
    'autoRead.set': { input: { value: boolean }; output: WalkieState }
    /** The speaking rate, one of 0, 25, 50 and 100 percent over normal. */
    'rate.set': { input: { rate: number }; output: WalkieState }
    'notice.dismiss': { output: WalkieState }
    /** The overlay's own Esc and button: closes it and gives focus back to the app it opened over. */
    'overlay.close': { output: { ok: true } }
  }
  interface PluginPanelEvents {
    state: WalkieState
    /** Talk: focus the message box (the person then presses Win+H). */
    focus: FocusRequest
    /** Voice typing turned on (Talk) or off (Talk again, Send, close) by the plugin. */
    listening: { on: boolean; local?: boolean }
    /** Cancel did something (recording discarded, draft deleted, reading stopped). */
    cancelled: { what?: 'discarded' | 'deleted' | 'stopped' }
    /** A question was answered no (Circle held). */
    decided: { what: 'rejected' }
    /** The local engine's microphone level while Talk records (RMS, 0..1). */
    level: { rms: number }
    /** What the local engine has heard so far in this recording. */
    partial: { text: string }
    /** The local engine is loading its model (first use) or transcribing a recording. */
    phase: { phase: 'idle' | 'loading' | 'transcribing' }
  }
}
