import { expect, test, type Page } from '@playwright/test'
import { E2E_BASE_PORT, laneProject } from '../../src/e2e_lanes.js'
import { existsSync, readFileSync } from 'fs'
import { resolve } from 'path'
import { getApps, initializeApp } from 'firebase-admin/app'
import { getAuth } from 'firebase-admin/auth'
import { getFirestore } from 'firebase-admin/firestore'
import { createHash } from 'crypto'
import { awaitSignedIn, signInLookOf, type SignInLook } from './signin_recovery.js'
import type { WakeNudgeFacts, WakeNudgeMeasure } from '../../src/page_lifecycle.js'

// app globals used via page.evaluate (see window._* in index.svelte and client.ts)
declare global {
  interface Window {
    _items: (
      selector?: string
    ) => { id: string; name: string; label: string; text: string; attr?: { source?: string }; global_store?: Record<string, unknown> }[]
    _item: (
      name: string,
      silent?: boolean
    ) => {
      id: string
      name: string
      elem: HTMLElement | null
      text: string
      saved_id?: string
      read_deep: (type: string, options?: object) => string
      read: (type: string, options?: object) => string
      dependencies: string[] // runtime dependency ids (itemDeps)
      global_store: Record<string, unknown>
      write: (text: string, type?: string) => boolean | void
      delete: (confirm?: boolean) => boolean
      delete_subtree: (confirm?: boolean) => boolean
      delete_asking: (confirm?: boolean, before?: () => void) => boolean | Promise<boolean>
      share: (key: string, index?: number) => void
      unshare: (key: string) => void
    } | null
    _render_item: (item: unknown) => Promise<HTMLElement>
    _decrypt_bytes: (cipher: Uint8Array) => Promise<Uint8Array> // the application bytes wrapper (v0 and v1)
    _create: (text: string, options?: object, attr?: Record<string, unknown> | null) => unknown
    _mindbox_clear?: () => boolean
    _mindbox_reset?: (options?: { toggleFocus?: boolean }) => boolean
    _exists: (name: string) => boolean
    _scroll_to: (y: number) => void
    _page_top?: () => number
    _scroller?: () => HTMLElement
    _scroller_mode?: 'body' | 'page'
    _measure_top_band?: () => number
    _reader_scroll_seq?: number
    _last_reader_scroll_time?: number
    readonly _dialog_ms?: number
    readonly _warn_diagnostic?: (line: string) => void
    _autodep_parent: (opts: {
      label: string
      text: string
      owner: string
      repo: string
      branch: string
      path: string
      token?: string
    }) => Promise<string | null>
    __items: {
      id: string
      savedId?: string
      savedText?: string
      saving?: boolean
      labelText?: string
      matching?: boolean
      column?: number // assigned by updateItemLayout, used by the column template
    }[] // internal item state
    __hideIndex: number // items past this index are hidden (search results are ranked first)
    _user: { uid: string; full_name?: string }
    _init_time: number // 0-ish (undefined) until initialization begins
    _restored_reload_at?: number // the stamp of the page-cache restore that reloaded this page (see src/page_lifecycle.ts)
    _probe_reload_at?: number // the stamp of the timed-out resume probe that reloaded this page (see src/page_lifecycle.ts)
    _probe_timeout_ms?: number // the resume probe's deadline, shortened by a row
    _wake_nudge_off?: boolean // disables the wake nudge on visibility return (for rows and console)
    _wake_nudge_restart?: boolean // enables wake nudge restarts (both triggers built but off as released)
    _wake_nudge?: WakeNudgeFacts
    _wake_nudge_measure?: WakeNudgeMeasure
    _initialize_stall_ms?: number // the startup-race row stalls the first index build this long (initialize in index.svelte)
    _probe_liveness: (hiddenMs: number) => Promise<'ok' | 'timeout' | 'error' | 'stale'> // the resume probe, for a hide of that length
    _instance: { hidden_time: number; visible_time: number; sync_time: number; probe: unknown; reloaded: unknown; wakes?: unknown[] } // this page's instance record, as published
    _instance_id: string | undefined // this page's instance record id (instances/<id>), set after sign-in
    _primary: boolean // whether this window is the most recently focused live instance
    _server_confirmed: boolean // a current server revision applied (index.svelte markServerConfirmed; a secondary tab confirms on its own, see editor2.spec.ts)
    _server_current: boolean // the latest items snapshot came from the server, not the cache (updated at every snapshot; see lifecycle.spec.ts)
    _server_check?: () => Promise<boolean> // one-question server check for item code (src/page_lifecycle.ts createServerCheck)
    __rendered: boolean // initial (chunked) rendering complete, required by _render_item
    __hiddenAuthoritative: boolean
    __hiddenSettled: (name: string) => boolean
    _readonly: boolean
    _shared_origin: boolean
    firebase: {
      auth: {
        getAuth: (app: unknown) => unknown
        signInWithCustomToken: (auth: unknown, token: string) => Promise<unknown>
      }
      firestore: {
        getFirestore: (app: unknown) => unknown
        doc: (db: unknown, ...segments: string[]) => unknown
        setDoc: (ref: unknown, data: Record<string, unknown>) => Promise<void>
        onSnapshot: (ref: unknown, options: { includeMetadataChanges?: boolean }, onNext: (snap: { metadata: { fromCache: boolean } }) => void) => () => void
        waitForPendingWrites: (db: unknown) => Promise<void>
        terminate: (db: unknown) => Promise<void>
        clearIndexedDbPersistence: (db: unknown) => Promise<void>
      }
    }
  }
}

// test users in the auth emulator; a record needs a display name, without which the app's sign-in
// handler threw before reaching isAdmin() (fixed, but the e2e user should look like a real one)
export type TestUser = { uid: string; displayName: string; email: string }

// admin uid hard-coded in firestore.rules and index.svelte (isAdmin); signed in as this uid with
// ?user=anonymous, the app acts on the anonymous account with write access, as on mindbox.io
export const ADMIN: TestUser = {
  uid: 'y2swh7JY2ScO5soV7mJMHVltAOX2',
  displayName: 'E2E Admin',
  email: 'admin@e2e.test',
}

// a regular (personal) account; the uid must match \w+ for /user/<uid> (see server.ts)
export const ALICE: TestUser = { uid: 'alice_e2e', displayName: 'Alice Test', email: 'alice@e2e.test' }

// a user record ONLY: never signed into, so its seeded mindpageDisplayName is never overwritten by
// the auth profile. display-name precedence is asserted against this one (see seed.mjs)
export const PROFILE_ONLY = { uid: 'profile_e2e', displayName: 'Profile Test', custom: 'Profile (custom)' }

// firebase-admin against the emulators (FIREBASE_AUTH_EMULATOR_HOST, FIRESTORE_EMULATOR_HOST are set
// by `firebase emulators:exec`); used to mint tokens and to inspect documents behind the app
const BASE_PROJECT = 'olcanswiki'
// the running test's LANE (src/e2e_lanes.js): its server port, from the Playwright project's
// baseURL, and its Firebase project id on the shared emulators; the default lane outside a test
export function lanePort(): number {
  try {
    return Number(new URL(test.info().project.use.baseURL ?? '').port) || E2E_BASE_PORT
  } catch {
    return E2E_BASE_PORT
  }
}
export function laneProjectId(): string {
  return laneProject(lanePort(), BASE_PROJECT)
}
// the lane's admin app: Firestore state is per lane (its own project id)
export function admin() {
  const project = laneProjectId()
  return getApps().find(app => app.name == project) ?? initializeApp({ projectId: project }, project)
}
export function firestore() {
  return getFirestore(admin())
}
// AUTH IS ONE SHARED NAMESPACE across the lanes: the client sdk signs in through the api-key
// endpoint, which the auth emulator routes to its default project whatever project id the app
// was created with, so identities (uids, display names) are immutable fixtures shared by every
// lane and created in the BASE project; everything a lane mutates lives in its own Firestore
// project. loadUser checks the signed-in profile against the fixture
export function adminAuth() {
  return getAuth(getApps().find(app => app.name == BASE_PROJECT) ?? initializeApp({ projectId: BASE_PROJECT }, BASE_PROJECT))
}

// custom token for a test user; unsigned, accepted by the auth emulator; the user record is
// created on first use (in the shared auth namespace, see adminAuth)
export async function customToken(user: TestUser): Promise<string> {
  const auth = adminAuth()
  await auth.createUser({ ...user, emailVerified: true }).catch(e => {
    if (e.code != 'auth/uid-already-exists') throw e
  })
  return auth.createCustomToken(user.uid)
}

// secret phrase as stored by the app in localStorage (mindpage_secret): base64 of sha-256(uid + phrase),
// see getSecretPhrase in index.svelte; lets tests skip the prompts and pins the derivation
export function secretFor(user: TestUser, phrase: string): string {
  return createHash('sha256')
    .update(user.uid + phrase)
    .digest('base64')
}

// waits for the app to be initialized and initially rendered
export async function waitForApp(page: Page) {
  // the global loading overlay (a top-level child of the app root, unlike per-item .loading divs) is
  // visible until initialized and rendered (see class:visible in index.svelte)
  await expect(page.locator('#sapper > .loading')).not.toHaveClass(/visible/, { timeout: 90_000 })
  await expect.poll(() => page.evaluate(() => window._init_time > 0)).toBe(true)
  // initial rendering continues in chunks after the overlay is hidden; _render_item requires it done
  await expect.poll(() => page.evaluate(() => window.__rendered), { timeout: 90_000 }).toBe(true)
}

// loads the anonymous account as a signed-out (read-only) visitor
export async function loadAnonymous(page: Page) {
  await page.goto('/')
  // read-only visitors are asked to sign in or stay anonymous on every visit (see index.svelte)
  await page.getByText('Stay Anonymous', { exact: true }).click({ timeout: 60_000 })
  await waitForApp(page)
}

// submits a test user's sign-in on the given url; it is not awaited in-page since the app reloads
// itself when the auth state changes
async function submitSignIn(page: Page, user: TestUser, url: string) {
  const token = await customToken(user)
  await page.goto(url)
  // fails fast if the served build predates the signInWithCustomToken export in client.ts
  await page.waitForFunction(() => !!window.firebase?.auth?.signInWithCustomToken, null, { timeout: 30_000 })
  await page.evaluate(token => {
    // as signIn() in index.svelte: marks the sign-in as pending so that the reload does not start as
    // an anonymous visitor (whose welcome prompt would otherwise stay open, queueing later modals)
    sessionStorage.setItem('mindpage_signin_pending', '1')
    document.cookie = '__session=signin_pending;max-age=600'
    ;(window as any).__e2e_signin_submitted = true // (this document's mark: the app's own reload replaces it, see signInLookOf)
    void window.firebase.auth.signInWithCustomToken(window.firebase.auth.getAuth(window.firebase), token)
  }, token)
}

// signs in as a test user on the given url and waits for the reloaded app to be signed in
export async function signIn(page: Page, user: TestUser, url = '/') {
  await submitSignIn(page, user, url)
  await expect
    .poll(() => page.evaluate(() => window._init_time > 0 && window._readonly === false).catch(() => false), {
      timeout: 90_000,
    })
    .toBe(true)
}

export type SignInRecovery = {
  stallMs?: number // how long an eligible document may stay as it is before the one reload (30 s)
  armed?: Promise<unknown> // where given, that clock starts only once this has resolved (a row that makes the fault on purpose)
  beforeReload?: () => void // called right before the one reload
}

// signIn for a row whose sign-in has met the Firestore emulator's lost Listen acknowledgement: in
// the kept traces of four red gates the stream that reached the signed-in page began past its
// first messages and had no ADD for its target, where a healthy stream begins with it.
// The SDK disregards a target's documents while its add is unacknowledged, so the app got no first
// snapshot and never began to initialize (the vault's issue "E2E Sign In Got No Items For 90
// Seconds In A Full Gate"; why the emulator does it is open). Here a document that signInLookOf
// calls eligible (a replacement of the submitting one, with the expected user, uninitialized, no
// dialog) is reloaded ONCE where it stays so for `stallMs`; the one budget of 90 s covers the
// app's own navigation, the stall, the reload and every look. Any other page fails as with
// signIn. Resolves to whether the page was reloaded; the reload is logged
export async function signInRecovering(page: Page, user: TestUser, url = '/', recovery: SignInRecovery = {}): Promise<boolean> {
  await submitSignIn(page, user, url)
  const look = `(${signInLookOf.toString()})(window, ${JSON.stringify(user.uid)})`
  // settles with `late` where the work does not settle within the time
  const within = <T>(work: Promise<T>, ms: number, late: T) =>
    new Promise<T>(resolve => {
      const timer = setTimeout(() => resolve(late), Math.max(0, ms))
      const settle = (value: T) => (clearTimeout(timer), resolve(value))
      work.then(settle, () => settle(late))
    })
  return awaitSignedIn({
    who: user.email,
    look: timeoutMs => within<SignInLook>(page.evaluate(look), timeoutMs, null),
    reload: async timeoutMs => {
      recovery.beforeReload?.()
      await page.reload({ waitUntil: 'commit', timeout: Math.max(1, timeoutMs) })
    },
    now: Date.now,
    sleep: ms => new Promise(resolve => setTimeout(resolve, ms)),
    log: line => console.warn(line),
    budgetMs: 90_000,
    stallMs: recovery.stallMs,
    armed: recovery.armed,
  })
}

// signs in as the admin uid and loads the anonymous account with write access (see ADMIN).
// github interception is an INVARIANT of every admin load, not a per-caller choice: all
// olcan/mind.items api traffic is served or failed CLOSED locally (network dependence, rate
// limits, and nondeterministic upstream item text would all leak into the deterministic gate;
// requests outside that repo route are not covered -- nothing in the gate makes them).
// LOCAL-ONLY, fail-fast: the gate requires the mind.items checkout and always uses the fake
// token -- there is no real-github mode (an ambient GITHUB_TOKEN must never leak into a traced
// browser context, and a post-navigation token swap could not establish one reliably anyway)
async function prepareAdminLoad(page: Page): Promise<void> {
  const local = await interceptMindItems(page)
  if (!local)
    throw new Error(
      'mind.items local checkout required (default ../mind.items, override with MIND_ITEMS_DIR): the mind.items install path never uses real github'
    )
  await useGithubToken(page)
}

// the admin load itself (its rules are above, at its preparation): recovers via signInRecovering
// (one reload of a stalled signed-in page after 30 s, logged) since every recorded 90 s sign-in
// stall in full gates struck an admin load on the anonymous account; resolves to whether the
// page was reloaded
export async function loadAdmin(page: Page, recovery?: SignInRecovery): Promise<boolean> {
  await prepareAdminLoad(page)
  const reloaded = await signInRecovering(page, ADMIN, '/?user=anonymous', recovery)
  await waitForApp(page)
  return reloaded
}

// strict admin load (no recovery reload): used by the opening normal admin sign-in test,
// controls that prove the fault without recovery, and any caller that must stay strict
export async function loadAdminStrict(page: Page): Promise<void> {
  await prepareAdminLoad(page)
  await signIn(page, ADMIN, '/?user=anonymous')
  await waitForApp(page)
}

// signs in as a regular user and loads their personal account
export async function loadUser(page: Page, user: TestUser) {
  await signIn(page, user, '/')
  // the identity the browser signed in as is the fixture the helper created (see adminAuth)
  // (window._user exposes the auth profile's display name as full_name, see index.svelte)
  expect(await page.evaluate(() => [window._user.uid, window._user.full_name])).toEqual([user.uid, user.displayName])
}

// installs a mind.items item via /_install and resolves to the alert message if the command failed,
// otherwise null; a (root) install confirms with "Installed #x [OK]", then recommends reloading if
// new items contain init or welcome code ([Reload] [Skip]), and resolves once these are dismissed
export async function install(page: Page, path: string): Promise<string | null> {
  let out: string | null | undefined
  const result = page
    .evaluate(
      text =>
        Promise.resolve(window._create(text, { command: true, return_alerts: true })).then(out =>
          typeof out == 'string' ? out : null
        ),
      `/_install ${path}`
    )
    .then(r => (out = r))
  const settledOr = (button: string) => async () =>
    out !== undefined || (await page.getByText(button, { exact: true }).isVisible())
  await expect.poll(settledOr('OK'), { message: `/_install ${path}`, timeout: 120_000 }).toBe(true)
  if (out === undefined) {
    await page.getByText('OK', { exact: true }).click()
    await expect.poll(settledOr('Skip'), { message: `/_install ${path} after OK`, timeout: 30_000 }).toBe(true)
    if (out === undefined) await page.getByText('Skip', { exact: true }).click() // reload happens in later tests anyway
    await result
  }
  return out ?? null
}

// fake token seeded by loadAdmin for intercepted local olcan/mind.items requests (never a real token)
export const FAKE_GITHUB_TOKEN = 'e2e-local'

// /_install prompts for a github personal access token (see index.svelte) unless one is stored, so
// loadAdmin seeds the fake one, which works because that repository route is always intercepted;
// parameterless and private -- a real token must never be copied into a traced browser context
async function useGithubToken(page: Page) {
  await page.addInitScript(tok => {
    if (window === window.top && location.protocol.startsWith('http')) localStorage.setItem('mindpage_github_token', tok)
  }, FAKE_GITHUB_TOKEN)
}

export async function inspectDoc(raw: Record<string, any>, secret?: string) {
  const rawSerialized = JSON.stringify(raw)
  const plainSerialized =
    secret && typeof raw.cipher == 'string'
      ? await (await import('../../src/crypto.js')).decryptWithSecret(raw.cipher, secret)
      : ''
  return { raw, rawSerialized, plainSerialized, combined: `${rawSerialized}\n${plainSerialized}` }
}

// reads a Firestore `items/<id>` document behind the app, serializing the raw record and (when
// `secret` is given for an encrypted personal item) its decrypted payload
export async function itemRecord(id: string, secret?: string) {
  const snap = await firestore().collection('items').doc(id).get()
  expect(snap.exists, `items/${id} exists`).toBe(true)
  return inspectDoc(snap.data()!, secret)
}

// reads all Firestore `history` copies for `items/<id>` behind the app
export async function historyRecords(id: string, secret?: string) {
  const snap = await firestore().collection('history').where('item', '==', id).get()
  return Promise.all(snap.docs.map(async d => ({ id: d.id, ...(await inspectDoc(d.data(), secret)) })))
}

// live and saved write-settlement and token-attribute flags for an item in the page
export function readItemState(page: Page, label: string) {
  return page.evaluate(name => {
    const raw = (window as any).__items.find((i: any) => i.labelText == name)
    if (!raw) return null
    return {
      id: raw.id as string,
      savedId: (raw.savedId ?? null) as string | null,
      saving: !!raw.saving,
      saveTask: !!raw.saveTask,
      unacked: (raw.unackedWrites?.length ?? 0) as number,
      textMatches: raw.text === raw.savedText,
      attrMatches: !!(window as any)._.isEqual(raw.attr, raw.savedAttr),
      hasAttrToken: !!(raw.attr && 'token' in raw.attr),
      hasSavedAttrToken: !!(raw.savedAttr && 'token' in raw.savedAttr),
      editing: !!raw.editing,
    }
  }, label)
}

export async function waitWritesSettled(page: Page, label: string) {
  await expect
    .poll(
      async () => {
        const s = await readItemState(page, label)
        return !!s && !!s.savedId && !s.saving && !s.saveTask && s.unacked === 0 && s.textMatches
      },
      { message: `${label} writes settled`, timeout: 30_000 }
    )
    .toBe(true)
}

// serves github api requests for olcan/mind.items from a local checkout (default ../mind.items,
// override with MIND_ITEMS_DIR), so that /install works offline, within rate limits, and against
// uncommitted item changes; returns false (no interception) if the directory is missing
export async function interceptMindItems(page: Page): Promise<boolean> {
  const dir = resolve(process.env.MIND_ITEMS_DIR ?? '../mind.items')
  if (!existsSync(dir)) return false
  // reproducible synthetic commit identity stored in installed items' attr (install fetches and
  // records the latest sha; nothing compares it unless a test explicitly invokes /_updates, and
  // then a stable value keeps that behavior deterministic)
  const sha = 'local-e2e'
  // after installing, the app watches the local repo via /watch/... (see watchLocalRepo), which the
  // production server only serves in dev mode; answer with no events to keep it quiet
  await page.route('**/watch/**', route => route.fulfill({ status: 200, contentType: 'application/json', body: '[]' }))
  await page.route('https://api.github.com/repos/olcan/mind.items/**', route => {
    const url = new URL(route.request().url())
    const path = url.pathname.replace('/repos/olcan/mind.items/', '')
    const json = (status: number, body: unknown) =>
      route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) })
    if (path == 'commits') {
      const file = url.searchParams.get('path') ?? ''
      if (!existsSync(resolve(dir, file))) return json(200, [])
      return json(200, [{ sha, commit: { message: 'local checkout', author: { date: new Date().toISOString() } } }])
    }
    if (path.startsWith('contents/')) {
      const file = decodeURIComponent(path.slice('contents/'.length))
      const abs = resolve(dir, file)
      if (!abs.startsWith(dir) || !existsSync(abs)) return json(404, { message: 'Not Found' })
      const content = readFileSync(abs).toString('base64')
      return json(200, {
        type: 'file',
        path: file,
        name: file.split('/').pop(),
        sha,
        content,
        encoding: 'base64',
      })
    }
    // FAIL CLOSED: this route must never continue to the network -- an unmodeled endpoint
    // reaching real github (with the fake token) would silently break the local-only contract
    return json(404, { message: `unmodeled mind.items api path in e2e interception: ${path}` })
  })
  return true
}
