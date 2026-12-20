import { expect, test } from '@playwright/test'

import { itemMetaEqual, parseItemMeta } from '../../src/item_meta.js'

test('parseItemMeta accepts null/undefined and plain or null-prototype maps, replaces, caps, and ignores non-strings', () => {
  expect(parseItemMeta(null)).toEqual({})
  expect(parseItemMeta(undefined)).toEqual({})
  expect(parseItemMeta({})).toEqual({})
  expect(parseItemMeta(Object.create(null))).toEqual({})

  // Valid entries, optional title, and prototype-colliding ids
  const nullProto = Object.assign(Object.create(null), {
    constructor: { text: '41m · 1w · $10.79 (sub)', title: 'full tooltip' },
    a: { text: '5m' },
  })
  const parsed = parseItemMeta(nullProto)
  expect(parsed).toEqual({
    constructor: { text: '41m · 1w · $10.79 (sub)', title: 'full tooltip' },
    a: { text: '5m', title: '' },
  })
  expect(Object.getPrototypeOf(parsed)).toBeNull()

  // Caps: text at 200 chars, title at 2,000 chars
  const longText = 'x'.repeat(250)
  const longTitle = 'y'.repeat(2500)
  const capped = parseItemMeta({ id1: { text: longText, title: longTitle } })!
  expect(capped.id1.text.length).toBe(200)
  expect(capped.id1.title.length).toBe(2000)

  // Non-string text/title and malformed entry values are ignored
  const mixed = parseItemMeta({
    goodNoTitle: { text: '3h · 2w', title: 123 },
    goodNullTitle: { text: '2h', title: null },
    badNumText: { text: 42, title: 'ignored' },
    badNullText: { text: null },
    badEmptyText: { text: '   ' },
    badEntryStr: 'not an object',
    badEntryNull: null,
    badEntryArr: ['nope'],
    '': { text: 'empty id' },
  })
  expect(mixed).toEqual({
    goodNoTitle: { text: '3h · 2w', title: '' },
    goodNullTitle: { text: '2h', title: '' },
  })

  // The clock flag is kept only as an exact `true`
  const flagged = parseItemMeta({ w: { text: '5m', wake: true }, s: { text: '5m', wake: 'true' }, n: { text: '5m', wake: 1 }, f: { text: '5m', wake: false } })!
  expect(flagged).toEqual({ w: { text: '5m', title: '', wake: true }, s: { text: '5m', title: '' }, n: { text: '5m', title: '' }, f: { text: '5m', title: '' } })
  expect(['w', 's', 'n', 'f'].map(k => 'wake' in flagged[k])).toEqual([true, false, false, false])

  // Non-plain-object top-level values are refused (undefined)
  for (const bad of [42, true, 'plain string', ['a'], new Date(), new Map()]) {
    expect(parseItemMeta(bad), JSON.stringify(bad)).toBeUndefined()
  }
})

test('itemMetaEqual compares maps by key, text, title, and the clock flag', () => {
  const empty = parseItemMeta(null)!
  const a1 = parseItemMeta({ a: { text: '41m', title: 't1' } })!
  const a2 = parseItemMeta({ a: { text: '41m', title: 't1' } })!
  const aText = parseItemMeta({ a: { text: '42m', title: 't1' } })!
  const aTitle = parseItemMeta({ a: { text: '41m', title: 't2' } })!
  const aWake = parseItemMeta({ a: { text: '41m', title: 't1', wake: true } })!
  const b = parseItemMeta({ b: { text: '41m', title: 't1' } })!

  expect(itemMetaEqual(empty, parseItemMeta({})!)).toBe(true)
  expect(itemMetaEqual(a1, a2)).toBe(true)
  expect(itemMetaEqual(a1, aText)).toBe(false)
  expect(itemMetaEqual(a1, aTitle)).toBe(false)
  expect([itemMetaEqual(a1, aWake), itemMetaEqual(aWake, a1), itemMetaEqual(aWake, parseItemMeta({ a: { text: '41m', title: 't1', wake: true } })!)]).toEqual([false, false, true])
  expect(itemMetaEqual(a1, b)).toBe(false)
  expect(itemMetaEqual(a1, empty)).toBe(false)
})
