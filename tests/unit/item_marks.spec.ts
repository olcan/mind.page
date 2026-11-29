import { expect, test } from '@playwright/test'

import { createItemMarksStore, itemMarksEqual, itemMarkTitle, parseItemMarks } from '../../src/item_marks.js'

test('parseItemMarks accepts null/undefined, string (every item), and plain or null-prototype id maps; refuses others', () => {
  expect(parseItemMarks(null)).toEqual({ kind: 'none' })
  expect(parseItemMarks(undefined)).toEqual({ kind: 'none' })
  expect(parseItemMarks({})).toEqual({ kind: 'none' })
  expect(parseItemMarks(Object.create(null))).toEqual({ kind: 'none' })
  const allParsed = parseItemMarks('claude is watching\nclick to poke')
  expect(allParsed?.kind).toBe('all')
  if (allParsed?.kind == 'all') {
    expect(allParsed.title).toBe('claude is watching\nclick to poke')
    expect(allParsed.titles.size).toBe(0)
  }
  const emptyAll = parseItemMarks('')
  expect(emptyAll?.kind).toBe('all')
  if (emptyAll?.kind == 'all') expect([emptyAll.title, emptyAll.titles.size]).toEqual(['', 0])

  // Tuple [defaultTitle, overrides]: structurally disjoint from a plain/null-proto id map so no
  // item id (including "0", "1", "default", "all", "*", "constructor") can collide with it
  const tupleNullProto = Object.assign(Object.create(null), {
    '0': 'both',
    default: 'both-default',
    same: 'alice is watching',
    constructor: 'both-ctor',
  })
  const tupleParsed = parseItemMarks(['alice is watching', tupleNullProto])
  expect(tupleParsed?.kind).toBe('all')
  if (tupleParsed?.kind == 'all') {
    expect(tupleParsed.title).toBe('alice is watching')
    expect([...tupleParsed.titles.entries()]).toEqual([
      ['0', 'both'],
      ['default', 'both-default'],
      ['constructor', 'both-ctor'],
    ])
  }
  const idMapWithReserved = parseItemMarks({ '0': 'zero', '1': 'one', default: 'def', all: 'every', '*': 'star' })
  expect(idMapWithReserved?.kind).toBe('map')

  const nullProto = Object.assign(Object.create(null), { constructor: 'watched', a: 'tip' })
  const parsed = parseItemMarks(nullProto)
  expect(parsed?.kind).toBe('map')
  if (parsed?.kind == 'map') {
    expect([...parsed.titles.entries()]).toEqual([
      ['constructor', 'watched'],
      ['a', 'tip'],
    ])
  }
  for (const bad of [
    42,
    true,
    ['a'],
    ['a', {}, 'extra'],
    [123, {}],
    ['a', null],
    ['a', []],
    ['a', { '': 'x' }],
    ['a', { x: 1 }],
    new Date(),
    new Map(),
    { a: 1 },
    { a: null },
    { '': 'tip' },
  ])
    expect(parseItemMarks(bad), JSON.stringify(bad)).toBeUndefined()
})

test('itemMarksEqual and itemMarkTitle handle none, all, maps and prototype-colliding ids', () => {
  const none = parseItemMarks(null)!
  const allA = parseItemMarks('A')!
  const allB = parseItemMarks('B')!
  const map1 = parseItemMarks({ a: '1', b: '' })!
  const map2 = parseItemMarks({ b: '', a: '1' })!
  const map3 = parseItemMarks({ a: '1', b: '2' })!
  expect(itemMarksEqual(none, parseItemMarks({})!)).toBe(true)
  expect(itemMarksEqual(allA, parseItemMarks('A')!)).toBe(true)
  expect(itemMarksEqual(allA, parseItemMarks(['A', {}])!)).toBe(true)
  expect(itemMarksEqual(allA, parseItemMarks(['A', { x: 'A' }])!)).toBe(true)
  const mixed1 = parseItemMarks(['A', { a: 'A+B', b: 'A+C' }])!
  const mixed2 = parseItemMarks(['A', { b: 'A+C', a: 'A+B' }])!
  const mixed3 = parseItemMarks(['A', { a: 'A+B' }])!
  expect(itemMarksEqual(mixed1, mixed2)).toBe(true)
  expect(itemMarksEqual(mixed1, mixed3)).toBe(false)
  expect(itemMarksEqual(allA, mixed1)).toBe(false)
  expect([itemMarkTitle(mixed1, 'a'), itemMarkTitle(mixed1, 'other')]).toEqual(['A+B', 'A'])
  expect(itemMarksEqual(allA, allB)).toBe(false)
  expect(itemMarksEqual(map1, map2)).toBe(true)
  expect(itemMarksEqual(map1, map3)).toBe(false)
  expect(itemMarksEqual(none, allA)).toBe(false)
  expect(itemMarksEqual(allA, map1)).toBe(false)
  expect([itemMarkTitle(none, 'a'), itemMarkTitle(allA, 'any'), itemMarkTitle(map1, 'b'), itemMarkTitle(map1, 'c')]).toEqual([
    null,
    'A',
    '',
    null,
  ])
  expect(itemMarkTitle(map1, 'toString')).toBeNull()
})

test('store replaces previous marks, dedups identical calls, notifies only changed subscribed ids, and ignores invalid values', () => {
  const store = createItemMarksStore()
  const calls: Record<string, (string | null)[]> = { a: [], b: [], c: [] }
  const unsubA = store.subscribe('a', t => calls.a.push(t))
  const unsubB = store.subscribe('b', t => calls.b.push(t))
  store.subscribe('c', t => calls.c.push(t))

  // clearing when already empty is a no-op
  expect(store.set(null)).toBe(false)
  expect(store.set({})).toBe(false)
  expect(calls).toEqual({ a: [], b: [], c: [] })

  // set map: only a and b change, c untouched
  expect(store.set({ a: 'tip A', b: 'tip B' })).toBe(true)
  expect(calls).toEqual({ a: ['tip A'], b: ['tip B'], c: [] })
  expect([store.get('a'), store.get('b'), store.get('c')]).toEqual(['tip A', 'tip B', null])

  // equal call redraws nothing (even with different key order)
  expect(store.set({ b: 'tip B', a: 'tip A' })).toBe(false)
  expect(calls).toEqual({ a: ['tip A'], b: ['tip B'], c: [] })

  // invalid call leaves state untouched and notifies nobody
  expect(store.set(['not-a-map'])).toBeUndefined()
  expect([store.get('a'), calls.a.length]).toEqual(['tip A', 1])

  // replace map: a stays identical (not notified), b removed (null), c added
  expect(store.set({ a: 'tip A', c: 'tip C' })).toBe(true)
  expect(calls).toEqual({ a: ['tip A'], b: ['tip B', null], c: ['tip C'] })

  // switch to every-item string: a and c change, b gets string; unmounted ids resolve without per-item writes
  expect(store.set('all tip')).toBe(true)
  expect(calls).toEqual({ a: ['tip A', 'all tip'], b: ['tip B', null, 'all tip'], c: ['tip C', 'all tip'] })
  expect(store.get('unmounted-id')).toBe('all tip')
  expect(store.set('all tip')).toBe(false)

  // switch to [default, overrides]: only overridden id 'a' is notified; 'b' and 'c' keep 'all tip'
  expect(store.set(['all tip', { a: 'all + scoped' }])).toBe(true)
  expect(calls).toEqual({
    a: ['tip A', 'all tip', 'all + scoped'],
    b: ['tip B', null, 'all tip'],
    c: ['tip C', 'all tip'],
  })
  expect([store.get('a'), store.get('b'), store.get('unmounted-id')]).toEqual(['all + scoped', 'all tip', 'all tip'])
  expect(store.set(['all tip', { a: 'all + scoped' }])).toBe(false)

  // back to pure string 'all tip': only 'a' changes back
  expect(store.set('all tip')).toBe(true)
  expect(calls.a).toEqual(['tip A', 'all tip', 'all + scoped', 'all tip'])
  expect(calls.b).toEqual(['tip B', null, 'all tip'])

  // unsubscribe stops notifications; clearing notifies remaining subscribers only
  unsubA()
  unsubB()
  expect(store.set(null)).toBe(true)
  expect(calls).toEqual({
    a: ['tip A', 'all tip', 'all + scoped', 'all tip'],
    b: ['tip B', null, 'all tip'],
    c: ['tip C', 'all tip', null],
  })
  expect(store.get('unmounted-id')).toBeNull()
})
