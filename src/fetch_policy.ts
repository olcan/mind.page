// Pure policy for the app's window.fetch wrapper (src/routes/index.svelte): decides whether a
// non-OK HTTP response should be returned unread instead of thrown with `.resp` and `.body`.
//
// Narrow version-specific boundary for @firebase/firestore@4.17.1 + @firebase/webchannel-wrapper@1.0.7
// (useFetchStreams: true): when an initial Listen or Write backchannel GET (RID=rpc, nonempty SID,
// literal AID=0 — before any Firestore message or write mutation has used the session) gets HTTP 400,
// the wrapper's throw leaves XhrIo status 0 and triggers 15-45 s of same-SID retries. Returning that
// unread 400 lets WebChannel close the brand-new SID and reopen immediately.
//
// Also holds the narrow @firebase/auth HTTP 400 invalidation boundary (`matchAuthRefusalTarget` +
// `maybePassThroughAuthRefusal`): only allowlisted session-invalidation codes on POST
// `/v1/accounts:lookup` or `/v1/token` pass through (with an in-memory freshness check on `/v1/token`).
// Everything else (non-400s, later channel frames, forward POSTs, quotas/5xx, sign-in endpoints,
// and all other URLs) stays thrown.

export const PROD_FIRESTORE_ORIGIN = 'https://firestore.googleapis.com'
export const EMULATOR_FIRESTORE_ORIGIN = 'http://127.0.0.1:8080'
export const PROD_IDENTITY_TOOLKIT_ORIGIN = 'https://identitytoolkit.googleapis.com'
export const PROD_SECURE_TOKEN_ORIGIN = 'https://securetoken.googleapis.com'
export const EMULATOR_AUTH_ORIGIN = 'http://127.0.0.1:9099'
export const AUTH_REFUSAL_MAX_BYTES = 8192

export type AuthRefusalEndpoint = 'lookup' | 'token'

const LOOKUP_REFUSAL_CODES = new Set(['TOKEN_EXPIRED', 'USER_DISABLED', 'USER_NOT_FOUND'])
const TOKEN_REFUSAL_CODES = new Set([...LOOKUP_REFUSAL_CODES, 'INVALID_REFRESH_TOKEN'])

const CHANNEL_PATHS = new Set([
  '/google.firestore.v1.Firestore/Listen/channel',
  '/google.firestore.v1.Firestore/Write/channel',
])

// Snapshot the target URL before awaiting fetch: a mutable URL object could change while Fetch is
// pending, and proxySecretFor reuses this same parsed snapshot. Restores the prior `input?.url ??
// String(input)` resolution (matching Request for URLs with custom stringification) and fails closed.
export function parseFetchTarget(input: unknown, baseHref: string): URL | null {
  try {
    const raw =
      typeof input === 'string' ? input : ((input as { url?: string | URL } | null | undefined)?.url ?? String(input))
    return new URL(raw, baseHref)
  } catch {
    return null
  }
}

// Resolve the effective HTTP method before awaiting fetch. Reads each method property once; only
// `undefined` is an absent override (matching Request, where `{ method: null }` becomes `"null"`).
export function resolveFetchMethod(input: unknown, init?: { method?: unknown } | null): string {
  try {
    const initMethod = init?.method
    if (initMethod !== undefined) return String(initMethod).toUpperCase()
    const inputMethod = (input as { method?: unknown } | null | undefined)?.method
    return typeof inputMethod === 'string' ? inputMethod.toUpperCase() : 'GET'
  } catch {
    return ''
  }
}

// True only for an HTTP 400 on an initial Firestore Listen/Write WebChannel backchannel GET
// (RID=rpc, nonempty SID, literal AID=0, non-terminate) against the single configured origin.
export function shouldPassThroughFetchError(
  target: URL | null,
  method: string,
  status: number,
  usingEmulators: boolean
): boolean {
  if (!target) return false
  if (status !== 400) return false
  if (method !== 'GET') return false
  if (target.username !== '' || target.password !== '') return false
  const configuredOrigin = usingEmulators ? EMULATOR_FIRESTORE_ORIGIN : PROD_FIRESTORE_ORIGIN
  if (target.origin !== configuredOrigin) return false
  if (!CHANNEL_PATHS.has(target.pathname)) return false
  const rids = target.searchParams.getAll('RID')
  if (rids.length !== 1 || rids[0] !== 'rpc') return false
  const sids = target.searchParams.getAll('SID')
  if (sids.length !== 1 || sids[0].length === 0) return false
  const aids = target.searchParams.getAll('AID')
  if (aids.length !== 1 || aids[0] !== '0') return false
  if (target.searchParams.getAll('TYPE').some(t => t.toLowerCase() === 'terminate')) return false
  return true
}

// Match POST to the exact configured Identity Toolkit accounts:lookup or Secure Token v1/token
// endpoints (never sign-in endpoints, wrong origin/scheme/port, credentials in URL, or /proxy/).
export function matchAuthRefusalTarget(
  target: URL | null,
  method: string,
  usingEmulators: boolean
): AuthRefusalEndpoint | null {
  if (!target || method !== 'POST') return null
  if (target.username !== '' || target.password !== '') return null
  if (usingEmulators) {
    if (target.origin !== EMULATOR_AUTH_ORIGIN) return null
    if (target.pathname === '/identitytoolkit.googleapis.com/v1/accounts:lookup') return 'lookup'
    if (target.pathname === '/securetoken.googleapis.com/v1/token') return 'token'
    return null
  }
  if (target.origin === PROD_IDENTITY_TOOLKIT_ORIGIN && target.pathname === '/v1/accounts:lookup') return 'lookup'
  if (target.origin === PROD_SECURE_TOKEN_ORIGIN && target.pathname === '/v1/token') return 'token'
  return null
}

// Ephemeral in-memory freshness check for /v1/token refusals. Deliberate startup exception: when no
// currentUser is installed yet (`currentRefreshToken === null`), a single nonempty request token
// passes so startup token invalidation clears the dead session. Once a user exists (including an
// empty string) or the value is undefined, it must match strictly.
export function isAuthRefreshTokenFresh(reqBody: unknown, currentRefreshToken: string | null | undefined): boolean {
  if (typeof reqBody !== 'string') return false
  const tokens = new URLSearchParams(reqBody).getAll('refresh_token')
  if (tokens.length !== 1 || !tokens[0]) return false
  if (currentRefreshToken === null) return true
  return typeof currentRefreshToken === 'string' && tokens[0] === currentRefreshToken
}

// Single-pass bounded reader + classifier for HTTP 400 answers from matchAuthRefusalTarget.
// Fills one 8 KiB buffer without cloning, initiates cancellation without awaiting on oversize/error,
// rejects needConfirmation payloads, enforces refresh_token freshness for /v1/token, and rebuilds
// the Response without stale content-encoding / content-length headers.
export async function maybePassThroughAuthRefusal(
  resp: Response,
  endpoint: AuthRefusalEndpoint,
  reqBody: unknown,
  getCurrentRefreshToken?: () => string | null | undefined
): Promise<Response | null> {
  if (resp.status !== 400) return null
  const contentLength = resp.headers.get('content-length')
  if (contentLength !== null && Number(contentLength) > AUTH_REFUSAL_MAX_BYTES) {
    void resp.body?.cancel().catch(() => {})
    return null
  }
  if (!resp.body) return null
  const reader = resp.body.getReader()
  const buf = new Uint8Array(AUTH_REFUSAL_MAX_BYTES)
  let offset = 0
  let cancelled = false
  const release = () => { try { reader.releaseLock() } catch {} }
  const cancel = () => { cancelled = true; void reader.cancel().catch(() => {}).finally(release) }
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value?.byteLength) continue
      if (offset + value.byteLength > AUTH_REFUSAL_MAX_BYTES) { cancel(); return null }
      buf.set(value, offset)
      offset += value.byteLength
    }
  } catch { cancel(); return null } finally { if (!cancelled) release() }
  const bytes = buf.subarray(0, offset)
  let json: unknown
  try { json = JSON.parse(new TextDecoder('utf-8').decode(bytes)) } catch { return null }
  if (!json || typeof json !== 'object' || Array.isArray(json) || 'needConfirmation' in json) return null
  const errObj = (json as { error?: unknown }).error
  const message = errObj && typeof errObj === 'object' && !Array.isArray(errObj) ? (errObj as { message?: unknown }).message : null
  if (typeof message !== 'string') return null
  if (!(endpoint === 'token' ? TOKEN_REFUSAL_CODES : LOOKUP_REFUSAL_CODES).has(message.split(' : ')[0])) return null
  if (endpoint === 'token') {
    let currentRefresh: string | null | undefined
    try {
      if (!getCurrentRefreshToken) return null
      currentRefresh = getCurrentRefreshToken()
    } catch { return null }
    if (!isAuthRefreshTokenFresh(reqBody, currentRefresh)) return null
  }
  const headers = new Headers(resp.headers)
  headers.delete('content-encoding')
  headers.delete('content-length')
  return new Response(bytes, { status: resp.status, statusText: resp.statusText, headers })
}
