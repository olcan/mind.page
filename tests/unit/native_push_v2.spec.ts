import { inspect, isDeepStrictEqual } from 'node:util'
import { expect, test } from '@playwright/test'
import { importV1Key } from '../../src/crypto.js'
import type { HiddenIndex, HiddenWrapper } from '../../src/hidden.js'
import type { BgDocSnapshot, BgReceipt } from '../../src/native_push_bg.js'
import type { KdfSessionKeys } from '../../src/kdf_session.js'
import { raisesLiveSignal, receiveSnapshot, type Receipt } from '../../src/live_signal.js'
import { serverConfirmed } from '../../src/snapshot.js'
import { SYNC_SIGN_ORDINARY_MS, createSyncSign, type SyncSignState } from '../../src/sync_sign.js'
import {
  NATIVE_PUSH_FIELD,
  PUSH_MAX_CIPHERTEXT_CHARS,
  PUSH_MAX_PLAINTEXT_BYTES,
  PUSH_MESSAGES,
  PUSH_TAP_TTL_MS,
  createNativePushController,
  formatPushStatus,
  getNativePushBridge,
  isValidAlertKey,
  isValidPushItemId,
  openPushRecord,
  parseNativePushV2Reply,
  parsePushRecord,
  sealPushRecord,
  serializePushRecord,
  type NativePushBridge,
  type NativePushHandler,
  type NativePushRequest,
  type PushProfileStore,
  type PushTapBlockerReason,
  type PushTapCueState,
  type PushTapTargetResult,
} from '../../src/native_push.js'

const OWNER = 'test-owner'
const CLOCK = 1_800_000_000_000
const SALT = 'BwcHBwcHBwcHBwcHBwcHBw=='
const ID1 = '00000000-0000-4000-8000-000000000001'
const ID2 = '00000000-0000-4000-8000-000000000002'
const ID3 = '00000000-0000-4000-8000-000000000003'
const TOK1 = '00ab'
const TOK2 = '00cd'
const KEY1_B64 = 'AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8='
const KEY2_B64 = 'AQIDBAUGBwgJCgsMDQ4PEBESExQVFhcYGRobHB0eHyA='
const DELETE_SENTINEL = Symbol('deleteField')

// Literal JSON examples from notes/design/mind_native_push.md §§5.2 & 5.4
const WIRE_V1_EXAMPLE =
  '{"v":1,"purpose":"mindpage.nativePush","uid":"test-owner","topic":"com.mind.page","environment":"production","enrollmentId":"00000000-0000-4000-8000-000000000001","registeredAtMs":1800000000000,"token":"00ab"}'
const WIRE_V2_EXAMPLE =
  '{"v":2,"purpose":"mindpage.nativePush","uid":"test-owner","topic":"com.mind.page","environment":"production","enrollmentId":"00000000-0000-4000-8000-000000000001","registeredAtMs":1800000000000,"token":"00ab","alertKey":"AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8="}'
const LITERAL_TAP = Object.freeze({
  tapId: ID2,
  id: 'todo-123',
  enrollmentId: ID1,
  tappedAtMs: 1_800_000_010_000,
  expiresAtMs: 1_800_000_040_000,
})

const makeKey = (byte: number) => importV1Key(new Uint8Array(32).fill(byte) as Uint8Array<ArrayBuffer>)
const makeSessionKeys = async (byte = 7, uid = OWNER, salt = SALT): Promise<KdfSessionKeys> => ({
  uid, salt, key: await makeKey(byte), v0Secret: 'synthetic-v0',
})

type Deferred<T = unknown> = { promise: Promise<T>; resolve: (v: T) => void; reject: (e: unknown) => void }
function deferred<T = unknown>(): Deferred<T> {
  let resolve!: (v: T) => void, reject!: (e: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

class FakeClock {
  wallMs: number
  monoMs: number
  private nextId = 1
  private timers = new Map<number, { dueMono: number; fn: () => void }>()
  constructor(wallMs = CLOCK, monoMs = 10_000) { this.wallMs = wallMs; this.monoMs = monoMs }
  setTimer = (fn: () => void, ms: number) => {
    const id = this.nextId++
    this.timers.set(id, { dueMono: this.monoMs + Math.max(0, ms), fn })
    return id
  }
  clearTimer = (id: unknown) => { this.timers.delete(id as number) }
  activeTimerCount = () => this.timers.size
  advance(ms: number) {
    this.wallMs += ms
    this.monoMs += ms
    this.fireDue()
  }
  // Simulates OS/JS timer suspension: clocks advance without firing timer callbacks yet.
  suspend(ms: number) {
    this.wallMs += ms
    this.monoMs += ms
  }
  fireDue() {
    while (true) {
      let next: { id: number; dueMono: number; fn: () => void } | null = null
      for (const [id, t] of this.timers) {
        if (t.dueMono <= this.monoMs && (!next || t.dueMono < next.dueMono)) next = { id, ...t }
      }
      if (!next) return
      this.timers.delete(next.id)
      next.fn()
    }
  }
}

async function flushMicrotasks(n = 32) {
  for (let i = 0; i < n; i++) await Promise.resolve()
}

async function makeV2Harness(init: {
  version?: 1 | 2
  clock?: FakeClock
  doc?: Record<string, unknown> | null
  sharedDoc?: { doc: Record<string, unknown> | null }
  keyByte?: number
  notebookReady?: boolean
  launchDone?: boolean
  serverConfirmed?: boolean
  serverCurrent?: boolean
  pageVisible?: boolean
} = {}) {
  const clock = init.clock ?? new FakeClock(CLOCK, 10_000)
  const version: 1 | 2 = init.version ?? 2
  let docObj: object | null = { tag: 'doc-1' }
  let currentUser: { uid: string } | null = { uid: OWNER }
  let authObj: { currentUser: { uid: string } | null } | null = {
    get currentUser() { return currentUser }, set currentUser(u) { currentUser = u },
  }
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
  let notebookReady = init.notebookReady ?? true
  let launchDone = init.launchDone ?? true
  let serverConfirmed = init.serverConfirmed ?? true
  let serverCurrent = init.serverCurrent ?? true
  let pageVisible = init.pageVisible ?? true
  let pageHidden = false
  let online = true
  let syncActive = true
  let hasBgBlocker = false
  let hasBgBlockerFn = () => hasBgBlocker
  let storeVisibleFn = (_s: string, _d: string) => true
  let latestRec: BgReceipt = { n: 1, current: true }
  const hiddenIdx: HiddenIndex = { byId: new Map(), byName: new Map(), quarantined: new Set() }
  const watches: Array<{ docId: string; unsubbed: boolean; emit: (s: BgDocSnapshot) => void; err: (e?: unknown) => void }> = []
  let hasBlocker: boolean | PushTapBlockerReason | null = false
  let hasBlockerFn: (purpose: 'tap' | 'background') => boolean | PushTapBlockerReason | null = () => hasBlocker
  let resolveTarget: (savedId: string) => PushTapTargetResult = id => ({ kind: 'ready', localId: `local-${id}` })
  let serverCheckFn: () => Promise<boolean> = () => Promise.resolve(true)
  const selectedIds: string[] = []
  let selectTargetFn: (localId: string) => boolean = localId => { selectedIds.push(localId); return true }
  const tapCueEvents: PushTapCueState[] = []
  let onTapCueHook: ((ev: PushTapCueState) => void) | null = null
  let serverCheckCalls = 0

  const bridgeCalls: NativePushRequest[] = []
  const counts = { status: 0, enable: 0, refresh: 0, disable: 0, takeTap: 0, claimTap: 0, badge: 0, takeBackgroundTarget: 0, readServer: 0, runTransaction: 0, txGet: 0, txUpdate: 0 }
  const updates = { write: 0, delete: 0 }
  let inFlight = 0
  const idleCbs = new Set<() => void>()
  const enter = () => { inFlight++ }
  const leave = () => { if (--inFlight === 0 && idleCbs.size > 0) { const list = [...idleCbs]; idleCbs.clear(); for (const r of list) r() } }
  const waitSettled = async () => {
    while (true) {
      if (inFlight > 0) await new Promise<void>(r => idleCbs.add(r))
      await new Promise<void>(r => setImmediate(r))
      if (inFlight === 0) return
    }
  }

  let onBridge: (req: NativePushRequest) => unknown = req =>
    req.op === 'status' ? Promise.resolve(version === 2 ? { state: 'off', mode: null } : { state: 'off' })
      : req.op === 'disable' ? Promise.resolve({ disabled: true, enrollmentId: null })
      : req.op === 'takeTap' ? Promise.resolve({ tap: null })
      : req.op === 'claimTap' ? Promise.resolve({ claimed: false })
      : req.op === 'badge' ? Promise.resolve({ accepted: true })
      : Promise.resolve({ error: 'unavailable' })

  const makeHandler = (): NativePushHandler => ({
    postMessage(req: NativePushRequest) {
      bridgeCalls.push({ ...req })
      counts[req.op]++
      enter()
      let out: unknown
      try { out = onBridge(req) } catch (e) { leave(); throw e }
      try {
        if (out && (typeof out === 'object' || typeof out === 'function') && typeof (out as { then?: unknown }).then === 'function') {
          return Promise.resolve(out).finally(leave)
        }
      } catch {}
      leave()
      return out
    },
  })
  let bridge: NativePushBridge | null = Object.freeze({ version, handler: makeHandler() })

  const docBox = init.sharedDoc ?? { doc: init.doc === undefined ? { kdf: { v: 1, salt: SALT }, email: 'owner@test' } : init.doc }
  let txGetHook: ((attempt: number, doc: Record<string, unknown> | null) => Promise<void> | void) | null = null
  let txCommitHook: ((attempt: number, patch: Record<string, unknown>) => Promise<'retry' | 'ok' | 'fail'> | 'retry' | 'ok' | 'fail') | null = null

  const profileStore: PushProfileStore = {
    readServer: async () => {
      counts.readServer++; enter()
      try {
        return { exists: docBox.doc !== null, data: docBox.doc ? { ...docBox.doc } : undefined, fromCache: false, hasPendingWrites: false }
      } finally { leave() }
    },
    runTransaction: async (_uid, body) => {
      counts.runTransaction++; enter()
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
            if (decision === 'fail') throw new Error('tx-commit-failed')
            if (docBox.doc) {
              if (applied.nativePushV1 === DELETE_SENTINEL) delete docBox.doc[NATIVE_PUSH_FIELD]
              else docBox.doc[NATIVE_PUSH_FIELD] = applied.nativePushV1
            }
          }
          return res
        }
        throw new Error('tx-too-many-retries')
      } finally { leave() }
    },
    deleteSentinel: () => DELETE_SENTINEL,
  }

  const ctrl = createNativePushController({
    ownerUid: OWNER,
    now: () => clock.wallMs,
    monoNow: () => clock.monoMs,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    document: () => docObj,
    bridge: () => bridge,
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
    kdfCurrent: () => keys,
    profileStore,
    notebookReady: () => notebookReady,
    launchDone: () => launchDone,
    serverConfirmed: () => serverConfirmed,
    serverCurrent: () => serverCurrent,
    pageVisible: () => pageVisible,
    pageHidden: () => pageHidden,
    online: () => online,
    syncActive: () => syncActive,
    hasBackgroundBlocker: () => hasBgBlockerFn(),
    latestReceipt: () => latestRec,
    hiddenIndex: () => hiddenIdx,
    rawEqual: isDeepStrictEqual,
    isStoreVisibleOnOwner: (savedId, storeId) => storeVisibleFn(savedId, storeId),
    watchItemDoc: (docId, onSnap, onError) => {
      const w = { docId, unsubbed: false, emit: (s: BgDocSnapshot) => { if (!w.unsubbed) onSnap(s) }, err: (e?: unknown) => { if (!w.unsubbed) onError(e ?? new Error('w')) } }
      watches.push(w)
      return () => { w.unsubbed = true }
    },
    serverCheck: () => { serverCheckCalls++; return serverCheckFn() },
    hasDraftOrEditorOrModal: (purpose: 'tap' | 'background') => hasBlockerFn(purpose),
    resolveTapTarget: id => resolveTarget(id),
    selectTapTarget: localId => selectTargetFn(localId),
    onTapCue: ev => {
      tapCueEvents.push(ev)
      if (onTapCueHook) onTapCueHook(ev)
    },
  })

  return {
    ctrl, clock, bridgeCalls, counts, updates, selectedIds,
    get serverCheckCalls() { return serverCheckCalls },
    get doc() { return docBox.doc }, set doc(d) { docBox.doc = d },
    get keys() { return keys }, set keys(k) { keys = k },
    set bridge(b: NativePushBridge | null) { bridge = b },
    set docObj(d: object | null) { docObj = d },
    set authObj(a: { currentUser: { uid: string } | null } | null) { authObj = a },
    set currentUser(u: { uid: string } | null) { currentUser = u },
    set authStateReceived(v: boolean) { authStateReceived = v },
    set confirmedUid(v: string | null) { confirmedUid = v },
    set actingUid(v: string | null) { actingUid = v },
    set signedIn(v: boolean) { signedIn = v },
    set isWritablePersonal(v: boolean) { isWritablePersonal = v },
    set pageReady(v: boolean) { pageReady = v },
    set inBlockedLifecycle(v: boolean) { inBlockedLifecycle = v },
    set inSignOutOrDeparture(v: boolean) { inSignOutOrDeparture = v },
    set kdfEnabled(v: boolean) { kdfEnabled = v },
    set kdfGen(v: number) { kdfGen = v },
    set notebookReady(v: boolean) { notebookReady = v },
    set launchDone(v: boolean) { launchDone = v },
    set serverConfirmed(v: boolean) { serverConfirmed = v },
    set serverCurrent(v: boolean) { serverCurrent = v },
    set pageVisible(v: boolean) { pageVisible = v },
    set pageHidden(v: boolean) { pageHidden = v },
    set online(v: boolean) { online = v },
    set syncActive(v: boolean) { syncActive = v },
    set hasBgBlocker(v: boolean) { hasBgBlocker = v },
    setHasBgBlocker: (fn: () => boolean) => { hasBgBlockerFn = fn },
    setStoreVisible: (fn: typeof storeVisibleFn) => { storeVisibleFn = fn },
    get latestRec() { return latestRec }, set latestRec(r: BgReceipt) { latestRec = r },
    hiddenIdx, watches,
    tapCueEvents,
    set hasBlocker(v: boolean | PushTapBlockerReason | null) { hasBlocker = v },
    setHasBlocker: (fn: (purpose: 'tap' | 'background') => boolean | PushTapBlockerReason | null) => { hasBlockerFn = fn },
    setResolveTarget: (fn: (id: string) => PushTapTargetResult) => { resolveTarget = fn },
    setSelectTarget: (fn: (localId: string) => boolean) => { selectTargetFn = fn },
    setOnTapCue: (fn: ((ev: PushTapCueState) => void) | null) => { onTapCueHook = fn },
    setServerCheck: (fn: () => Promise<boolean>) => { serverCheckFn = fn },
    setOnBridge: (fn: (req: NativePushRequest) => unknown) => { onBridge = fn },
    setTxGetHook: (fn: typeof txGetHook) => { txGetHook = fn },
    setTxCommitHook: (fn: typeof txCommitHook) => { txCommitHook = fn },
    waitSettled,
  }
}

test('5.2 codec: V1 & V2 literal examples, max 16-digit V2 size, alertKey & whole-string rejections', async () => {
  expect(serializePushRecord({ uid: OWNER, enrollmentId: ID1, registeredAtMs: CLOCK, token: TOK1 }, CLOCK)).toBe(WIRE_V1_EXAMPLE)
  expect(serializePushRecord({ v: 2, uid: OWNER, enrollmentId: ID1, registeredAtMs: CLOCK, token: TOK1, alertKey: KEY1_B64 }, CLOCK)).toBe(WIRE_V2_EXAMPLE)

  const parsedV1 = parsePushRecord(WIRE_V1_EXAMPLE, OWNER, CLOCK)
  expect(parsedV1).toEqual({
    v: 1, purpose: 'mindpage.nativePush', uid: OWNER, topic: 'com.mind.page', environment: 'production',
    enrollmentId: ID1, registeredAtMs: CLOCK, token: TOK1,
  })
  const parsedV2 = parsePushRecord(WIRE_V2_EXAMPLE, OWNER, CLOCK)
  expect(parsedV2).toEqual({
    v: 2, purpose: 'mindpage.nativePush', uid: OWNER, topic: 'com.mind.page', environment: 'production',
    enrollmentId: ID1, registeredAtMs: CLOCK, token: TOK1, alertKey: KEY1_B64,
  })

  // Sealed 1! round-trip for both V1 and V2
  const key = await makeKey(7)
  const cipherV1 = await sealPushRecord({ v: 1, uid: OWNER, enrollmentId: ID1, registeredAtMs: CLOCK, token: TOK1 }, key, CLOCK)
  const cipherV2 = await sealPushRecord({ v: 2, uid: OWNER, enrollmentId: ID1, registeredAtMs: CLOCK, token: TOK1, alertKey: KEY1_B64 }, key, CLOCK)
  expect(await openPushRecord(cipherV1, OWNER, key, CLOCK)).toEqual(parsedV1)
  expect(await openPushRecord(cipherV2, OWNER, key, CLOCK)).toEqual(parsedV2)

  // Max V2 sizes from §5.2: 128-char uid, 2048-char hex token, 44-char alertKey, 16-digit safe int timestamp = 2,432 bytes / 3,290 framed chars
  const maxUid = 'a'.repeat(128), maxTok = '0f'.repeat(1024)
  const maxPlain = serializePushRecord({ v: 2, uid: maxUid, enrollmentId: ID1, registeredAtMs: Number.MAX_SAFE_INTEGER, token: maxTok, alertKey: KEY1_B64 }, Number.MAX_SAFE_INTEGER)
  expect(new TextEncoder().encode(maxPlain).length).toBe(2_432)
  expect(maxPlain.length).toBeLessThanOrEqual(PUSH_MAX_PLAINTEXT_BYTES)
  const maxCipher = await sealPushRecord({ v: 2, uid: maxUid, enrollmentId: ID1, registeredAtMs: Number.MAX_SAFE_INTEGER, token: maxTok, alertKey: KEY1_B64 }, key, Number.MAX_SAFE_INTEGER)
  expect(maxCipher.length).toBe(3_290)
  expect(maxCipher.length).toBeLessThanOrEqual(PUSH_MAX_CIPHERTEXT_CHARS)
  expect((await openPushRecord(maxCipher, maxUid, key, Number.MAX_SAFE_INTEGER))?.v).toBe(2)

  // alertKey validation: canonical 44-char padded Base64 decoding to 32 bytes with zeroed trailing pad bits
  expect(isValidAlertKey(KEY1_B64)).toBe(true)
  for (const badKey of [
    '', 'AA==', KEY1_B64.slice(0, 43), `${KEY1_B64}=`, `${KEY1_B64}\n`,
    'AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh9=', // non-zero trailing pad bits (9 instead of 8)
    'AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8',  // unpadded
    'AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh-_', // URL-safe base64
    ` ${KEY1_B64}`, `${KEY1_B64} `,
    Buffer.alloc(31, 1).toString('base64'),
    Buffer.alloc(33, 1).toString('base64'),
  ]) {
    expect(isValidAlertKey(badKey), `bad alertKey ${JSON.stringify(badKey)}`).toBe(false)
    expect(() => serializePushRecord({ v: 2, uid: OWNER, enrollmentId: ID1, registeredAtMs: CLOCK, token: TOK1, alertKey: badKey }, CLOCK)).toThrow()
  }

  // V1 forbids alertKey; V2 requires alertKey; exact key order, duplicates, float v, trailing newlines rejected
  expect(() => serializePushRecord({ v: 1, uid: OWNER, enrollmentId: ID1, registeredAtMs: CLOCK, token: TOK1, alertKey: KEY1_B64 } as unknown as Parameters<typeof serializePushRecord>[0], CLOCK)).toThrow()
  for (const bad of [
    WIRE_V1_EXAMPLE.replace('}', `,"alertKey":"${KEY1_B64}"}`), // V1 with alertKey
    WIRE_V2_EXAMPLE.replace(`,"alertKey":"${KEY1_B64}"`, ''),    // V2 missing alertKey
    WIRE_V2_EXAMPLE.replace('"v":2', '"v":2.0'),
    WIRE_V2_EXAMPLE.replace('"v":2', '"v":"2"'),
    WIRE_V2_EXAMPLE.replace('"v":2', '"v":true'),
    WIRE_V2_EXAMPLE.replace('"v":2', '"v":3'),
    // Reordered keys (alertKey before token)
    `{"v":2,"purpose":"mindpage.nativePush","uid":"test-owner","topic":"com.mind.page","environment":"production","enrollmentId":"${ID1}","registeredAtMs":${CLOCK},"alertKey":"${KEY1_B64}","token":"${TOK1}"}`,
    // Duplicate key
    WIRE_V2_EXAMPLE.replace('}', `,"alertKey":"${KEY1_B64}"}`),
    // Trailing newline inside string fields
    WIRE_V2_EXAMPLE.replace(`"${ID1}"`, `"${ID1}\\n"`),
    WIRE_V2_EXAMPLE.replace(`"${TOK1}"`, `"${TOK1}\\n"`),
    WIRE_V2_EXAMPLE.replace(`"${KEY1_B64}"`, `"${KEY1_B64}\\n"`),
    `${WIRE_V2_EXAMPLE}\n`,
  ]) {
    expect(parsePushRecord(bad, OWNER, CLOCK), `reject ${bad}`).toBeNull()
  }
})

test('5.4 bridge selection & literal V2 JSON examples and strict reply validation', () => {
  const h1: NativePushHandler = { postMessage: () => Promise.resolve({ state: 'off' }) }
  const h2: NativePushHandler = { postMessage: () => Promise.resolve({ state: 'off', mode: null }) }
  expect(getNativePushBridge({ href: 'https://olcan.com/', isTopLevel: true, handlerV2: h2, handlerV1: h1 })).toEqual({ version: 2, handler: h2 })
  expect(getNativePushBridge({ href: 'https://olcan.com/', isTopLevel: true, handlerV2: undefined, handlerV1: h1 })).toEqual({ version: 1, handler: h1 })
  expect(getNativePushBridge({ href: 'https://olcan.com/', isTopLevel: true, handlerV2: null, handlerV1: h1 })).toEqual({ version: 1, handler: h1 })
  // Broken non-null V2 handler must NOT silently fall back to V1
  expect(getNativePushBridge({ href: 'https://olcan.com/', isTopLevel: true, handlerV2: {}, handlerV1: h1 })).toBeNull()

  // Literal §5.4 examples
  expect(parseNativePushV2Reply('status', JSON.parse('{"state":"ready","mode":"v2"}'), CLOCK)).toEqual({ ok: true, state: 'ready', mode: 'v2' })
  expect(parseNativePushV2Reply('status', JSON.parse('{"state":"off","mode":null}'), CLOCK)).toEqual({ ok: true, state: 'off', mode: null })
  expect(parseNativePushV2Reply('status', { state: 'failed', mode: 'v2' }, CLOCK)).toEqual({ ok: true, state: 'failed', mode: 'v2' })
  expect(parseNativePushV2Reply('status', { state: 'registering', mode: 'v1' }, CLOCK)).toEqual({ ok: true, state: 'registering', mode: 'v1' })
  expect(parseNativePushV2Reply('status', { state: 'denied', mode: null }, CLOCK)).toEqual({ ok: true, state: 'denied', mode: null })
  for (const badStatus of [
    { state: 'ready' }, { state: 'off' }, { state: 'ready', mode: null }, { state: 'failed', mode: null },
    { state: 'registering', mode: null }, { state: 'off', mode: 'v2' }, { state: 'denied', mode: 'v1' },
    { state: 'ready', mode: 'v3' }, { state: 'ready', mode: 'v2', extra: 1 },
  ]) {
    expect(parseNativePushV2Reply('status', badStatus, CLOCK), JSON.stringify(badStatus)).toEqual({ ok: false, error: 'malformed' })
  }

  expect(
    parseNativePushV2Reply('enable', JSON.parse('{"enrollmentId":"00000000-0000-4000-8000-000000000001","token":"00ab","registeredAtMs":1800000000000,"alertKey":"AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8="}'), CLOCK),
  ).toEqual({ ok: true, tuple: { enrollmentId: ID1, token: TOK1, registeredAtMs: CLOCK, alertKey: KEY1_B64 } })
  expect(parseNativePushV2Reply('enable', { enrollmentId: ID1, token: TOK1, registeredAtMs: CLOCK }, CLOCK)).toEqual({ ok: false, error: 'malformed' })
  expect(parseNativePushV2Reply('enable', { enrollmentId: ID1, token: TOK1, registeredAtMs: CLOCK, alertKey: KEY1_B64, mode: 'v2' }, CLOCK)).toEqual({ ok: false, error: 'malformed' })

  expect(
    parseNativePushV2Reply('refresh', JSON.parse('{"enrollmentId":"00000000-0000-4000-8000-000000000001","token":"00ab","registeredAtMs":1800000000000,"mode":"v2"}'), CLOCK),
  ).toEqual({ ok: true, tuple: { enrollmentId: ID1, token: TOK1, registeredAtMs: CLOCK, mode: 'v2' } })
  expect(
    parseNativePushV2Reply('refresh', JSON.parse('{"enrollmentId":"00000000-0000-4000-8000-000000000001","token":"00ab","registeredAtMs":1800000000000,"mode":"v1"}'), CLOCK),
  ).toEqual({ ok: true, tuple: { enrollmentId: ID1, token: TOK1, registeredAtMs: CLOCK, mode: 'v1' } })
  expect(parseNativePushV2Reply('refresh', { enrollmentId: ID1, token: TOK1, registeredAtMs: CLOCK }, CLOCK)).toEqual({ ok: false, error: 'malformed' })
  expect(parseNativePushV2Reply('refresh', { enrollmentId: ID1, token: TOK1, registeredAtMs: CLOCK, mode: null }, CLOCK)).toEqual({ ok: false, error: 'malformed' })
  expect(parseNativePushV2Reply('refresh', { enrollmentId: ID1, token: TOK1, registeredAtMs: CLOCK, alertKey: KEY1_B64 }, CLOCK)).toEqual({ ok: false, error: 'malformed' })

  expect(parseNativePushV2Reply('disable', JSON.parse('{"disabled":true,"enrollmentId":"00000000-0000-4000-8000-000000000001"}'), CLOCK)).toEqual({ ok: true, disabled: true, enrollmentId: ID1 })

  const tapNow = LITERAL_TAP.tappedAtMs
  expect(
    parseNativePushV2Reply('takeTap', JSON.parse('{"tap":{"tapId":"00000000-0000-4000-8000-000000000002","id":"todo-123","enrollmentId":"00000000-0000-4000-8000-000000000001","tappedAtMs":1800000010000,"expiresAtMs":1800000040000}}'), tapNow),
  ).toEqual({ ok: true, tap: LITERAL_TAP })
  expect(parseNativePushV2Reply('takeTap', JSON.parse('{"tap":null}'), tapNow)).toEqual({ ok: true, tap: null })
  // Strict 30 s clock: no future skew, exact 30,000 ms delta, expiresAtMs exclusive
  expect(parseNativePushV2Reply('takeTap', { tap: LITERAL_TAP }, LITERAL_TAP.tappedAtMs - 1)).toEqual({ ok: false, error: 'malformed' })
  expect(parseNativePushV2Reply('takeTap', { tap: LITERAL_TAP }, LITERAL_TAP.expiresAtMs)).toEqual({ ok: false, error: 'malformed' })
  expect(parseNativePushV2Reply('takeTap', { tap: LITERAL_TAP }, LITERAL_TAP.expiresAtMs - 1)).toEqual({ ok: true, tap: LITERAL_TAP })
  expect(parseNativePushV2Reply('takeTap', { tap: { ...LITERAL_TAP, expiresAtMs: LITERAL_TAP.tappedAtMs + PUSH_TAP_TTL_MS + 1 } }, tapNow)).toEqual({ ok: false, error: 'malformed' })
  expect(parseNativePushV2Reply('takeTap', { tap: { ...LITERAL_TAP, id: 'todo-123\n' } }, tapNow)).toEqual({ ok: false, error: 'malformed' })
  expect(parseNativePushV2Reply('takeTap', { tap: { ...LITERAL_TAP, id: 'a'.repeat(65) } }, tapNow)).toEqual({ ok: false, error: 'malformed' })
  expect(parseNativePushV2Reply('takeTap', { tap: { ...LITERAL_TAP, label: 'leak' } }, tapNow)).toEqual({ ok: false, error: 'malformed' })
  expect(isValidPushItemId('todo-123')).toBe(true)
  expect(isValidPushItemId('todo-123\n')).toBe(false)
  expect(isValidPushItemId('')).toBe(false)

  expect(parseNativePushV2Reply('claimTap', JSON.parse('{"claimed":true}'), tapNow)).toEqual({ ok: true, claimed: true })
  expect(parseNativePushV2Reply('claimTap', JSON.parse('{"claimed":false}'), tapNow)).toEqual({ ok: true, claimed: false })
  expect(parseNativePushV2Reply('claimTap', JSON.parse('{"error":"denied"}'), tapNow)).toEqual({ ok: false, error: 'denied' })
  expect(parseNativePushV2Reply('claimTap', { claimed: 1 }, tapNow)).toEqual({ ok: false, error: 'malformed' })
})

test('5.4 compatibility matrix: V2 enable/refresh/status, V1-on-V2-shell, old-shell V2 guards, no V1 fallback on V2 error', async () => {
  // 1. New page + new shell: V2 enable -> V2 refresh preserves alertKey -> status checks version/mode -> repeatable off cleans V2
  const h = await makeV2Harness({ version: 2 })
  let state: 'off' | 'ready' | 'failed' = 'off'
  let tok = TOK1, regMs = CLOCK
  h.setOnBridge(req => {
    if (req.op === 'status') return Promise.resolve(state === 'off' ? { state: 'off', mode: null } : { state, mode: 'v2' })
    if (req.op === 'enable') { state = 'ready'; return Promise.resolve({ enrollmentId: ID1, token: tok, registeredAtMs: regMs, alertKey: KEY1_B64 }) }
    if (req.op === 'refresh') return Promise.resolve({ enrollmentId: ID1, token: tok, registeredAtMs: regMs, mode: 'v2' })
    if (req.op === 'disable') { state = 'off'; return Promise.resolve({ disabled: true, enrollmentId: ID1 }) }
    return Promise.resolve({ tap: null })
  })
  expect(await h.ctrl.enable()).toBe(PUSH_MESSAGES.enrolledSealed)
  const rec1 = await openPushRecord(h.doc![NATIVE_PUSH_FIELD], OWNER, h.keys!.key, CLOCK)
  expect(rec1).toEqual({
    v: 2, purpose: 'mindpage.nativePush', uid: OWNER, topic: 'com.mind.page', environment: 'production',
    enrollmentId: ID1, registeredAtMs: CLOCK, token: TOK1, alertKey: KEY1_B64,
  })
  expect(await h.ctrl.status()).toBe(formatPushStatus('ready', 'matched', { mode: 'v2' }))

  // Refresh updates token & timestamp while preserving alertKey
  tok = TOK2; regMs = CLOCK + 5_000
  await h.ctrl.pull()
  const rec2 = await openPushRecord(h.doc![NATIVE_PUSH_FIELD], OWNER, h.keys!.key, CLOCK + 5_000)
  expect(rec2?.v).toBe(2)
  expect(rec2?.token).toBe(TOK2)
  expect(rec2?.registeredAtMs).toBe(CLOCK + 5_000)
  expect(rec2?.v === 2 ? rec2.alertKey : null).toBe(KEY1_B64)
  expect(await h.ctrl.status()).toBe(formatPushStatus('ready', 'matched', { mode: 'v2' }))

  // Failed V2 key state reports failed (sealed) and blocks enable until off
  state = 'failed'
  expect(await h.ctrl.status()).toBe(formatPushStatus('failed', 'Entry present, match unverified', { mode: 'v2', accountMode: 'v2' }))
  expect(await h.ctrl.enable()).toBe(PUSH_MESSAGES.runOffFirst)

  // Repeatable off cleans up V2 record
  expect(await h.ctrl.disableExplicit()).toBe(PUSH_MESSAGES.offSaved)
  await h.waitSettled()
  expect(h.doc![NATIVE_PUSH_FIELD]).toBeUndefined()
  expect(await h.ctrl.status()).toBe(formatPushStatus('off', 'absent'))

  // 2. Refresh NEVER creates when slot is absent (V2 and V1)
  const hNoCreate = await makeV2Harness({ version: 2 })
  hNoCreate.setOnBridge(req =>
    req.op === 'status' ? Promise.resolve({ state: 'ready', mode: 'v2' })
      : req.op === 'refresh' ? Promise.resolve({ enrollmentId: ID1, token: TOK1, registeredAtMs: CLOCK + 5_000, mode: 'v2' })
      : Promise.resolve({ tap: null }),
  )
  await hNoCreate.ctrl.pull()
  await hNoCreate.waitSettled()
  expect(hNoCreate.counts.txUpdate, 'refresh must never create absent V2 slot').toBe(0)
  expect(hNoCreate.doc![NATIVE_PUSH_FIELD]).toBeUndefined()

  const hNoCreateV1 = await makeV2Harness({ version: 1 })
  hNoCreateV1.setOnBridge(req =>
    req.op === 'status' ? Promise.resolve({ state: 'ready' })
      : Promise.resolve({ enrollmentId: ID1, token: TOK1, registeredAtMs: CLOCK + 5_000 }),
  )
  await hNoCreateV1.ctrl.pull()
  await hNoCreateV1.waitSettled()
  expect(hNoCreateV1.counts.txUpdate, 'refresh must never create absent V1 slot').toBe(0)
  expect(hNoCreateV1.doc![NATIVE_PUSH_FIELD]).toBeUndefined()

  // 3. New page + new shell with existing V1 enrollment: stays V1, refreshes V1, detects V2 slot as different
  const hLegacyOnV2 = await makeV2Harness({ version: 2 })
  const v1Cipher = await sealPushRecord({ v: 1, uid: OWNER, enrollmentId: ID1, registeredAtMs: CLOCK, token: TOK1 }, hLegacyOnV2.keys!.key, CLOCK)
  hLegacyOnV2.doc![NATIVE_PUSH_FIELD] = v1Cipher
  hLegacyOnV2.setOnBridge(req =>
    req.op === 'status' ? Promise.resolve({ state: 'ready', mode: 'v1' })
      : req.op === 'refresh' ? Promise.resolve({ enrollmentId: ID1, token: TOK2, registeredAtMs: CLOCK + 5_000, mode: 'v1' })
      : Promise.resolve({ tap: null }),
  )
  await hLegacyOnV2.ctrl.pull()
  await hLegacyOnV2.waitSettled()
  const refreshedV1 = await openPushRecord(hLegacyOnV2.doc![NATIVE_PUSH_FIELD], OWNER, hLegacyOnV2.keys!.key, CLOCK + 5_000)
  expect(refreshedV1?.v).toBe(1)
  expect(refreshedV1?.token).toBe(TOK2)
  expect(await hLegacyOnV2.ctrl.status()).toBe(formatPushStatus('ready', 'matched', { mode: 'v1' }))
  // If server holds V2 with same tuple, status reports different (sealed) because mode != version
  hLegacyOnV2.doc![NATIVE_PUSH_FIELD] = await sealPushRecord(
    { v: 2, uid: OWNER, enrollmentId: ID1, registeredAtMs: CLOCK + 5_000, token: TOK2, alertKey: KEY1_B64 },
    hLegacyOnV2.keys!.key, CLOCK + 5_000,
  )
  expect(await hLegacyOnV2.ctrl.status()).toBe(formatPushStatus('ready', 'different', { mode: 'v1', accountMode: 'v2' }))

  // 4. New page + old shell (V2 absent, V1 present): refuses V1 replacing V2, refuses V1 refreshing V2, cleans V2 on off, 0 tap ops
  const hOld = await makeV2Harness({ version: 1 })
  const sealedV2 = await sealPushRecord({ v: 2, uid: OWNER, enrollmentId: ID1, registeredAtMs: CLOCK - 10_000, token: TOK1, alertKey: KEY1_B64 }, hOld.keys!.key, CLOCK)
  hOld.doc![NATIVE_PUSH_FIELD] = sealedV2
  hOld.setOnBridge(req =>
    req.op === 'status' ? Promise.resolve({ state: 'off' })
      : req.op === 'enable' ? Promise.resolve({ enrollmentId: ID2, token: TOK2, registeredAtMs: CLOCK })
      : req.op === 'refresh' ? Promise.resolve({ enrollmentId: ID1, token: TOK2, registeredAtMs: CLOCK })
      : Promise.resolve({ disabled: true, enrollmentId: ID1 }),
  )
  expect(await hOld.ctrl.enable()).toBe(PUSH_MESSAGES.updateAppToReplaceSealed)
  expect(hOld.counts.enable, 'refuses V1 replacement of V2 BEFORE native consent').toBe(0)
  expect(hOld.counts.txUpdate, 'refuses V1 replacement of V2 with 0 writes').toBe(0)
  expect(hOld.doc![NATIVE_PUSH_FIELD], 'V2 slot preserved verbatim').toBe(sealedV2)

  // Old shell never refreshes or overwrites a V2 server record
  hOld.setOnBridge(req =>
    req.op === 'status' ? Promise.resolve({ state: 'ready' })
      : req.op === 'refresh' ? Promise.resolve({ enrollmentId: ID1, token: TOK2, registeredAtMs: CLOCK })
      : Promise.resolve({ disabled: true, enrollmentId: ID1 }),
  )
  await hOld.ctrl.pull()
  await hOld.waitSettled()
  expect(hOld.counts.txUpdate, 'old shell must never refresh V2 record').toBe(0)
  expect(hOld.doc![NATIVE_PUSH_FIELD]).toBe(sealedV2)

  // Old shell never sends takeTap or claimTap
  await hOld.ctrl.pullTap()
  hOld.ctrl.onPushTapEvent()
  hOld.ctrl.onVisibleReturn()
  await hOld.waitSettled()
  expect(hOld.counts.takeTap + hOld.counts.claimTap).toBe(0)

  // Old shell /_push off still cleans matching V2 slot
  expect(await hOld.ctrl.disableExplicit()).toBe(PUSH_MESSAGES.offSaved)
  await hOld.waitSettled()
  expect(hOld.doc![NATIVE_PUSH_FIELD]).toBeUndefined()

  // 5. V2 error never falls back to V1
  let v1Calls = 0
  const v1Spy: NativePushHandler = { postMessage: () => { v1Calls++; return Promise.resolve({ state: 'off' }) } }
  const v2Fail: NativePushHandler = { postMessage: () => Promise.resolve({ error: 'failed' }) }
  const hNoFallback = await makeV2Harness({ version: 2 })
  hNoFallback.bridge = getNativePushBridge({ href: 'https://olcan.com/', isTopLevel: true, handlerV2: v2Fail, handlerV1: v1Spy })
  expect(await hNoFallback.ctrl.status()).toBe(formatPushStatus('unknown', 'unverified'))
  expect(await hNoFallback.ctrl.enable()).toBe(PUSH_MESSAGES.enrollmentUnconfirmed)
  expect(await hNoFallback.ctrl.disableExplicit()).toBe(PUSH_MESSAGES.stopFailed)
  await hNoFallback.ctrl.pullTap()
  expect(v1Calls, 'mindPagePushV1 must never be called on a mindPagePushV2 error').toBe(0)
})

test('5.4 competing write held across confirmation (replacement bytes survive) & both sides of enqueue on stop', async () => {
  // 1. Competing write held across native confirmation -> Window B's replacement bytes survive
  const h1 = await makeV2Harness({ version: 2 })
  const oldV1 = await sealPushRecord({ v: 1, uid: OWNER, enrollmentId: ID1, registeredAtMs: CLOCK - 10_000, token: TOK1 }, h1.keys!.key, CLOCK)
  h1.doc![NATIVE_PUSH_FIELD] = oldV1
  const enableEntered = deferred<void>(), enableGate = deferred<unknown>()
  h1.setOnBridge(req =>
    req.op === 'status' ? Promise.resolve({ state: 'off', mode: null })
      : req.op === 'enable' ? (enableEntered.resolve(), enableGate.promise)
      : Promise.resolve({ tap: null }),
  )
  const onP = h1.ctrl.enable()
  await enableEntered.promise
  const replacementBytes = await sealPushRecord(
    { v: 2, uid: OWNER, enrollmentId: ID3, registeredAtMs: CLOCK - 1_000, token: TOK2, alertKey: KEY2_B64 },
    h1.keys!.key, CLOCK,
  )
  h1.doc![NATIVE_PUSH_FIELD] = replacementBytes
  enableGate.resolve({ enrollmentId: ID2, token: TOK1, registeredAtMs: CLOCK, alertKey: KEY1_B64 })
  expect(await onP).toBe(PUSH_MESSAGES.enrollmentUnconfirmed)
  expect(h1.counts.txUpdate, 'competing write prevents tx.update').toBe(0)
  expect(h1.doc![NATIVE_PUSH_FIELD], 'replacement bytes survive intact').toBe(replacementBytes)

  // 2. Refresh transaction retry observes raw slot change -> aborts and preserves replacement bytes
  const hRefRetry = await makeV2Harness({ version: 2 })
  const baseV2 = await sealPushRecord({ v: 2, uid: OWNER, enrollmentId: ID1, registeredAtMs: CLOCK - 5_000, token: TOK1, alertKey: KEY1_B64 }, hRefRetry.keys!.key, CLOCK)
  hRefRetry.doc![NATIVE_PUSH_FIELD] = baseV2
  hRefRetry.setOnBridge(req =>
    req.op === 'status' ? Promise.resolve({ state: 'ready', mode: 'v2' })
      : req.op === 'refresh' ? Promise.resolve({ enrollmentId: ID1, token: TOK2, registeredAtMs: CLOCK, mode: 'v2' })
      : Promise.resolve({ tap: null }),
  )
  const replDuringRetry = await sealPushRecord({ v: 2, uid: OWNER, enrollmentId: ID1, registeredAtMs: CLOCK - 1_000, token: TOK2, alertKey: KEY2_B64 }, hRefRetry.keys!.key, CLOCK)
  hRefRetry.setTxCommitHook(attempt => {
    if (attempt === 1) { hRefRetry.doc![NATIVE_PUSH_FIELD] = replDuringRetry; return 'retry' }
    return 'ok'
  })
  await hRefRetry.ctrl.pull()
  await hRefRetry.waitSettled()
  expect(hRefRetry.counts.txGet).toBe(2)
  expect(hRefRetry.counts.txUpdate).toBe(1) // attempt 2 aborted before tx.update
  expect(hRefRetry.doc![NATIVE_PUSH_FIELD]).toBe(replDuringRetry)

  // 3a. Stop BEFORE enqueue (held at tx.get): invalidation prevents tx.update
  const hPre = await makeV2Harness({ version: 2 })
  const getEntered = deferred<void>(), getGate = deferred<void>()
  let preState: 'off' | 'ready' = 'off'
  hPre.setOnBridge(req => {
    if (req.op === 'status') return Promise.resolve(preState === 'off' ? { state: 'off', mode: null } : { state: 'ready', mode: 'v2' })
    if (req.op === 'enable') { preState = 'ready'; return Promise.resolve({ enrollmentId: ID1, token: TOK1, registeredAtMs: CLOCK, alertKey: KEY1_B64 }) }
    preState = 'off'; return Promise.resolve({ disabled: true, enrollmentId: ID1 })
  })
  let gatedGet = false
  hPre.setTxGetHook(async () => { if (!gatedGet) { gatedGet = true; getEntered.resolve(); await getGate.promise } })
  const onPre = hPre.ctrl.enable()
  await getEntered.promise
  expect(await hPre.ctrl.disableExplicit()).toBe(PUSH_MESSAGES.offSaved)
  getGate.resolve()
  expect(await onPre).toBeNull()
  await hPre.waitSettled()
  expect(hPre.counts.txUpdate, 'stop before enqueue prevents tx.update').toBe(0)
  expect(hPre.doc![NATIVE_PUSH_FIELD]).toBeUndefined()

  // 3b. Stop AFTER enqueue (tx.update already submitted, commit held): stale completion rejected, online cleanup removes matching V2 slot
  const hPost = await makeV2Harness({ version: 2 })
  const commitEntered = deferred<void>(), commitGate = deferred<'ok'>()
  hPost.setOnBridge(req =>
    req.op === 'status' ? Promise.resolve({ state: 'off', mode: null })
      : req.op === 'enable' ? Promise.resolve({ enrollmentId: ID1, token: TOK1, registeredAtMs: CLOCK, alertKey: KEY1_B64 })
      : Promise.resolve({ disabled: true, enrollmentId: ID1 }),
  )
  let gatedCommit = false
  hPost.setTxCommitHook(async () => { if (!gatedCommit) { gatedCommit = true; commitEntered.resolve(); return commitGate.promise } return 'ok' })
  const onPost = hPost.ctrl.enable()
  await commitEntered.promise
  expect(hPost.updates.write).toBe(1)
  expect(await hPost.ctrl.disableExplicit()).toBe(PUSH_MESSAGES.offSaved)
  commitGate.resolve('ok')
  expect(await onPost, 'stale enable completion rejected as null').toBeNull()
  await hPost.waitSettled()
  expect(hPost.updates.delete, 'online cleanup removes matching V2 slot').toBe(1)
  expect(hPost.doc![NATIVE_PUSH_FIELD]).toBeUndefined()
})

test('5.4/5.6 worked two-window revocation case (Window B stops while Window A waits) & positive claimTap + busy independence', async () => {
  // Shared fake shell matching the worked example in §5.4 literally
  const clock = new FakeClock(1_800_000_010_000, 50_000)
  const sharedDoc = { doc: { kdf: { v: 1, salt: SALT }, email: 'owner@test' } as Record<string, unknown> | null }
  let consentEnabled = true
  let pendingTap: typeof LITERAL_TAP | null = LITERAL_TAP
  let receipt: { tapId: string; owner: 'A' | 'B' } | null = null

  const makeWindowBridge = (win: 'A' | 'B') => (req: NativePushRequest) => {
    if (req.op === 'status') return Promise.resolve(consentEnabled ? { state: 'ready', mode: 'v2' } : { state: 'off', mode: null })
    if (req.op === 'disable') {
      consentEnabled = false
      pendingTap = null
      receipt = null
      return Promise.resolve({ disabled: true, enrollmentId: ID1 })
    }
    if (req.op === 'takeTap') {
      if (!consentEnabled) return Promise.resolve({ error: 'unavailable' })
      if (win === 'A' && pendingTap) {
        const out = pendingTap
        pendingTap = null
        receipt = { tapId: out.tapId, owner: 'A' }
        return Promise.resolve({ tap: out })
      }
      return Promise.resolve({ tap: null })
    }
    if (req.op === 'claimTap') {
      if (consentEnabled && receipt && receipt.owner === win && receipt.tapId === req.tapId) {
        receipt = null
        return Promise.resolve({ claimed: true })
      }
      return Promise.resolve({ claimed: false })
    }
    return Promise.resolve({ error: 'unavailable' })
  }

  const winA = await makeV2Harness({ version: 2, clock, sharedDoc })
  const winB = await makeV2Harness({ version: 2, clock, sharedDoc })
  winA.setOnBridge(makeWindowBridge('A'))
  winB.setOnBridge(makeWindowBridge('B'))

  // Step 1-2: Window A wakes and pulls literal tap; _server_check() held
  const checkGate = deferred<boolean>()
  winA.setServerCheck(() => checkGate.promise)
  winA.ctrl.onPushTapEvent()
  await flushMicrotasks()
  expect(winA.counts.takeTap).toBe(1)
  expect(winA.serverCheckCalls).toBe(1)
  expect(winB.counts.takeTap).toBe(0)

  // Step 3: Window B stops push -> shell invalidates Window A's handed-out receipt
  expect(await winB.ctrl.disableExplicit()).toBe(PUSH_MESSAGES.offSaved)
  expect(winB.counts.disable).toBe(1)

  // Step 4: At 1800000011000 Window A's _server_check resolves true -> claimTap gets {claimed:false} -> 0 selections
  clock.advance(1_000)
  checkGate.resolve(true)
  await flushMicrotasks()
  expect(winA.bridgeCalls.at(-1)).toEqual({ op: 'claimTap', uid: OWNER, tapId: ID2 })
  expect(winA.selectedIds, 'revoked claimTap cancels permanently without calling selectItem').toEqual([])
  expect(clock.activeTimerCount()).toBe(0)
  expect(stripGen(winA.tapCueEvents), 'Window A reports plain refusal on revoked claim').toEqual([
    { state: 'waiting', replaced: false },
    { state: 'cancelled', reason: null },
  ])
  expect(winB.tapCueEvents, 'Window B stays silent when stopping push').toEqual([])

  // Positive control: unrevoked claimTap returns {claimed:true} and selects synchronously even while token refresh is busy
  consentEnabled = true
  pendingTap = LITERAL_TAP
  receipt = null
  const clock2 = new FakeClock(1_800_000_010_000, 60_000)
  const winPos = await makeV2Harness({ version: 2, clock: clock2 })
  const statusHold = deferred<unknown>()
  winPos.setOnBridge(req => req.op === 'status' ? statusHold.promise : makeWindowBridge('A')(req))
  const pullP = winPos.ctrl.pull() // holds busy === true!
  await flushMicrotasks()
  winPos.ctrl.onPushTapEvent()
  await flushMicrotasks()
  expect(winPos.counts.takeTap, 'tap pull runs independently while token refresh is busy').toBe(1)
  expect(winPos.counts.claimTap).toBe(1)
  expect(winPos.selectedIds).toEqual(['local-todo-123'])
  expect(clock2.activeTimerCount()).toBe(0)
  expect(stripGen(winPos.tapCueEvents)).toEqual([
    { state: 'waiting', replaced: false },
    { state: 'clear' },
  ])
  statusHold.resolve({ state: 'registering', mode: 'v2' })
  await pullP
})

test('5.6 coalescing wakes, non-cancelling {tap:null}, input during takeTap, cached/deferred/missing/deleted/conflicting targets', async () => {
  // 1. Overlapping wakes coalesce into 1 trailing pull; duplicate {tap:null} never cancels waiting tap
  const clock = new FakeClock(1_800_000_010_000, 100_000)
  const h = await makeV2Harness({ version: 2, clock })
  const take1 = deferred<unknown>(), take2 = deferred<unknown>()
  let takeN = 0
  h.setOnBridge(req => {
    if (req.op === 'takeTap') return ++takeN === 1 ? take1.promise : takeN === 2 ? take2.promise : Promise.resolve({ tap: null })
    if (req.op === 'claimTap') return Promise.resolve({ claimed: true })
    return Promise.resolve({ state: 'registering', mode: 'v2' })
  })
  const checkGate = deferred<boolean>()
  h.setServerCheck(() => checkGate.promise)
  h.ctrl.onPushTapEvent()
  h.ctrl.onPushTapEvent()
  h.ctrl.onPushTapEvent()
  h.ctrl.onPushTapEvent()
  expect(h.counts.takeTap).toBe(1)
  take1.resolve({ tap: LITERAL_TAP })
  await flushMicrotasks()
  expect(h.counts.takeTap, 'overlapping wakes coalesce to exactly 1 trailing pull').toBe(2)
  // Trailing pull returns {tap:null} -> MUST NOT cancel waiting tap
  take2.resolve({ tap: null })
  await flushMicrotasks()
  expect(h.serverCheckCalls, 'exactly one _server_check per eligible tap, never on {tap:null}').toBe(1)
  checkGate.resolve(true)
  await flushMicrotasks()
  expect(h.selectedIds).toEqual(['local-todo-123'])

  // 2. User input or navigation DURING takeTap cancels the returned tap
  for (const act of [(x: typeof h) => x.ctrl.onUserInput(), (x: typeof h) => x.ctrl.onNavigation()]) {
    const hIn = await makeV2Harness({ version: 2, clock: new FakeClock(1_800_000_010_000, 100_000) })
    const g = deferred<unknown>()
    hIn.setOnBridge(req => req.op === 'takeTap' ? g.promise : Promise.resolve({ claimed: true }))
    hIn.ctrl.onPushTapEvent()
    act(hIn)
    g.resolve({ tap: LITERAL_TAP })
    await flushMicrotasks()
    expect(hIn.serverCheckCalls).toBe(0)
    expect(hIn.counts.claimTap).toBe(0)
    expect(hIn.selectedIds).toEqual([])
  }

  // 3. Deferred target & temporarily false _server_confirmed/_server_current: _server_check resolves true BEFORE snapshot applies -> waits -> selects once applied
  const clockDef = new FakeClock(1_800_000_010_000, 200_000)
  const hDef = await makeV2Harness({ version: 2, clock: clockDef, serverConfirmed: false, serverCurrent: false })
  let present = false
  hDef.setResolveTarget(id => (present ? { kind: 'ready', localId: `local-${id}` } : { kind: 'missing' }))
  hDef.setOnBridge(req => req.op === 'takeTap' ? Promise.resolve({ tap: LITERAL_TAP }) : Promise.resolve({ claimed: true }))
  hDef.ctrl.onPushTapEvent()
  await flushMicrotasks()
  expect(hDef.serverCheckCalls).toBe(1)
  expect(hDef.counts.claimTap, 'waits while _server_confirmed/_server_current are false and target missing').toBe(0)
  expect(stripGen(hDef.tapCueEvents), 'waiting shown while missing and flags false').toEqual([{ state: 'waiting', replaced: false }])
  // Target arrives and _server_current rises, but _server_confirmed still false -> still waits
  present = true
  hDef.serverCurrent = true
  hDef.ctrl.onTapStateChange()
  await flushMicrotasks()
  expect(hDef.counts.claimTap).toBe(0)
  expect(stripGen(hDef.tapCueEvents), 'still waiting while _server_confirmed is false').toEqual([{ state: 'waiting', replaced: false }])
  // Snapshot confirmation completes -> _server_confirmed rises -> claims & selects synchronously with NO second _server_check
  hDef.serverConfirmed = true
  hDef.ctrl.onTapStateChange()
  await flushMicrotasks()
  expect(hDef.serverCheckCalls, 'never runs a second _server_check on incoming snapshots').toBe(1)
  expect(hDef.counts.claimTap).toBe(1)
  expect(hDef.selectedIds).toEqual(['local-todo-123'])
  expect(stripGen(hDef.tapCueEvents)).toEqual([{ state: 'waiting', replaced: false }, { state: 'clear' }])

  // 4. Veto (_server_check -> false), hang (deadline), missing target (deadline), deletion, conflict/ambiguity ('cancel')
  const hVeto = await makeV2Harness({ version: 2, clock: new FakeClock(1_800_000_010_000, 300_000) })
  hVeto.setServerCheck(() => Promise.resolve(false))
  hVeto.setOnBridge(req => req.op === 'takeTap' ? Promise.resolve({ tap: LITERAL_TAP }) : Promise.resolve({ claimed: true }))
  hVeto.ctrl.onPushTapEvent()
  await flushMicrotasks()
  expect(hVeto.counts.claimTap).toBe(0)
  expect(hVeto.selectedIds).toEqual([])

  const clockHang = new FakeClock(1_800_000_010_000, 300_000)
  const hHang = await makeV2Harness({ version: 2, clock: clockHang })
  const hungCheck = deferred<boolean>()
  hHang.setServerCheck(() => hungCheck.promise)
  hHang.setOnBridge(req => req.op === 'takeTap' ? Promise.resolve({ tap: LITERAL_TAP }) : Promise.resolve({ claimed: true }))
  hHang.ctrl.onPushTapEvent()
  await flushMicrotasks()
  clockHang.advance(PUSH_TAP_TTL_MS)
  hungCheck.resolve(true)
  await flushMicrotasks()
  expect(hHang.counts.claimTap, 'deadline outside _server_check cancels hung check').toBe(0)
  expect(hHang.selectedIds).toEqual([])

  const hDel = await makeV2Harness({ version: 2, clock: new FakeClock(1_800_000_010_000, 300_000) })
  const delCheck = deferred<boolean>()
  hDel.setServerCheck(() => delCheck.promise)
  hDel.setOnBridge(req => req.op === 'takeTap' ? Promise.resolve({ tap: LITERAL_TAP }) : Promise.resolve({ claimed: true }))
  hDel.ctrl.onPushTapEvent()
  await flushMicrotasks()
  hDel.ctrl.onItemDeleted('todo-123')
  delCheck.resolve(true)
  await flushMicrotasks()
  expect(hDel.counts.claimTap).toBe(0)
  expect(hDel.selectedIds).toEqual([])

  const hConf = await makeV2Harness({ version: 2, clock: new FakeClock(1_800_000_010_000, 300_000) })
  hConf.setResolveTarget(() => ({ kind: 'cancel' }))
  hConf.setOnBridge(req => req.op === 'takeTap' ? Promise.resolve({ tap: LITERAL_TAP }) : Promise.resolve({ claimed: true }))
  hConf.ctrl.onPushTapEvent()
  await flushMicrotasks()
  expect(hConf.serverCheckCalls).toBe(0)
  expect(hConf.counts.claimTap).toBe(0)
  expect(hConf.selectedIds).toEqual([])

  // 5. Fix 1 (queued wake cancellation): hold startup takeTap, send second wake, type or navigate,
  //    return {tap:null} then a tap -> drained stale pull produces 0 checks, 0 claims, 0 selections.
  for (const act of [(x: typeof h) => x.ctrl.onUserInput(), (x: typeof h) => x.ctrl.onNavigation()]) {
    const hQ = await makeV2Harness({ version: 2, clock: new FakeClock(1_800_000_010_000, 400_000) })
    const t1 = deferred<unknown>(), t2 = deferred<unknown>()
    let n = 0
    hQ.setOnBridge(req => req.op === 'takeTap' ? (++n === 1 ? t1.promise : t2.promise) : Promise.resolve({ claimed: true }))
    void hQ.ctrl.pullTap()
    hQ.ctrl.onPushTapEvent()
    act(hQ)
    t1.resolve({ tap: null })
    await flushMicrotasks()
    expect(hQ.counts.takeTap, 'stale trailing pull still drains native slot').toBe(2)
    t2.resolve({ tap: LITERAL_TAP })
    await flushMicrotasks()
    expect(hQ.serverCheckCalls, 'queued wake after older trigger cancelled by input/nav: 0 checks').toBe(0)
    expect(hQ.counts.claimTap, 'queued wake cancelled by input/nav: 0 claims').toBe(0)
    expect(hQ.selectedIds, 'queued wake cancelled by input/nav: 0 selections').toEqual([])
  }

  // 5b. Fix 1 (genuinely later wake after input is preserved even while earlier takeTap is held)
  const hLater = await makeV2Harness({ version: 2, clock: new FakeClock(1_800_000_010_000, 400_000) })
  const lt1 = deferred<unknown>(), lt2 = deferred<unknown>()
  let ln = 0
  hLater.setOnBridge(req => req.op === 'takeTap' ? (++ln === 1 ? lt1.promise : lt2.promise) : Promise.resolve({ claimed: true }))
  void hLater.ctrl.pullTap()
  hLater.ctrl.onUserInput()
  hLater.ctrl.onPushTapEvent()
  lt1.resolve({ tap: null })
  await flushMicrotasks()
  expect(hLater.counts.takeTap).toBe(2)
  lt2.resolve({ tap: LITERAL_TAP })
  await flushMicrotasks()
  expect(hLater.serverCheckCalls, 'genuinely later wake after input runs check').toBe(1)
  expect(hLater.counts.claimTap, 'genuinely later wake after input claims').toBe(1)
  expect(hLater.selectedIds, 'genuinely later wake after input selects').toEqual(['local-todo-123'])

  // 5c. Fix 1 (dialog already open at pull time OR opened programmatically during pull, then closed BEFORE reply)
  const hOpenAtPull = await makeV2Harness({ version: 2, clock: new FakeClock(1_800_000_010_000, 410_000) })
  const gOpen = deferred<unknown>()
  hOpenAtPull.hasBlocker = true
  hOpenAtPull.setOnBridge(req => req.op === 'takeTap' ? gOpen.promise : Promise.resolve({ claimed: true }))
  hOpenAtPull.ctrl.onPushTapEvent()
  hOpenAtPull.hasBlocker = false // dialog closes BEFORE takeTap replies
  gOpen.resolve({ tap: LITERAL_TAP })
  await flushMicrotasks()
  expect(hOpenAtPull.counts.takeTap).toBe(1)
  expect(hOpenAtPull.serverCheckCalls, 'dialog open at pull time prevents check even if closed before reply').toBe(0)
  expect(hOpenAtPull.counts.claimTap, 'dialog open at pull time: 0 claims').toBe(0)
  expect(hOpenAtPull.selectedIds, 'dialog open at pull time: 0 selections').toEqual([])

  const hOpenMid = await makeV2Harness({ version: 2, clock: new FakeClock(1_800_000_010_000, 410_000) })
  const gMid = deferred<unknown>()
  hOpenMid.setOnBridge(req => req.op === 'takeTap' ? gMid.promise : Promise.resolve({ claimed: true }))
  hOpenMid.ctrl.onPushTapEvent()
  hOpenMid.hasBlocker = true
  hOpenMid.ctrl.onBlockerStateChange() // dialog appears programmatically during pull
  hOpenMid.hasBlocker = false // closes before reply
  gMid.resolve({ tap: LITERAL_TAP })
  await flushMicrotasks()
  expect(hOpenMid.serverCheckCalls, 'dialog appearing during pull prevents check even if closed before reply').toBe(0)
  expect(hOpenMid.counts.claimTap, 'dialog appearing during pull: 0 claims').toBe(0)
  expect(hOpenMid.selectedIds, 'dialog appearing during pull: 0 selections').toEqual([])

  // 5d. Fix 1 (queued wake while dialog open, closed before queued pull replies)
  const hQDlg = await makeV2Harness({ version: 2, clock: new FakeClock(1_800_000_010_000, 410_000) })
  const qd1 = deferred<unknown>(), qd2 = deferred<unknown>()
  let qdn = 0
  hQDlg.setOnBridge(req => req.op === 'takeTap' ? (++qdn === 1 ? qd1.promise : qd2.promise) : Promise.resolve({ claimed: true }))
  void hQDlg.ctrl.pullTap()
  hQDlg.hasBlocker = true
  hQDlg.ctrl.onPushTapEvent()
  hQDlg.hasBlocker = false
  qd1.resolve({ tap: null })
  await flushMicrotasks()
  qd2.resolve({ tap: LITERAL_TAP })
  await flushMicrotasks()
  expect(hQDlg.counts.takeTap).toBe(2)
  expect(hQDlg.serverCheckCalls).toBe(0)
  expect(hQDlg.counts.claimTap).toBe(0)
  expect(hQDlg.selectedIds).toEqual([])

  // 6. Fix 4 (known deletion final for this tap across active & trailing pulls, even if later live)
  const hDelInFlight = await makeV2Harness({ version: 2, clock: new FakeClock(1_800_000_010_000, 420_000) })
  const gDel = deferred<unknown>()
  hDelInFlight.setOnBridge(req => req.op === 'takeTap' ? gDel.promise : Promise.resolve({ claimed: true }))
  hDelInFlight.ctrl.onPushTapEvent()
  hDelInFlight.ctrl.onItemDeleted('todo-123')
  // Target is live (e.g. re-added) when takeTap replies
  gDel.resolve({ tap: LITERAL_TAP })
  await flushMicrotasks()
  expect(hDelInFlight.serverCheckCalls, 'deletion during takeTap is final even when reply sees live target').toBe(0)
  expect(hDelInFlight.counts.claimTap).toBe(0)
  expect(hDelInFlight.selectedIds).toEqual([])

  const hDelTrail = await makeV2Harness({ version: 2, clock: new FakeClock(1_800_000_010_000, 420_000) })
  const dt1 = deferred<unknown>(), dt2 = deferred<unknown>()
  let dtn = 0
  hDelTrail.setOnBridge(req => req.op === 'takeTap' ? (++dtn === 1 ? dt1.promise : dt2.promise) : Promise.resolve({ claimed: true }))
  void hDelTrail.ctrl.pullTap()
  hDelTrail.ctrl.onPushTapEvent()
  hDelTrail.ctrl.onItemDeleted('todo-123')
  dt1.resolve({ tap: null })
  await flushMicrotasks()
  dt2.resolve({ tap: LITERAL_TAP })
  await flushMicrotasks()
  expect(hDelTrail.counts.takeTap).toBe(2)
  expect(hDelTrail.serverCheckCalls, 'deletion remembered for queued trailing pull').toBe(0)
  expect(hDelTrail.counts.claimTap).toBe(0)
  expect(hDelTrail.selectedIds).toEqual([])

  // Unrelated deletion during takeTap does not cancel target
  const hDelOther = await makeV2Harness({ version: 2, clock: new FakeClock(1_800_000_010_000, 420_000) })
  const gOther = deferred<unknown>()
  hDelOther.setOnBridge(req => req.op === 'takeTap' ? gOther.promise : Promise.resolve({ claimed: true }))
  hDelOther.ctrl.onPushTapEvent()
  hDelOther.ctrl.onItemDeleted('other-999')
  gOther.resolve({ tap: LITERAL_TAP })
  await flushMicrotasks()
  expect(hDelOther.serverCheckCalls).toBe(1)
  expect(hDelOther.counts.claimTap).toBe(1)
  expect(hDelOther.selectedIds).toEqual(['local-todo-123'])

  // 7. Target-lookup check while _server_current is false: repeated onTapStateChange while check pending or before _server_current rises adds 0 resolveTapTarget lookups
  const hScan = await makeV2Harness({ version: 2, clock: new FakeClock(1_800_000_010_000, 430_000), serverCurrent: false })
  let resolveCount = 0
  const scanCheck = deferred<boolean>()
  hScan.setServerCheck(() => scanCheck.promise)
  hScan.setResolveTarget(id => { resolveCount++; return { kind: 'ready', localId: `local-${id}` } })
  hScan.setOnBridge(req => req.op === 'takeTap' ? Promise.resolve({ tap: LITERAL_TAP }) : Promise.resolve({ claimed: true }))
  hScan.ctrl.onPushTapEvent()
  await flushMicrotasks()
  expect(resolveCount, '1 initial resolveTapTarget lookup before starting _server_check').toBe(1)
  for (let i = 0; i < 5; i++) hScan.ctrl.onTapStateChange()
  expect(resolveCount, 'zero extra resolveTapTarget lookups while _server_check is pending with _server_current false').toBe(1)
  scanCheck.resolve(true)
  await flushMicrotasks()
  for (let i = 0; i < 5; i++) hScan.ctrl.onTapStateChange()
  expect(resolveCount, 'zero extra resolveTapTarget lookups while _server_current is false').toBe(1)
  hScan.serverCurrent = true
  hScan.ctrl.onTapStateChange()
  await flushMicrotasks()
  expect(resolveCount, 'only pre-claim + final post-claim resolveTapTarget lookups once _server_current rises').toBe(3)
  expect(hScan.serverCheckCalls).toBe(1)
  expect(hScan.counts.claimTap).toBe(1)
  expect(hScan.selectedIds).toEqual(['local-todo-123'])
  expect(stripGen(hScan.tapCueEvents)).toEqual([{ state: 'waiting', replaced: false }, { state: 'clear' }])
})

test('5.6 single 30 s deadline from tap receipt, 4 readiness gates (_launch_fragment_done), suspended timers, clock shifts, drafts & departure', async () => {
  // 1. Cold launch: tap pulled before _launch_fragment_done -> readiness gates _server_check(), full remainder of 30 s still applies
  const clockCold = new FakeClock(1_800_000_010_000, 10_000)
  const hCold = await makeV2Harness({ version: 2, clock: clockCold, notebookReady: true, launchDone: false })
  let tapReady = false
  hCold.setResolveTarget(id => (tapReady ? { kind: 'ready', localId: `local-${id}` } : { kind: 'missing' }))
  hCold.setOnBridge(req => req.op === 'takeTap' ? Promise.resolve({ tap: LITERAL_TAP }) : Promise.resolve({ claimed: true }))
  hCold.ctrl.onPushTapEvent()
  await flushMicrotasks()
  expect(hCold.serverCheckCalls, 'must wait for actual _launch_fragment_done').toBe(0)
  // 12 seconds pass before launch completes -> target arrives at +27 s (+15 s post-ready, within 30 s cap)
  clockCold.advance(12_000)
  hCold.launchDone = true
  hCold.ctrl.onTapStateChange()
  await flushMicrotasks()
  expect(hCold.serverCheckCalls).toBe(1)
  clockCold.advance(15_000) // +27 s total (old 5 s post-ready cap would have expired at +17 s)
  tapReady = true
  hCold.ctrl.onTapStateChange()
  await flushMicrotasks()
  expect(hCold.serverCheckCalls, 'still one _server_check across full wait').toBe(1)
  expect(hCold.counts.claimTap).toBe(1)
  expect(hCold.selectedIds, 'selects within single 30 s window at +12 s ready / +27 s cold').toEqual(['local-todo-123'])

  // 2. Cold launch becoming ready at +27 s still expires at exact +30 s
  const clockCap = new FakeClock(1_800_000_010_000, 10_000)
  const hCap = await makeV2Harness({ version: 2, clock: clockCap, launchDone: false })
  let capPresent = false
  hCap.setResolveTarget(id => (capPresent ? { kind: 'ready', localId: `local-${id}` } : { kind: 'missing' }))
  hCap.setOnBridge(req => req.op === 'takeTap' ? Promise.resolve({ tap: LITERAL_TAP }) : Promise.resolve({ claimed: true }))
  hCap.ctrl.onPushTapEvent()
  await flushMicrotasks()
  clockCap.advance(27_000)
  hCap.launchDone = true
  hCap.ctrl.onTapStateChange()
  await flushMicrotasks()
  clockCap.advance(3_000) // hits exact 30,000 ms cap
  capPresent = true
  hCap.ctrl.onTapStateChange()
  await flushMicrotasks()
  expect(hCap.counts.claimTap, 'exact 30 s cap refuses claim').toBe(0)
  expect(hCap.selectedIds).toEqual([])

  // 3. Suspended timer: clocks hit exact 30,000 ms WITHOUT timer firing -> recheck before selection refuses late jump
  const clockSusp = new FakeClock(1_800_000_010_000, 10_000)
  const hSusp = await makeV2Harness({ version: 2, clock: clockSusp })
  const claimGate = deferred<unknown>()
  hSusp.setOnBridge(req => req.op === 'takeTap' ? Promise.resolve({ tap: LITERAL_TAP }) : claimGate.promise)
  hSusp.ctrl.onPushTapEvent()
  await flushMicrotasks()
  expect(hSusp.counts.claimTap).toBe(1)
  clockSusp.suspend(PUSH_TAP_TTL_MS) // suspended at exact 30,000 ms; timer did NOT fire yet
  claimGate.resolve({ claimed: true })
  await flushMicrotasks()
  expect(hSusp.selectedIds, 'never jumps late after timer suspension at 30,000 ms').toEqual([])

  // 4. Monotonic expiry while wall time is still valid (+20 s wall, +30 s mono, suspended callbacks -> exposes wall-only mutant)
  const clockShift = new FakeClock(1_800_000_010_000, 10_000)
  const hShift = await makeV2Harness({ version: 2, clock: clockShift })
  const checkShift = deferred<boolean>()
  hShift.setServerCheck(() => checkShift.promise)
  hShift.setOnBridge(req => req.op === 'takeTap' ? Promise.resolve({ tap: LITERAL_TAP }) : Promise.resolve({ claimed: true }))
  hShift.ctrl.onPushTapEvent()
  await flushMicrotasks()
  clockShift.wallMs += 20_000 // wall still has 10 s left (tappedAtMs <= nowWall < expiresAtMs)
  clockShift.monoMs += PUSH_TAP_TTL_MS // monotonic hits exact 30,000 ms with suspended callbacks
  checkShift.resolve(true)
  await flushMicrotasks()
  expect(hShift.counts.claimTap, 'monotonic 30 s bound rejects even when wall clock is only at +20 s').toBe(0)
  expect(hShift.selectedIds).toEqual([])

  // 4a. Wall expiry while monotonic time is still valid (+30 s wall, +20 s mono, suspended callbacks -> exposes monotonic-only mutant)
  const clockWallCheck = new FakeClock(1_800_000_010_000, 10_000)
  const hWallCheck = await makeV2Harness({ version: 2, clock: clockWallCheck })
  const checkWall = deferred<boolean>()
  hWallCheck.setServerCheck(() => checkWall.promise)
  hWallCheck.setOnBridge(req => req.op === 'takeTap' ? Promise.resolve({ tap: LITERAL_TAP }) : Promise.resolve({ claimed: true }))
  hWallCheck.ctrl.onPushTapEvent()
  await flushMicrotasks()
  clockWallCheck.wallMs += PUSH_TAP_TTL_MS // wall hits exact 30,000 ms with suspended callbacks
  clockWallCheck.monoMs += 20_000 // monotonic still has 10 s left
  checkWall.resolve(true)
  await flushMicrotasks()
  expect(hWallCheck.counts.claimTap, 'wall 30 s bound rejects after delayed check even when monotonic clock is only at +20 s').toBe(0)
  expect(hWallCheck.selectedIds).toEqual([])

  const clockWallClaim = new FakeClock(1_800_000_010_000, 10_000)
  const hWallClaim = await makeV2Harness({ version: 2, clock: clockWallClaim })
  const claimWall = deferred<unknown>()
  hWallClaim.setOnBridge(req => req.op === 'takeTap' ? Promise.resolve({ tap: LITERAL_TAP }) : claimWall.promise)
  hWallClaim.ctrl.onPushTapEvent()
  await flushMicrotasks()
  expect(hWallClaim.counts.claimTap).toBe(1)
  clockWallClaim.wallMs += PUSH_TAP_TTL_MS // wall hits exact 30,000 ms with suspended callbacks
  clockWallClaim.monoMs += 20_000 // monotonic still has 10 s left
  claimWall.resolve({ claimed: true })
  await flushMicrotasks()
  expect(hWallClaim.selectedIds, 'wall 30 s bound refuses selection after delayed claim even when monotonic clock is only at +20 s').toEqual([])

  // 4b. Clock sanity checks: wall rolled before tappedAtMs OR monotonic rolled before pulledMono independently reject
  for (const kind of ['wall-before-tap', 'mono-before-pull'] as const) {
    const ckSan = new FakeClock(1_800_000_010_000, 10_000)
    const hSan = await makeV2Harness({ version: 2, clock: ckSan })
    const gSan = deferred<boolean>()
    hSan.setServerCheck(() => gSan.promise)
    hSan.setOnBridge(req => req.op === 'takeTap' ? Promise.resolve({ tap: LITERAL_TAP }) : Promise.resolve({ claimed: true }))
    hSan.ctrl.onPushTapEvent()
    await flushMicrotasks()
    if (kind === 'wall-before-tap') { ckSan.wallMs -= 1; ckSan.monoMs += 1_000 }
    else { ckSan.wallMs += 1_000; ckSan.monoMs -= 1 }
    gSan.resolve(true)
    await flushMicrotasks()
    expect(hSan.counts.claimTap, `clock sanity check rejects ${kind}`).toBe(0)
    expect(hSan.selectedIds).toEqual([])
  }

  // 5. Draft / editor / modal cancels permanently: (a) before pull, (b) during wait then closed, (c) appearing during claimTap
  const hDraft1 = await makeV2Harness({ version: 2, clock: new FakeClock(1_800_000_010_000, 10_000) })
  hDraft1.hasBlocker = true
  hDraft1.setOnBridge(req => req.op === 'takeTap' ? Promise.resolve({ tap: LITERAL_TAP }) : Promise.resolve({ claimed: true }))
  hDraft1.ctrl.onPushTapEvent()
  await flushMicrotasks()
  hDraft1.hasBlocker = false
  hDraft1.ctrl.onTapStateChange()
  await flushMicrotasks()
  expect(hDraft1.selectedIds, 'closing draft later does nothing').toEqual([])

  const hDraft2 = await makeV2Harness({ version: 2, clock: new FakeClock(1_800_000_010_000, 10_000) })
  const cDraft2 = deferred<boolean>()
  hDraft2.setServerCheck(() => cDraft2.promise)
  hDraft2.setOnBridge(req => req.op === 'takeTap' ? Promise.resolve({ tap: LITERAL_TAP }) : Promise.resolve({ claimed: true }))
  hDraft2.ctrl.onPushTapEvent()
  await flushMicrotasks()
  hDraft2.hasBlocker = true
  hDraft2.ctrl.onBlockerStateChange()
  hDraft2.hasBlocker = false
  cDraft2.resolve(true)
  await flushMicrotasks()
  expect(hDraft2.counts.claimTap, 'draft appearing and closing during wait still cancelled permanently').toBe(0)
  expect(hDraft2.selectedIds).toEqual([])

  const hDraft3 = await makeV2Harness({ version: 2, clock: new FakeClock(1_800_000_010_000, 10_000) })
  const claimDraft3 = deferred<unknown>()
  hDraft3.setOnBridge(req => req.op === 'takeTap' ? Promise.resolve({ tap: LITERAL_TAP }) : claimDraft3.promise)
  hDraft3.ctrl.onPushTapEvent()
  await flushMicrotasks()
  expect(hDraft3.counts.claimTap).toBe(1)
  hDraft3.hasBlocker = true // draft appeared during claimTap!
  claimDraft3.resolve({ claimed: true })
  await flushMicrotasks()
  expect(hDraft3.selectedIds, 'draft appearing during claimTap blocks selection synchronously').toEqual([])

  // 6. Auth loss, ingress stop, sign-out, pagehide cancel pending tap and clear timer
  for (const trigger of [
    (x: typeof hDraft1) => { x.confirmedUid = 'other-uid'; x.ctrl.onTapStateChange() },
    (x: typeof hDraft1) => x.ctrl.onIngressStop(),
    (x: typeof hDraft1) => x.ctrl.onSignOut(),
    (x: typeof hDraft1) => x.ctrl.onPageDeparture(),
  ]) {
    const ck = new FakeClock(1_800_000_010_000, 10_000)
    const hx = await makeV2Harness({ version: 2, clock: ck })
    const g = deferred<boolean>()
    hx.setServerCheck(() => g.promise)
    hx.setOnBridge(req => req.op === 'takeTap' ? Promise.resolve({ tap: LITERAL_TAP }) : Promise.resolve({ disabled: true, enrollmentId: ID1 }))
    hx.ctrl.onPushTapEvent()
    await flushMicrotasks()
    expect(ck.activeTimerCount()).toBe(1)
    trigger(hx)
    expect(ck.activeTimerCount(), 'cancellation clears deadline timer').toBe(0)
    g.resolve(true)
    await flushMicrotasks()
    expect(hx.counts.claimTap).toBe(0)
    expect(hx.selectedIds).toEqual([])
  }

  // 6b. Cached target already present at pull time STILL runs 1 fresh _server_check before claimTap;
  //     already-ready-for-hours window gets full 30 s from tappedAtMs (29,999 ms ok; 30,000 ms expires);
  //     registering & registration-only failed status do not cancel waiting tap, whereas off cancels.
  const clockHours = new FakeClock(1_800_000_010_000, 10_000_000)
  const hCached = await makeV2Harness({ version: 2, clock: clockHours })
  const checkCached = deferred<boolean>()
  let stCached: 'registering' | 'failed' | 'off' = 'registering'
  hCached.setServerCheck(() => checkCached.promise)
  hCached.setOnBridge(req =>
    req.op === 'takeTap' ? Promise.resolve({ tap: LITERAL_TAP })
      : req.op === 'claimTap' ? Promise.resolve({ claimed: true })
      : req.op === 'status' ? Promise.resolve(stCached === 'off' ? { state: 'off', mode: null } : { state: stCached, mode: 'v2' })
      : Promise.resolve({ error: 'unavailable' }),
  )
  hCached.ctrl.onPushTapEvent()
  await flushMicrotasks()
  expect(hCached.serverCheckCalls, 'cached target still runs fresh _server_check').toBe(1)
  expect(hCached.counts.claimTap, 'must not claim before _server_check resolves').toBe(0)
  // status -> registering and status -> failed (v2) do not cancel waiting tap
  await hCached.ctrl.pull()
  stCached = 'failed'
  await hCached.ctrl.pull()
  clockHours.advance(PUSH_TAP_TTL_MS - 1) // 29,999 ms from tappedAtMs: still alive!
  checkCached.resolve(true)
  await flushMicrotasks()
  expect(hCached.counts.claimTap).toBe(1)
  expect(hCached.selectedIds).toEqual(['local-todo-123'])

  // Missing target expires at exact 30,000 ms even after _server_check returned true
  const clockMiss = new FakeClock(1_800_000_010_000, 10_000_000)
  const hMiss = await makeV2Harness({ version: 2, clock: clockMiss })
  let missPresent = false
  hMiss.setResolveTarget(id => (missPresent ? { kind: 'ready', localId: `local-${id}` } : { kind: 'missing' }))
  hMiss.setOnBridge(req => req.op === 'takeTap' ? Promise.resolve({ tap: LITERAL_TAP }) : Promise.resolve({ claimed: true }))
  hMiss.ctrl.onPushTapEvent()
  await flushMicrotasks()
  expect(hMiss.serverCheckCalls).toBe(1)
  clockMiss.advance(PUSH_TAP_TTL_MS) // hits exact 30,000 ms deadline
  missPresent = true
  hMiss.ctrl.onTapStateChange()
  await flushMicrotasks()
  expect(hMiss.counts.claimTap, 'missing target at exact 30 s deadline never claims').toBe(0)
  expect(hMiss.selectedIds).toEqual([])

  // status -> off cancels an active waiting tap immediately
  const hOffCancel = await makeV2Harness({ version: 2, clock: new FakeClock(1_800_000_010_000, 10_000) })
  const checkOff = deferred<boolean>()
  hOffCancel.setServerCheck(() => checkOff.promise)
  hOffCancel.setOnBridge(req =>
    req.op === 'takeTap' ? Promise.resolve({ tap: LITERAL_TAP })
      : req.op === 'status' ? Promise.resolve({ state: 'off', mode: null })
      : Promise.resolve({ claimed: true }),
  )
  hOffCancel.ctrl.onPushTapEvent()
  await flushMicrotasks()
  await hOffCancel.ctrl.pull()
  checkOff.resolve(true)
  await flushMicrotasks()
  expect(hOffCancel.counts.claimTap, 'observed off status cancels active tap').toBe(0)
  expect(hOffCancel.selectedIds).toEqual([])

  // 6c. Fix 3 (startup pull blocked during signInRecovery / blocked lifecycle, succeeds once cleared)
  const hRec = await makeV2Harness({ version: 2, clock: new FakeClock(1_800_000_010_000, 10_000) })
  hRec.inBlockedLifecycle = true
  hRec.setOnBridge(req => req.op === 'takeTap' ? Promise.resolve({ tap: LITERAL_TAP }) : Promise.resolve({ claimed: true }))
  await hRec.ctrl.pullTap()
  expect(hRec.counts.takeTap, 'blocked lifecycle skips pullTap').toBe(0)
  expect(hRec.serverCheckCalls).toBe(0)
  expect(hRec.counts.claimTap).toBe(0)
  expect(hRec.selectedIds).toEqual([])
  hRec.inBlockedLifecycle = false
  await hRec.ctrl.pullTap()
  await flushMicrotasks()
  expect(hRec.counts.takeTap).toBe(1)
  expect(hRec.serverCheckCalls).toBe(1)
  expect(hRec.counts.claimTap).toBe(1)
  expect(hRec.selectedIds).toEqual(['local-todo-123'])

  // 6d. Fix 5 (clock crossing 29,999 -> 30,000 ms INSIDE resolveTapTarget prevents each synchronous action)
  // (i) Inside pre-claim lookup -> 1 check, 0 claims, 0 selections
  const ckPreClaim = new FakeClock(1_800_000_010_000, 10_000)
  const hPreClaim = await makeV2Harness({ version: 2, clock: ckPreClaim })
  const checkPreClaim = deferred<boolean>()
  let preClaimLookups = 0
  hPreClaim.setServerCheck(() => checkPreClaim.promise)
  hPreClaim.setResolveTarget(id => {
    preClaimLookups++
    if (preClaimLookups === 2) ckPreClaim.suspend(1) // 29,999 -> 30,000 ms inside pre-claim lookup
    return { kind: 'ready', localId: `local-${id}` }
  })
  hPreClaim.setOnBridge(req => req.op === 'takeTap' ? Promise.resolve({ tap: LITERAL_TAP }) : Promise.resolve({ claimed: true }))
  hPreClaim.ctrl.onPushTapEvent()
  await flushMicrotasks()
  ckPreClaim.advance(PUSH_TAP_TTL_MS - 1) // 29,999 ms
  checkPreClaim.resolve(true)
  await flushMicrotasks()
  expect(hPreClaim.serverCheckCalls, 'pre-claim deadline crossing ran 1 check').toBe(1)
  expect(hPreClaim.counts.claimTap, 'crossing 29,999 -> 30,000 ms inside pre-claim lookup must not claim').toBe(0)
  expect(hPreClaim.selectedIds, 'crossing inside pre-claim lookup must not select').toEqual([])
  expect(stripGen(hPreClaim.tapCueEvents)).toEqual([{ state: 'waiting', replaced: false }, { state: 'cancelled', reason: 'timeout' }])

  // (ii) Inside final post-claim lookup -> 1 check, 1 claim, 0 selections
  const ckPostClaim = new FakeClock(1_800_000_010_000, 10_000)
  const hPostClaim = await makeV2Harness({ version: 2, clock: ckPostClaim })
  const claimPost = deferred<unknown>()
  let postClaimLookups = 0
  hPostClaim.setResolveTarget(id => {
    postClaimLookups++
    if (postClaimLookups === 3) ckPostClaim.suspend(1) // 29,999 -> 30,000 ms inside final lookup
    return { kind: 'ready', localId: `local-${id}` }
  })
  hPostClaim.setOnBridge(req => req.op === 'takeTap' ? Promise.resolve({ tap: LITERAL_TAP }) : claimPost.promise)
  hPostClaim.ctrl.onPushTapEvent()
  await flushMicrotasks()
  ckPostClaim.advance(PUSH_TAP_TTL_MS - 1) // 29,999 ms
  claimPost.resolve({ claimed: true })
  await flushMicrotasks()
  expect(hPostClaim.serverCheckCalls).toBe(1)
  expect(hPostClaim.counts.claimTap).toBe(1)
  expect(hPostClaim.selectedIds, 'crossing 29,999 -> 30,000 ms inside final lookup must not select').toEqual([])
  expect(stripGen(hPostClaim.tapCueEvents)).toEqual([{ state: 'waiting', replaced: false }, { state: 'cancelled', reason: 'timeout' }])

  // (iii) Inside pre-check lookup -> 0 checks, 0 claims, 0 selections
  const ckPreCheck = new FakeClock(1_800_000_010_000, 10_000)
  const hPreCheck = await makeV2Harness({ version: 2, clock: ckPreCheck, launchDone: false })
  hPreCheck.setResolveTarget(id => {
    ckPreCheck.suspend(1) // 29,999 -> 30,000 ms inside pre-check lookup
    return { kind: 'ready', localId: `local-${id}` }
  })
  hPreCheck.setOnBridge(req => req.op === 'takeTap' ? Promise.resolve({ tap: LITERAL_TAP }) : Promise.resolve({ claimed: true }))
  hPreCheck.ctrl.onPushTapEvent()
  await flushMicrotasks()
  ckPreCheck.advance(PUSH_TAP_TTL_MS - 1) // 29,999 ms
  hPreCheck.launchDone = true
  hPreCheck.ctrl.onTapStateChange()
  await flushMicrotasks()
  expect(hPreCheck.serverCheckCalls, 'crossing deadline inside pre-check lookup must not start _server_check').toBe(0)
  expect(hPreCheck.counts.claimTap).toBe(0)
  expect(hPreCheck.selectedIds).toEqual([])
  expect(stripGen(hPreCheck.tapCueEvents)).toEqual([{ state: 'waiting', replaced: false }, { state: 'cancelled', reason: 'timeout' }])

  // 7. No alertKey ever logged across V2 enable, refresh, status, off
  const seen: string[] = []
  const verbs = ['log', 'debug', 'info', 'warn', 'error'] as const
  const orig = Object.fromEntries(verbs.map(v => [v, console[v]])) as Record<(typeof verbs)[number], typeof console.log>
  for (const v of verbs) console[v] = (...args: unknown[]) => { seen.push(args.map(a => `${String(a)} ${inspect(a)}`).join(' ')) }
  try {
    const hLog = await makeV2Harness({ version: 2 })
    let st: 'off' | 'ready' = 'off'
    hLog.setOnBridge(req => {
      if (req.op === 'status') return Promise.resolve(st === 'off' ? { state: 'off', mode: null } : { state: 'ready', mode: 'v2' })
      if (req.op === 'enable') { st = 'ready'; return Promise.resolve({ enrollmentId: ID1, token: TOK1, registeredAtMs: CLOCK, alertKey: KEY1_B64 }) }
      if (req.op === 'refresh') return Promise.resolve({ enrollmentId: ID1, token: TOK2, registeredAtMs: CLOCK + 5_000, mode: 'v2' })
      return Promise.resolve({ disabled: true, enrollmentId: ID1 })
    })
    expect(await hLog.ctrl.enable()).toBe(PUSH_MESSAGES.enrolledSealed)
    await hLog.ctrl.pull()
    expect(await hLog.ctrl.status()).toBe(formatPushStatus('ready', 'matched', { mode: 'v2' }))
    expect(await hLog.ctrl.disableExplicit()).toBe(PUSH_MESSAGES.offSaved)
    await hLog.waitSettled()
  } finally {
    for (const v of verbs) console[v] = orig[v]
  }
  expect(seen.join('\n').includes(KEY1_B64), 'alertKey never logged').toBe(false)
})

test('review 27 (1a): superseded tap A retires when successor B is discarded after deletion during pull', async () => {
  const tapA = LITERAL_TAP
  const tapB = Object.freeze({ tapId: ID3, id: 'todo-456', enrollmentId: ID1, tappedAtMs: 1_800_000_010_000, expiresAtMs: 1_800_000_040_000 })

  // Schedule 1: hold A's _server_check(), pull B, delete B during pull, deliver B, release A's check -> 1 check, 0 claims, 0 selections
  const h1 = await makeV2Harness({ version: 2, clock: new FakeClock(1_800_000_010_000, 10_000) })
  const checkA = deferred<boolean>()
  const takeB = deferred<unknown>()
  let takes1 = 0
  h1.setServerCheck(() => checkA.promise)
  h1.setOnBridge(req =>
    req.op === 'takeTap' ? (++takes1 === 1 ? Promise.resolve({ tap: tapA }) : takeB.promise)
      : req.op === 'claimTap' ? Promise.resolve({ claimed: true })
      : Promise.resolve({ state: 'ready', mode: 'v2' }),
  )
  h1.ctrl.onPushTapEvent()
  await flushMicrotasks()
  expect(h1.serverCheckCalls).toBe(1)
  h1.ctrl.onPushTapEvent()
  h1.ctrl.onItemDeleted('todo-456')
  takeB.resolve({ tap: tapB })
  await flushMicrotasks()
  checkA.resolve(true)
  await flushMicrotasks()
  expect(h1.serverCheckCalls, 'superseded A after discarded B: 1 check').toBe(1)
  expect(h1.counts.claimTap, 'superseded A after discarded B: 0 claims').toBe(0)
  expect(h1.selectedIds, 'superseded A after discarded B: 0 selections').toEqual([])
  expect(stripGen(h1.tapCueEvents)).toEqual([{ state: 'waiting', replaced: false }, { state: 'cancelled', reason: 'unavailable' }])

  // Schedule 2 (held already-granted claim reply for A): B arrives and is discarded before A's claim settles -> 1 check, 1 claim, 0 selections
  const h2 = await makeV2Harness({ version: 2, clock: new FakeClock(1_800_000_010_000, 10_000) })
  const claimA = deferred<unknown>()
  const takeB2 = deferred<unknown>()
  let takes2 = 0
  h2.setOnBridge(req =>
    req.op === 'takeTap' ? (++takes2 === 1 ? Promise.resolve({ tap: tapA }) : takeB2.promise)
      : req.op === 'claimTap' ? claimA.promise
      : Promise.resolve({ state: 'ready', mode: 'v2' }),
  )
  h2.ctrl.onPushTapEvent()
  await flushMicrotasks()
  expect(h2.counts.claimTap).toBe(1)
  h2.ctrl.onPushTapEvent()
  h2.ctrl.onItemDeleted('todo-456')
  takeB2.resolve({ tap: tapB })
  await flushMicrotasks()
  claimA.resolve({ claimed: true })
  await flushMicrotasks()
  expect(h2.serverCheckCalls).toBe(1)
  expect(h2.counts.claimTap).toBe(1)
  expect(h2.selectedIds, 'held claim reply for superseded A must not select').toEqual([])
  expect(stripGen(h2.tapCueEvents)).toEqual([{ state: 'waiting', replaced: false }, { state: 'cancelled', reason: 'unavailable' }])
})

test('review 27 (1b): duplicate {tap:null} still preserves active tap A', async () => {
  const h = await makeV2Harness({ version: 2, clock: new FakeClock(1_800_000_010_000, 10_000) })
  const checkA = deferred<boolean>()
  let takes = 0
  h.setServerCheck(() => checkA.promise)
  h.setOnBridge(req =>
    req.op === 'takeTap' ? (++takes === 1 ? Promise.resolve({ tap: LITERAL_TAP }) : Promise.resolve({ tap: null }))
      : req.op === 'claimTap' ? Promise.resolve({ claimed: true })
      : Promise.resolve({ state: 'ready', mode: 'v2' }),
  )
  h.ctrl.onPushTapEvent()
  await flushMicrotasks()
  expect(h.serverCheckCalls).toBe(1)
  h.ctrl.onPushTapEvent()
  await flushMicrotasks()
  expect(h.counts.takeTap).toBe(2)
  expect(stripGen(h.tapCueEvents), 'duplicate {tap:null} leaves live wait untouched').toEqual([{ state: 'waiting', replaced: false }])
  checkA.resolve(true)
  await flushMicrotasks()
  expect(h.serverCheckCalls).toBe(1)
  expect(h.counts.claimTap).toBe(1)
  expect(h.selectedIds).toEqual(['local-todo-123'])
  expect(stripGen(h.tapCueEvents)).toEqual([{ state: 'waiting', replaced: false }, { state: 'clear' }])
})

test('review 27 (2a): applied target conflict cancels permanently during held _server_check even if cleared before release', async () => {
  const h = await makeV2Harness({ version: 2, clock: new FakeClock(1_800_000_010_000, 10_000), serverConfirmed: true, serverCurrent: true })
  const checkGate = deferred<boolean>()
  let conflicted = false
  h.setServerCheck(() => checkGate.promise)
  h.setResolveTarget(id => (conflicted ? { kind: 'cancel' } : { kind: 'ready', localId: `local-${id}` }))
  h.setOnBridge(req => req.op === 'takeTap' ? Promise.resolve({ tap: LITERAL_TAP }) : Promise.resolve({ claimed: true }))
  h.ctrl.onPushTapEvent()
  await flushMicrotasks()
  expect(h.serverCheckCalls).toBe(1)
  conflicted = true
  h.ctrl.onTapStateChange()
  conflicted = false
  checkGate.resolve(true)
  await flushMicrotasks()
  expect(h.serverCheckCalls, 'applied conflict during held check: 1 check').toBe(1)
  expect(h.counts.claimTap, 'applied conflict during held check: 0 claims').toBe(0)
  expect(h.selectedIds, 'applied conflict during held check: 0 selections').toEqual([])
  expect(stripGen(h.tapCueEvents), 'review 27 (2a): unavailable cue').toEqual([{ state: 'waiting', replaced: false }, { state: 'cancelled', reason: 'unavailable' }])
})

test('review 27 (2b): applied target conflict cancels permanently during held claimTap even if cleared before release', async () => {
  const h = await makeV2Harness({ version: 2, clock: new FakeClock(1_800_000_010_000, 10_000), serverConfirmed: true, serverCurrent: true })
  const claimGate = deferred<unknown>()
  let conflicted = false
  h.setResolveTarget(id => (conflicted ? { kind: 'cancel' } : { kind: 'ready', localId: `local-${id}` }))
  h.setOnBridge(req => req.op === 'takeTap' ? Promise.resolve({ tap: LITERAL_TAP }) : claimGate.promise)
  h.ctrl.onPushTapEvent()
  await flushMicrotasks()
  expect(h.serverCheckCalls).toBe(1)
  expect(h.counts.claimTap).toBe(1)
  conflicted = true
  h.ctrl.onTapStateChange()
  conflicted = false
  claimGate.resolve({ claimed: true })
  await flushMicrotasks()
  expect(h.serverCheckCalls, 'applied conflict during held claim: 1 check').toBe(1)
  expect(h.counts.claimTap, 'applied conflict during held claim: 1 claim').toBe(1)
  expect(h.selectedIds, 'applied conflict during held claim: 0 selections').toEqual([])
  expect(stripGen(h.tapCueEvents), 'review 27 (2b): unavailable cue').toEqual([{ state: 'waiting', replaced: false }, { state: 'cancelled', reason: 'unavailable' }])
})

test('review 27 (3a): expiry during final blocker scan before server check at 30,000 ms total', async () => {
  const clock = new FakeClock(1_800_000_010_000, 10_000)
  const h = await makeV2Harness({ version: 2, clock, launchDone: false })
  let sawLookup = false
  h.setResolveTarget(id => { sawLookup = true; return { kind: 'ready', localId: `local-${id}` } })
  h.setHasBlocker(() => { if (sawLookup) { sawLookup = false; clock.suspend(1) } return false })
  h.setOnBridge(req => req.op === 'takeTap' ? Promise.resolve({ tap: LITERAL_TAP }) : Promise.resolve({ claimed: true }))
  h.ctrl.onPushTapEvent()
  await flushMicrotasks()
  clock.advance(PUSH_TAP_TTL_MS - 1) // 29,999 ms total
  h.launchDone = true
  h.ctrl.onTapStateChange()
  await flushMicrotasks()
  expect(h.serverCheckCalls, 'expiry in final blocker scan before check: 0 checks').toBe(0)
  expect(h.counts.claimTap, 'expiry in final blocker scan before check: 0 claims').toBe(0)
  expect(h.selectedIds, 'expiry in final blocker scan before check: 0 selections').toEqual([])
  expect(stripGen(h.tapCueEvents), 'review 27 (3a): timeout cue').toEqual([{ state: 'waiting', replaced: false }, { state: 'cancelled', reason: 'timeout' }])
})

test('review 27 (3b): expiry during final blocker scan before claim at 30,000 ms total', async () => {
  const clock = new FakeClock(1_800_000_010_000, 10_000)
  const h = await makeV2Harness({ version: 2, clock })
  const checkGate = deferred<boolean>()
  h.setServerCheck(() => checkGate.promise)
  h.setOnBridge(req => req.op === 'takeTap' ? Promise.resolve({ tap: LITERAL_TAP }) : Promise.resolve({ claimed: true }))
  h.ctrl.onPushTapEvent()
  await flushMicrotasks()
  expect(h.serverCheckCalls).toBe(1)
  clock.advance(PUSH_TAP_TTL_MS - 1) // 29,999 ms total
  let sawLookup = false
  h.setResolveTarget(id => { sawLookup = true; return { kind: 'ready', localId: `local-${id}` } })
  h.setHasBlocker(() => { if (sawLookup) { sawLookup = false; clock.suspend(1) } return false })
  checkGate.resolve(true)
  await flushMicrotasks()
  expect(h.serverCheckCalls, 'expiry in final blocker scan before claim: 1 check').toBe(1)
  expect(h.counts.claimTap, 'expiry in final blocker scan before claim: 0 claims').toBe(0)
  expect(h.selectedIds, 'expiry in final blocker scan before claim: 0 selections').toEqual([])
  expect(stripGen(h.tapCueEvents), 'review 27 (3b): timeout cue').toEqual([{ state: 'waiting', replaced: false }, { state: 'cancelled', reason: 'timeout' }])
})

test('review 27 (3c): expiry during final blocker scan before selection at 30,000 ms total', async () => {
  const clock = new FakeClock(1_800_000_010_000, 10_000)
  const h = await makeV2Harness({ version: 2, clock })
  const claimGate = deferred<unknown>()
  h.setOnBridge(req => req.op === 'takeTap' ? Promise.resolve({ tap: LITERAL_TAP }) : claimGate.promise)
  h.ctrl.onPushTapEvent()
  await flushMicrotasks()
  expect(h.serverCheckCalls).toBe(1)
  expect(h.counts.claimTap).toBe(1)
  clock.advance(PUSH_TAP_TTL_MS - 1) // 29,999 ms total
  let sawLookup = false
  h.setResolveTarget(id => { sawLookup = true; return { kind: 'ready', localId: `local-${id}` } })
  h.setHasBlocker(() => { if (sawLookup) { sawLookup = false; clock.suspend(1) } return false })
  claimGate.resolve({ claimed: true })
  await flushMicrotasks()
  expect(h.serverCheckCalls, 'expiry in final blocker scan before selection: 1 check').toBe(1)
  expect(h.counts.claimTap, 'expiry in final blocker scan before selection: 1 claim').toBe(1)
  expect(h.selectedIds, 'expiry in final blocker scan before selection: 0 selections').toEqual([])
  expect(stripGen(h.tapCueEvents), 'review 27 (3c): timeout cue').toEqual([{ state: 'waiting', replaced: false }, { state: 'cancelled', reason: 'timeout' }])
})

test('review 27 (3d): warm-path 30 s window starts at tappedAtMs despite 10 ms blocker scan (no selection at 30,000 ms)', async () => {
  const clock = new FakeClock(1_800_000_010_000, 10_000)
  const h = await makeV2Harness({ version: 2, clock, notebookReady: true, launchDone: true })
  const takeGate = deferred<unknown>()
  const checkGate = deferred<boolean>()
  h.setServerCheck(() => checkGate.promise)
  h.setOnBridge(req => req.op === 'takeTap' ? takeGate.promise : Promise.resolve({ claimed: true }))
  h.ctrl.onPushTapEvent()
  let spent = false
  h.setHasBlocker(() => { if (!spent) { spent = true; clock.suspend(10) } return false })
  takeGate.resolve({ tap: LITERAL_TAP })
  await flushMicrotasks()
  expect(h.serverCheckCalls).toBe(1)
  clock.suspend(PUSH_TAP_TTL_MS - 10) // exact 30,000 ms since tap receipt at t=0
  checkGate.resolve(true)
  await flushMicrotasks()
  expect(h.serverCheckCalls, 'warm 30,000 ms after 10 ms blocker scan: 1 check').toBe(1)
  expect(h.counts.claimTap, 'warm 30,000 ms after 10 ms blocker scan: 0 claims').toBe(0)
  expect(h.selectedIds, 'warm 30,000 ms after 10 ms blocker scan: 0 selections').toEqual([])
})

test('review 27 (3e): cold-path 30 s window starts at tappedAtMs despite 10 ms blocker scan at readiness (no selection at 30,000 ms)', async () => {
  const clock = new FakeClock(1_800_000_010_000, 10_000)
  const h = await makeV2Harness({ version: 2, clock, notebookReady: true, launchDone: false })
  const checkGate = deferred<boolean>()
  h.setServerCheck(() => checkGate.promise)
  h.setOnBridge(req => req.op === 'takeTap' ? Promise.resolve({ tap: LITERAL_TAP }) : Promise.resolve({ claimed: true }))
  h.ctrl.onPushTapEvent()
  await flushMicrotasks()
  expect(h.serverCheckCalls).toBe(0)
  clock.advance(12_000) // readyAt = +12,000 ms
  h.launchDone = true
  let spent = false
  h.setHasBlocker(() => { if (!spent) { spent = true; clock.suspend(10) } return false })
  h.ctrl.onTapStateChange()
  await flushMicrotasks()
  expect(h.serverCheckCalls).toBe(1)
  clock.suspend(PUSH_TAP_TTL_MS - 12_000 - 10) // exact 30,000 ms after tap receipt at t=0
  checkGate.resolve(true)
  await flushMicrotasks()
  expect(h.serverCheckCalls, 'cold 30,000 ms after 10 ms blocker scan: 1 check').toBe(1)
  expect(h.counts.claimTap, 'cold 30,000 ms after 10 ms blocker scan: 0 claims').toBe(0)
  expect(h.selectedIds, 'cold 30,000 ms after 10 ms blocker scan: 0 selections').toEqual([])
})

test('push_words (round 34): full 30 s tap wait from receipt (14.5 s warm, +12 s/+27 s cold, 29,999/30,000 ms, late pull +19 s, delayed claim, input after 5 s, one check)', async () => {
  // 1. 14.5 s warm case (missed by old 5 s post-ready cap), with repeated snapshots and one _server_check()
  const ckWarm145 = new FakeClock(1_800_000_010_000, 10_000)
  const hWarm145 = await makeV2Harness({ version: 2, clock: ckWarm145, serverConfirmed: false, serverCurrent: false })
  const check145 = deferred<boolean>()
  let present145 = false
  hWarm145.setServerCheck(() => check145.promise)
  hWarm145.setResolveTarget(id => (present145 ? { kind: 'ready', localId: `local-${id}` } : { kind: 'missing' }))
  hWarm145.setOnBridge(req => req.op === 'takeTap' ? Promise.resolve({ tap: LITERAL_TAP }) : Promise.resolve({ claimed: true }))
  hWarm145.ctrl.onPushTapEvent()
  await flushMicrotasks()
  expect(hWarm145.serverCheckCalls).toBe(1)
  ckWarm145.advance(6_000)
  hWarm145.ctrl.onTapStateChange()
  ckWarm145.advance(6_000) // +12 s: _server_check resolves while target is still missing and _server_current is false
  hWarm145.serverConfirmed = true
  check145.resolve(true)
  await flushMicrotasks()
  expect(hWarm145.counts.claimTap).toBe(0)
  ckWarm145.advance(2_500) // +14.5 s total: target arrives and _server_current rises
  present145 = true
  hWarm145.serverCurrent = true
  hWarm145.ctrl.onTapStateChange()
  await flushMicrotasks()
  expect(hWarm145.serverCheckCalls, '14.5 s warm case runs exactly one _server_check').toBe(1)
  expect(hWarm145.counts.claimTap).toBe(1)
  expect(hWarm145.selectedIds, '14.5 s warm case opens once').toEqual(['local-todo-123'])

  // 2. +12 s ready / +27 s cold case (missed by old 5 s post-ready cap), waiting through lowered freshness flags
  const ckCold27 = new FakeClock(1_800_000_010_000, 10_000)
  const hCold27 = await makeV2Harness({ version: 2, clock: ckCold27, notebookReady: false, launchDone: false, serverConfirmed: false, serverCurrent: false })
  const checkCold27 = deferred<boolean>()
  let presentCold27 = false
  hCold27.setServerCheck(() => checkCold27.promise)
  hCold27.setResolveTarget(id => (presentCold27 ? { kind: 'ready', localId: `local-${id}` } : { kind: 'missing' }))
  hCold27.setOnBridge(req => req.op === 'takeTap' ? Promise.resolve({ tap: LITERAL_TAP }) : Promise.resolve({ claimed: true }))
  hCold27.ctrl.onPushTapEvent()
  await flushMicrotasks()
  expect(hCold27.serverCheckCalls).toBe(0)
  ckCold27.advance(12_000) // +12 s: notebook ready & launch done -> starts 1 _server_check
  hCold27.notebookReady = true
  hCold27.launchDone = true
  hCold27.ctrl.onTapStateChange()
  await flushMicrotasks()
  expect(hCold27.serverCheckCalls).toBe(1)
  ckCold27.advance(8_000) // +20 s: check succeeds, freshness temporarily lowered
  hCold27.serverConfirmed = true
  checkCold27.resolve(true)
  await flushMicrotasks()
  hCold27.ctrl.onTapStateChange()
  ckCold27.advance(7_000) // +27 s total (+15 s post-ready): target arrives and _server_current rises
  presentCold27 = true
  hCold27.serverCurrent = true
  hCold27.ctrl.onTapStateChange()
  await flushMicrotasks()
  expect(hCold27.serverCheckCalls, '+12 s/+27 s cold case runs exactly one _server_check').toBe(1)
  expect(hCold27.counts.claimTap).toBe(1)
  expect(hCold27.selectedIds, '+12 s ready / +27 s cold case opens once').toEqual(['local-todo-123'])

  // 3. Exact boundary: 29,999 ms selects; 30,000 ms refuses (both live timer and suspended timer)
  const ck29999 = new FakeClock(1_800_000_010_000, 10_000)
  const h29999 = await makeV2Harness({ version: 2, clock: ck29999 })
  const check29999 = deferred<boolean>()
  h29999.setServerCheck(() => check29999.promise)
  h29999.setOnBridge(req => req.op === 'takeTap' ? Promise.resolve({ tap: LITERAL_TAP }) : Promise.resolve({ claimed: true }))
  h29999.ctrl.onPushTapEvent()
  await flushMicrotasks()
  ck29999.advance(PUSH_TAP_TTL_MS - 1) // 29,999 ms
  check29999.resolve(true)
  await flushMicrotasks()
  expect(h29999.counts.claimTap).toBe(1)
  expect(h29999.selectedIds, '29,999 ms selects').toEqual(['local-todo-123'])

  for (const mode of ['advance', 'suspend'] as const) {
    const ck30000 = new FakeClock(1_800_000_010_000, 10_000)
    const h30000 = await makeV2Harness({ version: 2, clock: ck30000 })
    const check30000 = deferred<boolean>()
    h30000.setServerCheck(() => check30000.promise)
    h30000.setOnBridge(req => req.op === 'takeTap' ? Promise.resolve({ tap: LITERAL_TAP }) : Promise.resolve({ claimed: true }))
    h30000.ctrl.onPushTapEvent()
    await flushMicrotasks()
    if (mode === 'advance') ck30000.advance(PUSH_TAP_TTL_MS)
    else ck30000.suspend(PUSH_TAP_TTL_MS)
    check30000.resolve(true)
    await flushMicrotasks()
    expect(h30000.counts.claimTap, `30,000 ms (${mode}) refuses claim`).toBe(0)
    expect(h30000.selectedIds, `30,000 ms (${mode}) refuses selection`).toEqual([])
  }

  // 4. Late pull at +19 s has exactly 11 s left (succeeds at +10,999 ms = +29,999 ms total; fails at +11,000 ms = +30,000 ms total)
  const ckLateOk = new FakeClock(1_800_000_029_000, 29_000) // +19 s after LITERAL_TAP.tappedAtMs
  const hLateOk = await makeV2Harness({ version: 2, clock: ckLateOk })
  const checkLateOk = deferred<boolean>()
  hLateOk.setServerCheck(() => checkLateOk.promise)
  hLateOk.setOnBridge(req => req.op === 'takeTap' ? Promise.resolve({ tap: LITERAL_TAP }) : Promise.resolve({ claimed: true }))
  hLateOk.ctrl.onPushTapEvent()
  await flushMicrotasks()
  ckLateOk.advance(10_999) // +29,999 ms total
  checkLateOk.resolve(true)
  await flushMicrotasks()
  expect(hLateOk.serverCheckCalls).toBe(1)
  expect(hLateOk.counts.claimTap).toBe(1)
  expect(hLateOk.selectedIds, 'late pull at +19 s succeeds at +10,999 ms (+29,999 ms total)').toEqual(['local-todo-123'])

  const ckLateExp = new FakeClock(1_800_000_029_000, 29_000) // +19 s after LITERAL_TAP.tappedAtMs
  const hLateExp = await makeV2Harness({ version: 2, clock: ckLateExp, launchDone: false })
  const checkLateExp = deferred<boolean>()
  hLateExp.setServerCheck(() => checkLateExp.promise)
  hLateExp.setOnBridge(req => req.op === 'takeTap' ? Promise.resolve({ tap: LITERAL_TAP }) : Promise.resolve({ claimed: true }))
  hLateExp.ctrl.onPushTapEvent()
  await flushMicrotasks()
  ckLateExp.advance(3_000) // +22 s total: cold launch finishes -> no extra timer budget beyond +30 s
  hLateExp.launchDone = true
  hLateExp.ctrl.onTapStateChange()
  await flushMicrotasks()
  expect(hLateExp.serverCheckCalls).toBe(1)
  ckLateExp.advance(8_000) // +30,000 ms total (+11,000 ms after pull)
  checkLateExp.resolve(true)
  await flushMicrotasks()
  expect(hLateExp.counts.claimTap, 'late pull at +19 s expires at +11,000 ms (+30,000 ms total)').toBe(0)
  expect(hLateExp.selectedIds).toEqual([])

  // 5. Delayed claim: resolving at 29,999 ms selects; resolving at 30,000 ms refuses selection
  const ckClaimOk = new FakeClock(1_800_000_010_000, 10_000)
  const hClaimOk = await makeV2Harness({ version: 2, clock: ckClaimOk })
  const claimOk = deferred<unknown>()
  hClaimOk.setOnBridge(req => req.op === 'takeTap' ? Promise.resolve({ tap: LITERAL_TAP }) : claimOk.promise)
  hClaimOk.ctrl.onPushTapEvent()
  await flushMicrotasks()
  expect(hClaimOk.counts.claimTap).toBe(1)
  ckClaimOk.advance(PUSH_TAP_TTL_MS - 1) // 29,999 ms while awaiting claim
  claimOk.resolve({ claimed: true })
  await flushMicrotasks()
  expect(hClaimOk.selectedIds, 'delayed claim resolving at 29,999 ms selects').toEqual(['local-todo-123'])

  const ckClaimExp = new FakeClock(1_800_000_010_000, 10_000)
  const hClaimExp = await makeV2Harness({ version: 2, clock: ckClaimExp })
  const claimExp = deferred<unknown>()
  hClaimExp.setOnBridge(req => req.op === 'takeTap' ? Promise.resolve({ tap: LITERAL_TAP }) : claimExp.promise)
  hClaimExp.ctrl.onPushTapEvent()
  await flushMicrotasks()
  expect(hClaimExp.counts.claimTap).toBe(1)
  ckClaimExp.advance(PUSH_TAP_TTL_MS) // hits exact 30,000 ms while awaiting claim
  claimExp.resolve({ claimed: true })
  await flushMicrotasks()
  expect(hClaimExp.selectedIds, 'delayed claim resolving at 30,000 ms refuses selection').toEqual([])

  // 6. User input, navigation, or blocker AFTER 5 s (at +6.5 s) still cancels permanently
  for (const cancel of [
    (x: typeof hWarm145) => x.ctrl.onUserInput(),
    (x: typeof hWarm145) => x.ctrl.onNavigation(),
    (x: typeof hWarm145) => { x.hasBlocker = true; x.ctrl.onBlockerStateChange(); x.hasBlocker = false },
  ]) {
    const ckIn = new FakeClock(1_800_000_010_000, 10_000)
    const hIn = await makeV2Harness({ version: 2, clock: ckIn })
    const gIn = deferred<boolean>()
    hIn.setServerCheck(() => gIn.promise)
    hIn.setOnBridge(req => req.op === 'takeTap' ? Promise.resolve({ tap: LITERAL_TAP }) : Promise.resolve({ claimed: true }))
    hIn.ctrl.onPushTapEvent()
    await flushMicrotasks()
    ckIn.advance(6_500) // past the old 5 s mark, still waiting
    expect(ckIn.activeTimerCount(), 'tap wait still active at +6.5 s before input').toBe(1)
    cancel(hIn)
    expect(ckIn.activeTimerCount(), 'input after 5 s clears deadline timer').toBe(0)
    ckIn.advance(2_000)
    gIn.resolve(true)
    await flushMicrotasks()
    expect(hIn.counts.claimTap, 'input after 5 s cancels tap permanently').toBe(0)
    expect(hIn.selectedIds).toEqual([])
  }
})

test('5.4 badge: values, obsolete/unready/invalid, tabled blockers, stale twice, in-reader key loss, old V2 and departure', async () => {
  expect(parseNativePushV2Reply('badge' as never, { claimed: true }, CLOCK)).toEqual({ ok: false, error: 'malformed' })

  // Positive, unchanged recount (no cache), max, zero, wake, unready null, invalid/throwing, obsolete undefined
  const h = await makeV2Harness({ version: 2 })
  let n: unknown = 3
  h.ctrl.setBadgeSource(() => n)
  h.ctrl.setBadgeSource()
  n = 999_999
  h.ctrl.setBadgeSource()
  n = 0
  h.ctrl.setBadgeSource()
  h.ctrl.onPushBadgeEvent()
  for (const skip of [-1, 1_000_000, 1.5, Number.NaN, '2', true, null]) {
    n = skip
    h.ctrl.setBadgeSource()
  }
  h.ctrl.setBadgeSource(() => {
    throw new Error('boom')
  })
  let obsoleteScans = 0
  h.ctrl.setBadgeSource(() => {
    obsoleteScans++
    return undefined
  })
  h.ctrl.onPushBadgeEvent()
  let newerScans = 0
  h.ctrl.setBadgeSource(() => {
    h.ctrl.setBadgeSource(() => {
      newerScans++
      return 7
    })
    return undefined
  })
  h.ctrl.onPushBadgeEvent()
  await h.waitSettled()
  expect(h.bridgeCalls).toEqual([
    { op: 'badge', uid: OWNER, count: 3 },
    { op: 'badge', uid: OWNER, count: 3 },
    { op: 'badge', uid: OWNER, count: 999_999 },
    { op: 'badge', uid: OWNER, count: 0 },
    { op: 'badge', uid: OWNER, count: 0 },
    { op: 'badge', uid: OWNER, count: 7 },
    { op: 'badge', uid: OWNER, count: 7 },
  ])
  expect([obsoleteScans, newerScans, h.counts.status, h.counts.refresh]).toEqual([1, 2, 0, 0])

  // V1 bridge skips scanning and posting
  const hV1 = await makeV2Harness({ version: 1 })
  let v1Scans = 0
  hV1.ctrl.setBadgeSource(() => {
    v1Scans++
    return 2
  })
  expect([v1Scans, hV1.bridgeCalls.length]).toEqual([0, 0])

  // Tabled isolated blockers (each tested with all other prerequisites open)
  type H2 = Awaited<ReturnType<typeof makeV2Harness>>
  const blockers: Array<{ name: string; block: (hb: H2) => unknown; unblock: (hb: H2, saved: unknown) => void }> = [
    {
      name: 'wrong owner',
      block: hb => {
        hb.actingUid = 'other'
        return null
      },
      unblock: hb => {
        hb.actingUid = OWNER
        hb.ctrl.setBadgeSource()
      },
    },
    {
      name: 'locked keys',
      block: hb => {
        const k = hb.keys!
        hb.keys = null
        return k
      },
      unblock: (hb, k) => {
        const keys = k as KdfSessionKeys
        hb.keys = keys
        hb.ctrl.onKeysReady(keys)
      },
    },
    {
      name: 'page not ready',
      block: hb => {
        hb.pageReady = false
        return null
      },
      unblock: hb => {
        hb.pageReady = true
        hb.ctrl.onPageReady()
      },
    },
    {
      name: 'hidden',
      block: hb => {
        hb.pageVisible = false
        return null
      },
      unblock: hb => {
        hb.pageVisible = true
        hb.ctrl.onVisibleReturn()
      },
    },
  ]
  for (const row of blockers) {
    const hb = await makeV2Harness({ version: 2 })
    const saved = row.block(hb)
    let scans = 0
    hb.ctrl.setBadgeSource(() => {
      scans++
      return 1
    })
    expect([scans, hb.counts.badge], row.name).toEqual([0, 0])
    row.unblock(hb, saved)
    await hb.waitSettled()
    expect([scans, hb.counts.badge], row.name).toEqual([1, 1])
  }

  // Stale alone: transition to current twice without waking -> one scan and one post
  const hStale = await makeV2Harness({ version: 2, serverCurrent: false })
  let staleScans = 0
  hStale.ctrl.setBadgeSource(() => {
    staleScans++
    return 4
  })
  expect([staleScans, hStale.counts.badge]).toEqual([0, 0])
  hStale.serverCurrent = true
  hStale.ctrl.onCurrentSnapshot()
  hStale.ctrl.onCurrentSnapshot()
  await hStale.waitSettled()
  expect([staleScans, hStale.bridgeCalls.filter(c => c.op === 'badge')]).toEqual([
    1,
    [{ op: 'badge', uid: OWNER, count: 4 }],
  ])

  // Key loss during read exercises the post-callback authority check and retries when unlocked
  const hMid = await makeV2Harness({ version: 2 })
  let midScans = 0
  let dropOnce = true
  hMid.ctrl.setBadgeSource(() => {
    midScans++
    if (dropOnce) {
      dropOnce = false
      hMid.keys = null
    }
    return 6
  })
  expect([midScans, hMid.counts.badge]).toEqual([1, 0])
  const nextKeys = await makeSessionKeys(9)
  hMid.kdfGen = 2
  hMid.keys = nextKeys
  hMid.ctrl.onKeysReady(nextKeys)
  await hMid.waitSettled()
  expect([midScans, hMid.bridgeCalls.filter(c => c.op === 'badge')]).toEqual([
    2,
    [{ op: 'badge', uid: OWNER, count: 6 }],
  ])

  // Old V2 denied, malformed reply, and transport rejection cause zero side effects; departure clears reader
  const hOld = await makeV2Harness({ version: 2 })
  const replies: Array<() => Promise<unknown>> = [
    () => Promise.resolve({ error: 'denied' }),
    () => Promise.resolve({ unexpected: 1 }),
    () => Promise.reject(new Error('bridge')),
  ]
  hOld.setOnBridge(req => (req.op === 'badge' ? (replies.shift() ?? (() => Promise.resolve({ accepted: true })))() : Promise.resolve({ error: 'unavailable' })))
  let oldScans = 0
  hOld.ctrl.setBadgeSource(() => {
    oldScans++
    return 2
  })
  await hOld.waitSettled()
  hOld.ctrl.onCurrentSnapshot() // denied post cleared dirty -> current alone stays silent
  expect([oldScans, hOld.counts.badge]).toEqual([1, 1])
  hOld.ctrl.setBadgeSource() // explicit wake retries
  hOld.ctrl.setBadgeSource()
  await hOld.waitSettled()
  expect([
    hOld.counts.badge,
    hOld.counts.disable,
    hOld.counts.refresh,
    hOld.counts.readServer,
    hOld.counts.runTransaction,
    hOld.counts.takeTap,
  ]).toEqual([3, 0, 0, 0, 0, 0])
  hOld.ctrl.onAccountDeparture()
  hOld.ctrl.onPushBadgeEvent()
  expect([oldScans, hOld.counts.badge]).toEqual([3, 3])
})

test('5.4 badge live update: stale hash stops reads until fresh registration posts newest count including zero with no duplicate scan', async () => {
  const h = await makeV2Harness({ version: 2 })
  let liveHash = 'v1'
  let liveCount = 2
  let v1Scans = 0
  let v2Scans = 0
  let v3Scans = 0
  const makeReader = (boundHash: string, onScan: () => void) => () => {
    onScan()
    if (liveHash !== boundHash) return undefined
    return liveCount
  }

  h.ctrl.setBadgeSource(makeReader('v1', () => { v1Scans++ }))
  await h.waitSettled()
  expect([v1Scans, h.bridgeCalls.filter(c => c.op === 'badge')]).toEqual([
    1,
    [{ op: 'badge', uid: OWNER, count: 2 }],
  ])

  // Live update invalidates v1 reader; first wake drops it and three rounds of minute marks,
  // current callbacks, native wakes and visible returns stay silent
  liveHash = 'v2'
  liveCount = 3
  const perRound: Array<[number, number]> = []
  for (let i = 0; i < 3; i++) {
    h.ctrl.setBadgeSource()
    h.ctrl.onCurrentSnapshot()
    h.ctrl.onPushBadgeEvent()
    h.ctrl.onVisibleReturn()
    await h.waitSettled()
    perRound.push([v1Scans, h.counts.badge])
  }
  expect(perRound).toEqual([[2, 1], [2, 1], [2, 1]])

  // Fresh v2 registration while not yet current withholds scan/post, then posts newest count once
  h.serverCurrent = false
  h.ctrl.setBadgeSource(makeReader('v2', () => { v2Scans++ }))
  expect([v2Scans, h.counts.badge]).toEqual([0, 1])
  h.serverCurrent = true
  h.ctrl.onCurrentSnapshot()
  h.ctrl.onCurrentSnapshot()
  await h.waitSettled()
  expect([v2Scans, h.bridgeCalls.filter(c => c.op === 'badge')]).toEqual([
    1,
    [
      { op: 'badge', uid: OWNER, count: 2 },
      { op: 'badge', uid: OWNER, count: 3 },
    ],
  ])

  // Count drops to zero while not current -> one scan and one zero post on first current callback, none on second
  liveCount = 0
  h.serverCurrent = false
  h.ctrl.setBadgeSource()
  expect([v2Scans, h.counts.badge]).toEqual([1, 2])
  h.serverCurrent = true
  h.ctrl.onCurrentSnapshot()
  h.ctrl.onCurrentSnapshot()
  await h.waitSettled()
  expect([v2Scans, h.bridgeCalls.filter(c => c.op === 'badge')]).toEqual([
    2,
    [
      { op: 'badge', uid: OWNER, count: 2 },
      { op: 'badge', uid: OWNER, count: 3 },
      { op: 'badge', uid: OWNER, count: 0 },
    ],
  ])

  // Second live update straight into count 0: stale v2 drops, fresh v3 posts 0 once, second current stays silent
  liveHash = 'v3'
  h.ctrl.setBadgeSource()
  expect([v2Scans, h.counts.badge]).toEqual([3, 3])
  h.ctrl.setBadgeSource(makeReader('v3', () => { v3Scans++ }))
  h.ctrl.onCurrentSnapshot()
  await h.waitSettled()
  expect([v3Scans, h.bridgeCalls.filter(c => c.op === 'badge')]).toEqual([
    1,
    [
      { op: 'badge', uid: OWNER, count: 2 },
      { op: 'badge', uid: OWNER, count: 3 },
      { op: 'badge', uid: OWNER, count: 0 },
      { op: 'badge', uid: OWNER, count: 0 },
    ],
  ])
})

test('5.4 badge sync interplay: prior confirmation with applied pending write posts while sign waits, cache-only interval with same draft withholds', async () => {
  const clock = new FakeClock(CLOCK, 10_000)
  const h = await makeV2Harness({ version: 2, clock, serverConfirmed: false, serverCurrent: false })
  h.pageReady = false
  let pendingDraft = false
  let latestSign: SyncSignState | null = null
  const sign = createSyncSign({
    now: () => clock.monoMs,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    online: true,
    context: { eligible: true, visible: true, suppressed: false },
    hasPendingWork: () => (pendingDraft ? 'item' : false),
    onChange: s => { latestSign = s },
  })
  try {
    let latestReceipt: Receipt = { n: 0, current: false }
    let isServerCurrent = false
    const setCurrent = (v: boolean) => { isServerCurrent = v; h.serverCurrent = v }
    const receive = (fromCache: boolean, hasPendingWrites: boolean) => {
      latestReceipt = receiveSnapshot(latestReceipt, fromCache)
      const receipt = latestReceipt
      setCurrent(false)
      sign.onReceipt(receipt)
      return { receipt, confirms: serverConfirmed({ fromCache, hasPendingWrites }) }
    }
    const applySealed = (snap: { receipt: Receipt; confirms: boolean }) => {
      if (snap.confirms) {
        h.serverConfirmed = true
        h.pageReady = true
        sign.onConfirmed()
      }
      if (snap.receipt.current && raisesLiveSignal({ applied: snap.receipt, latest: latestReceipt, stopped: false })) {
        setCurrent(true)
        h.ctrl.onCurrentSnapshot() // flushed BEFORE syncSign.onApplied (index.svelte 13658-13662)
        sign.onApplied(snap.receipt, snap.confirms)
      }
    }

    let liveCount: number | null = 2
    let scans = 0
    h.ctrl.setBadgeSource(() => {
      scans++
      return liveCount
    })

    // Before first confirmation, an applied pending write (confirms=false) still keeps pageReady=false and blocks posting
    const preConfirmPending = receive(false, true)
    expect(preConfirmPending.confirms).toBe(false)
    applySealed(preConfirmPending)
    await h.waitSettled()
    expect([scans, h.counts.badge]).toEqual([0, 0])

    // Initial server confirmation enables pageReady and posts the initial count
    const firstConfirm = receive(false, false)
    expect(firstConfirm.confirms).toBe(true)
    applySealed(firstConfirm)
    await h.waitSettled()
    expect([scans, latestSign, h.bridgeCalls.filter(c => c.op === 'badge')]).toEqual([
      1,
      null,
      [{ op: 'badge', uid: OWNER, count: 2 }],
    ])

    // Cache-only interval with an open draft: sign waits and badge is withheld (dirty preserved)
    pendingDraft = true
    liveCount = 1
    const cacheSnap = receive(true, true)
    expect(raisesLiveSignal({ applied: cacheSnap.receipt, latest: latestReceipt, stopped: false })).toBe(false)
    h.ctrl.setBadgeSource()
    applySealed(cacheSnap)
    clock.advance(SYNC_SIGN_ORDINARY_MS + 1_000)
    await h.waitSettled()
    expect([scans, h.counts.badge, isServerCurrent]).toEqual([1, 1, false])
    expect((latestSign as SyncSignState | null)?.kind).toBe('unconfirmed')
    expect((latestSign as SyncSignState | null)?.text).toBe('Waiting for sync…')

    // Applied non-cache snapshot with the same pending write: latestConfirmed stays false so sign still waits,
    // while serverCurrent rises and flushes the badge once (no duplicate scan on a second current callback)
    const appliedPending = receive(false, true)
    expect(appliedPending.confirms).toBe(false)
    applySealed(appliedPending)
    h.ctrl.onCurrentSnapshot()
    await h.waitSettled()
    expect([scans, h.bridgeCalls.filter(c => c.op === 'badge')]).toEqual([
      2,
      [
        { op: 'badge', uid: OWNER, count: 2 },
        { op: 'badge', uid: OWNER, count: 1 },
      ],
    ])
    expect((latestSign as SyncSignState | null)?.kind).toBe('unconfirmed')
    expect((latestSign as SyncSignState | null)?.text).toBe('Waiting for sync…')
  } finally {
    sign.destroy()
  }
})

test('bg refresh blocker 1: ordinary V2 tap on build 13 calls only takeTap and claimTap and emits nothing new', async () => {
  const preCutoff = Date.parse('2026-12-28T00:00:00Z')
  const clock = new FakeClock(preCutoff, 10_000)
  const h = await makeV2Harness({ clock })
  const warns: unknown[][] = []
  const origWarn = console.warn
  console.warn = (...args: unknown[]) => { warns.push(args) }
  try {
    h.setOnBridge(req =>
      req.op === 'takeTap'
        ? Promise.resolve({ tap: { tapId: ID2, id: 'todo-123', enrollmentId: ID1, tappedAtMs: preCutoff, expiresAtMs: preCutoff + PUSH_TAP_TTL_MS } })
        : req.op === 'claimTap'
          ? Promise.resolve({ claimed: true })
          : Promise.resolve({ error: 'denied' }),
    )
    await h.ctrl.pullTap()
    await flushMicrotasks()
    clock.advance(5_000)
    await flushMicrotasks()
    expect(h.bridgeCalls).toEqual([
      { op: 'takeTap', uid: OWNER },
      { op: 'claimTap', uid: OWNER, tapId: ID2 },
    ])
    expect(h.selectedIds).toEqual(['local-todo-123'])
    expect(h.counts.takeBackgroundTarget).toBe(0)
    expect(warns).toEqual([])
    expect(clock.activeTimerCount()).toBe(0)
  } finally {
    console.warn = origWarn
  }
})

type BgH = Awaited<ReturnType<typeof makeV2Harness>>
const vDoc = (text: string) => ({ user: OWNER, text })
const sDoc = (cipher: string) => ({ user: OWNER, hidden: true, cipher })
const bgSrv = (data: Record<string, unknown>, exists = true): BgDocSnapshot => ({
  exists, fromCache: false, hasPendingWrites: false, data: exists ? data : undefined,
})
const bgExp = (c: FakeClock, ms = 3_000) => ({ expiresAtMs: c.wallMs + ms, budgetMs: ms })
const bgEq = (outcome: string, attemptId: string | null = ID1) => ({ attemptId, outcome })
const bgTap = (c: FakeClock, id = 'todo-9') => ({
  tapId: ID2, id, enrollmentId: ID1, tappedAtMs: c.wallMs, expiresAtMs: c.wallMs + PUSH_TAP_TTL_MS,
})
const bgPut = (h: BgH, id: string, extra?: Partial<HiddenWrapper>) => {
  const w: HiddenWrapper = { id, name: 'global_store_todo-1', item: {}, ...extra }
  h.hiddenIdx.byId.set(id, w)
  h.hiddenIdx.byName.set(w.name, w)
}
async function mkBg(opts?: { store?: boolean; v?: 1 | 2 }) {
  const h = await makeV2Harness({ version: opts?.v ?? 2 })
  h.pageVisible = false
  h.pageHidden = true
  if (opts?.store) bgPut(h, 'store-1', { item: { _agent: { s: 'old' } } })
  h.setOnBridge(req => (req.op === 'takeBackgroundTarget' ? Promise.resolve({ id: 'todo-1' }) : Promise.resolve({ error: 'denied' })))
  return h
}
const bgRun = (h: BgH, ms = 3_000) => h.ctrl.runBackgroundRefresh(ID1, bgExp(h.clock, ms))
async function bgStart(opts?: { store?: boolean; v?: 1 | 2 }, ms = 3_000) {
  const h = await mkBg(opts)
  const p = bgRun(h, ms)
  await flushMicrotasks()
  return [h, p] as const
}
function bgLand(h: BgH, n: number, docId: string, rawData: Record<string, unknown>, o?: { kind?: 'visible' | 'hidden'; current?: boolean; confirmed?: boolean; sealed?: boolean; storeName?: string; mutate?: boolean }) {
  const cur = o?.current ?? true
  h.latestRec = { n, current: cur }
  h.ctrl.onObservedReceiptChange(docId, n)
  if (o?.mutate ?? true) h.ctrl.onObservedMutation({ docId, receiptN: n, kind: o?.kind ?? 'visible', rawData, storeName: o?.storeName })
  h.ctrl.onReceiptSettled({ n, current: cur, confirmed: o?.confirmed ?? cur, sealed: o?.sealed ?? true })
}

test('bg refresh point 2: completion outcomes', async () => {
  const same = vDoc('same')
  const cases: Array<[BgDocSnapshot, string, { current: boolean; confirmed: boolean; sealed: boolean }?, PushTapTargetResult?]> = [
    [bgSrv({}, false), 'skip'],
    [bgSrv({ user: 'other', text: 'x' }), 'skip'],
    [bgSrv({ user: OWNER, hidden: true, text: 'x' }), 'skip'],
    [bgSrv(same), 'skip', { current: true, confirmed: false, sealed: true }],
    [bgSrv(same), 'skip', { current: false, confirmed: false, sealed: true }],
    [bgSrv(same), 'skip', undefined, { kind: 'cancel' }],
    [bgSrv(same), 'error', { current: true, confirmed: false, sealed: false }],
    [bgSrv(same), 'no_change'],
  ]
  for (const [snap, want, st, loc] of cases) {
    const h = await mkBg()
    if (loc) h.setResolveTarget(() => loc)
    const p = bgRun(h)
    await flushMicrotasks()
    expect(h.watches.length).toBe(1)
    if (st) {
      h.latestRec = { n: 2, current: st.current }
      h.ctrl.onReceiptSettled({ n: 2, ...st })
    }
    h.watches[0].emit(snap)
    h.ctrl.onSnapshotsInSync()
    expect(await p).toEqual(bgEq(want))
    expect(h.watches.every(w => w.unsubbed)).toBe(true)
  }

  for (const setup of [
    (h: BgH) => { bgPut(h, 's-a'); bgPut(h, 's-b') },
    (h: BgH) => bgPut(h, 's-p', { pending_create: true }),
    (h: BgH) => { bgPut(h, 's-q'); h.hiddenIdx.quarantined.add('s-q') },
  ]) {
    const h = await mkBg()
    setup(h)
    expect(await bgRun(h)).toEqual(bgEq('skip'))
    expect(h.watches.length).toBe(0)
  }

  for (const mutate of [
    (h: BgH) => { bgPut(h, 's-a'); bgPut(h, 's-b') },
    (h: BgH) => { h.hiddenIdx.byId.clear(); bgPut(h, 'store-2') },
  ]) {
    const [h, p] = await bgStart({ store: true })
    const d = vDoc('updated')
    bgLand(h, 2, 'todo-1', d)
    mutate(h)
    h.watches[0].emit(bgSrv(d))
    h.watches[1].emit(bgSrv(sDoc('c')))
    h.ctrl.onSnapshotsInSync()
    expect(await p).toEqual(bgEq('skip'))
  }
})

test('bg refresh point 3: blockers 2, 3 and 4 failing examples', async () => {
  const h2a = await mkBg()
  let s2a = 0
  h2a.setHasBgBlocker(() => { if (++s2a === 2) h2a.clock.suspend(110); return false })
  expect(await bgRun(h2a, 100)).toEqual(bgEq('timeout'))
  expect(h2a.watches.length).toBe(0)

  const h2b = await mkBg()
  let scan2b = false
  let tapScans = 0
  h2b.setHasBlocker(() => { tapScans++; return false })
  h2b.setHasBgBlocker(() => { if (scan2b) h2b.clock.suspend(110); return false })
  const p2b = bgRun(h2b, 100)
  await flushMicrotasks()
  const d2b = vDoc('fresh')
  bgLand(h2b, 2, 'todo-1', d2b)
  h2b.watches[0].emit(bgSrv(d2b))
  scan2b = true
  h2b.ctrl.onSnapshotsInSync()
  expect(await p2b).toEqual(bgEq('timeout'))
  expect(tapScans).toBe(5)

  for (const kind of ['off', 'err'] as const) {
    const [h, p] = await bgStart(undefined, 100)
    h.clock.suspend(101)
    if (kind === 'off') h.ctrl.onOffline()
    else h.watches[0].err()
    expect(await p).toEqual(bgEq('timeout'))
  }
  const h2d = await mkBg()
  h2d.hiddenIdx.byId.set('s1', { get name(): string { throw new Error('boom') }, id: 's1' })
  expect(await bgRun(h2d, 100)).toEqual(bgEq('error'))

  const h3 = await mkBg()
  const g3 = deferred<unknown>()
  h3.setOnBridge(() => g3.promise)
  const p3 = bgRun(h3)
  await flushMicrotasks()
  expect([h3.ctrl.isBgObserving(), h3.ctrl.isWatchingBgDoc('todo-1')]).toEqual([false, false])
  const pre = vDoc('pre')
  bgLand(h3, 2, 'todo-1', pre)
  g3.resolve({ id: 'todo-1' })
  await flushMicrotasks()
  expect([h3.ctrl.isBgObserving(), h3.ctrl.isWatchingBgDoc('todo-1'), h3.ctrl.isWatchingBgDoc('other')]).toEqual([true, true, false])
  h3.watches[0].emit(bgSrv(pre))
  h3.ctrl.onSnapshotsInSync()
  expect(await p3).toEqual(bgEq('no_change'))

  const [h4a, p4a] = await bgStart({ store: true })
  const docA = vDoc('A')
  h4a.watches[0].emit(bgSrv(docA))
  bgLand(h4a, 2, 'todo-1', docA)
  bgLand(h4a, 3, 'todo-1', docA, { current: false, confirmed: false, mutate: false })
  h4a.ctrl.onObservedMutation({ docId: 'todo-1', receiptN: 2, kind: 'visible', rawData: docA })
  h4a.latestRec = { n: 4, current: true }
  h4a.ctrl.onReceiptSettled({ n: 4, current: true, confirmed: true, sealed: true })
  h4a.watches[1].emit(bgSrv(sDoc('same')))
  h4a.ctrl.onSnapshotsInSync()
  expect(await p4a).toEqual(bgEq('no_change'))

  const [h4b, p4b] = await bgStart({ store: true })
  h4b.setStoreVisible(() => false)
  const sr = sDoc('new-store')
  h4b.watches[0].emit(bgSrv(vDoc('old')))
  h4b.watches[1].emit(bgSrv(sr))
  bgLand(h4b, 2, 'store-1', sr, { kind: 'hidden', storeName: 'global_store_todo-1' })
  h4b.ctrl.onSnapshotsInSync()
  expect(await p4b).toEqual(bgEq('no_change'))
})

test('bg refresh point 4a: held positive (both orders) and stale negative', async () => {
  const nv = vDoc('new-visible')
  const h1 = await mkBg()
  let done1: unknown = null
  const p1 = bgRun(h1).then(r => (done1 = r))
  await flushMicrotasks()
  h1.watches[0].emit({ exists: true, fromCache: true, hasPendingWrites: false, data: nv })
  h1.watches[0].emit({ exists: true, fromCache: false, hasPendingWrites: true, data: nv })
  expect(h1.watches[0].unsubbed).toBe(false)
  h1.watches[0].emit(bgSrv(nv))
  expect(h1.watches[0].unsubbed).toBe(true)
  h1.latestRec = { n: 2, current: true }
  h1.ctrl.onObservedReceiptChange('todo-1', 2)
  h1.ctrl.onSnapshotsInSync()
  await flushMicrotasks()
  expect(done1).toBeNull()
  h1.ctrl.onObservedMutation({ docId: 'todo-1', receiptN: 2, kind: 'visible', rawData: nv })
  h1.ctrl.onReceiptSettled({ n: 2, current: true, confirmed: true, sealed: true })
  await p1
  expect(done1).toEqual(bgEq('applied'))

  const [h2, p2] = await bgStart({ store: true })
  const ns = sDoc('store-v2')
  bgLand(h2, 2, 'store-1', ns, { kind: 'hidden', storeName: 'global_store_todo-1' })
  bgLand(h2, 3, 'unrelated-9', {}, { mutate: false })
  h2.watches[0].emit(bgSrv(vDoc('same')))
  h2.watches[1].emit(bgSrv(ns))
  h2.ctrl.onSnapshotsInSync()
  expect(await p2).toEqual(bgEq('applied'))
  expect(h2.watches.every(w => w.unsubbed)).toBe(true)

  const [h3, p3] = await bgStart()
  h3.watches[0].emit(bgSrv(nv))
  h3.kdfGen = 2
  h3.ctrl.onSnapshotsInSync()
  expect(await p3).toEqual(bgEq('cancelled'))
  expect(h3.watches.every(w => w.unsubbed)).toBe(true)

  const [h4, p4] = await bgStart()
  bgLand(h4, 2, 'todo-1', vDoc('other'))
  h4.watches[0].emit(bgSrv(nv))
  h4.ctrl.onSnapshotsInSync()
  expect(await p4).toEqual(bgEq('no_change'))
})

test('bg refresh point 4b: hostile IDs, args, vetoes, host errors, and held races', async () => {
  const logs: unknown[][] = []
  const ow = console.warn
  const oe = console.error
  console.warn = (...a: unknown[]) => { logs.push(a) }
  console.error = (...a: unknown[]) => { logs.push(a) }
  try {
    const replies: Array<[unknown, string]> = [
      ...['a/b', '../x', '', 'a'.repeat(65), 'a\nb', 123, {}].map(id => [{ id }, 'error'] as [unknown, string]),
      [{ id: 'todo-1', extra: 1 }, 'error'], [{ id: null }, 'skip'],
      [{ error: 'denied' }, 'skip'], [{ error: 'busy' }, 'skip'], [{ error: 'unavailable' }, 'skip'],
      [{ error: 'cancelled' }, 'cancelled'], [{ error: 'failed' }, 'error'],
    ]
    for (const [reply, want] of replies) {
      const h = await mkBg()
      h.setOnBridge(() => Promise.resolve(reply))
      expect(await bgRun(h)).toEqual(bgEq(want))
      expect(h.watches.length).toBe(0)
    }
    const hRej = await mkBg()
    hRej.setOnBridge(() => Promise.reject(new Error('bridge')))
    expect(await bgRun(hRej)).toEqual(bgEq('error'))
    expect(logs).toEqual([])
  } finally {
    console.warn = ow
    console.error = oe
  }

  const hm = await mkBg()
  const w = hm.clock.wallMs
  const badArgs: Array<[unknown, unknown, number, unknown]> = [
    ['bad-id', bgExp(hm.clock), 0, bgEq('skip', null)],
    [ID1, bgExp(hm.clock), 1, bgEq('skip')],
    [ID1, { ...bgExp(hm.clock), x: 1 }, 0, bgEq('skip')],
    [ID1, { expiresAtMs: w + 1000, budgetMs: 0 }, 0, bgEq('skip')],
    [ID1, { expiresAtMs: w + 1000, budgetMs: 4001 }, 0, bgEq('skip')],
    [ID1, { expiresAtMs: w, budgetMs: 1000 }, 0, bgEq('timeout')],
    [ID1, { expiresAtMs: w + 4001, budgetMs: 4000 }, 0, bgEq('skip')],
  ]
  for (const [aid, ex, extra, want] of badArgs) expect(await hm.ctrl.runBackgroundRefresh(aid, ex, extra)).toEqual(want)
  expect(hm.counts.takeBackgroundTarget).toBe(0)

  const vetoes: Array<(h: BgH) => void> = [
    h => { h.pageHidden = false; h.pageVisible = true }, h => { h.online = false },
    h => { h.syncActive = false }, h => { h.launchDone = false },
    h => { h.notebookReady = false }, h => { h.inBlockedLifecycle = true },
    h => { h.inSignOutOrDeparture = true }, h => { h.hasBlocker = true },
    h => { h.hasBlocker = 'mindbox' }, h => { h.hasBlocker = 'mindbox_mismatch' }, h => { h.hasBlocker = 'mindbox_launch' }, h => { h.hasBlocker = 'mindbox_text' }, h => { h.hasBlocker = 'editor' }, h => { h.hasBlocker = 'dialog' },
    h => { h.hasBgBlocker = true },
  ]
  for (const v of vetoes) {
    const h = await mkBg()
    v(h)
    expect(await bgRun(h)).toEqual(bgEq('skip'))
    expect([h.counts.takeBackgroundTarget, h.watches.length]).toEqual([0, 0])
  }
  const hSettledNonfinalBg = await mkBg()
  const bgPurposes: Array<'tap' | 'background'> = []
  hSettledNonfinalBg.setHasBlocker(purpose => {
    bgPurposes.push(purpose)
    return purpose === 'tap' ? null : 'mindbox_text'
  })
  expect(await bgRun(hSettledNonfinalBg), 'settled nonfinal guard skips background refresh').toEqual(bgEq('skip'))
  expect([hSettledNonfinalBg.counts.takeBackgroundTarget, hSettledNonfinalBg.watches.length]).toEqual([0, 0])
  expect(bgPurposes.length).toBeGreaterThan(0)
  expect(bgPurposes.every(p => p === 'background'), 'background refresh probes with background purpose only').toBe(true)

  const hQuietBg = await mkBg()
  const quietBgPurposes: Array<'tap' | 'background'> = []
  hQuietBg.setHasBlocker(purpose => { quietBgPurposes.push(purpose); return null })
  const quietBgP = bgRun(hQuietBg)
  await flushMicrotasks()
  expect(hQuietBg.counts.takeBackgroundTarget, 'quiet null blocker reaches takeBackgroundTarget').toBe(1)
  hQuietBg.watches[0].emit(bgSrv(vDoc('quiet')))
  hQuietBg.ctrl.onSnapshotsInSync()
  expect(await quietBgP).toEqual(bgEq('no_change'))
  expect(quietBgPurposes.length).toBeGreaterThan(0)
  expect(quietBgPurposes.every(p => p === 'background'), 'quiet background refresh probes with background purpose only').toBe(true)
  expect(await bgRun(await mkBg({ v: 1 }))).toEqual(bgEq('skip'))
  const hTap = await mkBg()
  hTap.setServerCheck(() => deferred<boolean>().promise)
  hTap.setOnBridge(req => (req.op === 'takeTap' ? Promise.resolve({ tap: bgTap(hTap.clock) }) : Promise.resolve({ error: 'denied' })))
  hTap.pageHidden = false; hTap.pageVisible = true
  void hTap.ctrl.pullTap()
  await flushMicrotasks()
  hTap.pageHidden = true; hTap.pageVisible = false
  expect(await bgRun(hTap)).toEqual(bgEq('skip'))
  expect(hTap.counts.takeBackgroundTarget).toBe(0)

  const tapBr = (c: FakeClock, g?: ReturnType<typeof deferred<unknown>>) => (req: NativePushRequest) =>
    req.op === 'takeBackgroundTarget' ? (g ? g.promise : Promise.resolve({ id: 'todo-1' }))
      : req.op === 'takeTap' ? Promise.resolve({ tap: bgTap(c) })
        : req.op === 'claimTap' ? Promise.resolve({ claimed: true }) : Promise.resolve({ error: 'denied' })

  for (const stage of ['take', 'watch'] as const) {
    const races: Array<[string, (h: BgH, g?: ReturnType<typeof deferred<unknown>>) => void, boolean?]> = [
      ['timeout', h => h.clock.advance(3_000)],
      ['cancelled', h => h.ctrl.onAccountDeparture()],
      ['cancelled', h => h.ctrl.onPageDeparture()],
      ['cancelled', (h, g) => { h.kdfGen = 2; if (g) g.resolve({ id: 'todo-1' }); else h.watches[0].emit(bgSrv(vDoc('x'))) }],
      ['cancelled', h => { h.pageHidden = false; h.pageVisible = true; h.ctrl.onVisibilityChange() }],
      ['skip', (h, g) => { h.hasBgBlocker = true; if (g) g.resolve({ id: 'todo-1' }); else h.watches[0].emit(bgSrv(vDoc('x'))) }],
      ['cancelled', h => { h.pageHidden = false; h.pageVisible = true; void h.ctrl.pullTap() }, true],
    ]
    for (const [want, act, isTap] of races) {
      const h = await mkBg()
      const g = stage === 'take' ? deferred<unknown>() : undefined
      h.setOnBridge(tapBr(h.clock, g))
      const p = bgRun(h)
      await flushMicrotasks()
      expect(await h.ctrl.runBackgroundRefresh(ID2, bgExp(h.clock))).toEqual(bgEq('skip', ID2))
      act(h, g)
      await flushMicrotasks()
      expect(await p).toEqual(bgEq(want))
      if (stage === 'take') {
        g!.resolve({ id: 'todo-1' })
        await flushMicrotasks()
        expect(h.watches.length).toBe(0)
      } else {
        expect(h.watches.every(w => w.unsubbed)).toBe(true)
        h.watches[0].emit(bgSrv(vDoc('late')))
        h.ctrl.onSnapshotsInSync()
      }
      if (isTap) expect([h.counts.takeTap, h.counts.claimTap, h.selectedIds]).toEqual([1, 1, ['local-todo-9']])
      expect(h.clock.activeTimerCount()).toBe(0)
    }
  }
})

const stripGen = (events: PushTapCueState[]) => {
  let prevGen = 0
  return events.map(ev => {
    expect(Object.isFrozen(ev), 'tap cue event must be frozen').toBe(true)
    const gen = ev.generation
    expect(typeof gen === 'number' && Number.isInteger(gen) && gen > prevGen, 'monotonic generation').toBe(true)
    prevGen = gen
    const keys = Object.keys(ev).sort()
    const state = ev.state
    if (state === 'waiting') expect(keys).toEqual(['generation', 'replaced', 'state'])
    else if (state === 'cancelled') expect(keys).toEqual(['generation', 'reason', 'state'])
    else expect(keys).toEqual(['generation', 'state'])
    const serialized = JSON.stringify(ev)
    expect(serialized).not.toContain(ID1)
    expect(serialized).not.toContain(ID2)
    expect(serialized).not.toContain(ID3)
    expect(serialized).not.toContain(OWNER)
    expect(serialized).not.toContain('todo-123')
    const out: Record<string, unknown> = { state }
    if ('replaced' in ev) out.replaced = ev.replaced
    if ('reason' in ev) out.reason = ev.reason
    return out
  })
}

const makeTap = (clock: FakeClock, tapId = ID2, id = 'todo-123', offsetMs = 0) => ({
  tapId,
  id,
  enrollmentId: ID1,
  tappedAtMs: clock.wallMs - offsetMs,
  expiresAtMs: clock.wallMs - offsetMs + PUSH_TAP_TTL_MS,
})

test('tap cue (point 1): silence on empty/malformed/expired/unbound/bg and no waiting flash on immediate discard', async () => {
  // 1. Empty, malformed, already expired at parse, bridge error without active tap, wrong-window/unbound -> silent
  const hSilent = await makeV2Harness({ version: 2, clock: new FakeClock(1_800_000_010_000, 10_000) })
  const silentReplies: unknown[] = [
    { tap: null },
    { tap: { bad: true } },
    { tap: { ...LITERAL_TAP, tappedAtMs: 1_800_000_010_000 - PUSH_TAP_TTL_MS, expiresAtMs: 1_800_000_010_000 } },
    { error: 'unavailable' },
    { error: 'denied' },
    { error: 'failed' },
    { error: 'cancelled' },
  ]
  for (const r of silentReplies) {
    hSilent.setOnBridge(req => (req.op === 'takeTap' ? Promise.resolve(r) : Promise.resolve({ claimed: true })))
    await hSilent.ctrl.pullTap()
    await flushMicrotasks()
  }
  // Unbound replies (owner UID, document, or bridge handler changed during takeTap) -> silent
  for (const [label, unbind] of [
    ['confirmedUid changed', (h: Awaited<ReturnType<typeof makeV2Harness>>) => { h.confirmedUid = 'other-user' }],
    ['document changed', (h: Awaited<ReturnType<typeof makeV2Harness>>) => { h.docObj = { tag: 'doc-2' } }],
    ['handler changed', (h: Awaited<ReturnType<typeof makeV2Harness>>) => {
      h.bridge = Object.freeze({ version: 2, handler: { postMessage: () => Promise.resolve({ tap: null }) } })
    }],
  ] as const) {
    const hUnb = await makeV2Harness({ version: 2, clock: new FakeClock(1_800_000_010_000, 10_000) })
    const gUnb = deferred<unknown>()
    hUnb.setOnBridge(req => (req.op === 'takeTap' ? gUnb.promise : Promise.resolve({ claimed: true })))
    void hUnb.ctrl.pullTap()
    unbind(hUnb)
    gUnb.resolve({ tap: LITERAL_TAP })
    await flushMicrotasks()
    expect(hUnb.tapCueEvents, `unbound pull (${label}) earns no cue`).toEqual([])
  }
  expect(hSilent.tapCueEvents, 'empty/malformed/expired/error-without-wait earn no cue').toEqual([])

  // 3. Pre-reply blocker at trigger (including closed before reply, throwing probe -> null): direct cancellation, NO waiting flash
  const blockerCases: Array<[string, () => boolean | PushTapBlockerReason | null, PushTapBlockerReason | null]> = [
    ['mindbox', () => 'mindbox', 'mindbox'],
    ['mindbox_mismatch', () => 'mindbox_mismatch', 'mindbox_mismatch'],
    ['mindbox_launch', () => 'mindbox_launch', 'mindbox_launch'],
    ['mindbox_text', () => 'mindbox_text', 'mindbox_text'],
    ['editor', () => 'editor', 'editor'],
    ['dialog', () => 'dialog', 'dialog'],
    ['boolean true', () => true, null],
    ['throwing probe', () => { throw new Error('probe-boom') }, null],
  ]
  for (const [label, probe, wantReason] of blockerCases) {
    const h = await makeV2Harness({ version: 2, clock: new FakeClock(1_800_000_010_000, 10_000) })
    const gate = deferred<unknown>()
    let active = true
    h.setHasBlocker(() => (active ? probe() : false))
    h.setOnBridge(req => (req.op === 'takeTap' ? gate.promise : Promise.resolve({ claimed: true })))
    h.ctrl.onPushTapEvent()
    active = false // closed before takeTap returns
    gate.resolve({ tap: LITERAL_TAP })
    await flushMicrotasks()
    expect(stripGen(h.tapCueEvents), `blocker at trigger (${label}): direct cancel, no waiting flash`).toEqual([
      { state: 'cancelled', reason: wantReason },
    ])
    expect([h.serverCheckCalls, h.counts.claimTap, h.selectedIds.length]).toEqual([0, 0, 0])
    h.ctrl.onTapStateChange()
    await flushMicrotasks()
    expect([h.serverCheckCalls, h.counts.claimTap, h.selectedIds.length], `blocker at trigger (${label}): no revival`).toEqual([0, 0, 0])
  }

  // 3b. Clear control & settled nonfinal tap guard: 1 take, 1 check, 1 claim, 1 selection, 3 lookups, 8 tap probes; same guard blocks background refresh
  const hClearOk = await makeV2Harness({ version: 2, clock: new FakeClock(1_800_000_010_000, 10_000) })
  const clearPurposes: Array<'tap' | 'background'> = []
  let clearResolveCount = 0
  hClearOk.setHasBlocker(purpose => { clearPurposes.push(purpose); return null })
  hClearOk.setResolveTarget(id => { clearResolveCount++; return { kind: 'ready', localId: `local-${id}` } })
  hClearOk.setOnBridge(req => (req.op === 'takeTap' ? Promise.resolve({ tap: LITERAL_TAP }) : Promise.resolve({ claimed: true })))
  hClearOk.ctrl.onPushTapEvent()
  await flushMicrotasks()
  expect([hClearOk.counts.takeTap, hClearOk.serverCheckCalls, hClearOk.counts.claimTap, hClearOk.selectedIds.length, clearResolveCount]).toEqual([1, 1, 1, 1, 3])
  expect(clearPurposes, 'clear control sends eight tap probes').toEqual(Array(8).fill('tap'))
  expect(stripGen(hClearOk.tapCueEvents)).toEqual([{ state: 'waiting', replaced: false }, { state: 'clear' }])

  const hPurpose = await makeV2Harness({ version: 2, clock: new FakeClock(1_800_000_010_000, 10_000) })
  const purposeLog: Array<'tap' | 'background'> = []
  let purposeResolves = 0
  const sharedGuard = (purpose: 'tap' | 'background'): PushTapBlockerReason | null => {
    purposeLog.push(purpose)
    return purpose === 'tap' ? null : 'mindbox_text'
  }
  hPurpose.setHasBlocker(sharedGuard)
  hPurpose.setResolveTarget(id => { purposeResolves++; return { kind: 'ready', localId: `local-${id}` } })
  hPurpose.setOnBridge(req =>
    req.op === 'takeTap' ? Promise.resolve({ tap: LITERAL_TAP })
      : req.op === 'claimTap' ? Promise.resolve({ claimed: true })
        : Promise.resolve({ id: 'todo-1' }),
  )
  hPurpose.pageHidden = true
  hPurpose.pageVisible = false
  const bgSkipped = await hPurpose.ctrl.runBackgroundRefresh(ID1, { expiresAtMs: hPurpose.clock.wallMs + 3_000, budgetMs: 3_000 }, 0)
  expect(bgSkipped, 'shared tap-only guard blocks background refresh before any take or watch').toEqual({ attemptId: ID1, outcome: 'skip' })
  expect([hPurpose.counts.takeBackgroundTarget, hPurpose.watches.length]).toEqual([0, 0])
  expect(purposeLog).toEqual(['background'])
  purposeLog.length = 0
  hPurpose.pageHidden = false
  hPurpose.pageVisible = true
  hPurpose.ctrl.onPushTapEvent()
  await flushMicrotasks()
  expect([hPurpose.counts.takeTap, hPurpose.serverCheckCalls, hPurpose.counts.claimTap, hPurpose.selectedIds.length, purposeResolves]).toEqual([1, 1, 1, 1, 3])
  expect(purposeLog, 'shared guard admits uninterrupted tap with eight tap probes').toEqual(Array(8).fill('tap'))
  expect(stripGen(hPurpose.tapCueEvents)).toEqual([{ state: 'waiting', replaced: false }, { state: 'clear' }])

  // 4. Transient dialog/editor/mindbox and input/nav during active & trailing pull; first observed wins; later genuine wake starts clean
  const hActivePull = await makeV2Harness({ version: 2, clock: new FakeClock(1_800_000_010_000, 10_000) })
  const g1 = deferred<unknown>()
  hActivePull.setOnBridge(req => (req.op === 'takeTap' ? g1.promise : Promise.resolve({ claimed: true })))
  hActivePull.ctrl.onPushTapEvent()
  hActivePull.ctrl.onBlockerStateChange('dialog')
  hActivePull.ctrl.onUserInput() // second event during pull must not overwrite first ('dialog')
  g1.resolve({ tap: LITERAL_TAP })
  await flushMicrotasks()
  expect(stripGen(hActivePull.tapCueEvents), 'transient dialog then input during pull keeps dialog').toEqual([
    { state: 'cancelled', reason: 'dialog' },
  ])

  const hTrail = await makeV2Harness({ version: 2, clock: new FakeClock(1_800_000_010_000, 10_000) })
  const tp1 = deferred<unknown>(), tp2 = deferred<unknown>()
  let tpn = 0
  hTrail.setOnBridge(req => (req.op === 'takeTap' ? (++tpn === 1 ? tp1.promise : tp2.promise) : Promise.resolve({ claimed: true })))
  void hTrail.ctrl.pullTap()
  hTrail.ctrl.onUserInput() // cancels active pull, NOT a later wake
  hTrail.ctrl.onPushTapEvent() // trailing pull starts clean after earlier input
  hTrail.ctrl.onBlockerStateChange('editor') // cancels trailing pull with editor
  tp1.resolve({ tap: null })
  await flushMicrotasks()
  tp2.resolve({ tap: LITERAL_TAP })
  await flushMicrotasks()
  expect(stripGen(hTrail.tapCueEvents), 'trailing pull keeps its own first reason (editor)').toEqual([
    { state: 'cancelled', reason: 'editor' },
  ])

  // Later genuine wake after earlier input stays clean and succeeds
  const hCleanAfter = await makeV2Harness({ version: 2, clock: new FakeClock(1_800_000_010_000, 10_000) })
  const ca1 = deferred<unknown>(), ca2 = deferred<unknown>()
  let can = 0
  hCleanAfter.setOnBridge(req => (req.op === 'takeTap' ? (++can === 1 ? ca1.promise : ca2.promise) : Promise.resolve({ claimed: true })))
  void hCleanAfter.ctrl.pullTap()
  hCleanAfter.ctrl.onUserInput()
  hCleanAfter.ctrl.onPushTapEvent()
  ca1.resolve({ tap: null })
  await flushMicrotasks()
  ca2.resolve({ tap: LITERAL_TAP })
  await flushMicrotasks()
  expect(stripGen(hCleanAfter.tapCueEvents), 'later wake after input starts clean and succeeds').toEqual([
    { state: 'waiting', replaced: false },
    { state: 'clear' },
  ])

  // 4a. Representative first-reason preservation: blocker before input, input before blocker, plain cancel before input,
  //     trailing pull blocker before input, and cancel during pending check with late success ignored, no revival & fresh wake
  const hBlkThenInput = await makeV2Harness({ version: 2, clock: new FakeClock(1_800_000_010_000, 10_000) })
  const gBi = deferred<unknown>()
  let biActive = true
  hBlkThenInput.setHasBlocker(() => (biActive ? 'mindbox_text' : null))
  hBlkThenInput.setOnBridge(req => (req.op === 'takeTap' ? gBi.promise : Promise.resolve({ claimed: true })))
  hBlkThenInput.ctrl.onPushTapEvent()
  biActive = false
  hBlkThenInput.ctrl.onUserInput()
  gBi.resolve({ tap: LITERAL_TAP })
  await flushMicrotasks()
  expect(stripGen(hBlkThenInput.tapCueEvents), 'trigger mindbox_text then input keeps mindbox_text').toEqual([
    { state: 'cancelled', reason: 'mindbox_text' },
  ])
  expect([hBlkThenInput.serverCheckCalls, hBlkThenInput.counts.claimTap, hBlkThenInput.selectedIds.length]).toEqual([0, 0, 0])

  const hInputThenBlk = await makeV2Harness({ version: 2, clock: new FakeClock(1_800_000_010_000, 10_000) })
  const gIb = deferred<unknown>()
  hInputThenBlk.setOnBridge(req => (req.op === 'takeTap' ? gIb.promise : Promise.resolve({ claimed: true })))
  hInputThenBlk.ctrl.onPushTapEvent()
  hInputThenBlk.ctrl.onUserInput()
  hInputThenBlk.ctrl.onBlockerStateChange('mindbox')
  gIb.resolve({ tap: LITERAL_TAP })
  await flushMicrotasks()
  expect(stripGen(hInputThenBlk.tapCueEvents), 'input then mindbox during pull keeps input').toEqual([
    { state: 'cancelled', reason: 'input' },
  ])

  const hPlainThenInput = await makeV2Harness({ version: 2, clock: new FakeClock(1_800_000_010_000, 10_000) })
  const gPi = deferred<unknown>()
  hPlainThenInput.setOnBridge(req => (req.op === 'takeTap' ? gPi.promise : Promise.resolve({ claimed: true })))
  hPlainThenInput.ctrl.onPushTapEvent()
  hPlainThenInput.ctrl.onBlockerStateChange()
  hPlainThenInput.ctrl.onUserInput()
  gPi.resolve({ tap: LITERAL_TAP })
  await flushMicrotasks()
  expect(stripGen(hPlainThenInput.tapCueEvents), 'plain cancel then input during pull keeps plain cancel').toEqual([
    { state: 'cancelled', reason: null },
  ])

  const hTrailLaunch = await makeV2Harness({ version: 2, clock: new FakeClock(1_800_000_010_000, 10_000) })
  const tl1 = deferred<unknown>(), tl2 = deferred<unknown>()
  let tln = 0
  let tlLaunch = false
  hTrailLaunch.setHasBlocker(() => (tlLaunch ? 'mindbox_launch' : null))
  hTrailLaunch.setOnBridge(req =>
    req.op === 'takeTap'
      ? (++tln === 1 ? tl1.promise : tln === 2 ? tl2.promise : Promise.resolve({ tap: makeTap(hTrailLaunch.clock, ID3, 'todo-456') }))
      : Promise.resolve({ claimed: true }),
  )
  void hTrailLaunch.ctrl.pullTap()
  hTrailLaunch.ctrl.onUserInput()
  tlLaunch = true
  hTrailLaunch.ctrl.onPushTapEvent()
  tlLaunch = false
  hTrailLaunch.ctrl.onUserInput()
  tl1.resolve({ tap: null })
  await flushMicrotasks()
  tl2.resolve({ tap: LITERAL_TAP })
  await flushMicrotasks()
  expect(stripGen(hTrailLaunch.tapCueEvents), 'trailing pull preserves trigger mindbox_launch over later input').toEqual([
    { state: 'cancelled', reason: 'mindbox_launch' },
  ])
  expect([hTrailLaunch.serverCheckCalls, hTrailLaunch.counts.claimTap, hTrailLaunch.selectedIds.length]).toEqual([0, 0, 0])
  hTrailLaunch.ctrl.onTapStateChange()
  await flushMicrotasks()
  expect([hTrailLaunch.serverCheckCalls, hTrailLaunch.counts.claimTap, hTrailLaunch.selectedIds.length], 'trailing mindbox_launch does not revive').toEqual([0, 0, 0])
  hTrailLaunch.ctrl.onPushTapEvent()
  await flushMicrotasks()
  expect(hTrailLaunch.selectedIds, 'fresh wake after trailing cancel succeeds').toEqual(['local-todo-456'])
  expect(stripGen(hTrailLaunch.tapCueEvents)).toEqual([
    { state: 'cancelled', reason: 'mindbox_launch' },
    { state: 'waiting', replaced: false },
    { state: 'clear' },
  ])

  const hCheckCancel = await makeV2Harness({ version: 2, clock: new FakeClock(1_800_000_010_000, 10_000) })
  const chkGate = deferred<boolean>()
  let ccChecks = 0
  let ccTakes = 0
  hCheckCancel.setServerCheck(() => (++ccChecks === 1 ? chkGate.promise : Promise.resolve(true)))
  hCheckCancel.setOnBridge(req =>
    req.op === 'takeTap'
      ? Promise.resolve({ tap: makeTap(hCheckCancel.clock, ++ccTakes === 1 ? ID2 : ID3, ccTakes === 1 ? 'todo-123' : 'todo-456') })
      : Promise.resolve({ claimed: true }),
  )
  let checkBlocked: PushTapBlockerReason | null = null
  hCheckCancel.setHasBlocker(purpose => (purpose === 'tap' ? checkBlocked : 'mindbox_text'))
  hCheckCancel.ctrl.onPushTapEvent()
  await flushMicrotasks()
  checkBlocked = 'mindbox_mismatch'
  hCheckCancel.ctrl.onTapStateChange()
  checkBlocked = null
  chkGate.resolve(true)
  await flushMicrotasks()
  expect(stripGen(hCheckCancel.tapCueEvents), 'cancel during pending check emits mindbox_mismatch and ignores late success even when cleared before resolution').toEqual([
    { state: 'waiting', replaced: false },
    { state: 'cancelled', reason: 'mindbox_mismatch' },
  ])
  expect([hCheckCancel.counts.claimTap, hCheckCancel.selectedIds.length]).toEqual([0, 0])
  hCheckCancel.ctrl.onTapStateChange()
  await flushMicrotasks()
  expect([hCheckCancel.counts.claimTap, hCheckCancel.selectedIds.length], 'cleared blocker after check cancel does not revive').toEqual([0, 0])
  hCheckCancel.ctrl.onPushTapEvent()
  await flushMicrotasks()
  expect(hCheckCancel.selectedIds, 'fresh wake after check cancel succeeds').toEqual(['local-todo-456'])
  expect(stripGen(hCheckCancel.tapCueEvents)).toEqual([
    { state: 'waiting', replaced: false },
    { state: 'cancelled', reason: 'mindbox_mismatch' },
    { state: 'waiting', replaced: false },
    { state: 'clear' },
  ])

  // 4b. onNavigation during pull -> input, no waiting flash
  const hNavPull = await makeV2Harness({ version: 2, clock: new FakeClock(1_800_000_010_000, 10_000) })
  const gNav = deferred<unknown>()
  hNavPull.setOnBridge(req => (req.op === 'takeTap' ? gNav.promise : Promise.resolve({ claimed: true })))
  hNavPull.ctrl.onPushTapEvent()
  hNavPull.ctrl.onNavigation()
  gNav.resolve({ tap: LITERAL_TAP })
  await flushMicrotasks()
  expect(stripGen(hNavPull.tapCueEvents), 'navigation during pull -> input, no waiting flash').toEqual([
    { state: 'cancelled', reason: 'input' },
  ])

  // 5. Deletion during pull: matching ID -> unavailable; unrelated ID -> clean
  const hDel = await makeV2Harness({ version: 2, clock: new FakeClock(1_800_000_010_000, 10_000) })
  const gDel = deferred<unknown>()
  hDel.setOnBridge(req => (req.op === 'takeTap' ? gDel.promise : Promise.resolve({ claimed: true })))
  hDel.ctrl.onPushTapEvent()
  hDel.ctrl.onItemDeleted('other-999')
  hDel.ctrl.onItemDeleted('todo-123')
  gDel.resolve({ tap: LITERAL_TAP })
  await flushMicrotasks()
  expect(stripGen(hDel.tapCueEvents), 'deleted during pull -> unavailable, no waiting flash').toEqual([
    { state: 'cancelled', reason: 'unavailable' },
  ])

  // 6. Nonfinite initial monotonic reading at beginTapWait (line 1202) -> plain cancel, no waiting flash
  const ckNan = new FakeClock(1_800_000_010_000, Number.NaN)
  const hNan = await makeV2Harness({ version: 2, clock: ckNan })
  hNan.setOnBridge(req => (req.op === 'takeTap' ? Promise.resolve({ tap: LITERAL_TAP }) : Promise.resolve({ claimed: true })))
  hNan.ctrl.onPushTapEvent()
  await flushMicrotasks()
  expect(stripGen(hNan.tapCueEvents), 'nonfinite initial monotonic reading -> plain cancel, no wait flash').toEqual([
    { state: 'cancelled', reason: null },
  ])
  expect([hNan.serverCheckCalls, hNan.counts.claimTap, hNan.selectedIds.length]).toEqual([0, 0, 0])

  // 7. Immediate resolveTapTarget cancel vs throw on first synchronous advance -> no waiting flash
  for (const [label, fn, wantReason] of [
    ['unavailable target', () => ({ kind: 'cancel' as const }), 'unavailable'],
    ['throwing resolver', () => { throw new Error('resolver-boom') }, null],
  ] as const) {
    const h = await makeV2Harness({ version: 2, clock: new FakeClock(1_800_000_010_000, 10_000) })
    h.setResolveTarget(fn)
    h.setOnBridge(req => (req.op === 'takeTap' ? Promise.resolve({ tap: LITERAL_TAP }) : Promise.resolve({ claimed: true })))
    h.ctrl.onPushTapEvent()
    await flushMicrotasks()
    expect(stripGen(h.tapCueEvents), `immediate ${label} -> no waiting flash`).toEqual([
      { state: 'cancelled', reason: wantReason },
    ])
  }

  // 8. __pushIdle excludes tap waits; cancelled tap whose notice alone remains does NOT block background refresh once blockers clear
  const ckBg = new FakeClock(1_800_000_010_000, 10_000)
  const hBg = await makeV2Harness({ version: 2, clock: ckBg })
  const bgTapCheck = deferred<boolean>()
  hBg.setServerCheck(() => bgTapCheck.promise)
  hBg.setOnBridge(req =>
    req.op === 'takeTap'
      ? Promise.resolve({ tap: makeTap(ckBg, ID2, 'todo-9') })
      : req.op === 'takeBackgroundTarget'
        ? Promise.resolve({ id: 'todo-1' })
        : Promise.resolve({ error: 'denied' }),
  )
  hBg.ctrl.onPushTapEvent()
  await flushMicrotasks()
  expect(hBg.ctrl.isIdle(), 'isIdle() stays true while only tap waits').toBe(true)
  expect(stripGen(hBg.tapCueEvents)).toEqual([{ state: 'waiting', replaced: false }])
  hBg.pageHidden = true; hBg.pageVisible = false
  expect((await hBg.ctrl.runBackgroundRefresh(ID1, { expiresAtMs: ckBg.wallMs + 3_000, budgetMs: 3_000 }, 0)).outcome).toBe('skip')
  expect(hBg.counts.takeBackgroundTarget, 'live tap wait vetoes background refresh').toBe(0)
  // Cancel tap with a blocker, then clear blocker (leaving only the cue notice conceptually active) -> bg refresh is admitted!
  hBg.hasBlocker = 'dialog'
  hBg.ctrl.onBlockerStateChange('dialog')
  hBg.hasBlocker = false
  expect(stripGen(hBg.tapCueEvents)).toEqual([
    { state: 'waiting', replaced: false },
    { state: 'cancelled', reason: 'dialog' },
  ])
  const bgP = hBg.ctrl.runBackgroundRefresh(ID1, { expiresAtMs: ckBg.wallMs + 3_000, budgetMs: 3_000 }, 0)
  await flushMicrotasks()
  expect(hBg.counts.takeBackgroundTarget, 'cancelled tap notice never blocks background admission').toBe(1)
  hBg.watches[0].emit({ exists: true, fromCache: false, hasPendingWrites: false, data: { user: OWNER, text: 'bg' } })
  hBg.ctrl.onSnapshotsInSync()
  expect((await bgP).outcome).toBe('no_change')
  expect(stripGen(hBg.tapCueEvents), 'background refresh emits no tap cue events').toEqual([
    { state: 'waiting', replaced: false },
    { state: 'cancelled', reason: 'dialog' },
  ])
})

test('tap cue (point 1): wait reasons, deadlines (29,999 vs 30,000 ms, +19 s, hung check/claim, 3 lookups), suspended return & invalid clocks', async () => {
  // 1. Cold launch wait -> _server_check false, reject, and synchronous throw -> 'check'
  for (const [label, checkFn] of [
    ['false', () => Promise.resolve(false)],
    ['reject', () => Promise.reject(new Error('veto'))],
    ['sync throw', () => { throw new Error('sync-veto') }],
  ] as const) {
    const h = await makeV2Harness({ version: 2, clock: new FakeClock(1_800_000_010_000, 10_000), launchDone: false })
    h.setServerCheck(checkFn)
    h.setOnBridge(req => (req.op === 'takeTap' ? Promise.resolve({ tap: LITERAL_TAP }) : Promise.resolve({ claimed: true })))
    h.ctrl.onPushTapEvent()
    await flushMicrotasks()
    expect(stripGen(h.tapCueEvents), `cold wait (${label})`).toEqual([{ state: 'waiting', replaced: false }])
    h.launchDone = true
    h.ctrl.onTapStateChange()
    await flushMicrotasks()
    expect(stripGen(h.tapCueEvents), `serverCheck ${label} -> check`).toEqual([
      { state: 'waiting', replaced: false },
      { state: 'cancelled', reason: 'check' },
    ])
  }

  // 3. Late pull (+19 s -> 11 s left), 29,999 vs 30,000 ms, hung check and hung claim -> timeout
  const ckLate = new FakeClock(1_800_000_029_000, 10_000)
  const hLate = await makeV2Harness({ version: 2, clock: ckLate, launchDone: false })
  hLate.setOnBridge(req => (req.op === 'takeTap' ? Promise.resolve({ tap: LITERAL_TAP }) : Promise.resolve({ claimed: true })))
  hLate.ctrl.onPushTapEvent()
  await flushMicrotasks()
  ckLate.advance(10_999) // 29,999 ms total
  expect(stripGen(hLate.tapCueEvents), '29,999 ms still waiting').toEqual([{ state: 'waiting', replaced: false }])
  ckLate.advance(1) // 30,000 ms total
  expect(stripGen(hLate.tapCueEvents), '30,000 ms (+19 s pull + 11 s) -> timeout').toEqual([
    { state: 'waiting', replaced: false },
    { state: 'cancelled', reason: 'timeout' },
  ])

  // Hung check reaching 30,000 ms -> timeout
  const ckHungCheck = new FakeClock(1_800_000_010_000, 10_000)
  const hHungCheck = await makeV2Harness({ version: 2, clock: ckHungCheck })
  hHungCheck.setServerCheck(() => deferred<boolean>().promise)
  hHungCheck.setOnBridge(req => (req.op === 'takeTap' ? Promise.resolve({ tap: LITERAL_TAP }) : Promise.resolve({ claimed: true })))
  hHungCheck.ctrl.onPushTapEvent()
  await flushMicrotasks()
  ckHungCheck.advance(PUSH_TAP_TTL_MS)
  expect(stripGen(hHungCheck.tapCueEvents)).toEqual([
    { state: 'waiting', replaced: false },
    { state: 'cancelled', reason: 'timeout' },
  ])

  // Hung claim reaching 30,000 ms -> timeout
  const ckHungClaim = new FakeClock(1_800_000_010_000, 10_000)
  const hHungClaim = await makeV2Harness({ version: 2, clock: ckHungClaim })
  hHungClaim.setOnBridge(req => (req.op === 'takeTap' ? Promise.resolve({ tap: LITERAL_TAP }) : deferred<unknown>().promise))
  hHungClaim.ctrl.onPushTapEvent()
  await flushMicrotasks()
  ckHungClaim.advance(PUSH_TAP_TTL_MS)
  expect(stripGen(hHungClaim.tapCueEvents)).toEqual([
    { state: 'waiting', replaced: false },
    { state: 'cancelled', reason: 'timeout' },
  ])

  // 5a. Suspended timer + onVisibleReturn at 30,000 ms: expires to timeout without advancing toward claim; plain hidden/offline don't cancel
  const ckSusp = new FakeClock(1_800_000_010_000, 10_000)
  const hSusp = await makeV2Harness({ version: 2, clock: ckSusp, launchDone: false })
  let takeSusp = 0
  hSusp.setOnBridge(req =>
    req.op === 'status'
      ? Promise.resolve({ state: 'registering', mode: 'v2' })
      : req.op === 'takeTap'
        ? Promise.resolve(++takeSusp === 1 ? { tap: LITERAL_TAP } : { tap: null })
        : Promise.resolve({ claimed: true }),
  )
  hSusp.ctrl.onPushTapEvent()
  await flushMicrotasks()
  hSusp.pageHidden = true; hSusp.pageVisible = false
  hSusp.ctrl.onVisibilityChange()
  hSusp.online = false
  hSusp.ctrl.onOffline()
  expect(stripGen(hSusp.tapCueEvents), 'plain hide + offline leave wait alive').toEqual([{ state: 'waiting', replaced: false }])
  ckSusp.suspend(PUSH_TAP_TTL_MS) // timer still pending (not delivered yet)
  hSusp.pageHidden = false; hSusp.pageVisible = true; hSusp.online = true
  hSusp.launchDone = true // even if ready now, onVisibleReturn must expire and never advance toward claim
  hSusp.ctrl.onVisibleReturn()
  await flushMicrotasks()
  expect(stripGen(hSusp.tapCueEvents), 'onVisibleReturn expires suspended wait -> timeout').toEqual([
    { state: 'waiting', replaced: false },
    { state: 'cancelled', reason: 'timeout' },
  ])
  expect([hSusp.serverCheckCalls, hSusp.counts.claimTap, hSusp.selectedIds.length]).toEqual([0, 0, 0])

  // 5b. Still-live return twin at 29,999 ms: onVisibleReturn pulls status+takeTap only, NEVER advances toward check/claim/lookup until next state change
  const ckLiveRet = new FakeClock(1_800_000_010_000, 10_000)
  const hLiveRet = await makeV2Harness({ version: 2, clock: ckLiveRet, launchDone: false })
  let takeLiveRet = 0
  let liveRetLookups = 0
  hLiveRet.setResolveTarget(id => { liveRetLookups++; return { kind: 'ready', localId: `local-${id}` } })
  hLiveRet.setOnBridge(req =>
    req.op === 'status'
      ? Promise.resolve({ state: 'registering', mode: 'v2' })
      : req.op === 'takeTap'
        ? Promise.resolve(++takeLiveRet === 1 ? { tap: LITERAL_TAP } : { tap: null })
        : Promise.resolve({ claimed: true }),
  )
  hLiveRet.ctrl.onPushTapEvent()
  await flushMicrotasks()
  hLiveRet.pageHidden = true; hLiveRet.pageVisible = false
  hLiveRet.ctrl.onVisibilityChange()
  hLiveRet.launchDone = true // becomes ready while hidden
  ckLiveRet.suspend(PUSH_TAP_TTL_MS - 1) // 29,999 ms: still live
  hLiveRet.pageHidden = false; hLiveRet.pageVisible = true
  hLiveRet.ctrl.onVisibleReturn()
  await flushMicrotasks()
  expect([hLiveRet.counts.status, hLiveRet.counts.takeTap], 'return ran one normal status and one return takeTap').toEqual([1, 2])
  expect([liveRetLookups, hLiveRet.serverCheckCalls, hLiveRet.counts.claimTap, hLiveRet.selectedIds.length], 'return does not advance a live wait').toEqual([0, 0, 0, 0])
  expect(stripGen(hLiveRet.tapCueEvents), 'live wait remains waiting across return').toEqual([{ state: 'waiting', replaced: false }])
  hLiveRet.ctrl.onTapStateChange()
  await flushMicrotasks()
  expect([hLiveRet.serverCheckCalls, hLiveRet.counts.claimTap, hLiveRet.selectedIds], 'next state change selects once').toEqual([1, 1, ['local-todo-123']])
  expect(stripGen(hLiveRet.tapCueEvents)).toEqual([{ state: 'waiting', replaced: false }, { state: 'clear' }])

  // 6. Invalid clocks during wait (NaN wall, NaN mono, wall rollback, mono rollback) -> plain cancel (null), NOT timeout
  const invalidMutations: Array<[string, (c: FakeClock) => void]> = [
    ['NaN wall', c => { c.wallMs = Number.NaN }],
    ['NaN mono', c => { c.monoMs = Number.NaN }],
    ['wall rollback', c => { c.wallMs -= 1 }],
    ['mono rollback', c => { c.monoMs -= 1 }],
  ]
  for (const [label, mutate] of invalidMutations) {
    const ck = new FakeClock(1_800_000_010_000, 10_000)
    const h = await makeV2Harness({ version: 2, clock: ck, launchDone: false })
    h.setOnBridge(req => (req.op === 'takeTap' ? Promise.resolve({ tap: LITERAL_TAP }) : Promise.resolve({ claimed: true })))
    h.ctrl.onPushTapEvent()
    await flushMicrotasks()
    mutate(ck)
    h.ctrl.onTapStateChange()
    await flushMicrotasks()
    expect(stripGen(h.tapCueEvents), `invalid clock (${label}) -> plain cancel, not timeout`).toEqual([
      { state: 'waiting', replaced: false },
      { state: 'cancelled', reason: null },
    ])
  }

  // 7. During wait: matching vs unrelated deletion, onNavigation, throwing blocker probe & throwing resolver
  const hDelWait = await makeV2Harness({ version: 2, clock: new FakeClock(1_800_000_010_000, 10_000), launchDone: false })
  hDelWait.setOnBridge(req => (req.op === 'takeTap' ? Promise.resolve({ tap: LITERAL_TAP }) : Promise.resolve({ claimed: true })))
  hDelWait.ctrl.onPushTapEvent()
  await flushMicrotasks()
  hDelWait.ctrl.onItemDeleted('other-999')
  expect(stripGen(hDelWait.tapCueEvents), 'unrelated deletion keeps wait alive').toEqual([{ state: 'waiting', replaced: false }])
  hDelWait.ctrl.onItemDeleted('todo-123')
  expect(stripGen(hDelWait.tapCueEvents), 'matching deletion during wait -> unavailable').toEqual([
    { state: 'waiting', replaced: false },
    { state: 'cancelled', reason: 'unavailable' },
  ])

  const hNavWait = await makeV2Harness({ version: 2, clock: new FakeClock(1_800_000_010_000, 10_000), launchDone: false })
  hNavWait.setOnBridge(req => (req.op === 'takeTap' ? Promise.resolve({ tap: LITERAL_TAP }) : Promise.resolve({ claimed: true })))
  hNavWait.ctrl.onPushTapEvent()
  await flushMicrotasks()
  hNavWait.ctrl.onNavigation()
  expect(stripGen(hNavWait.tapCueEvents), 'navigation during wait -> input').toEqual([
    { state: 'waiting', replaced: false },
    { state: 'cancelled', reason: 'input' },
  ])

  const hThrowWait = await makeV2Harness({ version: 2, clock: new FakeClock(1_800_000_010_000, 10_000), launchDone: false })
  hThrowWait.setOnBridge(req => (req.op === 'takeTap' ? Promise.resolve({ tap: LITERAL_TAP }) : Promise.resolve({ claimed: true })))
  hThrowWait.ctrl.onPushTapEvent()
  await flushMicrotasks()
  hThrowWait.setHasBlocker(() => { throw new Error('blocker-wait-boom') })
  hThrowWait.ctrl.onTapStateChange()
  expect(stripGen(hThrowWait.tapCueEvents), 'throwing blocker during wait -> plain cancel').toEqual([
    { state: 'waiting', replaced: false },
    { state: 'cancelled', reason: null },
  ])

  const hResThrowWait = await makeV2Harness({ version: 2, clock: new FakeClock(1_800_000_010_000, 10_000) })
  const resThrowCheck = deferred<boolean>()
  let throwNow = false
  hResThrowWait.setServerCheck(() => resThrowCheck.promise)
  hResThrowWait.setResolveTarget(id => {
    if (throwNow) throw new Error('resolver-wait-boom')
    return { kind: 'ready', localId: `local-${id}` }
  })
  hResThrowWait.setOnBridge(req => (req.op === 'takeTap' ? Promise.resolve({ tap: LITERAL_TAP }) : Promise.resolve({ claimed: true })))
  hResThrowWait.ctrl.onPushTapEvent()
  await flushMicrotasks()
  throwNow = true
  hResThrowWait.ctrl.onTapStateChange()
  expect(stripGen(hResThrowWait.tapCueEvents), 'throwing resolver during wait -> plain cancel').toEqual([
    { state: 'waiting', replaced: false },
    { state: 'cancelled', reason: null },
  ])
})

test('tap cue (point 1): claim failures, post-claim rechecks, uninterrupted selection (true, already selected, false, throw) & scan counts', async () => {
  // 1. Claim failures -> plain cancellation (null)
  for (const [label, claimReply] of [
    ['claimed false', () => Promise.resolve({ claimed: false })],
    ['error denied', () => Promise.resolve({ error: 'denied' })],
    ['malformed', () => Promise.resolve({ nope: 1 })],
    ['rejected', () => Promise.reject(new Error('bridge-reject'))],
  ] as const) {
    const h = await makeV2Harness({ version: 2, clock: new FakeClock(1_800_000_010_000, 10_000) })
    h.setOnBridge(req => (req.op === 'takeTap' ? Promise.resolve({ tap: LITERAL_TAP }) : claimReply()))
    h.ctrl.onPushTapEvent()
    await flushMicrotasks()
    expect(stripGen(h.tapCueEvents), `claim ${label} -> plain cancel`).toEqual([
      { state: 'waiting', replaced: false },
      { state: 'cancelled', reason: null },
    ])
    expect(h.selectedIds).toEqual([])
  }

  // 2. Post-claim final rechecks: lost currentness / missing target -> plain null; cancelled target -> unavailable; blocker -> editor
  const postClaimCases: Array<[string, (h: Awaited<ReturnType<typeof makeV2Harness>>) => void, string | null]> = [
    ['lost serverCurrent', h => { h.serverCurrent = false }, null],
    ['lost serverConfirmed', h => { h.serverConfirmed = false }, null],
    ['lost launchDone', h => { h.launchDone = false }, null],
    ['now missing target', h => { h.setResolveTarget(() => ({ kind: 'missing' })) }, null],
    ['now cancelled target', h => { h.setResolveTarget(() => ({ kind: 'cancel' })) }, 'unavailable'],
    ['now editor open', h => { h.hasBlocker = 'editor' }, 'editor'],
    ['now mindbox_text', h => { h.hasBlocker = 'mindbox_text' }, 'mindbox_text'],
    ['now mindbox_mismatch', h => { h.hasBlocker = 'mindbox_mismatch' }, 'mindbox_mismatch'],
  ]
  for (const [label, mutate, wantReason] of postClaimCases) {
    const h = await makeV2Harness({ version: 2, clock: new FakeClock(1_800_000_010_000, 10_000) })
    const g = deferred<unknown>()
    h.setOnBridge(req => (req.op === 'takeTap' ? Promise.resolve({ tap: LITERAL_TAP }) : g.promise))
    h.ctrl.onPushTapEvent()
    await flushMicrotasks()
    mutate(h)
    g.resolve({ claimed: true })
    await flushMicrotasks()
    expect(stripGen(h.tapCueEvents), `post-claim ${label}`).toEqual([
      { state: 'waiting', replaced: false },
      { state: 'cancelled', reason: wantReason },
    ])
    expect(h.selectedIds).toEqual([])
  }

  const hPostPurpose = await makeV2Harness({ version: 2, clock: new FakeClock(1_800_000_010_000, 10_000) })
  let tapAdmitted = true
  const postPurposes: Array<'tap' | 'background'> = []
  hPostPurpose.setHasBlocker(purpose => {
    postPurposes.push(purpose)
    if (purpose !== 'tap') return 'mindbox_text'
    return tapAdmitted ? null : 'mindbox_text'
  })
  const postClaimGate = deferred<unknown>()
  hPostPurpose.setOnBridge(req => (req.op === 'takeTap' ? Promise.resolve({ tap: LITERAL_TAP }) : postClaimGate.promise))
  hPostPurpose.ctrl.onPushTapEvent()
  await flushMicrotasks()
  expect(hPostPurpose.counts.claimTap).toBe(1)
  tapAdmitted = false
  postClaimGate.resolve({ claimed: true })
  await flushMicrotasks()
  expect(stripGen(hPostPurpose.tapCueEvents), 'losing tap eligibility after claim cancels permanently with zero selections').toEqual([
    { state: 'waiting', replaced: false },
    { state: 'cancelled', reason: 'mindbox_text' },
  ])
  expect(hPostPurpose.selectedIds).toEqual([])
  expect(postPurposes.length).toBeGreaterThan(0)
  expect(postPurposes.every(p => p === 'tap')).toBe(true)

  // 3. Selection outcomes: true -> clear, false -> interrupted, throw -> interrupted;
  //    proves exactly 1 selector entry, deadline timer already detached on entry, and no cue callback before selectTapTarget
  for (const [label, selectFn, wantLast] of [
    ['returns true', (id: string, sel: string[]) => { sel.push(id); return true }, { state: 'clear' }],
    ['returns false', () => false, { state: 'interrupted' }],
    ['throws', () => { throw new Error('select-boom') }, { state: 'interrupted' }],
  ] as const) {
    const h = await makeV2Harness({ version: 2, clock: new FakeClock(1_800_000_010_000, 10_000) })
    let selectEntries = 0
    let timersOnEntry = -1
    let eventsAtSelect = -1
    h.setSelectTarget(localId => {
      selectEntries++
      timersOnEntry = h.clock.activeTimerCount()
      eventsAtSelect = h.tapCueEvents.length
      return selectFn(localId, h.selectedIds)
    })
    h.setOnBridge(req => (req.op === 'takeTap' ? Promise.resolve({ tap: LITERAL_TAP }) : Promise.resolve({ claimed: true })))
    h.ctrl.onPushTapEvent()
    await flushMicrotasks()
    expect(selectEntries, `${label}: exactly one selector entry`).toBe(1)
    expect(timersOnEntry, `${label}: deadline timer already detached on selector entry`).toBe(0)
    expect(eventsAtSelect, `${label}: no cue event between detach and selectTapTarget`).toBe(1)
    expect(stripGen(h.tapCueEvents), `selection ${label}`).toEqual([
      { state: 'waiting', replaced: false },
      wantLast,
    ])
    expect([h.serverCheckCalls, h.counts.claimTap, h.clock.activeTimerCount()]).toEqual([1, 1, 0])
  }

})

test('tap cue (point 1): status paths, disableExplicit, takeTap errors, ingress stop & blocked lifecycle', async () => {
  const startWaiting = async () => {
    const h = await makeV2Harness({ version: 2, clock: new FakeClock(1_800_000_010_000, 10_000), launchDone: false })
    let tapped = false
    h.setOnBridge(req => {
      if (req.op === 'takeTap' && !tapped) { tapped = true; return Promise.resolve({ tap: LITERAL_TAP }) }
      return Promise.resolve({ state: 'ready', mode: 'v2' })
    })
    h.ctrl.onPushTapEvent()
    await flushMicrotasks()
    expect(stripGen(h.tapCueEvents)).toEqual([{ state: 'waiting', replaced: false }])
    return h
  }

  // 1. Observed status 'off' vs 'v1' (both pull() and status()), 'denied' (via runOff), RPC error, V2 failed/registering
  for (const via of ['pull', 'status'] as const) {
    const hOff = await startWaiting()
    hOff.setOnBridge(req => (req.op === 'status' ? Promise.resolve({ state: 'off', mode: null }) : Promise.resolve({ tap: null })))
    await (via === 'pull' ? hOff.ctrl.pull() : hOff.ctrl.status())
    await hOff.waitSettled()
    expect(stripGen(hOff.tapCueEvents), `${via} status off -> alerts_off`).toEqual([
      { state: 'waiting', replaced: false },
      { state: 'cancelled', reason: 'alerts_off' },
    ])

    const hV1 = await startWaiting()
    hV1.setOnBridge(req =>
      req.op === 'status'
        ? Promise.resolve({ state: 'ready', mode: 'v1' })
        : req.op === 'refresh'
          ? Promise.resolve({ error: 'unavailable' })
          : Promise.resolve({ tap: null }),
    )
    await (via === 'pull' ? hV1.ctrl.pull() : hV1.ctrl.status())
    await hV1.waitSettled()
    expect(stripGen(hV1.tapCueEvents), `${via} status mode v1 -> plain cancel`).toEqual([
      { state: 'waiting', replaced: false },
      { state: 'cancelled', reason: null },
    ])

    const hDenied = await startWaiting()
    hDenied.setOnBridge(req =>
      req.op === 'status'
        ? Promise.resolve({ state: 'denied', mode: null })
        : req.op === 'disable'
          ? Promise.resolve({ disabled: true, enrollmentId: null })
          : Promise.resolve({ tap: null }),
    )
    await (via === 'pull' ? hDenied.ctrl.pull() : hDenied.ctrl.status())
    await hDenied.waitSettled()
    expect(stripGen(hDenied.tapCueEvents), `${via} status denied -> plain cancel via stop path`).toEqual([
      { state: 'waiting', replaced: false },
      { state: 'cancelled', reason: null },
    ])

    // Status RPC error, V2 failed, V2 registering leave active wait alone
    for (const reply of [{ error: 'failed' }, { state: 'failed', mode: 'v2' }, { state: 'registering', mode: 'v2' }]) {
      const hKeep = await startWaiting()
      hKeep.setOnBridge(req => (req.op === 'status' ? Promise.resolve(reply) : Promise.resolve({ tap: null })))
      await (via === 'pull' ? hKeep.ctrl.pull() : hKeep.ctrl.status())
      await hKeep.waitSettled()
      expect(stripGen(hKeep.tapCueEvents), `${via} ${JSON.stringify(reply)} keeps wait alive`).toEqual([
        { state: 'waiting', replaced: false },
      ])
    }
  }

  // 2. Local disableExplicit() invalidates before disable resolves (even if disable fails) -> plain cancel
  const hDis = await startWaiting()
  const disGate = deferred<unknown>()
  hDis.setOnBridge(req => (req.op === 'disable' ? disGate.promise : Promise.resolve({ tap: null })))
  const disP = hDis.ctrl.disableExplicit()
  expect(stripGen(hDis.tapCueEvents), 'disableExplicit cancels live wait immediately with plain reason').toEqual([
    { state: 'waiting', replaced: false },
    { state: 'cancelled', reason: null },
  ])
  disGate.resolve({ error: 'failed' })
  await disP
  expect(stripGen(hDis.tapCueEvents)).toEqual([
    { state: 'waiting', replaced: false },
    { state: 'cancelled', reason: null },
  ])
  const hDisIdle = await makeV2Harness({ version: 2, clock: new FakeClock(1_800_000_010_000, 10_000) })
  hDisIdle.setOnBridge(() => Promise.resolve({ disabled: true, enrollmentId: null }))
  await hDisIdle.ctrl.disableExplicit()
  expect(hDisIdle.tapCueEvents, 'disableExplicit with no live wait stays silent').toEqual([])

  // 3. takeTap errors: unavailable/denied/failed cancel existing wait (plain); cancelled/malformed leave it alone
  for (const err of ['unavailable', 'denied', 'failed'] as const) {
    const h = await startWaiting()
    h.setOnBridge(req => (req.op === 'takeTap' ? Promise.resolve({ error: err }) : Promise.resolve({ claimed: true })))
    await h.ctrl.pullTap()
    await flushMicrotasks()
    expect(stripGen(h.tapCueEvents), `takeTap ${err} -> plain cancel`).toEqual([
      { state: 'waiting', replaced: false },
      { state: 'cancelled', reason: null },
    ])
  }
  for (const reply of [{ error: 'cancelled' }, { bogus: true }]) {
    const h = await startWaiting()
    h.setOnBridge(req => (req.op === 'takeTap' ? Promise.resolve(reply) : Promise.resolve({ claimed: true })))
    await h.ctrl.pullTap()
    await flushMicrotasks()
    expect(stripGen(h.tapCueEvents), `takeTap ${JSON.stringify(reply)} leaves wait alive`).toEqual([
      { state: 'waiting', replaced: false },
    ])
  }

  // 4. onIngressStop: owner present -> sync_stopped; owner departed -> clear; no wait -> silent
  const hIng = await startWaiting()
  hIng.ctrl.onIngressStop()
  expect(stripGen(hIng.tapCueEvents)).toEqual([
    { state: 'waiting', replaced: false },
    { state: 'cancelled', reason: 'sync_stopped' },
  ])
  const hIngDep = await startWaiting()
  hIngDep.inSignOutOrDeparture = true
  hIngDep.ctrl.onIngressStop()
  expect(stripGen(hIngDep.tapCueEvents)).toEqual([
    { state: 'waiting', replaced: false },
    { state: 'clear' },
  ])
  const hIngIdle = await makeV2Harness({ version: 2, clock: new FakeClock(1_800_000_010_000, 10_000) })
  hIngIdle.ctrl.onIngressStop()
  expect(hIngIdle.tapCueEvents).toEqual([])

  // 5. Blocked lifecycle (recovery/reload) with same owner -> plain cancel; with auth lost -> clear
  const hRecSame = await startWaiting()
  hRecSame.inBlockedLifecycle = true
  hRecSame.ctrl.onTapStateChange()
  expect(stripGen(hRecSame.tapCueEvents)).toEqual([
    { state: 'waiting', replaced: false },
    { state: 'cancelled', reason: null },
  ])
  const hRecLost = await startWaiting()
  hRecLost.confirmedUid = null
  hRecLost.ctrl.onTapStateChange()
  expect(stripGen(hRecLost.tapCueEvents)).toEqual([
    { state: 'waiting', replaced: false },
    { state: 'clear' },
  ])
})

test('tap cue (point 1): live replacement, late old replies, release after replacement, discarded replacement, departure clears & throwing observer', async () => {
  // 1. Live A replaced by live B -> single update with replaced:true; late A check/claim ignored; release cancels B
  const ck = new FakeClock(1_800_000_010_000, 10_000)
  const h = await makeV2Harness({ version: 2, clock: ck })
  const checkA = deferred<boolean>()
  const checkB = deferred<boolean>()
  let checks = 0
  let takes = 0
  h.setServerCheck(() => (++checks === 1 ? checkA.promise : checkB.promise))
  h.setOnBridge(req => {
    if (req.op === 'takeTap') {
      takes++
      return Promise.resolve({ tap: makeTap(ck, takes === 1 ? ID2 : ID3, takes === 1 ? 'todo-123' : 'todo-456') })
    }
    return Promise.resolve({ claimed: true })
  })
  h.ctrl.onPushTapEvent()
  await flushMicrotasks()
  h.ctrl.onPushTapEvent()
  await flushMicrotasks()
  expect(stripGen(h.tapCueEvents), 'live A replaced by live B in one update').toEqual([
    { state: 'waiting', replaced: false },
    { state: 'waiting', replaced: true },
  ])
  // Late A check fails -> must be ignored
  checkA.resolve(false)
  await flushMicrotasks()
  expect(stripGen(h.tapCueEvents), 'late A failure ignored').toEqual([
    { state: 'waiting', replaced: false },
    { state: 'waiting', replaced: true },
  ])
  // Release (trusted touchend/pointerup -> onUserInput) cancels B
  h.ctrl.onUserInput()
  checkB.resolve(true)
  await flushMicrotasks()
  expect(stripGen(h.tapCueEvents), 'release after replacement cancels B with input').toEqual([
    { state: 'waiting', replaced: false },
    { state: 'waiting', replaced: true },
    { state: 'cancelled', reason: 'input' },
  ])
  expect([h.counts.claimTap, h.selectedIds.length]).toEqual([0, 0])

  // 3. After A is already cancelled, new live B has replaced: false
  const ckSeq = new FakeClock(1_800_000_010_000, 10_000)
  const hSeq = await makeV2Harness({ version: 2, clock: ckSeq, launchDone: false })
  let sTakes = 0
  hSeq.setOnBridge(req => (req.op === 'takeTap' ? Promise.resolve({ tap: makeTap(ckSeq, ++sTakes === 1 ? ID2 : ID3) }) : Promise.resolve({ claimed: true })))
  hSeq.ctrl.onPushTapEvent()
  await flushMicrotasks()
  hSeq.ctrl.onUserInput()
  hSeq.ctrl.onPushTapEvent()
  await flushMicrotasks()
  expect(stripGen(hSeq.tapCueEvents), 'new tap after already-cancelled A is not a live replacement').toEqual([
    { state: 'waiting', replaced: false },
    { state: 'cancelled', reason: 'input' },
    { state: 'waiting', replaced: false },
  ])

  // 4. Departure clears BOTH live wait AND already-displayed cancellation; silent when idle
  const departureActions: Array<[string, (h: Awaited<ReturnType<typeof makeV2Harness>>) => void]> = [
    ['onSignOut', h => h.ctrl.onSignOut()],
    ['onAccountDeparture', h => h.ctrl.onAccountDeparture()],
    ['onPageDeparture', h => h.ctrl.onPageDeparture()],
    ['onFirstAuthResolved wrong uid', h => h.ctrl.onFirstAuthResolved('someone-else')],
    ['invalidateWork', h => h.ctrl.invalidateWork()],
  ]
  for (const [label, act] of departureActions) {
    const hIdle = await makeV2Harness({ version: 2, clock: new FakeClock(1_800_000_010_000, 10_000) })
    act(hIdle)
    expect(hIdle.tapCueEvents, `${label} while idle stays silent`).toEqual([])

    const hWait = await makeV2Harness({ version: 2, clock: new FakeClock(1_800_000_010_000, 10_000), launchDone: false })
    hWait.setOnBridge(req => (req.op === 'takeTap' ? Promise.resolve({ tap: LITERAL_TAP }) : Promise.resolve({ disabled: true, enrollmentId: null })))
    hWait.ctrl.onPushTapEvent()
    await flushMicrotasks()
    act(hWait)
    expect(stripGen(hWait.tapCueEvents), `${label} clears live wait`).toEqual([
      { state: 'waiting', replaced: false },
      { state: 'clear' },
    ])

    const hDone = await makeV2Harness({ version: 2, clock: new FakeClock(1_800_000_010_000, 10_000) })
    hDone.hasBlocker = 'dialog'
    hDone.setOnBridge(req => (req.op === 'takeTap' ? Promise.resolve({ tap: LITERAL_TAP }) : Promise.resolve({ disabled: true, enrollmentId: null })))
    hDone.ctrl.onPushTapEvent()
    await flushMicrotasks()
    act(hDone)
    expect(stripGen(hDone.tapCueEvents), `${label} clears already-displayed cancellation`).toEqual([
      { state: 'cancelled', reason: 'dialog' },
      { state: 'clear' },
    ])
  }

  // 5. Throwing observer leaves outcome, counts, selection, and timers unchanged
  const hThrow = await makeV2Harness({ version: 2, clock: new FakeClock(1_800_000_010_000, 10_000) })
  hThrow.setOnTapCue(() => { throw new Error('observer-boom') })
  hThrow.setOnBridge(req => (req.op === 'takeTap' ? Promise.resolve({ tap: LITERAL_TAP }) : Promise.resolve({ claimed: true })))
  hThrow.ctrl.onPushTapEvent()
  await flushMicrotasks()
  expect([hThrow.serverCheckCalls, hThrow.counts.claimTap, hThrow.selectedIds, hThrow.clock.activeTimerCount()]).toEqual([
    1,
    1,
    ['local-todo-123'],
    0,
  ])
  expect(stripGen(hThrow.tapCueEvents)).toEqual([
    { state: 'waiting', replaced: false },
    { state: 'clear' },
  ])
})

test('tap cue (round 57 blocking 1): empty or malformed pull during transient blocked lifecycle preserves live wait A, while valid B retires A', async () => {
  // 1. Empty {tap:null} and malformed pull during transient inBlockedLifecycle must preserve A
  for (const [label, secondReply] of [
    ['null reply', { tap: null }],
    ['malformed reply', { tap: { bad: 1 } }],
  ] as const) {
    const ck = new FakeClock(1_800_000_010_000, 10_000)
    const h = await makeV2Harness({ version: 2, clock: ck })
    const checkA = deferred<boolean>()
    const pull2 = deferred<unknown>()
    let takes = 0
    h.setServerCheck(() => checkA.promise)
    h.setOnBridge(req => {
      if (req.op === 'takeTap') return ++takes === 1 ? Promise.resolve({ tap: makeTap(ck, ID2, 'todo-123') }) : pull2.promise
      return Promise.resolve({ claimed: true })
    })
    h.ctrl.onPushTapEvent()
    await flushMicrotasks()
    expect(stripGen(h.tapCueEvents)).toEqual([{ state: 'waiting', replaced: false }])

    // Start second takeTap, flip inBlockedLifecycle true before it settles, then clear flag before A's check resolves
    void h.ctrl.pullTap()
    h.inBlockedLifecycle = true
    pull2.resolve(secondReply)
    await flushMicrotasks()
    h.inBlockedLifecycle = false
    checkA.resolve(true)
    await flushMicrotasks()

    expect([h.counts.claimTap, h.selectedIds], `${label}: A still claims and selects`).toEqual([1, ['local-todo-123']])
    expect(stripGen(h.tapCueEvents), `${label}: no spurious cancel on transient blocked empty/malformed pull`).toEqual([
      { state: 'waiting', replaced: false },
      { state: 'clear' },
    ])
  }

  // 2. Valid nonempty B during transient inBlockedLifecycle retires A and reports only B's plain cancellation
  const ckB = new FakeClock(1_800_000_010_000, 10_000)
  const hB = await makeV2Harness({ version: 2, clock: ckB })
  const checkAB = deferred<boolean>()
  const pullB = deferred<unknown>()
  let takesB = 0
  hB.setServerCheck(() => checkAB.promise)
  hB.setOnBridge(req => {
    if (req.op === 'takeTap') return ++takesB === 1 ? Promise.resolve({ tap: makeTap(ckB, ID2, 'todo-123') }) : pullB.promise
    return Promise.resolve({ claimed: true })
  })
  hB.ctrl.onPushTapEvent()
  await flushMicrotasks()
  void hB.ctrl.pullTap()
  hB.inBlockedLifecycle = true
  pullB.resolve({ tap: makeTap(ckB, ID3, 'todo-456') })
  await flushMicrotasks()
  hB.inBlockedLifecycle = false
  checkAB.resolve(true)
  await flushMicrotasks()
  expect([hB.counts.claimTap, hB.selectedIds]).toEqual([0, []])
  expect(stripGen(hB.tapCueEvents), 'valid B during blocked lifecycle reports only B plain cancellation').toEqual([
    { state: 'waiting', replaced: false },
    { state: 'cancelled', reason: null },
  ])

  // 3. Control: actual recovery cancellation via onTapStateChange ends A directly even without a coincident pull
  const ckCtrl = new FakeClock(1_800_000_010_000, 10_000)
  const hCtrl = await makeV2Harness({ version: 2, clock: ckCtrl })
  const checkCtrl = deferred<boolean>()
  hCtrl.setServerCheck(() => checkCtrl.promise)
  hCtrl.setOnBridge(req => (req.op === 'takeTap' ? Promise.resolve({ tap: makeTap(ckCtrl, ID2, 'todo-123') }) : Promise.resolve({ claimed: true })))
  hCtrl.ctrl.onPushTapEvent()
  await flushMicrotasks()
  hCtrl.inBlockedLifecycle = true
  hCtrl.ctrl.onTapStateChange()
  hCtrl.inBlockedLifecycle = false
  checkCtrl.resolve(true)
  await flushMicrotasks()
  expect([hCtrl.counts.claimTap, hCtrl.selectedIds]).toEqual([0, []])
  expect(stripGen(hCtrl.tapCueEvents)).toEqual([
    { state: 'waiting', replaced: false },
    { state: 'cancelled', reason: null },
  ])
})

test('tap cue (round 57 blocking 2): failed or throwing selection after invalidateWork or changed document stays cleared, never interrupted', async () => {
  // 1. Selector calls invalidateWork() and returns false -> waiting then clear (never interrupted)
  const hInv = await makeV2Harness({ version: 2, clock: new FakeClock(1_800_000_010_000, 10_000) })
  hInv.setSelectTarget(() => {
    hInv.ctrl.invalidateWork()
    return false
  })
  hInv.setOnBridge(req => (req.op === 'takeTap' ? Promise.resolve({ tap: LITERAL_TAP }) : Promise.resolve({ claimed: true })))
  hInv.ctrl.onPushTapEvent()
  await flushMicrotasks()
  expect(stripGen(hInv.tapCueEvents), 'invalidateWork inside selector returning false stays cleared').toEqual([
    { state: 'waiting', replaced: false },
    { state: 'clear' },
  ])

  // 2. Selector changes document binding and throws -> waiting then clear (never interrupted)
  const hDoc = await makeV2Harness({ version: 2, clock: new FakeClock(1_800_000_010_000, 10_000) })
  hDoc.setSelectTarget(() => {
    hDoc.docObj = { tag: 'doc-2' }
    throw new Error('navigated-away')
  })
  hDoc.setOnBridge(req => (req.op === 'takeTap' ? Promise.resolve({ tap: LITERAL_TAP }) : Promise.resolve({ claimed: true })))
  hDoc.ctrl.onPushTapEvent()
  await flushMicrotasks()
  expect(stripGen(hDoc.tapCueEvents), 'changed document inside throwing selector clears instead of interrupted').toEqual([
    { state: 'waiting', replaced: false },
    { state: 'clear' },
  ])
})

test('tap cue (round 57 blocking 3): cancelSeq captured before initial blocker probe, and replacement bit requires still-live unexpired A', async () => {
  // 1. First blocker probe calls onNavigation() once and returns false -> direct plain cancel, 0 checks/claims/selections
  const hNavProbe = await makeV2Harness({ version: 2, clock: new FakeClock(1_800_000_010_000, 10_000) })
  let probed = false
  hNavProbe.setHasBlocker(() => {
    if (!probed) {
      probed = true
      hNavProbe.ctrl.onNavigation()
    }
    return false
  })
  hNavProbe.setOnBridge(req => (req.op === 'takeTap' ? Promise.resolve({ tap: LITERAL_TAP }) : Promise.resolve({ claimed: true })))
  hNavProbe.ctrl.onPushTapEvent()
  await flushMicrotasks()
  expect([hNavProbe.serverCheckCalls, hNavProbe.counts.claimTap, hNavProbe.selectedIds]).toEqual([0, 0, []])
  expect(stripGen(hNavProbe.tapCueEvents), 'navigation during first blocker probe discards tap directly').toEqual([
    { state: 'cancelled', reason: null },
  ])

  // 2. Replacement bit with A's claim held and timer suspended: 29,999 ms -> replaced:true; 30,000 ms -> replaced:false;
  //    late positive claim for A is ignored and only B selects (no timeout flash for expired A over B)
  for (const [elapsedMs, wantReplaced] of [
    [PUSH_TAP_TTL_MS - 1, true],
    [PUSH_TAP_TTL_MS, false],
  ] as const) {
    const ck = new FakeClock(1_800_000_010_000, 10_000)
    const h = await makeV2Harness({ version: 2, clock: ck })
    const claimA = deferred<unknown>()
    const claimB = deferred<unknown>()
    let takes = 0
    let claims = 0
    h.setOnBridge(req => {
      if (req.op === 'takeTap') {
        takes++
        return Promise.resolve({ tap: makeTap(ck, takes === 1 ? ID2 : ID3, takes === 1 ? 'todo-123' : 'todo-456') })
      }
      claims++
      return claims === 1 ? claimA.promise : claimB.promise
    })
    h.ctrl.onPushTapEvent()
    await flushMicrotasks()
    expect(h.counts.claimTap).toBe(1)

    // Suspend clock (no timer delivery, no visibility callback) to elapsedMs, then deliver fresh B via tap wake
    ck.suspend(elapsedMs)
    h.ctrl.onPushTapEvent()
    await flushMicrotasks()
    expect(stripGen(h.tapCueEvents), `elapsed=${elapsedMs}ms -> replaced:${wantReplaced} without flashing expired A`).toEqual([
      { state: 'waiting', replaced: false },
      { state: 'waiting', replaced: wantReplaced },
    ])

    // Release A's late positive claim first, then B's claim -> only B selects
    claimA.resolve({ claimed: true })
    await flushMicrotasks()
    expect(h.selectedIds, `elapsed=${elapsedMs}ms: late A claim ignored`).toEqual([])
    claimB.resolve({ claimed: true })
    await flushMicrotasks()
    expect(h.selectedIds, `elapsed=${elapsedMs}ms: only B selects`).toEqual(['local-todo-456'])
    expect(stripGen(h.tapCueEvents)).toEqual([
      { state: 'waiting', replaced: false },
      { state: 'waiting', replaced: wantReplaced },
      { state: 'clear' },
    ])
  }
})
