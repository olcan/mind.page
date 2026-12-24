// Stage-one URL-driven sign-in trial (?signin=popup|own-popup|redirect) and startup-state helpers.
import { isLanePort } from './e2e_lanes.js'
// @ts-ignore plain esm shared with the node server (see src/tag_rename.ts)
import { isSharedOrigin } from './host.js'

const PUBLIC_AUTH_HOSTS = ['mind.page', 'olcan.com', 'mindbox.io'] as const

export type SignInParamValue = 'popup' | 'own-popup' | 'redirect'
export type SignInTrial = 'own-popup' | 'redirect' | null
export type SignInConfig = { readonly authDomain: string; readonly trial: SignInTrial }
export type StartupAuthState = {
  readonly cachedUser: Record<string, unknown> | null
  readonly pendingSignIn: boolean
  readonly pendingRedirect: boolean
  readonly expectsAnonymous: boolean
}

// Resolved once before initializeApp and reused on tap (and /_signin_trial preview). Accepts only
// exact HTTPS default-port origins of mind.page, olcan.com and mindbox.io on non-fixed pages;
// non-shared emulators allow only the explicit redirect method override.
export function resolveSignInConfig(url: URL, defaultAuthDomain: string, usingEmulators: boolean): SignInConfig {
  const fallback: SignInConfig = Object.freeze({ authDomain: defaultAuthDomain, trial: null })
  const values = url.searchParams.getAll('signin')
  const param = values.length === 1 && (values[0] === 'popup' || values[0] === 'own-popup' || values[0] === 'redirect') ? values[0] : null
  if ((param !== 'own-popup' && param !== 'redirect') || isSharedOrigin(url.hostname) || url.searchParams.getAll('shared').some(Boolean)) {
    return fallback
  }
  if (!usingEmulators && url.protocol === 'https:' && url.port === '' && (PUBLIC_AUTH_HOSTS as readonly string[]).includes(url.hostname)) {
    return Object.freeze({ authDomain: url.hostname, trial: param })
  }
  if (usingEmulators && param === 'redirect') return Object.freeze({ authDomain: defaultAuthDomain, trial: 'redirect' })
  return fallback
}

// Sets or deletes only `signin` on the same origin, preserving scope, other params and fragment.
export function buildSignInTrialUrl(href: string, mode: SignInParamValue | null): string {
  const url = new URL(href)
  if (mode === null) url.searchParams.delete('signin')
  else url.searchParams.set('signin', mode)
  return url.toString()
}

export function safeAuthErrorCode(err: unknown): string | null {
  const code = (err as { code?: unknown } | null | undefined)?.code
  return typeof code === 'string' && /^auth\/[a-z0-9-]+$/.test(code) ? code : null
}

export function resolveStartupAuthState(cachedUserRaw: string | null, pendingMarker: string | null): StartupAuthState {
  const pendingSignIn = pendingMarker !== null
  let cachedUser: Record<string, unknown> | null = null
  if (cachedUserRaw !== null) {
    try {
      const parsed: unknown = JSON.parse(cachedUserRaw)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) cachedUser = parsed as Record<string, unknown>
    } catch {}
  }
  return Object.freeze({
    cachedUser,
    pendingSignIn,
    pendingRedirect: pendingMarker === 'redirect',
    expectsAnonymous: !pendingSignIn && cachedUser === null,
  })
}

export const NATIVE_AUTH_HANDLER = 'mindPageAuthV1'
export const NATIVE_AUTH_ERRORS = ['denied', 'busy', 'cancelled', 'unavailable', 'failed'] as const
export type NativeAuthErrorWord = (typeof NATIVE_AUTH_ERRORS)[number]
export const NATIVE_ID_TOKEN_MAX_LEN = 16_384
export type NativeAuthRequest = { readonly op: 'signIn' | 'cancel'; readonly id: string }
export type NativeAuthHandler = { postMessage: (message: NativeAuthRequest) => unknown }
export type NativeSignInReply =
  | { readonly ok: true; readonly idToken: string }
  | { readonly ok: false; readonly error: NativeAuthErrorWord | 'malformed' }

const NATIVE_PROD_ROOT = 'https://olcan.com/'
const NATIVE_LANE_ROOT_RE = /^http:\/\/(localhost|127\.0\.0\.1):(\d+)\/$/
const NATIVE_TOKEN_RE = /^[\x21-\x7e]+$/
const NATIVE_ERROR_SET = new Set<string>(NATIVE_AUTH_ERRORS)
const MALFORMED_NATIVE_REPLY: NativeSignInReply = Object.freeze({ ok: false, error: 'malformed' })
const NATIVE_FAILURE_COPY: Readonly<Record<NativeAuthErrorWord | 'malformed' | 'auth', string>> = Object.freeze({
  cancelled: 'Google sign-in was cancelled.',
  busy: 'A Google sign-in is already in progress.',
  unavailable: 'Google sign-in is currently unavailable.',
  denied: 'Google sign-in is not allowed on this page.',
  failed: 'MindPage could not sign you in to your Google account.',
  malformed: 'MindPage could not sign you in to your Google account.',
  auth: 'MindPage could not sign you in to your Google account.',
})

// Exact serialized root after stripping fragment: https://olcan.com/ or an exact loopback e2e lane root (even `/?` fails).
export function isAllowedNativeSignInUrl(href: string): boolean {
  if (typeof href !== 'string') return false
  const i = href.indexOf('#')
  const bare = i >= 0 ? href.slice(0, i) : href
  if (bare === NATIVE_PROD_ROOT) return true
  const m = NATIVE_LANE_ROOT_RE.exec(bare)
  return !!m && String(Number(m[2])) === m[2] && isLanePort(m[2])
}

export function getNativeAuthHandler(env: {
  href: string
  isTopLevel: boolean
  fixed?: boolean
  sharedOrigin?: boolean
  handler: unknown
}): NativeAuthHandler | null {
  if (!env.isTopLevel || env.fixed || env.sharedOrigin || !isAllowedNativeSignInUrl(env.href)) return null
  if (!env.handler || (typeof env.handler !== 'object' && typeof env.handler !== 'function')) return null
  return typeof (env.handler as { postMessage?: unknown }).postMessage === 'function' ? (env.handler as NativeAuthHandler) : null
}

export function readNativeAuthHandler(win: typeof window | undefined, fixed = false): NativeAuthHandler | null {
  if (!win) return null
  try {
    const handler = (win as unknown as { webkit?: { messageHandlers?: Record<string, unknown> } }).webkit?.messageHandlers?.[NATIVE_AUTH_HANDLER]
    return getNativeAuthHandler({ href: win.location.href, isTopLevel: win.self === win.top, fixed, sharedOrigin: isSharedOrigin(win.location.hostname), handler })
  } catch {
    return null
  }
}

export function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return value !== null && (typeof value === 'object' || typeof value === 'function') && typeof (value as { then?: unknown }).then === 'function'
}

export function parseNativeSignInReply(reply: unknown): NativeSignInReply {
  if (!reply || typeof reply !== 'object' || Array.isArray(reply)) return MALFORMED_NATIVE_REPLY
  const proto = Object.getPrototypeOf(reply)
  if (proto !== Object.prototype && proto !== null) return MALFORMED_NATIVE_REPLY
  const keys = Object.keys(reply)
  if (Reflect.ownKeys(reply).length !== 1 || keys.length !== 1) return MALFORMED_NATIVE_REPLY
  const desc = Object.getOwnPropertyDescriptor(reply, keys[0])
  if (!desc || !('value' in desc)) return MALFORMED_NATIVE_REPLY
  if (keys[0] === 'idToken') {
    const t = desc.value
    return typeof t === 'string' && t.length > 0 && t.length <= NATIVE_ID_TOKEN_MAX_LEN && NATIVE_TOKEN_RE.test(t)
      ? Object.freeze({ ok: true, idToken: t })
      : MALFORMED_NATIVE_REPLY
  }
  if (keys[0] === 'error' && typeof desc.value === 'string' && NATIVE_ERROR_SET.has(desc.value)) {
    return Object.freeze({ ok: false, error: desc.value as NativeAuthErrorWord })
  }
  return MALFORMED_NATIVE_REPLY
}

export function createNativeAuthId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID()
  const b = new Uint8Array(16)
  crypto.getRandomValues(b)
  b[6] = (b[6] & 0x0f) | 0x40
  b[8] = (b[8] & 0x3f) | 0x80
  const h = Array.from(b, v => v.toString(16).padStart(2, '0')).join('')
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`
}

export const nativeSignInFailureMessage = (reason: NativeAuthErrorWord | 'malformed' | 'auth'): string => NATIVE_FAILURE_COPY[reason]
