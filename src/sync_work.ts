// Sync work counter and notifier (`sync_work`): tracks active covered tasks and generation-scoped
// wrapped server operations with O(1) counts, idempotent finish callbacks, and one notification
// path to `sync_sign`. Wrapped server operations balance the raw restart/admission counter and
// signal a recheck on return to zero without attaching blanket failure labels.

export const SYNC_FAILURE_TEXT = Object.freeze({
  save: 'Save failed',
  historySave: 'History save failed',
  delete: 'Delete failed',
  command: 'Command failed',
  apply: 'Couldn’t apply changes',
  check: 'Sync check failed',
  generic: 'Sync failed',
})

export type SyncFailureLabel = (typeof SYNC_FAILURE_TEXT)[keyof typeof SYNC_FAILURE_TEXT]

const KNOWN_FAILURE_LABELS = new Set<string>(Object.values(SYNC_FAILURE_TEXT))

export function normalizeSyncFailureLabel(label: unknown): SyncFailureLabel {
  return typeof label === 'string' && KNOWN_FAILURE_LABELS.has(label)
    ? (label as SyncFailureLabel)
    : SYNC_FAILURE_TEXT.generic
}

export type SyncWorkNotice = {
  readonly failure?: SyncFailureLabel
  readonly receiptN?: number
}

export interface SyncWorkTracker {
  begin: () => (failure?: SyncFailureLabel) => void
  generation: () => number
  reportFailure: (label: SyncFailureLabel, expectedGeneration: number, receiptN?: number) => void
  notifyChange: () => void
  activeCount: () => number
  rawOpsCount: () => number
  enterRawOp: () => () => void
  connect: (listener: ((notice: SyncWorkNotice) => void) | null) => void
  reset: () => void
}

export type WrapServerOpDeps = {
  readonly onEnter: () => void
  readonly onExit: () => void
  readonly tracker?: SyncWorkTracker | null
}

export function createSyncWorkTracker(): SyncWorkTracker {
  let generation = 1
  let active = 0
  let rawOps = 0
  let listener: ((notice: SyncWorkNotice) => void) | null = null

  const notify = (notice: SyncWorkNotice) => {
    if (!listener) return
    try {
      listener(notice)
    } catch {}
  }

  return {
    begin: () => {
      const taskGeneration = generation
      if (++active === 1) notify({})
      let settled = false
      return (failure?: SyncFailureLabel) => {
        if (settled || taskGeneration !== generation) return
        settled = true
        active--
        if (failure !== undefined) {
          notify({ failure: normalizeSyncFailureLabel(failure) })
        } else if (active === 0) {
          notify({})
        }
      }
    },
    generation: () => generation,
    reportFailure: (label, expectedGeneration, receiptN) => {
      if (expectedGeneration !== generation) return
      notify(
        receiptN === undefined
          ? { failure: normalizeSyncFailureLabel(label) }
          : { failure: normalizeSyncFailureLabel(label), receiptN },
      )
    },
    notifyChange: () => {
      notify({})
    },
    activeCount: () => active,
    rawOpsCount: () => rawOps,
    enterRawOp: () => {
      const opGeneration = generation
      if (++rawOps === 1) notify({})
      let settled = false
      return () => {
        if (settled || opGeneration !== generation) return
        settled = true
        rawOps--
        if (rawOps === 0) notify({})
      }
    },
    connect: next => {
      listener = next
    },
    reset: () => {
      generation++
      active = 0
      rawOps = 0
    },
  }
}

export function wrapServerOp<F extends (...args: any[]) => Promise<any>>(
  fn: F | undefined,
  deps: WrapServerOpDeps,
): F {
  return ((...args: any[]) => {
    deps.onEnter()
    const exitRaw = deps.tracker?.enterRawOp()
    let p: Promise<any>
    try {
      p = fn!(...args)
    } catch (e) {
      deps.onExit()
      exitRaw?.()
      throw e
    }
    const done = () => {
      deps.onExit()
      exitRaw?.()
    }
    void p.then(done, done)
    return p
  }) as F
}

export const DEFERRED_APPLY_FAILED: SyncFailureLabel = SYNC_FAILURE_TEXT.apply

export type DeferredReconcileSchedulerDeps<Item> = {
  readonly deferrals: Map<string, number>
  readonly findItem: (id: string) => Item | null
  readonly hasLocalIntent: (item: Item) => boolean
  readonly reconcile: (item: Item, generation: number) => Promise<boolean>
  readonly tracker: SyncWorkTracker
  readonly setTimer?: (fn: () => void, ms: number) => unknown
  readonly maxRetries?: number
  readonly retryDelayMs?: number
}

export function createDeferredReconcileScheduler<Item>(deps: DeferredReconcileSchedulerDeps<Item>) {
  const scheduled = new Set<string>()
  const failedGenerations = new Map<string, number>()
  const activeAttempt = new Map<string, number>()
  const setTimer = deps.setTimer ?? ((fn: () => void, ms: number) => setTimeout(fn, ms))
  const maxRetries = deps.maxRetries ?? 5
  const retryDelayMs = deps.retryDelayMs ?? 2000
  let schedulerGeneration = 1
  let attemptSeq = 0

  const clearMarker = (id: string): boolean => {
    const had = deps.deferrals.delete(id)
    const clearedFailure = failedGenerations.delete(id)
    scheduled.delete(id)
    activeAttempt.delete(id)
    if (had && (deps.deferrals.size === 0 || clearedFailure)) deps.tracker.notifyChange()
    return had
  }

  const noteReplaced = (id: string) => {
    const currentGen = deps.deferrals.get(id)
    const clearedFailure =
      failedGenerations.has(id) && (currentGen === undefined || failedGenerations.get(id) !== currentGen)
    if (clearedFailure) failedGenerations.delete(id)
    if (clearedFailure || (currentGen === undefined && deps.deferrals.size === 0)) deps.tracker.notifyChange()
  }

  const schedule = (id: string | null | undefined) => {
    if (!id || scheduled.has(id) || !deps.deferrals.has(id)) return
    const runGen = schedulerGeneration
    const trackerGen = deps.tracker.generation()
    const myAttempt = ++attemptSeq
    activeAttempt.set(id, myAttempt)
    scheduled.add(id)
    // `tries` belongs to a DEFERRAL GENERATION and to THIS owning attempt: a newer deferral or
    // rescheduled attempt owns its own retry budget and ignores stale completions.
    const attempt = async (tries = 0, triesGeneration?: number) => {
      if (runGen !== schedulerGeneration || activeAttempt.get(id) !== myAttempt) return
      if (!deps.deferrals.has(id)) {
        scheduled.delete(id)
        failedGenerations.delete(id)
        activeAttempt.delete(id)
        return
      }
      const current = deps.findItem(id)
      if (!current) {
        const generation = deps.deferrals.get(id)!
        scheduled.delete(id)
        activeAttempt.delete(id)
        failedGenerations.set(id, generation)
        deps.tracker.reportFailure(DEFERRED_APPLY_FAILED, trackerGen)
        return
      }
      if (deps.hasLocalIntent(current)) {
        // more local intent arrived after this was scheduled; whatever clears IT reschedules
        scheduled.delete(id)
        activeAttempt.delete(id)
        return
      }
      const generation = deps.deferrals.get(id)!
      if (generation !== triesGeneration) tries = 0
      scheduled.delete(id)
      const settled = await deps.reconcile(current, generation)
      if (runGen !== schedulerGeneration || activeAttempt.get(id) !== myAttempt) return
      // a FAILED read/decrypt leaves the marker in place: retry (bounded) rather than drop the
      // change, and report failure once retries are exhausted or the local row is gone
      if (settled) {
        activeAttempt.delete(id)
        return
      }
      if (deps.deferrals.get(id) === generation) {
        const latest = deps.findItem(id)
        if (!latest) {
          activeAttempt.delete(id)
          failedGenerations.set(id, generation)
          deps.tracker.reportFailure(DEFERRED_APPLY_FAILED, trackerGen)
          return
        }
        if (deps.hasLocalIntent(latest)) {
          activeAttempt.delete(id)
          return
        }
        if (tries < maxRetries) {
          scheduled.add(id)
          setTimer(() => {
            if (runGen !== schedulerGeneration || activeAttempt.get(id) !== myAttempt) return
            scheduled.delete(id)
            void attempt(tries + 1, generation)
          }, retryDelayMs)
        } else {
          activeAttempt.delete(id)
          failedGenerations.set(id, generation)
          deps.tracker.reportFailure(DEFERRED_APPLY_FAILED, trackerGen)
        }
      } else if (!deps.deferrals.has(id)) {
        activeAttempt.delete(id)
        const clearedFailure = failedGenerations.delete(id)
        if (clearedFailure || deps.deferrals.size === 0) deps.tracker.notifyChange()
      } else {
        activeAttempt.delete(id)
      }
    }
    setTimer(() => void attempt(), 0)
  }

  const hasFailedDebt = (): boolean => {
    for (const [id, gen] of failedGenerations) {
      if (deps.deferrals.get(id) === gen) return true
    }
    return false
  }

  const reset = () => {
    schedulerGeneration++
    scheduled.clear()
    failedGenerations.clear()
    activeAttempt.clear()
  }

  return {
    schedule,
    clearMarker,
    noteReplaced,
    hasFailedDebt,
    reset,
  }
}

export interface BlindFailureTracker {
  readonly note: (id: string, receiptN: number) => void
  readonly clear: (id: string, receiptN?: number) => void
  readonly isUnresolvedFor: (id: string, receiptN: number) => boolean
  readonly hasAny: () => boolean
  readonly reset: () => void
}

export function createBlindFailureTracker(onAllCleared?: () => void): BlindFailureTracker {
  const failed = new Map<string, number>()
  return {
    note: (id, receiptN) => {
      const prev = failed.get(id) ?? 0
      if (receiptN > prev) failed.set(id, receiptN)
    },
    clear: (id, receiptN) => {
      const prev = failed.get(id)
      if (prev === undefined) return
      if (receiptN !== undefined && receiptN < prev) return
      failed.delete(id)
      if (failed.size === 0) onAllCleared?.()
    },
    isUnresolvedFor: (id, receiptN) => failed.get(id) === receiptN,
    hasAny: () => failed.size > 0,
    reset: () => {
      failed.clear()
    },
  }
}
