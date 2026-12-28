// the session's copy of the page's history entries, and the test an entry must pass before anything of it
// is read (plain data: index.svelte owns every effect, see its pushState, replaceState and onPopState).
//
// An entry of the browser's history that the app wrote carries its whole state: the index the app gave
// it, the notebook it belongs to (`owner`: the account and the page it shows, see index.svelte's
// initialize) and the view (the query, the unsaved times, the order's hash, the shown count, the
// position). The browser keeps those entries across a reload, a sign-out and a sign-in in the same tab,
// so a state read back from the browser is DATA FROM ELSEWHERE until `ownEntry` has passed it: an entry
// of another account must not put its query into this notebook, and an entry of older code, which names
// no owner, cannot be told from one.
//
// The index is LOGICAL: the app counts its entries up from the one it started on and continues across
// reloads, so in a long-lived tab it outgrows the entries the browser still holds, and the difference of
// two indexes is the distance `history.go` takes only across consecutively numbered entries. The session
// therefore holds the entries it wrote or landed on, keyed by index, and nothing per index in between.
//
// Entries are numbered in RUNS (`run`): one starts where the session cannot say how far its next entry is
// from the ones before (a launch on a state that is not the notebook's own; a navigation from a position
// of the browser's that holds no entry of the notebook's, see index.svelte's onPopState), so the
// difference of two indexes is offered as a distance only within a run, and the session holds one run.

export type HistoryEntry = {
  index: number
  owner: string
  run: number
  editorText: string
  unsavedTimes?: { id: string; time: number }[]
  orderHash?: string
  hideIndex?: number
  scrollPosition?: number
  scrollBase?: number
  final?: boolean
  intro?: boolean
  scrolledToTop?: boolean
  [key: string]: unknown // other writers' keys (SvelteKit's router marks the entry a page loads on)
}

const optional = (value: unknown, type: 'string' | 'boolean') => value === undefined || typeof value == type
const optionalNumber = (value: unknown) => value === undefined || (typeof value == 'number' && !Number.isNaN(value))

// whether a state read from the browser is an entry of THIS notebook that the restore can consume: the
// owner it was written under, an index usable as a distance, and every field the app reads in the shape
// it reads it. Anything else (another account's entry, older code's, another script's, a damaged one) is
// not the app's to read
export function ownEntry(state: unknown, owner: string | null | undefined): state is HistoryEntry {
  if (!owner || typeof state != 'object' || state === null) return false
  const s = state as Record<string, unknown>
  return (
    s.owner === owner &&
    Number.isFinite(s.run) &&
    Number.isSafeInteger(s.index) &&
    (s.index as number) >= 0 &&
    typeof s.editorText == 'string' &&
    optional(s.orderHash, 'string') &&
    optional(s.final, 'boolean') &&
    optional(s.intro, 'boolean') &&
    optional(s.scrolledToTop, 'boolean') &&
    optionalNumber(s.hideIndex) &&
    (s.scrollPosition === undefined || Number.isFinite(s.scrollPosition)) &&
    (s.scrollBase === undefined || Number.isFinite(s.scrollBase)) &&
    (s.unsavedTimes === undefined ||
      (Array.isArray(s.unsavedTimes) &&
        s.unsavedTimes.every(t => typeof t == 'object' && t !== null && typeof t.id == 'string' && Number.isFinite(t.time))))
  )
}

// a saved scroll position shifted by any change in the header's top (the 85vh padding above it)
// since it was stored: an entry without a stamp (older code, or written without a header) keeps
// its saved position as-is; an entry without a position returns undefined
export function adjustedScrollPosition(
  entry: { scrollPosition?: number; scrollBase?: number } | null | undefined,
  currentBase: number,
): number | undefined {
  const pos = entry?.scrollPosition
  if (typeof pos !== 'number' || !Number.isFinite(pos)) return undefined
  const base = entry?.scrollBase
  if (typeof base !== 'number' || !Number.isFinite(base) || !Number.isFinite(currentBase)) return pos
  return pos + (currentBase - base)
}

// an entry with an update, as a NEW object: what a writer proposes. The entry it is built from (the
// browser's live state object, or the session's copy) stays as it was when the proposal is then not written
// (the session unsettled, the browser on a position that holds no entry of the notebook's)
export const updatedEntry = <T extends object>(entry: T, update: Partial<HistoryEntry>): T => ({ ...entry, ...update })

// the fragment of an address as text. A malformed one (a `%` that is no escape, as in `#100%`:
// decodeURIComponent throws) names nothing: the empty string, at a launch and at a navigation alike
export const decodedFragment = (hash: string): string => {
  try {
    return decodeURIComponent(hash)
  } catch {
    return ''
  }
}

// the identity of the state a page was created on, kept to tell whether the browser has moved since then:
// compared, never used (it can be another notebook's). `own`: whether the WHOLE state was an entry of the
// notebook it names (ownEntry under its declared owner), which the identity's three fields do not say
export type LaunchIdentity = { owner?: unknown; run?: unknown; index?: unknown; own?: boolean }
export const launchIdentity = (state: unknown): LaunchIdentity => {
  const s = (typeof state == 'object' && state !== null ? state : {}) as Record<string, unknown>
  return { owner: s.owner, run: s.run, index: s.index, own: ownEntry(state, typeof s.owner == 'string' ? s.owner : null) }
}

// whether the entry a page was created on can be the return address of a stop while the page is starting
// (index.svelte's initialize, after a traversal that left it): only an entry of THIS notebook's that the
// restore can consume. The owner alone is not enough: the notebook's own cleared marker, a fragment's
// marker and a damaged numbered state name it too, and the app cannot restore any of them
export const launchAnchor = (launch: LaunchIdentity | null, owner: string | null): boolean =>
  !!launch && launch.own === true && !!owner && launch.owner === owner

// where a session starts, decided when the notebook is known (index.svelte's initialize), from the state the
// browser is on THEN and whether a traversal arrived while the page was starting:
// - `deferred`: the browser has moved to another position. Nothing is written at startup, which would
//   replace what the position holds or drop the entries ahead of it; the page's handler applies the
//   position once the page is initialized (an entry of the notebook's is restored, any other state is a
//   position that holds none, a fragment is read). The browser has moved unless the state is the numbered
//   entry the page was created on, by its owner, run and index: an index and an address are shared by
//   entries of different runs (two free-text queries, each second of its run), and nothing tells two
//   positions without a numbered entry apart, so a traversal that ends on one is always a move
// - otherwise the page launches on the entry: the notebook's own is continued (its index and run, `held`
//   as the session's copy), any other state starts a new run at 0 (`run: null`), the launch's first write
//   replacing it
export type StartupPlace = { deferred: boolean; index: number; run: number | null; held: HistoryEntry | null }
export function startupPlace(owner: string | null, launch: LaunchIdentity | null, state: unknown, traversed: boolean): StartupPlace {
  const own = ownEntry(state, owner) ? state : null
  const same = !!own && !!launch && launch.owner === own.owner && launch.run === own.run && launch.index === own.index
  if (traversed && !same) return { deferred: true, index: 0, run: null, held: null }
  return own ? { deferred: false, index: own.index, run: own.run, held: own } : { deferred: false, index: 0, run: null, held: null }
}

// THE ADDRESS'S QUERY AT A LAUNCH (index.svelte's initialize): `pending` when the address is not empty and the
// page starts where it was created, whether or not the address names an item yet (it is applied once, later,
// resolved then, unless the user's input or a traversal supersedes it); `kept` when the page also starts on an
// entry of the notebook's: that entry is left as it is until then, and the launch's first view is not written
export const launchQuery = (place: StartupPlace, address: string | null): { pending: boolean; kept: boolean } => {
  const pending = !place.deferred && !!address
  return { pending, kept: pending && !!place.held }
}

// THE STOP: where the browser goes back to when Back or Forward has landed on a position that holds no entry
// of the notebook's that the app can take (index.svelte's onPopState), and which way it had moved. The
// browser moves first and tells the app afterwards, and nothing in a `popstate` says from where or which
// way: both are read off the Navigation API, whose key names a position of the browser's list for as long as
// the position lives (across a replacement and a reload) and whose index is the position's present place in
// that list. `places` is that list as the browser gives it now, `landed` the key of the position the browser
// is on, `held` the key noted when the browser was last on the entry the session is on. The return is to
// that KEY, never by a distance (a second Back pressed before the return has landed leaves a distance one
// short), and the way the browser moved is the side of the held position it landed on (after moves in
// between that can differ from the button pressed last). No return (`null`)
// where one cannot be said: a browser without the Navigation API (`places` or `landed` missing), a session
// that holds no entry at a position it knows, a held position the browser no longer lists, and a landing on
// the held position itself (what it held was replaced by another writer: there is nowhere else to go).
// The page then stays on the position, as it did before the stop (2026-11-18)
export type HistoryPlace = { key: string; index: number }
export type StopReturn = { key: string; forward: boolean }
export function stopReturn(places: HistoryPlace[] | null, landed: string | null, held: string | null): StopReturn | null {
  if (!places) return null
  const from = places.find(place => place.key === held)
  const to = places.find(place => place.key === landed)
  if (!from || !to || from.index === to.index) return null
  return { key: from.key, forward: to.index > from.index }
}

// THE USER'S INPUT, as an event shows it (index.svelte's userInput): a trusted event of a key, a pointer, a touch
// or typed text, for as long as its dispatch lasts. `eventPhase` is 0 (NONE) before and after a dispatch, so an
// event that is merely kept is not active; one a script dispatches again is active and untrusted. A trusted
// `submit` can also come from a script's requestSubmit(), and `change` and `submit` follow a click's or a key's
// dispatch as its activation: they are listed so that a widget's form or checkbox handler counts
export const INPUT_EVENTS = [
  'keydown', 'keyup', 'mousedown', 'mouseup', 'click', 'dblclick', 'contextmenu', 'pointerdown', 'pointerup', 'touchstart', 'touchend',
  'beforeinput', 'input', 'paste', 'cut', 'drop', 'dragend', 'change', 'submit', 'compositionend',
]
export type InputLike = { isTrusted?: boolean; type?: string; eventPhase?: number } | null | undefined
export const inputActive = (e: InputLike): boolean => !!e && e.isTrusted === true && INPUT_EVENTS.includes(e.type ?? '') && e.eventPhase !== 0

// A RELAYED CHANNEL MESSAGE (index.svelte's carryChannelInput): a trusted `message` event of a
// BroadcastChannel, for as long as its dispatch lasts. `eventPhase` is 2 (AT_TARGET) during dispatch and
// 0 (NONE) before and after, so an event kept past dispatch is not active, and a script's dispatchEvent is
// untrusted. Unlike INPUT_EVENTS, this does NOT enter userInput() on its own: it only gates the explicit
// carry seam for cooperating cross-window item code
export type ChannelMessageLike = { isTrusted?: boolean; type?: string; eventPhase?: number; target?: unknown } | null | undefined
export const channelMessageActive = (e: ChannelMessageLike): boolean =>
  !!e &&
  e.isTrusted === true &&
  e.type === 'message' &&
  e.eventPhase === 2 &&
  typeof BroadcastChannel == 'function' &&
  e.target instanceof BroadcastChannel

// HOW A VIEW IS WRITTEN (index.svelte's record in onEditorChange asks; the owner, 2026-11-19: "changes that are
// not triggered by a user action should not add new steps"). What is asked, when the view differs from the entry
// the browser is on (its query or its order) or a native fragment's position awaits its entry:
// - `user`: the write is asked for within the user's input or a carry of it (its ORIGIN: never inferred from
//   `force` or from a new query); `launch`: it is the launch's own (its first view, the address's query), which
//   is never the user's
// - `force`, `replace`: what the caller asks of the write (an entry of its own; the entry replaced)
// - `same`: the query is the entry's; `final`: the entry is final; `first`: it is the launch's own first view
// - `unknown`: the browser is on a position that holds no entry of the notebook's; `fragment`: a native
//   fragment's own position awaits the entry of the query it names
// The modes: `push` (a new entry: a step; on a fragment's position the entry takes that position), `replace` (the
// view written over the entry as the user's own: its fields are the view's), `update` (the view written over the
// entry, which keeps what is its own: its `final`, its mark of an Up, its narration's choice), `none`.
// A step is the user's alone: a write that is not theirs never pushes, whatever it asks for; it updates the entry,
// and on a position that holds no entry it writes nothing (the marker and the entries ahead stay)
export type WriteAsk = { user: boolean; launch: boolean; force: boolean; replace: boolean; same: boolean; final: boolean; first: boolean; unknown: boolean; fragment: boolean }
export type WriteMode = 'push' | 'replace' | 'update' | 'none'
export function writeMode(ask: WriteAsk): WriteMode {
  const user = ask.user && !ask.launch
  if (ask.fragment) return 'push'
  if (ask.unknown) return user && (ask.force || (!ask.same && !ask.replace)) ? 'push' : 'none'
  if (user && (ask.force || (!ask.replace && ask.final && !ask.first))) return 'push'
  return user && !ask.first ? 'replace' : 'update'
}

// a link of the list above the header: an earlier query and the distance to it (what history.go takes)
export type HistoryLink = { index: number; text: string; delta: number }

export class SessionEntries {
  private entries = new Map<number, HistoryEntry>()

  // the entries held: what the session wrote or landed on, whatever their indexes
  get size(): number {
    return this.entries.size
  }
  // one past the highest index held (0 when none): the length of the list the indexes describe
  get length(): number {
    let last = -1
    for (const index of this.entries.keys()) if (index > last) last = index
    return last + 1
  }
  get(index: number): HistoryEntry | undefined {
    return this.entries.get(index)
  }
  set(index: number, entry: HistoryEntry): void {
    this.entries.set(index, entry)
  }
  // drops the entries at and past an index: a new entry there replaces the browser's branch ahead
  truncate(index: number): void {
    for (const held of [...this.entries.keys()]) if (held >= index) this.entries.delete(held)
  }
  // the list above the header, as seen from the entry at `current`: the held entries with a query, in
  // order, except the last one held; `delta` is what history.go takes to reach the entry. No link from
  // a position that is none of the entries' (`null`): no distance can be said from there
  links(current: number | null): HistoryLink[] {
    if (current === null) return []
    const last = this.length - 1
    return [...this.entries.values()]
      .filter(entry => entry.index < last && entry.editorText.trim())
      .sort((a, b) => a.index - b.index)
      .map(entry => ({ index: entry.index, text: entry.editorText.trim(), delta: entry.index - current }))
  }
  // the entries as a sparse array by index (the tests' window._history): holes where nothing is held
  toArray(): HistoryEntry[] {
    const list: HistoryEntry[] = []
    for (const [index, entry] of this.entries) list[index] = entry
    return list
  }
}

// PASSIVE SAME-QUERY REMOTE REORDER COALESCING AND REFUSAL CONTAINMENT.
//
// WebKit counts pushState and replaceState together against a per-document quota of 100 calls per
// 10-second interval and throws SecurityError past the limit. After writeMode chooses `update` for
// a passive same-query remote reorder on an owned entry, the route hands its complete proposal
// here: one latest proposal is held behind a 250 ms timer started on the first proposal without
// restarting on later ones (matching onScroll). Readers (`record`, `currentState`) compare against
// this pending view while current; app departures flush it; traversals, superseding writes and
// account changes cancel it; every write validates owner, run, index, browser key (where
// available), live browser state and proposal identity.
//
// Refusal containment is narrow: ONLY a browser history rate-limit SecurityError on a passive
// replaceState is caught (never cross-origin SecurityError, DataCloneError or pushState). It warns
// once and allows at most one delayed retry of a still-current rate-limited proposal after WebKit's
// 10-second interval has elapsed.

export const PASSIVE_HISTORY_DELAY_MS = 250
export const PASSIVE_HISTORY_RETRY_MS = 10_100

export function isHistoryRateLimitError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false
  const e = err as { name?: unknown; message?: unknown }
  if (e.name !== 'SecurityError') return false
  const msg = typeof e.message === 'string' ? e.message : ''
  return (
    /^Attempt to use history\.(?:replaceState|pushState)\(\) more than \d+ times per \d+ seconds\b/i.test(msg) ||
    /^Too many calls to Location or History APIs within a short timeframe\.?$/i.test(msg)
  )
}

export type HistoryPosition = {
  unsettled: boolean
  positionUnknown: boolean
  owner: string | null
  run: number
  index: number
  key: string | null
  browserState: unknown
}

export type PendingHistoryEntry = {
  owner: string
  run: number
  index: number
  key: string | null
  base: HistoryEntryBase
  entry: HistoryEntry
  retried: boolean
  deadline: number
}

export type DetachedPending = {
  accountGen: number
  owner: string
  run: number
  index: number
  key: string | null
  base: HistoryEntryBase
  entry: HistoryEntry
  retried: boolean
  deadline: number
}

const APP_HISTORY_KEYS = new Set([
  'index',
  'owner',
  'run',
  'editorText',
  'unsavedTimes',
  'orderHash',
  'hideIndex',
  'scrollPosition',
  'scrollBase',
  'final',
  'intro',
  'scrolledToTop',
])

export function appHistoryEntry(entry: HistoryEntry): HistoryEntry {
  const out: Record<string, unknown> = {
    index: entry.index,
    owner: entry.owner,
    run: entry.run,
    editorText: entry.editorText,
  }
  if (entry.unsavedTimes !== undefined) out.unsavedTimes = entry.unsavedTimes.map(t => ({ id: t.id, time: t.time }))
  if (entry.orderHash !== undefined) out.orderHash = entry.orderHash
  if (entry.hideIndex !== undefined) out.hideIndex = entry.hideIndex
  if (entry.scrollPosition !== undefined) out.scrollPosition = entry.scrollPosition
  if (entry.scrollBase !== undefined) out.scrollBase = entry.scrollBase
  if (entry.final !== undefined) out.final = entry.final
  if (entry.intro !== undefined) out.intro = entry.intro
  if (entry.scrolledToTop !== undefined) out.scrolledToTop = entry.scrolledToTop
  return out as HistoryEntry
}

export function preserveForeignKeys(liveState: unknown, next: HistoryEntry): HistoryEntry {
  const out = appHistoryEntry(next)
  if (typeof liveState !== 'object' || liveState === null) return out
  const live = liveState as Record<string, unknown>
  for (const key of Object.keys(live)) {
    if (APP_HISTORY_KEYS.has(key)) continue
    out[key] = live[key]
  }
  return out
}

export function previousEntryKey(
  nav: { currentEntry?: { index?: number } | null; entries?: () => { key?: string }[] } | null | undefined,
): string | null {
  const idx = nav?.currentEntry?.index
  if (typeof idx !== 'number' || idx < 1) return null
  return nav?.entries?.()?.[idx - 1]?.key ?? null
}

export function livePositionMatchesHeld(
  held: { owner: string; run: number; index: number; key: string | null; base: HistoryEntryBase },
  pos: HistoryPosition,
): boolean {
  if (pos.unsettled || pos.positionUnknown) return false
  if (!pos.owner || pos.owner !== held.owner) return false
  if (pos.run !== held.run || pos.index !== held.index) return false
  if ((held.key !== null || pos.key !== null) && pos.key !== held.key) return false
  if (!ownEntry(pos.browserState, held.owner)) return false
  if (pos.browserState.run !== held.run || pos.browserState.index !== held.index) return false
  return sameEntryBase(pos.browserState, held.base)
}

export function pendingMatchesPosition(pending: PendingHistoryEntry, pos: HistoryPosition): boolean {
  return livePositionMatchesHeld(pending, pos)
}

const cloneHistoryEntry = (entry: HistoryEntry): HistoryEntry => appHistoryEntry(entry)

export type PendingHistoryDeps = {
  setTimer: (fn: () => void, ms: number) => unknown
  clearTimer: (handle: unknown) => void
  readPosition: () => HistoryPosition
  commit: (entry: HistoryEntry) => void
  onRateLimitWarn: (err: unknown) => void
  now?: () => number
  delayMs?: number
  retryDelayMs?: number
}

export type PendingHistoryWriter = {
  hasPending: () => boolean
  current: (pos?: HistoryPosition) => HistoryEntry | null
  currentBase: (pos?: HistoryPosition) => HistoryEntryBase | null
  schedule: (entry: HistoryEntry) => boolean
  updateScroll: (stamp: { scrollPosition?: number; scrollBase?: number }) => void
  flush: (patch?: Partial<HistoryEntry> | (() => Partial<HistoryEntry> | undefined)) => boolean
  noteRefused: (entry: HistoryEntry, err: unknown) => boolean
  takeFor: (owner: string | null, run: number, index: number, key: string | null) => DetachedPending | null
  resume: (detached: DetachedPending) => boolean
  resetAccount: () => void
  cancel: () => void
}

export function createPendingHistoryWriter(deps: PendingHistoryDeps): PendingHistoryWriter {
  const delayMs = deps.delayMs ?? PASSIVE_HISTORY_DELAY_MS
  const retryDelayMs = deps.retryDelayMs ?? PASSIVE_HISTORY_RETRY_MS
  const now = deps.now ?? (() => Date.now())
  type ExhaustedCrossQuery = {
    owner: string
    run: number
    index: number
    key: string | null
    base: HistoryEntryBase
    entry: HistoryEntry
  }
  let pending: PendingHistoryEntry | null = null
  let exhausted: ExhaustedCrossQuery | null = null
  let timer: unknown = null
  let timerGen = 0
  let accountGen = 0
  let warned = false

  const clearArmedTimer = () => {
    timerGen++
    if (timer !== null) {
      deps.clearTimer(timer)
      timer = null
    }
  }

  const cancel = () => {
    clearArmedTimer()
    pending = null
    exhausted = null
  }

  const resetAccount = () => {
    accountGen++
    cancel()
  }

  const warnOnce = (err: unknown) => {
    if (warned) return
    warned = true
    deps.onRateLimitWarn(err)
  }

  const entryMatchesPosition = (entry: HistoryEntry, pos: HistoryPosition): boolean => {
    if (pos.unsettled || pos.positionUnknown || !pos.owner) return false
    if (!ownEntry(pos.browserState, pos.owner)) return false
    return (
      entry.owner === pos.owner &&
      entry.run === pos.run &&
      entry.index === pos.index &&
      pos.browserState.run === pos.run &&
      pos.browserState.index === pos.index
    )
  }

  const armTimer = (ms: number) => {
    clearArmedTimer()
    const gen = timerGen
    timer = deps.setTimer(() => {
      if (gen !== timerGen) return
      timer = null
      commitCurrent()
    }, ms)
  }

  const armPending = (pos: HistoryPosition, entry: HistoryEntry, retried: boolean, waitMs: number, deadline = now() + waitMs) => {
    exhausted = null
    pending = {
      owner: pos.owner!,
      run: pos.run,
      index: pos.index,
      key: pos.key,
      base: entryBase(pos.browserState as HistoryEntry),
      entry: cloneHistoryEntry(entry),
      retried,
      deadline,
    }
    armTimer(waitMs)
  }

  const commitCurrent = (patch?: Partial<HistoryEntry> | (() => Partial<HistoryEntry> | undefined)): boolean => {
    const proposal = pending
    if (!proposal) return false
    const pos = deps.readPosition()
    if (!pendingMatchesPosition(proposal, pos)) {
      cancel()
      return false
    }
    clearArmedTimer()
    pending = null
    const resolvedPatch = typeof patch === 'function' ? patch() : patch
    const appNext = resolvedPatch ? appHistoryEntry({ ...proposal.entry, ...resolvedPatch }) : appHistoryEntry(proposal.entry)
    const nextEntry = preserveForeignKeys(pos.browserState, appNext)
    try {
      deps.commit(nextEntry)
      return true
    } catch (err) {
      if (!isHistoryRateLimitError(err)) throw err
      warnOnce(err)
      const afterPos = deps.readPosition()
      if (pending === null && pendingMatchesPosition(proposal, afterPos)) {
        if (!proposal.retried) {
          armPending(afterPos, appNext, true, retryDelayMs)
        } else if (appNext.editorText !== proposal.base.editorText) {
          exhausted = {
            owner: proposal.owner,
            run: proposal.run,
            index: proposal.index,
            key: proposal.key,
            base: proposal.base,
            entry: appNext,
          }
        }
      }
      return false
    }
  }

  const current = (pos?: HistoryPosition): HistoryEntry | null => {
    if (!pending && !exhausted) return null
    const resolved = pos ?? deps.readPosition()
    if (pending) {
      if (!pendingMatchesPosition(pending, resolved)) {
        cancel()
        return null
      }
      return pending.entry
    }
    if (exhausted) {
      if (!livePositionMatchesHeld(exhausted, resolved)) {
        exhausted = null
        return null
      }
      return exhausted.entry
    }
    return null
  }

  const currentBase = (pos?: HistoryPosition): HistoryEntryBase | null => {
    if (!pending) return null
    if (!pendingMatchesPosition(pending, pos ?? deps.readPosition())) {
      cancel()
      return null
    }
    return pending.base
  }

  const schedule = (entry: HistoryEntry): boolean => {
    const pos = deps.readPosition()
    if (!entryMatchesPosition(entry, pos)) return false
    if (pending && !pendingMatchesPosition(pending, pos)) cancel()
    if (pending) {
      // Keep the existing non-restarting timer (or single delayed retry timer) while advancing to
      // the latest complete proposal on this owned entry
      pending = { ...pending, entry: cloneHistoryEntry(entry) }
      return true
    }
    armPending(pos, entry, false, delayMs)
    return true
  }

  const updateScroll = (stamp: { scrollPosition?: number; scrollBase?: number }): void => {
    if (!pending) return
    if (!pendingMatchesPosition(pending, deps.readPosition())) {
      cancel()
      return
    }
    pending = {
      ...pending,
      entry: { ...pending.entry, scrollPosition: stamp.scrollPosition, scrollBase: stamp.scrollBase },
    }
  }

  const flush = (patch?: Partial<HistoryEntry> | (() => Partial<HistoryEntry> | undefined)): boolean => commitCurrent(patch)

  const noteRefused = (entry: HistoryEntry, err: unknown): boolean => {
    warnOnce(err)
    const pos = deps.readPosition()
    if (!entryMatchesPosition(entry, pos)) {
      cancel()
      return false
    }
    if (pending && !pendingMatchesPosition(pending, pos)) cancel()
    if (pending && pending.retried) {
      // A single delayed retry is already armed for this entry; refresh its payload without
      // restarting or adding another retry
      pending = { ...pending, entry: cloneHistoryEntry(entry) }
      return true
    }
    armPending(pos, entry, true, retryDelayMs)
    return true
  }

  const takeFor = (owner: string | null, run: number, index: number, key: string | null): DetachedPending | null => {
    const held = pending
    cancel()
    if (!held || !owner) return null
    if (held.owner !== owner || held.run !== run || held.index !== index) return null
    if ((held.key !== null || key !== null) && held.key !== key) return null
    return {
      accountGen,
      owner: held.owner,
      run: held.run,
      index: held.index,
      key: held.key,
      base: entryBase({ ...held.base, index: held.index, owner: held.owner, run: held.run }),
      entry: cloneHistoryEntry(held.entry),
      retried: held.retried,
      deadline: held.deadline,
    }
  }

  const resume = (detached: DetachedPending): boolean => {
    if (detached.accountGen !== accountGen) return false
    const pos = deps.readPosition()
    if (!entryMatchesPosition(detached.entry, pos)) return false
    if (pos.owner !== detached.owner || pos.run !== detached.run || pos.index !== detached.index) return false
    if ((detached.key !== null || pos.key !== null) && pos.key !== detached.key) return false
    if (!sameEntryBase(pos.browserState, detached.base)) return false
    if (pending && !pendingMatchesPosition(pending, pos)) cancel()
    if (pending) {
      const deadline = Math.min(pending.deadline, detached.deadline)
      const rearm = deadline < pending.deadline
      pending = { ...pending, retried: pending.retried || detached.retried, deadline }
      if (rearm) armTimer(Math.max(0, deadline - now()))
      return true
    }
    armPending(pos, detached.entry, detached.retried, Math.max(0, detached.deadline - now()), detached.deadline)
    return true
  }

  return {
    hasPending: () => pending !== null,
    current,
    currentBase,
    schedule,
    updateScroll,
    flush,
    noteRefused,
    takeFor,
    resume,
    resetAccount,
    cancel,
  }
}

// THE VIEW ACTUALLY SHOWN on the current owned entry (query + orderHash), kept independently of
// any armed timer and of the committed browser/session copies: after a Back restore (where
// ignoreStateOnEditorChange suppresses recording) or after a rate-limited retry exhausts, the
// browser still holds an older hash while the page already displays the newer order. Comparing a
// subsequent action against the displayed view prevents a same-order trusted click from pushing a
// spurious entry and discarding Forward
export type DisplayedView = {
  owner: string | null
  run: number
  index: number
  key: string | null
  editorText: string
  orderHash: string
}

export function displayedMatchesPosition(
  displayed: DisplayedView | null,
  pos: Pick<HistoryPosition, 'unsettled' | 'positionUnknown' | 'owner' | 'run' | 'index' | 'key'>,
): boolean {
  if (!displayed || pos.unsettled || pos.positionUnknown || !pos.owner) return false
  if (displayed.owner !== pos.owner || displayed.run !== pos.run || displayed.index !== pos.index) return false
  if (displayed.key !== pos.key) return false
  return true
}

// COMMITTED-BASE SNAPSHOT AND SIDECAR FOR UNCOMMITTED RESTORE FIELDS (Requirement 4, Way 2):
// Keeping hideIndex synchronous on passive remote adds would reintroduce one native replaceState
// per add whenever an expanded fold grows (+1 per add via preserveExpandedHideIndex). Instead,
// hold only the uncommitted restore fields (hideIndex, unsavedTimes, scrollPosition, scrollBase)
// separately against the exact committed browser base, apply them only on a validated return to
// that unchanged browser base (owner, run, index, key, base), and invalidate on replacement,
// truncation, run change, account exit, or base/key mismatch. Never flushes onto a destination.
export type HistoryEntryBase = {
  editorText: string
  orderHash?: string
  hideIndex?: number
  scrollPosition?: number
  scrollBase?: number
  final?: boolean
  intro?: boolean
  scrolledToTop?: boolean
  unsavedTimes?: { id: string; time: number }[]
}

export function entryBase(entry: HistoryEntry): HistoryEntryBase {
  return {
    editorText: entry.editorText,
    orderHash: entry.orderHash,
    hideIndex: entry.hideIndex,
    scrollPosition: entry.scrollPosition,
    scrollBase: entry.scrollBase,
    final: entry.final,
    intro: entry.intro,
    scrolledToTop: entry.scrolledToTop,
    unsavedTimes: entry.unsavedTimes?.map(t => ({ id: t.id, time: t.time })),
  }
}

export function sameEntryBase(state: unknown, base: HistoryEntryBase): boolean {
  if (typeof state !== 'object' || state === null) return false
  const s = state as Record<string, unknown>
  if (
    s.editorText !== base.editorText ||
    s.orderHash !== base.orderHash ||
    s.hideIndex !== base.hideIndex ||
    s.scrollPosition !== base.scrollPosition ||
    s.scrollBase !== base.scrollBase ||
    s.final !== base.final ||
    s.intro !== base.intro ||
    s.scrolledToTop !== base.scrolledToTop
  ) {
    return false
  }
  const a = s.unsavedTimes
  const b = base.unsavedTimes
  if (a === undefined && b === undefined) return true
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    const ai = a[i] as { id?: unknown; time?: unknown } | null
    if (!ai || ai.id !== b[i].id || ai.time !== b[i].time) return false
  }
  return true
}

export type RestoreFields = {
  orderHash?: string
  hideIndex?: number
  unsavedTimes?: { id: string; time: number }[]
  scrollPosition?: number
  scrollBase?: number
  scrolledToTop?: boolean
}

export function currentHistoryView(
  pending: HistoryEntry | null,
  live: HistoryEntry | null,
  held: RestoreFields | null,
): HistoryEntry | null {
  if (pending) return pending
  if (!live) return null
  return held ? { ...live, ...held } : live
}

type HeldRestore = {
  owner: string
  run: number
  index: number
  key: string | null
  base: HistoryEntryBase
  fields: RestoreFields
}

export class UncommittedRestores {
  private entries = new Map<number, HeldRestore>()

  record(
    pos: HistoryPosition,
    proposed: HistoryEntry,
    validatedBase?: HistoryEntryBase,
    shareProposal = false,
  ): boolean {
    if (pos.unsettled || pos.positionUnknown || !pos.owner) return false
    if (!ownEntry(pos.browserState, pos.owner)) return false
    if (pos.browserState.run !== pos.run || pos.browserState.index !== pos.index) return false
    if (proposed.owner !== pos.owner || proposed.run !== pos.run || proposed.index !== pos.index) return false
    if (proposed.editorText !== pos.browserState.editorText) return false
    const existing = this.entries.get(pos.index)
    const base =
      validatedBase && sameEntryBase(pos.browserState, validatedBase)
        ? validatedBase
        : existing && livePositionMatchesHeld(existing, pos)
          ? existing.base
          : entryBase(pos.browserState)
    this.entries.set(pos.index, {
      owner: pos.owner,
      run: pos.run,
      index: pos.index,
      key: pos.key,
      base,
      fields: {
        ...(proposed.orderHash !== undefined ? { orderHash: proposed.orderHash } : {}),
        hideIndex: proposed.hideIndex,
        unsavedTimes: shareProposal ? proposed.unsavedTimes : proposed.unsavedTimes?.map(t => ({ id: t.id, time: t.time })),
        scrollPosition: proposed.scrollPosition,
        scrollBase: proposed.scrollBase,
        ...(proposed.scrolledToTop !== undefined ? { scrolledToTop: proposed.scrolledToTop } : {}),
      },
    })
    return true
  }

  updateScroll(pos: HistoryPosition, stamp: { scrollPosition?: number; scrollBase?: number }): void {
    if (pos.unsettled || pos.positionUnknown || !pos.owner) return
    const held = this.entries.get(pos.index)
    if (!held) return
    if (!livePositionMatchesHeld(held, pos)) {
      this.entries.delete(pos.index)
      return
    }
    held.fields.scrollPosition = stamp.scrollPosition
    held.fields.scrollBase = stamp.scrollBase
  }

  private cloneFields(fields: RestoreFields): RestoreFields {
    return {
      ...(fields.orderHash !== undefined ? { orderHash: fields.orderHash } : {}),
      hideIndex: fields.hideIndex,
      unsavedTimes: fields.unsavedTimes?.map(t => ({ id: t.id, time: t.time })),
      scrollPosition: fields.scrollPosition,
      scrollBase: fields.scrollBase,
      ...(fields.scrolledToTop !== undefined ? { scrolledToTop: fields.scrolledToTop } : {}),
    }
  }

  peekFor(pos: HistoryPosition): RestoreFields | null {
    if (pos.unsettled || pos.positionUnknown || !pos.owner) return null
    const held = this.entries.get(pos.index)
    if (!held || !livePositionMatchesHeld(held, pos)) return null
    return this.cloneFields(held.fields)
  }

  readFor(pos: HistoryPosition): RestoreFields | null {
    if (pos.unsettled || pos.positionUnknown || !pos.owner) return null
    const held = this.entries.get(pos.index)
    if (!held) return null
    if (!livePositionMatchesHeld(held, pos)) {
      this.entries.delete(pos.index)
      return null
    }
    return this.cloneFields(held.fields)
  }

  delete(index: number): void {
    this.entries.delete(index)
  }

  truncate(fromIndex: number): void {
    for (const key of Array.from(this.entries.keys())) if (key >= fromIndex) this.entries.delete(key)
  }

  clear(): void {
    this.entries.clear()
  }

  size(): number {
    return this.entries.size
  }
}
