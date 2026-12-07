import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'
import { EdgeError, ssml, synthesize, type SocketLike } from '../../src/speech/edge.ts'
import { EdgeEngine, Narrator, WindowsEngine, type VoiceSettings } from '../../src/speech/index.ts'
import type { Speaker } from '../../src/speaker.ts'

const settings: VoiceSettings = { engine: 'edge', voiceEs: 'es-AR-ElenaNeural', voiceEn: 'en-US-AvaNeural', rate: 0, volume: 15 }
const dir = mkdtempSync(path.join(os.tmpdir(), 'walkie-test-'))
after(() => rmSync(dir, { recursive: true, force: true }))

/** A socket that answers like the Edge service: audio frames, then turn.end. */
function fakeSocket(frames: (ws: SocketLike) => void, sent: string[] = []) {
  return (url: string, headers: Record<string, string>) => {
    assert.match(url, /Sec-MS-GEC=[0-9A-F]{16}-[0-9A-F]{64}&Sec-MS-GEC-Version=2-/)
    assert.ok(headers.Origin.startsWith('chrome-extension://'))
    const ws: SocketLike = {
      binaryType: '',
      onopen: null,
      onmessage: null,
      onerror: null,
      onclose: null,
      send: (data) => void sent.push(data),
      close: () => {}
    }
    setImmediate(() => {
      ws.onopen?.()
      frames(ws)
    })
    return ws
  }
}
const audioFrame = (bytes: number[]) => {
  const header = Buffer.from('X-RequestId:1\r\nContent-Type:audio/mpeg\r\nPath:audio\r\n')
  const len = Buffer.alloc(2)
  len.writeUInt16BE(header.length)
  const buf = Buffer.concat([len, header, Buffer.from(bytes)])
  return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.length)
}

test('ssml escapes the text and sets voice, language and rate', () => {
  assert.equal(
    ssml('a < b & "c"', 'es-AR-ElenaNeural', 10),
    "<speak version='1.0' xmlns='http://www.w3.org/2001/10/synthesis' xml:lang='es-AR'><voice name='es-AR-ElenaNeural'><prosody rate='+10%'>a &lt; b &amp; &quot;c&quot;</prosody></voice></speak>"
  )
  assert.match(ssml('x', 'en-US-AvaNeural', -25), /rate='-25%'/)
})

test('synthesize collects the audio frames until turn.end', async () => {
  const sent: string[] = []
  const audio = await synthesize('Hola', {
    voice: 'es-AR-ElenaNeural',
    socket: fakeSocket((ws) => {
      ws.onmessage?.({ data: 'Path:turn.start\r\n' })
      ws.onmessage?.({ data: audioFrame([1, 2, 3]) })
      ws.onmessage?.({ data: audioFrame([4]) })
      ws.onmessage?.({ data: 'X-RequestId:1\r\nPath:turn.end\r\n\r\n{}' })
    }, sent)
  })
  assert.deepEqual([...audio], [1, 2, 3, 4])
  assert.match(sent[0], /Path:speech\.config/)
  assert.match(sent[1], /Path:ssml[\s\S]*es-AR-ElenaNeural[\s\S]*Hola/)
})

test('synthesize fails plainly when refused, silent or slow', async () => {
  await assert.rejects(
    synthesize('x', { voice: 'v', socket: fakeSocket((ws) => ws.onerror?.({})) }),
    (e: Error) => e instanceof EdgeError && /refused the connection or is offline/.test(e.message)
  )
  await assert.rejects(synthesize('x', { voice: 'v', socket: fakeSocket((ws) => ws.onmessage?.({ data: 'Path:turn.end' })) }), /sent no audio/)
  await assert.rejects(synthesize('x', { voice: 'v', timeoutMs: 20, socket: fakeSocket(() => {}) }), /did not answer in time/)
})

/** A Speaker stand-in that records what it plays and says. */
function fakeSpeaker(options: { playStops?: boolean } = {}) {
  const played: { file: string; volume: number; existed: boolean }[] = []
  const said: { lang: string; text: string }[] = []
  let stops = 0
  const speaker = {
    play: async (file: string, volume: number) => {
      played.push({ file, volume, existed: existsSync(file) })
      return { stopped: options.playStops === true }
    },
    say: async (lang: string, text: string) => {
      said.push({ lang, text })
      return { stopped: false, voice: 'Microsoft David Desktop', matched: lang === 'en' }
    },
    stop: () => void stops++,
    dispose: () => {}
  }
  return { speaker: speaker as unknown as Speaker, played, said, stops: () => stops }
}

const long = Array.from({ length: 40 }, (_, i) => `Frase número ${i} de la respuesta.`).join(' ')
const ours = (engine: EdgeEngine) => [...engine.files]
const listMp3 = (root: string) =>
  readdirSync(root, { recursive: true, withFileTypes: true }).filter((e) => e.isFile() && e.name.endsWith('.mp3')).length

test('#11 Edge engine: private folder, one MP3 per piece, each deleted after playing; others untouched', async () => {
  const { speaker, played } = fakeSpeaker()
  const voices: string[] = []
  const root = mkdtempSync(path.join(dir, 'root-'))
  writeFileSync(path.join(root, 'someone-else.mp3'), 'x')
  const engine = new EdgeEngine(speaker, async (text, o) => {
    voices.push(o.voice)
    return Buffer.from(text)
  }, root)
  await engine.speak(long, 'es', settings, new AbortController().signal)
  assert.ok(played.length >= 2)
  assert.ok(played.every((p) => p.existed && p.volume === 15 && path.dirname(p.file) !== root && p.file.startsWith(root)))
  assert.ok(voices.every((v) => v === 'es-AR-ElenaNeural'))
  assert.deepEqual(ours(engine), [])
  assert.ok(existsSync(path.join(root, 'someone-else.mp3')), 'never sweeps files it did not write')
  engine.dispose()
  assert.equal(listMp3(root), 1)
})

test('#11 Stop while the next piece is already written deletes it', async () => {
  const controller = new AbortController()
  const root = mkdtempSync(path.join(dir, 'root-'))
  let plays = 0
  const speaker = {
    play: async () => {
      plays++
      await new Promise((r) => setTimeout(r, 20)) // the next piece is fetched and written meanwhile
      controller.abort()
      return { stopped: true }
    }
  } as unknown as Speaker
  const engine = new EdgeEngine(speaker, async (text) => Buffer.from(text), root)
  await engine.speak(long, 'es', settings, controller.signal)
  assert.equal(plays, 1)
  assert.deepEqual(ours(engine), [])
  assert.equal(listMp3(root), 0)
})

test('#11 a playback failure deletes the playing and the prefetched files', async () => {
  const root = mkdtempSync(path.join(dir, 'root-'))
  const speaker = { play: async () => Promise.reject(new Error('the audio did not start')) } as unknown as Speaker
  const engine = new EdgeEngine(speaker, async (text) => Buffer.from(text), root)
  await assert.rejects(engine.speak(long, 'es', settings, new AbortController().signal), /did not start/)
  assert.deepEqual(ours(engine), [])
  assert.equal(listMp3(root), 0)
})

test('Narrator retries Edge once, then falls back; Spanish is never read by an English voice', async () => {
  const { speaker, said } = fakeSpeaker()
  ;(speaker as unknown as { voices: () => Promise<unknown[]> }).voices = async () => [{ name: 'Microsoft David Desktop', culture: 'en-US', enabled: true }]
  const notices: string[] = []
  let edgeCalls = 0
  const failingEdge = {
    speak: async () => {
      edgeCalls++
      throw new EdgeError('the Edge voice service refused the connection or is offline')
    }
  }
  const narrator = new Narrator(speaker, failingEdge, new WindowsEngine(speaker), (m) => notices.push(m), null, 1)
  assert.equal(await narrator.speak('Hello there.', 'en', settings), true)
  assert.equal(edgeCalls, 2, 'one retry')
  assert.equal(await narrator.speak('Hola, ¿cómo estás?', 'es', settings), false, 'skipped, not garbled')
  assert.deepEqual(said.map((s) => s.lang), ['en'])
  assert.equal(notices.length, 2)
  assert.match(notices[0], /Edge voices failed .*offline.*using voices on this PC/)
  assert.match(notices[1], /There is no offline Spanish voice/)
  await narrator.speak('Again.', 'en', settings)
  assert.equal(notices.length, 2, 'each notice once')
})

test('Narrator: a blip on the first Edge request is retried and Edge still speaks', async () => {
  const { speaker, said } = fakeSpeaker()
  let calls = 0
  const flaky = {
    speak: async () => {
      if (++calls === 1) throw new EdgeError('blip')
    }
  }
  const notices: string[] = []
  const narrator = new Narrator(speaker, flaky, new WindowsEngine(speaker), (m) => notices.push(m), null, 1)
  assert.equal(await narrator.speak('Hola.', 'es', settings), true)
  assert.equal(calls, 2)
  assert.deepEqual(said, [])
  assert.deepEqual(notices, [])
})

test('Narrator: with Edge down, Spanish goes to the local voice, English to Windows', async () => {
  const { speaker, said } = fakeSpeaker()
  const local: string[] = []
  const localEngine = { speak: async (text: string) => void local.push(text) }
  const failingEdge = { speak: async () => Promise.reject(new EdgeError('offline')) }
  const narrator = new Narrator(speaker, failingEdge, new WindowsEngine(speaker), () => {}, { engine: localEngine, available: () => true }, 1)
  assert.equal(await narrator.speak('Hola, ¿cómo estás?', 'es', settings), true)
  assert.equal(await narrator.speak('Hello.', 'en', settings), true)
  assert.deepEqual(local, ['Hola, ¿cómo estás?'])
  assert.deepEqual(said.map((s) => s.lang), ['en'])
})

test('Narrator: the Windows engine setting skips Edge; stop aborts and stops the helper', async () => {
  const { speaker, said, stops } = fakeSpeaker()
  let edgeCalls = 0
  let release: () => void = () => {}
  const slowEdge = {
    speak: (_t: string, _l: string, _s: VoiceSettings, signal: AbortSignal) => {
      edgeCalls++
      return new Promise<void>((resolve) => {
        release = resolve
        signal.addEventListener('abort', () => resolve())
      })
    }
  }
  const narrator = new Narrator(speaker, slowEdge, new WindowsEngine(speaker), () => {})
  await narrator.speak('Hi.', 'en', { ...settings, engine: 'windows' })
  assert.equal(edgeCalls, 0)
  assert.equal(said.length, 1)
  const reading = narrator.speak('Long answer.', 'en', settings)
  assert.equal(narrator.speaking, true)
  narrator.stop()
  assert.equal(await reading, false)
  assert.equal(stops(), 1)
  assert.equal(narrator.speaking, false)
  release()
})

test('V9 a file Windows will not let go of stays tracked and is deleted after the next playback', async () => {
  const root = mkdtempSync(path.join(dir, 'root-'))
  const { speaker } = fakeSpeaker()
  const engine = new EdgeEngine(speaker, async (text) => Buffer.from(text), root)
  let refusals = 3 // every delete within the first speak (after playback, its retry, the final sweep)
  const realUnlink = engine.unlink
  engine.unlink = (file) => {
    if (refusals-- > 0) throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' })
    realUnlink(file)
  }
  await engine.speak('Uno.', 'es', settings, new AbortController().signal)
  assert.equal(ours(engine).length, 1, 'kept for a retry, not forgotten')
  await engine.speak('Dos.', 'es', settings, new AbortController().signal)
  assert.deepEqual(ours(engine), [], 'retried after the next playback')
  assert.equal(listMp3(root), 0)
})

test('V9 dispose stops the helper before deleting files, and retries a file still held', async () => {
  const order: string[] = []
  const root = mkdtempSync(path.join(dir, 'root-'))
  const engine = new EdgeEngine({ play: async () => ({ stopped: false }) } as unknown as Speaker, async (t) => Buffer.from(t), root)
  const narrator = new Narrator({ stop: () => void order.push('stop'), dispose: () => void order.push('helper') } as unknown as Speaker, engine, new WindowsEngine(fakeSpeaker().speaker), () => {})
  let refusals = 1
  const realUnlink = engine.unlink
  engine.unlink = (file) => {
    order.push('unlink')
    if (refusals-- > 0) throw Object.assign(new Error('EPERM'), { code: 'EPERM' })
    realUnlink(file)
  }
  // A file still on disk when the worker stops (e.g. the helper was playing it).
  const file = path.join(root, 'held.mp3')
  writeFileSync(file, 'x')
  engine.files.add(file)
  const dispose = engine.dispose.bind(engine)
  engine.dispose = () => dispose(10)
  narrator.dispose()
  assert.deepEqual(order.slice(0, 2), ['helper', 'unlink'], 'the helper goes first')
  assert.equal(existsSync(file), true)
  await new Promise((r) => setTimeout(r, 40))
  assert.equal(existsSync(file), false, 'deleted on the retry')
})

test('the notices of the voice follow the interface language', async () => {
  const { speaker } = fakeSpeaker()
  ;(speaker as unknown as { voices: () => Promise<unknown[]> }).voices = async () => [{ name: 'Microsoft David Desktop', culture: 'en-US', enabled: true }]
  const notices: string[] = []
  const failingEdge = { speak: async () => Promise.reject(new EdgeError('offline')) }
  const narrator = new Narrator(speaker, failingEdge, new WindowsEngine(speaker), (m) => notices.push(m), null, 1)
  await narrator.speak('Hola, ¿cómo estás?', 'es', { ...settings, ui: 'es' })
  assert.match(notices[0], /Fallaron las voces de Edge \(offline\)/)
  assert.match(notices[1], /No hay una voz en español/)
})
