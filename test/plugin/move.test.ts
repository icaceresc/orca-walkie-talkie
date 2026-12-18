// Moving between bots and chats, and bots that live on a paired server (criteria 11 to 13).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { RunResult } from '../../src/bots.ts'
import { after, chatOf, question, refused, settle, sleep, to, withWalkie } from './harness.ts'

const ok = (result: unknown): RunResult => ({ code: 0, stdout: JSON.stringify({ ok: true, result }), stderr: '' })
/** Two bots called Nova: one here, one on the paired server `studio`. */
const BOTS = [
  { name: 'Orion', id: 'b-orion', specialty: 'Design' },
  { name: 'Nova', id: 'b-nova-1', specialty: 'Notes' },
  { name: 'Nova', id: 'b-nova-2', specialty: 'Servers', server: { name: 'Studio', on: 'studio' } }
]
const CHATS = [
  { id: 'c-old', title: 'Old plan', lastActivityAt: 1 },
  { id: 'c-home', title: 'Home', lastActivityAt: 5, home: true },
  { id: 'c-shut', title: 'Finished', lastActivityAt: 9, closed: true },
  { id: 'c-new', title: 'Garden', lastActivityAt: 8 }
]

test('11: R1 goes through every bot, also two with the same name, and comes back', async () => {
  await withWalkie({ bots: BOTS }, async (w) => {
    await w.show()
    const seen: (string | null)[] = []
    for (let i = 0; i < 4; i++) {
      const s = await w.state()
      const bot = s.bots.find((b) => b.key === s.selected)!
      seen.push(`${bot.name}/${bot.server ?? 'here'}`)
      w.tap('r1')
      await sleep(340)
    }
    assert.deepEqual(seen, ['Orion/here', 'Nova/here', 'Nova/Studio', 'Orion/here'])
  })
})

test('11: two bots with the same name keep their own voice, also one chosen before they were told apart', async () => {
  await withWalkie({ bots: BOTS, storage: { voices: { Nova: 'es-UY-MateoNeural' } } }, async (w) => {
    const voices = async () => Object.fromEntries((await w.state()).bots.map((b) => [b.key, b.voice]))
    assert.equal((await voices())['Nova'], 'es-UY-MateoNeural')
    assert.equal((await voices())['Nova@studio'], 'es-UY-MateoNeural')
    await w.worker.request('voice.set', { bot: 'Nova@studio', voice: 'es-CO-SalomeNeural' })
    assert.equal((await voices())['Nova'], 'es-UY-MateoNeural')
    assert.equal((await voices())['Nova@studio'], 'es-CO-SalomeNeural')
  })
})

test('11, 13: each of two equal names gets its own answer, and the server one is reached on its server', async () => {
  await withWalkie({ bots: BOTS }, async (w) => {
    for (const key of ['Nova', 'Nova@studio']) {
      await w.worker.request('bot.select', { name: key })
      await w.worker.request('send', { text: `for ${key}`, revision: key === 'Nova' ? 1 : 2 })
    }
    const [here, there] = w.sent()
    assert.equal(to(here), 'bot:Nova')
    assert.equal(after(here, '--environment'), null)
    assert.equal(to(there), 'bot:b-nova-2')
    assert.equal(after(there, '--environment'), 'studio')
    w.chats.say('home-Nova', 'From here.')
    w.chats.say('home-b-nova-2', 'From the server.')
    await sleep(120)
    assert.equal((await w.state()).answer?.text, 'From the server.')
    const s = (await w.worker.request('bot.select', { name: 'Nova' })) as { answer: { text: string } | null }
    assert.equal(s.answer?.text, 'From here.')
  })
})

test('13: the question of a bot on a server is read there, shown, and answered on that server', async () => {
  const cli = (args: string[]) => {
    if (args[1] !== 'item') return undefined
    return ok({ items: args.includes('b-nova-2') && after(args, '--environment') === 'studio' ? [question('q-remote')] : [] })
  }
  await withWalkie({ bots: BOTS, cli, storage: { selected: 'Nova@studio' } }, async (w) => {
    await w.show()
    await sleep(650)
    const s = await w.state()
    assert.equal(s.ask?.eventId, 'q-remote')
    assert.equal(s.bots.find((b) => b.key === 'Nova')?.asking, false)
    assert.equal(s.bots.find((b) => b.key === 'Nova@studio')?.asking, true)
    w.tap('cross')
    await settle()
    assert.equal(to(w.sent()[0]), 'bot:b-nova-2')
    assert.equal(after(w.sent()[0], '--on'), 'studio')
    assert.equal(chatOf(w.sent()[0]), 'chat-item')
  })
})

const chatCli = (items: unknown[] = []) => (args: string[]) =>
  args[1] === 'chats' ? ok({ chats: CHATS }) : args[1] === 'item' ? ok({ items: args.includes('Orion') ? items : [] }) : undefined

test('12: R2 and L2 move through the open chats of the bot, say the title, and the dictation goes to that chat', async () => {
  await withWalkie({ cli: chatCli() }, async (w) => {
    await w.show()
    assert.equal((await w.state()).chat?.home, true)
    w.tap('r2')
    await sleep(340)
    let s = await w.state()
    assert.equal(s.chat?.title, 'Garden')
    assert.deepEqual([s.chat?.index, s.chat?.total], [1, 3])
    assert.ok(w.spoken.includes('Garden'))
    w.tap('square')
    await settle()
    await sleep(320)
    w.tap('square')
    await settle()
    assert.equal(chatOf(w.sent()[0]), 'c-new')
    await sleep(320)
    w.tap('l2')
    await settle()
    s = await w.state()
    assert.equal(s.chat?.home, true)
    await w.worker.request('send', { text: 'to the main one', revision: 50 })
    assert.equal(chatOf(w.sent()[1]), null)
  })
})

test('12: the panel always opens on the main chat, and a chat never changes while recording', async () => {
  await withWalkie({ cli: chatCli() }, async (w) => {
    await w.show()
    w.tap('r2')
    await settle()
    assert.equal((await w.state()).chat?.title, 'Garden')
    w.tap('square')
    await settle()
    w.tap('l2')
    await settle()
    assert.equal((await w.state()).chat?.title, 'Garden')
    w.tap('circle')
    await settle()
    await w.show(false)
    await w.show()
    assert.equal((await w.state()).chat?.home, true)
  })
})

test('12: talking with the panel closed goes to the main chat, not to the one left from before', async () => {
  await withWalkie({ cli: chatCli() }, async (w) => {
    await w.show()
    w.tap('r2')
    await settle()
    await w.show(false)
    w.tap('square')
    await settle()
    await w.show()
    await sleep(320)
    w.tap('square')
    await settle()
    assert.equal(chatOf(w.sent()[0]), null)
  })
})

test('12: in another chat only the questions of that chat are on screen', async () => {
  await withWalkie({ cli: chatCli([question('q-main'), question('q-garden', { chat: { id: 'c-new' } })]) }, async (w) => {
    await w.show()
    assert.equal((await w.state()).ask?.pending, 2)
    w.tap('r2')
    await settle()
    const s = await w.state()
    assert.equal(s.ask?.eventId, 'q-garden')
    assert.equal(s.ask?.pending, 1)
  })
})

const TABS = [
  { id: 'c-home', title: 'Home', lastActivityAt: 1, home: true },
  { id: 'c-trip', title: 'Trip', lastActivityAt: 5 },
  { id: 'c-garden', title: 'Garden', lastActivityAt: 8 },
  { id: 'c-notab', title: 'Old notes', lastActivityAt: 9 }
]
const agentList = (...ids: string[]) => ok({ agents: ids.map((orcaSessionId) => ({ orcaSessionId, kind: 'chat' })), truncated: false })
const tabsCli = (agents: () => RunResult) => (args: string[]) =>
  args[1] === 'chats' ? ok({ chats: TABS }) : args[0] === 'agent' && args[1] === 'list' ? agents() : undefined
const step = async (w: Parameters<Parameters<typeof withWalkie>[1]>[0], button: 'l2' | 'r2') => {
  w.tap(button)
  await sleep(340)
  const { chat } = await w.state()
  return [chat?.title, chat?.index, chat?.total]
}

test('tabs: R2 goes through Home and the chats agent list names, not every open chat', async () => {
  await withWalkie({ cli: tabsCli(() => agentList('c-trip', 'c-garden', 'c-of-another-bot')) }, async (w) => {
    await w.show()
    assert.deepEqual(await step(w, 'r2'), ['Garden', 1, 3])
    assert.deepEqual(await step(w, 'r2'), ['Trip', 2, 3])
    assert.equal((await step(w, 'r2'))[1], 0, 'Home again, which agent list did not name')
    assert.equal((await w.state()).chat?.home, true)
  })
})

test('tabs: when agent list does not answer, only Home, and it says why; the next press asks again', async () => {
  let down = true
  await withWalkie({ cli: tabsCli(() => (down ? refused('timeout', 'too slow') : agentList('c-garden'))) }, async (w) => {
    await w.show()
    w.tap('r2')
    await sleep(340)
    const s = await w.state()
    assert.deepEqual([s.chat?.home, s.chat?.total], [true, 1])
    assert.match(s.notice ?? '', /chats.*too slow/i)
    assert.ok(w.feedback.includes('blocked'))
    down = false
    assert.deepEqual(await step(w, 'r2'), ['Garden', 1, 2])
  })
})

test('12: when the chats cannot be read it says so and stays where it was', async () => {
  await withWalkie({ cli: (args) => (args[1] === 'chats' ? refused('timeout', 'too slow') : undefined) }, async (w) => {
    await w.show()
    w.tap('r2')
    await settle()
    const s = await w.state()
    assert.match(s.notice ?? '', /chats.*too slow/i)
    assert.equal(s.chat?.home, true)
    assert.ok(w.feedback.includes('blocked'))
  })
})
