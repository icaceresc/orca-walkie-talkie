// A message goes straight to a chat and its answer is what the bot writes there: no message is lost,
// doubled, sent to another chat or given the answer of another turn. The chats answer as Orca's do.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { RunOptions, RunResult } from '../../src/bots.ts'
import { FakeChats } from '../unit/chats.ts'
import { after, bodyOf, isSend, ok, refused, settle, sleep, withWalkie } from './harness.ts'

type Walkie = Parameters<Parameters<typeof withWalkie>[1]>[0]
const ORION = 'home-Orion'
/** Sends `text` from the panel to the bot on screen. */
const write = async (w: Walkie, text: string) => {
  const { revision } = await w.state()
  const r = (await w.worker.request('send', { text, revision: revision + 1, eventId: null })) as { outcome: string }
  await settle()
  return r.outcome
}
/** Pauses between looks end at once. */
const quick = { sleep: () => sleep(1) }
const answers = (w: Walkie) => w.spoken
/** Orca, or a bot's server, stops answering about chats: the waits under way are cut. */
const cuttable = (chats: FakeChats, code: string) => {
  let away = false
  const cuts: (() => void)[] = []
  return {
    down: () => {
      away = true
      for (const cut of cuts.splice(0)) cut()
    },
    up: () => void (away = false),
    cli: (args: string[], options: RunOptions) => {
      if (args[0] !== 'agent') return undefined
      if (away) return refused(code)
      return args[1] === 'wait' ? Promise.race([chats.run(args, options) as Promise<RunResult>, new Promise<RunResult>((r) => cuts.push(() => r(refused(code))))]) : undefined
    }
  }
}

test('chat: two messages in a row to the same chat each get their own answer, also when they say the same', async () => {
  for (const second of ['Y las rosas', 'Regá el limonero']) {
    await withWalkie(quick, async (w) => {
      assert.equal(await write(w, 'Regá el limonero'), 'sent')
      assert.equal(await write(w, second), 'sent')
      w.chats.say(ORION, 'Limonero regado.')
      await settle()
      assert.deepEqual(answers(w), ['Limonero regado.'])
      assert.equal((await w.state()).status, 'waiting', 'the second one is still waited for')
      w.chats.say(ORION, 'Rosas regadas.')
      await settle()
      assert.deepEqual(answers(w), ['Limonero regado.', 'Rosas regadas.'])
      const s = await w.state()
      assert.deepEqual([s.answer?.text, s.waitingFor, w.sent().length], ['Rosas regadas.', [], 2])
    })
  }
})

test('chat: two messages whose ends are only seen later, in any order, are told in theirs', async () => {
  const chats = new FakeChats()
  const line = cuttable(chats, 'runtime_unavailable')
  await withWalkie({ cli: line.cli, chats, sleep: () => sleep(15) }, async (w) => {
    await write(w, 'Uno')
    await write(w, 'Dos')
    line.down() // Orca restarts
    await settle()
    w.chats.say(ORION, 'Respuesta uno.')
    w.chats.say(ORION, 'Respuesta dos.')
    line.up()
    await sleep(80)
    assert.deepEqual(answers(w), ['Respuesta uno.', 'Respuesta dos.'])
    assert.equal((await w.state()).answer?.text, 'Respuesta dos.')
  })
})

test('chat: the person writes by hand in that chat while an answer is awaited: each answer stays with its message', async () => {
  // Behind the turn: what answers it is not the answer of the message sent from here.
  await withWalkie(quick, async (w) => {
    await write(w, '¿Qué hora es?')
    w.chats.type(ORION, 'Mandá el informe')
    w.chats.say(ORION, 'Las tres.')
    w.chats.say(ORION, 'Informe enviado.')
    await settle()
    assert.deepEqual([answers(w), (await w.state()).answer?.text], [['Las tres.'], 'Informe enviado.'], 'it reads its answer, and the chat shows how it ends')
  })
  // Before it: the one sent from here waits in the queue and does not take the other's answer.
  await withWalkie(quick, async (w) => {
    w.chats.type(ORION, 'Mandá el informe')
    await write(w, '¿Qué hora es?')
    w.chats.say(ORION, 'Informe enviado.')
    await settle()
    assert.deepEqual(answers(w), [])
    w.chats.say(ORION, 'Las tres.')
    await settle()
    assert.deepEqual(answers(w), ['Las tres.'])
  })
  // The turn ended with nothing written, and the next one is the person's.
  await withWalkie(quick, async (w) => {
    await write(w, '¿Qué hora es?')
    w.chats.type(ORION, 'Mandá el informe')
    w.chats.end(ORION, 'failure')
    await settle()
    w.chats.say(ORION, 'Informe enviado.')
    await settle()
    assert.match((await w.state()).notice ?? '', /finished without writing/)
    assert.equal((await w.state()).answer, null)
  })
})

test('chat: two messages answered in one shared turn: the answer is told once, and nothing is left waiting', async () => {
  await withWalkie(quick, async (w) => {
    await write(w, 'Regá el limonero')
    await write(w, 'Y las rosas')
    w.chats.join(ORION)
    w.chats.say(ORION, 'Regué las dos cosas.')
    await settle()
    assert.deepEqual(answers(w), ['Regué las dos cosas.'])
    assert.deepEqual([(await w.state()).answer?.text, (await w.state()).waitingFor, (await w.state()).notice], ['Regué las dos cosas.', [], null])
  })
  // Shared with one the person wrote by hand.
  await withWalkie(quick, async (w) => {
    w.chats.type(ORION, 'Mandá el informe')
    w.chats.partial(ORION, 'Lo mando.')
    await write(w, '¿Qué hora es?')
    w.chats.join(ORION)
    w.chats.say(ORION, 'Enviado, y son las tres.')
    await settle()
    assert.deepEqual(answers(w), ['Enviado, y son las tres.'])
  })
})

test('chat: the wait runs out and the turn is long: it goes on waiting, shows it, and the whole answer arrives', async () => {
  let waits = 0
  const cli = (args: string[]) => (args[1] === 'wait' && ++waits <= 3 ? { code: 2, stdout: JSON.stringify({ ok: true, result: { requestId: args[2], orcaSessionId: ORION, status: 'timed_out', stage: 'turn_running' } }), stderr: '' } : undefined)
  await withWalkie({ cli, ...quick }, async (w) => {
    await write(w, 'Revisá todo')
    // So much happens that the message itself is no longer in what Orca gives.
    w.chats.partial(ORION, 'Empiezo.')
    for (let i = 0; i < 150; i++) w.chats.entries[ORION].push({ kind: 'tool', name: 'Bash', state: 'completed' })
    await settle()
    assert.deepEqual([waits, (await w.state()).status, answers(w)], [4, 'waiting', []])
    w.chats.say(ORION, 'Primera parte.', '**Listo**: todo `bien`.')
    await settle()
    assert.equal((await w.state()).answer?.text, '**Listo**: todo `bien`.', 'the last text, as in the chat')
    assert.deepEqual(answers(w), ['Listo: todo bien.'], 'only the last text is read')
  })
})

test('chat: with the message out of sight after a long turn, the next one in the queue does not lose or take its answer', async () => {
  await withWalkie(quick, async (w) => {
    await write(w, 'Revisá todo')
    for (let i = 0; i < 150; i++) w.chats.entries[ORION].push({ kind: 'tool', name: 'Bash', state: 'completed' })
    await write(w, 'Y apagá la luz')
    w.chats.say(ORION, 'Todo bien.')
    await settle()
    w.chats.say(ORION, 'Luz apagada.')
    await settle()
    assert.deepEqual(answers(w), ['Todo bien.', 'Luz apagada.'])
  })
})

for (const arrived of [true, false]) {
  test(`chat: a send cut with no request id that ${arrived ? 'arrived is waited for and never goes out again' : 'did not arrive goes out with one Cross, once'}`, async () => {
    let cut = true
    const chats = new FakeChats()
    const cli = (args: string[], options: RunOptions) => {
      if (!isSend(args) || !cut) return undefined
      cut = false
      if (arrived) chats.accept(ORION, bodyOf(args, options))
      return refused('timeout')
    }
    await withWalkie({ cli, chats, ...quick }, async (w) => {
      chats.entries[ORION] = [{ kind: 'message', role: 'user', text: 'Regá el limonero' }, { kind: 'message', role: 'assistant', text: 'Regado ayer.' }]
      await w.show()
      await write(w, 'Regá el limonero') // the same as an older one, which is not it
      assert.equal((await w.state()).draft, arrived ? '' : 'Regá el limonero')
      await sleep(620)
      w.tap('cross')
      await settle()
      assert.equal(w.sent().length, arrived ? 1 : 2)
      assert.equal(chats.receipts.size, 1, 'it is in the chat once')
      chats.say(ORION, 'Regado hoy.')
      await settle()
      assert.deepEqual(answers(w), ['Regado hoy.'])
    })
  })
}

test('chat: a send that may be in the queue behind a turn is not offered again until Orca shows it', async () => {
  const chats = new FakeChats()
  let cut = true
  const cli = (args: string[], options: RunOptions) => {
    if (!isSend(args) || !cut) return undefined
    cut = false
    chats.accept(ORION, bodyOf(args, options))
    return refused('timeout')
  }
  await withWalkie({ cli, chats, ...quick, holdTimersFrom: 10_000 }, async (w) => {
    await w.show()
    chats.type(ORION, 'Mandá el informe')
    await write(w, 'Regá el limonero')
    await sleep(620)
    w.tap('cross')
    await settle()
    assert.deepEqual([w.sent().length, (await w.state()).draft], [1, 'Regá el limonero'])
    assert.match((await w.state()).detail, /cannot tell whether that message reached/)
    chats.say(ORION, 'Informe enviado.')
    w.fireTimers(20_000)
    await settle()
    assert.deepEqual([(await w.state()).draft, w.sent().length], ['', 1])
    chats.say(ORION, 'Regado.')
    await settle()
    assert.deepEqual(answers(w), ['Regado.'])
  })
})

test('chat: Send in the panel while a doubtful message is found in its chat does not send it again', async () => {
  const chats = new FakeChats()
  let cut = true
  let reading: ((r: RunResult | undefined) => void) | null = null
  let hold = false
  const cli = (args: string[], options: RunOptions) => {
    if (isSend(args) && cut) {
      cut = false
      chats.accept(ORION, bodyOf(args, options))
      return refused('timeout')
    }
    if (args[1] === 'read' && !cut && chats.receipts.size && !hold) return refused('timeout')
    if (args[1] === 'read' && hold && !reading) return new Promise<RunResult>((r) => (reading = r as never))
    return undefined
  }
  await withWalkie({ cli, chats, ...quick, holdTimersFrom: 10_000 }, async (w) => {
    await w.show()
    await write(w, 'Regá el limonero')
    const s = await w.state()
    assert.equal(s.draft, 'Regá el limonero')
    await sleep(620)
    hold = true
    w.fireTimers(20_000)
    await settle()
    assert.ok(reading, 'it is being looked for')
    const pressed = w.worker.request('send', { text: s.draft, revision: s.revision, eventId: null })
    await settle()
    reading!(ok(chats.read(ORION, 100)))
    await pressed
    await settle()
    assert.deepEqual([w.sent().length, chats.receipts.size, (await w.state()).draft], [1, 1, ''])
  })
})

test('chat: words changed while Orca is asked about the first version are another message and stay', async () => {
  const chats = new FakeChats()
  let n = 0
  let replay!: (r: RunResult | undefined) => void
  const cli = (args: string[], options: RunOptions) => {
    if (!isSend(args)) return undefined
    if (++n === 1) return { code: 1, stdout: JSON.stringify({ ok: false, error: { code: 'runtime_timeout', message: 'slow', data: { orchestrationRequestId: chats.accept(ORION, bodyOf(args, options)) } } }), stderr: '' }
    if (n === 2) return refused('runtime_timeout')
    return n === 3 ? new Promise<RunResult>((r) => (replay = r as never)) : undefined
  }
  const blind = (args: string[], options: RunOptions) => cli(args, options) ?? (args[1] === 'read' && n && n < 3 ? refused('timeout') : undefined)
  await withWalkie({ cli: blind, chats, ...quick, holdTimersFrom: 10_000 }, async (w) => {
    await write(w, 'Regá el limonero')
    w.fireTimers(20_000)
    await settle()
    assert.equal(n, 3)
    const { revision } = await w.state()
    await w.worker.request('draft.set', { text: 'Regá el limonero y las rosas', revision: revision + 1 })
    replay(undefined)
    await settle()
    assert.equal((await w.state()).draft, 'Regá el limonero y las rosas')
    assert.equal(chats.receipts.size, 1)
  })
})

test('chat: the chat was replaced, or the message was taken out of its queue by hand: it is said, and no other answer is taken for it', async () => {
  for (const gone of [{ status: 'fenced', reason: 'context_replaced' }, { status: 'unproven', reason: 'removed' }, { status: 'unproven', reason: 'edited' }] as const) {
    await withWalkie(quick, async (w) => {
      for (let i = 0; i < 60; i++) w.chats.entries[ORION] = [...(w.chats.entries[ORION] ?? []), { kind: 'message', role: 'user', text: `vieja ${i}` }, { kind: 'message', role: 'assistant', text: `respuesta vieja ${i}` }]
      w.chats.type(ORION, 'Mandá el informe')
      await write(w, '¿Qué hora es?')
      w.chats.lose(ORION, gone)
      await settle()
      w.chats.say(ORION, 'Informe enviado.')
      await settle()
      const s = await w.state()
      assert.match(s.notice ?? '', /can no longer follow that message to Orion/)
      assert.deepEqual([answers(w), s.answer, s.waitingFor], [[], null, []])
    })
  }
})

test('chat: the main chat was closed and another one took its place: the message goes to the new one, once', async () => {
  let closed = false
  const main = (id: string, over = {}) => ({ id, title: 'Home', lastActivityAt: 1, home: true, closed: false, ...over })
  const cli = (args: string[]) => {
    if (args[1] === 'chats') return ok({ chats: closed ? [main('home-Orion', { closed: true, home: false }), main('home-new')] : [main('home-Orion')] })
    return isSend(args) && args[2].endsWith(ORION) ? refused('agent_unavailable') : undefined
  }
  await withWalkie({ cli, ...quick }, async (w) => {
    await w.show()
    w.tap('square') // the chat is looked up now
    await settle()
    closed = true
    await sleep(340)
    w.tap('square')
    await settle()
    assert.equal((await w.state()).draft, 'Hola, ¿cómo va todo?', 'it could not go: the words stay')
    await sleep(620)
    w.tap('cross')
    await settle()
    assert.deepEqual(w.sent().map((a) => a[2]), [`orca_session_id:${ORION}`, 'orca_session_id:home-new'])
    assert.deepEqual([...w.chats.receipts.values()].map((r) => r.chat), ['home-new'])
  })
})

test('chat: a message refused before its turn comes back to the box', async () => {
  await withWalkie(quick, async (w) => {
    await write(w, 'Regá el limonero')
    w.chats.end(ORION, '', 'refused')
    await settle()
    const s = await w.state()
    assert.deepEqual([s.draft, s.draftFor?.bot, s.waitingFor], ['Regá el limonero', 'Orion', []])
  })
})

test('chat: a restart while waiting goes on with the same turn, and an answer written meanwhile arrives once', async () => {
  for (const meanwhile of [true, false]) {
    const chats = new FakeChats()
    let storage: Record<string, unknown> = {}
    await withWalkie({ chats, ...quick }, async (w) => {
      await write(w, 'Regá el limonero')
      storage = structuredClone(w.host.data().storage)
    })
    if (meanwhile) chats.say(ORION, 'Regado.')
    await withWalkie({ chats, storage, ...quick }, async (w) => {
      if (!meanwhile) {
        assert.equal((await w.state()).status, 'waiting')
        chats.say(ORION, 'Regado.')
      }
      await settle()
      assert.deepEqual([answers(w), w.sent().length, (await w.state()).answer?.text], [['Regado.'], 0, 'Regado.'])
      storage = structuredClone(w.host.data().storage)
    })
    await withWalkie({ chats, storage, ...quick }, async (w) => {
      await settle()
      assert.deepEqual([answers(w), (await w.state()).answer?.text], [[], 'Regado.'], 'it is not said again')
    })
  }
})

test('chat: the server of a bot drops while its answer is awaited: it comes when the server is back, and everything names that server', async () => {
  const nova = { name: 'Nova', id: 'b-nova', specialty: 'Servers', server: { name: 'Studio', on: 'studio' } }
  const chats = new FakeChats()
  const line = cuttable(chats, 'remote_runtime_unavailable')
  const cli = (args: string[], options: RunOptions) => (args[0] === 'bot' && args[1] === 'list' ? ok({ bots: [nova] }) : line.cli(args, options))
  await withWalkie({ cli, chats, sleep: () => sleep(10) }, async (w) => {
    assert.equal(await write(w, 'Reiniciá el servidor'), 'sent')
    line.down()
    await sleep(150)
    assert.equal((await w.state()).status, 'waiting')
    chats.say('home-b-nova', 'Reiniciado.')
    line.up()
    await sleep(60)
    assert.deepEqual([answers(w), w.sent().length], [['Reiniciado.'], 1])
    const direct = w.calls.filter((a) => a[0] === 'agent')
    assert.deepEqual([...new Set(direct.map((a) => after(a, '--environment')))], ['studio'])
  })
})

test('chat: the server is away when the message goes: the words stay, go once when it is back, and only there', async () => {
  const nova = { name: 'Nova', id: 'b-nova', specialty: 'Servers', server: { name: 'Studio', on: 'studio' } }
  let down = true
  const cli = (args: string[]) => {
    if (args[0] === 'bot' && args[1] === 'list') return ok({ bots: [nova] })
    return args.includes('studio') && down ? refused('remote_runtime_unavailable') : undefined
  }
  await withWalkie({ cli, ...quick }, async (w) => {
    await w.show()
    assert.equal(await write(w, 'Reiniciá el servidor'), 'failed')
    assert.equal((await w.state()).draft, 'Reiniciá el servidor')
    down = false
    await sleep(620)
    w.tap('cross')
    await settle()
    assert.deepEqual([...w.chats.receipts.values()].map((r) => [r.chat, r.text]), [['home-b-nova', 'Reiniciá el servidor']])
  })
})

test('chat: two bots at once: each answer is of its bot, in whatever order they end', async () => {
  await withWalkie(quick, async (w) => {
    await write(w, 'Regá el limonero')
    await w.worker.request('bot.select', { name: 'Atlas' })
    await write(w, 'Pagá la luz')
    w.chats.say('home-Atlas', 'Pagada.')
    w.chats.say(ORION, 'Regado.')
    await settle()
    assert.equal((await w.state()).answer?.text, 'Pagada.')
    assert.deepEqual(answers(w).slice(-2), ['Pagada.', 'Orion: Regado.'])
    await w.worker.request('bot.select', { name: 'Orion' })
    assert.equal((await w.state()).answer?.text, 'Regado.')
    assert.deepEqual([...w.chats.receipts.values()].map((r) => [r.chat, r.text]), [[ORION, 'Regá el limonero'], ['home-Atlas', 'Pagá la luz']])
  })
})

test('chat: a bot that ends with NO_REPLY or with nothing: it is said, and the last answer stays', async () => {
  for (const end of [(c: FakeChats) => c.say(ORION, 'NO_REPLY'), (c: FakeChats) => c.end(ORION, 'failure')]) {
    await withWalkie(quick, async (w) => {
      await write(w, 'Regá el limonero')
      w.chats.say(ORION, 'Regado.')
      await settle()
      await write(w, 'Gracias')
      end(w.chats)
      await settle()
      const s = await w.state()
      assert.match(s.notice ?? '', /Orion finished without writing you an answer/)
      assert.deepEqual([s.answer?.text, s.waitingFor], ['Regado.', []])
    })
  }
})

test('chat: a bot with no chat yet is mailed; if that is not confirmed, the retry goes the same way and not also to the chat it opened', async () => {
  let chat = false
  let n = 0
  const cli = (args: string[]) => {
    if (args[1] === 'chats') return ok({ chats: chat ? [{ id: ORION, title: 'Home', lastActivityAt: 1, home: true, closed: false }] : [] })
    if (args[0] !== 'orchestration' || args[1] !== 'send') return undefined
    chat = true
    return ++n === 1 ? refused('timeout') : undefined
  }
  await withWalkie({ cli, ...quick }, async (w) => {
    await w.show()
    await write(w, 'Hola')
    await sleep(620)
    w.tap('cross')
    await settle()
    const ids = w.sent().map((a) => after(a, '--retry-request'))
    assert.deepEqual([w.sent().map((a) => a[0]), ids[0] === ids[1]], [['orchestration', 'orchestration'], true])
    assert.equal((await w.state()).draft, '')
  })
})

test('chat: while a doubtful message is looked for on a server that does not answer, the other bots are talked to, and what is deleted meanwhile does not go', async () => {
  const nova = { name: 'Nova', id: 'b-nova', specialty: 'Servers', server: { name: 'Studio', on: 'studio' } }
  const chats = new FakeChats()
  const reads: ((r: RunResult) => void)[] = []
  let sentOnce = false
  const cli = (args: string[], options: RunOptions) => {
    if (args[0] === 'bot' && args[1] === 'list') return ok({ bots: [{ name: 'Orion', specialty: 'Design' }, nova] })
    if (!args.includes('studio') || args[0] !== 'agent') return undefined
    if (args[1] === 'send') {
      sentOnce = true
      chats.accept('home-b-nova', bodyOf(args, options))
      return refused('timeout')
    }
    if (args[1] !== 'read' || !sentOnce) return undefined
    return reads.length ? new Promise<RunResult>((r) => reads.push(r)) : (reads.push(() => {}), refused('timeout'))
  }
  await withWalkie({ cli, chats, ...quick, holdTimersFrom: 10_000 }, async (w) => {
    await w.worker.request('bot.select', { name: 'Nova@studio' })
    await write(w, 'Reiniciá el servidor')
    const doubt = await w.state()
    assert.equal(doubt.draft, 'Reiniciá el servidor')
    await sleep(620)
    w.fireTimers(20_000) // it is looked for again, and the server does not answer
    await settle()
    assert.ok(reads.length >= 2)
    // Send on it waits for that; deleted meanwhile, nothing goes.
    const pressed = w.worker.request('send', { text: doubt.draft, revision: doubt.revision, eventId: null })
    await settle()
    await w.worker.request('draft.set', { text: '', revision: doubt.revision + 1 })
    await w.worker.request('bot.select', { name: 'Orion' })
    assert.equal(await write(w, 'Regá el limonero'), 'sent')
    for (const read of reads) read(refused('timeout'))
    assert.equal(((await pressed) as { outcome: string }).outcome, 'changed')
    await settle()
    assert.deepEqual([...chats.receipts.values()].map((r) => r.text), ['Reiniciá el servidor', 'Regá el limonero'])
  })
})
