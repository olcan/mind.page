import { expect, test } from '@playwright/test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import _ from 'lodash'
import ts from 'typescript'
import { createBusyRecord, createDialogTimer } from '../../src/busy_record.js'
import { labelTextOf } from '../../src/child_tags.js'
import { createConsoleRecord, sanitizeText, type ConsoleKey } from '../../src/console_record.js'
import {
  IDLE_SWIPE_STATE,
  SWIPE,
  createShellSwipeController,
  isAllowedSwipeTargetUrl,
  pickAdjacentSwipeEntry,
  probeSwipeCapabilities,
  stepSwipeSequence,
  type NavEntryLike,
  type NavigationLike,
  type RouteSwipeRefusal,
  type SwipeCueShow,
  type SwipeCueView,
  type SwipeDirection,
  type SwipeInput,
  type SwipeReason,
  type SwipeState,
  type TouchSample,
} from '../../src/shell_swipe.js'
import {
  SWIPE_DIAG_EXPIRY_ISO,
  SWIPE_DIAG_EXPIRY_MS,
  SWIPE_DIAG_LIMITS,
  bucketSpanMs,
  createShellSwipeDiag,
  formatSwipeArmedLine,
  formatSwipeCloseLine,
  formatSwipePairLine,
  type SwipeLayout,
} from '../../src/shell_swipe_diag.js'

const t = (id: number, x: number, y: number): TouchSample => ({ id, x, y })
const down = (time: number, touches: TouchSample[], changed: TouchSample[] = touches, eligible = true): SwipeInput => ({
  type: 'touchstart',
  time,
  touches,
  changed,
  eligible,
})
const move = (time: number, touches: TouchSample[]): SwipeInput => ({ type: 'touchmove', time, touches })
const up = (time: number, touches: TouchSample[], changed: TouchSample[]): SwipeInput => ({ type: 'touchend', time, touches, changed })
const scroll = (): SwipeInput => ({ type: 'scroll' })
const cancel = (touches: TouchSample[] = []): SwipeInput => ({ type: 'cancel', touches })

function runPath(inputs: readonly SwipeInput[], initial: SwipeState = IDLE_SWIPE_STATE) {
  let state = initial
  const actions: SwipeDirection[] = []
  for (const input of inputs) {
    const step = stepSwipeSequence(state, input)
    state = step.state
    if (step.action !== null) actions.push(step.action)
  }
  return { state, actions }
}

const rightSwipe = (dx: number, dy = 0, endTime = 200, t0 = 0, id1 = 1, id2 = 2): SwipeInput[] => [
  down(t0, [t(id1, 100, 200)], [t(id1, 100, 200)]),
  down(t0 + 10, [t(id1, 100, 200), t(id2, 100, 260)], [t(id2, 100, 260)]),
  move(t0 + Math.round((endTime - 10) / 2), [t(id1, 100 + dx / 2, 200 + dy / 2), t(id2, 100 + dx / 2, 260 + dy / 2)]),
  move(t0 + endTime - 10, [t(id1, 100 + dx, 200 + dy), t(id2, 100 + dx, 260 + dy)]),
  up(t0 + endTime, [], [t(id1, 100 + dx, 200 + dy), t(id2, 100 + dx, 260 + dy)]),
]

const PATH_TABLE: ReadonlyArray<{ name: string; inputs: SwipeInput[]; expected: SwipeDirection[] }> = [
  // Threshold edges: distance, direction, ratio, duration
  { name: 'physical right at exact 60 px threshold -> Back (-1)', inputs: rightSwipe(60, 0, 200), expected: [-1] },
  { name: 'physical right at 59.9 px (below 60 px) -> ignored', inputs: rightSwipe(59.9, 0, 200), expected: [] },
  { name: 'physical left at exact -60 px threshold -> Forward (+1)', inputs: rightSwipe(-60, 0, 200), expected: [1] },
  { name: 'physical left at -59.9 px -> ignored', inputs: rightSwipe(-59.9, 0, 200), expected: [] },
  {
    name: 'only one finger reaches 60 px (60 vs 59) -> ignored',
    inputs: [
      down(0, [t(1, 100, 200), t(2, 100, 260)]),
      move(100, [t(1, 160, 200), t(2, 159, 260)]),
      up(120, [], [t(1, 160, 200), t(2, 159, 260)]),
    ],
    expected: [],
  },
  { name: 'exact 3:1 horizontal/vertical ratio (60 dx, 20 dy) -> Back (-1)', inputs: rightSwipe(60, 20, 200), expected: [-1] },
  { name: 'just worse than 3:1 (60 dx, 21 dy) -> ignored', inputs: rightSwipe(60, 21, 200), expected: [] },
  { name: 'trial maxVert 56: physical right at exact 180 dx, 56 dy -> Back (-1)', inputs: rightSwipe(180, 56, 200), expected: [-1] },
  { name: 'trial maxVert 56: physical left at exact -180 dx, 56 dy -> Forward (+1)', inputs: rightSwipe(-180, 56, 200), expected: [1] },
  { name: 'trial maxVert 56: physical right exceeds cap (180 dx, 57 dy, even > 3:1) -> ignored', inputs: rightSwipe(180, 57, 200), expected: [] },
  { name: 'trial maxVert 56: physical left exceeds cap (-180 dx, 57 dy, even > 3:1) -> ignored', inputs: rightSwipe(-180, 57, 200), expected: [] },
  {
    name: 'trial maxVert 56: linear leftward pair-2 drift (-267,38 and -259,47) -> Forward (+1)',
    inputs: [
      down(0, [t(1, 320, 200), t(2, 320, 260)]),
      move(100, [t(1, 186, 219), t(2, 190, 283)]),
      move(180, [t(1, 53, 238), t(2, 61, 307)]),
      up(200, [], [t(1, 53, 238), t(2, 61, 307)]),
    ],
    expected: [1],
  },
  {
    name: 'trial maxVert 56: early vertical drift (13 px at ~23 px sideways) still rejected',
    inputs: [
      down(0, [t(1, 320, 200), t(2, 320, 260)]),
      move(30, [t(1, 297, 213), t(2, 297, 273)]),
      move(180, [t(1, 53, 238), t(2, 61, 307)]),
      up(200, [], [t(1, 53, 238), t(2, 61, 307)]),
    ],
    expected: [],
  },
  {
    name: 'exact 500 ms duration from pair start -> Back (-1)',
    inputs: [
      down(100, [t(1, 100, 200), t(2, 100, 260)]),
      move(350, [t(1, 140, 200), t(2, 140, 260)]),
      move(580, [t(1, 170, 200), t(2, 170, 260)]),
      up(600, [], [t(1, 170, 200), t(2, 170, 260)]),
    ],
    expected: [-1],
  },
  {
    name: '501 ms duration from pair start -> ignored',
    inputs: [
      down(100, [t(1, 100, 200), t(2, 100, 260)]),
      move(350, [t(1, 140, 200), t(2, 140, 260)]),
      move(580, [t(1, 170, 200), t(2, 170, 260)]),
      up(601, [], [t(1, 170, 200), t(2, 170, 260)]),
    ],
    expected: [],
  },
  {
    name: 'samples spanning 810 ms -> ignored, then fresh swipe succeeds',
    inputs: [
      down(100, [t(1, 100, 200), t(2, 100, 260)]),
      move(400, [t(1, 140, 200), t(2, 140, 260)]),
      move(580, [t(1, 180, 200), t(2, 180, 260)]),
      up(910, [], [t(1, 180, 200), t(2, 180, 260)]),
      ...rightSwipe(75, 0, 160, 1000, 3, 4),
    ],
    expected: [-1],
  },
  // Pre-pair stability
  {
    name: 'first finger moves > 12 px before second finger lands -> ignored',
    inputs: [
      down(0, [t(1, 100, 200)]),
      move(30, [t(1, 113, 200)]),
      down(40, [t(1, 113, 200), t(2, 113, 260)], [t(2, 113, 260)]),
      move(120, [t(1, 193, 200), t(2, 193, 260)]),
      up(150, [], [t(1, 193, 200), t(2, 193, 260)]),
    ],
    expected: [],
  },
  {
    name: 'second finger arrives after > 150 ms pair gap -> ignored',
    inputs: [
      down(0, [t(1, 100, 200)]),
      down(151, [t(1, 100, 200), t(2, 100, 260)], [t(2, 100, 260)]),
      move(250, [t(1, 180, 200), t(2, 180, 260)]),
      up(280, [], [t(1, 180, 200), t(2, 180, 260)]),
    ],
    expected: [],
  },
  {
    name: 'ineligible start rejected even with clean horizontal path',
    inputs: [
      down(0, [t(1, 100, 200), t(2, 100, 260)], [t(1, 100, 200), t(2, 100, 260)], false),
      move(100, [t(1, 180, 200), t(2, 180, 260)]),
      up(140, [], [t(1, 180, 200), t(2, 180, 260)]),
    ],
    expected: [],
  },
  // Pinch then translate, rotation, vertical excursion, reversal
  {
    name: 'pinch that closes back to starting width then translates -> rejected (sequence, not endpoint)',
    inputs: [
      down(0, [t(1, 100, 200), t(2, 100, 260)]),
      move(40, [t(1, 100, 212), t(2, 100, 248)]), // sep shrinks 60 -> 36 (delta 24 > 15)
      move(80, [t(1, 100, 200), t(2, 100, 260)]), // returns to exact starting width 60
      move(160, [t(1, 180, 200), t(2, 180, 260)]), // clean +80 horizontal translation
      up(200, [], [t(1, 180, 200), t(2, 180, 260)]),
    ],
    expected: [],
  },
  {
    name: 'spread horizontally in opposite directions -> rejected',
    inputs: [
      down(0, [t(1, 100, 200), t(2, 160, 200)]),
      move(40, [t(1, 88, 200), t(2, 172, 200)]),
      move(120, [t(1, 180, 200), t(2, 240, 200)]),
      up(150, [], [t(1, 180, 200), t(2, 240, 200)]),
    ],
    expected: [],
  },
  {
    name: 'rotation > 15 deg mid-swipe then straightened -> rejected',
    inputs: [
      down(0, [t(1, 100, 200), t(2, 100, 260)]),
      move(50, [t(1, 118, 204), t(2, 98, 256)]), // ~21 deg rotation, sep ~56
      move(120, [t(1, 180, 200), t(2, 180, 260)]),
      up(160, [], [t(1, 180, 200), t(2, 180, 260)]),
    ],
    expected: [],
  },
  {
    name: 'vertical excursion then return to y=0 -> rejected',
    inputs: [
      down(0, [t(1, 100, 200), t(2, 100, 260)]),
      move(50, [t(1, 120, 224), t(2, 120, 284)]), // dy = 24 at dx = 20
      move(120, [t(1, 190, 200), t(2, 190, 260)]), // returns to y=0
      up(160, [], [t(1, 190, 200), t(2, 190, 260)]),
    ],
    expected: [],
  },
  {
    name: 'reversal after advancing (> 10 px pullback) even if resumed -> rejected',
    inputs: [
      down(0, [t(1, 100, 200), t(2, 100, 260)]),
      move(60, [t(1, 170, 200), t(2, 170, 260)]),
      move(100, [t(1, 159, 200), t(2, 159, 260)]), // -11 px pullback
      move(160, [t(1, 190, 200), t(2, 190, 260)]),
      up(200, [], [t(1, 190, 200), t(2, 190, 260)]),
    ],
    expected: [],
  },
  {
    name: 'initial right motion then full reversal left -> rejected',
    inputs: [
      down(0, [t(1, 200, 200), t(2, 200, 260)]),
      move(50, [t(1, 220, 200), t(2, 220, 260)]),
      move(150, [t(1, 110, 200), t(2, 110, 260)]),
      up(180, [], [t(1, 110, 200), t(2, 110, 260)]),
    ],
    expected: [],
  },
  // Lift validation: both lifts checked via changedTouches (review 47)
  {
    name: 'simultaneous lift reversal in changedTouches (100 -> 180 -> 150) -> rejected, then fresh swipe succeeds',
    inputs: [
      down(0, [t(1, 100, 200), t(2, 100, 260)]),
      move(80, [t(1, 180, 200), t(2, 180, 260)]),
      up(120, [], [t(1, 150, 200), t(2, 150, 260)]),
      ...rightSwipe(75, 0, 160, 200, 3, 4),
    ],
    expected: [-1],
  },
  {
    name: 'staggered last-lift jump in changedTouches (180 -> 230 only at release) -> rejected, then fresh swipe succeeds',
    inputs: [
      down(0, [t(1, 100, 200), t(2, 100, 260)]),
      move(80, [t(1, 180, 200), t(2, 180, 260)]),
      up(110, [t(1, 180, 200)], [t(2, 180, 260)]),
      up(140, [], [t(1, 230, 200)]),
      ...rightSwipe(75, 0, 160, 250, 3, 4),
    ],
    expected: [-1],
  },
  {
    name: 'first lift where lifted finger reverses in changedTouches (180 -> 150) -> rejected',
    inputs: [
      down(0, [t(1, 100, 200), t(2, 100, 260)]),
      move(80, [t(1, 180, 200), t(2, 180, 260)]),
      up(110, [t(1, 180, 200)], [t(2, 150, 260)]),
      up(130, [], [t(1, 180, 200)]),
    ],
    expected: [],
  },
  {
    name: 'first lift breaks separation between surviving and ending contacts (sep 60 -> 90) -> rejected',
    inputs: [
      down(0, [t(1, 100, 200), t(2, 100, 260)]),
      move(80, [t(1, 180, 200), t(2, 180, 260)]),
      up(110, [t(1, 180, 200)], [t(2, 180, 290)]),
      up(130, [], [t(1, 180, 200)]),
    ],
    expected: [],
  },
  {
    name: 'first lift rotates pair > 15 deg between surviving and ending contacts -> rejected',
    inputs: [
      down(0, [t(1, 100, 200), t(2, 100, 260)]),
      move(80, [t(1, 180, 200), t(2, 180, 260)]),
      up(110, [t(1, 190, 202)], [t(2, 170, 258)]), // ~19.6 deg rotation, sep ~59.5
      up(130, [], [t(1, 190, 202)]),
    ],
    expected: [],
  },
  {
    name: 'last lift with mismatched survivor identity in changedTouches -> rejected',
    inputs: [
      down(0, [t(1, 100, 200), t(2, 100, 260)]),
      move(80, [t(1, 180, 200), t(2, 180, 260)]),
      up(110, [t(1, 180, 200)], [t(2, 180, 260)]),
      up(140, [], [t(99, 180, 200)]),
    ],
    expected: [],
  },
  {
    name: 'incomplete touchend samples (empty changedTouches at simultaneous, first, or last lift) -> rejected',
    inputs: [
      down(0, [t(1, 100, 200), t(2, 100, 260)]),
      move(80, [t(1, 180, 200), t(2, 180, 260)]),
      up(110, [], []),
      down(200, [t(3, 100, 200), t(4, 100, 260)]),
      move(280, [t(3, 180, 200), t(4, 180, 260)]),
      up(300, [t(3, 180, 200)], []),
      up(320, [], [t(3, 180, 200)]),
      down(400, [t(5, 100, 200), t(6, 100, 260)]),
      move(480, [t(5, 180, 200), t(6, 180, 260)]),
      up(500, [t(5, 180, 200)], [t(6, 180, 260)]),
      up(520, [], []),
    ],
    expected: [],
  },
  {
    name: 'inconsistent first lift where surviving id equals lifted id -> rejected',
    inputs: [
      down(0, [t(1, 100, 200), t(2, 100, 260)]),
      move(80, [t(1, 180, 200), t(2, 180, 260)]),
      up(110, [t(1, 180, 200)], [t(1, 180, 200)]),
      up(130, [], [t(1, 180, 200)]),
    ],
    expected: [],
  },
  // Scroll then return
  {
    name: 'scroll event mid-swipe (even if view returns) -> permanently rejected',
    inputs: [
      down(0, [t(1, 100, 200), t(2, 100, 260)]),
      move(60, [t(1, 140, 200), t(2, 140, 260)]),
      scroll(),
      move(120, [t(1, 180, 200), t(2, 180, 260)]),
      up(160, [], [t(1, 180, 200), t(2, 180, 260)]),
    ],
    expected: [],
  },
  {
    name: 'scroll event while single finger down blocks second finger start',
    inputs: [
      down(0, [t(1, 100, 200)]),
      scroll(),
      down(20, [t(1, 100, 200), t(2, 100, 260)], [t(2, 100, 260)]),
      move(100, [t(1, 180, 200), t(2, 180, 260)]),
      up(140, [], [t(1, 180, 200), t(2, 180, 260)]),
    ],
    expected: [],
  },
  // Third, replacement, and partial-cancel fingers
  {
    name: 'third finger touches down and lifts -> permanently rejected',
    inputs: [
      down(0, [t(1, 100, 200), t(2, 100, 260)]),
      move(60, [t(1, 140, 200), t(2, 140, 260)]),
      down(80, [t(1, 140, 200), t(2, 140, 260), t(3, 140, 320)], [t(3, 140, 320)]),
      up(90, [t(1, 140, 200), t(2, 140, 260)], [t(3, 140, 320)]),
      move(140, [t(1, 190, 200), t(2, 190, 260)]),
      up(180, [], [t(1, 190, 200), t(2, 190, 260)]),
    ],
    expected: [],
  },
  {
    name: 'replacement finger after first lift -> rejected, then fresh swipe succeeds',
    inputs: [
      down(0, [t(1, 100, 200), t(2, 100, 260)]),
      move(100, [t(1, 180, 200), t(2, 180, 260)]),
      up(130, [t(1, 180, 200)], [t(2, 180, 260)]),
      down(140, [t(1, 180, 200), t(3, 180, 260)], [t(3, 180, 260)]),
      move(180, [t(1, 260, 200), t(3, 260, 260)]),
      up(200, [], [t(1, 260, 200), t(3, 260, 260)]),
      ...rightSwipe(75, 0, 160, 300, 4, 5),
    ],
    expected: [-1],
  },
  {
    name: 'partial cancel (finger 2 cancelled, 1 still down, 3 added and moved together) -> rejected, then fresh swipe succeeds',
    inputs: [
      down(0, [t(1, 100, 200), t(2, 100, 260)]),
      cancel([t(1, 100, 200)]),
      down(20, [t(1, 100, 200), t(3, 100, 260)], [t(3, 100, 260)]),
      move(100, [t(1, 180, 200), t(3, 180, 260)]),
      up(140, [], [t(1, 180, 200), t(3, 180, 260)]),
      ...rightSwipe(75, 0, 160, 250, 4, 5),
    ],
    expected: [-1],
  },
  {
    name: 'idle two-touch start with only one newly down contact (stale finger after reset) -> rejected, then fresh swipe succeeds',
    inputs: [
      down(0, [t(1, 100, 200), t(3, 100, 260)], [t(3, 100, 260)]),
      move(80, [t(1, 180, 200), t(3, 180, 260)]),
      up(120, [], [t(1, 180, 200), t(3, 180, 260)]),
      ...rightSwipe(-75, 0, 160, 220, 4, 5),
    ],
    expected: [1],
  },
  // Staggered lifts
  {
    name: 'clean staggered lift acts ONCE on last lift, not on first lift',
    inputs: [
      down(0, [t(1, 100, 200), t(2, 100, 260)]),
      move(80, [t(1, 140, 200), t(2, 140, 260)]),
      move(150, [t(1, 170, 200), t(2, 170, 260)]),
      up(170, [t(1, 172, 201)], [t(2, 172, 261)]),
      move(190, [t(1, 175, 202)]),
      up(210, [], [t(1, 175, 202)]),
    ],
    expected: [-1],
  },
  {
    name: 'staggered lift where second finger holds > 150 ms -> rejected',
    inputs: [
      down(0, [t(1, 100, 200), t(2, 100, 260)]),
      move(100, [t(1, 170, 200), t(2, 170, 260)]),
      up(120, [t(1, 170, 200)], [t(2, 170, 260)]),
      up(271, [], [t(1, 170, 200)]),
    ],
    expected: [],
  },
  {
    name: 'staggered lift where second finger drags 30 px before lifting -> rejected',
    inputs: [
      down(0, [t(1, 100, 200), t(2, 100, 260)]),
      move(100, [t(1, 170, 200), t(2, 170, 260)]),
      up(120, [t(1, 170, 200)], [t(2, 170, 260)]),
      move(150, [t(1, 200, 200)]),
      up(170, [], [t(1, 200, 200)]),
    ],
    expected: [],
  },
  {
    name: 'staggered lift where remaining finger reverses on first lift -> rejected',
    inputs: [
      down(0, [t(1, 100, 200), t(2, 100, 260)]),
      move(100, [t(1, 180, 200), t(2, 180, 260)]),
      up(120, [t(1, 165, 200)], [t(2, 180, 260)]), // -15 px reversal on first lift
      up(140, [], [t(1, 165, 200)]),
    ],
    expected: [],
  },
  {
    name: 'first lift before 60 px followed by single-finger drag past 60 px -> rejected (measure together until first lift)',
    inputs: [
      down(0, [t(1, 100, 200), t(2, 100, 260)]),
      move(80, [t(1, 150, 200), t(2, 150, 260)]),
      up(100, [t(1, 150, 200)], [t(2, 150, 260)]),
      move(130, [t(1, 190, 200)]),
      up(150, [], [t(1, 190, 200)]),
    ],
    expected: [],
  },
  // Cancellation
  {
    name: 'cancel mid-tracking discards without acting',
    inputs: [
      down(0, [t(1, 100, 200), t(2, 100, 260)]),
      move(100, [t(1, 180, 200), t(2, 180, 260)]),
      cancel([]),
      up(120, [], []),
    ],
    expected: [],
  },
  {
    name: 'cancel during staggered lifting discards without acting',
    inputs: [
      down(0, [t(1, 100, 200), t(2, 100, 260)]),
      move(100, [t(1, 180, 200), t(2, 180, 260)]),
      up(120, [t(1, 180, 200)], [t(2, 180, 260)]),
      cancel([]),
      up(140, [], []),
    ],
    expected: [],
  },
  // Reset after rejection and after cancellation
  {
    name: 'reset after rejected pinch/third-finger lets the next clean swipe succeed',
    inputs: [
      down(0, [t(1, 100, 200), t(2, 100, 260)]),
      down(20, [t(1, 100, 200), t(2, 100, 260), t(3, 100, 320)], [t(3, 100, 320)]),
      up(40, [t(1, 100, 200)], [t(2, 100, 260), t(3, 100, 320)]),
      up(60, [], [t(1, 100, 200)]),
      ...rightSwipe(-70, 0, 180, 300),
    ],
    expected: [1],
  },
  {
    name: 'reset after cancel lets the next clean swipe succeed',
    inputs: [
      down(0, [t(1, 100, 200), t(2, 100, 260)]),
      move(50, [t(1, 150, 200), t(2, 150, 260)]),
      cancel([]),
      ...rightSwipe(75, 0, 180, 200),
    ],
    expected: [-1],
  },
]

for (const row of PATH_TABLE) {
  test(`reducer: ${row.name}`, () => {
    const out = runPath(row.inputs)
    expect(out.actions).toEqual(row.expected)
    expect(out.state).toEqual(IDLE_SWIPE_STATE)
  })
}

test('reducer: staggered lift emits no action on first lift and exactly one action on last lift', () => {
  let state = IDLE_SWIPE_STATE
  const s1 = stepSwipeSequence(state, down(0, [t(1, 100, 200), t(2, 100, 260)]))
  state = s1.state
  expect(s1.action).toBeNull()
  const s2 = stepSwipeSequence(state, move(100, [t(1, 175, 200), t(2, 175, 260)]))
  state = s2.state
  expect(s2.action).toBeNull()
  const firstLift = stepSwipeSequence(state, up(120, [t(1, 175, 200)], [t(2, 175, 260)]))
  expect(firstLift.action, 'no action on first lift').toBeNull()
  expect(firstLift.state.phase).toBe('lifting')
  const lastLift = stepSwipeSequence(firstLift.state, up(150, [], [t(1, 175, 200)]))
  expect(lastLift.action, 'acts once on last lift').toBe(-1)
  expect(lastLift.state).toEqual(IDLE_SWIPE_STATE)
})

test('isAllowedSwipeTargetUrl: root and fragments allowed; query, credentials, non-root and other origins rejected', () => {
  const cases: ReadonlyArray<[unknown, string, boolean]> = [
    ['https://olcan.com/', 'https://olcan.com', true],
    ['https://olcan.com/#item', 'https://olcan.com', true],
    ['https://olcan.com/#', 'https://olcan.com', true],
    ['https://olcan.com/?', 'https://olcan.com', false],
    ['https://olcan.com/?shared=abc', 'https://olcan.com', false],
    ['https://olcan.com/?q=1#item', 'https://olcan.com', false],
    ['https://olcan.com/t/', 'https://olcan.com', false],
    ['https://user:pass@olcan.com/', 'https://olcan.com', false],
    ['https://user@olcan.com/#item', 'https://olcan.com', false],
    ['http://olcan.com/', 'http://olcan.com', false],
    ['https://mind.page/', 'https://mind.page', false],
    ['http://localhost:3100/', 'http://localhost:3100', true],
    ['http://localhost:3100/#frag', 'http://localhost:3100', true],
    ['http://localhost:3100/?a=1', 'http://localhost:3100', false],
    ['http://localhost:3100/', 'https://olcan.com', false],
    ['http://localhost:3000/', 'http://localhost:3000', false],
    [null, 'https://olcan.com', false],
    ['', 'https://olcan.com', false],
  ]
  for (const [url, origin, expected] of cases) {
    expect(isAllowedSwipeTargetUrl(url, origin), `${String(url)} @ ${origin}`).toBe(expected)
  }
})

test('pickAdjacentSwipeEntry: adjacent same-document root only, looks up entries() once, no unchecked fallback', () => {
  const makeNav = (entries: NavEntryLike[], currentIndex: number | null, currentKey?: string) => {
    let entriesCalls = 0
    const nav: NavigationLike = {
      currentEntry: currentIndex === null ? null : { index: currentIndex, key: currentKey ?? entries[currentIndex]?.key },
      entries: () => {
        entriesCalls++
        return entries
      },
      traverseTo: () => ({ committed: Promise.resolve(), finished: Promise.resolve() }),
    }
    return { nav, getEntriesCalls: () => entriesCalls }
  }

  const origin = 'https://olcan.com'
  const list: NavEntryLike[] = [
    { key: 'k0', index: 0, url: 'https://olcan.com/', sameDocument: false },
    { key: 'k1', index: 1, url: 'https://olcan.com/#a', sameDocument: true },
    { key: 'k2', index: 2, url: 'https://olcan.com/', sameDocument: true },
    { key: 'k3', index: 3, url: 'https://olcan.com/?q=1', sameDocument: true },
    { key: 'k4', index: 4, url: 'https://olcan.com/#b', sameDocument: true },
  ]

  // Valid back to sameDocument fragment root; entries() called once
  const backOk = makeNav(list, 2)
  expect(pickAdjacentSwipeEntry(backOk.nav, -1, origin)).toBe('k1')
  expect(backOk.getEntriesCalls()).toBe(1)

  // Invalid directions (-2, 0, 2) never even call entries()
  const badDir = makeNav(list, 2)
  expect(pickAdjacentSwipeEntry(badDir.nav, 0, origin)).toBeNull()
  expect(pickAdjacentSwipeEntry(badDir.nav, -2, origin)).toBeNull()
  expect(pickAdjacentSwipeEntry(badDir.nav, 2, origin)).toBeNull()
  expect(badDir.getEntriesCalls()).toBe(0)

  // Adjacent entry with sameDocument === false rejected (even at exact allowed root URL!)
  expect(pickAdjacentSwipeEntry(makeNav(list, 1).nav, -1, origin)).toBeNull()
  // Adjacent entry with query rejected
  expect(pickAdjacentSwipeEntry(makeNav(list, 2).nav, 1, origin)).toBeNull()
  // Out of bounds at start/end rejected
  expect(pickAdjacentSwipeEntry(makeNav(list, 0).nav, -1, origin)).toBeNull()
  expect(pickAdjacentSwipeEntry(makeNav(list, 4).nav, 1, origin)).toBeNull()
  // Missing API or invalid currentEntry or key mismatch rejected
  expect(pickAdjacentSwipeEntry(undefined, -1, origin)).toBeNull()
  expect(pickAdjacentSwipeEntry(makeNav(list, null).nav, -1, origin)).toBeNull()
  expect(pickAdjacentSwipeEntry(makeNav(list, 2, 'wrong-key').nav, -1, origin)).toBeNull()
})

test('controller: busy flag, committed/finished rejections, throws, composition, scroll/scale latch, zero per-move layout reads, and window isolation', async () => {
  type Handler = { fn: EventListener; opt?: AddEventListenerOptions }
  class FakeTarget {
    listeners = new Map<string, Handler[]>()
    addEventListener(type: string, fn: EventListener, opt?: AddEventListenerOptions) {
      const list = this.listeners.get(type) ?? []
      list.push({ fn, opt })
      this.listeners.set(type, list)
    }
    removeEventListener(type: string, fn: EventListener, opt?: AddEventListenerOptions) {
      const list = this.listeners.get(type) ?? []
      this.listeners.set(
        type,
        list.filter(h => !(h.fn === fn && !!h.opt?.capture === !!opt?.capture)),
      )
    }
    emit(type: string, ev: Record<string, unknown> = {}) {
      for (const h of [...(this.listeners.get(type) ?? [])]) h.fn(ev as unknown as Event)
    }
  }

  function makeEnv() {
    let clock = 1000
    let styleReads = 0
    let canSwipeFlag = true
    let token = 'owner\x00k1\x001\x000\x001\x000\x00https://olcan.com/'
    let selCollapsed = true
    let traverseMode: 'ok' | 'hold' | 'reject-both' | 'reject-finished' | 'throw' = 'ok'
    let releaseHeld: (() => void) | null = null
    const traversed: string[] = []
    let entriesCalls = 0
    const vv = Object.assign(new FakeTarget(), { scale: 1, offsetLeft: 0, offsetTop: 0 })
    const body = { scrollLeft: 0, scrollTop: 100 }
    const de = { scrollLeft: 0, scrollTop: 0 }

    const matchesSimple = (el: { tag: string; classes: Set<string>; attrs: Record<string, string> }, raw: string): boolean => {
      const s = raw.trim()
      if (!s || /\s|>|\+|~/.test(s) || s.includes(':not(')) return false
      let rest = s
      const tagM = /^[a-z]+/i.exec(rest)
      if (tagM) {
        if (el.tag !== tagM[0].toLowerCase()) return false
        rest = rest.slice(tagM[0].length)
      }
      while (rest) {
        if (rest.startsWith('.')) {
          const m = /^\.([a-z0-9_-]+)/i.exec(rest)
          if (!m || !el.classes.has(m[1])) return false
          rest = rest.slice(m[0].length)
        } else if (rest.startsWith('[')) {
          const m = /^\[([a-z0-9_-]+)(?:="([^"]*)")?\]/i.exec(rest)
          if (!m) return false
          if (!(m[1] in el.attrs)) return false
          if (m[2] !== undefined && el.attrs[m[1]] !== m[2]) return false
          rest = rest.slice(m[0].length)
        } else return false
      }
      return true
    }
    const makeEl = (
      opts: { inRoot?: boolean; tag?: string; classes?: string[]; attrs?: Record<string, string>; overflowX?: string; scrollWidth?: number; clientWidth?: number } = {},
    ) => {
      const el = Object.create(Element.prototype) as Record<string, unknown>
      const shape = { tag: (opts.tag ?? 'p').toLowerCase(), classes: new Set(opts.classes ?? []), attrs: opts.attrs ?? {} }
      el.isConnected = true
      el.parentElement = null
      el.scrollWidth = opts.scrollWidth ?? 390
      el.clientWidth = opts.clientWidth ?? 390
      el._overflowX = opts.overflowX ?? 'visible'
      el.closest = (sel: string) => (sel.split(',').some(part => matchesSimple(shape, part)) ? el : null)
      el._inRoot = opts.inRoot ?? true
      return el as unknown as HTMLElement
    }
    const contentEl = makeEl({ inRoot: true, tag: 'p' })
    const excludedEl = makeEl({ inRoot: true, tag: 'button' })
    const tagMarkEl = makeEl({ inRoot: true, tag: 'mark', classes: ['label'] })
    const plainMarkEl = makeEl({ inRoot: true, tag: 'mark' })
    const clickableEl = makeEl({ inRoot: true, tag: 'div', attrs: { _clickable: '' } })
    const depsSummaryEl = makeEl({ inRoot: true, tag: 'div', classes: ['deps-summary'] })
    const dependentsSummaryEl = makeEl({ inRoot: true, tag: 'div', classes: ['dependents-summary'] })
    const depsTitleEl = makeEl({ inRoot: true, tag: 'span', classes: ['deps-title'] })
    const dependentsTitleEl = makeEl({ inRoot: true, tag: 'span', classes: ['dependents-title'] })
    const tagLinkCodeEl = makeEl({ inRoot: true, tag: 'code', attrs: { 'data-tag-link': '#foo' } })
    const cmdLinkCodeEl = makeEl({ inRoot: true, tag: 'code', attrs: { 'data-command-link': '/help' } })
    const lcHeaderEl = makeEl({ inRoot: true, tag: 'div', classes: ['lc-header'] })
    const horizEl = makeEl({ inRoot: true, overflowX: 'auto', scrollWidth: 600, clientWidth: 390 })
    const root = { contains: (n: unknown) => !!(n as { _inRoot?: boolean })?._inRoot } as unknown as HTMLElement

    const nav: NavigationLike = {
      currentEntry: { key: 'k1', index: 1 },
      entries: () => {
        entriesCalls++
        return [
          { key: 'k0', index: 0, url: 'https://olcan.com/', sameDocument: true },
          { key: 'k1', index: 1, url: 'https://olcan.com/#cur', sameDocument: true },
          { key: 'k2', index: 2, url: 'https://olcan.com/#fwd', sameDocument: true },
        ]
      },
      traverseTo: (key: string) => {
        traversed.push(key)
        if (traverseMode === 'throw') throw new Error('boom')
        if (traverseMode === 'hold') {
          const p = new Promise<void>(r => { releaseHeld = r })
          return { committed: p, finished: p }
        }
        if (traverseMode === 'reject-both') {
          return { committed: Promise.reject(new Error('c-fail')), finished: Promise.reject(new Error('f-fail')) }
        }
        if (traverseMode === 'reject-finished') {
          return { committed: Promise.resolve(), finished: Promise.reject(new Error('f-fail')) }
        }
        return { committed: Promise.resolve(), finished: Promise.resolve() }
      },
    }

    const doc = Object.assign(new FakeTarget(), { visibilityState: 'visible', body, documentElement: de })
    const win = Object.assign(new FakeTarget(), {
      location: { origin: 'https://olcan.com' },
      navigation: nav,
      visualViewport: vv,
      scrollX: 0,
      scrollY: 0,
      getSelection: () => ({ isCollapsed: selCollapsed }),
      getComputedStyle: (el: { _overflowX?: string }) => {
        styleReads++
        return { overflowX: el._overflowX ?? 'visible' }
      },
    })
    const ctrl = createShellSwipeController({
      win: win as unknown as Window,
      doc: doc as unknown as Document,
      getContentRoot: () => root,
      canSwipe: () => canSwipeFlag,
      getEntryToken: () => token,
      now: () => clock,
    })

    const mkTouch = (id: number, x: number, y: number, target: unknown = contentEl) => ({ identifier: id, clientX: x, clientY: y, target })
    const swipeRight = (target1: unknown = contentEl, trusted = true, target2: unknown = target1) => {
      const a0 = mkTouch(1, 100, 200, target1), b0 = mkTouch(2, 100, 260, target2)
      win.emit('touchstart', { isTrusted: trusted, timeStamp: clock, touches: [a0], changedTouches: [a0] })
      clock += 10
      win.emit('touchstart', { isTrusted: trusted, timeStamp: clock, touches: [a0, b0], changedTouches: [b0] })
      clock += 50
      win.emit('touchmove', { isTrusted: trusted, timeStamp: clock, touches: [mkTouch(1, 140, 200, target1), mkTouch(2, 140, 260, target2)] })
      clock += 50
      const a2 = mkTouch(1, 180, 200, target1), b2 = mkTouch(2, 180, 260, target2)
      win.emit('touchmove', { isTrusted: trusted, timeStamp: clock, touches: [a2, b2] })
      clock += 20
      win.emit('touchend', { isTrusted: trusted, timeStamp: clock, touches: [], changedTouches: [a2, b2] })
    }

    return {
      win, doc, vv, body, ctrl, contentEl, excludedEl, tagMarkEl, plainMarkEl, clickableEl, depsSummaryEl, dependentsSummaryEl, depsTitleEl, dependentsTitleEl, tagLinkCodeEl, cmdLinkCodeEl, lcHeaderEl, horizEl, traversed,
      getClock: () => clock,
      getStyleReads: () => styleReads, resetStyleReads: () => { styleReads = 0 },
      getEntriesCalls: () => entriesCalls,
      advance: (ms: number) => { clock += ms },
      setCanSwipe: (v: boolean) => { canSwipeFlag = v },
      setToken: (v: string) => { token = v },
      setSelCollapsed: (v: boolean) => { selCollapsed = v },
      setMode: (m: typeof traverseMode) => { traverseMode = m },
      releaseHeld: () => releaseHeld?.(),
      mkTouch, swipeRight,
    }
  }

  // Provide minimal Element prototype in Node for `target instanceof Element`
  const hadElement = 'Element' in globalThis
  const prevElement = (globalThis as Record<string, unknown>).Element
  if (!hadElement) (globalThis as Record<string, unknown>).Element = class Element {}
  try {
    const a = makeEnv()
    const b = makeEnv()

    // Passive capture registration verified on all touch & scroll listeners
    for (const ev of ['touchstart', 'touchmove', 'touchend', 'touchcancel', 'scroll']) {
      const hs = a.win.listeners.get(ev) ?? []
      expect(hs.length, `${ev} registered once`).toBe(1)
      expect(hs[0].opt, `${ev} passive capture`).toEqual({ capture: true, passive: true })
    }

    // Ordinary one-finger scroll does ZERO getComputedStyle / layout reads
    const f1 = a.mkTouch(1, 100, 200)
    a.win.emit('touchstart', { isTrusted: true, timeStamp: a.getClock(), touches: [f1], changedTouches: [f1] })
    a.advance(20)
    a.win.emit('touchmove', { isTrusted: true, timeStamp: a.getClock(), touches: [a.mkTouch(1, 100, 230)] })
    a.advance(20)
    const f1End = a.mkTouch(1, 100, 260)
    a.win.emit('touchmove', { isTrusted: true, timeStamp: a.getClock(), touches: [f1End] })
    a.win.emit('touchend', { isTrusted: true, timeStamp: a.getClock(), touches: [], changedTouches: [f1End] })
    expect(a.getStyleReads(), 'one-finger move does zero layout reads').toBe(0)

    // Untrusted swipe ignored
    a.swipeRight(a.contentEl, false)
    expect(a.traversed).toEqual([])

    // Excluded real Item.svelte controls (either contact 1 or contact 2 vetoes), horizontally scrollable target, selection, zoom all rejected
    for (const bad of [a.excludedEl, a.tagMarkEl, a.plainMarkEl, a.clickableEl, a.depsSummaryEl, a.dependentsSummaryEl, a.depsTitleEl, a.dependentsTitleEl, a.tagLinkCodeEl, a.cmdLinkCodeEl, a.lcHeaderEl]) {
      a.swipeRight(bad, true, a.contentEl)
      a.swipeRight(a.contentEl, true, bad)
    }
    a.swipeRight(a.horizEl)
    a.setSelCollapsed(false)
    a.swipeRight(a.contentEl)
    a.setSelCollapsed(true)
    // Selection latch at first touch: selection present at finger 1 down, collapsed before finger 2 down
    // (as Sortable's choose calls getSelection().removeAllRanges()) still rejects the pair
    {
      const c1 = a.mkTouch(1, 100, 200, a.contentEl), c2 = a.mkTouch(2, 100, 260, a.contentEl)
      a.setSelCollapsed(false)
      a.win.emit('touchstart', { isTrusted: true, timeStamp: a.getClock(), touches: [c1], changedTouches: [c1] })
      a.advance(10)
      a.setSelCollapsed(true) // cleared before pair eligibility
      a.win.emit('touchstart', { isTrusted: true, timeStamp: a.getClock(), touches: [c1, c2], changedTouches: [c2] })
      a.advance(50)
      const m1 = a.mkTouch(1, 190, 200, a.contentEl), m2 = a.mkTouch(2, 190, 260, a.contentEl)
      a.win.emit('touchmove', { isTrusted: true, timeStamp: a.getClock(), touches: [m1, m2] })
      a.advance(20)
      a.win.emit('touchend', { isTrusted: true, timeStamp: a.getClock(), touches: [], changedTouches: [m1, m2] })
    }
    // Single finger down with selection then lifts -> latch cleared, fresh swipe succeeds later
    {
      const s1 = a.mkTouch(1, 100, 200, a.contentEl)
      a.setSelCollapsed(false)
      a.win.emit('touchstart', { isTrusted: true, timeStamp: a.getClock(), touches: [s1], changedTouches: [s1] })
      a.advance(20)
      a.win.emit('touchend', { isTrusted: true, timeStamp: a.getClock(), touches: [], changedTouches: [s1] })
      a.setSelCollapsed(true)
    }
    a.vv.scale = 1.5
    a.swipeRight(a.contentEl)
    a.vv.scale = 1
    expect(a.traversed).toEqual([])

    // Valid swipe does layout check ONLY at pair start (0 reads during touchmove), looks up entries once
    a.resetStyleReads()
    const sA = a.mkTouch(1, 100, 200), sB = a.mkTouch(2, 100, 260)
    a.win.emit('touchstart', { isTrusted: true, timeStamp: a.getClock(), touches: [sA, sB], changedTouches: [sA, sB] })
    const readsAtStart = a.getStyleReads()
    expect(readsAtStart).toBeGreaterThan(0)
    a.advance(40)
    a.win.emit('touchmove', { isTrusted: true, timeStamp: a.getClock(), touches: [a.mkTouch(1, 140, 200), a.mkTouch(2, 140, 260)] })
    a.advance(40)
    const eA = a.mkTouch(1, 180, 200), eB = a.mkTouch(2, 180, 260)
    a.win.emit('touchmove', { isTrusted: true, timeStamp: a.getClock(), touches: [eA, eB] })
    expect(a.getStyleReads(), 'zero layout reads per move').toBe(readsAtStart)
    a.advance(20)
    a.win.emit('touchend', { isTrusted: true, timeStamp: a.getClock(), touches: [], changedTouches: [eA, eB] })
    expect(a.traversed).toEqual(['k0'])
    expect(a.getEntriesCalls()).toBe(1)
    expect(b.traversed, 'separate window unaffected').toEqual([])
    await Promise.resolve()

    // Review 47 replay 1: both contacts move 100 -> 180 then end at 150 in changedTouches -> refused
    {
      const before = a.traversed.length
      const p1 = a.mkTouch(1, 100, 200), p2 = a.mkTouch(2, 100, 260)
      a.win.emit('touchstart', { isTrusted: true, timeStamp: a.getClock(), touches: [p1, p2], changedTouches: [p1, p2] })
      a.advance(60)
      a.win.emit('touchmove', { isTrusted: true, timeStamp: a.getClock(), touches: [a.mkTouch(1, 180, 200), a.mkTouch(2, 180, 260)] })
      a.advance(20)
      a.win.emit('touchend', { isTrusted: true, timeStamp: a.getClock(), touches: [], changedTouches: [a.mkTouch(1, 150, 200), a.mkTouch(2, 150, 260)] })
      expect(a.traversed.length, 'simultaneous lift reversal at 150 refused').toBe(before)
      a.swipeRight()
      expect(a.traversed.length, 'fresh swipe after lift reversal succeeds').toBe(before + 1)
      await Promise.resolve()
    }

    // Review 47 replay 2: staggered last finger moves 180 -> 230 only at release -> refused
    {
      const before = a.traversed.length
      const p1 = a.mkTouch(1, 100, 200), p2 = a.mkTouch(2, 100, 260)
      a.win.emit('touchstart', { isTrusted: true, timeStamp: a.getClock(), touches: [p1, p2], changedTouches: [p1, p2] })
      a.advance(60)
      a.win.emit('touchmove', { isTrusted: true, timeStamp: a.getClock(), touches: [a.mkTouch(1, 180, 200), a.mkTouch(2, 180, 260)] })
      a.advance(20)
      a.win.emit('touchend', { isTrusted: true, timeStamp: a.getClock(), touches: [a.mkTouch(1, 180, 200)], changedTouches: [a.mkTouch(2, 180, 260)] })
      a.advance(20)
      a.win.emit('touchend', { isTrusted: true, timeStamp: a.getClock(), touches: [], changedTouches: [a.mkTouch(1, 230, 200)] })
      expect(a.traversed.length, 'staggered last-lift jump 180 -> 230 refused').toBe(before)
      a.swipeRight()
      expect(a.traversed.length, 'fresh swipe after staggered lift jump succeeds').toBe(before + 1)
      await Promise.resolve()
    }

    // Review 47 timing replay: event timestamps span 810 ms while handlers run within 65 ms -> refused
    {
      const before = a.traversed.length
      const ts0 = a.getClock()
      const p1 = a.mkTouch(1, 100, 200), p2 = a.mkTouch(2, 100, 260)
      a.win.emit('touchstart', { isTrusted: true, timeStamp: ts0, touches: [p1, p2], changedTouches: [p1, p2] })
      a.advance(20)
      a.win.emit('touchmove', { isTrusted: true, timeStamp: ts0 + 300, touches: [a.mkTouch(1, 140, 200), a.mkTouch(2, 140, 260)] })
      a.advance(20)
      const q1 = a.mkTouch(1, 180, 200), q2 = a.mkTouch(2, 180, 260)
      a.win.emit('touchmove', { isTrusted: true, timeStamp: ts0 + 480, touches: [q1, q2] })
      a.advance(25) // handler clock elapsed = 65 ms, event timeStamp elapsed = 810 ms
      a.win.emit('touchend', { isTrusted: true, timeStamp: ts0 + 810, touches: [], changedTouches: [q1, q2] })
      expect(a.traversed.length, 'event timeStamp spanning 810 ms refused despite 65 ms handler time').toBe(before)
      a.advance(1000)
      a.swipeRight()
      expect(a.traversed.length, 'fresh swipe after slow timeStamp refusal succeeds').toBe(before + 1)
      await Promise.resolve()
    }

    // Review 47 partial cancel replay: cancel finger 2 with 1 still down, add 3, move 1+3 -> refused
    {
      const before = a.traversed.length
      const p1 = a.mkTouch(1, 100, 200), p2 = a.mkTouch(2, 100, 260), p3 = a.mkTouch(3, 100, 260)
      a.win.emit('touchstart', { isTrusted: true, timeStamp: a.getClock(), touches: [p1, p2], changedTouches: [p1, p2] })
      a.advance(20)
      a.win.emit('touchcancel', { isTrusted: true, timeStamp: a.getClock(), touches: [p1], changedTouches: [p2] })
      a.advance(20)
      a.win.emit('touchstart', { isTrusted: true, timeStamp: a.getClock(), touches: [p1, p3], changedTouches: [p3] })
      a.advance(60)
      const m1 = a.mkTouch(1, 180, 200), m3 = a.mkTouch(3, 180, 260)
      a.win.emit('touchmove', { isTrusted: true, timeStamp: a.getClock(), touches: [m1, m3] })
      a.advance(20)
      a.win.emit('touchend', { isTrusted: true, timeStamp: a.getClock(), touches: [], changedTouches: [m1, m3] })
      expect(a.traversed.length, 'partial cancel + replacement pair 1+3 refused').toBe(before)
      a.swipeRight()
      expect(a.traversed.length, 'fresh swipe after partial cancel succeeds').toBe(before + 1)
      await Promise.resolve()
    }

    // Idle two-touch start after reset (blur) where only finger 3 is newly down -> refused
    {
      const before = a.traversed.length
      const p1 = a.mkTouch(1, 100, 200), p3 = a.mkTouch(3, 100, 260)
      a.win.emit('touchstart', { isTrusted: true, timeStamp: a.getClock(), touches: [p1], changedTouches: [p1] })
      a.win.emit('blur')
      a.advance(20)
      a.win.emit('touchstart', { isTrusted: true, timeStamp: a.getClock(), touches: [p1, p3], changedTouches: [p3] })
      a.advance(60)
      const m1 = a.mkTouch(1, 180, 200), m3 = a.mkTouch(3, 180, 260)
      a.win.emit('touchmove', { isTrusted: true, timeStamp: a.getClock(), touches: [m1, m3] })
      a.advance(20)
      a.win.emit('touchend', { isTrusted: true, timeStamp: a.getClock(), touches: [], changedTouches: [m1, m3] })
      expect(a.traversed.length, 'stale contact surviving blur cannot pair with new finger').toBe(before)
      a.swipeRight()
      expect(a.traversed.length, 'fresh swipe after stale-finger refusal succeeds').toBe(before + 1)
      await Promise.resolve()
    }

    // Scroll then return to exact original offset with expired cooldown, completed 250 ms write, and still-valid gesture duration (< 500 ms) -> ONLY scroll latch rejects
    {
      const before = a.traversed.length
      const p1 = a.mkTouch(1, 100, 200), p2 = a.mkTouch(2, 100, 260)
      a.win.emit('touchstart', { isTrusted: true, timeStamp: a.getClock(), touches: [p1, p2], changedTouches: [p1, p2] })
      a.advance(20)
      a.body.scrollTop = 125
      a.win.emit('scroll', { timeStamp: a.getClock() })
      a.setCanSwipe(false) // simulate 250 ms historyUpdatePending armed by scroll
      a.body.scrollTop = 100
      a.advance(260) // +280 ms total (< 500 ms maxMs), +260 ms since scroll (> 150 ms cooldown, > 250 ms write)
      a.setCanSwipe(true) // 250 ms write completed before lift
      const m1 = a.mkTouch(1, 180, 200), m2 = a.mkTouch(2, 180, 260)
      a.win.emit('touchmove', { isTrusted: true, timeStamp: a.getClock(), touches: [m1, m2] })
      a.advance(20) // +300 ms total (< 500 ms)
      a.win.emit('touchend', { isTrusted: true, timeStamp: a.getClock(), touches: [], changedTouches: [m1, m2] })
      expect(a.traversed.length, 'scroll latch still rejects after write completes and cooldown expires inside 500 ms').toBe(before)
      a.advance(SWIPE.recentScrollMs + 10)
    }

    // Controlled-time outgoing scroll-position race (review 47): B moves 100 -> 1500 at t=0;
    // pair starts at +160 ms (> 150 ms cooldown) and lifts at +225 ms (< 250 ms write) -> refused;
    // write saves 1500 at +250 ms; fresh swipe at +260 ms dispatches with 1500 saved.
    {
      const r = makeEnv()
      let savedScrollB = 100
      r.body.scrollTop = 1500
      r.setCanSwipe(false) // route's 250 ms historyUpdatePending is true
      r.win.emit('scroll', { timeStamp: r.getClock() })
      r.advance(160) // > 150 ms recentScrollMs, < 250 ms historyUpdateTimer
      const p1 = r.mkTouch(1, 100, 200), p2 = r.mkTouch(2, 100, 260)
      r.win.emit('touchstart', { isTrusted: true, timeStamp: r.getClock(), touches: [p1, p2], changedTouches: [p1, p2] })
      r.advance(45)
      const m1 = r.mkTouch(1, 180, 200), m2 = r.mkTouch(2, 180, 260)
      r.win.emit('touchmove', { isTrusted: true, timeStamp: r.getClock(), touches: [m1, m2] })
      r.advance(20) // +225 ms
      r.win.emit('touchend', { isTrusted: true, timeStamp: r.getClock(), touches: [], changedTouches: [m1, m2] })
      expect(r.traversed, 'swipe refused at +225 ms while 250 ms historyUpdatePending is true').toEqual([])

      // +250 ms: outgoing scroll write commits 1500 before any swipe leaves Entry B
      r.advance(25)
      savedScrollB = r.body.scrollTop
      r.setCanSwipe(true)
      expect(savedScrollB).toBe(1500)

      // +260 ms: fresh swipe dispatches cleanly once historyUpdatePending clears
      r.advance(10)
      r.swipeRight(r.contentEl)
      expect(r.traversed, 'fresh swipe dispatches after 250 ms write commits 1500').toEqual(['k0'])
      await Promise.resolve()
      r.ctrl.destroy()
    }

    const c = makeEnv()

    // Entry token changing between start and release rejects
    {
      const p1 = c.mkTouch(1, 100, 200), p2 = c.mkTouch(2, 100, 260)
      c.win.emit('touchstart', { isTrusted: true, timeStamp: c.getClock(), touches: [p1, p2], changedTouches: [p1, p2] })
      c.advance(60)
      const m1 = c.mkTouch(1, 180, 200), m2 = c.mkTouch(2, 180, 260)
      c.win.emit('touchmove', { isTrusted: true, timeStamp: c.getClock(), touches: [m1, m2] })
      c.setToken('owner\x00k2\x002\x000\x002\x000\x00https://olcan.com/')
      c.advance(20)
      c.win.emit('touchend', { isTrusted: true, timeStamp: c.getClock(), touches: [], changedTouches: [m1, m2] })
      expect(c.traversed).toEqual([])
    }

    // Composition blocks swipe until compositionend
    c.win.emit('compositionstart')
    c.swipeRight()
    expect(c.traversed).toEqual([])
    c.win.emit('compositionend')

    // Busy flag suppresses repeat while held, releases when settled, handles rejections & throws cleanly
    c.setMode('hold')
    expect(c.ctrl.traverse(-1)).toBe(true)
    expect(c.ctrl.traverse(-1), 'blocked while busy').toBe(false)
    c.releaseHeld()
    await Promise.resolve()
    await Promise.resolve()

    c.setMode('reject-both')
    expect(c.ctrl.traverse(-1)).toBe(true)
    await new Promise(r => setTimeout(r, 0))
    c.setMode('reject-finished')
    expect(c.ctrl.traverse(1)).toBe(true)
    await new Promise(r => setTimeout(r, 0))
    c.setMode('throw')
    expect(c.ctrl.traverse(-1)).toBe(false)
    c.setMode('ok')
    expect(c.ctrl.traverse(-1), 'recovered after rejections and throw').toBe(true)
    await Promise.resolve()

    // Interruption (blur, visibilitychange hidden, pagehide) discards in-flight sequence
    for (const interrupt of [
      () => c.win.emit('blur'),
      () => { c.doc.visibilityState = 'hidden'; c.doc.emit('visibilitychange'); c.doc.visibilityState = 'visible' },
      () => c.win.emit('pagehide'),
    ]) {
      const before = c.traversed.length
      const p1 = c.mkTouch(1, 100, 200), p2 = c.mkTouch(2, 100, 260)
      c.win.emit('touchstart', { isTrusted: true, timeStamp: c.getClock(), touches: [p1, p2], changedTouches: [p1, p2] })
      c.advance(50)
      const m1 = c.mkTouch(1, 180, 200), m2 = c.mkTouch(2, 180, 260)
      c.win.emit('touchmove', { isTrusted: true, timeStamp: c.getClock(), touches: [m1, m2] })
      interrupt()
      c.advance(20)
      c.win.emit('touchend', { isTrusted: true, timeStamp: c.getClock(), touches: [], changedTouches: [m1, m2] })
      expect(c.traversed.length).toBe(before)
    }
    c.ctrl.destroy()
    for (const hs of c.win.listeners.values()) expect(hs).toEqual([])
    for (const hs of c.doc.listeners.values()) expect(hs).toEqual([])
    for (const hs of c.vv.listeners.values()) expect(hs).toEqual([])

    // destroy() removes every listener
    a.ctrl.destroy()
    b.ctrl.destroy()
    for (const hs of a.win.listeners.values()) expect(hs).toEqual([])
    for (const hs of a.doc.listeners.values()) expect(hs).toEqual([])
    for (const hs of a.vv.listeners.values()) expect(hs).toEqual([])
  } finally {
    if (!hadElement) delete (globalThis as Record<string, unknown>).Element
    else (globalThis as Record<string, unknown>).Element = prevElement
  }
})

test('reducer reasons: pure reason codes for split lists, motion (rotation vs separation), timing, lift straight to idle, and zero-move lift', () => {
  const stepReasons = (inputs: readonly SwipeInput[]) => {
    let state: SwipeState = IDLE_SWIPE_STATE
    const actions: SwipeDirection[] = []
    const reasons: (SwipeReason | null)[] = []
    for (const input of inputs) {
      const step = stepSwipeSequence(state, input)
      state = step.state
      if (step.action !== null) actions.push(step.action)
      if (step.reason !== null) reasons.push(step.reason)
    }
    return { state, actions, reasons }
  }

  // Review 51 Body [e] split lists
  // 1/1 -> 2/1 at equal times, then 1/1 -> 0/1 -> Back (-1), zero refusals
  expect(
    stepReasons([
      down(100, [t(1, 100, 200)], [t(1, 100, 200)]),
      down(100, [t(1, 100, 200), t(2, 100, 260)], [t(2, 100, 260)]),
      move(200, [t(1, 180, 200), t(2, 180, 260)]),
      up(210, [t(1, 180, 200)], [t(2, 180, 260)]),
      up(210, [], [t(1, 180, 200)]),
    ]),
  ).toEqual({ state: IDLE_SWIPE_STATE, actions: [-1], reasons: [] })

  // 2/1 -> 2/1 fails malformed list before target checks (even if eligible=false)
  expect(
    stepReasons([
      down(100, [t(1, 100, 200), t(2, 100, 260)], [t(1, 100, 200)], false),
      down(100, [t(1, 100, 200), t(2, 100, 260)], [t(2, 100, 260)], false),
      up(200, [], [t(1, 180, 200)]),
    ]).reasons[0],
  ).toBe('bad_list')

  // 2/2 -> 2/2 begins tracking then rejects second start with extra_start
  expect(
    stepReasons([
      down(100, [t(1, 100, 200), t(2, 100, 260)], [t(1, 100, 200), t(2, 100, 260)]),
      down(100, [t(1, 100, 200), t(2, 100, 260)], [t(1, 100, 200), t(2, 100, 260)]),
      up(200, [], [t(1, 180, 200), t(2, 180, 260)]),
    ]).reasons,
  ).toEqual(['extra_start'])

  // 0/1 -> 0/1: first lift goes straight to idle with bad_end
  {
    let st = stepSwipeSequence(IDLE_SWIPE_STATE, down(0, [t(1, 100, 200), t(2, 100, 260)])).state
    st = stepSwipeSequence(st, move(80, [t(1, 180, 200), t(2, 180, 260)])).state
    const lift1 = stepSwipeSequence(st, up(100, [], [t(1, 180, 200)]))
    expect(lift1).toEqual({ state: IDLE_SWIPE_STATE, action: null, reason: 'bad_end' })
  }

  // Review 51 rotation replay: 60 px vertical sep, both travel 180 px right in 210 ms,
  // temporary 17 px lead rotates 15.8 deg (> 15 deg) -> 'rot' (distinct from 'sep'!)
  expect(
    stepReasons([
      down(0, [t(1, 100, 200), t(2, 100, 260)]),
      move(100, [t(1, 197, 200), t(2, 180, 260)]), // 17 px lead -> atan2(60, -17) vs 90 deg = 15.82 deg, sep 62.36 (delta 2.36 <= 15)
      move(180, [t(1, 280, 200), t(2, 280, 260)]),
      up(210, [], [t(1, 280, 200), t(2, 280, 260)]),
    ]),
  ).toEqual({ state: IDLE_SWIPE_STATE, actions: [], reasons: ['rot'] })

  // 16 px lead in same setup rotates 14.93 deg (< 15 deg) -> succeeds
  expect(
    stepReasons([
      down(0, [t(1, 100, 200), t(2, 100, 260)]),
      move(100, [t(1, 196, 200), t(2, 180, 260)]),
      move(180, [t(1, 280, 200), t(2, 280, 260)]),
      up(210, [], [t(1, 280, 200), t(2, 280, 260)]),
    ]),
  ).toEqual({ state: IDLE_SWIPE_STATE, actions: [-1], reasons: [] })

  // Separation change (pinch without rotation) -> 'sep'
  expect(
    stepReasons([
      down(0, [t(1, 100, 200), t(2, 100, 260)]),
      move(60, [t(1, 120, 212), t(2, 120, 248)]),
      up(100, [], [t(1, 180, 200), t(2, 180, 260)]),
    ]).reasons,
  ).toEqual(['sep'])

  // Distinct motion, timing, and lift reasons
  expect(stepReasons([down(0, [t(1, 100, 200), t(2, 100, 205)]), up(50, [], [t(1, 180, 200), t(2, 180, 205)])]).reasons).toEqual(['sep_min'])
  expect(stepReasons([down(0, [t(1, 100, 200)]), move(20, [t(1, 115, 200)]), up(30, [], [t(1, 115, 200)])]).reasons).toEqual(['pre_move'])
  expect(stepReasons([down(0, [t(1, 100, 200)]), down(160, [t(1, 100, 200), t(2, 100, 260)], [t(2, 100, 260)]), up(200, [], [t(1, 180, 200), t(2, 180, 260)])]).reasons).toEqual(['pair_gap'])
  expect(stepReasons([down(100, [t(1, 100, 200), t(2, 100, 260)]), move(90, [t(1, 150, 200), t(2, 150, 260)]), up(120, [], [t(1, 180, 200), t(2, 180, 260)])]).reasons).toEqual(['bad_time'])
  expect(stepReasons([down(0, [t(1, 100, 200), t(2, 100, 260)]), move(501, [t(1, 180, 200), t(2, 180, 260)]), up(520, [], [t(1, 180, 200), t(2, 180, 260)])]).reasons).toEqual(['max_ms'])
  expect(stepReasons([down(0, [t(1, 100, 200), t(2, 160, 200)]), move(40, [t(1, 88, 200), t(2, 172, 200)]), up(80, [], [t(1, 180, 200), t(2, 240, 200)])]).reasons).toEqual(['sep'])
  expect(stepReasons([down(0, [t(1, 100, 200), t(2, 100, 300)]), move(40, [t(1, 110, 200), t(2, 90, 300)]), up(80, [], [t(1, 180, 200), t(2, 180, 300)])]).reasons).toEqual(['opp'])
  expect(stepReasons([down(0, [t(1, 100, 200), t(2, 100, 260)]), move(40, [t(1, 120, 224), t(2, 120, 284)]), up(80, [], [t(1, 180, 200), t(2, 180, 260)])]).reasons).toEqual(['vert'])
  expect(stepReasons([down(0, [t(1, 100, 200), t(2, 100, 260)]), move(50, [t(1, 170, 200), t(2, 170, 260)]), move(80, [t(1, 159, 200), t(2, 159, 260)]), up(100, [], [t(1, 180, 200), t(2, 180, 260)])]).reasons).toEqual(['rev'])
  expect(stepReasons([down(0, [t(1, 100, 200), t(2, 100, 260)]), move(60, [t(1, 150, 200), t(2, 150, 260)]), up(80, [], [t(1, 150, 200), t(2, 150, 260)])]).reasons).toEqual(['short'])
  // Reaches >= 60 px after (70, 22) and small 9 px pullback to (61, 20): passes stepContact, fails 3:1 ratio at lift
  expect(stepReasons([down(0, [t(1, 100, 200), t(2, 100, 260)]), move(50, [t(1, 170, 222), t(2, 170, 282)]), up(90, [], [t(1, 161, 220), t(2, 161, 280)])]).reasons).toEqual(['ratio'])
  // Staggered lift timing and drift (straight to idle)
  expect(stepReasons([down(0, [t(1, 100, 200), t(2, 100, 260)]), move(80, [t(1, 180, 200), t(2, 180, 260)]), up(100, [t(1, 180, 200)], [t(2, 180, 260)]), up(260, [], [t(1, 180, 200)])]).reasons).toEqual(['stagger_ms'])
  expect(stepReasons([down(0, [t(1, 100, 200), t(2, 100, 260)]), move(80, [t(1, 180, 200), t(2, 180, 260)]), up(100, [t(1, 180, 200)], [t(2, 180, 260)]), up(120, [], [t(1, 210, 200)])]).reasons).toEqual(['lift_drift'])
  expect(stepReasons([down(0, [t(1, 100, 200), t(2, 100, 260)]), down(20, [t(1, 100, 200), t(2, 100, 260), t(3, 100, 320)], [t(3, 100, 320)]), up(50, [], [t(1, 100, 200), t(2, 100, 260), t(3, 100, 320)])]).reasons).toEqual(['third'])
  expect(stepReasons([down(0, [t(1, 100, 200), t(2, 100, 260)], [t(1, 100, 200), t(2, 100, 260)], false), up(50, [], [t(1, 180, 200), t(2, 180, 260)])]).reasons).toEqual(['ineligible'])
  // Round 48 backfill: zero-move swipe (100 -> 180 on lift alone) qualifies
  expect(stepReasons([down(0, [t(1, 100, 200), t(2, 100, 260)]), up(100, [], [t(1, 180, 200), t(2, 180, 260)])])).toEqual({ state: IDLE_SWIPE_STATE, actions: [-1], reasons: [] })
})

type DiagHandler = { fn: EventListener; opt?: AddEventListenerOptions }
class DiagFakeTarget {
  listeners = new Map<string, DiagHandler[]>()
  addEventListener(type: string, fn: EventListener, opt?: AddEventListenerOptions) {
    const list = this.listeners.get(type) ?? []
    list.push({ fn, opt })
    this.listeners.set(type, list)
  }
  removeEventListener(type: string, fn: EventListener, opt?: AddEventListenerOptions) {
    const list = this.listeners.get(type) ?? []
    this.listeners.set(type, list.filter(h => !(h.fn === fn && !!h.opt?.capture === !!opt?.capture)))
  }
  emit(type: string, ev: Record<string, unknown> = {}) {
    for (const h of [...(this.listeners.get(type) ?? [])]) h.fn(ev as unknown as Event)
  }
}
async function withFakeElement(fn: () => void | Promise<void>) {
  const hadElement = 'Element' in globalThis
  const prevElement = (globalThis as Record<string, unknown>).Element
  if (!hadElement) (globalThis as Record<string, unknown>).Element = class FakeElement {}
  try {
    await fn()
  } finally {
    if (!hadElement) delete (globalThis as Record<string, unknown>).Element
    else (globalThis as Record<string, unknown>).Element = prevElement
  }
}
type DiagTimerEntry = { id: number; at: number; fn: () => void; cleared: boolean }
function makeDiagEnv(opts: {
  layout?: SwipeLayout
  withDiag?: boolean
  wallClock?: number
  throwingSink?: boolean
  throwingTimer?: boolean
  delayTimers?: boolean
  onEntries?: (setWall: (v: number) => void) => void
  onSink?: (line: string, count: number, setWall: (v: number) => void) => void
  navMode?: 'both' | 'back-only' | 'none' | 'missing'
  navEntries?: readonly NavEntryLike[]
  curEntry?: NavEntryLike | null
  throwingEntries?: boolean
  advanceCurrentEntry?: boolean
  cue?: SwipeCueView
  onReveal?: () => void
  onCommit?: () => void
  useRouteRefusal?: boolean
} = {}) {
  let clock = 10_000
  let wallClock = opts.wallClock ?? SWIPE_DIAG_EXPIRY_MS - 3_600_000
  let styleReads = 0
  let entriesCalls = 0
  let routeRefusalCalls = 0
  let tokenReads = 0
  let routeWhy: RouteSwipeRefusal | null = null
  let canSwipeFlag = true
  let token = 'owner\x00k1\x001\x000\x001\x000\x00https://olcan.com/'
  let selCollapsed = true
  let traverseMode: 'ok' | 'same' | 'hold' | 'reject' | 'no-promise' | 'throw' = 'ok'
  let releaseHeld: (() => void) | null = null
  let nextTimerId = 1
  const timers: DiagTimerEntry[] = []
  const lines: string[] = []
  const traversed: string[] = []
  const setWall = (v: number) => { wallClock = v }
  const vv = Object.assign(new DiagFakeTarget(), { scale: 1, offsetLeft: 0, offsetTop: 0 })
  const body = { scrollLeft: 0, scrollTop: 100 }
  const de = { scrollLeft: 0, scrollTop: 0 }

  const makeEl = (cfg: { inRoot?: boolean; ctrl?: boolean; hscroll?: boolean } = {}) => {
    const el = Object.create(Element.prototype) as Record<string, unknown>
    el.isConnected = true
    el.parentElement = null
    el.scrollWidth = cfg.hscroll ? 600 : 390
    el.clientWidth = 390
    el._overflowX = cfg.hscroll ? 'auto' : 'visible'
    el.closest = () => (cfg.ctrl ? el : null)
    el._inRoot = cfg.inRoot ?? true
    return el as unknown as HTMLElement
  }
  const elA = makeEl({ inRoot: true })
  const elB = makeEl({ inRoot: true })
  const elOut = makeEl({ inRoot: false })
  const elCtrl = makeEl({ inRoot: true, ctrl: true })
  const elHScroll = makeEl({ inRoot: true, hscroll: true })
  const root = { contains: (n: unknown) => !!(n as { _inRoot?: boolean })?._inRoot } as unknown as HTMLElement

  const navMode = opts.navMode ?? 'both'
  const navEntries: readonly NavEntryLike[] =
    opts.navEntries ??
    (navMode === 'both'
      ? [
          { key: 'k0', index: 0, url: 'https://olcan.com/', sameDocument: true },
          { key: 'k1', index: 1, url: 'https://olcan.com/#cur', sameDocument: true },
          { key: 'k2', index: 2, url: 'https://olcan.com/#fwd', sameDocument: true },
        ]
      : navMode === 'back-only'
        ? [
            { key: 'k0', index: 0, url: 'https://olcan.com/', sameDocument: true },
            { key: 'k1', index: 1, url: 'https://olcan.com/#cur', sameDocument: true },
            { key: 'k2', index: 2, url: 'https://olcan.com/#fwd', sameDocument: false },
          ]
        : [{ key: 'k1', index: 0, url: 'https://olcan.com/#cur', sameDocument: true }])
  let curEntry: NavEntryLike | null =
    'curEntry' in opts ? (opts.curEntry ?? null) : { key: 'k1', index: navMode === 'none' ? 0 : 1 }
  const nav: NavigationLike | undefined =
    navMode === 'missing'
      ? undefined
      : {
          get currentEntry() { return curEntry },
          entries: () => {
            entriesCalls++
            opts.onEntries?.(setWall)
            if (opts.throwingEntries) throw new Error('entries-boom')
            return navEntries
          },
          traverseTo: (key: string) => {
            traversed.push(key)
            if (traverseMode === 'throw') throw new Error('secret-exception-detail')
            if (traverseMode === 'no-promise') return undefined
            if (traverseMode === 'reject') return { committed: Promise.reject(new Error('c-err')), finished: Promise.reject(new Error('f-err')) }
            if (traverseMode === 'hold') {
              const p = new Promise<void>(r => { releaseHeld = () => { token = `owner\x00${key}\x000\x000\x000\x000\x00https://olcan.com/`; r() } })
              return { committed: p, finished: p }
            }
            if (traverseMode === 'ok') {
              token = `owner\x00${key}\x000\x000\x000\x000\x00https://olcan.com/`
              if (opts.advanceCurrentEntry) {
                const hit = navEntries.find(it => it?.key === key)
                if (hit) curEntry = hit
              }
            }
            return { committed: Promise.resolve(), finished: Promise.resolve() }
          },
        }

  const doc = Object.assign(new DiagFakeTarget(), { visibilityState: 'visible', body, documentElement: de })
  const win = Object.assign(new DiagFakeTarget(), {
    location: { origin: 'https://olcan.com' },
    visualViewport: vv,
    navigation: nav,
    scrollX: 0,
    scrollY: 0,
    getSelection: () => ({ isCollapsed: selCollapsed }),
    getComputedStyle: (el: { _overflowX?: string }) => { styleReads++; return { overflowX: el._overflowX ?? 'visible' } },
    setTimeout: (fn: () => void, ms: number) => {
      if (opts.throwingTimer) throw new Error('timer-boom')
      const entry: DiagTimerEntry = { id: nextTimerId++, at: clock + ms, fn, cleared: false }
      timers.push(entry)
      return entry.id
    },
    clearTimeout: (id: number) => { const f = timers.find(tm => tm.id === id); if (f) f.cleared = true },
  })

  const sink = (line: string) => {
    lines.push(line)
    opts.onSink?.(line, lines.length, setWall)
    if (opts.throwingSink) throw new Error('sink-failed-secret')
  }
  const observer = opts.withDiag === false ? null : createShellSwipeDiag({
    win: win as unknown as Window,
    layout: opts.layout ?? 'body',
    sink,
    now: () => clock,
    wallNow: () => wallClock,
  })
  const readRouteRefusal = (): RouteSwipeRefusal | null => {
    routeRefusalCalls++
    return routeWhy
  }
  const ctrl = createShellSwipeController({
    win: win as unknown as Window,
    doc: doc as unknown as Document,
    getContentRoot: () => root,
    canSwipe: opts.useRouteRefusal === false ? () => canSwipeFlag : () => readRouteRefusal() === null,
    getRouteRefusal: opts.useRouteRefusal === false ? undefined : readRouteRefusal,
    getEntryToken: () => { tokenReads++; return token },
    now: () => clock,
    observer,
    cue: opts.cue,
    onReveal: opts.onReveal,
    onCommit: opts.onCommit,
  })
  const mkTouch = (id: number, x: number, y: number, target: HTMLElement = elA) => ({ identifier: id, clientX: x, clientY: y, target })
  const fireTimers = () => {
    for (const tm of [...timers]) {
      if (!tm.cleared && tm.at <= clock) { tm.cleared = true; tm.fn() }
    }
  }
  const advance = (ms: number) => {
    clock += ms
    if (!opts.delayTimers) fireTimers()
  }
  const flush = async () => { for (let i = 0; i < 6; i++) await Promise.resolve() }
  const swipe = (dx: number, dy = 0, cfg: { x0?: number; y0?: number; target0?: HTMLElement; target1?: HTMLElement; dt?: number } = {}) => {
    const x0 = cfg.x0 ?? 100, y0 = cfg.y0 ?? 200, dt = cfg.dt ?? 100
    const t0 = cfg.target0 ?? elA, t1 = cfg.target1 ?? t0
    const s1 = mkTouch(1, x0, y0, t0), s2 = mkTouch(2, x0, y0 + 60, t1)
    win.emit('touchstart', { isTrusted: true, timeStamp: clock, touches: [s1, s2], changedTouches: [s1, s2] })
    advance(Math.round(dt / 2))
    win.emit('touchmove', { isTrusted: true, timeStamp: clock, touches: [mkTouch(1, x0 + dx / 2, y0 + dy / 2, t0), mkTouch(2, x0 + dx / 2, y0 + 60 + dy / 2, t1)] })
    advance(dt - Math.round(dt / 2))
    const e1 = mkTouch(1, x0 + dx, y0 + dy, t0), e2 = mkTouch(2, x0 + dx, y0 + 60 + dy, t1)
    win.emit('touchend', { isTrusted: true, timeStamp: clock, touches: [], changedTouches: [e1, e2] })
  }
  return {
    ctrl, observer, win, doc, vv, body, lines, traversed, timers, elA, elB, elOut, elCtrl, elHScroll, mkTouch, advance, fireTimers, flush, swipe,
    getClock: () => clock,
    setWall,
    setRouteWhy: (r: RouteSwipeRefusal | null) => { routeWhy = r },
    setCanSwipe: (v: boolean) => { canSwipeFlag = v },
    setToken: (v: string) => { token = v },
    setSelCollapsed: (v: boolean) => { selCollapsed = v },
    setTraverseMode: (m: typeof traverseMode) => { traverseMode = m },
    releaseHeld: () => { releaseHeld?.(); releaseHeld = null },
    getStyleReads: () => styleReads,
    resetStyleReads: () => { styleReads = 0 },
    getEntriesCalls: () => entriesCalls,
    resetEntriesCalls: () => { entriesCalls = 0 },
    getRouteRefusalCalls: () => routeRefusalCalls,
    resetRouteRefusalCalls: () => { routeRefusalCalls = 0 },
    getTokenReads: () => tokenReads,
    resetTokenReads: () => { tokenReads = 0 },
  }
}

test('diagnostic observer: armed line, split lists, every first refusal, missing ends, caps, expiry, throwing sink, coordinate privacy, and unchanged counts', async () => {
  await withFakeElement(async () => {
    // 1. Armed lines: layout + nav + same-document neighbors, single entries() call at setup
    {
      const eBody = makeDiagEnv({ layout: 'body', navMode: 'both' })
      expect(eBody.lines).toEqual(['swipe1 arm lay=body nav=1 b=1 f=1'])
      expect(eBody.getEntriesCalls()).toBe(1)
      eBody.ctrl.destroy()

      const ePage = makeDiagEnv({ layout: 'page', navMode: 'back-only' })
      expect(ePage.lines).toEqual(['swipe1 arm lay=page nav=1 b=1 f=0'])
      ePage.ctrl.destroy()

      const eMissing = makeDiagEnv({ layout: 'body', navMode: 'missing' })
      expect(eMissing.lines).toEqual(['swipe1 arm lay=body nav=0 b=0 f=0'])
      expect(eMissing.getEntriesCalls()).toBe(0)
      eMissing.ctrl.destroy()
      expect(probeSwipeCapabilities(undefined, 'https://olcan.com')).toEqual({ nav: false, back: false, fwd: false })
    }

    // 2. Split lists (1/1->2/1 equal times, 2/1->2/1, 2/2->2/2, 0/1->0/1) & same-target bit
    {
      const e = makeDiagEnv()
      // 1/1 -> 2/1 equal times on distinct targets -> st=0 ss=1/1,2/1 es=1/1,0/1 why=trav_fin
      const ts0 = e.getClock()
      const a1 = e.mkTouch(1, 100, 200, e.elA), b1 = e.mkTouch(2, 100, 260, e.elB)
      e.win.emit('touchstart', { isTrusted: true, timeStamp: ts0, touches: [a1], changedTouches: [a1] })
      e.win.emit('touchstart', { isTrusted: true, timeStamp: ts0, touches: [a1, b1], changedTouches: [b1] })
      e.advance(60)
      const a2 = e.mkTouch(1, 190, 200, e.elA), b2 = e.mkTouch(2, 190, 260, e.elB)
      e.win.emit('touchmove', { isTrusted: true, timeStamp: e.getClock(), touches: [a2, b2] })
      e.advance(20)
      e.win.emit('touchend', { isTrusted: true, timeStamp: e.getClock(), touches: [a2], changedTouches: [b2] })
      e.win.emit('touchend', { isTrusted: true, timeStamp: e.getClock(), touches: [], changedTouches: [a2] })
      await e.flush()
      expect(e.lines[1]).toBe('swipe1 pair ph=trav why=trav_fin dir=b st=0 ss=1/1,2/1 es=1/1,0/1 m=1 c=0 sc=0 vp=0 et=<150 at=<150 tr=90,0;90,0')

      // 2/1 -> 2/1 fails before target checks -> zero style reads, why=bad_list
      e.advance(1100)
      e.resetStyleReads()
      const p1 = e.mkTouch(3, 100, 200, e.elA), p2 = e.mkTouch(4, 100, 260, e.elA)
      e.win.emit('touchstart', { isTrusted: true, timeStamp: e.getClock(), touches: [p1, p2], changedTouches: [p1] })
      e.win.emit('touchstart', { isTrusted: true, timeStamp: e.getClock(), touches: [p1, p2], changedTouches: [p2] })
      e.advance(40)
      e.win.emit('touchend', { isTrusted: true, timeStamp: e.getClock(), touches: [], changedTouches: [p1] })
      expect(e.getStyleReads()).toBe(0)
      expect(e.lines[2]).toContain('ph=idle why=bad_list dir=- st=1 ss=2/1,2/1 es=0/1')

      // 2/2 -> 2/2 begins tracking then rejects duplicate start with extra_start
      e.advance(1100)
      const q1 = e.mkTouch(5, 100, 200, e.elA), q2 = e.mkTouch(6, 100, 260, e.elA)
      e.win.emit('touchstart', { isTrusted: true, timeStamp: e.getClock(), touches: [q1, q2], changedTouches: [q1, q2] })
      e.win.emit('touchstart', { isTrusted: true, timeStamp: e.getClock(), touches: [q1, q2], changedTouches: [q1, q2] })
      e.win.emit('touchend', { isTrusted: true, timeStamp: e.getClock(), touches: [], changedTouches: [q1, q2] })
      expect(e.lines[3]).toContain('ph=trk why=extra_start dir=- st=1 ss=2/2,2/2 es=0/2')

      // 0/1 -> 0/1 as pair 4: first lift goes straight to idle with bad_end, closing pair 4 and the trial (te=5);
      // the second 0/1 lift arrives after close and is ignored.
      e.advance(1100)
      const r1 = e.mkTouch(7, 100, 200, e.elA), r2 = e.mkTouch(8, 100, 260, e.elA)
      e.win.emit('touchstart', { isTrusted: true, timeStamp: e.getClock(), touches: [r1, r2], changedTouches: [r1, r2] })
      e.advance(60)
      const r1m = e.mkTouch(7, 190, 200, e.elA), r2m = e.mkTouch(8, 190, 260, e.elA)
      e.win.emit('touchmove', { isTrusted: true, timeStamp: e.getClock(), touches: [r1m, r2m] })
      e.advance(20)
      e.win.emit('touchend', { isTrusted: true, timeStamp: e.getClock(), touches: [], changedTouches: [r1m] })
      e.win.emit('touchend', { isTrusted: true, timeStamp: e.getClock(), touches: [], changedTouches: [r2m] })
      expect(e.lines[4]).toContain('ph=trk why=bad_end dir=b st=1 ss=2/2 es=0/1 m=1')
      expect(e.lines[5]).toBe('swipe1 close why=cap ts=7 te=5 p=4 rec=4 sup=0')
      e.ctrl.destroy()

      // 0/1 -> 0/1 while trial stays open (pair 1): second idle lift IS counted in te without starting a second pair
      const eIdle = makeDiagEnv()
      const u1 = eIdle.mkTouch(1, 100, 200, eIdle.elA), u2 = eIdle.mkTouch(2, 100, 260, eIdle.elA)
      eIdle.win.emit('touchstart', { isTrusted: true, timeStamp: eIdle.getClock(), touches: [u1, u2], changedTouches: [u1, u2] })
      eIdle.advance(60)
      const u1m = eIdle.mkTouch(1, 190, 200, eIdle.elA), u2m = eIdle.mkTouch(2, 190, 260, eIdle.elA)
      eIdle.win.emit('touchmove', { isTrusted: true, timeStamp: eIdle.getClock(), touches: [u1m, u2m] })
      eIdle.advance(20)
      eIdle.win.emit('touchend', { isTrusted: true, timeStamp: eIdle.getClock(), touches: [], changedTouches: [u1m] })
      eIdle.win.emit('touchend', { isTrusted: true, timeStamp: eIdle.getClock(), touches: [], changedTouches: [u2m] })
      eIdle.ctrl.destroy()
      expect(eIdle.lines[1]).toContain('ph=trk why=bad_end dir=b st=1 ss=2/2 es=0/1 m=1')
      expect(eIdle.lines[2]).toBe('swipe1 close why=end ts=1 te=2 p=1 rec=1 sup=0')

      // Phone replays & selection latch (review 61):
      // Pair 2 linear (-267,38 and -259,47) traverses Forward at maxVert=56; early 13px vertical drift at ~23px sideways still fails vert
      const eP2 = makeDiagEnv()
      const p2a0 = eP2.mkTouch(1, 320, 200, eP2.elA), p2b0 = eP2.mkTouch(2, 320, 260, eP2.elB)
      eP2.win.emit('touchstart', { isTrusted: true, timeStamp: eP2.getClock(), touches: [p2a0, p2b0], changedTouches: [p2a0, p2b0] })
      eP2.advance(100)
      eP2.win.emit('touchmove', { isTrusted: true, timeStamp: eP2.getClock(), touches: [eP2.mkTouch(1, 186, 219, eP2.elA), eP2.mkTouch(2, 190, 283, eP2.elB)] })
      eP2.advance(80)
      const p2a2 = eP2.mkTouch(1, 53, 238, eP2.elA), p2b2 = eP2.mkTouch(2, 61, 307, eP2.elB)
      eP2.win.emit('touchmove', { isTrusted: true, timeStamp: eP2.getClock(), touches: [p2a2, p2b2] })
      eP2.advance(20)
      eP2.win.emit('touchend', { isTrusted: true, timeStamp: eP2.getClock(), touches: [], changedTouches: [p2a2, p2b2] })
      await eP2.flush()
      expect(eP2.lines[1]).toContain('ph=trav why=trav_fin dir=f st=0 ')
      expect(eP2.lines[1]).toContain('tr=-267,38;-259,47')
      // Early 13px drift at ~23px sideways still rejected with vert
      eP2.advance(1100)
      const d1 = eP2.mkTouch(3, 320, 200, eP2.elA), d2 = eP2.mkTouch(4, 320, 260, eP2.elB)
      eP2.win.emit('touchstart', { isTrusted: true, timeStamp: eP2.getClock(), touches: [d1, d2], changedTouches: [d1, d2] })
      eP2.advance(15)
      eP2.win.emit('touchmove', { isTrusted: true, timeStamp: eP2.getClock(), touches: [eP2.mkTouch(3, 308, 202, eP2.elA), eP2.mkTouch(4, 308, 262, eP2.elB)] })
      eP2.advance(15)
      eP2.win.emit('touchmove', { isTrusted: true, timeStamp: eP2.getClock(), touches: [eP2.mkTouch(3, 297, 213, eP2.elA), eP2.mkTouch(4, 297, 273, eP2.elB)] })
      eP2.advance(120)
      eP2.win.emit('touchend', { isTrusted: true, timeStamp: eP2.getClock(), touches: [], changedTouches: [eP2.mkTouch(3, 53, 238, eP2.elA), eP2.mkTouch(4, 61, 307, eP2.elB)] })
      expect(eP2.lines[2]).toContain('ph=trk why=vert dir=f st=0 ')
      // Pair 3 shape: one -> finger 2 on excluded control -> 0/1 lift leaves second finger travel 0,0
      eP2.advance(1100)
      const c1 = eP2.mkTouch(5, 100, 200, eP2.elA), c2 = eP2.mkTouch(6, 100, 260, eP2.elCtrl)
      eP2.win.emit('touchstart', { isTrusted: true, timeStamp: eP2.getClock(), touches: [c1], changedTouches: [c1] })
      eP2.advance(20)
      eP2.win.emit('touchstart', { isTrusted: true, timeStamp: eP2.getClock(), touches: [c1, c2], changedTouches: [c2] })
      eP2.advance(80)
      eP2.win.emit('touchend', { isTrusted: true, timeStamp: eP2.getClock(), touches: [], changedTouches: [eP2.mkTouch(5, 361, 209, eP2.elA)] })
      expect(eP2.lines[3]).toContain('ph=one why=target_ctrl dir=- st=0 ss=1/1,2/1 es=0/1 ')
      expect(eP2.lines[3]).toContain('tr=261,9;0,0')
      // Split 2/1 + 2/1 on distinct targets (st=0) with matching split 0/1 + 0/1 end joins cleanly, keeping raw ss/es shapes and ts/te counts
      eP2.advance(1100)
      const stT = eP2.getClock()
      const s1 = eP2.mkTouch(7, 100, 200, eP2.elA), s2 = eP2.mkTouch(8, 100, 260, eP2.elB)
      eP2.win.emit('touchstart', { isTrusted: true, timeStamp: stT, touches: [s1, s2], changedTouches: [s2] })
      eP2.win.emit('touchstart', { isTrusted: true, timeStamp: stT, touches: [s1, s2], changedTouches: [s1] })
      eP2.advance(40)
      const enT = eP2.getClock()
      const s1e = eP2.mkTouch(7, 280, 200, eP2.elA), s2e = eP2.mkTouch(8, 280, 260, eP2.elB)
      eP2.win.emit('touchend', { isTrusted: true, timeStamp: enT, touches: [], changedTouches: [s2e] })
      eP2.win.emit('touchend', { isTrusted: true, timeStamp: enT, touches: [], changedTouches: [s1e] })
      await eP2.flush()
      expect(eP2.lines[4]).toContain('ph=trav why=trav_fin dir=b st=0 ss=2/1,2/1 es=0/1,0/1 ')
      expect(eP2.lines[4]).toContain('tr=180,0;180,0')
      eP2.ctrl.destroy()

      // Selection latch at first touch emits ph=one why=sel even when selection collapses before finger 2
      const eSel = makeDiagEnv()
      eSel.setSelCollapsed(false)
      const l1 = eSel.mkTouch(1, 100, 200, eSel.elA), l2 = eSel.mkTouch(2, 100, 260, eSel.elB)
      eSel.win.emit('touchstart', { isTrusted: true, timeStamp: eSel.getClock(), touches: [l1], changedTouches: [l1] })
      eSel.advance(20)
      eSel.setSelCollapsed(true)
      eSel.win.emit('touchstart', { isTrusted: true, timeStamp: eSel.getClock(), touches: [l1, l2], changedTouches: [l2] })
      eSel.advance(60)
      eSel.win.emit('touchend', { isTrusted: true, timeStamp: eSel.getClock(), touches: [], changedTouches: [eSel.mkTouch(1, 200, 200, eSel.elA), eSel.mkTouch(2, 200, 260, eSel.elB)] })
      eSel.ctrl.destroy()
      expect(eSel.lines[1]).toContain('ph=one why=sel dir=- st=0 ss=1/1,2/1 es=0/2 ')
    }

    // 3. Every refusal category (first refusal kept, never overwritten!)
    const captureOne = async (run: (e: ReturnType<typeof makeDiagEnv>) => void | Promise<void>, cfg?: Parameters<typeof makeDiagEnv>[0]) => {
      const e = makeDiagEnv(cfg)
      await run(e)
      await e.flush()
      const out = [...e.lines]
      e.ctrl.destroy()
      return out
    }
    // Target refusals
    expect((await captureOne(e => e.swipe(90, 0, { target0: e.elOut })))[1]).toContain('ph=idle why=target_out ')
    expect((await captureOne(e => e.swipe(90, 0, { target1: e.elCtrl })))[1]).toContain('ph=idle why=target_ctrl ')
    expect((await captureOne(e => e.swipe(90, 0, { target0: e.elHScroll })))[1]).toContain('ph=idle why=target_hscroll ')
    // Recent scroll (150 ms quiet period) vs baseline scale (±0.01) vs env (busy, comp, sel)
    expect((await captureOne(e => { e.win.emit('scroll', { timeStamp: e.getClock() }); e.advance(100); e.swipe(90) }))[1]).toContain('ph=idle why=recent_scroll ')
    expect((await captureOne(e => { e.vv.scale = 1.02; e.swipe(90) }))[1]).toContain('ph=idle why=zoom ')
    expect((await captureOne(e => { e.vv.scale = 1.005; e.swipe(90) }))[1]).toContain('ph=trav why=trav_fin ')
    expect((await captureOne(e => { e.setSelCollapsed(false); e.swipe(90) }))[1]).toContain('ph=idle why=sel ')
    expect((await captureOne(e => { e.win.emit('compositionstart'); e.swipe(90) }))[1]).toContain('ph=idle why=comp ')
    expect((await captureOne(e => {
      e.setTraverseMode('hold')
      e.swipe(90)
      e.advance(1100)
      e.swipe(90)
      e.releaseHeld()
    }))[1]).toContain('ph=idle why=busy ')
    // Route readiness / history / draft / fallback
    expect((await captureOne(e => { e.setRouteWhy('route_ready'); e.swipe(90) }))[1]).toContain('ph=idle why=route_ready ')
    expect((await captureOne(e => { e.setRouteWhy('route_hist'); e.swipe(90) }))[1]).toContain('ph=idle why=route_hist ')
    expect((await captureOne(e => { e.setRouteWhy('route_draft'); e.swipe(90) }))[1]).toContain('ph=idle why=route_draft ')
    expect((await captureOne(e => { e.setCanSwipe(false); e.swipe(90) }, { useRouteRefusal: false }))[1]).toContain('ph=idle why=route ')
    // Motion: rotation over 15 deg with 180 px final travel (keeps 'rot', shows tr=180,0;180,0) vs separation
    expect((await captureOne(e => {
      const s1 = e.mkTouch(1, 100, 200), s2 = e.mkTouch(2, 100, 260)
      e.win.emit('touchstart', { isTrusted: true, timeStamp: e.getClock(), touches: [s1, s2], changedTouches: [s1, s2] })
      e.advance(80)
      e.win.emit('touchmove', { isTrusted: true, timeStamp: e.getClock(), touches: [e.mkTouch(1, 197, 200), e.mkTouch(2, 180, 260)] })
      e.advance(80)
      // Ignored move while rejected still increments move count!
      e.win.emit('touchmove', { isTrusted: true, timeStamp: e.getClock(), touches: [e.mkTouch(1, 240, 200), e.mkTouch(2, 240, 260)] })
      e.advance(50)
      e.win.emit('touchend', { isTrusted: true, timeStamp: e.getClock(), touches: [], changedTouches: [e.mkTouch(1, 280, 200), e.mkTouch(2, 280, 260)] })
    }))[1]).toBe('swipe1 pair ph=trk why=rot dir=- st=1 ss=2/2 es=0/2 m=2 c=0 sc=0 vp=0 et=<300 at=<300 tr=180,0;180,0')
    // Pre-pair refusal preserved when 2nd finger lands
    expect((await captureOne(e => {
      e.win.emit('touchstart', { isTrusted: true, timeStamp: e.getClock(), touches: [e.mkTouch(1, 100, 200)], changedTouches: [e.mkTouch(1, 100, 200)] })
      e.advance(20)
      e.win.emit('touchmove', { isTrusted: true, timeStamp: e.getClock(), touches: [e.mkTouch(1, 120, 200)] })
      e.advance(20)
      e.win.emit('touchstart', { isTrusted: true, timeStamp: e.getClock(), touches: [e.mkTouch(1, 120, 200), e.mkTouch(2, 120, 260)], changedTouches: [e.mkTouch(2, 120, 260)] })
      e.advance(30)
      e.win.emit('touchend', { isTrusted: true, timeStamp: e.getClock(), touches: [], changedTouches: [e.mkTouch(1, 200, 200), e.mkTouch(2, 200, 260)] })
    }))[1]).toContain('ph=one why=pre_move dir=- st=1 ss=1/1,2/1 es=0/2')
    // Timing: mismatched event span (810 ms) vs arrival span (65 ms)
    expect((await captureOne(e => {
      const ts0 = e.getClock()
      const s1 = e.mkTouch(1, 100, 200), s2 = e.mkTouch(2, 100, 260)
      e.win.emit('touchstart', { isTrusted: true, timeStamp: ts0, touches: [s1, s2], changedTouches: [s1, s2] })
      e.advance(20)
      e.win.emit('touchmove', { isTrusted: true, timeStamp: ts0 + 300, touches: [e.mkTouch(1, 140, 200), e.mkTouch(2, 140, 260)] })
      e.advance(20)
      e.win.emit('touchmove', { isTrusted: true, timeStamp: ts0 + 480, touches: [e.mkTouch(1, 180, 200), e.mkTouch(2, 180, 260)] })
      e.advance(25)
      e.win.emit('touchend', { isTrusted: true, timeStamp: ts0 + 810, touches: [], changedTouches: [e.mkTouch(1, 180, 200), e.mkTouch(2, 180, 260)] })
    }))[1]).toContain('ph=trk why=max_ms dir=b st=1 ss=2/2 es=0/2 m=2 c=0 sc=0 vp=0 et=>500 at=<150 ')
    // Scroll vs visualViewport scroll vs visualViewport resize
    expect((await captureOne(e => {
      const s1 = e.mkTouch(1, 100, 200), s2 = e.mkTouch(2, 100, 260)
      e.win.emit('touchstart', { isTrusted: true, timeStamp: e.getClock(), touches: [s1, s2], changedTouches: [s1, s2] })
      e.advance(30)
      e.win.emit('scroll', { timeStamp: e.getClock() })
      e.advance(30)
      e.win.emit('touchend', { isTrusted: true, timeStamp: e.getClock(), touches: [], changedTouches: [e.mkTouch(1, 180, 200), e.mkTouch(2, 180, 260)] })
    }))[1]).toContain('ph=trk why=scroll dir=- st=1 ss=2/2 es=0/2 m=0 c=0 sc=1 vp=0 ')
    expect((await captureOne(e => {
      const s1 = e.mkTouch(1, 100, 200), s2 = e.mkTouch(2, 100, 260)
      e.win.emit('touchstart', { isTrusted: true, timeStamp: e.getClock(), touches: [s1, s2], changedTouches: [s1, s2] })
      e.advance(30)
      e.vv.emit('scroll', { timeStamp: e.getClock() })
      e.advance(30)
      e.win.emit('touchend', { isTrusted: true, timeStamp: e.getClock(), touches: [], changedTouches: [e.mkTouch(1, 180, 200), e.mkTouch(2, 180, 260)] })
    }))[1]).toContain('ph=trk why=vp_scroll dir=- st=1 ss=2/2 es=0/2 m=0 c=0 sc=0 vp=1 ')
    expect((await captureOne(e => {
      const s1 = e.mkTouch(1, 100, 200), s2 = e.mkTouch(2, 100, 260)
      e.win.emit('touchstart', { isTrusted: true, timeStamp: e.getClock(), touches: [s1, s2], changedTouches: [s1, s2] })
      e.advance(30)
      e.vv.emit('resize', { timeStamp: e.getClock() })
      e.advance(30)
      e.win.emit('touchend', { isTrusted: true, timeStamp: e.getClock(), touches: [], changedTouches: [e.mkTouch(1, 180, 200), e.mkTouch(2, 180, 260)] })
    }))[1]).toContain('ph=trk why=vp_resize dir=- st=1 ss=2/2 es=0/2 m=0 c=0 sc=0 vp=1 ')
    // Cancellation and resets (popstate, compositionstart, blur)
    expect((await captureOne(e => {
      const s1 = e.mkTouch(1, 100, 200), s2 = e.mkTouch(2, 100, 260)
      e.win.emit('touchstart', { isTrusted: true, timeStamp: e.getClock(), touches: [s1, s2], changedTouches: [s1, s2] })
      e.advance(30)
      e.win.emit('touchcancel', { isTrusted: true, timeStamp: e.getClock(), touches: [], changedTouches: [s1, s2] })
    }))[1]).toContain('ph=trk why=cancel dir=- st=1 ss=2/2 es=- m=0 c=1 ')
    expect((await captureOne(e => {
      const s1 = e.mkTouch(1, 100, 200), s2 = e.mkTouch(2, 100, 260)
      e.win.emit('touchstart', { isTrusted: true, timeStamp: e.getClock(), touches: [s1, s2], changedTouches: [s1, s2] })
      e.win.emit('popstate')
    }))[1]).toContain('ph=trk why=reset_pop dir=- st=1 ss=2/2 es=- ')
    expect((await captureOne(e => {
      const s1 = e.mkTouch(1, 100, 200), s2 = e.mkTouch(2, 100, 260)
      e.win.emit('touchstart', { isTrusted: true, timeStamp: e.getClock(), touches: [s1, s2], changedTouches: [s1, s2] })
      e.win.emit('compositionstart')
    }))[1]).toContain('ph=trk why=reset_comp dir=- st=1 ss=2/2 es=- ')
    expect((await captureOne(e => {
      const s1 = e.mkTouch(1, 100, 200), s2 = e.mkTouch(2, 100, 260)
      e.win.emit('touchstart', { isTrusted: true, timeStamp: e.getClock(), touches: [s1, s2], changedTouches: [s1, s2] })
      e.win.emit('blur')
    }))[1]).toContain('ph=trk why=reset_blur dir=- st=1 ss=2/2 es=- ')
    // Post-lift token & snapshot changes (> 0.001 scale vs > 0.5 px pos)
    expect((await captureOne(e => {
      const s1 = e.mkTouch(1, 100, 200), s2 = e.mkTouch(2, 100, 260)
      e.win.emit('touchstart', { isTrusted: true, timeStamp: e.getClock(), touches: [s1, s2], changedTouches: [s1, s2] })
      e.advance(60)
      e.setToken('owner\x00k9\x009\x000\x009\x000\x00https://olcan.com/')
      e.win.emit('touchend', { isTrusted: true, timeStamp: e.getClock(), touches: [], changedTouches: [e.mkTouch(1, 190, 200), e.mkTouch(2, 190, 260)] })
    }))[1]).toContain('ph=disp why=token dir=b ')
    expect((await captureOne(e => {
      const s1 = e.mkTouch(1, 100, 200), s2 = e.mkTouch(2, 100, 260)
      e.win.emit('touchstart', { isTrusted: true, timeStamp: e.getClock(), touches: [s1, s2], changedTouches: [s1, s2] })
      e.advance(60)
      e.vv.scale = 1.002 // > 0.001 snapshot limit, still <= 0.01 baseline scale
      e.win.emit('touchend', { isTrusted: true, timeStamp: e.getClock(), touches: [], changedTouches: [e.mkTouch(1, 190, 200), e.mkTouch(2, 190, 260)] })
    }))[1]).toContain('ph=disp why=snap_scale dir=b ')
    expect((await captureOne(e => {
      const s1 = e.mkTouch(1, 100, 200), s2 = e.mkTouch(2, 100, 260)
      e.win.emit('touchstart', { isTrusted: true, timeStamp: e.getClock(), touches: [s1, s2], changedTouches: [s1, s2] })
      e.advance(60)
      e.body.scrollTop = 101 // > 0.5 px snapshot change without scroll event
      e.win.emit('touchend', { isTrusted: true, timeStamp: e.getClock(), touches: [], changedTouches: [e.mkTouch(1, 190, 200), e.mkTouch(2, 190, 260)] })
    }))[1]).toContain('ph=disp why=snap_pos dir=b ')
    // Missing API, no neighbor, and every traversal result (trav_fin, trav_same, trav_rej, trav_unk, trav_throw)
    expect((await captureOne(e => e.swipe(90), { navMode: 'missing' }))[1]).toContain('ph=disp why=no_nav dir=b ')
    expect((await captureOne(e => e.swipe(90), { navMode: 'none' }))[1]).toContain('ph=disp why=no_neighbor dir=b ')
    expect((await captureOne(e => { e.setTraverseMode('ok'); e.swipe(90) }))[1]).toContain('ph=trav why=trav_fin dir=b ')
    expect((await captureOne(e => { e.setTraverseMode('same'); e.swipe(90) }))[1]).toContain('ph=trav why=trav_same dir=b ')
    expect((await captureOne(e => { e.setTraverseMode('reject'); e.swipe(90) }))[1]).toContain('ph=trav why=trav_rej dir=b ')
    expect((await captureOne(e => { e.setTraverseMode('no-promise'); e.swipe(90) }))[1]).toContain('ph=trav why=trav_unk dir=b ')
    expect((await captureOne(e => { e.setTraverseMode('throw'); e.swipe(90) }))[1]).toContain('ph=trav why=trav_throw dir=b ')

    // 4. Coordinate privacy & 200-char sanitization bound (catches coordinate-leak mutant!)
    {
      const e = makeDiagEnv()
      e.swipe(90, 4, { x0: 317, y0: 523 })
      await e.flush()
      e.setToken('owner\x00k1\x001\x000\x001\x000\x00https://olcan.com/')
      e.advance(1100)
      e.swipe(90, 4, { x0: 419, y0: 613 })
      await e.flush()
      expect(e.lines[1]).toBe(e.lines[2])
      expect(e.lines[1]).toContain('tr=90,4;90,4')
      for (const forbidden of ['317', '523', '419', '613', '407', '527', '509', '617', 'olcan.com', 'k0', 'k1', 'owner', 'secret']) {
        expect(e.lines[1]).not.toContain(forbidden)
      }
      for (const l of e.lines) {
        expect(l.length).toBeLessThan(200)
        expect(sanitizeText(l)).toBe(l)
      }
      e.ctrl.destroy()
    }

    // 5. Missing ends: incomplete pair closed once on 60 s timer (from tracking and from lifting), visibility hide, and pending traversal flushed as trav_unk
    {
      const eTime = makeDiagEnv()
      // 1-finger tap 120 s after setup starts NO timer
      eTime.advance(120_000)
      const f1 = eTime.mkTouch(1, 100, 200)
      eTime.win.emit('touchstart', { isTrusted: true, timeStamp: eTime.getClock(), touches: [f1], changedTouches: [f1] })
      eTime.win.emit('touchmove', { isTrusted: true, timeStamp: eTime.getClock(), touches: [eTime.mkTouch(1, 130, 200)] })
      eTime.win.emit('touchend', { isTrusted: true, timeStamp: eTime.getClock(), touches: [], changedTouches: [eTime.mkTouch(1, 130, 200)] })
      expect(eTime.timers.length, '1-finger gesture schedules zero timers').toBe(0)
      expect(eTime.lines.length, '1-finger gesture emits no pair line').toBe(1)

      // Pair enters lifting (first lift arrives, second lift never arrives) -> 60 s timer closes it as incomplete
      const s1 = eTime.mkTouch(1, 100, 200), s2 = eTime.mkTouch(2, 100, 260)
      eTime.win.emit('touchstart', { isTrusted: true, timeStamp: eTime.getClock(), touches: [s1, s2], changedTouches: [s1, s2] })
      expect(eTime.timers.length, 'exactly one trial timer scheduled on first pair').toBe(1)
      eTime.advance(80)
      eTime.win.emit('touchend', { isTrusted: true, timeStamp: eTime.getClock(), touches: [eTime.mkTouch(1, 180, 200)], changedTouches: [eTime.mkTouch(2, 180, 260)] })
      eTime.advance(SWIPE_DIAG_LIMITS.windowMs - 81)
      expect(eTime.lines.length, 'still open 1 ms before 60 s window').toBe(1)
      eTime.advance(1)
      expect(eTime.lines.length).toBe(3)
      expect(eTime.lines[1]).toContain('ph=lift why=incomplete dir=b st=1 ss=2/2 es=1/1 ')
      expect(eTime.lines[2]).toBe('swipe1 close why=time ts=2 te=2 p=1 rec=1 sup=0')
      // Nothing more after close
      eTime.advance(2000)
      eTime.swipe(90)
      await eTime.flush()
      expect(eTime.lines.length).toBe(3)
      eTime.ctrl.destroy()
      expect(eTime.lines.length).toBe(3)
    }
    {
      // Visibility hide flushes pending traversal as trav_unk and closes with why=hide; late resolution writes nothing
      const eHide = makeDiagEnv()
      eHide.setTraverseMode('hold')
      eHide.swipe(90)
      expect(eHide.lines.length).toBe(1) // waiting on held traversal
      eHide.doc.visibilityState = 'hidden'
      eHide.doc.emit('visibilitychange')
      expect(eHide.lines.length).toBe(3)
      expect(eHide.lines[1]).toContain('ph=trav why=trav_unk dir=b ')
      expect(eHide.lines[2]).toBe('swipe1 close why=hide ts=1 te=1 p=1 rec=1 sup=0')
      expect(eHide.timers[0].cleared, 'timer cleared on hide').toBe(true)
      eHide.releaseHeld()
      await eHide.flush()
      eHide.ctrl.destroy()
      expect(eHide.lines.length).toBe(3)
    }

    // 6. Caps: 1 s spacing, max 4 pairs, max 6 lines total, shape capping (> 4 shapes), timer cleared on cap
    {
      const eCap = makeDiagEnv()
      eCap.swipe(90) // pair 1 -> recorded (at t0)
      await eCap.flush()
      eCap.advance(400)
      eCap.swipe(90) // pair 2 at +500 ms -> suppressed
      await eCap.flush()
      eCap.advance(399)
      eCap.swipe(90) // pair 3 at +999 ms -> suppressed
      await eCap.flush()
      eCap.advance(1)
      eCap.swipe(90) // pair 4 at +1100 ms -> recorded #2
      await eCap.flush()
      eCap.advance(1100)
      eCap.swipe(-90) // pair 5 -> recorded #3
      await eCap.flush()
      eCap.advance(1100)
      // Pair 6 has 5 starts (> maxShapes=4) -> capped with '+'
      const z1 = eCap.mkTouch(1, 100, 200), z2 = eCap.mkTouch(2, 100, 260)
      for (let i = 0; i < 5; i++) eCap.win.emit('touchstart', { isTrusted: true, timeStamp: eCap.getClock(), touches: [z1, z2], changedTouches: [z1, z2] })
      eCap.win.emit('touchend', { isTrusted: true, timeStamp: eCap.getClock(), touches: [], changedTouches: [z1, z2] })
      expect(eCap.lines.length).toBe(6)
      expect(eCap.lines[4]).toContain('ss=2/2,2/2,2/2,2/2+ ')
      expect(eCap.lines[5]).toBe('swipe1 close why=cap ts=10 te=6 p=6 rec=4 sup=2')
      expect(eCap.timers[0].cleared, 'timer cleared when 4-pair cap closes trial').toBe(true)
      // Further swipes emit zero lines while traversal STILL works
      const beforeTrav = eCap.traversed.length
      eCap.advance(2000)
      eCap.swipe(90)
      await eCap.flush()
      expect(eCap.traversed.length).toBe(beforeTrav + 1)
      expect(eCap.lines.length).toBe(6)
      eCap.ctrl.destroy()
    }

    // 7. End date (2026-12-27T08:00:00Z): enforced at setup AND mid-trial
    {
      expect(SWIPE_DIAG_EXPIRY_ISO).toBe('2026-12-27T08:00:00Z')
      expect(SWIPE_DIAG_EXPIRY_MS).toBe(Date.parse('2026-12-27T08:00:00Z'))
      const eExp = makeDiagEnv({ wallClock: SWIPE_DIAG_EXPIRY_MS })
      expect(eExp.observer).toBeNull()
      expect(eExp.lines).toEqual([])
      expect(eExp.getEntriesCalls()).toBe(0)
      eExp.swipe(90)
      await eExp.flush()
      expect(eExp.traversed, 'swipe behaviour unchanged after expiry').toEqual(['k0'])
      expect(eExp.lines).toEqual([])
      eExp.ctrl.destroy()

      // Mid-trial expiry: armed 1 ms before expiry, then wall clock crosses expiry -> nothing more recorded or written (not even close!)
      const eMid = makeDiagEnv({ wallClock: SWIPE_DIAG_EXPIRY_MS - 1 })
      expect(eMid.lines.length).toBe(1)
      eMid.setWall(SWIPE_DIAG_EXPIRY_MS)
      eMid.swipe(90)
      await eMid.flush()
      eMid.doc.visibilityState = 'hidden'
      eMid.doc.emit('visibilitychange')
      eMid.ctrl.destroy()
      expect(eMid.lines.length, 'no pair or closing line after wall clock crosses expiry').toBe(1)
      expect(eMid.traversed).toEqual(['k0'])
    }

    // 8. Throwing sink: behaviour 100% unchanged (swipes still step, refusals still refuse, destroy still cleans listeners)
    {
      const eThrow = makeDiagEnv({ throwingSink: true })
      expect(eThrow.lines.length).toBe(1)
      eThrow.swipe(90) // Back
      await eThrow.flush()
      eThrow.advance(1100)
      eThrow.swipe(-90) // Forward
      await eThrow.flush()
      eThrow.advance(1100)
      eThrow.swipe(30) // Short -> refused
      await eThrow.flush()
      expect(eThrow.traversed).toEqual(['k0', 'k2'])
      expect(eThrow.lines.length).toBe(4) // arm + 3 pairs (sink called and caught each time)
      eThrow.ctrl.destroy()
      for (const hs of eThrow.win.listeners.values()) expect(hs).toEqual([])
      for (const hs of eThrow.doc.listeners.values()) expect(hs).toEqual([])
      for (const hs of eThrow.vv.listeners.values()) expect(hs).toEqual([])
    }

    // 9. Unchanged traversal and layout-read counts: with diagnostic vs without diagnostic
    {
      const off = makeDiagEnv({ withDiag: false })
      const on = makeDiagEnv({ withDiag: true })
      expect(off.getEntriesCalls()).toBe(0)
      expect(on.getEntriesCalls()).toBe(1) // single entries() call at arming only
      off.resetEntriesCalls(); on.resetEntriesCalls()
      for (const env of [off, on]) {
        // 1-finger move
        const t1 = env.mkTouch(1, 100, 200)
        env.win.emit('touchstart', { isTrusted: true, timeStamp: env.getClock(), touches: [t1], changedTouches: [t1] })
        env.advance(10)
        env.win.emit('touchmove', { isTrusted: true, timeStamp: env.getClock(), touches: [env.mkTouch(1, 120, 200)] })
        env.advance(10)
        env.win.emit('touchend', { isTrusted: true, timeStamp: env.getClock(), touches: [], changedTouches: [env.mkTouch(1, 120, 200)] })
        // Excluded target, valid Back, valid Forward, 2/1 malformed
        env.advance(1100); env.swipe(90, 0, { target1: env.elCtrl }); await env.flush()
        env.advance(1100); env.swipe(90); await env.flush()
        env.advance(1100); env.swipe(-90); await env.flush()
        env.advance(1100)
        const s1 = env.mkTouch(1, 100, 200), s2 = env.mkTouch(2, 100, 260)
        env.win.emit('touchstart', { isTrusted: true, timeStamp: env.getClock(), touches: [s1, s2], changedTouches: [s1] })
        env.win.emit('touchend', { isTrusted: true, timeStamp: env.getClock(), touches: [], changedTouches: [s1] })
      }
      expect(on.traversed, 'traversal sequence identical with diagnostic enabled').toEqual(off.traversed)
      expect(on.getStyleReads(), 'layout-read count identical with diagnostic enabled').toBe(off.getStyleReads())
      expect(on.getEntriesCalls(), 'zero extra history scans during gestures').toBe(off.getEntriesCalls())
      off.ctrl.destroy(); on.ctrl.destroy()
    }

    // 10. Formatting bucket sanity
    expect(bucketSpanMs(NaN, 10)).toBe('nan')
    expect(bucketSpanMs(10, 5)).toBe('neg')
    expect(bucketSpanMs(10, 10)).toBe('0')
    expect(bucketSpanMs(0, 49)).toBe('<50')
    expect(bucketSpanMs(0, 149)).toBe('<150')
    expect(bucketSpanMs(0, 299)).toBe('<300')
    expect(bucketSpanMs(0, 500)).toBe('<=500')
    expect(bucketSpanMs(0, 1000)).toBe('>500')
    expect(bucketSpanMs(0, 1001)).toBe('>1s')
    expect(formatSwipeArmedLine('body', { nav: true, back: false, fwd: true })).toBe('swipe1 arm lay=body nav=1 b=0 f=1')
    expect(formatSwipeCloseLine('end', 3, 2, 1, 1, 0)).toBe('swipe1 close why=end ts=3 te=2 p=1 rec=1 sup=0')
    expect(formatSwipePairLine({
      phase: 'tracking', reason: 'rot', dir: 'b', sameTarget: 1, starts: ['2/2'], ends: ['0/2'],
      moves: 3, cancels: 0, sc: false, vp: false, et0: 0, et1: 210, at0: 0, at1: 210, travel: [180, 0, 180, 0],
    })).toBe('swipe1 pair ph=trk why=rot dir=b st=1 ss=2/2 es=0/2 m=3 c=0 sc=0 vp=0 et=<300 at=<300 tr=180,0;180,0')
  })
})

test('route warning routing (busy_record pattern): swipe1 lines go through warnDiagnostic to native warn and consoleRecord only, never consoleLog or item write_log', async () => {
  const routeSource = readFileSync(resolve(process.cwd(), 'src/routes/index.svelte'), 'utf8')
  const extract = (pattern: RegExp, label: string) => {
    const m = routeSource.match(pattern)
    if (!m) throw new Error(`${label} not found in index.svelte`)
    return m[0]
  }
  const swipeMountBlock = extract(
    /  onMount\(\(\) => \{\n    if \(!nativeShellAtLoad \|\| !document\.documentElement\.hasAttribute\('data-mindpage-edges'\)\) return[\s\S]*?\n  \}\)/,
    'swipe onMount block',
  )
  // Verify the route wires warnDiagnostic (not console.warn), layout, and all 3 route refusal buckets
  expect(swipeMountBlock).toContain("observer: createShellSwipeDiag({ win: window, layout: pageScrollMode ? 'page' : 'body', sink: warnDiagnostic })")
  expect(swipeMountBlock).toContain('getRouteRefusal: routeRefusal')
  expect(swipeMountBlock).not.toContain('canSwipe:')
  expect(swipeMountBlock).toContain("return 'route_ready'")
  expect(swipeMountBlock).toContain("return 'route_hist'")
  expect(swipeMountBlock).toContain("'route_draft'")
  expect(swipeMountBlock).not.toContain('console.warn')

  const busyBlock = extract(/  let evalStack = \[\][\s\S]*?function withBusy<T>\([\s\S]*?\n  \}/, 'busyRecord setup')
  const getLogSlice = extract(/    get_log\(options = \{\}\) \{[\s\S]*?\n    \}/, 'get_log')
  const writeLogSlice = extract(/    write_log\(options\) \{[\s\S]*?\n    \}/, 'write_log')
  const startSlice = extract(/    start\(async_func, log_options\) \{[\s\S]*?\n    \}/, 'start')
  const schedulerSlice = extract(/    invoke\(func\) \{[\s\S]*?(?=\n    \/\/ console logging functions pre-attached to this item)/, 'scheduler methods')
  const startupConsoleSlice = extract(/      \/\/ set up replay log until \.console is set up in onMount[\s\S]*?\n      \}\)/, 'startup replay_log')
  const postInitConsoleSlice = extract(/          let replay = true, replayUid: string \| null = null[\s\S]*?\n          replay = false/, 'post-init console')

  const compiled = ts.transpileModule(
    `let consoleLog: any[] = []
    const consoleLogMaxSize = 10000, statusLogExpiration = 15000, log_levels = ['debug', 'info', 'log', 'warn', 'error']
    const errorMessage = (e: any) => (e && typeof e == 'object' && e.message ? e.message : undefined)
    const consolediv = { style: { display: 'none' }, childNodes: [] as any[], appendChild(el: any) { this.childNodes.push(el) } }
    const summarydiv = { style: { visibility: 'hidden', cursor: 'auto' }, childElementCount: 0, title: '', appendChild() { this.childElementCount++ } }
${busyBlock}
    class RouteItem {
      id: string; running = false
      constructor(id: string) { this.id = id }
      read(type: string) { return item(this.id).blocks?.[type] ?? '' }
      write(text: string, type = '') { const raw = item(this.id); raw.blocks ??= {}; raw.blocks[type] = text }
      show_logs() {}
${getLogSlice}
${writeLogSlice}
${startSlice}
${schedulerSlice}
    }
    const _item = (id: string) => new RouteItem(id)
    const installStartupConsole = () => {\n${startupConsoleSlice}\n    }
    const finishConsoleMount = () => {\n${postInitConsoleSlice}\n    }
    return { warnDiagnostic, consoleLog, _item, installStartupConsole, finishConsoleMount }`,
    { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, removeComments: true } },
  ).outputText

  const factory = new Function(
    '_', 'console', 'performance', 'document', 'setTimeout', 'items', 'indexFromId', 'item', '_exists',
    'update_dom', 'invalidateElemCache', 'labelTextOf', 'createBusyRecord', 'createDialogTimer', 'consoleRecord', 'getUser',
    compiled.replace(/\buser\?\.uid\b/g, 'getUser()?.uid'),
  )
  let currentUser: { uid: string } | null = null
  const nativeWarns: unknown[][] = []
  const fakeConsole: Record<string, any> = { debug() {}, info() {}, log() {}, warn(...a: unknown[]) { nativeWarns.push(a) }, error() {} }
  const fakeDoc = { visibilityState: 'visible', createElement: () => ({ classList: { add() {} }, setAttribute() {}, remove() {}, textContent: '', innerText: '' }) }
  const items: any[] = [{ id: 'idA', label: '#a', labelText: '#a', labelUnique: true, name: '#a', blocks: {} }]
  const indexFromId = new Map<string, number>([['idA', 0]])
  const consoleRecord = createConsoleRecord()
  const route = factory(
    _, fakeConsole, { now: () => 0 }, fakeDoc, () => 0, items, indexFromId,
    (id: string) => items[indexFromId.get(id)!], (id: string) => indexFromId.has(id),
    () => Promise.resolve(), () => {}, labelTextOf, createBusyRecord, createDialogTimer, consoleRecord, () => currentUser,
  )

  // Startup armed line queues through replay_log, replays into consoleRecord once without double native warn or consoleLog entry
  route.installStartupConsole()
  const diag = createShellSwipeDiag({
    win: { setTimeout: () => 1, clearTimeout() {}, location: { origin: 'https://olcan.com' }, navigation: undefined },
    layout: 'body',
    sink: route.warnDiagnostic,
    now: () => 1000,
    wallNow: () => SWIPE_DIAG_EXPIRY_MS - 10_000,
  })!
  expect(nativeWarns).toEqual([['swipe1 arm lay=body nav=0 b=0 f=0']])
  currentUser = { uid: 'uid-owner' }
  route.finishConsoleMount()
  expect(nativeWarns.length, 'replay never double-emits armed line').toBe(1)

  // Post-init closing line while an item start() is active: reaches native warn + consoleRecord only, never item _log or consoleLog
  let releaseItem!: () => void
  const runA = route._item('idA').start(async () => { await new Promise<void>(r => { releaseItem = r }) })
  await Promise.resolve()
  diag.onClose?.('end', 'reset_end', 'idle')
  fakeConsole.warn('ordinary-sentinel')
  releaseItem()
  await runA

  expect(items[0].blocks._log).toBe('WARNING: ordinary-sentinel')
  expect(items[0].blocks._log).not.toContain('swipe1')
  expect(route.consoleLog.map((e: any) => e.text)).toEqual(['ordinary-sentinel'])
  expect(nativeWarns).toEqual([
    ['swipe1 arm lay=body nav=0 b=0 f=0'],
    ['swipe1 close why=end ts=0 te=0 p=0 rec=0 sup=0'],
    ['ordinary-sentinel'],
  ])
  expect(consoleRecord.lines.map(l => ({ level: l.level, item: l.item, text: l.text }))).toEqual([
    { level: 'warn', item: null, text: 'swipe1 arm lay=body nav=0 b=0 f=0' },
    { level: 'warn', item: null, text: 'swipe1 close why=end ts=0 te=0 p=0 rec=0 sup=0' },
    { level: 'warn', item: null, text: 'ordinary-sentinel' },
  ])
  // Confirming another uid empties cached lines
  const keyB: ConsoleKey = { uid: 'uid-other', v1: true, gen: 1, slot: {} }
  let encrypted = ''
  const readB = await consoleRecord.prepare(() => keyB, async s => { encrypted = s; return 'cipher' })
  expect(readB?.()).toBe('cipher')
  expect(JSON.parse(encrypted)).toEqual([])
})

test('diagnostic clock: delayed timer closes on second pair at 65.1 s using only prior data (p=1 rec=1 sup=0)', async () => {
  await withFakeElement(async () => {
    const e = makeDiagEnv({ delayTimers: true })
    // Pair 1 starts at t=10_000, short swipe ends at t=10_100
    e.swipe(30)
    expect(e.lines.length).toBe(2)
    expect(e.lines[1]).toContain('why=short')

    // Timer is delayed: advance to 65.1 s from first pair start (10_000 + 65_100 = 75_100) without firing timer
    e.advance(65_000)
    expect(e.getClock()).toBe(75_100)
    e.swipe(90)
    await e.flush()

    // Closed once on prior data before consuming pair 2; pair 2 still traverses normally
    expect(e.traversed).toEqual(['k0'])
    expect(e.lines.length).toBe(3)
    expect(e.lines[2]).toBe('swipe1 close why=time ts=1 te=1 p=1 rec=1 sup=0')
    expect(e.timers[0].cleared).toBe(true)

    // Firing delayed timers or destroying emits nothing further
    e.fireTimers()
    e.ctrl.destroy()
    expect(e.lines.length).toBe(3)
  })
})

test('diagnostic clock: traversal settlement at exactly 60 s closes with trav_unk before clearing pending', async () => {
  await withFakeElement(async () => {
    const e = makeDiagEnv({ delayTimers: true })
    e.setTraverseMode('hold')
    // Pair 1 starts at t=10_000 (deadline = 70_000) and lifts at t=10_100
    e.swipe(90)
    expect(e.lines.length).toBe(1)

    // Advance to exact 60 s deadline (70_000) with delayed timer still unfired, then settle traversal
    e.advance(SWIPE_DIAG_LIMITS.windowMs - 100)
    expect(e.getClock()).toBe(70_000)
    e.releaseHeld()
    await e.flush()

    expect(e.lines[1]).toContain('ph=trav why=trav_unk dir=b ')
    expect(e.lines.length).toBe(3)
    expect(e.lines[2]).toBe('swipe1 close why=time ts=1 te=1 p=1 rec=1 sup=0')
    expect(e.timers[0].cleared).toBe(true)
    e.ctrl.destroy()
    expect(e.lines.length).toBe(3)
  })
})

test('diagnostic clock: UTC cutoff crossed during setup entries() emits no arm line and returns null', async () => {
  await withFakeElement(async () => {
    const eSetup = makeDiagEnv({
      wallClock: SWIPE_DIAG_EXPIRY_MS - 1,
      onEntries: setWall => setWall(SWIPE_DIAG_EXPIRY_MS),
    })
    expect(eSetup.observer).toBeNull()
    expect(eSetup.lines).toEqual([])
    eSetup.swipe(90)
    await eSetup.flush()
    expect(eSetup.traversed).toEqual(['k0'])
    expect(eSetup.lines).toEqual([])
    eSetup.ctrl.destroy()
  })
})

test('diagnostic clock: UTC cutoff crossed during last flush emits no close line', async () => {
  await withFakeElement(async () => {
    // 1. Cutoff crossed while close('hide') flushes an open pair -> no close line emitted
    const eFlush = makeDiagEnv({
      wallClock: SWIPE_DIAG_EXPIRY_MS - 1,
      onSink: (line, _count, setWall) => {
        if (line.startsWith('swipe1 pair ')) setWall(SWIPE_DIAG_EXPIRY_MS)
      },
    })
    expect(eFlush.lines.length).toBe(1)
    const s1 = eFlush.mkTouch(1, 100, 200), s2 = eFlush.mkTouch(2, 100, 260)
    eFlush.win.emit('touchstart', { isTrusted: true, timeStamp: eFlush.getClock(), touches: [s1, s2], changedTouches: [s1, s2] })
    eFlush.doc.visibilityState = 'hidden'
    eFlush.doc.emit('visibilitychange')
    expect(eFlush.lines.length).toBe(2)
    expect(eFlush.lines[1]).toContain('why=reset_vis')
    expect(eFlush.lines.some(l => l.startsWith('swipe1 close '))).toBe(false)
    eFlush.ctrl.destroy()
    expect(eFlush.lines.length).toBe(2)

    // 2. Cutoff crossed while flushing pair 4 at cap -> no close line emitted
    const eCap = makeDiagEnv({
      wallClock: SWIPE_DIAG_EXPIRY_MS - 1,
      onSink: (_line, count, setWall) => {
        if (count === 5) setWall(SWIPE_DIAG_EXPIRY_MS) // 1 arm + 4th pair
      },
    })
    for (let i = 0; i < 4; i++) {
      if (i > 0) eCap.advance(1100)
      eCap.swipe(30)
    }
    expect(eCap.lines.length).toBe(5)
    expect(eCap.lines.some(l => l.startsWith('swipe1 close '))).toBe(false)
    eCap.ctrl.destroy()
    expect(eCap.lines.length).toBe(5)
  })
})

test('diagnostic clock: failed timer install stops collecting while leaving traversal working', async () => {
  await withFakeElement(async () => {
    const e = makeDiagEnv({ throwingTimer: true })
    expect(e.lines.length).toBe(1) // armed line emitted before first pair

    // First pair triggers setTimeout throw -> stops collecting (no pair or close line), traversal still works
    e.swipe(90)
    await e.flush()
    expect(e.traversed).toEqual(['k0'])
    expect(e.lines.length).toBe(1)

    // Subsequent swipes continue traversing cleanly with zero diagnostic output
    e.advance(1100)
    e.swipe(-90)
    await e.flush()
    expect(e.traversed).toEqual(['k0', 'k2'])
    expect(e.lines.length).toBe(1)

    e.ctrl.destroy()
    expect(e.lines.length).toBe(1)
  })
})

test('controller: single routeRefusal call per veto before and after expiry', async () => {
  await withFakeElement(async () => {
    const eActive = makeDiagEnv()
    eActive.setRouteWhy('route_draft')
    eActive.resetRouteRefusalCalls()
    eActive.swipe(90)
    expect(eActive.getRouteRefusalCalls()).toBe(1)
    expect(eActive.lines[1]).toContain('why=route_draft')
    eActive.ctrl.destroy()

    const eExpired = makeDiagEnv({ wallClock: SWIPE_DIAG_EXPIRY_MS })
    expect(eExpired.observer).toBeNull()
    eExpired.setRouteWhy('route_draft')
    eExpired.resetRouteRefusalCalls()
    eExpired.swipe(90)
    expect(eExpired.getRouteRefusalCalls()).toBe(1)
    eExpired.ctrl.destroy()
  })
})

test('observer: onTraverseIssued returns null after close with zero post-close token read', async () => {
  await withFakeElement(async () => {
    const eClosed = makeDiagEnv()
    eClosed.doc.visibilityState = 'hidden'
    eClosed.doc.emit('visibilitychange')
    eClosed.doc.visibilityState = 'visible'
    expect(eClosed.lines.length).toBe(2)
    eClosed.resetTokenReads()
    eClosed.swipe(90)
    await eClosed.flush()
    expect(eClosed.traversed).toEqual(['k0'])
    expect(eClosed.getTokenReads(), 'only start capture + lift comparison, no post-finish token read').toBe(2)
    expect(eClosed.observer?.onTraverseIssued?.()).toBeNull()
    eClosed.ctrl.destroy()
  })
})

test('controller split-half join: Simulator 9-split table (raw, starts-only, both joined), Page b whole, Body e replacement, and arrival-time skew', async () => {
  const SIM_SPLITS = [
  {
    "name": "body/a prose_right_180_200ms",
    "expectedDir": -1,
    "s0": [
      -1969860718,
      103,
      206
    ],
    "s1": [
      -1969860717,
      103,
      150
    ],
    "e0": [
      -1969860718,
      283,
      206
    ],
    "e1": [
      -1969860717,
      283,
      150
    ],
    "startOrder": [
      1,
      0
    ],
    "endOrder": [
      1,
      0
    ],
    "startT": [
      222,
      222
    ],
    "endT": [
      237,
      237
    ]
  },
  {
    "name": "body/b prose_left_180_200ms",
    "expectedDir": 1,
    "s0": [
      -1969860716,
      345,
      166
    ],
    "s1": [
      -1969860715,
      345,
      110
    ],
    "e0": [
      -1969860716,
      165,
      166
    ],
    "e1": [
      -1969860715,
      165,
      110
    ],
    "startOrder": [
      1,
      0
    ],
    "endOrder": [
      1,
      0
    ],
    "startT": [
      175,
      176
    ],
    "endT": [
      179,
      179
    ]
  },
  {
    "name": "body/c prose_right_vdrift48",
    "expectedDir": -1,
    "s0": [
      -1969860714,
      103,
      206
    ],
    "s1": [
      -1969860713,
      103,
      150
    ],
    "e0": [
      -1969860714,
      283,
      254
    ],
    "e1": [
      -1969860713,
      283,
      198
    ],
    "startOrder": [
      1,
      0
    ],
    "endOrder": [
      1,
      0
    ],
    "startT": [
      217,
      217
    ],
    "endT": [
      232,
      232
    ]
  },
  {
    "name": "body/d prose_right_vdrift56",
    "expectedDir": -1,
    "s0": [
      -1969860712,
      103,
      206
    ],
    "s1": [
      -1969860711,
      103,
      150
    ],
    "e0": [
      -1969860712,
      283,
      262
    ],
    "e1": [
      -1969860711,
      283,
      206
    ],
    "startOrder": [
      1,
      0
    ],
    "endOrder": [
      1,
      0
    ],
    "startT": [
      228,
      229
    ],
    "endT": [
      232,
      232
    ]
  },
  {
    "name": "body/f prose_right_sep10",
    "expectedDir": -1,
    "s0": [
      -1969860707,
      103,
      206
    ],
    "s1": [
      -1969860706,
      103,
      150
    ],
    "e0": [
      -1969860707,
      283,
      211
    ],
    "e1": [
      -1969860706,
      283,
      145
    ],
    "startOrder": [
      1,
      0
    ],
    "endOrder": [
      1,
      0
    ],
    "startT": [
      211,
      212
    ],
    "endT": [
      227,
      227
    ]
  },
  {
    "name": "page/a prose_right_180_200ms",
    "expectedDir": -1,
    "s0": [
      1922628234,
      103,
      398
    ],
    "s1": [
      1922628235,
      103,
      454.33
    ],
    "e0": [
      1922628234,
      283,
      398
    ],
    "e1": [
      1922628235,
      283,
      454.33
    ],
    "startOrder": [
      0,
      1
    ],
    "endOrder": [
      0,
      1
    ],
    "startT": [
      322,
      322
    ],
    "endT": [
      335,
      335
    ]
  },
  {
    "name": "page/c prose_right_vdrift48",
    "expectedDir": -1,
    "s0": [
      1922628238,
      103,
      398
    ],
    "s1": [
      1922628239,
      103,
      454.33
    ],
    "e0": [
      1922628238,
      283,
      446
    ],
    "e1": [
      1922628239,
      283,
      502.33
    ],
    "startOrder": [
      1,
      0
    ],
    "endOrder": [
      1,
      0
    ],
    "startT": [
      217,
      217
    ],
    "endT": [
      226,
      226
    ]
  },
  {
    "name": "page/d prose_right_vdrift56",
    "expectedDir": -1,
    "s0": [
      1922628240,
      103,
      454.33
    ],
    "s1": [
      1922628241,
      103,
      398
    ],
    "e0": [
      1922628240,
      283,
      510.33
    ],
    "e1": [
      1922628241,
      283,
      454
    ],
    "startOrder": [
      0,
      1
    ],
    "endOrder": [
      0,
      1
    ],
    "startT": [
      221,
      221
    ],
    "endT": [
      226,
      226
    ]
  },
  {
    "name": "page/f prose_right_sep10",
    "expectedDir": -1,
    "s0": [
      1922628245,
      103,
      454.33
    ],
    "s1": [
      1922628246,
      103,
      398
    ],
    "e0": [
      1922628245,
      283,
      459.33
    ],
    "e1": [
      1922628246,
      283,
      393
    ],
    "startOrder": [
      0,
      1
    ],
    "endOrder": [
      0,
      1
    ],
    "startT": [
      228,
      229
    ],
    "endT": [
      230,
      230
    ]
  }
] as const

  // Row 1 (raw boundaries directly into strict reducer): all 9 fail bad_list
  const rawReasons = SIM_SPLITS.map(rec => {
    const s0 = { id: rec.s0[0], x: rec.s0[1], y: rec.s0[2] }, s1 = { id: rec.s1[0], x: rec.s1[1], y: rec.s1[2] }
    const ch0 = rec.startOrder[0] === 0 ? s0 : s1
    const step = stepSwipeSequence(IDLE_SWIPE_STATE, { type: 'touchstart', time: rec.startT[0], touches: [s0, s1], changed: [ch0], eligible: true })
    return step.reason
  })
  expect(rawReasons).toEqual(Array(9).fill('bad_list'))

  // Row 2 (join starts only into strict reducer): all 9 fail bad_end on the first 0/1 end
  const startsOnlyReasons = SIM_SPLITS.map(rec => {
    const s0 = { id: rec.s0[0], x: rec.s0[1], y: rec.s0[2] }, s1 = { id: rec.s1[0], x: rec.s1[1], y: rec.s1[2] }
    const e0 = { id: rec.e0[0], x: rec.e0[1], y: rec.e0[2] }, e1 = { id: rec.e1[0], x: rec.e1[1], y: rec.e1[2] }
    const st = stepSwipeSequence(IDLE_SWIPE_STATE, { type: 'touchstart', time: rec.startT[0], touches: [s0, s1], changed: [s0, s1], eligible: true })
    expect(st.state.phase).toBe('tracking')
    const chE = rec.endOrder[0] === 0 ? e0 : e1
    const end = stepSwipeSequence(st.state, { type: 'touchend', time: rec.endT[0], touches: [], changed: [chE] })
    return end.reason
  })
  expect(startsOnlyReasons).toEqual(Array(9).fill('bad_end'))

  // Row 3 (join both at controller boundary with equal event.timeStamp per boundary): 8 Back (k0), 1 Forward (k2)
  await withFakeElement(async () => {
    let backCount = 0, fwdCount = 0
    for (const rec of SIM_SPLITS) {
      const e = makeDiagEnv()
      const t0 = e.getClock()
      const s0 = e.mkTouch(rec.s0[0], rec.s0[1], rec.s0[2], e.elA), s1 = e.mkTouch(rec.s1[0], rec.s1[1], rec.s1[2], e.elB)
      const sPair = [s0, s1]
      e.resetStyleReads()
      e.win.emit('touchstart', { isTrusted: true, timeStamp: t0, touches: sPair, changedTouches: [sPair[rec.startOrder[0]]] })
      e.win.emit('touchstart', { isTrusted: true, timeStamp: t0, touches: sPair, changedTouches: [sPair[rec.startOrder[1]]] })
      const styleAfterStart = e.getStyleReads()
      expect(styleAfterStart).toBeGreaterThan(0)
      e.resetStyleReads()
      const dt = Math.max(1, rec.endT[0] - rec.startT[0])
      e.advance(dt)
      const t1 = e.getClock()
      const e0 = e.mkTouch(rec.e0[0], rec.e0[1], rec.e0[2], e.elA), e1 = e.mkTouch(rec.e1[0], rec.e1[1], rec.e1[2], e.elB)
      const ePair = [e0, e1]
      e.win.emit('touchend', { isTrusted: true, timeStamp: t1, touches: [], changedTouches: [ePair[rec.endOrder[0]]] })
      e.win.emit('touchend', { isTrusted: true, timeStamp: t1, touches: [], changedTouches: [ePair[rec.endOrder[1]]] })
      await e.flush()
      expect(e.getStyleReads(), `${rec.name}: zero layout/style reads after start`).toBe(0)
      const wantKey = rec.expectedDir === -1 ? 'k0' : 'k2'
      expect(e.traversed, rec.name).toEqual([wantKey])
      if (rec.expectedDir === -1) backCount++
      else fwdCount++
      expect(e.lines[1], rec.name).toContain(`ph=trav why=trav_fin dir=${rec.expectedDir === -1 ? 'b' : 'f'} st=0 ss=2/1,2/1 es=0/1,0/1 `)
      e.ctrl.destroy()
      expect(e.lines[2], rec.name).toBe('swipe1 close why=end ts=2 te=2 p=1 rec=1 sup=0')
    }
    expect({ backCount, fwdCount }).toEqual({ backCount: 8, fwdCount: 1 })

    // Arrival-time 1 ms skew check: feeding Simulator arrival t verbatim rejects the 4 unequal-start records with bad_list while the 5 equal-start records traverse
    let arrivalStepped = 0, arrivalBadList = 0
    for (const rec of SIM_SPLITS) {
      const e = makeDiagEnv()
      const base = e.getClock()
      const s0 = e.mkTouch(rec.s0[0], rec.s0[1], rec.s0[2], e.elA), s1 = e.mkTouch(rec.s1[0], rec.s1[1], rec.s1[2], e.elB)
      const sPair = [s0, s1]
      e.win.emit('touchstart', { isTrusted: true, timeStamp: base + rec.startT[0], touches: sPair, changedTouches: [sPair[rec.startOrder[0]]] })
      e.win.emit('touchstart', { isTrusted: true, timeStamp: base + rec.startT[1], touches: sPair, changedTouches: [sPair[rec.startOrder[1]]] })
      const e0 = e.mkTouch(rec.e0[0], rec.e0[1], rec.e0[2], e.elA), e1 = e.mkTouch(rec.e1[0], rec.e1[1], rec.e1[2], e.elB)
      const ePair = [e0, e1]
      e.win.emit('touchend', { isTrusted: true, timeStamp: base + rec.endT[0], touches: [], changedTouches: [ePair[rec.endOrder[0]]] })
      e.win.emit('touchend', { isTrusted: true, timeStamp: base + rec.endT[1], touches: [], changedTouches: [ePair[rec.endOrder[1]]] })
      await e.flush()
      if (e.traversed.length === 1) arrivalStepped++
      else if (e.lines[1]?.includes('why=bad_list')) arrivalBadList++
      e.ctrl.destroy()
    }
    expect({ arrivalStepped, arrivalBadList }).toEqual({ arrivalStepped: 5, arrivalBadList: 4 })

    // Page b (same-target p/p 2/2 -> 0/2) still steps Forward; Body e (3-ID contact replacement A, B, C) rejected
    {
      const e = makeDiagEnv()
      const t0 = e.getClock()
      const s0 = e.mkTouch(1922628236, 345, 358, e.elA)
      const s1 = e.mkTouch(1922628237, 345, 414.33, e.elA)
      e.win.emit('touchstart', { isTrusted: true, timeStamp: t0, touches: [s0, s1], changedTouches: [s0, s1] })
      e.advance(2)
      const e0 = e.mkTouch(1922628236, 165, 358, e.elA)
      const e1 = e.mkTouch(1922628237, 165, 414.33, e.elA)
      e.win.emit('touchend', { isTrusted: true, timeStamp: e.getClock(), touches: [], changedTouches: [e0, e1] })
      await e.flush()
      expect(e.traversed).toEqual(['k2'])
      e.ctrl.destroy()
    }
    {
      const e = makeDiagEnv()
      const a0 = e.mkTouch(-1969860710, 103, 150, e.elA)
      const b0 = e.mkTouch(-1969860709, 103, 206, e.elB)
      const c0 = e.mkTouch(-1969860708, 106, 206, e.elB)
      e.win.emit('touchstart', { isTrusted: true, timeStamp: e.getClock(), touches: [a0], changedTouches: [a0] })
      e.advance(11)
      e.win.emit('touchstart', { isTrusted: true, timeStamp: e.getClock(), touches: [a0, b0], changedTouches: [b0] })
      e.advance(1)
      e.win.emit('touchend', { isTrusted: true, timeStamp: e.getClock(), touches: [a0], changedTouches: [b0] })
      e.advance(1)
      e.win.emit('touchstart', { isTrusted: true, timeStamp: e.getClock(), touches: [a0, c0], changedTouches: [c0] })
      e.advance(3)
      const a1 = e.mkTouch(-1969860710, 283, 206, e.elA), c1 = e.mkTouch(-1969860708, 238, 206, e.elB)
      e.win.emit('touchend', { isTrusted: true, timeStamp: e.getClock(), touches: [a1], changedTouches: [c1] })
      e.win.emit('touchend', { isTrusted: true, timeStamp: e.getClock(), touches: [], changedTouches: [a1] })
      await e.flush()
      expect(e.traversed).toEqual([])
      e.ctrl.destroy()
    }
  })
})

test('controller split-half join: reversed order, independent boundaries, guard failures, phase bounds, interruptions, and orphaned-end recovery', async () => {
  await withFakeElement(async () => {
    // 1. Reversed touches order in 2nd start half + reversed end order -> Back
    {
      const e = makeDiagEnv()
      const t0 = e.getClock()
      const a0 = e.mkTouch(1, 100, 200, e.elA), b0 = e.mkTouch(2, 100, 260, e.elB)
      e.win.emit('touchstart', { isTrusted: true, timeStamp: t0, touches: [a0, b0], changedTouches: [a0] })
      e.win.emit('touchstart', { isTrusted: true, timeStamp: t0, touches: [b0, a0], changedTouches: [b0] })
      e.advance(50)
      e.resetStyleReads()
      const am = e.mkTouch(1, 190, 200, e.elA), bm = e.mkTouch(2, 190, 260, e.elB)
      e.win.emit('touchmove', { isTrusted: true, timeStamp: e.getClock(), touches: [bm, am] })
      expect(e.getStyleReads()).toBe(0)
      e.advance(30)
      const t1 = e.getClock()
      const ae = e.mkTouch(1, 260, 200, e.elA), be = e.mkTouch(2, 260, 260, e.elB)
      e.win.emit('touchend', { isTrusted: true, timeStamp: t1, touches: [], changedTouches: [be] })
      e.win.emit('touchend', { isTrusted: true, timeStamp: t1, touches: [], changedTouches: [ae] })
      await e.flush()
      expect(e.traversed).toEqual(['k0'])
      e.ctrl.destroy()
    }

    // 2. Both split boundaries independently:
    //    (a) split start 2/1+2/1 + ordinary staggered lift 1/1 -> 0/1
    //    (b) staggered start 1/1 -> 2/1 + split end 0/1+0/1
    //    (c) whole 2/2 start (distinct targets) + split end 0/1+0/1
    {
      const e = makeDiagEnv()
      const t0 = e.getClock()
      const a0 = e.mkTouch(1, 100, 200, e.elA), b0 = e.mkTouch(2, 100, 260, e.elB)
      e.win.emit('touchstart', { isTrusted: true, timeStamp: t0, touches: [a0, b0], changedTouches: [b0] })
      e.win.emit('touchstart', { isTrusted: true, timeStamp: t0, touches: [a0, b0], changedTouches: [a0] })
      e.advance(60)
      const ae = e.mkTouch(1, 260, 200, e.elA), be = e.mkTouch(2, 260, 260, e.elB)
      e.win.emit('touchend', { isTrusted: true, timeStamp: e.getClock(), touches: [ae], changedTouches: [be] })
      e.advance(10)
      e.win.emit('touchend', { isTrusted: true, timeStamp: e.getClock(), touches: [], changedTouches: [ae] })
      await e.flush()
      expect(e.traversed).toEqual(['k0'])
      e.ctrl.destroy()
    }
    {
      const e = makeDiagEnv()
      const a0 = e.mkTouch(1, 100, 200, e.elA), b0 = e.mkTouch(2, 100, 260, e.elB)
      e.win.emit('touchstart', { isTrusted: true, timeStamp: e.getClock(), touches: [a0], changedTouches: [a0] })
      e.advance(20)
      e.win.emit('touchstart', { isTrusted: true, timeStamp: e.getClock(), touches: [a0, b0], changedTouches: [b0] })
      e.advance(60)
      const t1 = e.getClock()
      const ae = e.mkTouch(1, 260, 200, e.elA), be = e.mkTouch(2, 260, 260, e.elB)
      e.win.emit('touchend', { isTrusted: true, timeStamp: t1, touches: [], changedTouches: [ae] })
      e.win.emit('touchend', { isTrusted: true, timeStamp: t1, touches: [], changedTouches: [be] })
      await e.flush()
      expect(e.traversed).toEqual(['k0'])
      expect(e.lines[1]).toContain('ph=trav why=trav_fin dir=b st=0 ss=1/1,2/1 es=0/1,0/1 ')
      e.ctrl.destroy()
    }
    {
      const e = makeDiagEnv()
      const a0 = e.mkTouch(1, 100, 200, e.elA), b0 = e.mkTouch(2, 100, 260, e.elB)
      e.win.emit('touchstart', { isTrusted: true, timeStamp: e.getClock(), touches: [a0, b0], changedTouches: [a0, b0] })
      e.advance(60)
      const t1 = e.getClock()
      const ae = e.mkTouch(1, 260, 200, e.elA), be = e.mkTouch(2, 260, 260, e.elB)
      e.win.emit('touchend', { isTrusted: true, timeStamp: t1, touches: [], changedTouches: [be] })
      e.win.emit('touchend', { isTrusted: true, timeStamp: t1, touches: [], changedTouches: [ae] })
      await e.flush()
      expect(e.traversed).toEqual(['k0'])
      e.ctrl.destroy()
    }

    // 3. Guard & identity failure pins:
    //    - interleaving touchmove between 2/1 and 2/1 -> bad_list, never joins
    //    - unequal positions for an ID between start halves -> bad_list
    //    - unequal timeStamp (1 ms) on start or end -> bad_list / bad_end
    //    - duplicate changed ID on start or end -> bad_list / bad_end
    //    - changed target between start halves or on end -> bad_list / bad_end
    //    - end join NEVER infers endpoint from a move (orphaned 0/1 after 180 px move -> 0 traversals)
    {
      // Interleaving touchmove between start halves
      const e = makeDiagEnv()
      const t0 = e.getClock()
      const a0 = e.mkTouch(1, 100, 200, e.elA), b0 = e.mkTouch(2, 100, 260, e.elB)
      e.win.emit('touchstart', { isTrusted: true, timeStamp: t0, touches: [a0, b0], changedTouches: [a0] })
      e.win.emit('touchmove', { isTrusted: true, timeStamp: t0, touches: [a0, b0] })
      e.win.emit('touchstart', { isTrusted: true, timeStamp: t0, touches: [a0, b0], changedTouches: [b0] })
      e.advance(60)
      const t1 = e.getClock()
      const ae = e.mkTouch(1, 260, 200, e.elA), be = e.mkTouch(2, 260, 260, e.elB)
      e.win.emit('touchend', { isTrusted: true, timeStamp: t1, touches: [], changedTouches: [ae] })
      e.win.emit('touchend', { isTrusted: true, timeStamp: t1, touches: [], changedTouches: [be] })
      await e.flush()
      expect(e.traversed).toEqual([])
      expect(e.lines[1]).toContain('ph=idle why=bad_list ')
      e.ctrl.destroy()
    }
    {
      // Unequal positions for an ID between start halves
      const e = makeDiagEnv()
      const t0 = e.getClock()
      const a0 = e.mkTouch(1, 100, 200, e.elA), b0 = e.mkTouch(2, 100, 260, e.elB)
      const a0Shifted = e.mkTouch(1, 101, 200, e.elA)
      e.win.emit('touchstart', { isTrusted: true, timeStamp: t0, touches: [a0, b0], changedTouches: [a0] })
      e.win.emit('touchstart', { isTrusted: true, timeStamp: t0, touches: [a0Shifted, b0], changedTouches: [b0] })
      e.advance(60)
      const t1 = e.getClock()
      e.win.emit('touchend', { isTrusted: true, timeStamp: t1, touches: [], changedTouches: [e.mkTouch(1, 260, 200, e.elA)] })
      e.win.emit('touchend', { isTrusted: true, timeStamp: t1, touches: [], changedTouches: [e.mkTouch(2, 260, 260, e.elB)] })
      await e.flush()
      expect(e.traversed).toEqual([])
      expect(e.lines[1]).toContain('ph=idle why=bad_list ')
      e.ctrl.destroy()
    }
    {
      // Duplicate changed ID & target mismatch on start
      const e = makeDiagEnv()
      const t0 = e.getClock()
      const a0 = e.mkTouch(1, 100, 200, e.elA), b0 = e.mkTouch(2, 100, 260, e.elB)
      e.win.emit('touchstart', { isTrusted: true, timeStamp: t0, touches: [a0, b0], changedTouches: [a0] })
      e.win.emit('touchstart', { isTrusted: true, timeStamp: t0, touches: [a0, b0], changedTouches: [a0] })
      e.win.emit('touchend', { isTrusted: true, timeStamp: t0 + 20, touches: [], changedTouches: [a0] })
      expect(e.lines[1]).toContain('ph=idle why=bad_list ')
      e.advance(1100)
      const t2 = e.getClock()
      const c0 = e.mkTouch(3, 100, 200, e.elA), d0 = e.mkTouch(4, 100, 260, e.elB)
      const d0WrongT = e.mkTouch(4, 100, 260, e.elCtrl)
      e.win.emit('touchstart', { isTrusted: true, timeStamp: t2, touches: [c0, d0], changedTouches: [c0] })
      e.win.emit('touchstart', { isTrusted: true, timeStamp: t2, touches: [c0, d0WrongT], changedTouches: [d0WrongT] })
      e.win.emit('touchend', { isTrusted: true, timeStamp: t2 + 20, touches: [], changedTouches: [c0] })
      expect(e.lines[2]).toContain('ph=idle why=bad_list ')
      expect(e.traversed).toEqual([])
      e.ctrl.destroy()
    }
    {
      // End join: unequal timeStamp (1 ms), wrong target, duplicate end ID, and NEVER infer endpoint from a move!
      const runBadEnd = async (finish: (e: ReturnType<typeof makeDiagEnv>, tEnd: number) => void) => {
        const e = makeDiagEnv()
        const a0 = e.mkTouch(1, 100, 200, e.elA), b0 = e.mkTouch(2, 100, 260, e.elB)
        e.win.emit('touchstart', { isTrusted: true, timeStamp: e.getClock(), touches: [a0, b0], changedTouches: [a0, b0] })
        e.advance(40)
        // Move both 180 px right (already past minDist!) so inferring from move would falsely traverse!
        const am = e.mkTouch(1, 280, 200, e.elA), bm = e.mkTouch(2, 280, 260, e.elB)
        e.win.emit('touchmove', { isTrusted: true, timeStamp: e.getClock(), touches: [am, bm] })
        e.advance(20)
        finish(e, e.getClock())
        await e.flush()
        const out = { traversed: [...e.traversed], line1: e.lines[1] ?? '' }
        e.ctrl.destroy()
        return out
      }
      // Unequal timeStamp (1 ms) on end
      const skewEnd = await runBadEnd((e, t) => {
        e.win.emit('touchend', { isTrusted: true, timeStamp: t, touches: [], changedTouches: [e.mkTouch(1, 280, 200, e.elA)] })
        e.win.emit('touchend', { isTrusted: true, timeStamp: t + 1, touches: [], changedTouches: [e.mkTouch(2, 280, 260, e.elB)] })
      })
      expect(skewEnd.traversed).toEqual([])
      expect(skewEnd.line1).toContain('ph=trk why=bad_end ')
      // Wrong target on 2nd end half
      const wrongTargetEnd = await runBadEnd((e, t) => {
        e.win.emit('touchend', { isTrusted: true, timeStamp: t, touches: [], changedTouches: [e.mkTouch(1, 280, 200, e.elA)] })
        e.win.emit('touchend', { isTrusted: true, timeStamp: t, touches: [], changedTouches: [e.mkTouch(2, 280, 260, e.elA)] })
      })
      expect(wrongTargetEnd.traversed).toEqual([])
      expect(wrongTargetEnd.line1).toContain('ph=trk why=bad_end ')
      // Duplicate end ID
      const dupEnd = await runBadEnd((e, t) => {
        e.win.emit('touchend', { isTrusted: true, timeStamp: t, touches: [], changedTouches: [e.mkTouch(1, 280, 200, e.elA)] })
        e.win.emit('touchend', { isTrusted: true, timeStamp: t, touches: [], changedTouches: [e.mkTouch(1, 280, 200, e.elA)] })
      })
      expect(dupEnd.traversed).toEqual([])
      expect(dupEnd.line1).toContain('ph=trk why=bad_end ')
      // Orphaned 0/1 end followed by interleaving move (never infers B's final position from move!)
      const inferMove = await runBadEnd((e, t) => {
        e.win.emit('touchend', { isTrusted: true, timeStamp: t, touches: [], changedTouches: [e.mkTouch(1, 280, 200, e.elA)] })
        e.win.emit('touchmove', { isTrusted: true, timeStamp: t, touches: [e.mkTouch(2, 280, 260, e.elB)] })
      })
      expect(inferMove.traversed).toEqual([])
      expect(inferMove.line1).toContain('ph=trk why=bad_end ')
    }

    // 4. Phase bounds: start join INACTIVE outside idle (tracking/rejected -> extra_start, never re-tracks); end join INACTIVE outside tracking (rejected/one/idle)
    {
      const e = makeDiagEnv()
      // Rejected state: 2/1 + 2/1 must NOT start tracking!
      const s0 = e.mkTouch(1, 100, 200, e.elCtrl), s1 = e.mkTouch(2, 100, 260, e.elB)
      e.win.emit('touchstart', { isTrusted: true, timeStamp: e.getClock(), touches: [s0, s1], changedTouches: [s0, s1] })
      const t2 = e.getClock() + 10
      const p0 = e.mkTouch(3, 100, 200, e.elA), p1 = e.mkTouch(4, 100, 260, e.elB)
      e.win.emit('touchstart', { isTrusted: true, timeStamp: t2, touches: [p0, p1], changedTouches: [p0] })
      e.win.emit('touchstart', { isTrusted: true, timeStamp: t2, touches: [p0, p1], changedTouches: [p1] })
      const t3 = t2 + 60
      e.win.emit('touchend', { isTrusted: true, timeStamp: t3, touches: [], changedTouches: [e.mkTouch(3, 280, 200, e.elA)] })
      e.win.emit('touchend', { isTrusted: true, timeStamp: t3, touches: [], changedTouches: [e.mkTouch(4, 280, 260, e.elB)] })
      await e.flush()
      expect(e.traversed).toEqual([])
      expect(e.lines[1]).toContain('ph=idle why=target_ctrl ')
      e.ctrl.destroy()
    }
    {
      // Tracking state: extra 2/1 + 2/1 rejects with extra_start instead of resetting/re-joining!
      const e = makeDiagEnv()
      const a0 = e.mkTouch(1, 100, 200, e.elA), b0 = e.mkTouch(2, 100, 260, e.elB)
      e.win.emit('touchstart', { isTrusted: true, timeStamp: e.getClock(), touches: [a0, b0], changedTouches: [a0, b0] })
      const t2 = e.getClock() + 10
      const c0 = e.mkTouch(3, 100, 200, e.elA), d0 = e.mkTouch(4, 100, 260, e.elB)
      e.win.emit('touchstart', { isTrusted: true, timeStamp: t2, touches: [c0, d0], changedTouches: [c0] })
      e.win.emit('touchstart', { isTrusted: true, timeStamp: t2, touches: [c0, d0], changedTouches: [d0] })
      const t3 = t2 + 60
      e.win.emit('touchend', { isTrusted: true, timeStamp: t3, touches: [], changedTouches: [e.mkTouch(3, 280, 200, e.elA)] })
      e.win.emit('touchend', { isTrusted: true, timeStamp: t3, touches: [], changedTouches: [e.mkTouch(4, 280, 260, e.elB)] })
      await e.flush()
      expect(e.traversed).toEqual([])
      expect(e.lines[1]).toContain('ph=trk why=extra_start ')
      e.ctrl.destroy()
    }
    {
      // Lifting state: 0/1 end finishes staggered lift cleanly without holding for a second 0/1!
      const e = makeDiagEnv()
      const a0 = e.mkTouch(1, 100, 200, e.elA), b0 = e.mkTouch(2, 100, 260, e.elB)
      e.win.emit('touchstart', { isTrusted: true, timeStamp: e.getClock(), touches: [a0, b0], changedTouches: [a0, b0] })
      e.advance(60)
      const ae = e.mkTouch(1, 260, 200, e.elA), be = e.mkTouch(2, 260, 260, e.elB)
      e.win.emit('touchend', { isTrusted: true, timeStamp: e.getClock(), touches: [ae], changedTouches: [be] })
      e.advance(10)
      e.win.emit('touchend', { isTrusted: true, timeStamp: e.getClock(), touches: [], changedTouches: [ae] })
      await e.flush()
      expect(e.traversed).toEqual(['k0'])
      e.ctrl.destroy()
    }

    // 5. Earlier veto on first 2/1 half never overwritten (target_ctrl, sel, route_draft) + single getRouteRefusal + dispatch checks (token/snap_pos)
    {
      const e = makeDiagEnv()
      e.setRouteWhy('route_draft')
      e.resetRouteRefusalCalls()
      const t0 = e.getClock()
      const a0 = e.mkTouch(1, 100, 200, e.elA), b0 = e.mkTouch(2, 100, 260, e.elB)
      e.win.emit('touchstart', { isTrusted: true, timeStamp: t0, touches: [a0, b0], changedTouches: [a0] })
      e.win.emit('touchstart', { isTrusted: true, timeStamp: t0, touches: [a0, b0], changedTouches: [b0] })
      e.advance(60)
      const t1 = e.getClock()
      e.win.emit('touchend', { isTrusted: true, timeStamp: t1, touches: [], changedTouches: [e.mkTouch(1, 260, 200, e.elA)] })
      e.win.emit('touchend', { isTrusted: true, timeStamp: t1, touches: [], changedTouches: [e.mkTouch(2, 260, 260, e.elB)] })
      expect(e.getRouteRefusalCalls()).toBe(1)
      expect(e.lines[1]).toContain('ph=idle why=route_draft ')
      expect(e.traversed).toEqual([])
      e.ctrl.destroy()
    }
    {
      // Dispatch check (entry token changed before joined 0/1+0/1 end -> disp/token)
      const e = makeDiagEnv()
      const t0 = e.getClock()
      const a0 = e.mkTouch(1, 100, 200, e.elA), b0 = e.mkTouch(2, 100, 260, e.elB)
      e.win.emit('touchstart', { isTrusted: true, timeStamp: t0, touches: [a0, b0], changedTouches: [a0] })
      e.win.emit('touchstart', { isTrusted: true, timeStamp: t0, touches: [a0, b0], changedTouches: [b0] })
      e.setToken('owner\x00changed')
      e.advance(60)
      const t1 = e.getClock()
      e.win.emit('touchend', { isTrusted: true, timeStamp: t1, touches: [], changedTouches: [e.mkTouch(1, 260, 200, e.elA)] })
      e.win.emit('touchend', { isTrusted: true, timeStamp: t1, touches: [], changedTouches: [e.mkTouch(2, 260, 260, e.elB)] })
      expect(e.traversed).toEqual([])
      expect(e.lines[1]).toContain('ph=disp why=token ')
      e.ctrl.destroy()
    }

    // 6. Interruptions clear pending start and pending end; fresh start after orphaned 0/1 end works immediately!
    {
      const e = makeDiagEnv()
      // Interruption on pending start: blur clears pending 2/1; subsequent fresh split swipe succeeds
      const t0 = e.getClock()
      const a0 = e.mkTouch(1, 100, 200, e.elA), b0 = e.mkTouch(2, 100, 260, e.elB)
      e.win.emit('touchstart', { isTrusted: true, timeStamp: t0, touches: [a0, b0], changedTouches: [a0] })
      e.win.emit('blur')
      expect(e.lines[1]).toContain('why=reset_blur ')
      e.advance(1100)
      const t1 = e.getClock()
      const c0 = e.mkTouch(3, 100, 200, e.elA), d0 = e.mkTouch(4, 100, 260, e.elB)
      e.win.emit('touchstart', { isTrusted: true, timeStamp: t1, touches: [c0, d0], changedTouches: [c0] })
      e.win.emit('touchstart', { isTrusted: true, timeStamp: t1, touches: [c0, d0], changedTouches: [d0] })
      e.advance(60)
      // Orphaned zero-active 0/1 end (only c lifts; d's end never arrives!)
      e.win.emit('touchend', { isTrusted: true, timeStamp: e.getClock(), touches: [], changedTouches: [e.mkTouch(3, 260, 200, e.elA)] })
      expect(e.traversed).toEqual([])
      // Fresh split start arrives right after the orphaned 0/1 end -> flushes old bad_end and new swipe traverses!
      e.advance(1100)
      const t2 = e.getClock()
      const f0 = e.mkTouch(5, 100, 200, e.elA), g0 = e.mkTouch(6, 100, 260, e.elB)
      e.win.emit('touchstart', { isTrusted: true, timeStamp: t2, touches: [f0, g0], changedTouches: [f0] })
      e.win.emit('touchstart', { isTrusted: true, timeStamp: t2, touches: [f0, g0], changedTouches: [g0] })
      e.advance(60)
      const t3 = e.getClock()
      e.win.emit('touchend', { isTrusted: true, timeStamp: t3, touches: [], changedTouches: [e.mkTouch(5, 260, 200, e.elA)] })
      e.win.emit('touchend', { isTrusted: true, timeStamp: t3, touches: [], changedTouches: [e.mkTouch(6, 260, 260, e.elB)] })
      await e.flush()
      expect(e.traversed).toEqual(['k0'])
      expect(e.lines[2]).toContain('ph=trk why=bad_end ')
      // 3rd pair finished 60 ms after pair 2 flushed (< 1000 ms minGapMs), so traversal succeeded while diagnostic suppressed line 3
      e.ctrl.destroy()
      expect(e.lines[3]).toBe('swipe1 close why=end ts=5 te=3 p=3 rec=2 sup=1')
    }
    {
      // Scroll & touchcancel on pending start and pending end
      const e = makeDiagEnv()
      const t0 = e.getClock()
      const a0 = e.mkTouch(1, 100, 200, e.elA), b0 = e.mkTouch(2, 100, 260, e.elB)
      e.win.emit('touchstart', { isTrusted: true, timeStamp: t0, touches: [a0, b0], changedTouches: [a0] })
      e.win.emit('scroll', { timeStamp: t0 })
      e.win.emit('touchend', { isTrusted: true, timeStamp: t0 + 10, touches: [], changedTouches: [a0] })
      expect(e.lines[1]).toContain('why=scroll ')
      expect(e.lines[1]).toContain('sc=1 ')
      e.advance(1100)
      const t1 = e.getClock()
      const c0 = e.mkTouch(3, 100, 200, e.elA), d0 = e.mkTouch(4, 100, 260, e.elB)
      e.win.emit('touchstart', { isTrusted: true, timeStamp: t1, touches: [c0, d0], changedTouches: [c0] })
      e.win.emit('touchstart', { isTrusted: true, timeStamp: t1, touches: [c0, d0], changedTouches: [d0] })
      e.advance(50)
      e.win.emit('touchend', { isTrusted: true, timeStamp: e.getClock(), touches: [], changedTouches: [e.mkTouch(3, 260, 200, e.elA)] })
      e.win.emit('scroll', { timeStamp: e.getClock() })
      expect(e.lines[2]).toContain('ph=trk why=scroll ')
      expect(e.lines[2]).toContain('sc=1 ')
      e.advance(1100)
      const t2 = e.getClock()
      const f0 = e.mkTouch(5, 100, 200, e.elA), g0 = e.mkTouch(6, 100, 260, e.elB)
      e.win.emit('touchstart', { isTrusted: true, timeStamp: t2, touches: [f0, g0], changedTouches: [f0] })
      e.win.emit('touchstart', { isTrusted: true, timeStamp: t2, touches: [f0, g0], changedTouches: [g0] })
      e.advance(50)
      e.win.emit('touchend', { isTrusted: true, timeStamp: e.getClock(), touches: [], changedTouches: [e.mkTouch(5, 260, 200, e.elA)] })
      e.win.emit('touchcancel', { isTrusted: true, timeStamp: e.getClock(), touches: [] })
      expect(e.lines[3]).toContain('ph=trk why=cancel ')
      expect(e.lines[3]).toContain('c=1 ')
      expect(e.traversed).toEqual([])
      e.ctrl.destroy()
    }
  })
})

test('onCommit fires once on committed fulfillment for fromPair only while current, visible, and at targetKey', async () => {
  class CommitTarget {
    listeners = new Map<string, EventListener[]>()
    addEventListener(type: string, fn: EventListener) {
      const list = this.listeners.get(type) ?? []
      list.push(fn)
      this.listeners.set(type, list)
    }
    removeEventListener(type: string, fn: EventListener) {
      const list = this.listeners.get(type)
      if (list) this.listeners.set(type, list.filter(x => x !== fn))
    }
    emit(type: string, ev: Record<string, unknown>) {
      for (const fn of [...(this.listeners.get(type) ?? [])]) fn({ type, ...ev } as unknown as Event)
    }
  }
  const hadElement = 'Element' in globalThis
  const prevElement = (globalThis as Record<string, unknown>).Element
  if (!hadElement) (globalThis as Record<string, unknown>).Element = class Element {}
  try {
    const makeCommitEnv = () => {
      let clock = 1000
      let curKey = 'k1'
      let curIdx = 1
      let commits = 0
      let mode: 'advance' | 'unchanged' | 'missing' | 'throw' | 'reject-both' | 'split-reject-fin' | 'hold' = 'advance'
      let resolveHeld: (() => void) | null = null
      let advanceHeld = true
      const el = Object.assign(new (globalThis as unknown as { Element: new () => object }).Element(), {
        isConnected: true, parentElement: null, scrollWidth: 390, clientWidth: 390,
        closest: () => null, _inRoot: true,
      })
      const root = { contains: (n: unknown) => !!(n as { _inRoot?: boolean })?._inRoot } as unknown as HTMLElement
      const doc = Object.assign(new CommitTarget(), {
        visibilityState: 'visible',
        body: { scrollLeft: 0, scrollTop: 0 },
        documentElement: { scrollLeft: 0, scrollTop: 0 },
      })
      const entries = [
        { key: 'k0', index: 0, url: 'https://olcan.com/', sameDocument: true },
        { key: 'k1', index: 1, url: 'https://olcan.com/#cur', sameDocument: true },
        { key: 'k2', index: 2, url: 'https://olcan.com/#fwd', sameDocument: true },
      ]
      const nav: NavigationLike = {
        get currentEntry() { return { key: curKey, index: curIdx } },
        entries: () => entries,
        traverseTo: (key: string) => {
          const target = entries.find(e => e.key === key)
          if (mode === 'throw') throw new Error('boom')
          if (mode === 'missing') {
            if (target) { curKey = target.key; curIdx = target.index }
            return { finished: Promise.resolve() }
          }
          if (mode === 'reject-both') {
            return { committed: Promise.reject(new Error('c')), finished: Promise.reject(new Error('f')) }
          }
          if (mode === 'split-reject-fin') {
            if (target) { curKey = target.key; curIdx = target.index }
            return { committed: Promise.resolve(), finished: Promise.reject(new Error('f')) }
          }
          if (mode === 'hold') {
            const p = new Promise<void>(r => {
              resolveHeld = () => {
                if (advanceHeld && target) { curKey = target.key; curIdx = target.index }
                r()
              }
            })
            return { committed: p, finished: p }
          }
          if (mode === 'advance' && target) { curKey = target.key; curIdx = target.index }
          return { committed: Promise.resolve(), finished: Promise.resolve() }
        },
      }
      const win = Object.assign(new CommitTarget(), {
        location: { origin: 'https://olcan.com' },
        navigation: nav,
        visualViewport: Object.assign(new CommitTarget(), { offsetLeft: 0, offsetTop: 0, scale: 1 }),
          scrollX: 0, scrollY: 0,
          getSelection: () => ({ isCollapsed: true }),
          getComputedStyle: () => ({ overflowX: 'visible' }),
        })
        const ctrl = createShellSwipeController({
          win: win as unknown as Window,
          doc: doc as unknown as Document,
          getContentRoot: () => root,
          canSwipe: () => true,
          getEntryToken: () => `${curKey}:${curIdx}`,
          now: () => clock,
          onCommit: () => { commits++ },
        })
        const swipe = (dir: -1 | 1) => {
          const dx = dir === -1 ? 90 : -90
          const a0 = { identifier: 1, clientX: 150, clientY: 200, target: el }
          const b0 = { identifier: 2, clientX: 150, clientY: 260, target: el }
          win.emit('touchstart', { isTrusted: true, timeStamp: clock, touches: [a0, b0], changedTouches: [a0, b0] })
          clock += 40
          const a1 = { identifier: 1, clientX: 150 + dx, clientY: 200, target: el }
          const b1 = { identifier: 2, clientX: 150 + dx, clientY: 260, target: el }
          win.emit('touchmove', { isTrusted: true, timeStamp: clock, touches: [a1, b1] })
          clock += 20
          win.emit('touchend', { isTrusted: true, timeStamp: clock, touches: [], changedTouches: [a1, b1] })
          clock += 100
        }
        const flush = async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve() }
        return {
          win, doc, ctrl, swipe, flush,
          takeCommits: () => { const n = commits; commits = 0; return n },
          setMode: (m: typeof mode) => { mode = m },
          resetPos: () => { curKey = 'k1'; curIdx = 1 },
          release: (adv = true) => { advanceHeld = adv; resolveHeld?.(); resolveHeld = null },
        }
      }

      // 1. Positive pair advancing to targetKey fires once
      const e = makeCommitEnv()
      e.swipe(-1)
      await e.flush()
      expect(e.takeCommits()).toBe(1)

      // 2. Unchanged currentEntry stays silent
      e.resetPos(); e.setMode('unchanged')
      e.swipe(-1)
      await e.flush()
      expect(e.takeCommits()).toBe(0)

      // 3. Missing committed, throw, and rejected committed stay silent
      for (const bad of ['missing', 'throw', 'reject-both'] as const) {
        e.resetPos(); e.setMode(bad)
        e.swipe(-1)
        await e.flush()
        expect(e.takeCommits(), bad).toBe(0)
      }

      // 4. Split commit/finish: committed fires once, later finished rejection leaves cue alone
      e.resetPos(); e.setMode('split-reject-fin')
      e.swipe(-1)
      await e.flush()
      expect(e.takeCommits()).toBe(1)

      // 5. Programmatic traverse stays silent even when targetKey advances
      e.resetPos(); e.setMode('advance')
      expect(e.ctrl.traverse(-1)).toBe(true)
      await e.flush()
      expect(e.takeCommits()).toBe(0)

      // 6. Held committed resolved while hidden stays silent
      e.resetPos(); e.setMode('hold')
      e.swipe(-1)
      e.doc.visibilityState = 'hidden'
      e.release(true)
      await e.flush()
      expect(e.takeCommits()).toBe(0)
      e.doc.visibilityState = 'visible'

      // 7. Held committed resolved after pagehide (stale busyId) stays silent
      e.resetPos(); e.setMode('hold')
      e.swipe(-1)
      e.win.emit('pagehide', {})
      e.release(true)
      await e.flush()
      expect(e.takeCommits()).toBe(0)

      // 8. Held committed resolved after destroy() stays silent
      e.resetPos(); e.setMode('hold')
      e.swipe(-1)
      e.ctrl.destroy()
      e.release(true)
      await e.flush()
      expect(e.takeCommits()).toBe(0)
    } finally {
      if (!hadElement) delete (globalThis as Record<string, unknown>).Element
      else (globalThis as Record<string, unknown>).Element = prevElement
    }
})

const TODO_ROW_SELECTOR = '.todoer-widget > .list > .list-item-container[data-id] > .list-item'
const TODO_LIST_SELECTOR = '.todoer-widget > .list'

function makeTodoMarkEnv(opts: { watch?: boolean } = {}) {
  let clock = 1000
  let styleReads = 0
  const traversed: string[] = []
  const reasons: SwipeReason[] = []
  const vv = Object.assign(new DiagFakeTarget(), { scale: 1, offsetLeft: 0, offsetTop: 0 })
  const body = { scrollLeft: 0, scrollTop: 100 }
  const de = { scrollLeft: 0, scrollTop: 0 }

  const matchesSimple = (
    el: { tag: string; classes: Set<string>; attrs: Record<string, string> },
    raw: string,
  ): boolean => {
    const s = raw.trim()
    if (!s || /\s|>|\+|~/.test(s) || s.includes(':not(')) return false
    let rest = s
    const tagM = /^[a-z]+/i.exec(rest)
    if (tagM) {
      if (el.tag !== tagM[0].toLowerCase()) return false
      rest = rest.slice(tagM[0].length)
    }
    while (rest) {
      if (rest.startsWith('.')) {
        const m = /^\.([a-z0-9_-]+)/i.exec(rest)
        if (!m || !el.classes.has(m[1])) return false
        rest = rest.slice(m[0].length)
      } else if (rest.startsWith('[')) {
        const m = /^\[([a-z0-9_-]+)(?:="([^"]*)")?\]/i.exec(rest)
        if (!m || !(m[1] in el.attrs)) return false
        if (m[2] !== undefined && el.attrs[m[1]] !== m[2]) return false
        rest = rest.slice(m[0].length)
      } else return false
    }
    return true
  }

  type FakeElOpts = {
    inRoot?: boolean
    tag?: string
    classes?: string[]
    attrs?: Record<string, string>
    parent?: HTMLElement | null
    todoRow?: boolean
    todoList?: boolean
    overflowX?: string
    scrollWidth?: number
    clientWidth?: number
  }
  const makeEl = (cfg: FakeElOpts = {}) => {
    const el = Object.create(Element.prototype) as Record<string, unknown>
    const shape = {
      tag: (cfg.tag ?? 'p').toLowerCase(),
      classes: new Set(cfg.classes ?? []),
      attrs: cfg.attrs ?? {},
    }
    const matchesSel = (sel: string): boolean =>
      sel.split(',').some(part => {
        const s = part.trim()
        if (s === TODO_ROW_SELECTOR) return !!cfg.todoRow
        if (s === TODO_LIST_SELECTOR) return !!cfg.todoList
        return matchesSimple(shape, s)
      })
    el.isConnected = true
    el.parentElement = cfg.parent ?? null
    el.scrollWidth = cfg.scrollWidth ?? 390
    el.clientWidth = cfg.clientWidth ?? 390
    el._overflowX = cfg.overflowX ?? 'visible'
    el._inRoot = cfg.inRoot ?? true
    el.matches = matchesSel
    el.closest = (sel: string) => {
      for (
        let cur: Record<string, unknown> | null = el;
        cur;
        cur = (cur.parentElement as Record<string, unknown> | null) ?? null
      ) {
        if (typeof cur.matches === 'function' && (cur.matches as (q: string) => boolean)(sel)) {
          return cur
        }
      }
      return null
    }
    return el as unknown as HTMLElement
  }

  const root = {
    contains: (n: unknown) => !!(n as { _inRoot?: boolean })?._inRoot,
  } as unknown as HTMLElement
  const nav: NavigationLike = {
    currentEntry: { key: 'k1', index: 1 },
    entries: () => [
      { key: 'k0', index: 0, url: 'https://olcan.com/', sameDocument: true },
      { key: 'k1', index: 1, url: 'https://olcan.com/#cur', sameDocument: true },
      { key: 'k2', index: 2, url: 'https://olcan.com/#fwd', sameDocument: true },
    ],
    traverseTo: (key: string) => {
      traversed.push(key)
      return { committed: Promise.resolve(), finished: Promise.resolve() }
    },
  }
  const doc = Object.assign(new DiagFakeTarget(), {
    visibilityState: 'visible',
    body,
    documentElement: de,
  })
  const win = Object.assign(new DiagFakeTarget(), {
    location: { origin: 'https://olcan.com' },
    navigation: nav,
    visualViewport: vv,
    scrollX: 0,
    scrollY: 0,
    getSelection: () => ({ isCollapsed: true }),
    getComputedStyle: (el: { _overflowX?: string }) => {
      styleReads++
      return { overflowX: el._overflowX ?? 'visible' }
    },
    ...(opts.watch ? { _todoer_touch_watch: { disarmed: false, gen: 1 } } : {}),
  })
  const ctrl = createShellSwipeController({
    win: win as unknown as Window,
    doc: doc as unknown as Document,
    getContentRoot: () => root,
    canSwipe: () => true,
    getEntryToken: () => 'owner\x00k1\x001\x000\x001\x000\x00https://olcan.com/',
    now: () => clock,
    observer: {
      onTouch: (_type, _te, _prev, _next, _time, _arr, _ts, _ch, why) => {
        if (why) reasons.push(why)
      },
    },
  })

  const mkTouch = (id: number, x: number, y: number, target: unknown) => ({
    identifier: id,
    clientX: x,
    clientY: y,
    target,
  })
  const swipeRight = (t1: HTMLElement, t2: HTMLElement = t1, simultaneous = false) => {
    const a0 = mkTouch(1, 100, 200, t1)
    const b0 = mkTouch(2, 100, 260, t2)
    if (simultaneous) {
      win.emit('touchstart', { isTrusted: true, timeStamp: clock, touches: [a0, b0], changedTouches: [a0, b0] })
    } else {
      win.emit('touchstart', { isTrusted: true, timeStamp: clock, touches: [a0], changedTouches: [a0] })
      clock += 10
      win.emit('touchstart', { isTrusted: true, timeStamp: clock, touches: [a0, b0], changedTouches: [b0] })
    }
    clock += 50
    win.emit('touchmove', {
      isTrusted: true,
      timeStamp: clock,
      touches: [mkTouch(1, 140, 200, t1), mkTouch(2, 140, 260, t2)],
    })
    clock += 50
    const a2 = mkTouch(1, 180, 200, t1)
    const b2 = mkTouch(2, 180, 260, t2)
    win.emit('touchmove', { isTrusted: true, timeStamp: clock, touches: [a2, b2] })
    clock += 20
    win.emit('touchend', { isTrusted: true, timeStamp: clock, touches: [], changedTouches: [a2, b2] })
  }
  const splitSwipeRight = (t1: HTMLElement, t2: HTMLElement) => {
    const ts0 = clock
    const a0 = mkTouch(1, 100, 200, t1)
    const b0 = mkTouch(2, 100, 260, t2)
    win.emit('touchstart', { isTrusted: true, timeStamp: ts0, touches: [a0, b0], changedTouches: [a0] })
    win.emit('touchstart', { isTrusted: true, timeStamp: ts0, touches: [a0, b0], changedTouches: [b0] })
    clock += 60
    const a2 = mkTouch(1, 180, 200, t1)
    const b2 = mkTouch(2, 180, 260, t2)
    win.emit('touchmove', { isTrusted: true, timeStamp: clock, touches: [a2, b2] })
    clock += 20
    win.emit('touchend', { isTrusted: true, timeStamp: clock, touches: [], changedTouches: [a2, b2] })
  }
  const flush = async () => {
    for (let i = 0; i < 4; i++) await Promise.resolve()
  }

  return {
    win, doc, vv, ctrl, makeEl, mkTouch, swipeRight, splitSwipeRight, traversed, reasons, flush,
    getClock: () => clock,
    advance: (ms: number) => { clock += ms },
    getStyleReads: () => styleReads,
    resetStyleReads: () => { styleReads = 0 },
  }
}

test('todo row mark: allows swipe with either or both fingers on a guarded row mark (simultaneous, staggered, and split)', async () => {
  await withFakeElement(async () => {
    const e = makeTodoMarkEnv({ watch: true })
    const content = e.makeEl({ tag: 'p' })
    const row1 = e.makeEl({ tag: 'div', classes: ['list-item'], todoRow: true })
    const row2 = e.makeEl({ tag: 'div', classes: ['list-item'], todoRow: true })
    const mark1 = e.makeEl({ tag: 'mark', classes: ['label'], parent: row1 })
    const mark2 = e.makeEl({ tag: 'mark', parent: row2 })
    const markChild = e.makeEl({ tag: 'span', parent: mark1 })

    e.swipeRight(mark1, content)
    await e.flush()
    e.swipeRight(content, mark1)
    await e.flush()
    e.swipeRight(mark1, mark2, true)
    await e.flush()
    e.swipeRight(markChild, mark1)
    await e.flush()
    e.splitSwipeRight(mark1, content)
    await e.flush()
    expect(e.traversed).toEqual(['k0', 'k0', 'k0', 'k0', 'k0'])
    e.ctrl.destroy()
  })
})

test('todo row mark: rejects row mark without _todoer_touch_watch', async () => {
  await withFakeElement(async () => {
    const e = makeTodoMarkEnv({ watch: false })
    const content = e.makeEl({ tag: 'p' })
    const row = e.makeEl({ tag: 'div', classes: ['list-item'], todoRow: true })
    const mark = e.makeEl({ tag: 'mark', classes: ['label'], parent: row })

    e.swipeRight(mark, content)
    e.swipeRight(content, mark)
    e.swipeRight(mark, mark, true)
    await e.flush()
    expect(e.traversed).toEqual([])
    expect(e.reasons).toEqual(['target_ctrl', 'target_ctrl', 'target_ctrl'])
    e.ctrl.destroy()
  })
})

test('todo row mark: keeps unrelated marks, other controls, and nested links excluded even with watch', async () => {
  await withFakeElement(async () => {
    const e = makeTodoMarkEnv({ watch: true })
    const content = e.makeEl({ tag: 'p' })
    const row = e.makeEl({ tag: 'div', classes: ['list-item'], todoRow: true })
    const unrelatedMark = e.makeEl({ tag: 'mark', classes: ['label'] })
    const plainListItem = e.makeEl({ tag: 'div', classes: ['list-item'] })
    const nonTodoListItemMark = e.makeEl({ tag: 'mark', parent: plainListItem })
    const rowButton = e.makeEl({ tag: 'button', parent: row })
    const clickableMark = e.makeEl({ tag: 'mark', attrs: { _clickable: '' }, parent: row })
    const foldButton = e.makeEl({ tag: 'button', classes: ['lc-fold'] })
    const linkInRow = e.makeEl({ tag: 'a', attrs: { href: 'https://example.com' }, parent: row })
    const markInLink = e.makeEl({ tag: 'mark', parent: linkInRow })
    const markInRow = e.makeEl({ tag: 'mark', parent: row })
    const linkInMark = e.makeEl({ tag: 'a', attrs: { href: 'https://example.com' }, parent: markInRow })

    for (const bad of [unrelatedMark, nonTodoListItemMark, rowButton, clickableMark, foldButton, markInLink, linkInMark]) {
      e.swipeRight(bad, content)
      e.swipeRight(content, bad)
    }
    await e.flush()
    expect(e.traversed).toEqual([])
    expect(e.reasons).toEqual(Array(14).fill('target_ctrl'))
    e.ctrl.destroy()
  })
})

test('todo row mark: admitted row mark still enforces horizontal scrolling ancestor check', async () => {
  await withFakeElement(async () => {
    const e = makeTodoMarkEnv({ watch: true })
    const content = e.makeEl({ tag: 'p' })
    const scroller = e.makeEl({ tag: 'div', overflowX: 'auto', scrollWidth: 600, clientWidth: 390 })
    const row = e.makeEl({ tag: 'div', classes: ['list-item'], todoRow: true, parent: scroller })
    const mark = e.makeEl({ tag: 'mark', classes: ['label'], parent: row })

    e.resetStyleReads()
    e.swipeRight(mark, content)
    await e.flush()
    expect(e.traversed).toEqual([])
    expect(e.reasons).toEqual(['target_hscroll'])
    expect(e.getStyleReads()).toBeGreaterThan(0)
    e.ctrl.destroy()
  })
})

test('todo row mark: split start with excluded contact second is rejected', async () => {
  await withFakeElement(async () => {
    const e = makeTodoMarkEnv({ watch: true })
    const row = e.makeEl({ tag: 'div', classes: ['list-item'], todoRow: true })
    const rowMark = e.makeEl({ tag: 'mark', classes: ['label'], parent: row })
    const unrelatedMark = e.makeEl({ tag: 'mark', classes: ['label'] })
    const rowButton = e.makeEl({ tag: 'button', parent: row })
    const linkInRow = e.makeEl({ tag: 'a', attrs: { href: 'https://example.com' }, parent: row })
    const markInLink = e.makeEl({ tag: 'mark', parent: linkInRow })

    for (const excluded of [unrelatedMark, rowButton, markInLink]) {
      e.splitSwipeRight(rowMark, excluded)
    }
    await e.flush()
    expect(e.traversed).toEqual([])
    expect(e.reasons).toEqual(['target_ctrl', 'target_ctrl', 'target_ctrl'])
    e.ctrl.destroy()
  })
})

test('todo choice veto: untrusted choose on todo list before pairing rejects swipe after cancellation and allows fresh recovery', async () => {
  await withFakeElement(async () => {
    const e = makeTodoMarkEnv({ watch: true })
    const content = e.makeEl({ tag: 'p' })
    const todoList = e.makeEl({ tag: 'div', classes: ['list'], todoList: true })
    const row = e.makeEl({ tag: 'div', classes: ['list-item'], todoRow: true, parent: todoList })
    const rowMark = e.makeEl({ tag: 'mark', classes: ['label'], parent: row })

    const replayChooseThenCancel = (t1: HTMLElement) => {
      const a0 = e.mkTouch(1, 50, 200, t1)
      e.win.emit('touchstart', { isTrusted: true, timeStamp: e.getClock(), touches: [a0], changedTouches: [a0] })
      e.advance(20)
      e.win.emit('touchmove', { isTrusted: true, timeStamp: e.getClock(), touches: [e.mkTouch(1, 61, 200, t1)] })
      e.win.emit('choose', { isTrusted: false, target: todoList })
      e.advance(20)
      const a1 = e.mkTouch(1, 55, 200, t1)
      e.win.emit('touchmove', { isTrusted: true, timeStamp: e.getClock(), touches: [a1] })
      // Drag cancelled by nonprimary pointerdown before finger 2 touchstart pairs
      e.win.emit('unchoose', { isTrusted: false, target: todoList })
      e.win.emit('end', { isTrusted: false, target: todoList })
      e.advance(30)
      const b0 = e.mkTouch(2, 55, 260, content)
      e.win.emit('touchstart', { isTrusted: true, timeStamp: e.getClock(), touches: [a1, b0], changedTouches: [b0] })
      e.advance(50)
      const a2 = e.mkTouch(1, 135, 200, t1)
      const b2 = e.mkTouch(2, 135, 260, content)
      e.win.emit('touchmove', { isTrusted: true, timeStamp: e.getClock(), touches: [a2, b2] })
      e.advance(20)
      e.win.emit('touchend', { isTrusted: true, timeStamp: e.getClock(), touches: [], changedTouches: [a2, b2] })
    }

    replayChooseThenCancel(content)
    replayChooseThenCancel(rowMark)
    await e.flush()
    expect(e.traversed, 'choose before pairing vetoes both plain-row and row-mark swipes').toEqual([])

    // Fresh recovery after veto succeeds on both row mark and plain text
    e.swipeRight(rowMark, content)
    await e.flush()
    e.swipeRight(content, content)
    await e.flush()
    expect(e.traversed).toEqual(['k0', 'k0'])

    const chooseHandlers = e.win.listeners.get('choose') ?? []
    expect(chooseHandlers.length, 'choose registered once').toBe(1)
    expect(chooseHandlers[0].opt, 'choose passive capture').toEqual({ capture: true, passive: true })
    e.ctrl.destroy()
    for (const hs of e.win.listeners.values()) expect(hs).toEqual([])
  })
})

test('todo choice veto: ignores choose from unrelated elements and choose while idle', async () => {
  await withFakeElement(async () => {
    const e = makeTodoMarkEnv({ watch: true })
    const content = e.makeEl({ tag: 'p' })
    const todoList = e.makeEl({ tag: 'div', classes: ['list'], todoList: true })
    const otherList = e.makeEl({ tag: 'div', classes: ['list'] })

    // choose on todo list while idle does not wedge next swipe
    e.win.emit('choose', { isTrusted: false, target: todoList })
    e.swipeRight(content, content)
    await e.flush()
    expect(e.traversed).toEqual(['k0'])

    // choose on another element (even with .list class) or non-Element during phase 'one' does not veto
    const a0 = e.mkTouch(1, 100, 200, content)
    const b0 = e.mkTouch(2, 100, 260, content)
    e.win.emit('touchstart', { isTrusted: true, timeStamp: e.getClock(), touches: [a0], changedTouches: [a0] })
    e.win.emit('choose', { isTrusted: false, target: otherList })
    e.win.emit('choose', { isTrusted: false, target: null })
    e.advance(10)
    e.win.emit('touchstart', { isTrusted: true, timeStamp: e.getClock(), touches: [a0, b0], changedTouches: [b0] })
    e.advance(50)
    const a2 = e.mkTouch(1, 180, 200, content)
    const b2 = e.mkTouch(2, 180, 260, content)
    e.win.emit('touchmove', { isTrusted: true, timeStamp: e.getClock(), touches: [a2, b2] })
    e.advance(20)
    e.win.emit('touchend', { isTrusted: true, timeStamp: e.getClock(), touches: [], changedTouches: [a2, b2] })
    await e.flush()
    expect(e.traversed).toEqual(['k0', 'k0'])

    e.ctrl.destroy()
  })
})

function makeCueSpy(cfg: { throwShow?: boolean; returnFalse?: boolean; throwUpdate?: boolean; throwHide?: boolean } = {}) {
  const shows: SwipeCueShow[] = []
  const updates: number[] = []
  let hides = 0
  let visible = false
  const view: SwipeCueView = {
    show(c) {
      if (cfg.throwShow) throw new Error('cue-show-boom')
      if (cfg.returnFalse) return false
      shows.push(c)
      visible = true
      return true
    },
    update(p) {
      if (cfg.throwUpdate) throw new Error('cue-update-boom')
      updates.push(p)
    },
    hide() {
      hides++
      visible = false
      if (cfg.throwHide) throw new Error('cue-hide-boom')
    },
  }
  return { view, shows, updates, getHides: () => hides, isVisible: () => visible }
}

test('swipe cue: reveals once at 20 px with 3:1 ratio in tracking only, uses slower-finger progress and clamps, shrinks on retreat and clears past maxRev', async () => {
  await withFakeElement(async () => {
    let reveals = 0
    const cue = makeCueSpy()
    const e = makeDiagEnv({ withDiag: false, cue: cue.view, onReveal: () => { reveals++ } })
    const startPair = (x = 150) => {
      const a = e.mkTouch(1, x, 200, e.elA), b = e.mkTouch(2, x, 260, e.elB)
      e.win.emit('touchstart', { isTrusted: true, timeStamp: e.getClock(), touches: [a, b], changedTouches: [a, b] })
      return x
    }
    const movePair = (x0: number, dxa: number, dya: number, dxb = dxa, dyb = dya) => {
      e.advance(20)
      e.win.emit('touchmove', {
        isTrusted: true,
        timeStamp: e.getClock(),
        touches: [e.mkTouch(1, x0 + dxa, 200 + dya, e.elA), e.mkTouch(2, x0 + dxb, 260 + dyb, e.elB)],
      })
    }
    const endPair = async (x0: number, dx: number, dy = 0) => {
      e.advance(10)
      const a = e.mkTouch(1, x0 + dx, 200 + dy, e.elA), b = e.mkTouch(2, x0 + dx, 260 + dy, e.elB)
      e.win.emit('touchend', { isTrusted: true, timeStamp: e.getClock(), touches: [], changedTouches: [a, b] })
      await e.flush()
    }

    // Single-finger ('one') move >= 20 px stays completely silent
    const one0 = e.mkTouch(9, 150, 200, e.elA)
    e.win.emit('touchstart', { isTrusted: true, timeStamp: e.getClock(), touches: [one0], changedTouches: [one0] })
    e.advance(20)
    e.win.emit('touchmove', { isTrusted: true, timeStamp: e.getClock(), touches: [e.mkTouch(9, 185, 200, e.elA)] })
    e.win.emit('touchend', { isTrusted: true, timeStamp: e.getClock(), touches: [], changedTouches: [e.mkTouch(9, 185, 200, e.elA)] })
    expect({ shows: cue.shows.length, reveals, entries: e.getEntriesCalls(), timers: e.timers.length }).toEqual({ shows: 0, reveals: 0, entries: 0, timers: 0 })

    // Pairing, < 20 px, one finger short, and ratio failure (< 3 * maxAbsY) do not reveal; (21, 7) reveals once
    let x0 = startPair()
    expect({ shows: cue.shows.length, reveals, entries: e.getEntriesCalls(), timers: e.timers.length }).toEqual({ shows: 0, reveals: 0, entries: 0, timers: 0 })
    movePair(x0, 19, 0)
    movePair(x0, 25, 0, 19, 0)
    movePair(x0, 20, 7)
    expect({ shows: cue.shows.length, reveals, visible: cue.isVisible() }).toEqual({ shows: 0, reveals: 0, visible: false })
    movePair(x0, 21, 7)
    expect(cue.shows).toEqual([{ side: -1, backText: '1', fwdText: '1', backTone: 'ok', fwdTone: null, progress: 1 / 40 }])
    expect({ reveals, entries: e.getEntriesCalls(), visible: cue.isVisible() }).toEqual({ reveals: 1, entries: 1, visible: true })
    await endPair(x0, 21, 7)

    // Slower-finger progress (48 / 40 -> 0.5), unchanged/clamped moves skip writes, direct jump to 60 shows 1 immediately
    x0 = startPair()
    movePair(x0, 20, 0)
    expect(cue.shows[1]).toEqual({ side: -1, backText: '1', fwdText: '1', backTone: 'ok', fwdTone: null, progress: 0 })
    expect(cue.updates).toEqual([])
    movePair(x0, 48, 0, 40, 0)
    expect(cue.updates).toEqual([0.5])
    movePair(x0, 52, 0, 40, 0) // faster finger moves, slower unchanged -> zero write
    expect(cue.updates).toEqual([0.5])
    movePair(x0, 60, 0)
    movePair(x0, 80, 0) // clamped at 1 -> zero write
    expect(cue.updates).toEqual([0.5, 1])
    expect(reveals).toBe(2)
    await endPair(x0, 80, 0)

    x0 = startPair()
    movePair(x0, 60, 0)
    expect(cue.shows[2].progress).toBe(1)
    expect(cue.updates).toEqual([0.5, 1])
    await endPair(x0, 60, 0)

    // Retreat from (70, 23) to (60, 0) survives 10 px retreat and shrinks below remembered 69 px ratio; 59 rejects and clears
    x0 = startPair()
    movePair(x0, 70, 23)
    expect(cue.shows[3].progress).toBe(1)
    movePair(x0, 60, 0)
    expect(cue.updates[2]).toBeCloseTo(40 / 49, 10)
    expect(cue.isVisible()).toBe(true)
    movePair(x0, 59, 0)
    expect(cue.isVisible()).toBe(false)
    expect(e.timers.at(-1)?.cleared).toBe(true)
    await endPair(x0, 59, 0)

    // Physical left lights right Forward (+1) with tint on forward side only
    x0 = startPair(250)
    movePair(x0, -30, 0)
    expect(cue.shows[4]).toEqual({ side: 1, backText: '1', fwdText: '1', backTone: null, fwdTone: 'ok', progress: 0.25 })
    await endPair(x0, -30, 0)
    e.ctrl.destroy()
  })
})

test('swipe cue: counts both sides from one snapshot across holes, missing keys, cross-document, disallowed roots, 99+ cap, known zero, and unknown', async () => {
  await withFakeElement(async () => {
    const revealOnce = (cfg: Parameters<typeof makeDiagEnv>[0], dx = 25, secondDx = 45) => {
      let reveals = 0
      const cue = makeCueSpy()
      const e = makeDiagEnv({ withDiag: false, ...cfg, cue: cue.view, onReveal: () => { reveals++ } })
      const a0 = e.mkTouch(1, 150, 200, e.elA), b0 = e.mkTouch(2, 150, 260, e.elB)
      e.win.emit('touchstart', { isTrusted: true, timeStamp: e.getClock(), touches: [a0, b0], changedTouches: [a0, b0] })
      e.advance(20)
      e.win.emit('touchmove', { isTrusted: true, timeStamp: e.getClock(), touches: [e.mkTouch(1, 150 + dx, 200, e.elA), e.mkTouch(2, 150 + dx, 260, e.elB)] })
      e.advance(20)
      e.win.emit('touchmove', { isTrusted: true, timeStamp: e.getClock(), touches: [e.mkTouch(1, 150 + secondDx, 200, e.elA), e.mkTouch(2, 150 + secondDx, 260, e.elB)] })
      const out = { show: cue.shows[0], reveals, entries: e.getEntriesCalls() }
      e.ctrl.destroy()
      return out
    }

    // Sparse hole on back, missing key on forward, repeats & fragments counted, single entries() snapshot across moves
    const sparse: NavEntryLike[] = [
      { key: 'k0', index: 0, url: 'https://olcan.com/', sameDocument: true },
      { key: 'k1', index: 1, url: 'https://olcan.com/', sameDocument: true },
      { key: 'k2', index: 2, url: 'https://olcan.com/#a', sameDocument: true },
      { key: 'k3', index: 3, url: 'https://olcan.com/#a', sameDocument: true },
      { key: 'k4', index: 4, url: 'https://olcan.com/', sameDocument: true },
      { key: 'k5', index: 5, url: 'https://olcan.com/#b', sameDocument: true },
      { key: '', index: 6, url: 'https://olcan.com/#c', sameDocument: true },
      { key: 'k7', index: 7, url: 'https://olcan.com/#d', sameDocument: true },
    ]
    delete sparse[1]
    const rSparse = revealOnce({ navEntries: sparse, curEntry: { key: 'k4', index: 4 } })
    expect(rSparse).toEqual({
      show: { side: -1, backText: '2', fwdText: '1', backTone: 'ok', fwdTone: null, progress: 0.125 },
      reveals: 1,
      entries: 1,
    })

    // Cross-document on back, disallowed root on forward -> known zero, red tint on selected side only, onReveal fires
    const rZero = revealOnce({
      navEntries: [
        { key: 'k0', index: 0, url: 'https://olcan.com/', sameDocument: false },
        { key: 'k1', index: 1, url: 'https://olcan.com/', sameDocument: true },
        { key: 'k2', index: 2, url: 'https://olcan.com/other', sameDocument: true },
      ],
      curEntry: { key: 'k1', index: 1 },
    })
    expect(rZero.show).toEqual({ side: -1, backText: '0', fwdText: '0', backTone: 'no', fwdTone: null, progress: 0.125 })
    expect(rZero.reveals).toBe(1)

    // 100th entry cap: 105 valid back -> '99+' (stops at 100th without reading slot 0), 99 valid fwd -> '99'
    let farReads = 0
    const capEntries: NavEntryLike[] = Array.from({ length: 205 }, (_, i) => ({
      key: `k${i}`, index: i, url: `https://olcan.com/#p${i}`, sameDocument: true,
    }))
    Object.defineProperty(capEntries, 0, {
      enumerable: true, configurable: true,
      get() { farReads++; return { key: 'k0', index: 0, url: 'https://olcan.com/', sameDocument: true } },
    })
    const rCap = revealOnce({ navEntries: capEntries, curEntry: { key: 'k105', index: 105 } })
    expect(rCap.show).toEqual({ side: -1, backText: '99+', fwdText: '99', backTone: 'ok', fwdTone: null, progress: 0.125 })
    expect(farReads).toBe(0)

    // Unknown ('?', neutral tone, onReveal still fires): missing API, out-of-range, empty key, hole at current, mismatch, throwing entries
    const holeCur: NavEntryLike[] = [{ key: 'k0', index: 0, url: 'https://olcan.com/', sameDocument: true }]
    delete holeCur[0]
    const unknowns: Array<Parameters<typeof makeDiagEnv>[0]> = [
      { navMode: 'missing' },
      { curEntry: { key: 'k9', index: 9 } },
      { curEntry: { key: '', index: 1 } },
      { navEntries: holeCur, curEntry: { key: 'k0', index: 0 } },
      { curEntry: { key: 'wrong', index: 1 } },
      { throwingEntries: true },
    ]
    for (const cfg of unknowns) {
      const r = revealOnce(cfg)
      expect(r.show).toEqual({ side: -1, backText: '?', fwdText: '?', backTone: null, fwdTone: null, progress: 0.125 })
      expect(r.reveals).toBe(1)
    }
  })
})

test('swipe cue: arms one hide timer for remaining 500 ms, ignores stale expiry, hides at first trusted lift, and clears on all interrupts', async () => {
  await withFakeElement(async () => {
    // 1. Remaining 500 ms timer: expiry hides without rearming or discarding token; exact 500 ms lift still traverses
    {
      let reveals = 0
      const cue = makeCueSpy()
      const e = makeDiagEnv({ withDiag: false, cue: cue.view, onReveal: () => { reveals++ } })
      const a0 = e.mkTouch(1, 100, 200, e.elA), b0 = e.mkTouch(2, 100, 260, e.elB)
      e.win.emit('touchstart', { isTrusted: true, timeStamp: e.getClock(), touches: [a0, b0], changedTouches: [a0, b0] })
      e.advance(120)
      e.win.emit('touchmove', { isTrusted: true, timeStamp: e.getClock(), touches: [e.mkTouch(1, 130, 200, e.elA), e.mkTouch(2, 130, 260, e.elB)] })
      expect(e.timers.length).toBe(1)
      expect(e.timers[0].at).toBe(10_500)
      e.advance(379)
      expect(cue.isVisible()).toBe(true)
      e.advance(1) // exact 500 ms -> expires
      expect(cue.isVisible()).toBe(false)
      expect(e.timers.length).toBe(1) // not rearmed
      expect(reveals).toBe(1)
      // Further move and lift at exact 500 ms do not re-show, yet lift still qualifies and traverses
      const a1 = e.mkTouch(1, 175, 200, e.elA), b1 = e.mkTouch(2, 175, 260, e.elB)
      e.win.emit('touchmove', { isTrusted: true, timeStamp: e.getClock(), touches: [a1, b1] })
      expect(cue.shows.length).toBe(1)
      expect(cue.updates.length).toBe(0)
      expect(e.timers.length).toBe(1)
      e.win.emit('touchend', { isTrusted: true, timeStamp: e.getClock(), touches: [], changedTouches: [a1, b1] })
      await e.flush()
      expect(e.traversed).toEqual(['k0'])
      e.ctrl.destroy()
    }

    // 2. Stale timer callback from pair 1 is inert on pair 2
    {
      const cue = makeCueSpy()
      const e = makeDiagEnv({ withDiag: false, delayTimers: true, cue: cue.view })
      const a0 = e.mkTouch(1, 100, 200, e.elA), b0 = e.mkTouch(2, 100, 260, e.elB)
      e.win.emit('touchstart', { isTrusted: true, timeStamp: e.getClock(), touches: [a0, b0], changedTouches: [a0, b0] })
      e.advance(30)
      e.win.emit('touchmove', { isTrusted: true, timeStamp: e.getClock(), touches: [e.mkTouch(1, 130, 200, e.elA), e.mkTouch(2, 130, 260, e.elB)] })
      const staleTimer = e.timers[0]
      e.win.emit('touchend', { isTrusted: true, timeStamp: e.getClock(), touches: [], changedTouches: [e.mkTouch(1, 130, 200, e.elA), e.mkTouch(2, 130, 260, e.elB)] })
      e.advance(50)
      const c0 = e.mkTouch(3, 100, 200, e.elA), d0 = e.mkTouch(4, 100, 260, e.elB)
      e.win.emit('touchstart', { isTrusted: true, timeStamp: e.getClock(), touches: [c0, d0], changedTouches: [c0, d0] })
      e.advance(30)
      e.win.emit('touchmove', { isTrusted: true, timeStamp: e.getClock(), touches: [e.mkTouch(3, 130, 200, e.elA), e.mkTouch(4, 130, 260, e.elB)] })
      expect(cue.isVisible()).toBe(true)
      staleTimer.fn()
      expect(cue.isVisible()).toBe(true)
      expect(e.timers[1].cleared).toBe(false)
      e.ctrl.destroy()
    }

    // 3. First trusted lift hides immediately before early returns (split 0/1->0/1 and staggered 1/1->0/1); untrusted lift ignored
    for (const mode of ['split', 'staggered'] as const) {
      const cue = makeCueSpy()
      const e = makeDiagEnv({ withDiag: false, cue: cue.view })
      const a0 = e.mkTouch(1, 100, 200, e.elA), b0 = e.mkTouch(2, 100, 260, e.elB)
      e.win.emit('touchstart', { isTrusted: true, timeStamp: e.getClock(), touches: [a0, b0], changedTouches: [a0, b0] })
      e.advance(40)
      const a1 = e.mkTouch(1, 175, 200, e.elA), b1 = e.mkTouch(2, 175, 260, e.elB)
      e.win.emit('touchmove', { isTrusted: true, timeStamp: e.getClock(), touches: [a1, b1] })
      expect(cue.isVisible()).toBe(true)
      e.win.emit('touchend', { isTrusted: false, timeStamp: e.getClock(), touches: [], changedTouches: [a1] })
      expect(cue.isVisible()).toBe(true)
      e.advance(10)
      if (mode === 'split') {
        const ts = e.getClock()
        e.win.emit('touchend', { isTrusted: true, timeStamp: ts, touches: [], changedTouches: [a1] })
        expect(cue.isVisible()).toBe(false)
        expect(e.timers[0].cleared).toBe(true)
        expect(e.traversed).toEqual([])
        e.win.emit('touchend', { isTrusted: true, timeStamp: ts, touches: [], changedTouches: [b1] })
      } else {
        e.win.emit('touchend', { isTrusted: true, timeStamp: e.getClock(), touches: [a1], changedTouches: [b1] })
        expect(cue.isVisible()).toBe(false)
        expect(e.timers[0].cleared).toBe(true)
        expect(e.traversed).toEqual([])
        e.advance(10)
        e.win.emit('touchend', { isTrusted: true, timeStamp: e.getClock(), touches: [], changedTouches: [a1] })
      }
      await e.flush()
      expect(e.traversed).toEqual(['k0'])
      e.ctrl.destroy()
    }

    // 4. Clearing on rejection, cancel, scroll, viewport scroll/resize, blur, popstate, compositionstart, pagehide, visibilitychange, destroy
    const interrupts: Array<(e: ReturnType<typeof makeDiagEnv>) => void> = [
      e => {
        const t3 = e.mkTouch(3, 150, 320, e.elA)
        e.win.emit('touchstart', { isTrusted: true, timeStamp: e.getClock(), touches: [e.mkTouch(1, 130, 200, e.elA), e.mkTouch(2, 130, 260, e.elB), t3], changedTouches: [t3] })
      },
      e => e.win.emit('touchcancel', { isTrusted: true, touches: [] }),
      e => e.win.emit('scroll', { timeStamp: e.getClock() }),
      e => e.vv.emit('scroll', { timeStamp: e.getClock() }),
      e => e.vv.emit('resize', { timeStamp: e.getClock() }),
      e => e.win.emit('blur'),
      e => e.win.emit('popstate'),
      e => e.win.emit('compositionstart'),
      e => e.win.emit('pagehide'),
      e => { e.doc.visibilityState = 'hidden'; e.doc.emit('visibilitychange') },
      e => e.ctrl.destroy(),
    ]
    for (const fire of interrupts) {
      const cue = makeCueSpy()
      const e = makeDiagEnv({ withDiag: false, cue: cue.view })
      const a0 = e.mkTouch(1, 100, 200, e.elA), b0 = e.mkTouch(2, 100, 260, e.elB)
      e.win.emit('touchstart', { isTrusted: true, timeStamp: e.getClock(), touches: [a0, b0], changedTouches: [a0, b0] })
      e.advance(30)
      e.win.emit('touchmove', { isTrusted: true, timeStamp: e.getClock(), touches: [e.mkTouch(1, 130, 200, e.elA), e.mkTouch(2, 130, 260, e.elB)] })
      expect(cue.isVisible()).toBe(true)
      fire(e)
      expect(cue.isVisible()).toBe(false)
      expect(e.timers[0].cleared).toBe(true)
      e.ctrl.destroy()
    }
  })
})

test('swipe cue: isolates preview, timer, and reveal-callback failures, respects hidden/failed display, and allows lift-only swipe without preview', async () => {
  await withFakeElement(async () => {
    const runPair = async (e: ReturnType<typeof makeDiagEnv>, moves: number[], dxEnd: number) => {
      const a0 = e.mkTouch(1, 150, 200, e.elA), b0 = e.mkTouch(2, 150, 260, e.elB)
      e.win.emit('touchstart', { isTrusted: true, timeStamp: e.getClock(), touches: [a0, b0], changedTouches: [a0, b0] })
      for (const dx of moves) {
        e.advance(20)
        e.win.emit('touchmove', { isTrusted: true, timeStamp: e.getClock(), touches: [e.mkTouch(1, 150 + dx, 200, e.elA), e.mkTouch(2, 150 + dx, 260, e.elB)] })
      }
      e.advance(20)
      const a1 = e.mkTouch(1, 150 + dxEnd, 200, e.elA), b1 = e.mkTouch(2, 150 + dxEnd, 260, e.elB)
      e.win.emit('touchend', { isTrusted: true, timeStamp: e.getClock(), touches: [], changedTouches: [a1, b1] })
      await e.flush()
    }

    // 1. Throwing cue.show: clears timer, cleans up via hide, skips onReveal, no retry, traversal and onCommit still succeed
    {
      let reveals = 0, commits = 0
      const cue = makeCueSpy({ throwShow: true })
      const e = makeDiagEnv({ withDiag: false, advanceCurrentEntry: true, cue: cue.view, onReveal: () => { reveals++ }, onCommit: () => { commits++ } })
      await runPair(e, [25, 50], 75)
      expect({ reveals, commits, traversed: e.traversed, hides: cue.getHides(), timerCleared: e.timers[0]?.cleared }).toEqual({
        reveals: 0, commits: 1, traversed: ['k0'], hides: 1, timerCleared: true,
      })
      e.ctrl.destroy()
    }

    // 2. cue.show returning false: cleans up, skips onReveal, traversal still succeeds
    {
      let reveals = 0, commits = 0
      const cue = makeCueSpy({ returnFalse: true })
      const e = makeDiagEnv({ withDiag: false, advanceCurrentEntry: true, cue: cue.view, onReveal: () => { reveals++ }, onCommit: () => { commits++ } })
      await runPair(e, [25, 50], 75)
      expect({ reveals, commits, traversed: e.traversed, hides: cue.getHides(), timerCleared: e.timers[0]?.cleared }).toEqual({
        reveals: 0, commits: 1, traversed: ['k0'], hides: 1, timerCleared: true,
      })
      e.ctrl.destroy()
    }

    // 3. Throwing cue.update: cleans up and lets traversal succeed
    {
      let reveals = 0, commits = 0
      const cue = makeCueSpy({ throwUpdate: true })
      const e = makeDiagEnv({ withDiag: false, advanceCurrentEntry: true, cue: cue.view, onReveal: () => { reveals++ }, onCommit: () => { commits++ } })
      await runPair(e, [25, 50], 75)
      expect({ reveals, commits, traversed: e.traversed, visible: cue.isVisible() }).toEqual({
        reveals: 1, commits: 1, traversed: ['k0'], visible: false,
      })
      e.ctrl.destroy()
    }

    // 4. Throwing timer: skips cue.show and onReveal, lets traversal succeed
    {
      let reveals = 0, commits = 0
      const cue = makeCueSpy()
      const e = makeDiagEnv({ withDiag: false, throwingTimer: true, advanceCurrentEntry: true, cue: cue.view, onReveal: () => { reveals++ }, onCommit: () => { commits++ } })
      await runPair(e, [25, 50], 75)
      expect({ shows: cue.shows.length, reveals, commits, traversed: e.traversed }).toEqual({
        shows: 0, reveals: 0, commits: 1, traversed: ['k0'],
      })
      e.ctrl.destroy()
    }

    // 5. Throwing onReveal: cue stays visible and updates, traversal and onCommit still succeed
    {
      let reveals = 0, commits = 0
      const cue = makeCueSpy()
      const e = makeDiagEnv({
        withDiag: false, advanceCurrentEntry: true, cue: cue.view,
        onReveal: () => { reveals++; throw new Error('reveal-boom') },
        onCommit: () => { commits++ },
      })
      await runPair(e, [25, 50], 75)
      expect({ reveals, commits, updates: cue.updates, traversed: e.traversed, visible: cue.isVisible() }).toEqual({
        reveals: 1, commits: 1, updates: [0.75], traversed: ['k0'], visible: false,
      })
      e.ctrl.destroy()
    }

    // 6. Hidden document: no show, no timer, no onReveal
    {
      let reveals = 0
      const cue = makeCueSpy()
      const e = makeDiagEnv({ withDiag: false, cue: cue.view, onReveal: () => { reveals++ } })
      e.doc.visibilityState = 'hidden'
      await runPair(e, [30], 75)
      expect({ shows: cue.shows.length, timers: e.timers.length, reveals }).toEqual({ shows: 0, timers: 0, reveals: 0 })
      e.ctrl.destroy()
    }

    // 7. Lift-only swipe succeeds without preview or onReveal, firing onCommit once
    {
      let reveals = 0, commits = 0
      const cue = makeCueSpy()
      const e = makeDiagEnv({ withDiag: false, advanceCurrentEntry: true, cue: cue.view, onReveal: () => { reveals++ }, onCommit: () => { commits++ } })
      await runPair(e, [], 80)
      expect({ shows: cue.shows.length, reveals, commits, traversed: e.traversed }).toEqual({
        shows: 0, reveals: 0, commits: 1, traversed: ['k0'],
      })
      e.ctrl.destroy()
    }

    // 8. Refused lift after reveal (0 forward neighbor): onReveal once, onCommit zero, cue hidden
    {
      let reveals = 0, commits = 0
      const cue = makeCueSpy()
      const e = makeDiagEnv({ withDiag: false, navMode: 'back-only', advanceCurrentEntry: true, cue: cue.view, onReveal: () => { reveals++ }, onCommit: () => { commits++ } })
      await runPair(e, [-30, -60], -75)
      expect({ shows: cue.shows.length, side: cue.shows[0]?.side, tone: cue.shows[0]?.fwdTone, reveals, commits, traversed: e.traversed, visible: cue.isVisible() }).toEqual({
        shows: 1, side: 1, tone: 'no', reveals: 1, commits: 0, traversed: [], visible: false,
      })
      e.ctrl.destroy()
    }

    // 9. Absent cue view: no onReveal, no timers, no extra entries() scan
    {
      let reveals = 0, commits = 0
      const e = makeDiagEnv({ withDiag: false, advanceCurrentEntry: true, onReveal: () => { reveals++ }, onCommit: () => { commits++ } })
      await runPair(e, [30, 60], 75)
      expect({ reveals, commits, timers: e.timers.length, entries: e.getEntriesCalls(), traversed: e.traversed }).toEqual({
        reveals: 0, commits: 1, timers: 0, entries: 1, traversed: ['k0'],
      })
      e.ctrl.destroy()
    }
  })
})
