import { expect, test, type Page, type Route } from '@playwright/test'
import { focusMindbox, mindbox } from './editor_helpers.js'
import { customToken, firestore, inspectDoc, install, interceptMindItems, loadUser, secretFor, waitForApp, type TestUser } from './helpers.js'
import { encryptWithSecret } from '../../src/crypto.js'

// store-change propagation to items that EMBED a store owner (mind sync v2, slice 5a; design
// notes/design/mind_sync_store.md §3 and §6 in the vault). one self-contained personal account
// with only the generic #template utility installed (from the local mind.items checkout; the v2
// renderer is slice 5b): B's template region reads B's own store, A carries B's hidden tag and
// templates B, so A is a dependent of B and renders B through the real template() path. phases:
// (a) a foreign store delivery (a hidden document written behind the app) re-renders B AND the
// already-visible A without a reload or a visible-item write (server updateTime unchanged); (b) a
// local write through B's real saving accessor reaches A once the server holds it; (c) an
// item-and-store pair delivered in the two controlled orders, store observed before item and
// item observed before store, with an observable barrier between the two writes, pins the
// eventual output of the pair and of an embedding parent; (d) an owner whose handler renders its
// store change IN PLACE (a synchronous `true` from _on_global_store_change, the contract of
// hiddenItemChangedRemotely in index.svelte) keeps its rendered element and its render version
// through a foreign delivery and through its own save with the re-render opted out
// (save_global_store({ invalidate_elem_cache: false })), while A's version, the on-screen
// dependent the delivery of (a) re-renders, advanced there. the mutation pins are recorded in the
// review request, not automated
test.describe.configure({ mode: 'serial' })
test.setTimeout(300_000)

// a DEDICATED uid: every document under it is test-owned, so cleanup deletes them all by
// ownership (mind.page deletes a deleted item's store with it only best-effort, so app deletion
// alone is not cleanup) and the account starts fresh (the kdf profile document is removed too, so
// the phrase flow is the first-sign-in flow every run)
const USER: TestUser = { uid: 'store_prop_e2e', displayName: 'Store Propagation', email: 'store_prop@e2e.test' }
const PHRASE = 'store propagation e2e phrase'
const SECRET = secretFor(USER, PHRASE)
const B = '#e2e_prop_b'
const A = '#e2e_prop_a'
// the admin-created pair items carry deterministic ids
const C_ID = 'e2e-prop-c'
const E_ID = 'e2e-prop-e'

// an owner whose template region reads its own store through the non-saving accessor
const ownerText = (label: string) =>
  `${label}\n<!-- template -->\nv=<<JSON.stringify(_this._global_store.v ?? null)>>\n<!-- /template -->`
// a parent that templates the owner: the dependency edge comes from the owner's HIDDEN tag (the
// app derives edges from hidden tags, exactly as the vault items carry #_vault/<path>), and the
// #_template tag makes template() available
const parentText = (label: string, owner: string) =>
  `${label} embeds <<template('${owner}')>> #_template #_${owner.slice(1)}`

async function cleanup() {
  const db = firestore()
  const docs = await db.collection('items').where('user', '==', USER.uid).get()
  for (const doc of docs.docs) await doc.ref.delete()
  await db.collection('users').doc(USER.uid).delete()
}

// answers a secret phrase prompt (as tests/e2e/personal.spec.ts)
async function enterPhrase(page: Page, prompt: RegExp, phrase: string, button: string) {
  await expect(page.getByText(prompt)).toBeVisible({ timeout: 60_000 })
  await page.fill('#modal-input', phrase)
  await page.locator('.modal .button.confirm', { hasText: button }).click()
}

// the item's on-screen element, else the app's own render of it (as tests/e2e/rendering.ts)
const rendered = (page: Page, name: string) =>
  page.evaluate(async name => {
    const item = window._item(name, true)
    if (!item) return null
    const expired = new Promise<null>(resolve => setTimeout(() => resolve(null), 10_000))
    const elem = item.elem ?? (await Promise.race([window._render_item(item), expired]))
    return elem ? (elem as HTMLElement).textContent : null
  }, name)

const savedId = (page: Page, name: string) => page.evaluate(name => window._item(name, true)?.saved_id ?? null, name)

// the render version the app stamps on the first child of an item's on-screen .item element
// (Item.svelte afterUpdate; null for an item without one): a forced re-render increments it and
// replaces the element's children
const renderVersion = (page: Page, name: string) =>
  page.evaluate(name => {
    const item = window._item(name, true)
    return item ? (document.getElementById('item-' + item.id)?.firstElementChild?.getAttribute('_version') ?? null) : null
  }, name)

// an owner that renders its own store into an element it holds, from its change handler, and
// says so (the value the app reads; nothing else re-renders it)
const inPlaceOwnerText = (label: string) =>
  [
    `${label} <span class="v">v=null</span>`,
    '```js_removed',
    'function _on_global_store_change(id, remote) {',
    '  if (id != _this.id) return',
    "  const span = _this.elem?.querySelector('.v')",
    "  if (span) span.textContent = 'v=' + JSON.stringify(_this._global_store.v ?? null)",
    '  return true',
    '}',
    '```',
  ].join('\n')

// the app's hidden document shape (encryptItem of {hidden, time, attr: null, text} plus user),
// encrypted v0 with the account's stored secret, which the default-on reader accepts
async function writeStore(name: string, item: unknown) {
  const { encryptWithSecret } = await import('../../src/crypto.js')
  const time = Date.now()
  const text = JSON.stringify({ name, item })
  const cipher = await encryptWithSecret(JSON.stringify({ hidden: true, time, attr: null, text }), SECRET)
  await firestore()
    .collection('items')
    .doc()
    .set({ user: USER.uid, time, hidden: true, text: null, attr: null, cipher })
}

// the store value the server holds under a wrapper name (decrypting every hidden document of
// the account, since names live inside the ciphertext), or null when none does
async function serverStore(name: string): Promise<unknown> {
  const { decryptWithSecret } = await import('../../src/crypto.js')
  const snap = await firestore().collection('items').where('user', '==', USER.uid).where('hidden', '==', true).get()
  for (const doc of snap.docs) {
    try {
      const plain = JSON.parse(await decryptWithSecret(doc.data().cipher, SECRET))
      const wrapper = JSON.parse(plain.text)
      if (wrapper.name == name) return wrapper.item
    } catch {} // an unrelated or differently keyed record
  }
  return null
}

// a plaintext visible item written behind the app (the app applies it as a remote add)
async function writeItem(id: string, text: string) {
  await firestore().collection('items').doc(id).set({ user: USER.uid, time: Date.now(), text, attr: null })
}

// the server's write times of documents: the exact witness that nothing rewrote them (the app's
// own `time` field survives a redundant rewrite of the same payload)
const updateTimes = async (ids: string[]) => {
  const out: Record<string, number | null> = {}
  for (const id of ids) out[id] = (await firestore().collection('items').doc(id).get()).updateTime?.toMillis() ?? null
  return out
}

test.beforeAll(cleanup)
test.afterAll(cleanup)

test('a store change re-renders the owner and the items that template it', async ({ page }) => {
  // the generic #template utility installs from the local mind.items checkout with the fake token
  // (as loadAdmin does; the route is always intercepted, so no real token is involved)
  expect(await interceptMindItems(page), 'mind.items local checkout required').toBe(true)
  await page.addInitScript(() => localStorage.setItem('mindpage_github_token', 'e2e-local'))
  // a fresh account: sign in by custom token, then the first-sign-in phrase flow
  const token = await customToken(USER)
  await page.goto('/')
  await page.waitForFunction(() => !!window.firebase?.auth?.signInWithCustomToken, null, { timeout: 30_000 })
  await page.evaluate(token => {
    sessionStorage.setItem('mindpage_signin_pending', '1')
    document.cookie = '__session=signin_pending;max-age=600'
    void window.firebase.auth.signInWithCustomToken(window.firebase.auth.getAuth(window.firebase), token)
  }, token)
  await expect
    .poll(() => page.evaluate(() => window._init_time > 0 && window._readonly === false).catch(() => false), {
      timeout: 90_000,
    })
    .toBe(true)
  await enterPhrase(page, /Choose a .*secret phrase/, PHRASE, 'Continue')
  await enterPhrase(page, /Confirm your new secret phrase/, PHRASE, 'Confirm')
  await waitForApp(page)
  expect(await install(page, 'template')).toBeNull()
  // reload so the utility's init code has run; the stored secret decrypts without a prompt
  await page.reload()
  await waitForApp(page)
  await expect.poll(() => page.evaluate(() => (window as any).__hiddenAuthoritative), { timeout: 30_000 }).toBe(true)
  const warnings: string[] = []
  page.on('console', m => {
    if (m.type() == 'warning') warnings.push(m.text())
  })

  await page.evaluate(text => void window._create(text), ownerText(B))
  await expect.poll(() => savedId(page, B), { timeout: 30_000 }).toBeTruthy()
  await page.evaluate(text => void window._create(text), parentText(A, B))
  await expect.poll(() => savedId(page, A), { timeout: 30_000 }).toBeTruthy()
  const bId = (await savedId(page, B))!
  const aId = (await savedId(page, A))!
  // dependents hold LOCAL ids (a fresh item keeps its temporary id in this session)
  const aLocal = await page.evaluate(([A]) => window._item(A)!.id, [A] as const)
  expect(await page.evaluate(([B]) => (window._item(B) as any).dependents as string[], [B] as const)).toContain(aLocal)
  await expect.poll(() => rendered(page, B)).toContain('v=null')
  await expect.poll(() => rendered(page, A)).toContain('v=null')

  // (a) a foreign store delivery re-renders B and the already-visible A with no visible write:
  // the two documents' server write times must have settled (two non-null samples half a second
  // apart agree) and then stay unchanged
  let before: Record<string, number | null> = {}
  await expect
    .poll(async () => {
      const first = await updateTimes([aId, bId])
      await new Promise(resolve => setTimeout(resolve, 500))
      const second = await updateTimes([aId, bId])
      const stable = Object.values(first).every(t => t !== null) && JSON.stringify(first) == JSON.stringify(second)
      if (stable) before = second
      return stable
    })
    .toBe(true)
  // A, created last, is the item on screen here (B has no element of its own: the view shows the
  // item created last, and rendered() draws B through _render_item), so A is the render the
  // delivery is seen to force: its version must advance (contrast (d))
  const aVersion = await renderVersion(page, A)
  expect(aVersion).not.toBeNull()
  await writeStore(`global_store_${bId}`, { v: 1 })
  await expect.poll(() => rendered(page, B), { timeout: 30_000 }).toContain('v=1')
  await expect.poll(() => rendered(page, A), { timeout: 30_000 }).toContain('v=1')
  expect(await updateTimes([aId, bId])).toEqual(before)
  await expect.poll(() => renderVersion(page, A), { timeout: 30_000 }).not.toEqual(aVersion)

  // (b) a local write through B's real saving accessor reaches A once the server holds it
  await page.evaluate(([B]) => void (window._item(B)!.global_store.v = 2), [B] as const)
  await expect.poll(() => serverStore(`global_store_${bId}`), { timeout: 30_000 }).toEqual({ v: 2 })
  await expect.poll(() => rendered(page, A), { timeout: 30_000 }).toContain('v=2')
  await expect.poll(() => rendered(page, B), { timeout: 30_000 }).toContain('v=2')

  // (c1) store observed before item: the store arrives for a missing owner (the app's warning is
  // the barrier), then the item; the pair and a parent created afterwards settle on the value
  const cName = '#e2e_prop_c'
  await writeStore(`global_store_${C_ID}`, { v: 7 })
  await expect
    .poll(() => warnings.some(w => w.includes(`missing local item for remote-added hidden item global_store_${C_ID}`)), {
      timeout: 30_000,
    })
    .toBe(true)
  await writeItem(C_ID, ownerText(cName))
  await expect.poll(() => rendered(page, cName), { timeout: 30_000 }).toContain('v=7')
  await page.evaluate(text => void window._create(text), parentText('#e2e_prop_d', cName))
  await expect.poll(() => savedId(page, '#e2e_prop_d'), { timeout: 30_000 }).toBeTruthy()
  await expect.poll(() => rendered(page, '#e2e_prop_d'), { timeout: 30_000 }).toContain('v=7')

  // (c2) item observed before store: the item renders with no store (the barrier), an embedding
  // parent is created while the store is still absent, then the store arrives and both update
  const eName = '#e2e_prop_e'
  await writeItem(E_ID, ownerText(eName))
  await expect.poll(() => rendered(page, eName), { timeout: 30_000 }).toContain('v=null')
  await page.evaluate(text => void window._create(text), parentText('#e2e_prop_f', eName))
  await expect.poll(() => savedId(page, '#e2e_prop_f'), { timeout: 30_000 }).toBeTruthy()
  await expect.poll(() => rendered(page, '#e2e_prop_f'), { timeout: 30_000 }).toContain('v=null')
  await writeStore(`global_store_${E_ID}`, { v: 9 })
  await expect.poll(() => rendered(page, eName), { timeout: 30_000 }).toContain('v=9')
  await expect.poll(() => rendered(page, '#e2e_prop_f'), { timeout: 30_000 }).toContain('v=9')

  // (d) an owner that renders its store change in place is not re-rendered: the element it
  // rewrote and its render version survive a foreign delivery (the forced re-render, due one
  // second after it, never comes) and its own save with the re-render opted out
  const G = '#e2e_prop_g'
  await page.evaluate(text => void window._create(text), inPlaceOwnerText(G))
  await expect.poll(() => savedId(page, G), { timeout: 30_000 }).toBeTruthy()
  const gId = (await savedId(page, G))!
  // its own render first (every item of this page is hidden behind the toggle and rendered on
  // request; before the measuring window mounted by identity, the previous request's window
  // `[0, 1)` happened to mount a new item at index 0, and this row read the element it never asked for)
  await expect.poll(() => rendered(page, G), { timeout: 30_000 }).toContain('v=null')
  // a new item's renders settle first (the id change after its first save is one more render)
  let gVersion: string | null = null
  await expect
    .poll(
      async () => {
        const first = await renderVersion(page, G)
        await new Promise(resolve => setTimeout(resolve, 1500))
        const second = await renderVersion(page, G)
        if (first !== null && first === second) gVersion = second
        return first !== null && first === second
      },
      { timeout: 30_000 }
    )
    .toBe(true)
  const spanState = () =>
    page.evaluate(([G]) => {
      const span = (window._item(G)!.elem?.querySelector('.v') ?? null) as HTMLElement | null
      return span ? [span.dataset.mark ?? null, span.textContent] : null
    }, [G] as const)
  await page.evaluate(([G]) => void ((window._item(G)!.elem!.querySelector('.v') as HTMLElement).dataset.mark = 'kept'), [G] as const)
  await writeStore(`global_store_${gId}`, { v: 1 })
  await expect.poll(() => rendered(page, G), { timeout: 30_000 }).toContain('v=1')
  await new Promise(resolve => setTimeout(resolve, 2500)) // past the forced render's delay
  expect(await spanState()).toEqual(['kept', 'v=1']) // the same element, rewritten in place
  expect(await renderVersion(page, G)).toEqual(gVersion)
  await page.evaluate(([G]) => {
    const item = window._item(G)! as any
    item._global_store.v = 2
    item.save_global_store({ invalidate_elem_cache: false })
  }, [G] as const)
  await expect.poll(() => serverStore(`global_store_${gId}`), { timeout: 30_000 }).toEqual({ v: 2 })
  await expect.poll(() => rendered(page, G), { timeout: 30_000 }).toContain('v=2')
  await new Promise(resolve => setTimeout(resolve, 2500))
  expect(await spanState()).toEqual(['kept', 'v=2'])
  expect(await renderVersion(page, G)).toEqual(gVersion)
})

// signed-in end-to-end witness for #keys (external/mind.items/keys.md + keys.js) across TWO
// SEPARATE browser contexts (distinct localStorage, IndexedDB, and auth sessions): real /_install,
// real MindBox commands, encrypted server document, cross-device delivery, differing-credential
// confirmation (cancel then replace), cleanup observed back on the source device, and zero fake
// canaries in modal texts, final body text, MindBox histories, serializable console args, or raw +
// decrypted final Firestore items and history.
test('#keys moves fake credentials between two separate browser contexts through its encrypted store', async ({
  browser,
}) => {
  const KEYS_USER: TestUser = { uid: 'keys_move_e2e', displayName: 'Keys Move', email: 'keys_move@e2e.test' }
  const KEYS_PHRASE = 'keys move e2e phrase'
  const KEYS_SECRET = secretFor(KEYS_USER, KEYS_PHRASE)
  const FAKE = {
    github: 'FAKE_E2E_GH_TOKEN_987654',
    soniox: 'FAKE_E2E_SONIOX_KEY_112233',
    xai: 'FAKE_E2E_XAI_KEY_445566',
    gemini: 'FAKE_E2E_GEMINI_KEY_778899',
    staleXai: 'FAKE_E2E_XAI_STALE_000111',
  }
  const ALL_CANARIES = Object.values(FAKE)

  async function cleanupKeys(): Promise<number> {
    const db = firestore()
    let failures = 0
    for (const col of ['items', 'history']) {
      const snap = await db.collection(col).where('user', '==', KEYS_USER.uid).get()
      for (const doc of snap.docs) {
        try {
          await doc.ref.delete()
        } catch {
          failures++
        }
      }
    }
    try {
      await db.collection('users').doc(KEYS_USER.uid).delete()
    } catch {
      failures++
    }
    return failures
  }

  type ConsoleEntry = { type: string; text: string; args: Promise<unknown[]> }
  const attachRecorders = (p: Page) => {
    const consoleEntries: ConsoleEntry[] = []
    const pageErrors: string[] = []
    p.on('console', m => {
      consoleEntries.push({
        type: m.type(),
        text: m.text(),
        args: Promise.all(m.args().map(a => a.jsonValue().catch(() => '<unserializable>'))),
      })
    })
    p.on('pageerror', e => void pageErrors.push(String(e)))
    return { consoleEntries, pageErrors }
  }

  const enterCommand = async (p: Page, cmd: string) => {
    await p.bringToFront()
    await p.evaluate(() => (window as any)._mindbox_return)
    // when a command returns nothing or a text, the route clears or sets the box and then blurs or focuses it in
    // a timer of zero delay (the handling of a command's return), and the box's textarea is visible only while it
    // is focused. `_mindbox_return` resolves after that timer was set, so a timer set here runs after it (equal
    // delays fire in the order they were set). without this wait, `isVisible()` below could be true a moment
    // before the blur, and the click then waited for a visible textarea until the test's own limit
    await p.evaluate(() => new Promise(resolve => setTimeout(resolve)))
    const mb = mindbox(p)
    await expect(mb).toHaveValue('', { timeout: 15_000 })
    await expect
      .poll(() => p.evaluate(() => !(window as any)._editor_change_pending), { timeout: 15_000 })
      .toBe(true)
    if (await mb.isVisible()) await mb.click()
    else await focusMindbox(p)
    await expect(mb).toBeFocused()
    await mb.fill(cmd)
    await p.keyboard.press('Shift+Enter')
  }

  const readHiddenStoreDoc = async (storeName: string) => {
    const { decryptWithSecret } = await import('../../src/crypto.js')
    const snap = await firestore().collection('items').where('user', '==', KEYS_USER.uid).where('hidden', '==', true).get()
    for (const doc of snap.docs) {
      const data = doc.data()
      if (typeof data.cipher != 'string') continue
      try {
        const plain = JSON.parse(await decryptWithSecret(data.cipher, KEYS_SECRET))
        const wrapper = JSON.parse(plain.text)
        if (wrapper.name == storeName) return { id: doc.id, data, wrapper }
      } catch {}
    }
    return null
  }

  expect(await cleanupKeys(), 'pre-test cleanup for KEYS_USER').toBe(0)
  const ctxA = await browser.newContext()
  const ctxB = await browser.newContext()
  let cleanupFailures = 0
  try {
    const pageA = await ctxA.newPage()
    const pageB = await ctxB.newPage()
    const recA = attachRecorders(pageA)
    const recB = attachRecorders(pageB)

    // Source device (context A): first sign-in, set fake credentials, install #keys from local checkout
    expect(await interceptMindItems(pageA), 'mind.items local checkout required').toBe(true)
    await loadUser(pageA, KEYS_USER)
    await enterPhrase(pageA, /Choose a .*secret phrase/, KEYS_PHRASE, 'Continue')
    await enterPhrase(pageA, /Confirm your new secret phrase/, KEYS_PHRASE, 'Confirm')
    await waitForApp(pageA)
    await expect
      .poll(() =>
        pageA.evaluate(
          () =>
            (window as any)._server_confirmed === true &&
            (window as any)._server_current === true &&
            (window as any).__hiddenAuthoritative === true
        ),
        { timeout: 30_000 }
      )
      .toBe(true)
    await pageA.evaluate(keys => {
      localStorage.setItem('mindpage_github_token', keys.github)
      localStorage.setItem('mindpage_soniox_api_key', keys.soniox)
      localStorage.setItem('mindpage_xai_api_key', keys.xai)
      localStorage.setItem('mindpage_gemini_api_key', keys.gemini)
    }, FAKE)
    expect(await install(pageA, 'keys'), '/_install keys').toBeNull()
    await expect.poll(() => savedId(pageA, '#keys'), { timeout: 30_000 }).toBeTruthy()
    await expect
      .poll(() => pageA.evaluate(() => window.__items.every(i => !i.saving)), { timeout: 30_000 })
      .toBe(true)
    const keysId = (await savedId(pageA, '#keys'))!
    const storeName = `global_store_${keysId}`

    // Destination device (separate context B): returning-device sign-in + phrase unlock, stale differing xAI key
    await loadUser(pageB, KEYS_USER)
    await enterPhrase(pageB, /Enter your secret phrase/, KEYS_PHRASE, 'Continue')
    await waitForApp(pageB)
    await expect.poll(() => savedId(pageB, '#keys'), { timeout: 30_000 }).toBe(keysId)
    await expect
      .poll(
        () =>
          pageB.evaluate(
            () => (window as any)._server_confirmed === true && (window as any)._server_current === true
          ),
        { timeout: 30_000 }
      )
      .toBe(true)
    await pageB.evaluate(staleXai => {
      localStorage.removeItem('mindpage_github_token')
      localStorage.removeItem('mindpage_soniox_api_key')
      localStorage.removeItem('mindpage_gemini_api_key')
      localStorage.setItem('mindpage_xai_api_key', staleXai)
    }, FAKE.staleXai)

    // (a) Pack on source device A through the real MindBox command
    await enterCommand(pageA, '/keys pack')
    const modalA = pageA.locator('.modal')
    await expect(modalA).toBeVisible({ timeout: 30_000 })
    const packModalText = await modalA.innerText()
    expect(packModalText).toContain('Copied locally (4): GitHub token, Soniox, xAI, Gemini')
    expect(packModalText).toContain('Not on this device: none')
    expect(packModalText).toContain('Sync to the hidden store was requested')
    for (const c of ALL_CANARIES) expect(packModalText).not.toContain(c)
    await modalA.locator('.button.confirm', { hasText: 'OK' }).click()
    await expect(modalA).toBeHidden({ timeout: 15_000 })
    await expect(pageA.locator('#textarea-mindbox')).toHaveValue('', { timeout: 15_000 })

    // (b) Server holds encrypted hidden document (text=null, attr=null, cipher present, no plaintext canary)
    let packedDoc: Awaited<ReturnType<typeof readHiddenStoreDoc>> = null
    await expect
      .poll(async () => {
        packedDoc = await readHiddenStoreDoc(storeName)
        return typeof packedDoc?.wrapper?.item?._keys
      }, { timeout: 30_000 })
      .toBe('string')
    expect(packedDoc!.data.text, 'encrypted server doc keeps text=null').toBeNull()
    expect(packedDoc!.data.attr, 'encrypted server doc keeps attr=null').toBeNull()
    expect(typeof packedDoc!.data.cipher == 'string' && packedDoc!.data.cipher.length > 0, 'cipher present').toBe(true)
    const rawPackedJson = JSON.stringify(packedDoc!.data)
    for (const c of ALL_CANARIES) expect(rawPackedJson, 'raw server doc contains no canary').not.toContain(c)
    expect(JSON.parse(packedDoc!.wrapper.item._keys).keys).toEqual({
      mindpage_github_token: FAKE.github,
      mindpage_soniox_api_key: FAKE.soniox,
      mindpage_xai_api_key: FAKE.xai,
      mindpage_gemini_api_key: FAKE.gemini,
    })

    // (c) Pack arrives on separate browser context B; `/keys` reports this device's view
    await expect
      .poll(() => pageB.evaluate(() => typeof (window._item('#keys', true) as any)?._global_store?._keys), {
        timeout: 30_000,
      })
      .toBe('string')
    await enterCommand(pageB, '/keys')
    const modalB = pageB.locator('.modal')
    await expect(modalB).toBeVisible({ timeout: 30_000 })
    const statusTextB = await modalB.innerText()
    expect(statusTextB).toContain("This device's view — packed (4): GitHub token, Soniox, xAI, Gemini")
    expect(statusTextB).toContain('Packed at:')
    for (const c of ALL_CANARIES) expect(statusTextB).not.toContain(c)
    await modalB.locator('.button.confirm', { hasText: 'OK' }).click()
    await expect(modalB).toBeHidden({ timeout: 15_000 })

    // (d) `/keys unpack` on B prompts ONLY for differing xAI key; Cancel keeps stale token and pack
    await enterCommand(pageB, '/keys unpack')
    await expect(modalB).toBeVisible({ timeout: 30_000 })
    const confirmText1 = await modalB.innerText()
    expect(confirmText1).toContain('Replace differing key on this device (1): xAI?')
    expect(confirmText1).toContain('Packed at:')
    expect(confirmText1).not.toContain('GitHub token')
    expect(confirmText1).not.toContain('Soniox')
    expect(confirmText1).not.toContain('Gemini')
    for (const c of ALL_CANARIES) expect(confirmText1).not.toContain(c)
    await modalB.locator('.button.cancel', { hasText: 'Cancel' }).click()
    await expect(modalB).toBeHidden({ timeout: 15_000 })
    await expect(pageB.locator('#textarea-mindbox')).toHaveValue('', { timeout: 15_000 })
    expect(
      await pageB.evaluate(() => ({
        github: localStorage.getItem('mindpage_github_token'),
        soniox: localStorage.getItem('mindpage_soniox_api_key'),
        xai: localStorage.getItem('mindpage_xai_api_key'),
        gemini: localStorage.getItem('mindpage_gemini_api_key'),
      })),
      'Cancel leaves destination localStorage untouched'
    ).toEqual({ github: null, soniox: null, xai: FAKE.staleXai, gemini: null })
    expect(typeof (await readHiddenStoreDoc(storeName))?.wrapper?.item?._keys, 'Cancel keeps server pack').toBe('string')

    // Confirmed `/keys unpack` on B prompts again (verify second prompt before clicking Replace),
    // then writes all 4 credentials and requests cleanup
    await enterCommand(pageB, '/keys unpack')
    await expect(modalB).toBeVisible({ timeout: 30_000 })
    const confirmText2 = await modalB.innerText()
    expect(confirmText2).toContain('Replace differing key on this device (1): xAI?')
    expect(confirmText2).toContain('Packed at:')
    expect(confirmText2).not.toContain('GitHub token')
    expect(confirmText2).not.toContain('Soniox')
    expect(confirmText2).not.toContain('Gemini')
    for (const c of ALL_CANARIES) expect(confirmText2).not.toContain(c)
    await modalB.locator('.button.confirm', { hasText: 'Replace' }).click()
    await expect(modalB).toContainText('Wrote locally (4): GitHub token, Soniox, xAI, Gemini', { timeout: 30_000 })
    const unpackResultText = await modalB.innerText()
    expect(unpackResultText).toContain('Cleanup of the hidden store was requested')
    for (const c of ALL_CANARIES) expect(unpackResultText).not.toContain(c)
    await modalB.locator('.button.confirm', { hasText: 'OK' }).click()
    await expect(modalB).toBeHidden({ timeout: 15_000 })
    await expect(pageB.locator('#textarea-mindbox')).toHaveValue('', { timeout: 15_000 })
    expect(
      await pageB.evaluate(() => ({
        github: localStorage.getItem('mindpage_github_token'),
        soniox: localStorage.getItem('mindpage_soniox_api_key'),
        xai: localStorage.getItem('mindpage_xai_api_key'),
        gemini: localStorage.getItem('mindpage_gemini_api_key'),
      })),
      'confirmed unpack writes all 4 credentials into destination context localStorage'
    ).toEqual({ github: FAKE.github, soniox: FAKE.soniox, xai: FAKE.xai, gemini: FAKE.gemini })

    // (e) Cleanup reaches server (encrypted empty store) AND propagates back to source context A
    await expect
      .poll(async () => {
        const doc = await readHiddenStoreDoc(storeName)
        return doc ? [doc.data.text, doc.data.attr, typeof doc.data.cipher, '_keys' in (doc.wrapper.item ?? {})] : null
      }, { timeout: 30_000 })
      .toEqual([null, null, 'string', false])
    await expect
      .poll(() => pageA.evaluate(() => (window._item('#keys', true) as any)?._global_store?._keys ?? null), {
        timeout: 30_000,
      })
      .toBeNull()
    await enterCommand(pageA, '/keys')
    await expect(modalA).toBeVisible({ timeout: 30_000 })
    const finalStatusTextA = await modalA.innerText()
    expect(finalStatusTextA).toContain("This device's view: nothing is packed.")
    for (const c of ALL_CANARIES) expect(finalStatusTextA).not.toContain(c)
    await modalA.locator('.button.confirm', { hasText: 'OK' }).click()
    await expect(modalA).toBeHidden({ timeout: 15_000 })
    await pageA.evaluate(() => (window as any)._mindbox_return)
    await expect(mindbox(pageA)).toHaveValue('', { timeout: 15_000 })
    // Source credentials remain intact on device A
    expect(
      await pageA.evaluate(() => ({
        github: localStorage.getItem('mindpage_github_token'),
        soniox: localStorage.getItem('mindpage_soniox_api_key'),
        xai: localStorage.getItem('mindpage_xai_api_key'),
        gemini: localStorage.getItem('mindpage_gemini_api_key'),
      })),
      'source device credentials stay intact'
    ).toEqual({ github: FAKE.github, soniox: FAKE.soniox, xai: FAKE.xai, gemini: FAKE.gemini })

    // (f) Canary audit across final visible body text, MindBox histories, serializable console
    // arguments, and ALL raw + decrypted final Firestore items and history records (including the
    // cleaned hidden store; decryption errors fail the row)
    expect(recA.pageErrors, 'zero pageerrors on source device').toEqual([])
    expect(recB.pageErrors, 'zero pageerrors on destination device').toEqual([])
    const historyA = await pageA.evaluate(() => [...((window as any)._mindbox_history ?? [])] as string[])
    const historyB = await pageB.evaluate(() => [...((window as any)._mindbox_history ?? [])] as string[])
    expect(historyA, 'source MindBox history records /keys pack and /keys').toEqual(
      expect.arrayContaining(['/keys pack', '/keys'])
    )
    expect(historyB, 'destination MindBox history records /keys and /keys unpack').toEqual(
      expect.arrayContaining(['/keys', '/keys unpack'])
    )
    for (const [label, p, rec, boxHistory] of [
      ['source', pageA, recA, historyA],
      ['destination', pageB, recB, historyB],
    ] as const) {
      const bodyText = await p.evaluate(() => document.body.innerText)
      const boxHistoryJson = JSON.stringify(boxHistory)
      for (const c of ALL_CANARIES) {
        expect(bodyText, `${label} final body text holds no canary`).not.toContain(c)
        expect(boxHistoryJson, `${label} MindBox history holds no canary`).not.toContain(c)
      }
      for (const entry of rec.consoleEntries) {
        const rawArgs = JSON.stringify(await entry.args)
        for (const c of ALL_CANARIES) {
          expect(entry.text, `${label} console text holds no canary`).not.toContain(c)
          expect(rawArgs, `${label} raw console args hold no canary`).not.toContain(c)
        }
      }
    }
    await expect
      .poll(
        async () =>
          (await firestore().collection('history').where('user', '==', KEYS_USER.uid).where('item', '==', keysId).get())
            .size,
        { message: `at least one Firestore history record exists for installed #keys (${keysId})`, timeout: 30_000 }
      )
      .toBeGreaterThanOrEqual(1)
    const auditedCounts: Record<string, number> = {}
    for (const col of ['items', 'history']) {
      const snap = await firestore().collection(col).where('user', '==', KEYS_USER.uid).get()
      auditedCounts[col] = snap.size
      for (const doc of snap.docs) {
        const { combined } = await inspectDoc(doc.data(), KEYS_SECRET)
        for (const c of ALL_CANARIES) {
          expect(combined, `Firestore ${col}/${doc.id} (raw + decrypted) holds no canary`).not.toContain(c)
        }
      }
    }
    expect(auditedCounts.items, 'audited final items include welcome, #keys, and cleaned hidden store').toBeGreaterThanOrEqual(3)
    expect(auditedCounts.history, 'audited final history includes at least one record').toBeGreaterThanOrEqual(1)
  } finally {
    await ctxA.close()
    await ctxB.close()
    cleanupFailures = await cleanupKeys()
  }
  expect(cleanupFailures, 'post-test cleanup for KEYS_USER').toBe(0)
})

// Hidden deliveries (own saves or foreign writes) never restart sessionTime, so session items stay
// shown on an empty box; a foreign change of a visible item restarts sessionTime and folds them.
test('hidden deliveries (own or foreign) leave session items shown; a foreign visible change folds them', async ({ page }) => {
  const SESSION_USER: TestUser = {
    uid: 'store_session_e2e',
    displayName: 'Store Session',
    email: 'store_session@e2e.test',
  }
  const SESSION_SECRET = secretFor(SESSION_USER, 'store session e2e phrase')
  const OLD = '#e2e_sess_old'
  const OWNER = '#e2e_sess_owner'
  const NOTE = '#e2e_sess_note'

  const cleanupSession = async () => {
    const db = firestore()
    for (const col of ['items', 'history']) {
      const snap = await db.collection(col).where('user', '==', SESSION_USER.uid).get()
      for (const doc of snap.docs) await doc.ref.delete()
    }
    await db.collection('users').doc(SESSION_USER.uid).delete()
  }

  const findStoreDoc = async (name: string): Promise<{ docId: string; item: unknown } | null> => {
    const { decryptWithSecret } = await import('../../src/crypto.js')
    const snap = await firestore().collection('items').where('user', '==', SESSION_USER.uid).where('hidden', '==', true).get()
    for (const doc of snap.docs) {
      try {
        const plain = JSON.parse(await decryptWithSecret(doc.data().cipher, SESSION_SECRET))
        const wrapper = JSON.parse(plain.text)
        if (wrapper.name == name) return { docId: doc.id, item: wrapper.item }
      } catch {}
    }
    return null
  }

  const pageErrors: string[] = []
  page.on('pageerror', err => void pageErrors.push(err.message))

  await cleanupSession()
  try {
    // Seed an older baseline item before the session starts so hideIndexForSession < items.length
    await firestore()
      .collection('items')
      .doc('e2e-sess-old')
      .set({ user: SESSION_USER.uid, time: Date.now() - 60_000, text: `${OLD} an older baseline item`, attr: null })
    await page.addInitScript(secret => {
      localStorage.setItem('mindpage_secret', secret)
      localStorage.setItem('mindpage_kdf', 'off')
    }, SESSION_SECRET)
    await loadUser(page, SESSION_USER)
    await waitForApp(page)
    await expect.poll(() => page.evaluate(() => (window as any).__hiddenAuthoritative), { timeout: 30_000 }).toBe(true)

    const shownState = () =>
      page.evaluate(
        ([owner, note, old]) => {
          const items = (window as any).__items as any[]
          const hideIndex = (window as any).__hideIndex as number
          const isShown = (label: string) => {
            const it = window._item(label, true)
            if (!it) return false
            const idx = items.findIndex(x => x.id === it.id)
            return idx >= 0 && idx < hideIndex && !!it.elem
          }
          return { hideIndex, ownerShown: isShown(owner), noteShown: isShown(note), oldShown: isShown(old) }
        },
        [OWNER, NOTE, OLD] as const
      )

    // Re-rank via a non-matching query then empty box so no item is soft-touched
    const reRankEmpty = async () => {
      if (!(await mindbox(page).evaluate(el => document.activeElement === el))) await focusMindbox(page)
      await mindbox(page).fill('zz_no_match')
      await expect
        .poll(() => page.evaluate(() => (window as any)._mindboxDebounced === false && (window as any)._mindboxApplied === 'zz_no_match'), {
          timeout: 15_000,
        })
        .toBe(true)
      await mindbox(page).fill('')
      await expect
        .poll(() => page.evaluate(() => (window as any)._mindboxDebounced === false && (window as any)._mindboxApplied === ''), {
          timeout: 15_000,
        })
        .toBe(true)
    }

    const SHOWN = { hideIndex: 2, ownerShown: true, noteShown: true, oldShown: false }
    const FOLDED = { hideIndex: 0, ownerShown: false, noteShown: false, oldShown: false }

    expect(await shownState(), 'baseline item starts folded before session edits').toEqual(FOLDED)

    // Create two items in this session
    await page.evaluate(t => void window._create(t), `${OWNER} store owner`)
    await page.evaluate(t => void window._create(t), `${NOTE} touched in this session`)
    await expect.poll(() => savedId(page, OWNER), { timeout: 30_000 }).toBeTruthy()
    await expect.poll(() => savedId(page, NOTE), { timeout: 30_000 }).toBeTruthy()
    const ownerId = (await savedId(page, OWNER))!
    const storeName = `global_store_${ownerId}`
    await reRankEmpty()
    await expect.poll(shownState, { message: 'both session items shown after creation', timeout: 15_000 }).toEqual(SHOWN)

    // (1a) Own hidden store create (added echo) leaves session items shown
    await page.evaluate(label => void ((window._item(label, true) as any).global_store.v = 1), OWNER)
    await expect.poll(async () => (await findStoreDoc(storeName))?.item ?? null, { timeout: 30_000 }).toEqual({ v: 1 })
    const storeDocId = (await findStoreDoc(storeName))!.docId
    await expect
      .poll(
        () => page.evaluate(label => !(window._item(label, true) as any)?.saving_global_store && !!(window as any).__hiddenAuthoritative, OWNER),
        { message: 'own store create settled and echoed', timeout: 30_000 }
      )
      .toBe(true)
    await reRankEmpty()
    expect(await shownState(), 'own hidden store create leaves session items shown').toEqual(SHOWN)

    // (1b) Own hidden store update (modified echo) also leaves session items shown
    await page.evaluate(label => void ((window._item(label, true) as any).global_store.v = 2), OWNER)
    await expect.poll(async () => (await findStoreDoc(storeName))?.item ?? null, { timeout: 30_000 }).toEqual({ v: 2 })
    await expect
      .poll(
        () => page.evaluate(label => !(window._item(label, true) as any)?.saving_global_store && !!(window as any).__hiddenAuthoritative, OWNER),
        { message: 'own store update settled and echoed', timeout: 30_000 }
      )
      .toBe(true)
    await reRankEmpty()
    expect(await shownState(), 'own hidden store update leaves session items shown').toEqual(SHOWN)

    // (2) Foreign update to the same hidden store (Admin SDK) ALSO leaves session items shown
    const { encryptWithSecret } = await import('../../src/crypto.js')
    const time = Date.now()
    const cipher = await encryptWithSecret(
      JSON.stringify({ hidden: true, time, attr: null, text: JSON.stringify({ name: storeName, item: { v: 3 } }) }),
      SESSION_SECRET
    )
    await firestore()
      .collection('items')
      .doc(storeDocId)
      .set({ user: SESSION_USER.uid, time, hidden: true, text: null, attr: null, cipher })
    await expect
      .poll(
        () =>
          page.evaluate(
            label => ((window._item(label, true) as any)?._global_store?.v ?? null) === 3 && !!(window as any).__hiddenAuthoritative,
            OWNER
          ),
        { message: 'foreign hidden store update applied in page', timeout: 30_000 }
      )
      .toBe(true)
    await reRankEmpty()
    expect(await shownState(), 'foreign hidden store update leaves session items shown').toEqual(SHOWN)

    // (3) Control: a foreign change of a VISIBLE item restarts sessionTime and folds session items
    await firestore()
      .collection('items')
      .doc('e2e-sess-old')
      .set({ user: SESSION_USER.uid, time: Date.now() - 60_000, text: `${OLD} updated from elsewhere`, attr: null })
    await expect
      .poll(() => page.evaluate(label => window._item(label, true)?.text ?? '', OLD), {
        message: 'foreign visible change applied in page',
        timeout: 30_000,
      })
      .toContain('updated from elsewhere')
    await reRankEmpty()
    expect(await shownState(), 'foreign change of a visible item folds session items').toEqual(FOLDED)
    expect(pageErrors, 'zero pageerrors').toEqual([])
  } finally {
    await cleanupSession()
  }
})


// -----------------------------------------------------------------------------------------------
// Sharing key removal save-order flow (save_order): dedicated synthetic user on this lane.
// Verifies every outgoing items/{id} write payload strictly (never collapsing missing fields to
// null), before and after installing real #sharer, plus held queue/dependency and sole-tab fixed
// owner editing.
// -----------------------------------------------------------------------------------------------
const SO_USER: TestUser = { uid: 'save_order_e2e', displayName: 'Save Order', email: 'save_order@e2e.test' }
const SO_PHRASE = 'save order e2e phrase'
const SO_SECRET = secretFor(SO_USER, SO_PHRASE)

type StrictItemWrite = {
  tMs: number
  docId: string
  text: string | null
  cipher: string | null
  attr: Record<string, any> | null
  wasHeld: boolean
}

function decodeStrictFsValue(val: any): any {
  if (!val || typeof val !== 'object') throw new Error(`malformed firestore field value: ${JSON.stringify(val)}`)
  if ('nullValue' in val) return null
  if ('stringValue' in val) return val.stringValue
  if ('booleanValue' in val) return val.booleanValue
  if ('integerValue' in val) return Number(val.integerValue)
  if ('doubleValue' in val) return Number(val.doubleValue)
  if ('timestampValue' in val) return val.timestampValue
  if ('bytesValue' in val) return val.bytesValue
  if ('arrayValue' in val) return (val.arrayValue?.values ?? []).map(decodeStrictFsValue)
  if ('mapValue' in val) {
    const out: Record<string, any> = {}
    for (const [k, v] of Object.entries(val.mapValue?.fields ?? {})) out[k] = decodeStrictFsValue(v)
    return out
  }
  throw new Error(`unhandled firestore field value: ${JSON.stringify(val)}`)
}

function parseStrictItemWrites(body: string, t0: number, wasHeld: boolean): StrictItemWrite[] {
  const out: StrictItemWrite[] = []
  const params = new URLSearchParams(body)
  for (const [k, v] of params.entries()) {
    if (!/^req\d+___data__$/.test(k)) continue
    const parsed = JSON.parse(v)
    if (!Array.isArray(parsed?.writes)) continue
    for (const w of parsed.writes) {
      const upd = w?.update
      if (!upd?.name) continue
      const m = String(upd.name).match(/\/documents\/items\/([^/]+)$/)
      if (!m) continue
      const fields = upd.fields ?? {}
      // Fail loudly if an items/{id} write omits any expected core field (do not coerce missing to null)
      for (const reqField of ['text', 'cipher', 'attr']) {
        if (!(reqField in fields)) {
          throw new Error(`items/${m[1]} write missing field '${reqField}': ${JSON.stringify(Object.keys(fields))}`)
        }
      }
      const text = decodeStrictFsValue(fields.text)
      const cipher = decodeStrictFsValue(fields.cipher)
      const attr = decodeStrictFsValue(fields.attr)
      if (text !== null && typeof text !== 'string') throw new Error(`unexpected text type: ${typeof text}`)
      if (cipher !== null && typeof cipher !== 'string') throw new Error(`unexpected cipher type: ${typeof cipher}`)
      if (attr !== null && typeof attr !== 'object') throw new Error(`unexpected attr type: ${typeof attr}`)
      out.push({ tMs: Date.now() - t0, docId: m[1], text, cipher, attr, wasHeld })
    }
  }
  return out
}

async function cleanupSaveOrder() {
  const db = firestore()
  for (const col of ['items', 'history', 'instances']) {
    const snap = await db.collection(col).where('user', '==', SO_USER.uid).get()
    for (const d of snap.docs) await d.ref.delete()
  }
  await db.collection('users').doc(SO_USER.uid).delete().catch(() => {})
}

async function assertSaveOrderCleaned() {
  const db = firestore()
  for (const col of ['items', 'history', 'instances']) {
    const snap = await db.collection(col).where('user', '==', SO_USER.uid).get()
    expect(snap.size, `server cleanup left 0 ${col} docs for ${SO_USER.uid}`).toBe(0)
  }
}

test('sharing key removal: first write excludes departed keys across close, Cmd+S+Escape, write, rekey, partial removal, held queue/dependency, last-image cleanup, and sole-tab fixed-owner editing', async ({
  browser,
}) => {
  await cleanupSaveOrder()
  const ctx = await browser.newContext()
  const page = await ctx.newPage()
  const pageErrors: string[] = []
  const consoleErrors: string[] = []
  page.on('pageerror', e => pageErrors.push(e.message))
  page.on('console', m => {
    if (m.type() === 'error') consoleErrors.push(m.text())
  })

  expect(await interceptMindItems(page), 'mind.items local checkout required').toBe(true)
  const deletedStoragePaths: string[] = []
  await page.route('**/v0/b/*/o/**', async (route: Route) => {
    const req = route.request()
    const u = new URL(req.url())
    const decodedPath = decodeURIComponent(u.pathname.split('/o/')[1] ?? '')
    if (req.method() === 'DELETE') {
      deletedStoragePaths.push(decodedPath)
      await route.fulfill({ status: 204, body: '' })
      return
    }
    await route.fulfill({
      status: 404,
      contentType: 'application/json',
      body: JSON.stringify({ error: { code: 404, message: 'Not Found' } }),
    })
  })
  await page.addInitScript(() => {
    if (window === window.top && location.protocol.startsWith('http')) {
      localStorage.setItem('mindpage_github_token', 'e2e-local')
    }
  })

  // Strict outgoing Write/channel recorder with optional per-write hold gate
  let recT0 = Date.now()
  let recorded: StrictItemWrite[] = []
  let holdMatch: ((ws: StrictItemWrite[]) => boolean) | null = null
  let holdGate = Promise.resolve()
  let releaseHoldFn: (() => void) | null = null
  let holdMatchedResolve: (() => void) | null = null
  let holdMatchedPromise = Promise.resolve()
  let holdTimer: ReturnType<typeof setTimeout> | null = null
  let holdExpired = false

  const resetTrace = () => {
    recT0 = Date.now()
    recorded = []
  }
  const armHold = (matcher: (ws: StrictItemWrite[]) => boolean) => {
    if (holdTimer) clearTimeout(holdTimer)
    holdExpired = false
    holdMatch = matcher
    holdGate = new Promise<void>(r => (releaseHoldFn = r))
    holdMatchedPromise = new Promise<void>(r => (holdMatchedResolve = r))
    holdTimer = setTimeout(() => {
      holdExpired = true
      releaseHold()
    }, 20_000)
  }
  const releaseHold = () => {
    if (holdTimer) clearTimeout(holdTimer)
    holdTimer = null
    holdMatch = null
    const fn = releaseHoldFn
    releaseHoldFn = null
    fn?.()
  }

  await page.route(/Firestore\/Write\/channel/, async (route: Route) => {
    if (route.request().method() !== 'POST') {
      await route.continue()
      return
    }
    const ws = parseStrictItemWrites(route.request().postData() ?? '', recT0, false)
    if (holdMatch && holdMatch(ws)) {
      for (const w of ws) w.wasHeld = true
      recorded.push(...ws)
      holdMatch = null
      holdMatchedResolve?.()
      holdMatchedResolve = null
      await holdGate
      await route.continue().catch(() => {})
      return
    }
    recorded.push(...ws)
    await route.continue().catch(() => {})
  })

  const writesFor = (id: string) => recorded.filter(w => w.docId === id)

  const readDoc = async (id: string) => {
    const snap = await firestore().collection('items').doc(id).get()
    expect(snap.exists, `items/${id} exists`).toBe(true)
    const raw = snap.data()!
    return { raw, inspected: await inspectDoc(raw, SO_SECRET) }
  }

  const readInternal = (id: string) =>
    page.evaluate(targetId => {
      const raw = (window as any).__items.find((i: any) => i.savedId === targetId || i.id === targetId)
      if (!raw) return null
      return {
        id: String(raw.id),
        savedId: raw.savedId ? String(raw.savedId) : null,
        editing: !!raw.editing,
        text: String(raw.text ?? ''),
        savedText: String(raw.savedText ?? ''),
        shared: raw.shared ? JSON.parse(JSON.stringify(raw.shared)) : null,
        attrShared: raw.attr?.shared ? JSON.parse(JSON.stringify(raw.attr.shared)) : null,
        savedAttrShared: raw.savedAttr?.shared ? JSON.parse(JSON.stringify(raw.savedAttr.shared)) : null,
        saving: !!raw.saving,
        saveTask: !!raw.saveTask,
        hasSharedTask: !!(raw.tasks && raw.tasks['_update_attr_async.shared']),
        unackedCount: (raw.unackedWrites ?? []).length,
      }
    }, id)

  const waitIdle = async (id: string) => {
    await expect
      .poll(
        async () => {
          const s = await readInternal(id)
          return !!s && !s.saving && !s.saveTask && !s.hasSharedTask && s.unackedCount === 0
        },
        { message: `item ${id} idle`, timeout: 30_000 }
      )
      .toBe(true)
  }

  const waitShared = async (id: string, keys: string[], indices?: Record<string, number>) => {
    await expect
      .poll(
        async () => {
          const s = await readInternal(id)
          const { raw } = await readDoc(id)
          if (!s || s.saving || s.saveTask || s.hasSharedTask || s.unackedCount > 0) return false
          const gotKeys = [...(raw.attr?.shared?.keys ?? [])].sort()
          if (JSON.stringify(gotKeys) !== JSON.stringify([...keys].sort())) return false
          if (indices !== undefined && JSON.stringify(raw.attr?.shared?.indices ?? {}) !== JSON.stringify(indices)) return false
          return raw.cipher === null
        },
        { message: `item ${id} shared (${keys.join(',')})`, timeout: 30_000 }
      )
      .toBe(true)
  }

  const waitEncrypted = async (id: string) => {
    await expect
      .poll(
        async () => {
          const s = await readInternal(id)
          const { raw } = await readDoc(id)
          return (
            !!s &&
            !s.saving &&
            !s.saveTask &&
            !s.hasSharedTask &&
            s.unackedCount === 0 &&
            s.shared === null &&
            s.attrShared === null &&
            s.savedAttrShared === null &&
            raw.text === null &&
            raw.attr === null &&
            typeof raw.cipher === 'string' &&
            raw.cipher.length > 0
          )
        },
        { message: `item ${id} encrypted`, timeout: 30_000 }
      )
      .toBe(true)
  }

  const createItem = async (label: string, text: string): Promise<string> => {
    await page.evaluate(t => void window._create(t), text)
    await expect.poll(() => savedId(page, label), { timeout: 30_000 }).toBeTruthy()
    const id = (await savedId(page, label))!
    await waitIdle(id)
    return id
  }

  const openEditorFill = async (label: string, newText: string) => {
    const localId = await page.evaluate(l => {
      const it = window._item(l, true)!
      ;(it as any).select()
      return it.id
    }, label)
    await page.locator(`#item-${localId}`).click({ timeout: 10_000 })
    await expect
      .poll(() => page.evaluate(i => !!(window as any).__items.find((x: any) => x.id === i)?.editing, localId), {
        timeout: 10_000,
      })
      .toBe(true)
    const ta = page.locator(`#super-container-${localId} textarea`).first()
    await expect(ta).toBeVisible({ timeout: 10_000 })
    await ta.fill(newText)
    return localId
  }

  const assertPrivateWrite = (w: StrictItemWrite, label: string) => {
    expect(w.text, `${label}: text is explicitly null`).toBeNull()
    expect(w.attr, `${label}: attr is explicitly null`).toBeNull()
    expect(typeof w.cipher === 'string' && w.cipher.length > 0, `${label}: cipher is non-empty`).toBe(true)
  }

  const assertDecryptedOwnerText = async (id: string, expectedText: string) => {
    const { raw, inspected } = await readDoc(id)
    expect(raw.text).toBeNull()
    expect(raw.attr).toBeNull()
    const plain = JSON.parse(inspected.plainSerialized)
    expect(plain.text, `owner decrypts final text for ${id}`).toBe(expectedText)
    expect(plain.attr?.shared ?? null, `decrypted attr.shared is null for ${id}`).toBeNull()
  }

  try {
    // Sign in fresh dedicated account (with v0 secret storage to match inspectDoc decryption helper)
    await page.goto('/')
    await page.evaluate(() => localStorage.setItem('mindpage_kdf', 'off'))
    await loadUser(page, SO_USER)
    await enterPhrase(page, /Choose a .*secret phrase/, SO_PHRASE, 'Continue')
    await enterPhrase(page, /Confirm your new secret phrase/, SO_PHRASE, 'Confirm')
    await waitForApp(page)
    await expect.poll(() => page.evaluate(() => !!window._server_confirmed), { timeout: 30_000 }).toBe(true)

    // -------------------------------------------------------------------------
    // Step 1: Before #sharer — manual tagless share persists, #share tag does
    // not publish, and skip_save discard vs later save respects save intent
    // -------------------------------------------------------------------------
    await test.step('before #sharer: manual share, non-publishing, and skip_save discard vs later save', async () => {
      expect(await page.evaluate(() => window._exists('#sharer'))).toBe(false)

      const manId = await createItem('#so_man', '#so_man\ninitial manual')
      await page.evaluate(() => window._item('#so_man', true)!.share('k_man', 0))
      await waitShared(manId, ['k_man'], { k_man: 0 })
      resetTrace()
      await page.evaluate(() => window._item('#so_man', true)!.write('#so_man\nedited manual', ''))
      await waitShared(manId, ['k_man'], { k_man: 0 })
      const manWs = writesFor(manId)
      expect(manWs.length, 'manual edit produced at least one write').toBeGreaterThanOrEqual(1)
      expect(manWs[0].attr?.shared).toEqual({ keys: ['k_man'], indices: { k_man: 0 } })
      expect(manWs[0].text).toBe('#so_man\nedited manual')

      const noopId = await createItem('#so_noop', '#so_noop\ninitial private')
      resetTrace()
      await page.evaluate(() => window._item('#so_noop', true)!.write('#so_noop #share/k_noop/0\nstay private', ''))
      await waitEncrypted(noopId)
      const noopWs = writesFor(noopId)
      expect(noopWs.length, 'non-publishing write recorded').toBeGreaterThanOrEqual(1)
      assertPrivateWrite(noopWs[0], 'adding #share tag without #sharer stays encrypted')
      await assertDecryptedOwnerText(noopId, '#so_noop #share/k_noop/0\nstay private')

      // Save-intent gating: skip_save write removing #share/k_skip/0 -> Escape Discard keeps share,
      // then skip_save write -> explicit save() encrypts on Write 1
      const skipId = await createItem('#so_skip', '#so_skip #share/k_skip/0\ninitial skip')
      await page.evaluate(() => window._item('#so_skip', true)!.share('k_skip', 0))
      await waitShared(skipId, ['k_skip'], { k_skip: 0 })
      const skipLocalId = await page.evaluate(() => {
        const it = window._item('#so_skip', true)!
        ;(it as any).select()
        return it.id
      })
      await page.locator(`#item-${skipLocalId}`).click({ timeout: 10_000 })
      await expect.poll(async () => (await readInternal(skipId))?.editing, { timeout: 10_000 }).toBe(true)
      resetTrace()
      const stateAfterSkip = await page.evaluate(() => {
        ;(window._item('#so_skip', true) as any).write('#so_skip\nSKIP_SAVE_DRAFT', '', { skip_save: true })
        const raw = (window as any).__items.find((i: any) => i.label === '#so_skip')
        return {
          shared: raw.shared ? JSON.parse(JSON.stringify(raw.shared)) : null,
          attrShared: raw.attr?.shared ? JSON.parse(JSON.stringify(raw.attr.shared)) : null,
        }
      })
      expect(stateAfterSkip.shared, 'skip_save does not eagerly prune live shared').toEqual({
        keys: ['k_skip'],
        indices: { k_skip: 0 },
      })
      expect(stateAfterSkip.attrShared, 'skip_save does not eagerly prune attr.shared').toEqual({
        keys: ['k_skip'],
        indices: { k_skip: 0 },
      })
      await page.keyboard.press('Escape')
      const discardBtn = page.locator('.background.visible .modal .button.confirm', { hasText: /^Discard$/ })
      await expect(discardBtn).toBeVisible({ timeout: 5_000 })
      await discardBtn.click()
      await expect.poll(async () => (await readInternal(skipId))?.editing, { timeout: 10_000 }).toBe(false)
      await waitShared(skipId, ['k_skip'], { k_skip: 0 })
      for (const w of writesFor(skipId)) {
        expect(w.attr?.shared, 'discard after skip_save never strips k_skip').toEqual({
          keys: ['k_skip'],
          indices: { k_skip: 0 },
        })
      }

      // Now skip_save write followed by explicit save(): Write 1 must encrypt and prune live shared on the queued save
      resetTrace()
      await page.evaluate(() => {
        const it = window._item('#so_skip', true) as any
        it.write('#so_skip\nLATER_SAVED_PRIVATE', '', { skip_save: true })
        it.save()
      })
      await expect
        .poll(() => writesFor(skipId).length, { message: 'later save issued Write 1', timeout: 10_000 })
        .toBeGreaterThanOrEqual(1)
      assertPrivateWrite(writesFor(skipId)[0], 'later save after skip_save encrypts Write 1')
      expect((await readInternal(skipId))?.shared, 'live grant absent when checked after observing Write 1').toBeNull()
      await waitEncrypted(skipId)
      for (const w of writesFor(skipId)) {
        assertPrivateWrite(w, 'every later save write after skip_save is encrypted')
      }
      await assertDecryptedOwnerText(skipId, '#so_skip\nLATER_SAVED_PRIVATE')

      // Without #sharer: pending live share('k_lkeep') + tag removal of k_ldrop must prune live
      // item.shared independently so _update_attr_async.shared never restores k_ldrop on Write 2
      const liveId = await createItem('#so_live', '#so_live #share/k_ldrop/0\ninitial live')
      await page.evaluate(() => window._item('#so_live', true)!.share('k_ldrop', 0))
      await waitShared(liveId, ['k_ldrop'], { k_ldrop: 0 })
      resetTrace()
      await page.evaluate(() => {
        const it = window._item('#so_live', true)!
        it.share('k_lkeep', 0)
        it.write('#so_live\nLIVE_PRUNED_NO_SHARER', '')
      })
      await expect
        .poll(
          async () => {
            const s = await readInternal(liveId)
            return !!s && !s.saving && !s.saveTask && !s.hasSharedTask && s.unackedCount === 0 && writesFor(liveId).length >= 2
          },
          { message: 'pre-sharer live-prune writes settled', timeout: 20_000 }
        )
        .toBe(true)
      const liveWs = writesFor(liveId)
      expect(liveWs.length, 'pre-sharer live-prune writes recorded').toBeGreaterThanOrEqual(2)
      assertPrivateWrite(liveWs[0], 'pre-sharer Write 1 excludes k_ldrop without copying pending k_lkeep')
      for (const w of liveWs) {
        expect(w.attr?.shared?.keys ?? [], 'pending attr task never restores removed k_ldrop').not.toContain('k_ldrop')
      }
      const { raw: liveDoc } = await readDoc(liveId)
      expect(liveDoc.attr?.shared).toEqual({ keys: ['k_lkeep'], indices: { k_lkeep: 0 } })
    })

    // -------------------------------------------------------------------------
    // Step 2: Install real #sharer from local external/mind.items and reload
    // -------------------------------------------------------------------------
    await test.step('install real #sharer and reload', async () => {
      expect(await install(page, 'sharer.md')).toBeNull()
      await expect
        .poll(
          () =>
            page.evaluate(() => {
              const arr = (window as any).__items as any[]
              return arr.some(i => i.label === '#sharer') && arr.every(i => !i.saving && !i.saveTask && !(i.unackedWrites?.length))
            }),
          { timeout: 30_000 }
        )
        .toBe(true)
      await page.reload()
      await waitForApp(page)
      await expect.poll(() => page.evaluate(() => !!window._server_confirmed && window._exists('#sharer')), { timeout: 30_000 }).toBe(true)
    })

    // -------------------------------------------------------------------------
    // Step 3: Editor close + last-image cleanup (and zero unrelated deletions)
    // -------------------------------------------------------------------------
    await test.step('editor close + last-image cleanup', async () => {
      const closeId = await createItem('#so_close', '#so_close #share/k_close/0\ninitial close')
      await waitShared(closeId, ['k_close'], { k_close: 0 })
      const unrelId = await createItem('#so_unrel', '#so_unrel\ninitial unrelated')
      await waitEncrypted(unrelId)

      const imgPath = 'public/images/so_last.png'
      await page.evaluate(
        p => {
          window._item('#so_close', true)!.global_store = { _sharer: { images: { [p]: Date.now() } } }
        },
        imgPath
      )
      await expect
        .poll(
          () =>
            page.evaluate(
              p => !!(window._item('#so_close', true) as any)?._global_store?._sharer?.images?.[p],
              imgPath
            ),
          { message: 'tracked image present through wrapper before unshare', timeout: 10_000 }
        )
        .toBe(true)
      deletedStoragePaths.length = 0
      resetTrace()

      await openEditorFill('#so_close', '#so_close\nPRIVATE_CLOSE_SECRET')
      await page.keyboard.press('ControlOrMeta+Enter')
      await expect
        .poll(() => writesFor(closeId).length, { message: 'editor close issued Write 1', timeout: 10_000 })
        .toBeGreaterThanOrEqual(1)
      assertPrivateWrite(writesFor(closeId)[0], 'editor close Write 1 is encrypted')
      expect((await readInternal(closeId))?.shared, 'editor close prunes live shared immediately').toBeNull()
      await waitEncrypted(closeId)

      const ws = writesFor(closeId)
      expect(ws.length, 'editor close recorded target write').toBeGreaterThanOrEqual(1)
      for (const w of ws) assertPrivateWrite(w, 'every editor close write is encrypted')
      await assertDecryptedOwnerText(closeId, '#so_close\nPRIVATE_CLOSE_SECRET')
      await expect
        .poll(() => deletedStoragePaths.includes(`${SO_USER.uid}/uploads/${imgPath}`), {
          message: 'sharer deleted last tracked public image',
          timeout: 15_000,
        })
        .toBe(true)
      await expect
        .poll(
          () =>
            page.evaluate(
              p => !((window._item('#so_close', true) as any)?._global_store?._sharer?.images?.[p]),
              imgPath
            ),
          { message: 'tracked image cleared from _global_store after unshare', timeout: 10_000 }
        )
        .toBe(true)

      // Unrelated edit on an already-unshared item triggers zero Storage deletions
      const delCountBefore = deletedStoragePaths.length
      await page.evaluate(() => window._item('#so_unrel', true)!.write('#so_unrel\nedited unrelated', ''))
      await waitEncrypted(unrelId)
      expect(deletedStoragePaths.length, 'unrelated edit triggers zero image deletes').toBe(delCountBefore)
    })

    // -------------------------------------------------------------------------
    // Step 4: Cmd+S open editor with one primed visitor + continued editing + Escape
    // -------------------------------------------------------------------------
    await test.step('Cmd+S open editor with primed visitor, continued editing, and Escape discard', async () => {
      const openId = await createItem('#so_open', '#so_open #share/k_open/0\ninitial open')
      await waitShared(openId, ['k_open'], { k_open: 0 })

      const vCtx = await browser.newContext()
      const vPage = await vCtx.newPage()
      try {
        await vPage.goto(`/?shared=${SO_USER.uid}/k_open`)
        await waitForApp(vPage)
        await expect
          .poll(
            () => vPage.evaluate(id => !!(window as any).__items.find((x: any) => x.savedId === id || x.id === id), openId),
            { timeout: 15_000 }
          )
          .toBe(true)
        await vPage.evaluate(
          ([uid, tid]) => {
            const w = window as any
            w.__vSnaps = []
            w.__vDom = []
            const fs = w.firebase.firestore
            const db = fs.getFirestore(w.firebase)
            const q = fs.query(
              fs.collection(db, 'items'),
              fs.where('user', '==', uid),
              fs.where('attr.shared.keys', 'array-contains', 'k_open')
            )
            w.__vUnsub = fs.onSnapshot(q, (snap: any) => {
              for (const ch of snap.docChanges()) {
                if (ch.doc.id !== tid) continue
                const d = ch.doc.data()
                w.__vSnaps.push({ type: ch.type, text: typeof d.text === 'string' ? d.text : null })
              }
            })
            const mo = new MutationObserver(() => {
              const el = document.getElementById('item-' + tid)
              w.__vDom.push(el ? el.innerText : null)
            })
            mo.observe(document.body, { childList: true, subtree: true, characterData: true })
            w.__vMo = mo
          },
          [SO_USER.uid, openId] as const
        )

        resetTrace()
        const openLocalId = await openEditorFill('#so_open', '#so_open\nPRIVATE_OPEN_SECRET')
        await page.keyboard.press('ControlOrMeta+s')
        await waitEncrypted(openId)

        const openState = await readInternal(openId)
        expect(openState?.editing, 'editor stays open after Cmd+S').toBe(true)
        const openWs = writesFor(openId)
        expect(openWs.length, 'Cmd+S recorded target write').toBeGreaterThanOrEqual(1)
        for (const w of openWs) assertPrivateWrite(w, 'Cmd+S open-editor write is encrypted')

        // Primed visitor receives removed WITHOUT ever seeing PRIVATE_OPEN_SECRET
        await expect
          .poll(
            () => vPage.evaluate(() => ((window as any).__vSnaps as any[]).some(s => s.type === 'removed')),
            { message: 'primed visitor received removal while editor still open', timeout: 15_000 }
          )
          .toBe(true)
        const vLog = await vPage.evaluate(() => ({
          snaps: (window as any).__vSnaps as Array<{ type: string; text: string | null }>,
          dom: (window as any).__vDom as Array<string | null>,
        }))
        expect(vLog.snaps.some(s => String(s.text ?? '').includes('PRIVATE_OPEN_SECRET')), 'visitor snaps never saw secret').toBe(false)
        expect(vLog.dom.some(t => String(t ?? '').includes('PRIVATE_OPEN_SECRET')), 'visitor DOM never saw secret').toBe(false)

        // Continue typing in open editor then Escape -> Discard
        const ta = page.locator(`#super-container-${openLocalId} textarea`).first()
        await ta.fill('#so_open\nPRIVATE_OPEN_SECRET\nDISCARDED_TAIL')
        await page.keyboard.press('Escape')
        const discardBtn = page.locator('.background.visible .modal .button.confirm', { hasText: /^Discard$/ })
        await expect(discardBtn).toBeVisible({ timeout: 5_000 })
        await discardBtn.click()
        await expect.poll(async () => (await readInternal(openId))?.editing, { timeout: 10_000 }).toBe(false)
        await waitEncrypted(openId)
        for (const w of writesFor(openId)) assertPrivateWrite(w, 'all open-editor + Escape writes remain encrypted')
        await assertDecryptedOwnerText(openId, '#so_open\nPRIVATE_OPEN_SECRET')
      } finally {
        await vPage
          .evaluate(() => {
            try { ;(window as any).__vUnsub?.() } catch {}
            try { ;(window as any).__vMo?.disconnect() } catch {}
          })
          .catch(() => {})
        await vCtx.close()
      }
    })

    // -------------------------------------------------------------------------
    // Step 5: Programmatic whole-text write
    // -------------------------------------------------------------------------
    await test.step('programmatic whole-text write', async () => {
      const wId = await createItem('#so_write', '#so_write #share/k_write/0\ninitial write')
      await waitShared(wId, ['k_write'], { k_write: 0 })
      resetTrace()
      await page.evaluate(() => window._item('#so_write', true)!.write('#so_write\nPRIVATE_WRITE_SECRET', ''))
      await waitEncrypted(wId)
      const ws = writesFor(wId)
      expect(ws.length, 'programmatic write recorded target write').toBeGreaterThanOrEqual(1)
      for (const w of ws) assertPrivateWrite(w, 'programmatic write is encrypted')
      await assertDecryptedOwnerText(wId, '#so_write\nPRIVATE_WRITE_SECRET')
    })

    // -------------------------------------------------------------------------
    // Step 6: Rekey (k_old -> k_new)
    // -------------------------------------------------------------------------
    await test.step('rekey excludes k_old on Write 1 and settles on k_new', async () => {
      const rId = await createItem('#so_rekey', '#so_rekey #share/k_old/0\ninitial rekey')
      await waitShared(rId, ['k_old'], { k_old: 0 })
      resetTrace()
      await openEditorFill('#so_rekey', '#so_rekey #share/k_new/0\nREKEY_NEW_SECRET')
      await page.keyboard.press('ControlOrMeta+Enter')
      await waitShared(rId, ['k_new'], { k_new: 0 })
      const ws = writesFor(rId)
      expect(ws.length, 'rekey recorded writes').toBeGreaterThanOrEqual(2)
      assertPrivateWrite(ws[0], 'rekey Write 1 excludes k_old and encrypts')
      for (const w of ws) {
        expect(w.attr?.shared?.keys ?? [], 'no rekey write exposes k_old').not.toContain('k_old')
      }
      const { raw } = await readDoc(rId)
      expect(raw.text).toBe('#so_rekey #share/k_new/0\nREKEY_NEW_SECRET')
    })

    // -------------------------------------------------------------------------
    // Step 7: Partial removal (k_keep + k_drop -> k_keep)
    // -------------------------------------------------------------------------
    await test.step('partial removal excludes k_drop on Write 1 while keeping k_keep', async () => {
      const pId = await createItem('#so_part', '#so_part #share/k_keep/0 #share/k_drop/0\ninitial partial')
      await waitShared(pId, ['k_keep', 'k_drop'], { k_keep: 0, k_drop: 0 })
      resetTrace()
      await openEditorFill('#so_part', '#so_part #share/k_keep/0\nPARTIAL_NEW_TEXT')
      await page.keyboard.press('ControlOrMeta+Enter')
      await waitShared(pId, ['k_keep'], { k_keep: 0 })
      const ws = writesFor(pId)
      expect(ws.length, 'partial removal recorded target write').toBeGreaterThanOrEqual(1)
      expect(ws[0].text).toBe('#so_part #share/k_keep/0\nPARTIAL_NEW_TEXT')
      expect(ws[0].cipher).toBeNull()
      expect(ws[0].attr?.shared).toEqual({ keys: ['k_keep'], indices: { k_keep: 0 } })
      for (const w of ws) expect(w.attr?.shared?.keys ?? [], 'no write leaks k_drop').not.toContain('k_drop')
    })

    // -------------------------------------------------------------------------
    // Step 8: Held predecessor — intermediate grant removal (v0 -> v1(#share/k_mid/0) -> v2(private))
    // -------------------------------------------------------------------------
    await test.step('held predecessor: intermediate grant removal never publishes v2 under k_mid', async () => {
      const mId = await createItem('#so_mid', '#so_mid\nv0')
      await waitEncrypted(mId)
      resetTrace()
      armHold(ws => ws.some(w => w.docId === mId))
      await page.evaluate(() => window._item('#so_mid', true)!.write('#so_mid\nv0_held', ''))
      await holdMatchedPromise

      await page.evaluate(() => window._item('#so_mid', true)!.write('#so_mid #share/k_mid/0\nv1_shared', ''))
      await expect
        .poll(
          async () => {
            const s = await readInternal(mId)
            return !!s && !s.hasSharedTask && s.shared?.keys?.includes('k_mid') && s.attrShared?.keys?.includes('k_mid')
          },
          { message: 'sharer granted k_mid while Write 0 still held', timeout: 15_000 }
        )
        .toBe(true)

      await page.evaluate(() => window._item('#so_mid', true)!.write('#so_mid\nPRIVATE_MID_SECRET', ''))
      expect(holdExpired, 'Step 8 predecessor hold did not expire').toBe(false)
      releaseHold()
      await waitEncrypted(mId)
      const ws = writesFor(mId)
      expect(ws.length, 'held intermediate transition recorded writes').toBeGreaterThanOrEqual(2)
      for (const w of ws) {
        if (w.wasHeld) continue
        assertPrivateWrite(w, 'every post-hold write carrying PRIVATE_MID_SECRET is encrypted')
      }
      await assertDecryptedOwnerText(mId, '#so_mid\nPRIVATE_MID_SECRET')
    })

    // -------------------------------------------------------------------------
    // Step 9: Held predecessor — already-restored same-key dependency survives (Witness 1)
    // -------------------------------------------------------------------------
    await test.step('held predecessor: already-restored same-key dependency survives single consumption', async () => {
      const cId = await createItem('#so_dep_c', '#so_dep_c #share/k_dep/1\ninitial dep child')
      const pId = await createItem('#so_dep_p', '#so_dep_p #share/k_dep/0 #so_dep_c')
      await waitShared(cId, ['k_dep'], { k_dep: 1 })
      await waitShared(pId, ['k_dep'], { k_dep: 0 })

      resetTrace()
      armHold(ws => ws.some(w => w.docId === cId))
      await page.evaluate(() => window._item('#so_dep_c', true)!.write('#so_dep_c #share/k_dep/1\nHELD_DEP_1', ''))
      await holdMatchedPromise

      const syncState = await page.evaluate(() => {
        window._item('#so_dep_c', true)!.write('#so_dep_c\nDEP_UNTAGGED_BODY', '')
        const raw = (window as any).__items.find((i: any) => i.label === '#so_dep_c')
        return {
          shared: raw.shared ? JSON.parse(JSON.stringify(raw.shared)) : null,
          attrShared: raw.attr?.shared ? JSON.parse(JSON.stringify(raw.attr.shared)) : null,
        }
      })
      expect(syncState.shared, 'departed key pruned synchronously from live shared').toBeNull()
      expect(syncState.attrShared, 'departed key pruned synchronously from attr.shared').toBeNull()

      await expect
        .poll(
          async () => {
            const s = await readInternal(cId)
            return (
              !!s &&
              !s.hasSharedTask &&
              JSON.stringify(s.shared) === JSON.stringify({ keys: ['k_dep'] }) &&
              JSON.stringify(s.attrShared) === JSON.stringify({ keys: ['k_dep'] })
            )
          },
          { message: 'sharer restored hidden dependency k_dep while predecessor still held', timeout: 15_000 }
        )
        .toBe(true)

      expect(holdExpired, 'Step 9 predecessor hold did not expire').toBe(false)
      releaseHold()
      await expect
        .poll(
          async () => {
            const s = await readInternal(cId)
            return !!s && !s.saving && !s.saveTask && !s.hasSharedTask && s.unackedCount === 0 && writesFor(cId).length >= 2
          },
          { message: 'held dependency writes settled', timeout: 20_000 }
        )
        .toBe(true)
      const ws = writesFor(cId)
      const unheld = ws.filter(w => !w.wasHeld)
      expect(unheld.length, 'held dependency recorded unheld child write').toBeGreaterThanOrEqual(1)
      expect(unheld[0].text, 'first unheld child payload carries new untagged text').toBe('#so_dep_c\nDEP_UNTAGGED_BODY')
      expect(unheld[0].cipher, 'first unheld child payload stays public for restored hidden dependency').toBeNull()
      expect(unheld[0].attr?.shared, 'first unheld child payload carries restored hidden dependency without visible index').toEqual({
        keys: ['k_dep'],
      })
      for (const w of unheld) {
        expect(w.attr?.shared?.indices?.k_dep, 'post-hold write never carries obsolete visible index').toBeUndefined()
      }
      const { raw } = await readDoc(cId)
      expect(raw.text).toBe('#so_dep_c\nDEP_UNTAGGED_BODY')
      expect(raw.attr?.shared, 'restored hidden dependency survives settlement').toEqual({ keys: ['k_dep'] })
    })

    // -------------------------------------------------------------------------
    // Step 10: Divergent maps — pending live key pruned independently without restoring removed key
    // -------------------------------------------------------------------------
    await test.step('divergent maps: independent live pruning prevents pending attribute task from restoring removed key', async () => {
      const dId = await createItem('#so_div', '#so_div #share/k_div/0\ninitial div')
      await waitShared(dId, ['k_div'], { k_div: 0 })
      resetTrace()
      const syncDiv = await page.evaluate(() => {
        const it = window._item('#so_div', true)!
        // Diverge live shared from attr.shared by adding k_prog (dispatches _update_attr_async.shared)
        it.share('k_prog', 0)
        // Immediately remove #share/k_div/0 in the same turn
        it.write('#so_div\nDIV_BODY_PRIVATE_FROM_K_DIV', '')
        const raw = (window as any).__items.find((i: any) => i.label === '#so_div')
        return {
          shared: raw.shared ? JSON.parse(JSON.stringify(raw.shared)) : null,
          attrShared: raw.attr?.shared ? JSON.parse(JSON.stringify(raw.attr.shared)) : null,
        }
      })
      expect(syncDiv.attrShared, 'staged attr.shared drops k_div without copying pending k_prog').toBeNull()
      expect(syncDiv.shared, 'live shared drops k_div while keeping pending k_prog').toEqual({
        keys: ['k_prog'],
        indices: { k_prog: 0 },
      })
      await waitIdle(dId)
      const ws = writesFor(dId)
      expect(ws.length, 'divergent transition recorded writes').toBeGreaterThanOrEqual(1)
      assertPrivateWrite(ws[0], 'Write 1 encrypts without leaking k_div or copying k_prog prematurely')
      for (const w of ws) {
        expect(w.attr?.shared?.keys ?? [], 'pending attribute task never restores removed k_div').not.toContain('k_div')
      }
      await assertDecryptedOwnerText(dId, '#so_div\nDIV_BODY_PRIVATE_FROM_K_DIV')
    })

    // -------------------------------------------------------------------------
    // Step 11: Sole-tab fixed owner page (Witness 2)
    // -------------------------------------------------------------------------
    await test.step('sole-tab fixed owner page: Cmd+S, continued typing, safe close, clean removal, zero pageerrors', async () => {
      const fId = await createItem('#so_fixed', '#so_fixed #share/k_fixed/0\ninitial fixed')
      await waitShared(fId, ['k_fixed'], { k_fixed: 0 })

      resetTrace()
      await page.goto('/?shared=k_fixed')
      await waitForApp(page)
      const welcomeBtn = page.locator('.background.visible .modal .button.confirm')
      if (await welcomeBtn.isVisible().catch(() => false)) {
        await welcomeBtn.click()
        await expect(page.locator('.background.visible')).toBeHidden({ timeout: 5_000 })
      }

      const fLocalId = await page.evaluate(() => window._item('#so_fixed', true)!.id)
      await page.locator(`#item-${fLocalId}`).click({ timeout: 10_000 })
      await expect.poll(async () => (await readInternal(fId))?.editing, { timeout: 10_000 }).toBe(true)
      const ta = page.locator(`#super-container-${fLocalId} textarea`).first()
      await ta.fill('#so_fixed\nFIXED_PRIVATE_1')
      await page.keyboard.press('ControlOrMeta+s')
      await waitEncrypted(fId)

      const fixedWs1 = writesFor(fId)
      expect(fixedWs1.length, 'fixed page Cmd+S recorded write').toBeGreaterThanOrEqual(1)
      assertPrivateWrite(fixedWs1[0], 'fixed page Cmd+S Write 1 is encrypted')

      // Active draft preserved even though item left shared_key membership!
      const stillOpen = await readInternal(fId)
      expect(stillOpen?.editing, 'active draft stays open after Cmd+S membership change').toBe(true)
      await expect(ta).toBeVisible({ timeout: 5_000 })
      expect(await ta.inputValue()).toBe('#so_fixed\nFIXED_PRIVATE_1')

      // Continue typing after Cmd+S, then close safely
      await ta.fill('#so_fixed\nFIXED_PRIVATE_1\nFIXED_TYPED_AFTER_CMDS')
      await page.keyboard.press('ControlOrMeta+Enter')
      await expect
        .poll(
          () =>
            page.evaluate(() => ({
              count: (window as any).__items.length,
              hideIndex: window.__hideIndex,
              domItems: document.querySelectorAll('.item').length,
              headerTitle: document.querySelector('.status .title')?.textContent?.trim() ?? null,
              headerLeft: document.querySelector('.status .left')?.textContent?.trim() ?? null,
            })),
          { message: 'fixed owner page settles with no stale item or header', timeout: 30_000 }
        )
        .toEqual({ count: 0, hideIndex: 0, domItems: 0, headerTitle: null, headerLeft: null })

      await assertDecryptedOwnerText(fId, '#so_fixed\nFIXED_PRIVATE_1\nFIXED_TYPED_AFTER_CMDS')
      for (const w of writesFor(fId)) assertPrivateWrite(w, 'all fixed-page writes stay encrypted')
      expect(consoleErrors.filter(e => e.includes('local intent held')), 'zero local intent held console errors').toEqual([])
      expect(pageErrors, 'zero pageerrors throughout flow').toEqual([])
    })
  } finally {
    releaseHold()
    await ctx.close()
    await cleanupSaveOrder()
    await assertSaveOrderCleaned()
  }
})


// -----------------------------------------------------------------------------------------------
// Focused two-owner fixed-page remote unshare & query re-entry regression (separately selectable).
// Covers Review 3 Fixes 1 & 2:
//   Phase 1A: untouched close in fixed-page Window B after Window A unshares -> 0 writes, A stays
//             private with exact text and absent grant, B removes stale row.
//   Phase 1B: dirty Cmd+S and dirty close in B after A unshares -> 0 writes, A stays private,
//             B retains dirty draft verbatim with blocked-save conflict banner.
//   Phase 2:  Window A restores sharing under the page key while B still edits -> one ID, one
//             usable editor, preserved draft, zero pageerrors, and subsequent edit/save succeeds.
// -----------------------------------------------------------------------------------------------
async function soSignInOwner(p: Page, returning: boolean) {
  expect(await interceptMindItems(p), 'mind.items local checkout required').toBe(true)
  await p.addInitScript(() => {
    if (window === window.top && location.protocol.startsWith('http')) {
      localStorage.setItem('mindpage_github_token', 'e2e-local')
    }
  })
  await p.goto('/')
  await p.evaluate(() => localStorage.setItem('mindpage_kdf', 'off'))
  await loadUser(p, SO_USER)
  if (!returning) {
    await enterPhrase(p, /Choose a .*secret phrase/, SO_PHRASE, 'Continue')
    await enterPhrase(p, /Confirm your new secret phrase/, SO_PHRASE, 'Confirm')
  } else {
    await enterPhrase(p, /Enter your secret phrase/, SO_PHRASE, 'Continue')
  }
  await waitForApp(p)
  await expect.poll(() => p.evaluate(() => !!window._server_confirmed), { timeout: 30_000 }).toBe(true)
}

async function soInstallSharer(p: Page) {
  expect(await install(p, 'sharer.md')).toBeNull()
  await expect
    .poll(
      () =>
        p.evaluate(() => {
          const arr = (window as any).__items as any[]
          return arr.some(i => i.label === '#sharer') && arr.every(i => !i.saving && !i.saveTask && !(i.unackedWrites?.length))
        }),
      { timeout: 30_000 }
    )
    .toBe(true)
  await p.reload()
  await waitForApp(p)
  await expect.poll(() => p.evaluate(() => !!window._server_confirmed && window._exists('#sharer')), { timeout: 30_000 }).toBe(true)
}

async function soOpenFixed(p: Page, key: string) {
  await p.goto(`/?shared=${key}`)
  await waitForApp(p)
  const welcomeBtn = p.locator('.background.visible .modal .button.confirm')
  if (await welcomeBtn.isVisible().catch(() => false)) {
    await welcomeBtn.click()
    await expect(p.locator('.background.visible')).toBeHidden({ timeout: 5_000 })
  }
  await expect.poll(() => p.evaluate(() => !!window._server_confirmed), { timeout: 30_000 }).toBe(true)
}

async function soReadServer(docId: string, withSecret = false) {
  const snap = await firestore().collection('items').doc(docId).get()
  if (!snap.exists) return { raw: null as any, plainSerialized: '' }
  return await inspectDoc(snap.data()!, withSecret ? SO_SECRET : undefined)
}

async function soWaitServerShared(docId: string, key: string) {
  await expect
    .poll(
      async () => {
        const { raw } = await soReadServer(docId)
        return !!raw && raw.cipher === null && !!raw.attr?.shared?.keys?.includes(key)
      },
      { message: `doc ${docId} shared under ${key}`, timeout: 20_000 }
    )
    .toBe(true)
}

async function soWaitServerPrivate(docId: string, expectedText: string) {
  await expect
    .poll(
      async () => {
        const { raw, plainSerialized } = await soReadServer(docId, true)
        if (!raw || raw.text !== null || raw.attr !== null || !raw.cipher || !plainSerialized) return false
        return JSON.parse(plainSerialized).text === expectedText
      },
      { message: `doc ${docId} private with expected owner text`, timeout: 20_000 }
    )
    .toBe(true)
}

async function boundedWait(promise: Promise<void>, label: string, ms = 15_000): Promise<void> {
  let timer: ReturnType<typeof setTimeout>
  try {
    await Promise.race([
      promise,
      new Promise<never>((_, rej) => {
        timer = setTimeout(() => rej(new Error(`boundedWait timed out after ${ms}ms: ${label}`)), ms)
      }),
    ])
  } finally {
    clearTimeout(timer!)
  }
}

function parseHistoryItemMatch(body: string, itemId: string): boolean {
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

async function expectBlockedSave(p: Page, label: string, msg: string) {
  const outcome = await p.evaluate(async lbl => {
    try {
      await (window._item(lbl, true) as any).save()
      return 'resolved'
    } catch (e: any) {
      return e?.code ?? String(e)
    }
  }, label)
  expect(outcome, msg).toBe('FIXED_REMOVED_BLOCKED')
}

test('fixed-page remote unshare and re-entry: untouched close, dirty save, and query re-entry keep A private and B single-row', async ({
  browser,
}) => {
  await cleanupSaveOrder()
  const ctxA = await browser.newContext()
  const ctxB = await browser.newContext()
  const signInOwner = soSignInOwner
  const openFixed = soOpenFixed
  const readServer = soReadServer
  const waitServerShared = soWaitServerShared
  const waitServerPrivate = soWaitServerPrivate

  try {
    const pageA = await ctxA.newPage()
    await signInOwner(pageA, false)
    await soInstallSharer(pageA)

    await pageA.evaluate(() => {
      window._create('#so_rem_clean #share/k_rem_a/0\ninitial clean')
      window._create('#so_rem_dirty #share/k_rem_b/0\ninitial dirty')
    })
    await expect
      .poll(
        () =>
          pageA.evaluate(() => {
            const arr = (window as any).__items as any[]
            return !!(arr.find(i => i.label === '#so_rem_clean')?.savedId && arr.find(i => i.label === '#so_rem_dirty')?.savedId)
          }),
        { timeout: 20_000 }
      )
      .toBe(true)
    const ids = await pageA.evaluate(() => {
      const arr = (window as any).__items as any[]
      return {
        clean: arr.find(i => i.label === '#so_rem_clean').savedId as string,
        dirty: arr.find(i => i.label === '#so_rem_dirty').savedId as string,
      }
    })
    await waitServerShared(ids.clean, 'k_rem_a')
    await waitServerShared(ids.dirty, 'k_rem_b')

    const pageB = await ctxB.newPage()
    const bPageErrors: string[] = []
    pageB.on('pageerror', e => bPageErrors.push(e.message))
    let bT0 = Date.now()
    const bWrites: StrictItemWrite[] = []
    await pageB.route(/Firestore\/Write\/channel/, async route => {
      if (route.request().method() === 'POST') {
        bWrites.push(...parseStrictItemWrites(route.request().postData() ?? '', bT0, false))
      }
      await route.continue()
    })
    await signInOwner(pageB, true)

    // Phase 1A: untouched close in fixed-page Window B after Window A unshares
    await test.step('phase 1A: untouched close in fixed-page B sends zero writes and keeps A private', async () => {
      await openFixed(pageB, 'k_rem_a')
      const localA = await pageB.evaluate(() => (window as any).__items.find((i: any) => i.label === '#so_rem_clean').id)
      await pageB.locator(`#item-${localA}`).click({ timeout: 10_000 })
      await expect
        .poll(() => pageB.evaluate(id => !!(window as any).__items.find((i: any) => i.id === id)?.editing, localA), { timeout: 10_000 })
        .toBe(true)

      bWrites.length = 0
      bT0 = Date.now()
      await pageA.evaluate(() => window._item('#so_rem_clean', true)!.write('#so_rem_clean\nPRIVATE_A_UNTOUCHED', ''))
      await waitServerPrivate(ids.clean, '#so_rem_clean\nPRIVATE_A_UNTOUCHED')

      await expect
        .poll(() => pageB.evaluate(() => (window as any).__items.length), {
          message: 'B processed query removal batch for untouched editor (only open editor remains)',
          timeout: 20_000,
        })
        .toBe(1)
      await pageB.waitForTimeout(400)

      await pageB.keyboard.press('ControlOrMeta+Enter')
      await pageB.waitForTimeout(1000)
      expect(bWrites.filter(w => w.docId === ids.clean), 'untouched close in B sends zero writes').toEqual([])
      await expect
        .poll(() => pageB.evaluate(() => (window as any).__items.length), {
          message: 'B removed stale row after untouched close',
          timeout: 15_000,
        })
        .toBe(0)
      const { raw, plainSerialized } = await readServer(ids.clean, true)
      expect(raw.text, 'A doc remains encrypted (text null)').toBeNull()
      expect(raw.attr, 'A doc grant remains absent (attr null)').toBeNull()
      expect(JSON.parse(plainSerialized!).text, 'A exact private text survives B untouched close').toBe(
        '#so_rem_clean\nPRIVATE_A_UNTOUCHED'
      )
    })

    // Phase 1B: dirty Cmd+S and dirty close in B after A unshares
    let localB = ''
    await test.step('phase 1B: dirty Cmd+S and dirty close in B block stale writes and preserve draft', async () => {
      await openFixed(pageB, 'k_rem_b')
      localB = await pageB.evaluate(() => (window as any).__items.find((i: any) => i.label === '#so_rem_dirty').id)
      await pageB.locator(`#item-${localB}`).click({ timeout: 10_000 })
      const taB = pageB.locator(`#super-container-${localB} textarea`).first()
      await expect(taB).toBeVisible({ timeout: 10_000 })
      await taB.fill('#so_rem_dirty #share/k_rem_b/0\nDIRTY_DRAFT_B')

      bWrites.length = 0
      bT0 = Date.now()
      await pageA.evaluate(() => window._item('#so_rem_dirty', true)!.write('#so_rem_dirty\nPRIVATE_A_DIRTY', ''))
      await waitServerPrivate(ids.dirty, '#so_rem_dirty\nPRIVATE_A_DIRTY')

      await expect
        .poll(() => pageB.evaluate(() => (window as any).__items.length), {
          message: 'B processed query removal batch for dirty editor (only open editor remains)',
          timeout: 20_000,
        })
        .toBe(1)
      await pageB.waitForTimeout(400)

      // Dirty Cmd+S must not write and must retain draft verbatim
      await pageB.keyboard.press('ControlOrMeta+s')
      await pageB.waitForTimeout(800)
      expect(bWrites.filter(w => w.docId === ids.dirty), 'dirty Cmd+S in B sends zero writes').toEqual([])
      expect(await taB.inputValue(), 'dirty Cmd+S preserves B draft verbatim').toBe('#so_rem_dirty #share/k_rem_b/0\nDIRTY_DRAFT_B')

      // Dirty close (Cmd+Enter) must also not write and must keep editor open with draft verbatim
      await pageB.keyboard.press('ControlOrMeta+Enter')
      await pageB.waitForTimeout(800)
      expect(bWrites.filter(w => w.docId === ids.dirty), 'dirty close in B sends zero writes').toEqual([])
      await expect(taB, 'dirty close keeps editor open for draft recovery').toBeVisible()
      expect(await taB.inputValue(), 'dirty close preserves B draft verbatim').toBe('#so_rem_dirty #share/k_rem_b/0\nDIRTY_DRAFT_B')

      const { raw, plainSerialized } = await readServer(ids.dirty, true)
      expect(raw.text, 'A doc remains encrypted after dirty Cmd+S and dirty close').toBeNull()
      expect(raw.attr, 'A doc grant remains absent after dirty Cmd+S and dirty close').toBeNull()
      expect(JSON.parse(plainSerialized!).text, 'A exact private text survives B dirty saves').toBe('#so_rem_dirty\nPRIVATE_A_DIRTY')
    })

    // Phase 2: Window A restores membership under k_rem_b while B still edits
    await test.step('phase 2: query re-entry while B still edits keeps one row, one usable editor, and preserved draft', async () => {
      await pageA.evaluate(() => window._item('#so_rem_dirty', true)!.write('#so_rem_dirty #share/k_rem_b/0\nRESTORED_BY_A', ''))
      await waitServerShared(ids.dirty, 'k_rem_b')

      await expect
        .poll(
          () =>
            pageB.evaluate(id => {
              const matches = (window as any).__items.filter((i: any) => i.savedId === id || i.id === id)
              return matches.some((m: any) => m.text.includes('RESTORED_BY_A'))
            }, ids.dirty),
          { message: 'B received query re-entry of #so_rem_dirty', timeout: 20_000 }
        )
        .toBe(true)

      const rejoin = await pageB.evaluate(id => {
        const matches = (window as any).__items.filter((i: any) => i.savedId === id || i.id === id)
        const tas = Array.from(document.querySelectorAll('.super-container textarea')).map(el => (el as HTMLTextAreaElement).value)
        return {
          matchCount: matches.length,
          editing: matches[0]?.editing ?? false,
          remoteConflict: !!matches[0]?.remoteConflict,
          textareaValues: tas,
        }
      }, ids.dirty)

      expect(rejoin.matchCount, 're-entry keeps exactly one row with savedId in B').toBe(1)
      expect(rejoin.textareaValues.length, 're-entry keeps exactly one editor textarea in B').toBe(1)
      expect(rejoin.editing, 'B editor remains open on re-entry').toBe(true)
      expect(rejoin.textareaValues[0], 're-entry preserves B dirty draft verbatim on overlap').toBe(
        '#so_rem_dirty #share/k_rem_b/0\nDIRTY_DRAFT_B'
      )
      expect(rejoin.remoteConflict, 're-entry surfaces normal remoteConflict on overlap').toBe(true)

      // Verify the single editor in B is usable again after re-entry
      const taB = pageB.locator(`#super-container-${localB} textarea`).first()
      await taB.fill('#so_rem_dirty #share/k_rem_b/0\nB_SAVED_AFTER_REENTRY')
      await pageB.keyboard.press('ControlOrMeta+Enter')
      await expect
        .poll(async () => (await readServer(ids.dirty)).raw?.text, {
          message: 'B saves cleanly after query re-entry',
          timeout: 15_000,
        })
        .toBe('#so_rem_dirty #share/k_rem_b/0\nB_SAVED_AFTER_REENTRY')
      expect(bPageErrors, 'zero pageerrors across remote unshare and re-entry').toEqual([])
    })
  } finally {
    await ctxB.close().catch(() => {})
    await ctxA.close().catch(() => {})
    await cleanupSaveOrder()
    await assertSaveOrderCleaned()
  }
})

// -----------------------------------------------------------------------------------------------
// Controlled callback ordering test for local-only image cleanup (Review 3 Fix 3).
// Verifies that an older queued remote _on_item_change callback running after a local unshare sets
// shareLostToken does NOT clear _share_lost before local #sharer deletes the last tracked image.
// -----------------------------------------------------------------------------------------------
test('last-image cleanup ordering: queued remote callback cannot clear local _share_lost before #sharer runs', async ({
  browser,
}) => {
  await cleanupSaveOrder()
  const ctxA = await browser.newContext()
  const ctxB = await browser.newContext()
  const signInOwner = soSignInOwner

  try {
    const pageA = await ctxA.newPage()
    await signInOwner(pageA, false)
    await soInstallSharer(pageA)

    await pageA.evaluate(() => window._create('#so_race_img #share/k_race/0\ninitial img'))
    await expect
      .poll(() => pageA.evaluate(() => (window as any).__items.find((i: any) => i.label === '#so_race_img')?.savedId), { timeout: 20_000 })
      .toBeTruthy()
    const docId = await pageA.evaluate(() => (window as any).__items.find((i: any) => i.label === '#so_race_img').savedId as string)
    await expect
      .poll(async () => {
        const snap = await firestore().collection('items').doc(docId).get()
        return snap.exists && !!snap.data()?.attr?.shared?.keys?.includes('k_race')
      }, { timeout: 20_000 })
      .toBe(true)

    const pageB = await ctxB.newPage()
    const deletedStoragePaths: string[] = []
    await pageB.route('**/v0/b/*/o/**', async (route: Route) => {
      const req = route.request()
      const u = new URL(req.url())
      const decodedPath = decodeURIComponent(u.pathname.split('/o/')[1] ?? '')
      if (req.method() === 'DELETE') {
        deletedStoragePaths.push(decodedPath)
        await route.fulfill({ status: 204, body: '' })
        return
      }
      await route.fulfill({ status: 404, contentType: 'application/json', body: '{"error":{"code":404}}' })
    })
    await signInOwner(pageB, true)
    await expect.poll(() => pageB.evaluate(() => window._exists('#sharer') && window._exists('#so_race_img')), { timeout: 20_000 }).toBe(true)

    const imgPath = 'public/images/so_race_last.png'
    // Wait for pageB welcome_shares to finish before capturing and seeding the tracked image
    await pageB.waitForTimeout(500)
    await pageB.evaluate(() => {
      const w = window as any
      w.__origSetTimeout = window.setTimeout.bind(window)
      w.__heldCbs = [] as Array<() => void>
      w.__capturing = true
      ;(window as any).setTimeout = (fn: any, delay?: any, ...args: any[]) => {
        if (w.__capturing && typeof fn === 'function' && String(fn).includes('_on_item_change')) {
          w.__heldCbs.push(() => fn(...args))
          return 0
        }
        return w.__origSetTimeout(fn, delay, ...args)
      }
    })

    await pageA.evaluate(() => window._item('#so_race_img', true)!.write('#so_race_img #share/k_race/0\nremote edit', ''))
    await expect
      .poll(() => pageB.evaluate(() => (window as any).__heldCbs.length), {
        message: 'remote _on_item_change callback captured in pageB',
        timeout: 15_000,
      })
      .toBeGreaterThanOrEqual(1)

    // Seed tracked image receipt right before the local unshare and clear any earlier storage log
    await pageB.evaluate(
      p => {
        window._item('#so_race_img', true)!.global_store = { _sharer: { images: { [p]: Date.now() } } }
      },
      imgPath
    )
    await expect
      .poll(() => pageB.evaluate(p => !!(window._item('#so_race_img', true) as any)?._global_store?._sharer?.images?.[p], imgPath), {
        timeout: 10_000,
      })
      .toBe(true)
    deletedStoragePaths.length = 0

    const raceInfo = await pageB.evaluate(() => {
      const w = window as any
      const remoteCount = w.__heldCbs.length
      window._item('#so_race_img', true)!.write('#so_race_img\nPRIVATE_RACE_UNSHARE', '')
      const totalCount = w.__heldCbs.length
      w.__capturing = false
      window.setTimeout = w.__origSetTimeout
      const beforeRemote = !!(window._item('#so_race_img', true) as any)._share_lost
      for (let i = 0; i < remoteCount; i++) w.__heldCbs[i]()
      const afterRemote = !!(window._item('#so_race_img', true) as any)._share_lost
      for (let i = remoteCount; i < totalCount; i++) w.__heldCbs[i]()
      const afterLocal = !!(window._item('#so_race_img', true) as any)._share_lost
      return { beforeRemote, afterRemote, afterLocal }
    })

    expect(raceInfo.beforeRemote, '_share_lost set synchronously on local unshare').toBe(true)
    expect(raceInfo.afterRemote, 'queued remote callback does not clear _share_lost').toBe(true)
    expect(raceInfo.afterLocal, 'matching local callback clears _share_lost').toBe(false)
    await expect
      .poll(() => deletedStoragePaths.includes(`${SO_USER.uid}/uploads/${imgPath}`), {
        message: 'local #sharer deleted last tracked public image after queued remote callback',
        timeout: 15_000,
      })
      .toBe(true)
    await expect
      .poll(
        () => pageB.evaluate(p => !((window._item('#so_race_img', true) as any)?._global_store?._sharer?.images?.[p]), imgPath),
        { message: 'tracked image removed from _global_store after cleanup', timeout: 10_000 }
      )
      .toBe(true)
  } finally {
    await ctxB.close().catch(() => {})
    await ctxA.close().catch(() => {})
    await cleanupSaveOrder()
    await assertSaveOrderCleaned()
  }
})


// -----------------------------------------------------------------------------------------------
// Focused fixed-page removal hold & writer exemption regressions (separately selectable):
//   4a:   removal received during initialization stall before indexing + slow hidden evidence
//   4b-1: queued public save rejection + chat error-log catch + newer typing preserved + discard
//   4b-2: queued dirty close reopened + deferred overlapping re-entry preserves real overlap warning
//   4c:   single fixed-page writer removing child tag with shared parent + delayed evidence
// -----------------------------------------------------------------------------------------------
test('fixed-page removal hold: receipt-time hold blocks write during slow evidence, and queued dirty close stays recoverable behind held history append', async ({
  browser,
}) => {
  await cleanupSaveOrder()
  const ctxA = await browser.newContext()
  const ctxB = await browser.newContext()
  let releaseEvidence: () => void = () => {}
  let releaseHistory: () => void = () => {}

  try {
    const pageA = await ctxA.newPage()
    await soSignInOwner(pageA, false)
    await soInstallSharer(pageA)

    await pageA.evaluate(() => {
      window._create('#so_ev_hold #share/k_ev_a/0\ninitial ev')
      window._create('#so_hist_hold #share/k_hist_b/0\ninitial hist')
      window._create('#so_ov_hold #share/k_ov_c/0\ninitial ov')
      window._create('#so_enc_hold #share/k_enc_d/0\ninitial enc')
      window._create('#so_twice_hold #share/k_tw_e/0\ninitial twice')
      window._create('#so_twice_sent #share/k_tw_e/1\ns0')
    })
    await expect
      .poll(
        () =>
          pageA.evaluate(() => {
            const arr = (window as any).__items as any[]
            return [
              '#so_ev_hold',
              '#so_hist_hold',
              '#so_ov_hold',
              '#so_enc_hold',
              '#so_twice_hold',
              '#so_twice_sent',
            ].every(lbl => !!arr.find(i => i.label === lbl)?.savedId)
          }),
        { timeout: 20_000 }
      )
      .toBe(true)
    const ids = await pageA.evaluate(() => {
      const arr = (window as any).__items as any[]
      const by = (lbl: string) => arr.find(i => i.label === lbl).savedId as string
      return {
        ev: by('#so_ev_hold'),
        hist: by('#so_hist_hold'),
        ov: by('#so_ov_hold'),
        enc: by('#so_enc_hold'),
        twice: by('#so_twice_hold'),
        twiceSent: by('#so_twice_sent'),
      }
    })
    await soWaitServerShared(ids.ev, 'k_ev_a')
    await soWaitServerShared(ids.hist, 'k_hist_b')
    await soWaitServerShared(ids.ov, 'k_ov_c')
    await soWaitServerShared(ids.enc, 'k_enc_d')
    await soWaitServerShared(ids.twice, 'k_tw_e')
    await soWaitServerShared(ids.twiceSent, 'k_tw_e')

    const pageB = await ctxB.newPage()
    const bPageErrors: string[] = []
    pageB.on('pageerror', e => bPageErrors.push(e.message))
    let bT0 = Date.now()
    const bWrites: StrictItemWrite[] = []
    let holdHistoryFor: string | null = null
    let resolveHistoryHeld: (() => void) | null = null
    let historyHeld = Promise.resolve()
    let historyGate = Promise.resolve()

    await pageB.route(/Firestore\/Write\/channel/, async route => {
      if (route.request().method() === 'POST') {
        const body = route.request().postData() ?? ''
        bWrites.push(...parseStrictItemWrites(body, bT0, false))
        if (holdHistoryFor && parseHistoryItemMatch(body, holdHistoryFor)) {
          holdHistoryFor = null
          resolveHistoryHeld?.()
          await historyGate
        }
      }
      await route.continue()
    })

    await soSignInOwner(pageB, true)

    // Schedule 4a (Blocker 1): Removal received during initialization stall (before indexing) + slow hidden evidence
    await test.step('4a: removal received during init stall before indexing blocks untouched close and _Item.save() while evidence is held', async () => {
      await soOpenFixed(pageB, 'k_ev_a')

      let holdEv = false
      let evHeldCount = 0
      let resolveEvSeen!: () => void
      const evSeen = new Promise<void>(r => (resolveEvSeen = r))
      const evGate = new Promise<void>(r => (releaseEvidence = r))
      await pageB.route(/Firestore\/Listen\/channel/, async route => {
        const req = route.request()
        if (holdEv && req.method() === 'POST') {
          let body = req.postData() ?? ''
          try {
            body = decodeURIComponent(body)
          } catch {}
          if (body.includes('"fieldPath":"hidden"') && body.includes('"booleanValue":true')) {
            evHeldCount++
            if (evHeldCount === 1) resolveEvSeen()
            await evGate
          }
        }
        await route.continue()
      })

      let resolveSnapCurrent!: () => void
      const snapCurrent = new Promise<void>(r => (resolveSnapCurrent = r))
      const onConsole = (msg: any) => {
        const t = msg.text()
        if (t.includes('received first snapshot') && t.includes('current')) resolveSnapCurrent()
      }
      pageB.on('console', onConsole)
      await pageB.addInitScript(() => {
        if (location.search.includes('shared=k_ev_a')) (window as any)._initialize_stall_ms = 2_500
      })

      const reloadP = pageB.reload()
      await boundedWait(snapCurrent, '4a: B received first current snapshot and entered init stall', 20_000)
      pageB.off('console', onConsole)

      // Arm evidence hold AFTER prefetchHiddenThenListen completed, then deliver removal DURING init stall!
      holdEv = true
      bWrites.length = 0
      bT0 = Date.now()
      await pageA.evaluate(() => window._item('#so_ev_hold', true)!.write('#so_ev_hold\nPRIVATE_A_4A', ''))
      await soWaitServerPrivate(ids.ev, '#so_ev_hold\nPRIVATE_A_4A')

      await reloadP
      await waitForApp(pageB)
      const welcomeBtn = pageB.locator('.background.visible .modal .button.confirm')
      if (await welcomeBtn.isVisible().catch(() => false)) {
        await welcomeBtn.click()
        await expect(pageB.locator('.background.visible')).toBeHidden({ timeout: 5_000 })
      }
      await boundedWait(evSeen, '4a: B held hidden evidence after stalled init', 20_000)

      const localEv = await pageB.evaluate(id => (window as any).__items.find((i: any) => i.savedId === id)?.id, ids.ev)
      expect(localEv, '4a: row present in B while evidence is held').toBeTruthy()
      await pageB.locator(`#item-${localEv}`).click({ timeout: 10_000 })
      await expect
        .poll(() => pageB.evaluate(id => !!(window as any).__items.find((i: any) => i.id === id)?.editing, localEv), {
          timeout: 10_000,
        })
        .toBe(true)

      // Close untouched editor B BEFORE releasing evidence -> zero stale writes!
      await pageB.keyboard.press('ControlOrMeta+Enter')
      await expect
        .poll(
          () =>
            pageB.evaluate(id => {
              const row = (window as any).__items.find((i: any) => i.id === id)
              return !row || (!row.editing && !row.saveTask && !row.saving)
            }, localEv),
          {
            message: '4a: untouched close settled',
            timeout: 10_000,
          }
        )
        .toBe(true)
      expect(bWrites.filter(w => w.docId === ids.ev), 'zero stale target writes while removal evidence is held').toEqual([])
      await expectBlockedSave(pageB, '#so_ev_hold', 'blocked _Item.save() rejects instead of reporting success')

      // Release evidence -> clean close leaves B cleanly
      holdEv = false
      releaseEvidence()
      await pageB.unroute(/Firestore\/Listen\/channel/)
      await expect
        .poll(() => pageB.evaluate(() => (window as any).__items.length), {
          message: 'clean untouched close leaves B once evidence releases',
          timeout: 15_000,
        })
        .toBe(0)

      expect(bWrites.filter(w => w.docId === ids.ev), 'zero stale target writes after evidence releases').toEqual([])
      const { raw, plainSerialized } = await soReadServer(ids.ev, true)
      expect(raw.text, '4a: A doc stays encrypted (text null)').toBeNull()
      expect(raw.attr, '4a: A doc grant stays absent (attr null)').toBeNull()
      expect(JSON.parse(plainSerialized!).text, '4a: A exact private text survives').toBe('#so_ev_hold\nPRIVATE_A_4A')
    })

    // Schedule 4b-1 (Blocker 2): Queued public save rejection + chat error-log catch + newer typing preserved + discard
    await test.step('4b-1: queued save rejection + catch write_log does not overwrite open held draft or newer typing, and discard leaves cleanly', async () => {
      await soOpenFixed(pageB, 'k_hist_b')
      const localHist = await pageB.evaluate(() => (window as any).__items.find((i: any) => i.label === '#so_hist_hold').id)
      await pageB.locator(`#item-${localHist}`).click({ timeout: 10_000 })
      const taB = pageB.locator(`#super-container-${localHist} textarea`).first()
      await expect(taB).toBeVisible({ timeout: 10_000 })

      historyHeld = new Promise<void>(r => (resolveHistoryHeld = r))
      historyGate = new Promise<void>(r => (releaseHistory = r))
      holdHistoryFor = ids.hist
      await taB.fill('#so_hist_hold #share/k_hist_b/0\nFIRST_EDIT_IN_B')
      await pageB.keyboard.press('ControlOrMeta+s')
      await boundedWait(historyHeld, '4b-1: Edit 1 history append matched by item field and held', 15_000)
      await expect
        .poll(async () => (await soReadServer(ids.hist)).raw?.text, { timeout: 15_000 })
        .toBe('#so_hist_hold #share/k_hist_b/0\nFIRST_EDIT_IN_B')

      const seqBefore = await pageB.evaluate(id => (window as any).__items.find((i: any) => i.savedId === id).saveSeq ?? 0, ids.hist)

      // Chat-style write + queued public _Item.save() while editor stays open, then user types MORE
      bWrites.length = 0
      bT0 = Date.now()
      await pageB.evaluate(() => {
        const it = window._item('#so_hist_hold', true) as any
        it.write('#so_hist_hold #share/k_hist_b/0\nFIRST_EDIT_IN_B\nAGENT_REPLY_4B', '', { skip_save: true })
        ;(window as any).__soQueuedOutcome = null
        ;(window as any).__soCatchDone = false
        void it
          .save()
          .then(() => {
            ;(window as any).__soQueuedOutcome = 'resolved'
          })
          .catch((e: any) => {
            ;(window as any).__soQueuedOutcome = e?.code ?? String(e)
            it.invoke(() => {
              it.error(e)
              it.write_log()
            })
            ;(window as any).__soCatchDone = true
          })
      })
      await expect
        .poll(() => pageB.evaluate(id => (window as any).__items.find((i: any) => i.savedId === id)?.saveSeq ?? 0, ids.hist), {
          message: '4b-1: queued public save bumped saveSeq beyond Edit 1',
          timeout: 10_000,
        })
        .toBeGreaterThan(seqBefore)

      await taB.fill('#so_hist_hold #share/k_hist_b/0\nFIRST_EDIT_IN_B\nAGENT_REPLY_4B\nNEWER_TYPING_4B')

      // A unshares k_hist_b -> observe actual removal hold in B before releasing history
      await pageA.evaluate(() => window._item('#so_hist_hold', true)!.write('#so_hist_hold\nPRIVATE_A_4B', ''))
      await soWaitServerPrivate(ids.hist, '#so_hist_hold\nPRIVATE_A_4B')
      await expect
        .poll(() => pageB.evaluate(id => ((window as any).__fixedRemovalHolds as string[]).includes(id), ids.hist), {
          message: '4b-1: removal hold armed on target before releasing history',
          timeout: 15_000,
        })
        .toBe(true)
      await expect(
        pageB.locator(`#super-container-${localHist} .remote-conflict`),
        '4b-1: visible removal notice shown on held open draft'
      ).toContainText('No longer shared on this page')

      // Release held history append -> queued public save rejects, catch runs item.error + item.write_log()
      releaseHistory()
      await expect
        .poll(() => pageB.evaluate(() => ({ outcome: (window as any).__soQueuedOutcome, catchDone: !!(window as any).__soCatchDone })), {
          message: '4b-1: queued public _Item.save() rejected and catch handler finished',
          timeout: 15_000,
        })
        .toEqual({ outcome: 'FIXED_REMOVED_BLOCKED', catchDone: true })

      expect(bWrites.filter(w => w.docId === ids.hist), '4b-1: zero stale target writes after release').toEqual([])
      const { raw, plainSerialized } = await soReadServer(ids.hist, true)
      expect(raw.text, '4b-1: A doc stays encrypted (text null)').toBeNull()
      expect(raw.attr, '4b-1: A doc grant stays absent (attr null)').toBeNull()
      expect(JSON.parse(plainSerialized!).text, '4b-1: A exact private text survives').toBe('#so_hist_hold\nPRIVATE_A_4B')

      expect(await taB.inputValue(), '4b-1: catch write_log did not overwrite open held draft or newer typing').toBe(
        '#so_hist_hold #share/k_hist_b/0\nFIRST_EDIT_IN_B\nAGENT_REPLY_4B\nNEWER_TYPING_4B'
      )
      const explicitWriteAccepted = await pageB.evaluate(() =>
        (window._item('#so_hist_hold', true) as any).write('#so_hist_hold\nSHOULD_REFUSE', '', { skip_save: false })
      )
      expect(explicitWriteAccepted, '4b-1: explicit skip_save:false _Item.write() returns false on held draft').toBe(false)
      expect(await taB.inputValue(), '4b-1: refused explicit write left draft unchanged').toBe(
        '#so_hist_hold #share/k_hist_b/0\nFIRST_EDIT_IN_B\nAGENT_REPLY_4B\nNEWER_TYPING_4B'
      )

      // Explicit Escape -> Discard removes the stale row with zero writes
      await taB.focus()
      await pageB.keyboard.press('Escape')
      const discardBtn = pageB.locator('.background.visible .modal .button.confirm', { hasText: /^Discard$/ })
      await expect(discardBtn).toBeVisible({ timeout: 5_000 })
      await discardBtn.click()
      await expect
        .poll(() => pageB.evaluate(() => (window as any).__items.length), {
          message: '4b-1: explicit discard removes stale row cleanly',
          timeout: 15_000,
        })
        .toBe(0)
      expect(bWrites.filter(w => w.docId === ids.hist), '4b-1: explicit discard sends zero writes').toEqual([])
    })

    // Schedule 4b-2 (Queued dirty close + Blocker 3 deferred overlapping re-entry keeping real overlap warning)
    await test.step('4b-2: queued dirty close reopens verbatim and deferred overlapping re-entry preserves Changed elsewhere warning with zero auto-writes', async () => {
      await soOpenFixed(pageB, 'k_ov_c')
      const localOv = await pageB.evaluate(() => (window as any).__items.find((i: any) => i.label === '#so_ov_hold').id)
      await pageB.locator(`#item-${localOv}`).click({ timeout: 10_000 })
      const taOv = pageB.locator(`#super-container-${localOv} textarea`).first()
      await expect(taOv).toBeVisible({ timeout: 10_000 })

      historyHeld = new Promise<void>(r => (resolveHistoryHeld = r))
      historyGate = new Promise<void>(r => (releaseHistory = r))
      holdHistoryFor = ids.ov
      await taOv.fill('#so_ov_hold #share/k_ov_c/0\nLINE_BASE_OV')
      await pageB.keyboard.press('ControlOrMeta+s')
      await boundedWait(historyHeld, '4b-2: Edit 1 history append matched by item field and held', 15_000)
      await expect
        .poll(async () => (await soReadServer(ids.ov)).raw?.text, { timeout: 15_000 })
        .toBe('#so_ov_hold #share/k_ov_c/0\nLINE_BASE_OV')

      const seqBefore = await pageB.evaluate(id => (window as any).__items.find((i: any) => i.savedId === id).saveSeq ?? 0, ids.ov)

      // Dirty close queues Write 2 behind held history append with editing == false and bumped saveSeq
      bWrites.length = 0
      bT0 = Date.now()
      await taOv.fill('#so_ov_hold #share/k_ov_c/0\nUNSENT_QUEUED_DRAFT_OV')
      await pageB.keyboard.press('ControlOrMeta+Enter')
      await expect
        .poll(
          () =>
            pageB.evaluate(
              ({ id, seq }) => {
                const row = (window as any).__items.find((i: any) => i.savedId === id)
                return !!row && !row.editing && (row.saveSeq ?? 0) > seq
              },
              { id: ids.ov, seq: seqBefore }
            ),
          { message: '4b-2: B closed editor with Write 2 queued (new saveSeq)', timeout: 10_000 }
        )
        .toBe(true)

      // A removes k_ov_c -> observe actual target hold in B
      await pageA.evaluate(() => window._item('#so_ov_hold', true)!.write('#so_ov_hold\nPRIVATE_TEMP_OV', ''))
      await soWaitServerPrivate(ids.ov, '#so_ov_hold\nPRIVATE_TEMP_OV')
      await expect
        .poll(() => pageB.evaluate(id => ((window as any).__fixedRemovalHolds as string[]).includes(id), ids.ov), {
          message: '4b-2: removal hold armed on target before re-entry',
          timeout: 15_000,
        })
        .toBe(true)

      // While history append is STILL held, A restores k_ov_c with an overlapping edit on the same line
      await pageA.evaluate(() => window._item('#so_ov_hold', true)!.write('#so_ov_hold #share/k_ov_c/0\nA_RESTORED_OVERLAP_OV', ''))
      await soWaitServerShared(ids.ov, 'k_ov_c')
      await expect
        .poll(async () => (await soReadServer(ids.ov)).raw?.text, { timeout: 15_000 })
        .toBe('#so_ov_hold #share/k_ov_c/0\nA_RESTORED_OVERLAP_OV')

      // Release held history append -> Write 2 is blocked (reopening draft), then reconcile applies A's overlap & releases hold
      releaseHistory()
      await expect
        .poll(
          () =>
            pageB.evaluate(id => {
              const row = (window as any).__items.find((i: any) => i.savedId === id)
              const held = ((window as any).__fixedRemovalHolds as string[]).includes(id)
              return !!row && !row.saveTask && !row.saving && !held
            }, ids.ov),
          { message: '4b-2: queued task settled and deferred re-entry released hold', timeout: 15_000 }
        )
        .toBe(true)

      expect(bWrites.filter(w => w.docId === ids.ov), '4b-2: zero automatic writes across blocked close and overlapping re-entry').toEqual([])
      const editorRecovered = pageB.locator(`#super-container-${localOv} .editor`)
      await expect(editorRecovered, 'skipped queued draft reopened in B editor').toBeVisible({ timeout: 5_000 })
      const taRecovered = pageB.locator(`#super-container-${localOv} textarea`).first()
      expect(await taRecovered.inputValue(), '4b-2: exact unsent draft recoverable after deferred re-entry').toBe(
        '#so_ov_hold #share/k_ov_c/0\nUNSENT_QUEUED_DRAFT_OV'
      )
      await expect(
        pageB.locator(`#super-container-${localOv} .remote-conflict`),
        '4b-2: removal notice gives way to Changed elsewhere overlap warning'
      ).toContainText('Changed elsewhere')
    })

    // Schedule 4b-3 (Review 7 Before submission): pause B during encryption, queue newer closed draft,
    // deliver A's removal -> B must not overwrite A and must reopen the CURRENT newer closed draft
    await test.step('4b-3: removal during paused encryption blocks B write and recovers newer queued closed draft', async () => {
      await soOpenFixed(pageB, 'k_enc_d')
      await pageB.evaluate(() => {
        const orig = crypto.subtle.encrypt.bind(crypto.subtle)
        ;(window as any).__soEncPaused = false
        ;(window as any).__soEncGate = new Promise<void>(r => ((window as any).__soReleaseEnc = r))
        ;(crypto.subtle as any).encrypt = async (alg: any, key: any, data: any) => {
          const decoded = new TextDecoder().decode(data)
          if (decoded.includes('B_PAUSED_ENC_6A')) {
            ;(window as any).__soEncPaused = true
            await (window as any).__soEncGate
          }
          return orig(alg, key, data)
        }
      })

      const localEnc = await pageB.evaluate(() => (window as any).__items.find((i: any) => i.label === '#so_enc_hold').id)
      await pageB.locator(`#item-${localEnc}`).click({ timeout: 10_000 })
      const taEnc = pageB.locator(`#super-container-${localEnc} textarea`).first()
      await expect(taEnc).toBeVisible({ timeout: 10_000 })

      bWrites.length = 0
      bT0 = Date.now()
      await taEnc.fill('#so_enc_hold\nB_PAUSED_ENC_6A')
      await pageB.keyboard.press('ControlOrMeta+s')
      await expect
        .poll(() => pageB.evaluate(() => !!(window as any).__soEncPaused), {
          message: '4b-3: B paused inside encryption before updateDoc submission',
          timeout: 15_000,
        })
        .toBe(true)

      // Type MORE and close behind the paused save BEFORE A's removal arrives
      await taEnc.fill('#so_enc_hold\nNEWER_CLOSED_DRAFT_6A')
      await pageB.keyboard.press('ControlOrMeta+Enter')
      await expect
        .poll(() => pageB.evaluate(id => !(window as any).__items.find((i: any) => i.id === id)?.editing, localEnc), {
          timeout: 10_000,
        })
        .toBe(true)

      // A removes k_enc_d and writes different private text; wait for B's removal evidence request (proving receipt!)
      let resolveRemSeen!: () => void
      const remSeen = new Promise<void>(r => (resolveRemSeen = r))
      await pageB.route(/Firestore\/Listen\/channel/, async route => {
        const req = route.request()
        if (req.method() === 'POST') {
          let body = req.postData() ?? ''
          try {
            body = decodeURIComponent(body)
          } catch {}
          if (body.includes('"fieldPath":"hidden"') && body.includes('"booleanValue":true')) resolveRemSeen()
        }
        await route.continue()
      })

      await pageA.evaluate(() => window._item('#so_enc_hold', true)!.write('#so_enc_hold\nPRIVATE_A_6A', ''))
      await soWaitServerPrivate(ids.enc, '#so_enc_hold\nPRIVATE_A_6A')
      await boundedWait(remSeen, '4b-3: B received A removal while encryption paused', 15_000)
      await pageB.unroute(/Firestore\/Listen\/channel/)

      // Release encryption -> final guard blocks B write and reopens NEWER_CLOSED_DRAFT_6A (not older B_PAUSED_ENC_6A!)
      await pageB.evaluate(() => (window as any).__soReleaseEnc())
      await expect
        .poll(
          () =>
            pageB.evaluate(id => {
              const row = (window as any).__items.find((i: any) => i.savedId === id)
              return !row || (!row.saveTask && !row.saving)
            }, ids.enc),
          { message: '4b-3: paused save and queued save settled after encryption release', timeout: 15_000 }
        )
        .toBe(true)

      expect(bWrites.filter(w => w.docId === ids.enc), '4b-3: zero stale target writes when removal arrives during paused encryption').toEqual([])
      const { raw, plainSerialized } = await soReadServer(ids.enc, true)
      expect(raw.text, '4b-3: A doc stays encrypted (text null)').toBeNull()
      expect(raw.attr, '4b-3: A doc grant stays absent (attr null)').toBeNull()
      expect(JSON.parse(plainSerialized!).text, '4b-3: A exact private text survives').toBe('#so_enc_hold\nPRIVATE_A_6A')

      const editorRec = pageB.locator(`#super-container-${localEnc} .editor`)
      await expect(editorRec, '4b-3: blocked final guard reopened closed draft').toBeVisible({ timeout: 5_000 })
      expect(await pageB.locator(`#super-container-${localEnc} textarea`).first().inputValue(), '4b-3: exact newer closed draft recovered instead of older snapshot').toBe(
        '#so_enc_hold\nNEWER_CLOSED_DRAFT_6A'
      )
      await expect(
        pageB.locator(`#super-container-${localEnc} .remote-conflict`),
        '4b-3: visible removal notice shown on reopened draft'
      ).toContainText('No longer shared on this page')
    })

    // Schedule 4b-4 (Review 7 After earlier withdrawal): delayed evidence during B's first withdrawal,
    // A restores then removes again before evidence releases -> second removal is NOT excused by earlier withdrawal
    await test.step('4b-4: second remote removal after earlier withdrawal arms hold and blocks untouched close', async () => {
      await soOpenFixed(pageB, 'k_tw_e')

      let holdEv = true
      let evHeldCount = 0
      let resolveEv1!: () => void
      let resolveEv2!: () => void
      let releaseEv1!: () => void
      let releaseEv2!: () => void
      const ev1Seen = new Promise<void>(r => (resolveEv1 = r))
      const ev2Seen = new Promise<void>(r => (resolveEv2 = r))
      const evGate1 = new Promise<void>(r => (releaseEv1 = r))
      const evGate2 = new Promise<void>(r => (releaseEv2 = r))
      releaseEvidence = () => {
        releaseEv1()
        releaseEv2()
      }
      await pageB.route(/Firestore\/Listen\/channel/, async route => {
        const req = route.request()
        if (holdEv && req.method() === 'POST') {
          let body = req.postData() ?? ''
          try {
            body = decodeURIComponent(body)
          } catch {}
          if (body.includes('"fieldPath":"hidden"') && body.includes('"booleanValue":true')) {
            evHeldCount++
            if (evHeldCount === 1) {
              resolveEv1()
              await evGate1
            } else if (evHeldCount === 2) {
              resolveEv2()
              await evGate2
            }
          }
        }
        await route.continue()
      })

      const localTw = await pageB.evaluate(() => (window as any).__items.find((i: any) => i.label === '#so_twice_hold').id)
      await pageB.locator(`#item-${localTw}`).click({ timeout: 10_000 })
      const taTw = pageB.locator(`#super-container-${localTw} textarea`).first()
      await expect(taTw).toBeVisible({ timeout: 10_000 })

      // 1. B withdraws k_tw_e and keeps editor open; wait for Write 1 + history to finish and first evidence held
      await taTw.fill('#so_twice_hold\nB_FIRST_WITHDRAW_6B')
      await pageB.keyboard.press('ControlOrMeta+s')
      await soWaitServerPrivate(ids.twice, '#so_twice_hold\nB_FIRST_WITHDRAW_6B')
      await expect
        .poll(
          () =>
            pageB.evaluate(id => {
              const row = (window as any).__items.find((i: any) => i.savedId === id)
              return !!row && !row.saveTask && !row.saving && !(row.unackedWrites?.length)
            }, ids.twice),
          { timeout: 15_000 }
        )
        .toBe(true)
      await boundedWait(ev1Seen, '4b-4: first withdrawal evidence read held', 15_000)
      // First withdrawal's own removal must be exempted without arming a hold
      expect(
        await pageB.evaluate(id => ((window as any).__fixedRemovalHolds as string[]).includes(id), ids.twice),
        '4b-4: B own first withdrawal does not arm a hold'
      ).toBe(false)

      // 2. While evidence is STILL held: fast restore + second removal sequenced via sentinel doc on k_tw_e
      const db = firestore()
      await db.collection('items').doc(ids.twice).update({
        text: '#so_twice_hold #share/k_tw_e/0\nA_RESTORED_6B',
        cipher: null,
        attr: { shared: { keys: ['k_tw_e'], indices: { k_tw_e: 0 } } },
        time: Date.now(),
      })
      await db.collection('items').doc(ids.twiceSent).update({
        text: '#so_twice_sent #share/k_tw_e/1\ns1',
        time: Date.now(),
      })
      await expect
        .poll(() => pageB.evaluate(id => (window as any).__items.find((i: any) => i.savedId === id)?.savedText, ids.twiceSent), {
          message: '4b-4: sentinel s1 delivered -> B received A restore while evidence held',
          timeout: 15_000,
        })
        .toBe('#so_twice_sent #share/k_tw_e/1\ns1')

      const secondCipher = await encryptWithSecret(
        JSON.stringify({ text: '#so_twice_hold\nPRIVATE_A_SECOND_6B', attr: null }),
        SO_SECRET
      )
      await db.collection('items').doc(ids.twice).update({
        text: null,
        attr: null,
        cipher: secondCipher,
        time: Date.now(),
      })
      await db.collection('items').doc(ids.twiceSent).update({
        text: '#so_twice_sent #share/k_tw_e/1\ns2',
        time: Date.now(),
      })
      await expect
        .poll(() => pageB.evaluate(id => (window as any).__items.find((i: any) => i.savedId === id)?.savedText, ids.twiceSent), {
          message: '4b-4: sentinel s2 delivered -> B received second removal while evidence held',
          timeout: 15_000,
        })
        .toBe('#so_twice_sent #share/k_tw_e/1\ns2')

      // 3. Release ev1 while holding ev2 (the intervening add's hidden evidence):
      // the already-queued limbo resolution for removed #2 finishes BEFORE ev2 can apply A_RESTORED_6B,
      // guaranteeing savedAttr still lacks k_tw_e at removed #2's receipt (zero race with add apply).
      releaseEv1()
      await boundedWait(ev2Seen, '4b-4: intervening add evidence read held', 15_000)
      await expect
        .poll(() => pageB.evaluate(id => ((window as any).__fixedRemovalHolds as string[]).includes(id), ids.twice), {
          message: '4b-4: second removal arms fresh ID hold while intervening add evidence is still held',
          timeout: 5_000,
        })
        .toBe(true)
      // Verify intervening add has NOT applied yet (savedText is still B's first withdrawal)
      expect(
        await pageB.evaluate(id => (window as any).__items.find((i: any) => i.savedId === id)?.savedText, ids.twice),
        '4b-4: intervening add still pending when second removal armed hold'
      ).toBe('#so_twice_hold\nB_FIRST_WITHDRAW_6B')

      // 4. Release ev2 -> ordered intervening add applies into B, hold from second removal survives, untouched close writes NOTHING
      holdEv = false
      releaseEv2()
      await pageB.unroute(/Firestore\/Listen\/channel/)
      await expect
        .poll(() => pageB.evaluate(id => (window as any).__items.find((i: any) => i.savedId === id)?.savedText, ids.twice), {
          message: '4b-4: ordered intervening add applied to B',
          timeout: 15_000,
        })
        .toBe('#so_twice_hold #share/k_tw_e/0\nA_RESTORED_6B')
      await expect.poll(() => taTw.inputValue(), { timeout: 10_000 }).toBe('#so_twice_hold #share/k_tw_e/0\nA_RESTORED_6B')
      expect(
        await pageB.evaluate(id => ((window as any).__fixedRemovalHolds as string[]).includes(id), ids.twice),
        '4b-4: second removal hold survives ordered intervening add'
      ).toBe(true)

      await pageB.locator(`#super-container-${localTw} .editor`).click()
      await expect(taTw).toBeVisible({ timeout: 5_000 })
      bWrites.length = 0
      bT0 = Date.now()
      await pageB.keyboard.press('ControlOrMeta+Enter')
      await expect
        .poll(
          () =>
            pageB.evaluate(id => {
              const row = (window as any).__items.find((i: any) => i.savedId === id)
              return !row || (!row.editing && !row.saveTask && !row.saving)
            }, ids.twice),
          { message: '4b-4: untouched close settled cleanly', timeout: 15_000 }
        )
        .toBe(true)
      await expect
        .poll(() => pageB.evaluate(id => !(window as any).__items.some((i: any) => i.savedId === id), ids.twice), {
          message: '4b-4: stale row removed cleanly after untouched close',
          timeout: 15_000,
        })
        .toBe(true)

      expect(bWrites.filter(w => w.docId === ids.twice), '4b-4: untouched close after second removal sends zero stale writes').toEqual([])
      const { raw, plainSerialized } = await soReadServer(ids.twice, true)
      expect(raw.text, '4b-4: A doc stays encrypted (text null)').toBeNull()
      expect(raw.attr, '4b-4: A doc grant stays absent (attr null)').toBeNull()
      expect(JSON.parse(plainSerialized!).text, '4b-4: A exact second private text survives').toBe('#so_twice_hold\nPRIVATE_A_SECOND_6B')
      expect(evHeldCount, '4b-4: evidence read was actually held').toBeGreaterThanOrEqual(1)
    })

    // Schedule 4c (Round 6): Single fixed-page writer removing child tag with shared parent + delayed evidence
    await test.step('4c: sole fixed-page writer removing child tag under shared parent survives delayed evidence and dependency restoration', async () => {
      // Create k_fc items after 4b-4 so 4b-4's fixed-page #sharer pass cannot strip k_fc from shared #util deps
      await pageA.evaluate(() => {
        window._create('#so_fc_c #share/k_fc/1\ninitial fc child')
        window._create('#so_fc_p #share/k_fc/0 #so_fc_c')
      })
      await expect
        .poll(
          () =>
            pageA.evaluate(() => {
              const arr = (window as any).__items as any[]
              return ['#so_fc_c', '#so_fc_p', '#sharer', '#util/core', '#util/cloud'].every(lbl => {
                const it = arr.find(i => i.label === lbl)
                return !!it?.savedId && !!it?.savedAttr?.shared?.keys?.includes('k_fc') && !it.saveTask && !it.saving
              })
            }),
          { message: '4c: k_fc items, #sharer and #util deps saved before closing pageA', timeout: 20_000 }
        )
        .toBe(true)
      const fcIds = await pageA.evaluate(() => {
        const arr = (window as any).__items as any[]
        return {
          fc_c: arr.find(i => i.label === '#so_fc_c').savedId as string,
          fc_p: arr.find(i => i.label === '#so_fc_p').savedId as string,
        }
      })
      await soWaitServerShared(fcIds.fc_c, 'k_fc')
      await soWaitServerShared(fcIds.fc_p, 'k_fc')
      // Close pageA so B is the sole fixed-page writer!
      await pageA.close()
      await soOpenFixed(pageB, 'k_fc')

      let holdEv = true
      let evHeldCount = 0
      let resolveEvSeen!: () => void
      const evSeen = new Promise<void>(r => (resolveEvSeen = r))
      const evGate = new Promise<void>(r => (releaseEvidence = r))
      await pageB.route(/Firestore\/Listen\/channel/, async route => {
        const req = route.request()
        if (holdEv && req.method() === 'POST') {
          let body = req.postData() ?? ''
          try {
            body = decodeURIComponent(body)
          } catch {}
          if (body.includes('"fieldPath":"hidden"') && body.includes('"booleanValue":true')) {
            evHeldCount++
            if (evHeldCount === 1) resolveEvSeen()
            await evGate
          }
        }
        await route.continue()
      })

      const localC = await pageB.evaluate(() => (window as any).__items.find((i: any) => i.label === '#so_fc_c').id)
      await pageB.locator(`#item-${localC}`).click({ timeout: 10_000 })
      const taC = pageB.locator(`#super-container-${localC} textarea`).first()
      await expect(taC).toBeVisible({ timeout: 10_000 })

      // Writer removes child's own #share/k_fc/1 tag and presses Cmd+S while keeping editor open
      await taC.fill('#so_fc_c\nCHILD_UNTAGGED_1')
      await pageB.keyboard.press('ControlOrMeta+s')
      await soWaitServerPrivate(fcIds.fc_c, '#so_fc_c\nCHILD_UNTAGGED_1')
      await boundedWait(evSeen, '4c: writer removal evidence delayed', 15_000)

      // Wait for #sharer to restore hidden dependency k_fc in memory while editor stays open
      await expect
        .poll(
          () =>
            pageB.evaluate(id => {
              const row = (window as any).__items.find((i: any) => i.savedId === id)
              return JSON.stringify(row?.shared) === JSON.stringify({ keys: ['k_fc'] })
            }, fcIds.fc_c),
          { message: '4c: sharer restored hidden dependency in memory', timeout: 15_000 }
        )
        .toBe(true)

      expect(
        await pageB.evaluate(id => ((window as any).__fixedRemovalHolds as string[]).includes(id), fcIds.fc_c),
        '4c: writer own withdrawal is not stranded by hold after delayed dependency restoration'
      ).toBe(false)

      // Continue typing, release evidence, and close cleanly -> saves restored hidden dependency with no stale index!
      await taC.fill('#so_fc_c\nCHILD_UNTAGGED_1\nCONTINUED_TYPING_FC')
      holdEv = false
      releaseEvidence()
      await pageB.unroute(/Firestore\/Listen\/channel/)
      await pageB.keyboard.press('ControlOrMeta+Enter')

      await expect
        .poll(
          () =>
            pageB.evaluate(id => {
              const row = (window as any).__items.find((i: any) => i.savedId === id)
              return !!row && !row.editing && !row.saveTask && !row.saving
            }, fcIds.fc_c),
          { message: '4c: writer saved continued typing and closed cleanly', timeout: 15_000 }
        )
        .toBe(true)

      await expect
        .poll(async () => (await soReadServer(fcIds.fc_c)).raw?.text, { timeout: 15_000 })
        .toBe('#so_fc_c\nCHILD_UNTAGGED_1\nCONTINUED_TYPING_FC')
      const { raw } = await soReadServer(fcIds.fc_c)
      expect(raw.cipher, '4c: restored hidden dependency is readable on fixed page').toBeNull()
      expect(raw.attr?.shared, '4c: correct final membership with no stale visible index').toEqual({ keys: ['k_fc'] })
      expect(evHeldCount, '4c: evidence read was actually delayed').toBeGreaterThanOrEqual(1)
      expect(bPageErrors, 'zero pageerrors across 4a, 4b-1, 4b-2, 4b-3, 4b-4, and 4c').toEqual([])
    })
  } finally {
    releaseEvidence()
    releaseHistory()
    await ctxB.close().catch(() => {})
    await ctxA.close().catch(() => {})
    await cleanupSaveOrder()
    await assertSaveOrderCleaned()
  }
})
