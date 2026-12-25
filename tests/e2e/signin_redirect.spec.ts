import { expect, test, type BrowserContext, type Page } from '@playwright/test'
import { PUBLISHER_UID } from '../../src/scroller_trial.js'
import { focusMindbox, mindbox } from './editor_helpers.js'
import { adminAuth, firestore, lanePort, waitForApp } from './helpers.js'
import { installGapiShim } from './gapi_shim.js'

const FIXTURE = { uid: 'signin_redirect_e2e_user', email: 'signin.redirect@e2e.test', displayName: 'Redirect Trial User', rawId: 'google-signin-redirect-e2e-001' }
const FIXTURE_OTHER = { uid: 'signin_native_other_user', email: 'signin.native.other@e2e.test', displayName: 'Other Native User', rawId: 'google-signin-native-other-002' }
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const b64url = (v: object) => Buffer.from(JSON.stringify(v)).toString('base64url')
function syntheticIdToken(u: typeof FIXTURE) {
  const now = Math.floor(Date.now() / 1000)
  return `${b64url({ alg: 'none', typ: 'JWT' })}.${b64url({ iss: 'https://accounts.google.com', aud: 'e2e-ios-client.apps.googleusercontent.com', sub: u.rawId, email: u.email, email_verified: true, name: u.displayName, iat: now, exp: now + 3600 })}.`
}
async function installNativeBridge(target: Page | BrowserContext, opts: { autoToken?: string | null } = {}) {
  await target.addInitScript(({ autoToken }) => {
    const calls: Array<{ op: unknown; id: unknown; keys: string[] }> = []
    const pending = new Map<string, { resolve: (v: unknown) => void; reject: (e: unknown) => void }>()
    let nextReply: { kind: 'hold' | 'resolve' | 'reject' | 'raw'; value?: unknown } =
      autoToken ? { kind: 'resolve', value: { idToken: autoToken } } : { kind: 'hold' }
    ;(window as any).__nativeBridge = {
      calls,
      setNext: (n: typeof nextReply) => { nextReply = n },
      resolve: (id: string, v: unknown) => { const p = pending.get(id); pending.delete(id); p?.resolve(v) },
      reject: (id: string, msg: string) => { const p = pending.get(id); pending.delete(id); p?.reject(new Error(msg)) },
    }
    const handler = {
      postMessage(msg: Record<string, unknown>) {
        calls.push({ op: msg?.op, id: msg?.id, keys: msg && typeof msg === 'object' ? Object.keys(msg).sort() : [] })
        if (msg?.op === 'cancel') return Promise.resolve({ cancelled: true })
        if (nextReply.kind === 'raw') return nextReply.value
        if (nextReply.kind === 'resolve') return Promise.resolve(nextReply.value)
        if (nextReply.kind === 'reject') return Promise.reject(new Error(String(nextReply.value ?? 'bridge error')))
        return new Promise((resolve, reject) => { pending.set(String(msg?.id), { resolve, reject }) })
      },
    }
    Object.defineProperty(window, 'webkit', { value: { messageHandlers: { mindPageAuthV1: handler } }, configurable: true })
  }, { autoToken: opts.autoToken ?? null })
}
const FAILURE_COPY = 'Google sign-in didn’t finish. You can try again or use popup sign-in.'
const HANDLER_RE = /127\.0\.0\.1:9099\/emulator\/auth\/handler/
const WEBKIT_EMULATOR_SKIP = 'Auth Emulator serves /emulator/auth/* on :9099 while the app runs on :3100; WebKit partitions sessionStorage across ports unlike prod /__/auth/*'

const ipOrigin = () => `http://127.0.0.1:${lanePort()}`

async function enterDemo(page: Page, url?: string) {
  if (url) await page.goto(url)
  await page.getByText('Stay Anonymous', { exact: true }).click()
  await waitForApp(page)
}

const drainFrame = (page: Page) => page.evaluate(() => new Promise<void>(r => requestAnimationFrame(() => requestAnimationFrame(() => r()))))

async function clearFixtureDocs(uid: string) {
  const db = firestore()
  await db.collection('users').doc(uid).delete().catch(() => {})
  const snap = await db.collection('items').where('user', '==', uid).get().catch(() => null)
  if (snap) await Promise.all(snap.docs.map(d => d.ref.delete().catch(() => {})))
}

async function completeSecretPrompt(page: Page, phrase = 'e2e-signin-secret') {
  const m = page.locator('.background.visible .modal')
  await expect(m).toBeVisible({ timeout: 15_000 })
  const isNew = (await m.innerText()).includes('Choose a secret phrase')
  await m.locator('input[type="password"]').fill(phrase)
  await m.getByText('Continue', { exact: true }).click()
  if (isNew) {
    await expect(m).toContainText('Confirm your new secret phrase')
    await m.locator('input[type="password"]').fill(phrase)
    await m.getByText('Confirm', { exact: true }).click()
  }
  await expect(m).toHaveCount(0, { timeout: 15_000 })
  await expect.poll(() => page.evaluate(() => window.__items.length > 0 && window.__items.every(i => !i.saving && (i as { text?: string }).text === i.savedText)), { timeout: 15_000 }).toBe(true)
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
  for (const u of [FIXTURE, FIXTURE_OTHER]) await auth.deleteUser(u.uid).catch(() => {})
  const res = await auth.importUsers(
    [FIXTURE, FIXTURE_OTHER].map(u => ({
      uid: u.uid,
      email: u.email,
      displayName: u.displayName,
      emailVerified: true,
      providerData: [{ uid: u.rawId, email: u.email, displayName: u.displayName, providerId: 'google.com' }],
    }))
  )
  expect(res.failureCount).toBe(0)
})

test.afterAll(async () => {
  for (const u of [FIXTURE, FIXTURE_OTHER]) {
    await adminAuth().deleteUser(u.uid).catch(() => {})
    await clearFixtureDocs(u.uid)
  }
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

test('native shell direct sign-in: Welcome Escape stays anonymous, /_signin_trial disabled, one google.com exchange, one reload, writable notebook', async ({ page, context }) => {
  const origin = ipOrigin()
  const rootUrl = `${origin}/`
  await clearFixtureDocs(FIXTURE.uid)
  await installNativeBridge(page, { autoToken: syntheticIdToken(FIXTURE) })

  const idpBodies: string[] = []
  let customTokenCalls = 0
  let handlerCalls = 0
  let popupCount = 0
  let reloadCount = 0
  let countingReloads = false
  context.on('page', () => { popupCount++ })
  page.on('request', req => {
    const url = req.url()
    if (url.includes('accounts:signInWithIdp')) idpBodies.push(req.postData() ?? '')
    if (url.includes('accounts:signInWithCustomToken')) customTokenCalls++
    if (HANDLER_RE.test(url)) handlerCalls++
    if (countingReloads && req.isNavigationRequest() && req.frame() === page.mainFrame() && url === rootUrl) reloadCount++
  })

  await page.goto(rootUrl)
  await expect(page.locator('.background.visible .modal')).toContainText('Welcome to MindPage!')
  await page.keyboard.press('Escape')
  await waitForApp(page)
  expect(await page.evaluate(() => ({ calls: (window as any).__nativeBridge.calls.length, ro: window._readonly, mode: window._scroller_mode }))).toEqual({
    calls: 0,
    ro: true,
    mode: 'body',
  })

  await focusMindbox(page)
  await mindbox(page).fill('/_signin_trial redirect')
  await page.keyboard.press('Shift+Enter')
  const modal = page.locator('.background.visible .modal')
  await expect(modal).toContainText('/_signin_trial is not available in the native app.')
  await page.keyboard.press('Escape')
  await expect(modal).toHaveCount(0)
  expect(page.url()).toBe(rootUrl)

  countingReloads = true
  await Promise.all([page.waitForEvent('load'), page.locator('img.user').click()])
  await waitForApp(page)
  countingReloads = false

  expect(idpBodies.length).toBe(1)
  expect(idpBodies[0]).toContain('providerId=google.com')
  expect(idpBodies[0]).toContain('id_token=')
  expect({ customTokenCalls, handlerCalls, popupCount, reloadCount }).toEqual({
    customTokenCalls: 0,
    handlerCalls: 0,
    popupCount: 0,
    reloadCount: 1,
  })
  expect(
    await page.evaluate(() => ({
      uid: window._user?.uid,
      authUid: (window.firebase.auth.getAuth(window.firebase) as { currentUser?: { uid?: string } | null }).currentUser?.uid ?? null,
      ro: window._readonly,
      pending: sessionStorage.getItem('mindpage_signin_pending'),
      hasSession: document.cookie.includes('__session=1'),
      hasCredFn: typeof (window.firebase.auth as Record<string, unknown>).signInWithCredential,
      mode: window._scroller_mode,
    }))
  ).toEqual({
    uid: FIXTURE.uid,
    authUid: FIXTURE.uid,
    ro: false,
    pending: null,
    hasSession: true,
    hasCredFn: 'function',
    mode: 'body',
  })
  await completeSecretPrompt(page)
  await focusMindbox(page)
  await mindbox(page).fill('native shell writable item')
  await page.keyboard.press('Shift+Enter')
  await expect.poll(() => page.evaluate(() => (window.__items ?? []).some(it => it.savedText === 'native shell writable item'))).toBe(true)
  await clearFixtureDocs(FIXTURE.uid)
})

test('native shell waiting and sequencing: boundary, shared state untouched, stale completion, post-hide veto, external change, and submitted phase', async ({ page, context }) => {
  const origin = ipOrigin()
  const rootUrl = `${origin}/`
  await clearFixtureDocs(FIXTURE.uid)
  await clearFixtureDocs(FIXTURE_OTHER.uid)
  await installNativeBridge(page)

  // 1. Unsupported shell URLs (/2/ and trailing /?) have no capability and keep ordinary popup
  await enterDemo(page, `${origin}/2/`)
  expect(await page.evaluate(() => typeof (window.firebase.auth as Record<string, unknown>).signInWithCredential)).toBe('undefined')
  await enterDemo(page, `${origin}/?`)
  expect(await page.evaluate(() => typeof (window.firebase.auth as Record<string, unknown>).signInWithCredential)).toBe('undefined')
  const popup = await openPopupHandler(context, page)
  expect(await page.evaluate(() => (window as any).__nativeBridge.calls.length)).toBe(0)
  await popup.close()

  // 2. Interrupted pending startup in shell: Try Again / Cancel with no Back to popup sign-in
  await page.goto(rootUrl)
  await page.evaluate(() => {
    sessionStorage.setItem('mindpage_signin_pending', '1')
    document.cookie = '__session=signin_pending;max-age=600;path=/;samesite=lax'
  })
  await page.reload()
  const modal = page.locator('.background.visible .modal')
  await expect(modal).toBeVisible()
  await expect(modal).not.toContainText('Back to popup sign-in')
  await expect(page.locator('.signin-bar')).not.toContainText('Back to popup sign-in')
  await Promise.all([page.waitForEvent('load'), modal.getByText('Cancel', { exact: true }).click()])
  await enterDemo(page)

  let popupCount = 0
  let openingPeerPage = false
  let idpCalls = 0
  context.on('page', () => { if (!openingPeerPage) popupCount++ })
  page.on('request', req => { if (req.url().includes('accounts:signInWithIdp')) idpCalls++ })

  // 3. Seed shared state and verify error/malformed/non-promise replies leave it identical with 0 IdP calls
  await page.evaluate(() => {
    document.cookie = '__session=1;max-age=600;path=/;samesite=lax'
    localStorage.setItem('mindpage_user', JSON.stringify({ uid: 'sibling_cached_user', email: 'sibling@e2e.test' }))
    localStorage.setItem('mindpage_secret', 'sibling-v0-secret')
    localStorage.setItem('mindpage_key1', 'sibling-v1-envelope')
    localStorage.setItem('mindpage_notification_account', 'sibling_cached_user')
  })
  const readShared = () =>
    page.evaluate(() => ({
      cookie: document.cookie,
      pending: sessionStorage.getItem('mindpage_signin_pending'),
      cachedUser: localStorage.getItem('mindpage_user'),
      secret: localStorage.getItem('mindpage_secret'),
      key1: localStorage.getItem('mindpage_key1'),
      relay: localStorage.getItem('mindpage_notification_account'),
      uid: window._user?.uid ?? null,
      ro: window._readonly,
    }))
  const before = await readShared()

  const badReplies: Array<[{ kind: 'resolve' | 'raw'; value?: unknown }, string]> = [
    [{ kind: 'resolve', value: { error: 'busy' } }, 'A Google sign-in is already in progress.'],
    [{ kind: 'resolve', value: { error: 'cancelled' } }, 'Google sign-in was cancelled.'],
    [{ kind: 'resolve', value: { error: 'denied' } }, 'Google sign-in is not allowed on this page.'],
    [{ kind: 'resolve', value: { error: 'unavailable' } }, 'Google sign-in is currently unavailable.'],
    [{ kind: 'resolve', value: { error: 'failed' } }, 'MindPage could not sign you in to your Google account.'],
    [{ kind: 'resolve', value: { idToken: syntheticIdToken(FIXTURE), extra: 1 } }, 'MindPage could not sign you in to your Google account.'],
    [{ kind: 'raw', value: undefined }, 'MindPage could not sign you in to your Google account.'],
  ]
  for (let i = 0; i < badReplies.length; i++) {
    const [reply, expectedText] = badReplies[i]
    await page.evaluate(r => (window as any).__nativeBridge.setNext(r), reply)
    if (i === 0) await page.locator('img.user').click()
    else await modal.getByText('Try Again', { exact: true }).click()
    await expect.poll(() => page.evaluate(() => (window as any).__nativeBridge.calls.length)).toBe(i + 1)
    await expect(modal).toContainText(expectedText)
    await expect(modal).not.toContainText('Back to popup sign-in')
    expect(await readShared(), `shared state unchanged after reply ${i}`).toEqual(before)
    expect([idpCalls, popupCount]).toEqual([0, 0])
  }
  await modal.getByText('Cancel', { exact: true }).click()
  await expect(modal).toHaveCount(0)

  // 4. Held reply: duplicate tap ignored, local bar Cancel sends cancel & drops late reply, shared state unchanged
  const callsBeforeHold = await page.evaluate(() => (window as any).__nativeBridge.calls.length)
  await page.evaluate(() => (window as any).__nativeBridge.setNext({ kind: 'hold' }))
  await page.locator('img.user').click()
  await expect.poll(() => page.evaluate(() => (window as any).__nativeBridge.calls.length)).toBe(callsBeforeHold + 1)
  const firstCall = await page.evaluate(n => (window as any).__nativeBridge.calls[n], callsBeforeHold)
  expect(firstCall.op).toBe('signIn')
  expect(firstCall.keys).toEqual(['id', 'op'])
  expect(String(firstCall.id)).toMatch(UUID_RE)
  await page.evaluate(() => void window._create('/_signin', { command: true, return_alerts: true }))
  expect(await page.evaluate(() => (window as any).__nativeBridge.calls.length)).toBe(callsBeforeHold + 1)
  await expect(page.locator('.signin-bar')).not.toContainText('Back to popup sign-in')
  await page.locator('.signin-bar').getByRole('button', { name: 'Cancel' }).click()
  await expect(page.locator('#sapper > .loading')).not.toHaveClass(/visible/)
  expect(await page.evaluate(n => (window as any).__nativeBridge.calls[n], callsBeforeHold + 1)).toEqual({
    op: 'cancel',
    id: firstCall.id,
    keys: ['id', 'op'],
  })
  await page.evaluate(([id, tok]) => (window as any).__nativeBridge.resolve(id, { idToken: tok }), [String(firstCall.id), syntheticIdToken(FIXTURE)] as const)
  await drainFrame(page)
  expect(idpCalls).toBe(0)
  expect(await readShared()).toEqual(before)

  // 5. Pending work appearing while waiting drops token unused before submission with shared state unchanged
  const callsBeforeWork = await page.evaluate(() => (window as any).__nativeBridge.calls.length)
  await page.evaluate(() => (window as any).__nativeBridge.setNext({ kind: 'hold' }))
  await page.locator('img.user').click()
  await expect.poll(() => page.evaluate(() => (window as any).__nativeBridge.calls.length)).toBe(callsBeforeWork + 1)
  const workId = await page.evaluate(n => String((window as any).__nativeBridge.calls[n].id), callsBeforeWork)
  await page.evaluate(() => {
    const it = window.__items[0] as { text?: string; savedText?: string }
    it.text = `${it.savedText ?? ''} unsaved-while-waiting`
  })
  await page.evaluate(([id, tok]) => (window as any).__nativeBridge.resolve(id, { idToken: tok }), [workId, syntheticIdToken(FIXTURE)] as const)
  await expect(modal).toContainText('Save edits and wait for pending saves, deletes, commands, or pushes before signing in.')
  expect(idpCalls).toBe(0)
  expect(await readShared()).toEqual(before)
  await page.evaluate(() => {
    const it = window.__items[0] as { text?: string; savedText?: string }
    it.text = it.savedText
  })
  await modal.getByText('Cancel', { exact: true }).click()
  await expect(modal).toHaveCount(0)

  // 6. pagehide while waiting sends cancel, drops late reply, and vetoes a second submission while hidden
  const callsBeforeHide = await page.evaluate(() => (window as any).__nativeBridge.calls.length)
  await page.evaluate(() => (window as any).__nativeBridge.setNext({ kind: 'hold' }))
  await page.locator('img.user').click()
  await expect.poll(() => page.evaluate(() => (window as any).__nativeBridge.calls.length)).toBe(callsBeforeHide + 1)
  const hideId = await page.evaluate(n => String((window as any).__nativeBridge.calls[n].id), callsBeforeHide)
  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: false })))
  expect(await page.evaluate(n => (window as any).__nativeBridge.calls[n], callsBeforeHide + 1)).toEqual({
    op: 'cancel',
    id: hideId,
    keys: ['id', 'op'],
  })
  await page.evaluate(([id, tok]) => (window as any).__nativeBridge.resolve(id, { idToken: tok }), [hideId, syntheticIdToken(FIXTURE)] as const)
  await drainFrame(page)
  await page.evaluate(tok => (window as any).__nativeBridge.setNext({ kind: 'resolve', value: { idToken: tok } }), syntheticIdToken(FIXTURE))
  await page.locator('img.user').click()
  await drainFrame(page)
  expect(await page.evaluate(() => (window as any).__nativeBridge.calls.length)).toBe(callsBeforeHide + 2)
  expect(idpCalls).toBe(0)
  expect(await readShared()).toEqual(before)

  // 7. External account change on another tab while tab 1 waits sends cancel and lands on the other account
  await page.evaluate(() => {
    localStorage.removeItem('mindpage_user')
    localStorage.removeItem('mindpage_secret')
    localStorage.removeItem('mindpage_key1')
    localStorage.removeItem('mindpage_notification_account')
    document.cookie = '__session=;max-age=0;path=/;samesite=lax'
  })
  await page.reload()
  await enterDemo(page)
  await page.evaluate(() => (window as any).__nativeBridge.setNext({ kind: 'hold' }))
  await page.locator('img.user').click()
  await expect.poll(() => page.evaluate(() => (window as any).__nativeBridge.calls.length)).toBe(1)
  const extId = await page.evaluate(() => String((window as any).__nativeBridge.calls[0].id))
  let tab1ReloadAborted = false
  await page.route(rootUrl, async route => { tab1ReloadAborted = true; await route.abort('aborted') })

  openingPeerPage = true
  let page2: Page
  try {
    page2 = await context.newPage()
  } finally {
    openingPeerPage = false
  }
  await installNativeBridge(page2, { autoToken: syntheticIdToken(FIXTURE_OTHER) })
  await enterDemo(page2, rootUrl)
  await Promise.all([page2.waitForEvent('load'), page2.locator('img.user').click()])
  await expect.poll(() => tab1ReloadAborted, { timeout: 30_000 }).toBe(true)
  expect(await page.evaluate(() => (window as any).__nativeBridge.calls[1])).toEqual({ op: 'cancel', id: extId, keys: ['id', 'op'] })
  await page.evaluate(([id, tok]) => (window as any).__nativeBridge.resolve(id, { idToken: tok }), [extId, syntheticIdToken(FIXTURE)] as const)
  await drainFrame(page)
  expect(idpCalls).toBe(0)
  await page2.close()
  await page.unroute(rootUrl)
  await page.reload()
  await waitForApp(page)
  expect(await page.evaluate(() => window._user?.uid)).toBe(FIXTURE_OTHER.uid)
  await completeSecretPrompt(page)
  await Promise.all([page.waitForEvent('load'), page.evaluate(() => void window._create('/_signout', { command: true }))])
  await enterDemo(page)

  // 8. Auth refusal sanitized with no body leak, then held Phase 2 (submitted) hides Cancel and settles cleanly
  const idpPattern = '**/identitytoolkit.googleapis.com/v1/accounts:signInWithIdp*'
  await context.route(idpPattern, route =>
    route.fulfill({ status: 400, contentType: 'application/json', body: JSON.stringify({ error: { code: 400, message: 'USER_DISABLED LEAK_SENTINEL' } }) })
  )
  await page.evaluate(tok => (window as any).__nativeBridge.setNext({ kind: 'resolve', value: { idToken: tok } }), syntheticIdToken(FIXTURE))
  await page.locator('img.user').click()
  await expect.poll(() => idpCalls).toBe(1)
  await expect(modal).toContainText('MindPage could not sign you in to your Google account.')
  await expect(modal).not.toContainText('LEAK_SENTINEL')
  await expect(modal).not.toContainText('Back to popup sign-in')
  expect(await authMarkers(page)).toEqual({ pending: null, cachedUser: null, hasSessionCookie: false })
  await context.unroute(idpPattern)

  let releaseIdp!: () => void
  const idpGate = new Promise<void>(r => { releaseIdp = r })
  await context.route(idpPattern, async route => { await idpGate; await route.continue() })
  await modal.getByText('Try Again', { exact: true }).click()
  await expect.poll(() => idpCalls).toBe(2)
  await expect(page.locator('.signin-bar')).toContainText('Signing in…', { timeout: 5_000 })
  await expect(page.locator('.signin-bar button')).toHaveCount(0, { timeout: 5_000 })
  await page.evaluate(() => void window._create('/_signin', { command: true, return_alerts: true }))
  expect(await page.evaluate(() => (window as any).__nativeBridge.calls.length)).toBe(2)
  expect(await authMarkers(page)).toEqual({ pending: '1', cachedUser: null, hasSessionCookie: true })
  const loaded = page.waitForEvent('load')
  releaseIdp()
  await loaded
  await context.unroute(idpPattern)
  await waitForApp(page)
  expect(await page.evaluate(() => ({ uid: window._user?.uid, ro: window._readonly, hasSession: document.cookie.includes('__session=1'), mode: window._scroller_mode }))).toEqual({
    uid: FIXTURE.uid,
    ro: false,
    hasSession: true,
    mode: 'body',
  })
  expect(popupCount).toBe(0)
  await clearFixtureDocs(FIXTURE.uid)
  await clearFixtureDocs(FIXTURE_OTHER.uid)
})

test('native shell handover and recovery: restored success and refusal, Later plus _reload, rejected then successful sign-out, and interrupted persistence', async ({ page, context }) => {
  const origin = ipOrigin()
  const rootUrl = `${origin}/`
  await clearFixtureDocs(FIXTURE.uid)
  await page.clock.install()
  await installNativeBridge(page)

  const idpPattern = '**/identitytoolkit.googleapis.com/v1/accounts:signInWithIdp*'
  let idpCalls = 0
  let rootNavReqs = 0
  let countingNavs = false
  page.on('request', req => {
    if (req.url().includes('accounts:signInWithIdp')) idpCalls++
    if (countingNavs && req.isNavigationRequest() && req.frame() === page.mainFrame() && req.url() === rootUrl) rootNavReqs++
  })
  const modal = page.locator('.background.visible .modal')

  await enterDemo(page, rootUrl)

  // 1. Nonpersisted hide/return warning during held submission is deferred (hidden, _reload false, 0 reqs) and resumes on refusal
  let releaseIdp!: () => void
  let idpGate = new Promise<void>(r => { releaseIdp = r })
  await context.route(idpPattern, async route => {
    await idpGate
    await route.fulfill({ status: 400, contentType: 'application/json', body: JSON.stringify({ error: { code: 400, message: 'USER_DISABLED' } }) })
  })
  countingNavs = true
  await page.evaluate(tok => (window as any).__nativeBridge.setNext({ kind: 'resolve', value: { idToken: tok } }), syntheticIdToken(FIXTURE))
  await page.locator('img.user').click()
  await expect.poll(() => idpCalls).toBe(1)
  await page.evaluate(() => {
    window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: false }))
    window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: false }))
  })
  await expect(modal).toHaveCount(0, { timeout: 5_000 })
  await expect(page.locator('.pagehide-note')).toHaveCount(0, { timeout: 5_000 })
  expect(await page.evaluate(() => (window as any)._reload())).toBe(false)
  expect(rootNavReqs).toBe(0)
  releaseIdp()
  await expect(modal).toContainText('MindPage could not sign you in to your Google account.', { timeout: 5_000 })
  await expect(page.locator('.pagehide-note')).toBeVisible({ timeout: 5_000 })
  expect(rootNavReqs).toBe(0)
  countingNavs = false
  await context.unroute(idpPattern)
  await Promise.all([page.waitForEvent('load'), modal.getByText('Cancel', { exact: true }).click()])
  await enterDemo(page)

  // 2. Clean persisted restore during held submission -> refusal refreshes once with two aborted Reload cycles
  let rootAborts = 0
  await page.route(rootUrl, async route => { rootAborts++; await route.abort('aborted') })
  idpGate = new Promise<void>(r => { releaseIdp = r })
  await context.route(idpPattern, async route => {
    await idpGate
    await route.fulfill({ status: 400, contentType: 'application/json', body: JSON.stringify({ error: { code: 400, message: 'USER_DISABLED' } }) })
  })
  await page.evaluate(tok => (window as any).__nativeBridge.setNext({ kind: 'resolve', value: { idToken: tok } }), syntheticIdToken(FIXTURE))
  await page.locator('img.user').click()
  await expect.poll(() => idpCalls).toBe(2)
  await page.evaluate(() => {
    sessionStorage.removeItem('mindpage_restored_reload')
    window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }))
  })
  expect(rootAborts).toBe(0)
  expect(await page.evaluate(() => sessionStorage.getItem('mindpage_restored_reload'))).toBeNull()
  releaseIdp()
  await expect.poll(() => rootAborts).toBe(1)
  expect(await page.evaluate(() => sessionStorage.getItem('mindpage_restored_reload'))).toBeTruthy()
  expect(await authMarkers(page)).toEqual({ pending: null, cachedUser: null, hasSessionCookie: false })
  await expect(page.locator('.signin-bar')).toContainText('Reloading…', { timeout: 5_000 })
  await expect(page.locator('.signin-bar button')).toHaveCount(0, { timeout: 5_000 })
  await page.clock.fastForward(20_500)
  await expect(modal).toHaveCount(0, { timeout: 5_000 })
  await expect(page.locator('.signin-bar')).toContainText('Reload to continue.', { timeout: 5_000 })
  await expect(page.locator('.signin-bar button')).toHaveText('Reload', { timeout: 5_000 })
  await page.locator('.signin-bar button').click()
  await expect.poll(() => rootAborts).toBe(2)
  await expect(page.locator('.signin-bar button')).toHaveCount(0, { timeout: 5_000 })
  await page.clock.fastForward(20_500)
  await expect(page.locator('.signin-bar button')).toHaveText('Reload', { timeout: 5_000 })
  await context.unroute(idpPattern)
  await page.unroute(rootUrl)
  await Promise.all([page.waitForEvent('load'), page.locator('.signin-bar button').click()])
  await enterDemo(page)

  // 3. Clean persisted restore during held submission -> success performs 1 handover + 2 aborted Reload attempts + 1 replacement (no second exchange)
  let signInAborts = 0
  await page.route(rootUrl, async route => { signInAborts++; await route.abort('aborted') })
  rootNavReqs = 0
  countingNavs = true
  idpGate = new Promise<void>(r => { releaseIdp = r })
  await context.route(idpPattern, async route => { await idpGate; await route.continue() })
  await page.evaluate(tok => (window as any).__nativeBridge.setNext({ kind: 'resolve', value: { idToken: tok } }), syntheticIdToken(FIXTURE))
  await page.locator('img.user').click()
  await expect.poll(() => idpCalls).toBe(3)
  await page.evaluate(() => void window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })))
  expect([signInAborts, rootNavReqs]).toEqual([0, 0])
  releaseIdp()
  await expect.poll(() => signInAborts).toBe(1)
  expect(rootNavReqs).toBe(1)
  await expect(page.locator('.signin-bar')).toContainText('Reloading…', { timeout: 5_000 })
  await expect(page.locator('.signin-bar button')).toHaveCount(0, { timeout: 5_000 })
  await expect(page.locator('#sapper > .loading')).toHaveClass(/visible/)
  await expect(page.locator('#sapper > .loading')).not.toHaveClass(/translucent/)
  expect(await authMarkers(page)).toEqual({ pending: '1', cachedUser: null, hasSessionCookie: true })
  await page.clock.fastForward(20_500)
  await expect(page.locator('.signin-bar')).toContainText('Reload to continue.', { timeout: 5_000 })
  await expect(page.locator('.signin-bar button')).toHaveText('Reload', { timeout: 5_000 })
  await page.locator('.signin-bar button').click()
  await expect.poll(() => signInAborts).toBe(2)
  await expect(page.locator('.signin-bar button')).toHaveCount(0, { timeout: 5_000 })
  await page.clock.fastForward(20_500)
  await expect(page.locator('.signin-bar button')).toHaveText('Reload', { timeout: 5_000 })
  await context.unroute(idpPattern)
  await page.unroute(rootUrl)
  await Promise.all([page.waitForEvent('load'), page.locator('.signin-bar button').click()])
  await waitForApp(page)
  countingNavs = false
  expect(idpCalls).toBe(3)
  expect(rootNavReqs).toBe(3)
  expect(await page.evaluate(() => ({ uid: window._user?.uid, ro: window._readonly, restored: (window._restored_reload_at ?? 0) > 0, mode: window._scroller_mode }))).toEqual({
    uid: FIXTURE.uid,
    ro: false,
    restored: true,
    mode: 'body',
  })

  // 4. Old Later notice + _reload blocked + rejected then successful sign-out + persisted return AFTER Auth success during cleanup + 2 aborted Reload attempts
  await completeSecretPrompt(page)
  await page.evaluate(() => {
    window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: false }))
    window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: false }))
  })
  await expect(modal).toContainText('The browser put this window away', { timeout: 5_000 })
  await modal.getByText('Later', { exact: true }).click()
  await expect(page.locator('.pagehide-note')).toBeVisible({ timeout: 5_000 })

  await page.evaluate(() => {
    const auth = window.firebase.auth.getAuth(window.firebase) as { signOut: () => Promise<void> }
    const origSignOut = auth.signOut.bind(auth)
    const origDeleteDb = indexedDB.deleteDatabase.bind(indexedDB)
    const ctl = { calls: 0, authDone: false, cleanupHeld: false, rejectFirst: null as null | (() => void), releaseCleanup: null as null | (() => void) }
    ;(window as any).__signOutCtl = ctl
    auth.signOut = () => {
      ctl.calls++
      if (ctl.calls === 1) return new Promise<void>((_, rej) => { ctl.rejectFirst = () => rej(new Error('network')) })
      auth.signOut = origSignOut
      return origSignOut().then(() => { ctl.authDone = true })
    }
    indexedDB.deleteDatabase = (name: string) => {
      const req = origDeleteDb(name)
      if (!ctl.authDone || !name.startsWith('firestore/')) return req
      indexedDB.deleteDatabase = origDeleteDb
      let savedSuccess: ((this: IDBRequest<IDBDatabase>, ev: Event) => unknown) | null = null
      let firedEv: Event | null = null
      let released = false
      Object.defineProperty(req, 'onsuccess', {
        configurable: true,
        get: () => savedSuccess,
        set: fn => {
          savedSuccess = fn
          if (released && firedEv) fn?.call(req, firedEv)
        },
      })
      req.addEventListener('success', ev => {
        firedEv = ev
        ctl.cleanupHeld = true
        ctl.releaseCleanup = () => {
          released = true
          savedSuccess?.call(req, ev)
        }
      })
      return req
    }
  })

  let signOutAborts = 0
  await page.route(rootUrl, async route => { signOutAborts++; await route.abort('aborted') })
  rootNavReqs = 0
  countingNavs = true
  await page.evaluate(() => void window._create('/_signout', { command: true }))
  await expect.poll(() => page.evaluate(() => (window as any).__signOutCtl.calls)).toBe(1)
  await expect(page.locator('.pagehide-note')).toHaveCount(0, { timeout: 5_000 })
  await expect(page.locator('#sapper > .loading')).toHaveClass(/visible/)
  await expect(page.locator('#sapper > .loading')).not.toHaveClass(/translucent/)
  expect(await page.evaluate(() => (window as any)._reload())).toBe(false)
  await page.evaluate(() => {
    sessionStorage.removeItem('mindpage_restored_reload')
    window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }))
  })
  expect([signOutAborts, rootNavReqs]).toEqual([0, 0])

  await page.evaluate(() => (window as any).__signOutCtl.rejectFirst?.())
  await expect(modal).toContainText('MindPage could not complete the sign-out.', { timeout: 5_000 })
  await expect(modal.getByText('Try Again', { exact: true })).toBeVisible({ timeout: 5_000 })
  await expect(page.locator('#sapper > .loading')).toHaveClass(/visible/)
  await expect(page.locator('#sapper > .loading')).not.toHaveClass(/translucent/)
  await page.evaluate(() => void window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })))
  expect(await page.evaluate(() => (window as any)._reload())).toBe(false)
  await expect(modal).toContainText('MindPage could not complete the sign-out.', { timeout: 5_000 })
  expect([signOutAborts, rootNavReqs]).toEqual([0, 0])

  // Explicit Try Again: Auth sign-out succeeds, persisted return arrives DURING post-Auth cache cleanup, then 1 reload + 2 aborted Reload attempts
  await modal.getByText('Try Again', { exact: true }).click()
  await expect.poll(() => page.evaluate(() => (window as any).__signOutCtl.cleanupHeld)).toBe(true)
  expect(await page.evaluate(() => (window as any).__signOutCtl.authDone)).toBe(true)
  await page.evaluate(() => void window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })))
  await expect(modal).toHaveCount(0, { timeout: 5_000 })
  expect([signOutAborts, rootNavReqs]).toEqual([0, 0])
  await page.evaluate(() => (window as any).__signOutCtl.releaseCleanup?.())
  await expect.poll(() => signOutAborts).toBe(1)
  expect(rootNavReqs).toBe(1)
  expect(await page.evaluate(() => sessionStorage.getItem('mindpage_restored_reload'))).toBeTruthy()
  expect(await page.evaluate(() => (window as any)._reload())).toBe(false)
  await expect(page.locator('.pagehide-note')).toHaveCount(0, { timeout: 5_000 })
  await expect(page.locator('.signin-bar')).toContainText('Reloading…', { timeout: 5_000 })
  await expect(page.locator('.signin-bar button')).toHaveCount(0, { timeout: 5_000 })
  await page.clock.fastForward(500)
  await expect(modal).toHaveCount(0, { timeout: 5_000 })
  await page.clock.fastForward(20_500)
  await expect(page.locator('.signin-bar')).toContainText('Reload to continue.', { timeout: 5_000 })
  await expect(page.locator('.signin-bar button')).toHaveText('Reload', { timeout: 5_000 })
  await expect(page.locator('#sapper > .loading')).toHaveClass(/visible/)
  await expect(page.locator('#sapper > .loading')).not.toHaveClass(/translucent/)
  await page.locator('.signin-bar button').click()
  await expect.poll(() => signOutAborts).toBe(2)
  await expect(page.locator('.signin-bar button')).toHaveCount(0, { timeout: 5_000 })
  await page.clock.fastForward(20_500)
  await expect(page.locator('.signin-bar button')).toHaveText('Reload', { timeout: 5_000 })
  await page.unroute(rootUrl)
  await Promise.all([page.waitForEvent('load'), page.locator('.signin-bar button').click()])
  countingNavs = false
  expect(rootNavReqs).toBe(3)
  await expect(page.getByText('Stay Anonymous', { exact: true })).toBeVisible({ timeout: 30_000 })
  await enterDemo(page)
  expect(await page.evaluate(() => ({ restored: (window._restored_reload_at ?? 0) > 0, mode: window._scroller_mode }))).toEqual({ restored: true, mode: 'body' })
  await clearFixtureDocs(FIXTURE.uid)

  // 5. Interrupted submitted persistence (pagehide closes Auth IndexedDB -> rejection with in-memory user):
  // neutral Reload text, pending markers retained, no automatic or duplicate submission, new document offers Try Again / Cancel
  let checkAborts = 0
  await page.route(rootUrl, async route => { checkAborts++; await route.abort('aborted') })
  idpGate = new Promise<void>(r => { releaseIdp = r })
  await context.route(idpPattern, async route => { await idpGate; await route.continue() })
  await page.evaluate(tok => (window as any).__nativeBridge.setNext({ kind: 'resolve', value: { idToken: tok } }), syntheticIdToken(FIXTURE))
  await page.locator('img.user').click()
  await expect.poll(() => idpCalls).toBe(4)
  await page.evaluate(() => {
    window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: false }))
    return new Promise(r => setTimeout(r, 0))
  })
  expect(await page.evaluate(() => (window as any).__nativeBridge.calls.map((c: { op: unknown }) => c.op))).toEqual(['signIn'])
  releaseIdp()
  await expect.poll(() => checkAborts).toBe(1)
  await expect(page.locator('.signin-bar')).toContainText('Reloading…', { timeout: 5_000 })
  await expect(page.locator('.signin-bar button')).toHaveCount(0, { timeout: 5_000 })
  expect(await authMarkers(page)).toEqual({ pending: '1', cachedUser: null, hasSessionCookie: true })
  await page.clock.fastForward(20_500)
  await expect(page.locator('.signin-bar')).toContainText('Reload to continue.', { timeout: 5_000 })
  await expect(page.locator('.signin-bar')).not.toContainText('Signed in')
  await expect(page.locator('.signin-bar button')).toHaveText('Reload', { timeout: 5_000 })
  await page.evaluate(() => void window._create('/_signin', { command: true, return_alerts: true }))
  await drainFrame(page)
  expect(idpCalls).toBe(4)
  expect(await page.evaluate(() => (window as any).__nativeBridge.calls.map((c: { op: unknown }) => c.op))).toEqual(['signIn'])
  await context.unroute(idpPattern)
  await page.unroute(rootUrl)
  await Promise.all([page.waitForEvent('load'), page.locator('.signin-bar button').click()])
  await expect(modal).toBeVisible()
  await expect(modal).toContainText('MindPage could not sign you in to your Google account.')
  await expect(modal).not.toContainText('Back to popup sign-in')
  await expect(modal.getByText('Try Again', { exact: true })).toBeVisible()
  expect(await authMarkers(page)).toEqual({ pending: null, cachedUser: null, hasSessionCookie: false })
  expect(idpCalls).toBe(4)
  await Promise.all([page.waitForEvent('load'), modal.getByText('Cancel', { exact: true }).click()])
  await enterDemo(page)
  expect(await page.evaluate(() => ({ ro: window._readonly, hasItems: (window.__items?.length ?? 0) > 0 }))).toEqual({ ro: true, hasItems: true })
})

test('marked native shell sign-in fits Reload bar inside safe area and keeps shell edges active through reload', async ({
  context,
  page,
  browserName,
}) => {
  await clearFixtureDocs(FIXTURE.uid)
  await page.setViewportSize({ width: 390, height: 844 })
  const origin = ipOrigin()
  const rootUrl = `${origin}/`
  const coverViewport = 'width=device-width,initial-scale=1,maximum-scale=1,user-scalable=0,viewport-fit=cover'
  if (browserName === 'chromium') await context.grantPermissions(['local-network-access'])
  const cdp = browserName === 'chromium' ? await context.newCDPSession(page) : null
  if (cdp) await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: { top: 59, left: 20, right: 40, bottom: 34 } })
  let holdReload = false
  await context.route('**/*', async route => {
    const req = route.request()
    if (req.resourceType() === 'document' && req.url() === rootUrl) {
      if (holdReload) {
        await route.abort('aborted')
        return
      }
      const res = await route.fetch()
      await route.fulfill({ response: res, body: (await res.text()).replace(/<html(?=[\s>])/, '<html data-mindpage-edges') })
      return
    }
    await route.continue()
  })
  await installNativeBridge(context, { autoToken: syntheticIdToken(FIXTURE) })
  await page.clock.install()
  try {
    await enterDemo(page, rootUrl)
    expect(
      await page.evaluate(() => ({
        marked: document.documentElement.hasAttribute('data-mindpage-edges'),
        translucent: document.documentElement.getAttribute('data-translucent'),
        viewport: document.querySelector('meta[name="viewport"]')?.getAttribute('content'),
      })),
      'marked root active before sign-in',
    ).toEqual({ marked: true, translucent: 'active', viewport: coverViewport })

    holdReload = true
    await page.locator('img.user').click()
    await expect(page.locator('.signin-bar')).toContainText('Reloading…', { timeout: 15_000 })
    await page.clock.fastForward(20_500)
    await expect(page.locator('.signin-bar button')).toHaveText('Reload', { timeout: 5_000 })
    if (cdp) {
      const bar = await page.evaluate(() => {
        const r = document.querySelector<HTMLElement>('.signin-bar')!.getBoundingClientRect()
        return { left: Math.round(r.left), right: Math.round(r.right), bottom: Math.round(r.bottom) }
      })
      expect(bar.bottom, 'Reload bar clears bottom safe inset + 24px').toBeLessThanOrEqual(844 - 34 - 24)
      expect(bar.left, 'Reload bar inside left safe inset').toBeGreaterThanOrEqual(20)
      expect(bar.right, 'Reload bar inside right safe inset').toBeLessThanOrEqual(390 - 40)
    }

    holdReload = false
    await Promise.all([page.waitForEvent('load'), page.locator('.signin-bar button').click()])
    await waitForApp(page)
    expect(
      await page.evaluate(() => ({
        uid: window._user?.uid,
        ro: window._readonly,
        marked: document.documentElement.hasAttribute('data-mindpage-edges'),
        translucent: document.documentElement.getAttribute('data-translucent'),
        viewport: [...document.querySelectorAll('meta[name="viewport"]')].map(m => m.getAttribute('content')),
        overflowX: document.body.scrollWidth - document.body.clientWidth,
        boxTop: Math.round(document.querySelector('.header-container')!.getBoundingClientRect().top),
        userRight: Math.round(document.querySelector('.header .user')!.getBoundingClientRect().right),
      })),
      'marked native sign-in preserves edges across reload',
    ).toEqual({
      uid: FIXTURE.uid,
      ro: false,
      marked: true,
      translucent: 'active',
      viewport: [coverViewport],
      overflowX: 0,
      boxTop: cdp ? 59 : 0,
      userRight: expect.any(Number),
    })
    if (cdp) {
      // Ordinary 390px edge under @media (max-width: 600px): 390px column (0 margin-right)
      // - 6px .header-container padding-right + 5px .user negative margin-right = 389px.
      // Marked shell drops build 2's side insets, so the avatar ignores the live 40px right inset.
      const { userRight, rightInset } = await page.evaluate(() => {
        const p = document.createElement('div')
        p.style.cssText = 'position:fixed;visibility:hidden;pointer-events:none;padding-right:env(safe-area-inset-right,0px)'
        document.body.appendChild(p)
        const rightInset = Math.round(parseFloat(getComputedStyle(p).paddingRight))
        p.remove()
        return {
          userRight: Math.round(document.querySelector('.header .user')!.getBoundingClientRect().right),
          rightInset,
        }
      })
      expect(rightInset, '40px right safe-area inset active after reload').toBe(40)
      expect(userRight, 'signed-in avatar stays at ordinary unshifted edge (ignores 40px right inset)').toBe(389)
    }
  } finally {
    await clearFixtureDocs(FIXTURE.uid)
  }
})
