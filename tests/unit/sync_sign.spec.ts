import { expect, test } from '@playwright/test'
import { receiveSnapshot, type Receipt } from '../../src/live_signal.js'
import {
  SYNC_SIGN_CHECKED_MS,
  SYNC_SIGN_DELAY_MS,
  SYNC_SIGN_TEXT,
  SYNC_SIGN_UNCONFIRMED_MS,
  SYNC_SIGN_WAIT_TEXT,
  createSyncSign,
  type SyncSignContext,
  type SyncSignKind,
  type SyncSignState,
} from '../../src/sync_sign.js'
import { createSyncWorkTracker, SYNC_FAILURE_TEXT, type SyncFailureLabel } from '../../src/sync_work.js'
import { createClock, deferred } from './sync_clock.js'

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

test('sustained ordinary bursts arm once, tick elapsed, escalate at 3 s, and end in green when slow', async () => {
  let workChecks = 0
  const { clock, sign, history, nextReceipt } = makeSettled(true, () => {
    workChecks++
    return false
  })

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
  expect(workChecks).toBe(0)

  sign.onApplied(r3, true) // visible slow application owes a green ending
  expectView(sign.state(), 'checked', 'Synced in 3s', '')
  expect(workChecks).toBe(1)
  await clock.advance(SYNC_SIGN_CHECKED_MS)
  expect(sign.state()).toBeNull()
  expect(history.map(s => (s ? `${s.text}${s.elapsed}` : null))).toEqual([
    SYNC_SIGN_TEXT.checking,
    `${SYNC_SIGN_TEXT.checking} 1s`,
    `${SYNC_SIGN_TEXT.checking} 2s`,
    `${SYNC_SIGN_TEXT.unconfirmed} 3s`,
    'Synced in 3s',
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
  // Visible Offline where cache + clean server application precedes online revalidates on online and ends in green (not blank)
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
  expectView(sOff.state(), 'checked', 'Synced in <1s', '')
  await cOff.advance(SYNC_SIGN_CHECKED_MS)
  expect(sOff.state()).toBeNull()
  expect(cOff.activeCount()).toBe(0)

  // Same when a wake was active right before going offline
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
  expectView(sOff2.state(), 'checked', 'Synced in <1s', '')
  await cOff2.advance(SYNC_SIGN_CHECKED_MS)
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

test('green requires confirmsServer on latest applied receipt, reaches waiting display across receipt veto, and ends in green', async () => {
  let dirty = true
  let workChecks = 0
  const { clock, sign, nextReceipt } = makeSettled(true, () => {
    workChecks++
    return dirty
  })

  // Local write overlay applies with confirmsServer = false (hasPendingWrites)
  const overlay = nextReceipt(false)
  sign.onApplied(overlay, false)

  // Fast 50 ms wake completes while receipt is unconfirmed -> receipt-blocked without evaluating work
  const wake = deferred()
  sign.onWakeStart(wake.promise)
  await clock.advance(50)
  wake.resolve()
  await clock.flushMicrotasks()
  sign.onSnapshotsInSync()
  expect(sign.state()).toBeNull()
  expect(workChecks).toBe(0)
  expect(clock.activeCount()).toBe(1)

  // Reaches normal waiting display at 500 ms and ticks to 2 s with zero work checks while unconfirmed
  await clock.advance(SYNC_SIGN_DELAY_MS - 50)
  expectView(sign.state(), 'checking', SYNC_SIGN_TEXT.checking, '')
  await clock.advance(1_500)
  expectView(sign.state(), 'checking', SYNC_SIGN_TEXT.checking, ' 2s')
  expect(workChecks).toBe(0)

  // Server acknowledgement advances the unresolved sequence to the work check (still dirty)
  const ack = nextReceipt(false)
  sign.onApplied(ack, true)
  expect(workChecks).toBe(1)

  await clock.advance(1_000)
  expectView(sign.state(), 'unconfirmed', SYNC_SIGN_TEXT.unconfirmed, ' 3s')
  expect(workChecks).toBe(1)

  // Clearing work finishes the unresolved sequence in one green
  dirty = false
  sign.onWorkChange()
  expectView(sign.state(), 'checked', 'Synced in 3s', '')
  expect(workChecks).toBe(2)
  await clock.advance(SYNC_SIGN_CHECKED_MS)
  expect(sign.state()).toBeNull()
  expect(clock.activeCount()).toBe(0)
})

test('green lazy veto callback holds sequence open through 20 s without polling and ends in one green once work clears', async () => {
  let dirty = true
  let checks = 0
  const { clock, sign, nextReceipt } = makeSettled(true, () => {
    checks++
    return dirty
  })

  const wake = deferred()
  sign.onWakeStart(wake.promise)
  await clock.advance(50)
  wake.resolve()
  await clock.flushMicrotasks()
  sign.onSnapshotsInSync()
  expect(checks).toBe(1)
  expect(sign.state()).toBeNull()
  expect(clock.activeCount()).toBe(1)

  // Reaches waiting display at 500 ms, escalates at 3 s, and ticks through 20 s with zero per-tick work checks
  await clock.advance(SYNC_SIGN_DELAY_MS - 50)
  expectView(sign.state(), 'checking', SYNC_SIGN_TEXT.checking, '')
  expect(checks).toBe(1)

  await clock.advance(SYNC_SIGN_UNCONFIRMED_MS - SYNC_SIGN_DELAY_MS)
  expectView(sign.state(), 'unconfirmed', SYNC_SIGN_TEXT.unconfirmed, ' 3s')
  expect(checks).toBe(1)

  await clock.advance(17_000)
  expectView(sign.state(), 'unconfirmed', SYNC_SIGN_TEXT.unconfirmed, ' 20s')
  expect(checks).toBe(1)
  expect(clock.activeCount()).toBe(1)

  // Clearing dirty work and notifying finishes the sequence once with carried 20 s wait
  dirty = false
  sign.onApplied(nextReceipt(false), true)
  expect(checks).toBe(2)
  expectView(sign.state(), 'checked', 'Synced in 20s', '')
  await clock.advance(SYNC_SIGN_CHECKED_MS)
  expect(sign.state()).toBeNull()
  expect(clock.activeCount()).toBe(0)
})

test('hidden or suppressed success, green remainder across pause/return, interruptions with Last sync, and fast vs slow metadata follow-up', async () => {
  let workChecks = 0
  const { clock, sign, history, nextReceipt } = makeSettled(true, () => {
    workChecks++
    return false
  })

  // Hidden wake completion never shows, never evaluates work, and never replays on return
  sign.setContext({ ...LIVE, visible: false })
  const hiddenWake = deferred()
  sign.onWakeStart(hiddenWake.promise)
  await clock.advance(40)
  hiddenWake.resolve()
  await clock.flushMicrotasks()
  sign.onSnapshotsInSync()
  expect(sign.state()).toBeNull()
  expect(workChecks).toBe(0)
  sign.setContext(LIVE)
  expect(sign.state()).toBeNull()
  expect(history).toEqual([])

  // Visible wait completing while hidden revalidates live on return and ends in green
  nextReceipt(true)
  await clock.advance(SYNC_SIGN_DELAY_MS)
  expectView(sign.state(), 'checking', SYNC_SIGN_TEXT.checking, '')
  sign.setContext({ ...LIVE, visible: false })
  expect(sign.state()).toBeNull()
  sign.onApplied(nextReceipt(false), true)
  expect(sign.state()).toBeNull()
  sign.setContext(LIVE)
  expectView(sign.state(), 'checked', 'Synced in <1s', '')
  await clock.advance(SYNC_SIGN_CHECKED_MS)
  expect(sign.state()).toBeNull()

  // Repeat callbacks during green do NOT extend expiry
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

  // Hide or suppress 10 ms into green -> pause remaining 1,990 ms -> revalidate on return -> resume exact remainder
  for (const mode of ['hide', 'suppress'] as const) {
    let checks = 0
    const { clock: c, sign: s } = makeSettled(true, () => {
      checks++
      return false
    })
    const w = deferred()
    s.onWakeStart(w.promise)
    w.resolve()
    await c.flushMicrotasks()
    s.onSnapshotsInSync()
    expectView(s.state(), 'checked', 'Synced in <1s', '')
    await c.advance(10)
    s.setContext(mode === 'hide' ? { ...LIVE, visible: false } : { ...LIVE, suppressed: true })
    expect(s.state()).toBeNull()
    await c.advance(5_000)
    const before = checks
    s.setContext(LIVE)
    expect(checks, `${mode}: return revalidates before resuming green`).toBeGreaterThan(before)
    expectView(s.state(), 'checked', 'Synced in <1s', '')
    await c.advance(1_989)
    expectView(s.state(), 'checked', 'Synced in <1s', '')
    await c.advance(1)
    expect(s.state()).toBeNull()
  }

  // Hide 10 ms into green, hold taken while hidden -> return shows waiting with Last sync (not blank/green), release earns green
  {
    let held = false
    const { clock: c, sign: s } = makeSettled(true, () => held)
    const w = deferred()
    s.onWakeStart(w.promise)
    w.resolve()
    await c.flushMicrotasks()
    s.onSnapshotsInSync()
    await c.advance(10)
    s.setContext({ ...LIVE, visible: false })
    held = true
    s.setContext(LIVE)
    expect(s.state()?.kind, 'hold discovered on return shows waiting, never blank or stale green').toBe('checking')
    expect(s.state()?.secondary).toBe('Last sync · <1s')
    held = false
    s.onWorkChange()
    expectView(s.state(), 'checked', 'Synced in <1s', '')
  }

  // Real return order (setOnline -> onWakeStart -> visible) with green paused after 100 ms shows waiting + Last sync immediately
  {
    const { clock: c, sign: s } = makeSettled()
    const w1 = deferred()
    s.onWakeStart(w1.promise)
    w1.resolve()
    await c.flushMicrotasks()
    s.onSnapshotsInSync()
    await c.advance(100)
    s.setContext({ ...LIVE, visible: false })
    await c.advance(5_000)
    const w2 = deferred()
    s.setOnline(true)
    s.onWakeStart(w2.promise)
    s.setContext(LIVE)
    expect(s.state()?.kind, 'real return order with paused green skips 500 ms blank').toBe('checking')
    expect(s.state()?.secondary).toBe('Last sync · <1s')
    await c.advance(1_899)
    expect(s.state()?.secondary).toBe('Last sync · <1s')
    await c.advance(1)
    expect(s.state()?.secondary).toBeUndefined()
    w2.resolve()
    await c.flushMicrotasks()
    s.onSnapshotsInSync()
    expectView(s.state(), 'checked', 'Synced in 1s', '')
  }

  // Replacement wake completing entirely under suppression consumes Last sync; 30 s later unrelated wait keeps 500 ms grace
  {
    const { clock: c, sign: s, nextReceipt: next } = makeSettled()
    const w1 = deferred()
    s.onWakeStart(w1.promise)
    w1.resolve()
    await c.flushMicrotasks()
    s.onSnapshotsInSync()
    await c.advance(100)
    s.setContext({ ...LIVE, suppressed: true })
    const w2 = deferred()
    s.onWakeStart(w2.promise)
    w2.resolve()
    await c.flushMicrotasks()
    s.onSnapshotsInSync()
    s.setContext(LIVE)
    expect(s.state()).toBeNull()
    await c.advance(30_000)
    const r = next(false)
    await c.advance(499)
    expect(s.state(), 'wholly unseen later wait keeps 500 ms grace').toBeNull()
    await c.advance(1)
    expect(s.state()?.kind).toBe('checking')
    expect(s.state()?.secondary, 'consumed Last sync must not surface 30 s later').toBeUndefined()
    s.onApplied(r, true)
    expectView(s.state(), 'checked', 'Synced in <1s', '')
  }

  // Shown wait replaced while hidden and completed under suppression preserves earlier shown wait -> green on lift
  {
    const c = createClock()
    const work = createSyncWorkTracker()
    let guardCalls = 0
    const s = createSyncSign({
      now: c.now,
      setTimer: c.setTimer,
      clearTimer: c.clearTimer,
      online: true,
      context: LIVE,
      hasPendingWork: () => {
        guardCalls++
        return work.activeCount() > 0
      },
      work,
    })
    const r0 = receiveSnapshot({ n: 0, current: false }, false)
    s.onReceipt(r0)
    s.onConfirmed()
    s.onApplied(r0, true)
    const endTask = work.begin()
    const w1 = deferred()
    s.onWakeStart(w1.promise)
    await c.advance(SYNC_SIGN_DELAY_MS)
    expect(s.state()?.kind).toBe('checking')
    s.setContext({ ...LIVE, visible: false })
    const w2 = deferred()
    s.onWakeStart(w2.promise)
    s.setContext({ ...LIVE, visible: true, suppressed: true })
    w2.resolve()
    await c.flushMicrotasks()
    s.onSnapshotsInSync()
    endTask()
    expect(s.state()).toBeNull()
    const before = guardCalls
    s.setContext(LIVE)
    expect(guardCalls).toBeGreaterThan(before)
    expect(s.state()?.kind).toBe('checked')
  }

  // Genuine interruptions during green: wake, offline, counted task, raw op, and fast pending-write onApplied(r, false)
  for (const mode of ['wake', 'offline', 'task', 'raw-op', 'pending-write'] as const) {
    const c = createClock()
    const work = createSyncWorkTracker()
    let receipt = receiveSnapshot({ n: 0, current: false }, false)
    const s = createSyncSign({
      now: c.now,
      setTimer: c.setTimer,
      clearTimer: c.clearTimer,
      online: true,
      context: LIVE,
      work,
    })
    s.onReceipt(receipt)
    s.onConfirmed()
    s.onApplied(receipt, true)
    const w0 = deferred()
    s.onWakeStart(w0.promise)
    w0.resolve()
    await c.flushMicrotasks()
    s.onSnapshotsInSync()
    expectView(s.state(), 'checked', 'Synced in <1s', '')

    await c.advance(300)
    if (mode === 'wake') {
      const w = deferred()
      s.onWakeStart(w.promise)
      expectView(s.state(), 'checking', SYNC_SIGN_TEXT.checking, '')
      expect(s.state()?.secondary).toBe('Last sync · <1s')
      await c.advance(1_699)
      expect(s.state()?.secondary).toBe('Last sync · <1s')
      await c.advance(1)
      expect(s.state()?.secondary).toBeUndefined()
      w.resolve()
      await c.flushMicrotasks()
      s.onSnapshotsInSync()
      expectView(s.state(), 'checked', 'Synced in 1s', '')
    } else if (mode === 'offline') {
      s.setOnline(false)
      expectView(s.state(), 'offline', SYNC_SIGN_TEXT.offline, '')
      expect(s.state()?.secondary).toBe('Last sync · <1s')
      await c.advance(1_699)
      expect(s.state()?.secondary).toBe('Last sync · <1s')
      await c.advance(1)
      expect(s.state()?.secondary).toBeUndefined()
      expect(c.activeCount()).toBe(0)
    } else if (mode === 'task') {
      const end = work.begin()
      expect(s.state()?.kind).toBe('checking')
      expect(s.state()?.secondary).toBe('Last sync · <1s')
      end()
      expectView(s.state(), 'checked', 'Synced in <1s', '')
    } else if (mode === 'raw-op') {
      const end = work.enterRawOp()
      expect(s.state()?.kind).toBe('checking')
      expect(s.state()?.secondary).toBe('Last sync · <1s')
      end()
      expectView(s.state(), 'checked', 'Synced in <1s', '')
    } else {
      receipt = receiveSnapshot(receipt, false)
      s.onReceipt(receipt)
      s.onApplied(receipt, false)
      expect(s.state()?.kind, 'pending-write overlay during green interrupts immediately').toBe('checking')
      expect(s.state()?.secondary).toBe('Last sync · <1s')
      receipt = receiveSnapshot(receipt, false)
      s.onReceipt(receipt)
      s.onApplied(receipt, true)
      expectView(s.state(), 'checked', 'Synced in <1s', '')
    }
  }

  // Fast clean metadata follow-up at +1 ms protects original 2 s green; slow 1,200 ms follow-up includes visible half-second
  {
    const { clock: c, sign: s, nextReceipt: next } = makeSettled()
    const w = deferred()
    s.onWakeStart(w.promise)
    w.resolve()
    await c.flushMicrotasks()
    s.onSnapshotsInSync()
    await c.advance(1)
    const fast = next(false)
    expectView(s.state(), 'checked', 'Synced in <1s', '')
    await c.advance(1)
    s.onApplied(fast, true)
    expectView(s.state(), 'checked', 'Synced in <1s', '')
    await c.advance(SYNC_SIGN_CHECKED_MS - 3)
    expectView(s.state(), 'checked', 'Synced in <1s', '')
    await c.advance(1)
    expect(s.state()).toBeNull()

    const w2 = deferred()
    s.onWakeStart(w2.promise)
    w2.resolve()
    await c.flushMicrotasks()
    s.onSnapshotsInSync()
    await c.advance(1)
    const slow = next(false)
    await c.advance(1_200)
    expect(s.state()?.kind).toBe('checking')
    s.onApplied(slow, true)
    expectView(s.state(), 'checked', 'Synced in 1s', '')
  }

  // Genuine cancellation triggers on active green
  const cancelCases: Array<{ name: string; trigger: (s: ReturnType<typeof makeSettled>['sign'], next: ReturnType<typeof makeSettled>['nextReceipt']) => void }> = [
    { name: 'suppression', trigger: s => s.setContext({ ...LIVE, suppressed: true }) },
    { name: 'cache receipt', trigger: (_s, next) => { next(true) } },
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
    tc.trigger(s, next)
    expect(s.state()?.kind ?? null, `${tc.name} cancels active green`).not.toBe('checked')
  }
})
test('cache-to-server recovery without browser offline/online confirms green when shown, and wait dismissal silences late green', async () => {
  // Fast cache blip (< 500 ms, never shown) -> no green
  const { clock: c1, sign: s1, history: h1, nextReceipt: n1 } = makeSettled()
  n1(true)
  await c1.advance(250)
  s1.onApplied(n1(false), true)
  expect(s1.state()).toBeNull()
  expect(h1).toEqual([])

  // Shown cache drop -> dismissed -> recovers -> silenced (no late green); fresh check still surfaces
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
  expect(s2.state()).toBeNull()
  expect(c2.activeCount()).toBe(0)

  const wFresh = deferred()
  s2.onWakeStart(wFresh.promise)
  wFresh.resolve()
  await c2.flushMicrotasks()
  s2.onSnapshotsInSync()
  expectView(s2.state(), 'checked', 'Synced in <1s', '')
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
  const { clock: c2, sign: s2 } = makeSettled()
  const w2 = deferred()
  s2.onWakeStart(w2.promise)
  await c2.advance(15_400)
  expectView(s2.state(), 'unconfirmed', SYNC_SIGN_TEXT.unconfirmed, ' 15s')
  w2.resolve()
  await c2.flushMicrotasks()
  s2.onSnapshotsInSync()
  expectView(s2.state(), 'checked', 'Synced in 15s', '')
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

  // Wait dismissal silences that sequence including late green; a fresh check can earn green and be dismissed
  sign.onApplied(nextReceipt(false), true)
  expect(sign.state()).toBeNull()
  expect(clock.activeCount()).toBe(0)

  const wGreen = deferred()
  sign.onWakeStart(wGreen.promise)
  wGreen.resolve()
  await clock.flushMicrotasks()
  sign.onSnapshotsInSync()
  expectView(sign.state(), 'checked', 'Synced in <1s', '')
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
  //    stays silent with zero timers and silences late green on recovery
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
    expect(sign.state()).toBeNull()
    expect(clock.activeCount()).toBe(0)
  }

  // Controls for round 16 table:
  // (a) Same dismissal and 5 s with NO interruption -> stays silenced (no late green)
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
    expect(sign.state()).toBeNull()
    expect(clock.activeCount()).toBe(0)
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
  // 1. Visible wait completing while hidden: revalidates on return and finishes in green with carried wait, then fresh wake starts at <1s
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
    expectView(sign.state(), 'checked', 'Synced in 20s', '', false)
    await clock.advance(SYNC_SIGN_CHECKED_MS)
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

  // 2. Vetoed completion (hasPendingWork): keeps carry and sequence open until work clears, then fresh wake starts at <1s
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
    expect(sign.state()).toBeNull() // still in w2's 500 ms grace, sequence kept open
    expect(clock.activeCount()).toBe(1)

    await clock.advance(SYNC_SIGN_DELAY_MS - 250)
    expectView(sign.state(), 'checking', SYNC_SIGN_TEXT.checking, ' 20s', false)

    pending = false
    sign.onApplied(nextReceipt(false), true)
    expectView(sign.state(), 'checked', 'Synced in 20s', '', false)
    await clock.advance(SYNC_SIGN_CHECKED_MS)
    expect(sign.state()).toBeNull()

    const w3 = deferred()
    sign.onWakeStart(w3.promise)
    await clock.advance(250)
    w3.resolve()
    await clock.flushMicrotasks()
    sign.onSnapshotsInSync()
    expectView(sign.state(), 'checked', 'Synced in <1s', '', false)
  }

  // 3. Vetoed completion (!latestConfirmed): keeps carry and sequence open until receipt confirms, then fresh wake starts at <1s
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
    expect(sign.state()).toBeNull() // still in w2's 500 ms grace, sequence kept open
    expect(clock.activeCount()).toBe(1)

    await clock.advance(SYNC_SIGN_DELAY_MS - 250)
    expectView(sign.state(), 'checking', SYNC_SIGN_TEXT.checking, ' 20s', false)

    sign.onApplied(nextReceipt(false), true)
    expectView(sign.state(), 'checked', 'Synced in 20s', '', false)
    await clock.advance(SYNC_SIGN_CHECKED_MS)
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

  // 5. Account change (hidden AND visible+ineligible) discards old evidence and clears carry
  {
    const { clock, sign, nextReceipt } = makeSettled()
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
    // Old account's confirmation and clean view were discarded: cannot go green without fresh evidence
    expect(sign.state()).toBeNull()
    const fresh = nextReceipt(false)
    sign.onConfirmed()
    sign.onApplied(fresh, true)
    expectView(sign.state(), 'checked', 'Synced in <1s', '', false)
  }
  {
    const { clock, sign, nextReceipt } = makeSettled()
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
    expect(sign.state()).toBeNull()
    const fresh = nextReceipt(false)
    sign.onConfirmed()
    sign.onApplied(fresh, true)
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

test('lazy veto ordering: display and receipt vetoes skip hasPendingWork, and +2761 ms busy wake keeps waiting until clear', async () => {
  // 1. Display-blocked and unconfirmed-receipt vetoes skip hasPendingWork without consuming the sequence
  {
    let ops = true
    let workChecks = 0
    const { clock, sign, nextReceipt } = makeSettled(true, () => {
      workChecks++
      return ops
    })
    sign.onApplied(nextReceipt(false), false)
    sign.setContext({ ...LIVE, suppressed: true })
    const w1 = deferred()
    sign.onWakeStart(w1.promise)
    await clock.advance(50)
    w1.resolve()
    await clock.flushMicrotasks()
    sign.onSnapshotsInSync()
    expect(sign.state()).toBeNull()
    expect(workChecks).toBe(0)

    // Live but still unconfirmed receipt -> hasPendingWork still does not run
    sign.setContext(LIVE)
    const w2 = deferred()
    sign.onWakeStart(w2.promise)
    await clock.advance(60)
    w2.resolve()
    await clock.flushMicrotasks()
    sign.onSnapshotsInSync()
    expect(workChecks).toBe(0)

    // Clean server receipt confirms -> sequence stays open, hasPendingWork runs once and blocks, then finishes green on clear
    sign.onApplied(nextReceipt(false), true)
    expect(workChecks).toBe(1)
    ops = false
    sign.onWorkChange()
    expect(workChecks).toBe(2)
    expectView(sign.state(), 'checked', 'Synced in <1s', '', false)
  }

  // 2. Reviewer +2761 ms replay: busy at +2761 keeps waiting until work clears at +2762 -> Synced in 2s
  {
    let dirty = true
    const { clock, sign, nextReceipt } = makeSettled(true, () => dirty)
    const w = deferred()
    sign.onWakeStart(w.promise)
    await clock.advance(2_761)
    expectView(sign.state(), 'checking', SYNC_SIGN_TEXT.checking, ' 2s', false)
    w.resolve()
    await clock.flushMicrotasks()
    sign.onSnapshotsInSync()
    expectView(sign.state(), 'checking', SYNC_SIGN_TEXT.checking, ' 2s', false)
    await clock.advance(1)
    dirty = false
    sign.onApplied(nextReceipt(false), true)
    expectView(sign.state(), 'checked', 'Synced in 2s', '', false)
    await clock.advance(SYNC_SIGN_CHECKED_MS)
    expect(sign.state()).toBeNull()
  }
})

test('unresolved sequence: replacement wake invalidates stale callbacks and inherits unresolved work without dropping wait', async () => {
  let dirty = true
  let workChecks = 0
  const { clock, sign } = makeSettled(true, () => {
    workChecks++
    return dirty
  })

  const w1 = deferred()
  sign.onWakeStart(w1.promise)
  await clock.advance(600)
  expectView(sign.state(), 'checking', SYNC_SIGN_TEXT.checking, '')
  expect(workChecks).toBe(0)

  // Replacement wake w2 arrives while w1 is still pending and work is dirty
  const w2 = deferred()
  sign.onWakeStart(w2.promise)
  expectView(sign.state(), 'checking', SYNC_SIGN_TEXT.checking, '')

  // Stale w1 settling must be ignored
  w1.resolve()
  await clock.flushMicrotasks()
  sign.onSnapshotsInSync()
  expectView(sign.state(), 'checking', SYNC_SIGN_TEXT.checking, '')
  expect(workChecks).toBe(0)

  // w2 settles while work is still pending -> stays waiting with carried elapsed
  await clock.advance(500)
  w2.resolve()
  await clock.flushMicrotasks()
  sign.onSnapshotsInSync()
  expectView(sign.state(), 'checking', SYNC_SIGN_TEXT.checking, ' 1s')
  expect(workChecks).toBe(1)

  // Work finishes via onWorkChange -> ends in one green with total carried wait
  await clock.advance(1_000)
  expectView(sign.state(), 'checking', SYNC_SIGN_TEXT.checking, ' 2s')
  expect(workChecks).toBe(1)

  dirty = false
  sign.onWorkChange()
  expectView(sign.state(), 'checked', 'Synced in 2s', '')
  expect(workChecks).toBe(2)

  await clock.advance(SYNC_SIGN_CHECKED_MS)
  expect(sign.state()).toBeNull()
  expect(clock.activeCount()).toBe(0)
})

test('terminal wake codes, safe labels, persistent red activity, press identity, and independent check preservation across dismissal', async () => {
  const makeTracked = (opts: { hasPendingWork?: () => boolean; readFailedDebt?: () => SyncFailureLabel | null } = {}) => {
    const clock = createClock()
    const work = createSyncWorkTracker()
    let receipt: Receipt = { n: 0, current: false }
    const sign = createSyncSign({
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      online: true,
      context: LIVE,
      work,
      hasPendingWork: opts.hasPendingWork,
      readFailedDebt: opts.readFailedDebt,
    })
    receipt = receiveSnapshot(receipt, false)
    sign.onReceipt(receipt)
    sign.onConfirmed()
    sign.onApplied(receipt, true)
    const nextReceipt = (fromCache: boolean) => {
      receipt = receiveSnapshot(receipt, fromCache)
      sign.onReceipt(receipt)
      return receipt
    }
    return { clock, work, sign, nextReceipt }
  }

  // 1. All five terminal wake refusal codes go red, stay quiet after dismissal without certifying old view, and allow later receipts; recoverable unavailable stays orange
  const terminalCodes = [
    'permission-denied',
    'unauthenticated',
    'failed-precondition',
    'invalid-argument',
    'unimplemented',
  ] as const
  for (const code of terminalCodes) {
    const { clock, work, sign, nextReceipt } = makeTracked()
    const w = deferred()
    sign.onWakeStart(w.promise)
    w.reject({ code })
    await clock.flushMicrotasks()
    expectView(sign.state(), 'failed', SYNC_SIGN_WAIT_TEXT.checkFailed, '', false)
    sign.dismiss(sign.state()!)
    expect(sign.state()).toBeNull()
    await clock.advance(500)
    expect(sign.state(), `${code}: waiting must not return 500 ms after dismissal`).toBeNull()
    await clock.advance(3_500)
    expect(sign.state(), `${code}: waiting must not escalate after dismissal`).toBeNull()
    expect(clock.activeCount(), `${code}: no timer armed after dismissal`).toBe(0)
    work.notifyChange()
    expect(sign.state(), `${code}: old view must not certify green`).toBeNull()
    const r = nextReceipt(false)
    await clock.advance(600)
    expect(sign.state()?.kind).toBe('checking')
    sign.onApplied(r, true)
    expect(sign.state()?.kind).toBe('checked')
  }
  {
    const { clock, sign, nextReceipt } = makeTracked()
    const w = deferred()
    sign.onWakeStart(w.promise)
    w.reject({ code: 'unavailable' })
    await clock.flushMicrotasks()
    expect(sign.state()?.kind).toBe('unconfirmed')
    expect(sign.state()?.rejected).toBe(true)
    sign.dismiss(sign.state()!)
    await clock.advance(500)
    expect(sign.state()).toBeNull()
    nextReceipt(true)
    sign.onApplied(nextReceipt(false), true)
    expect(sign.state()).toBeNull()
  }

  // 2. Safe fixed failure labels, 'Sync failed' fallback (empty or raw error text), and generation-checked reportFailure
  {
    const { clock, work, sign } = makeTracked()
    const endEmpty = work.begin()
    const w = deferred()
    sign.onWakeStart(w.promise)
    w.resolve()
    await clock.flushMicrotasks()
    sign.onSnapshotsInSync()
    endEmpty('' as any)
    expectView(sign.state(), 'failed', SYNC_FAILURE_TEXT.generic, '', false)

    const endRaw = work.begin()
    endRaw('FirebaseError: Missing or insufficient permissions (uid=123)' as any)
    expectView(sign.state(), 'failed', SYNC_FAILURE_TEXT.generic, '', false)
    sign.dismiss(sign.state()!)

    work.reportFailure('TypeError: raw internal message' as any, work.generation())
    expectView(sign.state(), 'failed', SYNC_FAILURE_TEXT.generic, '', false)
    const oldGen = work.generation()
    work.reset()
    sign.onAccountChange()
    work.reportFailure(SYNC_FAILURE_TEXT.save, oldGen)
    expect(sign.state(), 'stale generation reportFailure ignored after account reset').toBeNull()
  }

  // 3. Persistent red with and without 'Syncing…' (active task, wake, raw op; never while offline or idle cache) and press identity
  {
    const { clock, work, sign, nextReceipt } = makeTracked()
    const w0 = deferred()
    sign.onWakeStart(w0.promise)
    await clock.advance(SYNC_SIGN_DELAY_MS)
    const waitPress = sign.state()!
    expect(waitPress.kind).toBe('checking')

    work.reportFailure(SYNC_FAILURE_TEXT.delete, work.generation())
    const redPress = sign.state()!
    expectView(redPress, 'failed', SYNC_FAILURE_TEXT.delete, '', false)
    // Press begun on wait cannot dismiss the failure that replaced it
    sign.dismiss(waitPress)
    expectView(sign.state(), 'failed', SYNC_FAILURE_TEXT.delete, '', false)

    // Counted task, wake, and online raw op show 'Syncing…' without changing red press episode; idle cache & offline stay quiet
    const endTask = work.begin()
    expect(sign.state()?.secondary).toBe(SYNC_SIGN_WAIT_TEXT.syncing)
    expect(sign.state()?.episode).toBe(redPress.episode)
    endTask()
    expect(sign.state()?.secondary).toBe(SYNC_SIGN_WAIT_TEXT.syncing) // w0 is still pending
    w0.resolve()
    await clock.flushMicrotasks()
    sign.onSnapshotsInSync()
    expect(sign.state()?.secondary).toBeUndefined()

    nextReceipt(true)
    expect(sign.state()?.secondary).toBeUndefined()
    sign.setOnline(false)
    const endRaw = work.enterRawOp()
    expect(sign.state()?.secondary, 'offline red never claims Syncing…').toBeUndefined()
    sign.setOnline(true)
    expect(sign.state()?.secondary, 'online red with active raw op shows Syncing…').toBe(SYNC_SIGN_WAIT_TEXT.syncing)
    endRaw()
    expect(sign.state()?.secondary).toBeUndefined()

    sign.dismiss(redPress)
    expect(sign.state()).toBeNull()
  }

  // 4. Acknowledged failure scopes failure to the failed check: subsequent ordinary/cache wait, reconnect, and fresh wake under red earn green
  {
    const { clock, work, sign, nextReceipt } = makeTracked()
    work.reportFailure(SYNC_FAILURE_TEXT.delete, work.generation())
    sign.dismiss(sign.state()!)

    // Subsequent ordinary slow non-cache receipt
    const r1 = nextReceipt(false)
    await clock.advance(600)
    expect(sign.state()?.kind).toBe('checking')
    sign.onApplied(r1, true)
    expect(sign.state()?.kind).toBe('checked')
    await clock.advance(SYNC_SIGN_CHECKED_MS)

    // Subsequent cache catch-up after dismissed failure
    work.reportFailure(SYNC_FAILURE_TEXT.delete, work.generation())
    sign.dismiss(sign.state()!)
    nextReceipt(true)
    await clock.advance(600)
    expect(sign.state()?.kind).toBe('checking')
    sign.onApplied(nextReceipt(false), true)
    expect(sign.state()?.kind).toBe('checked')
    await clock.advance(SYNC_SIGN_CHECKED_MS)

    // Subsequent offline -> cache -> clean -> online after dismissed failure
    work.reportFailure(SYNC_FAILURE_TEXT.delete, work.generation())
    sign.dismiss(sign.state()!)
    sign.setOnline(false)
    expect(sign.state()?.kind).toBe('offline')
    nextReceipt(true)
    sign.onApplied(nextReceipt(false), true)
    sign.setOnline(true)
    expect(sign.state()?.kind).toBe('checked')
  }

  // 5. Dismissing red A while fresh wake B still has work (raw op, pending write, or live guard) preserves B; completed B & acknowledged debt stay quiet
  for (const mode of ['raw-op', 'pending-write', 'live-guard', 'completed', 'same-debt'] as const) {
    let pending = false
    let debt: SyncFailureLabel | null = null
    let guardCalls = 0
    const { clock, work, sign, nextReceipt } = makeTracked({
      hasPendingWork: () => {
        guardCalls++
        return pending || debt !== null
      },
      readFailedDebt: () => debt,
    })
    if (mode === 'same-debt') debt = SYNC_FAILURE_TEXT.save
    work.reportFailure(mode === 'same-debt' ? SYNC_FAILURE_TEXT.save : SYNC_FAILURE_TEXT.delete, work.generation())
    expect(sign.state()?.kind).toBe('failed')

    let releaseRaw: (() => void) | undefined
    if (mode === 'raw-op') releaseRaw = work.enterRawOp()
    if (mode === 'live-guard') pending = true
    const wB = deferred()
    sign.onWakeStart(wB.promise)
    if (mode === 'pending-write') sign.onApplied(nextReceipt(false), false)
    wB.resolve()
    await clock.flushMicrotasks()
    sign.onSnapshotsInSync()
    await clock.advance(600)

    const beforeDismiss = guardCalls
    sign.dismiss(sign.state()!)
    if (mode === 'completed') {
      expect(sign.state(), 'already completed wake B stays quiet on dismissal').toBeNull()
    } else if (mode === 'same-debt') {
      expect(sign.state(), 'dismissing own failed debt clears cleanly').toBeNull()
      const wC = deferred()
      sign.onWakeStart(wC.promise)
      expect(sign.state()?.kind, 'next fresh wake resurfaces unhealed failed debt').toBe('failed')
      expect(sign.state()?.text).toBe(SYNC_FAILURE_TEXT.save)
    } else {
      expect(sign.state()?.kind, `${mode}: dismissing red A preserves wake B`).toBe('checking')
      if (mode === 'live-guard') expect(guardCalls - beforeDismiss, 'guard checked once on dismissal').toBe(1)
      if (mode === 'raw-op') releaseRaw!()
      else if (mode === 'pending-write') sign.onApplied(nextReceipt(false), true)
      else {
        pending = false
        work.notifyChange()
      }
      expect(sign.state()?.kind, `${mode}: clearing wake B blocker ends green`).toBe('checked')
    }
  }
})

for (const tc of [
  {
    name: 'round 57 group 3 [ordinary current receipt B under red -> 1,200 ms -> dismiss A -> apply B 100 ms later -> checking 1s then Synced in 1s]',
    mode: 'ordinary-receipt-under-red' as const,
  },
  {
    name: 'round 57 group 3 [explicit wake B begun before visibility update under red -> 1,200 visible ms -> dismiss A -> finishes -> Synced in 1s]',
    mode: 'wake-before-visible-under-red' as const,
  },
  {
    name: 'round 57 group 3 [control: ordinary receipt B finishes under red before dismissal -> dismissal stays quiet]',
    mode: 'ordinary-completed-under-red' as const,
  },
  {
    name: 'round 57 group 3 [control: B1 finishes under red then B2 starts -> dismissal tracks B2 elapsed only]',
    mode: 'second-receipt-after-completed-under-red' as const,
  },
]) {
  test(tc.name, async () => {
    const clock = createClock()
    const work = createSyncWorkTracker()
    let guardCalls = 0
    let receipt: Receipt = { n: 0, current: false }
    const sign = createSyncSign({
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      online: true,
      context: LIVE,
      work,
      hasPendingWork: () => {
        guardCalls++
        return false
      },
    })
    receipt = receiveSnapshot(receipt, false)
    sign.onReceipt(receipt)
    sign.onConfirmed()
    sign.onApplied(receipt, true)
    guardCalls = 0

    const nextReceipt = (fromCache: boolean) => {
      receipt = receiveSnapshot(receipt, fromCache)
      sign.onReceipt(receipt)
      return receipt
    }

    work.reportFailure(SYNC_FAILURE_TEXT.delete, work.generation())
    expectView(sign.state(), 'failed', SYNC_FAILURE_TEXT.delete, '', false)

    if (tc.mode === 'ordinary-receipt-under-red') {
      const rB = nextReceipt(false)
      expect(sign.state()?.kind).toBe('failed')
      expect(sign.state()?.secondary).toBe(SYNC_SIGN_WAIT_TEXT.syncing)

      await clock.advance(1_200)
      guardCalls = 0
      sign.dismiss(sign.state()!)
      expectView(sign.state(), 'checking', SYNC_SIGN_TEXT.checking, ' 1s')

      await clock.advance(100)
      sign.onApplied(rB, true)
      expect(guardCalls, 'guard must run before green').toBeGreaterThan(0)
      expectView(sign.state(), 'checked', 'Synced in 1s', '')
    } else if (tc.mode === 'wake-before-visible-under-red') {
      // Hide while red is up, then return in real route order: setOnline -> onWakeStart -> setContext(LIVE)
      sign.setContext({ ...LIVE, visible: false })
      expect(sign.state()).toBeNull()
      await clock.advance(5_000)

      const wB = deferred()
      sign.setOnline(true)
      sign.onWakeStart(wB.promise)
      sign.setContext(LIVE)
      expect(sign.state()?.kind).toBe('failed')
      expect(sign.state()?.secondary).toBe(SYNC_SIGN_WAIT_TEXT.syncing)

      await clock.advance(1_200)
      sign.dismiss(sign.state()!)
      expectView(sign.state(), 'checking', SYNC_SIGN_TEXT.checking, ' 1s')

      wB.resolve()
      await clock.flushMicrotasks()
      sign.onSnapshotsInSync()
      expectView(sign.state(), 'checked', 'Synced in 1s', '')
    } else if (tc.mode === 'ordinary-completed-under-red') {
      const rB = nextReceipt(false)
      await clock.advance(1_200)
      sign.onApplied(rB, true)
      expect(sign.state()?.kind).toBe('failed')
      expect(sign.state()?.secondary).toBeUndefined()

      sign.dismiss(sign.state()!)
      expect(sign.state(), 'already completed receipt B stays quiet on dismissal').toBeNull()
    } else {
      // B1 arrives and completes quickly under red; 5 s later B2 arrives and takes 100 ms before dismissal
      const rB1 = nextReceipt(false)
      await clock.advance(50)
      sign.onApplied(rB1, true)
      await clock.advance(5_000)

      const rB2 = nextReceipt(false)
      await clock.advance(100)
      sign.dismiss(sign.state()!)
      expect(sign.state(), 'only 100 ms into B2 stays within 500 ms grace (not 5 s from B1)').toBeNull()

      await clock.advance(400)
      expectView(sign.state(), 'checking', SYNC_SIGN_TEXT.checking, '')
      sign.onApplied(rB2, true)
      expectView(sign.state(), 'checked', 'Synced in <1s', '')
    }
  })
}

// Round 58 point 2: generated permutation table over finishing events while red A owns the row
function allPermutations<T>(items: readonly T[]): T[][] {
  if (items.length <= 1) return [items.slice()]
  const out: T[][] = []
  for (let i = 0; i < items.length; i++) {
    const rest = [...items.slice(0, i), ...items.slice(i + 1)]
    for (const tail of allPermutations(rest)) out.push([items[i], ...tail])
  }
  return out
}

type HeldWorkKind = 'raw-op' | 'counted-task' | 'hidden-save' | 'reload-hold'
const HELD_WORK_KINDS: readonly HeldWorkKind[] = ['raw-op', 'counted-task', 'hidden-save', 'reload-hold']

type GeneratedRedOrderCase =
  | {
      readonly name: string
      readonly family: 'ordinary-held-slow'
      readonly workKind: HeldWorkKind
      readonly order: readonly ('dismiss-A' | 'apply-B' | 'release-work')[]
    }
  | {
      readonly name: string
      readonly family: 'ordinary-pending-write-slow'
      readonly order: readonly ('dismiss-A' | 'apply-pending' | 'apply-clean')[]
    }
  | {
      readonly name: string
      readonly family: 'ordinary-early-dismiss'
      readonly workKind: HeldWorkKind | 'pending-write'
      readonly fastFinish: boolean
    }
  | {
      readonly name: string
      readonly family: 'wake-held-slow'
      readonly workKind: HeldWorkKind
      readonly order: readonly ('dismiss-A' | 'finish-wake' | 'release-work')[]
    }
  | {
      readonly name: string
      readonly family: 'wake-pending-write-slow'
      readonly order: readonly ('dismiss-A' | 'finish-wake' | 'apply-pending' | 'apply-clean')[]
    }
  | {
      readonly name: string
      readonly family: 'converse-wake-then-ordinary-B2'
      readonly priorWork: 'none' | HeldWorkKind
      readonly b2Slow: boolean
    }

const GENERATED_RED_ORDER_CASES: readonly GeneratedRedOrderCase[] = [
  // Family 1a: Ordinary receipt B + held work (4 kinds x 3! = 24 orders)
  ...HELD_WORK_KINDS.flatMap(workKind =>
    allPermutations(['dismiss-A', 'apply-B', 'release-work'] as const).map(order => ({
      name: `round 58 point 2 [ordinary+${workKind} slow: ${order.join(' -> ')}]`,
      family: 'ordinary-held-slow' as const,
      workKind,
      order,
    })),
  ),
  // Family 1b: Ordinary receipt B + pending-write -> clean ack (3 orders)
  ...allPermutations(['dismiss-A', 'apply-pending', 'apply-clean'] as const)
    .filter(o => o.indexOf('apply-pending') < o.indexOf('apply-clean'))
    .map(order => ({
      name: `round 58 point 2 [ordinary+pending-write slow: ${order.join(' -> ')}]`,
      family: 'ordinary-pending-write-slow' as const,
      order,
    })),
  // Family 2: Ordinary receipt B applied early (150 ms), red dismissed early (250 ms < 500 ms), work crosses 500 ms vs finishes fast (10 orders)
  ...([...HELD_WORK_KINDS, 'pending-write'] as const).flatMap(workKind =>
    ([false, true] as const).map(fastFinish => ({
      name: `round 58 point 2 [ordinary+${workKind} early-dismiss ${fastFinish ? 'fast-300ms' : 'crosses-500ms'}]`,
      family: 'ordinary-early-dismiss' as const,
      workKind,
      fastFinish,
    })),
  ),
  // Family 3a: Explicit wake B + held work (4 kinds x 3! = 24 orders)
  ...HELD_WORK_KINDS.flatMap(workKind =>
    allPermutations(['dismiss-A', 'finish-wake', 'release-work'] as const).map(order => ({
      name: `round 58 point 2 [wake+${workKind} slow: ${order.join(' -> ')}]`,
      family: 'wake-held-slow' as const,
      workKind,
      order,
    })),
  ),
  // Family 3b: Explicit wake B + pending-write -> clean ack (4!/2 = 12 orders)
  ...allPermutations(['dismiss-A', 'finish-wake', 'apply-pending', 'apply-clean'] as const)
    .filter(o => o.indexOf('apply-pending') < o.indexOf('apply-clean'))
    .map(order => ({
      name: `round 58 point 2 [wake+pending-write slow: ${order.join(' -> ')}]`,
      family: 'wake-pending-write-slow' as const,
      order,
    })),
  // Family 4: Converse — explicit wake B1 completes under red A (after 0 or each held work kind), 5 s idle, then ordinary B2 (10 orders)
  ...(['none', ...HELD_WORK_KINDS] as const).flatMap(priorWork =>
    ([true, false] as const).map(b2Slow => ({
      name: `round 58 point 2 [converse wake+${priorWork} -> 5s idle -> B2 ${b2Slow ? 'slow-500ms' : 'fast-200ms'}]`,
      family: 'converse-wake-then-ordinary-B2' as const,
      priorWork,
      b2Slow,
    })),
  ),
]

for (const tc of GENERATED_RED_ORDER_CASES) {
  test(tc.name, async () => {
    const clock = createClock()
    const work = createSyncWorkTracker()
    const history: Array<SyncSignState | null> = []
    let hiddenSaving = false
    let reloadHold = false
    let guardCalls = 0
    let receipt: Receipt = { n: 0, current: false }

    const sign = createSyncSign({
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      online: true,
      context: LIVE,
      work,
      hasActiveWork: () => hiddenSaving,
      hasPendingWork: () => {
        guardCalls++
        return hiddenSaving || reloadHold
      },
      onChange: s => history.push(s),
    })

    const nextReceipt = (fromCache: boolean) => {
      receipt = receiveSnapshot(receipt, fromCache)
      sign.onReceipt(receipt)
      return receipt
    }

    const r0 = nextReceipt(false)
    sign.onConfirmed()
    sign.onApplied(r0, true)
    history.length = 0
    guardCalls = 0

    const startHeld = (kind: HeldWorkKind): (() => void) => {
      if (kind === 'raw-op') return work.enterRawOp()
      if (kind === 'counted-task') return work.begin()
      if (kind === 'hidden-save') {
        hiddenSaving = true
        work.notifyChange()
        return () => {
          hiddenSaving = false
          work.notifyChange()
        }
      }
      reloadHold = true
      return () => {
        reloadHold = false
        work.notifyChange()
      }
    }

    // Raise delete failure A on settled view
    work.reportFailure(SYNC_FAILURE_TEXT.delete, work.generation())
    const redState = sign.state()!
    expectView(redState, 'failed', SYNC_FAILURE_TEXT.delete, '', false)
    history.length = 0

    const greenCount = () => history.filter(s => s?.kind === 'checked').length

    const assertSlowRedStep = (step: string, dismissed: boolean, finished: boolean) => {
      if (!dismissed) {
        expect(sign.state()?.kind, `before dismiss (${step}): red stays up`).toBe('failed')
        expect(greenCount(), `before dismiss (${step}): zero premature green`).toBe(0)
      } else if (step === 'dismiss-A' && finished) {
        expect(sign.state(), 'check completed wholly under A stays quiet on dismissal').toBeNull()
        expect(greenCount(), 'completed check under A never flashes green').toBe(0)
      } else if (!finished) {
        expect(sign.state()?.kind, `unfinished after ${step}: must stay waiting, never blank`).toBe('checking')
        expect(sign.state()?.elapsed).toBe(' 1s')
        expect(greenCount(), `unfinished after ${step}: zero early green`).toBe(0)
      } else {
        expect(sign.state()?.kind, `finished at ${step}: must end green`).toBe('checked')
        expect(sign.state()?.text).toBe('Synced in 1s')
        expect(greenCount(), 'exactly one green ending').toBe(1)
      }
    }

    if (tc.family === 'ordinary-held-slow') {
      const rB = nextReceipt(false)
      const releaseWork = startHeld(tc.workKind)
      await clock.advance(1_200)
      let dismissed = false
      let applied = false
      let released = false
      for (const step of tc.order) {
        if (step === 'dismiss-A') {
          dismissed = true
          sign.dismiss(redState)
        } else if (step === 'apply-B') {
          applied = true
          sign.onApplied(rB, true)
        } else {
          released = true
          releaseWork()
        }
        assertSlowRedStep(step, dismissed, applied && released)
        await clock.advance(100)
      }
      return
    }

    if (tc.family === 'ordinary-pending-write-slow') {
      const rB = nextReceipt(false)
      await clock.advance(1_200)
      let dismissed = false
      let cleanAcked = false
      for (const step of tc.order) {
        if (step === 'dismiss-A') {
          dismissed = true
          sign.dismiss(redState)
        } else if (step === 'apply-pending') {
          sign.onApplied(rB, false)
        } else {
          cleanAcked = true
          const rClean = nextReceipt(false)
          sign.onApplied(rClean, true)
        }
        assertSlowRedStep(step, dismissed, cleanAcked)
        await clock.advance(100)
      }
      return
    }

    if (tc.family === 'ordinary-early-dismiss') {
      const rB = nextReceipt(false)
      const releaseWork = tc.workKind === 'pending-write' ? null : startHeld(tc.workKind)
      await clock.advance(150)
      sign.onApplied(rB, tc.workKind !== 'pending-write')
      await clock.advance(100) // t = 250 ms (< 500 ms grace)
      sign.dismiss(redState)
      expect(sign.state(), 'at 250 ms (< 500 ms grace) bar stays quiet').toBeNull()
      if (tc.fastFinish) {
        await clock.advance(50) // t = 300 ms
        if (tc.workKind === 'pending-write') {
          const rClean = nextReceipt(false)
          sign.onApplied(rClean, true)
        } else {
          releaseWork!()
        }
        await clock.advance(500)
        expect(sign.state(), 'quick check finishing before 500 ms stays quiet').toBeNull()
        expect(greenCount(), 'quick check emits zero green').toBe(0)
      } else {
        await clock.advance(250) // t = 500 ms
        expect(sign.state()?.kind, 'unfinished check crossing 500 ms after early dismissal shows waiting').toBe('checking')
        await clock.advance(150) // t = 650 ms
        if (tc.workKind === 'pending-write') {
          const rClean = nextReceipt(false)
          sign.onApplied(rClean, true)
        } else {
          releaseWork!()
        }
        expect(sign.state()?.kind, 'unfinished check crossing 500 ms ends green on release').toBe('checked')
        expect(sign.state()?.text).toBe('Synced in <1s')
        expect(greenCount()).toBe(1)
      }
      return
    }

    if (tc.family === 'wake-held-slow') {
      const releaseWork = startHeld(tc.workKind)
      const w = deferred()
      sign.onWakeStart(w.promise)
      await clock.advance(1_200)
      let dismissed = false
      let wakeDone = false
      let released = false
      for (const step of tc.order) {
        if (step === 'dismiss-A') {
          dismissed = true
          sign.dismiss(redState)
        } else if (step === 'finish-wake') {
          wakeDone = true
          w.resolve()
          await clock.flushMicrotasks()
          sign.onSnapshotsInSync()
        } else {
          released = true
          releaseWork()
        }
        assertSlowRedStep(step, dismissed, wakeDone && released)
        await clock.advance(100)
      }
      return
    }

    if (tc.family === 'wake-pending-write-slow') {
      const w = deferred()
      sign.onWakeStart(w.promise)
      const rB = nextReceipt(false)
      await clock.advance(1_200)
      let dismissed = false
      let wakeDone = false
      let cleanAcked = false
      for (const step of tc.order) {
        if (step === 'dismiss-A') {
          dismissed = true
          sign.dismiss(redState)
        } else if (step === 'finish-wake') {
          wakeDone = true
          w.resolve()
          await clock.flushMicrotasks()
          sign.onSnapshotsInSync()
        } else if (step === 'apply-pending') {
          sign.onApplied(rB, false)
        } else {
          cleanAcked = true
          const rClean = nextReceipt(false)
          sign.onApplied(rClean, true)
        }
        assertSlowRedStep(step, dismissed, wakeDone && cleanAcked)
        await clock.advance(100)
      }
      return
    }

    // Family 4: Converse — explicit wake B1 completes under red A, 5 idle seconds pass, then ordinary B2 starts
    const releasePrior = tc.priorWork === 'none' ? null : startHeld(tc.priorWork)
    const w1 = deferred()
    sign.onWakeStart(w1.promise)
    w1.resolve()
    await clock.flushMicrotasks()
    sign.onSnapshotsInSync()
    if (releasePrior) {
      await clock.advance(300)
      releasePrior()
    }
    expect(sign.state()?.kind).toBe('failed')
    expect(sign.state()?.secondary).toBeUndefined()

    // 5 idle seconds under red A
    await clock.advance(5_000)

    // Start ordinary B2 under red A, dismiss A 100 ms later
    guardCalls = 0
    const rB2 = nextReceipt(false)
    await clock.advance(100)
    sign.dismiss(redState)
    expect(sign.state(), 'B2 gets its own 500 ms grace and must not inherit 5 s idle time of A').toBeNull()

    if (!tc.b2Slow) {
      await clock.advance(100) // 200 ms total
      sign.onApplied(rB2, true)
      expect(sign.state(), 'fast B2 stays quiet').toBeNull()
      expect(greenCount()).toBe(0)
    } else {
      await clock.advance(400) // 500 ms total into B2
      expectView(sign.state(), 'checking', SYNC_SIGN_TEXT.checking, '')
      sign.onApplied(rB2, true)
      expectView(sign.state(), 'checked', 'Synced in <1s', '')
      expect(greenCount()).toBe(1)
      expect(guardCalls).toBeGreaterThan(0)
    }
  })
}

test('round 59 point 2: 780 mixed start-order and early-dismissal schedules after completed wake under red', async () => {
  type ActiveWorkKind = 'raw-op' | 'counted-task' | 'hidden-save'
  type MixedSchedule =
    | {
        readonly workKind: ActiveWorkKind
        readonly startOrder: 'before-B2' | 'after-B2'
        readonly order: readonly ('dismiss-A' | 'apply-B2' | 'release-work' | 'release-reload')[]
        readonly preGraceCount: number
      }
    | {
        readonly workKind: 'pending-write'
        readonly startOrder: 'at-B2'
        readonly order: readonly ('dismiss-A' | 'apply-pending' | 'apply-clean' | 'release-reload')[]
        readonly preGraceCount: number
      }

  const activePerms = allPermutations(['dismiss-A', 'apply-B2', 'release-work', 'release-reload'] as const)
  const pendingPerms = allPermutations(['dismiss-A', 'apply-pending', 'apply-clean', 'release-reload'] as const).filter(
    order => order.indexOf('apply-pending') < order.indexOf('apply-clean'),
  )
  const splits = [0, 1, 2, 3, 4] as const

  const schedules: MixedSchedule[] = [
    ...(['raw-op', 'counted-task', 'hidden-save'] as const).flatMap(workKind =>
      (['before-B2', 'after-B2'] as const).flatMap(startOrder =>
        activePerms.flatMap(order => splits.map(preGraceCount => ({ workKind, startOrder, order, preGraceCount }))),
      ),
    ),
    ...pendingPerms.flatMap(order =>
      splits.map(preGraceCount => ({
        workKind: 'pending-write' as const,
        startOrder: 'at-B2' as const,
        order,
        preGraceCount,
      })),
    ),
  ]
  expect(schedules.length).toBe(780)

  const failures: string[] = []
  let passed = 0

  for (const sched of schedules) {
    const label = `${sched.workKind}/${sched.startOrder} k=${sched.preGraceCount} [${sched.order.join(' -> ')}]`
    const clock = createClock()
    const work = createSyncWorkTracker()
    const history: Array<SyncSignState | null> = []
    let hiddenSaving = false
    let reloadHold = false
    let receipt: Receipt = { n: 0, current: false }

    const sign = createSyncSign({
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      online: true,
      context: LIVE,
      work,
      hasActiveWork: () => hiddenSaving,
      hasPendingWork: () => hiddenSaving || reloadHold,
      onChange: s => history.push(s),
    })

    const nextReceipt = (fromCache: boolean) => {
      receipt = receiveSnapshot(receipt, fromCache)
      sign.onReceipt(receipt)
      return receipt
    }

    const r0 = nextReceipt(false)
    sign.onConfirmed()
    sign.onApplied(r0, true)

    // Delete failure A, completed explicit wake B1 under red A, then 5 idle seconds
    work.reportFailure(SYNC_FAILURE_TEXT.delete, work.generation())
    const redState = sign.state()!
    const w1 = deferred()
    sign.onWakeStart(w1.promise)
    w1.resolve()
    await clock.flushMicrotasks()
    sign.onSnapshotsInSync()
    await clock.advance(5_000)
    history.length = 0

    const t0 = clock.now()
    reloadHold = true
    let releaseWork: (() => void) | null = null
    const startActive = (kind: ActiveWorkKind): (() => void) => {
      if (kind === 'raw-op') return work.enterRawOp()
      if (kind === 'counted-task') return work.begin()
      hiddenSaving = true
      work.notifyChange()
      return () => {
        hiddenSaving = false
        work.notifyChange()
      }
    }

    let rB2: Receipt
    if (sched.workKind === 'pending-write') {
      rB2 = nextReceipt(false)
    } else if (sched.startOrder === 'before-B2') {
      releaseWork = startActive(sched.workKind)
      rB2 = nextReceipt(false)
    } else {
      rB2 = nextReceipt(false)
      releaseWork = startActive(sched.workKind)
    }

    let dismissed = false
    let applied = false
    let workReleased = sched.workKind === 'pending-write'
    let cleanAcked = sched.workKind !== 'pending-write'
    let reloadReleased = false
    let finishedAtRel: number | null = null
    let finishedBeforeDismiss = false
    let mismatch: string | null = null

    const isFinished = () =>
      sched.workKind === 'pending-write' ? cleanAcked && reloadReleased : applied && workReleased && reloadReleased

    const checkPoint = (point: string, rel: number) => {
      if (mismatch !== null) return
      const state = sign.state()
      const greens = history.filter(s => s?.kind === 'checked').length
      const finished = isFinished()
      if (!dismissed) {
        if (state?.kind !== 'failed' || greens !== 0) {
          mismatch = `${label} @${rel}ms (${point}): expected failed/0 green before dismiss, got ${state?.kind ?? 'null'} (greens=${greens})`
        }
        return
      }
      if (finishedBeforeDismiss) {
        if (state !== null || greens !== 0) {
          mismatch = `${label} @${rel}ms (${point}): expected quiet/0 green for check completed under red, got ${state?.kind ?? 'null'} (greens=${greens})`
        }
        return
      }
      if (!finished) {
        if (rel < SYNC_SIGN_DELAY_MS) {
          if (state !== null || greens !== 0) {
            mismatch = `${label} @${rel}ms (${point}): expected quiet during grace, got ${state?.kind ?? 'null'} (greens=${greens})`
          }
        } else {
          if (state?.kind !== 'checking' || state?.elapsed !== '' || greens !== 0) {
            mismatch = `${label} @${rel}ms (${point}): expected checking (no leaked 5s elapsed) / 0 green, got ${state?.kind ?? 'null'} elapsed=${JSON.stringify(state?.elapsed)} (greens=${greens})`
          }
        }
        return
      }
      if (finishedAtRel !== null && finishedAtRel < SYNC_SIGN_DELAY_MS) {
        if (state !== null || greens !== 0) {
          mismatch = `${label} @${rel}ms (${point}): expected quiet after <500ms clean finish, got ${state?.kind ?? 'null'} (greens=${greens})`
        }
      } else {
        if (state?.kind !== 'checked' || state?.text !== 'Synced in <1s' || greens !== 1) {
          mismatch = `${label} @${rel}ms (${point}): expected Synced in <1s (1 green), got ${state?.kind ?? 'null'} text=${JSON.stringify(state?.text)} (greens=${greens})`
        }
      }
    }

    const runStep = (step: MixedSchedule['order'][number], rel: number) => {
      if (step === 'dismiss-A') {
        finishedBeforeDismiss = isFinished()
        dismissed = true
        sign.dismiss(redState)
      } else if (step === 'apply-B2') {
        applied = true
        sign.onApplied(rB2, true)
      } else if (step === 'release-work') {
        workReleased = true
        releaseWork!()
      } else if (step === 'apply-pending') {
        sign.onApplied(rB2, false)
      } else if (step === 'apply-clean') {
        cleanAcked = true
        const rClean = nextReceipt(false)
        sign.onApplied(rClean, true)
      } else {
        reloadReleased = true
        reloadHold = false
        work.notifyChange()
      }
      if (finishedAtRel === null && isFinished()) finishedAtRel = rel
    }

    const preEvents = sched.order.slice(0, sched.preGraceCount).map((step, i) => ({ rel: (i + 1) * 100, step }))
    const postEvents = sched.order.slice(sched.preGraceCount).map((step, i) => ({ rel: 650 + i * 100, step }))

    for (const ev of preEvents) {
      await clock.advance(t0 + ev.rel - clock.now())
      runStep(ev.step, ev.rel)
      checkPoint(ev.step, ev.rel)
    }
    await clock.advance(t0 + SYNC_SIGN_DELAY_MS - clock.now())
    checkPoint('grace-500ms', SYNC_SIGN_DELAY_MS)
    for (const ev of postEvents) {
      await clock.advance(t0 + ev.rel - clock.now())
      runStep(ev.step, ev.rel)
      checkPoint(ev.step, ev.rel)
    }

    if (mismatch !== null) failures.push(mismatch)
    else passed++
  }

  expect(
    failures,
    `mixed schedules: ${failures.length} failed, ${passed} passed of ${schedules.length}; first: ${failures[0] ?? 'none'}`,
  ).toEqual([])
})

test('item wait message: new receipt or active save overtakes item wait, rechecks on completion, and preserves elapsed time', async () => {
  const clock = createClock()
  const work = createSyncWorkTracker()
  let pending: boolean | 'item' = 'item'
  let hiddenSaving = false
  let guardCalls = 0
  let receipt: Receipt = { n: 0, current: false }

  const sign = createSyncSign({
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    online: true,
    context: LIVE,
    work,
    hasActiveWork: () => hiddenSaving,
    hasPendingWork: () => {
      guardCalls++
      return pending
    },
  })

  const nextReceipt = (fromCache: boolean) => {
    receipt = receiveSnapshot(receipt, fromCache)
    sign.onReceipt(receipt)
    return receipt
  }

  const r0 = nextReceipt(false)
  sign.onConfirmed()
  sign.onApplied(r0, true)

  // Establish visible item wait at 1 s
  const w = deferred()
  sign.onWakeStart(w.promise)
  w.resolve()
  await clock.flushMicrotasks()
  sign.onSnapshotsInSync()
  await clock.advance(1_000)
  expectView(sign.state(), 'checking', 'An item has unsaved changes', ' 1s')
  expect(sign.waitingOnWork()).toBe(true)
  expect(typeof sign.waitingOnWork()).toBe('boolean')
  const ep = sign.state()!.episode

  // 1. New receipt overtakes item wait -> masks to generic while keeping elapsed & episode, then rechecks on apply
  guardCalls = 0
  const r1 = nextReceipt(false)
  expectView(sign.state(), 'checking', SYNC_SIGN_TEXT.checking, ' 1s')
  expect(sign.state()!.episode).toBe(ep)
  expect(guardCalls).toBe(0)
  await clock.advance(1_000)
  expectView(sign.state(), 'checking', SYNC_SIGN_TEXT.checking, ' 2s')
  expect(guardCalls).toBe(0)

  sign.onApplied(r1, true)
  expect(guardCalls, 'single guard recheck on receipt completion').toBe(1)
  expectView(sign.state(), 'checking', 'An item has unsaved changes', ' 2s')
  expect(sign.state()!.episode).toBe(ep)

  // 2. Active save (counted task) overtakes item wait -> masks to generic, rechecks on finish
  guardCalls = 0
  const endSave = work.begin()
  expectView(sign.state(), 'checking', SYNC_SIGN_TEXT.checking, ' 2s')
  expect(sign.state()!.episode).toBe(ep)
  expect(guardCalls).toBe(0)
  await clock.advance(1_000)
  expectView(sign.state(), 'unconfirmed', SYNC_SIGN_TEXT.unconfirmed, ' 3s')
  expect(guardCalls).toBe(0)

  endSave()
  expect(guardCalls, 'single guard recheck when counted save finishes').toBe(1)
  expectView(sign.state(), 'unconfirmed', 'An item has unsaved changes', ' 3s')
  expect(sign.state()!.episode).toBe(ep)

  // 3. Raw server op overtakes item wait -> masks to generic, rechecks on finish
  guardCalls = 0
  const endRaw = work.enterRawOp()
  expectView(sign.state(), 'unconfirmed', SYNC_SIGN_TEXT.unconfirmed, ' 3s')
  expect(guardCalls).toBe(0)
  endRaw()
  expect(guardCalls, 'single guard recheck when raw op finishes').toBe(1)
  expectView(sign.state(), 'unconfirmed', 'An item has unsaved changes', ' 3s')

  // 4. Hidden app-state active save overtakes item wait -> masks to generic, rechecks on finish
  guardCalls = 0
  hiddenSaving = true
  work.notifyChange()
  expectView(sign.state(), 'unconfirmed', SYNC_SIGN_TEXT.unconfirmed, ' 3s')
  expect(guardCalls).toBe(0)
  hiddenSaving = false
  work.notifyChange()
  expect(guardCalls, 'single guard recheck when hidden active save finishes').toBe(1)
  expectView(sign.state(), 'unconfirmed', 'An item has unsaved changes', ' 3s')

  // 5. New receipt arrives, item clears while receipt is in flight -> apply ends directly in green preserving elapsed
  guardCalls = 0
  const r2 = nextReceipt(false)
  expectView(sign.state(), 'unconfirmed', SYNC_SIGN_TEXT.unconfirmed, ' 3s')
  pending = false
  sign.onApplied(r2, true)
  expect(guardCalls).toBe(1)
  expectView(sign.state(), 'checked', 'Synced in 3s')
})

test('item wait message: return from hidden green revalidates once into item wait with Last sync and clears on revert', async () => {
  const clock = createClock()
  const work = createSyncWorkTracker()
  let pending: boolean | 'item' = false
  let guardCalls = 0
  let receipt: Receipt = { n: 0, current: false }

  const sign = createSyncSign({
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    online: true,
    context: LIVE,
    work,
    hasPendingWork: () => {
      guardCalls++
      return pending
    },
  })

  const r0 = receiveSnapshot(receipt, false)
  receipt = r0
  sign.onReceipt(r0)
  sign.onConfirmed()
  sign.onApplied(r0, true)

  // Earn visible green
  const w = deferred()
  sign.onWakeStart(w.promise)
  w.resolve()
  await clock.flushMicrotasks()
  sign.onSnapshotsInSync()
  expectView(sign.state(), 'checked', 'Synced in <1s')

  // Hide after 500 ms (1,500 ms green remaining), item becomes dirty while hidden
  await clock.advance(500)
  sign.setContext({ eligible: true, visible: false, suppressed: false })
  expect(sign.state()).toBeNull()
  pending = 'item'
  guardCalls = 0

  // Return to visible: single revalidation check demotes green to Last sync and shows item wait
  sign.setContext(LIVE)
  expect(guardCalls, 'return from hidden green checks guard exactly once').toBe(1)
  expectView(sign.state(), 'checking', 'An item has unsaved changes', '')
  expect(sign.state()?.secondary).toBe('Last sync · <1s')
  expect(sign.waitingOnWork()).toBe(true)

  // Display tick at 1 s and Last sync expiry at 1.5 s must not re-query the guard
  await clock.advance(1_000)
  expect(guardCalls, 'display tick after hidden-green revalidation must not query guard').toBe(1)
  expectView(sign.state(), 'checking', 'An item has unsaved changes', ' 1s')
  expect(sign.state()?.secondary).toBe('Last sync · <1s')

  await clock.advance(500)
  expect(guardCalls, 'Last sync expiry tick must not query guard').toBe(1)
  expectView(sign.state(), 'checking', 'An item has unsaved changes', ' 1s')
  expect(sign.state()?.secondary).toBeUndefined()

  // Clearing the item finishes immediately in green
  pending = false
  work.notifyChange()
  expect(guardCalls).toBe(2)
  expectView(sign.state(), 'checked', 'Synced in 1s')
  expect(sign.waitingOnWork()).toBe(false)
})

test('item wait message: dismissal, escalation, failure priority, and zero extra scans vs generic boolean wait', async () => {
  // 1. Dismissal of item wait silences 3 s escalation and late green, and press begun on generic wait dismisses item wait in same episode
  {
    const clock = createClock()
    const work = createSyncWorkTracker()
    let pending: boolean | 'item' = 'item'
    const sign = createSyncSign({
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      online: true,
      context: LIVE,
      work,
      hasPendingWork: () => pending,
    })
    const r0 = receiveSnapshot({ n: 0, current: false }, false)
    sign.onReceipt(r0)
    sign.onConfirmed()
    sign.onApplied(r0, true)

    const w = deferred()
    sign.onWakeStart(w.promise)
    await clock.advance(SYNC_SIGN_DELAY_MS)
    const pressStart = sign.state()!
    expectView(pressStart, 'checking', SYNC_SIGN_TEXT.checking, '')

    // Wake completes onto dirty item -> same episode, text becomes item wait
    w.resolve()
    await clock.flushMicrotasks()
    sign.onSnapshotsInSync()
    const itemState = sign.state()!
    expectView(itemState, 'checking', 'An item has unsaved changes', '')
    expect(itemState.episode).toBe(pressStart.episode)

    // Press begun during generic wait dismisses item wait in same episode
    sign.dismiss(pressStart)
    expect(sign.state()).toBeNull()

    // Stays silent past 3 s escalation and silences late green on revert
    await clock.advance(SYNC_SIGN_UNCONFIRMED_MS)
    expect(sign.state()).toBeNull()
    pending = false
    work.notifyChange()
    expect(sign.state()).toBeNull()
  }

  // 2. Failure priority over item wait (direct failure, failed debt at completion, failed debt at hidden-green revalidation, and red dismissal uncovering item wait)
  {
    const clock = createClock()
    const work = createSyncWorkTracker()
    let pending: boolean | 'item' = 'item'
    let debt: SyncFailureLabel | null = SYNC_FAILURE_TEXT.save
    let receipt: Receipt = { n: 0, current: false }
    const sign = createSyncSign({
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      online: true,
      context: LIVE,
      work,
      hasPendingWork: () => pending,
      readFailedDebt: () => debt,
    })
    const nextReceipt = (fromCache: boolean) => {
      receipt = receiveSnapshot(receipt, fromCache)
      sign.onReceipt(receipt)
      return receipt
    }
    const r0 = nextReceipt(false)
    sign.onConfirmed()
    sign.onApplied(r0, true)

    // Debt takes priority over 'item' at wake completion
    const w1 = deferred()
    sign.onWakeStart(w1.promise)
    expectView(sign.state(), 'failed', SYNC_FAILURE_TEXT.save)
    w1.resolve()
    await clock.flushMicrotasks()
    sign.onSnapshotsInSync()
    expectView(sign.state(), 'failed', SYNC_FAILURE_TEXT.save)

    // Clear debt, dismiss red, verify failure arriving during active item wait overrides it immediately
    debt = null
    sign.dismiss(sign.state()!)
    expect(sign.state()).toBeNull()

    const w2 = deferred()
    sign.onWakeStart(w2.promise)
    w2.resolve()
    await clock.flushMicrotasks()
    sign.onSnapshotsInSync()
    await clock.advance(SYNC_SIGN_DELAY_MS)
    expectView(sign.state(), 'checking', 'An item has unsaved changes', '')

    work.reportFailure(SYNC_FAILURE_TEXT.delete, work.generation())
    const redDelete = sign.state()!
    expectView(redDelete, 'failed', SYNC_FAILURE_TEXT.delete)

    // Independent newer receipt under red blocked on dirty item -> dismiss red after 1 s uncovers item wait with preserved elapsed
    const r1 = nextReceipt(false)
    sign.onApplied(r1, true)
    await clock.advance(1_000)
    expectView(sign.state(), 'failed', SYNC_FAILURE_TEXT.delete)
    sign.dismiss(redDelete)
    expectView(sign.state(), 'checking', 'An item has unsaved changes', ' 1s')

    // Return from hidden green with both dirty item and failed debt -> failure wins over item wait
    pending = false
    work.notifyChange()
    expectView(sign.state(), 'checked', 'Synced in 1s')
    sign.setContext({ eligible: true, visible: false, suppressed: false })
    pending = 'item'
    debt = SYNC_FAILURE_TEXT.apply
    sign.setContext(LIVE)
    expectView(sign.state(), 'failed', SYNC_FAILURE_TEXT.apply)
  }

  // 3. Zero extra guard calls for item wording compared with plain boolean wait across ticks and escalation
  const runWaitCounts = async (reason: true | 'item') => {
    const clock = createClock()
    const work = createSyncWorkTracker()
    let pending: boolean | 'item' = reason
    let guardCalls = 0
    const sign = createSyncSign({
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      online: true,
      context: LIVE,
      work,
      hasPendingWork: () => {
        guardCalls++
        return pending
      },
    })
    const r0 = receiveSnapshot({ n: 0, current: false }, false)
    sign.onReceipt(r0)
    sign.onConfirmed()
    sign.onApplied(r0, true)

    const w = deferred()
    sign.onWakeStart(w.promise)
    w.resolve()
    await clock.flushMicrotasks()
    sign.onSnapshotsInSync()
    await clock.advance(4_000)
    const ticksCalls = guardCalls
    const shownText = sign.state()?.text
    pending = false
    work.notifyChange()
    expect(sign.state()?.kind).toBe('checked')
    return { ticksCalls, totalCalls: guardCalls, shownText }
  }

  const withItem = await runWaitCounts('item')
  const withBool = await runWaitCounts(true)
  expect(withItem).toEqual({ ticksCalls: 1, totalCalls: 2, shownText: 'An item has unsaved changes' })
  expect(withBool).toEqual({ ticksCalls: 1, totalCalls: 2, shownText: SYNC_SIGN_TEXT.unconfirmed })
})
