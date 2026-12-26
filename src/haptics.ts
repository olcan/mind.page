// Best-effort native iOS haptic helper, mute preference, and passive tap recognizer.
// Posts one bare word ('light' | 'medium' | 'success') to webkit.messageHandlers.mindPageHapticV1.
import { isAllowedNativeSignInUrl } from './signin_trial.js'
// @ts-ignore plain esm shared with the node server (see src/signin_trial.ts)
import { isSharedOrigin } from './host.js'

export const NATIVE_HAPTIC_HANDLER = 'mindPageHapticV1'
export const HAPTICS_STORAGE_KEY = 'mindpage_haptics'
export const HAPTIC_KINDS = ['light', 'medium', 'success'] as const
export type HapticKind = (typeof HAPTIC_KINDS)[number]
export type HapticMode = 'tap' | 'own'
export type HapticCommand = 'status' | 'on' | 'off' | 'invalid'
export type NativeHapticHandler = { postMessage: (kind: HapticKind) => unknown }
export type HapticGlobal = ((kind: unknown) => boolean) & {
  claim: (control: unknown, e: unknown, kind?: unknown) => boolean
  cancel: () => void
}
export type ResolvedControl<T> = { readonly control: T; readonly mode: HapticMode }
export type TapPointerEvent = Partial<
  Pick<PointerEvent, 'isTrusted' | 'pointerType' | 'pointerId' | 'isPrimary' | 'button' | 'clientX' | 'clientY' | 'timeStamp'>
> & { readonly target?: unknown }
export type TapClaimEvent = Partial<
  Pick<PointerEvent, 'isTrusted' | 'type' | 'pointerType' | 'pointerId' | 'button' | 'detail' | 'timeStamp'>
>
export type HapticClaimRefusalReason = 'type' | 'ptype' | 'pid' | 'detail' | 'age' | 'wall' | 'ctl'
export type HapticClaimRefusal = {
  readonly reason: HapticClaimRefusalReason
  readonly eventType: 'click' | 'pointerup' | 'other'
  readonly pointerType: 'touch' | 'mouse' | 'pen' | 'other'
  readonly pointerId: 'same' | 'different' | 'absent'
  readonly dt: number
  readonly wall: number
}
export type TapRecognizerDeps<T> = {
  readonly resolveTarget: (target: unknown) => ResolvedControl<T> | null
  readonly hitTest: (x: number, y: number) => ResolvedControl<T> | null
  readonly isScrollRelevant?: (scrollTarget: unknown, control: T) => boolean
  readonly now?: () => number
  readonly emit: (kind: HapticKind) => boolean
  readonly onClaimRefused?: (refusal: HapticClaimRefusal) => void
}

export const HAPTIC_TAP = Object.freeze({ maxMovePx: 8, maxMs: 500, claimMs: 500 })
export const HAPTICS_MESSAGES = Object.freeze({
  invalidSyntax: 'Use /_haptics, /_haptics on, or /_haptics off.',
  statusOn: 'Haptics: on.', statusOff: 'Haptics: off.',
  readFailed: 'Haptics: could not read preference.', writeFailed: 'Haptics: could not save preference.',
})

const HAPTICS_CMD_RE = /^\/_haptics(?:\s|$)/
const BUTTON_INPUT_TYPES = new Set(['button', 'submit', 'reset', 'image'])
const MOVE_SQ = HAPTIC_TAP.maxMovePx * HAPTIC_TAP.maxMovePx

export const isHapticKind = (v: unknown): v is HapticKind => v === 'light' || v === 'medium' || v === 'success'

export function parseHapticsCommand(text: string): HapticCommand | null {
  if (typeof text !== 'string') return null
  const trimmed = text.trim()
  if (!HAPTICS_CMD_RE.test(trimmed)) return null
  const arg = trimmed.slice('/_haptics'.length).trim()
  return arg === '' ? 'status' : arg === 'on' || arg === 'off' ? arg : 'invalid'
}

export function readHapticsPreference(win: Window | undefined): 'on' | 'off' | null {
  try {
    const ls = win?.localStorage
    return ls && typeof ls.getItem === 'function' ? (ls.getItem(HAPTICS_STORAGE_KEY) === 'off' ? 'off' : 'on') : null
  } catch { return null }
}

export function writeHapticsPreference(win: Window | undefined, mode: 'on' | 'off'): boolean {
  try {
    const ls = win?.localStorage
    if (!ls) return false
    if (mode === 'off') { if (typeof ls.setItem !== 'function') return false; ls.setItem(HAPTICS_STORAGE_KEY, 'off') }
    else { if (typeof ls.removeItem !== 'function') return false; ls.removeItem(HAPTICS_STORAGE_KEY) }
    return true
  } catch { return false }
}

export function readNativeHapticHandler(win: Window | undefined, fixed = false, requireVisible = false): NativeHapticHandler | null {
  if (!win) return null
  try {
    const doc = win.document
    if (win.self !== win.top || doc?.defaultView !== win || fixed || isSharedOrigin(win.location.hostname)) return null
    if (requireVisible && doc?.visibilityState !== 'visible') return null
    if (!isAllowedNativeSignInUrl(win.location.href)) return null
    const h = (win as unknown as { webkit?: { messageHandlers?: Record<string, unknown> } }).webkit?.messageHandlers?.[NATIVE_HAPTIC_HANDLER]
    return !!h && (typeof h === 'object' || typeof h === 'function') && typeof (h as NativeHapticHandler).postMessage === 'function' ? (h as NativeHapticHandler) : null
  } catch { return null }
}

export function postHaptic(kind: unknown, win: Window | undefined = typeof window !== 'undefined' ? window : undefined, fixed = false): boolean {
  if (!isHapticKind(kind)) return false
  const handler = readNativeHapticHandler(win, fixed, true)
  if (!handler || readHapticsPreference(win) !== 'on') return false
  try { handler.postMessage(kind); return true } catch { return false }
}

type BlockerEl = Element & { disabled?: boolean; hidden?: boolean; inert?: boolean }
const toElem = (t: unknown): Element | null =>
  !t || typeof t !== 'object' ? null : (t as Node).nodeType === 1 || typeof (t as Element).tagName === 'string' ? (t as Element) : ((t as Node).parentElement ?? null)

const isBlocked = (el: Element): boolean => {
  if (el.isConnected === false) return true
  for (let a: BlockerEl | null = el as BlockerEl; a; a = a.parentElement as BlockerEl | null) {
    if (a.disabled || a.hidden || a.inert || a.hasAttribute('disabled') || a.hasAttribute('hidden') || a.hasAttribute('inert') || a.getAttribute('aria-disabled') === 'true') return true
    if (a !== el && a.getAttribute('data-haptic') === 'off') return true
  }
  return false
}

const isControlMark = (el: Element): boolean => {
  if (el.closest('.editor')) return false
  const vr = el.closest('.vault-result')
  if (vr) return vr.hasAttribute('data-child-tags-wired') && el.hasAttribute('data-tag')
  if (el.classList.contains('link') && el.hasAttribute('title')) return true
  if (el.classList.contains('label') && el.hasAttribute('title') && !!el.closest('.lc-header')) return true
  if (el.hasAttribute('title') && !!el.closest('.deps-and-dependents')) return true
  return (el.getAttribute('title') ?? '').startsWith('#') && !!el.closest('.item')
}

export function resolveHapticControl(target: unknown): ResolvedControl<Element> | null {
  for (let cur = toElem(target); cur; cur = cur.parentElement) {
    const explicit = cur.getAttribute('data-haptic')
    if (explicit === 'off') return null
    if (explicit === 'tap' || explicit === 'own') return isBlocked(cur) ? null : { control: cur, mode: explicit }
    const tag = (cur.tagName ?? '').toUpperCase()
    if ((tag === 'MARK' && cur.classList.contains('dangling')) || tag === 'TEXTAREA' || tag === 'SELECT') return null
    const ce = cur.getAttribute('contenteditable')
    if (ce !== null && ce.toLowerCase() !== 'false') return null
    if (tag === 'INPUT') return BUTTON_INPUT_TYPES.has((cur.getAttribute('type') ?? '').toLowerCase()) && !isBlocked(cur) ? { control: cur, mode: 'tap' } : null
    const role = (cur.getAttribute('role') ?? '').trim().toLowerCase()
    const match =
      tag === 'BUTTON' || (tag === 'A' && cur.hasAttribute('href')) || role === 'button' || role === 'link' ||
      (tag === 'MARK' && isControlMark(cur)) ||
      (tag === 'CODE' && (cur.hasAttribute('data-tag-link') || cur.hasAttribute('data-command-link')) && !!cur.closest('.vault-result[data-child-tags-wired]'))
    if (match) return isBlocked(cur) ? null : { control: cur, mode: 'tap' }
  }
  return null
}

const stamp = (e: { readonly timeStamp?: number }) =>
  typeof e.timeStamp === 'number' && Number.isFinite(e.timeStamp) && e.timeStamp > 0 ? e.timeStamp : undefined

export function createTapRecognizer<T>(deps: TapRecognizerDeps<T>) {
  const now = deps.now ?? (() => (typeof performance !== 'undefined' ? performance.now() : Date.now()))
  let pending: { pointerId: number; control: T; mode: HapticMode; startX: number; startY: number; downTime: number; downAt: number } | null = null
  let owned: { control: T; pointerId: number; releaseTime: number; releaseAt: number } | null = null
  const elapsed = (t: number | undefined, refTs: number, refAt: number) =>
    typeof t === 'number' && Number.isFinite(t) && Number.isFinite(refTs) && (t > 1e11) === (refTs > 1e11) ? t - refTs : now() - refAt

  return {
    onPointerDown(e: TapPointerEvent) {
      if (e.isTrusted !== true) return
      pending = null; owned = null
      if (e.pointerType !== 'touch' || e.isPrimary !== true || e.button !== 0) return
      const id = e.pointerId, x = e.clientX, y = e.clientY, at = now()
      if (typeof id !== 'number' || !Number.isFinite(id) || typeof x !== 'number' || typeof y !== 'number' || !Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(at)) return
      const res = deps.resolveTarget(e.target)
      if (res) pending = { pointerId: id, control: res.control, mode: res.mode, startX: x, startY: y, downTime: stamp(e) ?? at, downAt: at }
    },
    onPointerMove(e: TapPointerEvent) {
      if (e.isTrusted !== true || !pending || e.pointerType !== 'touch' || e.pointerId !== pending.pointerId) return
      const x = e.clientX, y = e.clientY
      if (typeof x !== 'number' || typeof y !== 'number' || !Number.isFinite(x) || !Number.isFinite(y)) { pending = null; return }
      const dx = x - pending.startX, dy = y - pending.startY
      if (dx * dx + dy * dy >= MOVE_SQ) pending = null
    },
    onPointerUp(e: TapPointerEvent) {
      if (e.isTrusted !== true || !pending || e.pointerType !== 'touch' || e.pointerId !== pending.pointerId) return
      const p = pending; pending = null
      if (typeof e.button === 'number' && e.button !== 0) return
      const x = e.clientX, y = e.clientY, at = now()
      if (typeof x !== 'number' || typeof y !== 'number' || !Number.isFinite(x) || !Number.isFinite(y)) return
      const ts = stamp(e), dt = elapsed(ts, p.downTime, p.downAt), dx = x - p.startX, dy = y - p.startY
      if (!Number.isFinite(dt) || dt < 0 || dt >= HAPTIC_TAP.maxMs || dx * dx + dy * dy >= MOVE_SQ) return
      const hit = deps.hitTest(x, y)
      if (!hit || hit.control !== p.control || hit.mode !== p.mode) return
      if (p.mode === 'tap') deps.emit('light')
      else owned = { control: p.control, pointerId: p.pointerId, releaseTime: ts ?? at, releaseAt: at }
    },
    onPointerCancel(e: TapPointerEvent) {
      if (e.isTrusted === true && e.pointerType === 'touch') { pending = null; owned = null }
    },
    onScroll(scrollTarget?: unknown, isViewport = false) {
      if (pending && (isViewport || !deps.isScrollRelevant || deps.isScrollRelevant(scrollTarget, pending.control))) pending = null
    },
    onCancel() { pending = null; owned = null },
    claim(control: T | null | undefined, e: TapClaimEvent | null | undefined, kind: HapticKind = 'light') {
      if (!owned || !control || !e || e.isTrusted !== true || !isHapticKind(kind)) return false
      const cur = owned
      const wall = now() - cur.releaseAt
      const dt = elapsed(stamp(e), cur.releaseTime, cur.releaseAt)
      const refuse = (reason: HapticClaimRefusalReason): false => {
        if (deps.onClaimRefused) {
          const eventType = e.type === 'click' ? 'click' : e.type === 'pointerup' ? 'pointerup' : 'other'
          const pointerType = e.pointerType === 'touch' ? 'touch' : e.pointerType === 'mouse' ? 'mouse' : e.pointerType === 'pen' ? 'pen' : 'other'
          const pointerId = typeof e.pointerId !== 'number' || !Number.isFinite(e.pointerId) ? 'absent' : e.pointerId === cur.pointerId ? 'same' : 'different'
          try { deps.onClaimRefused({ reason, eventType, pointerType, pointerId, dt, wall }) } catch {}
        }
        return false
      }
      if (!Number.isFinite(wall) || wall < 0 || wall >= HAPTIC_TAP.claimMs) { owned = null; return refuse('wall') }
      if (!Number.isFinite(dt) || dt < 0 || dt >= HAPTIC_TAP.claimMs) { owned = null; return refuse('age') }
      if (control !== cur.control) return refuse('ctl')
      if (e.type === 'pointerup') {
        if (e.pointerType !== 'touch') return refuse('ptype')
        if (e.pointerId !== cur.pointerId) return refuse('pid')
        if (typeof e.button === 'number' && e.button !== 0) return refuse('detail')
      } else if (e.type === 'click') {
        if (typeof e.pointerType === 'string' && e.pointerType !== 'touch' && e.pointerType !== 'mouse') return refuse('ptype')
        if (e.pointerType === 'mouse') {
          if (typeof e.pointerId === 'number' && (!Number.isFinite(e.pointerId) || e.pointerId < 0)) return refuse('pid')
          if (typeof e.detail !== 'number' || !(e.detail > 0)) return refuse('detail')
        } else if (typeof e.pointerId === 'number') { if (e.pointerId < 0 || e.pointerId !== cur.pointerId) return refuse('pid') }
        else if (typeof e.pointerType !== 'string' && (typeof e.detail !== 'number' || !(e.detail > 0))) return refuse('detail')
      } else return refuse('type')
      owned = null
      return deps.emit(kind)
    },
  }
}

const activeByWin = new WeakMap<Window, { claim: (c: unknown, e: unknown, k?: unknown) => boolean; cancel: () => void; destroy: () => void }>()

export function createHapticGlobal(win: Window | undefined, fixed = false): HapticGlobal {
  const fn = ((kind: unknown): boolean => postHaptic(kind, win, fixed)) as HapticGlobal
  fn.claim = (control, e, kind = 'light') => {
    try { return !!win && isHapticKind(kind) ? (activeByWin.get(win)?.claim(control, e, kind) ?? false) : false } catch { return false }
  }
  fn.cancel = () => { try { if (win) activeByWin.get(win)?.cancel() } catch {} }
  return fn
}

export const HAPTIC_CLAIM_DIAG = Object.freeze({
  maxLines: 4,
  endIso: '2027-01-08T08:00:00Z',
  endMs: Date.parse('2027-01-08T08:00:00Z'),
})

const clampDiagMs = (n: number): number =>
  !Number.isFinite(n) ? (n > 0 ? 9999 : n < 0 ? -9999 : 0) : Math.max(-9999, Math.min(9999, Math.round(n))) || 0

export function formatHapticClaimRefusal(r: HapticClaimRefusal): string {
  const ty = r.eventType === 'click' ? 'c' : r.eventType === 'pointerup' ? 'u' : 'o'
  const pt = r.pointerType === 'touch' ? 't' : r.pointerType === 'mouse' ? 'm' : r.pointerType === 'pen' ? 'p' : '-'
  const id = r.pointerId === 'same' ? 's' : r.pointerId === 'different' ? 'd' : 'n'
  return `hapt1 r=${r.reason} ty=${ty} pt=${pt} id=${id} dt=${clampDiagMs(r.dt)} w=${clampDiagMs(r.wall)}`
}

export function createHapticClaimDiag(sink: (line: string) => void, wallNow: () => number = Date.now): (r: HapticClaimRefusal) => void {
  let emitted = 0
  return r => {
    if (emitted >= HAPTIC_CLAIM_DIAG.maxLines) return
    let t: number
    try { t = wallNow() } catch { return }
    if (!Number.isFinite(t) || t >= HAPTIC_CLAIM_DIAG.endMs) return
    emitted++
    try { sink(formatHapticClaimRefusal(r)) } catch {}
  }
}

export function installHaptics(
  win: Window,
  doc: Document,
  opts: { readonly fixed?: boolean; readonly now?: () => number; readonly onClaimRefused?: (refusal: HapticClaimRefusal) => void } = {},
) {
  const fixed = !!opts.fixed
  if (!readNativeHapticHandler(win, fixed, false)) return { destroy() {} }
  activeByWin.get(win)?.destroy()
  const rec = createTapRecognizer<Element>({
    resolveTarget: resolveHapticControl,
    hitTest: (x, y) => { try { return resolveHapticControl(doc.elementFromPoint?.(x, y) ?? null) } catch { return null } },
    isScrollRelevant: (t, c) => t === win || t === doc || t === doc.documentElement || t === doc.body || (!!t && typeof (t as Element).contains === 'function' && (t === c || (t as Element).contains(c))),
    now: opts.now,
    emit: kind => postHaptic(kind, win, fixed),
    onClaimRefused: opts.onClaimRefused,
  })
  const pc: AddEventListenerOptions = { capture: true, passive: true }
  const binds: [EventTarget, string, EventListener, AddEventListenerOptions?][] = [
    [win, 'pointerdown', rec.onPointerDown as EventListener, pc],
    [win, 'pointermove', rec.onPointerMove as EventListener, pc],
    [win, 'pointerup', rec.onPointerUp as EventListener, pc],
    [win, 'pointercancel', rec.onPointerCancel as EventListener, pc],
    [win, 'contextmenu', e => { if (e.isTrusted === true) rec.onCancel() }, pc],
    [win, 'dragstart', e => { if (e.isTrusted === true) rec.onCancel() }, pc],
    [win, 'scroll', e => { if (e.isTrusted === true) rec.onScroll(e.target, false) }, pc],
    [win, 'blur', e => { if (e.isTrusted === true && e.target === win) rec.onCancel() }],
    [win, 'pagehide', e => { if (e.isTrusted === true) rec.onCancel() }],
    [doc, 'visibilitychange', () => { if (doc.visibilityState !== 'visible') rec.onCancel() }],
  ]
  if (win.visualViewport) binds.push([win.visualViewport, 'scroll', e => { if (e.isTrusted === true) rec.onScroll(null, true) }, { passive: true }])
  for (const [t, ev, fn, opt] of binds) t.addEventListener(ev, fn, opt)
  let destroyed = false
  const entry = {
    claim: (control: unknown, e: unknown, kind: unknown = 'light') =>
      !destroyed && !!control && !!e && typeof e === 'object' && isHapticKind(kind) ? rec.claim(control as Element, e as TapClaimEvent, kind) : false,
    cancel: () => rec.onCancel(),
    destroy() {
      if (destroyed) return
      destroyed = true
      for (const [t, ev, fn, opt] of binds) t.removeEventListener(ev, fn, opt)
      rec.onCancel()
      if (activeByWin.get(win) === entry) activeByWin.delete(win)
    },
  }
  activeByWin.set(win, entry)
  return { destroy: entry.destroy }
}
