import { expect, test } from '@playwright/test'
import {
  buildHiddenIndex,
  isQuarantined,
  quarantineNonCanonical,
  compareIds,
  classifyInvalidHidden,
  registerHidden,
  applyRemoteAdded,
  applyRemoteModified,
  applyRemoteRemoved,
  removeHidden,
  finalizeAdoption,
  invalidateAdopters,
  type HiddenIndex,
  type HiddenWrapper,
} from '../../src/hidden.js'

// table tests for the hidden-item index transitions (see src/hidden.ts): the minimum-id rule for
// duplicate names, invalid classification at initialization, pending-create adoption, and the
// remote add/modify/remove transitions

const index = (): HiddenIndex => ({ byId: new Map(), byName: new Map(), quarantined: new Set<string>() })
const doc = (id: string, name: string, item: any = {}) => ({ id, text: JSON.stringify({ name, item }) })
const wrapper = (id: string, name: string, item: any = {}): HiddenWrapper => ({ id, name, item })
const opts = { anonymous: false, checkOrphans: true, existingIds: new Set(['x']) }

test('initialization indexes by minimum id and classifies duplicates, anonymous and orphans', () => {
  const idx = index()
  const invalid = buildHiddenIndex(
    idx,
    [
      doc('b2', 'global_store_x', { late: 1 }), // duplicate (larger id, same name as a1)
      doc('a1', 'global_store_x', { early: 1 }), // wins the name despite input order
      doc('c3', 'global_store_gone'), // orphaned: item "gone" does not exist
      doc('d4', 'other_state'),
    ],
    opts
  )
  expect(idx.byName.get('global_store_x')!.id).toBe('a1')
  expect(idx.byId.has('d4')).toBe(true)
  // the duplicate is retained in byId so a later authoritative cleanup can still promote it if
  // the canonical document is removed first
  expect(idx.byId.has('b2')).toBe(true)
  expect(invalid.map(entry => [entry.wrapper.id, entry.reason])).toEqual([
    ['b2', 'duplicate'],
    ['c3', 'orphaned'],
  ])
  expect(removeHidden(idx, 'a1').removed!.id).toBe('a1')
  expect(idx.byName.get('global_store_x')!.id).toBe('b2') // retained duplicate promoted
})

test('malformed hidden items are quarantined, never indexed and never throw', () => {
  const idx = index()
  const invalid = buildHiddenIndex(
    idx,
    [
      { id: 'x1', text: 'not json' },
      { id: 'x2', text: JSON.stringify({ item: {} }) }, // missing name
      doc('a1', 'fine'),
    ],
    opts
  )
  expect(invalid.map(entry => [entry.wrapper.id, entry.reason])).toEqual([
    ['x1', 'malformed'],
    ['x2', 'malformed'],
  ])
  expect(idx.byId.size).toBe(1)
  expect(idx.byName.get('fine')!.id).toBe('a1')
})

test('initialization on the anonymous account classifies every hidden item invalid', () => {
  const idx = index()
  const invalid = buildHiddenIndex(idx, [doc('a1', 'anything')], { ...opts, anonymous: true })
  expect(invalid.map(entry => entry.reason)).toEqual(['anonymous'])
  expect(idx.byId.size).toBe(0)
})

test('orphan classification is skipped when the account is not fully loaded (fixed pages)', () => {
  const idx = index()
  const invalid = buildHiddenIndex(idx, [doc('c3', 'global_store_gone')], { ...opts, checkOrphans: false })
  expect(invalid).toEqual([])
  expect(idx.byName.has('global_store_gone')).toBe(true)
})

test('registration adopts a pending create exactly once, merging under the pending changes', () => {
  const idx = index()
  const pending: HiddenWrapper = {
    id: 'temp1',
    name: 'global_store_x',
    item: { mine: 1 },
    pending_create: true,
    adopt_id: null,
  }
  idx.byId.set(pending.id, pending)
  idx.byName.set(pending.name, pending)
  const merge = (p: HiddenWrapper, found: HiddenWrapper) => Object.assign(p.item, { ...found.item, ...p.item })
  expect(registerHidden(idx, wrapper('srv1', 'global_store_x', { theirs: 2, mine: 0 }), merge)).toBe('adopted')
  expect(pending.adopt_id).toBe('srv1')
  expect(pending.item).toEqual({ mine: 1, theirs: 2 }) // pending changes take precedence
  // a second document under the same name is retained but neither adopts nor displaces
  expect(registerHidden(idx, wrapper('srv2', 'global_store_x'), merge)).toBe('exists')
  expect(pending.adopt_id).toBe('srv1')
  expect(idx.byName.get('global_store_x')).toBe(pending)
  expect(idx.byId.has('srv2')).toBe(true)
})

test('registration without a claim indexes by the minimum-id rule', () => {
  const idx = index()
  const merge = (): undefined => undefined
  expect(registerHidden(idx, wrapper('m5', 'name'), merge)).toBe('added')
  expect(registerHidden(idx, wrapper('a1', 'name'), merge)).toBe('exists')
  expect(idx.byName.get('name')!.id).toBe('a1') // smaller id takes the name
  expect(registerHidden(idx, wrapper('z9', 'name'), merge)).toBe('exists')
  expect(idx.byName.get('name')!.id).toBe('a1')
})

test('remote add keeps the minimum id and warns on a name conflict', () => {
  const idx = index()
  expect(applyRemoteAdded(idx, wrapper('m5', 'name')).warning).toBeUndefined()
  const { warning } = applyRemoteAdded(idx, wrapper('a1', 'name'))
  expect(warning).toMatch(/exists locally/)
  expect(idx.byName.get('name')!.id).toBe('a1')
})

test('remote modify replaces by id, warns on renames and keeps the old name working', () => {
  const idx = index()
  applyRemoteAdded(idx, wrapper('a1', 'old_name', { v: 1 }))
  expect(applyRemoteModified(idx, wrapper('a1', 'old_name', { v: 2 })).warning).toBeUndefined()
  expect(idx.byName.get('old_name')!.item).toEqual({ v: 2 })
  const { warning } = applyRemoteModified(idx, wrapper('a1', 'new_name', { v: 3 }))
  expect(warning).toMatch(/new name new_name/)
  expect(idx.byName.get('new_name')!.item).toEqual({ v: 3 })
  expect(idx.byName.has('old_name')).toBe(true) // stale entry retained until reload, as before
  expect(applyRemoteModified(idx, wrapper('zz', 'other')).warning).toMatch(/missing locally/)
})

test('removal reassigns the name to the minimum-id duplicate', () => {
  const idx = index()
  applyRemoteAdded(idx, wrapper('a1', 'name'))
  applyRemoteAdded(idx, wrapper('b2', 'name'))
  applyRemoteAdded(idx, wrapper('c3', 'name'))
  expect(idx.byName.get('name')!.id).toBe('a1')
  expect(removeHidden(idx, 'a1').removed!.id).toBe('a1')
  expect(idx.byName.get('name')!.id).toBe('b2')
  expect(applyRemoteRemoved(idx, 'b2').removed!.id).toBe('b2')
  expect(idx.byName.get('name')!.id).toBe('c3')
  expect(applyRemoteRemoved(idx, 'gone').removed).toBeUndefined() // local deletes echo back
})

test('adoption settlement re-keys to the persistent id and restores the minimum-id invariant', () => {
  const idx = index()
  const pending: HiddenWrapper = { id: 'temp1', name: 'name', item: { v: 1 }, pending_create: true, adopt_id: null }
  idx.byId.set(pending.id, pending)
  idx.byName.set(pending.name, pending)
  const merge = (): undefined => undefined
  // callers register server documents in ASCENDING id order (see saveHiddenItem/secret.ts), so
  // the pending create adopts the minimum-id duplicate; later duplicates are retained
  expect(registerHidden(idx, wrapper('a1', 'name'), merge)).toBe('adopted')
  expect(pending.adopt_id).toBe('a1')
  expect(registerHidden(idx, wrapper('z9', 'name'), merge)).toBe('exists')
  finalizeAdoption(idx, pending)
  expect(pending.id).toBe('a1')
  expect(pending.pending_create).toBeNull()
  expect(idx.byId.get('a1')).toBe(pending)
  expect(idx.byId.has('temp1')).toBe(false)
  expect(idx.byName.get('name')).toBe(pending) // a1 is the minimum id, the invariant holds
})

test('a failed fresh create with a retained remote duplicate promotes it instead of losing the name', () => {
  const idx = index()
  const pending: HiddenWrapper = { id: 'temp1', name: 'name', item: {}, pending_create: true, adopt_id: null }
  idx.byId.set(pending.id, pending)
  idx.byName.set(pending.name, pending)
  // a remote same-name document arrives while the create is pending: retained, not displacing
  applyRemoteAdded(idx, wrapper('r5', 'name'))
  expect(idx.byName.get('name')).toBe(pending)
  // the create fails: removal must promote the retained remote wrapper, so the next save
  // UPDATES it instead of creating another duplicate
  expect(removeHidden(idx, 'temp1').removed).toBe(pending)
  expect(idx.byName.get('name')!.id).toBe('r5')
})

test('current-state invalidity: non-canonical duplicates and ownerless canonical stores, transitional wrappers skipped', () => {
  const index = { byId: new Map(), byName: new Map(), quarantined: new Set<string>() }
  const canonical = { id: 'a1', name: 'global_store_x', item: {} }
  const duplicate = { id: 'b2', name: 'global_store_x', item: {} } // retained, not the holder
  const orphan = { id: 'c3', name: 'global_store_gone', item: {} } // canonical but owner missing
  const pending = { id: 'd4', name: 'n', item: {}, pending_create: true } // settlement in flight
  const other = { id: 'e5', name: 'not_a_store', item: {} } // canonical non-store: valid
  for (const w of [canonical, duplicate, orphan, pending, other]) index.byId.set(w.id, w)
  index.byName.set('global_store_x', canonical)
  index.byName.set('global_store_gone', orphan)
  index.byName.set('n', pending)
  index.byName.set('not_a_store', other)
  const invalid = classifyInvalidHidden(index, id => id == 'x')
  expect(invalid).toEqual([
    { wrapper: duplicate, reason: 'duplicate' },
    { wrapper: orphan, reason: 'orphaned' },
  ])
  // a remote rename to a unique name revalidates the record: the old startup classification
  // must not survive recomputation (round-8 finding: stale candidates deleted renamed documents)
  index.byId.set('b2', { id: 'b2', name: 'renamed_unique', item: {} })
  index.byName.set('renamed_unique', index.byId.get('b2')!)
  expect(classifyInvalidHidden(index, id => id == 'x')).toEqual([{ wrapper: orphan, reason: 'orphaned' }])
  // an owner arriving revalidates the store the same way
  expect(classifyInvalidHidden(index, () => true)).toEqual([])
})

test('canonical selection is code-unit ordered, so mixed-case ids agree everywhere', () => {
  // round-10 finding 9: registration in secret.ts ordered by localeCompare while the index
  // selects the minimum id with compareIds. mixed-case firestore ids order DIFFERENTLY under a
  // locale collator ('B' < 'a' by code unit, 'a' < 'B' by locale), so the two disagreed and one
  // record could be adopted while another was retained as the canonical holder
  expect(compareIds('B1', 'a1') < 0).toBe(true) // code-unit: uppercase first
  expect('B1'.localeCompare('a1') < 0).toBe(false) // locale: the opposite
  const index = { byId: new Map(), byName: new Map(), quarantined: new Set<string>() }
  const upper = { id: 'B1', name: 'n', item: {} }
  const lower = { id: 'a1', name: 'n', item: {} }
  // arriving in either order, the SAME record wins the name
  applyRemoteAdded(index, lower)
  applyRemoteAdded(index, upper)
  expect(index.byName.get('n')).toBe(upper)
  const reversed = { byId: new Map(), byName: new Map(), quarantined: new Set<string>() }
  applyRemoteAdded(reversed, upper)
  applyRemoteAdded(reversed, lower)
  expect(reversed.byName.get('n')).toBe(upper)
})

test('quarantining a duplicate stops it being promoted when the canonical record is removed', () => {
  // the non-destructive replacement for deleting duplicates: a retained duplicate is the only
  // way a name resurrects old state, so it is dropped from the PROMOTABLE index instead of the
  // server (see quarantineNonCanonical)
  const index = { byId: new Map(), byName: new Map(), quarantined: new Set<string>() }
  const canonical = { id: 'a1', name: 'n', item: { current: true } }
  const duplicate = { id: 'b2', name: 'n', item: { ancient: true } }
  index.byId.set('a1', canonical)
  index.byId.set('b2', duplicate)
  index.byName.set('n', canonical)
  quarantineNonCanonical(index, [{ wrapper: duplicate, reason: 'duplicate' }])
  expect(index.byId.has('b2')).toBe(false) // no longer promotable ...
  expect(index.byName.get('n')).toBe(canonical) // ... and the canonical record is untouched
  // removing the canonical record now leaves the name empty rather than resurrecting old state
  removeHidden(index, 'a1')
  expect(index.byName.get('n')).toBeUndefined()
  // a CANONICAL record is never quarantined, whatever it is classified as
  const solo = { id: 'c3', name: 'm', item: {} }
  index.byId.set('c3', solo)
  index.byName.set('m', solo)
  quarantineNonCanonical(index, [{ wrapper: solo, reason: 'orphaned' }])
  expect(index.byId.get('c3')).toBe(solo)
})

test('quarantine survives an index adapter that is rebuilt on every call (as production is)', () => {
  // the production adapter is `() => ({ byId, byName, quarantined })` — a NEW object each call.
  // quarantine state attached lazily to that object was discarded immediately, so the whole
  // mechanism silently did nothing; the earlier test passed only because it reused one object
  const byId = new Map<string, any>()
  const byName = new Map<string, any>()
  const quarantined = new Set<string>()
  const index = () => ({ byId, byName, quarantined }) // rebuilt per call, exactly like production
  const canonical = { id: 'a1', name: 'n', item: { current: true } }
  const duplicate = { id: 'b2', name: 'n', item: { ancient: true } }
  byId.set('a1', canonical)
  byId.set('b2', duplicate)
  byName.set('n', canonical)
  quarantineNonCanonical(index(), [{ wrapper: duplicate, reason: 'duplicate' }])
  expect(isQuarantined(index(), 'b2')).toBe(true) // ... through a DIFFERENT adapter object

  // a redelivery of the quarantined record must not reinstate it, directly or by promotion
  applyRemoteModified(index(), { id: 'b2', name: 'n', item: { ancient: true } })
  applyRemoteAdded(index(), { id: 'b2', name: 'n', item: { ancient: true } })
  expect(index().byId.has('b2')).toBe(false)
  removeHidden(index(), 'a1') // the canonical record goes away
  expect(index().byName.get('n')).toBeUndefined() // no promotion of the quarantined duplicate

  // a pending create for the name must not adopt it either
  const pending = { id: 'temp1', name: 'n', item: {}, pending_create: true }
  byId.set('temp1', pending)
  byName.set('n', pending)
  expect(registerHidden(index(), { id: 'b2', name: 'n', item: { ancient: true } }, () => {})).toBe('quarantined')
  expect(pending.item).toEqual({})

  // but a genuine server REMOVAL of that document releases it: an id created again later is a
  // new record, and the session's judgement about the old one no longer applies
  removeHidden(index(), 'b2')
  expect(isQuarantined(index(), 'b2')).toBe(false)
})

// round-34 stage 1: an adoption's merge is only sound against the document state it saw, so every
// transition that replaces that document must invalidate it (see invalidateAdopters)

const adopting = (idx: HiddenIndex, target: HiddenWrapper, local: any) => {
  // a pending create that claimed the name, then found `target` and merged its state underneath
  const pending: HiddenWrapper = { id: 'temp1', name: target.name, item: local, pending_create: true, adopt_id: null }
  idx.byId.set('temp1', pending)
  idx.byName.set(target.name, pending)
  // the real merge is _.defaultsDeep(pending.item, found.item), which MUTATES pending.item
  const merge = (p: HiddenWrapper, f: HiddenWrapper): undefined => {
    for (const k of Object.keys(f.item)) if (!(k in p.item)) p.item[k] = f.item[k]
  }
  expect(registerHidden(idx, target, merge)).toBe('adopted')
  expect(pending.adopt_id).toBe(target.id)
  return pending
}

test('a same-id replacement of the adoption target invalidates the adoption', async () => {
  // THE SCHEDULE FROM REVIEW ROUND 34: v1 is adopted and merged; v2 replaces it same-id/same-name
  // and fully applies before the write retries. defaultsDeep will not overwrite the keys v1 already
  // filled in, so a retry that kept its pointer would settle v1's values over v2's, silently
  for (const [label, apply] of [
    ['modify', (idx: HiddenIndex) => applyRemoteModified(idx, wrapper('a1', 'name', { x: 'v2' }))],
    ['add', (idx: HiddenIndex) => applyRemoteAdded(idx, wrapper('a1', 'name', { x: 'v2' }))],
    ['remove', (idx: HiddenIndex) => removeHidden(idx, 'a1')],
  ] as const) {
    const idx = index()
    const pending = adopting(idx, wrapper('a1', 'name', { x: 'v1' }), { mine: 1 })
    expect(pending.item, `${label}: merged v1`).toEqual({ mine: 1, x: 'v1' })
    apply(idx)
    expect(pending.adopt_id, `${label} invalidates the adoption`).toBe(null)
  }
})

test('a same-name re-registration invalidates the old adoption and FRESHLY re-adopts', async () => {
  // round 35: invalidation runs at ENTRY, before any branch, so the pending wrapper's cleared
  // adopt_id makes it eligible to adopt again — the stale merge is discarded in favor of a fresh
  // one against the arriving state. (the fresh merge REBASES from unmerged local intent in stage
  // 1b; the reducer's half is invalidate-then-readopt with the merge callback invoked again)
  const idx = index()
  let merges = 0
  const pending: HiddenWrapper = { id: 'temp1', name: 'name', item: { mine: 1 }, pending_create: true, adopt_id: null }
  idx.byId.set('temp1', pending)
  idx.byName.set('name', pending)
  const merge = () => void merges++
  expect(registerHidden(idx, wrapper('a1', 'name', { x: 'v1' }), merge)).toBe('adopted')
  expect([pending.adopt_id, merges]).toEqual(['a1', 1])
  expect(registerHidden(idx, wrapper('a1', 'name', { x: 'v2' }), merge)).toBe('adopted')
  expect(pending.adopt_id, 'freshly re-adopted').toBe('a1')
  expect(merges, 'the merge ran AGAIN, against the arriving state').toBe(2)
})

test('re-registration under a NEW name still invalidates an adoption held under the old name', async () => {
  // the round-35 hole: re-registration of d1 under name B finds no byName[B], takes the 'added'
  // branch, and a branch-local invalidation would never run — leaving the old adopter free to
  // write name A's stale merge back to d1
  const idx = index()
  const pending: HiddenWrapper = { id: 'temp1', name: 'A', item: { mine: 1 }, pending_create: true, adopt_id: null }
  idx.byId.set('temp1', pending)
  idx.byName.set('A', pending)
  expect(
    registerHidden(idx, wrapper('d1', 'A', { x: 1 }), (p, f) => Object.assign(p.item, { ...f.item, ...p.item }))
  ).toBe('adopted')
  expect(pending.adopt_id).toBe('d1')
  // d1 arrives again under name B: the 'added' branch (no byName[B]) must still invalidate
  expect(registerHidden(idx, wrapper('d1', 'B', { x: 2 }), () => {})).toBe('added')
  expect(pending.adopt_id, 'the old-name adopter cannot keep writing d1').toBe(null)

  // ... and the 'adopted' branch analogue: d1 re-registers under name C that ANOTHER pending owns
  const other: HiddenWrapper = { id: 'temp2', name: 'C', item: {}, pending_create: true, adopt_id: null }
  idx.byId.set('temp2', other)
  idx.byName.set('C', other)
  pending.adopt_id = 'd1' // re-arm the stale pointer
  expect(registerHidden(idx, wrapper('d1', 'C', { y: 1 }), () => {})).toBe('adopted')
  expect(other.adopt_id, 'the C-name pending adopts the arrival').toBe('d1')
  expect(pending.adopt_id, 'the stale A-name adopter is invalidated by the same entry').toBe(null)
})

test('a rename of the adoption target invalidates it too', async () => {
  // a rename arrives as a modify carrying a different name: the adopter chose this document for a
  // name it no longer holds
  const idx = index()
  const pending = adopting(idx, wrapper('a1', 'name', { x: 'v1' }), { mine: 1 })
  applyRemoteModified(idx, wrapper('a1', 'renamed', { x: 'v1' }))
  expect(pending.adopt_id).toBe(null)
})

test('an unrelated document does not invalidate an adoption', async () => {
  const idx = index()
  const pending = adopting(idx, wrapper('a1', 'name', { x: 'v1' }), { mine: 1 })
  applyRemoteModified(idx, wrapper('b2', 'other', { y: 1 }))
  removeHidden(idx, 'b2')
  expect(pending.adopt_id, 'still adopting its own target').toBe('a1')
})

test('invalidateAdopters finds adopters that are absent from byId as targets', async () => {
  // an adoption target is NOT byId.get(id) -- it is absent until finalization -- so the scan is
  // over adopt_id pointers, not over the id being transitioned
  const idx = index()
  const one: HiddenWrapper = { id: 't1', name: 'n1', item: {}, pending_create: true, adopt_id: 'srv' }
  const two: HiddenWrapper = { id: 't2', name: 'n2', item: {}, pending_create: true, adopt_id: 'other' }
  idx.byId.set('t1', one)
  idx.byId.set('t2', two)
  expect(idx.byId.has('srv'), 'the target is not in the index').toBe(false)
  invalidateAdopters(idx, 'srv')
  expect([one.adopt_id, two.adopt_id]).toEqual([null, 'other'])
})

// /_gc candidate projection and preview intersection (src/hidden_gc.ts; reviews 129-130).
// rows arrive PARSED (id, name) from the coordinated scan, which fails closed on indeterminate
// rows and excludes admitted ids (pinned in hidden_scan.spec.ts) -- that is why no unreadable
// row can reach this projection
import {
  ALIVE_MARGIN,
  GC_DUPLICATE_CONFIRM_NOTICE,
  LIVE,
  OWED_STORE_CLEANUPS_KEY,
  START_MARGIN,
  addOwedStoreCleanup,
  formatGcEmptyAlert,
  formatGcPreview,
  formatGcSummary,
  formatLocalHourMinute,
  formatLocalMinute,
  retryAfterMinute,
  gcCandidates,
  gcDuplicates,
  gcEvaluateDuplicatesLocal,
  gcExtraDeleteDecision,
  gcIntersect,
  gcIntersectDuplicates,
  gcResolveDuplicateWindows,
  hasUnsafeInteger,
  owedCleanupVerdict,
  owedStoreCleanupsForUser,
  parseOwedStoreCleanups,
  readOwedStoreCleanups,
  removeOwedStoreCleanups,
  sameHiddenContent,
  updateOwedStoreCleanups,
  type GcDuplicate,
  type GcDuplicateTarget,
  type GcExtraDecision,
  type GcExtraDoc,
  type GcInstance,
  type GcKeptDuplicate,
  type GcLocalHolder,
  type GcScanRow,
  type GcWindow,
  type OwedCleanupOutcome,
  type OwedCleanupStorage,
  type OwedCleanupVerdict,
} from '../../src/hidden_gc.js'

test('gc candidates: unique canonical ownerless stores only', () => {
  const rows = [
    { id: 'a1', name: 'global_store_gone' }, // unique orphan: candidate
    { id: 'b1', name: 'global_store_alive' }, // owner exists: revalidated, not a candidate
    { id: 'c1', name: 'global_store_dup' }, // duplicate-name group: excluded entirely
    { id: 'c2', name: 'global_store_dup' },
    { id: 'd1', name: 'not_a_store' }, // non-store hidden record: never a candidate
  ]
  expect(gcCandidates(rows, id => id == 'alive')).toEqual([{ id: 'a1', name: 'global_store_gone' }])
  // owner ARRIVAL revalidates: the same rows with the owner now present select nothing
  expect(gcCandidates(rows, () => true)).toEqual([])
})

test('gc intersection: the modal authorizes an exact (id, name) preview', () => {
  const preview = [
    { id: 'a1', name: 'global_store_x' },
    { id: 'b1', name: 'global_store_y' },
  ]
  const execution = [
    { id: 'a1', name: 'global_store_RENAMED' }, // same id, different name: misses
    { id: 'b1', name: 'global_store_y' }, // exact match: targeted
    { id: 'c1', name: 'global_store_new' }, // appeared while the modal was open: not previewed
  ]
  expect(gcIntersect(preview, execution)).toEqual([{ id: 'b1', name: 'global_store_y' }])
})

test('gc duplicates: names larger-id duplicates of any name in compareIds order without excluding any window holder, and gcCandidates stays unchanged', () => {
  const rows = [
    // unique names give nothing
    { id: 'u1', name: 'global_store_only', wrapper: { id: 'u1', name: 'global_store_only', item: { v: 1 } } },
    { id: 'u2', name: 'unique_non_store', wrapper: { id: 'u2', name: 'unique_non_store', item: { v: 1 } } },
    // pair with identical content (different object key order, unsorted input order)
    { id: 'p2', name: 'global_store_same', wrapper: { id: 'p2', name: 'global_store_same', item: { b: 2, a: 1 } } },
    { id: 'p1', name: 'global_store_same', wrapper: { id: 'p1', name: 'global_store_same', item: { a: 1, b: 2 } } },
    // pair with differing content
    { id: 'd1', name: 'global_store_diff', wrapper: { id: 'd1', name: 'global_store_diff', item: { v: 'min' } } },
    { id: 'd2', name: 'global_store_diff', wrapper: { id: 'd2', name: 'global_store_diff', item: { v: 'other' } } },
    // group of three under one name: two duplicates, both naming the minimum id
    { id: 't3', name: 'global_store_tri', wrapper: { id: 't3', name: 'global_store_tri', item: { n: 2 } } },
    { id: 't1', name: 'global_store_tri', wrapper: { id: 't1', name: 'global_store_tri', item: { n: 1 } } },
    { id: 't2', name: 'global_store_tri', wrapper: { id: 't2', name: 'global_store_tri', item: { n: 1 } } },
    // non-global_store_* name is included
    { id: 'f2', name: 'focus', wrapper: { id: 'f2', name: 'focus', item: { index: 1 } } },
    { id: 'f1', name: 'focus', wrapper: { id: 'f1', name: 'focus', item: { index: 1 } } },
    // compareIds vs localeCompare: 'Zb' < 'aa' in UTF-16 code units, so 'Zb' is smallest and 'aa' is duplicate
    { id: 'aa', name: 'mixed_case', wrapper: { id: 'aa', name: 'mixed_case', item: { ok: true } } },
    { id: 'Zb', name: 'mixed_case', wrapper: { id: 'Zb', name: 'mixed_case', item: { ok: true } } },
  ]
  expect(gcDuplicates(rows)).toEqual([
    { id: 'p2', name: 'global_store_same', smallestId: 'p1', identical: true },
    { id: 'd2', name: 'global_store_diff', smallestId: 'd1', identical: false },
    { id: 't2', name: 'global_store_tri', smallestId: 't1', identical: true },
    { id: 't3', name: 'global_store_tri', smallestId: 't1', identical: false },
    { id: 'f2', name: 'focus', smallestId: 'f1', identical: true },
    { id: 'aa', name: 'mixed_case', smallestId: 'Zb', identical: true },
  ])
  // gcCandidates still excludes duplicated ownerless names so one run never deletes them
  expect(gcCandidates(rows.map(({ id, name }) => ({ id, name })), () => false)).toEqual([
    { id: 'u1', name: 'global_store_only' },
  ])
})

test('sameHiddenContent: compares parsed name and item directly across key order and nested ids', () => {
  expect(
    sameHiddenContent(
      { id: 'a1', name: 'x', item: { a: 1, b: [2, { id: 'nested', k: 3 }] } },
      { id: 'b2', name: 'x', item: { b: [2, { k: 3, id: 'nested' }], a: 1 } }
    )
  ).toBe(true)
  expect(sameHiddenContent({ id: 'a1', name: 'x', item: { id: 'one' } }, { id: 'b2', name: 'x', item: { id: 'two' } })).toBe(false)
  expect(sameHiddenContent({ id: 'a1', name: 'x', item: [1, 2] }, { id: 'b2', name: 'x', item: [2, 1] })).toBe(false)
  expect(sameHiddenContent({ id: 'a1', name: 'x', item: undefined }, { id: 'b2', name: 'x' })).toBe(true)
  expect(sameHiddenContent({ id: 'a1', name: 'x', item: {} }, { id: 'b2', name: 'x', item: undefined })).toBe(false)
  expect(sameHiddenContent({ id: 'a1', name: 'x', item: null }, { id: 'b2', name: 'x', item: {} })).toBe(false)
  expect(sameHiddenContent({ id: 'a1', name: 'x', item: { v: 1 } }, { id: 'b2', name: 'y', item: { v: 1 } })).toBe(false)
})

test('gc texts: exact master strings when there are no duplicates, and duplicate naming in preview, empty alert and summary', () => {
  const orphans = [
    { id: 'o1', name: 'global_store_gone1' },
    { id: 'o2', name: 'global_store_gone2' },
  ]
  const dups: GcDuplicate[] = [
    { id: 'b2', name: 'global_store_x', smallestId: 'a1', identical: true },
    { id: 'd2', name: 'focus', smallestId: 'd1', identical: false },
  ]
  // with NO duplicates, every text is character-for-character identical to master d1e7ecf
  expect(formatGcPreview(orphans, {})).toBe(
    'Permanently delete 2 orphaned hidden store record(s)?\n\n`global_store_gone1` (o1)  \n`global_store_gone2` (o2)'
  )
  expect(formatGcEmptyAlert('/_gc', [])).toBe('/_gc: no orphaned hidden store records found')
  expect(formatGcSummary('/_gc', { deleted: 2, previewed: 2, skipped: 0, duplicates: 0, failed: [] })).toBe(
    '/_gc: deleted 2 of 2 previewed'
  )
  expect(
    formatGcSummary('/_gc', { deleted: 1, previewed: 2, skipped: 1, duplicates: 0, failed: ['n (id): boom'] })
  ).toBe('/_gc: deleted 1 of 2 previewed, skipped 1 revalidated, FAILED 1: n (id): boom')
  // with duplicates, all three texts name/count them without claiming any record is "in use"
  const previewWithDups = formatGcPreview([orphans[0]], { left: dups })
  expect(previewWithDups).toBe(
    'Permanently delete 1 orphaned hidden store record(s)?\n\n' +
      '`global_store_gone1` (o1)\n\n' +
      'Not deleted: 2 duplicate hidden record(s):  \n' +
      '`global_store_x` (b2, smallest id: a1, identical)  \n' +
      '`focus` (d2, smallest id: d1, differs)'
  )
  expect(previewWithDups).not.toContain('in use')
  const emptyWithDups = formatGcEmptyAlert('/_gc', dups)
  expect(emptyWithDups).toBe(
    '/_gc: no eligible orphaned hidden store records found; ' +
      'not deleted: 2 duplicate hidden record(s):\n' +
      '`global_store_x` (b2, smallest id: a1, identical)\n' +
      '`focus` (d2, smallest id: d1, differs)'
  )
  expect(emptyWithDups).not.toContain('in use')
  expect(formatGcSummary('/_gc', { deleted: 1, previewed: 1, skipped: 0, duplicates: 2, failed: [] })).toBe(
    '/_gc: deleted 1 of 1 previewed, left 2 duplicate(s) alone'
  )
  expect(
    formatGcSummary('/_gc', { deleted: 1, previewed: 2, skipped: 1, duplicates: 2, failed: ['n (id): err'] })
  ).toBe('/_gc: deleted 1 of 2 previewed, skipped 1 revalidated, left 2 duplicate(s) alone, FAILED 1: n (id): err')
})

test('gc duplicate local evaluation (point 1): each reason, unsafe integers, write time, group rules, and local holders', () => {
  const row = (id: string, name: string, item: unknown, time?: unknown): GcScanRow => ({
    id,
    name,
    wrapper: { id, name, item },
    ...(time !== undefined ? { time } : {}),
  })
  // unsafe-integer boundary helper
  expect(hasUnsafeInteger({ a: Number.MAX_SAFE_INTEGER, b: -Number.MAX_SAFE_INTEGER, c: 1.5, d: [0, '9007199254740992'] })).toBe(false)
  expect(hasUnsafeInteger({ a: 9007199254740992 })).toBe(true)
  expect(hasUnsafeInteger({ nested: [{ n: -9007199254740992 }] })).toBe(true)
  expect(hasUnsafeInteger({ big: 1e20 })).toBe(true)

  const T1 = 1_700_000_000_000
  const T2 = 1_700_000_100_000

  // each Point 1 reason on its own group + eligible safe-integer/float pair + no-holder ownerless pair
  const rows: GcScanRow[] = [
    // differing pair
    row('d1', 'global_store_diff', { v: 1 }, T1),
    row('d2', 'global_store_diff', { v: 2 }, T2),
    // identical pair with an unsafe integer (2^53)
    row('u1', 'global_store_unsafe', { v: 9007199254740992 }, T1),
    row('u2', 'global_store_unsafe', { v: 9007199254740992 }, T2),
    // kept copy WITHOUT a write time changes nothing: larger-id copy still passes with its own time
    row('m1', 'global_store_kept_notime', { v: 1 }),
    row('m2', 'global_store_kept_notime', { v: 1 }, T2),
    // non-finite write time on the larger-id copy itself -> no-write-time
    row('n1', 'global_store_notime_row', { v: 1 }, T1),
    row('n2', 'global_store_notime_row', { v: 1 }, Number.NaN),
    // 3-record group: one identical row has time, another identical row lacks time, kept copy has a later time
    row('g1', 'global_store_tri_time', { v: 1 }, T2 + 9_999_999),
    row('g2', 'global_store_tri_time', { v: 1 }, T2),
    row('g3', 'global_store_tri_time', { v: 1 }),
    // eligible pair held by smallest id with a LATER time on the kept copy (safe boundary int + float allowed)
    row('ok1', 'global_store_ok', { safe: Number.MAX_SAFE_INTEGER, frac: 1.5 }, T2 + 5_000_000),
    row('ok2', 'global_store_ok', { frac: 1.5, safe: Number.MAX_SAFE_INTEGER }, T2),
    // eligible pair with NO holder (ownerless startup case)
    row('o1', 'global_store_ownerless', { v: 1 }, T1 - 5000),
    row('o2', 'global_store_ownerless', { v: 1 }, T1),
  ]
  const holders = new Map<string, GcLocalHolder>([
    ['global_store_ok', { id: 'ok1', pending_create: false, adopt_id: null }],
  ])
  const plan = gcEvaluateDuplicatesLocal(rows, name => holders.get(name))
  expect(plan.pending).toEqual([
    { id: 'm2', name: 'global_store_kept_notime', smallestId: 'm1', time: T2, startBound: null },
    { id: 'g2', name: 'global_store_tri_time', smallestId: 'g1', time: T2, startBound: T2 + 9_999_999 },
    { id: 'ok2', name: 'global_store_ok', smallestId: 'ok1', time: T2, startBound: T2 + 5_000_000 },
    { id: 'o2', name: 'global_store_ownerless', smallestId: 'o1', time: T1, startBound: T1 },
  ])
  expect(plan.minTime).toBe(T1)
  expect(plan.kept).toEqual([
    { id: 'd2', name: 'global_store_diff', smallestId: 'd1', identical: false, reason: { kind: 'differs' } },
    {
      id: 'u2',
      name: 'global_store_unsafe',
      smallestId: 'u1',
      identical: true,
      reason: { kind: 'unsafe-integer' },
    },
    {
      id: 'n2',
      name: 'global_store_notime_row',
      smallestId: 'n1',
      identical: true,
      reason: { kind: 'no-write-time' },
    },
    {
      id: 'g3',
      name: 'global_store_tri_time',
      smallestId: 'g1',
      identical: true,
      reason: { kind: 'no-write-time' },
    },
  ])

  // local-holder conflict rules on two-record and three-record groups
  const pair = [row('a1', 'global_store_x', { v: 1 }, T1), row('b2', 'global_store_x', { v: 1 }, T2)]
  expect(gcEvaluateDuplicatesLocal(pair, () => undefined).pending, 'no holder is no conflict').toHaveLength(1)
  expect(gcEvaluateDuplicatesLocal(pair, () => ({ id: 'a1' })).pending, 'settled smallest id is no conflict').toHaveLength(1)
  for (const [label, holder] of [
    ['holder uses larger id', { id: 'b2' }],
    ['holder is pending_create (even with smallest id)', { id: 'a1', pending_create: true }],
    ['holder has adopt_id (even with smallest id)', { id: 'a1', adopt_id: 'b2' }],
  ] as [string, GcLocalHolder][]) {
    const res = gcEvaluateDuplicatesLocal(pair, () => holder)
    expect(res.pending, label).toEqual([])
    expect(res.minTime, label).toBeNull()
    expect(res.kept, label).toEqual([
      { id: 'b2', name: 'global_store_x', smallestId: 'a1', identical: true, reason: { kind: 'local-holder' } },
    ])
  }

  // 3-record group: two identical copies, window holds b2 -> WHOLE group kept
  const triSame = [
    row('a1', 'global_store_tri', { v: 1 }, T1),
    row('b2', 'global_store_tri', { v: 1 }, T1 + 1000),
    row('c3', 'global_store_tri', { v: 1 }, T2),
  ]
  const triSameConflict = gcEvaluateDuplicatesLocal(triSame, () => ({ id: 'b2' }))
  expect(triSameConflict.pending).toEqual([])
  expect(triSameConflict.kept).toEqual([
    { id: 'b2', name: 'global_store_tri', smallestId: 'a1', identical: true, reason: { kind: 'local-holder' } },
    { id: 'c3', name: 'global_store_tri', smallestId: 'a1', identical: true, reason: { kind: 'local-holder' } },
  ])

  // 3-record group: b2 identical, c3 differs, window holds c3 -> b2 kept (local-holder), c3 named differs
  const triMixed = [
    row('a1', 'global_store_mix', { v: 1 }, T1),
    row('b2', 'global_store_mix', { v: 1 }, T1 + 1000),
    row('c3', 'global_store_mix', { v: 2 }, T2),
  ]
  const triMixConflict = gcEvaluateDuplicatesLocal(triMixed, () => ({ id: 'c3' }))
  expect(triMixConflict.pending).toEqual([])
  expect(triMixConflict.kept).toEqual([
    { id: 'b2', name: 'global_store_mix', smallestId: 'a1', identical: true, reason: { kind: 'local-holder' } },
    { id: 'c3', name: 'global_store_mix', smallestId: 'a1', identical: false, reason: { kind: 'differs' } },
  ])
  // with settled smallest holder a1: b2 becomes pending using its OWN time (T1+1000, not c3's T2), c3 differs
  const triMixOk = gcEvaluateDuplicatesLocal(triMixed, () => ({ id: 'a1' }))
  expect(triMixOk.pending).toEqual([{ id: 'b2', name: 'global_store_mix', smallestId: 'a1', time: T1 + 1000, startBound: T1 + 1000 }])
  expect(triMixOk.kept).toEqual([
    { id: 'c3', name: 'global_store_mix', smallestId: 'a1', identical: false, reason: { kind: 'differs' } },
  ])
})

test('gc duplicate window resolution (point 2): boundaries of START_MARGIN, ALIVE_MARGIN and LIVE, self exclusion, missing init_time, failed read, and multiple groups', () => {
  expect(START_MARGIN).toBe(10 * 60 * 1000)
  expect(ALIVE_MARGIN).toBe(5 * 60 * 1000)
  expect(LIVE).toBe(5 * 60 * 1000)

  const NOW = 1_700_100_000_000
  const PAIR = NOW - 60 * 60 * 1000 // 1 hour ago
  const makePairPlan = (pairTime = PAIR, name = 'global_store_x') =>
    gcEvaluateDuplicatesLocal([
      { id: 'a1', name, wrapper: { id: 'a1', name, item: { v: 1 } }, time: pairTime - 1000 },
      { id: 'b2', name, wrapper: { id: 'b2', name, item: { v: 1 } }, time: pairTime },
    ])

  // START_MARGIN boundaries (with update_time well inside relevant + closed)
  const startIn: GcInstance = {
    id: 'u-start-in',
    init_time: PAIR + START_MARGIN,
    update_time: PAIR + START_MARGIN + 1000,
    device_name: 'start-in',
  }
  const startOut: GcInstance = {
    id: 'u-start-out',
    init_time: PAIR + START_MARGIN + 1,
    update_time: PAIR + START_MARGIN + 1000,
    device_name: 'start-out',
  }
  expect(
    gcResolveDuplicateWindows(makePairPlan(), { ok: true, instances: [startIn, startOut] }, { now: NOW }).targets[0]
      .hintWindows.map(w => w.id),
    'init_time <= max(row.time, kept.time) + START_MARGIN inclusive'
  ).toEqual(['u-start-in'])

  // ALIVE_MARGIN boundaries (with init_time well before pairTime, older)
  const aliveIn: GcInstance = {
    id: 'u-alive-in',
    init_time: PAIR - 30 * 60 * 1000,
    update_time: PAIR - ALIVE_MARGIN,
    device_name: 'alive-in',
  }
  const aliveOut: GcInstance = {
    id: 'u-alive-out',
    init_time: PAIR - 30 * 60 * 1000,
    update_time: PAIR - ALIVE_MARGIN - 1,
    device_name: 'alive-out',
  }
  expect(
    gcResolveDuplicateWindows(makePairPlan(), { ok: true, instances: [aliveIn, aliveOut] }, { now: NOW }).targets[0]
      .hintWindows.map(w => w.id),
    'update_time >= row.time - ALIVE_MARGIN inclusive'
  ).toEqual(['u-alive-in'])

  // LIVE boundaries (relevant window at exact boundary vs 1ms older)
  const liveRecent: GcInstance = {
    id: 'u-live-at',
    init_time: PAIR - 1000,
    update_time: NOW - LIVE,
    device_name: 'live-at',
  }
  const liveOlder: GcInstance = {
    id: 'u-live-past',
    init_time: PAIR - 1000,
    update_time: NOW - LIVE - 1,
    device_name: 'live-past',
  }
  const resRecent = gcResolveDuplicateWindows(
    makePairPlan(),
    { ok: true, instances: [liveRecent, liveOlder] },
    { now: NOW }
  )
  expect(resRecent.targets, 'update_time >= now - LIVE keeps group').toEqual([])
  expect(resRecent.left).toEqual([
    {
      id: 'b2',
      name: 'global_store_x',
      smallestId: 'a1',
      identical: true,
      reason: {
        kind: 'seen-recently',
        windows: [{ id: 'u-live-at', deviceName: 'live-at', initTime: PAIR - 1000, updateTime: NOW - LIVE }],
      },
    },
  ])
  const resOlder = gcResolveDuplicateWindows(makePairPlan(), { ok: true, instances: [liveOlder] }, { now: NOW })
  expect(resOlder.left).toEqual([])
  expect(resOlder.targets[0].hintWindows).toEqual([
    { id: 'u-live-past', deviceName: 'live-past', initTime: PAIR - 1000, updateTime: NOW - LIVE - 1 },
  ])

  // this window's own record is left out even when relevant and recent
  const selfRec: GcInstance = {
    id: 'u-self',
    init_time: PAIR - 5000,
    update_time: NOW,
    device_name: 'this-mac',
  }
  const resSelf = gcResolveDuplicateWindows(
    makePairPlan(),
    { ok: true, instances: [selfRec] },
    { selfInstanceId: 'u-self', now: NOW }
  )
  expect(resSelf.left).toEqual([])
  expect(resSelf.targets).toEqual([{ id: 'b2', name: 'global_store_x', keptId: 'a1', time: PAIR, hintWindows: [] }])

  // record without finite init_time counts as started before (both older hint and seen-recently)
  const noInitOlder: GcInstance = { id: 'u-noinit-c', update_time: PAIR, device_name: null }
  const noInitRecent: GcInstance = { id: 'u-noinit-r', init_time: Number.NaN, update_time: NOW, device_name: 'mystery' }
  expect(
    gcResolveDuplicateWindows(makePairPlan(), { ok: true, instances: [noInitOlder] }, { now: NOW }).targets[0]
      .hintWindows
  ).toEqual([{ id: 'u-noinit-c', deviceName: null, initTime: null, updateTime: PAIR }])
  expect(
    gcResolveDuplicateWindows(makePairPlan(), { ok: true, instances: [noInitRecent] }, { now: NOW }).left[0].reason
  ).toEqual({
    kind: 'seen-recently',
    windows: [{ id: 'u-noinit-r', deviceName: 'mystery', initTime: null, updateTime: NOW }],
  })

  // failed instance read keeps pending groups with instances-unavailable while preserving earlier kept reasons
  const multiPlan = gcEvaluateDuplicatesLocal([
    { id: 'a1', name: 'global_store_old', wrapper: { id: 'a1', name: 'global_store_old', item: { v: 1 } }, time: NOW - 6 * 3600_000 },
    { id: 'a2', name: 'global_store_old', wrapper: { id: 'a2', name: 'global_store_old', item: { v: 1 } }, time: NOW - 6 * 3600_000 },
    { id: 'd1', name: 'global_store_diff', wrapper: { id: 'd1', name: 'global_store_diff', item: { v: 1 } }, time: NOW - 5 * 3600_000 },
    { id: 'd2', name: 'global_store_diff', wrapper: { id: 'd2', name: 'global_store_diff', item: { v: 2 } }, time: NOW - 5 * 3600_000 },
    { id: 'r1', name: 'global_store_new', wrapper: { id: 'r1', name: 'global_store_new', item: { v: 1 } }, time: NOW - 4 * 3600_000 },
    { id: 'r2', name: 'global_store_new', wrapper: { id: 'r2', name: 'global_store_new', item: { v: 1 } }, time: NOW - 4 * 3600_000 },
  ])
  const failedRead = gcResolveDuplicateWindows(multiPlan, { ok: false }, { now: NOW })
  expect(failedRead.targets).toEqual([])
  expect(failedRead.left.map(d => `${d.id}:${d.reason.kind}`)).toEqual([
    'a2:instances-unavailable',
    'd2:differs',
    'r2:instances-unavailable',
  ])

  // several groups with different times: each judged against its own bounds
  const instOldHint: GcInstance = {
    id: 'u-old-hint',
    init_time: NOW - 6 * 3600_000 - 20 * 60_000,
    update_time: NOW - 6 * 3600_000 + 2 * 60_000,
    device_name: 'old-laptop',
  }
  const instNewRecent: GcInstance = {
    id: 'u-new-recent',
    init_time: NOW - 4 * 3600_000 - 20 * 60_000,
    update_time: NOW - 10_000,
    device_name: 'new-desktop',
  }
  const multiRes = gcResolveDuplicateWindows(
    multiPlan,
    { ok: true, instances: [instOldHint, instNewRecent] },
    { now: NOW }
  )
  expect(multiRes.targets).toEqual([
    {
      id: 'a2',
      name: 'global_store_old',
      keptId: 'a1',
      time: NOW - 6 * 3600_000,
      hintWindows: [
        {
          id: 'u-old-hint',
          deviceName: 'old-laptop',
          initTime: instOldHint.init_time as number,
          updateTime: instOldHint.update_time as number,
        },
      ],
    },
  ])
  expect(multiRes.left.map(d => `${d.id}:${d.reason.kind}`)).toEqual(['d2:differs', 'r2:seen-recently'])

  // second order (review 0 blocking 1): Z was built offline 20m ago while kept A was written now;
  // window P started 1m ago (after Z.time + START_MARGIN, before A.time) and beats now -> kept!
  // AND a later kept.time only widens the upper bound (never drops an older hint window at Z.time)
  const secondOrderPlan = gcEvaluateDuplicatesLocal([
    { id: 'A', name: 'global_store_order2', wrapper: { id: 'A', name: 'global_store_order2', item: { x: 1 } }, time: NOW },
    { id: 'Z', name: 'global_store_order2', wrapper: { id: 'Z', name: 'global_store_order2', item: { x: 1 } }, time: NOW - 20 * 60_000 },
  ])
  const pSecondOrder: GcInstance = {
    id: 'u-p-order2',
    init_time: NOW - 60_000,
    update_time: NOW,
    device_name: 'p-online',
  }
  const xOldHint: GcInstance = {
    id: 'u-x-old',
    init_time: NOW - 25 * 60_000,
    update_time: NOW - 19 * 60_000,
    device_name: 'x-offline',
  }
  const order2Running = gcResolveDuplicateWindows(
    secondOrderPlan,
    { ok: true, instances: [xOldHint, pSecondOrder] },
    { now: NOW }
  )
  expect(order2Running.targets, 'second-order window P keeps Z while beating').toEqual([])
  expect(order2Running.left[0].reason).toEqual({
    kind: 'seen-recently',
    windows: [{ id: 'u-p-order2', deviceName: 'p-online', initTime: NOW - 60_000, updateTime: NOW }],
  })
  // when P is not present, xOldHint is STILL included (later kept.time did NOT move the lower bound)
  const order2Hint = gcResolveDuplicateWindows(
    secondOrderPlan,
    { ok: true, instances: [xOldHint] },
    { now: NOW }
  )
  expect(order2Hint.targets.map(t => t.hintWindows.map(w => w.id))).toEqual([['u-x-old']])

  // kept copy WITHOUT a finite time gives NO upper bound on init_time (every other window with
  // update_time >= row.time - ALIVE_MARGIN passes, both recent and older)
  const keptMissingPlan = gcEvaluateDuplicatesLocal([
    { id: 'km1', name: 'global_store_kept_missing', wrapper: { id: 'km1', name: 'global_store_kept_missing', item: { v: 1 } } },
    { id: 'km2', name: 'global_store_kept_missing', wrapper: { id: 'km2', name: 'global_store_kept_missing', item: { v: 1 } }, time: PAIR },
  ])
  const winLateRecent: GcInstance = {
    id: 'u-late-recent',
    init_time: NOW - 2 * 60_000,
    update_time: NOW - 1000,
    device_name: 'late-live',
  }
  const winLateOlder: GcInstance = {
    id: 'u-late-older',
    init_time: PAIR + START_MARGIN + 60_000,
    update_time: PAIR + START_MARGIN + 120_000,
    device_name: 'late-older',
  }
  expect(
    gcResolveDuplicateWindows(keptMissingPlan, { ok: true, instances: [winLateRecent] }, { now: NOW }).left[0].reason.kind,
    'kept without time has no upper bound: late recent window keeps group'
  ).toBe('seen-recently')
  expect(
    gcResolveDuplicateWindows(keptMissingPlan, { ok: true, instances: [winLateOlder] }, { now: NOW }).targets[0]
      .hintWindows.map(w => w.id),
    'kept without time has no upper bound: late older window appears in hint list'
  ).toEqual(['u-late-older'])

  // post-instance-read local-holder recheck (hardening): a holder that became conflicting during
  // the instance read moves the group out of targets into left with reason 'local-holder'
  const recheckRes = gcResolveDuplicateWindows(
    makePairPlan(),
    { ok: true, instances: [] },
    { now: NOW, holderFor: () => ({ id: 'b2' }) }
  )
  expect(recheckRes.targets).toEqual([])
  expect(recheckRes.left).toEqual([
    { id: 'b2', name: 'global_store_x', smallestId: 'a1', identical: true, reason: { kind: 'local-holder' } },
  ])

  // group of three whose two larger rows have DIFFERENT times (t2 at -6h, t3 at -4h, kept at -6h):
  // a window relevant to ONLY one of them still keeps BOTH (if recent) or is listed for BOTH (if older)
  const T_OLD = NOW - 6 * 3600_000
  const T_NEW = NOW - 4 * 3600_000
  const triDiffTimesPlan = gcEvaluateDuplicatesLocal([
    { id: 't1', name: 'global_store_tri_times', wrapper: { id: 't1', name: 'global_store_tri_times', item: { v: 1 } }, time: T_OLD },
    { id: 't2', name: 'global_store_tri_times', wrapper: { id: 't2', name: 'global_store_tri_times', item: { v: 1 } }, time: T_OLD },
    { id: 't3', name: 'global_store_tri_times', wrapper: { id: 't3', name: 'global_store_tri_times', item: { v: 1 } }, time: T_NEW },
  ])
  expect(triDiffTimesPlan.minTime).toBe(T_OLD)
  const hintOldOnly: GcInstance = {
    id: 'u-tri-old-hint',
    init_time: T_OLD - 15 * 60_000,
    update_time: T_OLD + 60_000,
    device_name: 'tri-old',
  }
  const hintNewOnly: GcInstance = {
    id: 'u-tri-new-hint',
    init_time: T_NEW - 15 * 60_000,
    update_time: T_NEW + 60_000,
    device_name: 'tri-new',
  }
  const recentNewOnly: GcInstance = {
    id: 'u-tri-new-recent',
    init_time: T_NEW - 15 * 60_000,
    update_time: NOW - 5000,
    device_name: 'tri-recent',
  }
  // recent window relevant ONLY to t3 keeps BOTH t2 and t3
  const triRecentRes = gcResolveDuplicateWindows(
    triDiffTimesPlan,
    { ok: true, instances: [hintOldOnly, recentNewOnly] },
    { now: NOW }
  )
  expect(triRecentRes.targets, 'recent window on t3 keeps both t2 and t3').toEqual([])
  expect(triRecentRes.left.map(d => d.id)).toEqual(['t2', 't3'])
  expect(triRecentRes.left.map(d => d.reason)).toEqual([
    {
      kind: 'seen-recently',
      windows: [
        {
          id: 'u-tri-new-recent',
          deviceName: 'tri-recent',
          initTime: recentNewOnly.init_time as number,
          updateTime: recentNewOnly.update_time as number,
        },
      ],
    },
    {
      kind: 'seen-recently',
      windows: [
        {
          id: 'u-tri-new-recent',
          deviceName: 'tri-recent',
          initTime: recentNewOnly.init_time as number,
          updateTime: recentNewOnly.update_time as number,
        },
      ],
    },
  ])
  // older hint window relevant ONLY to t2 is listed for BOTH t2 and t3
  const triHintOneRes = gcResolveDuplicateWindows(
    triDiffTimesPlan,
    { ok: true, instances: [hintOldOnly] },
    { now: NOW }
  )
  expect(triHintOneRes.left).toEqual([])
  expect(triHintOneRes.targets.map(t => ({ id: t.id, hints: t.hintWindows.map(w => w.id) }))).toEqual([
    { id: 't2', hints: ['u-tri-old-hint'] },
    { id: 't3', hints: ['u-tri-old-hint'] },
  ])
  // older hint windows relevant to t2 only and t3 only form the union for BOTH
  const triHintUnionRes = gcResolveDuplicateWindows(
    triDiffTimesPlan,
    { ok: true, instances: [hintOldOnly, hintNewOnly] },
    { now: NOW }
  )
  expect(triHintUnionRes.targets.map(t => ({ id: t.id, hints: t.hintWindows.map(w => w.id) }))).toEqual([
    { id: 't2', hints: ['u-tri-new-hint', 'u-tri-old-hint'] },
    { id: 't3', hints: ['u-tri-new-hint', 'u-tri-old-hint'] },
  ])
})

test('gc duplicate window limit (first order): a record whose last beat is older than ALIVE_MARGIN before the copy time is not seen', () => {
  // stated limit of the window net (review 0 blocking 1, first order): a focused window whose
  // previous heartbeat landed while offline at -7m and then reconnected and wrote Z at 0m before
  // its next heartbeat is omitted by `update_time >= row.time - ALIVE_MARGIN`
  const NOW = 1_700_100_000_000
  const plan = gcEvaluateDuplicatesLocal([
    { id: 'A', name: 'global_store_lim', wrapper: { id: 'A', name: 'global_store_lim', item: { x: 1 } }, time: NOW - 6000 },
    { id: 'Z', name: 'global_store_lim', wrapper: { id: 'Z', name: 'global_store_lim', item: { x: 1 } }, time: NOW - 5000 },
  ])
  const staleBeatP: GcInstance = {
    id: 'u-p-stale-beat',
    init_time: NOW - 30 * 60_000,
    update_time: NOW - 5000 - ALIVE_MARGIN - 2 * 60_000, // 7 minutes before Z.time
    device_name: 'p-reconnected',
  }
  const res = gcResolveDuplicateWindows(plan, { ok: true, instances: [staleBeatP] }, { now: NOW })
  expect(res.left).toEqual([])
  expect(res.targets).toEqual([
    { id: 'Z', name: 'global_store_lim', keptId: 'A', time: NOW - 5000, hintWindows: [] },
  ])
})

test('gc duplicate texts (point 4): preview blocks, hint list, safety-net notice, literal device labels, retry-after rounding, empty alert, summary and exact no-duplicate strings', () => {
  const orphan = { id: 'o1', name: 'global_store_gone' }
  const tStart = new Date(2026, 11, 12, 6, 5).getTime()
  const tSeen = new Date(2026, 11, 12, 6, 35).getTime()
  const tRunStart = new Date(2026, 11, 12, 7, 10).getTime()
  const tRunSeenExact = new Date(2026, 11, 12, 8, 55, 0, 0).getTime() // +5m = 09:00:00.000 -> strictly after = 09:01
  const tRunSeenMid = new Date(2026, 11, 12, 8, 54, 30, 0).getTime() // +5m = 08:59:30.000 -> strictly after = 09:00
  const tRunSeenEnd = new Date(2026, 11, 12, 8, 54, 59, 999).getTime() // +5m = 08:59:59.999 -> strictly after = 09:00
  expect(formatLocalMinute(tStart)).toBe('2026-12-12 06:05')
  expect(formatLocalMinute(null)).toBe('unknown')
  expect(formatLocalHourMinute(tRunSeenExact)).toBe('08:55')
  expect(
    retryAfterMinute([{ id: 'w', deviceName: null, initTime: null, updateTime: tRunSeenExact }]),
    'exact minute cutoff rounds up to next whole minute because equality still blocks'
  ).toBe('09:01')
  expect(
    retryAfterMinute([{ id: 'w', deviceName: null, initTime: null, updateTime: tRunSeenMid }]),
    'mid-minute cutoff rounds up past cutoff minute'
  ).toBe('09:00')
  expect(
    retryAfterMinute([{ id: 'w', deviceName: null, initTime: null, updateTime: tRunSeenEnd }]),
    'end-of-minute cutoff rounds up past cutoff minute'
  ).toBe('09:00')

  const winNamed: GcWindow = { id: 'w1', deviceName: 'gen14', initTime: tStart, updateTime: tSeen }
  const winUnnamed: GcWindow = { id: 'w2', deviceName: null, initTime: null, updateTime: tSeen - 60_000 }
  const winRecent: GcWindow = { id: 'w3', deviceName: 'workMac', initTime: tRunStart, updateTime: tRunSeenExact }
  const winPunct: GcWindow = {
    id: 'w4',
    deviceName: '<laptop> *a* `b` [c]',
    initTime: tStart,
    updateTime: tSeen,
  }

  // with NO duplicates at all, exact master strings hold via object form too
  expect(formatGcPreview([orphan], { targets: [], left: [] })).toBe(
    'Permanently delete 1 orphaned hidden store record(s)?\n\n`global_store_gone` (o1)'
  )
  expect(formatGcEmptyAlert('/_gc', [])).toBe('/_gc: no orphaned hidden store records found')
  expect(formatGcSummary('/_gc', { deleted: 1, previewed: 1, skipped: 0, duplicates: 0, failed: [] })).toBe(
    '/_gc: deleted 1 of 1 previewed'
  )

  // targets ONLY, no hint windows, no left: standing preparation paragraph STILL appears
  const targetBare: GcDuplicateTarget = { id: 'x2', name: 'global_store_x', keptId: 'x1', time: tSeen, hintWindows: [] }
  expect(formatGcPreview([], { targets: [targetBare], left: [] })).toBe(
    'Permanently delete 1 identical duplicate hidden record(s)? The smallest id of each name is kept.\n\n' +
      '`global_store_x` (x2, keeping x1)\n\n' +
      GC_DUPLICATE_CONFIRM_NOTICE
  )

  // targets ONLY with hint windows (deduplicating a window shared across two targets, no "Your Delete says")
  const targetA: GcDuplicateTarget = {
    id: 'a2',
    name: 'global_store_a',
    keptId: 'a1',
    time: tSeen,
    hintWindows: [winNamed, winUnnamed],
  }
  const targetB: GcDuplicateTarget = {
    id: 'b2',
    name: 'global_store_b',
    keptId: 'b1',
    time: tSeen,
    hintWindows: [winNamed],
  }
  const targetsWithHints = formatGcPreview([], { targets: [targetA, targetB], left: [] })
  expect(targetsWithHints).toBe(
    'Permanently delete 2 identical duplicate hidden record(s)? The smallest id of each name is kept.\n\n' +
      '`global_store_a` (a2, keeping a1)  \n' +
      '`global_store_b` (b2, keeping b1)\n\n' +
      'Older window records to check for unsent changes:  \n' +
      'gen14 (started 2026-12-12 06:05, last seen 2026-12-12 06:35)  \n' +
      'unnamed device (started unknown, last seen 2026-12-12 06:34)\n\n' +
      GC_DUPLICATE_CONFIRM_NOTICE
  )
  expect(targetsWithHints).not.toContain('Your Delete says')

  // orphans + targets + hint window + all six left-alone reasons
  const allLeft: GcKeptDuplicate[] = [
    { id: 'd2', name: 'global_store_d', smallestId: 'd1', identical: false, reason: { kind: 'differs' } },
    { id: 'u2', name: 'global_store_u', smallestId: 'u1', identical: true, reason: { kind: 'unsafe-integer' } },
    { id: 't2', name: 'global_store_t', smallestId: 't1', identical: true, reason: { kind: 'no-write-time' } },
    { id: 'l2', name: 'global_store_l', smallestId: 'l1', identical: true, reason: { kind: 'local-holder' } },
    { id: 'e2', name: 'global_store_e', smallestId: 'e1', identical: true, reason: { kind: 'instances-unavailable' } },
    {
      id: 'r2',
      name: 'global_store_r',
      smallestId: 'r1',
      identical: true,
      reason: { kind: 'seen-recently', windows: [winRecent] },
    },
  ]
  const combined = formatGcPreview([orphan], { targets: [targetB], left: allLeft })
  expect(combined).toBe(
    'Permanently delete 1 orphaned hidden store record(s)?\n\n' +
      '`global_store_gone` (o1)\n\n' +
      'Also delete 1 identical duplicate hidden record(s) (the smallest id of each name is kept):  \n' +
      '`global_store_b` (b2, keeping b1)\n\n' +
      'Older window records to check for unsent changes:  \n' +
      'gen14 (started 2026-12-12 06:05, last seen 2026-12-12 06:35)\n\n' +
      GC_DUPLICATE_CONFIRM_NOTICE +
      '\n\n' +
      'Not deleted: 6 duplicate hidden record(s):  \n' +
      '`global_store_d` (d2, smallest id: d1, differs)  \n' +
      '`global_store_u` (u2, smallest id: u1, identical; a number beyond 2^53)  \n' +
      '`global_store_t` (t2, smallest id: t1, identical; no write time)  \n' +
      '`global_store_l` (l2, smallest id: l1, identical; this window uses another copy)  \n' +
      '`global_store_e` (e2, smallest id: e1, identical; the instance records could not be read)  \n' +
      '`global_store_r` (r2, smallest id: r1, identical; seen in the last 5 minutes: workMac (started 2026-12-12 07:10, last seen 2026-12-12 08:55): if open, reload; then run /_gc again after 09:01)'
  )
  expect(combined).not.toContain('in use')

  // empty alert stays plain text with all six reasons
  expect(formatGcEmptyAlert('/_gc', allLeft)).toBe(
    '/_gc: no eligible orphaned hidden store records found; not deleted: 6 duplicate hidden record(s):\n' +
      '`global_store_d` (d2, smallest id: d1, differs)\n' +
      '`global_store_u` (u2, smallest id: u1, identical; a number beyond 2^53)\n' +
      '`global_store_t` (t2, smallest id: t1, identical; no write time)\n' +
      '`global_store_l` (l2, smallest id: l1, identical; this window uses another copy)\n' +
      '`global_store_e` (e2, smallest id: e1, identical; the instance records could not be read)\n' +
      '`global_store_r` (r2, smallest id: r1, identical; seen in the last 5 minutes: workMac (started 2026-12-12 07:10, last seen 2026-12-12 08:55): if open, reload; then run /_gc again after 09:01)'
  )

  // device labels with Markdown/HTML punctuation are escaped literally in modal preview, plain in returned alert
  const targetPunct: GcDuplicateTarget = {
    id: 'p2',
    name: 'global_store_p',
    keptId: 'p1',
    time: tSeen,
    hintWindows: [winPunct],
  }
  const leftPunct: GcKeptDuplicate = {
    id: 'q2',
    name: 'global_store_q',
    smallestId: 'q1',
    identical: true,
    reason: { kind: 'seen-recently', windows: [{ ...winPunct, updateTime: tRunSeenMid }] },
  }
  const modalPunct = formatGcPreview([], { targets: [targetPunct], left: [leftPunct] })
  expect(modalPunct, 'modal preview encodes HTML/Markdown punctuation via character refs').toContain(
    '&#60;laptop&#62; &#42;a&#42; &#96;b&#96; &#91;c&#93; (started 2026-12-12 06:05, last seen 2026-12-12 06:35)'
  )
  expect(modalPunct, 'modal Not deleted also encodes device label literally').toContain(
    'seen in the last 5 minutes: &#60;laptop&#62; &#42;a&#42; &#96;b&#96; &#91;c&#93; (started 2026-12-12 06:05, last seen 2026-12-12 08:54): if open, reload; then run /_gc again after 09:00'
  )
  expect(modalPunct).not.toContain('<laptop>')
  const alertPunct = formatGcEmptyAlert('/_gc', [leftPunct])
  expect(alertPunct, 'returned alert stays plain text without character refs').toContain(
    'seen in the last 5 minutes: <laptop> *a* `b` [c] (started 2026-12-12 06:05, last seen 2026-12-12 08:54): if open, reload; then run /_gc again after 09:00'
  )
  expect(alertPunct).not.toContain('&#60;')

  // >3 recent windows caps inline listing at 3 plus "and N more", using newest updateTime for retry time
  const fiveRecent: GcWindow[] = [1, 2, 3, 4, 5].map(i => ({
    id: `r${i}`,
    deviceName: `dev${i}`,
    initTime: tRunStart,
    updateTime: tRunSeenExact - i * 1000, // newest is 08:54:59 -> +5m = 08:59:59 -> strictly after = 09:00
  }))
  expect(
    formatGcEmptyAlert('/_gc', [
      {
        id: 'm2',
        name: 'global_store_m',
        smallestId: 'm1',
        identical: true,
        reason: { kind: 'seen-recently', windows: fiveRecent },
      },
    ])
  ).toBe(
    '/_gc: no eligible orphaned hidden store records found; not deleted: 1 duplicate hidden record(s):\n' +
      '`global_store_m` (m2, smallest id: m1, identical; seen in the last 5 minutes: ' +
      'dev1 (started 2026-12-12 07:10, last seen 2026-12-12 08:54), ' +
      'dev2 (started 2026-12-12 07:10, last seen 2026-12-12 08:54), ' +
      'dev3 (started 2026-12-12 07:10, last seen 2026-12-12 08:54) ' +
      'and 2 more: if open, reload; then run /_gc again after 09:00)'
  )
})

test('gc duplicate intersection (point 5): id, name, keptId and hint-window coverage', () => {
  const w1: GcWindow = { id: 'w1', deviceName: 'laptop', initTime: 1000, updateTime: 2000 }
  const w2: GcWindow = { id: 'w2', deviceName: 'phone', initTime: 1100, updateTime: 2100 }
  const w3: GcWindow = { id: 'w3', deviceName: 'tablet', initTime: 1200, updateTime: 2200 }
  const base: GcDuplicateTarget = { id: 'b2', name: 'global_store_x', keptId: 'a1', time: 1500, hintWindows: [w1, w2] }
  const other: GcDuplicateTarget = { id: 'y2', name: 'global_store_y', keptId: 'y1', time: 1600, hintWindows: [w3] }
  const noWin: GcDuplicateTarget = { id: 'z2', name: 'global_store_z', keptId: 'z1', time: 1700, hintWindows: [] }
  const preview = [base, other, noWin]
  const execution: GcDuplicateTarget[] = [
    { ...base, id: 'b3' }, // id changed: miss
    { ...base, name: 'global_store_other' }, // name changed: miss
    { ...base, keptId: 'a0' }, // keptId changed: miss
    { id: 'n2', name: 'global_store_new', keptId: 'n1', time: 1800, hintWindows: [] }, // newcomer mid-modal: miss
    { ...base, hintWindows: [w1, w2, w3] }, // hint window w3 listed only for another group, not for base: miss
    { ...base, hintWindows: [{ ...w1, updateTime: 2500 }] }, // hint window updated since preview: miss
    { ...noWin, hintWindows: [w1] }, // preview had no hint windows, execution found one: miss
    { ...base, hintWindows: [w1] }, // strict subset of previewed hint windows: hit
    { ...other }, // exact match with hint window: hit
  ]
  expect(gcIntersectDuplicates(preview, execution)).toEqual([
    { ...base, hintWindows: [w1] },
    other,
  ])
})

test('gc extra delete decision (point 6): every clause of the two-document transaction', () => {
  const principal = 'alice'
  const T = 1_700_000_000_000
  const baseTarget = { id: 'b2', name: 'global_store_x', keptId: 'a1', time: T }
  const validTargetDoc: GcExtraDoc = {
    exists: true,
    user: principal,
    time: T,
    classification: { kind: 'hidden', wrapper: { id: 'b2', name: 'global_store_x', item: { a: 1, b: 2 } } },
  }
  const validKeptDoc: GcExtraDoc = {
    exists: true,
    user: principal,
    time: T,
    classification: { kind: 'hidden', wrapper: { id: 'a1', name: 'global_store_x', item: { b: 2, a: 1 } } },
  }
  const changedTargetDoc: GcExtraDoc = {
    exists: true,
    user: principal,
    time: T,
    classification: { kind: 'hidden', wrapper: { id: 'b2', name: 'global_store_x', item: { a: 9 } } },
  }
  const changedKeptDoc: GcExtraDoc = {
    exists: true,
    user: principal,
    time: T,
    classification: { kind: 'hidden', wrapper: { id: 'a1', name: 'global_store_x', item: { a: 1, b: 9 } } },
  }
  const unsafeDoc = (id: string): GcExtraDoc => ({
    exists: true,
    user: principal,
    time: T,
    classification: { kind: 'hidden', wrapper: { id, name: 'global_store_x', item: { n: 9007199254740992 } } },
  })
  const safeBoundaryDoc = (id: string): GcExtraDoc => ({
    exists: true,
    user: principal,
    time: T,
    classification: {
      kind: 'hidden',
      wrapper: { id, name: 'global_store_x', item: { n: Number.MAX_SAFE_INTEGER, f: 1.5 } },
    },
  })
  const cases: [
    string,
    GcExtraDoc,
    GcExtraDoc,
    { id: string; name: string; keptId: string; time: number },
    GcExtraDecision,
  ][] = [
    ['valid identical extra deletes', validTargetDoc, validKeptDoc, baseTarget, 'delete'],
    ['safe boundary integer and float delete', safeBoundaryDoc('b2'), safeBoundaryDoc('a1'), baseTarget, 'delete'],
    ['target missing -> gone', { exists: false }, validKeptDoc, baseTarget, 'gone'],
    [
      'target belongs to another user -> revalidated',
      { ...validTargetDoc, user: 'bob' },
      validKeptDoc,
      baseTarget,
      'revalidated',
    ],
    [
      'target write time changed -> revalidated',
      { ...validTargetDoc, time: T + 1 },
      validKeptDoc,
      baseTarget,
      'revalidated',
    ],
    [
      'target write time missing -> revalidated',
      { ...validTargetDoc, time: undefined },
      validKeptDoc,
      baseTarget,
      'revalidated',
    ],
    [
      'target is not hidden -> revalidated',
      { exists: true, user: principal, time: T, classification: { kind: 'not-hidden' } },
      validKeptDoc,
      baseTarget,
      'revalidated',
    ],
    [
      'target is unclassifiable -> revalidated',
      { exists: true, user: principal, time: T, classification: { kind: 'indeterminate', reason: 'unparseable' } },
      validKeptDoc,
      baseTarget,
      'revalidated',
    ],
    [
      'target has another name -> revalidated',
      {
        exists: true,
        user: principal,
        time: T,
        classification: { kind: 'hidden', wrapper: { id: 'b2', name: 'global_store_other', item: { a: 1, b: 2 } } },
      },
      validKeptDoc,
      baseTarget,
      'revalidated',
    ],
    ['kept missing -> revalidated', validTargetDoc, { exists: false }, baseTarget, 'revalidated'],
    [
      'kept belongs to another user -> revalidated',
      validTargetDoc,
      { ...validKeptDoc, user: 'bob' },
      baseTarget,
      'revalidated',
    ],
    [
      'kept is not hidden -> revalidated',
      validTargetDoc,
      { exists: true, user: principal, time: T, classification: { kind: 'not-hidden' } },
      baseTarget,
      'revalidated',
    ],
    [
      'kept is unclassifiable -> revalidated',
      validTargetDoc,
      { exists: true, user: principal, time: T, classification: { kind: 'indeterminate', reason: 'missing name' } },
      baseTarget,
      'revalidated',
    ],
    [
      'kept has another name -> revalidated',
      validTargetDoc,
      {
        exists: true,
        user: principal,
        time: T,
        classification: { kind: 'hidden', wrapper: { id: 'a1', name: 'global_store_other', item: { a: 1, b: 2 } } },
      },
      baseTarget,
      'revalidated',
    ],
    [
      'both target and kept renamed to another name -> revalidated',
      {
        exists: true,
        user: principal,
        time: T,
        classification: { kind: 'hidden', wrapper: { id: 'b2', name: 'global_store_other', item: { a: 1, b: 2 } } },
      },
      {
        exists: true,
        user: principal,
        time: T,
        classification: { kind: 'hidden', wrapper: { id: 'a1', name: 'global_store_other', item: { a: 1, b: 2 } } },
      },
      baseTarget,
      'revalidated',
    ],
    [
      'kept id equal to target id -> revalidated',
      validTargetDoc,
      validTargetDoc,
      { id: 'b2', name: 'global_store_x', keptId: 'b2', time: T },
      'revalidated',
    ],
    [
      'kept id larger than target id by compareIds (aa vs Zb) -> revalidated',
      {
        exists: true,
        user: principal,
        time: T,
        classification: { kind: 'hidden', wrapper: { id: 'Zb', name: 'global_store_x', item: { a: 1 } } },
      },
      {
        exists: true,
        user: principal,
        time: T,
        classification: { kind: 'hidden', wrapper: { id: 'aa', name: 'global_store_x', item: { a: 1 } } },
      },
      { id: 'Zb', name: 'global_store_x', keptId: 'aa', time: T },
      'revalidated',
    ],
    [
      'kept id smaller than target id by compareIds (Zb vs aa) -> delete',
      {
        exists: true,
        user: principal,
        time: T,
        classification: { kind: 'hidden', wrapper: { id: 'aa', name: 'global_store_x', item: { a: 1 } } },
      },
      {
        exists: true,
        user: principal,
        time: T,
        classification: { kind: 'hidden', wrapper: { id: 'Zb', name: 'global_store_x', item: { a: 1 } } },
      },
      { id: 'aa', name: 'global_store_x', keptId: 'Zb', time: T },
      'delete',
    ],
    [
      'target content diverged from kept -> revalidated',
      changedTargetDoc,
      validKeptDoc,
      baseTarget,
      'revalidated',
    ],
    [
      'kept content diverged from target -> revalidated',
      validTargetDoc,
      changedKeptDoc,
      baseTarget,
      'revalidated',
    ],
    [
      'unsafe integer in both parsed values -> revalidated',
      unsafeDoc('b2'),
      unsafeDoc('a1'),
      baseTarget,
      'revalidated',
    ],
  ]
  for (const [label, targetDoc, keptDoc, target, expected] of cases)
    expect(gcExtraDeleteDecision(targetDoc, keptDoc, target, principal), label).toBe(expected)
})

test('owed store cleanup note: damaged values parse to [], never throw, and valid entries deduplicate', () => {
  for (const raw of [null, undefined, '', '{not json', 'null', '42', '"str"', '{}', '[null, 1, {}, {"name":""}]'])
    expect(parseOwedStoreCleanups(raw)).toEqual([])
  const a = { name: 'global_store_a:1|2', id: 's1', user: 'u1' }
  const b = { name: 'global_store_b', id: 's2', user: 'u2' }
  expect(
    parseOwedStoreCleanups(JSON.stringify([a, null, { name: 'x', id: 2, user: 'u1' }, a, b, { name: 'x', id: 's3' }]))
  ).toEqual([a, b])
})

test('owed store cleanup note: add, remove, and per-user filtering keep other users untouched', () => {
  const a1 = { name: 'global_store_a', id: 's1', user: 'alice' }
  const a2 = { name: 'global_store_a', id: 's2', user: 'alice' }
  const b1 = { name: 'global_store_a', id: 's1', user: 'bob' } // same name + id, different user
  let list = addOwedStoreCleanup([], a1)
  expect(addOwedStoreCleanup(list, a1)).toBe(list) // deduplicated: same reference
  list = addOwedStoreCleanup(addOwedStoreCleanup(list, a2), b1)
  expect(owedStoreCleanupsForUser(list, 'alice')).toEqual([a1, a2])
  expect(owedStoreCleanupsForUser(list, 'bob')).toEqual([b1])
  expect(owedStoreCleanupsForUser(list, 'carol')).toEqual([])
  // removing alice's entry leaves bob's identical (name, id) entry and alice's other id untouched
  const after = removeOwedStoreCleanups(list, [a1])
  expect(after).toEqual([a2, b1])
  // removing an absent entry returns the exact same reference (avoids unnecessary writes)
  expect(removeOwedStoreCleanups(after, [a1])).toBe(after)
})

test('owed store cleanup storage helpers tolerate throwing storage and clear the key when emptied', () => {
  const data = new Map<string, string>()
  let writes = 0
  const mem: OwedCleanupStorage = {
    getItem: k => data.get(k) ?? null,
    setItem: (k, v) => {
      writes++
      data.set(k, v)
    },
    removeItem: k => {
      writes++
      data.delete(k)
    },
  }
  const alice = { name: 'global_store_x', id: 'sx', user: 'alice' }
  const bob = { name: 'global_store_y', id: 'sy', user: 'bob' }
  expect(updateOwedStoreCleanups(() => mem, list => addOwedStoreCleanup(list, alice))).toBe(true)
  expect(updateOwedStoreCleanups(() => mem, list => addOwedStoreCleanup(list, bob))).toBe(true)
  expect(readOwedStoreCleanups(() => mem)).toEqual([alice, bob])
  // no-op removal does not touch storage
  const writesBefore = writes
  expect(updateOwedStoreCleanups(() => mem, list => removeOwedStoreCleanups(list, [{ ...alice, id: 'other' }]))).toBe(
    true
  )
  expect(writes).toBe(writesBefore)
  // removing alice leaves bob intact; removing bob removes the key cleanly
  expect(updateOwedStoreCleanups(() => mem, list => removeOwedStoreCleanups(list, [alice]))).toBe(true)
  expect(readOwedStoreCleanups(() => mem)).toEqual([bob])
  expect(updateOwedStoreCleanups(() => mem, list => removeOwedStoreCleanups(list, [bob]))).toBe(true)
  expect(data.has(OWED_STORE_CLEANUPS_KEY)).toBe(false)
  // throwing storage getter and methods never throw
  const broken = (): OwedCleanupStorage => {
    throw new Error('storage blocked')
  }
  expect(readOwedStoreCleanups(broken)).toEqual([])
  expect(updateOwedStoreCleanups(broken, list => addOwedStoreCleanup(list, alice))).toBe(false)
  const throwingWrite: OwedCleanupStorage = {
    getItem: () => 'not json',
    setItem: () => {
      throw new Error('quota exceeded')
    },
    removeItem: () => {
      throw new Error('quota exceeded')
    },
  }
  expect(readOwedStoreCleanups(() => throwingWrite)).toEqual([])
  expect(updateOwedStoreCleanups(() => throwingWrite, list => addOwedStoreCleanup(list, alice))).toBe(false)
})

test('owed store cleanup verdicts: gone, reclassified, duplicate, owner-present and failed outcomes', () => {
  const cases: [string, OwedCleanupOutcome, OwedCleanupVerdict][] = [
    ['deleted', { kind: 'tx', result: 'deleted' }, { retireNote: true, clearInvalid: true, warn: 'none' }],
    ['gone before scan', { kind: 'not-candidate', presentOnServer: false }, { retireNote: true, clearInvalid: true, warn: 'none' }],
    ['gone in transaction', { kind: 'tx', result: 'gone' }, { retireNote: true, clearInvalid: true, warn: 'none' }],
    ['withdrawn before transaction', { kind: 'withdrawn' }, { retireNote: false, clearInvalid: false, warn: 'orphan' }],
    ['reclassified in transaction', { kind: 'tx', result: 'revalidated' }, { retireNote: true, clearInvalid: false, warn: 'orphan' }],
    ['duplicate / still present non-candidate', { kind: 'not-candidate', presentOnServer: true }, { retireNote: true, clearInvalid: false, warn: 'orphan' }],
    ['owner present in transaction', { kind: 'tx', result: 'owner-present' }, { retireNote: true, clearInvalid: false, warn: 'none' }],
    ['scan failed', { kind: 'scan-failed' }, { retireNote: false, clearInvalid: false, warn: 'unconfirmed' }],
    ['transaction failed', { kind: 'tx-failed' }, { retireNote: false, clearInvalid: false, warn: 'unconfirmed' }],
  ]
  for (const [label, outcome, expected] of cases) expect(owedCleanupVerdict(outcome), label).toEqual(expected)
})
