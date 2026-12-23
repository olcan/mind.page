import { expect, test } from '@playwright/test'

import _ from 'lodash'
import {
  HIDDEN_UNSAVED_ENTRY,
  HIDDEN_UNSAVED_NAME,
  UNSAVED_LIST_MAX,
  UNSAVED_NAME_MAX,
  hasChangedAttrs,
  hasPendingItemWrite,
  hasUnsavedAttr,
  reloadQuestion,
  topBoxCopyState,
  unsavedCopyText,
  unsavedListHtml,
  unsavedName,
  unsavedNotice,
  unsavedText,
  type UnsavedEntry,
} from '../../src/unsaved_list.js'

// the unsaved items by name (src/unsaved_list.ts): an item's name, a name as text and nothing
// else, the list's one line of markup, and the two dialogs' contents. The browser row that shows
// the list in the app's real dialog, with hostile names, is in tests/e2e/lifecycle.spec.ts

const ZWSP = String.fromCharCode(0x200b)
// every tag in a piece of markup, by its name with a slash for a closing one
const tags = (html: string) => [...html.matchAll(/<(\/?)([a-zA-Z][a-zA-Z0-9]*)/g)].map(m => m[1] + m[2])
const entry = (name: string, state: UnsavedEntry['state'] = 'editing'): UnsavedEntry => ({ name, state })

test("an item's name is its own label, else the first line of its text that has words", () => {
  expect([
    unsavedName('#note', 'other words'),
    unsavedName('  #note  ', ''),
    unsavedName('', 'first line\nsecond line'),
    unsavedName(null, '\n  \n  the third   line  has\twords \nmore'),
    unsavedName(undefined, undefined),
    unsavedName('', ' \n\t\n'),
  ]).toEqual(['#note', '#note', 'first line', 'the third line has words', 'an empty item', 'an empty item'])
})

test('an item without a label of its own carries the reference that finds it, so two of them never read alike', () => {
  // two entries of a log share its label and can share their words: the reference tells them apart
  const [first, second] = [unsavedName('', '#log fixed the reload', 'id:AAAA1111'), unsavedName('', '#log fixed the reload', 'id:BBBB2222')]
  expect([first, second]).toEqual(['#log fixed the reload (id:AAAA1111)', '#log fixed the reload (id:BBBB2222)'])
  expect([
    unsavedName('#note', 'other words', 'id:AAAA1111'), // a label of its own needs none
    unsavedName('', '', 'id:AAAA1111'),
    unsavedName('', 'x'.repeat(UNSAVED_NAME_MAX + 5), 'id:AAAA1111'), // the cut is the words', never the reference's
    unsavedName('', 'words', `  id:AA${ZWSP}AA\n1111 `),
    unsavedName('', 'words', null),
  ]).toEqual(['#note', 'an empty item (id:AAAA1111)', 'x'.repeat(UNSAVED_NAME_MAX) + '… (id:AAAA1111)', 'words (id:AAAA 1111)', 'words'])
})

test('a name is cut at whole characters, and the zero-width spaces of the editor are left out', () => {
  const long = 'x'.repeat(UNSAVED_NAME_MAX + 5)
  const exact = 'y'.repeat(UNSAVED_NAME_MAX)
  const pairs = '😀'.repeat(UNSAVED_NAME_MAX + 1) // each one is two code units
  const spaced = 'z'.repeat(UNSAVED_NAME_MAX - 1) + ' tail'
  expect([
    unsavedName('', long),
    unsavedName('', exact),
    unsavedName('', pairs),
    unsavedName('', spaced),
    unsavedName(`#la${ZWSP}bel`, ''),
    unsavedName('', `https://exam${ZWSP}ple.com/a${ZWSP}b`),
  ]).toEqual([
    'x'.repeat(UNSAVED_NAME_MAX) + '…',
    exact,
    '😀'.repeat(UNSAVED_NAME_MAX) + '…',
    'z'.repeat(UNSAVED_NAME_MAX - 1) + '…', // (the space before the cut is not kept)
    '#label',
    'https://example.com/ab',
  ])
})

test('a text is shown as its characters: markup escaped, on one line, and no address left for a link', () => {
  expect(unsavedText(`<img src=x onerror="hit()"> & 'q' \`c\``)).toBe('&#60;img src=x onerror=&#34;hit()&#34;&#62; &#38; &#39;q&#39; &#96;c&#96;')
  expect(unsavedText('a\n\nb\tc  d')).toBe('a b c d')
  expect(unsavedText('see https://evil.example/a and http://evil.example/b, ftp://x')).toBe('see https&#58;//evil.example/a and http&#58;//evil.example/b, ftp&#58;//x')
  // an entity typed by hand stays text too: its ampersand is escaped, so it names no address
  expect(unsavedText('https&#58;//evil.example')).toBe('https&#38;#58;//evil.example')
})

test('the list is one line of markup with the names as text, whatever they hold', () => {
  const hostile = [
    '<img src=x onerror="window.__hit=1">',
    '<script>window.__hit=1</script>',
    '[a link](https://evil.example/a) ![pic](https://evil.example/p)',
    'two\n\nparagraphs # heading\n- item',
    '</li></ul><a href="https://evil.example">out</a>',
    '#tag `code` *bold* _it_ ~~no~~ $x$',
  ]
  const html = unsavedListHtml(hostile.map(name => entry(name)))
  expect(html.includes('\n'), 'one line').toBe(false)
  expect(html.includes('://'), 'no address a link could be made of').toBe(false)
  // the list's own tags and no other: one `ul`, and for each item a `li` with its two `span`s
  expect(tags(html)).toEqual(['ul', ...hostile.flatMap(() => ['li', 'span', '/span', 'span', '/span', '/li']), '/ul'])
  for (const name of hostile) expect(html, name).toContain(`<span class="name">${unsavedText(name)}</span>`)
})

test('each item says what would be lost of it, and an unknown state reads as not saved', () => {
  const html = unsavedListHtml([entry('a', 'editing'), entry('b', 'saving'), entry('c', 'unsaved'), entry('d', 'other' as UnsavedEntry['state'])])
  expect([...html.matchAll(/<span class="state"[^>]*>([^<]*)<\/span>/g)].map(m => m[1])).toEqual([
    '(being edited)',
    '(being saved)',
    '(not saved)',
    '(not saved)',
  ])
})

test('a long list names its first items and counts the rest', () => {
  const many = Array.from({ length: UNSAVED_LIST_MAX + 3 }, (_, i) => entry(`item ${i + 1}`))
  const html = unsavedListHtml(many)
  expect((html.match(/<span class="name">/g) ?? []).length).toBe(UNSAVED_LIST_MAX)
  expect(html).toContain(`<span class="name">item ${UNSAVED_LIST_MAX}</span>`)
  expect(html).not.toContain(`item ${UNSAVED_LIST_MAX + 1}<`)
  expect(html).toMatch(/<li class="more"[^>]*>and 3 more<\/li><\/ul>$/)
  // at the limit and under it nothing is counted
  expect(unsavedListHtml(many.slice(0, UNSAVED_LIST_MAX))).not.toContain('more')
  expect(unsavedListHtml([entry('one')], 1)).not.toContain('more')
  expect(unsavedListHtml([entry('one'), entry('two')], 1)).toContain('and 1 more')
})

test("the reload question keeps its words, with the list under them; the notice counts the items", () => {
  const one = [entry('#note', 'unsaved')]
  const two = [entry('#note', 'unsaved'), entry('words', 'saving')]
  expect(reloadQuestion(one)).toBe(`Reload and discard unsaved changes?\n\n${unsavedListHtml(one)}`)
  // (the notice speaks of the moment the box was asked for: an item may have been saved since)
  expect(unsavedNotice(one)).toBe(`When the page was about to go, one item had unsaved changes:\n\n${unsavedListHtml(one)}`)
  expect(unsavedNotice(two)).toBe(`When the page was about to go, 2 items had unsaved changes:\n\n${unsavedListHtml(two)}`)
})

test('a pending push reads as not pushed yet, and its name with markup stays text', () => {
  const hostile = [
    '<img src=x onerror="window.__hit=1"> https://evil.example/b',
    '<script>window.__hit=1</script> <b>b</b> & "q" \'q\' `c`',
    '</li></ul><a href="https://evil.example">out</a>',
  ]
  const entries = hostile.map(name => entry(name, 'pushing'))
  const html = unsavedListHtml(entries)
  expect(html.includes('\n'), 'one line').toBe(false)
  expect(html.includes('://'), 'no address left for a link').toBe(false)
  expect(tags(html)).toEqual(['ul', ...hostile.flatMap(() => ['li', 'span', '/span', 'span', '/span', '/li']), '/ul'])
  expect([...html.matchAll(/<span class="state"[^>]*>([^<]*)<\/span>/g)].map(m => m[1])).toEqual(
    hostile.map(() => '(not pushed yet)')
  )
  for (const name of hostile) expect(html, name).toContain(`<span class="name">${unsavedText(name)}</span>`)
})

test('the reload question and the kept-page notice distinguish unsaved changes, pending pushes, and mixed lists', () => {
  const unsavedOne = [entry('#a', 'unsaved')]
  const unsavedTwo = [entry('#a', 'editing'), entry('#b', 'saving')]
  const pushOne = [entry('#p1', 'pushing')]
  const pushTwo = [entry('#p1', 'pushing'), entry('#p2', 'pushing')]
  const mixedTwo = [entry('#a', 'unsaved'), entry('#p1', 'pushing')]
  const mixedThree = [entry('#a', 'editing'), entry('#b', 'saving'), entry('#p1', 'pushing')]

  expect(reloadQuestion(unsavedOne)).toBe(`Reload and discard unsaved changes?\n\n${unsavedListHtml(unsavedOne)}`)
  expect(reloadQuestion(unsavedTwo)).toBe(`Reload and discard unsaved changes?\n\n${unsavedListHtml(unsavedTwo)}`)
  expect(reloadQuestion(pushOne)).toBe(`Reload with one push pending?\n\n${unsavedListHtml(pushOne)}`)
  expect(reloadQuestion(pushTwo)).toBe(`Reload with 2 pushes pending?\n\n${unsavedListHtml(pushTwo)}`)
  expect(reloadQuestion(mixedTwo)).toBe(`Reload and discard unsaved changes?\n\n${unsavedListHtml(mixedTwo)}`)
  expect(reloadQuestion(mixedThree)).toBe(`Reload and discard unsaved changes?\n\n${unsavedListHtml(mixedThree)}`)

  expect(unsavedNotice(unsavedOne)).toBe(`When the page was about to go, one item had unsaved changes:\n\n${unsavedListHtml(unsavedOne)}`)
  expect(unsavedNotice(unsavedTwo)).toBe(`When the page was about to go, 2 items had unsaved changes:\n\n${unsavedListHtml(unsavedTwo)}`)
  expect(unsavedNotice(pushOne)).toBe(`When the page was about to go, one push was pending:\n\n${unsavedListHtml(pushOne)}`)
  expect(unsavedNotice(pushTwo)).toBe(`When the page was about to go, 2 pushes were pending:\n\n${unsavedListHtml(pushTwo)}`)
  expect(unsavedNotice(mixedTwo)).toBe(`When the page was about to go, 2 items had unsaved changes or pending pushes:\n\n${unsavedListHtml(mixedTwo)}`)
  expect(unsavedNotice(mixedThree)).toBe(`When the page was about to go, 3 items had unsaved changes or pending pushes:\n\n${unsavedListHtml(mixedThree)}`)
})

test('pending deletes render as being deleted, escape a hostile name, and format delete-only vs mixed lists', () => {
  const hostile = '<img src=x onerror="window.__hit=1"> https://evil.example/d & <b>b</b>'
  const delOne = [entry(hostile, 'deleting')]
  const html = unsavedListHtml(delOne)
  expect(html.includes('\n') || html.includes('://')).toBe(false)
  expect(tags(html)).toEqual(['ul', 'li', 'span', '/span', 'span', '/span', '/li', '/ul'])
  expect(html).toContain(`<span class="name">${unsavedText(hostile)}</span> <span class="state" style="opacity:0.6">(being deleted)</span>`)

  const cases: Array<[UnsavedEntry[], string, string]> = [
    [delOne, 'Reload with one delete pending?', 'When the page was about to go, one delete was pending:'],
    [[entry('#d1', 'deleting'), entry('#d2', 'deleting')], 'Reload with 2 deletes pending?', 'When the page was about to go, 2 deletes were pending:'],
    [[entry('#d1', 'deleting'), entry('#p1', 'pushing')], 'Reload with 2 items pending?', 'When the page was about to go, 2 items had pending work:'],
    [[entry('#a', 'unsaved'), entry('#d1', 'deleting')], 'Reload and discard unsaved changes?', 'When the page was about to go, 2 items had pending work:'],
    [[entry('#a', 'editing'), entry('#d1', 'deleting'), entry('#p1', 'pushing')], 'Reload and discard unsaved changes?', 'When the page was about to go, 3 items had pending work:'],
  ]
  for (const [list, q, n] of cases) {
    expect(reloadQuestion(list)).toBe(`${q}\n\n${unsavedListHtml(list)}`)
    expect(unsavedNotice(list)).toBe(`${n}\n\n${unsavedListHtml(list)}`)
  }
})

test('pending agent commands render as being sent, escape hostile names, and format command-only vs mixed lists', () => {
  const hostile = '<img src=x onerror="window.__hit=1"> https://evil.example/c'
  const cmdHostile = [entry(hostile, 'commanding')]
  const html = unsavedListHtml(cmdHostile)
  expect(html.includes('\n') || html.includes('://')).toBe(false)
  expect(tags(html)).toEqual(['ul', 'li', 'span', '/span', 'span', '/span', '/li', '/ul'])
  expect(html).toContain(`<span class="name">${unsavedText(hostile)}</span> <span class="state" style="opacity:0.6">(being sent)</span>`)

  const oneCmd = [entry('Agent command', 'commanding')]
  const twoCmds = [entry('Agent command', 'commanding'), entry('Agent command', 'commanding')]
  expect(unsavedListHtml(oneCmd)).toContain('<span class="name">Agent command</span> <span class="state" style="opacity:0.6">(being sent)</span>')

  const cases: Array<[UnsavedEntry[], string, string]> = [
    [oneCmd, 'Reload with one command pending?', 'When the page was about to go, one command was pending:'],
    [twoCmds, 'Reload with 2 commands pending?', 'When the page was about to go, 2 commands were pending:'],
    [[...oneCmd, entry('#d1', 'deleting')], 'Reload with work pending?', 'When the page was about to go, there was pending work:'],
    [[...oneCmd, entry('#p1', 'pushing')], 'Reload with work pending?', 'When the page was about to go, there was pending work:'],
    [[...oneCmd, entry('#d1', 'deleting'), entry('#p1', 'pushing')], 'Reload with work pending?', 'When the page was about to go, there was pending work:'],
    [[entry('#a', 'editing'), ...oneCmd], 'Reload and discard unsaved changes?', 'When the page was about to go, there was pending work:'],
    [[entry('#a', 'unsaved'), ...oneCmd, entry('#d1', 'deleting')], 'Reload and discard unsaved changes?', 'When the page was about to go, there was pending work:'],
  ]
  for (const [list, q, n] of cases) {
    expect(reloadQuestion(list)).toBe(`${q}\n\n${unsavedListHtml(list)}`)
    expect(unsavedNotice(list)).toBe(`${n}\n\n${unsavedListHtml(list)}`)
  }
})

test('hasChangedAttrs: live vs saved attributes, defaults, fixed owner vs visitor, key/index changes, restoration, and ignored fields', () => {
  const own = { readonly: false, fixed: false, equal: _.isEqual }
  const fixedOwner = { readonly: false, fixed: true, equal: _.isEqual }
  const fixedVisitor = { readonly: true, fixed: true, equal: _.isEqual }
  const pub0 = { keys: ['pub'], indices: { pub: 0 } }
  const pub1 = { keys: ['pub'], indices: { pub: 1 } }
  const twoKeys = { keys: ['pub', 'alt'], indices: { pub: 0, alt: 1 } }

  const cases: Array<[string, Parameters<typeof hasChangedAttrs>[0], typeof own, boolean]> = [
    ['missing defaults clean', { editable: true, shared: null, attr: null, savedAttr: null }, own, false],
    ['empty attr map clean', { editable: true, shared: null, attr: {}, savedAttr: {} }, own, false],
    ['explicit null shared clean', { editable: true, shared: null, attr: { shared: null }, savedAttr: { shared: null } }, own, false],
    ['unconfirmed pre-timer unshare (attr still old, no saveTask)', { editable: true, shared: null, attr: { shared: pub0 }, savedAttr: { shared: pub0 } }, own, true],
    ['editor-open post-timer editable=false (attr already mirrored, savedAttr old, no task)', { editable: false, shared: null, attr: { editable: false }, savedAttr: null, tasks: {} }, own, true],
    ['remove one key while another remains', { editable: true, shared: pub0, attr: { shared: twoKeys }, savedAttr: { shared: twoKeys } }, own, true],
    ['sharing index change', { editable: true, shared: pub1, attr: { shared: pub0 }, savedAttr: { shared: pub0 } }, own, true],
    ['unchanged share restoration in same turn', { editable: true, shared: pub0, attr: { shared: pub0 }, savedAttr: { shared: pub0 } }, own, false],
    ['unrelated metadata and soft-touch fields ignored', { editable: true, shared: null, attr: { sha: 'new' } as any, savedAttr: { sha: 'old' } as any }, own, false],
    ['fixed visitor never dirty', { editable: true, shared: null, attr: { editable: false, shared: pub0 }, savedAttr: { editable: false, shared: pub0 } }, fixedVisitor, false],
    ['fixed owner with forced displayed editable=true stays clean when staged attr.editable matches savedAttr', { editable: true, shared: pub0, attr: { editable: false, shared: pub0 }, savedAttr: { editable: false, shared: pub0 } }, fixedOwner, false],
    ['fixed owner explicit /_edit setter task uses live editable', { editable: true, shared: pub0, attr: { editable: false, shared: pub0 }, savedAttr: { editable: false, shared: pub0 }, tasks: { '_update_attr_async.editable': () => {} } }, fixedOwner, true],
    ['fixed owner unshare is dirty (never exempt whole fixed page)', { editable: true, shared: null, attr: { shared: pub0 }, savedAttr: { shared: pub0 } }, fixedOwner, true],
  ]
  for (const [label, item, opts, want] of cases) expect(hasChangedAttrs(item, opts), label).toBe(want)
})

test('hasPendingItemWrite and hasUnsavedAttr: pre-microtask touch(true), history-only vs successor, stale ack, and outstanding payload comparison', () => {
  const task = Promise.resolve()
  const writeCases: Array<[string, Parameters<typeof hasPendingItemWrite>[0], boolean, boolean]> = [
    ['clean item', { saveSeq: 1, ackedSaveSeq: 1 }, false, false],
    ['equal-text touch(true) before first microtask', { saveTask: task, saveSeq: 1, ackedSaveSeq: undefined }, true, true],
    ['history addDoc alone after latest saveSeq acked', { saveTask: task, saveSeq: 2, ackedSaveSeq: 2 }, true, false],
    ['successor save queued behind history', { saveTask: task, saveSeq: 3, ackedSaveSeq: 2 }, true, true],
    ['stale acknowledgement cannot clear newer saveSeq', { saveTask: task, saveSeq: 4, ackedSaveSeq: 2 }, true, true],
    ['create in flight without saveTask', { saveTask: undefined, saveSeq: undefined, ackedSaveSeq: undefined }, true, true],
  ]
  for (const [label, item, intent, want] of writeCases) expect(hasPendingItemWrite(item, intent), label).toBe(want)

  const pub0 = { shared: { keys: ['pub'], indices: { pub: 0 } } }
  const unshared = { shared: null }
  expect(hasUnsavedAttr(unshared, unshared, [], _.isEqual), 'matching savedAttr with no in-flight write').toBe(false)
  expect(hasUnsavedAttr(unshared, unshared, [{ attr: pub0 }], _.isEqual), 'editor Escape unshare while earlier share is still in unackedWrites').toBe(true)
  expect(hasUnsavedAttr(unshared, pub0, [], _.isEqual), 'differs from savedAttr').toBe(true)
  expect(hasUnsavedAttr(pub0, pub0, [{ attr: pub0 }], _.isEqual), 'matches both savedAttr and in-flight write').toBe(false)
})

test('hidden app state renders one fixed group row without leaking store names, stays visible at and past the cap, and avoids imprecise item counts', () => {
  const hiddenOnly: UnsavedEntry[] = [HIDDEN_UNSAVED_ENTRY]
  const html = unsavedListHtml(hiddenOnly)
  expect(html.includes('\n'), 'one line').toBe(false)
  expect(tags(html)).toEqual(['ul', 'li', 'span', '/span', 'span', '/span', '/li', '/ul'])
  expect(html).toContain(`<span class="name">${HIDDEN_UNSAVED_NAME}</span> <span class="state" style="opacity:0.6">(save unconfirmed)</span>`)

  // Never leaks a caller-supplied store name, key, or markup, and collapses duplicate hidden rows to one
  const leakAttempt: UnsavedEntry[] = [
    { name: 'global_store_secret_id <img src=x onerror=1> https://evil.example/s', state: 'hidden' },
    { name: 'another_store_key', state: 'hidden' },
  ]
  const cleanHtml = unsavedListHtml(leakAttempt)
  expect(cleanHtml).toBe(html)
  expect(cleanHtml).not.toContain('global_store_secret_id')
  expect(cleanHtml).not.toContain('another_store_key')

  // First in the scrollable list even when named rows reach or exceed UNSAVED_LIST_MAX (never clipped or dropped into "and N more")
  const hiddenLi = '<li><span class="name">Hidden app state</span> <span class="state" style="opacity:0.6">(save unconfirmed)</span></li>'
  const atCap = [...Array.from({ length: UNSAVED_LIST_MAX }, (_, i) => entry(`item ${i + 1}`)), HIDDEN_UNSAVED_ENTRY]
  const atCapHtml = unsavedListHtml(atCap)
  expect(atCapHtml, 'hidden row is first at the 12-row cap').toContain(`>${hiddenLi}<li><span class="name">item 1</span>`)
  expect(atCapHtml, 'no false "and 1 more" when all 12 named items are shown').not.toContain('more')

  const overCap = [...Array.from({ length: UNSAVED_LIST_MAX + 3 }, (_, i) => entry(`item ${i + 1}`)), HIDDEN_UNSAVED_ENTRY]
  const overCapHtml = unsavedListHtml(overCap)
  expect(overCapHtml, 'hidden row is first past the 12-row cap').toContain(`>${hiddenLi}<li><span class="name">item 1</span>`)
  expect(overCapHtml, 'more counts only omitted named items at the end, never the hidden group').toMatch(
    /<li class="more"[^>]*>and 3 more<\/li><\/ul>$/
  )
  expect(overCapHtml).not.toContain('and 4 more')

  const smallCapHtml = unsavedListHtml([entry('one'), entry('two'), HIDDEN_UNSAVED_ENTRY], 1)
  expect(smallCapHtml, 'hidden row precedes named row and omitted count').toContain(`>${hiddenLi}<li><span class="name">one</span>`)
  expect(smallCapHtml).toMatch(/<li class="more"[^>]*>and 1 more<\/li><\/ul>$/)

  // Headings: hidden alone uses unconfirmed wording; mixed never claims a precise number of items
  const cases: Array<[UnsavedEntry[], string, string]> = [
    [hiddenOnly, 'Reload with hidden app state unconfirmed?', 'When the page was about to go, hidden app state was not confirmed saved:'],
    [[entry('#a', 'unsaved'), HIDDEN_UNSAVED_ENTRY], 'Reload and discard unsaved changes?', 'When the page was about to go, there was pending work:'],
    [[entry('#a', 'editing'), entry('#b', 'saving'), HIDDEN_UNSAVED_ENTRY], 'Reload and discard unsaved changes?', 'When the page was about to go, there was pending work:'],
    [[entry('#d1', 'deleting'), HIDDEN_UNSAVED_ENTRY], 'Reload with work pending?', 'When the page was about to go, there was pending work:'],
    [[entry('#p1', 'pushing'), HIDDEN_UNSAVED_ENTRY], 'Reload with work pending?', 'When the page was about to go, there was pending work:'],
    [[entry('Agent command', 'commanding'), HIDDEN_UNSAVED_ENTRY], 'Reload with work pending?', 'When the page was about to go, there was pending work:'],
    [[entry('#d1', 'deleting'), entry('#p1', 'pushing'), HIDDEN_UNSAVED_ENTRY], 'Reload with work pending?', 'When the page was about to go, there was pending work:'],
    [[entry('#a', 'unsaved'), entry('#d1', 'deleting'), entry('#p1', 'pushing'), HIDDEN_UNSAVED_ENTRY], 'Reload and discard unsaved changes?', 'When the page was about to go, there was pending work:'],
  ]
  for (const [list, q, n] of cases) {
    expect(reloadQuestion(list)).toBe(`${q}\n\n${unsavedListHtml(list)}`)
    expect(unsavedNotice(list)).toBe(`${n}\n\n${unsavedListHtml(list)}`)
    expect(q, 'no imprecise item count in mixed reload question').not.toMatch(/\d+/)
    expect(n, 'no imprecise item count in mixed notice').not.toMatch(/\d+/)
  }
})

test('unsavedCopyText formats entries with bodies in list order, preserves cleared drafts and whitespace, strips ZWSPs, and names unnamed entries', () => {
  const zwjEmoji = '👩\u200d💻'
  const entries: UnsavedEntry[] = [
    { name: '#second', state: 'unsaved', body: '  indented line\n\ntrailing  ' },
    { name: `#url${ZWSP}draft`, state: 'editing', body: `draft https://exam${ZWSP}ple.com/a${ZWSP}b ${zwjEmoji}` },
    { name: '#cleared', state: 'editing', body: '' },
    { name: '', state: 'unsaved', body: 'first unnamed line\nsecond line' },
    { name: '   ', state: 'editing', body: '' },
  ]
  const out = unsavedCopyText(entries, `  top box https://exam${ZWSP}ple.com/top${ZWSP}box  `)
  expect(out.includes(ZWSP), 'no U+200B left in copied text').toBe(false)
  expect(out).toBe(
    [
      '=== #second ===\n  indented line\n\ntrailing  ',
      `=== #urldraft ===\ndraft https://example.com/ab ${zwjEmoji}`,
      '=== #cleared ===',
      '=== first unnamed line ===\nfirst unnamed line\nsecond line',
      '=== an empty item ===',
      '=== top box ===\n  top box https://example.com/topbox  ',
    ].join('\n\n')
  )
})

test('unsavedCopyText skips mixed non-body holds, includes all entries past the 12-name display cap, and handles empty or box-only cases', () => {
  const mixed: UnsavedEntry[] = [
    { name: '#keep_edit', state: 'editing', body: '#keep_edit\nopen draft' },
    { name: '#attr_only', state: 'unsaved' },
    { name: '#history_only', state: 'saving' },
    { name: '#del_item', state: 'deleting' },
    { name: 'Agent command', state: 'commanding' },
    { name: '#push_only', state: 'pushing' },
    { name: '#pending_same_text', state: 'saving', body: '#pending_same_text\nre-queued A' },
    HIDDEN_UNSAVED_ENTRY,
  ]
  expect(unsavedCopyText(mixed)).toBe(
    ['=== #keep_edit ===\n#keep_edit\nopen draft', '=== #pending_same_text ===\n#pending_same_text\nre-queued A'].join(
      '\n\n'
    )
  )

  const overCap: UnsavedEntry[] = Array.from({ length: UNSAVED_LIST_MAX + 3 }, (_, i) => ({
    name: `#note_${i + 1}`,
    state: 'unsaved',
    body: `body ${i + 1}`,
  }))
  const overCapOut = unsavedCopyText(overCap)
  expect(overCapOut).toContain('=== #note_1 ===\nbody 1')
  expect(overCapOut).toContain(`=== #note_${UNSAVED_LIST_MAX + 3} ===\nbody ${UNSAVED_LIST_MAX + 3}`)
  expect(overCapOut.split('\n\n').length).toBe(UNSAVED_LIST_MAX + 3)

  expect(unsavedCopyText([], 'scratch box draft')).toBe('=== top box ===\nscratch box draft')
  for (const blank of ['', '   \n\t ', `${ZWSP}  ${ZWSP}`, null, undefined]) {
    expect(topBoxCopyState(blank)).toBe('empty')
    expect(unsavedCopyText([], blank)).toBe('')
  }
  expect(unsavedCopyText([HIDDEN_UNSAVED_ENTRY, { name: '#push_only', state: 'pushing' }], '')).toBe('')
})

test('topBoxCopyState and unsavedCopyText exclude sensitive top-box commands without leaking arguments while keeping ordinary text and commands', () => {
  const excluded: Array<[string, string]> = [
    ['/_proxy_secret fake_proxy_arg_111', 'fake_proxy_arg_111'],
    ['  /_install demo/item.md repo main owner fake_install_arg_222', 'fake_install_arg_222'],
    ['/_update #demo repo main owner fake_update_arg_333', 'fake_update_arg_333'],
    [`/_install${ZWSP} demo/item.md fake_zwsp_arg_444`, 'fake_zwsp_arg_444'],
    ['/_UPDATE\nmultiline fake_upper_arg_555', 'fake_upper_arg_555'],
    ['/_install/demo.md repo main owner DUMMY', 'DUMMY'],
    ['/_update#demo repo main owner DUMMY', 'DUMMY'],
    [`/_install${ZWSP}demo/a.md repo main owner DUMMY`, 'DUMMY'],
    ['/_proxy_secret', ''],
    ['/_install', ''],
    ['/_update', ''],
  ]
  const note: UnsavedEntry = { name: '#safe', state: 'unsaved', body: '#safe\nkeep me' }
  for (const [cmd, secret] of excluded) {
    expect(topBoxCopyState(cmd), cmd).toBe('excluded')
    expect(unsavedCopyText([], cmd), `excluded alone: ${cmd}`).toBe('')
    const withNote = unsavedCopyText([note], cmd)
    expect(withNote, `excluded with note: ${cmd}`).toBe('=== #safe ===\n#safe\nkeep me')
    if (secret) expect(withNote, `argument never echoed: ${secret}`).not.toContain(secret)
  }

  for (const allowed of ['/_zoom 0.9', '/_updates', '/help', '#search term', 'notes about /_install', 'note\n/_update #demo']) {
    expect(topBoxCopyState(allowed), allowed).toBe('copyable')
    expect(unsavedCopyText([], allowed), allowed).toBe(`=== top box ===\n${allowed}`)
  }
})
