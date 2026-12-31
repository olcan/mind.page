// Qualifying local touch-end activation for MindBox Create and Clear in the marked native shell.
// Reuses HAPTIC_TAP's 8 px and 500 ms bounds independently of haptic feedback.
// When a single trusted touch qualifies on a visible eligible button, local non-passive touchend
// requires cancelable, synchronously calls preventDefault(), verifies defaultPrevented, and runs
// the shared button action once so no trailing compatibility mouse press runs beside it.
import { HAPTIC_TAP } from './haptics.js'

export const MINDBOX_BUTTON_TOUCH = Object.freeze({
  maxMovePx: HAPTIC_TAP.maxMovePx,
  maxMs: HAPTIC_TAP.maxMs,
})

const MOVE_SQ = MINDBOX_BUTTON_TOUCH.maxMovePx * MINDBOX_BUTTON_TOUCH.maxMovePx

export type TouchPointLike = {
  readonly identifier: number
  readonly clientX: number
  readonly clientY: number
  readonly target?: EventTarget | null
}

export type TouchEventLike = Event & {
  readonly touches: ArrayLike<TouchPointLike>
  readonly changedTouches: ArrayLike<TouchPointLike>
}

export type MindboxButtonBinding = {
  readonly isEligible: () => boolean
  readonly onActivate: (e: TouchEvent) => void
}

export type MindboxButtonTouchDeps = {
  readonly win: Window
  readonly doc: Document
  readonly isEnabled: () => boolean
  readonly now?: () => number
}

type Candidate = {
  readonly button: Element
  readonly binding: MindboxButtonBinding
  readonly identifier: number
  readonly startX: number
  readonly startY: number
  readonly downTime: number
  readonly downAt: number
  readonly initialActiveElement: Element | null
  readonly hadDocFocus: boolean
  previousTouch: TouchEventLike
}

const wasPrevented = (e: Event): boolean => e.defaultPrevented === true

const stamp = (e: { readonly timeStamp?: number }): number | undefined =>
  typeof e.timeStamp === 'number' && Number.isFinite(e.timeStamp) && e.timeStamp > 0 ? e.timeStamp : undefined

const containsTarget = (container: Element, target: unknown): boolean =>
  !!target && (target === container || (typeof container.contains === 'function' && container.contains(target as Node)))

function safeElementFromPoint(doc: Document, x: number, y: number): Element | null {
  try {
    return typeof doc.elementFromPoint === 'function' ? doc.elementFromPoint(x, y) : null
  } catch {
    return null
  }
}

export function isVisibleControl(el: Element | null | undefined, win: Window): boolean {
  if (!el || el.isConnected === false) return false
  for (let cur: Element | null = el; cur; cur = cur.parentElement) {
    const blocked = cur as Element & { disabled?: boolean; hidden?: boolean; inert?: boolean }
    if (
      blocked.disabled ||
      blocked.hidden ||
      blocked.inert ||
      cur.hasAttribute?.('disabled') ||
      cur.hasAttribute?.('hidden') ||
      cur.hasAttribute?.('inert') ||
      cur.getAttribute?.('aria-disabled') === 'true'
    ) {
      return false
    }
    const cs = win.getComputedStyle?.(cur)
    if (cs) {
      if (cs.display === 'none' || cs.visibility === 'hidden' || cs.visibility === 'collapse') return false
      const opacity = parseFloat(cs.opacity)
      if (Number.isFinite(opacity) && opacity <= 0) return false
      if (cur === el && cs.pointerEvents === 'none') return false
    }
  }
  const rect = el.getBoundingClientRect?.()
  return !!rect && rect.width > 0 && rect.height > 0
}

function isScrollRelevant(scrollTarget: unknown, control: Element, win: Window, doc: Document): boolean {
  return (
    scrollTarget === win ||
    scrollTarget === doc ||
    scrollTarget === doc.documentElement ||
    scrollTarget === doc.body ||
    (!!scrollTarget &&
      typeof (scrollTarget as Element).contains === 'function' &&
      (scrollTarget === control || (scrollTarget as Element).contains(control)))
  )
}

function findTouchById(list: ArrayLike<TouchPointLike>, id: number): TouchPointLike | null {
  for (let i = 0; i < list.length; i++) {
    const t = list[i]
    if (t && t.identifier === id) return t
  }
  return null
}

export function createMindboxButtonTouchController(deps: MindboxButtonTouchDeps) {
  const { win, doc, isEnabled } = deps
  const now = deps.now ?? (() => (typeof performance !== 'undefined' ? performance.now() : Date.now()))
  const elapsed = (t: number | undefined, refTs: number, refAt: number) =>
    typeof t === 'number' && Number.isFinite(t) && Number.isFinite(refTs) && (t > 1e11) === (refTs > 1e11)
      ? t - refTs
      : now() - refAt

  let candidate: Candidate | null = null
  let destroyed = false
  let armedBinds: [EventTarget, string, EventListener, AddEventListenerOptions?][] = []
  const detachers = new Set<() => void>()

  const disarm = () => {
    candidate = null
    if (armedBinds.length === 0) return
    const prev = armedBinds
    armedBinds = []
    for (const [target, ev, fn, opt] of prev) target.removeEventListener(ev, fn, opt)
  }

  const arm = (next: Candidate) => {
    disarm()
    candidate = next
    const capPassive: AddEventListenerOptions = { capture: true, passive: true }
    const bubPassive: AddEventListenerOptions = { capture: false, passive: true }
    const passiveOnly: AddEventListenerOptions = { passive: true }

    const onWinTouchStart: EventListener = raw => {
      const e = raw as TouchEventLike
      if (e.isTrusted === true) disarm()
    }
    const onWinTouchMove: EventListener = raw => {
      const e = raw as TouchEventLike
      if (e.isTrusted !== true || !candidate) return
      if (wasPrevented(candidate.previousTouch) || wasPrevented(e) || e.touches.length !== 1) {
        disarm()
        return
      }
      const active = e.touches[0]
      if (!active || active.identifier !== candidate.identifier) {
        disarm()
        return
      }
      const t = findTouchById(e.changedTouches, candidate.identifier) ?? active
      const x = t.clientX
      const y = t.clientY
      if (typeof x !== 'number' || typeof y !== 'number' || !Number.isFinite(x) || !Number.isFinite(y)) {
        disarm()
        return
      }
      const dx = x - candidate.startX
      const dy = y - candidate.startY
      if (dx * dx + dy * dy >= MOVE_SQ) {
        disarm()
        return
      }
      const dt = elapsed(stamp(e), candidate.downTime, candidate.downAt)
      if (!Number.isFinite(dt) || dt < 0 || dt >= MINDBOX_BUTTON_TOUCH.maxMs) {
        disarm()
        return
      }
      candidate.previousTouch = e
    }
    const onWinPointerMove: EventListener = raw => {
      const pe = raw as PointerEvent
      if (pe.isTrusted !== true || !candidate || pe.pointerType !== 'touch') return
      if (pe.isPrimary === false) {
        disarm()
        return
      }
      const coalesced = typeof pe.getCoalescedEvents === 'function' ? pe.getCoalescedEvents() : null
      const samples = coalesced && coalesced.length > 0 ? coalesced : [pe]
      for (const s of samples) {
        const x = s.clientX
        const y = s.clientY
        if (typeof x !== 'number' || typeof y !== 'number' || !Number.isFinite(x) || !Number.isFinite(y)) {
          disarm()
          return
        }
        const dx = x - candidate.startX
        const dy = y - candidate.startY
        if (dx * dx + dy * dy >= MOVE_SQ) {
          disarm()
          return
        }
      }
      const dt = elapsed(stamp(pe), candidate.downTime, candidate.downAt)
      if (!Number.isFinite(dt) || dt < 0 || dt >= MINDBOX_BUTTON_TOUCH.maxMs) disarm()
    }
    const onWinTouchEndBubble: EventListener = raw => {
      const e = raw as TouchEventLike
      if (e.isTrusted === true && candidate) disarm()
    }
    const onWinTouchCancel: EventListener = raw => {
      if (raw.isTrusted === true) disarm()
    }
    const onWinPointerCancel: EventListener = raw => {
      const pe = raw as PointerEvent
      if (pe.isTrusted === true && pe.pointerType === 'touch') disarm()
    }
    const onWinScroll: EventListener = raw => {
      if (raw.isTrusted === true && candidate && isScrollRelevant(raw.target, candidate.button, win, doc)) disarm()
    }
    const onWinViewportEvent: EventListener = raw => {
      if (raw.isTrusted === true) disarm()
    }
    const onWinBlur: EventListener = raw => {
      if (!candidate) return
      if (raw.target === win || (candidate.initialActiveElement !== null && raw.target === candidate.initialActiveElement)) {
        disarm()
      }
    }
    const onWinCancelEvent: EventListener = raw => {
      if (raw.isTrusted === true) disarm()
    }
    const onDocVisibility: EventListener = () => {
      if (doc.visibilityState !== 'visible') disarm()
    }

    const binds: [EventTarget, string, EventListener, AddEventListenerOptions?][] = [
      [win, 'touchstart', onWinTouchStart, capPassive],
      [win, 'touchmove', onWinTouchMove, capPassive],
      [win, 'pointermove', onWinPointerMove, capPassive],
      [win, 'touchend', onWinTouchEndBubble, bubPassive],
      [win, 'touchcancel', onWinTouchCancel, capPassive],
      [win, 'pointercancel', onWinPointerCancel, capPassive],
      [win, 'scroll', onWinScroll, capPassive],
      [win, 'contextmenu', onWinCancelEvent, capPassive],
      [win, 'dragstart', onWinCancelEvent, capPassive],
      [win, 'blur', onWinBlur, capPassive],
      [win, 'pagehide', onWinCancelEvent, passiveOnly],
      [doc, 'visibilitychange', onDocVisibility, passiveOnly],
    ]
    if (win.visualViewport) {
      binds.push([win.visualViewport, 'scroll', onWinViewportEvent, passiveOnly])
      binds.push([win.visualViewport, 'resize', onWinViewportEvent, passiveOnly])
    }
    armedBinds = binds
    for (const [target, ev, fn, opt] of binds) target.addEventListener(ev, fn, opt)
  }

  function attach(button: Element, binding: MindboxButtonBinding): () => void {
    if (destroyed) return () => {}

    const onLocalTouchStart: EventListener = raw => {
      const e = raw as TouchEventLike
      if (e.isTrusted !== true) return
      disarm()
      if (destroyed || !isEnabled() || !binding.isEligible()) return
      if (e.defaultPrevented) return
      if (e.touches.length !== 1 || e.changedTouches.length !== 1) return
      const active = e.touches[0]
      const t = e.changedTouches[0]
      if (!active || !t) return
      const id = t.identifier
      if (typeof id !== 'number' || !Number.isFinite(id) || active.identifier !== id) return
      const x = t.clientX
      const y = t.clientY
      if (typeof x !== 'number' || typeof y !== 'number' || !Number.isFinite(x) || !Number.isFinite(y)) return
      if (!containsTarget(button, e.target)) return
      if (t.target && !containsTarget(button, t.target)) return
      if (!isVisibleControl(button, win)) return
      const hit = safeElementFromPoint(doc, x, y)
      if (!containsTarget(button, hit)) return
      const at = now()
      if (!Number.isFinite(at)) return
      arm({
        button,
        binding,
        identifier: id,
        startX: x,
        startY: y,
        downTime: stamp(e) ?? at,
        downAt: at,
        initialActiveElement: doc.activeElement ?? null,
        hadDocFocus: typeof doc.hasFocus === 'function' ? doc.hasFocus() : true,
        previousTouch: e,
      })
    }

    const onLocalTouchEnd: EventListener = raw => {
      const e = raw as TouchEventLike
      if (e.isTrusted !== true) return
      const c = candidate
      if (!c) return
      disarm()
      if (destroyed || c.button !== button || c.binding !== binding) return
      if (!isEnabled() || !binding.isEligible()) return
      if (wasPrevented(c.previousTouch) || wasPrevented(e)) return
      if (e.touches.length !== 0 || e.changedTouches.length !== 1) return
      const t = e.changedTouches[0]
      if (!t || t.identifier !== c.identifier) return
      const x = t.clientX
      const y = t.clientY
      if (typeof x !== 'number' || typeof y !== 'number' || !Number.isFinite(x) || !Number.isFinite(y)) return
      if (!containsTarget(button, e.target)) return
      if (t.target && !containsTarget(button, t.target)) return
      if (c.hadDocFocus && typeof doc.hasFocus === 'function' && !doc.hasFocus()) return
      if (c.initialActiveElement !== null && doc.activeElement !== c.initialActiveElement) return
      const dt = elapsed(stamp(e), c.downTime, c.downAt)
      if (!Number.isFinite(dt) || dt < 0 || dt >= MINDBOX_BUTTON_TOUCH.maxMs) return
      const dx = x - c.startX
      const dy = y - c.startY
      if (dx * dx + dy * dy >= MOVE_SQ) return
      if (!isVisibleControl(button, win)) return
      const hit = safeElementFromPoint(doc, x, y)
      if (!containsTarget(button, hit)) return
      if (e.cancelable !== true) return
      e.preventDefault()
      if (!wasPrevented(e)) return
      binding.onActivate(e as unknown as TouchEvent)
    }

    const startOpt: AddEventListenerOptions = { passive: true }
    const endOpt: AddEventListenerOptions = { passive: false }
    button.addEventListener('touchstart', onLocalTouchStart, startOpt)
    button.addEventListener('touchend', onLocalTouchEnd, endOpt)

    let detached = false
    const detach = () => {
      if (detached) return
      detached = true
      if (candidate?.button === button) disarm()
      button.removeEventListener('touchstart', onLocalTouchStart, startOpt)
      button.removeEventListener('touchend', onLocalTouchEnd, endOpt)
      detachers.delete(detach)
    }
    detachers.add(detach)
    return detach
  }

  return {
    attach,
    isArmed: () => candidate !== null,
    destroy() {
      if (destroyed) return
      destroyed = true
      disarm()
      for (const detach of [...detachers]) detach()
    },
  }
}
