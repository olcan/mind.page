// Passive two-finger horizontal swipe recognizer for Back/Forward inside the marked native iOS shell.
// Scrolling wins: passive capture listeners only, zero layout reads per move, zero focus changes, an optional passive cue view updated only when progress changes,
// and same-document adjacent Navigation API traversal with no unchecked fallback.
import { isAllowedNativeSignInUrl, isPromiseLike } from './signin_trial.js'

export type SwipeDirection = -1 | 1 // -1 = Back (physical right), +1 = Forward (physical left)
export type TouchSample = { readonly id: number; readonly x: number; readonly y: number }
type Contact = { readonly id: number; readonly x0: number; readonly y0: number; readonly prog: number; readonly maxProg: number; readonly maxAbsY: number }
export type SwipeInput =
  | { readonly type: 'touchstart'; readonly time: number; readonly touches: readonly TouchSample[]; readonly changed: readonly TouchSample[]; readonly eligible: boolean }
  | { readonly type: 'touchmove'; readonly time: number; readonly touches: readonly TouchSample[] }
  | { readonly type: 'touchend'; readonly time: number; readonly touches: readonly TouchSample[]; readonly changed: readonly TouchSample[] }
  | { readonly type: 'cancel'; readonly touches: readonly TouchSample[] }
  | { readonly type: 'scroll' }
export type SwipeState =
  | { readonly phase: 'idle' }
  | { readonly phase: 'one'; readonly id: number; readonly x: number; readonly y: number; readonly time: number }
  | { readonly phase: 'tracking'; readonly a: Contact; readonly b: Contact; readonly sep0: number; readonly ang0: number; readonly startTime: number; readonly sign: -1 | 0 | 1 }
  | { readonly phase: 'lifting'; readonly direction: SwipeDirection; readonly sign: -1 | 1; readonly startTime: number; readonly liftTime: number; readonly remId: number; readonly remX: number; readonly remY: number }
  | { readonly phase: 'rejected' }
export type RouteSwipeRefusal = 'route_ready' | 'route_hist' | 'route_draft'
export type SwipeReason =
  | 'bad_list' | 'bad_end' | 'ineligible' | 'sep_min' | 'pre_move' | 'pair_gap' | 'bad_time' | 'max_ms' | 'stagger_ms'
  | 'sep' | 'rot' | 'opp' | 'vert' | 'rev' | 'short' | 'ratio' | 'lift_drift' | 'third' | 'extra_start' | 'cancel'
  | 'scroll' | 'vp_scroll' | 'vp_resize' | 'busy' | 'comp' | 'zoom' | 'sel' | 'recent_scroll' | 'route' | RouteSwipeRefusal
  | 'target_out' | 'target_ctrl' | 'target_hscroll' | 'token' | 'snap_scale' | 'snap_pos' | 'no_nav' | 'no_neighbor'
  | 'trav_throw' | 'trav_rej' | 'trav_fin' | 'trav_same' | 'trav_unk' | 'reset_pop' | 'reset_comp' | 'reset_blur' | 'reset_hide' | 'reset_vis' | 'reset_end' | 'incomplete'
export type SwipeStep = { readonly state: SwipeState; readonly action: SwipeDirection | null; readonly reason: SwipeReason | null }
export type SwipeObserver = {
  readonly onTouch?: (type: 'touchstart' | 'touchmove' | 'touchend', te: TouchEvent, prev: SwipeState, next: SwipeState, time: number, arr: number, touches: readonly TouchSample[], changed: readonly TouchSample[], reason: SwipeReason | null, action: SwipeDirection | null) => void
  readonly onSkipMove?: (te: TouchEvent) => void; readonly onIdleEnd?: () => void
  readonly onCancel?: (te: TouchEvent, prev: SwipeState, next: SwipeState) => void; readonly onScroll?: (kind: 'scroll' | 'vp_scroll' | 'vp_resize', prev: SwipeState) => void
  readonly onReset?: (reason: 'reset_pop' | 'reset_comp' | 'reset_blur', prev: SwipeState) => void; readonly onDispatch?: (phase: 'disp' | 'trav', reason: SwipeReason) => void
  readonly onTraverseIssued?: () => ((reason: SwipeReason) => void) | null
  readonly onClose?: (why: 'hide' | 'end', openWhy: 'reset_hide' | 'reset_vis' | 'reset_end', openPh: SwipeState['phase']) => void
}
export type NavEntryLike = { readonly key?: unknown; readonly index?: unknown; readonly url?: unknown; readonly sameDocument?: unknown }
export type NavigationLike = { readonly currentEntry?: NavEntryLike | null; readonly entries?: () => readonly NavEntryLike[]; readonly traverseTo?: (key: string) => { committed?: Promise<unknown>; finished?: Promise<unknown> } | undefined }
export type SwipeCueTone = 'ok' | 'no' | null
export type SwipeCueShow = { readonly side: SwipeDirection; readonly backText: string; readonly fwdText: string; readonly backTone: SwipeCueTone; readonly fwdTone: SwipeCueTone; readonly progress: number }
export type SwipeCueView = { readonly show: (cue: SwipeCueShow) => boolean | void; readonly update: (progress: number) => void; readonly cancel: (side: SwipeDirection, progress: number, text: string) => boolean | void; readonly hide: () => void }
export type ShellSwipeDeps = { readonly win: Window; readonly doc: Document; readonly getContentRoot: () => HTMLElement | null; readonly canSwipe?: () => boolean; readonly getEntryToken: () => string; readonly now?: () => number; readonly getRouteRefusal?: () => RouteSwipeRefusal | null; readonly observer?: SwipeObserver | null; readonly cue?: SwipeCueView | null; readonly onReveal?: () => void; readonly onCommit?: () => void }
export type ShellSwipeController = { readonly traverse: (direction: number) => boolean; readonly destroy: () => void }

export const SWIPE = Object.freeze({
  minDist: 60, maxMs: 1000, minRatio: 3, maxVert: 56, earlyVert: 12, signLock: 8, maxRev: 10,
  minSep: 10, maxSepDelta: 20, maxSepRatio: 0.25, maxRot: Math.PI / 12,
  prePairMove: 12, pairGapMs: 150, staggerMs: 150, liftDrift: 25, liftVert: 15, recentScrollMs: 150,
})
export const IDLE_SWIPE_STATE: SwipeState = Object.freeze({ phase: 'idle' })
const REJECTED: SwipeState = Object.freeze({ phase: 'rejected' })
const ok = (state: SwipeState, action: SwipeDirection | null = null, reason: SwipeReason | null = null): SwipeStep => ({ state, action, reason })
const reject = (reason: SwipeReason): SwipeStep => ({ state: REJECTED, action: null, reason })
type TrackingState = Extract<SwipeState, { phase: 'tracking' }>
type LiftingState = Extract<SwipeState, { phase: 'lifting' }>
const finite = (t: TouchSample): boolean => Number.isFinite(t.id) && Number.isFinite(t.x) && Number.isFinite(t.y)
const sameSample = (a: TouchSample, b: TouchSample): boolean => a.id === b.id && a.x === b.x && a.y === b.y
const byId = (list: readonly TouchSample[], id: number): TouchSample | null => list.find(t => t.id === id) ?? null
const mkContact = (t: TouchSample): Contact => ({ id: t.id, x0: t.x, y0: t.y, prog: 0, maxProg: 0, maxAbsY: 0 })
const CUE_DIST = 20, CUE_COUNT_CAP = 100, CUE_CANCEL_MS = 750
const CUE_CANCEL_TEXT: Partial<Record<SwipeReason, string>> = {
  max_ms: 'too slow', short: 'too short',
  vert: 'not level', ratio: 'not level',
  rev: 'went back', sep: 'spread', rot: 'twisted',
  third: 'third finger', extra_start: 'extra touch',
  stagger_ms: 'uneven lift', lift_drift: 'finger moved',
  scroll: 'page moved', vp_scroll: 'page moved', vp_resize: 'page moved',
  snap_scale: 'page moved', snap_pos: 'page moved', zoom: 'page moved', recent_scroll: 'page moved',
  token: 'page changed', reset_pop: 'page changed',
  sel: 'not ready', reset_comp: 'not ready', route_ready: 'not ready', route_hist: 'not ready', route_draft: 'not ready',
  busy: 'not ready', comp: 'not ready', route: 'not ready',
  no_neighbor: 'nothing there', no_nav: 'unavailable',
  cancel: 'interrupted', reset_blur: 'interrupted', bad_list: 'interrupted', bad_end: 'interrupted', bad_time: 'interrupted',
  trav_throw: 'error',
}
const qualifyReason = (s: TrackingState, minDist: number = SWIPE.minDist): 'short' | 'ratio' | null =>
  s.sign === 0 || s.a.prog < minDist || s.b.prog < minDist ? 'short' : s.a.prog < SWIPE.minRatio * s.a.maxAbsY || s.b.prog < SWIPE.minRatio * s.b.maxAbsY ? 'ratio' : null
const contactCueProg = (c: Contact): number =>
  (c.prog - CUE_DIST) / (Math.max(SWIPE.minDist, SWIPE.minRatio * c.maxAbsY) - CUE_DIST)
const cueProgress = (s: TrackingState): number =>
  Math.max(0, Math.min(1, Math.min(contactCueProg(s.a), contactCueProg(s.b))))
const formatCueCount = (n: number | null): string => (n === null ? '?' : n > 99 ? '99+' : String(n))
const cueTone = (n: number | null): SwipeCueTone => (n === null ? null : n > 0 ? 'ok' : 'no')
const liftDriftOk = (state: LiftingState, t: TouchSample): boolean => {
  if (!finite(t)) return false
  const rdx = t.x - state.remX, rdy = t.y - state.remY
  return rdx * state.sign >= -SWIPE.maxRev && Math.abs(rdy) <= SWIPE.liftVert && Math.hypot(rdx, rdy) <= SWIPE.liftDrift
}

function stepContact(c: Contact, t: TouchSample, sign: -1 | 0 | 1): Contact | 'vert' | 'rev' {
  const dx = t.x - c.x0, absY = Math.abs(t.y - c.y0)
  if (absY > SWIPE.maxVert || absY > Math.max(SWIPE.earlyVert, Math.abs(dx) / SWIPE.minRatio)) return 'vert'
  const maxAbsY = Math.max(c.maxAbsY, absY)
  if (sign === 0) return { ...c, maxAbsY }
  const prog = dx * sign, maxProg = Math.max(c.maxProg, prog)
  return prog < -SWIPE.maxRev || maxProg - prog > SWIPE.maxRev ? 'rev' : { ...c, prog, maxProg, maxAbsY }
}

function startTracking(t0: TouchSample, t1: TouchSample, time: number): SwipeStep {
  if (!finite(t0) || !finite(t1) || t0.id === t1.id) return reject('bad_list')
  const vx = t1.x - t0.x, vy = t1.y - t0.y, sep0 = Math.hypot(vx, vy)
  return sep0 < SWIPE.minSep ? reject('sep_min') : ok({ phase: 'tracking', a: mkContact(t0), b: mkContact(t1), sep0, ang0: Math.atan2(vy, vx), startTime: time, sign: 0 })
}

function stepPair(state: TrackingState, ta: TouchSample, tb: TouchSample, time: number): TrackingState | SwipeReason {
  if (time < state.startTime) return 'bad_time'
  if (time - state.startTime > SWIPE.maxMs) return 'max_ms'
  if (!finite(ta) || !finite(tb)) return 'bad_list'
  const vx = tb.x - ta.x, vy = tb.y - ta.y, sepDelta = Math.abs(Math.hypot(vx, vy) - state.sep0), dAng = Math.abs(Math.atan2(vy, vx) - state.ang0)
  if (sepDelta > SWIPE.maxSepDelta || sepDelta > state.sep0 * SWIPE.maxSepRatio) return 'sep'
  if (Math.min(dAng, 2 * Math.PI - dAng) > SWIPE.maxRot) return 'rot'
  let sign = state.sign
  if (sign === 0) {
    const dax = ta.x - state.a.x0, dbx = tb.x - state.b.x0
    if (Math.abs(dax) >= SWIPE.signLock && Math.abs(dbx) >= SWIPE.signLock && dax * dbx < 0) return 'opp'
    if (Math.abs(dax) >= SWIPE.signLock || Math.abs(dbx) >= SWIPE.signLock) { if (dax + dbx === 0) return 'opp'; sign = dax + dbx > 0 ? 1 : -1 }
  }
  const a = stepContact(state.a, ta, sign), b = typeof a === 'string' ? a : stepContact(state.b, tb, sign)
  return typeof a === 'string' ? a : typeof b === 'string' ? b : { ...state, a, b, sign }
}

export function stepSwipeSequence(state: SwipeState, input: SwipeInput): SwipeStep {
  if (input.type === 'cancel') return ok(input.touches.length === 0 ? IDLE_SWIPE_STATE : REJECTED, null, 'cancel')
  if (input.type === 'scroll') return ok(state.phase === 'idle' ? IDLE_SWIPE_STATE : REJECTED, null, state.phase === 'idle' ? null : 'scroll')
  const { touches, time } = input, n = touches.length
  if (!Number.isFinite(time)) return ok(n === 0 ? IDLE_SWIPE_STATE : REJECTED, null, 'bad_time')

  if (input.type === 'touchstart') {
    if (n === 0) return ok(IDLE_SWIPE_STATE)
    if (n >= 3 || state.phase === 'rejected' || state.phase === 'tracking' || state.phase === 'lifting') return reject(n >= 3 ? 'third' : 'extra_start')
    const { changed } = input
    if (state.phase === 'idle') {
      if (n === 1) return changed.length === 1 && finite(touches[0]) && sameSample(changed[0], touches[0]) ? ok({ phase: 'one', ...touches[0], time }) : reject('bad_list')
      const c0 = byId(changed, touches[0].id), c1 = byId(changed, touches[1].id)
      return changed.length !== 2 || !c0 || !c1 || !sameSample(c0, touches[0]) || !sameSample(c1, touches[1]) ? reject('bad_list') : input.eligible ? startTracking(touches[0], touches[1], time) : reject('ineligible')
    }
    const prev = n === 2 ? byId(touches, state.id) : null, next = prev ? (prev === touches[0] ? touches[1] : touches[0]) : null
    return !prev || !next || changed.length !== 1 || !sameSample(changed[0], next) ? reject('bad_list') : !input.eligible ? reject('ineligible') : time < state.time ? reject('bad_time') : time - state.time > SWIPE.pairGapMs ? reject('pair_gap') : Math.hypot(prev.x - state.x, prev.y - state.y) > SWIPE.prePairMove ? reject('pre_move') : startTracking(prev, next, time)
  }

  if (input.type === 'touchmove') {
    if (state.phase === 'idle' || state.phase === 'rejected') return ok(n === 0 ? IDLE_SWIPE_STATE : state)
    if (state.phase === 'one') return n !== 1 || touches[0].id !== state.id || !finite(touches[0]) ? reject(n >= 3 ? 'third' : 'bad_list') : time < state.time ? reject('bad_time') : time - state.time > SWIPE.pairGapMs ? reject('pair_gap') : Math.hypot(touches[0].x - state.x, touches[0].y - state.y) > SWIPE.prePairMove ? reject('pre_move') : ok(state)
    if (state.phase === 'lifting') return n !== 1 || touches[0].id !== state.remId || !finite(touches[0]) ? reject(n >= 3 ? 'third' : 'bad_list') : time < state.liftTime ? reject('bad_time') : time - state.startTime > SWIPE.maxMs ? reject('max_ms') : time - state.liftTime > SWIPE.staggerMs ? reject('stagger_ms') : liftDriftOk(state, touches[0]) ? ok(state) : reject('lift_drift')
    if (n !== 2) return reject(n >= 3 ? 'third' : 'bad_list')
    const ta = byId(touches, state.a.id), tb = byId(touches, state.b.id)
    const next = ta && tb && ta !== tb ? stepPair(state, ta, tb, time) : 'bad_list'
    return typeof next === 'string' ? reject(next) : ok(next)
  }

  const { changed } = input
  if (state.phase === 'idle' || state.phase === 'one' || state.phase === 'rejected') return ok(n === 0 ? IDLE_SWIPE_STATE : REJECTED, null, n !== 0 && state.phase !== 'rejected' ? 'bad_end' : null)
  if (state.phase === 'lifting') {
    if (n !== 0) return reject('bad_end')
    const end = changed.length === 1 && changed[0].id === state.remId ? changed[0] : null
    const why: SwipeReason | null = !end || !finite(end) ? 'bad_end' : time < state.liftTime ? 'bad_time' : time - state.startTime > SWIPE.maxMs ? 'max_ms' : time - state.liftTime > SWIPE.staggerMs ? 'stagger_ms' : liftDriftOk(state, end) ? null : 'lift_drift'
    return ok(IDLE_SWIPE_STATE, why ? null : state.direction, why)
  }
  if (n === 0) {
    const ta = changed.length === 2 ? byId(changed, state.a.id) : null, tb = changed.length === 2 ? byId(changed, state.b.id) : null
    const next = ta && tb && ta !== tb ? stepPair(state, ta, tb, time) : 'bad_end'
    const qr = typeof next === 'string' ? next : qualifyReason(next)
    return qr ? ok(IDLE_SWIPE_STATE, null, qr) : ok(IDLE_SWIPE_STATE, (next as TrackingState).sign > 0 ? -1 : 1)
  }
  if (n !== 1 || changed.length !== 1) return reject('bad_end')
  const rem = touches[0], end = changed[0]
  const ta = rem.id === state.a.id && end.id === state.b.id ? rem : end.id === state.a.id && rem.id === state.b.id ? end : null
  const tb = ta === rem ? end : ta === end ? rem : null
  const next = ta && tb ? stepPair(state, ta, tb, time) : 'bad_end'
  const qr = typeof next === 'string' ? next : qualifyReason(next)
  if (qr) return reject(qr)
  const s = next as TrackingState, sign: -1 | 1 = s.sign > 0 ? 1 : -1
  return ok({ phase: 'lifting', direction: sign > 0 ? -1 : 1, sign, startTime: s.startTime, liftTime: time, remId: rem.id, remX: rem.x, remY: rem.y })
}

export function isAllowedSwipeTargetUrl(targetUrl: unknown, origin: string): boolean {
  if (typeof targetUrl !== 'string' || !origin) return false
  const bare = targetUrl.split('#')[0]
  return bare === `${origin}/` && isAllowedNativeSignInUrl(bare)
}

const validNavEntries = (nav: NavigationLike | null | undefined): { idx: number; entries: readonly NavEntryLike[]; cur: NavEntryLike | null | undefined } | null => {
  if (!nav || typeof nav.entries !== 'function' || typeof nav.traverseTo !== 'function') return null
  const cur = nav.currentEntry, idx = cur?.index
  if (typeof idx !== 'number' || !Number.isInteger(idx) || idx < 0) return null
  const entries = nav.entries()
  return !Array.isArray(entries) || (typeof cur?.key === 'string' && entries[idx]?.key !== cur.key) ? null : { idx, entries, cur }
}
const allowedEntryKey = (e: NavEntryLike | undefined, origin: string): string | null =>
  e && e.sameDocument === true && typeof e.key === 'string' && e.key && isAllowedSwipeTargetUrl(e.url, origin) ? e.key : null
const readCueCounts = (win: Window): { readonly back: number | null; readonly fwd: number | null } => {
  try {
    const v = validNavEntries((win as unknown as { navigation?: NavigationLike }).navigation)
    if (!v || v.idx >= v.entries.length || !(v.idx in v.entries) || typeof v.cur?.key !== 'string' || !v.cur.key) return { back: null, fwd: null }
    const { idx, entries } = v, origin = win.location.origin
    const count = (step: -1 | 1): number => {
      let n = 0
      for (let i = idx + step; i >= 0 && i < entries.length && n < CUE_COUNT_CAP; i += step) {
        if (!(i in entries) || !allowedEntryKey(entries[i], origin)) break
        n++
      }
      return n
    }
    return { back: count(-1), fwd: count(1) }
  } catch {
    return { back: null, fwd: null }
  }
}
export function pickAdjacentSwipeEntry(nav: NavigationLike | null | undefined, direction: number, origin: string): string | null {
  if (direction !== -1 && direction !== 1) return null
  const v = validNavEntries(nav)
  return v ? allowedEntryKey(v.entries[v.idx + direction], origin) : null
}

const EXCLUDED_START_SELECTOR =
  '.header, .editor, .item-menu, .edit-menu, .state-marks, .button, .toggle, ' +
  '.log-summary, .deps-summary, .dependents-summary, .deps-title, .dependents-title, ' +
  'code[data-tag-link], code[data-command-link], .lc-header, .lc-uncertain, .lc-close, .lc-fold, ' +
  '.column-padding, .column.hidden, .super-container.hidden, ' +
  'a[href], button, input, select, textarea, summary, label, audio, video, canvas, iframe, frame, object, embed, foreignObject, ' +
  '[contenteditable]:not([contenteditable="false" i]), [role="button"], [role="link"], [role="menuitem"], [role="checkbox"], [role="radio"], [role="switch"], [role="slider"], [role="textbox"], [role="combobox"], [role="tab"], [tabindex]:not([tabindex="-1"])'

export function createShellSwipeController(deps: ShellSwipeDeps): ShellSwipeController {
  const { win, doc } = deps, obs = deps.observer ?? null, cue = deps.cue ?? null
  const now = deps.now ?? (() => (typeof performance !== 'undefined' ? performance.now() : Date.now()))
  const safe = (fn: () => void) => { try { fn() } catch {} }
  type PairTargets = { readonly idA: number; readonly targetA: EventTarget | null; readonly idB: number; readonly targetB: EventTarget | null; revealed: boolean; cueSide: SwipeDirection | null; cueProg: number }
  type PendingHalf =
    | { readonly kind: 'start'; readonly time: number; readonly arr: number; readonly te: TouchEvent; readonly s0: TouchSample; readonly s1: TouchSample; readonly t0: EventTarget; readonly t1: EventTarget; readonly needS: TouchSample; readonly needT: EventTarget; readonly changed: readonly TouchSample[]; readonly eligWhy: SwipeReason | null; readonly eligible: boolean; readonly svgWaived: boolean }
    | { readonly kind: 'end'; readonly time: number; readonly arr: number; readonly te: TouchEvent; readonly end: TouchSample; readonly remId: number; readonly remTarget: EventTarget }
  let state: SwipeState = IDLE_SWIPE_STATE, startToken: string | null = null, startScroll: number[] | null = null, oneHadSel = false
  let pairTargets: PairTargets | null = null, pending: PendingHalf | null = null
  let busyId = 0, nextBusyId = 0, destroyed = false, composing = false, suppressMouse = false, lastScrollTime = -Infinity
  let cueTimer: number | null = null, cueRun = 0, cueMode: 'none' | 'preview' | 'cancel' = 'none'
  const clearCueTimer = () => {
    cueRun++
    const id = cueTimer
    cueTimer = null
    if (id !== null) safe(() => win.clearTimeout(id))
  }
  const hideCue = (force = false) => {
    const had = force || cueMode !== 'none' || cueTimer !== null
    clearCueTimer()
    cueMode = 'none'
    if (had && cue) safe(() => cue.hide())
  }
  const hidePreview = () => {
    if (cueMode === 'preview') hideCue()
  }
  const showCancel = (pair: PairTargets | null, reason: SwipeReason | null) => {
    const text = reason ? CUE_CANCEL_TEXT[reason] : undefined
    if (!cue || !pair || pair.cueSide === null || !text || destroyed || doc.visibilityState !== 'visible') {
      hidePreview()
      return
    }
    clearCueTimer()
    const run = ++cueRun
    try {
      cueTimer = win.setTimeout(() => { if (cueRun === run) hideCue() }, CUE_CANCEL_MS)
    } catch {
      hideCue(true)
      return
    }
    cueMode = 'cancel'
    let shown = false
    try {
      shown = cue.cancel(pair.cueSide, pair.cueProg, text) !== false
    } catch {}
    if (!shown) hideCue(true)
  }
  const updateCue = (s: TrackingState, time: number) => {
    if (!cue || !pairTargets) return
    if (pairTargets.revealed) {
      if (cueMode !== 'preview' || cueTimer === null) return
      const p = cueProgress(s)
      if (p !== pairTargets.cueProg) {
        try {
          cue.update(p)
          pairTargets.cueProg = p
        } catch {
          pairTargets.cueSide = null
          hideCue()
        }
      }
      return
    }
    if (qualifyReason(s, CUE_DIST) !== null) return
    const pair = pairTargets
    pair.revealed = true
    if (doc.visibilityState !== 'visible') return
    const p = cueProgress(s), side: SwipeDirection = s.sign > 0 ? -1 : 1, counts = readCueCounts(win)
    clearCueTimer()
    const run = ++cueRun
    try {
      cueTimer = win.setTimeout(() => { if (cueRun === run) hideCue() }, Math.max(0, SWIPE.maxMs - (time - s.startTime)))
    } catch {
      return
    }
    cueMode = 'preview'
    let shown = false
    try {
      shown = cue.show({
        side,
        backText: formatCueCount(counts.back),
        fwdText: formatCueCount(counts.fwd),
        backTone: side === -1 ? cueTone(counts.back) : null,
        fwdTone: side === 1 ? cueTone(counts.fwd) : null,
        progress: p,
      }) !== false
    } catch {}
    if (!shown) {
      hideCue(true)
      return
    }
    pair.cueSide = side
    pair.cueProg = p
    safe(() => deps.onReveal?.())
  }
  const detachPair = (): PairTargets | null => {
    const pair = pairTargets
    startToken = null
    startScroll = null
    pairTargets = null
    return pair
  }
  const cancelPair = (reason: SwipeReason | null) => {
    const pair = detachPair()
    if (pair) showCancel(pair, reason)
  }
  const flushPending = (forInterrupt: boolean) => {
    const p = pending
    if (!p) return
    pending = null
    if (p.kind === 'start') {
      state = REJECTED
      detachPair()
      if (obs) safe(() => obs.onTouch?.('touchstart', p.te, IDLE_SWIPE_STATE, state, p.time, p.arr, [p.s0, p.s1], p.changed, p.eligWhy ?? (forInterrupt ? null : 'bad_list'), null))
      return
    }
    const prev = state
    if (forInterrupt) { if (obs) safe(() => obs.onTouch?.('touchend', p.te, prev, prev, p.time, p.arr, [], [p.end], null, null)); return }
    const step = stepSwipeSequence(prev, { type: 'touchend', time: p.time, touches: [], changed: [p.end] })
    state = step.state
    cancelPair(step.reason)
    if (obs) safe(() => obs.onTouch?.('touchend', p.te, prev, state, p.time, p.arr, [], [p.end], step.reason, null))
  }
  const clearAttempt = (why?: 'reset_pop' | 'reset_comp' | 'reset_blur') => {
    const prev = pending?.kind === 'start' ? IDLE_SWIPE_STATE : state
    flushPending(true)
    state = IDLE_SWIPE_STATE
    oneHadSel = false
    cancelPair(why ?? null)
    if (obs && why) safe(() => obs.onReset?.(why, prev))
  }
  const closeAttempt = (why: 'hide' | 'end', openWhy: 'reset_hide' | 'reset_vis' | 'reset_end') => {
    const openPh = pending?.kind === 'start' ? 'idle' : state.phase
    flushPending(true)
    composing = false
    suppressMouse = false
    state = IDLE_SWIPE_STATE
    oneHadSel = false
    detachPair()
    hideCue(true)
    if (obs) safe(() => obs.onClose?.(why, openWhy, openPh))
  }
  const eventTime = (e?: Event): number => (e && typeof e.timeStamp === 'number' ? e.timeStamp : now())
  const hasSelection = (): boolean => { const sel = win.getSelection?.(); return !!sel && !sel.isCollapsed }
  const envRefusal = (at = now(), latchedSel = false): SwipeReason | null => {
    const scale = win.visualViewport?.scale
    if (busyId !== 0) return 'busy'
    if (composing) return 'comp'
    if (typeof scale === 'number' && Math.abs(scale - 1) > 0.01) return 'zoom'
    if (latchedSel || hasSelection()) return 'sel'
    if (!Number.isFinite(at)) return 'bad_time'
    if (at - lastScrollTime < SWIPE.recentScrollMs) return 'recent_scroll'
    if (deps.getRouteRefusal) return deps.getRouteRefusal()
    return deps.canSwipe?.() ? null : 'route'
  }
  const readScroll = () => {
    const vv = win.visualViewport, de = doc.documentElement, b = doc.body
    return [b?.scrollLeft ?? 0, b?.scrollTop ?? 0, de?.scrollLeft ?? 0, de?.scrollTop ?? 0, win.scrollX ?? 0, win.scrollY ?? 0, vv?.offsetLeft ?? 0, vv?.offsetTop ?? 0, vv?.scale ?? 1]
  }
  const snapDiff = (a: number[], b: number[]): 'snap_scale' | 'snap_pos' | null =>
    Math.abs(a[8] - b[8]) > 0.001 ? 'snap_scale' : a.some((v, i) => i < 8 && Math.abs(v - b[i]) > 0.5) ? 'snap_pos' : null
  const XLINK_NS = 'http://www.w3.org/1999/xlink'
  const hasLinkAnchor = (el: Element): boolean => {
    for (let a = el.closest('a'); a; a = a.parentElement?.closest('a') ?? null) {
      if (a.hasAttribute?.('href') || a.hasAttributeNS?.(XLINK_NS, 'href') || a.hasAttribute?.('xlink:href')) return true
    }
    return false
  }
  const classifyTarget = (target: EventTarget | null): { readonly refusal: 'target_out' | 'target_ctrl' | 'target_hscroll' | null; readonly svgWaived: boolean } => {
    const root = deps.getContentRoot(), el = target instanceof Element ? target : (target as Node | null)?.parentElement ?? null
    if (!root || !el || !el.isConnected || !root.contains(el)) return { refusal: 'target_out', svgWaived: false }
    if (el.closest(EXCLUDED_START_SELECTOR) || hasLinkAnchor(el)) return { refusal: 'target_ctrl', svgWaived: false }
    const mark = el.closest('mark')
    const clickable = el.closest('[_clickable]')
    const svg = el.closest('svg')
    let svgWaived = false
    if (svg) {
      const host = svg.parentElement
      if (
        mark ||
        !svg.matches('svg[data-shell-swipe="tap"]') ||
        !host ||
        host.closest('svg') ||
        !host.matches('[_clickable]') ||
        clickable !== host ||
        host.parentElement?.closest('[_clickable]')
      ) return { refusal: 'target_ctrl', svgWaived: false }
      svgWaived = true
    } else {
      if (clickable && (
        mark || clickable !== (win as Window & { _todoer_windows?: { light?: { el?: Element } } })._todoer_windows?.light?.el ||
        !clickable.matches('.content[data-todoer-line-dim]') ||
        clickable.parentElement?.closest('[_clickable]')
      )) return { refusal: 'target_ctrl', svgWaived: false }
      if (mark && (!(win as Window & { _todoer_touch_watch?: unknown })._todoer_touch_watch ||
        !mark.closest('.todoer-widget > .list > .list-item-container[data-id] > .list-item'))) return { refusal: 'target_ctrl', svgWaived: false }
    }
    for (let cur: Element | null = el; cur && cur !== doc.body && cur !== doc.documentElement; cur = cur.parentElement) {
      const ox = win.getComputedStyle(cur).overflowX
      if (ox === 'scroll' || ((ox === 'auto' || ox === 'overlay') && cur.scrollWidth > cur.clientWidth + 1)) {
        return { refusal: 'target_hscroll', svgWaived: false }
      }
    }
    return { refusal: null, svgWaived }
  }
  const checkPairStart = (time: number, t0: EventTarget | null, t1: EventTarget | null, latchedSel = false) => {
    const envWhy = envRefusal(time, latchedSel)
    if (envWhy) return { eligWhy: envWhy as SwipeReason | null, eligible: false, svgWaived: false }
    const r0 = classifyTarget(t0)
    if (r0.refusal) return { eligWhy: r0.refusal as SwipeReason | null, eligible: false, svgWaived: false }
    const r1 = classifyTarget(t1)
    if (r1.refusal) return { eligWhy: r1.refusal as SwipeReason | null, eligible: false, svgWaived: false }
    return { eligWhy: null as SwipeReason | null, eligible: true, svgWaived: r0.svgWaived || r1.svgWaived }
  }
  const sample = (list?: TouchList | null): TouchSample[] => (list ? Array.from(list, t => ({ id: t.identifier, x: t.clientX, y: t.clientY })) : [])
  const runTraverse = (direction: SwipeDirection, at = now(), token: string | null = null, fromPair = false): SwipeReason | null => {
    let nav: NavigationLike | undefined, targetKey: string | null = null
    try {
      const envWhy = envRefusal(at)
      if (envWhy) { if (fromPair && obs) safe(() => obs.onDispatch?.('disp', envWhy)); return envWhy }
      nav = (win as unknown as { navigation?: NavigationLike }).navigation
      if (!nav || typeof nav.entries !== 'function' || typeof nav.traverseTo !== 'function') {
        if (fromPair && obs) safe(() => obs.onDispatch?.('disp', 'no_nav'))
        return 'no_nav'
      }
      targetKey = pickAdjacentSwipeEntry(nav, direction, win.location.origin)
    } catch {
      if (fromPair && obs) safe(() => obs.onDispatch?.('disp', 'trav_throw'))
      return 'trav_throw'
    }
    if (!targetKey) { if (fromPair && obs) safe(() => obs.onDispatch?.('disp', 'no_neighbor')); return 'no_neighbor' }
    const id = (busyId = ++nextBusyId), release = () => { if (busyId === id) busyId = 0 }
    try {
      const res = nav.traverseTo!(targetKey)
      const c = isPromiseLike(res?.committed) ? res.committed : null, f = isPromiseLike(res?.finished) ? res.finished : null
      let settle: ((r: SwipeReason) => void) | null = null, done = false, committedDone = false
      if (fromPair && obs) safe(() => { settle = obs.onTraverseIssued?.() ?? null })
      const report = (r: SwipeReason) => { if (!done) { done = true; if (settle) safe(() => settle!(r)) } }
      const onCommit = () => {
        if (committedDone || !fromPair || destroyed || busyId !== id || doc.visibilityState !== 'visible') return
        if ((win as unknown as { navigation?: NavigationLike }).navigation?.currentEntry?.key !== targetKey) return
        committedDone = true
        safe(() => deps.onCommit?.())
      }
      const onRej = () => { release(); report('trav_rej') }
      const onFin = () => { release(); let same = false; if (settle && token !== null) safe(() => { same = deps.getEntryToken() === token }); report(same ? 'trav_same' : 'trav_fin') }
      c?.then(onCommit, onRej)
      if (f) f.then(onFin, onRej)
      else if (c) c.then(onFin, onRej)
      else { release(); report('trav_unk') }
      return null
    } catch { release(); if (fromPair && obs) safe(() => obs.onDispatch?.('trav', 'trav_throw')); return 'trav_throw' }
  }
  const dispatchAction = (action: SwipeDirection, time: number) => {
    const token = startToken, snap = startScroll, pair = detachPair()
    hidePreview()
    let why: SwipeReason | null = null
    try {
      const curSnap = token !== null && snap !== null && token === deps.getEntryToken() ? readScroll() : null
      const sd = curSnap && snap ? snapDiff(snap, curSnap) : null
      if (curSnap && !sd) why = runTraverse(action, time, token, true)
      else {
        const dispWhy: SwipeReason = sd ?? 'token'
        why = dispWhy
        if (obs) safe(() => obs.onDispatch?.('disp', dispWhy))
      }
    } catch {
      why = 'trav_throw'
      if (obs) safe(() => obs.onDispatch?.('disp', 'trav_throw'))
    }
    if (why) showCancel(pair, why)
  }
  const onCompatMouse = (isClick: boolean) => (e: Event) => {
    if (!suppressMouse || !e.isTrusted) return
    if (isClick && !((e as MouseEvent).detail > 0)) return
    e.preventDefault()
    e.stopPropagation()
    e.stopImmediatePropagation?.()
    if (isClick) suppressMouse = false
  }
  const onTouch = (type: 'touchstart' | 'touchmove' | 'touchend') => (e: Event) => {
    const te = e as TouchEvent
    if (!te.isTrusted) return
    if (type === 'touchstart' && (te.touches?.length ?? 0) === 1) suppressMouse = false
    const arr = obs ? now() : 0
    if (pending) {
      const p = pending, time = eventTime(te), touches = sample(te.touches), changed = type === 'touchmove' ? [] : sample(te.changedTouches)
      if (p.kind === 'start' && type === 'touchstart' && touches.length === 2 && changed.length === 1 && Number.isFinite(time) && time === p.time) {
        const i0 = touches.findIndex(t => t.id === p.s0.id), i1 = touches.findIndex(t => t.id === p.s1.id)
        if (i0 >= 0 && i1 >= 0 && i0 !== i1 && sameSample(touches[i0], p.s0) && sameSample(touches[i1], p.s1) && te.touches[i0]?.target === p.t0 && te.touches[i1]?.target === p.t1 && sameSample(changed[0], p.needS) && te.changedTouches[0]?.target === p.needT) {
          pending = null
          const step = stepSwipeSequence(IDLE_SWIPE_STATE, { type: 'touchstart', time: p.time, touches: [p.s0, p.s1], changed: [p.s0, p.s1], eligible: p.eligible })
          state = step.state
          if (state.phase === 'tracking') {
            hideCue()
            suppressMouse = p.svgWaived
            pairTargets = { idA: p.s0.id, targetA: p.t0, idB: p.s1.id, targetB: p.t1, revealed: false, cueSide: null, cueProg: 0 }
          } else {
            detachPair()
          }
          const why = step.reason === 'ineligible' ? (p.eligWhy ?? 'route') : step.reason
          if (obs) {
            safe(() => obs.onTouch?.('touchstart', p.te, IDLE_SWIPE_STATE, state, p.time, p.arr, [p.s0, p.s1], p.changed, why, null))
            safe(() => obs.onTouch?.('touchstart', te, state, state, time, arr, touches, changed, null, null))
          }
          return
        }
      } else if (p.kind === 'end' && type === 'touchend' && touches.length === 0 && changed.length === 1 && Number.isFinite(time) && time === p.time && finite(changed[0]) && changed[0].id === p.remId && te.changedTouches[0]?.target === p.remTarget) {
        pending = null
        const prev = state, step = stepSwipeSequence(prev, { type: 'touchend', time, touches: [], changed: [p.end, changed[0]] })
        state = step.state
        if (obs) {
          safe(() => obs.onTouch?.('touchend', p.te, prev, prev, p.time, p.arr, [], [p.end], null, null))
          safe(() => obs.onTouch?.('touchend', te, prev, state, time, arr, [], changed, step.reason, step.action))
        }
        if (step.action !== null) dispatchAction(step.action, time)
        else cancelPair(step.reason)
        return
      }
      flushPending(false)
    }
    if (type === 'touchmove' && (state.phase === 'idle' || state.phase === 'rejected')) { if (obs) safe(() => obs.onSkipMove?.(te)); return }
    if (type === 'touchend' && state.phase === 'idle' && (te.touches?.length ?? 0) === 0) { if (obs) safe(() => obs.onIdleEnd?.()); return }
    const prev = state, time = eventTime(te), touches = sample(te.touches), changed = type === 'touchmove' ? [] : sample(te.changedTouches)
    if (type === 'touchstart' && state.phase === 'idle' && touches.length === 2 && changed.length === 1 && Number.isFinite(time)) {
      const s0 = touches[0], s1 = touches[1], t0 = te.touches[0]?.target ?? null, t1 = te.touches[1]?.target ?? null, ch = changed[0], chT = te.changedTouches[0]?.target ?? null
      const match0 = sameSample(ch, s0) && chT === t0, match1 = sameSample(ch, s1) && chT === t1
      if (finite(s0) && finite(s1) && s0.id !== s1.id && t0 !== null && t1 !== null && t0 !== t1 && (match0 || match1)) {
        const { eligWhy, eligible, svgWaived } = checkPairStart(time, t0, t1)
        if (eligible) { startToken = deps.getEntryToken(); startScroll = readScroll() }
        pending = { kind: 'start', time, arr, te, s0, s1, t0, t1, needS: match0 ? s1 : s0, needT: match0 ? t1 : t0, changed, eligWhy, eligible, svgWaived }
        return
      }
    }
    if (type === 'touchend' && state.phase === 'tracking' && touches.length === 0 && changed.length === 1 && pairTargets && pairTargets.targetA !== null && pairTargets.targetB !== null && pairTargets.targetA !== pairTargets.targetB && Number.isFinite(time) && time >= state.startTime && finite(changed[0])) {
      const ch = changed[0], chT = te.changedTouches[0]?.target ?? null
      if (ch.id === pairTargets.idA && chT === pairTargets.targetA) { hidePreview(); pending = { kind: 'end', time, arr, te, end: ch, remId: pairTargets.idB, remTarget: pairTargets.targetB }; return }
      if (ch.id === pairTargets.idB && chT === pairTargets.targetB) { hidePreview(); pending = { kind: 'end', time, arr, te, end: ch, remId: pairTargets.idA, remTarget: pairTargets.targetA }; return }
    }
    let eligWhy: SwipeReason | null = null, eligible = false, svgWaived = false
    if (type === 'touchstart' && touches.length === 2 && ((state.phase === 'idle' && changed.length === 2) || (state.phase === 'one' && changed.length === 1))) {
      ;({ eligWhy, eligible, svgWaived } = checkPairStart(time, te.touches[0].target, te.touches[1].target, state.phase === 'one' && oneHadSel))
      if (eligible) { startToken = deps.getEntryToken(); startScroll = readScroll() }
    }
    const step = stepSwipeSequence(
      state,
      type === 'touchstart' ? { type, time, touches, changed, eligible } : type === 'touchend' ? { type, time, touches, changed } : { type, time, touches },
    )
    state = step.state
    if (prev.phase === 'idle' && state.phase === 'one') oneHadSel = hasSelection()
    else if (state.phase !== 'one') oneHadSel = false
    if ((prev.phase === 'idle' || prev.phase === 'one') && state.phase === 'tracking') {
      hideCue()
      suppressMouse = svgWaived
      pairTargets = { idA: touches[0].id, targetA: te.touches[0]?.target ?? null, idB: touches[1].id, targetB: te.touches[1]?.target ?? null, revealed: false, cueSide: null, cueProg: 0 }
    }
    const why = step.reason === 'ineligible' ? (eligWhy ?? 'route') : step.reason
    if (obs) safe(() => obs.onTouch?.(type, te, prev, state, time, arr, touches, changed, why, step.action))
    if (step.action !== null) dispatchAction(step.action, time)
    else if (state.phase === 'lifting') { if (type === 'touchend') hidePreview() }
    else if (state.phase !== 'tracking') cancelPair(why)
    else if (type === 'touchmove') updateCue(state, time)
  }
  const onScrollOrScale = (kind: 'scroll' | 'vp_scroll' | 'vp_resize') => (e: Event) => {
    const t = eventTime(e)
    lastScrollTime = Number.isFinite(t) ? t : now()
    if (pending?.kind === 'end') {
      const p = pending, prev = state
      pending = null; state = IDLE_SWIPE_STATE; oneHadSel = false; cancelPair(kind)
      if (obs) {
        safe(() => obs.onScroll?.(kind, prev))
        safe(() => obs.onTouch?.('touchend', p.te, prev, IDLE_SWIPE_STATE, p.time, p.arr, [], [p.end], kind, null))
      }
      return
    }
    const wasPendingStart = pending?.kind === 'start'
    flushPending(true)
    const prev = wasPendingStart ? IDLE_SWIPE_STATE : state
    if (state.phase !== 'idle') { state = stepSwipeSequence(state, { type: 'scroll' }).state; oneHadSel = false; cancelPair(kind) }
    if (obs && (prev.phase !== 'idle' || wasPendingStart)) safe(() => obs.onScroll?.(kind, prev))
  }
  const pc: AddEventListenerOptions = { capture: true, passive: true }, pa: AddEventListenerOptions = { passive: true }, cap: AddEventListenerOptions = { capture: true }
  const binds: [EventTarget, string, EventListener, AddEventListenerOptions?][] = [
    [win, 'touchstart', onTouch('touchstart'), pc], [win, 'touchmove', onTouch('touchmove'), pc], [win, 'touchend', onTouch('touchend'), pc],
    [win, 'pointerdown', e => { const pe = e as PointerEvent; if (pe.isTrusted && (pe.pointerType === 'mouse' || pe.pointerType === 'pen')) suppressMouse = false }, pc],
    [win, 'mousedown', onCompatMouse(false), cap], [win, 'click', onCompatMouse(true), cap],
    [win, 'choose', e => {
      if (state.phase === 'one' && e.target instanceof Element && e.target.matches('.todoer-widget > .list')) state = REJECTED
    }, pc],
    [win, 'touchcancel', e => { const te = e as TouchEvent; if (te.isTrusted) { const wasPendingStart = pending?.kind === 'start'; flushPending(true); const prev = wasPendingStart ? IDLE_SWIPE_STATE : state; state = stepSwipeSequence(state, { type: 'cancel', touches: sample(te.touches) }).state; oneHadSel = false; cancelPair('cancel'); if (obs) safe(() => obs.onCancel?.(te, prev, state)) } }, pc],
    [win, 'scroll', onScrollOrScale('scroll'), pc], [win, 'popstate', () => clearAttempt('reset_pop'), pc],
    [win, 'compositionstart', () => { composing = true; clearAttempt('reset_comp') }, pc], [win, 'compositionend', () => { composing = false }, pc],
    [win, 'blur', () => { composing = false; suppressMouse = false; clearAttempt('reset_blur') }], [win, 'pagehide', () => { busyId = 0; closeAttempt('hide', 'reset_hide') }],
    [doc, 'visibilitychange', () => { if (doc.visibilityState !== 'visible') closeAttempt('hide', 'reset_vis') }],
  ]
  if (win.visualViewport) binds.push([win.visualViewport, 'scroll', onScrollOrScale('vp_scroll'), pa], [win.visualViewport, 'resize', onScrollOrScale('vp_resize'), pa])
  for (const [t, ev, fn, opt] of binds) t.addEventListener(ev, fn, opt)
  return { traverse: (direction: number) => (direction === -1 || direction === 1) && runTraverse(direction) === null, destroy() { destroyed = true; for (const [t, ev, fn, opt] of binds) t.removeEventListener(ev, fn, opt); busyId = 0; closeAttempt('end', 'reset_end') } }
}
