import { expect, test } from '@playwright/test'
import { HAPTIC_TAP } from '../../src/haptics.js'
import {
  MINDBOX_BUTTON_TOUCH,
  createMindboxButtonTouchController,
  type TouchPointLike,
} from '../../src/mindbox_button_touch.js'

type ListenerEntry = {
  fn: EventListener
  capture: boolean
  passive: boolean | undefined
}

class FakeTarget {
  listeners = new Map<string, ListenerEntry[]>()

  addEventListener(type: string, fn: EventListener, opt?: boolean | AddEventListenerOptions) {
    const capture = typeof opt === 'boolean' ? opt : !!opt?.capture
    const passive = typeof opt === 'boolean' ? undefined : opt?.passive
    const list = this.listeners.get(type) ?? []
    list.push({ fn, capture, passive })
    this.listeners.set(type, list)
  }

  removeEventListener(type: string, fn: EventListener, opt?: boolean | AddEventListenerOptions) {
    const capture = typeof opt === 'boolean' ? opt : !!opt?.capture
    const list = this.listeners.get(type)
    if (!list) return
    const next = list.filter(e => !(e.fn === fn && e.capture === capture))
    if (next.length) this.listeners.set(type, next)
    else this.listeners.delete(type)
  }

  dispatch(type: string, event: Record<string, unknown>, phase: 'capture' | 'target' | 'bubble' = 'target') {
    const list = [...(this.listeners.get(type) ?? [])]
    for (const entry of list) {
      if (phase === 'capture' && !entry.capture) continue
      if (phase === 'bubble' && entry.capture) continue
      entry.fn(event as unknown as Event)
    }
  }

  totalListenerCount(): number {
    let n = 0
    for (const list of this.listeners.values()) n += list.length
    return n
  }
}

class FakeElement extends FakeTarget {
  tagName: string
  parentElement: FakeElement | null = null
  isConnected = true
  disabled = false
  hidden = false
  inert = false
  attrs = new Map<string, string>()
  style = { display: 'flex', visibility: 'visible', opacity: '1', pointerEvents: 'auto' }
  rect = { left: 280, top: 0, right: 332, bottom: 22, width: 52, height: 22 }
  layoutReads = 0
  children: FakeElement[] = []

  constructor(tagName = 'DIV') {
    super()
    this.tagName = tagName
  }

  append(child: FakeElement) {
    child.parentElement = this
    this.children.push(child)
    return child
  }

  hasAttribute(k: string) {
    return this.attrs.has(k)
  }

  getAttribute(k: string) {
    return this.attrs.get(k) ?? null
  }

  contains(node: unknown): boolean {
    if (node === this) return true
    return this.children.some(c => c.contains(node))
  }

  getBoundingClientRect() {
    this.layoutReads += 1
    return this.rect
  }
}

function makeTouchEvent(opts: {
  type: string
  target: unknown
  touches?: TouchPointLike[]
  changedTouches?: TouchPointLike[]
  timeStamp?: number
  isTrusted?: boolean
  cancelable?: boolean
  defaultPrevented?: boolean
  allowPreventDefault?: boolean
}) {
  let prevented = Boolean(opts.defaultPrevented)
  let preventCalls = 0
  const allowPrevent = opts.allowPreventDefault !== false
  const ev: Record<string, unknown> = {
    type: opts.type,
    target: opts.target,
    touches: opts.touches ?? [],
    changedTouches: opts.changedTouches ?? [],
    timeStamp: opts.timeStamp ?? 100,
    isTrusted: opts.isTrusted !== false,
    cancelable: opts.cancelable !== false,
    get defaultPrevented() {
      return prevented
    },
    preventDefault() {
      preventCalls += 1
      if (this.cancelable && allowPrevent) prevented = true
    },
    stopPropagation() {},
    _preventCalls: () => preventCalls,
  }
  return ev
}

function makeHarness() {
  let clock = 1000
  let enabled = true
  let eligible = true
  let hasFocus = true
  let hitEl: FakeElement | null = null
  let styleReads = 0

  const root = new FakeElement('HTML')
  const body = root.append(new FakeElement('BODY'))
  const row = body.append(new FakeElement('DIV'))
  const button = row.append(new FakeElement('DIV'))
  const textarea = body.append(new FakeElement('TEXTAREA'))
  const other = body.append(new FakeElement('DIV'))
  hitEl = button

  const vv = new FakeTarget()
  const win = new FakeTarget() as FakeTarget & {
    visualViewport: FakeTarget
    getComputedStyle: (el: FakeElement) => FakeElement['style']
  }
  win.visualViewport = vv
  win.getComputedStyle = el => {
    styleReads += 1
    return el.style
  }

  const doc = new FakeTarget() as FakeTarget & {
    documentElement: FakeElement
    body: FakeElement
    activeElement: FakeElement | null
    visibilityState: string
    hasFocus: () => boolean
    elementFromPoint: (x: number, y: number) => FakeElement | null
  }
  doc.documentElement = root
  doc.body = body
  doc.activeElement = textarea
  doc.visibilityState = 'visible'
  doc.hasFocus = () => hasFocus
  doc.elementFromPoint = () => hitEl

  const activations: unknown[] = []
  const ctrl = createMindboxButtonTouchController({
    win: win as unknown as Window,
    doc: doc as unknown as Document,
    isEnabled: () => enabled,
    now: () => clock,
  })
  const detach = ctrl.attach(button as unknown as Element, {
    isEligible: () => eligible,
    onActivate: e => activations.push(e),
  })

  const sendTouch = (
    type: 'touchstart' | 'touchmove' | 'touchend' | 'touchcancel',
    target: FakeElement,
    opts: Omit<Parameters<typeof makeTouchEvent>[0], 'type' | 'target'> = {},
  ) => {
    const ev = makeTouchEvent({ type, target, ...opts })
    win.dispatch(type, ev, 'capture')
    target.dispatch(type, ev, 'target')
    win.dispatch(type, ev, 'bubble')
    return ev
  }

  return {
    root,
    body,
    row,
    button,
    textarea,
    other,
    win,
    doc,
    vv,
    ctrl,
    detach,
    activations,
    sendTouch,
    setClock: (v: number) => (clock = v),
    setEnabled: (v: boolean) => (enabled = v),
    setEligible: (v: boolean) => (eligible = v),
    setHasFocus: (v: boolean) => (hasFocus = v),
    setHit: (el: FakeElement | null) => (hitEl = el),
    getLayoutAndStyleReads: () => button.layoutReads + row.layoutReads + body.layoutReads + root.layoutReads + styleReads,
  }
}

test('reuses HAPTIC_TAP 8 px and 500 ms bounds and attaches local touchstart passive + touchend non-passive', () => {
  expect(MINDBOX_BUTTON_TOUCH.maxMovePx).toBe(HAPTIC_TAP.maxMovePx)
  expect(MINDBOX_BUTTON_TOUCH.maxMovePx).toBe(8)
  expect(MINDBOX_BUTTON_TOUCH.maxMs).toBe(HAPTIC_TAP.maxMs)
  expect(MINDBOX_BUTTON_TOUCH.maxMs).toBe(500)

  const h = makeHarness()
  expect(h.button.listeners.get('touchstart')?.[0]?.passive).toBe(true)
  expect(h.button.listeners.get('touchend')?.[0]?.passive).toBe(false)
  expect(h.win.totalListenerCount(), 'no global listeners while idle').toBe(0)
  expect(h.doc.totalListenerCount(), 'no doc listeners while idle').toBe(0)
  expect(h.vv.totalListenerCount(), 'no viewport listeners while idle').toBe(0)
  h.ctrl.destroy()
})

test('qualifying trusted tap with negative touch identifier prevents default, verifies cancellation, acts once, and cleans up', () => {
  const h = makeHarness()
  const pt: TouchPointLike = { identifier: -987654321, clientX: 306, clientY: 10, target: h.button as unknown as EventTarget }
  h.sendTouch('touchstart', h.button, { touches: [pt], changedTouches: [pt], timeStamp: 1000 })
  expect(h.ctrl.isArmed()).toBe(true)
  expect(h.win.totalListenerCount()).toBeGreaterThan(0)

  // Small move (< 8 px) does ZERO layout or computed-style reads and stays armed.
  const readsBeforeMove = h.getLayoutAndStyleReads()
  const movedPt: TouchPointLike = { identifier: -987654321, clientX: 310, clientY: 13, target: h.button as unknown as EventTarget }
  h.sendTouch('touchmove', h.button, { touches: [movedPt], changedTouches: [movedPt], timeStamp: 1030 })
  expect(h.getLayoutAndStyleReads(), 'zero layout/style reads during touchmove').toBe(readsBeforeMove)
  expect(h.ctrl.isArmed()).toBe(true)

  const endEv = h.sendTouch('touchend', h.button, { touches: [], changedTouches: [movedPt], timeStamp: 1067 })
  expect(endEv.defaultPrevented).toBe(true)
  expect((endEv._preventCalls as () => number)()).toBe(1)
  expect(h.activations).toHaveLength(1)
  expect(h.ctrl.isArmed()).toBe(false)
  expect(h.win.totalListenerCount(), 'cleaned up window listeners after exit').toBe(0)
  expect(h.doc.totalListenerCount(), 'cleaned up doc listeners after exit').toBe(0)
  expect(h.vv.totalListenerCount(), 'cleaned up viewport listeners after exit').toBe(0)
  h.ctrl.destroy()
})

test('rejects non-cancelable touchend and uncancelled preventDefault without acting', () => {
  const h = makeHarness()
  const pt: TouchPointLike = { identifier: -1, clientX: 306, clientY: 10, target: h.button as unknown as EventTarget }

  // 1. cancelable === false: never calls preventDefault, never acts.
  h.sendTouch('touchstart', h.button, { touches: [pt], changedTouches: [pt], timeStamp: 1000 })
  const nonCancelEnd = h.sendTouch('touchend', h.button, {
    touches: [],
    changedTouches: [pt],
    timeStamp: 1050,
    cancelable: false,
  })
  expect((nonCancelEnd._preventCalls as () => number)()).toBe(0)
  expect(h.activations).toHaveLength(0)
  expect(h.win.totalListenerCount()).toBe(0)

  // 2. cancelable === true, but preventDefault failed to mark defaultPrevented: does not act.
  h.sendTouch('touchstart', h.button, { touches: [pt], changedTouches: [pt], timeStamp: 2000 })
  const failedCancelEnd = h.sendTouch('touchend', h.button, {
    touches: [],
    changedTouches: [pt],
    timeStamp: 2050,
    cancelable: true,
    allowPreventDefault: false,
  })
  expect((failedCancelEnd._preventCalls as () => number)()).toBe(1)
  expect(failedCancelEnd.defaultPrevented).toBe(false)
  expect(h.activations).toHaveLength(0)
  expect(h.win.totalListenerCount()).toBe(0)
  h.ctrl.destroy()
})

test('rejects prior cancellation, second contact elsewhere, drag out-and-back, hold >= 500 ms, scroll, cancel, focus loss, covered/invisible/ineligible/untrusted', () => {
  const h = makeHarness()
  const p1: TouchPointLike = { identifier: -10, clientX: 306, clientY: 10, target: h.button as unknown as EventTarget }
  const p2: TouchPointLike = { identifier: -20, clientX: 100, clientY: 400, target: h.other as unknown as EventTarget }

  // Prior cancellation on touchstart.
  h.sendTouch('touchstart', h.button, { touches: [p1], changedTouches: [p1], timeStamp: 1000, defaultPrevented: true })
  expect(h.ctrl.isArmed()).toBe(false)

  // Prior cancellation on touchend.
  h.sendTouch('touchstart', h.button, { touches: [p1], changedTouches: [p1], timeStamp: 1100 })
  h.sendTouch('touchend', h.button, { touches: [], changedTouches: [p1], timeStamp: 1150, defaultPrevented: true })
  expect(h.activations).toHaveLength(0)

  // Untrusted touchstart / touchend.
  h.sendTouch('touchstart', h.button, { touches: [p1], changedTouches: [p1], timeStamp: 1200, isTrusted: false })
  expect(h.ctrl.isArmed()).toBe(false)

  // Second contact lands and lifts elsewhere while first stays down.
  h.sendTouch('touchstart', h.button, { touches: [p1], changedTouches: [p1], timeStamp: 1300 })
  h.sendTouch('touchstart', h.other, { touches: [p1, p2], changedTouches: [p2], timeStamp: 1320 })
  expect(h.ctrl.isArmed()).toBe(false)
  h.sendTouch('touchend', h.other, { touches: [p1], changedTouches: [p2], timeStamp: 1340 })
  h.sendTouch('touchend', h.button, { touches: [], changedTouches: [p1], timeStamp: 1360 })
  expect(h.activations).toHaveLength(0)

  // Drag out (>= 8 px) and back to start.
  const far: TouchPointLike = { identifier: -10, clientX: 314, clientY: 10, target: h.button as unknown as EventTarget }
  h.sendTouch('touchstart', h.button, { touches: [p1], changedTouches: [p1], timeStamp: 1400 })
  h.sendTouch('touchmove', h.button, { touches: [far], changedTouches: [far], timeStamp: 1420 })
  expect(h.ctrl.isArmed()).toBe(false)
  h.sendTouch('touchmove', h.button, { touches: [p1], changedTouches: [p1], timeStamp: 1440 })
  h.sendTouch('touchend', h.button, { touches: [], changedTouches: [p1], timeStamp: 1460 })
  expect(h.activations).toHaveLength(0)

  // Pointermove-only drag (>= 8 px, even with coalesced out-and-back and zero touchmove) disarms with zero layout reads.
  h.sendTouch('touchstart', h.button, { touches: [p1], changedTouches: [p1], timeStamp: 1500 })
  const readsBeforePm = h.getLayoutAndStyleReads()
  h.win.dispatch(
    'pointermove',
    {
      type: 'pointermove',
      isTrusted: true,
      pointerType: 'touch',
      isPrimary: true,
      clientX: 306,
      clientY: 10,
      timeStamp: 1520,
      getCoalescedEvents: () => [
        { clientX: 292, clientY: 10 },
        { clientX: 306, clientY: 10 },
      ],
    },
    'capture',
  )
  expect(h.getLayoutAndStyleReads(), 'zero layout/style reads during pointermove').toBe(readsBeforePm)
  expect(h.ctrl.isArmed()).toBe(false)
  h.sendTouch('touchend', h.button, { touches: [], changedTouches: [p1], timeStamp: 1540 })
  expect(h.activations).toHaveLength(0)

  // Hold >= 500 ms.
  h.sendTouch('touchstart', h.button, { touches: [p1], changedTouches: [p1], timeStamp: 2000 })
  h.sendTouch('touchend', h.button, { touches: [], changedTouches: [p1], timeStamp: 2500 })
  expect(h.activations).toHaveLength(0)

  // Scroll on body while armed.
  h.sendTouch('touchstart', h.button, { touches: [p1], changedTouches: [p1], timeStamp: 3000 })
  h.win.dispatch('scroll', { type: 'scroll', isTrusted: true, target: h.body }, 'capture')
  expect(h.ctrl.isArmed()).toBe(false)
  h.sendTouch('touchend', h.button, { touches: [], changedTouches: [p1], timeStamp: 3050 })
  expect(h.activations).toHaveLength(0)

  // visualViewport scroll while armed.
  h.sendTouch('touchstart', h.button, { touches: [p1], changedTouches: [p1], timeStamp: 3200 })
  h.vv.dispatch('scroll', { type: 'scroll', isTrusted: true, target: h.vv }, 'target')
  expect(h.ctrl.isArmed()).toBe(false)

  // touchcancel & touch pointercancel.
  h.sendTouch('touchstart', h.button, { touches: [p1], changedTouches: [p1], timeStamp: 3400 })
  h.sendTouch('touchcancel', h.button, { touches: [], changedTouches: [p1], timeStamp: 3420 })
  expect(h.ctrl.isArmed()).toBe(false)
  h.sendTouch('touchstart', h.button, { touches: [p1], changedTouches: [p1], timeStamp: 3500 })
  h.win.dispatch('pointercancel', { type: 'pointercancel', isTrusted: true, pointerType: 'touch' }, 'capture')
  expect(h.ctrl.isArmed()).toBe(false)

  // Focus loss: window blur, textarea blur, and visibilitychange.
  h.sendTouch('touchstart', h.button, { touches: [p1], changedTouches: [p1], timeStamp: 3600 })
  h.win.dispatch('blur', { type: 'blur', isTrusted: true, target: h.win }, 'capture')
  expect(h.ctrl.isArmed()).toBe(false)
  h.sendTouch('touchstart', h.button, { touches: [p1], changedTouches: [p1], timeStamp: 3700 })
  h.doc.activeElement = h.body
  h.sendTouch('touchend', h.button, { touches: [], changedTouches: [p1], timeStamp: 3740 })
  expect(h.activations).toHaveLength(0)
  h.doc.activeElement = h.textarea
  h.sendTouch('touchstart', h.button, { touches: [p1], changedTouches: [p1], timeStamp: 3800 })
  h.doc.visibilityState = 'hidden'
  h.doc.dispatch('visibilitychange', { type: 'visibilitychange' }, 'target')
  expect(h.ctrl.isArmed()).toBe(false)
  h.doc.visibilityState = 'visible'

  // Covered target at release.
  h.sendTouch('touchstart', h.button, { touches: [p1], changedTouches: [p1], timeStamp: 4000 })
  h.setHit(h.other)
  h.sendTouch('touchend', h.button, { touches: [], changedTouches: [p1], timeStamp: 4040 })
  expect(h.activations).toHaveLength(0)
  h.setHit(h.button)

  // Ancestor .buttons opacity 0 (.items:not(.focused)) rejects at start and at release.
  h.row.style.opacity = '0'
  h.sendTouch('touchstart', h.button, { touches: [p1], changedTouches: [p1], timeStamp: 4100 })
  expect(h.ctrl.isArmed()).toBe(false)
  h.row.style.opacity = '1'
  h.sendTouch('touchstart', h.button, { touches: [p1], changedTouches: [p1], timeStamp: 4200 })
  h.row.style.opacity = '0'
  h.sendTouch('touchend', h.button, { touches: [], changedTouches: [p1], timeStamp: 4240 })
  expect(h.activations).toHaveLength(0)
  h.row.style.opacity = '1'

  // Disconnected button at release & ineligible button (e.g. empty Clear) & disabled controller.
  h.sendTouch('touchstart', h.button, { touches: [p1], changedTouches: [p1], timeStamp: 4300 })
  h.button.isConnected = false
  h.sendTouch('touchend', h.button, { touches: [], changedTouches: [p1], timeStamp: 4340 })
  expect(h.activations).toHaveLength(0)
  h.button.isConnected = true

  h.setEligible(false)
  h.sendTouch('touchstart', h.button, { touches: [p1], changedTouches: [p1], timeStamp: 4400 })
  expect(h.ctrl.isArmed()).toBe(false)
  h.setEligible(true)

  h.setEnabled(false)
  h.sendTouch('touchstart', h.button, { touches: [p1], changedTouches: [p1], timeStamp: 4500 })
  expect(h.ctrl.isArmed()).toBe(false)
  h.setEnabled(true)

  // touchend landing on another element still cleans up armed listeners.
  h.sendTouch('touchstart', h.button, { touches: [p1], changedTouches: [p1], timeStamp: 4600 })
  h.sendTouch('touchend', h.other, { touches: [], changedTouches: [p1], timeStamp: 4640 })
  expect(h.ctrl.isArmed()).toBe(false)
  expect(h.win.totalListenerCount()).toBe(0)
  expect(h.doc.totalListenerCount()).toBe(0)
  expect(h.vv.totalListenerCount()).toBe(0)

  h.ctrl.destroy()
})

test('rejects tap when touchstart is cancelled by a later listener at window bubble', () => {
  const h = makeHarness()
  const p1: TouchPointLike = { identifier: -31, clientX: 306, clientY: 10, target: h.button as unknown as EventTarget }
  const cancelAtBubble: EventListener = e => {
    e.preventDefault()
  }
  h.win.addEventListener('touchstart', cancelAtBubble, { capture: false, passive: false })

  const startEv = h.sendTouch('touchstart', h.button, { touches: [p1], changedTouches: [p1], timeStamp: 1000 })
  expect(startEv.defaultPrevented).toBe(true)

  const endEv = h.sendTouch('touchend', h.button, { touches: [], changedTouches: [p1], timeStamp: 1050 })
  h.win.removeEventListener('touchstart', cancelAtBubble, { capture: false })

  expect(h.activations).toHaveLength(0)
  expect(endEv.defaultPrevented).toBe(false)
  expect((endEv._preventCalls as () => number)()).toBe(0)
  expect(h.ctrl.isArmed()).toBe(false)
  expect(h.win.totalListenerCount()).toBe(0)
  expect(h.doc.totalListenerCount()).toBe(0)
  expect(h.vv.totalListenerCount()).toBe(0)
  h.ctrl.destroy()
})

test('rejects tap when a small touchmove is cancelled at the button after window capture', () => {
  const h = makeHarness()
  const p1: TouchPointLike = { identifier: -32, clientX: 306, clientY: 10, target: h.button as unknown as EventTarget }
  const pMove: TouchPointLike = { identifier: -32, clientX: 308, clientY: 11, target: h.button as unknown as EventTarget }
  const cancelMove: EventListener = e => {
    e.preventDefault()
  }
  h.button.addEventListener('touchmove', cancelMove, { passive: false })

  h.sendTouch('touchstart', h.button, { touches: [p1], changedTouches: [p1], timeStamp: 2000 })
  const moveEv = h.sendTouch('touchmove', h.button, { touches: [pMove], changedTouches: [pMove], timeStamp: 2020 })
  expect(moveEv.defaultPrevented).toBe(true)
  h.button.removeEventListener('touchmove', cancelMove)

  const endEv = h.sendTouch('touchend', h.button, { touches: [], changedTouches: [pMove], timeStamp: 2050 })
  expect(h.activations).toHaveLength(0)
  expect(endEv.defaultPrevented).toBe(false)
  expect((endEv._preventCalls as () => number)()).toBe(0)
  expect(h.ctrl.isArmed()).toBe(false)
  expect(h.win.totalListenerCount()).toBe(0)
  expect(h.doc.totalListenerCount()).toBe(0)
  expect(h.vv.totalListenerCount()).toBe(0)
  h.ctrl.destroy()
})

test('rejects tap when a cancelled small touchmove is followed by a clean small move before lift', () => {
  const h = makeHarness()
  const p1: TouchPointLike = { identifier: -33, clientX: 306, clientY: 10, target: h.button as unknown as EventTarget }
  const pMove1: TouchPointLike = { identifier: -33, clientX: 308, clientY: 11, target: h.button as unknown as EventTarget }
  const pMove2: TouchPointLike = { identifier: -33, clientX: 309, clientY: 11, target: h.button as unknown as EventTarget }
  let shouldCancel = true
  const cancelFirstMoveOnly: EventListener = e => {
    if (shouldCancel) {
      shouldCancel = false
      e.preventDefault()
    }
  }
  h.button.addEventListener('touchmove', cancelFirstMoveOnly, { passive: false })

  h.sendTouch('touchstart', h.button, { touches: [p1], changedTouches: [p1], timeStamp: 3000 })
  const cancelledMove = h.sendTouch('touchmove', h.button, {
    touches: [pMove1],
    changedTouches: [pMove1],
    timeStamp: 3020,
  })
  expect(cancelledMove.defaultPrevented).toBe(true)
  const cleanMove = h.sendTouch('touchmove', h.button, {
    touches: [pMove2],
    changedTouches: [pMove2],
    timeStamp: 3040,
  })
  expect(cleanMove.defaultPrevented).toBe(false)
  h.button.removeEventListener('touchmove', cancelFirstMoveOnly)

  expect(h.ctrl.isArmed()).toBe(false)
  expect(h.win.totalListenerCount()).toBe(0)
  expect(h.doc.totalListenerCount()).toBe(0)
  expect(h.vv.totalListenerCount()).toBe(0)

  const endEv = h.sendTouch('touchend', h.button, { touches: [], changedTouches: [pMove2], timeStamp: 3070 })
  expect(h.activations).toHaveLength(0)
  expect(endEv.defaultPrevented).toBe(false)
  expect((endEv._preventCalls as () => number)()).toBe(0)
  expect(h.ctrl.isArmed()).toBe(false)
  expect(h.win.totalListenerCount()).toBe(0)
  expect(h.doc.totalListenerCount()).toBe(0)
  expect(h.vv.totalListenerCount()).toBe(0)
  h.ctrl.destroy()
})
