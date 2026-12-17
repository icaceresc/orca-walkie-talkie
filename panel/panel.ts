// The Walkie Talkie for Orca panel, focus mode: the selected bot as a big medal in a carousel, a ring
// that follows the voice while Windows voice typing listens, the answer in large text, the
// message box voice typing types into, PlayStation-style hints and short sounds. All work goes
// to the worker through `orca.plugin.request`; no network.
import type { BotView, WalkieState, SendOutcome } from '../src/protocol.ts'
import { actionFor, type PanelAction } from './keys.ts'
import { markdown, show } from './markdown.ts'
import { chime, hueFor, hueOfHex, initialOf, MicMeter, scalePicture } from './look.ts'
import { langOfLocale, t, voiceLabel, type Lang, type MessageKey } from './i18n.ts'
import { draftForLine, guideFor, hintFor, phaseOf, STEPS, statusLine, stepStates, type EnginePhase, type Phase } from './phase.ts'

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T

/** The interface language: the worker's (Orca's, or the one the setting forces); until it speaks, Orca's own. */
let lang: Lang = langOfLocale(orca.locale)
let paintedLang: Lang | null = null
/** The panel's fixed text: every element marked data-i18n*, in `lang`. */
function paintStatic(): void {
  if (paintedLang === lang) return
  paintedLang = lang
  document.documentElement.lang = lang
  for (const el of Array.from(document.querySelectorAll<HTMLElement>('[data-i18n]'))) el.textContent = t(lang, el.dataset.i18n as MessageKey)
  for (const el of Array.from(document.querySelectorAll<HTMLElement>('[data-i18n-title]'))) el.title = t(lang, el.dataset.i18nTitle as MessageKey)
  for (const el of Array.from(document.querySelectorAll<HTMLElement>('[data-i18n-aria]'))) el.setAttribute('aria-label', t(lang, el.dataset.i18nAria as MessageKey))
  for (const el of Array.from(document.querySelectorAll<HTMLTextAreaElement>('[data-i18n-placeholder]'))) el.placeholder = t(lang, el.dataset.i18nPlaceholder as MessageKey)
}

const app = $('app')
const nameEl = $('name')
const specialtyEl = $('specialty')
const countEl = $('count')
const box = $<HTMLTextAreaElement>('draft')
const statusEl = $('status')
const answerEl = $('answer')
/** The answer on screen, as the bot wrote it. */
let shownAnswer = ''
const autoRead = $<HTMLInputElement>('autoread')
const notice = $('notice')
const noticeText = $('notice-text')
const draftForEl = $('draft-for')
const draftForText = $('draft-for-text')
const draftHere = $('draft-here')
const buttons = {
  prev: $<HTMLButtonElement>('prev'),
  next: $<HTMLButtonElement>('next'),
  talk: $<HTMLButtonElement>('talk'),
  send: $<HTMLButtonElement>('send'),
  listen: $<HTMLButtonElement>('listen'),
  cancel: $<HTMLButtonElement>('cancel')
}

const medal = $('medal')
const initialEl = $('initial')
const hero = $('hero')
const prevMedal = $('prev-medal')
const nextMedal = $('next-medal')
const talkLabel = $('talk-label')
const voiceSelect = $<HTMLSelectElement>('voice')
const guideEl = $('guide')
const guideToggle = $<HTMLButtonElement>('guide-toggle')
const micEl = $('mic')
const speed = $<HTMLButtonElement>('speed')
const chatRow = $('chat')
const chatTitle = $('chat-title')
const askBox = $('ask')
const askBot = $('ask-bot')
const askPending = $('ask-pending')
const askContext = $('ask-context')
const askDecisions = $('ask-decisions')
const askHint = $('ask-hint')
const sendLabel = $('send-label')
const listenLabel = $('listen-label')
const cancelLabel = $('cancel-label')
const hintCircle = $('hint-circle')
const hintCircleText = $('hint-circle-text')
const statusHint = $('status-hint')
const stepEls = Object.fromEntries(STEPS.map((step) => [step, document.querySelector<HTMLElement>(`[data-step="${step}"]`)!]))

const GLYPH_CROSS =
  '<span class="glyph cross mini" aria-hidden="true"><svg viewBox="0 0 16 16" width="10" height="10" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M4 4l8 8M12 4l-8 8"/></svg></span>'
const GLYPH_SQUARE =
  '<span class="glyph square mini" aria-hidden="true"><svg viewBox="0 0 16 16" width="10" height="10" fill="none" stroke="currentColor" stroke-width="2.2"><rect x="3.5" y="3.5" width="9" height="9" rx="1.4"/></svg></span>'

const GLYPH_TRIANGLE =
  '<span class="glyph triangle mini" aria-hidden="true"><svg viewBox="0 0 16 16" width="10" height="10" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linejoin="round"><path d="M8 3.2l5 8.8H3z"/></svg></span>'

const GLYPH_CIRCLE =
  '<span class="glyph circle mini" aria-hidden="true"><svg viewBox="0 0 16 16" width="10" height="10" fill="none" stroke="currentColor" stroke-width="2.2"><circle cx="8" cy="8" r="4.6"/></svg></span>'

/** A bot's Orca picture (scaled small) and color; `null` image: it has none, the initial is shown. */
type Portrait = { color: string | null; image: string | null }
const portraits = new Map<string, Portrait>()
const loading = new Set<string>()

/** Asks the worker for a bot's picture once; repaints when it arrives. */
function loadPortrait(name: string): void {
  // `name` is the bot's key here and in hueOf.
  if (portraits.has(name) || loading.has(name)) return
  loading.add(name)
  void (async () => {
    try {
      const got = (await orca.plugin.request('avatar.get' as never, { name } as never, { timeoutMs: 30_000 } as never)) as { color: string | null; image: string | null }
      const image = got.image ? await scalePicture(got.image) : null
      portraits.set(name, { color: got.color, image })
    } catch {
      portraits.set(name, { color: null, image: null })
    } finally {
      loading.delete(name)
      if (state) render(state)
    }
  })()
}

/** The bot's hue: its Orca color when it has one, else one made from its name. */
const hueOf = (name: string): number => hueOfHex(portraits.get(name)?.color ?? null) ?? hueFor(name)

let state: WalkieState | null = null
let lastAnswerAt = 0
let lastStatus = ''
/** The draft the worker last knew from this panel, and the panel's edit counter. */
let synced = ''
let revision = 0
/** When the person last typed, and whether a message came to the box that is not shown yet. */
let typedAt = 0
let unseen = false
const TYPING_MS = 1_500
let lastFocusAt = 0
/** A local message that stays until the next action (e.g. the box could not take focus). */
let hint: string | null = null

/** The phase the screen shows now (listening, transcribing, thinking, ...). */
let phase: Phase = 'idle'
let enginePhase: EnginePhase = 'idle'

/**
 * Sets the phase and what each button does in it: the buttons' words, the dimmed ones (nothing to
 * do right now), the stepper and the line under the status. One place, so they never disagree.
 */
function updateGuide(): void {
  const next = phaseOf({ state, listening, engine: enginePhase })
  if (next !== phase) {
    phase = next
    app.dataset.phase = phase
  }
  const input = {
    phase,
    hasText: Boolean(box.value.trim()),
    aside: Boolean(state?.draftFor?.aside),
    // A chat still being read, or that could not be, has something for Triangle too.
    hasAnswer: Boolean(state?.answer || state?.reading || state?.unread),
    canRetry: Boolean(state?.ask?.decisions.every((d) => d.picked)),
    speaking: Boolean(state?.speaking),
    canAccept: Boolean(state?.ask?.canAccept),
    askMulti: Boolean(state?.ask?.decisions[state.ask.current]?.multi),
    askTicked: state?.ask?.decisions[state.ask.current]?.ticked.length ?? 0
  }
  const guide = guideFor(input, lang)
  const accepting = Boolean(state?.ask && (!input.hasText || input.aside) && !listening)
  buttons.send.dataset.accept = accepting ? 'true' : 'false'
  talkLabel.textContent = guide.talk ?? t(lang, 'verb.talk')
  sendLabel.textContent = guide.send ?? t(lang, 'verb.send')
  listenLabel.textContent = guide.listen ?? t(lang, 'verb.listen')
  // The Circle button names the one thing it does now; with nothing to do it is off, like Triangle.
  cancelLabel.textContent = guide.cancel ?? t(lang, 'verb.cancel')
  hintCircleText.textContent = guide.cancel ? guide.cancel.toLowerCase() : ''
  hintCircle.style.visibility = guide.cancel ? 'visible' : 'hidden'
  askHint.dataset.draft = input.hasText && !input.aside ? 'true' : 'false'
  // A button with nothing to do is off; the guide decides, so the label and the button never disagree.
  buttons.listen.disabled = !guide.listen
  buttons.cancel.disabled = !guide.cancel
  buttons.talk.dataset.idle = guide.talk ? 'false' : 'true'
  buttons.send.dataset.idle = guide.send ? 'false' : 'true'
  buttons.listen.dataset.idle = guide.listen ? 'false' : 'true'
  buttons.cancel.dataset.idle = guide.cancel ? 'false' : 'true'
  const states = stepStates(phase)
  for (const step of STEPS) stepEls[step].dataset.state = states[step]
  setHint(hintFor(input, lang))
}

const GLYPH_CLASS: Record<string, string> = { '□': 'square', '✕': 'cross', '△': 'triangle', '○': 'circle', '★': 'star' }
let hintShown = ''
/** The line under the status, with each controller glyph in its own colour. */
function setHint(text: string): void {
  if (text === hintShown) return
  hintShown = text
  const parts = text.split(/([□✕△○★])/).filter(Boolean)
  statusHint.replaceChildren(
    ...parts.map((part) => {
      const kind = GLYPH_CLASS[part]
      if (!kind) return document.createTextNode(part)
      const span = document.createElement('span')
      span.className = `hint-glyph ${kind}`
      span.textContent = part
      return span
    })
  )
}

function render(next: WalkieState): void {
  app.removeAttribute('aria-busy')
  const bots = next.bots
  const index = bots.findIndex((b) => b.key === next.selected)
  const bot = index >= 0 ? bots[index] : null
  const previous = state
  state = next
  if (next.lang && next.lang !== lang) lang = next.lang
  paintStatic()
  const prevIndex = previous ? previous.bots.findIndex((b) => b.key === previous.selected) : -1
  if (previous && bot && previous.selected !== next.selected && prevIndex >= 0) {
    const forward = index === (prevIndex + 1) % bots.length
    hero.classList.remove('swap-next', 'swap-prev')
    void hero.offsetWidth
    hero.classList.add(forward ? 'swap-next' : 'swap-prev')
    chime('switch')
  }
  // The neighbours are the ones the L1/R1 keys reach: paused bots are skipped, as in the core's step().
  const active = bots.filter((b) => !b.paused)
  const at = active.findIndex((b) => b.key === next.selected)
  const near = (d: number) => (!active.length ? null : at < 0 ? active[0] : active.length > 1 ? active[(((at + d) % active.length) + active.length) % active.length] : null)
  /** The medal shows the bot's Orca picture; its initial on a color until the picture is here (or if it has none). */
  const paint = (el: HTMLElement, own: BotView | null, initial?: HTMLElement) => {
    const name = own?.key ?? null
    const image = name ? portraits.get(name)?.image ?? null : null
    if (name) loadPortrait(name)
    const letter = own ? initialOf(own.name) : ''
    if (initial) initial.textContent = image ? '' : name ? letter : '·'
    else el.textContent = image ? '' : letter
    el.style.setProperty('--h', String(name ? hueOf(name) : 220))
    el.style.backgroundImage = image ? `url("${image}")` : ''
    el.classList.toggle('pic', !!image)
    el.style.visibility = name ? 'visible' : 'hidden'
  }
  const prevBot = near(-1)
  const nextBot = near(1)
  paint(prevMedal, prevBot)
  paint(nextMedal, nextBot)
  paint(medal, bot, initialEl)
  medal.style.visibility = 'visible'
  buttons.prev.dataset.asking = prevBot?.asking ? 'true' : 'false'
  buttons.next.dataset.asking = nextBot?.asking ? 'true' : 'false'
  buttons.prev.dataset.waiting = prevBot && next.waitingFor.includes(prevBot.key) ? 'true' : 'false'
  buttons.next.dataset.waiting = nextBot && next.waitingFor.includes(nextBot.key) ? 'true' : 'false'
  document.documentElement.style.setProperty('--hue', String(bot ? hueOf(bot.key) : 220))
  renderVoice(next, bot?.key ?? null)
  renderAsk(next, bot?.name ?? null)
  micEl.hidden = !next.mic
  micEl.textContent = t(lang, 'panel.mic', { mic: next.mic })
  speed.textContent = `${1 + next.rate / 100}×`
  chatRow.hidden = !next.chat
  if (next.chat) {
    chatTitle.textContent = `${next.chat.title}${next.chat.total > 1 ? ` · ${next.chat.index + 1}/${next.chat.total}` : ''}`
    chatTitle.title = next.chat.title
  }
  nameEl.textContent = bot ? bot.name : t(lang, bots.length ? 'panel.pickBot' : 'panel.noBots')
  specialtyEl.textContent = bot ? bot.specialty : ''
  specialtyEl.title = bot ? bot.specialty : ''
  countEl.textContent = bot ? `${index + 1} / ${bots.length}${bot.server ? ` · ${bot.server}` : ''}${bot.away ? ` · ${t(lang, 'panel.away')}` : ''}${bot.paused ? ` · ${t(lang, 'panel.paused')}` : ''}` : ''
  const canCycle = bots.filter((b) => !b.paused).length > 1
  buttons.prev.disabled = !canCycle
  buttons.next.disabled = !canCycle

  // The worker cleared or changed the draft (a send from a shortcut): follow it, unless the
  // person typed since.
  if (next.draft !== synced && box.value === synced) {
    // A message that comes back must not land under the fingers of someone typing: it shows when they pause.
    if (next.draft && document.activeElement === box && Date.now() - typedAt < TYPING_MS) {
      unseen = true
      setTimeout(() => state && render(state), TYPING_MS)
    } else {
      box.value = next.draft
      synced = next.draft
      unseen = false
    }
  }
  // Keep counting from the worker's revision (it outlives a panel reload): a revision is sent once.
  revision = Math.max(revision, next.revision)
  buttons.send.disabled = !bot || next.status === 'sending'
  const askingNow = Boolean(next.ask && bot)
  app.dataset.asking = askingNow ? 'true' : 'false'
  statusEl.dataset.asking = askingNow ? 'true' : 'false'
  statusEl.dataset.status = next.status
  app.dataset.status = next.status
  updateGuide()
  if (next.status !== lastStatus) {
    if (next.status === 'waiting' && lastStatus === 'sending') chime('sent')
    if (next.status === 'sending' || next.status === 'waiting' || next.status === 'speaking') hint = null
    lastStatus = next.status
  }
  showStatus()
  const answerText = next.answer?.text ?? ''
  if (shownAnswer !== answerText) {
    shownAnswer = answerText
    answerEl.replaceChildren()
    show(markdown(answerText), answerEl)
    answerEl.scrollTop = 0
  }
  if (next.answer && next.answer.at !== lastAnswerAt) {
    // An answer that arrived in the chat on screen, not what another chat already said.
    if (next.answer.arrived && previous && previous.selected === next.selected && previous.chat?.id === next.chat?.id) {
      // An answer that arrives is what matters now.
      guideWanted = null
      chime('answer')
      answerEl.classList.remove('fresh')
      void answerEl.offsetWidth
      answerEl.classList.add('fresh')
    }
    lastAnswerAt = next.answer.at
  }
  showGuide()
  answerEl.dataset.empty = !bot ? '' : next.reading ? t(lang, 'status.readingChat') : next.unread ? t(lang, 'panel.chatUnread') : t(lang, 'panel.answerHere', { bot: bot.name })
  answerEl.setAttribute('aria-busy', String(next.reading))
  // Stop applies to anything being read: another bot's answer or a bot name too.
  updateCancel()
  autoRead.checked = next.autoRead
  const forWhom = draftForLine(next.draftFor, next.draftsWaiting, lang, next.draftsWaitingFor)
  draftForEl.hidden = !forWhom
  draftForText.textContent = forWhom ?? ''
  draftHere.hidden = !next.draftFor?.elsewhere || !next.draft.trim()
  notice.hidden = !next.notice
  noticeText.textContent = next.notice ?? ''
  if (next.focus && next.focus.at !== lastFocusAt) takeFocus(next.focus.at)
}

/** The language the voice picker's labels are in now. */
let voiceShown: Lang | null = null
/** The voice picker: the voices to choose from, the selected bot's one marked. */
function renderVoice(s: WalkieState, bot: string | null): void {
  if (voiceSelect.options.length !== s.voiceOptions.length || voiceShown !== lang) {
    voiceShown = lang
    voiceSelect.replaceChildren(
      ...s.voiceOptions.map((v) => {
        const option = document.createElement('option')
        option.value = v.id
        option.textContent = `${voiceLabel(v.label, lang)} · ${t(lang, v.gender === 'f' ? 'panel.female' : 'panel.male')}`
        return option
      })
    )
  }
  const own = s.bots.find((b) => b.key === bot)?.voice ?? ''
  if (document.activeElement !== voiceSelect && voiceSelect.value !== own) voiceSelect.value = own
  voiceSelect.disabled = !bot
}

/** The bot's question: the decision on screen with its options (the recommended one starred, the highlighted one outlined) and what each button does. */
let askShown = ''
function renderAsk(s: WalkieState, bot: string | null): void {
  const ask = s.ask
  askBox.hidden = !ask || !bot
  if (!ask || !bot) {
    askShown = ''
    return
  }
  const signature = JSON.stringify([bot, ask.eventId, ask.decisions, ask.current, ask.cursor, ask.pending, lang])
  if (signature === askShown) return
  if (!askShown || !askShown.includes(ask.eventId)) chime('answer')
  askShown = signature
  askBot.textContent = bot
  askPending.textContent = ask.pending > 1 ? ` · ${t(lang, 'panel.askPending', { total: String(ask.pending) })}` : ''
  askContext.textContent = ask.context
  askContext.hidden = !ask.context
  const total = ask.decisions.length
  const index = Math.min(ask.current, total - 1)
  const d = ask.decisions[index]
  const nodes: HTMLElement[] = []
  if (total > 1) {
    // "1 of 2": the place in the card; the arrows (or the D-pad's left and right) change the question.
    const bar = document.createElement('div')
    bar.className = 'ask-nav'
    const prev = document.createElement('button')
    prev.type = 'button'
    prev.className = 'ask-step'
    prev.textContent = '‹'
    prev.setAttribute('aria-label', t(lang, 'panel.prev'))
    prev.addEventListener('click', () => void call('ask.goto', { index: (index + total - 1) % total }))
    const place = document.createElement('span')
    place.className = 'ask-of'
    place.textContent = t(lang, 'panel.askOf', { n: String(index + 1), total: String(total) })
    const dots = document.createElement('span')
    dots.className = 'ask-dots'
    ask.decisions.forEach((x, i) => {
      const dot = document.createElement('button')
      dot.type = 'button'
      dot.className = 'ask-dot'
      dot.dataset.current = i === index ? 'true' : 'false'
      dot.dataset.done = x.picked ? 'true' : 'false'
      dot.title = `${t(lang, 'panel.askTab', { n: String(i + 1) })}${x.picked ? ` · ${t(lang, 'panel.askPicked')}` : ''}`
      dot.addEventListener('click', () => void call('ask.goto', { index: i }))
      dots.append(dot)
    })
    const next = document.createElement('button')
    next.type = 'button'
    next.className = 'ask-step'
    next.textContent = '›'
    next.setAttribute('aria-label', t(lang, 'panel.next'))
    next.addEventListener('click', () => void call('ask.goto', { index: (index + 1) % total }))
    bar.append(prev, place, dots, next)
    nodes.push(bar)
  }
  const block = document.createElement('div')
  block.className = 'decision'
  const q = document.createElement('p')
  q.className = 'ask-q'
  q.textContent = d.question
  block.append(q)
  if (d.multi) {
    const note = document.createElement('p')
    note.className = 'ask-multi'
    note.textContent = t(lang, 'panel.askMulti')
    block.append(note)
  }
  const row = document.createElement('div')
  row.className = 'options'
  d.options.forEach((o, at) => {
    const b = document.createElement('button')
    b.type = 'button'
    const ticked = d.ticked.includes(at)
    const chosen = Boolean(d.picked?.length === 1 && d.picked[0] === o.label)
    b.className = ['option', o.recommended ? 'recommended' : '', at === ask.cursor ? 'cursor' : '', ticked ? 'ticked' : '', chosen ? 'chosen' : ''].filter(Boolean).join(' ')
    if (d.multi) {
      b.setAttribute('role', 'checkbox')
      b.setAttribute('aria-checked', ticked ? 'true' : 'false')
      const box = document.createElement('span')
      box.className = 'option-box'
      box.setAttribute('aria-hidden', 'true')
      box.textContent = ticked ? '☑' : '☐'
      b.append(box)
    }
    if (o.recommended) {
      const star = document.createElement('span')
      star.className = 'option-star'
      star.setAttribute('aria-hidden', 'true')
      star.textContent = '★'
      b.append(star)
    }
    const label = document.createElement('span')
    label.textContent = o.label
    b.append(label)
    b.title = t(lang, o.recommended ? 'panel.optionMarked' : 'panel.optionChoose')
    b.addEventListener('click', () => void call('ask.choose', { index, label: o.label, eventId: ask.eventId }))
    row.append(b)
  })
  block.append(row)
  if (d.picked && !d.multi) {
    const done = document.createElement('p')
    done.className = 'ask-picked'
    done.textContent = `${t(lang, 'panel.askPicked')}: ${d.picked.join(', ')}`
    block.append(done)
  }
  if (d.multi && d.ticked.length) {
    const ok = document.createElement('button')
    ok.type = 'button'
    ok.className = 'ask-confirm'
    ok.textContent = `${t(lang, 'panel.askConfirmButton')} (${d.ticked.length})`
    ok.addEventListener('click', () => void call('ask.submit', { eventId: ask.eventId }))
    block.append(ok)
  }
  nodes.push(block)
  askDecisions.replaceChildren(...nodes)
  const chooseText = d.multi ? 'panel.askTick' : 'panel.askChoose'
  askHint.innerHTML = [
    total > 1 || d.options.length > 1 ? `<span class="ask-hint-item">↕${total > 1 ? '↔' : ''} ${t(lang, 'panel.askMove')}</span>` : '',
    ask.canAccept ? `<span class="ask-hint-item accept">${GLYPH_CROSS} ${t(lang, chooseText)}</span>` : '',
    d.multi && d.ticked.length ? `<span class="ask-hint-item">${GLYPH_TRIANGLE} ${t(lang, 'panel.askConfirm')}</span>` : '',
    `<span class="ask-hint-item">${GLYPH_SQUARE} ${t(lang, ask.canAccept ? 'panel.askSpeak' : 'panel.askSpeakOrTap')}</span>`,
    `<span class="ask-hint-item">${GLYPH_CIRCLE} ${t(lang, 'panel.askNo')}</span>`
  ].join('')
}

/** The status line: a local hint, else what the bot is doing. */
function showStatus(): void {
  const s = state
  const line = hint ?? (listening && enginePhase === 'loading' ? t(lang, 'panel.loadingListening') : phaseHint) ?? (s ? statusLine(s, listening, lang) : '')
  statusEl.textContent = line
  statusEl.title = line
  const busy = !hint && !phaseHint && !!s && (s.status === 'sending' || s.status === 'waiting')
  statusEl.classList.toggle('dots', busy)
}

async function call<T = WalkieState>(name: string, input?: unknown): Promise<T | null> {
  try {
    const answer = (await orca.plugin.request(name as never, input as never, { timeoutMs: 60_000 } as never)) as T
    const s = answer && typeof answer === 'object' && 'state' in (answer as object) ? (answer as unknown as { state: WalkieState }).state : answer
    if (s && typeof s === 'object' && 'bots' in (s as object)) render(s as unknown as WalkieState)
    return answer
  } catch (error) {
    statusEl.dataset.status = 'error'
    statusEl.textContent = t(lang, 'panel.failed', { error: (error as Error).message })
    statusEl.title = statusEl.textContent
    return null
  }
}

/** Every edit goes to the worker at once, so Orca's Send shortcut sends what the box shows. */
function syncDraft(): void {
  if (box.value === synced) return
  synced = box.value
  void call('draft.set', { text: box.value, revision: ++revision, ...(unseen ? { unseen } : {}) })
  unseen = false
}

/**
 * Talk: focuses the message box. Dictation is the person's own Win+H (one controller button with
 * DSX); the plugin never presses keys.
 */
function takeFocus(at = 0): void {
  if (at) lastFocusAt = at
  window.focus()
  box.focus()
  box.setSelectionRange(box.value.length, box.value.length)
  const focused = document.hasFocus() && document.activeElement === box
  if (at) void call('focus.done', { focused })
  hint = focused ? null : t(lang, 'panel.notInFront')
  showStatus()
}

/** Cancel (Circle) applies to a recording, an unsent message or a reading (see updateGuide). */
function updateCancel(): void {
  updateGuide()
}

let listening = false
/** The local engine is the one listening (the panel's own meter is not needed). */
let localListening = false
/** The text of the box when a local recording started; the live preview goes after it. */
let previewBase: string | null = null
let phaseHint: string | null = null
let smoothLevel = 0
const meter = new MicMeter((level) => app.style.setProperty('--level', level.toFixed(3)))
function setListening(on: boolean, local = false): void {
  if (on === listening) return
  listening = on
  localListening = on && local
  app.dataset.listening = on ? 'true' : 'false'
  hint = null
  if (on) {
    chime('listen')
    if (local) {
      previewBase = box.value
      smoothLevel = 0
    } else {
      void meter.start().then(() => {
        // Voice typing types where the focus is: keep it in the box.
        if (listening && document.activeElement !== box) box.focus()
      })
    }
  } else {
    meter.stop()
    app.style.setProperty('--level', '0')
    // The live preview goes; the final words arrive through the worker's draft.
    if (previewBase !== null) {
      box.value = synced
      previewBase = null
    }
  }
  updateGuide()
  updateCancel()
  showStatus()
}

/** The local engine's own states: loading the model (first use) and transcribing. */
let phaseGuard: ReturnType<typeof setTimeout> | undefined
function setPhase(reported: string): void {
  // A worker that reloaded mid-transcription never says "idle": the panel lets go by itself.
  clearTimeout(phaseGuard)
  if (reported === 'loading' || reported === 'transcribing') phaseGuard = setTimeout(() => setPhase('idle'), 120_000)
  enginePhase = reported === 'loading' ? 'loading' : reported === 'transcribing' ? 'transcribing' : 'idle'
  phaseHint = reported === 'loading' ? t(lang, 'panel.loadingModel') : reported === 'transcribing' ? t(lang, 'panel.transcribing') : null
  updateGuide()
  showStatus()
}

async function run(action: PanelAction): Promise<void> {
  hint = null
  switch (action) {
    case 'talk':
      // The worker shows the panel, has the box take focus and turns voice typing on (or, while
      // it listens, turns it off and sends).
      {
        const r = await call<{ result: string; listening: boolean }>('talk')
        if (r && !r.listening && !listening && /not in front|could not take focus|press Win\+H/.test(r.result)) {
          hint = t(lang, 'panel.noDictation')
          showStatus()
        }
      }
      return
    case 'send': {
      // While it listens, Send ends the recording first (the worker transcribes, then sends).
      if (listening) {
        await call('talk')
        return
      }
      // The box is the truth while the panel is in use: send exactly what it shows now.
      const text = box.value
      // Words that lost their destination are not for the question on screen: the press is the question's.
      if (!text.trim() || (state?.draftFor?.aside && text === synced)) {
        // Nothing typed: Cross accepts the bot's marked option when it asked something.
        if (state?.ask) {
          await call('ask.accept', { eventId: state.ask.eventId })
          return
        }
        hint = t(lang, 'panel.nothingToSend')
        showStatus()
        return
      }
      syncDraft()
      const result = await call<{ outcome: SendOutcome; state: WalkieState }>('send', { text, revision, eventId: state?.ask?.eventId ?? null })
      if (result?.outcome === 'busy' || result?.outcome === 'already' || result?.outcome === 'returned') {
        hint = t(lang, result.outcome === 'busy' ? 'panel.stillSending' : result.outcome === 'already' ? 'panel.alreadySent' : 'panel.draftNew')
        showStatus()
      }
      // Sent (by this press or the shortcut of the same one): clear only what was sent; text typed
      // meanwhile, or a failed send, stays.
      if ((result?.outcome === 'sent' || result?.outcome === 'already' || result?.outcome === 'answered' || result?.outcome === 'picked') && box.value === text) {
        box.value = ''
        syncDraft()
      }
      return
    }
    case 'listen':
      // A multiple question with options ticked: Triangle confirms them instead of reading again.
      if (state?.ask && (!box.value.trim() || state.draftFor?.aside) && !listening && state.ask.decisions[state.ask.current]?.multi && state.ask.decisions[state.ask.current].ticked.length) {
        await call('ask.submit', { eventId: state.ask.eventId })
        return
      }
      await call('listen')
      return
    case 'stop':
      await call('stop')
      return
    case 'cancel':
      await call('cancel')
      return
    case 'previousBot':
      await call('bot.step', { delta: -1 })
      return
    case 'nextBot':
      await call('bot.step', { delta: 1 })
      return
  }
}

const ARROWS: Record<string, 'left' | 'right' | 'up' | 'down'> = { ArrowLeft: 'left', ArrowRight: 'right', ArrowUp: 'up', ArrowDown: 'down' }
document.addEventListener('keydown', (e) => {
  // The arrow keys move on a question like the D-pad does, unless the person is typing or choosing a voice.
  const arrow = ARROWS[e.key]
  const target = e.target as HTMLElement | null
  const typing = Boolean(target && (target === box || target.tagName === 'SELECT' || target.tagName === 'INPUT' || target.isContentEditable))
  if (arrow && state?.ask && !typing && !e.ctrlKey && !e.altKey && !e.shiftKey && !e.metaKey) {
    e.preventDefault()
    void call('ask.move', { direction: arrow })
    return
  }
  const action = actionFor({
    code: e.code,
    key: e.key,
    ctrlKey: e.ctrlKey,
    altKey: e.altKey,
    shiftKey: e.shiftKey,
    metaKey: e.metaKey,
    repeat: e.repeat,
    isComposing: e.isComposing,
    altGraph: e.getModifierState('AltGraph')
  })
  if (!action) return
  if (action === 'stop' && !state?.speaking) return
  // This press is the panel's: Orca's shortcut for it, if it also fires, is dropped.
  e.preventDefault()
  e.stopPropagation()
  void run(action)
})

box.addEventListener('input', () => {
  typedAt = Date.now()
  syncDraft()
  updateGuide()
  updateCancel()
})
buttons.prev.addEventListener('click', () => void run('previousBot'))
buttons.next.addEventListener('click', () => void run('nextBot'))
$('prev-chat').addEventListener('click', () => void call('chat.step', { delta: -1 }))
$('next-chat').addEventListener('click', () => void call('chat.step', { delta: 1 }))
buttons.talk.addEventListener('click', () => void run('talk'))
buttons.send.addEventListener('click', () => void run('send'))
buttons.listen.addEventListener('click', () => void run('listen'))
buttons.cancel.addEventListener('click', () => void run('cancel'))
voiceSelect.addEventListener('change', () => {
  if (state?.selected) void call('voice.set', { bot: state.selected, voice: voiceSelect.value })
})
/** Opened or closed by hand; until then the guide shows while there is no answer or question to show. */
let guideWanted: boolean | null = null
function showGuide(): void {
  const open = guideWanted ?? Boolean(state?.selected && !state.answer && !state.ask && !state.reading && !state.unread)
  guideEl.hidden = !open
  answerEl.hidden = open
  guideToggle.setAttribute('aria-expanded', String(open))
}
guideToggle.addEventListener('click', () => {
  guideWanted = guideEl.hidden
  showGuide()
})
const SPEEDS = [0, 25, 50, 100]
speed.addEventListener('click', () => void call('rate.set', { rate: SPEEDS.find((r) => r > (state?.rate ?? 0)) ?? SPEEDS[0] }))
autoRead.addEventListener('change', () => void call('autoRead.set', { value: autoRead.checked }))
draftHere.addEventListener('click', () => void call('draft.here'))
$('notice-close').addEventListener('click', () => void call('notice.dismiss'))

orca.plugin.on('state', (next) => render(next as WalkieState))
orca.plugin.on('listening', (payload) => {
  const p = payload as { on: boolean; local?: boolean }
  setListening(p.on, p.local === true)
})
orca.plugin.on('level', (payload) => {
  if (!localListening) return
  smoothLevel = smoothLevel * 0.68 + Math.min(1, (payload as { rms: number }).rms * 8) * 0.32
  app.style.setProperty('--level', smoothLevel.toFixed(3))
})
orca.plugin.on('partial', (payload) => {
  if (!localListening || previewBase === null) return
  const words = (payload as { text: string }).text.trim()
  box.value = previewBase.trimEnd() ? `${previewBase.trimEnd()} ${words}` : words
  box.scrollTop = box.scrollHeight
  updateGuide()
})
const DONE_WORD = { discarded: 'panel.discarded', deleted: 'panel.deleted', stopped: 'panel.stopped' } as const
/** A word that shows for two seconds in the status line. */
function flash(said: string): void {
  hint = said
  showStatus()
  setTimeout(() => {
    if (hint === said) {
      hint = null
      showStatus()
    }
  }, 2000)
}
orca.plugin.on('cancelled', (payload) => {
  chime('cancel')
  flash(t(lang, DONE_WORD[(payload as { what?: keyof typeof DONE_WORD }).what ?? 'discarded'] ?? 'panel.done'))
})
orca.plugin.on('decided', () => {
  chime('cancel')
  flash(t(lang, 'panel.rejected'))
})
orca.plugin.on('phase', (payload) => setPhase((payload as { phase: string }).phase))
orca.plugin.on('focus', (payload) => {
  const f = payload as { at: number }
  if (f.at !== lastFocusAt) {
    if (!listening) chime('open')
    takeFocus(f.at)
  }
})

// The time a slow answer takes goes on counting between two states.
setInterval(() => {
  if (state?.status === 'waiting') showStatus()
}, 5_000)

const VISIBLE_PING_MS = 1_000
/** The page has a place on screen: a hidden tab or a closed sidebar may keep it alive with no size. */
let placed = true
const seen = () => document.visibilityState === 'visible' && placed && innerWidth > 0 && innerHeight > 0
// Tell the worker whether the panel can be seen: a press only answers a question then.
const reportVisible = () => void call('ui.visible', { visible: seen() })
document.addEventListener('visibilitychange', reportVisible)
addEventListener('resize', reportVisible)
addEventListener('pagehide', () => void call('ui.visible', { visible: false }))
new IntersectionObserver((entries) => {
  placed = entries[entries.length - 1]?.isIntersecting !== false
  reportVisible()
}).observe(document.documentElement)
// A panel that was closed stops saying so: the worker takes a silence of a few seconds as hidden.
setInterval(reportVisible, VISIBLE_PING_MS)

paintStatic()
// The worker pushes every change, but a panel that missed the first push (or opened while the worker was busy)
// must not stay on "No bots": until it has bots it asks for the state again.
setInterval(() => {
  if (!state || !state.bots.length) void call('state.get')
}, 4_000)
void (async () => {
  // Tell the worker Orca's language (it keeps it for its messages), then ask for the state.
  await call('ui.locale', { locale: orca.locale ?? '' })
  reportVisible()
  const first = await call('state.get')
  const on = await call<{ on: boolean; local?: boolean; phase?: string }>('listening.get')
  if (on) {
    setListening(on.on, on.local === true)
    if (on.phase && on.phase !== 'idle') setPhase(on.phase)
  }
  if (first) {
    box.value = first.draft
    synced = first.draft
    updateGuide()
    if (!first.bots.length) void call('bots.refresh')
  }
})()
