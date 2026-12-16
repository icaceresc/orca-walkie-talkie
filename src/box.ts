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
  /** When the person was told (they may send again only after reading it). */
  toldAt?: number
}
export type Words = { text: string; aim: Aim | null }

export const sameAim = (a: Aim | null, b: Aim | null): boolean =>
  a === b || (!!a && !!b && !a.lost && !b.lost && a.bot === b.bot && (a.chat?.id ?? null) === (b.chat?.id ?? null) && (a.ask?.eventId ?? null) === (b.ask?.eventId ?? null) && (a.ask?.decision ?? 0) === (b.ask?.decision ?? 0))

const join = (a: string, b: string) => (a.trim() ? `${a.trimEnd()} ${b.trim()}` : b.trim())

export class Box {
  text = ''
  aim: Aim | null = null
  /** Whole messages waiting for the box to be free. */
  waiting: Words[] = []

  get empty(): boolean {
    return !this.text.trim()
  }

  /** The person edits the text: the first words fix the destination, an empty box has none. */
  write(text: string, aim: Aim | null): void {
    if (this.empty || !this.aim) this.aim = aim
    this.text = text
    if (this.empty) this.aim = null
  }

  /** Adds whole words: to the box if it is free or holds the same message, else behind it. True: they are in the box. */
  place(words: Words, busy = false): boolean {
    if (!busy && (this.empty || sameAim(this.aim, words.aim))) {
      if (this.empty) this.aim = words.aim
      this.text = join(this.text, words.text)
      return true
    }
    this.waiting.push(words)
    return false
  }

  /** Empties the box and gives what it held. */
  take(): Words {
    const words = { text: this.text, aim: this.aim }
    this.text = ''
    this.aim = null
    return words
  }

  /** The box is free: the first message that waited comes back to it. */
  next(): boolean {
    const words = this.empty ? this.waiting.shift() : undefined
    if (!words) return false
    this.text = words.text
    this.aim = words.aim
    return true
  }
}
