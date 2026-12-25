// Passive two-finger horizontal swipe recognizer for Back/Forward inside the marked native iOS shell.
// Scrolling wins: passive capture listeners only, zero layout reads per move, zero CSS or focus changes,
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
export type SwipeStep = { readonly state: SwipeState; readonly action: SwipeDirection | null }
export type NavEntryLike = { readonly key?: unknown; readonly index?: unknown; readonly url?: unknown; readonly sameDocument?: unknown }
export type NavigationLike = { readonly currentEntry?: NavEntryLike | null; readonly entries?: () => readonly NavEntryLike[]; readonly traverseTo?: (key: string) => { committed?: Promise<unknown>; finished?: Promise<unknown> } | undefined }
export type ShellSwipeDeps = { readonly win: Window; readonly doc: Document; readonly getContentRoot: () => HTMLElement | null; readonly canSwipe: () => boolean; readonly getEntryToken: () => string; readonly now?: () => number }
export type ShellSwipeController = { readonly traverse: (direction: number) => boolean; readonly destroy: () => void }

export const SWIPE = Object.freeze({
  minDist: 60, maxMs: 500, minRatio: 3, maxVert: 40, earlyVert: 12, signLock: 8, maxRev: 10,
  minSep: 10, maxSepDelta: 20, maxSepRatio: 0.25, maxRot: Math.PI / 12,
  prePairMove: 12, pairGapMs: 150, staggerMs: 150, liftDrift: 25, liftVert: 15, recentScrollMs: 150,
})
export const IDLE_SWIPE_STATE: SwipeState = Object.freeze({ phase: 'idle' })
const REJECTED: SwipeState = Object.freeze({ phase: 'rejected' })
const ok = (state: SwipeState, action: SwipeDirection | null = null): SwipeStep => ({ state, action })
const reject = (): SwipeStep => ({ state: REJECTED, action: null })
type TrackingState = Extract<SwipeState, { phase: 'tracking' }>
type LiftingState = Extract<SwipeState, { phase: 'lifting' }>
const finite = (t: TouchSample): boolean => Number.isFinite(t.id) && Number.isFinite(t.x) && Number.isFinite(t.y)
const sameSample = (a: TouchSample, b: TouchSample): boolean => a.id === b.id && a.x === b.x && a.y === b.y
const byId = (list: readonly TouchSample[], id: number): TouchSample | null => list.find(t => t.id === id) ?? null
const mkContact = (t: TouchSample): Contact => ({ id: t.id, x0: t.x, y0: t.y, prog: 0, maxProg: 0, maxAbsY: 0 })
const qualifiedContact = (c: Contact): boolean => c.prog >= SWIPE.minDist && c.prog >= SWIPE.minRatio * c.maxAbsY
const liftDriftOk = (state: LiftingState, t: TouchSample): boolean => {
  if (!finite(t)) return false
  const rdx = t.x - state.remX, rdy = t.y - state.remY
  return rdx * state.sign >= -SWIPE.maxRev && Math.abs(rdy) <= SWIPE.liftVert && Math.hypot(rdx, rdy) <= SWIPE.liftDrift
}

function stepContact(c: Contact, t: TouchSample, sign: -1 | 0 | 1): Contact | null {
  const dx = t.x - c.x0, absY = Math.abs(t.y - c.y0)
  if (absY > SWIPE.maxVert || absY > Math.max(SWIPE.earlyVert, Math.abs(dx) / SWIPE.minRatio)) return null
  const maxAbsY = Math.max(c.maxAbsY, absY)
  if (sign === 0) return { ...c, maxAbsY }
  const prog = dx * sign, maxProg = Math.max(c.maxProg, prog)
  return prog < -SWIPE.maxRev || maxProg - prog > SWIPE.maxRev ? null : { ...c, prog, maxProg, maxAbsY }
}

function startTracking(t0: TouchSample, t1: TouchSample, time: number): SwipeStep {
  if (!finite(t0) || !finite(t1) || t0.id === t1.id) return reject()
  const vx = t1.x - t0.x, vy = t1.y - t0.y, sep0 = Math.hypot(vx, vy)
  if (sep0 < SWIPE.minSep) return reject()
  return ok({ phase: 'tracking', a: mkContact(t0), b: mkContact(t1), sep0, ang0: Math.atan2(vy, vx), startTime: time, sign: 0 })
}

function stepPair(state: TrackingState, ta: TouchSample, tb: TouchSample, time: number): TrackingState | null {
  if (time < state.startTime || time - state.startTime > SWIPE.maxMs || !finite(ta) || !finite(tb)) return null
  const vx = tb.x - ta.x, vy = tb.y - ta.y, sepDelta = Math.abs(Math.hypot(vx, vy) - state.sep0)
  const dAng = Math.abs(Math.atan2(vy, vx) - state.ang0)
  if (sepDelta > SWIPE.maxSepDelta || sepDelta > state.sep0 * SWIPE.maxSepRatio || Math.min(dAng, 2 * Math.PI - dAng) > SWIPE.maxRot) return null
  let sign = state.sign
  if (sign === 0) {
    const dax = ta.x - state.a.x0, dbx = tb.x - state.b.x0
    if (Math.abs(dax) >= SWIPE.signLock && Math.abs(dbx) >= SWIPE.signLock && dax * dbx < 0) return null
    if (Math.abs(dax) >= SWIPE.signLock || Math.abs(dbx) >= SWIPE.signLock) {
      if (dax + dbx === 0) return null
      sign = dax + dbx > 0 ? 1 : -1
    }
  }
  const a = stepContact(state.a, ta, sign), b = stepContact(state.b, tb, sign)
  return a && b ? { ...state, a, b, sign } : null
}

export function stepSwipeSequence(state: SwipeState, input: SwipeInput): SwipeStep {
  if (input.type === 'cancel') return ok(input.touches.length === 0 ? IDLE_SWIPE_STATE : REJECTED)
  if (input.type === 'scroll') return ok(state.phase === 'idle' ? IDLE_SWIPE_STATE : REJECTED)
  const { touches, time } = input, n = touches.length
  if (!Number.isFinite(time)) return ok(n === 0 ? IDLE_SWIPE_STATE : REJECTED)

  if (input.type === 'touchstart') {
    if (n === 0) return ok(IDLE_SWIPE_STATE)
    if (n >= 3 || state.phase === 'rejected' || state.phase === 'tracking' || state.phase === 'lifting') return reject()
    const { changed } = input
    if (state.phase === 'idle') {
      if (n === 1) return changed.length === 1 && finite(touches[0]) && sameSample(changed[0], touches[0]) ? ok({ phase: 'one', ...touches[0], time }) : reject()
      const c0 = byId(changed, touches[0].id), c1 = byId(changed, touches[1].id)
      return input.eligible && changed.length === 2 && c0 && c1 && sameSample(c0, touches[0]) && sameSample(c1, touches[1]) ? startTracking(touches[0], touches[1], time) : reject()
    }
    const prev = n === 2 ? byId(touches, state.id) : null
    const next = prev ? (prev === touches[0] ? touches[1] : touches[0]) : null
    if (!prev || !next || !input.eligible || changed.length !== 1 || !sameSample(changed[0], next) || time < state.time || time - state.time > SWIPE.pairGapMs) return reject()
    return Math.hypot(prev.x - state.x, prev.y - state.y) > SWIPE.prePairMove ? reject() : startTracking(prev, next, time)
  }

  if (input.type === 'touchmove') {
    if (state.phase === 'idle' || state.phase === 'rejected') return ok(n === 0 ? IDLE_SWIPE_STATE : state)
    if (state.phase === 'one') {
      if (n !== 1 || touches[0].id !== state.id || !finite(touches[0]) || time < state.time || time - state.time > SWIPE.pairGapMs) return reject()
      return Math.hypot(touches[0].x - state.x, touches[0].y - state.y) > SWIPE.prePairMove ? reject() : ok(state)
    }
    if (state.phase === 'lifting') {
      if (n !== 1 || touches[0].id !== state.remId || time < state.liftTime || time - state.startTime > SWIPE.maxMs || time - state.liftTime > SWIPE.staggerMs) return reject()
      return liftDriftOk(state, touches[0]) ? ok(state) : reject()
    }
    if (n !== 2) return reject()
    const ta = byId(touches, state.a.id), tb = byId(touches, state.b.id)
    const next = ta && tb && ta !== tb ? stepPair(state, ta, tb, time) : null
    return next ? ok(next) : reject()
  }

  const { changed } = input
  if (state.phase === 'idle' || state.phase === 'one' || state.phase === 'rejected') return ok(n === 0 ? IDLE_SWIPE_STATE : REJECTED)
  if (state.phase === 'lifting') {
    if (n !== 0) return reject()
    const end = changed.length === 1 && changed[0].id === state.remId ? changed[0] : null
    const valid = !!end && time >= state.liftTime && time - state.startTime <= SWIPE.maxMs && time - state.liftTime <= SWIPE.staggerMs && liftDriftOk(state, end)
    return ok(IDLE_SWIPE_STATE, valid ? state.direction : null)
  }
  if (n === 0) {
    const ta = changed.length === 2 ? byId(changed, state.a.id) : null
    const tb = changed.length === 2 ? byId(changed, state.b.id) : null
    const next = ta && tb && ta !== tb ? stepPair(state, ta, tb, time) : null
    const qualified = !!next && next.sign !== 0 && qualifiedContact(next.a) && qualifiedContact(next.b)
    return ok(IDLE_SWIPE_STATE, qualified ? (next.sign > 0 ? -1 : 1) : null)
  }
  if (n !== 1 || changed.length !== 1) return reject()
  const rem = touches[0], end = changed[0]
  const ta = rem.id === state.a.id && end.id === state.b.id ? rem : end.id === state.a.id && rem.id === state.b.id ? end : null
  const tb = ta === rem ? end : ta === end ? rem : null
  const next = ta && tb ? stepPair(state, ta, tb, time) : null
  if (!next || next.sign === 0 || !qualifiedContact(next.a) || !qualifiedContact(next.b)) return reject()
  return ok({ phase: 'lifting', direction: next.sign > 0 ? -1 : 1, sign: next.sign, startTime: next.startTime, liftTime: time, remId: rem.id, remX: rem.x, remY: rem.y })
}

export function isAllowedSwipeTargetUrl(targetUrl: unknown, origin: string): boolean {
  if (typeof targetUrl !== 'string' || !origin) return false
  const bare = targetUrl.split('#')[0]
  return bare === `${origin}/` && isAllowedNativeSignInUrl(bare)
}

export function pickAdjacentSwipeEntry(nav: NavigationLike | null | undefined, direction: number, origin: string): string | null {
  if ((direction !== -1 && direction !== 1) || !nav || typeof nav.entries !== 'function' || typeof nav.traverseTo !== 'function') return null
  const cur = nav.currentEntry, idx = cur?.index
  if (typeof idx !== 'number' || !Number.isInteger(idx) || idx < 0) return null
  const entries = nav.entries()
  if (!Array.isArray(entries) || (typeof cur?.key === 'string' && entries[idx]?.key !== cur.key)) return null
  const target = entries[idx + direction]
  if (!target || target.sameDocument !== true || typeof target.key !== 'string' || !target.key) return null
  return isAllowedSwipeTargetUrl(target.url, origin) ? target.key : null
}

const EXCLUDED_START_SELECTOR =
  '.header, .editor, .item-menu, .edit-menu, .state-marks, .button, .toggle, ' +
  'mark, [_clickable], .log-summary, .deps-summary, .dependents-summary, .deps-title, .dependents-title, ' +
  'code[data-tag-link], code[data-command-link], .lc-header, .lc-uncertain, .lc-close, .lc-fold, ' +
  '.column-padding, .column.hidden, .super-container.hidden, ' +
  'a[href], button, input, select, textarea, summary, label, audio, video, canvas, svg, iframe, frame, object, embed, ' +
  '[contenteditable]:not([contenteditable="false" i]), [role="button"], [role="link"], [role="menuitem"], [role="checkbox"], [role="radio"], [role="switch"], [role="slider"], [role="textbox"], [role="combobox"], [role="tab"], [tabindex]:not([tabindex="-1"])'

export function createShellSwipeController(deps: ShellSwipeDeps): ShellSwipeController {
  const { win, doc } = deps
  const now = deps.now ?? (() => (typeof performance !== 'undefined' ? performance.now() : Date.now()))
  let state: SwipeState = IDLE_SWIPE_STATE, startToken: string | null = null, startScroll: number[] | null = null
  let busyId = 0, nextBusyId = 0, composing = false, lastScrollTime = -Infinity
  const dropStart = () => { startToken = null; startScroll = null }
  const clearAttempt = () => { state = IDLE_SWIPE_STATE; dropStart() }, resetWindow = () => { composing = false; clearAttempt() }
  const eventTime = (e?: Event): number => (e && typeof e.timeStamp === 'number' ? e.timeStamp : now())
  const envReady = (at = now()) => {
    const scale = win.visualViewport?.scale, sel = win.getSelection?.()
    return busyId === 0 && !composing && !(typeof scale === 'number' && Math.abs(scale - 1) > 0.01) &&
      !(sel && !sel.isCollapsed) && Number.isFinite(at) && at - lastScrollTime >= SWIPE.recentScrollMs && deps.canSwipe()
  }
  const readScroll = () => {
    const vv = win.visualViewport, de = doc.documentElement, b = doc.body
    return [b?.scrollLeft ?? 0, b?.scrollTop ?? 0, de?.scrollLeft ?? 0, de?.scrollTop ?? 0, win.scrollX ?? 0, win.scrollY ?? 0, vv?.offsetLeft ?? 0, vv?.offsetTop ?? 0, vv?.scale ?? 1]
  }
  const scrollMoved = (a: number[], b: number[]) => a.some((v, i) => Math.abs(v - b[i]) > (i === 8 ? 0.001 : 0.5))
  const isEligibleTarget = (target: EventTarget | null): boolean => {
    const root = deps.getContentRoot(), el = target instanceof Element ? target : (target as Node | null)?.parentElement ?? null
    if (!root || !el || !el.isConnected || !root.contains(el) || el.closest(EXCLUDED_START_SELECTOR)) return false
    for (let cur: Element | null = el; cur && cur !== doc.body && cur !== doc.documentElement; cur = cur.parentElement) {
      const ox = win.getComputedStyle(cur).overflowX
      if (ox === 'scroll' || ((ox === 'auto' || ox === 'overlay') && cur.scrollWidth > cur.clientWidth + 1)) return false
    }
    return true
  }
  const sample = (list?: TouchList | null): TouchSample[] => (list ? Array.from(list, t => ({ id: t.identifier, x: t.clientX, y: t.clientY })) : [])
  const runTraverse = (direction: number, at = now()): boolean => {
    if ((direction !== -1 && direction !== 1) || !envReady(at)) return false
    const nav = (win as unknown as { navigation?: NavigationLike }).navigation
    const targetKey = pickAdjacentSwipeEntry(nav, direction, win.location.origin)
    if (!targetKey || typeof nav?.traverseTo !== 'function') return false
    const id = (busyId = ++nextBusyId), release = () => { if (busyId === id) busyId = 0 }
    try {
      const res = nav.traverseTo(targetKey)
      const c = isPromiseLike(res?.committed) ? res.committed : null, f = isPromiseLike(res?.finished) ? res.finished : null
      c?.then(undefined, release)
      if (f) f.then(release, release)
      else if (c) c.then(release, release)
      else release()
      return true
    } catch { release(); return false }
  }
  const onTouch = (type: 'touchstart' | 'touchmove' | 'touchend') => (e: Event) => {
    const te = e as TouchEvent
    if (!te.isTrusted || (type === 'touchmove' && (state.phase === 'idle' || state.phase === 'rejected')) || (type === 'touchend' && state.phase === 'idle' && (te.touches?.length ?? 0) === 0)) return
    const time = eventTime(te), touches = sample(te.touches), changed = type === 'touchmove' ? [] : sample(te.changedTouches)
    let eligible = false
    if (type === 'touchstart' && touches.length === 2 && ((state.phase === 'idle' && changed.length === 2) || (state.phase === 'one' && changed.length === 1))) {
      eligible = envReady(time) && isEligibleTarget(te.touches[0].target) && isEligibleTarget(te.touches[1].target)
      if (eligible) { startToken = deps.getEntryToken(); startScroll = readScroll() }
    }
    const step = stepSwipeSequence(
      state,
      type === 'touchstart' ? { type, time, touches, changed, eligible } : type === 'touchend' ? { type, time, touches, changed } : { type, time, touches },
    )
    state = step.state
    if (step.action !== null) {
      const token = startToken, snap = startScroll
      dropStart()
      if (token !== null && snap !== null && token === deps.getEntryToken() && !scrollMoved(snap, readScroll())) runTraverse(step.action, time)
    } else if (state.phase !== 'tracking' && state.phase !== 'lifting') dropStart()
  }
  const onScrollOrScale = (e: Event) => {
    const t = eventTime(e)
    lastScrollTime = Number.isFinite(t) ? t : now()
    if (state.phase !== 'idle') { state = stepSwipeSequence(state, { type: 'scroll' }).state; dropStart() }
  }
  const pc: AddEventListenerOptions = { capture: true, passive: true }, pa: AddEventListenerOptions = { passive: true }
  const binds: [EventTarget, string, EventListener, AddEventListenerOptions?][] = [
    [win, 'touchstart', onTouch('touchstart'), pc], [win, 'touchmove', onTouch('touchmove'), pc], [win, 'touchend', onTouch('touchend'), pc],
    [win, 'touchcancel', e => { const te = e as TouchEvent; if (te.isTrusted) { state = stepSwipeSequence(state, { type: 'cancel', touches: sample(te.touches) }).state; dropStart() } }, pc],
    [win, 'scroll', onScrollOrScale, pc], [win, 'popstate', clearAttempt, pc],
    [win, 'compositionstart', () => { composing = true; clearAttempt() }, pc], [win, 'compositionend', () => { composing = false }, pc],
    [win, 'blur', resetWindow], [win, 'pagehide', () => { busyId = 0; resetWindow() }],
    [doc, 'visibilitychange', () => { if (doc.visibilityState !== 'visible') resetWindow() }],
  ]
  if (win.visualViewport) binds.push([win.visualViewport, 'scroll', onScrollOrScale, pa], [win.visualViewport, 'resize', onScrollOrScale, pa])
  for (const [t, ev, fn, opt] of binds) t.addEventListener(ev, fn, opt)
  return { traverse: (direction: number) => runTraverse(direction), destroy() { for (const [t, ev, fn, opt] of binds) t.removeEventListener(ev, fn, opt); busyId = 0; resetWindow() } }
}
