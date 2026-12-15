// owner-store publication and dependent invalidation (extracted from index.svelte; table-tested
// in tests/unit/hidden_publish.spec.ts). a global_store change re-renders its OWNER, but an item
// that embeds the owner (a dependent) keeps its cached render: dependent invalidation keys off
// item text hashes, and a store carries no hash. these helpers schedule the owner's dependents
// exactly once per delivery or publication. persistence, delivery, and rendering stay with the
// caller — this module decides what to compare, assign, and invalidate, and `createStorePublisher`
// is the dependency-injected composition of the controller and startup publication paths plus
// the delivery-side dependent invalidation, so its rows exercise the real callbacks rather than
// a look-alike, including the remembered-baseline delivery guard (`applyDelivery`).

import { isPlainObject, normalizeStoreState, overlayForeignKeys } from './hidden_persistence.js'

export type PublishDeps = {
  // the owner's in-memory store (undefined when it holds none)
  current: (id: string) => unknown
  // assigns the owner's in-memory store; the caller decides cloning at its own boundary
  assign: (id: string, state: unknown) => void
  // the owner's dependents; the app's list is already transitive (each item's deps is a closure)
  dependents: (id: string) => readonly string[]
  // invalidates an item's element cache and forces a render (the app's keyed per-item task, so
  // repeated schedules coalesce while an earlier one is still pending)
  invalidate: (id: string) => void
  // structural equality of two store states
  equal: (a: unknown, b: unknown) => boolean
}

/** Schedules each of the owner's dependents once, never the owner itself. */
export function invalidateDependents(deps: PublishDeps, id: string): void {
  const seen = new Set<string>([id])
  for (const dep of deps.dependents(id)) {
    if (seen.has(dep)) continue
    seen.add(dep)
    deps.invalidate(dep)
  }
}

/**
 * Publishes an owner's store when it actually changes, in this order: compare, assign, invalidate
 * the owner, then invalidate each of its dependents once. An unchanged publication assigns and
 * schedules nothing. Returns whether the store changed.
 */
export function publishOwnerStore(deps: PublishDeps, id: string, state: unknown): boolean {
  if (deps.equal(deps.current(id) ?? {}, state ?? {})) return false
  deps.assign(id, state)
  deps.invalidate(id)
  invalidateDependents(deps, id)
  return true
}

export type PublisherDeps = PublishDeps & {
  // whether a LOCAL item id exists
  exists: (id: string) => boolean
  // the local id of a saved id (a fresh item keeps a temporary id in its session)
  localId: (savedId: string) => string
  // the applied hidden index: the store held under a wrapper name, undefined when none (index-owned; never mutated here)
  applied: (name: string) => unknown
  // a deep clone of a store state (caller owns the returned copy)
  clone: (state: unknown) => unknown
  // whether this page is signed-in read-only (no writes persist)
  readonly?: () => boolean
  // bridge-owned top-level keys (`_agent`, `_task_chat`) overlaid live without clobbering ordinary edits
  foreignKeys?: (name: string) => string[]
}

type NormResult = { ok: true; value: unknown } | { ok: false }
type PublishOpts = { clone: boolean; force: boolean; mode: 'publish' | 'delivery' }

const safeNormalize = (value: unknown): NormResult => {
  try { return { ok: true, value: normalizeStoreState(value ?? {}) } } catch { return { ok: false } }
}
const isEmptyPlain = (v: unknown) => isPlainObject(v) && Object.keys(v).length === 0

/**
 * Owner-publication paths over the app's adapters, keeping ONE immutable JSON-normalized baseline
 * per store name (`known`) so equal echoes/reconciles no-op, foreign-only bridge deliveries overlay
 * live without clobbering unsaved ordinary edits, and a scheduled `save_global_store` task (armed
 * by every `item.global_store` read, so it can be a mere read) saves only real changes.
 */
export function createStorePublisher(deps: PublisherDeps) {
  const known = new Map<string, unknown>()
  const safeEqual = (a: unknown, b: unknown) => {
    try { return deps.equal(a, b) } catch { return false }
  }
  const owner = (name: string): string | null => {
    const saved = name.match(/^global_store_(.+)$/)?.[1]
    if (!saved) return null
    const local = deps.localId(saved)
    return deps.exists(local) ? local : null
  }
  const equalIgnoring = (a: unknown, b: unknown, ignore: string[]): boolean => {
    try {
      if (!ignore.length || !isPlainObject(a) || !isPlainObject(b)) return deps.equal(a, b)
      for (const k of Object.keys(a)) {
        if (!ignore.includes(k) && (!Object.prototype.hasOwnProperty.call(b, k) || !deps.equal(a[k], b[k])))
          return false
      }
      for (const k of Object.keys(b)) if (!ignore.includes(k) && !Object.prototype.hasOwnProperty.call(a, k)) return false
      return true
    } catch {
      return false
    }
  }
  const applyForeignOverlay = (name: string, local: string, incoming: unknown): boolean => {
    const foreign = deps.foreignKeys?.(name) ?? []
    if (!foreign.length) return false
    let ownerChanged = false
    const cur = deps.current(local)
    if (cur && typeof cur == 'object' && !Array.isArray(cur)) {
      try {
        ownerChanged = overlayForeignKeys(cur, incoming, foreign)
      } catch {
        // Frozen/sealed owners reject in-place overlay; shallow-copy the current owner (never
        // `incoming`, which can erase a newer unsaved ordinary edit) and stay guarded against
        // throwing getters.
        try {
          const copy = { ...(cur as Record<string, unknown>) }
          if (overlayForeignKeys(copy, incoming, foreign)) {
            deps.assign(local, copy)
            ownerChanged = true
          }
        } catch {}
      }
    }
    const prev = known.get(name)
    if (isPlainObject(prev)) {
      const next = { ...prev }
      if (overlayForeignKeys(next, incoming, foreign)) known.set(name, next)
    }
    return ownerChanged
  }
  const publishKnown = (name: string, incoming: unknown, opts: PublishOpts): boolean => {
    const local = owner(name)
    if (!local) return false
    const commit = (norm: NormResult) => {
      deps.assign(local, opts.clone ? (deps.clone(incoming) || {}) : incoming)
      if (opts.mode == 'publish') {
        deps.invalidate(local)
        invalidateDependents(deps, local)
      }
      if (norm.ok) known.set(name, norm.value ?? {})
      else known.delete(name)
      return true
    }
    if (opts.force) return commit(safeNormalize(incoming))
    const tracked = known.has(name)
    const baseline = tracked ? (known.get(name) ?? {}) : (deps.current(local) ?? {})
    if (safeEqual(baseline, incoming ?? {})) return false // fast path: `known` is pure JSON (0 round-trips)
    const norm = safeNormalize(incoming)
    const val = norm.ok ? (norm.value ?? {}) : (incoming ?? {})
    if (tracked && norm.ok && safeEqual(baseline, val)) return false
    // foreign-only change on a tracked plain-object owner keeps unsaved ordinary edits untouched
    const foreign = deps.foreignKeys?.(name) ?? []
    if (tracked && foreign.length && isPlainObject(deps.current(local)) && equalIgnoring(val, baseline, foreign)) {
      const changed = applyForeignOverlay(name, local, val)
      if (opts.mode == 'publish' && changed) {
        deps.invalidate(local)
        invalidateDependents(deps, local)
      }
      return opts.mode == 'delivery' || changed
    }
    return commit(norm)
  }

  return {
    syncOwner: (name: string, state: unknown, force = false): void =>
      void publishKnown(name, state, { clone: false, force, mode: 'publish' }),
    reconcileOwner(name: string): void {
      const applied = deps.applied(name)
      if (applied) publishKnown(name, applied, { clone: true, force: false, mode: 'publish' })
    },
    registerOwner: (name: string): void =>
      void publishKnown(name, deps.applied(name) || {}, { clone: true, force: false, mode: 'publish' }),
    applyDelivery: (name: string): boolean =>
      publishKnown(name, deps.applied(name) ?? {}, { clone: true, force: false, mode: 'delivery' }),
    overlayForeign(name: string, delivered: unknown): boolean {
      const local = owner(name)
      return local ? applyForeignOverlay(name, local, delivered) : false
    },
    seedOwner(name: string): void {
      if (known.has(name) || !owner(name)) return
      const n = safeNormalize(deps.applied(name) ?? {})
      if (n.ok) known.set(name, n.value ?? {})
    },
    noteOwner(name: string, state: unknown, readOnly = false, normalized = false): void {
      const local = owner(name)
      if (!local) return
      const n: NormResult = normalized ? { ok: true, value: state ?? {} } : safeNormalize(state ?? {})
      if (!n.ok) {
        if (readOnly) known.delete(name)
        return
      }
      const val = n.value ?? {}
      known.set(name, val)
      if (!readOnly) {
        const cur = deps.current(local)
        if (cur !== undefined && !safeEqual(cur, val)) deps.assign(local, deps.clone(val))
      }
    },
    // returns the shared immutable baseline snapshot (callers must not mutate it)
    knownOwner: (name: string): unknown => known.get(name),
    // pure comparison: every `item.global_store` read arms `save_global_store`, so raw fast-path
    // equality against pure-JSON `known` keeps mere reads at 0 JSON round-trips
    checkOwnerChange(name: string, rawState: unknown): { modified: boolean; empty: boolean } {
      if (rawState === undefined) return { modified: false, empty: true }
      const tracked = known.has(name)
      const baseline = tracked ? (known.get(name) ?? {}) : (deps.applied(name) ?? {})
      if (tracked && safeEqual(rawState, baseline)) return { modified: false, empty: isEmptyPlain(rawState) }
      const norm = safeNormalize(rawState)
      if (!norm.ok) {
        return deps.readonly?.()
          ? { modified: !safeEqual(rawState, baseline), empty: isEmptyPlain(rawState) }
          : { modified: true, empty: false }
      }
      const value = norm.value ?? {}
      const baseNorm = tracked ? baseline : (n => (n.ok ? (n.value ?? {}) : baseline))(safeNormalize(baseline))
      return { modified: !safeEqual(value, baseNorm), empty: isEmptyPlain(value) }
    },
    forgetOwner: (name: string): void => void known.delete(name),
    clear: (): void => known.clear(),
    deliver: (local: string): void => invalidateDependents(deps, local),
  }
}
