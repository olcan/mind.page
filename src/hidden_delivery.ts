// THE LISTENER DELIVERY BOUNDARY (see the ingress coordinator design in the vault repo,
// notes/design/mind_page_hidden_ingress_coordinator.md): allocation through reducer invocation,
// as ONE typed seam.
//
// This is the mechanism index.svelte calls, not a testable likeness of it. What lives here is the
// part reviews 74-76 kept finding half-wired because it could only be read, never driven: which
// change is ADMITTED at receipt, which delivery must establish its document's CURRENT state before
// acting, the order those decisions run in, and which injected reducer each answer reaches. The
// reducer implementations, startup/authority policy, UI and logging stay in the component.
//
// The receipt-time and delivery-time halves share ONE envelope, so the facts a delivery consumes —
// its captured corpus boundary, its `needsEvidence` bit — are exactly the ones its RECEIPT
// computed, positionally, never recomputed from state that may have moved.

import type {
  AdmittedRecord,
  AllocationRequest,
  Batch,
  ListenerRecord,
  RecordHandle,
} from './hidden_listener_records.js'
import { classifyHiddenDocument, type ParsedWrapper } from './hidden_confirm.js'
import { needsFinalStateEvidence } from './snapshot.js'

// ---- the per-delivery stop waiters -------------------------------------------------------------
// A delivery holding a network read cannot be terminalized by batch.abort() once its handle is
// running, so a never-settling read would retain the handle, its callback context and batch.landed
// until reload. The wait is made cancellable PER READ: each race registers its own rejector and
// removes it in `finally`, so a healthy page that never stops retains NOTHING — the page-lifetime
// shared pending promise this replaces leaked one reaction per successful read, the exact pattern
// the corpus module removed in round 69.

export function createStopWaiters() {
  const waiters = new Set<(error: unknown) => void>()
  let stopped: { error: unknown } | undefined
  return {
    // race `read` against page stop. resolves/rejects with the read, or rejects with the stop
    // error — whichever settles first. NOTE stop does not abort the underlying request: the caller
    // must recheck liveness before acting on a late result
    race<T>(read: Promise<T>): Promise<T> {
      if (stopped) return Promise.reject(stopped.error)
      let reject!: (error: unknown) => void
      const cancelled = new Promise<never>((_, rej) => (reject = rej))
      waiters.add(reject)
      return Promise.race([read, cancelled]).finally(() => void waiters.delete(reject))
    },
    // drained exactly once; late reads then reject immediately rather than racing
    stop(error: unknown): undefined {
      if (stopped) return undefined
      stopped = { error }
      for (const reject of [...waiters]) reject(error)
      waiters.clear()
      return undefined
    },
    // observability for the retention pin: a healthy page holds zero waiters between reads
    waiting: () => waiters.size,
  }
}
export type StopWaiters = ReturnType<typeof createStopWaiters>

// ---- the owner hidden-set membership read ------------------------------------------------------
// What a document CURRENTLY is, shaped so ABSENCE is a real answer. It is the owner's hidden-set
// query, NOT a direct get: the read rule reads fields off `resource.data`, and a deleted document
// has no resource — so a direct get of a missing id is DENIED, which a caller cannot tell from a
// failure, and a documentId()-constrained query reproduces the denial (both pinned against the
// deployed rules in tests/e2e/rules.spec.ts). Absence from the set IS the answer, so a not-hidden
// verdict costs NO decrypt.

export type Membership =
  // the id is not in the owner's hidden set: deleted, unshared, or visible — all the same thing to
  // the hidden side. this is NOT a claim the document is gone from the world
  | { kind: 'not-hidden' }
  // it is hidden NOW: the CURRENT document, decrypted and classified
  | { kind: 'hidden'; snap: ListenerChange['doc']; item: any; wrapper: ParsedWrapper }

export async function readHiddenMembership(
  id: string,
  deps: {
    // ONE server-confirmed read of the owner's hidden set (user == uid && hidden == true)
    queryHiddenSet: () => Promise<{ id: string; data: () => any; [key: string]: any }[]>
    // liveness, rechecked AFTER the query and BEFORE decrypting: racing the wait does not abort
    // the request, and a late result must not prompt or do secret work after stop
    stopped: () => boolean
    decrypt: (data: any, id: string) => Promise<any>
  }
): Promise<Membership> {
  const rows = await deps.queryHiddenSet()
  if (deps.stopped()) throw new Error('hidden ingress stopped')
  const snap = rows.find(row => row.id == id)
  if (!snap) return { kind: 'not-hidden' }
  const item = await deps.decrypt(snap.data(), id)
  if (deps.stopped()) throw new Error('hidden ingress stopped')
  const c = classifyHiddenDocument(id, !!item.hidden, item.text)
  // FAIL CLOSED, twice over: an indeterminate classification is not absence, and a row in the
  // hidden set that classifies not-hidden is a server contradiction this delivery cannot resolve.
  // either way it must not heal an older same-cell block on evidence it does not have. the REASON
  // rides in the message — this error is the diagnostic (round 77)
  if (c.kind != 'hidden')
    throw new Error(
      `hidden document ${id} could not be classified: ${c.kind == 'indeterminate' ? c.reason : 'not hidden inside the hidden set'}`
    )
  return { kind: 'hidden', snap, item, wrapper: c.wrapper }
}

// ---- receipt ----------------------------------------------------------------------------------

export type PageMode = { fixed: boolean; readonly: boolean; anonymous: boolean }

// the STRUCTURAL change shape the boundary needs — deliberately not the full Firestore type, so
// the core logic imports no SDK surface and a test change is the same kind of value production
// hands over. `doc.data()` is the raw (possibly old) payload the change carried
export type ListenerChange = { type: string; doc: { id: string; data: () => any; [key: string]: any } }

// ONE delivery: the change, the record its receipt allocated, and the facts its application will
// consume — bound POSITIONALLY inside receiveChanges, so a receipt cannot be paired with a
// different change's document, envelope or record (round 77: three parallel arrays zipped by
// index in the component were exactly that hazard, and nothing could drive them)
export type Delivery = {
  change: ListenerChange
  record: ListenerRecord
  // the pending corpus producer's boundary, captured AT RECEIPT. looked up later, the producer may
  // have finished and an unrelated one become active
  boundary: Promise<void> | undefined
  // whether this delivery must establish its document's CURRENT state before acting (see
  // needsFinalStateEvidence). computed ONCE at receipt from that turn's inputs and carried, so
  // admission and the delivery-time read cannot disagree — not on the formula, not on the inputs
  needsEvidence: boolean
}

/**
 * The ONE receipt step for a snapshot callback's changes: decides admission per change, allocates
 * every record in the same order, and returns each change BOUND to its own record and facts.
 *
 * An AMBIGUOUS OWNER-FIXED REMOVAL is admitted on its own: its payload is the OLD visible document,
 * so `rawHidden` is false, and an ordinary visible-to-hidden transition has no wrapper, no
 * outstanding handle and no corpus membership either — blind, it would remove the visible row from
 * a stale payload and never take the read that installs the hidden record. A foreign or read-only
 * fixed page is deliberately NOT admitted this way: it neither owns nor can decrypt the sharer's
 * hidden corpus, and must never prompt a visitor for the owner's secret.
 */
export function receiveChanges(
  changes: ListenerChange[],
  deps: {
    mode: PageMode
    pendingBoundary: (id: string) => Promise<void> | undefined
    // whether the applied index depends on this id (a wrapper, or an adoption in flight)
    tracksDocument: (id: string) => boolean
    // whether the VISIBLE items currently hold the id (receipt-turn read; see sideUncertain)
    visibleNow: (id: string) => boolean
    hasOutstanding: (id: string) => boolean
    // whether an earlier BLIND (not-hidden) record for the id is still live in the allocator —
    // its body may install the visible side before this delivery's turn (see sideUncertain)
    hasLiveBlind: (id: string) => boolean
    // optional receipt-time hook for a non-hidden removal (reuses the single guarded doc.data() read)
    onVisibleRemoved?: (id: string) => void
    open: (id: string, cipher: string | undefined) => RecordHandle
    // the record allocator (createRecordAllocator), with the callback's own revocation
    allocate: (requests: AllocationRequest[], revoke: (reason: string) => void) => Batch
    revoke: (reason: string) => void
  }
): { batch: Batch; deliveries: Delivery[] } {
  const facts = changes.map(change => {
    const id = change.doc.id
    const removed = change.type == 'removed'
    // ONE observation of the payload: every receipt fact below derives from the same read.
    // every OTHER receipt observation is likewise captured ONCE, before this delivery's own
    // handle opens, and reused for BOTH evidence and admission — hadOutstanding read after
    // open() would count the current delivery as its own predecessor, and a second read of any
    // fact could disagree with the one admission used
    const data = change.doc.data()
    const rawHidden = !!data.hidden
    if (removed && !rawHidden) deps.onVisibleRemoved?.(id)
    const boundary = deps.pendingBoundary(id)
    const tracked = deps.tracksDocument(id)
    const visible = deps.visibleNow(id)
    const hadOutstanding = deps.hasOutstanding(id)
    // the scan matters only for a live raw-hidden non-removal, so ordinary visible traffic
    // skips the O(live) walk (review 110 §3); the fact is still captured before open()
    const hadLiveBlind = !removed && rawHidden && deps.hasLiveBlind(id)
    // the payload's side MAY HAVE MOVED by this delivery's reserved turn (the two-tab `_old`
    // root cause; see the vault issue): the held side already contradicts the payload; OR prior
    // same-id coordinator state remains OUTSTANDING — a queued nonterminal delivery that applies
    // first, or a retained terminal block whose applied side still matches the stale payload
    // (hasOutstanding covers both); OR an earlier live BLIND record's not-hidden body may install
    // the visible side before this raw-hidden delivery's lane turn (blind bodies are always
    // not-hidden, so only the raw-hidden half needs that arm); OR a pending corpus producer holds
    // a boundary this delivery will wait behind. only the final-state read at the boundary can
    // say what the document is NOW, so the delivery must establish evidence
    const sideUncertain =
      !removed && (!!boundary || hadOutstanding || (rawHidden ? visible || hadLiveBlind : tracked))
    const needsEvidence = needsFinalStateEvidence({ ...deps.mode, removed, sideUncertain })
    const admitted = rawHidden || needsEvidence || tracked || hadOutstanding || !!boundary
    // the raw cipher is captured BEFORE decrypt, so an echo waiter can learn its own echo failed
    // to decrypt rather than waiting forever. ONLY for a live raw-hidden delivery: firestore hands
    // a REMOVED change its old data, so forwarding that cipher would let a deletion satisfy the
    // exact echo waiter of the write it deleted
    const request: AllocationRequest = admitted
      ? { kind: 'admitted', id, handle: deps.open(id, !removed && rawHidden ? data.cipher : undefined) }
      : { kind: 'blind', id }
    return { change, request, boundary, needsEvidence }
  })
  const batch = deps.allocate(
    facts.map(f => f.request),
    deps.revoke
  )
  // allocate() preserves order, so record i belongs to change i — bound HERE, once, and never
  // re-zipped by a caller
  return {
    batch,
    deliveries: facts.map((f, i) => ({
      change: f.change,
      record: batch.records[i],
      boundary: f.boundary,
      needsEvidence: f.needsEvidence,
    })),
  }
}

/**
 * Hands one admitted delivery's application to its own record. The schedule call lives HERE so a
 * caller cannot schedule delivery A's application onto delivery B's record.
 */
export function scheduleDelivery(
  delivery: Delivery,
  prepared: { item: any; wrapper: ParsedWrapper | null },
  deps: AdmittedDeliveryDeps
): undefined {
  // narrowed HERE, not by the caller: a `Delivery & { record: AdmittedRecord }` parameter made
  // every caller reconstruct `{ ...delivery, record }`, which is the substitution hazard this
  // function exists to remove
  const record = delivery.record
  if (record.kind != 'admitted') throw new Error(`cannot schedule a ${record.kind} record`)
  record.schedule(() =>
    applyAdmittedDelivery(
      {
        change: delivery.change,
        item: prepared.item,
        wrapper: prepared.wrapper,
        boundary: delivery.boundary,
        needsEvidence: delivery.needsEvidence,
      },
      deps
    ).catch(e => {
      deps.onApplyError(e)
      throw e // REJECT: the coordinator records this delivery as blocked
    })
  )
  return undefined
}

// ---- the admitted delivery ---------------------------------------------------------------------

export type AdmittedDeliveryDeps = {
  stopped: () => boolean
  stopWaiters: StopWaiters
  // the owner hidden-set membership read for this delivery's id
  readMembership: () => Promise<Membership>
  // the applied index's current holder name for the id (round 66: read IN the reserved turn)
  nameForDocument: () => string | undefined
  // whether the HIDDEN index currently holds the id — re-types an evidence-backed transition for
  // the hidden reducers (added vs modified)
  hiddenIndexed: () => boolean
  // whether the VISIBLE items currently hold the id — normalizes the visible half so a redelivery
  // repairs an absent row and a partially installed one identically
  visiblePresent: () => boolean
  // the persistence controller's serialized application (names, then the synchronous body)
  applyRemote: (names: (string | undefined)[], body: () => undefined) => Promise<void>
  // fail-closed local intent: an admitted transition may not defer (see the design)
  hasLocalIntent: () => boolean
  // optional deferral for a pure visible-item query removal on an owner-fixed page once evidence
  // has confirmed the document is neither hidden nor tracked in the hidden index
  deferVisibleRemoval?: () => boolean
  // ---- the real reducers, injected ----
  // remove the visible representation of a document that is now hidden
  removeVisibleForHidden: (snap: unknown) => undefined
  // the UNIFIED remote-change reducer (production: applyRemoteChangeAndSupersede). it routes
  // INTERNALLY on the change type and the item's hidden flag — a hidden item takes the hidden
  // reducers, including hidden removal on a removed change. it does NOT remove a visible row for a
  // hidden item, which is why the hidden branch above sweeps the visible side first; the old name
  // `applyVisible` invited exactly that wrong assumption (round 77)
  applyUnified: (change: { type: string; doc: unknown }, snap: unknown, item: any) => undefined
  // remove the hidden record, reporting the dropped name if one was indexed
  removeHiddenRecord: () => { droppedName: string | undefined }
  // downstream notification for a dropped hidden name
  hiddenChanged: (name: string, changeType: string) => undefined
  // hidden validity may have changed: schedule the authoritative recomputation
  markCleanupPending: () => undefined
  // diagnostics: the evidence read failed (blocks the handle before the application's own arm)
  onEvidenceError: (error: unknown) => undefined
  // diagnostics: the application failed (the handle is still blocked by the rethrow). production
  // logs the document id here, and a browser row waits on that exact line — round 77's rewiring
  // dropped it and the delivery blocked silently
  onApplyError: (error: unknown) => undefined
}

/**
 * Runs one admitted delivery's application, inside its record's reserved turn.
 *
 * Order: the captured corpus boundary, then liveness, then — for a delivery whose receipt marked
 * it `needsEvidence` (an ambiguous owner-fixed removal, or an owner-page non-removal whose side
 * may have moved; see needsFinalStateEvidence) — the final-state read, BEFORE the name chains,
 * because the answer determines the affected NAMES as much as the effects (a stale hidden payload
 * serializes only `nameForDocument()`, never additionally its own target name), then `applyRemote`
 * with the routed synchronous body. A rejection anywhere blocks the handle: a delivery that
 * established or applied nothing must not publish `applied` and heal older same-cell blocks with
 * it.
 */
export async function applyAdmittedDelivery(
  delivery: {
    change: ListenerChange
    // the payload as delivered (decrypted; a removal fabricates `{ hidden, text: '' }`)
    item: any
    // the payload's parsed wrapper for a live hidden change, if any
    wrapper: ParsedWrapper | null
    boundary: Promise<void> | undefined
    needsEvidence: boolean
  },
  deps: AdmittedDeliveryDeps
): Promise<void> {
  if (delivery.boundary) await delivery.boundary
  if (deps.stopped()) throw new Error('hidden ingress stopped')

  // FINAL-STATE EVIDENCE — for an ambiguous owner-fixed removal OR an owner-page sideUncertain
  // non-removal (see needsFinalStateEvidence). the SAME envelope bit forced this record to be
  // allocated admitted, so a blind record can never reach this line
  let saved = delivery.item
  let target = delivery.wrapper
  let gone = delivery.change.type == 'removed'
  let applyChange = delivery.change
  let applySnap: unknown = delivery.change.doc
  // the payload is the STALE OLD SIDE of a committed hidden-to-visible transition (a hidden
  // payload whose document is not-hidden NOW): its content must not be applied ANYWHERE — not as
  // a wrapper install, not as a visible row (see the vault issue "MindPage Stale Hidden
  // Redelivery Reverses a Visible Transition")
  let staleHiddenSide = false
  if (delivery.needsEvidence) {
    const membership = await deps.stopWaiters.race(deps.readMembership()).catch(e => {
      deps.onEvidenceError(e)
      throw e
    })
    if (deps.stopped()) throw new Error('hidden ingress stopped')
    if (membership.kind == 'hidden') {
      // the payload described the OLD side of a visible-to-hidden transition: apply the CURRENT
      // document, re-typed from current presence so the ordinary reducers install it
      saved = membership.item
      target = membership.wrapper
      gone = false
      applySnap = membership.snap
      applyChange = { ...delivery.change, type: deps.hiddenIndexed() ? 'modified' : 'added', doc: membership.snap }
    } else if (saved?.hidden && !gone) {
      // membership not-hidden under a live HIDDEN payload: the stale old side (above). NOTE
      // `not-hidden` conflates visible, deleted and unshared — it proves ONLY that the delivered
      // hidden content must not be applied; the only action backed by evidence is dropping a
      // hidden record the index may still hold, and any visible representation is left to its
      // OWN listener delivery
      staleHiddenSide = true
    }
    // not-hidden + removal: the removal stands, and the hidden-side removal below is backed by
    // evidence
  }

  // TWO predicates, deliberately distinct (round 77): the NAME selection cares whether the
  // document is hidden NOW (a removal's target name comes from the applied index alone, since the
  // record is leaving), while the BODY routes on the payload/evidence's own hidden flag — a
  // raw-hidden REMOVAL still carries hidden data and must take the hidden branch, whose unified
  // reducer performs the hidden removal, WITH the visible sweep first. collapsing them routed
  // hidden deletions down the nonhidden body, whose unified-reducer call saw a hidden item, took
  // its hidden branch, and never touched the stale visible row
  const currentHidden = !!saved?.hidden && !gone && !staleHiddenSide
  // IN-TURN: the affected name chains are read here, from the index as it stands in this
  // delivery's reserved turn. a rename must join the in-flight write on its OLD name. the STALE
  // branch serializes only the held record it may drop — it never applies its payload's target,
  // so joining that name's chain would be needless waiting
  const names = currentHidden ? [deps.nameForDocument(), target?.name] : [deps.nameForDocument()]
  return deps.applyRemote(names, () => {
    // STOP REJECTS rather than returning: a running handle cannot be blocked, and returning
    // successfully would publish `applied` for a delivery that mutated nothing
    if (deps.stopped()) throw new Error('hidden ingress stopped')
    // the STALE discard runs BEFORE the local-intent guard (review 108 §2.5): server evidence
    // has already proved the hidden payload stale, and this branch applies no visible content —
    // deferring it behind an in-flight visible edit would turn a harmless replay into a retained
    // ingress block holding the writer gate until another delivery or reload
    if (staleHiddenSide) {
      // drop a hidden record the index may still hold for this id (with its downstream
      // notification, exactly like the transition's own drop); NOTHING else — the stale payload's
      // wrapper is not installed, and any visible representation is left to its OWN listener
      // delivery (membership 'not-hidden' does not distinguish visible from deleted/unshared)
      const { droppedName } = deps.removeHiddenRecord()
      if (droppedName) {
        deps.hiddenChanged(droppedName, applyChange.type)
        deps.markCleanupPending()
      }
      return undefined
    }
    // pure visible-item removal (evidence proved not-hidden and hidden index does not track id):
    // defer to ordinary reconciliation when local intent or an active fixed-page editor owns it
    if (!saved?.hidden && gone && !deps.hiddenIndexed() && deps.deferVisibleRemoval?.()) {
      return undefined
    }
    // LOCAL INTENT, fail-closed: ordinary reconciliation owns no coordinator handle and cannot
    // heal this delivery, so deferring would strand it and clearing a deferral would lose the
    // local change. recovery is a reload or an independently later delivery
    if (deps.hasLocalIntent()) throw new Error('local intent held')
    if (saved?.hidden) {
      // a HIDDEN payload/evidence: a visible-to-hidden transition, or a hidden document's own
      // removal. BOTH halves in this turn — the visible sweep, then the unified reducer, which
      // routes internally on the change type and the item's hidden flag (installing on
      // added/modified, removing the hidden representation on removed)
      deps.removeVisibleForHidden(applySnap)
      deps.applyUnified(applyChange, applySnap, saved)
      deps.markCleanupPending()
      return undefined
    }
    // a NOT-HIDDEN payload/evidence: hidden -> visible, a visible removal, or a redelivery for an
    // id the hidden index still depends on. the old side uses the real reducer and its downstream
    // notification — and it is always backed by evidence now: an ambiguous payload was replaced by
    // the fresh read above
    const { droppedName } = deps.removeHiddenRecord()
    if (droppedName) {
      deps.hiddenChanged(droppedName, applyChange.type)
      deps.markCleanupPending()
    }
    if (gone) return deps.applyUnified(applyChange, applySnap, saved)
    // NORMALIZE the visible half from CURRENT presence, so a redelivery repairs an absent row and
    // a partially installed one identically
    const type = deps.visiblePresent() ? 'modified' : 'added'
    const visible = applyChange.type == type ? applyChange : { ...applyChange, type, doc: applySnap }
    return deps.applyUnified(visible, applySnap, saved)
  })
}
