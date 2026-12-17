// The logo is the HD vector, never a pixelated copy: the panel draws panel/logo.svg and no
// pixel-grid drawing ships in the plugin.
import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import test from 'node:test'

const root = path.resolve(import.meta.dirname, '..', '..')

test('the panel logo is the full vector, with no pixel-grid copy', () => {
  const html = readFileSync(path.join(root, 'panel', 'index.html'), 'utf8')
  assert.match(html, /class="brand" src="\.\/logo\.svg"/)
  assert.ok(!existsSync(path.join(root, 'panel', 'logo-32.svg')))
  const svg = readFileSync(path.join(root, 'panel', 'logo.svg'), 'utf8')
  assert.match(svg, /viewBox="0 0 512 512"/)
  assert.ok(!/crispEdges/.test(svg))
  const pixelCopies = readdirSync(path.join(root, 'panel')).filter((f) => /^logo-\d+/.test(f))
  assert.deepEqual(pixelCopies, [])
})

const { main, contributes } = JSON.parse(readFileSync(path.join(root, 'orca-plugin.json'), 'utf8')) as { main?: string; contributes: { panels: { icon: { path: string; viewBox: string; mode: string } }[]; statusBarItems?: { id: string }[]; commands: { id: string }[] } }
/** Drawn with horizontal and vertical steps only: the squares of a pixel grid. */
const squares = (d: string) => !/[lcsqta]/i.test(d)

test('the sidebar icon is the outline of the logo, not a drawing made of squares', () => {
  const { icon } = contributes.panels[0]
  assert.ok(squares('M28 2h1v1h-1zM27 3h2v1h-2z'), 'the old one is recognized')
  assert.ok(!squares(icon.path))
  assert.ok(!/[hv]-?1(?![\d.])/i.test(icon.path), 'no one-unit steps')
  assert.equal(icon.mode, 'fill')
})

test('the manifest has main and a status bar item: without both, Orca does not start the worker by itself and the controller is dead until the panel opens', () => {
  assert.equal(main, 'src/worker.ts')
  assert.deepEqual(contributes.statusBarItems?.map((item) => item.id), ['keep-alive'])
  assert.ok(contributes.commands.some((c) => c.id === 'talk'))
})
