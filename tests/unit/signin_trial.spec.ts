import { expect, test } from '@playwright/test'
import { readFileSync } from 'fs'
import { fileURLToPath } from 'url'
import { PUBLISHER_UID } from '../../src/scroller_trial.js'
import { authStateAction } from '../../src/session.js'
import {
  NATIVE_AUTH_ERRORS,
  NATIVE_ID_TOKEN_MAX_LEN,
  buildSignInTrialUrl,
  createNativeAuthId,
  getNativeAuthHandler,
  isAllowedNativeSignInUrl,
  isPromiseLike,
  nativeSignInFailureMessage,
  parseNativeSignInReply,
  resolveSignInConfig,
  resolveStartupAuthState,
  safeAuthErrorCode,
} from '../../src/signin_trial.js'

const FALLBACK = { authDomain: 'mind.page', trial: null }
const EXPECTED_HOSTS = ['mind.page', 'olcan.com', 'mindbox.io'] as const

test('resolveSignInConfig: exact HTTPS public hosts, malformed queries, fixed pages, denied origins, and emulators', () => {
  for (const host of EXPECTED_HOSTS) {
    for (const q of ['', '?signin=popup', '?signin=invalid', '?signin=', '?signin=REDIRECT', '?signin=redirect&signin=popup']) {
      expect(resolveSignInConfig(new URL(`https://${host}/${q}`), 'mind.page', false), `${host}${q}`).toEqual(FALLBACK)
    }
    expect(resolveSignInConfig(new URL(`https://${host}/?signin=own-popup`), 'mind.page', false)).toEqual({ authDomain: host, trial: 'own-popup' })
    expect(resolveSignInConfig(new URL(`https://${host}/?signin=redirect`), 'mind.page', false)).toEqual({ authDomain: host, trial: 'redirect' })
  }

  const denied: Array<[string, string, boolean]> = [
    ['double leading ?', 'https://olcan.com/??signin=redirect', false],
    ['fixed own shared page', 'https://olcan.com/?shared=key&signin=redirect', false],
    ['fixed owner shared page', 'https://mind.page/?shared=owner/key&signin=own-popup', false],
    ['http scheme', 'http://olcan.com/?signin=redirect', false],
    ['non-default port', 'https://olcan.com:8443/?signin=redirect', false],
    ['subdomain lookalike', 'https://sub.olcan.com/?signin=redirect', false],
    ['www lookalike', 'https://www.mind.page/?signin=own-popup', false],
    ['suffix spoof', 'https://olcan.com.attacker.example/?signin=redirect', false],
    ['prefix spoof', 'https://evil-mindbox.io/?signin=redirect', false],
    ['localhost non-emulator', 'http://localhost:5173/?signin=redirect', false],
    ['127.0.0.1 non-emulator', 'http://127.0.0.1:5173/?signin=redirect', false],
    ['local.dev', 'https://local.dev/?signin=redirect', false],
    ['firebaseapp preview', 'https://olcanswiki.firebaseapp.com/?signin=redirect', false],
    ['web.app preview', 'https://olcanswiki.web.app/?signin=own-popup', false],
    ['unknown origin', 'https://example.com/?signin=redirect', false],
    ['shared.mind.page', 'https://shared.mind.page/?signin=redirect', false],
    ['shared.localhost non-emulator', 'http://shared.localhost:3100/?signin=redirect', false],
    ['shared.localhost emulator', 'http://shared.localhost:3100/?signin=redirect', true],
  ]
  for (const [label, href, emu] of denied) expect(resolveSignInConfig(new URL(href), 'mind.page', emu), label).toEqual(FALLBACK)

  for (const host of ['localhost', '127.0.0.1']) {
    expect(resolveSignInConfig(new URL(`http://${host}:3100/?signin=redirect`), 'mind.page', true)).toEqual({ authDomain: 'mind.page', trial: 'redirect' })
    for (const q of ['', '?signin=popup', '?signin=own-popup', '?signin=bogus', '?shared=key&signin=redirect']) {
      expect(resolveSignInConfig(new URL(`http://${host}:3100/${q}`), 'mind.page', true), `${host}${q}`).toEqual(FALLBACK)
    }
  }
})

test('buildSignInTrialUrl and safeAuthErrorCode', () => {
  expect(buildSignInTrialUrl('https://olcan.com/2/?user=anonymous&scroller=body#notes/top', 'redirect')).toBe(
    'https://olcan.com/2/?user=anonymous&scroller=body&signin=redirect#notes/top'
  )
  expect(buildSignInTrialUrl('https://olcan.com/2/?user=anonymous&signin=redirect#notes/top', 'popup')).toBe(
    'https://olcan.com/2/?user=anonymous&signin=popup#notes/top'
  )
  expect(buildSignInTrialUrl('https://olcan.com/2/?user=anonymous&signin=redirect&signin=own-popup#notes/top', null)).toBe(
    'https://olcan.com/2/?user=anonymous#notes/top'
  )
  expect(safeAuthErrorCode({ code: 'auth/network-request-failed' })).toBe('auth/network-request-failed')
  expect(safeAuthErrorCode({ code: 'https://bad?apiKey=secret' })).toBeNull()
  expect(safeAuthErrorCode(new Error('plain'))).toBeNull()
})

test('resolveStartupAuthState: stale publisher, pending marker independence, confirmed user, and changed cache', () => {
  const pubRaw = JSON.stringify({ uid: PUBLISHER_UID, email: 'admin@e2e.test' })
  const bobRaw = JSON.stringify({ uid: 'bob_e2e', email: 'bob@e2e.test' })
  const decide = (s: ReturnType<typeof resolveStartupAuthState>, hasUser: boolean) =>
    authStateAction({ signingIn: false, signingOut: false, authStateReceived: false, hasUser, anonymous: s.expectsAnonymous })

  expect(decide(resolveStartupAuthState(null, null), false)).toBe('anonymous')
  expect(decide(resolveStartupAuthState('{broken', null), false)).toBe('anonymous')

  const stalePub = resolveStartupAuthState(pubRaw, null)
  expect([stalePub.expectsAnonymous, decide(stalePub, false)]).toEqual([false, 'signin_failed'])
  expect(stalePub.cachedUser !== null && pubRaw === pubRaw).toBe(true)
  expect(stalePub.cachedUser !== null && (bobRaw as string) === pubRaw).toBe(false)

  const pendingWithPub = resolveStartupAuthState(pubRaw, 'redirect')
  expect([pendingWithPub.pendingSignIn, pendingWithPub.pendingRedirect, pendingWithPub.cachedUser?.uid]).toEqual([true, true, PUBLISHER_UID])
  expect([decide(pendingWithPub, false), decide(pendingWithPub, true)]).toEqual(['signin_failed', 'apply_user'])
})

test('native shell capability: exact https://olcan.com/ or loopback lane root only, refusing /?, shared, fixed, frames, and non-callable handlers', () => {
  const okUrls = [
    'https://olcan.com/',
    'https://olcan.com/#',
    'https://olcan.com/#notes/top',
    'http://localhost:3100/',
    'http://127.0.0.1:3100/',
    'http://127.0.0.1:3100/#tag',
    'http://localhost:3112/',
  ]
  for (const href of okUrls) expect(isAllowedNativeSignInUrl(href), href).toBe(true)

  const badUrls = [
    'https://olcan.com/?',
    'https://olcan.com/?#tag',
    'https://olcan.com/?signin=redirect',
    'https://olcan.com/?shared=key',
    'https://olcan.com/2/',
    'https://olcan.com',
    'http://olcan.com/',
    'https://olcan.com:443/',
    'https://olcan.com:8443/',
    'https://user@olcan.com/',
    'https://mind.page/',
    'https://mindbox.io/',
    'https://shared.mind.page/',
    'https://sub.olcan.com/',
    'https://olcan.com.evil.example/',
    'http://127.0.0.1:3100/?',
    'http://localhost:3100/?user=anonymous',
    'http://127.0.0.1:3100/2/',
    'http://shared.localhost:3100/',
    'http://localhost:3099/',
    'http://localhost:3200/',
    'http://localhost:5173/',
    'http://localhost:03100/',
    'https://localhost:3100/',
  ]
  for (const href of badUrls) expect(isAllowedNativeSignInUrl(href), href).toBe(false)

  const handler = { postMessage: () => Promise.resolve({ idToken: 'tok' }) }
  expect(getNativeAuthHandler({ href: 'https://olcan.com/', isTopLevel: true, fixed: false, sharedOrigin: false, handler })).toBe(handler)
  expect(getNativeAuthHandler({ href: 'https://olcan.com/?', isTopLevel: true, fixed: false, sharedOrigin: false, handler })).toBeNull()
  expect(getNativeAuthHandler({ href: 'https://olcan.com/', isTopLevel: false, fixed: false, sharedOrigin: false, handler })).toBeNull()
  expect(getNativeAuthHandler({ href: 'https://olcan.com/', isTopLevel: true, fixed: true, sharedOrigin: false, handler })).toBeNull()
  expect(getNativeAuthHandler({ href: 'https://olcan.com/', isTopLevel: true, fixed: false, sharedOrigin: true, handler })).toBeNull()
  for (const bad of [null, undefined, {}, { postMessage: 'nope' }, 42]) {
    expect(getNativeAuthHandler({ href: 'https://olcan.com/', isTopLevel: true, handler: bad })).toBeNull()
  }

  const clientGlobals = readFileSync(fileURLToPath(new URL('../../src/client-globals.ts', import.meta.url)), 'utf8')
  expect(clientGlobals).toContain('...(HAS_NATIVE_SIGNIN ? { signInWithCredential } : {})')
  expect(clientGlobals).toContain('...(USING_EMULATORS ? { signInWithCustomToken } : {})')
})

test('native shell bridge reply validation, promise check, UUIDs, and sanitized messages', () => {
  expect(isPromiseLike(Promise.resolve(1))).toBe(true)
  expect(isPromiseLike({ then() {} })).toBe(true)
  for (const v of [undefined, null, { idToken: 'a' }, 'a', 1, false]) expect(isPromiseLike(v)).toBe(false)

  expect(parseNativeSignInReply({ idToken: 'eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiIxIn0.sig' })).toEqual({
    ok: true,
    idToken: 'eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiIxIn0.sig',
  })
  expect(parseNativeSignInReply(Object.assign(Object.create(null), { idToken: 'x'.repeat(NATIVE_ID_TOKEN_MAX_LEN) }))).toEqual({
    ok: true,
    idToken: 'x'.repeat(NATIVE_ID_TOKEN_MAX_LEN),
  })
  for (const word of NATIVE_AUTH_ERRORS) {
    expect(parseNativeSignInReply({ error: word }), word).toEqual({ ok: false, error: word })
    expect(nativeSignInFailureMessage(word).length).toBeGreaterThan(0)
  }

  let getterRan = false
  const withGetter = Object.defineProperty({}, 'idToken', { enumerable: true, get: () => { getterRan = true; return 'tok' } })
  const withNonEnum = Object.defineProperty({ idToken: 'tok' }, 'hidden', { value: 1, enumerable: false })
  const malformed: unknown[] = [
    null,
    undefined,
    'tok',
    42,
    [],
    new Date(),
    {},
    { cancelled: true },
    { idToken: '' },
    { idToken: '   ' },
    { idToken: 'bad token' },
    { idToken: 'bad\ntoken' },
    { idToken: 'bad\x00token' },
    { idToken: 'x'.repeat(NATIVE_ID_TOKEN_MAX_LEN + 1) },
    { idToken: 123 },
    { idToken: 'tok', extra: 1 },
    { idToken: 'tok', error: 'failed' },
    { idToken: 'tok', [Symbol('s')]: 1 },
    withNonEnum,
    withGetter,
    { error: 'unknown' },
    { error: '' },
    { error: 'FAILED' },
    { error: 'failed', extra: 1 },
  ]
  for (const bad of malformed) expect(parseNativeSignInReply(bad), String(bad)).toEqual({ ok: false, error: 'malformed' })
  expect(getterRan).toBe(false)

  const id1 = createNativeAuthId()
  const id2 = createNativeAuthId()
  expect(id1).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i)
  expect(id2).not.toBe(id1)
})
