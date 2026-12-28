// per-name persistence controller for hidden items (stage 1b of the index.svelte split;
// matrix-tested in tests/unit/hidden_persistence.spec.ts).
//
// what it does: serializes the BUILDING of writes for a name (encryption can prompt), issues them
// to firestore's queue without waiting for acknowledgement, and settles the index transitions in
// hidden.ts so the name invariant holds.
//
// what it does NOT do: order writers, identify its own echoes, or drop work that was overtaken. a
// queued save carries the latest INTENT for a name and resolves that name's current holder when it
// runs. there is no revision protocol, no write-identity tracking, and no deletion — emptying a
// store is an ordinary save of `{}`.
// NOTE a failed application is retained as a BLOCK on the coordinator's cell for that document
// and heals only when a strictly higher delivery for the same cell reaches a terminal outcome (see
// src/hidden_ingress.ts). The old per-id receipt slot, where overlapping deliveries for one
// document could erase one another, is gone.
//
// NOTE: saving state is owned BY NAME (`isSaving`), true from the moment save() accepts an intent
// until that generation's write reaches the SDK's queue — not until the server acknowledges. item
// code observes it through _Item.saving_global_store, so that meaning is part of the window
// contract, with one exception: a QUEUED generation reads as not saving while the gate is
// blocked, since it cannot be written until a later delivery heals it. a generation already
// BUILDING stays saving even if the gate blocks mid-build — it goes false when the attempt
// observes the block and requeues. it was previously mirrored on the WRAPPER, which could
// not survive that wrapper being
// replaced, renamed or removed while the writer was parked on the gate (round 60): the intent,
// the wake and the blocked report already belong to the name, and so does this.

import type { ClassifiedRow, Marker } from './hidden_confirm.js'
import { planTargetSlice } from './hidden_confirm.js'
import {
  compareIds,
  isQuarantined,
  finalizeAdoption,
  finalizeCreate,
  removeHidden,
  type HiddenIndex,
  type HiddenWrapper,
} from './hidden.js'

export type HiddenDocData = { hidden: true; time: number; attr: null; text: string }

// the confirmation commit's synchronous result. a top-level `undefined` callback cannot report
// inconclusive or a marker dependency without an output cell or a sentinel throw — and a throw is
// specified to stop ingress
export type CommitResult = { kind: 'inconclusive' } | { kind: 'present' } | { kind: 'committed'; requiredMarker?: Marker }

export type HiddenPersistenceDeps = {
  index: () => HiddenIndex
  // encrypts a document payload off the session secret, which `acquireSecret` has already
  // obtained: this must NOT prompt (see encryptItem in index.svelte)
  encryptState: (state: HiddenDocData) => Promise<Record<string, any>>
  // acquires the session secret if it is not already held, PROMPTING if necessary, and
  // SINGLE-FLIGHTING that acquisition (see encrypt/getSecretPhrase in index.svelte): two name
  // chains reaching this together must join one prompt, not raise two. separating it from
  // encryptState means the payload is resolved and encrypted against a target chosen AFTER any
  // prompt, rather than one chosen before it and invalidated by what the prompt registered.
  // required: a harness with no prompt supplies a no-op, but no adapter may leave it out — the
  // stable target loop below depends on encryption never prompting
  acquireSecret: () => Promise<void>
  // invoked SYNCHRONOUSLY with the payload immediately before createDoc/updateDoc is called —
  // the v1 writer's identity-to-publication fence (stage 3, review 92 §2): a payload encrypted
  // under keys the session no longer holds must throw HERE, before the SDK's durable mutation
  // queue accepts it. optional: v0-only adapters and harnesses may omit it
  beforeWrite?: (data: Record<string, any>) => undefined
  // top-level keys of a name's state that ANOTHER writer owns (the vault bridge's `_agent` in
  // a `global_store_<id>`: design mind_task_agents 3.4). the owner saves full snapshots from its
  // in-memory copy, which can be behind a delivery that was applied to the index while a save
  // was owed (deliveries do not touch the owner then) or that landed after the copy was taken:
  // a save must carry the LATEST APPLIED value of these keys, never the owner's copy, or it
  // rolls the other writer back and the two ping-pong until the copies agree. optional: no keys
  foreignKeys?: (name: string) => string[]
  // an ordinary firestore update. it reaches the SDK's durable, ordered mutation queue as soon
  // as it is called; the promise resolves only when the server acknowledges, which offline can
  // be much later (or never, until reconnect) — so the controller must not wait on it to decide
  // anything, and callers must not treat resolution as "saved"
  updateDoc: (id: string, data: Record<string, any>) => Promise<void>
  // creates the document AT the given id, allocated by the caller (newDocId)
  createDoc: (id: string, data: Record<string, any>) => Promise<void>
  newDocId: () => string
  // server re-confirmation of the hidden index before an unconfirmed create (registration may
  // adopt the pending wrapper); resolves immediately when the index is authoritative, rejects
  // to FAIL the create (a partial index must never lead to a duplicate document)
  // ONE fresh complete hidden server read for `name`, through the serialized corpus seam. the
  // ADAPTER fetches, decrypts and purely classifies; the CONTROLLER commits through the callback
  // below, synchronously, inside that same corpus turn. an adapter-only commit reproduces the a/m
  // schedule: create `m` issued and unacknowledged, stale lower `a` canonical, an answer
  // containing neither, adapter slice-replacement removing BOTH, and re-resolution creating a
  // second id instead of updating `m` behind its own create.
  // resolves 'inconclusive' when a gate check refused with ZERO mutation; rejects to fail the
  // attempt (a server read proves query completeness, not a usable name index)
  confirmTarget: (
    name: string,
    hooks: {
      // captured AFTER the corpus predecessor and immediately BEFORE the query: the create's
      // settlement can clear the marker while the answer is in flight, and a plan built from a
      // later lookup would see nothing, synthesize absence, and remove a record that exists
      captureReadMarker: () => Marker | undefined
      // REQUIRED SYNCHRONOUS: the corpus tail serializes corpus operations, not independent
      // writers, so an await between two index mutations exposes a transient prefix with neither
      // the gate nor a frontier predicting the remainder
      commit: (answer: Map<string, ClassifiedRow>, readMarker: Marker | undefined) => CommitResult
    }
  ) => Promise<CommitResult>
  // the ADAPTER-owned synchronous registration for one fresh target row: it runs the
  // visible-to-hidden discriminator prelude and then calls registerHidden EXACTLY ONCE, whose
  // first eligible registration performs the single rebase/adoption/publication. NOTIFICATION-FREE:
  // confirmation runs for an OWED name, so the live remote-change notification would suppress on
  // owes() anyway, and a live delivery keeps its own
  registerTargetRow: (
    wrapper: HiddenWrapper,
    mergeAdopted: (pending: HiddenWrapper, found: HiddenWrapper) => undefined
  ) => undefined
  // reads the normalized owner state last accepted or published for `name`, or undefined when
  // untracked: `save()` derives its 3-way deletion base (`mergeBase`) and non-JSON rollback
  // baseline from what the owner actually saw rather than from a stale or post-delivery index.
  // optional: harnesses without owner-baseline tracking fall back to the applied index
  knownOwner?: (name: string) => unknown
  // records the owner state accepted by `save()` (before any build runs) and brings owner in step
  // on writable saves when foreign keys or JSON normalization differ from live memory. optional
  noteOwner?: (name: string, state: unknown, readOnly?: boolean, normalized?: boolean) => void
  // the released two-way merge for pairs with a list (or other non-plain object) on either side:
  // passed from the route (`_.defaultsDeep`) so this module never imports lodash statically
  fillDefaults: (target: any, found: any) => void
  // THE COORDINATOR'S GLOBAL GATE: 'writable' means no delivery is open, ready or running
  // anywhere and no unhealed block is retained. every refuse-and-requeue decision reads this —
  // never a per-name predicate (see the design's v1 gate)
  gate: () => 'blocked' | 'pending' | 'writable'
  // the coordinator's per-id receipt frontier: advanced by every delivery opened for that
  // document, zero for an id with no cell. reading it must never allocate a cell
  receiptFrontier: (id: string) => number
  // THE WAKES, level-triggered and cancellable (see the coordinator's waits). `whenActionable`
  // resolves on writable OR blocked — a writer's blocked behaviour cannot run off a
  // writable-only promise — and `whenWritable` only on writable, which is what a blocked writer
  // waits on for healing. both replace the timer requeue: a retained block used to hot-poll
  // forever, and every pending state cost a chain turn and a secret acquisition
  whenActionable: () => { promise: Promise<'blocked' | 'writable'>; cancel(): void }
  whenWritable: () => { promise: Promise<void>; cancel(): void }
  // publishes an EXACT state to whatever owns a name (the owner item's in-memory global_store),
  // as a clone, never an alias. the owner saves fresh full-state snapshots, so a merge it never
  // sees is erased on its next save — this is how it sees one. `force` is true on a pre-acceptance
  // rejection rollback, where the owner holds a rejected value even though `state` equals the last
  // known good owner state. `undefined`, not `void`: publication is synchronous inside the commit
  // turn, and an async implementation must not type-check
  syncOwner: (name: string, state: any, force?: boolean) => undefined
  // synchronizes whatever owns a name's state (the owner item's in-memory global_store) with the
  // record that now holds it. called once when a generation SETTLES, ON THE NAME'S CHAIN: while a
  // name owes a change, deliveries deliberately do not touch the owner (they would roll it back
  // into a handler that saves), so something has to put it back in step when the change lands.
  // required: correctness depends on it, and an optional critical hook lets an adapter silently
  // reopen the invariant
  reconcileOwner: (name: string) => void
  // reports a save failure to something the user can see. TWO shapes now reach it (round 38): a
  // TERMINAL write failure (a settled permission/validation error, not an offline retry), where
  // the record stays retryable; and a PRE-ACCEPTANCE validation rejection from save() — non-JSON
  // state — where the rejected save created no owed record and save() returned false. `error` is
  // an arbitrary thrown JavaScript value: the adapter must format it guardedly (template
  // interpolation of a Symbol throws, as does hostile coercion — String(Symbol) itself is fine)
  notifyFailure: (name: string, error: unknown) => void
  // whether the latest hidden application for this document SUCCEEDED. the write barrier is
  // settle-only by design (an unrelated listener failure must never turn a committed firestore
  // write into a failed one), but that also swallowed the outcome of THIS write's own echo: on a
  // failed application the controller took its success path and reconciled the owner from an index
  // that may still hold the pre-write state, rolling the owner back with no later echo guaranteed
  // ARMS AN EXACT ECHO WAITER for the ciphertext about to be written, against the coordinator's
  // per-id receipt frontier at this instant — so an OLDER already-open matching cipher cannot
  // satisfy it. its continuation records the delivery's terminal outcome; cancel() disposes it.
  // this replaces a per-id "did the last application succeed" flag, which was wrong twice over: a
  // later unrelated application for the same id overwrote the answer, and an id never applied
  // read as SUCCESS — so an echo that never arrived reconciled the owner from an index that never
  // took the write
  armEcho: (id: string, cipher: string) => { promise: Promise<'applied' | 'blocked'>; cancel(): void }
  // revokes hidden-index authority (see reserveHiddenAuthority in index.svelte): called when a
  // write proves the index stale (e.g. its target document no longer exists server-side)
  invalidateAuthority: (reason: string) => void
  newTempId: () => string
  readonly: () => boolean
  // FIXED PAGES confirm before an UPDATE as well as before a create: only there can a stale
  // lower-id holder win re-resolution against a server that no longer has it. an ordinary page's
  // full-account listener already keeps the index current, so confirming every update would buy
  // nothing for a complete server read per write.
  // A BOOLEAN, not a callback: this is fixed for the page's lifetime, and a getter invited a
  // reader to wonder when it could change
  confirmsUpdates: boolean
  // optional sync-bar observer for non-focus app-state outcomes: `'started'` when a save/retry
  // enters the queue, `'changed'` when an active save parks or cancels, `'settled'` when the last
  // owed app-state record clears, and `'failed'` on terminal failure, stand-down, or retry exhaustion
  onSyncState?: (event: 'started' | 'changed' | 'settled' | 'failed' | 'apply-failed') => void
}

// JSON-NORMALIZING deep clone, in the payload's STRUCTURAL POSITION: the state is persisted as
// JSON under the `item` key (payload -> encryptState -> JSON), and JSON.stringify passes the key
// to toJSON — so a legal key-sensitive toJSON must see 'item' here exactly as it will at write
// time, and serializing at the root froze the wrong representation (round 37). wrapping also maps
// a top-level undefined or function to the omitted-item representation instead of retaining the
// mutable reference the root fallback leaked. a nested Date freezes to its serialized string, and
// a legal own `__proto__` key survives as a data property (JSON.parse never invokes the setter).
// throws on state JSON cannot serialize (BigInt, a throwing toJSON) — save() normalizes FIRST and
// routes that through notifyFailure before anything is mutated
export function normalizeStoreState<T>(value: T): T {
  return JSON.parse(JSON.stringify({ item: value })).item
}

const cloneState = normalizeStoreState

const own = (obj: Record<string, any>, key: string) => Object.prototype.hasOwnProperty.call(obj, key)

export const isPlainObject = (v: unknown): v is Record<string, any> => {
  if (!v || typeof v != 'object' || Array.isArray(v)) return false
  const proto = Object.getPrototypeOf(v)
  return proto === Object.prototype || proto === null
}

function setOwn(obj: Record<string, any>, key: string, value: any) {
  if (key === '__proto__')
    Object.defineProperty(obj, key, { value, writable: true, enumerable: true, configurable: true })
  else obj[key] = value
}

function safeClone<T>(value: T): T | undefined {
  if (value === undefined) return undefined
  try {
    return cloneState(value)
  } catch {
    return undefined
  }
}

// 3-way adoption merge over the keys of plain objects; a pair with a list on either side is merged
// by the released function (`fillDefaults`), by position, with no base.
// - for plain objects on both sides, keys present in both recurse three ways with `base[k]`
// - for any other pair of JS objects (a list on at least one side), delegate to `fillDefaults`
// - a scalar or null on either side leaves `target[k]` as it is
// - a key of `found` absent from `target` is copied ONLY when `base` lacked it too: a key present
//   in `base` was explicitly deleted locally and stays deleted
export function mergeUnseen(
  target: any,
  found: any,
  base: any,
  fillDefaults: (target: any, found: any) => void
): undefined {
  if (!isPlainObject(target) || !isPlainObject(found)) return undefined
  const baseObj = isPlainObject(base) ? base : undefined
  for (const k of Object.keys(found)) {
    const fVal = found[k]
    if (fVal === undefined) continue
    if (own(target, k)) {
      const tVal = target[k]
      if (isPlainObject(tVal) && isPlainObject(fVal)) {
        mergeUnseen(tVal, fVal, baseObj && own(baseObj, k) ? baseObj[k] : undefined, fillDefaults)
      } else if (tVal && typeof tVal == 'object' && fVal && typeof fVal == 'object') {
        fillDefaults(tVal, fVal)
      }
      continue
    }
    if (baseObj && own(baseObj, k)) continue // explicitly deleted against known base
    setOwn(target, k, cloneState(fVal))
  }
  return undefined
}

// accumulates the union of known keys across superseding saves still awaiting issue, so a field
// deleted by save 1 stays remembered as deleted after save 2 supersedes it (and a field added by
// save 1 then deleted by save 2 is also remembered). both inputs are immutable snapshots that are
// only read by mergeUnseen, so build one fresh shallow object per merged level and share every
// unmodified subtree (0 JSON round-trips). when one side holds a plain object and the other a
// non-plain value at key `k`, keep the plain object so both removal of `k` and keys inside it match
export function unionMergeBase(a: any, b: any): any {
  if (a === b) return a
  if (!isPlainObject(a)) return isPlainObject(b) ? b : a !== undefined ? a : b
  if (!isPlainObject(b)) return a
  const out: Record<string, any> = {}
  for (const k of Object.keys(a)) setOwn(out, k, a[k])
  for (const k of Object.keys(b)) {
    if (!own(out, k)) setOwn(out, k, b[k])
    else if (isPlainObject(out[k]) && isPlainObject(b[k])) setOwn(out, k, unionMergeBase(out[k], b[k]))
    else if (isPlainObject(b[k])) setOwn(out, k, b[k])
  }
  return out
}

// a document snapshot of the wrapper's current state (name + item only)
const payload = (wrapper: HiddenWrapper): HiddenDocData => ({
  hidden: true,
  time: Date.now(),
  attr: null,
  text: JSON.stringify({ name: wrapper.name, item: wrapper.item }),
})

const isNotFound = (e: any) => e?.code == 'not-found' || /NOT_FOUND/i.test(String(e?.message ?? e))

// a phrase prompt the user dismissed: an expected outcome, not a failure to report back to them.
// matched EXACTLY, never by a /cancel/i substring — that swallowed unrelated real errors whose
// message merely contains the word ("operation cancelled by server"), recreating the invisible
// owes() state the failure hook exists to end
const CANCELLED_PHRASE = 'secret phrase cancelled' // the message the production prompt rejects with
const isCancellation = (e: any) => e?.cancelled === true || String(e?.message ?? e) == CANCELLED_PHRASE

// strict Firestore error-code match (matching page_lifecycle.ts): never a /unavailable/i message
// regex, which would match KDF/key-unavailable plain Errors (kdf_writer.ts, index.svelte)
const isUnavailable = (e: any) => e?.code === 'unavailable'

// bounded automatic reconnect retries per change (reset on a new save(), never on a retry)
const MAX_AUTO_RETRIES = 3

// guarded error identity for consecutive suppression on the same change: remembers only the
// preceding failure key, so `unavailable -> permission-denied -> unavailable` alerts three times
function failureKey(e: unknown): string {
  try {
    const code = (e as any)?.code
    if (typeof code == 'string' && code) return `code:${code}`
    return `msg:${String((e as any)?.message ?? e)}`
  } catch {
    return 'unknown'
  }
}

// the ownership rule for FOREIGN keys (see HiddenPersistenceDeps.foreignKeys): `target` takes
// each key from `source` (a clone), or drops it when `source` lacks it. returns whether `target`
// changed. shared by every place a local snapshot meets an applied or found state: save
// acceptance, the per-attempt payload build, adoption, and the owner's owed-delivery copy
export function overlayForeignKeys(target: any, source: any, keys: string[]): boolean {
  let changed = false
  for (const key of keys) {
    if (source && typeof source == 'object' && key in source) {
      const value = source[key]
      if (!(key in target) || JSON.stringify(target[key]) !== JSON.stringify(value)) {
        target[key] = value === undefined ? undefined : JSON.parse(JSON.stringify(value))
        changed = true
      }
    } else if (key in target) {
      delete target[key]
      changed = true
    }
  }
  return changed
}

export function createHiddenPersistence(deps: HiddenPersistenceDeps) {
  const chains = new Map<string, Promise<unknown>>() // per-name serialization

  // ONE record per name describing the whole operation, not just its build window. it replaces
  // three parallel pieces of state (a queued-wrapper map, an unpruned intent map and a
  // recovering-id set) and the wrapper-identity conditions that went with them:
  // - `generation` advances on every save. EVERY step that acts on the world — issuing a write,
  //   finalizing an index transition, settling, recovering — compares its captured generation
  //   first, so stale work cannot resurrect an older state over a newer one
  // - `phase` distinguishes work that is queued, being built, issued (waiting on the server) and
  //   idle after a failure. an idle record is retryable: a later save schedules it, where before
  //   it looked like "a task is already queued" and the work sat forever
  // - the record survives issuance, so `owes()` still classifies the echoes of that write
  type Phase = 'queued' | 'building' | 'issued' | 'failed'
  // localIntent is ONE DEEP CLONE of what the caller saved, per generation, and is never mutated
  // by adoption: every merge rebases from a fresh clone of it (see mergeAdopted). the pending
  // wrapper's `item` is the mutable DERIVED projection built over it; the owner's global_store is
  // a published clone of that projection — three distinct identities (round 35)
  // reportedStop: the terminal stop is reported ONCE PER GENERATION — a genuinely superseding
  // save creates a new generation and may report its own immediate stopped outcome, while old
  // continuations may not report again
  // reportedBlocked: a blocked GENERATION notifies exactly once (design: "notify EXACTLY ONCE").
  // not per block episode — an intervening writable can let the loop reach the report again for
  // the same generation, and a NEW generation inheriting a parked wake would otherwise never be
  // reported at all
  // cancelEcho: the exact-echo waiter this name's CURRENT generation armed, if it is still
  // outstanding. an armed waiter is a retained resolver plus the controller state its reactions
  // captured, and on a FIXED page the echo may never enter the live shared query at all — so
  // whoever ends that generation (supersession, stop, or any terminal/stale settlement) must
  // dispose it, or a superseded write holds both for the page's lifetime
  type Owed = {
    generation: number
    localIntent: any
    // normalized key-structure the owner knew before this owed chain's edits (accumulated across
    // superseding saves via unionMergeBase); drives 3-way mergeUnseen so explicit deletions stay
    // deleted while genuinely unseen remote keys are still adopted
    mergeBase?: any
    phase: Phase
    reportedStop?: boolean
    reportedBlocked?: boolean
    cancelEcho?: () => void
    retryOnReconnect?: boolean
    autoRetry?: boolean
    autoRetries?: number
    reportedFailureKey?: string
    cancelled?: boolean
  }
  const owed = new Map<string, Owed>()
  // THE OWN-UNACKNOWLEDGED-CREATE MARKERS, PER NAME. the writer retains the exact id it issued a
  // create for until that SDK promise settles, INDEPENDENTLY of any later owed generation. it is
  // an exact-target confirmation EXEMPTION that never overrides name selection, and it is
  // WRAPPER-EXACT: registerHidden replaces the indexed object on a fresh same-id observation, and
  // a same-id rename does too, so an id-only exemption would mistake either for this create.
  // ONE SLOT WAS WRONG: write construction serializes per NAME, not globally, so two names can
  // hold unacknowledged creates at once — B's marker replaced A's, a later fixed-page save for A
  // no longer bypassed or preserved it, and a complete read that legitimately omits unacknowledged
  // A removed its wrapper and let the retry allocate a duplicate. serializing creates until
  // acknowledgement would instead break offline durability
  const markers = new Map<string, Marker>()
  let markerSeq = 0

  // sticky for the controller's lifetime; every await-crossing continuation rechecks it
  let stopped = false
  // one message for both stop paths — the terminal transition and a save that arrives after it
  const stoppedError = () => new Error('hidden ingress stopped: reload to recover')
  let generationSeq = 0

  // adopts `found` under `pending`: REBASES the projection from a clone of the immutable local
  // intent when this name owes one, merges the found state underneath, and publishes the exact
  // result to the owner. rebasing here — at selection time, not at the next write attempt — is
  // what makes an invalidate-then-readopt discard the stale merge: mergeUnseen never overwrites a
  // filled-in key, so merging into an old projection would keep the replaced document's values
  function mergeAdopted(pending: HiddenWrapper, found: HiddenWrapper): undefined {
    const op = owed.get(pending.name)
    if (op) pending.item = cloneState(op.localIntent)
    mergeUnseen(pending.item, found.item, op?.mergeBase, deps.fillDefaults)
    // the found document's FOREIGN keys win (mergeUnseen only fills unseen non-foreign keys)
    overlayForeignKeys(pending.item, found.item, deps.foreignKeys?.(pending.name) ?? [])
    deps.syncOwner(pending.name, cloneState(pending.item)) // a CLONE: no adapter may alias the projection
    return undefined
  }

  // true while `generation` is still the record the name owes
  const currentOwed = (name: string, generation: number) =>
    owed.get(name)?.generation == generation ? owed.get(name) : undefined

  // enqueue work for the name. the rejection arm of `.then(task, task)` is LOAD-BEARING: since
  // applyRemote publishes its raw operation result, a predecessor on this chain can be a REJECTED
  // remote Apply — and an acknowledgement settlement really can queue behind one. persistOwed
  // still handles its own errors; this is about the predecessor, not the task.
  // saving state is NOT mirrored here: it is DERIVED per name (see isSaving), because a wrapper
  // can be replaced, renamed or removed while its write is still owed
  function enqueue(name: string, task: () => Promise<void>) {
    const next = (chains.get(name) ?? Promise.resolve()).then(task, task)
    chains.set(name, next)
    next
      .catch(() => {}) // failures settle inside tasks; the chain itself must never be unhandled
      .then(() => {
        if (chains.get(name) === next) chains.delete(name)
      })
    return next
  }

  // the name's records, read from the APPLIED INDEX ALONE. there is no receipt overlay any more:
  // the coordinator's global gate is what makes this safe — a delivery that has been received but
  // not applied keeps the gate non-writable, so no writer resolution can reach an issue while the
  // index is behind. the overlay predated the gate and duplicated the same fact worse: one
  // replaceable slot per document id stood for every delivery received, the latest decoded state
  // and the application lifecycle at once
  function effectiveRecords(name: string): HiddenWrapper[] {
    const index = deps.index()
    const records: HiddenWrapper[] = []
    for (const w of index.byId.values()) if (w.name == name && !isQuarantined(index, w.id)) records.push(w)
    return records
  }

  // the record that holds the name right now: the eligible minimum id, or a create in flight
  function canonicalHolder(name: string): HiddenWrapper | undefined {
    let best: HiddenWrapper | undefined
    for (const w of effectiveRecords(name)) {
      if (w.pending_create || w.adopt_id) return w // a create for this name owns it
      if (!best || compareIds(w.id, best.id) < 0) best = w
    }
    return best
  }

  // THE COORDINATOR'S GLOBAL GATE (see the ingress coordinator design): any open, ready or
  // running delivery anywhere makes writers `pending`; any unhealed block makes them `blocked`.
  // v1 is deliberately GLOBAL rather than per-name — an aborted ready slot never starts mutating
  // state, so it can never capture the receipt-order old name a per-name block would have to
  // retain, and briefly stalling unrelated names is cheaper than a second reservation protocol
  const gateWritable = () => deps.gate() == 'writable'

  // ONE question at every refuse-and-requeue site: is the gate writable? the two aliases this
  // replaces were left from the per-id receipt map and were both `!gateWritable()` — one ignoring
  // the id it took. a fresh create could never rule out that an undecoded delivery is a same-name
  // record, and an update could never rule out that one changes its target, so there is nothing
  // per-id to ask

  // THE NAME-OWNED WAKE: at most one live subscription per name, REUSED across supersession —
  // `Owed` already represents the latest intent for the name, so a parked waiter serves whatever
  // the name owes when it fires. only stop cancels one. reporting is separately GENERATION-scoped
  // (see reportBlocked and Owed.reportedBlocked): the physical wait and the user-visible outcome
  // have different owners, and conflating them is what made supersession drop work entirely
  const wakes = new Map<string, { cancel(): void }>()
  function cancelWake(name: string) {
    wakes.get(name)?.cancel()
    wakes.delete(name)
  }
  // waits for a WRITABLE gate before any secret acquisition, target resolution, wrapper creation,
  // owner publication or encryption — the design's "wait until gate() is writable" step. returns
  // false when this generation no longer owns the name (superseded, stopped, or blocked).
  // `blocked` is a real outcome, not a retry: it is delivered by whenActionable precisely so the
  // writer can report it once and then wait for HEALING on whenWritable, rather than hot-polling
  // a state only a later successful delivery can clear
  async function awaitWritable(name: string): Promise<boolean> {
    for (;;) {
      // NAME-SCOPED, not generation-scoped: the intent belongs to the name, so a save that
      // supersedes while this is parked is served by this same wake — persistOwed re-reads the
      // current generation when it runs. scoping it to a generation meant a supersession had to
      // cancel and re-arm, and the "already queued" shortcut then dropped the work entirely
      if (stopped || !owed.has(name)) return false
      const g = deps.gate()
      if (g == 'writable') return true
      cancelWake(name)
      // blocked waits ONLY for writable: whenActionable would resolve immediately on the same
      // blocked level and spin. pending waits on whenActionable so a block that appears while
      // waiting is reported rather than silently waited through
      const sub: { promise: Promise<unknown>; cancel(): void } =
        g == 'blocked' ? deps.whenWritable() : deps.whenActionable()
      // no cancellation race any more: it existed ONLY so a cancelled park could reach its finally
      // and settle the wrapper placeholder. isSaving() is derived, so a cancelled schedule has
      // nothing to clean up and simply never resumes — which is the right outcome for a page whose
      // writer is permanently stopped. the coordinator's cancel() keeps its own contract
      wakes.set(name, sub)
      if (g == 'blocked') reportBlocked(name)
      await sub.promise
      if (wakes.get(name) === sub) wakes.delete(name)
      // LOOP rather than trust the level: the wake resolved for the gate at that instant, and a
      // new delivery can open before this continuation runs
    }
  }
  // THE SCHEDULING ENTRY POINT: wait for a writable gate OFF the name chain, then take the chain.
  // this ordering is the whole point — persistOwed runs inside the chain, and a delivery's
  // application enqueues on that same chain, so a writer that waits while holding it deadlocks
  // against the very delivery that would release it
  function scheduleOwed(name: string) {
    // nothing to mark: isSaving() is DERIVED from the owed phase and the gate, so the observable
    // is already true the moment save() accepted this intent, and stays true across a refusal and
    // its requeue without a scheduler continuation having to maintain it
    void (async () => {
      if (!owed.has(name)) return
      if (!(await awaitWritable(name))) return
      // RECHECK AFTER THE AWAIT: awaitWritable can return true from an immediately fulfilled
      // wake, and stop can land in the continuation gap. without this the writer enqueues, and
      // persistOwed then prompts for a phrase for a page that can never write again
      if (stopped || !owed.has(name)) return
      void enqueue(name, () => persistOwed(name))
    })()
  }

  let latestServerSeq = 0

  function hasForeignKey(target: any, foreign: string[]): boolean {
    return (
      !!foreign.length &&
      !!target &&
      typeof target == 'object' &&
      !Array.isArray(target) &&
      foreign.some(key => own(target, key))
    )
  }

  function stripForeignKeys(target: any, name: string): any {
    const foreign = deps.foreignKeys?.(name) ?? []
    if (foreign.length && target && typeof target == 'object' && !Array.isArray(target)) {
      for (const key of foreign) delete target[key]
    }
    return target
  }

  const isAppStateName = (name: string) => name !== 'focus'
  const owesAppStateNow = () => owed.size > (owed.has('focus') ? 1 : 0)
  const isSavingAppStateNow = () => {
    if (stopped || !owesAppStateNow()) return false
    let hasQueued = false
    for (const [name, op] of owed) {
      if (!isAppStateName(name)) continue
      if (op.phase == 'building' || op.phase == 'issued') return true
      if (op.phase == 'queued') hasQueued = true
    }
    return hasQueued && deps.gate() != 'blocked'
  }
  function notifySync(event: 'started' | 'changed' | 'settled' | 'failed' | 'apply-failed') {
    if (!deps.onSyncState) return
    try {
      deps.onSyncState(event)
    } catch {}
  }

  function notifyOnce(name: string, op: Owed, e: unknown) {
    const key = failureKey(e)
    if (op.reportedFailureKey === key) return
    op.reportedFailureKey = key
    deps.notifyFailure(name, e)
  }

  // Shared failed -> queued transition for explicit hand-retry and narrowed automatic retry.
  // A retry still held only in memory can be lost when the page dies before recovery.
  // This retry gives no protection against the replay of a write already sent.
  function requeueFailed(name: string, op: Owed, autoRetry: boolean): boolean {
    if (stopped || deps.readonly() || op.phase != 'failed') return false
    op.retryOnReconnect = false
    op.autoRetry = autoRetry
    op.generation = ++generationSeq
    op.reportedStop = false
    op.reportedBlocked = false
    op.cancelled = false
    op.phase = 'queued'
    if (isAppStateName(name)) notifySync('started')
    scheduleOwed(name)
    return true
  }

  function scheduleUnavailableRetry(name: string, op: Owed): boolean {
    if (stopped || deps.readonly() || op.phase != 'failed' || !op.retryOnReconnect) return false
    const tries = op.autoRetries ?? 0
    if (tries >= MAX_AUTO_RETRIES) {
      op.retryOnReconnect = false
      if (isAppStateName(name)) notifySync('failed')
      return false
    }
    op.autoRetries = tries + 1
    return requeueFailed(name, op, true)
  }

  async function runConfirm(
    name: string,
    onConfirmUnavailable?: (serverSeqAtStart: number) => void,
    autoRetry = false
  ): Promise<CommitResult> {
    const serverSeqAtStart = latestServerSeq
    try {
      return await deps.confirmTarget(name, {
        captureReadMarker: () => markers.get(name),
        commit: (answer, readMarker) => commitTargetSlice(name, answer, readMarker, autoRetry),
      })
    } catch (e) {
      if (onConfirmUnavailable && isUnavailable(e)) onConfirmUnavailable(serverSeqAtStart)
      throw e
    }
  }

  // ONCE PER GENERATION. the parking bounds it in the simple case, but not in two others: a
  // healing delivery whose own continuation blocks another cell brings the loop back here for the
  // SAME generation, and a superseding save that inherits a parked wake is a NEW generation that
  // must be told. the token distinguishes both; the parking alone distinguishes neither
  function reportBlocked(name: string) {
    const op = owed.get(name)
    if (!op || op.reportedBlocked) return
    op.reportedBlocked = true
    try {
      deps.notifyFailure(
        name,
        new Error(
          `hidden ingress blocked: '${name}' cannot be written until a later change for the affected document applies`
        )
      )
    } catch (e) {
      console.error('blocked notification failed:', name, e)
    }
    if (isAppStateName(name)) notifySync('changed')
  }

  // a value that CHANGES if a document is removed, renamed, replaced under the same id, or has a
  // new delivery outstanding. an ADOPTION target is deliberately absent from the index until
  // finalization, so "is it still the record we would choose" can never answer this; the payload
  // was built from what we believed the document to be, and that belief is what must still hold.
  // the coordinator's frontier for the id (advanced by the newest delivery) plus the live object,
  // whose IDENTITY changes when an application replaces it. a spurious mismatch costs one requeue;
  // issuing wrongly does not.
  // ONE fact: the coordinator's per-id RECEIPT FRONTIER, advanced by every open() for this document
  // (zero for an id with no cell, and reading it never allocates one).
  //
  // THE WRAPPER HALF IS DELETED (review 73 asked for the decision, and this is it). It guarded
  // "the indexed object for this id was REPLACED while we built", and every route to that is
  // already covered by a check the caller cannot forget:
  // - a DELIVERY replacing it advances the frontier, which is this token;
  // - a CORPUS registration replacing it (a confirmation, or a post-prompt candidate scan landing
  //   mid-encryption, neither of which opens a delivery) goes through registerHidden, which sets
  //   byId — so the ordinary path's `canonicalHolder(name) !== holder` identity check sees it, and
  //   the adoption path's does too, because registerHidden calls invalidateAdopters() before every
  //   non-quarantined replacement and that clears `wrapper.adopt_id`.
  // The corpus-registration schedule is driven in the tests, and the seq-only mutation stays green
  // against it BECAUSE those checks catch it — which is the evidence for deleting rather than the
  // absence of a test.
  const targetFrontier = (id: string) => deps.receiptFrontier(id)

  // the minimum-id record a create could adopt instead of creating alongside it
  function findSurvivor(wrapper: HiddenWrapper): HiddenWrapper | undefined {
    let survivor: HiddenWrapper | undefined
    for (const w of effectiveRecords(wrapper.name)) {
      if (w === wrapper || w.pending_create || w.adopt_id) continue
      if (!survivor || compareIds(w.id, survivor.id) < 0) survivor = w
    }
    return survivor
  }

  // issues one write for `generation`, or REFUSES if that generation has been superseded. the
  // refusal is the point: gating only the detached callbacks left stale work still calling
  // createDoc/updateDoc and still finalizing index transitions, so an obsolete create could land
  // after a newer update. returns whether the write was issued, so callers finalize only what
  // actually went out
  function issueWrite(
    name: string,
    generation: number,
    id: string,
    data: Record<string, any>,
    create: boolean,
    // the wrapper the caller is about to finalize onto `id`. it must be captured HERE rather than
    // read from the index: finalizeCreate runs AFTER this returns, so byId.get(id) is still empty
    // and the marker would carry an object that never becomes the canonical holder — defeating
    // the wrapper-exact bypass entirely
    markerWrapper?: HiddenWrapper
  ) {
    const op = currentOwed(name, generation)
    if (!op) return false // superseded before issue: no write, no finalization
    op.phase = 'issued' // ... which is where isSaving() stops being true (see its derivation)
    // THE OWN-UNACKNOWLEDGED-CREATE MARKER, retained until this SDK promise settles and
    // INDEPENDENTLY of any later owed generation: the server has not published this document yet,
    // so a complete read legitimately omits it, and a confirmation must not remove it from that
    // stale negative. wrapper-exact, so a fresh same-id observation or a same-id rename cannot be
    // mistaken for it
    const issuedMarker: Marker | undefined =
      create && markerWrapper ? { id, wrapper: markerWrapper, token: ++markerSeq } : undefined
    if (issuedMarker) markers.set(name, issuedMarker)
    // ARMED IMMEDIATELY BEFORE THE SDK CALL, no await in between: the coordinator stamps the
    // waiter with this id's receipt frontier at this instant
    let echo: 'applied' | 'blocked' | undefined
    const waiter = deps.armEcho(id, String(data.cipher ?? ''))
    void waiter.promise.then(outcome => {
      // RECORDS ONLY, while this generation is still current: it clears and reconciles nothing
      // itself. the acknowledgement path below reads it
      if (currentOwed(name, generation)) echo = outcome
    })
    // OWNED BY THE GENERATION that armed it (see Owed.cancelEcho). the CAS is against this exact
    // disposer, not the name: by the time a stale settlement runs, `owed.get(name)` may already be
    // a NEWER generation holding its own waiter, and clearing that one would strand its echo
    const disposeEcho = () => {
      waiter.cancel() // idempotent: the coordinator splices the exact waiter out
      const current = owed.get(name)
      if (current?.cancelEcho === disposeEcho) current.cancelEcho = undefined
    }
    op.cancelEcho = disposeEcho
    // COMPARE-AND-SET on the token: a newer create may already have replaced the marker, and this
    // settlement must not clear that one. it never reinserts or finalizes the old wrapper either
    const clearMarker = () => {
      if (issuedMarker && markers.get(name)?.token === issuedMarker.token) markers.delete(name)
    }
    // A SYNCHRONOUS SDK THROW would otherwise leak the waiter, which stays registered for the
    // page's lifetime. clearing the marker here is HYGIENE rather than a rule: finalizeCreate runs
    // only after this returns, so the marker points at a wrapper that never entered the index —
    // absent from `local`, so no plan can preserve it; a different object from any holder, so the
    // bypass cannot match it; and overwritten by the next create for this name
    let write: Promise<unknown>
    try {
      deps.beforeWrite?.(data) // the publication fence: throws join the ordinary failure path
      write = create ? deps.createDoc(id, data) : deps.updateDoc(id, data)
    } catch (e) {
      disposeEcho()
      clearMarker()
      throw e
    }
    write.then(
      () => {
        clearMarker()
        // EVERY exit from here disposes the waiter: the acknowledgement is the last moment this
        // generation can still learn something from it, so nothing beyond this point may leave it
        // registered
        if (!currentOwed(name, generation)) return void disposeEcho() // superseded: a newer generation owns the name
        // settle ON THE NAME'S CHAIN, behind transitions already received. reconciliation reads
        // the APPLIED index, so settling straight from the acknowledgement could put the owner
        // back in step with state that a queued delivery was about to replace — and then clear
        // `owes()`, letting that delivery through as if nothing were outstanding
        void enqueue(name, async () => {
          if (!currentOwed(name, generation)) return void disposeEcho()
          // ONE CAUSAL MICROTASK before reading the recorded outcome, so a waiter that already
          // resolved can publish its promise reaction. one boundary, not polling
          await Promise.resolve()
          if (!currentOwed(name, generation)) return void disposeEcho()
          owed.delete(name) // settled, and still the latest: the write IS committed
          // ... which is also the last holder of this waiter, so it is disposed unconditionally
          // below. `echo` was already recorded by its reaction if one ever resolved
          disposeEcho()
          // STOP WINS over the echo. reconciling publishes owner state derived from an index that
          // has stopped tracking the server, so a stop that landed while this write was in flight
          // must clear the record and stop there — even if an applied echo was already recorded
          if (stopped) return
          if (echo == 'applied') {
            try {
              deps.reconcileOwner(name)
            } catch (e) {
              if (isAppStateName(name)) notifySync('apply-failed')
              throw e
            }
            if (isAppStateName(name)) {
              if (!owesAppStateNow()) notifySync('settled')
              else if (!isSavingAppStateNow()) notifySync('changed')
            }
            return
          } else if (echo == 'blocked') {
            // the application FAILED: the index may still hold the pre-write state while the owner
            // holds what we wrote, so reconciling would roll it back with no later echo guaranteed
            console.warn(`hidden echo for '${name}' (${id}) did not apply; owner left as written`)
          }
          if (isAppStateName(name)) {
            if (!owesAppStateNow()) notifySync('settled')
            else if (!isSavingAppStateNow()) notifySync('changed')
          }
          // NO RECORDED OUTCOME. on a fixed/shared page the live query is the shared subset, so
          // this write's echo may never arrive at all — the disposal above is what stops it (and
          // the controller state its reactions captured) leaking for the page's lifetime. a later
          // full-query echo still applies normally, and an equal own echo changes no owner state
        })
      },
      e => {
        clearMarker()
        disposeEcho() // a rejected write has no echo to wait for
        const current = currentOwed(name, generation)
        if (!current) return // superseded: this outcome no longer matters
        if (!isNotFound(e)) {
          // a settled permission/validation error, not offline retry (firestore keeps those
          // pending). leave the record IDLE and observable rather than clearing it
          current.phase = 'failed'
          current.retryOnReconnect = false
          console.error(`hidden write for '${name}' failed:`, e)
          notifyOnce(name, current, e)
          if (isAppStateName(name)) notifySync('failed')
          return
        }
        if (stopped) return // not-found recovery NEVER starts after stop
        deps.invalidateAuthority(`hidden write target ${id} not found`)
        const index = deps.index()
        if (index.byId.get(id)) removeHidden(index, id) // it does not exist server-side
        current.phase = 'queued'
        scheduleOwed(name) // the ONE gate-aware entry: taking the chain first only to find the
        // gate shut and schedule again is the polling this replaced
      }
    )
    return true
  }

  // ONE attempt for `generation`: resolve the target, build, recheck, issue. returns false when the
  // target MOVED while building, and the caller requeues. an inner loop is worse: it re-encrypts
  // while holding the chain, starving the deliveries it waits for, and its "each retarget takes a
  // lower id" termination argument is false — a removal or rename can retarget upward or to
  // absence. safety rests on the GATE eventually going writable, NOT on the requeue being ordered
  // behind the application that moved the target, which it is not
  // Narrowed automatic retry path: either creates the document the server lacks or changes nothing.
  // Never installs a pending_create wrapper across any await and never calls syncOwner or
  // mergeAdopted during the build: stands down (back to `failed`, no alert, no write, no index
  // mutation, no owner publication, no further automatic try) whenever any holder exists or the
  // complete classified answer holds any hidden row for `name` (eligible or quarantined).
  async function attemptAutoCreate(
    name: string,
    generation: number,
    onConfirmUnavailable: (seq: number) => void
  ): Promise<boolean> {
    const current = () => currentOwed(name, generation)
    const standDown = () => {
      const now = current()
      if (!now) return true
      now.phase = 'failed'
      now.retryOnReconnect = false
      now.autoRetry = false
      if (isAppStateName(name)) notifySync('failed')
      return true
    }
    if (stopped) return true
    if (!current()) return true
    if (!gateWritable()) return false
    if (canonicalHolder(name)) return standDown()
    const result = await runConfirm(name, onConfirmUnavailable, true)
    if (!current()) return true
    if (stopped) return true
    if (result.kind == 'present') return standDown()
    if (result.kind == 'inconclusive') return false
    if (!gateWritable()) return false
    if (canonicalHolder(name)) return standDown()
    const state = stripForeignKeys(cloneState(current()!.localIntent), name)
    const id = deps.newDocId()
    const wrapper: HiddenWrapper = { name, item: state, id: deps.newTempId(), pending_create: true, adopt_id: null }
    const data = await deps.encryptState(payload(wrapper))
    if (!current()) return true
    if (stopped) return true
    if (canonicalHolder(name)) return standDown()
    if (!gateWritable()) return false
    if (issueWrite(name, generation, id, data, true, wrapper)) {
      current()!.autoRetry = false
      const index = deps.index()
      // Claim `byName` synchronously before finalizeCreate so a smaller renamed alias cannot shadow `id`.
      index.byName.set(name, wrapper)
      finalizeCreate(index, wrapper, id)
    }
    return true
  }

  async function attemptWrite(
    name: string,
    generation: number,
    onConfirmUnavailable: (seq: number) => void,
    autoRetry = false
  ): Promise<boolean> {
    if (autoRetry) return await attemptAutoCreate(name, generation, onConfirmUnavailable)
    const current = () => currentOwed(name, generation)
    if (stopped) return true // ingress is terminal: no new work, and the intent stays owed
    if (!current()) return true // superseded: nothing owed by this generation any more
    // THE GATE, BEFORE ANYTHING ELSE. acquireSecret() can prompt, and the gate can close while it
    // is pending — so this ran with a stale writable answer and got as far as installing a
    // synthetic pending_create wrapper in byId/byName and publishing owner state before
    // attemptCreate asked the gate at all. every check below is a REFUSAL, but this one has to
    // precede the clone, the target resolution, the wrapper mutation and the publication, not
    // follow them
    if (!gateWritable()) return false
    // PER-ATTEMPT WORKING COPY of the immutable baseline: merges below must not touch it
    const state = cloneState(current()!.localIntent)
    let holder = canonicalHolder(name)
    if (!holder) {
      // nothing holds the name (never created, or removed while we were building): re-enter the
      // confirmed-create resolution rather than writing to whatever we had before
      stripForeignKeys(state, name)
      holder = { name, item: state, id: deps.newTempId(), pending_create: true, adopt_id: null }
      const index = deps.index()
      index.byId.set(holder.id, holder)
      index.byName.set(name, holder)
    }
    if (holder.pending_create || holder.adopt_id) {
      // a VALID adoption keeps its merged projection: the merge may have already run while
      // acquireSecret was pending (fixed-page phrase validation registers before publishing the
      // secret), and resetting from the baseline here erased it — attemptCreate then skipped the
      // merge (adopt_id set), encrypted the reset baseline, and finalization copied it back over
      // the owner (round 35). only a FRESH create rebuilds from the unmerged baseline (without
      // foreign keys, which belong to a live server document) and PUBLISHES that baseline to the
      // owner too: leaving stale adopted defaults visible would let a later real save legitimize
      // them as new local intent — resurrecting state whose document is gone, which is what
      // adopter invalidation exists to prevent
      if (!holder.adopt_id) {
        stripForeignKeys(state, name)
        holder.item = state
        deps.syncOwner(name, cloneState(state))
      }
      return await attemptCreate(holder, generation, onConfirmUnavailable)
    }
    // check BEFORE the expensive work as well as after it: a refusal discovered only at the end
    // costs a secret acquisition and a full encryption per retry, and a slow decode turns that into
    // repeated builds. (this is still polling — see the requeue below — but cheap polling)
    if (!gateWritable()) return false
    // FIXED PAGES: confirm the target before UPDATING it, unless the direct bypass applies. a
    // stale lower-id holder the server no longer has would otherwise keep winning re-resolution
    // and receive the very update confirmation exists to prevent. Update confirmations are NOT
    // opted into automatic reconnect retry (only fresh creates are); explicit hand-retry still works
    let requiredMarker: Marker | undefined
    if (deps.confirmsUpdates && bypassesConfirmation(name, holder)) {
      // A DIRECT BYPASS still carries its proof: skipping confirmation BECAUSE the marker is live
      // makes the whole attempt depend on it staying live, so if the create settles during the
      // encryption below, the exempted update must not issue
      requiredMarker = markers.get(name)
    } else if (deps.confirmsUpdates) {
      const result = await runConfirm(name)
      // it awaited: recheck everything the await could have invalidated
      if (!current()) return true
      if (stopped) return true
      if (result.kind != 'committed') return false // zero mutation: release the chain and retry
      if (!gateWritable()) return false
      requiredMarker = result.requiredMarker
      // IMMEDIATELY after the confirmation await, before re-resolving, publishing or encrypting:
      // settlement in the continuation gap makes this a cheap retry with ZERO post-confirmation
      // effects rather than a wasted build
      if (requiredMarker && markers.get(name) !== requiredMarker) return false
      // RE-RESOLVE from the committed index: the confirmation may have replaced the whole slice
      const confirmed = canonicalHolder(name)
      if (!confirmed) return false // the name has no holder now: the retry re-enters the create
      if (confirmed.pending_create || confirmed.adopt_id) return await attemptCreate(confirmed, generation, onConfirmUnavailable)
      holder = confirmed
      if (!gateWritable()) return false
    }
    // build the payload for a target WITHOUT mutating it unless it is live in the index: a record
    // that has only been received is about to be applied, and writing our state into that object
    // would make its own application carry our change instead of what arrived
    const merged = { ...holder, item: { ...(holder.item ?? {}) } }
    // 3-way merge into `state` directly (not mergeAdopted, whose rebase would discard into a temp
    // wrapper): adopts genuinely unseen keys from the holder without restoring plain-object keys
    // deleted from `mergeBase`, while delegating pairs with a list to `fillDefaults` by position
    mergeUnseen(state, merged.item, current()!.mergeBase, deps.fillDefaults) // may hold fields the owner never saw
    // the foreign keys are the holder's (the applied state, or what this name last accepted
    // for it under the same rule), whatever the caller's copy says (see deps.foreignKeys)
    overlayForeignKeys(state, merged.item, deps.foreignKeys?.(name) ?? [])
    deps.syncOwner(name, cloneState(state))
    if (deps.index().byId.get(holder.id) === holder) holder.item = state // live: keep in step
    const stamp = targetFrontier(holder.id) // what we believe the target is, before we build for it
    const data = await deps.encryptState(payload({ ...holder, item: state }))
    if (!current()) return true
    // REFUSE, do not await: awaiting the entry promise deadlocks. a valid hidden-to-visible
    // delivery for this document awaits applyRemote on THIS name's chain, which this write owns —
    // the writer would wait for the listener while the listener waits for the writer. requeueing
    // releases the chain, lets that application run, and fails closed in the meantime
    if (!gateWritable()) return false
    // moved, or CHANGED under us — including a change that has entered the listener and is still
    // decrypting, which the stamp sees and canonical resolution deliberately does not
    if (canonicalHolder(name) !== holder || targetFrontier(holder.id) !== stamp) return false
    // the carried marker must still be LIVE: settlement during encryption invalidates this
    // attempt, and the retry confirms normally
    if (requiredMarker && markers.get(name) !== requiredMarker) return false
    if (stopped) return true // rechecked in the no-await token: a write already encrypting when
    // the listener died must not issue afterwards
    issueWrite(name, generation, holder.id, data, false)
    return true
  }

  // the create/adoption half of the SAME resolve-build-recheck shape. every branch ends at one
  // recheck immediately before issuing: the target it encrypted for must still be the target it
  // would choose now, or the attempt is abandoned and requeued
  async function attemptCreate(wrapper: HiddenWrapper, generation: number, onConfirmUnavailable: (seq: number) => void): Promise<boolean> {
    const name = wrapper.name
    const current = () => currentOwed(name, generation)
    try {
      // as in the ordinary path: refuse before confirming the index or allocating an id, not after
      if (!gateWritable()) return false
      if (!wrapper.adopt_id) {
        // CONFIRMATION, updates included: one attempt never performs both a create-only index
        // confirmation and an update. the controller commits the name slice synchronously inside
        // the corpus turn through this callback, so the whole affected closure applies at once
        const result = await runConfirm(name, onConfirmUnavailable)
        if (!current()) return true // superseded: the newer generation redoes this
        // INCONCLUSIVE means a gate check refused with zero mutation: release the chain and let
        // the delivery that made the gate non-writable apply, then retry
        if (result.kind == 'inconclusive') return false
        // THE SAME CONTINUATION RULE as after acquireSecret: confirmation is an await, so a
        // delivery can open or ingress can stop across it. checking only generation ownership let
        // this go on to select an adopter, publish to the owner through mergeAdopted, and start a
        // fresh encryption behind a shut gate or after stop
        if (stopped) return true
        if (!gateWritable()) return false
        // a same-name record can already be known locally even when confirmation was a no-op
        // (an authoritative index with a retained duplicate, or a remote arrival mid-create):
        // adopt the minimum-id survivor instead of creating alongside it
        const survivor = findSurvivor(wrapper)
        if (survivor) {
          wrapper.adopt_id = survivor.id
          mergeAdopted(wrapper, survivor) // rebases from the baseline and publishes to the owner
        }
      }
      // NOTE: both branches below finalize once the write is ISSUED to the SDK, not once the
      // server acknowledges. holding the chain for the acknowledgement is what lost every offline
      // save after the first: the create's promise stays pending until reconnect, so a later save
      // waited behind it and died with the tab while only the create survived in IndexedDB.
      // rejection recovery stays attached but detached from the chain
      if (wrapper.adopt_id) {
        const adoptId = wrapper.adopt_id
        // the SELECTION is the pointer AND the derived projection object: a same-id invalidation
        // followed by immediate same-id re-adoption restores the pointer string, and the target —
        // absent from byId until finalization — keeps stamp `absent` on both sides, so neither
        // notices. mergeAdopted rebases by assigning a FRESH object, so projection identity is the
        // selection version (round 36): a re-adoption while we encrypt changes it, and the stale
        // attempt must not issue its already-encrypted old payload against the newer selection
        const projection = wrapper.item
        const stamp = targetFrontier(adoptId) // what we believe the target is, before we build for it
        const data = await deps.encryptState(payload(wrapper)) // merged state (see mergeUnseen)
        if (!current()) return true
        if (!gateWritable()) return false // refuse, do not await (see the ordinary path)
        // a NEWER selection (pointer moved or projection rebased): refuse and clear NOTHING — the
        // selection belongs to whoever made it, and the retry re-merges from the current state
        if (wrapper.adopt_id !== adoptId || wrapper.item !== projection) return false
        // our own selection is stale against the WORLD: a lower id arriving makes this target
        // noncanonical, and a change to the target itself (removed, renamed, replaced under the
        // same id) makes the payload we just built wrong for it. clear our selection and re-choose
        const better = findSurvivor(wrapper)
        if ((better && compareIds(better.id, adoptId) < 0) || targetFrontier(adoptId) !== stamp) {
          wrapper.adopt_id = null // ours, still current — see the identity check above
          return false
        }
        if (stopped) return true // see the ordinary path's no-await recheck
        if (issueWrite(name, generation, adoptId, data, false)) finalizeAdoption(deps.index(), wrapper)
        return true
      }
      const id = deps.newDocId()
      const data = await deps.encryptState(payload(wrapper))
      if (!current()) return true

      // a same-name record RECEIVED during that encryption is a record we already know about, and
      // creating alongside it is a duplicate we cause ourselves. (one another writer commits after
      // this point is a genuine race no client read closes without server-side uniqueness.)
      // a change still DECODING could also be one, and nothing is known about it yet — so a fresh
      // create waits rather than risk the duplicate. deliberately broad: it can requeue for a
      // change that turns out to be unrelated, and a duplicate document is the worse outcome
      // a fresh create refuses while ANY delivery is undecoded: their names are unknown, so any of
      // them could be the same-name record that would make this create a duplicate
      if (findSurvivor(wrapper) || !gateWritable()) return false // requeue: the retry adopts it
      if (stopped) return true // see the ordinary path's no-await recheck
      if (issueWrite(name, generation, id, data, true, wrapper)) finalizeCreate(deps.index(), wrapper, id)
      return true
    } catch (e) {
      // a STALE generation must not mutate the index on its way out either: the current one owns
      // the wrapper now, and finalizing or removing it here is the same class of stale world
      // mutation the generation checks above exist to prevent. it returns ABANDONMENT rather than
      // rethrowing, so the outer catch does not log a failure for work already known to be obsolete
      if (!current()) return true
      // AND ON THE WAY OUT. a confirmation or encryption held across stop can reject afterwards,
      // and finalizing an adoption or removing the pending wrapper here is exactly the stale
      // world mutation the generation check above prevents — stop retained and reported this
      // generation already, so its late continuation mutates nothing and reports nothing
      if (stopped) return true
      if (wrapper.adopt_id) {
        // the document exists: settle onto it so the next save UPDATES it — deleting the
        // wrapper would send the next save down the create path and duplicate it
        finalizeAdoption(deps.index(), wrapper)
      } else {
        // a genuinely failed fresh create: remove the wrapper (promoting any retained
        // same-name duplicate) so the next save retries cleanly
        removeHidden(deps.index(), wrapper.id)
      }
      throw e // persistOwed marks the record failed (and therefore retryable)
    }
  }

  // THE DIRECT BYPASS: skip confirmation only when the preliminarily selected target IS the
  // create this writer issued and has not seen acknowledged. WRAPPER-EXACT and token-current, all
  // three fields — same id and token with a DIFFERENT canonical wrapper does not qualify, because
  // registerHidden replaces the indexed object on a fresh same-id observation and a same-id rename
  // does too. a lower-id competitor currently canonical is NOT covered by an exemption for a
  // different target: this compares the SELECTED target, not the name
  const bypassesConfirmation = (name: string, holder: HiddenWrapper) => {
    const m = markers.get(name)
    return !!m && m.id === holder.id && m.wrapper === holder && !!m.token
  }

  // THE ONE COMMIT ALGORITHM, run synchronously inside the corpus turn (see the confirmTarget
  // dep). the whole affected closure applies in ONE JavaScript turn
  function commitTargetSlice(
    name: string,
    answer: Map<string, ClassifiedRow>,
    readMarker: Marker | undefined,
    autoRetry = false
  ): CommitResult {
    // STOP, checked HERE and not only after confirmTarget returns: the commit runs INSIDE the
    // corpus turn, so by the time the controller could recheck, the mutation would already have
    // happened. production's corpus cancels a stopped run before this is reached; this is the
    // controller's own invariant, and it must not depend on the adapter enforcing it
    if (stopped) return { kind: 'inconclusive' }
    if (autoRetry) {
      for (const row of answer.values()) {
        if (row.kind == 'hidden' && row.name == name) return { kind: 'present' }
      }
    }
    const index = deps.index()
    // the NONPENDING, SERVER-BACKED slice: a pending create or adoption target is preserved by
    // this controller, never judged by the read (an adoption target is absent from byId until
    // finalization, so slice removal could not touch it anyway)
    const local = [...index.byId.values()]
      .filter(w => w.name == name && !w.pending_create && !w.adopt_id)
      .map(w => ({ id: w.id, name: w.name, wrapper: w as unknown }))
    const plan = planTargetSlice({ name, local, answer, marker: readMarker })
    // THE PRECOMMIT COMPARE-AND-SET. if preservation used the proof and it settled while the
    // answer was in flight, the whole result is inconclusive with ZERO effects — even when a
    // fresh lower row would eventually have been selected
    if (markers.get(name) !== plan.preservedMarker && plan.preservedMarker) return { kind: 'inconclusive' }
    // (3) destructive rows once, in canonical id order
    for (const id of plan.remove) removeHidden(index, id)
    // (4) clear a pending wrapper's stale adopt_id when it differs from the canonical fresh target
    const pending = index.byName.get(name)
    const canonicalFresh = plan.register[0]?.id
    if (pending?.adopt_id && pending.adopt_id !== canonicalFresh) pending.adopt_id = null
    // (5) with no eligible fresh target the pending projection resets to its immutable baseline
    // ONCE; otherwise the adapter registers each fresh row, and registerHidden's first eligible
    // registration performs the single rebase/adoption/publication
    if (!plan.register.length) {
      const op = owed.get(name)
      if (!autoRetry && op && pending?.pending_create && !plan.preservedMarker) {
        const fresh = stripForeignKeys(cloneState(op.localIntent), name)
        pending.item = fresh
        deps.syncOwner(name, cloneState(fresh))
      }
    } else {
      for (const row of plan.register) deps.registerTargetRow(row.wrapper as HiddenWrapper, mergeAdopted)
    }
    return { kind: 'committed', requiredMarker: plan.requiredMarker }
  }

  // persists whatever the name currently owes, on whichever record holds it
  async function persistOwed(name: string) {
    const op = owed.get(name)
    if (!op || op.phase == 'building') return
    // AND AGAIN AT ENTRY: stop can land after the schedule's check but before this turn, which
    // was already sitting in the name chain queue. the two checks are not redundant — they close
    // different gaps, and the one below (post-acquisition, in attemptWrite) covers work already
    // running
    if (stopped) return
    op.phase = 'building'
    const generation = op.generation
    const autoRetry = !!op.autoRetry
    const current = () => currentOwed(name, generation)
    let confirmUnavailableAt: number | undefined
    const onConfirmUnavailable = (seq: number) => {
      confirmUnavailableAt = seq
    }
    try {
      // the gate may have closed while this task sat in the chain queue. RECHECK, but never wait
      // here: persistOwed runs ON the name chain, and the delivery that would reopen the gate
      // applies on that same chain — awaiting inside it deadlocks (the reason the target checks
      // below refuse rather than await). rescheduling waits OFF the chain instead
      if (deps.gate() != 'writable') {
        const now = current()
        if (!now) return
        now.phase = 'queued'
        scheduleOwed(name)
        return
      }
      // the phrase is acquired BEFORE any payload is resolved, and single-flighted by the
      // dependency: encryptState must not prompt, because a prompt between the last resolution
      // and the write could register a lower-id record
      await deps.acquireSecret()
      if (!current()) return
      if (await attemptWrite(name, generation, onConfirmUnavailable, autoRetry)) return
      // the target moved: requeue rather than retry here, which would hold the chain and
      // re-encrypt against a view that cannot change. this does NOT order the retry behind the
      // remote application — that may be on a different name chain. no yield is needed any more:
      // awaitWritable at the top of the retry blocks on a real coordinator transition, so a
      // requeue can no longer spin against an unchanged view
      const now = current()
      if (!now) return
      now.phase = 'queued'
      scheduleOwed(name)
    } catch (e) {
      // STOP FIRST. acquireSecret() and ordinary-update encryption reject into THIS catch, not
      // attemptCreate's — so a held prompt or encryption that rejects after stop would change the
      // phase and report a SECOND failure for a generation stop already reported. there is no
      // useful late outcome for a page whose ingress is terminal; the intent stays owed
      if (stopped) return
      const now = current()
      if (now) {
        now.phase = 'failed' // retryable: a later save schedules it again
        now.autoRetry = false
      }
      // an intentional phrase cancellation is an expected outcome: neither reported to the user
      // nor logged as an error. everything else is a terminal BUILD failure (secret, confirmation,
      // encryption) and is just as invisible as a terminal WRITE failure was — owes() stays true,
      // isSaving() goes false with the phase, and owner notifications stay suppressed
      if (isCancellation(e)) {
        if (now) now.cancelled = true
        if (isAppStateName(name)) notifySync('changed')
        return
      }
      console.error(`persisting hidden item '${name}' failed:`, e)
      if (!now) return
      if (confirmUnavailableAt !== undefined) {
        if ((now.autoRetries ?? 0) >= MAX_AUTO_RETRIES) {
          now.retryOnReconnect = false
        } else {
          now.retryOnReconnect = true
        }
      }
      notifyOnce(name, now, e)
      // Sequence guard: if a server-confirmed snapshot already landed while this confirmation was
      // unwinding, take one bounded automatic retry immediately instead of stranding the record.
      if (confirmUnavailableAt !== undefined && latestServerSeq > confirmUnavailableAt) {
        scheduleUnavailableRetry(name, now)
      }
      if (isAppStateName(name)) {
        if (now.phase === 'failed' && !now.retryOnReconnect) notifySync('failed')
        else if (!isSavingAppStateNow()) notifySync('changed')
      }
    }
  }

  return {
    // THE ONE WRITER STOP TRANSITION, in TWO SYNCHRONOUS PHASES so a throwing notification hook
    // cannot leave later generations half-stopped and a reentrant save cannot observe a partial
    // state. phase 1 sets stopped state, cancels every NAME-owned wake, updates each
    // report-once token, and CAPTURES the notifications; phase 2 invokes them under individual
    // guards — nothing escapes stop().
    // effects are qualified BY GENERATION: an unissued generation reports
    // once and RETAINS its owed intent (the change is not lost, it simply cannot be written by
    // this page); an issued generation stays owned by its SDK result and is never prematurely
    // cleared or reported as a stopped build
    stop(): undefined {
      if (stopped) return undefined
      stopped = true
      // every name-owned wake, first: one resolving after stop would re-enter
      // persistOwed for a page that can never write again
      for (const name of [...wakes.keys()]) cancelWake(name)
      // and every outstanding echo waiter. an issued write's own settlement disposes its waiter,
      // but an OFFLINE write's SDK promise stays pending indefinitely, so after stop nothing else
      // would ever reach it — leaving the waiter and the controller state its reactions captured
      // registered for the page's lifetime
      for (const op of owed.values()) op.cancelEcho?.()
      const notifications: Array<[string, unknown]> = []
      for (const [name, op] of owed) {
        // an issued generation is owned by its SDK result: it is not reported as a stopped build,
        // and isSaving() already answers false for it by derivation
        if (op.phase == 'issued') continue
        if (op.reportedStop) continue
        op.reportedStop = true
        notifications.push([name, stoppedError()])
      }
      for (const [name, error] of notifications) {
        try {
          deps.notifyFailure(name, error)
        } catch (e) {
          console.error('stop notification failed:', name, e)
        }
      }
      return undefined
    },

    // the adoption merge for REGISTRATION paths (fixed-page phrase validation, post-init
    // arrivals): rebases from this name's immutable local intent when one is owed, merges, and
    // publishes to the owner — one contract for every path that adopts (round 35)
    mergeAdopted,

    // replaces (or creates) the hidden item for the name with the given state. the wrapper's
    // state is updated immediately; the document payload is serialized when the queued task
    // EXECUTES, so it always carries the latest full state — including adoption merges and
    // later save() calls — and a failed earlier write is superseded rather than retried
    save(name: string, item: any): boolean {
      // a READ-ONLY save never serializes: it mutates the index and persists nothing, so a plain
      // in-memory store holding a cycle or BigInt must not be rejected for a write that will
      // never happen (round 38)
      const readOnly = deps.readonly()
      // NORMALIZE FIRST for writable saves, before any index or owed mutation: cloneState freezes
      // the JSON representation that will be persisted, and state JSON cannot serialize (a
      // BigInt, a throwing toJSON) must fail through the same user-visible hook as a settled
      // write failure — not synchronously out of save() after the index was already mutated
      // (round 37). the rejection creates NO owed generation; an older valid generation already
      // owed stays owed and still lands. (owes() DOES keep suppressing owner synchronization and
      // remote-change notification for that name meanwhile — index application is what is never
      // skipped — which is exactly why the rollback in the catch below prefers the owed
      // localIntent.) the CONTROLLER settles the rejection — it rolls the owner back itself, via
      // syncOwner — and returns false only so the caller stops its post-acceptance effects
      // (listeners, invalidation) for a value that was never accepted
      let intent: any
      if (!readOnly)
        try {
          intent = cloneState(item)
        } catch (e) {
          console.error(`hidden save for '${name}' rejected: state is not JSON-serializable:`, e)
          // ROLL BACK THE OWNER HERE, where both inputs live (round 39). the last accepted local
          // INTENT is what must be restored, and that is NOT always the applied index: while an
          // older valid generation is owed, owes() deliberately suppresses owner synchronization,
          // so the applied index may hold a remote value the owner never saw — restoring THAT
          // would discard the accepted owed intent, and the local-change callback running after
          // the replacement could save it and supersede the owed work. the owed localIntent wins
          // (already normalized, so its clone cannot throw); the applied index is the fallback —
          // and READ-ONLY mode indexes raw non-JSON state, so if the page later became writable
          // that fallback itself may not clone: publish {} then, notify with the ORIGINAL
          // rejection, and never let the replacement error escape save() (round 40)
          const op = owed.get(name)
          let baseline: any = {}
          if (op) {
            baseline = cloneState(op.localIntent)
            const index = deps.index()
            const claimed = index.byName.get(name)
            const holder =
              claimed && index.byId.get(claimed.id) === claimed && claimed.name == name ? claimed : undefined
            if (holder && (!holder.pending_create || holder.adopt_id)) {
              overlayForeignKeys(baseline, holder.item, deps.foreignKeys?.(name) ?? [])
            } else {
              stripForeignKeys(baseline, name)
            }
          } else {
            const known = deps.knownOwner?.(name)
            if (known !== undefined) {
              baseline = safeClone(known) ?? {}
            } else {
              baseline = safeClone(deps.index().byName.get(name)?.item ?? {}) ?? {}
            }
          }
          deps.syncOwner(name, baseline, true)
          deps.notifyFailure(name, e)
          if (isAppStateName(name)) {
            notifySync('started')
            notifySync('failed')
          }
          return false
        }
      // record what the name now OWES and let one routine persist it. the intent belongs to the
      // NAME: it is not attached to a wrapper (a delivery can replace or remove that record and
      // the user's change must still land), and it is re-resolved after every await.
      // the claim is made against the APPLIED index: a record that has only been RECEIVED is not
      // in byName, and treating it as the holder here would leave the name with no local entry
      // at all. choosing the write TARGET is a different question, answered at persist time by
      // canonicalHolder against the committed index
      const index = deps.index()
      // accept the byName alias only while it is still the LIVE record for that id and name.
      // a stale alias (kept deliberately for read-only display) would otherwise take the claim
      // for an object no longer in the live index
      const claimed = index.byName.get(name)
      let holder = claimed && index.byId.get(claimed.id) === claimed && claimed.name == name ? claimed : undefined
      // capture the owner's prior remembered baseline BEFORE advancing `knownOwner`. only a
      // tracked `knownOwner` proves what the owner actually saw (read-only immutable snapshot)
      const priorKnown = !readOnly ? deps.knownOwner?.(name) : undefined
      let holderItem = item
      const foreign = deps.foreignKeys?.(name) ?? []
      if (holder) {
        // the caller's snapshot never carries the FOREIGN keys of a name that already has a holder:
        // what the holder has (an applied delivery, or the last accepted state under this same
        // rule) is what this save owes and what the index keeps (see deps.foreignKeys)
        overlayForeignKeys(item, holder.item, foreign)
        if (!readOnly) overlayForeignKeys(intent, holder.item, foreign)
      } else if (!readOnly) {
        // a writable save with no holder never originates bridge-owned foreign keys: strip them
        // from `intent` and the initial holder BEFORE `noteOwner` and callbacks (copying `item`
        // only when it actually carries a foreign key)
        stripForeignKeys(intent, name)
        if (hasForeignKey(item, foreign)) holderItem = cloneState(intent)
      }
      if (!holder) {
        // claim the name SYNCHRONOUSLY: readers of the index (and saving_global_store) must see
        // the store the moment it is saved, not when its task happens to run
        holder = {
          name,
          item: holderItem,
          id: deps.newTempId(),
          pending_create: true,
          adopt_id: null,
        }
        index.byId.set(holder.id, holder)
        index.byName.set(name, holder)
      }
      holder.item = holderItem
      if (readOnly) {
        deps.noteOwner?.(name, item, true)
        return true // the index is updated; nothing is persisted
      }
      const op = owed.get(name)
      // union only across generations still awaiting issue: superseding an already-issued write
      // starts afresh from `priorKnown` so keys deleted in that issued write and re-added remotely
      // after it are not dropped by the superseding build
      const mergeBase =
        op && op.phase != 'issued'
          ? unionMergeBase(op.mergeBase, priorKnown !== undefined ? priorKnown : op.localIntent)
          : priorKnown
      // record what this tab accepted (immutable JSON-normalized `intent` + foreign keys);
      // `noteOwner` also brings owner memory in step if foreign keys or JS normalization differed
      deps.noteOwner?.(name, intent, false, true)
      if (op) {
        // the outgoing generation's echo waiter dies WITH it: nothing will ever read its outcome
        // again (every reader checks currentOwed), and on a fixed page the echo it waits for may
        // never enter the live shared query at all — so it would retain its resolver and this
        // controller's captured state for the page's lifetime
        op.cancelEcho?.()
        // CLONE: the baseline must stay immutable under later caller mutations and adoption merges
        op.localIntent = intent // supersede: this is what the name owes now
        op.mergeBase = mergeBase
        op.generation = ++generationSeq
        op.reportedStop = false // a new generation reports its own outcome (see Owed)
        op.reportedBlocked = false
        op.retryOnReconnect = false
        op.cancelled = false
        op.autoRetry = false
        op.autoRetries = 0
        op.reportedFailureKey = undefined
        // a generation that inherits a PARKED wake would never reach reportBlocked, because the
        // waiter does not resume until the gate opens. report for it here instead — the wake
        // itself stays name-scoped (one physical waiter), the REPORTING is generation-scoped
        if (deps.gate() == 'blocked' && wakes.has(name)) reportBlocked(name)
        // a record that is QUEUED already has a task coming. one that is building, issued or
        // failed does not — and treating those as "already queued" is how failed work sat idle
        // forever, and how a save after issuance was never written.
        // NOT while stopped: this is a SCHEDULING shortcut, and after stop nothing was enqueued,
        // so "queued" no longer implies a task is coming. every post-stop save must fall through
        // to take — and report — its own generation's stopped outcome
        if (!stopped && op.phase == 'queued') return true
        op.phase = 'queued'
      } else owed.set(name, { generation: ++generationSeq, localIntent: intent, mergeBase, phase: 'queued' })
      // STOPPED: the intent is RETAINED in memory (owes() stays true; a reload recovers the page,
      // not unissued memory-only intent) but nothing is scheduled. enqueueing would take a chain
      // turn and persistOwed would await acquireSecret() — prompting for a phrase, no less — before
      // attemptWrite finally noticed stop and refused. the outcome is knowable synchronously, so
      // take it synchronously, and report exactly once for THIS generation (see Owed)
      if (stopped) {
        const op = owed.get(name)!
        if (!op.reportedStop) {
          op.reportedStop = true
          try {
            deps.notifyFailure(name, stoppedError())
          } catch (e) {
            console.error('stop notification failed:', name, e)
          }
        }
        return true
      }
      if (isAppStateName(name)) notifySync('started')
      scheduleOwed(name)
      return true
    },

    // Explicit retry by hand for an unchanged save whose phase is `failed` (keeps knownOwner,
    // mergeBase and reportedFailureKey intact; mere getter reads never call this).
    retry(name: string): boolean {
      const op = owed.get(name)
      return op ? requeueFailed(name, op, false) : false
    },

    // Narrowed automatic retry on a server-confirmed snapshot for a create attempt whose
    // confirmation failed as `unavailable`, capped at MAX_AUTO_RETRIES per change. Counts
    // qualifying calls itself so an in-flight confirmation failing while unwinding takes one
    // bounded retry at once.
    retryUnavailable(): number {
      latestServerSeq++
      if (stopped || deps.readonly()) return 0
      let retried = 0
      for (const [name, op] of owed) {
        if (scheduleUnavailableRetry(name, op)) retried++
      }
      return retried
    },

    // true when this name still owes the server a local change. used for NOTIFICATION, never to
    // skip application: a delivery still lands in the index, but the owner's copy and its
    // "changed remotely" callback must not be driven backwards while a newer local generation is
    // still queued — a handler that reacts by saving would otherwise persist the older state
    owes(name: string) {
      return owed.has(name)
    },

    // true when ANY hidden name still owes the server a local change, in any phase
    owesAny() {
      return owed.size > 0
    },

    // true when any hidden name other than the mobile focus hint ('focus') still owes the server a
    // local change, in any phase (queued, building, issued, failed, or retained after stop), until
    // settled. Used by reload, unload, and recovery prompts so a failed focus-only mirror (already
    // written to localStorage) does not repeatedly imply lost app state.
    owesAppState() {
      return owesAppStateNow()
    },

    hasFailedAppState() {
      for (const [name, op] of owed) {
        if (isAppStateName(name) && op.phase === 'failed' && !op.retryOnReconnect && !op.cancelled) {
          return true
        }
      }
      return false
    },

    isSavingAppState() {
      return isSavingAppStateNow()
    },

    // whether this NAME has a change being built or waiting to be built. DERIVED from the state
    // that already owns the answer rather than tracked separately: a parallel set diverged three
    // ways (a healed block never re-added the name, a re-block shared the report-once early
    // return, and not-found recovery enqueued without it), and every one of those was a lie to
    // _Item.saving_global_store. queued is saving while the gate can still progress; building is
    // saving; issued and failed are not; stop wins over all of them
    isSaving(name: string) {
      const phase = owed.get(name)?.phase
      return !stopped && (phase == 'building' || (phase == 'queued' && deps.gate() != 'blocked'))
    },

    // applies a remote transition (add/modify/remove) for the name ON ITS CHAIN, so it can
    // never interleave with an in-flight write for the same name; with no queued work it runs
    // immediately. returns a promise that settles when the transition has applied — the caller
    // aggregates these before settling that revision's authority. pass the name when known; a removal
    // of an id not in the index has no affected name, so it starts on the NEXT MICROTASK with
    // nothing to wait for (the design's asynchronous direct path) rather than synchronously
    applyRemote(names: (string | undefined)[] | string | undefined, apply: () => void | Promise<void>): Promise<void> {
      // ONE OPERATION PUBLISHED TO EVERY AFFECTED TAIL, in a single synchronous turn. three
      // things were wrong with the previous shape:
      //  - `.filter(chains.has)` dropped every affected name with no in-flight write, so a write
      //    STARTING for that name during this application was not ordered behind it — which is
      //    the entire guarantee multi-name acquisition exists to provide;
      //  - acquisition was RECURSIVE, so the second name was not reserved until the first chain
      //    reached it, and a writer for the second could slip in between; and
      //  - an async `apply` was typed and treated as void, so the chain did not await the work.
      // reserving every tail at once also removes the deadlock the canonical sort defended
      // against: nothing can be half-acquired, so there is no acquisition order to agree on
      const affected = [...new Set((Array.isArray(names) ? names : [names]).filter(Boolean) as string[])]
      const predecessors = affected.map(name => chains.get(name)).filter(Boolean) as Promise<void>[]
      // ONE promise, published to every affected tail BEFORE apply() can run. the previous version
      // had a synchronous no-predecessor branch that invoked apply() first and published after,
      // which reverses the whole property: a reentrant same-name operation saw no predecessor,
      // published its own tail, and had it overwritten when the outer call resumed.
      // no cardinality branches: with no predecessors the `then` still runs a microtask later,
      // after publication; with no affected name it is the design's asynchronous direct path; and
      // it assimilates an async apply and turns a synchronous throw into a rejection for free
      const result = Promise.allSettled(predecessors).then(() => apply())
      for (const name of affected) chains.set(name, result)
      // publish `result` ITSELF, not a fulfilled mirror. the mirror was not load-bearing — the
      // inbound allSettled already consumes predecessor rejection — and it HID the rejected-
      // predecessor branch from any schedule that tried to exercise it
      const cleanup = () => {
        for (const name of affected) if (chains.get(name) === result) chains.delete(name)
      }
      void result.then(cleanup, cleanup) // two-way: no unhandled rejection from the tail copy
      return result // the REAL result: the caller's handle records blocked on rejection
    },

    // the name a document belongs to, including one being ADOPTED (whose server id is not in
    // byId until finalization): a removal of that id must serialize on the adopting name's chain
    nameForDocument(id: string) {
      const index = deps.index()
      // NO receipt fallback: the listener decides the affected names IN ITS RESERVED TURN now
      // (round 65), from the index as it stands then, so a name recovered from an undecoded
      // delivery is neither needed nor trustworthy
      const known = index.byId.get(id)?.name
      if (known) return known
      for (const w of index.byId.values()) if (w.adopt_id == id) return w.name
      return undefined
    },
  }
}
