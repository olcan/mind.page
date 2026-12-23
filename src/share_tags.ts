// Anchored sharing-tag contract shared with external/mind.items/sharer.js (`_share_tag_regex`).
// Operates ONLY on already-derived effective tags (`item.tags` from `_itemTextChanged`), never
// re-parsing raw item text. Key-removal only: retained-key index changes stay out of this slice.
export const SHARE_TAG_REGEX = /^#share\/([\w-]+)(?:\/(\d+))?$/

export type SharedMap = {
  keys?: string[]
  indices?: Record<string, number>
  [extra: string]: unknown
}

// Extract the set of sharing keys declared by an item's effective tags (`item.tags`).
// Indexed (`#share/k/0`) and bare (`#share/k`) tags confer the same read access for key `k`.
export function shareTagKeys(effectiveTags: readonly string[] | null | undefined): Set<string> {
  const keys = new Set<string>()
  if (!effectiveTags) return keys
  for (const tag of effectiveTags) {
    const m = SHARE_TAG_REGEX.exec(tag)
    if (m) keys.add(m[1])
  }
  return keys
}

// Keys that appeared in `prevTags` and are absent from `nextTags`.
export function departedShareKeys(
  prevTags: readonly string[] | null | undefined,
  nextTags: readonly string[] | null | undefined
): string[] {
  const prev = shareTagKeys(prevTags)
  if (prev.size === 0) return []
  const next = shareTagKeys(nextTags)
  const departed: string[] = []
  for (const key of prev) if (!next.has(key)) departed.push(key)
  return departed
}

// Remove `removedKeys` (and their indices) from one sharing map (`attr.shared` or live `shared`),
// returning a fresh copy when changed or the original reference when unchanged.
// Preserves unrelated keys, `labels` and other extra properties, drops an empty `indices` map,
// and returns `null` when the last key is removed. Never adds keys or indices.
export function pruneShareKeys(
  shared: SharedMap | null | undefined,
  removedKeys: readonly string[] | ReadonlySet<string>
): { shared: SharedMap | null; changed: boolean } {
  if (!shared || !Array.isArray(shared.keys) || shared.keys.length === 0) {
    return { shared: shared ?? null, changed: false }
  }
  const remove = removedKeys instanceof Set ? removedKeys : new Set(removedKeys)
  if (remove.size === 0) return { shared, changed: false }

  const nextKeys = shared.keys.filter(k => !remove.has(k))
  const hadKey = nextKeys.length !== shared.keys.length
  let hadIndex = false
  if (shared.indices && typeof shared.indices === 'object') {
    for (const k of remove) {
      if (Object.prototype.hasOwnProperty.call(shared.indices, k)) {
        hadIndex = true
        break
      }
    }
  }
  if (!hadKey && !hadIndex) return { shared, changed: false }
  if (nextKeys.length === 0) return { shared: null, changed: true }

  const next: SharedMap = { ...shared, keys: nextKeys }
  if (shared.indices && typeof shared.indices === 'object') {
    const nextIndices: Record<string, number> = {}
    for (const [k, v] of Object.entries(shared.indices)) {
      if (!remove.has(k)) nextIndices[k] = v
    }
    if (Object.keys(nextIndices).length > 0) next.indices = nextIndices
    else delete next.indices
  }
  return { shared: next, changed: true }
}

// Returns true only when a non-remote, non-dependency listener callback (or fallback timer)
// matches the active share-loss transition token stored on the item, so an older remote/local
// callback or stale fallback timer can never clear a newer share-loss transition.
export function shouldClearShareLostToken(
  currentToken: number | undefined,
  callbackToken: number | undefined,
  opts: { remote?: boolean; dependency?: boolean } = {}
): boolean {
  if (opts.remote || opts.dependency) return false
  return !!currentToken && !!callbackToken && currentToken === callbackToken
}

// Classifies a pending Firestore `added` snapshot change (`doc.metadata.hasPendingWrites`) for a
// non-hidden item:
// - Our own create is pre-registered in `tempIdFromSavedId` before `setDoc`.
// - Outside fixed shared pages, presence (`present`) keeps existing creation handling intact.
// - On a fixed shared page, a retained row (e.g. an open editor whose removal was deferred)
//   rejoining the query from another tab sharing the cache must NOT be skipped merely because its
//   ID is present: skip only a genuine own echo (matching `unackedWrites`, or matching settled
//   `saved*` only when no removal/deferral is pending).
export function isOwnPendingAdded(args: {
  fixed: boolean
  hasTempId: boolean
  present: boolean
  retainedRemoval: boolean
  matchesUnacked: boolean
  matchesSaved: boolean
}): boolean {
  if (args.hasTempId) return true
  if (!args.fixed) return args.present
  if (!args.present) return false
  if (args.matchesUnacked) return true
  if (args.retainedRemoval) return false
  return args.matchesSaved
}

// Monotonic removal-hold check: a delivery or reconciliation started at `seenSeq` may release
// `currentHold` only when no newer removal armed a strictly larger hold token.
export function canReleaseHold(currentHold: number | undefined, seenSeq: number | undefined): boolean {
  return currentHold !== undefined && seenSeq !== undefined && currentHold <= seenSeq
}

// Single-use submission-tied writer exemption for fixed-page key withdrawal:
// - Recorded immediately before `updateDoc` (after encryption, fence and final hold check) only
//   when transitioning from an acknowledged grant (`savedAttr` has key) to a submitted payload
//   lacking the key.
// - Consumed once on the first matching removal receipt (in either order relative to server ACK).
// - Invalidated on submission failure (matching token only) or intervening re-entry.
export type FixedWithdrawalState = {
  fixedWithdrawalToken?: number
}

export function beginFixedWithdrawal(
  item: FixedWithdrawalState,
  args: { savedHasKey: boolean; outgoingHasKey: boolean; token: number }
): number {
  if (!args.savedHasKey || args.outgoingHasKey) return 0
  item.fixedWithdrawalToken = args.token
  return args.token
}

export function consumeFixedWithdrawal(item: FixedWithdrawalState | null | undefined): boolean {
  if (!item?.fixedWithdrawalToken) return false
  delete item.fixedWithdrawalToken
  return true
}

export function invalidateFixedWithdrawal(item: FixedWithdrawalState | null | undefined, token?: number): boolean {
  if (!item?.fixedWithdrawalToken) return false
  if (token !== undefined && item.fixedWithdrawalToken !== token) return false
  delete item.fixedWithdrawalToken
  return true
}

export async function submitWithFixedWithdrawal(
  item: FixedWithdrawalState,
  args: { fixed: boolean; savedHasKey: boolean; outgoingHasKey: boolean; token: number },
  submit: () => Promise<void>
): Promise<void> {
  const token = args.fixed ? beginFixedWithdrawal(item, args) : 0
  try {
    await submit()
  } catch (e) {
    if (token) invalidateFixedWithdrawal(item, token)
    throw e
  }
}
