import { expect, test } from '@playwright/test'
import {
  EMULATOR_FIRESTORE_ORIGIN,
  PROD_FIRESTORE_ORIGIN,
  PROD_IDENTITY_TOOLKIT_ORIGIN,
  matchAuthRefusalTarget,
  maybePassThroughAuthRefusal,
  parseFetchTarget,
  resolveFetchMethod,
  shouldPassThroughFetchError,
} from '../../src/fetch_policy.js'
import {
  WAKE_TRIAL_MAX_HIDE_MS,
  WAKE_TRIAL_MESSAGES,
  WAKE_TRIAL_MIN_HIDE_MS,
  WAKE_TRIAL_WINDOW_MS,
  classifyListenRequest,
  createWakeTrial,
  formatWakeTrialStatus,
  isWakeTrialLoadEligible,
  parseWakeTrialCommand,
  type WakeTrial,
  type WakeTrialLoadFacts,
  type WakeTrialResponseLike,
} from '../../src/wake_trial.js'

const PROD_DB = 'projects/olcanswiki/databases/(default)'
const EMU_DB = 'projects/olcanswiki-e2e10/databases/(default)'
const OTHER_EMU_DB = 'projects/olcanswiki-e2e9/databases/(default)'
const BASE_PROD = 'https://olcan.com/'
const BASE_EMU = 'http://localhost:3110/'

const enc = (s: string) => encodeURIComponent(s)

const listenUrl = (
  qs: string,
  opts: { origin?: string; path?: string; db?: string | null; usingEmulators?: boolean } = {}
) => {
  const origin = opts.origin ?? (opts.usingEmulators ? EMULATOR_FIRESTORE_ORIGIN : PROD_FIRESTORE_ORIGIN)
  const path = opts.path ?? '/google.firestore.v1.Firestore/Listen/channel'
  const db = opts.db === undefined ? (opts.usingEmulators ? EMU_DB : PROD_DB) : opts.db
  const prefix = db === null ? '' : `database=${enc(db)}&`
  return `${origin}${path}?VER=8&${prefix}${qs}`
}

const writeUrl = (qs: string, usingEmulators = false) =>
  listenUrl(qs, { path: '/google.firestore.v1.Firestore/Write/channel', usingEmulators })

const listenGet = (sid: string, aid: string, usingEmulators = false, extra = '') =>
  listenUrl(`RID=rpc&SID=${enc(sid)}&AID=${aid}&CI=0&TYPE=xmlhttp${extra ? `&${extra}` : ''}`, { usingEmulators })

const listenPost = (sid: string, aid: string, rid = '12345', usingEmulators = false, extra = '') =>
  listenUrl(`RID=${rid}&SID=${enc(sid)}&AID=${aid}${extra ? `&${extra}` : ''}`, { usingEmulators })

const listenHandshake = (rid = '10001', usingEmulators = false) =>
  listenUrl(`RID=${rid}&CVER=22`, { usingEmulators })

const listenTerminate = (sid: string, rid = '10002', typeVal = 'terminate', usingEmulators = false) =>
  listenUrl(`RID=${rid}&SID=${enc(sid)}&TYPE=${typeVal}`, { usingEmulators })

type Deferred<T> = {
  promise: Promise<T>
  resolve: (v: T) => void
  reject: (err?: unknown) => void
}

function deferred<T = void>(): Deferred<T> {
  let resolve!: (v: T) => void
  let reject!: (err?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const flushMicrotasks = async () => {
  await Promise.resolve()
  await Promise.resolve()
  await Promise.resolve()
}

// Replicates index.svelte's window.fetch error wrapper with an optional wakeTrial instance
// so unit checks can compare OFF against today's wrapper and test deferred/racing responses.
function makeWrappedFetch(opts: {
  baseHref: string
  usingEmulators: boolean
  wakeTrial?: WakeTrial | null
  transport: (input: unknown, init?: RequestInit) => Promise<Response>
}) {
  return async (input: unknown, init?: RequestInit): Promise<Response> => {
    const target = parseFetchTarget(input, opts.baseHref)
    const method = resolveFetchMethod(input, init)
    const authEndpoint = matchAuthRefusalTarget(target, method, opts.usingEmulators)
    const authReqBody = authEndpoint === 'token' && typeof init?.body === 'string' ? init.body : null
    const trialReq = opts.wakeTrial?.onFetchStart(target, method, opts.usingEmulators) ?? null
    const resp = await opts.transport(input, init)
    if (!resp.ok) {
      if (shouldPassThroughFetchError(target, method, resp.status, opts.usingEmulators)) return resp
      if (trialReq?.onResponse(resp) === true) return resp
      if (authEndpoint && resp.status === 400) {
        const authResp = await maybePassThroughAuthRefusal(resp, authEndpoint, authReqBody, () => 'tok-live')
        if (authResp) return authResp
        throw Object.assign(new Error(`fetch failed: ${resp.status} (${resp.statusText})`), { resp, body: '' })
      }
      let body = '(no body)'
      try {
        body = await resp.text()
      } catch {}
      throw Object.assign(new Error(`fetch failed: ${resp.status} (${resp.statusText}); ${body}`), { resp, body })
    }
    return resp
  }
}

function makeFakeResponse(opts: {
  status: number
  body?: string
  statusText?: string
  redirected?: boolean
  url?: string
}): Response {
  const resp = new Response(opts.body ?? 'Unknown SID', {
    status: opts.status,
    statusText: opts.statusText ?? (opts.status === 400 ? 'Bad Request' : 'Error'),
  })
  if (opts.redirected !== undefined) {
    Object.defineProperty(resp, 'redirected', { value: opts.redirected, configurable: true })
  }
  if (opts.url !== undefined) {
    Object.defineProperty(resp, 'url', { value: opts.url, configurable: true })
  }
  return resp
}

function makeHarness(overrides: {
  usingEmulators?: boolean
  appDatabase?: string | null
  initialHidden?: boolean
  startMs?: number
  eligible?: boolean
  visible?: boolean
  online?: boolean
} = {}) {
  const usingEmulators = overrides.usingEmulators ?? false
  const appDatabase = overrides.appDatabase === undefined ? (usingEmulators ? EMU_DB : PROD_DB) : overrides.appDatabase
  let nowMs = overrides.startMs ?? 1_798_200_000_000
  let eligible = overrides.eligible ?? true
  let visible = overrides.visible ?? !(overrides.initialHidden ?? false)
  let online = overrides.online ?? true
  const wakeTrial = createWakeTrial({
    now: () => nowMs,
    usingEmulators,
    appDatabase,
    initialHidden: overrides.initialHidden ?? false,
    isEligibleContext: () => eligible,
    isVisible: () => visible,
    isOnline: () => online,
  })
  const baseHref = usingEmulators ? BASE_EMU : BASE_PROD
  return {
    wakeTrial,
    usingEmulators,
    baseHref,
    getNow: () => nowMs,
    setNow: (ms: number) => {
      nowMs = ms
    },
    advance: (ms: number) => {
      nowMs += ms
    },
    setEligible: (v: boolean) => {
      eligible = v
    },
    setVisible: (v: boolean) => {
      visible = v
    },
    setOnline: (v: boolean) => {
      online = v
    },
    observe: (url: string, method = 'GET') =>
      wakeTrial.onFetchStart(parseFetchTarget(url, baseHref), method, usingEmulators),
    hide: () => {
      visible = false
      wakeTrial.onHidden()
    },
    wake: (extra: Partial<{
      wakeTime: number
      hiddenMs: number
      online: boolean
      visible: boolean
      nudge: 'none' | 'read' | 'nudge'
      dueProbe: boolean
      recovering: boolean
      stopped: boolean
      read: Promise<unknown> | undefined
    }> = {}) => {
      visible = extra.visible ?? true
      const readDef = deferred<void>()
      const armed = wakeTrial.onVisibleReturn({
        wakeTime: extra.wakeTime ?? nowMs,
        hiddenMs: extra.hiddenMs ?? 180_000,
        online: extra.online ?? online,
        visible: extra.visible ?? visible,
        nudge: extra.nudge ?? 'nudge',
        dueProbe: extra.dueProbe ?? false,
        recovering: extra.recovering ?? false,
        stopped: extra.stopped ?? false,
        read: 'read' in extra ? extra.read : readDef.promise,
      })
      return { armed, readDef }
    },
  }
}

test('load-eligibility predicate accepts exact iPhone top-level non-fixed non-shared allowed roots only', () => {
  const ok: WakeTrialLoadFacts = {
    platform: 'iPhone',
    isTopLevel: true,
    fixed: false,
    sharedOrigin: false,
    href: 'https://olcan.com/',
  }
  const cases: [string, Partial<WakeTrialLoadFacts>, boolean][] = [
    ['prod root', {}, true],
    ['prod root with fragment', { href: 'https://olcan.com/#inbox' }, true],
    ['prod root with empty fragment', { href: 'https://olcan.com/#' }, true],
    ['first e2e lane root (localhost)', { href: 'http://localhost:3100/' }, true],
    ['lifecycle e2e lane root (127.0.0.1)', { href: 'http://127.0.0.1:3110/' }, true],
    ['e2e lane root with fragment', { href: 'http://127.0.0.1:3110/#tag' }, true],
    ['last e2e lane root', { href: 'http://localhost:3112/' }, true],
    ['bare query', { href: 'https://olcan.com/?' }, false],
    ['bare query with fragment', { href: 'https://olcan.com/?#tag' }, false],
    ['e2e lane bare query', { href: 'http://localhost:3110/?' }, false],
    ['sign-in query', { href: 'https://olcan.com/?signin=redirect' }, false],
    ['layout query', { href: 'https://olcan.com/?scroller=body' }, false],
    ['shared query', { href: 'https://olcan.com/?shared=abc' }, false],
    ['scoped path /0/', { href: 'https://olcan.com/0/' }, false],
    ['scoped path /t/', { href: 'https://olcan.com/t/' }, false],
    ['scoped path /0t/', { href: 'https://olcan.com/0t/' }, false],
    ['scoped path /2f/', { href: 'https://olcan.com/2f/' }, false],
    ['arbitrary subpath', { href: 'https://olcan.com/other' }, false],
    ['e2e lane scoped path /0/', { href: 'http://localhost:3110/0/' }, false],
    ['wrong host mind.page', { href: 'https://mind.page/' }, false],
    ['wrong host mindbox.io', { href: 'https://mindbox.io/' }, false],
    ['wrong host shared.mind.page', { href: 'https://shared.mind.page/' }, false],
    ['wrong host shared.localhost', { href: 'http://shared.localhost:3110/' }, false],
    ['wrong scheme http prod', { href: 'http://olcan.com/' }, false],
    ['explicit default port prod', { href: 'https://olcan.com:443/' }, false],
    ['URL with credentials', { href: 'https://user:pass@olcan.com/' }, false],
    ['empty URL', { href: '' }, false],
    ['wrong lane port below range', { href: 'http://localhost:3099/' }, false],
    ['wrong lane port above range', { href: 'http://localhost:3113/' }, false],
    ['dev server port', { href: 'http://localhost:5173/' }, false],
    ['leading-zero lane port', { href: 'http://localhost:03100/' }, false],
    ['https lane root', { href: 'https://localhost:3100/' }, false],
    ['iframe (not top level)', { isTopLevel: false }, false],
    ['fixed shared page mode', { fixed: true }, false],
    ['isolated shared origin', { sharedOrigin: true }, false],
    ['non-iPhone platform iPad', { platform: 'iPad' }, false],
    ['non-iPhone platform iPod', { platform: 'iPod' }, false],
    ['non-iPhone platform iPad Simulator', { platform: 'iPad Simulator' }, false],
    ['non-iPhone platform iPhone Simulator', { platform: 'iPhone Simulator' }, false],
    ['non-iPhone platform iPod Simulator', { platform: 'iPod Simulator' }, false],
    ['non-iPhone platform MacIntel', { platform: 'MacIntel' }, false],
    ['non-iPhone platform Win32', { platform: 'Win32' }, false],
    ['non-iPhone platform Linux x86_64', { platform: 'Linux x86_64' }, false],
    ['non-iPhone platform Linux armv8l', { platform: 'Linux armv8l' }, false],
    ['non-iPhone platform Android', { platform: 'Android' }, false],
    ['empty platform', { platform: '' }, false],
    ['undefined platform', { platform: undefined }, false],
  ]
  for (const [label, override, expected] of cases) {
    expect(isWakeTrialLoadEligible({ ...ok, ...override }), label).toBe(expected)
  }
})

test('command parsing, owner context, status formatting, and departure clearing', () => {
  expect(parseWakeTrialCommand('/_wake_trial on')).toBe('on')
  expect(parseWakeTrialCommand('  /_wake_trial   on  ')).toBe('on')
  expect(parseWakeTrialCommand('/_wake_trial off')).toBe('off')
  expect(parseWakeTrialCommand('/_wake_trial status')).toBe('status')
  expect(parseWakeTrialCommand('/_wake_trial')).toBe('status')
  expect(parseWakeTrialCommand('/_wake_trial   ')).toBe('status')
  expect(parseWakeTrialCommand('/_wake_trial ON')).toBe('invalid')
  expect(parseWakeTrialCommand('/_wake_trial on extra')).toBe('invalid')
  expect(parseWakeTrialCommand('/_wake_trial 1')).toBe('invalid')
  expect(parseWakeTrialCommand('/_wake_trial2')).toBeNull()
  expect(parseWakeTrialCommand('/_wake_trial_extra on')).toBeNull()
  expect(parseWakeTrialCommand('/_push on')).toBeNull()
  expect(parseWakeTrialCommand('hello')).toBeNull()
  expect(WAKE_TRIAL_MESSAGES).toEqual({
    invalidSyntax: 'Use /_wake_trial on, /_wake_trial off or /_wake_trial status.',
    requiresApp: 'Wake trial requires your signed-in notebook opened at the main address on an iPhone.',
  })

  // Controller starts off; requires eligible context; standalone=false and peers present stay eligible
  const h = makeHarness({ eligible: false })
  expect(h.wakeTrial.isEnabled()).toBe(false)
  expect(h.wakeTrial.getLastResult()).toBeNull()
  expect(h.wakeTrial.setEnabled(true)).toEqual({ ok: false, enabled: false, status: WAKE_TRIAL_MESSAGES.requiresApp })
  expect(h.wakeTrial.status()).toEqual({ ok: false, enabled: false, status: WAKE_TRIAL_MESSAGES.requiresApp })

  h.setEligible(true)
  expect(h.wakeTrial.status()).toEqual({
    ok: true,
    enabled: false,
    status: 'Wake trial: off in this window until reload. Last armed wake: none.',
  })
  const onRes = h.wakeTrial.setEnabled(true)
  expect(onRes).toEqual({
    ok: true,
    enabled: true,
    status: 'Wake trial: on. Last armed wake: none.',
  })
  expect(h.wakeTrial.isEnabled()).toBe(true)

  // Armed wake updates local result; off keeps lastResult readable in this document; clear() wipes it
  const sid = 'secret-session-id-999'
  h.observe(listenGet(sid, '1'))
  h.hide()
  h.advance(180_000)
  const wakeAt = h.getNow()
  const { armed } = h.wake()
  expect(armed).toBe(true)
  expect(h.wakeTrial.getLastResult()).toEqual({ wakeTime: wakeAt, used: false, elapsedMs: null })
  const handle = h.observe(listenGet(sid, '2'))
  expect(handle).not.toBeNull()
  h.advance(137)
  expect(handle!.onResponse({ status: 400, redirected: false })).toBe(true)
  expect(h.wakeTrial.getLastResult()).toEqual({ wakeTime: wakeAt, used: true, elapsedMs: 137 })
  expect(Object.keys(h.wakeTrial.getLastResult()!).sort()).toEqual(['elapsedMs', 'used', 'wakeTime'])

  const statusText = h.wakeTrial.status().status
  expect(statusText).toBe(formatWakeTrialStatus(true, { wakeTime: wakeAt, used: true, elapsedMs: 137 }))
  expect(statusText).toContain(String(wakeAt))
  expect(statusText).toContain('pass used in 137 ms')
  expect(statusText).not.toContain(sid)
  expect(statusText).not.toContain('http')
  expect(statusText).not.toContain('olcanswiki')

  // Off keeps lastResult while disabling switch
  const offRes = h.wakeTrial.setEnabled(false)
  expect(offRes.ok).toBe(true)
  expect(offRes.enabled).toBe(false)
  expect(offRes.status).toContain('Wake trial: off in this window until reload.')
  expect(offRes.status).toContain('pass used in 137 ms')
  expect(h.wakeTrial.getLastResult()).toEqual({ wakeTime: wakeAt, used: true, elapsedMs: 137 })

  // Page or account departure clears switch, active pass, last result, and SID state
  h.wakeTrial.setEnabled(true)
  h.wakeTrial.clear()
  expect(h.wakeTrial.isEnabled()).toBe(false)
  expect(h.wakeTrial.getLastResult()).toBeNull()
  expect(h.wakeTrial.status().status).toBe('Wake trial: off in this window until reload. Last armed wake: none.')
})

test('Listen SID tracking, actual-hide snapshot, invalidation while hidden, emulator lane DB, and malformed skips', () => {
  // Exact classifier checks across prod & emulator lane DBs and malformed parameters
  expect(classifyListenRequest(new URL(listenGet('s1', '0')), 'GET', false, PROD_DB)).toEqual({
    kind: 'backchannel',
    sid: 's1',
    laterAid: false,
  })
  expect(classifyListenRequest(new URL(listenGet('s1', '7')), 'GET', false, PROD_DB)).toEqual({
    kind: 'backchannel',
    sid: 's1',
    laterAid: true,
  })
  expect(classifyListenRequest(new URL(listenGet('s1', '3', true)), 'GET', true, EMU_DB)).toEqual({
    kind: 'backchannel',
    sid: 's1',
    laterAid: true,
  })
  expect(classifyListenRequest(new URL(listenPost('s1', '2')), 'POST', false, PROD_DB)).toEqual({
    kind: 'forward',
    sid: 's1',
  })
  expect(classifyListenRequest(new URL(listenHandshake()), 'POST', false, PROD_DB)).toEqual({ kind: 'handshake' })
  expect(classifyListenRequest(new URL(listenTerminate('s1')), 'POST', false, PROD_DB)).toEqual({
    kind: 'terminate',
    sid: 's1',
  })
  expect(classifyListenRequest(new URL(listenTerminate('s1', 'rpc', 'TERMINATE')), 'GET', false, PROD_DB)).toEqual({
    kind: 'terminate',
    sid: 's1',
  })

  // Malformed / wrong-origin / wrong-DB / Write / credentials / duplicate params all classify as null (skipped)
  const rejected: [string, string, boolean, string | null][] = [
    [writeUrl('RID=rpc&SID=s1&AID=1&TYPE=xmlhttp'), 'GET', false, PROD_DB],
    [listenGet('s1', '1', true), 'GET', false, PROD_DB],
    [listenGet('s1', '1', false), 'GET', true, EMU_DB],
    [listenUrl('RID=rpc&SID=s1&AID=1', { usingEmulators: true, db: OTHER_EMU_DB }), 'GET', true, EMU_DB],
    [listenUrl('RID=rpc&SID=s1&AID=1', { db: null }), 'GET', false, PROD_DB],
    [listenUrl(`RID=rpc&SID=s1&AID=1&database=${enc(PROD_DB)}`), 'GET', false, PROD_DB],
    [listenUrl('RID=rpc&SID=s1&AID=1', { path: '/google.firestore.v1.Firestore/Listen/channel/' }), 'GET', false, PROD_DB],
    [listenUrl('RID=rpc&SID=s1&AID=1', { origin: 'https://user:pass@firestore.googleapis.com' }), 'GET', false, PROD_DB],
    [listenUrl('RID=rpc&SID=s1&AID=1', { origin: 'http://firestore.googleapis.com' }), 'GET', false, PROD_DB],
    [listenUrl('RID=rpc&SID=s1&AID=1', { origin: 'http://localhost:8080' }), 'GET', true, EMU_DB],
    [listenGet('s1', '01'), 'GET', false, PROD_DB],
    [listenGet('s1', '00'), 'GET', false, PROD_DB],
    [listenGet('s1', '-1'), 'GET', false, PROD_DB],
    [listenGet('s1', '%2B1'), 'GET', false, PROD_DB],
    [listenGet('s1', '1.5'), 'GET', false, PROD_DB],
    [listenGet('s1', '1a'), 'GET', false, PROD_DB],
    [listenUrl('RID=rpc&SID=s1&AID=1&AID=2'), 'GET', false, PROD_DB],
    [listenUrl('RID=rpc&SID=s1'), 'GET', false, PROD_DB],
    [listenUrl('RID=rpc&SID=&AID=1'), 'GET', false, PROD_DB],
    [listenUrl('RID=rpc&SID=%20%20&AID=1'), 'GET', false, PROD_DB],
    [listenUrl('RID=rpc&SID=s1&SID=s2&AID=1'), 'GET', false, PROD_DB],
    [listenUrl('RID=12345&SID=s1&AID=1'), 'GET', false, PROD_DB],
    [listenUrl('RID=rpc&RID=rpc&SID=s1&AID=1'), 'GET', false, PROD_DB],
    [listenUrl('RID=rpc&SID=s1&AID=1'), 'PUT', false, PROD_DB],
    [listenUrl('RID=rpc&SID=s1&AID=1'), 'POST', false, PROD_DB],
    [listenUrl('RID=12345&AID=0'), 'POST', false, PROD_DB],
    [listenUrl('RID=12345&TYPE=terminate'), 'POST', false, PROD_DB],
    [listenGet('s1', '1'), 'GET', false, null],
  ]
  for (const [u, m, emu, db] of rejected) {
    expect(classifyListenRequest(new URL(u), m, emu, db), `${m} ${u}`).toBeNull()
  }

  // Unknowns do NOT overwrite or invalidate a valid tracked SID; invalidations WHILE HIDDEN do!
  for (const kind of ['handshake', 'different-sid', 'terminate'] as const) {
    const h = makeHarness({ usingEmulators: true })
    h.wakeTrial.setEnabled(true)
    h.observe(listenGet('sid-live', '1', true))
    // Malformed and Write requests leave sid-live intact
    h.observe(writeUrl('RID=rpc&SID=sid-write&AID=1', true))
    h.observe(listenUrl('RID=rpc&SID=sid-other&AID=1', { usingEmulators: true, db: OTHER_EMU_DB }))
    h.hide()
    if (kind === 'handshake') h.observe(listenHandshake('5001', true), 'POST')
    if (kind === 'different-sid') h.observe(listenGet('sid-new', '0', true))
    if (kind === 'terminate') h.observe(listenTerminate('sid-live', '5002', 'terminate', true), 'POST')
    // Duplicate hidden event while already hidden must NOT re-snapshot the new SID
    h.wakeTrial.onHidden()
    h.advance(180_000)
    const { armed } = h.wake()
    expect(armed, `invalidated while hidden by ${kind}`).toBe(false)
  }

  // Page loaded already hidden has no preHideSid until visible -> actual hide
  const loadedHidden = makeHarness({ initialHidden: true })
  loadedHidden.wakeTrial.setEnabled(true)
  loadedHidden.observe(listenGet('sid-early', '1'))
  loadedHidden.wakeTrial.onHidden()
  loadedHidden.advance(180_000)
  expect(loadedHidden.wake().armed, 'no preHideSid when page loaded hidden').toBe(false)

  // Non-arming visible return consumes preHideSid so a later duplicate visible event cannot arm
  const dupVis = makeHarness()
  dupVis.wakeTrial.setEnabled(true)
  dupVis.observe(listenGet('sid-a', '1'))
  dupVis.hide()
  dupVis.advance(5_000)
  expect(dupVis.wake({ hiddenMs: 5_000 }).armed, 'short hide does not arm').toBe(false)
  dupVis.advance(60_000)
  expect(dupVis.wake({ hiddenMs: 60_000 }).armed, 'duplicate visible without new hide does not arm').toBe(false)

  // Independent of wake_trace's 6-line cap and 2027-01-01 removal date
  const postTrace = makeHarness({ startMs: Date.parse('2027-06-01T00:00:00Z') })
  postTrace.wakeTrial.setEnabled(true)
  for (let i = 1; i <= 8; i++) {
    const sid = `sid-${i}`
    postTrace.observe(listenGet(sid, '1'))
    postTrace.hide()
    postTrace.advance(60_000)
    const { armed } = postTrace.wake({ hiddenMs: 60_000 })
    expect(armed, `wake #${i} after 2027-01-01 still arms`).toBe(true)
    const req = postTrace.observe(listenGet(sid, '2'))
    expect(req!.onResponse({ status: 400, redirected: false }), `wake #${i} passes once`).toBe(true)
  }
})

test('arming boundaries and 5 s window without timers (fake clock)', () => {
  const realSetTimeout = globalThis.setTimeout
  let timersCreated = 0
  globalThis.setTimeout = ((...args: Parameters<typeof setTimeout>) => {
    timersCreated++
    return realSetTimeout(...args)
  }) as typeof setTimeout
  try {
    const tryArm = (override: Parameters<ReturnType<typeof makeHarness>['wake']>[0] & {
      enabled?: boolean
      eligible?: boolean
      seedSid?: boolean
    }) => {
      const h = makeHarness({ eligible: override.eligible ?? true })
      if (override.enabled !== false) h.wakeTrial.setEnabled(true)
      if (override.seedSid !== false) h.observe(listenGet('sid-b', '1'))
      h.hide()
      h.advance(override.hiddenMs ?? 180_000)
      return h.wake(override).armed
    }

    // Hide duration bounds: [20 s, 30 min)
    expect(tryArm({ hiddenMs: WAKE_TRIAL_MIN_HIDE_MS - 1 }), '19_999 ms rejected').toBe(false)
    expect(tryArm({ hiddenMs: WAKE_TRIAL_MIN_HIDE_MS }), '20_000 ms arms').toBe(true)
    expect(tryArm({ hiddenMs: WAKE_TRIAL_MAX_HIDE_MS - 1 }), '29m 59.999s arms').toBe(true)
    expect(tryArm({ hiddenMs: WAKE_TRIAL_MAX_HIDE_MS }), '30m exact rejected').toBe(false)
    expect(tryArm({ hiddenMs: Number.NaN }), 'NaN hiddenMs rejected').toBe(false)

    // Required wake facts: nudge==='nudge', no due probe (even after short hide!), online, visible, fresh read, no recovery/stop
    expect(tryArm({ nudge: 'none' }), 'nudge=none rejected').toBe(false)
    expect(tryArm({ nudge: 'read' }), 'nudge=read (cooldown) rejected').toBe(false)
    expect(tryArm({ hiddenMs: 60_000, dueProbe: true }), 'due probe surviving short interruption rejected').toBe(false)
    expect(tryArm({ online: false }), 'offline rejected').toBe(false)
    expect(tryArm({ visible: false }), 'hidden rejected').toBe(false)
    expect(tryArm({ recovering: true }), 'recovering rejected').toBe(false)
    expect(tryArm({ stopped: true }), 'stopped rejected').toBe(false)
    expect(tryArm({ read: undefined }), 'missing wake read rejected').toBe(false)
    expect(tryArm({ seedSid: false }), 'missing preHideSid rejected').toBe(false)
    expect(tryArm({ enabled: false }), 'switch off rejected').toBe(false)
    expect(tryArm({ eligible: false }), 'ineligible context rejected').toBe(false)

    // 5 s window: passes immediately (does not wait for 3 s slow callback) and up to 4_999 ms
    const hOk = makeHarness()
    hOk.wakeTrial.setEnabled(true)
    hOk.observe(listenGet('sid-win', '1'))
    hOk.hide()
    hOk.advance(60_000)
    expect(hOk.wake({ hiddenMs: 60_000 }).armed).toBe(true)
    const immediate = hOk.observe(listenGet('sid-win', '2'))
    hOk.advance(WAKE_TRIAL_WINDOW_MS - 1)
    expect(immediate!.onResponse({ status: 400, redirected: false }), '4_999 ms passes').toBe(true)
    expect(hOk.wakeTrial.getLastResult()?.elapsedMs).toBe(4_999)

    // Expired at response arrival (started at 4_999 ms, answered at 5_000 ms -> rejected)
    const hExpResp = makeHarness()
    hExpResp.wakeTrial.setEnabled(true)
    hExpResp.observe(listenGet('sid-win', '1'))
    hExpResp.hide()
    hExpResp.advance(60_000)
    expect(hExpResp.wake({ hiddenMs: 60_000 }).armed).toBe(true)
    hExpResp.advance(WAKE_TRIAL_WINDOW_MS - 1)
    const bound = hExpResp.observe(listenGet('sid-win', '2'))
    expect(bound).not.toBeNull()
    hExpResp.advance(1)
    expect(bound!.onResponse({ status: 400, redirected: false }), '5_000 ms at response expires').toBe(false)
    expect(hExpResp.wakeTrial.getLastResult()?.used).toBe(false)

    // Expired at request start (started at 5_000 ms or 5_001 ms -> not bound)
    for (const delay of [WAKE_TRIAL_WINDOW_MS, WAKE_TRIAL_WINDOW_MS + 1]) {
      const hExpReq = makeHarness()
      hExpReq.wakeTrial.setEnabled(true)
      hExpReq.observe(listenGet('sid-win', '1'))
      hExpReq.hide()
      hExpReq.advance(60_000)
      expect(hExpReq.wake({ hiddenMs: 60_000 }).armed).toBe(true)
      hExpReq.advance(delay)
      expect(hExpReq.observe(listenGet('sid-win', '2')), `${delay} ms at start rejected`).toBeNull()
    }

    // Backward clock jump fails closed
    const hBack = makeHarness()
    hBack.wakeTrial.setEnabled(true)
    hBack.observe(listenGet('sid-win', '1'))
    hBack.hide()
    hBack.advance(60_000)
    expect(hBack.wake({ hiddenMs: 60_000 }).armed).toBe(true)
    const reqBack = hBack.observe(listenGet('sid-win', '2'))
    hBack.advance(-10)
    expect(reqBack!.onResponse({ status: 400, redirected: false }), 'negative elapsed fails closed').toBe(false)

    expect(timersCreated, 'wake trial adds zero timers').toBe(0)
  } finally {
    globalThis.setTimeout = realSetTimeout
  }
})

test('request binding, racing overlapping responses, stale requests, redirects, pre-await URL, and single pass', async () => {
  const h = makeHarness()
  h.wakeTrial.setEnabled(true)
  const pending: Deferred<Response>[] = []
  const wrapped = makeWrappedFetch({
    baseHref: h.baseHref,
    usingEmulators: false,
    wakeTrial: h.wakeTrial,
    transport: () => {
      const d = deferred<Response>()
      pending.push(d)
      return d.promise
    },
  })

  // Seed pre-hide SID
  h.observe(listenGet('sid-1', '1'))
  h.hide()
  // Stale request begun WHILE HIDDEN (before attempt arms)
  const stalePromise = wrapped(listenGet('sid-1', '2'))
  const staleDef = pending.shift()!

  // Arm Attempt 1
  h.advance(60_000)
  expect(h.wake({ hiddenMs: 60_000 }).armed).toBe(true)

  // Stale request answers 400 after arm -> MUST THROW and MUST NOT spend Attempt 1's pass
  staleDef.resolve(makeFakeResponse({ status: 400, body: 'stale-400' }))
  await expect(stalePromise).rejects.toMatchObject({ body: 'stale-400' })
  expect(h.wakeTrial.getLastResult()?.used).toBe(false)

  // Redirected 400 during Attempt 1 -> MUST THROW and MUST NOT spend the pass
  const redirPromise = wrapped(listenGet('sid-1', '3'))
  const redirDef = pending.shift()!
  redirDef.resolve(makeFakeResponse({ status: 400, body: 'redir-400', redirected: true }))
  await expect(redirPromise).rejects.toMatchObject({ body: 'redir-400' })
  expect(h.wakeTrial.getLastResult()?.used).toBe(false)

  // 503 and network rejection during Attempt 1 -> unchanged throw/reject, do NOT spend the pass
  const p503 = wrapped(listenGet('sid-1', '4'))
  pending.shift()!.resolve(makeFakeResponse({ status: 503, body: 'temp-503' }))
  await expect(p503).rejects.toMatchObject({ body: 'temp-503' })

  const pRej = wrapped(listenGet('sid-1', '5'))
  pending.shift()!.reject(new TypeError('network down'))
  await expect(pRej).rejects.toThrow('network down')
  expect(h.wakeTrial.getLastResult()?.used).toBe(false)

  // Two racing overlapping GET requests begun during Attempt 1 -> EXACTLY ONE PASS TOTAL
  const pRace1 = wrapped(new Request(listenGet('sid-1', '6'), { method: 'POST' }), { method: 'get' })
  const defRace1 = pending.shift()!
  const pRace2 = wrapped(listenGet('sid-1', '7'))
  const defRace2 = pending.shift()!

  h.advance(42)
  const resp1 = makeFakeResponse({ status: 400, body: 'first-400', url: listenGet('sid-1', '6') })
  const resp2 = makeFakeResponse({ status: 400, body: 'second-400', url: listenGet('sid-1', '7') })
  defRace1.resolve(resp1)
  defRace2.resolve(resp2)

  const got1 = await pRace1
  expect(got1, 'first matching 400 returns original Response object').toBe(resp1)
  expect(got1.bodyUsed, 'returned Response is unread').toBe(false)
  await expect(pRace2, 'second racing 400 is thrown').rejects.toMatchObject({ resp: resp2, body: 'second-400' })
  expect(h.wakeTrial.getLastResult()).toEqual({
    wakeTime: h.getNow() - 42,
    used: true,
    elapsedMs: 42,
  })

  // Late response from Attempt 2 cannot spend Attempt 3's pass
  h.observe(listenGet('sid-2', '1'))
  h.hide()
  h.advance(60_000)
  expect(h.wake({ hiddenMs: 60_000 }).armed).toBe(true)
  const lateFromA2 = wrapped(listenGet('sid-2', '2'))
  const defA2 = pending.shift()!

  // Attempt 3 replaces Attempt 2 (same SID after another hide)
  h.hide()
  h.advance(60_000)
  expect(h.wake({ hiddenMs: 60_000 }).armed).toBe(true)
  defA2.resolve(makeFakeResponse({ status: 400, body: 'late-from-attempt-2' }))
  await expect(lateFromA2).rejects.toMatchObject({ body: 'late-from-attempt-2' })
  expect(h.wakeTrial.getLastResult()?.used, 'late response did not spend Attempt 3 pass').toBe(false)

  // Attempt 3's own request still gets its one pass (and mutable URL object is snapshotted pre-await)
  const mutableUrl = new URL(listenGet('sid-2', '3'))
  const pA3 = wrapped(mutableUrl)
  const defA3 = pending.shift()!
  mutableUrl.pathname = '/mutated'
  const respA3 = makeFakeResponse({ status: 400, body: 'a3-400' })
  defA3.resolve(respA3)
  expect(await pA3).toBe(respA3)
  expect(respA3.bodyUsed).toBe(false)
})

test('every retirement trigger retires an armed attempt before a deferred 400 resolves', async () => {
  type Trigger = { name: string; fire: (h: ReturnType<typeof makeHarness>, readDef: Deferred<void>) => Promise<void> | void }
  const triggers: Trigger[] = [
    {
      name: 'read settlement (fulfilled)',
      fire: async (_h, readDef) => {
        readDef.resolve()
        await flushMicrotasks()
      },
    },
    {
      name: 'read settlement (rejected)',
      fire: async (_h, readDef) => {
        readDef.promise.catch(() => {})
        readDef.reject(new Error('unavailable'))
        await flushMicrotasks()
      },
    },
    { name: 'expiry (>= 5 s)', fire: h => h.advance(WAKE_TRIAL_WINDOW_MS) },
    { name: 'replacement (new visible return)', fire: h => void h.wake({ hiddenMs: 60_000 }) },
    { name: 'replacement (fresh Listen handshake)', fire: h => void h.observe(listenHandshake(), 'POST') },
    { name: 'replacement (different Listen SID)', fire: h => void h.observe(listenGet('sid-replacement', '0')) },
    { name: 'termination of active SID', fire: h => void h.observe(listenTerminate('sid-ret'), 'POST') },
    { name: 'hide', fire: h => h.hide() },
    { name: 'pagehide / departure (clear)', fire: h => h.wakeTrial.clear() },
    { name: 'offline event', fire: h => h.wakeTrial.onOffline() },
    { name: 'live offline state', fire: h => h.setOnline(false) },
    { name: 'network restart', fire: h => h.wakeTrial.onNetworkRestart() },
    { name: 'cancellation', fire: h => h.wakeTrial.cancel() },
    { name: 'ingress stop', fire: h => h.wakeTrial.onStop() },
    { name: 'switch off', fire: h => void h.wakeTrial.setEnabled(false) },
    { name: 'context became ineligible', fire: h => h.setEligible(false) },
  ]

  for (const t of triggers) {
    const h = makeHarness()
    h.wakeTrial.setEnabled(true)
    h.observe(listenGet('sid-ret', '1'))
    h.hide()
    h.advance(60_000)
    const { armed, readDef } = h.wake({ hiddenMs: 60_000 })
    expect(armed, `${t.name}: armed`).toBe(true)

    const respDef = deferred<Response>()
    const wrapped = makeWrappedFetch({
      baseHref: h.baseHref,
      usingEmulators: false,
      wakeTrial: h.wakeTrial,
      transport: () => respDef.promise,
    })
    const reqP = wrapped(listenGet('sid-ret', '2'))
    h.advance(100)
    await t.fire(h, readDef)
    respDef.resolve(makeFakeResponse({ status: 400, body: `retired-${t.name}` }))
    await expect(reqP, `${t.name}: deferred 400 must throw`).rejects.toMatchObject({ body: `retired-${t.name}` })
    expect(h.wakeTrial.getLastResult()?.used ?? false, `${t.name}: pass not used`).toBe(false)
  }
})

test('OFF matches today wrapper identically; ON preserves Write, POST, AID=0, auth, proxy, and repeated ADD->400 replacement', async () => {
  type MatrixCase = {
    name: string
    input: unknown
    init?: RequestInit
    resp: () => Response
    expectWithOff: 'pass' | 'throw'
    expectWithOn: 'pass' | 'throw'
  }
  const matrix: MatrixCase[] = [
    {
      name: 'matching Listen GET AID=1 400 (ONLY case that differs when ON)',
      input: listenGet('sid-m', '1'),
      resp: () => makeFakeResponse({ status: 400, body: 'listen-later-400' }),
      expectWithOff: 'throw',
      expectWithOn: 'pass',
    },
    {
      name: 'Listen initial GET AID=0 400 (existing policy)',
      input: listenGet('sid-m', '0'),
      resp: () => makeFakeResponse({ status: 400, body: 'listen-aid0-400' }),
      expectWithOff: 'pass',
      expectWithOn: 'pass',
    },
    {
      name: 'Write later GET AID=1 400 stays thrown',
      input: writeUrl('RID=rpc&SID=sid-m&AID=1&TYPE=xmlhttp'),
      resp: () => makeFakeResponse({ status: 400, body: 'write-later-400' }),
      expectWithOff: 'throw',
      expectWithOn: 'throw',
    },
    {
      name: 'Write POST 400 stays thrown',
      input: writeUrl('RID=20001&SID=sid-m&AID=1'),
      init: { method: 'POST' },
      resp: () => makeFakeResponse({ status: 400, body: 'write-post-400' }),
      expectWithOff: 'throw',
      expectWithOn: 'throw',
    },
    {
      name: 'Listen forward POST 400 stays thrown',
      input: listenPost('sid-m', '1'),
      init: { method: 'POST' },
      resp: () => makeFakeResponse({ status: 400, body: 'listen-post-400' }),
      expectWithOff: 'throw',
      expectWithOn: 'throw',
    },
    {
      name: 'Listen GET overridden to POST stays thrown',
      input: new Request(listenGet('sid-m', '1'), { method: 'GET' }),
      init: { method: 'POST' },
      resp: () => makeFakeResponse({ status: 400, body: 'override-post-400' }),
      expectWithOff: 'throw',
      expectWithOn: 'throw',
    },
    {
      name: 'Listen GET terminate 400 stays thrown',
      input: listenTerminate('sid-m', 'rpc'),
      resp: () => makeFakeResponse({ status: 400, body: 'term-400' }),
      expectWithOff: 'throw',
      expectWithOn: 'throw',
    },
    {
      name: 'Listen GET AID=1 503 stays thrown',
      input: listenGet('sid-m', '1'),
      resp: () => makeFakeResponse({ status: 503, body: 'listen-503' }),
      expectWithOff: 'throw',
      expectWithOn: 'throw',
    },
    {
      name: 'Auth lookup TOKEN_EXPIRED 400 keeps existing auth pass-through',
      input: `${PROD_IDENTITY_TOOLKIT_ORIGIN}/v1/accounts:lookup?key=fake`,
      init: { method: 'POST' },
      resp: () =>
        new Response(JSON.stringify({ error: { code: 400, message: 'TOKEN_EXPIRED' } }), {
          status: 400,
          headers: { 'content-type': 'application/json' },
        }),
      expectWithOff: 'pass',
      expectWithOn: 'pass',
    },
    {
      name: 'Local /proxy/ 400 stays thrown',
      input: `/proxy/${listenGet('sid-m', '1')}`,
      resp: () => makeFakeResponse({ status: 400, body: 'proxy-400' }),
      expectWithOff: 'throw',
      expectWithOn: 'throw',
    },
  ]

  const runOutcome = async (fn: (i: unknown, init?: RequestInit) => Promise<Response>, c: MatrixCase) => {
    try {
      const r = await fn(c.input, c.init)
      return { outcome: 'pass' as const, status: r.status }
    } catch (e: unknown) {
      return { outcome: 'throw' as const, body: (e as { body?: string }).body }
    }
  }

  for (const c of matrix) {
    const baseline = makeWrappedFetch({
      baseHref: BASE_PROD,
      usingEmulators: false,
      wakeTrial: null,
      transport: async () => c.resp(),
    })

    const hOff = makeHarness()
    hOff.observe(listenGet('sid-m', '1'))
    hOff.hide()
    hOff.advance(60_000)
    hOff.wake({ hiddenMs: 60_000 })
    const offWrapped = makeWrappedFetch({
      baseHref: BASE_PROD,
      usingEmulators: false,
      wakeTrial: hOff.wakeTrial,
      transport: async () => c.resp(),
    })

    const hOn = makeHarness()
    hOn.wakeTrial.setEnabled(true)
    hOn.observe(listenGet('sid-m', '1'))
    hOn.hide()
    hOn.advance(60_000)
    expect(hOn.wake({ hiddenMs: 60_000 }).armed).toBe(true)
    const onWrapped = makeWrappedFetch({
      baseHref: BASE_PROD,
      usingEmulators: false,
      wakeTrial: hOn.wakeTrial,
      transport: async () => c.resp(),
    })

    const baseRes = await runOutcome(baseline, c)
    const offRes = await runOutcome(offWrapped, c)
    const onRes = await runOutcome(onWrapped, c)
    expect(offRes, `${c.name}: OFF matches today's wrapper exactly`).toEqual(baseRes)
    expect(offRes.outcome, `${c.name}: OFF expected`).toBe(c.expectWithOff)
    expect(onRes.outcome, `${c.name}: ON expected`).toBe(c.expectWithOn)
  }

  // Repeated ADD -> 400 on replacement sessions: ONLY the pre-hide SID's first 400 passes;
  // replacement sessions opening after handshake, receiving ADD (AID=0 -> 200), then getting
  // AID=1 400 stay thrown so SDK backoff is preserved and no reconnect spin can occur.
  const hRep = makeHarness()
  hRep.wakeTrial.setEnabled(true)
  let nextResp: WakeTrialResponseLike = makeFakeResponse({ status: 200, body: '' })
  const repWrapped = makeWrappedFetch({
    baseHref: BASE_PROD,
    usingEmulators: false,
    wakeTrial: hRep.wakeTrial,
    transport: async () => nextResp as Response,
  })
  hRep.observe(listenGet('sid-old', '5'))
  hRep.hide()
  hRep.advance(60_000)
  expect(hRep.wake({ hiddenMs: 60_000 }).armed).toBe(true)

  // 1. Pre-hide SID gets its single pass
  const old400 = makeFakeResponse({ status: 400, body: 'Unknown SID' })
  nextResp = old400
  expect(await repWrapped(listenGet('sid-old', '5'))).toBe(old400)
  expect(old400.bodyUsed).toBe(false)

  // 2. Replacement session 1: handshake -> AID=0 200 (ADD) -> AID=1 400 MUST THROW
  nextResp = makeFakeResponse({ status: 200, body: 'handshake-ok' })
  await repWrapped(listenHandshake('30001'), { method: 'POST' })
  nextResp = makeFakeResponse({ status: 200, body: '[[1,[{"targetChange":{"targetChangeType":"ADD"}}]]]' })
  await repWrapped(listenGet('sid-rep-1', '0'))
  nextResp = makeFakeResponse({ status: 400, body: 'rep1-aid1-400' })
  await expect(repWrapped(listenGet('sid-rep-1', '1')), 'replacement 1 ADD->400 throws').rejects.toMatchObject({
    body: 'rep1-aid1-400',
  })

  // 3. Replacement session 2 (still within 5 s of wake): handshake -> AID=0 200 (ADD) -> AID=1 400 MUST THROW
  hRep.advance(500)
  nextResp = makeFakeResponse({ status: 200, body: 'handshake-ok' })
  await repWrapped(listenHandshake('30002'), { method: 'POST' })
  nextResp = makeFakeResponse({ status: 200, body: '[[1,[{"targetChange":{"targetChangeType":"ADD"}}]]]' })
  await repWrapped(listenGet('sid-rep-2', '0'))
  nextResp = makeFakeResponse({ status: 400, body: 'rep2-aid1-400' })
  await expect(repWrapped(listenGet('sid-rep-2', '1')), 'replacement 2 ADD->400 throws').rejects.toMatchObject({
    body: 'rep2-aid1-400',
  })
})
