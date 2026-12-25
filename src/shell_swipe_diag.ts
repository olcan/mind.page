// Bounded, time-limited diagnostic observer for two-finger shell swipes.
// Formatting is separate from controller decisions; remove this module after the phone trial.
import { probeSwipeCapabilities, type NavigationLike, type SwipeObserver, type SwipePhase, type SwipeReason, type SwipeState, type TouchSample } from './shell_swipe.js'
export { probeSwipeCapabilities }

export const SWIPE_DIAG_VERSION = 'swipe1', SWIPE_DIAG_EXPIRY_ISO = '2026-12-27T08:00:00Z', SWIPE_DIAG_EXPIRY_MS = Date.parse(SWIPE_DIAG_EXPIRY_ISO)
export const SWIPE_DIAG_LIMITS = Object.freeze({ maxPairs: 4, minGapMs: 1000, windowMs: 60_000, maxShapes: 4 })
export type SwipeLayout = 'body' | 'page'; export type SwipeCloseWhy = 'cap' | 'time' | 'hide' | 'end'
export type SwipeCapabilities = { readonly nav: boolean; readonly back: boolean; readonly fwd: boolean }
export type SwipePairSummary = {
  phase: SwipePhase; reason: SwipeReason; dir: 'b' | 'f' | '-'; sameTarget: -1 | 0 | 1; starts: string[]; ends: string[]
  moves: number; cancels: number; sc: boolean; vp: boolean; et0: number; et1: number; at0: number; at1: number; travel: readonly [number, number, number, number] | null
}
type PairRec = Omit<SwipePairSummary, 'reason' | 'travel'> & { reason: SwipeReason | null; curPhase: SwipeState['phase']; tr: [number, number, number, number, number, number, number, number, number, number] | null }
export type ShellSwipeDiagDeps = {
  readonly win: { readonly setTimeout: (fn: () => void, ms: number) => unknown; readonly clearTimeout: (id: any) => void; readonly location?: { readonly origin?: string }; readonly navigation?: NavigationLike }
  readonly layout: SwipeLayout; readonly sink: (line: string) => void; readonly now?: () => number; readonly wallNow?: () => number
}

const clampInt = (n: number, lo: number, hi: number): number => Math.max(lo, Math.min(hi, Math.round(n)))
const shortPhase = (p: SwipePhase): string => (p === 'tracking' ? 'trk' : p === 'lifting' ? 'lift' : p === 'rejected' ? 'rej' : p)
const fmtShape = (n: number, ch: number): string => `${n > 9 ? '9+' : n}/${ch > 9 ? '9+' : ch}`
const fmtShapes = (list: readonly string[]): string => (!list.length ? '-' : list.length > SWIPE_DIAG_LIMITS.maxShapes ? list.slice(0, SWIPE_DIAG_LIMITS.maxShapes).join(',') + '+' : list.join(','))
const pushShape = (list: string[], n: number, ch: number) => { if (list.length <= SWIPE_DIAG_LIMITS.maxShapes) list.push(fmtShape(n, ch)) }
const finiteSample = (s?: TouchSample): s is TouchSample => !!s && Number.isFinite(s.id) && Number.isFinite(s.x) && Number.isFinite(s.y)

export const bucketSpanMs = (start: number, end: number): string =>
  !Number.isFinite(start) || !Number.isFinite(end) ? 'nan' : end - start < 0 ? 'neg' : end === start ? '0' : end - start < 50 ? '<50' : end - start < 150 ? '<150' : end - start < 300 ? '<300' : end - start <= 500 ? '<=500' : end - start <= 1000 ? '>500' : '>1s'
export const formatSwipeArmedLine = (layout: SwipeLayout, cap: SwipeCapabilities): string => `${SWIPE_DIAG_VERSION} arm lay=${layout} nav=${cap.nav ? 1 : 0} b=${cap.back ? 1 : 0} f=${cap.fwd ? 1 : 0}`
export const formatSwipePairLine = (p: SwipePairSummary): string =>
  `${SWIPE_DIAG_VERSION} pair ph=${shortPhase(p.phase)} why=${p.reason} dir=${p.dir} st=${p.sameTarget < 0 ? '-' : p.sameTarget} ss=${fmtShapes(p.starts)} es=${fmtShapes(p.ends)} m=${Math.min(999, p.moves)} c=${Math.min(99, p.cancels)} sc=${p.sc ? 1 : 0} vp=${p.vp ? 1 : 0} et=${bucketSpanMs(p.et0, p.et1)} at=${bucketSpanMs(p.at0, p.at1)} tr=${p.travel ? `${clampInt(p.travel[0], -999, 999)},${clampInt(p.travel[1], -999, 999)};${clampInt(p.travel[2], -999, 999)},${clampInt(p.travel[3], -999, 999)}` : '-'}`
export const formatSwipeCloseLine = (why: SwipeCloseWhy, ts: number, te: number, pairs: number, rec: number, sup: number): string =>
  `${SWIPE_DIAG_VERSION} close why=${why} ts=${ts} te=${te} p=${pairs} rec=${rec} sup=${sup}`

export function createShellSwipeDiag(deps: ShellSwipeDiagDeps): SwipeObserver | null {
  const now = deps.now ?? (() => (typeof performance !== 'undefined' ? performance.now() : Date.now()))
  const wallNow = deps.wallNow ?? Date.now
  const expired = () => {
    try {
      const t = wallNow()
      return !Number.isFinite(t) || t >= SWIPE_DIAG_EXPIRY_MS
    } catch {
      return true
    }
  }
  if (expired()) return null

  let closed = false
  let timer: unknown = null
  let deadline = Infinity
  let ts = 0, te = 0, pairs = 0, rec = 0, sup = 0, lastEmitAt = -Infinity
  let preN = -1, preCh = 0, preEt0 = NaN, preAt0 = NaN, preWhy: SwipeReason | null = null, prePh: SwipeState['phase'] | null = null, preSc = false, preVp = false
  let pair: PairRec | null = null, pending: PairRec | null = null

  const clearPre = () => { preN = -1; preWhy = null; prePh = null; preSc = false; preVp = false }
  const clearTimer = () => {
    if (timer !== null) {
      try { deps.win.clearTimeout(timer) } catch {}
      timer = null
    }
  }
  const expire = () => {
    closed = true
    pair = null
    pending = null
    clearPre()
    clearTimer()
  }
  const emit = (line: string) => {
    if (expired()) {
      expire()
      return
    }
    try { deps.sink(line) } catch {}
  }
  const stop = (): boolean => {
    if (closed) return true
    if (!expired()) return false
    expire()
    return true
  }
  const note = (p: PairRec, ph: SwipePhase, why: SwipeReason) => { if (!p.reason) { p.phase = ph; p.reason = why } }
  const travel = (p: PairRec, list: readonly TouchSample[]) => { if (p.tr) for (const s of list) if (finiteSample(s)) { if (s.id === p.tr[0]) { p.tr[3] = s.x - p.tr[1]; p.tr[4] = s.y - p.tr[2] } else if (s.id === p.tr[5]) { p.tr[8] = s.x - p.tr[6]; p.tr[9] = s.y - p.tr[7] } } }
  const record = (p: PairRec, ph: SwipePhase, why: SwipeReason, closing: boolean) => {
    if (stop()) return
    note(p, ph, why)
    const at = now()
    if (rec < SWIPE_DIAG_LIMITS.maxPairs && Number.isFinite(at) && at - lastEmitAt >= SWIPE_DIAG_LIMITS.minGapMs) {
      rec++
      lastEmitAt = at
      emit(formatSwipePairLine({ ...p, reason: p.reason!, travel: p.tr ? [p.tr[3], p.tr[4], p.tr[8], p.tr[9]] : null }))
      if (!closing && !closed && rec >= SWIPE_DIAG_LIMITS.maxPairs) close('cap')
    } else {
      sup++
    }
  }
  const finish = (ph: SwipePhase, why: SwipeReason, closing = false) => {
    if (!pair) return
    const done = pair
    pair = null
    record(done, ph, why, closing)
  }
  const close = (why: SwipeCloseWhy, openWhy?: SwipeReason, openPh?: SwipeState['phase']) => {
    if (stop()) return
    clearTimer()
    if (pending) {
      const p = pending
      pending = null
      record(p, 'trav', 'trav_unk', true)
    }
    if (pair) {
      finish(openPh ?? pair.curPhase, openWhy ?? 'incomplete', true)
    }
    if (stop()) return
    closed = true
    clearPre()
    emit(formatSwipeCloseLine(why, ts, te, pairs, rec, sup))
  }
  const inactive = (at = now()): boolean => {
    if (stop()) return true
    if (deadline !== Infinity && (!Number.isFinite(at) || at >= deadline)) {
      close('time')
      return true
    }
    return false
  }
  const ensurePair = (ev: TouchEvent, touches: readonly TouchSample[], et: number, at: number): PairRec | null => {
    if (pair) return pair
    if (deadline === Infinity) {
      if (!Number.isFinite(at)) {
        expire()
        return null
      }
      deadline = at + SWIPE_DIAG_LIMITS.windowMs
      try {
        timer = deps.win.setTimeout(() => close('time'), SWIPE_DIAG_LIMITS.windowMs)
      } catch {
        expire()
        return null
      }
    }
    const t0 = ev.touches?.[0]?.target ?? null, t1 = ev.touches?.[1]?.target ?? null
    const tr: PairRec['tr'] = finiteSample(touches[0]) && finiteSample(touches[1]) && touches[0].id !== touches[1].id ? [touches[0].id, touches[0].x, touches[0].y, 0, 0, touches[1].id, touches[1].x, touches[1].y, 0, 0] : null
    pair = { phase: prePh ?? 'idle', reason: preWhy, dir: '-', sameTarget: t0 != null && t1 != null ? (t0 === t1 ? 1 : 0) : -1, starts: preN >= 0 ? [fmtShape(preN, preCh)] : [], ends: [], moves: 0, cancels: 0, sc: preSc, vp: preVp, et0: preN >= 0 ? preEt0 : et, et1: et, at0: preN >= 0 ? preAt0 : at, at1: at, curPhase: 'idle', tr }
    clearPre()
    pairs++
    return pair
  }

  const cap = probeSwipeCapabilities(deps.win.navigation, deps.win.location?.origin ?? '')
  if (expired()) return null
  emit(formatSwipeArmedLine(deps.layout, cap))
  if (closed) return null

  return {
    onTouch(type, ev, prev, next, time, arr, touches, changed, reason, action) {
      if (inactive(arr)) return
      if (type === 'touchstart') ts++
      else if (type === 'touchend') te++
      if (!pair && touches.length < 2 && changed.length < 2 && prev.phase !== 'tracking' && prev.phase !== 'lifting') {
        if (type === 'touchstart' && preN < 0) { preN = touches.length; preCh = changed.length; preEt0 = time; preAt0 = arr }
        if (reason && !preWhy) { preWhy = reason; prePh = prev.phase }
        if (next.phase === 'idle') clearPre()
        return
      }
      const p = ensurePair(ev, touches, time, arr)
      if (!p) return
      p.et1 = time
      p.at1 = arr
      p.curPhase = next.phase
      if (type === 'touchstart') pushShape(p.starts, touches.length, changed.length)
      else if (type === 'touchmove') p.moves++
      else pushShape(p.ends, touches.length, changed.length)
      travel(p, touches)
      travel(p, changed)
      if (next.phase === 'tracking' && next.sign !== 0) p.dir = next.sign > 0 ? 'b' : 'f'
      else if (next.phase === 'lifting') p.dir = next.direction === -1 ? 'b' : 'f'
      else if (action !== null) p.dir = action === -1 ? 'b' : 'f'
      if (reason) note(p, prev.phase, reason)
      if (next.phase === 'idle' && action === null) finish(prev.phase, 'bad_list')
    },
    onSkipMove(ev) {
      if (closed || !pair) return
      const at = now()
      if (inactive(at) || !pair) return
      pair.moves++
      pair.et1 = typeof ev.timeStamp === 'number' ? ev.timeStamp : at
      pair.at1 = at
    },
    onIdleEnd() {
      if (inactive()) return
      te++
    },
    onCancel(ev, prev, next) {
      const at = now()
      if (inactive(at)) return
      if (!pair) {
        if (next.phase === 'idle') clearPre()
        else if (!preWhy) { preWhy = 'cancel'; prePh = prev.phase }
        return
      }
      pair.cancels++
      pair.at1 = at
      pair.et1 = typeof ev.timeStamp === 'number' ? ev.timeStamp : at
      pair.curPhase = next.phase
      note(pair, prev.phase, 'cancel')
      if (next.phase === 'idle') finish(prev.phase, 'cancel')
    },
    onScroll(kind, prev) {
      if (inactive()) return
      if (pair) {
        if (kind === 'scroll') pair.sc = true
        else pair.vp = true
        note(pair, prev.phase, kind)
      } else {
        if (kind === 'scroll') preSc = true
        else preVp = true
        if (!preWhy) { preWhy = kind; prePh = prev.phase }
      }
    },
    onReset(reason, prev) {
      const at = now()
      if (inactive(at)) return
      clearPre()
      if (pair) {
        pair.at1 = at
        finish(prev.phase, reason)
      }
    },
    onDispatch(phase, reason) {
      if (inactive()) return
      finish(phase, reason)
    },
    onTraverseIssued() {
      if (inactive() || !pair) return null
      if (pending) {
        const stale = pending
        pending = null
        record(stale, 'trav', 'trav_unk', false)
      }
      if (closed) {
        pair = null
        return null
      }
      const held = pair
      pair = null
      pending = held
      return (reason: SwipeReason) => {
        if (inactive()) return
        if (pending === held) {
          pending = null
          record(held, 'trav', reason, false)
        }
      }
    },
    onClose(why, openWhy, openPh) {
      if (inactive()) return
      close(why, openWhy, openPh)
    },
  }
}
