// Temporary bounded diagnostic for page shifts at rest (`shift1 ` via `warnDiagnostic`).
// Owner-only, capped, fixed expiry, zero scroll writes, zero geometry reads inside event dispatch.

export const SHIFT_REC_VERSION = 'shift1'
export const SHIFT_REC_BUILD = '20261226a'
export const SHIFT_REC_END_ISO = '2027-01-09T08:00:00Z'
export const SHIFT_REC_END_MS = Date.parse(SHIFT_REC_END_ISO)

export const SHIFT_REC_LIMITS = Object.freeze({
  maxBursts: 12,
  maxArms: 24,
  maxLines: 4,
  maxQuiet: 1,
  maxMove: 3,
  minMovePx: 2,
  quietMs: 4000,
  midMs: 350,
  cutoffMs: 1200,
  ongoingTailMs: 200,
  motionQuietMs: 500,
  maxLineChars: 199,
})

export const SHIFT_REC_RE = new RegExp(
  [
    '^shift1',
    'b=[0-9a-z]{1,12}',
    'n=(?:[1-9]|1[0-2])',
    'l=(?:body|page)',
    'a=(?:0|[1-9]\\d{0,7})',
    'r=(?:main|del|card)',
    'e=(?:0|1[0-9a-f]{2}|[1-9a-f][0-9a-f]?)',
    'v=(?:0|[1-3][0-9a-f]|[1-9a-f])',
    'dw=(?:0|-?[1-9]\\d{0,3})',
    'da=(?:0|-?[1-9]\\d{0,3})',
    'ds=(?:0|-?[1-9]\\d{0,4})',
    'dv=(?:0|-?[1-9]\\d{0,3}),(?:0|-?[1-9]\\d{0,3})',
    'm=(?:0|-?[1-9]\\d{0,3}),(?:0|-?[1-9]\\d{0,3}),(?:0|-?[1-9]\\d{0,3})',
    'vc=(?:0|[1-9]\\d{0,2})$',
  ].join(' '),
)

// Bits 0x08 and 0x10 are reserved/unused (editor hooks removed; caret scroll counts as appJump 0x20).
export const SHIFT_EV = Object.freeze({
  widgetChild: 0x01,
  aboveHeight: 0x02,
  stampCross: 0x04,
  appJump: 0x20,
  scroll: 0x40,
  viewport: 0x80,
  editorFocus: 0x100,
})

export const SHIFT_VAL = Object.freeze({
  refMissing: 0x01,
  refHidden: 0x02,
  refAmbig: 0x04,
  refReordered: 0x08,
  ongoing: 0x10,
  signalUncertain: 0x20,
})

export type ShiftLayout = 'body' | 'page'
export type ShiftRefKind = 'main' | 'del' | 'card'
export type ShiftRefStatus = 'ok' | 'missing' | 'hidden' | 'ambig' | 'reordered'

export type ShiftRef = {
  readonly kind: ShiftRefKind
  readonly id: string
  readonly widgetId: string | null
  readonly hostItemId: string
  readonly rowOrder: readonly string[] | null
}

export type ShiftWidgetEdge = {
  readonly id: string
  readonly hostItemId: string
  readonly top: number
  readonly bottom: number
  readonly height: number
}

export type ShiftFrame = {
  readonly singleColumn: boolean
  readonly dragging: boolean
  readonly scrollTop: number
  readonly vpOffsetTop: number
  readonly vpHeight: number
  readonly vpWidth: number
  readonly docWidth: number
  readonly scale: number
  readonly appliedZoom: number
  readonly layoutHeight: number
  readonly editorFocused: boolean
  readonly focusKey: unknown
  readonly ref: ShiftRef | null
  readonly refTop: number | null
  readonly refStatus: ShiftRefStatus
  readonly widgets: readonly ShiftWidgetEdge[]
  readonly widgetsLost?: boolean
}

export type ShiftSample = {
  readonly build?: string
  readonly seq: number
  readonly layout: ShiftLayout
  readonly ageMs: number
  readonly refKind: ShiftRefKind
  readonly ev: number
  readonly val: number
  readonly dw: number
  readonly da: number
  readonly ds: number
  readonly dVpOff: number
  readonly dVpH: number
  readonly first: number
  readonly peak: number
  readonly final: number
  readonly vc: number
}

export type RemoteStampMark = {
  readonly changedId: string
  readonly prevIdx: number
  readonly prevRefIdx: number
}

export type ShiftRecDeps = {
  readonly layout: ShiftLayout
  readonly build?: string
  readonly sink: (line: string) => void
  readonly isOwner: () => boolean
  readonly isReady: () => boolean
  readonly readFrame: (ref: ShiftRef | null) => ShiftFrame | null
  readonly itemIndex: (id: string) => number | undefined
  readonly readerScrollSeq: () => number
  readonly lastReaderScrollTime: () => number
  readonly lastEditTime: () => number
  readonly observeWidgets: (widgetIds: readonly string[], onMutate: () => void) => () => void
  readonly onDisarm?: () => void
  readonly onStop?: () => void
  readonly now?: () => number
  readonly wallNow?: () => number
  readonly setTimer?: (fn: () => void, ms: number) => unknown
  readonly clearTimer?: (id: unknown) => void
  readonly requestFrame?: (fn: () => void) => unknown
  readonly cancelFrame?: (id: unknown) => void
}

export type ShiftRecorder = ReturnType<typeof createShiftRecorder>

type Burst = {
  seq: number
  ageMs: number
  lastTriggerAt: number
  ev: number
  val: number
  dw: number
  da: number
  ds: number
  dVpOff: number
  dVpH: number
  first: number | null
  peak: number | null
  final: number | null
  vc: number
  settledA: ShiftFrame | null
}

const MAX_TIMER_MS = 2_147_483_647
const BUILD_RE = /^[0-9a-z]{1,12}$/
const MULTI_COL_FRAME: ShiftFrame = Object.freeze({
  singleColumn: false,
  dragging: false,
  scrollTop: 0,
  vpOffsetTop: 0,
  vpHeight: 0,
  vpWidth: 0,
  docWidth: 0,
  scale: 1,
  appliedZoom: 1,
  layoutHeight: 0,
  editorFocused: false,
  focusKey: null,
  ref: null,
  refTop: null,
  refStatus: 'missing',
  widgets: [],
})
const INVALID_VAL_MASK =
  SHIFT_VAL.refMissing |
  SHIFT_VAL.refHidden |
  SHIFT_VAL.refAmbig |
  SHIFT_VAL.signalUncertain

const STATUS_VAL: Record<ShiftRefStatus, number> = {
  ok: 0,
  missing: SHIFT_VAL.refMissing,
  hidden: SHIFT_VAL.refHidden,
  ambig: SHIFT_VAL.refAmbig,
  reordered: SHIFT_VAL.refReordered,
}

const fin = (n: number): boolean => typeof n === 'number' && Number.isFinite(n)

const clampInt = (n: number, lo: number, hi: number): number =>
  typeof n !== 'number' || Number.isNaN(n)
    ? lo > 0
      ? lo
      : 0
    : Math.max(lo, Math.min(hi, Math.round(n))) || 0

const maskHex = (n: number, max: number): string =>
  fin(n) ? (Math.max(0, Math.trunc(n)) & max).toString(16) : '0'

const finiteWidget = (w: ShiftWidgetEdge): boolean =>
  fin(w.top) && fin(w.bottom) && fin(w.height) && w.height >= 0

const finiteFrame = (f: ShiftFrame): boolean =>
  fin(f.scrollTop) &&
  fin(f.vpOffsetTop) &&
  fin(f.vpHeight) &&
  fin(f.vpWidth) &&
  fin(f.docWidth) &&
  fin(f.scale) &&
  f.scale > 0 &&
  fin(f.appliedZoom) &&
  f.appliedZoom > 0 &&
  fin(f.layoutHeight) &&
  (f.refTop === null || fin(f.refTop)) &&
  f.widgets.every(finiteWidget)

const sameRef = (a: ShiftRef, b: ShiftRef): boolean =>
  a.kind === b.kind &&
  a.id === b.id &&
  a.widgetId === b.widgetId &&
  a.hostItemId === b.hostItemId

const framesDiffer = (a: ShiftFrame, b: ShiftFrame): boolean =>
  Math.abs(b.scrollTop - a.scrollTop) >= 0.5 ||
  Math.abs(b.vpOffsetTop - a.vpOffsetTop) >= 0.5 ||
  Math.abs(b.vpHeight - a.vpHeight) >= 0.5 ||
  Math.abs(b.layoutHeight - a.layoutHeight) >= 0.5 ||
  (a.refTop != null && b.refTop != null && Math.abs(b.refTop - a.refTop) >= 0.5)

const framesStable = (a: ShiftFrame, b: ShiftFrame): boolean =>
  !framesDiffer(a, b) &&
  Math.abs(b.vpWidth - a.vpWidth) <= 0.5 &&
  Math.abs(b.docWidth - a.docWidth) <= 0.5 &&
  Math.abs(b.scale - a.scale) <= 0.001 &&
  Math.abs(b.appliedZoom - a.appliedZoom) <= 0.001 &&
  a.focusKey === b.focusKey &&
  a.widgets.length === b.widgets.length &&
  a.widgets.every(
    (w, i) =>
      w.id === b.widgets[i].id &&
      Math.abs(w.top - b.widgets[i].top) <= 0.5 &&
      Math.abs(w.bottom - b.widgets[i].bottom) <= 0.5 &&
      Math.abs(w.height - b.widgets[i].height) <= 0.5,
  )

export const docMovement = (dVis: number, dScroll: number, dVpOff: number): number =>
  dVis + dScroll + dVpOff

export function hasRowCrossed(
  baseOrder: readonly string[],
  curOrder: readonly string[],
  refId: string,
): boolean {
  const bi = baseOrder.indexOf(refId)
  const ci = curOrder.indexOf(refId)
  const pos = new Map<string, number>(curOrder.map((id, i) => [id, i]))
  return (
    bi >= 0 &&
    ci >= 0 &&
    baseOrder.some((id, i) => {
      const j = pos.get(id)
      return i !== bi && j !== undefined && (i < bi) !== (j < ci)
    })
  )
}

export function formatShiftLine(s: ShiftSample): string {
  const b = s.build && BUILD_RE.test(s.build) ? s.build : SHIFT_REC_BUILD
  return (
    `${SHIFT_REC_VERSION} b=${b} n=${clampInt(s.seq, 1, 12)} l=${s.layout}` +
    ` a=${clampInt(s.ageMs, 0, 99_999_999)} r=${s.refKind}` +
    ` e=${maskHex(s.ev, 0x1ff)} v=${maskHex(s.val, 0x3f)}` +
    ` dw=${clampInt(s.dw, -9999, 9999)} da=${clampInt(s.da, -9999, 9999)}` +
    ` ds=${clampInt(s.ds, -99999, 99999)}` +
    ` dv=${clampInt(s.dVpOff, -9999, 9999)},${clampInt(s.dVpH, -9999, 9999)}` +
    ` m=${clampInt(s.first, -9999, 9999)},${clampInt(s.peak, -9999, 9999)},${clampInt(s.final, -9999, 9999)}` +
    ` vc=${clampInt(s.vc, 0, 999)}`
  )
}

export function createShiftRecorder(deps: ShiftRecDeps) {
  const now = deps.now ?? Date.now
  const wallNow = deps.wallNow ?? Date.now
  const L = SHIFT_REC_LIMITS
  const setTimer = deps.setTimer ?? ((fn: () => void, ms: number) => setTimeout(fn, ms))
  const clearTimer = deps.clearTimer ?? ((id: unknown) => clearTimeout(id as ReturnType<typeof setTimeout>))
  const requestFrame = deps.requestFrame ?? ((fn: () => void) => requestAnimationFrame(fn))
  const cancelFrame = deps.cancelFrame ?? ((id: unknown) => cancelAnimationFrame(id as number))
  const timers = new Set<unknown>()
  const rafs = new Set<unknown>()

  let stopped = false
  let state: 'idle' | 'arm1' | 'arm2' | 'armed' | 'sampling' = 'idle'
  let bursts = 0
  let armAttempts = 0
  let quietLines = 0
  let moveLines = 0
  let totalLines = 0
  let activeTouches = 0
  let lastActivityAt = now()
  let armedAt = 0
  let seq0 = 0
  let edit0 = 0
  let armF1: ShiftFrame | null = null
  let base: ShiftFrame | null = null
  let burst: Burst | null = null
  let expectedFocus: unknown = null
  let widgetHosts = new Set<string>()
  let aboveWidgetBase = new Map<string, number>()
  let disarmed = true
  let armTimer: unknown = null
  let expiryTimer: unknown = null
  let unobserve: (() => void) | null = null

  const ok = (fn: () => boolean) => {
    try {
      return fn() === true
    } catch {
      return false
    }
  }

  const safeNum = (fn: () => number) => {
    try {
      const v = fn()
      return fin(v) ? v : 0
    } catch {
      return 0
    }
  }

  const expired = () => {
    try {
      const t = wallNow()
      return !fin(t) || t >= SHIFT_REC_END_MS
    } catch {
      return true
    }
  }

  const after = (ms: number, fn: () => void) => {
    const id = setTimer(() => {
      timers.delete(id)
      fn()
    }, ms)
    timers.add(id)
    return id
  }

  const frame = (fn: () => void) => {
    const id = requestFrame(() => {
      rafs.delete(id)
      fn()
    })
    rafs.add(id)
  }

  const clearWork = () => {
    for (const id of timers) {
      try {
        clearTimer(id)
      } catch {}
    }
    for (const id of rafs) {
      try {
        cancelFrame(id)
      } catch {}
    }
    timers.clear()
    rafs.clear()
    widgetHosts.clear()
    aboveWidgetBase.clear()
    armTimer = null
    armF1 = null
    base = null
    burst = null
    expectedFocus = null
    if (unobserve) {
      const fn = unobserve
      unobserve = null
      try {
        fn()
      } catch {}
    }
  }

  const clearExpiryTimer = () => {
    if (expiryTimer != null) {
      const id = expiryTimer
      expiryTimer = null
      try {
        clearTimer(id)
      } catch {}
    }
  }

  const destroy = () => {
    if (stopped) return
    stopped = true
    state = 'idle'
    activeTouches = 0
    clearExpiryTimer()
    clearWork()
    try {
      deps.onStop?.()
    } catch {}
  }

  const capReached = () =>
    totalLines >= L.maxLines || bursts >= L.maxBursts || armAttempts >= L.maxArms

  const armExpiryTimer = () => {
    if (stopped || expiryTimer != null) return
    let rem: number
    try {
      const t = wallNow()
      rem = fin(t) ? SHIFT_REC_END_MS - t : -1
    } catch {
      rem = -1
    }
    if (rem <= 0) {
      destroy()
      return
    }
    expiryTimer = setTimer(() => {
      expiryTimer = null
      if (stopped) return
      if (expired()) destroy()
      else armExpiryTimer()
    }, Math.min(rem, MAX_TIMER_MS))
  }

  const alive = () => (stopped ? false : expired() ? (destroy(), false) : true)

  const active = () => state === 'armed' || state === 'sampling'

  const contaminated = () =>
    activeTouches > 0 ||
    safeNum(deps.readerScrollSeq) !== seq0 ||
    safeNum(deps.lastEditTime) !== edit0 ||
    (safeNum(deps.lastReaderScrollTime) > 0 && now() - safeNum(deps.lastReaderScrollTime) < L.motionQuietMs)

  const latestAct = () =>
    Math.max(lastActivityAt, safeNum(deps.lastReaderScrollTime), safeNum(deps.lastEditTime))

  const scheduleArm = () => {
    if (disarmed || state !== 'idle' || activeTouches > 0 || !alive()) return
    if (capReached()) {
      destroy()
      return
    }
    if (!ok(deps.isOwner) || !ok(deps.isReady)) return
    if (armTimer != null) {
      timers.delete(armTimer)
      try {
        clearTimer(armTimer)
      } catch {}
    }
    armTimer = after(Math.max(0, L.quietMs - Math.max(0, now() - latestAct())), beginArm)
  }

  const toIdle = (rearm: boolean) => {
    if (stopped) return
    clearWork()
    state = 'idle'
    lastActivityAt = now()
    if (capReached()) {
      destroy()
      return
    }
    if (rearm) scheduleArm()
  }

  const invalidate = () => toIdle(true)

  const disarm = () => {
    if (stopped) return
    activeTouches = 0
    disarmed = true
    toIdle(false)
    if (!stopped) {
      try {
        deps.onDisarm?.()
      } catch {}
    }
  }

  const safeRead = (ref: ShiftRef | null) => {
    try {
      return deps.readFrame(ref)
    } catch {
      return null
    }
  }

  const armable = (f: ShiftFrame | null): f is ShiftFrame =>
    !!f &&
    f.singleColumn &&
    !f.dragging &&
    !f.widgetsLost &&
    !!f.ref &&
    f.refStatus === 'ok' &&
    f.refTop !== null &&
    fin(f.refTop) &&
    finiteFrame(f)

  const beginArm = () => {
    armTimer = null
    if (disarmed || state !== 'idle' || activeTouches > 0 || !alive()) return
    if (capReached()) {
      destroy()
      return
    }
    if (!ok(deps.isOwner) || !ok(deps.isReady)) return
    if (now() - latestAct() < L.quietMs) return void scheduleArm()
    armAttempts++
    state = 'arm1'
    seq0 = safeNum(deps.readerScrollSeq)
    edit0 = safeNum(deps.lastEditTime)
    const armStep = (second: boolean) => {
      if ((second ? state !== 'arm2' : state !== 'arm1') || !alive()) return
      if (!ok(deps.isOwner)) return void disarm()
      if (!ok(deps.isReady)) return void toIdle(false)
      if (contaminated()) return void toIdle(true)
      const f = safeRead(second ? armF1!.ref : null)
      if (!armable(f) || (second && (!sameRef(armF1!.ref!, f.ref!) || !framesStable(armF1!, f)))) {
        return void toIdle(false)
      }
      if (!second) {
        state = 'arm2'
        armF1 = f
        frame(() => armStep(true))
        return
      }
      state = 'armed'
      base = f
      armedAt = now()
      expectedFocus = f.focusKey
      widgetHosts = new Set(f.widgets.map(w => w.hostItemId).filter(Boolean))
      aboveWidgetBase = new Map(
        f.widgets
          .filter(w => w.top <= f.refTop! + 1 || w.id === f.ref!.widgetId)
          .map(w => [w.id, w.height]),
      )
      try {
        unobserve = deps.observeWidgets(
          Array.from(aboveWidgetBase.keys()),
          () => trigger(SHIFT_EV.widgetChild),
        )
      } catch {
        unobserve = null
      }
    }
    frame(() => armStep(false))
  }

  const finalizeBurst = () => {
    if (state !== 'sampling' || !burst || !base?.ref || !alive()) return
    if (!ok(deps.isOwner)) return void disarm()
    const b = burst
    const usable =
      (b.val & INVALID_VAL_MASK) === 0 &&
      b.first !== null &&
      b.peak !== null &&
      b.final !== null
    if (usable) {
      const isMove = Math.abs(b.peak!) >= L.minMovePx
      if (isMove ? moveLines < L.maxMove : quietLines < L.maxQuiet) {
        const line = formatShiftLine({
          build: deps.build,
          seq: b.seq,
          layout: deps.layout,
          ageMs: b.ageMs,
          refKind: base.ref.kind,
          ev: b.ev,
          val: b.val,
          dw: b.dw,
          da: b.da,
          ds: b.ds,
          dVpOff: b.dVpOff,
          dVpH: b.dVpH,
          first: b.first!,
          peak: b.peak!,
          final: b.final!,
          vc: b.vc,
        })
        if (line.length <= L.maxLineChars && SHIFT_REC_RE.test(line)) {
          if (isMove) moveLines++
          else quietLines++
          totalLines++
          try {
            deps.sink(line)
          } catch {}
        }
      }
    }
    if (capReached()) destroy()
    else toIdle(true)
  }

  const sampleStep = (step: 'f1' | 'f2' | 'mid' | 'cutA' | 'cutB') => {
    if (state !== 'sampling' || !burst || !base?.ref || !alive()) return
    if (!ok(deps.isOwner)) return void disarm()
    if (contaminated()) return void invalidate()
    const f = safeRead(base.ref)
    if (!f || !finiteFrame(f)) {
      burst.val |= SHIFT_VAL.signalUncertain
      burst.final = null
    } else {
      if (
        !f.singleColumn ||
        f.dragging ||
        Math.abs(f.scale - base.scale) > 0.001 ||
        Math.abs(f.appliedZoom - base.appliedZoom) > 0.001 ||
        Math.abs(f.vpWidth - base.vpWidth) >= 1 ||
        Math.abs(f.docWidth - base.docWidth) >= 1 ||
        f.focusKey !== expectedFocus
      ) {
        return void invalidate()
      }
      if (f.editorFocused) burst.ev |= SHIFT_EV.editorFocus
      burst.val |= STATUS_VAL[f.refStatus] | (f.widgetsLost ? SHIFT_VAL.signalUncertain : 0)
      const widgetHeights = new Map<string, number | null>()
      for (const w of f.widgets) {
        widgetHeights.set(w.id, widgetHeights.has(w.id) ? null : w.height)
      }
      let dw = 0
      for (const [wid, h0] of aboveWidgetBase) {
        const curH = widgetHeights.get(wid)
        if (curH == null) burst.val |= SHIFT_VAL.signalUncertain
        else dw += curH - h0
      }
      burst.dw = dw
      burst.ds = f.scrollTop - base.scrollTop
      burst.dVpOff = f.vpOffsetTop - base.vpOffsetTop
      burst.dVpH = f.vpHeight - base.vpHeight
      if (f.refStatus === 'ok' || f.refStatus === 'reordered') {
        if (f.refTop !== null && fin(f.refTop)) {
          const d = f.refTop - base.refTop!
          if (burst.first === null) burst.first = d
          if (burst.peak === null || Math.abs(d) > Math.abs(burst.peak)) burst.peak = d
          burst.final = d
        } else {
          burst.val |= SHIFT_VAL.signalUncertain
          burst.final = null
        }
      } else {
        burst.final = null
      }
    }
    if (step === 'f1') {
      frame(() => sampleStep('f2'))
    } else if (step === 'cutA') {
      burst.settledA = f
      frame(() => sampleStep('cutB'))
    } else if (step === 'cutB') {
      if (
        (burst.settledA && f && framesDiffer(burst.settledA, f)) ||
        now() - burst.lastTriggerAt < L.ongoingTailMs
      ) {
        burst.val |= SHIFT_VAL.ongoing
      }
      finalizeBurst()
    }
  }

  const trigger = (evBit: number, valBit = 0, extraVc = 0): boolean => {
    if (!alive() || !active()) return false
    if (!ok(deps.isOwner)) {
      disarm()
      return false
    }
    if (contaminated()) {
      invalidate()
      return false
    }
    const t = now()
    if (state === 'armed') {
      if (bursts >= L.maxBursts) {
        destroy()
        return false
      }
      bursts++
      state = 'sampling'
      burst = {
        seq: bursts,
        ageMs: Math.max(0, t - armedAt),
        lastTriggerAt: t,
        ev: evBit | (base?.editorFocused ? SHIFT_EV.editorFocus : 0),
        val: valBit,
        dw: 0,
        da: 0,
        ds: 0,
        dVpOff: 0,
        dVpH: 0,
        first: null,
        peak: null,
        final: null,
        vc: extraVc,
        settledA: null,
      }
      frame(() => sampleStep('f1'))
      after(L.midMs, () => frame(() => sampleStep('mid')))
      after(L.cutoffMs, () => frame(() => sampleStep('cutA')))
    } else if (burst) {
      burst.ev |= evBit
      burst.val |= valBit
      burst.vc += extraVc
      burst.lastTriggerAt = t
    }
    return true
  }

  return {
    kick() {
      if (!alive()) return
      if (!ok(deps.isOwner)) return void disarm()
      if (disarmed) {
        disarmed = false
        activeTouches = 0
        lastActivityAt = now()
      }
      armExpiryTimer()
      if (stopped) return
      scheduleArm()
    },
    onScrollEvent: () => {
      void trigger(SHIFT_EV.scroll)
    },
    onViewportEvent: () => {
      void trigger(SHIFT_EV.viewport, 0, 1)
    },
    noteItemHeight(id: string, index: number, deltaPx: number) {
      if (!active() || !base?.ref || !fin(deltaPx) || deltaPx === 0 || widgetHosts.has(id)) return
      const ri = deps.itemIndex(base.ref.hostItemId)
      if (ri !== undefined && index < ri && trigger(SHIFT_EV.aboveHeight) && burst) {
        burst.da += deltaPx
      }
    },
    beforeRemoteStamp(changedId: string, prevIdx: number): RemoteStampMark | null {
      const ri = active() && base?.ref ? deps.itemIndex(base.ref.hostItemId) : undefined
      return ri === undefined ? null : { changedId, prevIdx, prevRefIdx: ri }
    },
    afterRemoteStamp(mark: RemoteStampMark | null) {
      if (!mark || !active() || !base?.ref) return
      const ni = deps.itemIndex(mark.changedId)
      const nri = deps.itemIndex(base.ref.hostItemId)
      if (ni !== undefined && nri !== undefined) {
        if (mark.changedId === base.ref.hostItemId) {
          if (nri !== mark.prevRefIdx) trigger(SHIFT_EV.stampCross, SHIFT_VAL.refReordered)
        } else if ((mark.prevIdx < mark.prevRefIdx) !== (ni < nri)) {
          trigger(SHIFT_EV.stampCross)
        }
      }
    },
    noteAppJump: () => {
      void trigger(SHIFT_EV.appJump)
    },
    onTouch(activeCount: number) {
      if (stopped) return
      activeTouches = Math.max(0, activeCount)
      toIdle(activeTouches === 0)
    },
    onPointerDown: invalidate,
    onTyping: invalidate,
    onNavigation: invalidate,
    onReflow: invalidate,
    onFocusChange(focusKey: unknown) {
      if (stopped) return
      if (active() && focusKey !== expectedFocus) invalidate()
    },
    onHide: disarm,
    onRecovery: disarm,
    onAccountChange: destroy,
    destroy,
  }
}

export function createShiftHost(opts: {
  readonly create: (hooks: { readonly onDisarm: () => void; readonly onStop: () => void }) => ShiftRecorder
  readonly bind: (rec: ShiftRecorder) => () => void
  readonly canStart: () => boolean
  readonly wallNow?: () => number
}) {
  const wallNow = opts.wallNow ?? Date.now
  let unbind: (() => void) | null = null
  const detach = () => {
    if (!unbind) return
    const fn = unbind
    unbind = null
    try {
      fn()
    } catch {}
  }
  let live: ShiftRecorder | null = opts.create({
    onDisarm: detach,
    onStop: () => {
      detach()
      live = null
    },
  })
  const start = () => {
    if (!live) return
    let t: number
    try {
      t = wallNow()
    } catch {
      t = Infinity
    }
    if (!fin(t) || t >= SHIFT_REC_END_MS) {
      live.destroy()
      return
    }
    if (!opts.canStart()) return
    if (!unbind) unbind = opts.bind(live)
    live.kick()
  }
  return {
    get active() {
      return live
    },
    start,
  }
}

export function bindShiftDom(win: Window, scrollTarget: EventTarget | null, rec: ShiftRecorder): () => void {
  const off: (() => void)[] = []
  const on = (
    t: EventTarget | null | undefined,
    ev: string,
    fn: EventListener,
    opts: AddEventListenerOptions = { capture: true, passive: true },
  ) => {
    if (t) {
      t.addEventListener(ev, fn, opts)
      off.push(() => t.removeEventListener(ev, fn, opts))
    }
  }
  on(scrollTarget, 'scroll', () => rec.onScrollEvent(), { passive: true })
  for (const ev of ['resize', 'scroll']) {
    on(win.visualViewport, ev, () => rec.onViewportEvent(), { passive: true })
  }
  for (const ev of ['touchstart', 'touchmove', 'touchend', 'touchcancel']) {
    on(win, ev, e => rec.onTouch((e as TouchEvent).touches?.length ?? 0))
  }
  for (const ev of ['pointerdown', 'mousedown', 'wheel']) {
    on(win, ev, () => rec.onPointerDown())
  }
  for (const ev of ['keydown', 'input', 'beforeinput', 'compositionstart']) {
    on(win, ev, () => rec.onTyping())
  }
  on(win, 'focusin', e => rec.onFocusChange(e.target))
  return () => {
    for (const fn of off) fn()
  }
}

export function observeShiftWidgets(
  doc: Document,
  ids: readonly string[],
  onMutate: () => void,
): () => void {
  if (typeof MutationObserver == 'undefined' || !ids.length) return () => {}
  const obs = new MutationObserver(() => onMutate())
  for (const id of ids) {
    const el = doc.getElementById(id)
    if (el) obs.observe(el, { childList: true })
  }
  return () => obs.disconnect()
}

export function readShiftDomFrame(
  doc: Document,
  win: Window,
  scroller: HTMLElement | null,
  appliedZoom: number,
  columnCount: number,
  targetRef: ShiftRef | null,
): ShiftFrame | null {
  if (!scroller) return null
  if (columnCount !== 1) return MULTI_COL_FRAME
  const cols = doc.querySelectorAll('.column:not(.hidden):not(.multi-column)')
  if (cols.length !== 1) return MULTI_COL_FRAME
  const singleColumn = true
  const col = cols[0] as HTMLElement
  const vv = win.visualViewport
  const vpOffsetTop = vv?.offsetTop ?? 0
  const vpHeight = vv?.height ?? win.innerHeight
  const vpWidth = vv?.width ?? win.innerWidth
  const active = doc.activeElement
  const editorFocused = !!active && active.tagName === 'TEXTAREA' && !!active.closest('.editor')
  const hostId = (el: Element | null) =>
    el?.id.startsWith('super-container-') ? el.id.slice(16) : ''
  const visBox = (el: Element) => {
    const r = el.getBoundingClientRect()
    return r.height > 0 && r.width > 0 ? r : null
  }
  const rowsOf = (w: HTMLElement) => {
    const els = Array.from(
      w.querySelectorAll(':scope > .list > .list-item-container[data-id]'),
    ) as HTMLElement[]
    return { els, ids: els.map(e => e.getAttribute('data-id')!) }
  }
  const widgets: ShiftWidgetEdge[] = []
  const widgetEls = new Map<string, HTMLElement>()
  let dragging = false
  let widgetsLost = false
  if (col) {
    for (const el of col.querySelectorAll('.super-container:not(.hidden) .todoer-widget')) {
      const w = el as HTMLElement & { _snoozed?: boolean }
      if (w._snoozed) continue
      if (w.classList.contains('dragging')) dragging = true
      if (!w.id) continue
      if (widgetEls.has(w.id)) {
        widgetsLost = true
        continue
      }
      widgetEls.set(w.id, w)
      const r = w.getBoundingClientRect()
      widgets.push({
        id: w.id,
        hostItemId: hostId(w.closest('.super-container')),
        top: r.top - vpOffsetTop,
        bottom: r.bottom - vpOffsetTop,
        height: r.height,
      })
    }
  }
  let ref: ShiftRef | null = targetRef
  let refTop: number | null = null
  let refStatus: ShiftRefStatus = 'missing'
  if (!targetRef && col && vpHeight > 0 && vpWidth > 0) {
    const cr = col.getBoundingClientRect()
    const x = Math.max(1, Math.min(vpWidth - 2, cr.left + cr.width / 2))
    const hosts = new Set(widgets.map(w => w.hostItemId))
    const maxBot = widgets.reduce((m, w) => Math.max(m, w.bottom), -Infinity)
    for (const frac of [0.45, 0.6, 0.3]) {
      const hit = doc.elementFromPoint(x, vpOffsetTop + frac * vpHeight)
      if (!hit || !col.contains(hit)) continue
      const row = hit.closest('.list > .list-item-container[data-id]') as HTMLElement | null
      const w = row?.closest('.todoer-widget') as (HTMLElement & { _delegated?: boolean }) | null
      if (row && w && w.id && widgetEls.get(w.id) === w) {
        const rid = row.getAttribute('data-id')!
        const { ids } = rowsOf(w)
        const r = visBox(row)
        if (
          ids.filter(i => i === rid).length === 1 &&
          r &&
          r.bottom - vpOffsetTop > 0 &&
          r.top - vpOffsetTop < vpHeight
        ) {
          ref = {
            kind: w._delegated ? 'del' : 'main',
            id: rid,
            widgetId: w.id,
            hostItemId: hostId(w.closest('.super-container')),
            rowOrder: ids,
          }
          refTop = r.top - vpOffsetTop
          refStatus = 'ok'
          break
        }
      }
      const card = hit.closest('.super-container:not(.hidden)') as HTMLElement | null
      const cid = hostId(card)
      const r = card && cid && col.contains(card) && !hosts.has(cid) ? visBox(card) : null
      if (
        r &&
        r.bottom - vpOffsetTop > 0 &&
        r.top - vpOffsetTop < vpHeight &&
        (!widgets.length || r.top - vpOffsetTop >= maxBot - 1)
      ) {
        ref = {
          kind: 'card',
          id: cid,
          widgetId: null,
          hostItemId: cid,
          rowOrder: null,
        }
        refTop = r.top - vpOffsetTop
        refStatus = 'ok'
        break
      }
    }
  } else if (targetRef?.kind === 'card') {
    const cid = 'super-container-' + targetRef.id
    const found = col ? col.querySelectorAll(`[id="${cid.replace(/["\\]/g, '\\$&')}"]`) : []
    refStatus =
      found.length > 1
        ? 'ambig'
        : !found.length
          ? doc.getElementById(cid)
            ? 'hidden'
            : 'missing'
          : found[0].classList.contains('hidden')
            ? 'hidden'
            : (r => (r ? ((refTop = r.top - vpOffsetTop), 'ok') : 'hidden'))(visBox(found[0]))
  } else if (targetRef) {
    const w = targetRef.widgetId ? widgetEls.get(targetRef.widgetId) : null
    if (!w) {
      refStatus = targetRef.widgetId && doc.getElementById(targetRef.widgetId) ? 'hidden' : 'missing'
    } else {
      const { els, ids } = rowsOf(w)
      const hits = els.filter((_, i) => ids[i] === targetRef.id)
      refStatus =
        hits.length > 1
          ? 'ambig'
          : hits.length === 1
            ? (r =>
                r
                  ? ((refTop = r.top - vpOffsetTop),
                    targetRef.rowOrder && hasRowCrossed(targetRef.rowOrder, ids, targetRef.id)
                      ? 'reordered'
                      : 'ok')
                  : 'hidden')(visBox(hits[0]))
            : 'missing'
    }
  }
  return {
    singleColumn,
    dragging,
    scrollTop: scroller.scrollTop,
    vpOffsetTop,
    vpHeight,
    vpWidth,
    docWidth: doc.documentElement.clientWidth,
    scale: vv?.scale ?? 1,
    appliedZoom,
    layoutHeight: scroller.scrollHeight,
    editorFocused,
    focusKey: active,
    ref,
    refTop,
    refStatus,
    widgets,
    widgetsLost,
  }
}
