// Scroll-focus guard and bounded deferred-focus helper for index.svelte.
//
// 1. Scroll-focus guard: `onScroll` triggers window focus only for recent reader-initiated
//    scroll input (`wheel`, `touchmove`, scroll keys), never for programmatic or layout-driven
//    scrolls (place-keeping, clamping, anchoring). Clearing `lastReaderInputTime` on focus loss
//    discards pre-loss input (both after an immediate window switch and after an intervening
//    direct refocus) while preserving the route's layout clock (`lastReaderScrollTime`) and
//    sequence (`readerScrollSeq`).
//
// 2. Pending app-focus window (`PENDING_FOCUS_WINDOW_MS = 2000`): when an item asks for app
//    focus via `window._focus()` (for example a window accepting a service-worker notification
//    click before `WindowClient.focus()` brings the document to front), the request stays armed
//    only until `document.hasFocus()` becomes true within the 2 s bound and only while no other
//    window has advanced `mindpage_focus_index`.

export const READER_SCROLL_FOCUS_WINDOW_MS = 250
export const RESIZE_SCROLL_FOCUS_GUARD_MS = 1000
export const PENDING_FOCUS_WINDOW_MS = 2000

export type ScrollFocusState = {
  lastReaderInputTime: number
}

export function createScrollFocusState(): ScrollFocusState {
  return { lastReaderInputTime: 0 }
}

export function noteReaderScrollInput(state: ScrollFocusState, now: number): void {
  state.lastReaderInputTime = now
}

export function noteFocusLoss(state: ScrollFocusState): void {
  state.lastReaderInputTime = 0
}

export function shouldFocusOnScroll(
  state: ScrollFocusState,
  opts: {
    rendered: boolean
    focused: boolean
    now: number
    lastScrollTime: number
    lastResizeTime: number
  },
): boolean {
  if (!opts.rendered) return false
  const age = opts.now - state.lastReaderInputTime
  if (!(state.lastReaderInputTime > 0 && age >= 0 && age < READER_SCROLL_FOCUS_WINDOW_MS)) {
    return false
  }
  if (opts.focused && !(opts.now - opts.lastScrollTime > READER_SCROLL_FOCUS_WINDOW_MS)) return false
  return opts.now - opts.lastResizeTime > RESIZE_SCROLL_FOCUS_GUARD_MS
}

export type PendingFocusState = {
  armed: boolean
  until: number
  seenIndex: number
}

export function createPendingFocusState(): PendingFocusState {
  return { armed: false, until: 0, seenIndex: 0 }
}

export function armPendingFocus(
  state: PendingFocusState,
  now: number,
  seenIndex: number,
  windowMs = PENDING_FOCUS_WINDOW_MS,
): void {
  state.armed = true
  state.until = now + windowMs
  state.seenIndex = seenIndex
}

export function clearPendingFocusState(state: PendingFocusState): void {
  state.armed = false
  state.until = 0
  state.seenIndex = 0
}

// Consumes an armed pending focus request once the document actually has focus.
// Returns true iff the request is still within its wall-clock bound and no other window
// advanced `mindpage_focus_index` since arming.
export function consumePendingFocus(
  state: PendingFocusState,
  opts: { hasFocus: boolean; now: number; currentIndex: number },
): boolean {
  if (!state.armed || !opts.hasFocus) return false
  const ok = opts.now <= state.until && opts.currentIndex <= state.seenIndex
  clearPendingFocusState(state)
  return ok
}
