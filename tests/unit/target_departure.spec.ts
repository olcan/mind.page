import { expect, test } from '@playwright/test'
import {
  TARGET_DEPARTURE_THRESHOLD_PX,
  TARGET_DEPARTURE_WINDOW_MS,
  cancelTargetScrollInput,
  checkTargetDeparture,
  createTargetDepartureState,
  markTargetDeparted,
  noteTargetScrollInput,
  resetTargetDeparture,
  shouldScrollLayoutTarget,
} from '../../src/target_departure.js'

test('small steps keep the burst baseline and latch once displacement exceeds 2 CSS px in either direction', () => {
  for (const dir of [1, -1]) {
    const state = createTargetDepartureState()
    noteTargetScrollInput(state, 1000, 10_000)
    expect(checkTargetDeparture(state, 1000 + dir * 1, 10_050)).toBe(false)
    noteTargetScrollInput(state, 1000 + dir * 1, 10_100)
    expect(state.pendingStart).toBe(1000)
    expect(checkTargetDeparture(state, 1000 + dir * TARGET_DEPARTURE_THRESHOLD_PX, 10_150)).toBe(false)
    noteTargetScrollInput(state, 1000 + dir * 2, 10_200)
    expect(state.pendingStart).toBe(1000)
    expect(checkTargetDeparture(state, 1000 + dir * 2.5, 10_250)).toBe(true)
    expect(state.departed).toBe(true)
    expect(state.pendingStart).toBeNull()
  }
})

test('unused sample expires after 250 ms without fresh input and onScroll checks never extend its clock', () => {
  const state = createTargetDepartureState()
  noteTargetScrollInput(state, 1000, 10_000)

  // Repeated sub-threshold scroll checks do not extend pendingAt (unlike inertia clock at 12736).
  expect(checkTargetDeparture(state, 1001, 10_120)).toBe(false)
  expect(checkTargetDeparture(state, 1001, 10_240)).toBe(false)
  expect(state.pendingAt).toBe(10_000)

  // At 251 ms after the last fresh input, an unrelated scroll jump (e.g. direct body.scrollTop write) must not latch.
  expect(checkTargetDeparture(state, 1050, 10_000 + TARGET_DEPARTURE_WINDOW_MS + 1)).toBe(false)
  expect(state.departed).toBe(false)
  expect(state.pendingStart).toBeNull()

  // Backward clock jump also expires safely.
  noteTargetScrollInput(state, 1050, 20_000)
  expect(checkTargetDeparture(state, 1200, 19_999)).toBe(false)
  expect(state.departed).toBe(false)
})

test('nested wheel without root movement never latches, and known app corrections cancel pending samples', () => {
  const state = createTargetDepartureState()
  noteTargetScrollInput(state, 800, 10_000)
  expect(checkTargetDeparture(state, 800, 10_030)).toBe(false)
  expect(state.departed).toBe(false)

  // Known app scroll correction (padding, zoom, header hold) cancels pending sample before the new scrollTop arrives.
  cancelTargetScrollInput(state)
  expect(checkTargetDeparture(state, 698, 10_040)).toBe(false)
  expect(state.departed).toBe(false)

  // App correction after genuine departure preserves the latched departure flag.
  noteTargetScrollInput(state, 698, 11_000)
  expect(checkTargetDeparture(state, 900, 11_020)).toBe(true)
  cancelTargetScrollInput(state)
  expect(state.departed).toBe(true)
})

test('deliberate away jump latches departure, and reset clears flag, pending sample, and bumps generation', () => {
  const state = createTargetDepartureState()
  expect(state.gen).toBe(0)

  markTargetDeparted(state)
  expect(state.departed).toBe(true)
  expect(checkTargetDeparture(state, 0, 50_000)).toBe(true)

  resetTargetDeparture(state)
  expect(state.gen).toBe(1)
  expect(state.departed).toBe(false)
  expect(state.pendingStart).toBeNull()

  // Restore early write when synchronous ranking already bumped gen clears flag without double-bumping gen.
  markTargetDeparted(state)
  resetTargetDeparture(state, false)
  expect(state.gen).toBe(1)
  expect(state.departed).toBe(false)
})

test('layout scroll decision table: (moved && !departed) || reflowCorrecting', () => {
  const rows: {
    name: string
    opts: Parameters<typeof shouldScrollLayoutTarget>[0]
    expected: boolean
  }[] = [
    { name: 'stationary, not departed, no reflow', opts: { moved: false, departed: false, reflowCorrecting: false }, expected: false },
    { name: 'mover, not departed, no reflow -> scrolls', opts: { moved: true, departed: false, reflowCorrecting: false }, expected: true },
    { name: 'mover, departed, no reflow -> suppressed', opts: { moved: true, departed: true, reflowCorrecting: false }, expected: false },
    { name: 'stationary, not departed, reflow -> scrolls', opts: { moved: false, departed: false, reflowCorrecting: true }, expected: true },
    { name: 'stationary, departed, reflow -> width correction kept', opts: { moved: false, departed: true, reflowCorrecting: true }, expected: true },
    { name: 'mixed mover + reflow while departed -> width correction not vetoed', opts: { moved: true, departed: true, reflowCorrecting: true }, expected: true },
  ]
  for (const row of rows) {
    expect(shouldScrollLayoutTarget(row.opts), row.name).toBe(row.expected)
  }
})
