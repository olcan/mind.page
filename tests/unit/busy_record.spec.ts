import { expect, test } from '@playwright/test'
import { readFileSync } from 'node:fs'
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
  formatBusyLine,
} from '../../src/busy_record.js'
import { labelTextOf } from '../../src/child_tags.js'
import { createConsoleRecord, sanitizeText, type ConsoleKey } from '../../src/console_record.js'

function harness(opts: { hidden?: boolean; ringSize?: number } = {}) {
  let t = 0
  let clockReads = 0
  let hidden = opts.hidden ?? false
  const warns: string[] = []
  const rec = createBusyRecord({
    now: () => {
      clockReads++
      return t
    },
    warn: line => warns.push(line),
    isHidden: () => hidden,
    ringSize: opts.ringSize,
  })
  const run = (label: string, ms: number) => {
    rec.start(label)
    t += ms
    rec.end()
  }
  return {
    rec,
    warns,
    run,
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
  /      \/\/ set up replay log until \.console is set up in onMount[\s\S]*?\n      \}\)/,
  'startup replay_log setup'
)
const postInitConsoleSlice = extractRoute(
  /          let replay = true, replayUid: string \| null = null[\s\S]*?\n          replay = false/,
  'post-init console wrapper and replay'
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
  const installStartupConsole = () => {
${startupConsoleSlice}
  }
  const finishConsoleMount = () => {
${postInitConsoleSlice}
  }
  return {
    busyRecord,
    busyItemLabel,
    warnDiagnostic,
    withBusy,
    evalStack,
    consoleLog,
    _item,
    installStartupConsole,
    finishConsoleMount,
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
  'consoleRecord',
  'getUser',
  routeCompiled.replace(/\buser\?\.uid\b/g, 'getUser()?.uid')
)

function createRouteHarness() {
  let t = 0
  let hidden = false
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
    set user(u: { uid: string } | null) {
      currentUser = u
    },
  }
}

test('fault 1 regression: busy line reaches native warn and consoleRecord once, never item write_log, and keeps startup replay order and ownership', async () => {
  // Part A: post-init — item A awaits while item B triggers busy warning + ordinary empty-stack sentinel
  const h = createRouteHarness()
  h.route.installStartupConsole()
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

  h.route._item('idB').invoke(() => {
    h.t += 1200
  })
  h.fakeConsole.warn('ordinary-sentinel')
  releaseA()
  await runA
  await h.drainMicrotasks()

  const expectedBusy = 'app: busy 1200 ms: #İstanbul/İzmir%c%s%o x1 1200 ms'
  expect(itemA.blocks._log, 'item A receives the ordinary empty-stack sentinel').toBe('WARNING: ordinary-sentinel')
  expect(itemA.blocks._log, 'busy line never enters item A log').not.toContain('app: busy')
  expect(itemA.blocks._log, 'item B label never leaks into item A log').not.toContain('İstanbul')

  expect(h.nativeWarns, 'native console gets busy line (1 arg) and sentinel once each').toEqual([
    [expectedBusy],
    ['ordinary-sentinel'],
  ])
  expect(h.consoleRecord.lines.map(l => ({ level: l.level, item: l.item, text: l.text }))).toEqual([
    { level: 'warn', item: null, text: expectedBusy },
    { level: 'warn', item: null, text: 'ordinary-sentinel' },
  ])
  expect(sanitizeText(expectedBusy)).toBe(expectedBusy)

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
    'app: busy 1200 ms: #early x1 1200 ms',
    'early-cached-A',
  ])
  expect(hBoot.route.consoleLog.map((e: any) => e.text), 'busy line never enters consoleLog on replay').toEqual([
    'early-pre-user',
    'early-cached-A',
  ])

  // Generic diagnostic line via warnDiagnostic reaches native warn + consoleRecord (item: null), never consoleLog
  const hDiag = createRouteHarness()
  hDiag.user = { uid: 'uid-owner' }
  hDiag.route.installStartupConsole()
  hDiag.route.warnDiagnostic('scroller body pending')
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
  expect(h.nativeWarns).toEqual([['app: busy 1200 ms: #task_item x1 1200 ms']])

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
  expect(h.nativeWarns).toEqual([['app: busy 1100 ms: #task_item x1 1100 ms']])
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
  expect(h.nativeWarns).toEqual([['app: busy 1300 ms: #task_item x1 1300 ms']])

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
  expect(h.nativeWarns).toEqual([['app: busy 1250 ms: #async_item x1 1250 ms']])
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
