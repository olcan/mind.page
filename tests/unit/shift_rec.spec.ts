import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { expect, test } from '@playwright/test'
import { compile } from 'svelte/compiler'
import {
  SHIFT_EV,
  SHIFT_REC_BUILD,
  SHIFT_REC_END_ISO,
  SHIFT_REC_END_MS,
  SHIFT_REC_LIMITS,
  SHIFT_REC_RE,
  SHIFT_VAL,
  bindShiftDom,
  createShiftHost,
  createShiftRecorder,
  docMovement,
  formatShiftLine,
  hasRowCrossed,
  readShiftDomFrame,
  type ShiftFrame,
  type ShiftLayout,
  type ShiftRef,
  type ShiftSample,
  type ShiftWidgetEdge,
} from '../../src/shift_rec.js'

type Task = { id: number; at: number; fn: () => void; cleared: boolean }

function createHarness(opts: {
  layout?: ShiftLayout
  owner?: () => boolean
  ready?: () => boolean
  wallNow?: () => number
  ref?: ShiftRef
  widgets?: ShiftWidgetEdge[]
  indexMap?: Map<string, number>
} = {}) {
  let t = 10_000
  let nextId = 1
  const timers: Task[] = []
  const rafs: { id: number; fn: () => void; cleared: boolean }[] = []
  const lines: string[] = []
  let stops = 0
  let observeCalls = 0
  let disconnectCalls = 0
  let observedWidgetIds: readonly string[] = []
  let mutateWidget: (() => void) | null = null
  let readFrameCalls = 0
  let readerSeq = 0
  let lastReaderScroll = 0
  let lastEdit = 0
  const indexMap = opts.indexMap ?? new Map<string, number>([['pin_item', 0], ['other_above', 1], ['ref_card_id', 2], ['below_item', 3]])
  const defaultRef: ShiftRef = opts.ref ?? { kind: 'card', id: 'ref_card_id', widgetId: null, hostItemId: 'ref_card_id', rowOrder: null }
  const defaultWidgets: ShiftWidgetEdge[] = opts.widgets ?? [{ id: 'todoer-widget-main', hostItemId: 'pin_item', top: -120, bottom: -20, height: 100 }]
  const focusBody = { tag: 'BODY' }
  let frame: ShiftFrame = {
    singleColumn: true,
    dragging: false,
    scrollTop: 500,
    vpOffsetTop: 0,
    vpHeight: 800,
    vpWidth: 390,
    docWidth: 390,
    scale: 1,
    appliedZoom: 1,
    layoutHeight: 3000,
    editorFocused: false,
    focusKey: focusBody,
    ref: defaultRef,
    refTop: 220,
    refStatus: 'ok',
    widgets: defaultWidgets,
  }
  let readOverride: ((ref: ShiftRef | null) => ShiftFrame | null) | null = null

  const rec = createShiftRecorder({
    layout: opts.layout ?? 'body',
    sink: line => lines.push(line),
    isOwner: opts.owner ?? (() => true),
    isReady: opts.ready ?? (() => true),
    readFrame: ref => {
      readFrameCalls++
      return readOverride ? readOverride(ref) : frame
    },
    itemIndex: id => indexMap.get(id),
    readerScrollSeq: () => readerSeq,
    lastReaderScrollTime: () => lastReaderScroll,
    lastEditTime: () => lastEdit,
    observeWidgets: (ids, onMutate) => {
      observeCalls++
      observedWidgetIds = [...ids]
      mutateWidget = onMutate
      return () => {
        disconnectCalls++
        if (mutateWidget === onMutate) mutateWidget = null
      }
    },
    onStop: () => { stops++ },
    now: () => t,
    wallNow: opts.wallNow ?? (() => SHIFT_REC_END_MS - 60_000),
    setTimer: (fn, ms) => {
      const task: Task = { id: nextId++, at: t + Math.max(0, ms), fn, cleared: false }
      timers.push(task)
      return task.id
    },
    clearTimer: id => {
      const task = timers.find(x => x.id === id)
      if (task) task.cleared = true
    },
    requestFrame: fn => {
      const entry = { id: nextId++, fn, cleared: false }
      rafs.push(entry)
      return entry.id
    },
    cancelFrame: id => {
      const entry = rafs.find(x => x.id === id)
      if (entry) entry.cleared = true
    },
  })

  let maxT = t
  const setClock = (nextT: number) => {
    const mono = Math.max(t, nextT)
    if (mono < maxT) throw new Error(`clock rewound: ${mono} < ${maxT}`)
    t = maxT = mono
  }
  const flushRafs = (max = 1) => {
    for (let i = 0; i < max; i++) {
      const batch = rafs.splice(0, rafs.length).filter(r => !r.cleared)
      if (!batch.length) break
      setClock(t + 16)
      for (const r of batch) r.fn()
    }
  }
  const advance = (ms: number) => {
    const target = t + Math.max(0, ms)
    while (true) {
      const due = timers.filter(x => !x.cleared && x.at <= target).sort((a, b) => a.at - b.at)
      if (!due.length) break
      const next = due[0]
      next.cleared = true
      setClock(next.at)
      next.fn()
      flushRafs(2)
    }
    setClock(target)
    flushRafs(2)
  }
  const arm = () => {
    rec.kick()
    advance(SHIFT_REC_LIMITS.quietMs)
    flushRafs(2)
  }
  const finishBurst = () => {
    flushRafs(2)
    advance(SHIFT_REC_LIMITS.midMs)
    advance(SHIFT_REC_LIMITS.cutoffMs - SHIFT_REC_LIMITS.midMs + 50)
    flushRafs(3)
  }
  return {
    rec,
    lines,
    indexMap,
    focusBody,
    get stops() { return stops },
    get observeCalls() { return observeCalls },
    get disconnectCalls() { return disconnectCalls },
    get activeObservers() { return observeCalls - disconnectCalls },
    get observedWidgetIds() { return observedWidgetIds },
    get readFrameCalls() { return readFrameCalls },
    set readFrameCalls(v: number) { readFrameCalls = v },
    get frame() { return frame },
    set frame(v: ShiftFrame) { frame = v },
    patchFrame: (p: Partial<ShiftFrame>) => { frame = { ...frame, ...p } },
    setReadOverride: (fn: ((ref: ShiftRef | null) => ShiftFrame | null) | null) => { readOverride = fn },
    triggerWidget: () => mutateWidget?.(),
    bumpReaderScroll: () => { readerSeq++; lastReaderScroll = t },
    setLastReaderScroll: (v: number) => { lastReaderScroll = v },
    bumpEdit: () => { lastEdit = t },
    get now() { return t },
    set now(v: number) { t = v },
    flushRafs,
    advance,
    arm,
    finishBurst,
  }
}

test('shift_rec: grammar, field ranges, clamping, docMovement, hasRowCrossed, and negative regex checks', () => {
  expect(SHIFT_REC_END_ISO).toBe('2027-01-09T08:00:00Z')
  expect(SHIFT_REC_END_MS).toBe(Date.parse('2027-01-09T08:00:00Z'))
  expect(SHIFT_REC_LIMITS.maxBursts).toBe(12)
  expect(SHIFT_REC_LIMITS.maxLines).toBe(4)
  expect(SHIFT_REC_LIMITS.maxQuiet).toBe(1)
  expect(SHIFT_REC_LIMITS.maxMove).toBe(3)
  expect(SHIFT_REC_LIMITS.minMovePx).toBe(2)
  expect(SHIFT_REC_LIMITS.quietMs).toBe(4000)

  expect(docMovement(0, 36, 0)).toBe(36)
  expect(docMovement(16, 20, 0)).toBe(36)
  expect(docMovement(-40, 0, 40)).toBe(0)

  expect(hasRowCrossed(['a', 'b', 'r', 'd'], ['b', 'a', 'r', 'd'], 'r')).toBe(false)
  expect(hasRowCrossed(['a', 'b', 'r', 'd'], ['x', 'a', 'r', 'd'], 'r')).toBe(false)
  expect(hasRowCrossed(['a', 'b', 'r', 'd'], ['r', 'a', 'b', 'd'], 'r')).toBe(true)
  expect(hasRowCrossed(['a', 'b', 'r', 'd'], ['a', 'b', 'd', 'r'], 'r')).toBe(true)

  const base: ShiftSample = {
    seq: 1, layout: 'body', ageMs: 4210, refKind: 'card', ev: 0x41, val: 0,
    dw: 36, da: 0, ds: 0, dVpOff: 0, dVpH: 0, first: 36, peak: 36, final: 36, vc: 0,
  }
  const normal = formatShiftLine(base)
  expect(normal).toBe(`shift1 b=${SHIFT_REC_BUILD} n=1 l=body a=4210 r=card e=41 v=0 dw=36 da=0 ds=0 dv=0,0 m=36,36,36 vc=0`)
  expect(SHIFT_REC_RE.test(normal)).toBe(true)
  expect(normal.length).toBeLessThan(200)

  // Extreme clamps, -0, NaN, Infinity, max length
  const extreme = formatShiftLine({
    build: '123456789012', seq: 99, layout: 'page', ageMs: 9e12, refKind: 'del', ev: 0xffff, val: 0xff,
    dw: -99999, da: 99999, ds: -999999, dVpOff: -Infinity, dVpH: Infinity, first: -0.2, peak: Number.NaN, final: 123456, vc: 5000,
  })
  expect(extreme).toBe('shift1 b=123456789012 n=12 l=page a=99999999 r=del e=1ff v=3f dw=-9999 da=9999 ds=-99999 dv=-9999,9999 m=0,0,9999 vc=999')
  expect(SHIFT_REC_RE.test(extreme)).toBe(true)
  expect(extreme.length).toBeLessThan(200)

  const low = formatShiftLine({ ...base, build: 'BAD_ID!', seq: 0, ageMs: -5, ev: 0, val: 0, dw: -0.1, da: -0, ds: -0, vc: -3 })
  expect(low).toBe(`shift1 b=${SHIFT_REC_BUILD} n=1 l=body a=0 r=card e=0 v=0 dw=0 da=0 ds=0 dv=0,0 m=36,36,36 vc=0`)
  expect(SHIFT_REC_RE.test(low)).toBe(true)

  const invalid = [
    normal.replace('shift1', 'shift2'),
    normal.replace('n=1', 'n=0'),
    normal.replace('n=1', 'n=13'),
    normal.replace('l=body', 'l=ios'),
    normal.replace('a=4210', 'a=01'),
    normal.replace('r=card', 'r=snoozed'),
    normal.replace('e=41', 'e=200'),
    normal.replace('e=41', 'e=041'),
    normal.replace('v=0', 'v=40'),
    normal.replace('dw=36', 'dw=-0'),
    normal.replace('dw=36', 'dw=10000'),
    normal.replace('ds=0', 'ds=100000'),
    normal.replace('vc=0', 'vc=1000'),
    `${normal} id=secret_item_123`,
    `${normal} #todo`,
    ` ${normal}`,
    `${normal}\n`,
  ]
  for (const bad of invalid) expect(SHIFT_REC_RE.test(bad), bad).toBe(false)
})

test('shift_rec: equal-height reorder, growth with full & partial compensation, above-height separation, overshoot, ongoing, and missing ref', () => {
  // 1. Body: equal-height widget reorder below card (quiet control) + growth with full compensation + partial compensation
  const h = createHarness({ layout: 'body' })
  h.arm()
  expect(h.observeCalls).toBe(1)

  // Equal-height widget redraw (dw=0, no move) -> emits the 1 quiet control
  h.triggerWidget()
  h.finishBurst()
  expect(h.lines).toHaveLength(1)
  expect(h.lines[0]).toMatch(SHIFT_REC_RE)
  expect(h.lines[0]).toContain(' n=1 l=body ')
  expect(h.lines[0]).toContain(' r=card e=1 v=0 dw=0 da=0 ds=0 dv=0,0 m=0,0,0 vc=0')

  // Rearm after 4 s quiet, then widget grows +36 with full Body compensation (ds=+36, refTop unchanged) -> quiet (suppressed since quiet cap=1)
  h.advance(SHIFT_REC_LIMITS.quietMs)
  h.flushRafs(2)
  h.patchFrame({
    scrollTop: 536,
    widgets: [{ id: 'todoer-widget-main', hostItemId: 'pin_item', top: -156, bottom: -20, height: 136 }],
  })
  h.triggerWidget()
  h.rec.onScrollEvent() // compensation scroll alone MUST NOT invalidate
  h.finishBurst()
  expect(h.lines).toHaveLength(1) // 2nd quiet suppressed

  // Rearm, then growth +36 with PARTIAL compensation (+20 scroll, +16 visual jump) + non-widget item above (+12) while widget host height is excluded from da
  h.advance(SHIFT_REC_LIMITS.quietMs)
  h.flushRafs(2)
  h.patchFrame({
    scrollTop: 556,
    refTop: 236,
    widgets: [{ id: 'todoer-widget-main', hostItemId: 'pin_item', top: -156, bottom: 16, height: 172 }],
  })
  h.triggerWidget()
  h.rec.noteItemHeight('pin_item', 0, 36) // widget host excluded from da!
  h.rec.noteItemHeight('other_above', 1, 12) // known non-widget item above counted in da
  h.rec.noteItemHeight('below_item', 3, 99) // item below ref ignored
  h.rec.onScrollEvent()
  h.finishBurst()
  expect(h.lines).toHaveLength(2)
  expect(h.lines[1]).toMatch(SHIFT_REC_RE)
  expect(h.lines[1]).toContain(' n=3 l=body ')
  expect(h.lines[1]).toContain(' e=43 v=0 dw=36 da=12 ds=20 dv=0,0 m=16,16,16 vc=0')

  // 2. Page layout: equal-height self-reordered row inside main widget + ongoing change at cutoff + full compensation quiet control
  const hp = createHarness({
    layout: 'page',
    ref: { kind: 'main', id: 'row_r', widgetId: 'todoer-widget-main', hostItemId: 'pin_item', rowOrder: ['row_a', 'row_b', 'row_r', 'row_d'] },
    widgets: [{ id: 'todoer-widget-main', hostItemId: 'pin_item', top: 40, bottom: 260, height: 220 }],
  })
  hp.arm()
  // Full compensation quiet control in Page layout (l=page, dw=+36, ds=+36, m=0,0,0)
  hp.patchFrame({
    scrollTop: 536,
    widgets: [{ id: 'todoer-widget-main', hostItemId: 'pin_item', top: 4, bottom: 260, height: 256 }],
  })
  hp.triggerWidget()
  hp.rec.onScrollEvent()
  hp.finishBurst()
  expect(hp.lines).toHaveLength(1)
  expect(hp.lines[0]).toContain(' n=1 l=page ')
  expect(hp.lines[0]).toContain(' r=main e=41 v=0 dw=36 da=0 ds=36 dv=0,0 m=0,0,0 vc=0')

  // Self-reordered row in equal-height redraw (dw=0, refStatus='reordered', overshoot first=-36, final=-36)
  hp.advance(SHIFT_REC_LIMITS.quietMs)
  hp.flushRafs(2)
  hp.patchFrame({ refTop: 184, refStatus: 'reordered' })
  hp.triggerWidget()
  hp.finishBurst()
  expect(hp.lines).toHaveLength(2)
  expect(hp.lines[1]).toContain(' n=2 l=page ')
  expect(hp.lines[1]).toContain(' r=main e=1 v=8 dw=0 da=0 ds=0 dv=0,0 m=-36,-36,-36 vc=0')

  // Valid surviving ref still moving at 1,200 ms cutoff (trigger inside 200 ms tail -> ongoing v=10)
  hp.patchFrame({ refStatus: 'ok', refTop: 220 })
  hp.advance(SHIFT_REC_LIMITS.quietMs)
  hp.flushRafs(2)
  hp.patchFrame({ refTop: 245, refStatus: 'ok', scrollTop: 560 })
  hp.rec.onScrollEvent()
  hp.flushRafs(2)
  hp.advance(SHIFT_REC_LIMITS.midMs)
  hp.advance(SHIFT_REC_LIMITS.cutoffMs - SHIFT_REC_LIMITS.midMs - 80)
  hp.patchFrame({ refTop: 260, scrollTop: 575 })
  hp.rec.onScrollEvent()
  hp.advance(100)
  hp.flushRafs(3)
  expect(hp.lines).toHaveLength(3)
  expect(hp.lines[2]).toContain(' r=main e=40 v=10 ')
  expect(hp.lines[2]).toContain(' ds=39 ')
  expect(hp.lines[2]).toContain(' m=25,40,40 ')
  for (const line of [...h.lines, ...hp.lines]) {
    expect(line).not.toContain('ref_card_id')
    expect(line).not.toContain('row_r')
    expect(line).not.toContain('todoer-widget-main')
  }
})

test('shift_rec: stamp crossing, app jump in both layouts (incl. caret scroll), viewport-only & mixed, zero geometry reads in dispatch', () => {
  // 1. Stamp crossing (below -> above triggers; same-side does not; ref itself moving marks reordered)
  const h = createHarness({ layout: 'body' })
  h.arm()
  // Same-side timestamp change (below_item stays below ref_card_id) -> no burst
  const stay = h.rec.beforeRemoteStamp('below_item', 3)
  h.rec.afterRemoteStamp(stay)
  h.finishBurst()
  expect(h.lines).toHaveLength(0)

  // Crossing timestamp change: below_item jumps to index 1, ref_card_id shifts to 3
  const cross = h.rec.beforeRemoteStamp('below_item', 3)
  h.indexMap.set('below_item', 1)
  h.indexMap.set('ref_card_id', 3)
  h.patchFrame({ refTop: 280 })
  h.rec.afterRemoteStamp(cross)
  h.finishBurst()
  expect(h.lines).toHaveLength(1)
  expect(h.lines[0]).toContain(' e=4 v=0 dw=0 da=0 ds=0 dv=0,0 m=60,60,60 vc=0')

  // Stamp moves the reference card itself -> stampCross (0x04) + refReordered (0x08)
  const hr = createHarness({ layout: 'body' })
  hr.arm()
  const selfStamp = hr.rec.beforeRemoteStamp('ref_card_id', 2)
  hr.indexMap.set('ref_card_id', 0)
  hr.patchFrame({ refTop: 140 })
  hr.rec.afterRemoteStamp(selfStamp)
  hr.finishBurst()
  expect(hr.lines).toHaveLength(1)
  expect(hr.lines[0]).toContain(' e=4 v=8 ')
  expect(hr.lines[0]).toContain(' m=-80,-80,-80 ')

  // Hidden & ambiguous refs drop without emitting + transient overshoot emits cleanly (first=40, peak=40, final=0)
  const hm = createHarness({ layout: 'body' })
  hm.arm()
  hm.patchFrame({ refTop: null, refStatus: 'hidden', scrollTop: 540 })
  hm.rec.onScrollEvent()
  hm.finishBurst()
  expect(hm.lines).toEqual([])

  hm.patchFrame({ refStatus: 'ok', refTop: 220 })
  hm.advance(SHIFT_REC_LIMITS.quietMs)
  hm.flushRafs(2)
  hm.patchFrame({ refTop: null, refStatus: 'ambig', scrollTop: 580 })
  hm.rec.onScrollEvent()
  hm.finishBurst()
  expect(hm.lines).toEqual([])

  hm.patchFrame({ refStatus: 'ok', refTop: 220 })
  hm.advance(SHIFT_REC_LIMITS.quietMs)
  hm.flushRafs(2)
  hm.patchFrame({ refTop: 260 }) // early frame overshoot +40
  hm.rec.noteAppJump() // appJump in Body layout
  hm.flushRafs(1)
  hm.patchFrame({ refTop: 220 }) // settles back to 0
  hm.finishBurst()
  expect(hm.lines).toHaveLength(1)
  expect(hm.lines[0]).toContain(' l=body ')
  expect(hm.lines[0]).toContain(' e=20 v=0 ')
  expect(hm.lines[0]).toContain(' m=40,40,0 ')

  // 2. Focus change to another element cancels (editor refocus hook removed; 0x08/0x10 unused)
  h.advance(SHIFT_REC_LIMITS.quietMs)
  h.flushRafs(2)
  const editorTa = { tag: 'TEXTAREA' }
  h.patchFrame({ refTop: 260 })
  h.triggerWidget()
  h.rec.onFocusChange(editorTa)
  h.finishBurst()
  expect(h.lines).toHaveLength(1)

  // 3. Caret scroll (or any app scrollTo) while editor is already focused counts as appJump (0x20) + editorFocus (0x100)
  h.patchFrame({ focusKey: editorTa, editorFocused: true, refTop: 260 })
  h.advance(SHIFT_REC_LIMITS.quietMs)
  h.flushRafs(2)
  h.rec.noteAppJump()
  h.patchFrame({ scrollTop: 580, refTop: 180 })
  h.rec.onScrollEvent()
  h.finishBurst()
  expect(h.lines).toHaveLength(2)
  expect(h.lines[1]).toContain(' e=160 v=0 ') // editorFocus | scroll | appJump (0x08/0x10 unused)

  // 4. Viewport-only with editor focus (consistent with keyboard) + ZERO geometry reads inside scroll & viewport dispatch + appJump in Page layout
  const hp = createHarness({ layout: 'page' })
  hp.patchFrame({ focusKey: editorTa, editorFocused: true })
  hp.arm()
  hp.readFrameCalls = 0
  hp.patchFrame({ vpOffsetTop: 40, vpHeight: 500, refTop: 180 })
  hp.rec.onViewportEvent()
  hp.rec.onViewportEvent()
  expect(hp.readFrameCalls, 'ZERO geometry reads inside viewport dispatch').toBe(0)
  hp.finishBurst()
  expect(hp.readFrameCalls).toBeGreaterThan(0)
  expect(hp.lines).toHaveLength(1)
  expect(hp.lines[0]).toContain(' l=page ')
  expect(hp.lines[0]).toContain(' e=180 v=0 dw=0 da=0 ds=0 dv=40,-300 m=-40,-40,-40 vc=2')

  // Scroll event dispatch also performs ZERO synchronous geometry reads; appJump flagged in Page layout
  hp.advance(SHIFT_REC_LIMITS.quietMs)
  hp.flushRafs(2)
  hp.readFrameCalls = 0
  hp.patchFrame({ scrollTop: 620, refTop: 60 })
  hp.rec.onScrollEvent()
  expect(hp.readFrameCalls, 'ZERO geometry reads inside scroll dispatch').toBe(0)
  hp.rec.noteAppJump()
  hp.finishBurst()
  expect(hp.lines).toHaveLength(2)
  expect(hp.lines[1]).toContain(' l=page ')
  expect(hp.lines[1]).toContain(' e=160 v=0 ') // editorFocus | scroll | appJump
})

test('shift_rec: every invalidation rejects contaminated samples without emitting', () => {
  const cases: readonly [string, (h: ReturnType<typeof createHarness>) => void][] = [
    ['touch', h => { h.rec.onTouch(1); h.rec.onTouch(0) }],
    ['pointer drag', h => h.rec.onPointerDown()],
    ['widget dragging frame', h => h.patchFrame({ dragging: true })],
    ['typing event', h => h.rec.onTyping()],
    ['edit time bump', h => h.bumpEdit()],
    ['reader scroll seq / momentum', h => h.bumpReaderScroll()],
    ['recent motion window', h => h.setLastReaderScroll(h.now - 100)],
    ['navigation', h => h.rec.onNavigation()],
    ['unrelated focus change', h => h.rec.onFocusChange({ tag: 'INPUT' })],
    ['pinch zoom', h => h.patchFrame({ scale: 1.25 })],
    ['css zoom', h => h.patchFrame({ appliedZoom: 0.85 })],
    ['reflow width', h => h.patchFrame({ vpWidth: 760, docWidth: 760 })],
    ['multi-column', h => h.patchFrame({ singleColumn: false })],
    ['route reflow signal', h => h.rec.onReflow()],
    ['hide', h => h.rec.onHide()],
    ['recovery', h => h.rec.onRecovery()],
    ['account change', h => h.rec.onAccountChange()],
    ['teardown', h => h.rec.destroy()],
  ]
  for (const [name, contaminate] of cases) {
    const h = createHarness({ layout: 'body' })
    h.arm()
    h.patchFrame({ refTop: 280 })
    h.triggerWidget()
    contaminate(h)
    h.finishBurst()
    expect(h.lines, `invalidation: ${name}`).toEqual([])
    expect(h.disconnectCalls, `disconnected observer on ${name}`).toBeGreaterThanOrEqual(1)
  }

  // Unstable arming frames refuse to arm
  const hu = createHarness({ layout: 'body' })
  let calls = 0
  hu.setReadOverride(() => ({ ...hu.frame, refTop: calls++ === 0 ? 220 : 230 }))
  hu.arm()
  expect(hu.observeCalls).toBe(0)
})

test('shift_rec: owner gate, burst & line caps, disconnect at cap, and fixed expiry boundary', () => {
  // 1. Owner gate: false, non-boolean truthy, throwing emit nothing, read zero geometry, spend zero cap; flipping false before emit drops
  let owner: unknown = false
  const ho = createHarness({ owner: () => owner as boolean })
  ho.arm()
  ho.patchFrame({ refTop: 270 })
  ho.triggerWidget()
  ho.finishBurst()
  expect(ho.lines, 'non-owner emits no line').toEqual([])
  expect(ho.readFrameCalls).toBe(0)
  owner = 1
  ho.arm()
  expect(ho.readFrameCalls).toBe(0)
  const hThrow = createHarness({ owner: () => { throw new Error('auth down') } })
  hThrow.arm()
  expect(hThrow.readFrameCalls).toBe(0)
  expect(hThrow.lines).toEqual([])

  owner = true
  ho.patchFrame({ refTop: 220 })
  ho.arm()
  expect(ho.observeCalls).toBe(1)
  ho.patchFrame({ refTop: 270 })
  ho.triggerWidget()
  owner = false // flips off before 1,200 ms emit
  ho.finishBurst()
  expect(ho.lines, 'non-owner before emit emits no line').toEqual([])

  // 2. Line cap (1 quiet + 3 moves = 4 lines -> disconnects immediately at 4th line)
  const hc = createHarness({ layout: 'body' })
  hc.arm()
  // 1 quiet
  hc.triggerWidget()
  hc.finishBurst()
  // 3 moves
  for (let i = 1; i <= 3; i++) {
    hc.advance(SHIFT_REC_LIMITS.quietMs)
    hc.flushRafs(2)
    hc.patchFrame({ refTop: hc.frame.refTop! + 20 })
    hc.triggerWidget()
    hc.finishBurst()
  }
  expect(hc.lines).toHaveLength(4)
  expect(hc.stops).toBe(1)
  // Attempt 5th burst after cap -> ignored
  hc.advance(SHIFT_REC_LIMITS.quietMs)
  hc.flushRafs(2)
  hc.patchFrame({ refTop: hc.frame.refTop! + 20 })
  hc.triggerWidget()
  hc.finishBurst()
  expect(hc.lines).toHaveLength(4)

  // 3. Burst cap (12 quiet bursts -> 1 quiet line emitted, disconnects at 12th burst)
  const hb = createHarness({ layout: 'page' })
  for (let i = 0; i < 14; i++) {
    hb.arm()
    hb.triggerWidget()
    hb.finishBurst()
  }
  expect(hb.lines).toHaveLength(1)
  expect(hb.stops).toBe(1)

  // 4. Expiry boundary: endMs - 1 works; endMs disconnects and emits nothing
  let wall = SHIFT_REC_END_MS - 1
  const he1 = createHarness({ wallNow: () => wall })
  he1.arm()
  he1.patchFrame({ refTop: 260 })
  he1.triggerWidget()
  he1.finishBurst()
  expect(he1.lines).toHaveLength(1)

  wall = SHIFT_REC_END_MS
  const he2 = createHarness({ wallNow: () => wall })
  he2.arm()
  he2.patchFrame({ refTop: 260 })
  he2.triggerWidget()
  he2.finishBurst()
  expect(he2.lines, 'expired recorder emits no line').toEqual([])
  expect(he2.readFrameCalls).toBe(0)
  expect(he2.stops).toBe(1)

  // Mid-burst expiry crossing endMs before emit drops the line and disconnects
  wall = SHIFT_REC_END_MS - 1
  const heMid = createHarness({ wallNow: () => wall })
  heMid.arm()
  heMid.patchFrame({ refTop: 260 })
  heMid.triggerWidget()
  wall = SHIFT_REC_END_MS
  heMid.finishBurst()
  expect(heMid.lines, 'mid-burst expiry emits no line').toEqual([])
  expect(heMid.stops).toBe(1)

  // wallNow throwing -> treated as expired
  const he3 = createHarness({ wallNow: () => { throw new Error('clock broken') } })
  he3.arm()
  expect(he3.stops).toBe(1)
  expect(he3.lines).toEqual([])

  // Ongoing detected via cutoff frame-to-frame drift (without late trigger) + delegated widget row kind
  const hd = createHarness({
    layout: 'body',
    ref: { kind: 'del', id: 'del_row_1', widgetId: 'todoer-widget-del', hostItemId: 'pin_item', rowOrder: ['del_row_1'] },
    widgets: [{ id: 'todoer-widget-del', hostItemId: 'pin_item', top: 100, bottom: 260, height: 160 }],
  })
  hd.arm()
  let cutCalls = 0
  hd.setReadOverride(() => {
    cutCalls++
    return { ...hd.frame, refTop: 220 + cutCalls * 5 }
  })
  hd.triggerWidget()
  hd.finishBurst()
  expect(hd.lines).toHaveLength(1)
  expect(hd.lines[0]).toContain(' r=del e=1 v=10 ') // ongoing (0x10)
  expect(hd.lines[0]).not.toContain('del_row_1')
})

test('hold 3a: failed point-hit and multi-column do not retry every 4s over 10 idle minutes (Body and Page)', () => {
  // Body: failed point-hit misses once and waits for fresh activity/readiness (not 149 reads in 10 min)
  const hMiss = createHarness({ layout: 'body' })
  hMiss.patchFrame({ ref: null, refTop: null, refStatus: 'missing' })
  hMiss.rec.kick()
  hMiss.advance(600_000)
  expect(hMiss.readFrameCalls, 'failed point-hit reads once and stops retrying while idle').toBe(1)
  expect(hMiss.observeCalls).toBe(0)

  // Fresh activity after ref becomes available arms cleanly
  const validRef: ShiftRef = { kind: 'card', id: 'ref_card_id', widgetId: null, hostItemId: 'ref_card_id', rowOrder: null }
  hMiss.patchFrame({ ref: validRef, refTop: 220, refStatus: 'ok' })
  hMiss.rec.onPointerDown()
  hMiss.advance(SHIFT_REC_LIMITS.quietMs)
  hMiss.flushRafs(2)
  expect(hMiss.observeCalls, 'arms after fresh activity once valid ref exists').toBe(1)

  // Page: multi-column frame misses once and waits for fresh reflow/readiness
  const hMulti = createHarness({ layout: 'page' })
  hMulti.patchFrame({ singleColumn: false })
  hMulti.rec.kick()
  hMulti.advance(600_000)
  expect(hMulti.readFrameCalls, 'multi-column reads once and stops retrying while idle').toBe(1)
  expect(hMulti.observeCalls).toBe(0)

  // readShiftDomFrame rejects multi-column BEFORE any DOM query or geometry read
  let domCalls = 0
  let scrollReads = 0
  const fakeDoc = {
    querySelectorAll: () => { domCalls++; return [] },
    documentElement: { get clientWidth() { domCalls++; return 1200 } },
    activeElement: null,
  } as unknown as Document
  const fakeWin = { innerHeight: 800, innerWidth: 1200 } as unknown as Window
  const fakeScroller = {
    get scrollTop() { scrollReads++; return 0 },
    get scrollHeight() { scrollReads++; return 2000 },
  } as unknown as HTMLElement
  const f = readShiftDomFrame(fakeDoc, fakeWin, fakeScroller, 1, 2, null)
  expect(f?.singleColumn).toBe(false)
  expect(domCalls, 'multi-column performs zero DOM queries').toBe(0)
  expect(scrollReads, 'multi-column performs zero scroll geometry reads').toBe(0)
})

test('hold 3a: 12 bursts canceled by pointer input stop permanently at burst 12 with no 13th observer install (Body and Page)', () => {
  for (const layout of ['body', 'page'] as const) {
    const h = createHarness({ layout })
    for (let i = 0; i < 12; i++) {
      h.arm()
      h.triggerWidget()
      h.rec.onPointerDown()
    }
    expect(h.stops, `${layout}: stopped permanently on exit from 12th burst`).toBe(1)
    expect(h.observeCalls, `${layout}: exactly 12 observer installs, never 13`).toBe(12)
    expect(h.activeObservers, `${layout}: zero observers left active`).toBe(0)
    const readsAfterStop = h.readFrameCalls
    h.advance(SHIFT_REC_LIMITS.quietMs * 2)
    h.rec.kick()
    h.advance(SHIFT_REC_LIMITS.quietMs)
    expect(h.observeCalls, `${layout}: no observer install after permanent stop`).toBe(12)
    expect(h.readFrameCalls, `${layout}: no frame reads after permanent stop`).toBe(readsAfterStop)
  }
})

test('hold 3a: repeated arm-and-cancel cycles without starting a burst are bounded and stop permanently', () => {
  const h = createHarness({ layout: 'body' })
  for (let i = 0; i < 40; i++) {
    h.arm()
    h.rec.onPointerDown()
  }
  expect(h.stops, 'arm-attempt cap triggers permanent stop').toBe(1)
  expect(h.observeCalls, 'arm attempts bounded strictly').toBeLessThanOrEqual(24)
  expect(h.activeObservers, 'zero observers left active after arm cap').toBe(0)
})

test('hold 3a: armed idle observer cleans up automatically at deadline and on resume past deadline (Body and Page)', () => {
  // Body: armed and completely idle while wall clock crosses SHIFT_REC_END_MS -> deadline timer tears down observer
  const startWall = SHIFT_REC_END_MS - 30_000
  let baseNow = 0
  const h = createHarness({
    layout: 'body',
    wallNow: () => startWall + (h.now - baseNow),
  })
  baseNow = h.now
  h.arm()
  expect(h.activeObservers, 'observer active while armed before deadline').toBe(1)
  expect(h.stops).toBe(0)
  h.advance(35_000) // crosses SHIFT_REC_END_MS with ZERO triggers
  expect(h.stops, 'deadline timer stopped idle armed recorder at expiry').toBe(1)
  expect(h.activeObservers, 'idle armed observer disconnected at deadline').toBe(0)
  expect(h.lines).toEqual([])

  // Page: slept/hidden across deadline, then resumed -> kick() cleans up immediately with zero reads
  let wall = SHIFT_REC_END_MS - 10_000
  const hr = createHarness({ layout: 'page', wallNow: () => wall })
  hr.arm()
  hr.rec.onHide()
  const readsBefore = hr.readFrameCalls
  wall = SHIFT_REC_END_MS + 5_000
  hr.rec.kick()
  expect(hr.stops, 'resume past deadline stops permanently').toBe(1)
  expect(hr.activeObservers).toBe(0)
  expect(hr.readFrameCalls, 'no reads on resume past deadline').toBe(readsBefore)
})

function makeFakeEventTarget() {
  const map = new Map<string, Set<EventListener>>()
  return {
    addEventListener(type: string, fn: EventListener) {
      let set = map.get(type)
      if (!set) {
        set = new Set()
        map.set(type, set)
      }
      set.add(fn)
    },
    removeEventListener(type: string, fn: EventListener) {
      map.get(type)?.delete(fn)
    },
    dispatch(type: string, event: unknown = {}) {
      for (const fn of [...(map.get(type) ?? [])]) fn(event as Event)
    },
    count() {
      let n = 0
      for (const set of map.values()) n += set.size
      return n
    },
  }
}

test('hold 3b: 7 seconds hidden starts fresh 4s quiet time on return instead of rearming in 2 frames (Body and Page)', () => {
  for (const layout of ['body', 'page'] as const) {
    const h = createHarness({ layout })
    h.arm()
    expect(h.activeObservers).toBe(1)
    h.rec.onHide()
    expect(h.activeObservers).toBe(0)
    h.advance(7_000) // hidden for 7 seconds
    h.rec.kick() // returns visible
    h.flushRafs(4)
    h.advance(1_000)
    expect(h.activeObservers, `${layout}: must NOT rearm in 2 frames after 7s hidden`).toBe(0)
    h.advance(SHIFT_REC_LIMITS.quietMs)
    h.flushRafs(2)
    expect(h.activeObservers, `${layout}: rearms after fresh 4s quiet on return`).toBe(1)
  }
})

test('hold 3b: missing touchend resets on hide/return; held touch stays suppressed while visible until release (Body and Page)', () => {
  // Body: missing touchend across hide and return
  const hb = createHarness({ layout: 'body' })
  hb.arm()
  hb.rec.onTouch(1) // touchstart without touchend
  hb.rec.onHide()
  hb.advance(1_000)
  hb.rec.kick()
  hb.advance(SHIFT_REC_LIMITS.quietMs)
  hb.flushRafs(2)
  expect(hb.activeObservers, 'Body: missing touchend cleared across hide/return').toBe(1)

  // Page: held touch stays suppressed while visible past 15s, then requires 4s fresh quiet after zero-touch release
  const hp = createHarness({ layout: 'page' })
  hp.arm()
  hp.rec.onTouch(1) // touchstart without touchend
  hp.advance(5_000)
  expect(hp.activeObservers, 'Page: touch suppresses arming while active').toBe(0)
  hp.advance(10_000)
  hp.flushRafs(2)
  expect(hp.activeObservers, 'Page: held touch stays suppressed past 15s without end/cancel').toBe(0)
  hp.rec.onTouch(0)
  hp.advance(3_500)
  expect(hp.activeObservers, 'Page: requires fresh 4s quiet after touch release').toBe(0)
  hp.advance(600)
  hp.flushRafs(2)
  expect(hp.activeObservers, 'Page: rearms after zero-touch release and 4s fresh quiet').toBe(1)
})

function createHostHarness(layout: ShiftLayout, opts: { msBeforeExpiry?: number } = {}) {
  const startT = 10_000
  let t = startT
  let maxT = t
  let nextId = 1
  const timers: Task[] = []
  const rafs: { id: number; fn: () => void; cleared: boolean }[] = []
  const lines: string[] = []
  let visible = false
  let ownerOk = true
  let canStartFlag = true
  let ready = true
  let mutateWidget: (() => void) | null = null
  let observeCalls = 0
  let disconnectCalls = 0
  const fakeWin = makeFakeEventTarget()
  const fakeVv = makeFakeEventTarget()
  const fakeBody = makeFakeEventTarget()
  const winObj = Object.assign(fakeWin, { visualViewport: fakeVv }) as unknown as Window
  const scrollTarget = (layout === 'page' ? fakeWin : fakeBody) as unknown as EventTarget
  const ref: ShiftRef = { kind: 'card', id: 'ref_card_id', widgetId: null, hostItemId: 'ref_card_id', rowOrder: null }
  const focusBody = { tag: 'BODY' }
  let frame: ShiftFrame = {
    singleColumn: true,
    dragging: false,
    scrollTop: 500,
    vpOffsetTop: 0,
    vpHeight: 800,
    vpWidth: 390,
    docWidth: 390,
    scale: 1,
    appliedZoom: 1,
    layoutHeight: 3000,
    editorFocused: false,
    focusKey: focusBody,
    ref,
    refTop: 220,
    refStatus: 'ok',
    widgets: [{ id: 'todoer-widget-main', hostItemId: 'pin_item', top: -120, bottom: -20, height: 100 }],
  }
  const wallStart = SHIFT_REC_END_MS - (opts.msBeforeExpiry ?? 60_000)
  const wall = () => wallStart + (t - startT)
  const setClock = (nextT: number) => {
    const mono = Math.max(t, nextT)
    if (mono < maxT) throw new Error(`clock rewound: ${mono} < ${maxT}`)
    t = maxT = mono
  }
  const host = createShiftHost({
    create: ({ onDisarm, onStop }) =>
      createShiftRecorder({
        layout,
        sink: line => lines.push(line),
        isOwner: () => visible && ownerOk,
        isReady: () => ready,
        readFrame: () => frame,
        itemIndex: () => 2,
        readerScrollSeq: () => 0,
        lastReaderScrollTime: () => 0,
        lastEditTime: () => 0,
        observeWidgets: (_ids, fn) => {
          observeCalls++
          mutateWidget = fn
          return () => {
            disconnectCalls++
            if (mutateWidget === fn) mutateWidget = null
          }
        },
        onDisarm,
        onStop,
        now: () => t,
        wallNow: wall,
        setTimer: (fn, ms) => {
          const task: Task = { id: nextId++, at: t + Math.max(0, ms), fn, cleared: false }
          timers.push(task)
          return task.id
        },
        clearTimer: id => {
          const task = timers.find(x => x.id === id)
          if (task) task.cleared = true
        },
        requestFrame: fn => {
          const entry = { id: nextId++, fn, cleared: false }
          rafs.push(entry)
          return entry.id
        },
        cancelFrame: id => {
          const entry = rafs.find(x => x.id === id)
          if (entry) entry.cleared = true
        },
      }),
    bind: rec => bindShiftDom(winObj, scrollTarget, rec),
    canStart: () => visible && ownerOk && canStartFlag,
    wallNow: wall,
  })
  const flushRafs = (max = 1) => {
    for (let i = 0; i < max; i++) {
      const batch = rafs.splice(0, rafs.length).filter(r => !r.cleared)
      if (!batch.length) break
      setClock(t + 16)
      for (const r of batch) r.fn()
    }
  }
  const advance = (ms: number) => {
    const target = t + Math.max(0, ms)
    while (true) {
      const due = timers.filter(x => !x.cleared && x.at <= target).sort((a, b) => a.at - b.at)
      if (!due.length) break
      const next = due[0]
      next.cleared = true
      setClock(next.at)
      next.fn()
      flushRafs(2)
    }
    setClock(target)
    flushRafs(2)
  }
  const listenerCount = () => fakeWin.count() + fakeVv.count() + fakeBody.count()
  return {
    host,
    lines,
    fakeWin,
    setVisible: (v: boolean) => { visible = v },
    setOwnerOk: (v: boolean) => { ownerOk = v },
    setCanStart: (v: boolean) => { canStartFlag = v },
    setReady: (v: boolean) => { ready = v },
    patchFrame: (p: Partial<ShiftFrame>) => { frame = { ...frame, ...p } },
    triggerWidget: () => mutateWidget?.(),
    listenerCount,
    get activeTimers() { return timers.filter(x => !x.cleared).length },
    get activeObservers() { return observeCalls - disconnectCalls },
    flushRafs,
    advance,
  }
}

test('hold 3b: ready while hidden then visible binds all 15 listeners before arming so pointerdown cancels burst (Body and Page)', () => {
  for (const layout of ['body', 'page'] as const) {
    const h = createHostHarness(layout)
    // Ready while hidden -> start does nothing (0 listeners, 0 observers)
    h.setVisible(false)
    h.setReady(true)
    h.host.start()
    h.advance(SHIFT_REC_LIMITS.quietMs + 200)
    expect(h.listenerCount(), `${layout}: 0 listeners while hidden`).toBe(0)
    expect(h.activeObservers, `${layout}: 0 observers while hidden`).toBe(0)

    // Becomes visible -> single guarded start binds all 15 listeners before arming
    h.setVisible(true)
    h.host.start()
    expect(h.listenerCount(), `${layout}: all 15 listeners bound on visible return`).toBe(15)
    h.advance(SHIFT_REC_LIMITS.quietMs)
    h.flushRafs(2)
    expect(h.activeObservers, `${layout}: observer active after quiet window`).toBe(1)

    // Widget mutation + pointerdown -> listener hears press and cancels burst (NOT v=0 m=55,55,55!)
    h.patchFrame({ refTop: 275 })
    h.triggerWidget()
    h.fakeWin.dispatch('pointerdown')
    h.advance(SHIFT_REC_LIMITS.cutoffMs + 200)
    expect(h.lines, `${layout}: pointerdown cancels burst cleanly`).toEqual([])
  }
})

test('hold 3b: terminal stop clears live recorder so reevaluated ready block leaves 0 listeners; hide, recovery, account change and destroy detach listeners (Body and Page)', () => {
  for (const layout of ['body', 'page'] as const) {
    const h = createHostHarness(layout)
    h.setVisible(true)
    h.host.start()
    expect(h.listenerCount()).toBe(15)

    // Hide detaches all 15 listeners; visible return rebinds 15
    h.host.active!.onHide()
    expect(h.listenerCount(), `${layout}: hide detaches all 15 listeners`).toBe(0)
    h.host.start()
    expect(h.listenerCount(), `${layout}: return rebinds all 15 listeners`).toBe(15)

    // Recovery detaches all 15 listeners; returning to non-recovery rebinds 15
    h.host.active!.onRecovery()
    expect(h.listenerCount(), `${layout}: recovery detaches all 15 listeners`).toBe(0)
    h.host.start()
    expect(h.listenerCount()).toBe(15)

    // Emit 4 lines (1 quiet + 3 moves) -> terminal stop detaches 15 -> 0 and clears host.active
    let top = 220
    for (let i = 0; i < 4; i++) {
      h.advance(SHIFT_REC_LIMITS.quietMs)
      h.flushRafs(2)
      if (i > 0) {
        top += 20
        h.patchFrame({ refTop: top })
      }
      h.triggerWidget()
      h.advance(SHIFT_REC_LIMITS.cutoffMs + 200)
    }
    expect(h.lines).toHaveLength(4)
    expect(h.listenerCount(), `${layout}: terminal stop detaches 15 -> 0`).toBe(0)
    expect(h.host.active, `${layout}: live recorder cleared on terminal stop`).toBeNull()

    // Reevaluating ready block and calling destroy again leave 0 listeners attached
    h.host.start()
    h.host.active?.destroy()
    h.host.start()
    expect(h.listenerCount(), `${layout}: reevaluated ready block does not rebind listeners`).toBe(0)
    expect(h.activeObservers).toBe(0)

    // Account change and destroy hooks on a fresh host also detach 15 -> 0 and clear host.active
    const ha = createHostHarness(layout)
    ha.setVisible(true)
    ha.host.start()
    expect(ha.listenerCount()).toBe(15)
    ha.host.active!.onAccountChange()
    expect(ha.listenerCount(), `${layout}: onAccountChange detaches all 15`).toBe(0)
    expect(ha.host.active, `${layout}: onAccountChange clears live recorder`).toBeNull()
    ha.host.start()
    expect(ha.listenerCount()).toBe(0)

    const hd = createHostHarness(layout)
    hd.setVisible(true)
    hd.host.start()
    expect(hd.listenerCount()).toBe(15)
    hd.host.active!.destroy()
    expect(hd.listenerCount(), `${layout}: destroy detaches all 15`).toBe(0)
    expect(hd.host.active, `${layout}: destroy clears live recorder`).toBeNull()
    hd.host.start()
    expect(hd.listenerCount()).toBe(0)
  }
})

test('hold 3c: zero height delta does not emit e=2 v=0 da=0 or spend the quiet slot (Body and Page)', () => {
  for (const layout of ['body', 'page'] as const) {
    const h = createHarness({ layout })
    h.arm()
    // Just-rendered item with unchanged height (delta = 0) must be skipped
    h.rec.noteItemHeight('other_above', 1, 0)
    h.finishBurst()
    expect(h.lines, `${layout}: zero delta must not emit e=2 v=0 da=0`).toEqual([])
    // Quiet slot must still be unspent for a real quiet control
    h.triggerWidget()
    h.finishBurst()
    expect(h.lines, `${layout}: quiet slot still available after zero delta`).toHaveLength(1)
    expect(h.lines[0]).toContain(' e=1 v=0 ')
  }
})

test('hold 3c: only relevant widgets at or above reference are observed, excluding lower lists (Body and Page)', () => {
  for (const layout of ['body', 'page'] as const) {
    const h = createHarness({
      layout,
      widgets: [
        { id: 'todoer-widget-above', hostItemId: 'pin_above', top: -120, bottom: -20, height: 100 },
        { id: 'todoer-widget-below', hostItemId: 'pin_below', top: 340, bottom: 440, height: 100 },
      ],
    })
    h.arm()
    expect(h.observedWidgetIds, `${layout}: only upper widget observed, lower widget excluded`).toEqual([
      'todoer-widget-above',
    ])
  }
})

test('hold 3c: missing ref with scroll and +40 then ref loss with +70 scroll drop without stale final or spending slots (Body and Page)', () => {
  for (const layout of ['body', 'page'] as const) {
    const h = createHarness({ layout })
    h.arm()

    // Sequence 1: missing ref + scroll jump (+70) -> dropped, spends neither quiet nor movement slot
    h.patchFrame({ refStatus: 'missing', refTop: null, scrollTop: 570 })
    h.rec.onScrollEvent()
    h.finishBurst()
    expect(h.lines, `${layout}: missing ref + scroll must not emit or spend a movement slot`).toEqual([])

    // Sequence 2: frame 1 measures +40, then ref is lost with +70 scroll -> must NOT emit stale v=1 ds=70 m=40,40,40
    h.patchFrame({ refStatus: 'ok', refTop: 220, scrollTop: 500 })
    h.advance(SHIFT_REC_LIMITS.quietMs)
    h.flushRafs(2)
    let reads = 0
    h.setReadOverride(() => {
      reads++
      if (reads === 1) return { ...h.frame, refTop: 260, refStatus: 'ok' }
      return { ...h.frame, refTop: null, refStatus: 'missing', scrollTop: 570 }
    })
    h.rec.onScrollEvent()
    h.finishBurst()
    h.setReadOverride(null)
    expect(h.lines, `${layout}: +40 followed by ref loss +70 scroll must not emit stale final`).toEqual([])

    // All 4 usable slots (1 quiet + 3 moves) remain available
    h.patchFrame({ refStatus: 'ok', refTop: 220, scrollTop: 500 })
    let top = 220
    for (let i = 0; i < 4; i++) {
      h.advance(SHIFT_REC_LIMITS.quietMs)
      h.flushRafs(2)
      if (i > 0) {
        top += 20
        h.patchFrame({ refTop: top })
      }
      h.triggerWidget()
      h.finishBurst()
    }
    expect(h.lines, `${layout}: all 1 quiet + 3 move slots preserved for usable samples`).toHaveLength(4)
  }
})

test('hold 3c: non-finite refTop and widget numbers never arm or pass as clean zero; hidden, ambig, and widgetsLost drop without spending slots (Body and Page)', () => {
  for (const layout of ['body', 'page'] as const) {
    // Non-finite refTop refuses to arm
    const hNanArm = createHarness({ layout })
    hNanArm.patchFrame({ refStatus: 'ok', refTop: Number.NaN })
    hNanArm.arm()
    expect(hNanArm.activeObservers, `${layout}: NaN refTop must not arm`).toBe(0)

    // Non-finite widget height refuses to arm
    const hBadW = createHarness({
      layout,
      widgets: [{ id: 'todoer-widget-main', hostItemId: 'pin_item', top: -120, bottom: -20, height: Number.NaN }],
    })
    hBadW.arm()
    expect(hBadW.activeObservers, `${layout}: NaN widget height must not arm`).toBe(0)

    // Mid-burst non-finite refTop, non-finite widget height, hidden, ambig, and widgetsLost all drop and preserve slots
    const h = createHarness({ layout })
    const invalidFrames: readonly [string, Partial<ShiftFrame>][] = [
      ['NaN refTop', { refStatus: 'ok', refTop: Number.NaN }],
      ['Infinity refTop', { refStatus: 'ok', refTop: Number.POSITIVE_INFINITY }],
      ['NaN widget height', {
        widgets: [{ id: 'todoer-widget-main', hostItemId: 'pin_item', top: -120, bottom: -20, height: Number.NaN }],
      }],
      ['hidden ref', { refStatus: 'hidden', refTop: null, scrollTop: 540 }],
      ['ambig ref', { refStatus: 'ambig', refTop: null, scrollTop: 580 }],
      ['widgetsLost', { refTop: 260, widgetsLost: true }],
    ]
    for (const [label, patch] of invalidFrames) {
      h.patchFrame({
        refStatus: 'ok',
        refTop: 220,
        scrollTop: 500,
        widgetsLost: false,
        widgets: [{ id: 'todoer-widget-main', hostItemId: 'pin_item', top: -120, bottom: -20, height: 100 }],
      })
      h.arm()
      h.patchFrame(patch)
      h.triggerWidget()
      h.finishBurst()
      expect(h.lines, `${layout}: ${label} must drop without emitting`).toEqual([])
    }

    // Quiet control slot is STILL unspent after all 6 invalid bursts
    h.patchFrame({
      refStatus: 'ok',
      refTop: 220,
      scrollTop: 500,
      widgetsLost: false,
      widgets: [{ id: 'todoer-widget-main', hostItemId: 'pin_item', top: -120, bottom: -20, height: 100 }],
    })
    h.arm()
    h.triggerWidget()
    h.finishBurst()
    expect(h.lines, `${layout}: quiet slot still open after invalid bursts`).toHaveLength(1)
    expect(h.lines[0]).toContain(' v=0 ')
  }
})

const ROUTE_SHIFT_FLAGS = [
  'authStateReceived',
  'confirmedUid',
  'user',
  'loadingVisible',
  'initialized',
  'headerScrolled',
  'renderingVisibleItems',
  'signedin',
  'recoveryPrompt',
  'reloading',
  'reloading_after_restore',
  'ingressStopped',
  'clearingFirestoreCache',
  'firestore_shutdown_prompted',
  'nativeNeedsReload',
] as const

type RouteShiftFlag = (typeof ROUTE_SHIFT_FLAGS)[number]

function loadRouteShiftEffect() {
  const src = readFileSync(resolve(process.cwd(), 'src/routes/index.svelte'), 'utf8')
  const start = src.indexOf('  $: {\n    void [\n      authStateReceived,')
  if (start < 0) throw new Error('shiftHost reactive block not found in src/routes/index.svelte')
  const end = src.indexOf('\n  }\n  const onSyncSignPointerDown', start)
  if (end < 0) throw new Error('shiftHost reactive block end not found in src/routes/index.svelte')
  const reactiveStmt = src.slice(start, end + 4).trim()
  const decls = ROUTE_SHIFT_FLAGS.map(f => `  let ${f} = false`).join('\n')
  const mutator = ROUTE_SHIFT_FLAGS.map(f => `    if (k === '${f}') ${f} = v`).join('\n')
  const wrapper =
    `<script>\n` +
    `  export let shiftHost = null\n` +
    `${decls}\n` +
    `  export function setFlag(k, v) {\n${mutator}\n  }\n` +
    `  ${reactiveStmt}\n` +
    `</script>\n`
  const compiled = compile(wrapper, { filename: 'shift_effect_probe.svelte' }).js.code
  const depMatch = compiled.match(/\$\.legacy_pre_effect\(\s*\(\)\s*=>\s*\(([\s\S]*?)\),\s*\(\)\s*=>/)
  if (!depMatch) throw new Error('could not extract compiled legacy_pre_effect dependencies')
  const deps = new Set<string>(Array.from(depMatch[1].matchAll(/\$\.get\((\w+)\)/g), m => m[1]))
  const body = reactiveStmt.replace(/^\$:\s*/, '')
  const fn = new Function('shiftHost', ...ROUTE_SHIFT_FLAGS, body) as (
    shiftHost: ReturnType<typeof createShiftHost>,
    ...vals: unknown[]
  ) => void
  return {
    deps,
    run(state: Record<RouteShiftFlag, unknown>, shiftHost: ReturnType<typeof createShiftHost>) {
      fn(shiftHost, ...ROUTE_SHIFT_FLAGS.map(f => state[f]))
    },
  }
}

test('hold s3-1: first visible start behind modal 60s before expiry arms deadline timer and cleans up at cutoff (Body and Page)', () => {
  for (const layout of ['body', 'page'] as const) {
    // Ready control: binds, arms, and tears down cleanly after 61s
    const hReady = createHostHarness(layout, { msBeforeExpiry: 60_000 })
    hReady.setVisible(true)
    hReady.setReady(true)
    hReady.host.start()
    expect(hReady.listenerCount(), `${layout} ready control: 15 bound`).toBe(15)
    hReady.advance(61_000)
    expect(hReady.listenerCount(), `${layout} ready control: 0 listeners past cutoff`).toBe(0)
    expect(hReady.activeObservers, `${layout} ready control: 0 observers past cutoff`).toBe(0)
    expect(hReady.host.active, `${layout} ready control: live host cleared past cutoff`).toBeNull()

    // Modal-blocked start: canStart=true while isReady=false, 60s before cutoff -> 61 idle seconds must tear down
    const hModal = createHostHarness(layout, { msBeforeExpiry: 60_000 })
    hModal.setVisible(true)
    hModal.setCanStart(true)
    hModal.setReady(false)
    hModal.host.start()
    expect(hModal.listenerCount(), `${layout} modal-blocked: 15 listeners bound`).toBe(15)
    expect(hModal.activeObservers, `${layout} modal-blocked: not armed while modal open`).toBe(0)
    expect(hModal.activeTimers, `${layout} modal-blocked: expiry timer armed ahead of readiness`).toBeGreaterThanOrEqual(1)
    hModal.advance(61_000)
    expect(hModal.listenerCount(), `${layout} modal-blocked: 0 listeners past cutoff`).toBe(0)
    expect(hModal.activeObservers, `${layout} modal-blocked: 0 observers past cutoff`).toBe(0)
    expect(hModal.activeTimers, `${layout} modal-blocked: 0 timers left past cutoff`).toBe(0)
    expect(hModal.host.active, `${layout} modal-blocked: live host cleared past cutoff`).toBeNull()
    expect(hModal.lines).toEqual([])
  }
})

test('hold s3-2: armed page detaches listeners and observer via actual route reactive block on all four extra recovery flags (Body and Page)', () => {
  const routeEffect = loadRouteShiftEffect()
  const extraRecoveryFlags = [
    'ingressStopped',
    'clearingFirestoreCache',
    'firestore_shutdown_prompted',
    'nativeNeedsReload',
  ] as const
  const baseState = (): Record<RouteShiftFlag, unknown> => ({
    authStateReceived: true,
    confirmedUid: 'owner',
    user: { uid: 'owner' },
    loadingVisible: false,
    initialized: true,
    headerScrolled: true,
    renderingVisibleItems: false,
    signedin: true,
    recoveryPrompt: null,
    reloading: false,
    reloading_after_restore: false,
    ingressStopped: false,
    clearingFirestoreCache: false,
    firestore_shutdown_prompted: false,
    nativeNeedsReload: false,
  })
  for (const layout of ['body', 'page'] as const) {
    for (const flag of extraRecoveryFlags) {
      const h = createHostHarness(layout)
      const state = baseState()
      h.setVisible(true)
      routeEffect.run(state, h.host)
      h.advance(SHIFT_REC_LIMITS.quietMs)
      h.flushRafs(2)
      expect(h.listenerCount(), `${layout}/${flag}: armed with 15 listeners`).toBe(15)
      expect(h.activeObservers, `${layout}/${flag}: armed with 1 observer`).toBe(1)

      // Flip the flag as the route does (items error, cache clear, Firestore shutdown, nativeNeedsReload)
      state[flag] = true
      h.setOwnerOk(false)
      expect(routeEffect.deps.has(flag), `${layout}/${flag}: tracked in compiled route $: dependencies`).toBe(true)
      routeEffect.run(state, h.host)
      expect(h.listenerCount(), `${layout}/${flag}: route reactive block detaches all 15 listeners`).toBe(0)
      expect(h.activeObservers, `${layout}/${flag}: route reactive block disconnects observer`).toBe(0)

      // Clearing the flag rebinds and starts a fresh 4s quiet window
      state[flag] = false
      h.setOwnerOk(true)
      routeEffect.run(state, h.host)
      expect(h.listenerCount(), `${layout}/${flag}: rebinds 15 listeners when flag clears`).toBe(15)
      h.advance(SHIFT_REC_LIMITS.quietMs)
      h.flushRafs(2)
      expect(h.activeObservers, `${layout}/${flag}: rearms after fresh quiet window`).toBe(1)
    }
  }
})

test('hold s3-3: onNavigation and onReflow after hide before another host start cannot arm without bound listeners (Body and Page)', () => {
  for (const layout of ['body', 'page'] as const) {
    for (const cb of ['onNavigation', 'onReflow'] as const) {
      const h = createHostHarness(layout)
      h.setVisible(true)
      h.host.start()
      h.advance(SHIFT_REC_LIMITS.quietMs)
      h.flushRafs(2)
      expect(h.listenerCount()).toBe(15)
      expect(h.activeObservers).toBe(1)

      // Hide detaches all 15 listeners and disarms
      h.setVisible(false)
      h.host.active!.onHide()
      expect(h.listenerCount()).toBe(0)
      expect(h.activeObservers).toBe(0)

      // Restore eligibility without calling host.start(), then fire detached route callback
      h.setVisible(true)
      h.host.active![cb]()
      h.advance(4_200)
      h.patchFrame({ refTop: 275 })
      h.triggerWidget()
      h.fakeWin.dispatch('pointerdown')
      h.advance(SHIFT_REC_LIMITS.cutoffMs + 200)
      expect(h.listenerCount(), `${layout}/${cb}: still unbound`).toBe(0)
      expect(h.activeObservers, `${layout}/${cb}: detached callback must not arm observer`).toBe(0)
      expect(h.lines, `${layout}/${cb}: must not emit unbound burst through pointerdown`).toEqual([])

      // Only a bound host.start() re-enables scheduling
      h.host.start()
      expect(h.listenerCount(), `${layout}/${cb}: host.start binds 15 listeners`).toBe(15)
      h.advance(SHIFT_REC_LIMITS.quietMs)
      h.flushRafs(2)
      expect(h.activeObservers, `${layout}/${cb}: arms cleanly after bound start`).toBe(1)
    }
  }
})

test('hold s3-4: held touch stays suppressed past 14.5s without end/cancel and requires 4 fresh quiet seconds after release (Body and Page)', () => {
  for (const layout of ['body', 'page'] as const) {
    for (const releaseEvent of ['touchcancel', 'touchend'] as const) {
      const h = createHostHarness(layout)
      h.setVisible(true)
      h.host.start()
      h.advance(SHIFT_REC_LIMITS.quietMs)
      h.flushRafs(2)
      expect(h.activeObservers).toBe(1)

      // Stationary finger held down for 14.5s with no end/cancel -> stays suppressed, emits nothing
      h.fakeWin.dispatch('touchstart', { touches: [{}] })
      expect(h.activeObservers, `${layout}/${releaseEvent}: touchstart disarms observer`).toBe(0)
      h.advance(14_500)
      h.patchFrame({ refTop: 275 })
      h.triggerWidget()
      h.advance(SHIFT_REC_LIMITS.cutoffMs + 200)
      expect(h.activeObservers, `${layout}/${releaseEvent}: still suppressed after 14.5s with finger down`).toBe(0)
      expect(h.lines, `${layout}/${releaseEvent}: must not emit while finger stays down`).toEqual([])

      // Zero-touch end/cancel starts 4 fresh quiet seconds before rearming
      h.fakeWin.dispatch(releaseEvent, { touches: [] })
      h.advance(3_500)
      expect(h.activeObservers, `${layout}/${releaseEvent}: must wait full 4s fresh quiet after release`).toBe(0)
      h.advance(600)
      h.flushRafs(2)
      expect(h.activeObservers, `${layout}/${releaseEvent}: rearms after 4s fresh quiet`).toBe(1)
    }
  }
})
