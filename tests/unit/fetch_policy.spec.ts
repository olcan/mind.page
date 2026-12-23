import { expect, test } from '@playwright/test'
import { isEmulatorLocation } from '../../src/e2e_lanes.js'
import { initializeApp, deleteApp } from 'firebase/app'
import { FetchProvider, connectAuthEmulator, inMemoryPersistence, initializeAuth, signInWithCustomToken } from '@firebase/auth/internal'
import {
  AUTH_REFUSAL_MAX_BYTES,
  EMULATOR_AUTH_ORIGIN,
  EMULATOR_FIRESTORE_ORIGIN,
  PROD_FIRESTORE_ORIGIN,
  PROD_IDENTITY_TOOLKIT_ORIGIN,
  PROD_SECURE_TOKEN_ORIGIN,
  isAuthRefreshTokenFresh,
  matchAuthRefusalTarget,
  maybePassThroughAuthRefusal,
  parseFetchTarget,
  resolveFetchMethod,
  shouldPassThroughFetchError,
} from '../../src/fetch_policy.js'

const BASE_PROD = 'https://mind.page/'
const BASE_EMU = 'http://localhost:3110/'
const PROD_LISTEN = 'https://firestore.googleapis.com/google.firestore.v1.Firestore/Listen/channel?VER=8&RID=rpc&SID=sid-1&AID=0&CI=0&TYPE=xmlhttp&t=1'
const PROD_WRITE = `${PROD_FIRESTORE_ORIGIN}/google.firestore.v1.Firestore/Write/channel?VER=8&RID=rpc&SID=sid-2&AID=0&CI=0&TYPE=xmlhttp&t=1`
const EMU_LISTEN = `${EMULATOR_FIRESTORE_ORIGIN}/google.firestore.v1.Firestore/Listen/channel?VER=8&RID=rpc&SID=sid-3&AID=0&CI=0&TYPE=xmlhttp&t=1`
const EMU_WRITE = `${EMULATOR_FIRESTORE_ORIGIN}/google.firestore.v1.Firestore/Write/channel?VER=8&RID=rpc&SID=sid-4&AID=0&CI=0&TYPE=xmlhttp&t=1`

type PolicyCase = {
  name: string
  input: unknown
  init?: { method?: unknown } | null
  baseHref?: string
  status?: number
  usingEmulators?: boolean
  expected: boolean
}

const CASES: PolicyCase[] = [
  // Passed through: all three input forms, both paths, both configured origins
  { name: 'prod Listen initial GET 400 (string)', input: PROD_LISTEN, expected: true },
  { name: 'prod Write initial GET 400 (URL)', input: new URL(PROD_WRITE), expected: true },
  {
    name: 'emulator Listen initial GET 400 (Request)',
    input: new Request(EMU_LISTEN, { method: 'GET' }),
    baseHref: BASE_EMU,
    usingEmulators: true,
    expected: true,
  },
  {
    name: 'emulator Write initial GET 400 (string)',
    input: EMU_WRITE,
    baseHref: BASE_EMU,
    usingEmulators: true,
    expected: true,
  },
  // Method handling: init.method decides over Request.method; POST stays wrapped
  {
    name: 'Request POST overridden by init GET passes',
    input: new Request(PROD_LISTEN, { method: 'POST' }),
    init: { method: 'get' },
    expected: true,
  },
  {
    name: 'Request GET overridden by init POST stays thrown',
    input: new Request(PROD_LISTEN, { method: 'GET' }),
    init: { method: 'POST' },
    expected: false,
  },
  {
    name: 'Request POST without init override stays thrown',
    input: new Request(PROD_WRITE, { method: 'POST' }),
    expected: false,
  },
  {
    name: 'init { method: null } is not an absent override',
    input: PROD_LISTEN,
    init: { method: null },
    expected: false,
  },
  {
    name: 'SID-less open POST stays thrown',
    input: new Request(`${PROD_FIRESTORE_ORIGIN}/google.firestore.v1.Firestore/Write/channel?VER=8&RID=12345`, {
      method: 'POST',
    }),
    expected: false,
  },
  // Non-400 status stays thrown
  { name: 'initial GET 503 stays thrown', input: PROD_LISTEN, status: 503, expected: false },
  // AID / SID / RID / termination boundaries
  {
    name: 'later AID=1 400 stays thrown',
    input: `${PROD_FIRESTORE_ORIGIN}/google.firestore.v1.Firestore/Write/channel?RID=rpc&SID=sid-1&AID=1&TYPE=xmlhttp`,
    expected: false,
  },
  {
    name: 'non-literal AID=00 400 stays thrown',
    input: `${PROD_FIRESTORE_ORIGIN}/google.firestore.v1.Firestore/Write/channel?RID=rpc&SID=sid-1&AID=00&TYPE=xmlhttp`,
    expected: false,
  },
  {
    name: 'duplicate AID (0 and 1) stays thrown',
    input: `${PROD_FIRESTORE_ORIGIN}/google.firestore.v1.Firestore/Write/channel?RID=rpc&SID=sid-1&AID=0&AID=1&TYPE=xmlhttp`,
    expected: false,
  },
  {
    name: 'missing AID stays thrown',
    input: `${PROD_FIRESTORE_ORIGIN}/google.firestore.v1.Firestore/Listen/channel?RID=rpc&SID=sid-1&TYPE=xmlhttp`,
    expected: false,
  },
  {
    name: 'missing SID stays thrown',
    input: `${PROD_FIRESTORE_ORIGIN}/google.firestore.v1.Firestore/Listen/channel?RID=rpc&AID=0&TYPE=xmlhttp`,
    expected: false,
  },
  {
    name: 'empty SID stays thrown',
    input: `${PROD_FIRESTORE_ORIGIN}/google.firestore.v1.Firestore/Listen/channel?RID=rpc&SID=&AID=0&TYPE=xmlhttp`,
    expected: false,
  },
  {
    name: 'numeric RID stays thrown',
    input: `${PROD_FIRESTORE_ORIGIN}/google.firestore.v1.Firestore/Listen/channel?RID=12345&SID=sid-1&AID=0`,
    expected: false,
  },
  {
    name: 'POST termination stays thrown',
    input: new Request(`${PROD_FIRESTORE_ORIGIN}/google.firestore.v1.Firestore/Write/channel?RID=12346&SID=sid-1&TYPE=terminate`, {
      method: 'POST',
    }),
    expected: false,
  },
  {
    name: 'GET termination with RID=rpc and AID=0 stays thrown',
    input: `${PROD_FIRESTORE_ORIGIN}/google.firestore.v1.Firestore/Write/channel?RID=rpc&SID=sid-1&AID=0&TYPE=terminate`,
    expected: false,
  },
  // Configured origin, scheme, host, port, and credentials
  { name: 'emulator origin rejected in production mode', input: EMU_LISTEN, usingEmulators: false, expected: false },
  {
    name: 'production origin rejected in emulator mode',
    input: PROD_LISTEN,
    baseHref: BASE_EMU,
    usingEmulators: true,
    expected: false,
  },
  {
    name: 'wrong scheme (http on prod host) stays thrown',
    input: `http://firestore.googleapis.com/google.firestore.v1.Firestore/Listen/channel?RID=rpc&SID=sid-1&AID=0`,
    expected: false,
  },
  {
    name: 'wrong host (lookalike domain) stays thrown',
    input: `https://firestore.googleapis.com.evil.test/google.firestore.v1.Firestore/Listen/channel?RID=rpc&SID=sid-1&AID=0`,
    expected: false,
  },
  {
    name: 'wrong host (localhost vs 127.0.0.1 in emulator mode) stays thrown',
    input: `http://localhost:8080/google.firestore.v1.Firestore/Listen/channel?RID=rpc&SID=sid-1&AID=0`,
    baseHref: BASE_EMU,
    usingEmulators: true,
    expected: false,
  },
  {
    name: 'wrong port stays thrown',
    input: `https://firestore.googleapis.com:8443/google.firestore.v1.Firestore/Listen/channel?RID=rpc&SID=sid-1&AID=0`,
    expected: false,
  },
  {
    name: 'credentials in URL stay thrown',
    input: `https://user:pass@firestore.googleapis.com/google.firestore.v1.Firestore/Listen/channel?RID=rpc&SID=sid-1&AID=0`,
    expected: false,
  },
  // Nearby paths, local proxy, non-channel, malformed input
  {
    name: 'nearby path (REST :commit) stays thrown',
    input: `${PROD_FIRESTORE_ORIGIN}/v1/projects/olcanswiki/databases/(default)/documents:commit?RID=rpc&SID=sid-1&AID=0`,
    expected: false,
  },
  {
    name: 'nearby channel path with trailing slash stays thrown',
    input: `${PROD_FIRESTORE_ORIGIN}/google.firestore.v1.Firestore/Listen/channel/?RID=rpc&SID=sid-1&AID=0`,
    expected: false,
  },
  {
    name: 'local /proxy/ URL naming Firestore host stays thrown',
    input: `/proxy/${PROD_LISTEN}`,
    baseHref: BASE_EMU,
    usingEmulators: true,
    expected: false,
  },
  {
    name: 'malformed URL input fails closed',
    input: 'http://[::1',
    expected: false,
  },
  {
    name: 'unstringifiable input fails closed',
    input: {
      toString() {
        throw new Error('boom')
      },
    },
    expected: false,
  },
]

test('fetch policy table: initial Listen/Write backchannel GET 400 only', () => {
  for (const c of CASES) {
    const target = parseFetchTarget(c.input, c.baseHref ?? BASE_PROD)
    const method = resolveFetchMethod(c.input, c.init)
    const got = shouldPassThroughFetchError(target, method, c.status ?? 400, c.usingEmulators ?? false)
    expect(got, c.name).toBe(c.expected)
  }
})

test('parseFetchTarget snapshots a mutable URL and follows URL custom stringification', () => {
  const mutable = new URL(PROD_WRITE)
  const snapshot = parseFetchTarget(mutable, BASE_PROD)
  mutable.searchParams.set('AID', '9')
  mutable.pathname = '/other'
  expect(shouldPassThroughFetchError(snapshot, 'GET', 400, false), 'snapshot keeps pre-await URL').toBe(true)
  expect(shouldPassThroughFetchError(parseFetchTarget(mutable, BASE_PROD), 'GET', 400, false), 'mutated URL rejected').toBe(
    false
  )
  // A URL whose toString() differs from .href must resolve via its string conversion (matching the
  // pre-change proxySecretFor and Request), never misdirecting a proxy secret or channel match
  const proxySpoof = new URL('/proxy/a', BASE_EMU)
  proxySpoof.toString = () => '/other'
  expect(parseFetchTarget(proxySpoof, BASE_EMU)?.pathname, 'custom toString wins over .href for proxy path').toBe('/other')
  const channelSpoof = new URL(PROD_WRITE)
  channelSpoof.toString = () => 'https://mind.page/other'
  expect(
    shouldPassThroughFetchError(parseFetchTarget(channelSpoof, BASE_PROD), 'GET', 400, false),
    'custom toString wins over .href for channel pass-through'
  ).toBe(false)
})

test('isEmulatorLocation shares host and lane-port rules', () => {
  expect(isEmulatorLocation('localhost', '3100')).toBe(true)
  expect(isEmulatorLocation('127.0.0.1', '3110')).toBe(true)
  expect(isEmulatorLocation('shared.localhost', '3100')).toBe(true)
  expect(isEmulatorLocation('localhost', '3000')).toBe(false)
  expect(isEmulatorLocation('mind.page', '3100')).toBe(false)
  expect(isEmulatorLocation('mind.page', '')).toBe(false)
})

const PROD_LOOKUP = 'https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=fake-key'
const PROD_TOKEN = 'https://securetoken.googleapis.com/v1/token?key=fake-key'
const EMU_LOOKUP = `${EMULATOR_AUTH_ORIGIN}/identitytoolkit.googleapis.com/v1/accounts:lookup?key=fake-key`
const EMU_TOKEN = `${EMULATOR_AUTH_ORIGIN}/securetoken.googleapis.com/v1/token?key=fake-key`

const jsonResp = (payload: unknown, headers: Record<string, string> = {}, status = 400) =>
  new Response(JSON.stringify(payload), {
    status,
    statusText: status === 400 ? 'Bad Request' : 'Error',
    headers: { 'content-type': 'application/json', ...headers },
  })

function makeChunkStream(
  chunks: Uint8Array[],
  opts: { onCancel?: () => unknown; failAt?: number } = {}
): { stream: ReadableStream<Uint8Array>; pulled: () => number; cancelled: () => boolean } {
  let i = 0
  let wasCancelled = false
  const stream = new ReadableStream<Uint8Array>({
    pull(ctrl) {
      if (opts.failAt !== undefined && i === opts.failAt) return ctrl.error(new Error('read failed'))
      if (i >= chunks.length) return ctrl.close()
      ctrl.enqueue(chunks[i++])
    },
    cancel() {
      wasCancelled = true
      return opts.onCancel?.() as Promise<void> | void
    },
  })
  return { stream, pulled: () => i, cancelled: () => wasCancelled }
}

const sliceChunks = (bytes: Uint8Array, size = 1024): Uint8Array[] => {
  const out: Uint8Array[] = []
  for (let off = 0; off < bytes.length; off += size) out.push(bytes.subarray(off, off + size))
  return out
}

test('matchAuthRefusalTarget: exact POST lookup/token on configured origin only', () => {
  const cases: [string, unknown, { method?: unknown } | null | undefined, boolean, 'lookup' | 'token' | null][] = [
    ['prod lookup POST (string)', PROD_LOOKUP, { method: 'POST' }, false, 'lookup'],
    ['prod lookup POST (URL)', new URL(PROD_LOOKUP), { method: 'post' }, false, 'lookup'],
    ['prod token POST (Request)', new Request(PROD_TOKEN, { method: 'POST' }), undefined, false, 'token'],
    ['emulator lookup POST', EMU_LOOKUP, { method: 'POST' }, true, 'lookup'],
    ['emulator token POST', EMU_TOKEN, { method: 'POST' }, true, 'token'],
    ['GET rejected on lookup', PROD_LOOKUP, { method: 'GET' }, false, null],
    ['Request POST overridden to GET rejected', new Request(PROD_TOKEN, { method: 'POST' }), { method: 'GET' }, false, null],
    ['Request GET overridden to POST matched', new Request(PROD_TOKEN, { method: 'GET' }), { method: 'POST' }, false, 'token'],
    ['emulator origin rejected in prod', EMU_LOOKUP, { method: 'POST' }, false, null],
    ['prod origin rejected in emulator', PROD_LOOKUP, { method: 'POST' }, true, null],
    ['wrong scheme rejected', 'http://identitytoolkit.googleapis.com/v1/accounts:lookup', { method: 'POST' }, false, null],
    ['wrong host rejected', 'http://localhost:9099/securetoken.googleapis.com/v1/token', { method: 'POST' }, true, null],
    ['URL credentials rejected', 'https://u:p@securetoken.googleapis.com/v1/token', { method: 'POST' }, false, null],
    ['local /proxy/ naming auth host rejected', `/proxy/${PROD_LOOKUP}`, { method: 'POST' }, true, null],
    ['signInWithIdp excluded', `${PROD_IDENTITY_TOOLKIT_ORIGIN}/v1/accounts:signInWithIdp?key=fake`, { method: 'POST' }, false, null],
    ['signInWithCustomToken excluded', `${PROD_IDENTITY_TOOLKIT_ORIGIN}/v1/accounts:signInWithCustomToken?key=fake`, { method: 'POST' }, false, null],
    ['projects config excluded', `${PROD_IDENTITY_TOOLKIT_ORIGIN}/v1/projects?key=fake`, { method: 'GET' }, false, null],
    ['trailing slash on token rejected', `${PROD_SECURE_TOKEN_ORIGIN}/v1/token/`, { method: 'POST' }, false, null],
  ]
  for (const [name, input, init, emu, expected] of cases) {
    const target = parseFetchTarget(input, emu ? BASE_EMU : BASE_PROD)
    expect(matchAuthRefusalTarget(target, resolveFetchMethod(input, init), emu), name).toBe(expected)
  }
})

test('isAuthRefreshTokenFresh: compares in memory, allows startup null only, and fails closed', () => {
  expect(isAuthRefreshTokenFresh('grant_type=refresh_token&refresh_token=tok-a', 'tok-a'), 'matching active token').toBe(true)
  expect(isAuthRefreshTokenFresh('grant_type=refresh_token&refresh_token=tok-a', 'tok-b'), 'stale token rejected').toBe(false)
  expect(isAuthRefreshTokenFresh('grant_type=refresh_token&refresh_token=tok-a', null), 'startup null currentUser').toBe(true)
  expect(isAuthRefreshTokenFresh('grant_type=refresh_token&refresh_token=tok-a', ''), 'empty current refreshToken rejected').toBe(false)
  expect(isAuthRefreshTokenFresh('grant_type=refresh_token&refresh_token=tok-a', undefined), 'undefined current rejected').toBe(false)
  expect(isAuthRefreshTokenFresh('grant_type=refresh_token', null), 'missing refresh_token').toBe(false)
  expect(isAuthRefreshTokenFresh('grant_type=refresh_token&refresh_token=', null), 'empty refresh_token').toBe(false)
  expect(isAuthRefreshTokenFresh('refresh_token=tok-a&refresh_token=tok-b', 'tok-a'), 'duplicate refresh_token').toBe(false)
  expect(isAuthRefreshTokenFresh(null, 'tok-a'), 'null body').toBe(false)
  expect(isAuthRefreshTokenFresh({ refresh_token: 'tok-a' }, 'tok-a'), 'non-string body').toBe(false)
})

test('maybePassThroughAuthRefusal: codes, statuses, needConfirmation, BOM, headers, freshness, and 8 KiB cap', async () => {
  const tokenBody = 'grant_type=refresh_token&refresh_token=tok-live'
  const liveToken = () => 'tok-live'

  for (const code of ['TOKEN_EXPIRED', 'USER_DISABLED', 'USER_NOT_FOUND']) {
    const rLookup = await maybePassThroughAuthRefusal(jsonResp({ error: { code: 400, message: `${code} : detail` } }), 'lookup', null)
    expect(rLookup, `lookup ${code}`).not.toBeNull()
    expect((await rLookup!.json()).error.message).toBe(`${code} : detail`)
    expect(await maybePassThroughAuthRefusal(jsonResp({ error: { code: 400, message: code } }), 'token', tokenBody, liveToken), `token ${code}`).not.toBeNull()
  }
  expect(await maybePassThroughAuthRefusal(jsonResp({ error: { code: 400, message: 'INVALID_REFRESH_TOKEN' } }), 'token', tokenBody, liveToken), 'INVALID_REFRESH_TOKEN passes on token').not.toBeNull()
  expect(await maybePassThroughAuthRefusal(jsonResp({ error: { code: 400, message: 'INVALID_REFRESH_TOKEN' } }), 'lookup', null), 'INVALID_REFRESH_TOKEN rejected on lookup').toBeNull()

  for (const msg of ['TOO_MANY_ATTEMPTS_TRY_LATER', 'QUOTA_EXCEEDED', 'INVALID_ID_TOKEN', 'CREDENTIAL_TOO_OLD_LOGIN_AGAIN', 'INTERNAL_ERROR', 'token_expired', ' TOKEN_EXPIRED ']) {
    expect(await maybePassThroughAuthRefusal(jsonResp({ error: { code: 400, message: msg } }), 'lookup', null), `lookup rejects ${msg}`).toBeNull()
    expect(await maybePassThroughAuthRefusal(jsonResp({ error: { code: 400, message: msg } }), 'token', tokenBody, liveToken), `token rejects ${msg}`).toBeNull()
  }
  for (const status of [401, 403, 429, 500, 503]) {
    expect(await maybePassThroughAuthRefusal(jsonResp({ error: { code: status, message: 'TOKEN_EXPIRED' } }, {}, status), 'token', tokenBody, liveToken), `status ${status}`).toBeNull()
  }
  expect(await maybePassThroughAuthRefusal(jsonResp({ error: { code: 400, message: 'TOKEN_EXPIRED' }, needConfirmation: false }), 'lookup', null), 'needConfirmation rejected').toBeNull()
  expect(await maybePassThroughAuthRefusal(new Response('not json', { status: 400 }), 'lookup', null), 'non-JSON rejected').toBeNull()
  expect(await maybePassThroughAuthRefusal(new Response(null, { status: 400 }), 'lookup', null), 'empty body rejected').toBeNull()

  // Freshness failures: stale token, missing getter, empty current token, throwing getter
  expect(await maybePassThroughAuthRefusal(jsonResp({ error: { code: 400, message: 'TOKEN_EXPIRED' } }), 'token', 'grant_type=refresh_token&refresh_token=tok-stale', liveToken), 'stale refresh token rejected').toBeNull()
  expect(await maybePassThroughAuthRefusal(jsonResp({ error: { code: 400, message: 'TOKEN_EXPIRED' } }), 'token', tokenBody), 'missing getter fails closed').toBeNull()
  expect(await maybePassThroughAuthRefusal(jsonResp({ error: { code: 400, message: 'TOKEN_EXPIRED' } }), 'token', tokenBody, () => ''), 'empty current token fails closed').toBeNull()
  expect(await maybePassThroughAuthRefusal(jsonResp({ error: { code: 400, message: 'TOKEN_EXPIRED' } }), 'token', tokenBody, () => { throw new Error('auth unavailable') }), 'throwing getter fails closed').toBeNull()

  // UTF-8 BOM accepted, stale encoding/length headers stripped, rebuilt body keeps exact byteLength (not 8192)
  const bomBytes = new Uint8Array([0xef, 0xbb, 0xbf, ...new TextEncoder().encode(JSON.stringify({ error: { code: 400, message: 'TOKEN_EXPIRED' } }))])
  const rebuilt = await maybePassThroughAuthRefusal(
    new Response(bomBytes, { status: 400, statusText: 'Bad Request', headers: { 'content-type': 'application/json', 'content-encoding': 'gzip', 'content-length': '12', 'x-keep': 'yes' } }),
    'lookup',
    null
  )
  expect(rebuilt, 'UTF-8 BOM accepted').not.toBeNull()
  expect([rebuilt!.headers.get('content-encoding'), rebuilt!.headers.get('content-length'), rebuilt!.headers.get('x-keep')]).toEqual([null, null, 'yes'])
  const rebuiltBuf = await rebuilt!.arrayBuffer()
  expect(rebuiltBuf.byteLength, 'filled view exact byteLength').toBe(bomBytes.byteLength)
  expect(JSON.parse(new TextDecoder('utf-8').decode(rebuiltBuf)).error.message).toBe('TOKEN_EXPIRED')

  // Size cap: exact 8192 passes; content-length shortcut pulls 0 chunks; decoded 8193 (even with small
  // declared content-length) cancels without awaiting never-settling or rejecting cancel; read error cancels
  const base = '{"error":{"code":400,"message":"TOKEN_EXPIRED"}}'
  const exactCap = new TextEncoder().encode(' '.repeat(AUTH_REFUSAL_MAX_BYTES - base.length) + base)
  expect(exactCap.byteLength).toBe(AUTH_REFUSAL_MAX_BYTES)
  expect(await maybePassThroughAuthRefusal(new Response(makeChunkStream(sliceChunks(exactCap, 512)).stream, { status: 400 }), 'lookup', null), 'exact 8192 decoded bytes passes').not.toBeNull()

  const clSrc = makeChunkStream(sliceChunks(new Uint8Array(20 * 1024)), { onCancel: () => Promise.reject(new Error('cancel err')) })
  expect(await maybePassThroughAuthRefusal(new Response(clSrc.stream, { status: 400, headers: { 'content-length': String(AUTH_REFUSAL_MAX_BYTES + 1) } }), 'lookup', null), 'content-length over cap fast-rejected').toBeNull()
  expect([clSrc.pulled(), clSrc.cancelled()], 'fast-reject pulls zero chunks and cancels').toEqual([0, true])

  const over8193 = new TextEncoder().encode(' '.repeat(AUTH_REFUSAL_MAX_BYTES + 1 - base.length) + base)
  const overSrc = makeChunkStream(sliceChunks(over8193, 1024), { onCancel: () => new Promise(() => {}) })
  expect(await maybePassThroughAuthRefusal(new Response(overSrc.stream, { status: 400, headers: { 'content-length': '64' } }), 'lookup', null), '8193 decoded bytes rejected despite small content-length and never-settling cancel').toBeNull()
  expect(overSrc.cancelled(), 'decoded oversize initiates cancel').toBe(true)

  const errSrc = makeChunkStream([new Uint8Array(16), new Uint8Array(16)], { failAt: 1, onCancel: () => Promise.reject(new Error('cancel err')) })
  expect(await maybePassThroughAuthRefusal(new Response(errSrc.stream, { status: 400 }), 'lookup', null), 'read error returns null').toBeNull()
})

test('SDK stale-refresh race: delayed /v1/token refusal for superseded refresh token keeps renewed session', async () => {
  const fakeJwt = (sub: string) => {
    const b64 = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url')
    const now = Math.floor(Date.now() / 1000)
    return `${b64({ alg: 'none', typ: 'JWT' })}.${b64({ sub, iat: now, exp: now + 3600 })}.sig`
  }
  let releaseStaleRefresh!: () => void
  const staleGate = new Promise<void>(resolve => { releaseStaleRefresh = resolve })
  let auth!: ReturnType<typeof initializeAuth>
  const app = initializeApp({ apiKey: 'fake-api-key', authDomain: 'example.test' }, `auth-race-${Date.now()}`)

  const wrappedFetch: typeof fetch = async (input, init) => {
    const target = parseFetchTarget(input, BASE_EMU)
    const method = resolveFetchMethod(input, init)
    const endpoint = matchAuthRefusalTarget(target, method, true)
    const reqBody = endpoint === 'token' && typeof init?.body === 'string' ? init.body : null
    let resp: Response
    if (target?.pathname === '/identitytoolkit.googleapis.com/v1/accounts:signInWithCustomToken') {
      resp = jsonResp({ idToken: fakeJwt('uid-race'), refreshToken: 'tok-old', expiresIn: '3600', localId: 'uid-race' }, {}, 200)
    } else if (target?.pathname === '/identitytoolkit.googleapis.com/v1/accounts:lookup') {
      resp = jsonResp({ users: [{ localId: 'uid-race', email: 'race@example.test' }] }, {}, 200)
    } else if (target?.pathname === '/securetoken.googleapis.com/v1/token') {
      await staleGate
      resp = jsonResp({ error: { code: 400, message: 'TOKEN_EXPIRED' } })
    } else {
      throw new Error(`unexpected URL ${target?.href}`)
    }
    if (!resp.ok) {
      if (endpoint && resp.status === 400) {
        const authResp = await maybePassThroughAuthRefusal(resp, endpoint, reqBody, () => {
          const u = auth.currentUser
          return u ? u.refreshToken : null
        })
        if (authResp) return authResp
      }
      throw new Error(`fetch failed: ${resp.status}`)
    }
    return resp
  }

  const prevFetch = FetchProvider.fetch()
  FetchProvider.initialize(wrappedFetch, Headers, Response)
  try {
    auth = initializeAuth(app, { persistence: inMemoryPersistence })
    connectAuthEmulator(auth, EMULATOR_AUTH_ORIGIN, { disableWarnings: true })
    await signInWithCustomToken(auth, 'fake-custom-token')
    expect(auth.currentUser?.refreshToken).toBe('tok-old')

    const staleRefresh = auth.currentUser!.getIdToken(true)
    ;(auth.currentUser as unknown as { stsTokenManager: { refreshToken: string } }).stsTokenManager.refreshToken = 'tok-new'
    releaseStaleRefresh()

    const err = await staleRefresh.catch(e => e)
    expect(auth.currentUser?.uid, 'renewed session stays signed in').toBe('uid-race')
    expect(auth.currentUser?.refreshToken, 'renewed refresh token preserved').toBe('tok-new')
    expect(err, 'stale refusal stayed network-request-failed').toMatchObject({ code: 'auth/network-request-failed' })
  } finally {
    FetchProvider.initialize(prevFetch, Headers, Response)
    await deleteApp(app)
  }
})
