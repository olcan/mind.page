import { expect, test } from '@playwright/test'
import {
  isEmulatorChannel400,
  isEmulatorWriteTerminate400,
  timeoutWithWait,
  type ConsoleErrorLike,
} from '../e2e/lifecycle_helpers.js'

const OPTS = { emulatorHost: '127.0.0.1:8080', projectId: 'olcanswiki-e2e9' }
const TEXT_400 = 'Failed to load resource: the server responded with a status of 400 (Bad Request)'

const resourceMsg = (url: string, overrides: Partial<ConsoleErrorLike> = {}): ConsoleErrorLike => ({
  text: TEXT_400,
  location: { url, lineNumber: 0, columnNumber: 0 },
  argsCount: 0,
  ...overrides,
})

const DB_9 = 'projects%2Folcanswiki-e2e9%2Fdatabases%2F(default)'
const DB_10 = 'projects%2Folcanswiki-e2e10%2Fdatabases%2F(default)'
const BASE = 'http://127.0.0.1:8080/google.firestore.v1.Firestore'

test('isEmulatorChannel400 admits only Listen/Write backchannel (RID=rpc) 400s for this lane', () => {
  const listenRpc = resourceMsg(`${BASE}/Listen/channel?VER=8&database=${DB_9}&RID=rpc&SID=abc123&AID=0&CI=0`)
  const writeRpc = resourceMsg(`${BASE}/Write/channel?VER=8&database=${DB_9}&RID=rpc&SID=Z-N6E2WW84erBJU8w5sm3Q%3D%3D&AID=0&CI=0`)
  const writeTerminate = resourceMsg(`${BASE}/Write/channel?VER=8&database=${DB_9}&SID=Z-N6E2WW84erBJU8w5sm3Q%3D%3D&RID=41928&TYPE=terminate`)
  const ordinaryWrite = resourceMsg(`${BASE}/Write/channel?VER=8&database=${DB_9}&SID=Z-N6E2WW84erBJU8w5sm3Q%3D%3D&RID=41928&AID=0`)
  const otherLaneRpc = resourceMsg(`${BASE}/Write/channel?VER=8&database=${DB_10}&RID=rpc&SID=abc123`)

  expect(isEmulatorChannel400(listenRpc, OPTS)).toBe(true)
  expect(isEmulatorChannel400(writeRpc, OPTS)).toBe(true)
  // witness: closing Write/channel (TYPE=terminate) is rejected by the strict backchannel filter
  expect(isEmulatorChannel400(writeTerminate, OPTS)).toBe(false)
  expect(isEmulatorChannel400(ordinaryWrite, OPTS)).toBe(false)
  expect(isEmulatorChannel400(otherLaneRpc, OPTS)).toBe(false)
})

test('isEmulatorWriteTerminate400 admits only closing Write/channel 400s with TYPE=terminate, numeric RID, and nonempty SID for this lane', () => {
  const validTerminate = resourceMsg(
    `${BASE}/Write/channel?VER=8&database=${DB_9}&SID=Z-N6E2WW84erBJU8w5sm3Q%3D%3D&RID=41928&TYPE=terminate`,
  )
  const validRidZero = resourceMsg(`${BASE}/Write/channel?VER=8&database=${DB_9}&SID=s1&RID=0&TYPE=terminate`)

  expect(isEmulatorWriteTerminate400(validTerminate, OPTS)).toBe(true)
  expect(isEmulatorWriteTerminate400(validRidZero, OPTS)).toBe(true)

  // ordinary numbered forward writes must still fail both filters
  const ordinaryWrites = [
    `${BASE}/Write/channel?VER=8&database=${DB_9}&SID=abc123&RID=41928`,
    `${BASE}/Write/channel?VER=8&database=${DB_9}&SID=abc123&RID=41928&AID=3`,
    `${BASE}/Write/channel?VER=8&database=${DB_9}&SID=abc123&RID=41928&TYPE=xmlhttp`,
    `${BASE}/Write/channel?VER=8&database=${DB_9}&RID=41928`,
  ]
  for (const url of ordinaryWrites) {
    const msg = resourceMsg(url)
    expect(isEmulatorChannel400(msg, OPTS), `channel400 rejects ordinary write ${url}`).toBe(false)
    expect(isEmulatorWriteTerminate400(msg, OPTS), `writeTerminate400 rejects ordinary write ${url}`).toBe(false)
  }

  // near misses of another lane or database must still fail both filters
  const otherLaneNearMisses = [
    `${BASE}/Write/channel?VER=8&database=${DB_10}&SID=abc123&RID=41928&TYPE=terminate`,
    `${BASE}/Write/channel?VER=8&database=projects%2Folcanswiki-e2e90%2Fdatabases%2F(default)&SID=abc123&RID=41928&TYPE=terminate`,
    `${BASE}/Write/channel?VER=8&database=projects%2Folcanswiki-e2e9%2Fdatabases%2Fother&SID=abc123&RID=41928&TYPE=terminate`,
    `${BASE}/Write/channel?VER=8&database=${DB_9}&database=${DB_10}&SID=abc123&RID=41928&TYPE=terminate`,
    `${BASE}/Write/channel?VER=8&SID=abc123&RID=41928&TYPE=terminate`,
  ]
  for (const url of otherLaneNearMisses) {
    const msg = resourceMsg(url)
    expect(isEmulatorChannel400(msg, OPTS), `channel400 rejects other-lane near miss ${url}`).toBe(false)
    expect(isEmulatorWriteTerminate400(msg, OPTS), `writeTerminate400 rejects other-lane near miss ${url}`).toBe(false)
  }

  // channel, TYPE, RID, SID, protocol, and host near misses
  const paramNearMisses = [
    // Listen terminate is NOT admitted (Write only)
    `${BASE}/Listen/channel?VER=8&database=${DB_9}&SID=abc123&RID=41928&TYPE=terminate`,
    // non-numeric or missing or duplicate RID
    `${BASE}/Write/channel?VER=8&database=${DB_9}&SID=abc123&RID=rpc&TYPE=terminate`,
    `${BASE}/Write/channel?VER=8&database=${DB_9}&SID=abc123&RID=&TYPE=terminate`,
    `${BASE}/Write/channel?VER=8&database=${DB_9}&SID=abc123&RID=-1&TYPE=terminate`,
    `${BASE}/Write/channel?VER=8&database=${DB_9}&SID=abc123&RID=12a&TYPE=terminate`,
    `${BASE}/Write/channel?VER=8&database=${DB_9}&SID=abc123&RID=12.3&TYPE=terminate`,
    `${BASE}/Write/channel?VER=8&database=${DB_9}&SID=abc123&TYPE=terminate`,
    `${BASE}/Write/channel?VER=8&database=${DB_9}&SID=abc123&RID=1&RID=2&TYPE=terminate`,
    // missing, empty, whitespace, or duplicate SID
    `${BASE}/Write/channel?VER=8&database=${DB_9}&RID=41928&TYPE=terminate`,
    `${BASE}/Write/channel?VER=8&database=${DB_9}&SID=&RID=41928&TYPE=terminate`,
    `${BASE}/Write/channel?VER=8&database=${DB_9}&SID=%20%20&RID=41928&TYPE=terminate`,
    `${BASE}/Write/channel?VER=8&database=${DB_9}&SID=a&SID=b&RID=41928&TYPE=terminate`,
    // wrong or duplicate TYPE
    `${BASE}/Write/channel?VER=8&database=${DB_9}&SID=abc123&RID=41928&TYPE=TERMINATE`,
    `${BASE}/Write/channel?VER=8&database=${DB_9}&SID=abc123&RID=41928&TYPE=terminate&TYPE=xmlhttp`,
    // wrong protocol, host, port, or path
    `https://127.0.0.1:8080/google.firestore.v1.Firestore/Write/channel?VER=8&database=${DB_9}&SID=abc123&RID=41928&TYPE=terminate`,
    `http://127.0.0.1:8081/google.firestore.v1.Firestore/Write/channel?VER=8&database=${DB_9}&SID=abc123&RID=41928&TYPE=terminate`,
    `http://localhost:8080/google.firestore.v1.Firestore/Write/channel?VER=8&database=${DB_9}&SID=abc123&RID=41928&TYPE=terminate`,
    `http://127.0.0.1:8080/google.firestore.v1.Firestore/Write/channel/extra?VER=8&database=${DB_9}&SID=abc123&RID=41928&TYPE=terminate`,
  ]
  for (const url of paramNearMisses) {
    expect(isEmulatorWriteTerminate400(resourceMsg(url), OPTS), `writeTerminate400 rejects ${url}`).toBe(false)
  }

  // diagnostic shape checks: forged JS console.error, non-400 status, nonzero location, empty config
  const validUrl = validTerminate.location.url
  expect(isEmulatorWriteTerminate400(resourceMsg(validUrl, { argsCount: 1 }), OPTS)).toBe(false)
  expect(
    isEmulatorWriteTerminate400(resourceMsg(validUrl, { location: { url: validUrl, lineNumber: 1, columnNumber: 0 } }), OPTS),
  ).toBe(false)
  expect(
    isEmulatorWriteTerminate400(resourceMsg(validUrl, { location: { url: validUrl, lineNumber: 0, columnNumber: 1 } }), OPTS),
  ).toBe(false)
  expect(
    isEmulatorWriteTerminate400(
      resourceMsg(validUrl, { text: 'Failed to load resource: the server responded with a status of 500 (Internal Server Error)' }),
      OPTS,
    ),
  ).toBe(false)
  expect(isEmulatorWriteTerminate400(resourceMsg('not-a-url'), OPTS)).toBe(false)
  expect(isEmulatorWriteTerminate400(validTerminate, { emulatorHost: '', projectId: OPTS.projectId })).toBe(false)
  expect(isEmulatorWriteTerminate400(validTerminate, { emulatorHost: OPTS.emulatorHost, projectId: '' })).toBe(false)
})

test('timeoutWithWait extends finite budgets and preserves unlimited (0)', () => {
  expect(timeoutWithWait(120_000, 110_000)).toBe(230_000)
  expect(timeoutWithWait(0, 110_000)).toBe(0)
})
