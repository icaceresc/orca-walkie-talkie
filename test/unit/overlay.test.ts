// The overlay: its page server (real HTTP on 127.0.0.1), the open/close sequence over fakes, the
// helper's two new commands, and that every file of panel/ can be served with its types stripped.
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import { stripTypeScriptTypes } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { GlobalHotkey } from '../../src/hotkey.ts'
import { HOTKEY_SCRIPT } from '../../src/hotkey-script.ts'
import { browserArgs, findBrowser, Overlay, type BrowserProcess, type OverlayHelper, type ServerPort } from '../../src/overlay.ts'
import { CSP, OverlayServer, PANEL_ROOT } from '../../src/overlay-server.ts'
import type { HelperProcess } from '../../src/speaker.ts'

const dir = mkdtempSync(path.join(os.tmpdir(), 'walkie-overlay-'))
test.after(() => rmSync(dir, { recursive: true, force: true }))

function fetchRaw(url: string, options: http.RequestOptions & { body?: string } = {}): Promise<{ status: number; headers: http.IncomingHttpHeaders; text: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method: options.method ?? 'GET', headers: options.headers }, (res) => {
      let text = ''
      res.setEncoding('utf8')
      res.on('data', (c) => (text += c))
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, text }))
    })
    req.on('error', reject)
    req.end(options.body)
  })
}

async function serverWith(handlers: Map<string, (input: unknown) => unknown> = new Map(), backdrop: string | null = null) {
  const server = new OverlayServer({ handlers, title: 'WalkieOverlayab12cd34', locale: 'es-AR', backdrop })
  await server.start()
  return server
}

// ------------------------------------------------------------------ page server

test('the server answers only on 127.0.0.1 under its token, with the page, the shim and the style added', async () => {
  const server = await serverWith()
  try {
    assert.match(server.url, /^http:\/\/127\.0\.0\.1:\d+\/[\w-]{20,}\/$/)
    const page = await fetchRaw(server.url)
    assert.equal(page.status, 200)
    assert.match(page.headers['content-type'] ?? '', /text\/html/)
    assert.equal(page.headers['content-security-policy'], CSP)
    assert.equal(page.headers['cache-control'], 'no-store')
    assert.match(page.text, /<title>WalkieOverlayab12cd34<\/title>/)
    assert.match(page.text, /<html lang="en" data-overlay="true" data-locale="es-AR">/)
    assert.match(page.text, /<link rel="stylesheet" href="\.\/overlay\.css" \/>/)
    assert.match(page.text, /<script src="\.\/overlay-shim\.js"><\/script>/)
    assert.match(page.text, /<div class="screen-backdrop" aria-hidden="true"><\/div>/)
    assert.match(page.text, /<script type="module" src="\.\/panel\.ts"><\/script>/)
    const url = new URL(server.url)
    assert.equal((await fetchRaw(`${url.origin}/`)).status, 404, 'no token, nothing')
    assert.equal((await fetchRaw(`${url.origin}/wrong-token/`)).status, 404)
    assert.equal((await fetchRaw(`${url.origin}${url.pathname}../../etc`)).status, 404)
  } finally {
    await server.stop()
  }
})

test('only plain files of panel/ are served; TypeScript comes with its types stripped; nothing outside', async () => {
  const server = await serverWith()
  try {
    const ts = await fetchRaw(`${server.url}panel.ts`)
    assert.equal(ts.status, 200)
    assert.match(ts.headers['content-type'] ?? '', /text\/javascript/)
    assert.doesNotMatch(ts.text, /import type|: WalkieState|as HTMLElement/)
    assert.match(ts.text, /from '\.\/look\.ts'/)
    for (const name of ['overlay.css', 'overlay-shim.js', 'style.css', 'i18n.ts', 'phase.ts', 'look.ts', 'keys.ts']) assert.equal((await fetchRaw(`${server.url}${name}`)).status, 200, name)
    for (const bad of ['..%2Fsrc%2Fcore.ts', '%2e%2e/src/core.ts', 'sub/panel.ts', 'panel.ts%00', 'package.json', '.env', 'nothing.ts', '..\\src\\core.ts']) {
      assert.equal((await fetchRaw(`${server.url}${bad}`)).status, 404, bad)
    }
    assert.equal((await fetchRaw(server.url, { method: 'DELETE' })).status, 405)
    assert.equal((await fetchRaw(`${server.url}backdrop.png`)).status, 404, 'no picture, no backdrop')
  } finally {
    await server.stop()
  }
})

test('every file of panel/ strips its types (the overlay serves them as they are)', () => {
  const files = readdirSync(PANEL_ROOT).filter((f) => f.endsWith('.ts'))
  assert.ok(files.length >= 5)
  for (const file of files) assert.doesNotThrow(() => stripTypeScriptTypes(readFileSync(path.join(PANEL_ROOT, file), 'utf8')), file)
})

test('a wrong Host or Origin is refused (a page on another site cannot reach it)', async () => {
  const server = await serverWith()
  try {
    const url = new URL(server.url)
    assert.equal((await fetchRaw(server.url, { headers: { host: `evil.example:${url.port}` } })).status, 421)
    assert.equal((await fetchRaw(server.url, { headers: { origin: 'https://evil.example' } })).status, 403)
    assert.equal((await fetchRaw(server.url, { headers: { origin: `http://127.0.0.1:${url.port}` } })).status, 200)
    assert.equal((await fetchRaw(`${server.url}req/state.get`, { method: 'POST', headers: { origin: 'https://evil.example', 'content-type': 'application/json' }, body: '{}' })).status, 403)
  } finally {
    await server.stop()
  }
})

test('requests reach the worker\'s handlers: input in, output or error out; only known names, only JSON, bounded', async () => {
  const handlers = new Map<string, (input: unknown) => unknown>([
    ['echo', (input) => ({ got: input })],
    ['boom', () => {
      throw new Error('it broke')
    }],
    ['nothing', () => undefined]
  ])
  const server = await serverWith(handlers)
  try {
    const post = (name: string, body: string, type = 'application/json') => fetchRaw(`${server.url}req/${name}`, { method: 'POST', headers: { 'content-type': type }, body })
    assert.deepEqual(JSON.parse((await post('echo', '{"input":{"a":1}}')).text), { output: { got: { a: 1 } } })
    assert.deepEqual(JSON.parse((await post('boom', '{}')).text), { error: 'it broke' })
    assert.deepEqual(JSON.parse((await post('nothing', '{}')).text), { output: null })
    assert.equal((await post('unknown', '{}')).status, 404)
    assert.equal((await post('..%2Fecho', '{}')).status, 404)
    assert.equal((await post('echo', '{}', 'text/plain')).status, 415)
    assert.equal((await post('echo', '{bad')).status, 400)
    assert.equal((await post('echo', JSON.stringify({ input: 'x'.repeat(300_000) }))).status, 413)
    assert.equal((await fetchRaw(`${server.url}req/echo`)).status, 404, 'GET does not run a request')
  } finally {
    await server.stop()
  }
})

test('events: what the worker posts reaches the page as Server-Sent Events, and a closed server ends the stream', async () => {
  const server = await serverWith()
  const chunks: string[] = []
  const ended = new Promise<void>((resolve) => {
    const req = http.get(`${server.url}events`, (res) => {
      assert.match(res.headers['content-type'] ?? '', /text\/event-stream/)
      res.setEncoding('utf8')
      res.on('data', (c) => chunks.push(c))
      res.on('end', resolve)
      res.on('close', resolve)
    })
    req.on('error', () => resolve())
  })
  for (let i = 0; i < 50 && server.clients === 0; i++) await new Promise((r) => setTimeout(r, 10))
  assert.equal(server.clients, 1)
  server.broadcast('state', { selected: 'Orion', draft: 'hi\nthere' })
  server.broadcast('bad name!', null)
  await new Promise((r) => setTimeout(r, 30))
  const text = chunks.join('')
  assert.match(text, /event: state\ndata: \{"selected":"Orion","draft":"hi\\nthere"\}\n\n/)
  assert.match(text, /event: badname\ndata: null\n\n/)
  await server.stop()
  await ended
  assert.equal(server.listening, false)
})

test('the backdrop is the picture of the screen, only while there is one', async () => {
  const file = path.join(dir, 'screen.png')
  writeFileSync(file, Buffer.from([137, 80, 78, 71]))
  const server = await serverWith(new Map(), file)
  try {
    const got = await new Promise<{ status: number; type: string | undefined; length: number }>((resolve) =>
      http.get(`${server.url}backdrop.png`, (res) => {
        let length = 0
        res.on('data', (c) => (length += c.length))
        res.on('end', () => resolve({ status: res.statusCode ?? 0, type: res.headers['content-type'], length }))
      })
    )
    assert.deepEqual(got, { status: 200, type: 'image/png', length: 4 })
  } finally {
    await server.stop()
  }
})

// ------------------------------------------------------------------ the browser

test('the browser: Edge first, then Chrome, else none; its own profile, no first run, full screen on the monitor', () => {
  const env = { 'ProgramFiles(x86)': 'C:\\Program Files (x86)', ProgramFiles: 'C:\\Program Files', LOCALAPPDATA: 'C:\\Users\\me\\AppData\\Local' }
  const present = (...files: string[]) => (f: string) => files.includes(f)
  const edge = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe'
  const chrome = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
  assert.equal(findBrowser(env, present(edge, chrome)), edge)
  assert.equal(findBrowser(env, present(chrome)), chrome)
  assert.equal(findBrowser(env, present()), null)
  assert.equal(findBrowser({}, present(edge)), null)
  const args = browserArgs('http://127.0.0.1:1/t/', 'C:\\p', { x: 1920, y: 0, w: 1920, h: 1080 })
  assert.ok(args.includes('--user-data-dir=C:\\p') && args.includes('--no-first-run') && args.includes('--kiosk'))
  assert.ok(args.includes('--window-position=1960,40'))
  assert.equal(args.at(-1), 'http://127.0.0.1:1/t/')
  assert.ok(args.includes('--disable-backgrounding-occluded-windows') && args.some((x) => x.includes('CalculateNativeWinOcclusion')))
  assert.ok(!args.some((x) => x.includes('remote-debugging')))
  assert.ok(!browserArgs('u', 'p', null).some((a) => a.startsWith('--window-position')))
})

// ------------------------------------------------------------------ open and close

class FakeBrowser implements BrowserProcess {
  pid = 4242
  killed = 0
  private exit: (() => void)[] = []
  onExit(listener: () => void): void {
    this.exit.push(listener)
  }
  kill(): void {
    this.killed++
  }
  die(): void {
    for (const l of this.exit) l()
  }
}

function setup(options: { capture?: boolean; place?: boolean | (() => boolean); connect?: boolean; browser?: boolean } = {}) {
  const calls: string[] = []
  const closed: (string | null)[] = []
  const browser = new FakeBrowser()
  let server!: FakeServer
  class FakeServer implements ServerPort {
    url = 'http://127.0.0.1:1/token/'
    clients = 0
    backdrop: string | null = null
    stopped = 0
    posted: [string, unknown][] = []
    async start() {
      calls.push('server start')
      server = this
    }
    async stop() {
      calls.push('server stop')
      this.stopped++
    }
    broadcast(event: string, payload: unknown) {
      this.posted.push([event, payload])
    }
    setBackdrop(file: string | null) {
      this.backdrop = file
    }
  }
  const helper: OverlayHelper = {
    capture: async (hwnd, file) => {
      calls.push(`capture ${hwnd}`)
      if (options.capture === false) return null
      writeFileSync(file, 'png')
      return { x: 0, y: 0, w: 1920, h: 1080 }
    },
    place: async (marker) => {
      calls.push(`place ${/^WalkieOverlay[0-9a-f]{8}$/.test(marker) ? 'marker' : marker}`)
      const v = options.place
      return typeof v === 'function' ? v() : v !== false
    },
    front: async (hwnd) => {
      calls.push(`front ${hwnd}`)
      return true
    }
  }
  const overlay = new Overlay({
    helper,
    handlers: new Map(),
    dir: path.join(dir, `ov-${Math.random().toString(36).slice(2)}`),
    locale: () => 'en',
    onClosed: (previous) => closed.push(previous),
    makeServer: () => {
      const s = new FakeServer()
      if (options.connect !== false) s.clients = 1
      server = s
      return s
    },
    launch: (url, profile, bounds) => {
      calls.push(`launch ${bounds ? `${bounds.w}x${bounds.h}` : 'no-bounds'}`)
      assert.match(profile, /profile$/)
      return options.browser === false ? null : browser
    },
    sleep: async () => {},
    readyMs: 30
  })
  return { overlay, calls, closed, browser, server: () => server, helper }
}

test('open: picture of the screen, server, window, then on top; close: window stopped, picture deleted, focus back', async () => {
  const t = setup()
  assert.equal(await t.overlay.open('777'), 'opened')
  assert.deepEqual(t.calls, ['capture 777', 'server start', 'launch 1920x1080', 'place marker'])
  assert.equal(t.overlay.isOpen, true)
  assert.equal(await t.overlay.open('777'), 'already')
  const picture = readdirSync(path.join(dir)).length // the picture exists while open
  assert.ok(picture > 0)
  t.overlay.broadcast('state', { a: 1 })
  assert.deepEqual(t.server().posted, [['state', { a: 1 }]])
  assert.equal(await t.overlay.close(), true)
  assert.equal(t.browser.killed, 1)
  assert.deepEqual(t.calls.slice(4), ['server stop', 'front 777'])
  assert.deepEqual(t.closed, ['777'])
  assert.equal(t.overlay.isOpen, false)
  assert.equal(await t.overlay.close(), false, 'closing twice does nothing')
  t.overlay.broadcast('state', 1)
  assert.equal(t.server().posted.length, 1, 'nothing is sent to a closed overlay')
})

test('the picture file is deleted on close, and a second overlay opens clean', async () => {
  const t = setup()
  await t.overlay.open('5')
  const pictures = () => readdirSync(path.join(dir)).flatMap((d) => (d.startsWith('ov-') ? readdirSync(path.join(dir, d)).filter((f) => f.startsWith('backdrop-')) : []))
  const before = pictures().length
  assert.ok(before >= 1)
  await t.overlay.close()
  assert.equal(pictures().length, before - 1)
  assert.equal(await t.overlay.open('6'), 'opened')
  await t.overlay.close()
  assert.deepEqual(t.closed, ['5', '6'])
})

test('no picture of the screen: it still opens, with a plain backdrop', async () => {
  const t = setup({ capture: false })
  assert.equal(await t.overlay.open('9'), 'opened')
  assert.equal(t.server().clients, 1)
  assert.ok(t.calls.includes('launch no-bounds'))
  await t.overlay.close()
})

test('no browser, a page that never connects or a window that cannot be put in front: failed, and nothing is left running', async () => {
  const none = setup({ browser: false })
  assert.equal(await none.overlay.open('1'), 'failed')
  assert.equal(none.server().stopped, 1)
  assert.equal(none.overlay.isOpen, false)

  const silent = setup({ connect: false })
  assert.equal(await silent.overlay.open('1'), 'failed')
  assert.equal(silent.browser.killed, 1)
  assert.equal(silent.server().stopped, 1)
  assert.ok(!silent.calls.some((c) => c.startsWith('place')), 'a page that never connected is not placed')

  const hidden = setup({ place: false })
  assert.equal(await hidden.overlay.open('1'), 'failed')
  assert.equal(hidden.browser.killed, 1)
  assert.equal(hidden.overlay.isOpen, false)
  // After a failure it can be tried again.
  assert.equal(await hidden.overlay.open('2'), 'failed')
})

test('the window may take a moment to appear: placing is retried', async () => {
  let tries = 0
  const t = setup({ place: () => ++tries >= 3 })
  assert.equal(await t.overlay.open('1'), 'opened')
  assert.equal(tries, 3)
  await t.overlay.close()
})

test('the window closed from outside (Alt+F4) closes the overlay and gives focus back, once', async () => {
  const t = setup()
  await t.overlay.open('321')
  t.browser.die()
  await new Promise((r) => setTimeout(r, 10))
  assert.equal(t.overlay.isOpen, false)
  assert.deepEqual(t.closed, ['321'])
  assert.equal(t.calls.at(-1), 'front 321')
  assert.equal(t.browser.killed, 1, 'the rest of its processes are stopped too')
  t.browser.die()
  assert.deepEqual(t.closed, ['321'])
})

test('a close that arrives while it opens wins: nothing is left open', async () => {
  const t = setup({ place: () => false })
  const opening = t.overlay.open('88')
  await new Promise((r) => setTimeout(r, 0))
  await t.overlay.close()
  assert.notEqual(await opening, 'opened')
  assert.equal(t.overlay.isOpen, false)
  assert.equal(t.browser.killed >= 1, true)
})

// ------------------------------------------------------------------ the helper's new commands

class FakeHelperProcess extends EventEmitter {
  lines: string[] = []
  out = new EventEmitter()
  stdin = {
    write: (chunk: string, callback?: (error?: Error | null) => void) => {
      for (const line of chunk.split('\n').filter(Boolean)) {
        this.lines.push(line)
        const [verb, id] = line.split(' ')
        if (verb === 'capture') queueMicrotask(() => this.say({ id, event: 'done', bounds: { x: 0, y: 0, w: 2560, h: 1440 } }))
        if (verb === 'place') queueMicrotask(() => this.say({ id, event: 'done', focused: true }))
        if (verb === 'front') queueMicrotask(() => this.say({ id, event: 'done', focused: true }))
      }
      queueMicrotask(() => callback?.(null))
      return true
    },
    end: () => {},
    on: () => {}
  }
  stdout = { setEncoding: () => {}, on: (event: 'data', listener: (chunk: string) => void) => this.out.on(event, listener) }
  say(message: object): void {
    this.out.emit('data', `${JSON.stringify(message)}\n`)
  }
  kill(): boolean {
    return true
  }
}

test('the hotkey helper takes the picture and places the window (commands capture and place)', async () => {
  const helpers: FakeHelperProcess[] = []
  const h = new GlobalHotkey({ onPress: () => {}, spawn: () => (helpers.push(new FakeHelperProcess()), helpers[0] as unknown as HelperProcess) })
  h.start()
  assert.deepEqual(await h.capture('123', 'C:\\Users\\me\\a b\\shot.png'), { x: 0, y: 0, w: 2560, h: 1440 })
  assert.equal(helpers[0].lines[0].replace(/^capture \d+ /, 'capture <id> '), 'capture <id> 123 C:\\Users\\me\\a b\\shot.png')
  assert.equal(await h.place('WalkieOverlayab12cd34'), true)
  assert.match(helpers[0].lines[1], /^place \d+ WalkieOverlayab12cd34$/)
  assert.equal(await h.capture('12x', 'f.png'), null)
  assert.equal(await h.capture('1', 'f\n.png'), null)
  assert.equal(await h.place('bad marker; calc'), false)
  assert.equal(helpers[0].lines.length, 2, 'bad input never reaches the helper')
  h.dispose()
  assert.equal(await h.capture('1', 'f.png'), null, 'no helper, no picture')
})

test('the helper script: its new commands and the DPI call are there, and the picture is half size', () => {
  assert.match(HOTKEY_SCRIPT, /'capture' \{/)
  assert.match(HOTKEY_SCRIPT, /'place' \{/)
  assert.match(HOTKEY_SCRIPT, /\[WalkieHotkey\]::DpiAware\(\)/)
  assert.match(HOTKEY_SCRIPT, /-ReferencedAssemblies System\.Drawing/)
  assert.match(HOTKEY_SCRIPT, /w \/ 2, h \/ 2/)
  assert.ok(!HOTKEY_SCRIPT.includes('`'), 'a backtick would end the template')
})
