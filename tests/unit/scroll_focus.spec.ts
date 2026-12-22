import { expect, test } from '@playwright/test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import {
  FOCUS_INPUT_EVENTS,
  PENDING_FOCUS_WINDOW_MS,
  READER_SCROLL_FOCUS_WINDOW_MS,
  RESIZE_SCROLL_FOCUS_GUARD_MS,
  consumePendingFocus,
  createPendingFocus,
  createScrollFocusState,
  encodePassiveReload,
  focusInputEventActive,
  isPendingFocusStale,
  noteFocusLoss,
  noteReaderScrollInput,
  parsePassiveReload,
  shouldClaimFocus,
  shouldFocusOnInit,
  shouldFocusOnScroll,
  shouldRestoreFocus,
  type FocusInputLike,
} from '../../src/scroll_focus.js'

test('pre-loss input is cleared on focus loss (both unfocused and after an intervening direct refocus)', () => {
  const state = createScrollFocusState()
  noteReaderScrollInput(state, 10_000)
  expect(
    shouldFocusOnScroll(state, {
      rendered: true,
      focused: false,
      now: 10_050,
      lastScrollTime: 0,
      lastResizeTime: 0,
    }),
  ).toBe(true)

  noteFocusLoss(state)
  // Passive scroll 50 ms after pre-loss input must not re-focus an unfocused window.
  expect(
    shouldFocusOnScroll(state, {
      rendered: true,
      focused: false,
      now: 10_050,
      lastScrollTime: 0,
      lastResizeTime: 0,
    }),
  ).toBe(false)
  // Stale pre-loss stamp is also discarded after an intervening direct refocus.
  expect(
    shouldFocusOnScroll(state, {
      rendered: true,
      focused: true,
      now: 10_050,
      lastScrollTime: 0,
      lastResizeTime: 0,
    }),
  ).toBe(false)
})

test('fresh post-loss input focuses within 250 ms and expires at 249/250 ms', () => {
  const state = createScrollFocusState()
  noteReaderScrollInput(state, 10_000)
  noteFocusLoss(state)

  // Fresh post-loss input after confirmed loss takes focus even within 250 ms of a passive scroll.
  noteReaderScrollInput(state, 10_100)
  expect(
    shouldFocusOnScroll(state, {
      rendered: true,
      focused: false,
      now: 10_150,
      lastScrollTime: 10_120,
      lastResizeTime: 0,
    }),
  ).toBe(true)

  // Exact expiry boundary: 249 ms passes, 250 ms expires.
  expect(
    shouldFocusOnScroll(state, {
      rendered: true,
      focused: false,
      now: 10_100 + READER_SCROLL_FOCUS_WINDOW_MS - 1,
      lastScrollTime: 0,
      lastResizeTime: 0,
    }),
  ).toBe(true)
  expect(
    shouldFocusOnScroll(state, {
      rendered: true,
      focused: false,
      now: 10_100 + READER_SCROLL_FOCUS_WINDOW_MS,
      lastScrollTime: 0,
      lastResizeTime: 0,
    }),
  ).toBe(false)
})

test('rendered, focused-burst spacing, resize guard, and backward clock jumps', () => {
  const state = createScrollFocusState()
  noteReaderScrollInput(state, 10_000)

  // Not yet rendered.
  expect(
    shouldFocusOnScroll(state, {
      rendered: false,
      focused: false,
      now: 10_010,
      lastScrollTime: 0,
      lastResizeTime: 0,
    }),
  ).toBe(false)

  // Already focused: suppressed within 250 ms of lastScrollTime, allowed past 250 ms.
  expect(
    shouldFocusOnScroll(state, {
      rendered: true,
      focused: true,
      now: 10_200,
      lastScrollTime: 10_200 - READER_SCROLL_FOCUS_WINDOW_MS,
      lastResizeTime: 0,
    }),
  ).toBe(false)
  expect(
    shouldFocusOnScroll(state, {
      rendered: true,
      focused: true,
      now: 10_200,
      lastScrollTime: 10_200 - READER_SCROLL_FOCUS_WINDOW_MS - 1,
      lastResizeTime: 0,
    }),
  ).toBe(true)

  // Resize guard: suppressed at 1000 ms, allowed at 1001 ms.
  expect(
    shouldFocusOnScroll(state, {
      rendered: true,
      focused: false,
      now: 10_050,
      lastScrollTime: 0,
      lastResizeTime: 10_050 - RESIZE_SCROLL_FOCUS_GUARD_MS,
    }),
  ).toBe(false)
  expect(
    shouldFocusOnScroll(state, {
      rendered: true,
      focused: false,
      now: 10_050,
      lastScrollTime: 0,
      lastResizeTime: 10_050 - RESIZE_SCROLL_FOCUS_GUARD_MS - 1,
    }),
  ).toBe(true)

  // Backward clock jump does not match as fresh input.
  expect(
    shouldFocusOnScroll(state, {
      rendered: true,
      focused: false,
      now: 9_999,
      lastScrollTime: 0,
      lastResizeTime: 0,
    }),
  ).toBe(false)
})

test('nullable pending app focus completes within [0, 2000] ms without backward clock jumps or newer index', () => {
  expect(consumePendingFocus(null, { hasFocus: true, now: 5_000, currentIndex: 100 })).toEqual({
    state: null,
    claim: false,
  })
  expect(isPendingFocusStale(null, 999)).toBe(false)

  const armed = createPendingFocus(5_000, 100)
  expect(isPendingFocusStale(armed, 100)).toBe(false)
  expect(isPendingFocusStale(armed, 101)).toBe(true)

  // Still unfocused: stays armed and returns the same record.
  expect(consumePendingFocus(armed, { hasFocus: false, now: 5_050, currentIndex: 100 })).toEqual({
    state: armed,
    claim: false,
  })

  // Document gains focus at the 0 ms and 2000 ms boundaries: succeeds once and disarms.
  expect(consumePendingFocus(armed, { hasFocus: true, now: 5_000, currentIndex: 100 })).toEqual({
    state: null,
    claim: true,
  })
  const atEdge = consumePendingFocus(armed, {
    hasFocus: true,
    now: 5_000 + PENDING_FOCUS_WINDOW_MS,
    currentIndex: 100,
  })
  expect(atEdge).toEqual({ state: null, claim: true })
  expect(consumePendingFocus(atEdge.state, { hasFocus: true, now: 5_000 + PENDING_FOCUS_WINDOW_MS, currentIndex: 100 })).toEqual({
    state: null,
    claim: false,
  })

  // Past the 2000 ms bound: declined and disarmed without a cleanup timer.
  expect(
    consumePendingFocus(createPendingFocus(10_000, 100), {
      hasFocus: true,
      now: 10_000 + PENDING_FOCUS_WINDOW_MS + 1,
      currentIndex: 100,
    }),
  ).toEqual({ state: null, claim: false })

  // Backward clock jump: declined and disarmed.
  expect(
    consumePendingFocus(createPendingFocus(10_000, 100), {
      hasFocus: true,
      now: 9_999,
      currentIndex: 100,
    }),
  ).toEqual({ state: null, claim: false })

  // Another window advanced mindpage_focus_index meanwhile: declined and disarmed.
  expect(
    consumePendingFocus(createPendingFocus(20_000, 100), {
      hasFocus: true,
      now: 20_050,
      currentIndex: 101,
    }),
  ).toEqual({ state: null, claim: false })
})

test('shouldClaimFocus: ordinary stale-focused call declines while explicit claim advances', () => {
  // Identical stale indices (another window advanced globalIndex before storage delivered demotion),
  // differing only in claim source: an ordinary call (e.g. onScroll) preserves the already-focused
  // shortcut and declines, whereas an explicit notification claim opts into reconciliation and advances.
  expect(shouldClaimFocus({ focused: true, localIndex: 100, globalIndex: 101 })).toBe(false)
  expect(shouldClaimFocus({ focused: true, localIndex: 100, globalIndex: 101, reconcile: false })).toBe(false)
  expect(shouldClaimFocus({ focused: true, localIndex: 100, globalIndex: 101, reconcile: true })).toBe(true)
})

test('shouldClaimFocus reconciles stale focused state for explicit claims in both storage-delivery orders', () => {
  // Already focused and current: shortcut skips redundant write for both ordinary and explicit calls.
  expect(shouldClaimFocus({ focused: true, localIndex: 100, globalIndex: 100 })).toBe(false)
  expect(shouldClaimFocus({ focused: true, localIndex: 100, globalIndex: 100, reconcile: true })).toBe(false)
  expect(shouldClaimFocus({ focused: true, localIndex: 100, globalIndex: 99, reconcile: true })).toBe(false)

  // Order A: storage arrived first and demoted the window, then explicit claim runs.
  expect(shouldClaimFocus({ focused: false, localIndex: 100, globalIndex: 101, reconcile: true })).toBe(true)

  // Order B: another window advanced the stored index, storage has not fired yet (still focused=true),
  // and explicit claim runs before demotion.
  expect(shouldClaimFocus({ focused: true, localIndex: 100, globalIndex: 101, reconcile: true })).toBe(true)

  // Initial unfocused claim.
  expect(shouldClaimFocus({ focused: false, localIndex: 0, globalIndex: 0 })).toBe(true)
})

test('focusInputEventActive accepts only active trusted events from the narrow list with Meta exception', () => {
  expect(focusInputEventActive(null)).toBe(false)
  expect(focusInputEventActive(undefined)).toBe(false)

  // Every listed event passes when trusted and in an active dispatch phase (1, 2, 3).
  for (const type of FOCUS_INPUT_EVENTS) {
    for (const eventPhase of [1, 2, 3]) {
      expect(focusInputEventActive({ isTrusted: true, type, eventPhase }), `${type} phase ${eventPhase}`).toBe(true)
    }
    // Untrusted or inactive dispatch phase is rejected.
    expect(focusInputEventActive({ isTrusted: false, type, eventPhase: 2 }), `untrusted ${type}`).toBe(false)
    expect(focusInputEventActive({ type, eventPhase: 2 }), `missing isTrusted ${type}`).toBe(false)
    expect(focusInputEventActive({ isTrusted: true, type, eventPhase: 0 }), `ended ${type}`).toBe(false)
    expect(focusInputEventActive({ isTrusted: true, type }), `missing phase ${type}`).toBe(false)
  }

  // Meta exception on keydown preserves Cmd-tilde window switching while keeping Shift/Alt post-switch.
  expect(focusInputEventActive({ isTrusted: true, type: 'keydown', eventPhase: 1, metaKey: true, key: '`' })).toBe(false)
  expect(focusInputEventActive({ isTrusted: true, type: 'keydown', eventPhase: 1, metaKey: false, key: 'Meta' })).toBe(false)
  expect(focusInputEventActive({ isTrusted: true, type: 'keydown', eventPhase: 1, metaKey: false, key: 'Shift' })).toBe(true)
  expect(focusInputEventActive({ isTrusted: true, type: 'keydown', eventPhase: 1, metaKey: false, key: 'Alt' })).toBe(true)

  // Excluded events (element focus, scripted form submit, relays, releases, scroll) stay rejected even if trusted.
  for (const excluded of [
    'focus',
    'focusin',
    'blur',
    'submit',
    'change',
    'message',
    'scroll',
    'wheel',
    'touchmove',
    'mouseup',
    'pointerup',
    'touchend',
    'keyup',
    'dblclick',
    'contextmenu',
    'drop',
  ]) {
    expect(focusInputEventActive({ isTrusted: true, type: excluded, eventPhase: 2 }), `excluded ${excluded}`).toBe(false)
  }
})

test('startup focus policy preserves cold starts and links while keeping passive reloads of unfocused windows quiet', () => {
  // Sole cold start, system-opened link, or reader-initiated reload (no sessionStorage record): always focuses.
  expect(shouldFocusOnInit(null, 0)).toBe(true)
  expect(shouldFocusOnInit(null, 999_999)).toBe(true)

  // Malformed or absent record falls back safely to focusing on init.
  expect(parsePassiveReload(null)).toBeNull()
  expect(parsePassiveReload('')).toBeNull()
  expect(parsePassiveReload('not-json')).toBeNull()
  expect(parsePassiveReload('{"wasFocused":"yes","seenIndex":1}')).toBeNull()

  // Passive reload of an unfocused window never steals focus on init.
  const unfocused = parsePassiveReload(encodePassiveReload(false, 100))
  expect(unfocused).toEqual({ wasFocused: false, seenIndex: 100 })
  expect(shouldFocusOnInit(unfocused, 100)).toBe(false)
  expect(shouldFocusOnInit(unfocused, 101)).toBe(false)

  // Passive reload of an already-focused window keeps focus unless another window claimed meanwhile.
  const focused = parsePassiveReload(encodePassiveReload(true, 100))
  expect(focused).toEqual({ wasFocused: true, seenIndex: 100 })
  expect(shouldFocusOnInit(focused, 100)).toBe(true)
  expect(shouldFocusOnInit(focused, 101)).toBe(false)
})

test('shouldRestoreFocus restores only on an active trusted non-Meta keydown', () => {
  // No event at all (e.g. scroll or init claim), or null/undefined entries.
  expect(shouldRestoreFocus([]), 'empty list').toBe(false)
  expect(shouldRestoreFocus([null, undefined]), 'nullish entries').toBe(false)

  // Every event in FOCUS_INPUT_EVENTS across active dispatch phases (1, 2, 3):
  // only keydown restores; touch/pointer/click/text/composition/clipboard do not.
  const expectedRestoreByType: Record<(typeof FOCUS_INPUT_EVENTS)[number], boolean> = {
    touchstart: false,
    pointerdown: false,
    mousedown: false,
    click: false,
    keydown: true,
    beforeinput: false,
    input: false,
    compositionstart: false,
    compositionend: false,
    paste: false,
    cut: false,
  }
  expect(Object.keys(expectedRestoreByType)).toEqual([...FOCUS_INPUT_EVENTS])
  for (const type of FOCUS_INPUT_EVENTS) {
    const expected = expectedRestoreByType[type]
    for (const eventPhase of [1, 2, 3]) {
      expect(
        shouldRestoreFocus([{ isTrusted: true, type, eventPhase }]),
        `${type} phase ${eventPhase}`,
      ).toBe(expected)
    }
    expect(shouldRestoreFocus([{ isTrusted: false, type, eventPhase: 2 }]), `untrusted ${type}`).toBe(false)
    expect(shouldRestoreFocus([{ type, eventPhase: 2 }]), `missing isTrusted ${type}`).toBe(false)
    expect(shouldRestoreFocus([{ isTrusted: true, type, eventPhase: 0 }]), `ended ${type}`).toBe(false)
    expect(shouldRestoreFocus([{ isTrusted: true, type }]), `missing phase ${type}`).toBe(false)
  }

  // Key with and without Meta (Cmd-tilde window switching stays excluded; Shift/Alt/letters restore).
  expect(
    shouldRestoreFocus([{ isTrusted: true, type: 'keydown', eventPhase: 1, metaKey: true, key: '`' }]),
    'Meta+Backquote keydown',
  ).toBe(false)
  expect(
    shouldRestoreFocus([{ isTrusted: true, type: 'keydown', eventPhase: 1, metaKey: false, key: 'Meta' }]),
    'Meta key itself',
  ).toBe(false)
  expect(
    shouldRestoreFocus([{ isTrusted: true, type: 'keydown', eventPhase: 1, metaKey: false, key: 'Shift' }]),
    'Shift keydown',
  ).toBe(true)
  expect(
    shouldRestoreFocus([{ isTrusted: true, type: 'keydown', eventPhase: 1, metaKey: false, key: 'Alt' }]),
    'Alt keydown',
  ).toBe(true)
  expect(
    shouldRestoreFocus([{ isTrusted: true, type: 'keydown', eventPhase: 1, metaKey: false, key: 'a' }]),
    'letter keydown',
  ).toBe(true)

  // Ended keydown paired with active touch does not restore; ended touch paired with active keydown does.
  expect(
    shouldRestoreFocus([
      { isTrusted: true, type: 'keydown', eventPhase: 0, key: 'a' },
      { isTrusted: true, type: 'touchstart', eventPhase: 1 },
    ]),
    'ended keydown + active touchstart',
  ).toBe(false)
  expect(
    shouldRestoreFocus([
      { isTrusted: true, type: 'touchstart', eventPhase: 0 },
      { isTrusted: true, type: 'keydown', eventPhase: 1, key: 'Shift' },
    ]),
    'ended touchstart + active keydown',
  ).toBe(true)
})

// Drive the REAL route `focus()` extracted from src/routes/index.svelte so a mutant that ignores
// `shouldRestoreFocus` in the route fails here as well as in the browser test.
const routeSource = readFileSync(resolve(process.cwd(), 'src/routes/index.svelte'), 'utf8')
const focusMatch = routeSource.match(
  /\n  function focus\(\{ restore = true, reconcile = false \} = \{\}\) \{\n([\s\S]*?)\n  \}\n\n  function checkFocus\(\)/,
)
if (!focusMatch) throw new Error('focus() not found in index.svelte')
const focusBody = focusMatch[1]

function createRouteFocusHarness(opts: { ios?: boolean; android?: boolean; modalVisible?: boolean; modalContains?: boolean } = {}) {
  const body = { tag: 'BODY' }
  const remembered = {
    focusCalls: [] as unknown[],
    focus(arg?: unknown) {
      this.focusCalls.push(arg)
      doc.activeElement = this
    },
  }
  const doc: { hasFocus: () => boolean; body: unknown; activeElement: unknown } = {
    hasFocus: () => true,
    body,
    activeElement: body,
  }
  const win: { event: FocusInputLike } = { event: null }
  const state = {
    ios: opts.ios ?? true,
    android: opts.android ?? false,
    focused: false,
    initialized: true,
    focusIndex: 100 as number | undefined,
    globalIndex: 101,
    pendingFocus: null as unknown,
    focus_time: 0,
    instance: { focus_time: 0 },
    primary: false,
    instancesStopped: false,
    onFocusCalls: 0,
    onFocusedCalls: 0,
    focusInputEvents: [] as FocusInputLike[],
    lastFocusedElem: remembered as typeof remembered | null,
    modal: opts.modalVisible
      ? { visible: () => true, contains: () => Boolean(opts.modalContains) }
      : { visible: () => false, contains: () => false },
  }
  const runFocus = new Function(
    's',
    'document',
    'window',
    'shouldClaimFocus',
    'shouldRestoreFocus',
    `
      let { pendingFocus, focus_time, instance, primary, instancesStopped, ios, android, focused, initialized, focusIndex, focusInputEvents, lastFocusedElem, modal } = s
      const onFocus = () => { s.onFocusCalls++ }
      const onFocused = () => { s.onFocusedCalls++ }
      const getGlobalFocusIndex = () => s.globalIndex
      const setGlobalFocusIndex = (idx) => { s.globalIndex = idx }
      function focus({ restore = true, reconcile = false } = {}) {
${focusBody}
      }
      return (arg) => {
        pendingFocus = s.pendingFocus
        focused = s.focused
        initialized = s.initialized
        focusIndex = s.focusIndex
        focusInputEvents = s.focusInputEvents
        lastFocusedElem = s.lastFocusedElem
        modal = s.modal
        focus(arg)
        s.pendingFocus = pendingFocus
        s.focus_time = focus_time
        s.primary = primary
        s.focused = focused
        s.focusIndex = focusIndex
        s.lastFocusedElem = lastFocusedElem
      }
    `,
  )(state, doc, win, shouldClaimFocus, shouldRestoreFocus) as (arg?: { restore?: boolean; reconcile?: boolean }) => void
  return { state, doc, win, body, remembered, focus: runFocus }
}

test('route focus() on mobile leaves remembered element blurred and forgotten on touch/pointer/scroll claims, and restores it on key claims', () => {
  // Touch, pointer, click, text-input, and eventless (scroll) claims take app focus without restoring,
  // and forget lastFocusedElem so a later key while already focused cannot revive a stale element.
  for (const [label, events] of [
    ['touchstart', [{ isTrusted: true, type: 'touchstart', eventPhase: 1 }]],
    ['pointerdown', [{ isTrusted: true, type: 'pointerdown', eventPhase: 1 }]],
    ['mousedown', [{ isTrusted: true, type: 'mousedown', eventPhase: 1 }]],
    ['click', [{ isTrusted: true, type: 'click', eventPhase: 1 }]],
    ['input', [{ isTrusted: true, type: 'input', eventPhase: 1 }]],
    ['scroll (no active event)', []],
  ] as [string, FocusInputLike[]][]) {
    const h = createRouteFocusHarness({ ios: true })
    h.state.focusInputEvents = events
    h.focus()
    expect(h.state.focused, `${label}: claimed app focus`).toBe(true)
    expect(h.state.onFocusedCalls, `${label}: ran onFocused`).toBe(1)
    expect(h.state.globalIndex, `${label}: advanced global index`).toBeGreaterThan(101)
    expect(h.remembered.focusCalls, `${label}: did NOT restore remembered element`).toEqual([])
    expect(h.doc.activeElement, `${label}: activeElement stayed body`).toBe(h.body)
    expect(h.state.lastFocusedElem, `${label}: forgot remembered element`).toBeNull()

    // A keydown arriving after the touch claim (window already focused) does not revive the element.
    h.state.focusInputEvents = [{ isTrusted: true, type: 'keydown', eventPhase: 1, key: 'Shift' }]
    h.focus()
    expect(h.remembered.focusCalls, `${label}: later key does not revive forgotten element`).toEqual([])
    expect(h.doc.activeElement, `${label}: activeElement still body`).toBe(h.body)
  }

  // Active trusted non-Meta keydown restores the remembered element without scrolling, then forgets it.
  const keyHarness = createRouteFocusHarness({ ios: true })
  keyHarness.state.focusInputEvents = [{ isTrusted: true, type: 'keydown', eventPhase: 1, metaKey: false, key: 'Shift' }]
  keyHarness.focus()
  expect(keyHarness.state.focused, 'key claim: claimed app focus').toBe(true)
  expect(keyHarness.remembered.focusCalls, 'key claim: restored remembered element').toEqual([{ preventScroll: true }])
  expect(keyHarness.doc.activeElement, 'key claim: remembered element active').toBe(keyHarness.remembered)
  expect(keyHarness.state.lastFocusedElem, 'key claim: cleared remembered element after restore').toBeNull()

  // Keydown arriving via window.event alone also restores (same source pair as focusInputActive).
  const winEventHarness = createRouteFocusHarness({ android: true })
  winEventHarness.win.event = { isTrusted: true, type: 'keydown', eventPhase: 2, metaKey: false, key: 'a' }
  winEventHarness.focus()
  expect(winEventHarness.remembered.focusCalls, 'window.event key claim: restored remembered element').toEqual([
    { preventScroll: true },
  ])
  expect(winEventHarness.state.lastFocusedElem, 'window.event key claim: cleared remembered element').toBeNull()

  // Explicit restore: false (pending-focus / window._focus claims) still suppresses restore even during keydown.
  const noRestoreHarness = createRouteFocusHarness({ ios: true })
  noRestoreHarness.state.focusInputEvents = [{ isTrusted: true, type: 'keydown', eventPhase: 1, key: 'a' }]
  noRestoreHarness.focus({ restore: false, reconcile: true })
  expect(noRestoreHarness.state.focused, 'restore:false: claimed app focus').toBe(true)
  expect(noRestoreHarness.remembered.focusCalls, 'restore:false: did not restore').toEqual([])
  expect(noRestoreHarness.state.lastFocusedElem, 'restore:false: cleared remembered element').toBeNull()

  // Visible unrelated modal still blocks restore even on a key claim.
  const modalHarness = createRouteFocusHarness({ ios: true, modalVisible: true, modalContains: false })
  modalHarness.state.focusInputEvents = [{ isTrusted: true, type: 'keydown', eventPhase: 1, key: 'Shift' }]
  modalHarness.focus()
  expect(modalHarness.remembered.focusCalls, 'modal open: did not restore behind modal').toEqual([])
  expect(modalHarness.state.lastFocusedElem, 'modal open: cleared remembered element').toBeNull()

  // Desktop path stays unaffected (delegates to onFocus without touching lastFocusedElem).
  const desktopHarness = createRouteFocusHarness({ ios: false, android: false })
  desktopHarness.focus()
  expect(desktopHarness.state.onFocusCalls, 'desktop: delegated to onFocus').toBe(1)
  expect(desktopHarness.remembered.focusCalls, 'desktop: did not call mobile restore').toEqual([])
  expect(desktopHarness.state.lastFocusedElem, 'desktop: left lastFocusedElem untouched').toBe(desktopHarness.remembered)
})
