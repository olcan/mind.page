// Pure policy for the app's window.fetch wrapper (src/routes/index.svelte): decides whether a
// non-OK HTTP response should be returned unread instead of thrown with `.resp` and `.body`.
//
// Narrow version-specific boundary for @firebase/firestore@4.17.1 + @firebase/webchannel-wrapper@1.0.7
// (useFetchStreams: true): when an initial Listen or Write backchannel GET (RID=rpc, nonempty SID,
// literal AID=0 — before any Firestore message or write mutation has used the session) gets HTTP 400,
// the wrapper's throw leaves XhrIo status 0 and triggers 15-45 s of same-SID retries. Returning that
// unread 400 lets WebChannel close the brand-new SID and reopen immediately.
//
// Deliberately stays wrapped (thrown): any non-400 status (e.g. 503), any later frame (AID !== '0'),
// any forward POST / open / termination, and every non-channel request — so an active recoverable
// session is never abandoned into a non-idempotent updateDoc/addDoc replay.

export const PROD_FIRESTORE_ORIGIN = 'https://firestore.googleapis.com'
export const EMULATOR_FIRESTORE_ORIGIN = 'http://127.0.0.1:8080'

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
