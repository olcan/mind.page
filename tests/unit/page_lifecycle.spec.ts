import { expect, test } from '@playwright/test'
import {
  createWakeNudgeRunner,
  formatWakeFollowupLog,
  formatWakeNudgeLog,
  restoreAction,
  resumeAction,
  ResumeSchedule,
  RESUME_PROBE_AFTER_MS,
  WAKE_NUDGE_AFTER_MS,
  WAKE_NUDGE_ALONE_TIMEOUT_MS,
  WAKE_NUDGE_COOLDOWN_MS,
  WAKE_NUDGE_FOLLOWUP_TIMEOUT_MS,
  WAKE_NUDGE_RESTART_MS,
  WAKE_NUDGE_RESTART,
  wakeNudgeAction,
  wakeNudgeAloneFromLocks,
  wakeNudgeHoldReason,
  wakeNudgePhoneApp,
  wakeNudgeTabLockCounts,
  type WakeNudgeAloneState,
  type WakeNudgeFacts,
  type WakeNudgeRestartFacts,
  type WakeNudgeSyncFacts,
} from '../../src/page_lifecycle.js'

// the page-cache restore (see src/page_lifecycle.ts): a persisted pageshow on a page whose
// Firestore client runs the persistent cache means the SDK's pagehide handler ran on that client
// (on iPhone WebKit and Safari 14-16 a restricted queue where every operation hangs; elsewhere a
// shutdown() that takes the tab out of the multi-tab protocol), and the app recovers by a reload
// — at once, or after asking when an edit is unsaved

test('an ordinary load (pageshow without persisted) does nothing, unsaved edit or not', () => {
  expect(restoreAction({ persisted: false, persistentCache: true, unsaved: false })).toBe('none')
  expect(restoreAction({ persisted: false, persistentCache: true, unsaved: true })).toBe('none')
})

test('a restore reloads at once when nothing is unsaved', () => {
  expect(restoreAction({ persisted: true, persistentCache: true, unsaved: false })).toBe('reload')
})

test('a restore asks first when an edit is unsaved: the reload would discard it', () => {
  expect(restoreAction({ persisted: true, persistentCache: true, unsaved: true })).toBe('prompt')
})

test('a restore of the memory-cache client (the shared origin) does nothing: no pagehide handler shut it down', () => {
  expect(restoreAction({ persisted: true, persistentCache: false, unsaved: false })).toBe('none')
  expect(restoreAction({ persisted: true, persistentCache: false, unsaved: true })).toBe('none')
})

// the resume probe (see src/page_lifecycle.ts): a page turning visible after a long hide reads
// its own instance record from the server with a deadline; the SCHEDULE (review 1 R4) keeps a
// qualifying check pending through every interruption until an attempt of it is accepted; a
// timeout recovers (reload, or ask when an edit is unsaved), an answer or an error leaves the
// page alone

const LONG = RESUME_PROBE_AFTER_MS // 30 minutes: the rows' hides are relative to it
const signedIn = { anonymous: false }

test('a long hide raises a check probed at once online; a short hide, an anonymous page or nothing pending raises none', () => {
  const s = new ResumeSchedule()
  expect(s.shown({ hiddenMs: LONG - 1, online: true, ...signedIn })).toBe(0)
  expect(s.shown({ hiddenMs: 0, online: true, ...signedIn })).toBe(0) // never hidden
  expect(s.shown({ hiddenMs: LONG, online: true, anonymous: true })).toBe(0)
  expect(s.pending, 'an anonymous page raises no check').toBe(0)
  expect(s.shown({ hiddenMs: LONG, online: true, ...signedIn })).toBe(LONG)
  const attempt = s.begin()
  expect(s.settled(attempt), 'the current attempt is accepted').toBe(true)
  expect(s.pending, 'the check is done').toBe(0)
  expect(s.shown({ hiddenMs: 1_000, online: true, ...signedIn }), 'nothing pending after it').toBe(0)
})

test('a resume offline defers the check to the online event, run only with the page visible', () => {
  const s = new ResumeSchedule()
  expect(s.shown({ hiddenMs: 3_600_000, online: false, ...signedIn })).toBe(0)
  expect(s.online({ visible: false, ...signedIn }), 'hidden again when the network returned').toBe(0)
  expect(s.online({ visible: true, anonymous: true })).toBe(0)
  expect(s.online({ visible: true, ...signedIn })).toBe(3_600_000)
  expect(s.settled(s.begin())).toBe(true)
  expect(s.online({ visible: true, ...signedIn }), 'done').toBe(0)
})

test('an attempt invalidated by a hide is stale, and the check runs afresh at the next show, its hide short or not', () => {
  const s = new ResumeSchedule()
  expect(s.shown({ hiddenMs: LONG + 30_000, online: true, ...signedIn })).toBe(LONG + 30_000)
  const first = s.begin()
  s.invalidate() // a one-second app switch during the probe
  expect(s.shown({ hiddenMs: 1_000, online: true, ...signedIn }), 'the pending check, not the short hide').toBe(LONG + 30_000)
  const second = s.begin()
  expect(s.settled(first), 'the old attempt is stale').toBe(false)
  expect(s.pending, 'and left the check pending').toBe(LONG + 30_000)
  expect(s.settled(second)).toBe(true)
  expect(s.pending).toBe(0)
})

test('an attempt invalidated by a connection drop is stale, and the online event runs the check afresh', () => {
  const s = new ResumeSchedule()
  expect(s.shown({ hiddenMs: LONG + 60_000, online: true, ...signedIn })).toBe(LONG + 60_000)
  const first = s.begin()
  s.invalidate() // offline before the answer
  expect(s.settled(first)).toBe(false)
  expect(s.online({ visible: true, ...signedIn }), 'the pending check').toBe(LONG + 60_000)
  expect(s.settled(s.begin())).toBe(true)
})

test('a deferred check interrupted before it starts survives the interruption', () => {
  const s = new ResumeSchedule()
  expect(s.shown({ hiddenMs: LONG + 45_000, online: false, ...signedIn }), 'deferred').toBe(0)
  s.invalidate() // hidden again before the network returned
  expect(s.shown({ hiddenMs: 2_000, online: true, ...signedIn }), 'the pending check at the next show').toBe(LONG + 45_000)
  expect(s.settled(s.begin())).toBe(true)
})

test('a later long hide replaces the pending check\'s length; a later short one keeps it', () => {
  const s = new ResumeSchedule()
  s.shown({ hiddenMs: LONG + 20_000, online: false, ...signedIn })
  expect(s.shown({ hiddenMs: LONG + 90_000, online: false, ...signedIn })).toBe(0)
  expect(s.pending).toBe(LONG + 90_000)
  s.shown({ hiddenMs: 500, online: false, ...signedIn })
  expect(s.pending).toBe(LONG + 90_000)
})

test('a timed-out probe reloads, or asks first when an edit is unsaved; an answer or an error changes nothing', () => {
  expect(resumeAction({ outcome: 'timeout', unsaved: false })).toBe('reload')
  expect(resumeAction({ outcome: 'timeout', unsaved: true })).toBe('prompt')
  for (const outcome of ['ok', 'error'] as const) {
    expect(resumeAction({ outcome, unsaved: false })).toBe('none')
    expect(resumeAction({ outcome, unsaved: true })).toBe('none')
  }
})

// the wake nudge (see src/page_lifecycle.ts): released behaviour runs the wake read and log line
// on every eligible device with NO restart (WAKE_NUDGE_RESTART = false); both triggers stay built
// and tested under the iPhone Home Screen app + alone + local guards; literal thresholds pin the
// settings and pure formatters pin every log line

test('wake nudge: short hide, offline, or anonymous does nothing; qualifying hide nudges or reads during cooldown', () => {
  expect([
    WAKE_NUDGE_AFTER_MS,
    WAKE_NUDGE_RESTART_MS,
    WAKE_NUDGE_COOLDOWN_MS,
    WAKE_NUDGE_ALONE_TIMEOUT_MS,
    WAKE_NUDGE_FOLLOWUP_TIMEOUT_MS,
    WAKE_NUDGE_RESTART,
  ]).toEqual([20_000, 3_000, 10_000, 1_000, 20_000, false])
  expect(wakeNudgeAction({ hiddenMs: 0, online: true, anonymous: false, sinceRestartMs: Infinity })).toBe('none')
  expect(wakeNudgeAction({ hiddenMs: 19_999, online: true, anonymous: false, sinceRestartMs: Infinity })).toBe('none')
  expect(wakeNudgeAction({ hiddenMs: 20_000, online: false, anonymous: false, sinceRestartMs: Infinity })).toBe('none')
  expect(wakeNudgeAction({ hiddenMs: 20_000, online: true, anonymous: true, sinceRestartMs: Infinity })).toBe('none')
  expect(wakeNudgeAction({ hiddenMs: 20_000, online: true, anonymous: false, sinceRestartMs: Infinity })).toBe('nudge')
  expect(wakeNudgeAction({ hiddenMs: 20_000, online: true, anonymous: false, sinceRestartMs: 10_000 })).toBe('nudge')
  expect(wakeNudgeAction({ hiddenMs: 20_000, online: true, anonymous: false, sinceRestartMs: 9_999 })).toBe('read')
  expect(wakeNudgeAction({ hiddenMs: 20_000, online: true, anonymous: false, sinceRestartMs: 0 })).toBe('read')
})

test('wake nudge: wakeNudgePhoneApp accepts only the iPhone Home Screen app', () => {
  const cases: [{ platform: string; standalone: unknown }, boolean, string][] = [
    [{ platform: 'iPhone', standalone: true }, true, 'iPhone Home Screen app'],
    [{ platform: 'iPhone', standalone: false }, false, 'iPhone browser tab'],
    [{ platform: 'iPhone', standalone: undefined }, false, 'standalone undefined'],
    [{ platform: 'iPhone', standalone: 'true' }, false, 'non-boolean standalone'],
    [{ platform: 'iPad', standalone: true }, false, 'standalone iPad'],
    [{ platform: 'MacIntel', standalone: true }, false, 'desktop-mode iPad or touch Mac'],
    [{ platform: 'iPod', standalone: true }, false, 'iPod'],
    [{ platform: 'Linux armv8l', standalone: true }, false, 'non-iOS standalone app (Android/Linux)'],
    [{ platform: 'Win32', standalone: true }, false, 'non-iOS standalone app (Windows)'],
  ]
  for (const [input, expected, label] of cases) {
    expect(wakeNudgePhoneApp(input), label).toBe(expected)
  }
})

test('wake nudge: tab lock snapshot classifies own marker, held peer, pending peer, and unknown', () => {
  const own = 'mindpage-tab:self'
  // own marker held, unrelated locks ignored -> alone
  const aloneCounts = wakeNudgeTabLockCounts(
    { held: [{ name: own }, { name: 'other-lock' }], pending: [{ name: 'unrelated-pending' }] },
    own
  )
  expect(aloneCounts).toEqual({ ownHeld: true, otherHeld: 0, otherPending: 0 })
  expect(wakeNudgeAloneFromLocks(aloneCounts)).toBe('alone')

  // own marker missing (empty snapshot, or own only pending) -> unknown
  expect(wakeNudgeAloneFromLocks(wakeNudgeTabLockCounts({ held: [], pending: [] }, own))).toBe('unknown')
  expect(wakeNudgeAloneFromLocks(wakeNudgeTabLockCounts({ held: [], pending: [{ name: own }] }, own))).toBe('unknown')

  // pending peer -> other
  const pendingPeer = wakeNudgeTabLockCounts({ held: [{ name: own }], pending: [{ name: 'mindpage-tab:peer' }] }, own)
  expect(pendingPeer).toEqual({ ownHeld: true, otherHeld: 0, otherPending: 1 })
  expect(wakeNudgeAloneFromLocks(pendingPeer)).toBe('other')

  // held peer (with or without own marker) -> other
  const heldPeer = wakeNudgeTabLockCounts({ held: [{ name: own }, { name: 'mindpage-tab:peer' }], pending: [] }, own)
  expect(heldPeer).toEqual({ ownHeld: true, otherHeld: 1, otherPending: 0 })
  expect(wakeNudgeAloneFromLocks(heldPeer)).toBe('other')
  expect(wakeNudgeAloneFromLocks(wakeNudgeTabLockCounts({ held: [{ name: 'mindpage-tab:peer' }] }, own))).toBe('other')

  // unavailable / failed query -> null -> unknown
  expect(wakeNudgeTabLockCounts(null, own)).toBeNull()
  expect(wakeNudgeTabLockCounts(undefined, own)).toBeNull()
  expect(wakeNudgeAloneFromLocks(null)).toBe('unknown')
})

test('wake nudge: wakeNudgeHoldReason checks each condition, trigger, restartOn default, allowRestart, and priority order', () => {
  const clear: WakeNudgeRestartFacts = {
    phoneApp: true,
    restartOn: true,
    alone: 'alone',
    visible: true,
    online: true,
    sinceRestartMs: Infinity,
    serverOpsInFlight: 0,
    hiddenOwes: false,
    probePending: false,
  }
  expect(wakeNudgeHoldReason({ ...clear, trigger: 'timer' })).toBeNull()
  expect(wakeNudgeHoldReason({ ...clear, trigger: 'unavailable' })).toBeNull()
  expect(wakeNudgeHoldReason({ ...clear, trigger: 'timer', sinceRestartMs: 10_000 })).toBeNull()
  expect(wakeNudgeHoldReason({ ...clear, trigger: 'timer', allowRestart: true })).toBeNull()
  expect(wakeNudgeHoldReason({ ...clear, trigger: 'timer', allowRestart: false })).toBe('just restarted')

  // released default (WAKE_NUDGE_RESTART = false) holds BOTH triggers as `the restart is off`;
  // probePending blocks timer only
  for (const trigger of ['timer', 'unavailable'] as const) {
    expect(wakeNudgeHoldReason({ ...clear, trigger, restartOn: WAKE_NUDGE_RESTART }), `${trigger} default off`).toBe('the restart is off')
  }
  expect(wakeNudgeHoldReason({ ...clear, trigger: 'timer', probePending: true })).toBe('a check under way')
  expect(wakeNudgeHoldReason({ ...clear, trigger: 'unavailable', probePending: true })).toBeNull()

  const timerCases: [Partial<WakeNudgeRestartFacts & { allowRestart?: boolean }>, string][] = [
    [{ phoneApp: false }, "not the phone's app"],
    [{ restartOn: false }, 'the restart is off'],
    [{ alone: 'other' }, 'another window'],
    [{ alone: 'unknown' }, 'other windows unknown'],
    [{ serverOpsInFlight: 1 }, 'a save or read under way'],
    [{ hiddenOwes: true }, 'a save or read under way'],
    [{ probePending: true }, 'a check under way'],
    [{ allowRestart: false }, 'just restarted'],
    [{ sinceRestartMs: 9_999 }, 'just restarted'],
    [{ visible: false }, 'hidden or offline'],
    [{ online: false }, 'hidden or offline'],
  ]
  for (const [override, reason] of timerCases) {
    expect(wakeNudgeHoldReason({ ...clear, trigger: 'timer', ...override })).toBe(reason)
  }

  // priority order across all 8 reasons (first refusing condition wins)
  for (const trigger of ['timer', 'unavailable'] as const) {
    expect(
      wakeNudgeHoldReason({
        ...clear,
        trigger,
        phoneApp: false,
        restartOn: false,
        alone: 'other',
        serverOpsInFlight: 1,
        probePending: true,
        allowRestart: false,
        sinceRestartMs: 0,
        online: false,
      })
    ).toBe("not the phone's app")
    expect(
      wakeNudgeHoldReason({
        ...clear,
        trigger,
        restartOn: false,
        alone: 'other',
        serverOpsInFlight: 1,
        probePending: true,
        allowRestart: false,
        sinceRestartMs: 0,
        online: false,
      })
    ).toBe('the restart is off')
  }
  expect(
    wakeNudgeHoldReason({
      ...clear,
      trigger: 'timer',
      alone: 'other',
      serverOpsInFlight: 1,
      probePending: true,
      allowRestart: false,
      sinceRestartMs: 0,
      online: false,
    })
  ).toBe('another window')
  expect(
    wakeNudgeHoldReason({
      ...clear,
      trigger: 'timer',
      alone: 'unknown',
      serverOpsInFlight: 1,
      probePending: true,
      allowRestart: false,
      sinceRestartMs: 0,
      online: false,
    })
  ).toBe('other windows unknown')
  expect(
    wakeNudgeHoldReason({
      ...clear,
      trigger: 'timer',
      serverOpsInFlight: 1,
      probePending: true,
      allowRestart: false,
      sinceRestartMs: 0,
      online: false,
    })
  ).toBe('a save or read under way')
  expect(
    wakeNudgeHoldReason({
      ...clear,
      trigger: 'timer',
      hiddenOwes: true,
      probePending: true,
      allowRestart: false,
      sinceRestartMs: 0,
      online: false,
    })
  ).toBe('a save or read under way')
  expect(
    wakeNudgeHoldReason({ ...clear, trigger: 'timer', probePending: true, allowRestart: false, sinceRestartMs: 0, online: false })
  ).toBe('a check under way')
  expect(wakeNudgeHoldReason({ ...clear, trigger: 'timer', allowRestart: false, online: false })).toBe('just restarted')
  expect(wakeNudgeHoldReason({ ...clear, trigger: 'timer', sinceRestartMs: 0, online: false })).toBe('just restarted')
  expect(wakeNudgeHoldReason({ ...clear, trigger: 'unavailable', alone: 'other', online: false })).toBe('another window')
  expect(wakeNudgeHoldReason({ ...clear, trigger: 'unavailable', alone: 'unknown', online: false })).toBe('other windows unknown')
})

test('wake nudge: log formatters produce the exact fixed lines for every outcome and follow-up', () => {
  const base = { time: 0, hidden_ms: 192_000 } // 3m 12s
  expect(formatWakeNudgeLog({ ...base, ms: 200, outcome: 'ok' })).toBe('wake: away 3m 12s; the server answered in 0.2 s')
  expect(formatWakeNudgeLog({ ...base, ms: 3_000, outcome: 'restart' }, { trigger: 'timer' })).toBe(
    'wake: away 3m 12s; no answer in 3.0 s; restart requested'
  )
  expect(formatWakeNudgeLog({ ...base, ms: 10, outcome: 'restart' }, { trigger: 'unavailable' })).toBe(
    'wake: away 3m 12s; the read failed (unavailable); restart requested'
  )
  expect(formatWakeNudgeLog({ ...base, ms: 3_000, outcome: 'held', reason: "not the phone's app" }, { trigger: 'timer' })).toBe(
    "wake: away 3m 12s; no answer in 3.0 s; restart held (not the phone's app)"
  )
  expect(formatWakeNudgeLog({ ...base, ms: 3_000, outcome: 'held', reason: 'the restart is off' }, { trigger: 'timer' })).toBe(
    'wake: away 3m 12s; no answer in 3.0 s; restart held (the restart is off)'
  )
  expect(formatWakeNudgeLog({ ...base, ms: 10, outcome: 'held', reason: 'the restart is off' }, { trigger: 'unavailable' })).toBe(
    'wake: away 3m 12s; the read failed (unavailable); restart held (the restart is off)'
  )
  expect(formatWakeNudgeLog({ ...base, ms: 10, outcome: 'held', reason: 'another window' }, { trigger: 'unavailable' })).toBe(
    'wake: away 3m 12s; the read failed (unavailable); restart held (another window)'
  )
  expect(formatWakeNudgeLog({ ...base, ms: 10, outcome: 'held', reason: 'other windows unknown' }, { trigger: 'unavailable' })).toBe(
    'wake: away 3m 12s; the read failed (unavailable); restart held (other windows unknown)'
  )
  expect(formatWakeNudgeLog({ ...base, ms: 50, outcome: 'error' }, { code: 'permission-denied' })).toBe(
    'wake: away 3m 12s; the read failed (permission-denied)'
  )
  expect(formatWakeNudgeLog({ time: 0, hidden_ms: 25_000, ms: 100, outcome: 'ok' })).toBe('wake: away 25s; the server answered in 0.1 s')
  expect(formatWakeNudgeLog({ time: 0, hidden_ms: 3_720_000, ms: 100, outcome: 'ok' })).toBe('wake: away 1h 2m; the server answered in 0.1 s')
  expect(formatWakeFollowupLog({ outcome: 'ok', ms: 400 })).toBe('wake: the read after the restart completed in 0.4 s')
  expect(formatWakeFollowupLog({ outcome: 'timeout', ms: 20_000 })).toBe('wake: the read after the restart has not completed in 20 s')
  expect(formatWakeFollowupLog({ outcome: 'error', code: 'unavailable' })).toBe('wake: the read after the restart failed (unavailable)')
})

function deferred<T = void>() {
  let resolve!: (v: T) => void, reject!: (e: unknown) => void
  const promise = new Promise<T>((res, rej) => ((resolve = res), (reject = rej)))
  return { promise, resolve, reject }
}

const flushMicrotasks = async () => {
  for (let i = 0; i < 6; i++) await Promise.resolve()
}

function fakeClock(start = 100_000) {
  let time = start
  let nextId = 1
  const timers = new Map<number, { due: number; fn: () => void }>()
  return {
    now: () => time,
    setTimer: (fn: () => void, ms: number) => {
      const id = nextId++
      timers.set(id, { due: time + ms, fn })
      return id
    },
    clearTimer: (id: number | undefined) => {
      if (id !== undefined) timers.delete(id)
    },
    advance(ms: number) {
      const target = time + ms
      while (true) {
        let next: [number, { due: number; fn: () => void }] | undefined
        for (const entry of timers.entries()) {
          if (entry[1].due <= target && (!next || entry[1].due < next[1].due)) next = entry
        }
        if (!next) break
        timers.delete(next[0])
        time = next[1].due
        next[1].fn()
      }
      time = target
    },
    // shifts wall clock without running due timers (simulates a delayed lock snapshot or clock skew)
    jump(ms: number) {
      time += ms
    },
    pendingTimers: () => timers.size,
  }
}

const phoneClear = (): WakeNudgeSyncFacts => ({
  phoneApp: true,
  restartOn: true,
  visible: true,
  online: true,
  sinceRestartMs: Infinity,
  serverOpsInFlight: 0,
  hiddenOwes: false,
  probePending: false,
})

test('wake nudge runner: alone() alone restarts once and logs follow-up; other, unknown, rejection, and 1,000 ms expiry each hold with no dispatch', async () => {
  // 1. alone() resolves 'alone' -> restarts once + follow-up read logs completion
  {
    const clock = fakeClock()
    const records: WakeNudgeFacts[] = []
    const restarts: number[] = []
    const logs: string[] = []
    const aloneDef = deferred<WakeNudgeAloneState>()
    const followDef = deferred<void>()
    const runner = createWakeNudgeRunner({
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      restartFacts: phoneClear,
      alone: () => aloneDef.promise,
      onRecord: f => records.push(f),
      onRestart: t => restarts.push(t),
      onLog: l => logs.push(l),
      followupRead: () => followDef.promise,
    })
    runner.start(192_000, deferred().promise, true)
    clock.advance(3_000)
    expect(restarts).toEqual([])
    clock.advance(50)
    aloneDef.resolve('alone')
    await flushMicrotasks()
    expect(restarts).toEqual([103_050])
    expect(records).toEqual([{ time: 100_000, hidden_ms: 192_000, ms: 3_050, outcome: 'restart' }])
    expect(logs).toEqual(['wake: away 3m 12s; no answer in 3.0 s; restart requested'])
    clock.advance(400)
    followDef.resolve()
    await flushMicrotasks()
    expect(logs[1]).toBe('wake: the read after the restart completed in 0.4 s')
    expect(clock.pendingTimers()).toBe(0)
  }

  // 2. alone() 'other', 'unknown', rejection, and 1,000 ms expiry (plus late 'alone' answer after expiry)
  const cases: ['other' | 'unknown' | 'reject' | 'expire', string][] = [
    ['other', 'another window'],
    ['unknown', 'other windows unknown'],
    ['reject', 'other windows unknown'],
    ['expire', 'other windows unknown'],
  ]
  for (const [mode, expectedReason] of cases) {
    const clock = fakeClock()
    const records: WakeNudgeFacts[] = []
    const restarts: number[] = []
    const aloneDef = deferred<WakeNudgeAloneState>()
    const runner = createWakeNudgeRunner({
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      restartFacts: phoneClear,
      alone: () => aloneDef.promise,
      onRecord: f => records.push(f),
      onRestart: t => restarts.push(t),
    })
    runner.start(192_000, deferred().promise, true)
    clock.advance(3_000)
    if (mode == 'other' || mode == 'unknown') {
      aloneDef.resolve(mode)
      await flushMicrotasks()
    } else if (mode == 'reject') {
      aloneDef.reject(new Error('locks error'))
      await flushMicrotasks()
    } else {
      clock.advance(999)
      expect(records).toEqual([])
      clock.advance(1)
      aloneDef.resolve('alone') // late answer after 1,000 ms expiry must dispatch nothing
      await flushMicrotasks()
    }
    expect(restarts, `${mode} dispatches nothing`).toEqual([])
    expect(records.length, `${mode} records once`).toBe(1)
    expect(records[0].outcome, `${mode} outcome`).toBe('held')
    expect(records[0].reason, `${mode} reason`).toBe(expectedReason)
    expect(clock.pendingTimers(), `${mode} clears timers`).toBe(0)
  }
})

test('wake nudge runner: enforces 0 <= age < 1,000 ms on alone() delivery even without servicing due timers (both paths)', async () => {
  for (const trigger of ['timer', 'unavailable'] as const) {
    // 1. Overdue (1,500 ms) and exact-boundary (1,000 ms) and backward (-10 ms) clock jumps hold with zero dispatches
    for (const jumpMs of [1_500, 1_000, -10]) {
      const clock = fakeClock()
      const records: WakeNudgeFacts[] = []
      const restarts: number[] = []
      const aloneDef = deferred<WakeNudgeAloneState>()
      const readDef = deferred<void>()
      const runner = createWakeNudgeRunner({
        now: clock.now,
        setTimer: clock.setTimer,
        clearTimer: clock.clearTimer,
        restartFacts: phoneClear,
        alone: () => aloneDef.promise,
        onRecord: f => records.push(f),
        onRestart: t => restarts.push(t),
      })
      runner.start(60_000, readDef.promise, true)
      if (trigger == 'timer') clock.advance(3_000)
      else {
        readDef.reject({ code: 'unavailable' })
        await flushMicrotasks()
      }
      clock.jump(jumpMs) // do NOT run due timers
      aloneDef.resolve('alone')
      await flushMicrotasks()
      expect(restarts, `${trigger} jump=${jumpMs} dispatches nothing`).toEqual([])
      expect(records.length, `${trigger} jump=${jumpMs} records once`).toBe(1)
      expect(records[0].outcome, `${trigger} jump=${jumpMs} outcome`).toBe('held')
      expect(records[0].reason, `${trigger} jump=${jumpMs} reason`).toBe('other windows unknown')
      expect(clock.pendingTimers(), `${trigger} jump=${jumpMs} clears overdue expiry`).toBe(0)
    }

    // 2. Just under 1,000 ms (999 ms) still accepts the answer and restarts
    const clock = fakeClock()
    const records: WakeNudgeFacts[] = []
    const restarts: number[] = []
    const aloneDef = deferred<WakeNudgeAloneState>()
    const readDef = deferred<void>()
    const runner = createWakeNudgeRunner({
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      restartFacts: phoneClear,
      alone: () => aloneDef.promise,
      onRecord: f => records.push(f),
      onRestart: t => restarts.push(t),
    })
    runner.start(60_000, readDef.promise, true)
    if (trigger == 'timer') clock.advance(3_000)
    else {
      readDef.reject({ code: 'unavailable' })
      await flushMicrotasks()
    }
    clock.jump(999)
    aloneDef.resolve('alone')
    await flushMicrotasks()
    expect(restarts.length, `${trigger} jump=999 restarts`).toBe(1)
    expect(records[0].outcome).toBe('restart')
  }
})

test('wake nudge runner: server op starting or read fulfilling while alone() is open prevents restart; sync refusals never ask alone()', async () => {
  // 1. server op starts while alone() is pending -> re-checked after alone() resolves -> held
  {
    const clock = fakeClock()
    const facts = phoneClear()
    const records: WakeNudgeFacts[] = []
    const restarts: number[] = []
    const aloneDef = deferred<WakeNudgeAloneState>()
    const runner = createWakeNudgeRunner({
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      restartFacts: () => facts,
      alone: () => aloneDef.promise,
      onRecord: f => records.push(f),
      onRestart: t => restarts.push(t),
    })
    runner.start(60_000, deferred().promise, true)
    clock.advance(3_000)
    facts.serverOpsInFlight = 1
    aloneDef.resolve('alone')
    await flushMicrotasks()
    expect(restarts).toEqual([])
    expect(records[0].outcome).toBe('held')
    expect(records[0].reason).toBe('a save or read under way')
  }

  // 2. original read fulfills while alone() is open -> records ok and ignores late alone()
  {
    const clock = fakeClock()
    const records: WakeNudgeFacts[] = []
    const restarts: number[] = []
    const readDef = deferred<void>()
    const aloneDef = deferred<WakeNudgeAloneState>()
    const runner = createWakeNudgeRunner({
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      restartFacts: phoneClear,
      alone: () => aloneDef.promise,
      onRecord: f => records.push(f),
      onRestart: t => restarts.push(t),
    })
    runner.start(60_000, readDef.promise, true)
    clock.advance(3_000)
    clock.advance(100)
    readDef.resolve()
    await flushMicrotasks()
    aloneDef.resolve('alone')
    await flushMicrotasks()
    expect(restarts).toEqual([])
    expect(records).toEqual([{ time: 100_000, hidden_ms: 60_000, ms: 3_100, outcome: 'ok' }])
    expect(clock.pendingTimers()).toBe(0)
  }

  // 3. not phone app and default-off restart (`WAKE_NUDGE_RESTART = false`) on BOTH triggers:
  // ONE `held`, zero lock queries, zero dispatches, and zero follow-up reads
  for (const [label, override, trigger, expectedReason, expectedLog] of [
    ['not phone app (timer)', { phoneApp: false }, 'timer', "not the phone's app", "wake: away 1m; no answer in 3.0 s; restart held (not the phone's app)"],
    [
      'not phone app (unavailable)',
      { phoneApp: false },
      'unavailable',
      "not the phone's app",
      "wake: away 1m; the read failed (unavailable); restart held (not the phone's app)",
    ],
    [
      'default off (timer)',
      { restartOn: WAKE_NUDGE_RESTART },
      'timer',
      'the restart is off',
      'wake: away 1m; no answer in 3.0 s; restart held (the restart is off)',
    ],
    [
      'default off (unavailable)',
      { restartOn: WAKE_NUDGE_RESTART },
      'unavailable',
      'the restart is off',
      'wake: away 1m; the read failed (unavailable); restart held (the restart is off)',
    ],
  ] as const) {
    const clock = fakeClock()
    const records: WakeNudgeFacts[] = []
    const restarts: number[] = []
    const logs: string[] = []
    let aloneCalls = 0
    let followupCalls = 0
    const readDef = deferred<void>()
    const runner = createWakeNudgeRunner({
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      restartFacts: () => ({ ...phoneClear(), ...override }),
      alone: () => {
        aloneCalls++
        return Promise.resolve('alone')
      },
      onRecord: f => records.push(f),
      onRestart: t => restarts.push(t),
      onLog: l => logs.push(l),
      followupRead: () => {
        followupCalls++
        return Promise.resolve()
      },
    })
    runner.start(60_000, readDef.promise, true)
    if (trigger == 'timer') {
      clock.advance(3_000)
      readDef.reject({ code: 'unavailable' }) // later rejection after timer hold must be ignored
      await flushMicrotasks()
    } else {
      readDef.reject({ code: 'unavailable' })
      await flushMicrotasks()
      clock.advance(3_000) // timer was cleared; must not record a second time
    }
    expect(aloneCalls, `${label}: alone() not called`).toBe(0)
    expect(restarts, `${label}: no dispatch`).toEqual([])
    expect(followupCalls, `${label}: no follow-up read`).toBe(0)
    expect(records.length, `${label}: exactly one record`).toBe(1)
    expect(records[0].outcome, `${label}: held`).toBe('held')
    expect(records[0].reason, `${label}: reason`).toBe(expectedReason)
    expect(logs, `${label}: log line`).toEqual([expectedLog])
    expect(clock.pendingTimers(), `${label}: no timers left`).toBe(0)
  }
})

test('wake nudge runner: unavailable fast path (when restartOn) asks alone() and logs follow-up timeout or drops follow-up on cancel', async () => {
  const clock = fakeClock()
  const records: WakeNudgeFacts[] = []
  const restarts: number[] = []
  const logs: string[] = []
  let aloneCalls = 0
  const aloneDef = deferred<WakeNudgeAloneState>()
  const readDef = deferred<void>()
  const followDef = deferred<void>()
  const runner = createWakeNudgeRunner({
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    restartFacts: () => ({ ...phoneClear(), probePending: true }),
    alone: () => {
      aloneCalls++
      return aloneDef.promise
    },
    onRecord: f => records.push(f),
    onRestart: t => restarts.push(t),
    onLog: l => logs.push(l),
    followupRead: () => followDef.promise,
  })
  runner.start(192_000, readDef.promise, true)
  clock.advance(20)
  readDef.reject({ code: 'unavailable' })
  await flushMicrotasks()
  expect(aloneCalls).toBe(1)
  expect(restarts).toEqual([])
  aloneDef.resolve('alone')
  await flushMicrotasks()
  expect(restarts).toEqual([100_020])
  expect(records[0]).toEqual({ time: 100_000, hidden_ms: 192_000, ms: 20, outcome: 'restart' })
  expect(logs[0]).toBe('wake: away 3m 12s; the read failed (unavailable); restart requested')
  // 20,000 ms follow-up timeout logs second line and decides/restarts nothing
  clock.advance(20_000)
  expect(logs[1]).toBe('wake: the read after the restart has not completed in 20 s')
  expect(restarts.length).toBe(1)
  // cancelling a follow-up drops it silently
  const follow2 = deferred<void>()
  const logs2: string[] = []
  const runner2 = createWakeNudgeRunner({
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    restartFacts: phoneClear,
    alone: () => Promise.resolve('alone'),
    onRecord: () => {},
    onRestart: () => {},
    onLog: l => logs2.push(l),
    followupRead: () => follow2.promise,
  })
  const r2 = deferred<void>()
  runner2.start(60_000, r2.promise, true)
  r2.reject({ code: 'unavailable' })
  await flushMicrotasks()
  expect(logs2.length).toBe(1)
  runner2.cancel()
  follow2.resolve()
  clock.advance(20_000)
  await flushMicrotasks()
  expect(logs2.length, 'cancelled follow-up logs nothing').toBe(1)
})

test('wake nudge runner: a stale attempt fulfilling while a newer attempt waits does not cancel the newer timer', async () => {
  const clock = fakeClock()
  const records: WakeNudgeFacts[] = []
  const restarts: number[] = []
  const runner = createWakeNudgeRunner({
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    restartFacts: phoneClear,
    alone: () => Promise.resolve('alone'),
    onRecord: f => records.push(f),
    onRestart: t => restarts.push(t),
  })
  const first = deferred()
  const second = deferred()
  runner.start(60_000, first.promise, true)
  clock.advance(500)
  runner.cancel()
  runner.start(90_000, second.promise, true)
  first.resolve()
  await flushMicrotasks()
  expect(records, 'stale fulfillment records nothing').toEqual([])
  expect(clock.pendingTimers(), 'newer attempt timer is still armed').toBe(1)
  clock.advance(2_999)
  expect(restarts, 'not before 3,000 ms').toEqual([])
  clock.advance(1)
  await flushMicrotasks()
  expect(restarts, 'newer attempt restart still fires at 3,000 ms').toEqual([103_500])
  expect(records).toEqual([{ time: 100_500, hidden_ms: 90_000, ms: 3_000, outcome: 'restart' }])
  second.reject({ code: 'unavailable' })
  await flushMicrotasks()
  expect(restarts.length).toBe(1)
  expect(records.length).toBe(1)
})

test('wake nudge runner: a stale attempt rejecting while a newer attempt waits does not cancel the newer timer', async () => {
  for (const err of [{ code: 'unavailable' }, { code: 'permission-denied' }]) {
    const clock = fakeClock()
    const records: WakeNudgeFacts[] = []
    const restarts: number[] = []
    const runner = createWakeNudgeRunner({
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      restartFacts: phoneClear,
      alone: () => Promise.resolve('alone'),
      onRecord: f => records.push(f),
      onRestart: t => restarts.push(t),
    })
    const first = deferred()
    const second = deferred()
    runner.start(60_000, first.promise, true)
    clock.advance(500)
    runner.cancel()
    runner.start(90_000, second.promise, true)
    first.reject(err)
    await flushMicrotasks()
    expect(records, `stale ${err.code} records nothing`).toEqual([])
    expect(restarts, `stale ${err.code} restarts nothing`).toEqual([])
    expect(clock.pendingTimers(), `newer timer stays armed after stale ${err.code}`).toBe(1)
    clock.advance(3_000)
    await flushMicrotasks()
    expect(restarts, `newer attempt restart fires after stale ${err.code}`).toEqual([103_500])
    expect(records).toEqual([{ time: 100_500, hidden_ms: 90_000, ms: 3_000, outcome: 'restart' }])
  }
})

test('wake nudge runner: an older attempt expiry timer firing during a newer attempt is a no-op by the attempt guard', async () => {
  const clock = fakeClock()
  const records: WakeNudgeFacts[] = []
  const restarts: number[] = []
  const firstAlone = deferred<WakeNudgeAloneState>()
  const secondAlone = deferred<WakeNudgeAloneState>()
  let calls = 0
  const runner = createWakeNudgeRunner({
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: () => {}, // intentionally no-op so the older attempt's 1,000 ms expiry timer actually fires
    restartFacts: phoneClear,
    alone: () => (++calls == 1 ? firstAlone.promise : secondAlone.promise),
    onRecord: f => records.push(f),
    onRestart: t => restarts.push(t),
  })
  runner.start(60_000, deferred().promise, true)
  clock.advance(3_000) // arms attempt 1's 1,000 ms expiry timer for t = 104,000
  clock.advance(200)
  runner.cancel()
  runner.start(90_000, deferred().promise, true) // attempt 2 starts at t = 103,200 (timer due 106,200)
  clock.advance(800) // t = 104,000: attempt 1's expiry timer fires — must be ignored
  expect(records, 'stale expiry timer records nothing').toEqual([])
  expect(restarts, 'stale expiry timer restarts nothing').toEqual([])
  clock.advance(2_200) // t = 106,200: attempt 2's 3,000 ms timer fires and asks alone()
  secondAlone.resolve('alone')
  await flushMicrotasks()
  expect(restarts).toEqual([106_200])
  expect(records).toEqual([{ time: 103_200, hidden_ms: 90_000, ms: 3_000, outcome: 'restart' }])
})

test('wake nudge runner: non-unavailable rejection records error, logs the failure line, and never calls alone()', async () => {
  for (const [code, label] of [
    ['permission-denied', 'permission-denied'],
    ['failed-precondition', 'failed-precondition'],
    ['unauthenticated', 'unauthenticated'],
    [undefined, 'unknown'],
    [null, 'unknown'],
    ['', 'unknown'],
  ] as const) {
    const clock = fakeClock()
    const records: WakeNudgeFacts[] = []
    const restarts: number[] = []
    const logs: string[] = []
    let aloneCalls = 0
    const readDef = deferred<void>()
    const runner = createWakeNudgeRunner({
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      restartFacts: phoneClear,
      alone: () => {
        aloneCalls++
        return Promise.resolve('alone')
      },
      onRecord: f => records.push(f),
      onRestart: t => restarts.push(t),
      onLog: l => logs.push(l),
    })
    runner.start(192_000, readDef.promise, true)
    clock.advance(50)
    readDef.reject({ code })
    await flushMicrotasks()
    expect(aloneCalls, `code=${String(code)} never calls alone()`).toBe(0)
    expect(restarts, `code=${String(code)} never restarts`).toEqual([])
    expect(records).toEqual([{ time: 100_000, hidden_ms: 192_000, ms: 50, outcome: 'error' }])
    expect(logs).toEqual([`wake: away 3m 12s; the read failed (${label})`])
    expect(clock.pendingTimers()).toBe(0)
  }
})

test('wake nudge runner: probePending holds the timer path as a check under way while unavailable still restarts (and other guards still hold unavailable)', async () => {
  // 1. timer path with probePending: holds as `a check under way`, never asks alone()
  {
    const clock = fakeClock()
    const records: WakeNudgeFacts[] = []
    const restarts: number[] = []
    const logs: string[] = []
    let aloneCalls = 0
    const runner = createWakeNudgeRunner({
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      restartFacts: () => ({ ...phoneClear(), probePending: true }),
      alone: () => {
        aloneCalls++
        return Promise.resolve('alone')
      },
      onRecord: f => records.push(f),
      onRestart: t => restarts.push(t),
      onLog: l => logs.push(l),
    })
    runner.start(1_800_000, deferred().promise, true)
    clock.advance(3_000)
    await flushMicrotasks()
    expect(aloneCalls).toBe(0)
    expect(restarts).toEqual([])
    expect(records).toEqual([{ time: 100_000, hidden_ms: 1_800_000, ms: 3_000, outcome: 'held', reason: 'a check under way' }])
    expect(logs).toEqual(['wake: away 30m; no answer in 3.0 s; restart held (a check under way)'])
  }

  // 2. unavailable path with probePending: restarts when alone() is 'alone'
  {
    const clock = fakeClock()
    const records: WakeNudgeFacts[] = []
    const restarts: number[] = []
    const logs: string[] = []
    const readDef = deferred<void>()
    const runner = createWakeNudgeRunner({
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      restartFacts: () => ({ ...phoneClear(), probePending: true }),
      alone: () => Promise.resolve('alone'),
      onRecord: f => records.push(f),
      onRestart: t => restarts.push(t),
      onLog: l => logs.push(l),
    })
    runner.start(1_800_000, readDef.promise, true)
    clock.advance(15)
    readDef.reject({ code: 'unavailable' })
    await flushMicrotasks()
    expect(restarts).toEqual([100_015])
    expect(records).toEqual([{ time: 100_000, hidden_ms: 1_800_000, ms: 15, outcome: 'restart' }])
    expect(logs).toEqual(['wake: away 30m; the read failed (unavailable); restart requested'])
  }

  // 3. unavailable path refused by any other sync guard holds with that reason and never calls alone()
  const blockedCases: [Partial<WakeNudgeSyncFacts>, boolean, string][] = [
    [{ serverOpsInFlight: 1 }, true, 'a save or read under way'],
    [{ hiddenOwes: true }, true, 'a save or read under way'],
    [{}, false, 'just restarted'],
    [{ sinceRestartMs: 9_999 }, true, 'just restarted'],
    [{ visible: false }, true, 'hidden or offline'],
    [{ online: false }, true, 'hidden or offline'],
  ]
  for (const [override, allowRestart, reason] of blockedCases) {
    const clock = fakeClock()
    const records: WakeNudgeFacts[] = []
    const restarts: number[] = []
    let aloneCalls = 0
    const readDef = deferred<void>()
    const runner = createWakeNudgeRunner({
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      restartFacts: () => ({ ...phoneClear(), ...override }),
      alone: () => {
        aloneCalls++
        return Promise.resolve('alone')
      },
      onRecord: f => records.push(f),
      onRestart: t => restarts.push(t),
    })
    runner.start(60_000, readDef.promise, allowRestart)
    readDef.reject({ code: 'unavailable' })
    await flushMicrotasks()
    expect(aloneCalls, `${reason}: alone() not called`).toBe(0)
    expect(restarts, `${reason}: no restart`).toEqual([])
    expect(records[0].outcome).toBe('held')
    expect(records[0].reason).toBe(reason)
  }
})

test('wake nudge runner: a synchronous throw from followupRead does not escape and logs the follow-up failure line', async () => {
  for (const [thrown, expected] of [
    [{ code: 'failed-precondition' }, 'wake: the read after the restart failed (failed-precondition)'],
    [new Error('boom'), 'wake: the read after the restart failed (unknown)'],
  ] as const) {
    const clock = fakeClock()
    const records: WakeNudgeFacts[] = []
    const restarts: number[] = []
    const logs: string[] = []
    const runner = createWakeNudgeRunner({
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      restartFacts: phoneClear,
      alone: () => Promise.resolve('alone'),
      onRecord: f => records.push(f),
      onRestart: t => restarts.push(t),
      onLog: l => logs.push(l),
      followupRead: () => {
        throw thrown
      },
    })
    runner.start(192_000, deferred().promise, true)
    clock.advance(3_000)
    await flushMicrotasks()
    expect(restarts).toEqual([103_000])
    expect(records).toEqual([{ time: 100_000, hidden_ms: 192_000, ms: 3_000, outcome: 'restart' }])
    expect(logs).toEqual(['wake: away 3m 12s; no answer in 3.0 s; restart requested', expected])
    expect(clock.pendingTimers()).toBe(0)
  }
})
