import { EventEmitter } from 'events'
import http from 'http'
import { expect, test, type ConsoleMessage, type Page, type Request, type Route } from '@playwright/test'
import { FieldValue } from 'firebase-admin/firestore'
import { isolateEmulatorWebChannelPosts, type WebChannelTransport } from './emulator_webchannel.js'
import { OWED_STORE_CLEANUPS_KEY, parseOwedStoreCleanups } from '../../src/hidden_gc.js'
import { ALICE, customToken, firestore, loadUser, secretFor, waitForApp, waitWritesSettled, lanePort, laneProjectId, type TestUser } from './helpers.js'
import { isPermissionError } from './permission_lines.js'
// @ts-expect-error host.js is plain js shared with the node server, without a declaration file
import { SHARED_LOCAL_HOST } from '../../src/host.js'

// personal account path: first sign-in (welcome item, secret phrase), encrypted items, the secret on
// a new device, sharing by key with anonymous visitors, and sign-out
test.describe.configure({ mode: 'serial' })
test.setTimeout(180_000)

const PHRASE = 'correct horse battery staple'

// answers a secret phrase prompt (see getSecretPhrase in index.svelte)
async function enterPhrase(page: Page, prompt: RegExp, phrase: string, button: string) {
  await expect(page.getByText(prompt)).toBeVisible({ timeout: 60_000 })
  await page.fill('#modal-input', phrase)
  await page.locator('.modal .button.confirm', { hasText: button }).click()
}

// the firestore document of an item, as stored (encrypted or not)
async function stored(page: Page, name: string) {
  const id = await page.evaluate(name => window._item(name)?.saved_id, name)
  expect(id, `${name} saved`).toBeTruthy()
  return (await firestore().collection('items').doc(id!).get()).data()!
}

// stores the secret as a returning device would have it, before signing in (see secretFor)
async function withSecret(page: Page) {
  // the app reloads itself a moment after a sign-out shows its signed-out page (the cache cleared first),
  // later on a loaded host: a navigation that meets that reload is aborted and is made again (the full
  // gate, 2026-10-28, twice: the shared-page row's second round after its Sign Out)
  await page.goto('/').catch(async e => {
    if (!String(e?.message).includes('ERR_ABORTED')) throw e
    await page.goto('/')
  })
  await page.evaluate(secret => {
    localStorage.setItem('mindpage_secret', secret)
    // the reader now DEFAULTS ON (absent flag = enabled; exact 'off' is the emergency/legacy
    // override — see kdfEnabled in index.svelte). the legacy v0 rows of this suite keep their
    // intentional pre-KDF semantics via explicit 'off'; the KDF rows deliberately CLEAR the flag
    // to exercise the production default
    localStorage.setItem('mindpage_kdf', 'off')
  }, secretFor(ALICE, PHRASE))
}

const savedId = (page: Page, name: string) => page.evaluate(name => window._item(name, true)?.saved_id ?? null, name)

// the account's hidden document holding a given store NAME, or null. names live inside the
// ciphertext, so this decrypts — which is also why an account-wide COUNT can never identify one
async function findStoreDoc(name: string) {
  return (await findStore(name))?.id ?? null
}

// all hidden documents of ALICE holding a store NAME together with their decrypted state
async function findStores(name: string): Promise<{ id: string; item: any }[]> {
  const { decryptWithSecret } = await import('../../src/crypto.js')
  const snap = await firestore().collection('items').where('user', '==', ALICE.uid).where('hidden', '==', true).get()
  const found: { id: string; item: any }[] = []
  for (const doc of snap.docs) {
    try {
      const plain = JSON.parse(await decryptWithSecret(doc.data().cipher, secretFor(ALICE, PHRASE)))
      const wrapper = JSON.parse(plain.text)
      if (wrapper.name == name) found.push({ id: doc.id, item: wrapper.item })
    } catch {} // an unrelated corrupt or foreign-keyed record: not ours to identify
  }
  return found
}

// the account's hidden document holding a store NAME together with its decrypted state, or null
async function findStore(name: string): Promise<{ id: string; item: any } | null> {
  return (await findStores(name))[0] ?? null
}

const readOwedNote = async (page: Page) =>
  parseOwedStoreCleanups(await page.evaluate(key => localStorage.getItem(key), OWED_STORE_CLEANUPS_KEY))

test('first sign-in copies the welcome item and sets up a secret phrase that encrypts items', async ({ page }) => {
  await loadUser(page, ALICE)
  // an empty account is seeded with the anonymous account's welcome item (/_welcome), whose save
  // triggers the prompt for a new secret phrase
  await enterPhrase(page, /Choose a .*secret phrase/, PHRASE, 'Continue')
  await enterPhrase(page, /Confirm your new secret phrase/, PHRASE, 'Confirm')
  await waitForApp(page)
  await expect
    .poll(() => page.evaluate(() => window._items().map(item => item.text.split(' ')[0])))
    .toEqual(['Welcome'])
  // the phrase is kept as a hash with the uid (see secretFor), never the phrase itself; it is
  // published LAST (adoptFreshFixedSecret in src/secret.ts: after the key derivation in the kdf
  // worker and the server's re-confirmation that the account is still empty), so the dialog's
  // confirm precedes the stored hash by hundreds of milliseconds on a loaded host (the full
  // gate of 2026-10-28 read null 400 ms after it)
  await expect.poll(() => page.evaluate(() => localStorage.getItem('mindpage_secret')), { timeout: 30_000 }).toBe(secretFor(ALICE, PHRASE))
  // items are stored encrypted: cipher only, text and attr nulled
  await page.evaluate(() => void window._create('#e2e_private secret text 12345'))
  await expect.poll(() => savedId(page, '#e2e_private'), { timeout: 30_000 }).toBeTruthy()
  const doc = await stored(page, '#e2e_private')
  expect(doc.user).toBe(ALICE.uid)
  expect(doc.text).toBeNull()
  expect(doc.attr).toBeNull()
  expect(doc.cipher).toMatch(/^[A-Za-z0-9+/=]{40,}$/)
  expect(await page.evaluate(() => window.__items.every(item => !!item.savedId))).toBe(true) // welcome item too
  // a server-served first revision grants hidden-index authority once its application settles
  // (the receipt-time grant used to be reset by initialize(), leaving server-first loads
  // unauthoritative forever)
  await expect.poll(() => page.evaluate(() => (window as any).__hiddenAuthoritative), { timeout: 15_000 }).toBe(true)
  // reloading with the stored secret decrypts without prompting
  await page.reload()
  await waitForApp(page)
  await expect
    .poll(() => page.evaluate(() => window._item('#e2e_private', true)?.text ?? null))
    .toContain('secret text 12345')
  expect(await page.locator('#modal-input').count()).toBe(0)
  // a warm-cache initialization (secret retained) is confirmed by the server with a
  // metadata-only snapshot that can arrive WHILE initialization runs: the queued settlement
  // must await initialization and still grant (round 8: it was discarded, leaving warm-cache
  // loads unauthoritative until the next data change)
  await expect.poll(() => page.evaluate(() => (window as any).__hiddenAuthoritative), { timeout: 15_000 }).toBe(true)
})

test('a new device must enter the phrase; a wrong one asks before discarding and signing out', async ({ page }) => {
  // LEGACY (reader 'off' override) contract: under the default-on reader a wrong phrase enters
  // the session's retry flow (unit-pinned in kdf_session.spec) instead of this terminal modal;
  // this row pins the frozen v0 path, so the emergency override is seeded deliberately
  await page.goto('/')
  await page.evaluate(() => localStorage.setItem('mindpage_kdf', 'off'))
  await loadUser(page, ALICE) // fresh context: no secret in localStorage
  await enterPhrase(page, /Enter your secret phrase/, 'wrong phrase', 'Continue')
  await expect(page.getByText(/Unable to access your account/)).toBeVisible({ timeout: 60_000 })
  // ask-always: discard is never the default; Enter stays open and only Sign Out & Discard signs out
  await page.keyboard.press('Enter')
  await page.evaluate(() => new Promise<void>(r => setTimeout(() => requestAnimationFrame(() => r()), 0)))
  await expect(page.locator('.background.visible .modal .button.extra', { hasText: 'Sign Out & Discard' })).toBeVisible()
  await page.locator('.modal .button.extra', { hasText: 'Sign Out & Discard' }).click()
  // signed out: back to the anonymous account as a read-only visitor, credentials cleared
  await expect(page.getByText('Stay Anonymous', { exact: true })).toBeVisible({ timeout: 60_000 })
  expect(
    await page.evaluate(() => [localStorage.getItem('mindpage_secret'), localStorage.getItem('mindpage_user')])
  ).toEqual([null, null])
  // the right phrase decrypts the account
  await loadUser(page, ALICE)
  await enterPhrase(page, /Enter your secret phrase/, PHRASE, 'Continue')
  await waitForApp(page)
  await expect
    .poll(() => page.evaluate(() => window._item('#e2e_private', true)?.text ?? null))
    .toContain('secret text 12345')
})

// ONE lifecycle for "stall the firestore channel, then let it go", shared by the two slow-cache
// tests. requests are DELAYED, not frozen: a channel held indefinitely is abandoned by the sdk and
// does not recover when resumed, which fails for a reason unrelated to what these tests assert.
// `active` counts only requests STILL held — leaving an entry whose timer already resumed it made
// the old `held.length` a lie that a test then waited on
function holdFirestore(page: Page) {
  let blocked = true
  let epoch = 0
  page.on('framenavigated', frame => {
    if (frame === page.mainFrame()) epoch++
  })
  const held = new Map<() => void, number>() // entry -> the navigation epoch that requested it
  const install = () =>
    page.route(/:8080\/google\.firestore/, route => {
      const go = () => void route.continue().catch(() => {}) // the sign-in reload kills routes
      if (!blocked) return go()
      let entry!: () => void
      const timer = setTimeout(() => {
        held.delete(entry)
        go()
      }, 8_000)
      entry = () => {
        clearTimeout(timer)
        held.delete(entry)
        go()
      }
      held.set(entry, epoch)
    })
  return {
    install,
    get epoch() {
      return epoch
    },
    release: () => {
      blocked = false
      for (const entry of [...held.keys()]) entry()
    },
    // requests still held FOR A GIVEN NAVIGATION. counting all of them let a request from the
    // signed-out page, retained until its 8s timer, satisfy an assertion about the signed-in one
    activeAt: (at: number) => [...held.values()].filter(held => held == at).length,
  }
}

// counts the app's own "keep waiting for the server" decision PER PAGE LOAD, so a late log from
// the signed-out navigation cannot satisfy an assertion about the signed-in one
function watchCacheWait(page: Page) {
  // NAVIGATION COMMIT, not `load`: the app clears mindpage_signin_pending before its own load
  // event, so a load-counted epoch tagged the signed-in page's decision with the signed-out page's
  // number and a late decision from the old page could satisfy the assertion
  let epoch = 0
  let decided = -1
  page.on('framenavigated', frame => {
    if (frame === page.mainFrame()) epoch++
  })
  page.on('console', message => {
    if (message.text().includes('ignoring first snapshot from cache (waiting for server)')) decided = epoch
  })
  return {
    get epoch() {
      return epoch
    },
    get decided() {
      return decided
    },
  }
}

test('a slow first connection does not reset the account to empty', async ({ page }) => {
  // a fresh device has an empty persistent cache; if the firestore channel is slow, the empty
  // cache snapshot must not initialize the account (which would create a welcome item and, on a
  // device without the secret, prompt for a NEW phrase over the existing items)
  await withSecret(page)
  const channel = holdFirestore(page)
  await channel.install()
  try {
    // sign in without waiting for initialization (as signIn in helpers, which polls past it)
    const token = await customToken(ALICE)
    await page.waitForFunction(() => !!window.firebase?.auth?.signInWithCustomToken, null, { timeout: 30_000 })
    await page.evaluate(token => {
      sessionStorage.setItem('mindpage_signin_pending', '1')
      document.cookie = '__session=signin_pending;max-age=600'
      void window.firebase.auth.signInWithCustomToken(window.firebase.auth.getAuth(window.firebase), token)
    }, token)
    // the reload into the signed-in app clears the pending flag before initializing
    await page.waitForFunction(() => !sessionStorage.getItem('mindpage_signin_pending'), null, { timeout: 30_000 })
    // NO positive milestone exists for THIS case, and review's suggested one does not fire here:
    // with the channel stalled and an EMPTY cache the sdk emits no first snapshot at all, so the
    // app never reaches the `wait_for_server` decision that logs. the state under test is exactly
    // "nothing has arrived and nothing was invented", which only a quiet window can evidence.
    // waiting for the listen to be held first makes the window mean something
    // FROZEN epoch: polling channel.epoch would follow an unexpected later navigation
    const epoch = channel.epoch
    await expect.poll(() => channel.activeAt(epoch)).toBeGreaterThan(0)
    await page.waitForTimeout(1_500)
    expect(await page.evaluate(() => window._init_time > 0)).toBe(false) // undefined until init
    expect(await page.getByText(/Choose a .*secret phrase/).count()).toBe(0)
    channel.release()
    await expect
      .poll(() => page.evaluate(() => window._init_time > 0 && window._readonly === false).catch(() => false), {
        timeout: 90_000,
      })
      .toBe(true)
    await waitForApp(page)
    const names = await page.evaluate(() => window._items().map(item => item.name))
    expect(names).toContain('#e2e_private') // account intact, no welcome item added
    expect(names.filter(name => name == '#e2e_private')).toHaveLength(1)
  } finally {
    channel.release() // however this test ends, no route is left held
  }
})

test('shared items are stored in the clear and visible to anonymous visitors by key', async ({ page, browser }) => {
  await withSecret(page)
  await loadUser(page, ALICE)
  await waitForApp(page)
  await page.evaluate(() => void window._create('#e2e_shared hello visitors'))
  await expect.poll(() => savedId(page, '#e2e_shared'), { timeout: 30_000 }).toBeTruthy()
  expect((await stored(page, '#e2e_shared')).cipher).toBeTruthy()
  await page.evaluate(() => window._item('#e2e_shared')!.share('e2e-key', 0)) // indexed, so it is shown (not just accessible)
  await expect
    .poll(() => stored(page, '#e2e_shared'), { timeout: 30_000 })
    .toMatchObject({
      cipher: null,
      text: '#e2e_shared hello visitors',
      attr: { shared: { keys: ['e2e-key'] } },
    })
  const context = await browser.newContext() // a signed-out visitor
  try {
    const visitor = await context.newPage()
    await visitor.goto(`/?shared=${ALICE.uid}/e2e-key`)
    await waitForApp(visitor)
    expect(await visitor.evaluate(() => window._readonly)).toBe(true)
    expect(await visitor.evaluate(() => window._items().map(item => item.name))).toEqual(['#e2e_shared'])
    expect(await visitor.evaluate(() => window.__hideIndex)).toBe(1) // shown, not just accessible
    expect(await visitor.evaluate(() => (window as any)._name_item('#e2e_shared')), 'shared view resolves _name_item to null').toBeNull()
    // the header names the sharer via /user/<uid> (the display name of the signed-in profile)
    await expect(visitor.locator('.header .status .center .subtitle')).toHaveText(/shared by Alice/)
  } finally {
    await context.close()
  }
  // unsharing encrypts the item again
  await page.evaluate(() => window._item('#e2e_shared')!.unshare('e2e-key'))
  await expect.poll(() => stored(page, '#e2e_shared'), { timeout: 30_000 }).toMatchObject({ text: null, attr: null })
  expect((await stored(page, '#e2e_shared')).cipher).toBeTruthy()
})

test('direct typed reads and dependency prefixes are memoized, evaluation scripts cache-friendly; deep reads follow a dependency edit and a dependency identity change (init_perf)', async ({ page }) => {
  // the read memo (readMemo in index.svelte): a DIRECT typed read is served from the memo on
  // repeat (window._read_memo counts hits and misses); a deep read is rebuilt from the memoized
  // direct reads, so it follows a dependency's text edit (a new hash) and a dependency IDENTITY
  // change with the same text (a duplicate-label twin outliving the original); the dependency is
  // the hidden tag #_e2e_memo_dep (dependencies come from hidden tags, see itemDeps). the
  // dependency PART of a deep read is memoized too (depsPrefixMemo, window._deps_prefix_memo),
  // keyed by the dependency ids, hashes and async flags, so it follows both changes as well. an
  // EVALUATION's script keeps its strict directive inside the wrapper (its top level sloppy: for
  // this script shape and indirect eval, V8's compilation cache served a repeated identical script
  // only then) and runs its replacement passes over the item's own part and the code only when the
  // dependency part carries no macro or $ token
  await withSecret(page)
  await loadUser(page, ALICE)
  await waitForApp(page)
  const dep = (n: number) => `#e2e_memo_dep\n\`\`\`js\nconst E2E_MEMO = ${n}\nconst E2E_MEMO_ID = "$id"\nfunction e2e_memo_strict() { return this === undefined }\n\`\`\``
  await page.evaluate(t => void window._create(t), dep(1))
  await page.evaluate(() => void window._create('#e2e_memo_user #_e2e_memo_dep\n```js\nE2E_MEMO\nconst E2E_OWN_NAME = "$name"\n```'))
  // a dependency carrying a $ token (its dependents keep the whole-script replacement passes)
  await page.evaluate(() => void window._create('#e2e_memo_tokendep\n```js\nconst E2E_DEP_NAME = "$name"\n```'))
  await page.evaluate(() => void window._create('#e2e_memo_tokenuser #_e2e_memo_tokendep\n```js\nE2E_DEP_NAME\n```'))
  // a dependent whose own block does not reference the dependency (the include_deps table)
  await page.evaluate(() => void window._create('#e2e_memo_incl #_e2e_memo_dep\n```js\nconst E2E_INCL = 1\n```'))
  // a dependency with a markdown macro outside its js block and a $ token inside it, and its
  // dependent: a transient read (eval_macros with replace_items) must run the macro ONCE
  await page.evaluate(() => void window._create('#e2e_memo_macrodep <<++window.__e2e_counter>>\n```js\nconst E2E_MACRO_VALUE = "$name"\n```'))
  await page.evaluate(() => void window._create('#e2e_memo_macrouser #_e2e_memo_macrodep\n```js\nconst E2E_MACRO_USER = 1\n```'))
  // a $cid-only dependency (plain, escaped, and adjacent $cid tokens) and a code-macro dependency
  // (fallback) to pin debug_store replay and non-repetition across memo clear, edit, and id swap
  const cidDep = (n: number) =>
    `#e2e_memo_ciddep\n\`\`\`js\nconst E2E_CID_VER = ${n}\nconst E2E_CID_VAL = "$cid"\nconst E2E_CID_ESC = "\\\\$cid"\nconst E2E_CID_ADJ = "$cid$cid"\n\`\`\``
  await page.evaluate(t => void window._create(t), cidDep(1))
  await page.evaluate(() =>
    void window._create('#e2e_memo_ciduser #_e2e_memo_ciddep\n```js\nconst E2E_CID_OWN = "$cid"\nconst E2E_CID_OWN_ESC = "\\\\$cid"\nconst E2E_CID_OWN_ADJ = "$cid$cid"\n```'),
  )
  await page.evaluate(() =>
    void window._create('#e2e_memo_cmacdep\n```js\nconst E2E_CMAC = @{ ++window.__e2e_dbg_dep_cmac; JSON.stringify("cmac_ok") }@\n```'),
  )
  await page.evaluate(() => void window._create('#e2e_memo_cmacuser #_e2e_memo_cmacdep\n```js\nE2E_CMAC\n```'))
  const allFixtureNames = [
    '#e2e_memo_user', '#e2e_memo_dep', '#e2e_memo_tokendep', '#e2e_memo_tokenuser',
    '#e2e_memo_incl', '#e2e_memo_macrodep', '#e2e_memo_macrouser',
    '#e2e_memo_ciddep', '#e2e_memo_ciduser', '#e2e_memo_cmacdep', '#e2e_memo_cmacuser',
  ]
  await expect
    .poll(() => page.evaluate(names => names.every(n => !!window._item(n, true)?.saved_id), allFixtureNames), {
      timeout: 30_000,
    })
    .toBe(true)
  const prefixStats = () => page.evaluate(() => ({ ...(window as any)._deps_prefix_memo }))
  const deep = () => page.evaluate(() => window._item('#e2e_memo_user')!.read_deep('js', { replace_ids: true }))
  const first = await deep()
  const depId = await page.evaluate(() => window._item('#e2e_memo_dep')!.id)
  expect(first).toContain('const E2E_MEMO = 1')
  expect(first, 'the dependency read substitutes its own id').toContain(`const E2E_MEMO_ID = "${depId}"`)
  // a repeated deep read does no read work: its dependency part comes from the prefix memo (one
  // hit, no miss) and its direct reads are not repeated (their counters do not move); a repeated
  // DIRECT typed read of the dependency is served from the direct memo (work counts, not string
  // comparisons; the counters are read and the reads made in one synchronous evaluation)
  const repeat = await page.evaluate(() => {
    const w = window as any
    const snap = () => ({ read: { ...w._read_memo }, prefix: { ...w._deps_prefix_memo } })
    const before = snap()
    const text = w._item('#e2e_memo_user').read_deep('js', { replace_ids: true })
    const after = snap()
    const direct = w._item('#e2e_memo_dep').read('js', { replace_ids: true })
    return { before, text, after, direct, afterDirect: snap() }
  })
  expect(repeat.text).toBe(first)
  expect(repeat.after.prefix.hits, 'the dependency prefix was served from the memo').toBe(repeat.before.prefix.hits + 1)
  expect(repeat.after.prefix.misses, 'the dependency prefix was not reassembled').toBe(repeat.before.prefix.misses)
  expect(repeat.after.read, 'no direct read was made for the repeated deep read').toEqual(repeat.before.read)
  expect(repeat.direct).toContain('const E2E_MEMO = 1')
  expect(repeat.afterDirect.read.hits, 'the direct read hits').toBe(repeat.after.read.hits + 1)
  expect(repeat.afterDirect.read.misses, 'no miss on the repeated direct read').toBe(repeat.after.read.misses)
  // the evaluation script: sloppy at its top level with the strict directive inside the wrapper,
  // the dependency part once at its place before the own part, and the $ tokens replaced in the
  // own part (a token-free dependency part) as in a dependency that carries one (the whole
  // script's passes, where the dependency's token takes the EVALUATING item's name, as before)
  const script = await page.evaluate(() => {
    const w = window as any
    const user = w._item('#e2e_memo_user')
    const text: string = user.eval('E2E_OWN_NAME', { trigger: 'e2e_script', skip_eval: true })
    const wrapperAt = text.indexOf('(() => {')
    return {
      head: text.slice(0, 10),
      strictInside: text.indexOf("'use strict';") > wrapperAt && wrapperAt > 0,
      depOnce: text.split('const E2E_MEMO = 1').length - 1,
      depBeforeOwn: text.indexOf('const E2E_MEMO = 1') < text.indexOf('const E2E_OWN_NAME'),
      ownReplaced: text.includes('const E2E_OWN_NAME = "#e2e_memo_user"'),
      value: user.eval('E2E_OWN_NAME', { trigger: 'e2e_script2' }),
      tokenValue: w._item('#e2e_memo_tokenuser').eval('E2E_DEP_NAME', { trigger: 'e2e_script3' }),
      debugLists: Object.keys(user.debug_store).includes('e2e_script2') && String(user.debug_store['e2e_script2']).includes('E2E_OWN_NAME'),
    }
  })
  expect(script).toEqual({ head: 'undefined;', strictInside: true, depOnce: 1, depBeforeOwn: true, ownReplaced: true, value: '#e2e_memo_user', tokenValue: '#e2e_memo_tokenuser', debugLists: true })
  // text parity with read_deep: the split path's script carries the prefix exactly as read_deep
  // reads it (the $name of the own part replaced, the dependency part verbatim), and a forwarded
  // comment_deps keeps read's html comments for the dependencies AND the item (the own comment
  // line is read's, not a copy); a forwarded include_deps suppresses the dependencies exactly when
  // read_deep did — for false and for an explicit undefined or null, not when absent or true
  const parity = await page.evaluate(() => {
    const w = window as any
    const user = w._item('#e2e_memo_user')
    const opts = { exclude_async_deps: true, replace_ids: true, remove_empty_lines: true, remove_comment_lines: true, remove_tests_and_benchmarks: true }
    const expected = user.read_deep('js', opts).replace(/\$name/g, '#e2e_memo_user')
    const text: string = user.eval('E2E_OWN_NAME', { trigger: 'e2e_parity', skip_eval: true })
    const commented: string = user.eval('E2E_OWN_NAME', { trigger: 'e2e_parity2', skip_eval: true, comment_deps: true })
    const typeOf = (o: object) => w._item('#e2e_memo_incl').eval('typeof E2E_MEMO', { trigger: 'e2e_parity3', ...o })
    return {
      prefixVerbatim: text.includes(expected),
      commented: commented.includes('<!-- #e2e_memo_dep -->') && commented.includes('<!-- #e2e_memo_user -->') && !commented.includes('/* js @ #e2e_memo_user */'),
      include: [typeOf({}), typeOf({ include_deps: true }), typeOf({ include_deps: false }), typeOf({ include_deps: undefined }), typeOf({ include_deps: null })],
    }
  })
  expect(parity).toEqual({ prefixVerbatim: true, commented: true, include: ['number', 'number', 'undefined', 'undefined', 'undefined'] })
  // the three wrappers keep the prefix's functions and the evaluated code strict (`this` of an
  // ordinary function is undefined); the start form runs read-only so its output is not written
  const strict = await page.evaluate(async () => {
    const w = window as any
    const user = w._item('#e2e_memo_user')
    const code = '[e2e_memo_strict(), (function () { return this === undefined })()]'
    return {
      sync: user.eval(code, { trigger: 'e2e_strict' }),
      simple: await user.eval(code, { trigger: 'e2e_strict2', async: true, async_simple: true }),
      start: await user.eval(code, { trigger: 'e2e_strict3', async: true, read_only: true }),
    }
  })
  expect(strict).toEqual({ sync: [true, true], simple: [true, true], start: [true, true] })
  // a transient evaluation read (eval_macros with replace_items: not memoizable) of a dependent whose
  // dependency carries a $ token: read_deep is taken at once, so the dependency's macro runs once
  const once = await page.evaluate(() => {
    const w = window as any
    w.__e2e_counter = 0
    const text: string = w._item('#e2e_memo_macrouser').eval('E2E_MACRO_VALUE', { trigger: 'e2e_once', skip_eval: true, eval_macros: true, replace_items: {} })
    return { counter: w.__e2e_counter, replaced: text.includes('const E2E_MACRO_VALUE = "#e2e_memo_macrouser"') }
  })
  expect(once).toEqual({ counter: 1, replaced: true })
  // whole-item deep reads bypass the prefix memo: their block selector is not in the key (a regex
  // supplies its source, a string is used as given: blockRegExp), so the two reads below must
  // differ — the first removes the dependency's js block, the second matches no block
  const whole = await page.evaluate(() => {
    const w = window as any
    const user = w._item('#e2e_memo_user')
    const before = { ...w._deps_prefix_memo }
    const removed = user.read('', { include_deps: true, remove_blocks: /js/ })
    const kept = user.read('', { include_deps: true, remove_blocks: '/js/' })
    return { before, after: { ...w._deps_prefix_memo }, removed, kept }
  })
  expect(whole.removed, 'the regex selector removed the dependency block').not.toContain('const E2E_MEMO')
  expect(whole.kept, 'the string selector matched no block').toContain('const E2E_MEMO = 1')
  expect(whole.after, 'whole-item reads touch no prefix memo counter').toEqual(whole.before)
  // debug_store pins (captured BEFORE memo clear, dependency edit, and same-label id swap; first
  // reads of the delayed slots happen AFTER all three mutations below): discovery without
  // formatting, default 'other', replacement before execution even on throw, skip_eval isolation,
  // live-source parity on token-free / $cid-only / fallback paths, sync & async, macro/callback
  // non-repetition, and bound hostile vs. unbound cyclic context
  const dbgSetup = await page.evaluate(async () => {
    const w = window as any
    w.__e2e_dbg_macro = 0
    w.__e2e_dbg_dep_cmac = 0
    w.__e2e_dbg_cid_cb = 0
    const user = w._item('#e2e_memo_user')
    const incl = w._item('#e2e_memo_incl')
    const cidUser = w._item('#e2e_memo_ciduser')
    const tokUser = w._item('#e2e_memo_tokenuser')
    const cmacUser = w._item('#e2e_memo_cmacuser')
    // discovery without formatting + default 'other' + replacement + throwing replacement + skip_eval
    const skipFreshBefore = Object.prototype.hasOwnProperty.call(w.__item(cidUser.id), 'debug_store')
    cidUser.eval('E2E_CID_VER', { trigger: 'e2e_dbg_skip_fresh', skip_eval: true, cid: 'cid_skip' })
    const skipFreshAfter = Object.prototype.hasOwnProperty.call(w.__item(cidUser.id), 'debug_store')
    user.eval('E2E_MEMO') // default trigger 'other'
    const otherDesc = Object.getOwnPropertyDescriptor(user.debug_store, 'other')
    const memoSnap = () => ({ read: { ...w._read_memo }, prefix: { ...w._deps_prefix_memo } })
    const discBefore = memoSnap()
    const hasOtherKey = Object.keys(user.debug_store).includes('other')
    const discAfter = memoSnap()
    user.eval('E2E_MEMO + 1', { trigger: 'e2e_dbg_rep' })
    user.eval('E2E_MEMO + 2', { trigger: 'e2e_dbg_rep' })
    const repText = String(user.debug_store['e2e_dbg_rep'])
    let threwMsg = ''
    try { user.eval('throw new Error("e2e_dbg_boom")', { trigger: 'e2e_dbg_rep' }) } catch (e: any) { threwMsg = String(e?.message ?? e) }
    const boomText = String(user.debug_store['e2e_dbg_rep'])
    user.eval('E2E_SKIP_NEW', { trigger: 'e2e_dbg_skip_new', skip_eval: true })
    user.eval('E2E_SKIP_OVER', { trigger: 'e2e_dbg_rep', skip_eval: true })
    const skipNewListed = Object.keys(user.debug_store).includes('e2e_dbg_skip_new')
    const afterSkipOver = String(user.debug_store['e2e_dbg_rep'])
    // capture exact live scripts pushed to _item_eval_js_full WITHOUT reading any delayed debug slot
    const live: Record<string, string> = {}
    const origArr = (w._item_eval_js_full ??= [])
    const origPush = origArr.push
    let capKey = ''
    origArr.push = function (...a: any[]) {
      if (capKey === 'delayed' && typeof a[0] === 'string' && a[0].includes("const __trigger = 'e2e_dbg_delayed';")) live[capKey] = a[0]
      else if (capKey && capKey !== 'delayed' && typeof a[0] === 'string') live[capKey] = a[0]
      return origPush.apply(this, a)
    }
    const capture = <T,>(k: string, fn: () => T): T => {
      capKey = k
      try { return fn() } finally { capKey = '' }
    }
    let nestedOut: any
    let asyncOut: any
    const cidVals: Record<string, any> = {}
    try {
      // pass inner source via a variable so outer incl.eval does not consume @{...}@ before user.eval runs
      w.__e2e_dbg_inner_src = 'const E2E_M = @{ ++window.__e2e_dbg_macro; "10" }@; window.__e2e_dbg_run = [E2E_MEMO, E2E_MEMO_ID, E2E_OWN_NAME, E2E_M]; window.__e2e_dbg_run'
      nestedOut = capture('delayed', () =>
        incl.eval('window._item("#e2e_memo_user").eval(window.__e2e_dbg_inner_src, { trigger: "e2e_dbg_delayed" })', { trigger: 'e2e_dbg_outer' }),
      )
      asyncOut = await capture('async_delayed', () =>
        user.eval('return [E2E_MEMO, E2E_MEMO_ID]', { trigger: 'e2e_dbg_async_delayed', async: true, async_simple: true }),
      )
      const cidExpr = 'window.__e2e_cid_run = [E2E_CID_VAL, E2E_CID_ESC, E2E_CID_ADJ, E2E_CID_OWN, E2E_CID_OWN_ESC, E2E_CID_OWN_ADJ, E2E_CID_VER]; window.__e2e_cid_run'
      cidVals.a = capture('cid_a', () => cidUser.eval(cidExpr, { trigger: 'e2e_cid_a', cid: 'cid_alpha' }))
      cidVals.b = capture('cid_b', () => cidUser.eval(cidExpr, { trigger: 'e2e_cid_b', cid: 'cid_beta' }))
      cidVals.none = capture('cid_none', () => cidUser.eval(cidExpr, { trigger: 'e2e_cid_none' }))
      cidVals.cb = capture('cid_cb', () =>
        cidUser.eval(cidExpr, { trigger: 'e2e_cid_cb', cid: () => { w.__e2e_dbg_cid_cb++; return 'cid_cb' } }),
      )
      cidVals.unusual = capture('cid_unusual', () => cidUser.eval(cidExpr, { trigger: 'e2e_cid_unusual', cid: 'cid $& 1' }))
      cidVals.async = await capture('cid_async', () =>
        cidUser.eval('return [E2E_CID_VAL, E2E_CID_ADJ, E2E_CID_VER]', { trigger: 'e2e_cid_async', cid: 'cid_async', async: true, async_simple: true }),
      )
      cidVals.fbTok = capture('fb_tok', () => tokUser.eval('E2E_DEP_NAME', { trigger: 'e2e_fb_tok' }))
      cidVals.fbCmac = capture('fb_cmac', () => cmacUser.eval('E2E_CMAC', { trigger: 'e2e_fb_cmac' }))
      w.__e2e_dbg_tojson = 0
      const hostileCtx = ['cid-hostile', "#a'b\"c\\d\ne</script>@{1+1}@$id```", { toJSON() { w.__e2e_dbg_tojson++; return 'lazy-json' } }]
      cidVals.hostile = capture('cid_hostile', () =>
        cidUser.eval('window.__e2e_cid_ctx_run = [E2E_CID_VAL, __eval_context[0], __eval_context[1]]; window.__e2e_cid_ctx_run', {
          trigger: 'e2e_cid_hostile', cid: 'cid_ctx', bind_context: true, context: hostileCtx,
        }),
      )
      Object.keys(cidUser.debug_store) // discovery must not trigger lazy toJSON formatting
      const cyc = Object.create(null)
      cyc.self = cyc
      cidVals.cyc = capture('cid_cyc', () =>
        cidUser.eval('[E2E_CID_VAL, 1 + 1]', { trigger: 'e2e_cid_cyc', cid: 'cid_cyc', context: cyc }),
      )
      // round 91 live-eval cases: (1) macro mutating options.cid to callback and getter call count,
      // (2) trigger macro generating DEPS_MARK before the real dependency insertion boundary
      w.__e2e_cid_mut_calls = 0
      w.__e2e_cid_mut_opts = { trigger: 'e2e_cid_mut', cid: 'abc' }
      w.__e2e_cid_mut_cb = (0, eval)("() => { window.__e2e_cid_mut_calls++; return 'changed' }")
      try {
        cidVals.mut = String(capture('cid_mut', () =>
          cidUser.eval('const z = @{(window.__e2e_cid_mut_opts.cid = window.__e2e_cid_mut_cb, 0)}@; E2E_CID_VAL', w.__e2e_cid_mut_opts),
        ))
      } catch (e: any) {
        cidVals.mut = `ERR: ${e?.name ?? ''}: ${e?.message ?? e}`
      }
      const cidMutCalls = w.__e2e_cid_mut_calls
      w.__e2e_cid_getter_calls = 0
      const cidGetterOpts = { trigger: 'e2e_cid_getter', get cid() { return 'c' + ++w.__e2e_cid_getter_calls } }
      cidVals.getter = String(capture('cid_getter', () => cidUser.eval('E2E_CID_VAL', cidGetterOpts)))
      const cidGetterCalls = w.__e2e_cid_getter_calls
      let trigGetterCalls = 0
      cidUser.eval('E2E_CID_VAL', { cid: 'x', skip_eval: true, get trigger() { trigGetterCalls++; return 'e2e_trig_cnt' } })
      const markTrigger = '@{String.fromCharCode(0,1,100,101,112,115,1,0)}@'
      let markTriggerSkipVal: string
      try {
        const skipScript: string = cidUser.eval('E2E_CID_VAL', { cid: 'x', trigger: markTrigger, skip_eval: true })
        markTriggerSkipVal = String((0, eval)(skipScript))
      } catch (e: any) {
        markTriggerSkipVal = `ERR: ${e?.name ?? ''}: ${e?.message ?? e}`
      }
      let markTriggerEvalVal: string
      try {
        markTriggerEvalVal = String(capture('cid_mark_trigger', () => cidUser.eval('E2E_CID_VAL', { cid: 'x', trigger: markTrigger })))
      } catch (e: any) {
        markTriggerEvalVal = `ERR: ${e?.name ?? ''}: ${e?.message ?? e}`
      }
      cidVals.regressions = {
        cidMutVal: cidVals.mut, cidMutCalls,
        cidGetterVal: cidVals.getter, cidGetterCalls,
        trigGetterCalls, markTriggerSkipVal, markTriggerEvalVal,
      }
      // round 93: token-free dependency path with an expandable header token must keep small-template cid order
      cidVals.tokenFreeHeaderCid = user.eval('"$cid"', {
        trigger: '$name',
        cid: (_match: string, _offset: number, source: string) => (source.includes('const E2E_MEMO = 1') ? 'full' : 'short'),
      })
    } finally {
      origArr.push = origPush
    }
    w.__e2e_dbg_live = live
    return {
      skipFreshBefore, skipFreshAfter, hasOtherKey, discUnchanged: JSON.stringify(discBefore) === JSON.stringify(discAfter),
      otherDesc: otherDesc ? { hasGet: typeof otherDesc.get === 'function', hasSet: otherDesc.set !== undefined, enumerable: otherDesc.enumerable, configurable: otherDesc.configurable } : null,
      repHas2: repText.includes('E2E_MEMO + 2') && !repText.includes('E2E_MEMO + 1'),
      threwMsg, boomReplaced: boomText.includes('e2e_dbg_boom') && !boomText.includes('E2E_MEMO + 2'),
      skipNewListed, afterSkipSame: afterSkipOver === boomText,
      nestedOut, asyncOut, cidVals,
      macroCount: w.__e2e_dbg_macro, depCmacCount: w.__e2e_dbg_dep_cmac, cidCbCount: w.__e2e_dbg_cid_cb,
      toJsonBeforeRead: w.__e2e_dbg_tojson,
    }
  })
  expect(dbgSetup.skipFreshBefore).toBe(false)
  expect(dbgSetup.skipFreshAfter, 'skip_eval creates no debug_store on a fresh item').toBe(false)
  expect(dbgSetup.hasOtherKey).toBe(true)
  expect(dbgSetup.discUnchanged, 'Object.keys discovery does no memo/read formatting').toBe(true)
  expect(dbgSetup.otherDesc).toEqual({ hasGet: true, hasSet: false, enumerable: true, configurable: true })
  expect(dbgSetup.repHas2, 'later eval replaces debug slot').toBe(true)
  expect(dbgSetup.threwMsg).toBe('e2e_dbg_boom')
  expect(dbgSetup.boomReplaced, 'throwing eval replaces debug slot before execution').toBe(true)
  expect(dbgSetup.skipNewListed, 'skip_eval creates no slot').toBe(false)
  expect(dbgSetup.afterSkipSame, 'skip_eval does not overwrite existing slot').toBe(true)
  expect(dbgSetup.nestedOut).toEqual([1, depId, '#e2e_memo_user', 10])
  expect(dbgSetup.asyncOut).toEqual([1, depId])
  expect(dbgSetup.cidVals.a).toEqual(['cid_alpha', '\\$cid', 'cid_alphacid_alpha', 'cid_alpha', '\\$cid', 'cid_alphacid_alpha', 1])
  expect(dbgSetup.cidVals.b).toEqual(['cid_beta', '\\$cid', 'cid_betacid_beta', 'cid_beta', '\\$cid', 'cid_betacid_beta', 1])
  expect(dbgSetup.cidVals.none).toEqual(['$cid', '\\$cid', '$cid$cid', '$cid', '\\$cid', '$cid$cid', 1])
  expect(dbgSetup.cidVals.cb).toEqual(['cid_cb', '\\$cid', 'cid_cbcid_cb', 'cid_cb', '\\$cid', 'cid_cbcid_cb', 1])
  expect(dbgSetup.cidVals.unusual).toEqual(['cid $& 1', '\\$cid', 'cid $& 1cid $& 1', 'cid $& 1', '\\$cid', 'cid $& 1cid $& 1', 1])
  expect(dbgSetup.cidVals.async).toEqual(['cid_async', 'cid_asynccid_async', 1])
  expect(dbgSetup.cidVals.fbTok).toBe('#e2e_memo_tokenuser')
  expect(dbgSetup.cidVals.fbCmac).toBe('cmac_ok')
  expect(dbgSetup.cidVals.hostile).toEqual(['cid_ctx', 'cid-hostile', "#a'b\"c\\d\ne</script>@{1+1}@$id```"])
  expect(dbgSetup.cidVals.cyc).toEqual(['cid_cyc', 2])
  expect(dbgSetup.cidVals.regressions, 'round 91 live-eval cases: cid mutation/getter and marker-generating trigger').toEqual({
    cidMutVal: 'changed',
    cidMutCalls: 6,
    cidGetterVal: 'c3',
    cidGetterCalls: 3,
    trigGetterCalls: 3,
    markTriggerSkipVal: 'x',
    markTriggerEvalVal: 'x',
  })
  expect(dbgSetup.cidVals.tokenFreeHeaderCid, 'round 93: token-free path with expandable header keeps small template for cid callback').toBe('short')
  expect(dbgSetup.macroCount).toBe(1)
  expect(dbgSetup.depCmacCount).toBe(1)
  expect(dbgSetup.cidCbCount).toBeGreaterThan(0)
  expect(dbgSetup.toJsonBeforeRead, 'bound context toJSON does not run during eval or key discovery').toBe(0)
  // the budget: a prefix over the live budget is assembled and returned but not stored (oversize),
  // an insertion that would exceed the budget clears the map first, and entries and chars track
  // what is stored (new read options make new keys, i.e. misses, without changing the text much)
  const budget = await page.evaluate(() => {
    const w = window as any
    const s = w._deps_prefix_memo
    const user = w._item('#e2e_memo_user')
    const saved = s.budget
    const text = user.read_deep('js', { replace_ids: true })
    s.budget = 1
    const before = { ...s }
    const oversize = user.read_deep('js', { replace_ids: true, remove_comment_lines: true })
    const afterOversize = { ...s }
    s.budget = saved
    const stored = user.read_deep('js', { replace_ids: true, remove_comment_lines: true })
    const afterStored = { ...s }
    // a budget just below the current size plus one more prefix: the next new key clears the map
    s.budget = afterStored.chars + 1
    const cleared = user.read_deep('js', { replace_ids: true, remove_empty_lines: true })
    const afterCleared = { ...s }
    s.budget = saved
    return { text, before, oversize, afterOversize, stored, afterStored, cleared, afterCleared }
  })
  expect(budget.oversize).toBe(budget.stored) // the same read, bypassed then stored
  expect(budget.afterOversize.oversize, 'an oversize prefix is counted, not stored').toBe(budget.before.oversize + 1)
  expect(budget.afterOversize.misses).toBe(budget.before.misses + 1)
  expect([budget.afterOversize.entries, budget.afterOversize.chars]).toEqual([budget.before.entries, budget.before.chars])
  expect(budget.afterStored.entries, 'stored once the budget allows').toBe(budget.before.entries + 1)
  expect(budget.afterStored.chars).toBeGreaterThan(budget.before.chars)
  expect(budget.afterStored.chars - budget.before.chars, 'chars grows by the stored prefix, less than the read').toBeLessThan(budget.stored.length)
  expect(budget.afterCleared.entries, 'the over-budget insertion cleared the map first').toBe(1)
  expect(budget.afterCleared.chars).toBeLessThanOrEqual(budget.cleared.length)
  expect(budget.cleared).toContain('const E2E_MEMO = 1')
  // a dependency text edit: a new hash, a new read, a reassembled prefix. the budget case evicted
  // this key, so it is warmed again first: the edit must invalidate a CACHED prefix
  expect(await deep()).toBe(first)
  const prefixBeforeEdit = await prefixStats()
  await page.evaluate(t => window._item('#e2e_memo_dep')!.write(t, ''), dep(2))
  await expect.poll(deep, { timeout: 30_000 }).toContain('const E2E_MEMO = 2')
  expect(await deep()).not.toContain('E2E_MEMO = 1')
  expect((await prefixStats()).misses, 'the edited dependency is a new prefix key').toBeGreaterThan(prefixBeforeEdit.misses)
  // a dependency IDENTITY change with the same text: a twin with the same label, then the
  // original deleted — the twin's id must appear (a deep read memoized under the deephash would
  // keep the original's id, since the deephash carries text hashes only)
  await page.evaluate(t => void window._create(t), dep(2))
  await page.evaluate(id => window._item(id)!.delete(false), depId)
  await expect
    .poll(async () => (await page.evaluate(() => window._items().filter(i => i.label == '#e2e_memo_dep').map(i => i.id))).length, { timeout: 30_000 })
    .toBe(1)
  const twinId = await page.evaluate(() => window._items().find(i => i.label == '#e2e_memo_dep')!.id)
  expect(twinId).not.toBe(depId)
  await expect.poll(deep, { timeout: 30_000 }).toContain(`const E2E_MEMO_ID = "${twinId}"`)
  expect(await deep(), 'the deleted original is gone from the deep read').not.toContain(depId)
  // also edit #e2e_memo_ciddep so delayed $cid debug reads prove they keep the old version literal
  await page.evaluate(t => window._item('#e2e_memo_ciddep')!.write(t, ''), cidDep(2))
  await expect.poll(() => page.evaluate(() => window._item('#e2e_memo_ciduser')!.read_deep('js', { replace_ids: true })), { timeout: 30_000 }).toContain('const E2E_CID_VER = 2')
  // FIRST and SECOND reads of all delayed debug slots AFTER memo clear, dependency edits, and
  // same-label id swap, plus Run replay through #_debug
  const dbgVerify = await page.evaluate(({ oldDepId, newTwinId, cbBefore }) => {
    const w = window as any
    const live: Record<string, string> = w.__e2e_dbg_live
    const parseDebug = (raw: string) => {
      const m = raw.match(/^`eval\(…\)` on ([^\n]+)\n```js_input\n([\s\S]+)\n```$/)
      if (!m) return { ok: false, stack: '', numberedOk: false, body: '' }
      const lines = m[2].split('\n')
      let numberedOk = true
      const bodyLines = lines.map((l, i) => {
        const pfx = `/*${i + 1}*/ `
        if (!l.startsWith(pfx)) numberedOk = false
        return l.slice(pfx.length)
      })
      return { ok: true, stack: m[1], numberedOk, body: bodyLines.join('\n') }
    }
    const replay = (debugText: string) => {
      const beforeIds = new Set((w.__items as any[]).map(i => i.id))
      w._create('#_debug ' + debugText, { run: true, save: false })
      const created = (w.__items as any[]).find(i => !beforeIds.has(i.id))
      if (created) w._item(created.id, true)?.delete(false)
    }
    const memoSnap = () => ({ read: { ...w._read_memo }, prefix: { ...w._deps_prefix_memo } })
    const beforeRead = memoSnap()
    const checkSlot = (itemName: string, trig: string, liveKey: string, expectStack: string, checkExactLive: boolean) => {
      const ds = w._item(itemName).debug_store
      const r1 = String(ds[trig])
      const r2 = String(ds[trig])
      const p = parseDebug(r1)
      return {
        r1,
        sameTwice: r1 === r2,
        ok: p.ok,
        numberedOk: p.numberedOk,
        stackMatch: p.stack === expectStack,
        exactLive: checkExactLive ? p.body === live[liveKey] : null,
        body: p.body,
      }
    }
    const slots = {
      delayed: checkSlot('#e2e_memo_user', 'e2e_dbg_delayed', 'delayed', '#e2e_memo_user < #e2e_memo_incl', true),
      asyncDelayed: checkSlot('#e2e_memo_user', 'e2e_dbg_async_delayed', 'async_delayed', '#e2e_memo_user', true),
      cidA: checkSlot('#e2e_memo_ciduser', 'e2e_cid_a', 'cid_a', '#e2e_memo_ciduser', true),
      cidB: checkSlot('#e2e_memo_ciduser', 'e2e_cid_b', 'cid_b', '#e2e_memo_ciduser', true),
      cidNone: checkSlot('#e2e_memo_ciduser', 'e2e_cid_none', 'cid_none', '#e2e_memo_ciduser', true),
      cidCb: checkSlot('#e2e_memo_ciduser', 'e2e_cid_cb', 'cid_cb', '#e2e_memo_ciduser', true),
      cidUnusual: checkSlot('#e2e_memo_ciduser', 'e2e_cid_unusual', 'cid_unusual', '#e2e_memo_ciduser', true),
      cidAsync: checkSlot('#e2e_memo_ciduser', 'e2e_cid_async', 'cid_async', '#e2e_memo_ciduser', true),
      fbTok: checkSlot('#e2e_memo_tokenuser', 'e2e_fb_tok', 'fb_tok', '#e2e_memo_tokenuser', true),
      fbCmac: checkSlot('#e2e_memo_cmacuser', 'e2e_fb_cmac', 'fb_cmac', '#e2e_memo_cmacuser', true),
      cidHostile: checkSlot('#e2e_memo_ciduser', 'e2e_cid_hostile', 'cid_hostile', '#e2e_memo_ciduser', false),
      cidCyc: checkSlot('#e2e_memo_ciduser', 'e2e_cid_cyc', 'cid_cyc', '#e2e_memo_ciduser', true),
      cidMut: checkSlot('#e2e_memo_ciduser', 'e2e_cid_mut', 'cid_mut', '#e2e_memo_ciduser', true),
      cidGetter: checkSlot('#e2e_memo_ciduser', 'e2e_cid_getter', 'cid_getter', '#e2e_memo_ciduser', true),
      cidMarkTrigger: checkSlot('#e2e_memo_ciduser', '@{String.fromCharCode(0,1,100,101,112,115,1,0)}@', 'cid_mark_trigger', '#e2e_memo_ciduser', true),
    }
    const afterRead = memoSnap()
    // exercise Run on delayed token-free slot, $cid slot, and bound hostile context slot
    w.__e2e_dbg_run = null
    replay(slots.delayed.r1)
    const runDelayed = w.__e2e_dbg_run
    w.__e2e_cid_run = null
    replay(slots.cidA.r1)
    const runCidA = w.__e2e_cid_run
    w.__e2e_cid_ctx_run = null
    replay(slots.cidHostile.r1)
    const runCidHostile = w.__e2e_cid_ctx_run
    return {
      memoUnchanged: JSON.stringify(beforeRead) === JSON.stringify(afterRead),
      slotSummary: Object.fromEntries(Object.entries(slots).map(([k, s]) => [k, { sameTwice: s.sameTwice, ok: s.ok, numberedOk: s.numberedOk, stackMatch: s.stackMatch, exactLive: s.exactLive }])),
      delayedHasOld: slots.delayed.body.includes('const E2E_MEMO = 1') && slots.delayed.body.includes(`const E2E_MEMO_ID = "${oldDepId}"`) && !slots.delayed.body.includes('const E2E_MEMO = 2') && !slots.delayed.body.includes(newTwinId) && slots.delayed.body.includes("(() => {\n'use strict';"),
      asyncHasWrapper: slots.asyncDelayed.body.includes("(async () => {\n'use strict';") && slots.cidAsync.body.includes("(async () => {\n'use strict';"),
      cidAHasOld: slots.cidA.body.includes('const E2E_CID_VER = 1') && !slots.cidA.body.includes('const E2E_CID_VER = 2'),
      cycNoBind: !slots.cidCyc.body.includes('__eval_context'),
      hostileInlined: slots.cidHostile.body.includes('const __eval_context = ["cid-hostile"') && slots.cidHostile.body.includes('"lazy-json"') && !slots.cidHostile.body.includes('window._item_eval_context'),
      toJsonAfterRead: w.__e2e_dbg_tojson,
      macroAfter: w.__e2e_dbg_macro,
      depCmacAfter: w.__e2e_dbg_dep_cmac,
      cidCbUnchanged: w.__e2e_dbg_cid_cb === cbBefore,
      cidMutBodyChanged: slots.cidMut.body.includes('const E2E_CID_VAL = "changed"'),
      cidMutCallsAfter: w.__e2e_cid_mut_calls,
      cidGetterBodyC3: slots.cidGetter.body.includes('const E2E_CID_VAL = "c3"'),
      cidGetterCallsAfter: w.__e2e_cid_getter_calls,
      cidMarkBodyOk:
        slots.cidMarkTrigger.body.includes('const E2E_CID_VAL = "x"') &&
        slots.cidMarkTrigger.body.includes(`const __trigger = '${String.fromCharCode(0, 1, 100, 101, 112, 115, 1, 0)}';`),
      runDelayed,
      runCidA,
      runCidHostile,
    }
  }, { oldDepId: depId, newTwinId: twinId, cbBefore: dbgSetup.cidCbCount })
  expect(dbgVerify.memoUnchanged, 'reading debug slots never looks up readMemo or depsPrefixMemo').toBe(true)
  expect(dbgVerify.slotSummary).toEqual(Object.fromEntries(Object.keys(dbgVerify.slotSummary).map(k => [k, { sameTwice: true, ok: true, numberedOk: true, stackMatch: true, exactLive: k === 'cidHostile' ? null : true }])))
  expect(dbgVerify.toJsonAfterRead, 'bound context toJSON runs lazily once per getter read (twice)').toBe(2)
  expect(dbgVerify.delayedHasOld, 'delayed read keeps old literals, old depId, and sync wrapper').toBe(true)
  expect(dbgVerify.asyncHasWrapper, 'async delayed reads keep async wrapper').toBe(true)
  expect(dbgVerify.cidAHasOld, 'delayed $cid read keeps old dep version after edit').toBe(true)
  expect(dbgVerify.cycNoBind, 'unbound cyclic context omits __eval_context').toBe(true)
  expect(dbgVerify.hostileInlined, 'bound hostile context inlines serialized tuple').toBe(true)
  expect(dbgVerify.macroAfter, 'reading debug slot never repeats own code_macro effect').toBe(1)
  expect(dbgVerify.depCmacAfter, 'reading fallback debug slot never repeats dep code_macro effect').toBe(1)
  expect(dbgVerify.cidCbUnchanged, 'reading callback-cid debug slot never repeats skipEscaped callback').toBe(true)
  expect(dbgVerify.cidMutBodyChanged, 'delayed debug read of macro-mutated cid slot shows callback output').toBe(true)
  expect(dbgVerify.cidMutCallsAfter, 'reading macro-mutated cid debug slot twice keeps callback count at 6').toBe(6)
  expect(dbgVerify.cidGetterBodyC3, 'delayed debug read of getter cid slot shows c3').toBe(true)
  expect(dbgVerify.cidGetterCallsAfter, 'reading getter cid debug slot twice keeps getter count at 3').toBe(3)
  expect(dbgVerify.cidMarkBodyOk, 'delayed debug read of marker-trigger slot keeps valid trigger and deps').toBe(true)
  expect(dbgVerify.runDelayed).toEqual([1, depId, '#e2e_memo_user', 10])
  expect(dbgVerify.runCidA).toEqual(['cid_alpha', '\\$cid', 'cid_alphacid_alpha', 'cid_alpha', '\\$cid', 'cid_alphacid_alpha', 1])
  expect(dbgVerify.runCidHostile).toEqual(['cid_ctx', 'cid-hostile', "#a'b\"c\\d\ne</script>@{1+1}@$id```"])
  // cleanup once the twin has its saved id (it was created moments ago)
  await expect.poll(() => page.evaluate(() => window._item('#e2e_memo_dep', true)?.saved_id ?? null), { timeout: 30_000 }).toBeTruthy()
  const ids = await page.evaluate(names => names.map(n => window._item(n)!.saved_id), allFixtureNames)
  for (const id of ids) await firestore().collection('items').doc(id!).delete()
})

test('a partially cached account does not prompt for a new phrase', async ({ page }) => {
  // visiting a shared page caches its (plaintext) items; signing in afterwards on a device without
  // the stored secret used to initialize from that partial cache snapshot, see no ciphertext and
  // prompt for a NEW phrase over the existing encrypted items (found in a manual pass)
  await withSecret(page)
  await loadUser(page, ALICE)
  await waitForApp(page)
  await page.evaluate(() => window._item('#e2e_shared')!.share('e2e-key', 0))
  await expect
    .poll(() => stored(page, '#e2e_shared'), { timeout: 30_000 })
    .toMatchObject({
      attr: { shared: { keys: ['e2e-key'] } },
    })
  // EMPTY THE CACHE THE SETUP ABOVE FILLED. sharing needs alice's whole account loaded, so without
  // this the "partial" cache already held every document and the item count below only reflected
  // the shared page's FILTER. clearing needs firestore terminated and no other tab of this origin
  // open; auth lives in its own database, so alice stays signed in across it
  expect(
    await page.evaluate(async () => {
      const { getFirestore, terminate, clearIndexedDbPersistence } = window.firebase.firestore
      const db = getFirestore(window.firebase)
      await terminate(db)
      await clearIndexedDbPersistence(db)
      return true
    }),
    'the persistent cache is cleared before the shared visit warms it'
  ).toBe(true)
  // the owner's OWN shared page stays on the account origin (see sharedOriginRedirect), and its
  // query is now the only thing that repopulates the cache — one document. a signed-out visit
  // would move to the isolated origin, whose cache is memory-only and cannot produce this at all
  await page.goto(`/?shared=${ALICE.uid}/e2e-key`)
  await waitForApp(page)
  expect(await page.evaluate(() => window._items().length)).toBe(1) // PARTIAL: the shared item only
  // drop the stored secret WITHOUT signing out: sign-out also clears the firestore cache, which is
  // the very state under test. what remains is exactly "a device that has this account's partial
  // cache and no stored secret"
  await page.evaluate(() => localStorage.removeItem('mindpage_secret'))
  const channel = holdFirestore(page)
  const cacheWait = watchCacheWait(page)
  await channel.install()
  try {
    // initialize with the firestore channel stalled: the first snapshot comes from the partial cache
    await page.goto('/')
    // EXACTLY this navigation's decision: >= would also accept one from a later reload. and the
    // hold must be REAL — if the route pattern ever stops matching, the cached snapshot still logs
    // wait_for_server and this test would pass having stalled nothing
    const epoch = cacheWait.epoch
    await expect.poll(() => cacheWait.decided, { timeout: 60_000 }).toBe(epoch)
    expect(channel.activeAt(epoch), 'the firestore channel is actually held for this navigation').toBeGreaterThan(0)
    expect(await page.evaluate(() => window._init_time > 0)).toBe(false) // undefined until init
    expect(await page.getByText(/Choose a .*secret phrase/).count()).toBe(0)
    channel.release()
    // the server snapshot arrives with the encrypted items, which prompt for the existing phrase
    await enterPhrase(page, /Enter your secret phrase/, PHRASE, 'Continue')
    await waitForApp(page)
    await expect
      .poll(() => page.evaluate(() => window._item('#e2e_private', true)?.text ?? null))
      .toContain('secret text 12345')
    await page.evaluate(() => window._item('#e2e_shared')!.unshare('e2e-key')) // restore for later tests
    await expect.poll(() => stored(page, '#e2e_shared'), { timeout: 30_000 }).toMatchObject({ text: null })
  } finally {
    channel.release() // however this test ends, no route is left held
  }
})

test('a complete cache without the stored secret still initializes from the server', async ({ page }) => {
  // with a complete cache matching the server there is no data change, so the first-snapshot gate
  // must rely on a metadata snapshot (fromCache -> false) to proceed; without includeMetadataChanges
  // the page hung forever at "ignoring first snapshot from cache" (found in production)
  await withSecret(page)
  await loadUser(page, ALICE)
  await waitForApp(page) // fills the persistent cache with the full account
  // simulate a device that lost only the local storage (cache intact), as a fresh profile that had
  // visited before signing in
  await page
    .evaluate(async () => {
      localStorage.removeItem('mindpage_secret')
      localStorage.removeItem('mindpage_user')
      await (window.firebase.auth.getAuth(window.firebase) as { signOut: () => Promise<void> }).signOut()
    })
    .catch(() => {}) // the app reloads itself on the auth change, destroying this context
  await page.waitForTimeout(1_000)
  await page.goto('about:blank') // settle before navigating
  await loadUser(page, ALICE)
  await enterPhrase(page, /Enter your secret phrase/, PHRASE, 'Continue') // not "Choose ..."
  await waitForApp(page)
  await expect
    .poll(() => page.evaluate(() => window._item('#e2e_private', true)?.text ?? null))
    .toContain('secret text 12345')
  // the cache-initialized index is not authoritative by itself; the server's metadata-only
  // confirmation grants authority through the serialized chain
  await expect.poll(() => page.evaluate(() => (window as any).__hiddenAuthoritative), { timeout: 15_000 }).toBe(true)
})

test('the header scrolls to the top on a short column (new account)', async ({ page }) => {
  // reported bug: the auto-scroll runs before the items are measured, so on a SHORT column the
  // document is briefly shorter than the target, the browser clamps the scroll, and the flag
  // latched anyway — leaving the header a few inches below the top with column padding above it,
  // permanently. tall columns (the public home page, a shared intro) already exceed the target
  // at first layout, which is why it only showed for new accounts
  await withSecret(page)
  await loadUser(page, ALICE)
  await waitForApp(page)
  await expect
    .poll(
      () =>
        page.evaluate(() => {
          const header = document.querySelector('.header') as HTMLElement
          return Math.round(header.getBoundingClientRect().top)
        }),
      { timeout: 30_000 }
    )
    .toBeLessThanOrEqual(1) // the header reaches the top of the viewport
  // and stays there once settled
  await page.waitForTimeout(2_000)
  expect(
    await page.evaluate(() =>
      Math.round((document.querySelector('.header') as HTMLElement).getBoundingClientRect().top)
    )
  ).toBeLessThanOrEqual(1)
})

test('a foreign shared page is served from the isolated origin, which clears app storage residue', async ({ page }) => {
  // a shared page runs its OWNER's code, and no in-origin measure contains that: any same-origin
  // realm recreates the firebase facade, and auth persistence, the session cookie and
  // localStorage (secret included) are per-ORIGIN. so foreign shared pages move to an isolated
  // origin (see sharedOriginRedirect, whose decision table is pinned in tests/unit/host.spec.ts),
  // which also closes the case a consent prompt never could — a visitor signed out today who signs
  // in later while owner code is still resident in a tab of this origin.
  // locally that origin is SHARED_LOCAL_HOST, a real second origin, so there is no fallback path
  // and the visitor's session on localhost is untouched.
  await firestore()
    .collection('items')
    .doc('e2e-foreign-init')
    .set({
      user: 'crawl_e2e',
      time: Date.now(),
      text: [
        '#e2e_trap #_init a foreign item with init code',
        '```js_init',
        'function _init() { window.__FOREIGN_RAN = (window.__FOREIGN_RAN ?? 0) + 1 }',
        '```',
      ].join('\n'),
      attr: { shared: { keys: ['trap'], indices: { trap: 0 } } },
    })
  try {
    // RESIDUE FROM A BUILD THAT PREDATES THE PER-KEY RULES, seeded before any app code runs. the
    // per-key rules stop new writes but cannot reach what is already there, so the boundary is a
    // wholesale scrub at startup (see +page.js). guarded by hostname: only the isolated origin
    await page.addInitScript(host => {
      if (location.hostname != host) return
      localStorage.setItem('mindpage_secret', 'residue-from-a-previous-owner')
      localStorage.setItem('mindpage_github_token', 'ghp_residue')
      localStorage.setItem('mindpage_item_store_abc', '{"leaked":true}')
      localStorage.setItem('mindpage_narrating', '{"deviceId":"leaked-camera"}')
      sessionStorage.setItem('mindpage_signin_pending', '1')
    }, SHARED_LOCAL_HOST)

    await withSecret(page)
    // no waitForApp: loadUser already proves the signed-in uid, and this page is navigated away
    // from immediately — only persisted auth and secret matter here (round 35)
    await loadUser(page, ALICE)
    expect(await page.evaluate(() => localStorage.getItem('mindpage_secret'))).toBeTruthy()

    await page.goto('/?shared=crawl_e2e/trap')
    // THE EXACT ORIGIN, not merely "somewhere else": a different port would not isolate, since
    // cookies are not port-scoped
    await expect
      .poll(() => page.evaluate(() => location.origin), { timeout: 60_000 })
      .toBe(`http://${SHARED_LOCAL_HOST}:${lanePort()}`)
    expect(new URL(page.url()).search).toBe('?shared=crawl_e2e/trap') // the url survives the move

    // ... and the page works normally for the anonymous visitor it is, running the owner's code
    const notice = page.locator('.modal .button', { hasText: 'View Shared Page' })
    if (await notice.isVisible({ timeout: 30_000 }).catch(() => false)) await notice.click()
    await expect(page.getByText('a foreign item with init code')).toBeVisible({ timeout: 60_000 })
    await expect.poll(() => page.evaluate(() => (window as any).__FOREIGN_RAN ?? null), { timeout: 60_000 }).toBe(1)

    // the seeded residue is gone, so the next owner's code cannot read what the last one left
    expect(
      await page.evaluate(() => ({
        local: Object.keys(localStorage),
        session: Object.keys(sessionStorage),
      }))
    ).toEqual({ local: [], session: [] })
    expect(await page.evaluate(() => window._shared_origin), 'isolated shared origin exposes _shared_origin = true').toBe(true)

    // and NOTHING was taken from the visitor: their session lives on the origin they were on
    const own = await page.context().newPage()
    try {
      await own.goto('/')
      // NO waitForApp here: this asserts the visitor's ORIGIN still holds their session, which the
      // signed-in uid and the stored secret prove. waiting for every item to render (the overlay,
      // then __rendered in chunks) would cost the whole initial render for nothing
      await expect.poll(() => own.evaluate(() => window._user?.uid ?? null), { timeout: 90_000 }).toBe(ALICE.uid)
      expect(await own.evaluate(() => localStorage.getItem('mindpage_secret'))).toBeTruthy()
      expect(await own.evaluate(() => window._shared_origin), 'account origin exposes _shared_origin = false').toBe(false)
    } finally {
      await own.close()
    }
  } finally {
    await firestore().collection('items').doc('e2e-foreign-init').delete()
  }
})

test('a corrupted visible document can still be removed remotely (removal applies by id)', async ({ page }) => {
  // a removed record whose decrypt fails must still apply: removal is id-driven, so the
  // fabricated placeholder must not break text-dependent paths (round 8: the logging expression
  // threw on the missing text and the visible removal never ran, leaving the item forever)
  await withSecret(page)
  await loadUser(page, ALICE)
  await waitForApp(page)
  await page.evaluate(() => void window._create('#e2e_corrupt_removed to be corrupted'))
  await expect.poll(() => savedId(page, '#e2e_corrupt_removed'), { timeout: 30_000 }).toBeTruthy()
  const id = await savedId(page, '#e2e_corrupt_removed')
  // corrupt the document server-side (its later change events cannot decrypt), then delete it.
  // CAUSAL, not a fixed sleep: the skip is what the removal below has to follow, and the app logs
  // it — a timer only guessed how long the corrupt modify would take to arrive
  const skipped = page.waitForEvent('console', {
    predicate: m => m.text().includes('could not apply remote change') && m.text().includes(id!),
    timeout: 60_000,
  })
  await firestore().collection('items').doc(id!).update({ cipher: 'not decryptable', text: null, attr: null })
  await skipped
  await firestore().collection('items').doc(id!).delete()
  await expect
    .poll(() => page.evaluate(() => window._item('#e2e_corrupt_removed', true)?.id ?? null), { timeout: 30_000 })
    .toBeNull()
})

test('global-store updates and deletions reach a second tab of the same account', async ({ page }) => {
  // hidden documents cross tabs through the shared persistent cache, so their changes arrive
  // with hasPendingWrites set: classification must be by exact payload identity — a pending
  // REMOVAL was misclassified as the receiving tab's own (wrapper present, matching content)
  // and the metadata-only acknowledgement never replayed it, leaving the store alive there
  await withSecret(page)
  await loadUser(page, ALICE)
  await waitForApp(page)
  const other = await page.context().newPage() // same context: shared auth, secret and cache
  try {
    await other.goto('/')
    await waitForApp(other)
    await page.evaluate(() => void window._create('#e2e_xstore store owner'))
    await expect.poll(() => savedId(page, '#e2e_xstore'), { timeout: 30_000 }).toBeTruthy()
    await expect.poll(() => savedId(other, '#e2e_xstore'), { timeout: 30_000 }).toBeTruthy()
    await page.evaluate(() => void (window._item('#e2e_xstore')!.global_store._xtab = 1))
    // polls read the non-saving _global_store accessor: reading .global_store dispatches a
    // sync-save, and a poll on the receiving tab would re-persist its stale copy against the
    // deletion below (resurrecting the store it is waiting to see die)
    await expect
      .poll(() => other.evaluate(() => (window._item('#e2e_xstore') as any)._global_store._xtab ?? null), {
        timeout: 30_000,
      })
      .toBe(1)
    await page.evaluate(() => void delete window._item('#e2e_xstore')!.global_store._xtab)
    await expect
      .poll(() => other.evaluate(() => (window._item('#e2e_xstore') as any)._global_store._xtab ?? null), {
        timeout: 30_000,
      })
      .toBeNull()

    // THE OLD-SIDE EFFECT of a hidden-to-visible transition (rounds 65-66): when a global_store
    // document becomes an ordinary visible item, the owner's store must be updated through the
    // REAL reducer — a bare index removal leaves it stale. round 66: the earlier version picked
    // an arbitrary hidden document with `.find(d => d.id)` before the value was even saved, and
    // an `if (storeDoc)` let it pass vacuously. the exact wrapper is identified by DECRYPTING
    await page.evaluate(() => void (window._item('#e2e_xstore')!.global_store._old = 7))
    await expect
      .poll(() => other.evaluate(() => (window._item('#e2e_xstore') as any)._global_store._old ?? null), {
        timeout: 30_000,
      })
      .toBe(7)
    const ownerId = await savedId(page, '#e2e_xstore')
    // the SERVER must hold `_old = 7` before the overwrite below: the other tab sees the value
    // through the shared persistent cache with the write still pending, and the store document
    // already exists from the `_xtab` phases, so finding it by name proves nothing about this
    // update — an overwrite racing the pending client update could land first and be undone by
    // it (the one-in-two full-gate failure of 2026-09-04). ONE query/decrypt pass per poll,
    // recovering the id from the same pass that proved the value
    let storeDocId: string | null = null
    await expect
      .poll(
        async () => {
          const found = await findStore(`global_store_${ownerId}`)
          storeDocId = found?.id ?? null
          return found?.item?._old ?? null
        },
        { timeout: 30_000 }
      )
      .toBe(7)
    // overwrite THAT id with visible content: the hidden side is dropped through the real
    // reducer, so the owner's store loses the value on BOTH tabs
    await firestore().collection('items').doc(storeDocId!).set({
      user: ALICE.uid,
      time: Date.now(),
      text: '#e2e_was_a_store now visible',
      attr: null,
    })
    await expect
      .poll(() => other.evaluate(() => (window._item('#e2e_xstore') as any)._global_store._old ?? null), {
        timeout: 30_000,
      })
      .toBeNull()
    await expect
      .poll(() => page.evaluate(() => (window._item('#e2e_xstore') as any)._global_store._old ?? null), {
        timeout: 30_000,
      })
      .toBeNull()
  } finally {
    await other.close()
  }
})

test('a corrupt hidden change revokes authority until healed, and invalid records are reported not deleted', async ({
  page,
}) => {
  await withSecret(page)
  await loadUser(page, ALICE)
  await waitForApp(page)
  const authority = () => page.evaluate(() => (window as any).__hiddenAuthoritative)
  await expect.poll(authority, { timeout: 15_000 }).toBe(true)
  // an item with a global store: deleting the ITEM later (server-side) orphans the store
  await page.evaluate(() => void window._create('#e2e_orphan_owner store owner'))
  await expect.poll(() => savedId(page, '#e2e_orphan_owner'), { timeout: 30_000 }).toBeTruthy()
  const ownerId = await savedId(page, '#e2e_orphan_owner')
  await page.evaluate(() => void (window._item('#e2e_orphan_owner')!.global_store._e2e = 1))
  // THIS store's own document id. earlier tests leave their stores behind, so an account-wide
  // count cannot say WHICH document survived — and this test is about exactly one of them
  let storeId: string | null = null
  await expect
    .poll(async () => (storeId = await findStoreDoc(`global_store_${ownerId}`)), { timeout: 30_000 })
    .not.toBeNull()
  // an undecryptable hidden change arrives: the revision fails to apply it, so authority is
  // revoked AND the id stays dirty — later confirmations must not re-grant past the gap.
  // this is the UNCHANGED application-failure path (a server candidate that blocks, not a
  // cached revision): it must keep its unconditional console WARNING under the edge-triggered
  // levels, matched by exact text so no other warning can satisfy the waiter (review 134 §2.1
  // — the changed ternary's warn arm has no browser schedule and is code-reviewed instead)
  const strippingRevocation = page.waitForEvent('console', {
    predicate: m =>
      m.text() == 'hidden-index authority revoked: hidden change for e2e-corrupt-hidden could not be applied' &&
      m.type() == 'warning',
    timeout: 30_000,
  })
  await firestore().collection('items').doc('e2e-corrupt-hidden').set({
    user: ALICE.uid,
    time: Date.now(),
    hidden: true,
    cipher: 'not decryptable',
  })
  await expect.poll(authority, { timeout: 30_000 }).toBe(false)
  await strippingRevocation
  // /_gc refuses without authority (review 129): the maintenance command must not classify from
  // an unusable index -- nothing is scanned, previewed, or deleted
  const gcRefusal = String(
    await page.evaluate(async () => await (window._create('/_gc', { command: true, return_alerts: true }) as any))
  )
  expect(gcRefusal, '/_gc refusal while unauthoritative').toContain('authority')
  expect(gcRefusal, '/_gc refusal reports the fail-closed result').toContain('nothing was deleted')
  // the classification pass REPORTS what it found, and a deletion would have followed that
  // report — so the report is the causal signal that "kept" can be distinguished from "not yet
  // deleted". armed BEFORE the delete that orphans the store
  const reported = page.waitForEvent('console', {
    predicate: m =>
      m.text().includes('invalid hidden record(s) reported and quarantined') && m.text().includes(storeId!),
    timeout: 90_000,
  })
  // the owner item is deleted server-side while unauthoritative: its store is now orphaned
  await firestore().collection('items').doc(ownerId!).delete()
  await expect
    .poll(() => page.evaluate(() => window._item('#e2e_orphan_owner', true)?.id ?? null), { timeout: 30_000 })
    .toBeNull()
  // removing the corrupt document heals its block (removal applies by plaintext hidden + id, no
  // decrypt needed) and the same authoritative revision re-grants; the grant recomputes invalidity
  // from CURRENT state
  // ... but FIRST, the admission-overlap branch, while the block is STILL RETAINED (round 66: an
  // earlier version deleted the corrupt document first, which healed and PRUNED the block — so
  // hasOutstanding(id) was already false and the visible write took the ordinary blind route,
  // proving nothing). a visible document written to that id is admitted by hasOutstanding alone,
  // and its full transition must both install the visible row and heal the retained block
  await firestore().collection('items').doc('e2e-corrupt-hidden').set({
    user: ALICE.uid,
    time: Date.now(),
    text: '#e2e_healed_visible now an ordinary item',
    attr: null,
  })
  await expect
    .poll(() => page.evaluate(() => window._item('#e2e_healed_visible', true)?.id ?? null), { timeout: 30_000 })
    .not.toBeNull()
  await expect.poll(authority, { timeout: 30_000 }).toBe(true)

  // THE FAIL-CLOSED LOCAL-INTENT BOUNDARY, on the same loaded page and the same id. an admitted
  // transition may not defer: ordinary deferral is owned by reconciliation, which holds no
  // coordinator handle and could never heal the delivery. so it REJECTS, and a later admitted
  // delivery performs the complete repair once intent has cleared.
  // the barrier is the exact Apply error, not `authority == false`: opening the handle makes the
  // gate pending immediately, so an authority poll can finish before the Apply even runs (round
  // 67). and the payload is a SAVED-ITEM ENVELOPE — encrypting the wrapper directly leaves
  // decrypted.text undefined, so parseHiddenWrapper fails and the record blocks long before the
  // local-intent check
  await page.evaluate(() => {
    const raw = (window.__items as any[]).find(i => i.name == '#e2e_healed_visible')
    raw.saveTask = new Promise(() => {}) // never settles: hasLocalIntent is now true
  })
  const { encryptWithSecret } = await import('../../src/crypto.js')
  const envelope = JSON.stringify({
    hidden: true,
    attr: null,
    text: JSON.stringify({ name: 'e2e_intent_hidden', item: { held: 1 } }),
  })
  const intentError = page.waitForEvent('console', {
    predicate: m => m.text().includes('e2e-corrupt-hidden') && m.text().includes('local intent held'),
    timeout: 30_000,
  })
  await firestore()
    .collection('items')
    .doc('e2e-corrupt-hidden')
    .set({
      user: ALICE.uid,
      time: Date.now(),
      hidden: true,
      attr: null,
      text: null,
      cipher: await encryptWithSecret(envelope, secretFor(ALICE, PHRASE)),
    })
  await intentError // the Apply reached hasLocalIntent and refused
  expect(
    await page.evaluate(() => window._item('#e2e_healed_visible', true)?.text ?? null),
    'the visible representation is untouched: no half transition'
  ).toContain('ordinary item')
  // clear the intent and deliver a visible revision for that id: the retained block admits it and
  // the complete repair runs
  await page.evaluate(() => {
    const raw = (window.__items as any[]).find(i => i.name == '#e2e_healed_visible')
    raw.saveTask = null
  })
  await firestore().collection('items').doc('e2e-corrupt-hidden').set({
    user: ALICE.uid,
    time: Date.now(),
    text: '#e2e_healed_visible repaired text',
    attr: null,
  })
  await expect
    .poll(() => page.evaluate(() => window._item('#e2e_healed_visible', true)?.text ?? null), { timeout: 30_000 })
    .toContain('repaired text')
  await expect.poll(authority, { timeout: 30_000 }).toBe(true)
  // removing it heals nothing further (already healed) and leaves the orphan accounting below
  await firestore().collection('items').doc('e2e-corrupt-hidden').delete()
  await expect.poll(authority, { timeout: 30_000 }).toBe(true)
  // the now-orphaned store is REPORTED and quarantined, not deleted: a classification describes
  // one moment while the delete it used to queue landed later, after another client could have
  // renamed or updated that very document into a valid record. nothing is destroyed from a
  // render-time client any more (see reportInvalidHiddenCandidates)
  await reported
  expect((await firestore().collection('items').doc(storeId!).get()).exists, 'the reported orphan is KEPT').toBe(true)
})

// NOTE this test used to SIGN IN on the shared page itself. That route no longer exists: a
// signed-out visit to any shared page is redirected to the isolated origin (see
// sharedOriginRedirect), and sign-in there deliberately opens the account domain in a NEW TAB
// rather than authenticating in place, since the isolated origin is not an authorized auth domain.
// It kept passing only because local hosts were exempt from that redirect. The phrase validation it
// incidentally covered is covered directly by 'a new device must enter the phrase' above; what is
// unique here, and still reachable, is what a shared-page SAVE does to the account's hidden store
test("a save from the owner's own shared page updates its store rather than duplicating it", async ({ page }) => {
  await withSecret(page)
  await loadUser(page, ALICE)
  await waitForApp(page)
  await page.evaluate(() => window._item('#e2e_shared')!.share('e2e-key', 0))
  await expect
    .poll(() => stored(page, '#e2e_shared'), { timeout: 30_000 })
    .toMatchObject({
      attr: { shared: { keys: ['e2e-key'] } },
    })
  await waitWritesSettled(page, '#e2e_shared')
  // a pre-existing store (saved from the main page): the shared-page saves below must update this
  // document, not duplicate it, even when the save itself triggers the phrase prompt
  const hiddenCount = async () =>
    (await firestore().collection('items').where('user', '==', ALICE.uid).where('hidden', '==', true).get()).size
  // counts are RELATIVE to what the account already holds: invalid records are reported and
  // quarantined rather than deleted (see reportInvalidHiddenCandidates), so earlier tests leave
  // their stores behind. what this test is about is that the shared-page saves below UPDATE this
  // store rather than duplicating it
  const hiddenBefore = await hiddenCount()
  const sharedId = (await savedId(page, '#e2e_shared'))!
  await page.evaluate(() => void (window._item('#e2e_shared')!.global_store._e2e_pre = 1))
  await expect.poll(hiddenCount, { timeout: 30_000 }).toBe(hiddenBefore + 1)
  // wait for the page to receive its own hidden-store write acknowledgment: the server holds the
  // document before the client ack clears hiddenPersistence.owesAppState(), so an immediate
  // voluntary /_signout otherwise sees unsettled hidden state and raises the discard question
  await expect
    .poll(() => page.evaluate(name => window.__hiddenSettled(name), `global_store_${sharedId}`), {
      message: '#e2e_shared store write settled on page before /_signout',
      timeout: 30_000,
    })
    .toBe(true)
  const hiddenExpected = hiddenBefore + 1
  await page.evaluate(() => void window._create('/_signout', { command: true }))
  await expect(page.getByText('Stay Anonymous', { exact: true })).toBeVisible({ timeout: 60_000 })
  // reach the state the save is about: signed in as the OWNER (so the shared page stays on this
  // origin), on their own shared page, with NO stored secret — so the save itself raises the prompt
  const saveFromOwnSharedPage = async () => {
    await withSecret(page)
    // no waitForApp: loadUser already waits for the reloaded app's init and expected uid, and this
    // page is navigated away from immediately — only persisted auth and secret matter (round 35)
    await loadUser(page, ALICE)
    await page.evaluate(() => localStorage.removeItem('mindpage_secret')) // a device without it
    await page.goto(`/?shared=${ALICE.uid}/e2e-key`)
    await page.getByText('View Shared Page', { exact: true }).click({ timeout: 60_000 }) // fixed-page welcome
    await waitForApp(page)
    // an encrypted save (item code saving global state, as the production #sharer item does)
    // prompts for the existing phrase, never a new one, validated against the account's ciphertext
    await page.evaluate(() => void (window._item('#e2e_shared')!.global_store._e2e_probe = Date.now()))
    await expect(page.getByText(/Enter your secret phrase/)).toBeVisible({ timeout: 60_000 })
    expect(await page.getByText(/Choose a .*secret phrase/).count()).toBe(0)
  }
  await saveFromOwnSharedPage()
  // a wrong phrase is rejected and re-prompted instead of encrypting under the wrong key
  await page.fill('#modal-input', 'wrong phrase')
  await page.locator('.modal .button.confirm', { hasText: 'Continue' }).click()
  await expect(page.getByText(/appears incorrect/)).toBeVisible({ timeout: 60_000 })
  await page.locator('.modal .button.confirm', { hasText: 'Try Again' }).click()
  await expect(page.getByText(/Enter your secret phrase/)).toBeVisible({ timeout: 60_000 })
  // cancelling asks before discarding; Back keeps the phrase prompt, Sign Out & Discard signs out
  await page.locator('.modal .button.cancel', { hasText: 'Sign Out' }).click()
  await expect(page.locator('.background.visible .modal')).toContainText('permanently')
  await page.locator('.modal .button.cancel', { hasText: 'Back' }).click()
  await expect(page.getByText(/Enter your secret phrase/)).toBeVisible({ timeout: 10_000 })
  await page.locator('.modal .button.cancel', { hasText: 'Sign Out' }).click()
  await page.locator('.modal .button.extra', { hasText: 'Sign Out & Discard' }).click()
  await expect(page.getByText(/Welcome to MindPage/)).toBeVisible({ timeout: 60_000 }) // shared page, signed out
  // the correct phrase validates against the account's ciphertext
  await saveFromOwnSharedPage()
  await enterPhrase(page, /Enter your secret phrase/, PHRASE, 'Continue')
  await expect(page.getByText(/Enter your secret phrase/)).toBeHidden({ timeout: 60_000 }) // absent or in the closed modal's dom
  // POLLED, not read once: the modal closes when the phrase is accepted, but the secret is
  // published and stored only AFTER the fresh candidate-keyed hidden scan that follows it (see
  // getSecretPhrase) — a save that saw the secret before that scan registered could duplicate a
  // record. the ordering is the contract; the server round trip it costs is not a fixed delay
  await expect
    .poll(() => page.evaluate(() => localStorage.getItem('mindpage_secret')), { timeout: 30_000 })
    .toBe(secretFor(ALICE, PHRASE))
  // decrypted contents of the account's hidden store documents (see src/crypto.ts)
  const storedHidden = async () => {
    const snap = await firestore().collection('items').where('user', '==', ALICE.uid).where('hidden', '==', true).get()
    const { decryptWithSecret } = await import('../../src/crypto.js')
    return Promise.all(snap.docs.map(d => decryptWithSecret(d.data().cipher, secretFor(ALICE, PHRASE))))
  }
  // the probe save updated the pre-existing store (adopted mid-save once the phrase validation
  // loaded the account's hidden items), not a duplicate
  await expect.poll(hiddenCount, { timeout: 30_000 }).toBe(hiddenExpected)
  // the adopted update must be PERSISTED (merged probe present in the document) before
  // navigating away: a navigation discards a write not yet handed to the sdk
  await expect
    .poll(async () => (await storedHidden()).some(text => text.includes('_e2e_probe')), { timeout: 30_000 })
    .toBe(true)
  // round-8 finding 6: adoption merged the PRE-EXISTING store into the wrapper AND synced the
  // owner item's in-memory store. the owner saves fresh full-state clones, so without the sync
  // the next save from this same session would erase the adopted fields on the server
  expect(await page.evaluate(() => window._item('#e2e_shared')!.global_store._e2e_pre ?? null)).toBe(1)
  await page.evaluate(() => void (window._item('#e2e_shared')!.global_store._e2e_probe3 = 1))
  await expect
    .poll(async () => (await storedHidden()).some(text => text.includes('_e2e_probe3') && text.includes('_e2e_pre')), {
      timeout: 30_000,
    })
    .toBe(true)
  await page.goto('/')
  await waitForApp(page)
  expect(await page.locator('#modal-input').count()).toBe(0) // no phrase prompt on the main page
  await expect
    .poll(() => page.evaluate(() => window._item('#e2e_private', true)?.text ?? null))
    .toContain('secret text 12345')
  // revisit the shared page (with the stored secret now) and save again: still one store
  await page.goto(`/?shared=${ALICE.uid}/e2e-key`)
  await page.getByText('View Shared Page', { exact: true }).click({ timeout: 60_000 })
  await waitForApp(page)
  await page.evaluate(() => void (window._item('#e2e_shared')!.global_store._e2e_probe2 = Date.now()))
  // no fixed wait: both assertions below already poll for the save to land
  await expect.poll(hiddenCount, { timeout: 30_000 }).toBe(hiddenExpected)
  await expect
    .poll(async () => (await storedHidden()).some(text => text.includes('_e2e_probe2')), { timeout: 30_000 })
    .toBe(true)
  await page.goto('/')
  await waitForApp(page)
  await page.evaluate(() => window._item('#e2e_shared')!.unshare('e2e-key')) // restore for later tests
  await expect.poll(() => stored(page, '#e2e_shared'), { timeout: 30_000 }).toMatchObject({ text: null })
  // both probes survived in the single store (nothing was lost to duplicate cleanup)
  expect(
    await page.evaluate(() =>
      Object.keys(window._item('#e2e_shared')!.global_store)
        .filter(k => k.startsWith('_e2e'))
        .sort()
    )
  ).toEqual(['_e2e_pre', '_e2e_probe', '_e2e_probe2', '_e2e_probe3']) // nothing lost across the shared-page saves
})

test('signing out clears legacy session cookies at every scope, not just the root', async ({ page, context }) => {
  // round-17 finding 7: old builds wrote __session with no Path, so it landed at the directory
  // of whatever scoped page set it (/2/, /f/, ...) — carrying a full firebase ID token. a root
  // clear cannot remove those, and a test that reads document.cookie from / cannot even SEE
  // them, so the previous assertion passed while the credentials remained
  await withSecret(page)
  await loadUser(page, ALICE)
  await waitForApp(page)
  await expect.poll(() => page.evaluate(() => window.__items.every(i => i.savedId && !i.saving && (i as { text?: string }).text === i.savedText)), { timeout: 15_000 }).toBe(true)
  const origin = new URL(page.url()).origin
  // seed cookies exactly as old builds left them: a token value, at scoped paths, both spellings
  // NOTE: domain+path explicitly — deriving from a url takes the DIRECTORY of that url, so
  // several seeds would collapse onto '/' and the test would prove nothing
  const domain = new URL(origin).hostname
  const legacy = ['/2', '/2/', '/2f/', '/f/', '/b/']
  await context.addCookies(
    legacy.map(path => ({ name: '__session', value: 'eyJhbGciOiJSUzI1NiJ9.legacy.token', domain, path }))
  )
  // NOTE: cookies() with a URL returns only what would be SENT to that url — scoped cookies are
  // invisible from '/', which is exactly why the previous assertion could not see them
  const sessionCookies = async () => (await context.cookies()).filter(c => c.name == '__session')
  expect((await sessionCookies()).length, 'seeded at several scopes').toBeGreaterThan(1)
  // Literal top-box control: a typed tag in MindBox cannot be told from a search and must not
  // prompt on voluntary sign-out (clean /_signout stays synchronous)
  const box = page.locator('#textarea-mindbox')
  await page.locator('.header .backdrop').first().click()
  await expect(box).toBeFocused()
  await page.keyboard.type('#e2e_typed_tag')
  await expect(box).toHaveValue('#e2e_typed_tag')
  const userAfterSignout = await page.evaluate(() => {
    window._create('/_signout', { command: true })
    return localStorage.getItem('mindpage_user')
  })
  expect(userAfterSignout, 'typed top-box tag does not hold /_signout').toBeNull()
  await expect(page.getByText('Stay Anonymous', { exact: true })).toBeVisible({ timeout: 60_000 })
  // inspected across the whole context, not through one document: nothing may survive
  const remaining = await sessionCookies()
  expect(remaining, `left behind: ${JSON.stringify(remaining.map(c => c.path))}`).toEqual([])
})

test('signing out clears the secret, the session and the local cache', async ({ page }) => {
  await withSecret(page)
  await loadUser(page, ALICE)
  await waitForApp(page)
  expect(await page.evaluate(() => window._items().length)).toBeGreaterThan(1)
  await page.evaluate(() => void window._create('/_signout', { command: true }))
  await expect(page.getByText('Stay Anonymous', { exact: true })).toBeVisible({ timeout: 60_000 })
  expect(
    await page.evaluate(() => [localStorage.getItem('mindpage_secret'), localStorage.getItem('mindpage_user')])
  ).toEqual([null, null])
  // the marker must be GONE after sign-out, not merely free of a token: a stale `__session=1`
  // keeps suppressing anonymous server rendering for signed-out requests
  expect(await page.evaluate(() => document.cookie)).not.toMatch(/__session=[^;]/)
  // the firestore cache of the account was deleted (a fresh one is created for the anonymous account)
  await page.getByText('Stay Anonymous', { exact: true }).click()
  await waitForApp(page)
  expect(await page.evaluate(() => window._items().some(item => item.name == '#e2e_private'))).toBe(false)
})

test('MIXED CORPUS: seeded v1 text, bytes and hidden state open through the application beside v0', async ({ page }) => {
  // the stage-2 deployability row (KDF design): the production application opens frozen v0 AND v1
  // — visible text, bytes, and a hidden global store — in ONE session with ZERO Argon cost: the
  // v1 key arrives via a seeded persisted envelope, the profile via seeded users/{uid} metadata,
  // and the reader runs at its production DEFAULT (absent flag). writes remain v0 throughout (the writer switch
  // is stage 3). SELF-CONTAINED (review 85 §3): every fixture is seeded here — v0 included — and
  // encrypted at seed time with the same frozen primitives the unit fixtures pin, so a focused
  // run needs no serial predecessor
  const SALT = 'BwcHBwcHBwcHBwcHBwcHBw=='
  const KEY_BYTES = new Uint8Array(32).map((_, i) => 64 + i)
  const KEY_B64 = 'QEFCQ0RFRkdISUpLTE1OT1BRUlNUVVZXWFlaW1xdXl8=' // KEY_BYTES, canonical base64
  const { encryptWithSecret, encryptV1Text, encryptV1Bytes, importV1Key } = await import('../../src/crypto.js')
  const v1key = await importV1Key(KEY_BYTES)
  const BYTES_PLAINTEXT = 'v1 bytes plaintext 424242'
  // ALL FIXED IDS, all seeded before the one login (review 86 §4): the hidden store names its
  // visible owner by the owner's DOCUMENT id, so seeding both makes the v1 hidden adoption
  // observable on the initial load — no UI save, no poll for a generated id, no reload
  const seededDocs = ['e2e-v0-item', 'e2e-v1-item', 'e2e-v1-owner', 'e2e-v1-store']
  await firestore()
    .collection('users')
    .doc(ALICE.uid)
    .set({ kdf: { v: 1, salt: SALT } }, { merge: true })
  await firestore()
    .collection('items')
    .doc('e2e-v0-item')
    .set({
      user: ALICE.uid,
      time: Date.now(),
      hidden: false,
      text: null,
      attr: null,
      cipher: await encryptWithSecret(
        JSON.stringify({ text: '#e2e_v0item v0 fixture text 67890', attr: null }),
        secretFor(ALICE, PHRASE)
      ),
    })
  await firestore()
    .collection('items')
    .doc('e2e-v1-item')
    .set({
      user: ALICE.uid,
      time: Date.now(),
      hidden: false,
      text: null,
      attr: null,
      cipher: await encryptV1Text(JSON.stringify({ text: '#e2e_v1item decrypted-from-v1 xyz789', attr: null }), v1key),
    })
  // the visible OWNER of the hidden store (v0-encrypted, like the app would have written it)...
  await firestore()
    .collection('items')
    .doc('e2e-v1-owner')
    .set({
      user: ALICE.uid,
      time: Date.now(),
      hidden: false,
      text: null,
      attr: null,
      cipher: await encryptWithSecret(
        JSON.stringify({ text: '#e2e_v1store store owner', attr: null }),
        secretFor(ALICE, PHRASE)
      ),
    })
  // ...and its global store, seeded as V1 ciphertext: initialization must decrypt it through the
  // session and expose the value on the owner (hidden state is an encrypted consumer too)
  await firestore()
    .collection('items')
    .doc('e2e-v1-store')
    .set({
      user: ALICE.uid,
      time: Date.now(),
      hidden: true,
      text: null,
      attr: null,
      cipher: await encryptV1Text(
        JSON.stringify({
          text: JSON.stringify({ name: 'global_store_e2e-v1-owner', item: { marker: 'v1-hidden' } }),
          attr: null,
        }),
        v1key
      ),
    })
  try {
    await withSecret(page)
    await page.evaluate(
      ([uid, salt, key, v0]) => {
        // DELIBERATE: the flag is cleared, not set — this mixed corpus opens under the
        // PRODUCTION DEFAULT (absent = reader enabled; withSecret seeds legacy 'off')
        localStorage.removeItem('mindpage_kdf')
        // the envelope is BOUND to the v0 secret its establishment produced (review 88 §2.1):
        // the session restores only the complete matched pair
        localStorage.setItem('mindpage_key1', JSON.stringify({ uid, v: 1, salt, key, v0 }))
      },
      [ALICE.uid, SALT, KEY_B64, secretFor(ALICE, PHRASE)]
    )
    expect(await page.evaluate(() => localStorage.getItem('mindpage_kdf')), 'absent reader flag').toBeNull()
    await loadUser(page, ALICE)
    await waitForApp(page)
    // the v1 item decrypted through decryptItem -> the session single-flight -> decryptV1Text
    await expect
      .poll(() => page.evaluate(() => window._item('#e2e_v1item', true)?.text ?? null), { timeout: 30_000 })
      .toContain('decrypted-from-v1 xyz789')
    // and the v0 corpus opens beside it (the frozen reader; same session, same secret)
    await expect
      .poll(() => page.evaluate(() => window._item('#e2e_v0item', true)?.text ?? null))
      .toContain('v0 fixture text 67890')
    // the reader session is observably READY (the rollout checklist reads this same hook)
    expect(await page.evaluate(() => (window as any).__kdfReady)).toBe(true)
    // v1 BYTES through the application's own wrapper (window._decrypt_bytes — review 85 §3): the
    // same session key, the bytes AAD domain, no Storage emulator and no Argon
    const cipherBytes = Array.from(await encryptV1Bytes(new TextEncoder().encode(BYTES_PLAINTEXT), v1key))
    const decryptedBytes: number[] = await page.evaluate(
      async arr => Array.from(await window._decrypt_bytes(new Uint8Array(arr))),
      cipherBytes
    )
    expect(new TextDecoder().decode(new Uint8Array(decryptedBytes))).toBe(BYTES_PLAINTEXT)
    // v1 HIDDEN adoption, same initial load: the seeded v1 store document was decrypted through
    // the session during initialization and its value reached the seeded owner
    await expect
      .poll(() => page.evaluate(() => (window._item('#e2e_v1store') as any)?._global_store?.marker ?? null), {
        timeout: 30_000,
      })
      .toBe('v1-hidden')
    // no upgrade prompt appeared anywhere in this session: the envelope satisfied every path
    expect(await page.getByText(/upgrade the encryption/).count()).toBe(0)
  } finally {
    for (const id of seededDocs) await firestore().collection('items').doc(id).delete()
    // FieldValue.delete(), NOT `kdf: null` (review 85 §3): the field was originally ABSENT, and a
    // null residue is exactly the present-invalid state the decoder rejects. NOT swallowed — a
    // failed cleanup here must fail the row rather than silently poison the next one (review 86)
    await firestore().collection('users').doc(ALICE.uid).update({ kdf: FieldValue.delete() })
    await page.evaluate(() => {
      localStorage.removeItem('mindpage_kdf')
      localStorage.removeItem('mindpage_key1')
    })
  }
})

test('ALL-V0 TRIGGER: the reader default prompts a returning device once at sign-in; declining stays v0 and cheap', async ({
  page,
}) => {
  // review 85 §2.1: an all-v0 account never decrypts a v1 cipher, so the upgrade must be driven
  // by the post-auth reader trigger — this row proves profile provisioning (a REAL transaction
  // through the app) and the prompt, then DECLINES: no derivation runs (no envelope appears), and
  // the session stays fully usable on v0
  await firestore()
    .collection('items')
    .doc('e2e-v0-trigger')
    .set({
      user: ALICE.uid,
      time: Date.now(),
      hidden: false,
      text: null,
      attr: null,
      cipher: await (async () => {
        const { encryptWithSecret } = await import('../../src/crypto.js')
        return encryptWithSecret(
          JSON.stringify({ text: '#e2e_v0trigger still readable 13579', attr: null }),
          secretFor(ALICE, PHRASE)
        )
      })(),
    })
  // PRECONDITION established here, not assumed from the previous row's cleanup (review 86 §4):
  // the profile must be ABSENT, or the row would silently prove adoption instead of provisioning
  await firestore()
    .collection('users')
    .doc(ALICE.uid)
    .update({ kdf: FieldValue.delete() })
    .catch(() => {}) // the document or field may not exist yet — absence is what matters
  expect((await firestore().collection('users').doc(ALICE.uid).get()).data()?.kdf, 'absent profile').toBeUndefined()
  try {
    await withSecret(page)
    // DELIBERATE: absent flag — the trigger must fire under the PRODUCTION DEFAULT (absent =
    // reader enabled), not an explicit opt-in
    await page.evaluate(() => localStorage.removeItem('mindpage_kdf'))
    expect(await page.evaluate(() => localStorage.getItem('mindpage_kdf')), 'absent reader flag').toBeNull()
    await loadUser(page, ALICE)
    // the trigger runs off the confirmed principal: profile provisions (absent -> candidate) and
    // the one-time upgrade prompt appears WITHOUT any v1 ciphertext in the account
    await expect(page.getByText(/upgrade the encryption/)).toBeVisible({ timeout: 60_000 })
    await page.locator('.modal .button.cancel', { hasText: 'Not Now' }).click()
    await waitForApp(page)
    await expect
      .poll(() => page.evaluate(() => window._item('#e2e_v0trigger', true)?.text ?? null), { timeout: 30_000 })
      .toContain('still readable 13579')
    // declined: nothing derived, nothing persisted, not reader-ready — and v0 unaffected
    expect(await page.evaluate(() => [localStorage.getItem('mindpage_key1'), (window as any).__kdfReady])).toEqual([
      null,
      false,
    ])
    // provisioning DID commit a valid profile through the real transaction (the salt is public)
    const kdf = (await firestore().collection('users').doc(ALICE.uid).get()).data()?.kdf
    expect(kdf?.v).toBe(1)
    expect(kdf?.salt).toMatch(/^[A-Za-z0-9+/]{21}[AQgw]==$/)
  } finally {
    await firestore().collection('items').doc('e2e-v0-trigger').delete()
    await firestore().collection('users').doc(ALICE.uid).update({ kdf: FieldValue.delete() })
    await page.evaluate(() => localStorage.removeItem('mindpage_kdf'))
  }
})

test('STAGE 3 WRITER: real acquisition, lazy v1 text/bytes writes, coexistence, reload, refusal, rollback', async ({
  page,
}) => {
  // the combined stage-3 milestone (review 92 §6): one session covers the REAL correct-phrase
  // acquisition (production Argon2id, once), lazy per-save v1 upgrade for text, the production
  // bytes wrapper, old-writer v0 coexistence, auth reload, the observable no-silent-downgrade
  // refusal, and writer rollback with v1 data still readable
  test.setTimeout(240_000)
  const { encryptWithSecret, encryptV1Text, importV1Key } = await import('../../src/crypto.js')
  const seedV0 = async (id: string, text: string) =>
    firestore()
      .collection('items')
      .doc(id)
      .set({
        user: ALICE.uid,
        time: Date.now(),
        hidden: false,
        text: null,
        attr: null,
        cipher: await encryptWithSecret(JSON.stringify({ text, attr: null }), secretFor(ALICE, PHRASE)),
      })
  await seedV0('e2e-w-edit', '#e2e_w_edit original v0 text 111')
  await seedV0('e2e-w-keep', '#e2e_w_keep untouched v0 text 222')
  const seededDocs = ['e2e-w-edit', 'e2e-w-keep', 'e2e-w-old', 'e2e-w-v1seed']
  let createdItemId: string | null = null
  try {
    // A. REAL ACQUISITION: stored v0 secret, reader at the PRODUCTION DEFAULT (absent flag =
    // enabled), NO envelope — the sign-in trigger raises the one-time upgrade prompt, and the
    // entered phrase pays production Argon once
    await withSecret(page)
    await page.evaluate(() => {
      localStorage.removeItem('mindpage_kdf') // DELIBERATE: the default, not an opt-in
      localStorage.removeItem('mindpage_key1')
    })
    expect(await page.evaluate(() => localStorage.getItem('mindpage_kdf')), 'absent reader flag').toBeNull()
    await loadUser(page, ALICE)
    await enterPhrase(page, /upgrade the encryption/, PHRASE, 'Upgrade')
    await waitForApp(page)
    await expect.poll(() => page.evaluate(() => (window as any).__kdfReady), { timeout: 60_000 }).toBe(true)
    const envelope = await page.evaluate(() => JSON.parse(localStorage.getItem('mindpage_key1')!))
    expect(envelope.v0, 'the envelope is BOUND to the establishment').toBe(secretFor(ALICE, PHRASE))

    // B. the REAL derived key opens externally-produced v1: seed a v1 doc under the envelope key
    const realKey = await importV1Key(new Uint8Array([...atob(envelope.key)].map(c => c.charCodeAt(0))))
    await firestore()
      .collection('items')
      .doc('e2e-w-v1seed')
      .set({
        user: ALICE.uid,
        time: Date.now(),
        hidden: false,
        text: null,
        attr: null,
        cipher: await encryptV1Text(JSON.stringify({ text: '#e2e_w_v1seed external v1 333', attr: null }), realKey),
      })
    await expect
      .poll(() => page.evaluate(() => window._item('#e2e_w_v1seed', true)?.text ?? null), { timeout: 30_000 })
      .toContain('external v1 333')

    // B2. FRESH-KDF-STATE RECOVERY (the 2026-08-28 production incident, pinned): the
    // KDF-relevant state of a fresh origin/profile — NO stored secret, NO envelope, NEITHER
    // flag (same context/auth/cache otherwise) — opens this MIXED corpus under the reader
    // default — sign-in prompts once for the phrase, fail-closed
    // initialization completes across v0 AND v1, and the session is reader-ready. Before the
    // reader default, this exact state hard-locked the whole account ("Unable to access your
    // account"; `v1 ciphertext but no v1 key on this device (kdf disabled)`)
    expect(
      await page.evaluate(() => {
        localStorage.removeItem('mindpage_secret')
        localStorage.removeItem('mindpage_key1')
        localStorage.removeItem('mindpage_kdf')
        localStorage.removeItem('mindpage_kdf_write')
        // the four-part precondition IS the incident contract (review 107 §2.1): secret, bound
        // envelope and both flags must all be absent before the reload proves recovery
        return [
          localStorage.getItem('mindpage_secret'),
          localStorage.getItem('mindpage_key1'),
          localStorage.getItem('mindpage_kdf'),
          localStorage.getItem('mindpage_kdf_write'),
        ]
      }),
      'the fresh-KDF-state precondition: all four keys absent'
    ).toEqual([null, null, null, null])
    await page.reload()
    // the ENTRY prompt, not the upgrade prompt: a fresh origin holds no v0 secret at all (the
    // upgrade modal is for devices that have the secret but no v1 key)
    await enterPhrase(page, /Enter your secret phrase/, PHRASE, 'Continue')
    await waitForApp(page)
    await expect.poll(() => page.evaluate(() => (window as any).__kdfReady), { timeout: 60_000 }).toBe(true)
    await expect
      .poll(() => page.evaluate(() => window._item('#e2e_w_v1seed', true)?.text ?? null), { timeout: 30_000 })
      .toContain('external v1 333')
    await expect
      .poll(() => page.evaluate(() => window._item('#e2e_w_keep', true)?.text ?? null), { timeout: 30_000 })
      .toContain('untouched v0 text 222')

    // C. LAZY TEXT UPGRADE: writer on; ONE edit produces a v1 document; the untouched item stays v0
    await page.evaluate(() => localStorage.setItem('mindpage_kdf_write', 'on'))
    const before = (await firestore().collection('items').doc('e2e-w-edit').get()).data()!.cipher as string
    await page.evaluate(() => window._item('#e2e_w_edit')!.write('#e2e_w_edit lazily upgraded 444'))
    await expect
      .poll(async () => (await firestore().collection('items').doc('e2e-w-edit').get()).data()!.cipher, {
        timeout: 30_000,
      })
      .not.toBe(before)
    const upgraded = (await firestore().collection('items').doc('e2e-w-edit').get()).data()!.cipher as string
    expect(upgraded.startsWith('1!'), 'the edited item is v1').toBe(true)
    const kept = (await firestore().collection('items').doc('e2e-w-keep').get()).data()!.cipher as string
    expect(kept.startsWith('1!'), 'the untouched item keeps v0').toBe(false)
    // the HISTORY row of that update is CIPHERTEXT, not plaintext (review 93 §2.1: the in-place
    // decrypt used to strip the cipher before the history spread — every update since 2024
    // published plaintext history). POLLED: history enqueues after the primary acknowledgement
    // continuation, so the row may trail the cipher change (review 94 §2); cleanup is in finally
    await expect
      .poll(async () => (await firestore().collection('history').where('item', '==', 'e2e-w-edit').get()).size, {
        timeout: 30_000,
      })
      .toBeGreaterThan(0)
    for (const h of (await firestore().collection('history').where('item', '==', 'e2e-w-edit').get()).docs) {
      const data = h.data()
      expect(data.text, 'NO plaintext in history').toBeNull()
      expect(typeof data.cipher, 'ciphertext present').toBe('string')
      expect((data.cipher as string).startsWith('1!'), 'the v1 payload, exactly as enqueued').toBe(true)
    }

    // C2. a REAL flag-on CREATE (review 94 §2): the item AND its history row are v1 ciphertext
    await page.evaluate(() => void window._create('#e2e_w_new created v1 999'))
    await expect.poll(() => savedId(page, '#e2e_w_new'), { timeout: 30_000 }).toBeTruthy()
    const createdId = (createdItemId = (await savedId(page, '#e2e_w_new'))!)
    const createdDoc = (await firestore().collection('items').doc(createdId).get()).data()!
    expect((createdDoc.cipher as string).startsWith('1!'), 'the created item is v1').toBe(true)
    expect(createdDoc.text, 'no plaintext on the created item').toBeNull()
    await expect
      .poll(async () => (await firestore().collection('history').where('item', '==', createdId).get()).size, {
        timeout: 30_000,
      })
      .toBeGreaterThan(0)
    for (const h of (await firestore().collection('history').where('item', '==', createdId).get()).docs) {
      const data = h.data()
      expect(data.text, 'NO plaintext in the CREATE history').toBeNull()
      expect((data.cipher as string).startsWith('1!'), 'the fenced v1 create-history payload').toBe(true)
    }

    // D. BYTES through the production wrapper: the v1 bytes frame tag is ~1!
    const firstBytes: number[] = await page.evaluate(async () =>
      Array.from((await (window as any)._encrypt_bytes(new TextEncoder().encode('bytes 555'))).slice(0, 3))
    )
    expect(firstBytes, 'the ~1! v1 bytes tag').toEqual([126, 49, 33])

    // E. OLD-WRITER COEXISTENCE: a phase-1 device adds v0 beside v1; both open
    await seedV0('e2e-w-old', '#e2e_w_old old writer v0 666')
    await expect
      .poll(() => page.evaluate(() => window._item('#e2e_w_old', true)?.text ?? null), { timeout: 30_000 })
      .toContain('old writer v0 666')

    // F. AUTH RELOAD: the bound envelope restores silently; no prompt; everything still opens
    await page.reload()
    await waitForApp(page)
    expect(await page.getByText(/upgrade the encryption/).count()).toBe(0)
    expect(await page.evaluate(() => (window as any).__kdfReady)).toBe(true)
    await expect
      .poll(() => page.evaluate(() => window._item('#e2e_w_v1seed', true)?.text ?? null), { timeout: 30_000 })
      .toContain('external v1 333')
    await expect
      .poll(() => page.evaluate(() => window._item('#e2e_w_edit', true)?.text ?? null))
      .toContain('lazily upgraded 444')
    await expect
      .poll(() => page.evaluate(() => window._item('#e2e_w_old', true)?.text ?? null), { timeout: 30_000 })
      .toContain('old writer v0 666')

    // G. OBSERVABLE REFUSAL, never a silent v0 downgrade: with the writer flag on but the reader
    // EXPLICITLY 'off' (the emergency override — under the reader default, absence means ON, so
    // only the exact override can produce this misconfiguration), an encrypted write FAILS with
    // the session's reason
    await page.evaluate(() => localStorage.setItem('mindpage_kdf', 'off'))
    const refusal = await page.evaluate(async () => {
      try {
        await (window as any)._encrypt('refused 777')
        return 'no error'
      } catch (e) {
        return (e as Error).message
      }
    })
    expect(refusal).toContain('v1 keys unavailable (kdf disabled)')
    // and a REAL item save under the same misconfiguration fails without touching the stored
    // document (review 93 §5): zero durable writes, and the item's saving state settles
    const cipherBeforeRefusal = (await firestore().collection('items').doc('e2e-w-edit').get()).data()!
      .cipher as string
    await page.evaluate(() => window._item('#e2e_w_edit')!.write('refused write 779'))
    await expect
      .poll(() => page.evaluate(() => window.__items.every(i => !i.saving)), { timeout: 30_000 })
      .toBe(true)
    expect(
      (await firestore().collection('items').doc('e2e-w-edit').get()).data()!.cipher,
      'the stored cipher is untouched by the refused save'
    ).toBe(cipherBeforeRefusal)
    // G2. a REAL failed CREATE settles instead of wedging (reviews 94-95 §2): the queued save is
    // RETAINED and must REJECT through createFailed (queued while creation is unresolved — the
    // original forever-polling condition), the database must show ZERO new documents, and the
    // failure state binds to THE item
    const itemCountBefore = (await firestore().collection('items').where('user', '==', ALICE.uid).get()).size
    const queuedRejection = await page.evaluate(async () => {
      void window._create('#e2e_w_fail must fail 780')
      // BOUNDED wait (review 96): if the forever-polling wedge ever regresses, this fails in
      // ~10s with its own sentinel instead of consuming the row's whole timeout
      const timeout = new Promise<string>(resolve => setTimeout(() => resolve('TIMEOUT: save never settled'), 10_000))
      const save = (async () => {
        try {
          await (window._item('#e2e_w_fail') as any)!.save() // queued before any settlement wait
          return 'no rejection'
        } catch (e) {
          return (e as Error).message
        }
      })()
      return Promise.race([save, timeout])
    })
    expect(queuedRejection, 'the queued save rejects with the KDF-disabled cause').toContain(
      'v1 keys unavailable (kdf disabled)'
    )
    await expect(page.getByText(/Could not save new item/)).toBeVisible({ timeout: 30_000 })
    await page.evaluate(() => (window as any)._modal_close()) // a bare alert modal has no buttons
    await expect
      .poll(() => page.evaluate(() => window.__items.every(i => !i.saving)), { timeout: 30_000 })
      .toBe(true)
    expect(
      await page.evaluate(() => {
        // ONE item carries the whole failure state (review 95 §2.2: never splice a stale marker
        // from one item with another's text)
        const it = window.__items.find(i => i.labelText == '#e2e_w_fail') as any
        // the text comes from the SAME selected entry (review 96): one object carries the whole
        // failure state, so a stale marker cannot be spliced with another item's text
        return it ? { createFailed: !!it.createFailed, savedId: it.savedId ?? null, text: it.text ?? null } : null
      }),
      'createFailed recorded on THE item; no savedId; local text retained'
    ).toEqual({ createFailed: true, savedId: null, text: '#e2e_w_fail must fail 780' })
    // ZERO durable writes, asserted at the DATABASE (savedId is client state)
    expect(
      (await firestore().collection('items').where('user', '==', ALICE.uid).get()).size,
      'no document was created'
    ).toBe(itemCountBefore)
    await page.evaluate(() => window._item('#e2e_w_fail')!.delete(false)) // local-only cleanup
    // cleanup: remove the override, restoring the default-on CONFIGURATION for the rest of
    // the row (the absent default's behavior is observed by MIXED CORPUS and B2, not here)
    await page.evaluate(() => localStorage.removeItem('mindpage_kdf'))

    // H. ROLLBACK: writer off; a new edit returns to v0 while existing v1 stays readable
    await page.evaluate(() => localStorage.removeItem('mindpage_kdf_write'))
    await page.evaluate(() => window._item('#e2e_w_edit')!.write('#e2e_w_edit rolled back 888'))
    await expect
      .poll(async () => (await firestore().collection('items').doc('e2e-w-edit').get()).data()!.cipher, {
        timeout: 30_000,
      })
      .not.toBe(upgraded)
    const rolled = (await firestore().collection('items').doc('e2e-w-edit').get()).data()!.cipher as string
    expect(rolled.startsWith('1!'), 'rollback writes v0 again').toBe(false)
    await expect
      .poll(() => page.evaluate(() => window._item('#e2e_w_v1seed', true)?.text ?? null))
      .toContain('external v1 333')
    // let the rollback save FULLY settle (its history enqueues after the acknowledgement), so
    // the finally-cleanup's one-shot history queries cannot race a trailing append (review 95)
    await expect
      .poll(() => page.evaluate(() => window.__items.every(i => !i.saving)), { timeout: 30_000 })
      .toBe(true)
  } finally {
    for (const id of seededDocs)
      await firestore()
        .collection('items')
        .doc(id)
        .delete()
        .catch(() => {})
    // ALL history rows this row produced (update, create, and the rollback's v0 row) — in
    // finally, so an earlier failure cannot strand them for later rows (review 94 §2)
    for (const itemId of ['e2e-w-edit', ...(createdItemId ? [createdItemId] : [])]) {
      for (const h of (await firestore().collection('history').where('item', '==', itemId).get()).docs)
        await h.ref.delete().catch(() => {})
    }
    await page.evaluate(() => window._item('#e2e_w_new', true)?.delete(false)).catch(() => {})
    if (createdItemId)
      await firestore()
        .collection('items')
        .doc(createdItemId)
        .delete()
        .catch(() => {})
    await firestore().collection('users').doc(ALICE.uid).update({ kdf: FieldValue.delete() })
    await page.evaluate(() => {
      localStorage.removeItem('mindpage_kdf')
      localStorage.removeItem('mindpage_kdf_write')
      localStorage.removeItem('mindpage_key1')
    })
  }
})

function stripUrlQuery(url: string): string {
  return url.replace(/\?.*$/, '')
}

function writeChannelUpdatesUser(postData: string | null, uid: string): boolean {
  if (!postData) return false
  const suffix = `/documents/users/${uid}`
  const params = new URLSearchParams(postData)
  for (const [k, v] of params.entries()) {
    if (!/^req\d+___data__$/.test(k)) continue
    try {
      const parsed = JSON.parse(v) as { writes?: { update?: { name?: string } }[] }
      if (parsed.writes?.some(w => typeof w?.update?.name == 'string' && w.update.name.endsWith(suffix))) return true
    } catch {}
  }
  return false
}

function commitUpdatesUser(postData: string | null, uid: string): boolean {
  if (!postData) return false
  const suffix = `/documents/users/${uid}`
  try {
    const parsed = JSON.parse(postData) as { writes?: { update?: { name?: string } }[] }
    return Boolean(parsed.writes?.some(w => typeof w?.update?.name == 'string' && w.update.name.endsWith(suffix)))
  } catch {
    return false
  }
}

async function cleanupDedicatedUser(uid: string): Promise<number> {
  let refused = 0
  const del = async (ref: FirebaseFirestore.DocumentReference) => {
    try {
      await ref.delete()
    } catch {
      refused++
    }
  }
  await del(firestore().collection('users').doc(uid))
  for (const col of ['items', 'history', 'instances']) {
    try {
      const snap = await firestore().collection(col).where('user', '==', uid).get()
      for (const d of snap.docs) await del(d.ref)
    } catch {
      refused++
    }
  }
  return refused
}

test('first sign-in commits the kdf profile before sending the plain user-info write (no 409)', async ({ page }) => {
  const FRESH_USER: TestUser = {
    uid: 'kdf_signin_order_e2e',
    displayName: 'SignIn Order Test',
    email: 'signin_order@e2e.test',
  }
  expect(await cleanupDedicatedUser(FRESH_USER.uid), 'clean precondition').toBe(0)
  expect((await firestore().collection('users').doc(FRESH_USER.uid).get()).exists, 'absent user doc').toBe(false)

  let seq = 0
  const events: { seq: number; kind: 'commit-res' | 'plain-write-req'; status?: number }[] = []
  const commitReqs = new WeakSet<Request>()
  const responses409: string[] = []

  const onRequest = (req: Request) => {
    if (req.method() != 'POST') return
    const cleanUrl = stripUrlQuery(req.url())
    if (/\/documents:commit$/.test(cleanUrl) && commitUpdatesUser(req.postData(), FRESH_USER.uid)) {
      commitReqs.add(req)
    } else if (/\/Write\/channel/.test(cleanUrl) && writeChannelUpdatesUser(req.postData(), FRESH_USER.uid)) {
      events.push({ seq: ++seq, kind: 'plain-write-req' })
    }
  }
  const onResponse = (res: { status: () => number; url: () => string; request: () => Request }) => {
    if (res.status() == 409) responses409.push(stripUrlQuery(res.url()))
    if (commitReqs.has(res.request())) events.push({ seq: ++seq, kind: 'commit-res', status: res.status() })
  }

  let refusedDeletes = 0
  page.on('request', onRequest)
  page.on('response', onResponse)
  try {
    // isolate WebChannel POSTs from Chromium's keep-alive pool (see withSwNotifyActionEnv in tasks.spec.ts)
    await isolateEmulatorWebChannelPosts(page)
    await loadUser(page, FRESH_USER)
    await expect
      .poll(() => events.some(e => e.kind == 'commit-res' && e.status == 200), {
        timeout: 30_000,
        message: 'kdf provisioning documents:commit answered 200',
      })
      .toBe(true)
    await expect
      .poll(() => events.some(e => e.kind == 'plain-write-req'), {
        timeout: 30_000,
        message: 'plain Write/channel update of users/<uid> sent',
      })
      .toBe(true)
    await expect
      .poll(
        async () => {
          const data = (await firestore().collection('users').doc(FRESH_USER.uid).get()).data()
          return Boolean(data?.kdf?.salt && data?.email && typeof data?.lastUpdateAt == 'number')
        },
        { timeout: 30_000, message: 'users/<uid> holds both kdf profile and user info' }
      )
      .toBe(true)

    const commit200Seq = events.find(e => e.kind == 'commit-res' && e.status == 200)!.seq
    const firstPlainWriteSeq = events.find(e => e.kind == 'plain-write-req')!.seq
    expect(
      commit200Seq,
      'documents:commit 200 on users/<uid> must precede the first plain write of users/<uid>'
    ).toBeLessThan(firstPlainWriteSeq)
    expect(responses409, 'zero 409 responses').toEqual([])

    const data = (await firestore().collection('users').doc(FRESH_USER.uid).get()).data()!
    expect(data.kdf?.v).toBe(1)
    expect(data.kdf?.salt).toMatch(/^[A-Za-z0-9+/]{21}[AQgw]==$/)
    expect(data.uid).toBe(FRESH_USER.uid)
    expect(data.email).toBe(FRESH_USER.email)
    expect(data.displayName).toBe(FRESH_USER.displayName)
    expect(typeof data.lastUpdateAt).toBe('number')
  } finally {
    page.off('request', onRequest)
    page.off('response', onResponse)
    refusedDeletes = await cleanupDedicatedUser(FRESH_USER.uid)
  }
  expect(refusedDeletes, 'all cleanup deletes accepted').toBe(0)
})

test('a rejected kdf profile flight still sends the plain user-info write', async ({ page }) => {
  const REJECT_USER: TestUser = {
    uid: 'kdf_profile_reject_e2e',
    displayName: 'Profile Reject Test',
    email: 'profile_reject@e2e.test',
  }
  expect(await cleanupDedicatedUser(REJECT_USER.uid), 'clean precondition').toBe(0)
  expect((await firestore().collection('users').doc(REJECT_USER.uid).get()).exists, 'absent user doc').toBe(false)

  let rejectedBatchGets = 0
  let sawRejection = false
  const onConsole = (msg: { type: () => string; text: () => string }) => {
    if (msg.type() == 'error' && msg.text().includes('kdf reader acquisition failed:')) sawRejection = true
  }
  const failBatchGet = async (route: Route) => {
    const body = route.request().postData() ?? ''
    if (body.includes(`/documents/users/${REJECT_USER.uid}`)) {
      rejectedBatchGets++
      await route.fulfill({
        status: 400,
        contentType: 'application/json',
        body: JSON.stringify({
          error: { code: 400, message: 'e2e forced profile batchGet failure', status: 'INVALID_ARGUMENT' },
        }),
      })
      return
    }
    await route.continue()
  }

  let refusedDeletes = 0
  page.on('console', onConsole)
  await page.route('**/documents:batchGet**', failBatchGet)
  try {
    await loadUser(page, REJECT_USER)
    await expect
      .poll(() => rejectedBatchGets, { timeout: 30_000, message: 'profile batchGet rejected' })
      .toBeGreaterThan(0)
    await expect
      .poll(() => sawRejection, { timeout: 30_000, message: 'kdf acquisition rejected on profile failure' })
      .toBe(true)
    await expect
      .poll(
        async () => {
          const data = (await firestore().collection('users').doc(REJECT_USER.uid).get()).data()
          return data
            ? {
                uid: data.uid,
                email: data.email,
                displayName: data.displayName,
                hasLastUpdateAt: typeof data.lastUpdateAt == 'number',
                hasKdf: data.kdf !== undefined,
              }
            : null
        },
        { timeout: 15_000, message: 'plain user-info write still landed after rejected profile flight' }
      )
      .toEqual({
        uid: REJECT_USER.uid,
        email: REJECT_USER.email,
        displayName: REJECT_USER.displayName,
        hasLastUpdateAt: true,
        hasKdf: false,
      })
  } finally {
    page.off('console', onConsole)
    await page.unroute('**/documents:batchGet**', failBatchGet).catch(() => {})
    refusedDeletes = await cleanupDedicatedUser(REJECT_USER.uid)
  }
  expect(refusedDeletes, 'all cleanup deletes accepted').toBe(0)
})

test('offline reload while the stack is unreachable still restores kdf keys and queues user-info', async ({ page }) => {
  const OFFLINE_USER: TestUser = {
    uid: 'kdf_offline_reload_e2e',
    displayName: 'Offline Reload Test',
    email: 'offline_reload@e2e.test',
  }
  const SALT = 'BwcHBwcHBwcHBwcHBwcHBw=='
  const KEY_BYTES = new Uint8Array(32).map((_, i) => 64 + i)
  const KEY_B64 = 'QEFCQ0RFRkdISUpLTE1OT1BRUlNUVVZXWFlaW1xdXl8='
  const { encryptV1Text, importV1Key } = await import('../../src/crypto.js')
  const v1key = await importV1Key(KEY_BYTES)
  expect(await cleanupDedicatedUser(OFFLINE_USER.uid), 'clean precondition').toBe(0)

  await firestore()
    .collection('users')
    .doc(OFFLINE_USER.uid)
    .set({ kdf: { v: 1, salt: SALT } }, { merge: true })
  await firestore()
    .collection('items')
    .doc('e2e-offline-v1')
    .set({
      user: OFFLINE_USER.uid,
      time: Date.now(),
      hidden: false,
      text: null,
      attr: null,
      cipher: await encryptV1Text(JSON.stringify({ text: '#e2e_offline_v1 offline v1 fixture 88888', attr: null }), v1key),
    })

  const blockStack = (route: Route) => route.abort('internetdisconnected')
  let refusedDeletes = 0
  try {
    // 1. warm the browser profile online with the complete bound key pair under the default-on reader
    await page.goto('/')
    await page.evaluate(
      ([uid, salt, key, v0]) => {
        localStorage.removeItem('mindpage_kdf')
        localStorage.setItem('mindpage_secret', v0)
        localStorage.setItem('mindpage_key1', JSON.stringify({ uid, v: 1, salt, key, v0 }))
      },
      [OFFLINE_USER.uid, SALT, KEY_B64, secretFor(OFFLINE_USER, PHRASE)]
    )
    await loadUser(page, OFFLINE_USER)
    await waitForApp(page)
    await expect.poll(() => page.evaluate(() => (window as any).__kdfReady), { timeout: 30_000 }).toBe(true)
    await expect
      .poll(() => page.evaluate(() => window._item('#e2e_offline_v1', true)?.text ?? null), { timeout: 30_000 })
      .toContain('offline v1 fixture 88888')

    let beforeLastUpdateAt = 0
    await expect
      .poll(
        async () => {
          const data = (await firestore().collection('users').doc(OFFLINE_USER.uid).get()).data()
          beforeLastUpdateAt = typeof data?.lastUpdateAt == 'number' ? data.lastUpdateAt : 0
          return beforeLastUpdateAt > 0
        },
        { timeout: 30_000, message: 'online sign-in wrote users/<uid>.lastUpdateAt' }
      )
      .toBe(true)

    // 2. cut off Firestore and Auth emulators and reload: keys must restore offline and user-info
    // must still queue into local persistence without waiting for the server
    await page.route('http://127.0.0.1:8080/**', blockStack)
    await page.route('http://127.0.0.1:9099/**', blockStack)
    await page.reload()
    await waitForApp(page)

    await expect
      .poll(() => page.evaluate(() => (window as any).__kdfReady), { timeout: 30_000, message: 'v1 keys restored offline' })
      .toBe(true)
    await expect
      .poll(() => page.evaluate(() => window._item('#e2e_offline_v1', true)?.text ?? null), { timeout: 30_000 })
      .toContain('offline v1 fixture 88888')
    expect(await page.locator('#modal-input').count(), 'no prompt on offline restore').toBe(0)
    await expect(page.locator('.sync-sign'), 'cached startup marks usable notebook after loader leaves').toBeVisible({ timeout: 5_000 })
    await expect(page.locator('.sync-sign .sync-sign-label')).toHaveText('Waiting for sync…')
    await expect(page.locator('.sync-sign.warn:not(.checking):not(.rejected)'), 'cached startup escalates to yellow while unreachable').toBeVisible({ timeout: 6_000 })
    await expect(page.locator('.sync-sign.warn .sync-sign-label')).toHaveText('Waiting for sync…')
    await expect(page.locator('.sync-sign.warn')).toHaveText(/^Waiting for sync… \d+[smh]$/)

    let queuedLastUpdateAt = 0
    await expect
      .poll(
        async () => {
          const snap = await page.evaluate(
            uid =>
              new Promise<{
                fromCache: boolean
                hasPendingWrites: boolean
                lastUpdateAt: number | null
                email: string | null
              }>((resolve, reject) => {
                const fs = (window as any).firebase.firestore
                const db = fs.getFirestore((window as any).firebase)
                let settled = false
                let unsub: (() => void) | null = null
                unsub = fs.onSnapshot(
                  fs.doc(db, 'users', uid),
                  { includeMetadataChanges: true },
                  (s: any) => {
                    if (settled) return
                    settled = true
                    unsub?.()
                    resolve({
                      fromCache: !!s.metadata.fromCache,
                      hasPendingWrites: !!s.metadata.hasPendingWrites,
                      lastUpdateAt: typeof s.data()?.lastUpdateAt == 'number' ? s.data().lastUpdateAt : null,
                      email: s.data()?.email ?? null,
                    })
                  },
                  (e: any) => {
                    if (settled) return
                    settled = true
                    unsub?.()
                    reject(e)
                  }
                )
              }),
            OFFLINE_USER.uid
          )
          if (
            snap.fromCache &&
            snap.hasPendingWrites &&
            snap.lastUpdateAt != null &&
            snap.lastUpdateAt > beforeLastUpdateAt &&
            snap.email == OFFLINE_USER.email
          ) {
            queuedLastUpdateAt = snap.lastUpdateAt
            return true
          }
          return false
        },
        { timeout: 30_000, message: 'offline reload queued a fresh users/<uid> write in local persistence' }
      )
      .toBe(true)
    expect(
      (await firestore().collection('users').doc(OFFLINE_USER.uid).get()).data()?.lastUpdateAt,
      'server still holds pre-reload lastUpdateAt while offline'
    ).toBe(beforeLastUpdateAt)

    // 3. reconnect without reloading: the queued write flushes to Firestore and preserves kdf
    await page.unroute('http://127.0.0.1:8080/**', blockStack)
    await page.unroute('http://127.0.0.1:9099/**', blockStack)
    await expect
      .poll(
        async () => (await firestore().collection('users').doc(OFFLINE_USER.uid).get()).data()?.lastUpdateAt ?? null,
        { timeout: 30_000, message: 'queued user-info write flushed to Firestore after reconnect' }
      )
      .toBe(queuedLastUpdateAt)
    expect((await firestore().collection('users').doc(OFFLINE_USER.uid).get()).data()?.kdf).toEqual({
      v: 1,
      salt: SALT,
    })
    await expect.poll(() => page.evaluate(() => window._server_confirmed && window._server_current), { timeout: 15_000 }).toBe(true)
    await expect(page.locator('.sync-sign'), 'cached startup sign clears after server confirmation').toHaveCount(0, { timeout: 10_000 })
  } finally {
    await page.unroute('http://127.0.0.1:8080/**', blockStack).catch(() => {})
    await page.unroute('http://127.0.0.1:9099/**', blockStack).catch(() => {})
    refusedDeletes = await cleanupDedicatedUser(OFFLINE_USER.uid)
  }
  expect(refusedDeletes, 'all cleanup deletes accepted').toBe(0)
})

test('/_gc deletes exactly the previewed orphans, and an owner restored mid-confirm survives', async ({ page }) => {
  // the explicit maintenance path (review 129; design notes/design/mind_page_hidden_gc.md in the
  // vault): two stores are orphaned server-side and take the STARTUP-invalid path via reload
  // (never indexed -- the class the live classifier cannot see), then /_gc previews both; one
  // owner is restored under its EXACT old id while the confirm modal is open, and execution must
  // delete only the still-orphaned store while the restored owner's store survives
  await withSecret(page)
  await loadUser(page, ALICE)
  await waitForApp(page)
  const authority = () => page.evaluate(() => (window as any).__hiddenAuthoritative)
  await expect.poll(authority, { timeout: 15_000 }).toBe(true)
  // cleanup scope opens BEFORE the first fixture creation (review 130 §3): any failure from
  // here on runs the finally, so a half-created pair cannot poison a focused rerun
  let ownerA: string | null = null
  let ownerB: string | null = null
  let storeA: string | null = null
  let storeB: string | null = null
  try {
    await page.evaluate(() => {
      void window._create('#e2e_gc_a gc owner a')
      void window._create('#e2e_gc_b gc owner b')
    })
    await expect.poll(async () => (ownerA = await savedId(page, '#e2e_gc_a')), { timeout: 30_000 }).toBeTruthy()
    await expect.poll(async () => (ownerB = await savedId(page, '#e2e_gc_b')), { timeout: 30_000 }).toBeTruthy()
    await page.evaluate(() => {
      void (window._item('#e2e_gc_a')!.global_store._gc = 'a')
      void (window._item('#e2e_gc_b')!.global_store._gc = 'b')
    })
    await expect
      .poll(async () => (storeA = await findStoreDoc(`global_store_${ownerA}`)), { timeout: 30_000 })
      .not.toBeNull()
    await expect
      .poll(async () => (storeB = await findStoreDoc(`global_store_${ownerB}`)), { timeout: 30_000 })
      .not.toBeNull()
    // capture owner A's full document so it can be restored under its EXACT old id
    const ownerDocA = (await firestore().collection('items').doc(ownerA!).get()).data()!
    await firestore().collection('items').doc(ownerA!).delete()
    await firestore().collection('items').doc(ownerB!).delete()
    // the reload starts from the persistent cache, so the fail-closed cached-revision
    // revocation fires during startup -- it must log at DEBUG, never as a warning: nothing
    // usable is stripped at startup (edge-triggered levels, owner-directed 2026-08-29)
    const cachedRevocations: string[] = []
    const reloadMarker = '__gc_reload_new_document__'
    let inNewDocument = false
    // init-script sentinel marks the new document (unlike framenavigated, which replaceState fires)
    await page.addInitScript(marker => {
      if (window === window.top) console.debug(marker)
    }, reloadMarker)
    const onConsole = (m: ConsoleMessage) => {
      if (m.type() == 'debug' && m.text() == reloadMarker) inNewDocument = true
      else if (inNewDocument && m.text().includes('authority revoked: cached revision')) cachedRevocations.push(m.type())
    }
    page.on('console', onConsole)
    await page.evaluate(() => {
      window.addEventListener('beforeunload', () => console.warn('hidden-index authority revoked: cached revision'))
    })
    await page.reload()
    await waitForApp(page)
    await isolateEmulatorWebChannelPosts(page)
    await expect.poll(authority, { timeout: 30_000 }).toBe(true)
    page.off('console', onConsole)
    expect(cachedRevocations.length, 'cached first snapshot revoked at startup').toBeGreaterThan(0)
    expect(cachedRevocations.every(type => type == 'debug'), 'startup revocations are exactly debug').toBe(true)
    // /_gc: the preview must include BOTH of this row's orphans. the suite is STATEFUL --
    // earlier rows deliberately leave orphaned stores behind (report-only contract), so the
    // count is >= 2 and this run also sweeps that residue
    const result = page.evaluate(async () => await (window._create('/_gc', { command: true, return_alerts: true }) as any))
    // ALL locators scoped to .modal: the same ids also render in the on-page console feed
    const modal = page.locator('.modal')
    await expect(modal.getByText(/Permanently delete \d+ orphaned/)).toBeVisible({ timeout: 30_000 })
    await expect(modal.locator('p').filter({ hasText: storeA! }).first()).toBeVisible()
    await expect(modal.locator('p').filter({ hasText: storeB! }).first()).toBeVisible()
    // restore owner A while the modal is open; wait for it to arrive locally so the execute-time
    // recomputation sees it (owner existence is checked against local items)
    await firestore().collection('items').doc(ownerA!).set(ownerDocA)
    await expect
      .poll(() => page.evaluate(id => window.__items.some(item => item.savedId == id), ownerA), { timeout: 30_000 })
      .toBe(true)
    // make the command's precondition explicit rather than timing-dependent: authority must be
    // usable again (the restored owner's revision granted) before execution is authorized
    await expect.poll(authority, { timeout: 30_000 }).toBe(true)
    await modal.getByText('Delete', { exact: true }).click()
    // exactly ONE previewed target is dropped (the restored owner's store); everything else
    // previewed -- this row's victim plus any prior residue -- is deleted, with no failures
    const summary = String(await result)
    const split = summary.match(/deleted (\d+) of (\d+) previewed/)
    expect(split, `summary shape: ${summary}`).toBeTruthy()
    expect(+split![1], `summary split: ${summary}`).toBe(+split![2] - 1)
    // the restored owner is a PREVIEW-TIME skip and must be reported as such (review 130 §2.3)
    expect(summary, `revalidated partition: ${summary}`).toContain('skipped 1 revalidated')
    expect(summary, `no failures: ${summary}`).not.toContain('FAILED')
    // the victim reaches a durable 404 at the emulator; the survivor remains (Bearer owner is
    // the emulator admin bypass -- rules 403 unauthenticated REST, indistinguishable from present)
    const status = (id: string) =>
      fetch(`http://localhost:8080/v1/projects/${laneProjectId()}/databases/(default)/documents/items/${id}`, {
        headers: { Authorization: 'Bearer owner' },
      }).then(r => r.status)
    await expect.poll(() => status(storeB!), { message: 'victim store durably deleted', timeout: 30_000 }).toBe(404)
    expect(await status(storeA!), 'restored owner store survives').toBe(200)
  } finally {
    // best-effort residue cleanup on every exit, both pairs (reviews 130-132): ids not yet
    // captured are recovered from the fixed labels before deleting whatever exists
    ownerA ??= await savedId(page, '#e2e_gc_a').catch(() => null)
    ownerB ??= await savedId(page, '#e2e_gc_b').catch(() => null)
    if (ownerA && !storeA) storeA = await findStoreDoc(`global_store_${ownerA}`).catch(() => null)
    if (ownerB && !storeB) storeB = await findStoreDoc(`global_store_${ownerB}`).catch(() => null)
    for (const id of [ownerA, ownerB, storeA, storeB])
      if (id) await firestore().collection('items').doc(id).delete().catch(() => {})
  }
})

test('/_gc names duplicate hidden records in preview, summary and alert without deleting any of them', async ({ page }) => {
  // duplicate naming without deletion (design §9 of notes/design/mind_page_hidden_gc.md in the
  // vault): two owners stay present, each with a store and a server-side copy under a larger id;
  // the second owner's store then changes from the page so its copy differs, and a third owner is
  // deleted server-side to produce one orphan so the confirm modal appears. after reload, both
  // duplicate warnings print; /_gc's modal lists the orphan and names both duplicates (one
  // identical, one differs, each with its smallest id, never claiming "in use"); after confirm,
  // the orphan is durably gone, all four duplicate store documents remain 200, and the summary
  // reports two duplicates left alone; a second /_gc then opens no modal and returns the alert
  // naming both duplicates
  await withSecret(page)
  await loadUser(page, ALICE)
  await waitForApp(page)
  // register WebChannel POST isolation ONCE for the page (persists across reloads)
  await isolateEmulatorWebChannelPosts(page)
  const authority = () => page.evaluate(() => (window as any).__hiddenAuthoritative)
  const waitPageWrites = async () => {
    await page.evaluate(async () => {
      const { getFirestore, waitForPendingWrites } = window.firebase.firestore as any
      await waitForPendingWrites(getFirestore(window.firebase))
    })
  }
  await expect.poll(authority, { timeout: 15_000 }).toBe(true)
  // cleanup scope opens BEFORE the first fixture creation (reviews 130-132; docs/mind_page_testing.md)
  const LABEL_A = '#e2e_gc_dup_a'
  const LABEL_B = '#e2e_gc_dup_b'
  const LABEL_O = '#e2e_gc_dup_orphan'
  let ownerA: string | null = null
  let ownerB: string | null = null
  let ownerO: string | null = null
  let storeA: string | null = null
  let storeB: string | null = null
  let storeO: string | null = null
  let extraA: string | null = null
  let extraB: string | null = null
  const markers: string[] = []
  let cleanupErrors = 0
  const lines: { type: string; text: string; argCount: number; args: Promise<unknown[]> | null }[] = []
  page.on('console', m =>
    void lines.push({
      type: m.type(),
      text: m.text(),
      argCount: m.args().length,
      args: m.type() == 'warning' ? Promise.all(m.args().map(a => a.jsonValue().catch(() => '<unserializable>'))) : null,
    })
  )
  try {
    await page.evaluate(
      ([a, b, o]) => {
        void window._create(`${a} dup owner a`)
        void window._create(`${b} dup owner b`)
        void window._create(`${o} orphan owner`)
      },
      [LABEL_A, LABEL_B, LABEL_O]
    )
    await expect.poll(async () => (ownerA = await savedId(page, LABEL_A)), { timeout: 30_000 }).toBeTruthy()
    await expect.poll(async () => (ownerB = await savedId(page, LABEL_B)), { timeout: 30_000 }).toBeTruthy()
    await expect.poll(async () => (ownerO = await savedId(page, LABEL_O)), { timeout: 30_000 }).toBeTruthy()
    await page.evaluate(
      ([a, b, o]) => {
        void (window._item(a)!.global_store._dup = 'a1')
        void (window._item(b)!.global_store._dup = 'b1')
        void (window._item(o)!.global_store._dup = 'o1')
      },
      [LABEL_A, LABEL_B, LABEL_O]
    )
    await expect
      .poll(async () => (storeA = await findStoreDoc(`global_store_${ownerA}`)), { timeout: 30_000 })
      .not.toBeNull()
    await expect
      .poll(async () => (storeB = await findStoreDoc(`global_store_${ownerB}`)), { timeout: 30_000 })
      .not.toBeNull()
    await expect
      .poll(async () => (storeO = await findStoreDoc(`global_store_${ownerO}`)), { timeout: 30_000 })
      .not.toBeNull()
    // copy both live stores server-side under strictly larger ids by compareIds
    const storeDocA = (await firestore().collection('items').doc(storeA!).get()).data()!
    const storeDocB = (await firestore().collection('items').doc(storeB!).get()).data()!
    extraA = `${storeA!}z`
    extraB = `${storeB!}z`
    await firestore().collection('items').doc(extraA).set(storeDocA)
    await firestore().collection('items').doc(extraB).set(storeDocB)
    await expect
      .poll(
        () =>
          lines.some(l => l.type == 'debug' && l.text.includes(`added hidden ${extraA}`)) &&
          lines.some(l => l.type == 'debug' && l.text.includes(`added hidden ${extraB}`)),
        { message: 'live page received both server-copied duplicate records', timeout: 30_000 }
      )
      .toBe(true)
    // change the second owner's store from the page so extraB now differs, then wait for both
    // server persistence and the page's own pending writes before reloading
    await page.evaluate(label => {
      void (window._item(label)!.global_store._dup = 'b2')
    }, LABEL_B)
    await expect
      .poll(
        async () => (await findStores(`global_store_${ownerB}`)).find(s => s.id == storeB)?.item?._dup ?? null,
        { message: 'storeB holds the updated value b2', timeout: 30_000 }
      )
      .toBe('b2')
    await expect
      .poll(
        () =>
          page.evaluate(
            label => window.__items.every(i => !i.saving) && !(window._item(label, true) as any)?.saving_global_store,
            LABEL_B
          ),
        { message: 'page finished saving local store change', timeout: 30_000 }
      )
      .toBe(true)
    await waitPageWrites()
    await expect.poll(authority, { timeout: 30_000 }).toBe(true)
    // delete the third owner server-side so /_gc has one startup orphan to preview and delete
    await firestore().collection('items').doc(ownerO!).delete()
    // reload: both duplicate warnings print (startup and quarantined report)
    const beforeReload = lines.length
    await page.reload()
    await waitForApp(page)
    await expect.poll(authority, { timeout: 30_000 }).toBe(true)
    markers.push(await takenIn([page], '#e2e_gc_dup_reloaded'))
    const reloadWarns = () => lines.slice(beforeReload).filter(l => l.type == 'warning')
    const startupExpected: [string, string, string][] = [
      ['found invalid hidden item under duplicate name', ownerA!, extraA!],
      ['found invalid hidden item under duplicate name', ownerB!, extraB!],
      ['found invalid hidden global_store_* item associated with missing/deleted item', ownerO!, storeO!],
    ]
    await expect
      .poll(
        () =>
          startupExpected.every(([reason, owner, id]) =>
            reloadWarns().some(
              l => l.text.includes(reason) && l.text.includes(`global_store_${owner}`) && l.text.includes(id)
            )
          ),
        { message: 'reload prints startup duplicate and orphan warnings', timeout: 15_000 }
      )
      .toBe(true)
    // startup warnings must pass ONLY (reason, name, id) and never the decrypted wrapper object
    for (const [reason, owner, id] of startupExpected) {
      const match = reloadWarns().find(
        l => l.text.includes(reason) && l.text.includes(`global_store_${owner}`) && l.text.includes(id)
      )
      expect(match, `startup warning for ${id}`).toBeTruthy()
      expect(match!.argCount, `startup warning for ${id} passes 3 args (no wrapper)`).toBe(3)
      expect(await match!.args!, `startup warning args for ${id}`).toEqual([reason, `global_store_${owner}`, id])
    }
    for (const w of reloadWarns()) {
      const resolved = await w.args!
      const serialized = JSON.stringify(resolved)
      expect(resolved.every(a => typeof a == 'string'), `reload warning args are strings: ${serialized}`).toBe(true)
      expect(serialized, 'reload warning carries no decrypted store payload').not.toContain('_dup')
    }
    await expect
      .poll(
        () =>
          reloadWarns().some(
            l =>
              l.text.includes('invalid hidden record(s) reported and quarantined') &&
              l.text.includes(`duplicate global_store_${ownerA} (${extraA})`) &&
              l.text.includes(`duplicate global_store_${ownerB} (${extraB})`)
          ),
        { message: 'reload reporter warns and quarantines both duplicate records', timeout: 15_000 }
      )
      .toBe(true)
    // first /_gc: modal shows the orphan and names both duplicates in its trailing paragraph
    const firstResult = page.evaluate(
      async () => await (window._create('/_gc', { command: true, return_alerts: true }) as any)
    )
    const modal = page.locator('.modal')
    await expect(modal.getByText(/Permanently delete \d+ orphaned hidden store record\(s\)\?/)).toBeVisible({
      timeout: 30_000,
    })
    await expect(modal.locator('p').filter({ hasText: storeO! }).first()).toBeVisible()
    const dupParagraph = modal.locator('p').last()
    const dupText = await dupParagraph.innerText()
    expect(dupText, 'modal ends with duplicate not-deleted paragraph').toContain(
      'Not deleted: 2 duplicate hidden record(s):'
    )
    expect(dupText, 'pair A named as identical with recent-window reason').toContain(
      `global_store_${ownerA} (${extraA}, smallest id: ${storeA}, identical; seen in the last 5 minutes:`
    )
    expect(dupText, 'recent-window reason advises reload and retry time').toMatch(
      /: if open, reload; then run \/_gc again after \d{2}:\d{2}\)/
    )
    expect(dupText, 'pair B named as differs with its smallest id').toContain(
      `global_store_${ownerB} (${extraB}, smallest id: ${storeB}, differs)`
    )
    expect(dupText, 'wording never claims a record is in use').not.toContain('in use')
    await modal.getByText('Delete', { exact: true }).click()
    const summary = String(await firstResult)
    const split = summary.match(/deleted (\d+) of (\d+) previewed/)
    expect(split, `summary shape: ${summary}`).toBeTruthy()
    expect(+split![1], `all previewed orphans deleted: ${summary}`).toBe(+split![2])
    expect(+split![1], `at least this row's orphan deleted: ${summary}`).toBeGreaterThanOrEqual(1)
    expect(summary, `two duplicates reported left alone: ${summary}`).toContain('left 2 duplicate(s) alone')
    expect(summary, `no skipped: ${summary}`).not.toContain('skipped')
    expect(summary, `no failures: ${summary}`).not.toContain('FAILED')
    const status = (id: string) =>
      fetch(`http://localhost:8080/v1/projects/${laneProjectId()}/databases/(default)/documents/items/${id}`, {
        headers: { Authorization: 'Bearer owner' },
      }).then(r => r.status)
    await expect.poll(() => status(storeO!), { message: 'orphan store durably deleted', timeout: 30_000 }).toBe(404)
    for (const [label, id] of [
      ['storeA', storeA!],
      ['extraA', extraA!],
      ['storeB', storeB!],
      ['extraB', extraB!],
    ]) {
      expect(await status(id), `${label} remains untouched (200)`).toBe(200)
    }
    // second /_gc: no orphans remain, so no modal opens and the alert names both duplicates. the
    // orphan's removal must have reached the page before authority is read: a cached revision or
    // a pending delivery could otherwise invalidate the second scan (review 1 of the change)
    await expect
      .poll(() => lines.some(l => l.type == 'debug' && l.text.includes(`removed hidden ${storeO}`)), {
        message: 'the page took in the removal of the orphan store',
        timeout: 30_000,
      })
      .toBe(true)
    await expect.poll(authority, { timeout: 30_000 }).toBe(true)
    const secondAlert = String(
      await page.evaluate(async () => await (window._create('/_gc', { command: true, return_alerts: true }) as any))
    )
    expect(secondAlert, 'no-orphan alert prefix').toContain(
      '/_gc: no eligible orphaned hidden store records found; not deleted: 2 duplicate hidden record(s):'
    )
    expect(secondAlert, 'no-orphan alert names identical pair A with recent-window reason').toContain(
      `\`global_store_${ownerA}\` (${extraA}, smallest id: ${storeA}, identical; seen in the last 5 minutes:`
    )
    expect(secondAlert, 'no-orphan alert recent-window reason advises reload and retry time').toMatch(
      /: if open, reload; then run \/_gc again after \d{2}:\d{2}\)/
    )
    expect(secondAlert, 'no-orphan alert names differing pair B').toContain(
      `\`global_store_${ownerB}\` (${extraB}, smallest id: ${storeB}, differs)`
    )
    expect(secondAlert, 'alert wording never claims a record is in use').not.toContain('in use')
  } finally {
    ownerA ??= await savedId(page, LABEL_A).catch(() => null)
    ownerB ??= await savedId(page, LABEL_B).catch(() => null)
    ownerO ??= await savedId(page, LABEL_O).catch(() => null)
    const ids = new Set<string>()
    for (const id of [ownerA, ownerB, ownerO, storeA, storeB, storeO, extraA, extraB, ...markers])
      if (id) ids.add(id)
    for (const owner of [ownerA, ownerB, ownerO]) {
      if (!owner) continue
      for (const s of await findStores(`global_store_${owner}`).catch(() => [])) ids.add(s.id)
    }
    for (const id of ids) {
      await firestore()
        .collection('items')
        .doc(id)
        .delete()
        .catch(() => {
          cleanupErrors++
        })
    }
  }
  expect(cleanupErrors, 'server-side cleanup deleted every fixture without refusal').toBe(0)
})

test('/_gc deletes identical duplicate extras after window checks, skips mid-confirm new-window and mid-commit kept-changed copies, scrolls in a short viewport with literal device labels, and keeps the live store quiet', async ({
  page,
}) => {
  // identical duplicate removal with window net, preparation notice, scrolling confirmation and
  // literal device labels (design §9 of notes/design/mind_page_hidden_gc.md in the vault): four
  // owners stay present, each with an identical server-side copy under a larger id and fixed past
  // write times on both copies hours before any test page started:
  // - I: identical, with an older hint instance whose device label holds HTML/Markdown punctuation
  //   `<laptop> *a* \`b\` [c]` -> listed literally in preview, confirmed in a short (320px) viewport
  //   with a fast Delete click timeout, durably deleted (404), keptI 200, materialized store intact,
  //   later save lands on keptI, no unexpected warnings, quiet reload
  // - D: identical, listed as a preview target with no hint window -> while the confirmation modal
  //   is open, a server-side instance record relevant ONLY to D is written -> second look skips D
  //   (both records stay 200)
  // - R: identical, with a recent instance (`<desktop> *r*`) -> kept in Not deleted with
  //   `seen in the last 5 minutes:` and retry time, both records 200
  // - K: identical, previewed as target -> documents:commit held by exact document path while keptK
  //   changes server-side -> retry revalidates and extraK survives (200)
  await withSecret(page)
  await loadUser(page, ALICE)
  await waitForApp(page)
  // register WebChannel POST isolation ONCE for the page (persists across reloads)
  await isolateEmulatorWebChannelPosts(page)
  const authority = () => page.evaluate(() => (window as any).__hiddenAuthoritative)
  const waitPageWrites = async () => {
    await page.evaluate(async () => {
      const { getFirestore, waitForPendingWrites } = window.firebase.firestore as any
      await waitForPendingWrites(getFirestore(window.firebase))
    })
  }
  await expect.poll(authority, { timeout: 15_000 }).toBe(true)
  // cleanup scope opens BEFORE the first fixture creation (reviews 130-132; docs/mind_page_testing.md)
  const LABEL_I = '#e2e_gc_dup_rm_i'
  const LABEL_R = '#e2e_gc_dup_rm_r'
  const LABEL_D = '#e2e_gc_dup_rm_d'
  const LABEL_K = '#e2e_gc_dup_rm_k'
  let ownerI: string | null = null
  let ownerR: string | null = null
  let ownerD: string | null = null
  let ownerK: string | null = null
  let keptI: string | null = null
  let keptR: string | null = null
  let keptD: string | null = null
  let keptK: string | null = null
  let extraI: string | null = null
  let extraR: string | null = null
  let extraD: string | null = null
  let extraK: string | null = null
  const MIN = 60 * 1000
  const HOUR = 60 * MIN
  const baseNow = Date.now()
  // 1-2h spacing gives >=30m margin between every pair's relevance window: instRecentR (started
  // at timeR - 20m = -4h20m) is well after timeD + START_MARGIN (-4h50m), so it is relevant ONLY
  // to R; instMidD (started at timeD - 20m = -5h20m, last seen timeD + 2m = -4h58m) is well after
  // timeK + START_MARGIN (-5h50m) and well before timeR - ALIVE_MARGIN (-4h05m), so it is relevant
  // ONLY to D. every real instance record written by this test or earlier serial rows started hours
  // after all four pairs
  const timeI = baseNow - 8 * HOUR
  const timeK = baseNow - 6 * HOUR
  const timeD = baseNow - 5 * HOUR
  const timeR = baseNow - 4 * HOUR
  const instHintI = `${ALICE.uid}-${timeI - 20 * MIN}`
  const instRecentR = `${ALICE.uid}-${timeR - 20 * MIN}`
  const instMidD = `${ALICE.uid}-${timeD - 20 * MIN}`
  const DEVICE_HINT_I = '<laptop> *a* `b` [c]'
  const DEVICE_RECENT_R = '<desktop> *r*'
  const origViewport = page.viewportSize()
  const markers: string[] = []
  let cleanupErrors = 0
  let commitKArmed = false
  let commitKHeld = false
  let releaseCommitK!: () => void
  const commitKGate = new Promise<void>(resolve => (releaseCommitK = resolve))
  const isExactDeleteCommit = (body: string, id: string): boolean => {
    try {
      const parsed = JSON.parse(body)
      return (
        Array.isArray(parsed?.writes) &&
        parsed.writes.some((w: any) => typeof w?.delete == 'string' && w.delete.endsWith(`/documents/items/${id}`))
      )
    } catch {
      return body.includes(`/documents/items/${id}"`)
    }
  }
  const holdCommitK = async (route: Parameters<Parameters<typeof page.route>[1]>[0]) => {
    const req = route.request()
    const body = req.postData() ?? ''
    if (commitKArmed && extraK && req.method() == 'POST' && isExactDeleteCommit(body, extraK)) {
      commitKArmed = false
      commitKHeld = true
      await commitKGate
    }
    await route.continue().catch(() => {})
  }
  const lines: { type: string; text: string }[] = []
  page.on('console', m => void lines.push({ type: m.type(), text: m.text() }))
  try {
    await page.evaluate(
      ([i, r, d, k]) => {
        void window._create(`${i} dup rm i`)
        void window._create(`${r} dup rm r`)
        void window._create(`${d} dup rm d`)
        void window._create(`${k} dup rm k`)
      },
      [LABEL_I, LABEL_R, LABEL_D, LABEL_K]
    )
    await expect.poll(async () => (ownerI = await savedId(page, LABEL_I)), { timeout: 30_000 }).toBeTruthy()
    await expect.poll(async () => (ownerR = await savedId(page, LABEL_R)), { timeout: 30_000 }).toBeTruthy()
    await expect.poll(async () => (ownerD = await savedId(page, LABEL_D)), { timeout: 30_000 }).toBeTruthy()
    await expect.poll(async () => (ownerK = await savedId(page, LABEL_K)), { timeout: 30_000 }).toBeTruthy()
    // write initial stores; K starts at 'k2' to capture a genuine encrypted alternate payload for
    // the mid-commit server-side change, then returns to 'k1' before duplicating
    await page.evaluate(
      ([i, r, d, k]) => {
        void (window._item(i)!.global_store._dup = 'i1')
        void (window._item(r)!.global_store._dup = 'r1')
        void (window._item(d)!.global_store._dup = 'd1')
        void (window._item(k)!.global_store._dup = 'k2')
      },
      [LABEL_I, LABEL_R, LABEL_D, LABEL_K]
    )
    await expect.poll(async () => (keptI = await findStoreDoc(`global_store_${ownerI}`)), { timeout: 30_000 }).not.toBeNull()
    await expect.poll(async () => (keptR = await findStoreDoc(`global_store_${ownerR}`)), { timeout: 30_000 }).not.toBeNull()
    await expect.poll(async () => (keptD = await findStoreDoc(`global_store_${ownerD}`)), { timeout: 30_000 }).not.toBeNull()
    await expect.poll(async () => (keptK = await findStoreDoc(`global_store_${ownerK}`)), { timeout: 30_000 }).not.toBeNull()
    await expect
      .poll(async () => (await findStores(`global_store_${ownerK}`)).find(s => s.id == keptK)?.item?._dup ?? null, {
        timeout: 30_000,
      })
      .toBe('k2')
    const keptDocK_v2 = (await firestore().collection('items').doc(keptK!).get()).data()!
    await page.evaluate(label => {
      void (window._item(label)!.global_store._dup = 'k1')
    }, LABEL_K)
    await expect
      .poll(async () => (await findStores(`global_store_${ownerK}`)).find(s => s.id == keptK)?.item?._dup ?? null, {
        timeout: 30_000,
      })
      .toBe('k1')
    await expect
      .poll(
        () =>
          page.evaluate(
            labels =>
              window.__items.every(i => !i.saving) &&
              labels.every(l => !(window._item(l, true) as any)?.saving_global_store),
            [LABEL_I, LABEL_R, LABEL_D, LABEL_K]
          ),
        { message: 'page finished saving local store changes', timeout: 30_000 }
      )
      .toBe(true)
    await waitPageWrites()
    await expect.poll(authority, { timeout: 30_000 }).toBe(true)
    // stamp fixed past write times on BOTH kept and extra copies so max(row.time, kept.time) is
    // hours before any test page started
    const keptDocI = (await firestore().collection('items').doc(keptI!).get()).data()!
    const keptDocR = (await firestore().collection('items').doc(keptR!).get()).data()!
    const keptDocD = (await firestore().collection('items').doc(keptD!).get()).data()!
    const keptDocK = (await firestore().collection('items').doc(keptK!).get()).data()!
    extraI = `${keptI!}z`
    extraR = `${keptR!}z`
    extraD = `${keptD!}z`
    extraK = `${keptK!}z`
    await firestore().collection('items').doc(keptI!).set({ ...keptDocI, time: timeI })
    await firestore().collection('items').doc(extraI).set({ ...keptDocI, time: timeI })
    await firestore().collection('items').doc(keptR!).set({ ...keptDocR, time: timeR })
    await firestore().collection('items').doc(extraR).set({ ...keptDocR, time: timeR })
    await firestore().collection('items').doc(keptD!).set({ ...keptDocD, time: timeD })
    await firestore().collection('items').doc(extraD).set({ ...keptDocD, time: timeD })
    await firestore().collection('items').doc(keptK!).set({ ...keptDocK, time: timeK })
    await firestore().collection('items').doc(extraK).set({ ...keptDocK, time: timeK })
    // write server-side instance fixtures with HTML/Markdown punctuation in device labels
    await firestore().collection('instances').doc(instHintI).set({
      user: ALICE.uid,
      init_time: timeI - 20 * MIN,
      update_time: timeI + 2 * MIN,
      device_name: DEVICE_HINT_I,
    })
    await firestore().collection('instances').doc(instRecentR).set({
      user: ALICE.uid,
      init_time: timeR - 20 * MIN,
      update_time: Date.now(),
      device_name: DEVICE_RECENT_R,
    })
    await expect
      .poll(
        () =>
          [extraI!, extraR!, extraD!, extraK!].every(id =>
            lines.some(l => l.type == 'debug' && l.text.includes(`added hidden ${id}`))
          ),
        { message: 'live page received all four server-copied extra records', timeout: 30_000 }
      )
      .toBe(true)
    // reload so all four duplicate warnings print and quarantine runs on a clean full load
    const beforeReload = lines.length
    await page.reload()
    await waitForApp(page)
    await expect.poll(authority, { timeout: 30_000 }).toBe(true)
    markers.push(await takenIn([page], '#e2e_gc_dup_rm_reloaded'))
    const reloadWarns = () => lines.slice(beforeReload).filter(l => l.type == 'warning')
    await expect
      .poll(
        () =>
          [
            [ownerI!, extraI!],
            [ownerR!, extraR!],
            [ownerD!, extraD!],
            [ownerK!, extraK!],
          ].every(([owner, extra]) =>
            reloadWarns().some(
              l =>
                l.text.includes('found invalid hidden item under duplicate name') &&
                l.text.includes(`global_store_${owner}`) &&
                l.text.includes(extra)
            )
          ),
        { message: 'reload prints startup duplicate warnings for all four pairs', timeout: 15_000 }
      )
      .toBe(true)
    await expect
      .poll(
        () =>
          reloadWarns().some(
            l =>
              l.text.includes('invalid hidden record(s) reported and quarantined') &&
              l.text.includes(`duplicate global_store_${ownerI} (${extraI})`) &&
              l.text.includes(`duplicate global_store_${ownerR} (${extraR})`) &&
              l.text.includes(`duplicate global_store_${ownerD} (${extraD})`) &&
              l.text.includes(`duplicate global_store_${ownerK} (${extraK})`)
          ),
        { message: 'reload reporter warns and quarantines all four duplicate extras', timeout: 15_000 }
      )
      .toBe(true)
    // materialize pair I's store BEFORE confirming so post-delete check tests live state, not lazy init
    expect(
      await page.evaluate(label => window._item(label)!.global_store._dup, LABEL_I),
      'pair I store materialized before /_gc'
    ).toBe('i1')
    // shrink viewport height so the confirmation modal MUST scroll to reach Delete
    await page.setViewportSize({ width: 1280, height: 320 })
    await page.route(/\/documents:commit/, holdCommitK)
    // /_gc preview: I, D, K are targets; hint window for I shows literal punctuation; safety-net
    // preparation paragraph appears; R is in Not deleted with literal punctuation and retry time
    const gcResult = page.evaluate(
      async () => await (window._create('/_gc', { command: true, return_alerts: true }) as any)
    )
    const modal = page.locator('.modal')
    await expect(
      modal.getByText('Permanently delete 3 identical duplicate hidden record(s)? The smallest id of each name is kept.')
    ).toBeVisible({ timeout: 30_000 })
    const modalMetrics = await modal.evaluate(el => ({
      height: el.getBoundingClientRect().height,
      clientHeight: el.clientHeight,
      scrollHeight: el.scrollHeight,
    }))
    expect(modalMetrics.height, 'modal height stays bounded inside 320px viewport').toBeLessThanOrEqual(320)
    expect(modalMetrics.scrollHeight, 'modal overflows and scrolls in 320px viewport').toBeGreaterThan(
      modalMetrics.clientHeight
    )
    const modalText = await modal.innerText()
    expect(modalText, 'targets list names pair I with kept id').toContain(
      `global_store_${ownerI} (${extraI}, keeping ${keptI})`
    )
    expect(modalText, 'targets list names pair D with kept id').toContain(
      `global_store_${ownerD} (${extraD}, keeping ${keptD})`
    )
    expect(modalText, 'targets list names pair K with kept id').toContain(
      `global_store_${ownerK} (${extraK}, keeping ${keptK})`
    )
    const hintParagraph = modal
      .locator('p')
      .filter({ hasText: 'Older window records to check for unsent changes:' })
    await expect(hintParagraph).toBeVisible()
    const hintText = await hintParagraph.innerText()
    expect(hintText, 'hint device label with HTML/Markdown punctuation renders literally').toContain(DEVICE_HINT_I)
    expect(hintText, 'recent window is not in hint list').not.toContain(DEVICE_RECENT_R)
    expect(modalText, 'confirmation omits old "Your Delete says they are closed" phrasing').not.toContain(
      'Your Delete says'
    )
    expect(modalText, 'confirmation carries the exact safety-net preparation paragraph').toContain(
      'This check can miss a window. Deleting a copy can leave its store empty in another window until reload. ' +
        'Unsent edits can be lost even from a closed browser profile. Before Delete, pause edits and other writers. ' +
        'Open MindPage online with this account in every browser profile you use on each device. Wait for all saves to ' +
        'reach the server. Close the other windows, reload this one and wait for current server data. If you skipped a ' +
        'step or are unsure, cancel.'
    )
    const notDeletedParagraph = modal.locator('p').last()
    const notDeletedText = await notDeletedParagraph.innerText()
    expect(notDeletedText, 'Not deleted paragraph counts R alone').toContain('Not deleted: 1 duplicate hidden record(s):')
    expect(notDeletedText, 'R kept as seen in last 5 minutes with literal device label').toContain(
      `global_store_${ownerR} (${extraR}, smallest id: ${keptR}, identical; seen in the last 5 minutes: ${DEVICE_RECENT_R} (started`
    )
    expect(notDeletedText, 'R reason includes last seen and retry-after time').toMatch(
      /last seen \d{4}-\d{2}-\d{2} \d{2}:\d{2}\): if open, reload; then run \/_gc again after \d{2}:\d{2}\)/
    )
    expect(notDeletedText, 'targets I, D, K are not in Not deleted').not.toContain(extraI!)
    expect(notDeletedText, 'targets I, D, K are not in Not deleted').not.toContain(extraD!)
    expect(notDeletedText, 'targets I, D, K are not in Not deleted').not.toContain(extraK!)
    expect(modalText, 'modal never claims a record is in use').not.toContain('in use')
    // while the confirmation is open, write a server-side instance record relevant ONLY to D so
    // the second look must skip D (proving execution re-reads instances and checks hint coverage)
    await firestore().collection('instances').doc(instMidD).set({
      user: ALICE.uid,
      init_time: timeD - 20 * MIN,
      update_time: timeD + 2 * MIN,
      device_name: 'e2e-mid-confirm-D',
    })
    // arm the held documents:commit for K, then click Delete with a short local timeout so a
    // clipped button fails fast
    const removalFrom = lines.length
    commitKArmed = true
    await modal.getByText('Delete', { exact: true }).click({ timeout: 5_000 })
    if (origViewport) await page.setViewportSize(origViewport)
    await expect
      .poll(() => commitKHeld, { message: 'K transaction documents:commit held by exact document path', timeout: 30_000 })
      .toBe(true)
    // change K's kept record server-side to genuine alternate ciphertext while commit is held, then release
    await firestore().collection('items').doc(keptK!).set(keptDocK_v2)
    releaseCommitK()
    await page.unroute(/\/documents:commit/, holdCommitK)
    const summary = String(await gcResult)
    expect(summary, `summary reports 1 of 3 deleted: ${summary}`).toContain('/_gc: deleted 1 of 3 previewed')
    expect(summary, `summary reports D and K skipped: ${summary}`).toContain('skipped 2 revalidated')
    expect(summary, `summary reports R left alone: ${summary}`).toContain('left 1 duplicate(s) alone')
    expect(summary, `no failures: ${summary}`).not.toContain('FAILED')
    // durable server state checks
    const status = (id: string) =>
      fetch(`http://localhost:8080/v1/projects/${laneProjectId()}/databases/(default)/documents/items/${id}`, {
        headers: { Authorization: 'Bearer owner' },
      }).then(r => r.status)
    await expect.poll(() => status(extraI!), { message: 'I extra durably deleted (404)', timeout: 30_000 }).toBe(404)
    for (const [label, id] of [
      ['keptI', keptI!],
      ['keptR', keptR!],
      ['extraR', extraR!],
      ['keptD', keptD!],
      ['extraD', extraD!],
      ['keptK', keptK!],
      ['extraK', extraK!],
    ]) {
      expect(await status(id), `${label} remains 200`).toBe(200)
    }
    const storesK = await findStores(`global_store_${ownerK}`)
    expect(storesK.find(s => s.id == keptK)?.item?._dup, 'keptK holds updated k2').toBe('k2')
    expect(storesK.find(s => s.id == extraK)?.item?._dup, 'extraK survived with k1').toBe('k1')
    // deleting page takes in removal of extraI quietly with I's store intact and saving to keptI
    await expect
      .poll(() => lines.slice(removalFrom).some(l => l.type == 'debug' && l.text.includes(`removed hidden ${extraI}`)), {
        message: 'deleting page took in removal of extraI',
        timeout: 30_000,
      })
      .toBe(true)
    markers.push(await takenIn([page], '#e2e_gc_dup_rm_after'))
    expect(
      await page.evaluate(label => (window._item(label, true) as any)?._global_store?._dup ?? null, LABEL_I),
      'pair I materialized global_store in page still holds i1'
    ).toBe('i1')
    const isDeliberateKContention = (l: { type: string; text: string }) =>
      (l.type == 'warning' &&
        l.text.includes("RestConnection RPC 'Commit'") &&
        l.text.includes('failed-precondition') &&
        l.text.includes(extraK!)) ||
      (l.type == 'error' &&
        l.text == 'Failed to load resource: the server responded with a status of 400 (Bad Request)')
    const removalAlerts = lines
      .slice(removalFrom)
      .filter(
        l =>
          ['warning', 'error'].includes(l.type) &&
          !l.text.startsWith('/_gc: deleted ') &&
          !l.text.includes('hidden-index authority revoked: cached revision') &&
          !isDeliberateKContention(l)
      )
      .map(l => `${l.type}: ${l.text}`)
    expect(removalAlerts, 'no unexpected warnings or errors over extraI removal').toEqual([])
    expect(
      lines.slice(removalFrom).filter(l => l.type == 'error' && l.text.includes('status of 400')).length,
      'at most the one 400 from the deliberate held-commit contention on K'
    ).toBeLessThanOrEqual(1)
    await page.evaluate(label => {
      void (window._item(label)!.global_store._dup = 'i2')
    }, LABEL_I)
    await expect
      .poll(async () => (await findStores(`global_store_${ownerI}`)).find(s => s.id == keptI)?.item?._dup ?? null, {
        message: 'save after extraI removal lands on keptI',
        timeout: 30_000,
      })
      .toBe('i2')
    expect(
      (await findStores(`global_store_${ownerI}`)).map(s => s.id),
      'only keptI holds global_store_<ownerI> after save'
    ).toEqual([keptI])
    await expect
      .poll(
        () =>
          page.evaluate(
            label => window.__items.every(i => !i.saving) && !(window._item(label, true) as any)?.saving_global_store,
            LABEL_I
          ),
        { message: 'page finished saving i2', timeout: 30_000 }
      )
      .toBe(true)
    await waitPageWrites()
    await expect.poll(authority, { timeout: 30_000 }).toBe(true)
    // reload: no duplicate warning names pair I, while R, D and K still warn
    const beforeSecondReload = lines.length
    await page.reload()
    await waitForApp(page)
    await expect.poll(authority, { timeout: 30_000 }).toBe(true)
    markers.push(await takenIn([page], '#e2e_gc_dup_rm_after_reload'))
    const secondReloadWarns = lines.slice(beforeSecondReload).filter(l => l.type == 'warning')
    const pairIWarns = secondReloadWarns
      .filter(
        l =>
          (l.text.includes('duplicate') || l.text.includes('invalid hidden')) &&
          (l.text.includes(`global_store_${ownerI}`) || l.text.includes(keptI!) || l.text.includes(extraI!))
      )
      .map(l => l.text)
    expect(pairIWarns, 'reload prints no duplicate warning naming pair I').toEqual([])
    for (const [label, owner, extra] of [
      ['R', ownerR!, extraR!],
      ['D', ownerD!, extraD!],
      ['K', ownerK!, extraK!],
    ]) {
      expect(
        secondReloadWarns.some(
          l =>
            l.text.includes('found invalid hidden item under duplicate name') &&
            l.text.includes(`global_store_${owner}`) &&
            l.text.includes(extra)
        ),
        `reload still prints startup duplicate warning for pair ${label}`
      ).toBe(true)
    }
  } finally {
    if (origViewport) await page.setViewportSize(origViewport).catch(() => {})
    commitKArmed = false
    releaseCommitK()
    await page.unroute(/\/documents:commit/, holdCommitK).catch(() => {})
    ownerI ??= await savedId(page, LABEL_I).catch(() => null)
    ownerR ??= await savedId(page, LABEL_R).catch(() => null)
    ownerD ??= await savedId(page, LABEL_D).catch(() => null)
    ownerK ??= await savedId(page, LABEL_K).catch(() => null)
    const ids = new Set<string>()
    for (const id of [
      ownerI,
      ownerR,
      ownerD,
      ownerK,
      keptI,
      keptR,
      keptD,
      keptK,
      extraI,
      extraR,
      extraD,
      extraK,
      ...markers,
    ])
      if (id) ids.add(id)
    for (const owner of [ownerI, ownerR, ownerD, ownerK]) {
      if (!owner) continue
      for (const s of await findStores(`global_store_${owner}`).catch(() => [])) ids.add(s.id)
    }
    for (const id of ids) {
      await firestore()
        .collection('items')
        .doc(id)
        .delete()
        .catch(() => {
          cleanupErrors++
        })
    }
    for (const instId of [instHintI, instRecentR, instMidD]) {
      await firestore()
        .collection('instances')
        .doc(instId)
        .delete()
        .catch(() => {
          cleanupErrors++
        })
    }
  }
  expect(cleanupErrors, 'server-side cleanup deleted every fixture without refusal').toBe(0)
})

test('/device names this browser profile for the instances listing, in every open tab, at once and across a reload', async ({ page }) => {
  // the instance record's device_name (the #status item shows it in place of the public ip): set
  // with /device per browser profile (localStorage, shared by every tab of the origin), re-read at
  // every instance publication and republished at once by the issuing tab and, through the storage
  // event, by its sibling tabs (review 4 B1: a sibling's cached record must not keep the old
  // name); a reload keeps it; /device without a name clears it. The records are found in the
  // instances listing by each tab's init time (the listener includes the tab's own writes before
  // they sync); a missing record is reported, never read as a cleared name
  await withSecret(page)
  await loadUser(page, ALICE)
  await waitForApp(page)
  const sibling = await page.context().newPage() // a second tab of the same profile, open BEFORE the naming
  try {
    await sibling.goto('/')
    await waitForApp(sibling)
    const siblingInit = await sibling.evaluate(() => window._init_time)
    const named = (init: number) =>
      page.evaluate(init => {
        const record = ((window as any)._instances as any[]).find(i => i.init_time === init)
        return record === undefined ? 'no record' : record.device_name
      }, init)
    const own = () => page.evaluate(() => window._init_time).then(named)
    const other = () => named(siblingInit)
    const device = (text: string) =>
      page.evaluate(async text => await (window._create(text, { command: true, return_alerts: true }) as any), text)
    await expect.poll(other, { message: 'the sibling publishes a nameless record', timeout: 30_000 }).toBeNull()
    expect(await device('/device e2e laptop'), 'the command returns no alert').toBeFalsy()
    expect(await page.evaluate(() => localStorage.getItem('mindpage_device_name'))).toBe('e2e laptop')
    await expect.poll(own, { message: 'the own record carries the name', timeout: 30_000 }).toBe('e2e laptop')
    await expect.poll(other, { message: 'the sibling republishes with the name (the storage event)', timeout: 30_000 }).toBe('e2e laptop')
    expect(await device('/device e2e desk'), 'a rename returns no alert').toBeFalsy()
    await expect.poll(own, { message: 'the own record renamed', timeout: 30_000 }).toBe('e2e desk')
    await expect.poll(other, { message: 'the sibling renamed', timeout: 30_000 }).toBe('e2e desk')
    await page.reload()
    await waitForApp(page)
    await expect.poll(own, { message: 'the name survives a reload', timeout: 30_000 }).toBe('e2e desk')
    expect(await device('/device'), 'clearing returns no alert').toBeFalsy()
    expect(await page.evaluate(() => localStorage.getItem('mindpage_device_name'))).toBeNull()
    await expect.poll(own, { message: 'the own record is republished without a name', timeout: 30_000 }).toBeNull()
    await expect.poll(other, { message: 'the sibling republishes without a name', timeout: 30_000 }).toBeNull()
  } finally {
    await sibling.close()
  }
})

// gives each tab's reporter of invalid hidden records one more run: a plaintext marker item is
// written behind the app (an arriving item requests the report), and each tab must show the
// marker and then have a usable index. that is ALL it shows: not that a tab applied any earlier
// change of the server (a second tab of a profile was seen with a removed store still held past
// its marker), so a row that needs a removal applied asserts that removal itself (tookIn below).
// resolves to the marker's document id, for the caller's cleanup
async function takenIn(tabs: Page[], label: string) {
  const marker = firestore().collection('items').doc()
  await marker.set({ user: ALICE.uid, time: Date.now(), text: `${label} marker`, attr: null })
  for (const tab of tabs) {
    await expect.poll(() => tab.evaluate(label => !!window._item(label, true), label), { timeout: 30_000 }).toBe(true)
    await expect.poll(() => tab.evaluate(() => (window as any).__hiddenAuthoritative), { timeout: 30_000 }).toBe(true)
  }
  return marker.id
}

test('an item deleted in this tab takes its store with it, with no warning of the store here and no word of its removal in another client; a refused delete and an owed save leave the store, reported then; unusable authority only delays it, and a delayed cascade keeps to the record it saw', async ({ page, browser }) => {
  // deleteItem's store cascade (design notes/design/mind_page_hidden_gc.md §5 in the vault): once
  // the server has an item's delete, the tab deletes its global_store_<id> through /_gc's
  // exact-identity transaction. the store's name is in flight until that cascade has its last
  // word and the reporter leaves it out, so a store that goes with its item is never announced
  // and one that stays is reported then, the cascade giving its reason at debug (a refused
  // owner delete never cascades: its error is all that is logged before the report). each
  // phase holds every other condition true (a usable index, a settled store), so that the one
  // it names is all that stands between the delete and the store
  await withSecret(page)
  await loadUser(page, ALICE)
  await waitForApp(page)
  await isolateEmulatorWebChannelPosts(page)
  const authority = () => page.evaluate(() => (window as any).__hiddenAuthoritative)
  const exists = async (id: string) => (await firestore().collection('items').doc(id).get()).exists
  const SINGLE = '#e2e_cascade_single'
  const TREE = '#e2e_cascade'
  const KIDS = [`${TREE}/a`, `${TREE}/b`]
  const REFUSED = '#e2e_cascade_refused'
  const OWED = '#e2e_cascade_owed'
  const BLIND = '#e2e_cascade_blind'
  const SWAPPED = '#e2e_cascade_swapped'
  const CORRUPT = 'e2e-cascade-corrupt'
  const labels = [SINGLE, TREE, ...KIDS, REFUSED, OWED, BLIND, SWAPPED]
  const owners: Record<string, string | null> = {}
  const stores: Record<string, string | null> = {}
  let replacement: string | null = null // the record written behind the app under SWAPPED's store name
  const name = (label: string) => `global_store_${owners[label]}`
  type Line = { type: string; text: string }
  const watch = (tab: Page) => {
    const log: Line[] = []
    tab.on('console', m => void log.push({ type: m.type(), text: m.text() }))
    return log
  }
  const lines = watch(page)
  // the reporter's warnings that name a label's store; what the cascade says of it, at debug;
  // the app's line for a removal a tab took in; the one warning that is the emulator's own
  const reports = (label: string) =>
    lines.filter(l => l.type == 'warning' && l.text.includes(`orphaned ${name(label)} (${stores[label]})`)).length
  const said = (label: string) =>
    lines.filter(l => l.type == 'debug' && l.text.startsWith(`hidden store ${name(label)} `)).map(l => l.text)
  const left = (label: string, why: string) => `hidden store ${name(label)} left for /_gc: ${why}`
  const deferred = (label: string, why: string) => `hidden store ${name(label)} deferred to the next authority grant: ${why}`
  const tookIn = (log: Line[], label: string) => log.some(l => l.type == 'debug' && l.text.includes(`removed hidden ${stores[label]}`))
  const CACHED = 'hidden-index authority revoked: cached revision'
  // a second client of the account for the first phase, with a cache and a connection of its
  // own. a second tab of THIS profile shares this tab's, and on the emulator it never took a
  // store's removal in: not within 30 s, and not with the server's next change either
  // (2026-11-17, twice), so it could witness nothing about that removal
  const elsewhere = await browser.newContext()
  const other = await elsewhere.newPage()
  const otherLines = watch(other)
  const markers: string[] = []
  try {
    await withSecret(other)
    await loadUser(other, ALICE)
    await waitForApp(other)
    await page.evaluate(labels => labels.forEach(label => void window._create(`${label} store owner`)), labels)
    for (const label of labels)
      await expect.poll(async () => (owners[label] = await savedId(page, label)), { timeout: 30_000 }).toBeTruthy()
    await page.evaluate(labels => labels.forEach(label => void (window._item(label)!.global_store._e2e = 1)), labels)
    for (const label of labels)
      await expect.poll(async () => (stores[label] = await findStoreDoc(name(label))), { timeout: 30_000 }).not.toBeNull()
    // the other client holds the first item's store too (read through the non-saving accessor)
    await expect
      .poll(() => other.evaluate(label => (window._item(label, true) as any)?._global_store?._e2e ?? null, SINGLE), {
        timeout: 30_000,
      })
      .toBe(1)
    await expect.poll(authority, { timeout: 30_000 }).toBe(true)

    // (1) A SINGLE DELETE takes its store with it and warns of nothing in this tab, where the
    // reporter leaves the store out while its cascade is in flight; and for the other client a
    // removed store whose item is gone is what a cascade leaves behind, not worth a line. (that
    // client did report the store as an orphan when the item's removal reached it, as it always
    // has.) the one warning left here is the emulator's way of delivering a remote delete: a
    // cached revision, which revokes authority until the next server revision and says so
    const quietFrom = lines.length
    expect(await page.evaluate(label => window._item(label)!.delete(false), SINGLE)).toBe(true)
    await expect
      .poll(() => exists(stores[SINGLE]!), { message: `the store of ${SINGLE} deleted with it`, timeout: 30_000 })
      .toBe(false)
    markers.push(await takenIn([page, other], '#e2e_cascade_seen'))
    expect([tookIn(lines, SINGLE), tookIn(otherLines, SINGLE)], 'both clients took the removal in').toEqual([true, true])
    expect(
      otherLines.filter(l => l.text.includes('missing local item for remote-removed')).map(l => l.text),
      'the other client says nothing of the removed store'
    ).toEqual([])
    expect(
      lines
        .slice(quietFrom)
        .filter(l => ['warning', 'error'].includes(l.type) && !l.text.includes(CACHED))
        .map(l => l.text),
      'a delete that cascades is quiet in its own tab'
    ).toEqual([])
    await elsewhere.close()

    // (2) A REFUSED OWNER DELETE NEVER CASCADES, and the store it leaves is reported when the
    // refusal ends its cascade, not at the delete: once by then (like any invalid record it is
    // named again at each later run of the reporter). the document is deleted first by a write
    // of this tab's own client behind the app (so its acknowledgment writes NoDocument to the
    // tab's cache, keeping the later rejected deletes out of limbo). because deleting a missing
    // document is now allowed for idempotent retries, we recreate that id under another user
    // once the first delete has been acknowledged and before the app's delete POST is forwarded,
    // so firestore.rules refuses the app's delete and a third delete queued behind it
    await expect.poll(authority, { timeout: 30_000 }).toBe(true)
    const refusedId = owners[REFUSED]!
    const deletePattern = new RegExp(`"delete"\\s*:\\s*"[^"]*/documents/items/${refusedId}"`, 'g')
    let sawFirstPost = false
    let firstPostDeletes = 0
    let recreated: Promise<void> | null = null
    const holdRefusedDelete = async (route: Parameters<Parameters<typeof page.route>[1]>[0]) => {
      const req = route.request()
      if (req.method() == 'POST') {
        let body = req.postData() ?? ''
        try {
          body = decodeURIComponent(body)
        } catch {}
        const matches = body.match(deletePattern)
        if (matches) {
          if (!sawFirstPost) {
            sawFirstPost = true
            firstPostDeletes = matches.length
          } else {
            recreated ??= (async () => {
              await expect
                .poll(() => page.evaluate(() => !!(window as any).__e2eFirstRefusedDone), { timeout: 30_000 })
                .toBe(true)
              await firestore()
                .collection('items')
                .doc(refusedId)
                .set({ user: 'other_e2e', text: 'foreign', time: Date.now(), attr: null })
            })()
            await recreated
          }
        }
      }
      await route.fallback()
    }
    const writeChannelPattern = /\/google\.firestore\.v1\.Firestore\/Write\/channel(?:\?|$)/
    await page.route(writeChannelPattern, holdRefusedDelete)
    let refusal: { deleted: boolean; gone: boolean; first: string; third: string }
    try {
      refusal = await page.evaluate(async label => {
        const { getFirestore, doc, deleteDoc } = window.firebase.firestore as any
        const item = window._item(label)!
        const ref = doc(getFirestore(window.firebase), 'items', item.saved_id)
        ;(window as any).__e2eFirstRefusedDone = false
        const first = deleteDoc(ref).then(
          () => {
            ;(window as any).__e2eFirstRefusedDone = true
            return 'deleted'
          },
          (e: any) => {
            ;(window as any).__e2eFirstRefusedDone = true
            return e.code
          }
        )
        const deleted = item.delete(false) // synchronous, as before: the item is gone when it returns
        const gone = !window._item(label, true)
        const third = await deleteDoc(ref).then(() => 'deleted', (e: any) => e.code)
        return { deleted, gone, first: await first, third }
      }, REFUSED)
    } finally {
      await page.unroute(writeChannelPattern, holdRefusedDelete)
    }
    expect(firstPostDeletes, 'first delete sent in its own Write POST before the app delete').toBe(1)
    expect(refusal).toEqual({ deleted: true, gone: true, first: 'deleted', third: 'permission-denied' })
    await expect
      .poll(async () => ({ kept: await exists(stores[REFUSED]!), reported: reports(REFUSED) }), {
        message: 'a refused delete leaves its store, reported once at the refusal',
        timeout: 30_000,
      })
      .toEqual({ kept: true, reported: 1 })

    // (3) SEVERAL ITEMS DELETED IN ONE TURN (a subtree: the children, then the item) each take
    // their own store, and the delete stays synchronous for its caller
    expect(await page.evaluate(label => window._item(label)!.delete_subtree(false), TREE)).toBe(true)
    for (const label of [TREE, ...KIDS]) {
      await expect.poll(() => exists(owners[label]!), { message: `${label} deleted`, timeout: 30_000 }).toBe(false)
      await expect
        .poll(() => exists(stores[label]!), { message: `the store of ${label} deleted with it`, timeout: 30_000 })
        .toBe(false)
    }
    // nothing of this phase is in flight when the next one starts: the tab took each removal in
    await expect
      .poll(() => [TREE, ...KIDS].every(label => tookIn(lines, label)), { timeout: 30_000 })
      .toBe(true)

    // (4) A STORE THIS TAB OWES A SAVE IS LEFT ALONE. the item is deleted in the turn its store
    // save is accepted, from the save task's own completion (an item's code deleting its item),
    // before that save's write can be issued (it is still to be encrypted): the owner delete is
    // acknowledged first, with the save still owed. a report is made inside that turn (the index
    // usable, the refused store to name) with the deleted item still on the eval stack, and the
    // delete returns all the same
    await expect.poll(authority, { timeout: 30_000 }).toBe(true)
    await page.evaluate(label => {
      const item = window._item(label)!
      const raw = (window.__items as any[]).find(i => i.id == item.id)
      item.global_store._owed = 1 // the saving accessor dispatches the save task
      raw.tasks.save_global_store._on_done = () => {
        const usable = (window as any).__hiddenAuthoritative
        ;(window as any).__e2e_owed = { usable, deleted: item.delete(false) }
      }
    }, OWED)
    await expect
      .poll(() => page.evaluate(() => (window as any).__e2e_owed ?? null), {
        message: "an item's own delete returns, the index usable",
        timeout: 30_000,
      })
      .toEqual({ usable: true, deleted: true })
    await expect
      .poll(() => said(OWED), { message: 'the owed store is left, and why', timeout: 30_000 })
      .toEqual([left(OWED, 'this tab owes it a save')])
    // ... reported at that last word of its cascade, not before it
    const at = (text: string) => lines.findIndex(l => l.text.includes(text))
    await expect
      .poll(() => reports(OWED), { message: 'the store an owed save keeps is reported', timeout: 30_000 })
      .toBeGreaterThan(0)
    expect(at(`orphaned ${name(OWED)} (`), 'and only once its cascade ended').toBeGreaterThan(at(left(OWED, 'this tab owes it a save')))
    // ... and the owed save then lands on that same document
    await expect
      .poll(
        async () => {
          const held = await findStore(name(OWED))
          return held && [held.id, held.item._owed]
        },
        { timeout: 30_000 }
      )
      .toEqual([stores[OWED], 1])
    // the owed-save cascade leaves no device note, so a later reload keeps that exact record and
    // its saved payload untouched on the server
    const noteAfterOwed = await readOwedNote(page)
    await page.reload()
    await waitForApp(page)
    await expect.poll(authority, { timeout: 30_000 }).toBe(true)
    markers.push(await takenIn([page], '#e2e_cascade_owed_reloaded'))
    expect(await findStore(name(OWED)), 'owed store and saved payload survive a reload').toEqual({
      id: stores[OWED],
      item: { _e2e: 1, _owed: 1 },
    })
    expect(noteAfterOwed, 'refused-delete and owed-save cascades leave no cleanup note').toEqual([])

    // (5) UNUSABLE AUTHORITY ONLY DELAYS THE CASCADE, AND A DELAYED ONE KEEPS TO THE RECORD IT
    // SAW: an undecryptable hidden change blocks the gate (as in the corrupt-change row above)
    // and two cascades wait for the next authority grant. behind the app another document then
    // takes one store's name (its record deleted, a new one written under the name), and the tab
    // takes both changes in, its index still blocked. at the grant the store whose record is
    // still the one first seen goes; under the other name the new record stays, the cascade
    // says why, and the reporter names it
    await firestore()
      .collection('items')
      .doc(CORRUPT)
      .set({ user: ALICE.uid, time: Date.now(), hidden: true, cipher: 'not decryptable' })
    await expect.poll(authority, { timeout: 30_000 }).toBe(false)
    expect(
      await page.evaluate(labels => labels.map(label => window._item(label)!.delete(false)), [BLIND, SWAPPED])
    ).toEqual([true, true])
    for (const label of [BLIND, SWAPPED])
      await expect
        .poll(() => said(label), { message: 'the cascade waits for the index, and says so', timeout: 30_000 })
        .toEqual([deferred(label, 'hidden-index authority is not usable')])
    expect(await exists(stores[BLIND]!), 'its store is still there meanwhile').toBe(true)
    const { encryptWithSecret } = await import('../../src/crypto.js')
    const envelope = JSON.stringify({
      hidden: true,
      attr: null,
      text: JSON.stringify({ name: name(SWAPPED), item: { _e2e: 2 } }),
    })
    await firestore().collection('items').doc(stores[SWAPPED]!).delete()
    const added = firestore().collection('items').doc()
    replacement = added.id
    await added.set({
      user: ALICE.uid,
      time: Date.now(),
      hidden: true,
      attr: null,
      text: null,
      cipher: await encryptWithSecret(envelope, secretFor(ALICE, PHRASE)),
    })
    await expect
      .poll(
        () => [tookIn(lines, SWAPPED), lines.some(l => l.type == 'debug' && l.text.includes(`added hidden ${added.id}`))],
        { message: 'the tab holds the other record under the name', timeout: 30_000 }
      )
      .toEqual([true, true])
    expect([await authority(), said(SWAPPED).length], 'its index still blocked, the cascade still waiting').toEqual([
      false,
      1,
    ])
    await firestore().collection('items').doc(CORRUPT).delete()
    await expect
      .poll(() => exists(stores[BLIND]!), { message: 'the store goes once authority is granted again', timeout: 30_000 })
      .toBe(false)
    const leftSwapped = left(SWAPPED, `another record holds the name (${added.id}, not ${stores[SWAPPED]})`)
    await expect
      .poll(async () => ({ kept: await exists(added.id), said: said(SWAPPED) }), {
        message: 'a cascade that waited deletes only the record it saw: another under the name stays, and why',
        timeout: 30_000,
      })
      .toEqual({ kept: true, said: [deferred(SWAPPED, 'hidden-index authority is not usable'), leftSwapped] })
    await expect
      .poll(
        () => lines.some(l => l.type == 'warning' && l.text.includes(`orphaned ${name(SWAPPED)} (${added.id})`)),
        { message: 'the record that stayed is reported', timeout: 30_000 }
      )
      .toBe(true)

    // one more report, after the tab took the last cascade's removal in: the stores that were
    // left are still there, and nothing was ever reported of a store that went with its item
    await expect.poll(() => tookIn(lines, BLIND), { message: 'the tab took the last removal in', timeout: 30_000 }).toBe(true)
    markers.push(await takenIn([page], '#e2e_cascade_done'))
    expect(await exists(owners[REFUSED]!), `${REFUSED} kept after refused delete`).toBe(true)
    expect(await exists(owners[OWED]!), `${OWED} deleted`).toBe(false)
    for (const label of [REFUSED, OWED])
      expect(await exists(stores[label]!), `the store of ${label} left for /_gc`).toBe(true)
    expect(await exists(added.id), 'the record that took a waiting name is still there').toBe(true)
    expect(
      [SINGLE, TREE, ...KIDS, BLIND].filter(label => reports(label)),
      'no report of a store that went with its item'
    ).toEqual([])
    expect(lines.filter(l => l.text.includes('left for /_gc')).map(l => l.text)).toEqual([
      left(OWED, 'this tab owes it a save'),
      leftSwapped,
    ])
  } finally {
    // best-effort residue cleanup on every exit (as the /_gc row): whatever exists of the pairs
    if (!other.isClosed()) await elsewhere.close()
    await firestore().collection('items').doc(CORRUPT).delete().catch(() => {})
    for (const id of [...markers, replacement, ...labels.flatMap(label => [owners[label], stores[label]])])
      if (id) await firestore().collection('items').doc(id).delete().catch(() => {})
  }
})

test('a subtree of 26 items deleted at once takes every store with it, quietly', async ({ page }) => {
  // the batch (design notes/design/mind_page_hidden_gc.md §5): every cascade checks authority at
  // its own delete's acknowledgment, the SDK sends ten writes ahead, and the earlier stores'
  // removals, coming back through the listener, make authority unusable for the later ones (14
  // of these 26 stores were left when such a cascade ended there). a cascade that meets an
  // unsettled index waits for the next authority grant instead and runs again, so every store
  // goes; none is ever reported, and a removed store whose item is gone is no warning either
  await withSecret(page)
  await loadUser(page, ALICE)
  await waitForApp(page)
  await isolateEmulatorWebChannelPosts(page)
  const ROOT = '#e2e_cascade_batch'
  const labels = [ROOT, ...Array.from({ length: 25 }, (_, i) => `${ROOT}/k${i}`)]
  const exist = async (ids: (string | null)[]) =>
    (await Promise.all(ids.map(id => firestore().collection('items').doc(id!).get()))).filter(doc => doc.exists).length
  let owners: (string | null)[] = []
  const stores: (string | null)[] = []
  let marker: string | null = null
  const lines: { type: string; text: string }[] = []
  page.on('console', m => void lines.push({ type: m.type(), text: m.text() }))
  try {
    await page.evaluate(labels => labels.forEach(label => void window._create(`${label} store owner`)), labels)
    await expect
      .poll(
        async () =>
          (owners = await page.evaluate(labels => labels.map(l => window._item(l, true)?.saved_id ?? null), labels)).every(Boolean),
        { timeout: 60_000 }
      )
      .toBe(true)
    await page.evaluate(labels => labels.forEach(label => void (window._item(label)!.global_store._e2e = 1)), labels)
    for (const [i, owner] of owners.entries())
      await expect.poll(async () => (stores[i] = await findStoreDoc(`global_store_${owner}`)), { timeout: 30_000 }).not.toBeNull()
    await expect.poll(() => page.evaluate(() => (window as any).__hiddenAuthoritative), { timeout: 30_000 }).toBe(true)
    const from = lines.length
    expect(await page.evaluate(label => window._item(label)!.delete_subtree(false), ROOT)).toBe(true)
    await expect.poll(() => exist(owners), { message: 'every item of the subtree deleted', timeout: 60_000 }).toBe(0)
    await expect.poll(() => exist(stores), { message: 'every store of the subtree deleted with its item', timeout: 60_000 }).toBe(0)
    // one more report in the tab (the marker's), and all along it warned of nothing but the
    // emulator's cached revisions. that the tab had applied all 26 removals by then is NOT
    // asserted: a line of applied changes names ten at most, and nothing else shows the index
    marker = await takenIn([page], '#e2e_cascade_batch_done')
    expect(
      lines
        .slice(from)
        .filter(
          l =>
            (['warning', 'error'].includes(l.type) || l.text.includes('left for /_gc')) &&
            !l.text.includes('hidden-index authority revoked: cached revision')
        )
        .map(l => l.text),
      'a batch that cascades is quiet too, and leaves nothing'
    ).toEqual([])
  } finally {
    for (const id of [marker, ...owners, ...stores]) if (id) await firestore().collection('items').doc(id).delete().catch(() => {})
  }
})

test('a second tab of the profile that deletes an item takes its store with it too, and never reports the store it deleted', async ({ page }) => {
  // the tab that deletes may be a second tab of its profile, which shares the first one's cache
  // and connection. its cascade deletes the store all the same. on the emulator that tab then
  // does not take the store's removal in (see the cascade row above), so the record stays in
  // its index: the reporter goes on leaving out the exact record the tab deleted, or every
  // later report there would name a store that is gone. (where the tab does take the removal
  // in, there is nothing left to name: the annotation says which case a run met)
  await withSecret(page)
  await loadUser(page, ALICE)
  await waitForApp(page)
  await isolateEmulatorWebChannelPosts(page)
  const LABEL = '#e2e_cascade_twin'
  let owner: string | null = null
  let store: string | null = null
  let marker: string | null = null
  const twin = await page.context().newPage()
  await isolateEmulatorWebChannelPosts(twin)
  const twinLines: { type: string; text: string }[] = []
  twin.on('console', m => void twinLines.push({ type: m.type(), text: m.text() }))
  try {
    await page.evaluate(text => void window._create(text), `${LABEL} store owner`)
    await expect.poll(async () => (owner = await savedId(page, LABEL)), { timeout: 30_000 }).toBeTruthy()
    await page.evaluate(label => void (window._item(label)!.global_store._e2e = 1), LABEL)
    await expect.poll(async () => (store = await findStoreDoc(`global_store_${owner}`)), { timeout: 30_000 }).not.toBeNull()
    await twin.goto('/')
    await waitForApp(twin)
    // the second tab holds the item and its store (the non-saving accessor), its index usable
    await expect
      .poll(() => twin.evaluate(label => (window._item(label, true) as any)?._global_store?._e2e ?? null, LABEL), { timeout: 30_000 })
      .toBe(1)
    await expect.poll(() => twin.evaluate(() => (window as any).__hiddenAuthoritative), { timeout: 30_000 }).toBe(true)
    expect(await twin.evaluate(label => window._item(label)!.delete(false), LABEL)).toBe(true)
    await expect
      .poll(async () => (await firestore().collection('items').doc(store!).get()).exists, {
        message: 'the store deleted with its item, from a second tab',
        timeout: 30_000,
      })
      .toBe(false)
    // a marker's arrival makes the second tab report once more, the deleted record still held or not
    marker = await takenIn([page, twin], '#e2e_cascade_twin_seen')
    test.info().annotations.push({
      type: 'the second tab took the removal in',
      description: String(twinLines.some(l => l.type == 'debug' && l.text.includes(`removed hidden ${store}`))),
    })
    expect(
      twinLines.filter(l => l.type == 'warning' && l.text.includes(`orphaned global_store_${owner} (`)).map(l => l.text),
      'the tab that deleted a store never reports it'
    ).toEqual([])
  } finally {
    await twin.close()
    for (const id of [marker, owner, store]) if (id) await firestore().collection('items').doc(id).delete().catch(() => {})
  }
})

// Shared setup for the next-load owed-store-cleanup rows: creates an item with a settled store,
// holds its store transaction's documents:commit POST so it cannot commit before reload, deletes
// the item in-page, and waits until the owner is gone on the server while the store commit is held.
async function deleteWithHeldStoreCommit(page: Page, label: string, payload: unknown = 1) {
  await withSecret(page)
  await loadUser(page, ALICE)
  await waitForApp(page)
  await isolateEmulatorWebChannelPosts(page)
  await page.evaluate(key => localStorage.removeItem(key), OWED_STORE_CLEANUPS_KEY)
  const authority = () => page.evaluate(() => (window as any).__hiddenAuthoritative)
  const exists = async (id: string) => (await firestore().collection('items').doc(id).get()).exists
  await expect.poll(authority, { timeout: 30_000 }).toBe(true)

  let ownerId: string | null = null
  let storeId: string | null = null
  let heldCommit = false
  let armed = true
  const abortFns: (() => void)[] = []
  const abortHeld = () => {
    while (abortFns.length) abortFns.shift()!()
  }
  const holdCommit = async (route: Parameters<Parameters<typeof page.route>[1]>[0]) => {
    const req = route.request()
    const body = req.postData() ?? ''
    if (armed && storeId && req.method() == 'POST' && body.includes(storeId)) {
      armed = false
      heldCommit = true
      await new Promise<void>(resolve =>
        abortFns.push(() => {
          void route.abort().catch(() => {}).finally(resolve)
        })
      )
      return
    }
    await route.continue().catch(() => {})
  }

  try {
    await page.evaluate(l => void window._create(`${l} owed cleanup owner`), label)
    await expect.poll(async () => (ownerId = await savedId(page, label)), { timeout: 30_000 }).toBeTruthy()
    await page.evaluate(([l, v]) => void (window._item(l as string)!.global_store._e2e = v), [label, payload])
    await expect
      .poll(async () => (storeId = await findStoreDoc(`global_store_${ownerId}`)), { timeout: 30_000 })
      .not.toBeNull()
    await expect.poll(authority, { timeout: 30_000 }).toBe(true)
    // the PAGE must hold the record settled and owe it no save before the delete, or deleteItem writes
    // no note: the server can hold the record before the page has taken its own acknowledgment in
    await expect
      .poll(() => page.evaluate(n => (window as any).__hiddenSettled(n), `global_store_${ownerId}`), {
        message: 'the page holds the store settled, with no save owed',
        timeout: 30_000,
      })
      .toBe(true)
    const ownerDoc = (await firestore().collection('items').doc(ownerId!).get()).data()!

    await page.route(/\/documents:commit/, holdCommit)
    expect(await page.evaluate(l => window._item(l)!.delete(false), label)).toBe(true)
    await expect.poll(() => heldCommit, { message: 'store transaction commit held', timeout: 30_000 }).toBe(true)
    expect(await exists(ownerId!), 'owner confirmed deleted on server before reload').toBe(false)
    expect(await exists(storeId!), 'store still on server while commit is held').toBe(true)
    const noteBeforeReload = await readOwedNote(page)
    await page.unroute(/\/documents:commit/, holdCommit)
    return { ownerId: ownerId!, storeId: storeId!, ownerDoc, noteBeforeReload, abortHeld, authority, exists }
  } catch (e) {
    abortHeld()
    await page.unroute(/\/documents:commit/, holdCommit).catch(() => {})
    for (const id of [ownerId, storeId]) if (id) await firestore().collection('items').doc(id).delete().catch(() => {})
    throw e
  }
}

test('owed store cleanup: next load deletes a noted store quietly while keeping an unnoted orphan and another user entry intact', async ({
  page,
}) => {
  // exercises selection and preservation while a real deletion runs: one noted store of ALICE goes
  // quietly, while an unnoted orphan and an orphan named only under another user's note both keep
  // their server payloads and are reported as today, and the other user's note survives untouched
  const { ownerId, storeId, noteBeforeReload, abortHeld, authority, exists } = await deleteWithHeldStoreCommit(
    page,
    '#e2e_owed_1',
    'owed'
  )
  const unnotedOwner = 'e2e_owed_unnoted_missing'
  const foreignOwner = 'e2e_owed_foreign_missing'
  let unnotedStore: string | null = null
  let foreignStore: string | null = null
  let marker: string | null = null
  const lines: { type: string; text: string }[] = []
  try {
    const { encryptWithSecret } = await import('../../src/crypto.js')
    const seedOrphanStore = async (owner: string, payload: string) => {
      const envelope = JSON.stringify({
        hidden: true,
        attr: null,
        text: JSON.stringify({ name: `global_store_${owner}`, item: { _e2e: payload } }),
      })
      const ref = firestore().collection('items').doc()
      await ref.set({
        user: ALICE.uid,
        time: Date.now(),
        hidden: true,
        attr: null,
        text: null,
        cipher: await encryptWithSecret(envelope, secretFor(ALICE, PHRASE)),
      })
      return ref.id
    }
    unnotedStore = await seedOrphanStore(unnotedOwner, 'unnoted')
    foreignStore = await seedOrphanStore(foreignOwner, 'foreign')
    const aliceEntry = { name: `global_store_${ownerId}`, id: storeId, user: ALICE.uid }
    const foreignEntry = { name: `global_store_${foreignOwner}`, id: foreignStore, user: 'other_user_e2e' }
    await page.evaluate(
      ([key, extra]) => {
        const cur = JSON.parse(localStorage.getItem(key as string) ?? '[]')
        localStorage.setItem(key as string, JSON.stringify([...cur, extra]))
      },
      [OWED_STORE_CLEANUPS_KEY, foreignEntry]
    )
    page.on('console', m => void lines.push({ type: m.type(), text: m.text() }))
    page.once('framenavigated', abortHeld)
    await page.reload()
    await waitForApp(page)
    await expect.poll(authority, { timeout: 30_000 }).toBe(true)
    await expect
      .poll(() => exists(storeId), { message: 'noted store gone on server after next load', timeout: 15_000 })
      .toBe(false)
    expect(noteBeforeReload, 'owed cleanup note recorded before reload').toEqual([aliceEntry])
    await expect
      .poll(() => readOwedNote(page), { message: 'Alice entry retired while other user entry survives', timeout: 15_000 })
      .toEqual([foreignEntry])
    marker = await takenIn([page], '#e2e_owed_1_seen')
    expect(await findStore(`global_store_${unnotedOwner}`), 'unnoted orphan payload survives on server').toEqual({
      id: unnotedStore,
      item: { _e2e: 'unnoted' },
    })
    expect(await findStore(`global_store_${foreignOwner}`), 'other-user-noted orphan payload survives on server').toEqual({
      id: foreignStore,
      item: { _e2e: 'foreign' },
    })
    const warnsFor = (owner: string, id: string) =>
      lines.some(l => l.type == 'warning' && l.text.includes(`global_store_${owner}`) && l.text.includes(id))
    expect(warnsFor(unnotedOwner, unnotedStore), 'unnoted orphan reported by warning').toBe(true)
    expect(warnsFor(foreignOwner, foreignStore), 'other-user-noted orphan reported by warning').toBe(true)
    expect(
      lines
        .filter(
          l =>
            ['warning', 'error'].includes(l.type) &&
            (l.text.includes(storeId) || l.text.includes(`global_store_${ownerId}`))
        )
        .map(l => l.text),
      'next load printed no warning naming the cleaned store'
    ).toEqual([])
  } finally {
    abortHeld()
    await page.evaluate(key => localStorage.removeItem(key), OWED_STORE_CLEANUPS_KEY).catch(() => {})
    for (const id of [marker, ownerId, storeId, unnotedStore, foreignStore])
      if (id) await firestore().collection('items').doc(id).delete().catch(() => {})
  }
})

test('owed store cleanup: waits for a replayed owner deletion held across the first grant before deleting the store quietly', async ({
  page,
}) => {
  // a locally deleted item leaves the query result, so the next load's first snapshot can grant
  // authority (fromCache=false, hasPendingWrites=false) BEFORE the old window's replayed delete
  // reaches the server; runOwedStoreCleanups awaits waitForPendingWrites before acquiring
  await withSecret(page)
  await loadUser(page, ALICE)
  await waitForApp(page)
  await isolateEmulatorWebChannelPosts(page)
  await page.evaluate(key => localStorage.removeItem(key), OWED_STORE_CLEANUPS_KEY)
  const authority = () => page.evaluate(() => (window as any).__hiddenAuthoritative)
  const exists = async (id: string) => (await firestore().collection('items').doc(id).get()).exists
  await expect.poll(authority, { timeout: 30_000 }).toBe(true)

  let ownerId: string | null = null
  let storeId: string | null = null
  const markers: string[] = []
  let phase: 'before-reload' | 'after-reload' | 'released' = 'before-reload'
  let oldDeleteHeld = false
  let replayedDeleteHeld = false
  const abortOld: (() => void)[] = []
  let releaseReplay!: () => void
  const replayGate = new Promise<void>(resolve => (releaseReplay = resolve))
  const writeChannelPattern = /\/google\.firestore\.v1\.Firestore\/Write\/channel(?:\?|$)/
  const holdDeleteWrite = async (route: Parameters<Parameters<typeof page.route>[1]>[0]) => {
    const req = route.request()
    if (req.method() == 'POST' && ownerId && phase != 'released') {
      let body = req.postData() ?? ''
      try {
        body = decodeURIComponent(body)
      } catch {}
      if (new RegExp(`"delete"\\s*:\\s*"[^"]*/documents/items/${ownerId}"`).test(body)) {
        if (phase == 'before-reload') {
          oldDeleteHeld = true
          await new Promise<void>(resolve =>
            abortOld.push(() => {
              void route.abort().catch(() => {}).finally(resolve)
            })
          )
          return
        }
        replayedDeleteHeld = true
        await replayGate
      }
    }
    await route.fallback().catch(() => {})
  }
  const lines: { type: string; text: string }[] = []
  try {
    await page.evaluate(() => void window._create('#e2e_owed_replay replayed delete owner'))
    await expect.poll(async () => (ownerId = await savedId(page, '#e2e_owed_replay')), { timeout: 30_000 }).toBeTruthy()
    await page.evaluate(() => void (window._item('#e2e_owed_replay')!.global_store._e2e = 'replay'))
    await expect
      .poll(async () => (storeId = await findStoreDoc(`global_store_${ownerId}`)), { timeout: 30_000 })
      .not.toBeNull()
    await expect.poll(authority, { timeout: 30_000 }).toBe(true)
    const entry = { name: `global_store_${ownerId}`, id: storeId!, user: ALICE.uid }

    await page.route(writeChannelPattern, holdDeleteWrite)
    // the PAGE must hold the record settled and owe it no save before the delete, or deleteItem writes
    // no note: the server can hold the record before the page has taken its own acknowledgment in
    await expect
      .poll(() => page.evaluate(n => (window as any).__hiddenSettled(n), `global_store_${ownerId}`), {
        message: 'the page holds the store settled, with no save owed',
        timeout: 30_000,
      })
      .toBe(true)
    expect(await page.evaluate(() => window._item('#e2e_owed_replay')!.delete(false))).toBe(true)
    await expect.poll(() => oldDeleteHeld, { message: 'initial owner delete held', timeout: 30_000 }).toBe(true)
    expect(await exists(ownerId!), 'owner still on server before reload').toBe(true)
    expect(await readOwedNote(page), 'owed cleanup note written before reload').toEqual([entry])

    page.on('console', m => void lines.push({ type: m.type(), text: m.text() }))
    page.once('framenavigated', () => {
      phase = 'after-reload'
      while (abortOld.length) abortOld.shift()!()
    })
    await page.reload()
    await waitForApp(page)
    await expect.poll(authority, { message: 'first grant arrives while replayed delete is held', timeout: 30_000 }).toBe(true)
    await expect.poll(() => replayedDeleteHeld, { message: 'replayed owner delete held at network', timeout: 30_000 }).toBe(true)
    // reads still pass: a server-written marker reaches the tab while the replayed write is held
    markers.push(await takenIn([page], '#e2e_owed_replay_held'))
    expect(await exists(ownerId!), 'owner still on server while replayed delete is held').toBe(true)
    expect(await findStore(`global_store_${ownerId}`), 'store payload untouched while write is held').toEqual({
      id: storeId,
      item: { _e2e: 'replay' },
    })
    expect(await readOwedNote(page), 'note stays while replayed delete is held').toEqual([entry])

    // release the replayed write: owner delete commits, waitForPendingWrites resolves, store and note go quietly
    phase = 'released'
    releaseReplay()
    await page.unroute(writeChannelPattern, holdDeleteWrite)
    await expect.poll(() => exists(ownerId!), { message: 'owner gone after write released', timeout: 30_000 }).toBe(false)
    await expect.poll(() => exists(storeId!), { message: 'store gone after write released', timeout: 30_000 }).toBe(false)
    await expect.poll(() => readOwedNote(page), { message: 'note emptied after store deleted', timeout: 15_000 }).toEqual([])
    markers.push(await takenIn([page], '#e2e_owed_replay_done'))
    expect(
      lines
        .filter(
          l =>
            ['warning', 'error'].includes(l.type) &&
            (l.text.includes(storeId!) || l.text.includes(`global_store_${ownerId}`))
        )
        .map(l => l.text),
      'load printed no warning naming the store'
    ).toEqual([])
  } finally {
    phase = 'released'
    releaseReplay()
    while (abortOld.length) abortOld.shift()!()
    await page.unroute(writeChannelPattern, holdDeleteWrite).catch(() => {})
    await page.evaluate(key => localStorage.removeItem(key), OWED_STORE_CLEANUPS_KEY).catch(() => {})
    for (const id of [...markers, ownerId, storeId]) if (id) await firestore().collection('items').doc(id).delete().catch(() => {})
  }
})

test('owed store cleanup: a note withdrawn while recovery waits sends no store delete, keeps the store and payload, and warns', async ({
  page,
}) => {
  // two-window withdrawal: recovery pauses at waitForPendingWrites while a write is held, and
  // another window's cascade leaves the store for /_gc and retires the note; once the write is
  // released, the fresh pre-transaction read sees the note withdrawn, sends no request deleting
  // the store, preserves the store and its payload, prints the held-back orphan warning, and
  // leaves the note empty
  await withSecret(page)
  await loadUser(page, ALICE)
  await waitForApp(page)
  await isolateEmulatorWebChannelPosts(page)
  await page.evaluate(key => localStorage.removeItem(key), OWED_STORE_CLEANUPS_KEY)
  const authority = () => page.evaluate(() => (window as any).__hiddenAuthoritative)
  const exists = async (id: string) => (await firestore().collection('items').doc(id).get()).exists
  await expect.poll(authority, { timeout: 30_000 }).toBe(true)

  let ownerId: string | null = null
  let storeId: string | null = null
  const markers: string[] = []
  let phase: 'before-reload' | 'after-reload' | 'released' = 'before-reload'
  let oldDeleteHeld = false
  let replayedDeleteHeld = false
  const abortOld: (() => void)[] = []
  let releaseReplay!: () => void
  const replayGate = new Promise<void>(resolve => (releaseReplay = resolve))
  const writeChannelPattern = /\/google\.firestore\.v1\.Firestore\/Write\/channel(?:\?|$)/
  const holdDeleteWrite = async (route: Parameters<Parameters<typeof page.route>[1]>[0]) => {
    const req = route.request()
    if (req.method() == 'POST' && ownerId && phase != 'released') {
      let body = req.postData() ?? ''
      try {
        body = decodeURIComponent(body)
      } catch {}
      if (new RegExp(`"delete"\\s*:\\s*"[^"]*/documents/items/${ownerId}"`).test(body)) {
        if (phase == 'before-reload') {
          oldDeleteHeld = true
          await new Promise<void>(resolve =>
            abortOld.push(() => {
              void route.abort().catch(() => {}).finally(resolve)
            })
          )
          return
        }
        replayedDeleteHeld = true
        await replayGate
      }
    }
    await route.fallback().catch(() => {})
  }
  const storeDeleteRequests: string[] = []
  const trackStoreDeletes = (req: { method(): string; url(): string; postData(): string | null }) => {
    if (phase == 'before-reload' || req.method() != 'POST' || !storeId) return
    let body = req.postData() ?? ''
    try {
      body = decodeURIComponent(body)
    } catch {}
    if (new RegExp(`"delete"\\s*:\\s*"[^"]*/documents/items/${storeId}"`).test(body))
      storeDeleteRequests.push(`${req.method()} ${req.url()}`)
  }
  const lines: { type: string; text: string }[] = []
  try {
    await page.evaluate(() => void window._create('#e2e_owed_withdrawn withdrawn note owner'))
    await expect.poll(async () => (ownerId = await savedId(page, '#e2e_owed_withdrawn')), { timeout: 30_000 }).toBeTruthy()
    await page.evaluate(() => void (window._item('#e2e_owed_withdrawn')!.global_store._e2e = 'withdrawn'))
    await expect
      .poll(async () => (storeId = await findStoreDoc(`global_store_${ownerId}`)), { timeout: 30_000 })
      .not.toBeNull()
    await expect.poll(authority, { timeout: 30_000 }).toBe(true)
    const entry = { name: `global_store_${ownerId}`, id: storeId!, user: ALICE.uid }

    await page.route(writeChannelPattern, holdDeleteWrite)
    await expect
      .poll(() => page.evaluate(n => (window as any).__hiddenSettled(n), `global_store_${ownerId}`), {
        message: 'the page holds the store settled, with no save owed',
        timeout: 30_000,
      })
      .toBe(true)
    expect(await page.evaluate(() => window._item('#e2e_owed_withdrawn')!.delete(false))).toBe(true)
    await expect.poll(() => oldDeleteHeld, { message: 'initial owner delete held', timeout: 30_000 }).toBe(true)
    expect(await readOwedNote(page), 'owed cleanup note written before reload').toEqual([entry])

    page.on('console', m => void lines.push({ type: m.type(), text: m.text() }))
    page.on('request', trackStoreDeletes)
    page.once('framenavigated', () => {
      phase = 'after-reload'
      while (abortOld.length) abortOld.shift()!()
    })
    await page.reload()
    await waitForApp(page)
    await expect.poll(authority, { message: 'first grant arrives while replayed delete is held', timeout: 30_000 }).toBe(true)
    await expect.poll(() => replayedDeleteHeld, { message: 'replayed owner delete held at network', timeout: 30_000 }).toBe(true)
    markers.push(await takenIn([page], '#e2e_owed_withdrawn_held'))

    // withdraw the note while recovery is waiting at waitForPendingWrites (standing in for the
    // other window whose cascade retired the note and left the store for /_gc)
    await page.evaluate(key => localStorage.removeItem(key), OWED_STORE_CLEANUPS_KEY)
    expect(await readOwedNote(page), 'note withdrawn while recovery waits').toEqual([])

    phase = 'released'
    releaseReplay()
    await page.unroute(writeChannelPattern, holdDeleteWrite)
    await expect.poll(() => exists(ownerId!), { message: 'owner gone after write released', timeout: 30_000 }).toBe(false)
    await expect
      .poll(
        () =>
          lines.some(
            l =>
              l.text.includes('owed cleanup of hidden store') &&
              l.text.includes(`global_store_${ownerId}`) &&
              l.text.includes(storeId!)
          ),
        { message: 'recovery reached its verdict on the withdrawn record', timeout: 30_000 }
      )
      .toBe(true)
    await page.evaluate(() => {})
    markers.push(await takenIn([page], '#e2e_owed_withdrawn_done'))

    expect(await findStore(`global_store_${ownerId}`), 'withdrawn store and payload survive on server').toEqual({
      id: storeId,
      item: { _e2e: 'withdrawn' },
    })
    expect(storeDeleteRequests, 'no request deleting the store was sent').toEqual([])
    expect(
      lines.some(l => l.type == 'warning' && l.text.includes(`global_store_${ownerId}`) && l.text.includes(storeId!)),
      'held-back orphan warning printed once note was withdrawn'
    ).toBe(true)
    expect(await readOwedNote(page), 'note stays empty').toEqual([])
  } finally {
    phase = 'released'
    releaseReplay()
    while (abortOld.length) abortOld.shift()!()
    page.off('request', trackStoreDeletes)
    await page.unroute(writeChannelPattern, holdDeleteWrite).catch(() => {})
    await page.evaluate(key => localStorage.removeItem(key), OWED_STORE_CLEANUPS_KEY).catch(() => {})
    for (const id of [...markers, ownerId, storeId]) if (id) await firestore().collection('items').doc(id).delete().catch(() => {})
  }
})

test('owed store cleanup: two pages taking the same note leave the store gone and the second prints no warning naming it', async ({
  page,
}) => {
  // two tabs of the profile pick up the same owed note; the second tab scans while the store is
  // still present and pauses before its transaction read (documents:batchGet); the first tab
  // reloads and deletes the store; when the second tab's transaction read proceeds, gcDeleteExact
  // returns 'gone' and the second tab retires quietly without printing a stale orphan warning
  const { ownerId, storeId, abortHeld, authority, exists } = await deleteWithHeldStoreCommit(page, '#e2e_owed_two', 'two')
  const twin = await page.context().newPage()
  await isolateEmulatorWebChannelPosts(twin)
  const pageLines: { type: string; text: string }[] = []
  const twinLines: { type: string; text: string }[] = []
  twin.on('console', m => void twinLines.push({ type: m.type(), text: m.text() }))
  let twinReadHeld = false
  let twinArmed = true
  let releaseTwinRead!: () => void
  const twinReadGate = new Promise<void>(resolve => (releaseTwinRead = resolve))
  const holdTwinRead = async (route: Parameters<Parameters<typeof twin.route>[1]>[0]) => {
    const req = route.request()
    const body = req.postData() ?? ''
    if (twinArmed && req.method() == 'POST' && body.includes(storeId)) {
      twinArmed = false
      twinReadHeld = true
      await twinReadGate
    }
    await route.continue().catch(() => {})
  }
  let marker: string | null = null
  try {
    await twin.route(/\/documents:batchGet/, holdTwinRead)
    await twin.goto('/')
    await waitForApp(twin)
    await expect
      .poll(() => twinReadHeld, { message: 'second page reached gcDeleteExact transaction read after scan', timeout: 30_000 })
      .toBe(true)

    // now the first page reloads, picks up the same note, and deletes the store on the server
    page.on('console', m => void pageLines.push({ type: m.type(), text: m.text() }))
    page.once('framenavigated', abortHeld)
    await page.reload()
    await waitForApp(page)
    await expect.poll(authority, { timeout: 30_000 }).toBe(true)
    await expect.poll(() => exists(storeId), { message: 'first page deleted the store', timeout: 15_000 }).toBe(false)
    await expect.poll(() => readOwedNote(page), { message: 'note emptied by first page', timeout: 15_000 }).toEqual([])

    // release the second page's transaction read and wait for its own verdict on the exact record
    // before checking its console: store is now gone, so it must retire quietly with no warning
    releaseTwinRead()
    await twin.unroute(/\/documents:batchGet/, holdTwinRead)
    await expect
      .poll(
        () =>
          twinLines.some(
            l =>
              l.text.includes('owed cleanup of hidden store') &&
              l.text.includes(`global_store_${ownerId}`) &&
              l.text.includes(storeId)
          ),
        { message: 'second page reached its verdict on the exact record', timeout: 30_000 }
      )
      .toBe(true)
    await twin.evaluate(() => {})
    marker = await takenIn([page, twin], '#e2e_owed_two_seen')
    expect(await exists(storeId), 'store stays gone on server').toBe(false)
    expect(await readOwedNote(twin), 'note remains empty').toEqual([])
    const warningsFor = (log: { type: string; text: string }[]) =>
      log
        .filter(
          l =>
            ['warning', 'error'].includes(l.type) &&
            (l.text.includes(storeId) || l.text.includes(`global_store_${ownerId}`))
        )
        .map(l => l.text)
    expect(warningsFor(pageLines), 'first page printed no warning naming the store').toEqual([])
    expect(warningsFor(twinLines), 'second page printed no warning naming the already-gone store').toEqual([])
  } finally {
    twinArmed = false
    releaseTwinRead()
    abortHeld()
    await twin.unroute(/\/documents:batchGet/, holdTwinRead).catch(() => {})
    if (!twin.isClosed()) await twin.close()
    await page.evaluate(key => localStorage.removeItem(key), OWED_STORE_CLEANUPS_KEY).catch(() => {})
    for (const id of [marker, ownerId, storeId]) if (id) await firestore().collection('items').doc(id).delete().catch(() => {})
  }
})

test('owed store cleanup: recreating the owner after acquisition while the cleanup commit is held keeps the store and payload', async ({
  page,
}) => {
  // exercises gcDeleteExact's transactional owner-absence guard (requireOwnerAbsent): the owner is
  // still absent during the next load's acquisition, then recreated under its exact old id while
  // the cleanup transaction's documents:commit is held; releasing commits a retry that sees the
  // owner present, keeps the store and its payload, and lets the recreated item read it
  const { ownerId, storeId, ownerDoc, abortHeld, authority } = await deleteWithHeldStoreCommit(
    page,
    '#e2e_owed_race',
    'race-payload'
  )
  let nextCommitArmed = false
  let nextCommitHeld = false
  let releaseNextCommit!: () => void
  const nextCommitGate = new Promise<void>(resolve => (releaseNextCommit = resolve))
  const holdNextCommit = async (route: Parameters<Parameters<typeof page.route>[1]>[0]) => {
    const req = route.request()
    const body = req.postData() ?? ''
    if (nextCommitArmed && req.method() == 'POST' && body.includes(storeId)) {
      nextCommitArmed = false
      nextCommitHeld = true
      await nextCommitGate
    }
    await route.continue().catch(() => {})
  }
  let marker: string | null = null
  const lines: { type: string; text: string }[] = []
  try {
    await page.route(/\/documents:commit/, holdNextCommit)
    page.on('console', m => void lines.push({ type: m.type(), text: m.text() }))
    page.once('framenavigated', () => {
      abortHeld()
      nextCommitArmed = true
    })
    await page.reload()
    await waitForApp(page)
    await expect
      .poll(() => nextCommitHeld, { message: 'cleanup transaction commit held after acquisition', timeout: 30_000 })
      .toBe(true)

    // recreate the owner under its exact old id AFTER acquisition, while the tx commit is held
    await firestore().collection('items').doc(ownerId).set(ownerDoc)
    releaseNextCommit()
    await page.unroute(/\/documents:commit/, holdNextCommit)

    await expect
      .poll(() => page.evaluate(id => window.__items.some(i => i.savedId == id), ownerId), { timeout: 30_000 })
      .toBe(true)
    await expect.poll(authority, { timeout: 30_000 }).toBe(true)
    await expect
      .poll(() => readOwedNote(page), { message: 'note retired after owner-present verdict', timeout: 15_000 })
      .toEqual([])
    marker = await takenIn([page], '#e2e_owed_race_seen')
    expect(await findStore(`global_store_${ownerId}`), 'store and payload survive on server').toEqual({
      id: storeId,
      item: { _e2e: 'race-payload' },
    })
    await expect
      .poll(() => page.evaluate(() => (window._item('#e2e_owed_race', true) as any)?._global_store?._e2e ?? null), {
        message: 'recreated item reads its surviving store payload',
        timeout: 15_000,
      })
      .toBe('race-payload')
    expect(
      lines
        .filter(
          l =>
            l.type == 'warning' &&
            l.text.includes('found invalid hidden global_store_*') &&
            (l.text.includes(storeId) || l.text.includes(`global_store_${ownerId}`))
        )
        .map(l => l.text),
      'no orphan warning for store whose owner was present'
    ).toEqual([])
  } finally {
    nextCommitArmed = false
    releaseNextCommit()
    abortHeld()
    await page.unroute(/\/documents:commit/, holdNextCommit).catch(() => {})
    await page.evaluate(key => localStorage.removeItem(key), OWED_STORE_CLEANUPS_KEY).catch(() => {})
    for (const id of [marker, ownerId, storeId]) if (id) await firestore().collection('items').doc(id).delete().catch(() => {})
  }
})

test('owed store cleanup: recreating the deleted item under its id before the next load keeps the store and payload and empties the note', async ({
  page,
}) => {
  const { ownerId, storeId, ownerDoc, noteBeforeReload, abortHeld, authority } = await deleteWithHeldStoreCommit(
    page,
    '#e2e_owed_2',
    'restored'
  )
  let marker: string | null = null
  const lines: { type: string; text: string }[] = []
  try {
    expect(noteBeforeReload, 'owed cleanup note recorded before reload').toEqual([
      { name: `global_store_${ownerId}`, id: storeId, user: ALICE.uid },
    ])
    // recreate the owner under its EXACT old id before the next load (as admin tooling would)
    await firestore().collection('items').doc(ownerId).set(ownerDoc)
    page.on('console', m => void lines.push({ type: m.type(), text: m.text() }))
    page.once('framenavigated', abortHeld)
    await page.reload()
    await waitForApp(page)
    await expect
      .poll(() => page.evaluate(id => window.__items.some(i => i.savedId == id), ownerId), { timeout: 30_000 })
      .toBe(true)
    await expect.poll(authority, { timeout: 30_000 }).toBe(true)
    await expect
      .poll(() => readOwedNote(page), { message: 'owed cleanup note emptied once owner is back', timeout: 15_000 })
      .toEqual([])
    marker = await takenIn([page], '#e2e_owed_2_seen')
    expect(await findStore(`global_store_${ownerId}`), 'store payload kept on server for recreated owner').toEqual({
      id: storeId,
      item: { _e2e: 'restored' },
    })
    expect(
      await page.evaluate(() => (window._item('#e2e_owed_2', true) as any)?._global_store?._e2e ?? null),
      'recreated owner still reads its store payload'
    ).toBe('restored')
    expect(
      lines
        .filter(
          l =>
            l.type == 'warning' &&
            l.text.includes('found invalid hidden global_store_*') &&
            (l.text.includes(storeId) || l.text.includes(`global_store_${ownerId}`))
        )
        .map(l => l.text),
      'no orphan warning for restored owner store'
    ).toEqual([])
  } finally {
    abortHeld()
    await page.evaluate(key => localStorage.removeItem(key), OWED_STORE_CLEANUPS_KEY).catch(() => {})
    for (const id of [marker, ownerId, storeId]) if (id) await firestore().collection('items').doc(id).delete().catch(() => {})
  }
})

test('owed store cleanup: a second record holding the store name keeps both payloads, empties the note, and reports both', async ({
  page,
}) => {
  const { ownerId, storeId, noteBeforeReload, abortHeld, authority } = await deleteWithHeldStoreCommit(
    page,
    '#e2e_owed_3',
    'first'
  )
  let dupStoreId: string | null = null
  let marker: string | null = null
  const lines: { type: string; text: string; argCount: number; args: Promise<unknown[]> | null }[] = []
  try {
    expect(noteBeforeReload, 'owed cleanup note recorded before reload').toEqual([
      { name: `global_store_${ownerId}`, id: storeId, user: ALICE.uid },
    ])
    const { encryptWithSecret } = await import('../../src/crypto.js')
    const envelope = JSON.stringify({
      hidden: true,
      attr: null,
      text: JSON.stringify({ name: `global_store_${ownerId}`, item: { _e2e: 'second' } }),
    })
    const dupRef = firestore().collection('items').doc()
    dupStoreId = dupRef.id
    await dupRef.set({
      user: ALICE.uid,
      time: Date.now(),
      hidden: true,
      attr: null,
      text: null,
      cipher: await encryptWithSecret(envelope, secretFor(ALICE, PHRASE)),
    })
    page.on('console', m =>
      void lines.push({
        type: m.type(),
        text: m.text(),
        argCount: m.args().length,
        args: m.type() == 'warning' ? Promise.all(m.args().map(a => a.jsonValue().catch(() => '<unserializable>'))) : null,
      })
    )
    page.once('framenavigated', abortHeld)
    await page.reload()
    await waitForApp(page)
    await expect.poll(authority, { timeout: 30_000 }).toBe(true)
    await expect
      .poll(() => readOwedNote(page), { message: 'owed cleanup note emptied when duplicate holds the name', timeout: 15_000 })
      .toEqual([])
    const orphanReason = 'found invalid hidden global_store_* item associated with missing/deleted item'
    const deferredOrphanWarn = () =>
      lines.find(
        l =>
          l.type == 'warning' &&
          l.text.includes(orphanReason) &&
          l.text.includes(`global_store_${ownerId}`) &&
          l.text.includes(storeId)
      )
    const warnsFor = (id: string) =>
      lines.some(l => l.type == 'warning' && l.text.includes(`global_store_${ownerId}`) && l.text.includes(id))
    await expect
      .poll(() => [!!deferredOrphanWarn(), warnsFor(dupStoreId!)], {
        message: 'report names both surviving duplicate-name orphan records (including deferred orphan warning)',
        timeout: 15_000,
      })
      .toEqual([true, true])
    // deferred orphan warning (runOwedStoreCleanups) must pass ONLY (reason, name, id) — never the wrapper object
    const deferredWarn = deferredOrphanWarn()!
    expect(deferredWarn.argCount, `orphan warning for ${storeId} passes 3 args (no wrapper)`).toBe(3)
    expect(await deferredWarn.args!, `orphan warning args for ${storeId}`).toEqual([
      orphanReason,
      `global_store_${ownerId}`,
      storeId,
    ])
    for (const w of lines.filter(l => l.type == 'warning')) {
      const resolved = await w.args!
      const serialized = JSON.stringify(resolved)
      expect(resolved.every(a => typeof a == 'string'), `owed cleanup warning args are strings: ${serialized}`).toBe(true)
      expect(serialized, 'owed cleanup warning carries no decrypted store payload').not.toContain('_e2e')
    }
    marker = await takenIn([page], '#e2e_owed_3_seen')
    const surviving = (await findStores(`global_store_${ownerId}`)).sort((a, b) => a.id.localeCompare(b.id))
    const expected = [
      { id: storeId, item: { _e2e: 'first' } },
      { id: dupStoreId!, item: { _e2e: 'second' } },
    ].sort((a, b) => a.id.localeCompare(b.id))
    expect(surviving, 'both duplicate store records and payloads survive on server').toEqual(expected)
  } finally {
    abortHeld()
    await page.evaluate(key => localStorage.removeItem(key), OWED_STORE_CLEANUPS_KEY).catch(() => {})
    for (const id of [marker, ownerId, storeId, dupStoreId])
      if (id) await firestore().collection('items').doc(id).delete().catch(() => {})
  }
})

test('a subtree delete whose first Write ACK is dropped and retried deletes every item and store and does not come back in either tab', async ({ page }) => {
  // witness for idempotent allow-delete on missing documents (firestore.rules): when the first
  // delete commits on the server but its Write ACK is dropped, the Firestore client retries that
  // delete on reconnect against resource == null. on the old rule, PERMISSION_DENIED rejected the
  // batch, re-inserted the cached items in the secondary tab (until reload, b/217189216) and the
  // primary tab (stale tempIdFromSavedId), and skipped cascadeStoreDelete, leaving every store
  await withSecret(page)
  await loadUser(page, ALICE)
  await waitForApp(page)
  const cdp = await page.context().newCDPSession(page)
  let armedIds: string[] = []
  let droppedId: string | null = null
  let firstSid: string | null = null
  let firstDropPromise: Promise<void> | null = null
  let dropError: Error | null = null
  let firstDeleteConfirmedAbsent = false
  let dropping = false
  let retryCount = 0
  let reopenedRetrySid: string | null = null
  let retryAnswered = false
  const transport: WebChannelTransport = (options, callback) => {
    const path = String(options.path ?? '')
    if (!path.includes('/Write/channel')) return http.request(options, callback)
    const sid = new URL(path, 'http://localhost').searchParams.get('SID')
    const proxy = new EventEmitter() as EventEmitter & {
      end(chunk?: Buffer): void
      destroy(error?: Error): void
    }
    let realReq: http.ClientRequest | null = null
    let destroyed = false
    proxy.destroy = err => {
      destroyed = true
      realReq?.destroy(err)
      proxy.emit('close')
    }
    proxy.end = chunk => {
      let decoded = (chunk ?? Buffer.alloc(0)).toString('utf8')
      try {
        decoded = decodeURIComponent(decoded)
      } catch {}
      const deletes = (id: string) => new RegExp(`"delete"\\s*:\\s*"[^"]*/documents/items/${id}"`).test(decoded)
      const hit = armedIds.find(deletes) ?? null
      if (hit && !droppedId) {
        // ONE-SHOT DROP: take the primary tab offline to sever its Write GET backchannel before
        // forwarding the POST to the emulator, require HTTP 2xx and an affirmative emulator read
        // showing the doc absent while any retry is still held, abort the browser's POST, then
        // bring the primary tab back online so the SDK reopens Write/channel and retries the delete
        droppedId = hit
        firstSid = sid
        dropping = true
        firstDropPromise = (async () => {
          const backchannelDown = new Promise<void>(resolve => {
            const done = () => {
              clearTimeout(fallback)
              page.off('requestfailed', onEnd)
              page.off('requestfinished', onEnd)
              resolve()
            }
            const onEnd = (req: { method(): string; url(): string }) => {
              if (req.method() == 'GET' && req.url().includes('/Write/channel')) done()
            }
            const fallback = setTimeout(done, 1_000)
            page.on('requestfailed', onEnd)
            page.on('requestfinished', onEnd)
          })
          try {
            if (!firstSid) throw new Error(`first delete POST for ${hit} had no WebChannel SID`)
            await cdp.send('Network.emulateNetworkConditions', {
              offline: true,
              latency: 0,
              downloadThroughput: -1,
              uploadThroughput: -1,
            })
            const status = await new Promise<number>((resolve, reject) => {
              realReq = http.request(options, res => {
                const code = res.statusCode ?? 0
                res.resume()
                res.on('end', () => resolve(code))
                res.on('error', reject)
              })
              realReq.on('error', reject)
              realReq.end(chunk)
            })
            if (status < 200 || status >= 300)
              throw new Error(`forwarded first delete POST for ${hit} returned HTTP ${status}`)
            const deadline = Date.now() + 10_000
            let absent = false
            while (!destroyed && Date.now() < deadline) {
              if (!(await firestore().collection('items').doc(hit).get()).exists) {
                absent = true
                break
              }
              await new Promise(r => setTimeout(r, 20))
            }
            if (!absent)
              throw new Error(`first forwarded delete of ${hit} did not remove the document in emulator within 10s`)
            if (retryCount !== 0) throw new Error(`retry observed before first delete confirmed absent (${retryCount})`)
            firstDeleteConfirmedAbsent = true
          } catch (e) {
            dropError = e instanceof Error ? e : new Error(String(e))
          } finally {
            proxy.emit('error', new Error('dropped delete write ack'))
            proxy.emit('close')
            await backchannelDown
            dropping = false
            await cdp
              .send('Network.emulateNetworkConditions', {
                offline: false,
                latency: 0,
                downloadThroughput: -1,
                uploadThroughput: -1,
              })
              .catch(() => {})
          }
        })()
        return
      }
      if (dropping) {
        proxy.emit('error', new Error('primary tab offline during ack drop'))
        proxy.emit('close')
        return
      }
      const isReopenedRetry = !!droppedId && deletes(droppedId) && !!sid && sid !== firstSid
      realReq = http.request(options, res => {
        if (isReopenedRetry) {
          const code = res.statusCode ?? 0
          retryCount++
          reopenedRetrySid = sid
          res.once('end', () => {
            if (code >= 200 && code < 300) retryAnswered = true
          })
        }
        callback(res)
      })
      realReq.on('close', () => proxy.emit('close'))
      realReq.on('error', err => proxy.emit('error', err))
      realReq.end(chunk)
    }
    return proxy
  }
  await isolateEmulatorWebChannelPosts(page, undefined, transport)

  const ROOT = '#e2e_retry_del'
  const BARRIER = '#e2e_retry_del_settled'
  const labels = [ROOT, `${ROOT}/a`, `${ROOT}/b`, `${ROOT}/a/c`]
  const exist = async (ids: (string | null)[]) =>
    (await Promise.all(ids.map(id => firestore().collection('items').doc(id!).get()))).filter(doc => doc.exists).length
  const permErrors: string[] = []
  const watchPerm = (name: string, tab: Page) =>
    tab.on('console', m => {
      if (m.text().includes('PERMISSION_DENIED') || m.text().includes('permission-denied')) permErrors.push(`${name}: ${m.text()}`)
    })
  watchPerm('primary', page)
  const twin = await page.context().newPage()
  watchPerm('secondary', twin)
  await isolateEmulatorWebChannelPosts(twin)
  try {
    let owners: (string | null)[] = []
    const stores: (string | null)[] = []
    await page.evaluate(ls => ls.forEach(l => void window._create(`${l} retry delete witness`)), labels)
    await expect
      .poll(
        async () => (owners = await page.evaluate(ls => ls.map(l => window._item(l, true)?.saved_id ?? null), labels)).every(Boolean),
        { message: 'subtree items saved', timeout: 30_000 }
      )
      .toBe(true)
    await page.evaluate(ls => ls.forEach(l => void (window._item(l)!.global_store._e2e = 1)), labels)
    for (const [i, owner] of owners.entries())
      await expect.poll(async () => (stores[i] = await findStoreDoc(`global_store_${owner}`)), { timeout: 30_000 }).not.toBeNull()

    await twin.goto('/')
    await waitForApp(twin)
    for (const tab of [page, twin]) {
      await expect
        .poll(
          () =>
            tab.evaluate(
              ls =>
                ls.every(l => {
                  const it = window._item(l, true) as any
                  return !!it?.saved_id && it._global_store?._e2e == 1
                }) &&
                window._server_confirmed &&
                (window as any).__hiddenAuthoritative,
              labels
            ),
          { message: 'both tabs hold all subtree items, stores, and authority', timeout: 30_000 }
        )
        .toBe(true)
    }

    // arm the one-shot Write ACK drop on the primary tab, then delete the subtree from the secondary tab
    armedIds = owners as string[]
    expect(await twin.evaluate(label => window._item(label)!.delete_subtree(false), ROOT)).toBe(true)
    await expect
      .poll(() => !!firstDropPromise, { message: 'first delete Write POST intercepted', timeout: 30_000 })
      .toBe(true)
    await firstDropPromise
    if (dropError) throw dropError
    expect(droppedId, 'first delete Write ACK was dropped once').toBeTruthy()
    expect(
      firstDeleteConfirmedAbsent,
      'emulator affirmatively confirmed first delete absent while retry was held'
    ).toBe(true)
    await expect
      .poll(() => retryAnswered, { message: 'dropped delete was retried on reopened Write stream and answered', timeout: 30_000 })
      .toBe(true)
    expect(retryCount, 'dropped delete was retried over reopened Write/channel').toBeGreaterThanOrEqual(1)
    expect(firstSid, 'first delete POST carried a WebChannel SID').toBeTruthy()
    expect(reopenedRetrySid, 'retry POST carried a WebChannel SID').toBeTruthy()
    expect(reopenedRetrySid, 'retry travelled on a reopened Write stream (new SID)').not.toBe(firstSid)

    // queue one barrier item from the deleting tab strictly after the deletes in the FIFO write
    // queue: once the server acknowledges it in the secondary tab and delivers it to the primary
    // tab, the retry's server answer (ack or rejection) has been processed by both tabs
    await twin.evaluate(text => void window._create(text), `${BARRIER} barrier`)
    let barrierId: string | null = null
    await expect.poll(async () => (barrierId = await savedId(twin, BARRIER)), { message: 'barrier saved in secondary', timeout: 30_000 }).toBeTruthy()
    await expect.poll(() => savedId(page, BARRIER), { message: 'barrier received in primary', timeout: 30_000 }).toBe(barrierId)

    const held = async () => ({
      primary: await page.evaluate(ls => ls.filter(l => window._exists(l)), labels),
      secondary: await twin.evaluate(ls => ls.filter(l => window._exists(l)), labels),
    })
    expect(
      await held(),
      `neither tab holds any deleted item after the retry was answered (stores remaining: ${await exist(stores)}/${stores.length})`
    ).toEqual({ primary: [], secondary: [] })
    expect(permErrors, 'no PERMISSION_DENIED errors in either tab').toEqual([])
    await expect.poll(() => exist(owners), { message: 'every subtree document deleted in emulator', timeout: 30_000 }).toBe(0)
    await expect.poll(() => exist(stores), { message: 'every subtree store deleted in emulator', timeout: 30_000 }).toBe(0)

    // delete the barrier through the app itself so the row leaves no account residue behind the page's back,
    // and re-check both tabs after that extra server round-trip
    expect(await twin.evaluate(label => window._item(label)!.delete(false), BARRIER)).toBe(true)
    await expect.poll(async () => (await firestore().collection('items').doc(barrierId!).get()).exists, { timeout: 30_000 }).toBe(false)
    for (const tab of [page, twin])
      await expect.poll(() => tab.evaluate(label => window._exists(label), BARRIER), { timeout: 30_000 }).toBe(false)
    expect(await held(), 'no tab holds any deleted item after stores and barrier settled').toEqual({
      primary: [],
      secondary: [],
    })
  } finally {
    await cdp
      .send('Network.emulateNetworkConditions', {
        offline: false,
        latency: 0,
        downloadThroughput: -1,
        uploadThroughput: -1,
      })
      .catch(() => {})
    await cdp.detach().catch(() => {})
    if (!twin.isClosed()) await twin.close()
  }
})

test('items deleted from outside disappear in sibling tabs and stay gone after the primary tab closes', async ({ page }) => {
  // witness for allow get on missing items documents (firestore.rules): an outside deletion puts
  // the doc into limbo on the primary tab; on the old rules PERMISSION_DENIED wrote a readTime-0
  // sentinel (b/217189216) that secondary tabs never read and that also survived primary lease
  // handoff (SyncEngine applyPrimaryState ordering). phase 1 checks 2 tabs, phase 2 checks 3 tabs
  // with primary closed 10 s after the last outside deletion (probe variant v24)
  const { encryptWithSecret } = await import('../../src/crypto.js')
  const secret = secretFor(ALICE, PHRASE)
  const createdIds: string[] = []
  const writeOutsideItem = async (text: string) => {
    const time = Date.now()
    const ref = firestore().collection('items').doc()
    const cipher = await encryptWithSecret(JSON.stringify({ user: ALICE.uid, time, text, attr: null }), secret)
    await ref.set({ user: ALICE.uid, time, hidden: false, text: null, attr: null, cipher })
    createdIds.push(ref.id)
    return ref.id
  }
  const writeOutsideStore = async (ownerId: string, value: unknown) => {
    const time = Date.now()
    const ref = firestore().collection('items').doc()
    const text = JSON.stringify({ name: `global_store_${ownerId}`, item: value })
    const cipher = await encryptWithSecret(JSON.stringify({ user: ALICE.uid, time, hidden: true, text, attr: null }), secret)
    await ref.set({ user: ALICE.uid, time, hidden: true, text: null, attr: null, cipher })
    createdIds.push(ref.id)
    return ref.id
  }
  // tool's two-transaction delete shape (lib/mindpage_item.py delete_captured + _delete_store)
  const deleteOutsideToolShape = async (itemId: string, storeId?: string) => {
    const db = firestore()
    const itemRef = db.collection('items').doc(itemId)
    const itemDeleted = await db.runTransaction(async tx => {
      const snap = await tx.get(itemRef)
      if (!snap.exists) return false
      tx.delete(itemRef)
      return true
    })
    if (itemDeleted && storeId) {
      const storeRef = db.collection('items').doc(storeId)
      await db.runTransaction(async tx => {
        const [itemSnap, storeSnap] = await Promise.all([tx.get(itemRef), tx.get(storeRef)])
        if (itemSnap.exists || !storeSnap.exists) return false
        tx.delete(storeRef)
        return true
      })
    }
  }
  const waitHolding = async (tabs: Page[], labels: string[], withStores: string[]) => {
    for (const tab of tabs) {
      await expect
        .poll(
          () =>
            tab.evaluate(
              ({ ls, st }) =>
                ls.every(l => window._exists(l)) &&
                st.every(l => (window._item(l, true) as any)?._global_store?._e2e == 1) &&
                window._server_confirmed &&
                (window as any).__hiddenAuthoritative,
              { ls: labels, st: withStores }
            ),
          { message: `tab holds ${labels.join(', ')} with authority`, timeout: 30_000 }
        )
        .toBe(true)
    }
  }

  // capture Firestore SDK debug logs before persistence starts (as editor2.spec.ts) to prove all
  // tabs share one persistent cache (tried=true), P1 alone holds the primary lease & Watch during
  // all deletions, and a surviving tab takes the lease & opens Watch after P1 closes
  const sdkLogs = (tab: Page) =>
    tab.addInitScript(() => {
      const timer = setInterval(() => {
        const fb = (window as any).firebase
        if (!fb?.onLog || !fb?.firestore?.setLogLevel) return
        clearInterval(timer)
        const sdk: string[] = ((window as any).__sdk_logs = [])
        fb.firestore.setLogLevel('debug')
        fb.onLog((e: { message: string }) => sdk.push(e.message), { level: 'debug' })
      }, 1)
    })
  const leaseState = (tab: Page) =>
    tab.evaluate(() => {
      const sdk: string[] = (window as any).__sdk_logs ?? []
      return {
        tried: sdk.some(m => /updateClientMetadataAndTryBecomePrimary/.test(m)),
        leaseCount: sdk.filter(m => /Client is eligible for a primary lease/.test(m)).length,
        watched: sdk.some(m => /RPC 'Listen' stream .* sending:/.test(m)),
      }
    })
  const heldByTab = async (tabs: ReadonlyArray<readonly [string, Page]>, labels: string[]) =>
    Object.fromEntries(
      await Promise.all(
        tabs.map(async ([name, tab]) => [name, await tab.evaluate(ls => ls.filter(l => window._exists(l)), labels)])
      )
    )

  const permErrors: string[] = []
  const watchPerm = (name: string, tab: Page) =>
    tab.on('console', m => {
      // (the debug logs echo the anonymous seed's documents, whose text can hold the words: permission_lines.ts)
      if (isPermissionError(m.text())) permErrors.push(`${name}: ${m.text()}`)
    })

  // keep the fixture page unused so closing the primary tab (p1) leaves Playwright's fixture intact
  const p1 = await page.context().newPage()
  let p2: Page | null = null
  let p3: Page | null = null
  watchPerm('P1', p1)
  try {
    await sdkLogs(p1)
    await isolateEmulatorWebChannelPosts(p1)
    await withSecret(p1)
    await loadUser(p1, ALICE)
    await waitForApp(p1)
    await expect
      .poll(() => p1.evaluate(() => window._server_confirmed && (window as any).__hiddenAuthoritative), { timeout: 30_000 })
      .toBe(true)

    // phase 1: two tabs in one browser context; P1 holds primary & Watch, P2 shares the persistent
    // cache as secondary; one outside deletion drops the item in BOTH tabs under one bounded poll
    p2 = await page.context().newPage()
    watchPerm('P2', p2)
    await sdkLogs(p2)
    await isolateEmulatorWebChannelPosts(p2)
    await p2.goto('/')
    await waitForApp(p2)

    const P1_LABEL = '#e2e_ext_del_p1'
    const p1ItemId = await writeOutsideItem(`${P1_LABEL} outside item`)
    const p1StoreId = await writeOutsideStore(p1ItemId, { _e2e: 1 })
    await waitHolding([p1, p2], [P1_LABEL], [P1_LABEL])
    expect(
      { P1: await leaseState(p1), P2: await leaseState(p2) },
      'P1 alone holds the primary lease and Watch while P2 shares the persistent cache as secondary'
    ).toEqual({
      P1: { tried: true, leaseCount: 1, watched: true },
      P2: { tried: true, leaseCount: 0, watched: false },
    })

    await deleteOutsideToolShape(p1ItemId, p1StoreId)
    await expect
      .poll(() => heldByTab([['P1', p1], ['P2', p2!]], [P1_LABEL]), {
        message: 'both tabs dropped outside-deleted item in phase 1',
        timeout: 15_000,
      })
      .toEqual({ P1: [], P2: [] })

    // phase 2: three tabs in the same browser context; outside deletions drop in all three tabs
    // BEFORE closing primary P1 at +10 s (v24), then a survivor takes the primary lease & opens
    // Watch and both survivors sync a post-close outside barrier while holding none of the items
    p3 = await page.context().newPage()
    watchPerm('P3', p3)
    await sdkLogs(p3)
    await isolateEmulatorWebChannelPosts(p3)
    await p3.goto('/')
    await waitForApp(p3)

    const PHASE2_LABELS = ['#e2e_ext_del_a', '#e2e_ext_del_b', '#e2e_ext_del_c']
    const idA = await writeOutsideItem(`${PHASE2_LABELS[0]} outside a`)
    const storeA = await writeOutsideStore(idA, { _e2e: 1 })
    const idB = await writeOutsideItem(`${PHASE2_LABELS[1]} outside b`)
    await p1.evaluate(text => void window._create(text), `${PHASE2_LABELS[2]} page c`)
    let idC: string | null = null
    await expect.poll(async () => (idC = await savedId(p1, PHASE2_LABELS[2])), { timeout: 30_000 }).toBeTruthy()
    createdIds.push(idC!)
    await p1.evaluate(l => void (window._item(l)!.global_store._e2e = 1), PHASE2_LABELS[2])
    let storeC: string | null = null
    await expect.poll(async () => (storeC = await findStoreDoc(`global_store_${idC}`)), { timeout: 30_000 }).not.toBeNull()
    createdIds.push(storeC!)
    await waitHolding([p1, p2, p3], PHASE2_LABELS, [PHASE2_LABELS[0], PHASE2_LABELS[2]])
    expect(
      { P1: await leaseState(p1), P2: await leaseState(p2), P3: await leaseState(p3) },
      'P1 alone holds the primary lease and Watch before phase-2 outside deletions'
    ).toEqual({
      P1: { tried: true, leaseCount: 1, watched: true },
      P2: { tried: true, leaseCount: 0, watched: false },
      P3: { tried: true, leaseCount: 0, watched: false },
    })

    await Promise.all([
      deleteOutsideToolShape(idA, storeA),
      deleteOutsideToolShape(idB),
      deleteOutsideToolShape(idC!, storeC!),
    ])
    const lastDelAt = Date.now()

    // use the 10 s pre-close window to prove P2 and P3 already dropped all three items BEFORE P1
    // closes (one deadline polling all three tabs together and naming any tab still holding items)
    await expect
      .poll(() => heldByTab([['P1', p1], ['P2', p2!], ['P3', p3!]], PHASE2_LABELS), {
        message: 'all three tabs dropped phase-2 outside-deleted items before primary P1 closed',
        timeout: 10_000,
      })
      .toEqual({ P1: [], P2: [], P3: [] })

    const remMs = 10_000 - (Date.now() - lastDelAt)
    if (remMs > 0) await new Promise(r => setTimeout(r, remMs))

    const beforeClose = new Map(
      await Promise.all([p1, p2, p3].map(async tab => [tab, await leaseState(tab)] as const))
    )
    expect(
      { P1: beforeClose.get(p1), P2: beforeClose.get(p2), P3: beforeClose.get(p3) },
      'P1 alone held the primary lease and Watch through all phase-2 deletions'
    ).toEqual({
      P1: { tried: true, leaseCount: 1, watched: true },
      P2: { tried: true, leaseCount: 0, watched: false },
      P3: { tried: true, leaseCount: 0, watched: false },
    })

    const closed = p1
    const survivors: readonly (readonly [string, Page])[] = [
      ['P2', p2],
      ['P3', p3],
    ]
    await closed.close()

    // prove a surviving secondary took the primary lease and opened Watch after the close
    await expect
      .poll(
        async () => {
          const states = await Promise.all(
            survivors.map(async ([, tab]) => {
              const prev = beforeClose.get(tab)!
              const cur = await leaseState(tab)
              return {
                gainedLease: cur.leaseCount > prev.leaseCount,
                openedWatch: cur.watched && !prev.watched,
                watched: cur.watched,
              }
            })
          )
          return {
            handedOff: states.filter(s => s.gainedLease && s.openedWatch).length,
            watching: states.filter(s => s.watched).length,
          }
        },
        { message: 'a surviving tab took the primary lease and opened Watch after close', timeout: 15_000 }
      )
      .toEqual({ handedOff: 1, watching: 1 })

    // a post-close outside write reaches both survivors over the new primary's Watch stream while
    // neither holds any of the deleted items
    const BARRIER = '#e2e_ext_del_barrier'
    const barrierId = await writeOutsideItem(`${BARRIER} post-close sync witness`)
    await expect
      .poll(() => heldByTab(survivors, [BARRIER]), {
        message: 'both surviving tabs synced post-close outside barrier after primary handoff',
        timeout: 15_000,
      })
      .toEqual(Object.fromEntries(survivors.map(([name]) => [name, [BARRIER]])))
    expect(
      await heldByTab(survivors, PHASE2_LABELS),
      'neither surviving tab holds any outside-deleted item after primary handoff and barrier'
    ).toEqual(Object.fromEntries(survivors.map(([name]) => [name, []])))

    const deletedIds = [p1ItemId, p1StoreId, idA, storeA, idB, idC!, storeC!]
    const leftInEmulator = (await Promise.all(deletedIds.map(id => firestore().collection('items').doc(id).get()))).filter(d => d.exists).length
    expect(leftInEmulator, 'all outside-deleted items and stores are absent in emulator').toBe(0)
    expect(permErrors, 'no PERMISSION_DENIED errors across tabs').toEqual([])

    // clean up the barrier through a surviving tab so no residue remains for later serial rows
    expect(await survivors[0][1].evaluate(l => window._item(l)!.delete(false), BARRIER)).toBe(true)
    await expect.poll(async () => (await firestore().collection('items').doc(barrierId).get()).exists, { timeout: 30_000 }).toBe(false)
    await expect
      .poll(() => heldByTab(survivors, [BARRIER]), { timeout: 15_000 })
      .toEqual(Object.fromEntries(survivors.map(([name]) => [name, []])))
  } finally {
    for (const tab of [p3, p2, p1]) if (tab && !tab.isClosed()) await tab.close().catch(() => {})
    for (const id of createdIds) await firestore().collection('items').doc(id).delete().catch(() => {})
  }
})

test('a removal arriving during a held save of the same item is deferred and removes the item once the save settles', async ({ page }) => {
  // witness for deferred removal reconciliation end-to-end in the Body layout: page A saves an
  // edit on an item and its save is held open on Write/channel (history append after updateDoc
  // commits, reusing the store_propagation.spec.ts parseHistoryItemMatch + personal.spec.ts
  // Write/channel route-fallback hold pattern). while held (saving=true, saveTask active), the
  // same item is deleted from outside using the two-step tool transaction shape of the 3 December
  // row. page A observes the removal on its Listen stream and completes the apply_changes snapshot
  // while keeping the item on screen, then after release reconciles via getDocFromServer and
  // removes the item without a reload, without reconcile retry errors or unhandled errors, and
  // without coming back after a later remote change of another item or a reload.
  const { encryptWithSecret } = await import('../../src/crypto.js')
  const secret = secretFor(ALICE, PHRASE)
  const createdIds: string[] = []
  const writeOutsideItem = async (text: string, time = Date.now()) => {
    const ref = firestore().collection('items').doc()
    const cipher = await encryptWithSecret(JSON.stringify({ user: ALICE.uid, time, text, attr: null }), secret)
    await ref.set({ user: ALICE.uid, time, hidden: false, text: null, attr: null, cipher })
    createdIds.push(ref.id)
    return ref.id
  }
  const updateOutsideItem = async (itemId: string, text: string, time = Date.now()) => {
    const cipher = await encryptWithSecret(JSON.stringify({ user: ALICE.uid, time, text, attr: null }), secret)
    await firestore().collection('items').doc(itemId).set({
      user: ALICE.uid,
      time,
      hidden: false,
      text: null,
      attr: null,
      cipher,
    })
  }
  // tool's transaction delete shape (same as the 3 December row above)
  const deleteOutsideToolShape = async (itemId: string) => {
    const db = firestore()
    const itemRef = db.collection('items').doc(itemId)
    return db.runTransaction(async tx => {
      const snap = await tx.get(itemRef)
      if (!snap.exists) return false
      tx.delete(itemRef)
      return true
    })
  }
  const parseHistoryItemMatch = (body: string, itemId: string): boolean => {
    const params = new URLSearchParams(body)
    for (const [k, v] of params.entries()) {
      if (!/^req\d+___data__$/.test(k)) continue
      try {
        const parsed = JSON.parse(v)
        if (
          Array.isArray(parsed?.writes) &&
          parsed.writes.some(
            (w: any) =>
              /\/documents\/history\//.test(String(w?.update?.name ?? '')) &&
              w?.update?.fields?.item?.stringValue === itemId
          )
        ) {
          return true
        }
      } catch {}
    }
    return false
  }

  const TARGET_LABEL = '#e2e_defer_del_target'
  const KEEP_LABEL = '#e2e_defer_del_keep'
  const OTHER_LABEL = '#e2e_defer_del_other'
  const EDITED_TEXT = `${TARGET_LABEL} edited during held save`
  const OTHER_AFTER_TEXT = `${OTHER_LABEL} remote follow-up after`

  const p = await page.context().newPage()
  const reconcileErrors: string[] = []
  const permErrors: string[] = []
  const pageErrors: string[] = []
  const listenDocAddTargets: string[] = []
  let targetId = ''
  let keepId = ''
  let otherId = ''
  let historyHeld = false
  let releaseHistory = () => {}
  const historyGate = new Promise<void>(resolve => {
    releaseHistory = resolve
  })
  const holdHistoryRoute = async (route: Route) => {
    const req = route.request()
    if (req.method() == 'POST' && targetId) {
      const body = req.postData() ?? ''
      if (parseHistoryItemMatch(body, targetId)) {
        historyHeld = true
        await historyGate
      }
    }
    await route.fallback()
  }
  const onConsole = (m: ConsoleMessage) => {
    const text = m.text()
    if (text.includes('could not reconcile deferred remote change')) reconcileErrors.push(text)
    if (isPermissionError(text)) permErrors.push(text)
  }
  const onPageError = (e: Error) => {
    pageErrors.push(e.message || String(e))
  }
  const onRequest = (req: Request) => {
    if (req.method() != 'POST' || !/Firestore\/Listen\/channel/.test(req.url()) || !targetId) return
    let body = req.postData() ?? ''
    try {
      body = decodeURIComponent(body)
    } catch {}
    if (body.includes('"addTarget"') && body.includes(`documents/items/${targetId}`)) {
      listenDocAddTargets.push(body.slice(0, 240))
    }
  }
  p.on('console', onConsole)
  p.on('pageerror', onPageError)
  p.on('request', onRequest)

  let cleanupRefusals = 0
  try {
    await p.addInitScript(() => {
      const timer = setInterval(() => {
        const fb = (window as any).firebase
        if (!fb?.onLog || !fb?.firestore?.setLogLevel) return
        clearInterval(timer)
        const sdk: string[] = ((window as any).__sdk_logs = [])
        fb.firestore.setLogLevel('debug')
        fb.onLog((e: { message: string }) => sdk.push(e.message), { level: 'debug' })
      }, 1)
    })
    await isolateEmulatorWebChannelPosts(p)
    await withSecret(p)
    await p.evaluate(() => localStorage.removeItem('mindpage_scroller'))
    await loadUser(p, ALICE)
    await waitForApp(p)
    await expect
      .poll(
        () =>
          p.evaluate(
            () =>
              window._server_confirmed &&
              window._server_current &&
              (window as any).__hiddenAuthoritative &&
              (window.__items as any[]).every(i => !!i.savedId && !i.saving && !i.saveTask)
          ),
        { message: 'page A ready and settled in Body layout', timeout: 30_000 }
      )
      .toBe(true)
    expect(
      await p.evaluate(() => ({
        mode: (window as any)._scroller_mode,
        scrollerAttr: document.documentElement.dataset.scroller ?? null,
      })),
      'page A runs in the old Body layout'
    ).toEqual({ mode: 'body', scrollerAttr: null })

    const now = Date.now()
    otherId = await writeOutsideItem(`${OTHER_LABEL} remote follow-up before`, now + 10)
    keepId = await writeOutsideItem(`${KEEP_LABEL} untouched neighbor`, now + 20)
    targetId = await writeOutsideItem(`${TARGET_LABEL} original body`, now + 30)

    await expect
      .poll(
        () =>
          p.evaluate(
            labels =>
              labels.every(l => window._exists(l)) &&
              window._server_confirmed &&
              window._server_current &&
              (window as any).__hiddenAuthoritative,
            [TARGET_LABEL, KEEP_LABEL, OTHER_LABEL]
          ),
        { message: 'page A holds target, keep, and other items', timeout: 30_000 }
      )
      .toBe(true)

    const targetLocalId = await p.evaluate(id => {
      const raw = (window.__items as any[]).find(i => i.savedId === id)
      return raw ? String(raw.id) : null
    }, targetId)
    expect(targetLocalId, 'target item has a local id on page A').toBeTruthy()

    // reveal the list if the newly added items are folded under the session toggle
    const targetBox = p.locator(`.column:not(.hidden) .super-container:not(.hidden) > .container[data-item-id="${targetLocalId}"]`)
    if ((await targetBox.count()) === 0) {
      const showToggle = p.locator('.toggle.show').first()
      await expect(showToggle, 'session fold toggle is visible when target is folded').toBeVisible({ timeout: 15_000 })
      await showToggle.click()
    }
    await expect(targetBox, 'target item is visible on page A').toBeVisible({ timeout: 15_000 })

    const readOtherItems = () =>
      p.evaluate(id => {
        return (window.__items as any[])
          .filter(i => i.savedId !== id)
          .map(i => ({
            savedId: String(i.savedId ?? ''),
            text: String(i.text ?? ''),
            savedText: String(i.savedText ?? ''),
            time: Number(i.time ?? 0),
            savedTime: Number(i.savedTime ?? 0),
          }))
          .sort((a, b) => a.savedId.localeCompare(b.savedId))
      }, targetId)
    const othersBefore = await readOtherItems()
    expect(othersBefore.some(i => i.savedId === keepId), 'keep item captured in baseline').toBe(true)
    expect(othersBefore.some(i => i.savedId === otherId), 'other item captured in baseline').toBe(true)

    // hold saveItem's history write on Write/channel (runs ahead of isolateEmulatorWebChannelPosts
    // and passes through via route.fallback() once released)
    await p.route('**/Write/channel**', holdHistoryRoute)

    // edit the target item on page A with real contacts and close its editor to trigger saveItem
    await targetBox.locator(`#item-${targetLocalId}`).click()
    const ta = p.locator(`#textarea-${targetLocalId}`)
    await expect(ta, 'target editor textarea opened').toBeVisible({ timeout: 10_000 })
    await expect(ta, 'target editor textarea focused').toBeFocused({ timeout: 10_000 })
    await ta.fill(EDITED_TEXT)
    await p.keyboard.press('Shift+Enter')

    // wait until updateDoc has committed and saveItem is held inside its history append, with
    // saving=true and saveTask active (hasLocalIntent === true) and updateDoc's snapshot settled
    await expect
      .poll(
        async () => {
          const state = await p.evaluate(id => {
            const raw = (window.__items as any[]).find(i => i.savedId === id)
            const auth = (window as any).__hiddenAuthorityState?.()
            return {
              saving: !!raw?.saving,
              hasSaveTask: !!raw?.saveTask,
              editing: !!raw?.editing,
              text: raw?.text ?? null,
              savedText: raw?.savedText ?? null,
              serverCurrent: !!window._server_current,
              snapSettled: !!auth && auth.lastCompletedSnapshotN === auth.latestDecision?.receiptN,
            }
          }, targetId)
          return { historyHeld, ...state }
        },
        { message: 'saveItem held open on history write with updateDoc settled', timeout: 30_000 }
      )
      .toEqual({
        historyHeld: true,
        saving: true,
        hasSaveTask: true,
        editing: false,
        text: EDITED_TEXT,
        savedText: EDITED_TEXT,
        serverCurrent: true,
        snapSettled: true,
      })

    const snapBeforeDelete = await p.evaluate(() => (window as any).__hiddenAuthorityState().lastCompletedSnapshotN as number)
    const sdkMark = await p.evaluate(() => ((window as any).__sdk_logs as string[] | undefined)?.length ?? 0)
    expect(listenDocAddTargets, 'no single-doc Listen read for target before outside deletion').toEqual([])

    // delete the same item from outside while page A's save is still held open
    expect(await deleteOutsideToolShape(targetId), 'outside transaction deleted target item').toBe(true)
    expect((await firestore().collection('items').doc(targetId).get()).exists, 'target absent in emulator').toBe(false)

    // PROVE the removal reached page A during the held save and was set aside:
    // 1. Watch / SyncEngine resolved the outside deletion for items/<targetId> (limbo resolved,
    //    or direct documentDelete/documentRemove frame — matching both current rules and old rules
    //    where limbo resolves via PERMISSION_DENIED without a documentDelete frame)
    // 2. page A's items onSnapshot received and finished an apply_changes snapshot (batch.landed)
    // 3. while saving & saveTask are still held, the item stays in page A's list and DOM
    await expect
      .poll(
        () =>
          p.evaluate(
            ({ id, mark, prevSnap }) => {
              const sdk: string[] = (window as any).__sdk_logs ?? []
              const after = sdk.slice(mark)
              const sawWatchRemove = after.some(
                m =>
                  m.includes(`Document no longer in limbo: items/${id}`) ||
                  (/document(Delete|Remove)/.test(m) && m.includes(`/documents/items/${id}`))
              )
              const auth = (window as any).__hiddenAuthorityState?.()
              const latest = auth?.latestDecision ?? null
              const appliedChangeSnap =
                !!auth &&
                !!latest &&
                latest.action === 'apply_changes' &&
                latest.receiptN > prevSnap &&
                auth.lastCompletedSnapshotN >= latest.receiptN
              const raw = (window.__items as any[]).find(i => i.savedId === id)
              return {
                sawWatchRemove,
                appliedChangeSnap,
                stillHeldSaving: !!raw?.saving && !!raw?.saveTask,
                stillInItems: !!raw,
              }
            },
            { id: targetId, mark: sdkMark, prevSnap: snapBeforeDelete }
          ),
        { message: 'removal reached page A during held save and was set aside', timeout: 15_000 }
      )
      .toEqual({
        sawWatchRemove: true,
        appliedChangeSnap: true,
        stillHeldSaving: true,
        stillInItems: true,
      })

    expect(await p.evaluate(l => window._exists(l), TARGET_LABEL), 'target still exists in page A while save held').toBe(true)
    expect(await p.locator(`#super-container-${targetLocalId}`).count(), 'target still in DOM while save held').toBe(1)

    const listenReadsAtRelease = listenDocAddTargets.length

    // release the held save; saveItem's finally schedules reconcileDeferred -> getDocFromServer
    releaseHistory()
    await p.unroute('**/Write/channel**', holdHistoryRoute)

    // assert the item leaves page A without a reload and without reconcile retry errors
    await expect
      .poll(
        async () => ({
          exists: await p.evaluate(l => window._exists(l), TARGET_LABEL),
          inRawItems: await p.evaluate(id => (window.__items as any[]).some(i => i.savedId === id), targetId),
          inDom: await p.locator(`#super-container-${targetLocalId}`).count(),
          reconcileErrors: reconcileErrors.length,
          firstReconcileError: reconcileErrors[0] ?? null,
        }),
        {
          message: 'target item leaves page A without reload and with no reconcile retry error after save release',
          timeout: 15_000,
        }
      )
      .toEqual({
        exists: false,
        inRawItems: false,
        inDom: 0,
        reconcileErrors: 0,
        firstReconcileError: null,
      })

    // second half of the deferral proof: reconcileDeferredRemoteChange is the only caller of
    // getDocFromServer on an existing items/<id>, so a post-release addTarget proves the deferral
    // marker was set during the held save and settled by reconciliation
    expect(
      listenDocAddTargets.length - listenReadsAtRelease,
      'exactly one post-release reconcile getDocFromServer read for deferred removal'
    ).toBe(1)
    expect(reconcileErrors, 'no could not reconcile deferred remote change console lines').toEqual([])
    expect(pageErrors, 'no unhandled errors on page A').toEqual([])
    expect(permErrors, 'no PERMISSION_DENIED errors on page A').toEqual([])
    expect(await readOtherItems(), 'no other item changed after deferred removal settled').toEqual(othersBefore)

    // one further remote change of another item: target must not come back and untouched items stay equal
    await updateOutsideItem(otherId, OTHER_AFTER_TEXT)
    await expect
      .poll(() => p.evaluate(l => window._item(l, true)?.text ?? null, OTHER_LABEL), {
        message: 'page A received subsequent remote change of another item',
        timeout: 15_000,
      })
      .toBe(OTHER_AFTER_TEXT)
    await expect.poll(() => p.evaluate(() => window._server_current), { timeout: 15_000 }).toBe(true)
    expect(await p.evaluate(l => window._exists(l), TARGET_LABEL), 'target stays gone after remote change of another item').toBe(false)
    expect(await p.evaluate(id => (window.__items as any[]).some(i => i.savedId === id), targetId), 'target absent from __items').toBe(false)
    expect(await p.locator(`#super-container-${targetLocalId}`).count(), 'target absent from DOM').toBe(0)
    expect(
      (await readOtherItems()).filter(i => i.savedId !== otherId),
      'untouched items unchanged after remote change of another item'
    ).toEqual(othersBefore.filter(i => i.savedId !== otherId))
    expect(reconcileErrors, 'still no reconcile retry errors after remote change').toEqual([])
    expect(pageErrors, 'still no unhandled errors after remote change').toEqual([])
    expect(permErrors, 'still no PERMISSION_DENIED errors after remote change').toEqual([])

    // after a reload: still in Body layout, target still gone, other items intact
    await p.reload()
    await waitForApp(p)
    await expect
      .poll(
        () =>
          p.evaluate(
            () => window._server_confirmed && window._server_current && (window as any).__hiddenAuthoritative
          ),
        { message: 'page A settled after reload', timeout: 30_000 }
      )
      .toBe(true)
    expect(
      await p.evaluate(() => ({
        mode: (window as any)._scroller_mode,
        scrollerAttr: document.documentElement.dataset.scroller ?? null,
      })),
      'page A stays in the old Body layout after reload'
    ).toEqual({ mode: 'body', scrollerAttr: null })
    expect(await p.evaluate(l => window._exists(l), TARGET_LABEL), 'target stays gone after reload').toBe(false)
    expect(await p.evaluate(id => (window.__items as any[]).some(i => i.savedId === id), targetId), 'target absent from __items after reload').toBe(false)
    expect(await p.evaluate(l => window._item(l, true)?.text ?? null, OTHER_LABEL), 'other item keeps remote update after reload').toBe(OTHER_AFTER_TEXT)
    // transient in-tab time bumps from create/remote-add reset to savedTime on reload, so compare
    // persisted fields and verify time === savedTime on untouched items after reload
    const persistedOf = (rows: typeof othersBefore) =>
      rows
        .filter(i => i.savedId !== otherId)
        .map(({ savedId, text, savedText, savedTime }) => ({ savedId, text, savedText, savedTime }))
    const othersAfterReload = await readOtherItems()
    expect(persistedOf(othersAfterReload), 'untouched items unchanged after reload').toEqual(persistedOf(othersBefore))
    expect(
      othersAfterReload.filter(i => i.savedId !== otherId).every(i => i.time === i.savedTime),
      'untouched items reloaded with time === savedTime'
    ).toBe(true)
    expect(reconcileErrors, 'no reconcile retry errors after reload').toEqual([])
    expect(pageErrors, 'no unhandled errors after reload').toEqual([])
    expect(permErrors, 'no PERMISSION_DENIED errors after reload').toEqual([])

    // clean up surviving test fixtures through page A before server-side sweep
    for (const label of [KEEP_LABEL, OTHER_LABEL]) {
      expect(await p.evaluate(l => window._item(l, true)?.delete(false) ?? false, label), `delete ${label} in page`).toBe(true)
    }
    await expect
      .poll(
        async () =>
          (await Promise.all([keepId, otherId].map(id => firestore().collection('items').doc(id).get()))).filter(
            d => d.exists
          ).length,
        { message: 'fixture items deleted on server', timeout: 30_000 }
      )
      .toBe(0)
  } finally {
    releaseHistory()
    await p.unroute('**/Write/channel**', holdHistoryRoute).catch(() => {})
    p.off('console', onConsole)
    p.off('pageerror', onPageError)
    p.off('request', onRequest)
    if (!p.isClosed()) await p.close().catch(() => {})
    for (const id of createdIds) {
      await firestore()
        .collection('items')
        .doc(id)
        .delete()
        .catch(() => {
          cleanupRefusals++
        })
    }
  }
  expect(cleanupRefusals, 'unconditional server cleanup of all created fixture ids succeeded').toBe(0)
})

test('signed-in global_store wake: startup child stays parked before initialized and saves on retry; post-init child persists on savedId while its 1 s timer stays held', async ({ page }) => {
  await withSecret(page)
  await loadUser(page, ALICE)
  await waitForApp(page)
  await isolateEmulatorWebChannelPosts(page)
  const createdDocs = new Set<string>()
  let reloaded = false
  let hookTabId: string | null = null
  let hookDocId: string | null = null
  let childTabId: string | null = null
  let childId: string | null = null
  let childStoreDocId: string | null = null
  let wakeChildTabId: string | null = null
  let wakeChildId: string | null = null
  let wakeStoreDocId: string | null = null
  let releaseCreateWrite = () => {}
  const createWriteRelease = new Promise<void>(r => {
    releaseCreateWrite = r
  })
  let heldCreateWrite = false
  let releaseWakeWrite = () => {}
  const wakeWriteRelease = new Promise<void>(r => {
    releaseWakeWrite = r
  })
  let heldWakeWrite = false
  const holdWakeWriteRoute = async (route: Parameters<Parameters<typeof page.route>[1]>[0]) => {
    const req = route.request()
    if (req.method() == 'POST') {
      const rawBody = req.postData() ?? ''
      let body = rawBody
      try {
        body = decodeURIComponent(rawBody)
      } catch {}
      if (body.includes('/documents/items/')) {
        heldWakeWrite = true
        await wakeWriteRelease
      }
    }
    await route.fallback()
  }
  const holdWriteRoute = async (route: Parameters<Parameters<typeof page.route>[1]>[0]) => {
    const req = route.request()
    if (req.method() == 'POST') {
      const rawBody = req.postData() ?? ''
      let body = rawBody
      try {
        body = decodeURIComponent(rawBody)
      } catch {}
      if (body.includes('/documents/items/')) {
        heldCreateWrite = true
        await createWriteRelease
      }
    }
    await route.fallback()
  }
  const errors: string[] = []
  let reloadInitializedLog = false
  let watchingReload = false
  page.on('console', m => {
    const text = m.text()
    if (/saveHiddenItem called before initialized|stopping task 'save_global_store'/.test(text)) errors.push(text)
    if (watchingReload && /initialized \d+ items/.test(text)) reloadInitializedLog = true
  })
  try {
    // seed an #_init item that creates #e2e_init_store_child and writes its global_store during
    // initItems(), and traps resolve_height on items[0] (always in the first renderRange chunk)
    // so initialized stays false across the create acknowledgement until we release it
    const hookText = [
      '#e2e_init_store_hook #_init',
      '```js',
      'function _init() {',
      '  if (!window.__e2eAllowStartupHold) return',
      "  if (_item('#e2e_init_store_child', true)) return",
      "  const child = _create('#e2e_init_store_child startup store owner')",
      '  window.__e2eStartupChildTabId = child.id',
      '  child.global_store.fromInit = 1',
      '  const target = window.__items[0]',
      '  let realResolve = null',
      '  let released = false',
      '  window.__e2eHoldInit = {',
      '    armed: false,',
      '    release: () => {',
      '      released = true',
      '      if (realResolve) {',
      '        const fn = realResolve',
      '        realResolve = null',
      '        fn(100)',
      '      }',
      '    },',
      '  }',
      "  Object.defineProperty(target, 'resolve_height', {",
      '    configurable: true,',
      '    get: () =>',
      '      realResolve',
      '        ? h => {',
      '            window.__e2eHoldInit.armed = true',
      '            if (released) {',
      '              const fn = realResolve',
      '              realResolve = null',
      '              fn(h)',
      '            }',
      '          }',
      '        : null,',
      '    set: fn => {',
      '      if (fn) realResolve = fn',
      '      else if (released) realResolve = null',
      '    },',
      '  })',
      '}',
      '```',
    ].join('\n')
    hookTabId = await page.evaluate(text => {
      const id = (window._create(text) as any).id as string
      ;(window as any).__e2eHookTabId = id
      return id
    }, hookText)
    await expect
      .poll(
        async () =>
          (hookDocId = await page.evaluate(
            id => ((window.__items as any[]).find(i => i.id === id)?.savedId as string | undefined) ?? null,
            hookTabId!
          )),
        { timeout: 30_000 }
      )
      .toBeTruthy()
    createdDocs.add(hookDocId!)

    // on the next load, opt in to the #e2e_init_store_hook hold and hold the parked 1 s retry
    // timer of the startup child's save_global_store at dispatch
    await page.addInitScript(() => {
      ;(window as any).__e2eAllowStartupHold = true
      const realSetTimeout = window.setTimeout.bind(window)
      const seen = new WeakSet<object>()
      const heldRetries: Array<{ task: unknown; fn: TimerHandler; args: unknown[]; fired: boolean }> = []
      window.setTimeout = ((fn: TimerHandler, delay?: number, ...args: unknown[]) => {
        const id = (window as any).__e2eStartupChildTabId as string | undefined
        const raw = id ? ((window as any).__items as any[])?.find((i: any) => i.id === id) : null
        const task = raw?.tasks?.save_global_store
        if (raw && task && !seen.has(task)) {
          seen.add(task)
          if (delay === 1000 && !raw.savedId) {
            heldRetries.push({ task, fn, args, fired: false })
            return -heldRetries.length
          }
        }
        return realSetTimeout(fn, delay, ...args)
      }) as typeof window.setTimeout
      ;(window as any).__e2eStartup = {
        heldRetries,
        restore: () => {
          window.setTimeout = realSetTimeout
        },
        fireRetries: () => {
          window.setTimeout = realSetTimeout
          for (const h of heldRetries) {
            if (!h.fired) {
              h.fired = true
              realSetTimeout(h.fn, 0, ...h.args)
            }
          }
        },
      }
    })
    await page.route('**/Write/channel**', holdWriteRoute)
    watchingReload = true
    reloaded = true
    await page.reload()

    // precondition: first renderRange chunk is held (initialized=false), the create write is held,
    // and #e2e_init_store_child's save_global_store has parked with its 1 s timer held
    await expect.poll(() => heldCreateWrite, { message: '#e2e_init_store_child create held by route', timeout: 30_000 }).toBe(true)
    await expect
      .poll(
        () =>
          page.evaluate(() => {
            const st = (window as any).__e2eStartup
            const hold = (window as any).__e2eHoldInit
            const id = (window as any).__e2eStartupChildTabId as string | undefined
            const raw = id ? (window.__items as any[]).find(i => i.id === id) : null
            const task = raw?.tasks?.save_global_store ?? null
            const latest = [...(st?.heldRetries ?? [])].reverse()[0] ?? null
            return {
              initHeld: Boolean(hold?.armed),
              unsaved: Boolean(raw && !raw.savedId),
              parkedAndHeld: Boolean(raw && !raw.savedId && task && latest && latest.task === task && !latest.fired),
            }
          }),
        { message: 'save_global_store parked while first renderRange chunk is held before initialized', timeout: 30_000 }
      )
      .toEqual({ initHeld: true, unsaved: true, parkedAndHeld: true })
    childTabId = await page.evaluate(() => ((window as any).__e2eStartupChildTabId as string | undefined) ?? null)
    expect(childTabId, 'captured startup child tab id').toBeTruthy()
    expect(reloadInitializedLog, 'app not yet initialized before create acknowledgement').toBe(false)

    // release ONLY the create write: savedId arrives while initialized is STILL false
    releaseCreateWrite()
    await page.unroute('**/Write/channel**', holdWriteRoute)
    await expect
      .poll(
        async () =>
          (childId = await page.evaluate(
            id => ((window.__items as any[]).find(i => i.id === id)?.savedId as string | undefined) ?? null,
            childTabId!
          )),
        { timeout: 30_000 }
      )
      .toBeTruthy()
    createdDocs.add(childId!)
    // give any erroneous premature wake a turn to run while initialized is still false
    await page.evaluate(() => new Promise(r => setTimeout(r, 50)))
    expect(reloadInitializedLog, 'app still not initialized after create acknowledgement').toBe(false)
    expect(
      await page.evaluate(id => {
        const st = (window as any).__e2eStartup
        const raw = (window.__items as any[]).find(i => i.id === id) ?? null
        const latest = [...(st?.heldRetries ?? [])].reverse()[0] ?? null
        return {
          stillParked: Boolean(raw?.tasks?.save_global_store && latest && raw.tasks.save_global_store === latest.task),
        }
      }, childTabId!),
      'save_global_store stayed parked instead of hitting saveHiddenItem before initialized'
    ).toEqual({ stillParked: true })
    expect(errors, 'no saveHiddenItem-before-initialized error').toEqual([])

    // release the first render chunk (initialized=true), then let the parked 1 s retry run -> hidden store lands
    await page.evaluate(() => (window as any).__e2eHoldInit.release())
    await waitForApp(page)
    expect(reloadInitializedLog, 'app initialized after releasing first render chunk').toBe(true)
    await page.evaluate(() => (window as any).__e2eStartup.fireRetries())
    let storeDoc: { id: string; item: any } | null = null
    await expect
      .poll(async () => {
        storeDoc = await findStore(`global_store_${childId}`)
        return storeDoc?.item ?? null
      }, { message: 'hidden global store persisted after initialized', timeout: 30_000 })
      .toEqual({ fromInit: 1 })
    if (storeDoc) {
      childStoreDocId = (storeDoc as { id: string }).id
      createdDocs.add(childStoreDocId)
    }
    expect(errors).toEqual([])

    // phase 2 (once initialized): a parked global_store save on a second, post-init signed-in child
    // wakes on savedId and reaches Firestore WHILE its 1 s fallback timer stays held
    await page.evaluate(() => {
      const real = window.setTimeout.bind(window)
      const seen = new WeakSet<object>()
      const held: Array<{ task: unknown; fired: boolean }> = []
      window.setTimeout = ((fn: TimerHandler, delay?: number, ...args: unknown[]) => {
        const id = (window as any).__e2eWakeChildTabId as string | undefined
        const raw = id ? (window.__items as any[]).find(i => i.id === id) : null
        const task = raw?.tasks?.save_global_store
        if (raw && task && !seen.has(task)) {
          seen.add(task)
          if (delay === 1000 && !raw.savedId) {
            held.push({ task, fired: false })
            return -held.length
          }
        }
        return real(fn, delay, ...args)
      }) as typeof window.setTimeout
      ;(window as any).__e2eSignedInWake = {
        held,
        restore: () => {
          window.setTimeout = real
        },
      }
    })
    await page.route('**/Write/channel**', holdWakeWriteRoute)
    wakeChildTabId = await page.evaluate(() => {
      const it = window._create('#e2e_signed_in_wake post-init wake owner') as any
      ;(window as any).__e2eWakeChildTabId = it.id
      it.global_store.woken = 1
      return it.id as string
    })
    await expect.poll(() => heldWakeWrite, { message: '#e2e_signed_in_wake create held by route', timeout: 30_000 }).toBe(true)
    await expect
      .poll(
        () =>
          page.evaluate(id => {
            const held = ((window as any).__e2eSignedInWake?.held ?? []) as Array<{ task: unknown; fired: boolean }>
            const raw = (window.__items as any[]).find(i => i.id === id) ?? null
            const task = raw?.tasks?.save_global_store ?? null
            const latest = [...held].reverse()[0] ?? null
            return {
              unsaved: Boolean(raw && !raw.savedId),
              parkedAndHeld: Boolean(raw && !raw.savedId && task && latest && latest.task === task && !latest.fired),
            }
          }, wakeChildTabId!),
        { message: 'post-init signed-in save_global_store parked with 1 s timer held', timeout: 15_000 }
      )
      .toEqual({ unsaved: true, parkedAndHeld: true })
    releaseWakeWrite()
    await page.unroute('**/Write/channel**', holdWakeWriteRoute)
    await expect
      .poll(
        async () =>
          (wakeChildId = await page.evaluate(
            id => ((window.__items as any[]).find(i => i.id === id)?.savedId as string | undefined) ?? null,
            wakeChildTabId!
          )),
        { timeout: 30_000 }
      )
      .toBeTruthy()
    createdDocs.add(wakeChildId!)
    let wakeStoreDoc: { id: string; item: any } | null = null
    await expect
      .poll(async () => {
        wakeStoreDoc = await findStore(`global_store_${wakeChildId}`)
        return wakeStoreDoc?.item ?? null
      }, { message: 'signed-in save_global_store woke on savedId while 1 s timer stayed held', timeout: 15_000 })
      .toEqual({ woken: 1 })
    if (wakeStoreDoc) {
      wakeStoreDocId = (wakeStoreDoc as { id: string }).id
      createdDocs.add(wakeStoreDocId)
    }
    expect(
      await page.evaluate(() => ((window as any).__e2eSignedInWake?.held ?? []).every((h: any) => !h.fired)),
      'post-init held 1 s retry timer never fired'
    ).toBe(true)
    await page.evaluate(() => (window as any).__e2eSignedInWake?.restore?.())
    expect(errors).toEqual([])
  } finally {
    releaseCreateWrite()
    releaseWakeWrite()
    await page.unroute('**/Write/channel**', holdWriteRoute).catch(() => {})
    await page.unroute('**/Write/channel**', holdWakeWriteRoute).catch(() => {})
    await page
      .evaluate(() => {
        ;(window as any).__e2eHoldInit?.release?.()
        ;(window as any).__e2eStartup?.restore?.()
        ;(window as any).__e2eSignedInWake?.restore?.()
      })
      .catch(() => {})
    const settleTabId = async (tabId: string) =>
      page
        .evaluate(async id => {
          const deadline = Date.now() + 15_000
          while (Date.now() < deadline) {
            const raw = (window.__items as any[]).find(i => i.id === id)
            if (!raw || raw.savedId || raw.createFailed) return (raw?.savedId as string | undefined) ?? null
            await new Promise(r => setTimeout(r, 50))
          }
          return (((window.__items as any[]).find(i => i.id === id)?.savedId as string | undefined) ?? null)
        }, tabId)
        .catch(() => null)
    if (!page.isClosed()) {
      if (!reloaded && !hookDocId) {
        hookTabId ??= await page.evaluate(() => ((window as any).__e2eHookTabId as string | undefined) ?? null).catch(() => null)
        if (hookTabId) {
          hookDocId = await settleTabId(hookTabId)
          if (hookDocId) createdDocs.add(hookDocId)
        }
      }
      if (reloaded) {
        if (!childId) {
          childTabId ??= await page
            .evaluate(() => ((window as any).__e2eStartupChildTabId as string | undefined) ?? null)
            .catch(() => null)
          if (childTabId) {
            childId = await settleTabId(childTabId)
            if (childId) createdDocs.add(childId)
          }
        }
        if (!wakeChildId) {
          wakeChildTabId ??= await page
            .evaluate(() => ((window as any).__e2eWakeChildTabId as string | undefined) ?? null)
            .catch(() => null)
          if (wakeChildTabId) {
            wakeChildId = await settleTabId(wakeChildTabId)
            if (wakeChildId) createdDocs.add(wakeChildId)
          }
        }
      }
    }
    let cleanupErr: unknown = null
    for (const [ownerId, knownStoreId] of [
      [childId, childStoreDocId],
      [wakeChildId, wakeStoreDocId],
    ] as const) {
      if (!ownerId || knownStoreId) continue
      try {
        const storeId = await findStoreDoc(`global_store_${ownerId}`)
        if (storeId) createdDocs.add(storeId)
      } catch (e) {
        cleanupErr ??= e
      }
    }
    for (const id of createdDocs) {
      try {
        await firestore().collection('items').doc(id).delete()
      } catch (e) {
        cleanupErr ??= e
      }
    }
    if (cleanupErr) throw cleanupErr
  }
})

test('isolating emulator WebChannel POSTs forwards Listen and Write on distinct sockets while GET and REST fall through', async ({ browser }) => {
  // forwarding-contract check for emulator_webchannel.ts against an ordinary HTTP server:
  // Listen and Write POSTs are isolated onto distinct non-pooled upstream sockets with bodies and
  // replies preserved at both ends, while streaming GET and REST :commit fall through to the
  // browser's own transport (witnessed by a lower-priority route)
  const sockets = new Set<http.IncomingMessage['socket']>()
  const socketIds = new WeakMap<http.IncomingMessage['socket'], number>()
  let nextSockId = 1
  const webChannelPosts: { path: string; body: string; channel: string | undefined; contentType: string | undefined; socketId: number }[] = []
  const restCommits: string[] = []
  let streamRes: http.ServerResponse | null = null

  const readBody = (req: http.IncomingMessage) =>
    new Promise<string>((resolve, reject) => {
      const chunks: Buffer[] = []
      req.on('data', c => chunks.push(typeof c === 'string' ? Buffer.from(c) : c))
      req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
      req.on('error', reject)
    })

  const server = http.createServer(async (req, res) => {
    const reqPath = req.url ?? '/'
    const socketId = socketIds.get(req.socket) ?? -1
    const channelMatch = req.method === 'POST' ? reqPath.match(/^\/google\.firestore\.v1\.Firestore\/(Listen|Write)\/channel(?:\?|$)/) : null
    if (req.method === 'GET' && reqPath === '/') {
      res.writeHead(200, { 'Content-Type': 'text/plain' })
      res.end('ok')
    } else if (req.method === 'GET' && reqPath === '/favicon.ico') {
      res.writeHead(204)
      res.end()
    } else if (req.method === 'GET' && reqPath.startsWith('/google.firestore.v1.Firestore/Listen/channel')) {
      res.writeHead(200, { 'Content-Type': 'text/plain', 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store' })
      streamRes = res
      res.write('first-chunk\n')
    } else if (channelMatch) {
      const kind = channelMatch[1].toLowerCase()
      webChannelPosts.push({
        path: reqPath,
        body: await readBody(req),
        channel: typeof req.headers['x-e2e-channel'] === 'string' ? req.headers['x-e2e-channel'] : undefined,
        contentType: req.headers['content-type'],
        socketId,
      })
      res.writeHead(200, { 'Content-Type': 'text/plain', 'X-E2E-Reply': `${kind}-ok` })
      res.end(kind === 'listen' ? '12\n["listen"]\n' : '11\n["write"]\n')
    } else if (req.method === 'POST' && reqPath === '/v1/projects/p/databases/(default)/documents:commit') {
      restCommits.push(await readBody(req))
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end('{"commitTime":"2026-11-26T00:00:00Z"}')
    } else {
      res.writeHead(404)
      res.end()
    }
  })
  server.on('connection', sock => {
    socketIds.set(sock, nextSockId++)
    sockets.add(sock)
    sock.on('close', () => sockets.delete(sock))
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const addr = server.address()
  const port = typeof addr === 'object' && addr ? addr.port : 0
  const base = `http://127.0.0.1:${port}`
  const ctx = await browser.newContext()
  try {
    const tab = await ctx.newPage()
    // lower-priority witness route (registered first so isolateEmulatorWebChannelPosts runs ahead of it)
    const fellThrough: string[] = []
    await tab.route(new RegExp(`^http://127\\.0\\.0\\.1:${port}/(google\\.firestore\\.v1\\.Firestore/|v1/)`), async route => {
      const req = route.request()
      fellThrough.push(`${req.method()} ${new URL(req.url()).pathname}`)
      await route.continue()
    })
    await isolateEmulatorWebChannelPosts(tab, `127.0.0.1:${port}`)
    await tab.goto(`${base}/`)

    // (1) streaming GET falls through unbuffered: first chunk arrives while response is still open
    const stream = await tab.evaluate(
      url =>
        new Promise<{ chunk: string; readyState: number }>(resolve => {
          const x = new XMLHttpRequest()
          const timer = setTimeout(() => {
            x.abort()
            resolve({ chunk: 'timeout', readyState: x.readyState })
          }, 2_000)
          x.open('GET', url, true)
          x.onprogress = () => {
            if (x.responseText) {
              clearTimeout(timer)
              const result = { chunk: x.responseText, readyState: x.readyState }
              x.abort()
              resolve(result)
            }
          }
          x.onerror = () => {
            clearTimeout(timer)
            resolve({ chunk: 'error', readyState: x.readyState })
          }
          x.send()
        }),
      `${base}/google.firestore.v1.Firestore/Listen/channel?VER=8&RID=rpc`
    )
    expect(stream, 'streaming GET first chunk arrives before EOF').toEqual({ chunk: 'first-chunk\n', readyState: 3 })
    const openStream = streamRes as http.ServerResponse | null
    expect(openStream?.writableEnded, 'server had not ended streaming GET when first chunk arrived').toBe(false)
    openStream?.end()

    // (2) distinct Listen POST, Write POST, and browser REST commit
    const commitBody = JSON.stringify({ writes: [{ delete: 'projects/p/databases/(default)/documents/items/doc1' }] })
    const replies = await tab.evaluate(
      async ({ base, commitBody }) => {
        const post = (url: string, body: string, ct: string, channel?: string) =>
          new Promise<{ status: number; reply: string | null; body: string }>(resolve => {
            const x = new XMLHttpRequest()
            x.open('POST', url, true)
            x.setRequestHeader('Content-Type', ct)
            if (channel) x.setRequestHeader('X-E2E-Channel', channel)
            x.onload = () => resolve({ status: x.status, reply: x.getResponseHeader('x-e2e-reply'), body: x.responseText })
            x.onerror = () => resolve({ status: 0, reply: null, body: 'ERR' })
            x.send(body)
          })
        const listen = await post(
          `${base}/google.firestore.v1.Firestore/Listen/channel?VER=8`,
          'count=1&req=listen',
          'application/x-www-form-urlencoded',
          'listen'
        )
        const write = await post(
          `${base}/google.firestore.v1.Firestore/Write/channel?VER=8`,
          'count=2&req=write',
          'application/x-www-form-urlencoded',
          'write'
        )
        const commit = await post(`${base}/v1/projects/p/databases/(default)/documents:commit`, commitBody, 'text/plain')
        return { listen, write, commit }
      },
      { base, commitBody }
    )

    expect(replies.listen, 'page received Listen POST reply').toEqual({
      status: 200,
      reply: 'listen-ok',
      body: '12\n["listen"]\n',
    })
    expect(replies.write, 'page received Write POST reply').toEqual({
      status: 200,
      reply: 'write-ok',
      body: '11\n["write"]\n',
    })
    expect(replies.commit, 'page received REST commit reply').toEqual({
      status: 200,
      reply: null,
      body: '{"commitTime":"2026-11-26T00:00:00Z"}',
    })
    expect(fellThrough, 'only streaming GET and REST commit fall through to the browser transport').toEqual([
      'GET /google.firestore.v1.Firestore/Listen/channel',
      'POST /v1/projects/p/databases/(default)/documents:commit',
    ])
    expect(
      webChannelPosts.map(({ socketId: _socketId, ...rest }) => rest),
      'server received distinct Listen and Write POSTs'
    ).toEqual([
      {
        path: '/google.firestore.v1.Firestore/Listen/channel?VER=8',
        body: 'count=1&req=listen',
        channel: 'listen',
        contentType: 'application/x-www-form-urlencoded',
      },
      {
        path: '/google.firestore.v1.Firestore/Write/channel?VER=8',
        body: 'count=2&req=write',
        channel: 'write',
        contentType: 'application/x-www-form-urlencoded',
      },
    ])
    expect(
      new Set(webChannelPosts.map(p => p.socketId)).size,
      'Listen and Write POSTs use distinct upstream sockets (agent: false)'
    ).toBe(2)
    expect(restCommits, 'server received the browser REST commit').toEqual([commitBody])
  } finally {
    await ctx.close()
    for (const s of sockets) s.destroy()
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
})

test('a remote change to an item with 150 dependents notifies listeners once per affected item with one script text per listener', async ({ page, browser }) => {
  const { encryptWithSecret } = await import('../../src/crypto.js')
  const secret = secretFor(ALICE, PHRASE)
  const ROOT = '#e2e_lh_root'
  const DEP_COUNT = 150
  const LISTENER_COUNT = 3
  const depLabels = Array.from({ length: DEP_COUNT }, (_, i) => `#e2e_lh_dep_${String(i).padStart(3, '0')}`)
  const listenerLabels = Array.from({ length: LISTENER_COUNT }, (_, i) => `#e2e_lh_listen_${i + 1}`)
  const makeListenerText = (idx: number) => {
    const lines: string[] = []
    let chars = 0
    let k = 0
    while (chars < 50_000) {
      const line = `function _lh_pad_${idx}_${k}(a, b) { const x = a + b; return x > 0 ? x : "—${idx}_${k}"; }`
      lines.push(line)
      chars += line.length + 1
      k++
    }
    return [
      `#e2e_lh_listen_${idx} #_listen`,
      '```js',
      ...lines,
      'function _on_item_change(id, label, prev_label, deleted, remote, dependency) {',
      `  ;(window.__lh_calls ??= []).push([${idx}, id, label, prev_label, deleted, remote, dependency])`,
      '}',
      '```',
    ].join('\n')
  }

  const db = firestore()
  const createdIds: string[] = []
  const baseTime = Date.now() - 60_000
  const batch = db.batch()
  const seedDoc = async (text: string, offset: number) => {
    const ref = db.collection('items').doc()
    const time = baseTime + offset
    const cipher = await encryptWithSecret(JSON.stringify({ user: ALICE.uid, time, text, attr: null }), secret)
    batch.set(ref, { user: ALICE.uid, time, hidden: false, text: null, attr: null, cipher })
    createdIds.push(ref.id)
    return ref.id
  }

  const rootId = await seedDoc(`${ROOT} v1`, 1)
  const depIds: string[] = []
  for (let i = 0; i < DEP_COUNT; i++) depIds.push(await seedDoc(`${depLabels[i]} #_${ROOT.slice(1)}`, 10 + i))
  for (let i = 0; i < LISTENER_COUNT; i++) await seedDoc(makeListenerText(i + 1), 200 + i)
  await batch.commit()

  const elsewhere = await browser.newContext()
  const other = await elsewhere.newPage()
  let cleanupErr: unknown = null
  try {
    await Promise.all([
      (async () => {
        await withSecret(page)
        await loadUser(page, ALICE)
        await waitForApp(page)
      })(),
      (async () => {
        await withSecret(other)
        await loadUser(other, ALICE)
        await waitForApp(other)
      })(),
    ])
    for (const tab of [page, other]) {
      await expect
        .poll(
          () =>
            tab.evaluate(
              ({ root, listeners, depCount }) => {
                const r = window._item(root, true) as any
                return (
                  !!r &&
                  Array.isArray(r.dependents) &&
                  r.dependents.length == depCount &&
                  listeners.every(l => window._exists(l)) &&
                  window._server_confirmed === true
                )
              },
              { root: ROOT, listeners: listenerLabels, depCount: DEP_COUNT }
            ),
          { timeout: 30_000 }
        )
        .toBe(true)
    }

    // temporarily wrap window.eval on the receiving page, filtered strictly to the three fixture
    // listeners, to count distinct listen script texts reaching eval.call(window, ...)
    await page.evaluate(listeners => {
      const w = window as any
      w.__lh_calls = []
      const fixtureIds = new Set(listeners.map(l => w._item(l)!.id as string))
      const listenScripts = new Set<string>()
      w.__lh_eval = { listenCalls: 0, listenScripts }
      const origEval = w.eval
      w.__lh_restore_eval = () => {
        w.eval = origEval
      }
      w.eval = function (code: string) {
        const stack = w._stack as string[] | undefined
        if (stack && stack.length > 0 && fixtureIds.has(stack[stack.length - 1]) && typeof code == 'string') {
          const m = code.slice(0, 400).match(/const __trigger = '([^']*)';/)
          if (m && m[1] == 'listen') {
            w.__lh_eval.listenCalls++
            listenScripts.add(code)
          }
        }
        return origEval.call(this, code)
      }
    }, listenerLabels)

    expect(await other.evaluate(label => window._item(label)!.write(`${label} v2`, ''), ROOT)).toBe(true)

    const expectedTotalCalls = (DEP_COUNT + 1) * LISTENER_COUNT
    await expect
      .poll(() => page.evaluate(() => ((window as any).__lh_calls?.length ?? 0) as number), { timeout: 30_000 })
      .toBe(expectedTotalCalls)
    // wait for other's save/history write to settle before reading final state and cleaning up
    await expect
      .poll(
        () =>
          other.evaluate(label => {
            const raw = (window.__items as any[]).find(i => i.label == label)
            return !!raw && !raw.saving && !raw.saveTask && !raw.unackedWrites?.length
          }, ROOT),
        { timeout: 30_000 }
      )
      .toBe(true)

    const result = await page.evaluate(
      ({ rootId, rootLabel, depIds, depLabels }) => {
        const w = window as any
        const listenScripts = Array.from(w.__lh_eval.listenScripts as Set<string>)
        const leakedIntoListenScript = listenScripts.some(
          s =>
            s.includes(rootId) ||
            s.includes(rootLabel) ||
            depIds.some(id => s.includes(id)) ||
            depLabels.some(l => s.includes(l))
        )
        return {
          calls: w.__lh_calls as [number, string, string, string, boolean, boolean, boolean][],
          listenCalls: w.__lh_eval.listenCalls as number,
          distinctListenScripts: listenScripts.length,
          leakedIntoListenScript,
        }
      },
      { rootId, rootLabel: ROOT, depIds, depLabels }
    )

    expect(result.calls.length).toBe(expectedTotalCalls)
    const expectedEntries: [string, string, string, boolean, boolean, boolean][] = [
      [rootId, ROOT, ROOT, false, true, false],
      ...depIds.map((id, i) => [id, depLabels[i], depLabels[i], false, true, true] as [string, string, string, boolean, boolean, boolean]),
    ]
    const sortEntries = (rows: [string, string, string, boolean, boolean, boolean][]) =>
      [...rows].sort((a, b) => a[0].localeCompare(b[0]))
    const expectedSorted = sortEntries(expectedEntries)
    for (let idx = 1; idx <= LISTENER_COUNT; idx++) {
      const got = result.calls.filter(c => c[0] == idx).map(c => c.slice(1) as [string, string, string, boolean, boolean, boolean])
      expect(got.length, `listener ${idx} call count`).toBe(DEP_COUNT + 1)
      expect(sortEntries(got), `listener ${idx} arguments`).toEqual(expectedSorted)
    }
    expect(result.listenCalls, 'fixture listen eval count').toBe(expectedTotalCalls)
    expect(result.distinctListenScripts, 'one distinct listen script text per fixture listener').toBe(LISTENER_COUNT)
    expect(result.leakedIntoListenScript, 'no changed item id or label enters listen script text').toBe(false)
  } finally {
    await page.evaluate(() => (window as any).__lh_restore_eval?.()).catch(() => {})
    await elsewhere.close().catch(() => {})
    try {
      const delBatch = db.batch()
      for (const id of createdIds) delBatch.delete(db.collection('items').doc(id))
      const hist = await db.collection('history').where('item', '==', rootId).get()
      for (const d of hist.docs) delBatch.delete(d.ref)
      await delBatch.commit()
    } catch (e) {
      cleanupErr ??= e
    }
  }
  if (cleanupErr) throw cleanupErr
})

test('item-change listeners preserve contract for tricky labels, self change trigger, async await hooks, debug replay, live-state checks, and errors', async ({ page }) => {
  await withSecret(page)
  await loadUser(page, ALICE)
  await waitForApp(page)
  await expect.poll(() => page.evaluate(() => window._server_confirmed === true), { timeout: 30_000 }).toBe(true)

  const db = firestore()
  const createdIds = new Set<string>()
  const consoleErrors: string[] = []
  const pageErrors: string[] = []
  const onConsole = (m: { type: () => string; text: () => string }) => {
    if (m.type() == 'error') consoleErrors.push(m.text())
  }
  const onPageError = (e: Error) => pageErrors.push(String(e))
  page.on('console', onConsole)
  page.on('pageerror', onPageError)

  const L_ERR_SYNC = '#e2e_lh_c_throw_sync'
  const L_SENTINEL = '#e2e_lh_c_sentinel'
  const L_ERR_ASYNC = '#e2e_lh_c_throw_async'
  const L_SELF_PREV = '#e2e_lh_c_self_prev_$name'
  const L_SELF = '#e2e_lh_c_self'
  const L_ASYNC_DEP = '#e2e_lh_c_async_dep'
  const L_ASYNC = '#e2e_lh_c_async'
  const L_SYNC = '#e2e_lh_c_listen'
  const L_DYNAMIC = '#e2e_lh_c_dynamic'
  const STORE_ROOT = '#e2e_lh_c_store_root'
  const STORE_CHILD = '#e2e_lh_c_store_child'
  const AFTER_MARK = '#e2e_lh_c_after'
  const TARGET = '#e2e_lh_c_target'
  // allowed tricky labels with BARE $id/$name tokens (not preceded by a backslash, so debug replay
  // exercises the $ escape against skipEscaped) plus literal backslashes including a trailing backslash
  const BS1 = '#e2e_lh_bs_$id_\\n\\'
  const BS2 = '#e2e_lh_bs_$name_\\t\\'

  const waitSaved = async (label: string) => {
    await expect.poll(() => savedId(page, label), { timeout: 30_000 }).toBeTruthy()
    const id = (await savedId(page, label))!
    createdIds.add(id)
    return id
  }
  const waitSentinel = async (id: string, count: number) => {
    await expect
      .poll(() => page.evaluate(targetId => ((window as any).__lh_c_sentinel as string[]).filter(x => x == targetId).length, id))
      .toBe(count)
  }

  let cleanupErr: unknown = null
  try {
    // 1. Verify the app's own tag parser rules: quotes (', ", `), line breaks (\n, \r), and
    //    </script> (<, >) are forbidden by tagRegex in src/util.js; backslashes and $ are allowed.
    const parsed = await page.evaluate(
      ({ bs1, bs2 }) => {
        const firstTag = (s: string) => ((window as any)._parse_tags(s.toLowerCase()).visible[0] as string) ?? ''
        return {
          singleQuote: firstTag("#e2e_lh'q"),
          doubleQuote: firstTag('#e2e_lh"q'),
          backtick: firstTag('#e2e_lh`q'),
          newline: firstTag('#e2e_lh\nx'),
          cr: firstTag('#e2e_lh\rx'),
          scriptClose: firstTag('#e2e_lh</script>x'),
          bs1: firstTag(`${bs1} body`),
          bs2: firstTag(`${bs2} body`),
        }
      },
      { bs1: BS1, bs2: BS2 }
    )
    expect(parsed).toEqual({
      singleQuote: '#e2e_lh',
      doubleQuote: '#e2e_lh',
      backtick: '#e2e_lh',
      newline: '#e2e_lh',
      cr: '#e2e_lh',
      scriptClose: '#e2e_lh',
      bs1: BS1,
      bs2: BS2,
    })

    // 2. Create fixture listeners in reverse dispatch order (since _create prepends to items[]):
    //    items[] order is [L_DYNAMIC, L_SYNC, L_ASYNC, L_ASYNC_DEP, L_SELF, L_ERR_ASYNC, L_SENTINEL, L_ERR_SYNC].
    //    L_DYNAMIC sits before L_SYNC and L_SENTINEL; L_SENTINEL runs after all non-throwing listeners
    //    as a deterministic completion signal; L_ERR_SYNC sits last so its sync throw does not cut off others.
    await page.evaluate(
      ({ lErrSync, lSentinel, lErrAsync, lSelfPrev, lAsyncDep, lAsync, lSync, lDynamic, storeRoot }) => {
        const w = window as any
        w.__lh_c_sync = []
        w.__lh_c_async = []
        w.__lh_c_self = []
        w.__lh_c_sentinel = []
        w.__lh_c_throw_on = false
        void w._create(
          [
            `${lErrSync} #_listen`,
            '```js',
            'function _on_item_change(id, label) {',
            "  if (window.__lh_c_throw_on && label == '#e2e_lh_c_target') throw new Error('lh_sync_boom')",
            '}',
            '```',
          ].join('\n')
        )
        void w._create(
          [
            `${lSentinel} #_listen`,
            '```js',
            'function _on_item_change(id) {',
            '  ;(window.__lh_c_sentinel ??= []).push(id)',
            '}',
            '```',
          ].join('\n')
        )
        void w._create(
          [
            `${lErrAsync} #_listen #_async`,
            '```js',
            'async function _on_item_change(id, label) {',
            "  if (window.__lh_c_throw_on && label == '#e2e_lh_c_target') { await Promise.resolve(); throw new Error('lh_async_boom') }",
            '}',
            '```',
          ].join('\n')
        )
        void w._create(
          [
            `${lSelfPrev} self only`,
            '```js',
            'function _on_item_change(id, label, prev_label, deleted, remote, dependency) {',
            '  ;(window.__lh_c_self ??= []).push([__trigger, id, label, prev_label, deleted, remote, dependency])',
            '}',
            '```',
          ].join('\n')
        )
        // #_async dependency with top-level await (like #gapi): await Promise.resolve() suspends
        // the outer async wrapper so eval() returns and pops window._item_eval_context BEFORE
        // _on_item_change runs; inner await checks survival across suspension inside the hook too
        void w._create(
          [
            `${lAsyncDep} #_async`,
            '```js',
            'await Promise.resolve()',
            'const _lh_async_dep_ready = true',
            '```',
          ].join('\n')
        )
        void w._create(
          [
            `${lAsync} #_listen #_${lAsyncDep.slice(1)}`,
            '```js',
            'async function _on_item_change(id, label, prev_label, deleted, remote, dependency) {',
            '  await Promise.resolve()',
            '  if (!_lh_async_dep_ready) throw new Error("missing async dep")',
            '  ;(window.__lh_c_async ??= []).push([__trigger, id, label, prev_label, deleted, remote, dependency])',
            '}',
            '```',
          ].join('\n')
        )
        void w._create(
          [
            `${lSync} #_listen`,
            '```js',
            'function _on_item_change(id, label, prev_label, deleted, remote, dependency) {',
            '  ;(window.__lh_c_sync ??= []).push([__trigger, id, label, prev_label, deleted, remote, dependency, [typeof id, typeof label, typeof prev_label, typeof deleted, typeof remote, typeof dependency]])',
            '}',
            '```',
          ].join('\n')
        )
        void w._create(
          [
            `${lDynamic} #_listen`,
            '```js',
            'const _on_item_change = _this.store.done ? undefined : (id, label) => {',
            `  if (label === '${storeRoot}') _this.store.done = true`,
            '}',
            '```',
          ].join('\n')
        )
      },
      {
        lErrSync: L_ERR_SYNC,
        lSentinel: L_SENTINEL,
        lErrAsync: L_ERR_ASYNC,
        lSelfPrev: L_SELF_PREV,
        lAsyncDep: L_ASYNC_DEP,
        lAsync: L_ASYNC,
        lSync: L_SYNC,
        lDynamic: L_DYNAMIC,
        storeRoot: STORE_ROOT,
      }
    )
    const setupLabels = [L_ERR_SYNC, L_SENTINEL, L_ERR_ASYNC, L_SELF_PREV, L_ASYNC_DEP, L_ASYNC, L_SYNC, L_DYNAMIC]
    for (const l of setupLabels) await waitSaved(l)
    const dynamicLocalId = await page.evaluate(l => window._item(l)!.id, L_DYNAMIC)
    // wait until the last setup item's creation notification has reached the trailing sentinel
    await waitSentinel(dynamicLocalId, 1)
    await expect
      .poll(() => page.evaluate(id => ((window as any).__lh_c_async as any[]).filter(r => r[1] == id).length, dynamicLocalId))
      .toBe(1)

    await page.evaluate(
      ({ lSync, lAsync, lSelfPrev }) => {
        const w = window as any
        w.__lh_c_sync = []
        w.__lh_c_async = []
        w.__lh_c_self = []
        w.__lh_c_sentinel = []
        const watched = new Set([w._item(lSync)!.id, w._item(lAsync)!.id, w._item(lSelfPrev)!.id] as string[])
        w.__lh_c_eval_scripts = [] as { itemId: string; trigger: string; code: string }[]
        const origEval = w.eval
        w.__lh_c_restore_eval = () => {
          w.eval = origEval
        }
        w.eval = function (code: string) {
          const stack = w._stack as string[] | undefined
          if (stack && stack.length > 0 && watched.has(stack[stack.length - 1]) && typeof code == 'string') {
            const m = code.slice(0, 400).match(/const __trigger = '([^']*)';/)
            w.__lh_c_eval_scripts.push({ itemId: stack[stack.length - 1], trigger: m ? m[1] : 'other', code })
          }
          return origEval.call(this, code)
        }
      },
      { lSync: L_SYNC, lAsync: L_ASYNC, lSelfPrev: L_SELF_PREV }
    )

    // 3. Create, rename, debug-replay (with bare $id/$name + trailing backslashes), and delete BS1 -> BS2
    await page.evaluate(bs1 => void window._create(`${bs1} body1`), BS1)
    const bsSavedId = await waitSaved(BS1)
    const bsLocalId = await page.evaluate(bs1 => window._item(bs1)!.id, BS1)
    await waitSentinel(bsLocalId, 1)
    await expect
      .poll(() => page.evaluate(id => ((window as any).__lh_c_async as any[]).filter(r => r[1] == id).length, bsLocalId))
      .toBe(1)

    expect(await page.evaluate(({ bs1, bs2 }) => window._item(bs1)!.write(`${bs2} body2`, ''), { bs1: BS1, bs2: BS2 })).toBe(true)
    await waitSentinel(bsLocalId, 2)
    await expect
      .poll(() => page.evaluate(id => ((window as any).__lh_c_async as any[]).filter(r => r[1] == id).length, bsLocalId))
      .toBe(2)

    // Replay /debug #e2e_lh_c_listen listen through the app's Run path (_create with { run: true, save: false }
    // runs appendJSOutput -> extractBlock('js_input') -> eval(..., { debug: true, trigger: 'run' }) with no context)
    const listenReplay = await page.evaluate(
      ({ lSync, id }) => {
        const w = window as any
        const beforeLen = (w.__lh_c_sync as any[]).filter(r => r[1] == id).length
        const debugText = String((w._item(lSync) as any).debug_store?.listen ?? '')
        const beforeIds = new Set((w.__items as any[]).map(i => i.id))
        w._create('#_debug ' + debugText, { run: true, save: false })
        const created = (w.__items as any[]).find(i => !beforeIds.has(i.id))
        if (created) w._item(created.id, true)?.delete(false)
        const afterRows = (w.__lh_c_sync as any[]).filter(r => r[1] == id).slice(beforeLen)
        return { afterRows, createdId: created?.id ?? null }
      },
      { lSync: L_SYNC, id: bsLocalId }
    )
    expect(
      listenReplay.afterRows.map((r: any[]) => r.slice(0, 7)),
      'replaying debug_store.listen runs self-contained without context and preserves bare $id/$name and trailing backslashes'
    ).toEqual([['listen', bsLocalId, BS2, BS1, false, false, false]])

    expect(await page.evaluate(bs2 => window._item(bs2)!.delete(false), BS2)).toBe(true)
    await waitSentinel(bsLocalId, 3)
    await expect
      .poll(() => page.evaluate(id => ((window as any).__lh_c_async as any[]).filter(r => r[1] == id).length, bsLocalId))
      .toBe(3)

    const bsCheck = await page.evaluate(
      ({ id, bs1, bs2 }) => {
        const w = window as any
        const syncRows = (w.__lh_c_sync as any[]).filter(r => r[1] == id)
        const asyncRows = (w.__lh_c_async as any[]).filter(r => r[1] == id)
        const listenScripts = (w.__lh_c_eval_scripts as { trigger: string; code: string }[]).filter(e => e.trigger == 'listen')
        const leaked = listenScripts.some(e => e.code.includes(id) || e.code.includes('#e2e_lh_bs') || e.code.includes(bs1) || e.code.includes(bs2))
        return { syncRows, asyncRows, leaked }
      },
      { id: bsLocalId, bs1: BS1, bs2: BS2 }
    )
    const expectedBsRows = [
      ['listen', bsLocalId, BS1, '', false, false, false],
      ['listen', bsLocalId, BS2, BS1, false, false, false],
      ['listen', bsLocalId, '', BS2, true, false, false],
    ]
    // syncRows includes the extra replay of the rename between rename and delete
    expect(bsCheck.syncRows.map((r: any[]) => r.slice(0, 7)), 'sync listener got unchanged bare-$ / backslash labels + replay').toEqual([
      expectedBsRows[0],
      expectedBsRows[1],
      expectedBsRows[1],
      expectedBsRows[2],
    ])
    expect(
      bsCheck.syncRows.every(
        (r: any[]) => JSON.stringify(r[7]) == JSON.stringify(['string', 'string', 'string', 'boolean', 'boolean', 'boolean'])
      ),
      'argument types preserved'
    ).toBe(true)
    expect(bsCheck.asyncRows, 'async listener with #_async dep await + inner await got exact arguments after stack pop').toEqual(expectedBsRows)
    expect(bsCheck.leaked, 'no label or id text reached any listen script').toBe(false)
    createdIds.add(bsSavedId)

    // 4. Direct bind_context check with hostile characters (', ", \, \n, </script>, @{1+1}@, $id, $name, ```)
    //    and non-bind_context isolation with a cyclic null-prototype context object
    const hostileLabel = "#a'b\"c\\d\ne</script>@{1+1}@$id```"
    const hostilePrev = "#prev'\"\\\n</script>@{2+2}@$name```"
    const hostileCheck = await page.evaluate(
      ({ lSync, label, prev }) => {
        const w = window as any
        const item = w._item(lSync)
        const beforeScripts = w.__lh_c_eval_scripts.length
        item.eval('_on_item_change(...__eval_context)', {
          trigger: 'listen',
          context: ['hostile-id', label, prev, false, true, false],
          bind_context: true,
        })
        const added = (w.__lh_c_eval_scripts as { trigger: string; code: string }[]).slice(beforeScripts)
        const debugText = String(item.debug_store?.listen ?? '')
        const beforeIds = new Set((w.__items as any[]).map(i => i.id))
        w._create('#_debug ' + debugText, { run: true, save: false })
        const created = (w.__items as any[]).find(i => !beforeIds.has(i.id))
        if (created) w._item(created.id, true)?.delete(false)
        const hostileRows = (w.__lh_c_sync as any[]).filter(r => r[1] == 'hostile-id').map(r => r.slice(0, 7))

        // caller passing context WITHOUT bind_context keeps published script text and never serializes context
        const cyc = Object.create(null)
        cyc.self = cyc
        const beforeOther = w.__lh_c_eval_scripts.length
        const otherOut = item.eval('1 + 1', { trigger: 'e2e_lh_other_ctx', context: cyc })
        const otherScript = (w.__lh_c_eval_scripts as { code: string }[]).slice(beforeOther).map(e => e.code).join('\n')
        const otherDebug = String(item.debug_store?.e2e_lh_other_ctx ?? '')
        return {
          hostileRows,
          leaked: added.some(e => e.code.includes('hostile-id') || e.code.includes('</script>') || e.code.includes("#a'b") || e.code.includes('#prev')),
          otherOut,
          otherHasBinding: otherScript.includes('__eval_context') || otherDebug.includes('__eval_context'),
        }
      },
      { lSync: L_SYNC, label: hostileLabel, prev: hostilePrev }
    )
    const expectedHostile = ['listen', 'hostile-id', hostileLabel, hostilePrev, false, true, false]
    expect(hostileCheck.hostileRows, 'hostile characters survive live dispatch and debug replay without fence or macro corruption').toEqual([
      expectedHostile,
      expectedHostile,
    ])
    expect(hostileCheck.leaked, 'hostile label text never enters live script').toBe(false)
    expect(hostileCheck.otherOut, 'non-bind_context eval with cyclic null-prototype context succeeds').toBe(2)
    expect(hostileCheck.otherHasBinding, 'non-bind_context eval omits __eval_context and skips debug serialization').toBe(false)

    // 5. Self-listener ('change' trigger, non-#_listen) with bare $name in prev_label + runnable debug_store.change replay
    const selfLocalId = await page.evaluate(lSelfPrev => window._item(lSelfPrev)!.id, L_SELF_PREV)
    expect(await page.evaluate(() => (window as any).__lh_c_self.length), 'self listener ignores other items').toBe(0)
    expect(
      await page.evaluate(
        ({ lSelfPrev, lSelf }) =>
          window._item(lSelfPrev)!.write(
            [
              `${lSelf} updated`,
              '```js',
              'function _on_item_change(id, label, prev_label, deleted, remote, dependency) {',
              '  ;(window.__lh_c_self ??= []).push([__trigger, id, label, prev_label, deleted, remote, dependency])',
              '}',
              '```',
            ].join('\n'),
            ''
          ),
        { lSelfPrev: L_SELF_PREV, lSelf: L_SELF }
      )
    ).toBe(true)
    await expect.poll(() => page.evaluate(() => (window as any).__lh_c_self.length)).toBe(1)
    const changeReplay = await page.evaluate(lSelf => {
      const w = window as any
      const debugText = String((w._item(lSelf) as any).debug_store?.change ?? '')
      const beforeIds = new Set((w.__items as any[]).map(i => i.id))
      w._create('#_debug ' + debugText, { run: true, save: false })
      const created = (w.__items as any[]).find(i => !beforeIds.has(i.id))
      if (created) w._item(created.id, true)?.delete(false)
      return w.__lh_c_self as any[]
    }, L_SELF)
    const expectedSelf = ['change', selfLocalId, L_SELF, L_SELF_PREV, false, false, false]
    expect(changeReplay, 'self change trigger delivers and replays with bare $name in prev_label').toEqual([
      expectedSelf,
      expectedSelf,
    ])

    // 6. Live-state itemDefinesFunction check across a single change burst:
    //    L_DYNAMIC disables its own _on_item_change via _this.store.done on STORE_ROOT's timer
    //    (hash and debug unchanged); STORE_CHILD's timer in the SAME burst must re-check
    //    itemDefinesFunction, skip L_DYNAMIC without throwing, and deliver STORE_CHILD to L_SYNC.
    await page.evaluate(
      ({ storeRoot, storeChild, afterMark }) => {
        void window._create(`${storeRoot} v1`)
        void window._create(`${storeChild} #_${storeRoot.slice(1)}`)
        void window._create(`${afterMark} v1`)
      },
      { storeRoot: STORE_ROOT, storeChild: STORE_CHILD, afterMark: AFTER_MARK }
    )
    for (const l of [STORE_ROOT, STORE_CHILD, AFTER_MARK]) await waitSaved(l)
    const { storeRootId, storeChildId, afterMarkId } = await page.evaluate(
      ({ storeRoot, storeChild, afterMark }) => ({
        storeRootId: window._item(storeRoot)!.id,
        storeChildId: window._item(storeChild)!.id,
        afterMarkId: window._item(afterMark)!.id,
      }),
      { storeRoot: STORE_ROOT, storeChild: STORE_CHILD, afterMark: AFTER_MARK }
    )
    await expect
      .poll(() =>
        page.evaluate(
          ({ storeRoot, storeChildId }) =>
            ((window._item(storeRoot) as any).dependents as string[]).includes(storeChildId),
          { storeRoot: STORE_ROOT, storeChildId }
        )
      )
      .toBe(true)
    // wait for all three setup creations to pass the trailing sentinel before resetting done
    await waitSentinel(storeRootId, 1)
    await waitSentinel(storeChildId, 1)
    await waitSentinel(afterMarkId, 1)

    const syncBeforeStoreBurst = await page.evaluate(
      lDynamic => {
        ;(window._item(lDynamic) as any).store.done = false
        return (window as any).__lh_c_sync.length as number
      },
      L_DYNAMIC
    )
    // edit STORE_ROOT once (queuing root + child timers), then edit AFTER_MARK (queuing a later
    // timer in a fresh burst so L_SENTINEL seeing afterMarkId=2 guarantees both timers finished)
    expect(await page.evaluate(r => window._item(r)!.write(`${r} v2`, ''), STORE_ROOT)).toBe(true)
    expect(await page.evaluate(m => window._item(m)!.write(`${m} v2`, ''), AFTER_MARK)).toBe(true)
    await waitSentinel(afterMarkId, 2)

    const storeBurstRows = await page.evaluate(
      ({ since, rootId, childId }) =>
        ((window as any).__lh_c_sync as any[])
          .slice(since)
          .filter(r => r[1] == rootId || r[1] == childId)
          .map(r => r.slice(0, 7)),
      { since: syncBeforeStoreBurst, rootId: storeRootId, childId: storeChildId }
    )
    expect(storeBurstRows, 'live-state listener disabling itself on root does not block child delivery to later listeners').toEqual([
      ['listen', storeRootId, STORE_ROOT, STORE_ROOT, false, false, false],
      ['listen', storeChildId, STORE_CHILD, STORE_CHILD, false, false, true],
    ])

    // 7. Sync and async hook throws (final action before asserting errors):
    //    _Item.eval logs throws via console.error and rethrows synchronously; invoke_listeners_for_changed_item
    //    passes the return value to Promise.resolve(...).catch(), which swallows async rejections
    //    (lh_async_boom) while the synchronous throw (lh_sync_boom) escapes the setTimeout callback
    //    and produces the one expected pageerror below.
    await page.evaluate(() => {
      ;(window as any).__lh_c_throw_on = true
    })
    await page.evaluate(t => void window._create(`${t} v1`), TARGET)
    await waitSaved(TARGET)
    const targetLocalId = await page.evaluate(t => window._item(t)!.id, TARGET)
    await waitSentinel(targetLocalId, 1)
    await expect.poll(() => consoleErrors.some(m => m.includes('lh_sync_boom'))).toBe(true)
    await expect.poll(() => consoleErrors.some(m => m.includes('lh_async_boom'))).toBe(true)
    await page.evaluate(() => {
      ;(window as any).__lh_c_throw_on = false
    })

    // verify errors after the last action: exactly the one expected synchronous lh_sync_boom pageerror
    expect(pageErrors.length, `expected exactly one synchronous lh_sync_boom pageerror, got: ${JSON.stringify(pageErrors)}`).toBe(1)
    expect(pageErrors[0]).toContain('lh_sync_boom')

    // wait for in-flight saves to settle before cleanup
    await expect
      .poll(() =>
        page.evaluate(
          ls =>
            ls.every(l => {
              const raw = (window.__items as any[]).find(i => i.label == l)
              return !raw || (!raw.saving && !raw.saveTask && !raw.unackedWrites?.length)
            }),
          [...setupLabels, L_SELF, STORE_ROOT, STORE_CHILD, AFTER_MARK, TARGET]
        )
      )
      .toBe(true)
  } finally {
    page.off('console', onConsole)
    page.off('pageerror', onPageError)
    await page
      .evaluate(ls => {
        const w = window as any
        w.__lh_c_restore_eval?.()
        w.__lh_c_throw_on = false
        for (const l of ls) w._item(l, true)?.delete(false)
      }, [L_ERR_SYNC, L_SENTINEL, L_ERR_ASYNC, L_SELF_PREV, L_SELF, L_ASYNC_DEP, L_ASYNC, L_SYNC, L_DYNAMIC, STORE_ROOT, STORE_CHILD, AFTER_MARK, TARGET, BS1, BS2])
      .catch(() => {})
    for (const id of createdIds) {
      try {
        await db.collection('items').doc(id).delete()
        const hist = await db.collection('history').where('item', '==', id).get()
        for (const d of hist.docs) await d.ref.delete()
      } catch (e) {
        cleanupErr ??= e
      }
    }
  }
  if (cleanupErr) throw cleanupErr
})

test('first hidden store save rejected as unavailable retries automatically on reconnect without an online event', async ({
  page,
}) => {
  // Proxies Listen WebChannel GETs until `failToOffline(1)` closes the open stream and rejects the
  // next handshake with 503 so Firestore transitions to OnlineState.Offline (`unavailable` on
  // getDocsFromServer) with zero browser `offline` or `online` events, then `release()` lets
  // Firestore's own backoff reconnect naturally.
  const completeFramesEnd = (buf: string) => {
    let pos = 0
    while (pos < buf.length) {
      const nl = buf.indexOf('\n', pos)
      if (nl === -1) break
      const len = Number(buf.slice(pos, nl))
      if (!Number.isFinite(len) || len < 0 || nl + 1 + len > buf.length) break
      pos = nl + 1 + len
    }
    return pos
  }
  const listenPattern = /Firestore\/Listen\/channel/
  let failing = false
  let released = false
  let stopped = false
  let failedHandshakes = 0
  let resolveOffline: (() => void) | null = null
  type ActiveGet = { route: Route; reqOut: http.ClientRequest; failNow: () => void }
  const listen: { activeGet: ActiveGet | null } = { activeGet: null }

  await page.route(listenPattern, async route => {
    if (stopped) return route.abort().catch(() => {})
    const req = route.request()
    const url = req.url()
    const params = new URL(url).searchParams
    const sid = params.get('SID')

    if (req.method() === 'POST') {
      if (failing) {
        if (!sid && ++failedHandshakes >= 1 && resolveOffline) {
          const r = resolveOffline
          resolveOffline = null
          r()
        }
        const origin = req.headers()['origin'] || new URL(page.url()).origin
        return route
          .fulfill({
            status: 503,
            headers: { 'access-control-allow-origin': origin, 'access-control-allow-credentials': 'true' },
            body: '',
          })
          .catch(() => {})
      }
      return route.continue().catch(() => {})
    }

    if (failing) {
      const origin = req.headers()['origin'] || new URL(page.url()).origin
      const nextAid = Number(params.get('AID') || 0) + 1
      const frame = JSON.stringify([[nextAid, ['stop']]])
      return route
        .fulfill({
          status: 200,
          headers: {
            'content-type': 'text/plain; charset=utf-8',
            'access-control-allow-origin': origin,
            'access-control-allow-credentials': 'true',
          },
          body: `${frame.length}\n${frame}`,
        })
        .catch(() => {})
    }
    if (released) return route.continue().catch(() => {})

    const reqHeaders: Record<string, string> = {}
    for (const [k, v] of Object.entries(req.headers())) {
      if (k.toLowerCase() !== 'accept-encoding') reqHeaders[k] = v
    }
    let textSoFar = ''
    let resStatus = 200
    const resHeaders: Record<string, string> = {}
    let finished = false
    let flushTimer: ReturnType<typeof setTimeout> | undefined

    const fulfillFrames = () => {
      if (finished) return
      const end = completeFramesEnd(textSoFar)
      if (end <= 0) return
      finished = true
      clearTimeout(flushTimer)
      if (listen.activeGet?.route === route) listen.activeGet = null
      reqOut.destroy()
      void route
        .fulfill({ status: resStatus, headers: resHeaders, body: Buffer.from(textSoFar.slice(0, end), 'utf8') })
        .catch(() => {})
    }

    const reqOut = http.get(url, { headers: reqHeaders }, res => {
      resStatus = res.statusCode ?? 200
      for (const [k, v] of Object.entries(res.headers)) {
        if (!v || k.toLowerCase() === 'transfer-encoding' || k.toLowerCase() === 'content-length') continue
        resHeaders[k] = Array.isArray(v) ? v.join(', ') : v
      }
      res.setEncoding('utf8')
      res.on('data', (chunk: string) => {
        if (finished) return
        textSoFar += chunk
        if (completeFramesEnd(textSoFar) > 0 && !flushTimer) flushTimer = setTimeout(fulfillFrames, 15)
      })
      res.on('end', () => {
        if (finished) return
        finished = true
        clearTimeout(flushTimer)
        if (listen.activeGet?.route === route) listen.activeGet = null
        void route.fulfill({ status: resStatus, headers: resHeaders, body: Buffer.from(textSoFar, 'utf8') }).catch(() => {})
      })
      res.on('error', () => {
        if (finished) return
        finished = true
        clearTimeout(flushTimer)
        if (listen.activeGet?.route === route) listen.activeGet = null
        void route.abort().catch(() => {})
      })
    })
    reqOut.on('error', () => {
      if (finished) return
      finished = true
      clearTimeout(flushTimer)
      if (listen.activeGet?.route === route) listen.activeGet = null
      void route.abort().catch(() => {})
    })

    listen.activeGet = {
      route,
      reqOut,
      failNow: () => {
        if (finished) return
        finished = true
        clearTimeout(flushTimer)
        if (listen.activeGet?.route === route) listen.activeGet = null
        reqOut.destroy()
        const origin = req.headers()['origin'] || new URL(page.url()).origin
        const nextAid = Number(params.get('AID') || 0) + 1
        const frame = JSON.stringify([[nextAid, ['stop']]])
        void route
          .fulfill({
            status: 200,
            headers: {
              'content-type': 'text/plain; charset=utf-8',
              'access-control-allow-origin': origin,
              'access-control-allow-credentials': 'true',
            },
            body: `${frame.length}\n${frame}`,
          })
          .catch(() => {})
      },
    }
  })

  const ownerId = `e2e_retry_store_${Date.now()}`
  const label = `#${ownerId}`
  const storeName = `global_store_${ownerId}`
  await firestore().collection('items').doc(ownerId).set({
    user: ALICE.uid,
    time: Date.now(),
    text: `${label}\nretry owner`,
    attr: null,
  })
  const consoleErrors: string[] = []
  const onConsole = (m: { type: () => string; text: () => string }) => {
    if (m.type() === 'error') consoleErrors.push(m.text())
  }
  page.on('console', onConsole)
  let storeDocId: string | null = null

  try {
    await withSecret(page)
    await loadUser(page, ALICE)
    await waitForApp(page)
    await expect.poll(() => page.evaluate(() => window._server_current), { timeout: 15_000 }).toBe(true)
    await expect.poll(() => savedId(page, label), { timeout: 15_000 }).toBe(ownerId)

    await page.evaluate(() => {
      const w = window as any
      w.__e2e_online = 0
      w.__e2e_offline = 0
      w.__e2e_alerts = []
      window.addEventListener('online', () => w.__e2e_online++)
      window.addEventListener('offline', () => w.__e2e_offline++)
      const bg = document.querySelector('.background')
      let wasVisible = !!bg?.classList.contains('visible')
      const record = () => {
        const visible = !!bg?.classList.contains('visible')
        if (visible && !wasVisible) {
          w.__e2e_alerts.push(bg?.querySelector('.modal')?.textContent?.trim() ?? '')
        }
        wasVisible = visible
      }
      if (bg) new MutationObserver(record).observe(bg, { attributes: true, attributeFilter: ['class'] })
    })

    // Drop Firestore's Listen channel without firing any browser `offline` event.
    failing = true
    failedHandshakes = 0
    const offlineDone = new Promise<void>(r => (resolveOffline = r))
    if (listen.activeGet) listen.activeGet.failNow()
    let offlineTimer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([
        offlineDone,
        new Promise<void>((_, reject) => {
          offlineTimer = setTimeout(() => reject(new Error('timed out waiting for failed Listen handshake')), 10_000)
        }),
      ])
    } finally {
      clearTimeout(offlineTimer)
    }
    await expect.poll(() => page.evaluate(() => window._server_current), { timeout: 5_000 }).toBe(false)
    await expect(page.locator('.sync-sign'), 'transient Listen loss stays quiet before 10 s without browser offline event').toHaveCount(0)

    // First save of the hidden store while confirmation cannot reach the server.
    await page.evaluate(l => void (window._item(l)!.global_store.v = 42), label)
    const alertModal = page.locator('.background.visible .modal')
    await expect(alertModal).toBeVisible({ timeout: 5_000 })
    await expect(alertModal).toContainText(`Could not save hidden state for ${ownerId}:`)
    expect(await findStore(storeName), 'no hidden store written yet on emulator').toBeNull()

    // Dismiss the alert so any second alert would be observed.
    await page.keyboard.press('Escape')
    await expect(page.locator('.background.visible')).toBeHidden({ timeout: 5_000 })

    // Re-enable the emulator connection without any browser `online` event or page action.
    failing = false
    released = true

    await expect.poll(() => page.evaluate(() => window._server_current), { timeout: 8_000 }).toBe(true)
    await expect(page.locator('.sync-sign'), 'sign clears after Listen reconnects without browser online event').toHaveCount(0, { timeout: 5_000 })
    await expect
      .poll(
        async () => {
          const found = await findStore(storeName)
          storeDocId = found?.id ?? null
          return found?.item ?? null
        },
        { timeout: 6_000 }
      )
      .toEqual({ v: 42 })

    expect((await findStores(storeName)).length, 'single hidden store document (no duplicate)').toBe(1)
    const obs = await page.evaluate(() => {
      const w = window as any
      return {
        online: w.__e2e_online as number,
        offline: w.__e2e_offline as number,
        alerts: w.__e2e_alerts as string[],
        visible: !!document.querySelector('.background.visible'),
      }
    })
    expect(obs.offline, 'no browser offline event').toBe(0)
    expect(obs.online, 'no browser online event').toBe(0)
    expect(obs.visible, 'no second alert open').toBe(false)
    expect(obs.alerts, 'exactly one failure alert shown').toHaveLength(1)
    expect(obs.alerts[0]).toContain(`Could not save hidden state for ${ownerId}:`)
    expect(
      consoleErrors.filter(e => e.includes(`persisting hidden item '${storeName}' failed:`)),
      'one real unavailable confirmation failure logged'
    ).toHaveLength(1)
  } finally {
    page.off('console', onConsole)
    stopped = true
    if (listen.activeGet) {
      const g = listen.activeGet
      listen.activeGet = null
      g.reqOut.destroy()
      await g.route.abort().catch(() => {})
    }
    await page.unroute(listenPattern).catch(() => {})
    await firestore().collection('items').doc(ownerId).delete().catch(() => {})
    const storeIds = new Set<string>()
    if (storeDocId) storeIds.add(storeDocId)
    for (const s of await findStores(storeName).catch(() => [])) storeIds.add(s.id)
    for (const id of storeIds) await firestore().collection('items').doc(id).delete().catch(() => {})
  }
})
