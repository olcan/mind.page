import { expect, test } from '@playwright/test'
import { receiveSnapshot, type Receipt } from '../../src/live_signal.js'
import {
  SYNC_SIGN_CHECKED_MS,
  SYNC_SIGN_DELAY_MS,
  SYNC_SIGN_LONG_WAIT_MS,
  SYNC_SIGN_ORDINARY_MS,
  SYNC_SIGN_TEXT,
  SYNC_SIGN_UNCONFIRMED_MS,
  SYNC_SIGN_WAIT_TEXT,
  createSyncSign,
  type SyncSignContext,
  type SyncSignKind,
  type SyncSignLongWait,
  type SyncSignState,
} from '../../src/sync_sign.js'
import { createSyncWorkTracker, SYNC_FAILURE_TEXT, type SyncFailureLabel } from '../../src/sync_work.js'
import { createClock, deferred } from './sync_clock.js'

const LIVE: SyncSignContext = { eligible: true, visible: true, suppressed: false }
const ORDINARY_MS = SYNC_SIGN_ORDINARY_MS
const REJECTED_TEXT = SYNC_SIGN_WAIT_TEXT.rejected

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

test('sustained ordinary bursts stay quiet through 9,999 ms, show yellow directly at 10 s, and end in green', async () => {
  let workChecks = 0
  const { clock, sign, history, nextReceipt } = makeSettled(true, () => {
    workChecks++
    return false
  })

  const t0 = clock.now()
  const r1 = nextReceipt(false)
  expect(clock.activeCount()).toBe(1)
  expect(clock.activeDeadlines()).toEqual([t0 + ORDINARY_MS])
  await clock.advance(200)
  const r2 = nextReceipt(false) // supersedes r1 without resetting the 10 s timer
  await clock.advance(100)
  sign.onApplied(r1, true) // stale application ignored
  await clock.advance(ORDINARY_MS - 301) // 9,999 ms since r1
  expect(sign.state()).toBeNull()
  expect(history).toEqual([])
  expect(clock.activeCount()).toBe(1)

  await clock.advance(1) // 10,000 ms since r1 -> yellow directly
  expectView(sign.state(), 'unconfirmed', SYNC_SIGN_TEXT.unconfirmed, ' 10s')

  const r3 = nextReceipt(false)
  sign.onApplied(r2, true) // stale application ignored
  await clock.advance(999)
  expectView(sign.state(), 'unconfirmed', SYNC_SIGN_TEXT.unconfirmed, ' 10s')

  await clock.advance(1) // 11,000 ms since r1
  expectView(sign.state(), 'unconfirmed', SYNC_SIGN_TEXT.unconfirmed, ' 11s')
  expect(workChecks).toBe(0)

  sign.onApplied(r3, true) // visible slow application owes a green ending
  expectView(sign.state(), 'checked', 'Synced in 11s', '')
  expect(workChecks).toBe(1)
  await clock.advance(SYNC_SIGN_CHECKED_MS)
  expect(sign.state()).toBeNull()
  expect(history.map(s => (s ? `${s.kind}:${s.text}${s.elapsed}` : null))).toEqual([
    `unconfirmed:${SYNC_SIGN_TEXT.unconfirmed} 10s`,
    `unconfirmed:${SYNC_SIGN_TEXT.unconfirmed} 11s`,
    'checked:Synced in 11s',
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

test('wake rejection shows orange Sync check unsuccessful immediately (keeping total wait) and confirms on recovery or fresh wake', async () => {
  const { clock, sign, nextReceipt } = makeSettled()

  const fail1 = deferred()
  sign.onWakeStart(fail1.promise)
  await clock.advance(100)
  fail1.reject(Object.assign(new Error('unavailable'), { code: 'unavailable' }))
  await clock.flushMicrotasks()
  expectView(sign.state(), 'unconfirmed', REJECTED_TEXT, '', true)

  // Total wait keeps counting from wake start (even though rejection ended neutral waiting early)
  await clock.advance(900) // 1_000 ms since wake start
  expectView(sign.state(), 'unconfirmed', REJECTED_TEXT, ' 1s', true)

  // Local write without cache transition does not clear
  const local = nextReceipt(false)
  sign.onApplied(local, true)
  expectView(sign.state(), 'unconfirmed', REJECTED_TEXT, ' 1s', true)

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
  expectView(sign.state(), 'unconfirmed', REJECTED_TEXT, '', true)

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

  // Return after a short hide (no new wake read): doubt was NOT erased, hidden time is not counted, and hiding does not force yellow
  await clock.advance(1_000)
  sign.setContext(LIVE)
  expect(sign.state()).toBeNull()
  await clock.advance(SYNC_SIGN_DELAY_MS - 200) // 500 ms total foreground
  expectView(sign.state(), 'checking', SYNC_SIGN_TEXT.checking, '')

  // Returning wake starts BEFORE visibility refresh (route order): already shown wait resumes without blank interval, confirms green
  sign.setContext({ ...LIVE, visible: false })
  const wake4 = deferred()
  sign.onWakeStart(wake4.promise)
  sign.setContext(LIVE)
  expectView(sign.state(), 'checking', SYNC_SIGN_TEXT.checking, '')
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
      if (!expectRejected) await clock.advance(SYNC_SIGN_DELAY_MS)
      const expectedKind: SyncSignKind = expectRejected ? 'unconfirmed' : 'checking'
      const expectedText = expectRejected ? REJECTED_TEXT : SYNC_SIGN_TEXT.checking
      const expectedElapsed = expectRejected ? ' 1s' : ''
      expectView(sign.state(), expectedKind, expectedText, expectedElapsed, expectRejected)

      if (order === 'applied-before') {
        sign.onApplied(nextReceipt(false), true)
      } else if (order === 'held-across') {
        sign.onApplied(mid, true)
      } else if (order === 'held-superseded-confirming') {
        sign.onApplied(nextReceipt(false), true)
      } else {
        sign.onApplied(nextReceipt(false), false)
      }
      expectView(sign.state(), expectedKind, expectedText, expectedElapsed, expectRejected)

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
    if (!expectRejected) await clock.advance(SYNC_SIGN_DELAY_MS)
    const expectedKind: SyncSignKind = expectRejected ? 'unconfirmed' : 'checking'
    const expectedText = expectRejected ? REJECTED_TEXT : SYNC_SIGN_TEXT.checking
    const expectedElapsed = expectRejected ? ' 1s' : ''
    expectView(sign.state(), expectedKind, expectedText, expectedElapsed, expectRejected)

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
  await clock.advance(ORDINARY_MS)
  expectView(sign.state(), 'unconfirmed', SYNC_SIGN_TEXT.unconfirmed, ' 10s')
  sign.setContext({ ...LIVE, visible: false })
  expect(sign.state()).toBeNull()
  sign.onApplied(nextReceipt(false), true)
  expect(sign.state()).toBeNull()
  sign.setContext(LIVE)
  expectView(sign.state(), 'checked', 'Synced in 10s', '')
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

  // Hide 10 ms into green, silent hold taken while hidden -> revalidation retires stale green without conferring early admission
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
    expect(s.state(), 'hold discovered on return retires stale green without forcing immediate wait').toBeNull()
    await c.advance(SYNC_SIGN_DELAY_MS)
    expect(s.state(), 'blocker discovered on revalidation alone does not confer early admission').toBeNull()
    await c.advance(ORDINARY_MS - SYNC_SIGN_DELAY_MS - 1)
    expect(s.state()).toBeNull()
    await c.advance(1)
    expectView(s.state(), 'unconfirmed', SYNC_SIGN_TEXT.unconfirmed, ' 10s')
    expect(s.state()?.secondary).toBeUndefined()
    held = false
    s.onWorkChange()
    expectView(s.state(), 'checked', 'Synced in 10s', '')
  }

  // Real return order (setOnline -> onWakeStart -> visible) with green paused after 100 ms keeps 500 ms wake grace and Last sync when shown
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
    expect(s.state(), 'fresh return wake after paused green keeps 500 ms grace').toBeNull()
    await c.advance(SYNC_SIGN_DELAY_MS)
    expect(s.state()?.kind).toBe('checking')
    expect(s.state()?.secondary).toBe('Last sync · <1s')
    await c.advance(1_399)
    expect(s.state()?.secondary).toBe('Last sync · <1s')
    await c.advance(1)
    expect(s.state()?.secondary).toBeUndefined()
    w2.resolve()
    await c.flushMicrotasks()
    s.onSnapshotsInSync()
    expectView(s.state(), 'checked', 'Synced in 1s', '')
  }

  // Replacement wake completing entirely under suppression consumes Last sync; 30 s later unrelated ordinary wait keeps 10 s grace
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
    await c.advance(ORDINARY_MS - 1)
    expect(s.state(), 'wholly unseen later ordinary wait keeps 10 s grace').toBeNull()
    await c.advance(1)
    expect(s.state()?.kind).toBe('unconfirmed')
    expect(s.state()?.secondary, 'consumed Last sync must not surface 30 s later').toBeUndefined()
    s.onApplied(r, true)
    expectView(s.state(), 'checked', 'Synced in 10s', '')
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
      expect(s.state(), 'fresh wake interrupting green keeps 500 ms grace').toBeNull()
      await c.advance(SYNC_SIGN_DELAY_MS)
      expectView(s.state(), 'checking', SYNC_SIGN_TEXT.checking, '')
      expect(s.state()?.secondary).toBe('Last sync · <1s')
      await c.advance(1_199)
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
      expect(s.state(), 'ordinary task interrupting green retires green quietly').toBeNull()
      await c.advance(10)
      end()
      expect(s.state(), 'completing quiet task after retired green earns no second green').toBeNull()
      expect(c.activeCount()).toBe(0)
    } else if (mode === 'raw-op') {
      const end = work.enterRawOp()
      expect(s.state(), 'ordinary raw op interrupting green retires green quietly').toBeNull()
      await c.advance(10)
      end()
      expect(s.state(), 'completing quiet raw op after retired green earns no second green').toBeNull()
      expect(c.activeCount()).toBe(0)
    } else {
      receipt = receiveSnapshot(receipt, false)
      s.onReceipt(receipt)
      s.onApplied(receipt, false)
      expect(s.state(), 'pending-write overlay during green retires green quietly').toBeNull()
      await c.advance(10)
      receipt = receiveSnapshot(receipt, false)
      s.onReceipt(receipt)
      s.onApplied(receipt, true)
      expect(s.state(), 'fast ack after retired green earns no second green').toBeNull()
      expect(c.activeCount()).toBe(0)
    }
  }

  // Fast clean metadata follow-up at +1 ms protects original 2 s green; 1,200 ms ordinary follow-up retires green quietly without second green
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
    expect(s.state(), 'ordinary 1.2 s follow-up retires green quietly').toBeNull()
    s.onApplied(slow, true)
    expect(s.state(), 'unseen ordinary follow-up earns no second green').toBeNull()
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
  await c2.advance(ORDINARY_MS)
  expectView(s2.state(), 'unconfirmed', SYNC_SIGN_TEXT.unconfirmed, ' 10s')
  await c2.advance(1_000) // 11 s
  expectView(s2.state(), 'unconfirmed', SYNC_SIGN_TEXT.unconfirmed, ' 11s')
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

  // Start recovery from displayed Offline (early display, no wake, so hiding does not immediately flip to unconfirmed)
  sign.setOnline(false)
  sign.setOnline(true)
  nextReceipt(true)
  await clock.advance(1_000)
  expectView(sign.state(), 'checking', SYNC_SIGN_TEXT.checking, ' 1s')
  expect(clock.activeCount()).toBe(1)

  // Hiding stops cosmetic ticks (zero timers) and pauses BOTH displayed wait and shade (no yellow from hiding)
  sign.setContext({ ...LIVE, visible: false })
  expect(sign.state()).toBeNull()
  expect(clock.activeCount()).toBe(0)
  await clock.advance(2_500) // 2.5 s hidden (excluded from displayed wait and shade)
  expect(clock.activeCount()).toBe(0)
  sign.setContext(LIVE)
  expectView(sign.state(), 'checking', SYNC_SIGN_TEXT.checking, ' 1s')
  await clock.advance(2_000) // 3 s total foreground -> yellow
  expectView(sign.state(), 'unconfirmed', SYNC_SIGN_TEXT.unconfirmed, ' 3s')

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
  expectView(sign.state(), 'unconfirmed', REJECTED_TEXT, ' 4s', true)

  // Retry after 4 s orange clears orange and uses carried 4 s age (yellow, not grey); press spanning yellow ticks dismisses
  const w2 = deferred()
  sign.onWakeStart(w2.promise)
  expectView(sign.state(), 'unconfirmed', 'Waiting for sync…', ' 4s', false)
  const pressedYellow = sign.state()!
  await clock.advance(SYNC_SIGN_UNCONFIRMED_MS)
  expectView(sign.state(), 'unconfirmed', 'Waiting for sync…', ' 7s', false)
  sign.dismiss(pressedYellow)
  expect(sign.state()).toBeNull()

  // Press spanning neutral -> yellow (same message) DOES dismiss; press spanning waiting -> orange rejection DOES NOT
  const w2b = deferred()
  sign.onWakeStart(w2b.promise)
  await clock.advance(SYNC_SIGN_DELAY_MS)
  const pressedNeutral = sign.state()!
  expectView(pressedNeutral, 'checking', 'Waiting for sync…', '', false)
  await clock.advance(SYNC_SIGN_UNCONFIRMED_MS - SYNC_SIGN_DELAY_MS)
  expectView(sign.state(), 'unconfirmed', 'Waiting for sync…', ' 3s', false)
  sign.dismiss(pressedNeutral)
  expect(sign.state()).toBeNull()

  const w3 = deferred()
  sign.onWakeStart(w3.promise)
  await clock.advance(SYNC_SIGN_DELAY_MS)
  const pressedWaiting = sign.state()!
  expectView(pressedWaiting, 'checking', 'Waiting for sync…', '', false)
  w3.reject(new Error('unavailable'))
  await clock.flushMicrotasks()
  expectView(sign.state(), 'unconfirmed', REJECTED_TEXT, '', true)
  sign.dismiss(pressedWaiting)
  expectView(sign.state(), 'unconfirmed', REJECTED_TEXT, '', true)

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

  // Fresh wake at 1m keeps yellow shade and 2m deadline (no attempt-age recolouring to grey)
  const w2 = deferred()
  sign.onWakeStart(w2.promise)
  expectView(sign.state(), 'unconfirmed', 'Waiting for sync…', ' 1m', false)
  expect(clock.activeCount()).toBe(1)
  expect(clock.activeDeadlines()).toEqual([t0 + 120_000])
  await clock.advance(1_000)
  expectView(sign.state(), 'unconfirmed', 'Waiting for sync…', ' 1m', false)

  // Dismissing waiting followed by an independent fresh wake starts BOTH number and shade over at 0 (500 ms grace)
  sign.dismiss(sign.state()!)
  expect(sign.state()).toBeNull()
  expect(clock.activeCount()).toBe(0)
  await clock.advance(200)
  const t2b = clock.now()
  const w2b = deferred()
  sign.onWakeStart(w2b.promise)
  expect(sign.state()).toBeNull()
  expect(clock.activeDeadlines()).toEqual([t2b + SYNC_SIGN_DELAY_MS])
  await clock.advance(SYNC_SIGN_DELAY_MS)
  expectView(sign.state(), 'checking', 'Waiting for sync…', '', false)
  expect(clock.activeDeadlines()).toEqual([t2b + 1_000])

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

  // 1. Hide during a pending wake is NOT a rejection and does NOT force yellow:
  //    short return keeps remaining grace + grey, and stale answer/rejection are ignored
  const wHideAns = deferred()
  sign.onWakeStart(wHideAns.promise)
  await clock.advance(300)
  sign.setContext({ ...LIVE, visible: false })
  await clock.advance(1_000)
  sign.setContext(LIVE)
  expect(sign.state()).toBeNull()
  await clock.advance(200) // 500 ms foreground
  expectView(sign.state(), 'checking', 'Waiting for sync…', '', false)
  wHideAns.resolve()
  await clock.flushMicrotasks()
  sign.onSnapshotsInSync()
  expectView(sign.state(), 'checking', 'Waiting for sync…', '', false)

  // Same with a stale rejection after hide during a pending wake: keeps carried age & grey (never orange)
  const wHideRej = deferred()
  sign.onWakeStart(wHideRej.promise)
  await clock.advance(200) // 700 ms total
  sign.setContext({ ...LIVE, visible: false })
  await clock.advance(1_000)
  sign.setContext(LIVE)
  expectView(sign.state(), 'checking', 'Waiting for sync…', '', false)
  wHideRej.reject(new Error('unavailable'))
  await clock.flushMicrotasks()
  expectView(sign.state(), 'checking', 'Waiting for sync…', '', false)

  // 2. Superseded wake's late rejection never sets rejected on the replacement check; escalates to yellow at 3 s total
  const wOld = deferred()
  sign.onWakeStart(wOld.promise)
  const wNew = deferred()
  sign.onWakeStart(wNew.promise)
  wOld.reject(new Error('stale'))
  await clock.flushMicrotasks()
  expectView(sign.state(), 'checking', 'Waiting for sync…', '', false)
  await clock.advance(2_299) // 2,999 ms total foreground
  expectView(sign.state(), 'checking', 'Waiting for sync…', ' 2s', false)
  await clock.advance(1) // 3,000 ms total foreground
  expectView(sign.state(), 'unconfirmed', 'Waiting for sync…', ' 3s', false)

  // 3. Rejection of current attempt sets orange with distinct words (keeping carried visible wait)
  const wRej1 = deferred()
  sign.onWakeStart(wRej1.promise)
  expectView(sign.state(), 'unconfirmed', 'Waiting for sync…', ' 3s', false)
  await clock.advance(1_200) // 4,200 ms total
  wRej1.reject(new Error('unavailable'))
  await clock.flushMicrotasks()
  expectView(sign.state(), 'unconfirmed', REJECTED_TEXT, ' 4s', true)

  // Offline -> online starts a new episode and clears both carry and rejected (stays neutral, then yellow at 3 s)
  sign.setOnline(false)
  expectView(sign.state(), 'offline', SYNC_SIGN_TEXT.offline, '', false)
  sign.setOnline(true)
  expectView(sign.state(), 'checking', 'Waiting for sync…', '', false)
  await clock.advance(SYNC_SIGN_UNCONFIRMED_MS)
  expectView(sign.state(), 'unconfirmed', 'Waiting for sync…', ' 3s', false)

  // Rejection cleared by fresh wake (carries 3 s wait -> immediately yellow 3s, NOT grey; stalling 3 s more shows yellow 6s)
  const wRej2 = deferred()
  sign.onWakeStart(wRej2.promise)
  wRej2.reject(new Error('unavailable'))
  await clock.flushMicrotasks()
  expectView(sign.state(), 'unconfirmed', REJECTED_TEXT, ' 3s', true)

  const wFresh = deferred()
  sign.onWakeStart(wFresh.promise)
  expectView(sign.state(), 'unconfirmed', 'Waiting for sync…', ' 3s', false)
  await clock.advance(SYNC_SIGN_UNCONFIRMED_MS)
  expectView(sign.state(), 'unconfirmed', 'Waiting for sync…', ' 6s', false)

  // Rejection leaves wakeState idle so cache-to-server recovery resolves with total carried wait and clears rejected
  const wRej3 = deferred()
  sign.onWakeStart(wRej3.promise)
  await clock.advance(2_000)
  wRej3.reject(new Error('unavailable'))
  await clock.flushMicrotasks()
  expectView(sign.state(), 'unconfirmed', REJECTED_TEXT, ' 8s', true)
  nextReceipt(true)
  sign.onApplied(nextReceipt(false), true)
  expectView(sign.state(), 'checked', 'Synced in 8s', '', false)
  await clock.advance(SYNC_SIGN_CHECKED_MS)
  expect(sign.state()).toBeNull()

  // Next unrelated slow episode escalates to yellow at 10 s (rejected stays cleared)
  nextReceipt(true)
  await clock.advance(ORDINARY_MS)
  expectView(sign.state(), 'unconfirmed', 'Waiting for sync…', ' 10s', false)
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
    expectView(sign.state(), 'unconfirmed', 'Waiting for sync…', ' 20s', false) // already shown wait resumes immediately in yellow

    // Stale completion of w1 is ignored
    w1.resolve()
    await clock.flushMicrotasks()
    sign.onSnapshotsInSync()
    expectView(sign.state(), 'unconfirmed', 'Waiting for sync…', ' 20s', false)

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

  // 2. >= 20 s away with fresh check: resumes immediately in yellow 20s (no blank gap, no grey reset), ticks on carried boundary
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
    expectView(sign.state(), 'unconfirmed', 'Waiting for sync…', ' 20s', false)
    expect(clock.activeCount()).toBe(1)
    expect(clock.activeDeadlines()).toEqual([tRet + 700]) // 21s tick

    await clock.advance(700) // +700 ms -> 21s
    expectView(sign.state(), 'unconfirmed', 'Waiting for sync…', ' 21s', false)
    await clock.advance(3_000) // +3_700 ms -> 24s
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

  // 4. < 20 s away (2 s) WITH a fresh check (interrupted long probe re-running): resumes immediately in yellow 20s -> Synced in 20s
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
    expectView(sign.state(), 'unconfirmed', 'Waiting for sync…', ' 20s', false)
    await clock.advance(250)
    w2.resolve()
    await clock.flushMicrotasks()
    sign.onSnapshotsInSync()
    expectView(sign.state(), 'checked', 'Synced in 20s', '', false)
    await clock.advance(SYNC_SIGN_CHECKED_MS)
    expect(sign.state()).toBeNull()
  }

  // 5. Keeps time already counted before the first label appeared (< 500 ms before hide) and arms for remaining grace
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
    await clock.advance(99) // 499 ms total visible
    expect(sign.state()).toBeNull()
    await clock.advance(1) // +100 ms -> 500 ms total visible
    expectView(sign.state(), 'checking', 'Waiting for sync…', '', false)
    await clock.advance(500) // +600 ms -> 1_000 ms total visible -> 1s
    expectView(sign.state(), 'checking', 'Waiting for sync…', ' 1s', false)
    w2.resolve()
    await clock.flushMicrotasks()
    sign.onSnapshotsInSync()
    expectView(sign.state(), 'checked', 'Synced in 1s', '', false)
    await clock.advance(SYNC_SIGN_CHECKED_MS)
    expect(sign.state()).toBeNull()
  }

  // 6. Second (and third) hide across mixed fresh-check and no-read returns excludes every hidden interval and keeps yellow
  {
    const { clock, sign } = makeSettled()
    const w1 = deferred()
    sign.onWakeStart(w1.promise)
    await clock.advance(10_400)
    expectView(sign.state(), 'unconfirmed', 'Waiting for sync…', ' 10s', false)

    // Hide #1: 20 s away -> return with fresh w2 -> immediately yellow 10s -> wait 5 s visibly (15.4 s total visible)
    sign.setContext({ ...LIVE, visible: false })
    await clock.advance(20_000)
    const w2 = deferred()
    sign.onWakeStart(w2.promise)
    sign.setContext(LIVE)
    expectView(sign.state(), 'unconfirmed', 'Waiting for sync…', ' 10s', false)
    await clock.advance(3_000)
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

    // Hide #3: 25 s away -> return with fresh w3 -> immediately yellow 16s -> confirms 250 ms later -> Synced in 16s (75 s away excluded)
    sign.setContext({ ...LIVE, visible: false })
    await clock.advance(25_000)
    const w3 = deferred()
    sign.onWakeStart(w3.promise)
    sign.setContext(LIVE)
    expectView(sign.state(), 'unconfirmed', 'Waiting for sync…', ' 16s', false)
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
    expectView(sign.state(), 'unconfirmed', mode === 'orange-wake' ? REJECTED_TEXT : 'Waiting for sync…', ' 20s', mode === 'orange-wake')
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
    expectView(sign.state(), 'unconfirmed', 'Waiting for sync…', ' 20s', false)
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
    expectView(sign.state(), 'unconfirmed', REJECTED_TEXT, ' 20s', true)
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
    sign.setOnline(false)
    sign.setOnline(true)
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
    expect(sign.state()).toBeNull()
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
    expectView(sign.state(), 'unconfirmed', SYNC_SIGN_TEXT.unconfirmed, ' 20s', false)
    await clock.advance(250)
    w2.resolve()
    await clock.flushMicrotasks()
    sign.onSnapshotsInSync()
    expectView(sign.state(), 'unconfirmed', SYNC_SIGN_TEXT.unconfirmed, ' 20s', false)
    expect(clock.activeCount()).toBe(1)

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
    expectView(sign.state(), 'unconfirmed', SYNC_SIGN_TEXT.unconfirmed, ' 20s', false)
    await clock.advance(250)
    w2.resolve()
    await clock.flushMicrotasks()
    sign.onSnapshotsInSync()
    expectView(sign.state(), 'unconfirmed', SYNC_SIGN_TEXT.unconfirmed, ' 20s', false)
    expect(clock.activeCount()).toBe(1)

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

  // 4a. Hidden offline/online (no Offline displayed) preserves carried wait; visible Offline + reconnect resets carry
  {
    const { clock, sign } = makeSettled()
    const w1 = deferred()
    sign.onWakeStart(w1.promise)
    await clock.advance(20_300)
    expectView(sign.state(), 'unconfirmed', 'Waiting for sync…', ' 20s', false)
    sign.setContext({ ...LIVE, visible: false })
    await clock.advance(1_000)
    sign.setOnline(false)
    await clock.advance(1_000)
    sign.setOnline(true)
    const w2 = deferred()
    sign.onWakeStart(w2.promise)
    sign.setContext(LIVE)
    expectView(sign.state(), 'unconfirmed', 'Waiting for sync…', ' 20s', false)
    await clock.advance(250)
    w2.resolve()
    await clock.flushMicrotasks()
    sign.onSnapshotsInSync()
    expectView(sign.state(), 'checked', 'Synced in 20s', '', false)
  }
  // 4b. Visible displayed Offline + reconnect clears carry and resets shade to grey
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
  // 1. Wait starting from cache while already suppressed after first confirmation stays quiet on lift until 10 s and excludes suppressed time
  {
    const { clock, sign, nextReceipt } = makeSettled()
    sign.setContext({ ...LIVE, suppressed: true })
    nextReceipt(true)
    await clock.advance(8_000)
    expect(sign.state()).toBeNull()

    sign.setContext(LIVE)
    expect(sign.state()).toBeNull()
    await clock.advance(250)
    sign.onApplied(nextReceipt(false), true)
    expect(sign.state()).toBeNull()
    expect(clock.activeCount()).toBe(0)
  }

  // 2. Offline -> online while already suppressed (Offline never displayed) stays quiet on lift and excludes suppressed time
  {
    const { clock, sign, nextReceipt } = makeSettled()
    sign.setContext({ ...LIVE, suppressed: true })
    sign.setOnline(false)
    sign.setOnline(true)
    await clock.advance(8_000)
    expect(sign.state()).toBeNull()

    sign.setContext(LIVE)
    expect(sign.state()).toBeNull()
    await clock.advance(250)
    nextReceipt(true)
    sign.onApplied(nextReceipt(false), true)
    expect(sign.state()).toBeNull()
    expect(clock.activeCount()).toBe(0)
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

test('carried wait: carried minute with fresh attempt resumes immediately in yellow without blank gap or grey reset on one timer', async () => {
  // 1. 60 s carried -> 20 s away -> fresh attempt: resumes immediately as yellow 1m -> 2m at +60 s on one timer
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
    expectView(sign.state(), 'unconfirmed', 'Waiting for sync…', ' 1m', false)
    expect(clock.activeCount()).toBe(1)
    expect(clock.activeDeadlines()).toEqual([t2 + 60_000])

    await clock.advance(60_000) // +60_000 ms: 2m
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

  // 2. Carried 59.2 s crossing 1m boundary after fresh attempt: stays yellow 59s -> yellow 1m at +800 ms -> 2m at +60_800 ms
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
    expectView(sign.state(), 'unconfirmed', 'Waiting for sync…', ' 59s', false)
    expect(clock.activeCount()).toBe(1)
    expect(clock.activeDeadlines()).toEqual([t3 + 800])

    await clock.advance(800) // +800 ms -> 60_000 ms (1m), still yellow; next is +60_800 ms (2m)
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
    expect(sign.state(), `${code}: ordinary receipt stays quiet at 600 ms`).toBeNull()
    await clock.advance(ORDINARY_MS - 600)
    expect(sign.state()?.kind).toBe('unconfirmed')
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
    await clock.advance(ORDINARY_MS)
    expect(sign.state()?.kind).toBe('unconfirmed')
    sign.onApplied(r1, true)
    expect(sign.state()?.kind).toBe('checked')
    await clock.advance(SYNC_SIGN_CHECKED_MS)

    // Subsequent cache catch-up after dismissed failure
    work.reportFailure(SYNC_FAILURE_TEXT.delete, work.generation())
    sign.dismiss(sign.state()!)
    nextReceipt(true)
    await clock.advance(ORDINARY_MS)
    expect(sign.state()?.kind).toBe('unconfirmed')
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
    name: 'round 57 group 3 [ordinary current receipt B under red -> 10,200 ms -> dismiss A -> apply B 100 ms later -> unconfirmed 10s then Synced in 10s]',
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

      await clock.advance(10_200)
      guardCalls = 0
      sign.dismiss(sign.state()!)
      expectView(sign.state(), 'unconfirmed', SYNC_SIGN_TEXT.unconfirmed, ' 10s')

      await clock.advance(100)
      sign.onApplied(rB, true)
      expect(guardCalls, 'guard must run before green').toBeGreaterThan(0)
      expectView(sign.state(), 'checked', 'Synced in 10s', '')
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
      expect(sign.state(), 'only 100 ms into B2 stays within 10 s grace (not 5 s from B1)').toBeNull()

      await clock.advance(ORDINARY_MS - 101)
      expect(sign.state()).toBeNull()
      await clock.advance(1)
      expectView(sign.state(), 'unconfirmed', SYNC_SIGN_TEXT.unconfirmed, ' 10s')
      sign.onApplied(rB2, true)
      expectView(sign.state(), 'checked', 'Synced in 10s', '')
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
  // Family 2: Ordinary receipt B applied early (150 ms), red dismissed early (250 ms < 10 s), work crosses 10 s vs finishes fast (10 orders)
  ...([...HELD_WORK_KINDS, 'pending-write'] as const).flatMap(workKind =>
    ([false, true] as const).map(fastFinish => ({
      name: `round 58 point 2 [ordinary+${workKind} early-dismiss ${fastFinish ? 'fast-5000ms' : 'crosses-10000ms'}]`,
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
      name: `round 58 point 2 [converse wake+${priorWork} -> 5s idle -> B2 ${b2Slow ? 'slow-10000ms' : 'fast-5000ms'}]`,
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

    const isOrdinarySlow = tc.family === 'ordinary-held-slow' || tc.family === 'ordinary-pending-write-slow'
    const slowKind: SyncSignKind = isOrdinarySlow ? 'unconfirmed' : 'checking'
    const slowElapsed = isOrdinarySlow ? ' 10s' : ' 1s'
    const slowSynced = isOrdinarySlow ? 'Synced in 10s' : 'Synced in 1s'

    const assertSlowRedStep = (step: string, dismissed: boolean, finished: boolean) => {
      if (!dismissed) {
        expect(sign.state()?.kind, `before dismiss (${step}): red stays up`).toBe('failed')
        expect(greenCount(), `before dismiss (${step}): zero premature green`).toBe(0)
      } else if (step === 'dismiss-A' && finished) {
        expect(sign.state(), 'check completed wholly under A stays quiet on dismissal').toBeNull()
        expect(greenCount(), 'completed check under A never flashes green').toBe(0)
      } else if (!finished) {
        expect(sign.state()?.kind, `unfinished after ${step}: must stay waiting, never blank`).toBe(slowKind)
        expect(sign.state()?.elapsed).toBe(slowElapsed)
        expect(greenCount(), `unfinished after ${step}: zero early green`).toBe(0)
      } else {
        expect(sign.state()?.kind, `finished at ${step}: must end green`).toBe('checked')
        expect(sign.state()?.text).toBe(slowSynced)
        expect(greenCount(), 'exactly one green ending').toBe(1)
      }
    }

    if (tc.family === 'ordinary-held-slow') {
      const rB = nextReceipt(false)
      const releaseWork = startHeld(tc.workKind)
      await clock.advance(10_200)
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
      await clock.advance(10_200)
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
      await clock.advance(100) // t = 250 ms (< 10 s grace)
      sign.dismiss(redState)
      expect(sign.state(), 'at 250 ms (< 10 s grace) bar stays quiet').toBeNull()
      if (tc.fastFinish) {
        await clock.advance(4_750) // t = 5,000 ms (< 10 s grace)
        expect(sign.state(), 'at 5 s (< 10 s grace) bar stays quiet').toBeNull()
        if (tc.workKind === 'pending-write') {
          const rClean = nextReceipt(false)
          sign.onApplied(rClean, true)
        } else {
          releaseWork!()
        }
        await clock.advance(6_000)
        expect(sign.state(), 'ordinary check finishing before 10 s stays quiet').toBeNull()
        expect(greenCount(), 'ordinary check finishing before 10 s emits zero green').toBe(0)
      } else {
        await clock.advance(ORDINARY_MS - 251) // t = 9,999 ms
        expect(sign.state(), 'at 9,999 ms bar stays quiet').toBeNull()
        await clock.advance(1) // t = 10,000 ms
        expect(sign.state()?.kind, 'unfinished check crossing 10 s after early dismissal shows yellow').toBe('unconfirmed')
        await clock.advance(150) // t = 10,150 ms
        if (tc.workKind === 'pending-write') {
          const rClean = nextReceipt(false)
          sign.onApplied(rClean, true)
        } else {
          releaseWork!()
        }
        expect(sign.state()?.kind, 'unfinished check crossing 10 s ends green on release').toBe('checked')
        expect(sign.state()?.text).toBe('Synced in 10s')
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
    expect(sign.state(), 'B2 gets its own 10 s grace and must not inherit 5 s idle time of A').toBeNull()

    if (!tc.b2Slow) {
      await clock.advance(4_900) // 5,000 ms total (< 10 s)
      expect(sign.state(), 'ordinary B2 stays quiet at 5 s').toBeNull()
      sign.onApplied(rB2, true)
      expect(sign.state(), 'fast B2 stays quiet').toBeNull()
      expect(greenCount()).toBe(0)
    } else {
      await clock.advance(ORDINARY_MS - 101) // 9,999 ms total into B2
      expect(sign.state(), 'ordinary B2 stays quiet at 9,999 ms').toBeNull()
      await clock.advance(1) // 10,000 ms total into B2
      expectView(sign.state(), 'unconfirmed', SYNC_SIGN_TEXT.unconfirmed, ' 10s')
      sign.onApplied(rB2, true)
      expectView(sign.state(), 'checked', 'Synced in 10s', '')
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
        if (rel < ORDINARY_MS) {
          if (state !== null || greens !== 0) {
            mismatch = `${label} @${rel}ms (${point}): expected quiet during 10s grace, got ${state?.kind ?? 'null'} (greens=${greens})`
          }
        } else {
          if (state?.kind !== 'unconfirmed' || state?.elapsed !== ' 10s' || greens !== 0) {
            mismatch = `${label} @${rel}ms (${point}): expected unconfirmed 10s (no leaked 5s elapsed) / 0 green, got ${state?.kind ?? 'null'} elapsed=${JSON.stringify(state?.elapsed)} (greens=${greens})`
          }
        }
        return
      }
      if (finishedAtRel !== null && finishedAtRel < ORDINARY_MS) {
        if (state !== null || greens !== 0) {
          mismatch = `${label} @${rel}ms (${point}): expected quiet after <10s clean finish, got ${state?.kind ?? 'null'} (greens=${greens})`
        }
      } else {
        if (state?.kind !== 'checked' || state?.text !== 'Synced in 10s' || greens !== 1) {
          mismatch = `${label} @${rel}ms (${point}): expected Synced in 10s (1 green), got ${state?.kind ?? 'null'} text=${JSON.stringify(state?.text)} (greens=${greens})`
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

    const preEvents = sched.order.slice(0, sched.preGraceCount).map((step, i) => ({ rel: 9_500 + (i + 1) * 100, step }))
    const postEvents = sched.order.slice(sched.preGraceCount).map((step, i) => ({ rel: 10_150 + i * 100, step }))

    for (const ev of preEvents) {
      await clock.advance(t0 + ev.rel - clock.now())
      runStep(ev.step, ev.rel)
      checkPoint(ev.step, ev.rel)
    }
    await clock.advance(t0 + ORDINARY_MS - clock.now())
    checkPoint('grace-10000ms', ORDINARY_MS)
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

test('unsaved result: wake or shown wait finishes once with brief neutral Found unsaved item changes for 2 s, no seconds, no late green; unseen ordinary work stays quiet', async () => {

  // 1. Fast wake onto passive 'item' -> immediate neutral unsaved result for exact 2 s, no seconds, expires to null, revert earns no green
  {
    const clock = createClock()
    const work = createSyncWorkTracker()
    const history: Array<SyncSignState | null> = []
    let pending: boolean | 'item' = 'item'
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
      onChange: s => history.push(s),
    })
    const r0 = receiveSnapshot({ n: 0, current: false }, false)
    sign.onReceipt(r0)
    sign.onConfirmed()
    sign.onApplied(r0, true)
    history.length = 0

    const w = deferred()
    sign.onWakeStart(w.promise)
    await clock.advance(100)
    w.resolve()
    await clock.flushMicrotasks()
    sign.onSnapshotsInSync()
    expect(guardCalls).toBe(1)
    expectView(sign.state(), 'unsaved', 'Found unsaved item changes', '')
    expect(sign.state()?.secondary).toBeUndefined()
    expect(clock.activeCount()).toBe(1)

    await clock.advance(SYNC_SIGN_CHECKED_MS - 1)
    expectView(sign.state(), 'unsaved', 'Found unsaved item changes', '')
    expect(guardCalls, 'zero extra guard scans while unsaved notice is displayed').toBe(1)
    await clock.advance(1)
    expect(sign.state()).toBeNull()
    expect(clock.activeCount()).toBe(0)

    // Reverting after expiry awards no late green and triggers no idle guard scan
    pending = false
    work.notifyChange()
    expect(sign.state()).toBeNull()
    expect(guardCalls).toBe(1)
    expect(history.map(s => (s ? `${s.kind}:${s.text}${s.elapsed}` : null))).toEqual([
      'unsaved:Found unsaved item changes',
      null,
    ])

    // A later clean wake stands on its own and earns green
    const w2 = deferred()
    sign.onWakeStart(w2.promise)
    w2.resolve()
    await clock.flushMicrotasks()
    sign.onSnapshotsInSync()
    expectView(sign.state(), 'checked', 'Synced in <1s', '')
  }

  // 2. Shown slow wake (4 s yellow) finishing onto passive 'item' -> brief neutral notice (no seconds) -> expires to null
  {
    const clock = createClock()
    const history: Array<SyncSignState | null> = []
    const sign = createSyncSign({
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      online: true,
      context: LIVE,
      hasPendingWork: () => 'item',
      onChange: s => history.push(s),
    })
    const r0 = receiveSnapshot({ n: 0, current: false }, false)
    sign.onReceipt(r0)
    sign.onConfirmed()
    sign.onApplied(r0, true)
    history.length = 0

    const w = deferred()
    sign.onWakeStart(w.promise)
    await clock.advance(4_000)
    expectView(sign.state(), 'unconfirmed', SYNC_SIGN_TEXT.unconfirmed, ' 4s')
    w.resolve()
    await clock.flushMicrotasks()
    sign.onSnapshotsInSync()
    expectView(sign.state(), 'unsaved', 'Found unsaved item changes', '')
    expect(sign.state()?.secondary).toBeUndefined()
    await clock.advance(SYNC_SIGN_CHECKED_MS)
    expect(sign.state()).toBeNull()
    expect(clock.activeCount()).toBe(0)
    expect(history.filter(s => s?.kind === 'checked')).toHaveLength(0)
  }

  // 3. Shown slow ordinary receipt (>= 10 s) finishes with brief unsaved notice; unseen ordinary receipt (< 10 s) stays quiet
  {
    const clock = createClock()
    const history: Array<SyncSignState | null> = []
    let receipt: Receipt = { n: 0, current: false }
    let guardCalls = 0
    const sign = createSyncSign({
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      online: true,
      context: LIVE,
      hasPendingWork: () => {
        guardCalls++
        return 'item'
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

    // Unseen ordinary receipt at 5 s -> quiet, zero guard calls
    const rFast = nextReceipt(false)
    await clock.advance(5_000)
    sign.onApplied(rFast, true)
    expect(sign.state()).toBeNull()
    expect(history).toEqual([])
    expect(guardCalls).toBe(0)

    // Shown ordinary receipt at 10 s -> yellow 10s -> finishes with neutral unsaved for 2 s -> null
    const rSlow = nextReceipt(false)
    await clock.advance(ORDINARY_MS)
    expectView(sign.state(), 'unconfirmed', SYNC_SIGN_TEXT.unconfirmed, ' 10s')
    sign.onApplied(rSlow, true)
    expectView(sign.state(), 'unsaved', 'Found unsaved item changes', '')
    await clock.advance(SYNC_SIGN_CHECKED_MS)
    expect(sign.state()).toBeNull()
    expect(history.map(s => (s ? `${s.kind}:${s.text}${s.elapsed}` : null))).toEqual([
      `unconfirmed:${SYNC_SIGN_TEXT.unconfirmed} 10s`,
      'unsaved:Found unsaved item changes',
      null,
    ])
  }
})

test('unsaved result: own dismissal identity, superseding work, observed cleanup, pause/revalidate across hide, and departure', async () => {

  // 1. Press begun on waiting cannot dismiss unsaved result; press on unsaved dismisses immediately
  {
    const clock = createClock()
    const sign = createSyncSign({
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      online: true,
      context: LIVE,
      hasPendingWork: () => 'item',
    })
    const r0 = receiveSnapshot({ n: 0, current: false }, false)
    sign.onReceipt(r0)
    sign.onConfirmed()
    sign.onApplied(r0, true)

    const w = deferred()
    sign.onWakeStart(w.promise)
    await clock.advance(SYNC_SIGN_DELAY_MS)
    const waitPress = sign.state()!
    expectView(waitPress, 'checking', SYNC_SIGN_TEXT.checking, '')

    w.resolve()
    await clock.flushMicrotasks()
    sign.onSnapshotsInSync()
    const unsavedState = sign.state()!
    expectView(unsavedState, 'unsaved', 'Found unsaved item changes', '')
    expect(unsavedState.episode).toBeGreaterThan(waitPress.episode)

    // Stale press begun on waiting does NOT dismiss unsaved result
    sign.dismiss(waitPress)
    expectView(sign.state(), 'unsaved', 'Found unsaved item changes', '')

    // Matching press on unsaved dismisses immediately and stops timer
    sign.dismiss(unsavedState)
    expect(sign.state()).toBeNull()
    expect(clock.activeCount()).toBe(0)
  }

  // 2. Superseding work (receipt, task, raw op, wake, offline, failure) and observed cleanup (notifyChange) clear unsaved without Last sync or green
  for (const mode of ['receipt', 'task', 'raw-op', 'wake', 'offline', 'failure', 'cleanup', 'account', 'recovery', 'stop'] as const) {
    const clock = createClock()
    const work = createSyncWorkTracker()
    const history: Array<SyncSignState | null> = []
    let receipt: Receipt = { n: 0, current: false }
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
        return 'item'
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

    const w = deferred()
    sign.onWakeStart(w.promise)
    w.resolve()
    await clock.flushMicrotasks()
    sign.onSnapshotsInSync()
    expectView(sign.state(), 'unsaved', 'Found unsaved item changes', '')
    guardCalls = 0

    if (mode === 'receipt') {
      const r1 = nextReceipt(false)
      expect(sign.state()).toBeNull()
      sign.onApplied(r1, true)
      expect(sign.state()).toBeNull()
    } else if (mode === 'task') {
      const end = work.begin()
      expect(sign.state()).toBeNull()
      end()
      expect(sign.state()).toBeNull()
    } else if (mode === 'raw-op') {
      const end = work.enterRawOp()
      expect(sign.state()).toBeNull()
      end()
      expect(sign.state()).toBeNull()
    } else if (mode === 'wake') {
      const w2 = deferred()
      sign.onWakeStart(w2.promise)
      expect(sign.state()).toBeNull()
      await clock.advance(SYNC_SIGN_DELAY_MS)
      expect(sign.state()?.secondary, 'unsaved must never become Last sync').toBeUndefined()
    } else if (mode === 'offline') {
      sign.setOnline(false)
      expectView(sign.state(), 'offline', SYNC_SIGN_TEXT.offline, '')
      expect(sign.state()?.secondary, 'unsaved must never become Last sync').toBeUndefined()
    } else if (mode === 'failure') {
      work.reportFailure(SYNC_FAILURE_TEXT.save, work.generation())
      expectView(sign.state(), 'failed', SYNC_FAILURE_TEXT.save, '')
      expect(sign.state()?.secondary).toBeUndefined()
    } else if (mode === 'cleanup') {
      work.notifyChange()
      expect(sign.state()).toBeNull()
      expect(guardCalls, 'observed cleanup clears unsaved with zero corpus scan').toBe(0)
      expect(clock.activeCount()).toBe(0)
    } else if (mode === 'account') {
      sign.onAccountChange()
      expect(sign.state()).toBeNull()
      sign.setContext({ ...LIVE, eligible: false })
      expect(clock.activeCount()).toBe(0)
    } else if (mode === 'recovery') {
      sign.onRecovery()
      expect(sign.state()).toBeNull()
      expect(clock.activeCount()).toBe(0)
    } else {
      sign.onStop()
      expectView(sign.state(), 'stopped', SYNC_SIGN_TEXT.stopped, '')
    }
    expect(history.filter(s => s?.kind === 'checked'), `${mode}: never awards green`).toHaveLength(0)
  }

  // 3. Hide 500 ms into unsaved notice -> return still dirty resumes remaining 1,500 ms; return cleaned up clears to null (no green)
  for (const cleanedWhileHidden of [false, true] as const) {
    const clock = createClock()
    let pending: boolean | 'item' = 'item'
    const sign = createSyncSign({
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      online: true,
      context: LIVE,
      hasPendingWork: () => pending,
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
    expectView(sign.state(), 'unsaved', 'Found unsaved item changes', '')

    await clock.advance(500)
    sign.setContext({ ...LIVE, visible: false })
    expect(sign.state()).toBeNull()
    expect(clock.activeCount()).toBe(0)
    await clock.advance(5_000)
    if (cleanedWhileHidden) pending = false
    sign.setContext(LIVE)

    if (cleanedWhileHidden) {
      expect(sign.state(), 'cleaned up while hidden clears unsaved with no green').toBeNull()
      expect(clock.activeCount()).toBe(0)
    } else {
      expectView(sign.state(), 'unsaved', 'Found unsaved item changes', '')
      await clock.advance(1_499)
      expectView(sign.state(), 'unsaved', 'Found unsaved item changes', '')
      await clock.advance(1)
      expect(sign.state()).toBeNull()
      expect(clock.activeCount()).toBe(0)
    }
  }
})

test('unsaved result: hidden-green revalidation, failure and operational veto priority, under-red completion, and live green invalidation', async () => {

  // 1. Return from hidden green onto passive 'item' revalidates once -> brief 2 s neutral unsaved (no Last sync, no late green)
  {
    const clock = createClock()
    const work = createSyncWorkTracker()
    const history: Array<SyncSignState | null> = []
    let pending: boolean | 'item' = false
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
      onChange: s => history.push(s),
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
    expectView(sign.state(), 'checked', 'Synced in <1s', '')

    await clock.advance(500)
    sign.setContext({ ...LIVE, visible: false })
    pending = 'item'
    guardCalls = 0
    history.length = 0

    sign.setContext(LIVE)
    expect(guardCalls, 'single revalidation check on return from hidden green').toBe(1)
    expectView(sign.state(), 'unsaved', 'Found unsaved item changes', '')
    expect(sign.state()?.secondary).toBeUndefined()

    await clock.advance(SYNC_SIGN_CHECKED_MS)
    expect(sign.state()).toBeNull()
    expect(guardCalls).toBe(1)
    expect(history.filter(s => s?.kind === 'checked')).toHaveLength(0)
  }

  // 2. Failure debt and operational veto outrank passive 'item'; wake finishing onto 'item' under red stays quiet on dismiss
  {
    const clock = createClock()
    const work = createSyncWorkTracker()
    let pending: boolean | 'item' = 'item'
    let debt: SyncFailureLabel | null = SYNC_FAILURE_TEXT.save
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
    const r0 = receiveSnapshot({ n: 0, current: false }, false)
    sign.onReceipt(r0)
    sign.onConfirmed()
    sign.onApplied(r0, true)

    // Debt wins over 'item'
    const w1 = deferred()
    sign.onWakeStart(w1.promise)
    expectView(sign.state(), 'failed', SYNC_FAILURE_TEXT.save, '')
    w1.resolve()
    await clock.flushMicrotasks()
    sign.onSnapshotsInSync()
    expectView(sign.state(), 'failed', SYNC_FAILURE_TEXT.save, '')

    // Clear debt, dismiss red -> operational veto (true) holds generic wait until released -> brief unsaved result
    debt = null
    sign.dismiss(sign.state()!)
    expect(sign.state()).toBeNull()

    pending = true
    const w2 = deferred()
    sign.onWakeStart(w2.promise)
    w2.resolve()
    await clock.flushMicrotasks()
    sign.onSnapshotsInSync()
    await clock.advance(SYNC_SIGN_DELAY_MS)
    expectView(sign.state(), 'checking', SYNC_SIGN_TEXT.checking, '')

    pending = 'item'
    work.notifyChange()
    expectView(sign.state(), 'unsaved', 'Found unsaved item changes', '')

    // Direct red failure overrides unsaved; independent wake finishing onto 'item' under red stays quiet on red dismiss
    work.reportFailure(SYNC_FAILURE_TEXT.delete, work.generation())
    const redDelete = sign.state()!
    expectView(redDelete, 'failed', SYNC_FAILURE_TEXT.delete, '')
    const w3 = deferred()
    sign.onWakeStart(w3.promise)
    w3.resolve()
    await clock.flushMicrotasks()
    sign.onSnapshotsInSync()
    expectView(sign.state(), 'failed', SYNC_FAILURE_TEXT.delete, '')
    sign.dismiss(redDelete)
    expect(sign.state(), 'wake completed onto passive item under red stays quiet on dismissal').toBeNull()

    // Return from hidden green with both dirty item and failed debt -> red wins over unsaved
    pending = false
    const w4 = deferred()
    sign.onWakeStart(w4.promise)
    w4.resolve()
    await clock.flushMicrotasks()
    sign.onSnapshotsInSync()
    expectView(sign.state(), 'checked', 'Synced in <1s', '')
    sign.setContext({ ...LIVE, visible: false })
    pending = 'item'
    debt = SYNC_FAILURE_TEXT.apply
    sign.setContext(LIVE)
    expectView(sign.state(), 'failed', SYNC_FAILURE_TEXT.apply, '')
  }

  // 3. Live green invalidation: hasLiveGreen is true ONLY during live green; invalidateGreen clears with zero scans
  {
    const clock = createClock()
    let guardCalls = 0
    const sign = createSyncSign({
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      online: true,
      context: LIVE,
      hasPendingWork: () => {
        guardCalls++
        return false
      },
    })
    const r0 = receiveSnapshot({ n: 0, current: false }, false)
    sign.onReceipt(r0)
    sign.onConfirmed()
    sign.onApplied(r0, true)

    expect(sign.hasLiveGreen()).toBe(false)
    const w = deferred()
    sign.onWakeStart(w.promise)
    expect(sign.hasLiveGreen()).toBe(false)
    w.resolve()
    await clock.flushMicrotasks()
    sign.onSnapshotsInSync()
    expectView(sign.state(), 'checked', 'Synced in <1s', '')
    expect(sign.hasLiveGreen()).toBe(true)

    guardCalls = 0
    sign.invalidateGreen()
    expect(sign.state()).toBeNull()
    expect(sign.hasLiveGreen()).toBe(false)
    expect(guardCalls, 'invalidateGreen must not scan corpus').toBe(0)
    expect(clock.activeCount()).toBe(0)
  }
})

test('admission: ordinary receipt quiet through 9,999 ms, yellow directly at 10,000 ms, late timer, and fast completion earns nothing', async () => {
  // 1. Fast ordinary receipt finishing at 5,000 ms emits nothing (no wait, no green)
  {
    const { clock, sign, history, nextReceipt } = makeSettled()
    const r = nextReceipt(false)
    await clock.advance(5_000)
    expect(sign.state()).toBeNull()
    sign.onApplied(r, true)
    await clock.advance(5_000)
    expect(sign.state()).toBeNull()
    expect(history).toEqual([])
    expect(clock.activeCount()).toBe(0)
  }

  // 2. Ordinary receipt quiet through 9,999 ms -> yellow directly at 10,000 ms -> Synced in 10s -> null
  {
    const { clock, sign, history, nextReceipt } = makeSettled()
    const t0 = clock.now()
    const r = nextReceipt(false)
    expect(clock.activeCount()).toBe(1)
    expect(clock.activeDeadlines()).toEqual([t0 + ORDINARY_MS])
    await clock.advance(ORDINARY_MS - 1)
    expect(sign.state()).toBeNull()
    expect(history).toEqual([])
    await clock.advance(1)
    expectView(sign.state(), 'unconfirmed', SYNC_SIGN_TEXT.unconfirmed, ' 10s')
    sign.onApplied(r, true)
    expectView(sign.state(), 'checked', 'Synced in 10s', '')
    await clock.advance(SYNC_SIGN_CHECKED_MS)
    expect(sign.state()).toBeNull()
    expect(history.map(s => (s ? `${s.kind}:${s.text}${s.elapsed}` : null))).toEqual([
      `unconfirmed:${SYNC_SIGN_TEXT.unconfirmed} 10s`,
      'checked:Synced in 10s',
      null,
    ])
    expect(clock.activeCount()).toBe(0)
  }

  // 3. Late timer firing past 10,000 ms (at 10,700 ms) jumps directly to yellow 10s and schedules 11s on one timer
  {
    const { clock, sign, history, nextReceipt } = makeSettled()
    const t0 = clock.now()
    const r = nextReceipt(false)
    await clock.jumpAndFireNext(t0 + 10_700)
    expectView(sign.state(), 'unconfirmed', SYNC_SIGN_TEXT.unconfirmed, ' 10s')
    expect(clock.activeCount()).toBe(1)
    expect(clock.activeDeadlines()).toEqual([t0 + 11_000])
    sign.onApplied(r, true)
    expectView(sign.state(), 'checked', 'Synced in 10s', '')
    await clock.advance(SYNC_SIGN_CHECKED_MS)
    expect(sign.state()).toBeNull()
    expect(history.map(s => (s ? `${s.kind}:${s.text}${s.elapsed}` : null))).toEqual([
      `unconfirmed:${SYNC_SIGN_TEXT.unconfirmed} 10s`,
      'checked:Synced in 10s',
      null,
    ])
  }
})

test('admission: overlapping receipts and work, pending writes, transient cache loss, and a counted task alone', async () => {
  // 1. Overlapping receipts joined by counted task and raw op stay quiet through 9,999 ms, yellow at 10 s, one clean ending
  {
    const clock = createClock()
    const work = createSyncWorkTracker()
    const history: Array<SyncSignState | null> = []
    let receipt: Receipt = { n: 0, current: false }
    const sign = createSyncSign({
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      online: true,
      context: LIVE,
      work,
      onChange: s => history.push(s),
    })
    receipt = receiveSnapshot(receipt, false)
    sign.onReceipt(receipt)
    sign.onConfirmed()
    sign.onApplied(receipt, true)
    history.length = 0

    const r1 = (receipt = receiveSnapshot(receipt, false))
    sign.onReceipt(r1)
    await clock.advance(300)
    const endTask = work.begin()
    const endRaw = work.enterRawOp()
    sign.onApplied(r1, true) // receipt settled, task + raw op keep the wait open
    await clock.advance(ORDINARY_MS - 301) // 9,999 ms
    expect(sign.state()).toBeNull()
    expect(history).toEqual([])

    await clock.advance(1) // 10,000 ms
    expectView(sign.state(), 'unconfirmed', SYNC_SIGN_TEXT.unconfirmed, ' 10s')
    endTask()
    expectView(sign.state(), 'unconfirmed', SYNC_SIGN_TEXT.unconfirmed, ' 10s')
    endRaw()
    expectView(sign.state(), 'checked', 'Synced in 10s', '')
    await clock.advance(SYNC_SIGN_CHECKED_MS)
    expect(sign.state()).toBeNull()
    expect(history.map(s => (s ? `${s.kind}:${s.text}${s.elapsed}` : null))).toEqual([
      `unconfirmed:${SYNC_SIGN_TEXT.unconfirmed} 10s`,
      'checked:Synced in 10s',
      null,
    ])
    expect(clock.activeCount()).toBe(0)
  }

  // 2. Pending writes: quiet through 9,999 ms, yellow at 10 s; fast pending write earns nothing
  {
    const { clock, sign, history, nextReceipt } = makeSettled()
    sign.onApplied(nextReceipt(false), false)
    await clock.advance(5_000)
    expect(sign.state()).toBeNull()
    sign.onApplied(nextReceipt(false), true)
    expect(sign.state()).toBeNull()
    expect(history).toEqual([])

    sign.onApplied(nextReceipt(false), false)
    await clock.advance(ORDINARY_MS - 1)
    expect(sign.state()).toBeNull()
    await clock.advance(1)
    expectView(sign.state(), 'unconfirmed', SYNC_SIGN_TEXT.unconfirmed, ' 10s')
    sign.onApplied(nextReceipt(false), true)
    expectView(sign.state(), 'checked', 'Synced in 10s', '')
    await clock.advance(SYNC_SIGN_CHECKED_MS)
    expect(sign.state()).toBeNull()
  }

  // 3. Transient cache loss without Offline: quiet through 9,999 ms; fast recovery earns nothing
  {
    const { clock, sign, history, nextReceipt } = makeSettled()
    nextReceipt(true)
    await clock.advance(5_000)
    expect(sign.state()).toBeNull()
    sign.onApplied(nextReceipt(false), true)
    expect(sign.state()).toBeNull()
    expect(history).toEqual([])

    nextReceipt(true)
    await clock.advance(ORDINARY_MS - 1)
    expect(sign.state()).toBeNull()
    await clock.advance(1)
    expectView(sign.state(), 'unconfirmed', SYNC_SIGN_TEXT.unconfirmed, ' 10s')
    sign.onApplied(nextReceipt(false), true)
    expectView(sign.state(), 'checked', 'Synced in 10s', '')
    await clock.advance(SYNC_SIGN_CHECKED_MS)
    expect(sign.state()).toBeNull()
  }

  // 4. Counted task alone and raw op alone on a settled current page stay completely silent past 12 s
  {
    const clock = createClock()
    const work = createSyncWorkTracker()
    const history: Array<SyncSignState | null> = []
    const sign = createSyncSign({
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      online: true,
      context: LIVE,
      work,
      onChange: s => history.push(s),
    })
    const r0 = receiveSnapshot({ n: 0, current: false }, false)
    sign.onReceipt(r0)
    sign.onConfirmed()
    sign.onApplied(r0, true)
    history.length = 0

    const endTask = work.begin()
    const endRaw = work.enterRawOp()
    await clock.advance(12_000)
    expect(sign.state()).toBeNull()
    expect(clock.activeCount()).toBe(0)
    endTask()
    endRaw()
    await clock.advance(5_000)
    expect(sign.state()).toBeNull()
    expect(history).toEqual([])
    expect(clock.activeCount()).toBe(0)
  }

  // 5. Missed onSnapshotsInSync callback after wake read resolves at 1,292 ms counts to 7m and settles Synced in 7m
  {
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
    })
    receipt = receiveSnapshot(receipt, false)
    sign.onReceipt(receipt)
    sign.onConfirmed()
    sign.onApplied(receipt, true)
    const w = deferred()
    sign.onWakeStart(w.promise)
    await clock.advance(1_292)
    w.resolve()
    await clock.flushMicrotasks()
    for (let i = 0; i < 6; i++) {
      await clock.advance(5_000)
      receipt = receiveSnapshot(receipt, false)
      sign.onReceipt(receipt)
      sign.onApplied(receipt, true)
    }
    await clock.advance(461_000 - (1_292 + 6 * 5_000))
    expectView(sign.state(), 'unconfirmed', SYNC_SIGN_TEXT.unconfirmed, ' 7m')
    sign.onSnapshotsInSync()
    expectView(sign.state(), 'checked', 'Synced in 7m', '')
    await clock.advance(SYNC_SIGN_CHECKED_MS)
    expect(sign.state()).toBeNull()
    expect(clock.activeCount()).toBe(0)
  }
})

test('admission: ordinary work interrupting green retires green quietly without wait or second green; fast metadata keeps budget; Last sync only on warranted message', async () => {
  for (const mode of ['task', 'raw-op', 'pending-write', 'cache', 'slow-receipt'] as const) {
    const clock = createClock()
    const work = createSyncWorkTracker()
    const history: Array<SyncSignState | null> = []
    let receipt = receiveSnapshot({ n: 0, current: false }, false)
    const sign = createSyncSign({
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      online: true,
      context: LIVE,
      work,
      onChange: s => history.push(s),
    })
    sign.onReceipt(receipt)
    sign.onConfirmed()
    sign.onApplied(receipt, true)
    history.length = 0

    const w = deferred()
    sign.onWakeStart(w.promise)
    w.resolve()
    await clock.flushMicrotasks()
    sign.onSnapshotsInSync()
    expectView(sign.state(), 'checked', 'Synced in <1s', '')
    await clock.advance(200)

    if (mode === 'task') {
      const end = work.begin()
      expect(sign.state()).toBeNull()
      await clock.advance(10)
      end()
    } else if (mode === 'raw-op') {
      const end = work.enterRawOp()
      expect(sign.state()).toBeNull()
      await clock.advance(10)
      end()
    } else if (mode === 'pending-write') {
      receipt = receiveSnapshot(receipt, false)
      sign.onReceipt(receipt)
      sign.onApplied(receipt, false)
      expect(sign.state()).toBeNull()
      await clock.advance(10)
      receipt = receiveSnapshot(receipt, false)
      sign.onReceipt(receipt)
      sign.onApplied(receipt, true)
    } else if (mode === 'cache') {
      receipt = receiveSnapshot(receipt, true)
      sign.onReceipt(receipt)
      expect(sign.state()).toBeNull()
      await clock.advance(600)
      receipt = receiveSnapshot(receipt, false)
      sign.onReceipt(receipt)
      sign.onApplied(receipt, true)
    } else {
      receipt = receiveSnapshot(receipt, false)
      sign.onReceipt(receipt)
      await clock.advance(500)
      expect(sign.state()).toBeNull()
      await clock.advance(700)
      sign.onApplied(receipt, true)
    }

    await clock.advance(3_000)
    expect(sign.state()).toBeNull()
    expect(history.map(s => (s ? `${s.kind}:${s.text}` : null)), `${mode}: exact emission sequence`).toEqual([
      'checked:Synced in <1s',
      null,
    ])
    expect(clock.activeCount()).toBe(0)
  }
})

test('admission: wake promotion, short return promotion of unresolved work, clean return stays silent, cached launch and displayed Offline exceptions', async () => {
  // 1. Quiet ordinary receipt at 200 ms promoted by onWakeStart -> arms for remaining 300 ms -> neutral at 500 ms -> green
  {
    const { clock, sign, history, nextReceipt } = makeSettled()
    const r = nextReceipt(false)
    await clock.advance(200)
    expect(sign.state()).toBeNull()
    const w = deferred()
    sign.onWakeStart(w.promise)
    expect(sign.state()).toBeNull()
    await clock.advance(299)
    expect(sign.state()).toBeNull()
    await clock.advance(1) // 500 ms total
    expectView(sign.state(), 'checking', SYNC_SIGN_TEXT.checking, '')
    w.resolve()
    await clock.flushMicrotasks()
    sign.onSnapshotsInSync()
    sign.onApplied(r, true)
    expectView(sign.state(), 'checked', 'Synced in <1s', '')
    await clock.advance(SYNC_SIGN_CHECKED_MS)
    expect(sign.state()).toBeNull()
    expect(history.map(s => (s ? `${s.kind}:${s.text}${s.elapsed}` : null))).toEqual([
      `checking:${SYNC_SIGN_TEXT.checking}`,
      'checked:Synced in <1s',
      null,
    ])
  }

  // 2. Short hidden-to-visible return without a read promotes existing unresolved work to early display rule
  {
    const { clock, sign, nextReceipt } = makeSettled()
    const r = nextReceipt(false)
    await clock.advance(1_000)
    expect(sign.state()).toBeNull()
    sign.setContext({ ...LIVE, visible: false })
    await clock.advance(200)
    sign.setContext(LIVE)
    expectView(sign.state(), 'checking', SYNC_SIGN_TEXT.checking, ' 1s')
    sign.onApplied(r, true)
    expectView(sign.state(), 'checked', 'Synced in 1s', '')
  }

  // 3. Clean short return without a read creates no check, timer, or green
  {
    const { clock, sign, history } = makeSettled()
    sign.setContext({ ...LIVE, visible: false })
    await clock.advance(5_000)
    sign.setContext(LIVE)
    await clock.advance(15_000)
    expect(sign.state()).toBeNull()
    expect(history).toEqual([])
    expect(clock.activeCount()).toBe(0)
  }

  // 4. Cached launch exception stays early (500 ms)
  {
    const clock = createClock()
    const sign = createSyncSign({
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      online: true,
      context: { eligible: true, visible: true, suppressed: true },
    })
    sign.onReceipt({ n: 1, current: false })
    await clock.advance(200)
    sign.setContext(LIVE)
    expect(sign.state()).toBeNull()
    await clock.advance(300)
    expectView(sign.state(), 'checking', SYNC_SIGN_TEXT.checking, '')
  }

  // 5. Recovery from displayed Offline exception shows immediately, whereas un-displayed offline/online does not
  {
    const { sign } = makeSettled()
    sign.setOnline(false)
    expectView(sign.state(), 'offline', SYNC_SIGN_TEXT.offline, '')
    sign.setOnline(true)
    expectView(sign.state(), 'checking', SYNC_SIGN_TEXT.checking, '')
  }
  {
    // Suppressed (never displayed) offline/online from idle stays quiet through 9,999 ms after lift
    const { clock, sign, history } = makeSettled()
    sign.setContext({ ...LIVE, suppressed: true })
    sign.setOnline(false)
    sign.setOnline(true)
    sign.setContext(LIVE)
    expect(sign.state()).toBeNull()
    await clock.advance(ORDINARY_MS - 1)
    expect(sign.state()).toBeNull()
    expect(history).toEqual([])
    await clock.advance(1)
    expectView(sign.state(), 'unconfirmed', SYNC_SIGN_TEXT.unconfirmed, ' 10s')
  }
  {
    // Hidden offline/online from idle (no displayed Offline) does not jump immediately on return
    const { clock, sign, nextReceipt } = makeSettled()
    sign.setContext({ ...LIVE, visible: false })
    sign.setOnline(false)
    sign.setOnline(true)
    sign.setContext(LIVE)
    expect(sign.state(), 'hidden offline/online from idle does not force immediate display on return').toBeNull()
    await clock.advance(SYNC_SIGN_DELAY_MS - 1)
    expect(sign.state()).toBeNull()
    await clock.advance(1)
    expectView(sign.state(), 'checking', SYNC_SIGN_TEXT.checking, '')
    nextReceipt(true)
    sign.onApplied(nextReceipt(false), true)
    expectView(sign.state(), 'checked', 'Synced in <1s', '')
  }
})

test('admission: priority of dismissal, Offline, orange refusal, terminal failure, and Sync stopped over quiet ordinary work', async () => {
  // 1. Offline immediately overrides quiet ordinary wait at 2 s
  {
    const { clock, sign, nextReceipt } = makeSettled()
    nextReceipt(false)
    await clock.advance(2_000)
    expect(sign.state()).toBeNull()
    sign.setOnline(false)
    expectView(sign.state(), 'offline', SYNC_SIGN_TEXT.offline, '')
  }

  // 2. Terminal failure immediately overrides quiet ordinary wait at 2 s
  {
    const clock = createClock()
    const work = createSyncWorkTracker()
    const sign = createSyncSign({
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      online: true,
      context: LIVE,
      work,
    })
    const r0 = receiveSnapshot({ n: 0, current: false }, false)
    sign.onReceipt(r0)
    sign.onConfirmed()
    sign.onApplied(r0, true)

    const r1 = receiveSnapshot(r0, false)
    sign.onReceipt(r1)
    await clock.advance(2_000)
    expect(sign.state()).toBeNull()
    work.reportFailure(SYNC_FAILURE_TEXT.save, work.generation())
    expectView(sign.state(), 'failed', SYNC_FAILURE_TEXT.save, '')
    expect(sign.state()?.secondary).toBe(SYNC_SIGN_WAIT_TEXT.syncing)
  }

  // 3. Sync stopped immediately overrides quiet ordinary wait at 2 s
  {
    const { clock, sign, nextReceipt } = makeSettled()
    nextReceipt(false)
    await clock.advance(2_000)
    expect(sign.state()).toBeNull()
    sign.onStop()
    expectView(sign.state(), 'stopped', SYNC_SIGN_TEXT.stopped, '')
  }

  // 4. Orange refusal immediately overrides quiet ordinary wait promoted by wake
  {
    const { clock, sign, nextReceipt } = makeSettled()
    nextReceipt(false)
    await clock.advance(2_000)
    expect(sign.state()).toBeNull()
    const w = deferred()
    sign.onWakeStart(w.promise)
    w.reject({ code: 'unavailable' })
    await clock.flushMicrotasks()
    expect(sign.state()?.kind).toBe('unconfirmed')
    expect(sign.state()?.rejected).toBe(true)
  }

  // 5. Dismissing a shown 10 s ordinary wait silences late green while later wake still works
  {
    const { clock, sign, nextReceipt } = makeSettled()
    const r = nextReceipt(false)
    await clock.advance(ORDINARY_MS)
    expectView(sign.state(), 'unconfirmed', SYNC_SIGN_TEXT.unconfirmed, ' 10s')
    sign.dismiss(sign.state()!)
    expect(sign.state()).toBeNull()
    expect(clock.activeCount()).toBe(0)
    sign.onApplied(r, true)
    expect(sign.state()).toBeNull()

    const w = deferred()
    sign.onWakeStart(w.promise)
    w.resolve()
    await clock.flushMicrotasks()
    sign.onSnapshotsInSync()
    expectView(sign.state(), 'checked', 'Synced in <1s', '')
  }
})

test('colour and time: 2,999/3,000 boundary, 12s owner return in both orders, 110 ms ordinary + 5 s hidden without read, and 59s to 1m', async () => {
  // 1. Exact 2,999 / 3,000 ms boundary with single timer
  {
    const { clock, sign, history } = makeSettled()
    const w = deferred()
    sign.onWakeStart(w.promise)
    await clock.advance(SYNC_SIGN_DELAY_MS)
    expectView(sign.state(), 'checking', SYNC_SIGN_TEXT.checking, '')
    await clock.advance(2_499) // 2,999 ms
    expectView(sign.state(), 'checking', SYNC_SIGN_TEXT.checking, ' 2s')
    await clock.advance(1) // 3,000 ms
    expectView(sign.state(), 'unconfirmed', SYNC_SIGN_TEXT.unconfirmed, ' 3s')
    expect(clock.activeCount()).toBe(1)
    expect(history.map(s => (s ? `${s.kind}:${s.text}${s.elapsed}` : null))).toEqual([
      `checking:${SYNC_SIGN_TEXT.checking}`,
      `checking:${SYNC_SIGN_TEXT.checking} 1s`,
      `checking:${SYNC_SIGN_TEXT.checking} 2s`,
      `unconfirmed:${SYNC_SIGN_TEXT.unconfirmed} 3s`,
    ])
  }

  // 2. Owner 12s bug in BOTH return orders: yellow 12s -> 25 s hidden -> return with fresh read stays yellow 12s (no blank, no grey)
  for (const order of ['route-order', 'visible-first'] as const) {
    const { clock, sign, history } = makeSettled()
    const w1 = deferred()
    sign.onWakeStart(w1.promise)
    await clock.advance(12_000)
    expectView(sign.state(), 'unconfirmed', SYNC_SIGN_TEXT.unconfirmed, ' 12s')
    history.length = 0

    sign.setContext({ ...LIVE, visible: false })
    expect(sign.state()).toBeNull()
    expect(clock.activeCount(), `${order}: zero timers while hidden`).toBe(0)
    await clock.advance(25_000)
    expect(clock.activeCount(), `${order}: zero ticks during 25 s hidden`).toBe(0)

    const w2 = deferred()
    if (order === 'route-order') {
      sign.setOnline(true)
      sign.onWakeStart(w2.promise)
      sign.setContext(LIVE)
    } else {
      sign.setContext(LIVE)
      sign.setOnline(true)
      sign.onWakeStart(w2.promise)
    }
    expectView(sign.state(), 'unconfirmed', SYNC_SIGN_TEXT.unconfirmed, ' 12s')
    expect(clock.activeCount()).toBe(1)
    await clock.advance(3_000)
    expectView(sign.state(), 'unconfirmed', SYNC_SIGN_TEXT.unconfirmed, ' 15s')
    expect(
      history.some(s => s?.kind === 'checking'),
      `${order}: must never reset 12s yellow back to grey`,
    ).toBe(false)
    expect(history.map(s => (s ? `${s.kind}:${s.elapsed}` : null))).toEqual(
      order === 'route-order'
        ? [null, 'unconfirmed: 12s', 'unconfirmed: 13s', 'unconfirmed: 14s', 'unconfirmed: 15s']
        : [null, 'unconfirmed: 12s', 'unconfirmed: 12s', 'unconfirmed: 13s', 'unconfirmed: 14s', 'unconfirmed: 15s'],
    )
  }

  // 3. 110 ms ordinary wait -> 5 s hidden -> short return without read: remaining 390 ms grace -> grey -> yellow at 3 s
  {
    const { clock, sign, history, nextReceipt } = makeSettled()
    const r = nextReceipt(false)
    await clock.advance(110)
    expect(sign.state()).toBeNull()
    sign.setContext({ ...LIVE, visible: false })
    expect(clock.activeCount()).toBe(0)
    await clock.advance(5_000)
    expect(clock.activeCount()).toBe(0)

    sign.setContext(LIVE)
    expect(sign.state(), '110 ms ordinary + 5 s hidden stays quiet for remaining 390 ms grace').toBeNull()
    await clock.advance(389) // 499 ms foreground
    expect(sign.state()).toBeNull()
    await clock.advance(1) // 500 ms foreground -> grey, NOT yellow
    expectView(sign.state(), 'checking', SYNC_SIGN_TEXT.checking, '')
    await clock.advance(500) // 1,000 ms foreground
    expectView(sign.state(), 'checking', SYNC_SIGN_TEXT.checking, ' 1s')
    await clock.advance(1_999) // 2,999 ms foreground
    expectView(sign.state(), 'checking', SYNC_SIGN_TEXT.checking, ' 2s')
    await clock.advance(1) // 3,000 ms foreground
    expectView(sign.state(), 'unconfirmed', SYNC_SIGN_TEXT.unconfirmed, ' 3s')
    sign.onApplied(r, true)
    expectView(sign.state(), 'checked', 'Synced in 3s', '')
    expect(history.map(s => (s ? `${s.kind}:${s.text}${s.elapsed}` : null))).toEqual([
      `checking:${SYNC_SIGN_TEXT.checking}`,
      `checking:${SYNC_SIGN_TEXT.checking} 1s`,
      `checking:${SYNC_SIGN_TEXT.checking} 2s`,
      `unconfirmed:${SYNC_SIGN_TEXT.unconfirmed} 3s`,
      'checked:Synced in 3s',
    ])
  }

  // 4. 59s to 1m transition across hide and return stays yellow with one timer
  {
    const { clock, sign } = makeSettled()
    const w1 = deferred()
    sign.onWakeStart(w1.promise)
    await clock.advance(59_400)
    expectView(sign.state(), 'unconfirmed', SYNC_SIGN_TEXT.unconfirmed, ' 59s')
    sign.setContext({ ...LIVE, visible: false })
    expect(clock.activeCount()).toBe(0)
    await clock.advance(10_000)
    sign.setContext(LIVE)
    expectView(sign.state(), 'unconfirmed', SYNC_SIGN_TEXT.unconfirmed, ' 59s')
    await clock.advance(599)
    expectView(sign.state(), 'unconfirmed', SYNC_SIGN_TEXT.unconfirmed, ' 59s')
    await clock.advance(1)
    expectView(sign.state(), 'unconfirmed', SYNC_SIGN_TEXT.unconfirmed, ' 1m')
    expect(clock.activeCount()).toBe(1)
  }
})

test('colour and time: suppression pauses age, same-sequence events never reset age, orange retry uses carried age, and start-over rules reset both', async () => {
  // 1. Suppression pauses both age and shade (zero timers while suppressed)
  {
    const { clock, sign } = makeSettled()
    const w = deferred()
    sign.onWakeStart(w.promise)
    await clock.advance(1_200)
    expectView(sign.state(), 'checking', SYNC_SIGN_TEXT.checking, ' 1s')
    sign.setContext({ ...LIVE, suppressed: true })
    expect(sign.state()).toBeNull()
    expect(clock.activeCount()).toBe(0)
    await clock.advance(10_000)
    expect(clock.activeCount()).toBe(0)

    sign.setContext(LIVE)
    expectView(sign.state(), 'checking', SYNC_SIGN_TEXT.checking, ' 1s')
    await clock.advance(1_799) // 2,999 ms foreground
    expectView(sign.state(), 'checking', SYNC_SIGN_TEXT.checking, ' 2s')
    await clock.advance(1) // 3,000 ms foreground
    expectView(sign.state(), 'unconfirmed', SYNC_SIGN_TEXT.unconfirmed, ' 3s')
  }

  // 2. New read, stale answer, changed blocker, and another receipt never reset age or yellow shade
  {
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
    })
    receipt = receiveSnapshot(receipt, false)
    sign.onReceipt(receipt)
    sign.onConfirmed()
    sign.onApplied(receipt, true)

    const w1 = deferred()
    sign.onWakeStart(w1.promise)
    await clock.advance(4_000)
    expectView(sign.state(), 'unconfirmed', SYNC_SIGN_TEXT.unconfirmed, ' 4s')

    const w2 = deferred()
    sign.onWakeStart(w2.promise)
    expectView(sign.state(), 'unconfirmed', SYNC_SIGN_TEXT.unconfirmed, ' 4s')
    w1.resolve()
    await clock.flushMicrotasks()
    sign.onSnapshotsInSync()
    expectView(sign.state(), 'unconfirmed', SYNC_SIGN_TEXT.unconfirmed, ' 4s')

    const endTask = work.begin()
    w2.resolve()
    await clock.flushMicrotasks()
    sign.onSnapshotsInSync()
    expectView(sign.state(), 'unconfirmed', SYNC_SIGN_TEXT.unconfirmed, ' 4s')

    const rNext = (receipt = receiveSnapshot(receipt, false))
    sign.onReceipt(rNext)
    endTask()
    await clock.advance(1_000)
    expectView(sign.state(), 'unconfirmed', SYNC_SIGN_TEXT.unconfirmed, ' 5s')
    sign.onApplied(rNext, true)
    expectView(sign.state(), 'checked', 'Synced in 5s', '')
  }

  // 3. Orange distinct wording, retry clears orange and uses carried age (< 3 s -> grey, >= 3 s -> yellow)
  {
    const { clock, sign } = makeSettled()
    const w1 = deferred()
    sign.onWakeStart(w1.promise)
    await clock.advance(1_200)
    w1.reject({ code: 'unavailable' })
    await clock.flushMicrotasks()
    expectView(sign.state(), 'unconfirmed', REJECTED_TEXT, ' 1s', true)

    const w2 = deferred()
    sign.onWakeStart(w2.promise)
    expectView(sign.state(), 'checking', SYNC_SIGN_TEXT.checking, ' 1s', false)
    await clock.advance(1_800) // 3,000 ms total -> yellow
    expectView(sign.state(), 'unconfirmed', SYNC_SIGN_TEXT.unconfirmed, ' 3s', false)
    w2.reject({ code: 'unavailable' })
    await clock.flushMicrotasks()
    expectView(sign.state(), 'unconfirmed', REJECTED_TEXT, ' 3s', true)

    const w3 = deferred()
    sign.onWakeStart(w3.promise)
    expectView(sign.state(), 'unconfirmed', SYNC_SIGN_TEXT.unconfirmed, ' 3s', false)
  }

  // 4. Dismissal at 1.1 s followed 900 ms later by an independent visible read starts over at 0 (never jumps to 2s)
  {
    const { clock, sign } = makeSettled()
    const w1 = deferred()
    sign.onWakeStart(w1.promise)
    await clock.advance(1_100)
    expectView(sign.state(), 'checking', SYNC_SIGN_TEXT.checking, ' 1s')
    sign.dismiss(sign.state()!)
    expect(sign.state()).toBeNull()

    await clock.advance(900)
    const w2 = deferred()
    sign.onWakeStart(w2.promise)
    expect(sign.state(), 'independent read after dismissal starts over with 500 ms grace').toBeNull()
    await clock.advance(SYNC_SIGN_DELAY_MS - 1)
    expect(sign.state()).toBeNull()
    await clock.advance(1)
    expectView(sign.state(), 'checking', SYNC_SIGN_TEXT.checking, '')
    await clock.advance(500)
    expectView(sign.state(), 'checking', SYNC_SIGN_TEXT.checking, ' 1s')
  }

  // 5. Offline + reconnect, recovery, and account change each reset number and shade together
  {
    const { clock, sign } = makeSettled()
    const w1 = deferred()
    sign.onWakeStart(w1.promise)
    await clock.advance(5_000)
    expectView(sign.state(), 'unconfirmed', SYNC_SIGN_TEXT.unconfirmed, ' 5s')
    sign.setOnline(false)
    expectView(sign.state(), 'offline', SYNC_SIGN_TEXT.offline, '')
    sign.setOnline(true)
    expectView(sign.state(), 'checking', SYNC_SIGN_TEXT.checking, '')
    await clock.advance(2_999)
    expectView(sign.state(), 'checking', SYNC_SIGN_TEXT.checking, ' 2s')
    await clock.advance(1)
    expectView(sign.state(), 'unconfirmed', SYNC_SIGN_TEXT.unconfirmed, ' 3s')

    sign.onRecovery()
    const w2 = deferred()
    sign.onWakeStart(w2.promise)
    expect(sign.state()).toBeNull()
    await clock.advance(SYNC_SIGN_DELAY_MS)
    expectView(sign.state(), 'checking', SYNC_SIGN_TEXT.checking, '')
  }
})

// --- Round 70 must-fix 1: paused results and resumed wait ---

test('round 70 must-fix 1: paused green with 499 ms unapplied receipt, hide, silent reload hold, and return without read retires green, resumes wait in 1 ms with no timer churn, and settles through hold', async () => {
  const clock = createClock()
  const history: Array<SyncSignState | null> = []
  let held = false
  let guardCalls = 0
  let receipt: Receipt = { n: 0, current: false }
  const sign = createSyncSign({
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    online: true,
    context: LIVE,
    hasPendingWork: () => {
      guardCalls++
      return held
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

  // Earn green via fast wake
  const w = deferred()
  sign.onWakeStart(w.promise)
  w.resolve()
  await clock.flushMicrotasks()
  sign.onSnapshotsInSync()
  expectView(sign.state(), 'checked', 'Synced in <1s', '')
  const guardAfterGreen = guardCalls

  // Advance 50 ms, receive an unapplied non-cache receipt, advance 499 ms
  await clock.advance(50)
  const r1 = nextReceipt(false)
  expectView(sign.state(), 'checked', 'Synced in <1s', '')
  await clock.advance(499)
  expectView(sign.state(), 'checked', 'Synced in <1s', '')

  // Hide for 1,200 ms, acquire a silent reload hold, call setOnline(true), restore visibility without a read
  sign.setContext({ ...LIVE, visible: false })
  expect(sign.state()).toBeNull()
  await clock.advance(1_200)
  held = true
  sign.setOnline(true)
  const armsBeforeReturn = clock.totalTimersArmed()
  const tRet = clock.now()
  sign.setContext(LIVE)

  // Must NOT republish stale green; arms one 1 ms timer for the remaining grace
  expect(sign.state(), 'paused green must not return over unapplied receipt').toBeNull()
  expect(clock.activeCount()).toBe(1)
  expect(clock.activeDeadlines()).toEqual([tRet + 1])

  // At +1 ms, wait appears cleanly with Last sync
  await clock.advance(1)
  expectView(sign.state(), 'checking', SYNC_SIGN_TEXT.checking, '')
  expect(sign.state()?.secondary).toBe('Last sync · <1s')

  // Advance 499 ms more (+500 ms since return, 999 ms total wait): NO 500-arm timer churn
  await clock.advance(499)
  expectView(sign.state(), 'checking', SYNC_SIGN_TEXT.checking, '')
  expect(clock.totalTimersArmed() - armsBeforeReturn, 'must not churn timers across 500 ms').toBe(2)

  // At +1 ms (1,000 ms total wait): ticks to 1s
  await clock.advance(1)
  expectView(sign.state(), 'checking', SYNC_SIGN_TEXT.checking, ' 1s')

  // Receipt applies while silent reload hold is still open -> guard runs and wait holds
  sign.onApplied(r1, true)
  expect(guardCalls, 'guard must run before completing through hold').toBeGreaterThan(guardAfterGreen)
  expectView(sign.state(), 'checking', SYNC_SIGN_TEXT.checking, ' 1s')

  // Release reload hold -> settles to green and expires cleanly
  held = false
  sign.onWorkChange()
  expectView(sign.state(), 'checked', 'Synced in 1s', '')
  await clock.advance(SYNC_SIGN_CHECKED_MS)
  expect(sign.state()).toBeNull()
  expect(clock.activeCount()).toBe(0)
  expect(clock.totalTimersArmed() - armsBeforeReturn, 'exact timer arms through full settlement').toBe(4)
  expect(history.map(s => (s ? `${s.kind}:${s.text}${s.elapsed}${s.secondary ? `|${s.secondary}` : ''}` : null))).toEqual([
    'checked:Synced in <1s',
    null,
    `checking:${SYNC_SIGN_TEXT.checking}|Last sync · <1s`,
    `checking:${SYNC_SIGN_TEXT.checking} 1s|Last sync · <1s`,
    'checked:Synced in 1s',
    null,
  ])
})

for (const start of ['idle', 'green', 'unsaved'] as const) {
  for (const withHold of [false, true] as const) {
    test(`round 70 must-fix 1 table [499 ms unapplied receipt across hide: ${start} / ${withHold ? 'with hold' : 'without hold'}]`, async () => {
      const clock = createClock()
      const history: Array<SyncSignState | null> = []
      let pending: boolean | 'item' = start === 'unsaved' ? 'item' : false
      let receipt: Receipt = { n: 0, current: false }
      const sign = createSyncSign({
        now: clock.now,
        setTimer: clock.setTimer,
        clearTimer: clock.clearTimer,
        online: true,
        context: LIVE,
        hasPendingWork: () => pending,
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

      if (start === 'green' || start === 'unsaved') {
        const w = deferred()
        sign.onWakeStart(w.promise)
        w.resolve()
        await clock.flushMicrotasks()
        sign.onSnapshotsInSync()
        expect(sign.state()?.kind).toBe(start === 'green' ? 'checked' : 'unsaved')
      }
      history.length = 0

      await clock.advance(50)
      const r1 = nextReceipt(false)
      await clock.advance(499)

      sign.setContext({ ...LIVE, visible: false })
      await clock.advance(1_200)
      if (withHold) pending = true
      sign.setOnline(true)
      const armsAtReturn = clock.totalTimersArmed()
      const tRet = clock.now()
      sign.setContext(LIVE)

      expect(sign.state(), `${start}: quiet at 499 ms on return`).toBeNull()
      expect(clock.activeCount()).toBe(1)
      expect(clock.activeDeadlines()).toEqual([tRet + 1])

      await clock.advance(1)
      expectView(sign.state(), 'checking', SYNC_SIGN_TEXT.checking, '')
      if (start === 'green') expect(sign.state()?.secondary).toBe('Last sync · <1s')
      else expect(sign.state()?.secondary).toBeUndefined()

      // Apply receipt at 500 ms total wait
      sign.onApplied(r1, true)
      if (withHold) {
        expectView(sign.state(), 'checking', SYNC_SIGN_TEXT.checking, '')
        pending = start === 'unsaved' ? 'item' : false
        sign.onWorkChange()
      }

      if (start === 'unsaved') {
        expectView(sign.state(), 'unsaved', SYNC_SIGN_TEXT.unsaved, '')
      } else {
        expectView(sign.state(), 'checked', 'Synced in <1s', '')
      }
      await clock.advance(SYNC_SIGN_CHECKED_MS)
      expect(sign.state()).toBeNull()
      expect(clock.activeCount()).toBe(0)
      expect(clock.totalTimersArmed() - armsAtReturn, `${start}: exact timer arms from return through settlement`).toBe(3)

      const waitEntry =
        start === 'green'
          ? `checking:${SYNC_SIGN_TEXT.checking}|Last sync · <1s`
          : `checking:${SYNC_SIGN_TEXT.checking}`
      const finishEntry =
        start === 'unsaved'
          ? `unsaved:${SYNC_SIGN_TEXT.unsaved}`
          : 'checked:Synced in <1s'
      const prefix = start === 'green' || start === 'unsaved' ? [null] : []
      expect(
        history.map(s => (s ? `${s.kind}:${s.text}${s.elapsed}${s.secondary ? `|${s.secondary}` : ''}` : null)),
      ).toEqual([...prefix, waitEntry, finishEntry, null])
    })

    test(`round 70 must-fix 1 table [hidden applied pending write confirmsServer=false: ${start} / ${withHold ? 'with hold' : 'without hold'}]`, async () => {
      const clock = createClock()
      const history: Array<SyncSignState | null> = []
      let pending: boolean | 'item' = start === 'unsaved' ? 'item' : false
      let receipt: Receipt = { n: 0, current: false }
      const sign = createSyncSign({
        now: clock.now,
        setTimer: clock.setTimer,
        clearTimer: clock.clearTimer,
        online: true,
        context: LIVE,
        hasPendingWork: () => pending,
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

      if (start === 'green' || start === 'unsaved') {
        const w = deferred()
        sign.onWakeStart(w.promise)
        w.resolve()
        await clock.flushMicrotasks()
        sign.onSnapshotsInSync()
        expect(sign.state()?.kind).toBe(start === 'green' ? 'checked' : 'unsaved')
        await clock.advance(50)
      }
      history.length = 0

      // Hide, then receive server receipt and apply with confirmsServer=false while hidden
      sign.setContext({ ...LIVE, visible: false })
      const r1 = nextReceipt(false)
      sign.onApplied(r1, false)
      if (withHold) pending = true
      await clock.advance(1_200)

      // Return without a read -> must arm 500 ms early-return timer from all three starts
      const armsAtReturn = clock.totalTimersArmed()
      const tRet = clock.now()
      sign.setContext(LIVE)
      expect(sign.state(), `${start}: quiet during 500 ms return grace`).toBeNull()
      expect(clock.activeCount(), `${start}: single 500 ms timer armed on return`).toBe(1)
      expect(clock.activeDeadlines(), `${start}: deadline at +500 ms, never 10 s or silent`).toEqual([
        tRet + SYNC_SIGN_DELAY_MS,
      ])

      await clock.advance(SYNC_SIGN_DELAY_MS - 1)
      expect(sign.state()).toBeNull()
      await clock.advance(1)
      expectView(sign.state(), 'checking', SYNC_SIGN_TEXT.checking, '')
      if (start === 'green') expect(sign.state()?.secondary).toBe('Last sync · <1s')
      else expect(sign.state()?.secondary).toBeUndefined()

      // Confirm write with server receipt
      const r2 = nextReceipt(false)
      sign.onApplied(r2, true)
      if (withHold) {
        expectView(sign.state(), 'checking', SYNC_SIGN_TEXT.checking, '')
        pending = start === 'unsaved' ? 'item' : false
        sign.onWorkChange()
      }

      if (start === 'unsaved') {
        expectView(sign.state(), 'unsaved', SYNC_SIGN_TEXT.unsaved, '')
      } else {
        expectView(sign.state(), 'checked', 'Synced in <1s', '')
      }
      await clock.advance(SYNC_SIGN_CHECKED_MS)
      expect(sign.state()).toBeNull()
      expect(clock.activeCount()).toBe(0)
      expect(clock.totalTimersArmed() - armsAtReturn, `${start}: exact timer arms from return through settlement`).toBe(3)

      const waitEntry =
        start === 'green'
          ? `checking:${SYNC_SIGN_TEXT.checking}|Last sync · <1s`
          : `checking:${SYNC_SIGN_TEXT.checking}`
      const finishEntry =
        start === 'unsaved'
          ? `unsaved:${SYNC_SIGN_TEXT.unsaved}`
          : 'checked:Synced in <1s'
      const prefix = start === 'green' || start === 'unsaved' ? [null] : []
      expect(
        history.map(s => (s ? `${s.kind}:${s.text}${s.elapsed}${s.secondary ? `|${s.secondary}` : ''}` : null)),
      ).toEqual([...prefix, waitEntry, finishEntry, null])
    })
  }
}

test('round 70 must-fix 1 control: continuously displayed green keeps original 2 s expiry across a fast clean follow-up receipt', async () => {
  const { clock, sign, history, nextReceipt } = makeSettled()
  const w = deferred()
  sign.onWakeStart(w.promise)
  w.resolve()
  await clock.flushMicrotasks()
  sign.onSnapshotsInSync()
  const tGreen = clock.now()
  const armsAfterGreen = clock.totalTimersArmed()
  expectView(sign.state(), 'checked', 'Synced in <1s', '')

  await clock.advance(50)
  const r1 = nextReceipt(false)
  expectView(sign.state(), 'checked', 'Synced in <1s', '')
  await clock.advance(10)
  sign.onApplied(r1, true)
  expectView(sign.state(), 'checked', 'Synced in <1s', '')
  expect(clock.activeDeadlines()).toEqual([tGreen + SYNC_SIGN_CHECKED_MS])

  await clock.advance(SYNC_SIGN_CHECKED_MS - 61)
  expectView(sign.state(), 'checked', 'Synced in <1s', '')
  await clock.advance(1)
  expect(sign.state()).toBeNull()
  expect(clock.activeCount()).toBe(0)
  expect(clock.totalTimersArmed() - armsAfterGreen).toBe(2)
  expect(history.map(s => (s ? `${s.kind}:${s.text}` : null))).toEqual(['checked:Synced in <1s', null])
})

// --- Round 70 must-fix 2: distinguish a return from lifting suppression ---

test('round 70 must-fix 2: 110 ms ordinary wait -> hide -> return while still suppressed -> unsuppress keeps 390 ms remaining grace with zero suppressed time spent', async () => {
  const { clock, sign, history, nextReceipt } = makeSettled()
  const r = nextReceipt(false)
  await clock.advance(110)
  expect(sign.state()).toBeNull()

  // Hide for 5 s, then return on visibility edge while STILL suppressed
  sign.setContext({ ...LIVE, visible: false })
  await clock.advance(5_000)
  const armsBeforeReturn = clock.totalTimersArmed()
  sign.setContext({ ...LIVE, visible: true, suppressed: true })
  expect(sign.state()).toBeNull()
  expect(clock.activeCount(), 'zero timers while suppressed after return').toBe(0)

  // Spend 3 s suppressed: zero foreground time spent, zero timers armed
  await clock.advance(3_000)
  expect(clock.totalTimersArmed()).toBe(armsBeforeReturn)

  // Lift suppression: early eligibility latched on the visibility edge -> 390 ms remaining grace
  const tLift = clock.now()
  sign.setContext(LIVE)
  expect(sign.state()).toBeNull()
  expect(clock.activeCount()).toBe(1)
  expect(clock.activeDeadlines()).toEqual([tLift + (SYNC_SIGN_DELAY_MS - 110)])

  await clock.advance(SYNC_SIGN_DELAY_MS - 110 - 1)
  expect(sign.state()).toBeNull()
  await clock.advance(1)
  expectView(sign.state(), 'checking', SYNC_SIGN_TEXT.checking, '')

  await clock.advance(SYNC_SIGN_UNCONFIRMED_MS - SYNC_SIGN_DELAY_MS)
  expectView(sign.state(), 'unconfirmed', SYNC_SIGN_TEXT.unconfirmed, ' 3s')

  sign.onApplied(r, true)
  expectView(sign.state(), 'checked', 'Synced in 3s', '')
  await clock.advance(SYNC_SIGN_CHECKED_MS)
  expect(sign.state()).toBeNull()
  expect(clock.activeCount()).toBe(0)
  expect(clock.totalTimersArmed() - armsBeforeReturn).toBe(6)
  expect(history.map(s => (s ? `${s.kind}:${s.text}${s.elapsed}` : null))).toEqual([
    `checking:${SYNC_SIGN_TEXT.checking}`,
    `checking:${SYNC_SIGN_TEXT.checking} 1s`,
    `checking:${SYNC_SIGN_TEXT.checking} 2s`,
    `unconfirmed:${SYNC_SIGN_TEXT.unconfirmed} 3s`,
    'checked:Synced in 3s',
    null,
  ])
})

test('round 70 must-fix 2: suppressing green or unsaved while visible + reload hold + lifting suppression confers no early admission, no Last sync at 500 ms, and no second green on early release', async () => {
  for (const start of ['green', 'unsaved'] as const) {
    const clock = createClock()
    const history: Array<SyncSignState | null> = []
    let pending: boolean | 'item' = start === 'unsaved' ? 'item' : false
    let receipt: Receipt = { n: 0, current: false }
    const sign = createSyncSign({
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      online: true,
      context: LIVE,
      hasPendingWork: () => pending,
      onChange: s => history.push(s),
    })
    const r0 = receiveSnapshot(receipt, false)
    receipt = r0
    sign.onReceipt(r0)
    sign.onConfirmed()
    sign.onApplied(r0, true)

    const w = deferred()
    sign.onWakeStart(w.promise)
    w.resolve()
    await clock.flushMicrotasks()
    sign.onSnapshotsInSync()
    expect(sign.state()?.kind).toBe(start === 'green' ? 'checked' : 'unsaved')
    history.length = 0

    // Suppress while still visible (NO hide / NO return), acquire silent reload hold, lift suppression
    await clock.advance(50)
    sign.setContext({ ...LIVE, suppressed: true })
    expect(sign.state()).toBeNull()
    pending = true
    await clock.advance(1_000)

    const armsAtLift = clock.totalTimersArmed()
    const tLift = clock.now()
    sign.setContext(LIVE)
    expect(sign.state(), `${start}: stale result retired quietly on unsuppress`).toBeNull()
    expect(clock.activeCount()).toBe(1)
    expect(clock.activeDeadlines(), `${start}: ordinary 10 s threshold, never 500 ms early admission`).toEqual([
      tLift + ORDINARY_MS,
    ])

    await clock.advance(SYNC_SIGN_DELAY_MS)
    expect(sign.state(), `${start}: still quiet at 500 ms with no Last sync`).toBeNull()

    // Release hold before 10 s -> exits quietly with zero second green
    await clock.advance(1_000)
    pending = false
    sign.onWorkChange()
    expect(sign.state(), `${start}: releasing hold before 10 s earns no second green`).toBeNull()
    expect(clock.activeCount()).toBe(0)
    expect(clock.totalTimersArmed() - armsAtLift).toBe(1)
    expect(history).toEqual([null])
  }
})

test('round 70 must-fix 2 control: cached launch and displayed Offline stay explicit early exceptions while suppressed', async () => {
  // 1. Unconfirmed cached launch lifts suppression -> early 500 ms display
  {
    const clock = createClock()
    const sign = createSyncSign({
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      online: true,
      context: { eligible: true, visible: true, suppressed: true },
    })
    const cached = receiveSnapshot({ n: 0, current: false }, true)
    sign.onReceipt(cached)
    await clock.advance(100)
    sign.setContext(LIVE)
    await clock.advance(SYNC_SIGN_DELAY_MS - 100)
    expectView(sign.state(), 'checking', SYNC_SIGN_TEXT.checking, '')
  }

  // 2. Displayed Offline -> reconnect -> immediate early display
  {
    const { sign } = makeSettled()
    sign.setOnline(false)
    expectView(sign.state(), 'offline', SYNC_SIGN_TEXT.offline, '')
    sign.setOnline(true)
    expectView(sign.state(), 'checking', SYNC_SIGN_TEXT.checking, '')
  }
})

// --- Round 70 must-fix 3: preserve unfinished sequence across hidden offline/online and replacement under failure ---

test('round 70 must-fix 3: yellow 12 s wait -> hide -> offline and online both hidden -> show resumes yellow 12 s immediately without gap or grey reset', async () => {
  const { clock, sign, history, nextReceipt } = makeSettled()
  const w1 = deferred()
  sign.onWakeStart(w1.promise)
  await clock.advance(12_000)
  expectView(sign.state(), 'unconfirmed', SYNC_SIGN_TEXT.unconfirmed, ' 12s')
  history.length = 0

  sign.setContext({ ...LIVE, visible: false })
  expect(sign.state()).toBeNull()
  await clock.advance(5_000)
  sign.setOnline(false)
  await clock.advance(5_000)
  sign.setOnline(true)
  expect(clock.activeCount(), 'zero timers while hidden across offline/online').toBe(0)

  // Stale w1 resolution after hidden offline/online must NOT clear connectivity doubt
  w1.resolve()
  await clock.flushMicrotasks()
  sign.onSnapshotsInSync()

  const armsAtShow = clock.totalTimersArmed()
  const tShow = clock.now()
  sign.setContext(LIVE)
  expectView(sign.state(), 'unconfirmed', SYNC_SIGN_TEXT.unconfirmed, ' 12s')
  expect(clock.activeCount()).toBe(1)
  expect(clock.activeDeadlines()).toEqual([tShow + 1_000])

  await clock.advance(1_000)
  expectView(sign.state(), 'unconfirmed', SYNC_SIGN_TEXT.unconfirmed, ' 13s')

  // Cache receipt then server confirmation clears connectivity doubt and finishes with 13 s green
  nextReceipt(true)
  sign.onApplied(nextReceipt(false), true)
  expectView(sign.state(), 'checked', 'Synced in 13s', '')
  await clock.advance(SYNC_SIGN_CHECKED_MS)
  expect(sign.state()).toBeNull()
  expect(clock.activeCount()).toBe(0)
  expect(clock.totalTimersArmed() - armsAtShow).toBe(3)
  expect(history.map(s => (s ? `${s.kind}:${s.text}${s.elapsed}` : null))).toEqual([
    null,
    `unconfirmed:${SYNC_SIGN_TEXT.unconfirmed} 12s`,
    `unconfirmed:${SYNC_SIGN_TEXT.unconfirmed} 13s`,
    'checked:Synced in 13s',
    null,
  ])
})

test('round 70 must-fix 3: yellow 12 s wait -> hide -> offline + cache receipt -> online + confirming recovery before show preserves owed 12 s green ending', async () => {
  const { clock, sign, history, nextReceipt } = makeSettled()
  const w1 = deferred()
  sign.onWakeStart(w1.promise)
  await clock.advance(12_000)
  expectView(sign.state(), 'unconfirmed', SYNC_SIGN_TEXT.unconfirmed, ' 12s')
  history.length = 0

  sign.setContext({ ...LIVE, visible: false })
  await clock.advance(2_000)
  sign.setOnline(false)
  nextReceipt(true) // cache receipt while offline
  await clock.advance(2_000)
  sign.setOnline(true)
  // Confirming server receipt arrives and applies before show
  const rRecover = nextReceipt(false)
  sign.onApplied(rRecover, true)
  expect(sign.state()).toBeNull()
  expect(clock.activeCount()).toBe(0)

  const armsAtShow = clock.totalTimersArmed()
  sign.setContext(LIVE)
  expectView(sign.state(), 'checked', 'Synced in 12s', '')
  await clock.advance(SYNC_SIGN_CHECKED_MS)
  expect(sign.state()).toBeNull()
  expect(clock.activeCount()).toBe(0)
  expect(clock.totalTimersArmed() - armsAtShow).toBe(1)
  expect(history.map(s => (s ? `${s.kind}:${s.text}${s.elapsed}` : null))).toEqual([
    null,
    'checked:Synced in 12s',
    null,
  ])
})

test('round 70 must-fix 3: failure A up + independent wake B (12 s) -> hide 25 s -> replacement read while hidden -> show -> dismiss A reveals yellow 12 s immediately; opposite control starts at zero without reviving A', async () => {
  // 1. Unfinished wake B carried through hidden replacement under failure A
  {
    const clock = createClock()
    const work = createSyncWorkTracker()
    const history: Array<SyncSignState | null> = []
    let receipt: Receipt = { n: 0, current: false }
    const sign = createSyncSign({
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      online: true,
      context: LIVE,
      work,
      onChange: s => history.push(s),
    })
    const r0 = receiveSnapshot(receipt, false)
    receipt = r0
    sign.onReceipt(r0)
    sign.onConfirmed()
    sign.onApplied(r0, true)

    // Failure A surfaces and stays up
    const endDrain = work.begin()
    work.reportFailure(SYNC_FAILURE_TEXT.save, work.generation())
    const failureA = sign.state()!
    expectView(failureA, 'failed', SYNC_FAILURE_TEXT.save, '')
    endDrain()

    // Independent wake B waits 12 s under failure A
    const b1 = deferred()
    sign.onWakeStart(b1.promise)
    await clock.advance(12_000)
    expectView(sign.state(), 'failed', SYNC_FAILURE_TEXT.save, '')
    history.length = 0

    // Hide 25 s, call setOnline(true), start replacement read while hidden, show, dismiss A
    sign.setContext({ ...LIVE, visible: false })
    await clock.advance(25_000)
    sign.setOnline(true)
    const b2 = deferred()
    sign.onWakeStart(b2.promise)
    sign.setContext(LIVE)
    expectView(sign.state(), 'failed', SYNC_FAILURE_TEXT.save, '')

    const armsAtDismiss = clock.totalTimersArmed()
    sign.dismiss(failureA)
    expectView(sign.state(), 'unconfirmed', SYNC_SIGN_TEXT.unconfirmed, ' 12s')
    expect(clock.activeCount()).toBe(1)

    b2.resolve()
    await clock.flushMicrotasks()
    sign.onSnapshotsInSync()
    expectView(sign.state(), 'checked', 'Synced in 12s', '')
    await clock.advance(SYNC_SIGN_CHECKED_MS)
    expect(sign.state()).toBeNull()
    expect(clock.activeCount()).toBe(0)
    expect(clock.totalTimersArmed() - armsAtDismiss).toBe(2)
    expect(history.map(s => (s ? `${s.kind}:${s.text}${s.elapsed}` : null))).toEqual([
      null,
      `failed:${SYNC_FAILURE_TEXT.save}`,
      `unconfirmed:${SYNC_SIGN_TEXT.unconfirmed} 12s`,
      'checked:Synced in 12s',
      null,
    ])
  }

  // 2. Opposite control: B completes under A, then next wake C starts at zero; A never revives and drain guard stays intact
  {
    const clock = createClock()
    const work = createSyncWorkTracker()
    const history: Array<SyncSignState | null> = []
    let receipt: Receipt = { n: 0, current: false }
    const sign = createSyncSign({
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      online: true,
      context: LIVE,
      work,
      onChange: s => history.push(s),
    })
    const r0 = receiveSnapshot(receipt, false)
    receipt = r0
    sign.onReceipt(r0)
    sign.onConfirmed()
    sign.onApplied(r0, true)

    // Failure A with active drain work (drain guard stays intact)
    const endDrain = work.begin()
    work.reportFailure(SYNC_FAILURE_TEXT.save, work.generation())
    const failureA = sign.state()!
    expectView(failureA, 'failed', SYNC_FAILURE_TEXT.save, '')

    // Receipt while A's drain work is still active must NOT promote A into a new check
    const rDuringDrain = receiveSnapshot(receipt, false)
    receipt = rDuringDrain
    sign.onReceipt(rDuringDrain)
    sign.onApplied(rDuringDrain, true)
    endDrain()

    // Independent wake B waits 12 s and COMPLETES while A is still up
    const b = deferred()
    sign.onWakeStart(b.promise)
    await clock.advance(12_000)
    b.resolve()
    await clock.flushMicrotasks()
    sign.onSnapshotsInSync()
    expectView(sign.state(), 'failed', SYNC_FAILURE_TEXT.save, '')

    // Next wake C starts after B completed -> starts at zero (never inherits B's 12 s)
    sign.setContext({ ...LIVE, visible: false })
    await clock.advance(25_000)
    sign.setOnline(true)
    const c = deferred()
    sign.onWakeStart(c.promise)
    sign.setContext(LIVE)
    history.length = 0

    const armsAtDismiss = clock.totalTimersArmed()
    sign.dismiss(failureA)
    expect(sign.state(), 'fresh check C after completed B keeps 500 ms grace').toBeNull()
    await clock.advance(SYNC_SIGN_DELAY_MS - 1)
    expect(sign.state()).toBeNull()
    await clock.advance(1)
    expectView(sign.state(), 'checking', SYNC_SIGN_TEXT.checking, '')

    c.resolve()
    await clock.flushMicrotasks()
    sign.onSnapshotsInSync()
    expectView(sign.state(), 'checked', 'Synced in <1s', '')
    await clock.advance(SYNC_SIGN_CHECKED_MS)
    expect(sign.state(), 'A never revives after C finishes').toBeNull()
    expect(clock.activeCount()).toBe(0)
    expect(clock.totalTimersArmed() - armsAtDismiss).toBe(3)
    expect(history.map(s => (s ? `${s.kind}:${s.text}${s.elapsed}` : null))).toEqual([
      null,
      `checking:${SYNC_SIGN_TEXT.checking}`,
      'checked:Synced in <1s',
      null,
    ])
  }
})

// --- Gate replay (sitting 3): cached launch confirming while startup raw op is open ---

for (const mode of ['raw-op-held-with-save', 'raw-op-resolves-after-save', 'short-release-step0'] as const) {
  test(`gate replay: cached launch confirming while startup raw op is open drops 500 ms early rule for ordinary held save [${mode}]`, async () => {
    const clock = createClock()
    const work = createSyncWorkTracker()
    const history: Array<SyncSignState | null> = []
    let receipt: Receipt = { n: 0, current: false }
    const sign = createSyncSign({
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      online: true,
      context: { eligible: true, visible: true, suppressed: true },
      work,
      onChange: s => history.push(s),
    })
    const nextReceipt = (fromCache: boolean) => {
      receipt = receiveSnapshot(receipt, fromCache)
      sign.onReceipt(receipt)
      return receipt
    }

    // t = 0: startup writeUserInfo (wrapped setDoc -> rawOpsCount = 1) while loader is up
    const endUserInfo = work.enterRawOp()

    // t = 11: cached first snapshot arrives while !confirmed and loadingVisible = true
    await clock.advance(11)
    nextReceipt(true)
    expect(sign.state()).toBeNull()

    // t = 27 (+16 ms): server snapshot confirms corpus while writeUserInfo is still in flight
    await clock.advance(16)
    const rConfirm = nextReceipt(false)
    sign.onConfirmed()
    sign.onApplied(rConfirm, true)
    expect(sign.state()).toBeNull()

    // t = 100 (+73 ms post-confirm suppressed): loading overlay clears
    await clock.advance(73)
    const armsAtLive = clock.totalTimersArmed()
    const tLive = clock.now()
    sign.setContext(LIVE)
    expect(sign.state(), 'confirmed launch with open raw op stays silent on live').toBeNull()
    expect(clock.activeCount()).toBe(1)
    // Pre-confirmation cached time is 16 ms; post-confirmation suppressed time (73 ms) is excluded -> 9,984 ms left to 10 s
    expect(clock.activeDeadlines(), 'arms ordinary 10 s threshold, never 500 ms early rule').toEqual([
      tLive + (ORDINARY_MS - 16),
    ])

    // t = 220: ordinary held item save starts (saveItem task + updateDoc raw op + pending-write snapshot)
    await clock.advance(120)
    const endSave = work.begin()
    const endSaveOp = work.enterRawOp()
    const rPending = nextReceipt(false)
    sign.onApplied(rPending, false)
    if (mode === 'raw-op-resolves-after-save') {
      await clock.advance(30)
      endUserInfo()
    }

    // Past old 500 ms cached-launch mark (t = 511) and past Step 0's +800 ms hold (t = 1,020): MUST stay silent
    await clock.advance(mode === 'raw-op-resolves-after-save' ? 770 : 800)
    expect(sign.state(), 'ordinary held save stays silent past 500 ms and past 800 ms').toBeNull()
    expect(history).toEqual([])

    if (mode === 'short-release-step0') {
      // Release write ack at t = 1,100 (like Step 0): zero flashes, zero green
      await clock.advance(80)
      endSaveOp()
      endUserInfo()
      endSave()
      const rAck = nextReceipt(false)
      sign.onApplied(rAck, true)
      await clock.advance(SYNC_SIGN_CHECKED_MS)
      expect(sign.state()).toBeNull()
      expect(clock.activeCount()).toBe(0)
      expect(clock.totalTimersArmed() - armsAtLive).toBe(1)
      expect(history).toEqual([])
      return
    }

    // Held through 9,999 total elapsed ms (tLive + 9,983): still completely silent
    const remainingBeforeTen = tLive + (ORDINARY_MS - 16) - clock.now()
    await clock.advance(remainingBeforeTen - 1)
    expect(sign.state(), 'silent at 9,999 ms').toBeNull()
    expect(history).toEqual([])

    // At 10,000 ms: yellow 10s directly (never grey at 500 ms)
    await clock.advance(1)
    expectView(sign.state(), 'unconfirmed', SYNC_SIGN_TEXT.unconfirmed, ' 10s')

    // Release ack -> one green Synced in 10s and clean expiry
    endSaveOp()
    if (mode === 'raw-op-held-with-save') endUserInfo()
    endSave()
    const rAck = nextReceipt(false)
    sign.onApplied(rAck, true)
    expectView(sign.state(), 'checked', 'Synced in 10s', '')
    await clock.advance(SYNC_SIGN_CHECKED_MS)
    expect(sign.state()).toBeNull()
    expect(clock.activeCount()).toBe(0)
    expect(history.map(s => (s ? `${s.kind}:${s.text}${s.elapsed}` : null))).toEqual([
      `unconfirmed:${SYNC_SIGN_TEXT.unconfirmed} 10s`,
      'checked:Synced in 10s',
      null,
    ])
  })
}

test('gate replay: startup raw op alone after confirmed cached launch stays quiet until 10 s and excludes post-confirmation suppressed time', async () => {
  // 1. Fast/moderate startup raw op (800 ms) after confirmed cached launch produces total silence (no 500 ms grey, no green)
  {
    const clock = createClock()
    const work = createSyncWorkTracker()
    const history: Array<SyncSignState | null> = []
    const sign = createSyncSign({
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      online: true,
      context: { eligible: true, visible: true, suppressed: true },
      work,
      onChange: s => history.push(s),
    })
    const endUserInfo = work.enterRawOp()
    await clock.advance(11)
    sign.onReceipt({ n: 1, current: false })
    await clock.advance(16)
    const r2: Receipt = { n: 2, current: true }
    sign.onReceipt(r2)
    sign.onConfirmed()
    sign.onApplied(r2, true)
    await clock.advance(73)
    sign.setContext(LIVE)
    await clock.advance(700)
    expect(sign.state(), 'startup raw op alone stays silent at 800 ms after confirmation').toBeNull()
    endUserInfo()
    await clock.advance(SYNC_SIGN_CHECKED_MS)
    expect(sign.state()).toBeNull()
    expect(clock.activeCount()).toBe(0)
    expect(history).toEqual([])
  }

  // 2. Post-confirmation suppressed time (5,000 ms under loader) is NOT counted toward waitElapsed
  {
    const clock = createClock()
    const work = createSyncWorkTracker()
    const history: Array<SyncSignState | null> = []
    const sign = createSyncSign({
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      online: true,
      context: { eligible: true, visible: true, suppressed: true },
      work,
      onChange: s => history.push(s),
    })
    const endUserInfo = work.enterRawOp()
    await clock.advance(11)
    sign.onReceipt({ n: 1, current: false })
    await clock.advance(16)
    const r2: Receipt = { n: 2, current: true }
    sign.onReceipt(r2)
    sign.onConfirmed()
    sign.onApplied(r2, true)

    // Spend 5,000 ms still suppressed after confirmation
    await clock.advance(5_000)
    const tLive = clock.now()
    sign.setContext(LIVE)
    expect(sign.state(), 'must not immediately show yellow 5s on lift').toBeNull()
    expect(clock.activeDeadlines()).toEqual([tLive + (ORDINARY_MS - 16)])

    await clock.advance(ORDINARY_MS - 16 - 1)
    expect(sign.state()).toBeNull()
    await clock.advance(1)
    expectView(sign.state(), 'unconfirmed', SYNC_SIGN_TEXT.unconfirmed, ' 10s')
    endUserInfo()
    expectView(sign.state(), 'checked', 'Synced in 10s', '')
    await clock.advance(SYNC_SIGN_CHECKED_MS)
    expect(sign.state()).toBeNull()
    expect(history.map(s => (s ? `${s.kind}:${s.text}${s.elapsed}` : null))).toEqual([
      `unconfirmed:${SYNC_SIGN_TEXT.unconfirmed} 10s`,
      'checked:Synced in 10s',
      null,
    ])
  }
})

test('gate replay controls: still-unconfirmed cached launch, already-shown cached wait, and wake/return before confirmation keep 500 ms early rule', async () => {
  // 1. Still-unconfirmed cached launch (NO onConfirmed yet) with startup raw op still shows grey at 500 ms
  {
    const clock = createClock()
    const work = createSyncWorkTracker()
    const sign = createSyncSign({
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      online: true,
      context: { eligible: true, visible: true, suppressed: true },
      work,
    })
    const endUserInfo = work.enterRawOp()
    await clock.advance(11)
    sign.onReceipt({ n: 1, current: false })
    await clock.advance(89)
    sign.setContext(LIVE)
    expect(sign.state()).toBeNull()
    await clock.advance(410)
    expect(sign.state()).toBeNull()
    await clock.advance(1)
    expectView(sign.state(), 'checking', SYNC_SIGN_TEXT.checking, '')
    await clock.advance(2_500)
    expectView(sign.state(), 'unconfirmed', SYNC_SIGN_TEXT.unconfirmed, ' 3s')
    const r2: Receipt = { n: 2, current: true }
    sign.onReceipt(r2)
    sign.onConfirmed()
    sign.onApplied(r2, true)
    expectView(sign.state(), 'unconfirmed', SYNC_SIGN_TEXT.unconfirmed, ' 3s')
    endUserInfo()
    expectView(sign.state(), 'checked', 'Synced in 3s', '')
  }

  // 2. Cached launch already shown at 500 ms stays visible when confirmation lands at 700 ms while raw op is still open
  {
    const clock = createClock()
    const work = createSyncWorkTracker()
    const history: Array<SyncSignState | null> = []
    const sign = createSyncSign({
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      online: true,
      context: { eligible: true, visible: true, suppressed: true },
      work,
      onChange: s => history.push(s),
    })
    const endUserInfo = work.enterRawOp()
    sign.onReceipt({ n: 1, current: false })
    await clock.advance(100)
    sign.setContext(LIVE)
    await clock.advance(SYNC_SIGN_DELAY_MS - 100)
    expectView(sign.state(), 'checking', SYNC_SIGN_TEXT.checking, '')
    await clock.advance(200)
    const r2: Receipt = { n: 2, current: true }
    sign.onReceipt(r2)
    sign.onConfirmed()
    sign.onApplied(r2, true)
    expectView(sign.state(), 'checking', SYNC_SIGN_TEXT.checking, '')
    await clock.advance(100)
    endUserInfo()
    expectView(sign.state(), 'checked', 'Synced in <1s', '')
    await clock.advance(SYNC_SIGN_CHECKED_MS)
    expect(sign.state()).toBeNull()
    expect(history.map(s => (s ? `${s.kind}:${s.text}${s.elapsed}` : null))).toEqual([
      `checking:${SYNC_SIGN_TEXT.checking}`,
      'checked:Synced in <1s',
      null,
    ])
  }

  // 3. Cached launch confirmed before 500 ms after an explicit visibility return still keeps 500 ms early display
  {
    const clock = createClock()
    const work = createSyncWorkTracker()
    const sign = createSyncSign({
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      online: true,
      context: { eligible: true, visible: true, suppressed: true },
      work,
    })
    const endUserInfo = work.enterRawOp()
    sign.onReceipt({ n: 1, current: false })
    await clock.advance(50)
    sign.setContext({ eligible: true, visible: false, suppressed: false })
    await clock.advance(500)
    sign.setContext(LIVE)
    const r2: Receipt = { n: 2, current: true }
    sign.onReceipt(r2)
    sign.onConfirmed()
    sign.onApplied(r2, true)
    await clock.advance(SYNC_SIGN_DELAY_MS - 50)
    expectView(sign.state(), 'checking', SYNC_SIGN_TEXT.checking, '')
    endUserInfo()
    expectView(sign.state(), 'checked', 'Synced in <1s', '')
  }
})

// --- Round 72 blocking 1: real return under older red A keeps 500 ms rule, plus controls ---

test('round 72 blocking 1: 4 s unapplied receipt B under red A -> hide 5 s -> setOnline(true) -> show without read -> dismiss A reveals yellow 4s immediately and keeps ending when B settles', async () => {
  const clock = createClock()
  const work = createSyncWorkTracker()
  const history: Array<SyncSignState | null> = []
  let receipt: Receipt = { n: 0, current: false }
  const sign = createSyncSign({
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    online: true,
    context: LIVE,
    work,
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

  // Fail save -> leave red A up
  work.reportFailure(SYNC_FAILURE_TEXT.save, work.generation())
  const redA = sign.state()!
  expectView(redA, 'failed', SYNC_FAILURE_TEXT.save, '')

  // Receive independent non-cache receipt B and leave it unapplied for 4 s
  const rB = nextReceipt(false)
  await clock.advance(4_000)
  expectView(sign.state(), 'failed', SYNC_FAILURE_TEXT.save, '')
  history.length = 0

  // Hide 5 s, call setOnline(true), show without a read -> red A still wins
  sign.setContext({ ...LIVE, visible: false })
  await clock.advance(5_000)
  sign.setOnline(true)
  sign.setContext(LIVE)
  expectView(sign.state(), 'failed', SYNC_FAILURE_TEXT.save, '')

  // Dismiss A -> yellow 4s MUST appear immediately (NOT 6 s of blank)
  sign.dismiss(redA)
  expectView(sign.state(), 'unconfirmed', SYNC_SIGN_TEXT.unconfirmed, ' 4s')

  // B settles 500 ms later -> ending MUST be preserved (Synced in 4s)
  await clock.advance(500)
  sign.onApplied(rB, true)
  expectView(sign.state(), 'checked', 'Synced in 4s', '')
  await clock.advance(SYNC_SIGN_CHECKED_MS)
  expect(sign.state()).toBeNull()
  expect(clock.activeCount()).toBe(0)
  expect(history.map(s => (s ? `${s.kind}:${s.text}${s.elapsed}` : null))).toEqual([
    null,
    `failed:${SYNC_FAILURE_TEXT.save}`,
    `unconfirmed:${SYNC_SIGN_TEXT.unconfirmed} 4s`,
    'checked:Synced in 4s',
    null,
  ])
})

for (const mode of ['unapplied', 'pending-write', 'suppressed-lift'] as const) {
  test(`round 72 blocking 1: 110 ms of independent B under red A -> hide 5 s -> return without read -> dismiss A keeps 390 ms remaining grace [${mode}]`, async () => {
    const clock = createClock()
    const work = createSyncWorkTracker()
    const history: Array<SyncSignState | null> = []
    let receipt: Receipt = { n: 0, current: false }
    const sign = createSyncSign({
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      online: true,
      context: LIVE,
      work,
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

    work.reportFailure(SYNC_FAILURE_TEXT.save, work.generation())
    const redA = sign.state()!
    expectView(redA, 'failed', SYNC_FAILURE_TEXT.save, '')

    const rB = nextReceipt(false)
    if (mode === 'pending-write') sign.onApplied(rB, false)
    await clock.advance(110)
    history.length = 0

    sign.setContext({ ...LIVE, visible: false })
    await clock.advance(5_000)
    sign.setOnline(true)
    if (mode === 'suppressed-lift') {
      sign.setContext({ ...LIVE, visible: true, suppressed: true })
      await clock.advance(2_000)
      expect(clock.activeCount(), 'zero timers while suppressed after return').toBe(0)
    }
    sign.setContext(LIVE)
    expectView(sign.state(), 'failed', SYNC_FAILURE_TEXT.save, '')

    const tDismiss = clock.now()
    sign.dismiss(redA)
    expect(sign.state()).toBeNull()
    expect(clock.activeDeadlines(), `${mode}: 390 ms remaining grace, never 9,890 ms`).toEqual([
      tDismiss + (SYNC_SIGN_DELAY_MS - 110),
    ])

    await clock.advance(SYNC_SIGN_DELAY_MS - 110 - 1)
    expect(sign.state()).toBeNull()
    await clock.advance(1)
    expectView(sign.state(), 'checking', SYNC_SIGN_TEXT.checking, '')

    // B settles at +210 ms after appearing (710 ms total wait) -> ending preserved
    await clock.advance(210)
    if (mode === 'pending-write') sign.onApplied(nextReceipt(false), true)
    else sign.onApplied(rB, true)
    expectView(sign.state(), 'checked', 'Synced in <1s', '')
    await clock.advance(SYNC_SIGN_CHECKED_MS)
    expect(sign.state()).toBeNull()
    expect(clock.activeCount()).toBe(0)
    expect(history.map(s => (s ? `${s.kind}:${s.text}${s.elapsed}` : null))).toEqual([
      null,
      `failed:${SYNC_FAILURE_TEXT.save}`,
      null,
      `checking:${SYNC_SIGN_TEXT.checking}`,
      'checked:Synced in <1s',
      null,
    ])
  })
}

test('round 72 blocking 1 (hidden task + applied B): hide while red A is up -> start counted task + receive and apply B while hidden -> return and dismiss A keeps 500 ms delay', async () => {
  const clock = createClock()
  const work = createSyncWorkTracker()
  const history: Array<SyncSignState | null> = []
  let receipt: Receipt = { n: 0, current: false }
  const sign = createSyncSign({
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    online: true,
    context: LIVE,
    work,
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

  work.reportFailure(SYNC_FAILURE_TEXT.save, work.generation())
  const redA = sign.state()!
  expectView(redA, 'failed', SYNC_FAILURE_TEXT.save, '')
  history.length = 0

  // Hide while A is up, start a counted task, receive and fully apply B while hidden, leave task running
  sign.setContext({ ...LIVE, visible: false })
  const endTask = work.begin()
  const rB = nextReceipt(false)
  sign.onApplied(rB, true)
  await clock.advance(2_000)
  expect(clock.activeCount()).toBe(0)

  // Return -> red A still wins; dismiss A -> 500 ms delay (matching 500 ms without A), never 10 s
  sign.setContext(LIVE)
  expectView(sign.state(), 'failed', SYNC_FAILURE_TEXT.save, '')
  const tDismiss = clock.now()
  sign.dismiss(redA)
  expect(sign.state()).toBeNull()
  expect(clock.activeDeadlines(), '500 ms return delay for hidden applied B + running task, never 10 s').toEqual([
    tDismiss + SYNC_SIGN_DELAY_MS,
  ])

  await clock.advance(SYNC_SIGN_DELAY_MS - 1)
  expect(sign.state()).toBeNull()
  await clock.advance(1)
  expectView(sign.state(), 'checking', SYNC_SIGN_TEXT.checking, '')

  endTask()
  expectView(sign.state(), 'checked', 'Synced in <1s', '')
  await clock.advance(SYNC_SIGN_CHECKED_MS)
  expect(sign.state()).toBeNull()
  expect(clock.activeCount()).toBe(0)
  expect(history.map(s => (s ? `${s.kind}:${s.text}${s.elapsed}` : null))).toEqual([
    null,
    `failed:${SYNC_FAILURE_TEXT.save}`,
    null,
    `checking:${SYNC_SIGN_TEXT.checking}`,
    'checked:Synced in <1s',
    null,
  ])
})

test('round 72 control: completion under red clears independent check so dismiss reveals silence', async () => {
  const clock = createClock()
  const work = createSyncWorkTracker()
  const history: Array<SyncSignState | null> = []
  let receipt: Receipt = { n: 0, current: false }
  const sign = createSyncSign({
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    online: true,
    context: LIVE,
    work,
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

  work.reportFailure(SYNC_FAILURE_TEXT.save, work.generation())
  const redA = sign.state()!
  const rB = nextReceipt(false)
  await clock.advance(4_000)
  sign.onApplied(rB, true)
  expectView(sign.state(), 'failed', SYNC_FAILURE_TEXT.save, '')

  sign.setContext({ ...LIVE, visible: false })
  await clock.advance(2_000)
  sign.setContext(LIVE)
  history.length = 0

  sign.dismiss(redA)
  expect(sign.state()).toBeNull()
  await clock.advance(12_000)
  expect(sign.state()).toBeNull()
  expect(clock.activeCount()).toBe(0)
  expect(history).toEqual([null])
})

test('round 72 control: work draining from A does not let a receipt start an independent 500 ms wait', async () => {
  const clock = createClock()
  const work = createSyncWorkTracker()
  const history: Array<SyncSignState | null> = []
  let receipt: Receipt = { n: 0, current: false }
  const sign = createSyncSign({
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    online: true,
    context: LIVE,
    work,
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

  const endDrain = work.begin()
  work.reportFailure(SYNC_FAILURE_TEXT.save, work.generation())
  const redA = sign.state()!
  expectView(redA, 'failed', SYNC_FAILURE_TEXT.save, '')

  // Receipt arriving while A's drain work is still active stays in A's failed check
  const rDrain = nextReceipt(false)
  await clock.advance(1_000)
  sign.setContext({ ...LIVE, visible: false })
  await clock.advance(2_000)
  sign.setContext(LIVE)
  history.length = 0

  sign.dismiss(redA)
  expect(sign.state()).toBeNull()
  await clock.advance(2_000)
  expect(sign.state(), 'drain receipt of A must not surface a 500 ms wait after dismiss').toBeNull()
  sign.onApplied(rDrain, true)
  endDrain()
  expect(sign.state()).toBeNull()
  expect(clock.activeCount()).toBe(0)
  expect(history).toEqual([null])
})

test('round 72 control: counted task alone under red A (no receipt) stays silent after return and dismiss', async () => {
  const clock = createClock()
  const work = createSyncWorkTracker()
  const history: Array<SyncSignState | null> = []
  let receipt: Receipt = { n: 0, current: false }
  const sign = createSyncSign({
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    online: true,
    context: LIVE,
    work,
    onChange: s => history.push(s),
  })
  const r0 = (receipt = receiveSnapshot(receipt, false))
  sign.onReceipt(r0)
  sign.onConfirmed()
  sign.onApplied(r0, true)

  work.reportFailure(SYNC_FAILURE_TEXT.save, work.generation())
  const redA = sign.state()!

  sign.setContext({ ...LIVE, visible: false })
  const endTask = work.begin()
  await clock.advance(2_000)
  sign.setContext(LIVE)
  expectView(sign.state(), 'failed', SYNC_FAILURE_TEXT.save, '')
  history.length = 0

  sign.dismiss(redA)
  await clock.advance(12_000)
  expect(sign.state(), 'task alone under red A stays silent past 12 s after return and dismiss').toBeNull()
  expect(clock.activeCount()).toBe(0)
  endTask()
  expect(sign.state()).toBeNull()
  expect(history).toEqual([null])
})

test('round 72 control: 4 s unapplied receipt B under red A with NO return stays quiet for remaining 6 s after dismiss', async () => {
  const clock = createClock()
  const work = createSyncWorkTracker()
  const history: Array<SyncSignState | null> = []
  let receipt: Receipt = { n: 0, current: false }
  const sign = createSyncSign({
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    online: true,
    context: LIVE,
    work,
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

  work.reportFailure(SYNC_FAILURE_TEXT.save, work.generation())
  const redA = sign.state()!
  const rB = nextReceipt(false)
  await clock.advance(4_000)
  history.length = 0

  const tDismiss = clock.now()
  sign.dismiss(redA)
  expect(sign.state()).toBeNull()
  expect(clock.activeDeadlines()).toEqual([tDismiss + (ORDINARY_MS - 4_000)])
  await clock.advance(ORDINARY_MS - 4_000 - 1)
  expect(sign.state()).toBeNull()
  await clock.advance(1)
  expectView(sign.state(), 'unconfirmed', SYNC_SIGN_TEXT.unconfirmed, ' 10s')
  sign.onApplied(rB, true)
  expectView(sign.state(), 'checked', 'Synced in 10s', '')
  await clock.advance(SYNC_SIGN_CHECKED_MS)
  expect(sign.state()).toBeNull()
  expect(history.map(s => (s ? `${s.kind}:${s.text}${s.elapsed}` : null))).toEqual([
    null,
    `unconfirmed:${SYNC_SIGN_TEXT.unconfirmed} 10s`,
    'checked:Synced in 10s',
    null,
  ])
})

test('round 72 control: real new wake under red A keeps 500 ms early rule after dismiss', async () => {
  const clock = createClock()
  const work = createSyncWorkTracker()
  const history: Array<SyncSignState | null> = []
  let receipt: Receipt = { n: 0, current: false }
  const sign = createSyncSign({
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    online: true,
    context: LIVE,
    work,
    onChange: s => history.push(s),
  })
  const r0 = (receipt = receiveSnapshot(receipt, false))
  sign.onReceipt(r0)
  sign.onConfirmed()
  sign.onApplied(r0, true)

  work.reportFailure(SYNC_FAILURE_TEXT.save, work.generation())
  const redA = sign.state()!

  const w = deferred()
  sign.onWakeStart(w.promise)
  await clock.advance(110)
  history.length = 0

  const tDismiss = clock.now()
  sign.dismiss(redA)
  expect(sign.state()).toBeNull()
  expect(clock.activeDeadlines()).toEqual([tDismiss + (SYNC_SIGN_DELAY_MS - 110)])
  await clock.advance(SYNC_SIGN_DELAY_MS - 110)
  expectView(sign.state(), 'checking', SYNC_SIGN_TEXT.checking, '')
  w.resolve()
  await clock.flushMicrotasks()
  sign.onSnapshotsInSync()
  expectView(sign.state(), 'checked', 'Synced in <1s', '')
  await clock.advance(SYNC_SIGN_CHECKED_MS)
  expect(sign.state()).toBeNull()
  expect(history.map(s => (s ? `${s.kind}:${s.text}${s.elapsed}` : null))).toEqual([
    null,
    `checking:${SYNC_SIGN_TEXT.checking}`,
    'checked:Synced in <1s',
    null,
  ])
})

test('long-wait diagnostic hook: fires once at >= 60 s shown Waiting, stays single across replacement read and hide/return, resets on clearWait, handles late tick, excludes dismissed/rejected/red/suppressed, captures every sign flag, and keeps behavior identical', async () => {
  // 1. Single emission at 60 s (zero at 59,999 ms), single across replacement read + hide/return, reset on clearWait
  {
    const clock = createClock()
    const work = createSyncWorkTracker()
    const snaps: SyncSignLongWait[] = []
    const historyWith: Array<SyncSignState | null> = []
    const historyWithout: Array<SyncSignState | null> = []
    let blocked = true
    let rWith: Receipt = { n: 0, current: false }
    let rWithout: Receipt = { n: 0, current: false }

    const sign = createSyncSign({
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      online: true,
      context: LIVE,
      hasPendingWork: () => blocked,
      work,
      onChange: s => historyWith.push(s),
      onLongWait: snap => snaps.push(snap),
    })
    const clockCtrl = createClock()
    const workCtrl = createSyncWorkTracker()
    const signCtrl = createSyncSign({
      now: clockCtrl.now,
      setTimer: clockCtrl.setTimer,
      clearTimer: clockCtrl.clearTimer,
      online: true,
      context: LIVE,
      hasPendingWork: () => blocked,
      work: workCtrl,
      onChange: s => historyWithout.push(s),
    })

    rWith = receiveSnapshot(rWith, false)
    sign.onReceipt(rWith)
    sign.onConfirmed()
    sign.onApplied(rWith, true)
    rWithout = receiveSnapshot(rWithout, false)
    signCtrl.onReceipt(rWithout)
    signCtrl.onConfirmed()
    signCtrl.onApplied(rWithout, true)
    historyWith.length = 0
    historyWithout.length = 0

    const w1 = deferred()
    const w1Ctrl = deferred()
    sign.onWakeStart(w1.promise)
    signCtrl.onWakeStart(w1Ctrl.promise)
    w1.resolve()
    w1Ctrl.resolve()
    await clock.flushMicrotasks()
    await clockCtrl.flushMicrotasks()
    sign.onSnapshotsInSync()
    signCtrl.onSnapshotsInSync()

    await clock.advance(SYNC_SIGN_LONG_WAIT_MS - 1)
    await clockCtrl.advance(SYNC_SIGN_LONG_WAIT_MS - 1)
    expect(snaps, 'zero long-wait snapshots at 59,999 ms').toEqual([])

    await clock.advance(1)
    await clockCtrl.advance(1)
    expect(snaps, 'exactly one snapshot at 60,000 ms').toEqual([
      {
        ageMs: 60_000,
        confirmed: true,
        current: true,
        latestConfirmed: true,
        inCache: false,
        doubt: false,
        wakePhase: 'idle',
        endingDue: true,
        workBlocked: true,
      },
    ])
    expect(clock.activeDeadlines()).toEqual(clockCtrl.activeDeadlines())

    // Replacement wake changes episode while keeping age -> MUST NOT emit a second diagnostic
    await clock.advance(10_000)
    await clockCtrl.advance(10_000)
    const w2 = deferred()
    const w2Ctrl = deferred()
    sign.onWakeStart(w2.promise)
    signCtrl.onWakeStart(w2Ctrl.promise)
    w2.resolve()
    w2Ctrl.resolve()
    await clock.flushMicrotasks()
    await clockCtrl.flushMicrotasks()
    sign.onSnapshotsInSync()
    signCtrl.onSnapshotsInSync()
    await clock.advance(60_000)
    await clockCtrl.advance(60_000)
    expect(snaps, 'replacement wake keeps single snapshot').toHaveLength(1)

    // Hide and return while keeping age -> MUST NOT emit a second diagnostic
    sign.setContext({ eligible: true, visible: false, suppressed: false })
    signCtrl.setContext({ eligible: true, visible: false, suppressed: false })
    await clock.advance(30_000)
    await clockCtrl.advance(30_000)
    sign.setContext(LIVE)
    signCtrl.setContext(LIVE)
    await clock.advance(60_000)
    await clockCtrl.advance(60_000)
    expect(snaps, 'hide/return keeps single snapshot').toHaveLength(1)

    // Conclude -> clearWait resets latch so a later independent wait emits again
    blocked = false
    work.notifyChange()
    workCtrl.notifyChange()
    expectView(sign.state(), 'checked', 'Synced in 3m', '')
    await clock.advance(SYNC_SIGN_CHECKED_MS)
    await clockCtrl.advance(SYNC_SIGN_CHECKED_MS)
    expect(historyWith, 'diagnostic hook causes zero state-history difference').toEqual(historyWithout)

    // Second independent wait after clearWait emits a fresh snapshot
    blocked = true
    const w3 = deferred()
    sign.onWakeStart(w3.promise)
    await clock.advance(SYNC_SIGN_LONG_WAIT_MS)
    expect(snaps).toHaveLength(2)
    expect(snaps[1]).toEqual({
      ageMs: 60_000,
      confirmed: true,
      current: true,
      latestConfirmed: true,
      inCache: false,
      doubt: true,
      wakePhase: 'pending',
      endingDue: true,
      workBlocked: false,
    })

    // Displayed Offline -> reconnect calls clearWait -> resets latch for post-offline wait
    sign.setOnline(false)
    expectView(sign.state(), 'offline', SYNC_SIGN_TEXT.offline, '')
    sign.setOnline(true)
    await clock.advance(SYNC_SIGN_LONG_WAIT_MS)
    expect(snaps).toHaveLength(3)
    expect(snaps[2].ageMs).toBe(60_000)
  }

  // 2. Late tick: jumps straight past 60 s (e.g. 73,450 ms) without firing intermediate 60 s timer -> fires once with real age
  {
    let now = 1_000
    const pending: Array<() => void> = []
    const snaps: SyncSignLongWait[] = []
    const sign = createSyncSign({
      now: () => now,
      setTimer: fn => {
        pending.length = 0
        pending.push(fn)
        return 1
      },
      clearTimer: () => {
        pending.length = 0
      },
      online: true,
      context: LIVE,
      onLongWait: snap => snaps.push(snap),
    })
    const r0 = receiveSnapshot({ n: 0, current: false }, false)
    sign.onReceipt(r0)
    sign.onConfirmed()
    sign.onApplied(r0, true)

    const w = deferred()
    sign.onWakeStart(w.promise)
    now += 73_450
    pending.shift()?.()
    expect(snaps).toHaveLength(1)
    expect(snaps[0].ageMs).toBe(73_450)
    now += 60_000
    pending.shift()?.()
    expect(snaps, 'subsequent tick after late tick does not re-emit').toHaveLength(1)
  }

  // 3. Exclusions: dismissed before 60 s, suppressed/hidden at 60 s, orange rejected at 60 s, and persistent red
  {
    const clock = createClock()
    const work = createSyncWorkTracker()
    const snaps: SyncSignLongWait[] = []
    const sign = createSyncSign({
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      online: true,
      context: LIVE,
      work,
      onLongWait: snap => snaps.push(snap),
    })
    const r0 = receiveSnapshot({ n: 0, current: false }, false)
    sign.onReceipt(r0)
    sign.onConfirmed()
    sign.onApplied(r0, true)

    // Dismissed wait before 60 s never emits
    const wDismiss = deferred()
    sign.onWakeStart(wDismiss.promise)
    await clock.advance(10_000)
    sign.dismiss(sign.state()!)
    await clock.advance(60_000)
    expect(snaps, 'dismissed wait never emits').toEqual([])

    // Rejected orange wait past 60 s does NOT emit while orange; fresh wake carrying >= 60 s DOES emit once
    const wRej = deferred()
    sign.onWakeStart(wRej.promise)
    await clock.advance(5_000)
    wRej.reject({ code: 'unavailable' })
    await clock.flushMicrotasks()
    await clock.advance(60_000)
    expect(sign.state()?.rejected).toBe(true)
    expect(snaps, 'orange Sync check unsuccessful never emits Waiting diagnostic').toEqual([])

    const wFresh = deferred()
    sign.onWakeStart(wFresh.promise)
    expect(sign.state()?.rejected).toBe(false)
    expect(sign.state()?.text).toBe(SYNC_SIGN_TEXT.unconfirmed)
    expect(snaps, 'fresh wake showing Waiting with carried >= 60 s emits once').toHaveLength(1)
    expect(snaps[0].ageMs).toBe(65_000)

    // Resolve and check suppressed exclusion until displayable
    wFresh.resolve()
    await clock.flushMicrotasks()
    sign.onSnapshotsInSync()
    await clock.advance(SYNC_SIGN_CHECKED_MS)

    const wSup = deferred()
    sign.onWakeStart(wSup.promise)
    await clock.advance(59_000)
    sign.setContext({ eligible: true, visible: true, suppressed: true })
    await clock.advance(20_000)
    expect(snaps, 'suppressed wait never emits').toHaveLength(1)
    sign.setContext(LIVE)
    await clock.advance(1_000)
    expect(snaps, 'resumed wait emits once foreground age hits 60 s').toHaveLength(2)
    expect(snaps[1].ageMs).toBe(60_000)

    // Persistent red with independent >= 60 s check does not emit under red, then emits on dismiss
    work.reportFailure(SYNC_FAILURE_TEXT.save, work.generation())
    const red = sign.state()!
    expect(red.kind).toBe('failed')
    const wUnderRed = deferred()
    sign.onWakeStart(wUnderRed.promise)
    await clock.advance(65_000)
    expect(snaps, 'never emits while red failure is displayed').toHaveLength(2)
    sign.dismiss(red)
    expect(snaps, 'emits once Waiting actually appears after red dismissal').toHaveLength(3)
    expect(snaps[2].ageMs).toBe(65_000)
  }

  // 4. Remaining sign-flag values: unconfirmed cached launch (cf=0 cu=0 lc=0 ca=1), awaiting_sync (wp=awaiting_sync)
  {
    const clock = createClock()
    const snaps: SyncSignLongWait[] = []
    const sign = createSyncSign({
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      online: true,
      context: LIVE,
      onLongWait: snap => snaps.push(snap),
    })
    const rCache = receiveSnapshot({ n: 0, current: false }, true)
    sign.onReceipt(rCache)
    await clock.advance(SYNC_SIGN_LONG_WAIT_MS)
    expect(snaps).toEqual([
      {
        ageMs: 60_000,
        confirmed: false,
        current: false,
        latestConfirmed: false,
        inCache: true,
        doubt: false,
        wakePhase: 'idle',
        endingDue: true,
        workBlocked: false,
      },
    ])

    // Confirm and verify awaiting_sync phase
    const rServer = receiveSnapshot(rCache, false)
    sign.onReceipt(rServer)
    sign.onConfirmed()
    sign.onApplied(rServer, true)
    await clock.advance(SYNC_SIGN_CHECKED_MS)

    const wAwait = deferred()
    sign.onWakeStart(wAwait.promise)
    wAwait.resolve()
    await clock.flushMicrotasks()
    await clock.advance(SYNC_SIGN_LONG_WAIT_MS)
    expect(snaps).toHaveLength(2)
    expect(snaps[1]).toEqual({
      ageMs: 60_000,
      confirmed: true,
      current: true,
      latestConfirmed: true,
      inCache: false,
      doubt: true,
      wakePhase: 'awaiting_sync',
      endingDue: true,
      workBlocked: false,
    })
  }
})
