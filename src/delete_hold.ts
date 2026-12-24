// Scoped reload holds for owner deletes (`deleteItem`) and queued agent commands
// (`enqueueHiddenDocument`). Commands wait unarmed until `setDoc` is issued, then join the same
// microtask-batched `onSnapshotsInSync` barrier per client; a positively persistent client finishes
// only its own group, else holds stand until settlement or teardown. Issued entries are also tracked
// separately until settlement (alongside waiting commands) for sign-out. Fatal clears disarm without
// calling back into the SDK.

export type DeleteHoldState = 'deleting' | 'commanding'
export type DeleteHoldEntry = { readonly id: string; readonly name: string; readonly state: DeleteHoldState }
type Group = { readonly db: unknown; readonly items: Set<DeleteHoldEntry>; active: boolean; skipStop?: boolean; stop?: (() => void) | null }

export interface CommandHoldHandle {
  isLive: () => boolean
  cancel: () => void
  arm: (db: unknown, written: Promise<unknown>) => void
}

export interface DeleteHoldController {
  take: (db: unknown, id: string, name?: string) => () => void
  beginCommand: () => CommandHoldHandle
  clear: (skipUnsubscribe?: boolean) => void
  hasAny: () => boolean
  hasUnsettled: () => boolean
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
  const waiting = new Set<DeleteHoldEntry>()
  const unsettled = new Set<DeleteHoldEntry>()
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

  const addToGroup = (db: unknown, item: DeleteHoldEntry): (() => void) => {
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
    unsettled.add(item)
    const own = group
    return () => {
      unsettled.delete(item)
      if (!own.items.delete(item)) return
      if (own.items.size === 0) finish(own, true)
    }
  }

  const take = (db: unknown, id: string, name = ''): (() => void) =>
    addToGroup(db, { id: String(id ?? ''), name: String(name ?? ''), state: 'deleting' })

  const beginCommand = (): CommandHoldHandle => {
    const entry: DeleteHoldEntry = { id: '', name: 'Agent command', state: 'commanding' }
    waiting.add(entry)
    let releaseArmed: (() => void) | null = null
    return {
      isLive: () => waiting.has(entry),
      cancel: () => {
        if (waiting.delete(entry)) return
        releaseArmed?.()
      },
      arm: (db: unknown, written: Promise<unknown>) => {
        if (!waiting.delete(entry)) return
        const release = addToGroup(db, entry)
        releaseArmed = release
        void written.then(release, release)
      },
    }
  }

  const clear = (skipUnsubscribe = false) => {
    waiting.clear()
    unsettled.clear()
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
    beginCommand,
    clear,
    hasAny: () => groups.size > 0 || waiting.size > 0,
    hasUnsettled: () => unsettled.size > 0 || waiting.size > 0,
    entries: () => [...[...groups].flatMap(group => [...group.items]), ...waiting],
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
