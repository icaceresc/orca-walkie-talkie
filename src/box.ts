/**
 * The message box: the words not sent yet, and who they are for. The destination (bot, chat and
 * question, or none) is fixed when the words start and travels with them until they leave or are
 * deleted; looking at another bot never changes it. Words that cannot share the box (another
 * destination, or a failed send while a new message is in it) wait behind it, whole.
 * Plain data, no Orca.
 */
export type Aim = {
  /** The bot's key (src/bots.ts botKey). */
  bot: string
  /** The chat picked for it; null: its main one. */
  chat: { id: string; title: string } | null
  /** The question, and which of its decisions, the words answer; null: they are a message. */
  ask: { eventId: string; decision: number } | null
  /** The question or the chat is gone: the words stay until the person says what to do with them. */
  lost?: 'question' | 'chat'
}
/**
 * A send that may have left. `id`: what Orca knows it by; sent again under it, it never arrives twice.
 * `chat`: it went straight to that chat (`tail`: how that chat ended before), so what is
 * there says whether it arrived; its `id` is empty when Orca did not get to give one.
 */
export type Retry = { id: string; text: string; chat?: { id: string; on?: string; tail: string[]; at?: number; skip?: number } }
/** One message; the same object from its first word until it leaves or is deleted. `retry` goes with any change to it. `stuck`: its bot could not be reached, so it only takes the box while that bot is on screen. */
export type Words = { text: string; aim: Aim | null; retry?: Retry; stuck?: boolean }

export const sameAim = (a: Aim | null, b: Aim | null): boolean =>
  a === b || (!!a && !!b && !a.lost && !b.lost && a.bot === b.bot && (a.chat?.id ?? null) === (b.chat?.id ?? null) && (a.ask?.eventId ?? null) === (b.ask?.eventId ?? null) && (a.ask?.decision ?? 0) === (b.ask?.decision ?? 0))

const join = (a: string, b: string) => (a.trim() ? `${a.trimEnd()} ${b.trim()}` : b.trim())

export class Box {
  words: Words = { text: '', aim: null }
  /** Whole messages waiting for the box to be free. */
  waiting: Words[] = []

  get text(): string {
    return this.words.text
  }

  get aim(): Aim | null {
    return this.words.aim
  }

  get empty(): boolean {
    return !this.text.trim()
  }

  /** The person edits the text: the first words fix the destination; emptied, that message is deleted. */
  write(text: string, aim: Aim | null): void {
    if (text === this.text) return
    if (!text.trim()) {
      this.words = { text, aim: null }
      return
    }
    if (this.empty || !this.words.aim) this.words.aim = aim
    this.words.text = text
    delete this.words.retry
  }

  /** Who the message is for changes: it is another message for Orca. */
  aimAt(aim: Aim | null): void {
    this.words.aim = aim
    delete this.words.retry
  }

  /** Adds whole words: to the box if it is free or holds the same message, else behind it. True: they are in the box. */
  place(words: Words, busy = false): boolean {
    if (busy || (!this.empty && !sameAim(this.aim, words.aim))) {
      this.waiting.push(words)
      return false
    }
    if (this.empty) this.words = words
    else {
      this.words.text = join(this.text, words.text)
      delete this.words.retry
    }
    return true
  }

  /** Empties the box and gives what it held. */
  take(): Words {
    const { words } = this
    this.words = { text: '', aim: null }
    return words
  }

  /** `words` left: they are in the box or waiting no more. */
  drop(words: Words): void {
    if (this.words === words) this.take()
    this.waiting = this.waiting.filter((w) => w !== words)
  }

  /** What is in the box goes to wait behind the next message. */
  setAside(): void {
    if (!this.empty) this.waiting.unshift(this.take())
  }

  /** The box is free: the first message that waited comes back to it that `may`. */
  next(may: (words: Words) => boolean = () => true): boolean {
    const at = this.empty ? this.waiting.findIndex(may) : -1
    if (at < 0) return false
    this.words = this.waiting.splice(at, 1)[0]
    return true
  }
}
