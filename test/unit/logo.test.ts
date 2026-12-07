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
