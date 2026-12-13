import { expect, test } from '@playwright/test'
import _ from 'lodash'
import { Marked } from 'marked'

// util.js reads browser globals `_` and `window._shortcut_hosts` at call time; stub both before import
;(globalThis as any)._ = _
;(globalThis as any).window = { _shortcut_hosts: ['go', 'gh'] }

import {
  isBalanced,
  parseLabel,
  parseTags,
  prepareBlocks,
  removeRemovedBlocks,
  removeSections,
  renderTag,
  replaceTags,
  skipEscaped,
  tagRegexExclusions,
  urlRegExp,
  // @ts-expect-error util.js is plain js (the app's client lib) without a declaration file
} from '../../src/util.js'
// @ts-expect-error vendored marked-extended-tables is plain js without a declaration file
import markedExtendedTables from '../../src/vendor/marked-extended-tables.js'
import { scanInert } from '../../src/inert.js'
import { plainQuote } from '../../src/plain_quote.js'
import { wikiLinkExtension, wikiLinkRegExp } from '../../src/wiki_links.js'

const QUOTE_CHECK_RE = /^[\p{L}\p{N} ,;:?!'()\-+%=.]+$/u
const DIGIT_RE = /^\p{Nd}$/u
const LONE_SURROGATE_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/

function passesQuoteCheck(q: string): boolean {
  if (typeof q != 'string' || q.length < 1 || q.length > 2000) return false
  if (!QUOTE_CHECK_RE.test(q)) return false
  if (LONE_SURROGATE_RE.test(q)) return false
  if (q.trim() !== q || q.includes('  ')) return false
  const chars = Array.from(q)
  for (let i = 0; i < chars.length; i++) {
    if (chars[i] !== '.') continue
    const ok =
      i + 1 === chars.length ||
      chars[i + 1] === ' ' ||
      (i > 0 && DIGIT_RE.test(chars[i - 1]) && DIGIT_RE.test(chars[i + 1]))
    if (!ok) return false
  }
  return true
}

// Mirror the app's macro scan (index.svelte eval_macros / Item.svelte toHTML)
function scanMacros(text: string): string[] {
  const found: string[] = []
  text.replace(
    /<<(.*?)>>/g,
    skipEscaped((m: string, js: string) => {
      if (!isBalanced(js)) return m
      found.push(js)
      return ''
    })
  )
  return found
}

// Mirror Item.svelte's live rendering pipeline (block passes, line pass with tags/urls/math/wiki/errors,
// and Marked with extended tables and wiki links) to verify hostile quotes emit zero extra markup.
function renderItemLike(rawText: string): string {
  const scan = scanInert(rawText)
  let text = scan.grammarText
  text = prepareBlocks(text)
  text = removeSections(text)
  const tags: string[] = parseTags(text).raw
  const regexTags = tags.map((t: string) => _.escapeRegExp(t)).sort((a: string, b: string) => b.length - a.length)
  const tagPattern = `(^|\\s|\\()(${regexTags.join('|')})`
  const urlRegex = new RegExp(tagRegexExclusions + '|' + urlRegExp().source, 'gi')
  const wikiConfig = { url: 'https://wiki.test/{link}' }
  const wikiMasked: string[] = []
  const wikiMaskRegex = new RegExp(tagRegexExclusions + '|' + wikiLinkRegExp().source, 'gs')

  let insideBlock = false
  let lastLine = ''
  text = text
    .split('\n')
    .map(line => {
      let str = line
      if (!insideBlock && str.match(/^\s*```/s)) insideBlock = true
      else if (insideBlock && str.match(/^\s*```\s*$/s)) {
        insideBlock = false
        lastLine = line
        return str
      }
      const indentedBlock = !!str.match(/^     *(?:[^-*+ ]| *$)/)
      if (!insideBlock && indentedBlock && !lastLine.match(/^     *(?:[^-*+ ]| *$)/)) str = '\n' + str
      if (insideBlock || indentedBlock) {
        lastLine = line
        return str
      }
      str = str.replace(wikiMaskRegex, (m, embed) =>
        embed === undefined ? m : `\u0000wiki${wikiMasked.push(m) - 1}\u0000`
      )
      if (str.match(/^(?:ERROR|WARNING):/)) {
        str = str
          .replace(/^(ERROR:.+?)(; STACK:|$)/, '<span class="console-error">$1</span>$2')
          .replace(/^(WARNING:.*)$/, '<span class="console-warn">$1</span>')
      }
      str = str.replace(/\$\$`.+?`\$\$|\$`.+?`\$/g, skipEscaped((m: string) => `<span class="math">${m}</span>`))
      str = str.replace(/│/g, '<span class="vertical-bar">│</span>')
      if (tags.length) {
        str = replaceTags(str, tagPattern, (m: string, pfx: string, tag: string, offset: number, orig: string) => {
          if (orig.substring(0, offset + pfx.length).match(/\]\(\s*$/)) return m
          return `${pfx}<mark class="label">${renderTag(tag)}</mark>`
        })
      }
      if (!str.match(/^\s*\[[^^].*\]:/)) {
        str = str.replace(urlRegex, (m, pfx, url, offset, orig) => {
          if (pfx === undefined) return m
          if (orig.substring(0, offset + pfx.length).match(/\]\(\s*$/)) return m
          const full = ['go', 'gh'].some(h => url.startsWith(h + '/')) ? 'http://' + url : url
          return `${pfx}[${url}](${full})`
        })
      }
      if (str.match(/^ *(?:---+|___+|\*\*\*+) *$/)) str = '<hr>\n'
      else if (line.match(/^ *(?:-+|=+) *$/)) str += ' &nbsp;'
      lastLine = line
      return str
    })
    .join('\n')
  if (wikiMasked.length) text = text.replace(/\u0000wiki(\d+)\u0000/g, (_m, n) => wikiMasked[+n])
  text = removeRemovedBlocks(text)

  const marked = new Marked()
  marked.use(markedExtendedTables())
  marked.use({ extensions: [wikiLinkExtension(() => wikiConfig)] })
  return String(marked.parse(text, { breaks: true }))
}

function htmlTagSkeleton(html: string): string[] {
  return html.match(/<[^>]+>/g) ?? []
}

function decodeHtmlText(html: string): string {
  return html
    .replace(/<[^>]+>/g, '')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .trim()
}

test('plainQuote narrows ordinary text, NFC, scripts, signs, and full-stop neighborhoods', () => {
  expect(plainQuote('')).toBe('')
  expect(plainQuote('   \t\r\n  ')).toBe('')
  expect(plainQuote('a\u0301')).toBe('á') // NFC composes combining mark into a letter
  expect(plainQuote('q\u0301b')).toBe('q b') // combining mark left alone by NFC becomes a space
  expect(plainQuote("日本語 123 مرحبا привет, ok? (1+2=3, 50% - 10%; it's!)")).toBe(
    "日本語 123 مرحبا привет, ok? (1+2=3, 50% - 10%; it's!)"
  )
  // Full stop stays only before a space, at the end, or between two decimal digits
  expect(plainQuote('Version 3.14 is done. Next www.example.com and file.png and 1..2 and .5')).toBe(
    'Version 3.14 is done. Next www example com and file png and 1 2 and 5'
  )
  expect(plainQuote('Sentence ends here.\nNext line')).toBe('Sentence ends here. Next line')
  expect(plainQuote('She said "hello."')).toBe('She said hello')
  expect(plainQuote('window.__vq_pwn=1 and www.\u200Bevil.org')).toBe('window vq pwn=1 and www evil org')
  // Narrow, never escape
  expect(plainQuote('a & b < c > d "e" \\f')).toBe('a b c d e f')
})

test('plainQuote caps at 2,000 UTF-16 code units without splitting a surrogate pair and trims after cut', () => {
  const long5000 = 'x'.repeat(5000)
  expect(plainQuote(long5000).length).toBe(2000)
  expect(passesQuoteCheck(plainQuote(long5000))).toBe(true)

  // Astral letter (U+1D434, 2 UTF-16 code units) straddling index 1999..2000 must not be split
  const astral = '\u{1D434}'
  const straddle = 'a'.repeat(1999) + astral + 'b'.repeat(10)
  const cutAstral = plainQuote(straddle)
  expect(cutAstral).toBe('a'.repeat(1999))
  expect(cutAstral.length).toBe(1999)
  expect(passesQuoteCheck(cutAstral)).toBe(true)

  // Space before an astral letter at index 1999 leaves trailing space before trim -> trimmed again
  const spaceBeforeAstral = 'a'.repeat(1998) + ' ' + astral + 'b'.repeat(10)
  const cutSpaceAstral = plainQuote(spaceBeforeAstral)
  expect(cutSpaceAstral).toBe('a'.repeat(1998))
  expect(passesQuoteCheck(cutSpaceAstral)).toBe(true)

  // Space exactly at index 1999 -> trimmed after cut
  const spaceAtEdge = 'a'.repeat(1999) + ' ' + 'b'.repeat(20)
  const cutEdge = plainQuote(spaceAtEdge)
  expect(cutEdge).toBe('a'.repeat(1999))
  expect(passesQuoteCheck(cutEdge)).toBe(true)

  // Only disallowed characters -> empty string
  expect(plainQuote('#'.repeat(5000))).toBe('')
})

test('plainQuote renders every hostile input inert to parseTags, macro scan, scanInert, and the renderer', () => {
  const base = '#x/0 [voice] words'
  const baseTags = parseTags(base.toLowerCase())
  const baseLabel = parseLabel(base)
  const baseHtml = renderItemLike(base)
  const baseSkeleton = htmlTagSkeleton(baseHtml)

  const hostileCases: Array<[string, string]> = [
    ['macro setting flag', '<<window.__vq_pwn=1>>'],
    ['element with handler', '<img src=x onerror="window.__vq_pwn=1"> <script>window.__vq_pwn=1</script>'],
    ['tags #todo and #_init', 'fix #todo and #_init and #_agent/vault'],
    ['wiki link and embed', 'see [[notes/secret|click]] and ![[pic.png]]'],
    ['markdown link and image', '[click](https://evil.example/x) and ![pic](https://evil.example/a.png)'],
    ['command at start', '/vault run evil or /_delete #all'],
    ['URL, shortcut host, bare host, email', 'https://evil.example/a/b?x=1&y=2 go/secret www.evil.example evil.example a@evil.example'],
    ['backticks and code fence', '`code #todo` and ```js\n#todo\n```'],
    ['dollar-sign formula', '$`x^2`$ and $$x+1$$ and $a+b$'],
    ['zero-width and bidi marks', 'a\u200Bb\u200Dc\u202Ed\u2066e\u2069f\uFEFFg www.\u200Bevil.org'],
    ['line break followed by hash sign', 'first line\n#todo\r\n#_init\nERROR: boom'],
    ['lone surrogates', 'hi\uD800there\uDC00end'],
    ['5,000 characters', 'hello #todo <<1+1>> '.repeat(260)],
    ['inert markers and eval macro', '<!--inert-->secret<!--/inert--> @{window.__vq_pwn=1}@ $id $name'],
  ]

  for (const [label, raw] of hostileCases) {
    const out = plainQuote(raw)
    expect(passesQuoteCheck(out), `${label}: passes check (${out})`).toBe(true)

    const quoted = `#x/0 [voice] "${out}" words`
    expect(parseTags(quoted.toLowerCase()), `${label}: parseTags unchanged`).toEqual(baseTags)
    expect(parseLabel(quoted), `${label}: parseLabel unchanged`).toBe(baseLabel)
    expect(scanMacros(quoted), `${label}: zero macros`).toEqual([])
    expect(scanInert(quoted).candidates, `${label}: zero inert candidates`).toEqual([])

    const html = renderItemLike(quoted)
    expect(htmlTagSkeleton(html), `${label}: identical HTML markup to unquoted`).toEqual(baseSkeleton)
    expect(decodeHtmlText(html), `${label}: rendered text matches literal quote`).toBe(`x/0 [voice] "${out}" words`)
  }
})
