import { expect, test } from '@playwright/test'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
import { sanitizeText } from '../../src/console_record.js'
import {
  EMULATOR_AUTH_ORIGIN,
  EMULATOR_FIRESTORE_ORIGIN,
  PROD_FIRESTORE_ORIGIN,
  PROD_IDENTITY_TOOLKIT_ORIGIN,
  PROD_SECURE_TOKEN_ORIGIN,
  matchAuthRefusalTarget,
  maybePassThroughAuthRefusal,
  parseFetchTarget,
  resolveFetchMethod,
  shouldPassThroughFetchError,
} from '../../src/fetch_policy.js'
import {
  createWakeNudgeRunner,
  wakeNudgeAloneFromLocks,
  WAKE_NUDGE_RESTART_MS,
  type WakeNudgeMeasure,
} from '../../src/page_lifecycle.js'
import {
  WAKE_TRACE_END_ISO,
  WAKE_TRACE_END_MS,
  WAKE_TRACE_LIMIT_MS,
  WAKE_TRACE_LINE_MAX,
  WAKE_TRACE_MAX_LINES,
  createWakeTrace,
  isWakeTraceActiveAt,
  type WakeTraceEnv,
  type WakeTraceFetchHandle,
} from '../../src/wake_trace.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const ROUTE_SOURCE = fs.readFileSync(path.resolve(__dirname, '../../src/routes/index.svelte'), 'utf8')

const WAKE1_GRAMMAR =
  /^wake1 v=\d{1,13} r=(?:\d{1,5}|-) a=(?:\d{1,5}|-) s=(?:\d{1,5}|-) p=(?:\d{1,5}|-) k=[cm-] end=(?:ok|err|lim|hide|off|can) sh=[01] pl=(?:iph|ipa|ipo|mac|win|lin|oth) st=[01u] w=(?:[1-9]\d?|-|u) pr=[01-] iw=(?:-|[pe]|\d{1,5}) ch=(?:-|[LW][GPO][ilto][sn](?:2|3|400|4x|5x|ox|e|u):[1-9]\d{0,2}(?:,[LW][GPO][ilto][sn](?:2|3|400|4x|5x|ox|e|u):[1-9]\d{0,2})*(?:,\+[1-9]\d{0,2})?)$/

function extractRouteWakeOrder(): 'runner_first' | 'trace_first' {
  const m = ROUTE_SOURCE.match(/if \(read\) \{\n([\s\S]*?)\n    \}/)
  if (!m) throw new Error('could not extract wake start block from src/routes/index.svelte')
  const runnerIdx = m[1].indexOf('wakeNudge.start(')
  const traceIdx = m[1].indexOf('onWakeStart(')
  if (runnerIdx < 0 || traceIdx < 0) throw new Error('missing wakeNudge.start or onWakeStart in route wake block')
  return runnerIdx < traceIdx ? 'runner_first' : 'trace_first'
}

const ROUTE_WAKE_ORDER = extractRouteWakeOrder()

type FakeClock = {
  now: () => number
  advance: (ms: number) => void
  setNow: (ms: number) => void
  setTimer: (fn: () => void, ms: number) => number
  clearTimer: (id: number | undefined) => void
  pendingTimers: () => number
}

function makeFakeClock(initialMs: number): FakeClock {
  let current = initialMs
  let nextId = 1
  const timers = new Map<number, { at: number; fn: () => void }>()
  const flushDue = () => {
    while (true) {
      let pick: [number, { at: number; fn: () => void }] | null = null
      for (const entry of timers.entries()) {
        if (entry[1].at <= current && (!pick || entry[1].at < pick[1].at || (entry[1].at === pick[1].at && entry[0] < pick[0]))) {
          pick = entry
        }
      }
      if (!pick) break
      timers.delete(pick[0])
      pick[1].fn()
    }
  }
  return {
    now: () => current,
    advance(ms: number) {
      current += ms
      flushDue()
    },
    setNow(ms: number) {
      current = ms
    },
    setTimer(fn: () => void, ms: number) {
      const id = nextId++
      timers.set(id, { at: current + Math.max(0, ms), fn })
      return id
    },
    clearTimer(id: number | undefined) {
      if (id !== undefined) timers.delete(id)
    },
    pendingTimers: () => timers.size,
  }
}

function deferred<T = void>() {
  let resolve!: (v: T) => void
  let reject!: (e?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const flushMicrotasks = async (n = 6) => {
  for (let i = 0; i < n; i++) await Promise.resolve()
}

function extractFetchWrapperBlock(): string {
  const m = ROUTE_SOURCE.match(
    /  \/\/ wrap fetch to throw exceptions on HTTP errors[^\n]*\n  if \(isClient\) \{\n([\s\S]*?)\n  \}\n  \/\/ the provisioned proxy secret/
  )
  if (!m) throw new Error('could not extract window.fetch wrapper from src/routes/index.svelte')
  return m[1]
}

const FETCH_WRAPPER_COMPILED = ts.transpileModule(
  `const isClient = true
  if (isClient) {
${extractFetchWrapperBlock()}
  }
  return window.fetch`,
  { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, removeComments: true } }
).outputText

type RouteFetchWrapperHarness = {
  wrappedFetch: (input: unknown, init?: RequestInit | Record<string, unknown>, ...rest: unknown[]) => Promise<Response>
}

function buildRouteFetchWrapper(opts: {
  rawFetch: (input: unknown, init?: unknown, ...rest: unknown[]) => Promise<Response>
  href: string
  usingEmulators: boolean
  wakeTrace: { onFetchStart: (target: URL | null, method: string, usingEmulators: boolean) => WakeTraceFetchHandle | null } | null
  wakeTrial?: { onFetchStart: (target: URL | null, method: string, usingEmulators: boolean) => { onResponse: (resp: Response) => boolean } | null } | null
  proxySecret?: string | null
  currentRefreshToken?: string | null
}): RouteFetchWrapperHarness {
  const loc = new URL(opts.href)
  const fakeWindow = { fetch: opts.rawFetch }
  const factory = new Function(
    'window',
    'location',
    'isEmulatorLocation',
    'parseFetchTarget',
    'resolveFetchMethod',
    'matchAuthRefusalTarget',
    'proxySecretFor',
    'PROXY_OPT_IN_HEADER',
    'wakeTrace',
    'wakeTrial',
    'shouldPassThroughFetchError',
    'maybePassThroughAuthRefusal',
    'getAuth',
    'firebase',
    '_',
    FETCH_WRAPPER_COMPILED
  )
  const wrappedFetch = factory(
    fakeWindow,
    loc,
    () => opts.usingEmulators,
    parseFetchTarget,
    resolveFetchMethod,
    matchAuthRefusalTarget,
    (target: URL | null) =>
      target && target.origin === loc.origin && /^\/(?:proxy|file|file_abs|watch)\//.test(target.pathname)
        ? (opts.proxySecret ?? null)
        : null,
    'X-MindPage-Proxy-Secret',
    opts.wakeTrace,
    opts.wakeTrial ?? null,
    shouldPassThroughFetchError,
    maybePassThroughAuthRefusal,
    () => ({
      currentUser: opts.currentRefreshToken === null ? null : { refreshToken: opts.currentRefreshToken ?? 'tok-live' },
    }),
    {},
    { assign: Object.assign }
  ) as RouteFetchWrapperHarness['wrappedFetch']
  return { wrappedFetch }
}

function assertValidWakeLine(line: string, forbidden: string[] = []) {
  expect(line.length, `line length < 200: ${line}`).toBeLessThan(200)
  expect(line.length, `line length <= ${WAKE_TRACE_LINE_MAX}: ${line}`).toBeLessThanOrEqual(WAKE_TRACE_LINE_MAX)
  expect(sanitizeText(line), `sanitizeText invariant: ${line}`).toBe(line)
  expect(line, `matches strict wake1 grammar: ${line}`).toMatch(WAKE1_GRAMMAR)
  for (const bad of forbidden) {
    expect(line, `line must not contain ${bad}`).not.toContain(bad)
  }
}

test('end date predicate and platform/standalone/channel classification via tracer', async () => {
  expect(WAKE_TRACE_END_ISO).toBe('2027-01-01T08:00:00Z')
  expect(WAKE_TRACE_END_MS).toBe(Date.parse('2027-01-01T08:00:00Z'))
  expect(isWakeTraceActiveAt(WAKE_TRACE_END_MS - 1)).toBe(true)
  expect(isWakeTraceActiveAt(WAKE_TRACE_END_MS)).toBe(false)
  expect(isWakeTraceActiveAt(WAKE_TRACE_END_MS + 1)).toBe(false)
  expect(isWakeTraceActiveAt(NaN)).toBe(false)
  expect(isWakeTraceActiveAt(Infinity)).toBe(false)

  const envCases: Array<[WakeTraceEnv, string]> = [
    [{ shell: true, platform: 'iPhone', standalone: true }, 'sh=1 pl=iph st=1'],
    [{ shell: false, platform: 'iPad', standalone: false }, 'sh=0 pl=ipa st=0'],
    [{ shell: false, platform: 'iPod', standalone: undefined }, 'sh=0 pl=ipo st=u'],
    [{ shell: false, platform: 'MacIntel', standalone: 'true' }, 'sh=0 pl=mac st=u'],
    [{ shell: false, platform: 'Win32', standalone: false }, 'sh=0 pl=win st=0'],
    [{ shell: false, platform: 'Linux x86_64', standalone: false }, 'sh=0 pl=lin st=0'],
    [{ shell: false, platform: 'CustomDevice/1.0?secret=1', standalone: null }, 'sh=0 pl=oth st=u'],
  ]
  for (const [env, expected] of envCases) {
    const clock = makeFakeClock(Date.parse('2026-12-25T10:00:00Z'))
    const lines: string[] = []
    const trace = createWakeTrace({
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      warn: line => lines.push(line),
      env: () => env,
    })!
    const r = deferred<void>()
    trace.onWakeStart(clock.now(), clock.now(), r.promise)
    clock.advance(3_000)
    trace.onSlow(false)
    clock.advance(100)
    r.resolve()
    await flushMicrotasks()
    expect(lines.length).toBe(1)
    expect(lines[0]).toContain(expected)
    assertValidWakeLine(lines[0])
  }

  // Non-channel, credentials-in-URL, and wrong-origin fetches are ignored; all status classes map cleanly
  {
    const clock = makeFakeClock(Date.parse('2026-12-25T10:00:00Z'))
    const lines: string[] = []
    const trace = createWakeTrace({
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      warn: line => lines.push(line),
      env: () => ({ shell: false, platform: 'iPhone', standalone: true }),
    })!
    const r = deferred<void>()
    trace.onWakeStart(clock.now(), clock.now(), r.promise)
    expect(
      trace.onFetchStart(
        new URL(`https://u:p@firestore.googleapis.com/google.firestore.v1.Firestore/Listen/channel?SID=s1`),
        'GET',
        false
      )
    ).toBeNull()
    expect(
      trace.onFetchStart(
        new URL(`${EMULATOR_FIRESTORE_ORIGIN}/google.firestore.v1.Firestore/Listen/channel?SID=s1`),
        'GET',
        false
      )
    ).toBeNull()
    expect(
      trace.onFetchStart(
        new URL(`${PROD_FIRESTORE_ORIGIN}/v1/projects/p/databases/(default)/documents:commit`),
        'POST',
        false
      )
    ).toBeNull()

    const listen = `${PROD_FIRESTORE_ORIGIN}/google.firestore.v1.Firestore/Listen/channel?RID=rpc&SID=s1&AID=2`
    for (const st of [100, 200, 302, 400, 403, 503]) {
      trace.onFetchStart(new URL(listen), 'GET', false)?.onResponse(st)
    }
    clock.advance(3_000)
    trace.onSlow(false)
    clock.advance(100)
    r.resolve()
    await flushMicrotasks()
    expect(lines[0]).toContain('ch=LGln400:1,LGln4x:1,LGln5x:1,LGlnox:1,LGln3:1,LGln2:1')
    assertValidWakeLine(lines[0])
  }
})

test('unit replay table: modelled 4x400 with iw=+4s during 23s Listen wait, silent 60s, quick >3s, iw pending/rejected/unseen, async apply, metadata-only + Write/reject/503/terminate, hide/off/err, fast returns, and runner-first boundaries', async () => {
  const BASE_TIME = Date.parse('2026-12-25T10:00:00Z')
  const OLD_LISTEN_SID = 'SID_SECRET_OLD_LISTEN_918273645'
  const NEW_LISTEN_SID = 'SID_SECRET_NEW_LISTEN_192837465'
  const OLD_WRITE_SID = 'SID_SECRET_OLD_WRITE_556677889'
  const LISTEN_BASE = `${PROD_FIRESTORE_ORIGIN}/google.firestore.v1.Firestore/Listen/channel`
  const WRITE_BASE = `${PROD_FIRESTORE_ORIGIN}/google.firestore.v1.Firestore/Write/channel`

  type ReplayCase = {
    name: string
    env: WakeTraceEnv
    run: (ctx: {
      clock: FakeClock
      trace: NonNullable<ReturnType<typeof createWakeTrace<number>>>
      nudge: ReturnType<typeof createWakeNudgeRunner<number>>
      registerWake: (visAt: number, readAt: number, hiddenMs: number, read: Promise<unknown>, allowRestart: boolean) => void
      wrappedFetch: RouteFetchWrapperHarness['wrappedFetch']
      setFetchHandler: (fn: (url: string, init?: unknown) => Promise<Response>) => void
      setPushProfilePending: (v: boolean) => void
      setLockSnap: (snap: { ownHeld: boolean; otherHeld: number; otherPending: number } | null) => void
    }) => Promise<void>
    expectedLines: string[]
  }

  const REPLAY_CASES: ReplayCase[] = [
    {
      name: 'modelled case: 4x old-SID Listen GET 400 (0/0/7/21s, retry delays 0/7/14s), iw acked at +4s during 23s Listen wait, reopen + changed receipt + ordered apply',
      env: { shell: true, platform: 'iPhone', standalone: false },
      async run({ clock, trace, registerWake, wrappedFetch, setFetchHandler, setLockSnap }) {
        setLockSnap({ ownHeld: true, otherHeld: 0, otherPending: 0 })
        setFetchHandler(async () => new Response('ok', { status: 200 }))
        await wrappedFetch(`${LISTEN_BASE}?VER=8&RID=rpc&SID=${OLD_LISTEN_SID}&AID=0&t=1`)
        await wrappedFetch(`${WRITE_BASE}?VER=8&RID=rpc&SID=${OLD_WRITE_SID}&AID=0&t=1`)

        trace.onVisibility(true)
        clock.advance(30_000)

        const visAt = clock.now()
        const wakeRead = deferred<void>()
        trace.onVisibility(false)
        registerWake(visAt, visAt, 30_000, wakeRead.promise, true)

        // Pre-slow instances write at +1s must be ignored (only first write AFTER slow mark counts)
        const preSlowWrite = deferred<void>()
        setFetchHandler(async url => {
          const u = new URL(url)
          if (u.searchParams.get('RID') === 'rpc' && u.searchParams.get('SID') === OLD_LISTEN_SID) {
            return new Response('Unknown SID', { status: 400, statusText: 'Bad Request' })
          }
          return new Response('ok', { status: 200 })
        })

        // t = 0: forward POST + GET t=1 (400) + immediate retry GET t=2 (400, delay 0s)
        await wrappedFetch(`${LISTEN_BASE}?VER=8&RID=101&SID=${OLD_LISTEN_SID}&AID=4&t=1`, { method: 'POST' })
        await expect(wrappedFetch(`${LISTEN_BASE}?VER=8&RID=rpc&SID=${OLD_LISTEN_SID}&AID=4&t=1`)).rejects.toThrow(/fetch failed: 400/)
        await expect(wrappedFetch(`${LISTEN_BASE}?VER=8&RID=rpc&SID=${OLD_LISTEN_SID}&AID=4&t=2`)).rejects.toThrow(/fetch failed: 400/)

        clock.advance(1_000)
        trace.onInstanceWrite(preSlowWrite.promise)
        preSlowWrite.resolve()
        await flushMicrotasks()

        // t = 3000: 3-second slow mark -> dry check samples locks, then first post-slow instances write at +3100ms
        clock.advance(2_000)
        await flushMicrotasks()
        clock.advance(100)
        const instWrite1 = deferred<void>()
        trace.onInstanceWrite(instWrite1.promise)

        // t = 4000: instances write acknowledges (+4s during 23s Listen wait -> Write progress!)
        clock.advance(900)
        instWrite1.resolve()
        await flushMicrotasks()

        // t = 6000: second post-slow instances write must be ignored (only first post-slow write observed)
        clock.advance(2_000)
        const instWrite2 = deferred<void>()
        void instWrite2.promise.catch(() => {})
        trace.onInstanceWrite(instWrite2.promise)
        instWrite2.reject(new Error('second write ignored'))
        await flushMicrotasks()

        // t = 7000: GET t=3 (400, delay 7s)
        clock.advance(1_000)
        await expect(wrappedFetch(`${LISTEN_BASE}?VER=8&RID=rpc&SID=${OLD_LISTEN_SID}&AID=4&t=3`)).rejects.toThrow(/fetch failed: 400/)

        // t = 21000: GET t=4 (400, delay 14s)
        clock.advance(14_000)
        await expect(wrappedFetch(`${LISTEN_BASE}?VER=8&RID=rpc&SID=${OLD_LISTEN_SID}&AID=4&t=4`)).rejects.toThrow(/fetch failed: 400/)

        // t = 22970: WebChannel reopens new Listen session
        clock.advance(1_970)
        await wrappedFetch(`${LISTEN_BASE}?VER=8&RID=201&CVER=22`, { method: 'POST' })
        clock.advance(10)
        await wrappedFetch(`${LISTEN_BASE}?VER=8&RID=rpc&SID=${NEW_LISTEN_SID}&AID=0&t=1`)
        clock.advance(5)
        await wrappedFetch(`${LISTEN_BASE}?VER=8&RID=202&SID=${NEW_LISTEN_SID}&AID=1&t=1`, { method: 'POST' })

        // t = 22990: changed receipt, ordered apply at 22998, wake read resolves at 23000
        clock.advance(5)
        trace.onServerReceipt(10, true)
        clock.advance(8)
        trace.onServerApplied(10, true)
        clock.advance(2)
        wakeRead.resolve()
        await flushMicrotasks()
      },
      expectedLines: [
        `wake1 v=${BASE_TIME + 30_000} r=0 a=23000 s=22990 p=22998 k=c end=ok sh=1 pl=iph st=0 w=1 pr=0 iw=4000 ch=LGls400:4,LPls2:1,LGin2:1,LPln2:1,LPin2:1`,
      ],
    },
    {
      name: 'silent connection: forward POST hangs and instances write stays pending until 60s limit',
      env: { shell: true, platform: 'iPhone', standalone: false },
      async run({ clock, trace, registerWake, wrappedFetch, setFetchHandler, setPushProfilePending }) {
        setFetchHandler(async () => new Response('ok', { status: 200 }))
        await wrappedFetch(`${LISTEN_BASE}?VER=8&RID=rpc&SID=${OLD_LISTEN_SID}&AID=0&t=1`)
        trace.onVisibility(true)
        clock.advance(30_000)

        const visAt = clock.now()
        const wakeRead = deferred<void>()
        setPushProfilePending(true)
        trace.onVisibility(false)
        registerWake(visAt, visAt, 30_000, wakeRead.promise, true)

        const hangingPost = deferred<Response>()
        setFetchHandler(() => hangingPost.promise)
        const postPromise = wrappedFetch(`${LISTEN_BASE}?VER=8&RID=102&SID=${OLD_LISTEN_SID}&AID=4&t=1`, { method: 'POST' })

        clock.advance(WAKE_NUDGE_RESTART_MS)
        await flushMicrotasks()
        const instWrite = deferred<void>()
        clock.advance(100)
        trace.onInstanceWrite(instWrite.promise)

        clock.advance(WAKE_TRACE_LIMIT_MS - WAKE_NUDGE_RESTART_MS - 100)
        await flushMicrotasks()

        // Late answers after 60s limit must not change iw or emit a second line
        instWrite.resolve()
        hangingPost.resolve(new Response('ok', { status: 200 }))
        await postPromise
        wakeRead.resolve()
        await flushMicrotasks()
      },
      expectedLines: [
        `wake1 v=${BASE_TIME + 30_000} r=0 a=- s=- p=- k=- end=lim sh=1 pl=iph st=0 w=- pr=1 iw=p ch=LPlsu:1`,
      ],
    },
    {
      name: 'quick recovery past 3s: instances write still pending at read answer (iw=p)',
      env: { shell: false, platform: 'iPhone', standalone: true },
      async run({ clock, trace, registerWake, wrappedFetch, setFetchHandler, setLockSnap }) {
        setLockSnap({ ownHeld: true, otherHeld: 0, otherPending: 0 })
        setFetchHandler(async () => new Response('ok', { status: 200 }))
        await wrappedFetch(`${LISTEN_BASE}?VER=8&RID=rpc&SID=${OLD_LISTEN_SID}&AID=0&t=1`)
        trace.onVisibility(true)
        clock.advance(25_000)

        const visAt = clock.now()
        const wakeRead = deferred<void>()
        trace.onVisibility(false)
        registerWake(visAt, visAt, 25_000, wakeRead.promise, true)

        const slowPost = deferred<Response>()
        setFetchHandler(() => slowPost.promise)
        const postP = wrappedFetch(`${LISTEN_BASE}?VER=8&RID=103&SID=${OLD_LISTEN_SID}&AID=2&t=1`, { method: 'POST' })

        clock.advance(WAKE_NUDGE_RESTART_MS)
        await flushMicrotasks()
        const instWrite = deferred<void>()
        clock.advance(100)
        trace.onInstanceWrite(instWrite.promise)

        clock.advance(320)
        slowPost.resolve(new Response('ok', { status: 200 }))
        await postP
        clock.advance(20)
        trace.onServerReceipt(4, true)
        clock.advance(8)
        trace.onServerApplied(4, true)
        clock.advance(2)
        wakeRead.resolve()
        await flushMicrotasks()
        instWrite.resolve()
        await flushMicrotasks()
      },
      expectedLines: [
        `wake1 v=${BASE_TIME + 25_000} r=0 a=3450 s=3440 p=3448 k=c end=ok sh=0 pl=iph st=1 w=1 pr=0 iw=p ch=LPls2:1`,
      ],
    },
    {
      name: 'iw rejected before read answer (iw=e)',
      env: { shell: true, platform: 'iPhone', standalone: false },
      async run({ clock, trace, registerWake, setLockSnap }) {
        setLockSnap({ ownHeld: true, otherHeld: 0, otherPending: 0 })
        trace.onVisibility(true)
        clock.advance(30_000)
        const visAt = clock.now()
        const wakeRead = deferred<void>()
        trace.onVisibility(false)
        registerWake(visAt, visAt, 30_000, wakeRead.promise, true)

        clock.advance(WAKE_NUDGE_RESTART_MS)
        await flushMicrotasks()
        const instWrite = deferred<void>()
        clock.advance(50)
        trace.onInstanceWrite(instWrite.promise)
        clock.advance(450)
        instWrite.reject({ code: 'unavailable' })
        await flushMicrotasks()

        clock.advance(1_500)
        wakeRead.resolve()
        await flushMicrotasks()
      },
      expectedLines: [
        `wake1 v=${BASE_TIME + 30_000} r=0 a=5000 s=- p=- k=- end=ok sh=1 pl=iph st=0 w=1 pr=0 iw=e ch=-`,
      ],
    },
    {
      name: 'iw never issued after slow mark (iw=-)',
      env: { shell: true, platform: 'iPhone', standalone: false },
      async run({ clock, trace, registerWake, setLockSnap }) {
        setLockSnap({ ownHeld: true, otherHeld: 0, otherPending: 0 })
        trace.onVisibility(true)
        clock.advance(30_000)
        const visAt = clock.now()
        const wakeRead = deferred<void>()
        trace.onVisibility(false)
        registerWake(visAt, visAt, 30_000, wakeRead.promise, true)

        clock.advance(WAKE_NUDGE_RESTART_MS)
        await flushMicrotasks()
        clock.advance(1_000)
        wakeRead.resolve()
        await flushMicrotasks()
      },
      expectedLines: [
        `wake1 v=${BASE_TIME + 30_000} r=0 a=4000 s=- p=- k=- end=ok sh=1 pl=iph st=0 w=1 pr=0 iw=- ch=-`,
      ],
    },
    {
      name: 'async ordered apply completes AFTER read answers: post-answer unwatch POST AND post-answer iw fulfillment are frozen at read settlement (iw=p)',
      env: { shell: true, platform: 'iPhone', standalone: false },
      async run({ clock, trace, registerWake, wrappedFetch, setFetchHandler, setLockSnap }) {
        setLockSnap({ ownHeld: true, otherHeld: 1, otherPending: 0 })
        setFetchHandler(async () => new Response('ok', { status: 200 }))
        await wrappedFetch(`${LISTEN_BASE}?VER=8&RID=rpc&SID=${OLD_LISTEN_SID}&AID=0&t=1`)
        trace.onVisibility(true)
        clock.advance(20_000)

        const visAt = clock.now()
        const wakeRead = deferred<void>()
        trace.onVisibility(false)
        registerWake(visAt, visAt + 2, 20_000, wakeRead.promise, true)
        await wrappedFetch(`${LISTEN_BASE}?VER=8&RID=104&SID=${OLD_LISTEN_SID}&AID=2&t=1`, { method: 'POST' })

        clock.advance(WAKE_NUDGE_RESTART_MS)
        await flushMicrotasks()
        const instWrite = deferred<void>()
        trace.onInstanceWrite(instWrite.promise)

        // Receipt at 4000, wake read resolves at 4002 BEFORE decrypt/apply finishes at 4018
        clock.advance(1_000)
        trace.onServerReceipt(7, true)
        clock.advance(2)
        wakeRead.resolve()
        await flushMicrotasks()

        // Post-answer unwatch POST and post-answer iw fulfillment at 4005 must NOT alter ch= or iw=p
        clock.advance(3)
        instWrite.resolve()
        await wrappedFetch(`${LISTEN_BASE}?VER=8&RID=105&SID=${OLD_LISTEN_SID}&AID=3&t=1`, { method: 'POST' })
        await flushMicrotasks()

        clock.advance(13)
        trace.onServerApplied(7, true)
        await flushMicrotasks()
      },
      expectedLines: [
        `wake1 v=${BASE_TIME + 20_000} r=2 a=4002 s=4000 p=4018 k=c end=ok sh=1 pl=iph st=0 w=2 pr=0 iw=p ch=LPls2:1`,
      ],
    },
    {
      name: 'hidden receipts ignored (ha removed), metadata-only receipt (k=m), and Write + reject + 503 + terminate',
      env: { shell: false, platform: 'MacIntel', standalone: undefined },
      async run({ clock, trace, registerWake, wrappedFetch, setFetchHandler }) {
        setFetchHandler(async () => new Response('ok', { status: 200 }))
        await wrappedFetch(`${LISTEN_BASE}?VER=8&RID=rpc&SID=${OLD_LISTEN_SID}&AID=0&t=1`)
        await wrappedFetch(`${WRITE_BASE}?VER=8&RID=rpc&SID=${OLD_WRITE_SID}&AID=0&t=1`)
        trace.onVisibility(true)

        clock.advance(5_000)
        trace.onServerReceipt(3, true)
        clock.advance(10)
        trace.onServerApplied(3, true)
        clock.advance(25_000)

        const visAt = clock.now()
        const wakeRead = deferred<void>()
        trace.onVisibility(false)
        registerWake(visAt, visAt, 30_010, wakeRead.promise, true)

        setFetchHandler(async url => {
          if (url.includes('/Listen/channel')) throw new TypeError('network down')
          if (url.includes('TYPE=terminate')) return new Response('', { status: 200 })
          return new Response('unavailable', { status: 503, statusText: 'Service Unavailable' })
        })
        await expect(wrappedFetch(`${LISTEN_BASE}?VER=8&RID=rpc&SID=${OLD_LISTEN_SID}&AID=5&t=1`)).rejects.toThrow('network down')
        await expect(wrappedFetch(`${WRITE_BASE}?VER=8&RID=50&SID=${OLD_WRITE_SID}&AID=2&t=1`, { method: 'POST' })).rejects.toThrow(/fetch failed: 503/)
        await wrappedFetch(`${WRITE_BASE}?VER=8&RID=51&SID=${OLD_WRITE_SID}&TYPE=terminate`, { method: 'POST' })

        clock.advance(WAKE_NUDGE_RESTART_MS)
        await flushMicrotasks()

        clock.advance(500)
        trace.onServerReceipt(4, false)
        clock.advance(4)
        trace.onServerApplied(4, true)
        clock.advance(6)
        wakeRead.resolve()
        await flushMicrotasks()
      },
      expectedLines: [
        `wake1 v=${BASE_TIME + 30_010} r=0 a=3510 s=3500 p=3504 k=m end=ok sh=0 pl=mac st=u w=- pr=0 iw=- ch=LGlse:1,WPls5x:1,WPts2:1`,
      ],
    },
    {
      name: 'fast return (<3s) and fast rejection (<3s) emit zero lines; slow hide and slow err each emit one line',
      env: { shell: true, platform: 'iPhone', standalone: false },
      async run({ clock, trace, nudge, registerWake, wrappedFetch, setFetchHandler, setLockSnap }) {
        setLockSnap({ ownHeld: true, otherHeld: 0, otherPending: 0 })
        setFetchHandler(async () => new Response('ok', { status: 200 }))
        await wrappedFetch(`${LISTEN_BASE}?VER=8&RID=rpc&SID=${OLD_LISTEN_SID}&AID=0&t=1`)

        trace.onVisibility(true)
        clock.advance(25_000)
        const r1 = deferred<void>()
        trace.onVisibility(false)
        registerWake(clock.now(), clock.now(), 25_000, r1.promise, true)
        clock.advance(500)
        r1.resolve()
        await flushMicrotasks()

        trace.onVisibility(true)
        clock.advance(25_000)
        const r2 = deferred<void>()
        trace.onVisibility(false)
        registerWake(clock.now(), clock.now(), 25_000, r2.promise, true)
        clock.advance(1_000)
        r2.reject({ code: 'unavailable' })
        await flushMicrotasks()

        trace.onVisibility(true)
        clock.advance(25_000)
        const v3 = clock.now()
        const r3 = deferred<void>()
        trace.onVisibility(false)
        registerWake(v3, v3, 25_000, r3.promise, true)
        clock.advance(WAKE_NUDGE_RESTART_MS)
        await flushMicrotasks()
        clock.advance(2_000)
        trace.onVisibility(true)
        nudge.cancel()
        r3.resolve()
        await flushMicrotasks()

        clock.advance(25_000)
        const v4 = clock.now()
        const r4 = deferred<void>()
        trace.onVisibility(false)
        registerWake(v4, v4, 25_000, r4.promise, true)
        clock.advance(WAKE_NUDGE_RESTART_MS)
        await flushMicrotasks()
        clock.advance(1_200)
        r4.reject({ code: 'unavailable' })
        await flushMicrotasks()
      },
      expectedLines: [
        `wake1 v=${BASE_TIME + 76_500} r=0 a=- s=- p=- k=- end=hide sh=1 pl=iph st=0 w=1 pr=0 iw=- ch=-`,
        `wake1 v=${BASE_TIME + 106_500} r=0 a=4200 s=- p=- k=- end=err sh=1 pl=iph st=0 w=1 pr=0 iw=- ch=-`,
      ],
    },
  ]

  for (const tc of REPLAY_CASES) {
    const clock = makeFakeClock(BASE_TIME)
    const lines: string[] = []
    let pushPending = false
    let lockSnap: { ownHeld: boolean; otherHeld: number; otherPending: number } | null = null
    let fetchHandler: (url: string, init?: unknown) => Promise<Response> = async () => new Response('ok', { status: 200 })

    const trace = createWakeTrace({
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      warn: line => lines.push(line),
      env: () => tc.env,
    })!

    const nudge = createWakeNudgeRunner({
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      restartFacts: () => ({
        phoneApp: tc.env.platform === 'iPhone',
        restartOn: false,
        visible: true,
        online: true,
        sinceRestartMs: Infinity,
        serverOpsInFlight: pushPending ? 1 : 0,
        hiddenOwes: false,
        recovering: false,
      }),
      alone: () => {
        const q = Promise.resolve(lockSnap)
        const res = q.then(wakeNudgeAloneFromLocks)
        trace.onLockQuery(q)
        return res
      },
      onSlow: () => trace.onSlow(pushPending),
      onRecord: () => {},
      onRestart: () => {},
    })

    const registerWake = (visAt: number, readAt: number, hiddenMs: number, read: Promise<unknown>, allowRestart: boolean) => {
      if (ROUTE_WAKE_ORDER === 'runner_first') {
        nudge.start(hiddenMs, read, allowRestart)
        trace.onWakeStart(visAt, readAt, read)
      } else {
        trace.onWakeStart(visAt, readAt, read)
        nudge.start(hiddenMs, read, allowRestart)
      }
    }

    const { wrappedFetch } = buildRouteFetchWrapper({
      rawFetch: (input, init) => fetchHandler(typeof input === 'string' ? input : String(input), init),
      href: 'https://mind.page/',
      usingEmulators: false,
      wakeTrace: trace,
    })

    await tc.run({
      clock,
      trace,
      nudge,
      registerWake,
      wrappedFetch,
      setFetchHandler: fn => {
        fetchHandler = fn
      },
      setPushProfilePending: v => {
        pushPending = v
      },
      setLockSnap: snap => {
        lockSnap = snap
      },
    })

    expect(lines, tc.name).toEqual(tc.expectedLines)
    for (const line of lines) {
      assertValidWakeLine(line, [OLD_LISTEN_SID, NEW_LISTEN_SID, OLD_WRITE_SID, 'firestore.googleapis.com', 'http'])
    }
    expect(clock.pendingTimers(), `${tc.name}: no leaked trace deadline timer`).toBe(0)
  }

  // Registration-order boundaries (reviewer's table): sink costs 1 ms on fake clock;
  // route must register wakeNudge.start before wakeTrace.onWakeStart so 3,249 ms and 59,999 ms match trace-off
  const runBoundary = async (resolveAtMs: number, withTrace: boolean) => {
    const clock = makeFakeClock(BASE_TIME)
    const lines: string[] = []
    let latestMeasure: WakeNudgeMeasure | null = null
    const pendingWrites = deferred<void>()
    const trace = withTrace
      ? createWakeTrace({
          now: clock.now,
          setTimer: clock.setTimer,
          clearTimer: clock.clearTimer,
          warn: line => {
            clock.setNow(clock.now() + 1)
            lines.push(line)
          },
          env: () => ({ shell: true, platform: 'iPhone', standalone: false }),
        })!
      : null
    const nudge = createWakeNudgeRunner({
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      restartFacts: () => ({
        phoneApp: true,
        restartOn: false,
        visible: true,
        online: true,
        sinceRestartMs: Infinity,
        serverOpsInFlight: 0,
        hiddenOwes: false,
        recovering: false,
      }),
      alone: () => {
        const q = Promise.resolve({ ownHeld: true, otherHeld: 0, otherPending: 0 })
        const res = q.then(wakeNudgeAloneFromLocks)
        trace?.onLockQuery(q)
        return res
      },
      waitForPendingWrites: () => pendingWrites.promise,
      onSlow: () => trace?.onSlow(false),
      onRecord: () => {},
      onMeasure: m => {
        latestMeasure = m
      },
      onRestart: () => {},
    })

    const wakeRead = deferred<void>()
    const visAt = clock.now()
    if (!trace) {
      nudge.start(30_000, wakeRead.promise, true)
    } else if (ROUTE_WAKE_ORDER === 'runner_first') {
      nudge.start(30_000, wakeRead.promise, true)
      trace.onWakeStart(visAt, visAt, wakeRead.promise)
    } else {
      trace.onWakeStart(visAt, visAt, wakeRead.promise)
      nudge.start(30_000, wakeRead.promise, true)
    }
    clock.advance(WAKE_NUDGE_RESTART_MS)
    await flushMicrotasks()
    clock.advance(resolveAtMs - WAKE_NUDGE_RESTART_MS)
    wakeRead.resolve()
    await flushMicrotasks()
    return { measure: latestMeasure as WakeNudgeMeasure | null, lines }
  }

  // Boundary 1: read resolves at 3,249 ms (dry pending-writes wait started at 3,000 ms)
  const off3249 = await runBoundary(3_249, false)
  const on3249 = await runBoundary(3_249, true)
  expect(off3249.measure?.dry).toEqual({ trigger: 'timer', outcome: 'answered_first', ms: 249 })
  expect(on3249.measure?.dry, '3,249 ms dry outcome unchanged by 1 ms trace sink').toEqual(off3249.measure?.dry)
  expect(on3249.measure?.late).toEqual({ outcome: 'ok', ms: 3_249 })
  expect(on3249.lines.length).toBe(1)
  assertValidWakeLine(on3249.lines[0])

  // Boundary 2: read resolves at 59,999 ms (late timeout boundary at 60,000 ms)
  const off59999 = await runBoundary(59_999, false)
  const on59999 = await runBoundary(59_999, true)
  expect(off59999.measure?.late).toEqual({ outcome: 'ok', ms: 59_999 })
  expect(on59999.measure?.late, '59,999 ms late outcome unchanged by 1 ms trace sink').toEqual(off59999.measure?.late)
  expect(on59999.lines.length).toBe(1)
  assertValidWakeLine(on59999.lines[0])

  // Boundary 3 (deferred lock at +59,001 ms -> resolves at +60,000 ms ahead of withheld deadline timer):
  // lock observer must not emit synchronously and advance the clock past the 1,000 ms alone timeout
  const runDeferredLockBoundary = async (withTrace: boolean) => {
    const clock = makeFakeClock(BASE_TIME)
    const lines: string[] = []
    let latestMeasure: WakeNudgeMeasure | null = null
    let waitCalls = 0
    const lockQuery = deferred<{ ownHeld: boolean; otherHeld: number; otherPending: number } | null>()
    const trace = withTrace
      ? createWakeTrace({
          now: clock.now,
          setTimer: clock.setTimer,
          clearTimer: clock.clearTimer,
          warn: line => {
            clock.setNow(clock.now() + 1)
            lines.push(line)
          },
          env: () => ({ shell: true, platform: 'iPhone', standalone: false }),
        })!
      : null
    const nudge = createWakeNudgeRunner({
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      restartFacts: () => ({
        phoneApp: true,
        restartOn: false,
        visible: true,
        online: true,
        sinceRestartMs: Infinity,
        serverOpsInFlight: 0,
        hiddenOwes: false,
        recovering: false,
      }),
      alone: () => {
        const res = lockQuery.promise.then(wakeNudgeAloneFromLocks)
        trace?.onLockQuery(lockQuery.promise)
        return res
      },
      waitForPendingWrites: () => {
        waitCalls++
        return Promise.resolve()
      },
      onSlow: () => trace?.onSlow(false),
      onRecord: () => {},
      onMeasure: m => {
        latestMeasure = m
      },
      onRestart: () => {},
    })

    const wakeRead = deferred<void>()
    const visAt = clock.now()
    if (!trace) {
      nudge.start(30_000, wakeRead.promise, true)
    } else if (ROUTE_WAKE_ORDER === 'runner_first') {
      nudge.start(30_000, wakeRead.promise, true)
      trace.onWakeStart(visAt, visAt, wakeRead.promise)
    } else {
      trace.onWakeStart(visAt, visAt, wakeRead.promise)
      nudge.start(30_000, wakeRead.promise, true)
    }
    clock.advance(59_001)
    clock.setNow(BASE_TIME + 60_000)
    lockQuery.resolve({ ownHeld: true, otherHeld: 0, otherPending: 0 })
    await flushMicrotasks()
    const beforeTimer = { waitCalls, dry: (latestMeasure as WakeNudgeMeasure | null)?.dry, linesCount: lines.length }
    clock.advance(0)
    await flushMicrotasks()
    return { beforeTimer, lines, pendingTimers: clock.pendingTimers() }
  }

  const offLock = await runDeferredLockBoundary(false)
  const onLock = await runDeferredLockBoundary(true)
  expect(offLock.beforeTimer).toEqual({
    waitCalls: 1,
    dry: { trigger: 'timer', outcome: 'restart', ms: 999 },
    linesCount: 0,
  })
  expect(
    onLock.beforeTimer,
    'deferred lock at +60,000 ms keeps 999 ms age, calls pending-writes check, and reaches dry restart before deadline timer'
  ).toEqual(offLock.beforeTimer)
  expect(onLock.lines.length, 'already-armed deadline timer emits one line on advance(0)').toBe(1)
  expect(onLock.lines[0]).toContain(' end=lim ')
  expect(onLock.lines[0]).toContain(' w=- ')
  assertValidWakeLine(onLock.lines[0])
})

test('bounds: 6-line cap per document, point-of-use 60s limit (including late iw), end date at setup AND sink, overflow < 200 chars', async () => {
  // 1. Cap at WAKE_TRACE_MAX_LINES (6) per document, including when sink throws on one line
  {
    const clock = makeFakeClock(Date.parse('2026-12-25T10:00:00Z'))
    const lines: string[] = []
    let throwOnce = true
    const trace = createWakeTrace({
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      warn: line => {
        lines.push(line)
        if (throwOnce) {
          throwOnce = false
          throw new Error('sink boom')
        }
      },
      env: () => ({ shell: false, platform: 'iPhone', standalone: true }),
    })!

    for (let i = 0; i < WAKE_TRACE_MAX_LINES + 3; i++) {
      trace.onVisibility(true)
      clock.advance(25_000)
      const r = deferred<void>()
      trace.onVisibility(false)
      trace.onWakeStart(clock.now(), clock.now(), r.promise)
      clock.advance(3_000)
      trace.onSlow(false)
      clock.advance(1_000)
      r.resolve()
      await flushMicrotasks()
    }
    expect(lines.length, 'exactly 6 lines emitted per document').toBe(WAKE_TRACE_MAX_LINES)
    expect(
      trace.onFetchStart(
        new URL(`${PROD_FIRESTORE_ORIGIN}/google.firestore.v1.Firestore/Listen/channel?SID=s1&AID=0`),
        'GET',
        false
      ),
      'fetch observer returns null after 6-line cap'
    ).toBeNull()
    expect(clock.pendingTimers(), 'no timer armed after cap').toBe(0)
  }

  // 2. End date enforced at setup (returns null at and after WAKE_TRACE_END_MS)
  for (const startWall of [WAKE_TRACE_END_MS, WAKE_TRACE_END_MS + 60_000]) {
    const clock = makeFakeClock(startWall)
    const trace = createWakeTrace({
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      warn: () => {},
      env: () => ({ shell: true, platform: 'iPhone', standalone: false }),
    })
    expect(trace, `null at setup wall=${startWall}`).toBeNull()
  }

  // 3. End date enforced IMMEDIATELY BEFORE each sink call (setup BEFORE end date, sink AT or AFTER end date)
  for (const sinkWall of [WAKE_TRACE_END_MS, WAKE_TRACE_END_MS + 1]) {
    let wall = WAKE_TRACE_END_MS - 10_000
    const clock = makeFakeClock(10_000)
    const lines: string[] = []
    const trace = createWakeTrace({
      now: clock.now,
      wallNow: () => wall,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      warn: line => lines.push(line),
      env: () => ({ shell: true, platform: 'iPhone', standalone: false }),
    })!
    expect(trace, 'active at setup before end date').not.toBeNull()
    const r = deferred<void>()
    trace.onWakeStart(clock.now(), clock.now(), r.promise)
    clock.advance(3_000)
    trace.onSlow(false)
    wall = sinkWall
    clock.advance(1_000)
    r.resolve()
    await flushMicrotasks()
    expect(lines, `zero lines emitted when wall=${sinkWall} at sink`).toEqual([])
    expect(
      trace.onFetchStart(
        new URL(`${PROD_FIRESTORE_ORIGIN}/google.firestore.v1.Firestore/Listen/channel?SID=s1&AID=0`),
        'GET',
        false
      ),
      'fetch observer disabled after crossing end date'
    ).toBeNull()
  }

  // 4. Positive control: sink 1 ms BEFORE end date still emits
  {
    let wall = WAKE_TRACE_END_MS - 10_000
    const clock = makeFakeClock(10_000)
    const lines: string[] = []
    const trace = createWakeTrace({
      now: clock.now,
      wallNow: () => wall,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      warn: line => lines.push(line),
      env: () => ({ shell: true, platform: 'iPhone', standalone: false }),
    })!
    const r = deferred<void>()
    trace.onWakeStart(clock.now(), clock.now(), r.promise)
    clock.advance(3_000)
    trace.onSlow(false)
    wall = WAKE_TRACE_END_MS - 1
    clock.advance(1_000)
    r.resolve()
    await flushMicrotasks()
    expect(lines.length, 'emits 1 line at WAKE_TRACE_END_MS - 1').toBe(1)
    assertValidWakeLine(lines[0])
  }

  // 5. Point-of-use 60s limit on late fetch response AND late iw fulfillment when timer ran late
  {
    const clock = makeFakeClock(Date.parse('2026-12-25T10:00:00Z'))
    const lines: string[] = []
    const trace = createWakeTrace({
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      warn: line => lines.push(line),
      env: () => ({ shell: false, platform: 'iPhone', standalone: true }),
    })!
    const r = deferred<void>()
    trace.onWakeStart(clock.now(), clock.now(), r.promise)
    const h = trace.onFetchStart(
      new URL(`${PROD_FIRESTORE_ORIGIN}/google.firestore.v1.Firestore/Listen/channel?RID=1&SID=s1&AID=2`),
      'POST',
      false
    )
    clock.advance(3_000)
    trace.onSlow(false)
    const instWrite = deferred<void>()
    trace.onInstanceWrite(instWrite.promise)
    // Jump clock past 60s WITHOUT firing the timer first
    clock.setNow(clock.now() + WAKE_TRACE_LIMIT_MS)
    instWrite.resolve()
    await flushMicrotasks()
    h?.onResponse(200)
    r.resolve()
    await flushMicrotasks()
    expect(lines.length).toBe(1)
    expect(lines[0]).toContain(' a=- s=- p=- k=- end=lim ')
    expect(lines[0]).toContain(' iw=p ch=LPlnu:1')
    assertValidWakeLine(lines[0])
  }

  // 6. Late ordered apply after 60s limit closes as `lim` with `p=-`, preserving earlier `a` and `s`
  {
    const clock = makeFakeClock(Date.parse('2026-12-25T10:00:00Z'))
    const lines: string[] = []
    const trace = createWakeTrace({
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      warn: line => lines.push(line),
      env: () => ({ shell: true, platform: 'iPhone', standalone: false }),
    })!
    const r = deferred<void>()
    trace.onWakeStart(clock.now(), clock.now(), r.promise)
    clock.advance(3_000)
    trace.onSlow(false)
    clock.advance(56_990)
    trace.onServerReceipt(5, true)
    clock.advance(5)
    r.resolve()
    await flushMicrotasks()
    expect(lines.length, 'still waiting for in-flight apply inside 60s limit').toBe(0)
    clock.setNow(clock.now() + 15)
    trace.onServerApplied(5, true)
    expect(lines.length).toBe(1)
    expect(lines[0]).toContain(' a=59995 s=59990 p=- k=c end=lim ')
    assertValidWakeLine(lines[0])
  }

  // 7. Overflow truncation keeps line <= 199 chars with iw present, preserves Listen same-session 400 first, passes sanitizeText unchanged
  {
    const clock = makeFakeClock(WAKE_TRACE_END_MS - 100_000)
    const lines: string[] = []
    const trace = createWakeTrace({
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      warn: line => lines.push(line),
      env: () => ({ shell: true, platform: 'iPhone', standalone: true }),
    })!
    trace.onFetchStart(
      new URL(`${PROD_FIRESTORE_ORIGIN}/google.firestore.v1.Firestore/Listen/channel?RID=rpc&SID=s-same&AID=0`),
      'GET',
      false
    )
    trace.onFetchStart(
      new URL(`${PROD_FIRESTORE_ORIGIN}/google.firestore.v1.Firestore/Write/channel?RID=rpc&SID=w-same&AID=0`),
      'GET',
      false
    )
    trace.onVisibility(true)
    clock.advance(25_000)
    const r = deferred<void>()
    trace.onVisibility(false)
    trace.onWakeStart(clock.now(), clock.now(), r.promise)
    clock.advance(3_000)
    trace.onSlow(true)
    trace.onLockQuery(Promise.resolve({ ownHeld: true, otherHeld: 200, otherPending: 0 }))
    await flushMicrotasks()
    const instWrite = deferred<void>()
    trace.onInstanceWrite(instWrite.promise)
    clock.advance(1_500)
    instWrite.resolve()
    await flushMicrotasks()

    for (const chan of ['Write', 'Listen']) {
      for (const method of ['POST', 'GET']) {
        for (const q of [
          'RID=rpc&SID=s-same&AID=4',
          'RID=rpc&SID=w-same&AID=4',
          'RID=rpc&SID=new-sid&AID=0',
          'RID=1&SID=new-sid&TYPE=terminate',
        ]) {
          for (const st of [200, 400, 403, 503]) {
            const url = new URL(`${PROD_FIRESTORE_ORIGIN}/google.firestore.v1.Firestore/${chan}/channel?${q}`)
            trace.onFetchStart(url, method, false)?.onResponse(st)
          }
        }
      }
    }
    clock.advance(55_000)
    trace.onServerReceipt(1, true)
    trace.onServerApplied(1, true)
    r.resolve()
    await flushMicrotasks()

    expect(lines.length).toBe(1)
    assertValidWakeLine(lines[0])
    expect(lines[0]).toContain(' w=99 pr=1 iw=4500 ch=LGls400:')
    expect(lines[0]).toMatch(/,\+\d+$/)
  }

  // 8. End date re-checked AFTER env() and formatting, immediately before debiting cap and calling sink
  {
    let wall = WAKE_TRACE_END_MS - 1
    const clock = makeFakeClock(10_000)
    const lines: string[] = []
    const trace = createWakeTrace({
      now: clock.now,
      wallNow: () => wall,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      warn: line => lines.push(line),
      env: () => {
        wall = WAKE_TRACE_END_MS
        return { shell: true, platform: 'iPhone', standalone: false }
      },
    })!
    const r = deferred<void>()
    trace.onWakeStart(clock.now(), clock.now(), r.promise)
    clock.advance(3_000)
    trace.onSlow(false)
    clock.advance(500)
    r.resolve()
    await flushMicrotasks()
    expect(lines, 'must not emit at exact WAKE_TRACE_END_MS when wall advances during env()').toEqual([])
  }

  // 9. Expired open page stops classifying URLs and retaining fresh SIDs in onFetchStart
  {
    let wall = WAKE_TRACE_END_MS - 5_000
    const clock = makeFakeClock(10_000)
    const lines: string[] = []
    const trace = createWakeTrace({
      now: clock.now,
      wallNow: () => wall,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      warn: line => lines.push(line),
      env: () => ({ shell: false, platform: 'iPhone', standalone: true }),
    })!
    wall = WAKE_TRACE_END_MS
    let touchedParams = 0
    const url = new URL(`${PROD_FIRESTORE_ORIGIN}/google.firestore.v1.Firestore/Listen/channel?RID=rpc&SID=fresh-exp&AID=0`)
    const origParams = url.searchParams
    Object.defineProperty(url, 'searchParams', {
      get() {
        touchedParams++
        return origParams
      },
    })
    expect(trace.onFetchStart(url, 'GET', false), 'returns null once expired').toBeNull()
    expect(touchedParams, 'does not classify URL params after expiry').toBe(0)
    // Sticky disable: even if wall clock steps backward, no SID retained and no trace starts
    wall = WAKE_TRACE_END_MS - 1_000
    trace.onVisibility(true)
    const r = deferred<void>()
    trace.onVisibility(false)
    trace.onWakeStart(clock.now(), clock.now(), r.promise)
    clock.advance(3_000)
    trace.onSlow(false)
    clock.advance(500)
    r.resolve()
    await flushMicrotasks()
    expect(lines).toEqual([])
  }
})

test('throwing sink or observer never disrupts wakeNudge decisions', async () => {
  const clock = makeFakeClock(Date.parse('2026-12-25T10:00:00Z'))
  const recorded: Array<{ outcome: string; reason?: string }> = []
  let restarted = 0
  const nudge = createWakeNudgeRunner({
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    restartFacts: () => ({
      phoneApp: true,
      restartOn: true,
      visible: true,
      online: true,
      sinceRestartMs: Infinity,
      serverOpsInFlight: 0,
      hiddenOwes: false,
      recovering: false,
    }),
    alone: async () => 'alone',
    onSlow: () => {
      throw new Error('observer boom')
    },
    onRecord: facts => recorded.push({ outcome: facts.outcome, reason: facts.reason }),
    onRestart: () => {
      restarted++
    },
  })

  const r = deferred<void>()
  nudge.start(30_000, r.promise, true)
  clock.advance(WAKE_NUDGE_RESTART_MS)
  await flushMicrotasks()
  expect(recorded).toEqual([{ outcome: 'restart', reason: undefined }])
  expect(restarted).toBe(1)
})

test('differential proof: route window.fetch wrapper returns and throws identically with trace attached or throwing sink/observer', async () => {
  const TOKEN_BODY_FRESH = 'grant_type=refresh_token&refresh_token=tok-live'
  const TOKEN_BODY_STALE = 'grant_type=refresh_token&refresh_token=tok-stale'
  const AUTH_OK_400_BODY = JSON.stringify({ error: { code: 400, message: 'TOKEN_EXPIRED' } })
  const AUTH_QUOTA_400_BODY = JSON.stringify({ error: { code: 400, message: 'QUOTA_EXCEEDED' } })

  type GenCase = {
    name: string
    usingEmulators: boolean
    makeInput: () => unknown
    init?: Record<string, unknown>
    mode: 'resp' | 'reject' | 'text-throws'
    status?: number
    statusText?: string
    body?: string
    err?: unknown
    proxySecret?: string | null
  }

  const cases: GenCase[] = []
  for (const usingEmulators of [false, true]) {
    const origin = usingEmulators ? EMULATOR_FIRESTORE_ORIGIN : PROD_FIRESTORE_ORIGIN
    for (const chan of ['Listen', 'Write'] as const) {
      for (const method of ['GET', 'POST', 'PUT'] as const) {
        for (const query of [
          'VER=8&RID=123',
          'VER=8&RID=rpc&SID=sid-same&AID=0&t=1',
          'VER=8&RID=rpc&SID=sid-same&AID=4&t=2',
          'VER=8&RID=rpc&SID=sid-new&AID=0&AID=1',
          'VER=8&RID=rpc&SID=&AID=0',
          'VER=8&RID=55&SID=sid-same&TYPE=terminate',
        ]) {
          for (const outcome of [
            { tag: '200', mode: 'resp' as const, status: 200, body: 'ok' },
            { tag: '400', mode: 'resp' as const, status: 400, body: 'Unknown SID' },
            { tag: '503', mode: 'resp' as const, status: 503, body: 'busy' },
            { tag: 'rej', mode: 'reject' as const, err: new TypeError('offline') },
          ]) {
            const url = `${origin}/google.firestore.v1.Firestore/${chan}/channel?${query}`
            cases.push({
              name: `emu=${usingEmulators} ${chan} ${method} ${query} ${outcome.tag}`,
              usingEmulators,
              makeInput: () => (method === 'GET' ? url : new Request(url, { method })),
              init: method === 'PUT' ? { method: 'PUT' } : undefined,
              mode: outcome.mode,
              status: outcome.status,
              statusText: outcome.status === 200 ? 'OK' : 'Err',
              body: outcome.body,
              err: outcome.err,
            })
          }
        }
      }
    }
  }

  cases.push(
    {
      name: 'prod auth lookup TOKEN_EXPIRED 400 passes through',
      usingEmulators: false,
      makeInput: () => `${PROD_IDENTITY_TOOLKIT_ORIGIN}/v1/accounts:lookup?key=k`,
      init: { method: 'POST', body: '{}' },
      mode: 'resp',
      status: 400,
      body: AUTH_OK_400_BODY,
    },
    {
      name: 'prod auth token fresh TOKEN_EXPIRED 400 passes through',
      usingEmulators: false,
      makeInput: () => `${PROD_SECURE_TOKEN_ORIGIN}/v1/token?key=k`,
      init: { method: 'POST', body: TOKEN_BODY_FRESH },
      mode: 'resp',
      status: 400,
      body: AUTH_OK_400_BODY,
    },
    {
      name: 'prod auth token stale TOKEN_EXPIRED 400 stays thrown',
      usingEmulators: false,
      makeInput: () => `${PROD_SECURE_TOKEN_ORIGIN}/v1/token?key=k`,
      init: { method: 'POST', body: TOKEN_BODY_STALE },
      mode: 'resp',
      status: 400,
      body: AUTH_OK_400_BODY,
    },
    {
      name: 'emulator auth lookup QUOTA_EXCEEDED 400 stays thrown',
      usingEmulators: true,
      makeInput: () => `${EMULATOR_AUTH_ORIGIN}/identitytoolkit.googleapis.com/v1/accounts:lookup?key=k`,
      init: { method: 'POST', body: '{}' },
      mode: 'resp',
      status: 400,
      body: AUTH_QUOTA_400_BODY,
    },
    {
      name: 'same-origin /proxy/ attaches secret and throws on 418',
      usingEmulators: true,
      makeInput: () => '/proxy/https://example.test/data',
      init: { method: 'GET' },
      mode: 'resp',
      status: 418,
      statusText: 'Teapot',
      body: 'short',
      proxySecret: 'proxy-secret-abc',
    },
    {
      name: 'non-channel 204 returns unread',
      usingEmulators: false,
      makeInput: () => 'https://mind.page/api/ping',
      mode: 'resp',
      status: 204,
      statusText: 'No Content',
    },
    {
      name: 'custom toString URL',
      usingEmulators: false,
      makeInput: () => {
        const u = new URL(`${PROD_FIRESTORE_ORIGIN}/google.firestore.v1.Firestore/Listen/channel?RID=rpc&SID=s&AID=0`)
        u.toString = () => 'https://mind.page/other'
        return u
      },
      mode: 'resp',
      status: 400,
      body: 'custom',
    },
    {
      name: 'non-Error rejection preserved identically',
      usingEmulators: false,
      makeInput: () => `${PROD_FIRESTORE_ORIGIN}/google.firestore.v1.Firestore/Listen/channel?RID=rpc&SID=sid-same&AID=4`,
      mode: 'reject',
      err: 'raw-string-rejection',
    },
    {
      name: 'resp.text() throwing falls back to (no body)',
      usingEmulators: false,
      makeInput: () => `${PROD_FIRESTORE_ORIGIN}/google.firestore.v1.Firestore/Listen/channel?RID=rpc&SID=sid-same&AID=4`,
      mode: 'text-throws',
      status: 500,
      statusText: 'Server Error',
    }
  )

  type RunResult = {
    ok: boolean
    status?: number
    body?: string
    sameRespObj?: boolean
    errMsg?: string
    errBody?: string
    errSame?: boolean
    seenProxyHeader: string | null
  }

  const runVariant = async (
    c: GenCase,
    variant: 'baseline' | 'traced' | 'throwing-sink' | 'throwing-observer'
  ): Promise<RunResult> => {
    const href = c.usingEmulators ? 'http://localhost:3110/' : 'https://mind.page/'
    let madeResp: Response | null = null
    let seenProxyHeader: string | null = null
    const rawFetch = async (_input: unknown, init?: unknown) => {
      const h = (init as { headers?: Headers } | undefined)?.headers
      seenProxyHeader = h instanceof Headers ? h.get('X-MindPage-Proxy-Secret') : null
      if (c.mode === 'reject') throw c.err
      if (c.mode === 'text-throws') {
        madeResp = {
          ok: false,
          status: c.status ?? 500,
          statusText: c.statusText ?? 'Err',
          text: async () => {
            throw new Error('stream read boom')
          },
        } as unknown as Response
        return madeResp
      }
      const status = c.status ?? 200
      madeResp = new Response(status === 204 ? null : (c.body ?? ''), { status, statusText: c.statusText ?? '' })
      return madeResp
    }

    let wakeTraceArg: {
      onFetchStart: (target: URL | null, method: string, usingEmulators: boolean) => WakeTraceFetchHandle | null
    } | null = null

    if (variant === 'traced' || variant === 'throwing-sink') {
      const clock = makeFakeClock(Date.parse('2026-12-25T10:00:00Z'))
      const trace = createWakeTrace({
        now: clock.now,
        setTimer: clock.setTimer,
        clearTimer: clock.clearTimer,
        warn: () => {
          if (variant === 'throwing-sink') throw new Error('warn sink boom')
        },
        env: () => ({ shell: true, platform: 'iPhone', standalone: false }),
      })!
      const preOrigin = c.usingEmulators ? EMULATOR_FIRESTORE_ORIGIN : PROD_FIRESTORE_ORIGIN
      trace.onFetchStart(
        new URL(`${preOrigin}/google.firestore.v1.Firestore/Listen/channel?RID=rpc&SID=sid-same&AID=0`),
        'GET',
        c.usingEmulators
      )
      trace.onVisibility(true)
      const r = deferred<void>()
      trace.onWakeStart(clock.now(), clock.now(), r.promise)
      clock.advance(3_000)
      trace.onSlow(false)
      if (variant === 'throwing-sink') {
        const origStart = trace.onFetchStart
        wakeTraceArg = {
          onFetchStart(target, method, emu) {
            const h = origStart(target, method, emu)
            if (!h) return null
            return {
              onResponse(status) {
                clock.setNow(clock.now() + WAKE_TRACE_LIMIT_MS)
                h.onResponse(status)
              },
              onReject() {
                clock.setNow(clock.now() + WAKE_TRACE_LIMIT_MS)
                h.onReject()
              },
            }
          },
        }
      } else {
        wakeTraceArg = trace
      }
    } else if (variant === 'throwing-observer') {
      wakeTraceArg = {
        onFetchStart() {
          throw new Error('observer start boom')
        },
      }
    }

    const { wrappedFetch } = buildRouteFetchWrapper({
      rawFetch,
      href,
      usingEmulators: c.usingEmulators,
      wakeTrace: wakeTraceArg,
      proxySecret: c.proxySecret ?? null,
    })

    try {
      const resp = await wrappedFetch(c.makeInput(), c.init)
      return {
        ok: true,
        status: resp.status,
        body: resp.status === 204 ? '' : await resp.text(),
        sameRespObj: resp === madeResp,
        seenProxyHeader,
      }
    } catch (e: unknown) {
      const eo = e as { message?: string; body?: string; resp?: Response } | null
      return {
        ok: false,
        errMsg: eo && typeof eo === 'object' && 'message' in eo ? eo.message : String(e),
        errBody: eo && typeof eo === 'object' && 'body' in eo ? eo.body : undefined,
        errSame: c.mode === 'reject' ? e === c.err : eo?.resp === madeResp,
        seenProxyHeader,
      }
    }
  }

  for (const c of cases) {
    const base = await runVariant(c, 'baseline')
    for (const v of ['traced', 'throwing-sink', 'throwing-observer'] as const) {
      const got = await runVariant(c, v)
      expect(got, `${c.name} [${v}]`).toEqual(base)
    }
  }

  {
    const baseResp = new Response('ok-body', { status: 200 })
    const { wrappedFetch } = buildRouteFetchWrapper({
      rawFetch: async () => baseResp,
      href: 'https://mind.page/',
      usingEmulators: false,
      wakeTrace: {
        onFetchStart: () => ({
          onResponse: () => {
            throw new Error('onResponse boom')
          },
          onReject: () => {
            throw new Error('onReject boom')
          },
        }),
      },
    })
    const got = await wrappedFetch(
      `${PROD_FIRESTORE_ORIGIN}/google.firestore.v1.Firestore/Listen/channel?RID=rpc&SID=s&AID=4`
    )
    expect(got, 'throwing onResponse leaves returned Response identical').toBe(baseResp)
  }
  {
    const err = new TypeError('net-fail')
    const { wrappedFetch } = buildRouteFetchWrapper({
      rawFetch: async () => {
        throw err
      },
      href: 'https://mind.page/',
      usingEmulators: false,
      wakeTrace: {
        onFetchStart: () => ({
          onResponse: () => {},
          onReject: () => {
            throw new Error('onReject boom')
          },
        }),
      },
    })
    const caught = await wrappedFetch(
      `${PROD_FIRESTORE_ORIGIN}/google.firestore.v1.Firestore/Listen/channel?RID=rpc&SID=s&AID=4`
    ).catch(e => e)
    expect(caught, 'throwing onReject rethrows the exact original error').toBe(err)
  }
})

test('edge cases: throwing sink directly, null lock sample, failed apply, offline/cancel close, backward clock', async () => {
  for (const mode of ['ok', 'lim', 'hide', 'off', 'can'] as const) {
    const clock = makeFakeClock(Date.parse('2026-12-25T10:00:00Z'))
    let warnCalls = 0
    const trace = createWakeTrace({
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      warn: () => {
        warnCalls++
        throw new Error(`direct sink boom (${mode})`)
      },
      env: () => ({ shell: true, platform: 'iPhone', standalone: false }),
    })!
    const r = deferred<void>()
    trace.onWakeStart(clock.now(), clock.now(), r.promise)
    clock.advance(3_000)
    trace.onSlow(false)
    if (mode === 'ok') {
      clock.advance(500)
      r.resolve()
      await flushMicrotasks()
    } else if (mode === 'lim') {
      clock.advance(WAKE_TRACE_LIMIT_MS - 3_000)
    } else if (mode === 'hide') {
      clock.advance(500)
      trace.onVisibility(true)
    } else if (mode === 'off') {
      clock.advance(500)
      trace.onCancel('off')
    } else {
      clock.advance(500)
      trace.onCancel('can')
    }
    expect(warnCalls, `sink called once without throwing (${mode})`).toBe(1)
  }

  {
    const clock = makeFakeClock(Date.parse('2026-12-25T10:00:00Z'))
    const lines: string[] = []
    const trace = createWakeTrace({
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      warn: line => lines.push(line),
      env: () => ({ shell: false, platform: 'iPad', standalone: false }),
    })!
    const r = deferred<void>()
    trace.onWakeStart(clock.now(), clock.now(), r.promise)
    clock.advance(3_000)
    trace.onSlow(false)
    trace.onLockQuery(Promise.resolve(null))
    await flushMicrotasks()
    clock.advance(1_000)
    trace.onServerReceipt(9, true)
    clock.advance(5)
    r.resolve()
    await flushMicrotasks()
    expect(lines.length, 'waits for receipt 9 settlement').toBe(0)
    clock.advance(10)
    trace.onServerApplied(9, false)
    expect(lines.length).toBe(1)
    expect(lines[0]).toContain(' a=4005 s=4000 p=- k=c end=ok sh=0 pl=ipa st=0 w=u pr=0 iw=- ch=-')
    assertValidWakeLine(lines[0])
  }

  {
    const clock = makeFakeClock(Date.parse('2026-12-25T10:00:00Z'))
    const lines: string[] = []
    const trace = createWakeTrace({
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      warn: line => lines.push(line),
      env: () => ({ shell: false, platform: 'Linux x86_64', standalone: undefined }),
    })!
    const start = clock.now()
    const r = deferred<void>()
    trace.onWakeStart(start, start, r.promise)
    clock.advance(3_000)
    trace.onSlow(false)
    clock.setNow(start - 5_000)
    r.resolve()
    await flushMicrotasks()
    expect(lines.length).toBe(1)
    expect(lines[0]).toContain(' r=0 a=- s=- p=- k=- end=ok sh=0 pl=lin st=u w=- pr=0 iw=- ch=-')
    assertValidWakeLine(lines[0])
  }
})

test('post-limit precedence: every event as FIRST event after 60s limit closes with end=lim and excludes post-limit samples', async () => {
  const BASE = Date.parse('2026-12-25T10:00:00Z')
  const LISTEN_URL = `${PROD_FIRESTORE_ORIGIN}/google.firestore.v1.Firestore/Listen/channel?RID=rpc&SID=s1&AID=4`

  type PostLimitCase = {
    name: string
    skipPreSlow?: boolean
    setup?: (ctx: {
      clock: FakeClock
      trace: NonNullable<ReturnType<typeof createWakeTrace<number>>>
      read: ReturnType<typeof deferred<void>>
    }) => Promise<Record<string, unknown>>
    trigger: (ctx: {
      clock: FakeClock
      trace: NonNullable<ReturnType<typeof createWakeTrace<number>>>
      read: ReturnType<typeof deferred<void>>
      bag: Record<string, unknown>
      lines: string[]
    }) => Promise<void>
    assertLine: (line: string) => void
  }

  const cases: PostLimitCase[] = [
    {
      name: 'hide (onVisibility(true)) first after 60s -> end=lim',
      async trigger({ trace }) {
        trace.onVisibility(true)
      },
      assertLine: l => expect(l).toContain(' end=lim '),
    },
    {
      name: 'offline (onCancel(off)) first after 60s -> end=lim',
      async trigger({ trace }) {
        trace.onCancel('off')
      },
      assertLine: l => expect(l).toContain(' end=lim '),
    },
    {
      name: 'cancel (onCancel(can)) first after 60s -> end=lim',
      async trigger({ trace }) {
        trace.onCancel('can')
      },
      assertLine: l => expect(l).toContain(' end=lim '),
    },
    {
      name: 'replacement wake (onWakeStart) first after 60s -> end=lim',
      async trigger({ clock, trace }) {
        const r2 = deferred<void>()
        trace.onWakeStart(clock.now(), clock.now(), r2.promise)
      },
      assertLine: l => expect(l).toContain(' end=lim '),
    },
    {
      name: 'read ok first after 60s -> end=lim, a=-',
      async trigger({ read }) {
        read.resolve()
        await flushMicrotasks()
      },
      assertLine: l => expect(l).toContain(' a=- s=- p=- k=- end=lim '),
    },
    {
      name: 'read err first after 60s -> end=lim, a=-',
      async trigger({ read }) {
        read.reject({ code: 'unavailable' })
        await flushMicrotasks()
      },
      assertLine: l => expect(l).toContain(' a=- s=- p=- k=- end=lim '),
    },
    {
      name: 'first onSlow(true) at +61s -> end=lim, pr=- (post-limit pr=1 excluded)',
      skipPreSlow: true,
      async trigger({ clock, trace }) {
        clock.setNow(BASE + 61_000)
        trace.onSlow(true)
      },
      assertLine: l => {
        expect(l).toContain(' end=lim ')
        expect(l).toContain(' pr=- ')
      },
    },
    {
      name: 'first onSlow(false) at +61s -> end=lim, pr=- (post-limit pr=0 excluded)',
      skipPreSlow: true,
      async trigger({ clock, trace }) {
        clock.setNow(BASE + 61_000)
        trace.onSlow(false)
      },
      assertLine: l => {
        expect(l).toContain(' end=lim ')
        expect(l).toContain(' pr=- ')
      },
    },
    {
      name: 'onInstanceWrite issued first after 60s -> end=lim, iw=-',
      async trigger({ trace }) {
        const w = deferred<void>()
        trace.onInstanceWrite(w.promise)
      },
      assertLine: l => {
        expect(l).toContain(' end=lim ')
        expect(l).toContain(' iw=- ')
      },
    },
    {
      name: 'in-flight onInstanceWrite resolves first after 60s -> end=lim, iw=p',
      async setup({ trace }) {
        const w = deferred<void>()
        trace.onInstanceWrite(w.promise)
        return { w }
      },
      async trigger({ bag }) {
        ;(bag.w as ReturnType<typeof deferred<void>>).resolve()
        await flushMicrotasks()
      },
      assertLine: l => {
        expect(l).toContain(' end=lim ')
        expect(l).toContain(' iw=p ')
      },
    },
    {
      name: 'in-flight onInstanceWrite rejects first after 60s -> end=lim, iw=p',
      async setup({ trace }) {
        const w = deferred<void>()
        trace.onInstanceWrite(w.promise)
        return { w }
      },
      async trigger({ bag }) {
        ;(bag.w as ReturnType<typeof deferred<void>>).reject(new Error('late fail'))
        await flushMicrotasks()
      },
      assertLine: l => {
        expect(l).toContain(' end=lim ')
        expect(l).toContain(' iw=p ')
      },
    },
    {
      name: 'onLockQuery issued first after 60s -> ignored, deadline timer emits end=lim, w=-',
      async trigger({ clock, trace, lines }) {
        trace.onLockQuery(Promise.resolve({ ownHeld: true, otherHeld: 2, otherPending: 0 }))
        await flushMicrotasks()
        expect(lines.length, 'late onLockQuery issue stays side-effect-free until deadline timer').toBe(0)
        clock.advance(0)
      },
      assertLine: l => {
        expect(l).toContain(' end=lim ')
        expect(l).toContain(' w=- ')
      },
    },
    {
      name: 'in-flight onLockQuery resolves first after 60s -> ignored, deadline timer emits end=lim, w=-',
      async setup({ trace }) {
        const q = deferred<{ ownHeld: boolean; otherHeld: number; otherPending: number } | null>()
        trace.onLockQuery(q.promise)
        return { q }
      },
      async trigger({ clock, bag, lines }) {
        ;(bag.q as ReturnType<typeof deferred<{ ownHeld: boolean; otherHeld: number; otherPending: number } | null>>).resolve({
          ownHeld: true,
          otherHeld: 3,
          otherPending: 0,
        })
        await flushMicrotasks()
        expect(lines.length, 'late onLockQuery resolution stays side-effect-free until deadline timer').toBe(0)
        clock.advance(0)
      },
      assertLine: l => {
        expect(l).toContain(' end=lim ')
        expect(l).toContain(' w=- ')
      },
    },
    {
      name: 'onServerReceipt first after 60s -> end=lim, s=- k=-',
      async trigger({ trace }) {
        trace.onServerReceipt(11, true)
      },
      assertLine: l => expect(l).toContain(' a=- s=- p=- k=- end=lim '),
    },
    {
      name: 'onFetchStart first after 60s -> end=lim, ch=-',
      async trigger({ trace }) {
        expect(trace.onFetchStart(new URL(LISTEN_URL), 'GET', false)).toBeNull()
      },
      assertLine: l => {
        expect(l).toContain(' end=lim ')
        expect(l).toContain(' ch=-')
      },
    },
    {
      name: 'in-flight fetch onResponse first after 60s -> end=lim, keeps pending u:1',
      async setup({ trace }) {
        const h = trace.onFetchStart(new URL(LISTEN_URL), 'GET', false)
        return { h }
      },
      async trigger({ bag }) {
        ;(bag.h as WakeTraceFetchHandle).onResponse(200)
      },
      assertLine: l => {
        expect(l).toContain(' end=lim ')
        expect(l).toContain(' ch=LGlnu:1')
      },
    },
    {
      name: 'in-flight fetch onReject first after 60s -> end=lim, keeps pending u:1',
      async setup({ trace }) {
        const h = trace.onFetchStart(new URL(LISTEN_URL), 'GET', false)
        return { h }
      },
      async trigger({ bag }) {
        ;(bag.h as WakeTraceFetchHandle).onReject()
      },
      assertLine: l => {
        expect(l).toContain(' end=lim ')
        expect(l).toContain(' ch=LGlnu:1')
      },
    },
    {
      name: 'hide first after 60s while waiting for ordered apply -> end=lim, preserves a and s',
      async setup({ clock, trace, read }) {
        clock.advance(55_000)
        trace.onServerReceipt(12, true)
        clock.advance(10)
        read.resolve()
        await flushMicrotasks()
        return {}
      },
      async trigger({ trace }) {
        trace.onVisibility(true)
      },
      assertLine: l => expect(l).toContain(' a=58010 s=58000 p=- k=c end=lim '),
    },
  ]

  for (const tc of cases) {
    const clock = makeFakeClock(BASE)
    const lines: string[] = []
    const trace = createWakeTrace({
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      warn: line => lines.push(line),
      env: () => ({ shell: true, platform: 'iPhone', standalone: false }),
    })!
    const read = deferred<void>()
    trace.onWakeStart(clock.now(), clock.now(), read.promise)
    if (!tc.skipPreSlow) {
      clock.advance(3_000)
      trace.onSlow(false)
    }
    const bag = (await tc.setup?.({ clock, trace, read })) ?? {}
    // Jump past 60s limit WITHOUT firing the deadline timer
    clock.setNow(BASE + WAKE_TRACE_LIMIT_MS + 1)
    await tc.trigger({ clock, trace, read, bag, lines })
    expect(lines.length, `${tc.name}: emits 1 line`).toBe(1)
    tc.assertLine(lines[0])
    assertValidWakeLine(lines[0])
  }
})

test('source attribution: w bound to issuing wake (no cross-wake leak, no post-answer, u when ownHeld=false) and iw backward-clock sentinel', async () => {
  const BASE = Date.parse('2026-12-25T10:00:00Z')

  // 1. Stale lock query from wake A resolving after wake B starts must NOT credit wake B
  {
    const clock = makeFakeClock(BASE)
    const lines: string[] = []
    const trace = createWakeTrace({
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      warn: line => lines.push(line),
      env: () => ({ shell: true, platform: 'iPhone', standalone: false }),
    })!
    const readA = deferred<void>()
    trace.onWakeStart(clock.now(), clock.now(), readA.promise)
    clock.advance(3_000)
    trace.onSlow(false)
    const lockA = deferred<{ ownHeld: boolean; otherHeld: number; otherPending: number } | null>()
    trace.onLockQuery(lockA.promise)
    clock.advance(500)
    trace.onVisibility(true)

    clock.advance(25_000)
    const readB = deferred<void>()
    trace.onVisibility(false)
    trace.onWakeStart(clock.now(), clock.now(), readB.promise)
    clock.advance(3_000)
    trace.onSlow(false)
    // Resolve wake A's query while wake B (which made no query) is active
    lockA.resolve({ ownHeld: true, otherHeld: 8, otherPending: 0 })
    await flushMicrotasks()
    clock.advance(500)
    readB.resolve()
    await flushMicrotasks()

    expect(lines.length).toBe(2)
    expect(lines[0], 'wake A had no resolved lock at hide').toContain(' end=hide sh=1 pl=iph st=0 w=- ')
    expect(lines[1], 'wake B must not inherit wake A stale lock w=9').toContain(' end=ok sh=1 pl=iph st=0 w=- ')
    assertValidWakeLine(lines[0])
    assertValidWakeLine(lines[1])
  }

  // 2. Post-answer lock query discarded; ownHeld=false with otherHeld=1 reports w=u (not w=1)
  {
    const clock = makeFakeClock(BASE)
    const lines: string[] = []
    const trace = createWakeTrace({
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      warn: line => lines.push(line),
      env: () => ({ shell: false, platform: 'iPhone', standalone: true }),
    })!

    // Case 2a: post-answer lock query while waiting on ordered apply
    const r1 = deferred<void>()
    trace.onWakeStart(clock.now(), clock.now(), r1.promise)
    clock.advance(3_000)
    trace.onSlow(false)
    const q1 = deferred<{ ownHeld: boolean; otherHeld: number; otherPending: number } | null>()
    trace.onLockQuery(q1.promise)
    clock.advance(500)
    trace.onServerReceipt(1, true)
    clock.advance(5)
    r1.resolve()
    await flushMicrotasks()
    q1.resolve({ ownHeld: true, otherHeld: 4, otherPending: 0 })
    await flushMicrotasks()
    clock.advance(5)
    trace.onServerApplied(1, true)
    expect(lines.length).toBe(1)
    expect(lines[0], 'post-answer lock result discarded').toContain(' w=- ')

    // Case 2b: ownHeld=false with otherHeld=1 -> w=u (never indistinguishable from solo w=1)
    const r2 = deferred<void>()
    trace.onWakeStart(clock.now(), clock.now(), r2.promise)
    clock.advance(3_000)
    trace.onSlow(false)
    trace.onLockQuery(Promise.resolve({ ownHeld: false, otherHeld: 1, otherPending: 0 }))
    await flushMicrotasks()
    clock.advance(500)
    r2.resolve()
    await flushMicrotasks()
    expect(lines.length).toBe(2)
    expect(lines[1], 'absent own lock prints w=u even with otherHeld=1').toContain(' w=u ')

    // Case 2c: rejected lock query -> w=u
    const r3 = deferred<void>()
    trace.onWakeStart(clock.now(), clock.now(), r3.promise)
    clock.advance(3_000)
    trace.onSlow(false)
    trace.onLockQuery(Promise.reject(new Error('locks denied')))
    await flushMicrotasks()
    clock.advance(500)
    r3.resolve()
    await flushMicrotasks()
    expect(lines.length).toBe(3)
    expect(lines[2], 'rejected lock query prints w=u').toContain(' w=u ')
    for (const l of lines) assertValidWakeLine(l)
  }

  // 3. iw backward-clock fulfillment keeps distinct internal sentinel so a second rejected write cannot overwrite it with iw=e
  {
    const clock = makeFakeClock(BASE)
    const lines: string[] = []
    const trace = createWakeTrace({
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      warn: line => lines.push(line),
      env: () => ({ shell: true, platform: 'iPhone', standalone: false }),
    })!
    const start = clock.now()
    const r = deferred<void>()
    trace.onWakeStart(start, start, r.promise)
    clock.advance(3_000)
    trace.onSlow(false)
    const w1 = deferred<void>()
    trace.onInstanceWrite(w1.promise)
    // Clock steps backward when w1 fulfills -> untimeable fulfillment (must not reset to unseen '-')
    clock.setNow(start - 500)
    w1.resolve()
    await flushMicrotasks()
    // Clock recovers and a second write is issued and rejects
    clock.setNow(start + 4_000)
    const w2 = deferred<void>()
    void w2.promise.catch(() => {})
    trace.onInstanceWrite(w2.promise)
    w2.reject(new Error('second write failed'))
    await flushMicrotasks()
    clock.advance(500)
    r.resolve()
    await flushMicrotasks()

    expect(lines.length).toBe(1)
    expect(lines[0], 'first untimeable fulfillment prints iw=- and is not overwritten by second write rejection').toContain(
      ' iw=- '
    )
    assertValidWakeLine(lines[0])
  }
})

test('refusal bucket LGls400: exact Listen GET RID=rpc matching SID positive decimal AID non-terminate; five negatives excluded', async () => {
  const BASE = Date.parse('2026-12-25T10:00:00Z')
  const LISTEN = `${PROD_FIRESTORE_ORIGIN}/google.firestore.v1.Firestore/Listen/channel`
  const SID = 'sid_exact_bucket_test_1'

  const runCase = async (urls: Array<{ url: string; method?: string }>) => {
    const clock = makeFakeClock(BASE)
    const lines: string[] = []
    const trace = createWakeTrace({
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      warn: line => lines.push(line),
      env: () => ({ shell: true, platform: 'iPhone', standalone: false }),
    })!
    // Seed pre-hide Listen session
    trace.onFetchStart(new URL(`${LISTEN}?RID=rpc&SID=${SID}&AID=0`), 'GET', false)?.onResponse(200)
    trace.onVisibility(true)
    clock.advance(25_000)
    const r = deferred<void>()
    trace.onVisibility(false)
    trace.onWakeStart(clock.now(), clock.now(), r.promise)
    for (const item of urls) {
      trace.onFetchStart(new URL(item.url), item.method ?? 'GET', false)?.onResponse(400)
    }
    clock.advance(3_000)
    trace.onSlow(false)
    clock.advance(500)
    r.resolve()
    await flushMicrotasks()
    expect(lines.length).toBe(1)
    assertValidWakeLine(lines[0], [SID])
    return lines[0]
  }

  // Five reviewer negatives on Listen GET with matching SID -> ZERO qualify for LGls400
  const fiveNegatives = [
    { label: 'missing AID', url: `${LISTEN}?RID=rpc&SID=${SID}` },
    { label: 'duplicate AID', url: `${LISTEN}?RID=rpc&SID=${SID}&AID=4&AID=5` },
    { label: 'nonnumeric AID', url: `${LISTEN}?RID=rpc&SID=${SID}&AID=abc` },
    { label: 'negative AID', url: `${LISTEN}?RID=rpc&SID=${SID}&AID=-4` },
    { label: 'positive AID with RID=123', url: `${LISTEN}?RID=123&SID=${SID}&AID=4` },
  ]
  for (const neg of fiveNegatives) {
    const line = await runCase([{ url: neg.url }])
    expect(line, `${neg.label} must not enter LGls400`).not.toContain('LGls400')
    expect(line, `${neg.label} lands in LGos400:1`).toContain('ch=LGos400:1')
  }
  const combinedNegLine = await runCase(fiveNegatives.map(n => ({ url: n.url })))
  expect(combinedNegLine, 'all five negatives together still produce zero LGls400').not.toContain('LGls400')
  expect(combinedNegLine).toContain('ch=LGos400:5')

  // Additional edge negatives: leading-zero AID, duplicate RID, missing RID, AID=0, terminate, duplicate/empty SID, POST
  const edgeLine = await runCase([
    { url: `${LISTEN}?RID=rpc&SID=${SID}&AID=01` },
    { url: `${LISTEN}?RID=rpc&RID=rpc&SID=${SID}&AID=4` },
    { url: `${LISTEN}?SID=${SID}&AID=4` },
    { url: `${LISTEN}?RID=rpc&SID=${SID}&AID=0` },
    { url: `${LISTEN}?RID=rpc&SID=${SID}&AID=4&TYPE=terminate` },
    { url: `${LISTEN}?RID=rpc&SID=${SID}&SID=${SID}&AID=4` },
    { url: `${LISTEN}?RID=rpc&SID=&AID=4` },
    { url: `${LISTEN}?RID=rpc&SID=${SID}&AID=4`, method: 'POST' },
  ])
  expect(edgeLine, 'none of the edge negatives enter LGls400').not.toContain('LGls400')
  expect(edgeLine).toContain('LGis400:1')
  expect(edgeLine).toContain('LGts400:1')
  expect(edgeLine).toContain('LGos400:3')
  expect(edgeLine).toContain('LPls400:1')
  expect(edgeLine).toContain('LGon400:2')

  // Positive control: exact Listen GET, single RID=rpc, single matching nonempty SID, single positive decimal AID, non-terminate
  const posLine = await runCase([{ url: `${LISTEN}?RID=rpc&SID=${SID}&AID=4` }])
  expect(posLine).toContain('ch=LGls400:1')
})

test('privacy & sanitizer: emitted line never contains session ID, URL, host, query, or exception text and passes sanitizeText unchanged', async () => {
  const clock = makeFakeClock(Date.parse('2026-12-25T10:00:00Z'))
  const lines: string[] = []
  const SECRET_SID = 'SID_PRIVATE_TOKEN_8877665544'
  const SECRET_NEW_SID = 'SID_PRIVATE_NEW_1122334455'
  const LISTEN_URL = `${PROD_FIRESTORE_ORIGIN}/google.firestore.v1.Firestore/Listen/channel`

  const trace = createWakeTrace({
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    warn: line => lines.push(line),
    env: () => ({ shell: true, platform: 'iPhone', standalone: false }),
  })!
  const { wrappedFetch } = buildRouteFetchWrapper({
    rawFetch: async url => {
      const s = String(url)
      if (s.includes('AID=4')) return new Response('secret body payload', { status: 400 })
      if (s.includes('AID=5')) throw new Error('secret exception text https://evil.test/?tok=abc')
      return new Response('ok', { status: 200 })
    },
    href: 'https://mind.page/',
    usingEmulators: false,
    wakeTrace: trace,
  })

  await wrappedFetch(`${LISTEN_URL}?VER=8&RID=rpc&SID=${SECRET_SID}&AID=0&t=1`)
  trace.onVisibility(true)
  clock.advance(30_000)
  const r = deferred<void>()
  trace.onVisibility(false)
  trace.onWakeStart(clock.now(), clock.now(), r.promise)
  await expect(wrappedFetch(`${LISTEN_URL}?VER=8&RID=rpc&SID=${SECRET_SID}&AID=4&t=1`)).rejects.toThrow()
  await expect(wrappedFetch(`${LISTEN_URL}?VER=8&RID=rpc&SID=${SECRET_NEW_SID}&AID=5&t=1`)).rejects.toThrow()
  clock.advance(3_000)
  trace.onSlow(false)
  clock.advance(500)
  r.resolve()
  await flushMicrotasks()

  expect(lines.length).toBe(1)
  const line = lines[0]
  assertValidWakeLine(line, [
    SECRET_SID,
    SECRET_NEW_SID,
    'firestore.googleapis.com',
    'http',
    'https',
    'Listen',
    'secret',
    'evil.test',
    'tok=abc',
    '?',
    '/',
  ])
})
