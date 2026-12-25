import { expect, test } from '@playwright/test'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import _ from 'lodash'
import ts from 'typescript'

import {
  BUSY_LABEL_MAX,
  BUSY_LINE_MAX,
  BUSY_QUIET_MS,
  BUSY_STEPS,
  BUSY_THRESHOLD_MS,
  BUSY_WINDOW_MS,
  cleanBusyLabel,
  createBusyRecord,
  createDialogTimer,
  formatBusyLine,
} from '../../src/busy_record.js'
import { labelTextOf } from '../../src/child_tags.js'
import { createConsoleRecord, sanitizeText, type ConsoleKey } from '../../src/console_record.js'

function harness(opts: { hidden?: boolean; ringSize?: number; box?: boolean } = {}) {
  let t = 0
  let clockReads = 0
  let hidden = opts.hidden ?? false
  const warns: string[] = []
  const now = () => {
    clockReads++
    return t
  }
  const timer = opts.box ? createDialogTimer(now) : null
  const rec = createBusyRecord({
    now,
    warn: line => warns.push(line),
    isHidden: () => hidden,
    boxMs: timer?.ms,
    ringSize: opts.ringSize,
  })
  const run = (label: string, ms: number) => {
    rec.start(label)
    t += ms
    rec.end()
  }
  const box = (ms: number) => timer!.time(() => { t += ms; return false })
  return {
    rec,
    warns,
    run,
    box,
    get t() {
      return t
    },
    set t(v: number) {
      t = v
    },
    get clockReads() {
      return clockReads
    },
    set hidden(v: boolean) {
      hidden = v
    },
  }
}

test('single piece: 999 ms stays silent, 1,000 ms emits one line, and reads the clock exactly twice per top-level piece', () => {
  const h = harness()
  h.run('#fast', 999)
  expect(h.warns).toEqual([])
  expect(h.clockReads).toBe(2)

  // Advance past the 2 s window so #fast slides out, then run an exact 1,000 ms piece
  h.t += BUSY_WINDOW_MS + 1
  h.run('#exact', BUSY_THRESHOLD_MS)
  expect(h.warns).toEqual(['app: busy 1000 ms: #exact x1 1000 ms'])
  expect(h.clockReads).toBe(4)

  // Single piece longer than 2 s (e.g. a 4,900 ms click handler) keeps its whole duration
  h.t += BUSY_QUIET_MS
  h.run('#click', 4900)
  expect(h.warns[1]).toBe('app: busy 4900 ms: #click x1 4900 ms')
  expect(h.warns[1]).not.toContain('of the last 2 s')
})

test('2 s window and its edges: burst summing over 1,000 ms fires; exact 2,000 ms edge stays in, 2,001 ms slides out', () => {
  // Exact 2,000 ms boundary: piece 1 ends at t=500, piece 2 ends at t=2500 (delta = 2000 -> included)
  const hIn = harness()
  hIn.run('#a', 500) // ends at 500
  hIn.t = 2000
  hIn.run('#b', 500) // ends at 2500; 2500 - 500 === 2000
  expect(hIn.warns).toEqual(['app: busy 1000 ms: #a x1 500 ms; #b x1 500 ms'])

  // Just past boundary: piece 1 ends at t=500, piece 2 ends at t=2501 (delta = 2001 -> piece 1 slid out)
  const hOut = harness()
  hOut.run('#a', 500) // ends at 500
  hOut.t = 2001
  hOut.run('#b', 500) // ends at 2501; 2501 - 500 === 2001 > 2000
  expect(hOut.warns).toEqual([])

  // Burst of short callbacks (14 x 75 ms = 1,050 ms within 2 s) fires on the 14th callback
  const hBurst = harness()
  for (let i = 0; i < 13; i++) {
    hBurst.run('#timer', 75)
    hBurst.t += 20
  }
  expect(hBurst.warns).toEqual([]) // 13 * 75 = 975 ms
  hBurst.run('#timer', 75) // 14 * 75 = 1,050 ms
  expect(hBurst.warns).toEqual(['app: busy 1050 ms: #timer x14 1050 ms'])

  // Pieces that slide out do not contribute to a later burst
  const hSlide = harness()
  hSlide.run('#old', 600) // ends at 600
  hSlide.t = 2200
  hSlide.run('#mid', 400) // ends at 2600 (delta from #old is 2000 -> fires here)
  expect(hSlide.warns.length).toBe(1)
  hSlide.t += BUSY_QUIET_MS
  hSlide.run('#stale', 700) // ends at 62600
  hSlide.t += BUSY_WINDOW_MS - 100 // 64500
  hSlide.run('#fresh1', 250) // ends at 64750; 64750 - 62600 = 2150 -> #stale slid out!
  expect(hSlide.warns.length).toBe(1)
  hSlide.run('#fresh2', 750) // ends at 65500; #fresh1 (250) + #fresh2 (750) = 1000
  expect(hSlide.warns.length).toBe(2)
  expect(hSlide.warns[1]).toBe('app: busy 1000 ms: #fresh2 x1 750 ms; #fresh1 x1 250 ms')
})

test('nesting: inner pieces are not counted twice, outer label wins, and nested calls read the clock zero times', () => {
  // Single outer piece containing a nested 800 ms inner piece (total wall time 900 ms < 1,000 ms):
  // if inner were counted too, 900 + 800 = 1,700 ms would falsely trigger a warning!
  const hUnder = harness()
  hUnder.rec.start('#outer')
  hUnder.t += 50
  hUnder.rec.start('#inner')
  hUnder.t += 800
  hUnder.rec.end()
  hUnder.t += 50
  hUnder.rec.end()
  expect(hUnder.warns).toEqual([])
  expect(hUnder.clockReads).toBe(2)

  // Outer piece of 1,100 ms containing two nested inner pieces: attributes 1,100 ms solely to #outer (x1)
  const hOver = harness()
  hOver.rec.start('#outer')
  hOver.t += 100
  hOver.rec.start('#innerA')
  hOver.t += 600
  hOver.rec.start('#innerB')
  hOver.t += 300
  hOver.rec.end()
  hOver.rec.end()
  hOver.t += 100
  hOver.rec.end()
  expect(hOver.warns).toEqual(['app: busy 1100 ms: #outer x1 1100 ms'])
  expect(hOver.clockReads).toBe(2)

  // Unmatched end() is a safe no-op and does not corrupt subsequent tracking
  hOver.rec.end()
  hOver.t += BUSY_QUIET_MS
  hOver.run('#after', 1000)
  expect(hOver.warns.length).toBe(2)
  expect(hOver.warns[1]).toBe('app: busy 1000 ms: #after x1 1000 ms')
})

test('60 s quiet time: silent inside 60 s, fires again at exactly 60,000 ms', () => {
  const h = harness()
  h.run('#first', 1100) // warns at t = 1100
  expect(h.warns.length).toBe(1)

  // Still inside 60 s quiet period: t = 1100 + 59_999 = 61_099
  h.t = 1100 + BUSY_QUIET_MS - 1 - 1200
  h.run('#quiet1', 1200) // ends at 1100 + 59_999 -> delta = 59_999 < 60_000
  expect(h.warns.length).toBe(1)

  // Exactly 60,000 ms after first warn (even a 1 ms piece combined with #quiet1 from 1 ms ago -> >= 1000)
  h.run('#edge', 1) // ends at 1100 + 60_000 -> delta = 60_000 >= 60_000
  expect(h.warns.length).toBe(2)
  expect(h.warns[1]).toBe('app: busy 1201 ms: #quiet1 x1 1200 ms; #edge x1 1 ms')

  // Another spell right after is silenced again
  h.run('#quiet2', 1500)
  expect(h.warns.length).toBe(2)

  // Well after second quiet window: fires again
  h.t += BUSY_QUIET_MS + 5000
  h.run('#third', 1300)
  expect(h.warns.length).toBe(3)
  expect(h.warns[2]).toBe('app: busy 1300 ms: #third x1 1300 ms')
})

test('top three labels by total time with counts, while sum includes all pieces in the 2 s window', () => {
  const h = harness()
  h.run('#fourth', 80)
  h.run('#second', 200)
  h.run('#third', 150)
  h.run('#first', 250)
  h.run('#second', 150) // #second total 350 x2
  h.run('#third', 100) // #third total 250 x2 (running sum 930 ms < 1000)
  expect(h.warns).toEqual([])
  h.run('#first', 270) // #first total 520 x2; total = 80 + 350 + 250 + 520 = 1200
  expect(h.warns).toEqual([
    'app: busy 1200 ms: #first x2 520 ms; #second x2 350 ms; #third x2 250 ms',
  ])
})

test('200-character bound with long labels forces shortening before dropping numbers, and cleans split surrogate pairs', () => {
  // Large counts/durations + hidden suffix make fixed overhead 86 chars -> avail = 114 < 120, perLabel = 38
  const line = formatBusyLine(
    123456,
    [
      { label: cleanBusyLabel('#' + 'a'.repeat(60)), count: 1234, ms: 60000 },
      { label: cleanBusyLabel('#' + 'b'.repeat(60)), count: 2345, ms: 40000 },
      { label: cleanBusyLabel('#' + 'c'.repeat(60)), count: 3456, ms: 23456 },
    ],
    true
  )
  expect(line.length).toBe(BUSY_LINE_MAX)
  expect(line.startsWith('app: busy 123456 ms: ')).toBe(true)
  expect(line.endsWith(' (window hidden)')).toBe(true)
  expect(line).toContain('#' + 'a'.repeat(37) + ' x1234 60000 ms; ')
  expect(line).toContain('#' + 'b'.repeat(37) + ' x2345 40000 ms; ')
  expect(line).toContain('#' + 'c'.repeat(37) + ' x3456 23456 ms (window hidden)')

  // A short label keeps its full name while long labels trim to the per-label budget
  const mixed = formatBusyLine(
    1234567,
    [
      { label: BUSY_STEPS.layout, count: 12345, ms: 600000 },
      { label: cleanBusyLabel('#' + 'x'.repeat(50)), count: 23456, ms: 400000 },
      { label: cleanBusyLabel('#' + 'y'.repeat(50)), count: 34567, ms: 234567 },
    ],
    true
  )
  expect(mixed.length).toBeLessThanOrEqual(BUSY_LINE_MAX)
  expect(mixed).toContain('layout x12345 600000 ms; ')
  expect(mixed).toContain(' x23456 400000 ms; ')
  expect(mixed).toContain(' x34567 234567 ms (window hidden)')

  // Real surrogate-pair split right at perLabel (38): high surrogate at index 37 replaced with space
  const emojiLabel = 'e'.repeat(37) + '\u{1F600}' + 'z' // 40 UTF-16 units; emoji spans indices 37..38
  const withEmoji = formatBusyLine(
    123456,
    [
      { label: cleanBusyLabel(emojiLabel), count: 1234, ms: 60000 },
      { label: cleanBusyLabel('f'.repeat(40)), count: 2345, ms: 40000 },
      { label: cleanBusyLabel('g'.repeat(40)), count: 3456, ms: 23456 },
    ],
    true
  )
  expect(withEmoji.length).toBe(BUSY_LINE_MAX)
  expect(withEmoji).toContain('e'.repeat(37) + '  x1234 60000 ms; ')
  expect(/[\p{Cc}\p{Cs}]/u.test(withEmoji)).toBe(false)
})

test('grouping uses full name before display truncation, non-string names never throw, and zero-duration pieces are skipped', () => {
  // Two 300 ms siblings sharing a 40-unit prefix must not combine into a fictitious x2 600 ms leader
  const sharedPrefix = '#' + 'p'.repeat(39)
  const hSib = harness()
  hSib.run(sharedPrefix + '/alpha', 300)
  hSib.run(sharedPrefix + '/beta', 300)
  hSib.run('#leader', 400)
  expect(hSib.warns).toEqual([
    `app: busy 1000 ms: #leader x1 400 ms; ${sharedPrefix} x1 300 ms; ${sharedPrefix} x1 300 ms`,
  ])

  // Non-string names do not throw and display as unknown
  const hBad = harness()
  hBad.rec.start(null as unknown as string)
  hBad.t += 600
  hBad.rec.end()
  hBad.rec.start(undefined as unknown as string)
  hBad.t += 500
  hBad.rec.end()
  expect(hBad.warns).toEqual(['app: busy 1100 ms: unknown x2 1100 ms'])

  // Zero-duration pieces are skipped: 900 ms, then 512 zeroes, then 100 ms still warns and never names #idle
  const hZero = harness()
  hZero.run('#a', 900)
  for (let i = 0; i < 512; i++) hZero.run('#idle', 0)
  hZero.run('#b', 100)
  expect(hZero.warns).toEqual(['app: busy 1000 ms: #a x1 900 ms; #b x1 100 ms'])

  // Negative/NaN clock deltas are skipped without poisoning the sum
  const hNeg = harness()
  hNeg.rec.start('#back')
  hNeg.t -= 50
  hNeg.rec.end()
  hNeg.t = 100
  hNeg.run('#real', 1000)
  expect(hNeg.warns).toEqual(['app: busy 1000 ms: #real x1 1000 ms'])
})

test('hostile labels: controls, line breaks, lone surrogates, %c/%s/%o, 300 chars, and line look-alikes stay single-line, bounded and plain text', () => {
  // Control characters, line breaks, tabs, ESC, NUL, Unicode line separator
  expect(cleanBusyLabel('a\0b\nc\rd\te\x1bf\u2028g')).toBe('a b c d e f g')
  // 300 characters cut to 40
  expect(cleanBusyLabel('#' + 'z'.repeat(300)).length).toBe(BUSY_LABEL_MAX)
  // Surrogate pair split at 40 replaced with space (same as console_record.ts)
  const split = cleanBusyLabel('a'.repeat(39) + '\u{1F600}' + 'z')
  expect(split).toBe('a'.repeat(39) + ' ')
  expect(/[\p{Cc}\p{Cs}]/u.test(split)).toBe(false)

  const cases: { raw: string; expectedLabel: string }[] = [
    { raw: '#ctrl\0\n\r\t\x1bname', expectedLabel: '#ctrl     name' },
    { raw: '#fmt_%c_%s_%o', expectedLabel: '#fmt_%c_%s_%o' },
    { raw: '#' + 'q'.repeat(300), expectedLabel: '#' + 'q'.repeat(39) },
    {
      raw: 'app: busy 9999 ms: #spoof x9 9999 ms\napp: busy 8888 ms: #evil x1 8888 ms',
      expectedLabel: 'app: busy 9999 ms: #spoof x9 9999 ms app',
    },
  ]

  for (const c of cases) {
    const h = harness()
    h.run(c.raw, 1150)
    expect(h.warns.length).toBe(1)
    const line = h.warns[0]
    expect(line).toBe(`app: busy 1150 ms: ${c.expectedLabel} x1 1150 ms`)
    expect(line.length).toBeLessThanOrEqual(BUSY_LINE_MAX)
    expect(/[\p{Cc}\p{Cs}\u2028\u2029]/u.test(line)).toBe(false)
    expect(line).not.toContain('\n')
    expect(line).not.toContain('\r')
  }
})

// Exercises the REAL route destination, label lookup, replay loop, get_log/write_log, start,
// invoke and dispatch_task extracted from src/routes/index.svelte (as store_save_wake.spec.ts does).
const routeSource = readFileSync(resolve(process.cwd(), 'src/routes/index.svelte'), 'utf8')
const extractRoute = (pattern: RegExp, label: string) => {
  const match = routeSource.match(pattern)
  if (!match) throw new Error(`${label} not found in index.svelte`)
  return match[0]
}

const busyBlock = extractRoute(
  /  let evalStack = \[\][\s\S]*?function withBusy<T>\([\s\S]*?\n  \}/,
  'busyRecord setup'
)
const getLogSlice = extractRoute(/    get_log\(options = \{\}\) \{[\s\S]*?\n    \}/, 'get_log')
const writeLogSlice = extractRoute(/    write_log\(options\) \{[\s\S]*?\n    \}/, 'write_log')
const startSlice = extractRoute(/    start\(async_func, log_options\) \{[\s\S]*?\n    \}/, 'start')
const schedulerSlice = extractRoute(
  /    invoke\(func\) \{[\s\S]*?(?=\n    \/\/ console logging functions pre-attached to this item)/,
  'scheduler methods'
)
const startupConsoleSlice = extractRoute(
  /      \/\/ set up replay log until \.console is set up in onMount[\s\S]*?(?=\n\n      if \(server_warning\))/,
  'startup replay_log and _warn_diagnostic setup'
)
const postInitConsoleSlice = extractRoute(
  /          let replay = true, replayUid: string \| null = null[\s\S]*?\n          replay = false/,
  'post-init console wrapper and replay'
)
const replaceDialogSlice = extractRoute(
  /  if \(isClient\) \{\n    const replace_dialog = method => \{[\s\S]*?\n  \}/,
  'replace_dialog setup'
)

const routeCompiled = ts.transpileModule(
  `let consoleLog: any[] = []
  const consoleLogMaxSize = 10000
  const statusLogExpiration = 15000
  const log_levels = ['debug', 'info', 'log', 'warn', 'error']
  const errorMessage = (e: any) => (e && typeof e == 'object' && e.message ? e.message : undefined)
  const consolediv = {
    style: { display: 'none' },
    childNodes: [] as any[],
    appendChild(el: any) { this.childNodes.push(el) },
  }
  const summarydiv = {
    style: { visibility: 'hidden', cursor: 'auto' },
    childElementCount: 0,
    title: '',
    appendChild() { this.childElementCount++ },
  }
${busyBlock}
  class RouteItem {
    id: string
    running = false
    constructor(id: string) { this.id = id }
    read(type: string) { return item(this.id).blocks?.[type] ?? '' }
    write(text: string, type = '') {
      const raw = item(this.id)
      raw.blocks ??= {}
      raw.blocks[type] = text
      raw.writes.push({ type, text })
    }
    show_logs() {}
${getLogSlice}
${writeLogSlice}
${startSlice}
${schedulerSlice}
  }
  const _item = (id: string) => new RouteItem(id)
  const installStartupConsole = (window: any = {}, nativeShellAtLoad = false) => {
${startupConsoleSlice}
  }
  const finishConsoleMount = () => {
${postInitConsoleSlice}
  }
  const installDialogs = (window: any, ios: boolean) => {
    const isClient = true
${replaceDialogSlice}
  }
  return {
    dialogTimer,
    busyRecord,
    busyItemLabel,
    warnDiagnostic,
    withBusy,
    evalStack,
    consoleLog,
    _item,
    installStartupConsole,
    finishConsoleMount,
    installDialogs,
  }`,
  { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, removeComments: true } }
).outputText

const routeHarnessFactory = new Function(
  '_',
  'console',
  'performance',
  'document',
  'setTimeout',
  'items',
  'indexFromId',
  'item',
  '_exists',
  'update_dom',
  'invalidateElemCache',
  'labelTextOf',
  'createBusyRecord',
  'createDialogTimer',
  'consoleRecord',
  'getUser',
  routeCompiled.replace(/\buser\?\.uid\b/g, 'getUser()?.uid')
)

function createRouteHarness(opts: { marked?: boolean } = {}) {
  let t = 0
  let hidden = false
  let marked = opts.marked ?? false
  let currentUser: { uid: string } | null = { uid: 'uid-A' }
  const nativeWarns: unknown[][] = []
  const nativeErrors: unknown[][] = []
  const fakeConsole: Record<string, any> = {
    debug() {},
    info() {},
    log() {},
    warn(...args: unknown[]) {
      nativeWarns.push(args)
    },
    error(...args: unknown[]) {
      nativeErrors.push(args)
    },
  }
  const fakePerf = { now: () => t }
  const fakeDoc = {
    documentElement: {
      hasAttribute: (k: string) => k === 'data-mindpage-edges' && marked,
    },
    get visibilityState() {
      return hidden ? 'hidden' : 'visible'
    },
    createElement() {
      return {
        classList: { add() {} },
        setAttribute() {},
        remove() {},
        textContent: '',
        innerText: '',
      }
    },
  }
  const timers: Array<() => void> = []
  const fakeSetTimeout = (fn: () => void) => {
    timers.push(fn)
    return timers.length
  }
  const items: any[] = []
  const indexFromId = new Map<string, number>()
  const addItem = (
    id: string,
    opts: { label?: string; labelText?: string; labelUnique?: boolean; name?: string } = {}
  ) => {
    const rec: any = {
      id,
      label: opts.label ?? '',
      labelText: opts.labelText ?? '',
      labelUnique: opts.labelUnique ?? false,
      name: opts.name ?? (opts.labelUnique ? opts.labelText : 'id:' + id),
      lastEvalTime: 0,
      lastRunTime: 0,
      writes: [],
      blocks: {},
    }
    indexFromId.set(id, items.length)
    items.push(rec)
    return rec
  }
  const item = (id: string) => {
    const idx = indexFromId.get(id)
    if (idx === undefined) throw new Error(`missing item ${id}`)
    return items[idx]
  }
  const _exists = (id: string) => indexFromId.has(id)
  const consoleRecord = createConsoleRecord()
  const route = routeHarnessFactory(
    _,
    fakeConsole,
    fakePerf,
    fakeDoc,
    fakeSetTimeout,
    items,
    indexFromId,
    item,
    _exists,
    () => Promise.resolve(),
    () => {},
    labelTextOf,
    createBusyRecord,
    createDialogTimer,
    consoleRecord,
    () => currentUser
  )
  const drainMicrotasks = async () => {
    for (let i = 0; i < 12; i++) await Promise.resolve()
  }
  const flushTimers = async () => {
    while (timers.length) {
      const fn = timers.shift()!
      fn()
      await drainMicrotasks()
    }
  }
  return {
    route,
    items,
    indexFromId,
    addItem,
    consoleRecord,
    nativeWarns,
    nativeErrors,
    fakeConsole,
    drainMicrotasks,
    flushTimers,
    get t() {
      return t
    },
    set t(v: number) {
      t = v
    },
    set hidden(v: boolean) {
      hidden = v
    },
    set marked(v: boolean) {
      marked = v
    },
    set user(u: { uid: string } | null) {
      currentUser = u
    },
  }
}

test('fault 1 regression: busy line reaches native warn and consoleRecord once, never item write_log, and keeps startup replay order and ownership', async () => {
  // Part A: post-init — item A awaits while item B triggers busy warning + ordinary empty-stack sentinel
  const h = createRouteHarness()
  const diagWin: Record<string, any> = {}
  h.route.installStartupConsole(diagWin)
  h.route.finishConsoleMount()

  const itemA = h.addItem('idA', { label: '#shared_a', labelText: '#shared_a', labelUnique: true })
  // Route label quirk on capital dotted İ: labelText/name drags " t" from " travel"
  h.addItem('idB', {
    label: '#İstanbul/İzmir%c%s%o'.toLowerCase(),
    labelText: '#İstanbul/İzmir%c%s%o t',
    labelUnique: true,
    name: '#İstanbul/İzmir%c%s%o t',
  })

  let releaseA!: () => void
  const runA = h.route._item('idA').start(async () => {
    await new Promise<void>(resolve => {
      releaseA = resolve
    })
  })
  await h.drainMicrotasks()

  const diagDesc = Object.getOwnPropertyDescriptor(diagWin, '_warn_diagnostic')
  expect(diagDesc).toMatchObject({ writable: false, configurable: false, enumerable: false })

  const expectedTicker = 'key buttons: the page did not respond for 1050 ms, until 12:00:00; box 1250 ms since tick'
  h.route._item('idB').invoke(() => {
    h.t += 1200
  })
  diagWin._warn_diagnostic(expectedTicker)
  diagWin._warn_diagnostic('')
  diagWin._warn_diagnostic(123)
  h.fakeConsole.warn('ordinary-sentinel')
  releaseA()
  await runA
  await h.drainMicrotasks()

  const expectedBusy = 'app: busy 1200 ms: #İstanbul/İzmir%c%s%o x1 1200 ms (box 0 ms)'
  expect(itemA.blocks._log, 'item A receives only the ordinary empty-stack sentinel').toBe('WARNING: ordinary-sentinel')
  expect(itemA.blocks._log, 'busy line never enters item A log').not.toContain('app: busy')
  expect(itemA.blocks._log, 'ticker diagnostic never enters item A log').not.toContain('; box ')
  expect(itemA.blocks._log, 'item B label never leaks into item A log').not.toContain('İstanbul')

  expect(h.nativeWarns, 'native console gets busy line, ticker diagnostic, and sentinel once each').toEqual([
    [expectedBusy],
    [expectedTicker],
    ['ordinary-sentinel'],
  ])
  expect(h.consoleRecord.lines.map(l => ({ level: l.level, item: l.item, text: l.text }))).toEqual([
    { level: 'warn', item: null, text: expectedBusy },
    { level: 'warn', item: null, text: expectedTicker },
    { level: 'warn', item: null, text: 'ordinary-sentinel' },
  ])
  expect(sanitizeText(expectedBusy)).toBe(expectedBusy)
  expect(sanitizeText(expectedTicker)).toBe(expectedTicker)

  // Part B: startup replay — order preserved, no double native warn, and uid ownership respected
  const hBoot = createRouteHarness()
  hBoot.user = null
  hBoot.route.installStartupConsole()
  hBoot.fakeConsole.warn('early-pre-user')
  hBoot.user = { uid: 'uid-cached-A' }
  hBoot.addItem('idEarly', { label: '#early', labelText: '#early', labelUnique: true })
  hBoot.route._item('idEarly').invoke(() => {
    hBoot.t += 1200
  })
  hBoot.fakeConsole.warn('early-cached-A')
  expect(hBoot.nativeWarns.length, 'three native warns emitted once during startup').toBe(3)

  hBoot.route.finishConsoleMount()
  expect(hBoot.nativeWarns.length, 'replay never double-emits to native console').toBe(3)
  expect(hBoot.consoleRecord.lines.map(l => l.text)).toEqual([
    'early-pre-user',
    'app: busy 1200 ms: #early x1 1200 ms (box 0 ms)',
    'early-cached-A',
  ])
  expect(hBoot.route.consoleLog.map((e: any) => e.text), 'busy line never enters consoleLog on replay').toEqual([
    'early-pre-user',
    'early-cached-A',
  ])

  // Generic diagnostic line via _warn_diagnostic reaches native warn + consoleRecord (item: null), never consoleLog
  const hDiag = createRouteHarness()
  hDiag.user = { uid: 'uid-owner' }
  const bootDiagWin: Record<string, any> = {}
  hDiag.route.installStartupConsole(bootDiagWin)
  expect(Object.getOwnPropertyDescriptor(bootDiagWin, '_warn_diagnostic')).toMatchObject({
    writable: false,
    configurable: false,
    enumerable: false,
  })
  bootDiagWin._warn_diagnostic('scroller body pending')
  expect(hDiag.nativeWarns).toEqual([['scroller body pending']])
  hDiag.route.finishConsoleMount()
  expect(hDiag.nativeWarns.length, 'replay never double-emits diagnostic line').toBe(1)
  expect(hDiag.consoleRecord.lines.map(l => ({ level: l.level, item: l.item, text: l.text }))).toEqual([
    { level: 'warn', item: null, text: 'scroller body pending' },
  ])
  expect(hDiag.route.consoleLog).toEqual([])

  // Confirming a different account empties the cached-user startup lines (including the busy line)
  const keyB: ConsoleKey = { uid: 'uid-confirmed-B', v1: true, gen: 1, slot: {} }
  let encryptedPlain = ''
  const readB = await hBoot.consoleRecord.prepare(
    () => keyB,
    async plain => {
      encryptedPlain = plain
      return 'cipher-B'
    }
  )
  expect(readB?.()).toBe('cipher-B')
  expect(JSON.parse(encryptedPlain)).toEqual([])
})

test('fault 2 regression: busyItemLabel uses labelTextOf for unique labels (no leaked prose after İ) and id: otherwise', () => {
  const h = createRouteHarness()
  h.addItem('u1', {
    label: '#İstanbul/İzmir%c%s%o'.toLowerCase(),
    labelText: '#İstanbul/İzmir%c%s%o t',
    labelUnique: true,
    name: '#İstanbul/İzmir%c%s%o t',
  })
  h.addItem('u2', {
    label: '#p/İİİİΣ'.toLowerCase(),
    labelText: '#p/İİİİΣ:a b',
    labelUnique: true,
    name: '#p/İİİİΣ:a b',
  })
  h.addItem('dup', { label: '#dup', labelText: '#dup', labelUnique: false, name: 'id:dup' })
  h.addItem('unlabeled', { label: '', labelText: '', labelUnique: false, name: 'id:unlabeled' })

  expect(h.route.busyItemLabel('u1')).toBe('#İstanbul/İzmir%c%s%o')
  expect(h.route.busyItemLabel('u2')).toBe('#p/İİİİΣ')
  expect(h.route.busyItemLabel('dup')).toBe('id:dup')
  expect(h.route.busyItemLabel('unlabeled')).toBe('id:unlabeled')
  expect(h.route.busyItemLabel('deleted_id')).toBe('id:deleted_id')
})

test('point 6 regression: dispatch_task and start time synchronous pre-await bodies without changing stack, errors, or awaiting across promises', async () => {
  const h = createRouteHarness()
  h.route.installStartupConsole()
  h.route.finishConsoleMount()
  h.addItem('t1', { label: '#task_item', labelText: '#task_item', labelUnique: true })
  h.addItem('s1', { label: '#async_item', labelText: '#async_item', labelUnique: true })

  // 1. Synchronous dispatch_task func: timed under item label without pushing evalStack
  let stackInsideTask: string[] = ['unset']
  let doneOut: unknown = null
  const task = h.route._item('t1').dispatch_task(
    'work',
    () => {
      stackInsideTask = h.route.evalStack.slice()
      h.t += 1200
      return 'ok'
    },
    0
  )
  task._on_done = (out: unknown) => {
    doneOut = out
  }
  await h.flushTimers()
  expect(stackInsideTask, 'evalStack stays unchanged (empty) inside dispatch_task func').toEqual([])
  expect(doneOut).toBe('ok')
  expect(h.nativeWarns).toEqual([['app: busy 1200 ms: #task_item x1 1200 ms (box 0 ms)']])

  // 2. Async dispatch_task func: times ONLY pre-await sync body, never across pending promise
  h.t += BUSY_QUIET_MS
  h.nativeWarns.length = 0
  let resolveAsyncTask!: () => void
  const taskAsync = h.route._item('t1').dispatch_task(
    'async_work',
    async () => {
      h.t += 1100
      await new Promise<void>(r => {
        resolveAsyncTask = r
      })
      return 'after-await'
    },
    0
  )
  let asyncDone: unknown = null
  taskAsync._on_done = (out: unknown) => {
    asyncDone = out
  }
  await h.flushTimers()
  // Warning emitted already at the first await — BEFORE the promise resolves!
  expect(h.nativeWarns).toEqual([['app: busy 1100 ms: #task_item x1 1100 ms (box 0 ms)']])
  h.t += 5000 // pending wait time must NOT be timed
  resolveAsyncTask()
  await h.drainMicrotasks()
  expect(asyncDone).toBe('after-await')
  expect(h.nativeWarns.length).toBe(1)

  // 3. Throwing sync dispatch_task func: still routes to _on_error while recording busy time
  h.t += BUSY_QUIET_MS
  h.nativeWarns.length = 0
  let caughtErr: unknown = null
  const taskErr = h.route._item('t1').dispatch_task(
    'boom',
    () => {
      h.t += 1300
      throw new Error('task-failed')
    },
    0
  )
  taskErr._on_error = (e: unknown) => {
    caughtErr = e
  }
  await h.flushTimers()
  expect((caughtErr as Error)?.message).toBe('task-failed')
  expect(h.nativeWarns).toEqual([['app: busy 1300 ms: #task_item x1 1300 ms (box 0 ms)']])

  // 4. _Item.start(async_func): times ONLY pre-await sync body, never across pending promise
  h.t += BUSY_QUIET_MS
  h.nativeWarns.length = 0
  let resolveStart!: () => void
  const startPromise = h.route._item('s1').start(async () => {
    h.t += 1250
    await new Promise<void>(r => {
      resolveStart = r
    })
    return 'start-out'
  })
  await h.drainMicrotasks()
  expect(h.nativeWarns).toEqual([['app: busy 1250 ms: #async_item x1 1250 ms (box 0 ms)']])
  h.t += 5000 // pending wait time must NOT be timed
  resolveStart()
  expect(await startPromise).toBe('start-out')
  expect(h.nativeWarns.length).toBe(1)
})

test('hidden-window suffix: present only when isHidden() is true', () => {
  const hVis = harness({ hidden: false })
  hVis.run('#work', 1050)
  expect(hVis.warns).toEqual(['app: busy 1050 ms: #work x1 1050 ms'])

  const hHid = harness({ hidden: true })
  hHid.run('#work', 1050)
  expect(hHid.warns).toEqual(['app: busy 1050 ms: #work x1 1050 ms (window hidden)'])
})

test('ring capacity bounds memory and sink throws do not propagate', () => {
  const h = harness({ ringSize: 4 })
  for (let i = 0; i < 6; i++) h.run(`#p${i}`, 200) // ring keeps last 4 -> 800 ms < 1000
  expect(h.warns).toEqual([])
  h.run('#p6', 400) // last 4: 200+200+200+400 = 1000 ms
  expect(h.warns.length).toBe(1)
  expect(h.warns[0]).toContain('app: busy 1000 ms: #p6 x1 400 ms')

  // Throwing sink never disrupts caller
  let t = 0
  const throwing = createBusyRecord({
    now: () => t,
    warn: () => {
      throw new Error('sink failed')
    },
  })
  throwing.start('#x')
  t += 1200
  expect(() => throwing.end()).not.toThrow()
})

test('busy_record module references no browser or Node globals and fixed step labels never collide with item names', () => {
  const srcPath = join(dirname(fileURLToPath(import.meta.url)), '../../src/busy_record.ts')
  const code = readFileSync(srcPath, 'utf8')
    .replace(/\/\/[^\n]*/g, '')
    .replace(/'[^']*'/g, "''")
  expect(code).not.toMatch(/\b(window|document|console|performance|Date|setTimeout|setInterval|globalThis)\b/)
  const steps = Object.values(BUSY_STEPS)
  expect(steps.length).toBeLessThanOrEqual(5)
  for (const step of steps) {
    expect(step.startsWith('#')).toBe(false)
    expect(step.startsWith('id:')).toBe(false)
  }
})

test('dialog timer and route replace_dialog: nested reentry, throws, recovery, clock failures, plain call, iOS warning outside timer, and pre-init placement', () => {
  // Placement check: after ios init and before initialization executor (covers alert(server_error))
  const iosPos = routeSource.indexOf('const ios = isIOS()')
  const dlgPos = routeSource.indexOf('const replace_dialog = method =>')
  const initPos = routeSource.indexOf('let initialization')
  expect(iosPos).toBeGreaterThan(0)
  expect(dlgPos).toBeGreaterThan(iosPos)
  expect(initPos).toBeGreaterThan(dlgPos)
  expect(routeSource).toContain("Object.defineProperty(window, '_dialog_ms', { get: () => dialogTimer.ms() })")

  // Pure timer: nested reentry, throwing inner/outer + recovery, throwing/non-finite/decreasing clock
  let t = 100
  let clockMode: 'ok' | 'throwStart' | 'throwEnd' | 'nan' | 'back' = 'ok'
  let calls = 0
  const timer = createDialogTimer(() => {
    calls++
    if (clockMode === 'throwStart' && calls % 2 === 1) throw new Error('clock-start')
    if (clockMode === 'throwEnd' && calls % 2 === 0) throw new Error('clock-end')
    if (clockMode === 'nan') return NaN
    return t
  })
  // Nested reentry counts outer span once (not inner + outer)
  const nestedOut = timer.time(() => {
    t += 200
    const inner = timer.time(() => {
      t += 300
      return false
    })
    t += 100
    return inner
  })
  expect(nestedOut).toBe(false)
  expect(timer.ms()).toBe(600)

  // Throwing inner + outer cleans up depth in finally and recovers on the next call
  expect(() =>
    timer.time(() => {
      t += 50
      timer.time(() => {
        t += 150
        throw new Error('inner-boom')
      })
    })
  ).toThrow('inner-boom')
  expect(timer.ms()).toBe(800)
  expect(timer.time(() => { t += 100; return null })).toBeNull()
  expect(timer.ms()).toBe(900)

  // Failed timing reads never prevent the call or mask return/exception, and recover cleanly
  calls = 0
  clockMode = 'throwStart'
  expect(timer.time(() => { t += 250; return false })).toBe(false)
  expect(timer.ms()).toBe(900)
  calls = 0
  clockMode = 'throwEnd'
  expect(() => timer.time(() => { t += 250; throw new Error('orig-err') })).toThrow('orig-err')
  expect(timer.ms()).toBe(900)
  clockMode = 'nan'
  expect(timer.time(() => { t += 250; return 'ok' })).toBe('ok')
  expect(timer.ms()).toBe(900)
  clockMode = 'ok'
  expect(timer.time(() => { t -= 50; return 'back' })).toBe('back')
  expect(timer.ms()).toBe(900)
  expect(timer.time(() => { t += 150; return 'recovered' })).toBe('recovered')
  expect(timer.ms()).toBe(1050)

  // Real route replace_dialog across alert, confirm, prompt
  const h = createRouteHarness()
  const seen: { method: string; recv: unknown; argCount: number; args: unknown[] }[] = []
  const fakeWin: Record<string, any> = {
    alert(...args: unknown[]) {
      seen.push({ method: 'alert', recv: this, argCount: arguments.length, args })
      h.t += 400
      String(args[0]) // triggers toString coercion inside native alert
      return undefined
    },
    confirm(...args: unknown[]) {
      seen.push({ method: 'confirm', recv: this, argCount: arguments.length, args })
      h.t += 300
      return false
    },
    prompt(...args: unknown[]) {
      seen.push({ method: 'prompt', recv: this, argCount: arguments.length, args })
      h.t += 200
      return null
    },
  }
  const origWarn = h.fakeConsole.warn
  h.fakeConsole.warn = (...args: unknown[]) => {
    h.t += 500 // iOS warning must stay outside the timer
    origWarn(...args)
  }
  h.route.installDialogs(fakeWin, true)

  // Borrowed confirm discards receiver, preserves false, keeps iOS warn outside timer
  const borrowed = { c: fakeWin.confirm }
  expect(borrowed.c('q')).toBe(false)
  expect(h.route.dialogTimer.ms()).toBe(300)
  expect(seen[0]).toEqual({ method: 'confirm', recv: undefined, argCount: 1, args: ['q'] })

  // Prompt preserves 0-arg call and null return
  expect(fakeWin.prompt()).toBeNull()
  expect(h.route.dialogTimer.ms()).toBe(500)
  expect(seen[1]).toEqual({ method: 'prompt', recv: undefined, argCount: 0, args: [] })

  // String coercion reentry into confirm counts outer alert span once
  expect(
    fakeWin.alert({
      toString() {
        fakeWin.confirm('nested')
        return 'coerced'
      },
    })
  ).toBeUndefined()
  // Outer alert (+400) + nested iOS warn (+500 inside outer alert) + nested confirm (+300) = 1200 once
  expect(h.route.dialogTimer.ms()).toBe(1700)
  expect(h.nativeWarns.length).toBe(4)
})

test('busy record with boxMs: earlier-piece example, trigger sum not inflated, gap, expiry, eviction, 4th label, single rounding, zero extra clock reads', () => {
  // 1. Box time is NOT added to trigger sum: 600 ms piece with 500 ms box stays silent (< 1,000 ms)
  const hQuiet = harness({ box: true })
  hQuiet.rec.start('#work')
  hQuiet.t += 100
  hQuiet.box(500)
  hQuiet.rec.end()
  expect(hQuiet.warns).toEqual([])
  // A piece with no dialog still reads clock exactly twice
  const readsBefore = hQuiet.clockReads
  hQuiet.rec.start('#nodlg')
  hQuiet.t += 50
  hQuiet.rec.end()
  expect(hQuiet.clockReads - readsBefore).toBe(2)

  // 2. Feedback example: 700 ms box in first piece + 400 ms search -> busy 1100 ms and (box 700 ms)
  const hEx = harness({ box: true })
  hEx.rec.start('#first')
  hEx.box(700)
  hEx.rec.end()
  expect(hEx.warns).toEqual([])
  hEx.rec.start(BUSY_STEPS.search)
  hEx.t += 400
  hEx.rec.end()
  expect(hEx.warns).toEqual(['app: busy 1100 ms: #first x1 700 ms; search x1 400 ms (box 700 ms)'])

  // 3. Single 4.9 s call keeps full duration and box time
  hEx.t += BUSY_QUIET_MS
  hEx.rec.start('#click')
  hEx.box(4900)
  hEx.rec.end()
  expect(hEx.warns[1]).toBe('app: busy 4900 ms: #click x1 4900 ms (box 4900 ms)')

  // 4. Dialog in gap between pieces contributes 0 and does not trigger
  const hGap = harness({ box: true })
  hGap.rec.start('#a')
  hGap.t += 600
  hGap.rec.end()
  hGap.box(1200) // between pieces!
  expect(hGap.warns).toEqual([])
  hGap.rec.start('#b')
  hGap.t += 500
  hGap.rec.end()
  expect(hGap.warns).toEqual(['app: busy 1100 ms: #a x1 600 ms; #b x1 500 ms (box 0 ms)'])

  // 5. Expiry: earlier piece with box slides out after 2 s -> later burst says (box 0 ms)
  const hExp = harness({ box: true })
  hExp.rec.start('#old')
  hExp.box(500)
  hExp.rec.end()
  hExp.t += BUSY_WINDOW_MS + 1
  hExp.rec.start('#fresh')
  hExp.t += 1000
  hExp.rec.end()
  expect(hExp.warns).toEqual(['app: busy 1000 ms: #fresh x1 1000 ms (box 0 ms)'])

  // 6. Eviction: oldest slot's box time drops out when ring capacity is exceeded
  const hEvict = harness({ box: true, ringSize: 3 })
  hEvict.rec.start('#p0'); hEvict.box(300); hEvict.rec.end() // evicted when #p3 enters
  hEvict.rec.start('#p1'); hEvict.t += 300; hEvict.rec.end()
  hEvict.rec.start('#p2'); hEvict.t += 200; hEvict.box(100); hEvict.rec.end()
  expect(hEvict.warns).toEqual([]) // 300 + 300 + 300 = 900
  hEvict.rec.start('#p3'); hEvict.t += 400; hEvict.rec.end() // live: p1(300,0) + p2(300,100) + p3(400,0) = 1000
  expect(hEvict.warns).toEqual(['app: busy 1000 ms: #p3 x1 400 ms; #p1 x1 300 ms; #p2 x1 300 ms (box 100 ms)'])

  // 7. Labels outside top 3 contribute box time, and fractional box deltas round once
  const hTop = harness({ box: true })
  hTop.rec.start('#first'); hTop.t += 350; hTop.rec.end()
  hTop.rec.start('#second'); hTop.box(300.4); hTop.rec.end()
  hTop.rec.start('#third'); hTop.t += 200; hTop.rec.end()
  hTop.rec.start('#fourth'); hTop.box(150.4); hTop.rec.end() // 4th label (omitted from top 3); 300.4 + 150.4 = 450.8 -> 451
  expect(hTop.warns).toEqual(['app: busy 1001 ms: #first x1 350 ms; #second x1 300 ms; #third x1 200 ms (box 451 ms)'])
})

test('formatBusyLine with box suffix: budgets both suffixes under 200 units and produces all six synthetic shapes', () => {
  const longEntries = [
    { label: cleanBusyLabel('e'.repeat(30) + '\u{1F600}' + 'z'.repeat(10)), count: 1234, ms: 60000 },
    { label: cleanBusyLabel('#' + 'b'.repeat(50)), count: 2345, ms: 40000 },
    { label: cleanBusyLabel('#' + 'c'.repeat(50)), count: 3456, ms: 23456 },
  ]
  const bothLong = formatBusyLine(123456, longEntries, true, 78900)
  expect(bothLong.length).toBeLessThanOrEqual(BUSY_LINE_MAX)
  expect(bothLong.endsWith(' (box 78900 ms) (window hidden)')).toBe(true)
  expect(/[\p{Cc}\p{Cs}]/u.test(bothLong)).toBe(false)
  expect(sanitizeText(bothLong)).toBe(bothLong)

  const zeroLong = formatBusyLine(123456, longEntries, false, 0)
  expect(zeroLong.length).toBeLessThanOrEqual(BUSY_LINE_MAX)
  expect(zeroLong.endsWith(' (box 0 ms)')).toBe(true)
  expect(sanitizeText(zeroLong)).toBe(zeroLong)

  // Six synthetic shapes for reader parity (absent, zero, positive x visible, hidden)
  const sample = [
    { label: '#work', count: 1, ms: 700 },
    { label: BUSY_STEPS.search, count: 1, ms: 400 },
  ]
  const shapes = [
    formatBusyLine(1100, sample, false),
    formatBusyLine(1100, sample, true),
    formatBusyLine(1100, sample, false, 0),
    formatBusyLine(1100, sample, true, 0),
    formatBusyLine(1100, sample, false, 700),
    formatBusyLine(1100, sample, true, 700),
  ]
  expect(shapes).toEqual([
    'app: busy 1100 ms: #work x1 700 ms; search x1 400 ms',
    'app: busy 1100 ms: #work x1 700 ms; search x1 400 ms (window hidden)',
    'app: busy 1100 ms: #work x1 700 ms; search x1 400 ms (box 0 ms)',
    'app: busy 1100 ms: #work x1 700 ms; search x1 400 ms (box 0 ms) (window hidden)',
    'app: busy 1100 ms: #work x1 700 ms; search x1 400 ms (box 700 ms)',
    'app: busy 1100 ms: #work x1 700 ms; search x1 400 ms (box 700 ms) (window hidden)',
  ])
  for (const s of shapes) expect(sanitizeText(s)).toBe(s)
})

test('_warn_diagnostic handover: installed after replay_log/consoleRecord, locks flags, drains app.html stub once in order, and resists bad handovers', async () => {
  // 1. Placement in src/routes/index.svelte: installed once after consoleRecord & replay_log, before server_warning
  const propToken = "Object.defineProperty(window, '_warn_diagnostic'"
  const firstProp = routeSource.indexOf(propToken)
  expect(firstProp, '_warn_diagnostic defined in route').toBeGreaterThan(-1)
  expect(routeSource.indexOf(propToken, firstProp + 1), 'defined in exactly one location').toBe(-1)
  expect(firstProp, 'defined after consoleRecord').toBeGreaterThan(routeSource.indexOf('const consoleRecord = createConsoleRecord()'))
  expect(firstProp, 'defined after replay_log setup').toBeGreaterThan(routeSource.indexOf('replay_log = []'))
  expect(firstProp, 'defined before server_warning').toBeLessThan(routeSource.indexOf('if (server_warning)'))

  // Extract the actual head script from src/app.html
  const appHtml = readFileSync(resolve(process.cwd(), 'src/app.html'), 'utf8')
  const vpTag = appHtml.match(/<meta name="viewport"(?=[\s/>])[^>]*>/)![0]
  const headScript = appHtml.slice(appHtml.indexOf(vpTag) + vpTag.length).match(/^\s*<script>([\s\S]*?)<\/script>/)![1]
  const runHeadStub = (href = 'https://olcan.com/') => {
    const win: Record<string, any> = {}
    runInNewContext(headScript, {
      self: win,
      top: win,
      location: { href, origin: 'https://olcan.com' },
      document: {
        documentElement: { hasAttribute: (k: string) => k === 'data-mindpage-edges', dataset: {} },
        querySelector: () => null,
      },
    })
    return win
  }
  const runShellScript = (win: Record<string, any>, line: unknown) =>
    runInNewContext(
      `(() => { try{if(typeof window._warn_diagnostic==='function'){var r=window._warn_diagnostic(line);if(r&&typeof r.catch==='function')r.catch(function(){});}}catch(_){}return true; })()`,
      { window: win, line }
    )

  const line200 = 'wkstop1 ' + 'a'.repeat(192)
  const line201 = 'wkstop1 ' + 'x'.repeat(193)
  const earlyValid = [line200, 'wkstop1 at=2 second', 'wkstop1 at=3 third', 'wkstop1 at=4 fourth']
  const earlyExcess = 'wkstop1 at=5 fifth'
  const earlyInputs: unknown[] = [
    null,
    123,
    new String('wkstop1 boxed'),
    'generic-before-route',
    'wkstop1 ',
    'wkstop1   ',
    'wkstop1 a\nb',
    'wkstop1 caf\u00e9',
    line201,
    ...earlyValid,
    earlyExcess,
  ]

  // 2. Direct inspection on a separate stub pins the intake cap independently of drain truncation
  const separateWin = runHeadStub('https://olcan.com/#item')
  for (const input of earlyInputs) expect(runShellScript(separateWin, input)).toBe(true)
  const separateStub = Object.getOwnPropertyDescriptor(separateWin, '_warn_diagnostic')?.value
  expect(separateStub.take(), 'separate stub intake capped at 4 valid lines').toEqual(earlyValid)
  expect(separateStub.take(), 'separate stub second take() returns []').toEqual([])
  separateStub('wkstop1 after-separate-take')
  expect(separateStub.take(), 'separate stub ignores calls after take()').toEqual([])

  // 3. Full startup handover -> queued call -> onMount replay -> ready call -> encrypted publish
  const win = runHeadStub('https://olcan.com/')
  const oldStub = Object.getOwnPropertyDescriptor(win, '_warn_diagnostic')?.value
  for (const input of earlyInputs) expect(runShellScript(win, input)).toBe(true)

  const h = createRouteHarness({ marked: true })
  h.user = null // identity unresolved at client init
  h.route.installStartupConsole(win, true)

  const postDesc = Object.getOwnPropertyDescriptor(win, '_warn_diagnostic')
  expect(postDesc, 'real hook explicitly locked after replacing configurable stub').toMatchObject({
    writable: false,
    configurable: false,
    enumerable: false,
  })
  expect(postDesc?.value, 'stub replaced, not retained').not.toBe(oldStub)
  expect((postDesc?.value as any).take, 'real hook exposes no take()').toBeUndefined()
  expect(Object.keys(win), 'real hook is non-enumerable').not.toContain('_warn_diagnostic')

  // Stale retained stub reference does nothing after handover
  oldStub('wkstop1 stale-after-handover')
  expect(oldStub.take(), 'retained stub second take() is empty').toEqual([])

  expect(h.nativeWarns, '4 early lines drained to native warn once each').toEqual(earlyValid.map(l => [l]))

  // Queued call during startup (replay_log active) accepts generic non-wkstop1 strings
  win._warn_diagnostic('queued generic startup diagnostic')
  expect(h.nativeWarns.length).toBe(5)

  h.route.finishConsoleMount()
  expect(h.nativeWarns.length, 'replay never double-warns drained or queued lines').toBe(5)

  // Ready call after console mount
  h.user = { uid: 'uid-owner' }
  win._warn_diagnostic('ready generic post-mount diagnostic')
  expect(h.nativeWarns.length).toBe(6)

  const expectedAll = [...earlyValid, 'queued generic startup diagnostic', 'ready generic post-mount diagnostic']
  expect(h.consoleRecord.lines.map(l => ({ level: l.level, item: l.item, text: l.text }))).toEqual(
    expectedAll.map(text => ({ level: 'warn', item: null, text }))
  )
  expect(h.route.consoleLog, 'diagnostic lines never enter consoleLog').toEqual([])

  // Unowned drained lines reach the first writable account under console_record.ts
  let published = ''
  const keyOwner: ConsoleKey = { uid: 'uid-owner', v1: true, gen: 1, slot: {} }
  const readOwner = await h.consoleRecord.prepare(
    () => keyOwner,
    async plain => {
      published = plain
      return 'cipher-owner'
    }
  )
  expect(readOwner?.()).toBe('cipher-owner')
  expect((JSON.parse(published) as Array<{ text: string }>).map(l => l.text)).toEqual(expectedAll)

  // 4. Explicit locking against an ordinary pre-existing assignment (writable/configurable/enumerable all true)
  const ordWin: Record<string, any> = {}
  const ordFn = () => {}
  ordWin._warn_diagnostic = ordFn
  expect(Object.getOwnPropertyDescriptor(ordWin, '_warn_diagnostic')).toMatchObject({
    writable: true,
    configurable: true,
    enumerable: true,
  })
  const hOrd = createRouteHarness({ marked: false })
  hOrd.route.installStartupConsole(ordWin, false)
  const ordDesc = Object.getOwnPropertyDescriptor(ordWin, '_warn_diagnostic')
  expect(ordDesc, 'all three flags locked even over ordinary assignment').toMatchObject({
    writable: false,
    configurable: false,
    enumerable: false,
  })
  expect(ordDesc?.value).not.toBe(ordFn)
  ordWin._warn_diagnostic('after ordinary assignment')
  hOrd.route.finishConsoleMount()
  expect(hOrd.consoleRecord.lines.map(l => l.text)).toEqual(['after ordinary assignment'])

  // 5. Gating: neither nativeShellAtLoad=false nor missing marker calls take(), yet real hook still installs
  for (const [label, nativeShell, marked] of [
    ['non-native with marker', false, true],
    ['native without marker', true, false],
  ] as const) {
    let takeCalls = 0
    const gWin: Record<string, any> = {}
    const fakeStub: any = () => {}
    fakeStub.take = () => {
      takeCalls++
      return ['wkstop1 gated']
    }
    Object.defineProperty(gWin, '_warn_diagnostic', { value: fakeStub, writable: false, configurable: true, enumerable: false })
    const hGate = createRouteHarness({ marked })
    hGate.route.installStartupConsole(gWin, nativeShell)
    expect(takeCalls, `${label}: take() not called`).toBe(0)
    expect(Object.getOwnPropertyDescriptor(gWin, '_warn_diagnostic')).toMatchObject({
      writable: false,
      configurable: false,
      enumerable: false,
    })
    expect(gWin._warn_diagnostic).not.toBe(fakeStub)
    gWin._warn_diagnostic('generic works on every client')
    hGate.route.finishConsoleMount()
    expect(hGate.consoleRecord.lines.map(l => l.text)).toEqual(['generic works on every client'])
  }

  // 6. Install-before-take ordering + drain-side re-bounding and re-validation
  const drainCases: Array<{ label: string; batch: unknown[]; expected: string[] }> = [
    {
      label: 'oversized batch capped to 4',
      batch: ['wkstop1 1', 'wkstop1 2', 'wkstop1 3', 'wkstop1 4', 'wkstop1 5', 'wkstop1 6'],
      expected: ['wkstop1 1', 'wkstop1 2', 'wkstop1 3', 'wkstop1 4'],
    },
    {
      label: '200 kept, 201 and wrong prefix dropped',
      batch: [line200, line201, 'not-wkstop1', 'wkstop1 ok'],
      expected: [line200, 'wkstop1 ok'],
    },
    {
      label: 'non-primitive, blank payload, and control chars dropped',
      batch: [123, new String('wkstop1 boxed'), 'wkstop1   ', 'wkstop1 a\nb'],
      expected: [],
    },
    {
      label: 'non-ASCII, DEL, empty payload dropped; boundary printable ASCII kept',
      batch: ['wkstop1 caf\u00e9', 'wkstop1 a\x7fb', 'wkstop1 ', 'wkstop1 !~'],
      expected: ['wkstop1 !~'],
    },
  ]
  for (const dc of drainCases) {
    const dWin: Record<string, any> = {}
    let hookLockedDuringTake = false
    const customStub: any = () => {}
    customStub.take = () => {
      const d = Object.getOwnPropertyDescriptor(dWin, '_warn_diagnostic')
      hookLockedDuringTake =
        !!d && d.value !== customStub && d.writable === false && d.configurable === false && d.enumerable === false
      return dc.batch
    }
    Object.defineProperty(dWin, '_warn_diagnostic', { value: customStub, writable: false, configurable: true, enumerable: false })
    const hDrain = createRouteHarness({ marked: true })
    hDrain.route.installStartupConsole(dWin, true)
    hDrain.route.finishConsoleMount()
    expect(hookLockedDuringTake, `${dc.label}: real hook installed and locked before take()`).toBe(true)
    expect(hDrain.consoleRecord.lines.map(l => l.text), dc.label).toEqual(dc.expected)
  }

  // 7. Missing, non-function, accessor, or throwing handovers leave startup working
  let getterCalled = 0
  let nonFnTakeCalled = 0
  const hostileSetups: Array<{ label: string; setup: (w: Record<string, any>) => void }> = [
    {
      label: 'throwing accessor descriptor (getOwnPropertyDescriptor avoids invoking getter)',
      setup: w =>
        Object.defineProperty(w, '_warn_diagnostic', {
          get() {
            getterCalled++
            throw new Error('getter boom')
          },
          configurable: true,
        }),
    },
    {
      label: 'throwing take getter',
      setup: w => {
        const s: any = () => {}
        Object.defineProperty(s, 'take', { get() { throw new Error('take getter boom') } })
        Object.defineProperty(w, '_warn_diagnostic', { value: s, configurable: true })
      },
    },
    {
      label: 'throwing take()',
      setup: w => {
        const s: any = () => {}
        s.take = () => { throw new Error('take call boom') }
        Object.defineProperty(w, '_warn_diagnostic', { value: s, configurable: true })
      },
    },
    {
      label: 'non-array take() result',
      setup: w => {
        const s: any = () => {}
        s.take = () => 'wkstop1 not-array'
        Object.defineProperty(w, '_warn_diagnostic', { value: s, configurable: true })
      },
    },
    {
      label: 'array with throwing element getter',
      setup: w => {
        const s: any = () => {}
        const arr: any[] = []
        Object.defineProperty(arr, 0, { get() { throw new Error('index boom') }, enumerable: true })
        arr.length = 1
        s.take = () => arr
        Object.defineProperty(w, '_warn_diagnostic', { value: s, configurable: true })
      },
    },
    {
      label: 'non-function object with take()',
      setup: w => {
        Object.defineProperty(w, '_warn_diagnostic', {
          value: { take: () => { nonFnTakeCalled++; return ['wkstop1 nope'] } },
          configurable: true,
        })
      },
    },
  ]
  for (const hs of hostileSetups) {
    const hWin: Record<string, any> = {}
    hs.setup(hWin)
    const hHostile = createRouteHarness({ marked: true })
    expect(() => hHostile.route.installStartupConsole(hWin, true), hs.label).not.toThrow()
    expect(Object.getOwnPropertyDescriptor(hWin, '_warn_diagnostic'), hs.label).toMatchObject({
      writable: false,
      configurable: false,
      enumerable: false,
    })
    hWin._warn_diagnostic('post-hostile ok')
    hHostile.route.finishConsoleMount()
    expect(hHostile.consoleRecord.lines.map(l => l.text), hs.label).toEqual(['post-hostile ok'])
  }
  expect(getterCalled, 'descriptor read never invoked throwing getter').toBe(0)
  expect(nonFnTakeCalled, 'non-function stub take() never invoked').toBe(0)
})
