/**
 * The bot's answer as it wrote it, with its format. Text in, a small tree out: nothing the bot
 * writes becomes HTML, and what is not understood is shown as it came. The panel turns the tree into
 * elements (`show`); the tests read it as it is.
 */
export type Piece = string | { tag: string; kids: Piece[]; title?: string; start?: number }

const FENCE = /^ {0,3}(`{3,}|~{3,})(.*)$/
const ITEM = /^(\s*)([-*+]|\d{1,9}[.)])\s+(.*)$/
const HEADING = /^ {0,3}(#{1,6})\s+(.*?)(?:\s+#+)?\s*$/
const RULE = /^ {0,3}([-*_])(?:\s*\1){2,}\s*$/
const QUOTE = /^ {0,3}> ?/
const DIVIDER = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/
/** Deeper than this is shown as text: a bot cannot make the panel run out of stack. */
const DEEPEST = 8

/** Code, links, bold, italics, struck, escaped marks. `_` only counts at the edge of a word. */
const INLINE = /(`+)(?!`)([\s\S]*?[^`])\1(?!`)|!?\[([^[\]\n]*)\]\(\s*<?([^\s()<>]*(?:\([^\s()]*\)[^\s()<>]*)*)>?(?:\s+"[^"\n]*")?\s*\)|(\*\*|__|~~)(?=\S)([\s\S]*?\S)\5(?!\*)|\*(?=[^\s*])((?:[^*\n]|\*\*[^*\n]+\*\*)*?[^\s*])\*(?!\*)|(?<![\p{L}\p{N}_])_(?=[^\s_])([^\n]*?[^\s_])_(?![\p{L}\p{N}_])|\\([\\`*_{}[\]()#+\-.!|>~])/gu

function inline(text: string, deep = 0): Piece[] {
  if (deep > DEEPEST) return [text]
  const out: Piece[] = []
  let at = 0
  for (const m of text.matchAll(INLINE)) {
    const [all, , code, label, url, mark, strong, em, em2, escaped] = m
    // `__` inside a word is part of a name, as in some__name__here.
    if (mark === '__' && (/[\p{L}\p{N}]$/u.test(text.slice(0, m.index)) || /^[\p{L}\p{N}]/u.test(text.slice(m.index + all.length)))) continue
    if (m.index > at) out.push(text.slice(at, m.index))
    at = m.index + all.length
    if (code !== undefined) out.push({ tag: 'code', kids: [/^ .*[^ ].* $/s.test(code) ? code.slice(1, -1) : code] })
    else if (label !== undefined) out.push({ tag: 'u', kids: label ? inline(label, deep + 1) : [url], ...(label && label !== url ? { title: url } : {}) })
    else if (strong !== undefined) out.push({ tag: mark === '~~' ? 's' : 'strong', kids: inline(strong, deep + 1) })
    else if (em ?? em2) out.push({ tag: 'em', kids: inline(em ?? em2, deep + 1) })
    else out.push(escaped)
  }
  if (at < text.length) out.push(text.slice(at))
  return out
}

const cells = (row: string) => row.trim().replace(/^\|/, '').replace(/(?<!\\)\|$/, '').split(/(?<!\\)\|/).map((c) => c.trim())

export function markdown(source: string, deep = 0): Piece[] {
  if (deep > DEEPEST) return [source]
  const lines = source.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').split('\n')
  const out: Piece[] = []
  let i = 0
  const starts = (line: string) => FENCE.test(line) || HEADING.test(line) || RULE.test(line) || QUOTE.test(line) || ITEM.test(line)
  const isTable = (k: number) => lines[k].includes('|') && lines[k + 1]?.includes('-') && DIVIDER.test(lines[k + 1]) && cells(lines[k]).length === cells(lines[k + 1]).length
  while (i < lines.length) {
    const line = lines[i]
    if (!line.trim()) { i++; continue }
    const fence = FENCE.exec(line)
    if (fence && !(fence[1][0] === '`' && fence[2].includes('`'))) {
      const body: string[] = []
      const closes = new RegExp(`^ {0,3}\\${fence[1][0]}{${fence[1].length},}\\s*$`)
      for (i++; i < lines.length && !closes.test(lines[i]); i++) body.push(lines[i])
      i++
      out.push({ tag: 'pre', kids: [body.join('\n')] })
      continue
    }
    const heading = HEADING.exec(line)
    if (heading) {
      out.push({ tag: `h${heading[1].length}`, kids: inline(heading[2]) })
      i++
      continue
    }
    if (RULE.test(line)) {
      out.push({ tag: 'hr', kids: [] })
      i++
      continue
    }
    if (QUOTE.test(line)) {
      const body: string[] = []
      for (; i < lines.length && QUOTE.test(lines[i]); i++) body.push(lines[i].replace(QUOTE, ''))
      out.push({ tag: 'blockquote', kids: markdown(body.join('\n'), deep + 1) })
      continue
    }
    const item = ITEM.exec(line)
    if (item) {
      const ordered = /\d/.test(item[2])
      const list: Piece = { tag: ordered ? 'ol' : 'ul', kids: [], ...(ordered ? { start: Number.parseInt(item[2], 10) } : {}) }
      while (i < lines.length) {
        const m = ITEM.exec(lines[i])
        if (!m || RULE.test(lines[i]) || /\d/.test(m[2]) !== ordered || m[1].length > item[1].length + 1) break
        const body = [m[3]]
        const inner = m[1].length + 2
        for (i++; i < lines.length; i++) {
          const next = lines[i]
          const indent = next.search(/\S/)
          if (indent < 0) {
            // A blank line goes on with the item only if what follows is still inside it.
            const after = lines.slice(i).find((l) => l.trim())
            if (!after || after.search(/\S/) < inner) break
            body.push('')
          } else if (indent >= inner) body.push(next.slice(Math.min(indent, m[1].length + m[2].length + 1)))
          else if (starts(next) || !lines[i - 1].trim()) break
          else body.push(next)
        }
        list.kids.push({ tag: 'li', kids: markdown(body.join('\n'), deep + 1) })
        let k = i
        while (k < lines.length && !lines[k].trim()) k++
        if (k < lines.length && ITEM.test(lines[k])) i = k
      }
      // Nothing taken (it cannot be, but a loop here would freeze the panel): shown as text.
      if (!list.kids.length) { out.push({ tag: 'p', kids: [line] }); i++ } else out.push(list)
      continue
    }
    if (isTable(i)) {
      const row = (tag: string, text: string): Piece => ({ tag: 'tr', kids: cells(text).map((c) => ({ tag, kids: inline(c) })) })
      const rows = [row('th', line)]
      for (i += 2; i < lines.length && lines[i].trim() && lines[i].includes('|'); i++) rows.push(row('td', lines[i]))
      out.push({ tag: 'table', kids: rows })
      continue
    }
    const body = [line]
    for (i++; i < lines.length && lines[i].trim() && !starts(lines[i]) && !isTable(i); i++) body.push(lines[i])
    out.push({ tag: 'p', kids: inline(body.join('\n')) })
  }
  return out
}

/** The pieces as elements. Only text nodes and known tags: what the bot writes is never HTML. */
export function show(pieces: Piece[], into: Element): void {
  for (const piece of pieces) {
    if (typeof piece === 'string') { into.append(piece); continue }
    const el = document.createElement(piece.tag)
    if (piece.title) el.title = piece.title
    if (piece.start !== undefined) el.setAttribute('start', String(piece.start))
    show(piece.kids, el)
    into.append(el)
  }
}
