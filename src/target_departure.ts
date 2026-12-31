// Navigation-scoped reader departure tracking for layout target scrolls in index.svelte.
//
// Tracks one `departed` latch per applied navigation (`gen`) so reader departure suppresses
// the layout's mover pull while width correction (`reflowCorrecting`) can still bring the
// target into view. A wheel, touchmove, or scroll-key burst samples the active root's
// `scrollTop` once and keeps that baseline through small steps; displacement > 2 CSS px in
// either direction latches `departed` (checked in `onScroll` and before deferred layout pulls).
// Unused samples expire after 250 ms without fresh input (separate from `onScroll`'s
// inertia-extended `lastReaderScrollTime`), and known app scroll corrections cancel pending
// samples (unrelated direct scroll writes coinciding within an active 250 ms window are not
// separately attributed).

export const TARGET_DEPARTURE_THRESHOLD_PX = 2
export const TARGET_DEPARTURE_WINDOW_MS = 250

export type TargetDepartureState = {
  gen: number
  departed: boolean
  pendingStart: number | null
  pendingAt: number
}

export function createTargetDepartureState(): TargetDepartureState {
  return {
    gen: 0,
    departed: false,
    pendingStart: null,
    pendingAt: 0,
  }
}

function expireIfStale(state: TargetDepartureState, now: number): void {
  if (state.pendingStart === null) return
  const age = now - state.pendingAt
  if (age < 0 || age > TARGET_DEPARTURE_WINDOW_MS) {
    state.pendingStart = null
    state.pendingAt = 0
  }
}

export function noteTargetScrollInput(state: TargetDepartureState, scrollTop: number, now: number): void {
  if (state.departed) return
  expireIfStale(state, now)
  if (state.pendingStart === null) {
    state.pendingStart = scrollTop
    state.pendingAt = now
    return
  }
  if (Math.abs(scrollTop - state.pendingStart) > TARGET_DEPARTURE_THRESHOLD_PX) {
    state.departed = true
    state.pendingStart = null
    state.pendingAt = 0
    return
  }
  state.pendingAt = now
}

export function checkTargetDeparture(state: TargetDepartureState, scrollTop: number, now: number): boolean {
  if (state.departed) return true
  expireIfStale(state, now)
  if (state.pendingStart === null) return false
  if (Math.abs(scrollTop - state.pendingStart) > TARGET_DEPARTURE_THRESHOLD_PX) {
    state.departed = true
    state.pendingStart = null
    state.pendingAt = 0
    return true
  }
  return false
}

export function markTargetDeparted(state: TargetDepartureState): void {
  state.departed = true
  state.pendingStart = null
  state.pendingAt = 0
}

export function cancelTargetScrollInput(state: TargetDepartureState): void {
  state.pendingStart = null
  state.pendingAt = 0
}

export function resetTargetDeparture(state: TargetDepartureState, bumpGen = true): void {
  if (bumpGen) state.gen++
  state.departed = false
  state.pendingStart = null
  state.pendingAt = 0
}

export function shouldScrollLayoutTarget(opts: {
  moved: boolean
  departed: boolean
  reflowCorrecting: boolean
}): boolean {
  return (opts.moved && !opts.departed) || opts.reflowCorrecting
}
