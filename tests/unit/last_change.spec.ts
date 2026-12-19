import { expect, test } from '@playwright/test'
import * as lc from '../../src/last_change.js'
import {
  APPROXIMATE_NOTE,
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
// @ts-expect-error src/util.js is plain js without a declaration file
import { renderTag } from '../../src/util.js'

const decodeNumericRefs = (html: string) =>
  html.replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code)))

const stripTags = (html: string) => html.replace(/<[^>]*>/g, '')

const TIMING_SAMPLES = 7

// Smallest of several samples per input, interleaved across rounds so sizes share cache/GC state
// and transient scheduler preemptions on a busy host do not fall on one size alone.
function measureMin<T>(...fns: Array<() => T>): Array<{ ms: number; out: T }> {
  const best = fns.map(fn => {
    const t0 = performance.now()
    const out = fn()
    return { ms: performance.now() - t0, out }
  })
  for (let i = 1; i < TIMING_SAMPLES; i++) {
    for (let j = 0; j < fns.length; j++) {
      const t0 = performance.now()
      const out = fns[j]()
      const elapsed = performance.now() - t0
      if (elapsed < best[j].ms) best[j] = { ms: elapsed, out }
    }
  }
  return best
}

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
  expect(pair.legacyCalls).toEqual([6]) // started concurrently with page 1, result unused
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
  expect(paged.legacyCalls).toEqual([6]) // started once concurrently with page 1, result unused
  expect(paged.decrypted).toBe(10)
})

test('findPreviousCopy catches only the stamped query error (not decryption) and falls back to time order', async () => {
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
  expect(found).toEqual({ text: 'prev', storedAt: null, approximate: false })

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
  expect(badDecrypt.legacyCalls).toEqual([6]) // started concurrently, unused when stamped decrypt throws
  expect(badDecrypt.decrypted).toBe(1)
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
  expect(stampedThenUnstamped.legacyCalls).toEqual([6]) // started concurrently, unused when stamped differs
  expect(stampedThenUnstamped.decrypted).toBe(1)

  // 2. Distinct times in legacy read by time: highest time differing from current, no storedAt, not approximate
  const loweredTime = makeCommonReader([
    { id: 'v1', time: 3000, text: 'v1' },
    { id: 'v2', time: 2000, text: 'v2' },
    { id: 'v3', time: 1000, text: 'v3' },
  ])
  expect(await findPreviousCopy('v3', loweredTime.reader)).toEqual({
    text: 'v1',
    storedAt: null,
    approximate: false,
  })

  // 3a. Six identical legacy copies before a different 7th -> bounded (exhausted: false)
  const sixEqualLegacy = makeCommonReader([
    ...Array.from({ length: 6 }, (_, i) => ({ id: `l${i}`, time: 2000 - i, text: 'same' })),
    { id: 'l_old', time: 1000, text: 'different' },
  ])
  expect(await findPreviousCopy('same', sixEqualLegacy.reader)).toEqual({ text: null, exhausted: false })
  expect(sixEqualLegacy.legacyCalls).toEqual([6])

  // 3b. Eighteen identical stamped copies before a different 19th -> bounded at 2 + 6 + 10 = 18
  //     (exhausted: false; legacy read skips stamped docs when stamped query worked)
  const eighteenEqualStamped = makeCommonReader([
    ...Array.from({ length: 18 }, (_, i) => ({
      id: `s${String(30 - i).padStart(2, '0')}`,
      time: 1000,
      saved_at: 5000 - i * 10,
      text: 'same',
    })),
    { id: 's00', time: 9000, saved_at: 1000, text: 'different-19th' },
  ])
  expect(await findPreviousCopy('same', eighteenEqualStamped.reader)).toEqual({ text: null, exhausted: false })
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
  expect(diffAt18.legacyCalls).toEqual([6]) // started concurrently with page 1, unused when stamped differs
  expect(diffAt18.decrypted).toBe(18)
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

  expect(entries.filter(e => e.kind === 'fold')).toEqual([{ kind: 'fold', count: 10, start: 5, end: 15 }])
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
  expect(stamped).toContain('aria-label="History (shift+h)"')
  expect(stamped).toContain('title="History (shift+h)"')
  expect(stamped).toContain('><svg class="lc-ext"')
  expect(stamped).toContain('fill="currentColor"')
  expect(stamped).not.toContain('GitHub history')
  expect(stamped).not.toContain('>history<')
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
  // and shows the dim unknown-time phrase with its explanatory title
  const undecodable = renderLastChangeHtml('a', 'b', { storedAt: null, approximate: false, locale: 'en-US' })
  expect(undecodable).toContain('class="lc-when lc-when-unknown"')
  expect(decodeNumericRefs(undecodable)).toContain(lc.UNKNOWN_TIME_LABEL)
  expect(lc.UNKNOWN_TIME_TITLE).toBe('The save time of the earlier version is unavailable for this comparison.')
  expect(decodeNumericRefs(undecodable)).toContain(`title="${lc.UNKNOWN_TIME_TITLE}"`)
  expect(decodeNumericRefs(stripTags(undecodable))).not.toContain('since ')
  expect(undecodable).not.toContain('lc-uncertain')

  const badLink = renderLastChangeHtml('a', 'b', { historyUrl: 'javascript:alert(1)' })
  expect(badLink).not.toContain('lc-github')
  expect(badLink).not.toContain('<a ')

  const nonGithub = renderLastChangeHtml('a', 'b', { historyUrl: 'https://evil.example/commits' })
  expect(nonGithub).not.toContain('lc-github')

  const errMsg = renderLastChangeMessageHtml('Could not load last change.', { isError: true })
  expect(decodeNumericRefs(errMsg)).toContain('Could not load last change.')
  expect(errMsg).toContain('lc-error')
  expect(errMsg).toContain('class="lc-close"')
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

test('escaped macros, unescaped macros, and inline HTML tags render as plain text without code/tag styling', () => {
  const escaped = renderInertLine('Say \\<<user>> and \\<<agent(`vault`)>> now', false)
  expect(escaped.html).not.toContain('lc-html')
  expect(escaped.html).not.toContain('lc-code')
  expect(escaped.html).not.toContain('<user>')
  expect(decodeNumericRefs(stripTags(escaped.html))).toBe('Say <<user>> and <<agent(`vault`)>> now')

  const unescaped = renderInertLine('Run <<user>> and <<foo *bar* `baz`>> here', false)
  expect(unescaped.html).not.toContain('lc-html')
  expect(unescaped.html).not.toContain('lc-code')
  expect(unescaped.html).not.toContain('<em>')
  expect(unescaped.html).not.toContain('<user>')
  expect(decodeNumericRefs(stripTags(unescaped.html))).toBe('Run <<user>> and <<foo *bar* `baz`>> here')

  // Double backslash before a macro keeps one literal backslash before the plain macro text
  const doubleEsc = renderInertLine('keep \\\\<<user>> ok', false)
  expect(doubleEsc.html).not.toContain('lc-html')
  expect(decodeNumericRefs(stripTags(doubleEsc.html))).toBe('keep \\<<user>> ok')

  // Real inline HTML tags render as plain text without lc-html or live markup
  const inlineTag = renderInertLine('inline <b>bold</b> and <span class="x">hi</span>', false)
  expect(inlineTag.html).not.toContain('lc-html')
  expect(inlineTag.html).not.toContain('<b>')
  expect(inlineTag.html).not.toContain('<span')
  expect(decodeNumericRefs(stripTags(inlineTag.html))).toBe('inline <b>bold</b> and <span class="x">hi</span>')
})

test('legacy uncertain mark covers all four cases: no tie, tie with current text, tie with third text, and full-page tail', async () => {
  // 1. No tie -> certain (approximate: false), no storedAt
  const noTie = makeCommonReader([
    { id: 'c2', time: 2000, text: 'current' },
    { id: 'c1', time: 1000, text: 'previous' },
    { id: 'c0', time: 500, text: 'older' },
  ])
  expect(await findPreviousCopy('current', noTie.reader)).toEqual({
    text: 'previous',
    storedAt: null,
    approximate: false,
  })

  // 2. Tie with the item's own current text only -> certain (as mind_item.py's pre/post pair at one time)
  const tieWithCurrent = makeCommonReader([
    { id: 'c5', time: 2000, saved_at: 5000, text: 'current' },
    { id: 'c4', time: 2000, text: 'previous' },
    { id: 'c3', time: 1500, text: 'old-1' },
    { id: 'c2', time: 1400, text: 'old-2' },
    { id: 'c1', time: 1300, text: 'old-3' },
    { id: 'c0', time: 1200, text: 'old-4' },
  ])
  expect(await findPreviousCopy('current', tieWithCurrent.reader)).toEqual({
    text: 'previous',
    storedAt: null,
    approximate: false,
  })

  // 3. Tie with a third text differing from both hit and current -> uncertain (approximate: true)
  const tieWithThird = makeCommonReader([
    { id: 'c3', time: 2000, text: 'current' },
    { id: 'c2', time: 2000, text: 'prev-A' },
    { id: 'c1', time: 2000, text: 'prev-B' },
    { id: 'c0', time: 1000, text: 'older' },
  ])
  expect(await findPreviousCopy('current', tieWithThird.reader)).toEqual({
    text: 'prev-A',
    storedAt: null,
    approximate: true,
  })

  // 4a. Hit is the last copy of a full legacy page (6 copies) -> uncertain (tie may continue beyond page)
  const fullPageTail = makeCommonReader([
    { id: 'c5', time: 2000, text: 'current' },
    { id: 'c4', time: 1900, text: 'current' },
    { id: 'c3', time: 1800, text: 'current' },
    { id: 'c2', time: 1700, text: 'current' },
    { id: 'c1', time: 1600, text: 'current' },
    { id: 'c0', time: 1500, text: 'previous' },
  ])
  expect(await findPreviousCopy('current', fullPageTail.reader)).toEqual({
    text: 'previous',
    storedAt: null,
    approximate: true,
  })

  // 4b. Contrast: hit is the last copy of a NON-full legacy page (5 copies < 6) -> certain
  const shortPageTail = makeCommonReader([
    { id: 'c4', time: 2000, text: 'current' },
    { id: 'c3', time: 1900, text: 'current' },
    { id: 'c2', time: 1800, text: 'current' },
    { id: 'c1', time: 1700, text: 'current' },
    { id: 'c0', time: 1600, text: 'previous' },
  ])
  expect(await findPreviousCopy('current', shortPageTail.reader)).toEqual({
    text: 'previous',
    storedAt: null,
    approximate: false,
  })

  // 4c. Tie extending to the last copy of a full page -> uncertain (7th copy off-page may share hitTime)
  const tieToFullEnd = makeCommonReader([
    { id: 'c5', time: 2000, text: 'current' },
    { id: 'c4', time: 2000, text: 'previous' },
    { id: 'c3', time: 2000, text: 'current' },
    { id: 'c2', time: 2000, text: 'previous' },
    { id: 'c1', time: 2000, text: 'current' },
    { id: 'c0', time: 2000, text: 'previous' },
  ])
  expect(await findPreviousCopy('current', tieToFullEnd.reader)).toEqual({
    text: 'previous',
    storedAt: null,
    approximate: true,
  })
})

test('header renders item name tag with app label classes on loading and diff frames without extra reads', async () => {
  const htmlSelected = renderLastChangeHtml('a', 'b', {
    label: { text: '#My_Note', unique: true, selected: 'primary' },
  })
  expect(decodeNumericRefs(htmlSelected)).toContain('<mark class="label unique selected" title="#My_Note">My_Note</mark><span class="lc-title">Last change</span>')

  const htmlSecondary = renderLastChangeHtml('a', 'b', {
    label: { text: '#Parent/Child', unique: false, selected: 'secondary' },
  })
  expect(decodeNumericRefs(htmlSecondary)).toContain('<mark class="label secondary-selected" title="#Parent/Child">Parent/Child</mark>')

  const htmlUnnamed = renderLastChangeHtml('a', 'b', { label: null })
  expect(htmlUnnamed).not.toContain('<mark ')

  const gate = deferred<PreviousCopy | null>()
  let reads = 0
  const published: Array<LastChangeView | null> = []
  const live = {
    id: 'it1',
    savedId: 's1',
    text: 'after',
    label: { text: '#lc_named', unique: true, selected: 'primary' as 'primary' | 'secondary' | null },
  }
  const ctrl = createLastChangeController({
    canShow: () => true,
    resolveItem: id => (id === live.id ? { ...live, label: { ...live.label } } : null),
    findPrevious: () => {
      reads++
      return gate.promise
    },
    onChange: v => published.push(v),
  })

  expect(ctrl.show('it1')).toBe(true)
  expect(reads).toBe(1)
  expect(published.length).toBe(1)
  // Loading frame already carries the name tag
  expect(decodeNumericRefs(ctrl.current()!.html)).toContain('<mark class="label unique selected" title="#lc_named">lc_named</mark>')
  expect(decodeNumericRefs(ctrl.current()!.html)).toContain('Loading last change...')

  gate.resolve({ text: 'before', storedAt: 1000, approximate: false })
  await expect.poll(() => published.length).toBe(2)
  expect(decodeNumericRefs(ctrl.current()!.html)).toContain('<mark class="label unique selected" title="#lc_named">lc_named</mark>')

  // Same label -> zero renders and zero fetches
  expect(ctrl.show('it1')).toBe(true)
  expect(reads).toBe(1)
  expect(published.length).toBe(2)

  // Highlight or uniqueness changes alone do not re-emit HTML (Item.svelte owns live updates
  // on the mounted header mark without tearing down `.last-change-view`), while target.label
  // still updates so the next structural render carries the new classes.
  live.label.selected = null
  live.label.unique = false
  expect(ctrl.show('it1')).toBe(true)
  expect(reads).toBe(1)
  expect(published.length).toBe(2)

  // A structural header change (e.g. history_url) re-renders without re-fetching and uses the updated label classes
  expect(ctrl.show('it1', { history_url: 'https://github.com/o/r/commits/main/items/s1.md' })).toBe(true)
  expect(reads).toBe(1)
  expect(published.length).toBe(3)
  expect(decodeNumericRefs(ctrl.current()!.html)).toContain('<mark class="label" title="#lc_named">lc_named</mark>')

  // Label text change or removal re-renders header without re-fetching
  live.label.text = '#lc_renamed'
  expect(ctrl.show('it1', { history_url: 'https://github.com/o/r/commits/main/items/s1.md' })).toBe(true)
  expect(reads).toBe(1)
  expect(published.length).toBe(4)
  expect(decodeNumericRefs(ctrl.current()!.html)).toContain('<mark class="label" title="#lc_renamed">lc_renamed</mark>')

  live.label.text = ''
  expect(ctrl.show('it1', { history_url: 'https://github.com/o/r/commits/main/items/s1.md' })).toBe(true)
  expect(reads).toBe(1)
  expect(published.length).toBe(5)
  expect(ctrl.current()!.html).not.toContain('<mark ')
})

test('folds open and collapse lazily in place, enforce the 2,000-line cap, and reset when comparison changes', async () => {
  const beforeLines = Array.from({ length: 16 }, (_, i) => `row ${i}`)
  const afterLines = beforeLines.slice()
  afterLines[0] = 'row 0 edited'
  afterLines[15] = 'row 15 edited'
  const live = { id: 'it1', savedId: 's1', text: afterLines.join('\n') }
  let prevText = beforeLines.join('\n')
  const published: Array<LastChangeView | null> = []

  const ctrl = createLastChangeController({
    canShow: () => true,
    resolveItem: id => (id === live.id ? { ...live } : null),
    findPrevious: async () => ({ text: prevText, storedAt: 1000, approximate: false }),
    onChange: v => published.push(v),
  })

  expect(ctrl.show('it1')).toBe(true)
  await expect.poll(() => published.length).toBe(2)

  // Initially folded: button present, hidden rows NOT rendered into HTML
  const closedHtml = ctrl.current()!.html
  expect(closedHtml).toContain('<button type="button" class="lc-fold" data-lc-fold="0" aria-expanded="false">10 unchanged lines</button>')
  expect(closedHtml).not.toContain('row 7')

  // Invalid fold indices do nothing
  expect(ctrl.toggleFold(-1)).toBe(false)
  expect(ctrl.toggleFold(1)).toBe(false)
  expect(published.length).toBe(2)

  // Open fold 0 -> shows collapse control and all 10 hidden rows in place
  expect(ctrl.toggleFold(0)).toBe(true)
  expect(published.length).toBe(3)
  const openHtml = ctrl.current()!.html
  expect(openHtml).toContain('<button type="button" class="lc-fold lc-fold-open" data-lc-fold="0" aria-expanded="true">Hide 10 unchanged lines</button>')
  expect(openHtml).toContain('row 7')
  expect(openHtml).toContain('lc-unfolded')

  // Toggle again -> folds back cleanly
  expect(ctrl.toggleFold(0)).toBe(true)
  expect(published.length).toBe(4)
  expect(ctrl.current()!.html).not.toContain('row 7')
  expect(ctrl.current()!.html).toContain('aria-expanded="false">10 unchanged lines</button>')

  // Open fold 0, then change comparison -> folds reset to closed
  expect(ctrl.toggleFold(0)).toBe(true)
  expect(ctrl.current()!.html).toContain('row 7')
  prevText = afterLines.join('\n')
  const v3 = afterLines.slice()
  v3[0] = 'row 0 v3'
  live.text = v3.join('\n')
  ctrl.onItemText('it1', live.text)
  await expect.poll(() => stripTags(ctrl.current()!.html).includes('row 0 v3')).toBe(true)
  expect(ctrl.current()!.html).not.toContain('row 7')

  // Cap check: a large fold of 2,500 lines is NOT rendered when closed and caps at 2,000 drawn lines when opened
  const bigBefore = Array.from({ length: 2510 }, (_, i) => `big line ${i}`)
  const bigAfter = bigBefore.slice()
  bigAfter[0] = 'big line 0 edited'
  bigAfter[2509] = 'big line 2509 edited'
  const bigClosed = renderLastChangeHtml(bigBefore.join('\n'), bigAfter.join('\n'))
  expect((bigClosed.match(/class="lc-line /g) ?? []).length).toBe(8)
  expect(bigClosed).not.toContain('big line 1000')
  expect(bigClosed).toContain('2504 unchanged lines</button>')

  const bigOpened = renderLastChangeHtml(bigBefore.join('\n'), bigAfter.join('\n'), { expandedFolds: [0] })
  expect((bigOpened.match(/class="lc-line /g) ?? []).length).toBe(2000)
  expect(bigOpened).toContain('Hide 2504 unchanged lines</button>')
  expect(bigOpened).toContain('<div class="lc-fold">512 more lines not shown</div>')
})

test('hostile name in first line and hostile lines inside an opened fold stay strictly text-only', () => {
  const hostileLabel = '#<script>window.__pwn=1</script><img src=x onerror="window.__pwn=2"><<window.__pwn=3>>'
  const lines = [
    '#ok_start',
    'ctx 1',
    'ctx 2',
    'hidden <script>window.__pwn=4</script>',
    'hidden <img src="https://evil.example/a.png" onerror="window.__pwn=5">',
    'hidden <<window.__pwn=6>> and \\<<window.__pwn=7>>',
    'ctx 3',
    'ctx 4',
    'end',
  ]
  const before = lines.join('\n')
  const after = ['changed start', ...lines.slice(1, -1), 'changed end'].join('\n')

  const closed = renderLastChangeHtml(before, after, {
    label: { text: hostileLabel, unique: true, selected: 'primary' },
  })
  expect(closed).not.toContain('<script')
  expect(closed).not.toContain('<img')
  expect(closed).not.toContain('onerror=')
  expect(closed).not.toContain('window.__pwn=4') // folded lines not emitted before open
  const closedText = decodeNumericRefs(stripTags(closed))
  expect(closedText).toContain('<script>window.__pwn=1</script><img src=x onerror="window.__pwn=2"><<window.__pwn=3>>')

  const opened = renderLastChangeHtml(before, after, {
    label: { text: hostileLabel, unique: true, selected: 'primary' },
    expandedFolds: [0],
  })
  expect(opened).not.toContain('<script')
  expect(opened).not.toContain('<img')
  expect(opened).not.toContain('onerror=')
  expect(opened).not.toContain('<a ')
  const openedText = decodeNumericRefs(stripTags(opened))
  expect(openedText).toContain('<script>window.__pwn=4</script>')
  expect(openedText).toContain('<img src="https://evil.example/a.png" onerror="window.__pwn=5">')
  expect(openedText).toContain('<<window.__pwn=6>> and <<window.__pwn=7>>')
})

test('both reads start concurrently; legacy result is unused when a stamped copy differs and used without a second call otherwise', async () => {
  // 1. Stamped differs while legacy is still pending (and later rejects): resolves immediately with
  //    stamped copy, never decrypts legacy docs, and produces no unhandled rejection
  const stampedGate = deferred<HistoryEntry<FakeDoc>[]>()
  const legacyGate = deferred<HistoryEntry<FakeDoc>[]>()
  const started: string[] = []
  const decryptedIds: string[] = []
  const p = findPreviousCopy('current', {
    readStampedPage: () => {
      started.push('stamped')
      return stampedGate.promise
    },
    readLegacy: () => {
      started.push('legacy')
      return legacyGate.promise
    },
    decryptText: async entry => {
      decryptedIds.push(entry.doc.id)
      return entry.doc.text
    },
  })
  // Both reads started synchronously BEFORE either resolves
  expect(started.sort()).toEqual(['legacy', 'stamped'])

  stampedGate.resolve([
    { doc: { id: 's2', time: 2000, saved_at: 2000, text: 'current' }, time: 2000, saved_at: 2000 },
    { doc: { id: 's1', time: 1000, saved_at: 1000, text: 'stamped-prev' }, time: 1000, saved_at: 1000 },
  ])
  expect(await p).toEqual({ text: 'stamped-prev', storedAt: 1000, approximate: false })
  expect(decryptedIds).toEqual(['s2', 's1'])

  // Rejecting the unused legacy promise afterwards must be absorbed cleanly
  legacyGate.reject(new Error('late legacy failure'))
  await Promise.resolve()

  // 2. Stamped empty -> uses the ALREADY-started legacy read (1 legacy call total)
  const stampedEmpty = deferred<HistoryEntry<FakeDoc>[]>()
  const legacyReady = deferred<HistoryEntry<FakeDoc>[]>()
  let legacyCalls = 0
  const p2 = findPreviousCopy('current', {
    readStampedPage: () => stampedEmpty.promise,
    readLegacy: () => {
      legacyCalls++
      return legacyReady.promise
    },
    decryptText: async entry => entry.doc.text,
  })
  expect(legacyCalls).toBe(1)
  legacyReady.resolve([
    { doc: { id: 'l2', time: 2000, text: 'current' }, time: 2000 },
    { doc: { id: 'l1', time: 1000, text: 'legacy-prev' }, time: 1000 },
  ])
  stampedEmpty.resolve([])
  expect(await p2).toEqual({ text: 'legacy-prev', storedAt: null, approximate: false })
  expect(legacyCalls).toBe(1)

  // 3. Pre-cancelled reader issues zero reads and returns explicit cancellation value
  let preCalls = 0
  expect(
    await findPreviousCopy('current', {
      cancelled: () => true,
      readStampedPage: async () => (preCalls++, []),
      readLegacy: async () => (preCalls++, []),
      decryptText: async () => null,
    })
  ).toEqual({ cancelled: true })
  expect(preCalls).toBe(0)
})

test('in-page memory: cache hits draw immediately without Loading, drop on text change or stored copy, and empty on leaveAccount/reset', async () => {
  const items = new Map<string, { id: string; savedId: string; text: string }>([
    ['a', { id: 'a', savedId: 'sa', text: 'A2' }],
    ['b', { id: 'b', savedId: 'sb', text: 'B2' }],
  ])
  const prevBySaved = new Map<string, PreviousCopy | null>([
    ['sa', { text: 'A1', storedAt: 1000, approximate: false }],
    ['sb', { text: 'B1', storedAt: 2000, approximate: false }],
  ])
  const reads: Array<{ savedId: string; text: string }> = []
  const published: Array<LastChangeView | null> = []

  const ctrl = createLastChangeController({
    canShow: () => true,
    resolveItem: id => {
      const it = items.get(id) ?? [...items.values()].find(x => x.savedId === id)
      return it ? { ...it } : null
    },
    findPrevious: async (savedId, text) => {
      reads.push({ savedId, text })
      return prevBySaved.get(savedId) ?? null
    },
    onChange: v => published.push(v),
  })

  // Initial read of A -> loading frame, then diff
  expect(ctrl.show('a')).toBe(true)
  expect(decodeNumericRefs(ctrl.current()!.html)).toContain('Loading last change...')
  await expect.poll(() => published.length).toBe(2)
  expect(reads).toEqual([{ savedId: 'sa', text: 'A2' }])
  expect(ctrl.current()!.html).toMatch(/lc-removed[^>]*>.*?A1<\/span>/)

  // Switch to B -> reads B
  expect(ctrl.show('b')).toBe(true)
  await expect.poll(() => published.length).toBe(4)
  expect(reads.length).toBe(2)

  // Switch BACK to A -> CACHE HIT: draws diff synchronously in ONE publish with NO Loading frame and NO read!
  const pubBeforeHit = published.length
  expect(ctrl.show('a')).toBe(true)
  expect(reads.length).toBe(2)
  expect(published.length).toBe(pubBeforeHit + 1)
  expect(decodeNumericRefs(ctrl.current()!.html)).not.toContain('Loading')
  expect(ctrl.current()!.html).toMatch(/lc-removed[^>]*>.*?A1<\/span>/)

  // Explicit close (clear) and reopen B -> keeps remembered comparison without Loading and re-reads
  ctrl.clear()
  expect(ctrl.show('b')).toBe(true)
  expect(reads.length).toBe(3)
  expect(decodeNumericRefs(ctrl.current()!.html)).not.toContain('Loading')
  expect(ctrl.current()!.html).toContain('B1')
  await new Promise(r => setTimeout(r, 0))
  expect(ctrl.current()!.html).toContain('B1')

  // Drop non-target A on text change -> next show('a') MUST read fresh
  items.get('a')!.text = 'A3'
  prevBySaved.set('sa', { text: 'A2', storedAt: 3000, approximate: false })
  ctrl.onItemText('a', 'A3')
  expect(ctrl.show('a')).toBe(true)
  expect(reads.length).toBe(4)
  expect(decodeNumericRefs(ctrl.current()!.html)).toContain('Loading last change...')
  await expect.poll(() => ctrl.current()!.html.includes('A3')).toBe(true)
  expect(ctrl.current()!.html).toMatch(/lc-removed[^>]*>.*?A2<\/span>/)

  // Drop non-target B on stored copy (by savedId) -> next show('b') MUST read fresh even though B.text is unchanged
  prevBySaved.set('sb', { text: 'B1-newer', storedAt: 4000, approximate: false })
  ctrl.onHistoryStored('b', 'sb')
  expect(ctrl.show('b')).toBe(true)
  expect(reads.length).toBe(5)
  await expect.poll(() => decodeNumericRefs(ctrl.current()!.html).includes('B1-newer')).toBe(true)

  // reset() empties the cache without permanently locking the document
  ctrl.reset()
  expect(ctrl.show('a')).toBe(true)
  expect(reads.length).toBe(6)
  await expect.poll(() => ctrl.current()!.html.includes('A3')).toBe(true)

  // leaveAccount() empties cache, clears view, and permanently refuses future opens
  ctrl.leaveAccount()
  expect(ctrl.current()).toBeNull()
  expect(ctrl.show('a')).toBe(false)
  expect(reads.length).toBe(6)
})

test('background prefetch obeys concurrency 2, cap 60, list order, visibility pause/resume, invalidation re-warm, and in-flight join', async () => {
  const items = new Map<string, { id: string; savedId: string; text: string }>()
  for (let i = 0; i < 65; i++) {
    items.set(`r${i}`, { id: `r${i}`, savedId: `sr${i}`, text: `v2-${i}` })
  }
  let canShowFlag = true
  let hidden = false
  let active = 0
  let maxActive = 0
  const startedIds: string[] = []
  const gates = new Map<string, ReturnType<typeof deferred<PreviousCopy | null>>>()

  const ctrl = createLastChangeController({
    canShow: () => canShowFlag,
    isHidden: () => hidden,
    resolveItem: id => {
      const it = items.get(id) ?? [...items.values()].find(x => x.savedId === id)
      return it ? { ...it } : null
    },
    findPrevious: (savedId, currentText) => {
      startedIds.push(`${savedId}:${currentText}`)
      active++
      if (active > maxActive) maxActive = active
      const g = deferred<PreviousCopy | null>()
      gates.set(`${savedId}:${currentText}`, g)
      return g.promise.finally(() => {
        active--
      })
    },
    onChange: () => {},
  })

  // Prefetch does NOTHING while view is off
  ctrl.prefetch(['r1', 'r2', 'r3'])
  expect(startedIds).toEqual([])

  // Open target r0, queue 65 rows while r0 is still loading: prefetch waits until r0 settles so it
  // does not compete with the visible item, then starts r1 and r2 (concurrency 2, cap 60)
  expect(ctrl.show('r0')).toBe(true)
  const all65 = Array.from({ length: 65 }, (_, i) => `r${i}`)
  ctrl.prefetch(all65)
  expect(startedIds).toEqual(['sr0:v2-0'])

  gates.get('sr0:v2-0')!.resolve({ text: 'v1-0', storedAt: 1000, approximate: false })
  await expect.poll(() => startedIds.length).toBe(3)
  expect(startedIds).toEqual(['sr0:v2-0', 'sr1:v2-1', 'sr2:v2-2'])
  expect(maxActive).toBe(2)

  // Switching to in-flight r1 JOINS the existing prefetch (no duplicate read!)
  expect(ctrl.show('r1')).toBe(true)
  expect(startedIds).toEqual(['sr0:v2-0', 'sr1:v2-1', 'sr2:v2-2'])

  // Pause while page is hidden: resolving r1 and r2 starts NO new prefetches while hidden
  hidden = true
  gates.get('sr1:v2-1')!.resolve({ text: 'v1-1', storedAt: 1001, approximate: false })
  gates.get('sr2:v2-2')!.resolve({ text: 'v1-2', storedAt: 1002, approximate: false })
  await expect.poll(() => stripTags(decodeNumericRefs(ctrl.current()!.html)).includes('v1-1')).toBe(true)
  expect(startedIds).toEqual(['sr0:v2-0', 'sr1:v2-1', 'sr2:v2-2'])

  // Resume on visibilitychange -> starts r3 and r4 (concurrency 2)
  hidden = false
  ctrl.onVisibilityChange()
  expect(startedIds).toEqual(['sr0:v2-0', 'sr1:v2-1', 'sr2:v2-2', 'sr3:v2-3', 'sr4:v2-4'])

  // Drain all remaining prefetches -> stops at cap 60 (r0..r59, never r60..r64)
  for (let round = 0; round < 80; round++) {
    let resolvedAny = false
    for (const [k, g] of [...gates.entries()]) {
      gates.delete(k)
      const n = k.split(':')[0].slice(2)
      g.resolve({ text: `v1-${n}`, storedAt: 1000, approximate: false })
      resolvedAny = true
    }
    if (!resolvedAny) break
    await new Promise(r => setTimeout(r, 0))
  }
  expect(maxActive).toBe(2)
  expect(startedIds.length).toBe(60)
  expect(startedIds.some(s => s.startsWith('sr60:'))).toBe(false)

  // Tracked row r2 changes text while view is ON -> cache invalidated and re-prefetched automatically
  items.get('r2')!.text = 'v3-2'
  ctrl.onItemText('r2', 'v3-2')
  expect(startedIds[startedIds.length - 1]).toBe('sr2:v3-2')
  gates.get('sr2:v3-2')!.resolve({ text: 'v2-2', storedAt: 2000, approximate: false })
  await new Promise(r => setTimeout(r, 0))

  // Switching to r2 now hits the fresh cache synchronously with zero extra reads
  const countBeforeHit = startedIds.length
  expect(ctrl.show('r2')).toBe(true)
  expect(startedIds.length).toBe(countBeforeHit)
  expect(stripTags(decodeNumericRefs(lineHtml(ctrl.current()!.html, 'removed')[0] ?? ''))).toBe('Removed: v2-2')

  // Shared/anonymous page (`canShow() === false`) blocks prefetch
  canShowFlag = false
  ctrl.prefetch(['r5', 'r6'])
  expect(startedIds.length).toBe(countBeforeHit)
})

test('diff lines omit the +/- gutter element while keeping visually hidden Added/Removed markers for screen readers', () => {
  const html = renderLastChangeHtml('keep line\nold line', 'keep line\nnew line')
  expect(html).not.toContain('lc-gutter')
  expect(html).not.toContain('&#8722;')
  // Kept line carries no screen-reader prefix; removed and added lines carry visually hidden words
  expect(html).toContain('<div class="lc-line lc-kept" style="--lc-indent:0"><span class="lc-text">keep line</span></div>')
  expect(html).toContain(
    '<div class="lc-line lc-removed" style="--lc-indent:0"><span class="lc-sr">Removed: </span><span class="lc-text"><span class="lc-chg">old</span> line</span></div>'
  )
  expect(html).toContain(
    '<div class="lc-line lc-added" style="--lc-indent:0"><span class="lc-sr">Added: </span><span class="lc-text"><span class="lc-chg">new</span> line</span></div>'
  )
})

test('history control is a glyph-only anchor directly before close with History (shift+h) tooltip/label, absent without address', () => {
  const url = 'https://github.com/owner/repo/commits/master/items/abc.md'
  const withUrl = renderLastChangeHtml('old', 'new', { historyUrl: url })
  const anchorMatch = /<a\b[^>]*class="lc-github"[^>]*>([\s\S]*?)<\/a>/.exec(withUrl)
  expect(anchorMatch).not.toBeNull()
  const [fullAnchor, inner] = anchorMatch!
  expect(fullAnchor).toContain('target="_blank"')
  expect(fullAnchor).toContain('rel="noopener noreferrer"')
  expect(fullAnchor).toContain('aria-label="History (shift+h)"')
  expect(fullAnchor).toContain('title="History (shift+h)"')
  // Glyph alone: no visible word inside the anchor
  expect(stripTags(inner).trim()).toBe('')
  expect(inner).toContain('<svg class="lc-ext"')
  expect(inner).toContain('fill="currentColor"')
  // Stands directly before the close button inside the action pair
  expect(withUrl).toMatch(/<span class="lc-actions"><a class="lc-github"[\s\S]*?<\/a><button type="button" class="lc-close"/)

  const withoutUrl = renderLastChangeHtml('old', 'new', { historyUrl: null })
  expect(withoutUrl).not.toContain('lc-github')
  expect(withoutUrl).not.toContain('<a ')
  expect(withoutUrl).toContain('<span class="lc-actions"><button type="button" class="lc-close"')
})

test('no earlier version: findPreviousCopy and controller distinguish new item (history exhausted) from no change in recent copies (bounded)', async () => {
  // 1. Empty history -> exhausted: true -> `new item`
  const empty = makeCommonReader([])
  expect(await findPreviousCopy('fresh', empty.reader)).toEqual({ text: null, exhausted: true })

  // 2. Single stamped copy equal to current (page 1 shorter than 2, legacy shorter than 6) -> exhausted: true
  const singleStamped = makeCommonReader([{ id: 's1', time: 1000, saved_at: 1000, text: 'fresh' }])
  expect(await findPreviousCopy('fresh', singleStamped.reader)).toEqual({ text: null, exhausted: true })

  // 3. Three unstamped copies all equal to current (0 stamped < 2, 3 legacy < 6) -> exhausted: true
  const shortLegacy = makeCommonReader([
    { id: 'l1', time: 3000, text: 'fresh' },
    { id: 'l2', time: 2000, text: 'fresh' },
    { id: 'l3', time: 1000, text: 'fresh' },
  ])
  expect(await findPreviousCopy('fresh', shortLegacy.reader)).toEqual({ text: null, exhausted: true })

  // 4. Six identical legacy copies (stopped at 6-copy legacy bound) -> exhausted: false
  const boundedLegacy = makeCommonReader(Array.from({ length: 6 }, (_, i) => ({ id: `l${i}`, time: 2000 - i, text: 'fresh' })))
  expect(await findPreviousCopy('fresh', boundedLegacy.reader)).toEqual({ text: null, exhausted: false })

  // 5. Six identical stamped copies -> stamped exhausted (< 2+6), but legacy returned full page of 6
  //    so an older unstamped copy could still exist beyond slot 6 -> exhausted: false
  const sixStamped = makeCommonReader(
    Array.from({ length: 6 }, (_, i) => ({ id: `s${i}`, time: 2000 - i, saved_at: 2000 - i, text: 'fresh' }))
  )
  expect(await findPreviousCopy('fresh', sixStamped.reader)).toEqual({ text: null, exhausted: false })

  // 6. Eighteen identical stamped copies (stopped at 2+6+10 bound) -> exhausted: false
  const boundedStamped = makeCommonReader(
    Array.from({ length: 18 }, (_, i) => ({ id: `s${i}`, time: 2000 - i, saved_at: 5000 - i, text: 'fresh' }))
  )
  expect(await findPreviousCopy('fresh', boundedStamped.reader)).toEqual({ text: null, exhausted: false })

  // 7. Unreadable copy (decryptText -> null) on a short history -> NOT exhausted (cannot assert new item)
  const unreadable = await findPreviousCopy('fresh', {
    async readStampedPage() {
      return [{ doc: 'u1', time: 1000, saved_at: 1000 }]
    },
    async readLegacy() {
      return [{ doc: 'u1', time: 1000, saved_at: 1000 }]
    },
    async decryptText() {
      return null
    },
  })
  expect(unreadable).toEqual({ text: null, exhausted: false })

  // 8. Stamped query fails with short legacy page -> stamped never completed, so exhausted: false
  const stampedFailed = await findPreviousCopy('fresh', {
    async readStampedPage() {
      throw new Error('failed-precondition')
    },
    async readLegacy() {
      return [{ doc: 'l1', time: 1000 }]
    },
    async decryptText() {
      return 'fresh'
    },
  })
  expect(stampedFailed).toEqual({ text: null, exhausted: false })

  // Controller behavior: `new item` and `no change in recent copies` emit showNormal: true with
  // header-only HTML (no .lc-message or .lc-body), cached immediately on revisit; errors keep
  // showNormal: false with .lc-error.
  const items = new Map([
    ['n1', { id: 'n1', savedId: 'sn1', text: '#n1\nhello', label: { text: '#n1', unique: true, selected: 'primary' as const } }],
    ['b1', { id: 'b1', savedId: 'sb1', text: '#b1\nsame', label: { text: '#b1', unique: true, selected: null } }],
    ['e1', { id: 'e1', savedId: 'se1', text: '#e1\nboom', label: { text: '#e1', unique: true, selected: null } }],
  ])
  const reads: string[] = []
  const published: Array<LastChangeView | null> = []
  const ctrl = createLastChangeController({
    canShow: () => true,
    resolveItem: id => items.get(id) ?? null,
    findPrevious: async savedId => {
      reads.push(savedId)
      if (savedId === 'sn1') return { text: null, exhausted: true }
      if (savedId === 'sb1') return { text: null, exhausted: false }
      throw new Error('network down')
    },
    onChange: v => published.push(v),
    onError: () => {},
  })

  expect(ctrl.show('n1', { history_url: 'https://github.com/o/r/commits/master/items/sn1.md' })).toBe(true)
  // While loading, showNormal is false so normal item does not flash before lookup settles,
  // and the loading header keeps the item's name tag
  expect(ctrl.current()!.showNormal).toBe(false)
  expect(ctrl.current()!.html).toContain('<mark class="label unique selected"')
  await expect.poll(() => ctrl.current()!.showNormal).toBe(true)
  const newView = ctrl.current()!
  expect(decodeNumericRefs(stripTags(newView.html))).toContain(lc.NEW_ITEM_STATUS)
  expect(newView.html).toContain('class="lc-when">new item<')
  expect(newView.html).toContain('class="lc-github"')
  expect(newView.html).toContain('class="lc-close"')
  expect(newView.html).toContain('<mark class="label unique selected"')
  expect(newView.html).not.toContain('lc-message')
  expect(newView.html).not.toContain('lc-body')

  // Bounded item -> `no change in recent copies` with showNormal: true
  expect(ctrl.show('b1')).toBe(true)
  await expect.poll(() => ctrl.current()!.showNormal).toBe(true)
  expect(ctrl.current()!.html).toContain('class="lc-when">no change in recent copies<')
  expect(ctrl.current()!.html).not.toContain('lc-message')

  // Cached revisit of n1 draws synchronously with zero extra reads and showNormal: true right away
  const readsBeforeHit = reads.length
  expect(ctrl.show('n1', { history_url: 'https://github.com/o/r/commits/master/items/sn1.md' })).toBe(true)
  expect(reads.length).toBe(readsBeforeHit)
  expect(ctrl.current()!.showNormal).toBe(true)
  expect(ctrl.current()!.html).toContain('new item')

  // When a `new item`'s text changes (locally or remotely), showNormal drops synchronously to false
  // before the fresh read finishes so the changed text never mounts into the live normal item,
  // and the Loading header restores the item's name tag
  items.get('n1')!.text = '#n1\nremote changed'
  ctrl.onItemText('n1', '#n1\nremote changed', true)
  expect(ctrl.current()!.showNormal).toBe(false)
  expect(ctrl.current()!.html).toContain('<mark class="label unique selected"')
  expect(decodeNumericRefs(ctrl.current()!.html)).toContain('Loading last change...')

  // Error still replaces item drawing with showNormal: false and .lc-error message
  expect(ctrl.show('e1')).toBe(true)
  await expect.poll(() => decodeNumericRefs(ctrl.current()!.html).includes('Could not load last change.')).toBe(true)
  expect(ctrl.current()!.showNormal).toBe(false)
  expect(ctrl.current()!.html).toContain('lc-error')
})

test('macro inline rule stays near linear on long lines of unclosed opening pairs (10k, 30k, 100k)', () => {
  // Warm up JIT and inlineMarked singleton
  renderInertLine('<<ok>> and \\<<escaped>>', false)

  const measure = (...lines: string[]) => measureMin(...lines.map(line => () => renderInertLine(line, false)))

  const [open10k, open30k, open100k] = measure('<<'.repeat(5_000), '<<'.repeat(15_000), '<<'.repeat(50_000))
  expect(open100k.out.html.length).toBe(500_000)
  expect(open100k.ms, `unclosed << 100k took ${open100k.ms.toFixed(1)}ms (10k=${open10k.ms.toFixed(1)}ms, 30k=${open30k.ms.toFixed(1)}ms)`).toBeLessThan(400)
  expect(open100k.ms / Math.max(open10k.ms, 1), 'unclosed << scaling stays near linear').toBeLessThan(25)

  const [esc10k, esc30k, esc100k] = measure('\\<<'.repeat(3_333), '\\<<'.repeat(10_000), '\\<<'.repeat(33_333))
  expect(esc100k.ms, `unclosed \\<< 100k took ${esc100k.ms.toFixed(1)}ms (10k=${esc10k.ms.toFixed(1)}ms, 30k=${esc30k.ms.toFixed(1)}ms)`).toBeLessThan(400)
  expect(esc100k.ms / Math.max(esc10k.ms, 1), 'unclosed \\<< scaling stays near linear').toBeLessThan(25)

  // A real closed macro followed by 100k unclosed pairs, and nested bold unclosed followed by a real macro
  const [tail100k] = measure('<<ok>> ' + '<<'.repeat(50_000))
  expect(tail100k.ms, `closed+unclosed 100k took ${tail100k.ms.toFixed(1)}ms`).toBeLessThan(400)
  expect(decodeNumericRefs(stripTags(tail100k.out.html)).startsWith('<<ok>> <<')).toBe(true)

  const nested = renderInertLine('**' + '<<'.repeat(10_000) + '** \\<<keep>>', false)
  expect(nested.html).toContain('<strong>')
  expect(decodeNumericRefs(stripTags(nested.html))).toContain('<<keep>>')
  expect(decodeNumericRefs(stripTags(nested.html))).not.toContain('\\<<keep>>')
})

test('review point 1: cancelled reads never cache or show false no-change banner, and unchanged local onItemText preserves in-flight read', async () => {
  type QueryGate = ReturnType<typeof deferred<HistoryEntry<FakeDoc>[]>>
  const items = new Map([
    ['a', { id: 'a', savedId: 'sa', text: 'A2' }],
    ['b', { id: 'b', savedId: 'sb', text: 'B2' }],
    ['c', { id: 'c', savedId: 'sc', text: 'C2' }],
  ])
  const stampedGates: Array<{ savedId: string; pageSize: number; gate: QueryGate }> = []
  const legacyGates: Array<{ savedId: string; gate: QueryGate }> = []
  let lookupCount = 0

  const ctrl = createLastChangeController({
    canShow: () => true,
    resolveItem: id => {
      const it = items.get(id)
      return it ? { ...it } : null
    },
    findPrevious: (savedId, currentText, cancelled, options) => {
      lookupCount++
      return findPreviousCopy(currentText, {
        cancelled,
        speculativeLegacy: !options?.background,
        readStampedPage: pageSize => {
          const gate = deferred<HistoryEntry<FakeDoc>[]>()
          stampedGates.push({ savedId, pageSize, gate })
          return gate.promise
        },
        readLegacy: () => {
          const gate = deferred<HistoryEntry<FakeDoc>[]>()
          legacyGates.push({ savedId, gate })
          return gate.promise
        },
        decryptText: async entry => entry.doc.text,
      })
    },
    onChange: () => {},
  })

  // Sequence 1A: open uncached A, switch to B while A's first page is pending, resolve both,
  // then return to A -> A must NOT show cached `no change in recent copies` / `showNormal: true`
  expect(ctrl.show('a')).toBe(true)
  expect(stampedGates.length).toBe(1)
  expect(stampedGates[0].savedId).toBe('sa')

  expect(ctrl.show('b')).toBe(true)
  expect(stampedGates.length).toBe(2)
  expect(stampedGates[1].savedId).toBe('sb')

  // Resolve A's now-cancelled page 1 and legacy, and B's active page 1
  stampedGates[0].gate.resolve([{ doc: { id: 'a1', time: 1000, saved_at: 1000, text: 'A1' }, time: 1000, saved_at: 1000 }])
  legacyGates[0].gate.resolve([{ doc: { id: 'a1', time: 1000, saved_at: 1000, text: 'A1' }, time: 1000, saved_at: 1000 }])
  stampedGates[1].gate.resolve([{ doc: { id: 'b1', time: 2000, saved_at: 2000, text: 'B1' }, time: 2000, saved_at: 2000 }])
  legacyGates[1].gate.resolve([{ doc: { id: 'b1', time: 2000, saved_at: 2000, text: 'B1' }, time: 2000, saved_at: 2000 }])

  await expect.poll(() => ctrl.current()!.html.includes('B1')).toBe(true)
  expect(ctrl.current()!.showNormal).toBe(false)

  // Return to A: cache must be clean, so A shows Loading and issues a fresh lookup -> real diff A1 -> A2
  const lookupsBeforeReturn = lookupCount
  expect(ctrl.show('a')).toBe(true)
  expect(lookupCount).toBe(lookupsBeforeReturn + 1)
  expect(ctrl.current()!.showNormal).toBe(false)
  expect(decodeNumericRefs(ctrl.current()!.html)).toContain('Loading last change...')
  expect(ctrl.current()!.html).not.toContain('no change in recent copies')

  const freshAIdx = stampedGates.length - 1
  stampedGates[freshAIdx].gate.resolve([{ doc: { id: 'a1', time: 1000, saved_at: 1000, text: 'A1' }, time: 1000, saved_at: 1000 }])
  legacyGates[legacyGates.length - 1].gate.resolve([])
  await expect.poll(() => ctrl.current()!.html.includes('A1')).toBe(true)
  expect(ctrl.current()!.showNormal).toBe(false)

  // Sequence 1B: local unchanged `onItemText('c', 'C2', false)` during pending read preserves
  // the in-flight read and finishes on C1 -> C2 without false banner or extra read
  expect(ctrl.show('c')).toBe(true)
  const cGateIdx = stampedGates.length - 1
  const lookupsOnC = lookupCount
  ctrl.onItemText('c', 'C2', false)
  expect(lookupCount).toBe(lookupsOnC)
  stampedGates[cGateIdx].gate.resolve([{ doc: { id: 'c1', time: 3000, saved_at: 3000, text: 'C1' }, time: 3000, saved_at: 3000 }])
  legacyGates[legacyGates.length - 1].gate.resolve([])
  await expect.poll(() => ctrl.current()!.html.includes('C1')).toBe(true)
  expect(ctrl.current()!.showNormal).toBe(false)
  expect(ctrl.current()!.html).not.toContain('no change in recent copies')

  // Sequence 1C: remote unchanged `onItemText('c', 'C2', true)` STILL invalidates and starts a fresh read
  ctrl.onItemText('c', 'C2', true)
  expect(lookupCount).toBe(lookupsOnC + 1)
  const cRemoteIdx = stampedGates.length - 1
  stampedGates[cRemoteIdx].gate.resolve([{ doc: { id: 'c0', time: 2500, saved_at: 2500, text: 'C0-remote' }, time: 2500, saved_at: 2500 }])
  legacyGates[legacyGates.length - 1].gate.resolve([])
  await expect.poll(() => decodeNumericRefs(ctrl.current()!.html).includes('C0-remote')).toBe(true)
})

test('review point 2: explicit off/on revalidates cache to recover from late history copy and one-shot stamped failure while row switches stay warm', async () => {
  const items = new Map([
    ['a', { id: 'a', savedId: 'sa', text: 'A2' }],
    ['b', { id: 'b', savedId: 'sb', text: 'B2' }],
    ['x', { id: 'x', savedId: 'sx', text: 'C' }],
  ])
  const docsBySaved = new Map<string, FakeDoc[]>([
    ['sa', [{ id: 'a1', time: 1000, saved_at: 1000, text: 'A1' }]],
    // Late copy case: B initially has only B2 in history when prefetched
    ['sb', [{ id: 'b2', time: 2000, saved_at: 2000, text: 'B2' }]],
    // Transient stamped failure case: stored order C, B, A; item-time order C, A, B
    [
      'sx',
      [
        { id: 'x3', time: 3000, saved_at: 3000, text: 'C' },
        { id: 'x2', time: 1000, saved_at: 2000, text: 'B' },
        { id: 'x1', time: 2000, saved_at: 1000, text: 'A' },
      ],
    ],
  ])
  let failNextStampedForX = true
  let reads = 0
  let xStampedAttempts = 0

  const ctrl = createLastChangeController({
    canShow: () => true,
    resolveItem: id => {
      const it = items.get(id)
      return it ? { ...it } : null
    },
    findPrevious: (savedId, currentText, cancelled, options) => {
      reads++
      const base = makeCommonReader(docsBySaved.get(savedId) ?? [], {
        stampedError: savedId === 'sx' && failNextStampedForX ? new Error('transient-unavailable') : undefined,
      })
      if (savedId === 'sx') {
        xStampedAttempts++
        if (failNextStampedForX) failNextStampedForX = false
      }
      return findPreviousCopy(currentText, {
        ...base.reader,
        cancelled,
        speculativeLegacy: !options?.background,
      })
    },
    onChange: () => {},
  })

  // Case 2A: prefetch B before another device's B1 history copy lands
  expect(ctrl.show('a')).toBe(true)
  await expect.poll(() => ctrl.current()!.html.includes('A1')).toBe(true)
  ctrl.prefetch(['b'])
  await expect.poll(() => reads).toBe(2)

  // Now B1 lands in Firestore (no local item-text notification); switching to B while ON uses warm cache
  docsBySaved.get('sb')!.push({ id: 'b1', time: 1500, saved_at: 1500, text: 'B1-late' })
  const readsBeforeWarmSwitch = reads
  expect(ctrl.show('b')).toBe(true)
  expect(reads).toBe(readsBeforeWarmSwitch)
  expect(ctrl.current()!.showNormal).toBe(true)
  expect(ctrl.current()!.html).toContain('new item')

  // Row switch B -> A stays warm (zero extra reads)
  expect(ctrl.show('a')).toBe(true)
  expect(reads).toBe(readsBeforeWarmSwitch)

  // Explicit OFF then ON revalidates cache -> B reads fresh in background and finds late copy B1-late!
  ctrl.clear()
  expect(ctrl.show('b')).toBe(true)
  await expect.poll(() => decodeNumericRefs(ctrl.current()!.html).includes('B1-late')).toBe(true)
  expect(ctrl.current()!.showNormal).toBe(false)

  // Warm entry survives row switches while view stays ON
  expect(ctrl.show('a')).toBe(true)
  await expect.poll(() => ctrl.current()!.html.includes('A1')).toBe(true)
  const readsBeforeWarmReturn = reads
  expect(ctrl.show('b')).toBe(true)
  expect(reads).toBe(readsBeforeWarmReturn)
  expect(decodeNumericRefs(ctrl.current()!.html)).toContain('B1-late')

  // Case 2B: one-shot stamped failure on X gives legacy A -> C; after recovery, OFF/ON gives stamped B -> C
  expect(ctrl.show('x')).toBe(true)
  await expect.poll(() => ctrl.current()!.html.includes('lc-removed')).toBe(true)
  expect(ctrl.current()!.html).toMatch(/lc-removed[^>]*>.*?A<\/span>/)
  expect(xStampedAttempts).toBe(1)

  // Explicit close (OFF) then ON recovers the true stored order B -> C
  ctrl.close()
  expect(ctrl.show('x')).toBe(true)
  await expect.poll(() => /lc-removed[^>]*>.*?B<\/span>/.test(ctrl.current()!.html)).toBe(true)
  expect(xStampedAttempts).toBe(2)
})

test('review point 3: background prefetch bounds outstanding queries to concurrency 2 without speculative legacy, issues no follow-on pages while hidden, and does not retry failed rows until selection or input change', async () => {
  type QueryGate = ReturnType<typeof deferred<HistoryEntry<FakeDoc>[]>>
  const items = new Map<string, { id: string; savedId: string; text: string }>([
    ['fg', { id: 'fg', savedId: 'sfg', text: 'fg-v2' }],
  ])
  const rowIds: string[] = []
  for (let i = 0; i < 60; i++) {
    const id = `r${i}`
    rowIds.push(id)
    items.set(id, { id, savedId: `s${id}`, text: `v2-${i}` })
  }

  let hidden = false
  let bgOutstanding = 0
  let bgMaxOutstanding = 0
  let bgLegacyIssued = 0
  let fgLegacyIssued = 0
  const bgPending: Array<{ savedId: string; kind: 'stamped' | 'legacy'; pageSize?: number; gate: QueryGate }> = []
  const bgAttemptsBySaved = new Map<string, number>()
  let mode: 'stamped_hit' | 'multi_page' | 'fail_all' | 'recover' = 'stamped_hit'

  const ctrl = createLastChangeController({
    canShow: () => true,
    isHidden: () => hidden,
    resolveItem: id => {
      const it = items.get(id)
      return it ? { ...it } : null
    },
    findPrevious: (savedId, currentText, cancelled, options) => {
      const isRow = savedId !== 'sfg'
      if (isRow) bgAttemptsBySaved.set(savedId, (bgAttemptsBySaved.get(savedId) ?? 0) + 1)
      return findPreviousCopy(currentText, {
        cancelled,
        speculativeLegacy: !options?.background,
        readStampedPage: pageSize => {
          if (!isRow) {
            return Promise.resolve([{ doc: { id: 'fg1', time: 1000, saved_at: 1000, text: 'fg-v1' }, time: 1000, saved_at: 1000 }])
          }
          if (mode === 'fail_all') return Promise.reject(new Error('stamped-boom'))
          if (mode === 'recover') {
            return Promise.resolve([{ doc: { id: 'ok', time: 1000, saved_at: 1000, text: 'recovered-prev' }, time: 1000, saved_at: 1000 }])
          }
          bgOutstanding++
          if (bgOutstanding > bgMaxOutstanding) bgMaxOutstanding = bgOutstanding
          const gate = deferred<HistoryEntry<FakeDoc>[]>()
          bgPending.push({ savedId, kind: 'stamped', pageSize, gate })
          return gate.promise.finally(() => {
            bgOutstanding--
          })
        },
        readLegacy: () => {
          if (!isRow) {
            fgLegacyIssued++
            return Promise.resolve([])
          }
          if (mode === 'fail_all') return Promise.reject(new Error('legacy-boom'))
          bgLegacyIssued++
          bgOutstanding++
          if (bgOutstanding > bgMaxOutstanding) bgMaxOutstanding = bgOutstanding
          const gate = deferred<HistoryEntry<FakeDoc>[]>()
          bgPending.push({ savedId, kind: 'legacy', gate })
          return gate.promise.finally(() => {
            bgOutstanding--
          })
        },
        decryptText: async entry => entry.doc.text,
      })
    },
    onChange: () => {},
    onError: () => {},
  })

  // Subcase 3A: 60 background rows with stamped hits -> never > 2 outstanding, zero background legacy queries
  expect(ctrl.show('fg')).toBe(true)
  await expect.poll(() => stripTags(decodeNumericRefs(ctrl.current()!.html)).includes('fg-v1')).toBe(true)
  expect(fgLegacyIssued).toBe(1) // foreground keeps concurrent speculative legacy read

  ctrl.prefetch(rowIds)
  let drained = 0
  while (drained < 60) {
    expect(bgPending.length).toBeGreaterThan(0)
    expect(bgMaxOutstanding).toBeLessThanOrEqual(2)
    const next = bgPending.shift()!
    next.gate.resolve([{ doc: { id: 'p1', time: 1000, saved_at: 1000, text: `v1-${next.savedId}` }, time: 1000, saved_at: 1000 }])
    drained++
    await new Promise(r => setTimeout(r, 0))
  }
  expect(bgMaxOutstanding).toBe(2)
  expect(bgOutstanding).toBe(0)
  expect(bgLegacyIssued).toBe(0)

  // Subcase 3B: hiding the page stops follow-on stamped pages (6/10) and legacy fallback
  ctrl.clear()
  mode = 'multi_page'
  expect(ctrl.show('fg')).toBe(true)
  await expect.poll(() => stripTags(decodeNumericRefs(ctrl.current()!.html)).includes('fg-v1')).toBe(true)
  ctrl.prefetch(['r0'])
  expect(bgPending.length).toBe(1)
  expect(bgPending[0].pageSize).toBe(2)

  // Hide page BEFORE page 1 resolves with 2 identical copies -> must NOT issue page 2 (size 6) or legacy!
  hidden = true
  const page1 = bgPending.shift()!
  page1.gate.resolve([
    { doc: { id: 'd2', time: 2000, saved_at: 2000, text: 'v2-0' }, time: 2000, saved_at: 2000 },
    { doc: { id: 'd1', time: 1000, saved_at: 1000, text: 'v2-0' }, time: 1000, saved_at: 1000 },
  ])
  await new Promise(r => setTimeout(r, 10))
  expect(bgPending.length, 'no follow-on stamped page or legacy query issued while hidden').toBe(0)
  expect(bgLegacyIssued).toBe(0)

  // Unhide + visibility change resumes cleanly
  hidden = false
  ctrl.onVisibilityChange()
  expect(bgPending.length).toBe(1)
  bgPending.shift()!.gate.resolve([{ doc: { id: 'd0', time: 500, saved_at: 500, text: 'v1-0' }, time: 500, saved_at: 500 }])
  await new Promise(r => setTimeout(r, 10))

  // Subcase 3C: failing background rows are attempted ONCE per unchanged input across repeated list
  // submissions and visibility flips, while explicit selection or input change retries afresh
  ctrl.clear()
  bgAttemptsBySaved.clear()
  mode = 'fail_all'
  expect(ctrl.show('fg')).toBe(true)
  await expect.poll(() => stripTags(decodeNumericRefs(ctrl.current()!.html)).includes('fg-v1')).toBe(true)

  ctrl.prefetch(rowIds)
  await expect.poll(() => bgAttemptsBySaved.size).toBe(60)
  const totalAfterFirst = [...bgAttemptsBySaved.values()].reduce((a, b) => a + b, 0)
  expect(totalAfterFirst).toBe(60)

  // Resubmit the exact same 60-row list twice more + visibility toggle -> ZERO additional retries!
  ctrl.prefetch(rowIds)
  ctrl.prefetch(rowIds)
  ctrl.onVisibilityChange()
  await new Promise(r => setTimeout(r, 20))
  const totalAfterResubmits = [...bgAttemptsBySaved.values()].reduce((a, b) => a + b, 0)
  expect(totalAfterResubmits).toBe(60)

  // Explicit foreground selection of failed row r0 retries afresh and succeeds once store recovers
  mode = 'recover'
  expect(ctrl.show('r0')).toBe(true)
  await expect.poll(() => decodeNumericRefs(ctrl.current()!.html).includes('recovered-prev')).toBe(true)

  // Stored history notification on failed row r1 clears its background failure and re-warms it once
  ctrl.onHistoryStored('r1', 'sr1')
  await expect.poll(() => bgAttemptsBySaved.get('sr1')).toBe(2)
})

test('review point 4: freeing an older prefetch slot starts the current queue with no other event', async () => {
  type QueryGate = ReturnType<typeof deferred<HistoryEntry<FakeDoc>[]>>
  const items = new Map([
    ['fg', { id: 'fg', savedId: 'sfg', text: 'fg-v2' }],
    ['old1', { id: 'old1', savedId: 'sold1', text: 'o1-v2' }],
    ['old2', { id: 'old2', savedId: 'sold2', text: 'o2-v2' }],
    ['new1', { id: 'new1', savedId: 'snew1', text: 'n1-v2' }],
    ['new2', { id: 'new2', savedId: 'snew2', text: 'n2-v2' }],
  ])
  const bgStarted: string[] = []
  const gates = new Map<string, QueryGate>()

  const ctrl = createLastChangeController({
    canShow: () => true,
    isHidden: () => false,
    resolveItem: id => {
      const it = items.get(id)
      return it ? { ...it } : null
    },
    findPrevious: (savedId, currentText, cancelled, options) => {
      if (savedId !== 'sfg') bgStarted.push(savedId)
      return findPreviousCopy(currentText, {
        cancelled,
        speculativeLegacy: !options?.background,
        readStampedPage: () => {
          if (savedId === 'sfg') {
            return Promise.resolve([{ doc: { id: 'f1', time: 1000, saved_at: 1000, text: 'fg-v1' }, time: 1000, saved_at: 1000 }])
          }
          const g = deferred<HistoryEntry<FakeDoc>[]>()
          gates.set(savedId, g)
          return g.promise
        },
        readLegacy: () => Promise.resolve([]),
        decryptText: async entry => entry.doc.text,
      })
    },
    onChange: () => {},
  })

  // Open fg, settle it, and fill both background slots with held reads old1 and old2
  expect(ctrl.show('fg')).toBe(true)
  await expect.poll(() => stripTags(decodeNumericRefs(ctrl.current()!.html)).includes('fg-v1')).toBe(true)
  ctrl.prefetch(['old1', 'old2'])
  expect(bgStarted).toEqual(['sold1', 'sold2'])

  // Toggle OFF and back ON, settle fg, and submit a brand-new row list while old1/old2 still hold both slots
  ctrl.clear()
  expect(ctrl.show('fg')).toBe(true)
  await expect.poll(() => stripTags(decodeNumericRefs(ctrl.current()!.html)).includes('fg-v1')).toBe(true)
  ctrl.prefetch(['new1', 'new2'])
  expect(bgStarted).toEqual(['sold1', 'sold2']) // both slots still occupied by old work

  // Settle old1 -> with NO other event, new1 starts immediately!
  gates.get('sold1')!.resolve([{ doc: { id: 'o1', time: 1000, saved_at: 1000, text: 'o1-v1' }, time: 1000, saved_at: 1000 }])
  await expect.poll(() => bgStarted).toEqual(['sold1', 'sold2', 'snew1'])

  // Settle old2 -> new2 starts immediately!
  gates.get('sold2')!.resolve([{ doc: { id: 'o2', time: 1000, saved_at: 1000, text: 'o2-v1' }, time: 1000, saved_at: 1000 }])
  await expect.poll(() => bgStarted).toEqual(['sold1', 'sold2', 'snew1', 'snew2'])

  // Finish new1/new2 cleanly
  gates.get('snew1')!.resolve([{ doc: { id: 'n1', time: 1000, saved_at: 1000, text: 'n1-v1' }, time: 1000, saved_at: 1000 }])
  gates.get('snew2')!.resolve([{ doc: { id: 'n2', time: 1000, saved_at: 1000, text: 'n2-v1' }, time: 1000, saved_at: 1000 }])
  await new Promise(r => setTimeout(r, 10))
})

test('macro inline rule stays linear on a line of consecutive closed macros (100k, 200k, 400k)', () => {
  renderInertLine('<<a>><<b>>', false)
  const measure = (...counts: number[]) =>
    measureMin(
      ...counts.map(count => {
        const line = '<<a>>'.repeat(count)
        return () => renderInertLine(line, false)
      })
    )
  const [m100k, m200k, m400k] = measure(20_000, 40_000, 80_000)
  expect(m100k.out.html.length).toBe(1_040_000)
  expect(m400k.out.html.length).toBe(4_160_000)
  expect(m400k.ms, `400k closed macros took ${m400k.ms.toFixed(1)}ms (100k=${m100k.ms.toFixed(1)}ms, 200k=${m200k.ms.toFixed(1)}ms)`).toBeLessThan(200)
  expect(m400k.ms / Math.max(m100k.ms, 1), '4x closed macros stays near linear').toBeLessThan(8)
})

test('shared shortenLabelTag matches released normal-item rule across nested, macro-context, numeric, and plain labels', () => {
  expect(typeof lc.shortenLabelTag, 'shared shortenLabelTag helper is exported').toBe('function')
  const cases: Array<{
    name: string
    tag: string
    options: { contextLabel?: string | null; selected?: boolean; firstTerm?: string | null; fallback?: string }
    expectedShort: string
    expectedShown: string
  }> = [
    {
      name: 'selected nested label',
      tag: '#Project/Sub/Task',
      options: { contextLabel: '#project/sub', selected: true },
      expectedShort: '#…/Task',
      expectedShown: '…/Task',
    },
    {
      name: 'unselected nested label keeps full name when no prefix matches',
      tag: '#Project/Sub/Task',
      options: { contextLabel: '#project/sub', selected: false },
      expectedShort: '#Project/Sub/Task',
      expectedShown: 'Project/Sub/Task',
    },
    {
      name: 'prefix-matching label shortens to firstTerm even when unselected',
      tag: '#Project/Sub/Task',
      options: { firstTerm: '#project', selected: false },
      expectedShort: '#…/Sub/Task',
      expectedShown: '…/Sub/Task',
    },
    {
      name: 'non-segment prefix does not shorten',
      tag: '#Project/Sub',
      options: { firstTerm: '#pro', selected: false },
      expectedShort: '#Project/Sub',
      expectedShown: 'Project/Sub',
    },
    {
      name: 'selected label with non-prefix contextLabel keeps released rule (macro-expanded context)',
      tag: '#raw/item',
      options: { contextLabel: '#foo', selected: true, firstTerm: '#foo' },
      expectedShort: '#…/item',
      expectedShown: '…/item',
    },
    {
      name: 'numeric continuation collapses leading /0 run to one /0',
      tag: '#Chat/Topic/0/0/0',
      options: { contextLabel: '#chat/topic/0/0', selected: true },
      expectedShort: '#…/0',
      expectedShown: '…/0',
    },
    {
      name: 'numeric branch keeps deviation and trailing /0 segments',
      tag: '#Chat/Topic/0/1/0/0',
      options: { contextLabel: '#chat/topic/0/1/0', selected: true },
      expectedShort: '#…/1/0/0',
      expectedShown: '…/1/0/0',
    },
    {
      name: 'short 2-digit numeric suffix is kept in shortened form',
      tag: '#Chat/Topic/99/9',
      options: { contextLabel: '#chat/topic/99', selected: true },
      expectedShort: '#…/99/9',
      expectedShown: '…/99/9',
    },
    {
      name: '3-digit numeric segment is not stripped as short suffix',
      tag: '#Chat/Topic/123/4',
      options: { contextLabel: '#chat/topic/123', selected: true },
      expectedShort: '#…/4',
      expectedShown: '…/4',
    },
    {
      name: 'prefix-matching numeric continuation uses same rule',
      tag: '#Chat/Topic/0/0',
      options: { firstTerm: '#chat/topic/0', selected: false },
      expectedShort: '#…/0',
      expectedShown: '…/0',
    },
    {
      name: 'plain label stays unshortened',
      tag: '#Plain',
      options: { firstTerm: '#plain', selected: true },
      expectedShort: '#Plain',
      expectedShown: 'Plain',
    },
    {
      name: 'literal ellipsis parent overrides sibling fallback when prefix matches even though result equals raw tag',
      tag: '#…/x',
      options: { contextLabel: '#…', selected: false, firstTerm: '#…', fallback: '#/x' },
      expectedShort: '#…/x',
      expectedShown: '…/x',
    },
    {
      name: 'literal ellipsis parent preserves sibling fallback when no shortening rule matches',
      tag: '#…/x',
      options: { contextLabel: '#…', selected: false, firstTerm: '', fallback: '#/x' },
      expectedShort: '#/x',
      expectedShown: 'x',
    },
  ]

  for (const c of cases) {
    const short = lc.shortenLabelTag(c.tag, c.options)
    expect(short, `${c.name}: shortenLabelTag`).toBe(c.expectedShort)
    expect(renderTag(short), `${c.name}: renderTag`).toBe(c.expectedShown)
  }

  // Header HTML emits the full display name and title; Item.svelte applies live shortening from props
  const extractHeaderMark = (html: string) => {
    const m = /<mark class="([^"]+)" title="([^"]*)">([^<]*)<\/mark>/.exec(html)
    expect(m, 'header mark present').not.toBeNull()
    return {
      classes: m![1].split(' '),
      title: decodeNumericRefs(m![2]),
      text: decodeNumericRefs(m![3]),
    }
  }
  const primary = extractHeaderMark(
    renderLastChangeHtml('old', 'new', { label: { text: '#Project/Sub/Task', unique: true, selected: 'primary' } })
  )
  expect(primary).toEqual({
    classes: ['label', 'unique', 'selected'],
    title: '#Project/Sub/Task',
    text: 'Project/Sub/Task',
  })
  const secondary = extractHeaderMark(
    renderLastChangeHtml('old', 'new', { label: { text: '#Project/Sub/Task', unique: false, selected: 'secondary' } })
  )
  expect(secondary).toEqual({
    classes: ['label', 'secondary-selected'],
    title: '#Project/Sub/Task',
    text: 'Project/Sub/Task',
  })
})
test('unknown save time phrase shows only for a diff without status, uncertainty note, or stored time', async () => {
  const noTime = renderLastChangeHtml('old', 'new', { storedAt: null, approximate: false })
  expect(noTime).toContain('class="lc-when lc-when-unknown"')
  expect(lc.UNKNOWN_TIME_TITLE).toBe('The save time of the earlier version is unavailable for this comparison.')
  expect(decodeNumericRefs(noTime)).toContain(`title="${lc.UNKNOWN_TIME_TITLE}">${lc.UNKNOWN_TIME_LABEL}</span>`)
  expect(decodeNumericRefs(stripTags(noTime))).not.toContain('since ')
  expect(noTime).not.toContain('lc-uncertain')

  const omittedTime = renderLastChangeHtml('old', 'new')
  expect(omittedTime).toContain('lc-when-unknown')
  expect(decodeNumericRefs(omittedTime)).toContain(lc.UNKNOWN_TIME_LABEL)

  const nanTime = renderLastChangeHtml('old', 'new', { storedAt: Number.NaN, approximate: false })
  expect(nanTime).toContain('lc-when-unknown')

  // Never shown when storedAt is present
  const withTime = renderLastChangeHtml('old', 'new', {
    storedAt: Date.UTC(2026, 11, 5, 19, 0, 0),
    approximate: false,
    locale: 'en-US',
  })
  expect(withTime).not.toContain('lc-when-unknown')
  expect(decodeNumericRefs(withTime)).not.toContain(lc.UNKNOWN_TIME_LABEL)
  expect(decodeNumericRefs(stripTags(withTime))).toContain('since ')

  // Never shown when approximate (uncertain note) is set
  const approx = renderLastChangeHtml('old', 'new', { storedAt: null, approximate: true })
  expect(approx).not.toContain('lc-when')
  expect(decodeNumericRefs(approx)).not.toContain(lc.UNKNOWN_TIME_LABEL)
  expect(approx).toContain(APPROXIMATE_NOTE)

  // Never shown when a status is set
  for (const status of [lc.NEW_ITEM_STATUS, lc.NO_RECENT_CHANGE_STATUS]) {
    const banner = lc.renderLastChangeHeaderHtml({ status })
    expect(banner).not.toContain('lc-when-unknown')
    expect(decodeNumericRefs(banner)).not.toContain(lc.UNKNOWN_TIME_LABEL)
    expect(banner).toContain(`class="lc-when">${status}</span>`)
  }
  const diffWithStatus = renderLastChangeHtml('old', 'new', { status: lc.NEW_ITEM_STATUS, storedAt: null })
  expect(diffWithStatus).not.toContain('lc-when-unknown')
  expect(decodeNumericRefs(diffWithStatus)).not.toContain(lc.UNKNOWN_TIME_LABEL)

  // Never shown on bare header, loading frame, or error frame
  expect(lc.renderLastChangeHeaderHtml({})).not.toContain('lc-when')
  expect(renderLastChangeMessageHtml('Loading last change...')).not.toContain('lc-when')
  expect(renderLastChangeMessageHtml('Could not load last change.', { isError: true })).not.toContain('lc-when')

  // End-to-end through controller for a certain legacy copy without saved_at
  const published: Array<LastChangeView | null> = []
  const ctrl = createLastChangeController({
    canShow: () => true,
    resolveItem: id => (id === 'i1' ? { id: 'i1', savedId: 's1', text: 'after' } : null),
    findPrevious: async () => ({ text: 'before', storedAt: null, approximate: false }),
    onChange: v => published.push(v),
  })
  expect(ctrl.show('i1')).toBe(true)
  expect(published[0]!.html).not.toContain('lc-when')
  await expect.poll(() => published.length).toBe(2)
  expect(ctrl.current()!.html).toContain('lc-when-unknown')
  expect(decodeNumericRefs(ctrl.current()!.html)).toContain(lc.UNKNOWN_TIME_LABEL)
})

test('markup tokens get the single lc-syntax class and stay strictly inert while prose, link text, and code keep their roles', () => {
  const syntaxTokens = (html: string) =>
    [...html.matchAll(/<span class="lc-syntax">([\s\S]*?)<\/span>/g)].map(m => decodeNumericRefs(m[1]))
  const assertInert = (html: string) => {
    expect(html).not.toContain('<a ')
    expect(html).not.toContain('<mark')
    expect(html).not.toContain('<img')
    expect(html).not.toContain('<script')
    expect(html).not.toMatch(/\son[a-z]+\s*=/i)
    expect(html).not.toContain('tag-link')
    expect(html).not.toContain('command-link')
    expect(html).not.toContain('data-tag')
  }

  // Tags: plain, nested, hidden, relative, parenthesized, and inside formatting; non-boundary stays plain
  const tags = renderInertLine('See #name, #a/b/c, (#_hidden), #_a/b, #/child and **#bold_tag**.', false)
  assertInert(tags.html)
  expect(syntaxTokens(tags.html)).toEqual(['#name', '#a/b/c', '#_hidden', '#_a/b', '#/child', '#bold_tag'])
  expect(decodeNumericRefs(stripTags(tags.html))).toBe('See #name, #a/b/c, (#_hidden), #_a/b, #/child and #bold_tag.')
  expect(tags.html).toContain('<strong><span class="lc-syntax">')

  const nonTags = renderInertLine('foo#bar #a#b ##nope `#in_code` `code`#after <b>#after</b> \\#esc &#35;ent', false)
  assertInert(nonTags.html)
  expect(syntaxTokens(nonTags.html)).toEqual([])
  expect(decodeNumericRefs(nonTags.html)).toContain('<code class="lc-code">#in_code</code>')

  // Links: identify form before decoding; explicit labels stay prose with syntax-styled parenthesized
  // destination, while bare and angle addresses render once as written.
  const linkCases: Array<{
    name: string
    input: string
    visible: string
    syntax: string[]
  }> = [
    {
      name: 'explicit markdown link with formatting',
      input: 'Read [the **docs**](https://example.test/a?x=1) and [item](#target/sub).',
      visible: 'Read the docs (https://example.test/a?x=1) and item (#target/sub).',
      syntax: ['(https://example.test/a?x=1)', '(#target/sub)'],
    },
    {
      name: 'explicit email link preserves authored label as prose',
      input: 'Mail [sam@example.org](mailto:sam@example.org) today.',
      visible: 'Mail sam@example.org (mailto:sam@example.org) today.',
      syntax: ['(mailto:sam@example.org)'],
    },
    {
      name: 'explicit link whose label matches destination keeps explicit form',
      input: 'Open [https://example.org](https://example.org) now.',
      visible: 'Open https://example.org (https://example.org) now.',
      syntax: ['(https://example.org)'],
    },
    {
      name: 'explicit link with entities in label and destination',
      input: '[a &amp; b](https://example.org?x=1&amp;y=2)',
      visible: 'a & b (https://example.org?x=1&y=2)',
      syntax: ['(https://example.org?x=1&y=2)'],
    },
    {
      name: 'empty explicit label shows destination once',
      input: '[](https://example.org/empty)',
      visible: 'https://example.org/empty',
      syntax: ['https://example.org/empty'],
    },
    {
      name: 'angle email autolink adds no mailto prefix',
      input: 'Ping <sam@example.org>.',
      visible: 'Ping sam@example.org.',
      syntax: ['sam@example.org'],
    },
    {
      name: 'angle mailto autolink keeps authored mailto',
      input: 'Ping <mailto:sam@example.org>.',
      visible: 'Ping mailto:sam@example.org.',
      syntax: ['mailto:sam@example.org'],
    },
    {
      name: 'angle URL autolink with escaped ampersand renders once',
      input: 'See <https://example.org/a?x=1&amp;y=2>.',
      visible: 'See https://example.org/a?x=1&y=2.',
      syntax: ['https://example.org/a?x=1&y=2'],
    },
    {
      name: 'bare www address with escaped ampersand adds no inferred http destination',
      input: 'Visit www.example.org?a=1&amp;b=2 now.',
      visible: 'Visit www.example.org?a=1&b=2 now.',
      syntax: ['www.example.org?a=1&b=2'],
    },
    {
      name: 'bare https, http, www, and email addresses render once',
      input: 'Try https://example.test/p#frag or http://localhost:3000/x or www.example.test/y or sam@example.org.',
      visible: 'Try https://example.test/p#frag or http://localhost:3000/x or www.example.test/y or sam@example.org.',
      syntax: ['https://example.test/p#frag', 'http://localhost:3000/x', 'www.example.test/y', 'sam@example.org'],
    },
  ]
  for (const c of linkCases) {
    const out = renderInertLine(c.input, false)
    assertInert(out.html)
    expect(decodeNumericRefs(stripTags(out.html)), `${c.name}: complete visible text`).toBe(c.visible)
    expect(syntaxTokens(out.html), `${c.name}: lc-syntax substrings`).toEqual(c.syntax)
  }
  expect(renderInertLine('Read [the **docs**](https://example.test/a?x=1).', false).html).toContain(
    'Read the <strong>docs</strong> <span class="lc-syntax">'
  )

  // Fence classification comes strictly from full-text pre-scan (one classification):
  // - real delimiters (0..3 spaces) get 'fence' with literal leading whitespace and indent 0
  // - interior lines get 'code' (lc-code-line)
  // - 4-space lines are NOT fences and leave following lines as prose
  const fenceOpen = renderInertLine('```ts', 'fence')
  const fenceBare = renderInertLine('```', 'fence')
  const fenceTilde = renderInertLine('  ~~~py', 'fence')
  const fourSpaceNotFence = renderInertLine('    ~~~js', 'none')
  const inlineTriple = renderInertLine('```inline```', false)
  expect(fenceOpen.indent).toBe(0)
  expect(syntaxTokens(fenceOpen.html)).toEqual(['```ts'])
  expect(syntaxTokens(fenceBare.html)).toEqual(['```'])
  expect(fenceTilde.indent).toBe(0)
  expect(syntaxTokens(fenceTilde.html)).toEqual(['  ~~~py'])
  expect(fourSpaceNotFence.indent).toBe(4)
  expect(syntaxTokens(fourSpaceNotFence.html)).toEqual([])
  expect(syntaxTokens(inlineTriple.html)).toEqual([])
  expect(inlineTriple.html).toContain('<code class="lc-code">inline</code>')

  const fenceDiff = renderLastChangeHtml(
    ['```js', 'const a = 1', '<!-- not a comment line inside code -->', '```', '~~~', '```', '~~~'].join('\n'),
    ['```js', 'const a = 2', '<!-- not a comment line inside code -->', '```', '~~~', '```', '~~~'].join('\n'),
    { context: 5 }
  )
  assertInert(fenceDiff)
  expect(syntaxTokens(fenceDiff)).toEqual(['```js', '```', '~~~', '~~~'])
  expect(fenceDiff).toContain('<code class="lc-code-line">const a &#61; 2</code>')
  expect(fenceDiff).toContain('<code class="lc-code-line">&#96;&#96;&#96;</code>')



  // HTML comment lines get lc-syntax without nesting; mixed prose/inline HTML does not
  const hiddenStart = renderInertLine('<!--hidden-->', false)
  const indentedComment = renderInertLine('  <!-- note with #tag and <<m>> -->  ', false)
  expect(syntaxTokens(hiddenStart.html)).toEqual(['<!--hidden-->'])
  expect(indentedComment.indent).toBe(2)
  expect(syntaxTokens(indentedComment.html)).toEqual(['<!-- note with #tag and <<m>> -->  '])
  expect(indentedComment.html.match(/lc-syntax/g)?.length).toBe(1)

  const mixedComment = renderInertLine('<!-- a --> prose <!-- b -->', false)
  expect(syntaxTokens(mixedComment.html)).toEqual([])
  const overlapComment = renderInertLine('<!-->', false)
  expect(syntaxTokens(overlapComment.html)).toEqual([])

  // Macros and escaped macros get lc-syntax without nesting or lc-html/lc-code
  const macros = renderInertLine('Run <<user>> and \\<<agent(`vault`)>> and <<#tag>> ok', false)
  assertInert(macros.html)
  expect(syntaxTokens(macros.html)).toEqual(['<<user>>', '<<agent(`vault`)>>', '<<#tag>>'])
  expect(macros.html).not.toContain('lc-html')
  expect(macros.html).not.toContain('lc-code')

  // Hostile markup tokens stay strictly inert
  const hostile = renderLastChangeHtml(
    ['#t<script>1</script>', '<!-- <img src=x onerror=1> -->', '```<script>2</script>', '```'].join('\n'),
    ['[bad](javascript:alert(1))', '\\<<alert(2)>>', '<<alert(3)>>', '#_x"onclick="alert(4)'].join('\n')
  )
  assertInert(hostile)
  expect(syntaxTokens(hostile)).toEqual([
    '#t',
    '<!-- <img src=x onerror=1> -->',
    '```<script>2</script>',
    '```',
    '(javascript:alert(1))',
    '<<alert(2)>>',
    '<<alert(3)>>',
    '#_x',
  ])
})

test('fence classification uses pre-scanned kind, keeps 4-space lines as prose, and preserves delimiter whitespace', () => {
  const syntaxTokens = (html: string) =>
    [...html.matchAll(/<span class="lc-syntax">([\s\S]*?)<\/span>/g)].map(m => decodeNumericRefs(m[1]))

  // Four leading spaces before ~~~js is NOT a fence: no lc-syntax, next line stays prose
  const fourSpacePrepared = lc.prepareLastChangeDiff(
    ['    ~~~js', '**before**', '    ~~~'].join('\n'),
    ['    ~~~js', '**after**', '    ~~~'].join('\n'),
    5
  )
  expect(fourSpacePrepared.beforeFence).toEqual(['none', 'none', 'none'])
  expect(fourSpacePrepared.afterFence).toEqual(['none', 'none', 'none'])
  const fourSpaceHtml = renderLastChangeHtml(
    ['    ~~~js', '**before**', '    ~~~'].join('\n'),
    ['    ~~~js', '**after**', '    ~~~'].join('\n'),
    { context: 5 }
  )
  expect(syntaxTokens(fourSpaceHtml)).toEqual([])
  expect(fourSpaceHtml).not.toContain('lc-code-line')
  expect(fourSpaceHtml).toContain('<strong>after</strong>')

  // Real delimiter changing from 2 to 3 leading spaces preserves its exact whitespace in both rows
  const indentChangePrepared = lc.prepareLastChangeDiff(
    ['  ~~~js', 'const x = 1', '  ~~~'].join('\n'),
    ['   ~~~js', 'const x = 1', '   ~~~'].join('\n'),
    5
  )
  expect(indentChangePrepared.beforeFence).toEqual(['fence', 'code', 'fence'])
  expect(indentChangePrepared.afterFence).toEqual(['fence', 'code', 'fence'])
  const indentChangeHtml = renderLastChangeHtml(
    ['  ~~~js', 'const x = 1', '  ~~~'].join('\n'),
    ['   ~~~js', 'const x = 1', '   ~~~'].join('\n'),
    { context: 5 }
  )
  expect(syntaxTokens(indentChangeHtml)).toEqual(['  ~~~js', '   ~~~js', '  ~~~', '   ~~~'])
  expect(indentChangeHtml).toContain(
    '<div class="lc-line lc-removed" style="--lc-indent:0"><span class="lc-sr">Removed: </span><span class="lc-text"><span class="lc-syntax">  &#126;&#126;&#126;js</span></span></div>'
  )
  expect(indentChangeHtml).toContain(
    '<div class="lc-line lc-added" style="--lc-indent:0"><span class="lc-sr">Added: </span><span class="lc-text"><span class="lc-syntax">   &#126;&#126;&#126;js</span></span></div>'
  )
})

test('markup inline rules stay linear on long lines of tags, unclosed brackets, links, comments, and fences (10k, 30k, 100k)', () => {
  renderInertLine('#tag [a](https://x.test) <<m>> <!-- c -->', false)
  const measure = (...lines: string[]) => measureMin(...lines.map(line => () => renderInertLine(line, false)))

  const checkLinear = (label: string, s10k: string, s30k: string, s100k: string, expectedMatches100k: number) => {
    const [m10, m30, m100] = measure(s10k, s30k, s100k)
    expect(m100.out.html.match(/class="lc-syntax"/g)?.length ?? 0, `${label}: match count`).toBe(expectedMatches100k)
    expect(
      m100.ms,
      `${label} 100k took ${m100.ms.toFixed(1)}ms (10k=${m10.ms.toFixed(1)}ms, 30k=${m30.ms.toFixed(1)}ms)`
    ).toBeLessThan(400)
    expect(m100.ms / Math.max(m10.ms, 1), `${label} scaling stays near linear`).toBeLessThan(25)
  }

  checkLinear('tags', '#tag '.repeat(2_000), '#tag '.repeat(6_000), '#tag '.repeat(20_000), 20_000)
  checkLinear('nested tags', '#a/b/c '.repeat(1_428), '#a/b/c '.repeat(4_285), '#a/b/c '.repeat(14_285), 14_285)
  checkLinear('unclosed [', '['.repeat(10_000), '['.repeat(30_000), '['.repeat(100_000), 0)
  checkLinear(
    'unclosed [ + tag',
    '[text '.repeat(1_666) + '#tag',
    '[text '.repeat(5_000) + '#tag',
    '[text '.repeat(16_666) + '#tag',
    1
  )
  checkLinear(
    'links',
    '[go](https://x.test) '.repeat(476),
    '[go](https://x.test) '.repeat(1_428),
    '[go](https://x.test) '.repeat(4_761),
    4_761
  )
  checkLinear(
    'bare urls',
    'https://example.test/a '.repeat(434),
    'https://example.test/a '.repeat(1_304),
    'https://example.test/a '.repeat(4_347),
    4_347
  )
  checkLinear(
    'html comment line',
    '<!-- ' + 'x'.repeat(10_000) + ' -->',
    '<!-- ' + 'x'.repeat(30_000) + ' -->',
    '<!-- ' + 'x'.repeat(100_000) + ' -->',
    1
  )
  // Bounded regression check for fence scanning + rendering (smallest of TIMING_SAMPLES calls),
  // including the U+2028 line-separator inputs that triggered quadratic backtracking in a second fence regex.
  const fourSpaceTildes = '    ' + '~'.repeat(16_000) + '\u2028tail'
  const fourSpaceMs = measureMin(() => renderLastChangeHtml('before', fourSpaceTildes))[0].ms
  expect(
    fourSpaceMs,
    `4-space 16k tildes + U+2028 took ${fourSpaceMs.toFixed(2)}ms (expected bounded < 25ms)`
  ).toBeLessThan(25)
  expect(renderLastChangeHtml('before', fourSpaceTildes)).not.toContain('lc-syntax')

  const openTildes = '~'.repeat(16_000) + '\u2028tail'
  const openTildesMs = measureMin(() => renderLastChangeHtml('before', openTildes + '\ncode\n' + '~'.repeat(16_000)))[0].ms
  expect(
    openTildesMs,
    `0-space 16k tildes + U+2028 fence took ${openTildesMs.toFixed(2)}ms (expected bounded < 25ms)`
  ).toBeLessThan(25)

  const badClose = '~~~\n' + '~'.repeat(16_000) + 'x\n~~~'
  const badCloseMs = measureMin(() => renderLastChangeHtml('before', badClose))[0].ms
  expect(
    badCloseMs,
    `non-closing 16k tildes inside fence took ${badCloseMs.toFixed(2)}ms (expected bounded < 25ms)`
  ).toBeLessThan(25)
})

test('banner header keeps fallback item name tag for hidden/removed-label items while comparison, loading, message, and transitions keep it', async () => {
  const label = { text: '#Parent/Note', unique: true, selected: 'primary' as const }
  const historyUrl = 'https://github.com/owner/repo/commits/master/items/s1.md'

  // Direct banner renders include fallback <mark> when label is supplied (Item.svelte suppresses it
  // only when the mounted normal body visibly renders a matching mark.label)
  for (const status of [lc.NEW_ITEM_STATUS, lc.NO_RECENT_CHANGE_STATUS]) {
    const banner = lc.renderLastChangeHeaderHtml({ status, historyUrl, label })
    expect(decodeNumericRefs(banner), `banner (${status}) carries fallback name tag`).toContain(
      '<mark class="label unique selected" title="#Parent/Note">Parent/Note</mark>'
    )
    expect(banner).toContain('class="lc-title">Last change<')
    expect(banner).toContain(`class="lc-when">${status}<`)
    expect(banner).toContain('class="lc-github"')
    expect(banner).toContain('class="lc-close"')
    // Without a label, no mark is emitted
    expect(lc.renderLastChangeHeaderHtml({ status, historyUrl })).not.toContain('<mark')
  }

  // Comparison, loading frame, and error message all keep the item's name tag
  const diffHtml = renderLastChangeHtml('old', 'new', { label, historyUrl })
  expect(decodeNumericRefs(diffHtml)).toContain('<mark class="label unique selected" title="#Parent/Note">Parent/Note</mark>')
  const loadHtml = renderLastChangeMessageHtml('Loading last change...', { label, historyUrl })
  expect(decodeNumericRefs(loadHtml)).toContain('<mark class="label unique selected" title="#Parent/Note">Parent/Note</mark>')
  const errHtml = renderLastChangeMessageHtml('Could not load last change.', { isError: true, label, historyUrl })
  expect(decodeNumericRefs(errHtml)).toContain('<mark class="label unique selected" title="#Parent/Note">Parent/Note</mark>')

  // Controller transitions:
  // 1. Cold open -> Loading (name tag) -> banner (fallback name tag kept)
  // 2. Label selection update while banner shows keeps mounted banner without re-emitting HTML (Item.svelte owns live updates)
  // 3. Same-text refresh on banner -> stays banner while read runs -> diff arrives with updated label classes
  // 4. Reverse transition diff -> refresh in flight keeps diff -> bounded banner arrives with fallback mark
  let gate = deferred<PreviousCopy | null>()
  let reads = 0
  const published: Array<LastChangeView | null> = []
  const live = {
    id: 'it1',
    savedId: 's1',
    text: '#Parent/Note\nv1',
    label: {
      text: '#Parent/Note',
      unique: true,
      selected: 'primary' as 'primary' | 'secondary' | null,
    },
  }
  const ctrl = createLastChangeController({
    canShow: () => true,
    resolveItem: id => (id === live.id ? { ...live, label: { ...live.label } } : null),
    findPrevious: () => {
      reads++
      return gate.promise
    },
    onChange: v => published.push(v),
  })

  // 1. Cold open: Loading replaces item drawing, so header carries name tag
  expect(ctrl.show('it1', { history_url: historyUrl })).toBe(true)
  expect(ctrl.current()!.showNormal).toBe(false)
  expect(decodeNumericRefs(ctrl.current()!.html)).toContain('<mark class="label unique selected" title="#Parent/Note">Parent/Note</mark>')

  // Settles on `new item` banner: showNormal flips true and banner keeps fallback name tag
  gate.resolve({ text: null, exhausted: true })
  await expect.poll(() => published.length).toBe(2)
  expect(ctrl.current()!.showNormal).toBe(true)
  expect(decodeNumericRefs(ctrl.current()!.html)).toContain('<mark class="label unique selected" title="#Parent/Note">Parent/Note</mark>')
  expect(ctrl.current()!.html).toContain('class="lc-when">new item<')

  // 2. Label highlight change on banner does not re-emit HTML (Item.svelte updates live classes
  // in place without remounting the banner), while updating target.label for the next render
  live.label.selected = 'secondary'
  expect(ctrl.show('it1', { history_url: historyUrl })).toBe(true)
  expect(reads).toBe(1)
  expect(published.length).toBe(2)
  expect(ctrl.current()!.showNormal).toBe(true)

  // 3. Same-text history refresh while showing banner: keeps banner while read runs
  gate = deferred<PreviousCopy | null>()
  ctrl.onHistoryStored('it1', 's1')
  expect(published.length).toBe(2)
  expect(ctrl.current()!.showNormal).toBe(true)

  // Comparison arrives: flips atomically to diff with updated header name tag
  gate.resolve({ text: '#Parent/Note\nv0', storedAt: 1000, approximate: false })
  await expect.poll(() => published.length).toBe(3)
  expect(ctrl.current()!.showNormal).toBe(false)
  expect(decodeNumericRefs(ctrl.current()!.html)).toContain(
    '<mark class="label unique secondary-selected" title="#Parent/Note">Parent/Note</mark>'
  )

  // 4. Reverse transition (diff -> banner): keeps diff while read runs, then settles on bounded banner with fallback mark
  gate = deferred<PreviousCopy | null>()
  ctrl.onHistoryStored('it1', 's1')
  expect(published.length).toBe(3)
  expect(ctrl.current()!.showNormal).toBe(false)

  gate.resolve({ text: null, exhausted: false })
  await expect.poll(() => published.length).toBe(4)
  expect(ctrl.current()!.showNormal).toBe(true)
  expect(decodeNumericRefs(ctrl.current()!.html)).toContain(
    '<mark class="label unique secondary-selected" title="#Parent/Note">Parent/Note</mark>'
  )
  expect(ctrl.current()!.html).toContain('class="lc-when">no change in recent copies<')
})

test('double-bracket links style brackets, address, and bar as lc-syntax while keeping text prose, tags active, code untouched, and markup inert', () => {
  const syntaxTokens = (html: string) =>
    [...html.matchAll(/<span class="lc-syntax">([\s\S]*?)<\/span>/g)].map(m => decodeNumericRefs(m[1]))
  const assertInert = (html: string) => {
    expect(html).not.toContain('<a ')
    expect(html).not.toContain('<mark')
    expect(html).not.toContain('<img')
    expect(html).not.toContain('<script')
    expect(html).not.toMatch(/\son[a-z]+\s*=/i)
  }

  const pathLink = renderInertLine('Read [[docs/mind_page|mind page guide]] now.', false)
  assertInert(pathLink.html)
  expect(syntaxTokens(pathLink.html)).toEqual(['[[docs/mind_page|', ']]'])
  expect(decodeNumericRefs(stripTags(pathLink.html))).toBe('Read [[docs/mind_page|mind page guide]] now.')
  expect(decodeNumericRefs(pathLink.html)).toContain('</span>mind page guide<span class="lc-syntax">]]</span>')

  // URL inside [[url|text]] must not let GFM autolink swallow |text
  const urlLink = renderInertLine('See [[https://example.test/a?x=1&y=2|old notes]] today.', false)
  assertInert(urlLink.html)
  expect(syntaxTokens(urlLink.html)).toEqual(['[[https://example.test/a?x=1&y=2|', ']]'])
  expect(decodeNumericRefs(stripTags(urlLink.html))).toBe('See [[https://example.test/a?x=1&y=2|old notes]] today.')
  expect(decodeNumericRefs(urlLink.html)).toContain('</span>old notes<span class="lc-syntax">]]</span>')

  // Bare [[address]] is all lc-syntax
  const bare = renderInertLine('Open [[docs/worktree_pipeline]] and [[docs/page#diff]].', false)
  assertInert(bare.html)
  expect(syntaxTokens(bare.html)).toEqual(['[[docs/worktree_pipeline]]', '[[docs/page#diff]]'])
  expect(decodeNumericRefs(stripTags(bare.html))).toBe('Open [[docs/worktree_pipeline]] and [[docs/page#diff]].')

  // Tags inside the text part (both immediately after | and mid-text) stay tags; non-boundary stays prose
  const withTags = renderInertLine('[[docs/a|#lead and #mid/sub, not#tag, (#paren)]]', false)
  assertInert(withTags.html)
  expect(syntaxTokens(withTags.html)).toEqual(['[[docs/a|', '#lead', '#mid/sub', '#paren', ']]'])
  expect(decodeNumericRefs(stripTags(withTags.html))).toBe('[[docs/a|#lead and #mid/sub, not#tag, (#paren)]]')

  // Formatting, inline code, macros, and extra pipe inside text part
  const rich = renderInertLine('[[docs/a|see **bold**, `code`, <<m>>, and x | y]]', false)
  assertInert(rich.html)
  expect(syntaxTokens(rich.html)).toEqual(['[[docs/a|', '<<m>>', ']]'])
  expect(decodeNumericRefs(rich.html)).toContain('<strong>bold</strong>')
  expect(decodeNumericRefs(rich.html)).toContain('<code class="lc-code">code</code>')
  expect(decodeNumericRefs(stripTags(rich.html))).toBe('[[docs/a|see bold, code, <<m>>, and x | y]]')

  // Tag boundary after closing ]]
  const after = renderInertLine('[[docs/a]]#notatag [[docs/a]] #isatag', false)
  assertInert(after.html)
  expect(syntaxTokens(after.html)).toEqual(['[[docs/a]]', '[[docs/a]]', '#isatag'])

  // Inline code and fenced code lines remain unchanged with zero lc-syntax
  const inCode = renderInertLine('`[[https://example.test|in code]]` and `[[docs/a]]`', false)
  assertInert(inCode.html)
  expect(syntaxTokens(inCode.html)).toEqual([])
  expect(decodeNumericRefs(inCode.html)).toContain('<code class="lc-code">[[https://example.test|in code]]</code>')

  const fenceCode = renderInertLine('[[docs/a|in fence]]', 'code')
  assertInert(fenceCode.html)
  expect(syntaxTokens(fenceCode.html)).toEqual([])
  expect(decodeNumericRefs(fenceCode.html)).toBe('<code class="lc-code-line">[[docs/a|in fence]]</code>')

  // Empty/malformed, escaped, unclosed prefix, triple brackets, and hostile content
  const malformed = renderInertLine('[[]] [[|nope]] [[nope|]] \\[[docs/a|esc]]', false)
  assertInert(malformed.html)
  expect(syntaxTokens(malformed.html)).toEqual([])

  const nested = renderInertLine('[[a[[b|ok]] and [[[docs/a]]]', false)
  assertInert(nested.html)
  expect(syntaxTokens(nested.html)).toEqual(['[[b|', ']]', '[[docs/a]]'])

  const hostile = renderInertLine('[[a<script>alert(1)</script>|x<img src=x onerror=alert(1)><a href="https://evil.test">y</a>]]', false)
  assertInert(hostile.html)
  expect(syntaxTokens(hostile.html)).toEqual(['[[a<script>alert(1)</script>|', ']]'])
})

test('markdown links with bracketed labels take precedence over double-bracket links while true double-bracket forms stay unchanged', () => {
  const syntaxTokens = (html: string) =>
    [...html.matchAll(/<span class="lc-syntax">([\s\S]*?)<\/span>/g)].map(m => decodeNumericRefs(m[1]))
  const assertInert = (html: string) => {
    expect(html).not.toContain('<a ')
    expect(html).not.toContain('<mark')
    expect(html).not.toMatch(/\son[a-z]+\s*=/i)
  }

  const twoLinks = renderInertLine('[[PDF] guide](/guide) and **read** [section [2]](/section)', false)
  assertInert(twoLinks.html)
  expect(syntaxTokens(twoLinks.html)).toEqual(['(/guide)', '(/section)'])
  expect(twoLinks.html).toContain('<strong>read</strong>')
  expect(decodeNumericRefs(stripTags(twoLinks.html))).toBe('[PDF] guide (/guide) and read section [2] (/section)')

  const withCode = renderInertLine('[[PDF] guide](/guide) shows `arr[i[j]]`', false)
  assertInert(withCode.html)
  expect(syntaxTokens(withCode.html)).toEqual(['(/guide)'])
  expect(decodeNumericRefs(withCode.html)).toContain('<code class="lc-code">arr[i[j]]</code>')

  const formatted = renderInertLine('[[**api**]](/guide "API")', false)
  assertInert(formatted.html)
  expect(syntaxTokens(formatted.html)).toEqual(['(/guide)'])
  expect(decodeNumericRefs(formatted.html)).toContain('[<strong>api</strong>]')

  const trueWiki = renderInertLine('[[docs/a|label #tag]] and [[docs/b]]', false)
  assertInert(trueWiki.html)
  expect(syntaxTokens(trueWiki.html)).toEqual(['[[docs/a|', '#tag', ']]', '[[docs/b]]'])
})

test('double-bracket inline rule stays linear on long lines of links and unclosed opening brackets (10k, 30k, 100k)', () => {
  renderInertLine('[[https://example.test/p|text]] [[docs/a]] [[', false)
  const measure = (...lines: string[]) => measureMin(...lines.map(line => () => renderInertLine(line, false)))
  const checkLinear = (label: string, s10k: string, s30k: string, s100k: string, spans30k: number, spans100k: number) => {
    const [m10, m30, m100] = measure(s10k, s30k, s100k)
    expect(m30.out.html.match(/class="lc-syntax"/g)?.length ?? 0, `${label}: 30k lc-syntax count`).toBe(spans30k)
    expect(m100.out.html.match(/class="lc-syntax"/g)?.length ?? 0, `${label}: 100k lc-syntax count`).toBe(spans100k)
    expect(m30.ms, `${label} 30k=${m30.ms.toFixed(1)}ms (10k=${m10.ms.toFixed(1)}ms)`).toBeLessThan(200)
    expect(m100.ms, `${label} 100k=${m100.ms.toFixed(1)}ms (30k=${m30.ms.toFixed(1)}ms)`).toBeLessThan(400)
    expect(m30.ms / Math.max(m10.ms, 1), `${label} 30k/10k scaling`).toBeLessThan(12)
    expect(m100.ms / Math.max(m10.ms, 1), `${label} 100k/10k scaling`).toBeLessThan(25)
  }

  checkLinear('labelled url wikilinks', '[[https://example.test/p|text]] '.repeat(312), '[[https://example.test/p|text]] '.repeat(937), '[[https://example.test/p|text]] '.repeat(3_125), 1_874, 6_250)
  checkLinear('labelled path wikilinks', '[[docs/mind_page|mind page]] '.repeat(344), '[[docs/mind_page|mind page]] '.repeat(1_034), '[[docs/mind_page|mind page]] '.repeat(3_448), 2_068, 6_896)
  checkLinear('bare wikilinks', '[[docs/mind_page]] '.repeat(526), '[[docs/mind_page]] '.repeat(1_578), '[[docs/mind_page]] '.repeat(5_263), 1_578, 5_263)
  checkLinear('unclosed [[', '[['.repeat(5_000), '[['.repeat(15_000), '[['.repeat(50_000), 0, 0)
  checkLinear('unclosed [[ + words', '[[word '.repeat(1_428), '[[word '.repeat(4_285), '[[word '.repeat(14_285), 0, 0)
  checkLinear('unclosed [[ + trailing ]]', '[[a'.repeat(3_333) + ']]', '[[a'.repeat(10_000) + ']]', '[[a'.repeat(33_333) + ']]', 1, 1)
})

test('close keeps remembered comparison: reopening draws at once with no loading frame and starts one background read', async () => {
  const flush = () => new Promise<void>(r => setTimeout(r, 0))
  const reads: Array<{ savedId: string; background: boolean; gate: ReturnType<typeof deferred<PreviousCopy | null>> }> = []
  const published: Array<LastChangeView | null> = []
  const ctrl = createLastChangeController({
    canShow: () => true,
    resolveItem: id => (id === 'a' ? { id: 'a', savedId: 'sa', text: 'A2' } : null),
    findPrevious: (savedId, _text, _cancelled, options) => {
      const gate = deferred<PreviousCopy | null>()
      reads.push({ savedId, background: !!options?.background, gate })
      return gate.promise
    },
    onChange: v => published.push(v),
  })

  expect(ctrl.show('a')).toBe(true)
  expect(reads.length).toBe(1)
  expect(reads[0].background).toBe(false)
  reads[0].gate.resolve({ text: 'A1', storedAt: 1000, approximate: false })
  await flush()
  expect(ctrl.current()!.html).toContain('A1')

  ctrl.close()
  expect(ctrl.current()).toBeNull()

  const pubBefore = published.length
  expect(ctrl.show('a')).toBe(true)
  expect(published.length, 'draws remembered comparison synchronously in one publish').toBe(pubBefore + 1)
  expect(decodeNumericRefs(ctrl.current()!.html)).not.toContain('Loading')
  expect(ctrl.current()!.html).toContain('A1')
  expect(reads.length, 'starts exactly one background re-read').toBe(2)
  expect(reads[1].background).toBe(true)

  reads[1].gate.resolve({ text: 'A1', storedAt: 1000, approximate: false })
  await flush()
  expect(reads.length).toBe(2)
})

test('unchanged background re-read after close causes no second draw, keeps opened fold, and avoids re-reads in present sitting', async () => {
  const flush = () => new Promise<void>(r => setTimeout(r, 0))
  const before = ['h1', 'k1', 'k2', 'f1', 'f2', 'f3', 'f4', 'k3', 'k4', 'old'].join('\n')
  const after = ['h1', 'k1', 'k2', 'f1', 'f2', 'f3', 'f4', 'k3', 'k4', 'new'].join('\n')
  const items = new Map([
    ['a', { id: 'a', savedId: 'sa', text: after }],
    ['b', { id: 'b', savedId: 'sb', text: 'B2' }],
  ])
  const gates: Array<{ savedId: string; gate: ReturnType<typeof deferred<PreviousCopy | null>> }> = []
  const published: Array<LastChangeView | null> = []
  const ctrl = createLastChangeController({
    canShow: () => true,
    resolveItem: id => items.get(id) ?? null,
    findPrevious: savedId => {
      const gate = deferred<PreviousCopy | null>()
      gates.push({ savedId, gate })
      return gate.promise
    },
    onChange: v => published.push(v),
  })

  expect(ctrl.show('a')).toBe(true)
  gates[0].gate.resolve({ text: before, storedAt: 1000, approximate: false })
  await flush()
  ctrl.close()

  expect(ctrl.show('a')).toBe(true)
  expect(gates.length).toBe(2)
  expect(ctrl.toggleFold(0)).toBe(true)
  expect(ctrl.current()!.html).toContain('aria-expanded="true"')
  expect(ctrl.current()!.html).toContain('f2')
  const pubAfterFold = published.length

  // Same result settles: zero extra publish and fold remains open
  gates[1].gate.resolve({ text: before, storedAt: 1000, approximate: false })
  await flush()
  expect(published.length, 'equal re-read triggers no second draw').toBe(pubAfterFold)
  expect(ctrl.current()!.html).toContain('aria-expanded="true"')
  expect(ctrl.current()!.html).toContain('f2')

  // Switching to B and back to A in the same sitting starts no read for A
  expect(ctrl.show('b')).toBe(true)
  gates[2].gate.resolve({ text: 'B1', storedAt: 1000, approximate: false })
  await flush()
  const readsBeforeReturn = gates.length
  expect(ctrl.show('a')).toBe(true)
  expect(gates.length, 'present-sitting entry starts no read').toBe(readsBeforeReturn)
  expect(decodeNumericRefs(ctrl.current()!.html)).not.toContain('Loading')
})

test('differing background re-read after close causes one draw and replaces entry across text, time, status, and uncertainty', async () => {
  const flush = () => new Promise<void>(r => setTimeout(r, 0))
  const items = new Map([
    ['a', { id: 'a', savedId: 'sa', text: 'A2' }],
    ['b', { id: 'b', savedId: 'sb', text: 'B2' }],
  ])
  let pending: ReturnType<typeof deferred<PreviousCopy | null>> | null = null
  let readCount = 0
  const published: Array<LastChangeView | null> = []
  const ctrl = createLastChangeController({
    canShow: () => true,
    resolveItem: id => items.get(id) ?? null,
    findPrevious: () => {
      readCount++
      pending = deferred<PreviousCopy | null>()
      return pending.promise
    },
    onChange: v => published.push(v),
    locale: () => 'en-US',
  })

  const cases: Array<{ label: string; next: PreviousCopy; check: (v: LastChangeView) => void }> = [
    {
      label: 'beforeText',
      next: { text: 'A1-late', storedAt: 1000, approximate: false },
      check: v => expect(decodeNumericRefs(v.html)).toContain('A1-late'),
    },
    {
      label: 'storedAt',
      next: { text: 'A1-late', storedAt: 7_200_000, approximate: false },
      check: v => expect(v.html).toContain('since '),
    },
    {
      label: 'approximate on',
      next: { text: 'A1-late', storedAt: null, approximate: true },
      check: v => expect(decodeNumericRefs(v.html)).toContain(APPROXIMATE_NOTE),
    },
    {
      label: 'approximate off (storedAt still null)',
      next: { text: 'A1-late', storedAt: null, approximate: false },
      check: v => {
        expect(decodeNumericRefs(v.html)).not.toContain(APPROXIMATE_NOTE)
        expect(v.html).toContain('lc-when-unknown')
      },
    },
    {
      label: 'showNormal new item',
      next: { text: null, exhausted: true },
      check: v => {
        expect(v.showNormal).toBe(true)
        expect(v.html).toContain(lc.NEW_ITEM_STATUS)
      },
    },
    {
      label: 'status bounded vs exhausted',
      next: { text: null, exhausted: false },
      check: v => {
        expect(v.showNormal).toBe(true)
        expect(v.html).toContain(lc.NO_RECENT_CHANGE_STATUS)
      },
    },
  ]

  expect(ctrl.show('a')).toBe(true)
  pending!.resolve({ text: 'A1', storedAt: 1000, approximate: false })
  await flush()

  for (const c of cases) {
    ctrl.close()
    const prevPub = published.length
    expect(ctrl.show('a'), c.label).toBe(true)
    expect(published.length, `${c.label}: immediate remembered draw`).toBe(prevPub + 1)
    const htmlBefore = ctrl.current()!.html
    expect(decodeNumericRefs(htmlBefore), `${c.label}: shows remembered view, not Loading`).not.toContain('Loading')
    pending!.resolve(c.next)
    await flush()
    expect(published.length, `${c.label}: exactly one replacement draw`).toBe(prevPub + 2)
    expect(ctrl.current()!.html, `${c.label}: html updated`).not.toBe(htmlBefore)
    c.check(ctrl.current()!)

    // Cache entry was replaced: switching to B and back in same sitting yields updated entry with 0 reads
    expect(ctrl.show('b')).toBe(true)
    pending!.resolve({ text: 'B1', storedAt: 1000, approximate: false })
    await flush()
    const countBeforeBack = readCount
    expect(ctrl.show('a')).toBe(true)
    expect(readCount, `${c.label}: replaced entry is fresh in sitting`).toBe(countBeforeBack)
    c.check(ctrl.current()!)
  }
})

test('failed background re-read after close leaves remembered comparison and opened fold standing', async () => {
  const flush = () => new Promise<void>(r => setTimeout(r, 0))
  const before = ['h', 'k1', 'k2', 'f1', 'f2', 'f3', 'k3', 'k4', 'old'].join('\n')
  const after = ['h', 'k1', 'k2', 'f1', 'f2', 'f3', 'k3', 'k4', 'new'].join('\n')
  const errors: unknown[] = []
  const published: Array<LastChangeView | null> = []
  let pending: ReturnType<typeof deferred<PreviousCopy | null>> | null = null
  const ctrl = createLastChangeController({
    canShow: () => true,
    resolveItem: id => (id === 'a' ? { id: 'a', savedId: 'sa', text: after } : null),
    findPrevious: () => {
      pending = deferred<PreviousCopy | null>()
      return pending.promise
    },
    onChange: v => published.push(v),
    onError: e => errors.push(e),
  })

  expect(ctrl.show('a')).toBe(true)
  pending!.resolve({ text: before, storedAt: 1000, approximate: false })
  await flush()

  ctrl.close()
  expect(ctrl.show('a')).toBe(true)
  expect(ctrl.toggleFold(0)).toBe(true)
  const pubBeforeErr = published.length

  pending!.reject(new Error('offline'))
  await flush()
  expect(errors.length).toBe(1)
  expect(published.length, 'failed re-read triggers no error redraw').toBe(pubBeforeErr)
  expect(ctrl.current()!.html).not.toContain('Could not load')
  expect(ctrl.current()!.html).toContain('old')
  expect(ctrl.current()!.html).toContain('aria-expanded="true"')
})

test('row switch to an earlier-sitting entry draws at once and revalidates, while present-sitting entry starts no read', async () => {
  const flush = () => new Promise<void>(r => setTimeout(r, 0))
  const items = new Map([
    ['a', { id: 'a', savedId: 'sa', text: 'A2' }],
    ['b', { id: 'b', savedId: 'sb', text: 'B2' }],
  ])
  const reads: Array<{ savedId: string; background: boolean; gate: ReturnType<typeof deferred<PreviousCopy | null>> }> = []
  const published: Array<LastChangeView | null> = []
  const ctrl = createLastChangeController({
    canShow: () => true,
    resolveItem: id => items.get(id) ?? null,
    findPrevious: (savedId, _text, _cancelled, options) => {
      const gate = deferred<PreviousCopy | null>()
      reads.push({ savedId, background: !!options?.background, gate })
      return gate.promise
    },
    onChange: v => published.push(v),
  })

  // Warm both A and B in sitting 0
  expect(ctrl.show('a')).toBe(true)
  reads[0].gate.resolve({ text: 'A1', storedAt: 1000, approximate: false })
  await flush()
  expect(ctrl.show('b')).toBe(true)
  reads[1].gate.resolve({ text: 'B1', storedAt: 2000, approximate: false })
  await flush()

  // Close begins sitting 1; reopen A and finish its re-read
  ctrl.close()
  expect(ctrl.show('a')).toBe(true)
  reads[2].gate.resolve({ text: 'A1', storedAt: 1000, approximate: false })
  await flush()

  // Switch to B (still from sitting 0): instant draw, no Loading, 1 background re-read
  const pubBeforeB = published.length
  expect(ctrl.show('b')).toBe(true)
  expect(published.length).toBe(pubBeforeB + 1)
  expect(decodeNumericRefs(ctrl.current()!.html)).not.toContain('Loading')
  expect(ctrl.current()!.html).toContain('B1')
  expect(reads.length).toBe(4)
  expect(reads[3].savedId).toBe('sb')
  expect(reads[3].background).toBe(true)

  // B's re-read returns a fresher copy -> replaces in one draw
  reads[3].gate.resolve({ text: 'B1-fresh', storedAt: 2500, approximate: false })
  await flush()
  expect(published.length).toBe(pubBeforeB + 2)
  expect(decodeNumericRefs(ctrl.current()!.html)).toContain('B1-fresh')

  // Switch back to A (already refreshed in sitting 1): instant draw, ZERO reads
  expect(ctrl.show('a')).toBe(true)
  expect(reads.length).toBe(4)
  expect(ctrl.current()!.html).toContain('A1')
})

test('background queue re-reads earlier-sitting entries within cap 60, concurrency 2, and hidden guard, and close forgets failed bg reads', async () => {
  const flush = () => new Promise<void>(r => setTimeout(r, 0))
  const items = new Map<string, { id: string; savedId: string; text: string }>([
    ['fg', { id: 'fg', savedId: 'sfg', text: 'fg-v2' }],
  ])
  const ids: string[] = []
  for (let i = 0; i < 65; i++) {
    const id = `r${i}`
    ids.push(id)
    items.set(id, { id, savedId: `s${id}`, text: `v2-${i}` })
  }
  let hidden = false
  let activeBg = 0
  let maxActiveBg = 0
  let failRow0 = true
  const seenBg = new Map<string, number>()
  const pendingBg: Array<{ savedId: string; gate: ReturnType<typeof deferred<PreviousCopy | null>> }> = []
  const ctrl = createLastChangeController({
    canShow: () => true,
    isHidden: () => hidden,
    resolveItem: id => items.get(id) ?? null,
    findPrevious: (savedId, _text, _cancelled, options) => {
      if (savedId === 'sfg') return Promise.resolve({ text: 'fg-v1', storedAt: 1000, approximate: false })
      expect(options?.background).toBe(true)
      seenBg.set(savedId, (seenBg.get(savedId) ?? 0) + 1)
      if (savedId === 'sr0' && failRow0) return Promise.reject(new Error('transient'))
      activeBg++
      if (activeBg > maxActiveBg) maxActiveBg = activeBg
      const gate = deferred<PreviousCopy | null>()
      pendingBg.push({ savedId, gate })
      return gate.promise.finally(() => {
        activeBg--
      })
    },
    onChange: () => {},
  })

  // Sitting 0: warm all 60 capped rows (r0 fails once and is remembered as failed)
  expect(ctrl.show('fg')).toBe(true)
  await flush()
  ctrl.prefetch(ids)
  while (pendingBg.length > 0) {
    expect(maxActiveBg).toBeLessThanOrEqual(2)
    const next = pendingBg.shift()!
    next.gate.resolve({ text: `v1-${next.savedId}`, storedAt: 1000, approximate: false })
    await flush()
  }
  expect(seenBg.size).toBe(60)
  expect(seenBg.has('sr60')).toBe(false)
  expect(seenBg.get('sr0')).toBe(1)

  // Resubmitting in the same sitting does NOT re-read fresh rows or retry failed r0
  ctrl.prefetch(ids)
  await flush()
  expect(pendingBg.length).toBe(0)
  expect(seenBg.get('sr0')).toBe(1)

  // Close begins sitting 1 and forgets failedBg; keep page hidden first
  ctrl.close()
  failRow0 = false
  seenBg.clear()
  maxActiveBg = 0
  hidden = true
  expect(ctrl.show('fg')).toBe(true)
  expect(stripTags(decodeNumericRefs(ctrl.current()!.html)), 'reopened fg shows remembered view without Loading').toContain('fg-v1')
  expect(decodeNumericRefs(ctrl.current()!.html)).not.toContain('Loading')
  await flush()
  ctrl.prefetch(ids)
  expect(pendingBg.length, 'hidden page runs zero background re-reads').toBe(0)

  // Unhide: queue re-reads all 60 earlier-sitting entries (including previously failed r0) at concurrency <= 2
  hidden = false
  ctrl.onVisibilityChange()
  expect(pendingBg.length).toBe(2)
  while (pendingBg.length > 0) {
    expect(maxActiveBg).toBeLessThanOrEqual(2)
    const next = pendingBg.shift()!
    next.gate.resolve({ text: `v1b-${next.savedId}`, storedAt: 2000, approximate: false })
    await flush()
  }
  expect(seenBg.size).toBe(60)
  expect(seenBg.get('sr0'), 'close forgot failed background read for r0').toBe(1)
  expect(seenBg.has('sr60'), 'cap 60 still enforced').toBe(false)
  expect(maxActiveBg).toBe(2)
})

test('lost target without owner close keeps memory and revalidates on return, while canShow false, reset, and leaveAccount empty it', async () => {
  const flush = () => new Promise<void>(r => setTimeout(r, 0))
  let allowed = true
  const items = new Map<string, { id: string; savedId: string | null; text: string }>([
    ['a', { id: 'a', savedId: 'sa', text: 'A2' }],
    ['b', { id: 'b', savedId: 'sb', text: 'B2' }],
    ['u', { id: 'u', savedId: null, text: 'unsaved' }],
  ])
  const reads: Array<{ savedId: string; background: boolean; gate: ReturnType<typeof deferred<PreviousCopy | null>> }> = []
  const ctrl = createLastChangeController({
    canShow: () => allowed,
    resolveItem: id => items.get(id) ?? null,
    findPrevious: (savedId, _text, _cancelled, options) => {
      const gate = deferred<PreviousCopy | null>()
      reads.push({ savedId, background: !!options?.background, gate })
      return gate.promise
    },
    onChange: () => {},
  })

  // Warm A and B
  expect(ctrl.show('a')).toBe(true)
  reads[0].gate.resolve({ text: 'A1', storedAt: 1000, approximate: false })
  await flush()
  expect(ctrl.show('b')).toBe(true)
  reads[1].gate.resolve({ text: 'B1', storedAt: 1000, approximate: false })
  await flush()

  // Lost target via show(null) (e.g. Back to query with no target): clears view, keeps memory, starts new sitting
  expect(ctrl.show(null)).toBe(false)
  expect(ctrl.current()).toBeNull()
  expect(ctrl.show('a')).toBe(true)
  expect(decodeNumericRefs(ctrl.current()!.html)).not.toContain('Loading')
  expect(ctrl.current()!.html).toContain('A1')
  expect(reads.length).toBe(3)
  expect(reads[2].background).toBe(true)
  reads[2].gate.resolve({ text: 'A1', storedAt: 1000, approximate: false })
  await flush()

  // Lost target via unsaved item keeps memory too
  expect(ctrl.show('u')).toBe(false)
  expect(ctrl.show('a')).toBe(true)
  expect(decodeNumericRefs(ctrl.current()!.html)).not.toContain('Loading')
  expect(reads.length).toBe(4)
  reads[3].gate.resolve({ text: 'A1', storedAt: 1000, approximate: false })
  await flush()

  // Emptied target drops that item's own entry while keeping B's memory
  items.get('a')!.text = ''
  ctrl.onItemText('a', '', false)
  expect(ctrl.current()).toBeNull()
  expect(ctrl.show('b')).toBe(true)
  expect(decodeNumericRefs(ctrl.current()!.html)).not.toContain('Loading')
  expect(ctrl.current()!.html).toContain('B1')
  expect(reads.length).toBe(5)
  reads[4].gate.resolve({ text: 'B1', storedAt: 1000, approximate: false })
  await flush()

  // Remote emptied target drops that item while keeping B's memory
  items.get('a')!.text = 'A2'
  expect(ctrl.show('a')).toBe(true)
  reads[5].gate.resolve({ text: 'A1', storedAt: 1000, approximate: false })
  await flush()
  items.get('a')!.text = ''
  ctrl.onItemText('a', '', true)
  expect(ctrl.current()).toBeNull()
  expect(ctrl.show('b')).toBe(true)
  expect(decodeNumericRefs(ctrl.current()!.html)).not.toContain('Loading')
  expect(reads.length).toBe(7)
  reads[6].gate.resolve({ text: 'B1', storedAt: 1000, approximate: false })
  await flush()

  // Page that may not show the view empties memory (via show, onHistoryStored, prefetch, onVisibilityChange)
  allowed = false
  expect(ctrl.show('b')).toBe(false)
  allowed = true
  expect(ctrl.show('b')).toBe(true)
  expect(decodeNumericRefs(ctrl.current()!.html)).toContain('Loading last change...')
  expect(reads.length).toBe(8)
  expect(reads[7].background).toBe(false)
  reads[7].gate.resolve({ text: 'B1', storedAt: 1000, approximate: false })
  await flush()

  allowed = false
  ctrl.onHistoryStored('b', 'sb')
  allowed = true
  expect(ctrl.show('b')).toBe(true)
  expect(decodeNumericRefs(ctrl.current()!.html)).toContain('Loading last change...')
  expect(reads.length).toBe(9)
  reads[8].gate.resolve({ text: 'B1', storedAt: 1000, approximate: false })
  await flush()

  allowed = false
  ctrl.prefetch(['b'])
  allowed = true
  expect(ctrl.show('b')).toBe(true)
  expect(decodeNumericRefs(ctrl.current()!.html)).toContain('Loading last change...')
  expect(reads.length).toBe(10)
  reads[9].gate.resolve({ text: 'B1', storedAt: 1000, approximate: false })
  await flush()

  // reset() empties memory
  ctrl.reset()
  expect(ctrl.show('b')).toBe(true)
  expect(decodeNumericRefs(ctrl.current()!.html)).toContain('Loading last change...')
  expect(reads.length).toBe(11)
  reads[10].gate.resolve({ text: 'B1', storedAt: 1000, approximate: false })
  await flush()

  // leaveAccount() empties memory and permanently refuses future opens
  ctrl.leaveAccount()
  expect(ctrl.current()).toBeNull()
  expect(ctrl.show('b')).toBe(false)
  expect(reads.length).toBe(11)
})

test('superseded hidden-tab prefetch with deferred decryption does not overwrite newer cached comparison', async () => {
  const flush = () => new Promise<void>(r => setTimeout(r, 0))
  const items = new Map([
    ['a', { id: 'a', savedId: 'sa', text: 'A2' }],
    ['b', { id: 'b', savedId: 'sb', text: 'B2' }],
  ])
  const docsBySaved = new Map<string, FakeDoc[]>([
    ['sa', [{ id: 'a1', time: 1000, saved_at: 1000, text: 'A1-old' }]],
    ['sb', [{ id: 'b1', time: 1000, saved_at: 1000, text: 'B1' }]],
  ])
  let hidden = false
  let holdNextPrefetchDecrypt = false
  let heldDecrypt: ReturnType<typeof deferred<string | null>> | null = null
  let totalReads = 0

  const ctrl = createLastChangeController({
    canShow: () => true,
    isHidden: () => hidden,
    resolveItem: id => items.get(id) ?? null,
    findPrevious: (savedId, currentText, cancelled, options) => {
      totalReads++
      const base = makeCommonReader(docsBySaved.get(savedId) ?? [])
      const holdThis = savedId === 'sa' && !!options?.background && holdNextPrefetchDecrypt
      if (holdThis) holdNextPrefetchDecrypt = false
      return findPreviousCopy(currentText, {
        ...base.reader,
        cancelled,
        speculativeLegacy: !options?.background,
        decryptText: async entry => {
          if (holdThis) {
            heldDecrypt = deferred<string | null>()
            return heldDecrypt.promise
          }
          return base.reader.decryptText(entry)
        },
      })
    },
    onChange: () => {},
  })

  // Warm A and B, close, reopen B, and start prefetching A with decryption held on A1-old
  expect(ctrl.show('a')).toBe(true)
  await flush()
  expect(ctrl.show('b')).toBe(true)
  await flush()
  expect(totalReads).toBe(2)

  ctrl.close()
  expect(ctrl.show('b')).toBe(true)
  await flush()
  holdNextPrefetchDecrypt = true
  ctrl.prefetch(['a'])
  await flush()
  expect(heldDecrypt, 'prefetch decryption of A1-old is held').not.toBeNull()
  expect(totalReads).toBe(4)

  // Hide tab, land newer copy A1-new (item text unchanged), select A while hidden
  hidden = true
  docsBySaved.get('sa')!.push({ id: 'a2', time: 1500, saved_at: 1500, text: 'A1-new' })
  expect(ctrl.show('a')).toBe(true)
  await flush()
  expect(decodeNumericRefs(ctrl.current()!.html), 'replacement read shows A1-new').toContain('A1-new')
  expect(totalReads).toBe(5)

  // Unhide tab, release superseded A1-old decryption, then switch B -> A
  hidden = false
  heldDecrypt!.resolve('A1-old')
  await flush()
  expect(ctrl.show('b')).toBe(true)
  expect(ctrl.show('a')).toBe(true)
  expect(decodeNumericRefs(ctrl.current()!.html), 'superseded read did not overwrite A1-new').toContain('A1-new')
  expect(totalReads, 'B -> A uses fresh A1-new entry with zero extra reads').toBe(5)
})

const extractChgRaw = (html: string): string[] => {
  const out: string[] = []
  const openTag = '<span class="lc-chg">'
  let from = 0
  while (true) {
    const open = html.indexOf(openTag, from)
    if (open < 0) break
    let depth = 1
    let i = open + openTag.length
    while (depth > 0) {
      const no = html.indexOf('<span', i)
      const nc = html.indexOf('</span>', i)
      if (nc < 0) return [...out, 'UNBALANCED']
      if (no >= 0 && no < nc) {
        if (html[no + 5] === ' ' || html[no + 5] === '>') depth++
        i = no + 5
      } else if (--depth === 0) {
        out.push(html.slice(open + openTag.length, nc))
        from = nc + 7
      } else {
        i = nc + 7
      }
    }
  }
  return out
}

const extractChgSpans = (html: string) =>
  extractChgRaw(html).map(inner => decodeNumericRefs(inner.replace(/<[^>]+>/g, '')))

const lineHtml = (html: string, kind: 'removed' | 'added' | 'kept') =>
  [...html.matchAll(new RegExp(`<div class="lc-line lc-${kind}"[^>]*>.*?<\/div>`, 'g'))].map(m => m[0])

test('inline diff marks a fixed typo in one-against-one lines with matching leads', () => {
  const html = renderLastChangeHtml('- Fix teh typo here', '- Fix the typo here')
  const rem = lineHtml(html, 'removed')
  const add = lineHtml(html, 'added')
  expect(rem).toHaveLength(1)
  expect(add).toHaveLength(1)
  expect(extractChgSpans(rem[0])).toEqual(['eh'])
  expect(extractChgSpans(add[0])).toEqual(['he'])
  expect(extractChgRaw(rem[0])).toEqual(['eh'])
  expect(extractChgRaw(add[0])).toEqual(['he'])
  expect(rem[0]).toContain('<span class="lc-sr">Removed: </span>')
  expect(add[0]).toContain('<span class="lc-sr">Added: </span>')
  expect(html.match(/<span[^>]*lc-chg[^>]*>/g)).toEqual(['<span class="lc-chg">', '<span class="lc-chg">'])

  // Same-state task box, heading, quote, and ordered item
  for (const [before, after, wantRem, wantAdd] of [
    ['- [x] Ship teh build', '- [x] Ship the build', ['eh'], ['he']],
    ['## Release teh notes', '## Release the notes', ['eh'], ['he']],
    ['> Quote teh line', '> Quote the line', ['eh'], ['he']],
    ['1. Check teh step', '1. Check the step', ['eh'], ['he']],
    ['1. [ ] Check teh step', '1. [ ] Check the step', ['eh'], ['he']], // a numbered box is marker, not text
  ] as const) {
    const out = renderLastChangeHtml(before, after)
    expect(extractChgSpans(lineHtml(out, 'removed')[0]), before).toEqual([...wantRem])
    expect(extractChgSpans(lineHtml(out, 'added')[0]), after).toEqual([...wantAdd])
  }
})

test('inline diff marks only the non-empty side when words are added or removed', () => {
  const added = renderLastChangeHtml('- Review the draft', '- Review the draft before Friday')
  expect(extractChgSpans(lineHtml(added, 'removed')[0])).toEqual([])
  expect(extractChgSpans(lineHtml(added, 'added')[0])).toEqual([' before Friday'])

  const removed = renderLastChangeHtml('- Review the draft before Friday', '- Review the draft')
  expect(extractChgSpans(lineHtml(removed, 'removed')[0])).toEqual([' before Friday'])
  expect(extractChgSpans(lineHtml(removed, 'added')[0])).toEqual([])

  // After inline syntax token, and overlapping prefix/suffix on repeated characters
  const afterBold = renderLastChangeHtml('- See **bold**', '- See **bold** soon')
  expect(extractChgSpans(lineHtml(afterBold, 'removed')[0])).toEqual([])
  expect(extractChgSpans(lineHtml(afterBold, 'added')[0])).toEqual([' soon'])

  const rep = renderLastChangeHtml('- aaaa', '- aaaaa')
  expect(extractChgSpans(lineHtml(rep, 'removed')[0])).toEqual([])
  expect(extractChgSpans(lineHtml(rep, 'added')[0])).toEqual(['a'])
})

test('inline diff leaves non-qualifying pairs unmarked and byte-identical to renderInertLine', () => {
  const cases: Array<[string, string, string]> = [
    ['link address', '- See [docs](https://example.test/v1)', '- See [docs](https://example.test/v2)'],
    ['bare autolink', '- See https://example.test/v1 now', '- See https://example.test/v2 now'],
    ['angle autolink', '- See <https://example.test/v1> now', '- See <https://example.test/v2> now'],
    ['link brackets', '- See [docs](https://example.test) here', '- See docs (https://example.test) here'],
    ['bare wikilink', '- See [[docs/v1]] here', '- See [[docs/v2]] here'],
    ['wikilink address', '- See [[docs/v1|guide]] here', '- See [[docs/v2|guide]] here'],
    ['tag merge (empty stretch inside tag)', '- Check #tag foo', '- Check #tagfoo'],
    ['tag demotion by trailing hash', '- Check #tag', '- Check #tag#'],
    ['macro edit', '- Run <<old>> now', '- Run <<new>> now'],
    ['escaped macro edit', '- Run \\<<old>> now', '- Run \\<<new>> now'],
    ['inside entity', '- Keep a &amp; b', '- Keep a &lt; b'],
    ['across entity', '- Keep a &amp; b', '- Keep a and b'],
    ['space inside entity', '- Keep a &amp; b', '- Keep a & amp; b'],
    ['bold to italic stars', '- Keep **bold** word', '- Keep *bold* word'],
    ['space breaking italics', '- Keep *word* here', '- Keep * word* here'],
    ['escape token', '- Keep \\* here', '- Keep \\+ here'],
    ['plain into bold', '- Prefix one **two three** suffix', '- Prefix four **five three** suffix'],
    ['link label to outside', '- Long shared prefix check [old label](https://a.test) tail long shared suffix check', '- Long shared prefix check [old other](https://a.test) next long shared suffix check'],
    ['across two bold spans', '- Prefix **a b** and **c d** suffix', '- Prefix **a x** and **y d** suffix'],
    ['across two tags', '- Prefix #tag1 and #tag2 suffix', '- Prefix #tag3 and #tag4 suffix'],
    ['plain into tag', '- Prefix foo #atag suffix', '- Prefix bar #btag suffix'],
    ['shared suffix ending inside tag', '- Well this is the old part ok', '- Well this is the #changed part ok'],
    ['word turned into tag', '- Check foo soon', '- Check #foo soon'],
    ['space removed before tag', '- Check foo #bar now', '- Check foo#bar now'],
    ['space removed before bold tag', '- Keep **#tag** now', '- Keep**#tag** now'],
    ['double backtick code span', '- Run ``npm run v1`` now', '- Run ``npm run v2`` now'],
    ['padded single backtick code span', '- Run ` npm run v1 ` now', '- Run ` npm run v2 ` now'],
    ['padding added to code span', '- Run `a` now', '- Run ` a ` now'],
    ['entity inside cross-tag stretch', '- Long prefix check foo &amp; #tag bar long suffix check', '- Long prefix check baz long suffix check'],
    ['entity inside middle text token', '- Long prefix check **a** &amp; **b** long suffix check', '- Long prefix check plain long suffix check'],
    ['entity inside bold', '- Fix **a &amp; b** typo', '- Fix **a and b** typo'],
    ['image alt', '- See ![old pic](https://example.test/x.png) now', '- See ![new pic](https://example.test/x.png) now'],
    ['raw html attribute', '- Keep <span class="a">hi</span> now', '- Keep <span class="b">hi</span> now'],
    ['inline html comment', '- Keep <!-- old --> now', '- Keep <!-- new --> now'],
    ['escaped bracket in link label', '- See [a \\] old](https://example.test)', '- See [a \\] new](https://example.test)'],
    ['link title change', '- See [doc](https://example.test "v1") now', '- See [doc](https://example.test "v2") now'],
    ['space inside strong marker', '- Fix **bold** now', '- Fix * *bold** now'],
    ['bold to bold italic', '- Fix **bold** now', '- Fix ***bold*** now'],
    ['single to double tilde', '- Fix ~strike~ now', '- Fix ~~strike~~ now'],
    ['nested-span mark paired with entity', '- Prefix foo #tag bar suffix', '- Prefix baz &amp; qux suffix'],
    ['nested-span mark with demoted trailing tag', '- Prefix foo #tag #keep', '- Prefix baz #tag#keep'],
    ['different bullet marker', '- Fix teh typo', '* Fix the typo'],
    ['different indentation', '  - Fix teh typo', '    - Fix the typo'],
    ['tab vs spaces indent', '\t- Fix teh typo', '    - Fix the typo'],
    ['marker spacing changed', '- Fix teh typo', '-  Fix the typo'],
    ['different ordered number', '1. Fix teh typo', '2. Fix the typo'],
    ['different heading level', '## Fix teh typo', '### Fix the typo'],
    ['different quote depth', '> Fix teh typo', '>> Fix the typo'],
    ['bullet vs plain', '- Fix teh typo', 'Fix the typo'],
    ['different box state with edit', '- [ ] Fix teh typo', '- [x] Fix the typo'],
    ['numbered box, unrelated text', '1. [ ] Buy', '1. [ ] Run'],
    ['numbered box state with edit', '1. [ ] Fix long report today', '1. [x] Mix long report today'],
    ['comment line', '<!-- old note -->', '<!-- new note -->'],
    ['unrelated shared prefix', '- Render panel in modal dialog', '- Render change view in place with persistent toggle'],
    ['unrelated shared ends', '- Buy groceries today', '- Book dentist Monday'],
    ['single shared char insertion', '- a', '- apple pie recipe'],
  ]
  for (const [name, before, after] of cases) {
    const html = renderLastChangeHtml(before, after)
    expect(html, `${name}: no lc-chg`).not.toContain('lc-chg')
    const r = renderInertLine(before, 'none')
    const a = renderInertLine(after, 'none')
    expect(html, `${name}: removed unchanged`).toContain(
      `<div class="lc-line lc-removed" style="--lc-indent:${r.indent}"><span class="lc-sr">Removed: </span><span class="lc-text">${r.html}</span></div>`
    )
    expect(html, `${name}: added unchanged`).toContain(
      `<div class="lc-line lc-added" style="--lc-indent:${a.indent}"><span class="lc-sr">Added: </span><span class="lc-text">${a.html}</span></div>`
    )
  }

  // Two removed lines against one added (and 1 vs 2), with the similar pair adjacent
  const twoVsOne = renderLastChangeHtml('- Extra line\n- Fix teh typo', '- Fix the typo')
  expect(twoVsOne).not.toContain('lc-chg')
  const oneVsTwo = renderLastChangeHtml('- Fix teh typo', '- Fix the typo\n- Extra line')
  expect(oneVsTwo).not.toContain('lc-chg')

  // Fenced code line and fence line itself
  const code = renderLastChangeHtml('```js\nconst teh = 1\n```', '```js\nconst the = 1\n```')
  expect(code).not.toContain('lc-chg')
  const fence = renderLastChangeHtml('```js\nconst x = 1\n```', '```ts\nconst x = 1\n```')
  expect(fence).not.toContain('lc-chg')
})

test('inline diff marks the nine previously unmarked inline unit cases with exact HTML', () => {
  const cases: Array<[string, string, string, string, string, string, string]> = [
    ['link label', '- See [old guide](https://example.test)', '- See [new guide](https://example.test)', 'old', 'new', 'old', 'new'],
    ['wikilink label', '- See [[docs/p|old label]]', '- See [[docs/p|new label]]', 'old', 'new', 'old', 'new'],
    ['code span', '- Run `npm run v1` now', '- Run `npm run v2` now', '1', '2', '1', '2'],
    ['tag edit', '- Check #tag1 soon', '- Check #tag2 soon', '1', '2', '1', '2'],
    [
      'across unchanged tag',
      '- Prefix check foo #tag bar suffix check',
      '- Prefix check baz #tag qux suffix check',
      'foo #tag bar',
      'baz #tag qux',
      'foo <span class="lc-syntax">&#35;tag</span> bar',
      'baz <span class="lc-syntax">&#35;tag</span> qux',
    ],
    ['inside bold', '- Fix **teh** typo', '- Fix **the** typo', 'eh', 'he', 'eh', 'he'],
    ['inside italics', '- Fix *teh* typo', '- Fix *the* typo', 'eh', 'he', 'eh', 'he'],
    ['inside strike', '- Fix ~~teh~~ typo', '- Fix ~~the~~ typo', 'eh', 'he', 'eh', 'he'],
    ['across bold stars', '- Keep **bold** word', '- Keep bold word', 'bold', 'bold', '<strong>bold</strong>', 'bold'],
  ]
  for (const [name, before, after, textRem, textAdd, rawRem, rawAdd] of cases) {
    const html = renderLastChangeHtml(before, after)
    const rem = lineHtml(html, 'removed')[0]
    const add = lineHtml(html, 'added')[0]
    expect(extractChgSpans(rem), `${name}: rem text`).toEqual([textRem])
    expect(extractChgSpans(add), `${name}: add text`).toEqual([textAdd])
    expect(extractChgRaw(rem), `${name}: rem raw`).toEqual([rawRem])
    expect(extractChgRaw(add), `${name}: add raw`).toEqual([rawAdd])
  }
  expect(lineHtml(renderLastChangeHtml('- Run `npm run v1` now', '- Run `npm run v2` now'), 'added')[0]).toContain(
    '<code class="lc-code">npm run v<span class="lc-chg">2</span></code>'
  )
  expect(lineHtml(renderLastChangeHtml('- Check #tag1 soon', '- Check #tag2 soon'), 'added')[0]).toContain(
    '<span class="lc-syntax">&#35;tag<span class="lc-chg">2</span></span>'
  )
  expect(lineHtml(renderLastChangeHtml('- Fix **teh** typo', '- Fix **the** typo'), 'added')[0]).toContain(
    '<strong>t<span class="lc-chg">he</span></strong>'
  )
})

test('inline diff marks tags added at line edges, as a second tag, removed, and inside a phrase', () => {
  const cases: Array<[string, string, string, string[], string[], string[], string[]]> = [
    ['tag at end', '- Review draft', '- Review draft #urgent', [], [' #urgent'], [], [' <span class="lc-syntax">&#35;urgent</span>']],
    ['second tag', '- Check #one', '- Check #one #two', [], [' #two'], [], [' <span class="lc-syntax">&#35;two</span>']],
    ['tag at start', '- Review draft', '- #urgent Review draft', [], ['#urgent '], [], ['<span class="lc-syntax">&#35;urgent</span> ']],
    ['tag in middle', '- Review draft soon', '- Review #urgent draft soon', [], ['#urgent '], [], ['<span class="lc-syntax">&#35;urgent</span> ']],
    ['tag removed', '- Review draft #urgent', '- Review draft', [' #urgent'], [], [' <span class="lc-syntax">&#35;urgent</span>'], []],
    [
      'whole tag inside added phrase',
      '- Keep intro here keep end here',
      '- Keep intro here this is the #changed part keep end here',
      [],
      ['this is the #changed part '],
      [],
      ['this is the <span class="lc-syntax">&#35;changed</span> part '],
    ],
    [
      'whole tag inside replaced phrase',
      '- Keep intro here this is the original tail keep end here',
      '- Keep intro here this is the #changed part keep end here',
      ['original tail'],
      ['#changed part'],
      ['original tail'],
      ['<span class="lc-syntax">&#35;changed</span> part'],
    ],
  ]
  for (const [name, before, after, textRem, textAdd, rawRem, rawAdd] of cases) {
    const html = renderLastChangeHtml(before, after)
    const rem = lineHtml(html, 'removed')[0]
    const add = lineHtml(html, 'added')[0]
    expect(extractChgSpans(rem), `${name}: rem text`).toEqual(textRem)
    expect(extractChgSpans(add), `${name}: add text`).toEqual(textAdd)
    expect(extractChgRaw(rem), `${name}: rem raw`).toEqual(rawRem)
    expect(extractChgRaw(add), `${name}: add raw`).toEqual(rawAdd)
  }
})

test('inline diff marks stretches across whole units and exact single units', () => {
  const cross: Array<[string, string, string, string, string]> = [
    [
      'across whole link',
      '- Long prefix check before [doc](https://a.test) after long suffix check',
      '- Long prefix check one [doc](https://a.test) two long suffix check',
      'before doc <span class="lc-syntax">&#40;https&#58;&#47;&#47;a&#46;test&#41;</span> after',
      'one doc <span class="lc-syntax">&#40;https&#58;&#47;&#47;a&#46;test&#41;</span> two',
    ],
    [
      'across whole code span',
      '- Long prefix check before `cmd` after long suffix check',
      '- Long prefix check one `cmd` two long suffix check',
      'before <code class="lc-code">cmd</code> after',
      'one <code class="lc-code">cmd</code> two',
    ],
    [
      'across whole bold',
      '- Long prefix check before **mid** after long suffix check',
      '- Long prefix check one **mid** two long suffix check',
      'before <strong>mid</strong> after',
      'one <strong>mid</strong> two',
    ],
    ['single tag unit', '- Keep #old word', '- Keep plain word', '<span class="lc-syntax">&#35;old</span>', 'plain'],
    ['single code unit', '- Keep `code` word', '- Keep code word', '<code class="lc-code">code</code>', 'code'],
    [
      'single link unit',
      '- Prefix [doc](https://a.test) suffix now here ok',
      '- Prefix plain suffix now here ok',
      'doc <span class="lc-syntax">&#40;https&#58;&#47;&#47;a&#46;test&#41;</span>',
      'plain',
    ],
    [
      'single wikilink unit',
      '- Prefix [[docs/a|doc]] suffix',
      '- Prefix plain suffix',
      '<span class="lc-syntax">&#91;&#91;docs&#47;a&#124;</span>doc<span class="lc-syntax">&#93;&#93;</span>',
      'plain',
    ],
    ['single macro unit', '- Prefix <<mac>> suffix', '- Prefix plain suffix', '<span class="lc-syntax">&#60;&#60;mac&#62;&#62;</span>', 'plain'],
    [
      'single image unit',
      '- Long prefix check ![pic](https://a.test/x.png) long suffix check',
      '- Long prefix check plain long suffix check',
      '<span class="lc-img">&#91;image&#58; pic&#93;</span>',
      'plain',
    ],
  ]
  for (const [name, before, after, rawRem, rawAdd] of cross) {
    const html = renderLastChangeHtml(before, after)
    expect(extractChgRaw(lineHtml(html, 'removed')[0]), `${name}: rem`).toEqual([rawRem])
    expect(extractChgRaw(lineHtml(html, 'added')[0]), `${name}: add`).toEqual([rawAdd])
  }
})

test('inline diff marks edits inside bold, link labels, tags, code spans, and nested units', () => {
  const cases: Array<[string, string, string, string[], string[]]> = [
    ['typo in underscore bold', '- Fix __teh__ typo', '- Fix __the__ typo', ['eh'], ['he']],
    ['typo in underscore italic', '- Fix _teh_ typo', '- Fix _the_ typo', ['eh'], ['he']],
    ['typo in single-tilde strike', '- Fix ~teh~ typo', '- Fix ~the~ typo', ['eh'], ['he']],
    ['typo in link label', '- See [fix teh guide](https://example.test)', '- See [fix the guide](https://example.test)', ['eh'], ['he']],
    ['typo in tag', '- Check #tga soon', '- Check #tag soon', ['ga'], ['ag']],
    ['insert inside tag', '- Check #tg soon', '- Check #tag soon', [], ['a']],
    ['suffix inside tag', '- Check #tag soon', '- Check #tag/sub soon', [], ['/sub']],
    ['typo in code span', '- Run `npm rnu v1` now', '- Run `npm run v1` now', ['nu'], ['un']],
    ['insert inside code span', '- Run `npm v1` now', '- Run `npm run v1` now', [], ['run ']],
    ['tag added inside bold', '- Keep **bold text** here', '- Keep **bold #new text** here', [], ['#new ']],
    ['tag edited inside bold', '- Keep **#tag1 note** here', '- Keep **#tag2 note** here', ['1'], ['2']],
    ['bold typo inside link label', '- See [fix **teh** doc](https://a.test)', '- See [fix **the** doc](https://a.test)', ['eh'], ['he']],
    ['nested bold inside italic', '- Fix ***teh*** typo', '- Fix ***the*** typo', ['eh'], ['he']],
  ]
  for (const [name, before, after, wantRem, wantAdd] of cases) {
    const html = renderLastChangeHtml(before, after)
    expect(extractChgSpans(lineHtml(html, 'removed')[0]), `${name}: rem`).toEqual(wantRem)
    expect(extractChgSpans(lineHtml(html, 'added')[0]), `${name}: add`).toEqual(wantAdd)
  }
  const tagInBold = lineHtml(renderLastChangeHtml('- Keep **bold text** here', '- Keep **bold #new text** here'), 'added')[0]
  expect(tagInBold).toContain('<strong>bold <span class="lc-chg"><span class="lc-syntax">&#35;new</span> </span>text</strong>')
})

test('inline diff escapes angle brackets and ampersands beside a tag and keeps surrogate pairs whole in widened marks', () => {
  const esc = renderLastChangeHtml(
    '- Compare values: keep here for sure',
    '- Compare values: a < b & #tag > d here for sure'
  )
  const addLine = lineHtml(esc, 'added')[0]
  expect(extractChgRaw(addLine)).toEqual(['a &#60; b &#38; <span class="lc-syntax">&#35;tag</span> &#62; d'])
  expect(extractChgSpans(addLine)).toEqual(['a < b & #tag > d'])
  expect(addLine.match(/<[^>]+>/g)?.every(tag => /^<\/?(?:div|span)(?:\s[^>]*)?>$/.test(tag))).toBe(true)

  const spoof = renderLastChangeHtml(
    '- Check item with long prefix plain and long suffix tail here',
    '- Check item with long prefix <span class="lc-chg"></span> #tag and long suffix tail here'
  )
  const spoofAdd = lineHtml(spoof, 'added')[0]
  expect(extractChgSpans(spoofAdd)).toEqual(['<span class="lc-chg"></span> #tag'])
  expect(spoofAdd.match(/<span class="lc-chg">/g)).toHaveLength(1)

  const pairs: Array<[string, string, string, string, string]> = [
    ['beside tag', '- Mood 😀 #tag today ok', '- Mood 😁 #new today ok', '&#128512; <span class="lc-syntax">&#35;tag</span>', '&#128513; <span class="lc-syntax">&#35;new</span>'],
    ['inside bold', '- Mood **😀** today', '- Mood **😁** today', '&#128512;', '&#128513;'],
    ['inside tag', '- Mood #face😀 today', '- Mood #face😁 today', '&#128512;', '&#128513;'],
    ['inside code span', '- Mood `😀` today', '- Mood `😁` today', '&#128512;', '&#128513;'],
    ['low surrogate in tag', '- Icon #k\uD83D\uDE00', '- Icon #k\uD83E\uDE00', '&#128512;', '&#129536;'],
  ]
  for (const [name, before, after, rawRem, rawAdd] of pairs) {
    const html = renderLastChangeHtml(before, after)
    expect(extractChgRaw(lineHtml(html, 'removed')[0]), `${name}: rem`).toEqual([rawRem])
    expect(extractChgRaw(lineHtml(html, 'added')[0]), `${name}: add`).toEqual([rawAdd])
  }
})

test('inline diff slides a one-sided tag addition or removal left to a word start without crossing the lead', () => {
  const cases: Array<[string, string, string, string[], string[], string[], string[]]> = [
    ['tag before tag', '- Check #tag', '- Check #new #tag', [], ['#new '], [], ['<span class="lc-syntax">&#35;new</span> ']],
    ['tag before tag after tab', '- Check\t#tag', '- Check\t#new #tag', [], ['#new '], [], ['<span class="lc-syntax">&#35;new</span> ']],
    ['tag between two tags', '- Check #one #two', '- Check #one #mid #two', [], ['#mid '], [], ['<span class="lc-syntax">&#35;mid</span> ']],
    ['tag between tags sharing letter', '- Check #alpha #beta', '- Check #alpha #bar #beta', [], ['#bar '], [], ['<span class="lc-syntax">&#35;bar</span> ']],
    ['tag removed between two tags', '- Check #one #mid #two', '- Check #one #two', ['#mid '], [], ['<span class="lc-syntax">&#35;mid</span> '], []],
    ['tag at start after bullet', '- #tag', '- #new #tag', [], ['#new '], [], ['<span class="lc-syntax">&#35;new</span> ']],
    ['tag at start after numbered box', '1. [ ] #tag', '1. [ ] #new #tag', [], ['#new '], [], ['<span class="lc-syntax">&#35;new</span> ']],
    ['tag at start after heading', '## #tag', '## #new #tag', [], ['#new '], [], ['<span class="lc-syntax">&#35;new</span> ']],
    ['bold added before bold', '- Review **bold**', '- Review **new** **bold**', [], ['new '], [], ['<strong>new</strong> ']],
  ]
  for (const [name, before, after, textRem, textAdd, rawRem, rawAdd] of cases) {
    const html = renderLastChangeHtml(before, after)
    const rem = lineHtml(html, 'removed')[0]
    const add = lineHtml(html, 'added')[0]
    expect(extractChgSpans(rem), `${name}: rem text`).toEqual(textRem)
    expect(extractChgSpans(add), `${name}: add text`).toEqual(textAdd)
    expect(extractChgRaw(rem), `${name}: rem raw`).toEqual(rawRem)
    expect(extractChgRaw(add), `${name}: add raw`).toEqual(rawAdd)
  }
  const bulletStart = lineHtml(renderLastChangeHtml('- #tag', '- #new #tag'), 'added')[0]
  expect(bulletStart).toContain('<span class="lc-bullet" aria-hidden="true">&#8226;</span><span class="lc-chg"><span class="lc-syntax">&#35;new</span> </span><span class="lc-syntax">&#35;tag</span>')
  const numBoxStart = lineHtml(renderLastChangeHtml('1. [ ] #tag', '1. [ ] #new #tag'), 'added')[0]
  expect(numBoxStart).toContain('<span class="lc-ol" aria-hidden="true">1&#46;</span>&#91; &#93; <span class="lc-chg"><span class="lc-syntax">&#35;new</span> </span><span class="lc-syntax">&#35;tag</span>')
})

test('inline diff slides one-sided plain-text edits left while keeping tail edits, repeated letters, and no-boundary fallback', () => {
  const ins = renderLastChangeHtml('- foo bar', '- foo baz bar')
  expect(extractChgSpans(lineHtml(ins, 'removed')[0])).toEqual([])
  expect(extractChgSpans(lineHtml(ins, 'added')[0])).toEqual(['baz '])
  expect(lineHtml(ins, 'added')[0]).toContain('foo <span class="lc-chg">baz </span>bar')

  const del = renderLastChangeHtml('- foo baz bar', '- foo bar')
  expect(extractChgSpans(lineHtml(del, 'removed')[0])).toEqual(['baz '])
  expect(extractChgSpans(lineHtml(del, 'added')[0])).toEqual([])

  const rep = renderLastChangeHtml('- aaaa', '- aaaaa')
  expect(extractChgSpans(lineHtml(rep, 'removed')[0])).toEqual([])
  expect(extractChgSpans(lineHtml(rep, 'added')[0])).toEqual(['a'])
  expect(lineHtml(rep, 'added')[0]).toContain('<span class="lc-bullet" aria-hidden="true">&#8226;</span><span class="lc-chg">a</span>aaaa')

  const tailAdd = renderLastChangeHtml('- Review the draft', '- Review the draft before Friday')
  expect(extractChgSpans(lineHtml(tailAdd, 'added')[0])).toEqual([' before Friday'])
  const tailRem = renderLastChangeHtml('- Review the draft before Friday', '- Review the draft')
  expect(extractChgSpans(lineHtml(tailRem, 'removed')[0])).toEqual([' before Friday'])
  const tailSharedChar = renderLastChangeHtml('- Review draft', '- Review draft #urgent')
  expect(extractChgSpans(lineHtml(tailSharedChar, 'added')[0])).toEqual([' #urgent'])

  const noWordStart = renderLastChangeHtml('- Check foobar', '- Check foobazbar')
  expect(extractChgSpans(lineHtml(noWordStart, 'added')[0])).toEqual(['zba'])

  const twoSided = renderLastChangeHtml('- Well this is the old part ok', '- Well this is the #changed part ok')
  expect(twoSided).not.toContain('lc-chg')
})

test('inline diff keeps surrogate pairs whole when evaluating one-sided left slides', () => {
  const afterHash = renderLastChangeHtml('- Check #😀', '- Check #new #😀')
  expect(extractChgRaw(lineHtml(afterHash, 'added')[0])).toEqual(['<span class="lc-syntax">&#35;new</span> '])
  expect(lineHtml(afterHash, 'added')[0]).toContain('<span class="lc-syntax">&#35;&#128512;</span>')

  const beforeSpace = renderLastChangeHtml('- Check 😀 #tag', '- Check 😀 #new #tag')
  expect(extractChgRaw(lineHtml(beforeSpace, 'added')[0])).toEqual(['<span class="lc-syntax">&#35;new</span> '])
  expect(lineHtml(beforeSpace, 'added')[0]).toContain('&#128512; <span class="lc-chg">')

  const pairInSlide = renderLastChangeHtml('- Mood 😀', '- Mood 😀 😀')
  expect(extractChgRaw(lineHtml(pairInSlide, 'added')[0])).toEqual([' &#128512;'])

  const pairWordSlide = renderLastChangeHtml('- Mood 😀bar', '- Mood 😀foo 😀bar')
  expect(extractChgRaw(lineHtml(pairWordSlide, 'added')[0])).toEqual(['foo &#128512;'])

  const sharedLow = renderLastChangeHtml('- Check \uD83D\uDE00', '- Check \uD83D\uDE00x\uD83E\uDE00')
  expect(extractChgRaw(lineHtml(sharedLow, 'added')[0])).toEqual(['x&#129536;'])

  const partialThenPair = renderLastChangeHtml('- Check 😀a', '- Check 😀ab😀a')
  expect(extractChgRaw(lineHtml(partialThenPair, 'added')[0])).toEqual(['b&#128512;a'])
})

test('inline diff keeps whitespace-led stretches and falls back when a slid placement fails to mark', () => {
  const bullet = '<span class="lc-bullet" aria-hidden="true">&#8226;</span>'
  const cases: Array<[string, string, string, 'added' | 'removed', string, string, string]> = [
    ['prose repeated end word (period)', '- Read first draft.', '- Read first draft second draft.', 'added', 'Read first draft', ' second draft', ' second draft'],
    ['prose repeated end word (period, rev)', '- Read first draft second draft.', '- Read first draft.', 'removed', 'Read first draft', ' second draft', ' second draft'],
    ['prose repeated end word (line end)', '- Read first draft', '- Read first draft second draft', 'added', 'Read first draft', ' second draft', ' second draft'],
    ['prose repeated end word (line end, rev)', '- Read first draft second draft', '- Read first draft', 'removed', 'Read first draft', ' second draft', ' second draft'],
    [
      'bold repeated end word (period)',
      '- See **first draft**.',
      '- See **first draft** **second draft**.',
      'added',
      'See <strong>first draft</strong>',
      ' <strong>second draft</strong>',
      ' second draft',
    ],
    [
      'bold repeated end word (period, rev)',
      '- See **first draft** **second draft**.',
      '- See **first draft**.',
      'removed',
      'See <strong>first draft</strong>',
      ' <strong>second draft</strong>',
      ' second draft',
    ],
    [
      'bold repeated end word (line end)',
      '- See **first draft**',
      '- See **first draft** **second draft**',
      'added',
      'See <strong>first draft</strong>',
      ' <strong>second draft</strong>',
      ' second draft',
    ],
    [
      'bold repeated end word (line end, rev)',
      '- See **first draft** **second draft**',
      '- See **first draft**',
      'removed',
      'See <strong>first draft</strong>',
      ' <strong>second draft</strong>',
      ' second draft',
    ],
    [
      'slid placement cuts tag hash (fallback)',
      '- Review book today',
      '- Review books #book today',
      'added',
      'Review book',
      's <span class="lc-syntax">&#35;book</span>',
      's #book',
    ],
    [
      'slid placement cuts tag hash (fallback, rev)',
      '- Review books #book today',
      '- Review book today',
      'removed',
      'Review book',
      's <span class="lc-syntax">&#35;book</span>',
      's #book',
    ],
    // review 1: the computed placement begins with white space, but ends inside a tag or a word
    ['tag that is a prefix of the next tag', '- Check #work/urgent', '- Check #work #work/urgent', 'added', 'Check ', '<span class="lc-syntax">&#35;work</span> ', '#work '],
    ['tag that is a prefix of the next tag (rev)', '- Check #work #work/urgent', '- Check #work/urgent', 'removed', 'Check ', '<span class="lc-syntax">&#35;work</span> ', '#work '],
    ['bold phrase before a bold phrase with the same first word', '- Use **draft**', '- Use **draft notes** **draft**', 'added', 'Use ', '<strong>draft notes</strong> ', 'draft notes '],
    ['bold phrase before a bold phrase with the same first word (rev)', '- Use **draft notes** **draft**', '- Use **draft**', 'removed', 'Use ', '<strong>draft notes</strong> ', 'draft notes '],
    ['word that is a prefix of the next word', '- Scan barcode', '- Scan bar barcode', 'added', 'Scan ', 'bar ', 'bar '],
    ['word that is a prefix of the next word (rev)', '- Scan bar barcode', '- Scan barcode', 'removed', 'Scan ', 'bar ', 'bar '],
    // review 2: the letter behind the computed end is a supplementary one (two code units)
    ['word before a word that ends in a supplementary letter', '- Compare log\u{1d465}', '- Compare log log\u{1d465}', 'added', 'Compare ', 'log ', 'log '],
    ['word before a word that ends in a supplementary letter (rev)', '- Compare log log\u{1d465}', '- Compare log\u{1d465}', 'removed', 'Compare ', 'log ', 'log '],
    ['control: tag before tag', '- Check #tag', '- Check #new #tag', 'added', 'Check ', '<span class="lc-syntax">&#35;new</span> ', '#new '],
    ['control: plain word before word', '- foo bar', '- foo baz bar', 'added', 'foo ', 'baz ', 'baz '],
    ['control: bold before bold with slash', '- **bold**', '- **new text**/**bold**', 'added', '', '<strong>new text</strong>&#47;', 'new text/'],
    ['control: bold before bold with slash after word', '- See **bold**', '- See **new text**/**bold**', 'added', 'See ', '<strong>new text</strong>&#47;', 'new text/'],
  ]
  for (const [name, before, after, side, wantBefore, wantRaw, wantText] of cases) {
    const html = renderLastChangeHtml(before, after)
    const marked = lineHtml(html, side)[0]
    const other = lineHtml(html, side === 'added' ? 'removed' : 'added')[0]
    const bodyStart = marked.indexOf(bullet) + bullet.length
    const chgAt = marked.indexOf('<span class="lc-chg">', bodyStart)
    expect(chgAt, `${name}: has mark`).toBeGreaterThanOrEqual(bodyStart)
    expect(marked.slice(bodyStart, chgAt), `${name}: text before mark`).toBe(wantBefore)
    expect(extractChgRaw(marked), `${name}: raw mark`).toEqual([wantRaw])
    expect(extractChgSpans(marked), `${name}: stripped mark`).toEqual([wantText])
    expect(extractChgRaw(other), `${name}: empty side`).toEqual([])
  }

  // Literal full-line oracle for a nested-span mark (independent of span-counting helpers)
  const bookHtml = renderLastChangeHtml('- Review book today', '- Review books #book today')
  expect(lineHtml(bookHtml, 'added')[0]).toBe(
    '<div class="lc-line lc-added" style="--lc-indent:0"><span class="lc-sr">Added: </span><span class="lc-text"><span class="lc-bullet" aria-hidden="true">&#8226;</span>Review book<span class="lc-chg">s <span class="lc-syntax">&#35;book</span></span> today</span></div>'
  )

  // Both slid and computed placements fail (entity touched in both): stays unmarked and byte-identical
  const bothFail = renderLastChangeHtml('- Check #a &amp;b', '- Check #a &amp;bc &amp;b')
  expect(bothFail).not.toContain('lc-chg')
  const failRemoved = renderInertLine('- Check #a &amp;b', 'none')
  const failAdded = renderInertLine('- Check #a &amp;bc &amp;b', 'none')
  expect(bothFail, 'both placements fail: removed unchanged').toContain(
    `<div class="lc-line lc-removed" style="--lc-indent:${failRemoved.indent}"><span class="lc-sr">Removed: </span><span class="lc-text">${failRemoved.html}</span></div>`
  )
  expect(bothFail, 'both placements fail: added unchanged').toContain(
    `<div class="lc-line lc-added" style="--lc-indent:${failAdded.indent}"><span class="lc-sr">Added: </span><span class="lc-text">${failAdded.html}</span></div>`
  )
})

test('inline diff escapes angle brackets and ampersands and keeps surrogate pairs whole', () => {
  const esc = renderLastChangeHtml(
    '- Compare values: keep here for sure',
    '- Compare values: a < b & c > d here for sure'
  )
  const addLine = lineHtml(esc, 'added')[0]
  expect(addLine).toContain('<span class="lc-chg">a &#60; b &#38; c &#62; d</span>')
  expect(addLine.match(/<[^>]+>/g)?.every(tag => /^<\/?(?:div|span)(?:\s[^>]*)?>$/.test(tag))).toBe(true)

  // Shared high surrogate (0xD83D) at prefix edge: 😀 (U+1F600) vs 😁 (U+1F601)
  const high = renderLastChangeHtml('- Mood 😀 today', '- Mood 😁 today')
  expect(lineHtml(high, 'removed')[0]).toContain('<span class="lc-chg">&#128512;</span>')
  expect(lineHtml(high, 'added')[0]).toContain('<span class="lc-chg">&#128513;</span>')

  // Shared low surrogate (0xDE00) at suffix edge: U+1F600 vs U+1FA00
  const low = renderLastChangeHtml('- Icon \uD83D\uDE00', '- Icon \uD83E\uDE00')
  expect(lineHtml(low, 'removed')[0]).toContain('<span class="lc-chg">&#128512;</span>')
  expect(lineHtml(low, 'added')[0]).toContain('<span class="lc-chg">&#129536;</span>')

  // The rule counts code points on EACH side: two shared against two changed on either side
  // marks both lines; two shared against three added marks neither (each in both directions)
  for (const [before, after, wantRem, wantAdd] of [
    ['ab12', 'ab\u{1F600}\u{1F602}', ['12'], ['\u{1F600}\u{1F602}']],
    ['ab\u{1F600}\u{1F602}', 'ab12', ['\u{1F600}\u{1F602}'], ['12']],
    ['ab\u{1F600}', 'abxyz', [], []],
    ['abxyz', 'ab\u{1F600}', [], []],
  ] as const) {
    const out = renderLastChangeHtml(before, after)
    expect(extractChgSpans(lineHtml(out, 'removed')[0]), before).toEqual([...wantRem])
    expect(extractChgSpans(lineHtml(out, 'added')[0]), after).toEqual([...wantAdd])
  }
})

test('ticked and unticked task boxes collapse to one untinted line and stay outside folds', () => {
  const ticked = renderLastChangeHtml('  - [ ] Ship **release**', '  - [x] Ship **release**')
  expect(lineHtml(ticked, 'removed')).toHaveLength(0)
  expect(lineHtml(ticked, 'added')).toHaveLength(0)
  expect(ticked).toContain(
    '<div class="lc-line lc-kept" style="--lc-indent:2"><span class="lc-sr">Ticked: </span><span class="lc-text"><span class="lc-check checked lc-check-added" aria-hidden="true"></span>Ship <strong>release</strong></span></div>'
  )

  const capX = renderLastChangeHtml('- [ ] Ship release', '- [X] Ship release')
  expect(lineHtml(capX, 'kept')).toHaveLength(1)
  expect(capX).toContain('<span class="lc-sr">Ticked: </span>')
  expect(capX).toContain('class="lc-check checked lc-check-added"')

  const unticked = renderLastChangeHtml('- [X] Ship release', '- [ ] Ship release')
  expect(lineHtml(unticked, 'removed')).toHaveLength(0)
  expect(lineHtml(unticked, 'added')).toHaveLength(0)
  expect(unticked).toContain(
    '<div class="lc-line lc-kept" style="--lc-indent:0"><span class="lc-sr">Unticked: </span><span class="lc-text"><span class="lc-check lc-check-removed" aria-hidden="true"></span>Ship release</span></div>'
  )

  const emptyBox = renderLastChangeHtml('- [ ]', '- [x]')
  expect(lineHtml(emptyBox, 'kept')).toHaveLength(1)
  expect(emptyBox).toContain('class="lc-check checked lc-check-added"')

  // A numbered box, which the item ticks at a click too (a period marker), keeps its number
  const numTicked = renderLastChangeHtml('1. [ ] Ship **release**', '1. [x] Ship **release**')
  expect(lineHtml(numTicked, 'removed')).toHaveLength(0)
  expect(lineHtml(numTicked, 'added')).toHaveLength(0)
  expect(numTicked).toContain(
    '<div class="lc-line lc-kept" style="--lc-indent:0"><span class="lc-sr">Ticked: </span><span class="lc-text"><span class="lc-ol" aria-hidden="true">1&#46;</span><span class="lc-check checked lc-check-added" aria-hidden="true"></span>Ship <strong>release</strong></span></div>'
  )
  const numUnticked = renderLastChangeHtml('  12. [X] Ship', '  12. [ ] Ship')
  expect(lineHtml(numUnticked, 'removed')).toHaveLength(0)
  expect(lineHtml(numUnticked, 'added')).toHaveLength(0)
  expect(numUnticked).toContain(
    '<div class="lc-line lc-kept" style="--lc-indent:2"><span class="lc-sr">Unticked: </span><span class="lc-text"><span class="lc-ol" aria-hidden="true">12&#46;</span><span class="lc-check lc-check-removed" aria-hidden="true"></span>Ship</span></div>'
  )
  // Renumbered with its tick, and a marker that the item does not toggle, stay two lines
  for (const [before, after] of [
    ['1. [ ] Ship', '2. [x] Ship'],
    ['1) [ ] Ship', '1) [x] Ship'],
  ]) {
    const out = renderLastChangeHtml(before, after)
    expect(lineHtml(out, 'removed'), before).toHaveLength(1)
    expect(lineHtml(out, 'added'), before).toHaveLength(1)
    expect(out, before).not.toContain('Ticked:')
  }

  // Capitalization-only, text+box change, code-fence box, and 2-vs-2 group stay two/four lines
  expect(lineHtml(renderLastChangeHtml('- [x] Same', '- [X] Same'), 'added')).toHaveLength(1)
  const bothChanged = renderLastChangeHtml('- [ ] Ship alpha', '- [x] Ship beta')
  expect(lineHtml(bothChanged, 'removed')).toHaveLength(1)
  expect(lineHtml(bothChanged, 'added')).toHaveLength(1)
  expect(bothChanged).not.toContain('Ticked:')
  expect(bothChanged).not.toContain('lc-chg')
  const fenced = renderLastChangeHtml('```\n- [ ] code\n```', '```\n- [x] code\n```')
  expect(lineHtml(fenced, 'removed')).toHaveLength(1)
  expect(fenced).not.toContain('Ticked:')
  const ctrlBox = renderLastChangeHtml('- [ ] item\u0001', '- [x] item\u0002')
  expect(lineHtml(ctrlBox, 'removed')).toHaveLength(1)
  expect(ctrlBox).not.toContain('Ticked:')
  const twoBoxes = renderLastChangeHtml('- [ ] one\n- [ ] two', '- [x] one\n- [x] two')
  expect(lineHtml(twoBoxes, 'removed')).toHaveLength(2)
  expect(lineHtml(twoBoxes, 'added')).toHaveLength(2)

  // Counts as a change for folding and never folds away
  const pad = Array.from({ length: 6 }, (_, i) => `keep ${i}`)
  const folded = renderLastChangeHtml([...pad, '- [ ] target', ...pad].join('\n'), [...pad, '- [x] target', ...pad].join('\n'), { context: 0 })
  expect(folded.match(/class="lc-fold"/g)).toHaveLength(2)
  expect(folded).toContain('<span class="lc-sr">Ticked: </span>')
  expect(folded).toContain('target')

  // Counts as 1 drawn line (not 2) against the 2,000-line cap (d = 200 <= MAX_MYERS_D)
  const bLines: string[] = []
  const aLines: string[] = []
  for (let i = 0; i < 100; i++) {
    bLines.push(`- [ ] box ${i}`)
    aLines.push(`- [x] box ${i}`)
    for (let k = 0; k < 19; k++) {
      bLines.push(`sep ${i}-${k}`)
      aLines.push(`sep ${i}-${k}`)
    }
  }
  const capped = renderLastChangeHtml(bLines.join('\n'), aLines.join('\n'), { context: 20 })
  expect(capped).not.toContain('not shown')
  expect(capped.match(/lc-check-added/g)).toHaveLength(100)
  const over = renderLastChangeHtml([...bLines, 'sep-extra'].join('\n'), [...aLines, 'sep-extra'].join('\n'), { context: 20 })
  expect(over).toContain('1 more line not shown')
})

test('inline diff draws 2,000 one-against-one pairs of 2,000-character lines within its time budget', () => {
  const pad = 'word '.repeat(200)
  const pairs = Array.from({ length: 2000 }, (_, i) => [
    '- ' + pad + 'teh' + String(i).padStart(4, '0') + ' ' + pad.slice(0, 990),
    '- ' + pad + 'the' + String(i).padStart(4, '0') + ' ' + pad.slice(0, 990),
  ])
  const t0 = performance.now()
  let spans = 0
  for (const [b, a] of pairs) {
    const html = renderLastChangeHtml(b, a)
    if (html.includes('<span class="lc-chg">eh</span>') && html.includes('<span class="lc-chg">he</span>')) spans++
  }
  const elapsed = performance.now() - t0
  expect(spans).toBe(2000)
  expect(elapsed, `2,000 x 2,000-char pairs took ${elapsed.toFixed(1)}ms`).toBeLessThan(5000)
})
