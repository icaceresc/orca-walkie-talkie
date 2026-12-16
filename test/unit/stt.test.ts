// The local transcriber client (src/stt.ts) against a fake Python process, and the Piper helpers.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { LocalStt, type SttProcess } from '../../src/stt.ts'
import { lengthScale, piperSynth } from '../../src/speech/piper.ts'

/** A fake server process: the test pushes its stdout lines and reads what was written to stdin. */
function fakeProcess() {
  const written: Record<string, unknown>[] = []
  let onData: (chunk: string) => void = () => {}
  const exits: ((code: number | null) => void)[] = []
  let killed = 0
  const child: SttProcess = {
    stdin: { write: (chunk) => void written.push(JSON.parse(String(chunk))), end: () => {}, on: () => {} },
    stdout: { setEncoding: () => {}, on: (_e, l) => void (onData = l) },
    on: ((event: string, listener: (arg: never) => void) => {
      if (event === 'exit') exits.push(listener as never)
    }) as SttProcess['on'],
    kill: () => (killed++, exits.forEach((x) => x(1)), true)
  }
  const say = (message: object) => onData(JSON.stringify(message) + '\n')
  return { child, written, say, killed: () => killed }
}

const tick = () => new Promise((r) => setTimeout(r, 5))

test('LocalStt: loads once, records, returns the transcript, and reports level and partial', async () => {
  const p = fakeProcess()
  let spawned = 0
  const stt = new LocalStt({ spawn: () => (spawned++, p.child), installed: () => true, idleMs: 60_000 })
  const levels: number[] = []
  const partials: string[] = []
  const loading: boolean[] = []
  stt.onLevel((l) => levels.push(l))
  stt.onPartial((t) => partials.push(t))
  stt.onLoading((l) => loading.push(l))
  const starting = stt.start({ language: 'auto', hotwords: 'Orion, Atlas' })
  await tick()
  p.say({ event: 'ready', model: 'large-v3-turbo', device: 'cuda', compute: 'float16' })
  await tick()
  p.say({ event: 'started', mic: 'Mic' })
  assert.deepEqual(await starting, { mic: 'Mic' })
  assert.deepEqual(p.written[0], { cmd: 'start', language: 'auto', hotwords: 'Orion, Atlas' })
  assert.deepEqual(loading, [true, false])
  p.say({ event: 'level', rms: 0.1 })
  p.say({ event: 'partial', text: 'hola' })
  assert.deepEqual(levels, [0.1])
  assert.deepEqual(partials, ['hola'])
  const stopping = stt.stop()
  await tick()
  assert.deepEqual(p.written[1], { cmd: 'stop' })
  p.say({ event: 'text', text: 'hola mundo', language: 'es', ms: 900 })
  assert.deepEqual(await stopping, { text: 'hola mundo', language: 'es', ms: 900 })
  // The model stays loaded for the next Talk.
  const again = stt.start({ language: 'es', hotwords: '' })
  await tick()
  p.say({ event: 'started', mic: 'Mic' })
  await again
  assert.equal(spawned, 1)
  stt.dispose()
})

test('LocalStt: not installed, a server that dies and a fatal error fail plainly', async () => {
  assert.equal(new LocalStt({ installed: () => false }).available(), false)
  await assert.rejects(new LocalStt({ installed: () => false }).start({ language: 'auto', hotwords: '' }), /not installed/)
  const p = fakeProcess()
  const stt = new LocalStt({ spawn: () => p.child, installed: () => true })
  const starting = stt.start({ language: 'auto', hotwords: '' })
  await tick()
  p.say({ event: 'error', message: 'could not load the model', fatal: true })
  await assert.rejects(starting, /could not load the model/)
  assert.equal(p.killed(), 1)
})

test('LocalStt: a server that never answers is killed after its deadline', async () => {
  const p = fakeProcess()
  const stt = new LocalStt({ spawn: () => p.child, installed: () => true, loadMs: 20 })
  await assert.rejects(stt.start({ language: 'auto', hotwords: '' }), /did not answer/)
  assert.equal(p.killed(), 1)
})

test('LocalStt: a microphone that fails is named, and a recording that ends by itself is told', async () => {
  const p = fakeProcess()
  const stt = new LocalStt({ spawn: () => p.child, installed: () => true, idleMs: 60_000 })
  const lost: object[] = []
  stt.onLost((l) => lost.push(l))
  const failing = stt.start({ language: 'es', hotwords: '' })
  await tick()
  p.say({ event: 'ready', model: 'm', device: 'cpu', compute: 'int8' })
  await tick()
  p.say({ event: 'error', code: 'mic-failed', mic: 'Desk microphone', message: 'unavailable' })
  await assert.rejects(failing, (e: { code?: string; mic?: string }) => e.code === 'mic-failed' && e.mic === 'Desk microphone')
  assert.equal(stt.recording, false)

  const starting = stt.start({ language: 'es', hotwords: '' })
  await tick()
  p.say({ event: 'started', mic: 'Desk microphone' })
  await starting
  p.say({ event: 'error', code: 'mic-lost', mic: 'Desk microphone', message: 'gone' })
  assert.deepEqual(lost, [{ reason: 'mic-lost', mic: 'Desk microphone' }])
  // What it heard before can still be asked for.
  const stopping = stt.stop()
  await tick()
  p.say({ event: 'text', text: 'hola', language: 'es', ms: 1 })
  assert.equal((await stopping).text, 'hola')

  const again = stt.start({ language: 'es', hotwords: '' })
  await tick()
  p.say({ event: 'started', mic: 'Desk microphone' })
  await again
  p.child.kill()
  assert.deepEqual(lost.at(-1), { reason: 'engine', mic: 'Desk microphone' })
  stt.dispose()
})

test('Piper: length scale follows the rate, and the synth returns the WAV the runner wrote', async () => {
  assert.equal(lengthScale(0), 1)
  assert.ok(lengthScale(50) < 1 && lengthScale(-50) > 1)
  const audio = await piperSynth(async (text, out) => {
    const { writeFileSync } = await import('node:fs')
    assert.equal(text, 'Hola')
    writeFileSync(out, Buffer.from([1, 2, 3]))
  })('Hola', { voice: 'x' })
  assert.deepEqual([...audio], [1, 2, 3])
})

test('LocalStt: a looping transcript (the engine repeating a name) is collapsed, in the partials too', async () => {
  const p = fakeProcess()
  const stt = new LocalStt({ spawn: () => p.child, installed: () => true, idleMs: 60_000 })
  const partials: string[] = []
  stt.onPartial((t) => partials.push(t))
  const starting = stt.start({ language: 'es', hotwords: 'Nova' })
  await tick()
  p.say({ event: 'ready', model: 'large-v3-turbo', device: 'cuda', compute: 'float16' })
  await tick()
  p.say({ event: 'started', mic: 'Mic' })
  await starting
  const loop = Array.from({ length: 15 }, () => 'Nova, Nova, Nora, Nora,').join(' ')
  p.say({ event: 'partial', text: `Hola ${loop}` })
  assert.deepEqual(partials, ['Hola Nova, Nova, Nora, Nora,'])
  const stopping = stt.stop()
  await tick()
  p.say({ event: 'text', text: `Hola ${loop}`, language: 'es', ms: 800 })
  assert.deepEqual(await stopping, { text: 'Hola Nova, Nova, Nora, Nora,', language: 'es', ms: 800 })
  stt.dispose()
})

test('LocalStt: it records while the model loads, and a microphone error does not stop the loading', async () => {
  const p = fakeProcess()
  const stt = new LocalStt({ spawn: () => p.child, installed: () => true, idleMs: 60_000 })
  const loading: boolean[] = []
  const mics: string[] = []
  stt.onLoading((l) => loading.push(l))
  stt.onMic((m) => mics.push(m))
  const failing = stt.start({ language: 'es', hotwords: '' })
  p.say({ event: 'up', mic: 'Desk microphone' })
  await tick()
  p.say({ event: 'error', code: 'mic-failed', mic: 'Desk microphone', message: 'busy' })
  await assert.rejects(failing, /busy/)
  assert.equal(p.killed(), 0)

  const starting = stt.start({ language: 'es', hotwords: '' })
  await tick()
  p.say({ event: 'started', mic: 'Desk microphone' })
  await starting
  assert.equal(stt.recording, true)
  assert.deepEqual(loading, [true])
  const stopping = stt.stop()
  p.say({ event: 'ready', model: 'm', device: 'cpu', compute: 'int8' })
  p.say({ event: 'text', text: 'primeras palabras', language: 'es', ms: 1 })
  assert.equal((await stopping).text, 'primeras palabras')
  assert.deepEqual(loading, [true, false])
  assert.deepEqual(mics, ['Desk microphone'])
  stt.dispose()
})
