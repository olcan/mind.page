import { expect, test } from '@playwright/test'
import { PUBLISHER_UID } from '../../src/scroller_trial.js'
import { authStateAction } from '../../src/session.js'
import { buildSignInTrialUrl, resolveSignInConfig, resolveStartupAuthState, safeAuthErrorCode } from '../../src/signin_trial.js'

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
