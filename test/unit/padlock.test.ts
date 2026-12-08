// The pad lock (src/padlock.ts): which devices it hides, that it remembers them before hiding
// and shows again only those, and that it does nothing when HidHide's hiding is off.
import assert from 'node:assert/strict'
import { mkdtempSync, existsSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { hiddenPaths, hidHidePath, PadLock, viGEmConfirm, virtualPads, type PadLockRun } from '../../src/padlock.ts'

const USB = 'USB\\VID_045E&PID_028E\\2&540A18D&0&1'
const gaming = JSON.stringify([
  {
    friendlyName: 'Xbox 360 Controller',
    devices: [
      { present: true, baseContainerDeviceInstancePath: USB, deviceInstancePath: 'HID\\VID_045E&PID_028E&IG_00\\X' },
      { present: false, baseContainerDeviceInstancePath: 'USB\\VID_045E&PID_028E\\GONE' }
    ]
  },
  { friendlyName: 'DualSense', devices: [{ present: true, baseContainerDeviceInstancePath: 'USB\\VID_054C&PID_0CE6\\REAL' }] }
])

function harness(opts: { cloak?: string; list?: string; failHide?: boolean; confirm?: (paths: string[]) => Promise<string[]> } = {}) {
  const dir = mkdtempSync(path.join(process.cwd(), 'scratch-padlock-'))
  const file = path.join(dir, 'padlock.json')
  const calls: string[][] = []
  const run: PadLockRun = async (args) => {
    calls.push(args)
    if (args[0] === '--cloak-state') return { code: 0, stdout: opts.cloak ?? '--cloak-on' }
    if (args[0] === '--dev-gaming') return { code: 0, stdout: gaming }
    if (args[0] === '--dev-list') return { code: 0, stdout: opts.list ?? '' }
    if (args[0] === '--dev-hide' && opts.failHide) return { code: 1, stdout: '' }
    return { code: 0, stdout: '' }
  }
  return { file, calls, lock: new PadLock({ run, file, confirmVirtual: opts.confirm ?? (async (paths) => paths) }), done: () => rmSync(dir, { recursive: true, force: true }) }
}

test('virtualPads: only the present virtual Xbox 360 pad, by its USB device; garbage gives nothing', () => {
  assert.deepEqual(virtualPads(gaming), [USB])
  assert.deepEqual(virtualPads('not json'), [])
  assert.deepEqual(virtualPads('{}'), [])
})

test('hiddenPaths: reads the --dev-hide lines of the device list, upper-cased', () => {
  assert.deepEqual([...hiddenPaths('--dev-hide "USB\\a\\b"\n--dev-hide "HID\\c"\n--app-reg "C:\\x.exe"')], ['USB\\A\\B', 'HID\\C'])
})

test('engage hides the virtual pad, writing its path first; release shows it again and forgets it', async () => {
  const h = harness()
  try {
    assert.equal(await h.lock.engage(), 'locked')
    assert.deepEqual(h.calls.filter((c) => c[0] === '--dev-hide'), [['--dev-hide', USB]])
    assert.deepEqual(JSON.parse(readFileSync(h.file, 'utf8')), { hidden: [USB] })
    assert.equal(await h.lock.engage(), 'locked', 'twice is safe')
    assert.equal(h.calls.filter((c) => c[0] === '--dev-hide').length, 1)
    await h.lock.release()
    assert.deepEqual(h.calls.filter((c) => c[0] === '--dev-unhide'), [['--dev-unhide', USB]])
    assert.ok(!existsSync(h.file))
  } finally {
    h.done()
  }
})

test('with the cloak off nothing is hidden; a device the person hid themselves is never shown again by us', async () => {
  const off = harness({ cloak: '--cloak-off' })
  try {
    assert.equal(await off.lock.engage(), 'off')
    assert.ok(!off.calls.some((c) => c[0] === '--dev-hide'))
  } finally {
    off.done()
  }
  const theirs = harness({ list: `--dev-hide "${USB}"` })
  try {
    assert.equal(await theirs.lock.engage(), 'nothing')
    await theirs.lock.release()
    assert.ok(!theirs.calls.some((c) => c[0] === '--dev-hide' || c[0] === '--dev-unhide'))
  } finally {
    theirs.done()
  }
})

test('a start recovers what a crashed run left hidden; a hide that failed is not remembered', async () => {
  const h = harness()
  try {
    writeFileSync(h.file, JSON.stringify({ hidden: [USB] }))
    await h.lock.recover()
    assert.deepEqual(h.calls, [['--dev-unhide', USB]])
    assert.ok(!existsSync(h.file))
  } finally {
    h.done()
  }
  const bad = harness({ failHide: true })
  try {
    assert.equal(await bad.lock.engage(), 'failed')
    assert.ok(!existsSync(bad.file), 'nothing to undo')
  } finally {
    bad.done()
  }
})

test('hidHidePath: the installer path only when the file is there', () => {
  const env = { ProgramFiles: 'D:\\PF' } as NodeJS.ProcessEnv
  assert.equal(hidHidePath(env, () => true), 'D:\\PF\\Nefarius Software Solutions\\HidHide\\x64\\HidHideCLI.exe')
  assert.equal(hidHidePath(env, () => false), null)
})

test('1.2.6: a pad that is not DSX\'s virtual one (a real Xbox 360 controller) is never hidden', async () => {
  const h = harness({ confirm: async () => [] })
  try {
    assert.equal(await h.lock.engage(), 'nothing')
    assert.equal(h.calls.filter((c) => c[0] === '--dev-hide').length, 0)
    assert.ok(!existsSync(h.file), 'nothing remembered, nothing to undo')
  } finally {
    h.done()
  }
})

test('1.2.6: viGEmConfirm asks Windows only about plain USB pad paths and confirms what the device tree names', async () => {
  const scripts: string[] = []
  const confirm = viGEmConfirm(async (script) => {
    scripts.push(script)
    return { code: 0, stdout: USB + '\r\n' }
  })
  assert.deepEqual(await confirm([USB, 'USB\\VID_045E&PID_028E\\X\';calc;\'']), [USB])
  assert.equal(scripts.length, 1)
  assert.ok(scripts[0].includes(`'${USB}'`) && !scripts[0].includes('calc'), 'a path with quotes never reaches the script')
  assert.deepEqual(await viGEmConfirm(async () => ({ code: 1, stdout: USB }))([USB]), [], 'a failed check confirms nothing')
  assert.deepEqual(await viGEmConfirm(async () => { throw new Error('no powershell') })([USB]), [])
  assert.deepEqual(await viGEmConfirm(async () => ({ code: 0, stdout: '' }))([]), [])
})
