// the PAGE-CACHE RESTORE (2026-09-23). a page the browser parks in its back/forward cache — a back
// navigation, and on iOS every background tab Safari suspends (WebKit's page-suspension SPI runs
// the same BackForwardCache::suspendPage path, which fires the event whether or not the page is
// otherwise cacheable) — receives `pagehide` first, and the Firestore SDK's own pagehide handler
// (IndexedDbPersistence.attachWindowUnloadHook, @firebase/firestore 4.17) takes one of two
// branches on its client right there, by the UA. first, on every browser, it marks the client
// zombied (a localStorage entry the other tabs read as "closed without finishing its cleanup").
// the RESTRICTED branch — isSafari(), a UA with `Safari` and without `Chrome`, that also matches
// /(?:Version|Mobile)\/1[456]/: every iPhone WebKit browser, Safari, Chrome and Firefox alike,
// through the frozen `Mobile/15E148` token (none of them carries `Chrome`), and Safari 14, 15
// and 16 on Mac and iPad through `Version/1[456]` — puts the async queue in restricted mode with
// the queued work purged: every later operation returns a promise that never settles, the
// shutdown() the handler enqueues next included, so persistence stays open (the branch's point,
// WebKit bug 226547) and the zombie mark stays. the SHUTDOWN branch — every other UA: Chromium
// and Firefox anywhere, Safari on Mac and iPad outside 14-16 — keeps the queue live and runs that
// shutdown() on it: the metadata refresher cancelled, the visibility and pagehide handlers
// detached, the primary lease released and the client metadata deleted in one IndexedDB
// transaction, SimpleDb closed, and, once that transaction committed, the zombie mark removed
// again (it covers a shutdown the page freeze cuts short); the queue and the connection live on,
// so a later write can still settle, while the tab is out of the multi-tab protocol for good. on
// every browser the multi-tab WebStorageSharedClientState shuts down at pagehide too (its
// `storage` listener and its client entry removed). nothing registers `pageshow`: a restored
// page keeps the item set it was hidden with, receives no snapshot and no listener error, and on
// the restricted branch can save nothing — silently, until a reload. the SDK's restart is
// terminate() plus a fresh initializeFirestore(); the app reloads instead, since every listener
// and the item state would need rebuilding, and the restore decides one of three things:
// - `none`: an ordinary load's pageshow (not persisted), or a client on the memory cache (the
//   shared origin, see client-globals.ts), which installs no pagehide handler and survives;
// - `reload`: nothing unsaved — reload at once, the fastest way back to a live client;
// - `prompt`: an edit is unsaved (an item's text differs from its saved text, or an open editor
//   holds typed text) — ask first, since the reload discards it and the dead client could never
//   have saved it either.
export type RestoreAction = 'reload' | 'prompt' | 'none'

export function restoreAction(facts: {
  persisted: boolean // event.persisted: restored from the back/forward cache
  persistentCache: boolean // the client runs the persistent (IndexedDB) cache, whose pagehide handler leaves it dead
  // an item's text differs from its saved text (the beforeunload predicate), or an OPEN editor's
  // typed text differs from its item's text: the editor writes the textarea into item.editorText
  // live (ZWSP-augmented, see Editor.svelte onInput), while item.text is assigned only when
  // editing ends (onItemEditing in index.svelte), so the first test alone is false mid-edit
  unsaved: boolean
}): RestoreAction {
  if (!facts.persisted || !facts.persistentCache) return 'none'
  return facts.unsaved ? 'prompt' : 'reload'
}

// Post-pagehide return on the persistent cache: one decision per return, delegating persisted
// `pageshow` to `restoreAction` and deferring visible/focus/input one turn so a same-reactivation
// persisted `pageshow` cancels it. `press` shows the sign alone (no modal opened under a finger).
export type ReturnSignal = 'pageshow' | 'visible' | 'focus' | 'key' | 'press'
export type ReturnAction = 'none' | 'defer' | 'warn' | 'sign'
export function returnAction(facts: {
  signal: ReturnSignal; persisted?: boolean; visible: boolean
  persistentCache: boolean; sawPageHide: boolean; warned: boolean; settled?: boolean
}): ReturnAction {
  if (!facts.persistentCache || !facts.sawPageHide || facts.warned) return 'none'
  if (facts.signal == 'pageshow') return facts.persisted ? 'none' : 'warn'
  if (!facts.visible) return 'none'
  return !facts.settled ? 'defer' : facts.signal == 'press' ? 'sign' : 'warn'
}
export function createPageReturn<Timer = ReturnType<typeof setTimeout>>(deps: {
  isVisible: () => boolean; hasPersistentCache: () => boolean; isSyncActive: () => boolean; hasUnsaved: () => boolean
  onRestore: (action: 'reload' | 'prompt') => void
  onWarn: (action: 'warn' | 'sign', info: { signal: ReturnSignal; persisted: boolean; at: number }) => void
  now?: () => number; setTimer?: (fn: () => void, ms: number) => Timer; clearTimer?: (id: Timer | undefined) => void
}) {
  const now = deps.now ?? Date.now
  const setT = deps.setTimer ?? (((fn: () => void, ms: number) => setTimeout(fn, ms)) as unknown as (fn: () => void, ms: number) => Timer)
  const clearT = deps.clearTimer ?? ((id: Timer | undefined) => clearTimeout(id as unknown as ReturnType<typeof setTimeout>))
  let hide: { at: number; persisted: boolean } | null = null, pending: ReturnSignal | null = null, timer: Timer | undefined, warned = false
  const drop = () => { if (timer !== undefined) clearT(timer); timer = undefined; pending = null }
  const onReturn = (signal: ReturnSignal, persisted = false, settled = false) => {
    if (signal == 'pageshow') drop()
    if (signal == 'pageshow' && persisted) {
      hide = null
      if (warned || !deps.hasPersistentCache()) return
      const a = restoreAction({ persisted: true, persistentCache: true, unsaved: deps.hasUnsaved() })
      if (a == 'prompt') warned = true
      if (a != 'none') deps.onRestore(a)
      return
    }
    if (!hide) return
    if (warned) { hide = null; drop(); return }
    const a = returnAction({ signal, persisted, visible: deps.isVisible(), persistentCache: deps.hasPersistentCache() && deps.isSyncActive(), sawPageHide: true, warned: false, settled })
    if (a == 'none') return
    if (a == 'defer') {
      if (!pending || signal == 'press') pending = signal
      return void (timer ??= setT(() => { const s = pending ?? signal; drop(); onReturn(s, false, true) }, 0))
    }
    drop()
    const info = { signal, persisted: hide.persisted, at: hide.at }
    hide = null; warned = true
    deps.onWarn(a, info)
  }
  return {
    hasPendingHide: () => hide !== null,
    markWarned: () => { warned = true; hide = null; drop() },
    onPageHide: (persisted: boolean) => { drop(); if (!warned && deps.hasPersistentCache() && deps.isSyncActive()) hide = { at: now(), persisted } },
    onHidden: drop,
    onReturn,
  }
}

// sessionStorage key: the reload a restore makes stamps itself for the next load, whose init log
// says why it reloaded (console.debug: on a phone, readable only through a tethered Web Inspector)
// and whose window._restored_reload_at holds the stamp (readable from any console, or an item),
// since the restore itself leaves no trace. the stamp is diagnostic only: storage access can throw
// (Safari's "Block All Cookies"), so both ends guard it and never gate the recovery on it
export const RESTORED_RELOAD_KEY = 'mindpage_restored_reload'

// THE RESUME PROBE (2026-09-30). the owner's iPhone home-screen app showed stale items until a
// full restart. the HYPOTHESIS this guards against (the tethered session confirms or corrects it):
// a page the OS suspends without parking it in the page cache (a home-screen web app above all)
// comes back with no persisted pageshow, so the restore above never runs for it, and it turns
// visible again holding the client it was hidden with, whose Firestore stream the suspension may
// have killed on the wire (a dead socket raises no error until a write fails, and the Listen
// stream only reads), or, when the SDK's pagehide handler did run at the suspension, the
// restricted queue described above where nothing settles (the suite's dead-client witness proves
// that branch, not what the phone emits). either way the page shows the item set it was hidden
// with, and nothing says so. so a page that becomes visible after a long enough hide asks the
// server one small question with a deadline: a read of its own instance record from the server
// (getDocFromServer rides the same Listen stream as the items listener, so an answer means the
// listener's transport is live too). an answer in time is `ok`; an error is a client that could
// answer at all (offline, denied, a missing record) and is left alone, its transport left to the
// SDK's own reconnection; no answer by the deadline is the RECOVERY HEURISTIC: the client cannot
// be relied on, and the page recovers as the restore does (a reload at once, or after asking when
// an edit is unsaved: the reload discards it, which a client that answers nothing is unlikely to
// have saved either). the deadline proves nothing about the cause (the SDK itself allows ten
// seconds before it calls a stalled connection offline); it is the price of a reload against the
// price of a silently stale page, tuned on real-device evidence. the check runs after a hide long
// enough for a suspension to matter (a tab switch and back leaves the stream alone) and on a
// signed-in client (an anonymous page has no instance record to read); a resume while the browser
// reports itself OFFLINE defers it (a probe under it could only fail fast or time out; the online
// status establishes no reachability either, but a probe under it is at least not doomed) and
// the `online` event runs it while the page is still visible (review 0 R1: a restricted queue
// survives the network's return, so the deferred check is the page's one chance short of a
// restart). an attempt is INVALIDATED when the page hides or goes offline before its deadline
// (review 0 R2): its late result recovers nothing, while the check itself stays pending until an
// attempt of it is accepted (review 1 R4: `ResumeSchedule` below)
// the thresholds, retuned the same day (the owner's gen14 tabs all reloaded after a 9.5-minute
// laptop suspend under 15 s / 8 s / 2 s: the probe ran the moment Wi-Fi came back, while DNS and
// the IPv6 route were still settling, and a desktop tab after a sleep is slow, not dead; the stale
// state this guards against follows HOURS in the background, so the thresholds err toward never
// probing a short absence): a hide shorter than 30 minutes raises no check of its own, the
// server gets 20 seconds, and a deferred check waits 5 seconds after the `online` event
export const RESUME_PROBE_AFTER_MS = 30 * 60_000
export const RESUME_PROBE_TIMEOUT_MS = 20_000 // the server's deadline
// the deferred check waits this long after the `online` event: the SDK restarts its streams on
// the same event, and a read issued at once fails fast as `unavailable` (an error, which recovers
// nothing) instead of asking the server; a resumed laptop's network needs a few seconds more
export const RESUME_ONLINE_GRACE_MS = 5_000
export type ProbeOutcome = 'ok' | 'timeout' | 'error'

// THE RESUME SCHEDULE (review 1 R4): a qualifying hide raises a CHECK that stays pending until
// an attempt of it reaches an accepted outcome, through every interruption: a hide or an offline
// event before the deadline invalidates the pending attempt (its late result is stale: nothing
// recorded, nothing recovered), never the check, so the next time the page is visible and
// online a fresh attempt runs with a fresh deadline, its hide short or not (a one-second app
// switch during a probe, a connection dropping and returning under a visible page, a deferred
// check interrupted before it starts). the caller owns the clock, the events and the probe
// itself; this object owns what is due
export class ResumeSchedule {
  pending = 0 // the hide length of the unfinished check (0: none)
  attempt = 0 // the current attempt's number: a hide or an offline event moves it on

  // the page turned hidden, or the browser went offline: the pending attempt is stale, the check stays
  invalidate(): void {
    this.attempt++
  }

  // the page turned visible after `hiddenMs`: the hide length to probe for now, or 0 (a hide
  // too short with no check pending, an anonymous page, or offline: the check waits for the
  // `online` event)
  shown(facts: { hiddenMs: number; online: boolean; anonymous: boolean }): number {
    if (facts.anonymous) return 0
    if (facts.hiddenMs >= RESUME_PROBE_AFTER_MS) this.pending = facts.hiddenMs
    return facts.online ? this.pending : 0
  }

  // the browser came back online (after the grace) with the page visible: the pending check, or 0
  online(facts: { visible: boolean; anonymous: boolean }): number {
    return facts.visible && !facts.anonymous ? this.pending : 0
  }

  // a fresh attempt: its number, compared at its end
  begin(): number {
    return ++this.attempt
  }

  // an attempt ended: accepted when it is still the current one (the check is done), stale otherwise
  settled(attempt: number): boolean {
    if (attempt != this.attempt) return false
    this.pending = 0
    return true
  }
}

// what an accepted outcome calls for: a timeout recovers, an answer or an error changes nothing
export function resumeAction(facts: { outcome: ProbeOutcome; unsaved: boolean }): RestoreAction {
  if (facts.outcome != 'timeout') return 'none'
  return facts.unsaved ? 'prompt' : 'reload'
}

// sessionStorage key: the reload a timed-out probe makes stamps itself for the next load (a JSON
// record: the reload's time, the hide's length and the probe's duration in ms), whose init log
// says why it reloaded and whose window._probe_reload_at holds the time; the reloaded page's
// instance record carries both stamps as `reloaded` (see updateInstance in index.svelte), so the
// #status item shows a recovery from any device. diagnostic only, guarded like RESTORED_RELOAD_KEY
export const PROBE_RELOAD_KEY = 'mindpage_probe_reload'

// THE WAKE NUDGE (2026-12-14): after a hide >= 20 s while online and signed in, the page issues
// one unwrapped `getDocFromServer` on its own instance record (shared with the 30-min probe when
// due), which can wake an open-but-dead channel in 1 RTT where the old channel's request gets an
// answer back (not for a silent black hole), and logs `console.debug` lines on every eligible
// device. RELEASED: the wake read (shared with the probe when due), its console lines, and the
// diagnostic measurement below; NO restart runs (`WAKE_NUDGE_RESTART = false`), no reload, no
// prompt, and no extra server read. A recorded wake and its dry/late updates schedule
// `updateInstance()` via `onPublish` (deferred across an active dry phase until `endDry()` or
// `cancel()` so the same wake's `waitForPendingWrites()` is not held by its own publication;
// it queues a `setTimeout` task first, which inside prepares the console, rechecks ownership,
// and writes via `rawSetDoc`, not a write in the same instant). This reduces but does not end
// loss (a freeze or kill before local commit or cleared storage still loses the wake, a
// memory-only cache and iOS restricted `pagehide` put it at risk, and an iPhone force-quit is
// unverified), an unsent publication can hold a LATER wake's dry check (`beat`/`prior`, so
// pre- and post-release numbers must be read apart), and pre-existing other writers during a
// dry phase (the 30-min probe's `unavailable` path, an already scheduled task) remain
// unguarded.
// MEASUREMENT (diagnostic only; never dispatches, restarts, or issues a follow-up read):
// (A) On every device, after a timer-triggered `held` at 3 s the original read is still in flight;
// when it settles later, log one late line (answered, failed with code, or `no answer 60 s after
// the wake` once at or beyond `WAKE_NUDGE_LATE_TIMEOUT_MS` from attempt start; dropped silently on
// cancel, a newer attempt, or an inconsistent backward clock jump — negative elapsed time at the
// hold skips arming and a read dated before the hold is discarded without fabricating a timeout,
// while dry processing still continues).
// (B) On an iPhone (Home Screen app or browser) alone, when `held` with `the restart is off`
// (both triggers; an iPhone browser always takes this measurement-only path even with
// `window._wake_nudge_restart = true`), run a dry decision for the PROPOSED rule (the real guards
// with `restartOn: true` plus the write check below; the Home Screen app's switch-on path
// requests a restart right after `alone()` without waiting on writes): synchronous refusals first,
// then `alone()` under the 1 s limit and fresh checks,
// then (C) one bounded `waitForPendingWrites` (`WAKE_NUDGE_PENDING_WRITES_TIMEOUT_MS` = 250 ms,
// also inside the 1 s limit from the lock query, keeping the outstanding flag until the SDK wait
// settles because the deadline cannot cancel it and releasing it early could pile up callbacks)
// and fresh checks again. On any read settlement (success or rejection, `unavailable` included),
// an already-expired dry phase ends with that phase's timeout hold; only an in-time `unavailable`
// rejection continues the dry decision. Logs one line qualified by `with the proposed write
// check`: `it would have requested a restart`, `it would have held (<reason>)`, `it would not have
// restarted (the server answered first)` if the original read succeeded within the active
// deadline, or `it would not have restarted (the read failed: <code>)` on a non-`unavailable` read
// rejection within the active deadline.
// `window._wake_nudge` keeps its `WakeNudgeFacts` shape unchanged; `window._wake_nudge_measure`
// records the latest measured attempt's `{ time, hidden_ms, dry?, late? }` (matching `time` to
// `window._wake_nudge.time` for the same attempt; `dry`: `{ trigger, outcome: 'restart' | 'held' |
// 'answered_first' | 'read_failed', reason?, code?, ms }` where `ms` is dry-decision duration from
// lock-check start; `late`: `{ outcome: 'ok' | 'error' | 'timeout', ms, code? }` where `ms` counts
// from the attempt's start; for a held wake it follows the original read for up to 60 s from the
// wake, whereas for a restart it is optional and follows a separate follow-up read for up to 20 s
// from the restart request, so the two are not the same measure).
// BUILT AND TESTED BUT OFF: both live restarts (`timer` at 3 s and `unavailable` fast path,
// enabled for rows/console via `window._wake_nudge_restart = true`), limited to the iPhone Home
// Screen app (`navigator.platform === 'iPhone'` and `navigator.standalone === true`; an iPhone
// browser keeps `restartOn = false` and runs only the dry measurement above) when the fresh
// `navigator.locks.query()` snapshot (within 0 <= age < 1 s; can be stale on delivery, not atomic
// exclusion) shows this tab's own `mindpage-tab:` marker held and zero other held or pending
// markers, AND this page has none of its own tracked writes/server-only reads in flight (heartbeat
// and this read excepted; default-source reads, batches restored from an earlier load, and work
// starting after dispatch are not seen), no owed hidden write, and no pending return/recovery
// prompt/reload (restarts also run while the 30-min probe waits on the shared read); no restart
// on desktop, iPad/iPod/Mac, or in a browser tab, or when the tab-lock snapshot sees another
// marker, misses this tab's own marker, or does not arrive within 1 s. After a restart request,
// one follow-up read logs when it completes or times out at 20 s.
// FIRST RULE: the nudge itself never reloads or prompts; its only visible output is the console
// debug lines the owner asked for (summary dot + header console entries). With the switch on, a
// restart can run while the 30-minute check waits on the shared read (its 20 s deadline from the
// wake is unchanged): a replacement stream that opens and then stays silent lets the check time
// out at 20 s and reload (or prompt); a replacement that fails before it opens, or does not open
// within the client's 10 s, ends the check as an error with no reload (accepted 2026-12-18).
// RISKS (both triggers): (a) with restarts on, replacing a slow working stream (`timer`) OR
// resetting Firestore's retry timing (`unavailable`, where forced attempts can fall inside an
// outage so the next successful connection comes later than it would have) can make a first save
// of a hidden store in that gap fail its confirmation; the alert shows, and the change stays only
// in page memory until that store changes again (a reload before that loses it); (b) a write
// restored from an earlier load, or left by a window that has gone, can be sent again by a
// restart, so an older version can replace a newer write from another device.
// Enable `WAKE_NUDGE_RESTART` only once the hidden save's retry is fixed, or upon the owner's
// explicit acceptance of risk (a).
// 20 s skips quick switches; 3 s lets live replies settle; 10 s caps churn (counting real `online`).
export const WAKE_NUDGE_AFTER_MS = 20_000
export const WAKE_NUDGE_RESTART_MS = 3_000
export const WAKE_NUDGE_COOLDOWN_MS = 10_000
export const WAKE_NUDGE_ALONE_TIMEOUT_MS = 1_000
export const WAKE_NUDGE_FOLLOWUP_TIMEOUT_MS = 20_000
export const WAKE_NUDGE_LATE_TIMEOUT_MS = 60_000
export const WAKE_NUDGE_PENDING_WRITES_TIMEOUT_MS = 250
// Off as released for both triggers until the hidden-save retry is fixed or risk (a) is explicitly accepted
export const WAKE_NUDGE_RESTART = false
export type WakeNudgeAction = 'none' | 'read' | 'nudge'
export type WakeNudgeOutcome = 'ok' | 'restart' | 'held' | 'error'
export type WakeNudgeTrigger = 'timer' | 'unavailable'
export type WakeNudgeAloneState = 'alone' | 'other' | 'unknown'
export type TabLockSnapshot = {
  ownHeld: boolean
  otherHeld: number
  otherPending: number
}
export type WakeNudgeHoldReason =
  | "not the phone's app"
  | 'the restart is off'
  | 'another window'
  | 'other windows unknown'
  | 'a save or read under way'
  | 'just restarted'
  | 'hidden or offline'
export type WakeNudgeDryHoldReason = WakeNudgeHoldReason | 'could not confirm pending writes cleared'
export type WakeNudgeFacts = {
  time: number
  hidden_ms: number
  ms: number
  outcome: WakeNudgeOutcome
  reason?: WakeNudgeHoldReason
}
export type WakeNudgeDryResult =
  | { trigger: WakeNudgeTrigger; outcome: 'restart'; ms: number }
  | { trigger: WakeNudgeTrigger; outcome: 'held'; reason: WakeNudgeDryHoldReason; ms: number; beat?: number; prior?: true }
  | { trigger: WakeNudgeTrigger; outcome: 'answered_first'; ms: number }
  | { trigger: WakeNudgeTrigger; outcome: 'read_failed'; code?: string; ms: number }
export type WakeNudgeLateResult =
  | { outcome: 'ok'; ms: number }
  | { outcome: 'error'; ms: number; code?: string }
  | { outcome: 'timeout'; ms: number }
export type WakeNudgeMeasure = {
  time: number
  hidden_ms: number
  dry?: WakeNudgeDryResult
  late?: WakeNudgeLateResult
}
export const WAKE_HISTORY_MAX = 8
export type WakeUnsent = { ops: number; owes: boolean }
export type WakeHistoryEntry = WakeNudgeFacts & {
  trigger?: WakeNudgeTrigger; hide?: WakeUnsent; woke?: WakeUnsent; late?: WakeNudgeLateResult; dry?: WakeNudgeDryResult
}
// rawSetDoc runs without ignoreUndefinedProperties and throws synchronously on undefined, functions, or symbols
// (killing updateInstance's heartbeat); JSON round-trip strips them at every depth and turns non-finite numbers into null.
const wakeSafe = <T>(v: T): T => JSON.parse(JSON.stringify(v, (_, x) => (typeof x == 'bigint' ? null : x)))
const pickLate = (l: WakeNudgeLateResult): WakeNudgeLateResult =>
  l.outcome == 'error' ? { outcome: 'error', ms: l.ms, code: l.code } : { outcome: l.outcome, ms: l.ms }
const pickDry = (d: WakeNudgeDryResult): WakeNudgeDryResult =>
  d.outcome == 'held'
    ? { trigger: d.trigger, outcome: 'held', reason: d.reason, ms: d.ms,
        ...(d.beat !== undefined ? { beat: d.beat } : {}), ...(d.prior === true ? { prior: true as const } : {}) }
    : d.outcome == 'read_failed'
      ? { trigger: d.trigger, outcome: 'read_failed', ms: d.ms, code: d.code }
      : { trigger: d.trigger, outcome: d.outcome, ms: d.ms }
// Appends one wake attempt (oldest first) bounded to WAKE_HISTORY_MAX without mutating inputs.
export function appendWakeHistory(
  history: readonly WakeHistoryEntry[] | null | undefined,
  facts: WakeNudgeFacts,
  unsent?: { hide?: WakeUnsent; woke?: WakeUnsent },
  trigger?: WakeNudgeTrigger
): WakeHistoryEntry[] {
  const entry: WakeHistoryEntry = {
    time: facts.time, hidden_ms: facts.hidden_ms, ms: facts.ms, outcome: facts.outcome,
    ...(facts.reason !== undefined ? { reason: facts.reason } : {}),
    ...(trigger == 'timer' || trigger == 'unavailable' ? { trigger } : {}),
    ...(unsent?.hide ? { hide: { ops: unsent.hide.ops, owes: unsent.hide.owes } } : {}),
    ...(unsent?.woke ? { woke: { ops: unsent.woke.ops, owes: unsent.woke.owes } } : {}),
  }
  return wakeSafe([...(Array.isArray(history) ? history : []), entry].slice(-WAKE_HISTORY_MAX))
}
// Merges a late/dry measurement into the matching entry by `time`; unknown `time` changes nothing.
export function mergeWakeMeasure(
  history: readonly WakeHistoryEntry[] | null | undefined,
  measure: WakeNudgeMeasure
): WakeHistoryEntry[] {
  if (!Array.isArray(history)) return []
  let idx = -1
  for (let i = history.length - 1; i >= 0; i--)
    if (typeof measure.time == 'number' && history[i]?.time === measure.time) { idx = i; break }
  if (idx < 0) return wakeSafe(history.slice())
  const next = history.slice()
  next[idx] = { ...history[idx], ...(measure.late ? { late: pickLate(measure.late) } : {}), ...(measure.dry ? { dry: pickDry(measure.dry) } : {}) }
  return wakeSafe(next)
}
export type WakeNudgeRestartFacts = {
  phoneApp: boolean
  restartOn: boolean
  alone: WakeNudgeAloneState
  visible: boolean
  online: boolean
  sinceRestartMs: number
  serverOpsInFlight: number
  hiddenOwes: boolean
  recovering?: boolean
}
export type WakeNudgeSyncFacts = Omit<WakeNudgeRestartFacts, 'alone'>
export type WakeFollowupResult =
  | { outcome: 'ok'; ms: number }
  | { outcome: 'timeout'; ms: number }
  | { outcome: 'error'; code?: string }

// Narrow positive check for an iPhone (Home Screen app or browser; leaves iPad, iPod, Mac, desktop read-only)
export function wakeNudgePhoneApp(facts: { platform?: unknown; standalone?: unknown }): boolean {
  return facts.platform === 'iPhone'
}

// Summarizes `mindpage-tab:` locks from a `navigator.locks.query()` snapshot (note: per Web Locks
// spec, a query snapshot can be stale on delivery, so this is a precaution rather than atomic exclusion)
export function wakeNudgeTabLockCounts(
  snapshot: { held?: readonly { name?: string }[]; pending?: readonly { name?: string }[] } | null | undefined,
  ownLock: string,
  prefix = 'mindpage-tab:'
): TabLockSnapshot | null {
  if (!snapshot || !ownLock) return null
  const isTab = (l: { name?: string }) => typeof l.name == 'string' && l.name.startsWith(prefix)
  const held = (snapshot.held ?? []).filter(isTab)
  const pending = (snapshot.pending ?? []).filter(isTab)
  return {
    ownHeld: held.some(l => l.name === ownLock),
    otherHeld: held.filter(l => l.name !== ownLock).length,
    otherPending: pending.filter(l => l.name !== ownLock).length,
  }
}

export function wakeNudgeAloneFromLocks(counts: TabLockSnapshot | null): WakeNudgeAloneState {
  if (!counts) return 'unknown'
  if (counts.otherHeld > 0 || counts.otherPending > 0) return 'other'
  if (!counts.ownHeld) return 'unknown'
  return 'alone'
}

// Revision-carrying prefix for `mindpage-tab:` locks held by builds carrying the 2026-12-18
// `@firebase/firestore` patch (`View.isSynced` + watch-bounded read time). Keeps the
// `mindpage-tab:` prefix so older builds, `wakeNudge`, and `/_clear_cache` still see every tab.
// An incompatible successor names its lock `mindpage-tab:r3:` followed by its unique part and
// requires that revision; never nest it under `r2:`.
export const SERVER_CHECK_TAB_LOCK_PREFIX = 'mindpage-tab:r2:'
export type ServerCheckPeersState = 'ok' | 'old' | 'unknown'

// Checks whether every participating `mindpage-tab:` window in a `navigator.locks.query()` snapshot
// runs a build carrying `revPrefix`: compatible samples permit an early release subject to the
// check's other conditions, and a legacy marker seen in either sample vetoes that check.
export function serverCheckPeersFromLocks(
  snapshot: { held?: readonly { name?: string }[]; pending?: readonly { name?: string }[] } | null | undefined,
  ownLock: string,
  prefix = 'mindpage-tab:',
  revPrefix = SERVER_CHECK_TAB_LOCK_PREFIX
): ServerCheckPeersState {
  if (!snapshot || !ownLock || !ownLock.startsWith(revPrefix)) return 'unknown'
  const isTab = (l: { name?: string }) => typeof l.name == 'string' && l.name.startsWith(prefix)
  const held = (snapshot.held ?? []).filter(isTab)
  const pending = (snapshot.pending ?? []).filter(isTab)
  const others = [...held, ...pending].filter(l => l.name !== ownLock)
  if (others.some(l => !l.name!.startsWith(revPrefix))) return 'old'
  if (!held.some(l => l.name === ownLock)) return 'unknown'
  return 'ok'
}

export function wakeNudgeAction(facts: { hiddenMs: number; online: boolean; anonymous: boolean; sinceRestartMs: number }): WakeNudgeAction {
  if (facts.anonymous || !facts.online || facts.hiddenMs < WAKE_NUDGE_AFTER_MS) return 'none'
  return facts.sinceRestartMs < WAKE_NUDGE_COOLDOWN_MS ? 'read' : 'nudge'
}

// ONE function returning the first refusing reason (in priority order) or null when all guards hold
export function wakeNudgeHoldReason(
  facts: WakeNudgeRestartFacts & { trigger: WakeNudgeTrigger; allowRestart?: boolean }
): WakeNudgeHoldReason | null {
  if (!facts.phoneApp) return "not the phone's app"
  if (!facts.restartOn) return 'the restart is off'
  if (facts.alone == 'other') return 'another window'
  if (facts.alone == 'unknown') return 'other windows unknown'
  if (facts.serverOpsInFlight > 0 || facts.hiddenOwes) return 'a save or read under way'
  if (facts.allowRestart === false || facts.sinceRestartMs < WAKE_NUDGE_COOLDOWN_MS) return 'just restarted'
  if (!facts.visible || !facts.online) return 'hidden or offline'
  return null
}

function formatAwayDuration(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000))
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = total % 60
  if (h > 0) return m > 0 ? `${h}h ${m}m` : `${h}h`
  if (m > 0) return s > 0 ? `${m}m ${s}s` : `${m}m`
  return `${s}s`
}

const formatSec = (ms: number) => (Math.max(0, ms) / 1000).toFixed(1)
const formatHoldReason = (r?: WakeNudgeDryHoldReason) => (r === "not the phone's app" ? 'not an iPhone' : (r ?? 'unknown'))

export function formatWakeNudgeLog(facts: WakeNudgeFacts, detail?: { trigger?: WakeNudgeTrigger; code?: string }): string {
  const away = formatAwayDuration(facts.hidden_ms)
  if (facts.outcome == 'ok') return `wake: away ${away}; the server answered in ${formatSec(facts.ms)} s`
  if (facts.outcome == 'error') return `wake: away ${away}; the read failed (${detail?.code || 'unknown'})`
  const lead = detail?.trigger == 'unavailable' ? 'the read failed (unavailable)' : `no answer in ${formatSec(facts.ms)} s`
  if (facts.outcome == 'restart') return `wake: away ${away}; ${lead}; restart requested`
  return `wake: away ${away}; ${lead}; restart held (${formatHoldReason(facts.reason)})`
}

export function formatWakeFollowupLog(result: WakeFollowupResult): string {
  if (result.outcome == 'ok') return `wake: the read after the restart completed in ${formatSec(result.ms)} s`
  if (result.outcome == 'timeout')
    return `wake: the read after the restart has not completed in ${Math.round(Math.max(0, result.ms) / 1000)} s`
  return `wake: the read after the restart failed (${result.code || 'unknown'})`
}

export function formatWakeLateLog(result: WakeNudgeLateResult): string {
  if (result.outcome == 'ok') return `wake: the server answered ${formatSec(result.ms)} s after the wake`
  if (result.outcome == 'timeout') return `wake: no answer ${Math.round(Math.max(0, result.ms) / 1000)} s after the wake`
  return `wake: the read failed ${formatSec(result.ms)} s after the wake (${result.code || 'unknown'})`
}

export function formatWakeDryLog(result: WakeNudgeDryResult): string {
  if (result.outcome == 'restart') return 'wake: with the proposed write check it would have requested a restart'
  if (result.outcome == 'answered_first')
    return 'wake: with the proposed write check it would not have restarted (the server answered first)'
  if (result.outcome == 'read_failed')
    return `wake: with the proposed write check it would not have restarted (the read failed: ${result.code || 'unknown'})`
  return `wake: with the proposed write check it would have held (${formatHoldReason(result.reason)})`
}

const ageValid = (age: number, limit: number) => age >= 0 && age < limit

// owns the active nudge attempt, its async alone() check, its follow-up read, its diagnostic
// late-answer/dry-decision measurement, and all timers: every timer clearance lives behind the
// attempt ownership guard (`id == attempt`), so a stale callback or timer can never cancel a newer
// attempt's timer; `pendingWritesWaitInFlight` spans attempts until the SDK wait settles (the
// deadline cannot cancel it, and releasing the flag early could pile up callbacks)
export function createOwnWriteTracker() {
  const sent: number[] = []
  const track = (write: Promise<unknown>, sentAt: number) => {
    sent.push(sentAt)
    const settled = () => { const i = sent.indexOf(sentAt); if (i >= 0) sent.splice(i, 1) }
    void write.then(settled, settled)
  }
  return { track, age: (now: number) => (sent.length ? now - sent[0] : undefined) }
}

export function createWakeNudgeRunner<Timer = ReturnType<typeof setTimeout>>(deps: {
  now: () => number
  setTimer: (fn: () => void, ms: number) => Timer
  clearTimer: (id: Timer | undefined) => void
  restartFacts: (now: number) => WakeNudgeSyncFacts
  alone: () => Promise<WakeNudgeAloneState>
  onRecord: (facts: WakeNudgeFacts, trigger?: WakeNudgeTrigger) => void
  onRestart: (now: number) => void
  onLog?: (line: string) => void
  onMeasure?: (measure: WakeNudgeMeasure) => void
  onPublish?: () => void
  followupRead?: () => Promise<unknown>
  waitForPendingWrites?: () => Promise<unknown>
  ownWriteAge?: () => number | undefined
  onSlow?: (now: number) => void
}) {
  let attempt = 0
  let timer: Timer | undefined
  let expiryTimer: Timer | undefined
  let followupTimer: Timer | undefined
  let lateTimer: Timer | undefined
  let dryTimer: Timer | undefined
  let pendingWritesWaitInFlight = false
  let deferredPublish = false
  const publish = () => {
    deferredPublish = false
    deps.onPublish?.()
  }
  const clearAllTimers = () => {
    deps.clearTimer(timer)
    timer = undefined
    deps.clearTimer(expiryTimer)
    expiryTimer = undefined
    deps.clearTimer(followupTimer)
    followupTimer = undefined
    deps.clearTimer(lateTimer)
    lateTimer = undefined
    deps.clearTimer(dryTimer)
    dryTimer = undefined
  }
  const cancel = () => {
    attempt++
    clearAllTimers()
    if (deferredPublish) publish()
  }
  const start = (hiddenMs: number, read: Promise<unknown>, allowRestart: boolean) => {
    cancel()
    const id = attempt
    const started = deps.now()
    let settled = false,
      recorded = false,
      askingAlone = false,
      lateHoldElapsed: number | undefined,
      dryPhase: 'idle' | 'alone' | 'writes' | 'done' = 'idle',
      dryStarted = 0,
      dryWaitStarted = 0,
      dryTrigger: WakeNudgeTrigger = 'timer'
    const measure: WakeNudgeMeasure = { time: started, hidden_ms: hiddenMs }
    const emitMeasure = () => {
      deps.onMeasure?.({ ...measure })
    }
    const record = (
      outcome: WakeNudgeOutcome,
      now = deps.now(),
      detail?: { reason?: WakeNudgeHoldReason; trigger?: WakeNudgeTrigger; code?: string }
    ) => {
      if (recorded || id != attempt) return false
      recorded = true
      clearAllTimers()
      const facts: WakeNudgeFacts =
        outcome == 'held' && detail?.reason
          ? { time: started, hidden_ms: hiddenMs, ms: now - started, outcome, reason: detail.reason }
          : { time: started, hidden_ms: hiddenMs, ms: now - started, outcome }
      deps.onRecord(facts, detail?.trigger)
      deps.onLog?.(formatWakeNudgeLog(facts, detail))
      return true
    }
    const startFollowup = (restartAt: number) => {
      if (!deps.followupRead) return
      let done = false
      const endFollowup = (res: WakeFollowupResult) => {
        if (done || id != attempt) return
        done = true
        deps.clearTimer(followupTimer)
        followupTimer = undefined
        const offset = restartAt - started
        const age = res.outcome == 'error' ? deps.now() - restartAt : res.ms
        const out: WakeFollowupResult =
          age >= WAKE_NUDGE_FOLLOWUP_TIMEOUT_MS
            ? { outcome: 'timeout', ms: WAKE_NUDGE_FOLLOWUP_TIMEOUT_MS }
            : res
        const valid = offset >= 0 && age >= 0
        if (valid) {
          const ms = offset + Math.min(age, WAKE_NUDGE_FOLLOWUP_TIMEOUT_MS)
          measure.late =
            out.outcome == 'error' ? { outcome: 'error', ms, code: out.code } : { outcome: out.outcome, ms }
          emitMeasure()
        }
        deps.onLog?.(formatWakeFollowupLog(out))
        if (valid) publish()
      }
      const onError = (err: unknown) => {
        const code = (err as { code?: unknown } | null)?.code
        endFollowup({ outcome: 'error', code: typeof code == 'string' ? code : undefined })
      }
      let p: Promise<unknown>
      try {
        p = deps.followupRead()
      } catch (err) {
        onError(err)
        return
      }
      if (done || id != attempt) return
      followupTimer = deps.setTimer(
        () => endFollowup({ outcome: 'timeout', ms: WAKE_NUDGE_FOLLOWUP_TIMEOUT_MS }),
        WAKE_NUDGE_FOLLOWUP_TIMEOUT_MS
      )
      p.then(() => endFollowup({ outcome: 'ok', ms: deps.now() - restartAt }), onError)
    }
    const endLate = (res: WakeNudgeLateResult) => {
      if (lateHoldElapsed === undefined || id != attempt) return
      const holdElapsed = lateHoldElapsed
      lateHoldElapsed = undefined
      deps.clearTimer(lateTimer)
      lateTimer = undefined
      if (res.outcome != 'timeout') {
        if (res.ms < holdElapsed) return
        if (res.ms >= WAKE_NUDGE_LATE_TIMEOUT_MS) res = { outcome: 'timeout', ms: WAKE_NUDGE_LATE_TIMEOUT_MS }
      }
      measure.late = res
      emitMeasure()
      deps.onLog?.(formatWakeLateLog(res))
      if (!deferredPublish) publish()
    }
    const startLate = (now: number) => {
      if (lateHoldElapsed !== undefined || settled || id != attempt) return
      const elapsed = now - started
      if (elapsed < 0) return
      lateHoldElapsed = elapsed
      if (elapsed >= WAKE_NUDGE_LATE_TIMEOUT_MS) {
        endLate({ outcome: 'timeout', ms: WAKE_NUDGE_LATE_TIMEOUT_MS })
        return
      }
      lateTimer = deps.setTimer(
        () => endLate({ outcome: 'timeout', ms: WAKE_NUDGE_LATE_TIMEOUT_MS }),
        WAKE_NUDGE_LATE_TIMEOUT_MS - elapsed
      )
    }
    const dryExpiredReason = (now: number): WakeNudgeDryHoldReason | null => {
      if (dryPhase == 'alone') {
        return ageValid(now - dryStarted, WAKE_NUDGE_ALONE_TIMEOUT_MS) ? null : 'other windows unknown'
      }
      if (dryPhase == 'writes') {
        return ageValid(now - dryStarted, WAKE_NUDGE_ALONE_TIMEOUT_MS) &&
          ageValid(now - dryWaitStarted, WAKE_NUDGE_PENDING_WRITES_TIMEOUT_MS)
          ? null
          : 'could not confirm pending writes cleared'
      }
      return null
    }
    const endDry = (res: WakeNudgeDryResult) => {
      if (dryPhase == 'idle' || dryPhase == 'done' || id != attempt) return
      dryPhase = 'done'
      deps.clearTimer(dryTimer)
      dryTimer = undefined
      measure.dry = res
      emitMeasure()
      deps.onLog?.(formatWakeDryLog(res))
      publish()
    }
    const holdPending = (at: number, prior = false) => {
      let age: number | undefined
      try { age = deps.ownWriteAge?.() } catch {}
      const beat = typeof age == 'number' && Number.isFinite(age) && age >= 0 ? Math.round(age) + 0 : undefined
      endDry({
        trigger: dryTrigger, outcome: 'held', reason: 'could not confirm pending writes cleared',
        ms: Math.max(0, at - dryStarted), ...(beat !== undefined ? { beat } : {}), ...(prior ? { prior: true as const } : {}),
      })
    }
    const startDry = (now: number, trigger: WakeNudgeTrigger, initialSync?: WakeNudgeSyncFacts) => {
      if (dryPhase != 'idle' || id != attempt) return
      dryPhase = 'alone'
      dryStarted = now
      dryTrigger = trigger
      const sync = initialSync ?? deps.restartFacts(now)
      if (sync.recovering) return cancel()
      const syncReason = wakeNudgeHoldReason({ ...sync, restartOn: true, alone: 'alone', trigger, allowRestart })
      if (syncReason) return endDry({ trigger, outcome: 'held', reason: syncReason, ms: 0 })
      dryTimer = deps.setTimer(() => {
        if (dryPhase != 'alone' || id != attempt) return
        endDry({ trigger, outcome: 'held', reason: 'other windows unknown', ms: Math.max(0, deps.now() - dryStarted) })
      }, WAKE_NUDGE_ALONE_TIMEOUT_MS)
      const startWritesWait = (waitStarted: number, aloneAge: number) => {
        if (dryPhase != 'alone' || id != attempt) return
        dryPhase = 'writes'
        dryWaitStarted = waitStarted
        if (pendingWritesWaitInFlight || !deps.waitForPendingWrites) return holdPending(waitStarted, pendingWritesWaitInFlight)
        let wp: Promise<unknown>
        try {
          wp = deps.waitForPendingWrites()
        } catch {
          holdPending(waitStarted)
          return
        }
        pendingWritesWaitInFlight = true
        const clearWait = () => {
          pendingWritesWaitInFlight = false
        }
        if (dryPhase != 'writes' || id != attempt) {
          wp.then(clearWait, clearWait)
          return
        }
        const waitLimit = Math.min(WAKE_NUDGE_PENDING_WRITES_TIMEOUT_MS, WAKE_NUDGE_ALONE_TIMEOUT_MS - aloneAge)
        dryTimer = deps.setTimer(() => {
          if (dryPhase != 'writes' || id != attempt) return
          holdPending(deps.now())
        }, waitLimit)
        wp.then(
          () => {
            pendingWritesWaitInFlight = false
            if (dryPhase != 'writes' || id != attempt) return
            const doneNow = deps.now()
            if (dryExpiredReason(doneNow)) return holdPending(doneNow)
            const fresh = deps.restartFacts(doneNow)
            if (fresh.recovering) return cancel()
            const reason = wakeNudgeHoldReason({ ...fresh, restartOn: true, alone: 'alone', trigger, allowRestart })
            if (reason) return endDry({ trigger, outcome: 'held', reason, ms: Math.max(0, doneNow - dryStarted) })
            endDry({ trigger, outcome: 'restart', ms: Math.max(0, doneNow - dryStarted) })
          },
          () => {
            pendingWritesWaitInFlight = false
            if (dryPhase != 'writes' || id != attempt) return
            holdPending(deps.now())
          }
        )
      }
      const onDryAlone = (state: WakeNudgeAloneState) => {
        if (dryPhase != 'alone' || id != attempt) return
        deps.clearTimer(dryTimer)
        dryTimer = undefined
        const resolvedNow = deps.now()
        const alone: WakeNudgeAloneState = dryExpiredReason(resolvedNow) ? 'unknown' : state
        const fresh = deps.restartFacts(resolvedNow)
        if (fresh.recovering) return cancel()
        const reason = wakeNudgeHoldReason({ ...fresh, restartOn: true, alone, trigger, allowRestart })
        if (reason) return endDry({ trigger, outcome: 'held', reason, ms: Math.max(0, resolvedNow - dryStarted) })
        startWritesWait(resolvedNow, resolvedNow - dryStarted)
      }
      let p: Promise<WakeNudgeAloneState>
      try {
        p = deps.alone()
      } catch {
        onDryAlone('unknown')
        return
      }
      p.then(
        v => onDryAlone(v == 'alone' || v == 'other' ? v : 'unknown'),
        () => onDryAlone('unknown')
      )
    }
    const finish = (
      outcome: WakeNudgeOutcome,
      now = deps.now(),
      detail?: { reason?: WakeNudgeHoldReason; trigger?: WakeNudgeTrigger; code?: string; sync?: WakeNudgeSyncFacts }
    ) => {
      if (!record(outcome, now, detail)) return
      if (outcome == 'restart') {
        deps.onRestart(now)
        startFollowup(now)
        if (!measure.late) publish()
      } else if (outcome == 'held') {
        deferredPublish = true
        if (detail?.trigger == 'timer' && !settled) startLate(now)
        if (detail?.reason == 'the restart is off' && detail.trigger) startDry(now, detail.trigger, detail.sync)
        else publish()
      } else {
        publish()
      }
    }
    const checkRestart = (trigger: WakeNudgeTrigger) => {
      if (recorded || askingAlone || id != attempt) return
      const now = deps.now()
      const sync = deps.restartFacts(now)
      if (sync.recovering) return cancel()
      if (trigger == 'timer') {
        try {
          deps.onSlow?.(now)
        } catch {}
      }
      const syncReason = wakeNudgeHoldReason({ ...sync, alone: 'alone', trigger, allowRestart })
      if (syncReason) return finish('held', now, { reason: syncReason, trigger, sync })
      askingAlone = true
      expiryTimer = deps.setTimer(() => {
        if (recorded || id != attempt) return
        const at = deps.now()
        if (deps.restartFacts(at).recovering) return cancel()
        finish('held', at, { reason: 'other windows unknown', trigger })
      }, WAKE_NUDGE_ALONE_TIMEOUT_MS)
      const onAlone = (state: WakeNudgeAloneState) => {
        if (recorded || id != attempt) return
        const resolvedNow = deps.now()
        const age = resolvedNow - now
        const alone: WakeNudgeAloneState = age >= 0 && age < WAKE_NUDGE_ALONE_TIMEOUT_MS ? state : 'unknown'
        const fresh = deps.restartFacts(resolvedNow)
        if (fresh.recovering) return cancel()
        const reason = wakeNudgeHoldReason({ ...fresh, alone, trigger, allowRestart })
        if (reason) finish('held', resolvedNow, { reason, trigger, sync: fresh })
        else finish('restart', resolvedNow, { trigger })
      }
      let p: Promise<WakeNudgeAloneState>
      try {
        p = deps.alone()
      } catch {
        onAlone('unknown')
        return
      }
      p.then(
        v => onAlone(v == 'alone' || v == 'other' ? v : 'unknown'),
        () => onAlone('unknown')
      )
    }
    read.then(
      () => {
        settled = true
        if (id != attempt) return
        if (!recorded) return finish('ok')
        const now = deps.now()
        endLate({ outcome: 'ok', ms: now - started })
        if (id != attempt) return
        if (dryPhase == 'alone' || dryPhase == 'writes') {
          const expired = dryExpiredReason(now)
          if (expired == 'could not confirm pending writes cleared') return holdPending(now)
          endDry(
            expired
              ? { trigger: dryTrigger, outcome: 'held', reason: expired, ms: Math.max(0, now - dryStarted) }
              : { trigger: dryTrigger, outcome: 'answered_first', ms: Math.max(0, now - dryStarted) }
          )
        }
      },
      err => {
        settled = true
        if (id != attempt) return
        const code = (err as { code?: unknown } | null)?.code
        const errCode = typeof code == 'string' ? code : undefined
        if (!recorded) {
          if (code === 'unavailable') return checkRestart('unavailable')
          return finish('error', deps.now(), { code: errCode })
        }
        const now = deps.now()
        endLate({ outcome: 'error', ms: now - started, code: errCode })
        if (id != attempt) return
        if (dryPhase == 'alone' || dryPhase == 'writes') {
          const expired = dryExpiredReason(now)
          if (expired == 'could not confirm pending writes cleared') return holdPending(now)
          if (expired) {
            endDry({ trigger: dryTrigger, outcome: 'held', reason: expired, ms: Math.max(0, now - dryStarted) })
          } else if (code !== 'unavailable') {
            endDry({ trigger: dryTrigger, outcome: 'read_failed', code: errCode, ms: Math.max(0, now - dryStarted) })
          }
        }
      }
    )
    timer = deps.setTimer(() => {
      if (settled || id != attempt) return
      checkRestart('timer')
    }, WAKE_NUDGE_RESTART_MS)
  }
  return { start, cancel }
}

// ONE-QUESTION SERVER CHECK (`window._server_check`, 2026-12-15; shared windows enabled 2026-12-18):
// can end `todoer.js`'s post-wake resume hold early. Three things are told apart — the server's
// RESPONSE, its DELIVERY to this window (alone or through a same-revision browser peer), and the
// APPLICATION of received changes. A timely positive check can end the hold while application is
// still under way: each writer separately checks `_corpus_current`, and in-sync orders only the
// callbacks delivered in that batch, so it cannot establish completeness:
// 1. Server RESPONSE: `deps.ask()` issues an unwrapped `rawGetDocFromServer(doc(collection(db,
//    'items')))`, allocating a fresh random AutoId inside each call without writing. The target is
//    new and unshared, so local writes, local deletes, write acknowledgements, and rejected writes
//    cannot make it current; `getDocFromServer` rejects on any cached result (absent or present)
//    and resolves only after Listen `CURRENT` at a stream-wide consistent snapshot. The check
//    fails closed unless `snap.exists() === false`.
// 2. DELIVERY to this window: ONE permanent `onSnapshotsInSync` subscription is made at creation
//    (its immediate subscribe-time event finds `syncWaiters` empty and is ignored). Only after
//    `deps.ask()` resolves with a missing document is a waiter registered, so only an in-sync
//    event AFTER the answer resolves it — which fires after the items listener's callback for any
//    changes in the same batch.
//    In a window sharing IndexedDB persistence, early release rests on the carried
//    `@firebase/firestore` patch (`vendor/firebase-firestore-4.17.1.patch`): watch-bounded
//    `collectionGroupReadTime` plus `View.isSynced` in the primary's no-snapshot `current`
//    fallback. In the three late cases of the round-11 limbo sequence, this check itself still
//    answers `true`; what stays down until the original holder finishes its lookup is the
//    account's live signal (`window._server_current`), because the holder keeps publishing
//    `not-current` for the account target while `!view.isSynced`. Because a secondary receives
//    `CURRENT` through `storage` events, the earlier `storage` activity veto is removed. Two fresh
//    peer-revision lock samples (`deps.peers()`, `serverCheckPeersFromLocks`, before asking and
//    again after `onSnapshotsInSync`, each requiring `'ok'` AND `0 <= age < SERVER_CHECK_LOCK_TIMEOUT_MS`
//    by `deps.now()`, with a 1 s timer for no answer) sample `mindpage-tab:` markers at two moments
//    within one Web Locks scope (an invalid first sample issues zero reads; with an older build's
//    window open, new windows wait the two minutes — a missed early end). The peer check does not
//    identify which client answered the probe, does not track which window holds the connection,
//    and does not see a window that opens and closes between the two samples or a client without a
//    marker. This is not a guarantee against a wrong early end: five residual multi-tab SDK ways
//    are accepted limits per the owner's two decisions of 2026-12-18 (round 12's collected
//    deletion and rejected write; `wake_small` round 1's returning holder missing a committed
//    renewal, replacement holder forgetting an unfinished deletion lookup, and successful write
//    under the overlay pull). In the reviewer's round-2 runs all five views stayed stale
//    through 128 simulated seconds on the first carry; early release can let an eligible writer
//    act on that stale view sooner.
// 3. APPLICATION of received changes: the items listener synchronously drops
//    `window._server_current = false` at receipt and raises it only once its ordered application
//    lease seals; writers still check `_corpus_current(window)` on every turn.
//
// Returns `false` when ineligible or on any failure, never rejects, and changes nothing. `stop()`
// drains pending in-sync and peer-lock waiters as `false` (an unsettled read itself remains pending).
export const SERVER_CHECK_LOCK_TIMEOUT_MS = 1_000

function isMissingDocSnapshot(snap: unknown): boolean {
  try {
    if (!snap || typeof snap !== 'object') return false
    const exists = (snap as { exists?: unknown }).exists
    return typeof exists === 'function' && exists.call(snap) === false
  } catch {
    return false
  }
}

export function createServerCheck<Timer = ReturnType<typeof setTimeout>>(deps: {
  canAsk: () => boolean
  peers: () => Promise<ServerCheckPeersState>
  now: () => number
  ask: () => Promise<unknown>
  onSnapshotsInSync: (cb: () => void) => (() => void) | void
  setTimer?: (fn: () => void, ms: number) => Timer
  clearTimer?: (id: Timer | undefined) => void
}): { check: () => Promise<boolean>; stop: () => void } {
  const setT =
    deps.setTimer ?? (((fn: () => void, ms: number) => setTimeout(fn, ms)) as unknown as (fn: () => void, ms: number) => Timer)
  const clearT =
    deps.clearTimer ??
    (((id: Timer | undefined) => clearTimeout(id as unknown as ReturnType<typeof setTimeout>)) as (id: Timer | undefined) => void)
  let stopped = false
  let ready = true
  const syncWaiters = new Set<(ok: boolean) => void>()
  const peerCancels = new Set<() => void>()

  const safeCanAsk = (): boolean => {
    if (stopped || !ready) return false
    try {
      return !!deps.canAsk()
    } catch {
      return false
    }
  }

  // Resolves to the elapsed ms when `deps.peers()` fulfills with `'ok'`, or `null` otherwise
  // (`'old'`, `'unknown'`, rejection, throw, stop, or timer expiry).
  const checkPeersAge = (): Promise<number | null> =>
    new Promise<number | null>(resolve => {
      let settled = false
      let timer: Timer | undefined
      const finish = (age: number | null) => {
        if (settled) return
        settled = true
        peerCancels.delete(cancel)
        clearT(timer)
        timer = undefined
        resolve(age)
      }
      const cancel = () => finish(null)
      let started: number
      try {
        started = deps.now()
      } catch {
        resolve(null)
        return
      }
      peerCancels.add(cancel)
      timer = setT(() => finish(null), SERVER_CHECK_LOCK_TIMEOUT_MS)
      try {
        Promise.resolve(deps.peers()).then(
          state => {
            try {
              finish(state === 'ok' ? deps.now() - started : null)
            } catch {
              finish(null)
            }
          },
          () => finish(null)
        )
      } catch {
        finish(null)
      }
    })

  try {
    deps.onSnapshotsInSync(() => {
      if (syncWaiters.size == 0) return
      const pending = [...syncWaiters]
      syncWaiters.clear()
      const ok = safeCanAsk()
      for (const resolve of pending) resolve(ok)
    })
  } catch {
    ready = false
  }

  const check = async (): Promise<boolean> => {
    try {
      if (!safeCanAsk()) return false
      const firstAge = await checkPeersAge()
      if (firstAge === null || !ageValid(firstAge, SERVER_CHECK_LOCK_TIMEOUT_MS)) return false
      if (!safeCanAsk()) return false
      const snap = await deps.ask()
      if (!isMissingDocSnapshot(snap) || !safeCanAsk()) return false
      const synced = await new Promise<boolean>(resolve => {
        syncWaiters.add(resolve)
      })
      if (!synced || !safeCanAsk()) return false
      const secondAge = await checkPeersAge()
      if (secondAge === null || !ageValid(secondAge, SERVER_CHECK_LOCK_TIMEOUT_MS)) return false
      return safeCanAsk()
    } catch {
      return false
    }
  }

  const stop = () => {
    stopped = true
    if (syncWaiters.size > 0) {
      const pending = [...syncWaiters]
      syncWaiters.clear()
      for (const resolve of pending) resolve(false)
    }
    if (peerCancels.size > 0) {
      const cancels = [...peerCancels]
      peerCancels.clear()
      for (const cancel of cancels) cancel()
    }
  }

  return { check, stop }
}

// Records the page's first non-cache `items` receipt with sync enabled as rounded ms since
// navigation start (`performance.now()`), once per window.
export function recordStartMs(
  current: number | undefined,
  facts: { fromCache: boolean; syncDisabled: boolean },
  elapsedMs: number
): number | undefined {
  if (current !== undefined || facts.fromCache || facts.syncDisabled) return current
  if (typeof elapsedMs != 'number' || !Number.isFinite(elapsedMs) || elapsedMs < 0) return undefined
  const ms = Math.round(elapsedMs)
  return Number.isSafeInteger(ms) ? ms : undefined
}
