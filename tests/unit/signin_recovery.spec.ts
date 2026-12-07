import { expect, test } from '@playwright/test'
import { awaitSignedIn, signInLookOf, type SignInLook } from '../e2e/signin_recovery.js'

// a page that answers each look from a script over a clock of its own: `at(ms, reloads)` is what
// the page shows at that time, given how often it was reloaded; a look or a reload can take time
function world(
  at: (ms: number, reloads: number) => SignInLook,
  opts: { stallMs?: number; budgetMs?: number; armed?: Promise<unknown>; lookMs?: (ms: number) => number; reloadMs?: number; reloadError?: Error } = {}
) {
  let clock = 0
  let reloads = 0
  const reloadedAt: number[] = []
  const limits: [number, number][] = [] // the clock at each look and reload, and the time it was given
  const lines: string[] = []
  const done = awaitSignedIn({
    who: 'admin@e2e.test',
    look: async limit => {
      limits.push([clock, limit])
      const took = opts.lookMs?.(clock) ?? 0
      clock += Math.min(took, Math.max(0, limit)) // (the helper's look gives up at its limit)
      return took > limit ? null : at(clock, reloads)
    },
    reload: async limit => {
      limits.push([clock, limit])
      if (opts.reloadError) throw opts.reloadError
      reloads++
      reloadedAt.push(clock)
      clock += Math.min(opts.reloadMs ?? 0, Math.max(0, limit))
    },
    now: () => clock,
    sleep: async ms => void (clock += ms),
    log: line => void lines.push(line),
    budgetMs: opts.budgetMs ?? 90_000,
    stallMs: opts.stallMs ?? 30_000,
    armed: opts.armed,
  })
  return { done, reloadedAt, limits, lines }
}
const nothing = { ready: false, eligible: false }
const stalled = { ready: false, eligible: true }
const ready = { ready: true, eligible: false }

test('a sign-in that completes is not reloaded, however late within the budget', async () => {
  const w = world(ms => (ms < 80_000 ? nothing : ready))
  expect(await w.done).toBe(false)
  expect([w.reloadedAt, w.lines]).toEqual([[], []])
})

test('a stall on the signed-in document is reloaded once, after the stall wait and not before, and logged', async () => {
  const w = world((ms, reloads) => (ms < 2_000 ? nothing : reloads ? ready : stalled))
  expect(await w.done).toBe(true)
  expect(w.reloadedAt.length).toBe(1)
  expect(w.reloadedAt[0]).toBeGreaterThanOrEqual(32_000)
  expect(w.reloadedAt[0]).toBeLessThan(33_100)
  expect(w.lines).toEqual(["signIn: admin@e2e.test's signed-in page has not begun to initialize and shows no dialog after 30000 ms: reloading it once"])
})

test('a page that is never eligible is left alone and fails at the budget', async () => {
  const w = world(() => nothing)
  await expect(w.done).rejects.toThrow('signIn: admin@e2e.test was not initialized within 90000 ms')
  expect([w.reloadedAt, w.lines]).toEqual([[], []])
})

test('a stall that outlasts its one reload fails at the same budget, with no second reload', async () => {
  const w = world(() => stalled)
  await expect(w.done).rejects.toThrow('was not initialized within 90000 ms (one reload after a stall included)')
  expect(w.reloadedAt.length).toBe(1)
})

test("a look without an answer starts the stall's wait anew", async () => {
  // (stalled for 20 s, a navigation's gap, then stalled again: the reload comes 30 s after the gap)
  const w = world((ms, reloads) => (reloads ? ready : ms >= 20_000 && ms < 21_000 ? null : stalled))
  expect(await w.done).toBe(true)
  expect(w.reloadedAt[0]).toBeGreaterThanOrEqual(51_000)
})

test("where a row arms it, the stall's wait starts only once that has happened", async () => {
  let arm = () => {}
  const armed = new Promise<void>(resolve => (arm = resolve))
  const w = world(
    (ms, reloads) => {
      if (ms >= 40_000) arm()
      return reloads ? ready : stalled
    },
    { stallMs: 3_000, armed }
  )
  expect(await w.done).toBe(true)
  expect(w.reloadedAt.length).toBe(1)
  expect(w.reloadedAt[0]).toBeGreaterThanOrEqual(43_000)
})

test('a reload that takes too long does not turn into a late success', async () => {
  // (the reload starts after the stall wait and takes 70 s: the page is ready after it, 10 s past the budget)
  const w = world((ms, reloads) => (reloads ? ready : stalled), { reloadMs: 70_000 })
  await expect(w.done).rejects.toThrow('was not initialized within 90000 ms (one reload after a stall included)')
  expect(w.reloadedAt.length).toBe(1)
})

test('a look that answers only after the budget does not count, even where it says ready', async () => {
  const w = world(() => ready, { lookMs: ms => (ms < 1_000 ? 0 : 200_000), budgetMs: 5_000 })
  // (the first look, in time, would have ended it: so the page is not ready until the slow looks begin)
  const late = world(ms => (ms < 1_000 ? nothing : ready), { lookMs: ms => (ms < 1_000 ? 0 : 200_000), budgetMs: 5_000 })
  expect(await w.done).toBe(false)
  await expect(late.done).rejects.toThrow('was not initialized within 5000 ms')
})

test('every look and the reload are given exactly what is left of the budget at their start', async () => {
  const w = world((ms, reloads) => (reloads ? ready : stalled), { stallMs: 3_000, budgetMs: 10_000 })
  expect(await w.done).toBe(true)
  expect(w.limits.length).toBeGreaterThan(5)
  expect(w.limits.filter(([start, limit]) => limit != 10_000 - start)).toEqual([])
})

test('a reload that fails is the failure of the sign-in, with its own error, whatever the page shows next', async () => {
  // (the navigation is rejected; the page that was stalled would be ready at the next look)
  const w = world(ms => (ms < 31_000 ? stalled : ready), { reloadError: new Error('net::ERR_ABORTED at the reload') })
  await expect(w.done).rejects.toThrow('net::ERR_ABORTED at the reload')
  expect(w.reloadedAt).toEqual([])
})

// the look itself, as the page runs it: which document the one reload may replace
const page = (over: Record<string, unknown> = {}) => ({
  _init_time: 0,
  _readonly: true,
  _modal_visible: () => false,
  firebase: { auth: { getAuth: () => ({ currentUser: { uid: 'admin-uid' } }) } },
  ...over,
})
for (const [name, win, want] of [
  ['a replacement document with the expected user, uninitialized, no dialog: eligible', page(), { ready: false, eligible: true }],
  ['the document that submitted the sign-in, whatever else: not eligible', page({ __e2e_signin_submitted: true }), { ready: false, eligible: false }],
  ['no user yet: not eligible', page({ firebase: { auth: { getAuth: () => ({ currentUser: null }) } } }), { ready: false, eligible: false }],
  ['another signed-in user: not eligible', page({ firebase: { auth: { getAuth: () => ({ currentUser: { uid: 'someone-else' } }) } } }), { ready: false, eligible: false }],
  ['initialized and read-only: neither ready nor eligible', page({ _init_time: 5 }), { ready: false, eligible: false }],
  ['a dialog of the app showing: not eligible', page({ _modal_visible: () => true }), { ready: false, eligible: false }],
  ['an app without the dialog switch: not eligible', page({ _modal_visible: undefined }), { ready: false, eligible: false }],
  ['initialized and writable: ready', page({ _init_time: 5, _readonly: false }), { ready: true, eligible: false }],
] as const)
  test(`the page's look: ${name}`, () => {
    expect(signInLookOf(win, 'admin-uid')).toEqual(want)
  })
