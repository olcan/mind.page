import { expect, test } from '@playwright/test'
import { existsSync, readFileSync } from 'fs'
import { dirname, join } from 'path'
import { fileURLToPath } from 'url'
import { PROBE_RELOAD_KEY, RESTORED_RELOAD_KEY } from '../../src/page_lifecycle.js'
import {
  BODY_SCROLLER_STATE,
  SCROLLER_HIDE_BACKDROP_ATTR,
  SCROLLER_HIDE_EDGE_ATTR,
  SCROLLER_INVITE_KEY,
  SCROLLER_INVITE_MAX_AGE_MS,
  SCROLLER_INVITE_VERSION,
  SCROLLER_MODE_ATTR,
  SCROLLER_VIEWPORT_GAP_PX,
  SIGNIN_PENDING_KEY,
  TOP_BAND_MAX_PX,
  TOP_BAND_MIN_PX,
  _resetScrollerTrialForTests,
  applyScrollerAttributes,
  clampTopBand,
  consumeScrollerInvite,
  getScrollerTrialState,
  measureTopBandDiff,
  normalizeScopePath,
  pageModeViewportRefusal,
  removeScrollerInviteIfMatch,
  resolveScrollerTrialOnce,
  staleScrollerItems,
  writeScrollerInvite,
  type ConsumeEnv,
  type ScrollerTrialState,
  type StorageLike,
} from '../../src/scroller_trial.js'

function makeStorage(
  initial: Record<string, string> = {},
  faults: { getThrows?: boolean; setThrows?: boolean; removeThrows?: boolean; pendingGetThrows?: boolean } = {},
) {
  const data = new Map<string, string>(Object.entries(initial))
  const ops: string[] = []
  const storage: StorageLike = {
    getItem(key) {
      ops.push(`get:${key}`)
      if (faults.getThrows && key === SCROLLER_INVITE_KEY) throw new Error('storage read denied')
      if (faults.pendingGetThrows && key !== SCROLLER_INVITE_KEY) throw new Error('pending read denied')
      return data.has(key) ? data.get(key)! : null
    },
    setItem(key, value) {
      ops.push(`set:${key}`)
      if (faults.setThrows) throw new Error('storage write denied')
      data.set(key, String(value))
    },
    removeItem(key) {
      ops.push(`remove:${key}`)
      if (faults.removeThrows) throw new Error('storage remove denied')
      data.delete(key)
    },
  }
  return { storage, data, ops }
}

function makeAttrs() {
  const attrs = new Map<string, string>()
  return {
    attrs,
    el: {
      setAttribute: (k: string, v: string) => void attrs.set(k, v),
      removeAttribute: (k: string) => void attrs.delete(k),
    },
  }
}

const NOW = 1_700_000_000_000

function validInvite(overrides: Partial<{ v: unknown; at: unknown; scope: unknown }> = {}): string {
  return JSON.stringify({
    v: SCROLLER_INVITE_VERSION,
    at: NOW - 1_500,
    scope: '/',
    ...overrides,
  })
}

function makeEnv(storage: StorageLike | null, overrides: Partial<ConsumeEnv> = {}): ConsumeEnv {
  return {
    getStorage: () => storage,
    now: NOW,
    pathname: '/',
    search: '',
    visibilityState: 'visible',
    isTopLevel: true,
    navigationType: 'reload',
    ...overrides,
  }
}

test('invitation table: malformed, wrong version, future, expired, wrong scope, invalid context, and storage errors fail closed and remove the key', () => {
  const cases: {
    name: string
    raw: string | null
    env?: Partial<ConsumeEnv>
    extraKeys?: Record<string, string>
    faults?: Parameters<typeof makeStorage>[1]
    getterThrows?: boolean
    expectKeyPresentAfter?: boolean
    expectExtraKept?: boolean
  }[] = [
    { name: 'absent key', raw: null },
    { name: 'malformed JSON', raw: '{not-json' },
    { name: 'JSON primitive', raw: '42' },
    { name: 'JSON array', raw: '[]' },
    { name: 'JSON null', raw: 'null' },
    { name: 'missing scope key', raw: JSON.stringify({ v: 1, at: NOW }) },
    { name: 'extra unknown key', raw: JSON.stringify({ v: 1, at: NOW, scope: '/', mode: 'page' }) },
    { name: 'non-number timestamp', raw: validInvite({ at: '1234' }) },
    { name: 'invalid scope with query', raw: validInvite({ scope: '/?x=1' }) },
    { name: 'invalid scope traversal', raw: validInvite({ scope: '/../' }) },
    { name: 'wrong version 0', raw: validInvite({ v: 0 }) },
    { name: 'wrong version 2', raw: validInvite({ v: 2 }) },
    { name: 'wrong version string', raw: validInvite({ v: '1' }) },
    { name: 'future by 1 ms', raw: validInvite({ at: NOW + 1 }) },
    { name: 'future by 60 s', raw: validInvite({ at: NOW + 60_000 }) },
    { name: 'expired by 1 ms', raw: validInvite({ at: NOW - SCROLLER_INVITE_MAX_AGE_MS - 1 }) },
    { name: 'wrong scope (/2f/ on /)', raw: validInvite({ scope: '/2f/' }), env: { pathname: '/' } },
    { name: 'wrong scope (/ on /t/)', raw: validInvite({ scope: '/' }), env: { pathname: '/t/' } },
    { name: 'shared URL (?shared=abc)', raw: validInvite(), env: { search: '?shared=abc' } },
    { name: 'shared URL (?shared=)', raw: validInvite(), env: { search: '?shared=' } },
    { name: 'anonymous URL', raw: validInvite(), env: { search: '?user=anonymous' } },
    { name: 'hidden document', raw: validInvite(), env: { visibilityState: 'hidden' } },
    { name: 'iframe (not top-level)', raw: validInvite(), env: { isTopLevel: false } },
    { name: 'normal navigation (not reload)', raw: validInvite(), env: { navigationType: 'navigate' } },
    { name: 'back_forward navigation', raw: validInvite(), env: { navigationType: 'back_forward' } },
    {
      name: 'pending sign-in stamp rejected without consuming stamp',
      raw: validInvite(),
      extraKeys: { [SIGNIN_PENDING_KEY]: '1' },
      expectExtraKept: true,
    },
    {
      name: 'pending restored-reload stamp rejected without consuming stamp',
      raw: validInvite(),
      extraKeys: { [RESTORED_RELOAD_KEY]: String(NOW - 500) },
      expectExtraKept: true,
    },
    {
      name: 'pending probe-reload stamp rejected without consuming stamp',
      raw: validInvite(),
      extraKeys: { [PROBE_RELOAD_KEY]: JSON.stringify({ time: NOW - 500 }) },
      expectExtraKept: true,
    },
    {
      name: 'inaccessible storage getter throws',
      raw: validInvite(),
      getterThrows: true,
      expectKeyPresentAfter: true,
    },
    {
      name: 'storage read throws',
      raw: validInvite(),
      faults: { getThrows: true },
      expectKeyPresentAfter: true,
    },
    {
      name: 'storage removal throws refuses to act',
      raw: validInvite(),
      faults: { removeThrows: true },
      expectKeyPresentAfter: true,
    },
    {
      name: 'pending stamp check read error refuses to act',
      raw: validInvite(),
      faults: { pendingGetThrows: true },
    },
  ]

  for (const c of cases) {
    const init: Record<string, string> = { ...(c.extraKeys ?? {}) }
    if (c.raw !== null) init[SCROLLER_INVITE_KEY] = c.raw
    const { storage, data } = makeStorage(init, c.faults)
    const env = makeEnv(storage, {
      ...(c.env ?? {}),
      ...(c.getterThrows
        ? {
            getStorage: () => {
              throw new Error('SecurityError')
            },
          }
        : {}),
    })
    const res = consumeScrollerInvite(env)
    expect(res, `${c.name}: rejected`).toBeNull()
    if (c.raw !== null && !c.expectKeyPresentAfter) {
      expect(data.has(SCROLLER_INVITE_KEY), `${c.name}: invitation removed`).toBe(false)
    }
    if (c.expectExtraKept && c.extraKeys) {
      for (const [k, v] of Object.entries(c.extraKeys)) {
        expect(data.get(k), `${c.name}: kept ${k}`).toBe(v)
      }
    }
  }
})

test('valid fresh invitation on matching scope (including /t/ and exact 20 s edge) is consumed once before acting', () => {
  for (const [scope, pathname, age] of [
    ['/', '/', 0],
    ['/', '/', SCROLLER_INVITE_MAX_AGE_MS],
    ['/t/', '/t', 5_000],
    ['/2f', '/2f/', 1_000],
  ] as const) {
    const { storage, data } = makeStorage({
      [SCROLLER_INVITE_KEY]: JSON.stringify({ v: 1, at: NOW - age, scope }),
    })
    const first = consumeScrollerInvite(makeEnv(storage, { pathname }))
    expect(first, `${scope} @ ${age}ms`).toEqual({
      v: SCROLLER_INVITE_VERSION,
      at: NOW - age,
      scope: normalizeScopePath(scope),
    })
    expect(data.has(SCROLLER_INVITE_KEY), `${scope}: consumed immediately`).toBe(false)
    // Next reload sees absent -> Body with no automatic activation
    const second = consumeScrollerInvite(makeEnv(storage, { pathname }))
    expect(second, `${scope}: next reload absent`).toBeNull()
  }
})

test('copied storage into a second document never auto-activates Page; each document decides independently and never carries to the next reload', async () => {
  const { storage: origStorage, data: origData } = makeStorage()
  const written = writeScrollerInvite(() => origStorage, { now: NOW - 1_000, pathname: '/' })
  expect(written.ok).toBe(true)

  // Clone sessionStorage before consumption (modeling Chromium tab duplication)
  const cloneA = makeStorage(Object.fromEntries(origData))
  const cloneB = makeStorage(Object.fromEntries(origData))
  const attrsA = makeAttrs()
  const attrsB = makeAttrs()

  // Document A starts as Body until chooser settles to Page
  _resetScrollerTrialForTests()
  expect(getScrollerTrialState()).toEqual(BODY_SCROLLER_STATE)
  let chooserCallsA = 0
  const stateA = await resolveScrollerTrialOnce({
    consume: () => consumeScrollerInvite(makeEnv(cloneA.storage)),
    showChooser: async () => {
      chooserCallsA++
      return { mode: 'page', hideTopEdge: true, hideModalBackdrop: false }
    },
    applyAttributes: s => applyScrollerAttributes(attrsA.el, s),
  })
  expect(chooserCallsA).toBe(1)
  expect(stateA).toEqual({ mode: 'page', hideTopEdge: true, hideModalBackdrop: false })
  expect(getScrollerTrialState()).toEqual(stateA)
  expect(Object.fromEntries(attrsA.attrs)).toEqual({
    [SCROLLER_MODE_ATTR]: 'page',
    [SCROLLER_HIDE_EDGE_ATTR]: '1',
  })

  // Document B starts as Body independently and user cancels -> Body
  _resetScrollerTrialForTests()
  expect(getScrollerTrialState()).toEqual(BODY_SCROLLER_STATE)
  let chooserCallsB = 0
  const stateB = await resolveScrollerTrialOnce({
    consume: () => consumeScrollerInvite(makeEnv(cloneB.storage)),
    showChooser: async () => {
      chooserCallsB++
      return BODY_SCROLLER_STATE
    },
    applyAttributes: s => applyScrollerAttributes(attrsB.el, s),
  })
  expect(chooserCallsB).toBe(1)
  expect(stateB).toEqual(BODY_SCROLLER_STATE)
  expect(getScrollerTrialState()).toEqual(BODY_SCROLLER_STATE)
  expect(Object.fromEntries(attrsB.attrs)).toEqual({})

  // Neither document persisted anything: a subsequent reload in either starts straight on Body with 0 chooser calls
  for (const [label, st] of [
    ['docA next reload', cloneA.storage],
    ['docB next reload', cloneB.storage],
  ] as const) {
    _resetScrollerTrialForTests()
    let nextChooser = 0
    const nextAttrs = makeAttrs()
    const nextState = await resolveScrollerTrialOnce({
      consume: () => consumeScrollerInvite(makeEnv(st)),
      showChooser: async () => {
        nextChooser++
        return { mode: 'page', hideTopEdge: false, hideModalBackdrop: false }
      },
      applyAttributes: s => applyScrollerAttributes(nextAttrs.el, s),
    })
    expect(nextState, label).toEqual(BODY_SCROLLER_STATE)
    expect(nextChooser, `${label}: no chooser`).toBe(0)
    expect(Object.fromEntries(nextAttrs.attrs), `${label}: clean attrs`).toEqual({})
  }
})

test('module-level memoized promise guards once per document (concurrent and later loads), handles cancel/error cleanly, and sets Page attribute last', async () => {
  _resetScrollerTrialForTests()
  const { storage } = makeStorage({ [SCROLLER_INVITE_KEY]: validInvite() })
  const { attrs, el } = makeAttrs()
  const setOrder: string[] = []
  const trackedEl = {
    setAttribute: (k: string, v: string) => {
      setOrder.push(k)
      el.setAttribute(k, v)
    },
    removeAttribute: (k: string) => el.removeAttribute(k),
  }
  let consumeCalls = 0
  let chooserCalls = 0
  let resolveChoice!: (s: ScrollerTrialState) => void

  const deps = {
    consume: () => {
      consumeCalls++
      return consumeScrollerInvite(makeEnv(storage))
    },
    showChooser: () => {
      chooserCalls++
      return new Promise<ScrollerTrialState>(resolve => {
        resolveChoice = resolve
      })
    },
    applyAttributes: (s: ScrollerTrialState) => applyScrollerAttributes(trackedEl, s),
  }

  // Kit reruns load while chooser is open: must return the same promise without re-reading storage or remounting
  const p1 = resolveScrollerTrialOnce(deps)
  const p2 = resolveScrollerTrialOnce(deps)
  expect(p1).toBe(p2)
  expect([consumeCalls, chooserCalls]).toEqual([1, 1])
  expect(getScrollerTrialState()).toEqual(BODY_SCROLLER_STATE)

  // Even if a fresh invite is written into storage while settled, a later load rerun in this document does nothing
  writeScrollerInvite(() => storage, { now: NOW, pathname: '/' })
  resolveChoice({ mode: 'page', hideTopEdge: true, hideModalBackdrop: true })
  const s1 = await p1
  const s3 = await resolveScrollerTrialOnce(deps)
  expect(s1).toEqual({ mode: 'page', hideTopEdge: true, hideModalBackdrop: true })
  expect(s3).toEqual(s1)
  expect(getScrollerTrialState()).toEqual(s1)
  expect([consumeCalls, chooserCalls]).toEqual([1, 1])
  expect(setOrder, 'data-scroller="page" must be set LAST after option attributes').toEqual([
    SCROLLER_HIDE_EDGE_ATTR,
    SCROLLER_HIDE_BACKDROP_ATTR,
    SCROLLER_MODE_ATTR,
  ])
  expect(Object.fromEntries(attrs)).toEqual({
    [SCROLLER_MODE_ATTR]: 'page',
    [SCROLLER_HIDE_EDGE_ATTR]: '1',
    [SCROLLER_HIDE_BACKDROP_ATTR]: '1',
  })

  // Chooser rejection falls back cleanly to Body and clears attributes
  _resetScrollerTrialForTests()
  const failAttrs = makeAttrs()
  failAttrs.el.setAttribute(SCROLLER_MODE_ATTR, 'page')
  const failState = await resolveScrollerTrialOnce({
    consume: () => ({ v: SCROLLER_INVITE_VERSION, at: NOW, scope: '/' }),
    showChooser: async () => {
      throw new Error('chooser DOM failed')
    },
    applyAttributes: s => applyScrollerAttributes(failAttrs.el, s),
  })
  expect(failState).toEqual(BODY_SCROLLER_STATE)
  expect(getScrollerTrialState()).toEqual(BODY_SCROLLER_STATE)
  expect(Object.fromEntries(failAttrs.attrs)).toEqual({})

  // Injected option-attribute failure never sets data-scroller="page" and cleans up earlier option attrs
  _resetScrollerTrialForTests()
  const partialAttrs = makeAttrs()
  const seenSets: string[] = []
  const throwingEl = {
    setAttribute: (k: string, v: string) => {
      seenSets.push(k)
      if (k === SCROLLER_HIDE_BACKDROP_ATTR) throw new Error('option attribute write failed')
      partialAttrs.el.setAttribute(k, v)
    },
    removeAttribute: (k: string) => partialAttrs.el.removeAttribute(k),
  }
  const attrFailState = await resolveScrollerTrialOnce({
    consume: () => ({ v: SCROLLER_INVITE_VERSION, at: NOW, scope: '/' }),
    showChooser: async () => ({ mode: 'page', hideTopEdge: true, hideModalBackdrop: true }),
    applyAttributes: s => applyScrollerAttributes(throwingEl, s),
  })
  expect(attrFailState).toEqual(BODY_SCROLLER_STATE)
  expect(getScrollerTrialState()).toEqual(BODY_SCROLLER_STATE)
  expect(seenSets, 'data-scroller was never set before option failure').toEqual([
    SCROLLER_HIDE_EDGE_ATTR,
    SCROLLER_HIDE_BACKDROP_ATTR,
  ])
  expect(Object.fromEntries(partialAttrs.attrs), 'earlier option attribute rolled back to empty').toEqual({})
  _resetScrollerTrialForTests()
})

test('writeScrollerInvite cancels on write failure and removeScrollerInviteIfMatch removes only the matching invite', () => {
  expect(normalizeScopePath('/t')).toBe('/t/')
  expect(normalizeScopePath('/2f/')).toBe('/2f/')
  expect(normalizeScopePath('no-slash')).toBeNull()

  const { storage: roStorage } = makeStorage({}, { setThrows: true })
  expect(writeScrollerInvite(() => roStorage, { now: NOW, pathname: '/' })).toEqual({ ok: false, raw: null })
  expect(
    writeScrollerInvite(
      () => {
        throw new Error('SecurityError')
      },
      { now: NOW, pathname: '/' },
    ),
  ).toEqual({ ok: false, raw: null })

  const { storage, data } = makeStorage()
  const w1 = writeScrollerInvite(() => storage, { now: NOW, pathname: '/' })
  const w2 = writeScrollerInvite(() => storage, { now: NOW + 1000, pathname: '/' })
  expect(w1.ok && w2.ok && w1.raw !== w2.raw).toBe(true)
  // Stale cleanup for w1 must NOT delete w2
  expect(removeScrollerInviteIfMatch(() => storage, w1.raw!)).toBe(false)
  expect(data.get(SCROLLER_INVITE_KEY)).toBe(w2.raw)
  // Matching cleanup removes w2
  expect(removeScrollerInviteIfMatch(() => storage, w2.raw!)).toBe(true)
  expect(data.has(SCROLLER_INVITE_KEY)).toBe(false)
})

test('staleScrollerItems detects outdated installed items and accepts the stage 1a sibling mind.items checkout', () => {
  expect(staleScrollerItems([])).toEqual([])
  expect(
    staleScrollerItems([
      { label: '#todoer', text: 'document.body.scrollTop' },
      { label: '#util/core', text: 'document.body.scrollTop' },
      { label: '#key_buttons', text: 'document.body.scrollBy(0, by)' },
      { label: '#talker', text: 'window._scroller?.()' }, // missing active !== document.body guard
    ]),
  ).toEqual(['#key_buttons', '#talker', '#todoer', '#util/core'])

  // Missing Body-only guard in #todoer is also caught
  expect(staleScrollerItems([{ label: '#Todoer', text: 'window._scroller?.()' }])).toEqual(['#todoer'])

  // Verify against the actual sibling external/mind.items files when present
  const here = dirname(fileURLToPath(import.meta.url))
  const itemsDir = join(here, '../../../mind.items')
  if (existsSync(join(itemsDir, 'todoer.js'))) {
    const installed = [
      { label: '#todoer', text: readFileSync(join(itemsDir, 'todoer.js'), 'utf8') },
      { label: '#util/core', text: readFileSync(join(itemsDir, 'util/core.js'), 'utf8') },
      { label: '#key_buttons', text: readFileSync(join(itemsDir, 'key_buttons.js'), 'utf8') },
      { label: '#talker', text: readFileSync(join(itemsDir, 'talker.js'), 'utf8') },
    ]
    expect(staleScrollerItems(installed)).toEqual([])
  }
})

test('pageModeViewportRefusal refuses Page mode only when widths agree within 1 px and visualViewport height is more than 24 px below window.innerHeight', () => {
  // Without visualViewport or with invalid numbers: start as today
  expect(pageModeViewportRefusal(931, 669, null)).toBeNull()
  expect(pageModeViewportRefusal(931, 669, undefined)).toBeNull()
  expect(pageModeViewportRefusal(931, 669, {})).toBeNull()
  expect(pageModeViewportRefusal(931, 669, { height: 462, width: undefined })).toBeNull()
  expect(pageModeViewportRefusal(931, 669, { height: 0, width: 669 })).toBeNull()
  expect(pageModeViewportRefusal(931, 669, { height: 462, width: 0 })).toBeNull()
  expect(pageModeViewportRefusal(931, 669, { height: NaN, width: 669 })).toBeNull()
  expect(pageModeViewportRefusal(931, 669, { height: 462, width: Infinity })).toBeNull()
  expect(pageModeViewportRefusal(0, 669, { height: 462, width: 669 })).toBeNull()
  expect(pageModeViewportRefusal(NaN, 669, { height: 462, width: 669 })).toBeNull()
  expect(pageModeViewportRefusal(931, 0, { height: 462, width: 669 })).toBeNull()
  expect(pageModeViewportRefusal(931, NaN, { height: 462, width: 669 })).toBeNull()

  // Phone cases: upright refuses; split view, 85% page zoom (equal heights), and pinch all start
  expect(pageModeViewportRefusal(931, 669, { width: 669, height: 462 }), 'upright phone window').toBe(
    'Page mode stays off. Only 462 of 931 pixels are visible, ' +
      'so the toolbar could scroll out of view. Continue with Body or try another window.',
  )
  expect(pageModeViewportRefusal(649, 469, { width: 469, height: 649 }), 'split view matches window').toBeNull()
  expect(
    pageModeViewportRefusal(1022, 393, { width: 393.4, height: 1022 }),
    '85% page zoom with equal heights starts',
  ).toBeNull()
  expect(pageModeViewportRefusal(852, 393, { width: 196, height: 426 }), 'pinch zoom starts').toBeNull()

  // 24 px height boundary, 1 px width boundary, taller view, and rounding
  expect(SCROLLER_VIEWPORT_GAP_PX).toBe(24)
  expect(pageModeViewportRefusal(900, 800, { width: 800, height: 876 }), 'exact 24 px gap is allowed').toBeNull()
  expect(pageModeViewportRefusal(600, 800, { width: 800, height: 650 }), 'view taller than window is allowed').toBeNull()
  expect(pageModeViewportRefusal(900, 800, { width: 801, height: 462 }), 'exact 1 px width diff starts').toBeNull()
  expect(pageModeViewportRefusal(900, 800, { width: 799, height: 462 }), 'exact -1 px width diff starts').toBeNull()
  expect(pageModeViewportRefusal(900, 800, { width: 800.9, height: 875.5 }), '<1 px width diff and 24.5 px gap refused').toBe(
    'Page mode stays off. Only 876 of 900 pixels are visible, ' +
      'so the toolbar could scroll out of view. Continue with Body or try another window.',
  )
  expect(pageModeViewportRefusal(899.6, 800, { width: 799.6, height: 462.4 }), 'rounded heights').toBe(
    'Page mode stays off. Only 462 of 900 pixels are visible, ' +
      'so the toolbar could scroll out of view. Continue with Body or try another window.',
  )
})

test('clampTopBand admits only differences in [4, 60] px and returns 0 outside bounds, for negative, and for non-finite values', () => {
  expect([TOP_BAND_MIN_PX, TOP_BAND_MAX_PX]).toEqual([4, 60])
  const cases: [number, number, string][] = [
    [3, 0, 'below lower bound (3)'],
    [3.9, 0, 'just below lower bound (3.9)'],
    [4, 4, 'exact lower bound (4)'],
    [20, 20, 'phone measured band (20)'],
    [60, 60, 'exact upper bound (60)'],
    [60.1, 0, 'just above upper bound (60.1)'],
    [61, 0, 'above upper bound (61)'],
    [0, 0, 'zero difference'],
    [-1, 0, 'negative (-1)'],
    [-20, 0, 'negative (-20)'],
    [NaN, 0, 'NaN'],
    [Infinity, 0, 'positive Infinity'],
    [-Infinity, 0, 'negative Infinity'],
  ]
  for (const [input, expected, label] of cases) {
    expect(clampTopBand(input), label).toBe(expected)
  }
})

test('measureTopBandDiff measures 100vh less 100lvh on a transient probe and cleans up on error or unsupported lvh', () => {
  const makeDoc = (heights: Record<string, number>, throwOn?: string) => {
    let appended = 0
    let removed = 0
    const probe = {
      style: { cssText: '', height: '' },
      getBoundingClientRect: () => {
        if (throwOn && probe.style.height === throwOn) throw new Error('layout read failed')
        return { height: heights[probe.style.height] ?? 0 }
      },
      remove: () => {
        removed++
      },
    }
    const doc = {
      documentElement: {
        appendChild: () => {
          appended++
        },
      },
      createElement: () => probe,
    } as unknown as Document
    return { doc, counts: () => ({ appended, removed }) }
  }

  // Phone split (669 - 649 = 20) and upright (951 - 931 = 20)
  for (const [vh, lvh, expected, label] of [
    [669, 649, 20, 'split window'],
    [951, 931, 20, 'upright window'],
    [844, 844, 0, 'cover / emulated phone'],
    [50, 0, 0, 'unsupported 100lvh (0)'],
  ] as const) {
    const fake = makeDoc({ '100vh': vh, '100lvh': lvh, '0px': 0 })
    expect(measureTopBandDiff(fake.doc), label).toBe(expected)
    expect(fake.counts(), `${label}: probe appended once and removed`).toEqual({ appended: 1, removed: 1 })
  }

  // Probe is removed even if getBoundingClientRect throws
  const failing = makeDoc({ '100vh': 669 }, '100lvh')
  expect(() => measureTopBandDiff(failing.doc)).toThrow('layout read failed')
  expect(failing.counts(), 'probe removed on throw').toEqual({ appended: 1, removed: 1 })
  expect(measureTopBandDiff(null), 'null document returns 0').toBe(0)
})
