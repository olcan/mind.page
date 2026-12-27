import { expect, test } from '@playwright/test'
import { receiveSnapshot, type Receipt } from '../../src/live_signal.js'
import {
  SYNC_SIGN_CHECKED_MS,
  SYNC_SIGN_DELAY_MS,
  SYNC_SIGN_TEXT,
  SYNC_SIGN_UNCONFIRMED_MS,
  createSyncSign,
  type SyncSignContext,
  type SyncSignGreenDecision,
  type SyncSignKind,
  type SyncSignState,
} from '../../src/sync_sign.js'

type Task = { id: number; at: number; fn: () => void; cancelled: boolean }

function createClock(start = 10_000) {
  let time = start
  let nextId = 1
  const tasks: Task[] = []
  const setTimer = (fn: () => void, ms: number) => {
    const task: Task = { id: nextId++, at: time + Math.max(0, ms), fn, cancelled: false }
    tasks.push(task)
    return task.id
  }
  const clearTimer = (id: number | undefined) => {
    if (id === undefined) return
    const task = tasks.find(t => t.id === id)
    if (task) task.cancelled = true
  }
  const flushMicrotasks = async () => {
    for (let i = 0; i < 6; i++) await Promise.resolve()
  }
  const advance = async (ms: number) => {
    const target = time + ms
    while (true) {
      let next: Task | null = null
      for (const t of tasks) {
        if (t.cancelled || t.at > target) continue
        if (!next || t.at < next.at || (t.at === next.at && t.id < next.id)) next = t
      }
      if (!next) break
      next.cancelled = true
      time = next.at
      next.fn()
      await flushMicrotasks()
    }
    time = target
    await flushMicrotasks()
  }
  const activeCount = () => tasks.filter(t => !t.cancelled).length
  const activeDeadlines = () => tasks.filter(t => !t.cancelled).map(t => t.at).sort((a, b) => a - b)
  const jumpAndFireNext = async (newTime: number) => {
    let next: Task | null = null
    for (const t of tasks) {
      if (t.cancelled) continue
      if (!next || t.at < next.at || (t.at === next.at && t.id < next.id)) next = t
    }
    time = newTime
    if (next) {
      next.cancelled = true
      next.fn()
    }
    await flushMicrotasks()
  }
  return { now: () => time, setTimer, clearTimer, advance, flushMicrotasks, activeCount, activeDeadlines, jumpAndFireNext }
}

function deferred<T = void>() {
  let resolve!: (v: T) => void
  let reject!: (e?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const LIVE: SyncSignContext = { eligible: true, visible: true, suppressed: false }

function expectView(state: SyncSignState | null, kind: SyncSignKind, text: string, elapsed = '', rejected = false) {
  expect(state).not.toBeNull()
  expect(state!.kind).toBe(kind)
  expect(state!.text).toBe(text)
  expect(state!.elapsed).toBe(elapsed)
  expect(state!.rejected).toBe(rejected)
  expect(state!.episode).toBeGreaterThan(0)
}

function makeSettled(
  online = true,
  hasPendingWork?: () => boolean,
  onGreenDecision?: (decision: SyncSignGreenDecision) => void,
  readActiveSaves?: () => number,
) {
  const clock = createClock()
  const history: (SyncSignState | null)[] = []
  const sign = createSyncSign({
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    online,
    context: LIVE,
    hasPendingWork,
    onChange: s => history.push(s),
    onGreenDecision,
    readActiveSaves,
  })
  let receipt: Receipt = { n: 0, current: false }
  const nextReceipt = (fromCache: boolean) => {
    receipt = receiveSnapshot(receipt, fromCache)
    sign.onReceipt(receipt)
    return receipt
  }
  if (online) {
    const r = nextReceipt(false)
    sign.onConfirmed()
    sign.onApplied(r, true)
    history.length = 0
  }
  return { clock, sign, history, nextReceipt }
}

test('fast saves and metadata acknowledgements do not flash the sign or show green', async () => {
  let vetoCalls = 0
  const { clock, sign, history, nextReceipt } = makeSettled(true, () => {
    vetoCalls++
    return false
  })

  const echo = nextReceipt(false)
  await clock.advance(40)
  sign.onApplied(echo, false)

  const ack = nextReceipt(false)
  await clock.advance(10)
  sign.onApplied(ack, true)

  await clock.advance(10_000)
  expect(sign.state()).toBeNull()
  expect(history).toEqual([])
  expect(vetoCalls).toBe(0)
  expect(clock.activeCount()).toBe(0)
})

test('sustained ordinary bursts arm once, tick elapsed, escalate at 3 s, and settle silently without green even when slow', async () => {
  const { clock, sign, history, nextReceipt } = makeSettled()

  const r1 = nextReceipt(false)
  await clock.advance(200)
  const r2 = nextReceipt(false) // supersedes r1 without resetting the 500 ms timer
  await clock.advance(100)
  sign.onApplied(r1, true) // stale application ignored
  await clock.advance(199)
  expect(sign.state()).toBeNull()

  await clock.advance(1) // 500 ms since r1
  expectView(sign.state(), 'checking', SYNC_SIGN_TEXT.checking, '')
  await clock.advance(500) // 1 s
  expectView(sign.state(), 'checking', SYNC_SIGN_TEXT.checking, ' 1s')
  await clock.advance(1_000) // 2 s
  expectView(sign.state(), 'checking', SYNC_SIGN_TEXT.checking, ' 2s')

  const r3 = nextReceipt(false)
  sign.onApplied(r2, true) // stale application ignored
  await clock.advance(999)
  expectView(sign.state(), 'checking', SYNC_SIGN_TEXT.checking, ' 2s')

  await clock.advance(1) // 3_000 ms since r1
  expectView(sign.state(), 'unconfirmed', SYNC_SIGN_TEXT.unconfirmed, ' 3s')

  sign.onApplied(r3, true) // ordinary incoming change clears silently (no green even after 3 s)
  expect(sign.state()).toBeNull()
  expect(history.map(s => (s ? `${s.text}${s.elapsed}` : null))).toEqual([
    SYNC_SIGN_TEXT.checking,
    `${SYNC_SIGN_TEXT.checking} 1s`,
    `${SYNC_SIGN_TEXT.checking} 2s`,
    `${SYNC_SIGN_TEXT.unconfirmed} 3s`,
    null,
  ])
  expect(clock.activeCount()).toBe(0)
})

test('wake quiet success confirms green for exact 2 s after answer + onSnapshotsInSync without any new items receipt', async () => {
  const { clock, sign, history } = makeSettled()

  // Fast quiet wake (< 500 ms): skips checking and confirms green ("Synced in <1s") for 2 s
  const fast = deferred()
  sign.onWakeStart(fast.promise)
  await clock.advance(100)
  fast.resolve()
  await clock.flushMicrotasks()
  expect(sign.state()).toBeNull() // answer alone never triggers green
  sign.onSnapshotsInSync()
  expectView(sign.state(), 'checked', 'Synced in <1s', '')
  await clock.advance(SYNC_SIGN_CHECKED_MS - 1)
  expectView(sign.state(), 'checked', 'Synced in <1s', '')
  await clock.advance(1)
  expect(sign.state()).toBeNull()
  expect(clock.activeCount()).toBe(0)
  expect(history.map(s => s?.text ?? null)).toEqual(['Synced in <1s', null])

  // Answer alone (before onSnapshotsInSync) must NOT clear: pins shortcut 2
  const slow = deferred()
  sign.onWakeStart(slow.promise)
  await clock.advance(100)
  slow.resolve()
  await clock.flushMicrotasks()
  await clock.advance(SYNC_SIGN_DELAY_MS - 100)
  expectView(sign.state(), 'checking', SYNC_SIGN_TEXT.checking, '')

  // Next in-sync callback confirms green promptly with both flags true and zero new items receipt
  sign.onSnapshotsInSync()
  expectView(sign.state(), 'checked', 'Synced in <1s', '')
  await clock.advance(SYNC_SIGN_CHECKED_MS)
  expect(sign.state()).toBeNull()
  expect(clock.activeCount()).toBe(0)
})

test('wake read stalling while _server_current stays true shows checking then unconfirmed and survives local writes (pins shortcut 1)', async () => {
  const { clock, sign, nextReceipt } = makeSettled()

  const stalled = deferred()
  sign.onWakeStart(stalled.promise)
  await clock.advance(SYNC_SIGN_DELAY_MS - 1)
  expect(sign.state()).toBeNull()

  await clock.advance(1)
  expectView(sign.state(), 'checking', SYNC_SIGN_TEXT.checking, '')

  // Local write overlay + ack while Listen is silently cut must NOT clear the sign
  const localOverlay = nextReceipt(false)
  sign.onApplied(localOverlay, false)
  const localAck = nextReceipt(false)
  sign.onApplied(localAck, true)
  expectView(sign.state(), 'checking', SYNC_SIGN_TEXT.checking, '')

  await clock.advance(SYNC_SIGN_UNCONFIRMED_MS - SYNC_SIGN_DELAY_MS)
  expectView(sign.state(), 'unconfirmed', SYNC_SIGN_TEXT.unconfirmed, ' 3s')

  // Another successful local write still keeps the warning up
  const local2 = nextReceipt(false)
  sign.onApplied(local2, true)
  expectView(sign.state(), 'unconfirmed', SYNC_SIGN_TEXT.unconfirmed, ' 3s')
})

test('wake answer arriving before items receipt/application stays visible until in-sync AND latest receipt seals (pins shortcut 2, both orders)', async () => {
  const { clock, sign, nextReceipt } = makeSettled()

  // Order 1: onSnapshotsInSync fires before latest receipt seals -> application finishes last
  const wake1 = deferred()
  sign.onWakeStart(wake1.promise)
  await clock.advance(600)
  expectView(sign.state(), 'checking', SYNC_SIGN_TEXT.checking, '')

  wake1.resolve()
  await clock.flushMicrotasks()
  expectView(sign.state(), 'checking', SYNC_SIGN_TEXT.checking, '')

  const remote = nextReceipt(false)
  sign.onSnapshotsInSync()
  expectView(sign.state(), 'checking', SYNC_SIGN_TEXT.checking, '')

  const newer = nextReceipt(false)
  sign.onApplied(remote, true) // superseded
  expectView(sign.state(), 'checking', SYNC_SIGN_TEXT.checking, '')

  await clock.advance(500) // total 1.1 s
  sign.onApplied(newer, true) // latest seals -> green with frozen 1s
  expectView(sign.state(), 'checked', 'Synced in 1s', '')
  await clock.advance(SYNC_SIGN_CHECKED_MS)
  expect(sign.state()).toBeNull()

  // Order 2: remote receipt applies before onSnapshotsInSync -> batch callback finishes last
  const wake2 = deferred()
  sign.onWakeStart(wake2.promise)
  await clock.advance(1_200)
  wake2.resolve()
  await clock.flushMicrotasks()
  const remote2 = nextReceipt(false)
  sign.onApplied(remote2, true)
  expectView(sign.state(), 'checking', SYNC_SIGN_TEXT.checking, ' 1s')
  sign.onSnapshotsInSync()
  expectView(sign.state(), 'checked', 'Synced in 1s', '')
  await clock.advance(SYNC_SIGN_CHECKED_MS)
  expect(sign.state()).toBeNull()
})

test('wake rejection shows orange Waiting for sync… immediately (keeping total wait) and confirms on recovery or fresh wake', async () => {
  const { clock, sign, nextReceipt } = makeSettled()

  const fail1 = deferred()
  sign.onWakeStart(fail1.promise)
  await clock.advance(100)
  fail1.reject(Object.assign(new Error('unavailable'), { code: 'unavailable' }))
  await clock.flushMicrotasks()
  expectView(sign.state(), 'unconfirmed', 'Waiting for sync…', '', true)

  // Total wait keeps counting from wake start (even though rejection ended neutral waiting early)
  await clock.advance(900) // 1_000 ms since wake start
  expectView(sign.state(), 'unconfirmed', 'Waiting for sync…', ' 1s', true)

  // Local write without cache transition does not clear
  const local = nextReceipt(false)
  sign.onApplied(local, true)
  expectView(sign.state(), 'unconfirmed', 'Waiting for sync…', ' 1s', true)

  // Cache-to-server recovery clears rejected flag (wakeState stayed idle) and confirms green
  nextReceipt(true)
  const recovered = nextReceipt(false)
  sign.onApplied(recovered, true)
  expectView(sign.state(), 'checked', 'Synced in 1s', '', false)
  await clock.advance(SYNC_SIGN_CHECKED_MS)
  expect(sign.state()).toBeNull()

  // Second rejection cleared by a fresh wake check
  const fail2 = deferred()
  sign.onWakeStart(fail2.promise)
  fail2.reject(new Error('network'))
  await clock.flushMicrotasks()
  expectView(sign.state(), 'unconfirmed', 'Waiting for sync…', '', true)

  const fresh = deferred()
  sign.onWakeStart(fresh.promise)
  expectView(sign.state(), 'checking', SYNC_SIGN_TEXT.checking, '')
  fresh.resolve()
  await clock.flushMicrotasks()
  sign.onSnapshotsInSync()
  expectView(sign.state(), 'checked', 'Synced in <1s', '')
})

test('late success after 3 s escalation confirms green with total wait only after in-sync and application of received changes', async () => {
  const { clock, sign, nextReceipt } = makeSettled()

  const late = deferred()
  sign.onWakeStart(late.promise)
  await clock.advance(SYNC_SIGN_UNCONFIRMED_MS)
  expectView(sign.state(), 'unconfirmed', SYNC_SIGN_TEXT.unconfirmed, ' 3s')

  await clock.advance(2_000)
  late.resolve()
  await clock.flushMicrotasks()
  expectView(sign.state(), 'unconfirmed', SYNC_SIGN_TEXT.unconfirmed, ' 5s')

  const remote = nextReceipt(false)
  sign.onSnapshotsInSync()
  expectView(sign.state(), 'unconfirmed', SYNC_SIGN_TEXT.unconfirmed, ' 5s')

  sign.onApplied(remote, true)
  expectView(sign.state(), 'checked', 'Synced in 5s', '')
  await clock.advance(SYNC_SIGN_CHECKED_MS)
  expect(sign.state()).toBeNull()
})

test('a second wake invalidates the first attempt, inherits visible episodeAt, and a short re-hide preserves unresolved doubt', async () => {
  const { clock, sign } = makeSettled()

  // Replaceable attempt while visible inherits episodeAt
  const wake1 = deferred()
  sign.onWakeStart(wake1.promise)
  await clock.advance(600)
  expectView(sign.state(), 'checking', SYNC_SIGN_TEXT.checking, '')

  const wake2 = deferred()
  sign.onWakeStart(wake2.promise)
  expectView(sign.state(), 'checking', SYNC_SIGN_TEXT.checking, '')

  // Old attempt answering must be ignored
  wake1.resolve()
  await clock.flushMicrotasks()
  sign.onSnapshotsInSync()
  expectView(sign.state(), 'checking', SYNC_SIGN_TEXT.checking, '')

  await clock.advance(600) // 1.2 s since wake1 (inherited)
  wake2.resolve()
  await clock.flushMicrotasks()
  sign.onSnapshotsInSync()
  expectView(sign.state(), 'checked', 'Synced in 1s', '')
  await clock.advance(SYNC_SIGN_CHECKED_MS)
  expect(sign.state()).toBeNull()

  // Short re-hide while a wake is pending invalidates old callback AND keeps doubt unresolved
  const wake3 = deferred()
  sign.onWakeStart(wake3.promise)
  await clock.advance(200)
  sign.setContext({ ...LIVE, visible: false })
  expect(sign.state()).toBeNull()

  wake3.resolve()
  await clock.flushMicrotasks()
  sign.onSnapshotsInSync()

  // Return after a short hide (no new wake read): doubt was NOT erased and hidden time is not counted
  await clock.advance(1_000)
  sign.setContext(LIVE)
  expectView(sign.state(), 'unconfirmed', SYNC_SIGN_TEXT.unconfirmed, '')

  // Returning wake starts BEFORE visibility refresh (route order) and confirms green on completion
  sign.setContext({ ...LIVE, visible: false })
  const wake4 = deferred()
  sign.onWakeStart(wake4.promise)
  sign.setContext(LIVE)
  expect(sign.state()).toBeNull()
  wake4.resolve()
  await clock.flushMicrotasks()
  sign.onSnapshotsInSync()
  expectView(sign.state(), 'checked', 'Synced in <1s', '')
  await clock.advance(SYNC_SIGN_CHECKED_MS)
  expect(sign.state()).toBeNull()
})

test('offline then online with old true stays marked across local writes and elapsed time until cache-to-server recovery or fresh wake', async () => {
  const { clock, sign, history, nextReceipt } = makeSettled()

  sign.setOnline(false)
  expectView(sign.state(), 'offline', SYNC_SIGN_TEXT.offline, '')
  expect(clock.activeCount()).toBe(0)

  // Returning online resets episodeAt and does NOT drop to silence
  await clock.advance(5_000)
  sign.setOnline(true)
  expectView(sign.state(), 'checking', SYNC_SIGN_TEXT.checking, '')

  // Local write does not prove recovery
  const local = nextReceipt(false)
  sign.onApplied(local, true)
  expectView(sign.state(), 'checking', SYNC_SIGN_TEXT.checking, '')

  // Escalates at 3 s after coming online and ticks through minute boundary
  await clock.advance(SYNC_SIGN_UNCONFIRMED_MS)
  expectView(sign.state(), 'unconfirmed', SYNC_SIGN_TEXT.unconfirmed, ' 3s')
  await clock.advance(60_000)
  expectView(sign.state(), 'unconfirmed', SYNC_SIGN_TEXT.unconfirmed, ' 1m')
  expect(history.map(s => s?.kind ?? null).filter((k, i, a) => i === 0 || k !== a[i - 1])).toEqual([
    'offline',
    'checking',
    'unconfirmed',
  ])

  // Fresh wake check confirms green with the carried visible wait
  const wake = deferred()
  sign.onWakeStart(wake.promise)
  wake.resolve()
  await clock.flushMicrotasks()
  sign.onSnapshotsInSync()
  expectView(sign.state(), 'checked', 'Synced in 1m', '')
  await clock.advance(SYNC_SIGN_CHECKED_MS)
  expect(sign.state()).toBeNull()

  // Offline -> cache receipt -> online -> server receipt applied: cache-to-server recovery confirms green (with elapsed wait)
  sign.setOnline(false)
  expectView(sign.state(), 'offline', SYNC_SIGN_TEXT.offline, '')
  nextReceipt(true)
  sign.setOnline(true)
  expectView(sign.state(), 'checking', SYNC_SIGN_TEXT.checking, '')
  await clock.advance(2_150)
  const server = nextReceipt(false)
  sign.onApplied(server, true)
  expectView(sign.state(), 'checked', 'Synced in 2s', '')
  await clock.advance(SYNC_SIGN_CHECKED_MS)
  expect(sign.state()).toBeNull()

  // Hidden recovery while still marked offline must NOT replay a false green on setOnline(true)
  const { clock: cOff, sign: sOff, nextReceipt: nOff } = makeSettled()
  sOff.setOnline(false)
  expectView(sOff.state(), 'offline', SYNC_SIGN_TEXT.offline, '')
  sOff.setContext({ ...LIVE, visible: false })
  nOff(true)
  sOff.onApplied(nOff(false), true)
  await cOff.advance(50_000)
  sOff.setContext(LIVE)
  expectView(sOff.state(), 'offline', SYNC_SIGN_TEXT.offline, '')
  await cOff.advance(9_000)
  sOff.setOnline(true)
  expect(sOff.state()).toBeNull()
  expect(cOff.activeCount()).toBe(0)

  // Same when pendingGreen was already armed by a wake right before going offline
  const { clock: cOff2, sign: sOff2, nextReceipt: nOff2 } = makeSettled()
  sOff2.onWakeStart(deferred().promise)
  sOff2.setOnline(false)
  expectView(sOff2.state(), 'offline', SYNC_SIGN_TEXT.offline, '')
  sOff2.setContext({ ...LIVE, visible: false })
  nOff2(true)
  sOff2.onApplied(nOff2(false), true)
  await cOff2.advance(50_000)
  sOff2.setContext(LIVE)
  expectView(sOff2.state(), 'offline', SYNC_SIGN_TEXT.offline, '')
  await cOff2.advance(9_000)
  sOff2.setOnline(true)
  expect(sOff2.state()).toBeNull()
  expect(cOff2.activeCount()).toBe(0)

  // In-flight server receipt started BEFORE offline cannot clear doubt after online
  const preLoss = nextReceipt(false)
  sign.setOnline(false)
  sign.setOnline(true)
  sign.onApplied(preLoss, true)
  expectView(sign.state(), 'checking', SYNC_SIGN_TEXT.checking, '')

  // Offline invalidates an active wake read so its late answer + in-sync cannot clear after online
  const staleWake = deferred()
  sign.onWakeStart(staleWake.promise)
  sign.setOnline(false)
  sign.setOnline(true)
  staleWake.resolve()
  await clock.flushMicrotasks()
  sign.onSnapshotsInSync()
  expectView(sign.state(), 'checking', SYNC_SIGN_TEXT.checking, '')

  // Already in cache before offline -> online -> server applied confirms green
  nextReceipt(true)
  sign.setOnline(false)
  sign.setOnline(true)
  const recovered2 = nextReceipt(false)
  sign.onApplied(recovered2, true)
  expectView(sign.state(), 'checked', 'Synced in <1s', '')
})

test('launch: offline cached startup, visible cached wait confirms green, fast or unshown cached start skips green', async () => {
  // Offline cached startup
  const clock1 = createClock()
  const sign1 = createSyncSign({
    now: clock1.now,
    setTimer: clock1.setTimer,
    clearTimer: clock1.clearTimer,
    online: false,
    context: { eligible: true, visible: true, suppressed: true },
  })
  sign1.onReceipt({ n: 1, current: false })
  expect(sign1.state()).toBeNull()
  sign1.setContext(LIVE)
  expectView(sign1.state(), 'offline', SYNC_SIGN_TEXT.offline, '')

  // Online cached startup while server is unreachable -> shows wait, then confirms green
  const clock2 = createClock()
  const sign2 = createSyncSign({
    now: clock2.now,
    setTimer: clock2.setTimer,
    clearTimer: clock2.clearTimer,
    online: true,
    context: { eligible: true, visible: true, suppressed: true },
  })
  // Time under loader BEFORE first receipt is excluded from episode elapsed time
  await clock2.advance(5_000)
  sign2.onReceipt({ n: 1, current: false })
  await clock2.advance(200)
  sign2.setContext(LIVE)
  expect(sign2.state()).toBeNull()
  await clock2.advance(300) // 500 ms since cached receipt (NOT 5.5 s)
  expectView(sign2.state(), 'checking', SYNC_SIGN_TEXT.checking, '')
  await clock2.advance(2_500) // 3_000 ms since cached receipt
  expectView(sign2.state(), 'unconfirmed', SYNC_SIGN_TEXT.unconfirmed, ' 3s')

  const r2: Receipt = { n: 2, current: true }
  sign2.onReceipt(r2)
  sign2.onConfirmed()
  sign2.onApplied(r2, true)
  expectView(sign2.state(), 'checked', 'Synced in 3s', '')
  await clock2.advance(SYNC_SIGN_CHECKED_MS)
  expect(sign2.state()).toBeNull()

  // Slow cached init (> 500 ms before loader leaves) marks immediately on display
  const clock3 = createClock()
  const sign3 = createSyncSign({
    now: clock3.now,
    setTimer: clock3.setTimer,
    clearTimer: clock3.clearTimer,
    online: true,
    context: { eligible: true, visible: true, suppressed: true },
  })
  sign3.onReceipt({ n: 1, current: false })
  await clock3.advance(700)
  expect(sign3.state()).toBeNull()
  sign3.setContext(LIVE)
  expectView(sign3.state(), 'checking', SYNC_SIGN_TEXT.checking, '')

  // Fast online launch confirmed before loader leaves never shows green
  const clock4 = createClock()
  const history4: (SyncSignState | null)[] = []
  const sign4 = createSyncSign({
    now: clock4.now,
    setTimer: clock4.setTimer,
    clearTimer: clock4.clearTimer,
    online: true,
    context: { eligible: true, visible: true, suppressed: true },
    onChange: s => history4.push(s),
  })
  const r4: Receipt = { n: 1, current: true }
  sign4.onReceipt(r4)
  sign4.onConfirmed()
  sign4.onApplied(r4, true)
  sign4.setContext(LIVE)
  await clock4.advance(5_000)
  expect(sign4.state()).toBeNull()
  expect(history4).toEqual([])

  // Cached launch that resolves before 500 ms (never showed a wait) skips green
  const clock5 = createClock()
  const history5: (SyncSignState | null)[] = []
  const sign5 = createSyncSign({
    now: clock5.now,
    setTimer: clock5.setTimer,
    clearTimer: clock5.clearTimer,
    online: true,
    context: { eligible: true, visible: true, suppressed: true },
    onChange: s => history5.push(s),
  })
  sign5.onReceipt({ n: 1, current: false })
  await clock5.advance(150)
  sign5.setContext(LIVE)
  expect(sign5.state()).toBeNull()
  await clock5.advance(200) // 350 ms total (< 500 ms)
  const r5: Receipt = { n: 2, current: true }
  sign5.onReceipt(r5)
  sign5.onConfirmed()
  sign5.onApplied(r5, true)
  expect(sign5.state()).toBeNull()
  expect(history5).toEqual([])
  expect(clock5.activeCount()).toBe(0)
})

test('recovery takes precedence, ineligible modes stay silent, uncovered stop shows Sync stopped, and teardown stops callbacks', async () => {
  const clockAnon = createClock()
  const anon = createSyncSign({
    now: clockAnon.now,
    setTimer: clockAnon.setTimer,
    clearTimer: clockAnon.clearTimer,
    online: false,
    context: { eligible: false, visible: true, suppressed: false },
  })
  expect(anon.state()).toBeNull()
  anon.onStop()
  expect(anon.state()).toBeNull()
  expect(clockAnon.activeCount()).toBe(0)

  const { clock, sign } = makeSettled()
  const wake = deferred()
  sign.onWakeStart(wake.promise)
  await clock.advance(600)
  expectView(sign.state(), 'checking', SYNC_SIGN_TEXT.checking, '')

  sign.onRecovery()
  sign.setContext({ ...LIVE, suppressed: true })
  expect(sign.state()).toBeNull()
  expect(clock.activeCount()).toBe(0)

  const { sign: stopSign, nextReceipt: stopReceipt } = makeSettled()
  stopSign.onStop()
  expectView(stopSign.state(), 'stopped', SYNC_SIGN_TEXT.stopped, '')
  stopSign.setOnline(false)
  expectView(stopSign.state(), 'stopped', SYNC_SIGN_TEXT.stopped, '')
  stopSign.setOnline(true)
  const afterStop = stopReceipt(false)
  stopSign.onApplied(afterStop, true)
  stopSign.onConfirmed()
  expectView(stopSign.state(), 'stopped', SYNC_SIGN_TEXT.stopped, '')
  stopSign.setContext({ ...LIVE, suppressed: true })
  expect(stopSign.state()).toBeNull()

  const { clock: c3, sign: s3, history: h3 } = makeSettled()
  const w3 = deferred()
  s3.onWakeStart(w3.promise)
  s3.onAccountChange()
  s3.destroy()
  expect(c3.activeCount()).toBe(0)
  w3.resolve()
  await c3.flushMicrotasks()
  s3.onSnapshotsInSync()
  await c3.advance(5_000)
  expect(h3).toEqual([])
})

for (const interruption of ['re-hide', 'reject'] as const) {
  const expectRejected = interruption === 'reject'
  const interrupt = async (clock: ReturnType<typeof createClock>, sign: ReturnType<typeof createSyncSign>, wake: ReturnType<typeof deferred<void>>) => {
    if (interruption === 're-hide') {
      sign.setContext({ ...LIVE, visible: false })
      await clock.advance(900)
      sign.setContext(LIVE)
      wake.resolve()
      await clock.flushMicrotasks()
      sign.onSnapshotsInSync()
    } else {
      await clock.advance(1_200)
      wake.reject(Object.assign(new Error('unavailable'), { code: 'unavailable' }))
      await clock.flushMicrotasks()
    }
  }

  for (const order of ['applied-before', 'held-across', 'held-superseded-confirming', 'held-superseded-pending'] as const) {
    test(`regression: mid-wake non-cache receipt (${order}) cannot clear or flash green on a ${interruption} wake`, async () => {
      const { clock, sign, nextReceipt } = makeSettled()

      sign.setContext({ ...LIVE, visible: false })
      nextReceipt(true)
      await clock.advance(35_000)

      const wake = deferred()
      sign.onWakeStart(wake.promise)
      sign.setContext(LIVE)

      const mid = nextReceipt(false)
      if (order === 'applied-before') sign.onApplied(mid, true)

      await interrupt(clock, sign, wake)
      const expectedElapsed = expectRejected ? ' 1s' : ''
      expectView(sign.state(), 'unconfirmed', 'Waiting for sync…', expectedElapsed, expectRejected)

      if (order === 'applied-before') {
        sign.onApplied(nextReceipt(false), true)
      } else if (order === 'held-across') {
        sign.onApplied(mid, true)
      } else if (order === 'held-superseded-confirming') {
        sign.onApplied(nextReceipt(false), true)
      } else {
        sign.onApplied(nextReceipt(false), false)
      }
      expectView(sign.state(), 'unconfirmed', 'Waiting for sync…', expectedElapsed, expectRejected)

      // A genuinely new cache-to-server transition after the interruption recovers and confirms green
      nextReceipt(true)
      sign.onApplied(nextReceipt(false), true)
      expectView(sign.state(), 'checked', expectRejected ? 'Synced in 1s' : 'Synced in <1s', '')
    })
  }

  test(`control: still in cache at ${interruption} recovers on the next server receipt`, async () => {
    const { clock, sign, nextReceipt } = makeSettled()

    sign.setContext({ ...LIVE, visible: false })
    nextReceipt(true)
    await clock.advance(35_000)

    const wake = deferred()
    sign.onWakeStart(wake.promise)
    sign.setContext(LIVE)

    await interrupt(clock, sign, wake)
    const expectedElapsed = expectRejected ? ' 1s' : ''
    expectView(sign.state(), 'unconfirmed', 'Waiting for sync…', expectedElapsed, expectRejected)

    // Still in cache at interruption -> first server receipt applied afterwards DOES recover
    sign.onApplied(nextReceipt(false), true)
    expectView(sign.state(), 'checked', expectRejected ? 'Synced in 1s' : 'Synced in <1s', '')
  })
}

test('regression: first load offline (or going offline before any receipt) clears cleanly on direct confirmed server first result', async () => {
  const clock1 = createClock()
  const sign1 = createSyncSign({
    now: clock1.now,
    setTimer: clock1.setTimer,
    clearTimer: clock1.clearTimer,
    online: false,
    context: { eligible: true, visible: true, suppressed: true },
  })
  sign1.setOnline(true)
  const r1: Receipt = { n: 1, current: true }
  sign1.onReceipt(r1)
  sign1.onConfirmed()
  sign1.onApplied(r1, true)
  await clock1.advance(3_500)
  sign1.setContext(LIVE)
  expect(sign1.state()).toBeNull()

  const clock2 = createClock()
  const sign2 = createSyncSign({
    now: clock2.now,
    setTimer: clock2.setTimer,
    clearTimer: clock2.clearTimer,
    online: true,
    context: { eligible: true, visible: true, suppressed: true },
  })
  sign2.setOnline(false)
  sign2.setOnline(true)
  const r2: Receipt = { n: 1, current: true }
  sign2.onReceipt(r2)
  sign2.onConfirmed()
  sign2.onApplied(r2, true)
  await clock2.advance(3_500)
  sign2.setContext(LIVE)
  expect(sign2.state()).toBeNull()
})

test('regression: first load offline before any receipt clears cleanly when server confirmation arrives last', async () => {
  const clock1 = createClock()
  const sign1 = createSyncSign({
    now: clock1.now,
    setTimer: clock1.setTimer,
    clearTimer: clock1.clearTimer,
    online: false,
    context: { eligible: true, visible: true, suppressed: true },
  })
  sign1.setOnline(true)
  const r1: Receipt = { n: 1, current: true }
  sign1.onReceipt(r1)
  sign1.onApplied(r1, true)
  await clock1.advance(3_500)
  sign1.setContext(LIVE)
  expectView(sign1.state(), 'unconfirmed', SYNC_SIGN_TEXT.unconfirmed, ' 3s')
  sign1.onConfirmed()
  expectView(sign1.state(), 'checked', 'Synced in 3s', '')

  const clock2 = createClock()
  const sign2 = createSyncSign({
    now: clock2.now,
    setTimer: clock2.setTimer,
    clearTimer: clock2.clearTimer,
    online: true,
    context: { eligible: true, visible: true, suppressed: true },
  })
  sign2.setOnline(false)
  sign2.setOnline(true)
  const r2: Receipt = { n: 1, current: true }
  sign2.onReceipt(r2)
  sign2.onApplied(r2, true)
  sign2.onConfirmed()
  await clock2.advance(3_500)
  sign2.setContext(LIVE)
  expect(sign2.state()).toBeNull()
})

test('green requires confirmsServer on latest applied receipt and consumes the reason once when vetoed', async () => {
  let workChecks = 0
  const decisions: SyncSignGreenDecision[] = []
  const { clock, sign, history, nextReceipt } = makeSettled(
    true,
    () => {
      workChecks++
      return true
    },
    d => decisions.push(d),
  )

  // Local write overlay applies with confirmsServer = false (hasPendingWrites)
  const overlay = nextReceipt(false)
  sign.onApplied(overlay, false)

  // Wake completes while latest applied receipt did NOT confirm the server -> receipt-blocked without evaluating work
  const wakeAt = clock.now()
  const wake = deferred()
  sign.onWakeStart(wake.promise)
  await clock.advance(320)
  wake.resolve()
  await clock.flushMicrotasks()
  sign.onSnapshotsInSync()
  expect(sign.state()).toBeNull()
  expect(workChecks).toBe(0)
  expect(decisions).toEqual([{ wakeAt, delayMs: 320, result: 'receipt-blocked', waitActive: false, wakeSaves: 'unknown' }])

  // Ordinary acknowledgement settling later must NOT replay the consumed wake reason or emit a second decision
  const ack = nextReceipt(false)
  sign.onApplied(ack, true)
  await clock.advance(5_000)
  expect(sign.state()).toBeNull()
  expect(history).toEqual([])
  expect(workChecks).toBe(0)
  expect(decisions).toHaveLength(1)
  expect(clock.activeCount()).toBe(0)
})

test('green lazy veto callback suppresses green once and is not replayed on ordinary settlement', async () => {
  let dirty = true
  let checks = 0
  const decisions: SyncSignGreenDecision[] = []
  const { clock, sign, history, nextReceipt } = makeSettled(
    true,
    () => {
      checks++
      return dirty
    },
    d => decisions.push(d),
  )

  const wakeAt = clock.now()
  const wake = deferred()
  sign.onWakeStart(wake.promise)
  await clock.advance(200)
  wake.resolve()
  await clock.flushMicrotasks()
  sign.onSnapshotsInSync()
  expect(checks).toBe(1)
  expect(sign.state()).toBeNull()
  expect(decisions).toEqual([{ wakeAt, delayMs: 200, result: 'work-blocked', waitActive: false, wakeSaves: 'unknown' }])

  // Clearing dirty work + repeat callbacks or ordinary receipt must NOT flash green or emit a second decision
  dirty = false
  sign.onConfirmed()
  sign.setOnline(true)
  sign.setContext(LIVE)
  const ack = nextReceipt(false)
  sign.onApplied(ack, true)
  await clock.advance(5_000)
  expect(checks).toBe(1)
  expect(sign.state()).toBeNull()
  expect(history).toEqual([])
  expect(decisions).toHaveLength(1)
})

test('hidden or suppressed success is consumed without replay, and green cancels cleanly without skipping next 500 ms grace', async () => {
  const decisions: SyncSignGreenDecision[] = []
  let workChecks = 0
  const { clock, sign, history, nextReceipt } = makeSettled(
    true,
    () => {
      workChecks++
      return false
    },
    d => decisions.push(d),
  )

  // Hidden wake completion never shows, never evaluates work, and never replays on return
  sign.setContext({ ...LIVE, visible: false })
  const hiddenAt = clock.now()
  const hiddenWake = deferred()
  sign.onWakeStart(hiddenWake.promise)
  await clock.advance(40)
  hiddenWake.resolve()
  await clock.flushMicrotasks()
  sign.onSnapshotsInSync()
  expect(sign.state()).toBeNull()
  expect(workChecks).toBe(0)
  expect(decisions.splice(0)).toEqual([{ wakeAt: hiddenAt, delayMs: 40, result: 'display-blocked', waitActive: false, wakeSaves: 'unknown' }])
  sign.setContext(LIVE)
  expect(sign.state()).toBeNull()
  expect(history).toEqual([])
  expect(decisions).toEqual([])

  // Hidden cache-to-server recovery after a shown warning never replays on return
  nextReceipt(true)
  await clock.advance(SYNC_SIGN_DELAY_MS)
  expectView(sign.state(), 'checking', SYNC_SIGN_TEXT.checking, '')
  sign.setContext({ ...LIVE, visible: false })
  expect(sign.state()).toBeNull()
  sign.onApplied(nextReceipt(false), true)
  sign.setContext(LIVE)
  expect(sign.state()).toBeNull()

  // Active green: repeat callbacks do NOT extend expiry; fresh wake cancels green and keeps 500 ms grace
  const w1 = deferred()
  sign.onWakeStart(w1.promise)
  w1.resolve()
  await clock.flushMicrotasks()
  sign.onSnapshotsInSync()
  expectView(sign.state(), 'checked', 'Synced in <1s', '')
  await clock.advance(1_500)
  sign.onConfirmed()
  sign.setOnline(true)
  sign.setContext(LIVE)
  sign.onSnapshotsInSync()
  await clock.advance(499)
  expectView(sign.state(), 'checked', 'Synced in <1s', '')
  await clock.advance(1)
  expect(sign.state()).toBeNull()

  expect(decisions.splice(0)).toEqual([{ wakeAt: expect.any(Number), delayMs: 0, result: 'shown', waitActive: false, wakeSaves: 'unknown' }])

  // Fresh wake while green is showing MUST wait the full 500 ms grace (not count green as a prior warning)
  const w2 = deferred()
  sign.onWakeStart(w2.promise)
  w2.resolve()
  await clock.flushMicrotasks()
  sign.onSnapshotsInSync()
  expectView(sign.state(), 'checked', 'Synced in <1s', '')

  const w3 = deferred()
  sign.onWakeStart(w3.promise)
  expect(sign.state()).toBeNull()
  await clock.advance(SYNC_SIGN_DELAY_MS - 1)
  expect(sign.state()).toBeNull()
  await clock.advance(1)
  expectView(sign.state(), 'checking', SYNC_SIGN_TEXT.checking, '')
  w3.resolve()
  await clock.flushMicrotasks()
  sign.onSnapshotsInSync()
  expectView(sign.state(), 'checked', 'Synced in <1s', '')

  // Hide, suppression, fresh receipt, account change, recovery, stop all cancel active green immediately
  sign.setContext({ ...LIVE, visible: false })
  expect(sign.state()).toBeNull()
  sign.setContext(LIVE)
  expect(sign.state()).toBeNull()

  // Dedicated checks for each cancellation trigger on active green
  const cancelCases: Array<{ name: string; trigger: (s: ReturnType<typeof makeSettled>['sign'], next: ReturnType<typeof makeSettled>['nextReceipt']) => void }> = [
    { name: 'suppression', trigger: s => s.setContext({ ...LIVE, suppressed: true }) },
    { name: 'fresh receipt', trigger: (_s, next) => { next(false) } },
    { name: 'account change', trigger: s => s.onAccountChange() },
    { name: 'recovery', trigger: s => s.onRecovery() },
    { name: 'stop', trigger: s => s.onStop() },
    { name: 'offline', trigger: s => s.setOnline(false) },
  ]
  for (const tc of cancelCases) {
    const { clock: c, sign: s, nextReceipt: next } = makeSettled()
    const w = deferred()
    s.onWakeStart(w.promise)
    w.resolve()
    await c.flushMicrotasks()
    s.onSnapshotsInSync()
    expectView(s.state(), 'checked', 'Synced in <1s', '')
    tc.trigger(s, next)
    expect(s.state()?.kind ?? null, `${tc.name} cancels active green`).not.toBe('checked')
  }
})

test('cache-to-server recovery without browser offline/online confirms green only if shown, and even after warning dismissal', async () => {
  // Fast cache blip (< 500 ms, never shown) -> no green
  const { clock: c1, sign: s1, history: h1, nextReceipt: n1 } = makeSettled()
  n1(true)
  await c1.advance(250)
  s1.onApplied(n1(false), true)
  expect(s1.state()).toBeNull()
  expect(h1).toEqual([])

  // Shown cache drop -> dismissed -> recovers -> still confirms green with total wait
  const { clock: c2, sign: s2, nextReceipt: n2 } = makeSettled()
  n2(true)
  await c2.advance(SYNC_SIGN_DELAY_MS)
  expectView(s2.state(), 'checking', SYNC_SIGN_TEXT.checking, '')
  await c2.advance(500) // 1 s
  expectView(s2.state(), 'checking', SYNC_SIGN_TEXT.checking, ' 1s')
  s2.dismiss(s2.state()!)
  expect(s2.state()).toBeNull()
  await c2.advance(1_500) // 2.5 s total
  s2.onApplied(n2(false), true)
  expectView(s2.state(), 'checked', 'Synced in 2s', '')
  await c2.advance(SYNC_SIGN_CHECKED_MS)
  expect(s2.state()).toBeNull()
})

test('elapsed formatting, frozen value at success, 3 s/minute/hour boundaries, late ticks, and single timer', async () => {
  const { clock, sign } = makeSettled()

  const wake = deferred()
  sign.onWakeStart(wake.promise)
  await clock.advance(SYNC_SIGN_DELAY_MS)
  expectView(sign.state(), 'checking', SYNC_SIGN_TEXT.checking, '')
  expect(clock.activeCount()).toBe(1)

  await clock.advance(499) // 999 ms
  expectView(sign.state(), 'checking', SYNC_SIGN_TEXT.checking, '')
  await clock.advance(1) // 1_000 ms
  expectView(sign.state(), 'checking', SYNC_SIGN_TEXT.checking, ' 1s')
  await clock.advance(1_000) // 2_000 ms
  expectView(sign.state(), 'checking', SYNC_SIGN_TEXT.checking, ' 2s')
  // 3 s escalates directly to unconfirmed ("Checking… 3s/4s" never occurs)
  await clock.advance(1_000) // 3_000 ms
  expectView(sign.state(), 'unconfirmed', SYNC_SIGN_TEXT.unconfirmed, ' 3s')

  // 59 s -> 1 m boundary, then timer sleeps full 60 s per minute
  await clock.advance(56_999) // 59_999 ms
  expectView(sign.state(), 'unconfirmed', SYNC_SIGN_TEXT.unconfirmed, ' 59s')
  await clock.advance(1) // 60_000 ms -> 1m
  expectView(sign.state(), 'unconfirmed', SYNC_SIGN_TEXT.unconfirmed, ' 1m')
  expect(clock.activeCount()).toBe(1)
  expect(clock.activeDeadlines()).toEqual([clock.now() + 60_000])

  // 59 m -> 1 h boundary, then timer sleeps full 1 h
  await clock.advance(58 * 60_000 + 59_999) // 3_599_999 ms
  expectView(sign.state(), 'unconfirmed', SYNC_SIGN_TEXT.unconfirmed, ' 59m')
  await clock.advance(1) // 3_600_000 ms -> 1h
  expectView(sign.state(), 'unconfirmed', SYNC_SIGN_TEXT.unconfirmed, ' 1h')
  expect(clock.activeCount()).toBe(1)
  expect(clock.activeDeadlines()).toEqual([clock.now() + 3_600_000])

  // 2 h boundary
  await clock.advance(3_600_000)
  expectView(sign.state(), 'unconfirmed', SYNC_SIGN_TEXT.unconfirmed, ' 2h')

  // Frozen value at success: stays "Synced in 2h" across clock advances and repeat callbacks
  const dec: SyncSignGreenDecision[] = []
  const { clock: c2, sign: s2 } = makeSettled(true, undefined, d => dec.push(d))
  const at2 = c2.now()
  const w2 = deferred()
  s2.onWakeStart(w2.promise)
  await c2.advance(15_400)
  expectView(s2.state(), 'unconfirmed', SYNC_SIGN_TEXT.unconfirmed, ' 15s')
  w2.resolve()
  await c2.flushMicrotasks()
  s2.onSnapshotsInSync()
  expectView(s2.state(), 'checked', 'Synced in 15s', '')
  expect(dec).toEqual([{ wakeAt: at2, delayMs: 15_400, result: 'shown', waitActive: true, wakeSaves: 'unknown' }])
  await c2.advance(1_500) // now 16.9 s since episode start, still frozen at 15s!
  s2.onConfirmed()
  s2.setContext(LIVE)
  expectView(s2.state(), 'checked', 'Synced in 15s', '')
  await c2.advance(500)
  expect(s2.state()).toBeNull()

  // Late tick skips missed seconds and schedules exact next unit boundary
  const { clock: c3, sign: s3 } = makeSettled()
  const start3 = c3.now()
  const w3 = deferred()
  s3.onWakeStart(w3.promise)
  await c3.advance(SYNC_SIGN_DELAY_MS)
  expectView(s3.state(), 'checking', SYNC_SIGN_TEXT.checking, '')
  // Next tick armed for start3 + 1_000, but fires late at start3 + 2_400
  await c3.jumpAndFireNext(start3 + 2_400)
  expectView(s3.state(), 'checking', SYNC_SIGN_TEXT.checking, ' 2s')
  expect(c3.activeDeadlines()).toEqual([start3 + 3_000])
  // Next tick fires late at start3 + 65_200 -> skips directly to 1m, next boundary 2m
  await c3.jumpAndFireNext(start3 + 65_200)
  expectView(s3.state(), 'unconfirmed', SYNC_SIGN_TEXT.unconfirmed, ' 1m')
  expect(c3.activeDeadlines()).toEqual([start3 + 120_000])
})

test('cosmetic ticks stop while hidden or dismissed, while escalation and press/dismiss matching hold', async () => {
  const { clock, sign, nextReceipt } = makeSettled()

  // Start a cache drop (no wake, so hiding does not immediately flip to unconfirmed)
  nextReceipt(true)
  await clock.advance(1_000)
  expectView(sign.state(), 'checking', SYNC_SIGN_TEXT.checking, ' 1s')
  expect(clock.activeCount()).toBe(1)

  // Hiding stops cosmetic ticks (zero timers) and pauses displayed wait while returning escalates from check clock
  sign.setContext({ ...LIVE, visible: false })
  expect(sign.state()).toBeNull()
  expect(clock.activeCount()).toBe(0)
  await clock.advance(2_500) // 2.5 s hidden (excluded from displayed wait; check clock reaches 3.5 s)
  expect(clock.activeCount()).toBe(0)
  sign.setContext(LIVE)
  expectView(sign.state(), 'unconfirmed', SYNC_SIGN_TEXT.unconfirmed, ' 1s')

  // Dismissing unconfirmed stops cosmetic ticks (zero timers) and ignores routine recomputation
  const uncState = sign.state()!
  sign.dismiss(uncState)
  expect(sign.state()).toBeNull()
  expect(clock.activeCount()).toBe(0)
  sign.onConfirmed()
  sign.setOnline(true)
  sign.setContext(LIVE)
  nextReceipt(true) // still in cache, same episode
  expect(sign.state()).toBeNull()
  expect(clock.activeCount()).toBe(0)

  // Resolution still confirms green with the carried visible wait even though warning was dismissed
  sign.onApplied(nextReceipt(false), true)
  expectView(sign.state(), 'checked', 'Synced in 1s', '')
  // Dismissing green ends it immediately and clears the timer
  sign.dismiss(sign.state()!)
  expect(sign.state()).toBeNull()
  expect(clock.activeCount()).toBe(0)

  // Dismissing neutral waiting stops timers, ignores routine recomputation, and survives 3 s yellow
  const w1 = deferred()
  sign.onWakeStart(w1.promise)
  await clock.advance(1_000)
  const pressedAt1s = sign.state()!
  expectView(pressedAt1s, 'checking', 'Waiting for sync…', ' 1s', false)

  // Press spanning a tick (1s -> 2s) keeps the same episode & message and STILL dismisses
  await clock.advance(1_000)
  expectView(sign.state(), 'checking', 'Waiting for sync…', ' 2s', false)
  expect(sign.state()!.episode).toBe(pressedAt1s.episode)
  sign.dismiss(pressedAt1s)
  expect(sign.state()).toBeNull()
  expect(clock.activeCount()).toBe(0)
  // Routine recomputation and crossing 3 s into yellow must NOT revive dismissed waiting
  sign.onConfirmed()
  sign.setContext(LIVE)
  sign.setOnline(true)
  await clock.advance(2_000) // 4 s total (past 3 s yellow threshold)
  expect(sign.state()).toBeNull()
  expect(clock.activeCount()).toBe(0)

  // Subsequent rejection of the current attempt DOES resurface the bar in orange with running count
  w1.reject(Object.assign(new Error('unavailable'), { code: 'unavailable' }))
  await clock.flushMicrotasks()
  expectView(sign.state(), 'unconfirmed', 'Waiting for sync…', ' 4s', true)

  // Press spanning neutral -> yellow (same message) DOES dismiss; press spanning waiting -> orange rejection DOES NOT
  const w2 = deferred()
  sign.onWakeStart(w2.promise)
  expectView(sign.state(), 'checking', 'Waiting for sync…', ' 4s', false)
  const pressedNeutral = sign.state()!
  await clock.advance(SYNC_SIGN_UNCONFIRMED_MS)
  expectView(sign.state(), 'unconfirmed', 'Waiting for sync…', ' 7s', false)
  sign.dismiss(pressedNeutral)
  expect(sign.state()).toBeNull()

  const w3 = deferred()
  sign.onWakeStart(w3.promise)
  await clock.advance(SYNC_SIGN_DELAY_MS)
  const pressedWaiting = sign.state()!
  expectView(pressedWaiting, 'checking', 'Waiting for sync…', '', false)
  w3.reject(new Error('unavailable'))
  await clock.flushMicrotasks()
  expectView(sign.state(), 'unconfirmed', 'Waiting for sync…', '', true)
  sign.dismiss(pressedWaiting)
  expectView(sign.state(), 'unconfirmed', 'Waiting for sync…', '', true)

  // Dismissing offline hides it across routine recomputation and resets on online
  sign.setOnline(false)
  expectView(sign.state(), 'offline', SYNC_SIGN_TEXT.offline, '')
  sign.dismiss(sign.state()!)
  expect(sign.state()).toBeNull()
  nextReceipt(true)
  sign.setContext(LIVE)
  expect(sign.state()).toBeNull()
  sign.setOnline(true)
  expectView(sign.state(), 'checking', SYNC_SIGN_TEXT.checking, '')
})

test('dismissing Sync stopped stays hidden on routine updates and returns on the next foreground return', async () => {
  const { clock, sign, nextReceipt } = makeSettled()

  sign.onStop()
  expectView(sign.state(), 'stopped', SYNC_SIGN_TEXT.stopped, '')
  const firstStopped = sign.state()!
  sign.dismiss(firstStopped)
  expect(sign.state()).toBeNull()
  expect(clock.activeCount()).toBe(0)

  // Routine recomputations and suppression toggle without hide do NOT bring Sync stopped back
  sign.setContext(LIVE)
  sign.setOnline(false)
  sign.setOnline(true)
  nextReceipt(true)
  sign.setContext({ ...LIVE, suppressed: true })
  sign.setContext(LIVE)
  expect(sign.state()).toBeNull()

  // Foreground return (visible false -> true) DOES show Sync stopped again (new episode)
  sign.setContext({ ...LIVE, visible: false })
  expect(sign.state()).toBeNull()
  sign.setContext(LIVE)
  expectView(sign.state(), 'stopped', SYNC_SIGN_TEXT.stopped, '')
  expect(sign.state()!.episode).toBeGreaterThan(firstStopped.episode)
  // Stale target from before foreground return cannot dismiss the returned Sync stopped
  sign.dismiss(firstStopped)
  expectView(sign.state(), 'stopped', SYNC_SIGN_TEXT.stopped, '')
})

test('replacing a later armed deadline on the single timer and coalescing overlapping green reasons', async () => {
  const { clock, sign, history } = makeSettled()

  // At 60 s (1m), timer sleeps 60 s until 120 s; a fresh wake replaces that later deadline with an earlier 500 ms / 1 s one
  const w1 = deferred()
  sign.onWakeStart(w1.promise)
  const t0 = clock.now()
  await clock.advance(60_000)
  expectView(sign.state(), 'unconfirmed', 'Waiting for sync…', ' 1m', false)
  expect(clock.activeDeadlines()).toEqual([t0 + 120_000])

  // Fresh wake resets episodeAt (past 3 s), carries 1m displayed wait, and replaces the 120 s tick with the earlier 3 s escalation deadline
  const w2 = deferred()
  const t2 = clock.now()
  sign.onWakeStart(w2.promise)
  expectView(sign.state(), 'checking', 'Waiting for sync…', ' 1m', false)
  expect(clock.activeCount()).toBe(1)
  expect(clock.activeDeadlines()).toEqual([t2 + SYNC_SIGN_UNCONFIRMED_MS])
  await clock.advance(1_000)
  expectView(sign.state(), 'checking', 'Waiting for sync…', ' 1m', false)

  // Dismissing waiting before 3 s clears timer and carry; a fresh overlapping visible wake BEFORE 3 s inherits episodeAt
  sign.dismiss(sign.state()!)
  expect(sign.state()).toBeNull()
  expect(clock.activeCount()).toBe(0)
  await clock.advance(200)
  const w2b = deferred()
  sign.onWakeStart(w2b.promise)
  expectView(sign.state(), 'checking', 'Waiting for sync…', ' 1s', false)
  expect(clock.activeDeadlines()).toEqual([t2 + 2_000])

  // Overlapping reasons (wake + offline + online + unconfirmed) coalesce into one single green confirmation with carried wait
  sign.setOnline(false)
  expectView(sign.state(), 'offline', SYNC_SIGN_TEXT.offline, '')
  sign.setOnline(true)
  await clock.advance(SYNC_SIGN_UNCONFIRMED_MS)
  expectView(sign.state(), 'unconfirmed', SYNC_SIGN_TEXT.unconfirmed, ' 3s')
  const w3 = deferred()
  sign.onWakeStart(w3.promise)
  history.length = 0
  w3.resolve()
  await clock.flushMicrotasks()
  sign.onSnapshotsInSync()
  expectView(sign.state(), 'checked', 'Synced in 3s', '')
  await clock.advance(SYNC_SIGN_CHECKED_MS)
  expect(sign.state()).toBeNull()
  expect(history.filter(s => s?.kind === 'checked')).toHaveLength(1)
  expect(clock.activeCount()).toBe(0)
})

test('waiting wording, three shades, rejection flag lifecycle, and short return with stale answer or stale rejection', async () => {
  expect(SYNC_SIGN_TEXT.checking).toBe('Waiting for sync…')
  expect(SYNC_SIGN_TEXT.unconfirmed).toBe('Waiting for sync…')
  expect(SYNC_SIGN_TEXT.offline).toBe('Offline · edits may be unsent')
  expect(SYNC_SIGN_TEXT.stopped).toBe('Sync stopped')

  const { clock, sign, nextReceipt } = makeSettled()

  // 1. Hide during a pending wake is NOT a rejection: short return shows yellow (rejected === false),
  //    and neither a stale answer nor a stale rejection flips it to orange or clears it
  const wHideAns = deferred()
  sign.onWakeStart(wHideAns.promise)
  await clock.advance(300)
  sign.setContext({ ...LIVE, visible: false })
  await clock.advance(1_000)
  sign.setContext(LIVE)
  expectView(sign.state(), 'unconfirmed', 'Waiting for sync…', '', false)
  wHideAns.resolve()
  await clock.flushMicrotasks()
  sign.onSnapshotsInSync()
  expectView(sign.state(), 'unconfirmed', 'Waiting for sync…', '', false)

  // Same with a stale rejection after hide during a pending wake: MUST stay yellow (never orange)
  const wHideRej = deferred()
  sign.onWakeStart(wHideRej.promise)
  await clock.advance(200)
  sign.setContext({ ...LIVE, visible: false })
  await clock.advance(1_000)
  sign.setContext(LIVE)
  expectView(sign.state(), 'unconfirmed', 'Waiting for sync…', '', false)
  wHideRej.reject(new Error('unavailable'))
  await clock.flushMicrotasks()
  expectView(sign.state(), 'unconfirmed', 'Waiting for sync…', '', false)

  // 2. Superseded wake's late rejection never sets rejected on the replacement check
  const wOld = deferred()
  sign.onWakeStart(wOld.promise)
  const wNew = deferred()
  sign.onWakeStart(wNew.promise)
  wOld.reject(new Error('stale'))
  await clock.flushMicrotasks()
  expectView(sign.state(), 'checking', 'Waiting for sync…', '', false)
  await clock.advance(SYNC_SIGN_UNCONFIRMED_MS)
  expectView(sign.state(), 'unconfirmed', 'Waiting for sync…', ' 3s', false)

  // 3. Rejection of current attempt sets orange (keeping carried visible wait), and a new episode clears rejected
  const wRej1 = deferred()
  sign.onWakeStart(wRej1.promise)
  await clock.advance(1_200)
  wRej1.reject(new Error('unavailable'))
  await clock.flushMicrotasks()
  expectView(sign.state(), 'unconfirmed', 'Waiting for sync…', ' 4s', true)

  // Offline -> online starts a new episode and clears both carry and rejected (stays neutral, then yellow at 3 s)
  sign.setOnline(false)
  expectView(sign.state(), 'offline', SYNC_SIGN_TEXT.offline, '', false)
  sign.setOnline(true)
  expectView(sign.state(), 'checking', 'Waiting for sync…', '', false)
  await clock.advance(SYNC_SIGN_UNCONFIRMED_MS)
  expectView(sign.state(), 'unconfirmed', 'Waiting for sync…', ' 3s', false)

  // Rejection cleared by fresh wake (carries 3 s wait; stalling 3 s more shows yellow at 6 s, NOT orange)
  const wRej2 = deferred()
  sign.onWakeStart(wRej2.promise)
  wRej2.reject(new Error('unavailable'))
  await clock.flushMicrotasks()
  expectView(sign.state(), 'unconfirmed', 'Waiting for sync…', ' 3s', true)

  const wFresh = deferred()
  sign.onWakeStart(wFresh.promise)
  expectView(sign.state(), 'checking', 'Waiting for sync…', ' 3s', false)
  await clock.advance(SYNC_SIGN_UNCONFIRMED_MS)
  expectView(sign.state(), 'unconfirmed', 'Waiting for sync…', ' 6s', false)

  // Rejection leaves wakeState idle so cache-to-server recovery resolves with total carried wait and clears rejected
  const wRej3 = deferred()
  sign.onWakeStart(wRej3.promise)
  await clock.advance(2_000)
  wRej3.reject(new Error('unavailable'))
  await clock.flushMicrotasks()
  expectView(sign.state(), 'unconfirmed', 'Waiting for sync…', ' 8s', true)
  nextReceipt(true)
  sign.onApplied(nextReceipt(false), true)
  expectView(sign.state(), 'checked', 'Synced in 8s', '', false)
  await clock.advance(SYNC_SIGN_CHECKED_MS)
  expect(sign.state()).toBeNull()

  // Next unrelated slow episode escalates to yellow (rejected stays cleared)
  nextReceipt(true)
  await clock.advance(SYNC_SIGN_UNCONFIRMED_MS)
  expectView(sign.state(), 'unconfirmed', 'Waiting for sync…', ' 3s', false)
})

test('dismissing neutral waiting after 3 s resets episodeAt on a subsequent fresh wake without a hidden 3 s timer', async () => {
  const { clock, sign } = makeSettled()

  const w1 = deferred()
  sign.onWakeStart(w1.promise)
  await clock.advance(1_000)
  expectView(sign.state(), 'checking', 'Waiting for sync…', ' 1s', false)
  sign.dismiss(sign.state()!)
  expect(sign.state()).toBeNull()
  expect(clock.activeCount()).toBe(0)

  // Advance past 3 s while dismissed: still silent, zero timers
  await clock.advance(3_500) // 4.5 s total
  expect(sign.state()).toBeNull()
  expect(clock.activeCount()).toBe(0)

  // Fresh wake after 3 s resets episodeAt to now (does NOT inherit the 4.5 s elapsed and jump to yellow)
  const w2 = deferred()
  sign.onWakeStart(w2.promise)
  expect(sign.state()).toBeNull() // 500 ms grace since previous bar was dismissed
  await clock.advance(SYNC_SIGN_DELAY_MS)
  expectView(sign.state(), 'checking', 'Waiting for sync…', '', false)
  w2.resolve()
  await clock.flushMicrotasks()
  sign.onSnapshotsInSync()
  expectView(sign.state(), 'checked', 'Synced in <1s', '', false)
})


test('carried wait: pauses on hide and resumes on both sides of 20 s (fresh check, no-read return, stale completion, pre-label time, and second hide)', async () => {
  // 1. >= 20 s away with fresh check in route order (setOnline -> onWakeStart -> setContext):
  //    20.3 s wait + 20 s away + 250 ms confirm -> Synced in 20s (not <1s, not 40s)
  {
    const { clock, sign } = makeSettled()
    const w1 = deferred()
    sign.onWakeStart(w1.promise)
    await clock.advance(20_300)
    expectView(sign.state(), 'unconfirmed', 'Waiting for sync…', ' 20s', false)

    sign.setContext({ ...LIVE, visible: false })
    expect(sign.state()).toBeNull()
    expect(clock.activeCount()).toBe(0)
    await clock.advance(20_000) // away 20 s (not counted)

    // Route order on return: setOnline(true), onWakeStart(w2) while !visible, then setContext(LIVE)
    sign.setOnline(true)
    const w2 = deferred()
    sign.onWakeStart(w2.promise)
    sign.setContext(LIVE)
    expect(sign.state()).toBeNull() // fresh attempt keeps its own 500 ms grace

    // Stale completion of w1 is ignored
    w1.resolve()
    await clock.flushMicrotasks()
    sign.onSnapshotsInSync()
    expect(sign.state()).toBeNull()

    await clock.advance(250)
    w2.resolve()
    await clock.flushMicrotasks()
    sign.onSnapshotsInSync()
    expectView(sign.state(), 'checked', 'Synced in 20s', '', false)
    await clock.advance(1_500)
    expectView(sign.state(), 'checked', 'Synced in 20s', '', false) // stays frozen
    await clock.advance(500)
    expect(sign.state()).toBeNull()
    expect(clock.activeCount()).toBe(0)
  }

  // 2. >= 20 s away with fresh check that stalls past 500 ms and 3 s:
  //    fresh 500 ms grace, carried count shown in neutral, ticks on carried boundary, escalates to yellow at +3 s
  {
    const { clock, sign } = makeSettled()
    const w1 = deferred()
    sign.onWakeStart(w1.promise)
    await clock.advance(20_300)
    expectView(sign.state(), 'unconfirmed', 'Waiting for sync…', ' 20s', false)

    sign.setContext({ ...LIVE, visible: false })
    await clock.advance(20_000)

    const tRet = clock.now()
    sign.setOnline(true)
    const w2 = deferred()
    sign.onWakeStart(w2.promise)
    sign.setContext(LIVE)
    expect(sign.state()).toBeNull()
    expect(clock.activeCount()).toBe(1)
    expect(clock.activeDeadlines()).toEqual([tRet + SYNC_SIGN_DELAY_MS])

    await clock.advance(SYNC_SIGN_DELAY_MS - 1)
    expect(sign.state()).toBeNull()
    await clock.advance(1) // +500 ms -> 20_800 ms displayed
    expectView(sign.state(), 'checking', 'Waiting for sync…', ' 20s', false)
    expect(clock.activeCount()).toBe(1)
    expect(clock.activeDeadlines()).toEqual([tRet + 700]) // 21s tick

    await clock.advance(200) // +700 ms -> 21s
    expectView(sign.state(), 'checking', 'Waiting for sync…', ' 21s', false)
    await clock.advance(2_000) // +2_700 ms -> 23s; next tick is +3_700, earlier 3 s check threshold is +3_000
    expectView(sign.state(), 'checking', 'Waiting for sync…', ' 23s', false)
    expect(clock.activeCount()).toBe(1)
    expect(clock.activeDeadlines()).toEqual([tRet + SYNC_SIGN_UNCONFIRMED_MS])

    await clock.advance(299) // +2_999 ms: still neutral
    expectView(sign.state(), 'checking', 'Waiting for sync…', ' 23s', false)
    await clock.advance(1) // +3_000 ms: escalates to yellow at fresh attempt's 3 s threshold
    expectView(sign.state(), 'unconfirmed', 'Waiting for sync…', ' 23s', false)
    expect(clock.activeCount()).toBe(1)
    expect(clock.activeDeadlines()).toEqual([tRet + 3_700])

    await clock.advance(700) // +3_700 ms -> 24s
    expectView(sign.state(), 'unconfirmed', 'Waiting for sync…', ' 24s', false)
    w2.resolve()
    await clock.flushMicrotasks()
    sign.onSnapshotsInSync()
    expectView(sign.state(), 'checked', 'Synced in 24s', '', false)
    await clock.advance(SYNC_SIGN_CHECKED_MS)
    expect(sign.state()).toBeNull()
  }

  // 3. < 20 s away (19 s) without fresh check + stale completion of invalidated wake + cache-to-current recovery:
  //    resumes at 20s (not 39s), stale answer/rejection ignored, recovery reads Synced in 20s
  {
    const { clock, sign, nextReceipt } = makeSettled()
    const w1 = deferred()
    sign.onWakeStart(w1.promise)
    await clock.advance(20_300)
    expectView(sign.state(), 'unconfirmed', 'Waiting for sync…', ' 20s', false)

    sign.setContext({ ...LIVE, visible: false })
    await clock.advance(10_000)
    w1.resolve() // stale while hidden
    await clock.flushMicrotasks()
    sign.onSnapshotsInSync()
    await clock.advance(9_000) // total 19 s away (< 20 s)

    sign.setOnline(true)
    sign.setContext(LIVE)
    expectView(sign.state(), 'unconfirmed', 'Waiting for sync…', ' 20s', false)
    sign.onSnapshotsInSync() // stale in-sync cannot clear
    expectView(sign.state(), 'unconfirmed', 'Waiting for sync…', ' 20s', false)

    await clock.advance(250) // 20_550 ms total visible
    nextReceipt(true)
    sign.onApplied(nextReceipt(false), true)
    expectView(sign.state(), 'checked', 'Synced in 20s', '', false)
    await clock.advance(SYNC_SIGN_CHECKED_MS)
    expect(sign.state()).toBeNull()
  }

  // 4. < 20 s away (2 s) WITH a fresh check (interrupted long probe re-running): carries 20 s -> Synced in 20s
  {
    const { clock, sign } = makeSettled()
    const w1 = deferred()
    sign.onWakeStart(w1.promise)
    await clock.advance(20_300)
    sign.setContext({ ...LIVE, visible: false })
    await clock.advance(2_000)

    sign.setOnline(true)
    const w2 = deferred()
    sign.onWakeStart(w2.promise)
    sign.setContext(LIVE)
    expect(sign.state()).toBeNull()
    await clock.advance(250)
    w2.resolve()
    await clock.flushMicrotasks()
    sign.onSnapshotsInSync()
    expectView(sign.state(), 'checked', 'Synced in 20s', '', false)
    await clock.advance(SYNC_SIGN_CHECKED_MS)
    expect(sign.state()).toBeNull()
  }

  // 5. Keeps time already counted before the first label appeared (< 500 ms before hide)
  {
    const { clock, sign } = makeSettled()
    const w1 = deferred()
    sign.onWakeStart(w1.promise)
    await clock.advance(400) // still inside 500 ms grace: first label has not appeared
    expect(sign.state()).toBeNull()
    sign.setContext({ ...LIVE, visible: false })
    await clock.advance(20_000)

    const w2 = deferred()
    sign.onWakeStart(w2.promise)
    sign.setContext(LIVE)
    expect(sign.state()).toBeNull()
    await clock.advance(SYNC_SIGN_DELAY_MS - 1)
    expect(sign.state()).toBeNull()
    await clock.advance(1) // +500 ms -> 900 ms total visible (< 1 s)
    expectView(sign.state(), 'checking', 'Waiting for sync…', '', false)
    await clock.advance(100) // +600 ms -> 1_000 ms total visible -> 1s
    expectView(sign.state(), 'checking', 'Waiting for sync…', ' 1s', false)
    w2.resolve()
    await clock.flushMicrotasks()
    sign.onSnapshotsInSync()
    expectView(sign.state(), 'checked', 'Synced in 1s', '', false)
    await clock.advance(SYNC_SIGN_CHECKED_MS)
    expect(sign.state()).toBeNull()
  }

  // 6. Second (and third) hide across mixed fresh-check and no-read returns excludes every hidden interval
  {
    const { clock, sign } = makeSettled()
    const w1 = deferred()
    sign.onWakeStart(w1.promise)
    await clock.advance(10_400)
    expectView(sign.state(), 'unconfirmed', 'Waiting for sync…', ' 10s', false)

    // Hide #1: 20 s away -> return with fresh w2 -> wait 5 s visibly (15.4 s total visible)
    sign.setContext({ ...LIVE, visible: false })
    await clock.advance(20_000)
    const w2 = deferred()
    sign.onWakeStart(w2.promise)
    sign.setContext(LIVE)
    expect(sign.state()).toBeNull()
    await clock.advance(SYNC_SIGN_DELAY_MS)
    expectView(sign.state(), 'checking', 'Waiting for sync…', ' 10s', false)
    await clock.advance(SYNC_SIGN_UNCONFIRMED_MS - SYNC_SIGN_DELAY_MS)
    expectView(sign.state(), 'unconfirmed', 'Waiting for sync…', ' 13s', false)
    await clock.advance(2_000)
    expectView(sign.state(), 'unconfirmed', 'Waiting for sync…', ' 15s', false)

    // Hide #2: 30 s away -> return WITHOUT fresh read -> immediately yellow 15s -> wait 600 ms (16.0 s visible)
    sign.setContext({ ...LIVE, visible: false })
    await clock.advance(30_000)
    sign.setContext(LIVE)
    expectView(sign.state(), 'unconfirmed', 'Waiting for sync…', ' 15s', false)
    await clock.advance(600)
    expectView(sign.state(), 'unconfirmed', 'Waiting for sync…', ' 16s', false)

    // Hide #3: 25 s away -> return with fresh w3 -> confirms 250 ms later -> Synced in 16s (75 s away excluded)
    sign.setContext({ ...LIVE, visible: false })
    await clock.advance(25_000)
    const w3 = deferred()
    sign.onWakeStart(w3.promise)
    sign.setContext(LIVE)
    expect(sign.state()).toBeNull()
    await clock.advance(250)
    w3.resolve()
    await clock.flushMicrotasks()
    sign.onSnapshotsInSync()
    expectView(sign.state(), 'checked', 'Synced in 16s', '', false)
    await clock.advance(SYNC_SIGN_CHECKED_MS)
    expect(sign.state()).toBeNull()
    expect(clock.activeCount()).toBe(0)
  }
})

test('carried wait: dismissal clears carry and never revives a dismissed wait on return', async () => {
  const hideAndReturn = async (
    clock: ReturnType<typeof createClock>,
    sign: ReturnType<typeof createSyncSign>,
    awayMs: number,
  ) => {
    sign.setContext({ ...LIVE, visible: false })
    await clock.advance(awayMs)
    sign.setContext(LIVE)
  }

  // 1. Dismissed warning (yellow wake, orange rejected wake, or cache drop) -> hide 10 s -> return without read
  //    stays silent with zero timers, silently resumes timing on return, and reports 5s on recovery after 5 s
  for (const mode of ['yellow-wake', 'orange-wake', 'cache'] as const) {
    const { clock, sign, nextReceipt } = makeSettled()
    const w1 = mode === 'cache' ? null : deferred()
    if (w1) sign.onWakeStart(w1.promise)
    else nextReceipt(true)
    await clock.advance(20_300)
    if (mode === 'orange-wake') {
      w1!.reject(new Error('unavailable'))
      await clock.flushMicrotasks()
    }
    expectView(sign.state(), 'unconfirmed', 'Waiting for sync…', ' 20s', mode === 'orange-wake')
    sign.dismiss(sign.state()!)
    expect(sign.state()).toBeNull()
    expect(clock.activeCount()).toBe(0)

    await hideAndReturn(clock, sign, 10_000)
    expect(sign.state()).toBeNull()
    expect(clock.activeCount()).toBe(0)

    await clock.advance(5_000)
    expect(sign.state()).toBeNull()
    expect(clock.activeCount()).toBe(0)

    if (mode !== 'cache') nextReceipt(true)
    sign.onApplied(nextReceipt(false), true)
    expectView(sign.state(), 'checked', 'Synced in 5s', '', false)
    await clock.advance(SYNC_SIGN_CHECKED_MS)
    expect(sign.state()).toBeNull()
    expect(clock.activeCount()).toBe(0)
  }

  // Controls for round 16 table:
  // (a) Same dismissal and 5 s with NO interruption -> Synced in 25s (wake, orange, and cache warning)
  for (const mode of ['yellow-wake', 'orange-wake', 'cache'] as const) {
    const decisions: SyncSignGreenDecision[] = []
    const { clock, sign, nextReceipt } = makeSettled(true, undefined, d => decisions.push(d))
    const wakeAt = clock.now()
    const w1 = mode === 'cache' ? null : deferred()
    if (w1) sign.onWakeStart(w1.promise)
    else nextReceipt(true)
    await clock.advance(20_300)
    if (mode === 'orange-wake') {
      w1!.reject(new Error('unavailable'))
      await clock.flushMicrotasks()
    }
    sign.dismiss(sign.state()!)
    expect(sign.state()).toBeNull()
    await clock.advance(5_000)
    expect(sign.state()).toBeNull()
    if (mode === 'yellow-wake') {
      w1!.resolve()
      await clock.flushMicrotasks()
      sign.onSnapshotsInSync()
    } else {
      if (mode === 'orange-wake') nextReceipt(true)
      sign.onApplied(nextReceipt(false), true)
    }
    expectView(sign.state(), 'checked', 'Synced in 25s', '', false)
    expect(decisions).toEqual(mode === 'yellow-wake' ? [{ wakeAt, delayMs: 25_300, result: 'shown', waitActive: false, wakeSaves: 'unknown' }] : [])
    await clock.advance(SYNC_SIGN_CHECKED_MS)
    expect(sign.state()).toBeNull()
  }

  // (b) Same hide 10 s and return without a read, NO dismissal, wait 5 s -> Synced in 25s
  {
    const { clock, sign, nextReceipt } = makeSettled()
    const w1 = deferred()
    sign.onWakeStart(w1.promise)
    await clock.advance(20_300)
    await hideAndReturn(clock, sign, 10_000)
    expectView(sign.state(), 'unconfirmed', 'Waiting for sync…', ' 20s', false)
    await clock.advance(5_000)
    expectView(sign.state(), 'unconfirmed', 'Waiting for sync…', ' 25s', false)
    nextReceipt(true)
    sign.onApplied(nextReceipt(false), true)
    expectView(sign.state(), 'checked', 'Synced in 25s', '', false)
    await clock.advance(SYNC_SIGN_CHECKED_MS)
    expect(sign.state()).toBeNull()
  }

  // 2. Dismissed 20 s wait -> hide >= 20 s -> return with fresh check starts from 0 (Synced in <1s, not 20s)
  {
    const { clock, sign } = makeSettled()
    const w1 = deferred()
    sign.onWakeStart(w1.promise)
    await clock.advance(20_300)
    sign.dismiss(sign.state()!)
    expect(sign.state()).toBeNull()

    sign.setContext({ ...LIVE, visible: false })
    await clock.advance(20_000)
    const w2 = deferred()
    sign.onWakeStart(w2.promise)
    sign.setContext(LIVE)
    expect(sign.state()).toBeNull()
    await clock.advance(250)
    w2.resolve()
    await clock.flushMicrotasks()
    sign.onSnapshotsInSync()
    expectView(sign.state(), 'checked', 'Synced in <1s', '', false)
    await clock.advance(SYNC_SIGN_CHECKED_MS)
    expect(sign.state()).toBeNull()
  }

  // 3. Dismissed 20 s wait -> hide >= 20 s -> fresh check stalling 500 ms / 1 s counts from 0 (not 20s)
  {
    const { clock, sign } = makeSettled()
    const w1 = deferred()
    sign.onWakeStart(w1.promise)
    await clock.advance(20_300)
    sign.dismiss(sign.state()!)

    sign.setContext({ ...LIVE, visible: false })
    await clock.advance(20_000)
    const w2 = deferred()
    sign.onWakeStart(w2.promise)
    sign.setContext(LIVE)
    await clock.advance(SYNC_SIGN_DELAY_MS)
    expectView(sign.state(), 'checking', 'Waiting for sync…', '', false)
    await clock.advance(500)
    expectView(sign.state(), 'checking', 'Waiting for sync…', ' 1s', false)
  }

  // 4. Dismissed carried wait after first return -> second hide: no-read return stays null, fresh read starts from 0
  {
    const { clock, sign } = makeSettled()
    const w1 = deferred()
    sign.onWakeStart(w1.promise)
    await clock.advance(20_300)
    sign.setContext({ ...LIVE, visible: false })
    await clock.advance(20_000)
    const w2 = deferred()
    sign.onWakeStart(w2.promise)
    sign.setContext(LIVE)
    await clock.advance(SYNC_SIGN_DELAY_MS)
    expectView(sign.state(), 'checking', 'Waiting for sync…', ' 20s', false)
    sign.dismiss(sign.state()!)
    expect(sign.state()).toBeNull()

    sign.setContext({ ...LIVE, visible: false })
    await clock.advance(10_000)
    sign.setContext(LIVE)
    expect(sign.state()).toBeNull()
    expect(clock.activeCount()).toBe(0)

    sign.setContext({ ...LIVE, visible: false })
    await clock.advance(20_000)
    const w3 = deferred()
    sign.onWakeStart(w3.promise)
    sign.setContext(LIVE)
    await clock.advance(250)
    w3.resolve()
    await clock.flushMicrotasks()
    sign.onSnapshotsInSync()
    expectView(sign.state(), 'checked', 'Synced in <1s', '', false)
    await clock.advance(SYNC_SIGN_CHECKED_MS)
    expect(sign.state()).toBeNull()
  }

  // 5. Dismissed rejected (orange) wait -> hide -> no-read return stays null, fresh read clears carry
  {
    const { clock, sign } = makeSettled()
    const w1 = deferred()
    sign.onWakeStart(w1.promise)
    await clock.advance(20_300)
    w1.reject(new Error('unavailable'))
    await clock.flushMicrotasks()
    expectView(sign.state(), 'unconfirmed', 'Waiting for sync…', ' 20s', true)
    sign.dismiss(sign.state()!)
    expect(sign.state()).toBeNull()

    sign.setContext({ ...LIVE, visible: false })
    await clock.advance(10_000)
    sign.setContext(LIVE)
    expect(sign.state()).toBeNull()

    sign.setContext({ ...LIVE, visible: false })
    await clock.advance(20_000)
    const w2 = deferred()
    sign.onWakeStart(w2.promise)
    sign.setContext(LIVE)
    await clock.advance(250)
    w2.resolve()
    await clock.flushMicrotasks()
    sign.onSnapshotsInSync()
    expectView(sign.state(), 'checked', 'Synced in <1s', '', false)
  }

  // 6. Dismissed visible retry after hide must not copy hidden time back from episodeAt
  {
    const { clock, sign, nextReceipt } = makeSettled()
    nextReceipt(true)
    await clock.advance(600)
    expectView(sign.state(), 'checking', 'Waiting for sync…', '', false)
    sign.dismiss(sign.state()!)
    expect(sign.state()).toBeNull()

    await hideAndReturn(clock, sign, 1_500)
    expect(sign.state()).toBeNull()
    expect(clock.activeCount()).toBe(0)

    const w2 = deferred()
    sign.onWakeStart(w2.promise)
    expectView(sign.state(), 'checking', 'Waiting for sync…', '', false)
    await clock.advance(100)
    w2.resolve()
    await clock.flushMicrotasks()
    sign.onSnapshotsInSync()
    sign.onApplied(nextReceipt(false), true)
    expectView(sign.state(), 'checked', 'Synced in <1s', '', false)
    await clock.advance(SYNC_SIGN_CHECKED_MS)
    expect(sign.state()).toBeNull()
  }
})

test('carried wait: hidden completion, vetoed completion, connectivity change, account change, recovery, and stop each clear the carry', async () => {
  // 1. Completion while hidden: no green on return, and carry cleared for later checks
  {
    const { clock, sign, nextReceipt } = makeSettled()
    const w1 = deferred()
    sign.onWakeStart(w1.promise)
    await clock.advance(20_300)
    sign.setContext({ ...LIVE, visible: false })
    await clock.advance(5_000)
    nextReceipt(true)
    sign.onApplied(nextReceipt(false), true) // resolves while hidden
    expect(sign.state()).toBeNull()

    sign.setContext(LIVE)
    expect(sign.state()).toBeNull() // no green from hidden completion
    sign.setContext({ ...LIVE, visible: false })
    await clock.advance(20_000)
    const w2 = deferred()
    sign.onWakeStart(w2.promise)
    sign.setContext(LIVE)
    await clock.advance(250)
    w2.resolve()
    await clock.flushMicrotasks()
    sign.onSnapshotsInSync()
    expectView(sign.state(), 'checked', 'Synced in <1s', '', false)
  }

  // 2. Vetoed completion (hasPendingWork): stays blank, no green later, carry cleared
  {
    let pending = true
    const { clock, sign, nextReceipt } = makeSettled(true, () => pending)
    const w1 = deferred()
    sign.onWakeStart(w1.promise)
    await clock.advance(20_300)
    sign.setContext({ ...LIVE, visible: false })
    await clock.advance(20_000)
    const w2 = deferred()
    sign.onWakeStart(w2.promise)
    sign.setContext(LIVE)
    await clock.advance(250)
    w2.resolve()
    await clock.flushMicrotasks()
    sign.onSnapshotsInSync()
    expect(sign.state()).toBeNull() // vetoed by pending work

    pending = false
    sign.onApplied(nextReceipt(false), true)
    expect(sign.state()).toBeNull() // no late green

    const w3 = deferred()
    sign.onWakeStart(w3.promise)
    await clock.advance(250)
    w3.resolve()
    await clock.flushMicrotasks()
    sign.onSnapshotsInSync()
    expectView(sign.state(), 'checked', 'Synced in <1s', '', false)
  }

  // 3. Vetoed completion (!latestConfirmed): stays blank, no green later, carry cleared
  {
    const { clock, sign, nextReceipt } = makeSettled()
    const w1 = deferred()
    sign.onWakeStart(w1.promise)
    await clock.advance(20_300)
    sign.onApplied(nextReceipt(false), false)
    sign.setContext({ ...LIVE, visible: false })
    await clock.advance(20_000)
    const w2 = deferred()
    sign.onWakeStart(w2.promise)
    sign.setContext(LIVE)
    await clock.advance(250)
    w2.resolve()
    await clock.flushMicrotasks()
    sign.onSnapshotsInSync()
    expect(sign.state()).toBeNull() // vetoed by non-confirming latest receipt

    sign.onApplied(nextReceipt(false), true)
    expect(sign.state()).toBeNull()

    const w3 = deferred()
    sign.onWakeStart(w3.promise)
    await clock.advance(250)
    w3.resolve()
    await clock.flushMicrotasks()
    sign.onSnapshotsInSync()
    expectView(sign.state(), 'checked', 'Synced in <1s', '', false)
  }

  // 4. Connectivity change (hidden offline/online AND visible offline/online) clears carry
  {
    const { clock, sign } = makeSettled()
    const w1 = deferred()
    sign.onWakeStart(w1.promise)
    await clock.advance(20_300)
    sign.setContext({ ...LIVE, visible: false })
    await clock.advance(1_000)
    sign.setOnline(false)
    await clock.advance(1_000)
    sign.setOnline(true)
    const w2 = deferred()
    sign.onWakeStart(w2.promise)
    sign.setContext(LIVE)
    await clock.advance(250)
    w2.resolve()
    await clock.flushMicrotasks()
    sign.onSnapshotsInSync()
    expectView(sign.state(), 'checked', 'Synced in <1s', '', false)
  }
  {
    const { clock, sign } = makeSettled()
    const w1 = deferred()
    sign.onWakeStart(w1.promise)
    await clock.advance(20_300)
    sign.setOnline(false)
    expectView(sign.state(), 'offline', 'Offline · edits may be unsent', '', false)
    sign.setOnline(true)
    expectView(sign.state(), 'checking', 'Waiting for sync…', '', false)
    const w2 = deferred()
    sign.onWakeStart(w2.promise)
    await clock.advance(250)
    w2.resolve()
    await clock.flushMicrotasks()
    sign.onSnapshotsInSync()
    expectView(sign.state(), 'checked', 'Synced in <1s', '', false)
  }

  // 5. Account change (hidden AND visible+ineligible) clears carry
  {
    const { clock, sign } = makeSettled()
    const w1 = deferred()
    sign.onWakeStart(w1.promise)
    await clock.advance(20_300)
    sign.setContext({ ...LIVE, visible: false })
    sign.onAccountChange()
    await clock.advance(5_000)
    const w2 = deferred()
    sign.onWakeStart(w2.promise)
    sign.setContext(LIVE)
    await clock.advance(250)
    w2.resolve()
    await clock.flushMicrotasks()
    sign.onSnapshotsInSync()
    expectView(sign.state(), 'checked', 'Synced in <1s', '', false)
  }
  {
    const { clock, sign } = makeSettled()
    const w1 = deferred()
    sign.onWakeStart(w1.promise)
    await clock.advance(20_300)
    sign.onAccountChange()
    sign.setContext({ ...LIVE, eligible: false })
    await clock.advance(5_000)
    const w2 = deferred()
    sign.onWakeStart(w2.promise)
    sign.setContext(LIVE)
    await clock.advance(250)
    w2.resolve()
    await clock.flushMicrotasks()
    sign.onSnapshotsInSync()
    expectView(sign.state(), 'checked', 'Synced in <1s', '', false)
  }

  // 6. Recovery (hidden AND visible+suppressed) clears carry
  {
    const { clock, sign } = makeSettled()
    const w1 = deferred()
    sign.onWakeStart(w1.promise)
    await clock.advance(20_300)
    sign.setContext({ ...LIVE, visible: false })
    sign.onRecovery()
    await clock.advance(5_000)
    const w2 = deferred()
    sign.onWakeStart(w2.promise)
    sign.setContext(LIVE)
    await clock.advance(250)
    w2.resolve()
    await clock.flushMicrotasks()
    sign.onSnapshotsInSync()
    expectView(sign.state(), 'checked', 'Synced in <1s', '', false)
  }
  {
    const { clock, sign } = makeSettled()
    const w1 = deferred()
    sign.onWakeStart(w1.promise)
    await clock.advance(20_300)
    sign.onRecovery()
    sign.setContext({ ...LIVE, suppressed: true })
    await clock.advance(5_000)
    const w2 = deferred()
    sign.onWakeStart(w2.promise)
    sign.setContext(LIVE)
    await clock.advance(250)
    w2.resolve()
    await clock.flushMicrotasks()
    sign.onSnapshotsInSync()
    expectView(sign.state(), 'checked', 'Synced in <1s', '', false)
  }

  // 7. Stop clears carry and keeps Sync stopped with no elapsed or timers across hide/return
  {
    const { clock, sign } = makeSettled()
    const w1 = deferred()
    sign.onWakeStart(w1.promise)
    await clock.advance(20_300)
    sign.onStop()
    expectView(sign.state(), 'stopped', 'Sync stopped', '', false)
    expect(clock.activeCount()).toBe(0)
    sign.setContext({ ...LIVE, visible: false })
    await clock.advance(20_000)
    sign.onWakeStart(deferred().promise)
    sign.setContext(LIVE)
    expectView(sign.state(), 'stopped', 'Sync stopped', '', false)
    expect(clock.activeCount()).toBe(0)
  }
})

test('carried wait: post-confirmation suppression excludes suppressed waits and clears carry on loss of eligibility', async () => {
  // 1. Wait starting from cache while already suppressed after first confirmation excludes suppressed time
  {
    const { clock, sign, nextReceipt } = makeSettled()
    sign.setContext({ ...LIVE, suppressed: true })
    nextReceipt(true)
    await clock.advance(8_000)
    expect(sign.state()).toBeNull()

    sign.setContext(LIVE)
    expectView(sign.state(), 'unconfirmed', 'Waiting for sync…', '', false)
    await clock.advance(250)
    sign.onApplied(nextReceipt(false), true)
    expectView(sign.state(), 'checked', 'Synced in <1s', '', false)
    await clock.advance(SYNC_SIGN_CHECKED_MS)
    expect(sign.state()).toBeNull()
  }

  // 2. Offline -> online while already suppressed after first confirmation excludes suppressed time
  {
    const { clock, sign, nextReceipt } = makeSettled()
    sign.setContext({ ...LIVE, suppressed: true })
    sign.setOnline(false)
    sign.setOnline(true)
    await clock.advance(8_000)
    expect(sign.state()).toBeNull()

    sign.setContext(LIVE)
    expectView(sign.state(), 'unconfirmed', 'Waiting for sync…', '', false)
    await clock.advance(250)
    nextReceipt(true)
    sign.onApplied(nextReceipt(false), true)
    expectView(sign.state(), 'checked', 'Synced in <1s', '', false)
    await clock.advance(SYNC_SIGN_CHECKED_MS)
    expect(sign.state()).toBeNull()
  }

  // 3. Losing eligibility while already suppressed clears paused carry
  {
    const { clock, sign } = makeSettled()
    const w1 = deferred()
    sign.onWakeStart(w1.promise)
    await clock.advance(20_300)
    expectView(sign.state(), 'unconfirmed', 'Waiting for sync…', ' 20s', false)

    sign.setContext({ ...LIVE, suppressed: true })
    expect(sign.state()).toBeNull()
    sign.setContext({ ...LIVE, suppressed: true, eligible: false })
    await clock.advance(5_000)

    const w2 = deferred()
    sign.onWakeStart(w2.promise)
    sign.setContext(LIVE)
    expect(sign.state()).toBeNull()
    await clock.advance(250)
    w2.resolve()
    await clock.flushMicrotasks()
    sign.onSnapshotsInSync()
    expectView(sign.state(), 'checked', 'Synced in <1s', '', false)
    await clock.advance(SYNC_SIGN_CHECKED_MS)
    expect(sign.state()).toBeNull()
  }
})

test('carried wait: carried minute with fresh attempt keeps its own 500 ms grace, 3 s escalation, and single timer', async () => {
  // 1. 60 s carried -> 20 s away -> fresh attempt: 500 ms grace -> neutral 1m -> yellow 1m at +3 s -> 2m at +60 s
  {
    const { clock, sign } = makeSettled()
    const w1 = deferred()
    sign.onWakeStart(w1.promise)
    await clock.advance(60_000)
    expectView(sign.state(), 'unconfirmed', 'Waiting for sync…', ' 1m', false)

    sign.setContext({ ...LIVE, visible: false })
    await clock.advance(20_000)

    const t2 = clock.now()
    const w2 = deferred()
    sign.onWakeStart(w2.promise)
    sign.setContext(LIVE)
    expect(sign.state()).toBeNull()
    expect(clock.activeCount()).toBe(1)
    expect(clock.activeDeadlines()).toEqual([t2 + SYNC_SIGN_DELAY_MS])

    await clock.advance(SYNC_SIGN_DELAY_MS - 1)
    expect(sign.state()).toBeNull()
    await clock.advance(1) // +500 ms: neutral 1m, single timer at earlier 3 s escalation (not +60 s 2m tick)
    expectView(sign.state(), 'checking', 'Waiting for sync…', ' 1m', false)
    expect(clock.activeCount()).toBe(1)
    expect(clock.activeDeadlines()).toEqual([t2 + SYNC_SIGN_UNCONFIRMED_MS])

    await clock.advance(SYNC_SIGN_UNCONFIRMED_MS - SYNC_SIGN_DELAY_MS - 1) // +2_999 ms: still neutral
    expectView(sign.state(), 'checking', 'Waiting for sync…', ' 1m', false)
    await clock.advance(1) // +3_000 ms: escalates to yellow 1m, single timer moves to 2m boundary
    expectView(sign.state(), 'unconfirmed', 'Waiting for sync…', ' 1m', false)
    expect(clock.activeCount()).toBe(1)
    expect(clock.activeDeadlines()).toEqual([t2 + 60_000])

    await clock.advance(57_000) // +60_000 ms: 2m
    expectView(sign.state(), 'unconfirmed', 'Waiting for sync…', ' 2m', false)
    expect(clock.activeCount()).toBe(1)
    expect(clock.activeDeadlines()).toEqual([t2 + 120_000])

    w2.resolve()
    await clock.flushMicrotasks()
    sign.onSnapshotsInSync()
    expectView(sign.state(), 'checked', 'Synced in 2m', '', false)
    await clock.advance(SYNC_SIGN_CHECKED_MS)
    expect(sign.state()).toBeNull()
    expect(clock.activeCount()).toBe(0)
  }

  // 2. Carried 59.2 s crossing 1m boundary during a fresh attempt's neutral phase:
  //    schedules +800 ms (1m tick) first, then +3_000 ms (yellow escalation), then +60_800 ms (2m tick)
  {
    const { clock, sign } = makeSettled()
    const w1 = deferred()
    sign.onWakeStart(w1.promise)
    await clock.advance(59_200)
    expectView(sign.state(), 'unconfirmed', 'Waiting for sync…', ' 59s', false)

    sign.setContext({ ...LIVE, visible: false })
    await clock.advance(20_000)

    const t3 = clock.now()
    const w3 = deferred()
    sign.onWakeStart(w3.promise)
    sign.setContext(LIVE)
    await clock.advance(SYNC_SIGN_DELAY_MS) // +500 ms -> 59_700 ms total
    expectView(sign.state(), 'checking', 'Waiting for sync…', ' 59s', false)
    expect(clock.activeCount()).toBe(1)
    expect(clock.activeDeadlines()).toEqual([t3 + 800]) // 60_000 ms (1m) before +3_000 ms

    await clock.advance(300) // +800 ms -> 60_000 ms (1m), still neutral; next is +3_000 ms escalation
    expectView(sign.state(), 'checking', 'Waiting for sync…', ' 1m', false)
    expect(clock.activeCount()).toBe(1)
    expect(clock.activeDeadlines()).toEqual([t3 + SYNC_SIGN_UNCONFIRMED_MS])

    await clock.advance(2_200) // +3_000 ms -> yellow 1m; next is +60_800 ms (2m)
    expectView(sign.state(), 'unconfirmed', 'Waiting for sync…', ' 1m', false)
    expect(clock.activeCount()).toBe(1)
    expect(clock.activeDeadlines()).toEqual([t3 + 60_800])
  }
})

test('green decision: strict veto order, lazy short-circuiting, one emission per sampled wake, actual wake start, and stale cancellation', async () => {
  // 1. Strict order: display-blocked beats unconfirmed receipt and pending work without evaluating work
  {
    let workChecks = 0
    const decisions: SyncSignGreenDecision[] = []
    const { clock, sign, nextReceipt } = makeSettled(
      true,
      () => {
        workChecks++
        return true
      },
      d => decisions.push(d),
    )
    sign.onApplied(nextReceipt(false), false)
    sign.setContext({ ...LIVE, suppressed: true })
    const wakeAt = clock.now()
    const w = deferred()
    sign.onWakeStart(w.promise)
    await clock.advance(125)
    w.resolve()
    await clock.flushMicrotasks()
    sign.onSnapshotsInSync()
    expect(sign.state()).toBeNull()
    expect(workChecks).toBe(0)
    expect(decisions).toEqual([{ wakeAt, delayMs: 125, result: 'display-blocked', waitActive: false, wakeSaves: 'unknown' }])
    // Unsuppressing + confirming receipt must not emit a second decision
    sign.setContext(LIVE)
    sign.onApplied(nextReceipt(false), true)
    expect(decisions).toHaveLength(1)
  }

  // 1b. Reviewer +2761 ms replay: busy at +2761 -> work-blocked with no later green; clear at +2760 -> shown Synced in 2s
  {
    let dirty = true
    const decisions: SyncSignGreenDecision[] = []
    const { clock, sign, nextReceipt } = makeSettled(true, () => dirty, d => decisions.push(d), () => (dirty ? 1 : 0))
    const wakeAt = clock.now()
    const w = deferred()
    sign.onWakeStart(w.promise)
    await clock.advance(2_761)
    expectView(sign.state(), 'checking', SYNC_SIGN_TEXT.checking, ' 2s', false)
    w.resolve()
    await clock.flushMicrotasks()
    sign.onSnapshotsInSync()
    expect(sign.state()).toBeNull()
    expect(decisions).toEqual([{ wakeAt, delayMs: 2_761, result: 'work-blocked', waitActive: true, wakeSaves: '1' }])
    await clock.advance(1)
    dirty = false
    sign.onApplied(nextReceipt(false), true)
    await clock.advance(3_000)
    expect(sign.state()).toBeNull()
    expect(decisions).toHaveLength(1)

    const wakeAt2 = clock.now()
    dirty = true
    const w2 = deferred()
    sign.onWakeStart(w2.promise)
    await clock.advance(2_760)
    dirty = false
    await clock.advance(1)
    w2.resolve()
    await clock.flushMicrotasks()
    sign.onSnapshotsInSync()
    expectView(sign.state(), 'checked', 'Synced in 2s', '', false)
    expect(decisions).toEqual([
      { wakeAt, delayMs: 2_761, result: 'work-blocked', waitActive: true, wakeSaves: '1' },
      { wakeAt: wakeAt2, delayMs: 2_761, result: 'shown', waitActive: true, wakeSaves: '1' },
    ])
  }

  // 2. Fast success emits shown once; actual wake start is reported even when carried wait or earlier episodeAt differs
  {
    const decisions: SyncSignGreenDecision[] = []
    const { clock, sign } = makeSettled(true, () => false, d => decisions.push(d))
    // Carry 5 s across a hide so waitCarriedMs and episodeAt diverge from the second wake's start
    const w1 = deferred()
    sign.onWakeStart(w1.promise)
    await clock.advance(5_000)
    expectView(sign.state(), 'unconfirmed', 'Waiting for sync…', ' 5s', false)
    sign.setContext({ ...LIVE, visible: false })
    await clock.advance(20_000)
    // Stale w1 settling late emits nothing
    w1.resolve()
    await clock.flushMicrotasks()
    sign.onSnapshotsInSync()
    expect(decisions).toEqual([])

    const wakeAt = clock.now()
    const w2 = deferred()
    sign.onWakeStart(w2.promise)
    sign.setContext(LIVE)
    await clock.advance(2_761)
    w2.resolve()
    await clock.flushMicrotasks()
    sign.onSnapshotsInSync()
    expectView(sign.state(), 'checked', 'Synced in 7s', '', false)
    expect(decisions).toEqual([{ wakeAt, delayMs: 2_761, result: 'shown', waitActive: true, wakeSaves: 'unknown' }])

    // Repeat callbacks and green expiry emit nothing further
    sign.onConfirmed()
    sign.onSnapshotsInSync()
    await clock.advance(SYNC_SIGN_CHECKED_MS + 500)
    expect(sign.state()).toBeNull()
    expect(decisions).toHaveLength(1)
  }

  // 3. Cache receipt delays certainty: decision fires once when server receipt applies, measured from actual wake start
  {
    const decisions: SyncSignGreenDecision[] = []
    const { clock, sign, nextReceipt } = makeSettled(true, () => false, d => decisions.push(d))
    nextReceipt(true)
    const wakeAt = clock.now()
    const w = deferred()
    sign.onWakeStart(w.promise)
    await clock.advance(500)
    w.resolve()
    await clock.flushMicrotasks()
    sign.onSnapshotsInSync()
    expect(decisions).toEqual([])
    await clock.advance(900)
    sign.onApplied(nextReceipt(false), true)
    expectView(sign.state(), 'checked', 'Synced in 1s', '', false)
    expect(decisions).toEqual([{ wakeAt, delayMs: 1_400, result: 'shown', waitActive: true, wakeSaves: 'unknown' }])
  }

  // 4. Non-wake green (shown cache recovery without onWakeStart) emits no wake green decision
  {
    const decisions: SyncSignGreenDecision[] = []
    const { clock, sign, nextReceipt } = makeSettled(true, () => false, d => decisions.push(d))
    nextReceipt(true)
    await clock.advance(SYNC_SIGN_DELAY_MS)
    expectView(sign.state(), 'checking', SYNC_SIGN_TEXT.checking, '')
    sign.onApplied(nextReceipt(false), true)
    expectView(sign.state(), 'checked', 'Synced in <1s', '')
    expect(decisions).toEqual([])
  }

  // 5. Stale attempts (superseded, hidden while pending/awaiting_sync, rejected, offline, stop/recovery/account/destroy) emit nothing
  {
    let activeSaves = 1
    let saveReads = 0
    const readSaves = () => {
      saveReads++
      return activeSaves
    }
    const decisions: SyncSignGreenDecision[] = []
    const { clock, sign, nextReceipt } = makeSettled(true, () => false, d => decisions.push(d), readSaves)

    // Superseded wake: wOld settling emits nothing; only wNew emits with re-sampled count
    const wOld = deferred()
    sign.onWakeStart(wOld.promise)
    await clock.advance(400)
    activeSaves = 2
    const newAt = clock.now()
    const wNew = deferred()
    sign.onWakeStart(wNew.promise)
    activeSaves = 0
    wOld.resolve()
    await clock.flushMicrotasks()
    sign.onSnapshotsInSync()
    expect(decisions).toEqual([])
    await clock.advance(200)
    wNew.resolve()
    await clock.flushMicrotasks()
    sign.onSnapshotsInSync()
    expect(saveReads).toBe(2)
    expect(decisions.splice(0)).toEqual([{ wakeAt: newAt, delayMs: 200, result: 'shown', waitActive: true, wakeSaves: 'multi' }])

    // Hidden while awaiting_sync -> late onSnapshotsInSync and later cache-to-server recovery emit nothing
    const wHide = deferred()
    sign.onWakeStart(wHide.promise)
    wHide.resolve()
    await clock.flushMicrotasks()
    sign.setContext({ ...LIVE, visible: false })
    sign.onSnapshotsInSync()
    sign.setContext(LIVE)
    nextReceipt(true)
    sign.onApplied(nextReceipt(false), true)
    expect(decisions).toEqual([])

    // Rejected wake -> emits nothing, including on subsequent cache-to-server recovery
    const wRej = deferred()
    sign.onWakeStart(wRej.promise)
    wRej.reject(new Error('offline'))
    await clock.flushMicrotasks()
    nextReceipt(true)
    sign.onApplied(nextReceipt(false), true)
    expect(decisions).toEqual([])

    // Offline -> online cancels wake; subsequent recovery emits nothing
    const wOff = deferred()
    sign.onWakeStart(wOff.promise)
    sign.setOnline(false)
    wOff.resolve()
    await clock.flushMicrotasks()
    sign.setOnline(true)
    sign.onSnapshotsInSync()
    nextReceipt(true)
    sign.onApplied(nextReceipt(false), true)
    expect(decisions).toEqual([])

    // Recovery and account change cancel wake
    const wRec = deferred()
    sign.onWakeStart(wRec.promise)
    sign.onRecovery()
    wRec.resolve()
    await clock.flushMicrotasks()
    sign.onSnapshotsInSync()
    expect(decisions).toEqual([])

    const wAcc = deferred()
    sign.onWakeStart(wAcc.promise)
    sign.onAccountChange()
    wAcc.resolve()
    await clock.flushMicrotasks()
    sign.onSnapshotsInSync()
    expect(decisions).toEqual([])
  }

  // 6. Throwing onGreenDecision never disrupts state emission or timer arming
  {
    const { clock, sign } = makeSettled(true, () => false, () => {
      throw new Error('diag boom')
    })
    const w = deferred()
    sign.onWakeStart(w.promise)
    w.resolve()
    await clock.flushMicrotasks()
    sign.onSnapshotsInSync()
    expectView(sign.state(), 'checked', 'Synced in <1s', '')
    await clock.advance(SYNC_SIGN_CHECKED_MS)
    expect(sign.state()).toBeNull()
  }

  // 7. Zero, invalid, and throwing save-count readers
  {
    const throwTag = Symbol('throw')
    let raw: unknown = 0
    const decisions: SyncSignGreenDecision[] = []
    const { clock, sign } = makeSettled(true, () => false, d => decisions.push(d), () => {
      if (raw === throwTag) throw new Error('saves boom')
      return raw as number
    })
    for (const [val, wakeSaves] of [
      [0, '0'], [-0, '0'], [-1, 'unknown'], [Number.NaN, 'unknown'], [Infinity, 'unknown'],
      [1.5, 'unknown'], [Number.MAX_SAFE_INTEGER + 1, 'unknown'], ['1', 'unknown'], [throwTag, 'unknown'],
    ] as const) {
      raw = val
      const wakeAt = clock.now()
      const w = deferred()
      sign.onWakeStart(w.promise)
      w.resolve()
      await clock.flushMicrotasks()
      sign.onSnapshotsInSync()
      expectView(sign.state(), 'checked', 'Synced in <1s', '')
      expect(decisions.splice(0)).toEqual([{ wakeAt, delayMs: 0, result: 'shown', waitActive: false, wakeSaves }])
    }
  }
})
