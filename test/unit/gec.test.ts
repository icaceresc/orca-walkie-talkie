import assert from 'node:assert/strict'
import { test } from 'node:test'
import { secMsGec } from '../../src/speech/gec.ts'

// Regression vector from this port; the token for "now" was accepted live by the Edge speech
// service on 2026-12-01 (README: live check).
test('Sec-MS-GEC v2 token: format, five-minute window and a pinned vector', () => {
  const t = Date.UTC(2026, 11, 1, 4, 0, 0)
  const token = secMsGec(t)
  assert.match(token, /^[0-9A-F]{16}-[0-9A-F]{64}$/)
  assert.equal(token, 'E30C9B77399D8D6C-245C01533FDBCE68240C1247338331DEE2C73DD5DB1579BC524716841BC7055E')
  assert.equal(secMsGec(t + 4 * 60_000 + 59_000), token)
  assert.equal(secMsGec(t + 5 * 60_000), '4B05C7E83B995138-6B1EA04D173FB340A39AC5AF20FF1558BD20A4673199AE6FFE59F27ED15F5F87')
})
