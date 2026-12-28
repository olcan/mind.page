// deferred-change reconciliation for ORDINARY (non-hidden) items, extracted from index.svelte so
// its schedules can be table-tested (tests/unit/reconcile.spec.ts).
//
// why deferral exists: a remote change that arrives while the document still has unsettled local
// intent must NOT be applied — it would roll the item back under the user's own in-flight edit,
// and the queued save, which builds its payload from live item state, would then persist that
// rollback to the server. the change is marked deferred instead and settled here once the intent
// has actually settled.
//
// why a SERVER read rather than replaying the deferred payload: item.time is semantic (attribute
// -only and keep_time saves preserve it, and clocks differ across devices), so neither "ours is
// newer" nor "theirs is newer" is sound. one read per actually-conflicted document settles what
// the server really holds.
//
// the scheduling loop stays in the component: it is timer plumbing over this decision.

import { canReleaseHold, consumeFixedWithdrawal, type FixedWithdrawalState } from './share_tags.js'

export type ReconcileItem = {
  savedId?: string | null
  savedText?: string | null
  savedTime?: number | null
  savedAttr?: any
  // VERSION of local intent, bumped once per save (see saveSeq in index.svelte). the presence
  // checks below sample the present; this is what makes a save that came and went during the read
  // visible afterwards
  saveSeq?: number
}

export type ReconcileDeps = {
  // one-shot SERVER read: must not be served from cache, or it could return the very state the
  // deferral is about
  readFromServer: (id: string) => Promise<{ exists: boolean; data?: any }>
  decryptItem: (data: any) => Promise<any>
  // applies the settled outcome through the listener's own path, so deferral and delivery share
  // one application routine
  applyRemote: (type: 'removed' | 'modified', id: string, savedItem: any, seenHold?: number) => void
  // true while anything local is still going to write this item (an in-flight write, a queued save
  // task, or a save in progress)
  hasLocalIntent: (item: ReconcileItem) => boolean
  // the generation at which this document's latest remote change was deferred, or undefined
  deferredGeneration: (id: string) => number | undefined
  clearDeferral: (id: string) => void
  // optional query-membership check (fixed shared pages): a document that still exists on the
  // server but no longer matches the page's sharing key must be removed rather than settled equal
  matchesQuery?: (savedItem: any) => boolean
  // optional current removal-hold token by document ID (must stay unchanged across awaits)
  currentHold?: (id: string) => number | undefined
  // optional hold for query/document removal while an active editor holds a draft on a fixed page
  holdRemoval?: (
    item: ReconcileItem,
    savedItem: any | null,
    seenHold: number | undefined,
    matchesSaved: boolean
  ) => boolean
  // optional release for a matching fixed-page removal hold on a definitive outcome
  releaseHold?: (id: string, seenHold: number | undefined) => void
}

// wraps the listener's application routine so a LIVE delivery supersedes a deferral for the same
// document — but only once that application has fully succeeded. clearing the marker first meant a
// throwing application dropped the change entirely: nothing redelivers a deferred remote change,
// and reconciliation's own "retryable" return then had nothing left to retry from.
//
// reconciliation does NOT go through this: it clears only its own generation, through `settle`
// below, so an older read cannot clear a newer deferral's marker.
export function supersedingApplier<D extends { id: string }>(
  apply: (change: any, doc: D, savedItem: any, releaseSeq?: number) => void,
  deferrals: { delete: (id: string) => void }
) {
  return (change: any, doc: D, savedItem: any, releaseSeq?: number) => {
    apply(change, doc, savedItem, releaseSeq)
    deferrals.delete(doc.id) // AFTER, never before
  }
}

// wraps a reconciliation's application so a THROW restores the equality witness it will be compared
// against on retry.
//
// reconcileDeferred settles when the server copy equals what we already hold — savedText/savedTime/
// savedAttr. Production copies those fields into the item EARLY and then runs fallible downstream
// work (itemAttrChanged, itemTextChanged, onEditorChange). A partial application therefore leaves
// the witness saying "we already hold the server state" while the downstream repair never ran: the
// marker correctly survives, but the retry takes the equality branch and clears it without ever
// replaying the failure. Restoring the witness makes the retry see the difference and apply again.
//
// LIMITATION, deliberately not papered over: this restores the witness, not the item. An
// application that mutates live fields (or splices the row for a removal) and then throws leaves
// those effects in place; the retry re-applies over them, which is right for a modify but cannot
// resurrect a spliced row. A removal that throws after splicing is still dropped — reconciliation
// has no item left to work with, and the scheduler skips ids with no current row.
export function applyRestoringWitness(apply: () => void, item: ReconcileItem): void {
  const { savedText, savedTime, savedAttr } = item
  try {
    apply()
  } catch (e) {
    item.savedText = savedText
    item.savedTime = savedTime
    item.savedAttr = savedAttr
    throw e
  }
}

// reconciles one deferred document against the server. returns true when it reached a TERMINAL
// outcome (applied, proven equal, or no longer ours to settle) and false when it should be
// retried — a transient read or decrypt failure, where the marker must stay so nothing else has
// to redeliver the change.
//
// EVERY await is followed by the same staleness test, over three things:
// - the deferral generation, so an older read cannot clear a newer deferral's marker;
// - present local intent, so a save queued meanwhile owns the document instead;
// - the intent VERSION, which is the one that matters here. `hasLocalIntent` answers "is a save in
//   flight NOW", so a save that both started and finished inside the read window left no trace in
//   it — and the response, read before that save landed, was applied over the user's completed
//   edit and then persisted by the next save. that was the last destructive case in this path.
export async function reconcileDeferred(
  deps: ReconcileDeps,
  item: ReconcileItem,
  generation: number
): Promise<boolean> {
  const id = item?.savedId
  if (!id || deps.deferredGeneration(id) !== generation) return true // superseded or gone
  if (deps.hasLocalIntent(item)) return true // more local intent queued: reconcile when IT settles
  const seenSaveSeq = item.saveSeq ?? 0
  const seenHold = deps.currentHold?.(id)
  const stale = () =>
    deps.deferredGeneration(id) !== generation ||
    deps.hasLocalIntent(item) ||
    (item.saveSeq ?? 0) !== seenSaveSeq ||
    deps.currentHold?.(id) !== seenHold
  // the marker is cleared only on a terminal outcome, and only if it is still OURS
  const settle = <T>(result: T): T => {
    if (deps.deferredGeneration(id) === generation) deps.clearDeferral(id)
    return result
  }
  try {
    const snapshot = await deps.readFromServer(id)
    if (stale()) return true // a newer deferral or new local intent owns this document now
    if (!snapshot.exists) {
      if (deps.holdRemoval?.(item, null, seenHold, false)) return true // keep deferral until active editor closes
      // application BEFORE settle: it is fallible, and clearing the marker first meant a throwing
      // apply returned "retryable" with nothing left to retry from
      deps.applyRemote('removed', id, { hidden: false, text: '' }, seenHold)
      return settle(true)
    }
    const savedItem = await deps.decryptItem(Object.assign(snapshot.data, { id }))
    if (stale()) return true
    if (savedItem.hidden) {
      deps.releaseHold?.(id, seenHold)
      return settle(true) // not an ordinary item any more
    }
    const matchesSaved =
      savedItem.text == item.savedText &&
      savedItem.time == item.savedTime &&
      deepEqual(savedItem.attr, item.savedAttr)
    if (deps.matchesQuery && !deps.matchesQuery(savedItem)) {
      if (deps.holdRemoval?.(item, savedItem, seenHold, matchesSaved)) return true // keep deferral while editing on fixed page
      deps.applyRemote('removed', id, { hidden: false, text: '' }, seenHold)
      return settle(true)
    }
    // the server already holds our state: nothing was lost, and applying would be a no-op. this
    // also covers the half of the race where the competing save reached the server BEFORE the
    // read, since the snapshot then carries it
    if (matchesSaved) {
      deps.releaseHold?.(id, seenHold)
      return settle(true)
    }
    deps.applyRemote('modified', id, savedItem, seenHold) // before settle: see the removal branch above
    deps.releaseHold?.(id, seenHold)
    return settle(true)
  } catch (e) {
    if (stale()) return true
    // transient read/decrypt failure: the marker stays, the caller retries
    console.error('could not reconcile deferred remote change (will retry):', id, e)
    return false
  }
}

// structural equality for the attribute bag: plain json-ish values only (see item.attr), so this
// avoids pulling lodash into a module the unit tests load directly
function deepEqual(a: any, b: any): boolean {
  if (a === b) return true
  if (a == null || b == null) return a == b
  if (typeof a != 'object' || typeof b != 'object') return false
  if (Array.isArray(a) != Array.isArray(b)) return false
  const ka = Object.keys(a)
  const kb = Object.keys(b)
  if (ka.length != kb.length) return false
  return ka.every(k => deepEqual(a[k], b[k]))
}

export type FixedDeferralItem = ReconcileItem &
  FixedWithdrawalState & {
    editing?: boolean
  }

// Coordinates ordinary remote-change deferrals with fixed-page removal holds so an older
// snapshot's deferral cannot settle or clear a newer removal's hold:
// - Arming a hold at receipt retires any older deferral for that document ID.
// - Both listener deferral sites (admitted visible removal and blind deferral) skip creating a
//   deferral when the originating snapshot predates the current hold.
// - Reconcile's own `holdRemoval` callback shares the same state so holds created by
//   reconciliation itself keep their deferral and settle cleanly on close.
export function createFixedHoldDeferrals() {
  const deferrals = new Map<string, number>()
  const holds = new Map<string, number>()
  let deferSeq = 0
  let holdSeq = 0

  const canDefer = (id: string, snapshotSeq: number | undefined): boolean => {
    const currentHold = holds.get(id)
    return currentHold === undefined || canReleaseHold(currentHold, snapshotSeq)
  }

  const recordRemovalReceipt = (id: string, local: FixedDeferralItem | null | undefined): boolean => {
    if (local?.savedId && consumeFixedWithdrawal(local)) return false
    holds.set(id, ++holdSeq)
    deferrals.delete(id)
    return true
  }

  const releaseHold = (id: string | null | undefined, seenSeq: number | undefined): boolean => {
    if (!id || !canReleaseHold(holds.get(id), seenSeq)) return false
    holds.delete(id)
    return true
  }

  const deferVisibleRemoval = (
    local: FixedDeferralItem | null | undefined,
    hasIntent: boolean,
    snapshotSeq: number | undefined
  ): { handled: boolean; shouldReconcile: boolean } => {
    if (!local?.savedId || (!hasIntent && !local.editing)) return { handled: false, shouldReconcile: false }
    if (!canDefer(local.savedId, snapshotSeq)) return { handled: true, shouldReconcile: false }
    deferrals.set(local.savedId, ++deferSeq)
    return { handled: true, shouldReconcile: !hasIntent }
  }

  const deferBlindChange = (id: string, snapshotSeq: number | undefined): boolean => {
    if (!canDefer(id, snapshotSeq)) return false
    deferrals.set(id, ++deferSeq)
    return true
  }

  const holdRemoval = (
    sharedKey: string,
    current: FixedDeferralItem | null | undefined,
    savedItem: any | null,
    seenHold: number | undefined,
    matchesSaved: boolean
  ): { held: boolean; changed: boolean } => {
    if (!current?.editing) return { held: false, changed: false }
    const id = current.savedId
    if (savedItem && matchesSaved && !current.savedAttr?.shared?.keys?.includes(sharedKey)) {
      return { held: true, changed: releaseHold(id, seenHold) }
    }
    if (id && !holds.has(id)) {
      holds.set(id, ++holdSeq)
      return { held: true, changed: true }
    }
    return { held: true, changed: false }
  }

  return {
    deferrals,
    holds,
    snapshotSeq: () => holdSeq,
    recordRemovalReceipt,
    releaseHold,
    deferVisibleRemoval,
    deferBlindChange,
    holdRemoval,
  }
}
