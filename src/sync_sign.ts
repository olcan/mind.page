// Passive sync sign (`sync_sign`): pure timing and state-machine decisions for the route's fixed,
// top status overlay on signed-in personal notebooks.
// Silence after the display delay means no known delay in incoming updates (never "Synced" or
// "All saved", and silent foreground stalls or sleep without visibility changes can escape it).
import type { Receipt } from './live_signal.js'

export const SYNC_SIGN_DELAY_MS = 500
export const SYNC_SIGN_UNCONFIRMED_MS = 3_000
export type SyncSignKind = 'checking' | 'offline' | 'unconfirmed' | 'stopped'
export type SyncSignState = { readonly kind: SyncSignKind; readonly text: string }
export const SYNC_SIGN_TEXT: Readonly<Record<SyncSignKind, string>> = Object.freeze({
  checking: 'Checking for updates…',
  offline: 'Offline · edits may be unsent',
  unconfirmed: 'Updates unconfirmed',
  stopped: 'Sync stopped',
})
export type SyncSignContext = { eligible: boolean; visible: boolean; suppressed: boolean }
export type SyncSignDeps<Timer = ReturnType<typeof setTimeout>> = {
  now?: () => number
  setTimer?: (fn: () => void, ms: number) => Timer
  clearTimer?: (id: Timer | undefined) => void
  online?: boolean
  context?: SyncSignContext
  onChange?: (state: SyncSignState | null) => void
}

export function createSyncSign<Timer = ReturnType<typeof setTimeout>>(deps: SyncSignDeps<Timer> = {}) {
  const now = deps.now ?? Date.now
  const setT = deps.setTimer ?? (((fn: () => void, ms: number) => setTimeout(fn, ms)) as unknown as (fn: () => void, ms: number) => Timer)
  const clearT = deps.clearTimer ?? ((id: Timer | undefined) => clearTimeout(id as unknown as ReturnType<typeof setTimeout>))

  let eligible = deps.context?.eligible ?? false
  let visible = deps.context?.visible ?? true
  let suppressed = deps.context?.suppressed ?? true
  let online = deps.online ?? true
  let confirmed = false, current = false, stopped = false, destroyed = false
  let latestReceipt: Receipt = { n: 0, current: false }
  let inCache = false, cacheReceiptN = 0
  let attemptId = 0, wakeState: 'idle' | 'pending' | 'awaiting_sync' = 'idle'
  let doubt = false, sawCacheSinceDoubt = false, unconfirmed = false
  let episodeAt: number | null = null, shown = false
  let timer: Timer | undefined, currentState: SyncSignState | null = null

  const clearTimer = () => { if (timer !== undefined) { clearT(timer); timer = undefined } }
  const armTimer = (wait: number) => {
    if (timer === undefined) timer = setT(() => { timer = undefined; reconcile() }, Math.max(0, wait))
  }
  const emit = (next: SyncSignState | null) => {
    if (currentState?.kind === next?.kind && currentState?.text === next?.text) return
    currentState = next
    deps.onChange?.(next)
  }
  const show = (kind: SyncSignKind) => emit({ kind, text: SYNC_SIGN_TEXT[kind] })
  const invalidateWake = (fromHide: boolean) => {
    attemptId++
    if (wakeState === 'idle') return
    wakeState = 'idle'
    if (fromHide) { doubt = true; unconfirmed = true; clearTimer() }
  }

  const reconcile = () => {
    if (destroyed) return clearTimer()
    const uncertain = !confirmed || !current || doubt || wakeState !== 'idle'
    if (!stopped && online && !uncertain) {
      episodeAt = null; shown = false; unconfirmed = false; clearTimer(); return emit(null)
    }
    if (!eligible || !visible || suppressed) {
      if (!stopped && online && uncertain && episodeAt === null && (latestReceipt.n > 0 || doubt)) episodeAt = now()
      clearTimer(); return emit(null)
    }
    if (stopped) { clearTimer(); return show('stopped') }
    if (!online) { shown = true; clearTimer(); return show('offline') }
    const t = now()
    if (episodeAt === null) episodeAt = t
    const elapsed = Math.max(0, t - episodeAt)
    if (unconfirmed || elapsed >= SYNC_SIGN_UNCONFIRMED_MS) {
      unconfirmed = true; shown = true; clearTimer(); return show('unconfirmed')
    }
    if (shown || elapsed >= SYNC_SIGN_DELAY_MS) {
      if (!shown) { shown = true; clearTimer() }
      armTimer(SYNC_SIGN_UNCONFIRMED_MS - elapsed)
      return show('checking')
    }
    armTimer(SYNC_SIGN_DELAY_MS - elapsed)
    emit(null)
  }

  reconcile()

  return {
    state: (): SyncSignState | null => currentState,
    setContext: (next: SyncSignContext) => {
      if (destroyed) return
      const hiding = visible && !next.visible
      eligible = next.eligible; visible = next.visible; suppressed = next.suppressed
      if (hiding) invalidateWake(true)
      reconcile()
    },
    setOnline: (nextOnline: boolean) => {
      if (destroyed) return
      if (nextOnline === online) return reconcile()
      online = nextOnline
      if (!online) { invalidateWake(false); doubt = latestReceipt.n > 0; sawCacheSinceDoubt = inCache }
      unconfirmed = false; episodeAt = now(); clearTimer(); reconcile()
    },
    onReceipt: (receipt: Receipt) => {
      if (destroyed || stopped) return
      latestReceipt = receipt; current = false
      if (!receipt.current) { inCache = true; cacheReceiptN = receipt.n; if (doubt) sawCacheSinceDoubt = true }
      else inCache = false
      reconcile()
    },
    onApplied: (applied: Receipt) => {
      if (destroyed || stopped || !applied.current || applied.n !== latestReceipt.n) return
      current = true
      if (doubt && sawCacheSinceDoubt && applied.n > cacheReceiptN) {
        sawCacheSinceDoubt = false
        if (wakeState === 'idle') { doubt = false; unconfirmed = false }
      }
      reconcile()
    },
    onConfirmed: () => { if (!destroyed && !stopped) { confirmed = true; reconcile() } },
    onWakeStart: (read: Promise<unknown>) => {
      if (destroyed || stopped) return
      const id = ++attemptId
      const keepShown = currentState !== null
      if (episodeAt === null || unconfirmed || !visible) episodeAt = now()
      wakeState = 'pending'; doubt = true; sawCacheSinceDoubt = inCache
      unconfirmed = false; shown = keepShown; clearTimer()
      Promise.resolve(read).then(
        () => {
          if (destroyed || stopped || id !== attemptId || wakeState !== 'pending') return
          wakeState = 'awaiting_sync'; reconcile()
        },
        () => {
          if (destroyed || stopped || id !== attemptId || wakeState !== 'pending') return
          wakeState = 'idle'; doubt = true; unconfirmed = true; shown = true; clearTimer(); reconcile()
        }
      )
      reconcile()
    },
    onSnapshotsInSync: () => {
      if (destroyed || stopped || wakeState !== 'awaiting_sync') return
      wakeState = 'idle'; doubt = false; sawCacheSinceDoubt = false; reconcile()
    },
    onStop: () => { if (!destroyed) { stopped = true; current = false; invalidateWake(false); clearTimer(); reconcile() } },
    onRecovery: () => { if (!destroyed) { invalidateWake(false); clearTimer(); reconcile() } },
    onAccountChange: () => { if (!destroyed) { invalidateWake(false); clearTimer(); reconcile() } },
    destroy: () => { destroyed = true; attemptId++; wakeState = 'idle'; clearTimer() },
  }
}
