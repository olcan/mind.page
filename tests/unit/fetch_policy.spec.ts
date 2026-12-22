import { expect, test } from '@playwright/test'
import { isEmulatorLocation } from '../../src/e2e_lanes.js'
import {
  EMULATOR_FIRESTORE_ORIGIN,
  PROD_FIRESTORE_ORIGIN,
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
