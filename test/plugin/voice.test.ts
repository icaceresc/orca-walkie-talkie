// Talking and listening from the controller (criteria 1 to 6 and 17).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { RunResult } from '../../src/bots.ts'
import { isSend, nextPress, question, refused, sends, settle, sleep, withWalkie, type Options } from './harness.ts'

const ok = (result: unknown): RunResult => ({ code: 0, stdout: JSON.stringify({ ok: true, result }), stderr: '' })
/** A voice that reads until it is stopped or `finish`ed, as the real one does. */
function slowVoice() {
  let end: (done: boolean) => void = () => {}
  const spoken: string[] = []
  const rates: number[] = []
  const voice: NonNullable<Options['voice']> = {
    speak: (text, _lang, settings) => {
      spoken.push(text)
      rates.push(settings.rate)
      return new Promise<boolean>((r) => (end = r))
    },
    stop: () => end(false)
  }
  return { voice, spoken, rates, finish: () => end(true) }
}
const LONG = 'The house is ready. The roof was fixed on Monday. The garden needs water. The kitchen light still fails at night, so somebody should look at the cable. The door is painted. The windows are clean and the floor too, after two days of work.'

test('1: two presses send a message with the panel open, three with it closed', async () => {
  for (const open of [true, false]) {
    await withWalkie({}, async (w) => {
      if (open) await w.show()
      else {
        w.key('open')
        await settle()
        await w.show()
      }
      w.tap('square')
      await settle()
      assert.equal(await w.listening(), true)
      await sleep(320)
      w.tap('square')
      await settle()
      assert.equal(w.sent().length, 1)
    })
  }
})

test('2: the chat is looked up while the person talks, so the send does not wait for it, and no mailbox is opened', async () => {
  await withWalkie({}, async (w) => {
    await w.show()
    w.tap('square')
    await settle()
    const before = w.calls.length
    assert.ok(w.calls.some((c) => c[0] === 'agent' && c[1] === 'read'))
    assert.equal(w.sent().length, 0)
    await sleep(320)
    w.tap('square')
    await settle()
    assert.equal(w.sent().length, 1)
    assert.ok(w.calls.slice(before).findIndex((c) => c[1] === 'send') === 0, 'the first thing asked of Orca is the send')
    assert.ok(!w.calls.some((c) => c[0] === 'terminal' || c[0] === 'orchestration'))
  })
})

test('2: for an answer to a question, the reply mailbox opens while the person talks', async () => {
  await withWalkie({ items: [question('q1')] }, async (w) => {
    await w.show()
    w.tap('square')
    await settle()
    const opened = () => w.calls.filter((c) => c[0] === 'terminal' && c[1] === 'create').length
    assert.deepEqual([opened(), w.sent().length], [1, 0])
    await sleep(320)
    w.tap('square')
    await settle()
    assert.deepEqual([opened(), w.sent().length, w.sent()[0][0]], [1, 1, 'orchestration'])
  })
})

test('2: cold, it records at once, and the controller and the panel say the model is loading', async () => {
  await withWalkie({}, async (w) => {
    await w.show()
    w.loading(true)
    w.tap('square')
    await settle()
    assert.equal(await w.listening(), true)
    assert.ok(w.feedback.includes('loading'))
    assert.ok(!w.feedback.includes('listening'))
    assert.equal(((await w.worker.request('listening.get')) as { phase: string }).phase, 'loading')
    w.loading(false)
    await settle()
    assert.equal(w.feedback.at(-1), 'listening')
    assert.equal(((await w.worker.request('listening.get')) as { phase: string }).phase, 'idle')
  })
})

test('3: Triangle and Circle silence the reading at once and the unsent words stay', async () => {
  for (const button of ['triangle', 'circle'] as const) {
    const v = slowVoice()
    await withWalkie({ voice: v.voice }, async (w) => {
      await w.show()
      await w.worker.request('send', { text: 'hello', revision: 1 })
      w.chats.say('home-Orion', 'All done.')
      await sleep(80)
      assert.equal((await w.state()).speaking, true)
      await w.worker.request('draft.set', { text: 'half a thought', revision: 2 })
      const at = Date.now()
      w.tap(button)
      await settle()
      const s = await w.state()
      assert.equal(s.speaking, false)
      assert.ok(Date.now() - at < 300)
      assert.equal(s.draft, 'half a thought')
      // The next Circle is the one that deletes.
      await sleep(320)
      w.tap('circle')
      await settle()
      assert.equal((await w.state()).draft, '')
    })
  }
})

test('4: the speed is set from the panel, kept, and used by the next reading', async () => {
  const v = slowVoice()
  await withWalkie({ voice: v.voice }, async (w) => {
    for (const rate of [25, 50, 100, 0, 50]) {
      const s = (await w.worker.request('rate.set', { rate })) as { rate: number }
      assert.equal(s.rate, rate)
    }
    w.tap('r1')
    await settle()
    assert.equal(v.rates.at(-1), 50)
    const s = (await w.worker.request('rate.set', { rate: 900 })) as { rate: number }
    assert.equal(s.rate, 50)
  })
})

test('5: a long answer is read in its main part first, and Triangle goes on with the rest', async () => {
  const v = slowVoice()
  await withWalkie({ voice: v.voice }, async (w) => {
    await w.show()
    await w.worker.request('send', { text: 'how is the house', revision: 1 })
    w.chats.say('home-Orion', LONG)
    await sleep(80)
    assert.match(v.spoken[0], /^The house is ready\. The roof was fixed on Monday\. The garden needs water\./)
    assert.doesNotMatch(v.spoken[0], /kitchen/)
    v.finish()
    await settle()
    assert.equal((await w.state()).more, true)
    w.tap('triangle')
    await settle()
    assert.match(v.spoken[1], /^The kitchen light/)
    assert.match(v.spoken[1], /two days of work\.$/)
    v.finish()
    await sleep(320)
    assert.equal((await w.state()).more, false)
    w.tap('triangle')
    await settle()
    assert.match(v.spoken[2], /^The house is ready/)
  })
})

test('5: the hint that there is more is in the language of the answer, else in that of what the person said', async () => {
  const numbers = Array.from({ length: 60 }, (_, i) => `${i + 1}.${i % 5 === 4 ? '\n\n' : ' '}`).join('')
  const spanish = 'La casa está lista. El techo se arregló el lunes. El jardín necesita agua. La luz de la cocina todavía falla y el electricista viene mañana a las nueve para revisarla.\n\n```\nif this is not the one then return all of the other ones\nfor each of them do it with that and this\n```'
  const heard = async (said: string, answer: string, locale: string) => {
    const v = slowVoice()
    await withWalkie({ voice: v.voice }, async (w) => {
      await w.worker.request('ui.locale', { locale })
      await w.show()
      await w.worker.request('send', { text: said, revision: 1 })
      w.chats.say('home-Orion', answer)
      await sleep(80)
    })
    return /Hay más: Triángulo sigue\.$/.test(v.spoken[0]) ? 'es' : /There is more: Triangle goes on\.$/.test(v.spoken[0]) ? 'en' : v.spoken[0]
  }
  assert.equal(await heard('Escribí los números del uno al sesenta', numbers, 'en-US'), 'es', 'numbers tell nothing')
  assert.equal(await heard('Write the numbers up to sixty', numbers, 'es-AR'), 'en')
  assert.equal(await heard('how is the house', spanish, 'en-US'), 'es', 'the answer tells, its code does not')
  assert.equal(await heard('ok', numbers, 'es-AR'), 'es', 'nothing tells: the interface')
})

test('5: a reading that was cut starts over, it does not jump to the rest', async () => {
  const v = slowVoice()
  await withWalkie({ voice: v.voice }, async (w) => {
    await w.show()
    await w.worker.request('send', { text: 'how is the house', revision: 1 })
    w.chats.say('home-Orion', LONG)
    await sleep(80)
    w.tap('triangle')
    await sleep(320)
    assert.equal((await w.state()).more, false)
    w.tap('triangle')
    await settle()
    assert.match(v.spoken[1], /^The house is ready/)
  })
})

test('6: the panel knows which microphone is used', async () => {
  await withWalkie({}, async (w) => {
    await w.show()
    w.micName('Desk microphone')
    await settle()
    assert.equal((await w.state()).mic, 'Desk microphone')
    w.tap('square')
    await settle()
    assert.equal((await w.state()).mic, 'Test microphone')
  })
})

test('17: a slow bot is shown as still working, from what Orca says of its agent', async () => {
  let state = 'working'
  const cli = (args: string[]) =>
    args[1] === 'chats' ? ok({ chats: [{ id: 'c-home', title: 'Home', home: true }] }) : args[1] === 'show' ? ok({ kind: 'chat', places: [{ kind: 'chat', state }] }) : undefined
  await withWalkie({ cli, holdTimersFrom: 10_000 }, async (w) => {
    await w.worker.request('send', { text: 'a long one', revision: 1 })
    assert.equal(typeof (await w.state()).waitingSince, 'number')
    w.fireTimers(20_000)
    await settle()
    assert.equal((await w.state()).agent, 'working')
    state = 'done'
    w.fireTimers(20_000)
    await settle()
    assert.equal((await w.state()).agent, 'done')
  })
})

test('17: a send that fails keeps the words, and Cross sends them again', async () => {
  let down = true
  const cli = (args: string[]) => (isSend(args) && down ? refused('timeout', 'too slow') : undefined)
  await withWalkie({ cli, transcript: 'remind me of the milk' }, async (w) => {
    await w.show()
    w.tap('square')
    await sleep(340)
    w.tap('square')
    await settle()
    let s = await w.state()
    assert.equal(s.status, 'error')
    assert.equal(s.draft, 'remind me of the milk')
    down = false
    await sleep(620) // it just came back: not sent by a press already on its way
    w.tap('cross')
    await settle()
    s = await w.state()
    assert.equal(s.draft, '')
    assert.equal(w.sent().length, 2)
  })
})

test('17: words that answer a question and could not be sent stay in the box, for that question, and Cross sends them again', async () => {
  let down = true
  const cli = (args: string[]) => (isSend(args) && down ? refused('timeout', 'too slow') : undefined)
  await withWalkie({ cli, items: [question('q1')], transcript: 'mañana mejor' }, async (w) => {
    await w.show()
    await sleep(620)
    w.tap('square')
    await sleep(340)
    w.tap('square')
    await settle()
    const s = await w.state()
    assert.equal(s.status, 'error')
    assert.deepEqual([s.draft, s.draftFor?.answers, s.draftFor?.elsewhere], ['mañana mejor', true, false])
    down = false
    await sleep(620)
    w.tap('cross')
    await settle()
    assert.equal((await w.state()).ask, null)
    assert.equal(w.sent().length, 2)
  })
})

test('recording: a muted microphone says which one and what to do, not "nothing to send"', async () => {
  await withWalkie({ transcript: '' }, async (w) => {
    await w.show()
    w.tap('square')
    await settle()
    await nextPress()
    w.tap('square')
    await settle()
    assert.match((await w.state()).notice ?? '', /Test microphone/, `the screen says: ${(await w.state()).notice}`)
  })
})

test('recording: a failed transcription is said, not replaced by "nothing to send"', async () => {
  await withWalkie({ onStop: () => Promise.reject(new Error('model crashed')) }, async (w) => {
    await w.show()
    w.tap('square')
    await settle()
    await nextPress()
    w.tap('square')
    await settle()
    assert.match((await w.state()).notice ?? '', /model crashed/, `the screen says: ${(await w.state()).notice}`)
  })
})

test('recording: when adding to a message cannot be transcribed, the half already there does not leave alone', async () => {
  let broken = false
  const orca = sends()
  await withWalkie({ cli: orca.cli, onStop: () => (broken ? Promise.reject(new Error('model crashed')) : undefined) }, async (w) => {
    await w.show()
    await w.worker.request('draft.set', { text: 'Borrá los registros', revision: 1 })
    w.tap('square') // "…but only the ones older than a week"
    await settle()
    broken = true
    await nextPress()
    w.tap('square')
    await settle()
    assert.equal(orca.list.length, 0, `left without what was being added: ${orca.list[0]?.body.split('\n').at(-1)}`)
  })
})
