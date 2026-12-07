import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { test } from 'node:test'
import { Speaker, type HelperProcess } from '../../src/speaker.ts'
import { SPEAKER_SCRIPT } from '../../src/speaker-script.ts'

/** A stand-in for the PowerShell helper: records command lines, answers with JSON lines. */
class FakeHelper extends EventEmitter {
  lines: string[] = []
  killed = false
  ended = false
  out = new EventEmitter()
  pipe = new EventEmitter()
  answer: (line: string, helper: FakeHelper) => void
  failWrites: Error | null = null
  stdin = {
    write: (chunk: string, callback?: (error?: Error | null) => void) => {
      if (this.failWrites) {
        const error = this.failWrites
        queueMicrotask(() => callback?.(error))
        return false
      }
      for (const line of chunk.split('\n').filter(Boolean)) {
        this.lines.push(line)
        queueMicrotask(() => this.answer(line, this))
      }
      queueMicrotask(() => callback?.(null))
      return true
    },
    end: () => void (this.ended = true),
    on: (event: 'error', listener: (error: Error) => void) => this.pipe.on(event, listener)
  }
  stdout = {
    setEncoding: () => {},
    on: (event: 'data', listener: (chunk: string) => void) => this.out.on(event, listener)
  }
  constructor(answer: (line: string, helper: FakeHelper) => void) {
    super()
    this.answer = answer
  }
  send(obj: unknown) {
    this.out.emit('data', `${JSON.stringify(obj)}\n`)
  }
  kill() {
    this.killed = true
    queueMicrotask(() => this.emit('exit', null))
    return true
  }
}

const b64 = (s: string) => Buffer.from(s, 'utf8').toString('base64')
const spawnOf = (helpers: FakeHelper[], answer: (line: string, helper: FakeHelper) => void) => () => {
  const h = new FakeHelper(answer)
  helpers.push(h)
  return h as unknown as HelperProcess
}

test('starts the helper lazily and speaks the line protocol', async () => {
  const helpers: FakeHelper[] = []
  const speaker = new Speaker({
    spawn: spawnOf(helpers, (line, self) => {
      const [cmd, id] = line.split(' ')
      if (cmd === 'say') self.send({ id, event: 'voice', voice: 'Microsoft David Desktop', matched: false })
      if (cmd === 'voices') return self.send({ id, event: 'done', voices: [{ name: 'Zira', culture: 'en-US', enabled: true }] })
      if (cmd !== 'stop') self.send({ id, event: 'done', stopped: false })
    })
  })
  speaker.stop() // nothing running: no helper is started for a stop
  assert.equal(helpers.length, 0)
  assert.deepEqual(await speaker.play('C:\\tmp\\a b.mp3', 15), { stopped: false })
  assert.equal(helpers[0].lines[0], `play 1 15 ${b64('C:\\tmp\\a b.mp3')}`)
  assert.deepEqual(await speaker.say('es', 'Hola, ¿qué tal?', 30, 250), { stopped: false, voice: 'Microsoft David Desktop', matched: false })
  assert.equal(helpers[0].lines[1], `say 2 es 3 100 ${b64('Hola, ¿qué tal?')}`)
  assert.deepEqual(await speaker.voices(), [{ name: 'Zira', culture: 'en-US', enabled: true }])
  assert.equal(helpers.length, 1, 'one long-lived helper')
  speaker.dispose()
  assert.equal(helpers[0].killed, true)
})

test('stop ends playback: the play resolves stopped', async () => {
  let playId = ''
  const speaker = new Speaker({
    spawn: spawnOf([], (line, self) => {
      const [cmd, id] = line.split(' ')
      if (cmd === 'play') playId = id
      if (cmd === 'stop') self.send({ id: playId, event: 'done', stopped: true })
    })
  })
  const playing = speaker.play('C:\\x.mp3', 100)
  await new Promise((r) => setImmediate(r))
  speaker.stop()
  assert.deepEqual(await playing, { stopped: true })
  speaker.dispose()
})

test('#12 a helper that does not stop in time is killed, and only that one', { timeout: 2000 }, async () => {
  const helpers: FakeHelper[] = []
  const speaker = new Speaker({ stopMs: 20, spawn: spawnOf(helpers, () => {}) })
  const playing = speaker.play('C:\\x.mp3', 100)
  await new Promise((r) => setImmediate(r))
  speaker.stop()
  await assert.rejects(playing, /did not stop in time/)
  assert.equal(helpers[0].killed, true)
  assert.equal(speaker.running, false)
  // The next command gets a new helper; the old one's late answer changes nothing.
  helpers[0].answer = () => {}
  const next = new Speaker({ spawn: spawnOf(helpers, (line, self) => self.send({ id: line.split(' ')[1], event: 'done' })) })
  await next.voices()
  helpers[0].send({ id: '1', event: 'done' })
  assert.equal(helpers[1].killed, false)
  next.dispose()
})

test('#12 a stalled helper misses the command deadline and is killed', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const helpers: FakeHelper[] = []
  const speaker = new Speaker({ spawn: spawnOf(helpers, () => {}) })
  const listing = speaker.voices()
  t.mock.timers.tick(15_001)
  await assert.rejects(listing, /missed the voices deadline/)
  assert.equal(helpers[0].killed, true)
  assert.equal(speaker.running, false)
})

test('#12 a broken pipe (stdin error or failed write) fails the waiters without crashing', async () => {
  const helpers: FakeHelper[] = []
  const speaker = new Speaker({ spawn: spawnOf(helpers, () => {}) })
  const playing = speaker.play('C:\\x.mp3', 100)
  helpers[0].pipe.emit('error', new Error('EPIPE'))
  await assert.rejects(playing, /pipe broke: EPIPE/)
  assert.equal(helpers[0].killed, true)

  const broken = new Speaker({
    spawn: () => {
      const h = new FakeHelper(() => {})
      h.failWrites = new Error('write after end')
      helpers.push(h)
      return h as unknown as HelperProcess
    }
  })
  await assert.rejects(broken.say('en', 'hi', 0, 100), /pipe broke: write after end/)
  assert.equal(helpers[1].killed, true)
  speaker.dispose()
})

test('errors reject the command; a crash rejects everything pending', async () => {
  let helper: FakeHelper | null = null
  const speaker = new Speaker({
    spawn: () => {
      helper = new FakeHelper((line, self) => {
        const [cmd, id] = line.split(' ')
        if (cmd === 'play') self.send({ id, event: 'error', message: 'the audio did not start' })
      })
      return helper as unknown as HelperProcess
    }
  })
  await assert.rejects(speaker.play('C:\\bad.mp3', 100), /the audio did not start/)
  const waiting = speaker.say('en', 'never answered', 0, 100)
  await new Promise((r) => setImmediate(r))
  helper!.emit('exit', 1)
  await assert.rejects(waiting, /exited \(1\)/)
  assert.equal(speaker.running, false)
})

test('stops the helper after idling, and starts a new one on the next use', async () => {
  const helpers: FakeHelper[] = []
  const speaker = new Speaker({ idleMs: 10, spawn: spawnOf(helpers, (line, self) => self.send({ id: line.split(' ')[1], event: 'done' })) })
  await speaker.voices()
  await new Promise((r) => setTimeout(r, 40))
  assert.equal(helpers[0].killed, true)
  await speaker.voices()
  assert.equal(helpers.length, 2)
  speaker.dispose()
})

test('V6 Stop watches only the commands outstanding when it was issued', { timeout: 2000 }, async () => {
  const helpers: FakeHelper[] = []
  let ids: string[] = []
  const speaker = new Speaker({
    stopMs: 30,
    spawn: spawnOf(helpers, (line, self) => {
      const [cmd, id] = line.split(' ')
      if (cmd === 'play') ids.push(id)
      if (cmd === 'stop') for (const i of ids.splice(0)) self.send({ id: i, event: 'done', stopped: true })
    })
  })
  const a = speaker.play('C:\\a.mp3', 0)
  await new Promise((r) => setImmediate(r))
  speaker.stop()
  assert.deepEqual(await a, { stopped: true })
  const b = speaker.play('C:\\b.mp3', 0) // starts right away, inside the old Stop's window
  await new Promise((r) => setTimeout(r, 60))
  assert.equal(helpers[0].killed, false, 'B keeps playing')
  helpers[0].send({ id: ids[0], event: 'done', stopped: false })
  assert.deepEqual(await b, { stopped: false })
  speaker.dispose()
})

test('V4 the helper script fits a command line and never presses keys', () => {
  const encoded = Buffer.from(SPEAKER_SCRIPT, 'utf16le').toString('base64')
  assert.ok(encoded.length < 30_000, `encoded script is ${encoded.length} chars`)
  for (const cmd of ["'play'", "'say'", "'stop'", "'voices'"]) assert.ok(SPEAKER_SCRIPT.includes(cmd), cmd)
  assert.doesNotMatch(SPEAKER_SCRIPT, /keybd_event|SendInput|GetForegroundWindow|'dictate'|'prepare'/)
})
