import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { expect, test } from '@playwright/test'
import { preserveExpandedHideIndex } from '../../src/hide_index.js'

import {
  INPUT_EVENTS,
  PASSIVE_HISTORY_DELAY_MS,
  PASSIVE_HISTORY_RETRY_MS,
  SessionEntries,
  UncommittedRestores,
  adjustedScrollPosition,
  channelMessageActive,
  createPendingHistoryWriter,
  currentHistoryView,
  decodedFragment,
  displayedMatchesPosition,
  entryBase,
  inputActive,
  preserveForeignKeys,
  previousEntryKey,
  isHistoryRateLimitError,
  launchAnchor,
  launchQuery,
  launchIdentity,
  ownEntry,
  pendingMatchesPosition,
  startupPlace,
  stopReturn,
  updatedEntry,
  writeMode,
  type HistoryEntry,
  type HistoryPosition,
  type WriteAsk,
  type WriteMode,
} from '../../src/history_entries.js'

const OWNER = '|alice|'
const entry = (index: number, editorText = '', more: Record<string, unknown> = {}): HistoryEntry => ({ index, owner: OWNER, run: 1, editorText, ...more })

test('an entry is the notebook\'s own only under its owner, with a usable index and the fields the restore reads', () => {
  const full = entry(3, 'free text query', {
    unsavedTimes: [{ id: 'abc', time: 1 }],
    orderHash: 'f00',
    hideIndex: 2,
    scrollPosition: 612.5,
    scrollBase: 510,
    final: true,
    intro: false,
    scrolledToTop: false,
    'sveltekit:history': 1794962777323, // another writer's key is carried, not judged
  })
  expect(ownEntry(full, OWNER)).toBe(true)
  expect(ownEntry(entry(0), OWNER), 'the first view before its position is recorded').toBe(true)
  expect(ownEntry({ ...entry(0), scrollPosition: undefined }, OWNER)).toBe(true)
  expect(ownEntry({ ...full, scrollBase: undefined }, OWNER), 'legacy entry without scrollBase').toBe(true)
  expect(ownEntry({ ...full, scrollBase: 0 }, OWNER), 'zero scrollBase is valid').toBe(true)
  // the owner: another account's entry, an entry of older code (no owner), a session that knows no owner yet
  expect(ownEntry(full, '|bob|')).toBe(false)
  expect(ownEntry({ ...full, owner: undefined }, OWNER)).toBe(false)
  expect(ownEntry(full, null)).toBe(false)
  expect(ownEntry(full, '')).toBe(false)
  // not an entry at all
  for (const state of [null, undefined, 'x', 7, [], { 'sveltekit:history': 1 }]) expect(ownEntry(state, OWNER), JSON.stringify(state)).toBe(false)
  // an index that is no distance
  for (const index of [-1, 1.5, '2', NaN, Infinity, 2 ** 53, undefined]) expect(ownEntry({ ...full, index }, OWNER), String(index)).toBe(false)
  expect(ownEntry({ ...full, index: Number.MAX_SAFE_INTEGER }, OWNER), 'a large index can be legitimate').toBe(true)
  // a field the restore would read in another shape
  const damaged: Record<string, unknown>[] = [
    { run: undefined },
    { run: '1' },
    { run: NaN },
    { editorText: undefined },
    { editorText: 7 },
    { unsavedTimes: 'x' },
    { unsavedTimes: [null] },
    { unsavedTimes: [{ id: 1, time: 1 }] },
    { unsavedTimes: [{ id: 'a', time: '1' }] },
    { hideIndex: '2' },
    { hideIndex: NaN },
    { scrollPosition: '612' },
    { scrollPosition: Infinity },
    { scrollBase: '510' },
    { scrollBase: NaN },
    { scrollBase: Infinity },
    { scrollBase: null },
    { final: 1 },
    { intro: 'yes' },
    { scrolledToTop: 0 },
    { orderHash: 5 },
  ]
  for (const field of damaged) expect(ownEntry({ ...full, ...field }, OWNER), JSON.stringify(field)).toBe(false)
})

test('the session holds the entries it wrote or landed on, whatever the distance between their indexes, and a link is its distance', () => {
  // a tab whose counter is far past the entries the browser still holds: one entry from long ago, then
  // the three the session is among (a slot per index would be five billion objects)
  const FAR = 5_000_000_000
  const entries = new SessionEntries()
  entries.set(3, entry(3, '#long_ago '))
  entries.set(FAR, entry(FAR, 'free text'))
  entries.set(FAR + 1, entry(FAR + 1, '')) // the first view: no query, no link
  entries.set(FAR + 2, entry(FAR + 2, ' #named '))
  entries.set(FAR + 3, entry(FAR + 3, '#last'))
  expect(entries.size, 'stored: the entries, not the indexes').toBe(5)
  expect(entries.length).toBe(FAR + 4)
  expect(entries.get(FAR + 2)?.editorText).toBe(' #named ')
  expect(entries.get(4), 'nothing between').toBeUndefined()
  // the list as seen from the last entry: every held entry with a query but the last, in order, each
  // with the distance history.go takes (the difference of the indexes)
  expect(entries.links(FAR + 3)).toEqual([
    { index: 3, text: '#long_ago', delta: 3 - (FAR + 3) },
    { index: FAR, text: 'free text', delta: -3 },
    { index: FAR + 2, text: '#named', delta: -1 },
  ])
  // from an entry in the middle the same links lead back and ahead; the entry's own link is distance 0
  expect(entries.links(FAR).map(link => link.delta)).toEqual([3 - FAR, 0, 2])
  // from a position that is none of the entries' no distance can be said: no link is offered
  expect(entries.links(null)).toEqual([])
  // the tests' array view keeps the indexes and holds nothing else
  expect(Object.keys(entries.toArray()).map(Number)).toEqual([3, FAR, FAR + 1, FAR + 2, FAR + 3])
  // a new entry at an index replaces the branch ahead: the entries at and past it are dropped
  entries.truncate(FAR + 1)
  expect([entries.size, entries.length, entries.get(FAR + 1)], 'the entry at the index goes with the ones past it').toEqual([2, FAR + 1, undefined])
  entries.set(FAR + 1, entry(FAR + 1, '#pushed'))
  expect(entries.size).toBe(3)
  expect(entries.length).toBe(FAR + 2)
  expect(entries.links(FAR + 1)).toEqual([
    { index: 3, text: '#long_ago', delta: 3 - (FAR + 1) },
    { index: FAR, text: 'free text', delta: -1 },
  ])
  expect(new SessionEntries().length).toBe(0)
  expect(new SessionEntries().links(0)).toEqual([])
})

test("a proposed update is a new object: a write that is then suppressed leaves the entry reached and the session's copy as they were", () => {
  // the entry a traversal during startup reached, as the browser holds it (history.state is a live object)
  // and as the session holds it: left 2200 px down. A scroll at the startup viewport proposes 612; the
  // writer then returns without writing (the session unsettled, or a position that holds no entry)
  const saved = () => entry(7, '#named ', { scrollPosition: 2200, final: true, scrolledToTop: true })
  const reached = saved()
  const entries = new SessionEntries()
  entries.set(7, saved())
  const held = entries.get(7)!
  const proposed = [updatedEntry(reached, { scrollPosition: 612 }), updatedEntry(held, { scrollPosition: 612, scrolledToTop: false })]
  expect(proposed).toEqual([{ ...saved(), scrollPosition: 612 }, { ...saved(), scrollPosition: 612, scrolledToTop: false }])
  expect(reached, 'the entry reached').toEqual(saved())
  expect(entries.get(7), "the session's copy").toEqual(saved())
})

test('adjustedScrollPosition shifts stamped positions by the header-top delta, preserves unstamped entries, and updatedEntry keeps position and stamp paired', () => {
  // Stamped position below header shifts by the padding delta (both grow and shrink, including zoom)
  expect(adjustedScrollPosition({ scrollPosition: 810, scrollBase: 510 }, 850)).toBe(1150)
  expect(adjustedScrollPosition({ scrollPosition: 1150, scrollBase: 850 }, 510)).toBe(810)
  expect(adjustedScrollPosition({ scrollPosition: 850, scrollBase: 433.5 }, 650.25)).toBeCloseTo(1066.75, 5)
  // Top entry (scrollPosition === scrollBase) stays at the new header top after height changes
  expect(adjustedScrollPosition({ scrollPosition: 510, scrollBase: 510 }, 850)).toBe(850)
  expect(adjustedScrollPosition({ scrollPosition: 551, scrollBase: 551 }, 569)).toBe(569)
  // Unstamped legacy entry restores as today; missing position returns undefined; non-finite currentBase keeps raw
  expect(adjustedScrollPosition({ scrollPosition: 810 }, 850)).toBe(810)
  expect(adjustedScrollPosition({ scrollPosition: 810, scrollBase: undefined }, 850)).toBe(810)
  expect(adjustedScrollPosition({ scrollBase: 510 }, 850)).toBeUndefined()
  expect(adjustedScrollPosition(null, 850)).toBeUndefined()
  expect(adjustedScrollPosition({ scrollPosition: 810, scrollBase: 510 }, NaN)).toBe(810)
  // Rewriting another field via updatedEntry keeps scrollPosition and scrollBase paired untouched
  const stamped = entry(2, '#q', { scrollPosition: 810, scrollBase: 510, scrolledToTop: true })
  expect(updatedEntry(stamped, { hideIndex: 12 })).toMatchObject({ scrollPosition: 810, scrollBase: 510 })
  expect(updatedEntry(stamped, { scrolledToTop: false })).toMatchObject({ scrollPosition: 810, scrollBase: 510 })
  const legacy = entry(2, '#q', { scrollPosition: 810 })
  expect(updatedEntry(legacy, { intro: false }).scrollBase).toBeUndefined()
})

// WHERE A SESSION STARTS (startupPlace), over small histories as the browser holds them: a state per
// position and, for a position whose address names an item of the notebook, that name. `launched` applies
// the decisions the route asks at a launch (index.svelte's initialize and its fragment step) to such a history,
// for a page created on one position and, when a traversal arrived while it was starting, standing on another:
// nothing when the place is deferred (the page's handler applies the position once the page is initialized);
// else the launch's first view, written over the state it starts on unless that entry is kept for the
// address's query (launchQuery), and then that query, written over the same position. Each write's mode is
// writeMode's: never a push, and an entry of the notebook's keeps its `final`
type Slot = { state: unknown; names?: string }
const NEW_RUN = 99
const of = (run: number, index: number, editorText: string, more: Record<string, unknown> = {}) => ({ ...entry(index, editorText, more), run })
const MARKER = { owner: OWNER, unknown: true }
const launched = (stack: Slot[], created: number, reached: number | null = null) => {
  const at = reached ?? created
  const place = startupPlace(OWNER, launchIdentity(stack[created].state), stack[at].state, reached !== null)
  if (place.deferred) return { place, stack, at }
  const run = place.run ?? NEW_RUN
  const named = stack[created].names ?? null
  const held = place.held
  const next = stack.slice()
  const write = (query: string, force: boolean) => {
    const mode = writeMode({ user: false, launch: true, force, replace: false, same: query == held?.editorText, final: !!held?.final, first: false, unknown: false, fragment: false })
    expect(mode, `the launch's write of '${query}'`).toBe('update')
    next[at] = { ...next[at], state: of(run, place.index, query, { final: held ? !!held.final : true }) }
  }
  if (!launchQuery(place, named).kept) write('', false)
  if (named) write(named + ' ', true)
  return { place, stack: next, at }
}

test('a session starts on the entry the page was created on, or defers to the position a traversal reached: never a write over that position', () => {
  // two runs of one notebook, each with a free-text query as its second entry: the same index, the same
  // (root) address. Run 22 was started from a cleared position after run 11
  const two: Slot[] = [
    { state: of(11, 0, '', { final: true }) },
    { state: of(11, 1, 'the older query') },
    { state: of(11, 2, '#ahead ', { final: true }), names: '#ahead' },
    { state: MARKER },
    { state: of(22, 0, '', { final: true }) },
    { state: of(22, 1, 'the later query') },
  ]
  // a reload on run 22's query, and Back while the page starts, to run 11's: a move, whatever the index
  let result = launched(two, 5, 1)
  expect(result.place).toEqual({ deferred: true, index: 0, run: null, held: null })
  expect(result.stack, 'the older query and the entries ahead of it are as they were').toEqual(two)
  // the same when the older entry is final
  const finals = two.map((slot, i) => (i == 1 ? { state: of(11, 1, 'the older query', { final: true }) } : slot))
  expect(launched(finals, 5, 1).stack).toEqual(finals)
  // another entry of the same run is a move too; the entry the page was created on is none (a restored tab can
  // send a popstate for it): the page launches on it, continuing it, its first view over the entry that is not final
  expect(launched(two, 5, 4).place.deferred).toBe(true)
  result = launched(two, 5, 5)
  expect(result.place).toEqual({ deferred: false, index: 1, run: 22, held: two[5].state })
  expect(result.stack.map(slot => (slot.state as HistoryEntry).editorText)).toEqual(['', 'the older query', '#ahead ', undefined, '', ''])
  expect(launched(two, 5).stack, 'as a reload without a traversal').toEqual(result.stack)
  // a reload on a final entry whose address names an item: the entry is kept while the first view shows, the
  // address's query is written over it, and nothing is added or dropped (until 2026-11-19: two pushes)
  expect(launched(two, 2).stack, 'a reload on the entry of #ahead').toEqual(two)
  // the address's query: pending whenever the address is not empty (cancellable, whether or not it names an
  // item yet), and the entry kept only where the page starts on an entry of the notebook's
  const start = (state: unknown, traversed = false) => startupPlace(OWNER, launchIdentity(two[5].state), state, traversed)
  expect(launchQuery(start(two[5].state), '#late')).toEqual({ pending: true, kept: true })
  expect(launchQuery(start(two[5].state), '')).toEqual({ pending: false, kept: false })
  expect(launchQuery(start(two[5].state), null)).toEqual({ pending: false, kept: false })
  expect(launchQuery(start(MARKER), '#late'), 'on a state that is no entry of the notebook').toEqual({ pending: true, kept: false })
  expect(launchQuery(start(two[1].state, true), '#late'), 'deferred to the position a traversal reached').toEqual({ pending: false, kept: false })

  // a cleared position whose address names an item X, then the notebook's entry Q, whose address names Q
  const marked: Slot[] = [{ state: MARKER, names: '#X' }, { state: of(22, 0, '#Q ', { final: true }), names: '#Q' }]
  // a reload on Q and Back while the page starts: the position stays unnumbered, and Q is still ahead
  result = launched(marked, 1, 0)
  expect(result.place.deferred).toBe(true)
  expect(result.stack, 'the marker is not renumbered, X is not pushed, Q is not dropped').toEqual(marked)
  // the same on first reaching another notebook's entry there, an entry of older code, or a native fragment's position
  for (const state of [{ ...of(22, 0, 'theirs'), owner: '|bob|' }, { index: 0, editorText: 'older code' }, null]) {
    const foreign: Slot[] = [{ state, names: '#X' }, marked[1]]
    result = launched(foreign, 1, 0)
    expect(result.place.deferred, JSON.stringify(state)).toBe(true)
    expect(result.stack).toEqual(foreign)
  }
  // a reload of a tab that stands on the marker is a launch: a new run from 0 there, its address's query
  // written over the same position, and Q still ahead (until 2026-11-19 the query was pushed, and Q dropped)
  result = launched(marked, 0)
  expect(result.place).toEqual({ deferred: false, index: 0, run: null, held: null })
  expect(result.stack.map(slot => slot.state)).toEqual([of(NEW_RUN, 0, '#X ', { final: true }), marked[1].state])
  // a traversal that ends on a position without a numbered entry is always a move: nothing tells two apart
  expect(launched([{ state: MARKER }, { state: MARKER }], 1, 0).place.deferred).toBe(true)
  expect(launched([{ state: MARKER }], 0, 0).place.deferred).toBe(true)
})

test('a fragment is read as text, and a malformed one names nothing', () => {
  expect(decodedFragment('#e2e_target/sub')).toBe('#e2e_target/sub')
  expect(decodedFragment('#a%20label%2Fsub')).toBe('#a label/sub')
  expect(decodedFragment('')).toBe('')
  // a `%` that is no escape: decodeURIComponent throws on each of these
  for (const hash of ['#100%', '#%', '#%zz', '#a%2', '#%E0%A4%A']) {
    expect(() => decodeURIComponent(hash), hash).toThrow(URIError)
    expect(decodedFragment(hash), hash).toBe('')
  }
})

test('a stop goes back to the position of the entry the session is on, by its key, and says which way the browser had moved; no return where none can be said', () => {
  // the browser's list as the Navigation API gives it: another account's two entries, the notebook's two, one of older code
  const places = ['a1', 'a2', 'n1', 'n2', 'old'].map((key, index) => ({ key, index }))
  // Back from the notebook's first entry onto the other account's: forward again to the entry the page shows
  expect(stopReturn(places, 'a2', 'n1')).toEqual({ key: 'n1', forward: false })
  // Forward from its last entry onto the one of older code: back again
  expect(stopReturn(places, 'old', 'n2')).toEqual({ key: 'n2', forward: true })
  // a jump (a long press on Back, a second Back before the first return has landed): the return is to the
  // KEY, whatever the distance
  expect(stopReturn(places, 'a1', 'n2')).toEqual({ key: 'n2', forward: false })
  // the index is the position's place in the list NOW: the browser has dropped its first two positions
  const shifted = places.slice(2).map(({ key }, index) => ({ key, index }))
  expect(stopReturn(shifted, 'old', 'n1')).toEqual({ key: 'n1', forward: true })
  // no return, and the page stays on the position as before the stop:
  expect(stopReturn(null, 'a2', 'n1'), 'a browser without the Navigation API').toBeNull()
  expect(stopReturn(places, null, 'n1'), 'no key for the position landed on').toBeNull()
  expect(stopReturn(places, 'a2', null), 'the session holds no entry at a position it knows').toBeNull()
  expect(stopReturn(shifted, 'old', 'a2'), "the held position is no longer in the browser's list").toBeNull()
  expect(stopReturn(shifted, 'a1', 'n1'), 'the position landed on is not in the list').toBeNull()
  expect(stopReturn(places, 'n1', 'n1'), 'the held position itself, its entry replaced by another writer').toBeNull()
})

test("the entry a page was created on is a stop's return address only when its whole state was an entry of this notebook's", () => {
  const anchor = (state: unknown, owner: string | null = OWNER) => launchAnchor(launchIdentity(state), owner)
  expect(anchor(entry(3, 'a query', { scrollPosition: 640, final: true }))).toBe(true)
  expect(anchor(of(11, 1, "an older run's entry")), 'an entry of an older run is the notebook\'s too').toBe(true)
  // states that NAME the notebook and are no entry the restore can consume: the owner alone admitted each
  // (a reload on one, an early Back onto another rejected position, and the app asked for a trip back to it)
  const named: [unknown, string][] = [
    [MARKER, 'a cleared position'],
    [{ ...MARKER, fragment: true }, "a fragment's own position"],
    [{ ...entry(3, 'q'), index: -1 }, 'a numbered state whose index is no distance'],
    [{ owner: OWNER, index: 3, editorText: 'q' }, 'one without a run'],
    [{ ...entry(3, 'q'), editorText: 7 }, 'one whose query is no text'],
    [{ ...entry(3, 'q'), scrollPosition: 'top' }, 'one whose position is no number'],
  ]
  for (const [state, why] of named) {
    expect(launchIdentity(state).owner, why).toBe(OWNER)
    expect(anchor(state), why).toBe(false)
  }
  // an entry of another notebook's, well formed under its own owner; one of older code; no state; no notebook yet
  expect(launchIdentity({ ...entry(3, 'q'), owner: '|bob|' }).own).toBe(true)
  expect(anchor({ ...entry(3, 'q'), owner: '|bob|' })).toBe(false)
  expect(anchor({ index: 3, editorText: 'q' })).toBe(false)
  expect(anchor(null)).toBe(false)
  expect(anchor(entry(3, 'q'), null)).toBe(false)
  expect(launchAnchor(null, OWNER)).toBe(false)
  // the identity that startupPlace compares is the three fields, as before: a launch on a marker is a launch there
  expect(startupPlace(OWNER, launchIdentity(MARKER), MARKER, false)).toEqual({ deferred: false, index: 0, run: null, held: null })
  expect(startupPlace(OWNER, launchIdentity(entry(3, 'q')), entry(3, 'q'), true).deferred, 'the same entry again is no move').toBe(false)
})

// THE WRITE DECISION (2026-11-19, the owner: "changes that are not triggered by a user action should not add new
// steps"): by the write's origin, the entry the browser is on and what the write asks for. `ask()` is a passive
// re-ranking of the same query on a final entry that is not the launch's
test("a history write is a step only as the user's: by its origin, never by what it asks for", () => {
  const ask = (more: Partial<WriteAsk> = {}): WriteAsk => ({ user: false, launch: false, force: false, replace: false, same: true, final: true, first: false, unknown: false, fragment: false, ...more })
  const rows: [string, Partial<WriteAsk>, WriteMode][] = [
    // not the user's: never a push, whatever is asked; the entry keeps what is its own
    ['a passive re-ranking on a final entry', {}, 'update'],
    ['a passive re-ranking on an entry that is not final', { final: false }, 'update'],
    ["a passive re-ranking on the launch's first view", { first: true }, 'update'],
    ['a passive new query (MindBox.set from a timer)', { same: false }, 'update'],
    ["a passive forced entry (a select from a timer, an autorun's /run query)", { force: true, same: false }, 'update'],
    ['a passive replacement (the selected item deleted by item code)', { replace: true, same: false }, 'update'],
    ["the launch's first view over a final entry of another query", { launch: true, same: false }, 'update'],
    ["the launch's forced query, the address's, over its entry", { launch: true, force: true, same: false }, 'update'],
    ["the launch's write while the user's input is being handled is the launch's still", { launch: true, user: true, force: true, same: false }, 'update'],
    // on a position that holds no entry: nothing but the user's navigation
    ['a passive re-ranking under a dropped edit on a position that holds no entry', { unknown: true, same: false }, 'none'],
    ['a passive forced entry there', { unknown: true, force: true, same: false }, 'none'],
    ['a passive re-ranking of the same query there', { unknown: true }, 'none'],
    ["the user's new query there", { unknown: true, user: true, same: false }, 'push'],
    ["the user's forced entry there", { unknown: true, user: true, force: true }, 'push'],
    ["the user's re-ranking of the same query there", { unknown: true, user: true }, 'none'],
    ["the user's replacement there", { unknown: true, user: true, replace: true, same: false }, 'none'],
    // a native fragment's own position is taken, whoever asks
    ["a native fragment's query", { fragment: true, unknown: true, force: true, same: false }, 'push'],
    ['a native fragment that names the view shown', { fragment: true, unknown: true, force: true }, 'push'],
    // the user's: as before the rule
    ["the user's new query on a final entry", { user: true, same: false }, 'push'],
    ["the user's new query on an entry that is not final (typing)", { user: true, same: false, final: false }, 'replace'],
    ["the user's forced entry on an entry that is not final (a tag's click)", { user: true, force: true, same: false, final: false }, 'push'],
    ["the user's re-ranking on a final entry", { user: true }, 'push'],
    ["the user's re-ranking on an entry that is not final", { user: true, final: false }, 'replace'],
    ["the user's re-ranking on the launch's first view", { user: true, first: true }, 'update'],
    ["the user's forced entry on the launch's first view", { user: true, first: true, force: true }, 'push'],
    ["the user's replacement on a final entry (their deletion of the selected item)", { user: true, replace: true, same: false }, 'replace'],
    ["the user's forced entry wins over a replacement", { user: true, force: true, replace: true, same: false }, 'push'],
  ]
  for (const [name, more, mode] of rows) expect(writeMode(ask(more)), name).toBe(mode)
})

test("the user's input is a trusted input event in dispatch: not one kept afterwards, not one a script dispatches, not a traversal or a scroll", () => {
  expect(inputActive({ isTrusted: true, type: 'click', eventPhase: 2 })).toBe(true)
  expect(inputActive({ isTrusted: true, type: 'keydown', eventPhase: 1 })).toBe(true)
  expect(inputActive({ isTrusted: true, type: 'input', eventPhase: 3 })).toBe(true)
  expect(inputActive({ isTrusted: true, type: 'click', eventPhase: 0 }), 'kept after its dispatch').toBe(false)
  expect(inputActive({ isTrusted: false, type: 'click', eventPhase: 2 }), 'dispatched by a script').toBe(false)
  expect(inputActive({ isTrusted: true, type: 'popstate', eventPhase: 2 }), 'a traversal').toBe(false)
  expect(inputActive({ isTrusted: true, type: 'scroll', eventPhase: 2 }), "a scroll (a script's scroll makes one too)").toBe(false)
  expect(inputActive(undefined)).toBe(false)
  expect(INPUT_EVENTS, 'a native drag ends with dragend').toContain('dragend')
})

test('a relayed channel message is a trusted BroadcastChannel message in dispatch: not kept afterwards, not synthetic, not another target or type', () => {
  const ch = new BroadcastChannel('history_entries_unit')
  try {
    expect(channelMessageActive({ isTrusted: true, type: 'message', eventPhase: 2, target: ch })).toBe(true)
    expect(channelMessageActive({ isTrusted: true, type: 'message', eventPhase: 0, target: ch }), 'kept after its dispatch').toBe(false)
    expect(channelMessageActive({ isTrusted: true, type: 'message', eventPhase: 1, target: ch }), 'not AT_TARGET').toBe(false)
    expect(channelMessageActive({ isTrusted: true, type: 'message', eventPhase: 3, target: ch }), 'not AT_TARGET').toBe(false)
    expect(channelMessageActive({ isTrusted: true, type: 'message', eventPhase: undefined, target: ch }), 'missing phase').toBe(false)
    expect(channelMessageActive({ isTrusted: false, type: 'message', eventPhase: 2, target: ch }), 'dispatched by a script').toBe(false)
    expect(channelMessageActive({ isTrusted: true, type: 'messageerror', eventPhase: 2, target: ch }), 'wrong event type').toBe(false)
    expect(channelMessageActive({ isTrusted: true, type: 'click', eventPhase: 2, target: ch }), 'input event, not message').toBe(false)
    expect(channelMessageActive({ isTrusted: true, type: 'message', eventPhase: 2, target: new EventTarget() }), 'another EventTarget').toBe(false)
    expect(channelMessageActive({ isTrusted: true, type: 'message', eventPhase: 2, target: {} }), 'plain object target').toBe(false)
    expect(channelMessageActive({ isTrusted: true, type: 'message', eventPhase: 2, target: null }), 'null target').toBe(false)
    expect(channelMessageActive(null)).toBe(false)
    expect(channelMessageActive(undefined)).toBe(false)
  } finally {
    ch.close()
  }
})

// CONTROLLED-TIME TESTS FOR PASSIVE REMOTE REORDER COALESCING AND REFUSAL CONTAINMENT
type FakeTimer = { id: number; at: number; fn: () => void; cancelled: boolean }
function makeFakeClock() {
  let now = 0
  let nextId = 1
  const timers: FakeTimer[] = []
  return {
    now: () => now,
    setTimer: (fn: () => void, ms: number) => {
      const t: FakeTimer = { id: nextId++, at: now + ms, fn, cancelled: false }
      timers.push(t)
      return t
    },
    clearTimer: (handle: unknown) => {
      ;(handle as FakeTimer).cancelled = true
    },
    advance: (ms: number) => {
      const target = now + ms
      while (true) {
        const due = timers.filter(t => !t.cancelled && t.at <= target).sort((a, b) => a.at - b.at || a.id - b.id)[0]
        if (!due) break
        due.cancelled = true
        now = due.at
        due.fn()
      }
      now = target
    },
    pendingCount: () => timers.filter(t => !t.cancelled).length,
  }
}

test('isHistoryRateLimitError matches only browser history rate-limit SecurityError, never other SecurityError or other errors', () => {
  expect(isHistoryRateLimitError(new DOMException('Attempt to use history.replaceState() more than 100 times per 10 seconds', 'SecurityError'))).toBe(true)
  expect(isHistoryRateLimitError(new DOMException('Attempt to use history.pushState() more than 100 times per 10 seconds', 'SecurityError'))).toBe(true)
  expect(isHistoryRateLimitError(new DOMException('Too many calls to Location or History APIs within a short timeframe.', 'SecurityError'))).toBe(true)
  // other SecurityError causes (cross-origin URL) and non-SecurityError throws must propagate
  expect(isHistoryRateLimitError(new DOMException("Failed to execute 'replaceState' on 'History': A history state object with URL 'https://other.example/' cannot be created in a document with origin 'https://mind.page'.", 'SecurityError'))).toBe(false)
  expect(isHistoryRateLimitError(new DOMException('Attempt to use history.replaceState() to change the URL origin', 'SecurityError'))).toBe(false)
  expect(isHistoryRateLimitError(new DOMException('Blocked operation: more than 100 times per 10 seconds', 'SecurityError'))).toBe(false)
  expect(isHistoryRateLimitError(new DOMException('Cross-origin: Attempt to use history.replaceState() more than 100 times per 10 seconds', 'SecurityError'))).toBe(false)
  expect(isHistoryRateLimitError(new DOMException('could not be cloned', 'DataCloneError'))).toBe(false)
  expect(isHistoryRateLimitError(new TypeError('more than 100 times per 10 seconds'))).toBe(false)
  expect(isHistoryRateLimitError(null)).toBe(false)
  expect(isHistoryRateLimitError('SecurityError')).toBe(false)
})

test('pending history writer coalesces overlapping bursts on a non-restarting 250 ms timer, exposes pending base, and flushes on departure', () => {
  const clock = makeFakeClock()
  let browserState: unknown = entry(2, '#q', { orderHash: 'h0', final: true, scrollPosition: 400, hideIndex: 10 })
  let pos: HistoryPosition = { unsettled: false, positionUnknown: false, owner: OWNER, run: 1, index: 2, key: 'k2', browserState }
  const committed: HistoryEntry[] = []
  const warns: unknown[] = []
  const writer = createPendingHistoryWriter({
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    readPosition: () => ({ ...pos, browserState }),
    commit: e => {
      browserState = { ...e }
      committed.push(e)
    },
    onRateLimitWarn: err => warns.push(err),
  })

  // First proposal at t=0 starts the 250 ms timer
  expect(writer.schedule(entry(2, '#q', { orderHash: 'h1', final: true, scrollPosition: 400, hideIndex: 10 }))).toBe(true)
  expect(writer.hasPending()).toBe(true)
  expect(writer.current()?.orderHash).toBe('h1')
  expect(committed).toEqual([])

  // Second overlapping proposal at t=100 replaces payload WITHOUT restarting the timer
  clock.advance(100)
  expect(writer.schedule(entry(2, '#q', { orderHash: 'h2', final: true, scrollPosition: 400, hideIndex: 10 }))).toBe(true)
  expect(writer.current()?.orderHash).toBe('h2')
  expect(committed).toEqual([])

  // At t=249 still not flushed; at t=250 (150 ms after second proposal) flushes ONCE with latest h2
  clock.advance(149)
  expect(committed).toEqual([])
  clock.advance(1)
  expect(committed.map(e => e.orderHash)).toEqual(['h2'])
  expect(writer.hasPending()).toBe(false)
  expect(writer.current()).toBeNull()

  // New burst after flush starts a fresh timer and can be flushed synchronously before an app departure
  expect(writer.schedule(entry(2, '#q', { orderHash: 'h3', final: true, scrollPosition: 400, hideIndex: 10 }))).toBe(true)
  clock.advance(50)
  expect(writer.flush()).toBe(true)
  expect(committed.map(e => e.orderHash)).toEqual(['h2', 'h3'])
  expect(writer.hasPending()).toBe(false)
  clock.advance(PASSIVE_HISTORY_DELAY_MS * 2)
  expect(committed.length, 'no duplicate commit after flush').toBe(2)
  expect(warns).toEqual([])
})

test('pending history writer validates owner, run, index, browser key and browser state, cancelling stale work', () => {
  const clock = makeFakeClock()
  const base = entry(3, '#q', { orderHash: 'h0', final: true })
  let pos: HistoryPosition = { unsettled: false, positionUnknown: false, owner: OWNER, run: 1, index: 3, key: 'k3', browserState: base }
  const committed: HistoryEntry[] = []
  const writer = createPendingHistoryWriter({
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    readPosition: () => pos,
    commit: e => {
      pos = { ...pos, browserState: e }
      committed.push(e)
    },
    onRateLimitWarn: () => {},
  })

  const mismatches: [string, Partial<HistoryPosition>][] = [
    ['account changed (owner)', { owner: '|bob|' }],
    ['new run at same index', { run: 2, browserState: { ...base, run: 2 } }],
    ['moved to another index', { index: 4, browserState: entry(4, '#other') }],
    ['reused (run, index) on a new browser key', { key: 'k3_reused' }],
    ['same-slot replacement with another valid query at same owner/run/index/key', { browserState: entry(3, '#other_valid', { orderHash: 'h_other', final: true }) }],
    ['positionUnknown after traversal to foreign state', { positionUnknown: true }],
    ['unsettled session', { unsettled: true }],
    ['live browser state replaced by another account', { browserState: { ...base, owner: '|bob|' } }],
    ['live browser state replaced by cleared marker', { browserState: { owner: OWNER, unknown: true } }],
    ['live browser state on another index without Navigation API (WebKit key=null)', { key: null, browserState: entry(2, '#prev') }],
  ]

  for (const [why, patch] of mismatches) {
    pos = { unsettled: false, positionUnknown: false, owner: OWNER, run: 1, index: 3, key: patch.key === null ? null : 'k3', browserState: base }
    expect(writer.schedule(entry(3, '#q', { orderHash: 'h1', final: true })), why).toBe(true)
    pos = { ...pos, ...patch }
    expect(writer.current(), `current() rejects ${why}`).toBeNull()
    expect(writer.hasPending(), `cancelled on mismatch: ${why}`).toBe(false)
    clock.advance(PASSIVE_HISTORY_DELAY_MS + 10)
    expect(committed, `never commits stale proposal on ${why}`).toEqual([])
  }

  // Also test timer firing directly when position drifted without calling current() first
  pos = { unsettled: false, positionUnknown: false, owner: OWNER, run: 1, index: 3, key: 'k3', browserState: base }
  writer.schedule(entry(3, '#q', { orderHash: 'h_drift', final: true }))
  pos = { ...pos, key: 'k3_other' }
  clock.advance(PASSIVE_HISTORY_DELAY_MS)
  expect(committed, 'timer callback refuses drifted key').toEqual([])
  expect(writer.hasPending()).toBe(false)

  // Same-slot replacement pinned beside different-key case: timer callback refuses superseded base
  pos = { unsettled: false, positionUnknown: false, owner: OWNER, run: 1, index: 3, key: 'k3', browserState: base }
  writer.schedule(entry(3, '#q', { orderHash: 'h_slot_stale', final: true }))
  pos = { ...pos, browserState: entry(3, '#replaced_in_same_slot', { orderHash: 'h_replaced', final: true }) }
  clock.advance(PASSIVE_HISTORY_DELAY_MS)
  expect(committed, 'timer callback refuses same-slot replacement with superseded base').toEqual([])
  expect(writer.hasPending()).toBe(false)

  // Delayed flush preserves live router metadata keys omitted by the proposal
  const withRouter = entry(3, '#q', {
    orderHash: 'h0',
    final: true,
    'sveltekit:history': 7,
    'sveltekit:states': { view: 'kept' },
  })
  pos = { unsettled: false, positionUnknown: false, owner: OWNER, run: 1, index: 3, key: 'k3', browserState: withRouter }
  expect(writer.schedule(entry(3, '#q', { orderHash: 'h_router', final: true }))).toBe(true)
  clock.advance(PASSIVE_HISTORY_DELAY_MS)
  expect(committed.length).toBe(1)
  expect(committed[0].orderHash).toBe('h_router')
  expect(committed[0]['sveltekit:history'], 'preserved live router history key').toBe(7)
  expect(committed[0]['sveltekit:states'], 'preserved live router states key').toEqual({ view: 'kept' })
  expect(
    preserveForeignKeys({ ...base, 'sveltekit:history': 3 }, entry(3, '#q', { orderHash: 'h_x' }))['sveltekit:history'],
  ).toBe(3)
  committed.length = 0

  // Retry after rate-limit refusal takes live router metadata on every attempt: updated foreign
  // keys overwrite stale ones, deleted foreign keys are never resurrected, and changed app bases
  // are still rejected
  const retryClock = makeFakeClock()
  let retryLive: HistoryEntry = entry(3, '#q', {
    orderHash: 'h0',
    final: true,
    'sveltekit:history': 1,
    'sveltekit:states': { view: 'initial' },
    'router:extra': 'drop-me',
  })
  let retryPos: HistoryPosition = {
    unsettled: false,
    positionUnknown: false,
    owner: OWNER,
    run: 1,
    index: 3,
    key: 'k3',
    browserState: retryLive,
  }
  let retryFail = 1
  const retryCommitted: HistoryEntry[] = []
  const retryWriter = createPendingHistoryWriter({
    setTimer: retryClock.setTimer,
    clearTimer: retryClock.clearTimer,
    now: retryClock.now,
    readPosition: () => retryPos,
    commit: e => {
      if (retryFail > 0) {
        retryFail--
        throw new DOMException('Attempt to use history.replaceState() more than 100 times per 10 seconds', 'SecurityError')
      }
      retryCommitted.push(e)
    },
    onRateLimitWarn: () => {},
  })
  expect(
    retryWriter.schedule(
      entry(3, '#q', {
        orderHash: 'h_retry_router',
        final: true,
        'sveltekit:history': 1,
        'router:extra': 'drop-me',
      }),
    ),
  ).toBe(true)
  retryClock.advance(PASSIVE_HISTORY_DELAY_MS)
  expect(retryCommitted.length, 'attempt 1 refused').toBe(0)
  expect(retryWriter.hasPending(), 'retry armed after refusal').toBe(true)
  // Mutate foreign keys on live browser state (1 -> 2, delete router:extra) while keeping app base intact
  retryLive = entry(3, '#q', {
    orderHash: 'h0',
    final: true,
    'sveltekit:history': 2,
    'sveltekit:states': { view: 'updated' },
  })
  retryPos = { ...retryPos, browserState: retryLive }
  retryClock.advance(PASSIVE_HISTORY_RETRY_MS)
  expect(retryCommitted.length, 'retry succeeded').toBe(1)
  expect(retryCommitted[0].orderHash).toBe('h_retry_router')
  expect(retryCommitted[0]['sveltekit:history'], 'retry took updated live router key 2 (not stale 1)').toBe(2)
  expect(retryCommitted[0]['sveltekit:states'], 'retry took updated live router states').toEqual({ view: 'updated' })
  expect(
    Object.prototype.hasOwnProperty.call(retryCommitted[0], 'router:extra'),
    'retry did NOT resurrect deleted foreign key',
  ).toBe(false)
  // Direct preserveForeignKeys also drops stale foreign keys from proposal and takes current live ones
  const refreshed = preserveForeignKeys(
    retryLive,
    entry(3, '#q', { orderHash: 'h_x', 'sveltekit:history': 1, 'router:extra': 'stale' }),
  )
  expect(refreshed['sveltekit:history']).toBe(2)
  expect(Object.prototype.hasOwnProperty.call(refreshed, 'router:extra')).toBe(false)
  // Changing an app field on browserState during retry wait still rejects the retry
  retryCommitted.length = 0
  retryFail = 1
  expect(retryWriter.schedule(entry(3, '#q', { orderHash: 'h_retry_app_change', final: true }))).toBe(true)
  retryClock.advance(PASSIVE_HISTORY_DELAY_MS)
  expect(retryWriter.hasPending()).toBe(true)
  retryPos = {
    ...retryPos,
    browserState: entry(3, '#other_app_query', { orderHash: 'h0', final: true, 'sveltekit:history': 3 }),
  }
  retryClock.advance(PASSIVE_HISTORY_RETRY_MS)
  expect(retryCommitted, 'retry still rejects changed app base').toEqual([])
  expect(retryWriter.hasPending()).toBe(false)

  // WebKit path (key === null on both sides) matches when owner, run, index and browserState agree
  pos = { unsettled: false, positionUnknown: false, owner: OWNER, run: 1, index: 3, key: null, browserState: base }
  expect(
    pendingMatchesPosition(
      { owner: OWNER, run: 1, index: 3, key: null, base: entryBase(base), entry: base, retried: false, deadline: 250 },
      pos,
    ),
  ).toBe(true)
  expect(writer.schedule(entry(3, '#q', { orderHash: 'h_webkit', final: true }))).toBe(true)
  clock.advance(PASSIVE_HISTORY_DELAY_MS)
  expect(committed.map(e => e.orderHash)).toEqual(['h_webkit'])

  // current() returns null without reading browser position when nothing is pending (avoids allocation on every idle scroll)
  let idleReads = 0
  const idleWriter = createPendingHistoryWriter({
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    readPosition: () => {
      idleReads++
      return pos
    },
    commit: () => {},
    onRateLimitWarn: () => {},
  })
  expect(idleWriter.current()).toBeNull()
  expect(idleReads, 'idle current() performs zero readPosition calls').toBe(0)
})

test('pending history writer contains passive rate-limit refusal (warn once, at most one delayed retry), propagates non-rate-limit errors, and preserves takeFor across stop return', () => {
  const clock = makeFakeClock()
  let browserState: unknown = entry(1, '#q', { orderHash: 'h0', final: true })
  const session = new SessionEntries()
  session.set(1, browserState as HistoryEntry)
  let pos: HistoryPosition = { unsettled: false, positionUnknown: false, owner: OWNER, run: 1, index: 1, key: 'k1', browserState }
  let failNext = 0
  let failErr: unknown = new DOMException('Attempt to use history.replaceState() more than 100 times per 10 seconds', 'SecurityError')
  let attempts = 0
  const warns: unknown[] = []
  const writer = createPendingHistoryWriter({
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    readPosition: () => ({ ...pos, browserState }),
    commit: e => {
      attempts++
      if (failNext > 0) {
        failNext--
        throw failErr
      }
      browserState = { ...e }
      session.set(e.index, { ...e })
    },
    onRateLimitWarn: err => warns.push(err),
  })

  // 1. Refused once -> session copy stays at h0, warns once, delayed retry succeeds after 10.1 s
  failNext = 1
  writer.schedule(entry(1, '#q', { orderHash: 'h1', final: true }))
  clock.advance(PASSIVE_HISTORY_DELAY_MS)
  expect(attempts).toBe(1)
  expect(warns.length).toBe(1)
  expect(session.get(1)?.orderHash, 'session copy uncommitted on refusal').toBe('h0')
  expect(writer.hasPending(), 'single delayed retry armed').toBe(true)

  // Overlapping reorder during retry wait refreshes payload without restarting retry timer
  clock.advance(5_000)
  writer.schedule(entry(1, '#q', { orderHash: 'h1_newer', final: true }))
  clock.advance(PASSIVE_HISTORY_RETRY_MS - 5_000)
  expect(attempts).toBe(2)
  expect(session.get(1)?.orderHash, 'retry committed latest h1_newer').toBe('h1_newer')
  expect(writer.hasPending()).toBe(false)

  // 2. Repeated refusal -> at most ONE retry, still warned only once
  failNext = 5
  const attemptsBefore = attempts
  writer.schedule(entry(1, '#q', { orderHash: 'h2', final: true }))
  clock.advance(PASSIVE_HISTORY_DELAY_MS)
  clock.advance(PASSIVE_HISTORY_RETRY_MS)
  clock.advance(PASSIVE_HISTORY_RETRY_MS * 3)
  expect(attempts - attemptsBefore, 'initial attempt + 1 retry only').toBe(2)
  expect(warns.length, 'warned once across repeated refusals').toBe(1)
  expect(writer.hasPending()).toBe(false)
  expect(session.get(1)?.orderHash, 'session copy unchanged when retry refused').toBe('h1_newer')

  // 3. noteRefused (from passive scroll/macro timer) warns once and retries at most once
  failNext = 0
  const beforeScroll = attempts
  expect(writer.noteRefused(entry(1, '#q', { orderHash: 'h1_newer', scrollPosition: 777, final: true }), failErr)).toBe(true)
  expect(writer.hasPending()).toBe(true)
  clock.advance(PASSIVE_HISTORY_RETRY_MS)
  expect(attempts - beforeScroll).toBe(1)
  expect(session.get(1)?.scrollPosition).toBe(777)
  expect(warns.length).toBe(1)

  // 4. Non-rate-limit SecurityError (e.g. cross-origin) is NEVER swallowed
  failNext = 1
  failErr = new DOMException('A history state object with URL cannot be created in a document with origin', 'SecurityError')
  writer.schedule(entry(1, '#q', { orderHash: 'h_cross', final: true }))
  expect(() => clock.advance(PASSIVE_HISTORY_DELAY_MS)).toThrow(/cannot be created in a document with origin/)
  expect(writer.hasPending()).toBe(false)

  // 5. takeFor captures held entry's pending proposal across a stop and cancels timer immediately
  failNext = 0
  writer.schedule(entry(1, '#q', { orderHash: 'h_stop', final: true }))
  const taken = writer.takeFor(OWNER, 1, 1, 'k1')
  expect(taken?.entry.orderHash).toBe('h_stop')
  expect(writer.hasPending()).toBe(false)
  expect(clock.pendingCount()).toBe(0)
  // Mismatched takeFor returns null
  writer.schedule(entry(1, '#q', { orderHash: 'h_stop2', final: true }))
  expect(writer.takeFor(OWNER, 1, 1, 'wrong_key')).toBeNull()
  expect(writer.hasPending()).toBe(false)

  // 6. Stop/resume across refusal must preserve deadline and retry budget (250 ms and 10,350 ms only)
  const stopClock = makeFakeClock()
  let stopBrowser: unknown = entry(1, '#q', { orderHash: 'h0', final: true })
  const stopAttemptTimes: number[] = []
  const stopPos: HistoryPosition = {
    unsettled: false,
    positionUnknown: false,
    owner: OWNER,
    run: 1,
    index: 1,
    key: 'k1',
    browserState: stopBrowser,
  }
  const stopWriter = createPendingHistoryWriter({
    setTimer: stopClock.setTimer,
    clearTimer: stopClock.clearTimer,
    now: stopClock.now,
    readPosition: () => ({ ...stopPos, browserState: stopBrowser }),
    commit: () => {
      stopAttemptTimes.push(stopClock.now())
      throw new DOMException('Attempt to use history.replaceState() more than 100 times per 10 seconds', 'SecurityError')
    },
    onRateLimitWarn: () => {},
  })
  stopWriter.schedule(entry(1, '#q', { orderHash: 'h_stop_retry', final: true }))
  stopClock.advance(250)
  expect(stopAttemptTimes).toEqual([250])
  stopClock.advance(10)
  const heldAfterRefusal = stopWriter.takeFor(OWNER, 1, 1, 'k1')
  expect(heldAfterRefusal?.retried).toBe(true)
  expect(heldAfterRefusal?.deadline).toBe(10_350)
  stopClock.advance(40)
  expect(stopWriter.resume(heldAfterRefusal!)).toBe(true)
  stopClock.advance(300) // t=600: no attempt at 550 ms
  expect(stopAttemptTimes).toEqual([250])
  stopClock.advance(15_000) // crosses 10,350 ms; retry refused -> stops (no 10,650 or 20,450)
  expect(stopAttemptTimes, 'stop/resume preserves retry deadline and budget (250 and 10,350 only)').toEqual([250, 10_350])
  expect(stopWriter.hasPending()).toBe(false)

  // 7. Account exit (resetAccount) invalidates detached work still held in a stopWork closure
  const exitClock = makeFakeClock()
  let exitAttempts = 0
  const exitPos: HistoryPosition = {
    unsettled: false,
    positionUnknown: false,
    owner: OWNER,
    run: 1,
    index: 1,
    key: 'k1',
    browserState: entry(1, '#q', { orderHash: 'h0', final: true }),
  }
  const exitWriter = createPendingHistoryWriter({
    setTimer: exitClock.setTimer,
    clearTimer: exitClock.clearTimer,
    now: exitClock.now,
    readPosition: () => exitPos,
    commit: () => {
      exitAttempts++
    },
    onRateLimitWarn: () => {},
  })
  exitWriter.schedule(entry(1, '#q', { orderHash: 'h_exit', final: true }))
  const detached = exitWriter.takeFor(OWNER, 1, 1, 'k1')
  expect(detached).not.toBeNull()
  exitWriter.resetAccount()
  expect(exitWriter.resume(detached!), 'detached closure rejected after account exit').toBe(false)
  expect(exitWriter.hasPending()).toBe(false)
  expect(exitClock.pendingCount()).toBe(0)
  exitClock.advance(15_000)
  expect(exitAttempts).toBe(0)
})

test('displayedMatchesPosition tracks the shown view per exact owned entry position independently of timers', () => {
  const pos: HistoryPosition = {
    unsettled: false,
    positionUnknown: false,
    owner: OWNER,
    run: 1,
    index: 1,
    key: 'k1',
    browserState: entry(1, '#q', { orderHash: 'h0' }),
  }
  const view = { owner: OWNER, run: 1, index: 1, key: 'k1', editorText: '#q', orderHash: 'h1' }
  expect(displayedMatchesPosition(view, pos)).toBe(true)
  expect(displayedMatchesPosition(null, pos)).toBe(false)
  expect(displayedMatchesPosition(view, { ...pos, unsettled: true })).toBe(false)
  expect(displayedMatchesPosition(view, { ...pos, positionUnknown: true })).toBe(false)
  expect(displayedMatchesPosition(view, { ...pos, owner: '|bob|' })).toBe(false)
  expect(displayedMatchesPosition(view, { ...pos, run: 2 })).toBe(false)
  expect(displayedMatchesPosition(view, { ...pos, index: 2 })).toBe(false)
  expect(displayedMatchesPosition(view, { ...pos, key: 'k1_reused' })).toBe(false)
  expect(displayedMatchesPosition({ ...view, key: null }, { ...pos, key: null })).toBe(true)
  expect(displayedMatchesPosition({ ...view, key: null }, { ...pos, key: 'k1' })).toBe(false)
})

test('UncommittedRestores validates owner, run, index, key and unchanged browser base, invalidates cleanly, and Way 2 keeps a 120-add growing-fold burst at 1 write', () => {
  const restores = new UncommittedRestores()
  const base1 = entry(1, '#q', {
    orderHash: 'h0',
    hideIndex: 5,
    unsavedTimes: [{ id: 'a', time: 999 }],
    scrollPosition: 612,
    scrollBase: 612,
    final: true,
  })
  const pos1: HistoryPosition = {
    unsettled: false,
    positionUnknown: false,
    owner: OWNER,
    run: 1,
    index: 1,
    key: 'k1',
    browserState: base1,
  }
  const prop1 = entry(1, '#q', {
    orderHash: 'h1',
    hideIndex: 6,
    unsavedTimes: [],
    scrollPosition: 850,
    scrollBase: 612,
    final: true,
  })
  restores.record(pos1, prop1)

  // Validated return to unchanged base succeeds and never matches another destination index/key/base
  expect(restores.readFor({ unsettled: false, positionUnknown: false, owner: OWNER, run: 1, index: 0, key: 'k0', browserState: entry(0, '') })).toBeNull()
  expect(restores.readFor(pos1)).toEqual({
    orderHash: 'h1',
    hideIndex: 6,
    unsavedTimes: [],
    scrollPosition: 850,
    scrollBase: 612,
  })
  // Scroll update merges into held entry without changing base validation
  restores.updateScroll(pos1, { scrollPosition: 910, scrollBase: 612 })
  expect(restores.readFor(pos1)?.scrollPosition).toBe(910)

  // Invalidations: mismatched owner, run, key, or modified browser base reject & drop the sidecar
  const badChecks: [string, string | null, number, string | null, unknown][] = [
    ['different owner', '|bob|', 1, 'k1', base1],
    ['different run', OWNER, 2, 'k1', base1],
    ['different key', OWNER, 1, 'k1_reused', base1],
    ['mutated browser base', OWNER, 1, 'k1', { ...base1, hideIndex: 99 }],
  ]
  for (const [why, o, r, k, st] of badChecks) {
    restores.record(pos1, prop1)
    expect(restores.readFor({ unsettled: false, positionUnknown: false, owner: o, run: r, index: 1, key: k, browserState: st }), why).toBeNull()
    expect(restores.size(), `dropped on mismatch: ${why}`).toBe(0)
  }

  // delete (replacement), truncate (push), clear (account exit)
  restores.record(pos1, prop1)
  restores.delete(1)
  expect(restores.readFor(pos1)).toBeNull()

  restores.record(pos1, prop1)
  restores.truncate(1)
  expect(restores.size()).toBe(0)

  restores.record(pos1, prop1)
  restores.clear()
  expect(restores.size()).toBe(0)

  // Compare Way 1 vs Way 2 across 120 adds arriving ahead of an expanded fold of 6 items (10 seeded)
  let ids = Array.from({ length: 10 }, (_, i) => `seed_${i}`)
  let hideIndex = 6
  let way1SyncWrites = 0
  const clock = makeFakeClock()
  let browserState: HistoryEntry = entry(0, '', { orderHash: 'h_init', hideIndex: 6, final: true })
  const posBurst: HistoryPosition = {
    unsettled: false,
    positionUnknown: false,
    owner: OWNER,
    run: 1,
    index: 0,
    key: null,
    browserState,
  }
  const way2Committed: HistoryEntry[] = []
  const writer = createPendingHistoryWriter({
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    readPosition: () => ({ ...posBurst, browserState }),
    commit: e => {
      browserState = { ...e }
      way2Committed.push(e)
    },
    onRateLimitWarn: () => {},
  })
  const way2Restores = new UncommittedRestores()
  for (let i = 0; i < 120; i++) {
    const prevIds = ids
    const prevHide = hideIndex
    ids = [`burst_${i}`, ...ids]
    const idxMap = new Map(ids.map((id, idx) => [id, idx]))
    hideIndex = preserveExpandedHideIndex(prevHide, prevIds, idxMap, ids.length)
    if (hideIndex !== prevHide) way1SyncWrites++
    const next = entry(0, '', { orderHash: `h_${i}`, hideIndex, final: true })
    if (writer.schedule(next)) way2Restores.record({ ...posBurst, browserState }, next)
  }
  expect(hideIndex, 'growing fold advances by all 120 adds').toBe(126)
  expect(way1SyncWrites, 'Way 1 (synchronous hideIndex writes) would issue 120 writes').toBe(120)
  expect(way2Committed.length, 'Way 2 emits 0 writes before 250 ms').toBe(0)
  // Native Back+Forward before flush still restores 126 via UncommittedRestores
  expect(way2Restores.readFor({ unsettled: false, positionUnknown: false, owner: OWNER, run: 1, index: 0, key: null, browserState })?.hideIndex).toBe(126)
  // Letting the 250 ms timer fire commits in exactly 1 native replaceState
  clock.advance(PASSIVE_HISTORY_DELAY_MS)
  expect(way2Committed.length, 'Way 2 commits whole 120-add growing-fold burst in 1 write').toBe(1)
  expect(way2Committed[0].hideIndex).toBe(126)

  // Departure flush merges live scroll stamp into pending proposal
  const dep = entry(1, '#q', { orderHash: 'h_rank', scrollPosition: 612, scrollBase: 612, final: true })
  let depBrowser: HistoryEntry = entry(1, '#q', { orderHash: 'h_old', scrollPosition: 612, scrollBase: 612, final: true })
  const depCommitted: HistoryEntry[] = []
  const depWriter = createPendingHistoryWriter({
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    readPosition: () => ({
      unsettled: false,
      positionUnknown: false,
      owner: OWNER,
      run: 1,
      index: 1,
      key: 'k1',
      browserState: depBrowser,
    }),
    commit: e => {
      depBrowser = { ...e }
      depCommitted.push(e)
    },
    onRateLimitWarn: () => {},
  })
  depWriter.schedule(dep)
  expect(depWriter.flush({ scrollPosition: 800, scrollBase: 612 })).toBe(true)
  expect(depCommitted.length).toBe(1)
  expect(depCommitted[0].orderHash).toBe('h_rank')
  expect(depCommitted[0].scrollPosition).toBe(800)
})

test('currentHistoryView prefers pending over owned+held, applies subsequent scroll patch last, and preserves grown fold, empty unsavedTimes, and post-change order before retiring hold', () => {
  const restores = new UncommittedRestores()
  const base = entry(1, '#q', {
    orderHash: 'h0',
    hideIndex: 2,
    unsavedTimes: [{ id: 'a', time: 999 }],
    scrollPosition: 612,
    scrollBase: 612,
    final: true,
  })
  const pos: HistoryPosition = {
    unsettled: false,
    positionUnknown: false,
    owner: OWNER,
    run: 1,
    index: 1,
    key: 'k1',
    browserState: base,
  }
  const prop = entry(1, '#q', {
    orderHash: 'h1',
    hideIndex: 3,
    unsavedTimes: [],
    scrollPosition: 780,
    scrollBase: 612,
    final: true,
  })
  restores.record(pos, prop)

  // Prefer valid pending over owned+held
  const pendingProp = entry(1, '#q', { orderHash: 'h2', hideIndex: 4, final: true })
  const held = restores.readFor(pos)
  expect(currentHistoryView(pendingProp, base, held)).toBe(pendingProp)
  expect(currentHistoryView(null, null, held)).toBeNull()

  // After Forward (pending === null): owned browser entry + validated hold carries hideIndex=3,
  // unsavedTimes=[], orderHash='h1', and scrollPosition=780 without mutating browser copy `base`
  const resolved = currentHistoryView(null, base, held)!
  expect(resolved.hideIndex).toBe(3)
  expect(resolved.unsavedTimes).toEqual([])
  expect(resolved.orderHash).toBe('h1')
  expect(resolved.scrollPosition).toBe(780)
  expect(base.hideIndex, 'browser copy untouched until native commit').toBe(2)
  expect(base.unsavedTimes, 'browser copy unsavedTimes untouched until native commit').toEqual([{ id: 'a', time: 999 }])

  // Subsequent scroll-only write applies patch last, commits corrected view, then retires hold
  const committed = updatedEntry(resolved, { scrollPosition: 840, scrollBase: 612 })
  expect(committed.hideIndex).toBe(3)
  expect(committed.unsavedTimes).toEqual([])
  expect(committed.orderHash).toBe('h1')
  expect(committed.scrollPosition).toBe(840)
  restores.delete(1)
  expect(restores.readFor({ ...pos, browserState: committed })).toBeNull()
})

test('UncommittedRestores keeps corrections on the right query, shares live identity checks, and retains refused scrolledToTop clearing', () => {
  const baseA = entry(3, '#A', {
    orderHash: 'hA0',
    hideIndex: 5,
    unsavedTimes: [{ id: 'a', time: 100 }],
    scrollPosition: 612,
    scrollBase: 612,
    final: true,
  })
  const posA: HistoryPosition = {
    unsettled: false,
    positionUnknown: false,
    owner: OWNER,
    run: 1,
    index: 3,
    key: 'k3',
    browserState: baseA,
  }
  const propA = entry(3, '#A', {
    orderHash: 'hA1',
    hideIndex: 6,
    unsavedTimes: [],
    scrollPosition: 720,
    scrollBase: 612,
    final: true,
  })
  const propB = entry(3, '#B', {
    orderHash: 'hB1',
    hideIndex: 2,
    unsavedTimes: [{ id: 'b', time: 200 }],
    scrollPosition: 100,
    scrollBase: 612,
    final: true,
  })
  const propB2 = entry(3, '#B', {
    orderHash: 'hB2',
    hideIndex: 3,
    unsavedTimes: [],
    scrollPosition: 120,
    scrollBase: 612,
    final: true,
  })

  // 1. Cross-query refused passive select (A -> B) and follow-on rank on pending B must NEVER record B's fields against A
  const emptyRestores = new UncommittedRestores()
  emptyRestores.record(posA, propB)
  expect(emptyRestores.readFor(posA), 'cross-query refusal B on committed A records no hold').toBeNull()

  const restoresWithA = new UncommittedRestores()
  restoresWithA.record(posA, propA)
  restoresWithA.record(posA, propB)
  restoresWithA.record(posA, propB2)
  expect(restoresWithA.readFor(posA), 'cross-query refusal B and follow-on rank leave valid A hold intact').toEqual({
    orderHash: 'hA1',
    hideIndex: 6,
    unsavedTimes: [],
    scrollPosition: 720,
    scrollBase: 612,
  })

  // 2. Shared live identity check rejects browserState with mismatched owner, run, or index even if sameEntryBase fields agree
  const wrongRunBase = { ...baseA, run: 99 }
  expect(restoresWithA.readFor({ ...posA, browserState: wrongRunBase }), 'readFor rejects browserState with mismatched run').toBeNull()

  const restoresCheck = new UncommittedRestores()
  restoresCheck.record(posA, propA)
  const wrongOwnerBase = { ...baseA, owner: '|bob|' }
  expect(restoresCheck.readFor({ ...posA, browserState: wrongOwnerBase }), 'readFor rejects browserState with mismatched owner').toBeNull()

  const restoresUpd = new UncommittedRestores()
  restoresUpd.record(posA, propA)
  restoresUpd.updateScroll({ ...posA, browserState: { ...baseA, index: 99 } }, { scrollPosition: 999, scrollBase: 612 })
  expect(restoresUpd.readFor(posA), 'updateScroll invalidates hold on mismatched browserState index').toBeNull()

  // 3. Refused clearing of scrolledToTop (Up -> scroll away -> refusal -> return to top -> Back+Forward before retry)
  const upBase = entry(2, '#q', {
    orderHash: 'hU0',
    scrolledToTop: true,
    scrollPosition: 612,
    scrollBase: 612,
    final: true,
  })
  const upPos: HistoryPosition = {
    unsettled: false,
    positionUnknown: false,
    owner: OWNER,
    run: 1,
    index: 2,
    key: 'k2',
    browserState: upBase,
  }
  const upRestores = new UncommittedRestores()
  const clearedProposal = updatedEntry(upBase, { scrolledToTop: false })
  upRestores.record(upPos, clearedProposal)
  const heldUp = upRestores.readFor(upPos)
  const resolvedUp = currentHistoryView(null, upBase, heldUp)
  expect(resolvedUp?.scrolledToTop, 'refused clearing of scrolledToTop stays false after Back+Forward').toBe(false)
  expect(upBase.scrolledToTop, 'committed browser copy remains untouched until native success').toBe(true)
})

test('pending history writer ignores late invalidated timer callbacks after cancel or re-arm', () => {
  const captured: Array<{ id: number; fn: () => void; cleared: boolean }> = []
  let nextId = 1
  const base = entry(1, '#q', { orderHash: 'h0', final: true })
  let pos: HistoryPosition = {
    unsettled: false,
    positionUnknown: false,
    owner: OWNER,
    run: 1,
    index: 1,
    key: 'k1',
    browserState: base,
  }
  let failNext = 0
  const committed: HistoryEntry[] = []
  const writer = createPendingHistoryWriter({
    setTimer: fn => {
      const rec = { id: nextId++, fn, cleared: false }
      captured.push(rec)
      return rec.id
    },
    clearTimer: handle => {
      const rec = captured.find(c => c.id === handle)
      if (rec) rec.cleared = true
    },
    readPosition: () => pos,
    commit: e => {
      if (failNext > 0) {
        failNext--
        throw new DOMException('Attempt to use history.replaceState() more than 100 times per 10 seconds', 'SecurityError')
      }
      committed.push(e)
    },
    onRateLimitWarn: () => {},
  })

  // Case 1: cancel() clears timer and increments timerGen; late firing of raw callback is ignored
  expect(writer.schedule(entry(1, '#q', { orderHash: 'h_cancelled', final: true }))).toBe(true)
  expect(captured.length).toBe(1)
  writer.cancel()
  expect(captured[0].cleared, 'cancel() called clearTimer').toBe(true)
  captured[0].fn()
  expect(committed, 'late invalidated callback after cancel() commits nothing').toEqual([])
  expect(writer.hasPending()).toBe(false)

  // Case 2: superseded timer after refusal/re-arm; invoking earlier callback directly does not fire retry early
  failNext = 1
  expect(writer.schedule(entry(1, '#q', { orderHash: 'h_rearm', final: true }))).toBe(true)
  const firstRec = captured[1]
  firstRec.fn() // attempt 1 refuses and re-arms retry as captured[2]
  expect(captured.length).toBe(3)
  expect(committed.length).toBe(0)
  expect(writer.hasPending()).toBe(true)
  // Late duplicate invocation of firstRec must be ignored by timerGen guard
  firstRec.fn()
  expect(committed, 'late callback from earlier generation ignored after re-arm').toEqual([])
  expect(writer.hasPending()).toBe(true)
  // Live retry callback (captured[2]) still succeeds cleanly
  captured[2].fn()
  expect(committed.map(e => e.orderHash)).toEqual(['h_rearm'])
})

test('Point 7 fast checks: reuse validated base/proposal across 120 adds, share scroll stamp across 250ms rank flush, and skip geometry reads when flush is idle', () => {
  // (7a) Reuse one validated base and proposal instead of recopying both time arrays on every add
  const clockA = makeFakeClock()
  let baseMaps = 0
  let propMaps = 0
  const baseTimes = [{ id: 't0', time: 100 }]
  const origBaseMap = baseTimes.map.bind(baseTimes)
  baseTimes.map = ((...args: Parameters<typeof origBaseMap>) => {
    baseMaps++
    return origBaseMap(...args)
  }) as typeof baseTimes.map
  const base = entry(1, '#q', { orderHash: 'h0', hideIndex: 5, unsavedTimes: baseTimes, final: true })
  const posA: HistoryPosition = {
    unsettled: false,
    positionUnknown: false,
    owner: OWNER,
    run: 1,
    index: 1,
    key: 'k1',
    browserState: base,
  }
  const writerA = createPendingHistoryWriter({
    setTimer: clockA.setTimer,
    clearTimer: clockA.clearTimer,
    now: clockA.now,
    readPosition: () => posA,
    commit: () => {},
    onRateLimitWarn: () => {},
  })
  const restoresA = new UncommittedRestores()
  for (let i = 1; i <= 120; i++) {
    const times = [{ id: `p${i}`, time: 200 + i }]
    const origMap = times.map.bind(times)
    times.map = ((...args: Parameters<typeof origMap>) => {
      propMaps++
      return origMap(...args)
    }) as typeof times.map
    const prop = entry(1, '#q', { orderHash: `h${i}`, hideIndex: 5 + i, unsavedTimes: times, final: true })
    expect(writerA.schedule(prop)).toBe(true)
    const active = writerA.current(posA)!
    expect(restoresA.record(posA, active, writerA.currentBase(posA) ?? undefined, true)).toBe(true)
  }
  expect([baseMaps, propMaps], '7a: base copied once and each proposal copied once across 120 adds').toEqual([1, 120])

  // (7b) Share the scroll stamp: rank at 0 ms (pos=612), scroll at 100 ms (pos=800),
  // rank flush at 250 ms carries 800 (does not revert to 612 before 350 ms scroll write)
  const clockB = makeFakeClock()
  let browserB: HistoryEntry = entry(1, '#q', { orderHash: 'h0', scrollPosition: 612, scrollBase: 612, final: true })
  const committedB: HistoryEntry[] = []
  const readPosB = (): HistoryPosition => ({
    unsettled: false,
    positionUnknown: false,
    owner: OWNER,
    run: 1,
    index: 1,
    key: 'k1',
    browserState: browserB,
  })
  const restoresB = new UncommittedRestores()
  const writerB = createPendingHistoryWriter({
    setTimer: clockB.setTimer,
    clearTimer: clockB.clearTimer,
    now: clockB.now,
    readPosition: readPosB,
    commit: e => {
      browserB = { ...e }
      restoresB.delete(e.index)
      committedB.push(e)
    },
    onRateLimitWarn: () => {},
  })
  const rankProp = entry(1, '#q', { orderHash: 'h1', scrollPosition: 612, scrollBase: 612, final: true })
  expect(writerB.schedule(rankProp)).toBe(true)
  restoresB.record(readPosB(), writerB.current(readPosB())!, writerB.currentBase(readPosB()) ?? undefined, true)
  clockB.advance(100)
  const scrollStamp800 = { scrollPosition: 800, scrollBase: 612 }
  writerB.updateScroll(scrollStamp800)
  restoresB.updateScroll(readPosB(), scrollStamp800)
  let scrollWriteRan = false
  clockB.setTimer(() => {
    scrollWriteRan = true
    const next = updatedEntry(browserB, scrollStamp800)
    browserB = { ...next }
    committedB.push(next)
  }, 250)
  clockB.advance(150)
  expect(scrollWriteRan, '7b premise: scroll timer has not fired yet at t=250 ms').toBe(false)
  expect(committedB.length, '7b: rank flush committed at t=250 ms').toBe(1)
  expect(browserB.scrollPosition, '7b: rank flush at 250 ms carried shared scroll stamp 800').toBe(800)
  expect(browserB.orderHash).toBe('h1')
  clockB.advance(100)
  expect(scrollWriteRan, '7b: scroll write ran at t=350 ms').toBe(true)
  expect(browserB.scrollPosition).toBe(800)

  // (7c) Guard departure geometry reads when idle or stale
  const clockC = makeFakeClock()
  let geomReads = 0
  const readDeparture = () => {
    geomReads++
    return { scrollPosition: 777, scrollBase: 612 }
  }
  let posC: HistoryPosition = {
    unsettled: false,
    positionUnknown: false,
    owner: OWNER,
    run: 1,
    index: 1,
    key: 'k1',
    browserState: entry(1, '#q', { orderHash: 'h0', final: true }),
  }
  const committedC: HistoryEntry[] = []
  const writerC = createPendingHistoryWriter({
    setTimer: clockC.setTimer,
    clearTimer: clockC.clearTimer,
    now: clockC.now,
    readPosition: () => posC,
    commit: e => committedC.push(e),
    onRateLimitWarn: () => {},
  })
  expect(writerC.flush(readDeparture)).toBe(false)
  expect(geomReads, '7c: idle flush performed 0 geometry reads').toBe(0)
  writerC.schedule(entry(1, '#q', { orderHash: 'h_stale', final: true }))
  posC = { ...posC, key: 'k_other' }
  expect(writerC.flush(readDeparture)).toBe(false)
  expect(geomReads, '7c: stale flush performed 0 geometry reads').toBe(0)
  posC = { ...posC, key: 'k1' }
  writerC.schedule(entry(1, '#q', { orderHash: 'h_live', final: true }))
  expect(writerC.flush(readDeparture)).toBe(true)
  expect(geomReads, '7c: active flush performed exactly 1 geometry read').toBe(1)
  expect(committedC.map(e => ({ orderHash: e.orderHash, scrollPosition: e.scrollPosition }))).toEqual([
    { orderHash: 'h_live', scrollPosition: 777 },
  ])
})

function extractRouteFunction(name: string): string {
  const src = readFileSync(resolve(process.cwd(), 'src/routes/index.svelte'), 'utf8')
  const sig = `function ${name}()`
  const start = src.indexOf(sig)
  if (start < 0) throw new Error(`${sig} not found in src/routes/index.svelte`)
  const open = src.indexOf('{', start)
  let depth = 0
  for (let i = open; i < src.length; i++) {
    const ch = src[i]
    if (ch === '{') depth++
    else if (ch === '}') {
      depth--
      if (depth === 0) {
        return src.slice(start, i + 1).replace(/\(i: number\)/g, '(i)')
      }
    }
  }
  throw new Error(`unterminated ${sig}`)
}

test('Down checks where Back will actually land using previous entry held position/base (both directions, no hold, stale key, read-only)', () => {
  const fnSource = extractRouteFunction('scrollBackWithHistory')
  const runDown = (opts: {
    previous: HistoryEntry
    current: HistoryEntry
    restores: UncommittedRestores
    headerTop: number
    scrollTop: number
    prevKey: string | null
  }) => {
    const sessionStateHistory = new SessionEntries()
    sessionStateHistory.set(opts.previous.index, opts.previous)
    sessionStateHistory.set(opts.current.index, opts.current)
    let backCalls = 0
    let scrollBackPending = false
    const pendingHistory = {
      flush: () => false,
      cancel: () => {},
    }
    const runner = new Function(
      'sessionStateHistory',
      'sessionStateHistoryIndex',
      'currentOwnedView',
      'historyOffEntry',
      'historyUnsettled',
      'positionUnknown',
      'historyOwner',
      'sessionRun',
      'isClient',
      'previousHistoryKey',
      'uncommittedRestores',
      'headerdiv',
      'adjustedScrollPosition',
      'pageTop',
      'scroller',
      'scrolledToTop',
      'editorText',
      'noteReaderScroll',
      'pendingHistory',
      'liveScrollDeparture',
      'scrollBackPending',
      'scrollBackTimer',
      'history',
      `return (${fnSource})()`,
    )
    const navigated = runner(
      sessionStateHistory,
      opts.current.index,
      () => opts.current,
      () => false,
      () => false,
      false,
      OWNER,
      1,
      true,
      () => opts.prevKey,
      opts.restores,
      true,
      adjustedScrollPosition,
      () => opts.headerTop,
      { scrollTop: opts.scrollTop },
      () => Math.abs(opts.scrollTop - opts.headerTop) <= 2,
      opts.current.editorText,
      () => {},
      pendingHistory,
      () => undefined,
      scrollBackPending,
      undefined,
      { back: () => void backCalls++ },
    ) as boolean
    return { navigated, backCalls }
  }

  // Direction 1: header 612, Up from 752 creates marked entry 6 -> Back to 5, scroll above header
  // to 512, remote reorder holds { scrollPosition: 512, scrollBase: 612 }, Forward before timers
  // -> Down at 612 must NOT go Back up to 512
  const prevBelow = entry(5, '#q', { orderHash: 'h5', scrollPosition: 752, scrollBase: 612, final: true })
  const upEntry = entry(6, '#q', { orderHash: 'h5', scrollPosition: 612, scrollBase: 612, scrolledToTop: true, final: true })
  const restores1 = new UncommittedRestores()
  const pos5Below: HistoryPosition = {
    unsettled: false,
    positionUnknown: false,
    owner: OWNER,
    run: 1,
    index: 5,
    key: 'k5',
    browserState: prevBelow,
  }
  restores1.record(pos5Below, entry(5, '#q', { orderHash: 'h5_remote', scrollPosition: 512, scrollBase: 612, final: true }))
  const dir1 = runDown({ previous: prevBelow, current: upEntry, restores: restores1, headerTop: 612, scrollTop: 612, prevKey: 'k5' })
  expect(dir1, 'direction 1: held 512 above header 612 prevents Down from going Back up to 512').toEqual({ navigated: false, backCalls: 0 })
  expect(prevBelow.scrollPosition, 'committed previous entry untouched').toBe(752)

  // Direction 2 (reversed 512 and 752): entry 5 saved at 512 above header, Back to 5, scroll below
  // header to 752, remote reorder holds { scrollPosition: 752, scrollBase: 612 }, Forward -> Down
  // at 612 MUST go Back down to 752
  const prevAbove = entry(5, '#q', { orderHash: 'h5', scrollPosition: 512, scrollBase: 612, final: true })
  const restores2 = new UncommittedRestores()
  const pos5Above: HistoryPosition = {
    unsettled: false,
    positionUnknown: false,
    owner: OWNER,
    run: 1,
    index: 5,
    key: 'k5',
    browserState: prevAbove,
  }
  restores2.record(pos5Above, entry(5, '#q', { orderHash: 'h5_remote', scrollPosition: 752, scrollBase: 612, final: true }))
  const dir2 = runDown({ previous: prevAbove, current: upEntry, restores: restores2, headerTop: 612, scrollTop: 612, prevKey: 'k5' })
  expect(dir2, 'direction 2: held 752 below header 612 restores valid Down undo').toEqual({ navigated: true, backCalls: 1 })

  // Adjusted scrollBase consulted together with held scrollPosition (header shifts 612 -> 650)
  const dir1Shifted = runDown({ previous: prevBelow, current: upEntry, restores: restores1, headerTop: 650, scrollTop: 650, prevKey: 'k5' })
  expect(dir1Shifted, 'shifted header 650: adjusted held 550 <= 652 still declines Back').toEqual({ navigated: false, backCalls: 0 })
  const dir2Shifted = runDown({ previous: prevAbove, current: upEntry, restores: restores2, headerTop: 650, scrollTop: 650, prevKey: 'k5' })
  expect(dir2Shifted, 'shifted header 650: adjusted held 790 > 652 still allows Back').toEqual({ navigated: true, backCalls: 1 })

  // No hold: falls back to saved position in both directions
  const emptyRestores = new UncommittedRestores()
  expect(
    runDown({ previous: prevBelow, current: upEntry, restores: emptyRestores, headerTop: 612, scrollTop: 612, prevKey: 'k5' }),
    'no hold with saved 752 goes Back',
  ).toEqual({ navigated: true, backCalls: 1 })
  expect(
    runDown({ previous: prevAbove, current: upEntry, restores: emptyRestores, headerTop: 612, scrollTop: 612, prevKey: 'k5' }),
    'no hold with saved 512 declines Back',
  ).toEqual({ navigated: false, backCalls: 0 })

  // Stale predecessor key: falls back to saved 752 WITHOUT deleting the real hold (read-only lookup)
  const stale = runDown({ previous: prevBelow, current: upEntry, restores: restores1, headerTop: 612, scrollTop: 612, prevKey: 'k5_stale' })
  expect(stale, 'stale predecessor key falls back to saved 752').toEqual({ navigated: true, backCalls: 1 })
  expect(restores1.readFor(pos5Below)?.scrollPosition, 'stale Down check left real hold intact for pop validation').toBe(512)

  // WebKit / no Navigation API (null keys on both record and predecessor lookup)
  const restoresNullKey = new UncommittedRestores()
  const pos5NullKey: HistoryPosition = { ...pos5Below, key: null }
  restoresNullKey.record(pos5NullKey, entry(5, '#q', { orderHash: 'h5_remote', scrollPosition: 512, scrollBase: 612, final: true }))
  expect(
    runDown({ previous: prevBelow, current: upEntry, restores: restoresNullKey, headerTop: 612, scrollTop: 612, prevKey: null }),
    'null key (no Navigation API) still consults held position',
  ).toEqual({ navigated: false, backCalls: 0 })

  // previousEntryKey helper matches navigation.entries()[navigation.currentEntry.index - 1]?.key
  expect(
    previousEntryKey({ currentEntry: { index: 2 }, entries: () => [{ key: 'k0' }, { key: 'k1' }, { key: 'k2' }] }),
  ).toBe('k1')
  expect(previousEntryKey({ currentEntry: { index: 0 }, entries: () => [{ key: 'k0' }] })).toBeNull()
  expect(previousEntryKey(undefined)).toBeNull()
})

test('exhausted cross-query refusal keeps B on current reads without timer/flush/return-data, commits B as a whole on next scroll, and drops on cancel/traversal/supersession/account-change', () => {
  const clock = makeFakeClock()
  const baseA = entry(3, '#A', {
    orderHash: 'hA',
    hideIndex: 12,
    scrollPosition: 752,
    scrollBase: 612,
    final: true,
  })
  const propB = entry(3, '#B', {
    orderHash: 'hB',
    hideIndex: 1,
    scrollPosition: 612,
    scrollBase: 612,
    final: true,
  })
  let browser: HistoryEntry = { ...baseA }
  let curIndex = 3
  let curKey: string | null = 'k3'
  let failNext = 0
  const attempts: { at: number; editorText: string; scrollPosition?: number; hideIndex?: number; ok: boolean }[] = []
  const restores = new UncommittedRestores()

  const readPos = (): HistoryPosition => ({
    unsettled: false,
    positionUnknown: false,
    owner: OWNER,
    run: 1,
    index: curIndex,
    key: curKey,
    browserState: browser,
  })

  const writer = createPendingHistoryWriter({
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    now: clock.now,
    readPosition: readPos,
    commit: e => {
      if (failNext > 0) {
        failNext--
        attempts.push({ at: clock.now(), editorText: e.editorText, scrollPosition: e.scrollPosition, hideIndex: e.hideIndex, ok: false })
        throw new DOMException('Attempt to use history.replaceState() more than 100 times per 10 seconds', 'SecurityError')
      }
      browser = { ...e }
      restores.delete(e.index)
      attempts.push({ at: clock.now(), editorText: e.editorText, scrollPosition: e.scrollPosition, hideIndex: e.hideIndex, ok: true })
    },
    onRateLimitWarn: () => {},
  })

  const currentView = () => currentHistoryView(writer.current(), browser, restores.readFor(readPos()))

  const attemptPassiveReplace = (state: HistoryEntry) => {
    try {
      if (failNext > 0) {
        failNext--
        attempts.push({ at: clock.now(), editorText: state.editorText, scrollPosition: state.scrollPosition, hideIndex: state.hideIndex, ok: false })
        throw new DOMException('Attempt to use history.replaceState() more than 100 times per 10 seconds', 'SecurityError')
      }
      browser = { ...state }
      restores.delete(state.index)
      writer.cancel()
      attempts.push({ at: clock.now(), editorText: state.editorText, scrollPosition: state.scrollPosition, hideIndex: state.hideIndex, ok: true })
    } catch (e) {
      if (isHistoryRateLimitError(e)) {
        if (writer.noteRefused(state, e)) {
          const pos = readPos()
          const active = writer.current(pos)
          if (active) restores.record(pos, active, writer.currentBase(pos) ?? undefined, true)
        }
        return
      }
      throw e
    }
  }

  // Case 1: Two refusals (t=0 and retry at t=10,100) through idle -> no pending flag, no flush,
  // no extra retry, no B in A's return data; then scroll on B at t=10,351 commits B as a whole
  failNext = 2
  attemptPassiveReplace(propB)
  expect(attempts.length, 'attempt 1 refused at t=0').toBe(1)
  expect(writer.hasPending(), 'single retry armed after attempt 1').toBe(true)
  expect(restores.readFor(readPos()), 'cross-query B never enters A return data').toBeNull()

  clock.advance(PASSIVE_HISTORY_RETRY_MS)
  expect(attempts.length, 'attempt 2 (retry) refused at t=10,100').toBe(2)
  expect(attempts.every(a => !a.ok), 'both attempts refused').toBe(true)
  expect(writer.hasPending(), 'no pending flag after retry exhaustion').toBe(false)
  expect(writer.flush(), 'no departure flush for exhausted cross-query proposal').toBe(false)
  expect(restores.readFor(readPos()), 'A return data stays empty after exhaustion').toBeNull()
  expect(browser.editorText, 'browser still holds committed A').toBe('#A')

  // Advance 251 ms (no extra retry fires), then scroll on B to 688 px commits B as a whole
  clock.advance(251)
  expect(attempts.length, 'no extra retry scheduled after exhaustion').toBe(2)
  const scrollBase = currentView()!
  attemptPassiveReplace(updatedEntry(scrollBase, { scrollPosition: 688, scrollBase: 612 }))
  expect(browser.editorText, 'scroll after retry exhaustion commits B as a whole, never A').toBe('#B')
  expect(browser.scrollPosition, 'committed B carries new scroll 688').toBe(688)
  expect(browser.hideIndex, 'committed B carries B fold').toBe(1)
  expect(browser.orderHash, 'committed B carries B orderHash').toBe('hB')
  expect(writer.current(), 'successful commit drops exhausted ref').toBeNull()

  // Case 2: Traversal before scroll after exhaustion still reopens A (and drops exhausted ref)
  browser = { ...baseA }
  failNext = 2
  attemptPassiveReplace(propB)
  clock.advance(PASSIVE_HISTORY_RETRY_MS)
  expect(writer.hasPending()).toBe(false)
  expect(writer.current()?.editorText, 'exhausted B readable before traversal').toBe('#B')
  // Traverse away (Back cancels writer; even without cancel, mismatched index/key rejects)
  curIndex = 2
  curKey = 'k2'
  expect(writer.current(), 'traversal to another entry drops exhausted ref').toBeNull()
  curIndex = 3
  curKey = 'k3'
  expect(writer.current(), 'returning after traversal does not revive exhausted B').toBeNull()
  expect(restores.readFor(readPos()), 'return data for A stays clean').toBeNull()
  expect(browser.editorText, 'Forward reopens committed A').toBe('#A')
  expect(browser.scrollPosition).toBe(752)

  // Case 3: Show more after exhaustion commits B fold without mutating A
  browser = { ...baseA }
  failNext = 2
  attemptPassiveReplace(propB)
  clock.advance(PASSIVE_HISTORY_RETRY_MS)
  attemptPassiveReplace(updatedEntry(currentView()!, { hideIndex: 5 }))
  expect(browser.editorText, 'Show more after exhaustion commits B').toBe('#B')
  expect(browser.hideIndex, 'Show more carries new fold on B').toBe(5)

  // Case 4: Dropped on explicit cancel, supersession (browser base changed), and account reset
  browser = { ...baseA }
  failNext = 2
  attemptPassiveReplace(propB)
  clock.advance(PASSIVE_HISTORY_RETRY_MS)
  writer.cancel()
  expect(writer.current(), 'cancel() drops exhausted ref').toBeNull()

  failNext = 2
  attemptPassiveReplace(propB)
  clock.advance(PASSIVE_HISTORY_RETRY_MS)
  browser = entry(3, '#C', { orderHash: 'hC', scrollPosition: 612, scrollBase: 612, final: true })
  expect(writer.current(), 'superseding browser state drops exhausted ref').toBeNull()

  browser = { ...baseA }
  failNext = 2
  attemptPassiveReplace(propB)
  clock.advance(PASSIVE_HISTORY_RETRY_MS)
  writer.resetAccount()
  expect(writer.current(), 'resetAccount() drops exhausted ref').toBeNull()
})
