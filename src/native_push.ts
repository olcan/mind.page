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
import type { HiddenIndex } from './hidden.js'
import {
  PUSH_BG_REFRESH_MAX_BUDGET_MS,
  isPlainRecord,
  resolveKnownStore,
  validateWatchedDoc,
  type BgObservedMutation,
  type BgReceipt,
  type BgReceiptSettlement,
  type BgRefreshOutcome,
  type BgRefreshReply,
  type BgTakeTargetReply,
  type BgWatchSubscribe,
} from './native_push_bg.js'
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
export type NativePushV2Op = NativePushV1Op | 'takeTap' | 'claimTap' | 'badge' | 'takeBackgroundTarget'
export type NativePushOp = NativePushV2Op
export type PushCommand = 'on' | 'off' | 'status' | 'invalid'
export type PushAccountMatch = 'matched' | 'different' | 'absent' | 'Entry present, match unverified' | 'unverified'
export type NativePushRequest =
  | { readonly op: NativePushV1Op | 'takeTap'; readonly uid: string }
  | { readonly op: 'claimTap'; readonly uid: string; readonly tapId: string }
  | { readonly op: 'badge'; readonly uid: string; readonly count: number }
  | { readonly op: 'takeBackgroundTarget'; readonly uid: string; readonly attemptId: string }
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
export type NativePushTakeBgTargetReply = BgTakeTargetReply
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
export function parseNativePushV2Reply(op: 'takeBackgroundTarget', reply: unknown, nowMs: number): NativePushTakeBgTargetReply
export function parseNativePushV2Reply(
  op: Exclude<NativePushV2Op, 'badge'>, reply: unknown, nowMs: number,
): NativePushV2StatusReply | NativePushV2EnableReply | NativePushV2RefreshReply | NativePushDisableReply | NativePushTakeTapReply | NativePushClaimTapReply | NativePushTakeBgTargetReply {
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
  if (op === 'takeBackgroundTarget') {
    const one = readPlainOwnData(reply, 1)
    if (!one || !hasOwn(one, 'id')) return MALFORMED
    if (one.id === null) return Object.freeze({ ok: true as const, id: null })
    return isValidPushItemId(one.id) ? Object.freeze({ ok: true as const, id: one.id }) : MALFORMED
  }
  return MALFORMED
}

export function parseBgRefreshArgs(
  attemptId: unknown,
  expiry: unknown,
  extraArgs: number,
  nowWall: number,
):
  | { readonly ok: true; readonly attemptId: string; readonly expiresAtMs: number; readonly budgetMs: number }
  | { readonly ok: false; readonly attemptId: string | null; readonly outcome: 'skip' | 'timeout' } {
  if (!isValidEnrollmentId(attemptId)) return Object.freeze({ ok: false as const, attemptId: null, outcome: 'skip' as const })
  if (extraArgs !== 0) return Object.freeze({ ok: false as const, attemptId, outcome: 'skip' as const })
  const exp = readPlainOwnData(expiry, 2)
  if (
    !exp ||
    typeof exp.expiresAtMs !== 'number' ||
    !Number.isSafeInteger(exp.expiresAtMs) ||
    exp.expiresAtMs <= 0 ||
    typeof exp.budgetMs !== 'number' ||
    !Number.isSafeInteger(exp.budgetMs) ||
    exp.budgetMs <= 0 ||
    exp.budgetMs > PUSH_BG_REFRESH_MAX_BUDGET_MS ||
    !Number.isFinite(nowWall)
  ) return Object.freeze({ ok: false as const, attemptId, outcome: 'skip' as const })
  if (nowWall >= exp.expiresAtMs) return Object.freeze({ ok: false as const, attemptId, outcome: 'timeout' as const })
  if (exp.expiresAtMs - nowWall > PUSH_BG_REFRESH_MAX_BUDGET_MS) return Object.freeze({ ok: false as const, attemptId, outcome: 'skip' as const })
  return Object.freeze({ ok: true as const, attemptId, expiresAtMs: exp.expiresAtMs, budgetMs: exp.budgetMs })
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
export const PUSH_TAP_CUE_REASONS = [
  'input',
  'mindbox',
  'mindbox_mismatch',
  'mindbox_launch',
  'mindbox_text',
  'editor',
  'dialog',
  'timeout',
  'unavailable',
  'check',
  'alerts_off',
  'sync_stopped',
] as const
export type PushTapCueReason = (typeof PUSH_TAP_CUE_REASONS)[number]
export type PushBlockerPurpose = 'tap' | 'background'
export type PushTapBlockerReason =
  | 'mindbox'
  | 'mindbox_mismatch'
  | 'mindbox_launch'
  | 'mindbox_text'
  | 'editor'
  | 'dialog'
export type PushTapCueState =
  | { readonly state: 'waiting'; readonly generation: number; readonly replaced: boolean }
  | { readonly state: 'cancelled'; readonly generation: number; readonly reason: PushTapCueReason | null }
  | { readonly state: 'interrupted'; readonly generation: number }
  | { readonly state: 'clear'; readonly generation: number }
export type PushTapCueObserver = (event: PushTapCueState) => void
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
  hasDraftOrEditorOrModal?: (purpose: PushBlockerPurpose) => boolean | PushTapBlockerReason | null; resolveTapTarget?: (savedId: string) => PushTapTargetResult; selectTapTarget?: (localId: string) => boolean
  onTapCue?: PushTapCueObserver
  pageHidden?: () => boolean; online?: () => boolean; syncActive?: () => boolean
  hasBackgroundBlocker?: () => boolean; latestReceipt?: () => BgReceipt
  hiddenIndex?: () => HiddenIndex; watchItemDoc?: BgWatchSubscribe
  rawEqual?: (a: unknown, b: unknown) => boolean
  isStoreVisibleOnOwner?: (savedId: string, storeId: string) => boolean
}

type Binding = { readonly g: number; readonly doc: object; readonly bridge: NativePushBridge; readonly auth: { readonly currentUser?: { readonly uid?: string } | null }; readonly user: { readonly uid?: string } }
type AuthLease = { readonly B: Binding; readonly kdfGen: number; readonly keys: KdfSessionKeys }
type BaselineField = { readonly kind: 'absent'; readonly raw: undefined } | { readonly kind: 'valid'; readonly raw: string; readonly record: PushRecord } | { readonly kind: 'invalid' }
type PendingStop = { readonly B: Binding; readonly awaiting: boolean; readonly id: string | null }
type NormalizedStatus = { readonly ok: true; readonly state: NativePushState; readonly mode: NativePushMode | null } | PushReplyErr
type NormalizedEnable = { readonly ok: true; readonly v: 1; readonly tuple: NativePushTuple } | { readonly ok: true; readonly v: 2; readonly tuple: NativePushV2EnableTuple } | PushReplyErr
type NormalizedRefresh = { readonly ok: true; readonly tuple: NativePushV2RefreshTuple } | PushReplyErr
type TapPullReq = {
  readonly cancelSeq: number; readonly blockedAtTrigger: boolean
  firstReason: PushTapCueReason | null | undefined; deletedIds: Set<string> | null
}
type TapWait = {
  readonly epoch: number; readonly B: Binding; readonly tap: NativePushTap; readonly startCancelSeq: number
  readonly pulledMono: number; readonly totalMonoDeadline: number
  serverCheckState: 'idle' | 'pending' | 'ok'; claiming: boolean; timer: unknown | undefined
}
type TapTimeSample = { readonly kind: 'ok'; readonly remainingMs: number } | { readonly kind: 'expired' } | { readonly kind: 'invalid' }
type ResolvedTapTarget =
  | { readonly kind: 'ready'; readonly localId: string }
  | { readonly kind: 'missing' }
  | { readonly kind: 'cancel'; readonly unavailable: boolean }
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
  let tapCueGen = 0
  let tapCueActive = false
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

  const isTapBlockerReason = (v: unknown): v is PushTapBlockerReason =>
    v === 'mindbox' ||
    v === 'mindbox_mismatch' ||
    v === 'mindbox_launch' ||
    v === 'mindbox_text' ||
    v === 'editor' ||
    v === 'dialog'
  const emitTapCue = (
    next:
      | { readonly state: 'waiting'; readonly replaced: boolean }
      | { readonly state: 'cancelled'; readonly reason: PushTapCueReason | null }
      | { readonly state: 'interrupted' }
      | { readonly state: 'clear' },
  ): void => {
    if (next.state === 'clear') {
      if (!tapCueActive) return
      tapCueActive = false
    } else {
      tapCueActive = true
    }
    const generation = ++tapCueGen
    const event: PushTapCueState =
      next.state === 'waiting'
        ? Object.freeze({ state: 'waiting', generation, replaced: next.replaced })
        : next.state === 'cancelled'
          ? Object.freeze({ state: 'cancelled', generation, reason: next.reason })
          : next.state === 'interrupted'
            ? Object.freeze({ state: 'interrupted', generation })
            : Object.freeze({ state: 'clear', generation })
    if (!deps.onTapCue) return
    try { deps.onTapCue(event) } catch {}
  }
  const isOwnerDocBound = (B: Binding): boolean => {
    try {
      return !isDeparted() && !signOutStopInFlight && isBasicOwnerContext() &&
        deps.document() === B.doc && deps.auth() === B.auth &&
        B.auth.currentUser === B.user && B.user.uid === deps.ownerUid
    } catch { return false }
  }
  const clearTapWait = (wait: TapWait | null) => { if (!wait) return; clearT(wait.timer); wait.timer = undefined; if (activeTap === wait) activeTap = null }
  const detachTap = (wait?: TapWait): TapWait | null => {
    const target = wait === undefined ? activeTap : activeTap === wait ? wait : null
    if (wait === undefined || target !== null) tapEpoch++
    clearTapWait(target)
    return target
  }
  const finishTap = (reason: PushTapCueReason | null = null, wait?: TapWait): void => {
    const prev = detachTap(wait)
    if (prev) emitTapCue(isOwnerDocBound(prev.B) ? { state: 'cancelled', reason } : { state: 'clear' })
  }
  const notePullCancel = (reason: PushTapCueReason | null) => {
    if (activePull && activePull.firstReason === undefined) activePull.firstReason = reason
    if (trailingPull && trailingPull.firstReason === undefined) trailingPull.firstReason = reason
  }
  const noteTapCancel = () => {
    tapCancelSeq++
    notePullCancel('input')
    cancelBg('cancelled')
    if (activeTap) finishTap('input')
  }
  const dropBadgeSource = () => {
    badgeSource = null
    badgeDirty = false
  }
  const resetWorkState = () => {
    workEpoch++
    tapPullEpoch++
    activePull = null
    trailingPull = null
    cancelBg('cancelled')
    wantPull = false
    stop = null
    seenReadyKeys = new WeakSet()
  }
  const invalidateWorkForStop = () => {
    resetWorkState()
    finishTap(null)
  }
  const invalidateWork = () => {
    resetWorkState()
    detachTap()
    emitTapCue({ state: 'clear' })
  }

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
  async function callTakeBackgroundTarget(bridge: NativePushBridge, attemptId: string): Promise<NativePushTakeBgTargetReply> {
    if (bridge.version !== 2 || !isValidEnrollmentId(attemptId)) return MALFORMED
    const r = await postBridge(bridge, { op: 'takeBackgroundTarget', uid: deps.ownerUid, attemptId })
    return r.ok ? parseNativePushV2Reply('takeBackgroundTarget', r.raw, safeNow()) : MALFORMED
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
    invalidateWorkForStop()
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
    cancelBg('cancelled')
    return (async () => {
      let handedOff = false
      try {
        const statusReply = await callStatus(B.bridge)
        if (!live(B) || 'error' in statusReply) return
        if (statusReply.state === 'denied') { busy = false; handedOff = true; await runOff(B); return }
        if (statusReply.state === 'off') finishTap('alerts_off')
        else if (statusReply.mode === 'v1') finishTap(null)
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
      cancelBg('cancelled')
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
      cancelBg('cancelled')
      const statusReply = await callStatus(B.bridge)
      if (!live(B)) return null
      if ('error' in statusReply) return fmtStatus('unknown', 'unverified')
      let observedState: NativePushState | 'unknown' = statusReply.state, observedMode: NativePushMode | null = statusReply.mode
      if (observedState === 'denied') { claimed = false; return await offFromStatus(B) }
      if (observedState === 'off') finishTap('alerts_off')
      else if (observedMode === 'v1') finishTap(null)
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
  const safePageHidden = () => { try { return deps.pageHidden ? !!deps.pageHidden() : false } catch { return false } }
  const safeOnline = () => { try { return deps.online ? !!deps.online() : true } catch { return false } }
  const safeSyncActive = () => { try { return deps.syncActive ? !!deps.syncActive() : deps.pageReady() } catch { return false } }
  const safeHasBgBlocker = () => {
    try { return probeBlocker('background').blocked || (deps.hasBackgroundBlocker ? !!deps.hasBackgroundBlocker() : false) } catch { return true }
  }
  const safeLatestReceipt = (): BgReceipt => {
    try {
      const r = deps.latestReceipt?.()
      return typeof r?.n === 'number' && Number.isFinite(r.n) ? { n: r.n, current: !!r.current } : { n: 0, current: false }
    } catch { return { n: 0, current: false } }
  }
  const safeHiddenIndex = (): HiddenIndex | null => {
    try { return deps.hiddenIndex ? deps.hiddenIndex() : null } catch { return null }
  }
  const safeRawEqual = (a: unknown, b: unknown) => {
    try { return deps.rawEqual ? !!deps.rawEqual(a, b) : Object.is(a, b) } catch { return false }
  }
  const safeStoreVisible = (savedId: string, storeId: string) => {
    try { return deps.isStoreVisibleOnOwner ? !!deps.isStoreVisibleOnOwner(savedId, storeId) : true } catch { return false }
  }
  const hasControlOrTap = () =>
    isDeparted() || busy || stop !== null || stopFailedSticky || signOutStopInFlight || signOutStopConfirmed ||
    activeTap !== null || tapPullInFlight || activePull !== null || trailingPull !== null

  type BgWatch = { docId: string; hidden: boolean; valid: boolean; raw: Record<string, unknown> | undefined; unsub: (() => void) | null; closed: boolean }
  type BgSlot = { receiptN: number; raw: Record<string, unknown>; storeName?: string }
  type BgRun = {
    attemptId: string; lease: AuthLease; admittedN: number; startWall: number; startMono: number
    expiresAtMs: number; monoDeadline: number; resolve: (r: BgRefreshReply) => void
    phase: 'taking' | 'watching' | 'in_sync' | 'apply' | 'done'
    targetId: string | null; storeId: string | null; watches: BgWatch[]; pending: number
    targetObs: BgSlot | null; storeObs: BgSlot | null; targetInvalidN: number; storeInvalidN: number
    failed: boolean; settledN: number; latestConfirmed: boolean; timer: unknown | undefined
  }
  let activeBg: BgRun | null = null
  let globalSettledN = 0
  let globalSettledConfirmed = false
  const bgReply = (attemptId: string | null, outcome: BgRefreshOutcome): BgRefreshReply => Object.freeze({ attemptId, outcome })
  const bgRemaining = (r: BgRun) => {
    const w = safeNow()
    const m = safeMonoNow()
    return !Number.isFinite(w) || !Number.isFinite(m) || w < r.startWall || m < r.startMono ? 0 : Math.min(r.expiresAtMs - w, r.monoDeadline - m)
  }
  const closeBgWatch = (w: BgWatch) => {
    w.closed = true
    const fn = w.unsub
    w.unsub = null
    if (fn) try { fn() } catch {}
  }
  // Single centralized exit: deadline checked last so timeout always wins at expiry.
  const finishBg = (r: BgRun, outcome: BgRefreshOutcome) => {
    if (r.phase === 'done') return
    const finalOutcome: BgRefreshOutcome = bgRemaining(r) <= 0 ? 'timeout' : outcome
    r.phase = 'done'
    if (activeBg === r) activeBg = null
    clearT(r.timer)
    r.timer = undefined
    for (const w of r.watches) {
      closeBgWatch(w)
      w.raw = undefined
    }
    r.watches.length = 0
    r.targetObs = null
    r.storeObs = null
    r.resolve(bgReply(r.attemptId, finalOutcome))
  }
  const cancelBg = (outcome: 'cancelled' | 'skip' = 'cancelled') => { if (activeBg) finishBg(activeBg, outcome) }
  const isBgObserving = () => activeBg !== null && activeBg.phase !== 'taking' && activeBg.phase !== 'done'
  const isWatchingBgDoc = (docId: string) =>
    isBgObserving() && (docId === activeBg!.targetId || (activeBg!.storeId !== null && docId === activeBg!.storeId))
  const invalidateBgSlot = (docId: string, receiptN: number) => {
    if (!isBgObserving() || !activeBg || receiptN <= activeBg.admittedN) return
    if (docId === activeBg.targetId && receiptN > activeBg.targetInvalidN) {
      activeBg.targetInvalidN = receiptN
      activeBg.targetObs = null
    } else if (activeBg.storeId !== null && docId === activeBg.storeId && receiptN > activeBg.storeInvalidN) {
      activeBg.storeInvalidN = receiptN
      activeBg.storeObs = null
    }
  }
  const armBgTimer = (r: BgRun) => {
    clearT(r.timer)
    r.timer = undefined
    const rem = bgRemaining(r)
    if (rem <= 0) return finishBg(r, 'timeout')
    r.timer = setT(() => {
      r.timer = undefined
      if (activeBg !== r || r.phase === 'done') return
      if (bgRemaining(r) <= 0) finishBg(r, 'timeout')
      else armBgTimer(r)
    }, rem)
  }
  const bgLive = (r: BgRun) =>
    isStillAuthorized(r.lease) && r.lease.B.bridge.version === 2 && safeLaunchDone() && safeNotebookReady() &&
    safePageHidden() && safeOnline() && safeSyncActive() && !hasControlOrTap()

  function tryCompleteBg(r: BgRun) {
    if (activeBg !== r || r.phase !== 'apply') return
    if (!bgLive(r)) return finishBg(r, 'cancelled')
    const latest = safeLatestReceipt()
    if (r.settledN < latest.n) {
      if (bgRemaining(r) <= 0) finishBg(r, 'timeout')
      return
    }
    if (r.failed) return finishBg(r, 'error')
    if (safeHasBgBlocker()) return finishBg(r, 'skip')
    if (!latest.current || !r.latestConfirmed || !safeServerConfirmed() || !safeServerCurrent()) return finishBg(r, 'skip')
    const tid = r.targetId
    const tw = r.watches[0]
    if (!tid || !tw?.valid || tw.raw === undefined || safeResolveTarget(tid).kind !== 'ready') return finishBg(r, 'skip')
    const sw = r.storeId !== null ? r.watches[1] : undefined
    if (r.storeId !== null && (!sw?.valid || sw.raw === undefined)) return finishBg(r, 'skip')
    const idx = safeHiddenIndex()
    if (r.storeId !== null) {
      const cur = idx ? resolveKnownStore(idx, tid, isValidPushItemId) : { kind: 'rejected' as const }
      if (cur.kind !== 'known' || cur.id !== r.storeId) return finishBg(r, 'skip')
    } else if (idx && resolveKnownStore(idx, tid, isValidPushItemId).kind === 'rejected') {
      return finishBg(r, 'skip')
    }
    const tobs = r.targetObs
    const targetOk =
      !!tobs && tobs.receiptN === r.targetInvalidN && tobs.receiptN > r.admittedN &&
      tobs.receiptN <= latest.n && safeRawEqual(tobs.raw, tw.raw)
    const sobs = r.storeObs
    const storeOk =
      !targetOk && r.storeId !== null && !!sw?.valid && sw.raw !== undefined &&
      !!sobs && sobs.receiptN === r.storeInvalidN && sobs.receiptN > r.admittedN &&
      sobs.receiptN <= latest.n && sobs.storeName === `global_store_${tid}` &&
      safeRawEqual(sobs.raw, sw.raw) && safeStoreVisible(tid, r.storeId)
    finishBg(r, targetOk || storeOk ? 'applied' : 'no_change')
  }

  function openBgWatches(r: BgRun, subscribe: BgWatchSubscribe) {
    const specs: Array<{ docId: string; hidden: boolean }> = [{ docId: r.targetId!, hidden: false }]
    if (r.storeId) specs.push({ docId: r.storeId, hidden: true })
    r.phase = 'watching'
    r.pending = specs.length
    for (const spec of specs) {
      if (activeBg !== r || r.phase !== 'watching') break
      if (!bgLive(r)) return finishBg(r, 'cancelled')
      if (safeHasBgBlocker()) return finishBg(r, 'skip')
      if (bgRemaining(r) <= 0) return finishBg(r, 'timeout')
      const w: BgWatch = { docId: spec.docId, hidden: spec.hidden, valid: false, raw: undefined, unsub: null, closed: false }
      r.watches.push(w)
      try {
        const unsub = subscribe(
          spec.docId,
          snap => {
            try {
              if (w.closed || activeBg !== r || r.phase !== 'watching') return
              if (!bgLive(r)) return finishBg(r, 'cancelled')
              if (safeHasBgBlocker()) return finishBg(r, 'skip')
              if (bgRemaining(r) <= 0) return finishBg(r, 'timeout')
              if (snap.fromCache || snap.hasPendingWrites) return
              closeBgWatch(w)
              const checked = validateWatchedDoc(snap, deps.ownerUid, w.hidden)
              w.valid = checked.valid
              w.raw = checked.valid ? checked.rawData : undefined
              r.pending--
              if (r.pending === 0) r.phase = 'in_sync'
            } catch {
              finishBg(r, 'error')
            }
          },
          () => { if (!w.closed && activeBg === r && r.phase === 'watching') finishBg(r, 'error') },
        )
        if (w.closed || activeBg !== r) try { unsub() } catch {}
        else w.unsub = unsub
      } catch {
        return finishBg(r, 'error')
      }
    }
  }

  function runBackgroundRefresh(attemptId: unknown, expiry: unknown, extraArgs = 0): Promise<BgRefreshReply> {
    try {
      const startWall = safeNow()
      const startMono = safeMonoNow()
      const parsed = parseBgRefreshArgs(attemptId, expiry, extraArgs, startWall)
      if ('outcome' in parsed) return Promise.resolve(bgReply(parsed.attemptId, parsed.outcome))
      if (activeBg !== null || !Number.isFinite(startMono)) return Promise.resolve(bgReply(parsed.attemptId, 'skip'))
      const subscribe = deps.watchItemDoc
      const lease = typeof subscribe === 'function' ? captureAuthorized() : null
      if (!lease || lease.B.bridge.version !== 2 || !safeLaunchDone() || !safeNotebookReady() || !safePageHidden() || !safeOnline() || !safeSyncActive() || hasControlOrTap() || safeHasBgBlocker()) {
        return Promise.resolve(bgReply(parsed.attemptId, 'skip'))
      }
      const nowW = safeNow()
      const nowM = safeMonoNow()
      const monoDeadline = startMono + Math.min(parsed.budgetMs, parsed.expiresAtMs - startWall)
      if (!Number.isFinite(nowW) || !Number.isFinite(nowM) || nowW < startWall || nowM < startMono || Math.min(parsed.expiresAtMs - nowW, monoDeadline - nowM) <= 0) {
        return Promise.resolve(bgReply(parsed.attemptId, 'timeout'))
      }
      return new Promise<BgRefreshReply>(resolve => {
        const r: BgRun = {
          attemptId: parsed.attemptId, lease, admittedN: 0, startWall, startMono,
          expiresAtMs: parsed.expiresAtMs, monoDeadline, resolve,
          phase: 'taking', targetId: null, storeId: null, watches: [], pending: 0,
          targetObs: null, storeObs: null, targetInvalidN: 0, storeInvalidN: 0,
          failed: false, settledN: 0, latestConfirmed: false, timer: undefined,
        }
        activeBg = r
        armBgTimer(r)
        if (activeBg !== r || r.phase !== 'taking') return
        void callTakeBackgroundTarget(lease.B.bridge, parsed.attemptId).then(
          reply => {
            try {
              if (activeBg !== r || r.phase !== 'taking') return
              if ('error' in reply) {
                if (reply.error === 'cancelled') return finishBg(r, 'cancelled')
                if (reply.error === 'denied' || reply.error === 'busy' || reply.error === 'unavailable') return finishBg(r, 'skip')
                return finishBg(r, 'error')
              }
              if (reply.id === null) return finishBg(r, 'skip')
              if (!isValidPushItemId(reply.id)) return finishBg(r, 'error')
              if (!bgLive(r)) return finishBg(r, 'cancelled')
              if (safeHasBgBlocker()) return finishBg(r, 'skip')
              const idx = safeHiddenIndex()
              let storeId: string | null = null
              if (idx) {
                const s = resolveKnownStore(idx, reply.id, isValidPushItemId)
                if (s.kind === 'rejected') return finishBg(r, 'skip')
                storeId = s.kind === 'known' ? s.id : null
              }
              if (bgRemaining(r) <= 0) return finishBg(r, 'timeout')
              // Credit starts at validated target handoff, immediately before watches open.
              const handoff = safeLatestReceipt()
              const initConfirmed =
                globalSettledN >= handoff.n
                  ? globalSettledConfirmed
                  : handoff.current && safeServerConfirmed() && safeServerCurrent()
              r.targetId = reply.id
              r.storeId = storeId
              r.admittedN = handoff.n
              r.targetInvalidN = handoff.n
              r.storeInvalidN = handoff.n
              r.latestConfirmed = initConfirmed
              r.settledN = Math.max(globalSettledN, initConfirmed ? handoff.n : 0)
              openBgWatches(r, subscribe!)
            } catch {
              finishBg(r, 'error')
            }
          },
          () => { if (activeBg === r && r.phase === 'taking') finishBg(r, 'error') },
        )
      })
    } catch {
      return Promise.resolve(bgReply(isValidEnrollmentId(attemptId) ? attemptId : null, 'error'))
    }
  }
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
  const probeBlocker = (purpose: PushBlockerPurpose = 'tap'): { readonly blocked: boolean; readonly reason: PushTapBlockerReason | null } => {
    try {
      if (!deps.hasDraftOrEditorOrModal) return { blocked: false, reason: null }
      const v = deps.hasDraftOrEditorOrModal(purpose)
      if (!v) return { blocked: false, reason: null }
      return { blocked: true, reason: isTapBlockerReason(v) ? v : null }
    } catch {
      return { blocked: true, reason: null }
    }
  }
  const safeResolveTarget = (id: string): ResolvedTapTarget => {
    try {
      if (!deps.resolveTapTarget) return { kind: 'cancel', unavailable: false }
      const r = deps.resolveTapTarget(id)
      if (r?.kind === 'ready' && typeof r.localId === 'string') return r
      if (r?.kind === 'missing') return r
      if (r?.kind === 'cancel') return { kind: 'cancel', unavailable: true }
      return { kind: 'cancel', unavailable: false }
    } catch {
      return { kind: 'cancel', unavailable: false }
    }
  }
  const safeSelectTarget = (localId: string) => { try { return deps.selectTapTarget ? !!deps.selectTapTarget(localId) : false } catch { return false } }
  const safeServerCheck = () => { try { return deps.serverCheck ? Promise.resolve(deps.serverCheck()).then(Boolean, () => false) : Promise.resolve(false) } catch { return Promise.resolve(false) } }

  const isTapLive = (w: TapWait): boolean => {
    try {
      return activeTap === w && tapEpoch === w.epoch && live(w.B) && !deps.inBlockedLifecycle() &&
        !signOutStopInFlight && !(stop !== null && stop.awaiting) && tapCancelSeq === w.startCancelSeq
    } catch { return false }
  }
  const sampleTapTime = (w: TapWait): TapTimeSample => {
    const nowWall = safeNow(), nowMono = safeMonoNow()
    if (!Number.isFinite(nowWall) || !Number.isFinite(nowMono) || nowWall < w.tap.tappedAtMs || nowMono < w.pulledMono) {
      return { kind: 'invalid' }
    }
    const remainingMs = Math.min(w.tap.expiresAtMs - nowWall, w.totalMonoDeadline - nowMono)
    return remainingMs <= 0 ? { kind: 'expired' } : { kind: 'ok', remainingMs }
  }
  const checkTapTime = (w: TapWait): boolean => {
    const time = sampleTapTime(w)
    if (time.kind === 'ok') return true
    finishTap(time.kind === 'expired' ? 'timeout' : null, w)
    return false
  }
  const checkTapGuards = (w: TapWait, extraOk?: () => boolean): boolean => {
    if (!isTapLive(w) || (extraOk && !extraOk())) { finishTap(null, w); return false }
    const blocker = probeBlocker()
    if (blocker.blocked) { finishTap(blocker.reason, w); return false }
    return checkTapTime(w)
  }
  function armTapTimer(w: TapWait): void {
    clearT(w.timer); w.timer = undefined
    const time = sampleTapTime(w)
    if (time.kind !== 'ok') { finishTap(time.kind === 'expired' ? 'timeout' : null, w); return }
    w.timer = setT(() => {
      w.timer = undefined
      if (activeTap !== w) return
      const nowSample = sampleTapTime(w)
      if (nowSample.kind !== 'ok') finishTap(nowSample.kind === 'expired' ? 'timeout' : null, w)
      else armTapTimer(w)
    }, time.remainingMs)
  }
  function advanceTapWait(w: TapWait): void {
    if (activeTap !== w) return
    if (!isTapLive(w)) { finishTap(null, w); return }
    if (!checkTapTime(w)) return
    const ready = safeNotebookReady() && safeLaunchDone()
    if (!checkTapGuards(w)) return
    if (!ready) return
    if (w.serverCheckState === 'idle') {
      const target = safeResolveTarget(w.tap.id)
      if (target.kind === 'cancel') { finishTap(target.unavailable ? 'unavailable' : null, w); return }
      if (!checkTapGuards(w)) return
      w.serverCheckState = 'pending'
      void safeServerCheck().then(
        ok => {
          if (activeTap !== w) return
          if (!ok) {
            if (!isTapLive(w)) { finishTap(null, w); return }
            if (!checkTapTime(w)) return
            finishTap('check', w)
            return
          }
          w.serverCheckState = 'ok'
          advanceTapWait(w)
        },
        () => { if (activeTap === w) finishTap('check', w) },
      )
      return
    }
    if (!safeServerCurrent()) return
    const target = safeResolveTarget(w.tap.id)
    if (target.kind === 'cancel') { finishTap(target.unavailable ? 'unavailable' : null, w); return }
    if (w.serverCheckState !== 'ok' || w.claiming || !safeServerConfirmed() || target.kind !== 'ready') return
    if (!checkTapGuards(w, () => safeServerConfirmed() && safeServerCurrent())) return
    w.claiming = true
    const finalReady = () => safeNotebookReady() && safeLaunchDone() && safeServerConfirmed() && safeServerCurrent()
    void callClaimTap(w.B.bridge, w.tap.tapId).then(
      reply => {
        if (activeTap !== w) return
        if ('error' in reply || !reply.claimed) {
          if (!isTapLive(w)) { finishTap(null, w); return }
          if (!checkTapTime(w)) return
          finishTap(null, w)
          return
        }
        if (!checkTapGuards(w, finalReady)) return
        const finalTarget = safeResolveTarget(w.tap.id)
        if (finalTarget.kind !== 'ready') {
          finishTap(finalTarget.kind === 'cancel' && finalTarget.unavailable ? 'unavailable' : null, w)
          return
        }
        if (!checkTapGuards(w, finalReady)) return
        detachTap(w)
        const selected = safeSelectTarget(finalTarget.localId)
        emitTapCue(selected || !live(w.B) ? { state: 'clear' } : { state: 'interrupted' })
      },
      () => { if (activeTap === w) finishTap(null, w) },
    )
  }
  function beginTapWait(B: Binding, tap: NativePushTap, startCancelSeq: number, pulledWall: number, pulledMono: number, replaced: boolean): void {
    const totalRem = tap.expiresAtMs - pulledWall
    if (!Number.isFinite(pulledWall) || !Number.isFinite(pulledMono) || totalRem <= 0) {
      emitTapCue({ state: 'cancelled', reason: !Number.isFinite(pulledWall) || !Number.isFinite(pulledMono) ? null : 'timeout' })
      return
    }
    cancelBg('cancelled')
    const wait: TapWait = {
      epoch: ++tapEpoch, B, tap, startCancelSeq, pulledMono, totalMonoDeadline: pulledMono + totalRem,
      serverCheckState: 'idle', claiming: false, timer: undefined,
    }
    activeTap = wait
    armTapTimer(wait)
    if (activeTap === wait) advanceTapWait(wait)
    if (activeTap === wait) emitTapCue({ state: 'waiting', replaced })
  }
  const canStartTapPull = () => {
    try { return !isDeparted() && !signOutStopInFlight && !(stop !== null && stop.awaiting) && isBasicOwnerContext() && !deps.inBlockedLifecycle() && safeBridge()?.version === 2 }
    catch { return false }
  }
  function triggerTapPull(): Promise<void> {
    try {
      cancelBg('cancelled')
      if (!canStartTapPull()) return Promise.resolve()
      const cancelSeq = tapCancelSeq
      const initBlocker = probeBlocker()
      const nextReq: TapPullReq = {
        cancelSeq,
        blockedAtTrigger: initBlocker.blocked,
        firstReason: initBlocker.blocked ? initBlocker.reason : undefined,
        deletedIds: null,
      }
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
            if (tapPullEpoch !== pullEpoch || !finished || !live(B) || signOutStopInFlight || (stop !== null && stop.awaiting)) return
            if (deps.inBlockedLifecycle()) {
              if (!('error' in reply) && reply.tap !== null) {
                detachTap()
                emitTapCue({ state: 'cancelled', reason: null })
              }
              return
            }
            if ('error' in reply) {
              if (reply.error === 'unavailable' || reply.error === 'denied' || reply.error === 'failed') finishTap(null)
            } else if (reply.tap !== null) {
              const displaced = activeTap !== null && isTapLive(activeTap) && sampleTapTime(activeTap).kind === 'ok'
              detachTap()
              if (finished.blockedAtTrigger || tapCancelSeq !== finished.cancelSeq) {
                emitTapCue({ state: 'cancelled', reason: finished.firstReason ?? null })
              } else {
                const blockerNow = probeBlocker()
                if (blockerNow.blocked) {
                  emitTapCue({ state: 'cancelled', reason: blockerNow.reason })
                } else if (finished.deletedIds?.has(reply.tap.id)) {
                  emitTapCue({ state: 'cancelled', reason: 'unavailable' })
                } else {
                  beginTapWait(B, reply.tap, finished.cancelSeq, pulledWall, pulledMono, displaced)
                }
              }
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
      if (departed || signOutStopInFlight || signOutStopConfirmed) { emitTapCue({ state: 'clear' }); return }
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
    runBackgroundRefresh,
    isBgObserving,
    isWatchingBgDoc,
    onSnapshotsInSync: () => {
      if (!activeBg || activeBg.phase !== 'in_sync') return
      if (bgRemaining(activeBg) <= 0) return finishBg(activeBg, 'timeout')
      activeBg.phase = 'apply'
      tryCompleteBg(activeBg)
    },
    onReceiptSettled: (s: BgReceiptSettlement) => {
      if (typeof s?.n === 'number' && Number.isFinite(s.n) && s.n >= globalSettledN) {
        globalSettledN = s.n
        globalSettledConfirmed = s.sealed && s.current && s.confirmed
      }
      if (!isBgObserving() || !activeBg) return
      if (s.n > activeBg.admittedN && !s.sealed) activeBg.failed = true
      if (s.n >= activeBg.settledN) {
        activeBg.settledN = s.n
        activeBg.latestConfirmed = s.sealed && s.current && s.confirmed
      }
      if (activeBg.phase === 'apply') tryCompleteBg(activeBg)
    },
    onObservedReceiptChange: invalidateBgSlot,
    onObservedMutation: (m: BgObservedMutation) => {
      if (!isBgObserving() || !activeBg || m.receiptN <= activeBg.admittedN || !isPlainRecord(m.rawData)) return
      if (m.docId === activeBg.targetId && m.kind === 'visible' && m.receiptN >= activeBg.targetInvalidN) {
        activeBg.targetInvalidN = m.receiptN
        activeBg.targetObs = { receiptN: m.receiptN, raw: m.rawData }
      } else if (activeBg.storeId !== null && m.docId === activeBg.storeId && m.kind === 'hidden' && m.receiptN >= activeBg.storeInvalidN) {
        activeBg.storeInvalidN = m.receiptN
        activeBg.storeObs = { receiptN: m.receiptN, raw: m.rawData, storeName: m.storeName }
      }
    },
    onObservedRemoval: (docId: string, receiptN: number) => {
      if (!isBgObserving() || !activeBg) return
      const cur = docId === activeBg.targetId ? activeBg.targetInvalidN : docId === activeBg.storeId ? activeBg.storeInvalidN : 0
      invalidateBgSlot(docId, Math.max(receiptN, cur + 1))
    },
    onVisibilityChange: () => { if (!safePageHidden()) cancelBg('cancelled') },
    onOffline: () => cancelBg('cancelled'),
    onPushTapEvent: () => {
      cancelBg('cancelled')
      void triggerTapPull()
    },
    onPushBadgeEvent: wakeBadge,
    onKeysReady: (keys: KdfSessionKeys) => { try { if (seenReadyKeys.has(keys) || !isBasicOwnerContext() || keys.uid !== deps.ownerUid || deps.kdfCurrent() !== keys) return; seenReadyKeys.add(keys); if (!deps.inBlockedLifecycle()) wantPull = true; pump(); flushBadge() } catch {} },
    onPageReady: () => { try { if (activeTap) advanceTapWait(activeTap); flushBadge(); if (!isBasicOwnerContext() || !deps.pageReady() || lastPageReady) return; lastPageReady = true; if (!deps.inBlockedLifecycle()) wantPull = true; pump() } catch {} },
    onCurrentSnapshot: flushBadge,
    onTapStateChange: () => { try { if (activeTap) advanceTapWait(activeTap) } catch {} },
    onUserInput: noteTapCancel,
    onNavigation: noteTapCancel,
    onBlockerStateChange: (reason?: PushTapBlockerReason) => {
      const r: PushTapCueReason | null = isTapBlockerReason(reason) ? reason : null
      tapCancelSeq++
      notePullCancel(r)
      cancelBg('skip')
      if (activeTap) finishTap(r)
    },
    onItemDeleted: (savedId: string | null | undefined) => {
      if (!savedId) return
      if (isWatchingBgDoc(savedId)) {
        const cur = savedId === activeBg!.targetId ? activeBg!.targetInvalidN : activeBg!.storeInvalidN
        invalidateBgSlot(savedId, Math.max(safeLatestReceipt().n, cur + 1))
      }
      if (activeTap && activeTap.tap.id === savedId) finishTap('unavailable')
      if (activePull) (activePull.deletedIds ??= new Set()).add(savedId)
      if (trailingPull) (trailingPull.deletedIds ??= new Set()).add(savedId)
    },
    onIngressStop: () => { tapPullEpoch++; activePull = null; trailingPull = null; cancelBg('cancelled'); finishTap('sync_stopped') },
    onVisibleReturn: () => {
      if (activeTap) {
        if (!isTapLive(activeTap)) finishTap(null, activeTap)
        else checkTapTime(activeTap)
      }
      cancelBg('cancelled')
      triggerPull(false)
      void triggerTapPull()
      wakeBadge()
    },
    onFirstAuthResolved: (uid: string | null) => { try { if (!departed && uid !== deps.ownerUid) { dropBadgeSource(); invalidateWork(); const b = safeBridge(); if (b) void callDisable(b) } } catch {} },
    onAccountDeparture: () => { try { dropBadgeSource(); if (!departed) { invalidateWork(); const b = safeBridge(); if (b) void callDisable(b) } } catch {} },
    onPageDeparture: () => { departed = true; dropBadgeSource(); invalidateWork() },
  }
}
