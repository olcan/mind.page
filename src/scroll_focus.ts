// Scroll-focus guard, trusted focus-input policy, bounded deferred-focus helper, and
// passive-reload startup policy for index.svelte.
//
// 1. Scroll-focus guard: `onScroll` triggers window focus only for recent trusted reader-initiated
//    scroll input (`wheel`, `touchmove`, non-Meta scroll keys), never for programmatic or
//    layout-driven scrolls (place-keeping, clamping, anchoring). Clearing `lastReaderInputTime`
//    on focus loss discards pre-loss input (both after an immediate window switch and after an
//    intervening direct refocus) while preserving the route's layout clock (`lastReaderScrollTime`)
//    and sequence (`readerScrollSeq`).
//
// 2. Trusted focus-input policy (mobile / tablet): app focus is taken inside the dispatch of a
//    trusted local press, key (except Meta combinations for Cmd-tilde window switching),
//    assistive activation click, text input / dictation / composition without keydown, or
//    clipboard edit (`FOCUS_INPUT_EVENTS`), never from standalone scripted presses, relayed
//    messages, scripted form submission, or programmatic `element.focus()`. Restoring a
//    remembered blurred element (`shouldRestoreFocus`) happens only on an active trusted
//    non-Meta `keydown`, never on touch/pointer/click/text/clipboard or eventless claims.
//
// 3. Pending app-focus window (`PENDING_FOCUS_WINDOW_MS = 2000`): one nullable record with start
//    time and observed index (no cleanup timer). When an item asks for app focus via
//    `window._focus()` on mobile while `!document.hasFocus()`, the request stays armed only until
//    `document.hasFocus()` becomes true within `[0, 2000]` ms and only while no other window has
//    advanced `mindpage_focus_index`.
//
// 4. Passive-reload startup policy: sole cold starts, system-opened links, and reader-initiated
//    reloads carry no `PASSIVE_RELOAD_FOCUS_KEY` record in `sessionStorage` and keep taking focus
//    on init; a passive reload (`recover('reload')`, `createExternalAuthReloader`) records whether
//    this window owned focus and the observed index before reloading so an unfocused window leaves
//    focus where it was.

export const READER_SCROLL_FOCUS_WINDOW_MS = 250
export const RESIZE_SCROLL_FOCUS_GUARD_MS = 1000
export const PENDING_FOCUS_WINDOW_MS = 2000
export const PASSIVE_RELOAD_FOCUS_KEY = 'mindpage_passive_reload_focus'

export const FOCUS_INPUT_EVENTS = [
  'touchstart',
  'pointerdown',
  'mousedown',
  'click',
  'keydown',
  'beforeinput',
  'input',
  'compositionstart',
  'compositionend',
  'paste',
  'cut',
] as const

export type FocusInputLike = {
  isTrusted?: boolean
  type?: string
  eventPhase?: number
  metaKey?: boolean
  key?: string
} | null | undefined

export function focusInputEventActive(e: FocusInputLike): boolean {
  if (!e || e.isTrusted !== true) return false
  if (e.eventPhase !== 1 && e.eventPhase !== 2 && e.eventPhase !== 3) return false
  if (!(FOCUS_INPUT_EVENTS as readonly string[]).includes(e.type ?? '')) return false
  if (e.type === 'keydown' && (e.metaKey || e.key === 'Meta')) return false
  return true
}

// Decides whether a mobile/tablet app-focus claim restores `lastFocusedElem`.
// Only an active trusted non-Meta `keydown` (hardware-keyboard switching) restores; touch,
// pointer, click, text/composition/clipboard, and eventless claims (scroll, init) do not.
export function shouldRestoreFocus(events: readonly FocusInputLike[]): boolean {
  return events.some(e => e?.type === 'keydown' && focusInputEventActive(e))
}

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

// Decides whether a mobile window should claim app focus. Ordinary calls (such as `onScroll`)
// preserve the already-focused shortcut so a stale scroll before a delayed `storage` event
// cannot overwrite a newer claim from another window. Explicit notification claims pass
// `reconcile: true` so they still advance past a newer stored index before `storage` arrives.
export function shouldClaimFocus(state: {
  focused: boolean
  localIndex: number
  globalIndex: number
  reconcile?: boolean
}): boolean {
  if (!state.focused) return true
  return !!state.reconcile && state.globalIndex > state.localIndex
}

export type PendingFocus = {
  at: number
  seenIndex: number
}

export function createPendingFocus(now: number, seenIndex: number): PendingFocus {
  return { at: now, seenIndex }
}

export function isPendingFocusStale(pending: PendingFocus | null, currentIndex: number): boolean {
  return pending !== null && currentIndex > pending.seenIndex
}

// Evaluates an armed pending focus request once the document actually has focus.
// Returns `{ state: null, claim: true }` iff the request is within its forward wall-clock
// bound (`0 <= now - at <= windowMs`, rejecting backward clock jumps too) and no other
// window advanced `mindpage_focus_index` since arming; keeps `state: pending` while the
// document still lacks focus; disarms (`state: null`) otherwise.
export function consumePendingFocus(
  pending: PendingFocus | null,
  opts: { hasFocus: boolean; now: number; currentIndex: number; windowMs?: number },
): { state: PendingFocus | null; claim: boolean } {
  if (!pending || !opts.hasFocus) return { state: pending, claim: false }
  const age = opts.now - pending.at
  const windowMs = opts.windowMs ?? PENDING_FOCUS_WINDOW_MS
  const claim = age >= 0 && age <= windowMs && opts.currentIndex <= pending.seenIndex
  return { state: null, claim }
}

export type PassiveReloadRecord = {
  wasFocused: boolean
  seenIndex: number
}

export function encodePassiveReload(wasFocused: boolean, seenIndex: number): string {
  return JSON.stringify({ wasFocused, seenIndex })
}

export function parsePassiveReload(raw: string | null): PassiveReloadRecord | null {
  if (!raw) return null
  try {
    const parsed = JSON.parse(raw)
    if (typeof parsed?.wasFocused !== 'boolean' || typeof parsed?.seenIndex !== 'number') return null
    return { wasFocused: parsed.wasFocused, seenIndex: parsed.seenIndex }
  } catch {
    return null
  }
}

export function shouldFocusOnInit(passiveReload: PassiveReloadRecord | null, currentIndex: number): boolean {
  if (!passiveReload) return true
  if (!passiveReload.wasFocused) return false
  return currentIndex <= passiveReload.seenIndex
}
