import { expect, test, type Page } from '@playwright/test'
import { focusMindbox, mindbox } from './editor_helpers.js'
import { customToken, firestore, inspectDoc, install, interceptMindItems, loadUser, secretFor, waitForApp, type TestUser } from './helpers.js'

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
