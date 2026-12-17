import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { test } from 'node:test'
import { crc32 as zlibCrc32 } from 'node:zlib'
import {
  BT_OUTPUT_SIZE,
  DualSensePad,
  FeedbackPlayer,
  FeedbackTracker,
  gainOf,
  IDLE_DELAY_MS,
  MAX_RETRIES,
  HELPER_VERSION,
  KILL_WAIT_MS,
  QUIT_GRACE_MS,
  RETRY_MS,
  WRITE_DEADLINE_MS,
  PATTERNS,
  USB_OUTPUT_SIZE,
  buildOutput,
  bytesToHex,
  crc32,
  fKeyCode,
  hexToBytes,
  newlyPressed,
  parseButtons,
  parseFirmware,
  usesVibrationV2,
  type OutputState,
  type PadPress,
  type PadProcess
} from '../../src/pad.ts'

// Read from a DualSense over USB on 2026-12-07 (no button down): report 0x01, 64 bytes.
const USB_IDLE = '01808380800000fb080000002059915401000000feffe5fb911e2a0ae72af99313b2e67506800000009b09090000000000f03ef993290800e4dee9e521a539fd'
// Feature report 0x20 from the same controller.
const FIRMWARE = '204a756c202034203230323531303a31303a333202000400170600002a00100100b800000000000000000000300600003c0001000a0002000600000000000000'

/** The real USB sample with button bytes (8, 9, 10) replaced. */
function usb(b0 = 0x08, b1 = 0, b2 = 0): Uint8Array {
  const r = hexToBytes(USB_IDLE)
  r[8] = b0
  r[9] = b1
  r[10] = b2
  return r
}
/** A Bluetooth full report 0x31 (78 bytes): button block one byte later than USB. */
function btFull(b0 = 0x08, b1 = 0, b2 = 0): Uint8Array {
  const r = new Uint8Array(78)
  r[0] = 0x31
  r.set(hexToBytes(USB_IDLE).subarray(1, 64), 2)
  r[9] = b0
  r[10] = b1
  r[11] = b2
  return r
}
/** A Bluetooth simple report 0x01: sticks 1-4, buttons 5-7 (counter in byte 7's high bits), triggers 8-9. */
function btSimple(b0 = 0x08, b1 = 0, b2 = 0): Uint8Array {
  const r = new Uint8Array(78)
  r.set([0x01, 0x80, 0x80, 0x80, 0x80, b0, b1, b2, 0, 0])
  return r
}

test('real USB report with no button down: nothing pressed', () => {
  assert.deepEqual([...parseButtons(hexToBytes(USB_IDLE), 'usb')!], [])
})

test('each button bit, USB and both Bluetooth reports', () => {
  const cases: [string, [number, number, number]][] = [
    ['square', [0x18, 0, 0]],
    ['cross', [0x28, 0, 0]],
    ['circle', [0x48, 0, 0]],
    ['triangle', [0x88, 0, 0]],
    ['l1', [0x08, 0x01, 0]],
    ['r1', [0x08, 0x02, 0]],
    ['touchpad', [0x08, 0, 0x02]]
  ]
  for (const [button, bytes] of cases) {
    assert.deepEqual([...parseButtons(usb(...bytes), 'usb')!], [button], `usb ${button}`)
    assert.deepEqual([...parseButtons(btFull(...bytes), 'bt')!], [button], `bt full ${button}`)
    assert.deepEqual([...parseButtons(btSimple(...bytes), 'bt')!], [button], `bt simple ${button}`)
  }
})

test('L2, R2, Create and Options are read; the stick buttons, PS and mic are not buttons of the plugin', () => {
  assert.deepEqual([...parseButtons(usb(0x08, 0x04), 'usb')!], ['l2'])
  assert.deepEqual([...parseButtons(btFull(0x08, 0x08), 'bt')!], ['r2'])
  assert.deepEqual([...parseButtons(btSimple(0x08, 0x30), 'bt')!], ['create', 'options'])
  // L3|R3, PS|mute.
  assert.deepEqual([...parseButtons(usb(0x08, 0xc0, 0x05), 'usb')!], [])
  // Simple Bluetooth report: the counter in byte 7's high bits is not a button.
  assert.deepEqual([...parseButtons(btSimple(0x08, 0, 0xfc), 'bt')!], [])
})

test('other reports are not parsed', () => {
  assert.equal(parseButtons(new Uint8Array([0x05, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]), 'usb'), null)
  assert.equal(parseButtons(new Uint8Array(5), 'usb'), null)
})

test('newlyPressed: only buttons going down', () => {
  assert.deepEqual(newlyPressed(new Set(['square']), new Set(['square', 'cross'])), ['cross'])
  assert.deepEqual(newlyPressed(new Set(['square']), new Set()), [])
})

test('firmware report of a real controller', () => {
  const f = parseFirmware(FIRMWARE)!
  assert.equal(f.build, 'Jul 4 2025 10:10:32')
  assert.equal(f.hardware, 0x617)
  assert.equal(f.firmware, 0x0110002a)
  assert.equal(f.update, 0x0630)
  assert.equal(usesVibrationV2(f), true)
  assert.equal(usesVibrationV2({ ...f, update: 0x0214 }), false)
  assert.equal(parseFirmware(''), null)
})

test('crc32: zlib check value, and the seed byte is hashed first', () => {
  assert.equal(crc32(new TextEncoder().encode('123456789')), 0xcbf43926)
  const data = btFull()
  assert.equal(crc32(data, 0xa2), zlibCrc32(Buffer.concat([Buffer.from([0xa2]), Buffer.from(data)])))
})

test('USB output: only the flags of what changes', () => {
  const rumble = buildOutput('usb', { rumble: { left: 10, right: 200 } })
  assert.equal(rumble.length, USB_OUTPUT_SIZE)
  assert.equal(rumble[0], 0x02)
  assert.equal(rumble[1], 0x03) // compatible vibration + haptics select
  assert.equal(rumble[2], 0x00) // lightbar untouched
  assert.equal(rumble[3], 200) // right (weak) motor
  assert.equal(rumble[4], 10) // left (strong) motor
  assert.equal(rumble[39], 0)

  const v2 = buildOutput('usb', { rumble: { left: 0, right: 60 }, vibrationV2: true })
  assert.equal(v2[1], 0x02)
  assert.equal(v2[39], 0x04) // valid_flag2: compatible vibration 2
  // The exact report written to a controller in the live check.
  assert.equal(bytesToHex(v2), '0202003c0000000000000000000000000000000000000000000000000000000000000000000000040000000000000000')

  const light = buildOutput('usb', { light: [0, 110, 255] })
  assert.equal(light[1], 0)
  assert.equal(light[2], 0x04)
  assert.deepEqual([...light.subarray(45, 48)], [0, 110, 255])

  const release = buildOutput('usb', { releaseLight: true })
  assert.equal(release[2], 0x08)
  assert.deepEqual([...release.subarray(45, 48)], [0, 0, 0])
})

test('Bluetooth output: header, sequence, CRC over the first 74 bytes', () => {
  const r = buildOutput('bt', { rumble: { left: 0, right: 90 }, light: [1, 2, 3] }, 5)
  assert.equal(r.length, BT_OUTPUT_SIZE)
  assert.equal(r[0], 0x31)
  assert.equal(r[1], 0x50)
  assert.equal(r[2], 0x10)
  assert.equal(r[3], 0x03)
  assert.equal(r[4], 0x04)
  assert.equal(r[5], 90)
  assert.deepEqual([...r.subarray(47, 50)], [1, 2, 3])
  const crc = r[74] | (r[75] << 8) | (r[76] << 16) | (r[77] << 24)
  assert.equal(crc >>> 0, zlibCrc32(Buffer.concat([Buffer.from([0xa2]), Buffer.from(r.subarray(0, 74))])))
})

test('fKeyCode: only F13-F24', () => {
  assert.equal(fKeyCode('F13'), '7c')
  assert.equal(fKeyCode('F24'), '87')
  assert.equal(fKeyCode('F12'), null)
  assert.equal(fKeyCode('A'), null)
})

/** Manual timers: `run(ms)` advances time. */
function clock() {
  let now = 0
  const queue: { at: number; run: () => void; id: number }[] = []
  let next = 1
  return {
    timers: {
      set: (run: () => void, ms: number) => {
        const id = next++
        queue.push({ at: now + ms, run, id })
        return id
      },
      clear: (id: unknown) => {
        const i = queue.findIndex((t) => t.id === id)
        if (i >= 0) queue.splice(i, 1)
      }
    },
    run(ms: number) {
      const end = now + ms
      for (;;) {
        queue.sort((a, b) => a.at - b.at)
        const t = queue[0]
        if (!t || t.at > end) break
        queue.shift()
        now = t.at
        t.run()
      }
      now = end
    },
    get pending() {
      return queue.length
    }
  }
}

const BOTH = { rumble: true, light: true }

test('ready: colour and two pulses, motors back at 0, then the lightbar is released', () => {
  const c = clock()
  const writes: OutputState[] = []
  const p = new FeedbackPlayer((s, done) => { writes.push(s); done(true) }, c.timers)
  p.play('ready', BOTH)
  assert.deepEqual(writes, [{ rumble: { left: 0, right: 110 }, light: PATTERNS.ready.light! }])
  c.run(5_000)
  assert.deepEqual(writes.slice(1), [
    { rumble: { left: 0, right: 0 } },
    { rumble: { left: 0, right: 110 } },
    { rumble: { left: 0, right: 0 } },
    { releaseLight: true }
  ])
  assert.equal(p.dirty, false)
  assert.equal(c.pending, 0)
})

test('settings: vibration only, light only, nothing', () => {
  const c = clock()
  const writes: OutputState[] = []
  const p = new FeedbackPlayer((s, done) => { writes.push(s); done(true) }, c.timers)
  p.play('cancelled', { rumble: true, light: false })
  c.run(5_000)
  assert.deepEqual(writes, [{ rumble: { left: 110, right: 0 } }, { rumble: { left: 0, right: 0 } }])
  writes.length = 0
  p.play('listening', { rumble: false, light: true })
  assert.deepEqual(writes, [{ light: PATTERNS.listening.light! }])
  writes.length = 0
  p.play('idle', { rumble: false, light: false })
  c.run(IDLE_DELAY_MS)
  assert.deepEqual(writes, [{ releaseLight: true }])
  writes.length = 0
  p.play('thinking', { rumble: false, light: false })
  c.run(60_000)
  assert.deepEqual(writes, [])
})

test('idle with nothing to undo writes nothing (an idle plugin is silent)', () => {
  const c = clock()
  const writes: OutputState[] = []
  const p = new FeedbackPlayer((s, done) => { writes.push(s); done(true) }, c.timers)
  p.play('idle', BOTH)
  p.neutral()
  c.run(60_000)
  assert.deepEqual(writes, [])
})

test('a new pattern replaces one that is playing; a colour held forever is still released', () => {
  const c = clock()
  const writes: OutputState[] = []
  const p = new FeedbackPlayer((s, done) => { writes.push(s); done(true) }, c.timers)
  p.play('listening', BOTH)
  c.run(30) // first pulse still running
  p.play('cancelled', { rumble: false, light: false })
  assert.deepEqual(writes.at(-1), { rumble: { left: 0, right: 0 }, releaseLight: true })
  writes.length = 0
  p.play('thinking', { rumble: false, light: true })
  c.run(16 * 60_000)
  assert.deepEqual(writes, [{ light: PATTERNS.thinking.light! }, { releaseLight: true }])
})

test('tracker: listening, thinking, idle; a pending count dropping is not an answer', () => {
  const t = new FeedbackTracker()
  const idle = { listening: false, sending: false, waitingFor: 0 }
  assert.equal(t.update({ ...idle, listening: true }), 'listening')
  assert.equal(t.update({ ...idle, listening: true }), null)
  assert.equal(t.update(idle), 'idle')
  assert.equal(t.update({ ...idle, sending: true }), 'thinking')
  assert.equal(t.update({ ...idle, waitingFor: 1 }), null)
  // the request expired or the mailbox was lost: quiet again, never "ready"
  assert.equal(t.update(idle), 'idle')
  assert.equal(t.update(idle), null)
})

test('a failed clean-up is tried again, then reported; a confirmed one is forgotten', () => {
  const c = clock()
  const logs: string[] = []
  const writes: OutputState[] = []
  let ok = false
  const p = new FeedbackPlayer((s, done) => { writes.push(s); done(ok) }, c.timers, (m) => logs.push(m))
  ok = true
  p.play('cancelled', { rumble: true, light: false })
  ok = false
  c.run(5_000) // the stop to 0 is never confirmed
  assert.equal(writes.filter((w) => w.rumble && w.rumble.left === 0 && w.rumble.right === 0).length, 1 + MAX_RETRIES)
  assert.equal(p.dirty, true)
  assert.match(logs.join('\n'), /could not stop the motors/)
  ok = true
  p.neutral()
  assert.equal(p.dirty, false)
})

test('configure: switching a channel off undoes what it left on and cancels its pending steps', () => {
  const c = clock()
  const writes: OutputState[] = []
  const p = new FeedbackPlayer((s, done) => { writes.push(s); done(true) }, c.timers)
  p.play('thinking', BOTH)
  writes.length = 0
  p.configure({ rumble: true, light: false })
  assert.deepEqual(writes[0], { releaseLight: true })
  c.run(60 * 60_000) // the colour's own release never comes again; motors still end at 0
  assert.equal(writes.filter((w) => w.releaseLight).length, 1)
  assert.equal(p.dirty, false)
  writes.length = 0
  p.play('thinking', BOTH) // light is off now: only the pulses
  assert.ok(writes.length > 0 && writes.every((w) => !w.light))
})

test('an answer that arrives while dictating keeps the listening colour', () => {
  const c = clock()
  const writes: OutputState[] = []
  const p = new FeedbackPlayer((s, done) => { writes.push(s); done(true) }, c.timers)
  p.play('listening', BOTH)
  writes.length = 0
  p.play('ready', BOTH)
  assert.ok(writes.length > 0)
  assert.ok(writes.every((w) => !w.light && !w.releaseLight))
})

/** A stand-in for walkie-pad.exe: records command lines; `say` emits a JSON line. */
class FakePad extends EventEmitter {
  lines: string[] = []
  killed = false
  out = new EventEmitter()
  pipe = new EventEmitter()
  ended = false
  stdin = {
    write: (chunk: string) => {
      this.lines.push(...chunk.split('\n').filter(Boolean))
      return true
    },
    end: () => {
      this.ended = true
    },
    on: (event: 'error', listener: (error: Error) => void) => this.pipe.on(event, listener)
  }
  stdout = { setEncoding: () => {}, on: (event: 'data', listener: (chunk: string) => void) => this.out.on(event, listener) }
  say(message: object): void {
    this.out.emit('data', `${JSON.stringify(message)}\n`)
  }
  kill(): boolean {
    this.killed = true
    return true
  }
}

function pad(installed = true) {
  const helpers: FakePad[] = []
  const logs: string[] = []
  const c = clock()
  const p = new DualSensePad({
    installed: () => installed,
    spawn: () => {
      const h = new FakePad()
      helpers.push(h)
      return h as unknown as PadProcess
    },
    log: (m) => logs.push(m),
    restartMs: 1,
    timers: c.timers
  })
  return { p, helpers, logs, c }
}

const tick = () => new Promise((r) => setTimeout(r, 5))

test('not installed: no helper, not available, feedback is a no-op', () => {
  const { p, helpers } = pad(false)
  p.start()
  assert.equal(helpers.length, 0)
  assert.equal(p.available(), false)
  p.feedback('ready')
  p.dispose()
})

/** The helper's hello, a USB connection and its "output allowed" notice. */
function connectUsb(h: FakePad, conn = 1) {
  h.say({ event: 'ready', version: HELPER_VERSION, orca: 42 })
  h.say({ event: 'pad', connected: true, conn, transport: 'usb', inLen: 64, outLen: 48 })
  h.say({ event: 'output', conn, allowed: true, firmware: FIRMWARE })
}
const writesOf = (h: FakePad) => h.lines.filter((l) => l.startsWith('write ')).map((l) => l.split(' '))

test('protocol: connect, presses with the window in front, feedback written, neutral and quit on dispose', () => {
  const { p, helpers, logs } = pad()
  const presses: PadPress[] = []
  p.onPress((press) => presses.push(press))
  p.start()
  const h = helpers[0]
  h.say({ event: 'ready', version: HELPER_VERSION, orca: 42 })
  assert.equal(p.available(), false)
  h.say({ event: 'pad', connected: true, conn: 1, transport: 'usb', inLen: 64, outLen: 48 })
  assert.equal(p.available(), true)
  assert.equal(p.output, false) // until the helper says output is allowed
  h.say({ event: 'output', conn: 1, allowed: true, firmware: FIRMWARE })
  assert.equal(p.output, true)
  assert.match(logs.join('\n'), /connected over USB/)
  assert.match(logs.join('\n'), /feedback ready \(firmware .*update 0x630/)

  const sample = (bytes: Uint8Array, extra: object = {}) => h.say({ event: 'input', conn: 1, hex: bytesToHex(bytes.subarray(0, 16)), foreground: '9', orcaFront: false, ...extra })
  sample(usb(), { baseline: true })
  sample(usb(0x18), { foreground: '777', orcaFront: true })
  sample(usb(0x18, 0, 0x02))
  sample(usb())
  assert.deepEqual(presses, [
    { button: 'square', foreground: '777', orcaFront: true },
    { button: 'touchpad', foreground: '9', orcaFront: false }
  ])

  p.feedback('listening', { rumble: true, light: true })
  const [verb, id, conn, hex] = writesOf(h)[0]
  assert.equal(verb, 'write')
  assert.equal(conn, '1')
  const report = hexToBytes(hex)
  assert.equal(report[0], 0x02)
  assert.equal(report[1], 0x02) // firmware 0x630: vibration v2
  assert.equal(report[39], 0x04)
  assert.equal(report[2], 0x04)
  h.say({ event: 'written', id, ok: true })

  p.tap('F13')
  p.tap('F5')
  assert.deepEqual(h.lines.filter((l) => l.startsWith('tap')), ['tap 7c'])

  const before = h.lines.length
  p.dispose()
  const after = h.lines.slice(before)
  assert.equal(after.length, 2)
  assert.ok(after[0].startsWith('write '))
  const neutral = hexToBytes(after[0].split(' ')[3])
  assert.equal(neutral[3], 0)
  assert.equal(neutral[2], 0x08) // lightbar released
  assert.equal(after[1], 'quit')
  assert.equal(h.ended, true)
})

test('buttons already held when the controller connects are not presses (the baseline sample)', () => {
  const { p, helpers } = pad()
  const presses: PadPress[] = []
  p.onPress((press) => presses.push(press))
  p.start()
  const h = helpers[0]
  connectUsb(h)
  const sample = (bytes: Uint8Array, extra: object = {}) => h.say({ event: 'input', conn: 1, hex: bytesToHex(bytes.subarray(0, 16)), foreground: '9', orcaFront: true, ...extra })
  sample(usb(0x28), { baseline: true }) // Cross held while connecting
  sample(usb(0x28))
  assert.deepEqual(presses, [])
  sample(usb())
  sample(usb(0x28))
  assert.deepEqual(presses.map((x: PadPress) => x.button), ['cross'])
  // a sample of an older connection changes nothing
  h.say({ event: 'pad', connected: true, conn: 2, transport: 'usb', inLen: 64, outLen: 48 })
  sample(usb(0x88))
  assert.deepEqual(presses.map((x: PadPress) => x.button), ['cross'])
  p.dispose()
})

test('a button coming up is told, and so is the controller going away or its helper dying', () => {
  const { p, helpers } = pad()
  const told: string[] = []
  p.onPress((press) => told.push(`down ${press.button}`))
  p.onRelease((button) => told.push(`up ${button}`))
  p.onConnection((connected) => told.push(connected ? 'connected' : 'gone'))
  p.start()
  const h = helpers[0]
  connectUsb(h)
  const sample = (bytes: Uint8Array) => h.say({ event: 'input', conn: 1, hex: bytesToHex(bytes.subarray(0, 16)), foreground: '9', orcaFront: true })
  sample(usb())
  sample(usb(0x48))
  sample(usb(0x08, 0x20))
  h.say({ event: 'pad', connected: false, message: 'not connected' })
  h.say({ event: 'pad', connected: false, message: 'still not connected' })
  assert.deepEqual(told, ['connected', 'down circle', 'down options', 'up circle', 'gone'])
  p.dispose()
})

test('Bluetooth: nothing is written until the helper allows output; then a rolling sequence and a valid CRC', () => {
  const { p, helpers, logs } = pad()
  p.start()
  const h = helpers[0]
  h.say({ event: 'ready', version: HELPER_VERSION, orca: 42 })
  h.say({ event: 'pad', connected: true, conn: 3, transport: 'bt', inLen: 78, outLen: 547 })
  assert.equal(p.available(), true)
  assert.equal(p.output, false)
  assert.match(logs.join('\n'), /Bluetooth: buttons are read; vibration and light wait/)
  p.feedback('accepted', { rumble: false, light: true })
  assert.equal(writesOf(h).length, 0)
  h.say({ event: 'output', conn: 3, allowed: true, firmware: '' })
  p.feedback('accepted', { rumble: false, light: true })
  p.feedback('cancelled', { rumble: false, light: true })
  const writes = writesOf(h)
  assert.equal(writes.length, 2)
  assert.ok(writes.every((w) => w[2] === '3'))
  const reports = writes.map((w) => hexToBytes(w[3]))
  assert.equal(reports[0][1], 0x00)
  assert.equal(reports[1][1], 0x10)
  for (const r of reports) {
    const crc = (r[74] | (r[75] << 8) | (r[76] << 16) | (r[77] << 24)) >>> 0
    assert.equal(crc, crc32(r.subarray(0, 74), 0xa2))
  }
  p.dispose()
})

test('disconnected pad: not available, no writes; reconnect works', () => {
  const { p, helpers, logs } = pad()
  p.start()
  const h = helpers[0]
  h.say({ event: 'pad', connected: false, message: 'no DualSense found' })
  assert.equal(p.available(), false)
  p.feedback('ready')
  assert.equal(h.lines.length, 0)
  assert.match(logs.join('\n'), /not available: no DualSense found/)
  h.say({ event: 'pad', connected: true, conn: 1, transport: 'usb', inLen: 64, outLen: 48 })
  assert.equal(p.available(), true)
  assert.equal(p.output, false)
  p.dispose()
})

test('a helper with another protocol version is stopped for good and the log says to reinstall', async () => {
  const { p, helpers, logs, c } = pad()
  p.start()
  helpers[0].say({ event: 'ready', version: 2, orca: 42 })
  // told to quit, killed only after the grace
  assert.equal(helpers[0].ended, true)
  assert.equal(helpers[0].lines.at(-1), 'quit')
  assert.equal(helpers[0].killed, false)
  c.run(QUIT_GRACE_MS)
  assert.equal(helpers[0].killed, true)
  await tick()
  p.start()
  assert.equal(helpers.length, 1)
  assert.match(logs.join('\n'), /out of date \(protocol 2, this plugin needs 3\): run scripts\/install-pad\.ps1/)
  p.dispose()
})

test('a write the helper does not confirm in time: the helper is told to quit (its clean-up runs), killed only after the grace, then replaced', async () => {
  const { p, helpers, logs, c } = pad()
  p.start()
  const h = helpers[0]
  connectUsb(h)
  p.feedback('thinking', BOTH)
  assert.equal(writesOf(h).length, 1)
  c.run(WRITE_DEADLINE_MS - 1)
  assert.equal(h.ended, false)
  c.run(2)
  assert.match(logs.join('\n'), /did not confirm a write within 3 s/)
  assert.equal(p.available(), false)
  assert.equal(h.lines.at(-1), 'quit')
  assert.equal(h.ended, true)
  assert.equal(h.killed, false)
  await tick()
  assert.equal(helpers.length, 1) // no second helper while the first may still be writing
  c.run(QUIT_GRACE_MS - 10)
  assert.equal(h.killed, false)
  c.run(10)
  assert.equal(h.killed, true)
  await tick()
  assert.equal(helpers.length, 1) // the replacement waits for the exit to be seen
  h.emit('exit', 1)
  await tick()
  assert.equal(helpers.length, 2)
  p.dispose()
})

test('a killed helper whose exit is never seen is replaced after KILL_WAIT_MS', async () => {
  const { p, helpers, c } = pad()
  p.start()
  connectUsb(helpers[0])
  p.feedback('thinking', BOTH)
  c.run(WRITE_DEADLINE_MS + QUIT_GRACE_MS)
  assert.equal(helpers[0].killed, true)
  c.run(KILL_WAIT_MS - 1)
  await tick()
  assert.equal(helpers.length, 1)
  c.run(1)
  await tick()
  assert.equal(helpers.length, 2)
  p.dispose()
})

test('an unresponsive helper that exits on its own within the grace is not killed; the replacement starts then', async () => {
  const { p, helpers, c } = pad()
  p.start()
  const h = helpers[0]
  connectUsb(h)
  p.feedback('thinking', BOTH)
  c.run(WRITE_DEADLINE_MS)
  assert.equal(h.ended, true)
  c.run(1_000)
  h.emit('exit', 0)
  await tick()
  assert.equal(h.killed, false)
  assert.equal(helpers.length, 2)
  c.run(QUIT_GRACE_MS) // the grace timer is gone: no late kill
  assert.equal(h.killed, false)
  p.dispose()
})

test('dispose: quit, and a kill only if the helper has not exited after the grace', () => {
  const { p, helpers, c } = pad()
  p.start()
  const h = helpers[0]
  connectUsb(h)
  p.dispose()
  assert.equal(h.lines.at(-1), 'quit')
  assert.equal(h.ended, true)
  c.run(QUIT_GRACE_MS - 1)
  assert.equal(h.killed, false)
  c.run(1)
  assert.equal(h.killed, true)
})

test('Bluetooth output revoked by the helper (simple mode again): nothing is written, pending steps stop; allowed again, what may be on is undone at once', () => {
  const { p, helpers, logs, c } = pad()
  p.start()
  const h = helpers[0]
  h.say({ event: 'ready', version: HELPER_VERSION, orca: 42 })
  h.say({ event: 'pad', connected: true, conn: 4, transport: 'bt', inLen: 78, outLen: 78 })
  h.say({ event: 'output', conn: 4, allowed: true, firmware: '' })
  p.feedback('listening', BOTH)
  const first = writesOf(h)
  assert.equal(first.length, 1)
  h.say({ event: 'written', id: first[0][1], ok: true })
  h.say({ event: 'output', conn: 4, allowed: false })
  assert.equal(p.output, false)
  assert.match(logs.join('\n'), /back in simple mode/)
  c.run(60_000) // the pulse's stop and any colour release are not written now
  p.feedback('ready', BOTH)
  assert.equal(writesOf(h).length, 1)
  // an allow for another connection, or without `allowed: true`, is not one
  h.say({ event: 'output', conn: 9, allowed: true, firmware: '' })
  h.say({ event: 'output', conn: 4, firmware: '' })
  assert.equal(p.output, false)
  h.say({ event: 'output', conn: 4, allowed: true, firmware: '' })
  assert.equal(p.output, true)
  const after = writesOf(h).slice(1).map((w) => hexToBytes(w[3]))
  // the cancelled clean-up is resumed: motors (never confirmed off) to 0 and the colour released
  assert.equal(after.length, 1)
  assert.equal(after[0][3], 0x02 | 0x01)
  assert.equal(after[0][5] | after[0][6], 0)
  assert.equal(after[0][4], 0x08)
  p.dispose()
})

test('the helper\'s own confirmed stop (auto ok) marks that channel clean: no later retry or release from the plugin', () => {
  const { p, helpers, c } = pad()
  p.start()
  const h = helpers[0]
  connectUsb(h)
  p.feedback('cancelled', { rumble: true, light: false })
  h.say({ event: 'written', id: writesOf(h)[0][1], ok: true })
  c.run(PATTERNS.cancelled.pulses[0].ms)
  h.say({ event: 'written', id: writesOf(h)[1][1], ok: false, message: 'busy' })
  // an auto of another connection changes nothing: the stop is retried
  h.say({ event: 'auto', what: 'motors', conn: 9, ok: true })
  c.run(RETRY_MS)
  assert.equal(writesOf(h).length, 3)
  h.say({ event: 'written', id: writesOf(h)[2][1], ok: false, message: 'busy' })
  h.say({ event: 'auto', what: 'motors', conn: 1, ok: true })
  c.run(RETRY_MS)
  assert.equal(writesOf(h).length, 3)
  const before = h.lines.length
  p.dispose()
  assert.deepEqual(h.lines.slice(before), ['quit']) // nothing left to undo
})

test('stoppedByHelper: an unanswered write of that channel decides; a colour known off is not released later', () => {
  const c = clock()
  const writes: OutputState[] = []
  const answers: ((ok: boolean) => void)[] = []
  const pl = new FeedbackPlayer((s, done) => { writes.push(s); answers.push(done) }, c.timers)
  pl.play('cancelled', { rumble: true, light: false })
  pl.stoppedByHelper('rumble') // the "on" write is not answered yet
  answers[0](true)
  assert.equal(pl.dirty, true)
  pl.neutral()
  answers[1](true)
  assert.equal(pl.dirty, false)
  writes.length = 0
  pl.play('thinking', { rumble: false, light: true })
  answers[2](true)
  pl.stoppedByHelper('light')
  assert.equal(pl.dirty, false)
  c.run(16 * 60_000)
  assert.deepEqual(writes, [{ light: PATTERNS.thinking.light! }])
})

test('a write the helper answers as uncertain is not taken as done: the clean-up is tried again', () => {
  const { p, helpers, logs, c } = pad()
  p.start()
  const h = helpers[0]
  connectUsb(h)
  p.feedback('cancelled', { rumble: true, light: false })
  h.say({ event: 'written', id: writesOf(h)[0][1], ok: true })
  c.run(PATTERNS.cancelled.pulses[0].ms)
  const stop = writesOf(h)[1]
  h.say({ event: 'written', id: stop[1], ok: false, uncertain: true, message: 'cancelled' })
  assert.match(logs.join('\n'), /not confirmed \(it may still have been applied\): cancelled/)
  c.run(RETRY_MS)
  assert.equal(writesOf(h).length, 3) // the stop is sent again
  p.dispose()
})

test('a reconnect forgets the earlier connection: no clean-up is written for it', () => {
  const { p, helpers } = pad()
  p.start()
  const h = helpers[0]
  connectUsb(h)
  p.feedback('listening', BOTH)
  const n = writesOf(h).length
  h.say({ event: 'pad', connected: false, message: 'unplugged' })
  h.say({ event: 'pad', connected: true, conn: 2, transport: 'usb', inLen: 64, outLen: 48 })
  h.say({ event: 'output', conn: 2, allowed: true, firmware: FIRMWARE })
  p.dispose()
  assert.equal(writesOf(h).length, n) // nothing of the old connection is undone on the new one
})

test('a helper that dies is restarted, then given up after repeated deaths', async () => {
  const { p, helpers, logs } = pad()
  p.start()
  for (let i = 0; i < 4; i++) {
    helpers.at(-1)!.emit('exit', 1)
    await tick()
  }
  assert.equal(helpers.length, 4)
  assert.match(logs.join('\n'), /giving up/)
  p.dispose()
})

test('0.5.0 patterns: transcribing is a colour with no vibration; switched and blocked are brief and let go of the colour', () => {
  const c = clock()
  const writes: OutputState[] = []
  const p = new FeedbackPlayer((s, done) => { writes.push(s); done(true) }, c.timers)
  p.play('transcribing', BOTH)
  assert.deepEqual(writes, [{ light: PATTERNS.transcribing.light! }], 'no pulse')
  // The thinking colour replaces it at once.
  p.play('thinking', BOTH)
  assert.equal((writes.at(-1) as OutputState).light, PATTERNS.thinking.light!)
  p.play('idle', BOTH)
  c.run(2_000)
  writes.length = 0
  p.play('switched', BOTH)
  assert.deepEqual(writes, [{ rumble: { left: 0, right: 50 }, light: PATTERNS.switched.light! }])
  c.run(2_000)
  assert.deepEqual(writes.slice(1), [{ rumble: { left: 0, right: 0 } }, { releaseLight: true }])
  writes.length = 0
  p.play('blocked', BOTH)
  c.run(2_000)
  const motors = writes.filter((w) => w.rumble).map((w) => w.rumble)
  assert.deepEqual(motors, [{ left: 70, right: 0 }, { left: 0, right: 0 }, { left: 70, right: 0 }, { left: 0, right: 0 }], 'two short taps')
  assert.deepEqual(writes.at(-1), { releaseLight: true })
  assert.equal(p.dirty, false)
})

test('tracker: a recording that ends while an earlier reply is awaited goes back to thinking, not idle', () => {
  const t = new FeedbackTracker()
  const waiting = { listening: false, sending: false, waitingFor: 1 }
  assert.equal(t.update(waiting), 'thinking')
  assert.equal(t.update({ ...waiting, listening: true }), 'listening')
  assert.equal(t.update(waiting), 'thinking')
  assert.equal(t.update({ ...waiting, waitingFor: 0 }), 'idle')
})

test('0.5.1 intensity: soft is the old strength, medium (default) doubles it, strong triples it and never passes 255', () => {
  assert.equal(gainOf(undefined), 2, 'no setting: medium')
  assert.equal(gainOf('nonsense'), 2)
  assert.deepEqual(['soft', 'medium', 'strong'].map(gainOf), [1, 2, 3])
  const rumbleOf = (gain: number | undefined) => {
    const c = clock()
    const writes: OutputState[] = []
    const p = new FeedbackPlayer((s, done) => { writes.push(s); done(true) }, c.timers)
    p.play('cancelled', { rumble: true, light: true, gain })
    return writes[0].rumble
  }
  assert.deepEqual(rumbleOf(undefined), { left: 110, right: 0 }, 'a caller without gain keeps the base pattern')
  assert.deepEqual(rumbleOf(1), { left: 110, right: 0 })
  assert.deepEqual(rumbleOf(2), { left: 220, right: 0 })
  assert.deepEqual(rumbleOf(3), { left: 255, right: 0 })
  // A motor that is off stays off, and the colour is not touched by the gain.
  const c = clock()
  const writes: OutputState[] = []
  const p = new FeedbackPlayer((s, done) => { writes.push(s); done(true) }, c.timers)
  p.play('ready', { rumble: true, light: true, gain: 2 })
  assert.deepEqual(writes[0], { rumble: { left: 0, right: 220 }, light: PATTERNS.ready.light! })
})

test('1.2.0: the D-pad is the hat switch in the low nibble of the first button byte; a diagonal is two directions', () => {
  const dirs = (b0: number) => [...parseButtons(usb(b0), 'usb')!].sort()
  assert.deepEqual(dirs(0x08), [])
  assert.deepEqual(dirs(0x00), ['up'])
  assert.deepEqual(dirs(0x02), ['right'])
  assert.deepEqual(dirs(0x04), ['down'])
  assert.deepEqual(dirs(0x06), ['left'])
  assert.deepEqual(dirs(0x01), ['right', 'up'])
  assert.deepEqual(dirs(0x05), ['down', 'left'])
  // Face buttons share the byte: Cross with the D-pad down.
  assert.deepEqual(dirs(0x24), ['cross', 'down'])
  // Over Bluetooth, full and simple reports.
  assert.deepEqual([...parseButtons(btFull(0x06), 'bt')!], ['left'])
  assert.deepEqual([...parseButtons(btSimple(0x02), 'bt')!], ['right'])
  // A press is a direction going down; holding it is not another press.
  assert.deepEqual(newlyPressed(new Set(['up']), new Set(['up', 'right'])), ['right'])
  assert.deepEqual(newlyPressed(new Set(['up']), new Set(['up'])), [])
})
