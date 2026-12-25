import { expect, test } from '@playwright/test'
import { receiveSnapshot, type Receipt } from '../../src/live_signal.js'
import {
  SYNC_SIGN_DELAY_MS,
  SYNC_SIGN_TEXT,
  SYNC_SIGN_UNCONFIRMED_MS,
  createSyncSign,
  type SyncSignContext,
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
  return { now: () => time, setTimer, clearTimer, advance, flushMicrotasks, activeCount }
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

function makeSettled(online = true) {
  const clock = createClock()
  const history: (SyncSignState | null)[] = []
  const sign = createSyncSign({
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    online,
    context: LIVE,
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
    sign.onApplied(r)
    history.length = 0
  }
  return { clock, sign, history, nextReceipt }
}

test('fast saves and metadata acknowledgements do not flash the sign', async () => {
  const { clock, sign, history, nextReceipt } = makeSettled()

  const echo = nextReceipt(false)
  await clock.advance(40)
  sign.onApplied(echo)

  const ack = nextReceipt(false)
  await clock.advance(10)
  sign.onApplied(ack)

  await clock.advance(10_000)
  expect(sign.state()).toBeNull()
  expect(history).toEqual([])
  expect(clock.activeCount()).toBe(0)
})

test('sustained bursts arm once per episode, ignore superseded applications, and escalate at 3 s', async () => {
  const { clock, sign, history, nextReceipt } = makeSettled()

  const r1 = nextReceipt(false)
  await clock.advance(200)
  const r2 = nextReceipt(false) // supersedes r1 without resetting the 500 ms timer
  await clock.advance(100)
  sign.onApplied(r1) // stale application ignored
  await clock.advance(199)
  expect(sign.state()).toBeNull()

  await clock.advance(1) // 500 ms since r1
  expect(sign.state()).toEqual({ kind: 'checking', text: SYNC_SIGN_TEXT.checking })

  const r3 = nextReceipt(false)
  sign.onApplied(r2) // stale application ignored
  await clock.advance(2_499)
  expect(sign.state()?.kind).toBe('checking')

  await clock.advance(1) // 3_000 ms since r1
  expect(sign.state()).toEqual({ kind: 'unconfirmed', text: SYNC_SIGN_TEXT.unconfirmed })

  sign.onApplied(r3) // latest application clears promptly
  expect(sign.state()).toBeNull()
  expect(history.map(s => s?.text ?? null)).toEqual([SYNC_SIGN_TEXT.checking, SYNC_SIGN_TEXT.unconfirmed, null])
  expect(clock.activeCount()).toBe(0)
})

test('wake quiet success clears after answer + onSnapshotsInSync without any new items receipt', async () => {
  const { clock, sign, history } = makeSettled()

  // Fast quiet wake: clears before 500 ms without flashing
  const fast = deferred()
  sign.onWakeStart(fast.promise)
  await clock.advance(100)
  fast.resolve()
  await clock.flushMicrotasks()
  sign.onSnapshotsInSync()
  await clock.advance(5_000)
  expect(sign.state()).toBeNull()
  expect(history).toEqual([])

  // Answer alone (before onSnapshotsInSync) must NOT clear: pins shortcut 2
  const slow = deferred()
  sign.onWakeStart(slow.promise)
  await clock.advance(100)
  slow.resolve()
  await clock.flushMicrotasks()
  await clock.advance(SYNC_SIGN_DELAY_MS - 100)
  expect(sign.state()).toEqual({ kind: 'checking', text: SYNC_SIGN_TEXT.checking })

  // Next in-sync callback clears promptly with both flags true and zero new items receipt
  sign.onSnapshotsInSync()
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
  expect(sign.state()).toEqual({ kind: 'checking', text: SYNC_SIGN_TEXT.checking })

  // Local write overlay + ack while Listen is silently cut must NOT clear the sign
  const localOverlay = nextReceipt(false)
  sign.onApplied(localOverlay)
  const localAck = nextReceipt(false)
  sign.onApplied(localAck)
  expect(sign.state()).toEqual({ kind: 'checking', text: SYNC_SIGN_TEXT.checking })

  await clock.advance(SYNC_SIGN_UNCONFIRMED_MS - SYNC_SIGN_DELAY_MS)
  expect(sign.state()).toEqual({ kind: 'unconfirmed', text: SYNC_SIGN_TEXT.unconfirmed })

  // Another successful local write still keeps the warning up
  const local2 = nextReceipt(false)
  sign.onApplied(local2)
  expect(sign.state()).toEqual({ kind: 'unconfirmed', text: SYNC_SIGN_TEXT.unconfirmed })
})

test('wake answer arriving before items receipt/application stays visible until in-sync AND latest receipt seals (pins shortcut 2)', async () => {
  const { clock, sign, nextReceipt } = makeSettled()

  const wake = deferred()
  sign.onWakeStart(wake.promise)
  await clock.advance(600)
  expect(sign.state()).toEqual({ kind: 'checking', text: SYNC_SIGN_TEXT.checking })

  // Raw answer arrives BEFORE the items listener callback (while _server_current is still old true)
  wake.resolve()
  await clock.flushMicrotasks()
  expect(sign.state()).toEqual({ kind: 'checking', text: SYNC_SIGN_TEXT.checking })

  // Items listener receives remote edit (drops _server_current) then batch in-sync fires
  const remote = nextReceipt(false)
  sign.onSnapshotsInSync()
  expect(sign.state()).toEqual({ kind: 'checking', text: SYNC_SIGN_TEXT.checking })

  // A superseding receipt arrives before `remote` seals
  const newer = nextReceipt(false)
  sign.onApplied(remote) // superseded
  expect(sign.state()).toEqual({ kind: 'checking', text: SYNC_SIGN_TEXT.checking })

  sign.onApplied(newer) // latest seals -> clears promptly
  expect(sign.state()).toBeNull()
})

test('wake rejection shows Updates unconfirmed immediately and clears on cache-to-server recovery or fresh wake', async () => {
  const { clock, sign, nextReceipt } = makeSettled()

  const fail1 = deferred()
  sign.onWakeStart(fail1.promise)
  await clock.advance(100)
  fail1.reject(Object.assign(new Error('unavailable'), { code: 'unavailable' }))
  await clock.flushMicrotasks()
  expect(sign.state()).toEqual({ kind: 'unconfirmed', text: SYNC_SIGN_TEXT.unconfirmed })

  // Local write without cache transition does not clear
  const local = nextReceipt(false)
  sign.onApplied(local)
  expect(sign.state()).toEqual({ kind: 'unconfirmed', text: SYNC_SIGN_TEXT.unconfirmed })

  // Cache-to-server recovery clears
  nextReceipt(true)
  const recovered = nextReceipt(false)
  sign.onApplied(recovered)
  expect(sign.state()).toBeNull()

  // Second rejection cleared by a fresh wake check
  const fail2 = deferred()
  sign.onWakeStart(fail2.promise)
  fail2.reject(new Error('network'))
  await clock.flushMicrotasks()
  expect(sign.state()).toEqual({ kind: 'unconfirmed', text: SYNC_SIGN_TEXT.unconfirmed })

  const fresh = deferred()
  sign.onWakeStart(fresh.promise)
  expect(sign.state()).toEqual({ kind: 'checking', text: SYNC_SIGN_TEXT.checking })
  fresh.resolve()
  await clock.flushMicrotasks()
  sign.onSnapshotsInSync()
  expect(sign.state()).toBeNull()
})

test('late success after 3 s escalation clears only after in-sync and application of received changes', async () => {
  const { clock, sign, nextReceipt } = makeSettled()

  const late = deferred()
  sign.onWakeStart(late.promise)
  await clock.advance(SYNC_SIGN_UNCONFIRMED_MS)
  expect(sign.state()).toEqual({ kind: 'unconfirmed', text: SYNC_SIGN_TEXT.unconfirmed })

  await clock.advance(2_000)
  late.resolve()
  await clock.flushMicrotasks()
  expect(sign.state()).toEqual({ kind: 'unconfirmed', text: SYNC_SIGN_TEXT.unconfirmed })

  const remote = nextReceipt(false)
  sign.onSnapshotsInSync()
  expect(sign.state()).toEqual({ kind: 'unconfirmed', text: SYNC_SIGN_TEXT.unconfirmed })

  sign.onApplied(remote)
  expect(sign.state()).toBeNull()
})

test('a second wake invalidates the first attempt, and a short re-hide preserves unresolved doubt', async () => {
  const { clock, sign } = makeSettled()

  // Replaceable attempt while visible
  const wake1 = deferred()
  sign.onWakeStart(wake1.promise)
  await clock.advance(600)
  expect(sign.state()).toEqual({ kind: 'checking', text: SYNC_SIGN_TEXT.checking })

  const wake2 = deferred()
  sign.onWakeStart(wake2.promise)
  expect(sign.state()).toEqual({ kind: 'checking', text: SYNC_SIGN_TEXT.checking })

  // Old attempt answering or rejecting must be ignored
  wake1.resolve()
  await clock.flushMicrotasks()
  sign.onSnapshotsInSync()
  expect(sign.state()).toEqual({ kind: 'checking', text: SYNC_SIGN_TEXT.checking })

  wake2.resolve()
  await clock.flushMicrotasks()
  sign.onSnapshotsInSync()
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

  // Return after a short hide (no new wake read): doubt was NOT erased
  await clock.advance(1_000)
  sign.setContext(LIVE)
  expect(sign.state()).toEqual({ kind: 'unconfirmed', text: SYNC_SIGN_TEXT.unconfirmed })

  // A subsequent healthy wake after hiding clears without flashing if fast
  sign.setContext({ ...LIVE, visible: false })
  const wake4 = deferred()
  sign.onWakeStart(wake4.promise)
  sign.setContext(LIVE)
  expect(sign.state()).toBeNull()
  wake4.resolve()
  await clock.flushMicrotasks()
  sign.onSnapshotsInSync()
  expect(sign.state()).toBeNull()
})

test('offline then online with old true stays marked across local writes and elapsed time until cache-to-server recovery or fresh wake', async () => {
  const { clock, sign, history, nextReceipt } = makeSettled()

  sign.setOnline(false)
  expect(sign.state()).toEqual({ kind: 'offline', text: SYNC_SIGN_TEXT.offline })

  // Returning online with old `_server_current === true` must NOT drop to silence
  await clock.advance(5_000)
  sign.setOnline(true)
  expect(sign.state()).toEqual({ kind: 'checking', text: SYNC_SIGN_TEXT.checking })

  // Local write does not prove recovery
  const local = nextReceipt(false)
  sign.onApplied(local)
  expect(sign.state()).toEqual({ kind: 'checking', text: SYNC_SIGN_TEXT.checking })

  // Escalates at 3 s after coming online and stays marked indefinitely for a quiet window
  await clock.advance(SYNC_SIGN_UNCONFIRMED_MS)
  expect(sign.state()).toEqual({ kind: 'unconfirmed', text: SYNC_SIGN_TEXT.unconfirmed })
  await clock.advance(60_000)
  expect(sign.state()).toEqual({ kind: 'unconfirmed', text: SYNC_SIGN_TEXT.unconfirmed })
  expect(history.map(s => s?.text ?? null)).toEqual([
    SYNC_SIGN_TEXT.offline,
    SYNC_SIGN_TEXT.checking,
    SYNC_SIGN_TEXT.unconfirmed,
  ])

  // Fresh wake check clears it
  const wake = deferred()
  sign.onWakeStart(wake.promise)
  wake.resolve()
  await clock.flushMicrotasks()
  sign.onSnapshotsInSync()
  expect(sign.state()).toBeNull()

  // Offline -> cache receipt -> online -> server receipt applied: cache-to-server recovery clears
  sign.setOnline(false)
  expect(sign.state()).toEqual({ kind: 'offline', text: SYNC_SIGN_TEXT.offline })
  nextReceipt(true)
  sign.setOnline(true)
  expect(sign.state()).toEqual({ kind: 'checking', text: SYNC_SIGN_TEXT.checking })
  const server = nextReceipt(false)
  sign.onApplied(server)
  expect(sign.state()).toBeNull()

  // In-flight server receipt started BEFORE offline cannot clear doubt after online
  const preLoss = nextReceipt(false)
  sign.setOnline(false)
  sign.setOnline(true)
  sign.onApplied(preLoss)
  expect(sign.state()).toEqual({ kind: 'checking', text: SYNC_SIGN_TEXT.checking })

  // Offline invalidates an active wake read so its late answer + in-sync cannot clear after online
  const staleWake = deferred()
  sign.onWakeStart(staleWake.promise)
  sign.setOnline(false)
  sign.setOnline(true)
  staleWake.resolve()
  await clock.flushMicrotasks()
  sign.onSnapshotsInSync()
  expect(sign.state()).toEqual({ kind: 'checking', text: SYNC_SIGN_TEXT.checking })

  // Already in cache before offline -> online -> server applied clears as cache-to-server recovery
  nextReceipt(true)
  sign.setOnline(false)
  sign.setOnline(true)
  const recovered2 = nextReceipt(false)
  sign.onApplied(recovered2)
  expect(sign.state()).toBeNull()
})

test('launch: offline cached startup shows offline immediately after loader leaves; online cached startup respects delay', async () => {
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
  expect(sign1.state()).toBeNull() // suppressed while loader visible
  sign1.setContext(LIVE) // loader leaves
  expect(sign1.state()).toEqual({ kind: 'offline', text: SYNC_SIGN_TEXT.offline })

  // Online cached startup while server is unreachable
  const clock2 = createClock()
  const sign2 = createSyncSign({
    now: clock2.now,
    setTimer: clock2.setTimer,
    clearTimer: clock2.clearTimer,
    online: true,
    context: { eligible: true, visible: true, suppressed: true },
  })
  sign2.onReceipt({ n: 1, current: false })
  await clock2.advance(200)
  sign2.setContext(LIVE) // loader leaves after 200 ms
  expect(sign2.state()).toBeNull()
  await clock2.advance(300) // 500 ms since cached receipt
  expect(sign2.state()).toEqual({ kind: 'checking', text: SYNC_SIGN_TEXT.checking })
  await clock2.advance(2_500) // 3_000 ms since cached receipt
  expect(sign2.state()).toEqual({ kind: 'unconfirmed', text: SYNC_SIGN_TEXT.unconfirmed })

  // Server catches up and confirms
  const r2: Receipt = { n: 2, current: true }
  sign2.onReceipt(r2)
  sign2.onConfirmed()
  sign2.onApplied(r2)
  expect(sign2.state()).toBeNull()

  // Slow cached init (> 500 ms before loader leaves) marks the notebook immediately on first usable display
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
  expect(sign3.state()).toEqual({ kind: 'checking', text: SYNC_SIGN_TEXT.checking })

  // Fast online launch confirmed before loader leaves never shows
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
  sign4.onApplied(r4)
  sign4.setContext(LIVE)
  await clock4.advance(5_000)
  expect(sign4.state()).toBeNull()
  expect(history4).toEqual([])
})

test('recovery takes precedence, ineligible modes stay silent, uncovered stop shows Sync stopped, and teardown stops callbacks', async () => {
  // Ineligible mode (anonymous / fixed / admin)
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

  // Recovery wins over checking, offline, unconfirmed, and stop, and invalidates wake callbacks
  const { clock, sign } = makeSettled()
  const wake = deferred()
  sign.onWakeStart(wake.promise)
  await clock.advance(600)
  expect(sign.state()).toEqual({ kind: 'checking', text: SYNC_SIGN_TEXT.checking })

  sign.onRecovery()
  sign.setContext({ ...LIVE, suppressed: true })
  expect(sign.state()).toBeNull()
  expect(clock.activeCount()).toBe(0)

  // Uncovered terminal stop shows Sync stopped and ignores later sync/connectivity/wake updates
  const { sign: stopSign, nextReceipt: stopReceipt } = makeSettled()
  stopSign.onStop()
  expect(stopSign.state()).toEqual({ kind: 'stopped', text: SYNC_SIGN_TEXT.stopped })
  stopSign.setOnline(false)
  expect(stopSign.state()).toEqual({ kind: 'stopped', text: SYNC_SIGN_TEXT.stopped })
  stopSign.setOnline(true)
  const afterStop = stopReceipt(false)
  stopSign.onApplied(afterStop)
  stopSign.onConfirmed()
  expect(stopSign.state()).toEqual({ kind: 'stopped', text: SYNC_SIGN_TEXT.stopped })
  stopSign.setContext({ ...LIVE, suppressed: true })
  expect(stopSign.state()).toBeNull()

  // Account change and teardown invalidate pending wake callbacks and clear timers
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

test('regression: mid-wake cache recovery consumes its marker so a local echo cannot silence a re-hidden wake', async () => {
  const { clock, sign, nextReceipt } = makeSettled()

  sign.setContext({ ...LIVE, visible: false })
  nextReceipt(true) // cache snapshot while hidden
  await clock.advance(35_000)

  const wake = deferred()
  sign.onWakeStart(wake.promise)
  sign.setContext(LIVE)

  // Items listener recovers and applies non-cache receipt while wake read is still pending
  sign.onApplied(nextReceipt(false))

  // Short re-hide interrupts the wake; return without a new read and let stale answer + batch arrive
  sign.setContext({ ...LIVE, visible: false })
  await clock.advance(900)
  sign.setContext(LIVE)
  wake.resolve()
  await clock.flushMicrotasks()
  sign.onSnapshotsInSync()

  expect(sign.state()).toEqual({ kind: 'unconfirmed', text: SYNC_SIGN_TEXT.unconfirmed })

  // An ordinary local echo must NOT silence the interrupted wake
  sign.onApplied(nextReceipt(false))
  expect(sign.state()).toEqual({ kind: 'unconfirmed', text: SYNC_SIGN_TEXT.unconfirmed })

  // A genuinely new cache-to-server application clears it
  nextReceipt(true)
  sign.onApplied(nextReceipt(false))
  expect(sign.state()).toBeNull()
})

test('regression: mid-wake cache recovery consumes its marker so a local echo cannot silence a rejected wake', async () => {
  const { clock, sign, nextReceipt } = makeSettled()

  sign.setContext({ ...LIVE, visible: false })
  nextReceipt(true)
  await clock.advance(35_000)

  const wake = deferred()
  sign.onWakeStart(wake.promise)
  sign.setContext(LIVE)

  // Items listener recovers and applies non-cache receipt while wake read is still pending
  sign.onApplied(nextReceipt(false))

  // Pending wake read rejects
  wake.reject(Object.assign(new Error('unavailable'), { code: 'unavailable' }))
  await clock.flushMicrotasks()

  expect(sign.state()).toEqual({ kind: 'unconfirmed', text: SYNC_SIGN_TEXT.unconfirmed })

  // An ordinary local echo must NOT silence the rejected wake
  sign.onApplied(nextReceipt(false))
  expect(sign.state()).toEqual({ kind: 'unconfirmed', text: SYNC_SIGN_TEXT.unconfirmed })

  // A genuinely new cache-to-server application clears it
  nextReceipt(true)
  sign.onApplied(nextReceipt(false))
  expect(sign.state()).toBeNull()
})

test('regression: first load offline (or going offline before any receipt) clears cleanly on direct confirmed server first result', async () => {
  // Path A: starts offline before any receipt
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
  sign1.onApplied(r1)
  await clock1.advance(3_500)
  sign1.setContext(LIVE)
  expect(sign1.state()).toBeNull()

  // Path B: starts online, goes offline during loading before any receipt, then comes online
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
  sign2.onApplied(r2)
  await clock2.advance(3_500)
  sign2.setContext(LIVE)
  expect(sign2.state()).toBeNull()
})

test('regression: first load offline before any receipt clears cleanly when server confirmation arrives last', async () => {
  // Starts offline, comes online, first non-cache result applies BEFORE confirmation (exposed after 3 s)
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
  sign1.onApplied(r1)
  await clock1.advance(3_500)
  sign1.setContext(LIVE)
  expect(sign1.state()).toEqual({ kind: 'unconfirmed', text: SYNC_SIGN_TEXT.unconfirmed })
  sign1.onConfirmed()
  expect(sign1.state()).toBeNull()

  // Goes offline during loading before any receipt, applies then confirms before exposure after 3 s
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
  sign2.onApplied(r2)
  sign2.onConfirmed()
  await clock2.advance(3_500)
  sign2.setContext(LIVE)
  expect(sign2.state()).toBeNull()
})
