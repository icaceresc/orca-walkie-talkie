// What a chat shows is the last text its bot wrote there, whole; and an answer to a question goes
// straight to the chat that asked it. Invented bots only.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { RunOptions, RunResult } from '../../src/bots.ts'
import { FakeChats, homeOf } from '../unit/chats.ts'
import { after, isSend, nextPress, ok, question, refused, settle, sleep, withWalkie, type Options } from './harness.ts'

type Walkie = Parameters<Parameters<typeof withWalkie>[1]>[0]
const ORION = 'home-Orion'
const GARDEN = 'garden'
const chat = (id: string, title: string, over = {}) => ({ id, title, lastActivityAt: 5, home: false, closed: false, ...over })
/** Orion has its main chat and, besides, `extra`. */
const withChats = (...extra: unknown[]) => (args: string[]) =>
  args[0] === 'bot' && args[1] === 'chats' ? ok({ chats: [homeOf(after(args, '--bot')!), ...(args.includes('Orion') ? extra : [])] }) : undefined
const both = { cli: withChats(chat(GARDEN, 'Garden')) }
const said = (entries: Record<string, string>) => {
  const chats = new FakeChats()
  for (const [id, text] of Object.entries(entries)) {
    chats.type(id, 'Something asked in Orca')
    chats.say(id, text)
  }
  return chats
}
const shown = async (w: Walkie) => (await w.state()).answer?.text ?? null
const write = async (w: Walkie, text: string) => {
  const { revision } = await w.state()
  await w.worker.request('send', { text, revision: revision + 1, eventId: null })
  await settle()
}
const mails = (w: Walkie) => w.calls.filter((c) => c[0] === 'orchestration' && c[1] === 'send')

// ---- 2: the answer is of each chat

test('latest: each bot and each chat shows its own last text, never spoken to from here', async () => {
  const chats = said({ [ORION]: 'The main one.', [GARDEN]: 'The garden one.', 'home-Atlas': 'The one of Atlas.' })
  await withWalkie({ ...both, chats }, async (w) => {
    await w.show()
    await settle()
    assert.equal(await shown(w), 'The main one.')
    w.tap('r2')
    await settle()
    assert.deepEqual([await shown(w), (await w.state()).chat?.title], ['The garden one.', 'Garden'])
    assert.deepEqual(w.spoken, ['Garden'], 'a change of chat says its title, not its text')
    await nextPress()
    w.tap('triangle')
    await settle()
    assert.deepEqual(w.spoken, ['Garden', 'The garden one.'])
    await nextPress()
    w.tap('r1')
    await settle()
    assert.equal(await shown(w), 'The one of Atlas.')
  })
})

test('latest: the text is whole and as written; NO_REPLY and tools do not count', async () => {
  const long = `# Report\n\n${'A line with **everything** in it.\n'.repeat(400)}The end.`
  const chats = said({ [ORION]: long })
  chats.entries[ORION].push({ kind: 'tool', name: 'Bash', state: 'completed' }, { kind: 'message', role: 'user', text: 'A note' }, { kind: 'message', role: 'assistant', text: 'NO_REPLY' }, { kind: 'tool', name: 'Read', state: 'completed' })
  await withWalkie({ chats }, async (w) => {
    await w.show()
    await settle()
    assert.equal(await shown(w), long)
  })
})

test('latest: what was said in Orca while the panel was closed is there when it opens, and what is said while it is open comes by itself', async () => {
  const chats = said({ [ORION]: 'Old.' })
  await withWalkie({ chats, holdTimersFrom: 10_000 }, async (w) => {
    await w.show()
    await settle()
    await w.show(false)
    chats.type(ORION, 'By hand')
    chats.say(ORION, 'New.')
    await w.show()
    await settle()
    assert.equal(await shown(w), 'New.')
    chats.say(ORION, 'Newer.')
    w.fireTimers(20_000)
    await settle()
    assert.deepEqual([await shown(w), w.spoken], ['Newer.', []], 'nothing is read aloud by itself')
  })
})

/** Reads that wait until they are let go; what each one gives is what the chat said when it was asked. */
const slowReads = (chats: FakeChats, next: (args: string[]) => RunResult | undefined) => {
  const gate = { on: false, held: [] as { chat: string; go: (r?: RunResult) => void }[] }
  const cli = (args: string[], options: RunOptions) => {
    if (!gate.on || args[0] !== 'agent' || args[1] !== 'read') return next(args)
    const now = chats.run(args, options) as RunResult
    return new Promise<RunResult>((r) => gate.held.push({ chat: args[2].slice(16), go: (other) => r(other ?? now) }))
  }
  return { gate, cli }
}

test('latest: while a chat is read it says so and shows nothing of another one, and a read that ends late changes nothing', async () => {
  const chats = said({ [ORION]: 'The main one.', [GARDEN]: 'The garden one.' })
  const { gate, cli } = slowReads(chats, both.cli)
  await withWalkie({ cli, chats }, async (w) => {
    await w.show()
    await settle()
    gate.on = true
    w.tap('r2')
    await settle()
    let s = await w.state()
    assert.deepEqual([s.chat?.title, s.reading, s.answer], ['Garden', true, null])
    assert.match(s.detail, /Reading the chat/)
    const first = gate.held.splice(0)
    assert.deepEqual(first.map((h) => h.chat), [GARDEN])
    // Away and back: it is asked again, and the first one ends last.
    await nextPress()
    w.tap('l2')
    await settle()
    chats.say(GARDEN, 'The garden now.')
    await nextPress()
    w.tap('r2')
    await settle()
    for (const h of gate.held.splice(0)) h.go()
    await settle()
    assert.equal(await shown(w), 'The garden now.')
    for (const h of first) h.go()
    await settle()
    s = await w.state()
    assert.deepEqual([s.answer?.text, s.reading], ['The garden now.', false])
  })
})

test('latest: an answer that arrives while its chat is being read is not replaced by that read', async () => {
  const chats = said({ [ORION]: 'Old.' })
  const { gate, cli } = slowReads(chats, both.cli)
  await withWalkie({ cli, chats }, async (w) => {
    await w.show()
    await write(w, 'And now?')
    gate.on = true
    await w.worker.request('bot.select', { name: 'Atlas' })
    await w.worker.request('bot.select', { name: 'Orion' })
    await settle()
    const old = gate.held.splice(0)
    assert.ok(old.length)
    gate.on = false
    chats.say(ORION, 'Fresh.')
    await settle()
    for (const h of old) h.go()
    await settle()
    const s = await w.state()
    assert.deepEqual([s.answer?.text, s.answer?.arrived], ['Fresh.', true])
  })
})

test('latest: an answer whose own read ends late is told, and what the chat said after it stays on screen', async () => {
  const chats = said({ [ORION]: 'Old.' })
  const { gate, cli } = slowReads(chats, both.cli)
  await withWalkie({ cli, chats }, async (w) => {
    await w.show()
    await write(w, 'And now?')
    gate.on = true
    chats.say(ORION, 'Six.')
    await settle()
    const late = gate.held.splice(0)
    assert.ok(late.length)
    gate.on = false
    chats.type(ORION, 'By hand')
    chats.say(ORION, 'Seven.')
    await w.show(false)
    await w.show()
    await settle()
    assert.equal(await shown(w), 'Seven.')
    for (const h of late) h.go()
    await settle()
    assert.deepEqual([await shown(w), w.spoken], ['Seven.', ['Six.']])
  })
})

test('latest: a chat that cannot be read says so, not what another one said, and Triangle reads it again', async () => {
  const chats = said({ [ORION]: 'The main one.', [GARDEN]: 'The garden one.' })
  const { gate, cli } = slowReads(chats, both.cli)
  await withWalkie({ cli, chats }, async (w) => {
    await w.show()
    await settle()
    gate.on = true
    w.tap('r2')
    await settle()
    for (const h of gate.held.splice(0)) h.go(refused('runtime_unavailable'))
    await settle()
    const s = await w.state()
    assert.deepEqual([s.answer, s.reading, s.unread], [null, false, true])
    gate.on = false
    await nextPress()
    w.tap('triangle')
    await settle()
    assert.equal(w.spoken.at(-1), 'The garden one.')
  })
})

test('latest: Triangle while a chat is being read reads it as soon as it is known; pressed again, it does not', async () => {
  for (const again of [false, true]) {
    const chats = said({ [ORION]: 'The main one.', [GARDEN]: 'The garden one.' })
    const { gate, cli } = slowReads(chats, both.cli)
    await withWalkie({ cli, chats }, async (w) => {
      await w.show()
      await settle()
      gate.on = true
      w.tap('r2')
      await nextPress()
      w.tap('triangle')
      await nextPress()
      if (again) w.tap('triangle')
      await settle()
      for (const h of gate.held.splice(0)) h.go()
      await settle()
      assert.equal(w.spoken.includes('The garden one.'), !again)
    })
  }
})

test('latest: an answer awaited from another chat still arrives, says which one it is from, and does not change what is on screen', async () => {
  const chats = said({ [ORION]: 'The main one.', [GARDEN]: 'The garden one.' })
  await withWalkie({ ...both, chats }, async (w) => {
    await w.show()
    await settle()
    w.tap('r2')
    await settle()
    await write(w, 'Water the roses')
    await nextPress()
    w.tap('l2')
    await settle()
    chats.say(GARDEN, 'Roses watered.')
    await settle()
    assert.equal(w.spoken.at(-1), 'Orion, Garden: Roses watered.')
    assert.equal(await shown(w), 'The main one.')
    await nextPress()
    w.tap('r2')
    await settle()
    assert.equal(await shown(w), 'Roses watered.')
  })
})

test('latest: with its last text further back than Orca gives, what was known stays; if nothing was, it says it could not be read', async () => {
  const chats = said({ [ORION]: 'The main one.' })
  const tools = () => {
    for (let i = 0; i < 150; i++) chats.entries[ORION].push({ kind: 'tool', name: 'Bash', state: 'completed' })
  }
  await withWalkie({ chats }, async (w) => {
    await w.show()
    await settle()
    tools()
    await w.show(false)
    await w.show()
    await settle()
    assert.equal(await shown(w), 'The main one.')
  })
  await withWalkie({ chats }, async (w) => {
    await w.show()
    await settle()
    assert.deepEqual([await shown(w), (await w.state()).unread], [null, true])
  })
})

// ---- 1: the answer to a question goes straight to its chat

const ASKED = 'chat-item'
const asks = (over: Options = {}): Options => ({ items: [question('q1')], cli: withChats(chat(ASKED, 'Harvest')), ...over })

test('question: its answer goes straight to the chat that asked, as a message, and the reply shown and read is what the bot writes there', async () => {
  await withWalkie(asks(), async (w) => {
    await w.show()
    await settle()
    await sleep(620)
    w.tap('cross')
    await settle()
    const [sent, ...more] = w.sent()
    assert.deepEqual([sent.slice(0, 4), more.length, mails(w).length], [['agent', 'send', `orca_session_id:${ASKED}`, 'Sobre «¿Sigo con q1?»: Sí.'], 0, 0])
    assert.equal(w.calls.some((c) => c[0] === 'terminal'), false, 'no mailbox is opened')
    let s = await w.state()
    assert.deepEqual([s.ask, s.status], [null, 'waiting'])
    w.chats.say(ASKED, 'I start the harvest.', 'Harvest **done**.')
    await settle()
    assert.equal(w.spoken.at(-1), 'Orion, Harvest: Harvest done.')
    await nextPress()
    w.tap('r2')
    await settle()
    s = await w.state()
    assert.deepEqual([s.chat?.title, s.answer?.text], ['Harvest', 'Harvest **done**.'])
  })
})

test('question: said aloud, it goes the same way; and answered, it does not come back while the bot leaves its item as it was', async () => {
  await withWalkie(asks({ transcript: 'Only the north side', holdTimersFrom: 10_000 }), async (w) => {
    await w.show()
    await sleep(620)
    w.tap('square')
    await nextPress()
    w.tap('square')
    await settle()
    assert.deepEqual(w.sent().map((a) => [a[0], a[3]]), [['agent', 'Sobre «¿Sigo con q1?»: Only the north side.']])
    for (let i = 0; i < 3; i++) {
      w.fireTimers(20_000)
      await settle()
      assert.equal((await w.state()).ask, null)
    }
    await w.show(false)
    await w.show()
    await settle()
    assert.equal((await w.state()).ask, null)
    assert.equal(w.sent().length, 1)
  })
})

test('question: asked in a chat that is closed, or that Orca does not list, its answer goes by mail', async () => {
  for (const list of [withChats(), withChats(chat(ASKED, 'Harvest', { closed: true }))]) {
    await withWalkie(asks({ cli: list }), async (w) => {
      await w.show()
      await sleep(620)
      w.tap('cross')
      await settle()
      assert.deepEqual([w.sent().length, mails(w).length, after(mails(w)[0], '--chat')], [1, 1, ASKED])
    })
  }
})

test('question: with the list of chats out of reach nothing goes, neither way, and it stays on screen', async () => {
  let down = false
  const list = withChats(chat(ASKED, 'Harvest'))
  await withWalkie(asks({ cli: (args) => (down && args[1] === 'chats' ? refused('runtime_unavailable') : list(args)) }), async (w) => {
    await w.show()
    await sleep(620)
    down = true
    w.tap('cross')
    await settle()
    assert.deepEqual([w.sent().length, (await w.state()).ask?.eventId], [0, 'q1'])
    down = false
    await nextPress()
    w.tap('cross')
    await settle()
    assert.deepEqual([w.sent().length, mails(w).length, (await w.state()).ask], [1, 0, null])
  })
})

test('question: an answer that may have left is looked for in its chat before it goes again: it is never there twice', async () => {
  for (const got of [true, false]) {
    const chats = new FakeChats()
    const list = withChats(chat(ASKED, 'Harvest'))
    let tries = 0
    let blind = true
    const cli = (args: string[], options: RunOptions) => {
      if (args[0] === 'agent' && args[1] === 'send' && !args.includes('--now') && ++tries === 1) {
        if (got) void chats.run(args, options)
        return refused('timeout')
      }
      if (args[0] === 'agent' && args[1] === 'read' && tries && blind) return refused('runtime_unavailable')
      return list(args)
    }
    await withWalkie(asks({ cli, chats, sleep: () => sleep(5) }), async (w) => {
      await w.show()
      await sleep(620)
      w.tap('cross')
      await settle()
      assert.equal((await w.state()).ask?.eventId, 'q1', 'not known: it is still there')
      blind = false
      await nextPress()
      w.tap('cross')
      await settle()
      assert.equal((await w.state()).ask, null)
      assert.equal([...chats.receipts.values()].filter((r) => r.chat === ASKED).length, 1)
      assert.equal(mails(w).length, 0)
      chats.say(ASKED, 'Understood.')
      await settle()
      assert.match(w.spoken.at(-1) ?? '', /Understood\.$/)
    })
  }
})

test('question: two presses of Cross at once answer it once', async () => {
  await withWalkie({ ...asks(), items: [question('q1')] }, async (w) => {
    await w.show()
    await sleep(620)
    const { ask } = await w.state()
    await Promise.all([1, 2].map(() => w.worker.request('ask.choose', { index: ask!.current, label: 'Sí', eventId: 'q1' }).catch(() => {})))
    await settle()
    assert.equal(w.calls.filter(isSend).length, 1)
  })
})

// ---- 4: pictures of bots on servers

test('avatar: a bot on a server is looked for with its own name and its server\'s; one of this computer, as always', async () => {
  const asked: unknown[] = []
  const bots = [{ name: 'Orion', specialty: 'Design' }, { name: 'Orion', id: 'b-1', specialty: 'Servers', server: { name: 'Studio', on: 'studio-1' } }]
  await withWalkie({ bots, avatar: async (name, servers) => (asked.push([name, servers ?? null]), { color: null, image: null }) }, async (w) => {
    for (const { key } of (await w.state()).bots) await w.worker.request('avatar.get', { name: key })
    await w.worker.request('avatar.get', { name: '../Orion' })
    assert.deepEqual(asked, [['Orion', null], ['Orion', ['studio-1', 'Studio']]])
  })
})
