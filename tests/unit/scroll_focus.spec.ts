import { expect, test } from '@playwright/test'
import {
  PENDING_FOCUS_WINDOW_MS,
  READER_SCROLL_FOCUS_WINDOW_MS,
  RESIZE_SCROLL_FOCUS_GUARD_MS,
  armPendingFocus,
  clearPendingFocusState,
  consumePendingFocus,
  createPendingFocusState,
  createScrollFocusState,
  noteFocusLoss,
  noteReaderScrollInput,
  shouldFocusOnScroll,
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

test('pending app focus completes only when document has focus within 2000 ms and no newer focus index intervened', () => {
  const p = createPendingFocusState()
  armPendingFocus(p, 5_000, 100)

  // Still unfocused: stays armed and returns false.
  expect(consumePendingFocus(p, { hasFocus: false, now: 5_050, currentIndex: 100 })).toBe(false)
  expect(p.armed).toBe(true)

  // Document gains focus at the 2000 ms boundary: succeeds once and disarms.
  expect(
    consumePendingFocus(p, { hasFocus: true, now: 5_000 + PENDING_FOCUS_WINDOW_MS, currentIndex: 100 }),
  ).toBe(true)
  expect(p.armed).toBe(false)
  expect(consumePendingFocus(p, { hasFocus: true, now: 5_000 + PENDING_FOCUS_WINDOW_MS, currentIndex: 100 })).toBe(false)

  // Past the 2000 ms bound (e.g. tab resumed late before timer drained): declined and disarmed.
  armPendingFocus(p, 10_000, 100)
  expect(
    consumePendingFocus(p, { hasFocus: true, now: 10_000 + PENDING_FOCUS_WINDOW_MS + 1, currentIndex: 100 }),
  ).toBe(false)
  expect(p.armed).toBe(false)

  // Another window advanced mindpage_focus_index meanwhile: declined and disarmed.
  armPendingFocus(p, 20_000, 100)
  expect(consumePendingFocus(p, { hasFocus: true, now: 20_050, currentIndex: 101 })).toBe(false)
  expect(p.armed).toBe(false)

  // Explicit clear disarms cleanly.
  armPendingFocus(p, 30_000, 100)
  clearPendingFocusState(p)
  expect(consumePendingFocus(p, { hasFocus: true, now: 30_010, currentIndex: 100 })).toBe(false)
})
