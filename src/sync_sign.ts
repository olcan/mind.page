// Sync sign (`sync_sign`): pure timing and state-machine decisions for the route's fixed, top
// status overlay on signed-in personal notebooks ("Waiting for sync…" in neutral, yellow, or
// orange on a rejected check, plus Offline, Sync stopped, and a brief green "Synced in …"
// confirmation after a wake check, visible startup wait, or shown loss of contact resolves with
// a server-confirming latest receipt and no vetoed pending work).
// Silence can mean no known delay, a dismissed message for the current episode (surviving ticks
// and neutral-to-yellow escalation, resurfacing on rejection, fresh check, Offline, or Stopped),
// or a stall/sleep without visibility changes; "Synced in …" reports only that this tab processed
// its latest server snapshot with no known unsaved notebook edits, deferred conflicts, or tracked
// server ops.
import type { Receipt } from './live_signal.js'
import { normalizeSyncFailureLabel, SYNC_FAILURE_TEXT, type SyncFailureLabel, type SyncWorkNotice, type SyncWorkTracker } from './sync_work.js'

export const SYNC_SIGN_DELAY_MS = 500
export const SYNC_SIGN_UNCONFIRMED_MS = 3_000
export const SYNC_SIGN_CHECKED_MS = 2_000
export type SyncSignKind = 'checking' | 'offline' | 'unconfirmed' | 'stopped' | 'failed' | 'checked'
export type SyncPendingWork = boolean | 'item'
type SyncSignMessage = 'waiting' | 'rejected' | 'offline' | 'stopped' | 'failed' | 'checked'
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
})
export const SYNC_SIGN_WAIT_TEXT = Object.freeze({
  default: 'Waiting for sync…',
  item: 'An item has unsaved changes',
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
  let doubt = false, sawCacheSinceDoubt = false, unconfirmed = false, rejected = false
  let episodeAt: number | null = null
  let episodeId = 1
  let shown = false
  let waitCarriedMs = 0
  let waitSince: number | null = null
  let endingDue = false
  let sequenceShown = false
  let workBlocked: SyncPendingWork = false
  let guardRecheck = false
  let shownFailure: { readonly label: string; readonly episode: number } | null = null
  let checkId = 1
  let failedCheckId: number | null = null
  let failedWorkDraining = false
  let greenMode: 'none' | 'green' | 'last_sync' = 'none'
  let greenRemainingMs = 0
  let greenDisplayedAt: number | null = null
  let greenElapsedText = ''
  let greenNeedsRevalidate = false
  let dismissed: { episode: number; message: SyncSignMessage } | null = null
  let timer: Timer | undefined
  let timerAt: number | null = null
  let currentState: SyncSignState | null = null

  const isFailedCheck = () => failedCheckId === checkId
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
  const clearWait = () => { waitCarriedMs = 0; waitSince = null }
  const invalidateWake = (fromHide: boolean) => {
    attemptId++
    if (wakeState === 'idle') return
    wakeState = 'idle'
    if (fromHide) { doubt = true; sawCacheSinceDoubt = inCache; unconfirmed = true; clearTimer() }
  }

  const clearGreen = () => {
    greenMode = 'none'
    greenRemainingMs = 0
    greenDisplayedAt = null
    greenElapsedText = ''
    greenNeedsRevalidate = false
  }
  const syncGreenBudget = (t: number) => {
    if (greenMode === 'none') return
    if (greenDisplayedAt !== null) {
      greenRemainingMs = Math.max(0, greenRemainingMs - Math.max(0, t - greenDisplayedAt))
      greenDisplayedAt = t
    }
    if (greenRemainingMs <= 0) clearGreen()
  }
  const pauseGreen = (t: number) => {
    if (greenMode === 'none') return
    if (greenDisplayedAt !== null) {
      greenRemainingMs = Math.max(0, greenRemainingMs - Math.max(0, t - greenDisplayedAt))
      greenDisplayedAt = null
    }
    if (greenRemainingMs <= 0) {
      clearGreen()
      return
    }
    if (greenMode === 'green') greenNeedsRevalidate = true
  }
  const startGreen = (t: number, elapsedMs: number) => {
    greenElapsedText = formatElapsed(elapsedMs, true)
    greenMode = 'green'
    greenRemainingMs = SYNC_SIGN_CHECKED_MS
    greenDisplayedAt = t
    greenNeedsRevalidate = false
  }
  const demoteGreenToLastSync = (t: number) => {
    syncGreenBudget(t)
    if (greenMode === 'green') {
      greenMode = 'last_sync'
      greenNeedsRevalidate = false
    }
  }
  const activeLastSync = (t: number): { readonly note: string; readonly until: number } | null => {
    syncGreenBudget(t)
    if (greenMode !== 'last_sync' || greenRemainingMs <= 0) return null
    if (greenDisplayedAt === null) greenDisplayedAt = t
    return { note: `${SYNC_SIGN_WAIT_TEXT.lastSync} · ${greenElapsedText}`, until: t + greenRemainingMs }
  }

  const resetWaitDisplay = () => {
    episodeAt = null
    shown = false
    unconfirmed = false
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
    | { readonly kind: 'incomplete' | 'blocked' | 'debt_acknowledged' | 'complete' }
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
      workBlocked = pending
      return { kind: 'blocked' }
    }
    return { kind: 'complete' }
  }

  const reconcile = (fromTimer = false) => {
    if (destroyed) return clearTimer()
    const canDisplay = eligible && visible && !suppressed
    const t = now()
    if (!eligible) clearGreen()
    else if (!canDisplay) pauseGreen(t)
    const hasActiveWorkWhileRed = () =>
      online &&
      (!confirmed ||
        (!inCache && !current && latestReceipt.n > failedReceiptN) ||
        wakeState !== 'idle' ||
        (deps.work?.activeCount() ?? 0) > 0 ||
        (deps.work?.rawOpsCount() ?? 0) > 0 ||
        !!deps.hasActiveWork?.())
    if (stopped) {
      clearGreen()
      clearTimer()
      if (!canDisplay) return emit(null)
      if (isDismissed('stopped')) return emit(null)
      dismissed = null
      return showState('stopped', SYNC_SIGN_TEXT.stopped)
    }
    if (shownFailure !== null) {
      demoteGreenToLastSync(t)
      if (!isFailedCheck()) {
        const completion = fromTimer ? { kind: 'incomplete' as const } : checkCompletion(shownFailure.label)
        if (completion.kind === 'complete' || completion.kind === 'debt_acknowledged') {
          clearEnding()
          clearWait()
          resetWaitDisplay()
          failedCheckId = checkId
          failedWorkDraining = false
        } else if (completion.kind !== 'failed' && canDisplay && online) {
          episodeAt ??= t
          waitSince ??= t
          if (Math.max(0, t - episodeAt) >= SYNC_SIGN_DELAY_MS) endingDue = true
        }
      }
      if (!canDisplay) {
        clearTimer()
        return emit(null)
      }
      const busy = hasActiveWorkWhileRed()
      const lastSync = busy ? null : activeLastSync(t)
      const note = busy ? SYNC_SIGN_WAIT_TEXT.syncing : lastSync?.note
      if (lastSync) armAt(lastSync.until, t)
      else clearTimer()
      return emit(
        note
          ? {
              kind: 'failed',
              text: shownFailure.label,
              elapsed: '',
              episode: shownFailure.episode,
              rejected: false,
              secondary: note,
            }
          : {
              kind: 'failed',
              text: shownFailure.label,
              elapsed: '',
              episode: shownFailure.episode,
              rejected: false,
            },
      )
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
      if (!isFailedCheck()) endingDue = true
      dismissed = null
      const lastSync = activeLastSync(t)
      if (lastSync) armAt(lastSync.until, t)
      else clearTimer()
      return showState('offline', SYNC_SIGN_TEXT.offline, '', false, lastSync?.note)
    }
    const failedLatest = isFailedLatestReceipt()
    const uncertain = !confirmed || (!current && !failedLatest) || doubt || wakeState !== 'idle'
    const hasTrackedWork = (deps.work?.activeCount() ?? 0) > 0 || (deps.work?.rawOpsCount() ?? 0) > 0
    if (greenMode === 'green') {
      if (!canDisplay) {
        clearTimer()
        return emit(null)
      }
      syncGreenBudget(t)
      if (greenMode === 'green') {
        const hasActiveProducerWork = !!deps.hasActiveWork?.()
        const cleanGreen =
          !endingDue && confirmed && !inCache && !doubt && wakeState === 'idle' && !hasTrackedWork && !hasActiveProducerWork
        if (cleanGreen && current && latestConfirmed) {
          let blockedOnRevalidate = false
          if (greenNeedsRevalidate) {
            greenNeedsRevalidate = false
            const pending = hasPendingWork()
            if (pending) {
              const debt = deps.readFailedDebt?.()
              if (debt !== undefined && debt !== null) {
                const failure = surfaceFailure(debt)
                const busy = hasActiveWorkWhileRed()
                const lastSync = busy ? null : activeLastSync(t)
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
              demoteGreenToLastSync(t)
              workBlocked = pending
              if (episodeAt === null) {
                episodeAt = t
                episodeId++
                rejected = false
              }
              waitSince ??= t
              shown = true
              sequenceShown = true
              if (!isFailedCheck()) endingDue = true
              blockedOnRevalidate = true
            }
          }
          if (!blockedOnRevalidate) {
            clearWait()
            resetWaitDisplay()
            greenDisplayedAt = t
            armAt(t + greenRemainingMs, t)
            showState('checked', `${SYNC_SIGN_TEXT.checked} ${greenElapsedText}`)
            return
          }
        } else if (cleanGreen && !current) {
          if (episodeAt === null) {
            episodeAt = t
            waitSince ??= t
          }
          if (Math.max(0, t - episodeAt) < SYNC_SIGN_DELAY_MS) {
            greenDisplayedAt = t
            armAt(Math.min(t + greenRemainingMs, episodeAt + SYNC_SIGN_DELAY_MS), t)
            showState('checked', `${SYNC_SIGN_TEXT.checked} ${greenElapsedText}`)
            return
          }
          demoteGreenToLastSync(t)
          shown = true
          sequenceShown = true
          if (!isFailedCheck()) endingDue = true
        } else {
          demoteGreenToLastSync(t)
          if (hasTrackedWork || hasActiveProducerWork || !latestConfirmed || inCache || wakeState !== 'idle' || doubt) {
            if (episodeAt === null) {
              episodeAt = t
              episodeId++
              rejected = false
            }
            waitSince ??= t
            shown = true
            sequenceShown = true
            if (!isFailedCheck()) endingDue = true
          }
        }
      }
    }
    if (!uncertain) {
      if (isFailedCheck() || (!endingDue && episodeAt === null)) {
        clearWait()
        resetWaitDisplay()
        if (greenMode === 'last_sync') clearGreen()
        clearTimer()
        emit(null)
        return
      }
      const hasPendingNow = () => !latestConfirmed || hasTrackedWork || !!workBlocked || !!deps.hasActiveWork?.()
      if (!endingDue && episodeAt !== null && !hasPendingNow() && guardRecheck && !fromTimer) {
        guardRecheck = false
        const rechecked = checkCompletion()
        if (rechecked.kind === 'failed') {
          const busy = hasActiveWorkWhileRed()
          const lastSync = busy ? null : activeLastSync(t)
          const note = busy ? SYNC_SIGN_WAIT_TEXT.syncing : lastSync?.note
          if (lastSync) armAt(lastSync.until, t)
          else clearTimer()
          return emit(
            note
              ? {
                  kind: 'failed',
                  text: rechecked.failure.label,
                  elapsed: '',
                  episode: rechecked.failure.episode,
                  rejected: false,
                  secondary: note,
                }
              : {
                  kind: 'failed',
                  text: rechecked.failure.label,
                  elapsed: '',
                  episode: rechecked.failure.episode,
                  rejected: false,
                },
          )
        }
      }
      const stillBlocked = hasPendingNow()
      if (!endingDue && !stillBlocked) {
        clearWait()
        resetWaitDisplay()
        if (greenMode === 'last_sync') clearGreen()
        clearTimer()
        emit(null)
        return
      }
      if (!canDisplay) {
        if (!sequenceShown && !stillBlocked) {
          clearWait()
          clearEnding()
          resetWaitDisplay()
          if (greenMode === 'last_sync') clearGreen()
        }
        clearTimer()
        emit(null)
        return
      }
      if (!fromTimer && endingDue) {
        const completion = checkCompletion()
        if (completion.kind === 'failed') {
          const busy = hasActiveWorkWhileRed()
          const lastSync = busy ? null : activeLastSync(t)
          const note = busy ? SYNC_SIGN_WAIT_TEXT.syncing : lastSync?.note
          if (lastSync) armAt(lastSync.until, t)
          else clearTimer()
          return emit(
            note
              ? {
                  kind: 'failed',
                  text: completion.failure.label,
                  elapsed: '',
                  episode: completion.failure.episode,
                  rejected: false,
                  secondary: note,
                }
              : {
                  kind: 'failed',
                  text: completion.failure.label,
                  elapsed: '',
                  episode: completion.failure.episode,
                  rejected: false,
                },
          )
        }
        if (completion.kind === 'complete') {
          const frozen = waitElapsed(t)
          clearWait()
          clearEnding()
          resetWaitDisplay()
          episodeId++
          startGreen(t, frozen)
          armAt(t + greenRemainingMs, t)
          showState('checked', `${SYNC_SIGN_TEXT.checked} ${greenElapsedText}`)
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
    if (!canDisplay) {
      if (uncertain && episodeAt === null && (latestReceipt.n > 0 || doubt)) {
        episodeAt = t
        episodeId++
        rejected = false
        if (visible && eligible && !confirmed) waitSince = t
      }
      clearTimer()
      return emit(null)
    }
    if (episodeAt === null) {
      episodeAt = t
      episodeId++
      rejected = false
    }
    waitSince ??= t
    const checkElapsed = Math.max(0, t - episodeAt)
    if (checkElapsed >= SYNC_SIGN_UNCONFIRMED_MS) unconfirmed = true
    const hasInterruptedGreen = greenMode === 'last_sync' && greenRemainingMs > 0
    if (unconfirmed || shown || hasInterruptedGreen || checkElapsed >= SYNC_SIGN_DELAY_MS) {
      const kind: SyncSignKind = unconfirmed ? 'unconfirmed' : 'checking'
      const isRejected = unconfirmed && rejected
      if (isDismissed(messageOf(kind, isRejected))) {
        clearTimer()
        return emit(null)
      }
      shown = true
      sequenceShown = true
      if (!isFailedCheck()) endingDue = true
      dismissed = null
      const totalElapsed = waitElapsed(t)
      const unit = formatElapsed(totalElapsed, false)
      const nextTick = nextElapsedTickAt(t - totalElapsed, totalElapsed)
      const baseDeadline = unconfirmed ? nextTick : Math.min(nextTick, episodeAt + SYNC_SIGN_UNCONFIRMED_MS)
      const lastSync = activeLastSync(t)
      armAt(lastSync ? Math.min(baseDeadline, lastSync.until) : baseDeadline, t)
      const waitText =
        workBlocked === 'item' &&
        !uncertain &&
        latestConfirmed &&
        !inCache &&
        !hasTrackedWork &&
        (fromTimer || !deps.hasActiveWork?.())
          ? SYNC_SIGN_WAIT_TEXT.item
          : SYNC_SIGN_TEXT[kind]
      return showState(kind, waitText, unit ? ` ${unit}` : '', isRejected, lastSync?.note)
    }
    armAt(episodeAt + SYNC_SIGN_DELAY_MS, t)
    emit(null)
  }

  const onWorkNotice = (notice: SyncWorkNotice) => {
    if (destroyed || stopped) return
    if (notice.failure !== undefined) {
      surfaceFailure(notice.failure, notice.receiptN)
      reconcile(false)
      return
    }
    syncFailedWorkDraining()
    clearWorkBlocked()
    reconcile(false)
  }

  deps.work?.connect(onWorkNotice)

  reconcile()

  return {
    state: (): SyncSignState | null => currentState,
    waitingOnWork: (): boolean => workBlocked !== false,
    setContext: (next: SyncSignContext) => {
      if (destroyed) return
      const wasDisplayable = eligible && visible && !suppressed
      const hiding = visible && !next.visible
      const returning = !visible && next.visible
      eligible = next.eligible; visible = next.visible; suppressed = next.suppressed
      const nextDisplayable = eligible && visible && !suppressed
      if (!eligible) {
        clearWait()
        clearGreen()
      } else if (hiding || (wasDisplayable && !nextDisplayable)) {
        const t = now()
        pauseGreen(t)
        if (hasDismissedWait()) clearWait()
        else pauseWait(t)
      }
      if (hiding) invalidateWake(true)
      if (nextDisplayable && !wasDisplayable) clearWorkBlocked()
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
      if (!online) {
        checkId++
        failedWorkDraining = false
        invalidateWake(false)
        doubt = latestReceipt.n > 0
        sawCacheSinceDoubt = inCache
      } else {
        workBlocked = false
        if (!sequenceShown) endingDue = false
      }
      clearWait()
      const t = now()
      unconfirmed = false
      rejected = false
      episodeAt = t
      episodeId++
      dismissed = null
      if (online && visible && eligible && (!suppressed || !confirmed)) waitSince = t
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
          unconfirmed = false
          rejected = false
        }
      }
      clearWorkBlocked()
      reconcile()
    },
    onConfirmed: () => {
      if (!destroyed && !stopped) {
        confirmed = true
        clearWorkBlocked()
        reconcile()
      }
    },
    onWorkChange: () => {
      if (!destroyed && !stopped) {
        clearWorkBlocked()
        reconcile()
      }
    },
    onWakeStart: (read: Promise<unknown>) => {
      if (destroyed || stopped) return
      const id = ++attemptId
      const t = now()
      const interruptingVisibleGreen = greenMode === 'green' && eligible && visible && !suppressed
      if (greenMode === 'green') demoteGreenToLastSync(t)
      const keepShown =
        interruptingVisibleGreen ||
        (currentState !== null && currentState.kind !== 'checked' && currentState.kind !== 'failed')
      const wasDismissed = hasDismissedWait()
      const pastUnconfirmed = unconfirmed || (episodeAt !== null && Math.max(0, t - episodeAt) >= SYNC_SIGN_UNCONFIRMED_MS)
      if (episodeAt === null || pastUnconfirmed || !visible) episodeAt = t
      if (wasDismissed) {
        waitCarriedMs = 0
        waitSince = online && eligible && visible && !suppressed ? Math.max(episodeAt, waitSince ?? t) : null
      }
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
        }
      } else {
        const displayableNow = online && eligible && visible && !suppressed
        waitCarriedMs = 0
        waitSince = displayableNow ? t : null
        episodeAt = displayableNow ? t : null
        endingDue = true
      }
      wakeState = 'pending'
      doubt = true
      sawCacheSinceDoubt = inCache
      unconfirmed = false
      rejected = false
      shown = keepShown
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
          unconfirmed = true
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
      if (currentState.kind === 'checked') {
        clearGreen()
        return reconcile()
      }
      if (currentState.kind === 'failed') {
        const dismissedLabel = shownFailure?.label
        shownFailure = null
        clearGreen()
        workBlocked = false
        guardRecheck = false
        if (isFailedCheck()) {
          clearEnding()
          clearWait()
          resetWaitDisplay()
          return reconcile()
        }
        const completion = checkCompletion(dismissedLabel)
        if (completion.kind === 'complete' || completion.kind === 'debt_acknowledged') {
          clearEnding()
          clearWait()
          resetWaitDisplay()
        } else if (completion.kind !== 'failed') {
          if (episodeAt !== null && Math.max(0, now() - episodeAt) >= SYNC_SIGN_DELAY_MS) {
            endingDue = true
          } else if (completion.kind === 'incomplete') {
            guardRecheck = true
          }
        }
        return reconcile()
      }
      dismissed = { episode: currentState.episode, message: currentMessage }
      clearGreen()
      clearEnding()
      reconcile()
    },
    onStop: () => {
      if (!destroyed) {
        stopped = true
        current = false
        latestConfirmed = false
        rejected = false
        shownFailure = null
        failedCheckId = null
        failedWorkDraining = false
        clearEnding()
        clearGreen()
        dismissed = null
        episodeId++
        clearWait()
        invalidateWake(false)
        clearTimer()
        reconcile()
      }
    },
    onRecovery: () => {
      if (!destroyed) {
        shownFailure = null
        failedCheckId = null
        failedWorkDraining = false
        clearEnding()
        clearGreen()
        clearWait()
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
        shownFailure = null
        failedCheckId = null
        failedWorkDraining = false
        clearEnding()
        clearGreen()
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
      shownFailure = null
      failedCheckId = null
      failedWorkDraining = false
      clearEnding()
      clearGreen()
      clearWait()
      clearTimer()
    },
  }
}
