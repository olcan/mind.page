// Stage-1 native iOS push notifications: /_push command parsing, strict mindPagePushV1 bridge
// calls/reply checks, canonical v1-sealed nativePushV1 codec, serialized profile publication &
// refresh, stop/reconciliation, and sign-out/departure hooks.

import { decryptV1Text, encryptV1Text } from './crypto.js'
// @ts-ignore plain esm shared with the node server (see src/tag_rename.ts)
import { isSharedOrigin } from './host.js'
import { decodeKdfMetadata } from './kdf_profile.js'
import type { KdfSessionKeys } from './kdf_session.js'
import { encryptV1WithSession } from './kdf_writer.js'
import { isAllowedNativeSignInUrl, isPromiseLike } from './signin_trial.js'

export const NATIVE_PUSH_HANDLER = 'mindPagePushV1'
export const NATIVE_PUSH_EVENT = 'mindpagepushchange'
export const NATIVE_PUSH_FIELD = 'nativePushV1'
export const PUSH_RECORD_VERSION = 1
export const PUSH_RECORD_PURPOSE = 'mindpage.nativePush'
export const PUSH_RECORD_TOPIC = 'com.mind.page'
export const PUSH_RECORD_ENVIRONMENT = 'production'
export const PUSH_FUTURE_SKEW_MS = 300_000
export const PUSH_MAX_PLAINTEXT_BYTES = 3_072
export const PUSH_MAX_CIPHERTEXT_CHARS = 4_146
export const NATIVE_PUSH_STATES = ['off', 'registering', 'ready', 'denied', 'failed'] as const
export const NATIVE_PUSH_ERRORS = ['denied', 'busy', 'cancelled', 'unavailable', 'failed'] as const

export type NativePushState = (typeof NATIVE_PUSH_STATES)[number]
export type NativePushErrorWord = (typeof NATIVE_PUSH_ERRORS)[number]
export type NativePushOp = 'status' | 'enable' | 'refresh' | 'disable'
export type PushCommand = 'on' | 'off' | 'status' | 'invalid'
export type PushAccountMatch = 'matched' | 'different' | 'absent' | 'Entry present, match unverified' | 'unverified'
export type NativePushRequest = { readonly op: NativePushOp; readonly uid: string }
export type NativePushHandler = { postMessage: (message: NativePushRequest) => unknown }
export type NativePushTuple = { readonly enrollmentId: string; readonly token: string; readonly registeredAtMs: number }
export type PushRecord = {
  readonly v: 1; readonly purpose: 'mindpage.nativePush'; readonly uid: string; readonly topic: 'com.mind.page'
  readonly environment: 'production'; readonly enrollmentId: string; readonly registeredAtMs: number; readonly token: string
}
export type NativePushStatusReply = { readonly ok: true; readonly state: NativePushState } | { readonly ok: false; readonly error: NativePushErrorWord | 'malformed' }
export type NativePushTupleReply = { readonly ok: true; readonly tuple: NativePushTuple } | { readonly ok: false; readonly error: NativePushErrorWord | 'malformed' }
export type NativePushDisableReply = { readonly ok: true; readonly disabled: true; readonly enrollmentId: string | null } | { readonly ok: false; readonly error: NativePushErrorWord | 'malformed' }

export const PUSH_MESSAGES = Object.freeze({
  invalidSyntax: 'Use /_push on, /_push off or /_push status.',
  requiresApp: 'Push requires your signed-in notebook in the Mind.Page app.',
  useCreateInMindbox: 'Use Create in the MindBox to run /_push on.',
  busy: 'Busy. Try again.',
  runOffFirst: 'Run /_push off before enrolling again.',
  setupCancelled: 'Push setup cancelled.',
  enrollmentUnconfirmed: 'Enrollment unconfirmed. Check /_push status online.',
  allowAlertsInSettings: 'Allow alerts in iOS Settings, then run /_push on.',
  enrolled: 'Enrollment saved. Mac delivery unverified.',
  stopFailed: 'Could not confirm alerts are off on this phone. Retry /_push off.',
  offSaved: 'Stop saved on this phone. Alerts may still arrive. Check /_push status online after both windows finish.',
})

export function formatPushStatus(state: NativePushState | 'unknown', match: PushAccountMatch, suffix?: 'allow-settings' | 'stop-failed'): string {
  const base = `Phone: ${state}. Account: ${match}. Mac delivery: unknown. Desktop settings are separate.`
  return suffix === 'stop-failed' ? `${base} ${PUSH_MESSAGES.stopFailed}` : suffix === 'allow-settings' ? `${base} ${PUSH_MESSAGES.allowAlertsInSettings}` : base
}

const PUSH_CMD_RE = /^\/_push(?:\s|$)/
const PUSH_UID_RE = /^[A-Za-z0-9_-]{1,128}$/
const PUSH_UUIDV4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const PUSH_TOKEN_RE = /^(?:[0-9a-f]{2}){1,1024}$/
const V1_IV_HEX_RE = /^[0-9a-f]{24}$/
const STRICT_B64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/
const STATE_SET = new Set<string>(NATIVE_PUSH_STATES)
const ERROR_SET = new Set<string>(NATIVE_PUSH_ERRORS)
const MALFORMED: { readonly ok: false; readonly error: 'malformed' } = Object.freeze({ ok: false, error: 'malformed' })
const UTF8_ENCODER = new TextEncoder()
const hasOwn = (obj: object, key: string) => Object.prototype.hasOwnProperty.call(obj, key)
const readRawField = (data: Record<string, unknown>) => (hasOwn(data, NATIVE_PUSH_FIELD) ? data[NATIVE_PUSH_FIELD] : undefined)

export function parsePushCommand(text: string): PushCommand | null {
  if (typeof text !== 'string') return null
  const trimmed = text.trim()
  if (!PUSH_CMD_RE.test(trimmed)) return null
  const arg = trimmed.slice('/_push'.length).trim()
  return arg === '' || arg === 'status' ? 'status' : arg === 'on' || arg === 'off' ? arg : 'invalid'
}

export const isTrustedPushOnSubmission = (mindbox: boolean, e: unknown, returnAlerts: boolean): boolean =>
  !!mindbox && !returnAlerts && (e as { isTrusted?: unknown } | null | undefined)?.isTrusted === true

export function getNativePushHandler(env: {
  href: string; isTopLevel: boolean; documentAttached?: boolean; fixed?: boolean; sharedOrigin?: boolean; handler: unknown
}): NativePushHandler | null {
  if (!env.isTopLevel || env.documentAttached === false || env.fixed || env.sharedOrigin || !isAllowedNativeSignInUrl(env.href)) return null
  if (!env.handler || (typeof env.handler !== 'object' && typeof env.handler !== 'function')) return null
  return typeof (env.handler as { postMessage?: unknown }).postMessage === 'function' ? (env.handler as NativePushHandler) : null
}

export function readNativePushHandler(win: typeof window | undefined, fixed = false): NativePushHandler | null {
  if (!win) return null
  try {
    const handler = (win as unknown as { webkit?: { messageHandlers?: Record<string, unknown> } }).webkit?.messageHandlers?.[NATIVE_PUSH_HANDLER]
    return getNativePushHandler({
      href: win.location.href, isTopLevel: win.self === win.top, documentAttached: win.document?.defaultView === win,
      fixed, sharedOrigin: isSharedOrigin(win.location.hostname), handler,
    })
  } catch { return null }
}

export const isValidPushUid = (uid: unknown): uid is string => typeof uid === 'string' && PUSH_UID_RE.test(uid)
export const isValidEnrollmentId = (id: unknown): id is string => typeof id === 'string' && PUSH_UUIDV4_RE.test(id)
export const isValidPushToken = (token: unknown): token is string => typeof token === 'string' && PUSH_TOKEN_RE.test(token)
export const isValidRegisteredAtMs = (ms: unknown, nowMs: number): ms is number =>
  typeof ms === 'number' && Number.isSafeInteger(ms) && ms > 0 && Number.isFinite(nowMs) && ms <= nowMs + PUSH_FUTURE_SKEW_MS

function readPlainOwnData(value: unknown, expectedCount: number): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const proto = Object.getPrototypeOf(value)
  if (proto !== Object.prototype && proto !== null) return null
  const keys = Object.keys(value)
  if (Reflect.ownKeys(value).length !== expectedCount || keys.length !== expectedCount) return null
  const out: Record<string, unknown> = Object.create(null)
  for (const k of keys) { const d = Object.getOwnPropertyDescriptor(value, k); if (!d || !('value' in d)) return null; out[k] = d.value }
  return out
}

export function parseNativePushReply(op: 'status', reply: unknown, nowMs: number): NativePushStatusReply
export function parseNativePushReply(op: 'enable' | 'refresh', reply: unknown, nowMs: number): NativePushTupleReply
export function parseNativePushReply(op: 'disable', reply: unknown, nowMs: number): NativePushDisableReply
export function parseNativePushReply(op: NativePushOp, reply: unknown, nowMs: number): NativePushStatusReply | NativePushTupleReply | NativePushDisableReply {
  const one = readPlainOwnData(reply, 1)
  if (one && typeof one.error === 'string' && ERROR_SET.has(one.error)) return Object.freeze({ ok: false as const, error: one.error as NativePushErrorWord })
  if (op === 'status') {
    return one && typeof one.state === 'string' && STATE_SET.has(one.state) ? Object.freeze({ ok: true as const, state: one.state as NativePushState }) : MALFORMED
  }
  if (op === 'enable' || op === 'refresh') {
    const rec = readPlainOwnData(reply, 3)
    return rec && isValidEnrollmentId(rec.enrollmentId) && isValidPushToken(rec.token) && isValidRegisteredAtMs(rec.registeredAtMs, nowMs)
      ? Object.freeze({ ok: true as const, tuple: Object.freeze({ enrollmentId: rec.enrollmentId, token: rec.token, registeredAtMs: rec.registeredAtMs }) })
      : MALFORMED
  }
  const rec = readPlainOwnData(reply, 2)
  return rec && rec.disabled === true && (rec.enrollmentId === null || isValidEnrollmentId(rec.enrollmentId))
    ? Object.freeze({ ok: true as const, disabled: true as const, enrollmentId: rec.enrollmentId as string | null })
    : MALFORMED
}

const canonicalRecord = (uid: string, enrollmentId: string, registeredAtMs: number, token: string): PushRecord =>
  Object.freeze({ v: PUSH_RECORD_VERSION, purpose: PUSH_RECORD_PURPOSE, uid, topic: PUSH_RECORD_TOPIC, environment: PUSH_RECORD_ENVIRONMENT, enrollmentId, registeredAtMs, token })

export function serializePushRecord(input: { readonly uid: string; readonly enrollmentId: string; readonly registeredAtMs: number; readonly token: string }, nowMs: number): string {
  if (!isValidPushUid(input.uid) || !isValidEnrollmentId(input.enrollmentId) || !isValidRegisteredAtMs(input.registeredAtMs, nowMs) || !isValidPushToken(input.token)) throw new Error('invalid native push record')
  const json = JSON.stringify(canonicalRecord(input.uid, input.enrollmentId, input.registeredAtMs, input.token))
  if (UTF8_ENCODER.encode(json).length > PUSH_MAX_PLAINTEXT_BYTES) throw new Error('push record too large')
  return json
}

export function parsePushRecord(rawJson: string, expectedUid: string, nowMs: number): PushRecord | null {
  if (typeof rawJson !== 'string' || !isValidPushUid(expectedUid) || UTF8_ENCODER.encode(rawJson).length > PUSH_MAX_PLAINTEXT_BYTES) return null
  let parsed: unknown
  try { parsed = JSON.parse(rawJson) } catch { return null }
  const rec = readPlainOwnData(parsed, 8)
  if (
    !rec || rec.v !== PUSH_RECORD_VERSION || rec.purpose !== PUSH_RECORD_PURPOSE || rec.uid !== expectedUid ||
    rec.topic !== PUSH_RECORD_TOPIC || rec.environment !== PUSH_RECORD_ENVIRONMENT ||
    !isValidEnrollmentId(rec.enrollmentId) || !isValidRegisteredAtMs(rec.registeredAtMs, nowMs) || !isValidPushToken(rec.token)
  ) return null
  const out = canonicalRecord(rec.uid, rec.enrollmentId, rec.registeredAtMs, rec.token)
  return rawJson === JSON.stringify(out) ? out : null
}

export function validatePushCipherFrame(cipher: unknown): { readonly payloadBytes: number } | null {
  if (typeof cipher !== 'string' || cipher.length < 50 || cipher.length > PUSH_MAX_CIPHERTEXT_CHARS) return null
  if (!cipher.startsWith('1!') || !V1_IV_HEX_RE.test(cipher.slice(2, 26))) return null
  const b64 = cipher.slice(26)
  if (!b64 || !STRICT_B64_RE.test(b64)) return null
  let binary: string
  try { binary = atob(b64) } catch { return null }
  if (btoa(binary) !== b64 || binary.length < 16 || binary.length > PUSH_MAX_PLAINTEXT_BYTES + 16) return null
  return { payloadBytes: binary.length }
}

export async function sealPushRecord(input: { readonly uid: string; readonly enrollmentId: string; readonly registeredAtMs: number; readonly token: string }, key: CryptoKey, nowMs: number): Promise<string> {
  const cipher = await encryptV1Text(serializePushRecord(input, nowMs), key)
  if (!validatePushCipherFrame(cipher)) throw new Error('sealed push cipher frame invalid')
  return cipher
}

export async function openPushRecord(cipher: unknown, expectedUid: string, key: CryptoKey, nowMs: number): Promise<PushRecord | null> {
  const frame = validatePushCipherFrame(cipher)
  if (!frame) return null
  let plaintext: string
  try { plaintext = await decryptV1Text(cipher as string, key) } catch { return null }
  return UTF8_ENCODER.encode(plaintext).length + 16 === frame.payloadBytes ? parsePushRecord(plaintext, expectedUid, nowMs) : null
}

export type PushProfileSnapshot = { readonly exists: boolean; readonly data: Record<string, unknown> | undefined; readonly fromCache: boolean; readonly hasPendingWrites: boolean }
export type PushProfileTx = { get: () => Promise<{ readonly exists: boolean; readonly data: Record<string, unknown> | undefined }>; update: (patch: { nativePushV1: unknown }) => void }
export type PushProfileStore = { readServer: (uid: string) => Promise<PushProfileSnapshot>; runTransaction: <T>(uid: string, body: (tx: PushProfileTx) => Promise<T>) => Promise<T>; deleteSentinel: () => unknown }
export type PushControllerDeps = {
  ownerUid: string; now: () => number; document: () => object | null; handler: () => NativePushHandler | null
  auth: () => { readonly currentUser?: { readonly uid?: string } | null } | null
  authStateReceived: () => boolean; confirmedUid: () => string | null; actingUid: () => string | null
  signedIn: () => boolean; isWritablePersonal: () => boolean; pageReady: () => boolean
  inBlockedLifecycle: () => boolean; inSignOutOrDeparture: () => boolean
  kdfEnabled: () => boolean; kdfGeneration: () => number; kdfCurrent: () => KdfSessionKeys | null
  profileStore: PushProfileStore
}

type Binding = { readonly g: number; readonly doc: object; readonly handler: NativePushHandler; readonly auth: { readonly currentUser?: { readonly uid?: string } | null }; readonly user: { readonly uid?: string } }
type AuthLease = { readonly B: Binding; readonly kdfGen: number; readonly keys: KdfSessionKeys }
type BaselineField = { readonly kind: 'absent'; readonly raw: undefined } | { readonly kind: 'valid'; readonly raw: string; readonly record: PushRecord } | { readonly kind: 'invalid' }
type PendingStop = { readonly B: Binding; readonly awaiting: boolean; readonly id: string | null }
const ABORT_INVALIDATED = Symbol('invalidated')
const ABORT_CONFLICT = Symbol('conflict')

export function createNativePushController(deps: PushControllerDeps) {
  let workEpoch = 0, departed = false, busy = false, wantPull = false, stopFailedSticky = false
  let stop: PendingStop | null = null, seenReadyKeys = new WeakSet<KdfSessionKeys>(), lastPageReady = false
  let signOutStopInFlight = false, signOutStopConfirmed = false
  const isDeparted = (): boolean => { try { return departed || deps.inSignOutOrDeparture() } catch { return true } }
  const safeHandler = (): NativePushHandler | null => { try { return deps.handler() } catch { return null } }
  const isBasicOwnerContext = (): boolean => {
    try {
      if (isDeparted() || !deps.document() || !deps.handler()) return false
      const auth = deps.auth()
      return !!auth && deps.authStateReceived() && deps.confirmedUid() === deps.ownerUid &&
        auth.currentUser?.uid === deps.ownerUid && deps.actingUid() === deps.ownerUid && deps.signedIn() && deps.isWritablePersonal()
    } catch { return false }
  }
  const captureBinding = (): Binding | null => {
    try {
      if (!isBasicOwnerContext()) return null
      const doc = deps.document(), handler = deps.handler(), auth = deps.auth(), user = auth?.currentUser ?? null
      return doc && handler && auth && user && user.uid === deps.ownerUid ? { g: workEpoch, doc, handler, auth, user } : null
    } catch { return null }
  }
  const live = (B: Binding): boolean => {
    try {
      return workEpoch === B.g && isBasicOwnerContext() && deps.document() === B.doc && deps.handler() === B.handler &&
        deps.auth() === B.auth && B.auth.currentUser === B.user && B.user.uid === deps.ownerUid
    } catch { return false }
  }
  const captureAuthorized = (existingB?: Binding): AuthLease | null => {
    try {
      const B = existingB ? (live(existingB) ? existingB : null) : captureBinding()
      if (!B || !deps.pageReady() || deps.inBlockedLifecycle() || !deps.kdfEnabled()) return null
      const keys = deps.kdfCurrent()
      return keys && keys.uid === deps.ownerUid ? { B, kdfGen: deps.kdfGeneration(), keys } : null
    } catch { return null }
  }
  const isStillAuthorized = (lease: AuthLease): boolean => {
    try {
      return live(lease.B) && !deps.inBlockedLifecycle() && deps.pageReady() && deps.kdfEnabled() &&
        deps.kdfGeneration() === lease.kdfGen && deps.kdfCurrent() === lease.keys && lease.keys.uid === deps.ownerUid
    } catch { return false }
  }
  const fmtStatus = (state: NativePushState | 'unknown', match: PushAccountMatch, suffix?: 'allow-settings' | 'stop-failed'): string =>
    formatPushStatus(state, match, suffix ?? (stopFailedSticky && (state === 'off' || state === 'unknown') ? 'stop-failed' : undefined))
  const invalidateWork = () => { workEpoch++; wantPull = false; stop = null; seenReadyKeys = new WeakSet() }
  async function callBridge(op: 'status', handler: NativePushHandler): Promise<NativePushStatusReply>
  async function callBridge(op: 'enable' | 'refresh', handler: NativePushHandler): Promise<NativePushTupleReply>
  async function callBridge(op: 'disable', handler: NativePushHandler): Promise<NativePushDisableReply>
  async function callBridge(op: NativePushOp, handler: NativePushHandler): Promise<NativePushStatusReply | NativePushTupleReply | NativePushDisableReply> {
    try {
      const rawPromise = handler.postMessage({ op, uid: deps.ownerUid })
      if (!isPromiseLike(rawPromise)) return MALFORMED
      const rawReply = await rawPromise, nowMs = deps.now()
      return op === 'status' ? parseNativePushReply('status', rawReply, nowMs)
        : op === 'disable' ? parseNativePushReply('disable', rawReply, nowMs) : parseNativePushReply(op, rawReply, nowMs)
    } catch { return MALFORMED }
  }
  const isValidProfile = (data: Record<string, unknown> | undefined, expectedSalt: string | null): boolean => {
    if (!data || typeof data !== 'object' || (hasOwn(data, 'blocked') && Boolean(data.blocked))) return false
    try { const st = decodeKdfMetadata(data.kdf); return st.kind === 'valid' && (expectedSalt === null || st.profile.salt === expectedSalt) } catch { return false }
  }
  function runAuthorizedTx<T>(lease: AuthLease, fn: (tx: PushProfileTx, data: Record<string, unknown>) => Promise<T>): Promise<T> {
    return deps.profileStore.runTransaction(deps.ownerUid, async tx => {
      if (!isStillAuthorized(lease)) throw ABORT_INVALIDATED
      const snap = await tx.get()
      if (!isStillAuthorized(lease)) throw ABORT_INVALIDATED
      if (!snap.exists || !isValidProfile(snap.data, lease.keys.salt)) throw ABORT_CONFLICT
      return fn(tx, snap.data!)
    })
  }
  async function readBaselineField(lease: AuthLease): Promise<BaselineField | null> {
    let snap: PushProfileSnapshot
    try { snap = await deps.profileStore.readServer(deps.ownerUid) } catch { return null }
    if (!isStillAuthorized(lease) || !snap.exists || snap.fromCache || snap.hasPendingWrites || !isValidProfile(snap.data, lease.keys.salt)) return null
    const raw = readRawField(snap.data!)
    if (raw === undefined) return { kind: 'absent', raw: undefined }
    if (typeof raw !== 'string') return { kind: 'invalid' }
    const record = await openPushRecord(raw, deps.ownerUid, lease.keys.key, deps.now())
    return !isStillAuthorized(lease) ? null : record ? { kind: 'valid', raw, record } : { kind: 'invalid' }
  }
  async function sealWithLease(lease: AuthLease, tuple: NativePushTuple) {
    const json = serializePushRecord({ uid: deps.ownerUid, ...tuple }, deps.now())
    const res = await encryptV1WithSession({ acquire: async () => ({ kind: 'ready', keys: lease.keys }), current: () => deps.kdfCurrent(), encrypt: k => encryptV1Text(json, k.key) })
    if (!validatePushCipherFrame(res.value)) throw new Error('sealed push cipher frame invalid')
    return res
  }
  async function commitSlotWrite(lease: AuthLease, baselineRaw: string | undefined, tuple: NativePushTuple): Promise<boolean> {
    let sealed: { value: string; fence: () => undefined }
    try { sealed = await sealWithLease(lease, tuple) } catch { return false }
    if (!isStillAuthorized(lease)) return false
    try {
      await runAuthorizedTx(lease, async (tx, data) => {
        if (readRawField(data) !== baselineRaw) throw ABORT_CONFLICT
        if (!isStillAuthorized(lease)) throw ABORT_INVALIDATED
        sealed.fence(); tx.update({ nativePushV1: sealed.value })
      })
      return isStillAuthorized(lease)
    } catch { return false }
  }
  async function deleteMatchingSlot(lease: AuthLease, ackId: string): Promise<void> {
    try {
      await runAuthorizedTx(lease, async (tx, data) => {
        const raw = readRawField(data)
        if (typeof raw !== 'string') return
        const record = await openPushRecord(raw, deps.ownerUid, lease.keys.key, deps.now())
        if (!isStillAuthorized(lease)) throw ABORT_INVALIDATED
        if (record && record.enrollmentId === ackId) tx.update({ nativePushV1: deps.profileStore.deleteSentinel() })
      })
    } catch {}
  }
  function runOff(initB: Binding): Promise<'ok' | 'failed' | 'stale'> {
    invalidateWork()
    const B: Binding = { g: workEpoch, doc: initB.doc, handler: initB.handler, auth: initB.auth, user: initB.user }
    const entry: PendingStop = { B, awaiting: true, id: null }
    stop = entry
    const disableP = callBridge('disable', B.handler)
    return (async () => {
      try {
        const reply = await disableP
        if (stop !== entry || !live(B)) { if (stop === entry) stop = null; pump(); return 'stale' }
        if ('error' in reply) { stopFailedSticky = true; stop = null; pump(); return 'failed' }
        stopFailedSticky = false
        stop = reply.enrollmentId !== null ? { B, awaiting: false, id: reply.enrollmentId } : null
        pump(); return 'ok'
      } catch {
        const wasLive = stop === entry && live(B)
        if (stop === entry) stop = null
        pump(); return wasLive ? 'failed' : 'stale'
      }
    })()
  }
  function runPull(B: Binding): Promise<void> {
    busy = true
    return (async () => {
      let handedOff = false
      try {
        const statusReply = await callBridge('status', B.handler)
        if (!live(B) || 'error' in statusReply) return
        if (statusReply.state === 'denied') { busy = false; handedOff = true; await runOff(B); return }
        if (statusReply.state !== 'ready') return
        const lease = captureAuthorized(B)
        if (!lease) return
        const refReply = await callBridge('refresh', B.handler)
        if (!live(B)) return
        if ('error' in refReply) {
          if (refReply.error === 'denied') {
            const re = await callBridge('status', B.handler)
            if (live(B) && !('error' in re) && re.state === 'denied') { busy = false; handedOff = true; await runOff(B) }
          }
          return
        }
        if (!isStillAuthorized(lease)) return
        const tuple = refReply.tuple, baseline = await readBaselineField(lease)
        if (!isStillAuthorized(lease) || !baseline || baseline.kind !== 'valid' || baseline.record.enrollmentId !== tuple.enrollmentId || tuple.registeredAtMs <= baseline.record.registeredAtMs) return
        await commitSlotWrite(lease, baseline.raw, tuple)
      } catch {} finally { if (!handedOff) { busy = false; pump() } }
    })()
  }
  function pump(): Promise<void> | null {
    if (departed) { wantPull = false; stop = null; return null }
    if (stop !== null && !live(stop.B)) stop = null
    if (busy) return null
    if (stop !== null) {
      if (stop.awaiting) return null
      const lease = captureAuthorized(stop.B)
      if (!lease) return null
      const id = stop.id!
      stop = null; busy = true
      return (async () => { try { if (isStillAuthorized(lease)) await deleteMatchingSlot(lease, id) } catch {} finally { busy = false; pump() } })()
    }
    if (wantPull && isBasicOwnerContext() && !deps.inBlockedLifecycle()) {
      wantPull = false
      const B = captureBinding()
      if (B) return runPull(B)
    }
    return null
  }
  const offFromOn = async (B: Binding) => { busy = false; const r = await runOff(B); return r === 'stale' ? null : r === 'ok' ? PUSH_MESSAGES.allowAlertsInSettings : PUSH_MESSAGES.stopFailed }
  const offFromStatus = async (B: Binding) => { busy = false; const r = await runOff(B); return r === 'stale' ? null : formatPushStatus('denied', 'unverified', r === 'ok' ? 'allow-settings' : 'stop-failed') }
  async function enable(): Promise<string | null> {
    let claimed = false, lease: AuthLease | null = null
    try {
      lease = captureAuthorized()
      if (!lease) return PUSH_MESSAGES.requiresApp
      pump()
      if (busy || stop !== null) return PUSH_MESSAGES.busy
      busy = true; claimed = true
      const B = lease.B, statusReply = await callBridge('status', B.handler)
      if (!live(B)) return null
      if (!('error' in statusReply) && statusReply.state === 'denied') { claimed = false; return await offFromOn(B) }
      if (!isStillAuthorized(lease)) return null
      if ('error' in statusReply) return PUSH_MESSAGES.enrollmentUnconfirmed
      if (statusReply.state !== 'off') return PUSH_MESSAGES.runOffFirst
      const baseline = await readBaselineField(lease)
      if (!isStillAuthorized(lease)) return null
      if (!baseline || baseline.kind === 'invalid') return PUSH_MESSAGES.enrollmentUnconfirmed
      const enableReply = await callBridge('enable', B.handler)
      if (!live(B)) return null
      if ('error' in enableReply) {
        if (enableReply.error === 'denied' || enableReply.error === 'busy') {
          const re = await callBridge('status', B.handler)
          if (!live(B)) return null
          if (!('error' in re) && re.state === 'denied') { claimed = false; return await offFromOn(B) }
          if (!isStillAuthorized(lease)) return null
          if (enableReply.error === 'denied') return !('error' in re) && re.state === 'off' ? PUSH_MESSAGES.allowAlertsInSettings : PUSH_MESSAGES.enrollmentUnconfirmed
          return !('error' in re) && re.state !== 'off' ? PUSH_MESSAGES.runOffFirst : PUSH_MESSAGES.enrollmentUnconfirmed
        }
        if (!isStillAuthorized(lease)) return null
        return enableReply.error === 'cancelled' ? PUSH_MESSAGES.setupCancelled : PUSH_MESSAGES.enrollmentUnconfirmed
      }
      if (!isStillAuthorized(lease)) return null
      const tuple = enableReply.tuple
      if (baseline.kind === 'valid' && tuple.registeredAtMs <= baseline.record.registeredAtMs) return PUSH_MESSAGES.enrollmentUnconfirmed
      const ok = await commitSlotWrite(lease, baseline.raw, tuple)
      if (!isStillAuthorized(lease)) return null
      if (!ok) return PUSH_MESSAGES.enrollmentUnconfirmed
      stopFailedSticky = false
      return PUSH_MESSAGES.enrolled
    } catch { return claimed ? (lease && isStillAuthorized(lease) ? PUSH_MESSAGES.enrollmentUnconfirmed : null) : (isBasicOwnerContext() ? PUSH_MESSAGES.enrollmentUnconfirmed : PUSH_MESSAGES.requiresApp) }
    finally { if (claimed) { busy = false; pump() } }
  }
  function disableExplicit(): Promise<string | null> {
    try { const B = captureBinding(); return B ? runOff(B).then(r => (r === 'stale' ? null : r === 'ok' ? PUSH_MESSAGES.offSaved : PUSH_MESSAGES.stopFailed)) : Promise.resolve(PUSH_MESSAGES.requiresApp) }
    catch { return Promise.resolve(PUSH_MESSAGES.stopFailed) }
  }
  async function status(): Promise<string | null> {
    let claimed = false, B: Binding | null = null
    try {
      B = captureBinding()
      if (!B) return PUSH_MESSAGES.requiresApp
      pump()
      if (busy || stop !== null) return PUSH_MESSAGES.busy
      busy = true; claimed = true
      const statusReply = await callBridge('status', B.handler)
      if (!live(B)) return null
      if ('error' in statusReply) return fmtStatus('unknown', 'unverified')
      let observedState: NativePushState | 'unknown' = statusReply.state
      if (observedState === 'denied') { claimed = false; return await offFromStatus(B) }
      const lease = captureAuthorized(B)
      if (!lease) return fmtStatus(observedState, 'unverified')
      let tuple: NativePushTuple | null = null
      if (observedState === 'ready') {
        const refReply = await callBridge('refresh', B.handler)
        if (!live(B)) return null
        if (!('error' in refReply)) { if (!isStillAuthorized(lease)) return null; tuple = refReply.tuple }
        else if (refReply.error === 'denied') {
          const re = await callBridge('status', B.handler)
          if (!live(B)) return null
          if (!('error' in re) && re.state === 'denied') { claimed = false; return await offFromStatus(B) }
          if (!isStillAuthorized(lease)) return null
          observedState = 'error' in re ? 'unknown' : re.state
        } else if (!isStillAuthorized(lease)) return null
      }
      const baseline = await readBaselineField(lease)
      if (!isStillAuthorized(lease)) return null
      let match: PushAccountMatch = 'unverified'
      if (baseline?.kind === 'absent') match = 'absent'
      else if (baseline?.kind === 'valid') match = tuple ? (baseline.record.enrollmentId === tuple.enrollmentId && baseline.record.token === tuple.token && baseline.record.registeredAtMs === tuple.registeredAtMs ? 'matched' : 'different') : 'Entry present, match unverified'
      return fmtStatus(observedState, match)
    } catch { return claimed ? (B && live(B) ? fmtStatus('unknown', 'unverified') : null) : fmtStatus('unknown', 'unverified') }
    finally { if (claimed) { busy = false; pump() } }
  }
  function pull(): Promise<void> {
    try { if (!isBasicOwnerContext() || deps.inBlockedLifecycle()) return Promise.resolve(); wantPull = true; return pump() ?? Promise.resolve() }
    catch { return Promise.resolve() }
  }
  function onSignOut(): void {
    try {
      if (departed || signOutStopInFlight || signOutStopConfirmed) return
      invalidateWork()
      const handler = safeHandler()
      if (!handler || deps.confirmedUid() !== deps.ownerUid) return
      signOutStopInFlight = true
      void callBridge('disable', handler).then(r => { signOutStopInFlight = false; if (!('error' in r)) signOutStopConfirmed = true }, () => { signOutStopInFlight = false })
    } catch {}
  }
  const triggerPull = (ignoreAwaitingStop: boolean) => {
    try {
      if (isDeparted() || (ignoreAwaitingStop && (signOutStopInFlight || (stop !== null && stop.awaiting && live(stop.B))))) return
      if (isBasicOwnerContext() && !deps.inBlockedLifecycle()) wantPull = true
      pump()
    } catch {}
  }
  return {
    canUseBasicContext: isBasicOwnerContext, canEnrollNow: () => captureAuthorized() !== null,
    enable, disableExplicit, status, pull, onSignOut, invalidateWork,
    onPushChangeEvent: () => triggerPull(true),
    onKeysReady: (keys: KdfSessionKeys) => { try { if (seenReadyKeys.has(keys) || !isBasicOwnerContext() || keys.uid !== deps.ownerUid || deps.kdfCurrent() !== keys) return; seenReadyKeys.add(keys); if (!deps.inBlockedLifecycle()) wantPull = true; pump() } catch {} },
    onPageReady: () => { try { if (!isBasicOwnerContext() || !deps.pageReady() || lastPageReady) return; lastPageReady = true; if (!deps.inBlockedLifecycle()) wantPull = true; pump() } catch {} },
    onVisibleReturn: () => triggerPull(false),
    onFirstAuthResolved: (uid: string | null) => { try { if (!departed && uid !== deps.ownerUid) { invalidateWork(); const h = safeHandler(); if (h) void callBridge('disable', h) } } catch {} },
    onAccountDeparture: () => { try { if (!departed) { invalidateWork(); const h = safeHandler(); if (h) void callBridge('disable', h) } } catch {} },
    onPageDeparture: () => { departed = true; invalidateWork() },
  }
}
