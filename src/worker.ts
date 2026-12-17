/**
 * Walkie Talkie for Orca worker: a thin adapter that wires the Orca-free core (src/core.ts) to Orca:
 * commands and shortcuts, panel requests and posts, storage and settings.
 */
import type { OrcaWorkerApi, PanelsApi } from 'orca/worker'
import './protocol.ts'
import { OrcaCli, createRunner } from './bots.ts'
import { readAvatar, readLocalBots, readServerAvatar, type AvatarInfo } from './avatars.ts'
import { WalkieCore, type CoreDeps, type StopOutcome, type WalkieState } from './core.ts'
import { GlobalHotkey, Layer, type HotkeyAction, type HotkeyPress, type ScreenBounds } from './hotkey.ts'
import { PAD_EXE, DualSensePad, FeedbackTracker, gainOf, type PadButton, type PadOutputs, type PadPort } from './pad.ts'
import { importOnce, IMPORT_FILE } from './importer.ts'
import { PRODUCT, t, type MessageKey } from '../panel/i18n.ts'
import { Overlay, type OverlayHelper } from './overlay.ts'
import { hidHidePath, hidHideRunner, PadLock, startWatcher, taskRestart, viGEmConfirm, type PadLockResult } from './padlock.ts'
import type { RequestHandler } from './overlay-server.ts'
import path from 'node:path'
import { Speaker } from './speaker.ts'
import { LocalStt, type SttError, type SttPort } from './stt.ts'
import { EdgeEngine, Narrator, WindowsEngine } from './speech/index.ts'
import { piperInstalled, piperSynth } from './speech/piper.ts'

export const PLUGIN_ID = 'walkie'
export const PANEL_ID = 'walkie'
/**
 * The manifest's status bar item. It is there only because Orca starts a plugin's worker by itself,
 * and keeps it running, when the plugin has one: without it the controller is dead until the panel
 * opens. Nobody is meant to see it, so the worker hides it on start and never touches it again.
 */
export const KEEP_ALIVE_ITEM = 'keep-alive'
/**
 * One key press can reach both the panel's own keys and Orca's shortcut. Talk, Listen and bot
 * switching run once per action within this; Send needs nothing more (its lock and the cleared
 * draft make a second press a no-op).
 */
export const DEDUPE_MS = 300
/** A second open/close press this soon after the first is its echo (the touchpad read directly and DSX's F13). */
export const OPEN_ECHO_MS = 400
/** The panel reports being shown every second; silence for this long means it may not be seen: no press answers a question. */
export const PANEL_SEEN_MS = 2_500
/** Silence for this long means it was closed: it opens again on the main chat. */
export const PANEL_GONE_MS = 10_000
/** A question that appeared on screen less than this ago is not answered by a press: the thumb was already moving. */
export const ASK_SETTLE_MS = 600
/** How long Circle (say no) and Options (stop the agent) are held. */
export const HOLD_MS = 600
/** A key that may be the echo of a button the controller has not reported yet waits this long for it. */
export const ECHO_WAIT_MS = 250
/** Longest recording. */
export const REC_MAX_MS = 120_000

/** The Windows-wide hotkey: calls `onPress` for each press; `front` moves a window forward. */
export type HotkeyPort = {
  front: (hwnd: string) => Promise<boolean>
  /** Presses Win+H (Windows voice typing on/off) if Orca is in front; absent in older fakes. */
  dictate?: () => Promise<boolean>
  /** The key registered for an action (the DualSense touchpad presses `open`'s); absent in older fakes. */
  key?: (action: HotkeyAction) => string | undefined
  /** A picture of the monitor a window is on, and where it is; the overlay's backdrop. */
  capture?: (hwnd: string, file: string) => Promise<ScreenBounds | null>
  /** Puts the window with that title marker on top of everything and in front. */
  place?: (marker: string) => Promise<boolean>
  dispose: () => void
}

/** The overlay as the worker uses it (src/overlay.ts); tests pass a fake. */
export type OverlayPort = Pick<Overlay, 'isOpen' | 'open' | 'close' | 'broadcast'>
export type OverlayConfig = {
  helper: OverlayHelper
  handlers: ReadonlyMap<string, RequestHandler>
  locale: () => string
  log: (message: string) => void
  onClosed: (previous: string | null) => void
}

/** Pause between turning voice typing off and sending, so its last words land in the box. */
export const SETTLE_MS = 800

/** What the worker needs besides Orca: the core's outside adapters, plus the CLI for `talk`. */
export type WorkerDeps = Pick<CoreDeps, 'voice' | 'now' | 'setTimer' | 'sleep'> & {
  cli: CoreDeps['cli'] & Pick<OrcaCli, 'findPluginKey' | 'openPanel'>
  /** Starts the global keys F13-F19; absent where there is none (tests, other platforms). */
  hotkey?: (onPress: (press: HotkeyPress) => void) => HotkeyPort
  /** The local speech-to-text engine (Whisper); absent in tests, and where it is not installed Talk uses Win+H. */
  stt?: SttPort
  /** A file of settings to import once on the first start (src/importer.ts); absent in tests. */
  importFile?: string
  /** A bot's avatar as Orca shows it; absent in tests (no picture). */
  /** `servers`: the names of its server, for a bot of a paired one. */
  avatar?: (name: string, servers?: readonly string[]) => Promise<AvatarInfo>
  /** Starts the direct DualSense reader (walkie-pad.exe); absent in tests and on other platforms. */
  pad?: () => PadPort
  /** Makes the overlay over other apps; absent in tests and on other platforms (the open key then brings Orca forward). */
  overlay?: (config: OverlayConfig) => OverlayPort
  /** Takes the controller away from every other program while the overlay is open (src/padlock.ts); absent in tests and without HidHide. */
  padLock?: () => PadLockPort | null
}

/** The pad lock as the worker uses it; tests pass a fake. */
export type PadLockPort = { engage(): Promise<PadLockResult>; release(): Promise<void>; recover(): Promise<void> }

let current: WalkieCore | null = null
let currentHotkey: HotkeyPort | null = null
let currentStt: SttPort | null = null
let currentPad: PadPort | null = null
let currentOverlay: OverlayPort | null = null
let currentPadLock: PadLockPort | null = null

export function createActivate(makeDeps: (orca: OrcaWorkerApi, notice: (message: string) => void) => WorkerDeps) {
  return async function activate(orca: OrcaWorkerApi): Promise<void> {
    void orca.host
      .call('statusBar.update', { id: KEEP_ALIVE_ITEM, visible: false })
      .catch((error) => orca.log(`status bar item not hidden: ${(error as Error).message}`))
    let core: WalkieCore | null = null
    const deps = makeDeps(orca, (message) => core?.showNotice(message))
    const now = deps.now ?? Date.now
    const stt = deps.stt
    const c = new WalkieCore({
      ...deps,
      store: { get: (key) => orca.storage.get(key), set: (key, value) => orca.storage.set(key, value as never) },
      settings: { get: () => orca.settings.get(), set: (key, value) => orca.settings.set(key, value as never) },
      log: (message) => orca.log(message)
    })
    core = c
    current = c

    /** The panel's requests, also reachable by the overlay's page (it has no Orca to ask), and what is posted to panels goes to it too. */
    const handlers = new Map<string, RequestHandler>()
    let overlay: OverlayPort | null = null
    const panels: PanelsApi = {
      handle: ((name: string, run: RequestHandler) => {
        handlers.set(name, run)
        return (orca.panels.handle as (n: string, r: RequestHandler) => unknown)(name, run)
      }) as PanelsApi['handle'],
      post: ((event: string, payload?: unknown, options?: { panel?: string }) => {
        overlay?.broadcast(event, payload)
        ;(orca.panels.post as (e: string, p?: unknown, o?: { panel?: string }) => unknown)(event, payload, options)
      }) as PanelsApi['post']
    }

    c.onChange((state) => panels.post('state', state))
    c.onFocus((request) => panels.post('focus', request))
    orca.settings.onDidChange(() => void c.reloadSettings())

    const nameOf = (state: WalkieState) => state.bots.find((b) => b.key === state.selected)?.name ?? state.selected ?? ''
    /** `Walkie Talkie for Orca: <message>` in the interface language, for what a command answers. */
    const say = (key: MessageKey, vars?: Record<string, string>) => `${PRODUCT}: ${t(c.ui, key, vars)}`
    const last = new Map<string, number>()
    const fresh = (action: string): boolean => {
      const at = now()
      if (at - (last.get(action) ?? -Infinity) < DEDUPE_MS) return false
      last.set(action, at)
      return true
    }

    panels.handle('state.get', () => c.state())
    panels.handle('ui.locale', ({ locale }) => c.setLocale(String(locale ?? '')))
    // Never makes the panel wait for the Orca command (it can take a minute): the list fills in when it answers.
    panels.handle('bots.refresh', () => {
      void c.refreshBots().catch((error) => orca.log(`bot list failed: ${(error as Error).message}`))
      return c.state()
    })
    panels.handle('draft.set', ({ text, revision, unseen }) => {
      c.setDraft(String(text ?? ''), Number(revision), askInView(), unseen === true)
      return { ok: true as const }
    })
    panels.handle('draft.here', () => c.aimDraftHere(askInView()))
    panels.handle('send', ({ text, revision, eventId }) => {
      // It just came back to the box: the press was for what was there before.
      if (c.justReturned) return { outcome: 'returned' as const, state: c.state() }
      // The same guard as the Cross key: while the words are being recorded or finished, the box
      // does not hold them yet, so a send now would go ahead of what was said.
      if (listening || finishing || starting || startingWin) return { outcome: 'busy' as const, state: c.state() }
      // One Cross press can reach this and the shortcut: the later one must not accept a question.
      fresh('cross')
      return c.send(String(text ?? ''), Number.isFinite(Number(revision)) ? Number(revision) : undefined, justAppeared() ? null : eventId)
    })
    /** Talk waits for the panel to say its box took focus before it turns voice typing on. */
    let focusWaiter: ((focused: boolean) => void) | null = null
    const waitFocus = (ms: number) =>
      new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => {
          focusWaiter = null
          resolve(false)
        }, ms)
        focusWaiter = (focused) => {
          clearTimeout(timer)
          focusWaiter = null
          resolve(focused)
        }
      })
    panels.handle('focus.done', ({ focused }) => {
      c.focusDone(focused === true)
      focusWaiter?.(focused === true)
      return { ok: true as const }
    })
    panels.handle('stop', () => c.stop())
    panels.handle('avatar.get', async ({ name }): Promise<AvatarInfo> => {
      // Only the bots Orca lists have a picture to give: the name is never a path.
      const who = String(name ?? '')
      const bot = c.state().bots.find((b) => b.key === who)
      if (!bot) return { color: null, image: null }
      try {
        // Its key ends in what Orca calls the server, which no other has; the name shown may be another.
        return (await deps.avatar?.(bot.name, bot.server ? [bot.key.slice(bot.name.length + 1), bot.server] : undefined)) ?? { color: null, image: null }
      } catch {
        return { color: null, image: null }
      }
    })
    panels.handle('voice.set', ({ bot, voice }) => c.setVoice(String(bot ?? ''), String(voice ?? '')))
    panels.handle('ask.accept', async ({ eventId }) => {
      // The same guard as the Cross key: not while the words are being recorded or finished.
      if (listening || finishing || starting || startingWin) return c.state()
      if (!fresh('cross') || justAppeared() || partAppeared()) return c.state()
      const { outcome, state } = await c.acceptAsk(typeof eventId === 'string' ? eventId : undefined)
      padSay(outcome === 'answered' ? 'accepted' : outcome === 'picked' || outcome === 'ticked' ? 'switched' : 'blocked')
      return state
    })
    panels.handle('ask.submit', async ({ eventId }) => {
      if (listening || finishing || starting || startingWin) return c.state()
      const { outcome, state } = await c.submitTicked(typeof eventId === 'string' ? eventId : undefined)
      padSay(outcome === 'answered' ? 'accepted' : outcome === 'picked' ? 'switched' : 'blocked')
      return state
    })
    panels.handle('ask.move', ({ direction }) => c.askMove(direction === 'left' || direction === 'right' || direction === 'up' || direction === 'down' ? direction : 'down').state)
    panels.handle('ask.goto', ({ index }) => c.askGoto(Number(index)).state)
    panels.handle('ask.choose', async ({ index, label, eventId }) => {
      const { outcome, state } = await c.chooseOption(Number(index) || 0, String(label ?? ''), typeof eventId === 'string' ? eventId : undefined)
      padSay(outcome === 'answered' ? 'accepted' : outcome === 'picked' || outcome === 'ticked' ? 'switched' : 'blocked')
      return state
    })
    panels.handle('bot.step', ({ delta }) => {
      const d = Number(delta) < 0 ? -1 : 1
      return fresh(d < 0 ? 'previousBot' : 'nextBot') ? c.step(d) : c.state()
    })
    panels.handle('bot.select', ({ name }) => c.select(String(name), true))
    panels.handle('autoRead.set', ({ value }) => c.setAutoRead(value === true))
    panels.handle('rate.set', ({ rate }) => c.setRate(Number(rate)))
    panels.handle('notice.dismiss', () => c.dismissNotice())
    /** Closes the overlay (its Esc and its button); what the capture was doing is kept as a text, like the open/close key. */
    panels.handle('overlay.close', async () => {
      await closeOverlay()
      return { ok: true as const }
    })

    /** Ends a capture the way the open/close key does (the words stay as text), then closes the overlay. */
    const closeOverlay = async (): Promise<void> => {
      if (!overlay?.isOpen) return
      const wasListening = listening && mode === 'local' ? await stopListening().catch(() => false) : false
      if (wasListening) endIfIdle()
      await overlay.close()
    }

    // ---- what the person can see: a press only answers the question on screen ----
    let panelVisible = false
    let panelSeenAt = -Infinity
    /** The panel said it is shown, a moment ago (it says so every couple of seconds while it lives). */
    const panelOpen = () => panelVisible && now() - panelSeenAt < PANEL_SEEN_MS
    const inView = () => !!overlay?.isOpen || panelOpen()
    /** The question of the selected bot, and since when it has been on a screen that was already open. */
    let onScreen: { eventId: string | null; since: number } = { eventId: null, since: -Infinity }
    /** The part of it on screen, how many were decided, and since when the last decision brought another part. */
    let part = { current: 0, decided: 0, since: -Infinity }
    c.onChange(({ ask }) => {
      const eventId = ask?.eventId ?? null
      const decided = ask?.decisions.filter((d) => d.picked).length ?? 0
      const current = ask?.current ?? 0
      const next = eventId === onScreen.eventId && decided > part.decided && current !== part.current
      part = { current, decided, since: next ? now() : eventId === onScreen.eventId ? part.since : -Infinity }
      if (eventId !== onScreen.eventId) onScreen = { eventId, since: eventId && inView() ? now() : -Infinity }
    })
    const justAppeared = () => now() - onScreen.since < ASK_SETTLE_MS
    /** The next part came under the thumb: a press on an option was for the one before. Words said for it are not. */
    const partAppeared = () => now() - part.since < ASK_SETTLE_MS
    /** The question a press may answer now. */
    const askInView = () => (inView() && !justAppeared() ? (c.state().ask?.eventId ?? null) : null)
    /** What opens starts on the main chat, and says again what is in the box if it lost its destination. */
    const onOpen = () => {
      c.mainChats()
      if (c.state().draftFor?.lost) c.tellBox()
    }
    panels.handle('ui.visible', ({ visible }) => {
      if ((visible === true) !== panelVisible) orca.log(`panel ${visible === true ? 'shown' : 'hidden'}`)
      const opens = visible === true && !overlay?.isOpen && (!panelVisible || now() - panelSeenAt >= PANEL_GONE_MS) && !capturing()
      panelVisible = visible === true
      panelSeenAt = now()
      // It starts on the main chat every time it opens (never in the middle of a message).
      if (opens) onOpen()
      return { ok: true as const }
    })

    let pluginKey: string | null = null
    /** Shows the panel (`orca plugin open`) and asks it to focus its message box. */
    const usesLocalStt = () => !!stt?.available() && c.currentSettings.dictation === 'local'
    /** `focus`: ask the box to take focus (only Windows voice typing needs it). */
    const showPanel = async (focus = !usesLocalStt()): Promise<boolean> => {
      // The overlay is the panel now: nothing of Orca's to open or bring forward.
      if (overlay?.isOpen) {
        if (focus) c.requestFocus()
        return true
      }
      let opened = false
      try {
        pluginKey ??= await deps.cli.findPluginKey(PLUGIN_ID)
        if (pluginKey) {
          await deps.cli.openPanel(pluginKey, PANEL_ID)
          opened = true
        }
      } catch (error) {
        orca.log(`plugin open failed: ${(error as Error).message}`)
      }
      if (focus) c.requestFocus()
      return opened
    }
    /** Talk is capturing words: with the local engine ('local') or Windows voice typing ('windows'). */
    let listening = false
    let mode: 'local' | 'windows' = 'windows'
    let dictate: (() => Promise<boolean>) | null = null
    stt?.onLevel((rms) => {
      if (listening && mode === 'local') panels.post('level', { rms })
    })
    /** The local engine's phase, kept so a panel that opens (or reloads) mid-way can ask for it. */
    let enginePhase: 'idle' | 'loading' | 'transcribing' = 'idle'
    const postPhase = (phase: 'idle' | 'loading' | 'transcribing') => {
      enginePhase = phase
      panels.post('phase', { phase })
    }
    stt?.onPartial((text) => {
      if (listening && mode === 'local') panels.post('partial', { text })
    })
    /** The model is loading: it records meanwhile, and the words come when it is ready. */
    let engineLoading = false
    stt?.onLoading((loading) => {
      engineLoading = loading
      postPhase(loading ? 'loading' : finishing && mode === 'local' && enginePhase === 'loading' ? 'transcribing' : 'idle')
      if (!loading && listening && mode === 'local') pad?.feedback('listening', padOutputs)
    })
    stt?.onMic?.((name) => void c.setMic(name))
    const pause = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)))
    const startTimer = deps.setTimer ?? ((fn: () => void, ms: number) => {
      const timer = setTimeout(fn, ms)
      timer.unref?.()
      return { cancel: () => clearTimeout(timer) }
    })
    /** Words are being recorded or finished, or are about to be. */
    const capturing = () => listening || finishing > 0 || starting || startingWin
    let recordingLimit: { cancel(): void } | null = null
    /** The microphone of the last recording, for what is said about it. */
    let mic = ''
    /** What came of the last recording; `error`: why it could not be turned into text. */
    let heard: { outcome: 'text' | 'empty' | 'failed'; error: string } = { outcome: 'text', error: '' }
    const setListening = (on: boolean) => {
      listening = on
      recordingLimit?.cancel()
      recordingLimit = on ? startTimer(() => void keepRecording('recMax'), REC_MAX_MS) : null
      panels.post('listening', mode === 'local' ? { on, local: true } : { on })
      padSync()
    }
    /** Something other than a press ended the recording: the microphone closes, and it is said why and whether the words are in the box. */
    const keepRecording = async (why: 'recMax' | 'padGone' | 'micLost' | 'engineLost', vars: Record<string, string> = {}): Promise<void> => {
      if (!listening) return
      orca.log(`talk: recording ended: ${why}`)
      await stopListening(why)
      const { outcome, error } = heard
      const said = `${t(c.ui, `why.${why}`, vars)} ${t(c.ui, why === 'engineLost' && outcome !== 'text' ? 'kept.lost' : `kept.${outcome}`, { error })}`
      if (outcome === 'text') c.showBoxNotice(said)
      else c.showNotice(said)
      endIfIdle()
    }
    stt?.onLost?.(({ reason, mic: lost }) => void keepRecording(reason === 'mic-lost' ? 'micLost' : 'engineLost', { mic: lost || mic }))
    /**
     * Ends capture. Local: transcribes the recording into the draft. Windows: presses Win+H off.
     * `why`: it did not end by a press; that is what gets said, not "I heard nothing".
     */
    const stopListening = async (why?: string): Promise<boolean> => {
      if (!listening) return false
      finishing++
      try {
        return await endCapture(why)
      } finally {
        finishing--
      }
    }
    const endCapture = async (why?: string): Promise<boolean> => {
      setListening(false)
      if (mode === 'local' && stt) {
        postPhase(engineLoading ? 'loading' : 'transcribing')
        padSay('transcribing')
        let outcome: 'text' | 'empty' | 'failed' = 'failed'
        let failed = ''
        try {
          const said = await stt.stop()
          orca.log(`talk: heard ${said.text.length} characters (${said.language || '?'}, ${said.ms} ms)`)
          if (said.text.trim()) {
            c.appendDraft(said.text)
            outcome = 'text'
          } else {
            outcome = 'empty'
            if (!why) c.showNotice(t(c.ui, 'notice.heardNothing', { mic }))
          }
        } catch (error) {
          failed = (error as Error).message
          orca.log(`talk: transcription failed: ${failed}`)
          if (!why) c.showNotice(t(c.ui, 'notice.transcribeFailed', { error: failed }))
        } finally {
          heard = { outcome, error: failed }
          postPhase('idle')
          // Cyan ends here: a send turns it purple at once (idle waits before it lets go of the colour).
          // Nothing heard: "no" (amber) unless a reply is awaited, whose purple comes back instead.
          if (outcome === 'text' || padBusy()) padSettle()
          else padSay('blocked')
        }
        return true
      }
      heard = { outcome: 'text', error: '' }
      const off = dictate ? await dictate() : false
      if (!off) orca.log('voice typing: could not turn it off (Orca not in front)')
      return true
    }
    /** The words are being finished (transcribed, sent): a Cross meanwhile must not answer a question. */
    let finishing = 0
    /** The bots may talk again, unless a recording is on or starting. */
    const endIfIdle = () => {
      if (!listening && !starting) c.endDictation()
    }
    const sendNow = async (answerTo: string | null): Promise<string> => {
      const { outcome, state } = await c.send(undefined, undefined, answerTo)
      if (outcome === 'changed') padSay('blocked')
      if (outcome === 'empty') {
        c.showNotice(t(c.ui, 'notice.nothingToSend'))
        padSay('blocked')
      }
      // The words answered a question: the whole of it (accepted) or one decision of it.
      if (outcome === 'answered') padSay('accepted')
      else if (outcome === 'picked') padSay('switched')
      return outcome === 'busy' ? t(c.ui, 'cmd.stillSending') : outcome === 'already' ? t(c.ui, 'cmd.alreadySent') : detail(state)
    }
    /**
     * Cross: with words in the box it sends them; with none it chooses the highlighted option of
     * the question the selected bot has put to its owner ("Needs you"; it ticks in a multiple one),
     * else it says there is nothing to send. Square (talk again) is what records and sends by voice.
     */
    const crossAction = async (): Promise<string> => {
      if (!fresh('cross')) return say('cmd.repeated')
      if (listening) return sendSpoken()
      if (finishing || starting || startingWin) return say('cmd.finishing')
      // Words that lost their destination are not what a press on a question is for.
      if ((!c.state().draft.trim() || c.aside) && c.state().ask) {
        const eventId = askInView()
        if (!eventId || partAppeared()) {
          padSay('blocked')
          return say(inView() ? 'cmd.questionNew' : 'cmd.questionHidden')
        }
        const { outcome, state } = await c.acceptAsk(eventId)
        if (outcome === 'answered') {
          padSay('accepted')
          return t(c.ui, 'cmd.answered', { bot: nameOf(state) })
        }
        if (outcome === 'picked' || outcome === 'ticked') {
          padSay('switched')
          return detail(state)
        }
        if (outcome === 'busy') return t(c.ui, 'cmd.stillSending')
        if (outcome === 'no-recommended') {
          padSay('blocked')
          return say('cmd.noMarked')
        }
        if (outcome === 'changed') return say('cmd.questionChanged')
        if (outcome === 'failed') return detail(state)
      }
      if (c.justReturned) {
        padSay('blocked')
        return say('cmd.draftNew')
      }
      if (c.state().draftFor?.lost && !inView()) {
        // The notice has to be seen before a press can send them elsewhere.
        padSay('blocked')
        void showPanel(false)
        return say('cmd.draftHidden')
      }
      return sendNow(askInView())
    }
    /** Ends capture, lets the last words reach the box, then sends. */
    const sendSpoken = async (): Promise<string> => {
      orca.log('talk: stopping and sending')
      finishing++
      try {
        const ended = await stopListening()
        if (ended && mode === 'windows') await pause(SETTLE_MS)
        // Nothing was heard, or it could not be transcribed: that was said, and what it was going to be added to does not leave alone.
        if (ended && heard.outcome !== 'text') return c.state().notice ?? detail(c.state())
        return await sendNow(null)
      } finally {
        finishing--
        // Sent, empty or refused as busy: this recording is over, so the bots may talk again.
        endIfIdle()
      }
    }
    /** Talk with the local engine: no focus, no keys; the words come from the microphone. */
    let starting = false
    /** Cancel arrived (or the controller left) while the microphone was still opening: the recording must not start. */
    let abortStart: false | 'cancelled' | 'padGone' = false
    const talkLocal = async (engine: SttPort, aim: string | null): Promise<string> => {
      if (starting) return say('cmd.loadingModel')
      mode = 'local'
      starting = true
      // The bot that was talking falls silent now, not when the model is ready.
      c.beginDictation(aim)
      void showPanel(false)
      try {
        const settings = c.currentSettings
        const started = await engine.start({ language: settings.dictationLanguage, hotwords: c.botNames.join(', ') })
        if (abortStart) {
          if (abortStart === 'padGone') c.showNotice(`${t(c.ui, 'why.padGone')} ${t(c.ui, 'kept.empty')}`)
          abortStart = false
          engine.cancel()
          return say('cmd.cancelledEarly')
        }
        mic = started.mic
        c.setMic(mic)
        setListening(true)
        orca.log(`talk: recording from ${mic}`)
        return say('cmd.listeningLocal')
      } catch (error) {
        setListening(false)
        orca.log(`talk: could not start the local transcriber: ${(error as Error).message}`)
        const { code, mic: failed, message } = error as SttError
        if (abortStart === 'padGone') c.showNotice(`${t(c.ui, 'why.padGone')} ${t(c.ui, 'kept.empty')}`)
        else if (code === 'no-mic') c.showNotice(t(c.ui, 'notice.noMic'))
        else if (code === 'mic-failed') c.showNotice(t(c.ui, 'notice.micBlocked', { mic: failed }))
        else c.showNotice(t(c.ui, 'notice.micFailed', { error: message }))
        return `${PRODUCT}: ${(error as Error).message}`
      } finally {
        starting = false
        abortStart = false
        // Nothing is recording (it failed or was cancelled): the bots may talk again.
        endIfIdle()
      }
    }
    /** Windows voice typing is being turned on (showing the panel, waiting for focus). */
    let startingWin = false
    const talk = async (): Promise<string> => {
      if (!fresh('talk')) return say('cmd.repeated')
      if (listening) return sendSpoken()
      // The last recording is still being turned into words: a new one now would mix with it.
      if (finishing) return say('cmd.finishing')
      if (!inView()) c.mainChats()
      // The words are for what is on screen now: the bot, its chat and the question, if one is in view.
      const aim = askInView()
      if ((c.aside && aim) || c.doubtful) c.setAside()
      if (c.draftIsForAnother(aim)) {
        if (c.state().draftFor?.lost) c.tellBox()
        else c.showBoxNotice(t(c.ui, 'notice.draftOther', { bot: c.state().draftFor?.bot ?? '' }))
        padSay('blocked')
        void showPanel(false)
        return say('cmd.draftOther')
      }
      if (usesLocalStt()) return talkLocal(stt!, aim)
      mode = 'windows'
      c.beginDictation(aim)
      startingWin = true
      try {
        if (!dictate) {
          return (await showPanel()) ? say('cmd.panelShownWinH') : say('cmd.nowWinH')
        }
        orca.log('talk: showing the panel, waiting for the box to take focus')
        const focused = waitFocus(2_500)
        const shown = await showPanel()
        if (!(await focused)) return shown ? say('cmd.noFocus') : say('cmd.nowWinH')
        if (!(await dictate())) return say('cmd.notInFront')
        setListening(true)
        return say('cmd.listeningWindows')
      } finally {
        startingWin = false
        endIfIdle()
      }
    }
    panels.handle('talk', async () => ({ result: await talk(), listening }))
    /** Listen / Stop. While Talk captures words it ends the capture and keeps the text in the box (no send). */
    const listenOrKeep = async (): Promise<WalkieState> => {
      if (listening) {
        orca.log('listen: ending the capture without sending')
        await stopListening()
        endIfIdle()
        return c.state()
      }
      // A multiple question with options ticked: Triangle confirms them instead of reading again.
      if ((!c.state().draft.trim() || c.aside) && c.canSubmitTicked && askInView() && !finishing && !starting && !startingWin) {
        const { outcome, state } = await c.submitTicked()
        padSay(outcome === 'answered' ? 'accepted' : outcome === 'picked' ? 'switched' : 'blocked')
        return state
      }
      return c.listen()
    }
    panels.handle('listen', () => (fresh('listen') ? listenOrKeep() : c.state()))
    /**
     * Cancel (Circle): while Talk captures, ends the capture and throws the audio away (Windows
     * voice typing: also what it typed); else stops what is read aloud; else clears an unsent draft.
     */
    const cancel = async (): Promise<string> => {
      if (!fresh('cancel')) return say('cmd.repeated')
      // Words are being finished (transcribed, sent): cancelling now would delete a draft the send still uses.
      if (finishing && !listening) {
        padSay('blocked')
        return say('cmd.finishing')
      }
      if (!listening && !starting && !c.state().speaking && c.justReturned) {
        padSay('blocked')
        return say('cmd.draftNew')
      }
      let what: 'discarded' | 'deleted' | 'stopped' | null = null
      if (listening) {
        setListening(false)
        if (mode === 'local') stt?.cancel()
        else {
          if (dictate) await dictate().catch(() => false)
          c.clearDraft()
        }
        what = 'discarded'
      } else if (starting) {
        abortStart = 'cancelled'
        what = 'discarded'
      } else if (c.state().speaking) {
        // The voice first: the unsent words stay for the next press.
        c.stop()
        what = 'stopped'
      } else if (c.clearDraft()) {
        what = 'deleted'
      }
      endIfIdle()
      if (!what) {
        padSay('blocked')
        // What is going out already left the box: there is nothing to delete.
        if (c.isSending) return t(c.ui, 'cmd.stillSending')
        return say('cmd.nothingToCancel')
      }
      orca.log(`cancel: ${what}`)
      panels.post('cancelled', { what })
      padSay('cancelled')
      return `${say(what === 'discarded' ? 'cmd.discarded' : what === 'deleted' ? 'cmd.deleted' : 'cmd.stopped')}.`
    }
    panels.handle('cancel', async () => {
      await cancel()
      return c.state()
    })
    panels.handle('listening.get', () => (mode === 'local' ? { on: listening, local: true, phase: enginePhase } : { on: listening, phase: enginePhase }))
    const once = (action: string, run: () => Promise<string>) => async () => (fresh(action) ? run() : say('cmd.repeated'))
    const detail = (state: WalkieState) => state.detail

    /** L1 / R1: a tick on the controller when the bot changed; nothing to switch to is "blocked". */
    const stepBot = async (step: () => Promise<WalkieState>): Promise<string> => {
      const before = c.state().selected
      const after = (await step()).selected
      padSay(after && after !== before ? 'switched' : 'blocked')
      return after ?? t(c.ui, 'panel.noBots')
    }
    /** L2 / R2: the previous or next chat of the bot, with the panel in view and no message half said. */
    const stepChat = async (delta: number): Promise<WalkieState> => {
      if (!inView() || listening || finishing || starting || startingWin) {
        padSay('blocked')
        return c.state()
      }
      const { moved, state } = await c.stepChat(delta)
      padSay(moved ? 'switched' : 'blocked')
      return state
    }
    panels.handle('chat.step', ({ delta }) => stepChat(Number(delta) < 0 ? -1 : 1))
    /** One function per action, shared by Orca's commands and the F14-F19 keys. */
    const actions: Record<Exclude<HotkeyAction, 'open'>, () => Promise<string>> = {
      talk,
      send: crossAction,
      listen: once('listen', async () => detail(await listenOrKeep())),
      cancel,
      previousBot: once('previousBot', () => stepBot(() => c.previousBot())),
      nextBot: once('nextBot', () => stepBot(() => c.nextBot()))
    }
    for (const [id, run] of Object.entries(actions)) orca.commands.register(id, run)
    orca.commands.register('toggleAutoRead', async () => t(c.ui, (await c.toggleAutoRead()).autoRead ? 'cmd.autoReadOn' : 'cmd.autoReadOff'))

    /**
     * One press of F14-F19 or of a DualSense button: acts only with Orca in front, and once even
     * when the same press arrives twice (the button read directly and the F-key a key mapper such as DSX sends).
     */
    const runKey = (action: Exclude<HotkeyAction, 'open'>, orcaFront: boolean, from: 'key' | 'button') => {
      if (action === 'cancel' && from === 'key' && (orcaFront || overlay?.isOpen) && pad?.onRelease && pad.available() && !held.has('circle')) {
        // Circle does two things by how long it is held, and only the controller knows that: if it
        // reports the same press, that one decides and this key is dropped.
        keyCancel?.cancel()
        keyCancel = startTimer(() => runNow(action, orcaFront, from), ECHO_WAIT_MS)
        return
      }
      runNow(action, orcaFront, from)
    }
    let keyCancel: { cancel(): void } | null = null
    const runNow = (action: Exclude<HotkeyAction, 'open'>, orcaFront: boolean, from: 'key' | 'button') => {
      if (!orcaFront && !overlay?.isOpen) return orca.log(`${action} ${from} ignored: Orca is not in front`)
      // The button is still down: this key is its echo, however late a key mapper sends it.
      if (from === 'key' && [...held].some((b) => PAD_ACTIONS[b] === action)) return
      if (!fresh(`press:${action}`)) return
      void actions[action]()
        .then((result) => orca.log(`${action} ${from}: ${result}`))
        .catch((error) => orca.log(`${action} ${from} failed: ${(error as Error).message}`))
    }

    /** The D-pad moves on a question, only while the person can see it: the overlay, or Orca in front with the panel open. */
    const dpad = (button: PadButton, orcaFront: boolean) => {
      const direction = button === 'up' || button === 'down' || button === 'left' || button === 'right' ? button : null
      if (!direction || !c.state().ask) return
      if (!overlay?.isOpen && !(orcaFront && panelOpen())) return orca.log(`D-pad ${direction} ignored: the panel is not open`)
      const { moved } = c.askMove(direction)
      padSay(moved ? 'switched' : 'blocked')
    }
    /** When the open/close key last ran; a second one inside OPEN_ECHO_MS is the same touchpad press seen twice. */
    let lastOpenAt = -Infinity
    // ---- DualSense directo (src/pad.ts; nothing happens without walkie-pad.exe or a controller) ----
    // Buttons read straight from the controller run the same actions as the F-keys; the touchpad
    // presses the open/close key (F13) so the key helper, which owns it, brings Orca forward. The
    // controller answers each step with a short vibration and lightbar colour (setting padFeedback).
    const PAD_ACTIONS: Partial<Record<PadButton, HotkeyAction>> = { square: 'talk', cross: 'send', triangle: 'listen', circle: 'cancel', l1: 'previousBot', r1: 'nextBot', touchpad: 'open' }
    /** The controller's buttons that are down now. */
    const held = new Set<PadButton>()
    /** Buttons being held for HOLD_MS; `short` runs if they come up before. */
    const holds = new Map<PadButton, { timer: { cancel(): void }; short?: () => void }>()
    const endHold = (button: PadButton, released: boolean) => {
      const hold = holds.get(button)
      holds.delete(button)
      hold?.timer.cancel()
      if (released) hold?.short?.()
    }
    const startHold = (button: PadButton, long: () => Promise<void>, short?: () => void) => {
      endHold(button, false)
      const timer = startTimer(() => {
        holds.delete(button)
        void long().catch((error) => orca.log(`${button} held failed: ${(error as Error).message}`))
      }, HOLD_MS)
      holds.set(button, { timer, short })
    }
    /** Circle held: no to the question that was on screen when it went down. */
    const reject = async (eventId: string) => {
      if (!inView()) return padSay('blocked')
      const { outcome } = await c.rejectAsk(eventId)
      orca.log(`circle held: ${outcome}`)
      if (outcome !== 'answered' && outcome !== 'picked') return padSay('blocked')
      panels.post('decided', { what: 'rejected' })
      padSay('rejected')
    }
    /** Circle down. With a question on screen it waits to know whether it is held; a reading falls silent at once either way. */
    const circleDown = (orcaFront: boolean) => {
      keyCancel?.cancel()
      keyCancel = null
      const busy = listening || starting || startingWin || finishing
      const eventId = pad?.onRelease && (orcaFront || overlay?.isOpen) && !busy ? askInView() : null
      if (!eventId) return runKey('cancel', orcaFront, 'button')
      fresh('press:cancel')
      const silenced = c.state().speaking
      if (silenced) void cancel()
      startHold('circle', () => reject(eventId), silenced ? undefined : () => void cancel())
    }
    /** Options held: stops the selected bot's agent if Orca allows it, and says what happened. */
    const stopAgent = async () => {
      if (!inView()) return padSay('blocked')
      sayStop(await c.stopAgent(sayStop))
    }
    const sayStop = ({ outcome, bot, error }: StopOutcome) => {
      orca.log(`stop: ${outcome}${error ? ` (${error})` : ''}`)
      const NOTICE = { asked: 'notice.asked', stopped: 'notice.stopped', unconfirmed: 'notice.stopUnconfirmed', unsupported: 'notice.cannotStop', idle: 'notice.stopIdle', failed: 'notice.stopFailed', 'no-bot': 'err.pickFirst' } as const
      c.showNotice(t(c.ui, NOTICE[outcome], { bot, error: error ?? '' }))
      // Felt even while an answer is awaited (the usual moment to stop); then that colour comes back.
      if (listening) return
      pad?.feedback(outcome === 'stopped' || outcome === 'asked' ? outcome : 'blocked', padOutputs)
      if (padBusy()) startTimer(() => listening || padSettle(), 1_000)
    }
    currentPad?.dispose()
    const pad = deps.pad?.() ?? null
    currentPad = pad
    // Silent until the saved setting is read: a press while it loads must not drive the motors or lights.
    let padOutputs: PadOutputs = { rumble: false, light: false, gain: gainOf(undefined) }
    let padReads = 0
    const readPadOutputs = async () => {
      const mine = ++padReads
      let value: unknown
      let strength: unknown
      try {
        value = await orca.settings.get('padFeedback')
        strength = await orca.settings.get('padIntensity')
      } catch {
        return // a failed read keeps what is known (silent until a first good read)
      }
      if (mine !== padReads) return // a newer read is in flight
      padOutputs = { rumble: value !== 'light' && value !== 'off', light: value !== 'vibration' && value !== 'off', gain: gainOf(strength) }
      pad?.configure?.(padOutputs)
    }
    if (pad) {
      void readPadOutputs()
      orca.settings.onDidChange(() => void readPadOutputs())
    }
    /** Feedback the worker states directly (cancel; the orchestrator's "accepted"). */
    const padSay = (kind: 'cancelled' | 'accepted' | 'rejected' | 'transcribing' | 'switched' | 'blocked' | 'idle') => {
      // A tick or a "no" must not wipe the colour of a step in progress (blue recording, purple thinking).
      if ((kind === 'switched' || kind === 'blocked') && padBusy()) return
      pad?.feedback(kind, padOutputs)
    }
    /** A recording, a send in flight (any bot) or a reply still awaited: a colour is showing that must stay. */
    const padBusy = () => listening || c.isSending || c.state().waitingFor.length > 0
    /** The cyan of transcribing is over: back to purple if a reply is still awaited, else let go. */
    const padSettle = () => pad?.feedback(c.isSending || c.state().waitingFor.length > 0 ? 'thinking' : 'idle', padOutputs)
    const tracker = new FeedbackTracker()
    /** Listening, thinking, ready or idle, from the recording flag and the core's state. */
    const padSync = () => {
      if (!pad) return
      const state = c.state()
      const kind = tracker.update({
        listening,
        sending: c.isSending,
        waitingFor: state.waitingFor.length
      })
      if (kind) pad.feedback(kind === 'listening' && engineLoading && mode === 'local' ? 'loading' : kind, padOutputs)
    }
    c.onChange(() => padSync())
    // An answer of any bot is "ready" (told after the state change, which may have said idle).
    c.onArrival(() => pad?.feedback('ready', padOutputs))
    pad?.onRelease?.((button) => {
      held.delete(button)
      endHold(button, true)
    })
    pad?.onConnection?.((connected) => {
      held.clear()
      for (const button of [...holds.keys()]) endHold(button, false)
      if (connected) return
      if (listening) void keepRecording('padGone')
      else if (starting) abortStart = 'padGone'
    })
    pad?.onPress((press) => {
      // Told apart from a press only by a controller that also says when a button comes up.
      if (pad.onRelease) held.add(press.button)
      if (press.button === 'create') return endHold('options', false) // Create + Options opens Orca (a key mapper's)
      if (press.button === 'options') {
        if (pad.onRelease && !held.has('create') && (press.orcaFront || overlay?.isOpen)) startHold('options', stopAgent)
        return
      }
      if (press.button === 'l2' || press.button === 'r2') {
        if (press.orcaFront || overlay?.isOpen) void stepChat(press.button === 'l2' ? -1 : 1)
        return
      }
      const action = PAD_ACTIONS[press.button]
      if (action === 'cancel') return circleDown(press.orcaFront)
      if (!action) return dpad(press.button, press.orcaFront)
      if (action !== 'open') return runKey(action, press.orcaFront, 'button')
      // DSX may still map the touchpad to F13 too: one open/close per press, whichever arrives first.
      if (now() - lastOpenAt < OPEN_ECHO_MS) return orca.log('touchpad: the open/close key just ran; not pressing it again')
      const key = currentHotkey?.key?.('open')
      if (key) pad.tap(key)
      else orca.log('touchpad: the open/close key is not registered')
    })
    // ---- end DualSense directo ----

    if (currentStt && currentStt !== deps.stt) currentStt.dispose()
    currentStt = deps.stt ?? null
    currentHotkey?.dispose()
    currentHotkey = null
    void currentOverlay?.close().catch(() => {})
    currentOverlay = null
    void currentPadLock?.release().catch(() => {})
    const padLock = deps.padLock?.() ?? null
    currentPadLock = padLock
    /** Said once each: the panel is for something else. */
    const toldLock = new Set<string>()
    // A start: whatever an earlier run left hidden (it was stopped while the overlay was open) is shown again.
    void padLock?.recover().catch(() => {})
    if (deps.hotkey) {
      let port: HotkeyPort | null = null
      const layer = new Layer({
        front: (hwnd) => port?.front(hwnd) ?? Promise.resolve(false),
        show: showPanel,
        // `plugin open` opens the right sidebar when it is closed; hiding it closes the panel.
        hide: async () => {
          await orca.host.call('commands.run', { action: 'sidebar.right.toggle' })
          panelVisible = false // known now, whatever the page gets to say while it goes
        },
        log: (message) => orca.log(message)
      })
      overlay = deps.overlay?.({
        helper: {
          capture: (hwnd, file) => port?.capture?.(hwnd, file) ?? Promise.resolve(null),
          place: (marker) => port?.place?.(marker) ?? Promise.resolve(false),
          front: (hwnd) => port?.front(hwnd) ?? Promise.resolve(false)
        },
        handlers,
        locale: () => c.ui,
        log: (message) => orca.log(message),
        onClosed: (previous) => {
          orca.log(`overlay closed${previous ? `; focus back to ${previous}` : ''}`)
          void padLock?.release().catch(() => {})
        }
      }) ?? null
      currentOverlay = overlay
      port = deps.hotkey((press) => {
        if (press.action === 'open') {
          // The touchpad (read directly) and DSX's own F13 mapping are one press: the second is an echo.
          if (now() - lastOpenAt < OPEN_ECHO_MS) {
            orca.log('open key ignored: echo of the touchpad press')
            return
          }
          lastOpenAt = now()
          if (usesLocalStt()) void stt!.warm().catch((error) => orca.log(`transcriber warm-up failed: ${(error as Error).message}`))
          // The overlay is open: the key closes it. Another app in front (a game): the key opens the overlay over it.
          if (overlay?.isOpen) {
            void closeOverlay().then(() => orca.log('open/close key: overlay closed'))
            return
          }
          if (overlay && !press.orcaFront && c.currentSettings.overlay !== 'off') {
            const over = overlay
            if (!inView() && !capturing()) onOpen()
            else c.lookAtChat()
            void over
              .open(press.foreground)
              .then(async (result) => {
                orca.log(`open/close key: overlay ${result}`)
                // Only this plugin hears the controller while the overlay is open.
                if (result === 'opened' && deps.padLock && c.currentSettings.overlayPadLock !== 'off') {
                  const locked = (await padLock?.engage().catch(() => 'failed' as const)) ?? 'missing'
                  orca.log(`pad lock: ${locked}`)
                  if (!over.isOpen) return void padLock?.release().catch(() => {})
                  if (locked !== 'locked' && !toldLock.has(locked)) {
                    toldLock.add(locked)
                    c.showNotice(t(c.ui, `lock.${locked}`))
                  }
                }
                // The overlay could not open (no browser, no picture of the screen): the old way, Orca forward.
                if (result === 'failed') return orca.log(`open/close key: ${await layer.press(press)}`)
              })
              .catch((error) => orca.log(`overlay failed: ${(error as Error).message}`))
            return
          }
          // Closing while voice typing listens: turn it off first (it needs Orca in front).
          const before = listening && (mode === 'local' || press.orcaFront) ? stopListening() : Promise.resolve(false)
          void before
            .catch(() => false)
            .then((wasListening) => {
              if (wasListening) endIfIdle()
              return layer.press(press)
            }).then((result) => orca.log(`open/close key: ${result}`))
          return
        }
        // F14-F19 act only with Orca in front (the game keeps them, unused, otherwise).
        runKey(press.action, press.orcaFront, 'key')
      })
      const hotkey = port
      if (hotkey.dictate) dictate = () => hotkey.dictate!()
      currentHotkey = {
        front: (hwnd) => hotkey.front(hwnd),
        key: (action) => hotkey.key?.(action),
        capture: (hwnd, file) => hotkey.capture?.(hwnd, file) ?? Promise.resolve(null),
        place: (marker) => hotkey.place?.(marker) ?? Promise.resolve(false),
        dispose: () => {
          layer.dispose()
          hotkey.dispose()
        }
      }
    }

    if (deps.importFile) {
      const taken = await importOnce(deps.importFile, {
        getStorage: (key) => orca.storage.get(key),
        setStorage: (key, value) => orca.storage.set(key, value as never),
        setSetting: (key, value) => orca.settings.set(key, value as never),
        log: (message) => orca.log(message)
      })
      if (taken) await c.reloadSettings()
    }
    // Ready first: the bot list comes from the Orca CLI, which can be slow, and fills in when it answers.
    await c.start({ background: true })
  }
}

/**
 * `--worktree` selector for the mailbox: the focused workspace if it is a local one (a
 * workspace.list row with hostId local or null), else the first local workspace, else null.
 */
export async function findWorkspace(orca: OrcaWorkerApi): Promise<string | null> {
  const { workspaces } = await orca.host.call('workspace.list', {}).catch(() => ({ workspaces: [] as { id: string; hostId: string | null }[] }))
  const local = workspaces.filter((w) => w.hostId === 'local' || w.hostId === null)
  const context = await orca.host.call('workspace.readContext', {}).catch(() => null)
  const focused = local.find((w) => w.id === context?.workspaceId)
  const chosen = focused ?? local[0]
  return chosen ? `id:${chosen.id}` : null
}

const activate = createActivate((orca, notice) => {
  const log = (message: string) => orca.log(message)
  const speaker = new Speaker({ log })
  return {
    importFile: IMPORT_FILE,
    localBots: () => readLocalBots(),
    stt: process.platform === 'win32' ? new LocalStt({ log }) : undefined,
    avatar: (name, servers) => (servers ? readServerAvatar(name, servers) : readAvatar(name)),
    pad:
      process.platform === 'win32'
        ? () => {
            const pad = new DualSensePad({ log })
            pad.start()
            return pad
          }
        : undefined,
    cli: new OrcaCli({ run: createRunner(), worktree: () => findWorkspace(orca) }),
    voice: new Narrator(speaker, new EdgeEngine(speaker), new WindowsEngine(speaker), notice, {
      engine: new EdgeEngine(speaker, piperSynth(), undefined, 'wav'),
      available: piperInstalled
    }),
    overlay:
      process.platform === 'win32' && process.env.LOCALAPPDATA
        ? (config) =>
            new Overlay({
              helper: config.helper,
              handlers: config.handlers,
              dir: path.join(process.env.LOCALAPPDATA!, 'walkie', 'overlay'),
              locale: config.locale,
              log: config.log,
              onClosed: config.onClosed
            })
        : undefined,
    padLock: () => {
      const exe = process.platform === 'win32' && process.env.LOCALAPPDATA ? hidHidePath() : null
      if (!exe) return null
      const dir = path.join(process.env.LOCALAPPDATA!, 'walkie')
      const file = path.join(dir, 'padlock.json')
      return new PadLock({
        file,
        log,
        reader: PAD_EXE,
        restart: taskRestart(dir),
        watch: startWatcher({ file, hidHide: exe }),
        run: hidHideRunner(exe),
        confirmVirtual: viGEmConfirm()
      })
    },
    hotkey:
      process.platform === 'win32'
        ? (onPress) => {
            const hotkey = new GlobalHotkey({ onPress, log, onUnavailable: notice })
            hotkey.start()
            return hotkey
          }
        : undefined
  }
})

export default activate

export async function deactivate(): Promise<void> {
  currentStt?.dispose()
  currentStt = null
  currentPad?.dispose()
  currentPad = null
  const core = current
  current = null
  await currentOverlay?.close().catch(() => false)
  currentOverlay = null
  await currentPadLock?.release().catch(() => {})
  currentPadLock = null
  currentHotkey?.dispose()
  currentHotkey = null
  await core?.dispose()
}
