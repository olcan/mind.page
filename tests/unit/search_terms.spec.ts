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
