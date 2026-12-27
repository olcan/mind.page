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
export type HapticLayout = 'body' | 'page'
export type HapticDiagReason =
  | 'unarm' | 'move' | 'scroll' | 'cancel' | 'rep' | 'dur' | 'hit' | 'down' | 'rel'
  | 'noown' | 'wall' | 'age' | 'ctl' | 'type' | 'ptype' | 'pid' | 'detail' | 'emit' | 'post'
export type HapticDiagEventType = 'c' | 'u' | 'd' | 'm' | 'x' | 'o'
export type HapticDiagPointerType = 't' | 'm' | 'p' | 'e' | 'o' | '-'
export type HapticDiagPointerId = 's' | 'd' | 'x' | 'n'
export type HapticDiagDetail = '0' | '1' | '-'
export type HapticDiagRecord = {
  readonly reason: HapticDiagReason; readonly ty: HapticDiagEventType; readonly pt: HapticDiagPointerType
  readonly id: HapticDiagPointerId; readonly det: HapticDiagDetail; readonly dt: number; readonly w: number
}
export type HapticDiagOptions = { readonly layout: HapticLayout; readonly sink: (line: string) => void; readonly wallNow?: () => number }
export type HapticDiagSink = ((record: HapticDiagRecord) => void) & { readonly active?: () => boolean }
export type TapRecognizerDeps<T> = {
  readonly resolveTarget: (target: unknown) => ResolvedControl<T> | null
  readonly hitTest: (x: number, y: number) => ResolvedControl<T> | null
  readonly isScrollRelevant?: (scrollTarget: unknown, control: T) => boolean
  readonly now?: () => number
  readonly emit: (kind: HapticKind) => boolean
  readonly isSampledTarget?: (target: unknown) => T | null
  readonly onSample?: HapticDiagSink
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

export const HAPTIC_DIAG = Object.freeze({
  version: 'hapt2', maxLines: 4, endIso: '2027-01-08T08:00:00Z', endMs: Date.parse('2027-01-08T08:00:00Z'), maxAgeMs: 9999,
})

const clampDiagMs = (n: number): number => {
  if (!Number.isFinite(n)) return n > 0 ? HAPTIC_DIAG.maxAgeMs : n < 0 ? -HAPTIC_DIAG.maxAgeMs : 0
  return Math.max(-HAPTIC_DIAG.maxAgeMs, Math.min(HAPTIC_DIAG.maxAgeMs, Math.round(n))) || 0
}

const diagEventType = (type: unknown): HapticDiagEventType =>
  type === 'click' ? 'c' : type === 'pointerup' ? 'u' : type === 'pointerdown' ? 'd' : type === 'pointermove' ? 'm' : 'o'

const diagEv = (
  reason: HapticDiagReason,
  ty: HapticDiagEventType,
  e: TapPointerEvent | TapClaimEvent | null,
  refPid: number | null,
  dt: number,
  w: number,
  withDet = false,
): HapticDiagRecord => {
  const pt = e?.pointerType
  const pid = e?.pointerId
  const det = withDet ? (e as TapClaimEvent | null)?.detail : undefined
  return {
    reason, ty, dt, w,
    pt: pt === 'touch' ? 't' : pt === 'mouse' ? 'm' : pt === 'pen' ? 'p' : pt === '' ? 'e' : typeof pt === 'string' ? 'o' : '-',
    id: typeof pid !== 'number' ? 'n' : !Number.isFinite(pid) || pid < 0 ? 'x' : refPid !== null && pid === refPid ? 's' : 'd',
    det: typeof det !== 'number' ? '-' : det > 0 ? '1' : '0',
  }
}

export function isMainBarButton(target: unknown, body: Element | null | undefined): Element | null {
  if (!body) return null
  for (let cur = toElem(target); cur; cur = cur.parentElement) {
    if ((cur.tagName ?? '').toUpperCase() === 'BUTTON') {
      const bar = cur.parentElement
      return bar?.getAttribute('data-key-buttons') === 'bar' && bar.parentElement === body ? cur : null
    }
  }
  return null
}

export function formatHapticDiag(layout: HapticLayout, r: HapticDiagRecord): string {
  const dt = clampDiagMs(r.dt), w = clampDiagMs(r.w)
  return `${HAPTIC_DIAG.version} row=bar mode=${layout} r=${r.reason} ty=${r.ty} pt=${r.pt} id=${r.id} det=${r.det} dt=${dt} w=${w}`
}

export function createHapticDiag(opts: HapticDiagOptions): HapticDiagSink {
  const wallNow = opts.wallNow ?? Date.now
  const openTime = (): boolean => {
    try { const t = wallNow(); return Number.isFinite(t) && t < HAPTIC_DIAG.endMs } catch { return false }
  }
  let emitted = 0
  let sawSuccess = false
  let done = !openTime()
  const active = () => {
    if (done) return false
    if (emitted >= HAPTIC_DIAG.maxLines || !openTime()) { done = true; return false }
    return true
  }
  const emit = (r: HapticDiagRecord) => {
    if (!active() || (r.reason === 'post' && sawSuccess)) return
    emitted++
    if (emitted >= HAPTIC_DIAG.maxLines) done = true
    if (r.reason === 'post') sawSuccess = true
    try { opts.sink(formatHapticDiag(opts.layout, r)) } catch {}
  }
  return Object.assign(emit, { active })
}

type DiagSample<T> = { control: T; pointerId: number | null; refTime: number; refAt: number; rec: HapticDiagRecord }

export function createTapRecognizer<T>(deps: TapRecognizerDeps<T>) {
  const now = deps.now ?? (() => (typeof performance !== 'undefined' ? performance.now() : Date.now()))
  let pending: { pointerId: number; control: T; mode: HapticMode; startX: number; startY: number; downTime: number; downAt: number } | null = null
  let owned: { control: T; pointerId: number; releaseTime: number; releaseAt: number } | null = null
  let sample: DiagSample<T> | null = null
  let closed = false
  const elapsed = (t: number | undefined, refTs: number, refAt: number) =>
    typeof t === 'number' && Number.isFinite(t) && Number.isFinite(refTs) && (t > 1e11) === (refTs > 1e11) ? t - refTs : now() - refAt
  const observe = (fn: () => void) => {
    if (!deps.onSample) return
    try {
      if (deps.onSample.active && !deps.onSample.active()) { sample = null; closed = false; return }
      fn()
      if (deps.onSample.active && !deps.onSample.active()) { sample = null; closed = false }
    } catch {}
  }
  const isLive = (prevP: unknown, prevO: { releaseAt: number } | null, at: number): boolean =>
    !!sample &&
    ((!!prevP && sample.rec.reason === 'down') ||
      (sample.rec.reason === 'rel' && !!prevO && at - prevO.releaseAt >= 0 && at - prevO.releaseAt < HAPTIC_TAP.claimMs))
  const drop = (reason: HapticDiagReason, ty: HapticDiagEventType, e: TapPointerEvent | null, dt?: number, w?: number) =>
    observe(() => {
      if (!sample || sample.rec.reason !== 'down') return
      const wall = w ?? now() - sample.refAt
      sample.rec = diagEv(reason, ty, e, sample.pointerId, dt ?? (e ? elapsed(stamp(e), sample.refTime, sample.refAt) : wall), wall)
    })
  const cancel = (prevP: unknown, prevO: { releaseAt: number } | null, e: TapPointerEvent | null) =>
    observe(() => {
      const at = now()
      if (!isLive(prevP, prevO, at)) return
      const wall = at - sample!.refAt
      sample!.rec = diagEv('cancel', 'x', e, sample!.pointerId, e ? elapsed(stamp(e), sample!.refTime, sample!.refAt) : wall, wall)
    })

  return {
    onPointerDown(e: TapPointerEvent) {
      if (e.isTrusted !== true) return
      const prevP = pending, prevO = owned
      pending = null; owned = null
      let at = NaN
      if (e.pointerType === 'touch' && e.isPrimary === true && e.button === 0) {
        const id = e.pointerId, x = e.clientX, y = e.clientY
        at = now()
        const ok = typeof id === 'number' && Number.isFinite(id) && typeof x === 'number' && typeof y === 'number' && Number.isFinite(x) && Number.isFinite(y)
        if (ok && Number.isFinite(at)) {
          const res = deps.resolveTarget(e.target)
          if (res) pending = { pointerId: id, control: res.control, mode: res.mode, startX: x, startY: y, downTime: stamp(e) ?? at, downAt: at }
        }
      }
      observe(() => {
        closed = false
        const sampled = deps.isSampledTarget?.(e.target) ?? null
        const diagAt = Number.isFinite(at) ? at : now()
        if (isLive(prevP, prevO, diagAt) && (!sampled || !pending)) {
          sample!.rec = diagEv('rep', 'd', e, sample!.pointerId, elapsed(stamp(e), sample!.refTime, sample!.refAt), diagAt - sample!.refAt)
          return
        }
        if (!sampled) return
        if (sample) {
          const s = sample
          sample = null
          const wait = s.rec.reason === 'down' || s.rec.reason === 'rel'
          deps.onSample!(wait ? { ...s.rec, dt: elapsed(stamp(e), s.refTime, s.refAt), w: diagAt - s.refAt } : s.rec)
          if (deps.onSample!.active && !deps.onSample!.active()) return
        }
        const pid = pending
          ? pending.pointerId
          : e.pointerType === 'touch' && typeof e.pointerId === 'number' && Number.isFinite(e.pointerId) ? e.pointerId : null
        sample = {
          control: sampled,
          pointerId: pid,
          refTime: pending ? pending.downTime : (stamp(e) ?? diagAt),
          refAt: pending ? pending.downAt : diagAt,
          rec: diagEv(pending ? 'down' : 'unarm', 'd', e, pid, 0, 0),
        }
      })
    },
    onPointerMove(e: TapPointerEvent) {
      if (e.isTrusted !== true || !pending || e.pointerType !== 'touch' || e.pointerId !== pending.pointerId) return
      const x = e.clientX, y = e.clientY
      if (typeof x !== 'number' || typeof y !== 'number' || !Number.isFinite(x) || !Number.isFinite(y)) pending = null
      else {
        const dx = x - pending.startX, dy = y - pending.startY
        if (dx * dx + dy * dy >= MOVE_SQ) pending = null
      }
      if (!pending) drop('move', 'm', e)
    },
    onPointerUp(e: TapPointerEvent) {
      if (e.isTrusted !== true || !pending || e.pointerType !== 'touch' || e.pointerId !== pending.pointerId) return
      const p = pending; pending = null
      if (typeof e.button === 'number' && e.button !== 0) { drop('cancel', 'u', e); return }
      const x = e.clientX, y = e.clientY, at = now()
      if (typeof x !== 'number' || typeof y !== 'number' || !Number.isFinite(x) || !Number.isFinite(y)) {
        drop('move', 'u', e, undefined, at - p.downAt)
        return
      }
      const ts = stamp(e), dt = elapsed(ts, p.downTime, p.downAt), dx = x - p.startX, dy = y - p.startY, w = at - p.downAt
      if (!Number.isFinite(dt) || dt < 0 || dt >= HAPTIC_TAP.maxMs) { drop('dur', 'u', e, dt, w); return }
      if (dx * dx + dy * dy >= MOVE_SQ) { drop('move', 'u', e, dt, w); return }
      const hit = deps.hitTest(x, y)
      if (!hit || hit.control !== p.control || hit.mode !== p.mode) { drop('hit', 'u', e, dt, w); return }
      if (p.mode === 'tap') {
        const ok = deps.emit('light')
        observe(() => {
          if (!sample || sample.rec.reason !== 'down') return
          const pid = sample.pointerId
          sample = null; closed = true
          deps.onSample!(diagEv(ok ? 'post' : 'emit', 'u', e, pid, dt, w))
        })
        return
      }
      owned = { control: p.control, pointerId: p.pointerId, releaseTime: ts ?? at, releaseAt: at }
      observe(() => {
        if (!sample || sample.rec.reason !== 'down') return
        sample.refTime = owned!.releaseTime; sample.refAt = owned!.releaseAt
        sample.rec = diagEv('rel', 'u', e, sample.pointerId, dt, w)
      })
    },
    onPointerCancel(e: TapPointerEvent) {
      if (e.isTrusted !== true || e.pointerType !== 'touch') return
      const prevP = pending, prevO = owned
      pending = null; owned = null
      cancel(prevP, prevO, e)
    },
    onScroll(scrollTarget?: unknown, isViewport = false) {
      if (pending && (isViewport || !deps.isScrollRelevant || deps.isScrollRelevant(scrollTarget, pending.control))) {
        pending = null
        drop('scroll', 'x', null)
      }
    },
    onCancel() {
      const prevP = pending, prevO = owned
      pending = null; owned = null
      cancel(prevP, prevO, null)
    },
    claim(control: T | null | undefined, e: TapClaimEvent | null | undefined, kind: HapticKind = 'light') {
      if (!control || !e || e.isTrusted !== true || !isHapticKind(kind)) return false
      const cur = owned
      const wall = cur ? now() - cur.releaseAt : 0
      const finish = (reason: HapticDiagReason, dtVal?: number): false => {
        observe(() => {
          if (closed) return
          const sampled = deps.isSampledTarget?.(control) ?? null
          if (!sampled) return
          const matched = !cur && sample && sample.control === sampled ? sample : null
          sample = null; closed = true
          const r = matched && matched.rec.reason !== 'rel' ? matched.rec.reason : reason
          const pid = cur ? cur.pointerId : matched ? matched.pointerId : null
          const dt = dtVal ?? (cur ? elapsed(stamp(e), cur.releaseTime, cur.releaseAt) : matched ? elapsed(stamp(e), matched.refTime, matched.refAt) : 0)
          const w = cur ? wall : matched ? now() - matched.refAt : 0
          deps.onSample!(diagEv(r, diagEventType(e.type), e, pid, dt, w, true))
        })
        return false
      }
      if (!cur) return finish('noown')
      if (!Number.isFinite(wall) || wall < 0 || wall >= HAPTIC_TAP.claimMs) { owned = null; return finish('wall') }
      const dt = elapsed(stamp(e), cur.releaseTime, cur.releaseAt)
      if (!Number.isFinite(dt) || dt < 0 || dt >= HAPTIC_TAP.claimMs) { owned = null; return finish('age', dt) }
      if (control !== cur.control) return finish('ctl', dt)
      if (e.type === 'pointerup') {
        if (e.pointerType !== 'touch') return finish('ptype', dt)
        if (e.pointerId !== cur.pointerId) return finish('pid', dt)
        if (typeof e.button === 'number' && e.button !== 0) return finish('detail', dt)
      } else if (e.type === 'click') {
        if (typeof e.pointerType === 'string' && e.pointerType !== 'touch' && e.pointerType !== 'mouse') return finish('ptype', dt)
        if (e.pointerType === 'mouse') {
          if (typeof e.pointerId === 'number' && (!Number.isFinite(e.pointerId) || e.pointerId === -1)) return finish('pid', dt)
          if (typeof e.detail !== 'number' || !(e.detail > 0)) return finish('detail', dt)
        } else if (typeof e.pointerId === 'number') {
          if (e.pointerId === -1 || e.pointerId !== cur.pointerId) return finish('pid', dt)
        } else if (typeof e.pointerType !== 'string' && (typeof e.detail !== 'number' || !(e.detail > 0))) return finish('detail', dt)
      } else return finish('type', dt)
      owned = null
      const ok = deps.emit(kind)
      finish(ok ? 'post' : 'emit', dt)
      return ok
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

export function installHaptics(
  win: Window,
  doc: Document,
  opts: { readonly fixed?: boolean; readonly now?: () => number; readonly diag?: HapticDiagOptions } = {},
) {
  const fixed = !!opts.fixed
  if (!readNativeHapticHandler(win, fixed, false)) return { destroy() {} }
  activeByWin.get(win)?.destroy()
  const diag = opts.diag ? createHapticDiag(opts.diag) : undefined
  const diagOn = diag?.active?.() ? diag : undefined
  const rec = createTapRecognizer<Element>({
    resolveTarget: resolveHapticControl,
    hitTest: (x, y) => { try { return resolveHapticControl(doc.elementFromPoint?.(x, y) ?? null) } catch { return null } },
    isScrollRelevant: (t, c) => t === win || t === doc || t === doc.documentElement || t === doc.body || (!!t && typeof (t as Element).contains === 'function' && (t === c || (t as Element).contains(c))),
    now: opts.now,
    emit: kind => postHaptic(kind, win, fixed),
    isSampledTarget: diagOn ? t => isMainBarButton(t, doc.body) : undefined,
    onSample: diagOn,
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
