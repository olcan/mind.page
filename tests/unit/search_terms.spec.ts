import { expect, test } from '@playwright/test'
import { createRequire } from 'module'

import { parseSearch, termText } from '../../src/search_terms.js'
// @ts-expect-error src/util.js is plain js without a declaration file
import { parseTags } from '../../src/util.js'

const lodash = createRequire(import.meta.url)('lodash')
test.beforeAll(() => {
  ;(globalThis as any)._ = lodash
})

test('texts without a quote mark produce the old whitespace split, including empty text', () => {
  for (const input of ['', '   ', 'alpha', 'map loop #todo/a regex:a.*b id:abc', '  one   two\tthree\nfour  ']) {
    const oldSplit = input.split(/\s+/).filter(Boolean)
    expect(parseSearch(input), JSON.stringify(input)).toEqual({ terms: oldSplit, unquoted: input })
  }
  expect(termText('plain')).toBe('plain')
  expect(termText('#tag/sub')).toBe('#tag/sub')
})

test('closed and open phrases, single quoted word, empty pairs, mid/end-word quotes, adjacent phrases, and termText', () => {
  expect(parseSearch('"map loop"').terms).toEqual(['"map"loop'])
  expect(parseSearch('"map   loop"').terms).toEqual(['"map"loop'])
  expect(parseSearch('"map loop').terms).toEqual(['"map"loop'])
  expect(parseSearch('"solo"').terms).toEqual(['"solo'])
  expect(parseSearch('""').terms).toEqual([])
  expect(parseSearch('"   "').terms).toEqual([])
  expect(parseSearch('"').terms).toEqual([])
  expect(parseSearch('"" #own').terms).toEqual(['#own'])
  expect(parseSearch('o"clock 5" 5" monitor foo"').terms).toEqual(['o"clock', '5"', '5"', 'monitor', 'foo"'])
  expect(parseSearch('"a b""c d"').terms).toEqual(['"a"b', '"c"d'])
  expect(parseSearch('"x"id:saved1').terms).toEqual(['"x', 'id:saved1'])
  expect(parseSearch('"ref id:saved0 note" id:saved1').terms).toEqual(['"ref"id:saved0"note', 'id:saved1'])
  expect(parseSearch('"a\u2423b" "\u2423"').terms).toEqual(['"a\u2423b', '"\u2423'])
  expect(termText('"map"loop')).toBe('map loop')
  expect(termText('"#p/alpha')).toBe('#p/alpha')
  expect(termText('"a\u2423b')).toBe('a\u2423b')
  expect(termText('"\u2423')).toBe('\u2423')
  expect(termText('5"')).toBe('5"')
})

test('in-place hash masking preserves newlines, indentation, and tag boundaries for parseTags while excluding quoted tags', () => {
  const twoLine = 'needle "orion belt"\n    #_todo'
  expect(parseTags(twoLine).all).toEqual([])
  expect(parseTags(parseSearch(twoLine).unquoted).all).toEqual([])

  const indentedInsideQuote = '"first\n    content" #_todo'
  expect(parseTags(indentedInsideQuote).all).toEqual([])
  expect(parseTags(parseSearch(indentedInsideQuote).unquoted).all).toEqual([])

  const emptyPairBeforeTag = '""#_todo'
  expect(parseTags(emptyPairBeforeTag).all).toEqual([])
  expect(parseTags(parseSearch(emptyPairBeforeTag).unquoted).all).toEqual([])
  expect(parseSearch(emptyPairBeforeTag).terms).toEqual(['#_todo'])

  const fenced = 'needle "orion belt"\n```\n#todo\n```'
  expect(parseTags(fenced).all).toEqual([])
  expect(parseTags(parseSearch(fenced).unquoted).all).toEqual([])

  const colZeroMultiline = '"line one\nline two"\n    #_todo'
  expect(parseTags(parseSearch(colZeroMultiline).unquoted).all).toEqual([])

  const indentedOpener = '    "a\nb" #_todo'
  expect(parseTags(indentedOpener).all).toEqual(['#todo'])
  expect(parseTags(parseSearch(indentedOpener).unquoted).all).toEqual(['#todo'])

  expect(parseTags(parseSearch('"list #todo" #real').unquoted).all).toEqual(['#real'])
  expect(parseTags(parseSearch('"#todo list"').unquoted).all).toEqual([])
})

test('curly, low, and angled double quotes open and close phrases in any combination', () => {
  const variants = ['\u201c', '\u201d', '\u201e', '\u00ab', '\u00bb']
  for (const q of variants) {
    const asOpener = `${q}blue door" tail`
    const openParsed = parseSearch(asOpener)
    expect(openParsed, JSON.stringify(asOpener)).toEqual({ terms: ['"blue"door', 'tail'], unquoted: asOpener })
    expect(openParsed.unquoted.length).toBe(asOpener.length)
    expect(termText(openParsed.terms[0])).toBe('blue door')

    const asCloser = `"blue door${q} tail`
    const closeParsed = parseSearch(asCloser)
    expect(closeParsed, JSON.stringify(asCloser)).toEqual({ terms: ['"blue"door', 'tail'], unquoted: asCloser })
    expect(closeParsed.unquoted.length).toBe(asCloser.length)
    expect(termText(closeParsed.terms[0])).toBe('blue door')

    const solo = `${q}solo${q}`
    const soloParsed = parseSearch(solo)
    expect(soloParsed, JSON.stringify(solo)).toEqual({ terms: ['"solo'], unquoted: solo })
    expect(termText(soloParsed.terms[0])).toBe('solo')

    expect(parseSearch(`${q}${q}`), JSON.stringify(`${q}${q}`)).toEqual({ terms: [], unquoted: `${q}${q}` })
    expect(parseSearch(q), JSON.stringify(q)).toEqual({ terms: [], unquoted: q })
  }

  const keyboardPairs = [
    '\u201cblue door\u201d',
    '\u201dblue door\u201d',
    '\u201eblue door\u201c',
    '\u00abblue door\u00bb',
    '\u00bbblue door\u00ab',
    '\u201cblue door"',
    '"blue door\u201d',
    '\u201cblue door',
    '\u00abblue   door',
  ]
  for (const input of keyboardPairs) {
    const parsed = parseSearch(input)
    expect(parsed, JSON.stringify(input)).toEqual({ terms: ['"blue"door'], unquoted: input })
    expect(parsed.unquoted.length).toBe(input.length)
    expect(termText(parsed.terms[0])).toBe('blue door')
  }
})

test('variant quotes mid-word, at end of word, side by side, with hashes, and single quotes left plain', () => {
  const midAndEnd = 'o\u201cclock 5\u201d 5\u201d monitor foo\u00bb bar\u201e baz\u00ab'
  const midParsed = parseSearch(midAndEnd)
  expect(midParsed).toEqual({
    terms: ['o\u201cclock', '5\u201d', '5\u201d', 'monitor', 'foo\u00bb', 'bar\u201e', 'baz\u00ab'],
    unquoted: midAndEnd,
  })
  expect(midParsed.unquoted.length).toBe(midAndEnd.length)
  for (const term of midParsed.terms) expect(termText(term)).toBe(term)

  const sideBySide = '\u201ca b\u201d\u201cc d\u201d'
  const sideParsed = parseSearch(sideBySide)
  expect(sideParsed).toEqual({ terms: ['"a"b', '"c"d'], unquoted: sideBySide })
  expect(sideParsed.unquoted.length).toBe(sideBySide.length)
  expect(sideParsed.terms.map(termText)).toEqual(['a b', 'c d'])

  const mixedAdjacent = '\u00aba b\u00bb"c d"'
  const mixedParsed = parseSearch(mixedAdjacent)
  expect(mixedParsed).toEqual({ terms: ['"a"b', '"c"d'], unquoted: mixedAdjacent })
  expect(mixedParsed.unquoted.length).toBe(mixedAdjacent.length)
  expect(mixedParsed.terms.map(termText)).toEqual(['a b', 'c d'])

  const beforeToken = '\u201cx\u201did:saved1'
  const beforeParsed = parseSearch(beforeToken)
  expect(beforeParsed).toEqual({ terms: ['"x', 'id:saved1'], unquoted: beforeToken })
  expect(beforeParsed.terms.map(termText)).toEqual(['x', 'id:saved1'])

  const emptyAndSpace = '\u201c\u201d \u201c   \u201d #own'
  const emptyParsed = parseSearch(emptyAndSpace)
  expect(emptyParsed).toEqual({ terms: ['#own'], unquoted: emptyAndSpace })
  expect(emptyParsed.unquoted.length).toBe(emptyAndSpace.length)

  const hashInside = '\u201clist #todo\u201d #real'
  const hashParsed = parseSearch(hashInside)
  expect(hashParsed).toEqual({ terms: ['"list"#todo', '#real'], unquoted: '\u201clist _todo\u201d #real' })
  expect(hashParsed.unquoted.length).toBe(hashInside.length)
  expect(parseTags(hashParsed.unquoted).all).toEqual(['#real'])
  expect(termText(hashParsed.terms[0])).toBe('list #todo')

  const hashFirst = '\u201c#todo list\u201d'
  const hashFirstParsed = parseSearch(hashFirst)
  expect(hashFirstParsed).toEqual({ terms: ['"#todo"list'], unquoted: '\u201c_todo list\u201d' })
  expect(hashFirstParsed.unquoted.length).toBe(hashFirst.length)
  expect(parseTags(hashFirstParsed.unquoted).all).toEqual([])
  expect(termText(hashFirstParsed.terms[0])).toBe('#todo list')

  const openHash = '\u201c#open tag'
  const openHashParsed = parseSearch(openHash)
  expect(openHashParsed).toEqual({ terms: ['"#open"tag'], unquoted: '\u201c_open tag' })
  expect(openHashParsed.unquoted.length).toBe(openHash.length)
  expect(parseTags(openHashParsed.unquoted).all).toEqual([])
  expect(termText(openHashParsed.terms[0])).toBe('#open tag')

  const emptyBeforeTag = '\u201c\u201d#_todo'
  const emptyBeforeTagParsed = parseSearch(emptyBeforeTag)
  expect(emptyBeforeTagParsed).toEqual({ terms: ['#_todo'], unquoted: emptyBeforeTag })
  expect(parseTags(emptyBeforeTagParsed.unquoted).all).toEqual([])

  for (const input of [
    "'blue door'",
    '\u2018blue door\u2019',
    '\u201ablue door\u2018',
    '\u2039blue door\u203a',
    "it's don\u2019t",
  ]) {
    const oldSplit = input.split(/\s+/).filter(Boolean)
    const parsed = parseSearch(input)
    expect(parsed, JSON.stringify(input)).toEqual({ terms: oldSplit, unquoted: input })
    expect(parsed.unquoted.length).toBe(input.length)
    for (const term of parsed.terms) expect(termText(term)).toBe(term)
  }
})
