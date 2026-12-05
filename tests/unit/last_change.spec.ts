import { expect, test } from '@playwright/test'
import {
  APPROXIMATE_NOTE,
  NO_DIFF_MESSAGE,
  createLastChangeController,
  diffLines,
  findPreviousCopy,
  foldDiff,
  renderInertLine,
  renderLastChangeHtml,
  renderLastChangeMessageHtml,
  scanCodeFences,
  type HistoryEntry,
  type LastChangeView,
  type PreviousCopy,
} from '../../src/last_change.js'

const decodeNumericRefs = (html: string) =>
  html.replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code)))

const stripTags = (html: string) => html.replace(/<[^>]*>/g, '')

type FakeDoc = { id: string; time?: number; saved_at?: unknown; text: string; decryptError?: Error }

function savedAtKey(raw: unknown): number | null {
  if (raw == null) return null
  if (typeof raw === 'number') return raw
  if (raw instanceof Date) return raw.getTime()
  if (typeof raw === 'object') {
    const obj = raw as { seconds?: number; nanoseconds?: number; toMillis?: () => number }
    if (typeof obj.toMillis === 'function') return obj.toMillis()
    if (typeof obj.seconds === 'number' && typeof obj.nanoseconds === 'number') {
      return Math.floor(obj.seconds * 1000 + obj.nanoseconds / 1e6)
    }
  }
  return null
}

// Cuts ONE common history collection by cursor & limit (matching Firestore's DESC + __name__ DESC
// ordering) so stamped and legacy reads cannot contradict each other.
function makeCommonReader(
  docs: FakeDoc[],
  options: { stampedError?: Error; onError?: (e: unknown) => void } = {}
) {
  const stampedCalls: Array<{ pageSize: number; after: string | null }> = []
  const legacyCalls: number[] = []
  let decrypted = 0
  const toEntry = (d: FakeDoc): HistoryEntry<FakeDoc> => ({ doc: d, time: d.time, saved_at: d.saved_at })
  const stampedSorted = () =>
    docs
      .filter(d => d.saved_at != null)
      .slice()
      .sort((a, b) => (savedAtKey(b.saved_at) ?? 0) - (savedAtKey(a.saved_at) ?? 0) || b.id.localeCompare(a.id))
  const legacySorted = () =>
    docs
      .slice()
      .sort((a, b) => (b.time ?? -Infinity) - (a.time ?? -Infinity) || b.id.localeCompare(a.id))
  return {
    stampedCalls,
    legacyCalls,
    get decrypted() {
      return decrypted
    },
    reader: {
      readStampedPage: async (pageSize: number, after: FakeDoc | null) => {
        stampedCalls.push({ pageSize, after: after?.id ?? null })
        if (options.stampedError) throw options.stampedError
        const ordered = stampedSorted()
        const start = after ? ordered.findIndex(d => d.id === after.id) + 1 : 0
        return ordered.slice(start, start + pageSize).map(toEntry)
      },
      readLegacy: async (limitCount: number) => {
        legacyCalls.push(limitCount)
        return legacySorted().slice(0, limitCount).map(toEntry)
      },
      decryptText: async (entry: HistoryEntry<FakeDoc>) => {
        decrypted++
        if (entry.doc.decryptError) throw entry.doc.decryptError
        return entry.doc.text
      },
      onStampedError: options.onError,
    },
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

test('findPreviousCopy reads stamped copies in pages [2, 6, 10] newest-first and stops early', async () => {
  // Usual 2-copy pair costs a single page of 2
  const pair = makeCommonReader([
    { id: 'c2', time: 1000, saved_at: { toMillis: () => 5000 }, text: 'current' },
    { id: 'c1', time: 1000, saved_at: { toMillis: () => 4000 }, text: 'previous' },
    { id: 'c0', time: 1000, saved_at: { toMillis: () => 3000 }, text: 'older' },
  ])
  expect(await findPreviousCopy('current', pair.reader)).toEqual({
    text: 'previous',
    storedAt: 4000,
    approximate: false,
  })
  expect(pair.stampedCalls).toEqual([{ pageSize: 2, after: null }])
  expect(pair.legacyCalls).toEqual([])
  expect(pair.decrypted).toBe(2)

  // Paginates 2 -> 6 -> 10 across duplicate-text copies and stops at the first differing copy (doc #10)
  const many: FakeDoc[] = Array.from({ length: 12 }, (_, i) => ({
    id: `d_${String(20 - i).padStart(2, '0')}`,
    time: 1000,
    saved_at: { seconds: 10, nanoseconds: (20 - i) * 10_000_000 },
    text: i < 9 ? 'current' : i === 9 ? 'target-prev' : 'even-older',
  }))
  const paged = makeCommonReader(many)
  const found = await findPreviousCopy('current', paged.reader)
  expect(found).toEqual({ text: 'target-prev', storedAt: 10_110, approximate: false })
  expect(paged.stampedCalls).toEqual([
    { pageSize: 2, after: null },
    { pageSize: 6, after: 'd_19' },
    { pageSize: 10, after: 'd_13' },
  ])
  expect(paged.legacyCalls).toEqual([])
  expect(paged.decrypted).toBe(10)
})

test('findPreviousCopy catches only the stamped query error (not decryption) and marks legacy fallback approximate', async () => {
  const errors: unknown[] = []
  const indexErr = new Error('FAILED_PRECONDITION: The query requires an index')
  const fallback = makeCommonReader(
    [
      { id: 'c2', time: 2000, saved_at: 2500, text: 'current' },
      { id: 'c1', time: 1000, saved_at: 1500, text: 'prev' },
    ],
    { stampedError: indexErr, onError: e => errors.push(e) }
  )
  const found = await findPreviousCopy('current', fallback.reader)
  expect(errors).toEqual([indexErr])
  expect(fallback.legacyCalls).toEqual([6])
  expect(found).toEqual({ text: 'prev', storedAt: null, approximate: true })

  // Decryption error inside stamped read propagates directly — never mistaken for missing index
  const decryptErrors: unknown[] = []
  const boom = new Error('decrypt failed: bad key')
  const badDecrypt = makeCommonReader(
    [
      { id: 's1', time: 2000, saved_at: 2000, text: 'x', decryptError: boom },
      { id: 'u1', time: 1000, text: 'legacy-fallback' },
    ],
    { onError: e => decryptErrors.push(e) }
  )
  await expect(findPreviousCopy('current', badDecrypt.reader)).rejects.toThrow('decrypt failed: bad key')
  expect(decryptErrors).toEqual([])
  expect(badDecrypt.legacyCalls).toEqual([])
})

test('findPreviousCopy covers stamped-then-unstamped, lowered-time legacy rank, and 6/18 duplicate-copy bounds', async () => {
  // 1. Stamped A followed by unstamped B and C (current C): stamped query returns A with its stored time
  const stampedThenUnstamped = makeCommonReader([
    { id: 'a', time: 1000, saved_at: 1500, text: 'A' },
    { id: 'b', time: 2000, text: 'B' },
    { id: 'c', time: 3000, text: 'C' },
  ])
  expect(await findPreviousCopy('C', stampedThenUnstamped.reader)).toEqual({
    text: 'A',
    storedAt: 1500,
    approximate: false,
  })
  expect(stampedThenUnstamped.legacyCalls).toEqual([])

  // 2. Older copy ranked first in legacy read by time (lowered item time): always approximate, no storedAt
  const loweredTime = makeCommonReader([
    { id: 'v1', time: 3000, text: 'v1' },
    { id: 'v2', time: 2000, text: 'v2' },
    { id: 'v3', time: 1000, text: 'v3' },
  ])
  expect(await findPreviousCopy('v3', loweredTime.reader)).toEqual({
    text: 'v1',
    storedAt: null,
    approximate: true,
  })

  // 3a. Six identical legacy copies before a different 7th -> null (bounded at 6)
  const sixEqualLegacy = makeCommonReader([
    ...Array.from({ length: 6 }, (_, i) => ({ id: `l${i}`, time: 2000 - i, text: 'same' })),
    { id: 'l_old', time: 1000, text: 'different' },
  ])
  expect(await findPreviousCopy('same', sixEqualLegacy.reader)).toBeNull()
  expect(sixEqualLegacy.legacyCalls).toEqual([6])

  // 3b. Eighteen identical stamped copies before a different 19th -> null (bounded at 2 + 6 + 10 = 18;
  //     legacy read skips stamped docs when stamped query worked)
  const eighteenEqualStamped = makeCommonReader([
    ...Array.from({ length: 18 }, (_, i) => ({
      id: `s${String(30 - i).padStart(2, '0')}`,
      time: 1000,
      saved_at: 5000 - i * 10,
      text: 'same',
    })),
    { id: 's00', time: 9000, saved_at: 1000, text: 'different-19th' },
  ])
  expect(await findPreviousCopy('same', eighteenEqualStamped.reader)).toBeNull()
  expect(eighteenEqualStamped.stampedCalls.map(c => c.pageSize)).toEqual([2, 6, 10])
  expect(eighteenEqualStamped.legacyCalls).toEqual([6])

  // Contrast: 18th stamped copy differs -> found on page 3 with no legacy read
  const diffAt18 = makeCommonReader(
    Array.from({ length: 18 }, (_, i) => ({
      id: `s${String(30 - i).padStart(2, '0')}`,
      time: 1000,
      saved_at: 5000 - i * 10,
      text: i === 17 ? 'diff-at-18' : 'same',
    }))
  )
  expect(await findPreviousCopy('same', diffAt18.reader)).toEqual({
    text: 'diff-at-18',
    storedAt: 5000 - 170,
    approximate: false,
  })
  expect(diffAt18.legacyCalls).toEqual([])
})

test('controller (point 1): held save B followed by C settles open view on B -> C when B history lands without touching toggle', async () => {
  const history: FakeDoc[] = [{ id: 'h1', time: 1000, saved_at: 1000, text: 'A' }]
  const live = { id: 'it1', savedId: 's1', text: 'B' }
  const published: Array<LastChangeView | null> = []
  let readCount = 0

  const ctrl = createLastChangeController({
    canShow: () => true,
    resolveItem: id => (id === live.id ? { ...live } : null),
    findPrevious: async (_savedId, currentText, cancelled) => {
      readCount++
      const { reader } = makeCommonReader(history.slice())
      return findPreviousCopy(currentText, { ...reader, cancelled })
    },
    onChange: view => published.push(view),
  })

  // Open on B while only A is in history -> settles on A -> B
  expect(ctrl.show('it1')).toBe(true)
  await expect.poll(() => published.length).toBe(2) // loading + A -> B
  expect(decodeNumericRefs(stripTags(ctrl.current()!.html))).toContain('A')
  expect(decodeNumericRefs(stripTags(ctrl.current()!.html))).toContain('B')

  // Save B's item write is HELD (history still has only [A]). Meanwhile user saves C:
  const bWriteGate = deferred<void>()
  const saveB = bWriteGate.promise.then(() => {
    history.push({ id: 'h2', time: 2000, saved_at: 2000, text: 'B' })
    ctrl.onHistoryStored('it1', 's1')
  })
  live.text = 'C'
  ctrl.onItemText('it1', 'C')
  await expect.poll(() => readCount).toBe(2)
  await expect.poll(() => published.length).toBe(3) // A -> C before B's history lands
  expect(ctrl.current()!.html).toContain('lc-removed')
  expect(decodeNumericRefs(stripTags(ctrl.current()!.html))).toContain('A')

  // Now B's write & history addDoc resolve while live.text is STILL C (unchanged since read #2!):
  // controller MUST re-read despite unchanged text and settle on B -> C without touching the toggle.
  bWriteGate.resolve()
  await saveB
  await expect.poll(() => readCount).toBe(3)
  await expect.poll(() => published.length).toBe(4)
  const finalHtml = ctrl.current()!.html
  expect(finalHtml).toMatch(/lc-removed[^>]*>.*?B<\/span>/)
  expect(finalHtml).toMatch(/lc-added[^>]*>.*?C<\/span>/)
  expect(finalHtml).not.toMatch(/lc-removed[^>]*>.*?A<\/span>/)

  // C's own history copy subsequently landing keeps B -> C
  history.push({ id: 'h3', time: 3000, saved_at: 3000, text: 'C' })
  ctrl.onHistoryStored('it1', 's1')
  await expect.poll(() => readCount).toBe(4)
  await expect.poll(() => published.length).toBe(5)
  expect(ctrl.current()!.html).toMatch(/lc-removed[^>]*>.*?B<\/span>/)
  expect(ctrl.current()!.html).toMatch(/lc-added[^>]*>.*?C<\/span>/)
})

test('controller (remote same-text update): reconnect snapshot returning B after remote C -> B refreshes baseline without touching toggle', async () => {
  const history: FakeDoc[] = [
    { id: 'h1', time: 1000, saved_at: 1000, text: 'A' },
    { id: 'h2', time: 2000, saved_at: 2000, text: 'B' },
  ]
  const live = { id: 'it1', savedId: 's1', text: 'B' }
  const published: Array<LastChangeView | null> = []
  let readCount = 0

  const ctrl = createLastChangeController({
    canShow: () => true,
    resolveItem: id => (id === live.id ? { ...live } : null),
    findPrevious: async (_savedId, currentText, cancelled) => {
      readCount++
      const { reader } = makeCommonReader(history.slice())
      return findPreviousCopy(currentText, { ...reader, cancelled })
    },
    onChange: view => published.push(view),
  })

  // Open on B -> shows A -> B (1 read)
  expect(ctrl.show('it1', { on_close: () => {} })).toBe(true)
  await expect.poll(() => published.length).toBe(2)
  expect(readCount).toBe(1)
  expect(ctrl.current()!.html).toMatch(/lc-removed[^>]*>.*?A<\/span>/)
  expect(ctrl.current()!.html).toMatch(/lc-added[^>]*>.*?B<\/span>/)

  // While disconnected, another window saves C then reverts to B (both history writes completed)
  history.push({ id: 'h3', time: 3000, saved_at: 3000, text: 'C' })
  history.push({ id: 'h4', time: 4000, saved_at: 4000, text: 'B' })

  // Callback-only redraws still perform zero reads
  expect(ctrl.show('it1', { on_close: () => {} })).toBe(true)
  expect(readCount).toBe(1)

  // Reconnect delivers remote modification whose text is STILL 'B' -> controller re-reads and settles on C -> B
  ctrl.onItemText('it1', 'B', true)
  await expect.poll(() => readCount).toBe(2)
  await expect.poll(() => published.length).toBe(3)
  expect(ctrl.current()!.html).toMatch(/lc-removed[^>]*>.*?C<\/span>/)
  expect(ctrl.current()!.html).toMatch(/lc-added[^>]*>.*?B<\/span>/)
  expect(ctrl.current()!.html).not.toMatch(/lc-removed[^>]*>.*?A<\/span>/)
})

test('controller (point 2): callback-only redraws draw nothing, pending refresh keeps coherent A -> B, and close calls newest callback', async () => {
  const live = { id: 'it1', savedId: 's1', text: 'B' }
  const published: Array<LastChangeView | null> = []
  const reads: Array<{ currentText: string; gate: ReturnType<typeof deferred<PreviousCopy | null>> }> = []

  const ctrl = createLastChangeController({
    canShow: () => true,
    resolveItem: id => (id === live.id ? { ...live } : null),
    findPrevious: (_savedId, currentText) => {
      const gate = deferred<PreviousCopy | null>()
      reads.push({ currentText, gate })
      return gate.promise
    },
    onChange: view => published.push(view),
  })

  // Initial load shows loading message until first read settles
  const closed: string[] = []
  expect(ctrl.show('it1', { history_url: 'https://github.com/o/r/commits/master/items/s1.md', on_close: () => closed.push('cb0') })).toBe(true)
  expect(reads.length).toBe(1)
  expect(published.length).toBe(1)
  expect(ctrl.current()!.html).toContain('Loading last change')

  reads[0].gate.resolve({ text: 'A', storedAt: 1000, approximate: false })
  await expect.poll(() => published.length).toBe(2)
  const completedAB = ctrl.current()!.html
  expect(completedAB).toMatch(/lc-removed[^>]*>.*?A<\/span>/)
  expect(completedAB).toMatch(/lc-added[^>]*>.*?B<\/span>/)

  // Supply 8 fresh on_close callbacks for the same item/text/url -> ZERO fetches and ZERO renders
  for (let i = 1; i <= 8; i++) {
    expect(
      ctrl.show('it1', {
        history_url: 'https://github.com/o/r/commits/master/items/s1.md',
        on_close: () => closed.push(`cb${i}`),
      })
    ).toBe(true)
  }
  expect(reads.length).toBe(1)
  expect(published.length).toBe(2)

  // Text changes to C (read #2 deferred): view MUST keep coherent A -> B (never A -> C!)
  live.text = 'C'
  ctrl.onItemText('it1', 'C')
  expect(reads.length).toBe(2)
  expect(reads[1].currentText).toBe('C')
  expect(published.length).toBe(2) // no render while read is pending
  expect(ctrl.current()!.html).toBe(completedAB)

  // Another fresh callback while read #2 is pending -> still zero renders
  ctrl.show('it1', {
    history_url: 'https://github.com/o/r/commits/master/items/s1.md',
    on_close: () => closed.push('cb9'),
  })
  expect(reads.length).toBe(2)
  expect(published.length).toBe(2)

  // Link change while read #2 is pending -> rebuilds header with new URL, STILL keeping coherent A -> B (never A -> C!)
  ctrl.show('it1', {
    history_url: 'https://github.com/o/r2/commits/master/items/s1.md',
    on_close: () => closed.push('cb10'),
  })
  expect(published.length).toBe(3)
  expect(decodeNumericRefs(ctrl.current()!.html)).toContain('https://github.com/o/r2/commits/master/items/s1.md')
  expect(ctrl.current()!.html).toMatch(/lc-removed[^>]*>.*?A<\/span>/)
  expect(ctrl.current()!.html).toMatch(/lc-added[^>]*>.*?B<\/span>/)
  expect(ctrl.current()!.html).not.toMatch(/lc-added[^>]*>.*?C<\/span>/)

  // Clicking close invokes ONLY the newest callback (cb10) and voids the pending read
  ctrl.close()
  expect(closed).toEqual(['cb10'])
  expect(ctrl.current()).toBeNull()
  reads[1].gate.resolve({ text: 'B', storedAt: 2000, approximate: false })
  await Promise.resolve()
  expect(ctrl.current()).toBeNull()
})

test('diffLines produces minimal diffs with removed before added and handles empty/CRLF/multi-hunk inputs', () => {
  expect(diffLines('', '')).toEqual([])
  expect(diffLines('', 'a\nb')).toEqual([
    { kind: 'added', text: 'a', afterIndex: 0 },
    { kind: 'added', text: 'b', afterIndex: 1 },
  ])
  expect(diffLines('a\nb', '')).toEqual([
    { kind: 'removed', text: 'a', beforeIndex: 0 },
    { kind: 'removed', text: 'b', beforeIndex: 1 },
  ])
  expect(diffLines('one\r\ntwo\r\nthree', 'one\nTWO\nthree')).toEqual([
    { kind: 'kept', text: 'one', beforeIndex: 0, afterIndex: 0 },
    { kind: 'removed', text: 'two', beforeIndex: 1 },
    { kind: 'added', text: 'TWO', afterIndex: 1 },
    { kind: 'kept', text: 'three', beforeIndex: 2, afterIndex: 2 },
  ])

  const before = ['#t', '- a', '    - a1', '    - a2', '- b', '    - b1', '- c', '    - c1'].join('\n')
  const after = ['#t', '- a', '    - a1 edited', '    - a2', '- b', '    - b1', '- c', '    - c1', '    - c2'].join('\n')
  expect(diffLines(before, after).filter(l => l.kind !== 'kept').map(l => [l.kind, l.text])).toEqual([
    ['removed', '    - a1'],
    ['added', '    - a1 edited'],
    ['added', '    - c2'],
  ])
})

test('foldDiff folds stretches of 2+ hidden lines while keeping context and single lines', () => {
  const before = Array.from({ length: 20 }, (_, i) => `line ${i}`).join('\n')
  const afterLines = Array.from({ length: 20 }, (_, i) => `line ${i}`)
  afterLines[1] = 'line 1 changed'
  afterLines[16] = 'line 16 changed'
  const entries = foldDiff(diffLines(before, afterLines.join('\n')))

  expect(entries.filter(e => e.kind === 'fold')).toEqual([{ kind: 'fold', count: 10 }])
  expect(entries[0]).toEqual({ kind: 'line', line: { kind: 'kept', text: 'line 0', beforeIndex: 0, afterIndex: 0 } })
  expect(entries[entries.length - 1]).toEqual({
    kind: 'line',
    line: { kind: 'kept', text: 'line 19', beforeIndex: 19, afterIndex: 19 },
  })
})

test('scanCodeFences pre-scans backtick and tilde fences before folding', () => {
  const lines = [
    'outside',
    '```js',
    '    - not a bullet',
    '<<not a macro>>',
    '```',
    'after',
    '~~~',
    'inside tilde',
    '```',
    'still inside tilde',
    '~~~',
    'done',
  ]
  expect(scanCodeFences(lines)).toEqual([false, true, true, true, true, false, true, true, true, true, true, false])
})

test('renderInertLine preserves nested indentation, bullets, passive task boxes, headings, quotes, and fences', () => {
  const nested = renderInertLine('    - **bold** and `code`', false)
  expect(nested.indent).toBe(4)
  expect(nested.html).toContain('lc-bullet')
  expect(nested.html).toContain('<strong>bold</strong>')
  expect(nested.html).toContain('<code class="lc-code">code</code>')
  expect(nested.html).not.toContain('<pre>')

  const unchecked = renderInertLine('    - [ ] todo', false)
  const checked = renderInertLine('    - [x] done', false)
  expect(unchecked.html).toContain('class="lc-check"')
  expect(unchecked.html).not.toContain('<input')
  expect(checked.html).toContain('class="lc-check checked"')

  expect(renderInertLine('#todo_label', false).html).not.toContain('lc-h')
  expect(renderInertLine('## Section', false).html).toContain('lc-h lc-h2')
  expect(renderInertLine('> quoted *text*', false).html).toContain('lc-quote')
  expect(renderInertLine('  2. second item', false)).toMatchObject({ indent: 2 })
  expect(renderInertLine('  2. second item', false).html).toContain('lc-ol')

  const fenced = renderInertLine('    - **not bold**', true)
  expect(fenced.indent).toBe(0)
  expect(fenced.html).toContain('lc-code-line')
  expect(fenced.html).not.toContain('<strong>')
})

test('hostile text renders inertly: zero anchors, images, scripts, macros, command links, or tag links in diff body', () => {
  const before = [
    '#hostile_item',
    'old <<alert(1)>> and <img src=x onerror="window.__pwn=1">',
    'old `/delete` and `#tag` and https://evil.example/old',
    'old [click](https://evil.example/click) and ![pic](https://evil.example/pic.png)',
  ].join('\n')
  const after = [
    '#hostile_item',
    'new <<link_eval(_this, "evil()")>> and <script>window.__pwn=2</script>',
    'new `/vault run` and `@{1+1}@` and https://evil.example/new',
    'new [bad](javascript:alert(1)) and <a href="https://evil.example/raw">raw</a>',
  ].join('\n')

  const html = renderLastChangeHtml(before, after, {
    storedAt: Date.UTC(2026, 11, 5, 19, 0, 0),
    approximate: true,
    locale: 'en-US',
  })

  expect(html).not.toContain('<a ')
  expect(html).not.toContain('<img')
  expect(html).not.toContain('<script')
  expect(html).not.toContain('command-link')
  expect(html).not.toContain('data-command-link')
  expect(html).not.toContain('tag-link')
  expect(html).not.toContain('data-tag-link')
  expect(html).not.toContain('data-wiki-link')
  expect(html).not.toContain('onerror=')
  expect(html).not.toContain('\n')
  // Approximate comparison omits timestamp and shows the fixed approximate note
  expect(html).not.toContain('lc-when')

  const visible = decodeNumericRefs(stripTags(html))
  expect(visible).toContain('<<alert(1)>>')
  expect(visible).toContain('<<link_eval(_this, "evil()")>>')
  expect(visible).toContain('<script>window.__pwn=2</script>')
  expect(visible).toContain('/delete')
  expect(visible).toContain('/vault run')
  expect(visible).toContain('https://evil.example/new')
  expect(visible).toContain(APPROXIMATE_NOTE)
})

test('header wording: since <time> for stamped copy, fixed approximate note without time for legacy, safe GitHub link, and recent-history empty message', () => {
  const stamped = renderLastChangeHtml('a', 'b', {
    storedAt: Date.UTC(2026, 11, 5, 19, 0, 0),
    historyUrl: 'https://github.com/owner/repo/commits/master/items/abc.md',
    approximate: false,
    locale: 'en-US',
  })
  expect(stamped).toContain('class="lc-when"')
  expect(decodeNumericRefs(stripTags(stamped))).toContain('since ')
  expect(decodeNumericRefs(stripTags(stamped))).not.toContain('vs ')
  expect(stamped).not.toContain('lc-uncertain')
  expect(stamped).toContain('class="lc-github"')
  expect(stamped).toContain('target="_blank"')
  expect(stamped).toContain('rel="noopener noreferrer"')
  expect(stamped).toContain('class="lc-close"')

  const approx = renderLastChangeHtml('a', 'b', {
    storedAt: Date.UTC(2026, 11, 5, 19, 0, 0),
    approximate: true,
    locale: 'en-US',
  })
  expect(approx).not.toContain('lc-when')
  expect(APPROXIMATE_NOTE).toBe('Save order is uncertain for this comparison.')
  expect(approx).toContain('Save order is uncertain for this comparison.')

  // Stamped copy whose saved_at cannot be decoded omits the date instead of substituting item time
  const undecodable = renderLastChangeHtml('a', 'b', { storedAt: null, approximate: false, locale: 'en-US' })
  expect(undecodable).not.toContain('lc-when')
  expect(undecodable).not.toContain('lc-uncertain')

  const badLink = renderLastChangeHtml('a', 'b', { historyUrl: 'javascript:alert(1)' })
  expect(badLink).not.toContain('lc-github')
  expect(badLink).not.toContain('<a ')

  const nonGithub = renderLastChangeHtml('a', 'b', { historyUrl: 'https://evil.example/commits' })
  expect(nonGithub).not.toContain('lc-github')

  const noEarlier = renderLastChangeMessageHtml(NO_DIFF_MESSAGE)
  expect(decodeNumericRefs(noEarlier)).toContain('No different version found in recent history.')
  expect(noEarlier).toContain('class="lc-close"')
})

test('large rewrites cap drawn lines at 2,000 and append one count line for the remainder', () => {
  const before = Array.from({ length: 1250 }, (_, i) => `old line ${i}`).join('\n')
  const after = Array.from({ length: 1250 }, (_, i) => `new line ${i}`).join('\n')
  const html = renderLastChangeHtml(before, after)
  const lineCount = (html.match(/class="lc-line /g) ?? []).length
  expect(lineCount).toBe(2000)
  expect(html).toContain('<div class="lc-fold">500 more lines not shown</div>')
})

test('folded code fences still render inner changed lines verbatim without inline Markdown parsing', () => {
  const before = [
    '#code_item',
    '```js',
    'const a = 1',
    'const b = 2',
    'const c = 3',
    'const d = 4',
    '    - **old** `keep`',
    'const e = 5',
    'const f = 6',
    'const g = 7',
    'const h = 8',
    '```',
  ].join('\n')
  const after = before.replace('    - **old** `keep`', '    - **new** <<macro()>>')
  const html = renderLastChangeHtml(before, after, { context: 1 })
  expect(html).toContain('lc-fold')
  expect(html).toContain('lc-code-line')
  expect(html).not.toContain('<strong>')
  expect(html).not.toContain('lc-bullet')
  expect(decodeNumericRefs(stripTags(html))).toContain('<<macro()>>')
})

test('large 350 KB item with localized edits diffs and renders quickly without hanging', () => {
  const lines = Array.from({ length: 5000 }, (_, i) => `- item line ${i} padding text to reach 350kb total size across the document`)
  const before = lines.join('\n')
  expect(before.length).toBeGreaterThan(350_000)
  const afterLines = lines.slice()
  afterLines[100] = '- item line 100 EDITED'
  afterLines[4900] = '- item line 4900 EDITED'
  const t0 = Date.now()
  const html = renderLastChangeHtml(before, afterLines.join('\n'))
  expect(Date.now() - t0).toBeLessThan(2000)
  expect(html).toContain('lc-fold')
  expect(html).toContain('EDITED')
})

test('stamped copy with undecodable saved_at returns storedAt null (never item time), and 130,000-line midOps does not overflow stack', async () => {
  const unreadableStamp = makeCommonReader([
    { id: 's2', time: 2000, saved_at: { bad: true }, text: 'current' },
    { id: 's1', time: 1000, saved_at: 'not-a-timestamp', text: 'previous' },
  ])
  expect(await findPreviousCopy('current', unreadableStamp.reader)).toEqual({
    text: 'previous',
    storedAt: null,
    approximate: false,
  })

  // 130,000 short lines with edits near both ends so midOps itself holds ~130,000 entries
  const lines = Array.from({ length: 130_000 }, (_, i) => String(i))
  const before = lines.join('\n')
  lines[2] = 'y'
  lines[129_997] = 'z'
  const after = lines.join('\n')
  const ops = diffLines(before, after)
  expect(ops.length).toBeGreaterThan(130_000)
  expect(ops.filter(l => l.kind !== 'kept').map(l => [l.kind, l.text])).toEqual([
    ['removed', '2'],
    ['added', 'y'],
    ['removed', '129997'],
    ['added', 'z'],
  ])
})
