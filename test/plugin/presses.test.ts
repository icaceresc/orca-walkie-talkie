// What a press may do, and what happens when the controller or the microphone goes away.
import { assert, test } from 'orca/testing'
import { question, settle, sleep, withWalkie } from './harness.ts'

// ---- 7: no press answers a question that cannot be seen

test('7: with the panel closed, Cross (button, key or command) answers nothing; with it open, it answers', async () => {
  await withWalkie({ items: [question('q1')] }, async (w) => {
    w.tap('cross')
    await settle()
    await sleep(310)
    w.key('send')
    await settle()
    await sleep(310)
    await w.worker.command('send')
    assert.equal(w.sent().length, 0)
    assert.equal((await w.state()).ask?.eventId, 'q1')
    await sleep(310)
    await w.show()
    w.tap('cross')
    await settle()
    assert.equal(w.sent().length, 1)
  })
})

test('7: a panel that stopped reporting, or is hidden, does not count as seen; Triangle confirms nothing then', async () => {
  const multi = question('q1', { question: { eventId: 'q1', decisions: [{ question: '¿Cuáles?', multi: true, replies: [{ label: 'A' }, { label: 'B' }] }] } })
  await withWalkie({ items: [multi] }, async (w) => {
    await w.show()
    await w.worker.request('ask.choose', { index: 0, label: 'A', eventId: 'q1' })
    await w.show(false)
    w.tap('triangle')
    await settle()
    assert.equal(w.sent().length, 0)
  })
})

test('7: words dictated without the question in view go to the bot as a message, not as an answer', async () => {
  await withWalkie({ items: [question('q1')] }, async (w) => {
    w.tap('square')
    await settle()
    await sleep(310)
    w.tap('square')
    await settle()
    assert.equal(w.sent().length, 1)
    assert.ok(!w.sent()[0].includes('--chat'), 'the Home Chat, not the chat of the question')
    assert.equal((await w.state()).ask?.eventId, 'q1', 'the question is still open')
  })
})

test('7: a question that changes while dictating is not answered with words meant for the other one', async () => {
  await withWalkie({ items: [question('q1')], transcript: 'Sí, dale' }, async (w) => {
    await w.show()
    w.tap('square')
    await settle()
    w.world.items = [question('q2')]
    await w.worker.request('bot.select', { name: 'Orion' })
    await sleep(310)
    w.tap('square')
    await settle()
    assert.equal(w.sent().length, 0)
    const state = await w.state()
    assert.equal(state.draft, 'Sí, dale', 'the words stay')
    assert.match(state.notice ?? '', /question changed/)
  })
})

test('7: a question that appeared under the thumb an instant ago is not answered by that press', async () => {
  await withWalkie({ items: [] }, async (w) => {
    await w.show()
    w.world.items = [question('q1')]
    await w.worker.request('bot.select', { name: 'Orion' })
    await settle()
    assert.equal((await w.state()).ask?.eventId, 'q1')
    w.tap('cross')
    await settle()
    assert.equal(w.sent().length, 0)
    await sleep(650)
    w.tap('cross')
    await settle()
    assert.equal(w.sent().length, 1)
  })
})

// ---- 14: the controller goes away; two minutes at most

test('14: the controller disconnects while recording: the microphone closes, the words stay as a draft, and it says so', async () => {
  await withWalkie({ transcript: 'Esto ya lo dije' }, async (w) => {
    w.tap('square')
    await settle()
    assert.equal(await w.listening(), true)
    const at = Date.now()
    w.connection(false)
    while (await w.listening()) assert.ok(Date.now() - at < 2_000, 'closed in under 2 s')
    await settle()
    const state = await w.state()
    assert.deepEqual(w.sttCalls, ['start', 'stop'])
    assert.equal(state.draft, 'Esto ya lo dije')
    assert.match(state.notice ?? '', /controller disconnected/i)
    assert.equal(w.sent().length, 0)
  })
})

test('14: it disconnects while the microphone is still opening: nothing is left recording', async () => {
  let open!: () => void
  await withWalkie({ onStart: () => new Promise<void>((r) => (open = r)) }, async (w) => {
    w.tap('square')
    await settle()
    w.connection(false)
    open()
    await settle()
    assert.equal(await w.listening(), false)
    assert.ok(w.sttCalls.includes('cancel'))
  })
})

test('14: with nothing recording, a controller that leaves changes nothing', async () => {
  await withWalkie({}, async (w) => {
    w.connection(false)
    await settle()
    assert.equal((await w.state()).notice, null)
    assert.deepEqual(w.sttCalls, [])
  })
})

test('14: a recording ends by itself at two minutes and is kept as a draft', async () => {
  await withWalkie({ holdTimersFrom: 60_000, transcript: 'Un mensaje larguísimo' }, async (w) => {
    w.tap('square')
    await settle()
    assert.equal(w.fireTimers(120_000), 1)
    await settle()
    assert.equal(await w.listening(), false)
    const state = await w.state()
    assert.equal(state.draft, 'Un mensaje larguísimo')
    assert.match(state.notice ?? '', /two minutes/i)
    assert.equal(w.sent().length, 0)
  })
})

// ---- 15: the microphone fails

test('15: no microphone, or one that does not open: the notice says which one and what to do', async () => {
  const { SttError } = await import('../../src/stt.ts')
  for (const [error, says] of [
    [new SttError('no input device', 'no-mic'), /No microphone.*Windows/i],
    [new SttError('device unavailable', 'mic-failed', 'Desk microphone'), /Desk microphone.*Windows/i]
  ] as const) {
    await withWalkie({ onStart: () => Promise.reject(error) }, async (w) => {
      w.tap('square')
      await settle()
      assert.equal(await w.listening(), false)
      assert.match((await w.state()).notice ?? '', says)
    })
  }
})

test('15: the microphone or the transcriber is lost mid-recording: it ends, keeps what it can and says which one', async () => {
  await withWalkie({ transcript: 'La primera mitad' }, async (w) => {
    w.tap('square')
    await settle()
    w.sttLost({ reason: 'mic-lost', mic: 'Desk microphone' })
    await settle()
    assert.equal(await w.listening(), false)
    const state = await w.state()
    assert.equal(state.draft, 'La primera mitad')
    assert.match(state.notice ?? '', /Desk microphone/)
  })
})

test('15: nothing heard: the notice names the microphone', async () => {
  await withWalkie({ transcript: '' }, async (w) => {
    w.tap('square')
    await settle()
    await sleep(310)
    w.tap('triangle')
    await settle()
    assert.match((await w.state()).notice ?? '', /heard nothing.*Test microphone/i)
  })
})

// ---- 16: only the touchpad works from behind

test('16: with Orca behind and the panel closed only the touchpad does something', async () => {
  await withWalkie({ items: [question('q1')] }, async (w) => {
    const before = await w.state()
    const callsBefore = w.calls.length
    for (const button of ['square', 'cross', 'triangle', 'circle', 'l1', 'r1', 'l2', 'r2', 'options', 'create', 'up', 'down', 'left', 'right'] as const) {
      w.down(button, 'behind')
    }
    await sleep(700) // long enough for a hold
    assert.deepEqual(w.feedback, [])
    assert.deepEqual(w.sttCalls, [])
    assert.equal(w.calls.length, callsBefore, 'no command ran')
    assert.deepEqual(await w.state(), before)
    w.tap('touchpad', 'behind')
    assert.deepEqual(w.taps, ['F13'])
  })
})

// ---- 18: one press, one action

test('18: a press that arrives by the controller and by a key acts once, in either order', async () => {
  await withWalkie({ bots: [{ name: 'Orion' }, { name: 'Atlas' }, { name: 'Vega' }] }, async (w) => {
    w.down('r1')
    w.key('nextBot')
    w.up('r1')
    await settle()
    assert.equal((await w.state()).selected, 'Atlas')
    await sleep(310)
    w.key('nextBot')
    w.tap('r1')
    await settle()
    assert.equal((await w.state()).selected, 'Vega')
  })
})

test('18: a key that echoes a button still held down is the same press, however late', async () => {
  await withWalkie({ bots: [{ name: 'Orion' }, { name: 'Atlas' }, { name: 'Vega' }] }, async (w) => {
    w.down('r1')
    await sleep(400)
    w.key('nextBot')
    await settle()
    assert.equal((await w.state()).selected, 'Atlas')
    w.up('r1')
  })
})
