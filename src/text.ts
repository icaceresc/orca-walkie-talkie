/**
 * Turns a bot's answer (Markdown) into plain text a voice can read, detects its language and
 * splits it into pieces a speech engine accepts.
 */

import { t, type Lang } from '../panel/i18n.ts'

export type { Lang }

/**
 * Plain, speakable text: Markdown syntax, URLs and emojis removed; links keep their text, inline
 * code keeps its words, fenced code blocks become "code omitted" in the answer's language.
 */
export function speakable(markdown: string, lang: Lang = detectLang(markdown)): string {
  let text = markdown.replace(/\r\n?/g, '\n')
  // Fenced code blocks (``` or ~~~), closed or running to the end.
  text = text.replace(/^[ \t]*(```|~~~)[^\n]*\n[\s\S]*?(?:^[ \t]*\1[ \t]*$|(?![\s\S]))/gm, `\n${t(lang, 'say.codeOmitted')}\n`)
  // HTML tags and comments.
  text = text.replace(/<!--[\s\S]*?-->/g, ' ').replace(/<\/?[a-zA-Z][^>\n]*>/g, ' ')
  // Images: keep the alt text. Links: keep the label. Reference definitions go.
  text = text.replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
  text = text.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
  text = text.replace(/\[([^\]]+)\]\[[^\]]*\]/g, '$1')
  text = text.replace(/^[ \t]*\[[^\]]+\]:[ \t]*\S+.*$/gm, '')
  // Bare URLs and autolinks.
  text = text.replace(/<(?:https?|mailto):[^>\s]+>/gi, ' ')
  text = text.replace(/\b(?:https?:\/\/|www\.)[^\s)>\]]+/gi, ' ')
  // Inline code: keep the words, lose the backticks.
  text = text.replace(/`+([^`\n]+?)`+/g, '$1')
  // Tables: separator rows go, cells become a list.
  text = text.replace(/^[ \t]*\|?[ \t]*:?-{2,}:?[ \t]*(\|[ \t]*:?-{2,}:?[ \t]*)*\|?[ \t]*$/gm, '')
  text = text.replace(/^[ \t]*\|(.*)\|[ \t]*$/gm, (_, cells: string) =>
    cells.split('|').map((c) => c.trim()).filter(Boolean).join(', ') + '.'
  )
  // Headings, quotes, list markers, horizontal rules.
  text = text.replace(/^[ \t]*#{1,6}[ \t]+(.*?)[ \t]*#*[ \t]*$/gm, (_, h: string) => endSentence(h))
  text = text.replace(/^[ \t]*>[ \t]?/gm, '')
  text = text.replace(/^[ \t]*(?:[-*_][ \t]*){3,}$/gm, '')
  text = text.replace(/^[ \t]*(?:[-*+]|\d+[.)])[ \t]+(?:\[[ xX]\][ \t]+)?(.*)$/gm, (_, item: string) => endSentence(item))
  // Emphasis and strikethrough markers.
  text = text.replace(/(\*\*|__)(?=\S)([\s\S]*?\S)\1/g, '$2')
  text = text.replace(/(\*|_)(?=\S)([^*_\n]*?\S)\1(?![A-Za-z0-9])/g, '$2')
  text = text.replace(/~~(?=\S)([\s\S]*?\S)~~/g, '$1')
  // Emojis and other pictographs (with their joiners and variation selectors).
  text = text.replace(/[\p{Extended_Pictographic}\u{1F1E6}-\u{1F1FF}\u{1F3FB}-\u{1F3FF}‍︎️⃣]/gu, '')
  // Stray Markdown characters that read badly.
  text = text.replace(/[*#|`]+/g, ' ')
  // Paragraphs become sentences; whitespace collapses.
  text = text
    .split(/\n{2,}/)
    .map((p) => p.replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .map(endSentence)
    .join(' ')
  return text
    .replace(/\s+([.,;:!?])/g, '$1')
    .replace(/([.!?])\.+/g, '$1')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[:;,]$/, '.')
}

function endSentence(s: string): string {
  const t = s.trim()
  return t && !/[.!?:;…]$/.test(t) ? `${t}.` : t
}

const ES_WORDS = new Set(
  ('el la los las de del que y en un una es por para con no se lo le su sus al como más pero ' +
    'este esta esto ya muy también hay está están son fue ser tu te mi me qué cómo cuándo dónde ' +
    'porque sí bien hola gracias ahora hoy mañana todo nada algo puedo puedes podés tenés vos ' +
    'quiero necesito listo hecho sobre desde hasta entre cuando donde nos les eso esa ese otra otro').split(' ')
)
const EN_WORDS = new Set(
  ('the of and to in is it you that was for on are with as at be this have from or by not but ' +
    'what all were we when your can there an which their if do will each about how up out them ' +
    'then she many some so these would other into has more her two like him see time could no ' +
    'make than first been its who now people my made over did down only way find use may just ' +
    'yes hello thanks done here i').split(' ')
)

/** Spanish or English, by common words and Spanish-only letters, code aside; `unsure` (English unless told) when the text does not tell. */
export function detectLang(text: string, unsure: Lang = 'en'): Lang {
  return clearLang(text) ?? unsure
}

/** As `detectLang`; null when the text does not tell (numbers, a name, only code). */
export function clearLang(markdown: string): Lang | null {
  const text = markdown.replace(/^[ \t]*(```|~~~)[^\n]*\n[\s\S]*?(?:^[ \t]*\1[ \t]*$|(?![\s\S]))/gm, ' ').replace(/`[^`\n]+`/g, ' ')
  const words = text.toLowerCase().match(/[a-záéíóúüñ]+/g) ?? []
  let es = 0
  let en = 0
  for (const w of words) {
    if (ES_WORDS.has(w)) es++
    if (EN_WORDS.has(w)) en++
  }
  es += 2 * (text.match(/[ñáéíóú¿¡]/gi)?.length ?? 0)
  return es > en ? 'es' : en > es ? 'en' : null
}

/**
 * Pieces of at most `max` characters, cut after sentences when possible, then after commas or
 * spaces; never mid-word unless a single word is longer than `max`.
 */
export function chunk(text: string, max = 600): string[] {
  const clean = text.replace(/\s+/g, ' ').trim()
  if (!clean) return []
  const sentences = clean.match(/[^.!?…]+(?:[.!?…]+["')\]]*|$)\s*/g) ?? [clean]
  const out: string[] = []
  let current = ''
  const push = () => {
    if (current.trim()) out.push(current.trim())
    current = ''
  }
  for (const sentence of sentences) {
    if ((current + sentence).trim().length <= max) {
      current += sentence
      continue
    }
    push()
    if (sentence.trim().length <= max) {
      current = sentence
      continue
    }
    // The last part of a long sentence can share its piece with the sentences after it.
    const parts = splitLong(sentence.trim(), max)
    out.push(...parts.slice(0, -1))
    current = `${parts[parts.length - 1]} `
  }
  push()
  return out
}

function splitLong(sentence: string, max: number): string[] {
  const out: string[] = []
  let rest = sentence
  while (rest.length > max) {
    const window = rest.slice(0, max + 1)
    let cut = Math.max(window.lastIndexOf(', '), window.lastIndexOf('; '))
    if (cut < max / 3) cut = window.lastIndexOf(' ')
    if (cut <= 0) cut = max
    else cut += 1
    out.push(rest.slice(0, cut).trim())
    rest = rest.slice(cut).trim()
  }
  if (rest) out.push(rest)
  return out
}

const LEAD_SENTENCES = 3
const LEAD_MAX = 450
/** A rest shorter than this is not worth a press of its own. */
const REST_MIN = 80

/** The main part of a long answer (`speakable` text), read first, and the rest; a short answer has no rest. */
export function leadOf(text: string): { lead: string; rest: string } {
  let cut = 0
  let sentences = 0
  for (const stop of text.matchAll(/[.!?…]+["')\]»”]*(?=\s)/g)) {
    const end = stop.index + stop[0].length
    if (end > LEAD_MAX) break
    cut = end
    if (++sentences === LEAD_SENTENCES) break
  }
  if (!cut && text.length > LEAD_MAX) cut = splitLong(text, LEAD_MAX)[0].length
  const rest = cut ? text.slice(cut).trim() : ''
  return rest.length < REST_MIN ? { lead: text, rest: '' } : { lead: text.slice(0, cut).trim(), rest }
}

/** The first words of a message, for a mail subject. */
export function subjectOf(text: string, maxWords = 8, maxChars = 60): string {
  const words = text.replace(/\s+/g, ' ').trim().split(' ').slice(0, maxWords)
  let subject = words.join(' ')
  if (subject.length > maxChars) subject = subject.slice(0, maxChars).replace(/\s+\S*$/, '')
  subject = subject.replace(/[.,;:!?¿¡]+$/, '')
  return subject || 'Walkie message'
}

/**
 * Collapses a loop Whisper sometimes invents over a quiet end ("Nova, Nova, Nora, Nora, Nova,
 * Nova, Nora, Nora ..."): a group of 1 to 8 words that repeats right after itself at least 4 times
 * (single words) or 3 times (longer groups) is kept once, and a cut-off start of one more round at
 * the end goes with it. Words said twice on purpose ("muy muy", "no, no") and phrases said
 * twice stay.
 */
export function collapseRepeats(text: string): string {
  const words = text.split(/\s+/).filter(Boolean)
  const key = (w: string) => w.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '')
  const keys = words.map(key)
  const out: string[] = []
  let i = 0
  while (i < words.length) {
    let collapsed = false
    for (let n = 1; n <= 8 && !collapsed; n++) {
      if (i + n > words.length || keys.slice(i, i + n).some((k) => !k)) continue
      let rounds = 1
      while (i + (rounds + 1) * n <= words.length && keys.slice(i + rounds * n, i + (rounds + 1) * n).every((k, j) => k === keys[i + j])) rounds++
      if (rounds >= (n === 1 ? 4 : 3)) {
        out.push(...words.slice(i, i + n))
        i += rounds * n
        // A round cut short at the end of the loop.
        let extra = 0
        while (i + extra < words.length && extra < n && keys[i + extra] === keys[i - rounds * n + extra]) extra++
        i += extra
        collapsed = true
      }
    }
    if (!collapsed) out.push(words[i++])
  }
  return out.join(' ')
}
