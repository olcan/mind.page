// explicit /_gc maintenance (design: notes/design/mind_page_hidden_gc.md in the vault repo;
// reviews 129-130): candidate projection over a COORDINATED scan's classified rows, and the
// exact preview/execution intersection the confirm modal authorizes. pure — the scan has
// already fail-closed indeterminate rows and excluded admitted ids (scanHiddenDocuments), so
// rows arrive parsed as (id, name); deletion stays in the command's transactional helper

export type GcRow = { id: string; name: string }
export type GcTarget = { id: string; name: string }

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
