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
  type SwipeDirection,
  type SwipeInput,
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
  { name: 'hard vertical cap exceeded (150 dx, 41 dy, even > 3:1) -> ignored', inputs: rightSwipe(150, 41, 200), expected: [] },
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
