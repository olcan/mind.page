import { expect, test } from '@playwright/test'
import {
  createOwnWriteTracker,
  createServerCheck,
  createWakeNudgeRunner,
  SERVER_CHECK_LOCK_TIMEOUT_MS,
  SERVER_CHECK_TAB_LOCK_PREFIX,
  serverCheckPeersFromLocks,
  formatWakeDryLog,
  formatWakeFollowupLog,
  formatWakeLateLog,
  formatWakeNudgeLog,
  createPageReturn,
  restoreAction,
  returnAction,
  resumeAction,
  ResumeSchedule,
  RESUME_PROBE_AFTER_MS,
  WAKE_NUDGE_AFTER_MS,
  WAKE_NUDGE_ALONE_TIMEOUT_MS,
  WAKE_NUDGE_COOLDOWN_MS,
  WAKE_NUDGE_FOLLOWUP_TIMEOUT_MS,
  WAKE_NUDGE_LATE_TIMEOUT_MS,
  WAKE_NUDGE_PENDING_WRITES_TIMEOUT_MS,
  WAKE_NUDGE_RESTART_MS,
  WAKE_HISTORY_MAX,
  WAKE_NUDGE_RESTART,
  appendWakeHistory,
  mergeWakeMeasure,
  recordStartMs,
  wakeNudgeAction,
  wakeNudgeAloneFromLocks,
  wakeNudgeHoldReason,
  wakeNudgePhoneApp,
  wakeNudgeTabLockCounts,
  type ServerCheckPeersState,
  type WakeNudgeAloneState,
  type WakeNudgeFacts,
  type WakeNudgeDryResult,
  type WakeNudgeLateResult,
  type WakeNudgeMeasure,
  type WakeNudgeRestartFacts,
  type WakeHistoryEntry,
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

// Post-pagehide return table & coordinator (2026-12-19, see returnAction & createPageReturn)
test('returnAction: gates on cache, pending hide, warned, and visibility; press yields sign and persisted delegates to restoreAction', () => {
  const base = { visible: true, persistentCache: true, sawPageHide: true, warned: false }
  for (const signal of ['pageshow', 'visible', 'focus', 'key', 'press'] as const) {
    expect(returnAction({ ...base, signal, persistentCache: false, settled: true })).toBe('none')
    expect(returnAction({ ...base, signal, sawPageHide: false, settled: true })).toBe('none')
    expect(returnAction({ ...base, signal, warned: true, settled: true })).toBe('none')
  }
  expect(returnAction({ ...base, signal: 'pageshow', persisted: true })).toBe('none')
  expect(returnAction({ ...base, signal: 'pageshow', persisted: false })).toBe('warn')
  for (const signal of ['visible', 'focus', 'key', 'press'] as const) {
    expect(returnAction({ ...base, signal, visible: false, settled: false })).toBe('none')
    expect(returnAction({ ...base, signal, visible: false, settled: true })).toBe('none')
    expect(returnAction({ ...base, signal, visible: true, settled: false })).toBe('defer')
    expect(returnAction({ ...base, signal, visible: true, settled: true })).toBe(signal == 'press' ? 'sign' : 'warn')
  }
})

test('createPageReturn: zero item visits on ordinary input and after Later + another hide; clean persisted restore wins in both orders', () => {
  const make = (opts: { visible?: boolean; cache?: boolean; sync?: boolean; unsaved?: boolean } = {}) => {
    const clock = fakeClock()
    let visible = opts.visible ?? true
    let cache = opts.cache ?? true
    let sync = opts.sync ?? true
    let unsaved = opts.unsaved ?? false
    let unsavedVisits = 0
    const restores: ('reload' | 'prompt')[] = []
    const warns: { action: 'warn' | 'sign'; signal: string; persisted: boolean }[] = []
    const r = createPageReturn({
      isVisible: () => visible,
      hasPersistentCache: () => cache,
      isSyncActive: () => sync,
      hasUnsaved: () => {
        unsavedVisits++
        return unsaved
      },
      onRestore: a => restores.push(a),
      onWarn: (action, info) => warns.push({ action, signal: info.signal, persisted: info.persisted }),
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
    })
    return {
      clock, r, restores, warns,
      visits: () => unsavedVisits,
      setVisible: (v: boolean) => (visible = v),
      setSync: (v: boolean) => (sync = v),
      setUnsaved: (v: boolean) => (unsaved = v),
    }
  }

  // 1. Ordinary signals without pagehide never call hasUnsaved()
  {
    const h = make()
    h.r.onReturn('key'); h.r.onReturn('press'); h.r.onReturn('focus'); h.r.onReturn('visible')
    h.r.onReturn('pageshow', false)
    h.clock.advance(10)
    expect([h.visits(), h.restores, h.warns]).toEqual([0, [], []])
  }

  // 2. Clean persisted restore: visible + focus + persisted pageshow in BOTH orders -> ONE reload, zero warnings
  for (const order of ['visible-first', 'focus-while-hidden', 'focus-while-visible'] as const) {
    const h = make({ visible: order == 'focus-while-visible' })
    h.r.onPageHide(true)
    if (order == 'visible-first') {
      h.setVisible(true); h.r.onReturn('visible'); h.r.onReturn('focus')
    } else if (order == 'focus-while-hidden') {
      h.r.onReturn('focus'); h.setVisible(true); h.r.onReturn('visible')
    } else {
      h.r.onReturn('focus'); h.r.onReturn('visible')
    }
    h.r.onReturn('pageshow', true)
    h.clock.advance(10)
    expect(h.restores, order).toEqual(['reload'])
    expect(h.warns, order).toEqual([])
    expect(h.clock.pendingTimers(), order).toBe(0)
  }

  // 3. Non-persisted visible return warns once without scanning items; later hide + signals stay O(1) with zero visits
  {
    const h = make()
    h.r.onPageHide(false)
    h.r.onReturn('visible')
    expect(h.warns).toEqual([])
    h.clock.advance(0)
    expect(h.warns).toEqual([{ action: 'warn', signal: 'visible', persisted: false }])
    expect(h.visits(), 'non-persisted warn never calls hasUnsaved').toBe(0)
    // Duplicate signals, late persisted pageshow, and a subsequent pagehide + inputs make zero visits and no second prompt
    h.r.onReturn('focus'); h.r.onReturn('key'); h.r.onReturn('pageshow', true)
    h.r.onPageHide(false)
    expect(h.r.hasPendingHide(), 'warned page ignores later pagehide').toBe(false)
    h.r.onReturn('key'); h.r.onReturn('press'); h.r.onReturn('focus'); h.r.onReturn('visible')
    h.clock.advance(10)
    expect([h.visits(), h.restores, h.warns.length]).toEqual([0, [], 1])
  }

  // 4. Hidden before deferred tick cancels timer and keeps hide; press (or focus + press) shows sign alone
  {
    const h = make()
    h.r.onPageHide(false)
    h.r.onReturn('visible')
    h.setVisible(false); h.r.onHidden()
    h.clock.advance(10)
    expect(h.warns).toEqual([])
    expect(h.r.hasPendingHide()).toBe(true)
    h.setVisible(true)
    h.r.onReturn('focus')
    h.r.onReturn('press')
    h.clock.advance(0)
    expect(h.warns).toEqual([{ action: 'sign', signal: 'press', persisted: false }])
  }

  // 5. Persisted prompt marks warned; _disable_sync suppresses pagehide tracking but keeps persisted restore; shared origin suppresses both
  {
    const h = make({ unsaved: true })
    h.r.onReturn('pageshow', true)
    h.r.onReturn('pageshow', true)
    expect(h.restores).toEqual(['prompt'])
    expect(h.visits()).toBe(1)

    const d = make({ sync: false })
    d.r.onPageHide(false)
    expect(d.r.hasPendingHide(), '_disable_sync skips pagehide tracking').toBe(false)
    d.r.onReturn('pageshow', true)
    expect(d.restores, 'persisted fallback keeps shared-origin check alone').toEqual(['reload'])

    const shared = make({ cache: false })
    shared.r.onPageHide(true)
    shared.r.onReturn('pageshow', true)
    expect([shared.visits(), shared.restores, shared.warns]).toEqual([0, [], []])
  }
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

test('wake nudge: wakeNudgePhoneApp accepts an iPhone whether or not standalone', () => {
  const cases: [{ platform?: unknown; standalone?: unknown }, boolean, string][] = [
    [{ platform: 'iPhone', standalone: true }, true, 'iPhone Home Screen app'],
    [{ platform: 'iPhone', standalone: false }, true, 'iPhone browser tab'],
    [{ platform: 'iPhone', standalone: undefined }, true, 'iPhone with standalone undefined'],
    [{ platform: 'iPhone', standalone: 'true' }, true, 'iPhone with non-boolean standalone'],
    [{ platform: 'iPad', standalone: true }, false, 'standalone iPad'],
    [{ platform: 'iPad', standalone: false }, false, 'iPad browser'],
    [{ platform: 'MacIntel', standalone: true }, false, 'desktop-mode iPad or touch Mac'],
    [{ platform: 'MacIntel', standalone: false }, false, 'Mac browser'],
    [{ platform: 'iPod', standalone: true }, false, 'iPod'],
    [{ platform: 'Linux armv8l', standalone: true }, false, 'non-iOS standalone app (Android/Linux)'],
    [{ platform: 'Win32', standalone: true }, false, 'non-iOS standalone app (Windows)'],
    [{ platform: '', standalone: true }, false, 'empty platform'],
    [{ platform: undefined, standalone: true }, false, 'missing platform'],
    [{ standalone: true }, false, 'omitted platform'],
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

test('server check: peer lock snapshot accepts solo and same-revision peers, vetoes old builds, and stays compatible with wake nudge counts', () => {
  const own = `${SERVER_CHECK_TAB_LOCK_PREFIX}self`
  const peerNew = `${SERVER_CHECK_TAB_LOCK_PREFIX}peer-1`
  const peerPendingNew = `${SERVER_CHECK_TAB_LOCK_PREFIX}peer-2`
  const peerOld = 'mindpage-tab:1766000000-old'

  // wakeNudgeTabLockCounts still classifies revision-tagged locks as ordinary tabs
  expect(wakeNudgeAloneFromLocks(wakeNudgeTabLockCounts({ held: [{ name: own }] }, own))).toBe('alone')
  expect(wakeNudgeAloneFromLocks(wakeNudgeTabLockCounts({ held: [{ name: own }, { name: peerNew }] }, own))).toBe('other')
  expect(wakeNudgeAloneFromLocks(wakeNudgeTabLockCounts({ held: [{ name: peerOld }, { name: own }] }, peerOld))).toBe('other')

  // Solo with revision lock (unrelated locks ignored) -> ok
  expect(
    serverCheckPeersFromLocks(
      { held: [{ name: own }, { name: 'other-lock' }], pending: [{ name: 'unrelated' }] },
      own
    )
  ).toBe('ok')

  // Shared with same-revision held and pending peers -> ok
  expect(
    serverCheckPeersFromLocks(
      { held: [{ name: own }, { name: peerNew }], pending: [{ name: peerPendingNew }] },
      own
    )
  ).toBe('ok')

  // Any old held or pending peer -> old (even alongside a compatible peer or without trailing colon)
  expect(serverCheckPeersFromLocks({ held: [{ name: own }, { name: peerOld }], pending: [] }, own)).toBe('old')
  expect(serverCheckPeersFromLocks({ held: [{ name: own }, { name: peerNew }, { name: peerOld }] }, own)).toBe('old')
  expect(serverCheckPeersFromLocks({ held: [{ name: own }], pending: [{ name: peerOld }] }, own)).toBe('old')
  expect(serverCheckPeersFromLocks({ held: [{ name: own }, { name: 'mindpage-tab:r2foo' }] }, own)).toBe('old')
  expect(serverCheckPeersFromLocks({ held: [{ name: own }, { name: 'mindpage-tab:r3:other' }] }, own)).toBe('old')

  // Own lock absent, only pending, missing revision prefix, or null snapshot -> unknown
  expect(serverCheckPeersFromLocks({ held: [], pending: [] }, own)).toBe('unknown')
  expect(serverCheckPeersFromLocks({ held: [], pending: [{ name: own }] }, own)).toBe('unknown')
  expect(serverCheckPeersFromLocks({ held: [{ name: 'mindpage-tab:self' }] }, 'mindpage-tab:self')).toBe('unknown')
  expect(serverCheckPeersFromLocks(null, own)).toBe('unknown')
  expect(serverCheckPeersFromLocks(undefined, own)).toBe('unknown')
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
  }
  const cases: [Partial<WakeNudgeRestartFacts & { allowRestart?: boolean }>, string][] = [
    [{ phoneApp: false }, "not the phone's app"],
    [{ restartOn: false }, 'the restart is off'],
    [{ alone: 'other' }, 'another window'],
    [{ alone: 'unknown' }, 'other windows unknown'],
    [{ serverOpsInFlight: 1 }, 'a save or read under way'],
    [{ hiddenOwes: true }, 'a save or read under way'],
    [{ allowRestart: false }, 'just restarted'],
    [{ sinceRestartMs: 9_999 }, 'just restarted'],
    [{ visible: false }, 'hidden or offline'],
    [{ online: false }, 'hidden or offline'],
  ]

  // released default (WAKE_NUDGE_RESTART = false) and all 7 guards in priority order on BOTH triggers
  for (const trigger of ['timer', 'unavailable'] as const) {
    expect(wakeNudgeHoldReason({ ...clear, trigger }), `${trigger} clear`).toBeNull()
    expect(wakeNudgeHoldReason({ ...clear, trigger, sinceRestartMs: 10_000 }), `${trigger} at cooldown`).toBeNull()
    expect(wakeNudgeHoldReason({ ...clear, trigger, allowRestart: true }), `${trigger} allowRestart true`).toBeNull()
    expect(wakeNudgeHoldReason({ ...clear, trigger, restartOn: WAKE_NUDGE_RESTART }), `${trigger} default off`).toBe('the restart is off')
    for (const [override, reason] of cases) {
      expect(wakeNudgeHoldReason({ ...clear, trigger, ...override }), `${trigger}: ${reason}`).toBe(reason)
    }
    expect(
      wakeNudgeHoldReason({
        ...clear,
        trigger,
        phoneApp: false,
        restartOn: false,
        alone: 'other',
        serverOpsInFlight: 1,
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
        allowRestart: false,
        sinceRestartMs: 0,
        online: false,
      })
    ).toBe('the restart is off')
    expect(
      wakeNudgeHoldReason({
        ...clear,
        trigger,
        alone: 'other',
        serverOpsInFlight: 1,
        allowRestart: false,
        sinceRestartMs: 0,
        online: false,
      })
    ).toBe('another window')
    expect(
      wakeNudgeHoldReason({
        ...clear,
        trigger,
        alone: 'unknown',
        serverOpsInFlight: 1,
        allowRestart: false,
        sinceRestartMs: 0,
        online: false,
      })
    ).toBe('other windows unknown')
    expect(
      wakeNudgeHoldReason({
        ...clear,
        trigger,
        serverOpsInFlight: 1,
        allowRestart: false,
        sinceRestartMs: 0,
        online: false,
      })
    ).toBe('a save or read under way')
    expect(
      wakeNudgeHoldReason({
        ...clear,
        trigger,
        hiddenOwes: true,
        allowRestart: false,
        sinceRestartMs: 0,
        online: false,
      })
    ).toBe('a save or read under way')
    expect(wakeNudgeHoldReason({ ...clear, trigger, allowRestart: false, online: false })).toBe('just restarted')
    expect(wakeNudgeHoldReason({ ...clear, trigger, sinceRestartMs: 0, online: false })).toBe('just restarted')
    expect(wakeNudgeHoldReason({ ...clear, trigger, visible: false, online: true })).toBe('hidden or offline')
    expect(wakeNudgeHoldReason({ ...clear, trigger, visible: true, online: false })).toBe('hidden or offline')
  }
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
    'wake: away 3m 12s; no answer in 3.0 s; restart held (not an iPhone)'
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
})

test('wake nudge runner: alone() alone restarts once and logs follow-up; other, unknown, rejection, and 1,000 ms expiry each hold with no dispatch', async () => {
  // 1. alone() resolves 'alone' -> restarts once + follow-up read logs completion
  {
    const clock = fakeClock()
    const records: WakeNudgeFacts[] = []
    let history: WakeHistoryEntry[] = []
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
      onRecord: (f, trigger) => {
        records.push(f)
        history = appendWakeHistory(history, f, undefined, trigger)
      },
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
    expect(history[0]?.trigger, 'timer restart history trigger').toBe('timer')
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
    // expiry timer cleared; only the 60 s late-answer bound timer remains until settled or cancelled
    expect(clock.pendingTimers(), `${mode} leaves only late-answer timer`).toBe(1)
    runner.cancel()
    expect(clock.pendingTimers(), `${mode} clears late-answer timer on cancel`).toBe(0)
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
      // overdue expiry timer is cleared (only timer-triggered holds arm the 60 s late-answer timer)
      expect(clock.pendingTimers(), `${trigger} jump=${jumpMs} clears overdue expiry`).toBe(trigger == 'timer' ? 1 : 0)
      runner.cancel()
      expect(clock.pendingTimers(), `${trigger} jump=${jumpMs} clears remaining timers on cancel`).toBe(0)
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
  // ONE `held` record, zero dispatches, and zero follow-up reads; `not the phone's app` never calls
  // alone() and only logs a late answer after a timer hold, while `the restart is off` runs the dry
  // decision (calling alone() + waitForPendingWrites without dispatching)
  for (const [label, override, trigger, expectedReason, expectedLogs, expectedAlone] of [
    [
      'not phone app (timer)',
      { phoneApp: false },
      'timer',
      "not the phone's app",
      [
        'wake: away 1m; no answer in 3.0 s; restart held (not an iPhone)',
        'wake: the read failed 3.0 s after the wake (unavailable)',
      ],
      0,
    ],
    [
      'not phone app (unavailable)',
      { phoneApp: false },
      'unavailable',
      "not the phone's app",
      ['wake: away 1m; the read failed (unavailable); restart held (not an iPhone)'],
      0,
    ],
    [
      'default off (timer)',
      { restartOn: WAKE_NUDGE_RESTART },
      'timer',
      'the restart is off',
      [
        'wake: away 1m; no answer in 3.0 s; restart held (the restart is off)',
        'wake: the read failed 3.0 s after the wake (unavailable)',
        'wake: with the proposed write check it would have requested a restart',
      ],
      1,
    ],
    [
      'default off (unavailable)',
      { restartOn: WAKE_NUDGE_RESTART },
      'unavailable',
      'the restart is off',
      [
        'wake: away 1m; the read failed (unavailable); restart held (the restart is off)',
        'wake: with the proposed write check it would have requested a restart',
      ],
      1,
    ],
  ] as const) {
    const clock = fakeClock()
    const records: WakeNudgeFacts[] = []
    let history: WakeHistoryEntry[] = []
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
      onRecord: (f, tr) => {
        records.push(f)
        history = appendWakeHistory(history, f, undefined, tr)
      },
      onRestart: t => restarts.push(t),
      onLog: l => logs.push(l),
      followupRead: () => {
        followupCalls++
        return Promise.resolve()
      },
      waitForPendingWrites: () => Promise.resolve(),
    })
    runner.start(60_000, readDef.promise, true)
    if (trigger == 'timer') {
      clock.advance(3_000)
      readDef.reject({ code: 'unavailable' }) // later rejection logs late failure, never records a second outcome
      await flushMicrotasks()
    } else {
      readDef.reject({ code: 'unavailable' })
      await flushMicrotasks()
      clock.advance(3_000) // timer was cleared; must not record a second time
    }
    expect(aloneCalls, `${label}: alone() calls`).toBe(expectedAlone)
    expect(restarts, `${label}: no dispatch`).toEqual([])
    expect(followupCalls, `${label}: no follow-up read`).toBe(0)
    expect(records.length, `${label}: exactly one record`).toBe(1)
    expect(records[0].outcome, `${label}: held`).toBe('held')
    expect(records[0].reason, `${label}: reason`).toBe(expectedReason)
    expect('trigger' in records[0], `${label}: window._wake_nudge keeps shape`).toBe(false)
    expect(history[0]?.trigger, `${label}: history trigger`).toBe(trigger)
    expect(logs, `${label}: log lines`).toEqual([...expectedLogs])
    expect(clock.pendingTimers(), `${label}: no timers left`).toBe(0)
  }
})

test('wake nudge runner: unavailable fast path (when restartOn) asks alone() and logs follow-up timeout or drops follow-up on cancel', async () => {
  const clock = fakeClock()
  const records: WakeNudgeFacts[] = []
  const measures: WakeNudgeMeasure[] = []
  let history: WakeHistoryEntry[] = []
  const restarts: number[] = []
  const logs: string[] = []
  let publishes = 0
  let aloneCalls = 0
  const aloneDef = deferred<WakeNudgeAloneState>()
  const readDef = deferred<void>()
  const followDef = deferred<void>()
  const runner = createWakeNudgeRunner({
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    restartFacts: phoneClear,
    alone: () => {
      aloneCalls++
      return aloneDef.promise
    },
    onRecord: (f, tr) => {
      records.push(f)
      history = appendWakeHistory(history, f, undefined, tr)
    },
    onMeasure: m => measures.push(m),
    onRestart: t => restarts.push(t),
    onLog: l => logs.push(l),
    onPublish: () => publishes++,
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
  expect(history[0]?.trigger, 'unavailable restart history trigger').toBe('unavailable')
  expect(logs[0]).toBe('wake: away 3m 12s; the read failed (unavailable); restart requested')
  expect(publishes).toBe(1)
  // 20,000 ms follow-up timeout logs second line, records late timeout at 20,020 ms, and republishes
  clock.advance(20_000)
  expect(logs[1]).toBe('wake: the read after the restart has not completed in 20 s')
  expect(measures).toEqual([{ time: 100_000, hidden_ms: 192_000, late: { outcome: 'timeout', ms: 20_020 } }])
  expect(publishes).toBe(2)
  expect(restarts.length).toBe(1)
  // cancelling a follow-up drops it silently
  const follow2 = deferred<void>()
  const logs2: string[] = []
  const measures2: WakeNudgeMeasure[] = []
  let publishes2 = 0
  const runner2 = createWakeNudgeRunner({
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    restartFacts: phoneClear,
    alone: () => Promise.resolve('alone'),
    onRecord: () => {},
    onMeasure: m => measures2.push(m),
    onRestart: () => {},
    onLog: l => logs2.push(l),
    onPublish: () => publishes2++,
    followupRead: () => follow2.promise,
  })
  const r2 = deferred<void>()
  runner2.start(60_000, r2.promise, true)
  r2.reject({ code: 'unavailable' })
  await flushMicrotasks()
  expect(logs2.length).toBe(1)
  expect(publishes2).toBe(1)
  runner2.cancel()
  follow2.resolve()
  clock.advance(20_000)
  await flushMicrotasks()
  expect(logs2.length, 'cancelled follow-up logs nothing').toBe(1)
  expect(measures2, 'cancelled follow-up records nothing').toEqual([])
  expect(publishes2, 'cancelled follow-up publishes nothing').toBe(1)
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

test('wake nudge runner: 30-minute timer wake restarts once (switch on), runs dry query + bounded wait (switch off), ignores late read settlement/rejection, honors cancel(), and remaining guards still hold unavailable', async () => {
  // 1. After a 30-minute hide (switch on), timer wake restarts once; late read settlement or
  //    rejection after the restart dispatches and records nothing more
  for (const lateEnd of ['resolve', 'unavailable', 'permission-denied'] as const) {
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
    runner.start(1_800_000, readDef.promise, true)
    clock.advance(3_000)
    await flushMicrotasks()
    expect(aloneCalls, `${lateEnd}: alone() called once`).toBe(1)
    expect(restarts, `${lateEnd}: restarted once at 3 s`).toEqual([103_000])
    expect(records).toEqual([{ time: 100_000, hidden_ms: 1_800_000, ms: 3_000, outcome: 'restart' }])
    expect(logs).toEqual(['wake: away 30m; no answer in 3.0 s; restart requested'])

    clock.advance(500)
    if (lateEnd == 'resolve') readDef.resolve()
    else readDef.reject({ code: lateEnd })
    await flushMicrotasks()
    expect(aloneCalls, `${lateEnd}: late settlement triggers no second alone()`).toBe(1)
    expect(restarts, `${lateEnd}: late settlement dispatches nothing more`).toEqual([103_000])
    expect(records.length, `${lateEnd}: late settlement records nothing more`).toBe(1)
    expect(logs.length, `${lateEnd}: late settlement logs nothing more`).toBe(1)
  }

  // 2. After a 30-minute hide (switch off), timer wake runs the dry lock query and bounded 250 ms wait
  for (const waitMode of ['resolve', 'timeout'] as const) {
    const readDef = deferred<void>()
    const aloneDef = deferred<WakeNudgeAloneState>()
    const waitDef = deferred<void>()
    const h = makeMeasureHarness({
      alone: () => aloneDef.promise,
      wait: () => waitDef.promise,
    })
    h.runner.start(1_800_000, readDef.promise, true)
    h.clock.advance(3_000)
    await flushMicrotasks()
    expect(h.aloneCalls(), `${waitMode}: dry lock query started`).toBe(1)
    expect(h.waitCalls(), `${waitMode}: wait starts only after alone()`).toBe(0)
    h.clock.advance(40)
    aloneDef.resolve('alone')
    await flushMicrotasks()
    expect(h.waitCalls(), `${waitMode}: bounded write wait started`).toBe(1)
    if (waitMode == 'resolve') {
      h.clock.advance(60)
      waitDef.resolve()
      await flushMicrotasks()
      expect(h.measures[0]?.dry).toEqual({ trigger: 'timer', outcome: 'restart', ms: 100 })
      expect(h.logs[1]).toBe('wake: with the proposed write check it would have requested a restart')
    } else {
      h.clock.advance(250)
      await flushMicrotasks()
      expect(h.measures[0]?.dry).toEqual({
        trigger: 'timer',
        outcome: 'held',
        reason: 'could not confirm pending writes cleared',
        ms: 290,
      })
      expect(h.logs[1]).toBe(
        'wake: with the proposed write check it would have held (could not confirm pending writes cleared)'
      )
    }
    expect(h.restarts, `${waitMode}: switch off dispatches nothing`).toEqual([])
    expect(h.followupCalls(), `${waitMode}: switch off starts no follow-up`).toBe(0)
    h.runner.cancel()
    expect(h.clock.pendingTimers()).toBe(0)
  }

  // 3. cancel() prevents both a stale 3 s timer and a stale unavailable rejection from restarting
  for (const mode of ['timer', 'unavailable'] as const) {
    const clock = fakeClock()
    const records: WakeNudgeFacts[] = []
    const restarts: number[] = []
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
    })
    runner.start(1_800_000, readDef.promise, true)
    runner.cancel()
    if (mode == 'timer') clock.advance(10_000)
    else readDef.reject({ code: 'unavailable' })
    await flushMicrotasks()
    expect(aloneCalls, `${mode}: cancelled attempt never queries locks`).toBe(0)
    expect(restarts, `${mode}: cancelled attempt never restarts`).toEqual([])
    expect(records, `${mode}: cancelled attempt records nothing`).toEqual([])
    expect(clock.pendingTimers(), `${mode}: no timers left`).toBe(0)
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
  for (const [thrown, expected, expectedCode] of [
    [{ code: 'failed-precondition' }, 'wake: the read after the restart failed (failed-precondition)', 'failed-precondition'],
    [new Error('boom'), 'wake: the read after the restart failed (unknown)', undefined],
  ] as const) {
    const clock = fakeClock()
    const records: WakeNudgeFacts[] = []
    const measures: WakeNudgeMeasure[] = []
    const restarts: number[] = []
    const logs: string[] = []
    let publishes = 0
    const runner = createWakeNudgeRunner({
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      restartFacts: phoneClear,
      alone: () => Promise.resolve('alone'),
      onRecord: f => records.push(f),
      onMeasure: m => measures.push(m),
      onRestart: t => restarts.push(t),
      onLog: l => logs.push(l),
      onPublish: () => publishes++,
      followupRead: () => {
        throw thrown
      },
    })
    runner.start(192_000, deferred().promise, true)
    clock.advance(3_000)
    await flushMicrotasks()
    expect(restarts).toEqual([103_000])
    expect(records).toEqual([{ time: 100_000, hidden_ms: 192_000, ms: 3_000, outcome: 'restart' }])
    expect(measures).toEqual([{ time: 100_000, hidden_ms: 192_000, late: { outcome: 'error', ms: 3_000, code: expectedCode } }])
    expect(publishes, 'synchronous throw yields one combined publication').toBe(1)
    expect(logs).toEqual(['wake: away 3m 12s; no answer in 3.0 s; restart requested', expected])
    expect(clock.pendingTimers()).toBe(0)
  }
})
const phoneOff = (): WakeNudgeSyncFacts => ({
  ...phoneClear(),
  restartOn: false,
})

test('wake measure: formatWakeLateLog and formatWakeDryLog produce the exact diagnostic lines', () => {
  expect(WAKE_NUDGE_LATE_TIMEOUT_MS).toBe(60_000)
  expect(WAKE_NUDGE_PENDING_WRITES_TIMEOUT_MS).toBe(250)
  expect(formatWakeLateLog({ outcome: 'ok', ms: 12_400 })).toBe('wake: the server answered 12.4 s after the wake')
  expect(formatWakeLateLog({ outcome: 'error', ms: 12_400, code: 'unavailable' })).toBe(
    'wake: the read failed 12.4 s after the wake (unavailable)'
  )
  expect(formatWakeLateLog({ outcome: 'error', ms: 12_400 })).toBe('wake: the read failed 12.4 s after the wake (unknown)')
  expect(formatWakeLateLog({ outcome: 'timeout', ms: 60_000 })).toBe('wake: no answer 60 s after the wake')
  expect(formatWakeDryLog({ trigger: 'timer', outcome: 'restart', ms: 12 })).toBe(
    'wake: with the proposed write check it would have requested a restart'
  )
  expect(formatWakeDryLog({ trigger: 'timer', outcome: 'answered_first', ms: 5 })).toBe(
    'wake: with the proposed write check it would not have restarted (the server answered first)'
  )
  expect(formatWakeDryLog({ trigger: 'timer', outcome: 'read_failed', code: 'permission-denied', ms: 100 })).toBe(
    'wake: with the proposed write check it would not have restarted (the read failed: permission-denied)'
  )
  expect(formatWakeDryLog({ trigger: 'timer', outcome: 'read_failed', ms: 100 })).toBe(
    'wake: with the proposed write check it would not have restarted (the read failed: unknown)'
  )
  expect(
    formatWakeDryLog({ trigger: 'timer', outcome: 'held', reason: 'could not confirm pending writes cleared', ms: 250 })
  ).toBe('wake: with the proposed write check it would have held (could not confirm pending writes cleared)')
  expect(formatWakeDryLog({ trigger: 'unavailable', outcome: 'held', reason: 'a save or read under way', ms: 0 })).toBe(
    'wake: with the proposed write check it would have held (a save or read under way)'
  )
  expect(formatWakeDryLog({ trigger: 'timer', outcome: 'held', reason: "not the phone's app", ms: 0 })).toBe(
    'wake: with the proposed write check it would have held (not an iPhone)'
  )
})

type PublishSnap = {
  records: number
  measures: number
  restarts: number
  followups: number
  dry?: WakeNudgeDryResult['outcome']
  late?: WakeNudgeLateResult['outcome']
}

function makeMeasureHarness(opts?: {
  now?: (clockNow: number) => number
  facts?: () => WakeNudgeSyncFacts
  alone?: () => Promise<WakeNudgeAloneState>
  followup?: () => Promise<unknown>
  wait?: (() => Promise<unknown>) | null
  ownWriteAge?: () => number | undefined
  onPublish?: () => void
}) {
  const clock = fakeClock()
  const now = () => (opts?.now ? opts.now(clock.now()) : clock.now())
  const records: WakeNudgeFacts[] = []
  const measures: WakeNudgeMeasure[] = []
  const restarts: number[] = []
  const logs: string[] = []
  const publishes: PublishSnap[] = []
  let aloneCalls = 0
  let waitCalls = 0
  let followupCalls = 0
  const runner = createWakeNudgeRunner({
    now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    restartFacts: opts?.facts ?? phoneOff,
    alone: () => {
      aloneCalls++
      return opts?.alone ? opts.alone() : Promise.resolve('alone')
    },
    onRecord: f => records.push(f),
    onMeasure: m => measures.push(m),
    onRestart: t => restarts.push(t),
    onLog: l => logs.push(l),
    onPublish: () => {
      const last = measures.at(-1)
      publishes.push({
        records: records.length,
        measures: measures.length,
        restarts: restarts.length,
        followups: followupCalls,
        ...(last?.dry ? { dry: last.dry.outcome } : {}),
        ...(last?.late ? { late: last.late.outcome } : {}),
      })
      opts?.onPublish?.()
    },
    followupRead: () => {
      followupCalls++
      return opts?.followup ? opts.followup() : Promise.resolve()
    },
    ...(opts?.wait === null
      ? {}
      : {
          waitForPendingWrites: () => {
            waitCalls++
            return opts?.wait ? opts.wait() : Promise.resolve()
          },
        }),
    ...(opts?.ownWriteAge ? { ownWriteAge: opts.ownWriteAge } : {}),
  })
  return {
    clock,
    now,
    records,
    measures,
    restarts,
    logs,
    publishes,
    runner,
    aloneCalls: () => aloneCalls,
    waitCalls: () => waitCalls,
    followupCalls: () => followupCalls,
  }
}

test('wake measure A: late answer after a timer hold logs once (answered, failed with code, 60 s bound), drops on cancel or newer attempt, and stays silent for ok/error/restart', async () => {
  const nonPhone = () => ({ ...phoneOff(), phoneApp: false })

  // 1. Answered at 12.4 s after wake (non-phone device): logs once, clears 60 s timer, never logs a second line
  {
    const readDef = deferred<void>()
    const h = makeMeasureHarness({ facts: nonPhone })
    h.runner.start(120_000, readDef.promise, true)
    h.clock.advance(3_000)
    expect(h.logs).toEqual(['wake: away 2m; no answer in 3.0 s; restart held (not an iPhone)'])
    expect(h.publishes, 'non-dry hold publishes at once').toEqual([
      { records: 1, measures: 0, restarts: 0, followups: 0 },
    ])
    expect(h.clock.pendingTimers()).toBe(1)
    h.clock.advance(9_400) // 12.4 s since wake start
    readDef.resolve()
    await flushMicrotasks()
    expect(h.logs).toEqual([
      'wake: away 2m; no answer in 3.0 s; restart held (not an iPhone)',
      'wake: the server answered 12.4 s after the wake',
    ])
    expect(h.publishes, 'late answer publishes again').toEqual([
      { records: 1, measures: 0, restarts: 0, followups: 0 },
      { records: 1, measures: 1, restarts: 0, followups: 0, late: 'ok' },
    ])
    expect(h.measures).toEqual([{ time: 100_000, hidden_ms: 120_000, late: { outcome: 'ok', ms: 12_400 } }])
    expect(h.measures[0].time).toBe(h.records[0].time)
    expect(h.clock.pendingTimers()).toBe(0)
    h.clock.advance(120_000) // past 60 s: must NOT log a second line
    expect(h.logs.length).toBe(2)
    expect(h.restarts).toEqual([])
    expect(h.followupCalls()).toBe(0)
  }

  // 2. Failed with error code (and unknown fallback): logs once from attempt start, clears 60 s timer
  for (const [err, codeLabel, expectedCode] of [
    [{ code: 'unavailable' }, 'unavailable', 'unavailable'],
    [{ code: 'permission-denied' }, 'permission-denied', 'permission-denied'],
    [new Error('boom'), 'unknown', undefined],
  ] as const) {
    const readDef = deferred<void>()
    const h = makeMeasureHarness({ facts: nonPhone })
    h.runner.start(120_000, readDef.promise, true)
    h.clock.advance(3_000)
    h.clock.advance(9_400) // 12.4 s since attempt start
    readDef.reject(err)
    await flushMicrotasks()
    expect(h.logs).toEqual([
      'wake: away 2m; no answer in 3.0 s; restart held (not an iPhone)',
      `wake: the read failed 12.4 s after the wake (${codeLabel})`,
    ])
    expect(h.measures).toEqual([{ time: 100_000, hidden_ms: 120_000, late: { outcome: 'error', ms: 12_400, code: expectedCode } }])
    expect(h.clock.pendingTimers()).toBe(0)
    h.clock.advance(120_000)
    expect(h.logs.length).toBe(2)
    expect(h.restarts).toEqual([])
    expect(h.followupCalls()).toBe(0)
  }

  // 3. 60-second bound counts from attempt start; after timeout, late resolve or reject logs nothing more
  for (const afterTimeout of ['resolve', 'reject'] as const) {
    const readDef = deferred<void>()
    const h = makeMeasureHarness({ facts: nonPhone })
    h.runner.start(120_000, readDef.promise, true)
    h.clock.advance(3_000)
    h.clock.advance(56_999) // 59.999 s after wake: still waiting
    expect(h.logs.length).toBe(1)
    h.clock.advance(1) // 60.000 s after wake
    expect(h.logs).toEqual([
      'wake: away 2m; no answer in 3.0 s; restart held (not an iPhone)',
      'wake: no answer 60 s after the wake',
    ])
    expect(h.measures).toEqual([{ time: 100_000, hidden_ms: 120_000, late: { outcome: 'timeout', ms: 60_000 } }])
    expect(h.clock.pendingTimers()).toBe(0)
    h.clock.advance(5_000)
    if (afterTimeout == 'resolve') readDef.resolve()
    else readDef.reject({ code: 'unavailable' })
    await flushMicrotasks()
    expect(h.logs.length, `no second line after 60 s timeout (${afterTimeout})`).toBe(2)
    expect(h.restarts).toEqual([])
    expect(h.followupCalls()).toBe(0)
  }

  // 4. Newer attempt drops old attempt's late line and clears its 60 s timer silently
  {
    const first = deferred<void>()
    const second = deferred<void>()
    const h = makeMeasureHarness({ facts: nonPhone })
    h.runner.start(120_000, first.promise, true)
    h.clock.advance(3_000)
    h.clock.advance(2_000)
    h.runner.start(60_000, second.promise, true) // starts at t = 105_000
    first.resolve()
    await flushMicrotasks()
    expect(h.logs.length, 'old read settling during newer attempt logs nothing').toBe(1)
    expect(h.measures).toEqual([])
    h.clock.advance(500)
    second.resolve()
    await flushMicrotasks()
    expect(h.logs).toEqual([
      'wake: away 2m; no answer in 3.0 s; restart held (not an iPhone)',
      'wake: away 1m; the server answered in 0.5 s',
    ])
    h.clock.advance(60_000)
    expect(h.logs.length, 'old 60 s timer was cleared').toBe(2)
    expect(h.clock.pendingTimers()).toBe(0)
    expect(h.restarts).toEqual([])
    expect(h.followupCalls()).toBe(0)
  }

  // 5. cancel() drops the pending late line and clears its 60 s timer silently
  {
    const readDef = deferred<void>()
    const h = makeMeasureHarness({ facts: nonPhone })
    h.runner.start(120_000, readDef.promise, true)
    h.clock.advance(3_000)
    expect(h.clock.pendingTimers()).toBe(1)
    h.runner.cancel()
    expect(h.clock.pendingTimers()).toBe(0)
    h.clock.advance(5_000)
    readDef.resolve()
    await flushMicrotasks()
    h.clock.advance(60_000)
    expect(h.logs.length, 'cancelled late watch logs nothing').toBe(1)
    expect(h.measures).toEqual([])
    expect(h.restarts).toEqual([])
    expect(h.followupCalls()).toBe(0)
  }

  // 6. No late line when attempt ended ok, error, or restart
  for (const mode of ['ok', 'error', 'restart'] as const) {
    const readDef = deferred<void>()
    const h = makeMeasureHarness({ facts: phoneClear })
    h.runner.start(120_000, readDef.promise, true)
    if (mode == 'ok') {
      h.clock.advance(200)
      readDef.resolve()
      await flushMicrotasks()
      expect(h.publishes, 'ok: publishes once in same task').toEqual([
        { records: 1, measures: 0, restarts: 0, followups: 0 },
      ])
    } else if (mode == 'error') {
      h.clock.advance(200)
      readDef.reject({ code: 'permission-denied' })
      await flushMicrotasks()
      expect(h.publishes, 'error: publishes once in same task').toEqual([
        { records: 1, measures: 0, restarts: 0, followups: 0 },
      ])
    } else {
      h.clock.advance(3_000)
      await flushMicrotasks()
      expect(h.publishes, 'restart publishes at restart and again at follow-up').toEqual([
        { records: 1, measures: 0, restarts: 1, followups: 1 },
        { records: 1, measures: 1, restarts: 1, followups: 1, late: 'ok' },
      ])
      h.clock.advance(5_000)
      readDef.resolve() // original read settling after restart must NOT log a late line or republish
      await flushMicrotasks()
    }
    h.clock.advance(120_000)
    expect(
      h.logs.filter(l => l.includes('after the wake')),
      `${mode}: no held-wake late line`
    ).toEqual([])
    if (mode != 'restart') {
      expect(h.measures, `${mode}: no late measure`).toEqual([])
      expect(h.restarts).toEqual([])
      expect(h.followupCalls()).toBe(0)
      expect(h.publishes.length, `${mode}: still one publish after 120 s`).toBe(1)
    } else {
      expect(h.measures, 'restart records follow-up late only, unaffected by original read').toEqual([
        { time: 100_000, hidden_ms: 120_000, late: { outcome: 'ok', ms: 3_000 } },
      ])
      expect(h.publishes.length, 'no extra publish after original read or 120 s').toBe(2)
    }
    expect(h.clock.pendingTimers()).toBe(0)
  }
})

test('wake measure B: dry decision mirrors every refusing reason on both triggers, handles alone() outcomes, read-first, cancel/supersede, and stays off outside phone or with switch on', async () => {
  // 1. Every synchronous refusal for BOTH triggers: logs dry held line, zero alone() and zero waitForPendingWrites() calls
  const syncCases: [string, Partial<WakeNudgeSyncFacts>, boolean, 'timer' | 'unavailable', string][] = [
    ['serverOpsInFlight (timer)', { serverOpsInFlight: 1 }, true, 'timer', 'a save or read under way'],
    ['serverOpsInFlight (unavailable)', { serverOpsInFlight: 1 }, true, 'unavailable', 'a save or read under way'],
    ['hiddenOwes (timer)', { hiddenOwes: true }, true, 'timer', 'a save or read under way'],
    ['hiddenOwes (unavailable)', { hiddenOwes: true }, true, 'unavailable', 'a save or read under way'],
    ['allowRestart false (timer)', {}, false, 'timer', 'just restarted'],
    ['allowRestart false (unavailable)', {}, false, 'unavailable', 'just restarted'],
    ['cooldown (timer)', { sinceRestartMs: 9_999 }, true, 'timer', 'just restarted'],
    ['cooldown (unavailable)', { sinceRestartMs: 9_999 }, true, 'unavailable', 'just restarted'],
    ['hidden (timer)', { visible: false }, true, 'timer', 'hidden or offline'],
    ['hidden (unavailable)', { visible: false }, true, 'unavailable', 'hidden or offline'],
    ['offline (timer)', { online: false }, true, 'timer', 'hidden or offline'],
    ['offline (unavailable)', { online: false }, true, 'unavailable', 'hidden or offline'],
  ]
  for (const [label, override, allowRestart, trigger, expectedReason] of syncCases) {
    const readDef = deferred<void>()
    const h = makeMeasureHarness({ facts: () => ({ ...phoneOff(), ...override }), ownWriteAge: () => 9_000 })
    h.runner.start(120_000, readDef.promise, allowRestart)
    if (trigger == 'timer') h.clock.advance(3_000)
    else {
      readDef.reject({ code: 'unavailable' })
      await flushMicrotasks()
    }
    expect(h.aloneCalls(), `${label}: no lock query`).toBe(0)
    expect(h.waitCalls(), `${label}: no pending-writes wait`).toBe(0)
    expect(h.restarts, `${label}: no restart`).toEqual([])
    expect(h.followupCalls(), `${label}: no follow-up`).toBe(0)
    expect(h.logs[1], `${label}: dry line`).toBe(`wake: with the proposed write check it would have held (${expectedReason})`)
    expect(h.measures[0]?.dry, `${label}: measure.dry`).toEqual({
      trigger,
      outcome: 'held',
      reason: expectedReason,
      ms: 0,
    })
    expect(h.publishes, `${label}: sync dry hold publishes once after dry`).toEqual([
      { records: 1, measures: 1, restarts: 0, followups: 0, dry: 'held' },
    ])
    h.runner.cancel()
    expect(h.publishes.length, `${label}: cancel after endDry adds no publish`).toBe(1)
    expect(h.clock.pendingTimers()).toBe(0)
  }

  // 2. After a 30-minute hide, BOTH triggers reach alone + wait -> would have requested a restart
  for (const trigger of ['timer', 'unavailable'] as const) {
    const readDef = deferred<void>()
    const h = makeMeasureHarness()
    h.runner.start(1_800_000, readDef.promise, true)
    if (trigger == 'timer') h.clock.advance(3_000)
    else readDef.reject({ code: 'unavailable' })
    await flushMicrotasks()
    expect(h.logs, `${trigger} 30m dry restart`).toEqual([
      trigger == 'timer'
        ? 'wake: away 30m; no answer in 3.0 s; restart held (the restart is off)'
        : 'wake: away 30m; the read failed (unavailable); restart held (the restart is off)',
      'wake: with the proposed write check it would have requested a restart',
    ])
    expect(h.restarts).toEqual([])
    expect(h.followupCalls()).toBe(0)
    h.runner.cancel()
    expect(h.clock.pendingTimers()).toBe(0)
  }

  // 3. alone() outcomes on both triggers: other, unknown, rejected, thrown, timer expiry (1,000 ms), clock jump past/at 1,000 ms and negative
  for (const trigger of ['timer', 'unavailable'] as const) {
    const aloneCases: [string, 'other' | 'unknown' | 'reject' | 'throw' | 'expire' | 'jump1000' | 'jump1500' | 'jumpNeg', string][] = [
      ['other', 'other', 'another window'],
      ['unknown', 'unknown', 'other windows unknown'],
      ['reject', 'reject', 'other windows unknown'],
      ['throw', 'throw', 'other windows unknown'],
      ['expire', 'expire', 'other windows unknown'],
      ['jump1000', 'jump1000', 'other windows unknown'],
      ['jump1500', 'jump1500', 'other windows unknown'],
      ['jumpNeg', 'jumpNeg', 'other windows unknown'],
    ]
    for (const [label, mode, expectedReason] of aloneCases) {
      const aloneDef = deferred<WakeNudgeAloneState>()
      const readDef = deferred<void>()
      const h = makeMeasureHarness({
        alone: () => {
          if (mode == 'throw') throw new Error('locks threw')
          return aloneDef.promise
        },
        ownWriteAge: () => 9_000,
      })
      h.runner.start(120_000, readDef.promise, true)
      if (trigger == 'timer') h.clock.advance(3_000)
      else {
        readDef.reject({ code: 'unavailable' })
        await flushMicrotasks()
      }
      if (mode == 'other' || mode == 'unknown') {
        aloneDef.resolve(mode)
        await flushMicrotasks()
      } else if (mode == 'reject') {
        aloneDef.reject(new Error('locks rejected'))
        await flushMicrotasks()
      } else if (mode == 'expire') {
        h.clock.advance(999)
        expect(h.logs.length, `${trigger}/${label}: not expired at 999 ms`).toBe(1)
        h.clock.advance(1)
        aloneDef.resolve('alone')
        await flushMicrotasks()
      } else if (mode == 'jump1000' || mode == 'jump1500' || mode == 'jumpNeg') {
        h.clock.jump(mode == 'jump1000' ? 1_000 : mode == 'jump1500' ? 1_500 : -10)
        aloneDef.resolve('alone')
        await flushMicrotasks()
      }
      expect(h.waitCalls(), `${trigger}/${label}: no wait after alone refusal`).toBe(0)
      expect(h.restarts, `${trigger}/${label}: no restart`).toEqual([])
      expect(h.followupCalls(), `${trigger}/${label}: no follow-up`).toBe(0)
      expect(h.logs[1], `${trigger}/${label}: dry held line`).toBe(
        `wake: with the proposed write check it would have held (${expectedReason})`
      )
      expect('beat' in h.measures[0]!.dry! || 'prior' in h.measures[0]!.dry!, `${trigger}/${label}: no beat/prior`).toBe(false)
      h.runner.cancel()
      expect(h.clock.pendingTimers()).toBe(0)
    }
  }

  // 4. Fresh facts rechecked after alone() resolves 'alone' (server op starts while alone() is open -> held, no wait)
  {
    const facts = phoneOff()
    const aloneDef = deferred<WakeNudgeAloneState>()
    const h = makeMeasureHarness({ facts: () => facts, alone: () => aloneDef.promise })
    h.runner.start(120_000, deferred().promise, true)
    h.clock.advance(3_000)
    facts.serverOpsInFlight = 1
    aloneDef.resolve('alone')
    await flushMicrotasks()
    expect(h.waitCalls()).toBe(0)
    expect(h.restarts).toEqual([])
    expect(h.followupCalls()).toBe(0)
    expect(h.logs[1]).toBe('wake: with the proposed write check it would have held (a save or read under way)')
    h.runner.cancel()
  }

  // 5. Original read succeeding before dry decision completes (both during alone() and during waitForPendingWrites())
  for (const stage of ['during_alone', 'during_wait'] as const) {
    const readDef = deferred<void>()
    const aloneDef = deferred<WakeNudgeAloneState>()
    const waitDef = deferred<void>()
    const h = makeMeasureHarness({ alone: () => aloneDef.promise, wait: () => waitDef.promise, ownWriteAge: () => 9_000 })
    h.runner.start(120_000, readDef.promise, true)
    h.clock.advance(3_000)
    if (stage == 'during_wait') {
      h.clock.advance(50)
      aloneDef.resolve('alone')
      await flushMicrotasks()
    }
    expect(h.publishes, `${stage}: zero early publish while dry open`).toEqual([])
    h.clock.advance(50)
    readDef.resolve()
    await flushMicrotasks()
    // Resolving alone/wait afterwards must NOT log another dry line
    aloneDef.resolve('alone')
    waitDef.resolve()
    await flushMicrotasks()
    const expectedSec = stage == 'during_wait' ? '3.1' : '3.0'
    expect(h.logs, `${stage}: held, late answer, and answered-first dry line`).toEqual([
      'wake: away 2m; no answer in 3.0 s; restart held (the restart is off)',
      `wake: the server answered ${expectedSec} s after the wake`,
      'wake: with the proposed write check it would not have restarted (the server answered first)',
    ])
    expect(h.publishes, `${stage}: answered_first publishes once with both late and dry`).toEqual([
      { records: 1, measures: 2, restarts: 0, followups: 0, dry: 'answered_first', late: 'ok' },
    ])
    expect(h.measures.at(-1)?.dry?.outcome).toBe('answered_first')
    expect('beat' in h.measures.at(-1)!.dry! || 'prior' in h.measures.at(-1)!.dry!, `${stage}: no beat/prior`).toBe(false)
    expect(h.measures.at(-1)?.late?.outcome).toBe('ok')
    expect(h.clock.pendingTimers(), `${stage}: all timers cleared`).toBe(0)
    expect(h.restarts).toEqual([])
    expect(h.followupCalls()).toBe(0)
  }

  // 6. Cancel before record publishes nothing; newer attempt and cancel() drop pending dry silently and flush once
  {
    const h = makeMeasureHarness()
    h.runner.start(120_000, deferred().promise, true)
    h.clock.advance(1_000)
    h.runner.cancel()
    expect(h.publishes, 'cancel before record publishes nothing').toEqual([])
  }
  for (const action of ['cancel', 'supersede'] as const) {
    const alone1 = deferred<WakeNudgeAloneState>()
    const h = makeMeasureHarness({ alone: () => alone1.promise })
    h.runner.start(120_000, deferred().promise, true)
    h.clock.advance(3_000)
    expect(h.publishes, `${action}: deferred while alone() pending`).toEqual([])
    if (action == 'cancel') {
      h.runner.cancel()
      h.runner.cancel() // second cancel must not duplicate publish
    } else h.runner.start(60_000, Promise.resolve(), true)
    alone1.resolve('alone')
    await flushMicrotasks()
    h.clock.advance(5_000)
    expect(
      h.logs.filter(l => l.startsWith('wake: with the proposed write check')),
      `${action}: dropped dry line`
    ).toEqual([])
    expect(h.measures, `${action}: no measure emitted`).toEqual([])
    expect(h.publishes, `${action}: flushes recorded wake once`).toEqual(
      action == 'cancel'
        ? [{ records: 1, measures: 0, restarts: 0, followups: 0 }]
        : [
            { records: 1, measures: 0, restarts: 0, followups: 0 },
            { records: 2, measures: 0, restarts: 0, followups: 0 },
          ]
    )
    expect(h.restarts).toEqual([])
    expect(h.followupCalls()).toBe(0)
    expect(h.clock.pendingTimers()).toBe(0)
  }

  // 7. NO dry line when reason is "not the phone's app" OR when switch is on (`restartOn: true`)
  for (const [label, factsOverride, trigger] of [
    ['not phone app (timer)', { phoneApp: false, restartOn: false }, 'timer'],
    ['not phone app (unavailable)', { phoneApp: false, restartOn: false }, 'unavailable'],
    ['switch on held (timer)', { phoneApp: true, restartOn: true, serverOpsInFlight: 1 }, 'timer'],
    ['switch on held (unavailable)', { phoneApp: true, restartOn: true, serverOpsInFlight: 1 }, 'unavailable'],
  ] as const) {
    const readDef = deferred<void>()
    const h = makeMeasureHarness({ facts: () => ({ ...phoneClear(), ...factsOverride }) })
    h.runner.start(120_000, readDef.promise, true)
    if (trigger == 'timer') h.clock.advance(3_000)
    else {
      readDef.reject({ code: 'unavailable' })
      await flushMicrotasks()
    }
    expect(h.aloneCalls(), `${label}: no alone()`).toBe(0)
    expect(h.waitCalls(), `${label}: no wait`).toBe(0)
    expect(
      h.logs.filter(l => l.startsWith('wake: with the proposed write check')),
      `${label}: no dry line`
    ).toEqual([])
    expect(h.measures, `${label}: no dry measure`).toEqual([])
    expect(h.restarts).toEqual([])
    expect(h.followupCalls()).toBe(0)
    h.runner.cancel()
  }
})

test('wake measure C: waitForPendingWrites inside dry decision (within 250 ms, timeout, reject, throw, 1 s total limit, no stacking, old wait isolated)', async () => {
  // 1. Resolved inside 250 ms (249 ms) on both triggers -> would have requested a restart; zero real restarts/follow-ups
  for (const trigger of ['timer', 'unavailable'] as const) {
    const waitDef = deferred<void>()
    const readDef = deferred<void>()
    const h = makeMeasureHarness({ wait: () => waitDef.promise, ownWriteAge: () => 9_000 })
    h.runner.start(120_000, readDef.promise, true)
    if (trigger == 'timer') h.clock.advance(3_000)
    else readDef.reject({ code: 'unavailable' })
    await flushMicrotasks()
    h.clock.advance(249)
    waitDef.resolve()
    await flushMicrotasks()
    expect(h.logs[1], `${trigger}: resolved at 249 ms`).toBe(
      'wake: with the proposed write check it would have requested a restart'
    )
    expect(h.measures[0]?.dry).toEqual({ trigger, outcome: 'restart', ms: 249 })
    expect(h.restarts).toEqual([])
    expect(h.followupCalls()).toBe(0)
    h.runner.cancel()
    expect(h.clock.pendingTimers()).toBe(0)
  }

  // 2. Unresolved at 250 ms, rejected, thrown synchronously, and clock jumps (exact 250 ms, overdue, negative)
  for (const mode of ['timeout', 'reject', 'throw', 'jump250', 'jumpNeg'] as const) {
    const waitDef = deferred<void>()
    const h = makeMeasureHarness({
      wait: () => {
        if (mode == 'throw') throw new Error('wait threw')
        return waitDef.promise
      },
      ownWriteAge: () => 4_321.2,
    })
    h.runner.start(120_000, deferred().promise, true)
    h.clock.advance(3_000)
    await flushMicrotasks()
    if (mode == 'timeout') {
      h.clock.advance(249)
      expect(h.logs.length, 'still waiting at 249 ms').toBe(1)
      h.clock.advance(1)
      waitDef.resolve() // late resolution after 250 ms timeout logs nothing more
      await flushMicrotasks()
    } else if (mode == 'reject') {
      waitDef.reject(new Error('user changed'))
      await flushMicrotasks()
    } else if (mode == 'jump250' || mode == 'jumpNeg') {
      h.clock.jump(mode == 'jump250' ? 250 : -10)
      waitDef.resolve()
      await flushMicrotasks()
    }
    expect(h.logs, `${mode}: exact two lines`).toEqual([
      'wake: away 2m; no answer in 3.0 s; restart held (the restart is off)',
      'wake: with the proposed write check it would have held (could not confirm pending writes cleared)',
    ])
    expect(h.measures[0]?.dry?.outcome).toBe('held')
    if (h.measures[0]?.dry?.outcome == 'held') {
      expect(h.measures[0].dry.reason).toBe('could not confirm pending writes cleared')
      expect(h.measures[0].dry.beat, `${mode}: beat recorded`).toBe(4_321)
      expect('prior' in h.measures[0].dry, `${mode}: no prior`).toBe(false)
    }
    expect(h.restarts).toEqual([])
    expect(h.followupCalls()).toBe(0)
    h.runner.cancel()
    expect(h.clock.pendingTimers()).toBe(0)
  }

  // 3. One-second total limit from the lock query bounds the wait (alone takes 900 ms -> wait gets 100 ms, not 250 ms)
  for (const mode of ['within_total', 'timeout_total', 'jump_total'] as const) {
    const aloneDef = deferred<WakeNudgeAloneState>()
    const waitDef = deferred<void>()
    const h = makeMeasureHarness({ alone: () => aloneDef.promise, wait: () => waitDef.promise })
    h.runner.start(120_000, deferred().promise, true)
    h.clock.advance(3_000)
    h.clock.advance(900)
    aloneDef.resolve('alone')
    await flushMicrotasks()
    if (mode == 'within_total') {
      h.clock.advance(99) // total 999 ms, wait 99 ms -> valid
      waitDef.resolve()
      await flushMicrotasks()
      expect(h.logs[1]).toBe('wake: with the proposed write check it would have requested a restart')
    } else if (mode == 'timeout_total') {
      h.clock.advance(99)
      expect(h.logs.length, 'not yet expired at 999 ms total').toBe(1)
      h.clock.advance(1) // total 1,000 ms -> held with pending-writes reason, NOT other windows unknown
      waitDef.resolve()
      await flushMicrotasks()
      expect(h.logs[1]).toBe('wake: with the proposed write check it would have held (could not confirm pending writes cleared)')
    } else {
      h.clock.jump(100) // total 1,000 ms without firing timers
      waitDef.resolve()
      await flushMicrotasks()
      expect(h.logs[1]).toBe('wake: with the proposed write check it would have held (could not confirm pending writes cleared)')
    }
    expect(h.restarts).toEqual([])
    expect(h.followupCalls()).toBe(0)
    h.runner.cancel()
  }

  // 4. Fresh local facts rechecked after waitForPendingWrites resolves (new save starts during wait -> held)
  {
    const facts = phoneOff()
    const waitDef = deferred<void>()
    const h = makeMeasureHarness({ facts: () => facts, wait: () => waitDef.promise, ownWriteAge: () => 9_000 })
    h.runner.start(120_000, deferred().promise, true)
    h.clock.advance(3_000)
    await flushMicrotasks()
    facts.serverOpsInFlight = 1
    h.clock.advance(20)
    waitDef.resolve()
    await flushMicrotasks()
    expect(h.logs[1]).toBe('wake: with the proposed write check it would have held (a save or read under way)')
    expect(h.measures[0]?.dry).toEqual({ trigger: 'timer', outcome: 'held', reason: 'a save or read under way', ms: 20 })
    expect(h.restarts).toEqual([])
    expect(h.followupCalls()).toBe(0)
    h.runner.cancel()
  }

  // 5. While an earlier wait is unresolved, do not start a second wait (attempt gets the held line);
  //    an old wait resolving during a newer attempt decides nothing, and unlocks future waits once settled
  {
    const wait1 = deferred<void>()
    const wait3 = deferred<void>()
    const alone2 = deferred<WakeNudgeAloneState>()
    let aloneIdx = 0
    let waitIdx = 0
    let beatAge: number | undefined = 5_000
    const h = makeMeasureHarness({
      alone: () => (++aloneIdx == 3 ? alone2.promise : Promise.resolve('alone')),
      wait: () => (++waitIdx == 1 ? wait1.promise : wait3.promise),
      ownWriteAge: () => beatAge,
    })

    // Attempt 1 starts wait1 and times out at 250 ms while wait1 stays unresolved
    h.runner.start(120_000, deferred().promise, true)
    h.clock.advance(3_000)
    await flushMicrotasks()
    expect(h.waitCalls()).toBe(1)
    h.clock.advance(250)
    expect(h.logs[1]).toBe('wake: with the proposed write check it would have held (could not confirm pending writes cleared)')
    expect(h.measures[0]?.dry).toEqual({ trigger: 'timer', outcome: 'held', reason: 'could not confirm pending writes cleared', ms: 250, beat: 5_000 })

    // Attempt 2 while wait1 is STILL unresolved: must NOT start a second wait -> held immediately with prior: true
    beatAge = 8_250
    h.runner.start(120_000, deferred().promise, true)
    h.clock.advance(3_000)
    await flushMicrotasks()
    expect(h.waitCalls(), 'no second wait stacked while wait1 is outstanding').toBe(1)
    expect(h.logs[3]).toBe('wake: with the proposed write check it would have held (could not confirm pending writes cleared)')
    expect(h.measures[1]?.dry).toEqual({ trigger: 'timer', outcome: 'held', reason: 'could not confirm pending writes cleared', ms: 0, beat: 8_250, prior: true })

    // Attempt 3 starts and is waiting on alone2; wait1 resolves NOW -> must decide NOTHING for attempt 3
    h.runner.start(120_000, deferred().promise, true)
    h.clock.advance(3_000)
    wait1.resolve()
    await flushMicrotasks()
    expect(h.logs.length, 'old wait1 resolving during attempt 3 logs nothing').toBe(5)
    expect(h.waitCalls(), 'attempt 3 has not reached wait yet').toBe(1)

    // Now alone2 resolves: wait1 already settled, so attempt 3 CAN start a fresh wait3 and succeed
    alone2.resolve('alone')
    await flushMicrotasks()
    expect(h.waitCalls(), 'fresh wait started once old wait settled').toBe(2)
    expect(h.logs.length, 'attempt 3 waits on its own wait3, not old wait1').toBe(5)
    wait3.resolve()
    await flushMicrotasks()
    expect(h.logs[5]).toBe('wake: with the proposed write check it would have requested a restart')
    expect(h.restarts).toEqual([])
    expect(h.followupCalls()).toBe(0)
    h.runner.cancel()
    expect(h.clock.pendingTimers()).toBe(0)
  }

  // 6. Old wait started before cancel() still blocks stacking until it settles, and its late resolve decides nothing
  {
    const wait1 = deferred<void>()
    const h = makeMeasureHarness({ wait: () => wait1.promise })
    h.runner.start(120_000, deferred().promise, true)
    h.clock.advance(3_000)
    await flushMicrotasks()
    expect(h.waitCalls()).toBe(1)
    expect(h.publishes, 'deferred while waitForPendingWrites pending').toEqual([])
    h.runner.cancel() // wait1 still unresolved in SDK
    h.runner.cancel() // second cancel must not duplicate publish
    expect(h.publishes, 'cancel during wait flushes recorded wake once').toEqual([
      { records: 1, measures: 0, restarts: 0, followups: 0 },
    ])
    h.runner.start(120_000, deferred().promise, true)
    h.clock.advance(3_000)
    await flushMicrotasks()
    expect(h.waitCalls(), 'no second wait while cancelled attempt wait is still unresolved').toBe(1)
    expect(h.logs.at(-1)).toBe('wake: with the proposed write check it would have held (could not confirm pending writes cleared)')
    expect(h.measures.at(-1)?.dry).toEqual({ trigger: 'timer', outcome: 'held', reason: 'could not confirm pending writes cleared', ms: 0, prior: true })
    wait1.resolve()
    await flushMicrotasks()
    expect(h.logs.length, 'late resolution of old wait logs nothing').toBe(3)
    expect(h.restarts).toEqual([])
    expect(h.followupCalls()).toBe(0)
    h.runner.cancel()
    expect(h.publishes, 'prior dry hold publishes once; cancel after endDry adds none').toEqual([
      { records: 1, measures: 0, restarts: 0, followups: 0 },
      { records: 2, measures: 1, restarts: 0, followups: 0, dry: 'held' },
    ])
  }

  // 7. Phone app with switch off: dry decision finishes first (defers publish past both lock and
  //    write waits so publish cannot spoil waitForPendingWrites), then late answer republishes;
  //    unavailable rejection during either alone() or waitForPendingWrites logs late without early publish
  {
    const read1 = deferred<void>()
    const alone1 = deferred<WakeNudgeAloneState>()
    const wait1 = deferred<void>()
    const h = makeMeasureHarness({
      alone: () => alone1.promise,
      wait: () => wait1.promise,
    })
    h.runner.start(180_000, read1.promise, true)
    h.clock.advance(3_000)
    expect(h.publishes, 'no publish at onRecord while dry alone() open').toEqual([])
    alone1.resolve('alone')
    await flushMicrotasks()
    expect(h.publishes, 'no publish while dry waitForPendingWrites open').toEqual([])
    wait1.resolve()
    await flushMicrotasks()
    expect(h.logs).toEqual([
      'wake: away 3m; no answer in 3.0 s; restart held (the restart is off)',
      'wake: with the proposed write check it would have requested a restart',
    ])
    expect(h.publishes, 'publishes once at endDry without spoiling dry').toEqual([
      { records: 1, measures: 1, restarts: 0, followups: 0, dry: 'restart' },
    ])
    h.clock.advance(9_400)
    read1.resolve()
    await flushMicrotasks()
    expect(h.logs).toEqual([
      'wake: away 3m; no answer in 3.0 s; restart held (the restart is off)',
      'wake: with the proposed write check it would have requested a restart',
      'wake: the server answered 12.4 s after the wake',
    ])
    expect(h.publishes, 'late answer republishes').toEqual([
      { records: 1, measures: 1, restarts: 0, followups: 0, dry: 'restart' },
      { records: 1, measures: 2, restarts: 0, followups: 0, dry: 'restart', late: 'ok' },
    ])
    expect(h.measures.at(-1)).toEqual({
      time: 100_000,
      hidden_ms: 180_000,
      dry: { trigger: 'timer', outcome: 'restart', ms: 0 },
      late: { outcome: 'ok', ms: 12_400 },
    })
    h.runner.cancel()
    expect(h.publishes.length, 'cancel after endDry adds no publish').toBe(2)

    // Unavailable rejection during alone() OR during waitForPendingWrites logs late without early publish
    for (const stage of ['during_alone', 'during_wait'] as const) {
      const alone2 = deferred<WakeNudgeAloneState>()
      const wait2 = deferred<void>()
      const read2 = deferred<void>()
      const h2 = makeMeasureHarness({
        alone: () => alone2.promise,
        wait: () => wait2.promise,
      })
      h2.runner.start(180_000, read2.promise, true)
      h2.clock.advance(3_000)
      if (stage == 'during_wait') {
        alone2.resolve('alone')
        await flushMicrotasks()
      }
      h2.clock.advance(100)
      read2.reject({ code: 'unavailable' })
      await flushMicrotasks()
      expect(h2.publishes, `${stage}: endLate during active dry does not publish early`).toEqual([])
      if (stage == 'during_alone') {
        alone2.resolve('alone')
        await flushMicrotasks()
        expect(h2.publishes, 'still deferred while waitForPendingWrites open').toEqual([])
      }
      wait2.resolve()
      await flushMicrotasks()
      expect(h2.publishes, `${stage}: publishes once when dry completes`).toEqual([
        { records: 1, measures: 2, restarts: 0, followups: 0, dry: 'restart', late: 'error' },
      ])
      expect(h2.logs).toEqual([
        'wake: away 3m; no answer in 3.0 s; restart held (the restart is off)',
        'wake: the read failed 3.1 s after the wake (unavailable)',
        'wake: with the proposed write check it would have requested a restart',
      ])
      expect(h2.restarts).toEqual([])
      expect(h2.followupCalls()).toBe(0)
      expect(h2.clock.pendingTimers()).toBe(0)
    }
  }
})

test('wake measure fix 1: non-unavailable read rejection at 3.1 s ends dry decision as read_failed (no restart prediction), while switch on records error with zero dispatches', async () => {
  // Switch off: timer at 3.0 s -> read rejects permission-denied at 3.1 s -> alone at 3.2 s -> wait at 3.3 s
  {
    const readDef = deferred<void>()
    const aloneDef = deferred<WakeNudgeAloneState>()
    const waitDef = deferred<void>()
    const h = makeMeasureHarness({ alone: () => aloneDef.promise, wait: () => waitDef.promise, ownWriteAge: () => 9_000 })
    h.runner.start(180_000, readDef.promise, true)
    h.clock.advance(3_000)
    h.clock.advance(100)
    readDef.reject({ code: 'permission-denied' })
    await flushMicrotasks()
    h.clock.advance(100)
    aloneDef.resolve('alone')
    await flushMicrotasks()
    h.clock.advance(100)
    waitDef.resolve()
    await flushMicrotasks()
    expect(h.measures.at(-1)?.dry?.outcome, 'dry decision ends as read_failed, not restart').toBe('read_failed')
    expect(h.measures.at(-1)?.dry).toEqual({
      trigger: 'timer',
      outcome: 'read_failed',
      code: 'permission-denied',
      ms: 100,
    })
    expect(h.measures.at(-1)?.time, 'measure.time matches record.time').toBe(h.records[0]?.time)
    expect(h.waitCalls(), 'waitForPendingWrites never started after read failed').toBe(0)
    expect(h.logs).toEqual([
      'wake: away 3m; no answer in 3.0 s; restart held (the restart is off)',
      'wake: the read failed 3.1 s after the wake (permission-denied)',
      'wake: with the proposed write check it would not have restarted (the read failed: permission-denied)',
    ])
    expect(h.restarts).toEqual([])
    expect(h.followupCalls()).toBe(0)
    expect(h.clock.pendingTimers()).toBe(0)
  }

  // Switch on (0b301aa parity): read rejects permission-denied at 3.1 s while alone is pending -> records error, zero dispatches
  {
    const readDef = deferred<void>()
    const aloneDef = deferred<WakeNudgeAloneState>()
    const h = makeMeasureHarness({ facts: phoneClear, alone: () => aloneDef.promise })
    h.runner.start(180_000, readDef.promise, true)
    h.clock.advance(3_000)
    h.clock.advance(100)
    readDef.reject({ code: 'permission-denied' })
    await flushMicrotasks()
    h.clock.advance(100)
    aloneDef.resolve('alone')
    await flushMicrotasks()
    expect(h.records).toEqual([{ time: 100_000, hidden_ms: 180_000, ms: 3_100, outcome: 'error' }])
    expect(h.measures).toEqual([])
    expect(h.restarts).toEqual([])
    expect(h.followupCalls()).toBe(0)
    expect(h.clock.pendingTimers()).toBe(0)
  }
})

test('wake measure fix 1: non-unavailable read rejection during waitForPendingWrites ends dry decision as read_failed (with code or unknown)', async () => {
  for (const [err, expectedLabel, expectedCode] of [
    [{ code: 'permission-denied' }, 'permission-denied', 'permission-denied'],
    [new Error('boom'), 'unknown', undefined],
  ] as const) {
    const readDef = deferred<void>()
    const wait1 = deferred<void>()
    const wait2 = deferred<void>()
    let waitIdx = 0
    const h = makeMeasureHarness({ wait: () => (++waitIdx == 1 ? wait1.promise : wait2.promise), ownWriteAge: () => 9_000 })
    h.runner.start(180_000, readDef.promise, true)
    h.clock.advance(3_000)
    await flushMicrotasks() // alone resolved immediately; wait1 is now active
    expect(h.waitCalls()).toBe(1)
    h.clock.advance(100)
    readDef.reject(err)
    await flushMicrotasks()
    h.clock.advance(50)
    wait1.resolve() // late resolution of wait1 must not emit another dry line, and must free the wait slot
    await flushMicrotasks()
    expect(h.measures.at(-1)?.dry?.outcome, `${expectedLabel}: dry ends as read_failed`).toBe('read_failed')
    expect(h.measures.at(-1)?.dry).toEqual({
      trigger: 'timer',
      outcome: 'read_failed',
      code: expectedCode,
      ms: 100,
    })
    expect(h.measures.at(-1)?.time, `${expectedLabel}: measure.time matches record.time`).toBe(h.records[0]?.time)
    expect(h.logs).toEqual([
      'wake: away 3m; no answer in 3.0 s; restart held (the restart is off)',
      `wake: the read failed 3.1 s after the wake (${expectedLabel})`,
      `wake: with the proposed write check it would not have restarted (the read failed: ${expectedLabel})`,
    ])
    expect(h.restarts).toEqual([])
    expect(h.followupCalls()).toBe(0)
    expect(h.clock.pendingTimers()).toBe(0)

    // After wait1 settled, a new attempt can run wait2 normally
    h.runner.start(180_000, deferred<void>().promise, true)
    h.clock.advance(3_000)
    await flushMicrotasks()
    expect(h.waitCalls(), `${expectedLabel}: wait slot freed for next attempt`).toBe(2)
    wait2.resolve()
    await flushMicrotasks()
    expect(h.measures.at(-1)?.dry?.outcome).toBe('restart')
    h.runner.cancel()
  }
})

test('wake measure fix 2: clock jumped 59 s after timer hold then read resolves reports 60 s timeout once', async () => {
  const readDef = deferred<void>()
  const h = makeMeasureHarness({ facts: () => ({ ...phoneOff(), phoneApp: false }) })
  h.runner.start(180_000, readDef.promise, true)
  h.clock.advance(3_000)
  h.clock.jump(59_000) // now 62 s after wake, timers NOT serviced
  readDef.resolve()
  await flushMicrotasks()
  expect(h.measures.at(-1)?.late).toEqual({ outcome: 'timeout', ms: 60_000 })
  expect(h.measures.at(-1)?.time, 'measure.time matches record.time').toBe(h.records[0]?.time)
  expect(h.logs).toEqual([
    'wake: away 3m; no answer in 3.0 s; restart held (not an iPhone)',
    'wake: no answer 60 s after the wake',
  ])
  expect(h.clock.pendingTimers()).toBe(0)
  h.clock.advance(10_000)
  expect(h.logs.length, 'emitted once').toBe(2)
  expect(h.restarts).toEqual([])
  expect(h.followupCalls()).toBe(0)
})

test('wake measure fix 2: clock jumped 59 s after timer hold then read rejects reports 60 s timeout once', async () => {
  const readDef = deferred<void>()
  const h = makeMeasureHarness({ facts: () => ({ ...phoneOff(), phoneApp: false }) })
  h.runner.start(180_000, readDef.promise, true)
  h.clock.advance(3_000)
  h.clock.jump(59_000) // now 62 s after wake, timers NOT serviced
  readDef.reject({ code: 'unavailable' })
  await flushMicrotasks()
  expect(h.measures.at(-1)?.late).toEqual({ outcome: 'timeout', ms: 60_000 })
  expect(h.measures.at(-1)?.time, 'measure.time matches record.time').toBe(h.records[0]?.time)
  expect(h.logs).toEqual([
    'wake: away 3m; no answer in 3.0 s; restart held (not an iPhone)',
    'wake: no answer 60 s after the wake',
  ])
  expect(h.clock.pendingTimers()).toBe(0)
  h.clock.advance(10_000)
  expect(h.logs.length, 'emitted once').toBe(2)
  expect(h.restarts).toEqual([])
  expect(h.followupCalls()).toBe(0)
})

test('wake measure fix 2: read succeeding exactly at the 1,000 ms lock deadline yields other windows unknown (not answered_first), once', async () => {
  const readDef = deferred<void>()
  const aloneDef = deferred<WakeNudgeAloneState>()
  const h = makeMeasureHarness({ alone: () => aloneDef.promise })
  h.runner.start(180_000, readDef.promise, true)
  h.clock.advance(3_000)
  h.clock.jump(1_000) // exact 1,000 ms lock deadline, timers NOT serviced
  readDef.resolve()
  await flushMicrotasks()
  aloneDef.resolve('alone')
  await flushMicrotasks()
  h.clock.advance(5_000)
  expect(h.measures.at(-1)?.dry).toEqual({
    trigger: 'timer',
    outcome: 'held',
    reason: 'other windows unknown',
    ms: 1_000,
  })
  expect(h.measures.at(-1)?.time, 'measure.time matches record.time').toBe(h.records[0]?.time)
  expect(h.logs).toEqual([
    'wake: away 3m; no answer in 3.0 s; restart held (the restart is off)',
    'wake: the server answered 4.0 s after the wake',
    'wake: with the proposed write check it would have held (other windows unknown)',
  ])
  expect(h.clock.pendingTimers()).toBe(0)
  expect(h.restarts).toEqual([])
  expect(h.followupCalls()).toBe(0)
})

test('wake measure fix 2: read succeeding at 250 ms of write waiting yields pending-writes hold (not answered_first), once', async () => {
  const readDef = deferred<void>()
  const waitDef = deferred<void>()
  const h = makeMeasureHarness({ wait: () => waitDef.promise, ownWriteAge: () => 3_210.4 })
  h.runner.start(180_000, readDef.promise, true)
  h.clock.advance(3_000)
  await flushMicrotasks() // alone resolved at 0 ms; write wait now active
  h.clock.jump(250) // exact 250 ms write-wait deadline, timers NOT serviced
  readDef.resolve()
  await flushMicrotasks()
  waitDef.resolve()
  await flushMicrotasks()
  h.clock.advance(5_000)
  expect(h.measures.at(-1)?.dry).toEqual({
    trigger: 'timer',
    outcome: 'held',
    reason: 'could not confirm pending writes cleared',
    ms: 250,
    beat: 3_210,
  })
  expect(h.measures.at(-1)?.time, 'measure.time matches record.time').toBe(h.records[0]?.time)
  expect(h.logs).toEqual([
    'wake: away 3m; no answer in 3.0 s; restart held (the restart is off)',
    'wake: the server answered 3.3 s after the wake',
    'wake: with the proposed write check it would have held (could not confirm pending writes cleared)',
  ])
  expect(h.clock.pendingTimers()).toBe(0)
  expect(h.restarts).toEqual([])
  expect(h.followupCalls()).toBe(0)
})

test('wake measure fix 2: read succeeding after 900 ms for locks plus 100 ms for writes yields pending-writes hold (not answered_first), once', async () => {
  const readDef = deferred<void>()
  const aloneDef = deferred<WakeNudgeAloneState>()
  const waitDef = deferred<void>()
  const h = makeMeasureHarness({ alone: () => aloneDef.promise, wait: () => waitDef.promise })
  h.runner.start(180_000, readDef.promise, true)
  h.clock.advance(3_000)
  h.clock.advance(900)
  aloneDef.resolve('alone')
  await flushMicrotasks() // write wait active with 100 ms remaining in the 1 s shared limit
  h.clock.jump(100) // shared 1,000 ms limit hit (wait age only 100 ms), timers NOT serviced
  readDef.resolve()
  await flushMicrotasks()
  waitDef.resolve()
  await flushMicrotasks()
  h.clock.advance(5_000)
  expect(h.measures.at(-1)?.dry).toEqual({
    trigger: 'timer',
    outcome: 'held',
    reason: 'could not confirm pending writes cleared',
    ms: 1_000,
  })
  expect(h.measures.at(-1)?.time, 'measure.time matches record.time').toBe(h.records[0]?.time)
  expect(h.logs).toEqual([
    'wake: away 3m; no answer in 3.0 s; restart held (the restart is off)',
    'wake: the server answered 4.0 s after the wake',
    'wake: with the proposed write check it would have held (could not confirm pending writes cleared)',
  ])
  expect(h.clock.pendingTimers()).toBe(0)
  expect(h.restarts).toEqual([])
  expect(h.followupCalls()).toBe(0)
})

test('wake measure: missing waitForPendingWrites holds safely on both triggers, and measure.time matches record.time across attempts', async () => {
  for (const trigger of ['timer', 'unavailable'] as const) {
    const readDef = deferred<void>()
    const h = makeMeasureHarness({ wait: null, ownWriteAge: () => 1_500 })
    h.runner.start(180_000, readDef.promise, true)
    if (trigger == 'timer') h.clock.advance(3_000)
    else readDef.reject({ code: 'unavailable' })
    await flushMicrotasks()
    expect(h.measures.at(-1)?.dry).toEqual({
      trigger,
      outcome: 'held',
      reason: 'could not confirm pending writes cleared',
      ms: 0,
      beat: 1_500,
    })
    expect(h.measures.at(-1)?.time, `${trigger}: measure.time matches record.time`).toBe(h.records[0]?.time)
    expect(h.logs[1], `${trigger}: dry line`).toBe(
      'wake: with the proposed write check it would have held (could not confirm pending writes cleared)'
    )
    expect(h.restarts).toEqual([])
    expect(h.followupCalls()).toBe(0)
    h.runner.cancel()
    expect(h.clock.pendingTimers()).toBe(0)
  }

  // Consecutive attempts keep measure.time aligned with the attempt's own record.time
  const h = makeMeasureHarness()
  const r1 = deferred<void>()
  h.runner.start(180_000, r1.promise, true) // t = 100_000
  h.clock.advance(3_000)
  await flushMicrotasks()
  expect(h.records[0].time).toBe(100_000)
  expect(h.measures.at(-1)?.time).toBe(h.records[0].time)
  h.clock.advance(50_000) // t = 153_000
  const r2 = deferred<void>()
  h.runner.start(120_000, r2.promise, true)
  h.clock.advance(3_000)
  await flushMicrotasks()
  expect(h.records[1].time).toBe(153_000)
  expect(h.measures.at(-1)?.time).toBe(h.records[1].time)
  expect(h.measures.at(-1)?.late).toBeUndefined()
  h.clock.advance(2_000)
  r2.resolve()
  await flushMicrotasks()
  expect(h.measures.at(-1)?.time).toBe(h.records[1].time)
  expect(h.measures.at(-1)?.late).toEqual({ outcome: 'ok', ms: 5_000 })
  expect(h.restarts).toEqual([])
  expect(h.followupCalls()).toBe(0)
  expect(h.clock.pendingTimers()).toBe(0)
})

test('wake measure clock 1: negative elapsed time at arming drops late watch silently with no timer left', async () => {
  const readDef = deferred<void>()
  const aloneDef = deferred<WakeNudgeAloneState>()
  const h = makeMeasureHarness({ facts: phoneClear, alone: () => aloneDef.promise })
  h.runner.start(180_000, readDef.promise, true) // started = 100_000
  h.clock.advance(3_000) // t = 103_000, real alone() pending
  h.clock.jump(-3_500) // t = 99_500 (elapsed = -500 ms at hold)
  aloneDef.resolve('other')
  await flushMicrotasks()
  expect(h.records[0]?.outcome).toBe('held')
  expect(h.measures, 'no fabricated 60 s timeout measure').toEqual([])
  expect(h.logs.filter(l => l.includes('after the wake')), 'no late line on negative arming elapsed').toEqual([])
  expect(h.clock.pendingTimers(), 'no late timer armed').toBe(0)
  h.clock.advance(65_000)
  readDef.resolve()
  await flushMicrotasks()
  expect(h.logs.filter(l => l.includes('after the wake')), 'still no late line later').toEqual([])
  expect(h.restarts).toEqual([])
  expect(h.followupCalls()).toBe(0)
})

test('wake measure clock 1: read succeeding or failing dated before the hold drops late line while dry still decides', async () => {
  for (const mode of ['resolve_2_1s', 'resolve_neg', 'reject_2_1s', 'reject_neg'] as const) {
    const readDef = deferred<void>()
    const aloneDef = deferred<WakeNudgeAloneState>()
    const h = makeMeasureHarness({ alone: () => aloneDef.promise })
    h.runner.start(180_000, readDef.promise, true) // started = 100_000
    h.clock.advance(3_000) // t = 103_000 -> held (3.0 s), dry alone() active
    h.clock.jump(mode.endsWith('2_1s') ? -900 : -3_500) // 2.1 s (before 3.0 s hold) or -0.5 s
    if (mode.startsWith('resolve')) readDef.resolve()
    else readDef.reject({ code: 'permission-denied' })
    await flushMicrotasks()
    expect(h.measures.at(-1)?.late, `${mode}: inconsistent late observation dropped`).toBeUndefined()
    expect(h.logs.filter(l => l.includes('after the wake')), `${mode}: no late line`).toEqual([])
    expect(h.measures.at(-1)?.dry, `${mode}: dry still ends with active phase timeout hold`).toEqual({
      trigger: 'timer',
      outcome: 'held',
      reason: 'other windows unknown',
      ms: 0,
    })
    expect(h.clock.pendingTimers(), `${mode}: late and dry timers both cleared`).toBe(0)
    h.clock.advance(65_000)
    expect(h.logs.length, `${mode}: no delayed timeout line later`).toBe(2)
    expect(h.restarts).toEqual([])
    expect(h.followupCalls()).toBe(0)
  }
})

test('wake measure clock 1: no answer in 3.0 s followed by an answer dated 2.1 s is dropped silently', async () => {
  const readDef = deferred<void>()
  const h = makeMeasureHarness({ facts: () => ({ ...phoneOff(), phoneApp: false }) })
  h.runner.start(180_000, readDef.promise, true)
  h.clock.advance(3_000) // logs "no answer in 3.0 s"
  h.clock.jump(-900) // clock now 2.1 s after wake (before the 3.0 s hold)
  readDef.resolve()
  await flushMicrotasks()
  expect(h.logs).toEqual(['wake: away 3m; no answer in 3.0 s; restart held (not an iPhone)'])
  expect(h.measures).toEqual([])
  expect(h.clock.pendingTimers()).toBe(0)
  h.clock.advance(65_000)
  expect(h.logs.length, 'no timeout fires after dropped late observation').toBe(1)
  expect(h.restarts).toEqual([])
  expect(h.followupCalls()).toBe(0)
})

test('wake measure clock 1: late observation at exactly 60 s and beyond logs the 60 s timeout once', async () => {
  for (const [jumpMs, settle] of [
    [57_000, 'resolve'],
    [57_000, 'reject'],
    [59_000, 'resolve'],
    [59_000, 'reject'],
  ] as const) {
    const readDef = deferred<void>()
    const h = makeMeasureHarness({ facts: () => ({ ...phoneOff(), phoneApp: false }) })
    h.runner.start(180_000, readDef.promise, true)
    h.clock.advance(3_000)
    h.clock.jump(jumpMs) // 60,000 ms (exact) or 62,000 ms (beyond), timers NOT serviced
    if (settle == 'resolve') readDef.resolve()
    else readDef.reject({ code: 'unavailable' })
    await flushMicrotasks()
    expect(h.measures.at(-1)?.late, `jump=${jumpMs}/${settle}`).toEqual({ outcome: 'timeout', ms: 60_000 })
    expect(h.logs, `jump=${jumpMs}/${settle}`).toEqual([
      'wake: away 3m; no answer in 3.0 s; restart held (not an iPhone)',
      'wake: no answer 60 s after the wake',
    ])
    expect(h.clock.pendingTimers(), `jump=${jumpMs}/${settle}: cleared`).toBe(0)
    h.clock.advance(10_000)
    expect(h.logs.length, `jump=${jumpMs}/${settle}: emitted once`).toBe(2)
    expect(h.restarts).toEqual([])
    expect(h.followupCalls()).toBe(0)
  }
})

test('wake measure clock 2: unavailable rejection after lock-query expiry ends dry as other windows unknown even if clock then moves back', async () => {
  const readDef = deferred<void>()
  const aloneDef = deferred<WakeNudgeAloneState>()
  const waitDef = deferred<void>()
  const h = makeMeasureHarness({ alone: () => aloneDef.promise, wait: () => waitDef.promise })
  h.runner.start(180_000, readDef.promise, true)
  h.clock.advance(3_000) // dryPhase = 'alone', dryStarted = 103_000
  h.clock.jump(1_001) // t = 104_001 (past 1,000 ms lock deadline), timers NOT serviced
  readDef.reject({ code: 'unavailable' })
  await flushMicrotasks()
  h.clock.jump(-101) // t = 103_900 (900 ms after dryStarted — back inside budget!)
  aloneDef.resolve('alone')
  await flushMicrotasks()
  waitDef.resolve()
  await flushMicrotasks()
  expect(h.measures.at(-1)?.dry, 'expiry honored before unavailable exception').toEqual({
    trigger: 'timer',
    outcome: 'held',
    reason: 'other windows unknown',
    ms: 1_001,
  })
  expect(h.waitCalls(), 'write wait never started after lock expiry').toBe(0)
  expect(h.logs).toEqual([
    'wake: away 3m; no answer in 3.0 s; restart held (the restart is off)',
    'wake: the read failed 4.0 s after the wake (unavailable)',
    'wake: with the proposed write check it would have held (other windows unknown)',
  ])
  expect(h.clock.pendingTimers()).toBe(0)
  expect(h.restarts).toEqual([])
  expect(h.followupCalls()).toBe(0)
})

test('wake measure clock 2: unavailable rejection after write-wait expiry ends dry as pending-writes hold even if clock then moves back', async () => {
  for (const [label, aloneMs, jumpMs, backMs, expectedMs] of [
    ['250 ms wait limit', 0, 251, -51, 251],
    ['1 s shared limit', 900, 101, -51, 1_001],
  ] as const) {
    const readDef = deferred<void>()
    const aloneDef = deferred<WakeNudgeAloneState>()
    const waitDef = deferred<void>()
    const h = makeMeasureHarness({ alone: () => aloneDef.promise, wait: () => waitDef.promise })
    h.runner.start(180_000, readDef.promise, true)
    h.clock.advance(3_000)
    if (aloneMs) h.clock.advance(aloneMs)
    aloneDef.resolve('alone')
    await flushMicrotasks() // dryPhase = 'writes'
    h.clock.jump(jumpMs) // expired without servicing timers
    readDef.reject({ code: 'unavailable' })
    await flushMicrotasks()
    h.clock.jump(backMs) // back inside budget
    waitDef.resolve()
    await flushMicrotasks()
    expect(h.measures.at(-1)?.dry, `${label}: write-wait expiry honored before unavailable exception`).toEqual({
      trigger: 'timer',
      outcome: 'held',
      reason: 'could not confirm pending writes cleared',
      ms: expectedMs,
    })
    expect(h.logs[2], `${label}: dry hold line`).toBe(
      'wake: with the proposed write check it would have held (could not confirm pending writes cleared)'
    )
    expect(h.logs.length, `${label}: emitted once`).toBe(3)
    expect(h.clock.pendingTimers()).toBe(0)
    expect(h.restarts).toEqual([])
    expect(h.followupCalls()).toBe(0)
  }
})

test('wake measure clock 2: permission-denied rejection at 250 ms of write waiting yields pending-writes hold (not read_failed), once', async () => {
  const readDef = deferred<void>()
  const waitDef = deferred<void>()
  const h = makeMeasureHarness({ wait: () => waitDef.promise, ownWriteAge: () => 3_210.6 })
  h.runner.start(180_000, readDef.promise, true)
  h.clock.advance(3_000)
  await flushMicrotasks() // alone resolved at 0 ms; write wait now active
  h.clock.jump(250) // exact 250 ms write-wait deadline, timers NOT serviced
  readDef.reject({ code: 'permission-denied' })
  await flushMicrotasks()
  waitDef.resolve()
  await flushMicrotasks()
  h.clock.advance(5_000)
  expect(h.measures.at(-1)?.dry).toEqual({
    trigger: 'timer',
    outcome: 'held',
    reason: 'could not confirm pending writes cleared',
    ms: 250,
    beat: 3_211,
  })
  expect(h.measures.at(-1)?.time, 'measure.time matches record.time').toBe(h.records[0]?.time)
  expect(h.logs).toEqual([
    'wake: away 3m; no answer in 3.0 s; restart held (the restart is off)',
    'wake: the read failed 3.3 s after the wake (permission-denied)',
    'wake: with the proposed write check it would have held (could not confirm pending writes cleared)',
  ])
  expect(h.clock.pendingTimers()).toBe(0)
  expect(h.restarts).toEqual([])
  expect(h.followupCalls()).toBe(0)
})

test('wake measure own write tracker: same-turn settlement omits beat, timer-first and out-of-order rejection keep it, and age table filters inputs', async () => {
  // 1. Witness: write settles then wait resolves in the SAME turn (SDK order) after 250 ms jump -> hold with NO beat
  for (const mode of ['fulfill', 'reject'] as const) {
    const tracker = createOwnWriteTracker()
    const writeDef = deferred<void>()
    const waitDef = deferred<void>()
    const h = makeMeasureHarness({ wait: () => waitDef.promise, ownWriteAge: () => tracker.age(h.clock.now()) })
    tracker.track(writeDef.promise, 99_000)
    let caughtErr: unknown
    writeDef.promise.catch(e => { caughtErr = e })
    h.runner.start(160_000, deferred().promise, true)
    h.clock.advance(3_000)
    await flushMicrotasks()
    h.clock.jump(251) // past 250 ms limit without running timers
    const err = new Error('permission-denied')
    if (mode == 'fulfill') writeDef.resolve()
    else writeDef.reject(err)
    waitDef.resolve() // NO await between settling write and resolving wait
    await flushMicrotasks()
    expect(h.measures.at(-1)?.dry, `${mode}: settled write omits beat`).toEqual({
      trigger: 'timer', outcome: 'held', reason: 'could not confirm pending writes cleared', ms: 251,
    })
    expect('beat' in h.measures.at(-1)!.dry!, `${mode}: no beat key`).toBe(false)
    if (mode == 'reject') expect(caughtErr, 'caller still handles rejection').toBe(err)
    h.runner.cancel()
  }

  // 2. Control: 250 ms timer fires before write settles -> hold carries beat; tracker empties once write settles
  {
    const tracker = createOwnWriteTracker()
    const writeDef = deferred<void>()
    const waitDef = deferred<void>()
    const h = makeMeasureHarness({ wait: () => waitDef.promise, ownWriteAge: () => tracker.age(h.clock.now()) })
    tracker.track(writeDef.promise, 99_000)
    h.runner.start(160_000, deferred().promise, true)
    h.clock.advance(3_000)
    await flushMicrotasks()
    h.clock.advance(250)
    expect(h.measures.at(-1)?.dry).toEqual({
      trigger: 'timer', outcome: 'held', reason: 'could not confirm pending writes cleared', ms: 250, beat: 4_250,
    })
    writeDef.resolve()
    waitDef.resolve()
    await flushMicrotasks()
    expect(tracker.age(h.clock.now())).toBeUndefined()
    h.runner.cancel()
  }

  // 3. Second write fails first while older write still waits -> older write's age stays
  {
    const tracker = createOwnWriteTracker()
    const write1 = deferred<void>()
    const write2 = deferred<void>()
    const waitDef = deferred<void>()
    const h = makeMeasureHarness({ wait: () => waitDef.promise, ownWriteAge: () => tracker.age(h.clock.now()) })
    tracker.track(write1.promise, 95_000)
    tracker.track(write2.promise, 102_000)
    write2.promise.catch(() => {})
    write2.reject(new Error('local persist failed'))
    await flushMicrotasks()
    h.runner.start(160_000, deferred().promise, true)
    h.clock.advance(3_000)
    await flushMicrotasks()
    h.clock.advance(250)
    expect(h.measures.at(-1)?.dry).toEqual({
      trigger: 'timer', outcome: 'held', reason: 'could not confirm pending writes cleared', ms: 250, beat: 8_250,
    })
    write1.resolve()
    waitDef.resolve()
    await flushMicrotasks()
    expect(tracker.age(h.clock.now())).toBeUndefined()
    h.runner.cancel()
  }

  // 4. Short table: changing age (sampled at hold, not startDry), zero/-0, and invalid/absent inputs
  let lateAge: number | undefined
  const table: [string, ((now: number) => number | undefined) | undefined, number | undefined][] = [
    ['changing', now => now - 102_000 + 0.6, 1_251],
    ['starts_during_wait', () => lateAge, 120],
    ['zero', () => 0, 0],
    ['negZero', () => -0, 0],
    ['undefined', () => undefined, undefined],
    ['negative', () => -1, undefined],
    ['negFrac', () => -0.01, undefined],
    ['NaN', () => Number.NaN, undefined],
    ['posInf', () => Number.POSITIVE_INFINITY, undefined],
    ['negInf', () => Number.NEGATIVE_INFINITY, undefined],
    ['absent', undefined, undefined],
  ]
  for (const [label, fn, expected] of table) {
    lateAge = undefined
    const h = makeMeasureHarness({
      wait: () => deferred().promise,
      ...(fn ? { ownWriteAge: () => fn(h.clock.now()) } : {}),
    })
    h.runner.start(120_000, deferred().promise, true)
    h.clock.advance(3_000)
    await flushMicrotasks()
    lateAge = 120.4
    h.clock.advance(250)
    const dry = h.measures.at(-1)?.dry
    expect(dry, label).toEqual({
      trigger: 'timer', outcome: 'held', reason: 'could not confirm pending writes cleared', ms: 250,
      ...(expected !== undefined ? { beat: expected } : {}),
    })
    if (expected === 0) expect(dry?.outcome == 'held' && Object.is(dry.beat, 0), `${label}: +0`).toBe(true)
    if (expected === undefined) expect('beat' in dry!, `${label}: no beat key`).toBe(false)
    h.runner.cancel()
  }
})

// ---- createServerCheck (window._server_check) ----

const missingSnap = () => ({ exists: () => false })
const existingSnap = () => ({ exists: () => true })

function makeServerCheckHarness(opts?: {
  canAsk?: () => boolean
  peers?: () => Promise<ServerCheckPeersState>
  ask?: (...args: unknown[]) => Promise<unknown>
  fireInitialSync?: boolean
}) {
  const clock = fakeClock(100_000)
  let syncCb: (() => void) | null = null
  let subscribeCount = 0
  let askCalls = 0
  const askArgs: unknown[][] = []
  const reads: ReturnType<typeof deferred<unknown>>[] = []
  let peersCalls = 0
  const peersDefs: ReturnType<typeof deferred<ServerCheckPeersState>>[] = []
  const runner = createServerCheck({
    canAsk: opts?.canAsk ?? (() => true),
    peers:
      opts?.peers ??
      (() => {
        peersCalls++
        const d = deferred<ServerCheckPeersState>()
        peersDefs.push(d)
        return d.promise
      }),
    now: clock.now,
    ask:
      opts?.ask ??
      ((...args: unknown[]) => {
        askCalls++
        askArgs.push(args)
        const d = deferred<unknown>()
        reads.push(d)
        return d.promise
      }),
    onSnapshotsInSync: cb => {
      subscribeCount++
      syncCb = cb
      if (opts?.fireInitialSync !== false) cb() // SDK fires one initial event at subscription
      return () => {}
    },
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  })
  return {
    clock,
    runner,
    reads,
    peersDefs,
    askArgs,
    askCalls: () => askCalls,
    peersCalls: () => peersCalls,
    subscribeCount: () => subscribeCount,
    fireSync: () => syncCb?.(),
  }
}

test('server check: order is peers, ask (no args), missing answer, next in-sync, peers again, then true', async () => {
  const h = makeServerCheckHarness()
  expect(h.subscribeCount(), 'one permanent onSnapshotsInSync subscription').toBe(1)

  let settled: boolean | 'pending' = 'pending'
  const p = h.runner.check().then(v => (settled = v))
  await flushMicrotasks()
  expect(h.peersCalls(), 'peers checked first before asking').toBe(1)
  expect(h.askCalls(), 'no read before initial peers resolves').toBe(0)
  expect(settled).toBe('pending')

  // Initial peers passes -> ask() is invoked with zero arguments
  h.peersDefs[0].resolve('ok')
  await flushMicrotasks()
  expect(h.askCalls(), 'read issued once peers confirmed').toBe(1)
  expect(h.askArgs[0], 'ask receives no argument').toEqual([])
  expect(settled, 'still pending while read is in flight').toBe('pending')

  // An in-sync event BEFORE the read answers does NOT count
  h.fireSync()
  await flushMicrotasks()
  expect(settled, 'in-sync before answer does not count').toBe('pending')
  expect(h.peersCalls(), 'second peers check not yet started').toBe(1)

  // Read answers (missing doc), but next in-sync has not fired yet
  h.reads[0].resolve(missingSnap())
  await flushMicrotasks()
  expect(settled, 'still pending after answer until next in-sync event').toBe('pending')
  expect(h.peersCalls(), 'second peers check waits for in-sync first').toBe(1)

  // In-sync fires -> triggers second peers check (still pending until peers resolves)
  h.fireSync()
  await flushMicrotasks()
  expect(h.peersCalls(), 'peers checked again after in-sync').toBe(2)
  expect(settled, 'still pending until post-sync peers resolves').toBe('pending')

  // Second peers resolves 'ok' -> finally resolves true
  h.peersDefs[1].resolve('ok')
  await flushMicrotasks()
  expect(await p).toBe(true)
  expect(settled).toBe(true)
  expect(h.clock.pendingTimers(), 'all peer-lock timers cleared').toBe(0)
})

test('server check: shared same-revision windows answer true; an old window among the peers vetoes before or after in-sync', async () => {
  const own = `${SERVER_CHECK_TAB_LOCK_PREFIX}win-2`
  const otherNew = `${SERVER_CHECK_TAB_LOCK_PREFIX}win-1`
  const otherOld = 'mindpage-tab:1766000000-old'

  // 1. Shared browser with all same-revision windows -> true
  {
    const h = makeServerCheckHarness({
      peers: () => Promise.resolve(serverCheckPeersFromLocks({ held: [{ name: own }, { name: otherNew }] }, own)),
    })
    const p = h.runner.check()
    await flushMicrotasks()
    expect(h.askCalls(), 'shared same-revision windows issue read').toBe(1)
    h.reads[0].resolve(missingSnap())
    await flushMicrotasks()
    h.fireSync()
    expect(await p, 'shared same-revision windows answer true').toBe(true)
  }

  // 2. Old window present before asking -> false with zero reads
  {
    const h = makeServerCheckHarness({
      peers: () => Promise.resolve(serverCheckPeersFromLocks({ held: [{ name: own }, { name: otherNew }, { name: otherOld }] }, own)),
    })
    const p = h.runner.check()
    await flushMicrotasks()
    expect(h.askCalls(), 'old window present before asking issues zero reads').toBe(0)
    expect(await p, 'old window present before asking answers false').toBe(false)
  }

  // 3. Old window opens during the check (present after in-sync) -> false
  {
    let n = 0
    const h = makeServerCheckHarness({
      peers: () =>
        Promise.resolve(
          serverCheckPeersFromLocks(
            { held: ++n === 1 ? [{ name: own }, { name: otherNew }] : [{ name: own }, { name: otherNew }, { name: otherOld }] },
            own
          )
        ),
    })
    const p = h.runner.check()
    await flushMicrotasks()
    expect(h.askCalls()).toBe(1)
    h.reads[0].resolve(missingSnap())
    await flushMicrotasks()
    h.fireSync()
    expect(await p, 'old window opening before second sample answers false').toBe(false)
  }
})

test('server check: old or unknown before the question gives false with no read', async () => {
  for (const state of ['old', 'unknown'] as const) {
    const h = makeServerCheckHarness({ peers: () => Promise.resolve(state) })
    const p = h.runner.check()
    await flushMicrotasks()
    expect(h.askCalls(), `before ask: ${state} issues no read`).toBe(0)
    expect(await p, `before ask: ${state} returns false`).toBe(false)
    expect(h.clock.pendingTimers()).toBe(0)
  }
})

test('server check: old or unknown after the in-sync event gives false', async () => {
  for (const postState of ['old', 'unknown'] as const) {
    let n = 0
    const h = makeServerCheckHarness({
      peers: () => Promise.resolve(++n === 1 ? 'ok' : postState),
    })
    const p = h.runner.check()
    await flushMicrotasks()
    expect(h.askCalls()).toBe(1)
    h.reads[0].resolve(missingSnap())
    await flushMicrotasks()
    h.fireSync()
    expect(await p, `after in-sync: ${postState} returns false`).toBe(false)
    expect(h.clock.pendingTimers()).toBe(0)
  }
})

test('server check: lock query rejecting, throwing, or timing out after 1 s gives false (before and after in-sync)', async () => {
  // Rejecting before ask -> false with no read
  {
    const h = makeServerCheckHarness({ peers: () => Promise.reject(new Error('locks denied')) })
    expect(await h.runner.check()).toBe(false)
    expect(h.askCalls()).toBe(0)
  }
  // Throwing synchronously before ask -> false with no read
  {
    const h = makeServerCheckHarness({
      peers: () => {
        throw new Error('locks boom')
      },
    })
    expect(await h.runner.check()).toBe(false)
    expect(h.askCalls()).toBe(0)
  }
  // Hanging lock query before ask -> times out at SERVER_CHECK_LOCK_TIMEOUT_MS (1 s) with no read
  {
    const h = makeServerCheckHarness()
    let settled: boolean | 'pending' = 'pending'
    const p = h.runner.check().then(v => (settled = v))
    await flushMicrotasks()
    h.clock.advance(SERVER_CHECK_LOCK_TIMEOUT_MS - 1)
    await flushMicrotasks()
    expect(settled, 'still pending at 999 ms').toBe('pending')
    h.clock.advance(1)
    await flushMicrotasks()
    expect(await p, 'resolves false at 1000 ms').toBe(false)
    h.peersDefs[0].resolve('ok') // late resolution ignored
    await flushMicrotasks()
    expect(h.askCalls(), 'no read after initial lock timeout').toBe(0)
  }
  // Hanging lock query AFTER in-sync -> times out at 1 s and returns false
  {
    const h = makeServerCheckHarness()
    let settled: boolean | 'pending' = 'pending'
    const p = h.runner.check().then(v => (settled = v))
    await flushMicrotasks()
    h.peersDefs[0].resolve('ok')
    await flushMicrotasks()
    h.reads[0].resolve(missingSnap())
    await flushMicrotasks()
    h.fireSync()
    await flushMicrotasks()
    expect(h.peersCalls()).toBe(2)
    h.clock.advance(SERVER_CHECK_LOCK_TIMEOUT_MS - 1)
    await flushMicrotasks()
    expect(settled, 'post-sync lock still pending at 999 ms').toBe('pending')
    h.clock.advance(1)
    await flushMicrotasks()
    expect(await p, 'post-sync lock times out false at 1000 ms').toBe(false)
    h.peersDefs[1].resolve('ok')
    await flushMicrotasks()
    expect(h.clock.pendingTimers()).toBe(0)
  }
  // Rejecting / throwing lock query AFTER in-sync -> returns false
  for (const mode of ['reject', 'throw'] as const) {
    let n = 0
    const h = makeServerCheckHarness({
      peers: () => {
        if (++n === 1) return Promise.resolve('ok')
        if (mode === 'throw') throw new Error('post-sync boom')
        return Promise.reject(new Error('post-sync reject'))
      },
    })
    const p = h.runner.check()
    await flushMicrotasks()
    h.reads[0].resolve(missingSnap())
    await flushMicrotasks()
    h.fireSync()
    expect(await p, `post-sync lock ${mode} returns false`).toBe(false)
  }
})

test('server check: an existing document or malformed snapshot fails closed with false', async () => {
  for (const [label, snap] of [
    ['existing document', existingSnap()],
    ['null', null],
    ['undefined', undefined],
    ['missing exists()', {}],
    ['non-boolean exists()', { exists: () => 'false' }],
    ['throwing exists()', { exists: () => { throw new Error('bad') } }],
  ] as const) {
    const h = makeServerCheckHarness({ peers: () => Promise.resolve('ok') })
    const p = h.runner.check()
    await flushMicrotasks()
    h.reads[0].resolve(snap)
    await flushMicrotasks()
    h.fireSync()
    expect(await p, `${label} returns false`).toBe(false)
  }
})

test('server check: two independent factories ask through deps.ask() with no shared key and zero arguments', async () => {
  const argsA: unknown[][] = []
  const argsB: unknown[][] = []
  let syncA: () => void = () => {}
  let syncB: () => void = () => {}
  const readA = deferred<unknown>()
  const readB = deferred<unknown>()

  const a = createServerCheck({
    canAsk: () => true,
    peers: () => Promise.resolve('ok'),
    now: () => 100_000,
    ask: (...args: unknown[]) => {
      argsA.push(args)
      return readA.promise
    },
    onSnapshotsInSync: cb => {
      syncA = cb
    },
  })
  const b = createServerCheck({
    canAsk: () => true,
    peers: () => Promise.resolve('ok'),
    now: () => 100_000,
    ask: (...args: unknown[]) => {
      argsB.push(args)
      return readB.promise
    },
    onSnapshotsInSync: cb => {
      syncB = cb
    },
  })

  const pA = a.check()
  const pB = b.check()
  await flushMicrotasks()
  expect(argsA, 'factory A calls ask() with no argument (no shared key)').toEqual([[]])
  expect(argsB, 'factory B calls ask() with no argument (no shared key)').toEqual([[]])

  let bSettled: boolean | 'pending' = 'pending'
  void pB.then(v => (bSettled = v))
  readA.resolve(missingSnap())
  await flushMicrotasks()
  syncA()
  expect(await pA).toBe(true)
  expect(bSettled, 'factory B stays independent of factory A').toBe('pending')

  readB.resolve(missingSnap())
  await flushMicrotasks()
  syncB()
  expect(await pB).toBe(true)
})

test('server check: a rejection or synchronous throw from ask gives false and never rejects', async () => {
  const h = makeServerCheckHarness({ peers: () => Promise.resolve('ok') })
  const p = h.runner.check()
  await flushMicrotasks()
  h.reads[0].reject(new Error('unavailable'))
  expect(await p).toBe(false)

  const hThrow = makeServerCheckHarness({
    peers: () => Promise.resolve('ok'),
    ask: () => {
      throw new Error('sync boom')
    },
  })
  expect(await hThrow.runner.check()).toBe(false)
})

test('server check: ineligible or stopped before call gives false with no lock query and no read', async () => {
  let eligible = false
  const h = makeServerCheckHarness({ canAsk: () => eligible })
  expect(await h.runner.check()).toBe(false)
  expect(h.peersCalls()).toBe(0)
  expect(h.askCalls()).toBe(0)

  eligible = true
  h.runner.stop()
  expect(await h.runner.check()).toBe(false)
  expect(h.peersCalls()).toBe(0)
  expect(h.askCalls()).toBe(0)
})

test('server check: stop() drains post-read in-sync waiters and pending lock waits as false (an unsettled read itself stays pending)', async () => {
  // 1. stop() drains a waiter waiting on onSnapshotsInSync after read answered
  {
    const h = makeServerCheckHarness({ peers: () => Promise.resolve('ok') })
    const p = h.runner.check()
    await flushMicrotasks()
    h.reads[0].resolve(missingSnap())
    await flushMicrotasks()
    h.runner.stop()
    expect(await p).toBe(false)
  }
  // 2. stop() drains a pending peers() wait and clears its timer
  {
    const h = makeServerCheckHarness()
    const p = h.runner.check()
    await flushMicrotasks()
    h.runner.stop()
    expect(await p).toBe(false)
    expect(h.clock.pendingTimers()).toBe(0)
  }
  // 3. canAsk turning false while read is in flight resolves false once read settles
  {
    let can = true
    const h = makeServerCheckHarness({ canAsk: () => can, peers: () => Promise.resolve('ok') })
    const p = h.runner.check()
    await flushMicrotasks()
    can = false
    h.reads[0].resolve(missingSnap())
    expect(await p).toBe(false)
  }
  // 4. An unsettled read itself stays pending even after stop()
  {
    const h = makeServerCheckHarness({ peers: () => Promise.resolve('ok') })
    let settled: boolean | 'pending' = 'pending'
    void h.runner.check().then(v => (settled = v))
    await flushMicrotasks()
    expect(h.askCalls()).toBe(1)
    h.runner.stop()
    await flushMicrotasks()
    expect(settled, 'unsettled ask() stays pending after stop()').toBe('pending')
  }
})

test('server check: lock answer age checked by clock in both phases (999 counts; 1000, 1500, -10 do not)', async () => {
  // Phase 1 (before ask): clock jumps BEFORE timers are serviced
  for (const [jumpMs, ok] of [
    [999, true],
    [1000, false],
    [1500, false],
    [-10, false],
  ] as const) {
    const h = makeServerCheckHarness()
    const p = h.runner.check()
    await flushMicrotasks()
    h.clock.jump(jumpMs)
    h.peersDefs[0].resolve('ok')
    await flushMicrotasks()
    if (ok) {
      expect(h.askCalls(), `phase 1 jump ${jumpMs} ms proceeds to ask`).toBe(1)
      h.reads[0].resolve(missingSnap())
      await flushMicrotasks()
      h.fireSync()
      await flushMicrotasks()
      h.peersDefs[1].resolve('ok')
      expect(await p, `phase 1 jump ${jumpMs} ms resolves true`).toBe(true)
    } else {
      expect(h.askCalls(), `phase 1 jump ${jumpMs} ms issues zero reads`).toBe(0)
      expect(await p, `phase 1 jump ${jumpMs} ms resolves false`).toBe(false)
    }
    expect(h.clock.pendingTimers(), `phase 1 jump ${jumpMs} ms clears timers`).toBe(0)
  }

  // Phase 2 (after in-sync): clock jumps BEFORE timers are serviced
  for (const [jumpMs, ok] of [
    [999, true],
    [1000, false],
    [1500, false],
    [-10, false],
  ] as const) {
    const h = makeServerCheckHarness()
    const p = h.runner.check()
    await flushMicrotasks()
    h.peersDefs[0].resolve('ok')
    await flushMicrotasks()
    h.reads[0].resolve(missingSnap())
    await flushMicrotasks()
    h.fireSync()
    await flushMicrotasks()
    expect(h.peersCalls()).toBe(2)
    h.clock.jump(jumpMs)
    h.peersDefs[1].resolve('ok')
    expect(await p, `phase 2 jump ${jumpMs} ms resolves ${ok}`).toBe(ok)
    expect(h.clock.pendingTimers(), `phase 2 jump ${jumpMs} ms clears timers`).toBe(0)
  }
})

test('server check: never rejects even if onSnapshotsInSync or canAsk throws', async () => {
  const r1 = createServerCheck({
    canAsk: () => true,
    peers: () => Promise.resolve('ok'),
    now: () => 100_000,
    ask: () => Promise.resolve(missingSnap()),
    onSnapshotsInSync: () => {
      throw new Error('sub failed')
    },
  })
  expect(await r1.check()).toBe(false)

  const r2 = createServerCheck({
    canAsk: () => {
      throw new Error('canAsk boom')
    },
    peers: () => Promise.resolve('ok'),
    now: () => 100_000,
    ask: () => Promise.resolve(missingSnap()),
    onSnapshotsInSync: () => () => {},
  })
  expect(await r2.check()).toBe(false)
})

// ---- WAKE HISTORY PURE FUNCTIONS (2026-12-15) ----

test('wake history: appendWakeHistory appends oldest-first, keeps the bound by dropping oldest, and handles odd inputs', () => {
  expect(WAKE_HISTORY_MAX).toBe(8)
  // Odd inputs: null / undefined / non-array start fresh
  const f1: WakeNudgeFacts = { time: 1_000, hidden_ms: 30_000, ms: 200, outcome: 'ok' }
  expect(appendWakeHistory(undefined, f1)).toEqual([f1])
  expect(appendWakeHistory(null, f1)).toEqual([f1])
  expect(appendWakeHistory('not-an-array' as unknown as WakeHistoryEntry[], f1)).toEqual([f1])

  // Appends up to WAKE_HISTORY_MAX + 3 entries: oldest 3 dropped, remaining 8 oldest-first
  let list: WakeHistoryEntry[] = []
  for (let i = 1; i <= WAKE_HISTORY_MAX + 3; i++) {
    list = appendWakeHistory(
      list,
      { time: i * 1_000, hidden_ms: 60_000, ms: i * 10, outcome: 'ok' },
      { hide: { ops: i, owes: i % 2 === 0 }, woke: { ops: 0, owes: false } }
    )
  }
  expect(list.length).toBe(WAKE_HISTORY_MAX)
  expect(list.map(e => e.time)).toEqual([4_000, 5_000, 6_000, 7_000, 8_000, 9_000, 10_000, 11_000])
  expect(list[0].hide).toEqual({ ops: 4, owes: true })
  expect(list[list.length - 1].hide).toEqual({ ops: 11, owes: false })
  // trigger stored only when 'timer' or 'unavailable'; omitted otherwise
  expect(appendWakeHistory([], f1, undefined, 'unavailable')[0].trigger).toBe('unavailable')
  expect(appendWakeHistory([], f1, undefined, 'timer')[0].trigger).toBe('timer')
  expect('trigger' in appendWakeHistory([], f1)[0]).toBe(false)
})

test('wake history: appendWakeHistory does not mutate inputs and omits undefined fields', () => {
  const prev: WakeHistoryEntry[] = [{ time: 1_000, hidden_ms: 25_000, ms: 100, outcome: 'ok' }]
  const prevSnap = JSON.stringify(prev)
  const facts: WakeNudgeFacts = { time: 2_000, hidden_ms: 40_000, ms: 3_000, outcome: 'held', reason: 'the restart is off' }
  const hide = { ops: 2, owes: true }
  const woke = { ops: 1, owes: false }
  const next = appendWakeHistory(prev, facts, { hide, woke })

  expect(JSON.stringify(prev), 'input history array untouched').toBe(prevSnap)
  expect(next.length).toBe(2)
  // Mutating caller's objects after append does not affect recorded entry
  hide.ops = 99
  woke.owes = true
  expect(next[1].hide).toEqual({ ops: 2, owes: true })
  expect(next[1].woke).toEqual({ ops: 1, owes: false })
  expect(next[1].reason).toBe('the restart is off')

  // No undefined keys (Firestore setDoc rejects undefined)
  const plain = appendWakeHistory([], { time: 3_000, hidden_ms: 20_000, ms: 50, outcome: 'ok' })[0]
  expect('reason' in plain).toBe(false)
  expect('hide' in plain).toBe(false)
  expect('woke' in plain).toBe(false)
  expect(Object.values(plain).some(v => v === undefined)).toBe(false)
})

test('wake history: mergeWakeMeasure updates the matching entry by time without mutating inputs, ignores unknown time, and strips undefined code', () => {
  expect(mergeWakeMeasure(undefined, { time: 1_000, hidden_ms: 60_000 })).toEqual([])
  expect(mergeWakeMeasure(null, { time: 1_000, hidden_ms: 60_000 })).toEqual([])
  expect(mergeWakeMeasure({} as unknown as WakeHistoryEntry[], { time: 1_000, hidden_ms: 60_000 })).toEqual([])

  const base: WakeHistoryEntry[] = [
    { time: 1_000, hidden_ms: 60_000, ms: 200, outcome: 'ok' },
    {
      time: 2_000,
      hidden_ms: 180_000,
      ms: 3_000,
      outcome: 'held',
      reason: 'the restart is off',
      hide: { ops: 1, owes: true },
      woke: { ops: 0, owes: false },
    },
  ]
  const baseSnap = JSON.stringify(base)

  // Unknown time changes nothing
  const unchanged = mergeWakeMeasure(base, {
    time: 9_999,
    hidden_ms: 180_000,
    late: { outcome: 'ok', ms: 5_000 },
  })
  expect(unchanged).toEqual(base)
  expect(unchanged).not.toBe(base)

  // First merge adds dry to entry with time=2_000 (keeps length 2, does not append)
  const withDry = mergeWakeMeasure(base, {
    time: 2_000,
    hidden_ms: 180_000,
    dry: { trigger: 'timer', outcome: 'restart', ms: 15 },
  })
  expect(JSON.stringify(base), 'original array and entry not mutated').toBe(baseSnap)
  expect(withDry.length).toBe(2)
  expect(withDry[1].dry).toEqual({ trigger: 'timer', outcome: 'restart', ms: 15 })
  expect(withDry[1].late).toBeUndefined()

  // Second merge adds late to the SAME entry and preserves dry/hide/woke
  const withBoth = mergeWakeMeasure(withDry, {
    time: 2_000,
    hidden_ms: 180_000,
    late: { outcome: 'ok', ms: 7_200 },
  })
  expect(withBoth.length).toBe(2)
  expect(withBoth[1].dry).toEqual({ trigger: 'timer', outcome: 'restart', ms: 15 })
  expect(withBoth[1].late).toEqual({ outcome: 'ok', ms: 7_200 })
  expect(withBoth[1].hide).toEqual({ ops: 1, owes: true })
  expect(withBoth[1].woke).toEqual({ ops: 0, owes: false })
  expect(withDry[1].late, 'prior snapshot still untouched for in-flight write').toBeUndefined()

  // Undefined `code` on late/dry error objects is omitted so Firestore setDoc never sees undefined
  const withUndefCode = mergeWakeMeasure(base, {
    time: 2_000,
    hidden_ms: 180_000,
    late: { outcome: 'error', ms: 4_500, code: undefined },
    dry: { trigger: 'timer', outcome: 'read_failed', ms: 80, code: undefined },
  })
  expect('code' in withUndefCode[1].late!).toBe(false)
  expect('code' in withUndefCode[1].dry!).toBe(false)
  expect(withUndefCode[1].late).toEqual({ outcome: 'error', ms: 4_500 })
  expect(withUndefCode[1].dry).toEqual({ trigger: 'timer', outcome: 'read_failed', ms: 80 })

  // Defined `code`, `reason`, `beat`, and `prior` survive merge + wakeSafe JSON round trip; undefined fields omitted
  const withDefined = mergeWakeMeasure(base, {
    time: 2_000,
    hidden_ms: 180_000,
    late: { outcome: 'error', ms: 4_500, code: 'unavailable' },
    dry: { trigger: 'timer', outcome: 'held', reason: 'could not confirm pending writes cleared', ms: 250, beat: 61_200, prior: true },
  })
  assertFirestoreSafe(withDefined, 'merge beat + prior')
  expect(withDefined[1].late).toEqual({ outcome: 'error', ms: 4_500, code: 'unavailable' })
  expect(withDefined[1].dry).toEqual({
    trigger: 'timer', outcome: 'held', reason: 'could not confirm pending writes cleared', ms: 250, beat: 61_200, prior: true,
  })
  const withZero = mergeWakeMeasure(base, {
    time: 2_000, hidden_ms: 180_000,
    dry: { trigger: 'timer', outcome: 'held', reason: 'could not confirm pending writes cleared', ms: 250, beat: 0 },
  })
  assertFirestoreSafe(withZero, 'merge beat=0')
  expect(withZero[1].dry).toEqual({ trigger: 'timer', outcome: 'held', reason: 'could not confirm pending writes cleared', ms: 250, beat: 0 })
  const withUndefBeat = mergeWakeMeasure(base, {
    time: 2_000, hidden_ms: 180_000,
    dry: { trigger: 'timer', outcome: 'held', reason: 'could not confirm pending writes cleared', ms: 250, beat: undefined, prior: undefined },
  })
  assertFirestoreSafe(withUndefBeat, 'merge undefined beat/prior')
  expect('beat' in withUndefBeat[1].dry! || 'prior' in withUndefBeat[1].dry!).toBe(false)
})

const walkFirestoreSafe = (v: unknown, path = 'root'): void => {
  expect(v, `${path} must not be undefined`).not.toBeUndefined()
  expect(typeof v, `${path} must not be function`).not.toBe('function')
  expect(typeof v, `${path} must not be symbol`).not.toBe('symbol')
  if (typeof v === 'number') {
    expect(Number.isFinite(v), `${path} must be finite (got ${v})`).toBe(true)
    return
  }
  if (Array.isArray(v)) {
    for (let i = 0; i < v.length; i++) {
      expect(i in v, `${path}[${i}] must not be sparse`).toBe(true)
      walkFirestoreSafe(v[i], `${path}[${i}]`)
    }
    return
  }
  if (v && typeof v === 'object') {
    expect(Object.getOwnPropertySymbols(v), `${path} must have no symbol keys`).toEqual([])
    for (const [k, val] of Object.entries(v)) {
      walkFirestoreSafe(val, `${path}.${k}`)
    }
  }
}
const keyShape = (v: unknown): unknown => {
  if (Array.isArray(v)) return v.map(keyShape)
  if (v && typeof v === 'object') {
    return Object.fromEntries(Object.keys(v).sort().map(k => [k, keyShape((v as Record<string, unknown>)[k])]))
  }
  return typeof v
}
const assertFirestoreSafe = (out: WakeHistoryEntry[], label: string) => {
  walkFirestoreSafe(out, label)
  const cloned = structuredClone(out)
  const jsoned = JSON.parse(JSON.stringify(out))
  expect(cloned, `${label}: structuredClone preserves value`).toEqual(out)
  expect(keyShape(jsoned), `${label}: JSON.stringify preserves exact keys`).toEqual(keyShape(out))
  expect(keyShape(cloned), `${label}: structuredClone preserves exact keys`).toEqual(keyShape(out))
}

test('wake history Firestore-safe: appendWakeHistory strips undefined fields, functions, symbols, and non-finite numbers', () => {
  const appendedUndef = appendWakeHistory([], {
    time: 1_000,
    hidden_ms: undefined,
    ms: 50,
    outcome: 'ok',
  } as unknown as WakeNudgeFacts)
  assertFirestoreSafe(appendedUndef, 'append undefined field')
  expect('hidden_ms' in appendedUndef[0]).toBe(false)

  const appendedNonFinite = appendWakeHistory([], {
    time: 2_000,
    hidden_ms: Number.POSITIVE_INFINITY,
    ms: Number.NaN,
    outcome: 'ok',
  })
  assertFirestoreSafe(appendedNonFinite, 'append non-finite numbers')
  expect(appendedNonFinite[0].hidden_ms).toBeNull()
  expect(appendedNonFinite[0].ms).toBeNull()

  const appendedFnSym = appendWakeHistory(
    [],
    {
      time: 3_000,
      hidden_ms: 30_000,
      ms: 100,
      outcome: (() => 'ok') as unknown as WakeNudgeFacts['outcome'],
      reason: Symbol('bad') as unknown as WakeNudgeFacts['reason'],
    },
    {
      hide: { ops: Number.NEGATIVE_INFINITY, owes: undefined as unknown as boolean },
      woke: { ops: Symbol('ops') as unknown as number, owes: (() => true) as unknown as boolean },
    }
  )
  assertFirestoreSafe(appendedFnSym, 'append function/symbol/non-finite')
  expect('outcome' in appendedFnSym[0]).toBe(false)
  expect('reason' in appendedFnSym[0]).toBe(false)
})

test('wake history Firestore-safe: mergeWakeMeasure strips dry held reason=undefined and late ms=undefined', () => {
  const base: WakeHistoryEntry[] = [
    { time: 4_000, hidden_ms: 180_000, ms: 3_000, outcome: 'held', reason: 'the restart is off' },
  ]
  const mergedDryUndef = mergeWakeMeasure(base, {
    time: 4_000,
    hidden_ms: 180_000,
    dry: {
      trigger: 'timer',
      outcome: 'held',
      reason: undefined as unknown as 'the restart is off',
      ms: 12,
    },
  })
  assertFirestoreSafe(mergedDryUndef, 'merge dry held reason=undefined')
  expect('reason' in mergedDryUndef[0].dry!).toBe(false)

  const mergedLateUndef = mergeWakeMeasure(base, {
    time: 4_000,
    hidden_ms: 180_000,
    late: { outcome: 'ok', ms: undefined as unknown as number },
  })
  assertFirestoreSafe(mergedLateUndef, 'merge late ms=undefined')
  expect('ms' in mergedLateUndef[0].late!).toBe(false)
})

test('wake history Firestore-safe: mergeWakeMeasure handles non-finite numbers and strips dirty input entries', () => {
  const base: WakeHistoryEntry[] = [
    { time: 4_000, hidden_ms: 180_000, ms: 3_000, outcome: 'held', reason: 'the restart is off' },
  ]
  const mergedNonFinite = mergeWakeMeasure(base, {
    time: 4_000,
    hidden_ms: 180_000,
    late: { outcome: 'ok', ms: Number.POSITIVE_INFINITY },
    dry: { trigger: 'timer', outcome: 'restart', ms: Number.NaN },
  })
  assertFirestoreSafe(mergedNonFinite, 'merge non-finite numbers')
  expect(mergedNonFinite[0].late!.ms).toBeNull()
  expect(mergedNonFinite[0].dry!.ms).toBeNull()

  const dirtyBase = [
    { time: 5_000, hidden_ms: undefined, ms: Number.NaN, outcome: 'ok' },
  ] as unknown as WakeHistoryEntry[]
  const unchangedDirty = mergeWakeMeasure(dirtyBase, { time: 9_999, hidden_ms: 60_000 })
  assertFirestoreSafe(unchangedDirty, 'merge unknown time on dirty history')
  expect('hidden_ms' in unchangedDirty[0]).toBe(false)
  expect(unchangedDirty[0].ms).toBeNull()
})

// ---- WAKE PUBLISH DELAYED-TIMER PIN (2026-12-16, review 0 point 1) ----

test('wake publish delayed timer: inline 60 s late timeout before startDry defers publication until dry finishes without spoiling waitForPendingWrites', async () => {
  // 1. Phone app (switch off): 57,000 ms added to runner's now after start, timer clock advanced
  // 3,000 ms -> startLate fires endLate inline at elapsed 60,000 ms before startDry starts
  {
    let nowOffset = 0
    const aloneDef = deferred<WakeNudgeAloneState>()
    const h = makeMeasureHarness({
      now: t => t + nowOffset,
      alone: () => aloneDef.promise,
    })
    h.runner.start(180_000, deferred().promise, true)
    nowOffset = 57_000
    h.clock.advance(3_000)
    expect(h.measures.at(-1)?.late, 'inline 60 s late timeout recorded').toEqual({ outcome: 'timeout', ms: 60_000 })
    expect(h.publishes, 'inline endLate must not publish before dry finishes').toEqual([])
    h.clock.advance(20)
    aloneDef.resolve('alone')
    await flushMicrotasks()
    expect(h.measures.at(-1)?.dry, 'dry result unspoiled by delayed-timer timeout').toEqual({
      trigger: 'timer',
      outcome: 'restart',
      ms: 20,
    })
    expect(h.publishes, 'exactly one combined publication after dry finishes').toEqual([
      { records: 1, measures: 2, restarts: 0, followups: 0, dry: 'restart', late: 'timeout' },
    ])
    expect(h.clock.pendingTimers()).toBe(0)
  }

  // 2. Outside phone app: delayed timer fires inline 60 s timeout and publishes once (not twice)
  {
    let nowOffset = 0
    const h = makeMeasureHarness({
      now: t => t + nowOffset,
      facts: () => ({ ...phoneOff(), phoneApp: false }),
    })
    h.runner.start(180_000, deferred().promise, true)
    nowOffset = 57_000
    h.clock.advance(3_000)
    expect(h.publishes, 'non-phone delayed timer publishes once with timeout').toEqual([
      { records: 1, measures: 1, restarts: 0, followups: 0, late: 'timeout' },
    ])
  }
})

// ---- RESTART FOLLOW-UP RESULT IN LATE (2026-12-16, third sitting) ----

test('wake restart followup: records ok, error with code, and 20 s timeout as late from attempt start with publication; cancel drops it', async () => {
  // 1. Follow-up read answers: late ok with ms from attempt start (restart + followup), log unchanged, published once more
  {
    const aloneDef = deferred<WakeNudgeAloneState>()
    const followDef = deferred<void>()
    const h = makeMeasureHarness({
      facts: phoneClear,
      alone: () => aloneDef.promise,
      followup: () => followDef.promise,
    })
    h.runner.start(180_000, deferred().promise, true)
    h.clock.advance(3_000)
    h.clock.advance(50)
    aloneDef.resolve('alone')
    await flushMicrotasks()
    expect(h.measures, 'no late yet while follow-up is in flight').toEqual([])
    expect(h.publishes, 'one publication at restart').toEqual([
      { records: 1, measures: 0, restarts: 1, followups: 1 },
    ])
    h.clock.advance(400)
    followDef.resolve()
    await flushMicrotasks()
    expect(h.logs[1], 'follow-up log line unchanged (ms since restart)').toBe(
      'wake: the read after the restart completed in 0.4 s'
    )
    expect(h.measures, 'late ok with ms from attempt start').toEqual([
      { time: 100_000, hidden_ms: 180_000, late: { outcome: 'ok', ms: 3_450 } },
    ])
    expect(h.publishes, 'republished once for follow-up ok').toEqual([
      { records: 1, measures: 0, restarts: 1, followups: 1 },
      { records: 1, measures: 1, restarts: 1, followups: 1, late: 'ok' },
    ])
    expect(h.clock.pendingTimers()).toBe(0)
  }

  // 2. Follow-up read fails with a code: late error with code and ms from attempt start, published once more
  {
    const followDef = deferred<void>()
    const h = makeMeasureHarness({ facts: phoneClear, followup: () => followDef.promise })
    h.runner.start(180_000, deferred().promise, true)
    h.clock.advance(3_000)
    await flushMicrotasks()
    h.clock.advance(1_200)
    followDef.reject({ code: 'unavailable' })
    await flushMicrotasks()
    expect(h.logs[1], 'follow-up error log line unchanged').toBe(
      'wake: the read after the restart failed (unavailable)'
    )
    expect(h.measures, 'late error with code and ms from attempt start').toEqual([
      { time: 100_000, hidden_ms: 180_000, late: { outcome: 'error', ms: 4_200, code: 'unavailable' } },
    ])
    expect(h.publishes, 'republished once for follow-up error').toEqual([
      { records: 1, measures: 0, restarts: 1, followups: 1 },
      { records: 1, measures: 1, restarts: 1, followups: 1, late: 'error' },
    ])
    expect(h.clock.pendingTimers()).toBe(0)
  }

  // 3. Follow-up read hits the 20 s limit: late timeout with ms from attempt start until limit ran out
  {
    const aloneDef = deferred<WakeNudgeAloneState>()
    const followDef = deferred<void>()
    const h = makeMeasureHarness({
      facts: phoneClear,
      alone: () => aloneDef.promise,
      followup: () => followDef.promise,
    })
    h.runner.start(180_000, deferred().promise, true)
    h.clock.advance(3_000)
    h.clock.advance(50)
    aloneDef.resolve('alone')
    await flushMicrotasks()
    h.clock.advance(20_000)
    expect(h.logs[1], 'follow-up timeout log line unchanged').toBe(
      'wake: the read after the restart has not completed in 20 s'
    )
    expect(h.measures, 'late timeout with ms from attempt start (3,050 + 20,000)').toEqual([
      { time: 100_000, hidden_ms: 180_000, late: { outcome: 'timeout', ms: 23_050 } },
    ])
    expect(h.publishes, 'republished once for follow-up timeout').toEqual([
      { records: 1, measures: 0, restarts: 1, followups: 1 },
      { records: 1, measures: 1, restarts: 1, followups: 1, late: 'timeout' },
    ])
    followDef.resolve()
    await flushMicrotasks()
    expect(h.measures.length, 'late resolve after timeout ignored').toBe(1)
    expect(h.publishes.length, 'late resolve after timeout does not republish').toBe(2)
    expect(h.clock.pendingTimers()).toBe(0)
  }

  // 4. Cancelled attempt (hide before follow-up settles) records and publishes nothing for the follow-up
  {
    const followDef = deferred<void>()
    const h = makeMeasureHarness({ facts: phoneClear, followup: () => followDef.promise })
    h.runner.start(180_000, deferred().promise, true)
    h.clock.advance(3_000)
    await flushMicrotasks()
    expect(h.publishes.length).toBe(1)
    h.clock.advance(500)
    h.runner.cancel()
    expect(h.clock.pendingTimers()).toBe(0)
    h.clock.advance(500)
    followDef.resolve()
    await flushMicrotasks()
    h.clock.advance(25_000)
    expect(h.measures, 'cancelled follow-up emits no measure').toEqual([])
    expect(h.publishes.length, 'cancelled follow-up publishes nothing').toBe(1)
    expect(h.logs.length, 'cancelled follow-up logs nothing').toBe(1)
  }
})

// Timer at 3,000 ms + lock answer 50 ms later -> restartAt = 103,050, offset = 3,050
async function startFollowupAt3050(nowOffsetRef = { value: 0 }) {
  const aloneDef = deferred<WakeNudgeAloneState>()
  const followDef = deferred<void>()
  const h = makeMeasureHarness({
    now: t => t + nowOffsetRef.value,
    facts: phoneClear,
    alone: () => aloneDef.promise,
    followup: () => followDef.promise,
  })
  h.runner.start(180_000, deferred().promise, true)
  h.clock.advance(3_000)
  h.clock.advance(50)
  aloneDef.resolve('alone')
  await flushMicrotasks()
  expect(h.publishes.length, 'initial restart published once').toBe(1)
  return { h, followDef }
}

test('wake restart followup timing (negative): omits -500 ms resolve/reject and negative offset with no extra publish', async () => {
  for (const mode of ['resolve', 'reject'] as const) {
    const { h, followDef } = await startFollowupAt3050()
    h.clock.jump(-500)
    if (mode == 'resolve') followDef.resolve()
    else followDef.reject({ code: 'unavailable' })
    await flushMicrotasks()
    expect(h.measures, `-500 (${mode}): omit late`).toEqual([])
    expect(h.publishes.length, `-500 (${mode}): no extra publication`).toBe(1)
    expect(h.clock.pendingTimers()).toBe(0)
  }

  // Negative offset (restartAt before wake start) omits late and skips extra publication
  const ref = { value: 0 }
  const aloneDef = deferred<WakeNudgeAloneState>()
  const followDef = deferred<void>()
  const h = makeMeasureHarness({
    now: t => t + ref.value,
    facts: phoneClear,
    alone: () => aloneDef.promise,
    followup: () => followDef.promise,
  })
  h.runner.start(180_000, deferred().promise, true)
  h.clock.advance(3_000)
  ref.value = -4_000
  aloneDef.resolve('alone')
  await flushMicrotasks()
  expect(h.publishes.length).toBe(1)
  h.clock.advance(400)
  followDef.resolve()
  await flushMicrotasks()
  expect(h.measures, 'negative offset omits late').toEqual([])
  expect(h.publishes.length, 'negative offset skips extra publication').toBe(1)
})

test('wake restart followup timing (boundary): 19,999 ms resolve ok at 23,049; 20,000 ms resolve timeout at 23,050', async () => {
  {
    const { h, followDef } = await startFollowupAt3050()
    h.clock.jump(19_999)
    followDef.resolve()
    await flushMicrotasks()
    expect(h.measures, '19,999 ms resolve -> ok at 23,049').toEqual([
      { time: 100_000, hidden_ms: 180_000, late: { outcome: 'ok', ms: 23_049 } },
    ])
    expect(h.publishes.length).toBe(2)
    expect(h.clock.pendingTimers()).toBe(0)
  }
  {
    const { h, followDef } = await startFollowupAt3050()
    h.clock.jump(20_000)
    followDef.resolve()
    await flushMicrotasks()
    expect(h.measures, '20,000 ms resolve -> timeout at 23,050').toEqual([
      { time: 100_000, hidden_ms: 180_000, late: { outcome: 'timeout', ms: 23_050 } },
    ])
    expect(h.logs[1]).toBe('wake: the read after the restart has not completed in 20 s')
    expect(h.publishes.length).toBe(2)
    expect(h.clock.pendingTimers()).toBe(0)
  }
})

test('wake restart followup timing (25 s resolve/reject): clamps to timeout at 23,050 for result and log', async () => {
  for (const mode of ['resolve', 'reject'] as const) {
    const { h, followDef } = await startFollowupAt3050()
    h.clock.jump(25_000)
    if (mode == 'resolve') followDef.resolve()
    else followDef.reject({ code: 'unavailable' })
    await flushMicrotasks()
    expect(h.measures, `25,000 ms (${mode}) -> timeout at 23,050`).toEqual([
      { time: 100_000, hidden_ms: 180_000, late: { outcome: 'timeout', ms: 23_050 } },
    ])
    expect(h.logs[1], `25,000 ms (${mode}) logs timeout at 20 s`).toBe(
      'wake: the read after the restart has not completed in 20 s'
    )
    expect(h.publishes.length).toBe(2)
    expect(h.clock.pendingTimers()).toBe(0)
  }
})

test('wake restart followup timing (25 s delayed timer): clamps to timeout at 23,050 for result and log', async () => {
  const ref = { value: 0 }
  const { h } = await startFollowupAt3050(ref)
  ref.value = 5_000
  h.clock.advance(20_000)
  expect(h.measures, '25,000 ms delayed timer -> timeout at 23,050').toEqual([
    { time: 100_000, hidden_ms: 180_000, late: { outcome: 'timeout', ms: 23_050 } },
  ])
  expect(h.logs[1]).toBe('wake: the read after the restart has not completed in 20 s')
  expect(h.publishes.length).toBe(2)
  expect(h.clock.pendingTimers()).toBe(0)
})

test('start_ms: recordStartMs records first non-cache sync-enabled snapshot once as non-negative safe integer', () => {
  expect(recordStartMs(undefined, { fromCache: true, syncDisabled: false }, 120)).toBeUndefined()
  expect(recordStartMs(undefined, { fromCache: false, syncDisabled: true }, 120)).toBeUndefined()
  expect(recordStartMs(undefined, { fromCache: false, syncDisabled: false }, 0)).toBe(0)
  expect(recordStartMs(undefined, { fromCache: false, syncDisabled: false }, 423.6)).toBe(424)
  expect(recordStartMs(undefined, { fromCache: false, syncDisabled: false }, Number.MAX_SAFE_INTEGER)).toBe(
    Number.MAX_SAFE_INTEGER
  )
  expect(recordStartMs(424, { fromCache: false, syncDisabled: false }, 9_999)).toBe(424)
  expect(recordStartMs(424, { fromCache: true, syncDisabled: false }, 10)).toBe(424)
  for (const bad of [-0.1, -5, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1]) {
    expect(recordStartMs(undefined, { fromCache: false, syncDisabled: false }, bad), `rejects ${bad}`).toBeUndefined()
  }
})

test('wake nudge recovering: sync recovering skips checkRestart on timer without recording or dispatching', async () => {
  const h = makeMeasureHarness({
    facts: () => ({ ...phoneClear(), recovering: true }),
    alone: () => Promise.resolve('alone'),
  })
  h.runner.start(180_000, deferred().promise, true)
  h.clock.advance(3_000)
  expect(h.aloneCalls(), 'alone not called').toBe(0)
  expect(h.restarts, 'zero dispatches').toEqual([])
  expect(h.records, 'nothing recorded').toEqual([])
  expect(h.logs, 'no wake log').toEqual([])
  expect(h.clock.pendingTimers(), 'no lingering timers').toBe(0)
})

test('wake nudge recovering: sync recovering skips checkRestart on unavailable without recording or dispatching', async () => {
  const h = makeMeasureHarness({
    facts: () => ({ ...phoneClear(), recovering: true }),
    alone: () => Promise.resolve('alone'),
  })
  const readDef = deferred<void>()
  h.runner.start(180_000, readDef.promise, true)
  h.clock.advance(10)
  readDef.reject({ code: 'unavailable' })
  await flushMicrotasks()
  expect(h.aloneCalls(), 'alone not called').toBe(0)
  expect(h.restarts, 'zero dispatches').toEqual([])
  expect(h.records, 'nothing recorded').toEqual([])
  expect(h.logs, 'no wake log').toEqual([])
  expect(h.clock.pendingTimers(), 'no lingering timers').toBe(0)
})

test('wake nudge recovering: recovering becoming true during alone() cancels before dispatch on timer', async () => {
  let recovering = false
  const aloneDef = deferred<WakeNudgeAloneState>()
  const h = makeMeasureHarness({
    facts: () => ({ ...phoneClear(), recovering }),
    alone: () => aloneDef.promise,
  })
  h.runner.start(180_000, deferred().promise, true)
  h.clock.advance(3_000)
  recovering = true
  aloneDef.resolve('alone')
  await flushMicrotasks()
  expect(h.restarts, 'zero dispatches').toEqual([])
  expect(h.records, 'nothing recorded').toEqual([])
  expect(h.logs, 'no wake log').toEqual([])
  expect(h.clock.pendingTimers(), 'no lingering timers').toBe(0)
})

test('wake nudge recovering: recovering becoming true during alone() cancels before dispatch on unavailable', async () => {
  let recovering = false
  const aloneDef = deferred<WakeNudgeAloneState>()
  const h = makeMeasureHarness({
    facts: () => ({ ...phoneClear(), recovering }),
    alone: () => aloneDef.promise,
  })
  const readDef = deferred<void>()
  h.runner.start(180_000, readDef.promise, true)
  h.clock.advance(10)
  readDef.reject({ code: 'unavailable' })
  await flushMicrotasks()
  recovering = true
  aloneDef.resolve('alone')
  await flushMicrotasks()
  expect(h.restarts, 'zero dispatches').toEqual([])
  expect(h.records, 'nothing recorded').toEqual([])
  expect(h.logs, 'no wake log').toEqual([])
  expect(h.clock.pendingTimers(), 'no lingering timers').toBe(0)
})

test('wake nudge recovering: recovering becoming true before alone() expiry cancels without recording', async () => {
  let recovering = false
  const h = makeMeasureHarness({
    facts: () => ({ ...phoneClear(), recovering }),
    alone: () => deferred<WakeNudgeAloneState>().promise,
  })
  h.runner.start(180_000, deferred().promise, true)
  h.clock.advance(3_000)
  recovering = true
  h.clock.advance(1_000)
  expect(h.restarts, 'zero dispatches').toEqual([])
  expect(h.records, 'nothing recorded').toEqual([])
  expect(h.logs, 'no wake log').toEqual([])
  expect(h.clock.pendingTimers(), 'no lingering timers').toBe(0)
})

test('wake nudge recovering: recovering becoming true during dry alone() cancels dry decision and flushes held publish', async () => {
  let recovering = false
  const aloneDef = deferred<WakeNudgeAloneState>()
  const h = makeMeasureHarness({
    facts: () => ({ ...phoneOff(), recovering }),
    alone: () => aloneDef.promise,
  })
  h.runner.start(180_000, deferred().promise, true)
  h.clock.advance(3_000)
  recovering = true
  aloneDef.resolve('alone')
  await flushMicrotasks()
  expect(h.restarts, 'zero dispatches').toEqual([])
  expect(h.measures, 'no dry measurement emitted').toEqual([])
  expect(h.logs.length, 'only initial held log').toBe(1)
  expect(h.publishes.length, 'deferred publish flushed on cancel').toBe(1)
})

test('wake nudge recovering: recovering becoming true during dry waitForPendingWrites() cancels dry decision and flushes held publish', async () => {
  let recovering = false
  const waitDef = deferred<void>()
  const h = makeMeasureHarness({
    facts: () => ({ ...phoneOff(), recovering }),
    alone: () => Promise.resolve('alone'),
    wait: () => waitDef.promise,
  })
  h.runner.start(180_000, deferred().promise, true)
  h.clock.advance(3_000)
  await flushMicrotasks()
  recovering = true
  waitDef.resolve()
  await flushMicrotasks()
  expect(h.restarts, 'zero dispatches').toEqual([])
  expect(h.measures, 'no dry measurement emitted').toEqual([])
  expect(h.logs.length, 'only initial held log').toBe(1)
  expect(h.publishes.length, 'deferred publish flushed on cancel').toBe(1)
})

test('wake nudge recovering: an in-flight read settling before checkRestart still records ok', async () => {
  let recovering = false
  const h = makeMeasureHarness({
    facts: () => ({ ...phoneClear(), recovering }),
    alone: () => Promise.resolve('alone'),
  })
  const readDef = deferred<void>()
  h.runner.start(180_000, readDef.promise, true)
  h.clock.advance(200)
  recovering = true
  readDef.resolve()
  await flushMicrotasks()
  expect(h.restarts, 'zero dispatches').toEqual([])
  expect(h.records.map(r => r.outcome), 'read answer recorded').toEqual(['ok'])
  expect(h.clock.pendingTimers(), 'no lingering timers').toBe(0)
})

test('wake nudge recovering: an in-flight read rejecting before checkRestart still records error', async () => {
  let recovering = false
  const h = makeMeasureHarness({
    facts: () => ({ ...phoneClear(), recovering }),
    alone: () => Promise.resolve('alone'),
  })
  const readDef = deferred<void>()
  h.runner.start(180_000, readDef.promise, true)
  h.clock.advance(200)
  recovering = true
  readDef.reject({ code: 'permission-denied' })
  await flushMicrotasks()
  expect(h.restarts, 'zero dispatches').toEqual([])
  expect(h.records.map(r => r.outcome), 'read error recorded').toEqual(['error'])
  expect(h.clock.pendingTimers(), 'no lingering timers').toBe(0)
})
