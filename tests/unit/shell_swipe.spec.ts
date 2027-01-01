import { expect, test } from '@playwright/test'
import {
  IDLE_SWIPE_STATE,
  SWIPE,
  createShellSwipeController,
  isAllowedSwipeTargetUrl,
  pickAdjacentSwipeEntry,
  stepSwipeSequence,
  type NavEntryLike,
  type NavigationLike,
  type RouteSwipeRefusal,
  type SwipeCueShow,
  type SwipeCueView,
  type SwipeDirection,
  type SwipeInput,
  type SwipeKind,
  type SwipeObserver,
  type SwipeReason,
  type SwipeState,
  type TouchSample,
} from '../../src/shell_swipe.js'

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
    name: 'exact 1000 ms duration from pair start -> Back (-1)',
    inputs: [
      down(100, [t(1, 100, 200), t(2, 100, 260)]),
      move(550, [t(1, 140, 200), t(2, 140, 260)]),
      move(980, [t(1, 170, 200), t(2, 170, 260)]),
      up(1100, [], [t(1, 170, 200), t(2, 170, 260)]),
    ],
    expected: [-1],
  },
  {
    name: '1001 ms duration from pair start -> ignored',
    inputs: [
      down(100, [t(1, 100, 200), t(2, 100, 260)]),
      move(550, [t(1, 140, 200), t(2, 140, 260)]),
      move(980, [t(1, 170, 200), t(2, 170, 260)]),
      up(1101, [], [t(1, 170, 200), t(2, 170, 260)]),
    ],
    expected: [],
  },
  {
    name: 'samples spanning 810 ms -> Back (-1)',
    inputs: [
      down(100, [t(1, 100, 200), t(2, 100, 260)]),
      move(400, [t(1, 140, 200), t(2, 140, 260)]),
      move(580, [t(1, 180, 200), t(2, 180, 260)]),
      up(910, [], [t(1, 180, 200), t(2, 180, 260)]),
    ],
    expected: [-1],
  },
  {
    name: 'samples spanning 1010 ms -> ignored, then fresh swipe succeeds',
    inputs: [
      down(100, [t(1, 100, 200), t(2, 100, 260)]),
      move(500, [t(1, 140, 200), t(2, 140, 260)]),
      move(900, [t(1, 180, 200), t(2, 180, 260)]),
      up(1110, [], [t(1, 180, 200), t(2, 180, 260)]),
      ...rightSwipe(75, 0, 160, 1200, 3, 4),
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
    const vv = Object.assign(new FakeTarget(), { width: 390, height: 844, scale: 1, offsetLeft: 0, offsetTop: 0 })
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
      innerWidth: 390,
      innerHeight: 844,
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

    // Review 47 timing replay: event timestamps span 1010 ms while handlers run within 65 ms -> refused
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
      a.advance(25) // handler clock elapsed = 65 ms, event timeStamp elapsed = 1010 ms
      a.win.emit('touchend', { isTrusted: true, timeStamp: ts0 + 1010, touches: [], changedTouches: [q1, q2] })
      expect(a.traversed.length, 'event timeStamp spanning 1010 ms refused despite 65 ms handler time').toBe(before)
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

    // Scroll then return to exact original offset with expired cooldown, completed 250 ms write, and still-valid gesture duration (< 1000 ms) -> ONLY scroll latch rejects
    {
      const before = a.traversed.length
      const p1 = a.mkTouch(1, 100, 200), p2 = a.mkTouch(2, 100, 260)
      a.win.emit('touchstart', { isTrusted: true, timeStamp: a.getClock(), touches: [p1, p2], changedTouches: [p1, p2] })
      a.advance(20)
      a.body.scrollTop = 125
      a.win.emit('scroll', { timeStamp: a.getClock() })
      a.setCanSwipe(false) // simulate 250 ms historyUpdatePending armed by scroll
      a.body.scrollTop = 100
      a.advance(260) // +280 ms total (< 1000 ms maxMs), +260 ms since scroll (> 150 ms cooldown, > 250 ms write)
      a.setCanSwipe(true) // 250 ms write completed before lift
      const m1 = a.mkTouch(1, 180, 200), m2 = a.mkTouch(2, 180, 260)
      a.win.emit('touchmove', { isTrusted: true, timeStamp: a.getClock(), touches: [m1, m2] })
      a.advance(20) // +300 ms total (< 1000 ms)
      a.win.emit('touchend', { isTrusted: true, timeStamp: a.getClock(), touches: [], changedTouches: [m1, m2] })
      expect(a.traversed.length, 'scroll latch still rejects after write completes and cooldown expires inside 1000 ms').toBe(before)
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
  expect(stepReasons([down(0, [t(1, 100, 200), t(2, 100, 260)]), move(1001, [t(1, 180, 200), t(2, 180, 260)]), up(1020, [], [t(1, 180, 200), t(2, 180, 260)])]).reasons).toEqual(['max_ms'])
  expect(stepReasons([down(0, [t(1, 100, 200), t(2, 160, 200)]), move(40, [t(1, 88, 200), t(2, 172, 200)]), up(80, [], [t(1, 180, 200), t(2, 240, 200)])]).reasons).toEqual(['sep'])
  expect(stepReasons([down(0, [t(1, 100, 200), t(2, 100, 300)]), move(40, [t(1, 110, 200), t(2, 90, 300)]), up(80, [], [t(1, 180, 200), t(2, 180, 300)])]).reasons).toEqual(['opp'])
  expect(stepReasons([down(0, [t(1, 100, 200), t(2, 100, 260)]), move(40, [t(1, 120, 224), t(2, 120, 284)]), up(80, [], [t(1, 180, 200), t(2, 180, 260)])]).reasons).toEqual(['vert'])
  expect(stepReasons([down(0, [t(1, 100, 200), t(2, 100, 260)]), move(50, [t(1, 170, 200), t(2, 170, 260)]), move(80, [t(1, 159, 200), t(2, 159, 260)]), up(100, [], [t(1, 180, 200), t(2, 180, 260)])]).reasons).toEqual(['rev'])
  expect(stepReasons([down(0, [t(1, 100, 200), t(2, 100, 260)]), move(60, [t(1, 150, 200), t(2, 150, 260)]), up(80, [], [t(1, 150, 200), t(2, 150, 260)])]).reasons).toEqual(['short'])
  // Reaches >= 60 px after (70, 22) and small 9 px pullback to (61, 20): passes stepContact, fails 3:1 ratio at lift
  expect(stepReasons([down(0, [t(1, 100, 200), t(2, 100, 260)]), move(50, [t(1, 170, 222), t(2, 170, 282)]), up(90, [], [t(1, 161, 220), t(2, 161, 280)])]).reasons).toEqual(['ratio'])
  // Staggered lift timing and drift (straight to idle)
  expect(stepReasons([down(0, [t(1, 100, 200), t(2, 100, 260)]), move(80, [t(1, 180, 200), t(2, 180, 260)]), up(100, [t(1, 180, 200)], [t(2, 180, 260)]), up(260, [], [t(1, 180, 200)])]).reasons).toEqual(['stagger_ms'])
  expect(stepReasons([down(0, [t(1, 100, 200), t(2, 100, 260)]), move(800, [t(1, 180, 200), t(2, 180, 260)]), up(850, [t(1, 180, 200)], [t(2, 180, 260)]), up(1000, [], [t(1, 180, 200)])])).toEqual({ state: IDLE_SWIPE_STATE, actions: [-1], reasons: [] })
  expect(stepReasons([down(0, [t(1, 100, 200), t(2, 100, 260)]), move(700, [t(1, 180, 200), t(2, 180, 260)]), up(800, [t(1, 180, 200)], [t(2, 180, 260)]), up(951, [], [t(1, 180, 200)])]).reasons).toEqual(['stagger_ms'])
  expect(stepReasons([down(0, [t(1, 100, 200), t(2, 100, 260)]), move(900, [t(1, 180, 200), t(2, 180, 260)]), up(950, [t(1, 180, 200)], [t(2, 180, 260)]), up(1001, [], [t(1, 180, 200)])]).reasons).toEqual(['max_ms'])
  expect(stepReasons([down(0, [t(1, 100, 200), t(2, 100, 260)]), move(800, [t(1, 180, 200), t(2, 180, 260)]), up(851, [t(1, 180, 200)], [t(2, 180, 260)]), up(1001, [], [t(1, 180, 200)])]).reasons).toEqual(['max_ms'])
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
  obs?: boolean
  throwingTimer?: boolean
  delayTimers?: boolean
  navMode?: 'both' | 'back-only' | 'none' | 'missing'
  navEntries?: readonly NavEntryLike[]
  curEntry?: NavEntryLike | null
  throwingEntries?: boolean
  advanceCurrentEntry?: boolean
  cue?: SwipeCueView
  onReveal?: () => void
  onCommit?: () => void
  useRouteRefusal?: boolean
  getRouteRefusal?: (kind?: SwipeKind) => RouteSwipeRefusal | null
} = {}) {
  let clock = 10_000
  let styleReads = 0
  let entriesCalls = 0
  let routeRefusalCalls = 0
  let tokenReads = 0
  let nowCalls = 0
  let routeWhy: RouteSwipeRefusal | null = null
  let routeRefusalFn = opts.getRouteRefusal ?? null
  const routeRefusalKinds: Array<SwipeKind | undefined> = []
  let canSwipeFlag = true
  let token = 'owner\x00k1\x001\x000\x001\x000\x00https://olcan.com/'
  let selCollapsed = true
  let throwTimer = !!opts.throwingTimer, throwClear = false, throwEntries = !!opts.throwingEntries, throwToken = false
  let traverseMode: 'ok' | 'same' | 'hold' | 'reject' | 'no-promise' | 'throw' = 'ok'
  let releaseHeld: (() => void) | null = null
  let nextTimerId = 1
  const timers: DiagTimerEntry[] = []
  const lines: string[] = []
  const traversed: string[] = []
  const vv = Object.assign(new DiagFakeTarget(), { width: 390, height: 844, scale: 1, offsetLeft: 0, offsetTop: 0 })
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
            if (throwEntries) throw new Error('entries-boom')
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
    innerWidth: 390,
    innerHeight: 844,
    visualViewport: vv,
    navigation: nav,
    scrollX: 0,
    scrollY: 0,
    getSelection: () => ({ isCollapsed: selCollapsed }),
    getComputedStyle: (el: { _overflowX?: string }) => { styleReads++; return { overflowX: el._overflowX ?? 'visible' } },
    setTimeout: (fn: () => void, ms: number) => {
      if (throwTimer) throw new Error('timer-boom')
      const entry: DiagTimerEntry = { id: nextTimerId++, at: clock + ms, fn, cleared: false }
      timers.push(entry)
      return entry.id
    },
    clearTimeout: (id: number) => { if (throwClear) throw new Error('clear-boom'); const f = timers.find(tm => tm.id === id); if (f) f.cleared = true },
  })

  const observer: SwipeObserver | null = opts.obs === false ? null : {
    onTouch: (_t, _e, _p, _n, _tm, _a, _ts, _ch, w) => { if (w) lines.push(w) },
    onCancel: () => { lines.push('cancel') },
    onScroll: k => { lines.push(k) },
    onReset: w => { lines.push(w) },
    onDispatch: (_p, w) => { lines.push(w) },
  }
  const readRouteRefusal = (kind?: SwipeKind): RouteSwipeRefusal | null => {
    routeRefusalCalls++
    routeRefusalKinds.push(kind)
    return routeRefusalFn ? routeRefusalFn(kind) : routeWhy
  }
  const ctrl = createShellSwipeController({
    win: win as unknown as Window,
    doc: doc as unknown as Document,
    getContentRoot: () => root,
    canSwipe: opts.useRouteRefusal === false ? () => canSwipeFlag : () => readRouteRefusal() === null,
    getRouteRefusal: opts.useRouteRefusal === false ? undefined : readRouteRefusal,
    getEntryToken: () => { tokenReads++; if (throwToken) throw new Error('token-boom'); return token },
    now: () => { nowCalls++; return clock },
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
    setRouteWhy: (r: RouteSwipeRefusal | null) => { routeWhy = r },
    setCanSwipe: (v: boolean) => { canSwipeFlag = v },
    setToken: (v: string) => { token = v },
    setSelCollapsed: (v: boolean) => { selCollapsed = v },
    setTraverseMode: (m: typeof traverseMode) => { traverseMode = m },
    setCurEntry: (v: NavEntryLike | null) => { curEntry = v },
    setFail: (f: { timer?: boolean; clear?: boolean; entries?: boolean; token?: boolean }) => {
      if (f.timer !== undefined) throwTimer = f.timer
      if (f.clear !== undefined) throwClear = f.clear
      if (f.entries !== undefined) throwEntries = f.entries
      if (f.token !== undefined) throwToken = f.token
    },
    releaseHeld: () => { releaseHeld?.(); releaseHeld = null },
    getStyleReads: () => styleReads,
    resetStyleReads: () => { styleReads = 0 },
    getEntriesCalls: () => entriesCalls,
    resetEntriesCalls: () => { entriesCalls = 0 },
    getRouteRefusalCalls: () => routeRefusalCalls,
    resetRouteRefusalCalls: () => { routeRefusalCalls = 0 },
    getRouteRefusalKinds: () => [...routeRefusalKinds],
    getTokenReads: () => tokenReads,
    resetTokenReads: () => { tokenReads = 0 },
    getNowCalls: () => nowCalls,
    resetNowCalls: () => { nowCalls = 0 },
  }
}

test('controller: single routeRefusal call per veto', async () => {
  await withFakeElement(async () => {
    const e = makeDiagEnv({ obs: false })
    e.swipe(90, 0, { target1: e.elOut })
    expect(e.traversed, 'outside the content root').toEqual([])
    e.win.emit('scroll', { timeStamp: e.getClock() })
    e.advance(149)
    e.swipe(90)
    expect(e.traversed, 'start 149 ms after scroll').toEqual([])
    e.win.emit('scroll', { timeStamp: e.getClock() })
    e.advance(150)
    e.swipe(90)
    expect(e.traversed, 'start 150 ms after scroll').toEqual(['k0'])
    e.ctrl.destroy()

    const eActive = makeDiagEnv()
    eActive.setRouteWhy('route_draft')
    eActive.resetRouteRefusalCalls()
    eActive.swipe(90)
    expect(eActive.getRouteRefusalCalls()).toBe(1)
    expect(eActive.lines).toEqual(['route_draft'])
    eActive.ctrl.destroy()

    const eExpired = makeDiagEnv({ obs: false })
    expect(eExpired.observer).toBeNull()
    eExpired.setRouteWhy('route_draft')
    eExpired.resetRouteRefusalCalls()
    eExpired.swipe(90)
    expect(eExpired.getRouteRefusalCalls()).toBe(1)
    eExpired.ctrl.destroy()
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
      e.ctrl.destroy()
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
      else if (e.lines[0] === 'bad_list') arrivalBadList++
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
      expect(e.lines).toContain('bad_list')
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
      expect(e.lines).toContain('bad_list')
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
      e.advance(1100)
      const t2 = e.getClock()
      const c0 = e.mkTouch(3, 100, 200, e.elA), d0 = e.mkTouch(4, 100, 260, e.elB)
      const d0WrongT = e.mkTouch(4, 100, 260, e.elCtrl)
      e.win.emit('touchstart', { isTrusted: true, timeStamp: t2, touches: [c0, d0], changedTouches: [c0] })
      e.win.emit('touchstart', { isTrusted: true, timeStamp: t2, touches: [c0, d0WrongT], changedTouches: [d0WrongT] })
      e.win.emit('touchend', { isTrusted: true, timeStamp: t2 + 20, touches: [], changedTouches: [c0] })
      expect(e.lines.filter(r => r === 'bad_list')).toHaveLength(2)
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
        const out = { traversed: [...e.traversed], line1: e.lines[0] ?? '' }
        e.ctrl.destroy()
        return out
      }
      // Unequal timeStamp (1 ms) on end
      const skewEnd = await runBadEnd((e, t) => {
        e.win.emit('touchend', { isTrusted: true, timeStamp: t, touches: [], changedTouches: [e.mkTouch(1, 280, 200, e.elA)] })
        e.win.emit('touchend', { isTrusted: true, timeStamp: t + 1, touches: [], changedTouches: [e.mkTouch(2, 280, 260, e.elB)] })
      })
      expect(skewEnd.traversed).toEqual([])
      expect(skewEnd.line1).toBe('bad_end')
      // Wrong target on 2nd end half
      const wrongTargetEnd = await runBadEnd((e, t) => {
        e.win.emit('touchend', { isTrusted: true, timeStamp: t, touches: [], changedTouches: [e.mkTouch(1, 280, 200, e.elA)] })
        e.win.emit('touchend', { isTrusted: true, timeStamp: t, touches: [], changedTouches: [e.mkTouch(2, 280, 260, e.elA)] })
      })
      expect(wrongTargetEnd.traversed).toEqual([])
      expect(wrongTargetEnd.line1).toBe('bad_end')
      // Duplicate end ID
      const dupEnd = await runBadEnd((e, t) => {
        e.win.emit('touchend', { isTrusted: true, timeStamp: t, touches: [], changedTouches: [e.mkTouch(1, 280, 200, e.elA)] })
        e.win.emit('touchend', { isTrusted: true, timeStamp: t, touches: [], changedTouches: [e.mkTouch(1, 280, 200, e.elA)] })
      })
      expect(dupEnd.traversed).toEqual([])
      expect(dupEnd.line1).toBe('bad_end')
      // Orphaned 0/1 end followed by interleaving move (never infers B's final position from move!)
      const inferMove = await runBadEnd((e, t) => {
        e.win.emit('touchend', { isTrusted: true, timeStamp: t, touches: [], changedTouches: [e.mkTouch(1, 280, 200, e.elA)] })
        e.win.emit('touchmove', { isTrusted: true, timeStamp: t, touches: [e.mkTouch(2, 280, 260, e.elB)] })
      })
      expect(inferMove.traversed).toEqual([])
      expect(inferMove.line1).toBe('bad_end')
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
      expect(e.lines).toContain('target_ctrl')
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
      expect(e.lines).toContain('extra_start')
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
      expect(e.lines).toContain('route_draft')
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
      expect(e.lines).toContain('token')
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
      expect(e.lines).toContain('reset_blur')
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
      expect(e.lines).toContain('bad_end')
      e.ctrl.destroy()
    }
    {
      // Scroll & touchcancel on pending start and pending end
      const e = makeDiagEnv()
      const t0 = e.getClock()
      const a0 = e.mkTouch(1, 100, 200, e.elA), b0 = e.mkTouch(2, 100, 260, e.elB)
      e.win.emit('touchstart', { isTrusted: true, timeStamp: t0, touches: [a0, b0], changedTouches: [a0] })
      e.win.emit('scroll', { timeStamp: t0 })
      e.win.emit('touchend', { isTrusted: true, timeStamp: t0 + 10, touches: [], changedTouches: [a0] })
      expect(e.lines).toEqual(['scroll'])
      e.advance(1100)
      const t1 = e.getClock()
      const c0 = e.mkTouch(3, 100, 200, e.elA), d0 = e.mkTouch(4, 100, 260, e.elB)
      e.win.emit('touchstart', { isTrusted: true, timeStamp: t1, touches: [c0, d0], changedTouches: [c0] })
      e.win.emit('touchstart', { isTrusted: true, timeStamp: t1, touches: [c0, d0], changedTouches: [d0] })
      e.advance(50)
      e.win.emit('touchend', { isTrusted: true, timeStamp: e.getClock(), touches: [], changedTouches: [e.mkTouch(3, 260, 200, e.elA)] })
      e.win.emit('scroll', { timeStamp: e.getClock() })

      e.advance(1100)
      const t2 = e.getClock()
      const f0 = e.mkTouch(5, 100, 200, e.elA), g0 = e.mkTouch(6, 100, 260, e.elB)
      e.win.emit('touchstart', { isTrusted: true, timeStamp: t2, touches: [f0, g0], changedTouches: [f0] })
      e.win.emit('touchstart', { isTrusted: true, timeStamp: t2, touches: [f0, g0], changedTouches: [g0] })
      e.advance(50)
      e.win.emit('touchend', { isTrusted: true, timeStamp: e.getClock(), touches: [], changedTouches: [e.mkTouch(5, 260, 200, e.elA)] })
      e.win.emit('touchcancel', { isTrusted: true, timeStamp: e.getClock(), touches: [] })
      expect(e.lines).toEqual(['scroll', 'scroll', 'scroll', 'cancel'])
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
        innerWidth: 390,
        innerHeight: 844,
        navigation: nav,
        visualViewport: Object.assign(new CommitTarget(), { width: 390, height: 844, offsetLeft: 0, offsetTop: 0, scale: 1 }),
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
  const vv = Object.assign(new DiagFakeTarget(), { width: 390, height: 844, scale: 1, offsetLeft: 0, offsetTop: 0 })
  const body = { scrollLeft: 0, scrollTop: 100 }
  const de = { scrollLeft: 0, scrollTop: 0 }

  const matchesSimple = (
    el: { tag: string; classes: Set<string>; attrs: Record<string, string> },
    raw: string,
  ): boolean => {
    const s = raw.trim()
    const noNot = s.replace(/:not\([^)]*\)/g, '')
    if (!s || /\s|>|\+|~/.test(noNot)) return false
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
      } else if (rest.startsWith(':not(')) {
        const m = /^:not\(\[([a-z0-9_-]+)(?:="([^"]*)"(?:\s+(i))?)?\]\)/i.exec(rest)
        if (!m) return false
        if (m[1] in el.attrs) {
          if (m[2] === undefined) return false
          const eq = m[3] ? el.attrs[m[1]].toLowerCase() === m[2].toLowerCase() : el.attrs[m[1]] === m[2]
          if (eq) return false
        }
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
    nsAttrs?: Record<string, Record<string, string>>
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
    const nsAttrs = cfg.nsAttrs ?? {}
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
    el.getAttribute = (name: string) => (name in shape.attrs ? shape.attrs[name] : null)
    el.hasAttribute = (name: string) => name in shape.attrs
    el.hasAttributeNS = (ns: string | null, local: string) =>
      ns === null ? local in shape.attrs : !!(nsAttrs[ns] && local in nsAttrs[ns])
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
    innerWidth: 390,
    innerHeight: 844,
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

test('lit item prose: allows lit root/children without watch; rejects lookalike/wrong/stale/controls and enforces overflow', async () => {
  await withFakeElement(async () => {
    const lit = (env: ReturnType<typeof makeTodoMarkEnv>, extra: Parameters<typeof env.makeEl>[0] = {}) =>
      env.makeEl({ tag: 'div', classes: ['content'], attrs: { _clickable: '', 'data-todoer-line-dim': '' }, ...extra })

    const e = makeTodoMarkEnv({ watch: false })
    const plain = e.makeEl({ tag: 'p' }), root = lit(e)
    const bright = e.makeEl({ tag: 'p', attrs: { 'data-todoer-line-lit': '' }, parent: root })
    const dimP = e.makeEl({ tag: 'p', parent: root })
    const dimSpan = e.makeEl({ tag: 'span', classes: ['highlight'], attrs: { 'data-todoer-line-dim-mark': '' }, parent: dimP })
    Object.assign(e.win, { _todoer_windows: { light: { el: root } } })
    for (const [a, b, s] of [[root, plain, 0], [plain, bright, 0], [dimSpan, plain, 0], [bright, dimSpan, 1], [root, root, 0], [bright, dimSpan, 2], [plain, root, 2]] as const) {
      if (s === 2) e.splitSwipeRight(a, b)
      else e.swipeRight(a, b, s === 1)
      await e.flush()
    }
    expect(e.traversed).toEqual(Array(7).fill('k0'))
    expect(e.reasons).toEqual([])
    e.ctrl.destroy()

    const r = makeTodoMarkEnv({ watch: true })
    const rPlain = r.makeEl({ tag: 'p' }), live = lit(r), liveP = r.makeEl({ tag: 'p', parent: live })
    const row = r.makeEl({ tag: 'div', classes: ['list-item'], todoRow: true, parent: live })
    const win = Object.assign(r.win, { _todoer_windows: { light: { el: live } as { el?: HTMLElement } | null } })
    const bads = [
      lit(r),
      r.makeEl({ tag: 'mark', classes: ['label'], parent: row }),
      ...([
        { tag: 'div', attrs: { _clickable: '' } },
        { tag: 'mark', classes: ['label'] },
        { tag: 'mark', classes: ['label'], attrs: { 'data-todoer-line-dim-mark': '' } },
        { tag: 'a', attrs: { href: 'https://example.com' } },
        { tag: 'button' }, { tag: 'input' }, { tag: 'div', attrs: { role: 'button' } }, { tag: 'svg' }, { tag: 'canvas' },
      ] as Parameters<typeof r.makeEl>[0][]).map(o => r.makeEl({ parent: live, ...o })),
    ]
    for (const bad of bads) {
      r.swipeRight(bad, rPlain); await r.flush()
      r.splitSwipeRight(liveP, bad); await r.flush()
    }
    const outer = r.makeEl({ tag: 'div', attrs: { _clickable: '' } })
    const nested = lit(r, { parent: outer }), edRoot = lit(r, { classes: ['content', 'editor'] }), other = lit(r)
    const noDim = r.makeEl({ tag: 'div', classes: ['content'], attrs: { _clickable: '' } })
    const noContent = r.makeEl({ tag: 'div', attrs: { _clickable: '', 'data-todoer-line-dim': '' } })
    for (const [el, lightEl] of [[nested, nested], [noDim, noDim], [noContent, noContent], [edRoot, edRoot], [liveP, other], [liveP, null]] as const) {
      win._todoer_windows.light = lightEl ? { el: lightEl } : null
      r.swipeRight(el, rPlain); await r.flush()
      r.splitSwipeRight(rPlain, el); await r.flush()
    }
    expect(r.traversed).toEqual([])
    expect(r.reasons).toEqual(Array(bads.length * 2 + 12).fill('target_ctrl'))

    r.reasons.length = 0
    const scroller = r.makeEl({ tag: 'div', overflowX: 'auto', scrollWidth: 600, clientWidth: 390 })
    const hRoot = lit(r, { parent: scroller }), hChild = r.makeEl({ tag: 'p', parent: hRoot })
    win._todoer_windows.light = { el: hRoot }
    r.resetStyleReads()
    r.swipeRight(hChild, rPlain); await r.flush()
    expect(r.traversed).toEqual([])
    expect(r.reasons).toEqual(['target_hscroll'])
    expect(r.getStyleReads()).toBeGreaterThan(0)
    r.ctrl.destroy()
  })
})

function makeCuePair(
  cfg: Parameters<typeof makeDiagEnv>[0] & {
    spy?: { throwShow?: boolean; returnFalse?: boolean; throwUpdate?: boolean; throwCancel?: boolean; cancelFalse?: boolean; throwHide?: boolean; onHide?: () => void }
    noCue?: boolean
    throwReveal?: boolean
  } = {},
) {
  const { spy: spyCfg, noCue, throwReveal, ...envCfg } = cfg
  const shows: SwipeCueShow[] = [], updates: number[] = [], cancels: Array<{ side: SwipeDirection; progress: number; text: string }> = []
  let hides = 0, visible = false, tone: 'preview' | 'cancel' | null = null, reveals = 0, commits = 0, x0 = 150, idA = 1, idB = 2
  const view = {
    show(c: SwipeCueShow) {
      if (spyCfg?.throwShow) throw new Error('cue-show-boom')
      if (spyCfg?.returnFalse) return false
      shows.push(c); visible = true; tone = 'preview'; return true
    },
    update(p: number) { if (spyCfg?.throwUpdate) throw new Error('cue-update-boom'); updates.push(p) },
    cancel(side: SwipeDirection, progress: number, text: string) {
      if (spyCfg?.throwCancel) throw new Error('cue-cancel-boom')
      if (spyCfg?.cancelFalse) return false
      cancels.push({ side, progress, text }); visible = true; tone = 'cancel'; return true
    },
    hide() { hides++; visible = false; tone = null; spyCfg?.onHide?.(); if (spyCfg?.throwHide) throw new Error('cue-hide-boom') },
  }
  const e = makeDiagEnv({
    obs: false, ...envCfg,
    cue: noCue ? undefined : view,
    onReveal: () => { reveals++; if (throwReveal) throw new Error('reveal-boom') },
    onCommit: () => { commits++ },
  })
  const pair = (dxa: number, dya = 0, dxb = dxa, dyb = dya) => [
    e.mkTouch(idA, x0 + dxa, 200 + dya, e.elA),
    e.mkTouch(idB, x0 + dxb, 260 + dyb, e.elB),
  ]
  const start = (x = 150, a = 1, b = 2) => {
    x0 = x; idA = a; idB = b
    const ts = pair(0)
    e.win.emit('touchstart', { isTrusted: true, timeStamp: e.getClock(), touches: ts, changedTouches: ts })
  }
  const emitMove = (dxa: number, dya = 0, dxb = dxa, dyb = dya) =>
    e.win.emit('touchmove', { isTrusted: true, timeStamp: e.getClock(), touches: pair(dxa, dya, dxb, dyb) })
  const move = (dxa: number, dya = 0, dxb = dxa, dyb = dya) => { e.advance(20); emitMove(dxa, dya, dxb, dyb) }
  const emitEnd = async (dx: number, dy = 0) => {
    e.win.emit('touchend', { isTrusted: true, timeStamp: e.getClock(), touches: [], changedTouches: pair(dx, dy) })
    await e.flush()
  }
  const end = async (dx: number, dy = 0, dt = 10) => { e.advance(dt); await emitEnd(dx, dy) }
  const run = async (moves: number[], dxEnd: number) => {
    start()
    for (const dx of moves) move(dx)
    await end(dxEnd, 0, 20)
  }
  const emit = (type: 'touchstart' | 'touchmove' | 'touchend', touches: unknown[], changed?: unknown[], timeStamp = e.getClock()) =>
    e.win.emit(type, changed ? { isTrusted: true, timeStamp, touches, changedTouches: changed } : { isTrusted: true, timeStamp, touches })
  return {
    e, shows, updates, cancels, pair, emit, start, emitMove, move, emitEnd, end, run,
    get hides() { return hides }, get visible() { return visible }, get tone() { return tone },
    get reveals() { return reveals },
    get commits() { return commits },
    get entries() { return e.getEntriesCalls() },
  }
}

type EdgeCueHandle = { readonly x0: number; readonly id: number }
function startEdgeCue(p: ReturnType<typeof makeCuePair>, x0 = 10, id = 1, ts?: number): EdgeCueHandle {
  const s0 = p.e.mkTouch(id, x0, 200, p.e.elA)
  p.emit('touchstart', [s0], [s0], ts)
  return { x0, id }
}
function moveEdgeCue(p: ReturnType<typeof makeCuePair>, s: EdgeCueHandle, dx: number, dy = 0, dt = 10, ts?: number) {
  if (dt > 0) p.e.advance(dt)
  p.emit('touchmove', [p.e.mkTouch(s.id, s.x0 + dx, 200 + dy, p.e.elA)], undefined, ts)
}
async function endEdgeCue(p: ReturnType<typeof makeCuePair>, s: EdgeCueHandle, dx: number, dy = 0, dt = 10, ts?: number) {
  if (dt > 0) p.e.advance(dt)
  p.emit('touchend', [], [p.e.mkTouch(s.id, s.x0 + dx, 200 + dy, p.e.elA)], ts)
  await p.e.flush()
}

test('swipe cue: reveals once at 20 px with 3:1 ratio in tracking only, arms one preview timer without per-move clock reads, clamps progress, shrinks on retreat and clears past maxRev', async () => {
  await withFakeElement(async () => {
    const p = makeCuePair()

    // Single-finger ('one') move >= 20 px stays completely silent with zero timers
    const one0 = p.e.mkTouch(9, 150, 200, p.e.elA), one1 = p.e.mkTouch(9, 185, 200, p.e.elA)
    p.e.win.emit('touchstart', { isTrusted: true, timeStamp: p.e.getClock(), touches: [one0], changedTouches: [one0] })
    p.e.advance(20)
    p.e.win.emit('touchmove', { isTrusted: true, timeStamp: p.e.getClock(), touches: [one1] })
    p.e.win.emit('touchend', { isTrusted: true, timeStamp: p.e.getClock(), touches: [], changedTouches: [one1] })
    expect({ shows: p.shows.length, reveals: p.reveals, entries: p.entries, timers: p.e.timers.length }).toEqual({ shows: 0, reveals: 0, entries: 0, timers: 0 })

    // Pairing, < 20 px, one finger short, and ratio failure (< 3 * maxAbsY) do not reveal or arm; (21, 7) reveals once and arms preview timer
    const t0 = p.e.getClock()
    p.start()
    expect({ shows: p.shows.length, reveals: p.reveals, entries: p.entries, timers: p.e.timers.length }).toEqual({ shows: 0, reveals: 0, entries: 0, timers: 0 })
    p.move(19); p.move(25, 0, 19, 0); p.move(20, 7)
    expect({ shows: p.shows.length, reveals: p.reveals, visible: p.visible, timers: p.e.timers.length }).toEqual({ shows: 0, reveals: 0, visible: false, timers: 0 })
    p.move(21, 7)
    expect(p.shows).toEqual([{ side: -1, backText: '1', fwdText: '1', backTone: 'ok', fwdTone: null, progress: 1 / 40 }])
    expect({ reveals: p.reveals, entries: p.entries, visible: p.visible, timers: p.e.timers.length, at: p.e.timers[0]?.at, cleared: p.e.timers[0]?.cleared }).toEqual({
      reveals: 1, entries: 1, visible: true, timers: 1, at: t0 + SWIPE.maxMs, cleared: false,
    })
    await p.end(21, 7)
    expect({ prevCleared: p.e.timers[0].cleared, timers: p.e.timers.length }).toEqual({ prevCleared: true, timers: 2 })

    // Slower-finger progress (48 / 40 -> 0.5), unchanged/clamped moves skip writes and never rearm or read clock, direct jump to 60 shows 1 immediately
    p.start(); p.move(20)
    expect(p.shows[1]).toEqual({ side: -1, backText: '1', fwdText: '1', backTone: 'ok', fwdTone: null, progress: 0 })
    expect(p.updates).toEqual([])
    const tmAfterReveal = p.e.timers.length
    p.e.resetNowCalls()
    p.move(48, 0, 40, 0)
    expect(p.updates).toEqual([0.5])
    p.move(52, 0, 40, 0) // faster finger moves, slower unchanged -> zero write
    expect(p.updates).toEqual([0.5])
    p.move(60); p.move(80) // clamped at 1 -> zero write
    expect(p.updates).toEqual([0.5, 1])
    expect({ reveals: p.reveals, timers: p.e.timers.length, nowCalls: p.e.getNowCalls() }).toEqual({
      reveals: 2, timers: tmAfterReveal, nowCalls: 0,
    })
    await p.end(80)
    expect(p.e.timers.at(-1)?.cleared).toBe(true)

    p.start(); p.move(60)
    expect(p.shows[2].progress).toBe(1)
    expect(p.updates).toEqual([0.5, 1])
    await p.end(60)

    // Retreat from (70, 23) to (60, 0) survives 10 px retreat without rearming; 59 turns yellow directly and clears preview timer; trailing lift leaves yellow
    p.start(); p.move(70, 23)
    expect(p.shows[3].progress).toBe(1)
    const revPrev = p.e.timers.at(-1)!
    const hidesBeforeRev = p.hides
    p.move(60)
    expect(p.updates[2]).toBeCloseTo(40 / 49, 10)
    expect({ timers: p.e.timers.length, prevCleared: revPrev.cleared }).toEqual({ timers: 5, prevCleared: false })
    p.move(59)
    const revCan = p.e.timers.at(-1)!
    expect({ tone: p.tone, timers: p.e.timers.length, prevCleared: revPrev.cleared, hides: p.hides, ms: revCan.at - p.e.getClock(), text: p.cancels.at(-1)?.text }).toEqual({
      tone: 'cancel', timers: 6, prevCleared: true, hides: hidesBeforeRev, ms: 750, text: 'went back',
    })
    expect(p.cancels.at(-1)?.progress).toBeCloseTo(40 / 49, 10)
    const nCan = p.cancels.length, nTm = p.e.timers.length
    await p.end(59)
    expect({ tone: p.tone, cancels: p.cancels.length, timers: p.e.timers.length, cleared: revCan.cleared }).toEqual({
      tone: 'cancel', cancels: nCan, timers: nTm, cleared: false,
    })

    // Physical left lights right Forward (+1) with tint on forward side only
    p.start(250); p.move(-30)
    expect(p.shows[4]).toEqual({ side: 1, backText: '1', fwdText: '1', backTone: null, fwdTone: 'ok', progress: 0.25 })
    await p.end(-30)
    p.e.ctrl.destroy()
  })
})

test('swipe cue: counts both sides from one snapshot across holes, missing keys, cross-document, disallowed roots, 99+ cap, known zero, unknown, and changed neighbor on lift', async () => {
  await withFakeElement(async () => {
    const entry = (index: number, key = `k${index}`, url = 'https://olcan.com/', sameDocument = true): NavEntryLike => ({ key, index, url, sameDocument })
    const revealOnce = (cfg: Parameters<typeof makeDiagEnv>[0]) => {
      const p = makeCuePair(cfg)
      p.start(); p.move(25); p.move(45)
      const out = { show: p.shows[0], reveals: p.reveals, entries: p.entries }
      p.e.ctrl.destroy()
      return out
    }

    // Sparse hole on back, missing key on forward, repeats & fragments counted, single entries() snapshot across moves
    const sparse = [
      entry(0), entry(1), entry(2, 'k2', 'https://olcan.com/#a'), entry(3, 'k3', 'https://olcan.com/#a'),
      entry(4), entry(5, 'k5', 'https://olcan.com/#b'), entry(6, '', 'https://olcan.com/#c'), entry(7, 'k7', 'https://olcan.com/#d'),
    ]
    delete sparse[1]
    expect(revealOnce({ navEntries: sparse, curEntry: { key: 'k4', index: 4 } })).toEqual({
      show: { side: -1, backText: '2', fwdText: '1', backTone: 'ok', fwdTone: null, progress: 0.125 },
      reveals: 1, entries: 1,
    })

    // Cross-document on back, disallowed root on forward -> known zero, red tint on selected side only, onReveal fires
    expect(revealOnce({
      navEntries: [entry(0, 'k0', 'https://olcan.com/', false), entry(1), entry(2, 'k2', 'https://olcan.com/other')],
      curEntry: { key: 'k1', index: 1 },
    })).toEqual({
      show: { side: -1, backText: '0', fwdText: '0', backTone: 'no', fwdTone: null, progress: 0.125 },
      reveals: 1, entries: 1,
    })

    // 100th entry cap: 105 valid back -> '99+' (stops at 100th without reading slot 0), 99 valid fwd -> '99'
    let farReads = 0
    const capEntries = Array.from({ length: 205 }, (_, i) => entry(i, `k${i}`, `https://olcan.com/#p${i}`))
    Object.defineProperty(capEntries, 0, { enumerable: true, configurable: true, get() { farReads++; return entry(0) } })
    const rCap = revealOnce({ navEntries: capEntries, curEntry: { key: 'k105', index: 105 } })
    expect(rCap.show).toEqual({ side: -1, backText: '99+', fwdText: '99', backTone: 'ok', fwdTone: null, progress: 0.125 })
    expect(farReads).toBe(0)

    // Unknown ('?', neutral tone, onReveal still fires): missing API, out-of-range, empty key, hole at current, mismatch, throwing entries
    const holeCur = [entry(0)]
    delete holeCur[0]
    for (const cfg of [
      { navMode: 'missing' as const }, { curEntry: { key: 'k9', index: 9 } }, { curEntry: { key: '', index: 1 } },
      { navEntries: holeCur, curEntry: { key: 'k0', index: 0 } }, { curEntry: { key: 'wrong', index: 1 } }, { throwingEntries: true },
    ]) {
      const r = revealOnce(cfg)
      expect(r.show).toEqual({ side: -1, backText: '?', fwdText: '?', backTone: null, fwdTone: null, progress: 0.125 })
      expect(r.reveals).toBe(1)
    }

    // Neighbor changed after reveal: lift performs a fresh lookup (2 total) and traverses to the new key
    const live = [entry(0), entry(1, 'k1', 'https://olcan.com/#cur'), entry(2, 'k2', 'https://olcan.com/#fwd')]
    const p = makeCuePair({ navEntries: live, advanceCurrentEntry: true })
    p.start(); p.move(25)
    expect(p.shows[0]).toEqual({ side: -1, backText: '1', fwdText: '1', backTone: 'ok', fwdTone: null, progress: 0.125 })
    expect(p.entries).toBe(1)
    live[0] = entry(0, 'k0_new', 'https://olcan.com/#new')
    p.move(50)
    expect(p.entries).toBe(1)
    await p.end(75)
    expect({ entries: p.entries, traversed: p.e.traversed, commits: p.commits, reveals: p.reveals, visible: p.visible }).toEqual({
      entries: 2, traversed: ['k0_new'], commits: 1, reveals: 1, visible: false,
    })
    p.e.ctrl.destroy()
  })
})

test('swipe cue: preview timer expires straight to yellow at 1000 ms, ignores stale preview and yellow callbacks, disarms on first trusted lift, and clears on interrupts', async () => {
  await withFakeElement(async () => {
    // 1. Preview timer expires straight to yellow at 1000 ms with zero intervening hide; exact 1000 ms lift still wins if handled first
    {
      const p = makeCuePair()
      const t0 = p.e.getClock()
      p.start(100); p.e.advance(120); p.emitMove(30)
      expect({ visible: p.visible, tone: p.tone, timers: p.e.timers.length, at: p.e.timers[0]?.at, hides: p.hides }).toEqual({
        visible: true, tone: 'preview', timers: 1, at: t0 + SWIPE.maxMs, hides: 0,
      })
      p.e.advance(879) // 999 ms -> still green preview
      expect({ visible: p.visible, tone: p.tone, cancels: p.cancels.length, hides: p.hides }).toEqual({
        visible: true, tone: 'preview', cancels: 0, hides: 0,
      })
      p.e.advance(1) // 1000 ms -> expires directly to yellow 'too slow' with no hide or extra reveal
      const yTm = p.e.timers.at(-1)!
      expect({ visible: p.visible, tone: p.tone, hides: p.hides, reveals: p.reveals, cancels: p.cancels, timers: p.e.timers.length, prevCleared: p.e.timers[0].cleared, yAt: yTm.at }).toEqual({
        visible: true, tone: 'cancel', hides: 0, reveals: 1, cancels: [{ side: -1, progress: 0.25, text: 'too slow' }], timers: 2, prevCleared: true, yAt: t0 + 1750,
      })
      p.e.advance(749); expect(p.visible).toBe(true)
      p.e.advance(1); expect(p.visible).toBe(false)
      p.e.ctrl.destroy()
    }
    {
      const p = makeCuePair({ delayTimers: true })
      const t0 = p.e.getClock()
      p.start(100); p.e.advance(120); p.emitMove(30)
      const prevTm = p.e.timers[0]
      p.e.advance(880) // exact 1000 ms, timer not yet run
      p.emitMove(75)
      await p.emitEnd(75)
      expect({ traversed: p.e.traversed, visible: p.visible, cancels: p.cancels.length, cleared: prevTm.cleared, at: prevTm.at }).toEqual({
        traversed: ['k0'], visible: false, cancels: 0, cleared: true, at: t0 + SWIPE.maxMs,
      })
      prevTm.fn()
      expect({ visible: p.visible, cancels: p.cancels.length }).toEqual({ visible: false, cancels: 0 })
      p.e.ctrl.destroy()
    }

    // 2. Stale preview and yellow timer callbacks from pair 1 are inert on pair 2
    {
      const p = makeCuePair({ delayTimers: true })
      p.start(100); p.e.advance(30); p.emitMove(30)
      const stalePrev = p.e.timers[0]
      expect(p.e.timers.length).toBe(1)
      await p.emitEnd(30)
      const staleCan = p.e.timers.at(-1)!
      expect({ tone: p.tone, timers: p.e.timers.length, prevCleared: stalePrev.cleared }).toEqual({ tone: 'cancel', timers: 2, prevCleared: true })
      p.e.advance(50); p.start(100, 3, 4)
      expect({ visible: p.visible, canCleared: staleCan.cleared }).toEqual({ visible: false, canCleared: true })
      p.e.advance(30); p.emitMove(30)
      stalePrev.fn(); staleCan.fn()
      expect({ visible: p.visible, tone: p.tone, cancels: p.cancels.length, timers: p.e.timers.length }).toEqual({
        visible: true, tone: 'preview', cancels: 1, timers: 3,
      })
      p.e.ctrl.destroy()
    }

    // 3. First trusted lift hides and disarms immediately before early returns (split 0/1->0/1 and staggered 1/1->0/1); untrusted lift ignored; stale timer inert
    for (const mode of ['split', 'staggered'] as const) {
      const p = makeCuePair()
      p.start(100); p.e.advance(40); p.emitMove(75)
      const prevTm = p.e.timers[0]
      const [a1, b1] = p.pair(75)
      expect({ visible: p.visible, cleared: prevTm.cleared }).toEqual({ visible: true, cleared: false })
      p.e.win.emit('touchend', { isTrusted: false, timeStamp: p.e.getClock(), touches: [], changedTouches: [a1] })
      expect({ visible: p.visible, cleared: prevTm.cleared }).toEqual({ visible: true, cleared: false })
      p.e.advance(10)
      const ts = p.e.getClock()
      p.e.win.emit('touchend', { isTrusted: true, timeStamp: ts, touches: mode === 'split' ? [] : [a1], changedTouches: [mode === 'split' ? a1 : b1] })
      expect({ visible: p.visible, cleared: prevTm.cleared, traversed: p.e.traversed }).toEqual({ visible: false, cleared: true, traversed: [] })
      prevTm.fn()
      expect({ visible: p.visible, cancels: p.cancels.length }).toEqual({ visible: false, cancels: 0 })
      if (mode === 'staggered') p.e.advance(10)
      p.e.win.emit('touchend', { isTrusted: true, timeStamp: p.e.getClock(), touches: [], changedTouches: [mode === 'split' ? b1 : a1] })
      await p.e.flush()
      expect(p.e.traversed).toEqual(['k0'])
      p.e.ctrl.destroy()
    }

    // 4. Visible interrupts before expiry disarm preview timer and turn yellow for 750 ms; pagehide, hidden visibilitychange, and destroy disarm and stay silent
    const interrupts: Array<[string | null, (e: ReturnType<typeof makeDiagEnv>) => void]> = [
      ['third finger', e => {
        const t3 = e.mkTouch(3, 150, 320, e.elA)
        e.win.emit('touchstart', { isTrusted: true, timeStamp: e.getClock(), touches: [e.mkTouch(1, 130, 200, e.elA), e.mkTouch(2, 130, 260, e.elB), t3], changedTouches: [t3] })
      }],
      ['interrupted', e => e.win.emit('touchcancel', { isTrusted: true, touches: [] })],
      ['page moved', e => e.win.emit('scroll', { timeStamp: e.getClock() })],
      ['page moved', e => e.vv.emit('scroll', { timeStamp: e.getClock() })],
      ['page moved', e => e.vv.emit('resize', { timeStamp: e.getClock() })],
      ['interrupted', e => e.win.emit('blur')],
      ['page changed', e => e.win.emit('popstate')],
      ['not ready', e => e.win.emit('compositionstart')],
      [null, e => e.win.emit('pagehide')],
      [null, e => { e.doc.visibilityState = 'hidden'; e.doc.emit('visibilitychange') }],
      [null, e => e.ctrl.destroy()],
    ]
    for (const [text, fire] of interrupts) {
      const p = makeCuePair()
      p.start(100); p.e.advance(30); p.emitMove(30)
      const prevTm = p.e.timers[0]
      expect(p.e.timers.length).toBe(1)
      fire(p.e)
      if (text) {
        expect({ tone: p.tone, timers: p.e.timers.length, prevCleared: prevTm.cleared, cancels: p.cancels }).toEqual({
          tone: 'cancel', timers: 2, prevCleared: true, cancels: [{ side: -1, progress: 0.25, text }],
        })
        prevTm.fn()
        expect(p.cancels.length).toBe(1)
        p.e.advance(749); expect(p.visible).toBe(true)
        p.e.advance(1); expect(p.visible).toBe(false)
      } else {
        expect({ visible: p.visible, cancels: p.cancels, timers: p.e.timers.length, prevCleared: prevTm.cleared }).toEqual({
          visible: false, cancels: [], timers: 1, prevCleared: true,
        })
        prevTm.fn()
        expect({ visible: p.visible, cancels: p.cancels }).toEqual({ visible: false, cancels: [] })
        const q = makeCuePair()
        q.start(100); q.move(30); await q.end(30)
        fire(q.e)
        expect({ visible: q.visible, cleared: q.e.timers.at(-1)?.cleared }).toEqual({ visible: false, cleared: true })
        q.e.ctrl.destroy()
      }
      p.e.ctrl.destroy()
    }
  })
})

test('swipe cue: isolates preview, timer, and reveal-callback failures, respects hidden/failed display, and allows lift-only swipe without preview', async () => {
  await withFakeElement(async () => {
    const cases: Array<{
      name: string
      cfg?: Parameters<typeof makeCuePair>[0]
      hidden?: boolean
      moves?: number[]
      dxEnd?: number
      expect: Record<string, unknown>
    }> = [
      { name: 'throw show', cfg: { spy: { throwShow: true } }, expect: { reveals: 0, commits: 1, traversed: ['k0'], hides: 1, timers: 0 } },
      { name: 'show false', cfg: { spy: { returnFalse: true } }, expect: { reveals: 0, commits: 1, traversed: ['k0'], hides: 1, timers: 0 } },
      { name: 'throw update', cfg: { spy: { throwUpdate: true } }, expect: { reveals: 1, commits: 1, traversed: ['k0'], visible: false, hides: 1, timers: 1, timerCleared: true } },
      { name: 'throw timer', cfg: { throwingTimer: true }, expect: { shows: 1, reveals: 0, commits: 1, traversed: ['k0'], visible: false, hides: 1, timers: 0 } },
      { name: 'throw onReveal', cfg: { throwReveal: true }, expect: { reveals: 1, commits: 1, updates: [0.75], traversed: ['k0'], visible: false, timers: 1, timerCleared: true } },
      { name: 'hidden doc', hidden: true, moves: [30], expect: { shows: 0, timers: 0, reveals: 0 } },
      { name: 'lift-only', moves: [], dxEnd: 80, expect: { shows: 0, reveals: 0, commits: 1, traversed: ['k0'], timers: 0 } },
      { name: 'refused lift', cfg: { navMode: 'back-only' }, moves: [-30, -60], dxEnd: -75, expect: { shows: 1, side: 1, fwdTone: 'no', reveals: 1, commits: 0, traversed: [], visible: true, cancels: [{ side: 1, progress: 1, text: 'nothing there' }], timers: 2, timerCleared: true } },
      { name: 'throw cancel', cfg: { spy: { throwCancel: true } }, moves: [30], dxEnd: 30, expect: { visible: false, cancels: [], timers: 2, timerCleared: true } },
      { name: 'cancel false', cfg: { spy: { cancelFalse: true } }, moves: [30], dxEnd: 30, expect: { visible: false, cancels: [], timers: 2, timerCleared: true } },
      { name: 'absent cue', cfg: { noCue: true }, moves: [30, 60], expect: { reveals: 0, commits: 1, timers: 0, entries: 1, traversed: ['k0'], cancels: [] } },
    ]
    for (const tc of cases) {
      const p = makeCuePair({ advanceCurrentEntry: true, ...tc.cfg })
      if (tc.hidden) p.e.doc.visibilityState = 'hidden'
      await p.run(tc.moves ?? [25, 50], tc.dxEnd ?? 75)
      expect(
        {
          shows: p.shows.length, side: p.shows[0]?.side, fwdTone: p.shows[0]?.fwdTone,
          updates: p.updates, reveals: p.reveals, commits: p.commits, traversed: p.e.traversed,
          hides: p.hides, visible: p.visible, timers: p.e.timers.length,
          timerCleared: p.e.timers[0]?.cleared, entries: p.entries, cancels: p.cancels,
        },
        tc.name,
      ).toMatchObject(tc.expect)
      if (tc.name === 'refused lift') { p.e.advance(750); expect(p.visible).toBe(false) }
      if (tc.name === 'throw cancel' || tc.name === 'cancel false') expect(p.e.timers.at(-1)?.cleared).toBe(true)
      p.e.ctrl.destroy()
    }

    // Failed display, hidden doc, no preview, cancel-timer/clearTimeout failure, and async post-issue outcomes stay silent
    for (const [cfg, moves, hideDoc] of [
      [{ spy: { throwShow: true } }, [30], false],
      [{ spy: { returnFalse: true } }, [30], false],
      [{ spy: { throwUpdate: true } }, [25, 45], false],
      [{ throwingTimer: true }, [30], false],
      [{}, [30], true],
      [{}, [], false],
    ] as Array<[Parameters<typeof makeCuePair>[0], number[], boolean]>) {
      const p = makeCuePair(cfg)
      if (hideDoc) p.e.doc.visibilityState = 'hidden'
      await p.run(moves, 30)
      expect({ visible: p.visible, cancels: p.cancels }).toEqual({ visible: false, cancels: [] })
      p.e.ctrl.destroy()
    }
    const pt = makeCuePair()
    pt.start(); pt.move(30); pt.e.setFail({ timer: true }); await pt.end(30)
    expect({ visible: pt.visible, cancels: pt.cancels }).toEqual({ visible: false, cancels: [] })
    pt.e.setFail({ timer: false }); await pt.run([30, 60], 75); expect(pt.e.traversed).toEqual(['k0'])
    pt.e.ctrl.destroy()

    const pc = makeCuePair()
    pc.start(); pc.move(30); await pc.end(30); pc.e.setFail({ clear: true }); pc.e.advance(750)
    expect(pc.visible).toBe(false)
    pc.e.ctrl.destroy()

    const ph = makeCuePair()
    ph.start(); ph.move(30); ph.e.doc.visibilityState = 'hidden'; await ph.end(30)
    expect({ visible: ph.visible, cancels: ph.cancels }).toEqual({ visible: false, cancels: [] })
    ph.e.ctrl.destroy()

    for (const mode of ['ok', 'same', 'reject', 'no-promise'] as const) {
      const p = makeCuePair({ advanceCurrentEntry: true })
      p.e.setTraverseMode(mode)
      await p.run([30, 60], 75)
      expect({ visible: p.visible, cancels: p.cancels }, mode).toEqual({ visible: false, cancels: [] })
      p.e.ctrl.destroy()
    }
  })
})

test('swipe cue: yellow glossary, split/staggered/dispatch refusals without observer, and silent pre-reveal set', async () => {
  await withFakeElement(async () => {
    type CP = ReturnType<typeof makeCuePair>
    const lift1 = (p: CP, dx: number, dy = 0) => { const [a, b] = p.pair(dx, dy); p.e.advance(10); p.emit('touchend', [b], [a]); return b }
    const split1 = (p: CP, dx: number) => {
      const [a, b] = p.pair(dx); p.e.advance(10); const ts = p.e.getClock()
      p.emit('touchend', [], [a], ts); expect(p.visible).toBe(false); return { b, ts }
    }
    const disp = (mut: (p: CP) => void) => async (p: CP) => { p.start(); p.move(60); mut(p); await p.end(75) }
    const pend = (fire: (p: CP) => void) => (p: CP) => { p.start(); p.move(70); split1(p, 70); fire(p) }
    const liveDrop: NavEntryLike[] = [
      { key: 'k0', index: 0, url: 'https://olcan.com/', sameDocument: true },
      { key: 'k1', index: 1, url: 'https://olcan.com/#cur', sameDocument: true },
    ]
    const rows: Array<[string, string, (p: CP) => void | Promise<void>, Parameters<typeof makeCuePair>[0]?]> = [
      ['max_ms', 'too slow', async p => { const t0 = p.e.getClock(); p.start(); p.move(30); p.e.advance(979); expect(p.cancels.length, 'event-first max_ms premise').toBe(0); p.emit('touchend', [], p.pair(75), t0 + 1001); await p.e.flush() }],
      ['short', 'too short', async p => { p.start(); p.move(40); await p.end(40) }],
      ['short 1st', 'too short', p => { p.start(); p.move(40); lift1(p, 40) }],
      ['vert', 'not level', p => { p.start(); p.move(30); p.move(60, 60) }],
      ['ratio 1st', 'not level', p => { p.start(); p.move(70, 23); lift1(p, 65, 0) }],
      ['sep', 'spread', p => { p.start(); p.move(30); p.move(40, 0, 40, 25) }],
      ['rot', 'twisted', p => { p.start(); p.move(30); p.move(50, 0, 20, 0) }],
      ['extra_start', 'extra touch', p => {
        p.start(); p.move(70); const b = lift1(p, 70); expect(p.visible).toBe(false)
        const c = p.e.mkTouch(3, 220, 200, p.e.elA); p.e.advance(10); p.emit('touchstart', [b, c], [c])
      }],
      ['stagger_ms', 'uneven lift', async p => {
        p.start(); p.move(70); const b = lift1(p, 70); expect(p.visible).toBe(false)
        p.e.advance(SWIPE.staggerMs + 1); p.emit('touchend', [], [b]); await p.e.flush()
      }],
      ['lift_drift', 'finger moved', p => {
        p.start(); p.move(70); lift1(p, 70); expect(p.visible).toBe(false)
        p.e.advance(10); p.emit('touchmove', [p.e.mkTouch(2, 250, 260, p.e.elB)])
      }],
      ['bad_list', 'interrupted', p => { p.start(); p.move(30); p.e.advance(10); p.emit('touchmove', [p.pair(30)[0]]) }],
      ['bad_time', 'interrupted', p => { p.start(); p.move(30); p.emit('touchmove', p.pair(40), undefined, p.e.getClock() - 50) }],
      ['split short', 'too short', p => { p.start(); p.move(40); const s = split1(p, 40); p.emit('touchend', [], [s.b], s.ts) }],
      ['split bad', 'interrupted', pend(p => { p.e.advance(10); p.emit('touchmove', []) })],
      ['split scroll', 'page moved', pend(p => p.e.win.emit('scroll', { timeStamp: p.e.getClock() }))],
      ['split pop', 'page changed', pend(p => p.e.win.emit('popstate'))],
      ['split cancel', 'interrupted', pend(p => p.e.win.emit('touchcancel', { isTrusted: true, touches: [] }))],
      ['split comp', 'not ready', pend(p => p.e.win.emit('compositionstart'))],
      ['split blur', 'interrupted', pend(p => p.e.win.emit('blur'))],
      ['token', 'page changed', disp(p => p.e.setToken('changed'))],
      ['snap_scale', 'page moved', disp(p => { p.e.vv.scale = 1.002 })],
      ['snap_pos', 'page moved', disp(p => { p.e.body.scrollTop = 101 })],
      ['zoom', 'page moved', async p => { p.e.vv.scale = 1.0095; p.start(); p.move(60); p.e.vv.scale = 1.0104; await p.end(75) }],
      ['sel', 'not ready', disp(p => p.e.setSelCollapsed(false))],
      ['route_ready', 'not ready', disp(p => p.e.setRouteWhy('route_ready'))],
      ['route_hist', 'not ready', disp(p => p.e.setRouteWhy('route_hist'))],
      ['route_draft', 'not ready', disp(p => p.e.setRouteWhy('route_draft'))],
      ['route', 'not ready', disp(p => p.e.setCanSwipe(false)), { useRouteRefusal: false }],
      ['busy', 'not ready', async p => {
        p.start(); p.move(60); p.e.setTraverseMode('hold'); expect(p.e.ctrl.traverse(-1)).toBe(true); await p.end(75); p.e.releaseHeld()
      }],
      ['changed neighbor', 'nothing there', disp(() => { liveDrop[0] = { key: 'k0', index: 0, url: 'https://olcan.com/other', sameDocument: true } }), { navEntries: liveDrop, curEntry: liveDrop[1] }],
      ['no_nav', 'unavailable', disp(p => { p.e.win.navigation = undefined })],
      ['lookup throw', 'error', disp(p => p.e.setFail({ entries: true }))],
      ['token throw', 'error', disp(p => p.e.setFail({ token: true }))],
      ['traverse throw', 'error', disp(p => p.e.setTraverseMode('throw'))],
    ]
    for (const [name, text, drive, cfg] of rows) {
      const p = makeCuePair({ advanceCurrentEntry: true, ...cfg })
      await drive(p)
      expect({ n: p.cancels.length, tone: p.tone, side: p.cancels[0]?.side, text: p.cancels[0]?.text, reveals: p.reveals, commits: p.commits }, name).toEqual({
        n: 1, tone: 'cancel', side: -1, text, reveals: 1, commits: 0,
      })
      if (name === 'lookup throw' || name === 'token throw') expect(p.e.traversed, name).toEqual([])
      p.e.advance(749); expect(p.visible, `${name} 749`).toBe(true)
      p.e.advance(1); expect(p.visible, `${name} 750`).toBe(false)
      p.e.ctrl.destroy()
    }

    // No style reads or extra history scan on moves/cancel, and pre-reveal refusals stay silent
    const pq = makeCuePair()
    pq.start(); pq.e.resetStyleReads(); pq.move(30); pq.move(45); pq.move(30)
    expect({ styleReads: pq.e.getStyleReads(), entries: pq.entries, cancels: pq.cancels.length, reveals: pq.reveals }).toEqual({
      styleReads: 0, entries: 1, cancels: 1, reveals: 1,
    })
    pq.e.ctrl.destroy()

    const ps = makeCuePair()
    ps.start(); ps.move(10, 0, -10, 0); await ps.end(10)
    for (const ts of [
      [ps.e.mkTouch(1, 150, 200, ps.e.elA), ps.e.mkTouch(2, 150, 205, ps.e.elB)],
      ...[ps.e.elOut, ps.e.elCtrl, ps.e.elHScroll].map(el => [ps.e.mkTouch(1, 150, 200, el), ps.e.mkTouch(2, 150, 260, ps.e.elB)]),
    ]) { ps.emit('touchstart', ts, ts); ps.emit('touchend', [], ts) }
    const one = ps.e.mkTouch(1, 150, 200, ps.e.elA)
    ps.emit('touchstart', [one], [one]); ps.e.advance(SWIPE.pairGapMs + 5); ps.emit('touchmove', [one]); ps.emit('touchend', [], [one])
    ps.emit('touchstart', [one], [one]); ps.e.advance(10); ps.emit('touchmove', [ps.e.mkTouch(1, 170, 200, ps.e.elA)]); ps.emit('touchend', [], [one])
    expect({ cancels: ps.cancels, visible: ps.visible, reveals: ps.reveals }).toEqual({ cancels: [], visible: false, reveals: 0 })
    ps.e.ctrl.destroy()
  })
})

test('swipe cue: restart during yellow at 0, 490, 620, and 749 ms clears at admission, handles double cancel, and times from refusal', async () => {
  await withFakeElement(async () => {
    const nav = (index: number, key: string): NavEntryLike => ({ key, index, url: `https://olcan.com/#${key}`, sameDocument: true })
    for (const delay of [0, 490, 620, 749]) {
      for (const shape of ['sim', 'one-two', 'split'] as const) {
        const entries = [nav(0, 'k0'), nav(1, 'k1'), nav(2, 'k2')]
        const p = makeCuePair({ navEntries: entries, curEntry: entries[1], advanceCurrentEntry: true })
        p.start(150, 1, 2); p.move(40); await p.end(40)
        expect(p.e.timers.length).toBe(2)
        const tPrev1 = p.e.timers[0], tCan1 = p.e.timers.at(-1)!
        expect(tPrev1.cleared).toBe(true)
        const gap = shape === 'one-two' ? Math.min(10, delay) : 0
        if (delay - gap > 0) p.e.advance(delay - gap)
        expect(p.tone, `${delay}/${shape}`).toBe('cancel')
        entries.splice(0, 3, nav(0, 'k_old'), nav(1, 'k_fresh'), nav(2, 'k1'))
        p.e.setCurEntry(entries[2])
        const sA = p.e.mkTouch(3, 150, 200, p.e.elA), sB = p.e.mkTouch(4, 150, 260, p.e.elB)
        if (shape === 'sim') {
          p.emit('touchstart', [sA, sB], [sA, sB])
        } else if (shape === 'one-two') {
          p.emit('touchstart', [sA], [sA]); expect(p.tone).toBe('cancel')
          if (gap > 0) p.e.advance(gap)
          expect({ tone: p.tone, cleared: tCan1.cleared }, `${delay}/${shape} pre-admit`).toEqual({ tone: 'cancel', cleared: false })
          p.emit('touchstart', [sA, sB], [sB])
        } else {
          const ts = p.e.getClock()
          p.emit('touchstart', [sA, sB], [sA], ts); expect(p.tone).toBe('cancel')
          p.emit('touchstart', [sA, sB], [sB], ts)
        }
        expect({ visible: p.visible, tone: p.tone, cleared: tCan1.cleared, reveals: p.reveals }, `${delay}/${shape}`).toEqual({
          visible: false, tone: null, cleared: true, reveals: 1,
        })
        tPrev1.fn(); tCan1.fn()
        p.e.advance(20); p.emit('touchmove', [p.e.mkTouch(3, 190, 200, p.e.elA), p.e.mkTouch(4, 190, 260, p.e.elB)])
        expect(p.shows[1], `${delay}/${shape}`).toEqual({ side: -1, backText: '2', fwdText: '0', backTone: 'ok', fwdTone: null, progress: 0.5 })
        tPrev1.fn(); tCan1.fn()
        expect({ visible: p.visible, tone: p.tone, reveals: p.reveals }).toEqual({ visible: true, tone: 'preview', reveals: 2 })
        p.e.advance(20); p.emit('touchend', [], [p.e.mkTouch(3, 225, 200, p.e.elA), p.e.mkTouch(4, 225, 260, p.e.elB)])
        await p.e.flush()
        expect({ traversed: p.e.traversed, reveals: p.reveals, commits: p.commits, visible: p.visible }).toEqual({
          traversed: ['k_fresh'], reveals: 2, commits: 1, visible: false,
        })
        p.e.ctrl.destroy()
      }
    }

    // Sending an end instead of the second finger / split mate keeps yellow on its original 749/750 ms deadline
    for (const shape of ['one-two', 'split'] as const) {
      const p = makeCuePair()
      p.start(150, 1, 2); p.move(40); await p.end(40)
      const tCan = p.e.timers.at(-1)!
      p.e.advance(200)
      const sA = p.e.mkTouch(3, 150, 200, p.e.elA), sB = p.e.mkTouch(4, 150, 260, p.e.elB)
      if (shape === 'one-two') p.emit('touchstart', [sA], [sA])
      else p.emit('touchstart', [sA, sB], [sA])
      expect({ tone: p.tone, cleared: tCan.cleared }, `${shape} start`).toEqual({ tone: 'cancel', cleared: false })
      p.e.advance(50)
      p.emit('touchend', [], [sA])
      expect({ tone: p.tone, cleared: tCan.cleared, cancels: p.cancels.length }, `${shape} end`).toEqual({
        tone: 'cancel', cleared: false, cancels: 1,
      })
      p.e.advance(499); expect(p.visible, `${shape} 749`).toBe(true)
      p.e.advance(1); expect(p.visible, `${shape} 750`).toBe(false)
      p.e.ctrl.destroy()
    }

    // Cancel twice: second gets its full 750 ms; trailing lift 200 ms after refusal neither clears nor extends
    const pd = makeCuePair()
    pd.start(150, 1, 2); pd.move(40); await pd.end(40)
    const tC1 = pd.e.timers.at(-1)!
    pd.e.advance(300); pd.start(150, 3, 4); pd.move(30); await pd.end(30)
    const tC2 = pd.e.timers.at(-1)!
    expect({ cancels: pd.cancels.length, firstCleared: tC1.cleared }).toEqual({ cancels: 2, firstCleared: true })
    pd.e.advance(450); tC1.fn()
    expect({ visible: pd.visible, cleared: tC2.cleared }).toEqual({ visible: true, cleared: false })
    pd.e.advance(299); expect(pd.visible).toBe(true)
    pd.e.advance(1); expect(pd.visible).toBe(false)
    pd.e.ctrl.destroy()

    for (const kind of ['move-rev', 'first-lift-short'] as const) {
      const p = makeCuePair()
      p.start(150, 1, 2)
      if (kind === 'move-rev') { p.move(60); p.move(45) }
      else { p.move(40); const [a, b] = p.pair(40); p.e.advance(10); p.emit('touchend', [b], [a]) }
      const tCan = p.e.timers.at(-1)!
      p.e.advance(200)
      if (kind === 'move-rev') await p.emitEnd(45)
      else p.emit('touchend', [], [p.pair(40)[1]])
      expect({ tone: p.tone, cleared: tCan.cleared, cancels: p.cancels.length }, kind).toEqual({ tone: 'cancel', cleared: false, cancels: 1 })
      p.e.advance(549); expect(p.visible, `${kind} 749`).toBe(true)
      p.e.advance(1); expect(p.visible, `${kind} 750`).toBe(false)
      p.e.ctrl.destroy()
    }
  })
})

const XLINK_NS = 'http://www.w3.org/1999/xlink'

test('tap-only svg: allows root, node, edge, background, and tooltip-only xlink:title with prose either way or both inside across simultaneous, staggered, and split starts', async () => {
  await withFakeElement(async () => {
    const e = makeTodoMarkEnv({ watch: false })
    const prose = e.makeEl({ tag: 'p' })
    const host = e.makeEl({ tag: 'div', classes: ['dot'], attrs: { _clickable: '' } })
    const svg = e.makeEl({ tag: 'svg', attrs: { 'data-shell-swipe': 'tap' }, parent: host })
    const bg = e.makeEl({ tag: 'polygon', parent: svg })
    const nodeG = e.makeEl({ tag: 'g', classes: ['node'], parent: svg })
    const tipNsA = e.makeEl({ tag: 'a', nsAttrs: { [XLINK_NS]: { title: 'Node tooltip' } }, parent: nodeG })
    const nodeShape = e.makeEl({ tag: 'ellipse', parent: tipNsA })
    const nodeLabel = e.makeEl({ tag: 'text', parent: tipNsA })
    const nodeText = { parentElement: nodeLabel } as unknown as HTMLElement
    const edgeG = e.makeEl({ tag: 'g', classes: ['edge'], parent: svg })
    const tipAttrA = e.makeEl({ tag: 'a', attrs: { 'xlink:title': 'Edge tooltip' }, parent: edgeG })
    const edgePath = e.makeEl({ tag: 'path', parent: tipAttrA })
    const useGlyph = e.makeEl({ tag: 'use', nsAttrs: { [XLINK_NS]: { href: '#glyph' } }, parent: nodeG })

    const host2 = e.makeEl({ tag: 'div', classes: ['dot'], attrs: { _clickable: '' } })
    const svg2 = e.makeEl({ tag: 'svg', attrs: { 'data-shell-swipe': 'tap' }, parent: host2 })
    const node2 = e.makeEl({ tag: 'ellipse', parent: svg2 })

    const pairs: ReadonlyArray<[HTMLElement, HTMLElement, string]> = [
      [svg, prose, 'root+prose'],
      [prose, svg, 'prose+root'],
      [nodeShape, prose, 'node+prose'],
      [prose, nodeLabel, 'prose+nodeLabel'],
      [nodeText, prose, 'textNode+prose'],
      [edgePath, prose, 'edge+prose'],
      [prose, edgePath, 'prose+edge'],
      [bg, prose, 'bg+prose'],
      [prose, bg, 'prose+bg'],
      [useGlyph, prose, 'use+prose'],
      [nodeShape, edgePath, 'node+edge'],
      [svg, bg, 'root+bg'],
      [bg, nodeLabel, 'bg+node'],
      [nodeShape, node2, 'svg1+svg2'],
    ]

    let expectedSteps = 0
    for (const [a, b, label] of pairs) {
      for (const shape of ['sim', 'staggered', 'split'] as const) {
        const before = e.traversed.length
        if (shape === 'split') e.splitSwipeRight(a, b)
        else e.swipeRight(a, b, shape === 'sim')
        await e.flush()
        expectedSteps++
        expect(e.traversed.length - before, `${label}/${shape} one step`).toBe(1)
        expect(e.traversed.at(-1), `${label}/${shape} Back`).toBe('k0')
      }
    }
    expect(e.traversed.length).toBe(expectedSteps)
    expect(e.reasons).toEqual([])
    e.ctrl.destroy()
  })
})

test('tap-only svg: rejects missing or wrong marker, replaced svg, wrong parent, host padding, and siblings on either finger', async () => {
  await withFakeElement(async () => {
    const e = makeTodoMarkEnv({ watch: false })
    const prose = e.makeEl({ tag: 'p' })

    const goodHost = e.makeEl({ tag: 'div', classes: ['dot'], attrs: { _clickable: '' } })
    const goodSvg = e.makeEl({ tag: 'svg', attrs: { 'data-shell-swipe': 'tap' }, parent: goodHost })
    const goodNode = e.makeEl({ tag: 'ellipse', parent: goodSvg })
    const hostSibling = e.makeEl({ tag: 'p', parent: goodHost })

    // Replacing the marked svg with a fresh unmarked svg removes permission
    e.swipeRight(goodNode, prose, true)
    await e.flush()
    expect(e.traversed).toEqual(['k0'])
    e.traversed.length = 0
    const replacedSvg = e.makeEl({ tag: 'svg', parent: goodHost })
    const replacedNode = e.makeEl({ tag: 'ellipse', parent: replacedSvg })

    const unmarkedHost = e.makeEl({ tag: 'div', attrs: { _clickable: '' } })
    const unmarkedSvg = e.makeEl({ tag: 'svg', parent: unmarkedHost })
    const unmarkedNode = e.makeEl({ tag: 'ellipse', parent: unmarkedSvg })
    const grapherSvg = e.makeEl({ tag: 'svg' })
    const grapherNode = e.makeEl({ tag: 'rect', parent: grapherSvg })

    const wrongMarkers = ['', 'TAP', 'swipe', 'tap ', '1'].map(v => {
      const h = e.makeEl({ tag: 'div', attrs: { _clickable: '' } })
      const s = e.makeEl({ tag: 'svg', attrs: { 'data-shell-swipe': v }, parent: h })
      return e.makeEl({ tag: 'rect', parent: s })
    })

    const markerOnHost = e.makeEl({ tag: 'div', attrs: { _clickable: '', 'data-shell-swipe': 'tap' } })
    const unmarkedUnderMarkedHost = e.makeEl({ tag: 'svg', parent: markerOnHost })
    const unmarkedUnderMarkedHostNode = e.makeEl({ tag: 'rect', parent: unmarkedUnderMarkedHost })

    const plainParent = e.makeEl({ tag: 'div' })
    const noClickableParentSvg = e.makeEl({ tag: 'svg', attrs: { 'data-shell-swipe': 'tap' }, parent: plainParent })
    const noClickableParentNode = e.makeEl({ tag: 'rect', parent: noClickableParentSvg })
    const orphanSvg = e.makeEl({ tag: 'svg', attrs: { 'data-shell-swipe': 'tap' } })

    const outerClickable = e.makeEl({ tag: 'div', attrs: { _clickable: '' } })
    const middleWrapper = e.makeEl({ tag: 'div', parent: outerClickable })
    const indirectParentSvg = e.makeEl({ tag: 'svg', attrs: { 'data-shell-swipe': 'tap' }, parent: middleWrapper })
    const indirectParentNode = e.makeEl({ tag: 'rect', parent: indirectParentSvg })

    const bads = [
      replacedSvg,
      replacedNode,
      unmarkedSvg,
      unmarkedNode,
      grapherSvg,
      grapherNode,
      ...wrongMarkers,
      unmarkedUnderMarkedHost,
      unmarkedUnderMarkedHostNode,
      noClickableParentSvg,
      noClickableParentNode,
      orphanSvg,
      indirectParentSvg,
      indirectParentNode,
      goodHost,
      hostSibling,
    ]

    for (const bad of bads) {
      e.swipeRight(bad, prose, true)
      await e.flush()
      e.swipeRight(prose, bad, false)
      await e.flush()
      e.splitSwipeRight(goodNode, bad)
      await e.flush()
      e.splitSwipeRight(bad, goodNode)
      await e.flush()
    }
    expect(e.traversed).toEqual([])
    expect(e.reasons).toEqual(Array(bads.length * 4).fill('target_ctrl'))
    e.ctrl.destroy()
  })
})

test('tap-only svg: preserves nested or enclosing svg and _clickable, foreignObject, both svg link forms, canvas, frames, controls, marks, editors, and separate Todoer exceptions on either finger', async () => {
  await withFakeElement(async () => {
    const e = makeTodoMarkEnv({ watch: true })
    const prose = e.makeEl({ tag: 'p' })
    const mkMarked = (parent?: HTMLElement | null, hostExtra: Parameters<typeof e.makeEl>[0] = {}, svgExtra: Parameters<typeof e.makeEl>[0] = {}) => {
      const host = e.makeEl({
        tag: 'div',
        ...hostExtra,
        attrs: { _clickable: '', ...(hostExtra.attrs ?? {}) },
        parent: parent ?? null,
      })
      const svg = e.makeEl({
        tag: 'svg',
        ...svgExtra,
        attrs: { 'data-shell-swipe': 'tap', ...(svgExtra.attrs ?? {}) },
        parent: host,
      })
      return { host, svg }
    }

    const { svg } = mkMarked()
    const goodNode = e.makeEl({ tag: 'ellipse', parent: svg })

    // Nested / enclosing SVG
    const innerUnmarkedSvg = e.makeEl({ tag: 'svg', parent: svg })
    const innerUnmarkedRect = e.makeEl({ tag: 'rect', parent: innerUnmarkedSvg })
    const innerClickableG = e.makeEl({ tag: 'g', attrs: { _clickable: '' }, parent: svg })
    const innerMarkedSvg = e.makeEl({ tag: 'svg', attrs: { 'data-shell-swipe': 'tap' }, parent: innerClickableG })
    const innerMarkedRect = e.makeEl({ tag: 'rect', parent: innerMarkedSvg })
    const enclosingUnmarkedSvg = e.makeEl({ tag: 'svg' })
    const underEnclosingUnmarked = e.makeEl({ tag: 'rect', parent: mkMarked(enclosingUnmarkedSvg).svg })
    const enclosingMarkedHost = e.makeEl({ tag: 'div', attrs: { _clickable: '' } })
    const enclosingMarkedSvg = e.makeEl({ tag: 'svg', attrs: { 'data-shell-swipe': 'tap' }, parent: enclosingMarkedHost })
    const underEnclosingMarked = e.makeEl({ tag: 'rect', parent: mkMarked(enclosingMarkedSvg).svg })

    // Nested / enclosing _clickable (including Todoer lit item above host)
    const clickableSvg = mkMarked(null, {}, { attrs: { _clickable: '' } }).svg
    const clickableSvgChild = e.makeEl({ tag: 'rect', parent: clickableSvg })
    const clickableDesc = e.makeEl({ tag: 'g', attrs: { _clickable: '' }, parent: svg })
    const clickableDescChild = e.makeEl({ tag: 'ellipse', parent: clickableDesc })
    const outerClickable = e.makeEl({ tag: 'div', attrs: { _clickable: '' } })
    const underOuterClickable = e.makeEl({ tag: 'rect', parent: mkMarked(outerClickable).svg })
    const litHost = e.makeEl({ tag: 'div', classes: ['content'], attrs: { _clickable: '', 'data-todoer-line-dim': '' } })
    Object.assign(e.win, { _todoer_windows: { light: { el: litHost } } })
    const underLitHost = e.makeEl({ tag: 'rect', parent: mkMarked(litHost).svg })

    // foreignObject
    const fo = e.makeEl({ tag: 'foreignObject', parent: svg })
    const foChild = e.makeEl({ tag: 'div', parent: fo })

    // Actual SVG links: href, xlink:href (namespaced & literal), empty xlink:href, and outer link wrapping tooltip-only <a>
    const hrefA = e.makeEl({ tag: 'a', attrs: { href: 'https://example.com' }, parent: svg })
    const hrefText = e.makeEl({ tag: 'text', parent: hrefA })
    const xlinkNsA = e.makeEl({ tag: 'a', nsAttrs: { [XLINK_NS]: { href: 'https://example.com' } }, parent: svg })
    const xlinkNsEllipse = e.makeEl({ tag: 'ellipse', parent: xlinkNsA })
    const xlinkAttrA = e.makeEl({ tag: 'a', attrs: { 'xlink:href': 'https://example.com' }, parent: svg })
    const xlinkEmptyA = e.makeEl({ tag: 'a', nsAttrs: { [XLINK_NS]: { href: '' } }, parent: svg })
    const nestedTipInsideLink = e.makeEl({ tag: 'a', nsAttrs: { [XLINK_NS]: { title: 'inner tip' } }, parent: xlinkNsA })
    const nestedTipChild = e.makeEl({ tag: 'text', parent: nestedTipInsideLink })
    const outerHrefA = e.makeEl({ tag: 'a', attrs: { href: 'https://example.com' } })
    const underOuterHref = e.makeEl({ tag: 'rect', parent: mkMarked(outerHrefA).svg })
    const outerXlinkA = e.makeEl({ tag: 'a', nsAttrs: { [XLINK_NS]: { href: 'https://example.com' } } })
    const underOuterXlink = e.makeEl({ tag: 'rect', parent: mkMarked(outerXlinkA).svg })

    // Canvas, frames, controls, marks, editors on descendants, svg itself, host, or enclosing ancestors
    const innerVetoes = ([
      { tag: 'canvas' },
      { tag: 'iframe' },
      { tag: 'frame' },
      { tag: 'object' },
      { tag: 'embed' },
      { tag: 'button' },
      { tag: 'input' },
      { tag: 'select' },
      { tag: 'textarea' },
      { tag: 'summary' },
      { tag: 'label' },
      { tag: 'audio' },
      { tag: 'video' },
      { tag: 'g', attrs: { role: 'button' } },
      { tag: 'g', attrs: { role: 'link' } },
      { tag: 'g', attrs: { tabindex: '0' } },
      { tag: 'g', attrs: { contenteditable: 'true' } },
      { tag: 'mark', classes: ['label'] },
      { tag: 'code', attrs: { 'data-tag-link': '#x' } },
      { tag: 'code', attrs: { 'data-command-link': '/x' } },
      { tag: 'div', classes: ['editor'] },
    ] as Parameters<typeof e.makeEl>[0][]).map(o => e.makeEl({ parent: svg, ...o }))

    const svgRoleBtn = mkMarked(null, {}, { attrs: { role: 'button' } }).svg
    const svgTab0 = mkMarked(null, {}, { attrs: { tabindex: '0' } }).svg
    const hostEditor = e.makeEl({ tag: 'rect', parent: mkMarked(null, { classes: ['editor'] }).svg })
    const outerEditor = e.makeEl({ tag: 'div', classes: ['editor'] })
    const underOuterEditor = e.makeEl({ tag: 'rect', parent: mkMarked(outerEditor).svg })
    const outerCanvas = e.makeEl({ tag: 'canvas' })
    const underOuterCanvas = e.makeEl({ tag: 'rect', parent: mkMarked(outerCanvas).svg })
    const outerIframe = e.makeEl({ tag: 'iframe' })
    const underOuterIframe = e.makeEl({ tag: 'rect', parent: mkMarked(outerIframe).svg })
    const outerMark = e.makeEl({ tag: 'mark', classes: ['label'] })
    const underOuterMark = e.makeEl({ tag: 'rect', parent: mkMarked(outerMark).svg })

    // Todoer row-mark exception must not compose with tap-only svg (either nesting order)
    const todoRow = e.makeEl({ tag: 'div', classes: ['list-item'], todoRow: true })
    const todoRowMark = e.makeEl({ tag: 'mark', classes: ['label'], parent: todoRow })
    const svgUnderTodoRowMark = e.makeEl({ tag: 'rect', parent: mkMarked(todoRowMark).svg })
    const todoRowInsideSvg = e.makeEl({ tag: 'div', classes: ['list-item'], todoRow: true, parent: svg })
    const todoRowMarkInsideSvg = e.makeEl({ tag: 'mark', classes: ['label'], parent: todoRowInsideSvg })

    const bads = [
      innerUnmarkedSvg,
      innerUnmarkedRect,
      innerMarkedSvg,
      innerMarkedRect,
      underEnclosingUnmarked,
      underEnclosingMarked,
      clickableSvg,
      clickableSvgChild,
      clickableDesc,
      clickableDescChild,
      underOuterClickable,
      underLitHost,
      fo,
      foChild,
      hrefA,
      hrefText,
      xlinkNsA,
      xlinkNsEllipse,
      xlinkAttrA,
      xlinkEmptyA,
      nestedTipInsideLink,
      nestedTipChild,
      underOuterHref,
      underOuterXlink,
      ...innerVetoes,
      svgRoleBtn,
      svgTab0,
      hostEditor,
      underOuterEditor,
      underOuterCanvas,
      underOuterIframe,
      underOuterMark,
      svgUnderTodoRowMark,
      todoRowMarkInsideSvg,
    ]

    for (const bad of bads) {
      e.swipeRight(bad, prose, true)
      await e.flush()
      e.swipeRight(prose, bad, false)
      await e.flush()
      e.splitSwipeRight(goodNode, bad)
      await e.flush()
      e.splitSwipeRight(bad, goodNode)
      await e.flush()
    }
    expect(e.traversed).toEqual([])
    expect(e.reasons).toEqual(Array(bads.length * 4).fill('target_ctrl'))
    e.ctrl.destroy()
  })
})

test('tap-only svg: enforces horizontal scrolling on svg, direct _clickable host, and enclosing ancestors on either finger', async () => {
  await withFakeElement(async () => {
    const e = makeTodoMarkEnv({ watch: false })
    const prose = e.makeEl({ tag: 'p' })

    const scrollHost = e.makeEl({ tag: 'div', attrs: { _clickable: '' }, overflowX: 'auto', scrollWidth: 640, clientWidth: 390 })
    const scrollHostNode = e.makeEl({ tag: 'ellipse', parent: e.makeEl({ tag: 'svg', attrs: { 'data-shell-swipe': 'tap' }, parent: scrollHost }) })

    const alwaysScrollHost = e.makeEl({ tag: 'div', attrs: { _clickable: '' }, overflowX: 'scroll', scrollWidth: 390, clientWidth: 390 })
    const alwaysScrollHostNode = e.makeEl({ tag: 'ellipse', parent: e.makeEl({ tag: 'svg', attrs: { 'data-shell-swipe': 'tap' }, parent: alwaysScrollHost }) })

    const outerScroller = e.makeEl({ tag: 'div', overflowX: 'auto', scrollWidth: 640, clientWidth: 390 })
    const underOuterScrollerHost = e.makeEl({ tag: 'div', attrs: { _clickable: '' }, parent: outerScroller })
    const underOuterScrollerNode = e.makeEl({ tag: 'ellipse', parent: e.makeEl({ tag: 'svg', attrs: { 'data-shell-swipe': 'tap' }, parent: underOuterScrollerHost }) })

    const plainHost = e.makeEl({ tag: 'div', attrs: { _clickable: '' } })
    const scrollSvg = e.makeEl({ tag: 'svg', attrs: { 'data-shell-swipe': 'tap' }, overflowX: 'scroll', parent: plainHost })
    const scrollSvgNode = e.makeEl({ tag: 'ellipse', parent: scrollSvg })

    const bads = [scrollHostNode, alwaysScrollHostNode, underOuterScrollerNode, scrollSvgNode]
    e.resetStyleReads()
    for (const bad of bads) {
      e.swipeRight(bad, prose, true)
      await e.flush()
      e.swipeRight(prose, bad, false)
      await e.flush()
      e.splitSwipeRight(bad, prose)
      await e.flush()
    }
    expect(e.traversed).toEqual([])
    expect(e.reasons).toEqual(Array(bads.length * 3).fill('target_hscroll'))
    expect(e.getStyleReads()).toBeGreaterThan(0)

    // Non-overflowing overflow-x: auto host allows swipe
    const fitHost = e.makeEl({ tag: 'div', attrs: { _clickable: '' }, overflowX: 'auto', scrollWidth: 390, clientWidth: 390 })
    const fitNode = e.makeEl({ tag: 'ellipse', parent: e.makeEl({ tag: 'svg', attrs: { 'data-shell-swipe': 'tap' }, parent: fitHost }) })
    e.reasons.length = 0
    e.swipeRight(fitNode, prose, true)
    await e.flush()
    expect(e.traversed).toEqual(['k0'])
    expect(e.reasons).toEqual([])
    e.ctrl.destroy()
  })
})

function emitMouse(
  win: ReturnType<typeof makeTodoMarkEnv>['win'],
  type: 'mousedown' | 'click',
  opts: { isTrusted?: boolean; detail?: number } = {},
) {
  let prevented = false, stopped = false, immediateStopped = false
  win.emit(type, {
    type,
    isTrusted: opts.isTrusted ?? true,
    detail: opts.detail ?? 1,
    preventDefault: () => { prevented = true },
    stopPropagation: () => { stopped = true },
    stopImmediatePropagation: () => { immediateStopped = true },
  })
  return { prevented, stopped, immediateStopped }
}

const SUPPRESSED = { prevented: true, stopped: true, immediateStopped: true }
const PASSED = { prevented: false, stopped: false, immediateStopped: false }

test('tap-only svg mouse guard: suppresses trusted mousedown and nonzero-detail click before final lift, after traversal and popstate, and after cancellations across simultaneous, staggered, and split starts', async () => {
  await withFakeElement(async () => {
    const e = makeTodoMarkEnv({ watch: false })
    const prose = e.makeEl({ tag: 'p' })
    const host = e.makeEl({ tag: 'div', classes: ['dot'], attrs: { _clickable: '' } })
    const svg = e.makeEl({ tag: 'svg', attrs: { 'data-shell-swipe': 'tap' }, parent: host })
    const node = e.makeEl({ tag: 'ellipse', parent: svg })
    const bg = e.makeEl({ tag: 'polygon', parent: svg })

    // Touch and pointerdown listeners stay passive capture; mousedown/click are capture
    for (const ev of ['touchstart', 'touchmove', 'touchend', 'touchcancel', 'pointerdown']) {
      const hs = e.win.listeners.get(ev) ?? []
      expect(hs.length, `${ev} registered once`).toBe(1)
      expect(hs[0].opt, `${ev} passive capture`).toEqual({ capture: true, passive: true })
    }
    for (const ev of ['mousedown', 'click']) {
      const hs = e.win.listeners.get(ev) ?? []
      expect(hs.length, `${ev} registered once`).toBe(1)
      expect(hs[0].opt, `${ev} capture`).toEqual({ capture: true })
    }

    const startPair = (a: HTMLElement, b: HTMLElement, shape: 'sim' | 'staggered' | 'split') => {
      const a0 = e.mkTouch(1, 100, 200, a)
      const b0 = e.mkTouch(2, 100, 260, b)
      if (shape === 'sim') {
        e.win.emit('touchstart', { isTrusted: true, timeStamp: e.getClock(), touches: [a0, b0], changedTouches: [a0, b0] })
      } else if (shape === 'staggered') {
        e.win.emit('touchstart', { isTrusted: true, timeStamp: e.getClock(), touches: [a0], changedTouches: [a0] })
        e.advance(10)
        e.win.emit('touchstart', { isTrusted: true, timeStamp: e.getClock(), touches: [a0, b0], changedTouches: [b0] })
      } else {
        const ts0 = e.getClock()
        e.win.emit('touchstart', { isTrusted: true, timeStamp: ts0, touches: [a0, b0], changedTouches: [a0] })
        e.win.emit('touchstart', { isTrusted: true, timeStamp: ts0, touches: [a0, b0], changedTouches: [b0] })
      }
      return { a0, b0 }
    }

    // 1. Armed at admission before either lift, and suppresses compatibility events before final lift (staggered lift)
    for (const [a, b, label] of [[node, prose, 'node+prose'], [prose, node, 'prose+node'], [node, bg, 'node+bg']] as const) {
      for (const shape of ['sim', 'staggered', 'split'] as const) {
        startPair(a, b, shape)
        // Before either lift
        expect(emitMouse(e.win, 'mousedown'), `${label}/${shape} mousedown before lift`).toEqual(SUPPRESSED)
        e.advance(60)
        const a2 = e.mkTouch(1, 180, 200, a)
        const b2 = e.mkTouch(2, 180, 260, b)
        e.win.emit('touchmove', { isTrusted: true, timeStamp: e.getClock(), touches: [a2, b2] })
        e.advance(20)
        // First finger lifts while second remains down
        e.win.emit('touchend', { isTrusted: true, timeStamp: e.getClock(), touches: [b2], changedTouches: [a2] })
        expect(emitMouse(e.win, 'mousedown'), `${label}/${shape} mousedown before final lift`).toEqual(SUPPRESSED)
        expect(emitMouse(e.win, 'click', { detail: 1 }), `${label}/${shape} click before final lift`).toEqual(SUPPRESSED)
        // Suppressed click cleared the guard
        expect(emitMouse(e.win, 'mousedown'), `${label}/${shape} mousedown after cleared`).toEqual(PASSED)
        expect(emitMouse(e.win, 'click', { detail: 1 }), `${label}/${shape} click after cleared`).toEqual(PASSED)
        // Complete final lift
        e.advance(20)
        e.win.emit('touchend', { isTrusted: true, timeStamp: e.getClock(), touches: [], changedTouches: [b2] })
        await e.flush()
      }
    }
    expect(e.traversed.length).toBe(9)

    // 2. After completed traversal and history retargeting (popstate), and without any timed blackout expiry
    for (const shape of ['sim', 'staggered', 'split'] as const) {
      const before = e.traversed.length
      if (shape === 'split') e.splitSwipeRight(node, prose)
      else e.swipeRight(prose, node, shape === 'sim')
      await e.flush()
      expect(e.traversed.length - before, `${shape} traversed`).toBe(1)
      e.win.emit('popstate')
      e.advance(5000)
      expect(emitMouse(e.win, 'mousedown'), `${shape} mousedown after popstate`).toEqual(SUPPRESSED)
      expect(emitMouse(e.win, 'click', { detail: 1 }), `${shape} click after popstate`).toEqual(SUPPRESSED)
      expect(emitMouse(e.win, 'click', { detail: 1 }), `${shape} second click passes`).toEqual(PASSED)
    }

    // 3. After every cancellation kind: short, reversal, third finger, scroll, touchcancel, compositionstart
    const cancelKinds = ['short', 'rev', 'third', 'scroll', 'cancel', 'comp'] as const
    for (const kind of cancelKinds) {
      const { a0, b0 } = startPair(node, prose, 'sim')
      e.advance(30)
      if (kind === 'short') {
        const a1 = e.mkTouch(1, 130, 200, node), b1 = e.mkTouch(2, 130, 260, prose)
        e.win.emit('touchmove', { isTrusted: true, timeStamp: e.getClock(), touches: [a1, b1] })
        e.advance(20)
        e.win.emit('touchend', { isTrusted: true, timeStamp: e.getClock(), touches: [], changedTouches: [a1, b1] })
      } else if (kind === 'rev') {
        e.win.emit('touchmove', { isTrusted: true, timeStamp: e.getClock(), touches: [e.mkTouch(1, 160, 200, node), e.mkTouch(2, 160, 260, prose)] })
        e.advance(20)
        const a1 = e.mkTouch(1, 140, 200, node), b1 = e.mkTouch(2, 140, 260, prose)
        e.win.emit('touchmove', { isTrusted: true, timeStamp: e.getClock(), touches: [a1, b1] })
        e.advance(20)
        e.win.emit('touchend', { isTrusted: true, timeStamp: e.getClock(), touches: [], changedTouches: [a1, b1] })
      } else if (kind === 'third') {
        const c0 = e.mkTouch(3, 100, 320, prose)
        e.win.emit('touchstart', { isTrusted: true, timeStamp: e.getClock(), touches: [a0, b0, c0], changedTouches: [c0] })
        e.advance(20)
        e.win.emit('touchend', { isTrusted: true, timeStamp: e.getClock(), touches: [], changedTouches: [a0, b0, c0] })
      } else if (kind === 'scroll') {
        e.win.emit('scroll', { timeStamp: e.getClock() })
        e.advance(20)
        e.win.emit('touchend', { isTrusted: true, timeStamp: e.getClock(), touches: [], changedTouches: [a0, b0] })
      } else if (kind === 'cancel') {
        e.win.emit('touchcancel', { isTrusted: true, timeStamp: e.getClock(), touches: [] })
      } else {
        e.win.emit('compositionstart')
        e.win.emit('compositionend')
        e.win.emit('touchend', { isTrusted: true, timeStamp: e.getClock(), touches: [], changedTouches: [a0, b0] })
      }
      expect(emitMouse(e.win, 'mousedown'), `${kind} mousedown suppressed`).toEqual(SUPPRESSED)
      expect(emitMouse(e.win, 'click', { detail: 2 }), `${kind} nonzero-detail click suppressed`).toEqual(SUPPRESSED)
      expect(emitMouse(e.win, 'click', { detail: 1 }), `${kind} next click passes`).toEqual(PASSED)
      e.advance(SWIPE.recentScrollMs + 20)
    }

    e.ctrl.destroy()
  })
})

test('tap-only svg mouse guard: clears on suppressed click, fresh single touch, mouse/pen pointerdown, blur, pagehide, hidden visibility, and destroy', async () => {
  await withFakeElement(async () => {
    const e = makeTodoMarkEnv({ watch: false })
    const prose = e.makeEl({ tag: 'p' })
    const host = e.makeEl({ tag: 'div', classes: ['dot'], attrs: { _clickable: '' } })
    const svg = e.makeEl({ tag: 'svg', attrs: { 'data-shell-swipe': 'tap' }, parent: host })
    const node = e.makeEl({ tag: 'ellipse', parent: svg })

    const arm = async () => {
      e.swipeRight(node, prose, true)
      await e.flush()
      // Confirm armed via mousedown (mousedown does not clear the guard)
      expect(emitMouse(e.win, 'mousedown'), 'premise: guard armed').toEqual(SUPPRESSED)
    }

    // 1. Suppressed click
    await arm()
    expect(emitMouse(e.win, 'click', { detail: 1 })).toEqual(SUPPRESSED)
    expect(emitMouse(e.win, 'mousedown')).toEqual(PASSED)
    expect(emitMouse(e.win, 'click', { detail: 1 })).toEqual(PASSED)

    // 2. Fresh single touch
    await arm()
    const single = e.mkTouch(9, 120, 220, node)
    e.win.emit('touchstart', { isTrusted: true, timeStamp: e.getClock(), touches: [single], changedTouches: [single] })
    e.advance(20)
    e.win.emit('touchend', { isTrusted: true, timeStamp: e.getClock(), touches: [], changedTouches: [single] })
    expect(emitMouse(e.win, 'mousedown'), 'fresh single touch clears mousedown').toEqual(PASSED)
    expect(emitMouse(e.win, 'click', { detail: 1 }), 'fresh single touch clears click').toEqual(PASSED)

    // 3. Mouse pointerdown
    await arm()
    e.win.emit('pointerdown', { isTrusted: true, pointerType: 'mouse' })
    expect(emitMouse(e.win, 'mousedown'), 'mouse pointerdown clears mousedown').toEqual(PASSED)
    expect(emitMouse(e.win, 'click', { detail: 1 }), 'mouse pointerdown clears click').toEqual(PASSED)

    // 4. Pen pointerdown
    await arm()
    e.win.emit('pointerdown', { isTrusted: true, pointerType: 'pen' })
    expect(emitMouse(e.win, 'mousedown'), 'pen pointerdown clears mousedown').toEqual(PASSED)
    expect(emitMouse(e.win, 'click', { detail: 1 }), 'pen pointerdown clears click').toEqual(PASSED)

    // 5. Window blur
    await arm()
    e.win.emit('blur')
    expect(emitMouse(e.win, 'mousedown'), 'blur clears mousedown').toEqual(PASSED)
    expect(emitMouse(e.win, 'click', { detail: 1 }), 'blur clears click').toEqual(PASSED)

    // 6. pagehide
    await arm()
    e.win.emit('pagehide')
    expect(emitMouse(e.win, 'mousedown'), 'pagehide clears mousedown').toEqual(PASSED)
    expect(emitMouse(e.win, 'click', { detail: 1 }), 'pagehide clears click').toEqual(PASSED)

    // 7. visibilitychange (visible does not clear; hidden clears)
    await arm()
    e.doc.visibilityState = 'visible'
    e.doc.emit('visibilitychange')
    expect(emitMouse(e.win, 'mousedown'), 'visible visibilitychange keeps armed').toEqual(SUPPRESSED)
    e.doc.visibilityState = 'hidden'
    e.doc.emit('visibilitychange')
    e.doc.visibilityState = 'visible'
    expect(emitMouse(e.win, 'mousedown'), 'hidden visibility clears mousedown').toEqual(PASSED)
    expect(emitMouse(e.win, 'click', { detail: 1 }), 'hidden visibility clears click').toEqual(PASSED)

    // 8. destroy() clears and detaches all listeners
    await arm()
    e.ctrl.destroy()
    for (const hs of e.win.listeners.values()) expect(hs).toEqual([])
    expect(emitMouse(e.win, 'mousedown'), 'destroy removes guard').toEqual(PASSED)
    expect(emitMouse(e.win, 'click', { detail: 1 }), 'destroy removes guard').toEqual(PASSED)
  })
})

test('tap-only svg mouse guard: preserves keyboard and scripted clicks, ignores untrusted or touch clear events, and does not arm on non-waived or refused starts', async () => {
  await withFakeElement(async () => {
    const e = makeTodoMarkEnv({ watch: true })
    const prose = e.makeEl({ tag: 'p' })
    const host = e.makeEl({ tag: 'div', classes: ['dot'], attrs: { _clickable: '' } })
    const svg = e.makeEl({ tag: 'svg', attrs: { 'data-shell-swipe': 'tap' }, parent: host })
    const node = e.makeEl({ tag: 'ellipse', parent: svg })

    // Arm via split start
    e.splitSwipeRight(prose, node)
    await e.flush()

    // Keyboard click (trusted, detail === 0) passes and leaves guard armed
    expect(emitMouse(e.win, 'click', { isTrusted: true, detail: 0 }), 'keyboard click passes').toEqual(PASSED)
    // Scripted clicks and mousedown (untrusted) pass and leave guard armed
    expect(emitMouse(e.win, 'mousedown', { isTrusted: false, detail: 1 }), 'scripted mousedown passes').toEqual(PASSED)
    expect(emitMouse(e.win, 'click', { isTrusted: false, detail: 1 }), 'scripted click detail=1 passes').toEqual(PASSED)
    expect(emitMouse(e.win, 'click', { isTrusted: false, detail: 0 }), 'scripted click detail=0 passes').toEqual(PASSED)
    // Touch pointerdown and untrusted mouse/pen pointerdown and untrusted single touch do not clear
    e.win.emit('pointerdown', { isTrusted: true, pointerType: 'touch', isPrimary: true })
    e.win.emit('pointerdown', { isTrusted: true, pointerType: 'touch', isPrimary: false })
    e.win.emit('pointerdown', { isTrusted: false, pointerType: 'mouse' })
    e.win.emit('pointerdown', { isTrusted: false, pointerType: 'pen' })
    const untrusted = e.mkTouch(7, 100, 200, node)
    e.win.emit('touchstart', { isTrusted: false, timeStamp: e.getClock(), touches: [untrusted], changedTouches: [untrusted] })
    // Guard is still armed for the pending compatibility events
    expect(emitMouse(e.win, 'mousedown'), 'still armed after bypasses').toEqual(SUPPRESSED)
    expect(emitMouse(e.win, 'click', { detail: 1 }), 'compat click still suppressed').toEqual(SUPPRESSED)

    // Non-waived starts do not arm: plain prose, Todoer lit item, Todoer row mark
    e.swipeRight(prose, prose, true)
    await e.flush()
    expect(emitMouse(e.win, 'mousedown'), 'plain prose does not arm').toEqual(PASSED)
    expect(emitMouse(e.win, 'click', { detail: 1 }), 'plain prose does not arm').toEqual(PASSED)

    const lit = e.makeEl({ tag: 'div', classes: ['content'], attrs: { _clickable: '', 'data-todoer-line-dim': '' } })
    Object.assign(e.win, { _todoer_windows: { light: { el: lit } } })
    e.swipeRight(lit, prose, true)
    await e.flush()
    expect(emitMouse(e.win, 'mousedown'), 'lit item does not arm').toEqual(PASSED)
    expect(emitMouse(e.win, 'click', { detail: 1 }), 'lit item does not arm').toEqual(PASSED)

    const row = e.makeEl({ tag: 'div', classes: ['list-item'], todoRow: true })
    const rowMark = e.makeEl({ tag: 'mark', classes: ['label'], parent: row })
    e.swipeRight(rowMark, prose, true)
    await e.flush()
    expect(emitMouse(e.win, 'mousedown'), 'todo row mark does not arm').toEqual(PASSED)
    expect(emitMouse(e.win, 'click', { detail: 1 }), 'todo row mark does not arm').toEqual(PASSED)

    // Refused marked-SVG starts do not arm: sep_min, target_ctrl (partner button), target_hscroll, abandoned split half-1
    const s1 = e.mkTouch(1, 100, 200, node), s2 = e.mkTouch(2, 103, 200, node)
    e.win.emit('touchstart', { isTrusted: true, timeStamp: e.getClock(), touches: [s1, s2], changedTouches: [s1, s2] })
    e.win.emit('touchend', { isTrusted: true, timeStamp: e.getClock() + 10, touches: [], changedTouches: [s1, s2] })
    expect(emitMouse(e.win, 'mousedown'), 'sep_min refusal does not arm').toEqual(PASSED)

    const btn = e.makeEl({ tag: 'button' })
    e.swipeRight(node, btn, true)
    await e.flush()
    expect(emitMouse(e.win, 'mousedown'), 'target_ctrl refusal does not arm').toEqual(PASSED)

    const scrollHost = e.makeEl({ tag: 'div', attrs: { _clickable: '' }, overflowX: 'scroll' })
    const scrollNode = e.makeEl({ tag: 'ellipse', parent: e.makeEl({ tag: 'svg', attrs: { 'data-shell-swipe': 'tap' }, parent: scrollHost }) })
    e.swipeRight(scrollNode, prose, true)
    await e.flush()
    expect(emitMouse(e.win, 'mousedown'), 'target_hscroll refusal does not arm').toEqual(PASSED)

    const halfA = e.mkTouch(1, 100, 200, node), halfB = e.mkTouch(2, 100, 260, prose)
    e.win.emit('touchstart', { isTrusted: true, timeStamp: e.getClock(), touches: [halfA, halfB], changedTouches: [halfA] })
    e.advance(20)
    e.win.emit('touchend', { isTrusted: true, timeStamp: e.getClock(), touches: [], changedTouches: [halfA, halfB] })
    expect(emitMouse(e.win, 'mousedown'), 'abandoned split half-1 does not arm').toEqual(PASSED)

    // Simultaneous non-waived prose swipe clears any stale armed guard from a prior waived swipe
    e.swipeRight(node, prose, true)
    await e.flush()
    expect(emitMouse(e.win, 'mousedown'), 'premise: armed before prose swipe').toEqual(SUPPRESSED)
    e.swipeRight(prose, prose, true)
    await e.flush()
    expect(emitMouse(e.win, 'mousedown'), 'non-waived simultaneous swipe clears stale guard').toEqual(PASSED)
    expect(emitMouse(e.win, 'click', { detail: 1 }), 'non-waived simultaneous swipe clears stale guard').toEqual(PASSED)

    e.ctrl.destroy()
  })
})

type EdgeVp = { readonly width?: number; readonly scale?: number; readonly offsetLeft?: number; readonly offsetTop?: number; readonly innerWidth?: number }
const STD_VP: EdgeVp = { width: 390, scale: 1, offsetLeft: 0, offsetTop: 0, innerWidth: 390 }
const edgeDown = (
  time: number,
  touches: TouchSample[],
  changed: TouchSample[] = touches,
  eligible = true,
  viewport: EdgeVp | null | undefined = STD_VP,
): SwipeInput =>
  ({ type: 'touchstart', time, touches, changed, eligible, viewport })

const singleEdgeSwipe = (
  x0: number,
  dx: number,
  dy = 0,
  endTime = 200,
  vp: EdgeVp | null | undefined = STD_VP,
  eligible = true,
  id = 1,
  t0 = 0,
): SwipeInput[] => [
  edgeDown(t0, [t(id, x0, 200)], [t(id, x0, 200)], eligible, vp),
  move(t0 + Math.round(endTime / 2), [t(id, x0 + dx / 2, 200 + dy / 2)]),
  move(t0 + endTime - 10, [t(id, x0 + dx, 200 + dy)]),
  up(t0 + endTime, [], [t(id, x0 + dx, 200 + dy)]),
]

const EDGE_REDUCER_TABLE: ReadonlyArray<{ name: string; inputs: SwipeInput[]; expected: SwipeDirection[]; reasons?: SwipeReason[] }> = [
  // Band edges on both sides: just inside, on, and outside 24 px
  { name: 'left band at x=0 -> Back (-1)', inputs: singleEdgeSwipe(0, 60), expected: [-1] },
  { name: 'left band inside at x=12 -> Back (-1)', inputs: singleEdgeSwipe(12, 60), expected: [-1] },
  { name: 'left band inclusive at x=24 -> Back (-1)', inputs: singleEdgeSwipe(24, 60), expected: [-1] },
  { name: 'left band outside at x=-0.1 -> ignored', inputs: singleEdgeSwipe(-0.1, 80), expected: [] },
  { name: 'left band outside at x=24.1 -> ignored', inputs: singleEdgeSwipe(24.1, 80), expected: [] },
  { name: 'left band outside at x=25 -> ignored', inputs: singleEdgeSwipe(25, 80), expected: [] },
  { name: 'central start at x=180 -> ignored', inputs: singleEdgeSwipe(180, 80), expected: [] },
  { name: 'right band inclusive at x=width-24 (366) -> Forward (+1)', inputs: singleEdgeSwipe(366, -60), expected: [1] },
  { name: 'right band inside at x=378 -> Forward (+1)', inputs: singleEdgeSwipe(378, -60), expected: [1] },
  { name: 'right band inclusive at x=width (390) -> Forward (+1)', inputs: singleEdgeSwipe(390, -60), expected: [1] },
  { name: 'right band outside at x=width-24.1 (365.9) -> ignored', inputs: singleEdgeSwipe(365.9, -80), expected: [] },
  { name: 'right band outside at x=width-25 (365) -> ignored', inputs: singleEdgeSwipe(365, -80), expected: [] },
  { name: 'right band outside at x=width+0.1 (390.1) -> ignored', inputs: singleEdgeSwipe(390.1, -80), expected: [] },
  // Never acquire edge mid-stroke
  {
    name: 'never acquire left edge mid-stroke (30 -> 10 -> 90) -> ignored',
    inputs: [edgeDown(0, [t(1, 30, 200)]), move(40, [t(1, 10, 200)]), move(100, [t(1, 90, 200)]), up(140, [], [t(1, 90, 200)])],
    expected: [],
  },
  {
    name: 'never acquire right edge mid-stroke (350 -> 380 -> 300) -> ignored',
    inputs: [edgeDown(0, [t(1, 350, 200)]), move(40, [t(1, 380, 200)]), move(100, [t(1, 300, 200)]), up(140, [], [t(1, 300, 200)])],
    expected: [],
  },
  // Visual viewport geometry at rest: missing, nonfinite, overlapping, displaced, pinch zoom, rounding/alignment
  { name: 'missing viewport -> ignored', inputs: singleEdgeSwipe(10, 80, 0, 200, null), expected: [] },
  { name: 'nonfinite viewport width (NaN) -> ignored', inputs: singleEdgeSwipe(10, 80, 0, 200, { ...STD_VP, width: Number.NaN }), expected: [] },
  { name: 'nonfinite viewport scale (Infinity) -> ignored', inputs: singleEdgeSwipe(10, 80, 0, 200, { ...STD_VP, scale: Number.POSITIVE_INFINITY }), expected: [] },
  { name: 'nonfinite viewport offsetLeft (NaN) -> ignored', inputs: singleEdgeSwipe(10, 80, 0, 200, { ...STD_VP, offsetLeft: Number.NaN }), expected: [] },
  { name: 'nonfinite viewport offsetTop (NaN) -> ignored', inputs: singleEdgeSwipe(10, 80, 0, 200, { ...STD_VP, offsetTop: Number.NaN }), expected: [] },
  { name: 'overlapping bands at width=48 -> ignored', inputs: singleEdgeSwipe(24, 80, 0, 200, { width: 48, scale: 1, offsetLeft: 0, offsetTop: 0, innerWidth: 48 }), expected: [] },
  { name: 'overlapping bands at width=40 -> ignored', inputs: singleEdgeSwipe(10, 80, 0, 200, { width: 40, scale: 1, offsetLeft: 0, offsetTop: 0, innerWidth: 40 }), expected: [] },
  { name: 'narrow non-overlapping width=49 left x=24 -> Back (-1)', inputs: singleEdgeSwipe(24, 60, 0, 200, { width: 49, scale: 1, offsetLeft: 0, offsetTop: 0, innerWidth: 49 }), expected: [-1] },
  { name: 'narrow non-overlapping width=49 right x=25 -> Forward (+1)', inputs: singleEdgeSwipe(25, -60, 0, 200, { width: 49, scale: 1, offsetLeft: 0, offsetTop: 0, innerWidth: 49 }), expected: [1] },
  { name: 'narrow non-overlapping width=49 gap x=24.5 -> ignored', inputs: singleEdgeSwipe(24.5, 80, 0, 200, { width: 49, scale: 1, offsetLeft: 0, offsetTop: 0, innerWidth: 49 }), expected: [] },
  { name: 'horizontally displaced offsetLeft=1 -> ignored', inputs: singleEdgeSwipe(10, 80, 0, 200, { ...STD_VP, offsetLeft: 1 }), expected: [] },
  { name: 'horizontally displaced offsetLeft=-0.6 -> ignored', inputs: singleEdgeSwipe(10, 80, 0, 200, { ...STD_VP, offsetLeft: -0.6 }), expected: [] },
  { name: 'offsetLeft within 0.5 tolerance -> Back (-1)', inputs: singleEdgeSwipe(10, 80, 0, 200, { ...STD_VP, offsetLeft: 0.5 }), expected: [-1] },
  { name: 'scale within 0.01 tolerance (1.0095) -> Back (-1)', inputs: singleEdgeSwipe(10, 80, 0, 200, { ...STD_VP, scale: 1.0095 }), expected: [-1] },
  { name: 'scale within 0.01 tolerance (0.9905) -> Forward (+1)', inputs: singleEdgeSwipe(380, -80, 0, 200, { ...STD_VP, scale: 0.9905 }), expected: [1] },
  { name: 'pinch zoom beyond 0.01 tolerance (1.011) -> ignored', inputs: singleEdgeSwipe(10, 80, 0, 200, { ...STD_VP, scale: 1.011 }), expected: [] },
  { name: 'pinch zoom beyond 0.01 tolerance (0.989) -> ignored', inputs: singleEdgeSwipe(380, -80, 0, 200, { ...STD_VP, scale: 0.989 }), expected: [] },
  { name: 'rounded innerWidth (390) with subpixel vv.width (389.6) at x=365.6 -> Forward (+1)', inputs: singleEdgeSwipe(365.6, -60, 0, 200, { width: 389.6, scale: 1, offsetLeft: 0, offsetTop: 0, innerWidth: 390 }), expected: [1] },
  { name: 'rounded innerWidth (390) with subpixel vv.width (390.4) at x=390.4 -> Forward (+1)', inputs: singleEdgeSwipe(390.4, -60, 0, 200, { width: 390.4, scale: 1, offsetLeft: 0, offsetTop: 0, innerWidth: 390 }), expected: [1] },
  { name: 'scaled aligned width (innerWidth=390, vv.width=386.5, scale=1.009) at x=362.5 -> Forward (+1)', inputs: singleEdgeSwipe(362.5, -60, 0, 200, { width: 386.5, scale: 1.009, offsetLeft: 0, offsetTop: 0, innerWidth: 390 }), expected: [1] },
  { name: 'misaligned vv.width (320 vs innerWidth 390) -> ignored', inputs: singleEdgeSwipe(10, 80, 0, 200, { width: 320, scale: 1, offsetLeft: 0, offsetTop: 0, innerWidth: 390 }), expected: [] },
  // Distance, duration, ratio, maxVert, early vertical drift
  { name: 'left edge 59 px -> short', inputs: singleEdgeSwipe(10, 59), expected: [], reasons: ['short'] },
  { name: 'left edge 59.9 px -> short', inputs: singleEdgeSwipe(10, 59.9), expected: [], reasons: ['short'] },
  { name: 'right edge -59 px -> short', inputs: singleEdgeSwipe(380, -59), expected: [], reasons: ['short'] },
  { name: 'right edge -59.9 px -> short', inputs: singleEdgeSwipe(380, -59.9), expected: [], reasons: ['short'] },
  { name: 'left edge exact 1000 ms -> Back (-1)', inputs: singleEdgeSwipe(10, 70, 0, 1000), expected: [-1] },
  { name: 'left edge 1001 ms -> max_ms', inputs: singleEdgeSwipe(10, 70, 0, 1001), expected: [], reasons: ['max_ms'] },
  { name: 'right edge exact 1000 ms -> Forward (+1)', inputs: singleEdgeSwipe(380, -70, 0, 1000), expected: [1] },
  { name: 'right edge 1001 ms -> max_ms', inputs: singleEdgeSwipe(380, -70, 0, 1001), expected: [], reasons: ['max_ms'] },
  { name: 'left edge exact 3:1 ratio (60 dx, 20 dy) -> Back (-1)', inputs: singleEdgeSwipe(10, 60, 20), expected: [-1] },
  { name: 'left edge worse than 3:1 (60 dx, 21 dy) -> ignored', inputs: singleEdgeSwipe(10, 60, 21), expected: [] },
  { name: 'right edge exact 3:1 ratio (-60 dx, 20 dy) -> Forward (+1)', inputs: singleEdgeSwipe(380, -60, 20), expected: [1] },
  { name: 'right edge worse than 3:1 (-60 dx, 21 dy) -> ignored', inputs: singleEdgeSwipe(380, -60, 21), expected: [] },
  { name: 'left edge exact maxVert 56 (180 dx, 56 dy) -> Back (-1)', inputs: singleEdgeSwipe(10, 180, 56), expected: [-1] },
  { name: 'left edge over maxVert 56 (180 dx, 57 dy) -> ignored', inputs: singleEdgeSwipe(10, 180, 57), expected: [] },
  { name: 'right edge exact maxVert 56 (-180 dx, 56 dy) -> Forward (+1)', inputs: singleEdgeSwipe(380, -180, 56), expected: [1] },
  { name: 'right edge over maxVert 56 (-180 dx, 57 dy) -> ignored', inputs: singleEdgeSwipe(380, -180, 57), expected: [] },
  {
    name: 'early per-sample vertical limit (23 dx, 13 dy) -> ignored',
    inputs: [edgeDown(0, [t(1, 10, 200)]), move(30, [t(1, 33, 213)]), move(100, [t(1, 100, 213)]), up(140, [], [t(1, 100, 213)])],
    expected: [],
  },
  // Fixed direction by edge and 8 px first-clear-movement abandon
  { name: 'left edge going outward (-80) -> ignored', inputs: singleEdgeSwipe(20, -80), expected: [] },
  { name: 'right edge going outward (+80) -> ignored', inputs: singleEdgeSwipe(370, 80), expected: [] },
  {
    name: 'left edge outward first movement (-8, 0) abandons even if reversed to +80',
    inputs: [edgeDown(0, [t(1, 20, 200)]), move(20, [t(1, 12, 200)]), move(80, [t(1, 100, 200)]), up(120, [], [t(1, 100, 200)])],
    expected: [],
  },
  {
    name: 'right edge outward first movement (+8, 0) abandons even if reversed to -80',
    inputs: [edgeDown(0, [t(1, 370, 200)]), move(20, [t(1, 378, 200)]), move(80, [t(1, 290, 200)]), up(120, [], [t(1, 290, 200)])],
    expected: [],
  },
  {
    name: 'left edge predominantly vertical first movement (0, 8) abandons even at scroll limit',
    inputs: [edgeDown(0, [t(1, 10, 200)]), move(20, [t(1, 10, 208)]), move(80, [t(1, 90, 208)]), up(120, [], [t(1, 90, 208)])],
    expected: [],
  },
  {
    name: 'left edge diagonal-vertical first movement (5, 7, hypot 8.6) abandons',
    inputs: [edgeDown(0, [t(1, 10, 200)]), move(20, [t(1, 15, 207)]), move(80, [t(1, 90, 207)]), up(120, [], [t(1, 90, 207)])],
    expected: [],
  },
  {
    name: 'right edge predominantly vertical first movement (0, -8) abandons even at scroll limit',
    inputs: [edgeDown(0, [t(1, 380, 200)]), move(20, [t(1, 380, 192)]), move(80, [t(1, 300, 192)]), up(120, [], [t(1, 300, 192)])],
    expected: [],
  },
  {
    name: 'right edge diagonal-vertical first movement (-5, 7, hypot 8.6) abandons',
    inputs: [edgeDown(0, [t(1, 380, 200)]), move(20, [t(1, 375, 207)]), move(80, [t(1, 300, 207)]), up(120, [], [t(1, 300, 207)])],
    expected: [],
  },
  {
    name: 'sub-8 px wobble (-4, 0 then 0, 5) followed by clean inward move -> Back (-1)',
    inputs: [edgeDown(0, [t(1, 12, 200)]), move(15, [t(1, 8, 200)]), move(30, [t(1, 12, 205)]), move(60, [t(1, 20, 205)]), move(110, [t(1, 80, 205)]), up(140, [], [t(1, 80, 205)])],
    expected: [-1],
  },
  {
    name: 'inward horizontal first clear movement (8, 2) -> Back (-1)',
    inputs: [edgeDown(0, [t(1, 10, 200)]), move(20, [t(1, 18, 202)]), move(90, [t(1, 70, 202)]), up(120, [], [t(1, 70, 202)])],
    expected: [-1],
  },
  // Peak vertical excursion and reversal
  {
    name: 'peak vertical excursion (70, 22) then lift (61, 0) -> ratio refusal',
    inputs: [edgeDown(0, [t(1, 10, 200)]), move(50, [t(1, 80, 222)]), up(100, [], [t(1, 71, 200)])],
    expected: [],
    reasons: ['ratio'],
  },
  {
    name: 'reversal > 10 px (+70 -> +59 -> +90) -> rev refusal',
    inputs: [edgeDown(0, [t(1, 10, 200)]), move(50, [t(1, 80, 200)]), move(80, [t(1, 69, 200)]), move(120, [t(1, 100, 200)]), up(150, [], [t(1, 100, 200)])],
    expected: [],
    reasons: ['rev'],
  },
  {
    name: 'retreat within 10 px (+70 -> +60 lift) -> Back (-1)',
    inputs: [edgeDown(0, [t(1, 10, 200)]), move(60, [t(1, 80, 200)]), up(100, [], [t(1, 70, 200)])],
    expected: [-1],
  },
  {
    name: 'lift reversal in changedTouches (+80 -> +69) -> rev refusal',
    inputs: [edgeDown(0, [t(1, 10, 200)]), move(60, [t(1, 90, 200)]), up(100, [], [t(1, 79, 200)])],
    expected: [],
    reasons: ['rev'],
  },
  // Final-only (no touchmove) success and failures
  {
    name: 'final-only left edge lift without move (+60) -> Back (-1)',
    inputs: [edgeDown(0, [t(1, 10, 200)]), up(120, [], [t(1, 70, 200)])],
    expected: [-1],
  },
  {
    name: 'final-only right edge lift without move (-60) -> Forward (+1)',
    inputs: [edgeDown(0, [t(1, 380, 200)]), up(120, [], [t(1, 320, 200)])],
    expected: [1],
  },
  {
    name: 'final-only short (+59) -> short',
    inputs: [edgeDown(0, [t(1, 10, 200)]), up(120, [], [t(1, 69, 200)])],
    expected: [],
    reasons: ['short'],
  },
  {
    name: 'final-only bad ratio (+60, 21) -> vert',
    inputs: [edgeDown(0, [t(1, 10, 200)]), up(120, [], [t(1, 70, 221)])],
    expected: [],
    reasons: ['vert'],
  },
  {
    name: 'final-only outward (-70) -> rev',
    inputs: [edgeDown(0, [t(1, 20, 200)]), up(120, [], [t(1, -50, 200)])],
    expected: [],
    reasons: ['rev'],
  },
  {
    name: 'final-only vertical (0, 70) -> vert',
    inputs: [edgeDown(0, [t(1, 10, 200)]), up(120, [], [t(1, 10, 270)])],
    expected: [],
    reasons: ['vert'],
  },
  {
    name: 'final-only too slow (1001 ms) -> max_ms',
    inputs: [edgeDown(0, [t(1, 10, 200)]), up(1001, [], [t(1, 70, 200)])],
    expected: [],
    reasons: ['max_ms'],
  },
  // Bad lists, identities, nonfinite samples, ordered event times, nobody left down, ineligible, recovery
  {
    name: 'mismatched id on touchmove -> bad_list',
    inputs: [edgeDown(0, [t(1, 10, 200)]), move(40, [t(2, 80, 200)]), up(80, [], [t(1, 80, 200)])],
    expected: [],
    reasons: ['bad_list'],
  },
  {
    name: 'mismatched id on touchend -> bad_end',
    inputs: [edgeDown(0, [t(1, 10, 200)]), move(40, [t(1, 80, 200)]), up(80, [], [t(2, 80, 200)])],
    expected: [],
    reasons: ['bad_end'],
  },
  {
    name: 'nonfinite sample on touchmove -> bad_list',
    inputs: [edgeDown(0, [t(1, 10, 200)]), move(40, [t(1, Number.NaN, 200)]), up(80, [], [t(1, 80, 200)])],
    expected: [],
    reasons: ['bad_list'],
  },
  {
    name: 'nonfinite sample on touchend -> bad_end',
    inputs: [edgeDown(0, [t(1, 10, 200)]), move(40, [t(1, 80, 200)]), up(80, [], [t(1, Number.POSITIVE_INFINITY, 200)])],
    expected: [],
    reasons: ['bad_end'],
  },
  {
    name: 'out-of-order move timestamp (100 -> 150 -> 140) -> bad_time',
    inputs: [edgeDown(100, [t(1, 10, 200)]), move(150, [t(1, 40, 200)]), move(140, [t(1, 80, 200)]), up(180, [], [t(1, 80, 200)])],
    expected: [],
    reasons: ['bad_time'],
  },
  {
    name: 'out-of-order lift timestamp (100 -> 150 -> 149) -> bad_time',
    inputs: [edgeDown(100, [t(1, 10, 200)]), move(150, [t(1, 80, 200)]), up(149, [], [t(1, 80, 200)])],
    expected: [],
    reasons: ['bad_time'],
  },
  {
    name: 'NaN timestamp on lift -> bad_time',
    inputs: [edgeDown(100, [t(1, 10, 200)]), move(150, [t(1, 80, 200)]), up(Number.NaN, [], [t(1, 80, 200)])],
    expected: [],
    reasons: ['bad_time'],
  },
  {
    name: 'nobody left down: remaining touch at lift -> bad_end',
    inputs: [edgeDown(0, [t(1, 10, 200)]), move(40, [t(1, 80, 200)]), up(80, [t(2, 200, 200)], [t(1, 80, 200)]), up(100, [], [t(2, 200, 200)])],
    expected: [],
    reasons: ['bad_end'],
  },
  {
    name: 'empty changedTouches on lift -> bad_end',
    inputs: [edgeDown(0, [t(1, 10, 200)]), move(40, [t(1, 80, 200)]), up(80, [], [])],
    expected: [],
    reasons: ['bad_end'],
  },
  {
    name: 'ineligible edge start -> ignored',
    inputs: singleEdgeSwipe(10, 80, 0, 200, STD_VP, false),
    expected: [],
  },
  {
    name: 'fresh edge swipe succeeds after rejected single',
    inputs: [
      edgeDown(0, [t(1, 10, 200)]),
      move(40, [t(1, 80, 200)]),
      move(60, [t(1, 60, 200)]),
      up(80, [], [t(1, 60, 200)]),
      ...singleEdgeSwipe(380, -70, 0, 150, STD_VP, true, 2, 200),
    ],
    expected: [1],
  },
]

for (const row of EDGE_REDUCER_TABLE) {
  test(`edge reducer: ${row.name}`, () => {
    let state: SwipeState = IDLE_SWIPE_STATE
    const actions: SwipeDirection[] = []
    const reasons: SwipeReason[] = []
    for (const input of row.inputs) {
      const step = stepSwipeSequence(state, input)
      state = step.state
      if (step.action !== null) actions.push(step.action)
      if (step.reason !== null) reasons.push(step.reason)
    }
    expect(actions).toEqual(row.expected)
    expect(state).toEqual(IDLE_SWIPE_STATE)
    if (row.reasons) expect(reasons).toEqual(row.reasons)
  })
}

test('edge reducer: crossing 60 px alone on touchmove emits no action until sole lift', () => {
  let state = stepSwipeSequence(IDLE_SWIPE_STATE, edgeDown(0, [t(1, 10, 200)])).state
  const m1 = stepSwipeSequence(state, move(40, [t(1, 70, 200)]))
  expect(m1.action).toBeNull()
  const m2 = stepSwipeSequence(m1.state, move(80, [t(1, 110, 200)]))
  expect(m2.action).toBeNull()
  const lift = stepSwipeSequence(m2.state, up(100, [], [t(1, 110, 200)]))
  expect(lift).toEqual({ state: IDLE_SWIPE_STATE, action: -1, reason: null })
})

const EDGE_PAIR_REDUCER_TABLE: ReadonlyArray<{ name: string; inputs: SwipeInput[]; expected: SwipeDirection[]; reasons?: SwipeReason[] }> = [
  // Within both limits (exact 12 px and exact 150 ms): discards single, uses pair clock and pair direction
  {
    name: 'pair promotes at exact 12 px and 150 ms, overrides left edge to Forward (+1), and resets pair clock',
    inputs: [
      edgeDown(0, [t(1, 10, 200)]),
      move(150, [t(1, 22, 200)]),
      edgeDown(150, [t(1, 22, 200), t(2, 22, 260)], [t(2, 22, 260)]),
      move(700, [t(1, -18, 200), t(2, -18, 260)]),
      up(1150, [], [t(1, -48, 200), t(2, -48, 260)]), // 1150 - 150 = 1000 ms (from pair start, > 1000 from finger 1)
    ],
    expected: [1],
  },
  {
    name: 'pair promotes after 8 px vertical edge abandon while still within 12 px and 150 ms',
    inputs: [
      edgeDown(0, [t(1, 10, 200)]),
      move(20, [t(1, 10, 208)]),
      edgeDown(40, [t(1, 10, 208), t(2, 10, 268)], [t(2, 10, 268)]),
      move(100, [t(1, 80, 208), t(2, 80, 268)]),
      up(140, [], [t(1, 80, 208), t(2, 80, 268)]),
    ],
    expected: [-1],
  },
  {
    name: 'pair promotes after 8 px outward edge abandon while still within 12 px and 150 ms',
    inputs: [
      edgeDown(0, [t(1, 20, 200)]),
      move(20, [t(1, 12, 200)]),
      edgeDown(40, [t(1, 12, 200), t(2, 12, 260)], [t(2, 12, 260)]),
      move(100, [t(1, 82, 200), t(2, 82, 260)]),
      up(140, [], [t(1, 82, 200), t(2, 82, 260)]),
    ],
    expected: [-1],
  },
  {
    name: 'pair promotes when single start was ineligible (eligible=false on finger 1, eligible=true on pair)',
    inputs: [
      edgeDown(0, [t(1, 10, 200)], [t(1, 10, 200)], false),
      edgeDown(30, [t(1, 10, 200), t(2, 10, 260)], [t(2, 10, 260)], true),
      move(100, [t(1, 80, 200), t(2, 80, 260)]),
      up(140, [], [t(1, 80, 200), t(2, 80, 260)]),
    ],
    expected: [-1],
  },
  // Past either limit: retires pairing permanently while valid edge stroke continues
  {
    name: 'past 12 px (12.1 px) retires pairing while valid left edge stroke continues to Back (-1)',
    inputs: [
      edgeDown(0, [t(1, 10, 200)]),
      move(20, [t(1, 22.1, 200)]),
      move(100, [t(1, 75, 200)]),
      up(140, [], [t(1, 75, 200)]),
    ],
    expected: [-1],
  },
  {
    name: 'past 150 ms (151 ms) retires pairing while valid right edge stroke continues to Forward (+1)',
    inputs: [
      edgeDown(0, [t(1, 380, 200)]),
      move(151, [t(1, 378, 200)]),
      move(260, [t(1, 310, 200)]),
      up(300, [], [t(1, 310, 200)]),
    ],
    expected: [1],
  },
  {
    name: 'moving out past 12 px (15 px) and back within 12 px (5 px) latches pairable=false: second finger rejected and never yields single',
    inputs: [
      edgeDown(0, [t(1, 10, 200)]),
      move(20, [t(1, 25, 200)]),
      move(40, [t(1, 15, 200)]),
      edgeDown(50, [t(1, 15, 200), t(2, 15, 260)], [t(2, 15, 260)]),
      up(70, [t(1, 15, 200)], [t(2, 15, 260)]),
      move(120, [t(1, 90, 200)]),
      up(150, [], [t(1, 90, 200)]),
    ],
    expected: [],
    reasons: ['extra_start'],
  },
  {
    name: 'waiting past 150 ms (151 ms) then adding second finger rejected and never yields single',
    inputs: [
      edgeDown(0, [t(1, 10, 200)]),
      move(151, [t(1, 12, 200)]),
      edgeDown(160, [t(1, 12, 200), t(2, 12, 260)], [t(2, 12, 260)]),
      up(180, [t(1, 12, 200)], [t(2, 12, 260)]),
      move(240, [t(1, 90, 200)]),
      up(280, [], [t(1, 90, 200)]),
    ],
    expected: [],
    reasons: ['extra_start'],
  },
  // Second-down sample itself exceeds 12 px or 150 ms
  {
    name: 'second-down sample exceeding 12 px (12.1 px) rejects pair and never yields single',
    inputs: [
      edgeDown(0, [t(1, 10, 200)]),
      edgeDown(40, [t(1, 22.1, 200), t(2, 22.1, 260)], [t(2, 22.1, 260)]),
      up(60, [t(1, 22.1, 200)], [t(2, 22.1, 260)]),
      move(120, [t(1, 90, 200)]),
      up(150, [], [t(1, 90, 200)]),
    ],
    expected: [],
    reasons: ['pre_move'],
  },
  {
    name: 'second-down sample exceeding 150 ms (151 ms) rejects pair and never yields single',
    inputs: [
      edgeDown(0, [t(1, 10, 200)]),
      edgeDown(151, [t(1, 10, 200), t(2, 10, 260)], [t(2, 10, 260)]),
      up(170, [t(1, 10, 200)], [t(2, 10, 260)]),
      move(220, [t(1, 90, 200)]),
      up(260, [], [t(1, 90, 200)]),
    ],
    expected: [],
    reasons: ['pair_gap'],
  },
  {
    name: 'out-of-order second-down timestamp after move (100 -> 140 -> 130) -> bad_time and never yields single',
    inputs: [
      edgeDown(100, [t(1, 10, 200)]),
      move(140, [t(1, 15, 200)]),
      edgeDown(130, [t(1, 15, 200), t(2, 15, 260)], [t(2, 15, 260)]),
      up(160, [t(1, 15, 200)], [t(2, 15, 260)]),
      move(200, [t(1, 90, 200)]),
      up(220, [], [t(1, 90, 200)]),
    ],
    expected: [],
    reasons: ['bad_time'],
  },
  // Refused second, third finger, failed pair, or remaining finger after lift never yields single
  {
    name: 'refused second finger (ineligible pair) never falls back to single',
    inputs: [
      edgeDown(0, [t(1, 10, 200)], [t(1, 10, 200)], true),
      edgeDown(30, [t(1, 10, 200), t(2, 10, 260)], [t(2, 10, 260)], false),
      up(50, [t(1, 10, 200)], [t(2, 10, 260)]),
      move(120, [t(1, 90, 200)]),
      up(150, [], [t(1, 90, 200)]),
    ],
    expected: [],
    reasons: ['ineligible'],
  },
  {
    name: 'third finger during edge stroke rejects through all-up and never yields single',
    inputs: [
      edgeDown(0, [t(1, 10, 200)]),
      move(30, [t(1, 40, 200)]),
      edgeDown(40, [t(1, 40, 200), t(2, 40, 260), t(3, 40, 320)], [t(2, 40, 260), t(3, 40, 320)]),
      up(60, [t(1, 40, 200)], [t(2, 40, 260), t(3, 40, 320)]),
      move(100, [t(1, 100, 200)]),
      up(130, [], [t(1, 100, 200)]),
    ],
    expected: [],
    reasons: ['third'],
  },
  {
    name: 'failed pair (sep_min) rejects through all-up and remaining edge finger never yields single',
    inputs: [
      edgeDown(0, [t(1, 10, 200)]),
      edgeDown(20, [t(1, 10, 200), t(2, 10, 205)], [t(2, 10, 205)]),
      up(40, [t(1, 10, 200)], [t(2, 10, 205)]),
      move(100, [t(1, 90, 200)]),
      up(130, [], [t(1, 90, 200)]),
    ],
    expected: [],
    reasons: ['sep_min'],
  },
  {
    name: 'failed pair (first lift short) rejects through all-up and remaining edge finger never yields single',
    inputs: [
      edgeDown(0, [t(1, 10, 200)]),
      edgeDown(20, [t(1, 10, 200), t(2, 10, 260)], [t(2, 10, 260)]),
      move(60, [t(1, 40, 200), t(2, 40, 260)]),
      up(80, [t(1, 40, 200)], [t(2, 40, 260)]),
      move(120, [t(1, 100, 200)]),
      up(150, [], [t(1, 100, 200)]),
    ],
    expected: [],
    reasons: ['short'],
  },
  {
    name: 'failed pair (staggered lift_drift) never yields single',
    inputs: [
      edgeDown(0, [t(1, 10, 200)]),
      edgeDown(20, [t(1, 10, 200), t(2, 10, 260)], [t(2, 10, 260)]),
      move(80, [t(1, 80, 200), t(2, 80, 260)]),
      up(100, [t(1, 80, 200)], [t(2, 80, 260)]),
      move(120, [t(1, 120, 200)]),
      up(140, [], [t(1, 120, 200)]),
    ],
    expected: [],
    reasons: ['lift_drift'],
  },
  {
    name: 'recovery: fresh edge swipe succeeds after rejected late-second sequence reaches all-up',
    inputs: [
      edgeDown(0, [t(1, 10, 200)]),
      move(30, [t(1, 30, 200)]),
      edgeDown(40, [t(1, 30, 200), t(2, 30, 260)], [t(2, 30, 260)]),
      up(60, [], [t(1, 30, 200), t(2, 30, 260)]),
      ...singleEdgeSwipe(10, 70, 0, 150, STD_VP, true, 3, 200),
    ],
    expected: [-1],
  },
]

for (const row of EDGE_PAIR_REDUCER_TABLE) {
  test(`edge pairing reducer: ${row.name}`, () => {
    let state: SwipeState = IDLE_SWIPE_STATE
    const actions: SwipeDirection[] = []
    const reasons: SwipeReason[] = []
    for (const input of row.inputs) {
      const step = stepSwipeSequence(state, input)
      state = step.state
      if (step.action !== null) actions.push(step.action)
      if (step.reason !== null) reasons.push(step.reason)
    }
    expect(actions).toEqual(row.expected)
    expect(state).toEqual(IDLE_SWIPE_STATE)
    if (row.reasons) expect(reasons).toEqual(row.reasons)
  })
}

test('edge pairing controller: single continues past 12 px and 150 ms with zero waiting timer, and pair promotion refreshes token, snapshots, and clock', async () => {
  await withFakeElement(async () => {
    const e = makeDiagEnv({ advanceCurrentEntry: true })
    // 1. Single edge swipe past 12 px and 150 ms traverses immediately with zero waiting timer
    const s0 = e.mkTouch(1, 10, 200, e.elA)
    e.win.emit('touchstart', { isTrusted: true, timeStamp: e.getClock(), touches: [s0], changedTouches: [s0] })
    expect(e.timers.length, 'no waiting timer on edge touchstart').toBe(0)
    e.advance(160) // past 150 ms
    e.win.emit('touchmove', { isTrusted: true, timeStamp: e.getClock(), touches: [e.mkTouch(1, 35, 200, e.elA)] })
    e.advance(80)
    const sEnd = e.mkTouch(1, 80, 200, e.elA)
    e.win.emit('touchmove', { isTrusted: true, timeStamp: e.getClock(), touches: [sEnd] })
    e.advance(20)
    e.win.emit('touchend', { isTrusted: true, timeStamp: e.getClock(), touches: [], changedTouches: [sEnd] })
    await e.flush()
    expect(e.traversed, 'left edge single traverses Back').toEqual(['k0'])
    expect(e.timers.length, 'zero waiting timers without cue').toBe(0)

    // 2. Right edge single traverses Forward
    const r0 = e.mkTouch(2, 380, 200, e.elA)
    e.win.emit('touchstart', { isTrusted: true, timeStamp: e.getClock(), touches: [r0], changedTouches: [r0] })
    e.advance(50)
    const rEnd = e.mkTouch(2, 310, 200, e.elA)
    e.win.emit('touchmove', { isTrusted: true, timeStamp: e.getClock(), touches: [rEnd] })
    e.advance(20)
    e.win.emit('touchend', { isTrusted: true, timeStamp: e.getClock(), touches: [], changedTouches: [rEnd] })
    await e.flush()
    expect(e.traversed, 'right edge single traverses Forward').toEqual(['k0', 'k1'])

    // 3. Pair promotion within 12 px and 150 ms discards single and captures fresh token, snapshots, and pair clock
    const p1 = e.mkTouch(3, 10, 200, e.elA)
    e.win.emit('touchstart', { isTrusted: true, timeStamp: e.getClock(), touches: [p1], changedTouches: [p1] })
    e.advance(150) // exact 150 ms boundary
    // Token and scroll change silently before finger 2 lands (pair must take fresh token & scroll!)
    e.setToken('owner\x00k1\x001\x000\x002\x000\x00https://olcan.com/')
    e.body.scrollTop = 140
    const p1m = e.mkTouch(3, 22, 200, e.elA) // exact 12 px boundary
    const p2 = e.mkTouch(4, 22, 260, e.elB)
    e.win.emit('touchstart', { isTrusted: true, timeStamp: e.getClock(), touches: [p1m, p2], changedTouches: [p2] })
    e.advance(950) // 1100 ms since finger 1 (> 1000), 950 ms since pair start (<= 1000)
    const p1e = e.mkTouch(3, -48, 200, e.elA) // goes LEFT (Forward +1), opposite to left edge!
    const p2e = e.mkTouch(4, -48, 260, e.elB)
    e.win.emit('touchmove', { isTrusted: true, timeStamp: e.getClock(), touches: [p1e, p2e] })
    e.advance(50) // exact 1000 ms from pair start
    e.win.emit('touchend', { isTrusted: true, timeStamp: e.getClock(), touches: [], changedTouches: [p1e, p2e] })
    await e.flush()
    expect(e.traversed, 'promoted pair uses fresh token, scroll snapshot, direction, and pair clock').toEqual(['k0', 'k1', 'k2'])

    e.ctrl.destroy()
  })
})

test('edge pairing controller: late or refused second, out-and-back, mismatched target, and failed pair never yield a single', async () => {
  await withFakeElement(async () => {
    const e = makeDiagEnv({ advanceCurrentEntry: false })
    // 1. Move out past 12 px (15 px) and back within 12 px (5 px), then second finger lands -> no pair check, rejected through all-up
    const f1 = e.mkTouch(1, 10, 200, e.elA)
    e.win.emit('touchstart', { isTrusted: true, timeStamp: e.getClock(), touches: [f1], changedTouches: [f1] })
    e.advance(20)
    e.win.emit('touchmove', { isTrusted: true, timeStamp: e.getClock(), touches: [e.mkTouch(1, 25, 200, e.elA)] })
    e.advance(20)
    const f1Back = e.mkTouch(1, 15, 200, e.elA)
    e.win.emit('touchmove', { isTrusted: true, timeStamp: e.getClock(), touches: [f1Back] })
    const routeBeforeLate = e.getRouteRefusalCalls()
    const styleBeforeLate = e.getStyleReads()
    e.advance(10)
    const f2 = e.mkTouch(2, 15, 260, e.elB)
    e.win.emit('touchstart', { isTrusted: true, timeStamp: e.getClock(), touches: [f1Back, f2], changedTouches: [f2] })
    expect(e.getRouteRefusalCalls(), 'late second skips checkPairStart route check').toBe(routeBeforeLate)
    expect(e.getStyleReads(), 'late second skips checkPairStart style check').toBe(styleBeforeLate)
    e.advance(20)
    e.win.emit('touchend', { isTrusted: true, timeStamp: e.getClock(), touches: [f1Back], changedTouches: [f2] })
    e.advance(40)
    const f1Far = e.mkTouch(1, 95, 200, e.elA)
    e.win.emit('touchmove', { isTrusted: true, timeStamp: e.getClock(), touches: [f1Far] })
    e.advance(20)
    e.win.emit('touchend', { isTrusted: true, timeStamp: e.getClock(), touches: [], changedTouches: [f1Far] })
    await e.flush()
    expect(e.traversed, 'out-and-back late second yields neither pair nor single').toEqual([])

    // 2. Refused second finger (ineligible target) discards edge single and never falls back
    const r1 = e.mkTouch(3, 10, 200, e.elA)
    e.win.emit('touchstart', { isTrusted: true, timeStamp: e.getClock(), touches: [r1], changedTouches: [r1] })
    e.advance(20)
    const r2 = e.mkTouch(4, 10, 260, e.elCtrl)
    e.win.emit('touchstart', { isTrusted: true, timeStamp: e.getClock(), touches: [r1, r2], changedTouches: [r2] })
    e.advance(20)
    e.win.emit('touchend', { isTrusted: true, timeStamp: e.getClock(), touches: [r1], changedTouches: [r2] })
    e.advance(40)
    const r1End = e.mkTouch(3, 95, 200, e.elA)
    e.win.emit('touchmove', { isTrusted: true, timeStamp: e.getClock(), touches: [r1End] })
    e.advance(20)
    e.win.emit('touchend', { isTrusted: true, timeStamp: e.getClock(), touches: [], changedTouches: [r1End] })
    await e.flush()
    expect(e.traversed, 'refused second finger never falls back to single').toEqual([])

    // 3. Mismatched target on touchmove or touchend rejects single
    const m1 = e.mkTouch(5, 10, 200, e.elA)
    e.win.emit('touchstart', { isTrusted: true, timeStamp: e.getClock(), touches: [m1], changedTouches: [m1] })
    e.advance(30)
    e.win.emit('touchmove', { isTrusted: true, timeStamp: e.getClock(), touches: [e.mkTouch(5, 50, 200, e.elB)] })
    e.advance(30)
    e.win.emit('touchend', { isTrusted: true, timeStamp: e.getClock(), touches: [], changedTouches: [e.mkTouch(5, 90, 200, e.elA)] })
    await e.flush()
    expect(e.traversed, 'mismatched target on move rejects single').toEqual([])

    const m2 = e.mkTouch(6, 10, 200, e.elA)
    e.win.emit('touchstart', { isTrusted: true, timeStamp: e.getClock(), touches: [m2], changedTouches: [m2] })
    e.advance(40)
    e.win.emit('touchmove', { isTrusted: true, timeStamp: e.getClock(), touches: [e.mkTouch(6, 80, 200, e.elA)] })
    e.advance(20)
    e.win.emit('touchend', { isTrusted: true, timeStamp: e.getClock(), touches: [], changedTouches: [e.mkTouch(6, 90, 200, e.elB)] })
    await e.flush()
    expect(e.traversed, 'mismatched target on lift rejects single').toEqual([])

    // 4. First-selection latch preserved across edge finger 1 -> pair promotion
    e.setSelCollapsed(false)
    const q1 = e.mkTouch(7, 10, 200, e.elA)
    e.win.emit('touchstart', { isTrusted: true, timeStamp: e.getClock(), touches: [q1], changedTouches: [q1] })
    e.advance(20)
    e.setSelCollapsed(true)
    const q2 = e.mkTouch(8, 10, 260, e.elB)
    e.win.emit('touchstart', { isTrusted: true, timeStamp: e.getClock(), touches: [q1, q2], changedTouches: [q2] })
    e.advance(60)
    const q1e = e.mkTouch(7, 90, 200, e.elA), q2e = e.mkTouch(8, 90, 260, e.elB)
    e.win.emit('touchmove', { isTrusted: true, timeStamp: e.getClock(), touches: [q1e, q2e] })
    e.advance(20)
    e.win.emit('touchend', { isTrusted: true, timeStamp: e.getClock(), touches: [], changedTouches: [q1e, q2e] })
    await e.flush()
    expect(e.traversed, 'first-selection latch blocks promoted pair').toEqual([])

    // 5. Fresh edge single succeeds after all rejections
    const ok0 = e.mkTouch(9, 10, 200, e.elA)
    e.win.emit('touchstart', { isTrusted: true, timeStamp: e.getClock(), touches: [ok0], changedTouches: [ok0] })
    e.advance(40)
    const ok1 = e.mkTouch(9, 80, 200, e.elA)
    e.win.emit('touchmove', { isTrusted: true, timeStamp: e.getClock(), touches: [ok1] })
    e.advance(20)
    e.win.emit('touchend', { isTrusted: true, timeStamp: e.getClock(), touches: [], changedTouches: [ok1] })
    await e.flush()
    expect(e.traversed, 'fresh edge single recovers cleanly').toEqual(['k0'])

    e.ctrl.destroy()
  })
})

test('edge targets: singles exclude todoer list, lit line, watched mark, tap-only svg, controls, links, overflow, and outside root while pairs still succeed on pair-only targets', async () => {
  await withFakeElement(async () => {
    const e = makeTodoMarkEnv({ watch: true })
    const prose = e.makeEl({ tag: 'p' })
    const outEl = e.makeEl({ tag: 'p', inRoot: false })
    const discEl = e.makeEl({ tag: 'p' })
    ;(discEl as unknown as { isConnected: boolean }).isConnected = false
    const btn = e.makeEl({ tag: 'button' })
    const link = e.makeEl({ tag: 'a', attrs: { href: 'https://example.com' } })
    const editor = e.makeEl({ tag: 'div', classes: ['editor'] })
    const editorChild = e.makeEl({ tag: 'textarea', parent: editor })
    const hscrollParent = e.makeEl({ tag: 'div', overflowX: 'auto', scrollWidth: 600, clientWidth: 390 })
    const hscrollChild = e.makeEl({ tag: 'p', parent: hscrollParent })
    const plainMark = e.makeEl({ tag: 'mark' })
    const plainClickable = e.makeEl({ tag: 'div', attrs: { _clickable: '' } })
    const plainSvg = e.makeEl({ tag: 'svg' })

    // Pair-only targets that MUST refuse singles yet still admit pairs (even starting on the edge!)
    const todoList = e.makeEl({ tag: 'div', classes: ['list'], todoList: true })
    const todoRow = e.makeEl({ tag: 'div', classes: ['list-item'], parent: todoList, todoRow: true })
    const todoRowText = e.makeEl({ tag: 'span', parent: todoRow })
    const todoRowMark = e.makeEl({ tag: 'mark', classes: ['label'], parent: todoRow })
    const litLine = e.makeEl({ tag: 'div', classes: ['content'], attrs: { _clickable: '', 'data-todoer-line-dim': '' } })
    const litChild = e.makeEl({ tag: 'span', parent: litLine })
    Object.assign(e.win, { _todoer_windows: { light: { el: litLine } } })
    const svgHost = e.makeEl({ tag: 'div', classes: ['dot'], attrs: { _clickable: '' } })
    const tapSvg = e.makeEl({ tag: 'svg', attrs: { 'data-shell-swipe': 'tap' }, parent: svgHost })
    const svgNode = e.makeEl({ tag: 'ellipse', parent: tapSvg })

    const singleRight = (target: EventTarget) => {
      const s0 = e.mkTouch(1, 10, 200, target)
      e.win.emit('touchstart', { isTrusted: true, timeStamp: e.getClock(), touches: [s0], changedTouches: [s0] })
      e.advance(40)
      const s1 = e.mkTouch(1, 85, 200, target)
      e.win.emit('touchmove', { isTrusted: true, timeStamp: e.getClock(), touches: [s1] })
      e.advance(20)
      e.win.emit('touchend', { isTrusted: true, timeStamp: e.getClock(), touches: [], changedTouches: [s1] })
    }
    const edgeStaggeredPair = (t1: HTMLElement, t2: HTMLElement) => {
      const a0 = e.mkTouch(1, 10, 200, t1), b0 = e.mkTouch(2, 10, 260, t2)
      e.win.emit('touchstart', { isTrusted: true, timeStamp: e.getClock(), touches: [a0], changedTouches: [a0] })
      e.advance(10)
      e.win.emit('touchstart', { isTrusted: true, timeStamp: e.getClock(), touches: [a0, b0], changedTouches: [b0] })
      e.advance(50)
      const a1 = e.mkTouch(1, 85, 200, t1), b1 = e.mkTouch(2, 85, 260, t2)
      e.win.emit('touchmove', { isTrusted: true, timeStamp: e.getClock(), touches: [a1, b1] })
      e.advance(20)
      e.win.emit('touchend', { isTrusted: true, timeStamp: e.getClock(), touches: [], changedTouches: [a1, b1] })
    }

    // Eligible prose and text node child inside itemsdiv succeed
    singleRight(prose)
    await e.flush()
    expect(e.traversed, 'plain prose inside itemsdiv succeeds').toEqual(['k0'])
    const textNode = { parentElement: prose } as unknown as EventTarget
    singleRight(textNode)
    await e.flush()
    expect(e.traversed.length, 'text node inside eligible prose succeeds').toBe(2)

    // Every excluded target refuses a single edge swipe
    const refusedTargets: Array<[string, HTMLElement]> = [
      ['outside root', outEl],
      ['disconnected', discEl],
      ['button', btn],
      ['link', link],
      ['editor child', editorChild],
      ['horizontal overflow', hscrollChild],
      ['plain mark', plainMark],
      ['plain _clickable', plainClickable],
      ['plain svg', plainSvg],
      ['sortable todoer list row text', todoRowText],
      ['watched todoer row mark', todoRowMark],
      ['lit todoer line child', litChild],
      ['tap-only svg node', svgNode],
    ]
    for (const [label, target] of refusedTargets) {
      const before = e.traversed.length
      singleRight(target)
      await e.flush()
      expect(e.traversed.length, `single refused on ${label}`).toBe(before)
    }

    // Pair STILL succeeds on all four pair-only targets even when finger 1 starts inside the 24 px edge band
    for (const [label, t1, t2] of [
      ['todoer list row', todoRowText, prose],
      ['watched todoer row mark', todoRowMark, prose],
      ['lit todoer line', litChild, prose],
      ['tap-only svg', svgNode, prose],
    ] as const) {
      const before = e.traversed.length
      edgeStaggeredPair(t1, t2)
      await e.flush()
      expect(e.traversed.length, `pair promoted from edge succeeds on ${label}`).toBe(before + 1)
    }

    // choose event on .todoer-widget > .list during a live single vetoes it and cleans up active preview/snapshots
    const hides: number[] = []
    const e2 = makeDiagEnv({
      cue: { show: () => true, update: () => {}, cancel: () => true, hide: () => { hides.push(1) } },
    })
    const live0 = e2.mkTouch(1, 10, 200, e2.elA)
    e2.win.emit('touchstart', { isTrusted: true, timeStamp: e2.getClock(), touches: [live0], changedTouches: [live0] })
    e2.advance(30)
    e2.win.emit('touchmove', { isTrusted: true, timeStamp: e2.getClock(), touches: [e2.mkTouch(1, 45, 200, e2.elA)] })
    const fakeList = Object.create(Element.prototype) as Record<string, unknown>
    fakeList.matches = (sel: string) => sel === TODO_LIST_SELECTOR
    e2.win.emit('choose', { isTrusted: false, target: fakeList })
    e2.advance(30)
    e2.win.emit('touchmove', { isTrusted: true, timeStamp: e2.getClock(), touches: [e2.mkTouch(1, 90, 200, e2.elA)] })
    e2.advance(20)
    e2.win.emit('touchend', { isTrusted: true, timeStamp: e2.getClock(), touches: [], changedTouches: [e2.mkTouch(1, 90, 200, e2.elA)] })
    await e2.flush()
    expect(e2.traversed, 'choose veto rejects live edge single').toEqual([])
    e2.ctrl.destroy()

    e.ctrl.destroy()
  })
})

function makeRealAncestryTodoEnv(opts: {
  watch?: boolean
  cue?: SwipeCueView | null
  getRouteRefusal?: (kind?: SwipeKind) => RouteSwipeRefusal | null
  canSwipe?: () => boolean
  holdTraverse?: boolean
} = {}) {
  let clock = 1000
  let vvReads = 0
  let vvScale = 1
  let vvOffsetLeft = 0
  let selectionCollapsed = true
  const traversed: string[] = []
  const pendingResolvers: Array<() => void> = []

  type ElShape = {
    tag: string
    classes: Set<string>
    attrs: Record<string, string>
  }
  const shapes = new WeakMap<object, ElShape>()

  const matchesCompound = (el: object, raw: string): boolean => {
    const shape = shapes.get(el)
    if (!shape) return false
    const s = raw.trim()
    const noNot = s.replace(/:not\([^)]*\)/g, '')
    if (!s || /\s|>|\+|~/.test(noNot)) return false
    let rest = s
    const tagM = /^[a-z]+/i.exec(rest)
    if (tagM) {
      if (shape.tag !== tagM[0].toLowerCase()) return false
      rest = rest.slice(tagM[0].length)
    }
    while (rest) {
      if (rest.startsWith('.')) {
        const m = /^\.([a-z0-9_-]+)/i.exec(rest)
        if (!m || !shape.classes.has(m[1])) return false
        rest = rest.slice(m[0].length)
      } else if (rest.startsWith('[')) {
        const m = /^\[([a-z0-9_-]+)(?:="([^"]*)")?\]/i.exec(rest)
        if (!m || !(m[1] in shape.attrs)) return false
        if (m[2] !== undefined && shape.attrs[m[1]] !== m[2]) return false
        rest = rest.slice(m[0].length)
      } else if (rest.startsWith(':not(')) {
        const m = /^:not\(\[([a-z0-9_-]+)(?:="([^"]*)"(?:\s+(i))?)?\]\)/i.exec(rest)
        if (!m) return false
        if (m[1] in shape.attrs) {
          if (m[2] === undefined) return false
          const eq = m[3] ? shape.attrs[m[1]].toLowerCase() === m[2].toLowerCase() : shape.attrs[m[1]] === m[2]
          if (eq) return false
        }
        rest = rest.slice(m[0].length)
      } else return false
    }
    return true
  }

  const matchesChain = (start: Record<string, unknown>, rawBranch: string): boolean => {
    const parts = rawBranch.split('>').map(p => p.trim())
    if (parts.some(p => !p)) return false
    let cur: Record<string, unknown> | null = start
    for (let i = parts.length - 1; i >= 0; i--) {
      if (!cur || !matchesCompound(cur, parts[i])) return false
      if (i > 0) cur = (cur.parentElement as Record<string, unknown> | null) ?? null
    }
    return true
  }

  type RealElCfg = {
    inRoot?: boolean
    connected?: boolean
    tag?: string
    classes?: string[]
    attrs?: Record<string, string>
    nsAttrs?: Record<string, Record<string, string>>
    parent?: HTMLElement | null
    overflowX?: string
    scrollWidth?: number
    clientWidth?: number
  }
  const makeEl = (cfg: RealElCfg = {}): HTMLElement => {
    const el = Object.create(Element.prototype) as Record<string, unknown>
    const shape: ElShape = {
      tag: (cfg.tag ?? 'div').toLowerCase(),
      classes: new Set(cfg.classes ?? []),
      attrs: cfg.attrs ?? {},
    }
    shapes.set(el, shape)
    const nsAttrs = cfg.nsAttrs ?? {}
    const matchesSel = (sel: string): boolean => sel.split(',').some(branch => matchesChain(el, branch.trim()))
    el.isConnected = cfg.connected ?? true
    el.parentElement = cfg.parent ?? null
    el.scrollWidth = cfg.scrollWidth ?? 390
    el.clientWidth = cfg.clientWidth ?? 390
    el._overflowX = cfg.overflowX ?? 'visible'
    el._inRoot = cfg.inRoot ?? true
    el.getAttribute = (name: string) => (name in shape.attrs ? shape.attrs[name] : null)
    el.hasAttribute = (name: string) => name in shape.attrs
    el.hasAttributeNS = (ns: string | null, local: string) =>
      ns === null ? local in shape.attrs : !!(nsAttrs[ns] && local in nsAttrs[ns])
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

  const makeTodoList = (parent: HTMLElement | null = null, hook?: unknown) => {
    const widget = makeEl({ tag: 'div', classes: ['todoer-widget'], parent })
    const list = makeEl({ tag: 'div', classes: ['list'], parent: widget })
    if (hook !== undefined) {
      ;(list as unknown as Record<string, unknown>)._todoer_yield_edge = hook
    }
    const container = makeEl({
      tag: 'div',
      classes: ['list-item-container'],
      attrs: { 'data-id': 'item-1' },
      parent: list,
    })
    const row = makeEl({ tag: 'div', classes: ['list-item'], parent: container })
    const span = makeEl({ tag: 'span', parent: row })
    const textNode = { parentElement: span } as unknown as EventTarget
    const tagMark = makeEl({ tag: 'mark', classes: ['label'], attrs: { 'data-haptic': 'tap' }, parent: row })
    const actionTagMark = makeEl({
      tag: 'mark',
      classes: ['label'],
      attrs: { title: '#work', 'data-haptic': 'tap' },
      parent: row,
    })
    ;(actionTagMark as unknown as Record<string, unknown>).onclick = () => {}
    const ageMark = makeEl({ tag: 'mark', classes: ['age'], parent: row })
    const ageInner = makeEl({ tag: 'span', parent: ageMark })
    const scoreMark = makeEl({ tag: 'mark', classes: ['score', 'hinge'], attrs: { role: 'img' }, parent: row })
    return { widget, list, container, row, span, textNode, tagMark, actionTagMark, ageMark, ageInner, scoreMark }
  }

  const vvTarget = new DiagFakeTarget()
  const vv = Object.defineProperties(vvTarget, {
    width: { configurable: true, get: () => 390 },
    height: { configurable: true, get: () => 844 },
    scale: { configurable: true, get: () => vvScale },
    offsetLeft: { configurable: true, get: () => vvOffsetLeft },
    offsetTop: { configurable: true, get: () => 0 },
  })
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
      if (opts.holdTraverse) {
        let resolveFn: () => void = () => {}
        const p = new Promise<void>(r => { resolveFn = r })
        pendingResolvers.push(resolveFn)
        return { committed: p, finished: p }
      }
      return { committed: Promise.resolve(), finished: Promise.resolve() }
    },
  }
  const doc = Object.assign(new DiagFakeTarget(), {
    visibilityState: 'visible',
    body: { scrollLeft: 0, scrollTop: 0 },
    documentElement: { scrollLeft: 0, scrollTop: 0 },
  })
  const win = Object.assign(new DiagFakeTarget(), {
    location: { origin: 'https://olcan.com' },
    innerWidth: 390,
    innerHeight: 844,
    navigation: nav,
    scrollX: 0,
    scrollY: 0,
    getSelection: () => ({ isCollapsed: selectionCollapsed }),
    getComputedStyle: (el: { _overflowX?: string }) => ({ overflowX: el._overflowX ?? 'visible' }),
    ...(opts.watch ? { _todoer_touch_watch: { disarmed: false, gen: 1 } } : {}),
  })
  Object.defineProperty(win, 'visualViewport', {
    configurable: true,
    get() {
      vvReads++
      return vv
    },
  })
  const ctrl = createShellSwipeController({
    win: win as unknown as Window,
    doc: doc as unknown as Document,
    getContentRoot: () => root,
    ...(opts.getRouteRefusal ? { getRouteRefusal: opts.getRouteRefusal } : {}),
    canSwipe: opts.canSwipe ?? (() => true),
    getEntryToken: () => 'owner\x00k1\x001\x000\x001\x000\x00https://olcan.com/',
    now: () => clock,
    cue: opts.cue,
  })
  const mkTouch = (id: number, x: number, y: number, target: unknown) => ({
    identifier: id,
    clientX: x,
    clientY: y,
    target,
  })
  const edgeSwipe = (target: EventTarget, side: 'left' | 'right' = 'left') => {
    const x0 = side === 'left' ? 10 : 380
    const x1 = side === 'left' ? 85 : 305
    const s0 = mkTouch(1, x0, 200, target)
    win.emit('touchstart', { isTrusted: true, timeStamp: clock, touches: [s0], changedTouches: [s0] })
    clock += 40
    const s1 = mkTouch(1, x1, 200, target)
    win.emit('touchmove', { isTrusted: true, timeStamp: clock, touches: [s1] })
    clock += 20
    win.emit('touchend', { isTrusted: true, timeStamp: clock, touches: [], changedTouches: [s1] })
  }
  const edgeStaggeredPair = (t1: EventTarget, t2: EventTarget, leadDx = 0, leadDt = 10) => {
    const a0 = mkTouch(1, 10, 200, t1)
    win.emit('touchstart', { isTrusted: true, timeStamp: clock, touches: [a0], changedTouches: [a0] })
    if (leadDx !== 0) {
      clock += Math.floor(leadDt / 2)
      const aMid = mkTouch(1, 10 + leadDx, 200, t1)
      win.emit('touchmove', { isTrusted: true, timeStamp: clock, touches: [aMid] })
      clock += leadDt - Math.floor(leadDt / 2)
      const b0 = mkTouch(2, 10 + leadDx, 260, t2)
      win.emit('touchstart', { isTrusted: true, timeStamp: clock, touches: [aMid, b0], changedTouches: [b0] })
    } else {
      clock += leadDt
      const b0 = mkTouch(2, 10, 260, t2)
      win.emit('touchstart', { isTrusted: true, timeStamp: clock, touches: [a0, b0], changedTouches: [b0] })
    }
    clock += 50
    const a1 = mkTouch(1, 95, 200, t1)
    const b1 = mkTouch(2, 95, 260, t2)
    win.emit('touchmove', { isTrusted: true, timeStamp: clock, touches: [a1, b1] })
    clock += 20
    win.emit('touchend', { isTrusted: true, timeStamp: clock, touches: [], changedTouches: [a1, b1] })
  }
  const flush = async () => {
    await Promise.resolve()
    await Promise.resolve()
  }
  return {
    win,
    doc,
    ctrl,
    traversed,
    pendingResolvers,
    makeEl,
    makeTodoList,
    mkTouch,
    edgeSwipe,
    edgeStaggeredPair,
    flush,
    getClock: () => clock,
    advance: (ms: number) => { clock += ms },
    getVvReads: () => vvReads,
    resetVvReads: () => { vvReads = 0 },
    setViewport: (scale: number, offsetLeft: number) => { vvScale = scale; vvOffsetLeft = offsetLeft },
    setSelectionCollapsed: (v: boolean) => { selectionCollapsed = v },
  }
}

test('edge todoer hook: real container ancestry, old vs new lists, and all exclusions', async () => {
  await withFakeElement(async () => {
    const e = makeRealAncestryTodoEnv({ watch: true })
    const coopReceivers: unknown[] = []
    const siblingReceivers: unknown[] = []
    const coop = e.makeTodoList(null, function (this: unknown) {
      coopReceivers.push(this)
      return true
    })
    const siblingCoop = e.makeTodoList(null, function (this: unknown) {
      siblingReceivers.push(this)
      return true
    })
    const oldList = e.makeTodoList() // no _todoer_yield_edge hook (old item version)
    const prose = e.makeEl({ tag: 'p' })

    // 1. Admitted targets on the cooperating list succeed on BOTH edges with 1 hook call on that exact list
    const admitted: Array<[string, EventTarget]> = [
      ['plain list-item', coop.row],
      ['nested span', coop.span],
      ['text node inside row', coop.textNode],
      ['ordinary own-name tag mark', coop.tagMark],
      ['ordinary tag mark with own onclick', coop.actionTagMark],
      ['age mark', coop.ageMark],
      ['nested span inside age mark', coop.ageInner],
      ['score mark (role=img)', coop.scoreMark],
    ]
    for (const side of ['left', 'right'] as const) {
      const expectedKey = side === 'left' ? 'k0' : 'k2'
      for (const [label, target] of admitted) {
        const before = e.traversed.length
        coopReceivers.length = 0
        siblingReceivers.length = 0
        e.edgeSwipe(target, side)
        await e.flush()
        expect(e.traversed.slice(before), `${side} edge admits ${label}`).toEqual([expectedKey])
        expect(coopReceivers, `${side} edge ${label} calls touched list hook once with list as this`).toEqual([coop.list])
        expect(siblingReceivers, `${side} edge ${label} never calls sibling list hook`).toEqual([])
      }
    }

    // 2. Old and new lists side by side: old list (no hook) refuses singles yet still admits pairs from the edge
    for (const [label, target] of [
      ['old list row text', oldList.span],
      ['old list ordinary mark', oldList.tagMark],
    ] as const) {
      const before = e.traversed.length
      coopReceivers.length = 0
      e.edgeSwipe(target, 'left')
      await e.flush()
      expect(e.traversed.length, `${label} refuses single`).toBe(before)
      expect(coopReceivers, `${label} never calls cooperating sibling hook`).toEqual([])
      e.edgeStaggeredPair(target, prose)
      await e.flush()
      expect(e.traversed.slice(before), `${label} still promotes edge pair`).toEqual(['k0'])
    }

    // 3. Every excluded target on the cooperating list refuses single AND makes ZERO hook calls
    const waitsMark = e.makeEl({ tag: 'mark', classes: ['waits'], parent: coop.row })
    const waitsSpan = e.makeEl({ tag: 'span', parent: waitsMark })
    const waitsText = { parentElement: waitsSpan } as unknown as EventTarget
    const nestedMarkInWaits = e.makeEl({ tag: 'mark', classes: ['label'], parent: waitsMark })
    const rowHref = e.makeEl({ tag: 'a', attrs: { href: 'https://example.com' }, parent: coop.row })
    const rowHrefSpan = e.makeEl({ tag: 'span', parent: rowHref })
    const rowXlinkAttr = e.makeEl({ tag: 'a', attrs: { 'xlink:href': 'https://example.com' }, parent: coop.row })
    const rowXlinkNs = e.makeEl({
      tag: 'a',
      nsAttrs: { 'http://www.w3.org/1999/xlink': { href: 'https://example.com' } },
      parent: coop.row,
    })
    const rowBtn = e.makeEl({ tag: 'button', parent: coop.row })
    const rowInput = e.makeEl({ tag: 'input', parent: coop.row })
    const rowTagLink = e.makeEl({ tag: 'code', attrs: { 'data-tag-link': '#x' }, parent: coop.row })
    const rowRoleBtn = e.makeEl({ tag: 'span', attrs: { role: 'button' }, parent: coop.row })
    const rowTabbable = e.makeEl({ tag: 'span', attrs: { tabindex: '0' }, parent: coop.row })
    const rowSvg = e.makeEl({ tag: 'svg', parent: coop.row })
    const tapHost = e.makeEl({ tag: 'div', attrs: { _clickable: '' }, parent: coop.row })
    const tapSvg = e.makeEl({ tag: 'svg', attrs: { 'data-shell-swipe': 'tap' }, parent: tapHost })
    const rowClickable = e.makeEl({ tag: 'div', attrs: { _clickable: '' }, parent: coop.row })
    const litLine = e.makeEl({
      tag: 'div',
      classes: ['content'],
      attrs: { _clickable: '', 'data-todoer-line-dim': '' },
      parent: coop.row,
    })
    Object.assign(e.win, { _todoer_windows: { light: { el: litLine } } })
    const litChild = e.makeEl({ tag: 'span', parent: litLine })
    const bin = e.makeEl({ tag: 'div', classes: ['done', 'bin'], attrs: { _clickable: '' }, parent: coop.widget })
    const dndRow = e.makeEl({ tag: 'div', classes: ['dnd-row'], attrs: { _clickable: '' }, parent: coop.widget })
    const dndItem = e.makeEl({ tag: 'div', classes: ['list-item'], parent: dndRow })
    const dndMark = e.makeEl({ tag: 'mark', classes: ['dnd'], parent: dndItem })
    const markOutsideRowInContainer = e.makeEl({ tag: 'mark', classes: ['label'], parent: coop.container })
    const noIdContainer = e.makeEl({ tag: 'div', classes: ['list-item-container'], parent: coop.list })
    const noIdRow = e.makeEl({ tag: 'div', classes: ['list-item'], parent: noIdContainer })
    const directRowUnderList = e.makeEl({ tag: 'div', classes: ['list-item'], parent: coop.list })
    const strayMark = e.makeEl({ tag: 'mark', classes: ['label'] })

    // Wrapped .list (not a direct child of .todoer-widget): mark inside it refuses with 0 calls; plain row never invokes its hook
    const wrappedWidget = e.makeEl({ tag: 'div', classes: ['todoer-widget'] })
    const wrapperDiv = e.makeEl({ tag: 'div', parent: wrappedWidget })
    const wrappedList = e.makeEl({ tag: 'div', classes: ['list'], parent: wrapperDiv })
    let wrappedCalls = 0
    ;(wrappedList as unknown as Record<string, unknown>)._todoer_yield_edge = () => {
      wrappedCalls++
      return true
    }
    const wrappedContainer = e.makeEl({
      tag: 'div',
      classes: ['list-item-container'],
      attrs: { 'data-id': 'w1' },
      parent: wrappedList,
    })
    const wrappedRow = e.makeEl({ tag: 'div', classes: ['list-item'], parent: wrappedContainer })
    const wrappedMark = e.makeEl({ tag: 'mark', classes: ['label'], parent: wrappedRow })

    // Unrelated <mark> wrapping an entire .todoer-widget refuses row text inside it with 0 hook calls
    const outerMark = e.makeEl({ tag: 'mark' })
    const underOuterMarkCalls: unknown[] = []
    const underOuterMark = e.makeTodoList(outerMark, function (this: unknown) {
      underOuterMarkCalls.push(this)
      return true
    })

    // Horizontally scrollable ancestor around a cooperating list refuses with 0 hook calls
    const hscroller = e.makeEl({ tag: 'div', overflowX: 'auto', scrollWidth: 600, clientWidth: 390 })
    const hscrollCalls: unknown[] = []
    const hscrollTodo = e.makeTodoList(hscroller, function (this: unknown) {
      hscrollCalls.push(this)
      return true
    })

    // Nested .todoer-widget > .list inside an outer .list-item: inner list gap refuses with 0 calls on both; inner row calls inner hook only
    const innerCalls: unknown[] = []
    const innerTodo = e.makeTodoList(coop.row, function (this: unknown) {
      innerCalls.push(this)
      return true
    })

    const refusedTargets: Array<[string, EventTarget]> = [
      ['mark.waits', waitsMark],
      ['span inside mark.waits', waitsSpan],
      ['text node inside mark.waits', waitsText],
      ['ordinary mark nested inside mark.waits', nestedMarkInWaits],
      ['row a[href]', rowHref],
      ['span inside row a[href]', rowHrefSpan],
      ['row a[xlink:href]', rowXlinkAttr],
      ['row a with xlink NS href', rowXlinkNs],
      ['row button', rowBtn],
      ['row input', rowInput],
      ['row code[data-tag-link]', rowTagLink],
      ['row [role=button]', rowRoleBtn],
      ['row [tabindex=0]', rowTabbable],
      ['row plain svg', rowSvg],
      ['row tap svg inside _clickable', tapSvg],
      ['row _clickable', rowClickable],
      ['row lit line child', litChild],
      ['widget bin', bin],
      ['widget dnd-row item', dndItem],
      ['widget dnd-row mark', dndMark],
      ['list gap (.list)', coop.list],
      ['container gap (.list-item-container)', coop.container],
      ['mark outside .list-item inside container', markOutsideRowInContainer],
      ['row missing container data-id', noIdRow],
      ['row direct child of .list without container', directRowUnderList],
      ['unrelated plain mark', strayMark],
      ['mark under non-direct .list', wrappedMark],
      ['row inside widget wrapped by unrelated mark', underOuterMark.span],
      ['row inside horizontally scrollable ancestor', hscrollTodo.span],
      ['nested inner list gap', innerTodo.list],
    ]
    for (const [label, target] of refusedTargets) {
      const before = e.traversed.length
      coopReceivers.length = 0
      underOuterMarkCalls.length = 0
      hscrollCalls.length = 0
      innerCalls.length = 0
      wrappedCalls = 0
      e.edgeSwipe(target, 'left')
      await e.flush()
      expect(e.traversed.length, `excluded target refuses single: ${label}`).toBe(before)
      expect(
        coopReceivers.length + underOuterMarkCalls.length + hscrollCalls.length + innerCalls.length + wrappedCalls,
        `excluded target makes zero hook calls: ${label}`,
      ).toBe(0)
    }

    // Valid inner row inside nested todoer calls ONLY the inner list's hook (never the outer list's)
    const beforeInner = e.traversed.length
    coopReceivers.length = 0
    innerCalls.length = 0
    e.edgeSwipe(innerTodo.span, 'left')
    await e.flush()
    expect(e.traversed.slice(beforeInner), 'valid inner nested row traverses').toEqual(['k0'])
    expect(innerCalls, 'inner list hook called once with inner list').toEqual([innerTodo.list])
    expect(coopReceivers, 'outer list hook not called for inner row').toEqual([])

    // Non-direct .list plain row is not a todoer list -> never invokes wrappedList._todoer_yield_edge
    wrappedCalls = 0
    e.edgeSwipe(wrappedRow, 'left')
    await e.flush()
    expect(wrappedCalls, 'non-direct .list hook is never called').toBe(0)

    expect(siblingCoop.list).toBeTruthy()
    e.ctrl.destroy()
  })
})

test('edge todoer hook: call discipline, viewport reads, non-literal/throwing hooks, and pairing preservation', async () => {
  await withFakeElement(async () => {
    let routeRefusal: RouteSwipeRefusal | null = null
    const e = makeRealAncestryTodoEnv({
      watch: true,
      getRouteRefusal: () => routeRefusal,
      holdTraverse: true,
    })
    let hookCalls = 0
    const coop = e.makeTodoList(null, () => {
      hookCalls++
      return true
    })
    const prose = e.makeEl({ tag: 'p' })

    // 1. Central starts skip visualViewport reads AND make 0 hook calls
    for (const x0 of [100, 195, 290]) {
      e.resetVvReads()
      hookCalls = 0
      const c0 = e.mkTouch(1, x0, 200, coop.span)
      e.win.emit('touchstart', { isTrusted: true, timeStamp: e.getClock(), touches: [c0], changedTouches: [c0] })
      e.advance(30)
      const c1 = e.mkTouch(1, x0 + 80, 200, coop.span)
      e.win.emit('touchmove', { isTrusted: true, timeStamp: e.getClock(), touches: [c1] })
      e.advance(20)
      e.win.emit('touchend', { isTrusted: true, timeStamp: e.getClock(), touches: [], changedTouches: [c1] })
      expect(e.getVvReads(), `central start x=${x0} skips visualViewport`).toBe(0)
      expect(hookCalls, `central start x=${x0} makes zero hook calls`).toBe(0)
    }

    // 2. Near-right miss (x = 365, 1 px outside 366): reads visualViewport due to slack (557-559) and makes 0 hook calls
    e.resetVvReads()
    hookCalls = 0
    const miss0 = e.mkTouch(1, 365, 200, coop.span)
    e.win.emit('touchstart', { isTrusted: true, timeStamp: e.getClock(), touches: [miss0], changedTouches: [miss0] })
    e.advance(20)
    e.win.emit('touchend', { isTrusted: true, timeStamp: e.getClock(), touches: [], changedTouches: [miss0] })
    expect(e.getVvReads(), 'near-right miss reads visualViewport').toBe(1)
    expect(hookCalls, 'near-right miss makes zero hook calls').toBe(0)

    // 3. Zoomed or panned viewport, route refusals, env refusals, untrusted start, prose, and pairs make 0 hook calls
    //    Also test a throwing getter on _todoer_yield_edge to verify rejected starts never even look up the property.
    let getterReads = 0
    const getterList = e.makeTodoList()
    Object.defineProperty(getterList.list, '_todoer_yield_edge', {
      configurable: true,
      get() {
        getterReads++
        throw new Error('getter boom')
      },
    })

    const checkNoCall = (label: string, run: () => void) => {
      hookCalls = 0
      getterReads = 0
      run()
      expect(hookCalls, `${label}: zero hook calls`).toBe(0)
      expect(getterReads, `${label}: zero getter lookups`).toBe(0)
    }

    // Zoomed & panned
    e.setViewport(1.5, 0)
    checkNoCall('zoomed viewport', () => { e.edgeSwipe(coop.span); e.edgeSwipe(getterList.span) })
    e.setViewport(1, 10)
    checkNoCall('panned viewport', () => { e.edgeSwipe(coop.span); e.edgeSwipe(getterList.span) })
    e.setViewport(1, 0)

    // Route refusals
    for (const r of ['route_draft', 'route_ready', 'route_hist'] as const) {
      routeRefusal = r
      checkNoCall(`route refusal ${r}`, () => { e.edgeSwipe(coop.span); e.edgeSwipe(getterList.span) })
    }
    routeRefusal = null

    // Composing
    e.win.emit('compositionstart')
    checkNoCall('composing', () => { e.edgeSwipe(coop.span); e.edgeSwipe(getterList.span) })
    e.win.emit('compositionend')

    // Non-collapsed selection
    e.setSelectionCollapsed(false)
    checkNoCall('selection active', () => { e.edgeSwipe(coop.span); e.edgeSwipe(getterList.span) })
    e.setSelectionCollapsed(true)

    // Recent scroll (< 150 ms)
    e.win.emit('scroll', { timeStamp: e.getClock() })
    e.advance(50)
    checkNoCall('recent scroll', () => { e.edgeSwipe(coop.span); e.edgeSwipe(getterList.span) })
    e.advance(200)

    // Untrusted touchstart
    checkNoCall('untrusted touchstart', () => {
      const u0 = e.mkTouch(1, 10, 200, coop.span)
      e.win.emit('touchstart', { isTrusted: false, timeStamp: e.getClock(), touches: [u0], changedTouches: [u0] })
      const u1 = e.mkTouch(1, 10, 200, getterList.span)
      e.win.emit('touchstart', { isTrusted: false, timeStamp: e.getClock(), touches: [u1], changedTouches: [u1] })
    })

    // Plain prose beside list
    checkNoCall('plain prose beside list', () => { e.edgeSwipe(prose) })
    while (e.pendingResolvers.length) e.pendingResolvers.shift()!()
    await e.flush()

    // Simultaneous 2-finger pair and split 2-finger pair at x = 10 on cooperating row -> 0 hook calls
    checkNoCall('simultaneous pair at edge', () => {
      const a0 = e.mkTouch(1, 10, 200, coop.span), b0 = e.mkTouch(2, 10, 260, getterList.span)
      e.win.emit('touchstart', { isTrusted: true, timeStamp: e.getClock(), touches: [a0, b0], changedTouches: [a0, b0] })
      e.advance(50)
      const a1 = e.mkTouch(1, 90, 200, coop.span), b1 = e.mkTouch(2, 90, 260, getterList.span)
      e.win.emit('touchmove', { isTrusted: true, timeStamp: e.getClock(), touches: [a1, b1] })
      e.advance(20)
      e.win.emit('touchend', { isTrusted: true, timeStamp: e.getClock(), touches: [], changedTouches: [a1, b1] })
    })
    while (e.pendingResolvers.length) e.pendingResolvers.shift()!()
    await e.flush()

    checkNoCall('split pair at edge', () => {
      const ts = e.getClock()
      const a0 = e.mkTouch(1, 10, 200, coop.span), b0 = e.mkTouch(2, 10, 260, getterList.span)
      e.win.emit('touchstart', { isTrusted: true, timeStamp: ts, touches: [a0, b0], changedTouches: [a0] })
      e.win.emit('touchstart', { isTrusted: true, timeStamp: ts, touches: [a0, b0], changedTouches: [b0] })
      e.advance(50)
      const a1 = e.mkTouch(1, 90, 200, coop.span), b1 = e.mkTouch(2, 90, 260, getterList.span)
      e.win.emit('touchmove', { isTrusted: true, timeStamp: e.getClock(), touches: [a1, b1] })
      e.advance(20)
      e.win.emit('touchend', { isTrusted: true, timeStamp: e.getClock(), touches: [], changedTouches: [a1, b1] })
    })
    while (e.pendingResolvers.length) e.pendingResolvers.shift()!()
    await e.flush()

    // Busy (in-flight traversal): start one valid swipe on coop (1 call), hold it open, then try again -> 0 calls while busy, and moves/end never call hook
    hookCalls = 0
    const s0 = e.mkTouch(1, 10, 200, coop.span)
    e.win.emit('touchstart', { isTrusted: true, timeStamp: e.getClock(), touches: [s0], changedTouches: [s0] })
    expect(hookCalls, 'called once at touchstart').toBe(1)
    e.advance(30)
    e.win.emit('touchmove', { isTrusted: true, timeStamp: e.getClock(), touches: [e.mkTouch(1, 40, 200, coop.span)] })
    e.advance(30)
    const s2 = e.mkTouch(1, 90, 200, coop.span)
    e.win.emit('touchmove', { isTrusted: true, timeStamp: e.getClock(), touches: [s2] })
    expect(hookCalls, 'touchmove never calls hook').toBe(1)
    e.advance(20)
    e.win.emit('touchend', { isTrusted: true, timeStamp: e.getClock(), touches: [], changedTouches: [s2] })
    expect(hookCalls, 'touchend never calls hook').toBe(1)
    // Traversal is now in-flight (busyId !== 0)
    checkNoCall('busy traversal in flight', () => { e.edgeSwipe(coop.span); e.edgeSwipe(getterList.span) })
    while (e.pendingResolvers.length) e.pendingResolvers.shift()!()
    await e.flush()

    // canSwipe: false fallback (when getRouteRefusal is absent) makes 0 hook calls
    const eNoRefusal = makeRealAncestryTodoEnv({ watch: true, canSwipe: () => false })
    let canSwipeHookCalls = 0
    const csTodo = eNoRefusal.makeTodoList(null, () => {
      canSwipeHookCalls++
      return true
    })
    eNoRefusal.edgeSwipe(csTodo.span)
    await eNoRefusal.flush()
    expect(canSwipeHookCalls, 'canSwipe=false makes zero hook calls').toBe(0)
    eNoRefusal.ctrl.destroy()

    // 4. Missing, malformed, falsy/non-literal-true, and throwing hooks refuse single cleanly AND preserve ordinary pairing
    const eBad = makeRealAncestryTodoEnv({ watch: true })
    const badProse = eBad.makeEl({ tag: 'p' })
    const badCases: Array<[string, (list: HTMLElement) => void]> = [
      ['missing hook', () => {}],
      ['boolean true property', list => { ;(list as unknown as Record<string, unknown>)._todoer_yield_edge = true }],
      ['null property', list => { ;(list as unknown as Record<string, unknown>)._todoer_yield_edge = null }],
      ['number property', list => { ;(list as unknown as Record<string, unknown>)._todoer_yield_edge = 42 }],
      ['object property', list => { ;(list as unknown as Record<string, unknown>)._todoer_yield_edge = {} }],
      ['returns false', list => { ;(list as unknown as Record<string, unknown>)._todoer_yield_edge = () => false }],
      ['returns 1', list => { ;(list as unknown as Record<string, unknown>)._todoer_yield_edge = () => 1 }],
      ['returns "true"', list => { ;(list as unknown as Record<string, unknown>)._todoer_yield_edge = () => 'true' }],
      ['returns {}', list => { ;(list as unknown as Record<string, unknown>)._todoer_yield_edge = () => ({}) }],
      ['returns undefined', list => { ;(list as unknown as Record<string, unknown>)._todoer_yield_edge = () => undefined }],
      ['returns Promise(true)', list => { ;(list as unknown as Record<string, unknown>)._todoer_yield_edge = () => Promise.resolve(true) }],
      [
        'throwing getter',
        list => {
          Object.defineProperty(list, '_todoer_yield_edge', {
            configurable: true,
            get() {
              throw new Error('getter threw')
            },
          })
        },
      ],
      [
        'throwing function',
        list => {
          ;(list as unknown as Record<string, unknown>)._todoer_yield_edge = () => {
            throw new Error('hook threw')
          }
        },
      ],
    ]
    for (const [label, configure] of badCases) {
      const t = eBad.makeTodoList()
      configure(t.list)
      const beforeSingle = eBad.traversed.length
      expect(() => eBad.edgeSwipe(t.span), `no throw on single: ${label}`).not.toThrow()
      await eBad.flush()
      expect(eBad.traversed.length, `refuses single: ${label}`).toBe(beforeSingle)
      expect(() => eBad.edgeStaggeredPair(t.span, badProse), `no throw on staggered pair: ${label}`).not.toThrow()
      await eBad.flush()
      expect(eBad.traversed.slice(beforeSingle), `preserves ordinary pair: ${label}`).toEqual(['k0'])
    }

    eBad.ctrl.destroy()
    e.ctrl.destroy()
  })
})

test('edge todoer hook: delayed choice veto, pair promotion vs late finger, and click suppression vs taps', async () => {
  await withFakeElement(async () => {
    const cueEvents: string[] = []
    const e = makeRealAncestryTodoEnv({
      watch: true,
      cue: {
        show: () => { cueEvents.push('show'); return true },
        update: () => { cueEvents.push('update') },
        cancel: () => { cueEvents.push('cancel'); return true },
        hide: () => { cueEvents.push('hide') },
      },
    })
    let hookCalls = 0
    const coop = e.makeTodoList(null, () => {
      hookCalls++
      return true
    })
    const prose = e.makeEl({ tag: 'p' })

    // 1. Delayed choice veto (pre-reveal at +15 px AND post-reveal at +30 px) silently rejects without cue cancel, then recovers
    for (const [label, midX, expectShow] of [
      ['pre-reveal delayed choice', 25, false],
      ['post-reveal delayed choice', 40, true],
    ] as const) {
      cueEvents.length = 0
      hookCalls = 0
      const before = e.traversed.length
      const t0 = e.mkTouch(1, 10, 200, coop.span)
      e.win.emit('touchstart', { isTrusted: true, timeStamp: e.getClock(), touches: [t0], changedTouches: [t0] })
      e.advance(30)
      e.win.emit('touchmove', { isTrusted: true, timeStamp: e.getClock(), touches: [e.mkTouch(1, midX, 200, coop.span)] })
      e.advance(220)
      e.win.emit('choose', { isTrusted: false, target: coop.list })
      e.advance(30)
      const tEnd = e.mkTouch(1, 95, 200, coop.span)
      e.win.emit('touchmove', { isTrusted: true, timeStamp: e.getClock(), touches: [tEnd] })
      e.advance(20)
      e.win.emit('touchend', { isTrusted: true, timeStamp: e.getClock(), touches: [], changedTouches: [tEnd] })
      await e.flush()
      expect(hookCalls, `${label}: hook called once`).toBe(1)
      expect(e.traversed.length, `${label}: no traversal`).toBe(before)
      expect(cueEvents.includes('cancel'), `${label}: silent reject (no cue cancel)`).toBe(false)
      expect(cueEvents.includes('show'), `${label}: cue show state`).toBe(expectShow)
      if (expectShow) expect(cueEvents.includes('hide'), `${label}: hides revealed cue`).toBe(true)
    }
    // Clean recovery after delayed choice
    const beforeRec = e.traversed.length
    e.edgeSwipe(coop.span)
    await e.flush()
    expect(e.traversed.slice(beforeRec), 'recovers after delayed choice veto').toEqual(['k0'])

    // 2. Pair promotion from a yielded cooperating edge start: 11 px lead within 150 ms promotes cleanly with 1 total hook call
    for (const [label, t2] of [
      ['second finger on prose', prose],
      ['second finger on cooperating row', coop.row],
    ] as const) {
      hookCalls = 0
      const before = e.traversed.length
      e.edgeStaggeredPair(coop.span, t2, 11, 40)
      await e.flush()
      expect(hookCalls, `pair promotion (${label}): hook called once at finger 1 only`).toBe(1)
      expect(e.traversed.slice(before), `pair promotion (${label}): traverses`).toEqual(['k0'])
    }

    // 3. Late second finger (> 12 px pre-move OR > 150 ms gap) rejects and NEVER revives the single after lift
    for (const [label, leadDx, leadDt] of [
      ['pre-move > 12 px', 15, 40],
      ['gap > 150 ms', 5, 160],
    ] as const) {
      hookCalls = 0
      const before = e.traversed.length
      const a0 = e.mkTouch(1, 10, 200, coop.span)
      e.win.emit('touchstart', { isTrusted: true, timeStamp: e.getClock(), touches: [a0], changedTouches: [a0] })
      e.advance(leadDt)
      const a1 = e.mkTouch(1, 10 + leadDx, 200, coop.span)
      e.win.emit('touchmove', { isTrusted: true, timeStamp: e.getClock(), touches: [a1] })
      const b0 = e.mkTouch(2, 10 + leadDx, 260, prose)
      e.win.emit('touchstart', { isTrusted: true, timeStamp: e.getClock(), touches: [a1, b0], changedTouches: [b0] })
      // Lift finger 2, then keep dragging finger 1 well past 60 px and lift
      e.advance(20)
      e.win.emit('touchend', { isTrusted: true, timeStamp: e.getClock(), touches: [a1], changedTouches: [b0] })
      e.advance(30)
      const a2 = e.mkTouch(1, 95, 200, coop.span)
      e.win.emit('touchmove', { isTrusted: true, timeStamp: e.getClock(), touches: [a2] })
      e.advance(20)
      e.win.emit('touchend', { isTrusted: true, timeStamp: e.getClock(), touches: [], changedTouches: [a2] })
      await e.flush()
      expect(hookCalls, `late finger (${label}): hook called once`).toBe(1)
      expect(e.traversed.length, `late finger (${label}): never revives single`).toBe(before)
    }

    // 4. Click suppression & ordinary tap preservation on cooperating row and action tag (cue: null -> cue-independent)
    const eClick = makeRealAncestryTodoEnv({ watch: true, cue: null })
    const cTodo = eClick.makeTodoList(null, () => true)
    const emit = (type: 'mousedown' | 'click', opts: { isTrusted?: boolean; detail?: number } = {}) =>
      emitMouse(eClick.win as unknown as ReturnType<typeof makeTodoMarkEnv>['win'], type, opts)

    for (const [label, target] of [
      ['row span', cTodo.span],
      ['tag mark with own onclick', cTodo.actionTagMark],
    ] as const) {
      // Ordinary 0 px tap -> preserved
      const tap0 = eClick.mkTouch(1, 10, 200, target)
      eClick.win.emit('touchstart', { isTrusted: true, timeStamp: eClick.getClock(), touches: [tap0], changedTouches: [tap0] })
      eClick.advance(20)
      eClick.win.emit('touchend', { isTrusted: true, timeStamp: eClick.getClock(), touches: [], changedTouches: [tap0] })
      expect(emit('mousedown'), `${label}: ordinary tap passes mousedown`).toEqual(PASSED)
      expect(emit('click', { detail: 1 }), `${label}: ordinary tap passes click`).toEqual(PASSED)

      // Aborted short movement (< 20 px) -> preserved
      const sm0 = eClick.mkTouch(2, 10, 200, target)
      eClick.win.emit('touchstart', { isTrusted: true, timeStamp: eClick.getClock(), touches: [sm0], changedTouches: [sm0] })
      eClick.advance(20)
      const sm1 = eClick.mkTouch(2, 22, 200, target)
      eClick.win.emit('touchmove', { isTrusted: true, timeStamp: eClick.getClock(), touches: [sm1] })
      eClick.advance(20)
      eClick.win.emit('touchend', { isTrusted: true, timeStamp: eClick.getClock(), touches: [], changedTouches: [sm1] })
      expect(emit('mousedown'), `${label}: 12 px aborted move passes mousedown`).toEqual(PASSED)
      expect(emit('click', { detail: 1 }), `${label}: 12 px aborted move passes click`).toEqual(PASSED)

      // Qualifying move (>= 20 px and 3:1) followed by cancellation (reverse) suppresses trusted compat click, passes detail=0 & untrusted, and a fresh tap recovers
      const q0 = eClick.mkTouch(3, 10, 200, target)
      eClick.win.emit('touchstart', { isTrusted: true, timeStamp: eClick.getClock(), touches: [q0], changedTouches: [q0] })
      eClick.advance(20)
      eClick.win.emit('touchmove', { isTrusted: true, timeStamp: eClick.getClock(), touches: [eClick.mkTouch(3, 34, 200, target)] })
      eClick.advance(20)
      const qRev = eClick.mkTouch(3, 20, 200, target)
      eClick.win.emit('touchmove', { isTrusted: true, timeStamp: eClick.getClock(), touches: [qRev] })
      eClick.advance(20)
      eClick.win.emit('touchend', { isTrusted: true, timeStamp: eClick.getClock(), touches: [], changedTouches: [qRev] })
      expect(emit('click', { detail: 0 }), `${label}: keyboard detail=0 passes`).toEqual(PASSED)
      expect(emit('click', { isTrusted: false, detail: 1 }), `${label}: untrusted click passes`).toEqual(PASSED)
      expect(emit('mousedown'), `${label}: qualifying cancelled stroke suppresses compat mousedown`).toEqual(SUPPRESSED)
      expect(emit('click', { detail: 1 }), `${label}: qualifying cancelled stroke suppresses compat click`).toEqual(SUPPRESSED)

      // Fresh tap right after cancelled stroke works cleanly (also clears even if prior click wasn't dispatched)
      const q2 = eClick.mkTouch(4, 10, 200, target)
      eClick.win.emit('touchstart', { isTrusted: true, timeStamp: eClick.getClock(), touches: [q2], changedTouches: [q2] })
      eClick.advance(20)
      const q2End = eClick.mkTouch(4, 34, 200, target) // qualifying lift on short cancel (no intermediate 20 px move)
      eClick.win.emit('touchend', { isTrusted: true, timeStamp: eClick.getClock(), touches: [], changedTouches: [q2End] })
      expect(emit('mousedown'), `${label}: qualifying short lift suppresses compat mousedown`).toEqual(SUPPRESSED)
      // Start fresh tap without consuming prior click: single touchstart clears suppressMouse
      const f0 = eClick.mkTouch(5, 10, 200, target)
      eClick.win.emit('touchstart', { isTrusted: true, timeStamp: eClick.getClock(), touches: [f0], changedTouches: [f0] })
      eClick.advance(20)
      eClick.win.emit('touchend', { isTrusted: true, timeStamp: eClick.getClock(), touches: [], changedTouches: [f0] })
      expect(emit('mousedown'), `${label}: fresh tap after cancelled stroke passes mousedown`).toEqual(PASSED)
      expect(emit('click', { detail: 1 }), `${label}: fresh tap after cancelled stroke passes click`).toEqual(PASSED)
    }

    eClick.ctrl.destroy()
    e.ctrl.destroy()
  })
})

test('edge scrolling wins: recentScrollMs, captured scroll, visualViewport scroll/resize, Body/Page snapshots, and silent width change', async () => {
  await withFakeElement(async () => {
    const e = makeDiagEnv()
    const doLeftEdge = (mid?: () => void) => {
      const s0 = e.mkTouch(1, 10, 200, e.elA)
      e.win.emit('touchstart', { isTrusted: true, timeStamp: e.getClock(), touches: [s0], changedTouches: [s0] })
      e.advance(40)
      const s1 = e.mkTouch(1, 80, 200, e.elA)
      e.win.emit('touchmove', { isTrusted: true, timeStamp: e.getClock(), touches: [s1] })
      mid?.()
      e.advance(20)
      e.win.emit('touchend', { isTrusted: true, timeStamp: e.getClock(), touches: [], changedTouches: [s1] })
    }

    const de = e.doc.documentElement
    // Body layout (body.scrollTop = 250, win.scrollY = 0) succeeds first
    e.body.scrollTop = 250
    e.win.scrollY = 0
    de.scrollTop = 0
    doLeftEdge()
    await e.flush()
    expect(e.traversed.length, 'Body layout edge swipe succeeds').toBe(1)

    // Page layout (body.scrollTop = 0, win.scrollY = 250, de.scrollTop = 250) succeeds second
    e.body.scrollTop = 0
    e.win.scrollY = 250
    de.scrollTop = 250
    doLeftEdge()
    await e.flush()
    expect(e.traversed.length, 'Page layout edge swipe succeeds').toBe(2)

    // Recent scroll veto (< 150 ms refused, >= 150 ms allowed)
    e.win.emit('scroll', { timeStamp: e.getClock() })
    e.advance(SWIPE.recentScrollMs - 1)
    doLeftEdge()
    await e.flush()
    expect(e.traversed.length, 'within 150 ms of scroll refused').toBe(2)
    e.advance(10)
    doLeftEdge()
    await e.flush()
    expect(e.traversed.length, 'after 150 ms cooldown succeeds').toBe(3)

    // Captured scroll, vv.scroll, vv.resize mid-stroke cancel single
    for (const [label, fire] of [
      ['window scroll', () => e.win.emit('scroll', { timeStamp: e.getClock() })],
      ['vv scroll', () => e.vv.emit('scroll', { timeStamp: e.getClock() })],
      ['vv resize', () => e.vv.emit('resize', { timeStamp: e.getClock() })],
    ] as const) {
      const before = e.traversed.length
      doLeftEdge(fire)
      await e.flush()
      expect(e.traversed.length, `${label} mid-stroke vetoes single`).toBe(before)
      e.advance(SWIPE.recentScrollMs + 10)
    }

    // Silent snapshot diffs at dispatch: body, documentElement, window, vv offsets, vv scale, AND width (vv.width & win.innerWidth)
    const snapCases: Array<[string, () => void, () => void]> = [
      ['body.scrollTop', () => { e.body.scrollTop = 10 }, () => { e.body.scrollTop = 0 }],
      ['de.scrollTop', () => { de.scrollTop = 260 }, () => { de.scrollTop = 250 }],
      ['win.scrollY', () => { e.win.scrollY = 260 }, () => { e.win.scrollY = 250 }],
      ['vv.offsetLeft', () => { e.vv.offsetLeft = 2 }, () => { e.vv.offsetLeft = 0 }],
      ['vv.scale', () => { e.vv.scale = 1.005 }, () => { e.vv.scale = 1 }],
      ['vv.width change', () => { e.vv.width = 388 }, () => { e.vv.width = 390 }],
      ['win.innerWidth change', () => { e.win.innerWidth = 388 }, () => { e.win.innerWidth = 390 }],
    ]
    for (const [label, mut, restore] of snapCases) {
      const before = e.traversed.length
      doLeftEdge(mut)
      await e.flush()
      restore()
      expect(e.traversed.length, `silent ${label} diff vetoes single dispatch`).toBe(before)
    }

    e.ctrl.destroy()
  })
})

test('edge selection and editing: text field range, selectionchange latch, settled MindBox caret without blur, and lifecycle resets', async () => {
  await withFakeElement(async () => {
    const e = makeDiagEnv()
    // Verify passive capture selectionchange listener registered on doc
    const selHs = e.doc.listeners.get('selectionchange') ?? []
    expect(selHs.length, 'selectionchange registered once on doc').toBe(1)
    expect(selHs[0].opt, 'selectionchange is passive capture').toEqual({ capture: true, passive: true })

    let blurCalls = 0
    const mindboxEl = {
      tagName: 'TEXTAREA',
      selectionStart: 3 as number | null,
      selectionEnd: 3 as number | null,
      blur: () => { blurCalls++ },
    }
    ;(e.doc as unknown as { activeElement: unknown }).activeElement = mindboxEl

    const doLeftEdge = (mid?: () => void) => {
      const s0 = e.mkTouch(1, 10, 200, e.elA)
      e.win.emit('touchstart', { isTrusted: true, timeStamp: e.getClock(), touches: [s0], changedTouches: [s0] })
      e.advance(40)
      const s1 = e.mkTouch(1, 80, 200, e.elA)
      e.win.emit('touchmove', { isTrusted: true, timeStamp: e.getClock(), touches: [s1] })
      mid?.()
      e.advance(20)
      e.win.emit('touchend', { isTrusted: true, timeStamp: e.getClock(), touches: [], changedTouches: [s1] })
    }

    // 1. Settled focused MindBox with caret (selectionStart === selectionEnd) and no draft is ALLOWED and never blurred
    doLeftEdge()
    await e.flush()
    expect(e.traversed.length, 'settled focused MindBox with caret succeeds').toBe(1)
    expect(blurCalls, 'MindBox is never blurred to qualify').toBe(0)

    // 2. Noncollapsed selection inside focused text field (while window.getSelection().isCollapsed === true) refused at down and dispatch
    mindboxEl.selectionStart = 1
    mindboxEl.selectionEnd = 5
    doLeftEdge()
    await e.flush()
    expect(e.traversed.length, 'focused text field selection at down refused').toBe(1)

    mindboxEl.selectionStart = 3
    mindboxEl.selectionEnd = 3
    doLeftEdge(() => { mindboxEl.selectionStart = 0; mindboxEl.selectionEnd = 4 })
    await e.flush()
    expect(e.traversed.length, 'focused text field selection at dispatch refused').toBe(1)
    mindboxEl.selectionStart = 3
    mindboxEl.selectionEnd = 3

    // 3. selectionchange observing noncollapsed window selection during stroke is latched even if collapsed before lift
    doLeftEdge(() => {
      e.setSelCollapsed(false)
      e.doc.emit('selectionchange')
      e.setSelCollapsed(true)
    })
    await e.flush()
    expect(e.traversed.length, 'latched window selectionchange range vetoes single').toBe(1)
    expect(e.lines.at(-1), 'latched selectionchange reports sel').toBe('sel')

    // 4. selectionchange observing focused text field range during stroke is latched even if collapsed before lift
    doLeftEdge(() => {
      mindboxEl.selectionStart = 1
      mindboxEl.selectionEnd = 4
      e.doc.emit('selectionchange')
      mindboxEl.selectionStart = 4
      mindboxEl.selectionEnd = 4
    })
    await e.flush()
    expect(e.traversed.length, 'latched text-field selectionchange range vetoes single').toBe(1)
    expect(e.lines.at(-1), 'latched text-field selection reports sel').toBe('sel')

    // 5. Collapsed selectionchange during stroke does NOT veto; idle selectionchange does NOT leak
    e.setSelCollapsed(false)
    e.doc.emit('selectionchange') // while idle -> ignored
    e.setSelCollapsed(true)
    doLeftEdge(() => { e.doc.emit('selectionchange') }) // collapsed -> fine
    await e.flush()
    expect(e.traversed.length, 'collapsed selectionchange does not veto').toBe(2)

    // 6. Non-text activeElement (null / throwing selectionStart) does not throw and allows swipe
    ;(e.doc as unknown as { activeElement: unknown }).activeElement = {
      get selectionStart() { throw new Error('InvalidStateError') },
      get selectionEnd() { throw new Error('InvalidStateError') },
    }
    doLeftEdge()
    await e.flush()
    expect(e.traversed.length, 'throwing activeElement selectionStart handled safely').toBe(3)
    ;(e.doc as unknown as { activeElement: unknown }).activeElement = mindboxEl

    // 7. Composition, blur, pagehide, visibilitychange, touchcancel, popstate all cancel edge single cleanly
    for (const [label, fire, cleanup] of [
      ['compositionstart', () => e.win.emit('compositionstart'), () => e.win.emit('compositionend')],
      ['blur', () => e.win.emit('blur'), () => {}],
      ['pagehide', () => e.win.emit('pagehide'), () => {}],
      ['visibilitychange', () => { e.doc.visibilityState = 'hidden'; e.doc.emit('visibilitychange') }, () => { e.doc.visibilityState = 'visible' }],
      ['touchcancel', () => e.win.emit('touchcancel', { isTrusted: true, touches: [] }), () => {}],
      ['popstate', () => e.win.emit('popstate'), () => {}],
    ] as const) {
      const before = e.traversed.length
      doLeftEdge(fire)
      cleanup()
      await e.flush()
      expect(e.traversed.length, `${label} resets edge single`).toBe(before)
    }

    // Fresh recovery works afterwards
    doLeftEdge()
    await e.flush()
    expect(e.traversed.length, 'fresh single succeeds after lifecycle resets').toBe(4)

    e.ctrl.destroy()
  })
})

test('edge cue: reveals once at 20 px with 3:1 ratio, arms one preview timer, expires at 1000 ms, yellow cancellations, cue/timer-failure isolation, choose disarm, and untouched edge tap leaves yellow alone', async () => {
  await withFakeElement(async () => {
    // 1. Reveal at 20 px 3:1, one preview timer without per-move clock reads, clamp, retreat, and untouched edge tap leaves yellow alone
    {
      const p = makeCuePair({ advanceCurrentEntry: true })
      const t0 = p.e.getClock()
      const s = startEdgeCue(p, 10, 1)
      expect({ shows: p.shows.length, reveals: p.reveals, entries: p.entries, timers: p.e.timers.length }).toEqual({ shows: 0, reveals: 0, entries: 0, timers: 0 })
      moveEdgeCue(p, s, 19, 0)
      moveEdgeCue(p, s, 20, 7) // 20 < 3 * 7 -> not yet 3:1
      expect({ shows: p.shows.length, reveals: p.reveals, visible: p.visible, timers: p.e.timers.length }).toEqual({ shows: 0, reveals: 0, visible: false, timers: 0 })
      moveEdgeCue(p, s, 21, 7) // 21 >= 3 * 7 -> reveals once and arms preview timer from state.time
      expect(p.shows).toEqual([{ side: -1, backText: '1', fwdText: '1', backTone: 'ok', fwdTone: null, progress: 1 / 40 }])
      expect({ reveals: p.reveals, entries: p.entries, visible: p.visible, timers: p.e.timers.length, at: p.e.timers[0]?.at }).toEqual({
        reveals: 1, entries: 1, visible: true, timers: 1, at: t0 + SWIPE.maxMs,
      })
      p.e.resetNowCalls()
      moveEdgeCue(p, s, 40, 0) // maxAbsY=7 -> denom = max(60, 21) - 20 = 40 -> (40-20)/40 = 0.5
      moveEdgeCue(p, s, 40, 0) // unchanged -> no duplicate update write
      moveEdgeCue(p, s, 60, 0)
      moveEdgeCue(p, s, 80, 0) // clamped at 1 -> no duplicate write
      expect(p.updates).toEqual([0.5, 1])
      expect({ entries: p.entries, timers: p.e.timers.length, nowCalls: p.e.getNowCalls() }, 'no rearm or per-move clock read').toEqual({
        entries: 1, timers: 1, nowCalls: 0,
      })
      moveEdgeCue(p, s, 70, 0) // 10 px retreat -> still valid, progress stays 1 (70 >= 60)
      await endEdgeCue(p, s, 70, 0)
      expect({ traversed: p.e.traversed, reveals: p.reveals, commits: p.commits, entries: p.entries, prevCleared: p.e.timers[0].cleared }).toEqual({
        traversed: ['k0'], reveals: 1, commits: 1, entries: 2, prevCleared: true,
      })

      // Right edge lights Forward (+1)
      const r = startEdgeCue(p, 380, 2)
      moveEdgeCue(p, r, -30, 0)
      expect(p.shows[1]).toEqual({ side: 1, backText: '0', fwdText: '2', backTone: null, fwdTone: 'ok', progress: 0.25 })
      // Cancel short -> clears preview timer and starts yellow 'too short'
      await endEdgeCue(p, r, -30, 0)
      const yellowTimer = p.e.timers.at(-1)!
      expect({ tone: p.tone, text: p.cancels.at(-1)?.text, side: p.cancels.at(-1)?.side, prevCleared: p.e.timers[1].cleared, timers: p.e.timers.length }).toEqual({
        tone: 'cancel', text: 'too short', side: 1, prevCleared: true, timers: 3,
      })

      // Untouched tap inside the 24 px edge band leaves existing yellow alone and does not fire reveal/commit
      p.e.advance(200)
      const tap = startEdgeCue(p, 12, 3)
      await endEdgeCue(p, tap, 2, 0, 20)
      expect({ tone: p.tone, visible: p.visible, cleared: yellowTimer.cleared, reveals: p.reveals, commits: p.commits }).toEqual({
        tone: 'cancel', visible: true, cleared: false, reveals: 2, commits: 1,
      })
      p.e.advance(529)
      expect(p.visible, 'yellow still visible at 749 ms').toBe(true)
      p.e.advance(1)
      expect(p.visible, 'yellow clears at 750 ms').toBe(false)
      p.e.ctrl.destroy()
    }

    // 2. Edge preview timer expires straight to yellow at 1000 ms (999 green, 1000 yellow, 0 hides); exact 1000 ms lift still wins when handled before timer
    {
      const p = makeCuePair({ advanceCurrentEntry: true })
      const t0 = p.e.getClock()
      const s = startEdgeCue(p, 10, 1)
      moveEdgeCue(p, s, 30, 0, 120)
      expect({ visible: p.visible, tone: p.tone, timers: p.e.timers.length, at: p.e.timers[0]?.at }).toEqual({
        visible: true, tone: 'preview', timers: 1, at: t0 + SWIPE.maxMs,
      })
      p.e.advance(879) // 999 ms
      expect({ visible: p.visible, tone: p.tone, cancels: p.cancels.length, hides: p.hides }).toEqual({
        visible: true, tone: 'preview', cancels: 0, hides: 0,
      })
      p.e.advance(1) // 1000 ms -> yellow 'too slow'
      expect({ visible: p.visible, tone: p.tone, hides: p.hides, reveals: p.reveals, cancels: p.cancels, timers: p.e.timers.length }).toEqual({
        visible: true, tone: 'cancel', hides: 0, reveals: 1, cancels: [{ side: -1, progress: 0.25, text: 'too slow' }], timers: 2,
      })
      p.e.advance(749); expect(p.visible).toBe(true)
      p.e.advance(1); expect(p.visible).toBe(false)
      p.e.ctrl.destroy()
    }
    {
      const p = makeCuePair({ advanceCurrentEntry: true, delayTimers: true })
      const s = startEdgeCue(p, 10, 1)
      moveEdgeCue(p, s, 30, 0, 120)
      const prevTm = p.e.timers[0]
      p.e.advance(880) // exact 1000 ms before timer fires
      await endEdgeCue(p, s, 75, 0, 0)
      expect({ traversed: p.e.traversed, visible: p.visible, cancels: p.cancels.length, commits: p.commits, cleared: prevTm.cleared }).toEqual({
        traversed: ['k0'], visible: false, cancels: 0, commits: 1, cleared: true,
      })
      prevTm.fn()
      expect({ visible: p.visible, cancels: p.cancels.length }).toEqual({ visible: false, cancels: 0 })
      p.e.ctrl.destroy()
    }

    // 3. Yellow cancellation for edge-specific and shared refusals (rev, vert, extra_start, scroll, vp_resize, token, snap_pos, sel, route_draft, no_neighbor)
    const cancelRows: Array<[string, string, (p: ReturnType<typeof makeCuePair>) => Promise<void> | void]> = [
      ['rev', 'went back', p => { const s = startEdgeCue(p); moveEdgeCue(p, s, 50); moveEdgeCue(p, s, 39) }],
      ['vert', 'not level', p => { const s = startEdgeCue(p); moveEdgeCue(p, s, 30); moveEdgeCue(p, s, 60, 60) }],
      ['extra_start', 'extra touch', p => {
        const s = startEdgeCue(p); moveEdgeCue(p, s, 35)
        const f1 = p.e.mkTouch(1, 45, 200, p.e.elA), f2 = p.e.mkTouch(2, 45, 260, p.e.elB)
        p.e.advance(10); p.e.win.emit('touchstart', { isTrusted: true, timeStamp: p.e.getClock(), touches: [f1, f2], changedTouches: [f2] })
      }],
      ['vp_resize', 'page moved', p => { const s = startEdgeCue(p); moveEdgeCue(p, s, 30); p.e.vv.emit('resize', { timeStamp: p.e.getClock() }) }],
      ['width snap_pos', 'page moved', async p => { const s = startEdgeCue(p); moveEdgeCue(p, s, 60); p.e.vv.width = 385; await endEdgeCue(p, s, 75) }],
      ['token', 'page changed', async p => { const s = startEdgeCue(p); moveEdgeCue(p, s, 60); p.e.setToken('changed'); await endEdgeCue(p, s, 75) }],
      ['sel latch', 'not ready', async p => {
        const s = startEdgeCue(p); moveEdgeCue(p, s, 60)
        p.e.setSelCollapsed(false); p.e.doc.emit('selectionchange'); p.e.setSelCollapsed(true)
        await endEdgeCue(p, s, 75)
      }],
      ['route_draft', 'not ready', async p => { const s = startEdgeCue(p); moveEdgeCue(p, s, 60); p.e.setRouteWhy('route_draft'); await endEdgeCue(p, s, 75) }],
      ['no_neighbor', 'nothing there', async p => { const s = startEdgeCue(p, 380); moveEdgeCue(p, s, -60); await endEdgeCue(p, s, -75) }],
    ]
    for (const [name, expectedText, drive] of cancelRows) {
      const p = makeCuePair(name === 'no_neighbor' ? { navMode: 'back-only' } : {})
      await drive(p)
      expect({ n: p.cancels.length, tone: p.tone, text: p.cancels[0]?.text, traversed: p.e.traversed, prevCleared: p.e.timers[0]?.cleared }, name).toEqual({
        n: 1, tone: 'cancel', text: expectedText, traversed: [], prevCleared: true,
      })
      p.e.ctrl.destroy()
    }

    // 4. Cue and arming-timer failure isolation (throwing cue.show / returning false / throwing timer) does not block single swipe traversal
    for (const mode of ['throw', 'false', 'timer'] as const) {
      const p = makeCuePair({
        advanceCurrentEntry: true,
        throwingTimer: mode === 'timer',
        spy: mode === 'throw' ? { throwShow: true } : mode === 'false' ? { returnFalse: true } : undefined,
      })
      const s = startEdgeCue(p, 10, 1)
      moveEdgeCue(p, s, 35, 0, 30)
      await endEdgeCue(p, s, 75, 0, 30)
      expect({ traversed: p.e.traversed, reveals: p.reveals, commits: p.commits, hides: p.hides, visible: p.visible, timers: p.e.timers.length }, `single cue ${mode}`).toEqual({
        traversed: ['k0'], reveals: 0, commits: 1, hides: 1, visible: false, timers: 0,
      })
      p.e.ctrl.destroy()
    }

    // 5. choose on .todoer-widget > .list during revealed single hides preview and disarms timer silently
    {
      const p = makeCuePair()
      const s = startEdgeCue(p, 10, 1)
      moveEdgeCue(p, s, 35, 0)
      const prevTm = p.e.timers[0]
      expect({ visible: p.visible, cleared: prevTm.cleared }, 'premise: single preview visible before choose').toEqual({ visible: true, cleared: false })
      const fakeList = Object.create(Element.prototype) as Record<string, unknown>
      fakeList.matches = (sel: string) => sel === TODO_LIST_SELECTOR
      p.e.win.emit('choose', { isTrusted: false, target: fakeList })
      expect({ visible: p.visible, cleared: prevTm.cleared, cancels: p.cancels }, 'choose hides and disarms single preview').toEqual({
        visible: false, cleared: true, cancels: [],
      })
      prevTm.fn()
      await endEdgeCue(p, s, 85, 0)
      expect({ traversed: p.e.traversed, cancels: p.cancels }).toEqual({ traversed: [], cancels: [] })
      p.e.ctrl.destroy()
    }
  })
})

test('edge dispatch: route checked at admission and dispatch, fresh neighbor lookup, onCommit for single only (not ctrl.traverse), and cross-mode busy', async () => {
  await withFakeElement(async () => {
    // 1. Fresh neighbor lookup at dispatch (changed after reveal) + onCommit fires once for single, zero for ctrl.traverse
    const live: NavEntryLike[] = [
      { key: 'k0', index: 0, url: 'https://olcan.com/', sameDocument: true },
      { key: 'k1', index: 1, url: 'https://olcan.com/#cur', sameDocument: true },
      { key: 'k2', index: 2, url: 'https://olcan.com/#fwd', sameDocument: true },
    ]
    const p = makeCuePair({ navEntries: live, curEntry: live[1], advanceCurrentEntry: true })
    expect(p.e.ctrl.traverse(1), 'emulator shortcut traverses without onCommit').toBe(true)
    await p.e.flush()
    expect({ traversed: p.e.traversed, commits: p.commits }).toEqual({ traversed: ['k2'], commits: 0 })

    // Now single edge swipe Back from k2 -> reveal sees k1, then k1 replaced with k1_fresh before lift
    const s0 = p.e.mkTouch(1, 10, 200, p.e.elA)
    p.e.win.emit('touchstart', { isTrusted: true, timeStamp: p.e.getClock(), touches: [s0], changedTouches: [s0] })
    p.e.advance(30)
    p.e.win.emit('touchmove', { isTrusted: true, timeStamp: p.e.getClock(), touches: [p.e.mkTouch(1, 40, 200, p.e.elA)] })
    live[1] = { key: 'k1_fresh', index: 1, url: 'https://olcan.com/#fresh', sameDocument: true }
    p.e.advance(30)
    const sEnd = p.e.mkTouch(1, 85, 200, p.e.elA)
    p.e.win.emit('touchend', { isTrusted: true, timeStamp: p.e.getClock(), touches: [], changedTouches: [sEnd] })
    await p.e.flush()
    expect(p.e.traversed, 'single freshly resolves neighbor at dispatch').toEqual(['k2', 'k1_fresh'])
    expect(p.commits, 'onCommit fires once for confirmed single commit').toBe(1)
    p.e.ctrl.destroy()

    // 2. Route checked at admission (refused at start even if cleared before lift) and at dispatch
    const e = makeDiagEnv({ advanceCurrentEntry: false })
    e.setRouteWhy('route_draft')
    const d0 = e.mkTouch(1, 10, 200, e.elA)
    e.win.emit('touchstart', { isTrusted: true, timeStamp: e.getClock(), touches: [d0], changedTouches: [d0] })
    e.setRouteWhy(null)
    e.advance(40)
    const d1 = e.mkTouch(1, 85, 200, e.elA)
    e.win.emit('touchmove', { isTrusted: true, timeStamp: e.getClock(), touches: [d1] })
    e.advance(20)
    e.win.emit('touchend', { isTrusted: true, timeStamp: e.getClock(), touches: [], changedTouches: [d1] })
    await e.flush()
    expect(e.traversed, 'route refusal at admission blocks single even if cleared before lift').toEqual([])

    // 3. Cross-mode busy: held pair blocks single; held single blocks pair; both recover once settled
    e.setTraverseMode('hold')
    e.swipe(80) // pair starts held traversal
    expect(e.traversed.length).toBe(1)
    // Single while pair is busy -> blocked
    const b0 = e.mkTouch(2, 10, 200, e.elA)
    e.win.emit('touchstart', { isTrusted: true, timeStamp: e.getClock(), touches: [b0], changedTouches: [b0] })
    e.advance(40)
    const b1 = e.mkTouch(2, 85, 200, e.elA)
    e.win.emit('touchmove', { isTrusted: true, timeStamp: e.getClock(), touches: [b1] })
    e.advance(20)
    e.win.emit('touchend', { isTrusted: true, timeStamp: e.getClock(), touches: [], changedTouches: [b1] })
    await e.flush()
    expect(e.traversed.length, 'held pair busy flag blocks single').toBe(1)
    e.releaseHeld()
    await e.flush()

    // Single starts held traversal -> pair while single is busy is blocked
    const c0 = e.mkTouch(3, 10, 200, e.elA)
    e.win.emit('touchstart', { isTrusted: true, timeStamp: e.getClock(), touches: [c0], changedTouches: [c0] })
    e.advance(40)
    const c1 = e.mkTouch(3, 85, 200, e.elA)
    e.win.emit('touchmove', { isTrusted: true, timeStamp: e.getClock(), touches: [c1] })
    e.advance(20)
    e.win.emit('touchend', { isTrusted: true, timeStamp: e.getClock(), touches: [], changedTouches: [c1] })
    expect(e.traversed.length, 'single starts held traversal').toBe(2)
    e.swipe(80) // pair while single is busy -> blocked
    expect(e.traversed.length, 'held single busy flag blocks pair').toBe(2)
    e.releaseHeld()
    await e.flush()
    e.setTraverseMode('ok')
    e.swipe(80)
    await e.flush()
    expect(e.traversed.length, 'pair works again after single traversal settles').toBe(3)
    e.ctrl.destroy()
  })
})

test('edge mouse guard: arms at first qualifying 20 px sample (including lift-only, cue-independent), survives cancellation and retargeting, preserves taps/keyboard/scripted, and clears to a working tap', async () => {
  await withFakeElement(async () => {
    const e = makeDiagEnv({ cue: undefined }) // cue is null/undefined -> guard MUST still arm!
    const emit = (type: 'mousedown' | 'click', opts: { isTrusted?: boolean; detail?: number } = {}) =>
      emitMouse(e.win as unknown as ReturnType<typeof makeTodoMarkEnv>['win'], type, opts)

    // 1. Untouched edge tap (< 20 px) does NOT arm mouse guard -> clicks work normally
    const tap0 = e.mkTouch(1, 10, 200, e.elA)
    e.win.emit('touchstart', { isTrusted: true, timeStamp: e.getClock(), touches: [tap0], changedTouches: [tap0] })
    e.advance(20)
    const tap1 = e.mkTouch(1, 29, 200, e.elA) // 19 px < 20 px
    e.win.emit('touchmove', { isTrusted: true, timeStamp: e.getClock(), touches: [tap1] })
    e.advance(20)
    e.win.emit('touchend', { isTrusted: true, timeStamp: e.getClock(), touches: [], changedTouches: [tap1] })
    expect(emit('mousedown'), 'edge tap < 20 px passes mousedown').toEqual(PASSED)
    expect(emit('click', { detail: 1 }), 'edge tap < 20 px passes click').toEqual(PASSED)

    // 2. Bad-ratio 20 px sample (20 dx, 7 dy -> < 3:1) does NOT arm mouse guard
    const bad0 = e.mkTouch(2, 10, 200, e.elA)
    e.win.emit('touchstart', { isTrusted: true, timeStamp: e.getClock(), touches: [bad0], changedTouches: [bad0] })
    e.advance(20)
    const bad1 = e.mkTouch(2, 30, 207, e.elA)
    e.win.emit('touchmove', { isTrusted: true, timeStamp: e.getClock(), touches: [bad1] })
    e.advance(20)
    e.win.emit('touchend', { isTrusted: true, timeStamp: e.getClock(), touches: [], changedTouches: [bad1] })
    expect(emit('mousedown'), 'non-3:1 20 px sample does not arm').toEqual(PASSED)
    expect(emit('click', { detail: 1 }), 'non-3:1 20 px sample does not arm').toEqual(PASSED)

    // 3. Qualifying 20 px sample arms guard independent of cue, survives cancellation & popstate retargeting, suppresses compat click, then fresh tap works
    const g0 = e.mkTouch(3, 10, 200, e.elA)
    e.win.emit('touchstart', { isTrusted: true, timeStamp: e.getClock(), touches: [g0], changedTouches: [g0] })
    e.advance(20)
    e.win.emit('touchmove', { isTrusted: true, timeStamp: e.getClock(), touches: [e.mkTouch(3, 30, 200, e.elA)] })
    // Cancel via reversal + retarget via popstate
    e.advance(20)
    const gRev = e.mkTouch(3, 19, 200, e.elA)
    e.win.emit('touchmove', { isTrusted: true, timeStamp: e.getClock(), touches: [gRev] })
    e.advance(20)
    e.win.emit('touchend', { isTrusted: true, timeStamp: e.getClock(), touches: [], changedTouches: [gRev] })
    e.win.emit('popstate')
    // Keyboard click (detail 0) and scripted click (isTrusted false) preserved without clearing guard
    expect(emit('click', { detail: 0 }), 'keyboard click preserved').toEqual(PASSED)
    expect(emit('click', { isTrusted: false, detail: 1 }), 'scripted click preserved').toEqual(PASSED)
    expect(emit('mousedown', { isTrusted: false }), 'scripted mousedown preserved').toEqual(PASSED)
    // Retargeted trusted mousedown & positive-detail click suppressed, then next click/tap works
    expect(emit('mousedown'), 'retargeted mousedown suppressed after cancel').toEqual(SUPPRESSED)
    expect(emit('click', { detail: 1 }), 'retargeted click suppressed after cancel').toEqual(SUPPRESSED)
    expect(emit('mousedown'), 'cleared after consumed click').toEqual(PASSED)
    expect(emit('click', { detail: 1 }), 'subsequent tap works').toEqual(PASSED)

    // 4. Lift-only qualifying sample (full >= 60 px AND short 25 px without touchmove) arms before dispatch/end
    const lo0 = e.mkTouch(4, 10, 200, e.elA)
    e.win.emit('touchstart', { isTrusted: true, timeStamp: e.getClock(), touches: [lo0], changedTouches: [lo0] })
    e.advance(60)
    e.win.emit('touchend', { isTrusted: true, timeStamp: e.getClock(), touches: [], changedTouches: [e.mkTouch(4, 80, 200, e.elA)] })
    await e.flush()
    expect(e.traversed, 'lift-only single traversed').toEqual(['k0'])
    expect(emit('mousedown'), 'lift-only full swipe armed mousedown guard').toEqual(SUPPRESSED)
    expect(emit('click', { detail: 1 }), 'lift-only full swipe armed click guard').toEqual(SUPPRESSED)

    const los0 = e.mkTouch(5, 10, 200, e.elA)
    e.win.emit('touchstart', { isTrusted: true, timeStamp: e.getClock(), touches: [los0], changedTouches: [los0] })
    e.advance(40)
    e.win.emit('touchend', { isTrusted: true, timeStamp: e.getClock(), touches: [], changedTouches: [e.mkTouch(5, 35, 200, e.elA)] })
    expect(emit('mousedown'), 'lift-only 25 px swipe armed mousedown guard').toEqual(SUPPRESSED)
    expect(emit('click', { detail: 1 }), 'lift-only 25 px swipe armed click guard').toEqual(SUPPRESSED)

    // 5. Clears on fresh single touchstart (then tap passes), mouse/pen pointerdown, blur, pagehide, hidden visibility, destroy
    const armSingle = () => {
      const a0 = e.mkTouch(6, 10, 200, e.elA)
      e.win.emit('touchstart', { isTrusted: true, timeStamp: e.getClock(), touches: [a0], changedTouches: [a0] })
      e.advance(20)
      const a1 = e.mkTouch(6, 35, 200, e.elA)
      e.win.emit('touchmove', { isTrusted: true, timeStamp: e.getClock(), touches: [a1] })
      e.advance(20)
      e.win.emit('touchend', { isTrusted: true, timeStamp: e.getClock(), touches: [], changedTouches: [a1] })
    }
    const clearCases: Array<[string, () => void, () => void]> = [
      ['fresh single touch', () => {
        const f = e.mkTouch(7, 15, 200, e.elA)
        e.win.emit('touchstart', { isTrusted: true, timeStamp: e.getClock(), touches: [f], changedTouches: [f] })
        e.advance(10)
        e.win.emit('touchend', { isTrusted: true, timeStamp: e.getClock(), touches: [], changedTouches: [f] })
      }, () => {}],
      ['mouse pointerdown', () => e.win.emit('pointerdown', { isTrusted: true, pointerType: 'mouse' }), () => {}],
      ['pen pointerdown', () => e.win.emit('pointerdown', { isTrusted: true, pointerType: 'pen' }), () => {}],
      ['blur', () => e.win.emit('blur'), () => {}],
      ['pagehide', () => e.win.emit('pagehide'), () => {}],
      ['hidden visibility', () => { e.doc.visibilityState = 'hidden'; e.doc.emit('visibilitychange') }, () => { e.doc.visibilityState = 'visible' }],
    ]
    for (const [label, clearFn, restore] of clearCases) {
      armSingle()
      clearFn()
      expect(emit('mousedown'), `${label} clears mousedown guard`).toEqual(PASSED)
      expect(emit('click', { detail: 1 }), `${label} clears click guard`).toEqual(PASSED)
      restore()
    }

    armSingle()
    e.ctrl.destroy()
    expect(emit('mousedown'), 'destroy clears guard').toEqual(PASSED)
    expect(emit('click', { detail: 1 }), 'destroy clears guard').toEqual(PASSED)
  })
})

test('edge cost: central starts reject via innerWidth before any visualViewport, ancestor walk, style, snapshot, or route call; moves do zero layout/route reads and read counts once at reveal', async () => {
  await withFakeElement(async () => {
    let clock = 10_000
    const counts = {
      innerWidth: 0,
      vvProp: 0,
      vvWidth: 0,
      vvScale: 0,
      vvOffsetLeft: 0,
      vvOffsetTop: 0,
      scrollGetters: 0,
      getContentRoot: 0,
      rootContains: 0,
      closest: 0,
      style: 0,
      elDim: 0,
      route: 0,
      token: 0,
      entries: 0,
    }
    const zeroCounts = () => ({ ...counts })
    const resetCounts = () => {
      for (const k of Object.keys(counts) as Array<keyof typeof counts>) counts[k] = 0
    }

    const vvBase = new DiagFakeTarget()
    let vvW = 390, vvS = 1, vvOL = 0, vvOT = 0
    Object.defineProperties(vvBase, {
      width: { get: () => { counts.vvWidth++; return vvW } },
      height: { get: () => 844 },
      scale: { get: () => { counts.vvScale++; return vvS } },
      offsetLeft: { get: () => { counts.vvOffsetLeft++; return vvOL } },
      offsetTop: { get: () => { counts.vvOffsetTop++; return vvOT } },
    })

    const body = {}
    Object.defineProperties(body, {
      scrollLeft: { get: () => { counts.scrollGetters++; return 0 } },
      scrollTop: { get: () => { counts.scrollGetters++; return 120 } },
    })
    const de = {}
    Object.defineProperties(de, {
      scrollLeft: { get: () => { counts.scrollGetters++; return 0 } },
      scrollTop: { get: () => { counts.scrollGetters++; return 0 } },
    })

    const makeSpyEl = (isButton = false) => {
      const el = Object.create(Element.prototype) as Record<string, unknown>
      el.isConnected = true
      el.parentElement = null
      el._inRoot = true
      Object.defineProperties(el, {
        scrollWidth: { get: () => { counts.elDim++; return 390 } },
        clientWidth: { get: () => { counts.elDim++; return 390 } },
      })
      el.closest = (sel: string) => {
        counts.closest++
        if (isButton && sel.includes('button')) return el
        return null
      }
      return el as unknown as HTMLElement
    }
    const prose = makeSpyEl(false)
    const btn = makeSpyEl(true)
    const root = {
      contains: (n: unknown) => {
        counts.rootContains++
        return !!(n as { _inRoot?: boolean })?._inRoot
      },
    } as unknown as HTMLElement

    const traversed: string[] = []
    const nav: NavigationLike = {
      currentEntry: { key: 'k1', index: 1 },
      entries: () => {
        counts.entries++
        return [
          { key: 'k0', index: 0, url: 'https://olcan.com/', sameDocument: true },
          { key: 'k1', index: 1, url: 'https://olcan.com/#cur', sameDocument: true },
          { key: 'k2', index: 2, url: 'https://olcan.com/#fwd', sameDocument: true },
        ]
      },
      traverseTo: (key: string) => {
        traversed.push(key)
        return { committed: Promise.resolve(), finished: Promise.resolve() }
      },
    }

    const doc = Object.assign(new DiagFakeTarget(), { visibilityState: 'visible', body, documentElement: de, activeElement: null })
    const win = Object.assign(new DiagFakeTarget(), {
      location: { origin: 'https://olcan.com' },
      navigation: nav,
      getSelection: () => ({ isCollapsed: true }),
      getComputedStyle: () => {
        counts.style++
        return { overflowX: 'visible' }
      },
      setTimeout: () => 1,
      clearTimeout: () => {},
    })
    let winIW = 390
    Object.defineProperties(win, {
      innerWidth: { get: () => { counts.innerWidth++; return winIW } },
      visualViewport: { get: () => { counts.vvProp++; return vvBase } },
      scrollX: { get: () => { counts.scrollGetters++; return 0 } },
      scrollY: { get: () => { counts.scrollGetters++; return 0 } },
    })

    const cueShows: SwipeCueShow[] = []
    const ctrl = createShellSwipeController({
      win: win as unknown as Window,
      doc: doc as unknown as Document,
      getContentRoot: () => { counts.getContentRoot++; return root },
      getRouteRefusal: () => { counts.route++; return null },
      getEntryToken: () => { counts.token++; return 'tok1' },
      now: () => clock,
      cue: { show: c => { cueShows.push(c); return true }, update: () => {}, cancel: () => true, hide: () => {} },
    })
    const mk = (id: number, x: number, y: number, target: HTMLElement = prose) => ({ identifier: id, clientX: x, clientY: y, target })

    // 1. Ordinary central starts (x = 180, 25, 350, 400): rejected by innerWidth alone with ZERO visualViewport/walk/style/snapshot/route/entries reads
    for (const x0 of [180, 25, 350, 400]) {
      resetCounts()
      const s0 = mk(1, x0, 200)
      win.emit('touchstart', { isTrusted: true, timeStamp: clock, touches: [s0], changedTouches: [s0] })
      expect(zeroCounts(), `central start x=${x0}`).toEqual({
        innerWidth: 1, vvProp: 0, vvWidth: 0, vvScale: 0, vvOffsetLeft: 0, vvOffsetTop: 0,
        scrollGetters: 0, getContentRoot: 0, rootContains: 0, closest: 0, style: 0, elDim: 0,
        route: 0, token: 0, entries: 0,
      })
      resetCounts()
      for (const dy of [10, 40, 80, 120]) {
        clock += 20
        win.emit('touchmove', { isTrusted: true, timeStamp: clock, touches: [mk(1, x0, 200 + dy)] })
      }
      clock += 20
      win.emit('touchend', { isTrusted: true, timeStamp: clock, touches: [], changedTouches: [mk(1, x0, 320)] })
      expect(zeroCounts(), `central moves + lift x=${x0}`).toEqual({
        innerWidth: 0, vvProp: 0, vvWidth: 0, vvScale: 0, vvOffsetLeft: 0, vvOffsetTop: 0,
        scrollGetters: 0, getContentRoot: 0, rootContains: 0, closest: 0, style: 0, elDim: 0,
        route: 0, token: 0, entries: 0,
      })
    }

    // 1b. Negative x (-5): rejected before even innerWidth
    resetCounts()
    const neg = mk(1, -5, 200)
    win.emit('touchstart', { isTrusted: true, timeStamp: clock, touches: [neg], changedTouches: [neg] })
    win.emit('touchend', { isTrusted: true, timeStamp: clock + 10, touches: [], changedTouches: [neg] })
    expect(zeroCounts(), 'negative x does zero reads').toEqual({
      innerWidth: 0, vvProp: 0, vvWidth: 0, vvScale: 0, vvOffsetLeft: 0, vvOffsetTop: 0,
      scrollGetters: 0, getContentRoot: 0, rootContains: 0, closest: 0, style: 0, elDim: 0,
      route: 0, token: 0, entries: 0,
    })

    // 2. Plausible right-edge miss (x = 365, 1 px outside 366): checks vv once, then ZERO walk/style/snapshot/route/entries
    resetCounts()
    const miss = mk(2, 365, 200)
    win.emit('touchstart', { isTrusted: true, timeStamp: clock, touches: [miss], changedTouches: [miss] })
    win.emit('touchend', { isTrusted: true, timeStamp: clock + 10, touches: [], changedTouches: [miss] })
    expect(zeroCounts(), 'plausible right-edge miss stops before target/route/snapshot').toEqual({
      innerWidth: 1, vvProp: 1, vvWidth: 1, vvScale: 1, vvOffsetLeft: 1, vvOffsetTop: 1,
      scrollGetters: 0, getContentRoot: 0, rootContains: 0, closest: 0, style: 0, elDim: 0,
      route: 0, token: 0, entries: 0,
    })

    // 3. Edge tap on a button at x = 12: stops at closest(), ZERO style/elDim/route/snapshot/entries
    resetCounts()
    const btnStart = mk(3, 12, 200, btn)
    win.emit('touchstart', { isTrusted: true, timeStamp: clock, touches: [btnStart], changedTouches: [btnStart] })
    win.emit('touchend', { isTrusted: true, timeStamp: clock + 20, touches: [], changedTouches: [btnStart] })
    expect({ style: counts.style, elDim: counts.elDim, route: counts.route, scrollGetters: counts.scrollGetters, token: counts.token, entries: counts.entries }, 'edge tap on button skips style/route/snapshots').toEqual({
      style: 0, elDim: 0, route: 0, scrollGetters: 0, token: 0, entries: 0,
    })

    // 4. Full valid left-edge single swipe: single viewport read at down (reused for snapshot), ZERO layout/route/snapshot reads on all moves, counts read ONCE at reveal
    resetCounts()
    const e0 = mk(4, 12, 200, prose)
    win.emit('touchstart', { isTrusted: true, timeStamp: clock, touches: [e0], changedTouches: [e0] })
    expect({ innerWidth: counts.innerWidth, vvProp: counts.vvProp, vvWidth: counts.vvWidth, vvScale: counts.vvScale, vvOffsetLeft: counts.vvOffsetLeft, vvOffsetTop: counts.vvOffsetTop, route: counts.route, token: counts.token, entries: counts.entries }, 'edge start reads viewport once and skips entries').toEqual({
      innerWidth: 1, vvProp: 1, vvWidth: 1, vvScale: 1, vvOffsetLeft: 1, vvOffsetTop: 1, route: 1, token: 1, entries: 0,
    })

    resetCounts()
    clock += 20; win.emit('touchmove', { isTrusted: true, timeStamp: clock, touches: [mk(4, 22, 200, prose)] }) // pre-reveal (+10)
    expect(zeroCounts(), 'pre-reveal edge move does zero reads').toEqual({
      innerWidth: 0, vvProp: 0, vvWidth: 0, vvScale: 0, vvOffsetLeft: 0, vvOffsetTop: 0,
      scrollGetters: 0, getContentRoot: 0, rootContains: 0, closest: 0, style: 0, elDim: 0,
      route: 0, token: 0, entries: 0,
    })

    clock += 20; win.emit('touchmove', { isTrusted: true, timeStamp: clock, touches: [mk(4, 34, 200, prose)] }) // reveal (+22)
    expect(zeroCounts(), 'reveal edge move reads nav.entries once and nothing else').toEqual({
      innerWidth: 0, vvProp: 0, vvWidth: 0, vvScale: 0, vvOffsetLeft: 0, vvOffsetTop: 0,
      scrollGetters: 0, getContentRoot: 0, rootContains: 0, closest: 0, style: 0, elDim: 0,
      route: 0, token: 0, entries: 1,
    })

    resetCounts()
    for (const dx of [40, 60, 80]) {
      clock += 20
      win.emit('touchmove', { isTrusted: true, timeStamp: clock, touches: [mk(4, 12 + dx, 200, prose)] })
    }
    expect(zeroCounts(), 'post-reveal edge moves do zero reads including zero entries').toEqual({
      innerWidth: 0, vvProp: 0, vvWidth: 0, vvScale: 0, vvOffsetLeft: 0, vvOffsetTop: 0,
      scrollGetters: 0, getContentRoot: 0, rootContains: 0, closest: 0, style: 0, elDim: 0,
      route: 0, token: 0, entries: 0,
    })

    clock += 20
    win.emit('touchend', { isTrusted: true, timeStamp: clock, touches: [], changedTouches: [mk(4, 92, 200, prose)] })
    await Promise.resolve()
    expect(traversed, 'edge swipe traversed once').toEqual(['k0'])
    expect({ entries: counts.entries, route: counts.route, token: counts.token, style: counts.style, closest: counts.closest }, 'dispatch reads entries/route/token once and zero style/closest').toEqual({
      entries: 1, route: 1, token: 1, style: 0, closest: 0,
    })
    expect(cueShows.length).toBe(1)

    // Keep linter happy about mutable let vars used by getters
    expect([vvW, vvS, vvOL, vvOT, winIW]).toEqual([390, 1, 0, 0, 390])
    ctrl.destroy()
  })
})

test('swipe hold: pair and edge preview timer, clock accuracy (delayed/fractional/zero-delay/promoted/split), both timer/event orders, late move first, frozen progress, and recovery', async () => {
  await withFakeElement(async () => {
    const startMode = (p: ReturnType<typeof makeCuePair>, mode: 'pair' | 'single', ts?: number) => {
      if (mode === 'single') return startEdgeCue(p, 10, 1, ts)
      const s = p.pair(0)
      p.emit('touchstart', s, s, ts)
      return null
    }
    const moveMode = (p: ReturnType<typeof makeCuePair>, mode: 'pair' | 'single', s: EdgeCueHandle | null, dx: number, dy = 0, dt = 0, ts?: number) => {
      if (dt > 0) p.e.advance(dt)
      if (mode === 'single') moveEdgeCue(p, s!, dx, dy, 0, ts)
      else p.emit('touchmove', p.pair(dx, dy), undefined, ts)
    }
    const endMode = async (p: ReturnType<typeof makeCuePair>, mode: 'pair' | 'single', s: EdgeCueHandle | null, dx: number, dy = 0, dt = 0, ts?: number) => {
      if (dt > 0) p.e.advance(dt)
      if (mode === 'single') await endEdgeCue(p, s!, dx, dy, 0, ts)
      else { p.emit('touchend', [], p.pair(dx, dy), ts); await p.e.flush() }
    }
    const recoverMode = async (p: ReturnType<typeof makeCuePair>, mode: 'pair' | 'single') => {
      if (mode === 'single') { const s2 = startEdgeCue(p, 10, 7); moveEdgeCue(p, s2, 30, 0, 20); await endEdgeCue(p, s2, 80, 0, 20) }
      else { p.start(150, 7, 8); p.move(30); p.move(70); await p.end(80) }
    }

    for (const mode of ['pair', 'single'] as const) {
      // A. Stationary hold with updated progress: green at 999 ms, straight to yellow 'too slow' at 1000 ms (0 hides, 1 reveal, frozen progress 0.5),
      //    later moves/lifts during and after yellow cannot navigate/repaint/extend, cleans up at 749/750 ms, next gesture recovers
      {
        let skipMoves = 0
        const p = makeCuePair({ advanceCurrentEntry: true, obs: true })
        if (p.e.observer) (p.e.observer as { onSkipMove?: () => void }).onSkipMove = () => { skipMoves++ }
        const t0 = p.e.getClock()
        const s = startMode(p, mode)
        moveMode(p, mode, s, 30, 0, 120) // progress 0.25
        moveMode(p, mode, s, 40, 0, 180) // updated progress 0.5 at t0 + 300
        const prevTm = p.e.timers[0]
        expect({ visible: p.visible, tone: p.tone, updates: p.updates, timers: p.e.timers.length, at: prevTm.at, hides: p.hides }, `${mode} armed`).toEqual({
          visible: true, tone: 'preview', updates: [0.5], timers: 1, at: t0 + SWIPE.maxMs, hides: 0,
        })
        p.e.resetTokenReads()
        p.e.advance(699) // t0 + 999
        expect({ visible: p.visible, tone: p.tone, cancels: p.cancels.length, hides: p.hides }, `${mode} 999`).toEqual({
          visible: true, tone: 'preview', cancels: 0, hides: 0,
        })
        p.e.advance(1) // t0 + 1000 -> expiry fires directly to yellow with frozen 0.5
        const yTm = p.e.timers.at(-1)!
        expect({ visible: p.visible, tone: p.tone, hides: p.hides, reveals: p.reveals, cancels: p.cancels, prevCleared: prevTm.cleared, yAt: yTm.at }, `${mode} 1000`).toEqual({
          visible: true, tone: 'cancel', hides: 0, reveals: 1, cancels: [{ side: -1, progress: 0.5, text: 'too slow' }], prevCleared: true, yAt: t0 + 1750,
        })
        // Moves during yellow hit rejected fast path; lift during yellow neither navigates, repaints, nor extends
        moveMode(p, mode, s, 80, 0, 100)
        moveMode(p, mode, s, 90, 0, 100)
        if (mode === 'pair') {
          const [a, b] = p.pair(90)
          p.emit('touchend', [b], [a]) // staggered first lift during yellow
          p.e.advance(549)
          expect({ visible: p.visible, tone: p.tone, cancels: p.cancels.length, yCleared: yTm.cleared, skipMoves, tokenReads: p.e.getTokenReads() }, `${mode} 749`).toEqual({
            visible: true, tone: 'cancel', cancels: 1, yCleared: false, skipMoves: 2, tokenReads: 0,
          })
          p.e.advance(1)
          expect(p.visible, `${mode} 750`).toBe(false)
          // Trailing lift AFTER yellow faded does not replay yellow or commit
          p.e.advance(50); p.emit('touchend', [], [b]); await p.e.flush()
          expect({ visible: p.visible, cancels: p.cancels.length, traversed: p.e.traversed, commits: p.commits }, `${mode} post-yellow lift`).toEqual({
            visible: false, cancels: 1, traversed: [], commits: 0,
          })
        } else {
          p.e.advance(549)
          expect({ visible: p.visible, tone: p.tone, cancels: p.cancels.length, yCleared: yTm.cleared, skipMoves, tokenReads: p.e.getTokenReads() }, `${mode} 749`).toEqual({
            visible: true, tone: 'cancel', cancels: 1, yCleared: false, skipMoves: 2, tokenReads: 0,
          })
          p.e.advance(1)
          expect(p.visible, `${mode} 750`).toBe(false)
          await endMode(p, mode, s, 90, 0, 50)
          expect({ visible: p.visible, cancels: p.cancels.length, traversed: p.e.traversed, commits: p.commits }, `${mode} post-yellow lift`).toEqual({
            visible: false, cancels: 1, traversed: [], commits: 0,
          })
        }
        await recoverMode(p, mode)
        expect({ traversed: p.e.traversed, commits: p.commits, visible: p.visible }, `${mode} recovery`).toEqual({
          traversed: ['k0'], commits: 1, visible: false,
        })
        p.e.ctrl.destroy()
      }

      // B. Both orders with delayTimers + fireTimers at 1920 ms for lifts stamped 950, exact 1000, and 1001 ms
      for (const stamp of [950, 1000, 1001] as const) {
        for (const order of ['timer-first', 'event-first'] as const) {
          const p = makeCuePair({ advanceCurrentEntry: true, delayTimers: true })
          const t0 = p.e.getClock()
          const s = startMode(p, mode)
          moveMode(p, mode, s, 30, 0, 120, t0 + 120)
          moveMode(p, mode, s, 40, 0, 180, t0 + 300)
          const prevTm = p.e.timers[0]
          p.e.advance(1620) // clock = t0 + 1920
          if (order === 'timer-first') {
            p.e.fireTimers()
            const yTm = p.e.timers.at(-1)!
            expect({ tone: p.tone, hides: p.hides, cancels: p.cancels, yAt: yTm.at }, `${mode}/${stamp}/timer-first refused`).toEqual({
              tone: 'cancel', hides: 0, cancels: [{ side: -1, progress: 0.5, text: 'too slow' }], yAt: t0 + 1920 + 750,
            })
            await endMode(p, mode, s, 80, 0, 0, t0 + stamp)
            expect({ traversed: p.e.traversed, commits: p.commits, cancels: p.cancels.length, yCleared: yTm.cleared }, `${mode}/${stamp}/timer-first lift loses`).toEqual({
              traversed: [], commits: 0, cancels: 1, yCleared: false,
            })
            p.e.advance(749); p.e.fireTimers(); expect(p.visible, `${mode}/${stamp}/timer-first 749`).toBe(true)
            p.e.advance(1); p.e.fireTimers(); expect(p.visible, `${mode}/${stamp}/timer-first 750`).toBe(false)
          } else {
            await endMode(p, mode, s, 80, 0, 0, t0 + stamp)
            if (stamp <= 1000) {
              expect({ traversed: p.e.traversed, commits: p.commits, visible: p.visible, cancels: p.cancels.length, prevCleared: prevTm.cleared }, `${mode}/${stamp}/event-first wins`).toEqual({
                traversed: ['k0'], commits: 1, visible: false, cancels: 0, prevCleared: true,
              })
              prevTm.fn(); p.e.fireTimers()
              expect({ visible: p.visible, cancels: p.cancels.length }).toEqual({ visible: false, cancels: 0 })
            } else {
              const yTm = p.e.timers.at(-1)!
              expect({ tone: p.tone, hides: p.hides, cancels: p.cancels, traversed: p.e.traversed, prevCleared: prevTm.cleared, yAt: yTm.at }, `${mode}/1001/event-first cancels`).toEqual({
                tone: 'cancel', hides: 0, cancels: [{ side: -1, progress: 0.5, text: 'too slow' }], traversed: [], prevCleared: true, yAt: t0 + 1920 + 750,
              })
              prevTm.fn()
              p.e.advance(749); p.e.fireTimers(); expect(p.visible, `${mode}/1001/event-first 749`).toBe(true)
              p.e.advance(1); p.e.fireTimers(); expect(p.visible, `${mode}/1001/event-first 750`).toBe(false)
            }
          }
          p.e.ctrl.destroy()
        }
      }

      // C. Late move processed first (delayTimers): rejects with max_ms and cancels immediately (no intervening hide),
      //    clears preview timer, skips further moves, trailing lift leaves yellow on its 749/750 ms deadline from 1020, recovers
      {
        let skipMoves = 0
        const p = makeCuePair({ advanceCurrentEntry: true, delayTimers: true, obs: true })
        if (p.e.observer) (p.e.observer as { onSkipMove?: () => void }).onSkipMove = () => { skipMoves++ }
        const t0 = p.e.getClock()
        const s = startMode(p, mode)
        moveMode(p, mode, s, 40, 0, 120, t0 + 120) // progress 0.5
        const prevTm = p.e.timers[0]
        p.e.resetTokenReads()
        moveMode(p, mode, s, 70, 0, 900, t0 + 1020) // late move arrives before timer
        const yTm = p.e.timers.at(-1)!
        expect({ tone: p.tone, hides: p.hides, reveals: p.reveals, cancels: p.cancels, prevCleared: prevTm.cleared, yAt: yTm.at, lines: p.e.lines }, `${mode} late move first`).toEqual({
          tone: 'cancel', hides: 0, reveals: 1, cancels: [{ side: -1, progress: 0.5, text: 'too slow' }], prevCleared: true, yAt: t0 + 1020 + 750, lines: ['max_ms'],
        })
        prevTm.fn()
        moveMode(p, mode, s, 85, 0, 100, t0 + 1120)
        moveMode(p, mode, s, 95, 0, 100, t0 + 1220)
        await endMode(p, mode, s, 95, 0, 100, t0 + 1320)
        expect({ tone: p.tone, cancels: p.cancels.length, yCleared: yTm.cleared, skipMoves, traversed: p.e.traversed, tokenReads: p.e.getTokenReads() }, `${mode} after late move`).toEqual({
          tone: 'cancel', cancels: 1, yCleared: false, skipMoves: 2, traversed: [], tokenReads: 0,
        })
        p.e.advance(449); p.e.fireTimers(); expect(p.visible, `${mode} late move 749`).toBe(true)
        p.e.advance(1); p.e.fireTimers(); expect(p.visible, `${mode} late move 750`).toBe(false)
        await recoverMode(p, mode)
        expect({ traversed: p.e.traversed, commits: p.commits, visible: p.visible }, `${mode} late move recovery`).toEqual({
          traversed: ['k0'], commits: 1, visible: false,
        })
        p.e.ctrl.destroy()
      }

      // D. Clock correction: delayed reveal (start 0, stamp 120, handled 200 -> 800 ms, target 1000), fractional Math.ceil, and zero-delay queued callback
      {
        const p = makeCuePair()
        const t0 = p.e.getClock()
        const s = startMode(p, mode, t0)
        moveMode(p, mode, s, 30, 0, 200, t0 + 120) // handled at t0 + 200 -> delay 800, targets t0 + 1000 (not 1080)
        expect({ at: p.e.timers[0]?.at, ms: p.e.timers[0].at - p.e.getClock() }, `${mode} delayed reveal 800`).toEqual({
          at: t0 + 1000, ms: 800,
        })
        p.e.advance(799); expect(p.tone, `${mode} delayed reveal 999`).toBe('preview')
        p.e.advance(1); expect(p.cancels[0]?.text, `${mode} delayed reveal 1000`).toBe('too slow')
        p.e.ctrl.destroy()
      }
      {
        const p = makeCuePair()
        p.e.advance(0.3)
        const t0 = p.e.getClock() // 10000.3
        const s = startMode(p, mode, t0)
        moveMode(p, mode, s, 30, 0, 119.8, t0 + 119.8) // clock 10120.1 -> rem 880.2 -> ceil 881
        expect(Math.round((p.e.timers[0].at - p.e.getClock()) * 10) / 10, `${mode} fractional ceil`).toBe(881)
        p.e.ctrl.destroy()
      }
      for (const order of ['event-first', 'timer-first'] as const) {
        const p = makeCuePair({ advanceCurrentEntry: true, delayTimers: true })
        const t0 = p.e.getClock()
        const s = startMode(p, mode, t0)
        moveMode(p, mode, s, 30, 0, 1200, t0 + 120) // reveal handled past 1000 -> queues 0-ms timer
        expect({ visible: p.visible, tone: p.tone, timers: p.e.timers.length, delay: p.e.timers[0].at - p.e.getClock() }, `${mode} zero-delay ${order}`).toEqual({
          visible: true, tone: 'preview', timers: 1, delay: 0,
        })
        if (order === 'event-first') {
          await endMode(p, mode, s, 80, 0, 0, t0 + 950)
          expect({ traversed: p.e.traversed, cancels: p.cancels.length, cleared: p.e.timers[0].cleared }).toEqual({
            traversed: ['k0'], cancels: 0, cleared: true,
          })
        } else {
          p.e.fireTimers()
          expect({ tone: p.tone, hides: p.hides, cancels: p.cancels }).toEqual({
            tone: 'cancel', hides: 0, cancels: [{ side: -1, progress: 0.25, text: 'too slow' }],
          })
          p.e.advance(749); p.e.fireTimers(); expect(p.visible).toBe(true)
          p.e.advance(1); p.e.fireTimers(); expect(p.visible).toBe(false)
        }
        p.e.ctrl.destroy()
      }
    }

    // E. Pair start-time sources: promoted pair uses second-down time; split pair uses common stamp
    {
      const p = makeCuePair()
      const t0 = p.e.getClock()
      const a0 = p.e.mkTouch(1, 150, 200, p.e.elA), b0 = p.e.mkTouch(2, 150, 260, p.e.elB)
      p.emit('touchstart', [a0], [a0], t0)
      p.e.advance(100) // second finger down at t0 + 100 -> state.startTime = t0 + 100
      p.emit('touchstart', [a0, b0], [b0], t0 + 100)
      p.e.advance(120); p.emitMove(30) // clock t0 + 220 -> delay 880 -> target t0 + 1100
      expect({ at: p.e.timers[0].at, ms: p.e.timers[0].at - p.e.getClock() }, 'promoted pair targets second-down + 1000').toEqual({
        at: t0 + 1100, ms: 880,
      })
      p.e.advance(879); expect(p.tone).toBe('preview')
      p.e.advance(1); expect(p.cancels[0]?.text).toBe('too slow')
      p.e.ctrl.destroy()
    }
    {
      const p = makeCuePair()
      p.e.advance(50)
      const ts0 = p.e.getClock()
      const [a0, b0] = p.pair(0)
      p.emit('touchstart', [a0, b0], [a0], ts0)
      expect(p.e.timers.length, 'pending split start arms no timer').toBe(0)
      p.emit('touchstart', [a0, b0], [b0], ts0)
      p.e.advance(120); p.emitMove(30)
      expect({ at: p.e.timers[0].at, ms: p.e.timers[0].at - p.e.getClock() }, 'split pair targets common stamp + 1000').toEqual({
        at: ts0 + 1000, ms: 880,
      })
      p.e.advance(879); expect(p.tone).toBe('preview')
      p.e.advance(1); expect(p.cancels[0]?.text).toBe('too slow')
      p.e.ctrl.destroy()
    }
  })
})

test('swipe hold: normal end hides and disarms before dispatch, split and staggered halves disarm with inert stale timers and finish by event rules, and late lifting move never revives preview', async () => {
  await withFakeElement(async () => {
    // 1. Success hides preview and disarms preview timer BEFORE getEntryToken/traverseTo dispatch in both modes
    for (const mode of ['pair', 'single'] as const) {
      let hideSnapshot: { tokenReads: number; traversed: number; timerCleared: boolean } | null = null
      let pRef: ReturnType<typeof makeCuePair> | null = null
      const p = makeCuePair({
        advanceCurrentEntry: true,
        spy: { onHide: () => { if (pRef) hideSnapshot = { tokenReads: pRef.e.getTokenReads(), traversed: pRef.e.traversed.length, timerCleared: !!pRef.e.timers[0]?.cleared } } },
      })
      pRef = p
      if (mode === 'pair') {
        p.start(150, 1, 2); p.move(40); p.move(75); await p.end(75)
      } else {
        const s = startEdgeCue(p, 10, 1)
        moveEdgeCue(p, s, 40, 0, 20)
        await endEdgeCue(p, s, 80, 0, 20)
      }
      expect(hideSnapshot, `${mode} hide+disarm before dispatch`).toEqual({ tokenReads: 1, traversed: 0, timerCleared: true })
      p.e.timers[0].fn()
      expect({ traversed: p.e.traversed, visible: p.visible, cancels: p.cancels.length }, `${mode} committed + stale inert`).toEqual({
        traversed: ['k0'], visible: false, cancels: 0,
      })
      p.e.ctrl.destroy()
    }

    // 2. First all-up split end half hides and disarms while tracking/active survive; stale timer between halves is inert;
    //    delayed valid mate traverses; late split end received before delayed timeout hides first then refuses by event rules
    {
      const p = makeCuePair({ advanceCurrentEntry: true, delayTimers: true })
      const ts0 = p.e.getClock()
      const [a0, b0] = p.pair(0)
      p.emit('touchstart', [a0, b0], [a0], ts0)
      p.emit('touchstart', [a0, b0], [b0], ts0)
      p.e.advance(120); p.emitMove(70)
      const prevTm = p.e.timers[0]
      const [a1, b1] = p.pair(70)
      p.e.advance(800) // t0 + 920 -> first split end half hides and disarms
      p.emit('touchend', [], [a1], ts0 + 920)
      expect({ visible: p.visible, cleared: prevTm.cleared, cancels: p.cancels.length }, 'split end 1st half disarms').toEqual({
        visible: false, cleared: true, cancels: 0,
      })
      p.e.advance(300) // clock t0 + 1220, invoke stale timer between halves
      prevTm.fn(); p.e.fireTimers()
      expect({ visible: p.visible, cancels: p.cancels.length }, 'stale timer between split halves inert').toEqual({ visible: false, cancels: 0 })
      p.emit('touchend', [], [b1], ts0 + 920) // delayed valid mate
      await p.e.flush()
      expect({ traversed: p.e.traversed, visible: p.visible, cancels: p.cancels.length }, 'delayed valid split mate traverses').toEqual({
        traversed: ['k0'], visible: false, cancels: 0,
      })
      p.e.ctrl.destroy()
    }
    {
      const p = makeCuePair({ delayTimers: true })
      const ts0 = p.e.getClock()
      p.start(150, 1, 2); p.e.advance(120); p.emitMove(70)
      const prevTm = p.e.timers[0]
      p.e.advance(930) // clock ts0 + 1050, timeout delayed -> split end arrives first
      const [a1, b1] = p.pair(70)
      p.emit('touchend', [], [a1], ts0 + 1050)
      expect({ visible: p.visible, cleared: prevTm.cleared, cancels: p.cancels.length }, 'late split end hides first').toEqual({
        visible: false, cleared: true, cancels: 0,
      })
      prevTm.fn()
      p.emit('touchend', [], [b1], ts0 + 1050)
      await p.e.flush()
      const yTm = p.e.timers.at(-1)!
      expect({ tone: p.tone, cancels: p.cancels, traversed: p.e.traversed, yAt: yTm.at }, 'late split mate -> too slow').toEqual({
        tone: 'cancel', cancels: [{ side: -1, progress: 1, text: 'too slow' }], traversed: [], yAt: ts0 + 1050 + 750,
      })
      p.e.advance(749); p.e.fireTimers(); expect(p.visible).toBe(true)
      p.e.advance(1); p.e.fireTimers(); expect(p.visible).toBe(false)
      p.e.ctrl.destroy()
    }
    // Missing/mismatched split end halves and missing/mismatched/blur split start halves leave existing yellow alone
    for (const kind of ['missing', 'mismatched'] as const) {
      const p = makeCuePair()
      p.start(150, 1, 2); p.move(70)
      const prevTm = p.e.timers[0]
      const [a1, b1] = p.pair(70), ts1 = p.e.getClock() + 10
      p.e.advance(10); p.emit('touchend', [], [a1], ts1)
      expect({ visible: p.visible, cleared: prevTm.cleared }, `${kind} split end hides+disarms`).toEqual({ visible: false, cleared: true })
      if (kind === 'missing') { p.e.advance(10); p.emit('touchmove', []) }
      else { p.e.advance(1); p.emit('touchend', [], [b1], ts1 + 1) }
      expect({ tone: p.tone, cancels: p.cancels, traversed: p.e.traversed }, `${kind} split end`).toEqual({
        tone: 'cancel', cancels: [{ side: -1, progress: 1, text: 'interrupted' }], traversed: [],
      })
      p.e.advance(749); expect(p.visible).toBe(true)
      p.e.advance(1); expect(p.visible).toBe(false)
      p.e.ctrl.destroy()
    }
    for (const kind of ['missing', 'mismatched', 'blur'] as const) {
      const p = makeCuePair()
      p.start(150, 1, 2); p.move(35); await p.end(35)
      const yTimer = p.e.timers.at(-1)!
      p.e.advance(100)
      const ts = p.e.getClock(), [a0, b0] = [p.e.mkTouch(3, 150, 200, p.e.elA), p.e.mkTouch(4, 150, 260, p.e.elB)]
      p.emit('touchstart', [a0, b0], [a0], ts)
      if (kind === 'missing') { p.e.advance(10); p.emit('touchend', [], [a0]) }
      else if (kind === 'mismatched') { p.e.advance(1); p.emit('touchstart', [a0, b0], [b0], ts + 1) }
      else { p.e.win.emit('blur') }
      expect({ tone: p.tone, cleared: yTimer.cleared, cancels: p.cancels.length }, `split start ${kind}`).toEqual({
        tone: 'cancel', cleared: false, cancels: 1,
      })
      p.e.ctrl.destroy()
    }
    // Silent cleanup on buffered split end (pagehide/hidden/destroy; visible interrupts covered in glossary 3338-3343)
    for (const [label, fire] of [
      ['pagehide', (e: ReturnType<typeof makeDiagEnv>) => e.win.emit('pagehide')],
      ['hidden', (e: ReturnType<typeof makeDiagEnv>) => { e.doc.visibilityState = 'hidden'; e.doc.emit('visibilitychange') }],
      ['destroy', (e: ReturnType<typeof makeDiagEnv>) => e.ctrl.destroy()],
    ] as const) {
      const p = makeCuePair()
      p.start(150, 1, 2); p.move(70)
      const [a1] = p.pair(70); p.e.advance(10); p.emit('touchend', [], [a1])
      expect({ visible: p.visible, cleared: p.e.timers[0].cleared }).toEqual({ visible: false, cleared: true })
      fire(p.e)
      expect({ visible: p.visible, cancels: p.cancels }, `split end ${label}`).toEqual({ visible: false, cancels: [] })
      p.e.ctrl.destroy()
    }

    // 3. Valid staggered first lift disarms; stale timer inert; delayed valid second lift traverses; late move in lifting refuses once immediately
    {
      const p = makeCuePair({ advanceCurrentEntry: true, delayTimers: true })
      const t0 = p.e.getClock()
      p.start(150, 1, 2); p.e.advance(100); p.emitMove(70)
      const prevTm = p.e.timers[0]
      const [a, b] = p.pair(70)
      p.e.advance(850) // 950 ms -> valid staggered first lift enters lifting, hides and disarms
      p.emit('touchend', [b], [a], t0 + 950)
      expect({ visible: p.visible, cleared: prevTm.cleared, cancels: p.cancels.length }, 'staggered 1st lift disarms').toEqual({
        visible: false, cleared: true, cancels: 0,
      })
      p.e.advance(300) // clock t0 + 1250
      prevTm.fn(); p.e.fireTimers()
      expect({ visible: p.visible, cancels: p.cancels.length }, 'stale timer during lifting inert').toEqual({ visible: false, cancels: 0 })
      p.emit('touchend', [], [b], t0 + 990) // delayed valid 2nd lift (<= 1000 and within staggerMs)
      await p.e.flush()
      expect({ traversed: p.e.traversed, visible: p.visible, cancels: p.cancels.length }).toEqual({
        traversed: ['k0'], visible: false, cancels: 0,
      })
      p.e.ctrl.destroy()
    }
    {
      const p = makeCuePair()
      p.start(150, 1, 2); p.e.advance(100); p.emitMove(70)
      const [a, b] = p.pair(70)
      p.e.advance(850) // 950 ms -> lifting hides and disarms
      p.emit('touchend', [b], [a])
      expect({ visible: p.visible, cancels: p.cancels.length, shows: p.shows.length, prevCleared: p.e.timers[0].cleared }, 'lifting hid preview').toEqual({
        visible: false, cancels: 0, shows: 1, prevCleared: true,
      })
      p.e.advance(60) // 1010 ms -> late move in lifting
      p.emit('touchmove', [b])
      const tCan = p.e.timers.at(-1)!
      expect({ shows: p.shows.length, updates: p.updates, tone: p.tone, cancels: p.cancels, timers: p.e.timers.length }, 'late lifting move never revives preview').toEqual({
        shows: 1, updates: [], tone: 'cancel', cancels: [{ side: -1, progress: 1, text: 'too slow' }], timers: 2,
      })
      p.e.advance(100)
      p.emit('touchend', [], [b])
      expect({ tone: p.tone, cancels: p.cancels.length, cleared: tCan.cleared }, 'trailing lift leaves lifting yellow').toEqual({
        tone: 'cancel', cancels: 1, cleared: false,
      })
      p.e.advance(649); expect(p.visible).toBe(true)
      p.e.advance(1); expect(p.visible).toBe(false)
      p.e.ctrl.destroy()
    }
  })
})

test('swipe hold: interruption priority before vs after expiry in both modes, selection latch, compositionend, and post-issue silent outcomes', async () => {
  await withFakeElement(async () => {
    const setupPreview = (p: ReturnType<typeof makeCuePair>, mode: 'pair' | 'single') => {
      const t0 = p.e.getClock()
      if (mode === 'pair') { p.start(150, 1, 2); p.e.advance(120); p.emitMove(30) }
      else { const s = startEdgeCue(p, 10, 1); moveEdgeCue(p, s, 30, 0, 120) }
      expect({ visible: p.visible, tone: p.tone, timers: p.e.timers.length, at: p.e.timers[0]?.at }, `${mode} preview premise`).toEqual({
        visible: true, tone: 'preview', timers: 1, at: t0 + SWIPE.maxMs,
      })
      return { t0, prevTm: p.e.timers[0] }
    }

    const interrupts: Array<['pair' | 'single', string, string, (p: ReturnType<typeof makeCuePair>, ts?: number) => void]> = [
      ['single', 'extra 2nd contact', 'extra touch', (p, ts) => {
        const f1 = p.e.mkTouch(1, 40, 200, p.e.elA), f2 = p.e.mkTouch(2, 40, 260, p.e.elB)
        p.emit('touchstart', [f1, f2], [f2], ts)
      }],
      ['single', 'third contact', 'third finger', (p, ts) => {
        const f1 = p.e.mkTouch(1, 40, 200, p.e.elA), f2 = p.e.mkTouch(2, 40, 260, p.e.elB), f3 = p.e.mkTouch(3, 40, 320, p.e.elA)
        p.emit('touchstart', [f1, f2, f3], [f3], ts)
      }],
      ['pair', 'third contact', 'third finger', (p, ts) => {
        const [a, b] = p.pair(30), c = p.e.mkTouch(3, 180, 320, p.e.elA)
        p.emit('touchstart', [a, b, c], [c], ts)
      }],
      ['pair', 'malformed touchstart', 'extra touch', (p, ts) => {
        const [a] = p.pair(30)
        p.emit('touchstart', [a], [], ts)
      }],
      ['pair', 'bad_time on lift', 'interrupted', p => p.emit('touchend', [], p.pair(30), Number.NaN)],
      ['single', 'bad_time on lift', 'interrupted', p => p.emit('touchend', [], [p.e.mkTouch(1, 40, 200, p.e.elA)], Number.NaN)],
      ['pair', 'touchcancel', 'interrupted', p => p.e.win.emit('touchcancel', { isTrusted: true, touches: [] })],
      ['single', 'touchcancel', 'interrupted', p => p.e.win.emit('touchcancel', { isTrusted: true, touches: [] })],
      ['pair', 'scroll', 'page moved', (p, ts) => p.e.win.emit('scroll', { timeStamp: ts ?? p.e.getClock() })],
      ['single', 'scroll', 'page moved', (p, ts) => p.e.win.emit('scroll', { timeStamp: ts ?? p.e.getClock() })],
      ['pair', 'vp_scroll', 'page moved', (p, ts) => p.e.vv.emit('scroll', { timeStamp: ts ?? p.e.getClock() })],
      ['single', 'vp_resize', 'page moved', (p, ts) => p.e.vv.emit('resize', { timeStamp: ts ?? p.e.getClock() })],
      ['pair', 'blur', 'interrupted', p => p.e.win.emit('blur')],
      ['single', 'blur', 'interrupted', p => p.e.win.emit('blur')],
      ['pair', 'popstate', 'page changed', p => p.e.win.emit('popstate')],
      ['single', 'popstate', 'page changed', p => p.e.win.emit('popstate')],
      ['pair', 'compositionstart', 'not ready', p => p.e.win.emit('compositionstart')],
      ['single', 'compositionstart', 'not ready', p => p.e.win.emit('compositionstart')],
    ]

    for (const [mode, label, text, fire] of interrupts) {
      // Before expiry: interruption wins, disarms preview timer, stale timer inert, trailing lift leaves yellow alone
      {
        const p = makeCuePair()
        const { prevTm } = setupPreview(p, mode)
        p.e.advance(380) // 500 ms < 1000 ms
        fire(p)
        const yTm = p.e.timers.at(-1)!
        expect({ tone: p.tone, prevCleared: prevTm.cleared, cancels: p.cancels, traversed: p.e.traversed }, `${mode}/${label} before expiry`).toEqual({
          tone: 'cancel', prevCleared: true, cancels: [{ side: -1, progress: 0.25, text }], traversed: [],
        })
        prevTm.fn()
        p.e.advance(200)
        if (mode === 'pair') await p.emitEnd(50)
        else { p.emit('touchend', [], [p.e.mkTouch(1, 60, 200, p.e.elA)]); await p.e.flush() }
        expect({ cancels: p.cancels.length, text: p.cancels[0].text, yCleared: yTm.cleared }, `${mode}/${label} trailing`).toEqual({
          cancels: 1, text, yCleared: false,
        })
        p.e.advance(549); expect(p.visible, `${mode}/${label} 749`).toBe(true)
        p.e.advance(1); expect(p.visible, `${mode}/${label} 750`).toBe(false)
        p.e.ctrl.destroy()
      }

      // After expiry: 'too slow' wins and interruption cannot replace, repaint, or extend it even if queued with an earlier stamp
      {
        const p = makeCuePair()
        const { t0 } = setupPreview(p, mode)
        p.e.advance(880) // 1000 ms -> 'too slow'
        const yTm = p.e.timers.at(-1)!
        expect({ tone: p.tone, text: p.cancels[0]?.text, n: p.cancels.length }).toEqual({ tone: 'cancel', text: 'too slow', n: 1 })
        p.e.advance(200) // 1200 ms, event stamped earlier (t0 + 900)
        fire(p, t0 + 900)
        expect({ tone: p.tone, cancels: p.cancels.length, text: p.cancels[0].text, yCleared: yTm.cleared }, `${mode}/${label} after expiry`).toEqual({
          tone: 'cancel', cancels: 1, text: 'too slow', yCleared: false,
        })
        p.e.advance(549); expect(p.visible, `${mode}/${label} after expiry 749`).toBe(true)
        p.e.advance(1); expect(p.visible, `${mode}/${label} after expiry 750`).toBe(false)
        p.e.ctrl.destroy()
      }
    }

    // Target mismatch on live single (move and lift) before expiry -> 'interrupted' and disarms preview timer
    for (const where of ['move', 'end'] as const) {
      const p = makeCuePair()
      const s = startEdgeCue(p, 10, 1)
      moveEdgeCue(p, s, 35, 0, 30)
      const prevTm = p.e.timers[0]
      p.e.advance(30)
      if (where === 'move') p.emit('touchmove', [p.e.mkTouch(1, 70, 200, p.e.elB)])
      else p.emit('touchend', [], [p.e.mkTouch(1, 80, 200, p.e.elB)])
      expect({ tone: p.tone, prevCleared: prevTm.cleared, cancels: p.cancels }, `single target mismatch on ${where}`).toEqual({
        tone: 'cancel', prevCleared: true, cancels: [{ side: -1, progress: 0.375, text: 'interrupted' }],
      })
      p.e.advance(750); expect(p.visible).toBe(false)
      p.e.ctrl.destroy()
    }

    // Selection stays a silent latch while held; expiry still wins with 'too slow'; compositionend leaves preview and yellow alone
    {
      const p = makeCuePair()
      setupPreview(p, 'single')
      p.e.setSelCollapsed(false); p.e.doc.emit('selectionchange'); p.e.setSelCollapsed(true)
      p.e.win.emit('compositionend')
      expect({ visible: p.visible, tone: p.tone, cancels: p.cancels.length }, 'sel latch + compend leave preview up').toEqual({
        visible: true, tone: 'preview', cancels: 0,
      })
      p.e.advance(880) // expiry -> 'too slow'
      expect({ tone: p.tone, text: p.cancels[0]?.text }).toEqual({ tone: 'cancel', text: 'too slow' })
      p.e.win.emit('compositionend')
      expect({ visible: p.visible, tone: p.tone }, 'compositionend leaves active yellow alone').toEqual({ visible: true, tone: 'cancel' })
      p.e.advance(750); expect(p.visible).toBe(false)
      p.e.ctrl.destroy()
    }

    // Post-issue outcomes stay silent for single too (with reveal and traversal witnessed)
    for (const outcome of ['ok', 'same', 'reject', 'no-promise'] as const) {
      const p = makeCuePair({ advanceCurrentEntry: true })
      p.e.setTraverseMode(outcome)
      const s = startEdgeCue(p, 10, 1)
      moveEdgeCue(p, s, 35, 0, 20)
      await endEdgeCue(p, s, 80, 0, 20)
      expect({ visible: p.visible, cancels: p.cancels, reveals: p.reveals, traversed: p.e.traversed }, `single post-issue ${outcome}`).toEqual({
        visible: false, cancels: [], reveals: 1, traversed: ['k0'],
      })
      p.e.ctrl.destroy()
    }
  })
})

test('swipe hold: silent cleanup covers Todoer choose (before/after expiry and non-edge contact), pagehide/hidden/destroy (before/after expiry), and lost terminal event expiry and recovery', async () => {
  await withFakeElement(async () => {
    const fakeList = Object.create(Element.prototype) as Record<string, unknown>
    fakeList.matches = (sel: string) => sel === TODO_LIST_SELECTOR
    const otherEl = Object.create(Element.prototype) as Record<string, unknown>
    otherEl.matches = () => false

    // 1. Todoer choose veto: silent before expiry on single (disarms timer), leaves yellow alone after expiry, vetoes pairable non-edge first contact, ignores pairs
    {
      const p = makeCuePair()
      const s = startEdgeCue(p, 10, 1)
      moveEdgeCue(p, s, 30, 0, 120)
      const prevTm = p.e.timers[0]
      p.e.win.emit('choose', { isTrusted: false, target: otherEl })
      expect({ visible: p.visible, tone: p.tone, cleared: prevTm.cleared }, 'unrelated choose ignored').toEqual({ visible: true, tone: 'preview', cleared: false })
      p.e.win.emit('choose', { isTrusted: false, target: fakeList })
      expect({ visible: p.visible, cancels: p.cancels, cleared: prevTm.cleared }, 'choose hides and disarms single preview silently').toEqual({
        visible: false, cancels: [], cleared: true,
      })
      prevTm.fn(); p.e.advance(1000)
      await endEdgeCue(p, s, 60, 0, 0)
      expect({ visible: p.visible, cancels: p.cancels, traversed: p.e.traversed }, 'post-choose expiry and lift stay silent').toEqual({
        visible: false, cancels: [], traversed: [],
      })
      p.e.ctrl.destroy()
    }
    {
      const p = makeCuePair()
      const s = startEdgeCue(p, 10, 1)
      moveEdgeCue(p, s, 30, 0, 120)
      p.e.advance(880) // expiry -> 'too slow'
      const yTm = p.e.timers.at(-1)!
      p.e.advance(100)
      p.e.win.emit('choose', { isTrusted: false, target: fakeList })
      expect({ visible: p.visible, tone: p.tone, text: p.cancels[0]?.text, yCleared: yTm.cleared }, 'choose after expiry leaves yellow alone').toEqual({
        visible: true, tone: 'cancel', text: 'too slow', yCleared: false,
      })
      p.e.advance(649); expect(p.visible).toBe(true)
      p.e.advance(1); expect(p.visible).toBe(false)
      p.e.ctrl.destroy()
    }
    {
      // Pairable non-edge first contact vetoed by choose (cannot promote to pair; leaves existing yellow alone)
      const p = makeCuePair({ advanceCurrentEntry: true })
      p.start(150, 1, 2); p.move(35); await p.end(35) // existing yellow
      const yTm = p.e.timers.at(-1)!
      const c1 = p.e.mkTouch(3, 180, 200, p.e.elA), c2 = p.e.mkTouch(4, 180, 260, p.e.elB)
      p.e.advance(50); p.emit('touchstart', [c1], [c1]) // phase 'one', edge === null
      p.e.win.emit('choose', { isTrusted: false, target: fakeList })
      expect({ visible: p.visible, tone: p.tone, yCleared: yTm.cleared }, 'choose on non-edge contact keeps existing yellow').toEqual({
        visible: true, tone: 'cancel', yCleared: false,
      })
      p.e.advance(20); p.emit('touchstart', [c1, c2], [c2]) // must NOT promote to tracking
      p.e.advance(20); p.emit('touchmove', [p.e.mkTouch(3, 220, 200, p.e.elA), p.e.mkTouch(4, 220, 260, p.e.elB)])
      p.e.advance(20); p.emit('touchend', [], [p.e.mkTouch(3, 260, 200, p.e.elA), p.e.mkTouch(4, 260, 260, p.e.elB)])
      await p.e.flush()
      expect({ shows: p.shows.length, traversed: p.e.traversed }, 'vetoed non-edge contact cannot promote').toEqual({ shows: 1, traversed: [] })
      p.e.ctrl.destroy()
    }
    {
      const p = makeCuePair()
      p.start(150, 1, 2); p.e.advance(120); p.emitMove(30)
      p.e.win.emit('choose', { isTrusted: false, target: fakeList })
      expect({ visible: p.visible, tone: p.tone, cleared: p.e.timers[0].cleared }, 'choose ignores pair preview').toEqual({
        visible: true, tone: 'preview', cleared: false,
      })
      p.e.advance(880)
      expect(p.cancels[0]?.text).toBe('too slow')
      p.e.ctrl.destroy()
    }

    // 2. pagehide, hidden visibilitychange, and destroy force silent cleanup both before expiry (preview) and after expiry (yellow)
    for (const mode of ['pair', 'single'] as const) {
      for (const stage of ['before-expiry', 'after-expiry'] as const) {
        for (const [label, fire] of [
          ['pagehide', (e: ReturnType<typeof makeDiagEnv>) => e.win.emit('pagehide')],
          ['hidden', (e: ReturnType<typeof makeDiagEnv>) => { e.doc.visibilityState = 'hidden'; e.doc.emit('visibilitychange') }],
          ['destroy', (e: ReturnType<typeof makeDiagEnv>) => e.ctrl.destroy()],
        ] as const) {
          const p = makeCuePair()
          if (mode === 'pair') { p.start(150, 1, 2); p.e.advance(120); p.emitMove(30) }
          else { const s = startEdgeCue(p, 10, 1); moveEdgeCue(p, s, 30, 0, 120) }
          if (stage === 'after-expiry') p.e.advance(880)
          const liveTm = p.e.timers.at(-1)!
          fire(p.e)
          expect({ visible: p.visible, cleared: liveTm.cleared, cancels: p.cancels.length }, `${mode}/${stage}/${label}`).toEqual({
            visible: false, cleared: true, cancels: stage === 'after-expiry' ? 1 : 0,
          })
          liveTm.fn()
          expect(p.visible, `${mode}/${stage}/${label} stale inert`).toBe(false)
          p.e.ctrl.destroy()
        }
      }
      // Hidden document state at expiry (without visibilitychange) rejects and hides silently
      const ph = makeCuePair({ advanceCurrentEntry: true })
      const t0 = ph.e.getClock()
      const s = mode === 'single' ? startEdgeCue(ph, 10, 1) : (ph.start(150, 1, 2), null)
      if (mode === 'single') moveEdgeCue(ph, s!, 30, 0, 120)
      else { ph.e.advance(120); ph.emitMove(30) }
      ph.e.doc.visibilityState = 'hidden'
      ph.e.advance(880) // expiry sees hidden doc -> hides silently and rejects
      expect({ visible: ph.visible, cancels: ph.cancels }, `${mode} hidden at expiry`).toEqual({ visible: false, cancels: [] })
      ph.e.doc.visibilityState = 'visible'
      if (mode === 'single') await endEdgeCue(ph, s!, 80, 0, 0, t0 + 950)
      else { ph.emit('touchend', [], ph.pair(80), t0 + 950); await ph.e.flush() }
      expect(ph.e.traversed, `${mode} hidden expiry stays rejected`).toEqual([])
      ph.e.ctrl.destroy()
    }

    // 3. Missing terminal event no longer strands a visible preview: expires at 1000 ms, fades out at 1750 ms, stays rejected on stray non-fresh input, and recovers on fresh starts
    for (const mode of ['pair', 'single'] as const) {
      const setupExpiredLostEnd = (p: ReturnType<typeof makeCuePair>) => {
        if (mode === 'pair') { p.start(150, 1, 2); p.e.advance(120); p.emitMove(30) }
        else { const s = startEdgeCue(p, 10, 1); moveEdgeCue(p, s, 30, 0, 120) }
        p.e.advance(879); expect(p.tone, `${mode} lost end 999`).toBe('preview')
        p.e.advance(1); expect(p.cancels[0]?.text, `${mode} lost end 1000`).toBe('too slow')
        p.e.advance(749); expect(p.visible, `${mode} lost end 1749`).toBe(true)
        p.e.advance(1); expect(p.visible, `${mode} lost end 1750`).toBe(false)
        // Stray non-fresh 2/1 contact cannot revive or navigate while rejected
        const f1 = p.e.mkTouch(1, 180, 200, p.e.elA), f2 = p.e.mkTouch(2, 180, 260, p.e.elB)
        p.emit('touchstart', [f1, f2], [f2])
        expect({ visible: p.visible, shows: p.shows.length, cancels: p.cancels.length }, `${mode} stray 2/1 while rejected`).toEqual({
          visible: false, shows: 1, cancels: 1,
        })
      }
      // 3a. Fresh 1/1 central tap
      {
        const p = makeCuePair()
        setupExpiredLostEnd(p)
        const tap = p.e.mkTouch(5, 180, 200, p.e.elA)
        p.emit('touchstart', [tap], [tap]); p.e.advance(20); p.emit('touchend', [], [tap])
        expect({ visible: p.visible, cancels: p.cancels.length, traversed: p.e.traversed }, `${mode} -> fresh tap`).toEqual({
          visible: false, cancels: 1, traversed: [],
        })
        p.e.ctrl.destroy()
      }
      // 3b. Fresh 1/1 edge swipe
      {
        const p = makeCuePair({ advanceCurrentEntry: true })
        setupExpiredLostEnd(p)
        const s = startEdgeCue(p, 10, 6); moveEdgeCue(p, s, 35, 0, 20); await endEdgeCue(p, s, 80, 0, 20)
        expect({ traversed: p.e.traversed, visible: p.visible, shows: p.shows.length, commits: p.commits }, `${mode} -> fresh edge`).toEqual({
          traversed: ['k0'], visible: false, shows: 2, commits: 1,
        })
        p.e.ctrl.destroy()
      }
      // 3c. Fresh 2/2 simultaneous pair
      {
        const p = makeCuePair({ advanceCurrentEntry: true })
        setupExpiredLostEnd(p)
        p.start(150, 7, 8); p.move(35); p.move(75); await p.end(85)
        expect({ traversed: p.e.traversed, visible: p.visible, commits: p.commits }, `${mode} -> fresh pair`).toEqual({
          traversed: ['k0'], visible: false, commits: 1,
        })
        p.e.ctrl.destroy()
      }
      // 3d. Fresh 1/1 -> 2/1 staggered pair
      {
        const p = makeCuePair({ advanceCurrentEntry: true })
        setupExpiredLostEnd(p)
        const sA = p.e.mkTouch(9, 150, 200, p.e.elA), sB = p.e.mkTouch(10, 150, 260, p.e.elB)
        p.emit('touchstart', [sA], [sA])
        p.e.advance(20); p.emit('touchstart', [sA, sB], [sB])
        p.e.advance(20); p.emit('touchmove', [p.e.mkTouch(9, 190, 200, p.e.elA), p.e.mkTouch(10, 190, 260, p.e.elB)])
        p.e.advance(20); p.emit('touchend', [], [p.e.mkTouch(9, 235, 200, p.e.elA), p.e.mkTouch(10, 235, 260, p.e.elB)])
        await p.e.flush()
        expect({ traversed: p.e.traversed, visible: p.visible, commits: p.commits }, `${mode} -> fresh staggered pair`).toEqual({
          traversed: ['k0'], visible: false, commits: 1,
        })
        p.e.ctrl.destroy()
      }
    }

    // 4. Lost end while rejected with existing yellow: untouched 1/1 tap leaves yellow on its 749/750 ms timer; fresh 2/2 pair admission clears yellow immediately
    {
      const p = makeCuePair()
      p.start(150, 1, 2); p.move(60); p.move(45) // rev -> rejected with yellow, NO touchend delivered
      const yTimer = p.e.timers.at(-1)!
      expect({ tone: p.tone, text: p.cancels[0]?.text }).toEqual({ tone: 'cancel', text: 'went back' })
      p.e.advance(200)
      const tap = p.e.mkTouch(5, 180, 200, p.e.elA)
      p.emit('touchstart', [tap], [tap])
      p.e.advance(20); p.emit('touchend', [], [tap])
      expect({ tone: p.tone, visible: p.visible, cleared: yTimer.cleared }, 'untouched tap after lost-end yellow keeps yellow').toEqual({
        tone: 'cancel', visible: true, cleared: false,
      })
      p.e.advance(529); expect(p.visible).toBe(true)
      p.e.advance(1); expect(p.visible).toBe(false)
      p.e.ctrl.destroy()
    }
    {
      const p = makeCuePair({ advanceCurrentEntry: true })
      p.start(150, 1, 2); p.move(60); p.move(45) // rev -> rejected with yellow, NO touchend delivered
      const yTimer = p.e.timers.at(-1)!
      p.e.advance(200)
      p.start(150, 5, 6)
      expect({ visible: p.visible, cleared: yTimer.cleared }, 'fresh pair admission clears lost-end yellow').toEqual({ visible: false, cleared: true })
      p.move(35); p.move(75); await p.end(85)
      expect(p.e.traversed).toEqual(['k0'])
      p.e.ctrl.destroy()
    }
  })
})

test('swipe hold: faults enforce no timer before reveal, failed update disarms, failed arming preserves navigation, failed cancel/hide/clearTimeout recover, stale cleared callbacks stay inert, and untrusted touches ignored', async () => {
  await withFakeElement(async () => {
    // 1. Pre-reveal max_ms move + lift arms no timer and stays silent in both modes
    for (const mode of ['pair', 'single'] as const) {
      const p = makeCuePair()
      if (mode === 'pair') { p.start(150, 1, 2); p.e.advance(120); p.emitMove(15); p.e.advance(900); p.emitMove(18); await p.emitEnd(18) }
      else { const s = startEdgeCue(p, 10, 1); moveEdgeCue(p, s, 15, 0, 120); moveEdgeCue(p, s, 18, 0, 900); await endEdgeCue(p, s, 18, 0, 100) }
      expect({ shows: p.shows.length, cancels: p.cancels, visible: p.visible, timers: p.e.timers.length }, `${mode} pre-reveal max_ms`).toEqual({
        shows: 0, cancels: [], visible: false, timers: 0,
      })
      p.e.ctrl.destroy()
    }

    // 2. Failed update invalidates cueSide and disarms preview timer so stale callback + late move/lift stay silent
    {
      const p = makeCuePair({ spy: { throwUpdate: true } })
      p.start(150, 1, 2); p.e.advance(50); p.emitMove(30)
      const prevTm = p.e.timers[0]
      p.e.advance(50); p.emitMove(45) // cue.update throws -> invalidates cueSide, hides and clears timer
      expect({ visible: p.visible, cleared: prevTm.cleared }).toEqual({ visible: false, cleared: true })
      prevTm.fn()
      p.e.advance(950); p.emitMove(60)
      await p.emitEnd(60)
      expect({ visible: p.visible, cancels: p.cancels, timers: p.e.timers.length }).toEqual({ visible: false, cancels: [], timers: 1 })
      p.e.ctrl.destroy()
    }

    // 3. Failed cancel on expiry (throwCancel / cancelFalse) hides preview, leaves gesture rejected, and recovers
    for (const mode of ['pair', 'single'] as const) {
      for (const [label, spy] of [['throwCancel', { throwCancel: true }], ['cancelFalse', { cancelFalse: true }]] as const) {
        const p = makeCuePair({ advanceCurrentEntry: true, spy })
        const t0 = p.e.getClock()
        const s = mode === 'single' ? startEdgeCue(p, 10, 1) : (p.start(150, 1, 2), null)
        if (mode === 'single') moveEdgeCue(p, s!, 30, 0, 120)
        else { p.e.advance(120); p.emitMove(30) }
        expect(p.visible, `${mode}/${label} preview shown`).toBe(true)
        p.e.advance(880) // expiry tries cancel -> fails -> hides and leaves rejected
        expect({ visible: p.visible, cancels: p.cancels }, `${mode}/${label} expiry hides`).toEqual({ visible: false, cancels: [] })
        if (mode === 'single') await endEdgeCue(p, s!, 80, 0, 0, t0 + 950)
        else { p.emit('touchend', [], p.pair(80), t0 + 950); await p.e.flush() }
        expect(p.e.traversed, `${mode}/${label} stays rejected`).toEqual([])
        p.start(150, 3, 4); p.move(35); p.move(75); await p.end(85)
        expect(p.e.traversed, `${mode}/${label} recovery`).toEqual(['k0'])
        p.e.ctrl.destroy()
      }
    }

    // 4. Throwing cue.hide and throwing clearTimeout still clear logical state; stale preview and yellow callbacks invoked manually stay inert
    for (const stage of ['preview', 'yellow'] as const) {
      const p = makeCuePair({ advanceCurrentEntry: true, spy: { throwHide: true } })
      p.start(150, 1, 2); p.e.advance(120); p.emitMove(30)
      if (stage === 'yellow') p.e.advance(880)
      p.e.win.emit('pagehide') // hide throws, logical state still cleared
      expect(p.visible).toBe(false)
      p.start(150, 3, 4); p.move(35); p.move(75); await p.end(85)
      expect(p.e.traversed, `recovers after throwing cue.hide in ${stage}`).toEqual(['k0'])
      p.e.ctrl.destroy()
    }
    {
      const p = makeCuePair({ advanceCurrentEntry: true, delayTimers: true })
      p.start(150, 1, 2); p.move(35)
      const staleP = p.e.timers[0]
      await p.end(35)
      const staleY = p.e.timers.at(-1)!
      p.e.setFail({ clear: true })
      // Edge reveal bumps cueRun even when clearTimeout throws; stale preview and yellow callbacks stay inert
      const s = startEdgeCue(p, 10, 5)
      moveEdgeCue(p, s, 35, 0, 120)
      const edgePrev = p.e.timers.at(-1)!
      staleP.fn(); staleY.fn()
      expect({ visible: p.visible, tone: p.tone, cancels: p.cancels.length }, 'stale callbacks inert on new edge preview').toEqual({
        visible: true, tone: 'preview', cancels: 1,
      })
      p.e.win.emit('pagehide') // clearTimeout throws on edgePrev
      p.e.setFail({ clear: false })
      p.start(150, 7, 8); p.move(35)
      edgePrev.fn() // cleared callback after failed clearTimeout must be inert on new pair preview
      expect({ visible: p.visible, tone: p.tone, cancels: p.cancels.length }, 'stale preview after failed clear inert').toEqual({
        visible: true, tone: 'preview', cancels: 1,
      })
      p.move(75); await p.end(85)
      expect(p.e.traversed, 'recovers after throwing clearTimeout').toEqual(['k0'])
      p.e.ctrl.destroy()
    }

    // 5. Untrusted touches ignored before expiry (active preview) and after expiry (active yellow)
    {
      const p = makeCuePair()
      p.start(150, 1, 2); p.e.advance(120); p.emitMove(30)
      const [a, b] = p.pair(30), c = p.e.mkTouch(3, 180, 320, p.e.elA)
      p.e.win.emit('touchstart', { isTrusted: false, timeStamp: p.e.getClock(), touches: [a, b, c], changedTouches: [c] })
      p.e.win.emit('touchmove', { isTrusted: false, timeStamp: p.e.getClock(), touches: [a, b] })
      p.e.win.emit('touchend', { isTrusted: false, timeStamp: p.e.getClock(), touches: [], changedTouches: [a, b] })
      p.e.win.emit('touchcancel', { isTrusted: false, touches: [] })
      expect({ visible: p.visible, tone: p.tone, cancels: p.cancels.length }, 'untrusted events ignored during preview').toEqual({
        visible: true, tone: 'preview', cancels: 0,
      })
      p.e.advance(880) // expiry -> 'too slow'
      expect(p.cancels[0]?.text).toBe('too slow')
      p.e.win.emit('touchstart', { isTrusted: false, timeStamp: p.e.getClock(), touches: [a, b], changedTouches: [a, b] })
      p.e.win.emit('touchend', { isTrusted: false, timeStamp: p.e.getClock(), touches: [], changedTouches: [a, b] })
      expect({ visible: p.visible, tone: p.tone, cancels: p.cancels.length }, 'untrusted events ignored during yellow').toEqual({
        visible: true, tone: 'cancel', cancels: 1,
      })
      p.e.ctrl.destroy()
    }
  })
})

test('swipe hold: post-reveal timer failure on expiry hides cue and leaves gesture rejected', async () => {
  await withFakeElement(async () => {
    for (const mode of ['pair', 'single'] as const) {
      const p = makeCuePair({ advanceCurrentEntry: true })
      const t0 = p.e.getClock()
      const s = mode === 'single' ? startEdgeCue(p, 10, 1) : (p.start(150, 1, 2), null)
      if (mode === 'single') moveEdgeCue(p, s!, 30, 0, 120)
      else { p.e.advance(120); p.emitMove(30) }
      expect({ visible: p.visible, reveals: p.reveals, timers: p.e.timers.length }, `${mode} reveal succeeded`).toEqual({
        visible: true, reveals: 1, timers: 1,
      })
      // Enable timer failure ONLY after reveal -> scheduling yellow cleanup at expiry throws
      p.e.setFail({ timer: true })
      p.e.advance(879); expect(p.visible, `${mode} still preview at 999`).toBe(true)
      p.e.advance(1) // 1000 ms expiry -> yellow timer throws -> hides cue and leaves gesture rejected
      expect({ visible: p.visible, cancels: p.cancels, hides: p.hides }, `${mode} expiry yellow-timer throw hides`).toEqual({
        visible: false, cancels: [], hides: 1,
      })
      // Subsequent qualifying in-budget lift must NOT traverse
      if (mode === 'single') await endEdgeCue(p, s!, 80, 0, 0, t0 + 950)
      else { p.emit('touchend', [], p.pair(80), t0 + 950); await p.e.flush() }
      expect({ traversed: p.e.traversed, commits: p.commits, visible: p.visible, cancels: p.cancels }, `${mode} stays rejected`).toEqual({
        traversed: [], commits: 0, visible: false, cancels: [],
      })
      // Clear timer fault -> next gesture recovers cleanly
      p.e.setFail({ timer: false })
      if (mode === 'single') { const s2 = startEdgeCue(p, 10, 5); moveEdgeCue(p, s2, 30, 0, 20); await endEdgeCue(p, s2, 80, 0, 20) }
      else { p.start(150, 5, 6); p.move(35); p.move(75); await p.end(85) }
      expect({ traversed: p.e.traversed, commits: p.commits, visible: p.visible }, `${mode} recovers`).toEqual({
        traversed: ['k0'], commits: 1, visible: false,
      })
      p.e.ctrl.destroy()
    }
  })
})

test('route refusal kind: passes pair, single, and undefined through admission, promotion, split, release, direct traverse, and late vetoes', async () => {
  await withFakeElement(async () => {
    const startSplitPair = (p: ReturnType<typeof makeCuePair>, x0 = 150) => {
      const t0 = p.e.getClock()
      const a0 = p.e.mkTouch(1, x0, 200, p.e.elA)
      const b0 = p.e.mkTouch(2, x0, 260, p.e.elB)
      p.emit('touchstart', [a0, b0], [a0], t0)
      p.emit('touchstart', [a0, b0], [b0], t0)
      return { x0 }
    }
    const endSplitPair = async (p: ReturnType<typeof makeCuePair>, x0: number, dx: number) => {
      p.e.advance(20)
      const tEnd = p.e.getClock()
      const a1 = p.e.mkTouch(1, x0 + dx, 200, p.e.elA)
      const b1 = p.e.mkTouch(2, x0 + dx, 260, p.e.elB)
      p.emit('touchend', [], [a1], tEnd)
      p.emit('touchend', [], [b1], tEnd)
      await p.e.flush()
    }

    type RouteState = { editing: boolean; composing: boolean; mindboxDraft: boolean }
    const makeModelRoute = (state: RouteState) => (kind?: SwipeKind): RouteSwipeRefusal | null => {
      if (state.composing) return 'route_draft'
      if (!kind && state.editing) return 'route_draft'
      if (state.mindboxDraft) return 'route_draft'
      return null
    }

    // 1. Exact kind sequence across admission, promotion, split, release, and direct command
    type KindRow = {
      name: string
      initial?: Partial<RouteState>
      run: (p: ReturnType<typeof makeCuePair>, state: RouteState) => Promise<void> | void
      kinds: Array<SwipeKind | undefined>
      traversed: string[]
      cancelText?: string | null
      lastLine?: string
    }
    const kindRows: KindRow[] = [
      {
        name: 'simultaneous pair passes pair at admission and dispatch',
        run: async p => {
          p.start(150, 1, 2)
          p.move(35)
          await p.end(80)
        },
        kinds: ['pair', 'pair'],
        traversed: ['k0'],
      },
      {
        name: 'staggered pair lift passes pair at admission and dispatch',
        run: async p => {
          p.start(150, 1, 2)
          p.move(35)
          p.move(80)
          p.e.advance(20)
          const [a, b] = p.pair(80)
          p.emit('touchend', [b], [a])
          p.e.advance(20)
          p.emit('touchend', [], [b])
          await p.e.flush()
        },
        kinds: ['pair', 'pair'],
        traversed: ['k0'],
      },
      {
        name: 'split 2/1 pair start and end pass pair once at admission and once at dispatch',
        run: async p => {
          const { x0 } = startSplitPair(p, 150)
          p.e.advance(20)
          p.emit('touchmove', [p.e.mkTouch(1, x0 + 35, 200, p.e.elA), p.e.mkTouch(2, x0 + 35, 260, p.e.elB)])
          await endSplitPair(p, x0, 80)
        },
        kinds: ['pair', 'pair'],
        traversed: ['k0'],
      },
      {
        name: 'central single promoted by early second finger skips single route check and uses pair',
        run: async p => {
          const a0 = p.e.mkTouch(1, 150, 200, p.e.elA)
          p.emit('touchstart', [a0], [a0])
          p.e.advance(20)
          const b0 = p.e.mkTouch(2, 150, 260, p.e.elB)
          p.emit('touchstart', [a0, b0], [b0])
          p.e.advance(20)
          p.emit('touchmove', [p.e.mkTouch(1, 185, 200, p.e.elA), p.e.mkTouch(2, 185, 260, p.e.elB)])
          p.e.advance(20)
          const a1 = p.e.mkTouch(1, 230, 200, p.e.elA)
          const b1 = p.e.mkTouch(2, 230, 260, p.e.elB)
          p.emit('touchend', [], [a1, b1])
          await p.e.flush()
        },
        kinds: ['pair', 'pair'],
        traversed: ['k0'],
      },
      {
        name: 'edge single passes single at admission and dispatch (left Back)',
        run: async p => {
          const s = startEdgeCue(p, 10, 1)
          moveEdgeCue(p, s, 35)
          await endEdgeCue(p, s, 80)
        },
        kinds: ['single', 'single'],
        traversed: ['k0'],
      },
      {
        name: 'edge single passes single at admission and dispatch (right Forward)',
        run: async p => {
          const s = startEdgeCue(p, 380, 1)
          moveEdgeCue(p, s, -35)
          await endEdgeCue(p, s, -80)
        },
        kinds: ['single', 'single'],
        traversed: ['k2'],
      },
      {
        name: 'admitted edge single promoted by early second finger passes single then pair then pair',
        run: async p => {
          const a0 = p.e.mkTouch(1, 10, 200, p.e.elA)
          p.emit('touchstart', [a0], [a0])
          p.e.advance(20)
          const b0 = p.e.mkTouch(2, 10, 260, p.e.elB)
          p.emit('touchstart', [a0, b0], [b0])
          p.e.advance(20)
          p.emit('touchmove', [p.e.mkTouch(1, 45, 200, p.e.elA), p.e.mkTouch(2, 45, 260, p.e.elB)])
          p.e.advance(20)
          const a1 = p.e.mkTouch(1, 90, 200, p.e.elA)
          const b1 = p.e.mkTouch(2, 90, 260, p.e.elB)
          p.emit('touchend', [], [a1, b1])
          await p.e.flush()
        },
        kinds: ['single', 'pair', 'pair'],
        traversed: ['k0'],
      },
      {
        name: 'direct ctrl.traverse passes undefined and stays conservative when an item editor is open',
        initial: { editing: true },
        run: async p => {
          expect(p.e.ctrl.traverse(-1)).toBe(false)
          await p.e.flush()
        },
        kinds: [undefined],
        traversed: [],
      },
      {
        name: 'direct ctrl.traverse passes undefined and traverses when idle',
        run: async p => {
          expect(p.e.ctrl.traverse(-1)).toBe(true)
          await p.e.flush()
        },
        kinds: [undefined],
        traversed: ['k0'],
      },
      {
        name: 'open item editor admits edge single Back and Forward',
        initial: { editing: true },
        run: async p => {
          const s1 = startEdgeCue(p, 10, 1)
          moveEdgeCue(p, s1, 35)
          await endEdgeCue(p, s1, 80)
          const s2 = startEdgeCue(p, 380, 2)
          moveEdgeCue(p, s2, -35)
          await endEdgeCue(p, s2, -80)
          expect(p.reveals, 'admitted singles reveal cue').toBe(2)
        },
        kinds: ['single', 'single', 'single', 'single'],
        traversed: ['k0', 'k2'],
      },
      {
        name: 'open item editor admits split 2/1 pair start and end',
        initial: { editing: true },
        run: async p => {
          const { x0 } = startSplitPair(p, 150)
          p.e.advance(20)
          p.emit('touchmove', [p.e.mkTouch(1, x0 + 35, 200, p.e.elA), p.e.mkTouch(2, x0 + 35, 260, p.e.elB)])
          await endSplitPair(p, x0, 80)
        },
        kinds: ['pair', 'pair'],
        traversed: ['k0'],
      },
      {
        name: 'open item editor admits simultaneous pair Back and Forward',
        initial: { editing: true },
        run: async p => {
          p.start(150, 1, 2)
          p.move(35)
          await p.end(80)
          p.start(250, 3, 4)
          p.move(-35)
          await p.end(-80)
        },
        kinds: ['pair', 'pair', 'pair', 'pair'],
        traversed: ['k0', 'k2'],
      },
      {
        name: 'open item editor admits edge first finger as single, then early second finger promotes to pair and traverses',
        initial: { editing: true },
        run: async p => {
          const a0 = p.e.mkTouch(1, 10, 200, p.e.elA)
          p.emit('touchstart', [a0], [a0])
          p.e.advance(20)
          const b0 = p.e.mkTouch(2, 10, 260, p.e.elB)
          p.emit('touchstart', [a0, b0], [b0])
          p.e.advance(20)
          p.emit('touchmove', [p.e.mkTouch(1, 45, 200, p.e.elA), p.e.mkTouch(2, 45, 260, p.e.elB)])
          p.e.advance(20)
          const a1 = p.e.mkTouch(1, 90, 200, p.e.elA)
          const b1 = p.e.mkTouch(2, 90, 260, p.e.elB)
          p.emit('touchend', [], [a1, b1])
          await p.e.flush()
        },
        kinds: ['single', 'pair', 'pair'],
        traversed: ['k0'],
      },
      {
        name: 'item editor opening alone during admitted edge single does not veto at release',
        run: async (p, state) => {
          const s = startEdgeCue(p, 10, 1)
          moveEdgeCue(p, s, 35)
          state.editing = true
          await endEdgeCue(p, s, 80)
        },
        kinds: ['single', 'single'],
        traversed: ['k0'],
        cancelText: null,
      },
      {
        name: 'promoted pair ignores late item editor opening before lift because detached kind is pair',
        run: async (p, state) => {
          const a0 = p.e.mkTouch(1, 10, 200, p.e.elA)
          p.emit('touchstart', [a0], [a0])
          p.e.advance(20)
          const b0 = p.e.mkTouch(2, 10, 260, p.e.elB)
          p.emit('touchstart', [a0, b0], [b0])
          p.e.advance(20)
          p.emit('touchmove', [p.e.mkTouch(1, 45, 200, p.e.elA), p.e.mkTouch(2, 45, 260, p.e.elB)])
          state.editing = true
          p.e.advance(20)
          const a1 = p.e.mkTouch(1, 90, 200, p.e.elA)
          const b1 = p.e.mkTouch(2, 90, 260, p.e.elB)
          p.emit('touchend', [], [a1, b1])
          await p.e.flush()
        },
        kinds: ['single', 'pair', 'pair'],
        traversed: ['k0'],
      },
      {
        name: 'late veto: item.composing during pair with open editor vetoes at dispatch with not ready',
        initial: { editing: true },
        run: async (p, state) => {
          p.start(150, 1, 2)
          p.move(35)
          state.composing = true
          await p.end(80)
        },
        kinds: ['pair', 'pair'],
        traversed: [],
        cancelText: 'not ready',
        lastLine: 'route_draft',
      },
      {
        name: 'late veto: MindBox draft during pair with open editor vetoes at dispatch with not ready',
        initial: { editing: true },
        run: async (p, state) => {
          p.start(150, 1, 2)
          p.move(35)
          state.mindboxDraft = true
          await p.end(80)
        },
        kinds: ['pair', 'pair'],
        traversed: [],
        cancelText: 'not ready',
        lastLine: 'route_draft',
      },
      {
        name: 'late veto: compositionstart event during pair with open editor cancels immediately with not ready',
        initial: { editing: true },
        run: async p => {
          p.start(150, 1, 2)
          p.move(35)
          p.e.win.emit('compositionstart')
          await p.end(80)
          p.e.win.emit('compositionend')
        },
        kinds: ['pair'],
        traversed: [],
        cancelText: 'not ready',
        lastLine: 'reset_comp',
      },
      {
        name: 'late veto: item.composing during edge single with open editor vetoes at dispatch with not ready',
        initial: { editing: true },
        run: async (p, state) => {
          const s = startEdgeCue(p, 10, 1)
          moveEdgeCue(p, s, 35)
          state.composing = true
          await endEdgeCue(p, s, 80)
        },
        kinds: ['single', 'single'],
        traversed: [],
        cancelText: 'not ready',
        lastLine: 'route_draft',
      },
      {
        name: 'late veto: MindBox draft during edge single with open editor vetoes at dispatch with not ready',
        initial: { editing: true },
        run: async (p, state) => {
          const s = startEdgeCue(p, 10, 1)
          moveEdgeCue(p, s, 35)
          state.mindboxDraft = true
          await endEdgeCue(p, s, 80)
        },
        kinds: ['single', 'single'],
        traversed: [],
        cancelText: 'not ready',
        lastLine: 'route_draft',
      },
      {
        name: 'late veto: compositionstart event during edge single with open editor cancels immediately with not ready',
        initial: { editing: true },
        run: async p => {
          const s = startEdgeCue(p, 10, 1)
          moveEdgeCue(p, s, 35)
          p.e.win.emit('compositionstart')
          await endEdgeCue(p, s, 80)
          p.e.win.emit('compositionend')
        },
        kinds: ['single'],
        traversed: [],
        cancelText: 'not ready',
        lastLine: 'reset_comp',
      },
    ]

    for (const row of kindRows) {
      const state: RouteState = {
        editing: row.initial?.editing ?? false,
        composing: row.initial?.composing ?? false,
        mindboxDraft: row.initial?.mindboxDraft ?? false,
      }
      const p = makeCuePair({
        obs: true,
        getRouteRefusal: makeModelRoute(state),
      })
      await row.run(p, state)
      expect(p.e.getRouteRefusalKinds(), `${row.name}: kinds`).toEqual(row.kinds)
      expect(p.e.traversed, `${row.name}: traversed`).toEqual(row.traversed)
      if (row.cancelText !== undefined) {
        expect(p.cancels.at(-1)?.text ?? null, `${row.name}: cancel text`).toBe(row.cancelText)
      }
      if (row.lastLine !== undefined) {
        expect(p.e.lines.at(-1), `${row.name}: observer reason`).toBe(row.lastLine)
      }
      p.e.ctrl.destroy()
    }

    // 2. Focused item editor textarea: collapsed caret succeeds with zero blur calls; selection vetoes at start and dispatch
    {
      const state: RouteState = { editing: true, composing: false, mindboxDraft: false }
      const p = makeCuePair({ obs: true, getRouteRefusal: makeModelRoute(state) })
      let blurCalls = 0
      const itemTextarea = {
        tagName: 'TEXTAREA',
        selectionStart: 4,
        selectionEnd: 4,
        blur: () => {
          blurCalls++
        },
      }
      ;(p.e.doc as unknown as { activeElement: unknown }).activeElement = itemTextarea
      p.start(150, 1, 2)
      p.move(35)
      await p.end(80)
      expect(p.e.traversed, 'focused item textarea with collapsed caret traverses on pair').toEqual(['k0'])
      expect(blurCalls, 'recognizer never blurs focused item textarea').toBe(0)

      itemTextarea.selectionStart = 1
      itemTextarea.selectionEnd = 4
      p.start(150, 3, 4)
      p.move(35)
      await p.end(80)
      expect(p.e.traversed, 'focused item textarea with non-collapsed selection blocked at admission').toEqual(['k0'])

      itemTextarea.selectionStart = 4
      itemTextarea.selectionEnd = 4
      p.start(150, 5, 6)
      p.move(35)
      itemTextarea.selectionStart = 0
      itemTextarea.selectionEnd = 3
      await p.end(80)
      expect(p.e.traversed, 'focused item textarea selection at dispatch blocked').toEqual(['k0'])
      expect(p.cancels.at(-1)?.text, 'selection at dispatch cancels with not ready').toBe('not ready')

      itemTextarea.selectionStart = 4
      itemTextarea.selectionEnd = 4
      const sBack = startEdgeCue(p, 10, 7)
      moveEdgeCue(p, sBack, 35)
      await endEdgeCue(p, sBack, 80)
      const sFwd = startEdgeCue(p, 380, 8)
      moveEdgeCue(p, sFwd, -35)
      await endEdgeCue(p, sFwd, -80)
      expect(p.e.traversed, 'focused item textarea with collapsed caret traverses on edge single').toEqual(['k0', 'k0', 'k2'])
      expect(blurCalls, 'edge single never blurs focused item textarea').toBe(0)

      itemTextarea.selectionStart = 1
      itemTextarea.selectionEnd = 4
      const revealsBeforeDown = p.reveals
      const cancelsBeforeDown = p.cancels.length
      const sBlockedDown = startEdgeCue(p, 10, 9)
      moveEdgeCue(p, sBlockedDown, 35)
      await endEdgeCue(p, sBlockedDown, 80)
      expect(p.e.traversed, 'focused item textarea range blocks edge single at admission').toEqual(['k0', 'k0', 'k2'])
      expect(p.reveals, 'admission selection refusal reveals no cue').toBe(revealsBeforeDown)
      expect(p.cancels.length, 'admission selection refusal stays silent').toBe(cancelsBeforeDown)

      itemTextarea.selectionStart = 4
      itemTextarea.selectionEnd = 4
      const cancelsBeforeDisp = p.cancels.length
      const sBlockedDisp = startEdgeCue(p, 10, 10)
      moveEdgeCue(p, sBlockedDisp, 35)
      itemTextarea.selectionStart = 0
      itemTextarea.selectionEnd = 3
      await endEdgeCue(p, sBlockedDisp, 80)
      expect(p.e.traversed, 'focused item textarea range at dispatch blocks edge single').toEqual(['k0', 'k0', 'k2'])
      expect(p.cancels.length, 'edge single selection at dispatch emits cancel').toBe(cancelsBeforeDisp + 1)
      expect(p.cancels.at(-1)?.text, 'edge single selection at dispatch cancels with not ready').toBe('not ready')

      itemTextarea.selectionStart = 4
      itemTextarea.selectionEnd = 4
      const cancelsBeforeLatch = p.cancels.length
      const sLatched = startEdgeCue(p, 10, 11)
      moveEdgeCue(p, sLatched, 35)
      itemTextarea.selectionStart = 0
      itemTextarea.selectionEnd = 3
      p.e.doc.emit('selectionchange')
      itemTextarea.selectionStart = 4
      itemTextarea.selectionEnd = 4
      await endEdgeCue(p, sLatched, 80)
      expect(p.e.traversed, 'collapsed selectionchange latch blocks edge single at dispatch').toEqual(['k0', 'k0', 'k2'])
      expect(p.cancels.length, 'latched selection emits cancel on edge single').toBe(cancelsBeforeLatch + 1)
      expect(p.cancels.at(-1)?.text, 'latched selection cancels edge single with not ready').toBe('not ready')
      expect(p.e.lines.at(-1), 'latched selection records sel reason').toBe('sel')
      expect(blurCalls, 'all focused item textarea checks keep zero blur calls').toBe(0)
      p.e.ctrl.destroy()
    }

    // 3. Todoer cooperating row with open item editor: edge singles call hook once per stroke, eligible edge lead promoted to pair calls hook once with no second call, direct pairs make zero hook calls, and bad targets refuse both pair and single
    {
      let editing = true
      let composing = false
      const routeKinds: Array<SwipeKind | undefined> = []
      const e = makeRealAncestryTodoEnv({
        watch: true,
        getRouteRefusal: kind => {
          routeKinds.push(kind)
          return composing || (!kind && editing) ? 'route_draft' : null
        },
      })
      let hookCalls = 0
      const coop = e.makeTodoList(null, () => {
        hookCalls++
        return true
      })
      const editorBox = e.makeEl({ tag: 'div', classes: ['editor'] })
      const editorTextarea = e.makeEl({ tag: 'textarea', parent: editorBox })
      const editMenu = e.makeEl({ tag: 'div', classes: ['edit-menu'] })
      const prose = e.makeEl({ tag: 'p' })

      // Single left-edge and right-edge strokes on cooperating Todoer row while item editor is open -> 1 hook call each, Back and Forward traverse
      e.edgeSwipe(coop.span, 'left')
      await e.flush()
      expect(hookCalls, 'open editor admits single Back and calls _todoer_yield_edge once').toBe(1)
      expect(routeKinds, 'single Back saw single at admission and dispatch').toEqual(['single', 'single'])
      expect(e.traversed, 'single Back traverses with open editor').toEqual(['k0'])

      routeKinds.length = 0
      e.edgeSwipe(coop.span, 'right')
      await e.flush()
      expect(hookCalls, 'open editor admits single Forward and calls _todoer_yield_edge once more').toBe(2)
      expect(routeKinds, 'single Forward saw single at admission and dispatch').toEqual(['single', 'single'])
      expect(e.traversed, 'single Forward traverses with open editor').toEqual(['k0', 'k2'])

      // Composing while editing still blocks single before _todoer_yield_edge -> 0 additional hook calls
      composing = true
      routeKinds.length = 0
      e.edgeSwipe(coop.span, 'left')
      await e.flush()
      expect(hookCalls, 'composing blocks single before _todoer_yield_edge').toBe(2)
      expect(routeKinds, 'composing refusal saw single once at admission').toEqual(['single'])
      expect(e.traversed, 'composing single did not traverse').toEqual(['k0', 'k2'])
      composing = false

      // Eligible edge lead promoted to pair -> 1 hook call at the edge lead, no second call on promotion or dispatch
      routeKinds.length = 0
      const hooksBeforePromo = hookCalls
      e.edgeStaggeredPair(coop.span, prose)
      await e.flush()
      expect(hookCalls - hooksBeforePromo, 'eligible edge lead promoted to pair calls _todoer_yield_edge once with no second call').toBe(1)
      expect(routeKinds, 'promoted pair saw single then pair then pair').toEqual(['single', 'pair', 'pair'])
      expect(e.traversed, 'promoted pair traverses Back with open editor').toEqual(['k0', 'k2', 'k0'])

      // Direct pairs on cooperating row (edge band or central) call _todoer_yield_edge 0 times
      for (const x0 of [10, 120]) {
        routeKinds.length = 0
        const hooksBeforePair = hookCalls
        const travBeforePair = e.traversed.length
        const a0 = e.mkTouch(1, x0, 200, coop.span)
        const b0 = e.mkTouch(2, x0, 260, prose)
        e.win.emit('touchstart', { isTrusted: true, timeStamp: e.getClock(), touches: [a0, b0], changedTouches: [a0, b0] })
        e.advance(40)
        const a1 = e.mkTouch(1, x0 + 85, 200, coop.span)
        const b1 = e.mkTouch(2, x0 + 85, 260, prose)
        e.win.emit('touchmove', { isTrusted: true, timeStamp: e.getClock(), touches: [a1, b1] })
        e.advance(20)
        e.win.emit('touchend', { isTrusted: true, timeStamp: e.getClock(), touches: [], changedTouches: [a1, b1] })
        await e.flush()
        expect(hookCalls - hooksBeforePair, `direct pair at x=${x0} calls _todoer_yield_edge 0 times`).toBe(0)
        expect(routeKinds, `direct pair at x=${x0} saw pair at admission and dispatch`).toEqual(['pair', 'pair'])
        expect(e.traversed.slice(travBeforePair), `direct pair at x=${x0} traverses Back`).toEqual(['k0'])
      }

      // Direct command stays blocked while editing with 0 hook calls
      routeKinds.length = 0
      const hooksBeforeDirect = hookCalls
      const travBeforeDirect = e.traversed.length
      expect(e.ctrl.traverse(-1), 'direct traverse blocked with open editor').toBe(false)
      expect(routeKinds, 'direct traverse passes undefined kind').toEqual([undefined])
      expect(hookCalls - hooksBeforeDirect, 'direct traverse calls _todoer_yield_edge 0 times').toBe(0)
      expect(e.traversed.length, 'direct traverse did not navigate').toBe(travBeforeDirect)

      // Pair and single with contact on textarea, .editor, or .edit-menu stay refused with 0 hook calls
      for (const badTarget of [editorTextarea, editorBox, editMenu]) {
        const beforePair = e.traversed.length
        const hooksBeforeBadPair = hookCalls
        const a0 = e.mkTouch(1, 120, 200, prose)
        const b0 = e.mkTouch(2, 120, 260, badTarget)
        e.win.emit('touchstart', { isTrusted: true, timeStamp: e.getClock(), touches: [a0, b0], changedTouches: [a0, b0] })
        e.advance(40)
        const a1 = e.mkTouch(1, 200, 200, prose)
        const b1 = e.mkTouch(2, 200, 260, badTarget)
        e.win.emit('touchmove', { isTrusted: true, timeStamp: e.getClock(), touches: [a1, b1] })
        e.advance(20)
        e.win.emit('touchend', { isTrusted: true, timeStamp: e.getClock(), touches: [], changedTouches: [a1, b1] })
        await e.flush()
        expect(e.traversed.length, 'editor/textarea/edit-menu contact refuses pair').toBe(beforePair)
        expect(hookCalls - hooksBeforeBadPair, 'bad-target pair makes 0 hook calls').toBe(0)

        for (const side of ['left', 'right'] as const) {
          routeKinds.length = 0
          const beforeSingle = e.traversed.length
          const hooksBeforeBadSingle = hookCalls
          e.edgeSwipe(badTarget, side)
          await e.flush()
          expect(e.traversed.length, `editor/textarea/edit-menu contact refuses ${side} single`).toBe(beforeSingle)
          expect(routeKinds, `bad-target ${side} single rejected before route check`).toEqual([])
          expect(hookCalls - hooksBeforeBadSingle, `bad-target ${side} single makes 0 hook calls`).toBe(0)
        }
      }

      // Positive control: once editing is false, left-edge stroke on cooperating row calls hook once and traverses
      editing = false
      composing = false
      routeKinds.length = 0
      const hooksBeforeIdle = hookCalls
      const travBeforeIdle = e.traversed.length
      e.edgeSwipe(coop.span, 'left')
      await e.flush()
      expect(hookCalls - hooksBeforeIdle, 'idle single on cooperating row calls _todoer_yield_edge once').toBe(1)
      expect(routeKinds, 'idle single saw single at start and dispatch').toEqual(['single', 'single'])
      expect(e.traversed.slice(travBeforeIdle), 'idle single traverses Back').toEqual(['k0'])
      e.ctrl.destroy()
    }
  })
})
