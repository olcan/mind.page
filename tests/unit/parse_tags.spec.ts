import { expect, test } from '@playwright/test'
import { createRequire } from 'node:module'

// parseTags and replaceTags (src/util.js) read the lodash global `_` at call time; stub it and
// `window` before calling into the plain-JS module, matching url_regexp.spec.ts (a bare `_` is
// a UMD global and trips TS2686 under `npm run check:tests`)
;(globalThis as any).window = { _shortcut_hosts: [] }
const lodash = createRequire(import.meta.url)('lodash')
;(globalThis as any)._ = lodash

// @ts-expect-error util.js is plain js (the app's client lib) without a declaration file
import { parseTags, replaceTags } from '../../src/util.js'

const TODO_WITH_LT_ZOOM = [
  '#todo scroll to top does not work with <100% zoom, jumps above mindbox',
  '#_agent/vault',
  '<!--inert-->',
  'delegated reply',
  '<!--/inert-->',
].join('\n')

// mirrors Item.svelte / Editor.svelte: wrap each matched tag in <mark>...</mark>
const markTags = (text: string, tags: string[], escaped = false): string => {
  const pattern = `(^|\\s|\\()(${tags.map((t: string) => lodash.escapeRegExp(t)).join('|')})`
  return replaceTags(text, pattern, (_m: string, pfx: string, tag: string) => `${pfx}<mark>${tag}</mark>`, escaped)
}

test('a less-than sign before a digit does not start an html tag across lines into an inert block', () => {
  expect(parseTags(TODO_WITH_LT_ZOOM)).toEqual({
    raw: ['#todo', '#_agent/vault'],
    all: ['#todo', '#agent/vault'],
    visible: ['#todo'],
    hidden: ['#agent/vault'],
  })
  const marked = markTags(TODO_WITH_LT_ZOOM, ['#todo', '#_agent/vault'])
  expect(marked).toContain('<mark>#todo</mark>')
  expect(marked).toContain('\n<mark>#_agent/vault</mark>\n')
})

test('digits and underscore after < or </ do not start an html tag exclusion', () => {
  expect(parseTags('x <3 #heart').raw).toEqual(['#heart'])
  expect(parseTags('x <3 #heart > y').raw).toEqual(['#heart'])
  expect(parseTags('</3>').raw).toEqual([])
  expect(parseTags('</3> #heart').raw).toEqual(['#heart'])
  expect(parseTags('</3 #heart>').raw).toEqual(['#heart'])
  expect(parseTags('<_x #tag>').raw).toEqual(['#tag'])
})

test('real html tags and quoted attributes holding # or > stay excluded', () => {
  expect(parseTags('<b #in> #outside </b>').raw).toEqual(['#outside'])
  expect(parseTags('<b class="#in"> #outside </b>').raw).toEqual(['#outside'])
  expect(parseTags('</b #in> #outside').raw).toEqual(['#outside'])
  expect(parseTags('<DIV data-x="#in"> #outside </DIV>').raw).toEqual(['#outside'])
  expect(parseTags('<a href="#frag" title="a > #quoted"> #outside </a>').raw).toEqual(['#outside'])
})

test('escaped exclusions in replaceTags require an ASCII letter after &lt; or &lt;/', () => {
  const escapedTodo = lodash.escape(TODO_WITH_LT_ZOOM)
  const markedTodo = markTags(escapedTodo, ['#todo', '#_agent/vault'], true)
  expect(markedTodo).toContain('<mark>#todo</mark>')
  expect(markedTodo).toContain('\n<mark>#_agent/vault</mark>\n')

  expect(markTags(lodash.escape('x <3 #heart'), ['#heart'], true)).toBe('x &lt;3 <mark>#heart</mark>')
  expect(markTags(lodash.escape('x <3 #heart > y'), ['#heart'], true)).toBe('x &lt;3 <mark>#heart</mark> &gt; y')
  expect(markTags(lodash.escape('</3> #heart'), ['#heart'], true)).toBe('&lt;/3&gt; <mark>#heart</mark>')
  expect(markTags(lodash.escape('</3 #heart>'), ['#heart'], true)).toBe('&lt;/3 <mark>#heart</mark>&gt;')
  expect(markTags(lodash.escape('<_x #tag>'), ['#tag'], true)).toBe('&lt;_x <mark>#tag</mark>&gt;')

  const realTag = lodash.escape('<b class="#in"> #outside </b>')
  expect(markTags(realTag, ['#in', '#outside'], true)).toBe('&lt;b class=&quot;#in&quot;&gt; <mark>#outside</mark> &lt;/b&gt;')

  const quotedAttr = lodash.escape('<a href="#frag" title="a > #quoted"> #outside </a>')
  expect(markTags(quotedAttr, ['#frag', '#quoted', '#outside'], true)).toBe(
    '&lt;a href=&quot;#frag&quot; title=&quot;a &gt; #quoted&quot;&gt; <mark>#outside</mark> &lt;/a&gt;'
  )
})
