import { expect, test, type BrowserContext, type Page } from '@playwright/test'
import { PUBLISHER_UID } from '../../src/scroller_trial.js'
import { focusMindbox, mindbox } from './editor_helpers.js'
import { adminAuth, firestore, lanePort, waitForApp } from './helpers.js'
import { installGapiShim } from './gapi_shim.js'

const FIXTURE = { uid: 'signin_redirect_e2e_user', email: 'signin.redirect@e2e.test', displayName: 'Redirect Trial User', rawId: 'google-signin-redirect-e2e-001' }
const FAILURE_COPY = 'Google sign-in didn’t finish. You can try again or use popup sign-in.'
const HANDLER_RE = /127\.0\.0\.1:9099\/emulator\/auth\/handler/
const WEBKIT_EMULATOR_SKIP = 'Auth Emulator serves /emulator/auth/* on :9099 while the app runs on :3100; WebKit partitions sessionStorage across ports unlike prod /__/auth/*'

const ipOrigin = () => `http://127.0.0.1:${lanePort()}`

async function enterDemo(page: Page, url?: string) {
  if (url) await page.goto(url)
  await page.getByText('Stay Anonymous', { exact: true }).click()
  await waitForApp(page)
}

const authMarkers = (page: Page) =>
  page.evaluate(() => ({
    pending: sessionStorage.getItem('mindpage_signin_pending'),
    cachedUser: localStorage.getItem('mindpage_user'),
    hasSessionCookie: document.cookie.includes('__session='),
  }))

async function openPopupHandler(context: BrowserContext, page: Page): Promise<Page> {
  const popupPromise = context.waitForEvent('page')
  await page.locator('img.user').click()
  const popup = await popupPromise
  await popup.waitForURL(HANDLER_RE)
  expect(new URL(popup.url()).searchParams.get('authType')).toBe('signInViaPopup')
  return popup
}

test.beforeAll(async () => {
  const auth = adminAuth()
  await auth.deleteUser(FIXTURE.uid).catch(() => {})
  const res = await auth.importUsers([
    { uid: FIXTURE.uid, email: FIXTURE.email, displayName: FIXTURE.displayName, emailVerified: true, providerData: [{ uid: FIXTURE.rawId, email: FIXTURE.email, displayName: FIXTURE.displayName, providerId: 'google.com' }] },
  ])
  expect(res.failureCount).toBe(0)
})

test.afterAll(async () => {
  await adminAuth().deleteUser(FIXTURE.uid).catch(() => {})
  await firestore().collection('users').doc(FIXTURE.uid).delete().catch(() => {})
})

test.beforeEach(async ({ context }) => {
  await installGapiShim(context)
})

test('command switches to scoped redirect with user=anonymous, Escape dismisses trial Welcome safely, and signs in', async ({ page, browserName }) => {
  test.skip(browserName === 'webkit', WEBKIT_EMULATOR_SKIP)
  const origin = ipOrigin()
  await enterDemo(page, `${origin}/2/?user=anonymous`)

  await focusMindbox(page)
  await mindbox(page).fill('/_signin_trial redirect')
  await page.keyboard.press('Shift+Enter')
  const trialUrl = `${origin}/2/?user=anonymous&signin=redirect`
  await page.waitForURL(trialUrl)
  await expect(page.locator('.background.visible .modal')).toContainText('Sign-in trial: redirect')

  // Escape on trial Welcome dismisses safely into demo without starting sign-in
  await page.keyboard.press('Escape')
  await waitForApp(page)
  expect(page.url()).toBe(trialUrl)
  await expect(page.locator('.background.visible .modal')).toHaveCount(0)
  await expect(page.locator('.signin-bar')).toContainText('Sign-in trial: redirect')

  await page.locator('img.user').click()
  await page.waitForURL(HANDLER_RE)
  const params = new URL(page.url()).searchParams
  expect([params.get('authType'), params.get('redirectUrl')]).toEqual(['signInViaRedirect', trialUrl])

  await page.locator('.js-reuse-account', { hasText: FIXTURE.email }).click()
  await page.waitForURL(trialUrl)
  await waitForApp(page)
  expect(
    await page.evaluate(() => ({
      pathname: location.pathname,
      userParam: new URL(location.href).searchParams.get('user'),
      uid: window._user?.uid,
      readonly: window._readonly,
      pending: sessionStorage.getItem('mindpage_signin_pending'),
      hasSession: document.cookie.includes('__session=1'),
    }))
  ).toEqual({ pathname: '/2/', userParam: 'anonymous', uid: FIXTURE.uid, readonly: false, pending: null, hasSession: true })
})

test('return refusal clears a seeded cached publisher after waiting recovery, shows one diagnostic, and recovers via popup', async ({ page, context, browserName }) => {
  test.skip(browserName === 'webkit', WEBKIT_EMULATOR_SKIP)
  const origin = ipOrigin()
  const trialUrl = `${origin}/?user=anonymous&signin=redirect`
  await page.addInitScript(
    ({ appOrigin, pubUid }) => {
      if (location.origin !== appOrigin) return
      if (sessionStorage.getItem('mindpage_signin_pending') === 'redirect') {
        localStorage.setItem('mindpage_user', JSON.stringify({ uid: pubUid, email: 'admin@e2e.test' }))
      }
      const origDeleteDb = indexedDB.deleteDatabase.bind(indexedDB)
      indexedDB.deleteDatabase = (name: string) => {
        const prev: string[] = JSON.parse(sessionStorage.getItem('__e2e_deleted_dbs') ?? '[]')
        prev.push(name)
        sessionStorage.setItem('__e2e_deleted_dbs', JSON.stringify(prev))
        return origDeleteDb(name)
      }
    },
    { appOrigin: origin, pubUid: PUBLISHER_UID }
  )
  await enterDemo(page, trialUrl)

  await page.locator('img.user').click()
  await page.waitForURL(HANDLER_RE)

  const idpPattern = '**/identitytoolkit.googleapis.com/v1/accounts:signInWithIdp*'
  let idpCalls = 0
  let releaseIdp!: () => void
  const idpGate = new Promise<void>(resolve => { releaseIdp = resolve })
  await context.route(idpPattern, async route => {
    idpCalls++
    await idpGate
    await route.fulfill({ status: 400, contentType: 'application/json', body: JSON.stringify({ error: { code: 400, message: 'USER_DISABLED' } }) })
  })
  await page.locator('.js-reuse-account', { hasText: FIXTURE.email }).click()
  await page.waitForURL(trialUrl)

  await expect.poll(() => idpCalls).toBe(1)
  await expect(page.locator('.signin-bar button')).toBeVisible()
  releaseIdp()

  const modal = page.locator('.background.visible .modal')
  await expect(modal).toBeVisible()
  await expect(modal).toContainText(FAILURE_COPY)
  await expect(modal).toContainText('(auth/network-request-failed)')
  expect(idpCalls).toBe(1)
  expect({ ...(await authMarkers(page)), readonly: await page.evaluate(() => window._readonly) }).toEqual({
    pending: null,
    cachedUser: null,
    hasSessionCookie: false,
    readonly: true,
  })

  await context.unroute(idpPattern)
  const popupUrl = `${origin}/?user=anonymous&signin=popup`
  await modal.getByText('Back to popup sign-in', { exact: true }).click()
  await page.waitForURL(popupUrl)
  await enterDemo(page)
  await expect(page.locator('.signin-bar')).toHaveCount(0)

  // Abort just the first post-popup app reload: Auth holds the fixture UID while mindpage_user is
  // still absent and the tab marker is '1'; Back to popup must land signed in with no anonymous Welcome
  // and without triggering sign-out or clearing Firestore persistence.
  let reloadAborted = false
  await page.route(popupUrl, async route => {
    reloadAborted = true
    await route.abort('aborted')
  })
  const popup = await openPopupHandler(context, page)
  await popup.locator('.js-reuse-account', { hasText: FIXTURE.email }).click()
  await expect.poll(() => reloadAborted, { timeout: 30_000 }).toBe(true)

  const currentAuthUid = () =>
    page.evaluate(() => (window.firebase.auth.getAuth(window.firebase) as { currentUser?: { uid?: string } | null }).currentUser?.uid ?? null)
  const deletedFirestoreDbs = () =>
    page.evaluate(() => (JSON.parse(sessionStorage.getItem('__e2e_deleted_dbs') ?? '[]') as string[]).filter(n => n.startsWith('firestore/')))

  expect({ authUid: await currentAuthUid(), ...(await authMarkers(page)) }).toEqual({
    authUid: FIXTURE.uid,
    pending: '1',
    cachedUser: null,
    hasSessionCookie: true,
  })
  await expect(page.locator('.signin-bar button')).toBeVisible()

  // Re-entering signIn() while Auth already has a user must ignore instead of implicitly signing out
  await page.evaluate(() => {
    window._create('/_signin', { command: true })
    return new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))
  })
  await expect(modal).toHaveCount(0)
  expect(await currentAuthUid()).toBe(FIXTURE.uid)

  await page.unroute(popupUrl)
  await Promise.all([page.waitForEvent('load'), page.locator('.signin-bar button').click()])
  await waitForApp(page)
  await expect(page.locator('.background.visible .modal', { hasText: /anonymous demo account|Stay Anonymous/ })).toHaveCount(0)
  expect(
    await page.evaluate(() => ({
      uid: window._user?.uid,
      authUid: (window.firebase.auth.getAuth(window.firebase) as { currentUser?: { uid?: string } | null }).currentUser?.uid ?? null,
      ro: window._readonly,
      hasSession: document.cookie.includes('__session=1'),
    }))
  ).toEqual({ uid: FIXTURE.uid, authUid: FIXTURE.uid, ro: false, hasSession: true })
  expect(await deletedFirestoreDbs()).toEqual([])
})

test('return without an event cancels to the clean demo and an unresolved default popup keeps escape across a stopped navigation', async ({ page, context }) => {
  const origin = ipOrigin()
  await enterDemo(page, `${origin}/?signin=redirect`)

  await page.locator('img.user').click()
  await page.waitForURL(HANDLER_RE)
  await page.goBack()
  await page.waitForURL(`${origin}/?signin=redirect`)

  const modal = page.locator('.background.visible .modal')
  await expect(modal).toBeVisible()
  await expect(modal).toContainText(FAILURE_COPY)
  await expect(modal).not.toContainText('(auth/')
  await modal.getByText('Cancel', { exact: true }).click()
  await page.waitForURL(`${origin}/`)
  await enterDemo(page)
  expect(await page.evaluate(() => ({ ro: window._readonly, hasItems: (window.__items?.length ?? 0) > 0 }))).toEqual({ ro: true, hasItems: true })

  const popup = await openPopupHandler(context, page)
  try {
    const escapeBtn = page.locator('.signin-bar button')
    await expect(escapeBtn).toBeVisible()

    // Stopped navigation clears stored markers but keeps the waiting recovery control reachable
    let aborted = false
    const escapeUrl = `${origin}/?signin=popup`
    await page.route(escapeUrl, async route => { aborted = true; await route.abort('aborted') })
    await escapeBtn.click()
    await expect.poll(() => aborted).toBe(true)
    expect(page.url()).toBe(`${origin}/`)
    await expect(escapeBtn).toBeVisible()
    expect(await authMarkers(page)).toEqual({ pending: null, cachedUser: null, hasSessionCookie: false })

    await page.unroute(escapeUrl)
    await escapeBtn.focus()
    await page.keyboard.press('Enter')
    await page.waitForURL(escapeUrl)
    await enterDemo(page)
    expect(await authMarkers(page)).toEqual({ pending: null, cachedUser: null, hasSessionCookie: false })
  } finally {
    if (!popup.isClosed()) await popup.close().catch(() => {})
  }
})
