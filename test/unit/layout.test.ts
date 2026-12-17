// The real panel drawn by a browser with no window and no GPU, at the widths Orca's sidebar gives it.
// Skipped where there is neither Edge nor Chrome. WALKIE_PNG=<file.png> also leaves the picture.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import http from 'node:http'
import { stripTypeScriptTypes } from 'node:module'
import type { AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import type { WalkieState } from '../../src/protocol.ts'
import { VOICES } from '../../src/voices.ts'
import { findBrowser } from '../../src/overlay.ts'

const PANEL = path.resolve(import.meta.dirname, '..', '..', 'panel')
const HEIGHT = 803
const frames = (['en', 'es'] as const).flatMap((lang) => [200, 218, 320].flatMap((width) => (['new', 'full'] as const).map((kind) => ({ lang, width, kind }))))
const bot = { key: 'Orion', name: 'Orion', server: null, away: false, paused: false, asking: false, specialty: 'Looks after the house and the garden', voice: VOICES[0].id }

/** `new`: a bot nobody wrote to yet. `full`: an answer half read and words in the box; the button map is opened with "?". */
const stateFor = (lang: 'en' | 'es', kind: 'new' | 'full'): WalkieState => ({
    bots: [bot], selected: 'Orion', chat: { id: null, title: lang === 'es' ? 'Chat principal' : 'Main chat', index: 0, total: 2, home: true },
    draft: kind === 'full' ? 'Hola' : '', draftFor: null, draftsWaiting: 0, draftsWaitingFor: [], revision: 1, lang, status: 'idle', detail: '',
    reading: false, unread: false,
    answer: kind === 'full' ? { text: 'La casa está lista.', at: 1, arrived: false } : null, ask: null, voiceOptions: VOICES, waitingFor: [], waitingSince: null, agent: null,
    rate: 0, mic: '', speaking: false, autoRead: true, notice: null, focus: null
})

/** What does not fit or has no name in one frame. */
const CHECK = `(doc) => {
  const bad = []
  const wide = (el) => el.scrollWidth > el.clientWidth + 1
  const guide = doc.getElementById('guide')
  if (guide.hidden) bad.push('no button map')
  if (wide(doc.documentElement)) bad.push('the page scrolls sideways')
  if (guide.scrollHeight > guide.clientHeight + 1) bad.push('the button map does not show whole')
  if (wide(guide)) bad.push('the button map scrolls sideways')
  const edge = guide.getBoundingClientRect().right + 0.5
  for (const el of guide.querySelectorAll('span')) if (wide(el) || el.getBoundingClientRect().right > edge) bad.push('cut: ' + el.textContent)
  for (const el of doc.querySelectorAll('.pad button > span:last-child')) {
    if (!el.textContent.trim()) bad.push('no name: ' + el.id)
    if (wide(el)) bad.push('cut: ' + el.textContent)
  }
  return bad
}`

function serve(): Promise<http.Server> {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost')
    const send = (type: string, body: string) => res.writeHead(200, { 'content-type': type }).end(body)
    if (url.pathname === '/all') {
      return void send('text/html', `<!doctype html><meta charset="utf-8"><body style="margin:0;background:#333;display:flex;gap:10px;width:max-content">
        ${frames.map((f) => `<iframe src="/index.html?${new URLSearchParams({ lang: f.lang, kind: f.kind })}" style="border:0;flex:none;width:${f.width}px;height:${HEIGHT}px"></iframe>`).join('')}
        <script>const check = ${CHECK}
        onload = () => setTimeout(() => {
          for (const f of document.querySelectorAll('iframe')) if (f.src.includes('full')) f.contentDocument.getElementById('guide-toggle').click()
          setTimeout(() => { document.body.dataset.result = encodeURIComponent(JSON.stringify([...document.querySelectorAll('iframe')].map((f) => check(f.contentDocument)))) }, 300)
        }, 700)</script>`)
    }
    const name = url.pathname.slice(1)
    if (!/^[\w-]+\.(html|css|svg|ts)$/.test(name)) return void res.writeHead(404).end()
    const text = readFileSync(path.join(PANEL, name), 'utf8')
    if (name.endsWith('.ts')) return void send('text/javascript', stripTypeScriptTypes(text))
    if (!name.endsWith('.html')) return void send(name.endsWith('.css') ? 'text/css' : 'image/svg+xml', text)
    const lang = url.searchParams.get('lang') as 'en' | 'es'
    const state = JSON.stringify(stateFor(lang, url.searchParams.get('kind') as 'new' | 'full'))
    const orca = `<script>orca = { locale: '${lang}', plugin: { on() {}, request: async (name) => (name === 'state.get' || name === 'ui.locale' ? ${state} : null) } }</script>`
    send('text/html', text.replace('<head>', `<head>${orca}`))
  })
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)))
}

const browser = process.platform === 'win32' ? findBrowser() : null

test('the button map and the name of every button fit from 200 px up, in English and Spanish, with nothing to scroll sideways', { skip: !browser && 'no browser', timeout: 90_000 }, async () => {
  const server = await serve()
  const profile = mkdtempSync(path.join(os.tmpdir(), 'walkie-layout-'))
  const run = (...args: string[]) =>
    new Promise<string>((resolve, reject) => {
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/all`
      const child = spawn(browser!, ['--headless=new', '--disable-gpu', '--mute-audio', '--no-first-run', '--disable-extensions', `--user-data-dir=${profile}`, '--virtual-time-budget=6000', `--window-size=3100,${HEIGHT}`, ...args, url], { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] })
      let out = ''
      child.stdout.setEncoding('utf8').on('data', (c) => (out += c))
      child.once('error', reject).once('close', () => resolve(out))
    })
  try {
    const result = /data-result="([^"]+)"/.exec(await run('--dump-dom'))?.[1]
    assert.ok(result, 'the page was measured')
    const bad = (JSON.parse(decodeURIComponent(result)) as string[][]).flatMap((list, i) => list.map((what) => `${frames[i].width} px, ${frames[i].lang}, ${frames[i].kind}: ${what}`))
    if (process.env.WALKIE_PNG) await run(`--screenshot=${path.resolve(process.env.WALKIE_PNG)}`)
    assert.deepEqual(bad, [])
  } finally {
    server.close()
    server.closeAllConnections()
    rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  }
})
