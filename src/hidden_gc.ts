// explicit /_gc maintenance (design: notes/design/mind_page_hidden_gc.md in the vault repo;
// reviews 129-130, and §9 for duplicate naming): candidate projection over a COORDINATED scan's
// classified rows — unique ownerless global_store_* orphans (gcCandidates) and the exact
// preview/execution intersection the confirm modal authorizes (gcIntersect) — plus pure naming
// of duplicated hidden records (gcDuplicates, sameHiddenContent) and preview/alert/summary
// formatting (formatGcPreview, formatGcEmptyAlert, formatGcSummary). duplicates are named and
// never deleted. pure — the scan has already fail-closed indeterminate rows and excluded
// admitted ids (scanHiddenDocuments); deletion stays in the command's transactional helper

import { compareIds } from './hidden.js'

export type GcRow = { id: string; name: string }
export type GcTarget = { id: string; name: string }
export type GcScanRow = { id: string; name: string; wrapper: unknown }
export type GcDuplicate = { id: string; name: string; smallestId: string; identical: boolean }

// unique canonical ownerless global_store_* records only (design §2.4): a name held by MORE
// than one server document is excluded entirely — deleting the canonical beside a same-name
// duplicate would let the old record become canonical on reload (the resurrection class), and
// deleting the group would widen v1 into duplicate cleanup
export function gcCandidates(rows: GcRow[], ownerExists: (id: string) => boolean): GcTarget[] {
  const counts = new Map<string, number>()
  for (const row of rows) counts.set(row.name, (counts.get(row.name) ?? 0) + 1)
  return rows.filter(row => {
    if (counts.get(row.name) != 1) return false
    const owner = row.name.match(/^global_store_(.+)$/)?.[1]
    return !!owner && !ownerExists(owner)
  })
}

// the modal authorizes an exact preview: execution targets only the (id, name) pairs present in
// BOTH sets — direct equality, deliberately no key encoding (review 130 §2.5: neither ids nor
// stored names are constrained to exclude any delimiter character)
export function gcIntersect(preview: GcTarget[], execution: GcTarget[]): GcTarget[] {
  return execution.filter(t => preview.some(p => p.id === t.id && p.name === t.name))
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (typeof a == 'number' && typeof b == 'number' && Number.isNaN(a) && Number.isNaN(b)) return true
  if (a == null || b == null || typeof a != 'object' || typeof b != 'object') return false
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length != b.length) return false
    for (let i = 0; i < a.length; i++) if (!deepEqual(a[i], b[i])) return false
    return true
  }
  const ao = a as Record<string, unknown>
  const bo = b as Record<string, unknown>
  const aKeys = Object.keys(ao)
  const bKeys = Object.keys(bo)
  if (aKeys.length != bKeys.length) return false
  for (const k of aKeys) {
    if (!Object.prototype.hasOwnProperty.call(bo, k)) return false
    if (!deepEqual(ao[k], bo[k])) return false
  }
  return true
}

// compares parsed `name` and `item` directly without copying the wrapper (classifyHiddenDocument
// projects every hidden document to `{ id, name, item }`). equal means equal parsed JSON values
// with numbers as JavaScript parses them (integers beyond 2^53 that differ in stored text can
// compare equal)
export function sameHiddenContent(a: unknown, b: unknown): boolean {
  if (a && b && typeof a == 'object' && typeof b == 'object' && !Array.isArray(a) && !Array.isArray(b)) {
    const ao = a as Record<string, unknown>
    const bo = b as Record<string, unknown>
    return ao.name === bo.name && deepEqual(ao.item, bo.item)
  }
  return deepEqual(a, b)
}

// names every larger-id duplicate hidden record for any hidden name held by more than one
// scanned row (any name, not only global_store_*; design §9): the minimum id by compareIds is
// the comparison id (the record a fresh load indexes while the name's owner item exists; with
// no owner item a load classifies every record of the name as orphaned and indexes none);
// every other row is listed with its id, that smallest id, and whether its parsed (name, item)
// equals the smallest id's. nothing is excluded for this window's own index, and nothing
// returned here is deleted
export function gcDuplicates(rows: readonly GcScanRow[]): GcDuplicate[] {
  const byName = new Map<string, GcScanRow[]>()
  for (const row of rows) {
    const group = byName.get(row.name)
    if (group) group.push(row)
    else byName.set(row.name, [row])
  }
  const duplicates: GcDuplicate[] = []
  for (const [name, group] of byName) {
    if (group.length < 2) continue
    const sorted = [...group].sort((a, b) => compareIds(a.id, b.id))
    const smallest = sorted[0]
    for (let i = 1; i < sorted.length; i++) {
      const row = sorted[i]
      if (row.id === smallest.id) continue
      duplicates.push({
        id: row.id,
        name,
        smallestId: smallest.id,
        identical: sameHiddenContent(row.wrapper, smallest.wrapper),
      })
    }
  }
  return duplicates
}

const formatDuplicateList = (duplicates: readonly GcDuplicate[], joiner: string) =>
  duplicates
    .map(d => `\`${d.name}\` (${d.id}, smallest id: ${d.smallestId}, ${d.identical ? 'identical' : 'differs'})`)
    .join(joiner)

// preview modal body for /_gc: with no duplicates, character-for-character identical to the
// orphan-only text; with duplicates, appends one paragraph naming each duplicate as not deleted
export function formatGcPreview(orphans: readonly GcTarget[], duplicates: readonly GcDuplicate[] = []): string {
  const base =
    `Permanently delete ${orphans.length} orphaned hidden store record(s)?\n\n` +
    orphans.map(t => `\`${t.name}\` (${t.id})`).join('  \n')
  if (!duplicates.length) return base
  return (
    base +
    `\n\nNot deleted: ${duplicates.length} duplicate hidden record(s):  \n` +
    formatDuplicateList(duplicates, '  \n')
  )
}

// alert text when /_gc finds no orphans to delete (no Delete confirmation modal): with no
// duplicates, character-for-character identical to the orphan-only alert; with duplicates,
// says that no ELIGIBLE orphan was found (an ownerless duplicated name is an orphan that the
// candidates exclude) and names the duplicates the same way as the modal
export function formatGcEmptyAlert(cmd: string, duplicates: readonly GcDuplicate[] = []): string {
  if (!duplicates.length) return `${cmd}: no orphaned hidden store records found`
  return (
    `${cmd}: no eligible orphaned hidden store records found; ` +
    `not deleted: ${duplicates.length} duplicate hidden record(s):\n` +
    formatDuplicateList(duplicates, '\n')
  )
}

// summary line after a confirmed /_gc run: with no duplicates, character-for-character identical
// to the orphan-only summary; with duplicates, notes how many were left alone
export function formatGcSummary(
  cmd: string,
  {
    deleted,
    previewed,
    skipped,
    duplicates,
    failed,
  }: { deleted: number; previewed: number; skipped: number; duplicates: number; failed: readonly string[] }
): string {
  return (
    `${cmd}: deleted ${deleted} of ${previewed} previewed` +
    (skipped ? `, skipped ${skipped} revalidated` : '') +
    (duplicates ? `, left ${duplicates} duplicate(s) alone` : '') +
    (failed.length ? `, FAILED ${failed.length}: ${failed.join('; ')}` : '')
  )
}

// device-local note of hidden stores owed cleanup after a deleteItem whose window may go away
// before the store transaction commits: JSON list of { name, id, user } under one localStorage key
export const OWED_STORE_CLEANUPS_KEY = 'mindpage_owed_store_cleanups'
export type OwedStoreCleanup = { name: string; id: string; user: string }
export type OwedCleanupStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>

const sameOwedCleanup = (a: OwedStoreCleanup, b: OwedStoreCleanup) =>
  a.name === b.name && a.id === b.id && a.user === b.user

// parses the stored JSON list; any damaged value yields [] and never throws
export function parseOwedStoreCleanups(raw: string | null | undefined): OwedStoreCleanup[] {
  if (!raw) return []
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return []
  }
  if (!Array.isArray(parsed)) return []
  const entries: OwedStoreCleanup[] = []
  for (const item of parsed) {
    if (!item || typeof item !== 'object') continue
    const { name, id, user } = item as Record<string, unknown>
    if (typeof name !== 'string' || !name || typeof id !== 'string' || !id || typeof user !== 'string' || !user)
      continue
    const entry = { name, id, user }
    if (!entries.some(e => sameOwedCleanup(e, entry))) entries.push(entry)
  }
  return entries
}

export function addOwedStoreCleanup(entries: OwedStoreCleanup[], entry: OwedStoreCleanup): OwedStoreCleanup[] {
  if (entries.some(e => sameOwedCleanup(e, entry))) return entries
  return [...entries, { name: entry.name, id: entry.id, user: entry.user }]
}

export function removeOwedStoreCleanups(
  entries: OwedStoreCleanup[],
  remove: readonly OwedStoreCleanup[]
): OwedStoreCleanup[] {
  if (!remove.length) return entries
  const next = entries.filter(e => !remove.some(r => sameOwedCleanup(e, r)))
  return next.length === entries.length ? entries : next
}

export function owedStoreCleanupsForUser(entries: readonly OwedStoreCleanup[], user: string): OwedStoreCleanup[] {
  return entries.filter(e => e.user === user)
}

export function readOwedStoreCleanups(getStorage: () => OwedCleanupStorage): OwedStoreCleanup[] {
  try {
    return parseOwedStoreCleanups(getStorage().getItem(OWED_STORE_CLEANUPS_KEY))
  } catch {
    return []
  }
}

export function updateOwedStoreCleanups(
  getStorage: () => OwedCleanupStorage,
  transform: (entries: OwedStoreCleanup[]) => OwedStoreCleanup[]
): boolean {
  try {
    const storage = getStorage()
    const current = parseOwedStoreCleanups(storage.getItem(OWED_STORE_CLEANUPS_KEY))
    const next = transform(current)
    if (next === current) return true
    if (next.length) storage.setItem(OWED_STORE_CLEANUPS_KEY, JSON.stringify(next))
    else storage.removeItem(OWED_STORE_CLEANUPS_KEY)
    return true
  } catch {
    return false
  }
}

export type OwedCleanupOutcome =
  | { kind: 'scan-failed' }
  | { kind: 'withdrawn' }
  | { kind: 'not-candidate'; presentOnServer: boolean }
  | { kind: 'tx'; result: 'deleted' | 'gone' | 'revalidated' | 'owner-present' }
  | { kind: 'tx-failed' }

export type OwedCleanupVerdict = {
  retireNote: boolean
  clearInvalid: boolean
  warn: 'none' | 'orphan' | 'unconfirmed'
}

// one verdict per noted store cleanup: deleted or gone retires the note and clears startup-invalid
// state quietly; a note withdrawn before its transaction starts writes nothing to the note, claims
// nothing absent, and releases its held-back startup warning; a surviving non-candidate (duplicate)
// or revalidated record retires the note and releases its held-back startup warning; owner-present
// retires the note quietly; any scan or transaction failure keeps the note for the next load and
// warns that cleanup is unconfirmed
export function owedCleanupVerdict(outcome: OwedCleanupOutcome): OwedCleanupVerdict {
  if (outcome.kind == 'scan-failed' || outcome.kind == 'tx-failed')
    return { retireNote: false, clearInvalid: false, warn: 'unconfirmed' }
  if (outcome.kind == 'withdrawn') return { retireNote: false, clearInvalid: false, warn: 'orphan' }
  if (outcome.kind == 'not-candidate')
    return outcome.presentOnServer
      ? { retireNote: true, clearInvalid: false, warn: 'orphan' }
      : { retireNote: true, clearInvalid: true, warn: 'none' }
  if (outcome.result == 'deleted' || outcome.result == 'gone')
    return { retireNote: true, clearInvalid: true, warn: 'none' }
  if (outcome.result == 'owner-present') return { retireNote: true, clearInvalid: false, warn: 'none' }
  return { retireNote: true, clearInvalid: false, warn: 'orphan' }
}
