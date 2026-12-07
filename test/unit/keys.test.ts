import assert from 'node:assert/strict'
import { test } from 'node:test'
import { actionFor, type KeyLike } from '../../panel/keys.ts'

const key = (code: string, mods: Partial<KeyLike> = {}, k = code): KeyLike => ({
  code, key: k, ctrlKey: false, altKey: false, shiftKey: false, metaKey: false, ...mods
})
const ca = { ctrlKey: true, altKey: true }

test('panel keys are F14-F19 with no modifier', () => {
  assert.equal(actionFor(key('F14')), 'previousBot')
  assert.equal(actionFor(key('F15')), 'nextBot')
  assert.equal(actionFor(key('F16')), 'talk')
  assert.equal(actionFor(key('F17')), 'send')
  assert.equal(actionFor(key('F18')), 'listen')
  assert.equal(actionFor(key('F19')), 'cancel')
  assert.equal(actionFor(key('Escape')), 'stop')
  assert.equal(actionFor(key('F13')), null, 'F13 belongs to the Windows-wide helper')
  assert.equal(actionFor(key('KeyA', {}, 'a')), null)
  for (const mods of [ca, { ctrlKey: true }, { altKey: true }, { shiftKey: true }, { metaKey: true }]) {
    assert.equal(actionFor(key('F16', mods)), null)
  }
})

test('the old Ctrl+Alt chords (AltGr on English International: ç, þ, ø) trigger nothing', () => {
  assert.equal(actionFor(key('Comma', ca, 'ç')), null)
  assert.equal(actionFor(key('KeyT', ca, 'þ')), null)
  assert.equal(actionFor(key('KeyL', ca, 'ø')), null)
  assert.equal(actionFor(key('Enter', ca, 'Enter')), null)
})

test('#13 AltGr and text composition never trigger an action', () => {
  assert.equal(actionFor(key('F16', { altGraph: true })), null)
  assert.equal(actionFor(key('AltRight', {}, 'AltGraph')), null)
  assert.equal(actionFor(key('F18', { isComposing: true })), null)
  assert.equal(actionFor(key('F18', {}, 'Process')), null)
})

test('#13 a held key (auto-repeat) runs a one-shot action once', () => {
  assert.equal(actionFor(key('F15', { repeat: false })), 'nextBot')
  assert.equal(actionFor(key('F15', { repeat: true })), null)
  assert.equal(actionFor(key('F16', { repeat: true })), null)
  assert.equal(actionFor(key('Escape', { repeat: true })), null)
})
