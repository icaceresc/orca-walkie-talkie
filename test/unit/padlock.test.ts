// The pad lock (src/padlock.ts): which devices it hides, that it remembers them before hiding
// and shows again only those, and that it does nothing when HidHide's hiding is off.
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { mkdtempSync, existsSync, readFileSync, statSync, writeFileSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { dualSenses, hiddenPaths, hidHidePath, PadLock, startWatcher, taskRestart, viGEmConfirm, virtualPads, type PadLockRun, type RestartResult } from '../../src/padlock.ts'

const USB = 'USB\\VID_045E&PID_028E\\2&540A18D&0&1'
const gaming = JSON.stringify([
  {
    friendlyName: 'Xbox 360 Controller',
    devices: [
      { present: true, baseContainerDeviceInstancePath: USB, deviceInstancePath: 'HID\\VID_045E&PID_028E&IG_00\\X' },
      { present: false, baseContainerDeviceInstancePath: 'USB\\VID_045E&PID_028E\\GONE' }
    ]
  },
  { friendlyName: 'Xbox Wireless Controller', devices: [{ present: true, baseContainerDeviceInstancePath: 'USB\\VID_045E&PID_0B12\\REAL', deviceInstancePath: 'HID\\VID_045E&PID_0B12&IG_00\\R' }] }
])

const DS_HID = 'HID\\VID_054C&PID_0CE6&MI_03\\7&1&0&0000'
const DS_USB = 'USB\\VID_054C&PID_0CE6\\5&2&0&1'
const dualSense = { friendlyName: 'DualSense', devices: [{ present: true, deviceInstancePath: DS_HID, baseContainerDeviceInstancePath: DS_USB }] }
const READER = 'C:\\walkie\\pad.exe'

type Opts = { cloak?: string; inverse?: string; list?: string; apps?: string; gaming?: string; failHide?: boolean; confirm?: (paths: string[]) => Promise<string[]>; restart?: RestartResult; watchFails?: boolean; beatMs?: number }
function harness(opts: Opts = {}) {
  const dir = mkdtempSync(path.join(process.cwd(), 'scratch-padlock-'))
  const file = path.join(dir, 'padlock.json')
  const calls: string[][] = []
  const run: PadLockRun = async (args) => {
    calls.push(args)
    if (args[0] === '--cloak-state') return { code: 0, stdout: opts.cloak ?? '--cloak-on' }
    if (args[0] === '--inv-state') return { code: 0, stdout: opts.inverse ?? '--inv-off' }
    if (args[0] === '--dev-gaming') return { code: 0, stdout: opts.gaming ?? gaming }
    if (args[0] === '--dev-list') return { code: 0, stdout: opts.list ?? '' }
    if (args[0] === '--app-list') return { code: 0, stdout: opts.apps ?? `--app-reg "${READER.toLowerCase()}"` }
    if (args[0] === '--dev-hide' && opts.failHide) return { code: 1, stdout: '' }
    return { code: 0, stdout: '' }
  }
  const lock = new PadLock({
    run, file, reader: READER, confirmVirtual: opts.confirm ?? (async (paths) => paths),
    restart: async (paths) => (calls.push(['restart', ...paths]), opts.restart ?? 'done'),
    watch: async () => {
      calls.push(['watch', existsSync(file) ? 'written' : 'nothing written'])
      if (opts.watchFails) throw new Error('no')
    },
    beatMs: opts.beatMs
  })
  const did = () => calls.filter((c) => /hide|restart|watch/.test(c[0]))
  return { file, calls, did, lock, done: async () => { await lock.release(); rmSync(dir, { recursive: true, force: true }) } }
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
    const { id, ...kept } = JSON.parse(readFileSync(h.file, 'utf8'))
    assert.ok(id)
    assert.deepEqual(kept, { hidden: [USB], restart: [USB] })
    assert.equal(await h.lock.engage(), 'locked', 'twice is safe')
    assert.equal(h.calls.filter((c) => c[0] === '--dev-hide').length, 1)
    await h.lock.release()
    assert.deepEqual(h.calls.filter((c) => c[0] === '--dev-unhide'), [['--dev-unhide', USB]])
    assert.ok(!existsSync(h.file))
  } finally {
    await h.done()
  }
})

test('with the cloak off nothing is hidden; a device the person hid themselves is never shown again by us', async () => {
  const off = harness({ cloak: '--cloak-off' })
  try {
    assert.equal(await off.lock.engage(), 'off')
    assert.ok(!off.calls.some((c) => c[0] === '--dev-hide'))
  } finally {
    await off.done()
  }
  const theirs = harness({ list: `--dev-hide "${USB}"` })
  try {
    assert.equal(await theirs.lock.engage(), 'nothing')
    await theirs.lock.release()
    assert.ok(!theirs.calls.some((c) => c[0] === '--dev-hide' || c[0] === '--dev-unhide'))
  } finally {
    await theirs.done()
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
    await h.done()
  }
  const bad = harness({ failHide: true })
  try {
    assert.equal(await bad.lock.engage(), 'failed')
    assert.ok(!existsSync(bad.file), 'nothing to undo')
  } finally {
    await bad.done()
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
    await h.done()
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

test('what had the controller open is cut off: it is written and watched, hidden, then restarted; and closing shows it before restarting it', async () => {
  const h = harness()
  try {
    assert.equal(await h.lock.engage(), 'locked')
    assert.deepEqual(h.did(), [['watch', 'written'], ['--dev-hide', USB], ['restart', USB]])
    h.calls.length = 0
    await h.lock.release()
    assert.deepEqual(h.did(), [['--dev-unhide', USB], ['restart', USB]])
  } finally {
    await h.done()
  }
})

test('without the permission, or if Windows does not restart it, it is hidden all the same and says what is not covered', async () => {
  for (const [restart, says] of [['none', 'partial'], ['failed', 'stuck']] as const) {
    const h = harness({ restart })
    try {
      assert.equal(await h.lock.engage(), says)
      assert.ok(h.calls.some((c) => c[0] === '--dev-hide'))
    } finally {
      await h.done()
    }
  }
})

test('a DualSense by USB without DSX is hidden and its HID part restarted, only if HidHide lets this plugin read it', async () => {
  const only = JSON.stringify([dualSense])
  assert.deepEqual(dualSenses(only), [{ hid: DS_HID, usb: DS_USB }])
  const h = harness({ gaming: only })
  try {
    assert.equal(await h.lock.engage(), 'locked')
    assert.deepEqual(h.did().slice(1), [['--dev-hide', DS_HID], ['--dev-hide', DS_USB], ['restart', DS_HID]], 'not its microphone')
  } finally {
    await h.done()
  }
  const unlisted = harness({ gaming: only, apps: '--app-reg "C:\\other.exe"' })
  try {
    assert.equal(await unlisted.lock.engage(), 'failed')
    assert.deepEqual(unlisted.did(), [])
  } finally {
    await unlisted.done()
  }
})

test('with a virtual pad and a DualSense in sight both are hidden and only the virtual one restarted: DSX is reading the other', async () => {
  const h = harness({ gaming: JSON.stringify([...JSON.parse(gaming), dualSense]) })
  try {
    assert.equal(await h.lock.engage(), 'stuck')
    assert.deepEqual(h.did().at(-1), ['restart', USB])
  } finally {
    await h.done()
  }
})

test('with the list of HidHide inverted, with no watcher, or with a hide that fails, nothing stays hidden', async () => {
  for (const [opts, says] of [[{ inverse: '--inv-on' }, 'off'], [{ watchFails: true }, 'failed'], [{ failHide: true }, 'failed']] as const) {
    const h = harness(opts)
    try {
      assert.equal(await h.lock.engage(), says)
      assert.ok(!existsSync(h.file))
      if (says === 'failed') assert.ok(h.calls.some((c) => c[0] === '--dev-unhide'))
      if ('watchFails' in opts) assert.ok(!h.calls.some((c) => c[0] === '--dev-hide'))
    } finally {
      await h.done()
    }
  }
})

test('while it is held the file gives signs of life, and none after', async () => {
  const h = harness({ beatMs: 10 })
  try {
    await h.lock.engage()
    const first = statSync(h.file).mtimeMs
    await new Promise((r) => setTimeout(r, 80))
    assert.ok(statSync(h.file).mtimeMs > first)
  } finally {
    await h.done()
  }
})

test('taskRestart: says done, none or failed, and a path with a quote stays a text', async () => {
  const scripts: string[] = []
  const said = (stdout: string, code = 0) => taskRestart('C:\\it\'s', async (s) => (scripts.push(s), { code, stdout }))(["USB\\a'b"])
  assert.deepEqual([await said('done\r\n'), await said('none\r\n'), await said('failed'), await said(''), await said('done', 1)], ['done', 'none', 'failed', 'failed', 'failed'])
  assert.ok(scripts[0].includes("'USB\\a''b'") && scripts[0].includes("it''s"))
})

// ---- the watcher, for real: its own process, with a made-up HidHide and no task

const windows = { skip: process.platform !== 'win32' && 'Windows only', timeout: 60_000 }
const until = async (what: () => boolean) => {
  for (let i = 0; i < 400 && !what(); i++) await new Promise((r) => setTimeout(r, 50))
  return what()
}
/** A stand-in for the plugin's process, and the lock it left. */
function held() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'walkie-watch-'))
  const [file, hidHide, log] = ['padlock.json', 'hidhide.exe', 'calls.txt'].map((n) => path.join(dir, n))
  // A program, as the real one: a script would take the & of the device's name for its own.
  const source = path.join(dir, 'hidhide.cs')
  writeFileSync(source, 'class P { static int Main(string[] a) { System.IO.File.AppendAllText(System.AppDomain.CurrentDomain.BaseDirectory + "calls.txt", string.Join(" ", a) + "\\n"); return 0; } }')
  execFileSync(path.join(process.env.WINDIR ?? 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe'), ['/nologo', `/out:${hidHide}`, source], { windowsHide: true })
  writeFileSync(file, JSON.stringify({ id: 'mine', hidden: [USB], restart: [] }))
  const owner = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
  const watch = (looks = 1_000) => startWatcher({ file, hidHide, owner: owner.pid, every: 50, looks })('mine')
  return { file, log, owner, watch, done: () => { owner.kill(); rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 }) } }
}

test('the watcher: while the plugin lives nothing happens; killed, with all it started, the controller is given back', windows, async () => {
  const h = held()
  try {
    await h.watch()
    await new Promise((r) => setTimeout(r, 2_500))
    assert.ok(existsSync(h.file) && !existsSync(h.log))
    spawn('taskkill', ['/PID', String(h.owner.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
    assert.ok(await until(() => !existsSync(h.file)), 'it was given back')
    assert.match(readFileSync(h.log, 'utf8'), /^--dev-unhide USB\\VID_045E&PID_028E\\/)
  } finally {
    h.done()
  }
})

test('the watcher: a plugin that hangs gives no sign of life, and the controller is given back', windows, async () => {
  const h = held()
  try {
    await h.watch(10)
    assert.ok(await until(() => !existsSync(h.file)))
    assert.ok(existsSync(h.log))
    assert.equal(h.owner.exitCode, null, 'it was still there')
  } finally {
    h.done()
  }
})

test('the watcher: a lock given back, or of another time, is not its business', windows, async () => {
  const h = held()
  try {
    await h.watch()
    writeFileSync(h.file, JSON.stringify({ id: 'another', hidden: [USB], restart: [] }))
    h.owner.kill()
    await new Promise((r) => setTimeout(r, 2_500))
    assert.ok(existsSync(h.file) && !existsSync(h.log))
  } finally {
    h.done()
  }
})
