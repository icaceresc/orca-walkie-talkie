// The reply mailbox with a scripted fake CLI (test/unit/fakes.ts): no Orca, no real terminal.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ANSWER_TIMEOUT_MS, FOLLOW_MAX, FOLLOW_MS, HOLD_MAX, HOLD_MS, JOURNAL_KEY, MAILBOX_GRACE_MS, MAX_TEXT, Mailbox, type Journal, type StoredAnswer } from '../../src/mailbox.ts'
import { answerMail, FakeCliError, fakeCli, fakeStore, fakeTimers, gate, instantSleep, noteMail, tick } from './fakes.ts'

function setup(options: { journal?: Partial<Journal>; now?: () => number } = {}) {
  const f = fakeCli()
  const s = fakeStore(options.journal ? { [JOURNAL_KEY]: { v: 1, handle: null, closing: [], pending: {}, held: [], seen: [], answers: {}, chats: {}, ...options.journal } } : {})
  const t = fakeTimers()
  const answers: { bot: string; answer: StoredAnswer }[] = []
  const expired: { bot: string; reason: string; quiet?: boolean }[] = []
  const logs: string[] = []
  const mailbox = new Mailbox({
    cli: f.cli,
    store: s.store,
    events: { answer: (bot, answer) => void answers.push({ bot, answer }), expired: (bot, reason, quiet) => void expired.push({ bot, reason, quiet }), changed: () => {} },
    log: (m) => void logs.push(m),
    now: options.now,
    setTimer: t.setTimer,
    sleep: instantSleep
  })
  const journal = () => s.data[JOURNAL_KEY] as Journal
  return { f, s, t, mailbox, answers, expired, logs, journal }
}

const ask = (m: Mailbox, bot: string, extra: Partial<Parameters<Mailbox['ask']>[0]> = {}) =>
  m.ask({ bot, subject: 's', body: 'b', chatMode: 'home', chatId: null, ...extra })

test('#1 an answer that arrives before its send returns is held, then matched (not dropped)', async () => {
  const { f, mailbox, answers } = setup()
  await mailbox.load()
  const first = await ask(mailbox, 'Orion') // msg_1, waiting starts
  await tick()
  f.cli.sendGate = gate()
  const second = ask(mailbox, 'Atlas') // msg_2, its send is still running
  await tick()
  // Atlas answers before the send returns; one batch also carries Orion's answer.
  f.deliver('term_1', answerMail('msg_2', 'Atlas', 'Atlas first'), answerMail(first, 'Orion', 'Orion second'))
  await tick()
  assert.deepEqual(answers.map((a) => a.bot), ['Orion'], 'Atlas is held, not dropped')
  assert.equal(f.unread('term_1').length, 0, 'the batch was marked handled after journaling')
  f.cli.sendGate.open()
  assert.equal(await second, 'msg_2')
  assert.deepEqual(answers.map((a) => `${a.bot}:${a.answer.text}`), ['Orion:Orion second', 'Atlas:Atlas first'])
  assert.deepEqual(mailbox.pendingBots(), [])
  await mailbox.dispose()
})

test('#1 the usual order still works: send returns, then the answer arrives', async () => {
  const { f, mailbox, answers } = setup()
  await mailbox.load()
  const id = await ask(mailbox, 'Orion')
  f.deliver('term_1', answerMail(id, 'Orion', 'hola'))
  await tick()
  assert.deepEqual(answers.map((a) => a.answer.text), ['hola'])
  await mailbox.dispose()
})

test('the language of what was mailed goes with its answer, and is known for the bot', async () => {
  const { f, mailbox, answers } = setup()
  await mailbox.load()
  const id = await ask(mailbox, 'Orion', { body: 'Contá las sillas de la casa' })
  assert.equal(mailbox.askedLang('Orion'), 'es')
  assert.equal(mailbox.askedLang('Atlas'), null)
  f.deliver('term_1', answerMail(id, 'Orion', '1 2 3'))
  await tick()
  assert.equal(answers[0].answer.asked, 'es')
  await mailbox.dispose()
})

test('#1 held answers are forgotten after HOLD_MS', async () => {
  let now = 0
  const { f, mailbox, journal } = setup({ now: () => now })
  await mailbox.load()
  await ask(mailbox, 'Orion')
  f.deliver('term_1', answerMail('msg_99', 'Atlas', 'stray'))
  await tick()
  assert.equal(journal().held.length, 1)
  now = HOLD_MS + 1
  f.timeout()
  await tick()
  assert.equal(journal().held.length, 0)
  await mailbox.dispose()
})

test('#2 a late close never clears the replacement mailbox, also across a restart', async () => {
  const { f, t, mailbox, s } = setup()
  await mailbox.load()
  const id = await ask(mailbox, 'Orion')
  f.deliver('term_1', answerMail(id, 'Orion', 'ok'))
  await tick()
  t.fire(FOLLOW_MS) // no second answer came
  await tick()
  f.cli.closeGate = gate() // term_1's close will hang
  assert.equal(t.fire(MAILBOX_GRACE_MS), 1)
  await tick()
  await ask(mailbox, 'Atlas') // opens term_2 while term_1 is still closing
  assert.equal(mailbox.handle, 'term_2')
  f.cli.closeGate.open()
  await tick()
  const j = s.data[JOURNAL_KEY] as Journal
  assert.equal(j.handle, 'term_2', 'the late close of term_1 did not erase term_2')
  assert.deepEqual(j.closing, [])
  assert.deepEqual(Object.values(j.pending).map((p) => p.mailbox), ['term_2'])
  await mailbox.dispose()

  // A restart keeps waiting on term_2.
  const again = setup({ journal: j })
  await again.mailbox.load()
  await tick()
  assert.ok(again.f.log.includes('peek term_2'))
  assert.equal(again.f.count('close'), 0)
  await again.mailbox.dispose()
})

test('#4 a restart between journaling and marking reads the batch again without repeating it', async () => {
  const one = setup()
  await one.mailbox.load()
  const id = await ask(one.mailbox, 'Orion')
  one.f.cli.consumeErrors.push(new FakeCliError('timeout')) // the worker "dies" before marking
  one.f.deliver('term_1', answerMail(id, 'Orion', 'kept'))
  await tick(5)
  const j = one.journal()
  assert.equal(j.answers.Orion?.text, 'kept')
  assert.deepEqual(j.pending, {}, 'answer and pending removal were written together')
  assert.equal(one.s.writes.filter((w) => (w.value as Journal).answers?.Orion && Object.keys((w.value as Journal).pending).length).length, 0)
  await one.mailbox.dispose()

  // Next run: the unread mail is still there (peek did not mark it); it is skipped as seen, then marked.
  const two = setup({ journal: { ...j, handle: 'term_1', pending: { msg_9: { bot: 'Atlas', at: Date.now(), mailbox: 'term_1', chatMode: 'home', chatId: null } } } })
  two.f.deliver('term_1', answerMail(id, 'Orion', 'kept'))
  await two.mailbox.load()
  await tick()
  assert.deepEqual(two.answers, [], 'not announced twice')
  assert.equal(two.f.unread('term_1').length, 0, 'now marked handled')
  await two.mailbox.dispose()
})

test('#4 the answer is journaled before the consuming check marks it', async () => {
  const { f, s, mailbox } = setup()
  const set = s.store.set
  s.store.set = async (key: string, value: unknown) => {
    if ((value as Journal).answers?.Orion) f.log.push('journal answer')
    return set(key, value)
  }
  await mailbox.load()
  const id = await ask(mailbox, 'Orion')
  f.deliver('term_1', answerMail(id, 'Orion', 'x'))
  await tick()
  const i = f.log.indexOf('journal answer')
  assert.ok(i > 0 && f.log.indexOf('consume term_1') > i, f.log.join(' | '))
  assert.ok(f.log.slice(0, i).some((l) => l === 'peek term_1'))
  await mailbox.dispose()
})

test('#5 transient read failures keep the question and retry until it is answered', async () => {
  const { f, mailbox, answers, expired, logs } = setup()
  await mailbox.load()
  const id = await ask(mailbox, 'Orion')
  await tick(2)
  f.cli.peekErrors.push(...Array.from({ length: 6 }, () => new FakeCliError('timeout')))
  f.timeout()
  await tick(60)
  assert.deepEqual(expired, [])
  assert.deepEqual(mailbox.pendingBots(), ['Orion'])
  f.deliver('term_1', answerMail(id, 'Orion', 'still here'))
  await tick()
  assert.deepEqual(answers.map((a) => a.answer.text), ['still here'])
  assert.ok(logs.filter((l) => l.startsWith('mailbox read failed')).length >= 6)
  await mailbox.dispose()
})

test('#5 the mailbox is replaced only on a precise code, never on message text', async () => {
  const { f, mailbox } = setup()
  await mailbox.load()
  f.cli.sendErrors.push(new FakeCliError('bot_busy', 'the terminal handle sender is busy'))
  await assert.rejects(ask(mailbox, 'Orion'), /terminal handle sender/)
  assert.equal(f.count('create'), 1, 'no replacement on wording alone')
  f.cli.sendErrors.push(new FakeCliError('terminal_handle_stale'))
  assert.equal(await ask(mailbox, 'Orion'), 'msg_3')
  assert.equal(f.count('create'), 2)
  assert.equal(mailbox.handle, 'term_2')
  await tick()
  assert.ok(f.log.includes('close term_1'))
  await mailbox.dispose()
})

test('#5 no check ever runs without a mailbox handle', async () => {
  const { f, mailbox } = setup({ journal: { handle: null, pending: { msg_1: { bot: 'Orion', at: Date.now(), mailbox: 'term_9', chatMode: 'home', chatId: null } } } })
  await mailbox.load()
  await tick()
  assert.equal(f.count('peek'), 0)
  assert.deepEqual(mailbox.pendingBots(), [])
})

test('#5 a question with no answer is quietly given up at the deadline and the mailbox then closes', async () => {
  let now = 0
  const { f, t, mailbox, expired } = setup({ now: () => now })
  await mailbox.load()
  await ask(mailbox, 'Orion')
  await tick()
  now = ANSWER_TIMEOUT_MS + 1
  f.timeout()
  await tick()
  assert.deepEqual(expired.map((e) => [e.bot, e.quiet]), [['Orion', true]], 'not an error to show')
  assert.ok(ANSWER_TIMEOUT_MS >= 60 * 60_000, 'a long task is not given up after minutes')
  assert.equal(t.fire(MAILBOX_GRACE_MS), 1)
  await tick()
  assert.ok(f.log.includes('close term_1'))
})

test('#6 a failed first send keeps the new mailbox recorded and schedules its close', async () => {
  const { f, t, mailbox, journal } = setup()
  await mailbox.load()
  f.cli.sendErrors.push(new FakeCliError('bot_busy'))
  await assert.rejects(ask(mailbox, 'Orion'))
  assert.equal(journal().handle, 'term_1', 'recorded before the send')
  assert.equal(t.fire(MAILBOX_GRACE_MS), 1, 'cleanup re-armed')
  await tick()
  assert.ok(f.log.includes('close term_1'))
  assert.equal(journal().handle, null)
  assert.deepEqual(journal().closing, [])
})

test('#6 a close that keeps failing stays recorded and is retried on the next start', async () => {
  const { f, t, mailbox, journal, logs } = setup()
  await mailbox.load()
  const id = await ask(mailbox, 'Orion')
  f.deliver('term_1', answerMail(id, 'Orion', 'ok'))
  await tick()
  f.cli.closeResults.push(new FakeCliError('timeout'), new FakeCliError('timeout'), new FakeCliError('timeout'))
  t.fire(FOLLOW_MS) // no second answer came
  await tick()
  t.fire(MAILBOX_GRACE_MS)
  await tick()
  assert.equal(f.count('close term_1'), 3, 'bounded retries')
  assert.deepEqual(journal().closing, ['term_1'], 'kept until confirmed')
  const again = setup({ journal: journal() })
  again.f.cli.closeResults.push('gone')
  await again.mailbox.load()
  await tick()
  assert.deepEqual(again.journal().closing, [])
  assert.ok(again.logs.includes('mailbox already gone: term_1'))
  assert.equal(logs.filter((l) => l === 'mailbox closed: term_1').length, 0)
})

test('#6 one mailbox is closed once: dispose after the grace close does not close it again', async () => {
  const { f, t, mailbox, logs } = setup()
  await mailbox.load()
  const id = await ask(mailbox, 'Orion')
  f.deliver('term_1', answerMail(id, 'Orion', 'ok'))
  await tick()
  t.fire(FOLLOW_MS) // no second answer came
  await tick()
  t.fire(MAILBOX_GRACE_MS)
  await mailbox.dispose()
  await tick()
  assert.equal(f.count('close term_1'), 1)
  assert.equal(logs.filter((l) => l === 'mailbox closed: term_1').length, 1)
})

test('#7 a wrong bot or a non-answer on the same request never takes the question', async () => {
  const { f, mailbox, answers, journal } = setup()
  await mailbox.load()
  const id = await ask(mailbox, 'Orion')
  f.deliver('term_1', noteMail(id), answerMail(id, 'Atlas', 'not Orion'))
  await tick()
  assert.equal(answers.length, 0)
  assert.deepEqual(mailbox.pendingBots(), ['Orion'])
  assert.equal(journal().held.length, 1, 'the wrong bot answer is held, the note skipped')
  f.deliver('term_1', answerMail(id, 'Orion', 'the real one'))
  await tick()
  assert.deepEqual(answers.map((a) => `${a.bot}:${a.answer.text}`), ['Orion:the real one'])
  await mailbox.dispose()
})

test('#7 a known dedicated chat must match the answer chat', async () => {
  const { f, mailbox, answers } = setup()
  await mailbox.load()
  const id = await ask(mailbox, 'Orion', { chatMode: 'dedicated', chatId: 'chat-dedicated' })
  f.deliver('term_1', answerMail(id, 'Orion', 'from home', { chatId: 'home-chat' }))
  await tick()
  assert.equal(answers.length, 0)
  f.deliver('term_1', answerMail(id, 'Orion', 'from dedicated', { chatId: 'chat-dedicated', id: 'a2' }))
  await tick()
  assert.deepEqual(answers.map((a) => a.answer.text), ['from dedicated'])
  await mailbox.dispose()
})

test('#10 a new dedicated chat is learned from the answer; a Home question never seeds it', async () => {
  const { f, mailbox, journal } = setup()
  await mailbox.load()
  const home = await ask(mailbox, 'Atlas') // sent in home mode
  const fresh = await ask(mailbox, 'Orion', { chatMode: 'dedicated', chatId: null })
  assert.ok(f.log.includes('send Orion from term_1 chat new'))
  f.deliver('term_1', answerMail(home, 'Atlas', 'a', { chatId: 'atlas-home' }), answerMail(fresh, 'Orion', 'r', { chatId: 'orion-dedicated' }))
  await tick()
  assert.deepEqual(journal().chats, { Orion: 'orion-dedicated' })
  mailbox.dropChat('Orion')
  await tick()
  assert.deepEqual(journal().chats, {})
  await mailbox.dispose()
})

test('V1 a failed journal write marks nothing seen and nothing handled; the next loop retries', async () => {
  const { f, s, mailbox, answers, logs, journal } = setup()
  await mailbox.load()
  const first = await ask(mailbox, 'Orion')
  await ask(mailbox, 'Atlas')
  s.writeErrors.push(new Error('disk full'))
  f.deliver('term_1', answerMail(first, 'Orion', 'kept'))
  await tick()
  assert.ok(logs.includes('journal write failed: disk full'))
  const firstConsume = f.log.indexOf('consume term_1')
  const peeks = f.log.slice(0, firstConsume).filter((l) => l === 'peek term_1').length
  assert.ok(peeks >= 2, 'the failed batch was not marked; it was read again')
  assert.deepEqual(answers.map((a) => a.answer.text), ['kept'], 'announced once, after the write that worked')
  assert.equal(journal().answers.Orion.text, 'kept')
  assert.deepEqual(Object.values(journal().pending).map((p) => p.bot), ['Atlas'])
  await mailbox.dispose()
})

test('V1 a failed storage read is not "nothing stored": nothing is overwritten and the read is retried', async () => {
  const pending = { msg_7: { bot: 'Orion', at: Date.now(), mailbox: 'term_9', chatMode: 'home' as const, chatId: null } }
  const { f, s, mailbox } = setup({ journal: { handle: 'term_9', pending } })
  s.readErrors.push(new Error('storage busy'))
  await mailbox.load()
  await tick()
  assert.equal(s.writes.length, 0, 'the stored journal was not replaced by an empty one')
  assert.deepEqual(mailbox.pendingBots(), ['Orion'], 'the retry loaded it')
  assert.ok(f.log.includes('peek term_9'))
  await mailbox.dispose()
})

test('V1 a send the CLI accepted is never repeated, even if its journal write fails', async () => {
  const { f, s, mailbox, answers, logs } = setup()
  await mailbox.load()
  await ask(mailbox, 'Atlas') // opens term_1 (that write works)
  s.writeErrors.push(new Error('disk full'))
  const id = await ask(mailbox, 'Orion')
  assert.equal(id, 'msg_2')
  assert.ok(logs.includes('journal write failed: disk full'))
  assert.deepEqual(mailbox.pendingBots().sort(), ['Atlas', 'Orion'], 'kept in memory')
  assert.equal(f.count('send'), 2)
  f.deliver('term_1', answerMail(id, 'Orion', 'arrived'))
  await tick()
  assert.deepEqual(answers.map((a) => a.answer.text), ['arrived'])
  assert.ok((s.data[JOURNAL_KEY] as Journal).answers.Orion, 'written with the next commit')
  await mailbox.dispose()
})

test('V2 dispose waits for a consuming check under way and journals what it returned', async () => {
  const { f, mailbox, journal } = setup()
  await mailbox.load()
  const first = await ask(mailbox, 'Orion')
  const second = await ask(mailbox, 'Atlas')
  f.cli.consumeGate = gate()
  f.deliver('term_1', answerMail(first, 'Orion', 'one'))
  await tick()
  assert.ok(f.log.includes('consume term_1'))
  f.deliver('term_1', answerMail(second, 'Atlas', 'two')) // arrives between peek and consume
  const disposing = mailbox.dispose()
  await tick()
  f.cli.consumeGate.open()
  await disposing
  assert.equal(journal().answers.Atlas?.text, 'two', 'journaled before dispose returned')
  assert.deepEqual(journal().pending, {})
})

test('V2 after dispose nothing new starts and nothing is written', async () => {
  const { f, s, mailbox } = setup()
  await mailbox.load()
  await ask(mailbox, 'Atlas') // the mailbox exists
  f.cli.sendGate = gate()
  const late = ask(mailbox, 'Orion') // the old worker's send is still under way
  await tick()
  await mailbox.dispose()
  const writes = s.writes.length
  const calls = f.log.length
  f.cli.sendGate.open()
  assert.equal(await late, 'msg_2')
  await tick()
  assert.equal(s.writes.length, writes, 'no journal write after dispose')
  assert.equal(f.log.length, calls + 0, 'no new CLI work (no peek) after dispose')
  await assert.rejects(ask(mailbox, 'Atlas'), /restarting/)
  assert.equal(f.log.length, calls)
})

test('V3 keys from before the journal are ignored: nothing migrated, nothing closed', async () => {
  const f = fakeCli()
  const s = fakeStore({ answers: { Orion: { text: 'old' } }, mailbox: 'term_old', pending: { msg_1: { bot: 'Orion', at: 1 } } })
  const mailbox = new Mailbox({ cli: f.cli, store: s.store, events: { answer() {}, expired() {}, changed() {} }, sleep: instantSleep })
  await mailbox.load()
  await tick()
  assert.deepEqual(f.log, [])
  assert.deepEqual(mailbox.answers, {})
  assert.deepEqual(mailbox.pendingBots(), [])
})

test('V7 a bot with an unanswered new dedicated chat is "awaiting" until its chat id is learned', async () => {
  const { f, mailbox, journal } = setup()
  await mailbox.load()
  f.cli.sendGate = gate()
  const sending = ask(mailbox, 'Orion', { chatMode: 'dedicated', chatId: null })
  await tick()
  assert.equal(mailbox.awaitingNewChat('Orion'), true, 'while the send runs')
  f.cli.sendGate.open()
  const id = await sending
  assert.equal(mailbox.awaitingNewChat('Orion'), true, 'until the answer names the chat')
  assert.equal(mailbox.awaitingNewChat('Atlas'), false)
  f.deliver('term_1', answerMail(id, 'Orion', 'hi', { chatId: 'orion-dedicated' }))
  await tick()
  assert.equal(mailbox.awaitingNewChat('Orion'), false)
  assert.deepEqual(journal().chats, { Orion: 'orion-dedicated' })
  await mailbox.dispose()
})

test('V10 answer text is capped; held answers are capped by count and age on load and on registration', async () => {
  let now = 20 * 60_000
  const held = Array.from({ length: 25 }, (_, i) => ({ mail: answerMail(`q${i}`, 'X', 'x', { id: `h${i}` }), at: i < 3 ? 0 : now - 1_000 }))
  const { f, mailbox, journal } = setup({ journal: { held }, now: () => now })
  await mailbox.load()
  assert.equal(mailbox.snapshot().held.length, HOLD_MAX)
  assert.ok(mailbox.snapshot().held.every((h) => now - h.at < HOLD_MS))
  const id = await ask(mailbox, 'Orion')
  assert.equal(journal().held.length, HOLD_MAX)
  f.deliver('term_1', answerMail(id, 'Orion', 'y'.repeat(MAX_TEXT + 500)))
  await tick()
  assert.equal(journal().answers.Orion.text.length, MAX_TEXT)
  now += HOLD_MS
  await ask(mailbox, 'Atlas')
  assert.equal(journal().held.length, 0, 'aged out at registration')
  await mailbox.dispose()
})

test('final V1 a consumed batch whose journal write fails stays in memory and is written on the next loop', async () => {
  const { f, s, mailbox, answers, journal } = setup()
  await mailbox.load()
  const first = await ask(mailbox, 'Orion')
  const second = await ask(mailbox, 'Atlas')
  f.cli.consumeGate = gate()
  f.deliver('term_1', answerMail(first, 'Orion', 'one'))
  await tick()
  assert.ok(f.log.includes('consume term_1'), 'the peeked batch was journaled, now consuming')
  f.deliver('term_1', answerMail(second, 'Atlas', 'two')) // arrives between peek and consume
  s.writeErrors.push(new Error('disk full')) // the consumed batch's write fails once
  f.cli.consumeGate.open()
  await tick()
  assert.equal(f.unread('term_1').length, 0, 'Orca has marked it handled')
  assert.deepEqual(answers.map((a) => a.answer.text), ['one', 'two'], 'not lost: written on the retry')
  assert.equal(journal().answers.Atlas?.text, 'two')
  assert.deepEqual(journal().pending, {})
  await mailbox.dispose()
})

test('final V2 dispose drains a send already issued until its question is journaled', async () => {
  const { f, s, mailbox } = setup()
  await mailbox.load()
  f.cli.sendGate = gate()
  const sending = ask(mailbox, 'Orion')
  await tick()
  assert.ok(f.log.includes('send Orion from term_1'))
  const disposing = mailbox.dispose()
  await tick()
  f.cli.sendGate.open()
  await disposing
  assert.equal(await sending, 'msg_1')
  const j = s.data[JOURNAL_KEY] as Journal
  assert.deepEqual(Object.values(j.pending).map((p) => p.bot), ['Orion'], 'journaled before dispose returned')
  // The next worker keeps waiting on that mailbox instead of closing it.
  const next = setup({ journal: j })
  await next.mailbox.load()
  await tick()
  assert.ok(next.f.log.includes('peek term_1'))
  assert.equal(next.f.count('close'), 0)
  await next.mailbox.dispose()
})

test('final V2 shutdown during a journal write starts no consuming check', async () => {
  const { f, s, mailbox, journal } = setup()
  await mailbox.load()
  const id = await ask(mailbox, 'Orion')
  const writeGate = gate()
  const set = s.store.set
  s.store.set = async (key: string, value: unknown) => {
    if ((value as Journal).answers?.Orion) await writeGate.promise
    return set(key, value)
  }
  f.deliver('term_1', answerMail(id, 'Orion', 'x'))
  await tick()
  const disposing = mailbox.dispose()
  await tick()
  writeGate.open()
  await disposing
  assert.equal(f.count('consume'), 0, 'left unread for the next start')
  assert.equal(journal().answers.Orion?.text, 'x')
})

test('1.2.3: a mailbox that disappears while a question waits: a new one asks it again and the answer arrives', async () => {
  const { f, mailbox, answers, expired, journal } = setup()
  await mailbox.load()
  const id = await ask(mailbox, 'Orion', { subject: 'Hola', body: 'Una pregunta por voz' })
  assert.equal(id, 'msg_1')
  await tick()
  f.cli.peekErrors.push(new FakeCliError('terminal_not_found')) // term_1 is gone (its workspace was removed)
  f.timeout()
  await tick(60)
  assert.equal(f.sent.length, 2, 'asked again')
  assert.deepEqual([f.sent[1].from, f.sent[1].bot, f.sent[1].subject, f.sent[1].body], ['term_2', 'Orion', 'Hola', 'Una pregunta por voz'])
  assert.deepEqual(Object.keys(journal().pending), ['msg_2'])
  assert.equal(journal().pending.msg_2.mailbox, 'term_2')
  assert.equal(journal().pending.msg_2.resent, 1)
  f.deliver('term_2', answerMail('msg_2', 'Orion', 'Respuesta'))
  await tick(60)
  assert.deepEqual(answers.map((a) => a.answer.text), ['Respuesta'])
  assert.deepEqual(expired, [])
  await mailbox.dispose()
})

test('1.2.3: a question that cannot be asked again (older journal, or already asked twice) is given up with the closed-mailbox reason', async () => {
  const { f, mailbox, expired } = setup({
    journal: { handle: 'term_old', pending: { msg_9: { bot: 'Orion', at: Date.now(), mailbox: 'term_old', chatMode: 'home', chatId: null } } }
  })
  await mailbox.load()
  f.cli.peekErrors.push(new FakeCliError('terminal_handle_stale'))
  f.timeout()
  await tick(60)
  assert.deepEqual(expired.map((e) => e.bot), ['Orion'])
  assert.equal(f.sent.length, 0)
  await mailbox.dispose()
})

test('a second answer to the same question arrives too; the mailbox stops reading FOLLOW_MS after the last one', async () => {
  const { f, t, mailbox, answers, journal } = setup()
  await mailbox.load()
  const id = await ask(mailbox, 'Orion')
  f.deliver('term_1', answerMail(id, 'Orion', 'on it', { id: 'a1' }))
  await tick()
  assert.deepEqual(mailbox.pendingBots(), [], 'answered: nobody is shown as waiting')
  assert.equal(t.fire(MAILBOX_GRACE_MS), 0, 'the mailbox stays')
  f.deliver('term_1', answerMail(id, 'Orion', 'done', { id: 'a2' }))
  await tick()
  assert.deepEqual(answers.map((a) => a.answer.text), ['on it', 'done'])
  t.fire(FOLLOW_MS)
  await tick()
  assert.deepEqual(journal().follow, {})
  assert.equal(t.fire(MAILBOX_GRACE_MS), 1)
  await tick()
  assert.equal(f.count('close term_1'), 1)
  await mailbox.dispose()
})

test('a bot that never stops answering one question is read FOLLOW_MAX times', async () => {
  const { f, mailbox, answers } = setup()
  await mailbox.load()
  const id = await ask(mailbox, 'Orion')
  for (let i = 1; i <= FOLLOW_MAX + 2; i++) {
    f.deliver('term_1', answerMail(id, 'Orion', `part ${i}`, { id: `p${i}` }))
    await tick()
  }
  assert.equal(answers.length, FOLLOW_MAX)
  await mailbox.dispose()
})

test('a restart after the first answer still reads the second', async () => {
  const first = setup()
  await first.mailbox.load()
  const id = await ask(first.mailbox, 'Orion')
  first.f.deliver('term_1', answerMail(id, 'Orion', 'on it'))
  await tick()
  await first.mailbox.dispose()
  assert.equal(first.f.count('close'), 0)
  const again = setup({ journal: first.s.data[JOURNAL_KEY] as Journal })
  await again.mailbox.load()
  again.f.deliver('term_1', answerMail(id, 'Orion', 'done', { id: 'a2' }))
  await tick()
  assert.deepEqual(again.answers.map((a) => a.answer.text), ['done'])
  await again.mailbox.dispose()
})

test('a send that may have gone out is repeated under the id it is given; without one each message is new', async () => {
  const { f, t, mailbox, journal } = setup()
  await mailbox.load()
  const again = (id?: string) => mailbox.ask({ bot: 'Orion', subject: 's', body: 'b', chatMode: 'home', chatId: null }, id)
  f.cli.sendErrors.push(new FakeCliError('timeout'), new FakeCliError('timeout'))
  await assert.rejects(again('id-1'))
  assert.equal(t.fire(MAILBOX_GRACE_MS), 0, 'its answer can only come here')
  await assert.rejects(again('id-1'))
  await again('id-1')
  await again()
  assert.deepEqual(f.requests.slice(0, 3), ['id-1', 'id-1', 'id-1'])
  assert.notEqual(f.requests[3], 'id-1')
  f.cli.sendErrors.push(new FakeCliError('bot_paused'))
  await assert.rejects(again('id-2'))
  assert.deepEqual(journal().unsure, [], 'refused: nothing to wait for')
  await mailbox.dispose()
})

test('the answer to a send that was never confirmed is heard, and sending it again does not wait for another', async () => {
  const { f, mailbox, answers } = setup()
  await mailbox.load()
  await ask(mailbox, 'Atlas')
  f.cli.sendErrors.push(new FakeCliError('timeout'))
  const again = () => mailbox.ask({ bot: 'Orion', subject: 's', body: 'b', chatMode: 'home', chatId: null }, 'id-1')
  await assert.rejects(again())
  f.deliver('term_1', answerMail('msg_lost', 'Orion', 'done'))
  await tick()
  assert.deepEqual(answers.map((a) => [a.bot, a.answer.text]), [['Orion', 'done']])
  const send = f.cli.send
  f.cli.send = async (r) => (await send.call(f.cli, r), 'msg_lost') // what Orca does with an id it knows
  await again()
  assert.deepEqual(mailbox.pendingBots(), ['Atlas'])
  await mailbox.dispose()
})

test('stopped in the middle of a send: its answer is still heard after the restart', async () => {
  const first = setup()
  await first.mailbox.load()
  first.f.cli.sendGate = gate()
  void ask(first.mailbox, 'Orion').catch(() => {})
  await tick()
  const next = setup({ journal: structuredClone(first.s.data[JOURNAL_KEY]) as Journal })
  await next.mailbox.load()
  next.f.deliver('term_1', answerMail('msg_9', 'Orion', 'done'))
  await tick()
  assert.deepEqual(next.answers.map((a) => a.answer.text), ['done'])
  await next.mailbox.dispose()
  first.f.cli.sendGate.open()
})

test('an id Orca already took from a mailbox that is gone counts as sent, not as a failure', async () => {
  const { f, mailbox } = setup()
  await mailbox.load()
  f.cli.sendErrors.push(new FakeCliError('request_mismatch'))
  assert.equal(await mailbox.ask({ bot: 'Orion', subject: 's', body: 'b', chatMode: 'home', chatId: null }, 'id-1'), '')
  assert.deepEqual(mailbox.pendingBots(), [])
  await mailbox.dispose()
})
