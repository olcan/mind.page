import { inspect } from 'node:util'
import { expect, test } from '@playwright/test'
import { encryptV1Text, importV1Key } from '../../src/crypto.js'
import type { KdfSessionKeys } from '../../src/kdf_session.js'
import {
  NATIVE_PUSH_ERRORS,
  NATIVE_PUSH_FIELD,
  NATIVE_PUSH_STATES,
  PUSH_FUTURE_SKEW_MS,
  PUSH_MAX_CIPHERTEXT_CHARS,
  PUSH_MAX_PLAINTEXT_BYTES,
  PUSH_MESSAGES,
  createNativePushController,
  formatPushStatus,
  getNativePushHandler,
  isTrustedPushOnSubmission,
  openPushRecord,
  parseNativePushReply,
  parsePushCommand,
  parsePushRecord,
  sealPushRecord,
  serializePushRecord,
  validatePushCipherFrame,
  type NativePushHandler,
  type NativePushOp,
  type NativePushRequest,
  type PushProfileStore,
} from '../../src/native_push.js'

const OWNER = 'test-owner'
const CLOCK = 1_800_000_000_000
const SALT = 'BwcHBwcHBwcHBwcHBwcHBw=='
const ID1 = '00000000-0000-4000-8000-000000000001'
const ID2 = '00000000-0000-4000-8000-000000000002'
const ID3 = '00000000-0000-4000-8000-000000000003'
const TOK1 = '00ab'
const TOK2 = '00cd'
const TOK3 = '00ef'
const WIRE_EXAMPLE =
  '{"v":1,"purpose":"mindpage.nativePush","uid":"test-owner","topic":"com.mind.page","environment":"production","enrollmentId":"00000000-0000-4000-8000-000000000001","registeredAtMs":1800000000000,"token":"00ab"}'
const DELETE_SENTINEL = Symbol('deleteField')

const makeKey = (byte: number) => importV1Key(new Uint8Array(32).fill(byte) as Uint8Array<ArrayBuffer>)
const makeSessionKeys = async (byte = 7, uid = OWNER, salt = SALT): Promise<KdfSessionKeys> => ({
  uid,
  salt,
  key: await makeKey(byte),
  v0Secret: 'synthetic-v0',
})

type Deferred<T = unknown> = { promise: Promise<T>; resolve: (v: T) => void; reject: (e: unknown) => void }
function deferred<T = unknown>(): Deferred<T> {
  let resolve!: (v: T) => void, reject!: (e: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}
async function makeHarness(init: { doc?: Record<string, unknown> | null; sharedDoc?: { doc: Record<string, unknown> | null }; now?: number; keyByte?: number } = {}) {
  let nowMs = init.now ?? CLOCK
  let docObj: object | null = { tag: 'doc-1' }
  let currentUser: { uid: string } | null = { uid: OWNER }
  let authObj: { currentUser: { uid: string } | null } | null = { get currentUser() { return currentUser }, set currentUser(u) { currentUser = u } }
  let authStateReceived = true
  let confirmedUid: string | null = OWNER
  let actingUid: string | null = OWNER
  let signedIn = true
  let isWritablePersonal = true
  let pageReady = true
  let inBlockedLifecycle = false
  let inSignOutOrDeparture = false
  let kdfEnabled = true
  let kdfGen = 1
  let keys: KdfSessionKeys | null = await makeSessionKeys(init.keyByte ?? 7)

  const bridgeCalls: NativePushRequest[] = []
  const counts = { status: 0, enable: 0, refresh: 0, disable: 0, readServer: 0, runTransaction: 0, txGet: 0, txUpdate: 0 }
  const updates = { write: 0, delete: 0 }
  let inFlight = 0
  const idleCbs = new Set<() => void>()
  const enterFake = () => { inFlight++ }
  const leaveFake = () => { if (--inFlight === 0 && idleCbs.size > 0) { const list = [...idleCbs]; idleCbs.clear(); for (const r of list) r() } }
  const waitSettled = async () => {
    while (true) {
      if (inFlight > 0) await new Promise<void>(r => idleCbs.add(r))
      await new Promise<void>(r => setImmediate(r))
      if (inFlight === 0) return
    }
  }
  let onBridge: (req: NativePushRequest) => unknown = req =>
    req.op === 'status' ? Promise.resolve({ state: 'off' })
    : req.op === 'disable' ? Promise.resolve({ disabled: true, enrollmentId: null })
    : Promise.resolve({ error: 'unavailable' })

  const makeHandler = (): NativePushHandler => ({
    postMessage(req: NativePushRequest) {
      bridgeCalls.push({ ...req }); if (req.op === 'status' || req.op === 'enable' || req.op === 'refresh' || req.op === 'disable') counts[req.op]++
      enterFake()
      let out: unknown
      try { out = onBridge(req) } catch (e) { leaveFake(); throw e }
      try {
        if (out && (typeof out === 'object' || typeof out === 'function') && typeof (out as { then?: unknown }).then === 'function') {
          return Promise.resolve(out).finally(leaveFake)
        }
      } catch {}
      leaveFake()
      return out
    },
  })
  let handler: NativePushHandler | null = makeHandler()

  const docBox = init.sharedDoc ?? { doc: init.doc === undefined ? { kdf: { v: 1, salt: SALT }, email: 'owner@test' } : init.doc }
  const serverFlags = { fromCache: false, hasPendingWrites: false, readErr: null as Error | null }
  let readGate: Deferred<void> | null = null
  let readHook: ((n: number) => Promise<void> | void) | null = null
  let kdfCurrentHook: (() => KdfSessionKeys | null) | null = null
  let txGetHook: ((attempt: number, doc: Record<string, unknown> | null) => Promise<void> | void) | null = null
  let txCommitHook: ((attempt: number, patch: Record<string, unknown>) => Promise<'retry' | 'ok' | 'fail'> | 'retry' | 'ok' | 'fail') | null = null

  const profileStore: PushProfileStore = {
    readServer: async () => {
      counts.readServer++; enterFake()
      try {
        const snapExists = docBox.doc !== null, snapData = docBox.doc ? { ...docBox.doc } : undefined
        if (readHook) await readHook(counts.readServer)
        if (readGate) await readGate.promise
        if (serverFlags.readErr) throw serverFlags.readErr
        return { exists: snapExists, data: snapData, fromCache: serverFlags.fromCache, hasPendingWrites: serverFlags.hasPendingWrites }
      } finally { leaveFake() }
    },
    runTransaction: async (_uid, body) => {
      counts.runTransaction++; enterFake()
      try {
        for (let attempt = 1; attempt <= 5; attempt++) {
          let pendingPatch: { nativePushV1: unknown } | null = null
          const res = await body({
            get: async () => {
              counts.txGet++
              if (txGetHook) await txGetHook(attempt, docBox.doc)
              return { exists: docBox.doc !== null, data: docBox.doc ? { ...docBox.doc } : undefined }
            },
            update: patch => {
              counts.txUpdate++
              if (patch.nativePushV1 === DELETE_SENTINEL) updates.delete++
              else updates.write++
              pendingPatch = patch
            },
          })
          const applied = pendingPatch as { nativePushV1: unknown } | null
          if (applied) {
            const decision = txCommitHook ? await txCommitHook(attempt, applied) : 'ok'
            if (decision === 'retry') continue
            if (decision === 'fail') throw new Error('tx commit failed')
            if (!docBox.doc) throw new Error('missing doc')
            if (applied.nativePushV1 === DELETE_SENTINEL) delete docBox.doc[NATIVE_PUSH_FIELD]
            else docBox.doc[NATIVE_PUSH_FIELD] = applied.nativePushV1
          }
          return res
        }
        throw new Error('too many tx retries')
      } finally { leaveFake() }
    },
    deleteSentinel: () => DELETE_SENTINEL,
  }

  const ctrl = createNativePushController({
    ownerUid: OWNER,
    now: () => nowMs,
    document: () => docObj,
    handler: () => handler,
    auth: () => authObj,
    authStateReceived: () => authStateReceived,
    confirmedUid: () => confirmedUid,
    actingUid: () => actingUid,
    signedIn: () => signedIn,
    isWritablePersonal: () => isWritablePersonal,
    pageReady: () => pageReady,
    inBlockedLifecycle: () => inBlockedLifecycle,
    inSignOutOrDeparture: () => inSignOutOrDeparture,
    kdfEnabled: () => kdfEnabled,
    kdfGeneration: () => kdfGen,
    kdfCurrent: () => (kdfCurrentHook ? kdfCurrentHook() : keys),
    profileStore,
  })

  return {
    ctrl, counts, updates, bridgeCalls, makeHandler, waitSettled,
    get doc() { return docBox.doc }, set doc(v) { docBox.doc = v },
    get nowMs() { return nowMs }, set nowMs(v) { nowMs = v },
    get docObj() { return docObj }, set docObj(v) { docObj = v },
    get handler() { return handler }, set handler(v) { handler = v },
    get authObj() { return authObj }, set authObj(v) { authObj = v },
    get currentUser() { return currentUser }, set currentUser(v) { currentUser = v },
    get authStateReceived() { return authStateReceived }, set authStateReceived(v) { authStateReceived = v },
    get confirmedUid() { return confirmedUid }, set confirmedUid(v) { confirmedUid = v },
    get actingUid() { return actingUid }, set actingUid(v) { actingUid = v },
    get signedIn() { return signedIn }, set signedIn(v) { signedIn = v },
    get isWritablePersonal() { return isWritablePersonal }, set isWritablePersonal(v) { isWritablePersonal = v },
    get pageReady() { return pageReady }, set pageReady(v) { pageReady = v },
    get inBlockedLifecycle() { return inBlockedLifecycle }, set inBlockedLifecycle(v) { inBlockedLifecycle = v },
    get inSignOutOrDeparture() { return inSignOutOrDeparture }, set inSignOutOrDeparture(v) { inSignOutOrDeparture = v },
    get kdfEnabled() { return kdfEnabled }, set kdfEnabled(v) { kdfEnabled = v },
    get kdfGen() { return kdfGen }, set kdfGen(v) { kdfGen = v },
    get keys() { return keys }, set keys(v) { keys = v },
    get serverFlags() { return serverFlags },
    setOnBridge: (fn: typeof onBridge) => { onBridge = fn },
    setReadGate: (g: Deferred<void> | null) => { readGate = g },
    setReadHook: (fn: typeof readHook) => { readHook = fn },
    setKdfCurrentHook: (fn: typeof kdfCurrentHook) => { kdfCurrentHook = fn },
    setTxGetHook: (fn: typeof txGetHook) => { txGetHook = fn },
    setTxCommitHook: (fn: typeof txCommitHook) => { txCommitHook = fn },
  }
}

test('command parser, trusted gate, handler URL boundary, and exact fixed messages', () => {
  const cases: Array<[string, ReturnType<typeof parsePushCommand>]> = [
    ['/_push', 'status'],
    ['  /_push  ', 'status'],
    ['/_push status', 'status'],
    ['/_push\tstatus\n', 'status'],
    ['/_push on', 'on'],
    ['/_push   off', 'off'],
    ['/_push ON', 'invalid'],
    ['/_push on extra', 'invalid'],
    ['/_push off now', 'invalid'],
    ['/_push status extra', 'invalid'],
    ['/_push enable', 'invalid'],
    ['/_push foo', 'invalid'],
    ['/push', null],
    ['/push #item', null],
    ['/_push2', null],
    ['/_push_other', null],
    ['hello /_push on', null],
  ]
  for (const [text, want] of cases) expect(parsePushCommand(text), text).toBe(want)

  expect(isTrustedPushOnSubmission(true, { code: 'Enter', isTrusted: true }, false)).toBe(true)
  expect(isTrustedPushOnSubmission(true, { code: 'Enter', isTrusted: false }, false)).toBe(false)
  expect(isTrustedPushOnSubmission(true, { code: 'Enter' }, false)).toBe(false)
  expect(isTrustedPushOnSubmission(true, null, false)).toBe(false)
  expect(isTrustedPushOnSubmission(false, { isTrusted: true }, false)).toBe(false)
  expect(isTrustedPushOnSubmission(true, { isTrusted: true }, true)).toBe(false)

  const h = { postMessage: () => Promise.resolve({ state: 'off' }) }
  for (const href of ['https://olcan.com/', 'https://olcan.com/#notes/top', 'http://localhost:3100/', 'http://127.0.0.1:3100/#x']) {
    expect(getNativePushHandler({ href, isTopLevel: true, documentAttached: true, fixed: false, sharedOrigin: false, handler: h }), href).toBe(h)
  }
  for (const [label, env] of [
    ['bare ?', { href: 'https://olcan.com/?', isTopLevel: true, handler: h }],
    ['lane bare ?', { href: 'http://127.0.0.1:3100/?', isTopLevel: true, handler: h }],
    ['query', { href: 'https://olcan.com/?shared=k', isTopLevel: true, handler: h }],
    ['non-root host', { href: 'https://mind.page/', isTopLevel: true, handler: h }],
    ['iframe', { href: 'https://olcan.com/', isTopLevel: false, handler: h }],
    ['detached doc', { href: 'https://olcan.com/', isTopLevel: true, documentAttached: false, handler: h }],
    ['fixed', { href: 'https://olcan.com/', isTopLevel: true, fixed: true, handler: h }],
    ['shared origin', { href: 'https://olcan.com/', isTopLevel: true, sharedOrigin: true, handler: h }],
    ['missing handler', { href: 'https://olcan.com/', isTopLevel: true, handler: undefined }],
    ['non-callable handler', { href: 'https://olcan.com/', isTopLevel: true, handler: {} }],
  ] as const) {
    expect(getNativePushHandler(env), label).toBeNull()
  }

  expect(PUSH_MESSAGES).toEqual({
    invalidSyntax: 'Use /_push on, /_push off or /_push status.',
    requiresApp: 'Push requires your signed-in notebook in the Mind.Page app.',
    useCreateInMindbox: 'Use Create in the MindBox to run /_push on.',
    busy: 'Busy. Try again.',
    runOffFirst: 'Run /_push off before enrolling again.',
    setupCancelled: 'Push setup cancelled.',
    enrollmentUnconfirmed: 'Enrollment unconfirmed. Check /_push status online.',
    allowAlertsInSettings: 'Allow alerts in iOS Settings, then run /_push on.',
    enrolled: 'Generic enrollment saved. Mac delivery unverified.',
    enrolledSealed: 'Sealed enrollment saved. Mac delivery unverified.',
    updateAppToReplaceSealed: 'Update the Mind.Page app before replacing a sealed enrollment.',
    stopFailed: 'Could not confirm alerts are off on this phone. Retry /_push off.',
    offSaved: 'Stop saved on this phone. Alerts may still arrive. Check /_push status online after both windows finish.',
  })
  expect(formatPushStatus('ready', 'matched')).toBe('Phone: ready. Account: matched. Mac delivery: unknown. Your saved /notify list controls which alerts reach your phone. Run /notify to check it. Without a saved list, your phone stays quiet.')
  expect(formatPushStatus('ready', 'matched', { mode: 'v2' })).toBe('Phone: ready (sealed). Account: matched. Mac delivery: unknown. Your saved /notify list controls which alerts reach your phone. Run /notify to check it. Without a saved list, your phone stays quiet.')
  expect(formatPushStatus('ready', 'different', { mode: 'v1', accountMode: 'v2' })).toBe('Phone: ready (generic). Account: different (sealed). Mac delivery: unknown. Your saved /notify list controls which alerts reach your phone. Run /notify to check it. Without a saved list, your phone stays quiet.')
  expect(formatPushStatus('off', 'Entry present, match unverified')).toBe(
    'Phone: off. Account: Entry present, match unverified. Mac delivery: unknown. Your saved /notify list controls which alerts reach your phone. Run /notify to check it. Without a saved list, your phone stays quiet.',
  )
  expect(formatPushStatus('denied', 'absent', 'allow-settings')).toBe(
    'Phone: denied. Account: absent. Mac delivery: unknown. Your saved /notify list controls which alerts reach your phone. Run /notify to check it. Without a saved list, your phone stays quiet. Allow alerts in iOS Settings, then run /_push on.',
  )
  expect(formatPushStatus('denied', 'unverified', 'stop-failed')).toBe(
    'Phone: denied. Account: unverified. Mac delivery: unknown. Your saved /notify list controls which alerts reach your phone. Run /notify to check it. Without a saved list, your phone stays quiet. Could not confirm alerts are off on this phone. Retry /_push off.',
  )
})

test('wire example exact bytes (209) & sealed length (326), strict codec, BOM/base64/bounds rejections', async () => {
  const key = await makeKey(7)
  const wrongKey = await makeKey(9)
  const json = serializePushRecord({ uid: OWNER, enrollmentId: ID1, registeredAtMs: CLOCK, token: TOK1 }, CLOCK)
  expect(json).toBe(WIRE_EXAMPLE)
  expect(new TextEncoder().encode(json).length).toBe(209)

  const sealed = await sealPushRecord({ uid: OWNER, enrollmentId: ID1, registeredAtMs: CLOCK, token: TOK1 }, key, CLOCK)
  expect(sealed.length).toBe(326)
  expect(sealed.startsWith('1!')).toBe(true)
  expect(await openPushRecord(sealed, OWNER, key, CLOCK)).toEqual({
    v: 1, purpose: 'mindpage.nativePush', uid: OWNER, topic: 'com.mind.page',
    environment: 'production', enrollmentId: ID1, registeredAtMs: CLOCK, token: TOK1,
  })
  expect(await openPushRecord(sealed, OWNER, wrongKey, CLOCK)).toBeNull()
  expect(await openPushRecord(sealed, 'other-owner', key, CLOCK)).toBeNull()

  // Endpoints: 1-byte token, 1024-byte token, time = 1, time = now + 300_000
  const maxTok = '00'.repeat(1024)
  const maxJson = serializePushRecord({ uid: OWNER, enrollmentId: ID1, registeredAtMs: CLOCK + PUSH_FUTURE_SKEW_MS, token: maxTok }, CLOCK)
  expect(new TextEncoder().encode(maxJson).length).toBeLessThanOrEqual(PUSH_MAX_PLAINTEXT_BYTES)
  const maxSealed = await sealPushRecord({ uid: OWNER, enrollmentId: ID1, registeredAtMs: 1, token: maxTok }, key, CLOCK)
  expect(maxSealed.length).toBeLessThanOrEqual(PUSH_MAX_CIPHERTEXT_CHARS)
  expect((await openPushRecord(maxSealed, OWNER, key, CLOCK))?.token).toBe(maxTok)
  expect(parsePushRecord(serializePushRecord({ uid: OWNER, enrollmentId: ID1, registeredAtMs: CLOCK + PUSH_FUTURE_SKEW_MS, token: '00' }, CLOCK), OWNER, CLOCK)?.registeredAtMs).toBe(CLOCK + PUSH_FUTURE_SKEW_MS)

  // Rejections: reordered, duplicate, extra, coerced, escaped, non-integer, unknown version, wrong fields, bounds
  const badJsons = [
    WIRE_EXAMPLE.replace('{"v":1,"purpose":"mindpage.nativePush"', '{"purpose":"mindpage.nativePush","v":1'),
    WIRE_EXAMPLE.replace('"token":"00ab"}', '"token":"00ab","token":"00ab"}'),
    WIRE_EXAMPLE.replace('"token":"00ab"}', '"token":"00ab","extra":1}'),
    WIRE_EXAMPLE.replace('"v":1', '"v":"1"'),
    WIRE_EXAMPLE.replace('"v":1', '"v":2'),
    WIRE_EXAMPLE.replace('"purpose":"mindpage.nativePush"', '"purpose":"other"'),
    WIRE_EXAMPLE.replace('"topic":"com.mind.page"', '"topic":"com.other"'),
    WIRE_EXAMPLE.replace('"environment":"production"', '"environment":"sandbox"'),
    WIRE_EXAMPLE.replace(`"uid":"${OWNER}"`, '"uid":"wrong-owner"'),
    WIRE_EXAMPLE.replace('"token":"00ab"', '"token":"\\u00300ab"'),
    WIRE_EXAMPLE.replace('"token":"00ab"', '"token":"00AB"'),
    WIRE_EXAMPLE.replace('"token":"00ab"', '"token":"00a"'),
    WIRE_EXAMPLE.replace('"token":"00ab"', '"token":""'),
    WIRE_EXAMPLE.replace('"token":"00ab"', `"token":"${'00'.repeat(1025)}"`),
    WIRE_EXAMPLE.replace(ID1, '00000000-0000-4000-8000-00000000000A'),
    WIRE_EXAMPLE.replace(ID1, '00000000-0000-3000-8000-000000000001'),
    WIRE_EXAMPLE.replace(ID1, '00000000-0000-4000-c000-000000000001'),
    WIRE_EXAMPLE.replace(`${CLOCK}`, `${CLOCK + PUSH_FUTURE_SKEW_MS + 1}`),
    WIRE_EXAMPLE.replace(`${CLOCK}`, '0'),
    WIRE_EXAMPLE.replace(`${CLOCK}`, '-1'),
    WIRE_EXAMPLE.replace(`${CLOCK}`, '1800000000000.5'),
    WIRE_EXAMPLE.replace(`${CLOCK}`, '1.8e12'),
    WIRE_EXAMPLE.replace(`${CLOCK}`, `"${CLOCK}"`),
    ` ${WIRE_EXAMPLE}`,
    '{"v":1}',
  ]
  for (const bad of badJsons) expect(parsePushRecord(bad, OWNER, CLOCK), bad.slice(0, 60)).toBeNull()

  // Oversized ciphertext rejected before decode; loose base64 (whitespace, missing pad, noncanonical pad bits) rejected
  expect(validatePushCipherFrame('1!' + 'a'.repeat(24) + 'A'.repeat(PUSH_MAX_CIPHERTEXT_CHARS - 25))).toBeNull()
  expect(validatePushCipherFrame(sealed.slice(0, 30) + '\n' + sealed.slice(30))).toBeNull()
  expect(validatePushCipherFrame(sealed.slice(2))).toBeNull() // v0 untagged
  expect(validatePushCipherFrame('2!' + sealed.slice(2))).toBeNull()
  // Noncanonical base64 pad bits on a REAL valid push record (207B + 16B = 223B -> '==' padding)
  const padCipher = await sealPushRecord({ uid: OWNER, enrollmentId: ID1, registeredAtMs: CLOCK, token: '00' }, key, CLOCK)
  expect(padCipher.endsWith('==')).toBe(true)
  const b64 = padCipher.slice(26)
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
  const mutatedChar = chars[chars.indexOf(b64[b64.length - 3]) ^ 1]
  const nonCanonical = padCipher.slice(0, 26) + b64.slice(0, -3) + mutatedChar + '=='
  expect(atob(nonCanonical.slice(26))).toBe(atob(b64))
  expect(validatePushCipherFrame(nonCanonical)).toBeNull()
  expect(await openPushRecord(nonCanonical, OWNER, key, CLOCK)).toBeNull()

  // Leading UTF-8 BOM stripped by TextDecoder must be rejected by payloadBytes === utf8Len + 16
  const bomCipher = await encryptV1Text('\ufeff' + WIRE_EXAMPLE, key)
  expect(await openPushRecord(bomCipher, OWNER, key, CLOCK)).toBeNull()
})

test('strict native reply validation across all ops and malformed shapes', () => {
  for (const state of NATIVE_PUSH_STATES) expect(parseNativePushReply('status', { state }, CLOCK)).toEqual({ ok: true, state })
  for (const error of NATIVE_PUSH_ERRORS) {
    for (const op of ['status', 'enable', 'refresh', 'disable'] as NativePushOp[]) {
      expect(parseNativePushReply(op as 'status', { error }, CLOCK)).toEqual({ ok: false, error })
    }
  }
  const okTuple = { enrollmentId: ID1, token: TOK1, registeredAtMs: CLOCK }
  expect(parseNativePushReply('enable', okTuple, CLOCK)).toEqual({ ok: true, tuple: okTuple })
  expect(parseNativePushReply('refresh', okTuple, CLOCK)).toEqual({ ok: true, tuple: okTuple })
  expect(parseNativePushReply('disable', { disabled: true, enrollmentId: ID1 }, CLOCK)).toEqual({ ok: true, disabled: true, enrollmentId: ID1 })
  expect(parseNativePushReply('disable', { disabled: true, enrollmentId: null }, CLOCK)).toEqual({ ok: true, disabled: true, enrollmentId: null })

  const getterReply = {}
  Object.defineProperty(getterReply, 'state', { enumerable: true, get: () => 'off' })
  const symReply = { state: 'off', [Symbol('x')]: 1 }
  class Box { state = 'off' }
  const badStatus = [null, 'off', [], {}, { state: 'bogus' }, { state: 'off', extra: 1 }, { error: 'unknown' }, { error: 'denied', extra: 1 }, getterReply, symReply, new Box()]
  for (const bad of badStatus) expect(parseNativePushReply('status', bad, CLOCK)).toEqual({ ok: false, error: 'malformed' })

  const badTuple = [
    { ...okTuple, extra: 1 }, { enrollmentId: ID1, token: TOK1 },
    { ...okTuple, enrollmentId: '00000000-0000-4000-8000-00000000000A' }, { ...okTuple, token: '00AB' }, { ...okTuple, token: '00a' },
    { ...okTuple, registeredAtMs: CLOCK + PUSH_FUTURE_SKEW_MS + 1 }, { ...okTuple, registeredAtMs: 0 }, { ...okTuple, registeredAtMs: '1800000000000' },
  ]
  for (const bad of badTuple) expect(parseNativePushReply('enable', bad, CLOCK)).toEqual({ ok: false, error: 'malformed' })

  const badDisable = [
    { disabled: false, enrollmentId: null }, { disabled: 1, enrollmentId: null }, { disabled: true },
    { disabled: true, enrollmentId: undefined }, { disabled: true, enrollmentId: '' },
    { disabled: true, enrollmentId: '00000000-0000-4000-8000-00000000000A' }, { disabled: true, enrollmentId: null, extra: 1 },
  ]
  for (const bad of badDisable) expect(parseNativePushReply('disable', bad, CLOCK)).toEqual({ ok: false, error: 'malformed' })
})

test('context gating: browser/old shell, non-owner, pending auth, locked, read-only, offline', async () => {
  // Missing handler (browser / old shell) -> 0 bridge, 0 profile
  const h = await makeHarness()
  h.handler = null
  expect(await h.ctrl.enable()).toBe(PUSH_MESSAGES.requiresApp)
  expect(await h.ctrl.disableExplicit()).toBe(PUSH_MESSAGES.requiresApp)
  expect(await h.ctrl.status()).toBe(PUSH_MESSAGES.requiresApp)
  await h.ctrl.pull()
  expect(h.counts).toEqual({ status: 0, enable: 0, refresh: 0, disable: 0, readServer: 0, runTransaction: 0, txGet: 0, txUpdate: 0 })

  // Pending auth (before first accepted auth): 0 local stop, 0 profile
  const h2 = await makeHarness()
  h2.authStateReceived = false
  h2.confirmedUid = null
  expect(await h2.ctrl.enable()).toBe(PUSH_MESSAGES.requiresApp)
  expect(await h2.ctrl.status()).toBe(PUSH_MESSAGES.requiresApp)
  expect(h2.counts.disable).toBe(0)
  expect(h2.counts.readServer).toBe(0)

  // First accepted auth result = confirmed non-owner (null or other uid) -> synchronous local stop ONLY, 0 profile access
  h2.ctrl.onFirstAuthResolved(null)
  expect(h2.counts.disable).toBe(1)
  expect(h2.counts.readServer + h2.counts.runTransaction).toBe(0)
  h2.ctrl.onFirstAuthResolved('other-user')
  expect(h2.counts.disable).toBe(2)
  expect(h2.counts.readServer + h2.counts.runTransaction).toBe(0)

  // Locked (keys null) & read-only: on refuses with 0 calls; status checks local state without refresh/profile; off stops locally without profile
  const h3 = await makeHarness()
  h3.keys = null
  h3.setOnBridge(req => req.op === 'status' ? Promise.resolve({ state: 'ready' }) : Promise.resolve({ disabled: true, enrollmentId: ID1 }))
  expect(await h3.ctrl.enable()).toBe(PUSH_MESSAGES.requiresApp)
  expect(h3.counts).toEqual({ status: 0, enable: 0, refresh: 0, disable: 0, readServer: 0, runTransaction: 0, txGet: 0, txUpdate: 0 })
  expect(await h3.ctrl.status()).toBe(formatPushStatus('ready', 'unverified', { mode: 'v1' }))
  expect(h3.counts.status).toBe(1)
  expect(h3.counts.refresh + h3.counts.readServer).toBe(0)
  expect(await h3.ctrl.disableExplicit()).toBe(PUSH_MESSAGES.offSaved)
  await h3.waitSettled()
  expect(h3.counts.disable).toBe(1)
  expect(h3.counts.runTransaction).toBe(0)

  // Read-only / non-personal refuses all commands with 0 calls
  h3.isWritablePersonal = false
  expect(await h3.ctrl.disableExplicit()).toBe(PUSH_MESSAGES.requiresApp)
  expect(h3.counts.disable).toBe(1)

  // Offline: on fails at baseline read before consent (0 enable calls); off stops locally and returns unconfirmed
  const h4 = await makeHarness()
  h4.serverFlags.readErr = new Error('offline')
  expect(await h4.ctrl.enable()).toBe(PUSH_MESSAGES.enrollmentUnconfirmed)
  expect(h4.counts.status).toBe(1)
  expect(h4.counts.readServer).toBe(1)
  expect(h4.counts.enable).toBe(0)
  // Cache and pending-writes snapshots rejected before consent
  h4.serverFlags.readErr = null
  h4.serverFlags.fromCache = true
  expect(await h4.ctrl.enable()).toBe(PUSH_MESSAGES.enrollmentUnconfirmed)
  expect(h4.counts.enable).toBe(0)
  h4.serverFlags.fromCache = false
  h4.serverFlags.hasPendingWrites = true
  expect(await h4.ctrl.enable()).toBe(PUSH_MESSAGES.enrollmentUnconfirmed)
  expect(h4.counts.enable).toBe(0)
  // Offline off posts local disable and returns offSaved even when tx fails
  h4.setOnBridge(() => Promise.resolve({ disabled: true, enrollmentId: ID1 }))
  h4.setTxGetHook(() => { throw new Error('offline') })
  expect(await h4.ctrl.disableExplicit()).toBe(PUSH_MESSAGES.offSaved)
  await h4.waitSettled()
  expect(h4.counts.disable).toBe(1)
  expect(h4.counts.txUpdate).toBe(0)
})

test('transactions: baseline change before attempt & on retry (same-ID re-encryption), unrelated edit survival, key/auth/doc swap', async () => {
  // 1. Field changed between baseline and attempt 1 (same-ID re-encryption) -> 0 writes
  const h1 = await makeHarness()
  const oldCipher = await sealPushRecord({ uid: OWNER, enrollmentId: ID1, registeredAtMs: CLOCK - 10_000, token: TOK1 }, h1.keys!.key, CLOCK)
  h1.doc![NATIVE_PUSH_FIELD] = oldCipher
  h1.setOnBridge(req => req.op === 'status' ? Promise.resolve({ state: 'off' }) : Promise.resolve({ enrollmentId: ID2, token: TOK2, registeredAtMs: CLOCK }))
  h1.setTxGetHook(async () => {
    // Re-encrypt the SAME ID with a fresh IV before tx.get reads it
    h1.doc![NATIVE_PUSH_FIELD] = await sealPushRecord({ uid: OWNER, enrollmentId: ID1, registeredAtMs: CLOCK - 10_000, token: TOK1 }, h1.keys!.key, CLOCK)
  })
  expect(await h1.ctrl.enable()).toBe(PUSH_MESSAGES.enrollmentUnconfirmed)
  expect(h1.counts.txUpdate).toBe(0)

  // 2. Field matches on attempt 1, then changes on retry 2 (same-ID re-encryption) -> retry aborts with 0 overwrite
  const h2 = await makeHarness()
  const baseCipher = await sealPushRecord({ uid: OWNER, enrollmentId: ID1, registeredAtMs: CLOCK - 10_000, token: TOK1 }, h2.keys!.key, CLOCK)
  h2.doc![NATIVE_PUSH_FIELD] = baseCipher
  h2.setOnBridge(req => req.op === 'status' ? Promise.resolve({ state: 'off' }) : Promise.resolve({ enrollmentId: ID2, token: TOK2, registeredAtMs: CLOCK }))
  let reEncrypted = ''
  h2.setTxCommitHook(async attempt => {
    if (attempt === 1) {
      reEncrypted = await sealPushRecord({ uid: OWNER, enrollmentId: ID1, registeredAtMs: CLOCK - 10_000, token: TOK1 }, h2.keys!.key, CLOCK)
      h2.doc![NATIVE_PUSH_FIELD] = reEncrypted
      return 'retry'
    }
    return 'ok'
  })
  expect(await h2.ctrl.enable()).toBe(PUSH_MESSAGES.enrollmentUnconfirmed)
  expect(h2.doc![NATIVE_PUSH_FIELD]).toBe(reEncrypted)
  expect(h2.counts.txGet).toBe(2)
  expect(h2.counts.txUpdate).toBe(1) // attempt 2 saw mismatch and skipped tx.update

  // 3. Unrelated edit between baseline and commit survives successful update
  const h3 = await makeHarness()
  h3.setOnBridge(req => req.op === 'status' ? Promise.resolve({ state: 'off' }) : Promise.resolve({ enrollmentId: ID1, token: TOK1, registeredAtMs: CLOCK }))
  h3.setTxGetHook(() => { h3.doc!.lastUpdateAt = 999; h3.doc!.sibling = 'keep-me' })
  expect(await h3.ctrl.enable()).toBe(PUSH_MESSAGES.enrolled)
  expect(h3.doc!.sibling).toBe('keep-me')
  expect(h3.doc!.lastUpdateAt).toBe(999)
  expect(h3.doc!.kdf).toEqual({ v: 1, salt: SALT })
  expect((await openPushRecord(h3.doc![NATIVE_PUSH_FIELD], OWNER, h3.keys!.key, CLOCK))?.enrollmentId).toBe(ID1)

  // 4. Swapping key object, KDF gen, auth, or document while waiting on enable -> 0 writes, null UI
  for (const mutate of [
    async (h: Awaited<ReturnType<typeof makeHarness>>) => { h.keys = await makeSessionKeys(7) }, // new object, same bytes/salt!
    async (h: Awaited<ReturnType<typeof makeHarness>>) => { h.kdfGen++ },
    async (h: Awaited<ReturnType<typeof makeHarness>>) => { h.authObj = { currentUser: { uid: OWNER } } },
    async (h: Awaited<ReturnType<typeof makeHarness>>) => { h.docObj = { tag: 'doc-2' } },
  ]) {
    const h = await makeHarness()
    const entered = deferred<void>(), gate = deferred<unknown>()
    h.setOnBridge(req => req.op === 'status' ? Promise.resolve({ state: 'off' }) : (entered.resolve(), gate.promise))
    const run = h.ctrl.enable()
    await entered.promise
    await mutate(h)
    gate.resolve({ enrollmentId: ID1, token: TOK1, registeredAtMs: CLOCK })
    expect(await run).toBeNull()
    expect(h.counts.txUpdate).toBe(0)
  }
})

test('blocked profile: rejected at preflight, status, tx attempt/retry, and sign-out cleanup; local stop still runs', async () => {
  // 1. Blocked baseline -> 0 consent prompts, 0 updates, unverified status; local stop still posts
  const h1 = await makeHarness()
  const sealed = await sealPushRecord({ uid: OWNER, enrollmentId: ID1, registeredAtMs: CLOCK - 5000, token: TOK1 }, h1.keys!.key, CLOCK)
  h1.doc = { kdf: { v: 1, salt: SALT }, blocked: true, [NATIVE_PUSH_FIELD]: sealed }
  h1.setOnBridge(req =>
    req.op === 'status' ? Promise.resolve({ state: 'off' })
    : req.op === 'enable' ? Promise.resolve({ enrollmentId: ID2, token: TOK2, registeredAtMs: CLOCK })
    : req.op === 'refresh' ? Promise.resolve({ enrollmentId: ID1, token: TOK1, registeredAtMs: CLOCK - 5000 })
    : Promise.resolve({ disabled: true, enrollmentId: ID1 }),
  )
  expect(await h1.ctrl.enable()).toBe(PUSH_MESSAGES.enrollmentUnconfirmed)
  expect(h1.counts.enable, 'zero consent prompts for blocked baseline').toBe(0)
  expect(h1.counts.txUpdate, 'zero writes for blocked baseline').toBe(0)

  h1.setOnBridge(req =>
    req.op === 'status' ? Promise.resolve({ state: 'ready' })
    : req.op === 'refresh' ? Promise.resolve({ enrollmentId: ID1, token: TOK1, registeredAtMs: CLOCK - 5000 })
    : Promise.resolve({ disabled: true, enrollmentId: ID1 }),
  )
  expect(await h1.ctrl.status()).toBe(formatPushStatus('ready', 'unverified', { mode: 'v1' }))
  expect(await h1.ctrl.disableExplicit()).toBe(PUSH_MESSAGES.offSaved)
  await h1.waitSettled()
  expect(h1.counts.disable, 'local stop always allowed even on blocked profile').toBe(1)
  expect(h1.counts.txUpdate, 'blocked profile blocks remote deletion').toBe(0)
  expect(h1.doc[NATIVE_PUSH_FIELD]).toBe(sealed)

  // 2. Profile becomes blocked only at tx.get attempt 1 -> 0 updates
  const h2 = await makeHarness()
  h2.setOnBridge(req => req.op === 'status' ? Promise.resolve({ state: 'off' }) : Promise.resolve({ enrollmentId: ID1, token: TOK1, registeredAtMs: CLOCK }))
  h2.setTxGetHook(() => { h2.doc!.blocked = true })
  expect(await h2.ctrl.enable()).toBe(PUSH_MESSAGES.enrollmentUnconfirmed)
  expect(h2.counts.txUpdate, 'no update on blocked tx.get attempt 1').toBe(0)
  expect(h2.doc![NATIVE_PUSH_FIELD]).toBeUndefined()

  // 3. Profile becomes blocked only on tx.get retry 2 -> retry aborts with no new update
  const h3 = await makeHarness()
  h3.setOnBridge(req => req.op === 'status' ? Promise.resolve({ state: 'off' }) : Promise.resolve({ enrollmentId: ID1, token: TOK1, registeredAtMs: CLOCK }))
  h3.setTxCommitHook(attempt => {
    if (attempt === 1) { h3.doc!.blocked = true; return 'retry' }
    return 'ok'
  })
  expect(await h3.ctrl.enable()).toBe(PUSH_MESSAGES.enrollmentUnconfirmed)
  expect(h3.counts.txGet).toBe(2)
  expect(h3.counts.txUpdate, 'retry 2 aborts before tx.update').toBe(1)
  expect(h3.doc![NATIVE_PUSH_FIELD]).toBeUndefined()

  // 4. Sign-out is local-only on blocked profile too (local disable posts, 0 exit transactions)
  const h4 = await makeHarness()
  h4.setOnBridge(req => req.op === 'status' ? Promise.resolve({ state: 'off' }) : req.op === 'enable' ? Promise.resolve({ enrollmentId: ID1, token: TOK1, registeredAtMs: CLOCK }) : Promise.resolve({ disabled: true, enrollmentId: ID1 }))
  expect(await h4.ctrl.enable()).toBe(PUSH_MESSAGES.enrolled)
  const written = h4.doc![NATIVE_PUSH_FIELD]
  h4.doc!.blocked = true
  h4.inSignOutOrDeparture = true
  h4.keys = null
  h4.ctrl.onSignOut()
  await h4.waitSettled()
  expect(h4.counts.disable).toBe(1)
  expect(h4.counts.runTransaction, 'sign-out performs no exit transaction').toBe(1)
  expect(h4.doc![NATIVE_PUSH_FIELD]).toBe(written)
})

test('races: resolve enable after sign-out, stop before enqueue, held sign-out (local-only), terminal page departure', async () => {
  // 1. Resolve enable after sign-out -> 0 writes, no stale UI
  const h1 = await makeHarness()
  const enEntered = deferred<void>(), enGate = deferred<unknown>()
  h1.setOnBridge(req => req.op === 'status' ? Promise.resolve({ state: 'off' }) : req.op === 'enable' ? (enEntered.resolve(), enGate.promise) : Promise.resolve({ disabled: true, enrollmentId: null }))
  const onRun = h1.ctrl.enable()
  await enEntered.promise
  h1.inSignOutOrDeparture = true
  h1.ctrl.onSignOut()
  enGate.resolve({ enrollmentId: ID1, token: TOK1, registeredAtMs: CLOCK })
  expect(await onRun).toBeNull()
  expect(h1.counts.txUpdate).toBe(0)
  expect(h1.counts.disable).toBe(1)

  // 2. Stop before enqueue: hold enrollment's FIRST tx.get -> immediate disable + offSaved, 0 writes, later status absent
  const h2 = await makeHarness()
  const txGetEntered = deferred<void>(), txGetGate = deferred<void>()
  let heldEnrollGet = false
  h2.setOnBridge(req => req.op === 'status' ? Promise.resolve({ state: 'off' }) : req.op === 'enable' ? Promise.resolve({ enrollmentId: ID1, token: TOK1, registeredAtMs: CLOCK }) : Promise.resolve({ disabled: true, enrollmentId: ID1 }))
  h2.setTxGetHook(async () => { if (!heldEnrollGet) { heldEnrollGet = true; txGetEntered.resolve(); await txGetGate.promise } })
  const on2 = h2.ctrl.enable()
  await txGetEntered.promise
  expect(h2.counts.enable).toBe(1); expect(h2.counts.txGet).toBe(1); expect(h2.counts.txUpdate).toBe(0)
  const off2 = h2.ctrl.disableExplicit()
  expect(h2.counts.disable, 'immediate disable posted while enrollment tx.get is still held').toBe(1)
  expect(await off2, 'off returns honest offSaved immediately').toBe(PUSH_MESSAGES.offSaved)
  txGetGate.resolve()
  expect(await on2).toBeNull()
  await h2.waitSettled()
  expect(h2.counts.txUpdate, 'aborted before tx.update').toBe(0)
  expect(await h2.ctrl.status(), 'later status verifies absence').toBe(formatPushStatus('off', 'absent'))

  // 3. Held disable in onSignOut never blocks/throws, is idempotent, and performs local disable only (no exit tx)
  const h5 = await makeHarness()
  h5.setOnBridge(req => req.op === 'status' ? Promise.resolve({ state: 'off' }) : Promise.resolve({ enrollmentId: ID1, token: TOK1, registeredAtMs: CLOCK }))
  expect(await h5.ctrl.enable()).toBe(PUSH_MESSAGES.enrolled)
  const written = h5.doc![NATIVE_PUSH_FIELD]
  const disableGate = deferred<unknown>()
  h5.setOnBridge(() => disableGate.promise)
  h5.inSignOutOrDeparture = true
  h5.keys = null
  expect(() => h5.ctrl.onSignOut()).not.toThrow()
  expect(() => h5.ctrl.onSignOut()).not.toThrow()
  expect(h5.counts.disable).toBe(1)
  disableGate.resolve({ disabled: true, enrollmentId: ID1 })
  await h5.waitSettled()
  expect(h5.counts.runTransaction, 'sign-out runs zero exit transactions').toBe(1)
  expect(h5.doc![NATIVE_PUSH_FIELD], 'account entry remains until deliberate online off').toBe(written)

  // 4. Terminal page departure blocks all later disable posts from sign-out, auth resolution, and account departure
  const h6 = await makeHarness()
  h6.ctrl.onPageDeparture()
  h6.inSignOutOrDeparture = true
  h6.ctrl.onSignOut()
  h6.ctrl.onFirstAuthResolved(null)
  h6.ctrl.onAccountDeparture()
  expect(h6.counts.disable, 'terminal page departure stops all further disables').toBe(0)
})

test('busy: occupied or stopping answers on and status with Busy. Try again. and coalesces pulls', async () => {
  // 1. Occupied by active pull holding readServer -> on & status answer Busy with 0 extra prompts/reads/refreshes
  const h1 = await makeHarness()
  h1.doc![NATIVE_PUSH_FIELD] = await sealPushRecord({ uid: OWNER, enrollmentId: ID1, registeredAtMs: CLOCK, token: TOK1 }, h1.keys!.key, CLOCK)
  const rotTuple = { enrollmentId: ID1, token: TOK2, registeredAtMs: CLOCK + 5_000 }
  h1.setOnBridge(req => req.op === 'status' ? Promise.resolve({ state: 'ready' }) : Promise.resolve({ ...rotTuple }))
  const readEntered = deferred<void>(), readRelease = deferred<void>()
  h1.setReadHook(async n => { if (n === 1) { readEntered.resolve(); await readRelease.promise } })
  const pullP = h1.ctrl.pull()
  await readEntered.promise
  expect(await h1.ctrl.enable()).toBe(PUSH_MESSAGES.busy)
  expect(await h1.ctrl.status()).toBe(PUSH_MESSAGES.busy)
  expect(h1.counts.enable).toBe(0); expect(h1.counts.readServer).toBe(1); expect(h1.counts.refresh).toBe(1)
  for (let i = 0; i < 4; i++) h1.ctrl.onPushChangeEvent()
  let h1PostReadKdf = 0
  const h1Pull2Done = deferred<void>()
  h1.setKdfCurrentHook(() => { if (h1.counts.readServer === 2 && ++h1PostReadKdf === 3) h1Pull2Done.resolve(); return h1.keys })
  readRelease.resolve()
  await pullP
  await h1Pull2Done.promise
  await h1.waitSettled()
  h1.setKdfCurrentHook(null)
  expect(h1.counts.txUpdate).toBe(1)
  expect(h1.counts.readServer, '4 change signals coalesced into 1 follow-up pull').toBe(2)
  expect(await h1.ctrl.status()).toBe(formatPushStatus('ready', 'matched', { mode: 'v1' }))

  // 2. Stopping (awaiting disable ack OR running scheduled delete) answers on & status with Busy
  const h2 = await makeHarness()
  h2.doc![NATIVE_PUSH_FIELD] = await sealPushRecord({ uid: OWNER, enrollmentId: ID1, registeredAtMs: CLOCK, token: TOK1 }, h2.keys!.key, CLOCK)
  const disEntered = deferred<void>(), disGate = deferred<unknown>()
  const delGetEntered = deferred<void>(), delGetGate = deferred<void>()
  h2.setOnBridge(req => req.op === 'disable' ? (disEntered.resolve(), disGate.promise) : Promise.resolve({ state: 'off' }))
  h2.setTxGetHook(async () => { delGetEntered.resolve(); await delGetGate.promise })
  const offP = h2.ctrl.disableExplicit()
  await disEntered.promise
  expect(await h2.ctrl.enable()).toBe(PUSH_MESSAGES.busy)
  expect(await h2.ctrl.status()).toBe(PUSH_MESSAGES.busy)
  disGate.resolve({ disabled: true, enrollmentId: ID1 })
  expect(await offP).toBe(PUSH_MESSAGES.offSaved)
  await delGetEntered.promise
  expect(await h2.ctrl.enable()).toBe(PUSH_MESSAGES.busy)
  expect(await h2.ctrl.status()).toBe(PUSH_MESSAGES.busy)
  expect(h2.counts.enable).toBe(0)
  delGetGate.resolve()
  await h2.waitSettled()
  expect(h2.doc![NATIVE_PUSH_FIELD]).toBeUndefined()
  expect(await h2.ctrl.status()).toBe(formatPushStatus('off', 'absent'))
})

test('immediate stop during held write: posts disable synchronously, returns offSaved, cleans matching or preserves replacement, handles key loss & binding drift', async () => {
  // 1. Matching write wins after off -> off returns offSaved immediately, on stays silent, scheduled delete removes ID1
  const h1 = await makeHarness()
  let state1: 'off' | 'ready' = 'off'
  const c1Entered = deferred<void>(), c1Gate = deferred<'ok'>()
  h1.setOnBridge(req => {
    if (req.op === 'status') return Promise.resolve({ state: state1 })
    if (req.op === 'enable') { state1 = 'ready'; return Promise.resolve({ enrollmentId: ID1, token: TOK1, registeredAtMs: CLOCK }) }
    state1 = 'off'; h1.ctrl.onPushChangeEvent()
    return Promise.resolve({ disabled: true, enrollmentId: ID1 })
  })
  let gated1 = false
  h1.setTxCommitHook(async () => { if (!gated1) { gated1 = true; c1Entered.resolve(); return c1Gate.promise } return 'ok' })
  const on1 = h1.ctrl.enable()
  await c1Entered.promise
  expect(h1.updates.write).toBe(1)
  expect(await h1.ctrl.disableExplicit()).toBe(PUSH_MESSAGES.offSaved)
  expect(h1.counts.disable).toBe(1)
  c1Gate.resolve('ok')
  expect(await on1).toBeNull()
  await h1.waitSettled()
  expect(h1.updates.delete).toBe(1)
  expect(h1.doc![NATIVE_PUSH_FIELD]).toBeUndefined()
  expect(await h1.ctrl.status()).toBe(formatPushStatus('off', 'absent'))

  // 2. Replacement wins after off -> scheduled delete sees ID2 !== ID1 and preserves replacement bytes
  const h2 = await makeHarness()
  const replCipher = await sealPushRecord({ uid: OWNER, enrollmentId: ID2, registeredAtMs: CLOCK + 5_000, token: TOK2 }, h2.keys!.key, CLOCK + 5_000)
  const c2Entered = deferred<void>(), c2Gate = deferred<'fail'>()
  h2.setOnBridge(req => req.op === 'status' ? Promise.resolve({ state: 'off' }) : req.op === 'enable' ? Promise.resolve({ enrollmentId: ID1, token: TOK1, registeredAtMs: CLOCK }) : Promise.resolve({ disabled: true, enrollmentId: ID1 }))
  let gated2 = false
  h2.setTxCommitHook(async () => { if (!gated2) { gated2 = true; c2Entered.resolve(); return c2Gate.promise } return 'ok' })
  const on2 = h2.ctrl.enable()
  await c2Entered.promise
  expect(await h2.ctrl.disableExplicit()).toBe(PUSH_MESSAGES.offSaved)
  h2.doc![NATIVE_PUSH_FIELD] = replCipher
  c2Gate.resolve('fail')
  expect(await on2).toBeNull()
  await h2.waitSettled()
  expect(h2.updates.delete).toBe(0)
  expect(h2.doc![NATIVE_PUSH_FIELD]).toBe(replCipher)

  // 3. Key loss during scheduled deletion -> 0 deletes, slot survives intact, honest offSaved made no global confirmation
  const h3 = await makeHarness()
  const sealed3 = await sealPushRecord({ uid: OWNER, enrollmentId: ID1, registeredAtMs: CLOCK, token: TOK1 }, h3.keys!.key, CLOCK)
  h3.doc![NATIVE_PUSH_FIELD] = sealed3
  const g3Entered = deferred<void>(), g3Gate = deferred<void>()
  h3.setOnBridge(() => Promise.resolve({ disabled: true, enrollmentId: ID1 }))
  h3.setTxGetHook(async () => { g3Entered.resolve(); await g3Gate.promise })
  expect(await h3.ctrl.disableExplicit()).toBe(PUSH_MESSAGES.offSaved)
  await g3Entered.promise
  h3.keys = null
  g3Gate.resolve()
  await h3.waitSettled()
  expect(h3.updates.delete).toBe(0)
  expect(h3.doc![NATIVE_PUSH_FIELD]).toBe(sealed3)

  // 4. Binding drift while disable held (handler, doc, or auth swapped singly) -> silent null, 0 deletes, slot intact
  for (const swap of ['handler', 'doc', 'auth'] as const) {
    const h4 = await makeHarness()
    const sealed4 = await sealPushRecord({ uid: OWNER, enrollmentId: ID1, registeredAtMs: CLOCK, token: TOK1 }, h4.keys!.key, CLOCK)
    h4.doc![NATIVE_PUSH_FIELD] = sealed4
    const dEntered = deferred<void>(), dGate = deferred<unknown>()
    h4.setOnBridge(() => (dEntered.resolve(), dGate.promise))
    const offP = h4.ctrl.disableExplicit()
    await dEntered.promise
    if (swap === 'handler') h4.handler = h4.makeHandler()
    else if (swap === 'doc') h4.docObj = { tag: 'doc-2' }
    else { const u = h4.currentUser; h4.authObj = { currentUser: u } }
    dGate.resolve({ disabled: true, enrollmentId: ID1 })
    expect(await offP, `binding drift (${swap}) suppresses off result`).toBeNull()
    await h4.waitSettled()
    expect(h4.updates.delete).toBe(0)
    expect(h4.doc![NATIVE_PUSH_FIELD]).toBe(sealed4)
  }
})

test('two-window late write followed by online retry: no global confirmation, status exposes surviving entry, retry cleans slot', async () => {
  const sharedDoc: { doc: Record<string, unknown> | null } = { doc: { kdf: { v: 1, salt: SALT }, email: 'owner@test' } }
  const winA = await makeHarness({ sharedDoc })
  const winB = await makeHarness({ sharedDoc })
  const phone = { state: 'off' as 'off' | 'ready', durableId: null as string | null }
  const wireShell = (w: typeof winA) => {
    w.setOnBridge(req => {
      if (req.op === 'status') return Promise.resolve({ state: phone.state })
      if (req.op === 'enable') { phone.state = 'ready'; phone.durableId = ID1; return Promise.resolve({ enrollmentId: ID1, token: TOK1, registeredAtMs: CLOCK }) }
      if (req.op === 'disable') { phone.state = 'off'; return Promise.resolve({ disabled: true, enrollmentId: phone.durableId }) }
      return Promise.resolve({ error: 'unavailable' })
    })
  }
  wireShell(winA); wireShell(winB)

  // Window A submits enrollment against absent slot and holds commit
  const commitEntered = deferred<void>(), commitGate = deferred<'ok'>()
  winA.setTxCommitHook(async () => { commitEntered.resolve(); return commitGate.promise })
  const onA = winA.ctrl.enable()
  await commitEntered.promise

  // Window B stops the phone while A's commit is still in flight -> offSaved (no global confirmation!), B's delete sees absence
  const offB1 = await winB.ctrl.disableExplicit()
  expect(offB1).toBe(PUSH_MESSAGES.offSaved)
  expect(offB1).not.toContain('Account removal confirmed')
  await winB.waitSettled()
  expect(winB.updates.delete).toBe(0)

  // Window A's late write commits -> ID1 survives on the server; Window B status honestly exposes Entry present, match unverified
  commitGate.resolve('ok')
  await onA
  await winA.waitSettled()
  const surviving = sharedDoc.doc![NATIVE_PUSH_FIELD]
  expect((await openPushRecord(surviving, OWNER, winB.keys!.key, CLOCK))?.enrollmentId).toBe(ID1)
  expect(await winB.ctrl.status()).toBe(formatPushStatus('off', 'Entry present, match unverified', { accountMode: 'v1' }))

  // Online retry in Window B removes the surviving matching slot and subsequent status reports off/absent
  expect(await winB.ctrl.disableExplicit()).toBe(PUSH_MESSAGES.offSaved)
  await winB.waitSettled()
  expect(winB.updates.delete).toBe(1)
  expect(sharedDoc.doc![NATIVE_PUSH_FIELD]).toBeUndefined()
  expect(await winB.ctrl.status()).toBe(formatPushStatus('off', 'absent'))
})
test('lifecycle: external departure vs same-owner reload, event bursts coalescing, registering->failed->late recovery', async () => {
  // 1. External departure -> local disable only, 0 profile; same-owner invalidateWork -> 0 disable
  const h = await makeHarness()
  const enEntered = deferred<void>(), enGate = deferred<unknown>()
  h.setOnBridge(req => req.op === 'status' ? Promise.resolve({ state: 'off' }) : req.op === 'enable' ? (enEntered.resolve(), enGate.promise) : Promise.resolve({ disabled: true, enrollmentId: ID1 }))
  const run = h.ctrl.enable()
  await enEntered.promise
  h.ctrl.invalidateWork()
  expect(h.counts.disable).toBe(0)
  enGate.resolve({ enrollmentId: ID1, token: TOK1, registeredAtMs: CLOCK })
  expect(await run).toBeNull()
  h.ctrl.onAccountDeparture()
  expect(h.counts.disable).toBe(1)
  expect(h.counts.runTransaction).toBe(0)

  // 2. Event bursts during enable coalesce to 1 follow-up pull (awaited deterministically, no sleep) with 0 redundant writes
  const h2 = await makeHarness()
  let phoneState: 'off' | 'registering' | 'failed' | 'ready' = 'off'
  let phoneTuple = { enrollmentId: ID1, token: TOK1, registeredAtMs: CLOCK }
  const enEntered2 = deferred<void>(), enGate2 = deferred<unknown>()
  h2.setOnBridge(req => {
    if (req.op === 'status') return Promise.resolve({ state: phoneState })
    if (req.op === 'enable') { enEntered2.resolve(); return enGate2.promise }
    if (req.op === 'refresh') return Promise.resolve(phoneTuple)
    return Promise.resolve({ disabled: true, enrollmentId: ID1 })
  })
  const on2 = h2.ctrl.enable()
  await enEntered2.promise
  for (let i = 0; i < 5; i++) h2.ctrl.onPushChangeEvent()
  expect(h2.counts.status, '5-event burst triggers 0 extra status calls while enable is busy').toBe(1)
  expect(h2.counts.readServer, '0 extra profile reads during enable burst').toBe(1)
  expect(h2.counts.refresh, '0 refreshes during enable burst').toBe(0)
  let h2PostReadKdf = 0
  const h2Pull2Done = deferred<void>()
  h2.setKdfCurrentHook(() => { if (h2.counts.readServer === 2 && ++h2PostReadKdf === 3) h2Pull2Done.resolve(); return h2.keys })
  phoneState = 'ready'
  enGate2.resolve(phoneTuple)
  expect(await on2).toBe(PUSH_MESSAGES.enrolled)
  await h2Pull2Done.promise
  await h2.waitSettled()
  h2.setKdfCurrentHook(null)
  expect(h2.counts.readServer).toBe(2) // baseline + 1 coalesced follow-up pull
  expect(h2.counts.txUpdate).toBe(1) // identical tuple cost 0 writes

  // 3. registering -> failed -> late recovery (strictly newer callback updates matching ID, even if only time changed)
  const readsBefore = h2.counts.readServer
  phoneState = 'registering'
  await h2.ctrl.pull()
  phoneState = 'failed'
  await h2.ctrl.pull()
  expect(h2.counts.readServer).toBe(readsBefore)
  phoneState = 'ready'
  phoneTuple = { enrollmentId: ID1, token: TOK2, registeredAtMs: CLOCK }
  await h2.ctrl.pull()
  expect(h2.counts.txUpdate).toBe(1)
  phoneTuple = { enrollmentId: ID2, token: TOK2, registeredAtMs: CLOCK + 5000 }
  await h2.ctrl.pull()
  expect(h2.counts.txUpdate).toBe(1)
  phoneTuple = { enrollmentId: ID1, token: TOK1, registeredAtMs: CLOCK + 2000 }
  await h2.ctrl.pull()
  expect(h2.counts.txUpdate, 'same ID with newer time alone publishes').toBe(2)
  expect((await openPushRecord(h2.doc![NATIVE_PUSH_FIELD], OWNER, h2.keys!.key, CLOCK + 2000))?.registeredAtMs).toBe(CLOCK + 2000)
  phoneTuple = { enrollmentId: ID1, token: TOK2, registeredAtMs: CLOCK + 5000 }
  await h2.ctrl.pull()
  expect(h2.counts.readServer).toBeGreaterThan(readsBefore)
  expect(h2.counts.txUpdate).toBe(3)
  expect((await openPushRecord(h2.doc![NATIVE_PUSH_FIELD], OWNER, h2.keys!.key, CLOCK + 5000))?.token).toBe(TOK2)

  // Missing slot -> refresh never recreates
  delete h2.doc![NATIVE_PUSH_FIELD]
  phoneTuple = { enrollmentId: ID1, token: TOK2, registeredAtMs: CLOCK + 9000 }
  await h2.ctrl.pull()
  expect(h2.counts.txUpdate).toBe(3)
  expect(h2.doc![NATIVE_PUSH_FIELD]).toBeUndefined()
})

test('lifecycle: cold-start revocation completes in both readiness orders, preserves replacement, discards on departure/supersession', async () => {
  // Helper: cold-start harness with both readiness gates closed and a shell that actually transitions denied -> off
  async function startColdRevocation(slotId: string) {
    const h = await makeHarness()
    const readyKeys = h.keys!
    h.doc![NATIVE_PUSH_FIELD] = await sealPushRecord({ uid: OWNER, enrollmentId: slotId, registeredAtMs: CLOCK - 1000, token: TOK1 }, readyKeys.key, CLOCK)
    h.keys = null
    h.pageReady = false
    let state: 'denied' | 'off' = 'denied'
    h.setOnBridge(req => {
      if (req.op === 'status') return Promise.resolve({ state })
      if (req.op === 'disable') { state = 'off'; h.ctrl.onPushChangeEvent(); return Promise.resolve({ disabled: true, enrollmentId: ID1 }) }
      return Promise.resolve({ error: 'unavailable' })
    })
    await h.ctrl.pull()
    expect(state).toBe('off')
    expect(h.counts.disable).toBe(1)
    expect(h.counts.runTransaction).toBe(0)
    return { h, readyKeys, getState: () => state }
  }

  // Order A: keys ready first, then page ready -> 1 disable, 1 tx, matching slot deleted, no extra tx on later pull
  const a = await startColdRevocation(ID1)
  a.h.keys = a.readyKeys
  a.h.ctrl.onKeysReady(a.readyKeys)
  await a.h.waitSettled()
  expect(a.h.counts.runTransaction, 'still waiting for pageReady').toBe(0)
  a.h.pageReady = true
  a.h.ctrl.onPageReady()
  await a.h.waitSettled()
  expect(a.h.counts.disable).toBe(1)
  expect(a.h.counts.runTransaction).toBe(1)
  expect(a.h.doc![NATIVE_PUSH_FIELD]).toBeUndefined()
  await a.h.ctrl.pull()
  expect(a.h.counts.runTransaction, 'one-shot: later pull makes 0 more transactions').toBe(1)

  // Order B: page ready first, then keys ready -> 1 disable, 1 tx, matching slot deleted
  const b = await startColdRevocation(ID1)
  b.h.pageReady = true
  b.h.ctrl.onPageReady()
  await b.h.waitSettled()
  expect(b.h.counts.runTransaction, 'still waiting for keys').toBe(0)
  b.h.keys = b.readyKeys
  b.h.ctrl.onKeysReady(b.readyKeys)
  await b.h.waitSettled()
  expect(b.h.counts.disable).toBe(1)
  expect(b.h.counts.runTransaction).toBe(1)
  expect(b.h.doc![NATIVE_PUSH_FIELD]).toBeUndefined()

  // Replacement preserved: slot has ID2 while revoked phone had ID1
  const c = await startColdRevocation(ID2)
  const kept = c.h.doc![NATIVE_PUSH_FIELD]
  c.h.keys = c.readyKeys; c.h.pageReady = true
  c.h.ctrl.onKeysReady(c.readyKeys)
  await c.h.waitSettled()
  expect(c.h.counts.runTransaction).toBe(1)
  expect(c.h.counts.txUpdate).toBe(0)
  expect(c.h.doc![NATIVE_PUSH_FIELD]).toBe(kept)

  // Departure and supersession discard pending revocation (0 tx)
  const d = await startColdRevocation(ID1)
  d.h.ctrl.onPageDeparture()
  d.h.keys = d.readyKeys; d.h.pageReady = true
  d.h.ctrl.onKeysReady(d.readyKeys)
  await d.h.waitSettled()
  expect(d.h.counts.runTransaction).toBe(0)
  expect(typeof d.h.doc![NATIVE_PUSH_FIELD]).toBe('string')

  const s = await startColdRevocation(ID1)
  s.h.ctrl.invalidateWork()
  s.h.keys = s.readyKeys; s.h.pageReady = true
  s.h.ctrl.onKeysReady(s.readyKeys)
  await s.h.waitSettled()
  expect(s.h.counts.runTransaction, 'supersession discarded pending revocation').toBe(0)
  expect(typeof s.h.doc![NATIVE_PUSH_FIELD]).toBe('string')

  // Offline failure during ready revocation tries once (no automatic retry loop)
  const e = await startColdRevocation(ID1)
  e.h.setTxGetHook(() => { throw new Error('offline') })
  e.h.keys = e.readyKeys; e.h.pageReady = true
  e.h.ctrl.onPageReady()
  await e.h.waitSettled()
  expect(e.h.counts.runTransaction).toBe(1)
  e.h.setTxGetHook(null)
  await e.h.ctrl.pull()
  expect(e.h.counts.runTransaction, 'ordinary offline retry stays explicit').toBe(1)

  // Pending cold cleanup: enable when newly ready kicks owed removal once and answers Busy with 0 prompts
  const g1 = await startColdRevocation(ID1)
  g1.h.keys = g1.readyKeys; g1.h.pageReady = true
  expect(await g1.h.ctrl.enable(), 'pending cold removal refuses on before prompt').toBe(PUSH_MESSAGES.busy)
  expect(g1.h.counts.enable, 'zero consent prompts while pending removal').toBe(0)
  await g1.h.waitSettled()
  expect(g1.h.counts.runTransaction, 'pending removal ran once').toBe(1)
  expect(g1.h.doc![NATIVE_PUSH_FIELD], 'old slot removed').toBeUndefined()

  // Running cold cleanup: enable and status while removal tx.get is held answer Busy
  const g2 = await startColdRevocation(ID1)
  const remHit = deferred<void>(), remRel = deferred<void>()
  g2.h.setTxGetHook(async () => { remHit.resolve(); await remRel.promise })
  g2.h.keys = g2.readyKeys; g2.h.pageReady = true; g2.h.ctrl.onPageReady()
  await remHit.promise
  expect(await g2.h.ctrl.enable(), 'running removal refuses on before prompt').toBe(PUSH_MESSAGES.busy)
  expect(g2.h.counts.enable).toBe(0)
  expect(await g2.h.ctrl.status(), 'status during running removal answers Busy').toBe(PUSH_MESSAGES.busy)
  remRel.resolve(); await g2.h.waitSettled()
  expect(g2.h.counts.runTransaction).toBe(1); expect(g2.h.doc![NATIVE_PUSH_FIELD]).toBeUndefined()

  // Backfill: onKeysReady ignores handlerless/browser and late/stale key objects, and checks WeakSet first (1 kdfCurrent lookup across 1000 calls)
  const f = await makeHarness()
  const staleKeys = await makeSessionKeys(9)
  f.handler = null
  f.ctrl.onKeysReady(f.keys!)
  await f.waitSettled()
  expect(f.counts.status).toBe(0)
  f.handler = f.makeHandler()
  f.ctrl.onKeysReady(staleKeys)
  await f.waitSettled()
  expect(f.counts.status).toBe(0)
  let kdfLookups = 0
  f.setKdfCurrentHook(() => { kdfLookups++; return f.keys })
  for (let i = 0; i < 1000; i++) f.ctrl.onKeysReady(f.keys!)
  await f.waitSettled()
  expect(kdfLookups, 'seenReadyKeys.has checked before kdfCurrent lookup').toBe(1)
  expect(f.counts.status).toBe(1)
})

test('lifecycle: sticky failed-stop warning across status until retry or superseding enrollment, denial/refusal, disable/status/enable matrices', async () => {
  // 1. Failed explicit disable (shell transitions in-memory to off) -> status keeps warning on off & unknown -> retry succeeds -> warning cleared
  const h1 = await makeHarness()
  h1.doc![NATIVE_PUSH_FIELD] = await sealPushRecord({ uid: OWNER, enrollmentId: ID1, registeredAtMs: CLOCK - 1000, token: TOK1 }, h1.keys!.key, CLOCK)
  let state1: 'ready' | 'off' = 'ready', failDisable1 = true, failStatus1 = false
  h1.setOnBridge(req => {
    if (req.op === 'status') return failStatus1 ? Promise.resolve({ error: 'failed' }) : Promise.resolve({ state: state1 })
    if (req.op === 'disable') { state1 = 'off'; return failDisable1 ? Promise.resolve({ error: 'failed' }) : Promise.resolve({ disabled: true, enrollmentId: ID1 }) }
    return Promise.resolve({ error: 'unavailable' })
  })
  expect(await h1.ctrl.disableExplicit()).toBe(PUSH_MESSAGES.stopFailed)
  expect(h1.counts.runTransaction).toBe(0)
  expect(await h1.ctrl.status(), 'failed-stop warning preserved on later off status').toBe(formatPushStatus('off', 'Entry present, match unverified', { accountMode: 'v1', suffix: 'stop-failed' }))
  failStatus1 = true
  expect(await h1.ctrl.status(), 'failed-stop warning preserved on unknown status').toBe(formatPushStatus('unknown', 'unverified', 'stop-failed'))
  failStatus1 = false; failDisable1 = false
  expect(await h1.ctrl.disableExplicit()).toBe(PUSH_MESSAGES.offSaved)
  await h1.waitSettled()
  expect(h1.doc![NATIVE_PUSH_FIELD]).toBeUndefined()
  expect(await h1.ctrl.status(), 'warning cleared after acknowledged stop').toBe(formatPushStatus('off', 'absent'))

  // 2. Automatic pull denial stop failure also sticks until genuinely superseding enrollment (cancelled enable keeps warning)
  const h2 = await makeHarness()
  h2.doc![NATIVE_PUSH_FIELD] = await sealPushRecord({ uid: OWNER, enrollmentId: ID1, registeredAtMs: CLOCK - 1000, token: TOK1 }, h2.keys!.key, CLOCK)
  let state2: 'denied' | 'off' | 'ready' = 'denied', enableOutcome2: 'cancel' | 'ok' = 'cancel'
  h2.setOnBridge(req => {
    if (req.op === 'status') return Promise.resolve({ state: state2 })
    if (req.op === 'disable') { state2 = 'off'; return Promise.resolve({ error: 'failed' }) }
    if (req.op === 'enable') {
      if (enableOutcome2 === 'cancel') return Promise.resolve({ error: 'cancelled' })
      state2 = 'ready'; return Promise.resolve({ enrollmentId: ID2, token: TOK2, registeredAtMs: CLOCK })
    }
    if (req.op === 'refresh') return Promise.resolve({ enrollmentId: ID2, token: TOK2, registeredAtMs: CLOCK })
    return Promise.resolve({ error: 'unavailable' })
  })
  await h2.ctrl.pull()
  expect(state2).toBe('off')
  expect(await h2.ctrl.status(), 'automatic stop failure preserved on off status').toBe(formatPushStatus('off', 'Entry present, match unverified', { accountMode: 'v1', suffix: 'stop-failed' }))
  expect(await h2.ctrl.enable()).toBe(PUSH_MESSAGES.setupCancelled)
  expect(await h2.ctrl.status(), 'cancelled enable does not clear failed-stop warning').toBe(formatPushStatus('off', 'Entry present, match unverified', { accountMode: 'v1', suffix: 'stop-failed' }))
  enableOutcome2 = 'ok'
  expect(await h2.ctrl.enable()).toBe(PUSH_MESSAGES.enrolled)
  expect(await h2.ctrl.status()).toBe(formatPushStatus('ready', 'matched', { mode: 'v1' }))
  state2 = 'off'
  expect(await h2.ctrl.status(), 'genuinely superseding enrollment cleared failed-stop warning').toBe(formatPushStatus('off', 'Entry present, match unverified', { accountMode: 'v1' }))

  // 3. Permission refusal (enable -> denied, recheck -> off => 0 disable) vs permission loss (refresh -> denied -> stop)
  const h3 = await makeHarness()
  h3.setOnBridge(req => req.op === 'status' ? Promise.resolve({ state: 'off' }) : Promise.resolve({ error: 'denied' }))
  expect(await h3.ctrl.enable()).toBe(PUSH_MESSAGES.allowAlertsInSettings)
  expect(h3.counts.disable).toBe(0); expect(h3.counts.status).toBe(2)

  // Null / different / matching disable matrix: all answer offSaved; only non-null matching ID deletes
  const h5 = await makeHarness()
  const sealed5 = await sealPushRecord({ uid: OWNER, enrollmentId: ID1, registeredAtMs: CLOCK, token: TOK1 }, h5.keys!.key, CLOCK)
  h5.doc![NATIVE_PUSH_FIELD] = sealed5
  h5.setOnBridge(() => Promise.resolve({ disabled: true, enrollmentId: null }))
  expect(await h5.ctrl.disableExplicit()).toBe(PUSH_MESSAGES.offSaved)
  await h5.waitSettled()
  expect(h5.counts.runTransaction, 'null ID schedules zero deletion transactions').toBe(0)
  expect(h5.doc![NATIVE_PUSH_FIELD]).toBe(sealed5)
  h5.setOnBridge(() => Promise.resolve({ disabled: true, enrollmentId: ID2 }))
  expect(await h5.ctrl.disableExplicit()).toBe(PUSH_MESSAGES.offSaved)
  await h5.waitSettled()
  expect(h5.updates.delete, 'different enrollment ID left untouched').toBe(0)
  expect(h5.doc![NATIVE_PUSH_FIELD], 'non-matching slot preserved').toBe(sealed5)
  h5.setOnBridge(() => Promise.resolve({ disabled: true, enrollmentId: ID1 }))
  expect(await h5.ctrl.disableExplicit()).toBe(PUSH_MESSAGES.offSaved)
  await h5.waitSettled()
  expect(h5.updates.delete, 'matching enrollment ID deleted').toBe(1)
  expect(h5.doc![NATIVE_PUSH_FIELD]).toBeUndefined()

  // Status snapshot matrix (absent, matched, different, Entry present match unverified, denied/stop-failed)
  const h6 = await makeHarness()
  h6.setOnBridge(req => req.op === 'status' ? Promise.resolve({ state: 'ready' }) : req.op === 'refresh' ? Promise.resolve({ enrollmentId: ID1, token: TOK1, registeredAtMs: CLOCK }) : Promise.resolve({ error: 'failed' }))
  expect(await h6.ctrl.enable()).toBe(PUSH_MESSAGES.runOffFirst)
  expect(await h6.ctrl.status()).toBe(formatPushStatus('ready', 'absent', { mode: 'v1' }))
  h6.doc![NATIVE_PUSH_FIELD] = await sealPushRecord({ uid: OWNER, enrollmentId: ID1, registeredAtMs: CLOCK, token: TOK1 }, h6.keys!.key, CLOCK)
  expect(await h6.ctrl.status()).toBe(formatPushStatus('ready', 'matched', { mode: 'v1' }))
  h6.doc![NATIVE_PUSH_FIELD] = await sealPushRecord({ uid: OWNER, enrollmentId: ID1, registeredAtMs: CLOCK - 1, token: TOK1 }, h6.keys!.key, CLOCK)
  expect(await h6.ctrl.status()).toBe(formatPushStatus('ready', 'different', { mode: 'v1', accountMode: 'v1' }))
  h6.setOnBridge(req => req.op === 'status' ? Promise.resolve({ state: 'off' }) : Promise.resolve({ error: 'unavailable' }))
  expect(await h6.ctrl.status()).toBe(formatPushStatus('off', 'Entry present, match unverified', { accountMode: 'v1' }))
  h6.setOnBridge(req => req.op === 'status' ? Promise.resolve({ state: 'denied' }) : Promise.resolve({ error: 'failed' }))
  expect(await h6.ctrl.status()).toBe(formatPushStatus('denied', 'unverified', 'stop-failed'))

  // enable error matrix + present null / KDF / salt mismatch / newer-slot refusal
  const h7 = await makeHarness()
  h7.setOnBridge(req => req.op === 'status' ? Promise.resolve({ state: 'off' }) : Promise.resolve({ error: 'cancelled' }))
  expect(await h7.ctrl.enable()).toBe(PUSH_MESSAGES.setupCancelled)
  let busyFlip = 0
  h7.setOnBridge(req => req.op === 'status' ? Promise.resolve({ state: ++busyFlip === 1 ? 'off' : 'ready' }) : Promise.resolve({ error: 'busy' }))
  expect(await h7.ctrl.enable()).toBe(PUSH_MESSAGES.runOffFirst)
  for (const reply of [
    () => Promise.resolve({ error: 'busy' }),
    () => Promise.resolve({ error: 'unavailable' }),
    () => Promise.resolve({ error: 'failed' }),
    () => 'not-a-promise',
    () => Promise.reject(new Error('raw-secret-err')),
    () => { throw new Error('sync-boom') },
  ]) {
    h7.setOnBridge(req => req.op === 'status' ? Promise.resolve({ state: 'off' }) : reply())
    expect(await h7.ctrl.enable()).toBe(PUSH_MESSAGES.enrollmentUnconfirmed)
  }
  h7.setOnBridge(req => req.op === 'status' ? Promise.resolve({ state: 'off' }) : Promise.resolve({ enrollmentId: ID2, token: TOK2, registeredAtMs: CLOCK }))
  h7.doc![NATIVE_PUSH_FIELD] = null
  expect(await h7.ctrl.enable()).toBe(PUSH_MESSAGES.enrollmentUnconfirmed)
  expect(await h7.ctrl.status()).toBe(formatPushStatus('off', 'unverified'))
  h7.doc![NATIVE_PUSH_FIELD] = await sealPushRecord({ uid: OWNER, enrollmentId: ID1, registeredAtMs: CLOCK, token: TOK1 }, h7.keys!.key, CLOCK)
  expect(await h7.ctrl.enable()).toBe(PUSH_MESSAGES.enrollmentUnconfirmed)
  h7.doc = { kdf: { v: 1, salt: 'CAgICAgICAgICAgICAgICA==' } }
  expect(await h7.ctrl.enable()).toBe(PUSH_MESSAGES.enrollmentUnconfirmed)
  h7.doc = { kdf: { v: 2, salt: SALT } }
  expect(await h7.ctrl.enable()).toBe(PUSH_MESSAGES.enrollmentUnconfirmed)
  h7.doc = {}
  expect(await h7.ctrl.enable()).toBe(PUSH_MESSAGES.enrollmentUnconfirmed)

  // refresh -> denied: recheck ready -> 0 disable; recheck denied -> awaits local reply only (denied/unverified/allow-settings) and schedules matching cleanup
  const h8 = await makeHarness()
  h8.doc![NATIVE_PUSH_FIELD] = await sealPushRecord({ uid: OWNER, enrollmentId: ID1, registeredAtMs: CLOCK, token: TOK1 }, h8.keys!.key, CLOCK)
  h8.setOnBridge(req => req.op === 'status' ? Promise.resolve({ state: 'ready' }) : req.op === 'refresh' ? Promise.resolve({ error: 'denied' }) : Promise.resolve({ disabled: true, enrollmentId: ID1 }))
  await h8.ctrl.pull()
  expect(h8.counts.disable).toBe(0)
  let statusCalls = 0
  h8.setOnBridge(req => {
    if (req.op === 'status') return Promise.resolve({ state: ++statusCalls === 1 ? 'ready' : 'denied' })
    if (req.op === 'refresh') return Promise.resolve({ error: 'denied' })
    return Promise.resolve({ disabled: true, enrollmentId: ID1 })
  })
  expect(await h8.ctrl.status()).toBe(formatPushStatus('denied', 'unverified', 'allow-settings'))
  expect(h8.counts.disable).toBe(1)
  await h8.waitSettled()
  expect(h8.doc![NATIVE_PUSH_FIELD]).toBeUndefined()

  // onSignOut with rejected disable does not throw and allows Try Again retry
  const h9 = await makeHarness()
  let rejOnce = true
  h9.setOnBridge(() => rejOnce ? ((rejOnce = false), Promise.reject(new Error('boom'))) : Promise.resolve({ disabled: true, enrollmentId: null }))
  h9.inSignOutOrDeparture = true
  expect(() => h9.ctrl.onSignOut()).not.toThrow()
  await h9.waitSettled()
  expect(h9.counts.disable).toBe(1)
  expect(() => h9.ctrl.onSignOut()).not.toThrow()
  await h9.waitSettled()
  expect(h9.counts.disable).toBe(2)
})

test('exceptions & sign-out independence: throwing kdfCurrent, throwing then getter, sentinel error containment', async () => {
  const SENTINEL = 'SENTINEL_RAW_EXCEPTION_7741'

  // 1. Throwing kdfCurrent on sign-out -> disable still posts synchronously, 0 kdfCurrent calls, 0 exit tx
  const h1 = await makeHarness()
  let kdfThrows = 0
  h1.setKdfCurrentHook(() => { kdfThrows++; throw new Error(SENTINEL) })
  h1.inSignOutOrDeparture = true
  expect(() => h1.ctrl.onSignOut()).not.toThrow()
  expect(h1.counts.disable, 'sign-out posts disable even when kdfCurrent throws').toBe(1)
  await h1.waitSettled()
  expect(kdfThrows, 'onSignOut never calls kdfCurrent').toBe(0)
  expect(h1.counts.runTransaction).toBe(0)

  // 2. Throwing kdfCurrent on explicit off (immediate and inside scheduled deletion tx.get) -> posts disable once, returns offSaved, no sentinel leak
  const h3 = await makeHarness()
  h3.setOnBridge(() => Promise.resolve({ disabled: true, enrollmentId: ID1 }))
  h3.setKdfCurrentHook(() => { throw new Error(SENTINEL) })
  const offMsg = await h3.ctrl.disableExplicit()
  expect(h3.counts.disable).toBe(1)
  expect(offMsg).toBe(PUSH_MESSAGES.offSaved)
  expect(offMsg).not.toContain(SENTINEL)
  await h3.waitSettled()
  expect(h3.counts.runTransaction).toBe(0)

  const h3b = await makeHarness()
  const sealed3b = await sealPushRecord({ uid: OWNER, enrollmentId: ID1, registeredAtMs: CLOCK - 1000, token: TOK1 }, h3b.keys!.key, CLOCK)
  h3b.doc![NATIVE_PUSH_FIELD] = sealed3b
  h3b.setOnBridge(() => Promise.resolve({ disabled: true, enrollmentId: ID1 }))
  h3b.setTxGetHook(() => { h3b.setKdfCurrentHook(() => { throw new Error(SENTINEL) }) })
  const lateOffMsg = await h3b.ctrl.disableExplicit()
  expect(lateOffMsg).toBe(PUSH_MESSAGES.offSaved)
  await h3b.waitSettled()
  expect(h3b.counts.disable).toBe(1); expect(h3b.counts.txGet).toBe(1); expect(h3b.counts.txUpdate).toBe(0)
  expect(h3b.doc![NATIVE_PUSH_FIELD]).toBe(sealed3b)

  // 3. Synthetic throwing `then` getter returned by postMessage -> contained in callBridge across all ops + sign-out
  const throwingThen = () => {
    const o = {}
    Object.defineProperty(o, 'then', { get() { throw new Error(SENTINEL) } })
    return o
  }
  const h4 = await makeHarness()
  h4.setOnBridge(req => req.op === 'status' ? Promise.resolve({ state: 'off' }) : throwingThen())
  const enMsg = await h4.ctrl.enable()
  expect(enMsg).toBe(PUSH_MESSAGES.enrollmentUnconfirmed)
  expect(enMsg).not.toContain(SENTINEL)

  h4.setOnBridge(() => throwingThen())
  const stMsg = await h4.ctrl.status()
  expect(stMsg).toBe(formatPushStatus('unknown', 'unverified'))
  expect(stMsg).not.toContain(SENTINEL)

  const offFailMsg = await h4.ctrl.disableExplicit()
  expect(offFailMsg).toBe(PUSH_MESSAGES.stopFailed)
  expect(offFailMsg).not.toContain(SENTINEL)

  await expect(h4.ctrl.pull()).resolves.toBeUndefined()
  h4.inSignOutOrDeparture = true
  expect(() => h4.ctrl.onSignOut()).not.toThrow()
  await h4.waitSettled()
})

test('no disclosure: console never logs tokens, enrollment IDs, or raw errors across success, error, and sign-out paths', async () => {
  const seen: string[] = []
  const verbs = ['log', 'debug', 'info', 'warn', 'error'] as const
  const orig = Object.fromEntries(verbs.map(v => [v, console[v]])) as Record<(typeof verbs)[number], typeof console.log>
  const serializeArg = (a: unknown): string => `${String(a)} ${inspect(a, { depth: 8, showHidden: true })}`
  for (const v of verbs) console[v] = (...args: unknown[]) => { seen.push(args.map(serializeArg).join(' ')) }
  const sentinels = [TOK1, TOK2, ID1, ID2, 'RAW_ERR_BRIDGE_91', 'RAW_ERR_THEN_92', 'RAW_ERR_KDF_93', 'RAW_ERR_READ_94', 'RAW_ERR_TX_95']
  try {
    // Success cycle: enable -> rotate -> status -> off
    const h = await makeHarness()
    let t = CLOCK, tok = TOK1
    h.setOnBridge(req =>
      req.op === 'status' ? Promise.resolve({ state: t === CLOCK ? 'off' : 'ready' })
      : req.op === 'enable' ? Promise.resolve({ enrollmentId: ID1, token: tok, registeredAtMs: t })
      : req.op === 'refresh' ? Promise.resolve({ enrollmentId: ID1, token: tok, registeredAtMs: t })
      : Promise.resolve({ disabled: true, enrollmentId: ID1 }),
    )
    expect(await h.ctrl.enable()).toBe(PUSH_MESSAGES.enrolled)
    t = CLOCK + 5000; tok = TOK2
    await h.ctrl.pull()
    expect(await h.ctrl.status()).toBe(formatPushStatus('ready', 'matched', { mode: 'v1' }))
    expect(await h.ctrl.disableExplicit()).toBe(PUSH_MESSAGES.offSaved)
    await h.waitSettled()

    // Error paths: rejecting bridge, throwing then getter, throwing kdfCurrent, failing readServer & runTransaction
    const hErr = await makeHarness()
    hErr.setOnBridge(() => Promise.reject(new Error('RAW_ERR_BRIDGE_91')))
    expect(await hErr.ctrl.status()).toBe(formatPushStatus('unknown', 'unverified'))
    const badThen = {}; Object.defineProperty(badThen, 'then', { get() { throw new Error('RAW_ERR_THEN_92') } })
    hErr.setOnBridge(() => badThen)
    expect(await hErr.ctrl.disableExplicit()).toBe(PUSH_MESSAGES.stopFailed)
    hErr.setOnBridge(req =>
      req.op === 'status' ? Promise.resolve({ state: 'off' })
      : req.op === 'disable' ? Promise.resolve({ disabled: true, enrollmentId: ID1 })
      : Promise.resolve({ enrollmentId: ID2, token: TOK2, registeredAtMs: CLOCK }),
    )
    hErr.serverFlags.readErr = new Error('RAW_ERR_READ_94')
    expect(await hErr.ctrl.enable()).toBe(PUSH_MESSAGES.enrollmentUnconfirmed)
    hErr.serverFlags.readErr = null
    hErr.setTxGetHook(() => { throw new Error('RAW_ERR_TX_95') })
    expect(await hErr.ctrl.enable()).toBe(PUSH_MESSAGES.enrollmentUnconfirmed)
    hErr.setKdfCurrentHook(() => { throw new Error('RAW_ERR_KDF_93') })
    expect(await hErr.ctrl.disableExplicit()).toBe(PUSH_MESSAGES.offSaved)

    // Sign-out path with throwing kdfCurrent + rejecting disable
    hErr.setOnBridge(() => Promise.reject(new Error('RAW_ERR_BRIDGE_91')))
    hErr.inSignOutOrDeparture = true
    hErr.ctrl.onSignOut()
    await hErr.waitSettled()
  } finally {
    for (const v of verbs) console[v] = orig[v]
  }
  const joined = seen.join('\n')
  for (const secret of sentinels) expect(joined.includes(secret), `console leaked ${secret}`).toBe(false)
})
