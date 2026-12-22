// Stage-one URL-driven sign-in trial (?signin=popup|own-popup|redirect) and startup-state helpers.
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
