// Who the dictated words are for, from the press that starts them until they leave or are deleted.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { RunOptions, RunResult } from '../../src/bots.ts'
import { question, refused, settle, sleep, withWalkie } from './harness.ts'

const ok = (result: unknown): RunResult => ({ code: 0, stdout: JSON.stringify({ ok: true, result }), stderr: '' })
const after = (args: string[], flag: string) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : null)
/** Past the worker's 300 ms "same press" window. */
const nextPress = () => sleep(340)
const gate = () => {
  let open!: () => void
  const wait = new Promise<void>((r) => (open = r))
  return { wait, open }
}
const CHATS = [
  { id: 'c-home', title: 'Home', lastActivityAt: 5, home: true },
  { id: 'c-garden', title: 'Garden', lastActivityAt: 8 }
]
/** A mailbox the test drops mail into. */
const mailbox = () => {
  let mail: unknown[] = []
  return {
    drop: (...messages: unknown[]) => void (mail = messages),
    cli: (args: string[]) => {
      if (args[1] !== 'check') return undefined
      const batch = mail
      if (!args.includes('--peek')) mail = []
      return batch.length ? ok({ messages: batch }) : new Promise<RunResult>((r) => setTimeout(() => r(ok({ messages: [] })), 20))
    }
  }
}

test('words: the server of the chosen bot blinks out of `bot list`: they never go to another bot', async () => {
  const orion = { name: 'Orion', id: 'b-orion', specialty: 'Design' }
  const nova = { name: 'Nova', id: 'b-nova', specialty: 'Servers', server: { name: 'Studio', on: 'studio' } }
  let reachable = true
  // What `orca bot list --json` does: the bots of a server it cannot reach are left out and the server is named.
  const cli = (args: string[]) =>
    args[0] === 'bot' && args[1] === 'list' ? ok(reachable ? { bots: [orion, nova], unreachable: [] } : { bots: [orion], unreachable: [{ name: 'Studio' }] }) : undefined
  await withWalkie({ cli }, async (w) => {
    await w.show()
    await w.worker.request('bot.select', { name: 'Nova@studio' })
    w.tap('square')
    await settle()
    reachable = false
    await w.worker.request('bots.refresh')
    await settle()
    await nextPress()
    w.tap('square')
    await settle()
    const wrong = w.sent().filter((c) => after(c, '--to') === 'bot:Orion')
    assert.equal(wrong.length, 0, 'said to Nova, mailed to Orion')
  })
})

test('words: R1 pressed while they are being transcribed: they still go to the bot they were said to', async () => {
  const transcribing = gate()
  await withWalkie({ onStop: () => transcribing.wait }, async (w) => {
    await w.show()
    w.tap('square')
    await settle()
    await nextPress()
    w.tap('square') // stop and send to Orion
    await settle()
    w.tap('r1')
    await settle()
    transcribing.open()
    await settle()
    const wrong = w.sent().filter((c) => after(c, '--to') !== 'bot:Orion')
    assert.deepEqual(wrong.map((c) => after(c, '--to')), [])
  })
})

test('send: a second message dictated while the first is still going out does not send the first twice', async () => {
  const first = gate()
  const bodies: string[] = []
  const cli = (args: string[], options: RunOptions) => {
    if (args[0] !== 'orchestration' || args[1] !== 'send') return undefined
    bodies.push(options.input ?? '')
    const n = bodies.length
    return n === 1 ? first.wait.then(() => ok({ messageId: 'msg_1' })) : ok({ messageId: `msg_${n}` })
  }
  await withWalkie({ cli, transcript: 'Comprar pan' }, async (w) => {
    await w.worker.request('draft.set', { text: 'Regar las plantas', revision: 1 })
    w.tap('cross') // Orca is slow: still sending
    await settle()
    w.tap('square') // the next thing to say
    await settle()
    await nextPress()
    w.tap('square') // "still sending": the words stay in the box, next to the first ones
    await settle()
    first.open()
    await settle()
    await nextPress()
    w.tap('cross') // send what was not sent
    await settle()
    assert.equal(bodies.filter((b) => b.includes('Regar las plantas')).length, 1, bodies.join('\n---\n'))
  })
})

for (const [name, then] of [
  ['answer: the question was replaced before the spoken answer left: the words are not lost', [question('q2')]],
  ['answer: the question was closed elsewhere before the spoken answer left: the words are not lost', []]
] as const) {
  test(name, async () => {
    await withWalkie({ items: [question('q1')], transcript: 'Sí, pero solo la primera parte' }, async (w) => {
      await w.show()
      w.tap('square')
      await settle()
      w.world.items = [...then] // Orca knows; the worker has not polled yet
      await nextPress()
      w.tap('square')
      await settle()
      assert.equal(w.sent().length, 0)
      assert.equal((await w.state()).draft, 'Sí, pero solo la primera parte')
    })
  })
}

test('send: Circle while a message is going out does not delete the words that then fail to send', async () => {
  const sending = gate()
  const cli = (args: string[]) => (args[0] === 'orchestration' && args[1] === 'send' ? sending.wait.then(() => refused('runtime_unavailable')) : undefined)
  await withWalkie({ cli }, async (w) => {
    await w.worker.request('draft.set', { text: 'Regar las plantas', revision: 1 })
    w.tap('cross')
    await settle()
    w.tap('circle')
    await settle()
    sending.open()
    await settle()
    assert.equal((await w.state()).draft, 'Regar las plantas', 'neither sent nor kept')
  })
})

test('words: the ones recorded with no question on screen do not answer a question that arrived meanwhile', async () => {
  await withWalkie({ items: [], transcript: 'Dale, contame cómo va' }, async (w) => {
    await w.show()
    w.tap('square')
    await settle()
    w.world.items = [question('q1')]
    await w.worker.request('bot.select', { name: 'Orion' }) // the question is read
    await settle()
    w.tap('triangle') // keep the words, do not send yet
    await settle()
    await sleep(700)
    w.tap('cross')
    await settle()
    assert.equal(w.sent().length, 1)
    assert.equal(after(w.sent()[0], '--chat'), null, 'sent as the answer to the new question')
  })
})

test('recording: when the transcription fails as the controller leaves, it does not say the words are in the box', async () => {
  const onStop = () => Promise.reject(new Error('transcription failed'))
  await withWalkie({ onStop }, async (w) => {
    w.tap('square')
    await settle()
    w.connection(false)
    await settle()
    const state = await w.state()
    assert.equal(state.draft, '')
    assert.doesNotMatch(state.notice ?? '', /is in the box/)
  })
})

test('answer: Send from the panel does not answer a question that appeared an instant ago', async () => {
  await withWalkie({ items: [] }, async (w) => {
    await w.show()
    w.world.items = [question('q1')]
    await w.worker.request('bot.select', { name: 'Orion' })
    await settle()
    // What the panel sends on Enter: the box, and the question it has just painted.
    await w.worker.request('send', { text: 'Te paso la lista mañana', revision: 1, eventId: 'q1' })
    assert.equal(w.sent().filter((c) => after(c, '--chat') === 'chat-item').length, 0)
  })
})

test('words: the ones said to a chat are not mailed to the main one after the panel was out of view', async () => {
  const cli = (args: string[]) => (args[1] === 'chats' ? ok({ chats: CHATS }) : undefined)
  await withWalkie({ cli, transcript: 'Las rosas, mañana' }, async (w) => {
    await w.show()
    w.tap('r2')
    await settle()
    assert.equal((await w.state()).chat?.title, 'Garden')
    w.tap('square')
    await settle()
    await nextPress()
    w.tap('triangle') // keep the words
    await settle()
    await w.show(false) // another window covers Orca, or the sidebar shows something else
    await w.show()
    w.tap('cross')
    await settle()
    const wrong = w.sent().filter((c) => after(c, '--chat') !== 'c-garden')
    assert.equal(wrong.length, 0, 'said to Garden, mailed to the main chat')
  })
})

test('answers: a bot that says "on it" first and the result later: the result arrives too', async () => {
  const box = mailbox()
  const reply = (id: string, body: string) => ({ id, from: 'orca_session_id:x1', subject: 's', body, payload: { requestId: 'msg_1', botAnswer: { from: 'Orion' } } })
  await withWalkie({ cli: box.cli }, async (w) => {
    await w.worker.request('send', { text: 'Revisá el informe', revision: 1 })
    box.drop(reply('m1', 'Lo miro y te aviso.'))
    await sleep(150)
    assert.equal((await w.state()).answer?.text, 'Lo miro y te aviso.')
    box.drop(reply('m2', 'Listo: el informe está bien.'))
    await sleep(150)
    assert.equal((await w.state()).answer?.text, 'Listo: el informe está bien.')
  })
})

test('words: R1 while recording changes what is seen, not who they are for, and the panel says it', async () => {
  await withWalkie({}, async (w) => {
    await w.show()
    w.tap('square')
    await settle()
    w.tap('r1')
    await settle()
    const s = await w.state()
    assert.equal(s.selected, 'Atlas')
    assert.deepEqual([s.draftFor?.bot, s.draftFor?.elsewhere], ['Orion', true])
    await nextPress()
    w.tap('square')
    await settle()
    assert.deepEqual(w.sent().map((c) => after(c, '--to')), ['bot:Orion'])
  })
})

test('words: kept for one bot, Square on another one does not mix them: it says whose they are', async () => {
  await withWalkie({ transcript: 'Hola' }, async (w) => {
    await w.show()
    w.tap('square')
    await settle()
    w.tap('triangle')
    await settle()
    w.tap('r1')
    await nextPress()
    w.tap('square')
    await settle()
    assert.equal(await w.listening(), false)
    const s = await w.state()
    assert.match(s.notice ?? '', /unsent message for Orion/)
    assert.equal(s.draft, 'Hola')
    // The person can say it is for the one on screen.
    assert.equal(((await w.worker.request('draft.here')) as typeof s).draftFor?.bot, 'Atlas')
    w.tap('cross')
    await settle()
    assert.deepEqual(w.sent().map((c) => after(c, '--to')), ['bot:Atlas'])
  })
})

test('words: R2 and at once Square: they go to the chat R2 was going to', async () => {
  const listing = gate()
  const cli = (args: string[]) => (args[1] === 'chats' ? listing.wait.then(() => ok({ chats: CHATS })) : undefined)
  await withWalkie({ cli }, async (w) => {
    await w.show()
    w.tap('r2') // Orca is slow to list the chats
    w.tap('square')
    await settle()
    await nextPress()
    w.tap('square')
    await settle()
    assert.equal(w.sent().length, 0, 'it waits to know the chat')
    listing.open()
    await settle()
    assert.deepEqual(w.sent().map((c) => after(c, '--chat')), ['c-garden'])
  })
})

test('words: R2 and at once Square, and the chats cannot be read: they stay, and nothing is chosen for the person', async () => {
  const listing = gate()
  const cli = (args: string[]) => (args[1] === 'chats' ? listing.wait.then(() => refused('runtime_unavailable')) : undefined)
  await withWalkie({ cli, transcript: 'Las rosas' }, async (w) => {
    await w.show()
    w.tap('r2')
    w.tap('square')
    await settle()
    await nextPress()
    w.tap('square')
    await settle()
    listing.open()
    await settle()
    const s = await w.state()
    assert.equal(w.sent().length, 0)
    assert.deepEqual([s.draft, s.draftFor?.lost], ['Las rosas', 'chat'])
  })
})

test('words: the picked chat was closed: they stay, it is said, and only a later Cross sends them to the main chat', async () => {
  let closed = false
  const cli = (args: string[]) => {
    if (args[1] === 'chats') return ok({ chats: closed ? CHATS.slice(0, 1) : CHATS })
    return args[1] === 'send' && args.includes('--chat') ? refused('chat_closed') : undefined
  }
  await withWalkie({ cli, transcript: 'Las rosas' }, async (w) => {
    await w.show()
    w.tap('r2')
    await settle()
    closed = true
    w.tap('square')
    await nextPress()
    w.tap('square')
    await settle()
    const s = await w.state()
    assert.deepEqual([s.draft, s.draftFor?.lost, s.chat?.home], ['Las rosas', 'chat', true])
    assert.match(s.notice ?? '', /chat of Orion cannot be reached/)
    await nextPress()
    w.tap('cross') // too soon to have read it
    await settle()
    assert.equal(w.sent().length, 1)
    await sleep(1_050)
    w.tap('cross')
    await settle()
    assert.equal(w.sent().length, 2)
    assert.deepEqual([after(w.sent()[1], '--to'), after(w.sent()[1], '--chat')], ['bot:Orion', null])
    assert.equal((await w.state()).draft, '')
  })
})

test('words: one that fails while the next one is being said comes back after it, whole and for its bot', async () => {
  const first = gate()
  let n = 0
  const cli = (args: string[]) => (args[0] === 'orchestration' && args[1] === 'send' && ++n === 1 ? first.wait.then(() => refused('boom')) : undefined)
  await withWalkie({ cli, transcript: 'Comprar pan' }, async (w) => {
    await w.show()
    await w.worker.request('draft.set', { text: 'Regar las plantas', revision: 1 })
    w.tap('cross')
    await settle()
    w.tap('r1')
    await settle()
    w.tap('square')
    await settle()
    first.open()
    await settle()
    await nextPress()
    w.tap('square')
    await settle()
    assert.deepEqual(w.sent().map((c) => after(c, '--to')), ['bot:Orion', 'bot:Atlas'])
    const s = await w.state()
    assert.deepEqual([s.draft, s.draftFor?.bot], ['Regar las plantas', 'Orion'])
  })
})

test('words: a restart keeps who they are for, and the message that was going out', async () => {
  const aim = (bot: string) => ({ bot, chat: null, ask: null })
  const storage = { selected: 'Orion', draft: 'Para Atlas', draftFor: { box: { text: 'Para Atlas', aim: aim('Atlas') }, waiting: [], out: { text: 'Salía', aim: aim('Orion') } } }
  await withWalkie({ storage }, async (w) => {
    const s = await w.state()
    assert.deepEqual([s.draft, s.draftFor?.bot, s.draftsWaiting], ['Para Atlas', 'Atlas', 1])
    w.tap('cross')
    await settle()
    assert.deepEqual(w.sent().map((c) => after(c, '--to')), ['bot:Atlas'])
    assert.deepEqual([(await w.state()).draft, (await w.state()).draftFor?.bot], ['Salía', 'Orion'])
  })
})

test('view: the open/close key hid the panel: a Cross right after answers nothing', async () => {
  await withWalkie({ items: [question('q1')] }, async (w) => {
    w.key('open')
    await settle()
    await w.show()
    await sleep(450)
    w.key('open') // closes it; the page never got to say so
    await settle()
    w.tap('cross')
    await settle()
    assert.equal(w.sent().length, 0)
  })
})

test('view: the overlay opens on the main chat', async () => {
  let open = false
  const port = { get isOpen() { return open }, open: async () => ((open = true), 'opened' as const), close: async () => ((open = false), true), broadcast() {} }
  const cli = (args: string[]) => (args[1] === 'chats' ? ok({ chats: CHATS }) : undefined)
  await withWalkie({ cli, overlay: () => port as never }, async (w) => {
    await w.show()
    w.tap('r2')
    await settle()
    assert.equal((await w.state()).chat?.title, 'Garden')
    await w.show(false)
    w.key('open', 'behind')
    await settle()
    assert.equal(open, true)
    assert.equal((await w.state()).chat?.home, true)
  })
})

test('recording: the transcriber dies mid-recording: it says the recording was lost, not that nothing was heard', async () => {
  await withWalkie({ transcript: '' }, async (w) => {
    w.tap('square')
    await settle()
    w.sttLost({ reason: 'engine', mic: '' })
    await settle()
    const { notice } = await w.state()
    assert.match(notice ?? '', /transcriber stopped.*recording was lost/i)
    assert.doesNotMatch(notice ?? '', /heard nothing|in the box/)
  })
})

test('recording: cut by the controller with nothing heard: it does not say the words are in the box', async () => {
  await withWalkie({ transcript: '' }, async (w) => {
    w.tap('square')
    await settle()
    w.connection(false)
    await settle()
    assert.match((await w.state()).notice ?? '', /disconnected.*no words were added/)
  })
})
