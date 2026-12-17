// The answer on screen is what the bot wrote, whole and with its format, and never HTML.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { markdown, show, type Piece } from '../../panel/markdown.ts'

/** The tree as short text: <tag>…</tag>. */
const flat = (pieces: Piece[]): string => pieces.map((p) => (typeof p === 'string' ? p : `<${p.tag}>${flat(p.kids)}</${p.tag}>`)).join('')
const is = (source: string, tree: string) => assert.equal(flat(markdown(source)), tree, source)
const words = (pieces: Piece[]): string => pieces.map((p) => (typeof p === 'string' ? p : ` ${words(p.kids)} ${p.title ?? ''} `)).join('')

test('paragraphs keep their lines; bold, italics, struck, code and links have their format', () => {
  is('Hola\ntodo bien', '<p>Hola\ntodo bien</p>')
  is('Uno\n\nDos', '<p>Uno</p><p>Dos</p>')
  is('**Listo**, *casi* y ~~no~~', '<p><strong>Listo</strong>, <em>casi</em> y <s>no</s></p>')
  is('***todo***', '<p><strong><em>todo</em></strong></p>')
  is('usa `npm **test**` ya', '<p>usa <code>npm **test**</code> ya</p>')
  is('[la guía](https://example.com/a_(b)) y más', '<p><u>la guía</u> y más</p>')
})

test('marks that are not format stay as they came', () => {
  for (const text of ['mi_variable_larga y otra_cosa', '2 * 3 * 4', 'a__b__c', '5 < 6 && 7 > 2', '<img src=x onerror=alert(1)>', '**sin cerrar', 'precio: $5*']) is(text, `<p>${text}</p>`)
  is('\\*así\\*', '<p>*así*</p>')
})

test('headings, rules, quotes and code blocks', () => {
  is('## Estado\nTodo *bien*', '<h2>Estado</h2><p>Todo <em>bien</em></p>')
  is('a\n\n---\n\nb', '<p>a</p><hr></hr><p>b</p>')
  is('> uno\n> **dos**', '<blockquote><p>uno\n<strong>dos</strong></p></blockquote>')
  is('```ts\nconst a = 1\n\n  # no **soy** título\n```\nfin', '<pre>const a = 1\n\n  # no **soy** título</pre><p>fin</p>')
  is('```\nsin cerrar', '<pre>sin cerrar</pre>')
})

test('lists, nested and numbered from where they start; tables', () => {
  is('- uno\n- dos\n  - dentro\n- tres', '<ul><li><p>uno</p></li><li><p>dos</p><ul><li><p>dentro</p></li></ul></li><li><p>tres</p></li></ul>')
  is('1. uno\n\n2. dos', '<ol><li><p>uno</p></li><li><p>dos</p></li></ol>')
  is('1. uno\n   - dentro\n2. dos', '<ol><li><p>uno</p><ul><li><p>dentro</p></li></ul></li><li><p>dos</p></li></ol>')
  assert.equal((markdown('3. tres')[0] as { start?: number }).start, 3)
  is('| a | b |\n|---|---|\n| 1 | **2** |\nfin', '<table><tr><th>a</th><th>b</th></tr><tr><td>1</td><td><strong>2</strong></td></tr></table><p>fin</p>')
})

test('whatever the bot writes, no word of it is missing and it always ends', () => {
  let seed = 7
  const next = (n: number) => (seed = (seed * 48271) % 2147483647) % n
  const bits = ['- ', '  - ', '1. ', '    ', '> ', '# ', '```', '~~~', '\n', '\n', '\n\n', '**', '*', '_', '__', '`', '|', '|---|', '[', '](', ')', '---', '\\', ' ', '~~', '<b>']
  for (let n = 0; n < 20_000; n++) {
    const said: string[] = []
    let text = ''
    for (let i = 0; i < 14; i++) {
      text += bits[next(bits.length)]
      if (next(2)) { said.push(`w${i}x`); text += `w${i}x` }
    }
    const shown = words(markdown(text))
    // What follows ``` on its line names the language of the code: it is not part of the answer.
    const named = [...text.matchAll(/^.*?(?:```|~~~)(.*)$/gm)].map((m) => m[1]).join(' ')
    for (const w of said) if (!named.includes(w)) assert.ok(shown.includes(w), `${w} is missing from ${JSON.stringify(text)}`)
  }
  const started = Date.now()
  for (const text of ['> '.repeat(20_000) + 'x', '*a '.repeat(20_000), '['.repeat(20_000), '_a'.repeat(20_000), '`a'.repeat(5_000), '**a '.repeat(5_000)]) markdown(text)
  assert.ok(Date.now() - started < 3_000, `${Date.now() - started} ms`)
})

test('what the bot writes cannot become HTML, an attribute that runs or a link: only known tags, text, a title and a list start', () => {
  type Node = { tag: string; attributes: Record<string, string>; kids: (Node | string)[] }
  const element = (tag: string) => {
    const node: Node = { tag, attributes: {}, kids: [] }
    // Anything else the panel set on an element would fail here: there is no other way in.
    return Object.seal({ node, title: '', append: (kid: string | { node: Node }) => void node.kids.push(typeof kid === 'string' ? kid : kid.node), setAttribute: (name: string, value: string) => void (node.attributes[name] = value) })
  }
  const g = globalThis as { document?: unknown }
  const before = g.document
  g.document = { createElement: element }
  try {
    const hostile = [
      '<img src=x onerror=alert(1)><script>alert(2)</script>', '[ver](javascript:alert(1))', '[ver](data:text/html,<script>x</script>)', '![x](file:///C:/secreto)',
      '[**ver**](vbscript:x "onclick=1")', '<javascript:alert(1)>', '| <svg onload=x> | b |\n|---|---|\n| [a](JaVaScRiPt:x) | 2 |', '```html\n<iframe src=x>\n```', '> # <b onclick=x>\n> 1. <a href=x>', '999999999. <style>*{}</style>'
    ]
    const tags = new Set<string>()
    const look = (n: Node) => {
      tags.add(n.tag)
      for (const [name, value] of Object.entries(n.attributes)) assert.ok(name === 'start' && /^\d+$/.test(value), `${name}=${value}`)
      for (const kid of n.kids) if (typeof kid !== 'string') look(kid)
    }
    for (const text of hostile) {
      const into = element('div')
      show(markdown(text), into as never)
      look(into.node)
    }
    const known = ['div', 'p', 'u', 's', 'strong', 'em', 'code', 'pre', 'ul', 'ol', 'li', 'table', 'tr', 'th', 'td', 'blockquote', 'hr', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6']
    assert.deepEqual([...tags].filter((tag) => !known.includes(tag)), [])
    // Where a link goes is shown as text, whatever it is.
    assert.deepEqual(markdown('[ver](javascript:alert(1))'), [{ tag: 'p', kids: [{ tag: 'u', kids: ['ver'], title: 'javascript:alert(1)' }] }])
  } finally {
    g.document = before
  }
})
