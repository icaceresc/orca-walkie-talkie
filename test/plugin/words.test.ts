// Who the dictated words are for, from the press that starts them until they leave or are deleted.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { RunOptions, RunResult } from '../../src/bots.ts'
import { nextPress, question, refused, sends, settle, sleep, withWalkie } from './harness.ts'

const ok = (result: unknown): RunResult => ({ code: 0, stdout: JSON.stringify({ ok: true, result }), stderr: '' })
const after = (args: string[], flag: string) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : null)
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

/** Past the second during which a press does not yet mail words whose question or chat is gone. */
const noticeRead = () => sleep(1_100)
const asked = (id: string, decisions: unknown[], title = 'Pendiente') => question(id, { title, question: { eventId: id, gist: '', decisions } })
const choice = (text: string) => ({ question: text, replies: [{ label: 'Sí', recommended: true }, { label: 'No' }] })
const CHATS_ES = [
  { id: 'c-home', title: 'Home', lastActivityAt: 5, home: true },
  { id: 'c-garden', title: 'Jardín', lastActivityAt: 8 }
]
/** `orchestration send`: the first one times out (it may have arrived), the rest go through; bodies and ids are kept. */
const firstTimesOut = () => {
  const ids: (string | null)[] = []
  return {
    ids,
    cli: (args: string[]) => {
      if (args[0] !== 'orchestration' || args[1] !== 'send') return undefined
      ids.push(after(args, '--retry-request'))
      return ids.length === 1 ? refused('timeout') : ok({ messageId: `msg_${ids.length}` })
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

test('answer: words said to one part of a question survive a restart before the other parts are answered', async () => {
  const items = [asked('q1', [choice('¿Pinto la cerca?'), choice('¿Riego hoy?')])]
  let storage: Record<string, unknown> = {}
  await withWalkie({ items, transcript: 'Pintala de verde oliva' }, async (w) => {
    await w.show()
    w.tap('square')
    await settle()
    await nextPress()
    w.tap('square')
    await settle()
    assert.deepEqual((await w.state()).ask?.decisions[0].picked, ['Pintala de verde oliva'], 'taken as the first part')
    storage = structuredClone(w.host.data().storage)
  })
  await withWalkie({ items, storage }, async (w) => {
    const s = await w.state()
    const kept = [s.draft, ...(s.ask?.decisions[0].picked ?? [])].join(' ')
    assert.match(kept, /verde oliva/, `gone after the restart: box "${s.draft}", first part ${JSON.stringify(s.ask?.decisions[0].picked)}`)
  })
})

for (const [name, end, kept] of [
  ['answer: the question closes while its answer is going out: the words in it do not come back as not sent', ok({ messageId: 'msg_1' }), null],
  ['answer: the question closes while its answer is going out and Orca does not confirm it: the words come back and it says they may have arrived', refused('timeout'), 'Pintala de verde oliva']
] as const) {
  test(name, async () => {
    const sending = gate()
    const cli = (args: string[]) => (args[0] === 'orchestration' && args[1] === 'send' ? sending.wait.then(() => end) : undefined)
    await withWalkie({ cli, items: [asked('q1', [choice('¿Pinto la cerca?'), choice('¿Riego hoy?')])], transcript: 'Pintala de verde oliva' }, async (w) => {
      await w.show()
      w.tap('square')
      await settle()
      await nextPress()
      w.tap('square') // the first part
      await settle()
      await sleep(620) // the next part is not taken by the press for the one before
      w.tap('cross') // the second one, and the whole answer goes out
      await settle()
      assert.equal(w.sent().length, 1, 'on its way')
      w.world.items = [] // Orca already took it
      for (const name of ['Atlas', 'Orion']) await w.worker.request('bot.select', { name })
      await settle()
      assert.equal((await w.state()).draft, '', 'while it is going out')
      sending.open()
      await settle()
      const s = await w.state()
      assert.equal(s.draft, kept ?? '')
      if (kept) assert.match(s.notice ?? '', /pued|may have arrived/i)
    })
  })
}

test('answer: the Cross that answers a new question does not mail the words said to the replaced one', async () => {
  const bodies: string[] = []
  const cli = (args: string[], options: RunOptions) => void (args[0] === 'orchestration' && args[1] === 'send' && bodies.push(options.input ?? ''))
  await withWalkie({ cli: cli as never, items: [question('q1')], transcript: 'No, todavía no borres nada' }, async (w) => {
    await w.show()
    w.tap('square')
    await settle()
    w.world.items = [asked('q2', [choice('¿Publico la página?')])]
    await nextPress()
    w.tap('square') // stop and send: q1 is gone, the words stay and it is said on screen
    await settle()
    await noticeRead()
    await w.show()
    assert.equal((await w.state()).ask?.eventId, 'q2', 'the new question is the one on screen')
    assert.ok(w.spoken.some((s) => s.includes('Publico')), 'and it was read aloud')
    w.tap('cross') // meant for the new question
    await settle()
    assert.ok(!bodies.some((b) => b.includes('borres')), 'the old "No, todavía no borres nada" left')
    assert.deepEqual([bodies.length, after(w.sent()[0], '--chat')], [1, 'chat-item'], 'the press answered the question on screen')
    assert.match(bodies[0], /Publico la página.*Sí/)
    const s = await w.state()
    assert.deepEqual([s.draft, s.draftFor?.lost], ['No, todavía no borres nada', 'question'], 'and the old words are still there')
    // With no question left, the next press tells again before it may send them.
    await nextPress()
    w.tap('cross')
    await settle()
    assert.equal(bodies.length, 1)
  })
})

test('words: after a restart, the first Cross says again that the question is gone before mailing the words', async () => {
  let storage: Record<string, unknown> = {}
  await withWalkie({ items: [question('q1')], transcript: 'Sí, pero solo la primera parte' }, async (w) => {
    await w.show()
    w.tap('square')
    await settle()
    w.world.items = []
    await nextPress()
    w.tap('square')
    await settle()
    storage = structuredClone(w.host.data().storage)
  })
  await noticeRead()
  await withWalkie({ storage }, async (w) => {
    assert.equal((await w.state()).notice, null, 'nothing on screen says anything about these words')
    w.tap('cross') // the panel is closed
    await settle()
    assert.equal(w.sent().length, 0, 'mailed without a word of warning since the restart')
  })
})

test('answer: the same answer to the same question asked again is a new message, not a replay', async () => {
  const send = firstTimesOut()
  const same = (id: string) => asked(id, [choice('¿Sigo con la siguiente tanda?')])
  await withWalkie({ items: [same('q1')], cli: send.cli }, async (w) => {
    await w.show()
    w.tap('cross') // "Sí": Orca does not say whether it left
    await settle()
    const reread = async (items: unknown[]) => {
      w.world.items = items
      await w.worker.request('bot.select', { name: 'Orion' })
      await settle()
    }
    await reread([]) // it did arrive: the bot closed the card…
    await reread([same('q2')]) // …and later asks the same again
    await sleep(650)
    await w.show()
    w.tap('cross')
    await settle()
    assert.equal(send.ids.length, 2)
    assert.notEqual(send.ids[1], send.ids[0], 'sent under the first one’s id: Orca replays it and the bot never gets this "Sí"')
  })
})

test('send: a message erased by hand in the box and written again later is a new one', async () => {
  const send = firstTimesOut()
  await withWalkie({ cli: send.cli }, async (w) => {
    await w.worker.request('draft.set', { text: 'Reiniciá el servidor', revision: 1 })
    w.tap('cross')
    await settle()
    assert.equal((await w.state()).draft, 'Reiniciá el servidor')
    await w.worker.request('draft.set', { text: '', revision: 2 }) // selected and deleted in the panel
    await w.worker.request('draft.set', { text: 'Reiniciá el servidor', revision: 3 }) // later, on purpose
    await nextPress()
    w.tap('cross')
    await settle()
    assert.equal(send.ids.length, 2)
    assert.notEqual(send.ids[1], send.ids[0], 'sent under the deleted one’s id')
  })
})

test('words: "Make it for what I see" pressed while recording moves the whole message, not half of it', async () => {
  const bodies: string[] = []
  const cli = (args: string[], options: RunOptions) => {
    if (args[0] !== 'orchestration' || args[1] !== 'send') return undefined
    bodies.push(`${after(args, '--to')} ${options.input ?? ''}`)
    return ok({ messageId: `msg_${bodies.length}` })
  }
  await withWalkie({ cli, transcript: 'y también las macetas' }, async (w) => {
    await w.show()
    await w.worker.request('draft.set', { text: 'Regá el limonero', revision: 1 })
    w.tap('square') // adds to the message
    await settle()
    await w.worker.request('bot.select', { name: 'Atlas' })
    await w.show()
    await w.worker.request('draft.here')
    await nextPress()
    w.tap('square')
    await settle()
    assert.equal(bodies.length, 1)
    const s = await w.state()
    assert.ok(bodies[0].startsWith('bot:Atlas') && bodies[0].includes('limonero') && bodies[0].includes('macetas'), `left: ${bodies[0].replace(/\(.*?\)\s+/s, '')}; back in the box: "${s.draft}" for ${s.draftFor?.bot}`)
  })
})

test('view: the line over the box names the main chat when another chat of the bot is on screen', async () => {
  const cli = (args: string[]) => (args[1] === 'chats' ? ok({ chats: CHATS_ES }) : args[0] === 'orchestration' && args[1] === 'send' ? refused('runtime_error') : undefined)
  await withWalkie({ cli }, async (w) => {
    await w.show()
    await w.worker.request('draft.set', { text: 'Regá el limonero', revision: 1 })
    w.tap('cross')
    await settle()
    await w.show()
    w.tap('r2')
    await settle()
    const s = await w.state()
    assert.deepEqual([s.chat?.title, s.draftFor?.elsewhere], ['Jardín', true])
    assert.ok(s.draftFor?.chat, 'the header says Jardín and the line only says "Message for Orion"')
  })
})

test('words: the notice about lost words does not point at another message that is in the box', async () => {
  const check = gate()
  let slow = false
  const cli = (args: string[]) => (slow && args[0] === 'bot' && args[1] === 'item' ? check.wait.then(() => ok({ items: [] })) : undefined)
  await withWalkie({ items: [question('q1')], cli, transcript: 'Sí, pero solo la primera parte' }, async (w) => {
    await w.show()
    w.tap('square')
    await settle()
    await nextPress()
    w.tap('triangle') // keep the words
    await settle()
    slow = true
    w.tap('cross') // Orca is slow checking the question
    await settle()
    w.world.transcript = 'Avisame cuando termines'
    await nextPress()
    w.tap('square')
    await settle()
    await nextPress()
    w.tap('square') // "still sending": this one stays in the box
    await settle()
    check.open()
    await settle()
    const s = await w.state()
    assert.ok(!/in the box/.test(s.notice ?? '') || s.draft.includes('primera parte'), `notice: "${s.notice}", box: "${s.draft}"`)
  })
})

test('send: erasing the box by hand brings the message that waits behind it', async () => {
  const sending = gate()
  const cli = (args: string[]) => (args[0] === 'orchestration' && args[1] === 'send' ? sending.wait.then(() => refused('runtime_error')) : undefined)
  await withWalkie({ cli }, async (w) => {
    await w.worker.request('draft.set', { text: 'Regá el limonero', revision: 1 })
    w.tap('cross')
    await settle()
    await w.worker.request('draft.set', { text: 'Otra cosa', revision: 2 })
    sending.open()
    await settle()
    assert.equal((await w.state()).draftsWaiting, 1)
    await w.worker.request('draft.set', { text: '', revision: 3 })
    await settle()
    const s = await w.state()
    assert.equal(s.draft, 'Regá el limonero', `empty box with "${s.draftsWaiting} more not sent"`)
  })
})

test('words: a question on screen and Square: the answer is said, and the words that lost theirs wait and come back', async () => {
  await withWalkie({ items: [question('q1')], transcript: 'Vieja' }, async (w) => {
    await w.show()
    w.tap('square')
    await settle()
    w.world.items = [question('q2')]
    await nextPress()
    w.tap('square')
    await settle()
    await sleep(650)
    await w.show()
    w.world.transcript = 'Nueva'
    w.tap('square')
    await nextPress()
    w.tap('square')
    await settle()
    assert.deepEqual(w.sent().map((c) => after(c, '--chat')), ['chat-item'])
    const s = await w.state()
    assert.deepEqual([s.draft, s.draftFor?.lost], ['Vieja', 'question'])
  })
})

test('words: switching bot and back takes the permission away: the next Cross tells again', async () => {
  await withWalkie({ items: [question('q1')], transcript: 'Vieja' }, async (w) => {
    await w.show()
    w.tap('square')
    await settle()
    w.world.items = []
    await nextPress()
    w.tap('square')
    await settle()
    w.tap('r1')
    await nextPress()
    w.tap('l1')
    await noticeRead()
    await w.show()
    w.tap('cross')
    await settle()
    assert.equal(w.sent().length, 0)
    await noticeRead()
    await w.show()
    w.tap('cross')
    await settle()
    assert.equal(w.sent().length, 1)
  })
})

for (const button of ['cross', 'circle'] as const) {
  test(`send: a double ${button} does not act on the message that just came back behind the first one`, async () => {
    const storage = { selected: 'Orion', draft: 'Uno', draftFor: { box: { text: 'Uno', aim: { bot: 'Orion', chat: null, ask: null } }, waiting: [{ text: 'Dos', aim: { bot: 'Atlas', chat: null, ask: null } }], out: null } }
    await withWalkie({ storage }, async (w) => {
      await w.show()
      w.tap(button)
      await nextPress()
      w.tap(button)
      await settle()
      assert.equal((await w.state()).draft, 'Dos')
      assert.equal(w.sent().length, button === 'cross' ? 1 : 0)
      await sleep(350)
      w.tap(button)
      await settle()
      assert.equal((await w.state()).draft, '')
    })
  })
}

test('send: killed in the middle of a send, it says the message may have arrived and sends it under the same id', async () => {
  const ids: (string | null)[] = []
  let storage: Record<string, unknown> = {}
  const cli = (hang: boolean) => (args: string[]) => {
    if (args[0] !== 'orchestration' || args[1] !== 'send') return undefined
    ids.push(after(args, '--retry-request'))
    return hang ? new Promise<RunResult>(() => {}) : undefined
  }
  await withWalkie({ cli: cli(true) }, async (w) => {
    await w.worker.request('draft.set', { text: 'Regá el limonero', revision: 1 })
    w.tap('cross')
    await settle()
    storage = structuredClone(w.host.data().storage)
  })
  await withWalkie({ cli: cli(false), storage }, async (w) => {
    await w.show()
    const s = await w.state()
    assert.equal(s.draft, 'Regá el limonero')
    assert.match(s.notice ?? '', /may have arrived/)
    w.tap('cross')
    await settle()
    assert.equal(ids.length, 2)
    assert.equal(ids[0], ids[1])
  })
})

test('send: typed over a message that had just come back, without having seen it, it keeps both', async () => {
  const storage = { selected: 'Orion', draft: 'Uno', draftFor: { box: { text: 'Uno', aim: { bot: 'Orion', chat: null, ask: null } }, waiting: [{ text: 'Dos', aim: { bot: 'Orion', chat: null, ask: null } }], out: null } }
  await withWalkie({ storage }, async (w) => {
    await w.worker.request('draft.set', { text: '', revision: 5 })
    await w.worker.request('draft.set', { text: 'T', revision: 6 })
    const s = await w.state()
    assert.deepEqual([s.draft, s.draftsWaiting], ['T', 1])
  })
})

test('send: Square after a message that may have arrived does not send that message a second time', async () => {
  const orca = sends((n) => (n === 1 ? refused('timeout') : undefined))
  await withWalkie({ cli: orca.cli, transcript: 'Reiniciá el servidor' }, async (w) => {
    await w.show()
    w.tap('square')
    await settle()
    await nextPress()
    w.tap('square') // Orca is slow: the message got there, the CLI timed out
    await settle()
    assert.equal(orca.list.length, 1)
    w.world.transcript = 'Y después regá las plantas' // the next thing to say
    await nextPress()
    await w.show()
    w.tap('square')
    await settle()
    await nextPress()
    w.tap('square')
    await settle()
    const again = orca.list.slice(1).filter((s) => s.body.includes('Reiniciá el servidor') && s.id !== orca.list[0].id)
    assert.equal(again.length, 0, `sent again as another message: ${again[0]?.body.split('\n').at(-1)}`)
  })
})

test('words: text typed in the panel while a dictated message goes out is for what is on screen', async () => {
  const going = gate()
  const orca = sends((n) => (n === 1 ? going.wait.then(() => ok({ messageId: 'msg_1' })) : undefined))
  await withWalkie({ cli: orca.cli }, async (w) => {
    await w.show()
    w.tap('square')
    await settle()
    await nextPress()
    w.tap('square') // to Orion; Orca is slow
    await settle()
    await w.worker.request('bot.select', { name: 'Atlas' })
    await w.show()
    await w.worker.request('draft.set', { text: 'Pagá la luz', revision: (await w.state()).revision + 1 })
    going.open()
    await settle()
    await nextPress()
    await w.show()
    w.tap('cross')
    await settle()
    assert.equal(orca.list[1]?.to, 'bot:Atlas', `typed with Atlas on screen, sent to ${orca.list[1]?.to}`)
  })
})

/** A bot of a server that goes away: what is sent there fails. */
const serverDown = () => {
  const nova = { name: 'Nova', id: 'b-nova', specialty: 'Servers', server: { name: 'Studio', on: 'studio' } }
  const orca = sends()
  return {
    orca,
    cli: (args: string[], options: RunOptions) => {
      if (args[0] === 'bot' && args[1] === 'list') return ok({ bots: [{ name: 'Orion', specialty: 'Design' }, nova], unreachable: [] })
      if (args[0] === 'orchestration' && args[1] === 'send' && args.includes('--on')) return refused('remote_runtime_unavailable')
      return orca.cli(args, options)
    }
  }
}
/** Says something to Nova while its server is away, then goes to Orion. */
const stuckForNova = async (w: Parameters<Parameters<typeof withWalkie>[1]>[0]) => {
  await w.worker.request('bot.select', { name: 'Nova@studio' })
  await w.show()
  w.tap('square')
  await settle()
  await nextPress()
  w.tap('square')
  await settle()
  await w.worker.request('bot.select', { name: 'Orion' })
  await sleep(700)
  await w.show()
}

test('words: with a server away, its unsent message does not stop a Cross from answering another bot', async () => {
  const down = serverDown()
  await withWalkie({ cli: down.cli, items: [question('q1')] }, async (w) => {
    await stuckForNova(w)
    assert.equal((await w.state()).ask?.eventId, 'q1', 'Orion’s question is on screen')
    w.tap('cross')
    await settle()
    assert.deepEqual(down.orca.list.map((s) => s.to), ['bot:Orion'], `nothing was answered; the screen says: ${(await w.state()).detail} / ${(await w.state()).notice}`)
  })
})

test('words: with a server away, its unsent message does not stop talking to another bot', async () => {
  const down = serverDown()
  await withWalkie({ cli: down.cli }, async (w) => {
    await stuckForNova(w)
    w.world.transcript = 'Cambiá el color del botón'
    w.tap('square')
    await settle()
    await nextPress()
    w.tap('square')
    await settle()
    assert.deepEqual(down.orca.list.map((s) => s.to), ['bot:Orion'], `could not talk to Orion: ${(await w.state()).notice}`)
  })
})

test('send: Send right after a message came back does not claim something is still being sent', async () => {
  const orca = sends((n) => (n === 1 ? refused('runtime_error') : undefined))
  await withWalkie({ cli: orca.cli }, async (w) => {
    await w.show()
    await w.worker.request('draft.set', { text: 'Regá el limonero', revision: 1 })
    w.tap('cross')
    await settle()
    const s = await w.state()
    const r = (await w.worker.request('send', { text: s.draft, revision: s.revision, eventId: null })) as { outcome: string }
    assert.notEqual(r.outcome, 'busy', 'nothing is going out, and the panel shows "Still sending"')
  })
})

test('words: with a server away, its unsent message is named on another bot and comes back with its own', async () => {
  const down = serverDown()
  await withWalkie({ cli: down.cli }, async (w) => {
    await stuckForNova(w)
    const away = await w.state()
    assert.deepEqual([away.draft, away.draftsWaitingFor], ['', ['Nova']])
    await w.worker.request('bot.select', { name: 'Nova@studio' })
    const back = await w.state()
    assert.deepEqual([back.draft, back.draftFor?.bot, back.draftsWaiting], ['Hola, ¿cómo va todo?', 'Nova', 0])
  })
})
