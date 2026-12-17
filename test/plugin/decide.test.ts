// Saying no (hold Circle), stopping the agent (hold Options) and going through the questions.
import { assert, test } from 'orca/testing'
import type { FakeChats } from '../unit/chats.ts'
import { isSend, nextPress, question, refused, sends, settle, sleep, withWalkie } from './harness.ts'

const ok = (result: unknown) => ({ code: 0, stdout: JSON.stringify({ ok: true, result }), stderr: '' })
const HOLD = 680

// ---- 8: reject

test('8: holding Circle 0.6 s answers no to the question on screen, and feels different from accepting', async () => {
  await withWalkie({ items: [question('q1')] }, async (w) => {
    await w.show()
    w.down('circle')
    await sleep(500)
    assert.equal(w.sent().length, 0, 'not yet')
    await sleep(HOLD - 500)
    await settle()
    w.up('circle')
    assert.equal(w.sent().length, 1)
    assert.equal(w.sent()[0][w.sent()[0].indexOf('--chat') + 1], 'chat-item')
    assert.ok(w.feedback.includes('rejected') && !w.feedback.includes('accepted'), w.feedback.join())
    assert.deepEqual(w.worker.posts.find((p) => p.event === 'decided')?.payload, { what: 'rejected' })
    assert.equal((await w.state()).ask, null)
  })
})

test('8: what the bot reads is a plain no, in the language of the question', async () => {
  let body = ''
  await withWalkie({ items: [question('q1')], cli: (args, options) => (isSend(args) ? ((body = options.input ?? ''), undefined) : undefined) }, async (w) => {
    await w.show()
    w.down('circle')
    await sleep(HOLD)
    await settle()
    assert.match(body, /Sobre «¿Sigo con q1\?»: No, no lo hagas\./)
  })
})

test('8: a short Circle never rejects, not even twice; it silences or cancels', async () => {
  await withWalkie({ items: [question('q1')] }, async (w) => {
    await w.show()
    await w.worker.request('draft.set', { text: 'Un borrador', revision: 1 })
    w.down('circle')
    await sleep(300)
    w.up('circle')
    await sleep(HOLD)
    assert.equal(w.sent().length, 0)
    assert.equal((await w.state()).draft, '')
    w.tap('circle')
    await sleep(HOLD)
    assert.equal(w.sent().length, 0)
    assert.equal((await w.state()).ask?.eventId, 'q1')
  })
})

test('8: the F19 a key mapper sends for the same Circle does not cancel while it is held', async () => {
  for (const first of ['key', 'button'] as const) {
    await withWalkie({ items: [question('q1')] }, async (w) => {
      await w.show()
      await w.worker.request('draft.set', { text: 'Un borrador', revision: 1 })
      if (first === 'key') w.key('cancel')
      w.down('circle')
      if (first === 'button') w.key('cancel')
      await sleep(HOLD)
      await settle()
      w.up('circle')
      await sleep(310)
      assert.equal(w.sent().length, 1, `${first} first`)
      assert.equal((await w.state()).draft, 'Un borrador', 'the draft is not touched by a no')
    })
  }
})

test('8: holding Circle rejects nothing when the question is not in view, changed meanwhile, or a recording is on', async () => {
  await withWalkie({ items: [question('q1')] }, async (w) => {
    w.down('circle')
    await sleep(HOLD)
    w.up('circle')
    assert.equal(w.sent().length, 0, 'panel closed')
    await w.show()
    await sleep(310)
    w.down('circle')
    w.world.items = [question('q2')]
    await w.worker.request('bot.select', { name: 'Orion' })
    await sleep(HOLD)
    w.up('circle')
    assert.equal(w.sent().length, 0, 'another question took its place')
    await sleep(310)
    w.tap('square')
    await settle()
    w.down('circle')
    await sleep(HOLD)
    w.up('circle')
    assert.equal(w.sent().length, 0, 'it discarded the recording')
    assert.equal(await w.listening(), false)
  })
})

// ---- 9: stop

const chats = ok({ chats: [{ id: 'home-1', title: 'Home', home: true }, { id: 'chat-2', title: 'Trip' }] })
const agent = (kind: string, state: string, more = {}) => ok({ orcaSessionId: 'home-1', kind, places: [{ kind, state, ...more }] })

test('9: the agent of a chat is asked to stop, and it only says stopped once Orca shows it', async () => {
  let state = 'working'
  const cli = (args: string[]) => (args[1] === 'chats' ? chats : args[0] === 'agent' && args[1] === 'show' ? agent('chat', state) : undefined)
  await withWalkie({ cli, holdTimersFrom: 60_000, sleep: () => sleep(20) }, async (w) => {
    await w.show()
    const asks = () => w.calls.filter((c) => c[0] === 'agent' && c[1] === 'send')
    w.down('options')
    await sleep(HOLD)
    await settle()
    w.up('options')
    assert.deepEqual(asks(), [['agent', 'send', 'orca_session_id:home-1', 'Please stop what you are doing now and wait for my next message.', '--now', '--json']])
    assert.match((await w.state()).notice ?? '', /I asked Orion to stop/)
    assert.ok(w.feedback.includes('asked') && !w.feedback.includes('stopped'), w.feedback.join())
    assert.equal(w.sent().length, 0, 'nothing is mailed to the bot')
    // Held again while it is still at it: it was already asked.
    w.down('options')
    await sleep(HOLD)
    w.up('options')
    assert.equal(asks().length, 1)
    assert.ok(!w.feedback.includes('stopped'))
    state = 'done'
    await sleep(60)
    assert.match((await w.state()).notice ?? '', /^Orion stopped\.$/)
    assert.ok(w.feedback.includes('stopped'))
  })
})

test('9: a chat agent that goes on working after being asked is never reported as stopped', async () => {
  const cli = (args: string[]) => (args[1] === 'chats' ? chats : args[0] === 'agent' && args[1] === 'show' ? agent('chat', 'working') : undefined)
  await withWalkie({ cli, sleep: async () => {} }, async (w) => {
    await w.show()
    w.down('options')
    await sleep(HOLD + 60)
    w.up('options')
    assert.match((await w.state()).notice ?? '', /Orca shows it is still working/)
    assert.ok(!w.feedback.includes('stopped'))
  })
})

test('9: it asks in the language of the chat, on the server of the bot, in the chat that is picked', async () => {
  const nova = { name: 'Nova', id: 'b-nova', specialty: 'Ayuda con las plantas del jardín', server: { name: 'Studio', on: 'studio' } }
  const cli = (args: string[]) => (args[1] === 'chats' ? ok({ chats: [{ id: 'n-home', title: 'Home', home: true }, { id: 'n-2', title: 'Las rosas del jardín' }] }) : args[0] === 'agent' && args[1] === 'show' ? agent('chat', 'working') : undefined)
  await withWalkie({ bots: [nova], cli }, async (w) => {
    w.chats.type('n-2', 'Regá las rosas')
    await w.show()
    w.tap('r2')
    await settle()
    w.down('options')
    await sleep(HOLD)
    await settle()
    w.up('options')
    const asked = w.calls.find((c) => c[0] === 'agent' && c[1] === 'send')
    assert.equal(asked?.[2], 'orca_session_id:n-2')
    assert.match(asked?.[3] ?? '', /frená lo que estás haciendo/)
    assert.deepEqual(asked?.slice(4, 7), ['--now', '--environment', 'studio'])
  })
})

test('9: the language to ask in is that of the last thing the person said in the chat, whatever the bot or other agents write there; else the interface language', async () => {
  const cli = (args: string[]) => (args[1] === 'chats' ? chats : args[0] === 'agent' && args[1] === 'show' ? agent('chat', 'working') : undefined)
  const ask = async (fill: (chats: FakeChats) => void, locale = 'en-US') => {
    let text = ''
    await withWalkie({ cli }, async (w) => {
      await w.worker.request('ui.locale', { locale })
      fill(w.chats)
      await w.show()
      w.down('options')
      await sleep(HOLD)
      await settle()
      w.up('options')
      text = w.calls.find((c) => c[0] === 'agent' && c[1] === 'send')?.[3] ?? ''
    })
    return /frená lo que/.test(text) ? 'es' : /Please stop/.test(text) ? 'en' : text
  }
  const mail = '──── From: TERM_1\nThis is the report that you asked for.'
  assert.equal(await ask((c) => { c.type('home-1', 'Contá las sillas de la casa'); c.partial('home-1', 'These are the chairs of the house.') }), 'es', 'the bot wrote in English')
  assert.equal(await ask((c) => { c.type('home-1', 'Contá las sillas de la casa'); for (const x of [mail, 'Please stop what you are doing now and wait for my next message.', 'ok']) c.type('home-1', x, true) }), 'es', 'mail, an earlier request to stop and an ok tell nothing')
  assert.equal(await ask((c) => { c.type('home-1', 'Contá las sillas de la casa'); c.type('home-1', 'Now count the tables of the house', true) }, 'es-AR'), 'en', 'the last thing said')
  assert.equal(await ask((c) => c.type('home-1', '1 2 3'), 'es-AR'), 'es', 'not known: the interface')
  assert.equal(await ask(() => {}), 'en')
})

test('9: an agent at rest is sent nothing', async () => {
  await withWalkie({ cli: (args) => (args[1] === 'chats' ? chats : args[0] === 'agent' && args[1] === 'show' ? agent('chat', 'done') : undefined) }, async (w) => {
    await w.show()
    w.down('options')
    await sleep(HOLD)
    await settle()
    w.up('options')
    assert.ok(!w.calls.some((c) => c[0] === 'agent' && c[1] === 'send'))
    assert.match((await w.state()).notice ?? '', /is not working/)
  })
})

test('9: an agent in a terminal is interrupted, and it only says stopped once Orca shows it stopped', async () => {
  for (const stops of [true, false]) {
    let interrupted = false
    await withWalkie(
      {
        cli: (args) => {
          if (args[1] === 'chats') return chats
          if (args.includes('--interrupt')) return (interrupted = true), ok({})
          if (args[1] === 'show') return agent('terminal', interrupted && stops ? 'done' : 'working', { terminalHandle: 'term_9' })
        }
      },
      async (w) => {
        await w.show()
        w.down('options')
        await sleep(HOLD)
        await sleep(stops ? 100 : 3_200)
        const call = w.calls.find((c) => c.includes('--interrupt'))!
        assert.deepEqual(call.slice(0, 5), ['terminal', 'send', '--terminal', 'term_9', '--interrupt'])
        assert.match((await w.state()).notice ?? '', stops ? /Orion stopped/ : /still working/)
        assert.equal(w.feedback.includes('stopped'), stops)
      }
    )
  }
})

test('9: an agent that is not working, or cannot be asked about, is reported as that', async () => {
  for (const [answer, says] of [[agent('chat', 'done'), /not working/], [refused('timeout', 'too slow'), /Could not.*too slow/]] as const) {
    await withWalkie({ cli: (args) => (args[1] === 'chats' ? chats : args[1] === 'show' ? answer : undefined) }, async (w) => {
      await w.show()
      w.down('options')
      await sleep(HOLD)
      await settle()
      assert.match((await w.state()).notice ?? '', says)
    })
  }
})

test('9: a short Options, or Create + Options in any order, stops nothing', async () => {
  await withWalkie({}, async (w) => {
    await w.show()
    w.tap('options')
    await sleep(HOLD)
    w.down('create')
    w.down('options')
    await sleep(HOLD)
    w.up('options')
    w.up('create')
    w.down('options')
    await sleep(200)
    w.down('create')
    await sleep(100)
    w.up('create')
    await sleep(HOLD)
    w.up('options')
    assert.equal((await w.state()).notice, null)
    assert.ok(!w.calls.some((c) => c[0] === 'agent' && c[1] !== 'read'))
  })
})

// ---- 10: the next question

test('10: after an answer the next question shows at once, with its place among the pending ones', async () => {
  await withWalkie({ items: [question('q1'), question('q2'), question('q3')] }, async (w) => {
    await w.show()
    assert.deepEqual([(await w.state()).ask?.eventId, (await w.state()).ask?.pending], ['q1', 3])
    w.tap('cross')
    await settle()
    const ask = (await w.state()).ask
    assert.deepEqual([ask?.eventId, ask?.pending], ['q2', 2])
    // The thumb that answered the first does not answer the second.
    await sleep(310)
    w.tap('cross')
    await settle()
    assert.equal(w.sent().length, 1)
    await sleep(400)
    w.tap('cross')
    await settle()
    assert.equal(w.sent().length, 2)
    assert.equal((await w.state()).ask?.eventId, 'q3')
  })
})

test('10: a question asked while the last one was being answered shows without waiting for the next poll', async () => {
  await withWalkie({ items: [question('q1')] }, async (w) => {
    await w.show()
    let answered = false
    w.tap('cross')
    w.world.items = [question('q1')]
    await settle()
    answered = w.sent().length === 1
    assert.ok(answered)
    w.world.items = [question('q2')]
    const end = Date.now() + 3_000
    while ((await w.state()).ask?.eventId !== 'q2') {
      assert.ok(Date.now() < end, 'shown in under 3 s')
      await sleep(50)
    }
  })
})

test('9: Options held on a second chat of a bot, while the first is still watched, asks that one too', async () => {
  const cli = (args: string[]) =>
    args[1] === 'chats' ? ok({ chats: [{ id: 'c-home', title: 'Home', lastActivityAt: 5, home: true }, { id: 'c-garden', title: 'Jardín', lastActivityAt: 8 }] }) : args[0] === 'agent' && args[1] === 'show' ? ok({ orcaSessionId: 'x', kind: 'chat', places: [{ kind: 'chat', state: 'working' }] }) : undefined
  await withWalkie({ cli, sleep: () => sleep(50) }, async (w) => {
    const hold = async () => {
      await w.show()
      w.down('options')
      await sleep(700)
      w.up('options')
      await settle()
    }
    await hold()
    await w.show()
    w.tap('r2')
    await settle()
    assert.equal((await w.state()).chat?.title, 'Jardín')
    await hold()
    const targets = w.calls.filter((c) => c[0] === 'agent' && c[1] === 'send').map((c) => c[2])
    assert.deepEqual(targets, ['orca_session_id:c-home', 'orca_session_id:c-garden'], `the screen says: ${(await w.state()).notice}`)
  })
})

test('answer: after an answer fails, a Cross on another option does not send the option that was moved away from', async () => {
  const orca = sends((n) => (n === 1 ? refused('timeout') : undefined))
  await withWalkie({ items: [question('q1')], cli: orca.cli }, async (w) => {
    await w.show()
    w.tap('cross') // "Sí" is marked: Orca does not answer in time
    await settle()
    assert.equal(orca.list.length, 1)
    await w.show()
    w.tap('down') // the person thinks again and moves to "Más tarde"
    await settle()
    assert.equal((await w.state()).ask?.cursor, 1)
    assert.ok(w.spoken.some((s) => s.includes('Más tarde')), 'and hears it')
    await nextPress()
    await w.show()
    w.tap('cross')
    await settle()
    assert.match(orca.list[1]?.body ?? '', /Más tarde/, `on screen "Más tarde", sent: ${(orca.list[1]?.body ?? '').split('\n').at(-1)}`)
  })
})

test('answer: a second Cross an instant later does not accept the next part of the question', async () => {
  const part = (text: string) => ({ question: text, replies: [{ label: 'Sí', recommended: true }, { label: 'No' }] })
  const orca = sends()
  const items = [question('q1', { question: { eventId: 'q1', gist: '', decisions: [part('¿Guardo los cambios?'), part('¿Publico la página?')] } })]
  await withWalkie({ items, cli: orca.cli }, async (w) => {
    await w.show()
    w.tap('cross') // first part
    await settle()
    await sleep(320) // past the 300 ms echo window, short of the 600 a new question gets
    await w.show()
    w.tap('cross')
    await settle()
    assert.equal(orca.list.length, 0, `the second part went out unread: ${orca.list[0]?.body.split('\n').at(-1)}`)
  })
})
