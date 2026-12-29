// Sync sign (`sync_sign`): pure timing and state-machine decisions for the route's fixed, top
// status overlay on signed-in personal notebooks ("Waiting for sync…" in neutral below 3 s or
// yellow from 3 s, orange "Sync check unsuccessful" on a retryable wake refusal, Offline, Sync
// stopped, persistent red failure, brief neutral "Found unsaved item changes" when only passive
// item changes remain, and brief green "Synced in …" confirmation when a wake or shown wait
// resolves with a server-confirming latest receipt and no vetoed pending work).
// Ordinary work stays quiet through 9,999 foreground ms and appears directly in yellow at 10 s;
// only wake checks, existing unresolved work on return, unconfirmed cached launches, and recovery
// from displayed Offline use the 500 ms early rule. Silence can mean quiet ordinary work, a
// dismissed message for the current episode, or a stall/sleep without visibility changes.
import type { Receipt } from './live_signal.js'
import { normalizeSyncFailureLabel, SYNC_FAILURE_TEXT, type SyncFailureLabel, type SyncWorkNotice, type SyncWorkTracker } from './sync_work.js'

export const SYNC_SIGN_DELAY_MS = 500
export const SYNC_SIGN_UNCONFIRMED_MS = 3_000
export const SYNC_SIGN_ORDINARY_MS = 10_000
export const SYNC_SIGN_CHECKED_MS = 2_000
export const SYNC_SIGN_LONG_WAIT_MS = 60_000
export type SyncSignKind = 'checking' | 'offline' | 'unconfirmed' | 'stopped' | 'failed' | 'checked' | 'unsaved'
export type SyncPendingWork = boolean | 'item'
type SyncSignMessage = 'waiting' | 'rejected' | 'offline' | 'stopped' | 'failed' | 'checked' | 'unsaved'
const messageOf = (kind: SyncSignKind, isRejected: boolean): SyncSignMessage =>
  kind === 'checking' || (kind === 'unconfirmed' && !isRejected) ? 'waiting'
  : kind === 'unconfirmed' ? 'rejected'
  : kind
export type SyncSignState = {
  readonly kind: SyncSignKind
  readonly text: string
  readonly elapsed: string
  readonly episode: number
  readonly rejected: boolean
  readonly secondary?: string
}
export const SYNC_SIGN_TEXT: Readonly<Record<SyncSignKind, string>> = Object.freeze({
  checking: 'Waiting for sync…',
  offline: 'Offline · edits may be unsent',
  unconfirmed: 'Waiting for sync…',
  stopped: 'Sync stopped',
  failed: 'Sync failed',
  checked: 'Synced in',
  unsaved: 'Found unsaved item changes',
})
export const SYNC_SIGN_WAIT_TEXT = Object.freeze({
  rejected: 'Sync check unsuccessful',
  syncing: 'Syncing…',
  lastSync: 'Last sync',
  checkFailed: 'Sync check failed',
})
const TERMINAL_CHECK_CODES = new Set([
  'permission-denied',
  'unauthenticated',
  'failed-precondition',
  'invalid-argument',
  'unimplemented',
])
const isTerminalCheckRefusal = (e: unknown): boolean => {
  const code = typeof (e as { code?: unknown } | null)?.code === 'string' ? (e as { code: string }).code : ''
  return TERMINAL_CHECK_CODES.has(code)
}
export type SyncSignWakePhase = 'idle' | 'pending' | 'awaiting_sync'
export type SyncSignLongWait = {
  readonly ageMs: number
  readonly confirmed: boolean
  readonly current: boolean
  readonly latestConfirmed: boolean
  readonly inCache: boolean
  readonly doubt: boolean
  readonly wakePhase: SyncSignWakePhase
  readonly endingDue: boolean
  readonly workBlocked: boolean
}
export type SyncSignContext = { eligible: boolean; visible: boolean; suppressed: boolean }
export type SyncSignDeps<Timer = ReturnType<typeof setTimeout>> = {
  now?: () => number
  setTimer?: (fn: () => void, ms: number) => Timer
  clearTimer?: (id: Timer | undefined) => void
  online?: boolean
  context?: SyncSignContext
  hasPendingWork?: () => SyncPendingWork
  hasActiveWork?: () => boolean
  readFailedDebt?: () => SyncFailureLabel | null
  work?: SyncWorkTracker
  onChange?: (state: SyncSignState | null) => void
  onLongWait?: (snapshot: SyncSignLongWait) => void
}

function formatElapsed(ms: number, underOne: boolean): string {
  const clamped = Math.max(0, ms)
  if (clamped < 1_000) return underOne ? '<1s' : ''
  if (clamped < 60_000) return `${Math.floor(clamped / 1_000)}s`
  if (clamped < 3_600_000) return `${Math.floor(clamped / 60_000)}m`
  return `${Math.floor(clamped / 3_600_000)}h`
}

function nextElapsedTickAt(startAt: number, elapsed: number): number {
  const step = elapsed < 60_000 ? 1_000 : elapsed < 3_600_000 ? 60_000 : 3_600_000
  return startAt + (Math.floor(elapsed / step) + 1) * step
}

export function createSyncSign<Timer = ReturnType<typeof setTimeout>>(deps: SyncSignDeps<Timer> = {}) {
  const now = deps.now ?? Date.now
  const setT = deps.setTimer ?? (((fn: () => void, ms: number) => setTimeout(fn, ms)) as unknown as (fn: () => void, ms: number) => Timer)
  const clearT = deps.clearTimer ?? ((id: Timer | undefined) => clearTimeout(id as unknown as ReturnType<typeof setTimeout>))
  const hasPendingWork = deps.hasPendingWork ?? ((): SyncPendingWork => false)

  let eligible = deps.context?.eligible ?? false
  let visible = deps.context?.visible ?? true
  let suppressed = deps.context?.suppressed ?? true
  let online = deps.online ?? true
  let confirmed = false, current = false, latestConfirmed = false, stopped = false, destroyed = false
  let latestReceipt: Receipt = { n: 0, current: false }
  let inCache = false, cacheReceiptN = 0, failedReceiptN = 0
  let attemptId = 0, wakeState: 'idle' | 'pending' | 'awaiting_sync' = 'idle'
  let doubt = false, sawCacheSinceDoubt = false, rejected = false
  let waitActive = false
  let episodeId = 1
  let shown = false
  let earlyDisplay = false
  let offlineDisplayed = false
  let waitCarriedMs = 0
  let waitSince: number | null = null
  let longWaitNoted = false
  let endingDue = false
  let sequenceShown = false
  let workBlocked = false
  let guardRecheck = false
  let shownFailure: { readonly label: string; readonly episode: number } | null = null
  let checkId = 1
  let failedCheckId: number | null = null
  let failedWorkDraining = false
  let resultMode: 'none' | 'green' | 'unsaved' | 'last_sync' = 'none'
  let resultRemainingMs = 0
  let resultDisplayedAt: number | null = null
  let greenElapsedText = ''
  let resultNeedsRevalidate = false
  let dismissed: { episode: number; message: SyncSignMessage } | null = null
  let timer: Timer | undefined
  let timerAt: number | null = null
  let currentState: SyncSignState | null = null

  const isFailedCheck = () => failedCheckId === checkId
  const displayThresholdMs = () => (earlyDisplay || !confirmed ? SYNC_SIGN_DELAY_MS : SYNC_SIGN_ORDINARY_MS)
  const syncFailedWorkDraining = () => {
    if (failedWorkDraining && (deps.work?.activeCount() ?? 0) === 0) failedWorkDraining = false
  }
  const clearEnding = () => {
    endingDue = false
    sequenceShown = false
    workBlocked = false
    guardRecheck = false
  }
  const clearWorkBlocked = () => {
    if (workBlocked) {
      workBlocked = false
      guardRecheck = true
    }
  }
  const clearTimer = () => {
    if (timer !== undefined) {
      clearT(timer)
      timer = undefined
    }
    timerAt = null
  }
  const armAt = (at: number, t: number) => {
    if (timer !== undefined && timerAt === at) return
    clearTimer()
    timerAt = at
    timer = setT(() => {
      timer = undefined
      timerAt = null
      reconcile(true)
    }, Math.max(0, at - t))
  }
  const emit = (next: SyncSignState | null) => {
    if (
      currentState?.kind === next?.kind &&
      currentState?.text === next?.text &&
      currentState?.elapsed === next?.elapsed &&
      currentState?.episode === next?.episode &&
      currentState?.rejected === next?.rejected &&
      currentState?.secondary === next?.secondary
    ) return
    currentState = next
    deps.onChange?.(next)
  }
  const showState = (kind: SyncSignKind, text: string, elapsed = '', isRejected = false, secondary?: string) =>
    emit(
      secondary
        ? { kind, text, elapsed, episode: episodeId, rejected: isRejected, secondary }
        : { kind, text, elapsed, episode: episodeId, rejected: isRejected },
    )
  const isDismissed = (message: SyncSignMessage) =>
    dismissed !== null && dismissed.episode === episodeId && dismissed.message === message
  const hasDismissedWait = () => isDismissed('waiting') || isDismissed('rejected')
  const waitElapsed = (t: number) => waitCarriedMs + (waitSince === null ? 0 : Math.max(0, t - waitSince))
  const pauseWait = (t: number) => { waitCarriedMs = waitElapsed(t); waitSince = null }
  const clearWait = () => { waitCarriedMs = 0; waitSince = null; longWaitNoted = false }
  const invalidateWake = (fromHide: boolean) => {
    attemptId++
    if (wakeState === 'idle') return
    wakeState = 'idle'
    if (fromHide) { doubt = true; sawCacheSinceDoubt = inCache; clearTimer() }
  }

  const clearResult = () => {
    resultMode = 'none'
    resultRemainingMs = 0
    resultDisplayedAt = null
    greenElapsedText = ''
    resultNeedsRevalidate = false
  }
  const syncResultBudget = (t: number) => {
    if (resultMode === 'none') return
    if (resultDisplayedAt !== null) {
      resultRemainingMs = Math.max(0, resultRemainingMs - Math.max(0, t - resultDisplayedAt))
      resultDisplayedAt = t
    }
    if (resultRemainingMs <= 0) clearResult()
  }
  const pauseResult = (t: number) => {
    if (resultMode === 'none') return
    if (resultDisplayedAt !== null) {
      resultRemainingMs = Math.max(0, resultRemainingMs - Math.max(0, t - resultDisplayedAt))
      resultDisplayedAt = null
    }
    if (resultRemainingMs <= 0) {
      clearResult()
      return
    }
    if (resultMode === 'green' || resultMode === 'unsaved') resultNeedsRevalidate = true
  }
  const startGreen = (t: number, elapsedMs: number) => {
    greenElapsedText = formatElapsed(elapsedMs, true)
    resultMode = 'green'
    resultRemainingMs = SYNC_SIGN_CHECKED_MS
    resultDisplayedAt = t
    resultNeedsRevalidate = false
  }
  const startUnsaved = (t: number) => {
    greenElapsedText = ''
    resultMode = 'unsaved'
    resultRemainingMs = SYNC_SIGN_CHECKED_MS
    resultDisplayedAt = t
    resultNeedsRevalidate = false
  }
  const demoteGreenToLastSync = (t: number) => {
    syncResultBudget(t)
    if (resultMode === 'green') {
      resultMode = 'last_sync'
      resultNeedsRevalidate = false
      if (eligible && visible && !suppressed && resultDisplayedAt === null) resultDisplayedAt = t
    } else if (resultMode === 'unsaved') {
      clearResult()
    }
  }
  const activeLastSync = (t: number): { readonly note: string; readonly until: number } | null => {
    syncResultBudget(t)
    if (resultMode !== 'last_sync' || resultRemainingMs <= 0) return null
    if (resultDisplayedAt === null) resultDisplayedAt = t
    return { note: `${SYNC_SIGN_WAIT_TEXT.lastSync} · ${greenElapsedText}`, until: t + resultRemainingMs }
  }

  const resetWaitDisplay = () => {
    waitActive = false
    shown = false
    earlyDisplay = false
    rejected = false
    dismissed = null
    guardRecheck = false
  }

  const isFailedLatestReceipt = () =>
    failedReceiptN > 0 && !inCache && !current && latestReceipt.n > 0 && latestReceipt.n <= failedReceiptN

  const surfaceFailure = (label: unknown, receiptN?: number): { readonly label: string; readonly episode: number } => {
    failedCheckId = checkId
    failedWorkDraining = (deps.work?.activeCount() ?? 0) > 0
    clearEnding()
    clearWait()
    resetWaitDisplay()
    episodeId++
    const safeLabel = normalizeSyncFailureLabel(label)
    if (receiptN !== undefined) {
      failedReceiptN = Math.max(failedReceiptN, receiptN)
      if (latestReceipt.n <= failedReceiptN) {
        current = false
        latestConfirmed = false
      }
    }
    const nextFailure = { label: safeLabel, episode: episodeId }
    shownFailure = nextFailure
    dismissed = null
    demoteGreenToLastSync(now())
    return nextFailure
  }

  const checkCompletion = (
    dismissedFailureLabel?: string,
  ):
    | { readonly kind: 'incomplete' | 'blocked' | 'unsaved' | 'debt_acknowledged' | 'complete' }
    | { readonly kind: 'failed'; readonly failure: { readonly label: string; readonly episode: number } } => {
    const failedLatest = isFailedLatestReceipt()
    const uncertainNow = !confirmed || (!current && !failedLatest) || doubt || wakeState !== 'idle'
    const trackedWorkNow =
      (deps.work?.activeCount() ?? 0) > 0 || (deps.work?.rawOpsCount() ?? 0) > 0 || !!deps.hasActiveWork?.()
    if (!online || uncertainNow || trackedWorkNow || workBlocked) return { kind: 'incomplete' }
    if (failedLatest) {
      if (dismissedFailureLabel !== undefined && dismissedFailureLabel === SYNC_FAILURE_TEXT.apply) {
        return { kind: 'debt_acknowledged' }
      }
      return { kind: 'failed', failure: surfaceFailure(SYNC_FAILURE_TEXT.apply) }
    }
    if (!latestConfirmed) return { kind: 'incomplete' }
    const pending = hasPendingWork()
    if (pending) {
      const debt = deps.readFailedDebt?.()
      if (debt !== undefined && debt !== null) {
        const safeDebt = normalizeSyncFailureLabel(debt)
        if (dismissedFailureLabel !== undefined && safeDebt === dismissedFailureLabel) {
          return { kind: 'debt_acknowledged' }
        }
        return { kind: 'failed', failure: surfaceFailure(safeDebt) }
      }
      if (pending === 'item') return { kind: 'unsaved' }
      workBlocked = true
      return { kind: 'blocked' }
    }
    return { kind: 'complete' }
  }

  const reconcile = (fromTimer = false) => {
    if (destroyed) return clearTimer()
    const canDisplay = eligible && visible && !suppressed
    const t = now()
    if (!eligible) clearResult()
    else if (!canDisplay) pauseResult(t)
    else if (resultMode === 'last_sync') {
      if (resultDisplayedAt === null) resultDisplayedAt = t
      syncResultBudget(t)
    }
    const hasActiveWorkWhileRed = () =>
      online &&
      (!confirmed ||
        (!inCache && !current && latestReceipt.n > failedReceiptN) ||
        wakeState !== 'idle' ||
        (deps.work?.activeCount() ?? 0) > 0 ||
        (deps.work?.rawOpsCount() ?? 0) > 0 ||
        !!deps.hasActiveWork?.())
    const renderFailure = (
      failure: { readonly label: string; readonly episode: number },
      allowLastSync = true,
    ) => {
      const busy = hasActiveWorkWhileRed()
      const lastSync = !allowLastSync || busy ? null : activeLastSync(t)
      const note = busy ? SYNC_SIGN_WAIT_TEXT.syncing : lastSync?.note
      if (lastSync) armAt(lastSync.until, t)
      else clearTimer()
      return emit(
        note
          ? {
              kind: 'failed',
              text: failure.label,
              elapsed: '',
              episode: failure.episode,
              rejected: false,
              secondary: note,
            }
          : {
              kind: 'failed',
              text: failure.label,
              elapsed: '',
              episode: failure.episode,
              rejected: false,
            },
      )
    }
    const finishResult = (mode: 'checked' | 'unsaved', elapsedMs = 0) => {
      clearWait()
      clearEnding()
      resetWaitDisplay()
      episodeId++
      if (mode === 'unsaved') {
        startUnsaved(t)
        armAt(t + resultRemainingMs, t)
        showState('unsaved', SYNC_SIGN_TEXT.unsaved)
      } else {
        startGreen(t, elapsedMs)
        armAt(t + resultRemainingMs, t)
        showState('checked', `${SYNC_SIGN_TEXT.checked} ${greenElapsedText}`)
      }
    }
    const publishResult = (mode: 'checked' | 'unsaved') => {
      clearWait()
      resetWaitDisplay()
      resultDisplayedAt = t
      armAt(t + resultRemainingMs, t)
      showState(mode, mode === 'unsaved' ? SYNC_SIGN_TEXT.unsaved : `${SYNC_SIGN_TEXT.checked} ${greenElapsedText}`)
    }
    const handoffToWaitIfUnconfirmed = () => {
      if (!latestConfirmed || inCache || wakeState !== 'idle' || doubt) {
        if (!waitActive) {
          waitActive = true
          episodeId++
          rejected = false
        }
        waitSince ??= t
      }
    }
    const revalidatePausedResult = (mode: 'unsaved' | 'green'): 'continue' | 'returned' | 'blocked' => {
      if (!resultNeedsRevalidate) return 'continue'
      resultNeedsRevalidate = false
      const pending = hasPendingWork()
      const debt = pending ? deps.readFailedDebt?.() : null
      if (debt !== undefined && debt !== null) {
        renderFailure(surfaceFailure(debt), mode === 'green')
        return 'returned'
      }
      if (pending === true) {
        if (mode === 'green') demoteGreenToLastSync(t)
        else clearResult()
        workBlocked = true
        if (!waitActive) {
          waitActive = true
          episodeId++
          rejected = false
        }
        waitSince ??= t
        return 'blocked'
      }
      if (mode === 'unsaved') {
        if (pending !== 'item') clearResult()
        return 'continue'
      }
      if (pending === 'item') {
        finishResult('unsaved')
        return 'returned'
      }
      return 'continue'
    }
    if (stopped) {
      clearResult()
      clearTimer()
      if (!canDisplay) return emit(null)
      if (isDismissed('stopped')) return emit(null)
      dismissed = null
      return showState('stopped', SYNC_SIGN_TEXT.stopped)
    }
    if (shownFailure !== null) {
      demoteGreenToLastSync(t)
      if (isFailedCheck()) {
        resetWaitDisplay()
      } else {
        const completion = fromTimer ? { kind: 'incomplete' as const } : checkCompletion(shownFailure.label)
        if (
          completion.kind === 'complete' ||
          completion.kind === 'debt_acknowledged' ||
          completion.kind === 'unsaved'
        ) {
          clearEnding()
          clearWait()
          resetWaitDisplay()
          failedCheckId = checkId
          failedWorkDraining = false
        } else if (completion.kind !== 'failed' && online) {
          waitActive = true
          if (canDisplay) {
            waitSince ??= t
            if (waitElapsed(t) >= displayThresholdMs()) endingDue = true
          }
        }
      }
      if (!canDisplay) {
        clearTimer()
        return emit(null)
      }
      return renderFailure(shownFailure)
    }
    if (!online) {
      demoteGreenToLastSync(t)
      if (!canDisplay) {
        clearTimer()
        return emit(null)
      }
      if (isDismissed('offline')) {
        clearTimer()
        return emit(null)
      }
      shown = true
      sequenceShown = true
      offlineDisplayed = true
      if (!isFailedCheck()) endingDue = true
      dismissed = null
      const lastSync = activeLastSync(t)
      if (lastSync) armAt(lastSync.until, t)
      else clearTimer()
      return showState('offline', SYNC_SIGN_TEXT.offline, '', false, lastSync?.note)
    }
    const failedLatest = isFailedLatestReceipt()
    const pendingWrite = latestReceipt.n > 0 && !failedLatest && !latestConfirmed
    const uncertain = !confirmed || (!current && !failedLatest) || doubt || wakeState !== 'idle'
    const hasTrackedWork = (deps.work?.activeCount() ?? 0) > 0 || (deps.work?.rawOpsCount() ?? 0) > 0
    const hasPendingNow = () => !latestConfirmed || hasTrackedWork || !!workBlocked || !!deps.hasActiveWork?.()
    if (!canDisplay) {
      if (isFailedCheck()) {
        clearWait()
        resetWaitDisplay()
      } else if (!uncertain) {
        if (!endingDue && waitActive && !hasPendingNow() && guardRecheck && !fromTimer) {
          guardRecheck = false
          checkCompletion()
        }
        const stillBlocked = hasPendingNow()
        if (!stillBlocked) {
          if (!sequenceShown) {
            clearWait()
            clearEnding()
            resetWaitDisplay()
            if (resultMode === 'last_sync') clearResult()
          }
        } else if (pendingWrite && !waitActive) {
          waitActive = true
          episodeId++
          rejected = false
          if (visible && eligible && !confirmed) waitSince = t
        }
      } else if (!waitActive && (latestReceipt.n > 0 || doubt)) {
        waitActive = true
        episodeId++
        rejected = false
        if (visible && eligible && !confirmed) waitSince = t
      }
      clearTimer()
      return emit(null)
    }
    if (resultMode === 'unsaved' || resultMode === 'green') {
      const mode = resultMode
      syncResultBudget(t)
      if (resultMode === mode) {
        const hasActiveProducerWork = !!deps.hasActiveWork?.()
        const cleanResult =
          !endingDue && confirmed && !inCache && !doubt && wakeState === 'idle' && !hasTrackedWork && !hasActiveProducerWork
        if (cleanResult && current && latestConfirmed) {
          const outcome = revalidatePausedResult(mode)
          if (outcome === 'returned') return
          if (outcome === 'continue' && resultMode === mode) {
            publishResult(mode === 'unsaved' ? 'unsaved' : 'checked')
            return
          }
        } else if (mode === 'green' && !resultNeedsRevalidate && cleanResult && !current) {
          if (!waitActive) waitActive = true
          waitSince ??= t
          const metaElapsed = waitElapsed(t)
          if (metaElapsed < SYNC_SIGN_DELAY_MS) {
            resultDisplayedAt = t
            armAt(Math.min(t + resultRemainingMs, t + (SYNC_SIGN_DELAY_MS - metaElapsed)), t)
            showState('checked', `${SYNC_SIGN_TEXT.checked} ${greenElapsedText}`)
            return
          }
          demoteGreenToLastSync(t)
        } else {
          if (mode === 'green') demoteGreenToLastSync(t)
          else clearResult()
          handoffToWaitIfUnconfirmed()
        }
      }
    }
    if (!uncertain) {
      if (isFailedCheck() || (!endingDue && !waitActive)) {
        clearWait()
        resetWaitDisplay()
        if (resultMode === 'last_sync') clearResult()
        clearTimer()
        emit(null)
        return
      }
      if (!endingDue && waitActive && !hasPendingNow() && guardRecheck && !fromTimer) {
        guardRecheck = false
        const rechecked = checkCompletion()
        if (rechecked.kind === 'failed') return renderFailure(rechecked.failure)
      }
      const stillBlocked = hasPendingNow()
      if (!endingDue && !stillBlocked) {
        clearWait()
        resetWaitDisplay()
        if (resultMode === 'last_sync') clearResult()
        clearTimer()
        emit(null)
        return
      }
      if (!fromTimer && endingDue) {
        const completion = checkCompletion()
        if (completion.kind === 'failed') return renderFailure(completion.failure)
        if (completion.kind === 'unsaved') {
          finishResult('unsaved')
          return
        }
        if (completion.kind === 'complete') {
          finishResult('checked', waitElapsed(t))
          return
        }
      }
    }
    if (isFailedCheck()) {
      clearWait()
      resetWaitDisplay()
      clearTimer()
      return emit(null)
    }
    if (!waitActive) {
      waitActive = true
      episodeId++
      rejected = false
    }
    waitSince ??= t
    const totalElapsed = waitElapsed(t)
    const threshold = displayThresholdMs()
    if (shown || rejected || totalElapsed >= threshold) {
      const isRejected = rejected
      const isYellow = totalElapsed >= SYNC_SIGN_UNCONFIRMED_MS
      const kind: SyncSignKind = isRejected || isYellow ? 'unconfirmed' : 'checking'
      if (isDismissed(messageOf(kind, isRejected))) {
        clearTimer()
        return emit(null)
      }
      shown = true
      sequenceShown = true
      if (!isFailedCheck()) endingDue = true
      dismissed = null
      const unit = formatElapsed(totalElapsed, false)
      const nextTick = nextElapsedTickAt(t - totalElapsed, totalElapsed)
      const yellowAt = t + (SYNC_SIGN_UNCONFIRMED_MS - totalElapsed)
      const baseDeadline = !isRejected && !isYellow ? Math.min(nextTick, yellowAt) : nextTick
      const lastSync = activeLastSync(t)
      armAt(lastSync ? Math.min(baseDeadline, lastSync.until) : baseDeadline, t)
      const waitText = isRejected ? SYNC_SIGN_WAIT_TEXT.rejected : SYNC_SIGN_TEXT[kind]
      showState(kind, waitText, unit ? ` ${unit}` : '', isRejected, lastSync?.note)
      if (
        !destroyed &&
        !isRejected &&
        totalElapsed >= SYNC_SIGN_LONG_WAIT_MS &&
        !longWaitNoted &&
        currentState !== null &&
        messageOf(currentState.kind, currentState.rejected) === 'waiting'
      ) {
        longWaitNoted = true
        try {
          deps.onLongWait?.({
            ageMs: totalElapsed,
            confirmed,
            current,
            latestConfirmed,
            inCache,
            doubt,
            wakePhase: wakeState,
            endingDue,
            workBlocked,
          })
        } catch {}
      }
      return
    }
    armAt(t + (threshold - totalElapsed), t)
    emit(null)
  }

  const onWorkNotice = (notice: SyncWorkNotice) => {
    if (destroyed || stopped) return
    if (notice.failure !== undefined) {
      surfaceFailure(notice.failure, notice.receiptN)
      reconcile(false)
      return
    }
    if (resultMode === 'unsaved') clearResult()
    syncFailedWorkDraining()
    clearWorkBlocked()
    reconcile(false)
  }

  deps.work?.connect(onWorkNotice)

  reconcile()

  return {
    state: (): SyncSignState | null => currentState,
    hasLiveGreen: (): boolean => resultMode === 'green',
    invalidateGreen: () => {
      if (destroyed || resultMode !== 'green') return
      clearResult()
      reconcile()
    },
    setContext: (next: SyncSignContext) => {
      if (destroyed) return
      const wasDisplayable = eligible && visible && !suppressed
      const hiding = visible && !next.visible
      const returning = !visible && next.visible
      eligible = next.eligible; visible = next.visible; suppressed = next.suppressed
      const nextDisplayable = eligible && visible && !suppressed
      if (!eligible) {
        clearWait()
        resetWaitDisplay()
        clearResult()
      } else if (hiding || (wasDisplayable && !nextDisplayable)) {
        const t = now()
        pauseResult(t)
        if (hasDismissedWait()) clearWait()
        else pauseWait(t)
      }
      if (hiding) invalidateWake(true)
      if (nextDisplayable && !wasDisplayable) clearWorkBlocked()
      if (
        returning &&
        eligible &&
        online &&
        !stopped &&
        !isFailedCheck() &&
        !hasDismissedWait()
      ) {
        const failedLatest = isFailedLatestReceipt()
        const hasUnresolved =
          waitActive ||
          !confirmed ||
          (!current && !failedLatest) ||
          (latestReceipt.n > 0 && !failedLatest && !latestConfirmed) ||
          doubt ||
          wakeState !== 'idle'
        if (hasUnresolved) earlyDisplay = true
      }
      if (stopped && returning) {
        dismissed = null
        episodeId++
      }
      reconcile()
    },
    setOnline: (nextOnline: boolean) => {
      if (destroyed || stopped) return
      if (nextOnline === online) return reconcile()
      online = nextOnline
      const t = now()
      if (!online) {
        checkId++
        failedWorkDraining = false
        invalidateWake(false)
        doubt = latestReceipt.n > 0
        sawCacheSinceDoubt = inCache
        offlineDisplayed = false
        if (hasDismissedWait()) {
          clearWait()
          resetWaitDisplay()
        } else {
          pauseWait(t)
        }
        rejected = false
        episodeId++
      } else {
        const fromDisplayedOffline = offlineDisplayed
        offlineDisplayed = false
        workBlocked = false
        rejected = false
        episodeId++
        dismissed = null
        if (fromDisplayedOffline) {
          clearWait()
          waitActive = true
          earlyDisplay = true
          shown = true
          sequenceShown = true
          if (!isFailedCheck()) endingDue = true
          if (visible && eligible && (!suppressed || !confirmed)) waitSince = t
        } else if (shownFailure === null) {
          waitActive = true
          if (visible && eligible && (!suppressed || !confirmed)) waitSince ??= t
        } else if (waitActive && visible && eligible && !suppressed) {
          waitSince ??= t
        }
      }
      clearTimer()
      reconcile()
    },
    onReceipt: (receipt: Receipt) => {
      if (destroyed || stopped) return
      syncFailedWorkDraining()
      const receiptSettled = current || inCache || (latestReceipt.n > 0 && latestReceipt.n <= failedReceiptN)
      if (isFailedCheck() && receiptSettled && wakeState === 'idle' && !doubt && !failedWorkDraining) {
        checkId++
      }
      latestReceipt = receipt
      current = false
      latestConfirmed = false
      if (!receipt.current) {
        inCache = true
        cacheReceiptN = receipt.n
        if (doubt) sawCacheSinceDoubt = true
      } else {
        inCache = false
      }
      reconcile()
    },
    onApplied: (applied: Receipt, confirmsServer = false) => {
      if (destroyed || stopped || !applied.current || applied.n !== latestReceipt.n) return
      if (applied.n <= failedReceiptN) return
      current = true
      latestConfirmed = confirmsServer
      if (doubt && sawCacheSinceDoubt && applied.n > cacheReceiptN) {
        sawCacheSinceDoubt = false
        if (wakeState === 'idle') {
          doubt = false
          rejected = false
        }
      }
      clearWorkBlocked()
      reconcile()
    },
    onConfirmed: () => {
      if (!destroyed && !stopped) {
        confirmed = true
        if (!(eligible && visible && !suppressed) && waitSince !== null) pauseWait(now())
        clearWorkBlocked()
        reconcile()
      }
    },
    onWorkChange: () => {
      if (!destroyed && !stopped) {
        if (resultMode === 'unsaved') clearResult()
        clearWorkBlocked()
        reconcile()
      }
    },
    onWakeStart: (read: Promise<unknown>) => {
      if (destroyed || stopped) return
      const id = ++attemptId
      const t = now()
      if (resultMode === 'green' || resultMode === 'unsaved') demoteGreenToLastSync(t)
      const wasDismissed = hasDismissedWait()
      const keepShown = !wasDismissed && shown
      if (wasDismissed) {
        clearWait()
        waitActive = false
      }
      const displayableNow = online && eligible && visible && !suppressed
      const carryUnderFailure = shownFailure !== null && !isFailedCheck() && waitActive
      episodeId++
      dismissed = null
      workBlocked = false
      checkId++
      failedWorkDraining = false
      if (shownFailure === null) {
        const debt = deps.readFailedDebt?.()
        if (debt !== undefined && debt !== null) {
          failedCheckId = checkId
          failedWorkDraining = (deps.work?.activeCount() ?? 0) > 0
          clearEnding()
          clearWait()
          resetWaitDisplay()
          shownFailure = { label: normalizeSyncFailureLabel(debt), episode: episodeId }
        } else {
          endingDue = true
          waitActive = true
          if (displayableNow) waitSince ??= t
          shown = keepShown
        }
      } else {
        if (!carryUnderFailure) clearWait()
        waitActive = carryUnderFailure || displayableNow
        if (displayableNow) waitSince ??= t
        endingDue = true
        shown = false
      }
      wakeState = 'pending'
      doubt = true
      sawCacheSinceDoubt = inCache
      earlyDisplay = true
      rejected = false
      clearTimer()
      Promise.resolve(read).then(
        () => {
          if (destroyed || stopped || id !== attemptId || wakeState !== 'pending') return
          wakeState = 'awaiting_sync'
          reconcile()
        },
        e => {
          if (destroyed || stopped || id !== attemptId || wakeState !== 'pending') return
          wakeState = 'idle'
          if (isTerminalCheckRefusal(e)) {
            doubt = false
            sawCacheSinceDoubt = false
            failedCheckId = checkId
            failedWorkDraining = (deps.work?.activeCount() ?? 0) > 0
            clearEnding()
            clearWait()
            resetWaitDisplay()
            episodeId++
            shownFailure = { label: SYNC_SIGN_WAIT_TEXT.checkFailed, episode: episodeId }
            dismissed = null
            demoteGreenToLastSync(now())
            clearTimer()
            reconcile()
            return
          }
          doubt = true
          sawCacheSinceDoubt = inCache
          rejected = true
          shown = true
          clearTimer()
          reconcile()
        },
      )
      reconcile()
    },
    onSnapshotsInSync: () => {
      if (destroyed || stopped || wakeState !== 'awaiting_sync') return
      wakeState = 'idle'
      doubt = false
      sawCacheSinceDoubt = false
      clearWorkBlocked()
      reconcile()
    },
    dismiss: (target?: Pick<SyncSignState, 'kind' | 'episode' | 'rejected'>) => {
      if (destroyed || currentState === null) return
      const currentMessage = messageOf(currentState.kind, currentState.rejected)
      if (target && (messageOf(target.kind, target.rejected) !== currentMessage || target.episode !== currentState.episode)) return
      if (currentState.kind === 'checked' || currentState.kind === 'unsaved') {
        clearResult()
        return reconcile()
      }
      if (currentState.kind === 'failed') {
        const dismissedLabel = shownFailure?.label
        shownFailure = null
        clearResult()
        workBlocked = false
        guardRecheck = false
        if (isFailedCheck()) {
          clearEnding()
          clearWait()
          resetWaitDisplay()
          return reconcile()
        }
        const completion = checkCompletion(dismissedLabel)
        if (
          completion.kind === 'complete' ||
          completion.kind === 'debt_acknowledged' ||
          completion.kind === 'unsaved'
        ) {
          clearEnding()
          clearWait()
          resetWaitDisplay()
        } else if (completion.kind !== 'failed') {
          if (waitActive && waitElapsed(now()) >= displayThresholdMs()) {
            endingDue = true
          } else if (completion.kind === 'incomplete') {
            guardRecheck = true
          }
        }
        return reconcile()
      }
      dismissed = { episode: currentState.episode, message: currentMessage }
      clearResult()
      clearEnding()
      reconcile()
    },
    onStop: () => {
      if (!destroyed) {
        stopped = true
        current = false
        latestConfirmed = false
        offlineDisplayed = false
        shownFailure = null
        failedCheckId = null
        failedWorkDraining = false
        clearEnding()
        clearResult()
        episodeId++
        clearWait()
        resetWaitDisplay()
        invalidateWake(false)
        clearTimer()
        reconcile()
      }
    },
    onRecovery: () => {
      if (!destroyed) {
        offlineDisplayed = false
        shownFailure = null
        failedCheckId = null
        failedWorkDraining = false
        clearEnding()
        clearResult()
        clearWait()
        resetWaitDisplay()
        invalidateWake(false)
        clearTimer()
        reconcile()
      }
    },
    onAccountChange: () => {
      if (!destroyed) {
        confirmed = false
        current = false
        latestConfirmed = false
        stopped = false
        latestReceipt = { n: 0, current: false }
        inCache = false
        cacheReceiptN = 0
        failedReceiptN = 0
        doubt = false
        sawCacheSinceDoubt = false
        offlineDisplayed = false
        shownFailure = null
        failedCheckId = null
        failedWorkDraining = false
        clearEnding()
        clearResult()
        clearWait()
        resetWaitDisplay()
        invalidateWake(false)
        clearTimer()
        reconcile()
      }
    },
    destroy: () => {
      destroyed = true
      deps.work?.connect(null)
      attemptId++
      wakeState = 'idle'
      rejected = false
      offlineDisplayed = false
      earlyDisplay = false
      shownFailure = null
      failedCheckId = null
      failedWorkDraining = false
      clearEnding()
      clearResult()
      clearWait()
      clearTimer()
    },
  }
}
