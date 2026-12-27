// Pure helpers, constants, and types for background catch-up refresh (v1).

import type { HiddenIndex, HiddenWrapper } from './hidden.js'

export const NATIVE_PUSH_BG_REFRESH_FN = '_push_bg_refresh_v1'
export const PUSH_BG_REFRESH_MAX_BUDGET_MS = 4_000

export type BgRefreshOutcome = 'applied' | 'no_change' | 'skip' | 'cancelled' | 'timeout' | 'error'
export type BgRefreshExpiry = { readonly expiresAtMs: number; readonly budgetMs: number }
export type BgRefreshReply = { readonly attemptId: string | null; readonly outcome: BgRefreshOutcome }
export type BgDocSnapshot = {
  readonly exists: boolean
  readonly fromCache: boolean
  readonly hasPendingWrites: boolean
  readonly data: Record<string, unknown> | undefined
}
export type BgWatchSubscribe = (
  docId: string,
  onSnap: (snap: BgDocSnapshot) => void,
  onError: (err: unknown) => void,
) => () => void
export type BgObservedMutation = {
  readonly docId: string
  readonly receiptN: number
  readonly kind: 'visible' | 'hidden'
  readonly rawData: Record<string, unknown>
  readonly storeName?: string
}
export type BgReceipt = { readonly n: number; readonly current: boolean }
export type BgReceiptSettlement = {
  readonly n: number
  readonly current: boolean
  readonly confirmed: boolean
  readonly sealed: boolean
}
export type KnownStoreResolution =
  | { readonly kind: 'known'; readonly id: string }
  | { readonly kind: 'none' }
  | { readonly kind: 'rejected' }
export type BgTakeTargetReply =
  | { readonly ok: true; readonly id: string | null }
  | { readonly ok: false; readonly error: 'denied' | 'busy' | 'cancelled' | 'unavailable' | 'failed' | 'malformed' }

export const isPlainRecord = (v: unknown): v is Record<string, unknown> => {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false
  const p = Object.getPrototypeOf(v)
  return p === Object.prototype || p === null
}

// Single-pass unique live holder check with alias, quarantine, pending and adoption guards.
export function resolveKnownStore(
  index: HiddenIndex,
  savedId: string,
  isValidId: (id: unknown) => id is string,
): KnownStoreResolution {
  const name = `global_store_${savedId}`
  let holder: HiddenWrapper | null = null
  for (const w of index.byId.values()) {
    if (w.name !== name) continue
    if (holder) return { kind: 'rejected' }
    holder = w
  }
  const alias = index.byName.get(name)
  if (!holder) {
    return alias?.pending_create || alias?.adopt_id ? { kind: 'rejected' } : { kind: 'none' }
  }
  if (
    holder.pending_create ||
    holder.adopt_id ||
    index.quarantined.has(holder.id) ||
    alias !== holder ||
    holder.id === savedId ||
    !isValidId(holder.id)
  ) {
    return { kind: 'rejected' }
  }
  return { kind: 'known', id: holder.id }
}

export function validateWatchedDoc(
  snap: BgDocSnapshot,
  ownerUid: string,
  expectedHidden: boolean,
): { readonly valid: true; readonly rawData: Record<string, unknown> } | { readonly valid: false } {
  if (!snap.exists || snap.fromCache || snap.hasPendingWrites || !isPlainRecord(snap.data)) {
    return { valid: false }
  }
  if (snap.data.user !== ownerUid) return { valid: false }
  const hidden = snap.data.hidden
  if (expectedHidden ? hidden !== true : hidden !== undefined && hidden !== false) return { valid: false }
  return { valid: true, rawData: snap.data }
}
