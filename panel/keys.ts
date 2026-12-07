// The panel's own keys: F14-F19 with no modifier, the same keys the worker's Windows-wide helper
// owns (when it runs, it takes them first and the panel never sees them). F-keys type nothing on
// any layout, unlike Ctrl+Alt chords, which are AltGr on layouts such as English International.
// Physical keys (`code`); text composition and key repeat (a held controller button) never
// trigger an action.
import type { PanelAction } from '../src/protocol.ts'

export type { PanelAction } from '../src/protocol.ts'

export type KeyLike = {
  code: string
  key: string
  ctrlKey: boolean
  altKey: boolean
  shiftKey: boolean
  metaKey: boolean
  repeat?: boolean
  isComposing?: boolean
  /** `event.getModifierState('AltGraph')`. */
  altGraph?: boolean
}

const KEYS: Record<string, PanelAction> = {
  F14: 'previousBot',
  F15: 'nextBot',
  F16: 'talk',
  F17: 'send',
  F18: 'listen',
  F19: 'cancel'
}

export function actionFor(e: KeyLike): PanelAction | null {
  if (e.repeat || e.isComposing || e.altGraph || e.key === 'AltGraph' || e.key === 'Process') return null
  if (e.ctrlKey || e.altKey || e.shiftKey || e.metaKey) return null
  if (e.key === 'Escape') return 'stop'
  return KEYS[e.code] ?? null
}
