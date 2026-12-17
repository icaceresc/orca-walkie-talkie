/**
 * DualSense directo: reads the controller's buttons and answers with vibration and lightbar,
 * talking to it over HID (USB or Bluetooth) without DSX. The helper walkie-pad.exe
 * (scripts/pad/walkie-pad.cs, installed and allowed through HidHide by scripts/install-pad.ps1) is a
 * thin pipe; everything that needs to be right lives here, where it is tested: which bits are
 * which button, how an output report is built, the Bluetooth CRC, the feedback patterns.
 *
 * Rules: input is passive (the helper reads its own copy of each report; DSX and games see the
 * same as before). Output only answers an action of the plugin: a short pattern that ends with the
 * motors at 0 and the lightbar released; an idle plugin writes nothing. Over Bluetooth nothing is
 * written while the helper has not seen the controller in full mode on that connection (a write
 * could switch it for every reader): output waits for a full report, and a simple report seen
 * later takes it away again; meanwhile vibration and light stay off, silently.
 * Report layout: Linux `hid-playstation` (Sony), checked against reports read from a real controller.
 * Orca-free: the worker injects what to do with a press.
 *
 * Known limit: DSX also drives the lightbar and motors, and its colour cannot be read back. The
 * plugin only undoes what it set (motors to 0, "release LEDs"), which may also end an effect DSX
 * started meanwhile; it does not restore DSX's colour.
 */
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'

export type PadButton = 'square' | 'cross' | 'triangle' | 'circle' | 'l1' | 'r1' | 'l2' | 'r2' | 'create' | 'options' | 'touchpad' | 'up' | 'down' | 'left' | 'right'
/** The four D-pad directions (the hat switch); a diagonal is two of them. */
export const DPAD: readonly PadButton[] = ['up', 'right', 'down', 'left']
export type PadFeedback = 'listening' | 'loading' | 'transcribing' | 'thinking' | 'ready' | 'cancelled' | 'accepted' | 'rejected' | 'asked' | 'stopped' | 'switched' | 'blocked' | 'idle'
export type Transport = 'usb' | 'bt'
/** A button went down; `foreground`/`orcaFront`: the window in front at that moment. */
export type PadPress = { button: PadButton; foreground: string; orcaFront: boolean }
/** What the controller may do as feedback (setting `padFeedback`). */
export type PadOutputs = {
  rumble: boolean
  light: boolean
  /** How much stronger than the base patterns the motors run (1 = soft); absent = 1. */
  gain?: number
}

/** The setting `padIntensity`: soft is the base strength, medium (the default) twice that, strong three times. */
export const INTENSITY_GAIN = { soft: 1, medium: 2, strong: 3 } as const
export type Intensity = keyof typeof INTENSITY_GAIN
export const gainOf = (value: unknown): number => (typeof value === 'string' && value in INTENSITY_GAIN ? INTENSITY_GAIN[value as Intensity] : INTENSITY_GAIN.medium)
const scaleMotor = (value: number, gain: number): number => (value <= 0 ? 0 : Math.min(255, Math.round(value * gain)))

export type PadPort = {
  /** The helper is installed and a DualSense is connected and visible to it. */
  available(): boolean
  onPress(listener: (press: PadPress) => void): void
  /** A button came up (what a hold is measured with); absent in older fakes. */
  onRelease?(listener: (button: PadButton) => void): void
  /** The controller connected or went away (off, out of range, unplugged, or its helper died). */
  onConnection?(listener: (connected: boolean) => void): void
  /** One short physical answer; `idle` returns to neutral (only if something is to undo). */
  feedback(kind: PadFeedback, outputs?: PadOutputs): void
  /** The setting `padFeedback`: a channel switched off stops its pending steps and undoes its own state. */
  configure?(outputs: PadOutputs): void
  /** Presses one of the plugin's keys (F13-F24) so the touchpad reaches it like DSX's mapping. */
  tap(key: string): void
  dispose(): void
}

// ------------------------------------------------------------------------------- input

/** [byte offset from the button block, bit] of each button (hid-playstation DS_BUTTONS*). */
const BITS: Partial<Record<PadButton, [number, number]>> = {
  square: [0, 0x10],
  cross: [0, 0x20],
  circle: [0, 0x40],
  triangle: [0, 0x80],
  l1: [1, 0x01],
  r1: [1, 0x02],
  // The triggers' digital bits, set as soon as they are pulled past their rest.
  l2: [1, 0x04],
  r2: [1, 0x08],
  create: [1, 0x10],
  options: [1, 0x20],
  touchpad: [2, 0x02]
}
/**
 * The D-pad is the low nibble of the first button byte, a hat switch: 0 up, 1 up-right, 2 right,
 * 3 down-right, 4 down, 5 down-left, 6 left, 7 up-left, 8 (or more) released.
 */
const HAT: Record<number, PadButton[]> = {
  0: ['up'],
  1: ['up', 'right'],
  2: ['right'],
  3: ['down', 'right'],
  4: ['down'],
  5: ['down', 'left'],
  6: ['left'],
  7: ['up', 'left']
}
export const PAD_BUTTONS: PadButton[] = ['square', 'cross', 'triangle', 'circle', 'l1', 'r1', 'l2', 'r2', 'create', 'options', 'touchpad', ...DPAD]

/**
 * Where the three button bytes start: USB report 0x01 at 8; Bluetooth full report 0x31 at 9 (one
 * extra header byte); Bluetooth simple report 0x01 (10 bytes, before anyone asks for full mode) at
 * 5. The helper checks whole reports (length, and the full report's CRC) and sends the first 16
 * bytes (the simple report's 10); here each format needs at least its button bytes, and an id
 * only counts on its own transport.
 */
export function buttonOffset(report: Uint8Array, transport: Transport): number {
  if (transport === 'usb') return report[0] === 0x01 && report.length >= 11 ? 8 : -1
  if (report[0] === 0x01) return report.length >= 8 ? 5 : -1
  if (report[0] === 0x31) return report.length >= 12 ? 9 : -1
  return -1
}

/** The buttons this plugin uses that are down in one input report; null if it is not one. */
export function parseButtons(report: Uint8Array, transport: Transport): Set<PadButton> | null {
  const at = buttonOffset(report, transport)
  if (at < 0) return null
  const down = new Set<PadButton>()
  for (const button of PAD_BUTTONS) {
    const bits = BITS[button]
    if (bits && report[at + bits[0]] & bits[1]) down.add(button)
  }
  for (const direction of HAT[report[at] & 0x0f] ?? []) down.add(direction)
  return down
}

/** Buttons down now that were up before. */
export function newlyPressed(before: Set<PadButton>, now: Set<PadButton>): PadButton[] {
  return PAD_BUTTONS.filter((b) => now.has(b) && !before.has(b))
}

export type Firmware = { build: string; hardware: number; firmware: number; update: number }

/** Feature report 0x20: build date, hardware (u32 @24), firmware (u32 @28), update version (u16 @44). */
export function parseFirmware(hex: string): Firmware | null {
  const b = hexToBytes(hex)
  if (b.length < 46 || b[0] !== 0x20) return null
  const u32 = (i: number) => (b[i] | (b[i + 1] << 8) | (b[i + 2] << 16) | (b[i + 3] << 24)) >>> 0
  const text = (from: number, to: number) => String.fromCharCode(...b.subarray(from, to)).replace(/[^\x20-\x7e]/g, '').replace(/\s+/g, ' ').trim()
  const build = `${text(1, 12)} ${text(12, 20)}`.trim()
  return { build, hardware: u32(24), firmware: u32(28), update: b[44] | (b[45] << 8) }
}

/** Firmware 2.21 and newer take "compatible vibration 2" (hid-playstation use_vibration_v2). */
export const usesVibrationV2 = (firmware: Firmware | null): boolean => !!firmware && firmware.update >= 0x0215

// ------------------------------------------------------------------------------- output

/** One output report: only what is given is changed; everything else keeps what DSX set. */
export type OutputState = {
  /** Motors 0-255: left is the strong (low) one, right the weak (high) one. */
  rumble?: { left: number; right: number }
  light?: [number, number, number]
  /** Hands the lightbar back (RELEASE_LEDS) instead of setting a colour. */
  releaseLight?: boolean
  vibrationV2?: boolean
}

const VALID0_COMPATIBLE_VIBRATION = 0x01
const VALID0_HAPTICS_SELECT = 0x02
const VALID1_LIGHTBAR = 0x04
const VALID1_RELEASE_LEDS = 0x08
const VALID2_COMPATIBLE_VIBRATION2 = 0x04
/** USB: report 0x02 + the 47-byte common block (Windows reports an output length of 48). */
export const USB_OUTPUT_SIZE = 48
/** Bluetooth: report 0x31, sequence/tag, tag 0x10, common block, padding, CRC32 (78 bytes). */
export const BT_OUTPUT_SIZE = 78

/** Builds one output report. `seq` (0-15) numbers Bluetooth reports. */
export function buildOutput(transport: Transport, state: OutputState, seq = 0): Uint8Array {
  const report = new Uint8Array(transport === 'usb' ? USB_OUTPUT_SIZE : BT_OUTPUT_SIZE)
  let c: number
  if (transport === 'usb') {
    report[0] = 0x02
    c = 1
  } else {
    report[0] = 0x31
    report[1] = (seq & 0x0f) << 4
    report[2] = 0x10
    c = 3
  }
  if (state.rumble) {
    report[c + 0] |= VALID0_HAPTICS_SELECT
    if (state.vibrationV2) report[c + 38] |= VALID2_COMPATIBLE_VIBRATION2
    else report[c + 0] |= VALID0_COMPATIBLE_VIBRATION
    report[c + 2] = clamp(state.rumble.right)
    report[c + 3] = clamp(state.rumble.left)
  }
  if (state.light) {
    report[c + 1] |= VALID1_LIGHTBAR
    report[c + 44] = clamp(state.light[0])
    report[c + 45] = clamp(state.light[1])
    report[c + 46] = clamp(state.light[2])
  } else if (state.releaseLight) {
    report[c + 1] |= VALID1_RELEASE_LEDS
  }
  if (transport === 'bt') {
    const crc = crc32(report.subarray(0, 74), 0xa2)
    report[74] = crc & 0xff
    report[75] = (crc >>> 8) & 0xff
    report[76] = (crc >>> 16) & 0xff
    report[77] = (crc >>> 24) & 0xff
  }
  return report
}

const clamp = (n: number) => Math.max(0, Math.min(255, Math.round(n)))

const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    table[n] = c >>> 0
  }
  return table
})()

/** CRC-32 (zlib); `seed`, if given, is one byte hashed first (Bluetooth: 0xA2 for output reports). */
export function crc32(data: Uint8Array, seed?: number): number {
  let crc = 0xffffffff
  const step = (byte: number) => {
    crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8)
  }
  if (seed !== undefined) step(seed)
  for (const byte of data) step(byte)
  return (crc ^ 0xffffffff) >>> 0
}

export function hexToBytes(hex: string): Uint8Array {
  const clean = hex.length % 2 === 0 && /^[0-9a-fA-F]*$/.test(hex) ? hex : ''
  const out = new Uint8Array(clean.length / 2)
  for (let i = 0; i < out.length; i++) out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16)
  return out
}

export const bytesToHex = (bytes: Uint8Array): string => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')

// ------------------------------------------------------------------------------- feedback

type Pulse = { left: number; right: number; ms: number }
/** A pattern: a lightbar colour (held `holdMs`, 0 = until the next feedback), and pulses with gaps. */
export type Pattern = { light: [number, number, number] | null; holdMs: number; pulses: Pulse[]; gapMs: number }

/** Soft and short on purpose: the controller is in the hands, often while a game runs. */
export const PATTERNS: Record<Exclude<PadFeedback, 'idle'>, Pattern> = {
  listening: { light: [0, 110, 255], holdMs: 0, pulses: [{ left: 0, right: 90, ms: 90 }], gapMs: 0 },
  // Between the end of the recording and the send: cyan, no pulse (the colour alone says "working on it").
  transcribing: { light: [0, 200, 230], holdMs: 0, pulses: [], gapMs: 0 },
  thinking: { light: [150, 0, 255], holdMs: 0, pulses: [{ left: 0, right: 60, ms: 60 }], gapMs: 0 },
  ready: { light: [0, 220, 80], holdMs: 2_500, pulses: [{ left: 0, right: 110, ms: 80 }, { left: 0, right: 110, ms: 80 }], gapMs: 90 },
  cancelled: { light: [255, 40, 0], holdMs: 1_200, pulses: [{ left: 110, right: 0, ms: 160 }], gapMs: 0 },
  accepted: { light: [0, 220, 80], holdMs: 800, pulses: [{ left: 0, right: 140, ms: 70 }], gapMs: 0 },
  // No: red and two long low pulses, nothing like the short high one of a yes.
  rejected: { light: [255, 0, 40], holdMs: 1_200, pulses: [{ left: 150, right: 0, ms: 180 }, { left: 150, right: 0, ms: 180 }], gapMs: 110 },
  // The agent was asked to stop (not stopped yet): white and one tap.
  asked: { light: [255, 255, 255], holdMs: 1_200, pulses: [{ left: 90, right: 90, ms: 70 }], gapMs: 0 },
  // The agent really stopped: white and three taps.
  stopped: { light: [255, 255, 255], holdMs: 1_200, pulses: [{ left: 90, right: 90, ms: 70 }, { left: 90, right: 90, ms: 70 }, { left: 90, right: 90, ms: 70 }], gapMs: 70 },
  // Recording while the model still loads: a paler blue and two soft pulses; it turns into `listening`.
  loading: { light: [110, 110, 255], holdMs: 180_000, pulses: [{ left: 0, right: 60, ms: 90 }, { left: 0, right: 60, ms: 90 }], gapMs: 120 },
  // L1 / R1: a barely-there tick, so the thumb knows the bot changed.
  switched: { light: [170, 170, 255], holdMs: 600, pulses: [{ left: 0, right: 50, ms: 45 }], gapMs: 0 },
  // A press that could do nothing (nothing to send, nothing to cancel): amber and two short taps.
  blocked: { light: [255, 150, 0], holdMs: 700, pulses: [{ left: 70, right: 0, ms: 50 }, { left: 70, right: 0, ms: 50 }], gapMs: 70 }
}
/** A colour held "until the next feedback" is still released after this (a lost `idle`). */
export const MAX_HOLD_MS = 15 * 60_000
/** `idle` releases the colour after this, so a stop followed by a send does not flash the light (the motors stop at once). */
export const IDLE_DELAY_MS = 1_500
/** A clean-up (motors to 0, colour released) the helper could not write is tried again after this, a few times. */
export const RETRY_MS = 250
export const MAX_RETRIES = 2

/** Writes one state; `done(ok)` tells whether the helper confirmed it reached the controller. */
export type Write = (state: OutputState, done: (ok: boolean) => void) => void
type Timers = {
  set: (run: () => void, ms: number) => unknown
  clear: (handle: unknown) => void
}
const realTimers: Timers = {
  set: (run, ms) => {
    const t = setTimeout(run, ms)
    t.unref?.()
    return t
  },
  clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>)
}

type Channel = 'rumble' | 'light'
const ZERO = { left: 0, right: 0 }

/**
 * Plays feedback patterns as a few timed reports, for one connection. A new pattern replaces the
 * one playing. It remembers what it may have left on (motors, a colour), and forgets it only when
 * the helper confirms the write that undid it; a clean-up that fails is tried again, then
 * reported. `idle` and `neutral` undo only that, and send nothing when there is nothing to undo.
 */
export class FeedbackPlayer {
  private readonly write: Write
  private readonly timers: Timers
  private readonly log: (message: string) => void
  private pending: { handle: unknown; channel: Channel }[] = []
  private motors = false
  private lit = false
  /** The pattern whose colour is showing. */
  private litBy: PadFeedback | null = null
  private gen = { rumble: 0, light: 0 }
  private retries = { rumble: 0, light: 0 }
  /** Writes of each channel sent and not answered yet. */
  private inflight = { rumble: 0, light: 0 }
  /** Bumped by `reset`: confirmations of an earlier connection change nothing. */
  private epoch = 0
  private allowed: PadOutputs = { rumble: true, light: true }

  constructor(write: Write, timers: Timers = realTimers, log: (message: string) => void = () => {}) {
    this.write = write
    this.timers = timers
    this.log = log
  }

  play(kind: PadFeedback, outputs: PadOutputs): void {
    const rumble = outputs.rumble && this.allowed.rumble
    const lightOn = outputs.light && this.allowed.light
    if (kind === 'idle') {
      // Motors stop now; only the colour waits.
      this.cancel('rumble')
      if (this.motors) this.apply({ rumble: ZERO })
      this.cancel('light')
      if (this.lit) this.later(() => this.release(), IDLE_DELAY_MS, 'light')
      return
    }
    const pattern = PATTERNS[kind]
    // An answer arriving while dictating keeps the listening colour: the pulses alone say "ready".
    const keepLight = kind === 'ready' && this.litBy === 'listening'
    const gain = outputs.gain ?? 1
    const pulses = rumble ? pattern.pulses.map((p) => ({ ...p, left: scaleMotor(p.left, gain), right: scaleMotor(p.right, gain) })) : []
    const light = lightOn && !keepLight ? pattern.light : null
    const first: OutputState = {}
    this.cancel('rumble')
    if (pulses.length) first.rumble = { left: pulses[0].left, right: pulses[0].right }
    else if (this.motors) first.rumble = ZERO
    if (!keepLight) {
      this.cancel('light')
      if (light) first.light = light
      else if (this.lit) first.releaseLight = true
    }
    if (!first.rumble && !first.light && !first.releaseLight) return
    this.apply(first, kind)
    let t = 0
    pulses.forEach((pulse, i) => {
      t += pulse.ms
      this.later(() => this.apply({ rumble: ZERO }), t, 'rumble')
      const next = pulses[i + 1]
      if (next) {
        t += pattern.gapMs
        this.later(() => this.apply({ rumble: { left: next.left, right: next.right } }), t, 'rumble')
      }
    })
    if (light) this.later(() => this.release(), pattern.holdMs || MAX_HOLD_MS, 'light')
  }

  /**
   * The helper stopped a channel by itself and confirmed it (its own time limit): it is off now,
   * unless a write of this player is still unanswered (that one decides). A colour known to be off
   * is never released again later (that would end a colour DSX set meanwhile).
   */
  stoppedByHelper(channel: Channel): void {
    if (this.inflight[channel] > 0) return
    this.retries[channel] = 0
    if (channel === 'rumble') this.motors = false
    else {
      this.lit = false
      this.litBy = null
    }
  }

  /** Releases the colour, only while this player may still have one set. */
  private release(): void {
    if (this.lit) this.apply({ releaseLight: true })
  }

  /**
   * The setting changed: a channel switched off loses its pending steps, and what it left on is
   * undone now; nothing else is written.
   */
  configure(outputs: PadOutputs): void {
    this.allowed = { ...outputs }
    if (!outputs.rumble) {
      this.cancel('rumble')
      if (this.motors) this.apply({ rumble: ZERO })
    }
    if (!outputs.light) {
      this.cancel('light')
      if (this.lit) this.apply({ releaseLight: true })
    }
  }

  /** Motors to 0 and lightbar released, only for what this player changed. */
  neutral(): void {
    this.cancel()
    const state: OutputState = {}
    if (this.motors) state.rumble = ZERO
    if (this.lit) state.releaseLight = true
    if (state.rumble || state.releaseLight) this.apply(state)
  }

  /** A new connection (or none): forget everything, write nothing. */
  reset(): void {
    this.cancel()
    this.epoch++
    this.motors = false
    this.lit = false
    this.litBy = null
    this.retries = { rumble: 0, light: 0 }
    this.inflight = { rumble: 0, light: 0 }
  }

  /** Something may be left to undo (motors running or a colour set). */
  get dirty(): boolean {
    return this.motors || this.lit
  }

  /** Stops pending steps (of one channel, or all). */
  cancel(channel?: Channel): void {
    const keep: typeof this.pending = []
    for (const p of this.pending) {
      if (!channel || p.channel === channel) this.timers.clear(p.handle)
      else keep.push(p)
    }
    this.pending = keep
  }

  private later(run: () => void, ms: number, channel: Channel): void {
    const handle = this.timers.set(() => {
      this.pending = this.pending.filter((p) => p.handle !== handle)
      run()
    }, ms)
    this.pending.push({ handle, channel })
  }

  private apply(state: OutputState, by?: PadFeedback): void {
    const epoch = this.epoch
    const rumbleOn = !!state.rumble && (state.rumble.left > 0 || state.rumble.right > 0)
    const rumbleGen = state.rumble ? ++this.gen.rumble : -1
    const lightGen = state.light || state.releaseLight ? ++this.gen.light : -1
    // Anything sent may be on until a confirmed write says otherwise.
    if (rumbleOn) this.motors = true
    if (state.light) {
      this.lit = true
      this.litBy = by ?? null
    }
    if (state.rumble) this.inflight.rumble++
    if (lightGen >= 0) this.inflight.light++
    this.write(state, (ok) => {
      if (epoch !== this.epoch) return
      if (state.rumble) this.inflight.rumble--
      if (lightGen >= 0) this.inflight.light--
      if (state.rumble && !rumbleOn && rumbleGen === this.gen.rumble) this.settle('rumble', ok)
      if (state.releaseLight && lightGen === this.gen.light) this.settle('light', ok)
    })
  }

  /** The answer to a clean-up write: forget the state, or try again a few times. */
  private settle(channel: Channel, ok: boolean): void {
    if (ok) {
      this.retries[channel] = 0
      if (channel === 'rumble') this.motors = false
      else {
        this.lit = false
        this.litBy = null
      }
      return
    }
    if (this.retries[channel] >= MAX_RETRIES) {
      this.retries[channel] = 0
      this.log(channel === 'rumble' ? 'pad: could not stop the motors (the helper stops them after 0.5 s)' : 'pad: could not release the lightbar; it is tried again with the next feedback')
      return
    }
    this.retries[channel]++
    // Decided when it runs: nothing if the connection changed, a newer write of this channel went
    // out, or the channel is already known to be off (it would erase a newer or DSX effect).
    const epoch = this.epoch
    const gen = this.gen[channel]
    this.later(() => {
      if (epoch !== this.epoch || gen !== this.gen[channel]) return
      if (!(channel === 'rumble' ? this.motors : this.lit)) return
      this.apply(channel === 'rumble' ? { rumble: ZERO } : { releaseLight: true })
    }, RETRY_MS, channel)
  }
}

/**
 * Turns the worker's state into feedback: recording starts -> listening; a send or a pending
 * answer -> thinking; everything quiet again -> idle. An arriving answer ("ready") comes from the
 * core's own arrival event, not from this state (a pending count going down is not an answer: a
 * request may expire or the mailbox may be lost). Cancel and accept are told directly by the worker.
 */
export class FeedbackTracker {
  private listening = false
  private busy = false

  update(next: { listening: boolean; sending: boolean; waitingFor: number }): PadFeedback | null {
    const busy = next.sending || next.waitingFor > 0
    const was = { listening: this.listening, busy: this.busy }
    this.listening = next.listening
    this.busy = busy
    if (next.listening && !was.listening) return 'listening'
    if (busy && !was.busy) return 'thinking'
    // The recording ended while an earlier message still waits for its answer: back to purple.
    if (was.listening && !next.listening && busy) return 'thinking'
    if (!next.listening && !busy && (was.listening || was.busy)) return 'idle'
    return null
  }
}

// ------------------------------------------------------------------------------- helper process

export const PAD_EXE = join(process.env.LOCALAPPDATA ?? '', 'walkie', 'pad', 'walkie-pad.exe')
/** The helper protocol this file speaks (scripts/pad/walkie-pad.cs `ready`). */
export const HELPER_VERSION = 3
/** A write the helper has not confirmed by then means it is stuck: it is replaced. */
export const WRITE_DEADLINE_MS = 3_000
/**
 * A helper that is stopped (dispose, stuck, outdated, broken pipe) is told to quit and gets this
 * long to undo what it left on before it is killed; a replacement starts only after that.
 */
export const QUIT_GRACE_MS = 5_000
/** After a kill, how long the exit is waited for before a replacement starts anyway. */
export const KILL_WAIT_MS = 2_000
/** A helper that ran this long before dying counts as healthy: its restarts start over. */
export const STABLE_MS = 60_000

/** The part of a ChildProcess the pad uses; tests pass a fake. */
export type PadProcess = {
  stdin: { write(chunk: string): unknown; end(): void; on(event: 'error', listener: (error: Error) => void): unknown } | null
  stdout: { setEncoding(encoding: 'utf8'): unknown; on(event: 'data', listener: (chunk: string) => void): unknown } | null
  on(event: 'exit', listener: (code: number | null) => void): unknown
  on(event: 'error', listener: (error: Error) => void): unknown
  kill(): boolean
}

export const spawnPadHelper = (): PadProcess => spawn(PAD_EXE, [], { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] })

export type DualSensePadOptions = {
  spawn?: () => PadProcess
  installed?: () => boolean
  log?: (message: string) => void
  /** First pause before a restart; it doubles with each quick death, up to `maxRestarts`. */
  restartMs?: number
  maxRestarts?: number
  timers?: Timers
  now?: () => number
}

type HelperMessage = {
  event?: string
  version?: number
  connected?: boolean
  conn?: number
  transport?: string
  inLen?: number
  outLen?: number
  firmware?: string
  allowed?: boolean
  uncertain?: boolean
  hex?: string
  baseline?: boolean
  foreground?: string
  orcaFront?: boolean
  id?: string
  ok?: boolean
  what?: string
  message?: string
}

/** One connection of the controller, as the helper numbers them. */
type Connection = {
  id: number
  transport: Transport
  /** The helper allows output (USB at once; Bluetooth while the controller is in full mode). */
  output: boolean
  vibrationV2: boolean
  /** Buttons down in the last sample; null until the baseline sample. */
  before: Set<PadButton> | null
}

/** F13-F24 -> virtual-key code (hex), the only keys the helper agrees to tap. */
export function fKeyCode(key: string): string | null {
  const m = /^F(\d{2})$/.exec(key)
  const n = m ? Number(m[1]) : 0
  return n >= 13 && n <= 24 ? (0x7c + n - 13).toString(16) : null
}

/** The DualSense through walkie-pad.exe: started at once if installed, restarted a few times if it dies. */
export class DualSensePad implements PadPort {
  private readonly options: DualSensePadOptions
  private readonly log: (message: string) => void
  private readonly timers: Timers
  private readonly now: () => number
  private readonly listeners: ((press: PadPress) => void)[] = []
  private readonly releaseListeners: ((button: PadButton) => void)[] = []
  private readonly connectionListeners: ((connected: boolean) => void)[] = []
  private readonly player: FeedbackPlayer
  private child: PadProcess | null = null
  /** Helpers that have exited (nothing left to stop). */
  private readonly exited = new WeakSet<PadProcess>()
  private buffer = ''
  private conn: Connection | null = null
  private seq = 0
  private nextWrite = 1
  private readonly writes = new Map<string, { timer: unknown; done: (ok: boolean) => void }>()
  private restarts = 0
  private startedAt = 0
  private restartTimer: ReturnType<typeof setTimeout> | null = null
  private disposed = false
  /** The installed helper speaks another protocol: stopped for good (run install-pad.ps1 again). */
  private outdated = false

  constructor(options: DualSensePadOptions = {}) {
    this.options = options
    this.log = options.log ?? (() => {})
    this.timers = options.timers ?? realTimers
    this.now = options.now ?? Date.now
    this.player = new FeedbackPlayer((state, done) => this.writeState(state, done), this.timers, this.log)
  }

  /** A controller is connected and its buttons are read. */
  available(): boolean {
    return !this.disposed && this.child !== null && this.conn !== null
  }

  /** Feedback can reach the controller (USB, or Bluetooth already in full mode). */
  get output(): boolean {
    return this.available() && this.conn!.output
  }

  onPress(listener: (press: PadPress) => void): void {
    this.listeners.push(listener)
  }

  onRelease(listener: (button: PadButton) => void): void {
    this.releaseListeners.push(listener)
  }

  onConnection(listener: (connected: boolean) => void): void {
    this.connectionListeners.push(listener)
  }

  start(): void {
    if (this.disposed || this.child || this.outdated) return
    if (!(this.options.installed ?? (() => existsSync(PAD_EXE)))()) return
    const child = (this.options.spawn ?? spawnPadHelper)()
    this.child = child
    this.buffer = ''
    this.startedAt = this.now()
    child.stdout?.setEncoding('utf8')
    child.stdout?.on('data', (chunk) => this.onData(child, chunk))
    child.stdin?.on('error', (error) => this.gone(child, `pipe broke: ${error.message}`))
    child.on('error', (error) => this.gone(child, `could not start: ${error.message}`))
    child.on('exit', (code) => {
      this.exited.add(child)
      this.gone(child, `exited (${code})`)
    })
  }

  feedback(kind: PadFeedback, outputs: PadOutputs = { rumble: true, light: true }): void {
    if (!this.output) return
    this.player.play(kind, outputs)
  }

  configure(outputs: PadOutputs): void {
    this.player.configure(outputs)
  }

  tap(key: string): void {
    const code = fKeyCode(key)
    if (code) this.send(`tap ${code}`)
  }

  dispose(): void {
    if (this.disposed) return
    // Leave the controller as it was: motors off and lightbar released, if this changed them (the
    // helper also undoes what it left on when it quits).
    if (this.output) this.player.neutral()
    this.player.reset()
    this.disposed = true
    this.dropWrites()
    if (this.restartTimer) clearTimeout(this.restartTimer)
    this.restartTimer = null
    const child = this.child
    this.child = null
    this.conn = null
    if (child) this.retire(child)
  }

  /**
   * Stops a helper without skipping its clean-up: `quit` and the end of its input make it undo what
   * it left on (bounded on its side); it is killed only if it has not exited after QUIT_GRACE_MS.
   * `then` runs once its exit is seen (after a kill, at most KILL_WAIT_MS later).
   */
  private retire(child: PadProcess, then?: () => void): void {
    if (this.exited.has(child)) return then?.()
    let finished = false
    const finish = () => {
      if (finished) return
      finished = true
      this.timers.clear(timer)
      then?.()
    }
    try {
      child.stdin?.write('quit\n')
    } catch {}
    try {
      child.stdin?.end()
    } catch {}
    let timer = this.timers.set(() => {
      try {
        child.kill()
      } catch {}
      timer = this.timers.set(finish, KILL_WAIT_MS)
    }, QUIT_GRACE_MS)
    child.on('exit', finish)
  }

  private writeState(state: OutputState, done: (ok: boolean) => void): void {
    const conn = this.conn
    const child = this.child
    if (!conn?.output || !child) return done(false)
    const report = buildOutput(conn.transport, { ...state, vibrationV2: conn.vibrationV2 }, this.seq)
    this.seq = (this.seq + 1) & 0x0f
    const id = String(this.nextWrite++)
    const timer = this.timers.set(() => {
      this.writes.delete(id)
      this.gone(child, `did not confirm a write within ${WRITE_DEADLINE_MS / 1000} s`)
    }, WRITE_DEADLINE_MS)
    this.writes.set(id, { timer, done })
    this.send(`write ${id} ${conn.id} ${bytesToHex(report)}`)
  }

  /** Forgets the writes waiting for confirmation (their connection or helper is gone). */
  private dropWrites(): void {
    for (const { timer } of this.writes.values()) this.timers.clear(timer)
    this.writes.clear()
  }

  private send(line: string): void {
    const child = this.child
    if (!child?.stdin) return
    try {
      child.stdin.write(`${line}\n`)
    } catch (error) {
      this.gone(child, `pipe broke: ${(error as Error).message}`)
    }
  }

  private onData(child: PadProcess, chunk: string): void {
    if (child !== this.child) return
    this.buffer += chunk
    let at: number
    while ((at = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, at).trim()
      this.buffer = this.buffer.slice(at + 1)
      if (!line) continue
      let message: HelperMessage
      try {
        message = JSON.parse(line) as HelperMessage
      } catch {
        this.log(`pad helper said: ${line.slice(0, 200)}`)
        continue
      }
      this.onMessage(child, message)
      if (child !== this.child) return
    }
  }

  /** A new connection, or none: what the player knew belongs to the previous one. */
  private connect(conn: Connection | null): void {
    const changed = !!conn || !!this.conn
    this.conn = conn
    this.player.reset()
    this.dropWrites()
    if (changed) for (const listener of this.connectionListeners) listener(!!conn)
  }

  private onMessage(child: PadProcess, m: HelperMessage): void {
    const conn = this.conn
    if (m.event === 'ready') {
      if (m.version !== HELPER_VERSION) {
        this.outdated = true
        this.log(`pad helper is out of date (protocol ${m.version ?? 1}, this plugin needs ${HELPER_VERSION}): run scripts/install-pad.ps1 again`)
        this.gone(child, 'stopped')
      }
    } else if (m.event === 'pad') {
      if (m.connected && (m.transport === 'usb' || m.transport === 'bt') && typeof m.conn === 'number') {
        this.connect({ id: m.conn, transport: m.transport, output: false, vibrationV2: false, before: null })
        this.log(`DualSense connected over ${m.transport === 'usb' ? 'USB' : 'Bluetooth'} (in ${m.inLen} B, out ${m.outLen} B)`)
        if (m.transport === 'bt') this.log('DualSense over Bluetooth: buttons are read; vibration and light wait until the controller is in full mode (for example once DSX has set it), and stay off until then')
      } else {
        if (conn) this.log(`DualSense gone: ${m.message ?? 'disconnected'}`)
        else this.log(`DualSense not available: ${m.message ?? 'not found'}`)
        this.connect(null)
      }
    } else if (m.event === 'output' && conn && m.conn === conn.id && m.allowed === true) {
      const wasOff = !conn.output
      const firmware = parseFirmware(m.firmware ?? '')
      conn.output = true
      conn.vibrationV2 = usesVibrationV2(firmware)
      const fw = firmware ? `firmware ${firmware.build}, update 0x${firmware.update.toString(16)}` : 'firmware unknown'
      this.log(`DualSense feedback ready (${fw})`)
      // Allowed again after a revoke: the steps cancelled then included the clean-up, so whatever
      // may still be on is undone now (the next feedback sets what is wanted).
      if (wasOff && this.player.dirty) this.player.neutral()
    } else if (m.event === 'output' && conn && m.conn === conn.id && m.allowed === false) {
      // Back in simple Bluetooth mode: a write could switch it again for every reader. Pending
      // steps stop; what may be on stays remembered and is undone once output is allowed again.
      if (conn.output) this.log('DualSense over Bluetooth is back in simple mode: vibration and light stop until it is in full mode again')
      conn.output = false
      this.player.cancel()
    } else if (m.event === 'input' && conn && m.conn === conn.id && m.hex) {
      const now = parseButtons(hexToBytes(m.hex), conn.transport)
      if (!now) return
      const before = conn.before
      conn.before = now
      // The first sample is the state at connect time: buttons already held are not presses.
      if (!before || m.baseline) return
      for (const button of newlyPressed(before, now)) {
        const press = { button, foreground: String(m.foreground ?? '0'), orcaFront: m.orcaFront === true }
        for (const listener of this.listeners) listener(press)
      }
      for (const button of newlyPressed(now, before)) for (const listener of this.releaseListeners) listener(button)
    } else if (m.event === 'written' && m.id) {
      const write = this.writes.get(m.id)
      if (!write) return
      this.writes.delete(m.id)
      this.timers.clear(write.timer)
      if (m.ok === false) this.log(`pad feedback ${m.uncertain ? 'not confirmed (it may still have been applied)' : 'not written'}: ${m.message ?? 'error'}`)
      write.done(m.ok === true)
    } else if (m.event === 'auto') {
      this.log(`pad helper turned off the ${m.what} it had left on${m.ok === false ? ` (failed: ${m.message ?? 'error'})` : ''}`)
      const ours = m.ok === true && !!conn && m.conn === conn.id
      if (ours && (m.what === 'motors' || m.what === 'quit')) this.player.stoppedByHelper('rumble')
      if (ours && (m.what === 'light' || m.what === 'quit')) this.player.stoppedByHelper('light')
    } else if (m.event === 'late') {
      this.log(`pad helper: ${m.message ?? 'a write reached the controller late'}`)
    } else if (m.event === 'tapped' && m.ok === false) {
      this.log(`touchpad key not pressed: ${m.message ?? 'refused'}`)
    } else if (m.event === 'error') {
      this.log(`pad helper: ${m.message ?? 'error'}`)
    }
  }

  /**
   * The helper died or must be replaced. One still running is retired (it gets to undo what it
   * left on), and a replacement starts only once it is gone, so two helpers never write at once.
   */
  private gone(child: PadProcess, why: string): void {
    if (child !== this.child) return
    this.child = null
    this.connect(null)
    this.log(`pad helper ${why}`)
    const delay = this.restartDelay()
    this.retire(child, delay === null ? undefined : () => this.restartAfter(delay))
  }

  /** The pause before the next restart, or null when there is none. */
  private restartDelay(): number | null {
    if (this.disposed || this.outdated) return null
    // Deaths close together count, even if each helper announced a controller first.
    if (this.now() - this.startedAt >= STABLE_MS) this.restarts = 0
    const max = this.options.maxRestarts ?? 3
    if (this.restarts >= max) {
      this.log('pad helper: giving up after repeated restarts')
      return null
    }
    const delay = (this.options.restartMs ?? 5_000) * 2 ** this.restarts
    this.restarts++
    return delay
  }

  private restartAfter(delay: number): void {
    if (this.disposed) return
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null
      this.start()
    }, delay)
    this.restartTimer.unref?.()
  }
}
