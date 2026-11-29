// marks that item code puts left of items' numbers (and in their edit menus while edited),
// set through window._set_item_marks(marks) and read by mounted Item components directly on
// their DOM nodes (Item.svelte): no Svelte invalidation, no ranking, no layout measurement and
// no save. A call replaces what the call before it said; an equal call notifies nobody.
//
// `marks` is:
//   - null or undefined: clear every mark
//   - string: every item carries a mark with that tooltip text (nothing is written item by item)
//   - 2-element array [defaultTitle, overrides]: every item carries a mark with `defaultTitle`,
//     except ids listed in `overrides` (plain or null-prototype id -> tooltip string map). An
//     Array is structurally disjoint from a plain/null-prototype object, so no item id (even "0",
//     "1", "default", "all", "*", or "constructor") can collide with it. Overrides matching
//     `defaultTitle` are normalized away so `['x', {}]` and `['x', { a: 'x' }]` equal `'x'`.
//   - plain object (null-prototype allowed) mapping item id -> tooltip string: only those items
//     carry a mark (an empty object clears every mark)
// Any other value is refused (returns undefined; previous marks stay untouched).

export type ItemMarksState =
  | { kind: 'none' }
  | { kind: 'all'; title: string; titles: Map<string, string> }
  | { kind: 'map'; titles: Map<string, string> }

export type ItemMarkListener = (title: string | null) => void

const EMPTY_TITLES = new Map<string, string>()

function parseTitleMap(input: unknown, skipValue?: string): Map<string, string> | undefined {
  if (!input || typeof input != 'object') return undefined
  const proto = Object.getPrototypeOf(input)
  if (proto !== null && proto !== Object.prototype) return undefined
  const titles = new Map<string, string>()
  for (const id of Object.keys(input)) {
    const value = (input as Record<string, unknown>)[id]
    if (!id || typeof value != 'string') return undefined
    if (skipValue === undefined || value !== skipValue) titles.set(id, value)
  }
  return titles
}

function mapsEqual(a: Map<string, string>, b: Map<string, string>): boolean {
  if (a.size !== b.size) return false
  for (const [id, title] of a) {
    if (!b.has(id) || b.get(id) !== title) return false
  }
  return true
}

export function parseItemMarks(input: unknown): ItemMarksState | undefined {
  if (input == null) return { kind: 'none' }
  if (typeof input == 'string') return { kind: 'all', title: input, titles: EMPTY_TITLES }
  if (Array.isArray(input)) {
    if (input.length !== 2 || typeof input[0] != 'string') return undefined
    const titles = parseTitleMap(input[1], input[0])
    if (!titles) return undefined
    return { kind: 'all', title: input[0], titles: titles.size ? titles : EMPTY_TITLES }
  }
  const titles = parseTitleMap(input)
  if (!titles) return undefined
  return titles.size ? { kind: 'map', titles } : { kind: 'none' }
}

export function itemMarksEqual(a: ItemMarksState, b: ItemMarksState): boolean {
  if (a.kind !== b.kind) return false
  if (a.kind == 'none') return true
  if (a.kind == 'all') {
    const ba = b as { kind: 'all'; title: string; titles: Map<string, string> }
    return a.title === ba.title && mapsEqual(a.titles, ba.titles)
  }
  return mapsEqual(a.titles, (b as { kind: 'map'; titles: Map<string, string> }).titles)
}

export function itemMarkTitle(state: ItemMarksState, id: string): string | null {
  if (state.kind == 'none') return null
  if (state.kind == 'all') return state.titles.get(id) ?? state.title
  return state.titles.get(id) ?? null
}

export function createItemMarksStore() {
  let state: ItemMarksState = { kind: 'none' }
  const listeners = new Map<string, Set<ItemMarkListener>>()

  return {
    get: (id: string): string | null => itemMarkTitle(state, id),
    state: (): ItemMarksState => state,
    subscribe: (id: string, fn: ItemMarkListener): (() => void) => {
      let set = listeners.get(id)
      if (!set) listeners.set(id, (set = new Set()))
      set.add(fn)
      return () => {
        set.delete(fn)
        if (!set.size) listeners.delete(id)
      }
    },
    set: (input: unknown): boolean | undefined => {
      const next = parseItemMarks(input)
      if (!next) return undefined
      if (itemMarksEqual(state, next)) return false
      const prev = state
      state = next
      for (const [id, set] of [...listeners]) {
        const oldTitle = itemMarkTitle(prev, id)
        const newTitle = itemMarkTitle(next, id)
        if (oldTitle !== newTitle) for (const fn of [...set]) fn(newTitle)
      }
      return true
    },
  }
}

export const itemMarks = createItemMarksStore()
