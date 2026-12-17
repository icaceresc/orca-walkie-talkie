import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { test } from 'node:test'
import { GlobalHotkey, Layer, type HotkeyPress } from '../../src/hotkey.ts'
import { HOTKEY_SCRIPT } from '../../src/hotkey-script.ts'
import type { HelperProcess } from '../../src/speaker.ts'

/** A stand-in for the hotkey helper: records command lines; `say` emits a JSON line. */
class FakeHelper extends EventEmitter {
  lines: string[] = []
  killed = false
  out = new EventEmitter()
  pipe = new EventEmitter()
  focused = true
  stdin = {
    write: (chunk: string, callback?: (error?: Error | null) => void) => {
      for (const line of chunk.split('\n').filter(Boolean)) {
        this.lines.push(line)
        const [verb, id] = line.split(' ')
        if (verb === 'front') queueMicrotask(() => this.say({ id, event: 'done', focused: this.focused }))
      }
      queueMicrotask(() => callback?.(null))
      return true
    },
    end: () => {},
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

const tick = () => new Promise((r) => setTimeout(r, 0))

function hotkey(extra: Partial<ConstructorParameters<typeof GlobalHotkey>[0]> = {}) {
  const helpers: FakeHelper[] = []
  const presses: HotkeyPress[] = []
  const unavailable: string[] = []
  const h = new GlobalHotkey({
    onPress: (p) => presses.push(p),
    onUnavailable: (m) => unavailable.push(m),
    spawn: () => {
      const helper = new FakeHelper()
      helpers.push(helper)
      return helper as unknown as HelperProcess
    },
    restartMs: 1,
    ...extra
  })
  return { h, helpers, presses, unavailable }
}

const ALL = { open: 'F13', previousBot: 'F14', nextBot: 'F15', talk: 'F16', send: 'F17', listen: 'F18', cancel: 'F19' }

test('all six keys registered: logged, nothing told to the person', () => {
  const logs: string[] = []
  const t = hotkey({ log: (m) => logs.push(m) })
  t.h.start()
  t.helpers[0].say({ event: 'ready', registered: true, keys: ALL, missing: [] })
  assert.ok(logs.includes('global keys registered: open F13, previousBot F14, nextBot F15, talk F16, send F17, listen F18, cancel F19'))
  assert.deepEqual(t.unavailable, [])
})

test('a fallback open key and missing keys are told to the person (DSX must send that key instead)', () => {
  const t = hotkey()
  t.h.start()
  t.helpers[0].say({ event: 'ready', registered: true, keys: { ...ALL, open: 'F20', cancel: undefined, send: undefined }, missing: ['send', 'cancel'] })
  assert.match(t.unavailable[0], /open\/close is F20 instead of F13/)
  assert.match(t.unavailable[0], /no key for send \(F17\), cancel \(F19\)/)
  assert.equal(t.helpers[0].killed, false)
})

test('presses from the helper reach onPress with their action and the window in front', () => {
  const t = hotkey()
  t.h.start()
  t.helpers[0].say({ event: 'ready', registered: true, keys: ALL, missing: [] })
  t.helpers[0].say({ event: 'hotkey', action: 'open', foreground: '1234', orcaFront: false })
  t.helpers[0].say({ event: 'hotkey', action: 'send', foreground: '99', orcaFront: true })
  t.helpers[0].say({ event: 'hotkey', action: 'bogus', foreground: '99', orcaFront: true })
  assert.deepEqual(t.presses, [
    { action: 'open', foreground: '1234', orcaFront: false },
    { action: 'send', foreground: '99', orcaFront: true }
  ])
})

test('front sends one command and resolves with what the helper reports', async () => {
  const t = hotkey()
  t.h.start()
  assert.equal(await t.h.front('0'), true)
  t.helpers[0].focused = false
  assert.equal(await t.h.front('777'), false)
  assert.deepEqual(t.helpers[0].lines, ['front 1 0', 'front 2 777'])
  assert.equal(await t.h.front('not-a-handle'), false)
  assert.equal(t.helpers[0].lines.length, 2)
})

test('a hotkey another program owns is reported once and the helper is not restarted', async () => {
  const t = hotkey()
  t.h.start()
  t.helpers[0].say({ event: 'ready', registered: false, message: 'RegisterHotKey failed (1409)' })
  assert.equal(t.helpers[0].killed, true)
  assert.equal(t.unavailable.length, 1)
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(t.helpers.length, 1)
  assert.equal(t.h.running, false)
})

test('with no window of Orca yet (it starts, or started in the tray) it looks again until there is one, and the keys work', async () => {
  const t = hotkey({ windowMs: 1 })
  t.h.start()
  for (let i = 0; i < 2; i++) {
    t.helpers[i].say({ event: 'ready', registered: false, keys: {}, missing: [], orca: 0, message: "Orca's window was not found" })
    assert.equal(t.helpers[i].killed, true)
    await new Promise((r) => setTimeout(r, 40))
  }
  assert.equal(t.helpers.length, 3)
  t.helpers[2].say({ event: 'ready', registered: true, keys: ALL, missing: [], orca: 7 })
  assert.deepEqual(t.unavailable, [])
  t.helpers[2].say({ event: 'hotkey', action: 'open', foreground: '0', orcaFront: false })
  assert.deepEqual(t.presses, [{ action: 'open', foreground: '0', orcaFront: false }])
  // Stopped while it waits: it does not come back.
  const u = hotkey({ windowMs: 1 })
  u.h.start()
  u.helpers[0].say({ event: 'ready', registered: false, orca: 0, message: 'x' })
  u.h.dispose()
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(u.helpers.length, 1)
})

test('a window that was just minimized is not in front: the layer opens over the desktop, it does not bring Orca back', () => {
  const at = HOTKEY_SCRIPT.indexOf('if (IsIconic(fg)) fg = IntPtr.Zero;')
  assert.ok(at > 0 && at < HOTKEY_SCRIPT.indexOf('bool orcaFront ='))
})

test('a helper that dies is restarted a few times; dispose stops it for good', async () => {
  const t = hotkey({ maxRestarts: 2 })
  t.h.start()
  t.helpers[0].emit('exit', 1)
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(t.helpers.length, 2)
  t.helpers[1].emit('exit', 1)
  await new Promise((r) => setTimeout(r, 10))
  t.helpers[2].emit('exit', 1)
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(t.helpers.length, 3)
  const d = hotkey()
  d.h.start()
  d.h.dispose()
  assert.equal(d.helpers[0].killed, true)
  d.helpers[0].emit('exit', 1)
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(d.helpers.length, 1)
  assert.equal(await d.h.front('0'), false)
})

test('a helper whose hotkey thread ended is replaced', async () => {
  const t = hotkey()
  t.h.start()
  t.helpers[0].say({ event: 'stopped' })
  assert.equal(t.helpers[0].killed, true)
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(t.helpers.length, 2)
})

test('a front that misses its deadline resolves false and replaces the stalled helper', async () => {
  const t = hotkey({ frontMs: 5 })
  t.h.start()
  t.helpers[0].stdin.write = () => true // never answers
  assert.equal(await t.h.front('0'), false)
  assert.equal(t.helpers[0].killed, true)
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(t.helpers.length, 2)
})

test('a pending front resolves false when the helper exits', async () => {
  const t = hotkey()
  t.h.start()
  t.helpers[0].stdin.write = () => true // never answers
  const pending = t.h.front('0')
  t.helpers[0].emit('exit', 1)
  assert.equal(await pending, false)
})

function layer(frontOk = true) {
  const calls: string[] = []
  const l = new Layer({
    front: async (hwnd) => (calls.push(`front ${hwnd}`), frontOk),
    show: async () => (calls.push('show'), true),
    hide: async () => void calls.push('hide')
  })
  return { l, calls }
}

test('from the game: bring Orca forward and show the panel; again from Orca: give focus back and hide', async () => {
  const t = layer()
  assert.equal(await t.l.press({ action: 'open', foreground: '500', orcaFront: false }), 'opened')
  assert.deepEqual(t.calls, ['front 0', 'show'])
  assert.equal(t.l.isOpen, true)
  assert.equal(await t.l.press({ action: 'open', foreground: '900', orcaFront: true }), 'closed')
  assert.deepEqual(t.calls, ['front 0', 'show', 'front 500', 'hide'])
  assert.equal(t.l.isOpen, false)
})

test('a press from the game while the layer was left open behind it opens again, toward the game', async () => {
  const t = layer()
  await t.l.press({ action: 'open', foreground: '500', orcaFront: false })
  assert.equal(await t.l.press({ action: 'open', foreground: '600', orcaFront: false }), 'opened')
  await t.l.press({ action: 'open', foreground: '900', orcaFront: true })
  assert.deepEqual(t.calls.slice(-2), ['front 600', 'hide'])
})

test('opened from Orca itself: closing only hides, there is no window to go back to', async () => {
  const t = layer()
  await t.l.press({ action: 'open', foreground: '900', orcaFront: true })
  assert.equal(await t.l.press({ action: 'open', foreground: '900', orcaFront: true }), 'closed')
  assert.deepEqual(t.calls, ['front 0', 'show', 'hide'])
})

test('a press while one is still running is ignored', async () => {
  let release!: () => void
  const calls: string[] = []
  const l = new Layer({
    front: async () => true,
    show: () => new Promise<boolean>((r) => (release = () => r(true))),
    hide: async () => void calls.push('hide')
  })
  const first = l.press({ action: 'open', foreground: '500', orcaFront: false })
  await tick()
  assert.equal(await l.press({ action: 'open', foreground: '900', orcaFront: true }), 'busy')
  release()
  assert.equal(await first, 'opened')
})

test('a panel that could not be shown is not hidden on close (the toggle would open the sidebar)', async () => {
  const calls: string[] = []
  const l = new Layer({ front: async () => true, show: async () => false, hide: async () => void calls.push('hide') })
  assert.equal(await l.press({ action: 'open', foreground: '500', orcaFront: false }), 'failed')
  assert.equal(l.isOpen, false)
  // Not open, so a press from Orca tries to open again instead of closing a layer that is not there.
  assert.equal(await l.press({ action: 'open', foreground: '900', orcaFront: true }), 'failed')
  assert.deepEqual(calls, [])
})

test('a disposed layer stops before its next step and ignores new presses', async () => {
  let release!: () => void
  const calls: string[] = []
  const l = new Layer({
    front: () => new Promise<boolean>((r) => (release = () => r(true))),
    show: async () => (calls.push('show'), true),
    hide: async () => void calls.push('hide')
  })
  const first = l.press({ action: 'open', foreground: '500', orcaFront: false })
  await tick()
  l.dispose()
  release()
  assert.equal(await first, 'busy')
  assert.equal(await l.press({ action: 'open', foreground: '500', orcaFront: false }), 'busy')
  assert.deepEqual(calls, [])
})

test('the helper script registers F13-F19 with no modifier and no repeats, open falls back to F20-F24, sends no keys', () => {
  assert.match(HOTKEY_SCRIPT, /RegisterHotKey\(IntPtr\.Zero, j \+ 1, MOD_NOREPEAT, vk\)/)
  assert.match(HOTKEY_SCRIPT, /VK_F13 = 0x7C/)
  assert.match(HOTKEY_SCRIPT, /"open", "previousBot", "nextBot", "talk", "send", "listen", "cancel"/)
  assert.match(HOTKEY_SCRIPT, /vk = VK_F13 \+ 7; vk <= VK_F13 \+ 11/)
  assert.doesNotMatch(HOTKEY_SCRIPT, /MOD_CONTROL|MOD_ALT/)
  assert.doesNotMatch(HOTKEY_SCRIPT, /SendInput|SendKeys|AttachThreadInput/)
  // The only keys it sends: Win+H, from Dictate, after checking Orca's process owns the window in front.
  assert.equal(HOTKEY_SCRIPT.match(/keybd_event\((LWIN|H),/g)?.length, 4)
  assert.match(HOTKEY_SCRIPT, /if \(pid != \(uint\)Orca\) return false;\n    const byte LWIN = 0x5B, H = 0x48/)
  assert.match(HOTKEY_SCRIPT, /Orca's window was not found/)
  const encoded = Buffer.from(HOTKEY_SCRIPT, 'utf16le').toString('base64')
  assert.ok(encoded.length < 32_000, 'fits a Windows command line')
})
