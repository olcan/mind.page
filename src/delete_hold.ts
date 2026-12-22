// Scoped reload holds for owner deletes in `deleteItem` (row 1 only; not pre-ack creates).
// One microtask batches synchronous deletes per client behind a fresh `onSnapshotsInSync` barrier;
// a positively persistent client finishes only its own group, else holds stand until settlement or
// teardown. Fatal clears disarm without calling back into the SDK.

export type DeleteHoldEntry = { readonly id: string; readonly name: string }
type Group = { readonly db: unknown; readonly items: Set<DeleteHoldEntry>; active: boolean; skipStop?: boolean; stop?: (() => void) | null }

export interface DeleteHoldController {
  take: (db: unknown, id: string, name?: string) => () => void
  clear: (skipUnsubscribe?: boolean) => void
  hasAny: () => boolean
  entries: () => DeleteHoldEntry[]
}

export function isPersistentFirestoreClient(db: unknown): boolean {
  try {
    return (db as { _firestoreClient?: { _offlineComponents?: { kind?: unknown } } } | null | undefined)?._firestoreClient?._offlineComponents?.kind === 'persistent'
  } catch {
    return false
  }
}

const stopQuietly = (fn?: (() => void) | null) => {
  if (typeof fn !== 'function') return
  try { fn() } catch {}
}

export function createDeleteHoldController(registerSyncObserver: (db: unknown, cb: () => void) => () => void): DeleteHoldController {
  const groups = new Set<Group>()
  let pending: Group | null = null

  const retire = (group: Group, callUnsub: boolean) => {
    group.active = false
    const fn = group.stop
    group.stop = null
    if (callUnsub) stopQuietly(fn)
  }

  const finish = (group: Group, callUnsub: boolean) => {
    if (pending === group) pending = null
    groups.delete(group)
    group.items.clear()
    retire(group, callUnsub)
  }

  const attach = (group: Group) => {
    if (pending === group) pending = null
    if (!group.active || group.items.size === 0) return
    let stop: (() => void) | null = null
    try {
      stop = registerSyncObserver(group.db, () => {
        if (!group.active) return
        if (isPersistentFirestoreClient(group.db)) finish(group, true)
        else retire(group, true)
      })
    } catch {
      retire(group, false)
      return
    }
    if (!group.active) {
      if (!group.skipStop) stopQuietly(stop)
    } else group.stop = stop
  }

  const take = (db: unknown, id: string, name = ''): (() => void) => {
    const item: DeleteHoldEntry = { id: String(id ?? ''), name: String(name ?? '') }
    let group = pending
    if (!group || group.db !== db) {
      const fresh: Group = { db, items: new Set(), active: db != null }
      groups.add(fresh)
      if (db != null) {
        pending = fresh
        queueMicrotask(() => attach(fresh))
      }
      group = fresh
    }
    group.items.add(item)
    const own = group
    return () => {
      if (!own.items.delete(item)) return
      if (own.items.size === 0) finish(own, true)
    }
  }

  const clear = (skipUnsubscribe = false) => {
    const detached = [...groups]
    pending = null
    groups.clear()
    const stops: (() => void)[] = []
    for (const group of detached) {
      group.active = false
      group.skipStop = skipUnsubscribe
      group.items.clear()
      const fn = group.stop
      group.stop = null
      if (!skipUnsubscribe && typeof fn === 'function') stops.push(fn)
    }
    for (const fn of stops) stopQuietly(fn)
  }

  return {
    take,
    clear,
    hasAny: () => groups.size > 0,
    entries: () => [...groups].flatMap(group => [...group.items]),
  }
}

export function holdOwnerDelete(
  holds: DeleteHoldController,
  db: unknown,
  id: string,
  name: string,
  startDelete: () => Promise<unknown>,
  onSuccess: () => unknown,
  onError: (err: unknown) => void
): void {
  const promise = startDelete()
  const release = holds.take(db, id, name)
  promise.then(() => { release(); return onSuccess() }, err => { release(); onError(err) }).catch(console.error)
}
