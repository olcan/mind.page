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

export const SYNC_SIGN_DELAY_MS = 500
export const SYNC_SIGN_UNCONFIRMED_MS = 3_000
export const SYNC_SIGN_CHECKED_MS = 2_000
export type SyncSignKind = 'checking' | 'offline' | 'unconfirmed' | 'stopped' | 'checked'
type SyncSignMessage = 'waiting' | 'rejected' | 'offline' | 'stopped' | 'checked'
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
}
export const SYNC_SIGN_TEXT: Readonly<Record<SyncSignKind, string>> = Object.freeze({
  checking: 'Waiting for sync…',
  offline: 'Offline · edits may be unsent',
  unconfirmed: 'Waiting for sync…',
  stopped: 'Sync stopped',
  checked: 'Synced in',
})
export type SyncSignContext = { eligible: boolean; visible: boolean; suppressed: boolean }
export type SyncSignGreenResult = 'display-blocked' | 'receipt-blocked' | 'work-blocked' | 'shown'
export type SyncSignWakeSaves = '0' | '1' | 'multi' | 'unknown'
type WakeSample = { at: number; saves: SyncSignWakeSaves }
export type SyncSignGreenDecision = {
  readonly wakeAt: number
  readonly delayMs: number
  readonly result: SyncSignGreenResult
  readonly waitActive: boolean
  readonly wakeSaves: SyncSignWakeSaves
}
export type SyncSignDeps<Timer = ReturnType<typeof setTimeout>> = {
  now?: () => number
  setTimer?: (fn: () => void, ms: number) => Timer
  clearTimer?: (id: Timer | undefined) => void
  online?: boolean
  context?: SyncSignContext
  hasPendingWork?: () => boolean
  onChange?: (state: SyncSignState | null) => void
  onGreenDecision?: (decision: SyncSignGreenDecision) => void
  readActiveSaves?: () => number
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
  const hasPendingWork = deps.hasPendingWork ?? (() => false)

  let eligible = deps.context?.eligible ?? false
  let visible = deps.context?.visible ?? true
  let suppressed = deps.context?.suppressed ?? true
  let online = deps.online ?? true
  let confirmed = false, current = false, latestConfirmed = false, stopped = false, destroyed = false
  let latestReceipt: Receipt = { n: 0, current: false }
  let inCache = false, cacheReceiptN = 0
  let attemptId = 0, wakeState: 'idle' | 'pending' | 'awaiting_sync' = 'idle'
  let doubt = false, sawCacheSinceDoubt = false, unconfirmed = false, rejected = false
  let episodeAt: number | null = null, episodeId = 1, shown = false
  let waitCarriedMs = 0, waitSince: number | null = null
  let pendingGreen = false, wake: WakeSample | null = null, checkedUntil: number | null = null, checkedElapsedMs = 0
  let dismissed: { episode: number; message: SyncSignMessage } | null = null
  let timer: Timer | undefined, timerAt: number | null = null, currentState: SyncSignState | null = null

  const clearTimer = () => {
    if (timer !== undefined) { clearT(timer); timer = undefined }
    timerAt = null
  }
  const armAt = (at: number, t: number) => {
    if (timer !== undefined && timerAt === at) return
    clearTimer()
    timerAt = at
    timer = setT(() => { timer = undefined; timerAt = null; reconcile() }, Math.max(0, at - t))
  }
  const emit = (next: SyncSignState | null) => {
    if (
      currentState?.kind === next?.kind &&
      currentState?.text === next?.text &&
      currentState?.elapsed === next?.elapsed &&
      currentState?.episode === next?.episode &&
      currentState?.rejected === next?.rejected
    ) return
    currentState = next
    deps.onChange?.(next)
  }
  const showState = (kind: SyncSignKind, text: string, elapsed = '', isRejected = false) =>
    emit({ kind, text, elapsed, episode: episodeId, rejected: isRejected })
  const isDismissed = (message: SyncSignMessage) =>
    dismissed !== null && dismissed.episode === episodeId && dismissed.message === message
  const hasDismissedWait = () => isDismissed('waiting') || isDismissed('rejected')
  const waitElapsed = (t: number) => waitCarriedMs + (waitSince === null ? 0 : Math.max(0, t - waitSince))
  const pauseWait = (t: number) => { waitCarriedMs = waitElapsed(t); waitSince = null }
  const clearWait = () => { waitCarriedMs = 0; waitSince = null }
  const sampleWakeSaves = (): SyncSignWakeSaves => {
    if (!deps.readActiveSaves) return 'unknown'
    try {
      const n: unknown = deps.readActiveSaves()
      if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < 0) return 'unknown'
      return n === 0 ? '0' : n === 1 ? '1' : 'multi'
    } catch {
      return 'unknown'
    }
  }
  const reportGreen = (sample: WakeSample | null, t: number, result: SyncSignGreenResult | null, waitActive: boolean) => {
    if (sample === null || result === null || !deps.onGreenDecision) return
    try {
      deps.onGreenDecision({ wakeAt: sample.at, delayMs: Math.max(0, t - sample.at), result, waitActive, wakeSaves: sample.saves })
    } catch {}
  }
  const invalidateWake = (fromHide: boolean) => {
    attemptId++
    if (wakeState === 'idle') { if (!fromHide) wake = null; return }
    wakeState = 'idle'; wake = null
    if (fromHide) { doubt = true; sawCacheSinceDoubt = inCache; unconfirmed = true; clearTimer() }
  }

  const reconcile = () => {
    if (destroyed) return clearTimer()
    const uncertain = !confirmed || !current || doubt || wakeState !== 'idle'
    const canDisplay = eligible && visible && !suppressed
    if (!stopped && online && !uncertain) {
      const t = now(), hadPending = pendingGreen, wakeSample = wake
      const waitActive = currentState !== null && messageOf(currentState.kind, currentState.rejected) === 'waiting'
      const frozen = waitElapsed(t)
      clearWait()
      pendingGreen = false; wake = null
      episodeAt = null; shown = false; unconfirmed = false; rejected = false; dismissed = null
      const decision: SyncSignGreenResult | null = !hadPending ? null
        : !canDisplay ? 'display-blocked'
        : !latestConfirmed ? 'receipt-blocked'
        : hasPendingWork() ? 'work-blocked'
        : 'shown'
      if (decision === 'shown') { episodeId++; checkedElapsedMs = frozen; checkedUntil = t + SYNC_SIGN_CHECKED_MS }
      if (checkedUntil !== null) {
        if (!canDisplay || t >= checkedUntil) checkedUntil = null
        else {
          armAt(checkedUntil, t)
          showState('checked', `${SYNC_SIGN_TEXT.checked} ${formatElapsed(checkedElapsedMs, true)}`)
          return reportGreen(wakeSample, t, decision, waitActive)
        }
      }
      clearTimer(); emit(null); reportGreen(wakeSample, t, decision, waitActive); return
    }
    checkedUntil = null
    if (!canDisplay) {
      if (!stopped && online && uncertain && episodeAt === null && (latestReceipt.n > 0 || doubt)) {
        const t = now()
        episodeAt = t; episodeId++; rejected = false
        if (visible && eligible && !confirmed) waitSince = t
      }
      clearTimer(); return emit(null)
    }
    if (stopped) {
      clearTimer()
      if (isDismissed('stopped')) return emit(null)
      dismissed = null
      return showState('stopped', SYNC_SIGN_TEXT.stopped)
    }
    if (!online) {
      shown = true; clearTimer()
      if (isDismissed('offline')) return emit(null)
      dismissed = null
      return showState('offline', SYNC_SIGN_TEXT.offline)
    }
    const t = now()
    if (episodeAt === null) { episodeAt = t; episodeId++; rejected = false }
    waitSince ??= t
    const checkElapsed = Math.max(0, t - episodeAt)
    if (checkElapsed >= SYNC_SIGN_UNCONFIRMED_MS) unconfirmed = true
    if (unconfirmed || shown || checkElapsed >= SYNC_SIGN_DELAY_MS) {
      shown = true
      if (!confirmed || inCache || doubt) pendingGreen = true
      const kind: SyncSignKind = unconfirmed ? 'unconfirmed' : 'checking'
      const isRejected = unconfirmed && rejected
      if (isDismissed(messageOf(kind, isRejected))) { clearTimer(); return emit(null) }
      dismissed = null
      const totalElapsed = waitElapsed(t)
      const unit = formatElapsed(totalElapsed, false)
      const nextTick = nextElapsedTickAt(t - totalElapsed, totalElapsed)
      armAt(unconfirmed ? nextTick : Math.min(nextTick, episodeAt + SYNC_SIGN_UNCONFIRMED_MS), t)
      return showState(kind, SYNC_SIGN_TEXT[kind], unit ? ` ${unit}` : '', isRejected)
    }
    armAt(episodeAt + SYNC_SIGN_DELAY_MS, t)
    emit(null)
  }

  reconcile()

  return {
    state: (): SyncSignState | null => currentState,
    setContext: (next: SyncSignContext) => {
      if (destroyed) return
      const wasDisplayable = eligible && visible && !suppressed
      const hiding = visible && !next.visible
      const returning = !visible && next.visible
      eligible = next.eligible; visible = next.visible; suppressed = next.suppressed
      const nextDisplayable = eligible && visible && !suppressed
      if (!eligible) clearWait()
      else if (hiding || (wasDisplayable && !nextDisplayable)) {
        if (hasDismissedWait()) clearWait()
        else pauseWait(now())
      }
      if (hiding) invalidateWake(true)
      if (stopped && returning) { dismissed = null; episodeId++ }
      reconcile()
    },
    setOnline: (nextOnline: boolean) => {
      if (destroyed || stopped) return
      if (nextOnline === online) return reconcile()
      online = nextOnline
      if (!online) { invalidateWake(false); doubt = latestReceipt.n > 0; sawCacheSinceDoubt = inCache }
      else { pendingGreen = false; wake = null }
      clearWait()
      const t = now()
      unconfirmed = false; rejected = false; episodeAt = t; episodeId++; dismissed = null
      if (online && visible && eligible && (!suppressed || !confirmed)) waitSince = t
      clearTimer(); reconcile()
    },
    onReceipt: (receipt: Receipt) => {
      if (destroyed || stopped) return
      latestReceipt = receipt; current = false; latestConfirmed = false
      if (!receipt.current) { inCache = true; cacheReceiptN = receipt.n; if (doubt) sawCacheSinceDoubt = true }
      else inCache = false
      reconcile()
    },
    onApplied: (applied: Receipt, confirmsServer = false) => {
      if (destroyed || stopped || !applied.current || applied.n !== latestReceipt.n) return
      current = true; latestConfirmed = confirmsServer
      if (doubt && sawCacheSinceDoubt && applied.n > cacheReceiptN) {
        sawCacheSinceDoubt = false
        if (wakeState === 'idle') { doubt = false; unconfirmed = false; rejected = false }
      }
      reconcile()
    },
    onConfirmed: () => { if (!destroyed && !stopped) { confirmed = true; reconcile() } },
    onWakeStart: (read: Promise<unknown>) => {
      if (destroyed || stopped) return
      const id = ++attemptId
      const t = now()
      wake = { at: t, saves: sampleWakeSaves() }
      const keepShown = currentState !== null && currentState.kind !== 'checked'
      const wasDismissed = hasDismissedWait()
      const pastUnconfirmed = unconfirmed || (episodeAt !== null && Math.max(0, t - episodeAt) >= SYNC_SIGN_UNCONFIRMED_MS)
      if (episodeAt === null || pastUnconfirmed || !visible) episodeAt = t
      if (wasDismissed) {
        waitCarriedMs = 0
        waitSince = online && eligible && visible && !suppressed ? Math.max(episodeAt, waitSince ?? t) : null
      }
      episodeId++; dismissed = null; pendingGreen = true
      wakeState = 'pending'; doubt = true; sawCacheSinceDoubt = inCache
      unconfirmed = false; rejected = false; shown = keepShown; clearTimer()
      Promise.resolve(read).then(
        () => {
          if (destroyed || stopped || id !== attemptId || wakeState !== 'pending') return
          wakeState = 'awaiting_sync'; reconcile()
        },
        () => {
          if (destroyed || stopped || id !== attemptId || wakeState !== 'pending') return
          wakeState = 'idle'; wake = null; doubt = true; sawCacheSinceDoubt = inCache; unconfirmed = true; rejected = true; shown = true; clearTimer(); reconcile()
        }
      )
      reconcile()
    },
    onSnapshotsInSync: () => {
      if (destroyed || stopped || wakeState !== 'awaiting_sync') return
      wakeState = 'idle'; doubt = false; sawCacheSinceDoubt = false; reconcile()
    },
    dismiss: (target?: Pick<SyncSignState, 'kind' | 'episode' | 'rejected'>) => {
      if (destroyed || currentState === null) return
      const currentMessage = messageOf(currentState.kind, currentState.rejected)
      if (target && (messageOf(target.kind, target.rejected) !== currentMessage || target.episode !== currentState.episode)) return
      if (currentState.kind === 'checked') { checkedUntil = null; return reconcile() }
      dismissed = { episode: currentState.episode, message: currentMessage }
      reconcile()
    },
    onStop: () => {
      if (!destroyed) {
        stopped = true; current = false; latestConfirmed = false; rejected = false
        pendingGreen = false; checkedUntil = null; dismissed = null; episodeId++
        clearWait(); invalidateWake(false); clearTimer(); reconcile()
      }
    },
    onRecovery: () => { if (!destroyed) { pendingGreen = false; checkedUntil = null; clearWait(); invalidateWake(false); clearTimer(); reconcile() } },
    onAccountChange: () => { if (!destroyed) { pendingGreen = false; checkedUntil = null; clearWait(); invalidateWake(false); clearTimer(); reconcile() } },
    destroy: () => { destroyed = true; attemptId++; wakeState = 'idle'; wake = null; rejected = false; pendingGreen = false; checkedUntil = null; clearWait(); clearTimer() },
  }
}
