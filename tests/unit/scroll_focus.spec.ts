import { expect, test } from '@playwright/test'
import {
  FOCUS_INPUT_EVENTS,
  PENDING_FOCUS_WINDOW_MS,
  READER_SCROLL_FOCUS_WINDOW_MS,
  REFLOW_WINDOW_MS,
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
  shouldWithholdTargetScroll,
  type ActiveElementLike,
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

test('shouldWithholdTargetScroll: dispatch/flush pairing, changed-query orders, editables, dialog exclusion, and 1999/2000 ms bounds', () => {
  const textarea: ActiveElementLike = { tagName: 'TEXTAREA', closest: () => null }
  const textInput: ActiveElementLike = { tagName: 'INPUT', type: 'text', closest: () => null }
  const defaultInput: ActiveElementLike = { tagName: 'INPUT', closest: () => null }
  const contentEditable: ActiveElementLike = { tagName: 'DIV', isContentEditable: true, closest: () => null }
  const body: ActiveElementLike = { tagName: 'BODY', closest: () => null }
  const html: ActiveElementLike = { tagName: 'HTML', closest: () => null }
  const plainDiv: ActiveElementLike = { tagName: 'DIV', isContentEditable: false, closest: () => null }
  const buttonEl: ActiveElementLike = { tagName: 'BUTTON', closest: () => null }
  const dialogInputByClosest: ActiveElementLike = {
    tagName: 'INPUT',
    type: 'text',
    closest: sel => (sel.includes('.modal') ? {} : null),
  }
  const roleDialogInput: ActiveElementLike = {
    tagName: 'TEXTAREA',
    closest: sel => (sel.includes('[role="dialog"]') ? {} : null),
  }
  const nativeDialogEditable: ActiveElementLike = {
    tagName: 'DIV',
    isContentEditable: true,
    closest: sel => (sel.includes('dialog') ? {} : null),
  }

  // Two-instant lifecycle table matching index.svelte's dispatch || flush evaluation.
  type Instant = {
    now: number
    widthChangeTime: number
    activeElement: ActiveElementLike
    inDialog?: boolean
  }
  const cases: {
    name: string
    queryChanged: boolean
    dispatch: Instant
    flush: Instant
    expectedDispatch: boolean
    expectedFlush: boolean
    expected: boolean
  }[] = [
    {
      name: 'focused at dispatch then blurred before flush: still withheld',
      queryChanged: false,
      dispatch: { now: 10_000, widthChangeTime: 10_000, activeElement: textarea },
      flush: { now: 10_032, widthChangeTime: 10_000, activeElement: body },
      expectedDispatch: true,
      expectedFlush: false,
      expected: true,
    },
    {
      name: 'width and focus arriving before flush (old-width unchanged pass): withheld at flush',
      queryChanged: false,
      dispatch: { now: 10_000, widthChangeTime: 0, activeElement: body },
      flush: { now: 10_032, widthChangeTime: 10_016, activeElement: textarea },
      expectedDispatch: false,
      expectedFlush: true,
      expected: true,
    },
    {
      name: 'focus gone before width window starts (conditions paired at each instant): not withheld',
      queryChanged: false,
      dispatch: { now: 10_000, widthChangeTime: 0, activeElement: textarea },
      flush: { now: 10_032, widthChangeTime: 10_016, activeElement: body },
      expectedDispatch: false,
      expectedFlush: false,
      expected: false,
    },
    {
      name: 'changed query Order 1 (applied on the first layout at new width): not withheld',
      queryChanged: true,
      dispatch: { now: 10_000, widthChangeTime: 10_000, activeElement: textarea },
      flush: { now: 10_032, widthChangeTime: 10_000, activeElement: textarea },
      expectedDispatch: false,
      expectedFlush: false,
      expected: false,
    },
    {
      name: 'changed query Order 2 (dispatched before width layout, width arrives before flush): not withheld',
      queryChanged: true,
      dispatch: { now: 10_000, widthChangeTime: 0, activeElement: textarea },
      flush: { now: 10_032, widthChangeTime: 10_016, activeElement: textarea },
      expectedDispatch: false,
      expectedFlush: false,
      expected: false,
    },
    {
      name: 'no editable focused (body): not withheld',
      queryChanged: false,
      dispatch: { now: 10_000, widthChangeTime: 10_000, activeElement: body },
      flush: { now: 10_032, widthChangeTime: 10_000, activeElement: null },
      expectedDispatch: false,
      expectedFlush: false,
      expected: false,
    },
    {
      name: 'dialog input focused (.modal via closest): not withheld',
      queryChanged: false,
      dispatch: { now: 10_000, widthChangeTime: 10_000, activeElement: dialogInputByClosest },
      flush: { now: 10_032, widthChangeTime: 10_000, activeElement: dialogInputByClosest },
      expectedDispatch: false,
      expectedFlush: false,
      expected: false,
    },
    {
      name: 'dialog input focused (inDialog flag): not withheld',
      queryChanged: false,
      dispatch: { now: 10_000, widthChangeTime: 10_000, activeElement: textInput, inDialog: true },
      flush: { now: 10_032, widthChangeTime: 10_000, activeElement: textInput, inDialog: true },
      expectedDispatch: false,
      expectedFlush: false,
      expected: false,
    },
    {
      name: 'exact 1999 ms boundary: withheld',
      queryChanged: false,
      dispatch: { now: 10_000 + REFLOW_WINDOW_MS - 1, widthChangeTime: 10_000, activeElement: textarea },
      flush: { now: 10_000 + REFLOW_WINDOW_MS, widthChangeTime: 10_000, activeElement: textarea },
      expectedDispatch: true,
      expectedFlush: false,
      expected: true,
    },
    {
      name: 'exact 2000 ms boundary: not withheld',
      queryChanged: false,
      dispatch: { now: 10_000 + REFLOW_WINDOW_MS, widthChangeTime: 10_000, activeElement: textarea },
      flush: { now: 10_000 + REFLOW_WINDOW_MS + 32, widthChangeTime: 10_000, activeElement: textarea },
      expectedDispatch: false,
      expectedFlush: false,
      expected: false,
    },
  ]

  for (const c of cases) {
    const atDispatch = shouldWithholdTargetScroll({ queryChanged: c.queryChanged, ...c.dispatch })
    const atFlush = shouldWithholdTargetScroll({ queryChanged: c.queryChanged, ...c.flush })
    expect(atDispatch, `${c.name} [dispatch]`).toBe(c.expectedDispatch)
    expect(atFlush, `${c.name} [flush]`).toBe(c.expectedFlush)
    expect(atDispatch || atFlush, `${c.name} [combined]`).toBe(c.expected)
  }

  // Editable classification, dialog selectors, height-only (widthChangeTime=0), and clock edge checks.
  const inWindow = { queryChanged: false, now: 10_500, widthChangeTime: 10_000 }
  for (const editable of [
    textarea,
    textInput,
    defaultInput,
    { tagName: 'INPUT', type: 'search', closest: () => null },
    { tagName: 'INPUT', type: 'email', closest: () => null },
    { tagName: 'INPUT', type: 'password', closest: () => null },
    { tagName: 'INPUT', type: 'number', closest: () => null },
    contentEditable,
  ]) {
    expect(shouldWithholdTargetScroll({ ...inWindow, activeElement: editable })).toBe(true)
  }
  for (const nonEditable of [
    null,
    undefined,
    body,
    html,
    plainDiv,
    buttonEl,
    roleDialogInput,
    nativeDialogEditable,
    { tagName: 'INPUT', type: 'button', closest: () => null },
    { tagName: 'INPUT', type: 'checkbox', closest: () => null },
    { tagName: 'INPUT', type: 'color', closest: () => null },
    { tagName: 'INPUT', type: 'file', closest: () => null },
    { tagName: 'INPUT', type: 'hidden', closest: () => null },
    { tagName: 'INPUT', type: 'image', closest: () => null },
    { tagName: 'INPUT', type: 'radio', closest: () => null },
    { tagName: 'INPUT', type: 'range', closest: () => null },
    { tagName: 'INPUT', type: 'reset', closest: () => null },
    { tagName: 'INPUT', type: 'submit', closest: () => null },
  ]) {
    expect(shouldWithholdTargetScroll({ ...inWindow, activeElement: nonEditable })).toBe(false)
  }
  // Height-only / no width change yet (widthChangeTime=0) and backward clock jump.
  expect(shouldWithholdTargetScroll({ queryChanged: false, now: 500, widthChangeTime: 0, activeElement: textarea })).toBe(false)
  expect(shouldWithholdTargetScroll({ queryChanged: false, now: 9_999, widthChangeTime: 10_000, activeElement: textarea })).toBe(false)
  // Lower boundary age=0.
  expect(shouldWithholdTargetScroll({ queryChanged: false, now: 10_000, widthChangeTime: 10_000, activeElement: textarea })).toBe(true)
})
