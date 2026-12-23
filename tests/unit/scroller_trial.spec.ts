import { expect, test } from '@playwright/test'
import { existsSync, readFileSync } from 'fs'
import { dirname, join } from 'path'
import { fileURLToPath } from 'url'
import { sanitizeText } from '../../src/console_record.js'
import { PROBE_RELOAD_KEY, RESTORED_RELOAD_KEY } from '../../src/page_lifecycle.js'
import {
  BODY_SCROLLER_STATE,
  CACHED_USER_KEY,
  PUBLISHER_UID,
  SCROLLER_BODY_REASONS,
  SCROLLER_CHOOSER_ID,
  SCROLLER_HIDE_BACKDROP_ATTR,
  SCROLLER_HIDE_EDGE_ATTR,
  SCROLLER_INVITE_KEY,
  SCROLLER_INVITE_MAX_AGE_MS,
  SCROLLER_INVITE_VERSION,
  SCROLLER_MODE_ATTR,
  SCROLLER_PREF_KEY,
  SCROLLER_PREF_VERSION,
  SCROLLER_VIEWPORT_GAP_PX,
  SIGNIN_PENDING_KEY,
  TOP_BAND_MAX_PX,
  TOP_BAND_MIN_PX,
  _resetScrollerTrialForTests,
  applyScrollerAttributes,
  clampTopBand,
  createBodyRestarter,
  getScrollerBodyReason,
  getScrollerPendingRaw,
  getScrollerTrialState,
  hasScrollerUrlVeto,
  markScrollerPrefReady,
  measureTopBandDiff,
  normalizeScopePath,
  pageModeViewportRefusal,
  parseScrollerPref,
  removeScrollerInviteIfMatch,
  resolveScrollerTrialOnce,
  scrollerBodyDiagnosticLine,
  shouldRestartBodyForConfirmedUser,
  showBrowserScrollerChooser,
  staleScrollerItems,
  writeScrollerInvite,
  type ScrollerBodyReason,
  type ScrollerChooserOptions,
  type ScrollerLoadEnv,
  type ScrollerOutcome,
  type ScrollerTrialState,
  type ScrollerViewport,
  type StorageLike,
} from '../../src/scroller_trial.js'

type StorageFaults = {
  getThrowsKeys?: readonly string[]
  setThrowsKeys?: readonly string[]
  removeThrowsKeys?: readonly string[]
  setThrows?: boolean
}

function makeStorage(initial: Record<string, string> = {}, faults: StorageFaults = {}) {
  const data = new Map<string, string>(Object.entries(initial))
  const ops: string[] = []
  const storage: StorageLike = {
    getItem(key) {
      ops.push(`get:${key}`)
      if (faults.getThrowsKeys?.includes(key)) throw new Error(`get denied: ${key}`)
      return data.has(key) ? data.get(key)! : null
    },
    setItem(key, value) {
      ops.push(`set:${key}`)
      if (faults.setThrows || faults.setThrowsKeys?.includes(key)) throw new Error(`set denied: ${key}`)
      data.set(key, String(value))
    },
    removeItem(key) {
      ops.push(`remove:${key}`)
      if (faults.removeThrowsKeys?.includes(key)) throw new Error(`remove denied: ${key}`)
      data.delete(key)
    },
  }
  return { storage, data, ops }
}

function makeAttrs() {
  const attrs = new Map<string, string>()
  return { attrs, el: { setAttribute: (k: string, v: string) => void attrs.set(k, v), removeAttribute: (k: string) => void attrs.delete(k) } }
}

const NOW = 1_700_000_000_000
const OWNER_USER = JSON.stringify({ uid: PUBLISHER_UID, email: 'owner@mind.page' })
const OTHER_USER = JSON.stringify({ uid: 'alice-other-uid', email: 'alice@example.com' })
const OK_VP: ScrollerViewport = { innerHeight: 900, layoutWidth: 800, visualViewport: { width: 800, height: 900 } }
const SHORT_VP: ScrollerViewport = { innerHeight: 900, layoutWidth: 800, visualViewport: { width: 800, height: 462 } }
const validInvite = (ov: Partial<{ v: unknown; at: unknown; scope: unknown }> = {}) =>
  JSON.stringify({ v: SCROLLER_INVITE_VERSION, at: NOW - 1_500, scope: '/', ...ov })
const prefJson = (attempt: string | null = null, hideTopEdge = false, hideModalBackdrop = false) =>
  JSON.stringify({ v: SCROLLER_PREF_VERSION, hideTopEdge, hideModalBackdrop, attempt })

function makeEnv(session: StorageLike | null, local: StorageLike | null, ov: Partial<ScrollerLoadEnv> = {}): ScrollerLoadEnv {
  return {
    getSessionStorage: () => session,
    getLocalStorage: () => local,
    now: NOW,
    hostname: 'mind.page',
    pathname: '/',
    search: '',
    visibilityState: 'visible',
    isTopLevel: true,
    navigationType: 'reload',
    getViewport: () => OK_VP,
    createAttemptId: () => 'att-1',
    ...ov,
  }
}

async function runLoad(env: ScrollerLoadEnv, chooser?: (opts: ScrollerChooserOptions) => Promise<ScrollerOutcome>) {
  _resetScrollerTrialForTests()
  const { attrs, el } = makeAttrs()
  let chooserOpts: ScrollerChooserOptions | null = null
  let chooserCalls = 0
  const state = await resolveScrollerTrialOnce({
    env,
    showChooser: async o => {
      chooserCalls++
      chooserOpts = o
      return chooser ? chooser(o) : { state: { mode: 'page', hideTopEdge: false, hideModalBackdrop: false }, pendingRaw: null }
    },
    applyAttributes: s => applyScrollerAttributes(el, s),
  })
  return { state, attrs: Object.fromEntries(attrs), chooserCalls, chooserOpts: chooserOpts as ScrollerChooserOptions | null, pendingRaw: getScrollerPendingRaw(), reason: getScrollerBodyReason() }
}

test('common vetoes block valid saved Page with and without invitation, recording exact reason and storage ops while keeping no-pref silent', async () => {
  const vetoes: {
    name: string
    expectedReason: ScrollerBodyReason | null
    expectLocalOps: readonly string[]
    env?: Partial<ScrollerLoadEnv>
    sessionExtra?: Record<string, string>
    localUser?: string | null
    sessionFaults?: StorageFaults
    localFaults?: StorageFaults
    sessionGetterThrows?: boolean
    localGetterThrows?: boolean
    expectInviteKept?: boolean
    inviteOnly?: boolean
  }[] = [
    { name: 'iframe', expectedReason: 'veto', expectLocalOps: [`get:${SCROLLER_PREF_KEY}`], env: { isTopLevel: false } },
    { name: '?shared=abc', expectedReason: 'veto', expectLocalOps: [`get:${SCROLLER_PREF_KEY}`], env: { search: '?shared=abc' } },
    { name: '?shared= empty', expectedReason: 'veto', expectLocalOps: [`get:${SCROLLER_PREF_KEY}`], env: { search: '?shared=' } },
    { name: 'mindbox.io host', expectedReason: 'veto', expectLocalOps: [`get:${SCROLLER_PREF_KEY}`], env: { hostname: 'MindBox.io' } },
    { name: '?user=anonymous', expectedReason: 'veto', expectLocalOps: [`get:${SCROLLER_PREF_KEY}`], env: { search: '?user=anonymous' } },
    { name: 'repeated ?user=x&user=anonymous', expectedReason: 'veto', expectLocalOps: [`get:${SCROLLER_PREF_KEY}`], env: { search: '?user=x&user=anonymous' } },
    { name: 'repeated ?user=anonymous&user=x', expectedReason: 'veto', expectLocalOps: [`get:${SCROLLER_PREF_KEY}`], env: { search: '?user=anonymous&user=x' } },
    { name: '?scroller=body', expectedReason: 'veto', expectLocalOps: [`get:${SCROLLER_PREF_KEY}`], env: { search: '?scroller=body' } },
    { name: '?scroller=page&scroller=body', expectedReason: 'veto', expectLocalOps: [`get:${SCROLLER_PREF_KEY}`], env: { search: '?scroller=page&scroller=body' } },
    { name: 'pending sign-in stamp', expectedReason: 'stamp', expectLocalOps: [`get:${SCROLLER_PREF_KEY}`], sessionExtra: { [SIGNIN_PENDING_KEY]: '1' } },
    { name: 'pending restored-reload stamp', expectedReason: 'stamp', expectLocalOps: [`get:${SCROLLER_PREF_KEY}`], sessionExtra: { [RESTORED_RELOAD_KEY]: String(NOW - 500) } },
    { name: 'empty restored-reload stamp', expectedReason: 'stamp', expectLocalOps: [`get:${SCROLLER_PREF_KEY}`], sessionExtra: { [RESTORED_RELOAD_KEY]: '' } },
    { name: 'pending probe-reload stamp', expectedReason: 'stamp', expectLocalOps: [`get:${SCROLLER_PREF_KEY}`], sessionExtra: { [PROBE_RELOAD_KEY]: JSON.stringify({ time: NOW - 500 }) } },
    { name: 'empty probe-reload stamp', expectedReason: 'stamp', expectLocalOps: [`get:${SCROLLER_PREF_KEY}`], sessionExtra: { [PROBE_RELOAD_KEY]: '' } },
    { name: 'missing cached user', expectedReason: 'account', expectLocalOps: [`get:${SCROLLER_PREF_KEY}`, `get:${CACHED_USER_KEY}`], localUser: null },
    { name: 'malformed cached user', expectedReason: 'account', expectLocalOps: [`get:${SCROLLER_PREF_KEY}`, `get:${CACHED_USER_KEY}`], localUser: '{bad' },
    { name: 'array cached user', expectedReason: 'account', expectLocalOps: [`get:${SCROLLER_PREF_KEY}`, `get:${CACHED_USER_KEY}`], localUser: '[]' },
    { name: 'non-publisher cached uid', expectedReason: 'account', expectLocalOps: [`get:${SCROLLER_PREF_KEY}`, `get:${CACHED_USER_KEY}`], localUser: OTHER_USER },
    { name: 'sessionStorage getter throws', expectedReason: null, expectLocalOps: [], sessionGetterThrows: true, expectInviteKept: true },
    { name: 'sessionStorage invite get throws', expectedReason: null, expectLocalOps: [], sessionFaults: { getThrowsKeys: [SCROLLER_INVITE_KEY] }, expectInviteKept: true },
    { name: 'sessionStorage invite remove throws', expectedReason: null, expectLocalOps: [], sessionFaults: { removeThrowsKeys: [SCROLLER_INVITE_KEY] }, expectInviteKept: true, inviteOnly: true },
    { name: 'sessionStorage pending stamp get throws', expectedReason: 'storage', expectLocalOps: [`get:${SCROLLER_PREF_KEY}`], sessionFaults: { getThrowsKeys: [SIGNIN_PENDING_KEY] } },
    { name: 'localStorage getter throws', expectedReason: null, expectLocalOps: [], localGetterThrows: true },
    { name: 'localStorage mindpage_user get throws', expectedReason: 'storage', expectLocalOps: [`get:${SCROLLER_PREF_KEY}`, `get:${CACHED_USER_KEY}`], localFaults: { getThrowsKeys: [CACHED_USER_KEY] } },
  ]

  for (const withSavedPref of [true, false]) {
    for (const withInvite of [false, true]) {
      if (!withSavedPref && !withInvite) continue
      for (const v of vetoes) {
        if (v.inviteOnly && !withInvite) continue
        const tag = `${v.name} (${withSavedPref ? 'saved' : 'no-pref'}, ${withInvite ? 'with invite' : 'no invite'})`
        const sess = makeStorage({ ...(withInvite ? { [SCROLLER_INVITE_KEY]: validInvite() } : {}), ...(v.sessionExtra ?? {}) }, v.sessionFaults)
        const locInit: Record<string, string> = withSavedPref ? { [SCROLLER_PREF_KEY]: prefJson(null, true, true) } : {}
        if (v.localUser !== null) locInit[CACHED_USER_KEY] = v.localUser ?? OWNER_USER
        const loc = makeStorage(locInit, v.localFaults)
        let vpCalls = 0
        const env = makeEnv(sess.storage, loc.storage, {
          ...(v.env ?? {}),
          getViewport: () => (++vpCalls, OK_VP),
          ...(v.sessionGetterThrows ? { getSessionStorage: () => { throw new Error('SecurityError') } } : {}),
          ...(v.localGetterThrows ? { getLocalStorage: () => { throw new Error('SecurityError') } } : {}),
        })
        const res = await runLoad(env)
        expect(res.state, tag).toEqual(BODY_SCROLLER_STATE)
        expect(res.reason, `${tag}: reason`).toBe(withSavedPref ? v.expectedReason : null)
        expect(res.chooserCalls, `${tag}: no chooser`).toBe(0)
        expect(res.attrs, `${tag}: clean attrs`).toEqual({})
        expect(res.pendingRaw, `${tag}: no pending`).toBeNull()
        expect(vpCalls, `${tag}: no viewport read`).toBe(0)
        expect(loc.ops, `${tag}: localStorage ops`).toEqual(v.expectLocalOps)
        if (withSavedPref) expect(loc.data.get(SCROLLER_PREF_KEY), `${tag}: saved pref untouched`).toBe(prefJson(null, true, true))
        else expect(loc.data.has(SCROLLER_PREF_KEY), `${tag}: no pref created`).toBe(false)
        if (withInvite) expect(sess.data.has(SCROLLER_INVITE_KEY), `${tag}: invite removed`).toBe(Boolean(v.expectInviteKept))
        for (const [k, val] of Object.entries(v.sessionExtra ?? {})) expect(sess.data.get(k), `${tag}: kept ${k}`).toBe(val)
      }
    }
  }
})

test('invitations, precedence, cold/hidden saved starts, ?scroller=page ignored, broken prefs, short view, and pre-write replacement recheck', async () => {
  // Invalid / expired / wrong-scope / cold / hidden invitations: fail closed alone, fall through to saved ready Page
  const badInvites: { name: string; raw: string; env?: Partial<ScrollerLoadEnv>; checkFallthrough?: boolean }[] = [
    { name: 'malformed JSON', raw: '{not-json', checkFallthrough: true },
    { name: 'JSON array', raw: '[]' },
    { name: 'missing scope', raw: JSON.stringify({ v: 1, at: NOW }) },
    { name: 'extra key', raw: JSON.stringify({ v: 1, at: NOW, scope: '/', mode: 'page' }) },
    { name: 'non-number timestamp', raw: validInvite({ at: '1234' }) },
    { name: 'scope traversal', raw: validInvite({ scope: '/../' }) },
    { name: 'wrong version 2', raw: validInvite({ v: 2 }) },
    { name: 'future by 1 ms', raw: validInvite({ at: NOW + 1 }) },
    { name: 'expired by 1 ms', raw: validInvite({ at: NOW - SCROLLER_INVITE_MAX_AGE_MS - 1 }), checkFallthrough: true },
    { name: 'wrong scope (/ on /t/)', raw: validInvite({ scope: '/' }), env: { pathname: '/t/' }, checkFallthrough: true },
    { name: 'hidden document', raw: validInvite(), env: { visibilityState: 'hidden' }, checkFallthrough: true },
    { name: 'cold navigate', raw: validInvite(), env: { navigationType: 'navigate' }, checkFallthrough: true },
  ]
  for (const c of badInvites) {
    const s1 = makeStorage({ [SCROLLER_INVITE_KEY]: c.raw })
    const r1 = await runLoad(makeEnv(s1.storage, makeStorage({ [CACHED_USER_KEY]: OWNER_USER }).storage, c.env))
    expect(r1.state, `${c.name} (no pref)`).toEqual(BODY_SCROLLER_STATE)
    expect(s1.data.has(SCROLLER_INVITE_KEY), `${c.name}: invite removed`).toBe(false)
    if (c.checkFallthrough) {
      const s2 = makeStorage({ [SCROLLER_INVITE_KEY]: c.raw })
      const l2 = makeStorage({ [CACHED_USER_KEY]: OWNER_USER, [SCROLLER_PREF_KEY]: prefJson(null, true, false) })
      const r2 = await runLoad(makeEnv(s2.storage, l2.storage, c.env))
      expect(r2.state, `${c.name} (saved ready)`).toEqual({ mode: 'page', hideTopEdge: true, hideModalBackdrop: false })
      expect(parseScrollerPref(l2.data.get(SCROLLER_PREF_KEY)!), `${c.name}: marked pending`).toEqual({
        v: 1, hideTopEdge: true, hideModalBackdrop: false, attempt: 'att-1',
      })
    }
  }

  // Ordinary no-key paths (plain and ?scroller=page): Body, silent reason, exact storage ops, no account parse or viewport read
  for (const search of ['', '?scroller=page']) {
    let vpCalls = 0
    const sNone = makeStorage()
    const lNone = makeStorage({ [CACHED_USER_KEY]: OWNER_USER })
    const rNone = await runLoad(makeEnv(sNone.storage, lNone.storage, { search, getViewport: () => (++vpCalls, OK_VP) }))
    expect(rNone.state, `no pref (${search || 'plain'}) gives Body`).toEqual(BODY_SCROLLER_STATE)
    expect(rNone.reason, `no pref (${search || 'plain'}) stays silent`).toBeNull()
    expect(rNone.attrs, `no pref (${search || 'plain'}) clean attrs`).toEqual({})
    expect([sNone.ops, lNone.ops, vpCalls], `no pref (${search || 'plain'}) exact ops`).toEqual([
      [`get:${SCROLLER_INVITE_KEY}`],
      [`get:${SCROLLER_PREF_KEY}`],
      0,
    ])
  }

  // No pref + eligible invitation: one-off Page and Body stay unchanged and silent
  {
    const sPage = makeStorage({ [SCROLLER_INVITE_KEY]: validInvite() })
    const lPage = makeStorage({ [CACHED_USER_KEY]: OWNER_USER })
    const rPage = await runLoad(
      makeEnv(sPage.storage, lPage.storage),
      async () => ({ state: { mode: 'page', hideTopEdge: true, hideModalBackdrop: false }, pendingRaw: null }),
    )
    expect(rPage.state, 'one-off Page works with no saved pref').toEqual({ mode: 'page', hideTopEdge: true, hideModalBackdrop: false })
    expect([rPage.pendingRaw, rPage.reason, lPage.data.has(SCROLLER_PREF_KEY)]).toEqual([null, null, false])
    expect(lPage.ops).toEqual([`get:${SCROLLER_PREF_KEY}`, `get:${CACHED_USER_KEY}`])

    const sBody = makeStorage({ [SCROLLER_INVITE_KEY]: validInvite() })
    const lBody = makeStorage({ [CACHED_USER_KEY]: OWNER_USER })
    const rBody = await runLoad(makeEnv(sBody.storage, lBody.storage), async () => ({ state: BODY_SCROLLER_STATE, pendingRaw: null }))
    expect([rBody.state, rBody.reason, rBody.chooserCalls, lBody.data.has(SCROLLER_PREF_KEY)]).toEqual([BODY_SCROLLER_STATE, null, 1, false])
  }

  // Valid fresh invitation (including /t/ and exact 20 s edge) wins over saved Page; dismissal records 'chooser', Reset stays silent
  for (const [scope, pathname, age] of [['/', '/', SCROLLER_INVITE_MAX_AGE_MS], ['/t/', '/t', 5_000]] as const) {
    const sess = makeStorage({ [SCROLLER_INVITE_KEY]: JSON.stringify({ v: 1, at: NOW - age, scope }) })
    const loc = makeStorage({ [CACHED_USER_KEY]: OWNER_USER, [SCROLLER_PREF_KEY]: prefJson(null, true, true) })
    const res = await runLoad(makeEnv(sess.storage, loc.storage, { pathname }), async () => ({ state: BODY_SCROLLER_STATE, pendingRaw: null }))
    expect(res.chooserCalls, `${scope}: chooser ahead of saved`).toBe(1)
    expect([res.chooserOpts?.savedPref?.hideTopEdge, res.chooserOpts?.hasSavedKey]).toEqual([true, true])
    expect([res.state, res.reason]).toEqual([BODY_SCROLLER_STATE, 'chooser'])
    expect([sess.data.has(SCROLLER_INVITE_KEY), loc.data.get(SCROLLER_PREF_KEY)]).toEqual([false, prefJson(null, true, true)])
  }
  {
    const sess = makeStorage({ [SCROLLER_INVITE_KEY]: validInvite() })
    const loc = makeStorage({ [CACHED_USER_KEY]: OWNER_USER, [SCROLLER_PREF_KEY]: prefJson(null, true, true) })
    const res = await runLoad(makeEnv(sess.storage, loc.storage), async () => {
      loc.storage.removeItem(SCROLLER_PREF_KEY)
      return { state: BODY_SCROLLER_STATE, pendingRaw: null, reason: null }
    })
    expect([res.state, res.reason, loc.data.has(SCROLLER_PREF_KEY)], 'Reset from chooser stays silent').toEqual([BODY_SCROLLER_STATE, null, false])
  }

  // Cold and hidden launches honor saved ready Page across switch combinations with null reason
  for (const [navType, vis, edge, backdrop] of [
    ['navigate', 'visible', false, false],
    ['back_forward', 'visible', true, false],
    ['navigate', 'hidden', false, true],
    ['reload', 'hidden', true, true],
  ] as const) {
    const loc = makeStorage({ [CACHED_USER_KEY]: OWNER_USER, [SCROLLER_PREF_KEY]: prefJson(null, edge, backdrop) })
    const res = await runLoad(makeEnv(makeStorage().storage, loc.storage, { navigationType: navType, visibilityState: vis }))
    expect(res.state, `${navType}/${vis}`).toEqual({ mode: 'page', hideTopEdge: edge, hideModalBackdrop: backdrop })
    expect([res.pendingRaw, res.reason]).toEqual([prefJson('att-1', edge, backdrop), null])
    expect([res.attrs[SCROLLER_MODE_ATTR], res.attrs[SCROLLER_HIDE_EDGE_ATTR] === '1', res.attrs[SCROLLER_HIDE_BACKDROP_ATTR] === '1']).toEqual([
      'page', edge, backdrop,
    ])
  }

  // Short view refuses saved Page with reason 'short' (no pending write); thrown write records 'storage' (not 'changed')
  const lShort = makeStorage({ [CACHED_USER_KEY]: OWNER_USER, [SCROLLER_PREF_KEY]: prefJson(null, true, false) })
  const rShort = await runLoad(makeEnv(makeStorage().storage, lShort.storage, { getViewport: () => SHORT_VP }))
  expect([rShort.state, rShort.reason]).toEqual([BODY_SCROLLER_STATE, 'short'])
  expect(lShort.ops).toEqual([`get:${SCROLLER_PREF_KEY}`, `get:${CACHED_USER_KEY}`])
  expect(lShort.data.get(SCROLLER_PREF_KEY)).toBe(prefJson(null, true, false))

  const lWf = makeStorage({ [CACHED_USER_KEY]: OWNER_USER, [SCROLLER_PREF_KEY]: prefJson(null, true, true) }, { setThrowsKeys: [SCROLLER_PREF_KEY] })
  const rWf = await runLoad(makeEnv(makeStorage().storage, lWf.storage))
  expect([rWf.state, rWf.reason], 'thrown write is storage, not changed').toEqual([BODY_SCROLLER_STATE, 'storage'])
  expect(lWf.ops).toEqual([`get:${SCROLLER_PREF_KEY}`, `get:${CACHED_USER_KEY}`, `get:${SCROLLER_PREF_KEY}`, `set:${SCROLLER_PREF_KEY}`])

  // Thrown recheck read inside writeScrollerPrefPending is also 'storage', not 'changed'
  {
    let prefReads = 0
    const base = makeStorage({ [CACHED_USER_KEY]: OWNER_USER, [SCROLLER_PREF_KEY]: prefJson(null, true, false) })
    const flakyStorage: StorageLike = {
      getItem(key) {
        if (key === SCROLLER_PREF_KEY && ++prefReads === 2) throw new Error('recheck read failed')
        return base.storage.getItem(key)
      },
      setItem: (k, v) => base.storage.setItem(k, v),
      removeItem: k => base.storage.removeItem(k),
    }
    const rRecheckThrow = await runLoad(makeEnv(makeStorage().storage, flakyStorage))
    expect([rRecheckThrow.state, rRecheckThrow.reason], 'thrown recheck read is storage').toEqual([BODY_SCROLLER_STATE, 'storage'])
  }

  // Pair case 2: conditional write finds value changed (reset or sibling pending replacement) -> 'changed' (not 'pending', not 'storage'), no setItem
  for (const [label, mutate, expectedAfter] of [
    ['reset before auto write', (d: Map<string, string>) => d.delete(SCROLLER_PREF_KEY), undefined],
    ['sibling pending before auto write', (d: Map<string, string>) => d.set(SCROLLER_PREF_KEY, prefJson('att-other', false, true)), prefJson('att-other', false, true)],
  ] as const) {
    const loc = makeStorage({ [CACHED_USER_KEY]: OWNER_USER, [SCROLLER_PREF_KEY]: prefJson(null, true, false) })
    const res = await runLoad(makeEnv(makeStorage().storage, loc.storage, { getViewport: () => (mutate(loc.data), OK_VP) }))
    expect([res.state, res.reason], label).toEqual([BODY_SCROLLER_STATE, 'changed'])
    expect(loc.ops, `${label}: recheck read without setItem`).toEqual([`get:${SCROLLER_PREF_KEY}`, `get:${CACHED_USER_KEY}`, `get:${SCROLLER_PREF_KEY}`])
    expect(loc.data.get(SCROLLER_PREF_KEY), `${label}: preserved`).toBe(expectedAfter)
  }

  // Broken / partial / wrong-version stored values record 'invalid' before stamps/account/viewport; unreadable pref stays silent
  for (const raw of [
    '{not-json', '[]', JSON.stringify({ mode: 'page' }), JSON.stringify({ v: 2, hideTopEdge: false, hideModalBackdrop: false, attempt: null }),
    JSON.stringify({ v: 1, hideTopEdge: 'true', hideModalBackdrop: false, attempt: null }),
    JSON.stringify({ v: 1, hideTopEdge: false, hideModalBackdrop: false, attempt: '' }),
    JSON.stringify({ v: 1, hideTopEdge: false, hideModalBackdrop: false, attempt: null, extra: 1 }),
  ]) {
    let vpCalls = 0
    const sess = makeStorage({ [RESTORED_RELOAD_KEY]: String(NOW - 500) })
    const loc = makeStorage({ [CACHED_USER_KEY]: OWNER_USER, [SCROLLER_PREF_KEY]: raw })
    const res = await runLoad(makeEnv(sess.storage, loc.storage, { search: '?scroller=page', getViewport: () => (++vpCalls, SHORT_VP) }))
    expect([res.state, res.reason], `broken pref alone records invalid: ${raw}`).toEqual([BODY_SCROLLER_STATE, 'invalid'])
    expect([sess.ops, loc.ops, vpCalls], `broken pref stops before stamps/account/viewport: ${raw}`).toEqual([
      [`get:${SCROLLER_INVITE_KEY}`],
      [`get:${SCROLLER_PREF_KEY}`],
      0,
    ])
    expect(loc.data.get(SCROLLER_PREF_KEY)).toBe(raw)
  }
  {
    const lUnreadable = makeStorage({ [CACHED_USER_KEY]: OWNER_USER }, { getThrowsKeys: [SCROLLER_PREF_KEY] })
    const rUnreadable = await runLoad(makeEnv(makeStorage().storage, lUnreadable.storage))
    expect([rUnreadable.state, rUnreadable.reason], 'failed pref read cannot prove a key exists -> silent').toEqual([BODY_SCROLLER_STATE, null])
  }
  for (const [label, init, faults, expectSavedKey, expectDismissReason] of [
    ['corrupt pref', { [CACHED_USER_KEY]: OWNER_USER, [SCROLLER_PREF_KEY]: '{bad' }, {}, true, 'chooser' as const],
    ['unreadable pref key', { [CACHED_USER_KEY]: OWNER_USER }, { getThrowsKeys: [SCROLLER_PREF_KEY] }, false, null],
  ] as const) {
    const res = await runLoad(
      makeEnv(makeStorage({ [SCROLLER_INVITE_KEY]: validInvite() }).storage, makeStorage({ ...init }, faults).storage),
      async () => ({ state: BODY_SCROLLER_STATE, pendingRaw: null }),
    )
    expect([res.chooserCalls, res.chooserOpts?.savedPref, res.chooserOpts?.hasSavedKey, res.reason], label).toEqual([
      1, null, expectSavedKey, expectDismissReason,
    ])
  }
})

test('launch record lifecycle: pending -> Body, ready/superseded/failed completion, single-prompt restarter, and URL veto alignment', async () => {
  // Pair case 1: record read as pending -> 'pending' at early branch before stamps/account/viewport; memoized decision stays unchanged if another window edits storage
  let vpCalls = 0
  const sPend = makeStorage({ [RESTORED_RELOAD_KEY]: String(NOW - 500) })
  const lPend = makeStorage({ [CACHED_USER_KEY]: OWNER_USER, [SCROLLER_PREF_KEY]: prefJson('att-1', true, true) })
  const rPend = await runLoad(makeEnv(sPend.storage, lPend.storage, { search: '?scroller=page', getViewport: () => (++vpCalls, SHORT_VP) }))
  expect([rPend.state, rPend.reason]).toEqual([BODY_SCROLLER_STATE, 'pending'])
  expect([sPend.ops, lPend.ops, vpCalls], 'pending returns before stamps, account, and viewport').toEqual([
    [`get:${SCROLLER_INVITE_KEY}`],
    [`get:${SCROLLER_PREF_KEY}`],
    0,
  ])
  lPend.data.set(SCROLLER_PREF_KEY, prefJson(null, true, true))
  expect(getScrollerBodyReason(), 'memoized decision kept separate from later sibling writes').toBe('pending')
  lPend.data.set(SCROLLER_PREF_KEY, prefJson('att-1', true, true))
  const rInv = await runLoad(makeEnv(makeStorage({ [SCROLLER_INVITE_KEY]: validInvite() }).storage, lPend.storage), async () => ({ state: BODY_SCROLLER_STATE, pendingRaw: null }))
  expect([rInv.chooserOpts?.savedPref?.hideTopEdge, rInv.chooserOpts?.savedPref?.hideModalBackdrop, rInv.chooserOpts?.hasSavedKey, rInv.reason]).toEqual([
    true, true, true, 'chooser',
  ])

  // markScrollerPrefReady: exact pending raw -> ready, repeat/reset/replacement -> superseded, write fault -> failed
  const pendingRaw = prefJson('att-7', false, true)
  const lReady = makeStorage({ [SCROLLER_PREF_KEY]: pendingRaw })
  expect(markScrollerPrefReady(() => lReady.storage, pendingRaw)).toBe('ready')
  expect(lReady.data.get(SCROLLER_PREF_KEY)).toBe(prefJson(null, false, true))
  expect(markScrollerPrefReady(() => lReady.storage, pendingRaw)).toBe('superseded')
  const lReset = makeStorage()
  expect(markScrollerPrefReady(() => lReset.storage, pendingRaw)).toBe('superseded')
  expect(lReset.data.has(SCROLLER_PREF_KEY)).toBe(false)
  const lReplaced = makeStorage({ [SCROLLER_PREF_KEY]: prefJson('att-other', true, false) })
  expect(markScrollerPrefReady(() => lReplaced.storage, pendingRaw)).toBe('superseded')
  expect(lReplaced.data.get(SCROLLER_PREF_KEY)).toBe(prefJson('att-other', true, false))
  const lFail = makeStorage({ [SCROLLER_PREF_KEY]: pendingRaw }, { setThrowsKeys: [SCROLLER_PREF_KEY] })
  expect(markScrollerPrefReady(() => lFail.storage, pendingRaw)).toBe('failed')
  expect(lFail.data.get(SCROLLER_PREF_KEY)).toBe(pendingRaw)

  // createBodyRestarter: one prompt per throw-after-onFail, one per timeout, and retries carry the same prompt
  const retries: (() => void)[] = []
  let calls = 0
  const runThrow = createBodyRestarter(
    onFail => { calls++; onFail(); throw new Error('blocked') },
    retry => retries.push(retry),
  )
  runThrow()
  expect([calls, retries.length], 'throw after onFail queues exactly one prompt').toEqual([1, 1])
  retries[0]()
  expect([calls, retries.length], 'user retry reuses prompt on second throw').toEqual([2, 2])

  const failCbs: (() => void)[] = []
  const tRetries: (() => void)[] = []
  const runTimeout = createBodyRestarter(onFail => failCbs.push(onFail), retry => tRetries.push(retry))
  runTimeout()
  failCbs[0]()
  expect(tRetries.length, 'first timeout shows one prompt').toBe(1)
  tRetries[0]()
  failCbs[1]()
  expect(tRetries.length, 'second timeout on retry still shows prompt').toBe(2)

  expect([shouldRestartBodyForConfirmedUser(true, null), shouldRestartBodyForConfirmedUser(true, PUBLISHER_UID)]).toEqual([true, false])
  expect([hasScrollerUrlVeto('mind.page', '?shared='), hasScrollerUrlVeto('mind.page', '?user=anonymous&user=x'), hasScrollerUrlVeto('mind.page', '')]).toEqual([true, true, false])
})

test('showBrowserScrollerChooser DOM handlers enforce trusted clicks, pre-fill switches, short-view preservation, visible save/reset errors, and dismissal', async () => {
  type Listener = (e: Record<string, unknown>) => void
  class FakeEl {
    id = ''
    type = ''
    checked = false
    textContent = ''
    style = { cssText: '', display: '' }
    attrs = new Map<string, string>()
    children: FakeEl[] = []
    listeners = new Map<string, Set<Listener>>()
    parent: FakeEl | null = null
    setAttribute(k: string, v: string) { this.attrs.set(k, v) }
    appendChild(c: FakeEl) { c.parent = this; this.children.push(c); return c }
    remove() { if (this.parent) this.parent.children = this.parent.children.filter(x => x !== this); this.parent = null }
    addEventListener(ev: string, fn: Listener) { (this.listeners.get(ev) ?? this.listeners.set(ev, new Set()).get(ev)!).add(fn) }
    removeEventListener(ev: string, fn: Listener) { this.listeners.get(ev)?.delete(fn) }
    dispatch(ev: string, e: Record<string, unknown> = {}) { for (const fn of [...(this.listeners.get(ev) ?? [])]) fn(e) }
    find(pred: (el: FakeEl) => boolean): FakeEl | null {
      if (pred(this)) return this
      for (const c of this.children) { const m = c.find(pred); if (m) return m }
      return null
    }
  }
  const origDoc = (globalThis as Record<string, unknown>).document
  const origWin = (globalThis as Record<string, unknown>).window
  const mount = (opts: Partial<ScrollerChooserOptions>, loc: StorageLike) => {
    const body = new FakeEl()
    const docListeners = new Map<string, Set<Listener>>()
    const winListeners = new Map<string, Set<Listener>>()
    const doc = {
      visibilityState: 'visible',
      body,
      getElementById: (id: string) => body.find(el => el.id === id),
      createElement: () => new FakeEl(),
      addEventListener: (ev: string, fn: Listener) => (docListeners.get(ev) ?? docListeners.set(ev, new Set()).get(ev)!).add(fn),
      removeEventListener: (ev: string, fn: Listener) => docListeners.get(ev)?.delete(fn),
    }
    const win = {
      addEventListener: (ev: string, fn: Listener) => (winListeners.get(ev) ?? winListeners.set(ev, new Set()).get(ev)!).add(fn),
      removeEventListener: (ev: string, fn: Listener) => winListeners.get(ev)?.delete(fn),
    }
    ;(globalThis as Record<string, unknown>).document = doc
    ;(globalThis as Record<string, unknown>).window = win
    const promise = showBrowserScrollerChooser({
      savedPref: null, hasSavedKey: false, getLocalStorage: () => loc, getViewport: () => OK_VP, createAttemptId: () => 'att-dom', timeoutMs: 60_000, ...opts,
    })
    const root = body.find(el => el.id === SCROLLER_CHOOSER_ID)!
    const byChoice = (c: string) => root.find(el => el.attrs.get('data-scroller-choice') === c)
    const byOpt = (o: string) => root.find(el => el.attrs.get('data-scroller-opt') === o)!
    const desc = () => root.find(el => el.textContent.startsWith('Choose before the notebook starts.'))!
    const notice = () => root.find(el => el.attrs.has('data-scroller-notice'))!
    const key = (k: string) => { for (const fn of [...(docListeners.get('keydown') ?? [])]) fn({ key: k, preventDefault() {} }) }
    return { promise, root, desc, byChoice, byOpt, notice, key }
  }
  const baseDesc =
    'Choose before the notebook starts. "Use ... once" applies to this load only. "Remember Page" saves your switches here (browser and Home Screen icons keep separate storage).'
  const pendingSentence =
    "A remembered Page start hasn't been confirmed yet. If new loads keep opening in Body, choose Remember Page again or Reset to Body."

  try {
    // Pre-filled switches, synthetic clicks blocked on Page/Remember/Reset, Escape leaves storage alone
    const loc1 = makeStorage({ [SCROLLER_PREF_KEY]: prefJson(null, true, false) })
    const m1 = mount({ savedPref: parseScrollerPref(prefJson(null, true, false)), hasSavedKey: true }, loc1.storage)
    expect([m1.byOpt('hide-top-edge').checked, m1.byOpt('hide-modal-backdrop').checked, !!m1.byChoice('reset')]).toEqual([true, false, true])
    expect(m1.desc().textContent, 'ready saved choice omits unconfirmed-start sentence').toBe(baseDesc)
    m1.byChoice('page')!.dispatch('click', { isTrusted: false })
    m1.byChoice('remember')!.dispatch('click', { isTrusted: false })
    m1.byChoice('reset')!.dispatch('click', { isTrusted: false })
    expect(loc1.data.get(SCROLLER_PREF_KEY), 'synthetic clicks never save or reset').toBe(prefJson(null, true, false))
    m1.key('Escape')
    expect(await m1.promise).toEqual({ state: BODY_SCROLLER_STATE, pendingRaw: null, reason: 'chooser' })
    expect(loc1.data.get(SCROLLER_PREF_KEY), 'Escape leaves saved pref untouched').toBe(prefJson(null, true, false))

    // Short view refuses Remember and preserves pref; failed save and failed reset report visibly; trusted save & reset succeed
    const locShort = makeStorage({ [SCROLLER_PREF_KEY]: prefJson(null, false, true) })
    const mShort = mount({ hasSavedKey: true, getViewport: () => SHORT_VP }, locShort.storage)
    mShort.byChoice('remember')!.dispatch('click', { isTrusted: true })
    expect([mShort.notice().attrs.get('data-scroller-notice'), mShort.notice().style.display, locShort.data.get(SCROLLER_PREF_KEY)]).toEqual([
      'viewport', 'block', prefJson(null, false, true),
    ])
    mShort.byChoice('body')!.dispatch('click', {})
    expect(await mShort.promise).toEqual({ state: BODY_SCROLLER_STATE, pendingRaw: null, reason: 'chooser' })

    const locFail = makeStorage({ [SCROLLER_PREF_KEY]: prefJson(null, true, false) }, { setThrowsKeys: [SCROLLER_PREF_KEY], removeThrowsKeys: [SCROLLER_PREF_KEY] })
    const mFail = mount({ hasSavedKey: true }, locFail.storage)
    mFail.byChoice('remember')!.dispatch('click', { isTrusted: true })
    expect([mFail.notice().attrs.get('data-scroller-notice'), mFail.notice().style.display]).toEqual(['storage', 'block'])
    mFail.byChoice('reset')!.dispatch('click', { isTrusted: true })
    expect([mFail.notice().attrs.get('data-scroller-notice'), locFail.data.get(SCROLLER_PREF_KEY)]).toEqual(['storage', prefJson(null, true, false)])
    mFail.root.dispatch('click', { target: mFail.root })
    expect(await mFail.promise).toEqual({ state: BODY_SCROLLER_STATE, pendingRaw: null, reason: 'chooser' })

    // No saved pref + Use Body once stays silent (reason: null)
    const locOneOff = makeStorage()
    const mOneOff = mount({ hasSavedKey: false }, locOneOff.storage)
    expect(mOneOff.desc().textContent, 'no saved choice omits unconfirmed-start sentence').toBe(baseDesc)
    mOneOff.byChoice('body')!.dispatch('click', {})
    expect(await mOneOff.promise).toEqual({ state: BODY_SCROLLER_STATE, pendingRaw: null, reason: null })

    const locOk = makeStorage()
    const mSave = mount({ hasSavedKey: false }, locOk.storage)
    expect(mSave.byChoice('reset')).toBeNull()
    mSave.byOpt('hide-top-edge').checked = true
    mSave.byChoice('remember')!.dispatch('click', { isTrusted: true })
    expect(await mSave.promise).toEqual({
      state: { mode: 'page', hideTopEdge: true, hideModalBackdrop: false },
      pendingRaw: prefJson('att-dom', true, false),
      reason: null,
    })
    expect(locOk.data.get(SCROLLER_PREF_KEY)).toBe(prefJson('att-dom', true, false))

    const mPending = mount({ savedPref: parseScrollerPref(prefJson('att-dom', true, false)), hasSavedKey: true }, locOk.storage)
    expect(mPending.desc().textContent, 'pending saved choice explains unconfirmed start').toBe(`${baseDesc} ${pendingSentence}`)
    mPending.byChoice('body')!.dispatch('click', {})
    expect(await mPending.promise).toEqual({ state: BODY_SCROLLER_STATE, pendingRaw: null, reason: 'chooser' })

    const mReset = mount({ hasSavedKey: true }, locOk.storage)
    expect(mReset.desc().textContent, 'unparsed saved key omits unconfirmed-start sentence').toBe(baseDesc)
    mReset.byChoice('reset')!.dispatch('click', { isTrusted: true })
    expect(await mReset.promise).toEqual({ state: BODY_SCROLLER_STATE, pendingRaw: null, reason: null })
    expect(locOk.data.has(SCROLLER_PREF_KEY)).toBe(false)
  } finally {
    ;(globalThis as Record<string, unknown>).document = origDoc
    ;(globalThis as Record<string, unknown>).window = origWin
  }
})

test('copied storage, memoized promise identity, Page attribute order, and rollback clearing pendingRaw', async () => {
  const { storage: orig, data } = makeStorage()
  expect(writeScrollerInvite(() => orig, { now: NOW - 1_000, pathname: '/' }).ok).toBe(true)
  const cloneA = makeStorage(Object.fromEntries(data))
  const cloneB = makeStorage(Object.fromEntries(data))
  const loc = makeStorage({ [CACHED_USER_KEY]: OWNER_USER })
  expect((await runLoad(makeEnv(cloneA.storage, loc.storage))).state.mode).toBe('page')
  expect((await runLoad(makeEnv(cloneB.storage, loc.storage), async () => ({ state: BODY_SCROLLER_STATE, pendingRaw: null }))).state).toEqual(BODY_SCROLLER_STATE)
  expect((await runLoad(makeEnv(cloneA.storage, loc.storage))).state).toEqual(BODY_SCROLLER_STATE)

  // Memoized promise identity + data-scroller set LAST
  _resetScrollerTrialForTests()
  const { attrs, el } = makeAttrs()
  const order: string[] = []
  let resolveChoice!: (o: ScrollerOutcome) => void
  const deps = {
    env: makeEnv(makeStorage({ [SCROLLER_INVITE_KEY]: validInvite() }).storage, loc.storage),
    showChooser: () => new Promise<ScrollerOutcome>(r => (resolveChoice = r)),
    applyAttributes: (s: ScrollerTrialState) => applyScrollerAttributes({ setAttribute: (k, v) => (order.push(k), el.setAttribute(k, v)), removeAttribute: k => el.removeAttribute(k) }, s),
  }
  const p1 = resolveScrollerTrialOnce(deps)
  expect(resolveScrollerTrialOnce(deps)).toBe(p1)
  resolveChoice({ state: { mode: 'page', hideTopEdge: true, hideModalBackdrop: true }, pendingRaw: prefJson('att-m', true, true) })
  expect(await p1).toEqual({ mode: 'page', hideTopEdge: true, hideModalBackdrop: true })
  expect([getScrollerTrialState().mode, getScrollerPendingRaw(), order, attrs.get(SCROLLER_MODE_ATTR)]).toEqual([
    'page', prefJson('att-m', true, true), [SCROLLER_HIDE_EDGE_ATTR, SCROLLER_HIDE_BACKDROP_ATTR, SCROLLER_MODE_ATTR], 'page',
  ])

  // Option-attribute throw rolls back attrs, clears pendingRaw, and records 'apply' when a saved choice exists (silent for one-off)
  _resetScrollerTrialForTests()
  const pAttrs = makeAttrs()
  const attrFail = await resolveScrollerTrialOnce({
    env: makeEnv(makeStorage().storage, makeStorage({ [CACHED_USER_KEY]: OWNER_USER, [SCROLLER_PREF_KEY]: prefJson(null, true, true) }).storage),
    applyAttributes: s =>
      applyScrollerAttributes(
        {
          setAttribute: (k, v) => { if (k === SCROLLER_HIDE_BACKDROP_ATTR) throw new Error('attr fail'); pAttrs.el.setAttribute(k, v) },
          removeAttribute: k => pAttrs.el.removeAttribute(k),
        },
        s,
      ),
  })
  expect([attrFail, getScrollerPendingRaw(), getScrollerBodyReason(), Object.fromEntries(pAttrs.attrs)]).toEqual([
    BODY_SCROLLER_STATE, null, 'apply', {},
  ])

  _resetScrollerTrialForTests()
  const oneOffAttrs = makeAttrs()
  const oneOffAttrFail = await resolveScrollerTrialOnce({
    env: makeEnv(makeStorage({ [SCROLLER_INVITE_KEY]: validInvite() }).storage, makeStorage({ [CACHED_USER_KEY]: OWNER_USER }).storage),
    showChooser: async () => ({ state: { mode: 'page', hideTopEdge: true, hideModalBackdrop: true }, pendingRaw: null }),
    applyAttributes: s =>
      applyScrollerAttributes(
        {
          setAttribute: (k, v) => { if (k === SCROLLER_HIDE_BACKDROP_ATTR) throw new Error('attr fail'); oneOffAttrs.el.setAttribute(k, v) },
          removeAttribute: k => oneOffAttrs.el.removeAttribute(k),
        },
        s,
      ),
  })
  expect([oneOffAttrFail, getScrollerBodyReason(), Object.fromEntries(oneOffAttrs.attrs)]).toEqual([BODY_SCROLLER_STATE, null, {}])

  // Closed diagnostic line table: one fixed plain-text line per reason, null otherwise
  expect(SCROLLER_BODY_REASONS).toEqual(['pending', 'invalid', 'veto', 'stamp', 'account', 'chooser', 'short', 'changed', 'storage', 'apply'])
  for (const reason of SCROLLER_BODY_REASONS) {
    const line = scrollerBodyDiagnosticLine(reason)
    expect(line).toBe(`scroller body ${reason}`)
    expect(sanitizeText(line!)).toBe(line)
  }
  expect(scrollerBodyDiagnosticLine(null)).toBeNull()
  expect(scrollerBodyDiagnosticLine(undefined)).toBeNull()
  expect(scrollerBodyDiagnosticLine('other' as ScrollerBodyReason)).toBeNull()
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
