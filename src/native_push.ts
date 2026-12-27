// Native iOS push notifications (Stage 1 + Stage 2 B): /_push command parsing, strict
// mindPagePushV2 (preferred) / mindPagePushV1 (absent-V2 fallback) bridge calls & reply checks,
// canonical V1/V2 nativePushV1 codec, serialized profile publication & refresh, repeatable
// stop/cleanup, sign-out/departure hooks, and revocable tap-to-open routing.

import { decryptV1Text, encryptV1Text } from './crypto.js'
// @ts-ignore plain esm shared with the node server (see src/tag_rename.ts)
import { isSharedOrigin } from './host.js'
import { decodeKdfMetadata } from './kdf_profile.js'
import type { KdfSessionKeys } from './kdf_session.js'
import { encryptV1WithSession } from './kdf_writer.js'
import { isAllowedNativeSignInUrl, isPromiseLike } from './signin_trial.js'

export const NATIVE_PUSH_HANDLER = 'mindPagePushV1'
export const NATIVE_PUSH_HANDLER_V1 = 'mindPagePushV1'
export const NATIVE_PUSH_HANDLER_V2 = 'mindPagePushV2'
export const NATIVE_PUSH_EVENT = 'mindpagepushchange'
export const NATIVE_PUSH_TAP_EVENT = 'mindpagepushtap'
export const NATIVE_PUSH_BADGE_EVENT = 'mindpagepushbadge'
export const PUSH_BADGE_MAX = 999_999
export const NATIVE_PUSH_FIELD = 'nativePushV1'
export const PUSH_RECORD_VERSION = 1
export const PUSH_RECORD_VERSION_V2 = 2
export const PUSH_RECORD_PURPOSE = 'mindpage.nativePush'
export const PUSH_RECORD_TOPIC = 'com.mind.page'
export const PUSH_RECORD_ENVIRONMENT = 'production'
export const PUSH_FUTURE_SKEW_MS = 300_000
export const PUSH_TAP_TTL_MS = 30_000
export const PUSH_MAX_PLAINTEXT_BYTES = 3_072
export const PUSH_MAX_CIPHERTEXT_CHARS = 4_146
export const NATIVE_PUSH_STATES = ['off', 'registering', 'ready', 'denied', 'failed'] as const
export const NATIVE_PUSH_MODES = ['v1', 'v2'] as const
export const NATIVE_PUSH_ERRORS = ['denied', 'busy', 'cancelled', 'unavailable', 'failed'] as const

export type NativePushState = (typeof NATIVE_PUSH_STATES)[number]
export type NativePushMode = (typeof NATIVE_PUSH_MODES)[number]
export type NativePushErrorWord = (typeof NATIVE_PUSH_ERRORS)[number]
export type NativePushBridgeVersion = 1 | 2
export type NativePushV1Op = 'status' | 'enable' | 'refresh' | 'disable'
export type NativePushV2Op = NativePushV1Op | 'takeTap' | 'claimTap' | 'badge'
export type NativePushOp = NativePushV2Op
export type PushCommand = 'on' | 'off' | 'status' | 'invalid'
export type PushAccountMatch = 'matched' | 'different' | 'absent' | 'Entry present, match unverified' | 'unverified'
export type NativePushRequest =
  | { readonly op: NativePushV1Op | 'takeTap'; readonly uid: string }
  | { readonly op: 'claimTap'; readonly uid: string; readonly tapId: string }
  | { readonly op: 'badge'; readonly uid: string; readonly count: number }
export type NativePushHandler = { postMessage: (message: NativePushRequest) => unknown }
export type NativePushBridge = { readonly version: NativePushBridgeVersion; readonly handler: NativePushHandler }
export type NativePushTuple = { readonly enrollmentId: string; readonly token: string; readonly registeredAtMs: number }
export type NativePushV2EnableTuple = NativePushTuple & { readonly alertKey: string }
export type NativePushV2RefreshTuple = NativePushTuple & { readonly mode: NativePushMode }
export type NativePushTap = { readonly tapId: string; readonly id: string; readonly enrollmentId: string; readonly tappedAtMs: number; readonly expiresAtMs: number }
export type PushRecordV1 = {
  readonly v: 1; readonly purpose: 'mindpage.nativePush'; readonly uid: string; readonly topic: 'com.mind.page'
  readonly environment: 'production'; readonly enrollmentId: string; readonly registeredAtMs: number; readonly token: string
}
export type PushRecordV2 = {
  readonly v: 2; readonly purpose: 'mindpage.nativePush'; readonly uid: string; readonly topic: 'com.mind.page'
  readonly environment: 'production'; readonly enrollmentId: string; readonly registeredAtMs: number; readonly token: string; readonly alertKey: string
}
export type PushRecord = PushRecordV1 | PushRecordV2
export type PushRecordInput =
  | { readonly v?: 1; readonly uid: string; readonly enrollmentId: string; readonly registeredAtMs: number; readonly token: string; readonly alertKey?: undefined }
  | { readonly v: 2; readonly uid: string; readonly enrollmentId: string; readonly registeredAtMs: number; readonly token: string; readonly alertKey: string }
type PushReplyErr = { readonly ok: false; readonly error: NativePushErrorWord | 'malformed' }
export type NativePushStatusReply = { readonly ok: true; readonly state: NativePushState } | PushReplyErr
export type NativePushTupleReply = { readonly ok: true; readonly tuple: NativePushTuple } | PushReplyErr
export type NativePushDisableReply = { readonly ok: true; readonly disabled: true; readonly enrollmentId: string | null } | PushReplyErr
export type NativePushV2StatusReply = { readonly ok: true; readonly state: NativePushState; readonly mode: NativePushMode | null } | PushReplyErr
export type NativePushV2EnableReply = { readonly ok: true; readonly tuple: NativePushV2EnableTuple } | PushReplyErr
export type NativePushV2RefreshReply = { readonly ok: true; readonly tuple: NativePushV2RefreshTuple } | PushReplyErr
export type NativePushTakeTapReply = { readonly ok: true; readonly tap: NativePushTap | null } | PushReplyErr
export type NativePushClaimTapReply = { readonly ok: true; readonly claimed: boolean } | PushReplyErr
export type PushStatusFormatOptions = { readonly mode?: NativePushMode | null; readonly accountMode?: NativePushMode | null; readonly suffix?: 'allow-settings' | 'stop-failed' }

export const PUSH_MESSAGES = Object.freeze({
  invalidSyntax: 'Use /_push on, /_push off or /_push status.',
  requiresApp: 'Push requires your signed-in notebook in the Mind.Page app.',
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

const modeWord = (mode: NativePushMode | null | undefined): string | null => (mode === 'v2' ? 'sealed' : mode === 'v1' ? 'generic' : null)

export function formatPushStatus(
  state: NativePushState | 'unknown',
  match: PushAccountMatch,
  optionsOrSuffix?: PushStatusFormatOptions | 'allow-settings' | 'stop-failed',
): string {
  const opts: PushStatusFormatOptions = typeof optionsOrSuffix === 'string' ? { suffix: optionsOrSuffix } : (optionsOrSuffix ?? {})
  const phoneMode = modeWord(opts.mode), acctMode = modeWord(opts.accountMode)
  const phonePart = phoneMode ? `${state} (${phoneMode})` : state
  const acctPart =
    match === 'Entry present, match unverified' && acctMode ? `Entry present (${acctMode}), match unverified`
      : match === 'different' && acctMode ? `different (${acctMode})` : match
  const base =
    `Phone: ${phonePart}. Account: ${acctPart}. Mac delivery: unknown. ` +
    'Your saved /notify list controls which alerts reach your phone. Run /notify to check it. Without a saved list, your phone stays quiet.'
  return opts.suffix === 'stop-failed' ? `${base} ${PUSH_MESSAGES.stopFailed}` : opts.suffix === 'allow-settings' ? `${base} ${PUSH_MESSAGES.allowAlertsInSettings}` : base
}

const PUSH_CMD_RE = /^\/_push(?:\s|$)/
const PUSH_UID_RE = /^[A-Za-z0-9_-]{1,128}$/
const PUSH_UUIDV4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const PUSH_ITEM_ID_RE = /^[A-Za-z0-9_-]{1,64}$/
const PUSH_TOKEN_RE = /^(?:[0-9a-f]{2}){1,1024}$/
const PUSH_ALERT_KEY_RE = /^[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]=$/
const V1_IV_HEX_RE = /^[0-9a-f]{24}$/
const STRICT_B64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/
const STATE_SET = new Set<string>(NATIVE_PUSH_STATES)
const MODE_SET = new Set<string>(NATIVE_PUSH_MODES)
const ERROR_SET = new Set<string>(NATIVE_PUSH_ERRORS)
const MALFORMED: PushReplyErr = Object.freeze({ ok: false, error: 'malformed' })
const UTF8_ENCODER = new TextEncoder()
const hasOwn = (obj: object, key: string) => Object.prototype.hasOwnProperty.call(obj, key)
const readRawField = (data: Record<string, unknown>) => (hasOwn(data, NATIVE_PUSH_FIELD) ? data[NATIVE_PUSH_FIELD] : undefined)
const isHandlerObj = (h: unknown): h is NativePushHandler =>
  !!h && (typeof h === 'object' || typeof h === 'function') && typeof (h as { postMessage?: unknown }).postMessage === 'function'

export function parsePushCommand(text: string): PushCommand | null {
  if (typeof text !== 'string') return null
  const trimmed = text.trim()
  if (!PUSH_CMD_RE.test(trimmed)) return null
  const arg = trimmed.slice('/_push'.length).trim()
  return arg === '' || arg === 'status' ? 'status' : arg === 'on' || arg === 'off' ? arg : 'invalid'
}

const isEligiblePushRoot = (env: { href: string; isTopLevel: boolean; documentAttached?: boolean; fixed?: boolean; sharedOrigin?: boolean }) =>
  env.isTopLevel && env.documentAttached !== false && !env.fixed && !env.sharedOrigin && isAllowedNativeSignInUrl(env.href)

export function getNativePushHandler(env: {
  href: string; isTopLevel: boolean; documentAttached?: boolean; fixed?: boolean; sharedOrigin?: boolean; handler: unknown
}): NativePushHandler | null {
  return isEligiblePushRoot(env) && isHandlerObj(env.handler) ? env.handler : null
}

// Prefers mindPagePushV2; uses mindPagePushV1 only when mindPagePushV2 is absent.
export function getNativePushBridge(env: {
  href: string; isTopLevel: boolean; documentAttached?: boolean; fixed?: boolean; sharedOrigin?: boolean; handlerV2?: unknown; handlerV1?: unknown
}): NativePushBridge | null {
  if (!isEligiblePushRoot(env)) return null
  if (env.handlerV2 !== undefined && env.handlerV2 !== null) {
    return isHandlerObj(env.handlerV2) ? Object.freeze({ version: 2 as const, handler: env.handlerV2 }) : null
  }
  return isHandlerObj(env.handlerV1) ? Object.freeze({ version: 1 as const, handler: env.handlerV1 }) : null
}

export function readNativePushBridge(win: typeof window | undefined, fixed = false): NativePushBridge | null {
  if (!win) return null
  try {
    const h = (win as unknown as { webkit?: { messageHandlers?: Record<string, unknown> } }).webkit?.messageHandlers
    return getNativePushBridge({
      href: win.location.href, isTopLevel: win.self === win.top, documentAttached: win.document?.defaultView === win,
      fixed, sharedOrigin: isSharedOrigin(win.location.hostname),
      handlerV2: h?.[NATIVE_PUSH_HANDLER_V2], handlerV1: h?.[NATIVE_PUSH_HANDLER_V1],
    })
  } catch { return null }
}

export const readNativePushHandler = (win: typeof window | undefined, fixed = false): NativePushHandler | null =>
  readNativePushBridge(win, fixed)?.handler ?? null

export const isValidPushUid = (uid: unknown): uid is string => typeof uid === 'string' && PUSH_UID_RE.test(uid)
export const isValidEnrollmentId = (id: unknown): id is string => typeof id === 'string' && PUSH_UUIDV4_RE.test(id)
export const isValidPushItemId = (id: unknown): id is string => typeof id === 'string' && PUSH_ITEM_ID_RE.test(id)
export const isValidPushToken = (token: unknown): token is string => typeof token === 'string' && PUSH_TOKEN_RE.test(token)
export const isValidBadgeCount = (count: unknown): count is number =>
  typeof count === 'number' && Number.isInteger(count) && !Object.is(count, -0) && count >= 0 && count <= PUSH_BADGE_MAX
export const isValidRegisteredAtMs = (ms: unknown, nowMs: number): ms is number =>
  typeof ms === 'number' && Number.isSafeInteger(ms) && ms > 0 && Number.isFinite(nowMs) && ms <= nowMs + PUSH_FUTURE_SKEW_MS

export function isValidAlertKey(alertKey: unknown): alertKey is string {
  if (typeof alertKey !== 'string' || alertKey.length !== 44 || !PUSH_ALERT_KEY_RE.test(alertKey)) return false
  try { const bin = atob(alertKey); return bin.length === 32 && btoa(bin) === alertKey } catch { return false }
}

export const isValidTapTimes = (tappedAtMs: unknown, expiresAtMs: unknown, nowMs: number): boolean =>
  typeof tappedAtMs === 'number' && Number.isSafeInteger(tappedAtMs) && tappedAtMs > 0 &&
  typeof expiresAtMs === 'number' && Number.isSafeInteger(expiresAtMs) && expiresAtMs > 0 &&
  expiresAtMs - tappedAtMs === PUSH_TAP_TTL_MS &&
  Number.isFinite(nowMs) && tappedAtMs <= nowMs && nowMs < expiresAtMs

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

const parseErr = (reply: unknown): PushReplyErr | null => {
  const one = readPlainOwnData(reply, 1)
  return one && typeof one.error === 'string' && ERROR_SET.has(one.error)
    ? Object.freeze({ ok: false as const, error: one.error as NativePushErrorWord }) : null
}
const parseDisable = (reply: unknown): NativePushDisableReply => {
  const rec = readPlainOwnData(reply, 2)
  return rec && rec.disabled === true && (rec.enrollmentId === null || isValidEnrollmentId(rec.enrollmentId))
    ? Object.freeze({ ok: true as const, disabled: true as const, enrollmentId: rec.enrollmentId as string | null }) : MALFORMED
}

export function parseNativePushReply(op: 'status', reply: unknown, nowMs: number): NativePushStatusReply
export function parseNativePushReply(op: 'enable' | 'refresh', reply: unknown, nowMs: number): NativePushTupleReply
export function parseNativePushReply(op: 'disable', reply: unknown, nowMs: number): NativePushDisableReply
export function parseNativePushReply(op: NativePushV1Op, reply: unknown, nowMs: number): NativePushStatusReply | NativePushTupleReply | NativePushDisableReply {
  const err = parseErr(reply); if (err) return err
  if (op === 'status') {
    const one = readPlainOwnData(reply, 1)
    return one && typeof one.state === 'string' && STATE_SET.has(one.state) ? Object.freeze({ ok: true as const, state: one.state as NativePushState }) : MALFORMED
  }
  if (op === 'enable' || op === 'refresh') {
    const rec = readPlainOwnData(reply, 3)
    return rec && isValidEnrollmentId(rec.enrollmentId) && isValidPushToken(rec.token) && isValidRegisteredAtMs(rec.registeredAtMs, nowMs)
      ? Object.freeze({ ok: true as const, tuple: Object.freeze({ enrollmentId: rec.enrollmentId, token: rec.token, registeredAtMs: rec.registeredAtMs }) }) : MALFORMED
  }
  return parseDisable(reply)
}

export function parseNativePushV2Reply(op: 'status', reply: unknown, nowMs: number): NativePushV2StatusReply
export function parseNativePushV2Reply(op: 'enable', reply: unknown, nowMs: number): NativePushV2EnableReply
export function parseNativePushV2Reply(op: 'refresh', reply: unknown, nowMs: number): NativePushV2RefreshReply
export function parseNativePushV2Reply(op: 'disable', reply: unknown, nowMs: number): NativePushDisableReply
export function parseNativePushV2Reply(op: 'takeTap', reply: unknown, nowMs: number): NativePushTakeTapReply
export function parseNativePushV2Reply(op: 'claimTap', reply: unknown, nowMs: number): NativePushClaimTapReply
export function parseNativePushV2Reply(
  op: Exclude<NativePushV2Op, 'badge'>, reply: unknown, nowMs: number,
): NativePushV2StatusReply | NativePushV2EnableReply | NativePushV2RefreshReply | NativePushDisableReply | NativePushTakeTapReply | NativePushClaimTapReply {
  const err = parseErr(reply); if (err) return err
  if (op === 'status') {
    const rec = readPlainOwnData(reply, 2)
    if (!rec || typeof rec.state !== 'string' || !STATE_SET.has(rec.state)) return MALFORMED
    const state = rec.state as NativePushState
    if (state === 'off' || state === 'denied') return rec.mode === null ? Object.freeze({ ok: true as const, state, mode: null }) : MALFORMED
    return typeof rec.mode === 'string' && MODE_SET.has(rec.mode) ? Object.freeze({ ok: true as const, state, mode: rec.mode as NativePushMode }) : MALFORMED
  }
  if (op === 'enable') {
    const rec = readPlainOwnData(reply, 4)
    return rec && isValidEnrollmentId(rec.enrollmentId) && isValidPushToken(rec.token) && isValidRegisteredAtMs(rec.registeredAtMs, nowMs) && isValidAlertKey(rec.alertKey)
      ? Object.freeze({ ok: true as const, tuple: Object.freeze({ enrollmentId: rec.enrollmentId, token: rec.token, registeredAtMs: rec.registeredAtMs, alertKey: rec.alertKey }) }) : MALFORMED
  }
  if (op === 'refresh') {
    const rec = readPlainOwnData(reply, 4)
    return rec && isValidEnrollmentId(rec.enrollmentId) && isValidPushToken(rec.token) && isValidRegisteredAtMs(rec.registeredAtMs, nowMs) && typeof rec.mode === 'string' && MODE_SET.has(rec.mode)
      ? Object.freeze({ ok: true as const, tuple: Object.freeze({ enrollmentId: rec.enrollmentId, token: rec.token, registeredAtMs: rec.registeredAtMs, mode: rec.mode as NativePushMode }) }) : MALFORMED
  }
  if (op === 'disable') return parseDisable(reply)
  if (op === 'takeTap') {
    const one = readPlainOwnData(reply, 1)
    if (!one || !hasOwn(one, 'tap')) return MALFORMED
    if (one.tap === null) return Object.freeze({ ok: true as const, tap: null })
    const t = readPlainOwnData(one.tap, 5)
    return t && isValidEnrollmentId(t.tapId) && isValidPushItemId(t.id) && isValidEnrollmentId(t.enrollmentId) && isValidTapTimes(t.tappedAtMs, t.expiresAtMs, nowMs)
      ? Object.freeze({ ok: true as const, tap: Object.freeze({ tapId: t.tapId, id: t.id, enrollmentId: t.enrollmentId, tappedAtMs: t.tappedAtMs as number, expiresAtMs: t.expiresAtMs as number }) }) : MALFORMED
  }
  if (op === 'claimTap') {
    const one = readPlainOwnData(reply, 1)
    return one && typeof one.claimed === 'boolean' ? Object.freeze({ ok: true as const, claimed: one.claimed }) : MALFORMED
  }
  return MALFORMED
}

const canonicalRecordV1 = (uid: string, enrollmentId: string, registeredAtMs: number, token: string): PushRecordV1 =>
  Object.freeze({ v: 1 as const, purpose: PUSH_RECORD_PURPOSE, uid, topic: PUSH_RECORD_TOPIC, environment: PUSH_RECORD_ENVIRONMENT, enrollmentId, registeredAtMs, token })
const canonicalRecordV2 = (uid: string, enrollmentId: string, registeredAtMs: number, token: string, alertKey: string): PushRecordV2 =>
  Object.freeze({ v: 2 as const, purpose: PUSH_RECORD_PURPOSE, uid, topic: PUSH_RECORD_TOPIC, environment: PUSH_RECORD_ENVIRONMENT, enrollmentId, registeredAtMs, token, alertKey })

export function serializePushRecord(input: PushRecordInput, nowMs: number): string {
  const version = input.v ?? 1
  if ((version !== 1 && version !== 2) || !isValidPushUid(input.uid) || !isValidEnrollmentId(input.enrollmentId) || !isValidRegisteredAtMs(input.registeredAtMs, nowMs) || !isValidPushToken(input.token)) {
    throw new Error('invalid native push record')
  }
  const record: PushRecord =
    version === 2
      ? (isValidAlertKey(input.alertKey) ? canonicalRecordV2(input.uid, input.enrollmentId, input.registeredAtMs, input.token, input.alertKey) : (() => { throw new Error('invalid native push record') })())
      : (input.alertKey === undefined ? canonicalRecordV1(input.uid, input.enrollmentId, input.registeredAtMs, input.token) : (() => { throw new Error('invalid native push record') })())
  const json = JSON.stringify(record)
  if (UTF8_ENCODER.encode(json).length > PUSH_MAX_PLAINTEXT_BYTES) throw new Error('push record too large')
  return json
}

export function parsePushRecord(rawJson: string, expectedUid: string, nowMs: number): PushRecord | null {
  if (typeof rawJson !== 'string' || !isValidPushUid(expectedUid) || UTF8_ENCODER.encode(rawJson).length > PUSH_MAX_PLAINTEXT_BYTES) return null
  let parsed: unknown
  try { parsed = JSON.parse(rawJson) } catch { return null }
  const rec = readPlainOwnData(parsed, 8) ?? readPlainOwnData(parsed, 9)
  if (
    !rec || rec.purpose !== PUSH_RECORD_PURPOSE || rec.uid !== expectedUid || rec.topic !== PUSH_RECORD_TOPIC || rec.environment !== PUSH_RECORD_ENVIRONMENT ||
    !isValidEnrollmentId(rec.enrollmentId) || !isValidRegisteredAtMs(rec.registeredAtMs, nowMs) || !isValidPushToken(rec.token)
  ) return null
  let out: PushRecord
  if (rec.v === 1) {
    if (Object.keys(rec).length !== 8 || hasOwn(rec, 'alertKey')) return null
    out = canonicalRecordV1(rec.uid, rec.enrollmentId, rec.registeredAtMs, rec.token)
  } else if (rec.v === 2) {
    if (Object.keys(rec).length !== 9 || !isValidAlertKey(rec.alertKey)) return null
    out = canonicalRecordV2(rec.uid, rec.enrollmentId, rec.registeredAtMs, rec.token, rec.alertKey)
  } else return null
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

export async function sealPushRecord(input: PushRecordInput, key: CryptoKey, nowMs: number): Promise<string> {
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
export type PushTapTargetResult = { readonly kind: 'ready'; readonly localId: string } | { readonly kind: 'missing' } | { readonly kind: 'cancel' }
export type PushControllerDeps = {
  ownerUid: string; now: () => number; monoNow?: () => number
  setTimer?: (fn: () => void, ms: number) => unknown; clearTimer?: (id: unknown) => void
  document: () => object | null; bridge?: () => NativePushBridge | null; handler?: () => NativePushHandler | null
  auth: () => { readonly currentUser?: { readonly uid?: string } | null } | null
  authStateReceived: () => boolean; confirmedUid: () => string | null; actingUid: () => string | null
  signedIn: () => boolean; isWritablePersonal: () => boolean; pageReady: () => boolean
  inBlockedLifecycle: () => boolean; inSignOutOrDeparture: () => boolean
  kdfEnabled: () => boolean; kdfGeneration: () => number; kdfCurrent: () => KdfSessionKeys | null
  profileStore: PushProfileStore
  notebookReady?: () => boolean; launchDone?: () => boolean
  serverConfirmed?: () => boolean; serverCurrent?: () => boolean; pageVisible?: () => boolean; serverCheck?: () => Promise<boolean>
  hasDraftOrEditorOrModal?: () => boolean; resolveTapTarget?: (savedId: string) => PushTapTargetResult; selectTapTarget?: (localId: string) => boolean
}

type Binding = { readonly g: number; readonly doc: object; readonly bridge: NativePushBridge; readonly auth: { readonly currentUser?: { readonly uid?: string } | null }; readonly user: { readonly uid?: string } }
type AuthLease = { readonly B: Binding; readonly kdfGen: number; readonly keys: KdfSessionKeys }
type BaselineField = { readonly kind: 'absent'; readonly raw: undefined } | { readonly kind: 'valid'; readonly raw: string; readonly record: PushRecord } | { readonly kind: 'invalid' }
type PendingStop = { readonly B: Binding; readonly awaiting: boolean; readonly id: string | null }
type NormalizedStatus = { readonly ok: true; readonly state: NativePushState; readonly mode: NativePushMode | null } | PushReplyErr
type NormalizedEnable = { readonly ok: true; readonly v: 1; readonly tuple: NativePushTuple } | { readonly ok: true; readonly v: 2; readonly tuple: NativePushV2EnableTuple } | PushReplyErr
type NormalizedRefresh = { readonly ok: true; readonly tuple: NativePushV2RefreshTuple } | PushReplyErr
type TapPullReq = { readonly cancelSeq: number; readonly blockedAtTrigger: boolean; deletedIds: Set<string> | null }
type TapWait = {
  readonly epoch: number; readonly B: Binding; readonly tap: NativePushTap; readonly startCancelSeq: number
  readonly pulledMono: number; readonly totalMonoDeadline: number
  serverCheckState: 'idle' | 'pending' | 'ok'; claiming: boolean; timer: unknown | undefined
}
type SlotWriteSpec =
  | { readonly kind: 'enable'; readonly targetVersion: 1 | 2; readonly baselineRaw: string | undefined; readonly input: PushRecordInput }
  | { readonly kind: 'refresh'; readonly expectedVersion: 1 | 2; readonly baselineRaw: string; readonly input: PushRecordInput }
const ABORT_INVALIDATED = Symbol('invalidated')
const ABORT_CONFLICT = Symbol('conflict')

export function createNativePushController(deps: PushControllerDeps) {
  let workEpoch = 0, tapEpoch = 0, tapPullEpoch = 0, tapCancelSeq = 0
  let departed = false, busy = false, wantPull = false, stopFailedSticky = false
  let stop: PendingStop | null = null, seenReadyKeys = new WeakSet<KdfSessionKeys>(), lastPageReady = false
  let signOutStopInFlight = false, signOutStopConfirmed = false
  let tapPullInFlight = false, tapPullPromise: Promise<void> | null = null
  let activePull: TapPullReq | null = null, trailingPull: TapPullReq | null = null
  let activeTap: TapWait | null = null
  let badgeSource: (() => unknown) | null = null
  let badgeDirty = false

  const safeNow = (): number => { try { return deps.now() } catch { return Number.NaN } }
  const safeMonoNow = (): number => {
    try { return deps.monoNow ? deps.monoNow() : (typeof performance !== 'undefined' && typeof performance.now === 'function' ? performance.now() : deps.now()) } catch { return Number.NaN }
  }
  const setT = (fn: () => void, ms: number): unknown => (deps.setTimer ? deps.setTimer(fn, ms) : setTimeout(fn, ms))
  const clearT = (id: unknown): void => { if (id !== undefined) (deps.clearTimer ? deps.clearTimer(id) : clearTimeout(id as ReturnType<typeof setTimeout>)) }
  const isDeparted = (): boolean => { try { return departed || deps.inSignOutOrDeparture() } catch { return true } }
  const safeBridge = (): NativePushBridge | null => {
    try {
      if (deps.bridge) return deps.bridge()
      const h = deps.handler ? deps.handler() : null
      return h ? { version: 1, handler: h } : null
    } catch { return null }
  }
  const isBasicOwnerContext = (): boolean => {
    try {
      if (isDeparted() || !deps.document() || !safeBridge()) return false
      const auth = deps.auth()
      return !!auth && deps.authStateReceived() && deps.confirmedUid() === deps.ownerUid &&
        auth.currentUser?.uid === deps.ownerUid && deps.actingUid() === deps.ownerUid && deps.signedIn() && deps.isWritablePersonal()
    } catch { return false }
  }
  const captureBinding = (): Binding | null => {
    try {
      if (!isBasicOwnerContext()) return null
      const doc = deps.document(), bridge = safeBridge(), auth = deps.auth(), user = auth?.currentUser ?? null
      return doc && bridge && auth && user && user.uid === deps.ownerUid ? { g: workEpoch, doc, bridge, auth, user } : null
    } catch { return null }
  }
  const live = (B: Binding): boolean => {
    try {
      const cur = safeBridge()
      return workEpoch === B.g && isBasicOwnerContext() && deps.document() === B.doc &&
        !!cur && cur.version === B.bridge.version && cur.handler === B.bridge.handler &&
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
  const fmtStatus = (state: NativePushState | 'unknown', match: PushAccountMatch, opts?: PushStatusFormatOptions): string =>
    formatPushStatus(state, match, { mode: opts?.mode, accountMode: opts?.accountMode, suffix: opts?.suffix ?? (stopFailedSticky && (state === 'off' || state === 'unknown') ? 'stop-failed' : undefined) })

  const clearTapWait = (wait: TapWait | null) => { if (!wait) return; clearT(wait.timer); wait.timer = undefined; if (activeTap === wait) activeTap = null }
  const cancelActiveTap = () => { tapEpoch++; clearTapWait(activeTap) }
  const endTapWait = (wait: TapWait) => { if (activeTap === wait) tapEpoch++; clearTapWait(wait) }
  const noteTapCancel = () => { tapCancelSeq++; if (activeTap) cancelActiveTap() }
  const dropBadgeSource = () => {
    badgeSource = null
    badgeDirty = false
  }
  const invalidateWork = () => { workEpoch++; tapPullEpoch++; activePull = null; trailingPull = null; cancelActiveTap(); wantPull = false; stop = null; seenReadyKeys = new WeakSet() }

  async function postBridge(bridge: NativePushBridge, req: NativePushRequest): Promise<{ ok: true; raw: unknown } | { ok: false }> {
    try {
      const rawPromise = bridge.handler.postMessage(req)
      if (!isPromiseLike(rawPromise)) return { ok: false }
      return { ok: true, raw: await rawPromise }
    } catch { return { ok: false } }
  }
  async function callStatus(bridge: NativePushBridge): Promise<NormalizedStatus> {
    const r = await postBridge(bridge, { op: 'status', uid: deps.ownerUid })
    if (!r.ok) return MALFORMED
    const nowMs = safeNow()
    if (bridge.version === 2) return parseNativePushV2Reply('status', r.raw, nowMs)
    const v1 = parseNativePushReply('status', r.raw, nowMs)
    return 'error' in v1 ? v1 : Object.freeze({ ok: true as const, state: v1.state, mode: v1.state === 'off' || v1.state === 'denied' ? null : ('v1' as const) })
  }
  async function callEnable(bridge: NativePushBridge): Promise<NormalizedEnable> {
    const r = await postBridge(bridge, { op: 'enable', uid: deps.ownerUid })
    if (!r.ok) return MALFORMED
    const nowMs = safeNow()
    if (bridge.version === 2) {
      const v2 = parseNativePushV2Reply('enable', r.raw, nowMs)
      return 'error' in v2 ? v2 : Object.freeze({ ok: true as const, v: 2 as const, tuple: v2.tuple })
    }
    const v1 = parseNativePushReply('enable', r.raw, nowMs)
    return 'error' in v1 ? v1 : Object.freeze({ ok: true as const, v: 1 as const, tuple: v1.tuple })
  }
  async function callRefresh(bridge: NativePushBridge): Promise<NormalizedRefresh> {
    const r = await postBridge(bridge, { op: 'refresh', uid: deps.ownerUid })
    if (!r.ok) return MALFORMED
    const nowMs = safeNow()
    if (bridge.version === 2) return parseNativePushV2Reply('refresh', r.raw, nowMs)
    const v1 = parseNativePushReply('refresh', r.raw, nowMs)
    return 'error' in v1 ? v1 : Object.freeze({ ok: true as const, tuple: Object.freeze({ ...v1.tuple, mode: 'v1' as const }) })
  }
  async function callDisable(bridge: NativePushBridge): Promise<NativePushDisableReply> {
    const r = await postBridge(bridge, { op: 'disable', uid: deps.ownerUid })
    if (!r.ok) return MALFORMED
    const nowMs = safeNow()
    return bridge.version === 2 ? parseNativePushV2Reply('disable', r.raw, nowMs) : parseNativePushReply('disable', r.raw, nowMs)
  }
  async function callTakeTap(bridge: NativePushBridge): Promise<{ reply: NativePushTakeTapReply; pulledWall: number; pulledMono: number }> {
    if (bridge.version !== 2) return { reply: MALFORMED, pulledWall: safeNow(), pulledMono: safeMonoNow() }
    const r = await postBridge(bridge, { op: 'takeTap', uid: deps.ownerUid })
    const pulledWall = safeNow(), pulledMono = safeMonoNow()
    return { reply: r.ok ? parseNativePushV2Reply('takeTap', r.raw, pulledWall) : MALFORMED, pulledWall, pulledMono }
  }
  async function callClaimTap(bridge: NativePushBridge, tapId: string): Promise<NativePushClaimTapReply> {
    if (bridge.version !== 2 || !isValidEnrollmentId(tapId)) return MALFORMED
    const r = await postBridge(bridge, { op: 'claimTap', uid: deps.ownerUid, tapId })
    return r.ok ? parseNativePushV2Reply('claimTap', r.raw, safeNow()) : MALFORMED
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
    const record = await openPushRecord(raw, deps.ownerUid, lease.keys.key, safeNow())
    return !isStillAuthorized(lease) ? null : record ? { kind: 'valid', raw, record } : { kind: 'invalid' }
  }
  async function sealWithLease(lease: AuthLease, input: PushRecordInput) {
    const json = serializePushRecord(input, safeNow())
    const res = await encryptV1WithSession({ acquire: async () => ({ kind: 'ready', keys: lease.keys }), current: () => deps.kdfCurrent(), encrypt: k => encryptV1Text(json, k.key) })
    if (!validatePushCipherFrame(res.value)) throw new Error('sealed push cipher frame invalid')
    return res
  }

  // One transaction rule for enable and refresh (Section 5.4): every attempt requires original
  // raw slot value or original absence; enable creates if absent and replaces only a valid older
  // record under allowed transitions (never V2->V1); refresh requires same ID, mode, newer time.
  async function commitSlotWrite(lease: AuthLease, spec: SlotWriteSpec): Promise<boolean> {
    let sealed: { value: string; fence: () => undefined }
    try { sealed = await sealWithLease(lease, spec.input) } catch { return false }
    const { enrollmentId, registeredAtMs } = spec.input
    if (!isStillAuthorized(lease)) return false
    try {
      await runAuthorizedTx(lease, async (tx, data) => {
        const raw = readRawField(data)
        if (raw !== spec.baselineRaw) throw ABORT_CONFLICT
        if (spec.kind === 'refresh') {
          if (typeof raw !== 'string') throw ABORT_CONFLICT
          const cur = await openPushRecord(raw, deps.ownerUid, lease.keys.key, safeNow())
          if (!isStillAuthorized(lease)) throw ABORT_INVALIDATED
          if (!cur || cur.v !== spec.expectedVersion || cur.enrollmentId !== enrollmentId || registeredAtMs <= cur.registeredAtMs) throw ABORT_CONFLICT
        } else if (raw !== undefined) {
          if (typeof raw !== 'string') throw ABORT_CONFLICT
          const cur = await openPushRecord(raw, deps.ownerUid, lease.keys.key, safeNow())
          if (!isStillAuthorized(lease)) throw ABORT_INVALIDATED
          const allowed = spec.targetVersion === 2 ? (cur?.v === 1 || cur?.v === 2) : cur?.v === 1
          if (!cur || !allowed || registeredAtMs <= cur.registeredAtMs) throw ABORT_CONFLICT
        }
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
        const record = await openPushRecord(raw, deps.ownerUid, lease.keys.key, safeNow())
        if (!isStillAuthorized(lease)) throw ABORT_INVALIDATED
        if (record && record.enrollmentId === ackId) tx.update({ nativePushV1: deps.profileStore.deleteSentinel() })
      })
    } catch {}
  }

  function runOff(initB: Binding): Promise<'ok' | 'failed' | 'stale'> {
    invalidateWork()
    const B: Binding = { g: workEpoch, doc: initB.doc, bridge: initB.bridge, auth: initB.auth, user: initB.user }
    const entry: PendingStop = { B, awaiting: true, id: null }
    stop = entry
    const disableP = callDisable(B.bridge)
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
        const statusReply = await callStatus(B.bridge)
        if (!live(B) || 'error' in statusReply) return
        if (statusReply.state === 'denied') { busy = false; handedOff = true; await runOff(B); return }
        if (statusReply.state === 'off' || statusReply.mode === 'v1') cancelActiveTap()
        if (statusReply.state !== 'ready') return
        const lease = captureAuthorized(B)
        if (!lease) return
        const refReply = await callRefresh(B.bridge)
        if (!live(B)) return
        if ('error' in refReply) {
          if (refReply.error === 'denied') {
            const re = await callStatus(B.bridge)
            if (live(B) && !('error' in re) && re.state === 'denied') { busy = false; handedOff = true; await runOff(B) }
          }
          return
        }
        if (!isStillAuthorized(lease)) return
        const tuple = refReply.tuple, expectedVersion: 1 | 2 = tuple.mode === 'v2' ? 2 : 1
        const baseline = await readBaselineField(lease)
        if (!isStillAuthorized(lease) || !baseline || baseline.kind !== 'valid' || baseline.record.v !== expectedVersion || baseline.record.enrollmentId !== tuple.enrollmentId || tuple.registeredAtMs <= baseline.record.registeredAtMs) return
        const input: PushRecordInput =
          baseline.record.v === 2
            ? { v: 2, uid: deps.ownerUid, enrollmentId: tuple.enrollmentId, registeredAtMs: tuple.registeredAtMs, token: tuple.token, alertKey: baseline.record.alertKey }
            : { v: 1, uid: deps.ownerUid, enrollmentId: tuple.enrollmentId, registeredAtMs: tuple.registeredAtMs, token: tuple.token }
        await commitSlotWrite(lease, { kind: 'refresh', expectedVersion, baselineRaw: baseline.raw, input })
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
      const B = lease.B, statusReply = await callStatus(B.bridge)
      if (!live(B)) return null
      if (!('error' in statusReply) && statusReply.state === 'denied') { claimed = false; return await offFromOn(B) }
      if (!isStillAuthorized(lease)) return null
      if ('error' in statusReply) return PUSH_MESSAGES.enrollmentUnconfirmed
      if (statusReply.state !== 'off') return PUSH_MESSAGES.runOffFirst
      const baseline = await readBaselineField(lease)
      if (!isStillAuthorized(lease)) return null
      if (!baseline || baseline.kind === 'invalid') return PUSH_MESSAGES.enrollmentUnconfirmed
      if (B.bridge.version === 1 && baseline.kind === 'valid' && baseline.record.v === 2) return PUSH_MESSAGES.updateAppToReplaceSealed
      const enableReply = await callEnable(B.bridge)
      if (!live(B)) return null
      if ('error' in enableReply) {
        if (enableReply.error === 'denied' || enableReply.error === 'busy') {
          const re = await callStatus(B.bridge)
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
      if (baseline.kind === 'valid' && enableReply.tuple.registeredAtMs <= baseline.record.registeredAtMs) return PUSH_MESSAGES.enrollmentUnconfirmed
      const input: PushRecordInput =
        enableReply.v === 2
          ? { v: 2, uid: deps.ownerUid, enrollmentId: enableReply.tuple.enrollmentId, registeredAtMs: enableReply.tuple.registeredAtMs, token: enableReply.tuple.token, alertKey: enableReply.tuple.alertKey }
          : { v: 1, uid: deps.ownerUid, enrollmentId: enableReply.tuple.enrollmentId, registeredAtMs: enableReply.tuple.registeredAtMs, token: enableReply.tuple.token }
      const ok = await commitSlotWrite(lease, { kind: 'enable', targetVersion: enableReply.v, baselineRaw: baseline.raw, input })
      if (!isStillAuthorized(lease)) return null
      if (!ok) return PUSH_MESSAGES.enrollmentUnconfirmed
      stopFailedSticky = false
      return enableReply.v === 2 ? PUSH_MESSAGES.enrolledSealed : PUSH_MESSAGES.enrolled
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
      const statusReply = await callStatus(B.bridge)
      if (!live(B)) return null
      if ('error' in statusReply) return fmtStatus('unknown', 'unverified')
      let observedState: NativePushState | 'unknown' = statusReply.state, observedMode: NativePushMode | null = statusReply.mode
      if (observedState === 'denied') { claimed = false; return await offFromStatus(B) }
      if (observedState === 'off' || observedMode === 'v1') cancelActiveTap()
      const lease = captureAuthorized(B)
      if (!lease) return fmtStatus(observedState, 'unverified', { mode: observedMode })
      let tuple: NativePushV2RefreshTuple | null = null
      if (observedState === 'ready') {
        const refReply = await callRefresh(B.bridge)
        if (!live(B)) return null
        if (!('error' in refReply)) { if (!isStillAuthorized(lease)) return null; tuple = refReply.tuple; observedMode = tuple.mode }
        else if (refReply.error === 'denied') {
          const re = await callStatus(B.bridge)
          if (!live(B)) return null
          if (!('error' in re) && re.state === 'denied') { claimed = false; return await offFromStatus(B) }
          if (!isStillAuthorized(lease)) return null
          observedState = 'error' in re ? 'unknown' : re.state
          observedMode = 'error' in re ? null : re.mode
        } else if (!isStillAuthorized(lease)) return null
      }
      const baseline = await readBaselineField(lease)
      if (!isStillAuthorized(lease)) return null
      let match: PushAccountMatch = 'unverified', accountMode: NativePushMode | null = null
      if (baseline?.kind === 'absent') match = 'absent'
      else if (baseline?.kind === 'valid') {
        accountMode = baseline.record.v === 2 ? 'v2' : 'v1'
        match = tuple
          ? (accountMode === tuple.mode && baseline.record.enrollmentId === tuple.enrollmentId && baseline.record.token === tuple.token && baseline.record.registeredAtMs === tuple.registeredAtMs ? 'matched' : 'different')
          : 'Entry present, match unverified'
      }
      return fmtStatus(observedState, match, { mode: observedMode, accountMode })
    } catch { return claimed ? (B && live(B) ? fmtStatus('unknown', 'unverified') : null) : fmtStatus('unknown', 'unverified') }
    finally { if (claimed) { busy = false; pump() } }
  }

  // --- Tap handling (Section 5.6; mindPagePushV2 only, independent of token refresh) ---
  const safeNotebookReady = () => { try { return deps.notebookReady ? !!deps.notebookReady() : deps.pageReady() } catch { return false } }
  const safeLaunchDone = () => { try { return deps.launchDone ? !!deps.launchDone() : true } catch { return false } }
  const safeServerConfirmed = () => { try { return deps.serverConfirmed ? !!deps.serverConfirmed() : deps.pageReady() } catch { return false } }
  const safeServerCurrent = () => { try { return deps.serverCurrent ? !!deps.serverCurrent() : true } catch { return false } }
  const safePageVisible = () => { try { return deps.pageVisible ? !!deps.pageVisible() : true } catch { return false } }
  const canPostBadge = (): boolean =>
    !isDeparted() && !signOutStopInFlight && !signOutStopConfirmed && stop === null && !stopFailedSticky && safePageVisible() && safeServerCurrent()
  function flushBadge(): void {
    try {
      if (!badgeDirty || !badgeSource || !canPostBadge()) return
      const source = badgeSource
      const lease = captureAuthorized()
      if (!lease || lease.B.bridge.version !== 2) return
      let raw: unknown
      try {
        raw = source()
      } catch {
        badgeDirty = false
        return
      }
      if (raw === undefined) {
        if (badgeSource === source) dropBadgeSource()
        return
      }
      if (badgeSource !== source || raw === null) return
      if (!isValidBadgeCount(raw)) {
        badgeDirty = false
        return
      }
      if (!canPostBadge() || !isStillAuthorized(lease)) return
      badgeDirty = false
      void postBridge(lease.B.bridge, { op: 'badge', uid: deps.ownerUid, count: raw })
    } catch {}
  }
  const wakeBadge = (): void => {
    if (!badgeSource) return
    badgeDirty = true
    flushBadge()
  }
  function setBadgeSource(source?: () => unknown): void {
    try {
      if (isDeparted()) {
        dropBadgeSource()
        return
      }
      if (source === undefined) {
        wakeBadge()
        return
      }
      if (typeof source !== 'function') return
      badgeSource = source
      badgeDirty = true
      flushBadge()
    } catch {}
  }
  const safeHasBlocker = () => { try { return deps.hasDraftOrEditorOrModal ? !!deps.hasDraftOrEditorOrModal() : false } catch { return true } }
  const safeResolveTarget = (id: string): PushTapTargetResult => { try { return deps.resolveTapTarget ? deps.resolveTapTarget(id) : { kind: 'cancel' } } catch { return { kind: 'cancel' } } }
  const safeSelectTarget = (localId: string) => { try { return deps.selectTapTarget ? !!deps.selectTapTarget(localId) : false } catch { return false } }
  const safeServerCheck = () => { try { return deps.serverCheck ? Promise.resolve(deps.serverCheck()).then(Boolean, () => false) : Promise.resolve(false) } catch { return Promise.resolve(false) } }

  const isTapLive = (w: TapWait): boolean => {
    try {
      return activeTap === w && tapEpoch === w.epoch && live(w.B) && !deps.inBlockedLifecycle() &&
        !signOutStopInFlight && !(stop !== null && stop.awaiting) && tapCancelSeq === w.startCancelSeq
    } catch { return false }
  }
  const remainingTapMs = (w: TapWait): number => {
    const nowWall = safeNow(), nowMono = safeMonoNow()
    if (!Number.isFinite(nowWall) || !Number.isFinite(nowMono) || nowWall < w.tap.tappedAtMs || nowMono < w.pulledMono) return 0
    return Math.min(w.tap.expiresAtMs - nowWall, w.totalMonoDeadline - nowMono)
  }
  function armTapTimer(w: TapWait): void {
    clearT(w.timer); w.timer = undefined
    const rem = remainingTapMs(w)
    if (rem <= 0) { endTapWait(w); return }
    w.timer = setT(() => {
      w.timer = undefined
      if (activeTap !== w) return
      if (remainingTapMs(w) <= 0) endTapWait(w)
      else armTapTimer(w)
    }, rem)
  }
  function advanceTapWait(w: TapWait): void {
    if (activeTap !== w) return
    if (!isTapLive(w) || remainingTapMs(w) <= 0) { endTapWait(w); return }
    const ready = safeNotebookReady() && safeLaunchDone()
    if (!isTapLive(w) || safeHasBlocker() || remainingTapMs(w) <= 0) { endTapWait(w); return }
    if (!ready) return
    if (w.serverCheckState === 'idle') {
      const target = safeResolveTarget(w.tap.id)
      if (target.kind === 'cancel' || !isTapLive(w) || safeHasBlocker() || remainingTapMs(w) <= 0) { endTapWait(w); return }
      w.serverCheckState = 'pending'
      void safeServerCheck().then(
        ok => { if (activeTap !== w) return; if (!ok) { endTapWait(w); return }; w.serverCheckState = 'ok'; advanceTapWait(w) },
        () => { if (activeTap === w) endTapWait(w) },
      )
      return
    }
    if (!safeServerCurrent()) return
    const target = safeResolveTarget(w.tap.id)
    if (target.kind === 'cancel') { endTapWait(w); return }
    if (w.serverCheckState !== 'ok' || w.claiming || !safeServerConfirmed() || target.kind !== 'ready') return
    if (!isTapLive(w) || !safeServerConfirmed() || !safeServerCurrent() || safeHasBlocker() || remainingTapMs(w) <= 0) { endTapWait(w); return }
    w.claiming = true
    void callClaimTap(w.B.bridge, w.tap.tapId).then(
      reply => {
        if (activeTap !== w) return
        if ('error' in reply || !reply.claimed) { endTapWait(w); return }
        if (!isTapLive(w) || !safeNotebookReady() || !safeLaunchDone() || !safeServerConfirmed() || !safeServerCurrent() || safeHasBlocker() || remainingTapMs(w) <= 0) {
          endTapWait(w); return
        }
        const finalTarget = safeResolveTarget(w.tap.id)
        if (finalTarget.kind !== 'ready' || !isTapLive(w) || !safeNotebookReady() || !safeLaunchDone() || !safeServerConfirmed() || !safeServerCurrent() || safeHasBlocker() || remainingTapMs(w) <= 0) {
          endTapWait(w); return
        }
        endTapWait(w)
        safeSelectTarget(finalTarget.localId)
      },
      () => { if (activeTap === w) endTapWait(w) },
    )
  }
  function beginTapWait(B: Binding, tap: NativePushTap, startCancelSeq: number, pulledWall: number, pulledMono: number): void {
    const totalRem = tap.expiresAtMs - pulledWall
    if (!Number.isFinite(pulledWall) || !Number.isFinite(pulledMono) || totalRem <= 0) return
    const wait: TapWait = {
      epoch: ++tapEpoch, B, tap, startCancelSeq, pulledMono, totalMonoDeadline: pulledMono + totalRem,
      serverCheckState: 'idle', claiming: false, timer: undefined,
    }
    activeTap = wait
    armTapTimer(wait)
    if (activeTap === wait) advanceTapWait(wait)
  }
  const canStartTapPull = () => {
    try { return !isDeparted() && !signOutStopInFlight && !(stop !== null && stop.awaiting) && isBasicOwnerContext() && !deps.inBlockedLifecycle() && safeBridge()?.version === 2 }
    catch { return false }
  }
  function triggerTapPull(): Promise<void> {
    try {
      if (!canStartTapPull()) return Promise.resolve()
      const nextReq: TapPullReq = { cancelSeq: tapCancelSeq, blockedAtTrigger: safeHasBlocker(), deletedIds: null }
      if (tapPullInFlight) { if (!trailingPull) trailingPull = nextReq; return tapPullPromise ?? Promise.resolve() }
      tapPullInFlight = true
      let cur: TapPullReq | null = nextReq
      const p = (async () => {
        try {
          while (cur) {
            activePull = cur; cur = null
            if (!canStartTapPull()) return
            const B = captureBinding()
            if (!B || B.bridge.version !== 2) return
            const pullEpoch = tapPullEpoch
            const { reply, pulledWall, pulledMono } = await callTakeTap(B.bridge)
            const finished = activePull; activePull = null
            if (tapPullEpoch !== pullEpoch || !finished || !live(B) || deps.inBlockedLifecycle() || signOutStopInFlight || (stop !== null && stop.awaiting)) return
            if ('error' in reply) {
              if (reply.error === 'unavailable' || reply.error === 'denied' || reply.error === 'failed') cancelActiveTap()
            } else if (reply.tap !== null) {
              cancelActiveTap()
              const stale = finished.blockedAtTrigger || tapCancelSeq !== finished.cancelSeq || safeHasBlocker() || !!finished.deletedIds?.has(reply.tap.id)
              if (!stale) beginTapWait(B, reply.tap, finished.cancelSeq, pulledWall, pulledMono)
            }
            cur = trailingPull; trailingPull = null
          }
        } catch {} finally { activePull = null; trailingPull = null; tapPullInFlight = false; tapPullPromise = null }
      })()
      tapPullPromise = p
      return p
    } catch { return Promise.resolve() }
  }

  function pull(): Promise<void> {
    try { if (!isBasicOwnerContext() || deps.inBlockedLifecycle()) return Promise.resolve(); wantPull = true; return pump() ?? Promise.resolve() }
    catch { return Promise.resolve() }
  }
  function onSignOut(): void {
    try {
      dropBadgeSource()
      if (departed || signOutStopInFlight || signOutStopConfirmed) return
      invalidateWork()
      const bridge = safeBridge()
      if (!bridge || deps.confirmedUid() !== deps.ownerUid) return
      signOutStopInFlight = true
      void callDisable(bridge).then(r => { signOutStopInFlight = false; if (!('error' in r)) signOutStopConfirmed = true }, () => { signOutStopInFlight = false })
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
    isIdle: () => !busy && stop === null && !wantPull,
    enable, disableExplicit, status, pull, pullTap: triggerTapPull, setBadgeSource, onSignOut, invalidateWork,
    onPushChangeEvent: () => {
      triggerPull(true)
      wakeBadge()
    },
    onPushTapEvent: () => void triggerTapPull(),
    onPushBadgeEvent: wakeBadge,
    onKeysReady: (keys: KdfSessionKeys) => { try { if (seenReadyKeys.has(keys) || !isBasicOwnerContext() || keys.uid !== deps.ownerUid || deps.kdfCurrent() !== keys) return; seenReadyKeys.add(keys); if (!deps.inBlockedLifecycle()) wantPull = true; pump(); flushBadge() } catch {} },
    onPageReady: () => { try { if (activeTap) advanceTapWait(activeTap); flushBadge(); if (!isBasicOwnerContext() || !deps.pageReady() || lastPageReady) return; lastPageReady = true; if (!deps.inBlockedLifecycle()) wantPull = true; pump() } catch {} },
    onCurrentSnapshot: flushBadge,
    onTapStateChange: () => { try { if (activeTap) advanceTapWait(activeTap) } catch {} },
    onUserInput: noteTapCancel,
    onNavigation: noteTapCancel,
    onBlockerStateChange: noteTapCancel,
    onItemDeleted: (savedId: string | null | undefined) => {
      if (!savedId) return
      if (activeTap && activeTap.tap.id === savedId) cancelActiveTap()
      if (activePull) (activePull.deletedIds ??= new Set()).add(savedId)
      if (trailingPull) (trailingPull.deletedIds ??= new Set()).add(savedId)
    },
    onIngressStop: () => { tapPullEpoch++; activePull = null; trailingPull = null; cancelActiveTap() },
    onVisibleReturn: () => {
      triggerPull(false)
      void triggerTapPull()
      wakeBadge()
    },
    onFirstAuthResolved: (uid: string | null) => { try { if (!departed && uid !== deps.ownerUid) { dropBadgeSource(); invalidateWork(); const b = safeBridge(); if (b) void callDisable(b) } } catch {} },
    onAccountDeparture: () => { try { dropBadgeSource(); if (!departed) { invalidateWork(); const b = safeBridge(); if (b) void callDisable(b) } } catch {} },
    onPageDeparture: () => { departed = true; dropBadgeSource(); invalidateWork() },
  }
}
