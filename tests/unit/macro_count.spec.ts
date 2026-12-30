import { expect, test } from '@playwright/test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import ts from 'typescript'
import { createConsoleRecord, sanitizeText } from '../../src/console_record.js'
import {
  createMacroCount,
  formatMacroCountLine,
  MACRO_COUNT_BUILD,
  MACRO_COUNT_END_MS,
  MACRO_COUNT_LIMIT_MS,
  MACRO_COUNT_RE,
  type MacroCountSample,
} from '../../src/macro_count.js'

const routeSource = readFileSync(resolve(process.cwd(), 'src/routes/index.svelte'), 'utf8')
const warnMatch = routeSource.match(/  function warnDiagnostic\(line: string\) \{[\s\S]*?\n  \}/)
if (!warnMatch) throw new Error('warnDiagnostic not found in src/routes/index.svelte')
const macroMatch = routeSource.match(
  /      \/\/ periodic macro expansion task \.\.\.[\s\S]*?\n      function expandMacros\(\) \{[\s\S]*?\n      \}/,
)
if (!macroMatch) throw new Error('expandMacros block not found in src/routes/index.svelte')

const tsOpts = { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }
const warnCompiled = ts.transpileModule(warnMatch[0], tsOpts).outputText
const macroCompiled = ts.transpileModule(macroMatch[0], tsOpts).outputText

const loopFactory = new Function(
  's',
  'createMacroCount',
  'consoleRecord',
  'console',
  'Date',
  'performance',
  'setTimeout',
  'document',
  'window',
  'navigator',
  'instance',
  'nativeShellAtLoad',
  'isPersonalOwnerNow',
  'init_log',
  '_item',
  `let replay_log = null, user = { uid: 'uid-owner' }
let initialized = s.initialized, focus_time = s.focusTime, lastScrollTime = s.lastScrollTime, items = s.items
const _routeWarn = (() => {
${warnCompiled}
  return warnDiagnostic
})()
const warnDiagnostic = line => (s.onWarnDiag ? s.onWarnDiag(line) : _routeWarn(line))
${macroCompiled}
const sync = () => {
  ;({ initialized, focusTime: focus_time, lastScrollTime, items } = s)
}
return {
  sync,
  run: () => {
    sync()
    expandMacros()
  },
  firstPassDone: () => firstPassExpansionDone,
}`,
)

type FakeItem = {
  id: string
  index: number
  name: string
  deephash: string
  version: number
  expanded: { deephash?: string; version?: number; error?: unknown } | null
}

function makeItem(index: number, overrides: Partial<FakeItem> = {}): FakeItem {
  return {
    id: `i${index}`,
    index,
    name: `#item${index}`,
    deephash: `dh${index}`,
    version: 1,
    expanded: null,
    ...overrides,
  }
}

type ProgressSnapshot = { progress: string | undefined; background: string; opacity: string }

type FixtureOpts = {
  items?: Iterable<FakeItem> & { length: number }
  initialized?: boolean
  owner?: boolean
  topLevel?: boolean
  shell?: boolean
  platform?: unknown
  hidden?: boolean
  hiddenTime?: number
  wallMs?: number
  perfMs?: number
  focusAgoMs?: number
  scrollAgoMs?: number
  onRead?: (item: FakeItem, f: LoopFixture) => void
  onWarnDiag?: (line: string) => void
  onConsoleWarn?: (...args: unknown[]) => void
  perfOverride?: () => number
  ownerOverride?: () => boolean
  onPlatformRead?: (f: LoopFixture) => unknown
  topLevelThrow?: boolean
  visibilityThrow?: boolean
  platformThrow?: boolean
}

type LoopFixture = {
  items: Iterable<FakeItem> & { length: number }
  initialized: boolean
  owner: boolean
  topLevel: boolean
  hidden: boolean
  instance: { hidden_time: number }
  wallMs: number
  perfMs: number
  focusTime: number
  lastScrollTime: number
  perfReads: number
  warns: string[]
  nativeWarns: unknown[][]
  consoleRecord: ReturnType<typeof createConsoleRecord>
  initLogs: string[]
  slowWarns: string[]
  reads: Array<{ scan: number; id: string }>
  scheduled: Array<{ fn: () => void; ms: number }>
  progressDiv: { _progress: string | undefined; style: { background: string; opacity: string } }
  onWarnDiag?: (line: string) => void
  firstPassDone: () => boolean
  advance: (ms: number) => void
  snapshotProgress: () => ProgressSnapshot
  runScan: () => ProgressSnapshot
  runScheduled: (waitMs?: number) => ProgressSnapshot
}

function createLoopFixture(opts: FixtureOpts = {}): LoopFixture {
  const wallStart = opts.wallMs ?? Date.parse('2026-12-30T12:00:00Z')
  const consoleRecord = createConsoleRecord()
  let scanSeq = 0
  const topObj = {}
  const otherObj = {}

  const f: LoopFixture = {
    items: opts.items ?? [],
    initialized: opts.initialized ?? true,
    owner: opts.owner ?? true,
    topLevel: opts.topLevel ?? true,
    hidden: opts.hidden ?? false,
    instance: { hidden_time: opts.hiddenTime ?? 0 },
    wallMs: wallStart,
    perfMs: opts.perfMs ?? 10_000,
    focusTime: wallStart - (opts.focusAgoMs ?? 5_000),
    lastScrollTime: wallStart - (opts.scrollAgoMs ?? 5_000),
    perfReads: 0,
    warns: [],
    nativeWarns: [],
    consoleRecord,
    initLogs: [],
    slowWarns: [],
    reads: [],
    scheduled: [],
    progressDiv: { _progress: undefined, style: { background: '', opacity: '' } },
    onWarnDiag: opts.onWarnDiag,
    firstPassDone: () => compiled.firstPassDone(),
    advance(ms: number) {
      f.wallMs += ms
      f.perfMs += ms
    },
    snapshotProgress(): ProgressSnapshot {
      return {
        progress: f.progressDiv._progress,
        background: f.progressDiv.style.background,
        opacity: f.progressDiv.style.opacity,
      }
    },
    runScan(): ProgressSnapshot {
      scanSeq++
      compiled.run()
      return f.snapshotProgress()
    },
    runScheduled(waitMs?: number): ProgressSnapshot {
      const next = f.scheduled.shift()
      if (!next) throw new Error('no scheduled scan')
      const dt = waitMs ?? next.ms
      f.wallMs += dt
      f.perfMs += dt
      scanSeq++
      compiled.sync()
      next.fn()
      return f.snapshotProgress()
    },
  }

  const fakeDate = { now: () => f.wallMs, parse: Date.parse }
  const fakePerf = {
    now: () => {
      f.perfReads++
      return opts.perfOverride ? opts.perfOverride() : f.perfMs
    },
  }
  const fakeConsole = {
    _warn(...args: unknown[]) {
      f.nativeWarns.push(args)
      f.warns.push(String(args[0]))
    },
    warn(...args: unknown[]) {
      if (opts.onConsoleWarn) opts.onConsoleWarn(...args)
      f.slowWarns.push(args.map(String).join(' '))
    },
    debug() {},
  }
  const fakeDoc = {
    get visibilityState() {
      if (opts.visibilityThrow) throw new Error('visibility boom')
      return f.hidden ? 'hidden' : 'visible'
    },
    querySelector(sel: string) {
      return sel === '.header .counts' ? f.progressDiv : null
    },
  }
  const fakeWindow = {
    get self() {
      if (opts.topLevelThrow) throw new Error('window.self boom')
      return f.topLevel ? topObj : otherObj
    },
    top: topObj,
  }
  const fakeNav = {
    get platform() {
      if (opts.platformThrow) throw new Error('platform boom')
      if (opts.onPlatformRead) return opts.onPlatformRead(f)
      return opts.platform !== undefined ? opts.platform : 'MacIntel'
    },
  }
  const _item = (id: string) => ({
    read(_type: string, _readOpts: { eval_macros?: boolean }) {
      const found = Array.isArray(f.items) ? (f.items as FakeItem[]).find(it => it.id === id) : undefined
      if (!found) throw new Error(`missing item ${id}`)
      f.reads.push({ scan: scanSeq, id })
      if (opts.onRead) opts.onRead(found, f)
      else found.expanded = { deephash: found.deephash, version: found.version }
    },
  })

  const compiled = loopFactory(
    f,
    createMacroCount,
    consoleRecord,
    fakeConsole,
    fakeDate,
    fakePerf,
    (fn: () => void, ms: number) => {
      f.scheduled.push({ fn, ms })
      return f.scheduled.length
    },
    fakeDoc,
    fakeWindow,
    fakeNav,
    f.instance,
    opts.shell ?? false,
    () => (opts.ownerOverride ? opts.ownerOverride() : f.owner),
    (...args: unknown[]) => f.initLogs.push(args.map(String).join(' ')),
    _item,
  ) as { sync: () => void; run: () => void; firstPassDone: () => boolean }

  return f
}

test('last-item break and retry: old mark fires early while counter waits for final unyielded traversal and rounds summed scan once', () => {
  const f = createLoopFixture({
    items: [makeItem(0), makeItem(1)],
    onRead(it, env) {
      it.expanded = { deephash: it.deephash, version: it.version }
      env.wallMs += it.id === 'i0' ? 30 : 10
      env.perfMs += it.id === 'i0' ? 30.4 : 10.4
    },
  })

  const snap1 = f.runScan()
  expect(f.reads).toEqual([{ scan: 1, id: 'i0' }])
  expect(f.firstPassDone(), 'old mark stays intact on last-item break').toBe(true)
  expect(f.initLogs).toEqual(['expanded macros in 2 items'])
  expect(snap1.progress).toBe('done')
  expect(f.warns, 'counter waits past yielded break').toEqual([])
  expect(f.scheduled.map(s => s.ms)).toEqual([250])

  f.runScheduled(250)
  expect(f.reads).toEqual([
    { scan: 1, id: 'i0' },
    { scan: 2, id: 'i1' },
  ])
  // Unrounded sum 30.4 + 10.4 = 40.8 -> rounds once to 41 (not 30 + 10 = 40); span = 290.8 -> 291
  expect(f.warns).toEqual([`macro1 b=${MACRO_COUNT_BUILD} sh=0 pl=mac h=0 end=done n=2 s=2 r=2 x=0 span=291 scan=41`])
})

test('budget boundary and overrun: 25 ms stays in scan while > 25 ms yields', () => {
  const cases = [
    {
      name: 'exact 25ms continues in same scan (overrunning to 35ms)',
      costs: [25, 10],
      expectedReads: [
        { scan: 1, id: 'i0' },
        { scan: 1, id: 'i1' },
      ],
      expectedLine: `macro1 b=${MACRO_COUNT_BUILD} sh=0 pl=mac h=0 end=done n=2 s=1 r=2 x=0 span=35 scan=35`,
    },
    {
      name: '25ms + 10ms overruns budget and yields 3rd item to scan 2',
      costs: [25, 10, 5],
      expectedReads: [
        { scan: 1, id: 'i0' },
        { scan: 1, id: 'i1' },
        { scan: 2, id: 'i2' },
      ],
      expectedLine: `macro1 b=${MACRO_COUNT_BUILD} sh=0 pl=mac h=0 end=done n=3 s=2 r=3 x=0 span=290 scan=40`,
    },
    {
      name: '26ms yields before 2nd item',
      costs: [26, 4],
      expectedReads: [
        { scan: 1, id: 'i0' },
        { scan: 2, id: 'i1' },
      ],
      expectedLine: `macro1 b=${MACRO_COUNT_BUILD} sh=0 pl=mac h=0 end=done n=2 s=2 r=2 x=0 span=280 scan=30`,
    },
  ]

  for (const tc of cases) {
    const f = createLoopFixture({
      items: tc.costs.map((_, idx) => makeItem(idx)),
      onRead(it, env) {
        it.expanded = { deephash: it.deephash, version: it.version }
        env.advance(tc.costs[it.index])
      },
    })
    f.runScan()
    if (tc.expectedReads.some(r => r.scan === 2)) {
      expect(f.warns, `${tc.name}: silent after scan 1`).toEqual([])
      f.runScheduled(250)
    }
    expect(f.reads, tc.name).toEqual(tc.expectedReads)
    expect(f.warns, tc.name).toEqual([tc.expectedLine])
  }
})

test('repeated prefix: re-reads dirtied prefix, excludes initial wait, and keeps final list length separate', () => {
  const items = [makeItem(0), makeItem(1)]
  const f = createLoopFixture({
    items,
    perfMs: 50_000, // initial wait from navigation excluded from span
    onRead(it, env) {
      it.expanded = { deephash: it.deephash, version: it.version }
      env.advance(it.id === 'i0' ? 30 : 5)
    },
  })
  f.runScan() // scan 1: reads i0 (30ms), breaks at i1
  items[0].version = 2 // i0 goes stale again -> repeated prefix
  f.runScheduled(250) // scan 2: re-reads i0 (30ms), breaks at i1
  f.runScheduled(250) // scan 3: reads i1 (5ms), finishes -> r=3 > n=2
  expect(f.reads).toEqual([
    { scan: 1, id: 'i0' },
    { scan: 2, id: 'i0' },
    { scan: 3, id: 'i1' },
  ])
  expect(f.warns).toEqual([`macro1 b=${MACRO_COUNT_BUILD} sh=0 pl=mac h=0 end=done n=2 s=3 r=3 x=0 span=565 scan=65`])
})

test('empty pass and zero-read scan: empty list finishes with n=0 s=1 leaving old mark false; zero-read final scan sums unrounded time', () => {
  const fEmpty = createLoopFixture({ items: [] })
  fEmpty.runScan()
  expect(fEmpty.firstPassDone(), 'old mark stays false on empty list').toBe(false)
  expect(fEmpty.initLogs).toEqual([])
  expect(fEmpty.warns).toEqual([`macro1 b=${MACRO_COUNT_BUILD} sh=0 pl=mac h=0 end=done n=0 s=1 r=0 x=0 span=0 scan=0`])
  expect(fEmpty.scheduled.map(s => s.ms)).toEqual([250])
  fEmpty.runScheduled(250)
  expect(fEmpty.warns.length).toBe(1)

  // Multi-scan where final scan does 0 reads (item 1 expanded externally) and takes 4.6ms
  let perfCalls = 0
  let curPerf = 1_000
  const items = [makeItem(0), makeItem(1)]
  const fZero = createLoopFixture({
    items,
    perfOverride: () => {
      perfCalls++
      if (perfCalls === 6) curPerf += 4.6
      return curPerf
    },
    onRead(it, env) {
      it.expanded = { deephash: it.deephash, version: it.version }
      env.wallMs += 30
      curPerf += 30.2
    },
  })
  fZero.runScan() // scan 1: reads i0 (30.2ms), yields at i1
  items[0].deephash = 'dh0-v2'
  curPerf += 250
  fZero.runScheduled(250) // scan 2: re-reads i0 (30.2ms), yields at i1
  items[1].expanded = { deephash: items[1].deephash, version: items[1].version }
  curPerf += 250
  fZero.runScheduled(250) // scan 3: 0 reads, 4.6ms -> scan = 65.0, span = 565.0
  expect(fZero.warns).toEqual([
    `macro1 b=${MACRO_COUNT_BUILD} sh=0 pl=mac h=0 end=done n=2 s=3 r=2 x=0 span=565 scan=65`,
  ])
})

test('skips: previously errored items do not count as read attempts or caught failures', () => {
  const f = createLoopFixture({
    items: [
      makeItem(0, { expanded: { error: 'prior error', deephash: 'stale', version: 0 } }),
      makeItem(1, { expanded: { deephash: 'dh1', version: 1 } }),
      makeItem(2, { expanded: null }),
    ],
    onRead(it, env) {
      it.expanded = { deephash: it.deephash, version: it.version }
      env.advance(7)
    },
  })
  f.runScan()
  expect(f.reads).toEqual([{ scan: 1, id: 'i2' }])
  expect(f.warns).toEqual([`macro1 b=${MACRO_COUNT_BUILD} sh=0 pl=mac h=0 end=done n=3 s=1 r=1 x=0 span=7 scan=7`])
})

test('catches: read throw and slow-read warn throw both increment caught failures and read attempts', () => {
  const f = createLoopFixture({
    items: [makeItem(0), makeItem(1), makeItem(2)],
    onConsoleWarn() {
      throw new Error('slow warn failed')
    },
    onRead(it, env) {
      if (it.id === 'i0') {
        env.advance(5)
        it.expanded = { error: 'read boom' }
        throw new Error('read boom')
      }
      if (it.id === 'i1') {
        env.advance(260) // > 250ms triggers throwing console.warn inside same try/catch
        it.expanded = { deephash: it.deephash, version: it.version }
        return
      }
      env.advance(4)
      it.expanded = { deephash: it.deephash, version: it.version }
    },
  })
  f.runScan()
  expect(f.warns).toEqual([])
  f.runScheduled(250)
  expect(f.reads).toEqual([
    { scan: 1, id: 'i0' },
    { scan: 1, id: 'i1' },
    { scan: 2, id: 'i2' },
  ])
  expect(f.warns).toEqual([`macro1 b=${MACRO_COUNT_BUILD} sh=0 pl=mac h=0 end=done n=3 s=2 r=3 x=2 span=519 scan=269`])
})

test('limit boundary and completion precedence: 119,999 ms open, >= 120,000 ms yielded emits lim with no timer and stops, unyielded emits done', () => {
  const cases = [
    {
      name: '119,999ms stays open then 120,030ms yielded emits lim and stops before completion',
      itemCount: 4,
      waits: [MACRO_COUNT_LIMIT_MS - 61, 1, 250],
      expectSilentAfter: [0, 1],
      expectedLine: `macro1 b=${MACRO_COUNT_BUILD} sh=0 pl=mac h=0 end=lim n=4 s=3 r=3 x=0 span=120030 scan=90`,
      expectedTotalReads: 4,
    },
    {
      name: 'exact 120,000ms yielded emits lim with no added timer',
      itemCount: 3,
      waits: [MACRO_COUNT_LIMIT_MS - 60, 250],
      expectSilentAfter: [0],
      expectedLine: `macro1 b=${MACRO_COUNT_BUILD} sh=0 pl=mac h=0 end=lim n=3 s=2 r=2 x=0 span=120000 scan=60`,
      expectedTotalReads: 3,
    },
    {
      name: 'unyielded completion at >= 120,000ms emits done (not lim)',
      itemCount: 2,
      waits: [MACRO_COUNT_LIMIT_MS],
      expectSilentAfter: [0],
      expectedLine: `macro1 b=${MACRO_COUNT_BUILD} sh=0 pl=mac h=0 end=done n=2 s=2 r=2 x=0 span=120060 scan=60`,
      expectedTotalReads: 2,
    },
  ]

  for (const tc of cases) {
    const f = createLoopFixture({
      items: Array.from({ length: tc.itemCount }, (_, idx) => makeItem(idx)),
      onRead(it, env) {
        it.expanded = { deephash: it.deephash, version: it.version }
        env.advance(30)
      },
    })
    f.runScan()
    expect(f.scheduled.length, `${tc.name}: no extra timer`).toBe(1)
    expect(f.warns, `${tc.name}: step 0`).toEqual(tc.expectSilentAfter.includes(0) ? [] : [tc.expectedLine])
    tc.waits.forEach((w, idx) => {
      f.runScheduled(w)
      expect(f.scheduled.length, `${tc.name}: still one timer`).toBe(1)
      expect(f.warns, `${tc.name}: step ${idx + 1}`).toEqual(
        tc.expectSilentAfter.includes(idx + 1) ? [] : [tc.expectedLine],
      )
    })
    expect(f.reads.length, tc.name).toBe(tc.expectedTotalReads)
  }
})

test('ownership, frame, and cutoff: arms before cutoff for top-level owner only and drops without restart on loss or expiry', () => {
  expect(MACRO_COUNT_END_MS).toBe(Date.parse('2027-01-07T00:00:00Z'))
  // 1ms before cutoff arms and emits
  const fBefore = createLoopFixture({ items: [], wallMs: MACRO_COUNT_END_MS - 1 })
  fBefore.runScan()
  expect(fBefore.warns).toEqual([
    `macro1 b=${MACRO_COUNT_BUILD} sh=0 pl=mac h=0 end=done n=0 s=1 r=0 x=0 span=0 scan=0`,
  ])

  const silentCases: Array<{
    name: string
    setup: () => LoopFixture
    step: (f: LoopFixture) => void
    expectZeroPerfReads?: boolean
  }> = [
    {
      name: 'non-owner at first eligible scan never arms even after owner returns',
      setup: () => createLoopFixture({ items: [makeItem(0)], owner: false }),
      step: f => {
        f.runScan()
        f.owner = true
        f.items = [makeItem(0)]
        f.runScheduled(250)
      },
      expectZeroPerfReads: true,
    },
    {
      name: 'iframe at first eligible scan never arms even if topLevel returns',
      setup: () => createLoopFixture({ items: [makeItem(0)], topLevel: false }),
      step: f => {
        f.runScan()
        f.topLevel = true
        f.runScheduled(250)
      },
      expectZeroPerfReads: true,
    },
    {
      name: 'owner lost between scan 1 and scan 2 drops without restart on return',
      setup: () =>
        createLoopFixture({
          items: [makeItem(0), makeItem(1), makeItem(2)],
          onRead(it, env) {
            it.expanded = { deephash: it.deephash, version: it.version }
            env.advance(30)
          },
        }),
      step: f => {
        f.runScan()
        f.owner = false
        f.runScheduled(250)
        f.owner = true
        f.runScheduled(250)
      },
    },
    {
      name: 'owner lost during finishing read drops before emission',
      setup: () =>
        createLoopFixture({
          items: [makeItem(0)],
          onRead(it, env) {
            it.expanded = { deephash: it.deephash, version: it.version }
            env.owner = false
          },
        }),
      step: f => f.runScan(),
    },
    {
      name: 'exact cutoff 2027-01-07T00:00:00Z never arms',
      setup: () => createLoopFixture({ items: [makeItem(0)], wallMs: MACRO_COUNT_END_MS }),
      step: f => f.runScan(),
      expectZeroPerfReads: true,
    },
    {
      name: 'past cutoff never arms even if wall clock moves back',
      setup: () => createLoopFixture({ items: [makeItem(0)], wallMs: MACRO_COUNT_END_MS + 1_000 }),
      step: f => {
        f.runScan()
        f.wallMs = MACRO_COUNT_END_MS - 1_000
        f.items = [makeItem(0)]
        f.runScheduled(250)
        expect(f.reads, 'rollback retry actually scanned').toEqual([
          { scan: 1, id: 'i0' },
          { scan: 2, id: 'i0' },
        ])
      },
      expectZeroPerfReads: true,
    },
    {
      name: 'wall clock reaches cutoff during finishing read -> dropped',
      setup: () =>
        createLoopFixture({
          items: [makeItem(0)],
          wallMs: MACRO_COUNT_END_MS - 10,
          onRead(it, env) {
            it.expanded = { deephash: it.deephash, version: it.version }
            env.advance(10)
          },
        }),
      step: f => f.runScan(),
    },
    {
      name: 'wall clock crosses cutoff between scan 1 and scan 2 -> dropped without restart',
      setup: () =>
        createLoopFixture({
          items: [makeItem(0), makeItem(1)],
          wallMs: MACRO_COUNT_END_MS - 100,
          onRead(it, env) {
            it.expanded = { deephash: it.deephash, version: it.version }
            env.advance(30)
          },
        }),
      step: f => {
        f.runScan()
        f.runScheduled(250)
      },
    },
  ]

  for (const tc of silentCases) {
    const f = tc.setup()
    tc.step(f)
    expect(f.warns, tc.name).toEqual([])
    if (tc.expectZeroPerfReads) expect(f.perfReads, tc.name).toBe(0)
  }
})

test('hide sources: h=0 when visible with hidden_time=0, h=1 on hidden scan or recorded instance.hidden_time > 0', () => {
  const cases = [
    {
      name: 'visible throughout with hidden_time=0 -> h=0',
      hidden: false,
      hiddenTime: 0,
      unhideAfterFirst: false,
      expectedH: '0',
    },
    {
      name: 'hidden at scan 1 then visible at scan 2 -> h=1',
      hidden: true,
      hiddenTime: 0,
      unhideAfterFirst: true,
      expectedH: '1',
    },
    {
      name: 'visible at every scan with recorded instance.hidden_time > 0 -> h=1',
      hidden: false,
      hiddenTime: Date.parse('2026-12-30T11:59:00Z'),
      unhideAfterFirst: false,
      expectedH: '1',
    },
  ]

  for (const tc of cases) {
    const f = createLoopFixture({
      items: [makeItem(0), makeItem(1)],
      hidden: tc.hidden,
      hiddenTime: tc.hiddenTime,
      onRead(it, env) {
        it.expanded = { deephash: it.deephash, version: it.version }
        env.advance(30)
      },
    })
    f.runScan()
    if (tc.unhideAfterFirst) f.hidden = false
    f.runScheduled(250)
    expect(f.warns, tc.name).toEqual([
      `macro1 b=${MACRO_COUNT_BUILD} sh=0 pl=mac h=${tc.expectedH} end=done n=2 s=2 r=2 x=0 span=310 scan=60`,
    ])
  }
})

test('invalid clocks and bounds: drops invalid loop samples and rejects out-of-range formatMacroCountLine inputs', () => {
  const maxLine = formatMacroCountLine({
    build: MACRO_COUNT_BUILD,
    shell: true,
    platform: 'iph',
    hidden: true,
    end: 'done',
    listLength: 999_999,
    scans: 999_999,
    attempts: 999_999,
    catches: 999_999,
    spanMs: 999_999_999,
    scanMs: 999_999_999,
  })
  expect(maxLine).toBe(
    `macro1 b=${MACRO_COUNT_BUILD} sh=1 pl=iph h=1 end=done n=999999 s=999999 r=999999 x=999999 span=999999999 scan=999999999`,
  )
  expect(Buffer.byteLength(maxLine!, 'utf8')).toBe(107)
  expect(maxLine!.length).toBeLessThan(200)
  expect(/^[\x20-\x7e]+$/.test(maxLine!)).toBe(true)
  expect(MACRO_COUNT_RE.test(maxLine!)).toBe(true)

  const good: MacroCountSample = {
    build: MACRO_COUNT_BUILD,
    shell: false,
    platform: 'mac',
    hidden: false,
    end: 'done',
    listLength: 10,
    scans: 1,
    attempts: 5,
    catches: 1,
    spanMs: 20,
    scanMs: 10,
  }
  expect(formatMacroCountLine(good)).not.toBeNull()
  for (const bad of [
    { ...good, build: 'BAD' },
    { ...good, build: 'macro1b' },
    { ...good, platform: 'ios' },
    { ...good, scans: 0 },
    { ...good, listLength: 1_000_000 },
    { ...good, catches: 6 },
    { ...good, scanMs: 25 },
    { ...good, spanMs: NaN },
    { ...good, scanMs: -1 },
    { ...good, spanMs: 1_000_000_000 },
    { ...good, end: 'lim' as const, spanMs: 119_999 },
  ]) {
    expect(formatMacroCountLine(bad)).toBeNull()
  }

  let backIntra = 0
  let backInter = 0
  let hugeSpan = 0
  const invalidLoopCases: Array<{ name: string; run: () => LoopFixture }> = [
    {
      name: 'NaN performance.now()',
      run: () => {
        const f = createLoopFixture({ items: [], perfOverride: () => NaN })
        f.runScan()
        return f
      },
    },
    {
      name: 'backward intra-scan clock (t1 < t0)',
      run: () => {
        const f = createLoopFixture({ items: [], perfOverride: () => (backIntra++ === 0 ? 100 : 90) })
        f.runScan()
        return f
      },
    },
    {
      name: 'backward inter-scan clock (t0 < prevEnd)',
      run: () => {
        const seq = [100, 130, 120, 140]
        const f = createLoopFixture({
          items: [makeItem(0), makeItem(1)],
          perfOverride: () => seq[backInter++] ?? 200,
          onRead(it, env) {
            it.expanded = { deephash: it.deephash, version: it.version }
            env.wallMs += 30
          },
        })
        f.runScan()
        f.runScheduled(250)
        return f
      },
    },
    {
      name: 'span > 999,999,999 ms',
      run: () => {
        const f = createLoopFixture({ items: [], perfOverride: () => (hugeSpan++ === 0 ? 0 : 1_000_000_000) })
        f.runScan()
        return f
      },
    },
    {
      name: 'items.length > 999,999 (O(1) iterable)',
      run: () => {
        const huge = {
          length: 1_000_000,
          *[Symbol.iterator]() {},
        }
        const f = createLoopFixture({ items: huge })
        f.runScan()
        return f
      },
    },
  ]

  for (const tc of invalidLoopCases) {
    const f = tc.run()
    expect(f.warns, tc.name).toEqual([])
    expect(f.scheduled.map(s => s.ms), `${tc.name}: next scan stays scheduled`).toEqual([250])
  }
})

test('throwing probes: owner, frame, clock, visibility, and platform failures drop sample and keep scan scheduled', () => {
  const probeCases: Array<{ name: string; opts: FixtureOpts }> = [
    {
      name: 'isPersonalOwnerNow throws',
      opts: {
        items: [makeItem(0)],
        ownerOverride: () => {
          throw new Error('owner boom')
        },
      },
    },
    { name: 'window.self throws', opts: { items: [makeItem(0)], topLevelThrow: true } },
    {
      name: 'performance.now throws',
      opts: {
        items: [makeItem(0)],
        perfOverride: () => {
          throw new Error('perf boom')
        },
      },
    },
    { name: 'document.visibilityState throws', opts: { items: [makeItem(0)], visibilityThrow: true } },
    { name: 'navigator.platform throws', opts: { items: [makeItem(0)], platformThrow: true } },
  ]

  for (const tc of probeCases) {
    const f = createLoopFixture(tc.opts)
    expect(() => f.runScan(), tc.name).not.toThrow()
    expect(f.reads.length, `${tc.name}: item read still ran`).toBe(1)
    expect(f.firstPassDone(), `${tc.name}: old mark still ran`).toBe(true)
    expect(f.scheduled.map(s => s.ms), `${tc.name}: next scan scheduled`).toEqual([250])
    expect(f.warns, tc.name).toEqual([])
  }
})

test('continued scanning, on/off parity, and clock reads: throwing sink and post-pass scans stay silent, enabled matches disabled under one clock, and two perf reads run per measured scan', () => {
  // 1. Throwing sink + single emission + continued scanning + zero post-emission perf reads
  let sinkCalls = 0
  const sinkItems = [makeItem(0)]
  const fSink = createLoopFixture({
    items: sinkItems,
    onWarnDiag() {
      sinkCalls++
      throw new Error('sink exploded')
    },
  })
  const sinkSnap = fSink.runScan()
  expect(sinkCalls).toBe(1)
  expect(fSink.firstPassDone()).toBe(true)
  expect(sinkSnap.progress).toBe('done')
  expect(fSink.scheduled.map(s => s.ms)).toEqual([250])
  const readsAtEmit = fSink.perfReads
  expect(readsAtEmit).toBe(2)

  for (let v = 2; v <= 4; v++) {
    sinkItems[0].version = v
    fSink.runScheduled(250)
  }
  expect(sinkCalls).toBe(1)
  expect(fSink.reads.length).toBe(4)
  expect(fSink.perfReads).toBe(readsAtEmit)

  // 2. Enabled vs disabled read order, scheduling, old mark, progress snapshots, and slow warnings under one clock
  function runScenario(enabled: boolean) {
    const items = [
      makeItem(0),
      makeItem(1, { expanded: { error: 'old err' } }),
      makeItem(2),
      makeItem(3),
      makeItem(4),
    ]
    const f = createLoopFixture({
      items,
      initialized: false,
      owner: enabled,
      onRead(it, env) {
        if (it.id === 'i0') {
          env.advance(25)
          it.expanded = { deephash: it.deephash, version: it.version }
        } else if (it.id === 'i2') {
          env.advance(10)
          it.expanded = { deephash: it.deephash, version: it.version }
        } else if (it.id === 'i3') {
          env.advance(260)
          it.expanded = { deephash: it.deephash, version: it.version }
        } else if (it.id === 'i4') {
          env.advance(5)
          it.expanded = { error: 'err4' }
          throw new Error('err4')
        }
      },
    })
    const delays: number[] = []
    const snaps: ProgressSnapshot[] = []
    const step = (wait?: number) => {
      if (f.scheduled.length === 0) {
        snaps.push(f.runScan())
      } else {
        delays.push(f.scheduled[0].ms)
        snaps.push(f.runScheduled(wait))
      }
    }

    step() // !initialized -> early return
    f.initialized = true
    f.focusTime = f.wallMs - 200 // focus < 1000ms -> early return
    step(250)
    f.focusTime = f.wallMs - 5_000
    f.lastScrollTime = f.wallMs + 150 // scrolled 100ms before scan -> early return
    step(250)
    f.lastScrollTime = f.wallMs - 5_000
    expect(f.perfReads, 'early returns add zero perf reads').toBe(0)

    step(250) // scan 1: i0 (25ms), skip i1, i2 (10ms), yield at i3
    items[0].version = 2
    step(250) // scan 2: i0 (25ms), i3 (260ms, slow warn), yield at i4
    step(250) // scan 3: i4 (5ms, throw), finish
    items[2].version = 2
    step(250) // scan 4: post-pass re-expansion
    delays.push(f.scheduled[0].ms)

    return {
      reads: f.reads,
      delays,
      initLogs: f.initLogs,
      firstPassDone: f.firstPassDone(),
      snaps,
      slowWarns: f.slowWarns,
      warns: f.warns,
      perfReads: f.perfReads,
    }
  }

  const on = runScenario(true)
  const off = runScenario(false)
  expect(on.reads).toEqual(off.reads)
  expect(on.delays).toEqual(off.delays)
  expect(on.initLogs).toEqual(off.initLogs)
  expect(on.firstPassDone).toBe(off.firstPassDone)
  expect(on.snaps).toEqual(off.snaps)
  expect(on.slowWarns).toEqual(off.slowWarns)
  expect(on.warns).toEqual([`macro1 b=${MACRO_COUNT_BUILD} sh=0 pl=mac h=0 end=done n=5 s=3 r=5 x=1 span=825 scan=325`])
  expect(on.perfReads).toBe(6) // 3 measured scans * 2 reads; 0 on early returns and post-pass scan 4
  expect(off.warns).toEqual([])
  expect(off.perfReads).toBe(0)

  // 3. Two added performance.now reads per measured scan and zero per item (0, 1, 100 items, and 3-scan 60-item pass)
  for (const count of [0, 1, 100]) {
    const f = createLoopFixture({ items: Array.from({ length: count }, (_, idx) => makeItem(idx)) })
    f.runScan()
    expect(f.warns.length, `count=${count}`).toBe(1)
    expect(f.perfReads, `count=${count}: 2 reads per scan, 0 per item`).toBe(2)
    f.runScheduled(250)
    expect(f.perfReads, `count=${count}: 0 reads after emit`).toBe(2)
  }

  const fMulti = createLoopFixture({
    items: Array.from({ length: 60 }, (_, idx) => makeItem(idx)),
    onRead(it, env) {
      it.expanded = { deephash: it.deephash, version: it.version }
      env.advance(1.3) // 20 items * 1.3ms = 26ms -> 3 scans total
    },
  })
  fMulti.runScan()
  expect(fMulti.perfReads).toBe(2)
  fMulti.runScheduled(250)
  expect(fMulti.perfReads).toBe(4)
  fMulti.runScheduled(250)
  expect(fMulti.perfReads).toBe(6)
  expect(fMulti.warns.length).toBe(1)
  fMulti.runScheduled(250)
  expect(fMulti.perfReads).toBe(6)
})

test('real sink: emits one exact macro1 line via route warnDiagnostic to native warn and consoleRecord without touching init_log', () => {
  const f = createLoopFixture({
    items: [makeItem(0), makeItem(1)],
    shell: true,
    platform: 'iPhone',
    onRead(it, env) {
      it.expanded = { deephash: it.deephash, version: it.version }
      env.advance(30)
    },
  })

  f.runScan()
  expect(f.nativeWarns).toEqual([])
  expect(f.consoleRecord.lines).toEqual([])
  f.runScheduled(250)

  const expected = 'macro1 b=macro1a sh=1 pl=iph h=0 end=done n=2 s=2 r=2 x=0 span=310 scan=60'
  expect(f.nativeWarns).toEqual([[expected]])
  expect(f.consoleRecord.lines.map(l => ({ level: l.level, item: l.item, text: l.text }))).toEqual([
    { level: 'warn', item: null, text: expected },
  ])
  expect(sanitizeText(expected)).toBe(expected)
  expect(MACRO_COUNT_RE.test(expected)).toBe(true)
  expect(f.initLogs).toEqual(['expanded macros in 2 items'])
})

for (const tc of [
  {
    name: 'ownership revoked',
    revoke: (env: LoopFixture) => {
      env.owner = false
    },
    restore: (env: LoopFixture) => {
      env.owner = true
    },
  },
  {
    name: 'wall clock reaches cutoff',
    revoke: (env: LoopFixture) => {
      env.wallMs = MACRO_COUNT_END_MS
    },
    restore: (env: LoopFixture) => {
      env.wallMs = MACRO_COUNT_END_MS - 5_000
    },
  },
]) {
  test(`final pre-emission recheck (${tc.name}): drops sample without restart and keeps scanning`, () => {
    let probeCalls = 0
    const items = [makeItem(0)]
    const f = createLoopFixture({
      items,
      wallMs: MACRO_COUNT_END_MS - 1_000,
      onPlatformRead(env) {
        probeCalls++
        tc.revoke(env)
        return 'MacIntel'
      },
    })

    f.runScan()
    expect(probeCalls, 'exit check passed and reached platform probe').toBe(1)
    expect(f.warns, 'final pre-emission recheck stays silent').toEqual([])
    expect(f.reads).toEqual([{ scan: 1, id: 'i0' }])
    expect(f.scheduled.map(s => s.ms)).toEqual([250])

    tc.restore(f)
    items[0].version = 2
    f.runScheduled(250)
    expect(probeCalls, 'no restart after condition is restored').toBe(1)
    expect(f.warns, 'remains silent after restoration').toEqual([])
    expect(f.reads).toEqual([
      { scan: 1, id: 'i0' },
      { scan: 2, id: 'i0' },
    ])
    expect(f.scheduled.map(s => s.ms)).toEqual([250])
  })
}
