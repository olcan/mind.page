import { expect, test } from '@playwright/test'
import _ from 'lodash'

// parseTags (util.js: the app's own parser, which the label rows below read whole lines with) reads
// the browser globals `_` (lodash) and `window._shortcut_hosts` at call time; stub both before the calls
;(globalThis as any)._ = _
;(globalThis as any).window = { _shortcut_hosts: [] }

// @ts-expect-error util.js is plain js (the app's client lib) without a declaration file
import { parseTags } from '../../src/util.js'
import { Lineage, compareIntegerChildren, downIntegerChild, integerSuffix, resolveTag, type Facts } from '../../src/lineage.js'
import * as childTags from '../../src/child_tags.js'
import type { FoldItem } from '../../src/child_tags.js'

const { insertInlineChildTags, isNameOnlyContent, labelTextOf, renderChildMarks, shortenChildTag } = childTags

const ALIASES: Record<string, string> = {
  '#init': '#features/_init',
  '#autodep': '#features/_autodep',
}

function facts(line: string, id?: string): Facts {
  const raw = (line.toLowerCase().match(/#[^\s#]+/g) ?? []).filter(t => t != '#')
  const label = raw.find(t => !t.startsWith('#_')) ?? ''
  const hidden = raw.filter(t => t.startsWith('#_')).map(t => '#' + t.slice(2))
  const resolved = (tags: string[]) => tags.map(t => resolveTag(label, t)).filter((t): t is string => t !== undefined)
  const tagsHidden = resolved(hidden)
  const tagsHiddenAlt = Array.from(
    new Set(resolved(hidden.concat(hidden.flatMap(t => (ALIASES[t] ? [ALIASES[t]] : []))))),
  )
  return { id: id ?? label, label, tagsHidden, tagsHiddenAlt, carrier: raw.includes('#_autodep') }
}

const corpus = (...lines: (string | [string, string])[]) =>
  lines.map(l => (typeof l == 'string' ? facts(l) : facts(l[0], l[1])))

test('children order: numbered first in numeric order, then nested by name, then tag children by name', () => {
  const items = corpus(
    '#chat #_autodep',
    '#chat/vault',
    '#p',
    '#p/0 #_chat/vault #_autodep',
    '#p/0/0',
    '#p/0/0/10',
    '#p/0/0/2',
    '#p/0/0/1',
    '#p/0/0/0',
    '#p/0/0/zeta',
    '#p/0/0/alpha',
    '#p/plan-z #_p/0/0',
    '#p/plan-a #_p/0/0',
    '#p/0/0/alpha/grand',
  )
  const forward = new Lineage(items)
  const reversed = new Lineage(items.slice().reverse())
  const expected = [
    '#p/0/0/0',
    '#p/0/0/1',
    '#p/0/0/2',
    '#p/0/0/10',
    '#p/0/0/alpha',
    '#p/0/0/zeta',
    '#p/plan-a',
    '#p/plan-z',
  ]
  expect(forward.children('#p/0/0')).toEqual(expected)
  expect(reversed.children('#p/0/0')).toEqual(expected)
  // leading-zero tie-break stays deterministic regardless of input order
  const tied = corpus('#t', '#t/01', '#t/1', '#t/2')
  expect(new Lineage(tied).children('#t')).toEqual(['#t/01', '#t/1', '#t/2'])
  expect(new Lineage(tied.slice().reverse()).children('#t')).toEqual(['#t/01', '#t/1', '#t/2'])
})

test('children membership: tag-parent override moves child off textual parent; grandchildren and duplicates excluded', () => {
  const items = corpus(
    '#chat #_autodep',
    '#p',
    '#p/branch #_chat',
    '#p/1 #_p/branch',
    '#p/2',
    '#p/plan-b #_p/branch',
    '#p/missing/grand',
    ['#p/dup', 'd1'],
    ['#p/dup', 'd2'],
  )
  const lineage = new Lineage(items)
  // /1 and /plan-b moved under #p/branch; /missing/grand is not direct; /dup is non-unique
  expect(lineage.children('#p')).toEqual(['#p/2', '#p/branch'])
  // under #p/branch, /1 and /plan-b are tag children in label order (neither starts with #p/branch/)
  expect(lineage.children('#p/branch')).toEqual(['#p/1', '#p/plan-b'])
  expect(integerSuffix('#p/1', '#p/branch')).toBeNull()
  expect(integerSuffix('#p/10', '#p')).toBe(10)
  expect(integerSuffix('#p/10a', '#p')).toBeNull()
})

test('a duplicated parent label and an unlabeled item draw no children', () => {
  const lineage = new Lineage(corpus(['#dup', 'p1'], ['#dup', 'p2'], '#dup/a', '#dup/1', ['no label here', 'u1']))
  expect(lineage.children('p1')).toEqual([])
  expect(lineage.children('p2')).toEqual([])
  expect(lineage.children('u1')).toEqual([])
})

test('compareIntegerChildren: breaks equal-number ties by label regardless of creation order', () => {
  const cmp = compareIntegerChildren('#p')
  // #p/1 created BEFORE #p/01: equal numeric value still orders #p/01 before #p/1
  expect(['#p/10', '#p/1', '#p/01', '#p/2'].sort(cmp)).toEqual(['#p/01', '#p/1', '#p/2', '#p/10'])
  expect(['#p/2', '#p/01', '#p/1', '#p/10'].sort(cmp)).toEqual(['#p/01', '#p/1', '#p/2', '#p/10'])
  expect(new Lineage(corpus('#p', '#p/1', '#p/01', '#p/2')).children('#p')).toEqual(['#p/01', '#p/1', '#p/2'])
  expect(new Lineage(corpus('#p', '#p/01', '#p/1', '#p/2')).children('#p')).toEqual(['#p/01', '#p/1', '#p/2'])
})

test('downIntegerChild: chooses highest direct integer child numerically, deterministic on ties, undefined when none', () => {
  // 0, 1, 2 and 10 in any order: numeric max (10) wins over lexicographic max (2) and lowest (0)
  for (const list of [
    ['#p/0', '#p/1', '#p/2', '#p/10'],
    ['#p/10', '#p/2', '#p/1', '#p/0'],
    ['#p/2', '#p/10', '#p/0', '#p/1'],
  ]) {
    expect(downIntegerChild(list, '#p')).toBe('#p/10')
  }
  // numeric comparison: 10 > 9 regardless of order
  expect(downIntegerChild(['#p/9', '#p/10'], '#p')).toBe('#p/10')
  expect(downIntegerChild(['#p/10', '#p/9'], '#p')).toBe('#p/10')
  // single child 0 (falsy integer value)
  expect(downIntegerChild(['#p/0'], '#p')).toBe('#p/0')
  // mixed named and numbered labels: ignores non-numbers and picks highest number
  expect(downIntegerChild(['#p/z', '#p/2', '#p/10', '#p/a'], '#p')).toBe('#p/10')
  // equal-number tie breaks deterministically by label regardless of input order
  expect(downIntegerChild(['#p/01', '#p/1'], '#p')).toBe('#p/1')
  expect(downIntegerChild(['#p/1', '#p/01'], '#p')).toBe('#p/1')
  // no direct integer children of parent: undefined (falls through to existing named-child choice)
  expect(downIntegerChild([], '#p')).toBeUndefined()
  expect(downIntegerChild(['#p/a', '#p/b', '#p/10a', '#p/-1', '#p/1.5'], '#p')).toBeUndefined()
  expect(downIntegerChild(['#p/0/99', '#other/99', '#p'], '#p')).toBeUndefined()
  expect(downIntegerChild(['#p/9', '#p/plan-b'], '#p/branch')).toBeUndefined()
})

test('isNameOnlyContent: distinguishes label-only items from items with any visible content', () => {
  const label = '<mark class="label unique" title="#map">map</mark>'
  // name-only: hidden tags, blank lines, styles, comments, hidden sections and _log do not count as content
  for (const [name, html] of [
    ['bare label', `<p>${label}</p>`],
    [
      'label with trailing hidden marks',
      `<p>${label}</p>\n<mark class="hidden" title="#pin">pin</mark> <mark class="hidden" title="#autodep">autodep</mark>\n`,
    ],
    ['label with inline hidden mark', `<p>${label} <mark class="hidden" title="#pin">pin</mark></p>`],
    ['label with blank lines and nbsp', `<p>${label}<br>&nbsp;</p><p>&nbsp;<br></p>`],
    ['label with style tag', `<p>${label} <style>#item-1 { color: red; }</style></p>`],
    ['label with newline then style', `<p>${label}<br><style>#item-1 { color: red; }</style></p>`],
    ['label with html comment', `<p>${label} <!-- note --></p>`],
    [
      'label with hidden section (nested div)',
      `<p>${label}</p>\n<div style="display: none;"><div><p>hidden</p></div></div>`,
    ],
    ['label with _log block', `<p>${label}</p>\n<pre><code class="_log">INFO: ok</code></pre>\n`],
  ]) {
    expect(isNameOnlyContent(html), name).toBe(true)
  }

  // has other content: any visible text, extra mark, missing hidden tag, list, code, frame, script or open HTML
  for (const [name, html] of [
    ['one-line description', `<p>${label} overview of the map</p>`],
    ['punctuation after label', `<p>${label}.</p>`],
    ['second paragraph', `<p>${label}</p><p>second line</p>`],
    ['list after label', `<p>${label}</p><ul><li><span class="list-item">one</span></li></ul>`],
    ['written child tag', `<p>${label} <mark title="#map/a">a</mark></p>`],
    ['repeated label mark', `<p>${label} ${label}</p>`],
    ['visible missing hidden tag', `<p>${label}</p>\n<mark class="missing hidden" title="#gone">gone</mark>\n`],
    ['code block', `<p>${label}</p><pre><code class="js">1 + 1</code></pre>`],
    ['inert frame', `<p>${label}<span class="vault-result" data-vault-marker="m1"></span></p>`],
    ['image', `<p>${label}<br><img src="/x.png"></p>`],
    ['script', `<p>${label}</p><script>1</script>`],
    ['open div wrapper', `<div><p>${label}</p>`],
    ['unclosed hidden div', `<p>${label}</p><div style="display: none;"><div>unclosed`],
    ['unlabeled item', '<p>plain text</p>'],
  ]) {
    expect(isNameOnlyContent(html), name).toBe(false)
  }
})

test('shortenChildTag, renderChildMarks, and insertInlineChildTags', () => {
  expect(shortenChildTag('#Map/Tech', '#map')).toBe('#/Tech')
  expect(shortenChildTag('#Chat/10', '#chat')).toBe('#/10')
  expect(shortenChildTag('#p/plan-b', '#p/0/0')).toBe('#/plan-b')
  expect(shortenChildTag('#p/deep/x', '#p/0/0')).toBe('#/deep/x')
  expect(shortenChildTag('#p/plan-b', '#p/0/0/0/0')).toBe('#p/plan-b')

  const marks = renderChildMarks('item1', '#map', ['#Map/1', '#Map/Tech', '#Map/a\\b'])
  expect(marks).toContain('class="child-tag"')
  expect(marks).toContain('title="#Map/1"')
  expect(marks).toContain('>1</mark>')
  expect(marks).toContain('title="#Map/Tech"')
  expect(marks).toContain('>Tech</mark>')
  // backslash in label stays validly escaped inside the JS string literal in onmousedown
  expect(marks).toContain('a\\\\b')

  const bare = '<p><mark class="label unique" title="#map">map</mark></p>'
  expect(insertInlineChildTags(bare, '<mark class="child-tag">a</mark>')).toBe(
    '<p><mark class="label unique" title="#map">map</mark> <span class="child-tags"><mark class="child-tag">a</mark></span></p>',
  )
  // stray <br> before <style> is dropped so children stay on one line, while <style> and comments survive
  const withStyle = '<p><mark class="label unique" title="#map">map</mark><br><!-- <br> --><style>#x{}</style></p>'
  expect(insertInlineChildTags(withStyle, '<mark class="child-tag">a</mark>')).toBe(
    '<p><mark class="label unique" title="#map">map</mark> <span class="child-tags"><mark class="child-tag">a</mark></span><!-- <br> --><style>#x{}</style></p>',
  )
})

test('a label keeps its own boundary where lowercasing lengthens it (labelTextOf, shortenChildTag)', () => {
  // as the route reads an item: the label is the first tag of the WHOLE lowercased line (a capital
  // sigma lowercases by what follows it there), labelText the line's slice of the label's length
  const read = (line: string) => {
    const label: string = parseTags(line.toLowerCase()).raw[0]
    return { label, labelText: line.slice(0, label.length) }
  }
  // the titles and texts of the marks a parent draws for children with these first lines
  const drawn = (parent: string, ...lines: string[]) => {
    const children = lines.map(line => (({ label, labelText }) => labelTextOf(labelText, label))(read(line)))
    const marks = renderChildMarks('item1', read(parent).label, children.join(' ').split(' ').filter(Boolean))
    return [...marks.matchAll(/title="([^"]*)"[^>]*>([^<]*)<\/mark>/g)].map(m => [m[1], m[2]])
  }
  expect(read('#İstanbul/İzmir travel'), 'the app\'s labelText runs past such a label (the quirk this works around)').toEqual({ label: '#i̇stanbul/i̇zmir', labelText: '#İstanbul/İzmir t' })
  expect(drawn('#İstanbul', '#İstanbul/İzmir travel'), 'the next word stays out of the child').toEqual([['#İstanbul/İzmir', 'İzmir']])
  expect(drawn('#p', '#p/İzmir: museums'), 'a colon stays out of the child').toEqual([['#p/İzmir', 'İzmir']])
  expect(drawn('#p', '#p/İİİİΣ:a b'), 'a capital sigma before a delimiter and a letter: one mark').toEqual([['#p/İİİİΣ', 'İİİİΣ']])
  expect(drawn('#İstanbul', '#İstanbul/ΟΣ.A'), 'a period stays out of the child').toEqual([['#İstanbul/ΟΣ', 'ΟΣ']])
  expect(drawn('#İstanbul/İzmir x', '#İstanbul/İzmir/park'), 'a deeper child keeps its first letter').toEqual([['#İstanbul/İzmir/park', 'park']])
  expect(drawn('#Map', '#Map/Tech notes', '#Map/1'), 'ordinary labels are the slices they always were').toEqual([['#Map/Tech', 'Tech'], ['#Map/1', '1']])
  expect(labelTextOf('#Map', '#map'), 'a header that is its label').toBe('#Map')
  expect(labelTextOf('plain text', ''), 'no label, no text').toBe('')
  expect(shortenChildTag('#İstanbul/İzmir', '#İstanbul'.toLowerCase()), 'a direct child is cut at its own slash').toBe('#/İzmir')
  expect(shortenChildTag('#İstanbul/plan', '#İstanbul/İzmir'.toLowerCase()), 'a sibling under the same parent').toBe('#/plan')
})

const seq = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i)

const labelsOf = (items: FoldItem[]) =>
  items.map(it => (it.kind === 'chip' ? String(it.num) : `${it.first}–${it.last}`))

// invariant checked on every fold plan: every child index appears exactly once, in order, and every
// range holds at least two unselected children with accurate first/last bounds
function assertPartition(nums: readonly number[], items: FoldItem[], selected: ReadonlySet<number> = new Set()) {
  const seen: number[] = []
  for (const it of items) {
    if (it.kind === 'chip') {
      expect(nums[it.index], 'chip num matches input').toBe(it.num)
      seen.push(it.index)
    } else {
      expect(it.indices.length, `range ${it.key} holds at least 2 children`).toBeGreaterThanOrEqual(2)
      expect(it.first, `range ${it.key} first`).toBe(nums[it.indices[0]])
      expect(it.last, `range ${it.key} last`).toBe(nums[it.indices[it.indices.length - 1]])
      expect(it.first, `range ${it.key} strictly ordered`).toBeLessThan(it.last)
      for (const idx of it.indices) {
        expect(selected.has(nums[idx]), `selected ${nums[idx]} must not sit inside ${it.key}`).toBe(false)
        seen.push(idx)
      }
    }
  }
  expect(seen, 'every child index appears once and in order').toEqual(nums.map((_, i) => i))
}

test('foldChildNumbers: 16 children fold nothing and 17 do', () => {
  expect([childTags.RANGE_FOLD_MIN, childTags.RANGE_TEN, childTags.RANGE_HUNDRED, childTags.RANGE_OPEN_TENS]).toEqual([16, 10, 100, 2])
  // 16 children spanning three tens-blocks (0..5, 10..14, 20..24): at threshold, nothing folds
  const sixteen = [...seq(0, 5), ...seq(10, 14), ...seq(20, 24)]
  expect(sixteen.length).toBe(16)
  const plan16 = childTags.foldChildNumbers(sixteen)
  assertPartition(sixteen, plan16)
  expect(labelsOf(plan16)).toEqual(sixteen.map(String))

  // 17 children spanning three tens-blocks: past threshold, oldest block folds
  const seventeen = [...sixteen, 25]
  expect(seventeen.length).toBe(17)
  const plan17 = childTags.foldChildNumbers(seventeen)
  assertPartition(seventeen, plan17)
  expect(labelsOf(plan17)).toEqual(['0–5', ...seq(10, 14).map(String), ...seq(20, 25).map(String)])

  // contiguous 0..19 fits inside the newest two blocks of ten (0..9 and 10..19); 0..20 folds 0–9
  const twenty = seq(0, 19)
  const plan20 = childTags.foldChildNumbers(twenty)
  assertPartition(twenty, plan20)
  expect(labelsOf(plan20)).toEqual(twenty.map(String))
  const twentyOne = seq(0, 20)
  const plan21 = childTags.foldChildNumbers(twentyOne)
  assertPartition(twentyOne, plan21)
  expect(labelsOf(plan21)).toEqual(['0–9', ...seq(10, 20).map(String)])
  // feeding the first range's emitted key back opens all 21 chips at once (single-ten shortcut)
  expect(plan21[0].kind).toBe('range')
  if (plan21[0].kind === 'range') {
    const reopened = childTags.foldChildNumbers(twentyOne, new Set(), new Set([plan21[0].key]))
    assertPartition(twentyOne, reopened)
    expect(labelsOf(reopened), 'opening single-ten range key reveals all 21 chips in one step').toEqual(
      twentyOne.map(String),
    )
  }
})

test('foldChildNumbers: 0 to 147 and 0 to 150 keep the newest two blocks of ten open', () => {
  const n147 = seq(0, 147)
  const p147 = childTags.foldChildNumbers(n147, new Set([147]))
  assertPartition(n147, p147, new Set([147]))
  expect(labelsOf(p147)).toEqual(['0–99', '100–129', ...seq(130, 147).map(String)])

  const n150 = seq(0, 150)
  const p150 = childTags.foldChildNumbers(n150, new Set([150]))
  assertPartition(n150, p150, new Set([150]))
  expect(labelsOf(p150)).toEqual(['0–99', '100–139', ...seq(140, 150).map(String)])
})

test('foldChildNumbers: 0 to 60 with gaps (3, 7, 12, 40 deleted) labels ranges by first to last held', () => {
  const dropped = new Set([3, 7, 12, 40])
  const nums = seq(0, 60).filter(n => !dropped.has(n))
  const folded = childTags.foldChildNumbers(nums)
  assertPartition(nums, folded)
  expect(labelsOf(folded)).toEqual(['0–49', ...seq(50, 60).map(String)])

  const openHundred = childTags.foldChildNumbers(nums, new Set(), new Set(['hundred:0-49']))
  assertPartition(nums, openHundred)
  // 40 was deleted, so the 40s ten-range reads 41–49 (first to last held, not 40–49)
  expect(labelsOf(openHundred)).toEqual(['0–9', '10–19', '20–29', '30–39', '41–49', ...seq(50, 60).map(String)])

  const openTens = childTags.foldChildNumbers(nums, new Set(), new Set(['hundred:0-49', 'ten:0-9', 'ten:41-49']))
  assertPartition(nums, openTens)
  expect(labelsOf(openTens)).toEqual([
    '0', '1', '2', '4', '5', '6', '8', '9',
    '10–19', '20–29', '30–39',
    ...seq(41, 49).map(String),
    ...seq(50, 60).map(String),
  ])
})

test('foldChildNumbers: selected child at start, middle, end of a hundred and two selected in one ten', () => {
  const nums = seq(0, 147)
  const tail = seq(130, 147).map(String)

  for (const [name, sel, head] of [
    ['start of hundred (0)', [0], ['0', '1–99', '100–129']],
    ['second in hundred (1): single-child run 0 stands as chip', [1], ['0', '1', '2–99', '100–129']],
    ['middle of hundred (60)', [60], ['0–59', '60', '61–99', '100–129']],
    ['end of hundred (99)', [99], ['0–98', '99', '100–129']],
    ['penultimate in hundred (98): single-child run 99 stands as chip', [98], ['0–97', '98', '99', '100–129']],
    ['two selected in one ten (62, 65)', [62, 65], ['0–61', '62', '63–64', '65', '66–99', '100–129']],
    ['two selected one apart in one ten (62, 64): 63 stands as chip', [62, 64], ['0–61', '62', '63', '64', '65–99', '100–129']],
  ] as [string, number[], string[]][]) {
    const s = new Set(sel)
    const plan = childTags.foldChildNumbers(nums, s)
    assertPartition(nums, plan, s)
    expect(labelsOf(plan), name).toEqual([...head, ...tail])
  }
})

test('foldChildNumbers: opening a hundred then one of its tens, and changing children after opening', () => {
  const nums = seq(0, 147)
  const tail = seq(130, 147).map(String)

  const openH = childTags.foldChildNumbers(nums, new Set([147]), new Set(['hundred:0-99']))
  assertPartition(nums, openH, new Set([147]))
  expect(labelsOf(openH)).toEqual([
    '0–9', '10–19', '20–29', '30–39', '40–49', '50–59', '60–69', '70–79', '80–89', '90–99',
    '100–129',
    ...tail,
  ])

  const openHT = childTags.foldChildNumbers(nums, new Set([147]), new Set(['hundred:0-99', 'ten:20-29']))
  assertPartition(nums, openHT, new Set([147]))
  expect(labelsOf(openHT)).toEqual([
    '0–9', '10–19',
    ...seq(20, 29).map(String),
    '30–39', '40–49', '50–59', '60–69', '70–79', '80–89', '90–99',
    '100–129',
    ...tail,
  ])

  // selecting a child inside an opened ten keeps that ten open
  const selInside = childTags.foldChildNumbers(nums, new Set([25]), new Set(['hundred:0-99', 'ten:20-29']))
  assertPartition(nums, selInside, new Set([25]))
  expect(labelsOf(selInside)).toEqual(labelsOf(openHT))

  // children changed since opening: endpoint 0 and interior 25 deleted; range bounds stay accurate
  const shrunk = nums.filter(n => n !== 0 && n !== 25)
  const afterDelete = childTags.foldChildNumbers(shrunk, new Set(), new Set(['hundred:0-99', 'ten:20-29']))
  assertPartition(shrunk, afterDelete)
  expect(labelsOf(afterDelete)).toEqual([
    '1–9', '10–19',
    '20', '21', '22', '23', '24', '26', '27', '28', '29',
    '30–39', '40–49', '50–59', '60–69', '70–79', '80–89', '90–99',
    '100–129',
    ...tail,
  ])

  // children grew so an opened partial hundred (100–129) now spans 100–139, and stale keys are ignored
  const grown = seq(0, 150)
  const afterGrow = childTags.foldChildNumbers(grown, new Set(), new Set(['hundred:100-129', 'hundred:500-599']))
  assertPartition(grown, afterGrow)
  expect(labelsOf(afterGrow)).toEqual(['0–99', '100–139', ...seq(140, 150).map(String)])

  // children dropped below threshold while ranges were open
  const small = seq(0, 12)
  const afterSmall = childTags.foldChildNumbers(small, new Set(), new Set(['hundred:0-99', 'ten:20-29']))
  assertPartition(small, afterSmall)
  expect(labelsOf(afterSmall)).toEqual(small.map(String))
})

test('foldChildNumbers: outlier numbered far above the rest (0 to 20 and 5000) and partition sweep', () => {
  const nums = [...seq(0, 20), 5000]
  const folded = childTags.foldChildNumbers(nums)
  assertPartition(nums, folded)
  expect(labelsOf(folded)).toEqual(['0–20', '5000'])

  const openH = childTags.foldChildNumbers(nums, new Set(), new Set(['hundred:0-20']))
  assertPartition(nums, openH)
  // single child 20 in its ten stands as a chip, never 20–20
  expect(labelsOf(openH)).toEqual(['0–9', '10–19', '20', '5000'])

  const openT = childTags.foldChildNumbers(nums, new Set(), new Set(['hundred:0-20', 'ten:0-9']))
  assertPartition(nums, openT)
  expect(labelsOf(openT)).toEqual([...seq(0, 9).map(String), '10–19', '20', '5000'])

  // sweep lengths, gaps, duplicates (#p/01 and #p/1), selections, and opened sets for partition invariant
  const cases: { nums: number[]; sel: number[]; open: string[] }[] = [
    { nums: [], sel: [], open: [] },
    { nums: [0, 1, 1, 2, ...seq(3, 25)], sel: [1], open: [] },
    { nums: [1, 1, ...seq(10, 30)], sel: [], open: [] },
    { nums: seq(0, 125), sel: [], open: ['ten:100-109'] },
    { nums: seq(0, 215).filter(n => n % 7 !== 0), sel: [1, 50, 99, 100, 150, 200], open: ['hundred:0-99', 'ten:50-59'] },
  ]
  for (const c of cases) {
    const sel = new Set(c.sel)
    const plan = childTags.foldChildNumbers(c.nums, sel, new Set(c.open))
    assertPartition(c.nums, plan, sel)
  }
})
