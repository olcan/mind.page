import { expect, test, type Page, type Route } from '@playwright/test'
import { asUser, focusMindbox, mindbox } from './editor_helpers.js'
import { writeStore } from './tasks_helpers.js'
import { decryptWithSecret } from '../../src/crypto.js'
import { PUBLISHER_UID, SCROLLER_CHOOSER_ID, SCROLLER_INVITE_KEY, SCROLLER_PREF_KEY } from '../../src/scroller_trial.js'
import { SHIFT_EV, SHIFT_REC_END_MS, SHIFT_REC_LIMITS, SHIFT_REC_RE, SHIFT_VAL } from '../../src/shift_rec.js'
import {
  ADMIN,
  ALICE,
  firestore,
  install,
  interceptMindItems,
  loadAnonymous,
  secretFor,
  signIn,
  waitForApp,
  waitWritesSettled,
} from './helpers.js'

test.describe.configure({ mode: 'serial' })

const ADMIN_SECRET = secretFor(ADMIN, 'scroller-trial-secret')
const IPHONE_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1'

// Ignore only WebKit's synthetic Firestore WebChannel abort raised when page.reload() cancels an
// in-flight cross-origin emulator Listen/Write stream (matches toolbar_look.spec.ts & tasks.spec.ts).
function makeWebKitAbortFilter(browserName: string, isSettling: () => boolean) {
  const emulatorHost = process.env.FIRESTORE_EMULATOR_HOST ?? '127.0.0.1:8080'
  return (err: Error) =>
    browserName === 'webkit' &&
    isSettling() &&
    (err.message.startsWith(`/${emulatorHost}/google.firestore.v1.Firestore/`) ||
      err.message.startsWith(`Fetch API cannot load http://${emulatorHost}/google.firestore.v1.Firestore/`)) &&
    /\/(Listen|Write)\/channel\?.* due to access control checks\.$/.test(err.message)
}

type AccountSnapshot = {
  uid: string
  userDoc: Record<string, unknown> | null
  itemIds: Set<string>
  instanceIds: Set<string>
}

async function snapshotAccount(uid: string): Promise<AccountSnapshot> {
  const db = firestore()
  const [userDoc, itemsSnap, instSnap] = await Promise.all([
    db.collection('users').doc(uid).get(),
    db.collection('items').where('user', '==', uid).get(),
    db.collection('instances').where('user', '==', uid).get(),
  ])
  return {
    uid,
    userDoc: userDoc.exists ? (userDoc.data() ?? null) : null,
    itemIds: new Set(itemsSnap.docs.map(d => d.id)),
    instanceIds: new Set(instSnap.docs.map(d => d.id)),
  }
}

async function cleanupAccount(snapshot: AccountSnapshot): Promise<void> {
  const db = firestore()
  const [itemsSnap, instSnap] = await Promise.all([
    db.collection('items').where('user', '==', snapshot.uid).get(),
    db.collection('instances').where('user', '==', snapshot.uid).get(),
  ])
  const refs = [
    ...itemsSnap.docs.filter(d => !snapshot.itemIds.has(d.id)).map(d => d.ref),
    ...instSnap.docs.filter(d => !snapshot.instanceIds.has(d.id)).map(d => d.ref),
  ]
  for (let i = 0; i < refs.length; i += 400) {
    const batch = db.batch()
    for (const ref of refs.slice(i, i + 400)) batch.delete(ref)
    await batch.commit()
  }
  if (snapshot.userDoc) {
    await db.collection('users').doc(snapshot.uid).set(snapshot.userDoc)
  }
}

type DecryptedConsoleLine = { time: number; level: string; item: string | null; text: string }

async function decryptedInstanceConsole(page: Page, secret: string, deviceTag?: string): Promise<DecryptedConsoleLine[]> {
  await expect.poll(() => page.evaluate(() => window._instance_id), { timeout: 30_000 }).toBeTruthy()
  const instanceId = (await page.evaluate(() => window._instance_id))!
  const docRef = () => firestore().doc(`instances/${instanceId}`)
  if (deviceTag) {
    await page.evaluate(tag => {
      localStorage.setItem('mindpage_device_name', tag)
      window.dispatchEvent(new Event('storage'))
    }, deviceTag)
    await expect.poll(async () => (await docRef().get()).data()?.device_name ?? null, { timeout: 15_000 }).toBe(deviceTag)
  } else {
    await expect.poll(async () => typeof (await docRef().get()).data()?.console, { timeout: 30_000 }).toBe('string')
  }
  await page.evaluate(() =>
    Promise.race([
      window.firebase.firestore.waitForPendingWrites(window.firebase.firestore.getFirestore(window.firebase)),
      new Promise((_, reject) => setTimeout(() => reject(new Error('timed out waiting for heartbeat write')), 10_000)),
    ]),
  )
  const rec = (await docRef().get()).data() ?? {}
  expect(typeof rec.console, 'stored instance record carries encrypted console').toBe('string')
  expect(rec.console.length, 'encrypted console respects 24,000-char bound').toBeLessThanOrEqual(24_000)
  expect(JSON.stringify(rec), 'scroller diagnostic never appears in clear').not.toContain('scroller body')
  const lines = JSON.parse(await decryptWithSecret(rec.console, secret)) as DecryptedConsoleLine[]
  expect(Array.isArray(lines), 'decrypted console is an array').toBe(true)
  return lines
}

async function prepareAdminPersonal(page: Page, url = '/') {
  expect(await interceptMindItems(page), 'mind.items local checkout required').toBe(true)
  await page.goto(url)
  await page.evaluate(secret => {
    localStorage.setItem('mindpage_github_token', 'e2e-local')
    localStorage.setItem('mindpage_secret', secret)
    localStorage.setItem('mindpage_kdf', 'off')
  }, ADMIN_SECRET)
  await signIn(page, ADMIN, url)
  await waitForApp(page)
  await expect.poll(() => page.evaluate(() => window._server_confirmed), { timeout: 30_000 }).toBe(true)
}

async function waitAllSaved(page: Page) {
  await expect
    .poll(
      () =>
        page.evaluate(() => {
          const list = window.__items as unknown as {
            text?: string
            savedText?: string
            saving?: boolean
            saveTask?: unknown
            unackedWrites?: unknown[]
          }[]
          return (
            Array.isArray(list) &&
            list.every(it => it.text === it.savedText && !it.saving && !it.saveTask && !it.unackedWrites?.length)
          )
        }),
      { timeout: 30_000 },
    )
    .toBe(true)
}

// deleteItem splices the item out of `items` synchronously and fires an unawaited `deleteDoc`, so
// waitAllSaved ignores it; wait for Firestore's pending writes (IndexedDB cache + server ack) and
// confirm the document is gone from the emulator before any reload can resurrect it.
async function deleteItemAndWait(page: Page, label: string) {
  const savedId = await page.evaluate(async lbl => {
    const it = window._item(lbl, true)
    const id = it?.saved_id ? String(it.saved_id) : null
    if (!it || !id) return null
    if (!it.delete(false)) return null
    await window.firebase.firestore.waitForPendingWrites(window.firebase.firestore.getFirestore(window.firebase))
    return id
  }, label)
  expect(savedId, `${label} deleted with a persisted id`).toBeTruthy()
  await expect
    .poll(async () => (await firestore().collection('items').doc(savedId!).get()).exists, { timeout: 30_000 })
    .toBe(false)
  await waitAllSaved(page)
}

async function runMindboxCommand(page: Page, cmd: string) {
  if ((await page.evaluate(() => document.activeElement?.id)) !== 'textarea-mindbox') {
    await focusMindbox(page)
  }
  await mindbox(page).fill(cmd)
  await page.keyboard.press('Shift+Enter')
}

// the real command, asked again while it is refused: it refuses while a save is owed, and a load's
// own store save can still be in flight for a moment (the full gate met that once). any refusal
// is closed and the command typed again until the chooser shows, within one deadline
async function launchScroller(page: Page) {
  const chooser = page.locator(`#${SCROLLER_CHOOSER_ID}`)
  const refusal = page.locator('.background.visible .modal').filter({ hasText: '/_scroller:' })
  await expect(async () => {
    await runMindboxCommand(page, '/_scroller')
    await expect(chooser.or(refusal).first()).toBeVisible({ timeout: 15_000 })
    if (await refusal.isVisible()) {
      const said = (await refusal.innerText()).trim()
      await page.keyboard.press('Escape')
      await expect(page.locator('.background.visible')).toBeHidden({ timeout: 5_000 })
      throw new Error(`refused: ${said}`)
    }
  }).toPass({ timeout: 30_000 })
  return chooser
}

async function revealAllItems(page: Page, targetLabel = '#tr_ref') {
  for (let i = 0; i < 8; i++) {
    const clicked = await page.evaluate(() => {
      const btn = document.querySelector<HTMLElement>('.toggle.show')
      if (!btn) return false
      btn.click()
      return true
    })
    if (!clicked) break
    await page.waitForTimeout(50)
  }
  await expect.poll(() => page.evaluate(lbl => !!window._item(lbl, true)?.elem, targetLabel), { timeout: 15_000 }).toBe(true)
}

test('lifecycle: /_scroller refuses ineligible/dirty/pending/owed-hidden/stale states, allows MindBox text, aborted reload leaves Body on next refresh, real command + real tap starts Page once, and next reload returns to Body', async ({
  browser,
  browserName,
}) => {
  const adminSnapshot = await snapshotAccount(ADMIN.uid)
  let settling = false
  const pageErrors: string[] = []
  const isAbort = makeWebKitAbortFilter(browserName, () => settling)
  const ctx = await browser.newContext()
  const page = await ctx.newPage()
  page.on('pageerror', err => void (!isAbort(err) && pageErrors.push(err.message)))

  try {
    // 1. Anonymous view refuses /_scroller with zero invitation written
    await loadAnonymous(page)
    const anonAlert = await page.evaluate(
      () => window._create('/_scroller', { command: true, return_alerts: true }) as string,
    )
    expect(anonAlert).toContain('signed-in notebook')
    expect(await page.evaluate(k => sessionStorage.getItem(k), SCROLLER_INVITE_KEY)).toBeNull()

    // 2. Non-owner signed-in user (ALICE) refuses /_scroller with zero invitation written
    const aliceSnapshot = await snapshotAccount(ALICE.uid)
    const aliceCtx = await browser.newContext()
    const alicePage = await aliceCtx.newPage()
    try {
      await alicePage.goto('/')
      await alicePage.evaluate(secret => {
        localStorage.setItem('mindpage_secret', secret)
        localStorage.setItem('mindpage_kdf', 'off')
      }, secretFor(ALICE, 'alice-scroller-secret'))
      await signIn(alicePage, ALICE, '/')
      await waitForApp(alicePage)
      await expect.poll(() => alicePage.evaluate(() => window._server_confirmed), { timeout: 30_000 }).toBe(true)
      const aliceAlert = await alicePage.evaluate(
        () => window._create('/_scroller', { command: true, return_alerts: true }) as string,
      )
      expect(aliceAlert).toContain('signed-in notebook')
      expect(await alicePage.evaluate(k => sessionStorage.getItem(k), SCROLLER_INVITE_KEY)).toBeNull()
    } finally {
      await aliceCtx.close()
      await cleanupAccount(aliceSnapshot)
    }

    // 3. Owner signed-in personal notebook
    await prepareAdminPersonal(page, '/')
    await expect.poll(() => page.evaluate(() => window.__hiddenAuthoritative), { timeout: 30_000 }).toBe(true)
    await page.evaluate(() => {
      window._create('#sc_note\nhello trial note')
      window._create('#sc_link\n<!--inert-->\n- try `/_scroller` for scdraft\n<!--/inert-->')
    })
    await waitAllSaved(page)

    // 3a. Refused while dirty (unsaved text)
    const dirtyAlert = await page.evaluate(() => {
      const it = window.__items.find(i => i.labelText === '#sc_note') as unknown as { text: string; savedText: string }
      const orig = it.text
      it.text = orig + ' unsaved'
      try {
        return window._create('/_scroller', { command: true, return_alerts: true }) as string
      } finally {
        it.text = orig
      }
    })
    expect(dirtyAlert).toContain('save edits')
    expect(await page.evaluate(k => sessionStorage.getItem(k), SCROLLER_INVITE_KEY)).toBeNull()

    // 3b. Refused while save is pending (hasLocalIntent)
    const pendingAlert = await page.evaluate(() => {
      const it = window.__items.find(i => i.labelText === '#sc_note') as unknown as { saving?: boolean }
      it.saving = true
      try {
        return window._create('/_scroller', { command: true, return_alerts: true }) as string
      } finally {
        it.saving = false
      }
    })
    expect(pendingAlert).toContain('pending saves')
    expect(await page.evaluate(k => sessionStorage.getItem(k), SCROLLER_INVITE_KEY)).toBeNull()

    // 3c. Refused while a push holds reload
    const holdAlert = await page.evaluate(() => {
      const release = (window as unknown as { _hold_reload: (id: string, name: string) => () => void })._hold_reload(
        'push-1',
        'push-1',
      )
      try {
        return window._create('/_scroller', { command: true, return_alerts: true }) as string
      } finally {
        release()
      }
    })
    expect(holdAlert).toContain('pending saves, deletes, commands, or pushes')
    expect(await page.evaluate(k => sessionStorage.getItem(k), SCROLLER_INVITE_KEY)).toBeNull()

    // 3d. Refused when an installed scroller-aware item is outdated (lacks window._scroller?.())
    await page.evaluate(() => void window._create('#todoer\n```js\nfunction old() { return document.body.scrollTop }\n```'))
    await waitAllSaved(page)
    const staleAlert = await page.evaluate(
      () => window._create('/_scroller', { command: true, return_alerts: true }) as string,
    )
    expect(staleAlert).toContain('#todoer')
    expect(await page.evaluate(k => sessionStorage.getItem(k), SCROLLER_INVITE_KEY)).toBeNull()
    await deleteItemAndWait(page, '#todoer')

    // 3e. MindBox holding text no longer blocks /_scroller: a confirmed inline command link runs while
    //     the box holds plain-text 'scdraft' (not stored in the URL hash, so the reload clears the box
    //     to ''); the empty-box check after typed /_scroller is in step 4 below
    const beforeLinkInit = await page.evaluate(() => window._init_time)
    await focusMindbox(page)
    await mindbox(page).fill('scdraft')
    const scLink = page
      .locator('.column:not(.hidden) .super-container:not(.hidden) .vault-result code.command-link[data-command-link="/_scroller"]')
      .first()
    await expect(scLink).toBeVisible({ timeout: 15_000 })
    expect(await mindbox(page).inputValue(), 'premise: MindBox holds query text before command link').toBe('scdraft')

    await scLink.click()
    const modal = page.locator('.background.visible .modal')
    await expect(modal).toBeVisible({ timeout: 5_000 })
    await expect(modal).toContainText('Run this command?')
    settling = true
    await modal.locator('.button.confirm').click()
    const linkChooser = page.locator(`#${SCROLLER_CHOOSER_ID}`)
    await expect(linkChooser, 'confirmed command link with MindBox text opens chooser').toBeVisible({ timeout: 15_000 })
    await linkChooser.locator('[data-scroller-choice="body"]').click()
    await waitForApp(page)
    settling = false
    await expect(linkChooser).toHaveCount(0)
    expect(await page.evaluate(() => window._init_time), 'confirmed command link reloaded document').not.toBe(beforeLinkInit)
    expect(
      await mindbox(page).inputValue(),
      'plain-text query in MindBox is cleared across reload (not stored in URL hash)',
    ).toBe('')
    await expect.poll(() => page.evaluate(() => window._server_confirmed), { timeout: 30_000 }).toBe(true)
    await expect.poll(() => page.evaluate(() => window.__hiddenAuthoritative), { timeout: 30_000 }).toBe(true)

    // 3f. Pending first hidden-store confirmation (hiddenPersistence.owesAny()) refuses /_scroller with
    //     zero item writes issued, no key and no navigation; releasing settles __hiddenSettled(name)
    const scNoteId = await page.evaluate(() => window._item('#sc_note', true)!.saved_id)
    expect(scNoteId, '#sc_note has a saved_id').toBeTruthy()
    const storeName = `global_store_${scNoteId}`
    const beforeHiddenInit = await page.evaluate(() => window._init_time)
    const listenPattern = /Firestore\/Listen\/channel/
    const writePattern = /Firestore\/Write\/channel/
    let itemWritePostsDuringHold = 0
    const onWriteReq = (req: { url: () => string; method: () => string; postData: () => string | null }) => {
      if (req.method() !== 'POST' || !writePattern.test(req.url())) return
      let body = req.postData() ?? ''
      try {
        body = decodeURIComponent(body)
      } catch {}
      if (body.includes('/documents/items/')) itemWritePostsDuringHold++
    }
    let markConfirmHeld!: () => void
    const confirmHeld = new Promise<void>(r => (markConfirmHeld = r))
    let releaseConfirm!: () => void
    const confirmGate = new Promise<void>(r => (releaseConfirm = r))
    let heldConfirmOnce = false
    const holdConfirm = async (route: Route) => {
      const req = route.request()
      if (!heldConfirmOnce && req.method() === 'POST') {
        let body = req.postData() ?? ''
        try {
          body = decodeURIComponent(body)
        } catch {}
        if (body.includes('addTarget') && body.includes('hidden')) {
          heldConfirmOnce = true
          markConfirmHeld()
          await confirmGate
        }
      }
      await route.continue().catch(() => {})
    }
    page.on('request', onWriteReq)
    await page.route(listenPattern, holdConfirm)
    try {
      await page.evaluate(() => {
        const note = window._item('#sc_note', true)!
        ;(note.global_store as Record<string, unknown>)._todoer = { snoozed: Date.now() + 3_600_000 }
      })
      await confirmHeld
      expect(itemWritePostsDuringHold, 'no item write issued while first store confirmation is held').toBe(0)
      await waitAllSaved(page)
      expect(await page.evaluate(n => window.__hiddenSettled(n), storeName), 'hidden store not yet settled').toBe(false)

      const owedAlert = await page.evaluate(
        () => window._create('/_scroller', { command: true, return_alerts: true }) as string,
      )
      expect(owedAlert).toContain('pending saves')
      expect(await page.evaluate(k => sessionStorage.getItem(k), SCROLLER_INVITE_KEY), 'held confirmation wrote no key').toBeNull()
      expect(await page.evaluate(() => window._init_time), 'held confirmation did not navigate').toBe(beforeHiddenInit)
    } finally {
      releaseConfirm()
      page.off('request', onWriteReq)
      await page.unroute(listenPattern, holdConfirm).catch(() => {})
    }
    await expect
      .poll(() => page.evaluate(n => window.__hiddenSettled(n), storeName), {
        timeout: 30_000,
        message: 'first hidden store settled after confirmation released',
      })
      .toBe(true)

    // 4. Real /_scroller command -> chooser outside #sapper -> untrusted click ignored -> cancel yields Body
    await expect.poll(() => page.evaluate(() => window._server_confirmed), { timeout: 30_000 }).toBe(true)
    settling = true
    const chooser = await launchScroller(page)
    const chooserFacts = await page.evaluate(
      ([id, key]) => {
        const el = document.getElementById(id)
        const sapper = document.getElementById('sapper')
        const edge = el?.querySelector<HTMLInputElement>('[data-scroller-opt="hide-top-edge"]')
        const backdrop = el?.querySelector<HTMLInputElement>('[data-scroller-opt="hide-modal-backdrop"]')
        const card = el?.firstElementChild as HTMLElement | null
        const pageBtn = el?.querySelector<HTMLButtonElement>('[data-scroller-choice="page"]')
        // Synthetic click must NOT activate Page
        pageBtn?.click()
        return {
          outsideSapper: !!el && !!sapper && !sapper.contains(el),
          inviteAlreadyRemoved: sessionStorage.getItem(key) === null,
          edgeChecked: edge?.checked ?? null,
          backdropChecked: backdrop?.checked ?? null,
          cardMaxHeight: card?.style.maxHeight ?? null,
          cardOverflow: card?.style.overflow ?? null,
          stillPresentAfterUntrustedClick: !!document.getElementById(id),
        }
      },
      [SCROLLER_CHOOSER_ID, SCROLLER_INVITE_KEY] as const,
    )
    expect(chooserFacts).toEqual({
      outsideSapper: true,
      inviteAlreadyRemoved: true,
      edgeChecked: false,
      backdropChecked: false,
      cardMaxHeight: '100%',
      cardOverflow: 'auto',
      stillPresentAfterUntrustedClick: true,
    })
    await chooser.locator('[data-scroller-choice="body"]').click()
    await waitForApp(page)
    settling = false
    await expect(chooser).toHaveCount(0)
    expect(await mindbox(page).inputValue(), 'typed /_scroller text is cleared across reload').toBe('')
    expect(await page.evaluate(() => [window._scroller_mode, document.documentElement.dataset.scroller ?? null])).toEqual([
      'body',
      null,
    ])

    // 5. Real /_scroller command -> real user click on "Try Page once" -> Page mode -> plain reload -> Body
    await expect.poll(() => page.evaluate(() => window._server_confirmed), { timeout: 30_000 }).toBe(true)
    const consoleLines: string[] = []
    const onConsole = (msg: { text: () => string }) => void consoleLines.push(msg.text())
    page.on('console', onConsole)
    settling = true
    await launchScroller(page)
    await chooser.locator('[data-scroller-choice="page"]').click()
    await waitForApp(page)
    settling = false
    page.off('console', onConsole)
    await expect(chooser).toHaveCount(0)
    expect(
      await page.evaluate(
        key => ({
          mode: window._scroller_mode,
          attr: document.documentElement.dataset.scroller ?? null,
          scrollerIsRoot: window._scroller?.() === document.scrollingElement,
          scrollerIsNotBody: window._scroller?.() !== document.body,
          inviteKey: sessionStorage.getItem(key),
        }),
        SCROLLER_INVITE_KEY,
      ),
    ).toEqual({
      mode: 'page',
      attr: 'page',
      scrollerIsRoot: true,
      scrollerIsNotBody: true,
      inviteKey: null,
    })
    expect(consoleLines.some(line => line.includes('scroller mode: page'))).toBe(true)

    // Plain reload without any test script setting anything -> back to Body automatically, silent in console
    const bodyConsoleLines: string[] = []
    const onBodyConsole = (msg: { text: () => string }) => void bodyConsoleLines.push(msg.text())
    page.on('console', onBodyConsole)
    settling = true
    await page.reload()
    await waitForApp(page)
    settling = false
    page.off('console', onBodyConsole)
    await expect(chooser).toHaveCount(0)
    expect(
      await page.evaluate(() => ({
        mode: window._scroller_mode,
        attr: document.documentElement.dataset.scroller ?? null,
        scrollerIsBody: window._scroller?.() === document.body,
      })),
    ).toEqual({
      mode: 'body',
      attr: null,
      scrollerIsBody: true,
    })
    expect(bodyConsoleLines.some(line => line.includes('scroller mode:'))).toBe(false)

    // 6. Aborted reload (controlled clock + intercepted navigation, lifecycle.spec.ts style):
    //    overlay clears at 20 s, matching invitation is removed, and the next unrelated refresh stays Body
    await expect.poll(() => page.evaluate(() => window._server_confirmed), { timeout: 30_000 }).toBe(true)
    const beforeInit = await page.evaluate(() => window._init_time)
    await page.clock.install()
    const target = page.url().split('#')[0]
    const match = (u: URL) => u.href.split('#')[0] === target
    let hit!: () => void
    const held = new Promise<void>(r => (hit = r))
    let releaseNav!: () => void
    const navDecision = new Promise<void>(r => (releaseNav = r))
    let intercepted = false
    const handler = async (route: Route) => {
      if (!route.request().isNavigationRequest() || intercepted) {
        await route.continue()
        return
      }
      intercepted = true
      hit()
      await navDecision
      await route.abort('aborted').catch(() => {})
      await page.unroute(match, handler).catch(() => {})
    }
    await page.route(match, handler)
    const trigger = page
      .evaluate(() => void setTimeout(() => void window._create('/_scroller', { command: true })))
      .catch(() => {})
    await page.clock.fastForward(10)
    await held
    releaseNav()
    await trigger
    await expect.poll(() => page.evaluate(() => window._init_time), { timeout: 10_000 }).toBe(beforeInit)
    expect(
      await page.evaluate(() => document.querySelector('#sapper > .loading')?.classList.contains('visible')),
      'translucent overlay stands right after aborted reload',
    ).toBe(true)
    const rawWhileHeld = await page.evaluate(k => sessionStorage.getItem(k), SCROLLER_INVITE_KEY)
    expect(rawWhileHeld, 'versioned invitation was written before reload').toBeTruthy()
    expect(JSON.parse(rawWhileHeld!)).toMatchObject({ v: 1, scope: '/' })

    await page.clock.fastForward(21_000)
    expect(
      await page.evaluate(() => document.querySelector('#sapper > .loading')?.classList.contains('visible')),
      'overlay cleared after 20 s fail-safe',
    ).toBe(false)
    expect(
      await page.evaluate(k => sessionStorage.getItem(k), SCROLLER_INVITE_KEY),
      'matching invitation removed by 20 s fail-safe',
    ).toBeNull()

    // Unrelated refresh after aborted reload: NO chooser, stays Body
    settling = true
    await page.reload()
    await waitForApp(page)
    settling = false
    await expect(page.locator(`#${SCROLLER_CHOOSER_ID}`)).toHaveCount(0)
    expect(await page.evaluate(() => [window._scroller_mode, document.documentElement.dataset.scroller ?? null])).toEqual([
      'body',
      null,
    ])
    expect(pageErrors, 'no unexpected pageerrors').toEqual([])
  } finally {
    await ctx.close()
    await cleanupAccount(adminSnapshot)
  }
})

test('tasks fixture (Body -> Page -> Body): physical scroll owner, 250 ms save, no false reader input, Up/Down/Back/Forward at zoom 0.85, real todoer growth & shrink without hold or body write, loader, modal backdrop option, and Body hold on return', async ({
  browser,
  browserName,
}) => {
  const adminSnapshot = await snapshotAccount(ADMIN.uid)
  let settling = false
  const pageErrors: string[] = []
  const isAbort = makeWebKitAbortFilter(browserName, () => settling)
  const ctx = await browser.newContext()
  const page = await ctx.newPage()
  page.on('pageerror', err => void (!isAbort(err) && pageErrors.push(err.message)))

  try {
    await prepareAdminPersonal(page, '/')
    expect(await install(page, 'todoer'), '/_install todoer').toBeNull()
    await waitAllSaved(page)
    settling = true
    await page.reload()
    await waitForApp(page)
    settling = false
    await expect.poll(() => page.evaluate(() => window._server_confirmed), { timeout: 30_000 }).toBe(true)
    await expect.poll(() => page.evaluate(() => window.__hiddenAuthoritative), { timeout: 30_000 }).toBe(true)

    await page.evaluate(() => (window._item('#todoer') as unknown as { eval: (s: string) => void }).eval('create_pinned_item()'))
    await expect.poll(() => page.locator('.todoer-widget').count(), { timeout: 30_000 }).toBe(2)
    await page.evaluate(() => {
      const pin = (window as any).__items.find((i: any) => i.tags?.includes('#pin') && /todoer_widget\(\)/.test(i.text ?? ''))
      if (pin) {
        ;(window._item('id:' + pin.id, true) as any).write(
          '#_pin \n<<todoer_widget()>>\n<<todoer_widget({delegated: true})>>\n<<todoer_widget({snoozed: true, scored: true})>>\n#_todoer',
          '',
          { skip_save: false },
        )
      }
    })
    await expect.poll(() => page.locator('.todoer-widget').count(), { timeout: 30_000 }).toBe(3)
    await waitAllSaved(page)

    // Create standing todos, a toggleable extra note, and enough tall notes below #_pin so #tr_ref
    // sits comfortably visible while #_pin's .todoer-widget is wholly above the viewport
    const filler = Array.from({ length: 16 }, (_, i) => {
      const idx = 16 - i
      const lines = Array.from({ length: 6 }, (_, l) => `Line ${l + 1} of filler note ${idx} for scrolling.`).join('\n')
      return `#tr_fill_${idx}\n${lines}`
    })
    const notes = [
      ...filler.slice(0, 8),
      '#tr_ref\nReference line below todo list for anchoring stability check.\nSecond line of reference note.\nThird line of reference note.',
      ...filler.slice(8),
      '#tr_d\n#todo fourth standing todo item',
      '#tr_c\n#todo third standing todo item',
      '#tr_b 10p\n#todo second standing todo item',
      '#tr_a 2p\n#todo first standing todo item',
      '#tr_extra\n#note extra toggleable item',
    ]
    await page.evaluate(async texts => {
      for (const t of texts) {
        window._create(t)
        await new Promise(r => setTimeout(r, 5))
      }
    }, notes)
    await waitAllSaved(page)

    // Ensure all items are visible (click "Show more" if needed so #tr_ref is mounted)
    await revealAllItems(page)
    await expect(page.locator('.todoer-widget').first().locator('.list > .list-item-container')).toHaveCount(4, {
      timeout: 30_000,
    })

    // ---- Phase 1: Body baseline ---------------------------------------------------------------
    const bodyBase = await page.evaluate(() => {
      const header = document.querySelector<HTMLElement>('.header')!
      const loading = document.querySelector<HTMLElement>('#sapper > .loading')!
      window._scroll_to(header.offsetTop + 350)
      return {
        mode: window._scroller_mode,
        isBody: window._scroller?.() === document.body,
        bodyTop: document.body.scrollTop,
        winY: window.scrollY,
        loadingPos: getComputedStyle(loading).position,
      }
    })
    expect(bodyBase.mode).toBe('body')
    expect(bodyBase.isBody).toBe(true)
    expect(bodyBase.bodyTop).toBeGreaterThan(300)
    expect(bodyBase.winY).toBe(0)
    expect(bodyBase.loadingPos).toBe('absolute')

    // ---- Phase 2: Enter Page mode via real /_scroller + backdrop option + real tap ------------
    settling = true
    const chooser = await launchScroller(page)
    await chooser.locator('[data-scroller-opt="hide-modal-backdrop"]').check()
    await chooser.locator('[data-scroller-choice="page"]').click()
    await waitForApp(page)
    settling = false
    await expect(chooser).toHaveCount(0)
    await expect.poll(() => page.evaluate(() => window._server_confirmed), { timeout: 30_000 }).toBe(true)
    await expect(page.locator('.todoer-widget').first().locator('.list > .list-item-container')).toHaveCount(4, {
      timeout: 30_000,
    })
    // Reveal all items in this fresh document too
    await revealAllItems(page)

    // 2a. Physical scroll owner verified independently of window._scroller() + retained heights + fixed loader
    const pageOwner = await page.evaluate(() => {
      const header = document.querySelector<HTMLElement>('.header')!
      const targetY = header.offsetTop + 450
      window._scroll_to(targetY)
      const loading = document.querySelector<HTMLElement>('#sapper > .loading')!
      const htmlStyle = getComputedStyle(document.documentElement)
      const bodyStyle = getComputedStyle(document.body)
      return {
        mode: window._scroller_mode,
        attr: document.documentElement.dataset.scroller ?? null,
        edgeAttr: document.documentElement.dataset.scrollerHideEdge ?? null,
        backdropAttr: document.documentElement.dataset.scrollerHideBackdrop ?? null,
        winY: window.scrollY,
        rootTop: document.scrollingElement?.scrollTop ?? -1,
        bodyTop: document.body.scrollTop,
        targetY,
        htmlOverflowY: htmlStyle.overflowY,
        bodyOverflowX: bodyStyle.overflowX,
        bodyOverflowY: bodyStyle.overflowY,
        bodyOffsetHeight: document.body.offsetHeight,
        innerHeight: window.innerHeight,
        loadingPos: getComputedStyle(loading).position,
        loadingTop: loading.getBoundingClientRect().top,
      }
    })
    expect(pageOwner.mode).toBe('page')
    expect(pageOwner.attr).toBe('page')
    expect(pageOwner.edgeAttr).toBeNull()
    expect(pageOwner.backdropAttr).toBe('1')
    expect(Math.abs(pageOwner.winY - pageOwner.targetY)).toBeLessThanOrEqual(2)
    expect(Math.abs(pageOwner.rootTop - pageOwner.winY)).toBeLessThanOrEqual(1)
    expect(pageOwner.bodyTop, 'body.scrollTop stays 0 in Page mode').toBe(0)
    expect(pageOwner.htmlOverflowY).toBe('auto')
    expect([pageOwner.bodyOverflowX, pageOwner.bodyOverflowY]).toEqual(['visible', 'visible'])
    expect(pageOwner.bodyOffsetHeight, 'retained-height body equals innerHeight').toBe(pageOwner.innerHeight)
    expect(pageOwner.loadingPos, 'loader fixed to viewport in Page mode').toBe('fixed')
    expect(pageOwner.loadingTop).toBe(0)

    // 2b. Saved position after the 250 ms write
    await expect
      .poll(
        () =>
          page.evaluate(() =>
            typeof history.state?.scrollPosition === 'number'
              ? Math.abs(history.state.scrollPosition - window.scrollY)
              : 9999,
          ),
        { timeout: 5_000, message: '250 ms history write matches window.scrollY' },
      )
      .toBeLessThanOrEqual(2)

    // 2c. Dialog with hideModalBackdrop option on: closed display:none (editor .backdrop intact),
    //     open display:flex + focus + blocks clicks underneath + cancel returns display:none + reopen works
    const closedModal = await page.evaluate(() => {
      const bg = document.querySelector<HTMLElement>('.background')!
      const edBackdrop = document.querySelector<HTMLElement>('.editor .backdrop')!
      return {
        bgDisplay: getComputedStyle(bg).display,
        edBackdropDisplay: getComputedStyle(edBackdrop).display,
      }
    })
    expect(closedModal.bgDisplay).toBe('none')
    expect(closedModal.edBackdropDisplay).not.toBe('none')

    const promptPromise = page.evaluate(() =>
      (window as unknown as { _modal_prompt: (msg: string) => Promise<unknown> })._modal_prompt('Trial prompt'),
    )
    const modalInput = page.locator('#modal-input')
    await expect(modalInput).toBeVisible({ timeout: 10_000 })
    await expect
      .poll(() => page.evaluate(() => document.activeElement?.id ?? null), { timeout: 5_000 })
      .toBe('modal-input')
    const openModalFacts = await page.evaluate(() => {
      const bg = document.querySelector<HTMLElement>('.background')!
      const hit = document.elementFromPoint(12, 12)
      return {
        display: getComputedStyle(bg).display,
        visibility: getComputedStyle(bg).visibility,
        blocksUnderneath: hit === bg || bg.contains(hit),
      }
    })
    expect(openModalFacts).toEqual({ display: 'flex', visibility: 'visible', blocksUnderneath: true })
    await page.locator('.modal .button.cancel').click()
    await promptPromise
    await expect
      .poll(() => page.evaluate(() => getComputedStyle(document.querySelector<HTMLElement>('.background')!).display), {
        timeout: 5_000,
      })
      .toBe('none')

    // Reopen dialog after cancel
    const confirmPromise = page.evaluate(() =>
      (window as unknown as { _modal_confirm: (msg: string) => Promise<unknown> })._modal_confirm('Reopened dialog'),
    )
    await expect(page.locator('.modal')).toContainText('Reopened dialog')
    expect(await page.evaluate(() => getComputedStyle(document.querySelector<HTMLElement>('.background')!).display)).toBe(
      'flex',
    )
    await page.locator('.modal .button.confirm').click()
    expect(await confirmPromise).toBe(true)
    await expect
      .poll(() => page.evaluate(() => getComputedStyle(document.querySelector<HTMLElement>('.background')!).display), {
        timeout: 5_000,
      })
      .toBe('none')

    // 2d. Real todo list grown and shrunk above visible line #tr_ref at rest:
    //     immediate membership + height change, NO hold, NO body write, NO false reader input,
    //     stable line through deferred frames, and 250 ms history write tracks the adjustment
    const refPos = await page.evaluate(() => {
      const refItem = window._item('#tr_ref', true)
      const refEl = refItem?.elem
      const widget = document.querySelector<HTMLElement>('.column:not(.hidden) .super-container:not(.hidden) .todoer-widget')
      if (!refEl || !widget) return null
      // Scroll so #tr_ref is near 260 px from viewport top and widget is wholly above viewport
      const targetY = Math.max(0, refEl.offsetTop - 260)
      window._scroll_to(targetY)
      return {
        widgetBottom: widget.getBoundingClientRect().bottom,
        refTop: refEl.getBoundingClientRect().top,
        winY: window.scrollY,
      }
    })
    expect(refPos, 'reference item and todoer widget positioned').toBeTruthy()
    expect(refPos!.widgetBottom, 'todoer widget wholly above viewport').toBeLessThan(-20)
    expect(refPos!.refTop, '#tr_ref visible inside viewport').toBeGreaterThan(80)

    await page.waitForTimeout(600) // ensure lastReaderScrollTime is stale (> 250 ms) and history settled

    const snap = () =>
      page.evaluate(async () => {
        for (let i = 0; i < 5; i++) await new Promise(r => requestAnimationFrame(r))
        const refEl = window._item('#tr_ref', true)!.elem!
        const widget = document.querySelector<HTMLElement>('.column:not(.hidden) .super-container:not(.hidden) .todoer-widget')!
        return {
          rows: widget.querySelectorAll('.list > .list-item-container').length,
          widgetH: widget.getBoundingClientRect().height,
          held: widget.hasAttribute('data-height-held'),
          hasReaderWatch: !!(window as unknown as { _todoer_reader?: unknown })._todoer_reader,
          refTop: refEl.getBoundingClientRect().top,
          refOffsetTop: refEl.offsetTop,
          winY: window.scrollY,
          bodyTop: document.body.scrollTop,
          readerSeq: window._reader_scroll_seq,
          readerTime: window._last_reader_scroll_time,
          savedScroll: history.state?.scrollPosition ?? null,
        }
      })

    const beforeGrow = await snap()
    expect(beforeGrow.rows).toBe(4)
    expect(beforeGrow.held).toBe(false)
    expect(beforeGrow.hasReaderWatch, 'no Body _todoer_reader watch installed in Page mode').toBe(false)
    expect(beforeGrow.bodyTop).toBe(0)
    expect(typeof beforeGrow.readerSeq, '_reader_scroll_seq getter returns a number').toBe('number')
    expect(typeof beforeGrow.readerTime, '_last_reader_scroll_time getter returns a number').toBe('number')
    expect(Number.isFinite(beforeGrow.readerSeq)).toBe(true)
    expect(Number.isFinite(beforeGrow.readerTime)).toBe(true)

    // Grow real todo list by 1 row above #tr_ref
    await page.evaluate(() => void window._item('#tr_extra', true)?.write('#tr_extra\n#todo extra toggleable item', ''))
    await expect(page.locator('.todoer-widget').first().locator('.list > .list-item-container')).toHaveCount(5, {
      timeout: 15_000,
    })
    const growImmediate = await snap()
    await page.waitForTimeout(350) // allow deferred frames & 250 ms history write
    const growSettled = await snap()

    const growDelta = growSettled.widgetH - beforeGrow.widgetH
    const growShift = growSettled.refOffsetTop - beforeGrow.refOffsetTop
    console.log(
      `[scroller_trial ${browserName}] grow: dH=${growDelta.toFixed(1)} dOff=${growShift.toFixed(1)} refTop=${beforeGrow.refTop.toFixed(1)}->${growImmediate.refTop.toFixed(1)}->${growSettled.refTop.toFixed(1)} winY=${beforeGrow.winY.toFixed(1)}->${growImmediate.winY.toFixed(1)}->${growSettled.winY.toFixed(1)}`,
    )
    expect(growDelta, 'widget grew immediately without hold').toBeGreaterThan(15)
    expect(growShift, 'layout above #tr_ref grew by at least widget growth').toBeGreaterThanOrEqual(growDelta - 1)
    expect(growImmediate.widgetH).toBe(growSettled.widgetH)
    expect([growImmediate.held, growSettled.held]).toEqual([false, false])
    expect([growImmediate.hasReaderWatch, growSettled.hasReaderWatch]).toEqual([false, false])
    expect([growImmediate.bodyTop, growSettled.bodyTop]).toEqual([0, 0])
    expect(Math.abs(growSettled.refTop - beforeGrow.refTop), `${browserName}: #tr_ref stayed steady on grow`).toBeLessThanOrEqual(1.5)
    expect(Math.abs(growSettled.winY - beforeGrow.winY - growShift), `${browserName}: window.scrollY absorbed layout shift on grow`).toBeLessThanOrEqual(2)
    expect(growSettled.readerSeq, 'no false readerScrollSeq increment on native grow adjustment').toBe(beforeGrow.readerSeq)
    expect(growSettled.readerTime, 'no false lastReaderScrollTime bump on native grow adjustment').toBe(beforeGrow.readerTime)
    expect(Math.abs((growSettled.savedScroll ?? -9999) - growSettled.winY), '250 ms history write recorded anchored scrollY').toBeLessThanOrEqual(2)

    // Shrink real todo list back by 1 row above #tr_ref
    await page.evaluate(() => void window._item('#tr_extra', true)?.write('#tr_extra\n#note extra toggleable item', ''))
    await expect(page.locator('.todoer-widget').first().locator('.list > .list-item-container')).toHaveCount(4, {
      timeout: 15_000,
    })
    const shrinkImmediate = await snap()
    await page.waitForTimeout(350)
    const shrinkSettled = await snap()

    const shrinkShift = growSettled.refOffsetTop - shrinkSettled.refOffsetTop
    console.log(
      `[scroller_trial ${browserName}] shrink: dH=${(shrinkSettled.widgetH - growSettled.widgetH).toFixed(1)} dOff=${(-shrinkShift).toFixed(1)} refTop=${growSettled.refTop.toFixed(1)}->${shrinkImmediate.refTop.toFixed(1)}->${shrinkSettled.refTop.toFixed(1)} winY=${growSettled.winY.toFixed(1)}->${shrinkImmediate.winY.toFixed(1)}->${shrinkSettled.winY.toFixed(1)}`,
    )
    expect(Math.abs(shrinkSettled.widgetH - beforeGrow.widgetH), 'widget shrunk immediately without hold').toBeLessThanOrEqual(1)
    expect(shrinkShift, 'layout above #tr_ref shrunk by at least widget shrink').toBeGreaterThanOrEqual(growDelta - 1)
    expect(shrinkImmediate.widgetH).toBe(shrinkSettled.widgetH)
    expect([shrinkImmediate.held, shrinkSettled.held]).toEqual([false, false])
    expect([shrinkImmediate.hasReaderWatch, shrinkSettled.hasReaderWatch]).toEqual([false, false])
    expect([shrinkImmediate.bodyTop, shrinkSettled.bodyTop]).toEqual([0, 0])
    expect(Math.abs(shrinkSettled.refTop - growSettled.refTop), `${browserName}: #tr_ref stayed steady on shrink`).toBeLessThanOrEqual(1.5)
    expect(Math.abs(growSettled.winY - shrinkSettled.winY - shrinkShift), `${browserName}: window.scrollY absorbed layout shift on shrink`).toBeLessThanOrEqual(2)
    expect(shrinkSettled.readerSeq, 'no false readerScrollSeq increment on native shrink adjustment').toBe(beforeGrow.readerSeq)
    expect(shrinkSettled.readerTime, 'no false lastReaderScrollTime bump on native shrink adjustment').toBe(beforeGrow.readerTime)

    await waitAllSaved(page)

    // 2e. Up and Down, Back and Forward at zoom 0.85
    await page.evaluate(() => void window._create('/_zoom 0.85', { command: true }))
    await expect(page.locator('.items.zoomed')).toHaveCount(1, { timeout: 10_000 })
    const zoomScrolledY = await page.evaluate(() => {
      const header = document.querySelector<HTMLElement>('.header')!
      const headerTop = header.offsetTop * 0.85
      const y = Math.round(headerTop + 420)
      window._scroll_to(y)
      return { headerTop, y }
    })
    await expect
      .poll(
        () =>
          page.evaluate(() =>
            typeof history.state?.scrollPosition === 'number'
              ? Math.abs(history.state.scrollPosition - window.scrollY)
              : 9999,
          ),
        { timeout: 5_000, message: '250 ms history write landed at zoom 0.85' },
      )
      .toBeLessThanOrEqual(2)
    const beforeUp = await page.evaluate(() => ({
      winY: window.scrollY,
      bodyTop: document.body.scrollTop,
      saved: history.state?.scrollPosition ?? null,
      readerSeq: window._reader_scroll_seq,
      readerTime: window._last_reader_scroll_time,
    }))
    expect(beforeUp.bodyTop).toBe(0)
    expect(Math.abs((beforeUp.saved ?? 0) - beforeUp.winY)).toBeLessThanOrEqual(2)
    expect(typeof beforeUp.readerSeq, 'numeric _reader_scroll_seq before Up').toBe('number')
    expect(typeof beforeUp.readerTime, 'numeric _last_reader_scroll_time before Up').toBe('number')
    await page.waitForTimeout(10) // guarantee Date.now() strictly advances on Up

    await page.keyboard.press('Control+Alt+ArrowUp')
    await expect
      .poll(() => page.evaluate(ht => Math.abs(window.scrollY - ht), zoomScrolledY.headerTop), { timeout: 5_000 })
      .toBeLessThanOrEqual(3)
    const afterUp = await page.evaluate(() => ({
      bodyTop: document.body.scrollTop,
      scrolledToTop: !!history.state?.scrolledToTop,
      readerSeq: window._reader_scroll_seq,
      readerTime: window._last_reader_scroll_time,
    }))
    expect([afterUp.bodyTop, afterUp.scrolledToTop]).toEqual([0, true])
    expect(typeof afterUp.readerSeq).toBe('number')
    expect(typeof afterUp.readerTime).toBe('number')
    expect(afterUp.readerSeq, 'Up advances _reader_scroll_seq').toBeGreaterThan(beforeUp.readerSeq as number)
    expect(afterUp.readerTime, 'Up advances _last_reader_scroll_time').toBeGreaterThan(beforeUp.readerTime as number)

    await page.keyboard.press('Control+Alt+ArrowDown')
    await expect
      .poll(() => page.evaluate(y => Math.abs(window.scrollY - y), beforeUp.winY), { timeout: 5_000 })
      .toBeLessThanOrEqual(3)
    expect(await page.evaluate(() => document.body.scrollTop)).toBe(0)

    await page.evaluate(() => history.forward())
    await expect
      .poll(() => page.evaluate(ht => Math.abs(window.scrollY - ht), zoomScrolledY.headerTop), { timeout: 5_000 })
      .toBeLessThanOrEqual(3)

    await page.evaluate(() => history.back())
    await expect
      .poll(() => page.evaluate(y => Math.abs(window.scrollY - y), beforeUp.winY), { timeout: 5_000 })
      .toBeLessThanOrEqual(3)

    await page.evaluate(() => void window._create('/_zoom', { command: true }))
    await expect
      .poll(
        () =>
          page.evaluate(() => parseFloat(getComputedStyle(document.querySelector<HTMLElement>('.items')!).zoom) || 1),
        { timeout: 10_000 },
      )
      .toBe(1)

    // 2f. Page-layout delegated fixed order & countdown (#tr_a timed, #tr_b clockless -> run promotes, stop returns)
    const [trAId, trBId] = await page.evaluate(() => [
      window._item('#tr_a', true)?.saved_id ?? null,
      window._item('#tr_b', true)?.saved_id ?? null,
    ])
    expect([trAId, trBId].every(Boolean)).toBe(true)
    const pageNow = Date.now()
    const delOrderPage = () =>
      page.evaluate(() =>
        [...document.querySelectorAll('.todoer-widget')[1]!.querySelectorAll('.list > .list-item-container[data-id]')].map(
          el => window._item(el.getAttribute('data-id')!, true)?.name ?? null,
        ),
      )
    const setSt = (doc: string, sid: string, st: Record<string, unknown> | null) =>
      writeStore(doc, `global_store_${sid}`, st ? { _agent: { state: st } } : {}, ADMIN, ADMIN_SECRET)
    await setSt('e2e-scroller-tr-a', trAId!, { held: 'agent', reason: 'delegated', epoch: 1, rev: 1, updated: pageNow - 300_000, wake: pageNow + 1_800_000 })
    await setSt('e2e-scroller-tr-b', trBId!, { held: 'agent', reason: 'delegated', epoch: 1, rev: 1, updated: pageNow - 60_000 })
    await expect.poll(delOrderPage, { timeout: 30_000 }).toEqual(['#tr_a', '#tr_b'])
    const pageMark = await page.evaluate(() => {
      const m = document.querySelectorAll('.todoer-widget')[1]!.querySelector('.list-item-container mark.age.wake') as HTMLElement | null
      const wl = m?.querySelector('.wake-left') as HTMLElement | null
      return m && wl ? [window._scroller_mode, m.textContent, parseFloat(getComputedStyle(wl, '::before').width) > 0] : null
    })
    expect(pageMark, 'Page countdown & clock').toEqual(['page', '5m 30m', true])
    await page.evaluate(() => void ((window._item('#tr_b', true) as any).running = true))
    await expect.poll(delOrderPage, { timeout: 10_000 }).toEqual(['#tr_b', '#tr_a'])
    await page.evaluate(() => void ((window._item('#tr_b', true) as any).running = false))
    await expect.poll(delOrderPage, { timeout: 10_000 }).toEqual(['#tr_a', '#tr_b'])
    await setSt('e2e-scroller-tr-b', trBId!, { held: 'agent', reason: 'delegated', epoch: 1, rev: 2, updated: pageNow - 60_000, fresh_at: pageNow })
    await expect.poll(delOrderPage, { message: 'Page fresh_at promotes clockless #tr_b above timed #tr_a', timeout: 15_000 }).toEqual(['#tr_b', '#tr_a'])
    expect(await page.evaluate(() => window._scroller_mode), 'Page mode active for fresh delegation').toBe('page')
    await setSt('e2e-scroller-tr-b', trBId!, { held: 'agent', reason: 'delegated', epoch: 1, rev: 3, updated: pageNow - 60_000, fresh_at: null })
    await expect.poll(delOrderPage, { message: 'clearing Page fresh_at returns timed #tr_a first', timeout: 15_000 }).toEqual(['#tr_a', '#tr_b'])
    await setSt('e2e-scroller-tr-b', trBId!, { held: 'agent', reason: 'delegated', epoch: 1, rev: 4, updated: pageNow - 60_000, fresh_at: null, turn_open: true })
    await expect.poll(delOrderPage, { message: 'Page turn_open promotes clockless #tr_b above timed #tr_a', timeout: 15_000 }).toEqual(['#tr_b', '#tr_a'])
    await setSt('e2e-scroller-tr-b', trBId!, { held: 'agent', reason: 'delegated', epoch: 1, rev: 5, updated: pageNow - 60_000, fresh_at: null, turn_open: null })
    await expect.poll(delOrderPage, { message: 'clearing Page turn_open returns timed #tr_a first', timeout: 15_000 }).toEqual(['#tr_a', '#tr_b'])
    // 2g. Page-layout scored snoozed order (tomorrow 10:00 #tr_a 2p vs 16:00 #tr_b 10p -> B then A, j/k walk)
    const scoredOrderPage = () =>
      page.evaluate(() =>
        [...document.querySelectorAll('.todoer-widget')[2]!.querySelectorAll('.list > .list-item-container[data-id]')].map(
          el => window._item(el.getAttribute('data-id')!, true)?.name ?? null,
        ),
      )
    const [snzA, snzB] = await page.evaluate(() => {
      const d = new Date()
      d.setDate(d.getDate() + 1)
      d.setMinutes(0, 0, 0)
      d.setHours(10)
      const a = d.getTime()
      d.setHours(16)
      return [a, d.getTime()]
    })
    await writeStore('e2e-scroller-tr-a', `global_store_${trAId}`, { _todoer: { snoozed: snzA, snooze_count: 1 } }, ADMIN, ADMIN_SECRET)
    await writeStore('e2e-scroller-tr-b', `global_store_${trBId}`, { _todoer: { snoozed: snzB, snooze_count: 1 } }, ADMIN, ADMIN_SECRET)
    await expect.poll(scoredOrderPage, { timeout: 30_000 }).toEqual(['#tr_b', '#tr_a'])
    expect(await page.evaluate(() => window._scroller_mode), 'Page mode active for scored snoozed order').toBe('page')
    await page.evaluate(() => {
      ;(window as any).MindBox.set('#tr_b')
      ;(document.activeElement as HTMLElement | null)?.blur?.()
    })
    await expect.poll(() => page.evaluate(() => document.querySelector('.container.target')?.getAttribute('data-item-id') === window._item('#tr_b', true)?.id), { timeout: 5_000 }).toBe(true)
    await page.keyboard.press('j')
    await expect.poll(() => mindbox(page).inputValue(), { message: 'j walks from 10p #tr_b to 2p #tr_a', timeout: 5_000 }).toBe('#tr_a')
    await page.keyboard.press('k')
    await expect.poll(() => mindbox(page).inputValue(), { message: 'k walks back from #tr_a to #tr_b', timeout: 5_000 }).toBe('#tr_b')
    await page.evaluate(() => {
      ;(window._item('#tr_a', true) as any).write('#tr_a #decision\n#todo first standing todo item', '')
    })
    await expect.poll(scoredOrderPage, { message: 'Page decision #tr_a moves ahead of 10p #tr_b', timeout: 15_000 }).toEqual(['#tr_a', '#tr_b'])
    expect(await mindbox(page).inputValue(), '#tr_b stays selected after #tr_a reorder').toBe('#tr_b')
    // Page-layout stake mark while snoozed, same-day decision reorder, retained selection, and j/k walk
    expect(await page.evaluate(() => window._scroller_mode), 'Page mode still active for snoozed decision stake').toBe('page')
    const snzScoredPage = page.locator('.todoer-widget').nth(2)
    await page.evaluate(() => {
      ;(window._item('#tr_a', true) as any).write('#tr_a (stake:0.20) #decision\n#todo first standing todo item', '')
      ;(window._item('#tr_b', true) as any).write('#tr_b (stake:0.85) #decision\n#todo second standing todo item', '')
    })
    await expect.poll(scoredOrderPage, { message: 'Page 0.85 stake #tr_b moves ahead of 0.20 stake #tr_a while snoozed', timeout: 15_000 }).toEqual(['#tr_b', '#tr_a'])
    const snzPillB = snzScoredPage.locator('.list-item-container', { hasText: '#tr_b' }).locator('mark.score.decision')
    const snzPillA = snzScoredPage.locator('.list-item-container', { hasText: '#tr_a' }).locator('mark.score.decision')
    await expect(snzPillB, 'snoozed Page #tr_b shows 0.85 stake pill').toBeVisible()
    await expect(snzPillB).toHaveText('0.85')
    await expect(snzPillB).toHaveAttribute('title', 'Decision stake 0.85 points')
    await expect(snzPillB).toHaveAccessibleName('Decision stake 0.85 points')
    await expect(snzPillA, 'snoozed Page #tr_a shows 0.20 stake pill').toBeVisible()
    await expect(snzPillA).toHaveText('0.20')
    await expect(snzPillA).toHaveAttribute('title', 'Decision stake 0.20 points')
    await expect(snzPillA).toHaveAccessibleName('Decision stake 0.20 points')
    expect(await mindbox(page).inputValue(), '#tr_b stays selected after snoozed stake reorder in Page layout').toBe('#tr_b')
    await page.keyboard.press('j')
    await expect.poll(() => mindbox(page).inputValue(), { message: 'j walks from 0.85 #tr_b to 0.20 #tr_a in Page layout', timeout: 5_000 }).toBe('#tr_a')
    await page.keyboard.press('k')
    await expect.poll(() => mindbox(page).inputValue(), { message: 'k walks back from 0.20 #tr_a to 0.85 #tr_b in Page layout', timeout: 5_000 }).toBe('#tr_b')
    await page.evaluate(() => {
      ;(window._item('#tr_a', true) as any).write('#tr_a (stake:1.20) #decision\n#todo first standing todo item', '')
    })
    await expect.poll(scoredOrderPage, { message: 'Page 1.20 stake #tr_a reverses 0.85 #tr_b while snoozed', timeout: 15_000 }).toEqual(['#tr_a', '#tr_b'])
    await expect(snzPillA).toHaveText('1.20')
    await expect(snzPillA).toHaveAccessibleName('Decision stake 1.20 points')
    expect(await mindbox(page).inputValue(), '#tr_b stays selected after #tr_a stake overtakes it').toBe('#tr_b')
    await page.keyboard.press('k')
    await expect.poll(() => mindbox(page).inputValue(), { message: 'k walks from #tr_b up to newly first 1.20 #tr_a', timeout: 5_000 }).toBe('#tr_a')
    await page.keyboard.press('j')
    await expect.poll(() => mindbox(page).inputValue(), { message: 'j walks back from 1.20 #tr_a to 0.85 #tr_b', timeout: 5_000 }).toBe('#tr_b')
    await page.evaluate(() => {
      ;(window._item('#tr_a', true) as any).write('#tr_a #decision\n#todo first standing todo item', '')
    })
    await expect.poll(scoredOrderPage, { message: 'bare #tr_a drops behind 0.85 #tr_b while snoozed', timeout: 15_000 }).toEqual(['#tr_b', '#tr_a'])
    // Page-layout stake+odds marks while snoozed, reorder by odds alone, retained selection, and j/k walk
    expect(await page.evaluate(() => window._scroller_mode), 'Page mode still active for snoozed decision odds').toBe('page')
    await page.evaluate(() => {
      ;(window._item('#tr_a', true) as any).write('#tr_a (stake:0.49,odds:14%) #decision\n#todo first standing todo item', '')
      ;(window._item('#tr_b', true) as any).write('#tr_b (stake:0.49,odds:80%) #decision\n#todo second standing todo item', '')
    })
    await expect.poll(scoredOrderPage, { message: 'Page 0.49@80% #tr_b leads 0.49@14% #tr_a while snoozed', timeout: 15_000 }).toEqual(['#tr_b', '#tr_a'])
    const snzRowB = snzScoredPage.locator('.list-item-container', { hasText: '#tr_b' })
    const snzRowA = snzScoredPage.locator('.list-item-container', { hasText: '#tr_a' })
    await expect(snzRowB.locator('mark.score'), 'snoozed Page #tr_b shows stake and odds marks').toHaveCount(2)
    await expect(snzRowA.locator('mark.score'), 'snoozed Page #tr_a shows stake and odds marks').toHaveCount(2)
    const snzOddsB = snzRowB.locator('mark.score:not(.decision)')
    const snzOddsA = snzRowA.locator('mark.score:not(.decision)')
    await expect(snzPillB).toHaveText('0.49')
    await expect(snzPillB).toHaveAccessibleName('Decision stake 0.49 points')
    await expect(snzOddsB, 'snoozed Page #tr_b shows 80% odds pill').toBeVisible()
    await expect(snzOddsB).toHaveText('80%')
    await expect(snzOddsB).toHaveAttribute('title', '80 percent chance of coming up')
    await expect(snzOddsB).toHaveAccessibleName('80 percent chance of coming up')
    await expect(snzPillA).toHaveText('0.49')
    await expect(snzPillA).toHaveAccessibleName('Decision stake 0.49 points')
    await expect(snzOddsA, 'snoozed Page #tr_a shows 14% odds pill').toBeVisible()
    await expect(snzOddsA).toHaveText('14%')
    await expect(snzOddsA).toHaveAttribute('title', '14 percent chance of coming up')
    await expect(snzOddsA).toHaveAccessibleName('14 percent chance of coming up')
    expect(await mindbox(page).inputValue(), '#tr_b stays selected with snoozed odds marks in Page layout').toBe('#tr_b')
    // Reorder by editing odds alone on #tr_b (80% -> 10%)
    await page.evaluate(() => {
      ;(window._item('#tr_b', true) as any).write('#tr_b (stake:0.49,odds:10%) #decision\n#todo second standing todo item', '')
    })
    await expect.poll(scoredOrderPage, { message: 'Page 0.49@14% #tr_a overtakes 0.49@10% #tr_b after odds edit while snoozed', timeout: 15_000 }).toEqual(['#tr_a', '#tr_b'])
    await expect(snzOddsB).toHaveText('10%')
    await expect(snzOddsB).toHaveAttribute('title', '10 percent chance of coming up')
    await expect(snzOddsB).toHaveAccessibleName('10 percent chance of coming up')
    expect(await mindbox(page).inputValue(), '#tr_b stays selected after odds reorder in Page layout').toBe('#tr_b')
    await page.keyboard.press('k')
    await expect.poll(() => mindbox(page).inputValue(), { message: 'k walks from #tr_b up to 0.49@14% #tr_a in Page layout', timeout: 5_000 }).toBe('#tr_a')
    await page.keyboard.press('j')
    await expect.poll(() => mindbox(page).inputValue(), { message: 'j walks back from 0.49@14% #tr_a to 0.49@10% #tr_b in Page layout', timeout: 5_000 }).toBe('#tr_b')
    // Removing odds drops the second mark on #tr_b; restore bare #tr_a for main-list glyph check
    await page.evaluate(() => {
      ;(window._item('#tr_b', true) as any).write('#tr_b (stake:0.49) #decision\n#todo second standing todo item', '')
      ;(window._item('#tr_a', true) as any).write('#tr_a #decision\n#todo first standing todo item', '')
    })
    await expect.poll(scoredOrderPage, { message: 'Page #tr_b without odds leads bare #tr_a while snoozed', timeout: 15_000 }).toEqual(['#tr_b', '#tr_a'])
    await expect(snzRowB.locator('mark.score'), 'removing odds leaves only the stake mark on #tr_b').toHaveCount(1)
    await expect(snzRowA.locator('mark.score'), 'bare #tr_a has only the fork mark').toHaveCount(1)
    expect(await mindbox(page).inputValue(), '#tr_b stays selected after removing odds in Page layout').toBe('#tr_b')
    await page.keyboard.press('j')
    await expect.poll(() => mindbox(page).inputValue(), { message: 'j walks from #tr_b down to bare #tr_a in Page layout', timeout: 5_000 }).toBe('#tr_a')
    await page.keyboard.press('k')
    await expect.poll(() => mindbox(page).inputValue(), { message: 'k walks back from bare #tr_a up to #tr_b in Page layout', timeout: 5_000 }).toBe('#tr_b')
    // Page-layout ask vs weighted decision (exact 900 tie flipped by editing ONLY the ask),
    // verifying selected item ID, j/k navigation controlled by the scored copy, and restore before unsnoozing
    expect(await page.evaluate(() => window._scroller_mode), 'Page mode still active for snoozed ask vs decision').toBe('page')
    const [trALocalId, trBLocalId] = await page.evaluate(() => [
      window._item('#tr_a', true)?.id ?? null,
      window._item('#tr_b', true)?.id ?? null,
    ])
    const targetItemId = () => page.evaluate(() => document.querySelector('.container.target')?.getAttribute('data-item-id') ?? null)
    const expectSelected = async (name: string, id: string, msg: string) => {
      await expect.poll(() => mindbox(page).inputValue(), { message: msg, timeout: 5_000 }).toBe(name)
      await expect.poll(targetItemId, { message: `${msg} (target id)`, timeout: 5_000 }).toBe(id)
    }
    await page.evaluate(() => {
      ;(window._item('#tr_b', true) as any).write('#tr_b (stake:0.60,odds:15%) #decision\n#todo second standing todo item', '')
      ;(window._item('#tr_a', true) as any).write('#tr_a (ask:0.09,swing:0.50)\n#todo first standing todo item', '')
    })
    await expect.poll(scoredOrderPage, { message: 'Page 0.60@15% #tr_b beats 0.09/0.50 ask #tr_a at 900 tie', timeout: 15_000 }).toEqual(['#tr_b', '#tr_a'])
    expect(
      await page.evaluate(() => {
        const ws = [...document.querySelectorAll('.todoer-widget')]
        const idsIn = (i: number) => [...ws[i]!.querySelectorAll('.list > .list-item-container[data-id]')].map(el => window._item(el.getAttribute('data-id')!, true)?.name ?? null)
        return { main: idsIn(0).filter(n => n === '#tr_a' || n === '#tr_b'), del: idsIn(1).filter(n => n === '#tr_a' || n === '#tr_b'), scored: idsIn(2) }
      }),
      'scored widget is the sole mounted copy holding #tr_a and #tr_b so _row_sequence follows scored order',
    ).toEqual({ main: [], del: [], scored: ['#tr_b', '#tr_a'] })
    const snzAskA = snzRowA.locator('mark.score.ask')
    const snzSwingA = snzRowA.locator('mark.score.swing')
    await expect(snzAskA, 'snoozed Page #tr_a shows ? 0.09 ask mark').toBeVisible()
    await expect(snzAskA).toHaveText('? 0.09')
    await expect(snzAskA).toHaveAttribute('title', 'Question, value of knowing 0.09 points')
    await expect(snzAskA).toHaveAccessibleName('Question, value of knowing 0.09 points')
    await expect(snzSwingA, 'snoozed Page #tr_a shows 0.50 swing mark').toBeVisible()
    await expect(snzSwingA).toHaveText('0.50')
    await expect(snzSwingA).toHaveAttribute('title', 'Swing 0.50 points')
    await expect(snzSwingA).toHaveAccessibleName('Swing 0.50 points')
    await expectSelected('#tr_b', trBLocalId!, '#tr_b stays selected before ask flip in Page layout')
    await page.keyboard.press('j')
    await expectSelected('#tr_a', trALocalId!, 'j walks from 0.60@15% #tr_b down to 0.09/0.50 ask #tr_a')
    await page.keyboard.press('k')
    await expectSelected('#tr_b', trBLocalId!, 'k walks back from 0.09/0.50 ask #tr_a up to #tr_b')
    // Flip order by editing ONLY the ask (#tr_a swing 0.50 -> 0.70 beats 0.60@15% at 900 tie)
    await page.evaluate(() => {
      ;(window._item('#tr_a', true) as any).write('#tr_a (ask:0.09,swing:0.70)\n#todo first standing todo item', '')
    })
    await expect.poll(scoredOrderPage, { message: 'Page 0.09/0.70 ask #tr_a overtakes 0.60@15% #tr_b by editing only the ask', timeout: 15_000 }).toEqual(['#tr_a', '#tr_b'])
    await expect(snzSwingA).toHaveText('0.70')
    await expect(snzSwingA).toHaveAttribute('title', 'Swing 0.70 points')
    await expect(snzSwingA).toHaveAccessibleName('Swing 0.70 points')
    await expectSelected('#tr_b', trBLocalId!, '#tr_b retains selection after ask flip in Page layout')
    await page.keyboard.press('k')
    await expectSelected('#tr_a', trALocalId!, 'k walks from #tr_b up to newly first 0.09/0.70 ask #tr_a')
    await page.keyboard.press('j')
    await expectSelected('#tr_b', trBLocalId!, 'j walks back from 0.09/0.70 ask #tr_a down to #tr_b')
    // Page-layout contrary outcomes with pulls (+3p with -0.63 on later #tr_b vs +2p with +1.20 on earlier #tr_a),
    // waiting for the new pull marks/names before asserting unchanged order, scored-copy walk, and restore before unsnoozing
    expect(await page.evaluate(() => window._scroller_mode), 'Page mode still active for snoozed pull outcomes').toBe('page')
    await page.evaluate(() => {
      ;(window._item('#tr_a', true) as any).write('#tr_a 2p (pull:+1.20,for:lease)\n#todo first standing todo item', '')
      ;(window._item('#tr_b', true) as any).write('#tr_b 3p (pull:-0.63,for:lease)\n#todo second standing todo item', '')
    })
    const snzPullB = snzRowB.locator('mark.score.pull')
    const snzPtsB = snzRowB.locator('mark.score.pull + mark.score')
    const snzPullA = snzRowA.locator('mark.score.pull')
    const snzPtsA = snzRowA.locator('mark.score.pull + mark.score')
    await expect(snzPullB, 'snoozed Page #tr_b shows Δ -0.63 pull mark').toBeVisible({ timeout: 15_000 })
    await expect(snzPullB).toHaveText('Δ -0.63')
    await expect(snzPullB).toHaveAttribute('title', 'Pull minus 0.63 points away from lease')
    await expect(snzPullB).toHaveAccessibleName('Pull minus 0.63 points away from lease')
    await expect(snzPtsB, 'snoozed Page #tr_b shows paired +3 mark after pull').toBeVisible()
    await expect(snzPtsB).toHaveText('+3')
    await expect(snzPtsB).toHaveAccessibleName('Score plus 3 points')
    await expect(snzPullA, 'snoozed Page #tr_a shows 1.20 lease pull mark').toBeVisible({ timeout: 15_000 })
    await expect(snzPullA).toHaveText('1.20 lease')
    await expect(snzPullA).toHaveAttribute('title', 'Pull 1.20 points toward lease')
    await expect(snzPullA).toHaveAccessibleName('Pull 1.20 points toward lease')
    await expect(snzPtsA, 'snoozed Page #tr_a shows paired +2 mark after pull').toBeVisible()
    await expect(snzPtsA).toHaveText('+2')
    await expect(snzPtsA).toHaveAccessibleName('Score plus 2 points')
    await expect(snzRowB.locator('mark.score'), 'snoozed Page #tr_b has exactly pull and points marks').toHaveCount(2)
    await expect(snzRowA.locator('mark.score'), 'snoozed Page #tr_a has exactly pull and points marks').toHaveCount(2)
    await expect(snzRowB, 'snoozed Page #tr_b strips pull group from row words').not.toContainText('(pull:')
    await expect(snzRowA, 'snoozed Page #tr_a strips pull group from row words').not.toContainText('(pull:')
    await expect.poll(scoredOrderPage, { message: 'Page +3p #tr_b with -0.63 pull beats +2p #tr_a with +1.20 pull', timeout: 15_000 }).toEqual(['#tr_b', '#tr_a'])
    expect(
      await page.evaluate(() => {
        const ws = [...document.querySelectorAll('.todoer-widget')]
        const idsIn = (i: number) => [...ws[i]!.querySelectorAll('.list > .list-item-container[data-id]')].map(el => window._item(el.getAttribute('data-id')!, true)?.name ?? null)
        return { main: idsIn(0).filter(n => n === '#tr_a' || n === '#tr_b'), del: idsIn(1).filter(n => n === '#tr_a' || n === '#tr_b'), scored: idsIn(2) }
      }),
      'scored widget remains sole mounted copy for pull outcomes so _row_sequence follows scored order',
    ).toEqual({ main: [], del: [], scored: ['#tr_b', '#tr_a'] })
    await expectSelected('#tr_b', trBLocalId!, '#tr_b stays selected on contrary pull outcomes in Page layout')
    await page.keyboard.press('j')
    await expectSelected('#tr_a', trALocalId!, 'j walks from +3p/-0.63 #tr_b down to +2p/+1.20 #tr_a in Page layout')
    await page.keyboard.press('k')
    await expectSelected('#tr_b', trBLocalId!, 'k walks back from +2p/+1.20 #tr_a up to +3p/-0.63 #tr_b in Page layout')
    // Flip pull sign and option on #tr_b only; wait for new accessible name before asserting unchanged order and j/k walk
    await page.evaluate(() => {
      ;(window._item('#tr_b', true) as any).write('#tr_b 3p (pull:+0.63,for:buy)\n#todo second standing todo item', '')
    })
    await expect(snzPullB).toBeVisible({ timeout: 15_000 })
    await expect(snzPullB).toHaveText('0.63 buy', { timeout: 15_000 })
    await expect(snzPullB).toHaveAttribute('title', 'Pull 0.63 points toward buy')
    await expect(snzPullB).toHaveAccessibleName('Pull 0.63 points toward buy')
    await expect(snzPtsB).toHaveText('+3')
    await expect(snzPtsB).toHaveAccessibleName('Score plus 3 points')
    expect(await scoredOrderPage(), 'flipping pull sign and option on #tr_b keeps scored order unchanged').toEqual(['#tr_b', '#tr_a'])
    expect(
      await page.evaluate(() => {
        const ws = [...document.querySelectorAll('.todoer-widget')]
        const idsIn = (i: number) => [...ws[i]!.querySelectorAll('.list > .list-item-container[data-id]')].map(el => window._item(el.getAttribute('data-id')!, true)?.name ?? null)
        return { main: idsIn(0).filter(n => n === '#tr_a' || n === '#tr_b'), del: idsIn(1).filter(n => n === '#tr_a' || n === '#tr_b'), scored: idsIn(2) }
      }),
      'scored widget stays sole mounted copy after pull flip in Page layout',
    ).toEqual({ main: [], del: [], scored: ['#tr_b', '#tr_a'] })
    await expectSelected('#tr_b', trBLocalId!, '#tr_b retains selection after pull flip in Page layout')
    await page.keyboard.press('j')
    await expectSelected('#tr_a', trALocalId!, 'j walks from flipped #tr_b down to #tr_a in Page layout')
    await page.keyboard.press('k')
    await expectSelected('#tr_b', trBLocalId!, 'k walks back from #tr_a up to flipped #tr_b in Page layout')
    // Page-layout answered rows (`(hinge:N)`): change the selected answer's number across a peer
    // and check both `j` and `k` (keeping Page mode, visible box-checked marks, and single copy)
    expect(await page.evaluate(() => window._scroller_mode), 'Page mode still active for snoozed answered rows').toBe('page')
    await page.evaluate(() => {
      ;(window._item('#tr_a', true) as any).write('#tr_a (hinge:0.20)\n#todo first standing todo item', '')
      ;(window._item('#tr_b', true) as any).write('#tr_b (hinge:0.69)\n#todo second standing todo item', '')
    })
    const snzHingeB = snzRowB.locator('mark.score.hinge')
    const snzHingeA = snzRowA.locator('mark.score.hinge')
    await expect(snzHingeB, 'snoozed Page #tr_b shows Ans 0.69 mark').toBeVisible({ timeout: 15_000 })
    await expect(snzHingeB).toHaveText('Ans 0.69')
    await expect(snzHingeB).toHaveAttribute('role', 'img')
    await expect(snzHingeB).toHaveAttribute('title', 'Answered. Changing one answer moved the decision gap by up to 0.69 points in the scenarios tested, rounded.')
    await expect(snzHingeB).toHaveAccessibleName('Answered. Changing one answer moved the decision gap by up to 0.69 points in the scenarios tested, rounded.')
    await expect(snzHingeA, 'snoozed Page #tr_a shows Ans 0.20 mark').toBeVisible({ timeout: 15_000 })
    await expect(snzHingeA).toHaveText('Ans 0.20')
    await expect(snzHingeA).toHaveAttribute('title', 'Answered. Changing one answer moved the decision gap by up to 0.20 points in the scenarios tested, rounded.')
    await expect(snzHingeA).toHaveAccessibleName('Answered. Changing one answer moved the decision gap by up to 0.20 points in the scenarios tested, rounded.')
    await expect(snzRowB.locator('mark.score'), 'snoozed Page #tr_b has one .score mark').toHaveCount(1)
    await expect(snzRowA.locator('mark.score'), 'snoozed Page #tr_a has one .score mark').toHaveCount(1)
    await expect(snzRowB, 'snoozed Page #tr_b strips hinge group from row words').not.toContainText('(hinge:')
    await expect(snzRowA, 'snoozed Page #tr_a strips hinge group from row words').not.toContainText('(hinge:')
    for (const [label, rowLoc] of [['#tr_b', snzRowB], ['#tr_a', snzRowA]] as const) {
      const box = await rowLoc.locator('.list-item').evaluate(row => {
        const el = row.querySelector('mark.score.hinge') as HTMLElement
        const rr = row.getBoundingClientRect()
        const hr = el.getBoundingClientRect()
        return { fits: hr.width > 0 && hr.height > 0 && hr.left >= rr.left - 0.5 && hr.right <= rr.right + 0.5, clipped: el.scrollWidth > el.clientWidth + 1 }
      })
      expect(box, `Page ${label} hinge mark fits unclipped in row`).toEqual({ fits: true, clipped: false })
    }
    await expect.poll(scoredOrderPage, { message: 'Page 0.69 answer #tr_b beats 0.20 answer #tr_a', timeout: 15_000 }).toEqual(['#tr_b', '#tr_a'])
    await expectSelected('#tr_b', trBLocalId!, '#tr_b stays selected before hinge flip in Page layout')
    await page.keyboard.press('j')
    await expectSelected('#tr_a', trALocalId!, 'j walks from 0.69 #tr_b down to 0.20 #tr_a in Page layout')
    await page.keyboard.press('k')
    await expectSelected('#tr_b', trBLocalId!, 'k walks back from 0.20 #tr_a up to 0.69 #tr_b in Page layout')
    // Lower the selected answer (#tr_b) from 0.69 to 0.05 across peer #tr_a (0.20)
    await page.evaluate(() => {
      ;(window._item('#tr_b', true) as any).write('#tr_b (hinge:0.05)\n#todo second standing todo item', '')
    })
    await expect.poll(scoredOrderPage, { message: 'Page 0.20 #tr_a overtakes lowered 0.05 selected answer #tr_b', timeout: 15_000 }).toEqual(['#tr_a', '#tr_b'])
    await expect(snzHingeB, 'lowered selected Page #tr_b shows Ans 0.05 visibly').toBeVisible({ timeout: 15_000 })
    await expect(snzHingeB).toHaveText('Ans 0.05')
    await expect(snzHingeB).toHaveAttribute('title', 'Answered. Changing one answer moved the decision gap by up to 0.05 points in the scenarios tested, rounded.')
    await expect(snzHingeB).toHaveAccessibleName('Answered. Changing one answer moved the decision gap by up to 0.05 points in the scenarios tested, rounded.')
    await expectSelected('#tr_b', trBLocalId!, 'lowered #tr_b retains selection after dropping below #tr_a in Page layout')
    await page.keyboard.press('k')
    await expectSelected('#tr_a', trALocalId!, 'k walks from lowered #tr_b up to newly first 0.20 #tr_a in Page layout')
    await page.keyboard.press('j')
    await expectSelected('#tr_b', trBLocalId!, 'j walks back from 0.20 #tr_a down to lowered 0.05 #tr_b in Page layout')
    // Restore both #tr_b and bare #tr_a before unsnoozing so main-list decision glyph check stays unchanged
    await page.evaluate(() => {
      ;(window._item('#tr_b', true) as any).write('#tr_b (stake:0.60,odds:15%) #decision\n#todo second standing todo item', '')
      ;(window._item('#tr_a', true) as any).write('#tr_a #decision\n#todo first standing todo item', '')
    })
    await expect(snzRowB.locator('mark.score.hinge'), 'restored #tr_b drops hinge mark before unsnoozing').toHaveCount(0, { timeout: 15_000 })
    await expect(snzRowA.locator('mark.score.hinge'), 'restored #tr_a drops hinge mark before unsnoozing').toHaveCount(0, { timeout: 15_000 })
    await expect.poll(scoredOrderPage, { message: 'restored bare #tr_a drops behind #tr_b before unsnoozing', timeout: 15_000 }).toEqual(['#tr_b', '#tr_a'])
    // Page-layout someday repeat (`∞ ×2`) in the existing scored sequence, with word status line on selected target
    await writeStore('e2e-scroller-tr-a', `global_store_${trAId}`, { _todoer: { snoozed: Number.MAX_SAFE_INTEGER, snooze_count: 2 } }, ADMIN, ADMIN_SECRET)
    const snzAgeA = snzRowA.locator('mark.age')
    await expect(snzAgeA, 'Page scored row shows ∞ ×2 for repeated someday').toHaveText('∞ ×2', { timeout: 15_000 })
    await expect(snzAgeA.locator('.someday-glyph'), 'Page someday repeat wraps glyph span visibly').toBeVisible()
    await expect(snzAgeA.locator('.someday-glyph')).toHaveText('∞')
    await expect(snzAgeA).toHaveAttribute('role', 'img')
    await expect(snzAgeA).toHaveAttribute('title', 'someday\nsnoozed 2 times')
    await expect(snzAgeA).toHaveAccessibleName('someday, snoozed 2 times')
    expect(await scoredOrderPage(), 'someday repeat bare decision #tr_a stays behind dated #tr_b in Page scored list').toEqual(['#tr_b', '#tr_a'])
    await page.keyboard.press('j')
    await expectSelected('#tr_a', trALocalId!, 'j walks to someday ×2 #tr_a in Page layout')
    const trAMeta = page.locator(`#super-container-${trALocalId} > .item-meta`)
    await expect(trAMeta, 'Page selected someday ×2 status line shows word form').toHaveText('someday ×2 · decision', { timeout: 10_000 })
    await expect(trAMeta).toHaveAttribute('title', 'someday\nsnoozed 2 times\ndecision')
    await waitAllSaved(page)
    await page.evaluate(() => {
      ;(window as any).MindBox.set('')
      ;(document.activeElement as HTMLElement | null)?.blur?.()
    })
    await expect.poll(() => mindbox(page).inputValue(), { timeout: 5_000 }).toBe('')
    await setSt('e2e-scroller-tr-a', trAId!, null)
    await setSt('e2e-scroller-tr-b', trBId!, null)
    await expect(page.locator('.todoer-widget').first().locator('.list > .list-item-container')).toHaveCount(4, { timeout: 30_000 })
    const trDecisionPill = page.locator('.todoer-widget').first().locator('.list-item-container', { hasText: '#tr_a' }).locator('mark.score.decision')
    await expect(trDecisionPill, 'the decision pill is drawn in the Page layout').toBeVisible()
    await expect(trDecisionPill).toHaveAttribute('title', 'decision')

    // ---- Phase 3: Plain reload returns to Body, and Body hold works again ---------------------
    settling = true
    await page.reload()
    await waitForApp(page)
    settling = false
    await expect(chooser).toHaveCount(0)
    await expect(page.locator('.todoer-widget').first().locator('.list > .list-item-container')).toHaveCount(4, {
      timeout: 30_000,
    })

    const returnedBody = await page.evaluate(() => {
      const loading = document.querySelector<HTMLElement>('#sapper > .loading')!
      const bg = document.querySelector<HTMLElement>('.background')!
      return {
        mode: window._scroller_mode,
        attr: document.documentElement.dataset.scroller ?? null,
        isBody: window._scroller?.() === document.body,
        winY: window.scrollY,
        loadingPos: getComputedStyle(loading).position,
        closedBgDisplay: getComputedStyle(bg).display,
      }
    })
    expect(returnedBody).toEqual({
      mode: 'body',
      attr: null,
      isBody: true,
      winY: 0,
      loadingPos: 'absolute',
      closedBgDisplay: 'flex',
    })

    // Verify Body correction + reader watch + hold work again on return to Body
    await revealAllItems(page)
    const bodyBeforeWatch = await page.evaluate(() => {
      const refEl = window._item('#tr_ref', true)!.elem!
      const widget = document.querySelector<HTMLElement>('.column:not(.hidden) .super-container:not(.hidden) .todoer-widget')!
      window._scroll_to(Math.max(0, refEl.offsetTop - 260))
      return {
        widgetBottom: widget.getBoundingClientRect().bottom,
        widgetH: widget.getBoundingClientRect().height,
        bodyTop: document.body.scrollTop,
      }
    })
    expect(bodyBeforeWatch.widgetBottom).toBeLessThan(-20)

    // First Body rebuild while scrolled below the widget starts window._todoer_reader and applies Body correction
    await page.evaluate(() => void window._item('#tr_extra', true)?.write('#tr_extra\n#todo arms body watch', ''))
    await expect(page.locator('.todoer-widget').first().locator('.list > .list-item-container')).toHaveCount(5, {
      timeout: 15_000,
    })
    await page.waitForTimeout(250) // let scroll quiet (> 150 ms) before starting simulated touch
    const snapHold = () =>
      page.evaluate(() => {
        const refEl = window._item('#tr_ref', true)!.elem!
        const widget = document.querySelector<HTMLElement>('.column:not(.hidden) .super-container:not(.hidden) .todoer-widget')!
        return {
          hasReaderWatch: !!(window as unknown as { _todoer_reader?: unknown })._todoer_reader,
          held: widget.hasAttribute('data-height-held'),
          widgetBottom: widget.getBoundingClientRect().bottom,
          widgetH: widget.getBoundingClientRect().height,
          refTop: refEl.getBoundingClientRect().top,
          bodyTop: document.body.scrollTop,
        }
      })

    const holdBefore = await snapHold()
    expect(holdBefore.hasReaderWatch, 'Body rebuild below widget installed window._todoer_reader').toBe(true)
    expect(holdBefore.widgetBottom).toBeLessThan(-20)

    // Start simulated touch + body scroll, then snooze #tr_d via global_store (shrinks the todoer
    // widget by one row without altering any other item or time toggle above #tr_ref) -> widget must hold height
    await page.evaluate(() => {
      const ts = new Event('touchstart')
      Object.defineProperty(ts, 'touches', { value: [{}] })
      window.dispatchEvent(ts)
      document.body.dispatchEvent(new Event('scroll'))
      const d = window._item('#tr_d', true)
      if (d) d.global_store = { _todoer: { snoozed: Date.now() + 3_600_000 } }
    })
    await expect(page.locator('.todoer-widget').first().locator('.list > .list-item-container')).toHaveCount(4, {
      timeout: 15_000,
    })
    const duringHold = await snapHold()
    expect(duringHold.held, 'Body hold activates again after return to Body').toBe(true)
    expect(Math.abs(duringHold.widgetH - holdBefore.widgetH)).toBeLessThanOrEqual(1)
    expect(Math.abs(duringHold.refTop - holdBefore.refTop), `${browserName}: #tr_ref steady during Body hold`).toBeLessThanOrEqual(1)

    // Release finger and wait past 150 ms quiet + 100 ms interval -> hold releases and adjusts body.scrollTop
    await page.evaluate(() => {
      const te = new Event('touchend')
      Object.defineProperty(te, 'touches', { value: [] })
      window.dispatchEvent(te)
    })
    await expect
      .poll(
        () =>
          page.evaluate(() => {
            const widget = document.querySelector<HTMLElement>(
              '.column:not(.hidden) .super-container:not(.hidden) .todoer-widget',
            )!
            return widget.hasAttribute('data-height-held')
          }),
        { timeout: 5_000 },
      )
      .toBe(false)
    const afterRelease = await snapHold()
    const shrinkBodyDelta = holdBefore.widgetH - afterRelease.widgetH
    const bodyDelta = duringHold.bodyTop - afterRelease.bodyTop
    console.log(
      `[scroller_trial ${browserName}] body-return hold: refTop=${holdBefore.refTop.toFixed(1)}->${duringHold.refTop.toFixed(1)}->${afterRelease.refTop.toFixed(1)} dH=-${shrinkBodyDelta.toFixed(1)} bodyDelta=-${bodyDelta.toFixed(1)}`,
    )
    expect(shrinkBodyDelta).toBeGreaterThan(15)
    expect(Math.abs(afterRelease.refTop - holdBefore.refTop), `${browserName}: #tr_ref steady after Body hold release`).toBeLessThanOrEqual(1.5)
    expect(Math.abs(bodyDelta - shrinkBodyDelta), `${browserName}: Body hold release adjusted body.scrollTop by widget delta`).toBeLessThanOrEqual(2)
    await waitAllSaved(page)
    expect(pageErrors, 'no unexpected pageerrors').toEqual([])
  } finally {
    await ctx.close()
    await cleanupAccount(adminSnapshot)
  }
})

test('iOS top-edge option hides only .top-edge in Page mode and preserves /t/ .top-veil', async ({ browser, browserName }) => {
  const adminSnapshot = await snapshotAccount(ADMIN.uid)
  let settling = false
  const pageErrors: string[] = []
  const isAbort = makeWebKitAbortFilter(browserName, () => settling)

  const ctx = await browser.newContext({
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 2,
    hasTouch: true,
    userAgent: IPHONE_UA,
  })
  // Only mocks iOS platform detection (never sets any scroller state)
  await ctx.addInitScript(() => Object.defineProperty(Navigator.prototype, 'platform', { get: () => 'iPhone' }))
  const phone = await ctx.newPage()
  phone.on('pageerror', err => void (!isAbort(err) && pageErrors.push(err.message)))

  try {
    await prepareAdminPersonal(phone, '/')
    await expect(phone.locator('.top-edge')).toHaveCount(1)
    expect(await phone.evaluate(() => getComputedStyle(document.querySelector<HTMLElement>('.top-edge')!).display)).not.toBe(
      'none',
    )

    // Enable Page mode WITH "Hide iOS top edge" checked
    settling = true
    const chooser = await launchScroller(phone)
    await chooser.locator('[data-scroller-opt="hide-top-edge"]').check()
    await chooser.locator('[data-scroller-choice="page"]').click()
    await waitForApp(phone)
    settling = false

    expect(
      await phone.evaluate(() => ({
        mode: window._scroller_mode,
        hideEdge: document.documentElement.dataset.scrollerHideEdge ?? null,
        hideBackdrop: document.documentElement.dataset.scrollerHideBackdrop ?? null,
        edgeDisplay: getComputedStyle(document.querySelector<HTMLElement>('.top-edge')!).display,
      })),
    ).toEqual({
      mode: 'page',
      hideEdge: '1',
      hideBackdrop: null,
      edgeDisplay: 'none',
    })

    // On an installed /t/ Home Screen icon, .top-veil MUST stay visible even with hideTopEdge checked
    const tCtx = await browser.newContext({
      viewport: { width: 390, height: 844 },
      deviceScaleFactor: 2,
      hasTouch: true,
      userAgent: IPHONE_UA,
    })
    await tCtx.addInitScript(() => {
      Object.defineProperty(Navigator.prototype, 'platform', { get: () => 'iPhone' })
      Object.defineProperty(Navigator.prototype, 'standalone', { get: () => true })
    })
    const tPage = await tCtx.newPage()
    tPage.on('pageerror', err => void (!isAbort(err) && pageErrors.push(err.message)))
    try {
      await prepareAdminPersonal(tPage, '/t/')
      await expect(tPage.locator('.top-veil')).toHaveCount(1)
      await expect(tPage.locator('.top-edge')).toHaveCount(0)
      settling = true
      const tChooser = await launchScroller(tPage)
      await tChooser.locator('[data-scroller-opt="hide-top-edge"]').check()
      await tChooser.locator('[data-scroller-choice="page"]').click()
      await waitForApp(tPage)
      settling = false

      expect(
        await tPage.evaluate(() => ({
          mode: window._scroller_mode,
          translucent: document.documentElement.dataset.translucent ?? null,
          hideEdge: document.documentElement.dataset.scrollerHideEdge ?? null,
          veilDisplay: getComputedStyle(document.querySelector<HTMLElement>('.top-veil')!).display,
          htmlHeight: Math.round(document.documentElement.getBoundingClientRect().height),
          innerHeight: window.innerHeight,
        })),
      ).toEqual({
        mode: 'page',
        translucent: 'active',
        hideEdge: '1',
        veilDisplay: 'block',
        htmlHeight: 844,
        innerHeight: 844,
      })
    } finally {
      await tCtx.close()
    }
    expect(pageErrors, 'no unexpected pageerrors').toEqual([])
  } finally {
    await ctx.close()
    await cleanupAccount(adminSnapshot)
  }
})

test('chooser refuses Page mode when visualViewport height is more than 24 px below window.innerHeight', async ({
  browser,
  browserName,
}) => {
  const adminSnapshot = await snapshotAccount(ADMIN.uid)
  let settling = false
  const pageErrors: string[] = []
  const isAbort = makeWebKitAbortFilter(browserName, () => settling)
  const ctx = await browser.newContext({ viewport: { width: 800, height: 900 } })
  // Stub a short visualViewport (462 in a 900 window) only when armed for the chooser load
  await ctx.addInitScript(() => {
    try {
      if (sessionStorage.getItem('e2e_short_vv') !== '1') return
      const realVV = window.visualViewport
      if (!realVV) return
      const stub = new Proxy(realVV, {
        get(target, prop) {
          if (prop === 'height') return 462
          if (prop === 'width') return document.documentElement.clientWidth
          const val = Reflect.get(target, prop, target)
          return typeof val === 'function' ? val.bind(target) : val
        },
      })
      Object.defineProperty(window, 'visualViewport', { configurable: true, get: () => stub })
    } catch {}
  })
  const page = await ctx.newPage()
  page.on('pageerror', err => void (!isAbort(err) && pageErrors.push(err.message)))

  try {
    await prepareAdminPersonal(page, '/')
    await expect.poll(() => page.evaluate(() => window.__hiddenAuthoritative), { timeout: 30_000 }).toBe(true)
    await page.evaluate(() => sessionStorage.setItem('e2e_short_vv', '1'))

    settling = true
    const chooser = await launchScroller(page)
    expect(
      await page.evaluate(key => ({
        innerHeight: window.innerHeight,
        layoutWidth: document.documentElement.clientWidth,
        vvHeight: window.visualViewport?.height ?? null,
        vvWidth: window.visualViewport?.width ?? null,
        inviteKey: sessionStorage.getItem(key),
        attr: document.documentElement.getAttribute('data-scroller'),
      }), SCROLLER_INVITE_KEY),
    ).toEqual({
      innerHeight: 900,
      layoutWidth: 800,
      vvHeight: 462,
      vvWidth: 800,
      inviteKey: null,
      attr: null,
    })

    const notice = chooser.locator('[data-scroller-notice="viewport"]')
    await expect(notice, 'refusal line hidden before tap').toBeHidden()

    // Synthetic click is still ignored and does not show the refusal line
    await page.evaluate(id => {
      document.getElementById(id)?.querySelector<HTMLButtonElement>('[data-scroller-choice="page"]')?.click()
    }, SCROLLER_CHOOSER_ID)
    await expect(notice, 'untrusted click does not trigger refusal line').toBeHidden()

    // Trusted tap on "Try Page once" refuses, shows the exact plain line, keeps chooser open, sets no attribute
    await chooser.locator('[data-scroller-choice="page"]').click()
    const expectedMsg =
      'Page mode stays off. Only 462 of 900 pixels are visible, ' +
      'so the toolbar could scroll out of view. Continue with Body or try another window.'
    await expect(notice, 'refusal line is visible').toBeVisible()
    await expect(notice).toHaveText(expectedMsg)
    await expect(chooser, 'chooser stays open with Body choice').toBeVisible()
    expect(
      await page.evaluate(() => ({
        hasAttr: document.documentElement.hasAttribute('data-scroller'),
        hasEdgeAttr: document.documentElement.hasAttribute('data-scroller-hide-edge'),
        hasBackdropAttr: document.documentElement.hasAttribute('data-scroller-hide-backdrop'),
      })),
    ).toEqual({ hasAttr: false, hasEdgeAttr: false, hasBackdropAttr: false })

    // Body choice still continues cleanly into Body mode with no data-scroller attribute
    await chooser.locator('[data-scroller-choice="body"]').click()
    await waitForApp(page)
    settling = false
    await expect(chooser).toHaveCount(0)
    expect(
      await page.evaluate(() => ({
        mode: window._scroller_mode,
        hasAttr: document.documentElement.hasAttribute('data-scroller'),
        isBody: window._scroller?.() === document.body,
      })),
    ).toEqual({ mode: 'body', hasAttr: false, isBody: true })
    expect(pageErrors, 'no unexpected pageerrors').toEqual([])
  } finally {
    await ctx.close()
    await cleanupAccount(adminSnapshot)
  }
})

test('scroller chooser honors safe-area insets only in the marked active shell with full backdrop, scrolling card, and trusted tap', async ({
  browser,
  browserName,
}) => {
  const adminSnapshot = await snapshotAccount(ADMIN.uid)
  let settling = false
  let markEdges = false
  const pageErrors: string[] = []
  const isAbort = makeWebKitAbortFilter(browserName, () => settling)
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, userAgent: IPHONE_UA })
  const page = await ctx.newPage()
  page.on('pageerror', err => void (!isAbort(err) && pageErrors.push(err.message)))
  try {
    if (browserName === 'chromium') await ctx.grantPermissions(['local-network-access'])
    await ctx.route('**/*', async route => {
      const req = route.request()
      const u = new URL(req.url())
      if (markEdges && req.resourceType() === 'document' && u.pathname === '/' && u.search === '') {
        const res = await route.fetch()
        await route.fulfill({ response: res, body: (await res.text()).replace(/<html(?=[\s>])/, '<html data-mindpage-edges') })
        return
      }
      await route.fallback()
    })
    const cdp = browserName === 'chromium' ? await ctx.newCDPSession(page) : null
    if (cdp) await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: { top: 59, left: 59, right: 21, bottom: 34 } })

    await prepareAdminPersonal(page, '/')
    await expect.poll(() => page.evaluate(() => window.__hiddenAuthoritative), { timeout: 30_000 }).toBe(true)

    const readChooser = () =>
      page.evaluate(id => {
        const ov = document.getElementById(id)!
        const card = ov.firstElementChild as HTMLElement
        const cb = ov.querySelector<HTMLElement>('[data-scroller-opt="hide-top-edge"]')!
        const ovR = ov.getBoundingClientRect()
        const cR = card.getBoundingClientRect()
        const cbR = cb.getBoundingClientRect()
        return {
          marked: document.documentElement.hasAttribute('data-mindpage-edges'),
          translucent: document.documentElement.getAttribute('data-translucent'),
          padLeft: getComputedStyle(ov).paddingLeft,
          ov: { left: Math.round(ovR.left), top: Math.round(ovR.top), width: Math.round(ovR.width), height: Math.round(ovR.height) },
          card: { left: Math.round(cR.left), right: Math.round(cR.right), top: Math.round(cR.top), bottom: Math.round(cR.bottom), scrollable: card.scrollHeight > card.clientHeight },
          cbLeft: Math.round(cbR.left),
        }
      }, SCROLLER_CHOOSER_ID)

    // 1. Unmarked control: overlay keeps 20px padding even when safe-area insets are non-zero
    settling = true
    const unmarked = await launchScroller(page)
    const ctrl = await readChooser()
    expect(ctrl.marked).toBe(false)
    expect(ctrl.translucent).toBeNull()
    expect(ctrl.padLeft, 'unmarked chooser keeps 20px padding').toBe('20px')
    await unmarked.locator('[data-scroller-choice="body"]').tap()
    await waitForApp(page)
    settling = false

    // 2. Marked active shell: portrait checkbox clears left strip, short landscape card fits [59, 306] & scrolls, trusted tap enters Page
    markEdges = true
    settling = true
    const marked = await launchScroller(page)
    const port = await readChooser()
    expect([port.marked, port.translucent]).toEqual([true, 'active'])
    expect(port.ov, 'portrait chooser backdrop stays full viewport').toEqual({ left: 0, top: 0, width: 390, height: 844 })
    if (cdp) {
      expect(port.card.left >= 59 && port.card.right <= 390 - 21 && port.card.top >= 59 && port.card.bottom <= 844 - 34, 'portrait card inside safe area').toBe(true)
      expect(port.cbLeft, 'portrait first checkbox clears 59 px left strip').toBeGreaterThanOrEqual(59)
    }

    await page.setViewportSize({ width: 844, height: 340 })
    await expect.poll(async () => (await readChooser()).ov.height).toBe(340)
    const land = await readChooser()
    expect(land.ov, 'short landscape chooser backdrop stays full viewport').toEqual({ left: 0, top: 0, width: 844, height: 340 })
    expect(land.card.scrollable, 'short landscape chooser card scrolls').toBe(true)
    if (cdp) {
      expect(land.card.top >= 59 && land.card.bottom <= 340 - 34 && land.card.left >= 59 && land.card.right <= 844 - 21, 'short landscape card fits [59, 306] and side insets').toBe(true)
    }
    const pageBtn = marked.locator('[data-scroller-choice="page"]')
    await pageBtn.scrollIntoViewIfNeeded()
    if (cdp) {
      const btnRect = await pageBtn.evaluate(el => {
        const r = el.getBoundingClientRect()
        return { top: Math.round(r.top), bottom: Math.round(r.bottom), left: Math.round(r.left), right: Math.round(r.right) }
      })
      expect(btnRect.top >= 59 && btnRect.bottom <= 340 - 34 && btnRect.left >= 59 && btnRect.right <= 844 - 21, 'scrolled Page button inside safe rect').toBe(true)
    }
    await pageBtn.tap()
    await waitForApp(page)
    settling = false
    await expect(marked).toHaveCount(0)
    expect(await page.evaluate(() => ({ mode: window._scroller_mode, marked: document.documentElement.hasAttribute('data-mindpage-edges'), t: document.documentElement.getAttribute('data-translucent') }))).toEqual({
      mode: 'page',
      marked: true,
      t: 'active',
    })
    expect(pageErrors, 'no unexpected pageerrors').toEqual([])
  } finally {
    await ctx.close()
    await cleanupAccount(adminSnapshot)
  }
})

test('saved scroll position and Up/Down top entry survive an 85vh padding height change in both Body and Page mode', async ({
  browser,
  browserName,
}) => {
  const adminSnapshot = await snapshotAccount(ADMIN.uid)
  let settling = false
  const pageErrors: string[] = []
  const isAbort = makeWebKitAbortFilter(browserName, () => settling)
  // Single-column width (700) keeps layout column count constant across viewport height changes
  const ctx = await browser.newContext({ viewport: { width: 700, height: 600 } })
  const page = await ctx.newPage()
  page.on('pageerror', err => void (!isAbort(err) && pageErrors.push(err.message)))

  const waitHeaderHeight = async (expectedHeight: number, label: string) => {
    const expectedPad = 0.85 * expectedHeight
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur?.())
    await expect
      .poll(
        () =>
          page.evaluate(() => {
            const h = document.querySelector<HTMLElement>('.header')
            return h ? h.offsetTop : -1
          }),
        { timeout: 10_000, message: `${label}: header offsetTop settles near ${expectedPad}` },
      )
      .toBeGreaterThanOrEqual(expectedPad - 4)
    await expect
      .poll(
        () =>
          page.evaluate(() => {
            const h = document.querySelector<HTMLElement>('.header')
            return h ? h.offsetTop : 99999
          }),
        { timeout: 10_000, message: `${label}: header offsetTop settles near ${expectedPad}` },
      )
      .toBeLessThanOrEqual(expectedPad + 4)
    return page.evaluate(() => document.querySelector<HTMLElement>('.header')!.offsetTop)
  }

  const waitHistorySettled = async (label: string) => {
    const waitIdle = async (phase: string) => {
      await expect
        .poll(
          () =>
            page.evaluate(() => {
              const w = window as unknown as {
                _history_update_pending?: boolean
                _popstate_scroll_pending?: boolean
              }
              return !w._history_update_pending && !w._popstate_scroll_pending
            }),
          { timeout: 10_000, message: `${label} (${phase}): history/popstate settled` },
        )
        .toBe(true)
    }
    await waitIdle('before frames')
    await page.evaluate(async () => {
      for (let i = 0; i < 3; i++) await new Promise(r => requestAnimationFrame(r))
    })
    // A scroll event from popstate/resize can arrive during those frames and arm the 250 ms save
    await waitIdle('after frames')
  }

  const verifyMode = async (mode: 'body' | 'page') => {
    expect(await page.evaluate(() => window._scroller_mode), `${mode}: active mode`).toBe(mode)
    await page.setViewportSize({ width: 700, height: 600 })
    const headerTop1 = await waitHeaderHeight(600, `${mode} initial 600`)
    await waitHistorySettled(`${mode} initial 600`)

    // Scroll 150 px below the header (< 340 px height delta below, exercising both restore and Down comparison)
    const targetOffset = 150
    await page.evaluate(delta => {
      const header = document.querySelector<HTMLElement>('.header')!
      window._scroll_to(header.offsetTop + delta)
    }, targetOffset)
    await expect
      .poll(
        () =>
          page.evaluate(
            ([ht, delta]) => {
              const st = history.state as { scrollPosition?: number; scrollBase?: number } | null
              const w = window as unknown as { _history_update_pending?: boolean }
              if (w._history_update_pending || typeof st?.scrollPosition !== 'number' || typeof st?.scrollBase !== 'number') {
                return false
              }
              return Math.abs(st.scrollPosition - (ht + delta)) <= 2 && Math.abs(st.scrollBase - ht) <= 2
            },
            [headerTop1, targetOffset] as const,
          ),
        { timeout: 5_000, message: `${mode}: saved scrollPosition and scrollBase at height 600` },
      )
      .toBe(true)

    const savedSnap = await page.evaluate(() => {
      const refEl = window._item('#sb_ref', true)!.elem!
      const w = window as unknown as { _history_index: number }
      return {
        idx: w._history_index,
        refTop: refEl.getBoundingClientRect().top,
        scrollPosition: history.state.scrollPosition as number,
        scrollBase: history.state.scrollBase as number,
      }
    })
    expect(savedSnap.refTop, `${mode}: #sb_ref visible below header before resize`).toBeGreaterThan(20)
    expect(savedSnap.refTop, `${mode}: #sb_ref inside 600 px viewport`).toBeLessThan(580)

    // Press Up -> pushes top entry (scrolledToTop: true) stamped at headerTop1; leaves saved entry behind
    await page.keyboard.press('Control+Alt+ArrowUp')
    await expect
      .poll(() => page.evaluate(() => (window as unknown as { _history_index: number })._history_index), {
        timeout: 5_000,
      })
      .toBe(savedSnap.idx + 1)
    await waitHistorySettled(`${mode} after Up`)
    expect(
      await page.evaluate(() => ({
        headerRectTop: Math.abs(document.querySelector<HTMLElement>('.header')!.getBoundingClientRect().top),
        scrolledToTop: !!history.state?.scrolledToTop,
      })),
      `${mode}: Up entry rests at header top`,
    ).toEqual({ headerRectTop: expect.any(Number), scrolledToTop: true })
    expect(
      await page.evaluate(() => Math.abs(document.querySelector<HTMLElement>('.header')!.getBoundingClientRect().top)),
      `${mode}: header at viewport top after Up`,
    ).toBeLessThanOrEqual(2)

    // Grow window height 600 -> 1000 (+400 px -> ~+340 px in 85vh padding) while on the Up entry
    await page.setViewportSize({ width: 700, height: 1000 })
    const headerTop2 = await waitHeaderHeight(1000, `${mode} grown 1000`)
    const padDeltaGrow = headerTop2 - headerTop1
    expect(Math.abs(padDeltaGrow - 0.85 * 400), `${mode}: 85vh padding grew by ~340 px (got ${padDeltaGrow})`).toBeLessThanOrEqual(4)
    await waitHistorySettled(`${mode} grown 1000 settled`)
    expect(
      await page.evaluate(() => ({
        headerTopDist: Math.abs(document.querySelector<HTMLElement>('.header')!.getBoundingClientRect().top),
        scrolledToTop: !!history.state?.scrolledToTop,
      })),
      `${mode}: Up entry stays at top after height growth`,
    ).toEqual({ headerTopDist: expect.any(Number), scrolledToTop: true })
    expect(
      await page.evaluate(() => Math.abs(document.querySelector<HTMLElement>('.header')!.getBoundingClientRect().top)),
      `${mode}: header remains at top after growth`,
    ).toBeLessThanOrEqual(2)

    // 1. Immediately after the first growth, assert the previous entry in _history still holds the
    //    ~660-at-~510 pair (raw position < current headerTop2 ~850), then press Down: adjusted
    //    comparison (660 + 340 = 1000 > 850 + 2) must undo Up and restore #sb_ref within 2 px.
    const prevEntry = await page.evaluate(idx => {
      const h = (window as unknown as { _history: ({ scrollPosition?: number; scrollBase?: number } | undefined)[] })._history
      return h[idx] ? { scrollPosition: h[idx]?.scrollPosition, scrollBase: h[idx]?.scrollBase } : null
    }, savedSnap.idx)
    expect(prevEntry, `${mode}: previous entry present in _history`).not.toBeNull()
    expect(
      Math.abs(prevEntry!.scrollPosition! - (headerTop1 + targetOffset)),
      `${mode}: previous _history scrollPosition stays near ${headerTop1 + targetOffset} (got ${prevEntry!.scrollPosition})`,
    ).toBeLessThanOrEqual(2)
    expect(
      Math.abs(prevEntry!.scrollBase! - headerTop1),
      `${mode}: previous _history scrollBase stays near ${headerTop1} (got ${prevEntry!.scrollBase})`,
    ).toBeLessThanOrEqual(2)
    expect(
      prevEntry!.scrollPosition!,
      `${mode}: previous raw scrollPosition (${prevEntry!.scrollPosition}) is well below current headerTop2 (${headerTop2})`,
    ).toBeLessThan(headerTop2 - 100)

    await page.keyboard.press('Control+Alt+ArrowDown')
    await expect
      .poll(() => page.evaluate(() => (window as unknown as { _history_index: number })._history_index), {
        timeout: 5_000,
        message: `${mode}: Down undoes Up even when previous raw scrollPosition < new headerTop`,
      })
      .toBe(savedSnap.idx)
    await waitHistorySettled(`${mode} Down undo at 1000`)
    const refTopAfterDown = await page.evaluate(() => window._item('#sb_ref', true)!.elem!.getBoundingClientRect().top)
    expect(
      Math.abs(refTopAfterDown - savedSnap.refTop),
      `${mode}: #sb_ref stays within 2 px after height +400 (pad +${padDeltaGrow}) + Down: before=${savedSnap.refTop.toFixed(1)}, after=${refTopAfterDown.toFixed(1)}, diff=${(refTopAfterDown - savedSnap.refTop).toFixed(1)}`,
    ).toBeLessThanOrEqual(2)

    // 2. While on the lower entry, shrink window height 1000 -> 700 (-300 px -> ~-255 px padding), then
    //    Forward onto the Up entry (which still carries its ~850-at-~850 stamp from height 1000) and Back.
    await page.setViewportSize({ width: 700, height: 700 })
    const headerTop3 = await waitHeaderHeight(700, `${mode} shrunk 700`)
    const padDeltaShrink = headerTop3 - headerTop2
    expect(Math.abs(padDeltaShrink - -0.85 * 300), `${mode}: 85vh padding shrank by ~255 px (got ${padDeltaShrink})`).toBeLessThanOrEqual(4)
    await waitHistorySettled(`${mode} shrunk 700 settled`)

    await page.evaluate(() => history.forward())
    await expect
      .poll(() => page.evaluate(() => (window as unknown as { _history_index: number })._history_index), {
        timeout: 5_000,
      })
      .toBe(savedSnap.idx + 1)
    await waitHistorySettled(`${mode} Forward to top entry at 700`)
    expect(
      await page.evaluate(() => Math.abs(document.querySelector<HTMLElement>('.header')!.getBoundingClientRect().top)),
      `${mode}: Forward to Up entry after shrink lands at header top`,
    ).toBeLessThanOrEqual(2)
    expect(
      await page.evaluate(() => !!history.state?.scrolledToTop),
      `${mode}: Up entry keeps scrolledToTop mark after Forward`,
    ).toBe(true)

    await page.evaluate(() => history.back())
    await expect
      .poll(() => page.evaluate(() => (window as unknown as { _history_index: number })._history_index), {
        timeout: 5_000,
      })
      .toBe(savedSnap.idx)
    await waitHistorySettled(`${mode} Back at 700`)
    const refTopAfterBack = await page.evaluate(() => window._item('#sb_ref', true)!.elem!.getBoundingClientRect().top)
    expect(
      Math.abs(refTopAfterBack - savedSnap.refTop),
      `${mode}: #sb_ref stays within 2 px after shrink + Forward + Back: before=${savedSnap.refTop.toFixed(1)}, after=${refTopAfterBack.toFixed(1)}, diff=${(refTopAfterBack - savedSnap.refTop).toFixed(1)}`,
    ).toBeLessThanOrEqual(2)
  }

  try {
    await prepareAdminPersonal(page, '/')
    await expect.poll(() => page.evaluate(() => window.__hiddenAuthoritative), { timeout: 30_000 }).toBe(true)

    // Create enough notes so #sb_ref sits below the header and the column has plenty of scroll room at height 1000
    const filler = Array.from({ length: 16 }, (_, i) => {
      const idx = 16 - i
      const lines = Array.from({ length: 6 }, (_, l) => `Line ${l + 1} of scroll-base filler ${idx}.`).join('\n')
      return `#sb_fill_${idx}\n${lines}`
    })
    const notes = [
      ...filler.slice(0, 14),
      '#sb_ref\nScroll-base reference item below the header.\nSecond line of reference item.',
      ...filler.slice(14),
    ]
    await page.evaluate(async texts => {
      for (const t of texts) {
        window._create(t)
        await new Promise(r => setTimeout(r, 5))
      }
    }, notes)
    await waitAllSaved(page)
    await revealAllItems(page, '#sb_ref')

    // Verify in Body mode
    await verifyMode('body')

    // Switch to Page mode via real /_scroller + trusted tap on "Try Page once", then verify in Page mode
    await expect.poll(() => page.evaluate(() => window._server_confirmed), { timeout: 30_000 }).toBe(true)
    settling = true
    const chooser = await launchScroller(page)
    await chooser.locator('[data-scroller-choice="page"]').click()
    await waitForApp(page)
    settling = false
    await revealAllItems(page, '#sb_ref')
    await verifyMode('page')

    expect(pageErrors, 'no unexpected pageerrors').toEqual([])
  } finally {
    await ctx.close()
    await cleanupAccount(adminSnapshot)
  }
})


test('iPhone setup: header stays within 2 px when 85vh padding changes after load, while reader-scrolled and focused states stay put, in Body and Page mode', async ({
  browser,
  browserName,
}) => {
  const adminSnapshot = await snapshotAccount(ADMIN.uid)
  let settling = false
  const pageErrors: string[] = []
  const isAbort = makeWebKitAbortFilter(browserName, () => settling)

  const ctx = await browser.newContext({
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 2,
    hasTouch: true,
    userAgent: IPHONE_UA,
  })
  // Only mocks iOS platform detection (never sets any scroller state)
  await ctx.addInitScript(() => Object.defineProperty(Navigator.prototype, 'platform', { get: () => 'iPhone' }))
  const phone = await ctx.newPage()
  phone.on('pageerror', err => void (!isAbort(err) && pageErrors.push(err.message)))

  const waitFrames = () =>
    phone.evaluate(
      () => new Promise<void>(r => requestAnimationFrame(() => requestAnimationFrame(() => r()))),
    )

  const measure = () =>
    phone.evaluate(() => {
      const pad = document.querySelector<HTMLElement>('.column:first-child .column-padding')!
      const header = document.querySelector<HTMLElement>('.header')!
      const scroller = window._scroller!()
      return {
        mode: window._scroller_mode,
        padHeight: pad.offsetHeight,
        padInlineHeight: pad.style.height,
        headerTop: header.offsetTop,
        headerRectTop: header.getBoundingClientRect().top,
        scrollTop: scroller.scrollTop,
        activeId: document.activeElement?.id ?? '',
        clearTop: document.documentElement.hasAttribute('data-mindbox-clear-top'),
      }
    })

  const waitPaddingNear = async (expectedHeight: number, label: string) => {
    const expectedPad = 0.85 * expectedHeight
    await expect
      .poll(
        () =>
          phone.evaluate(
            exp => Math.abs(document.querySelector<HTMLElement>('.column:first-child .column-padding')!.offsetHeight - exp),
            expectedPad,
          ),
        {
          timeout: 10_000,
          message: `${label}: .column-padding offsetHeight reaches ~${expectedPad}`,
        },
      )
      .toBeLessThanOrEqual(4)
    await waitFrames()
  }

  const verifyMode = async (mode: 'body' | 'page') => {
    // Runs right after load has put the page at the header, before ANY navigation and ANY scroll
    await waitFrames()
    const before = await measure()
    expect(before.mode, `${mode}: active scroller mode`).toBe(mode)
    expect(before.padInlineHeight, `${mode}: iOS leaves .column-padding on CSS 85vh`).toBe('')
    expect(Math.abs(before.padHeight - 0.85 * 844), `${mode}: initial 85vh padding`).toBeLessThanOrEqual(4)
    expect(Math.abs(before.headerRectTop), `${mode}: load rests at header top`).toBeLessThanOrEqual(2)
    expect(before.clearTop, `${mode}: clear-top flag set at initial rest`).toBe(true)

    // 1. Grow viewport height 844 -> 1044 (+200 px -> ~+170 px in 85vh padding) before any navigation/scroll
    await phone.setViewportSize({ width: 390, height: 1044 })
    await waitPaddingNear(1044, `${mode} grown 1044`)
    const afterGrow = await measure()
    const padDeltaGrow = afterGrow.padHeight - before.padHeight
    expect(
      Math.abs(padDeltaGrow - 0.85 * 200),
      `${mode}: 85vh padding grew by ~170 px (got ${padDeltaGrow})`,
    ).toBeLessThanOrEqual(4)
    expect(
      Math.abs(afterGrow.headerRectTop),
      `${mode}: header stays within 2 px of top after 85vh growth (+${padDeltaGrow} px): rectTop=${afterGrow.headerRectTop.toFixed(1)}, headerTop=${afterGrow.headerTop}, scrollTop=${afterGrow.scrollTop.toFixed(1)}`,
    ).toBeLessThanOrEqual(2)

    // Shrink back 1044 -> 844 (-200 px -> ~-170 px in 85vh padding) while still resting at header
    await phone.setViewportSize({ width: 390, height: 844 })
    await waitPaddingNear(844, `${mode} shrunk 844`)
    const afterShrink = await measure()
    expect(
      Math.abs(afterShrink.headerRectTop),
      `${mode}: header stays within 2 px of top after 85vh shrink: rectTop=${afterShrink.headerRectTop.toFixed(1)}`,
    ).toBeLessThanOrEqual(2)

    // 2. Counterpart: after a small reader scroll away (+6 px, just past the 2 px band), the same height
    //    growth leaves scrollTop as it is; likewise after a +120 px scroll away across a height shrink
    await phone.evaluate(() => {
      const header = document.querySelector<HTMLElement>('.header')!
      window._scroller!().scrollTop = header.offsetTop + 6
    })
    await waitFrames()
    const smallScrolledBefore = await measure()
    expect(
      smallScrolledBefore.scrollTop - smallScrolledBefore.headerTop,
      `${mode}: premise: reader scrolled ~6 px below header`,
    ).toBeGreaterThanOrEqual(5)
    expect(
      smallScrolledBefore.scrollTop - smallScrolledBefore.headerTop,
      `${mode}: premise: reader scrolled only a few px past 2 px band`,
    ).toBeLessThanOrEqual(8)
    expect(smallScrolledBefore.clearTop, `${mode}: clear-top flag off when scrolled +6 px`).toBe(false)

    // Multi-step growth passing through the reader's scroll position (844 -> 851 puts header top ~723,
    // matching the reader's 723) must not turn a stationary reader into one following the header on 851 -> 1044
    await phone.setViewportSize({ width: 390, height: 851 })
    await waitPaddingNear(851, `${mode} small-scrolled step 851`)
    const smallScrolledMid = await measure()
    expect(
      Math.abs(smallScrolledMid.headerTop - smallScrolledBefore.scrollTop),
      `${mode}: intermediate 851 height brings header top within 2 px of reader scroll (headerTop=${smallScrolledMid.headerTop}, reader=${smallScrolledBefore.scrollTop.toFixed(1)})`,
    ).toBeLessThanOrEqual(2)
    expect(
      Math.abs(smallScrolledMid.scrollTop - smallScrolledBefore.scrollTop),
      `${mode}: intermediate 851 height leaves reader scroll unchanged (before=${smallScrolledBefore.scrollTop.toFixed(1)}, mid=${smallScrolledMid.scrollTop.toFixed(1)})`,
    ).toBeLessThanOrEqual(1)
    expect(smallScrolledMid.clearTop, `${mode}: clear-top flag on when 851 resize brings header onto stationary reader`).toBe(true)

    await phone.setViewportSize({ width: 390, height: 1044 })
    await waitPaddingNear(1044, `${mode} small-scrolled grown 1044`)
    const smallScrolledAfter = await measure()
    expect(
      Math.abs(smallScrolledAfter.padHeight - smallScrolledBefore.padHeight - 0.85 * 200),
      `${mode}: 85vh padding grew by ~170 px while scrolled away`,
    ).toBeLessThanOrEqual(4)
    expect(
      Math.abs(smallScrolledAfter.scrollTop - smallScrolledBefore.scrollTop),
      `${mode}: +6 px reader scroll stays put across 85vh growth (before=${smallScrolledBefore.scrollTop.toFixed(1)}, after=${smallScrolledAfter.scrollTop.toFixed(1)})`,
    ).toBeLessThanOrEqual(1)
    expect(smallScrolledAfter.clearTop, `${mode}: clear-top flag off when 1044 resize moves header past stationary reader`).toBe(false)

    await phone.evaluate(() => {
      const header = document.querySelector<HTMLElement>('.header')!
      window._scroller!().scrollTop = header.offsetTop + 120
    })
    await waitFrames()
    const farScrolledBefore = await measure()
    expect(
      farScrolledBefore.scrollTop - farScrolledBefore.headerTop,
      `${mode}: premise: reader scrolled ~120 px below header`,
    ).toBeGreaterThanOrEqual(115)

    await phone.setViewportSize({ width: 390, height: 844 })
    await waitPaddingNear(844, `${mode} far-scrolled shrunk 844`)
    const farScrolledAfter = await measure()
    expect(
      Math.abs(farScrolledAfter.scrollTop - farScrolledBefore.scrollTop),
      `${mode}: +120 px reader scroll stays put across 85vh shrink (before=${farScrolledBefore.scrollTop.toFixed(1)}, after=${farScrolledAfter.scrollTop.toFixed(1)})`,
    ).toBeLessThanOrEqual(1)

    // 3. Focused MindBox guard: while resting at the header with MindBox focused, the same change does not scroll
    await phone.evaluate(() => {
      const header = document.querySelector<HTMLElement>('.header')!
      window._scroll_to(header.offsetTop)
    })
    await waitFrames()
    await focusMindbox(phone)
    await waitFrames()
    const focusedBefore = await measure()
    expect(focusedBefore.activeId, `${mode}: premise: MindBox focused`).toBe('textarea-mindbox')
    expect(Math.abs(focusedBefore.headerRectTop), `${mode}: premise: resting at header before focused resize`).toBeLessThanOrEqual(2)

    await phone.setViewportSize({ width: 390, height: 1044 })
    await waitPaddingNear(1044, `${mode} focused grown 1044`)
    const focusedAfter = await measure()
    expect(focusedAfter.activeId, `${mode}: MindBox stays focused across 85vh growth`).toBe('textarea-mindbox')
    expect(
      Math.abs(focusedAfter.scrollTop - focusedBefore.scrollTop),
      `${mode}: focused MindBox stays put across 85vh growth (before=${focusedBefore.scrollTop.toFixed(1)}, after=${focusedAfter.scrollTop.toFixed(1)})`,
    ).toBeLessThanOrEqual(1)

    if (mode === 'body') {
      await phone.evaluate(() => (document.activeElement as HTMLElement | null)?.blur?.())
      await phone.setViewportSize({ width: 390, height: 844 })
      await waitPaddingNear(844, `${mode} end 844`)
    }
  }

  try {
    await prepareAdminPersonal(phone, '/')
    await expect.poll(() => phone.evaluate(() => window.__hiddenAuthoritative), { timeout: 30_000 }).toBe(true)

    // Create tall notes so even minimal hideIndex right after reload has >500 px of scroll room past headerTop
    const notes = Array.from({ length: 4 }, (_, i) => {
      const idx = 4 - i
      const lines = Array.from({ length: 30 }, (_, l) => `Line ${l + 1} of iPhone header-hold filler ${idx}.`).join('\n')
      return `#pt_fill_${idx} #_pin\n${lines}`
    })
    await phone.evaluate(async texts => {
      for (const t of texts) {
        window._create(t)
        await new Promise(r => setTimeout(r, 5))
      }
    }, notes)
    await waitAllSaved(phone)

    // Body mode: fresh plain reload (no navigation, no scroll after load)
    settling = true
    await phone.reload()
    await waitForApp(phone)
    settling = false
    await verifyMode('body')

    // Page mode: fresh load via /_scroller + trusted tap on "Try Page once"
    await expect.poll(() => phone.evaluate(() => window._server_confirmed), { timeout: 30_000 }).toBe(true)
    settling = true
    const chooser = await launchScroller(phone)
    await chooser.locator('[data-scroller-choice="page"]').click()
    await waitForApp(phone)
    settling = false
    await verifyMode('page')

    expect(pageErrors, 'no unexpected pageerrors').toEqual([])
  } finally {
    await ctx.close()
    await cleanupAccount(adminSnapshot)
  }
})

test('iPhone setup: Page mode with hide-top-edge adopts the measured top band directly as the page top, while option off, Body mode, and zero band keep plain top', async ({
  browser,
  browserName,
}) => {
  const adminSnapshot = await snapshotAccount(ADMIN.uid)
  let settling = false
  const pageErrors: string[] = []
  const isAbort = makeWebKitAbortFilter(browserName, () => settling)

  const BAND_KEY = '__e2e_top_band_px'
  const ctx = await browser.newContext({
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 2,
    hasTouch: true,
    userAgent: IPHONE_UA,
  })
  await ctx.addInitScript(bandKey => {
    Object.defineProperty(Navigator.prototype, 'platform', { get: () => 'iPhone' })
    window._measure_top_band = () => {
      const raw = sessionStorage.getItem(bandKey)
      return raw === null ? 20 : Number(raw)
    }
    type ScrollSample = { kind: string; scrollTop: number; headerTop: number; headerRectTop: number }
    const samples: ScrollSample[] = []
    ;(window as unknown as { __e2e_scroll_samples?: ScrollSample[] }).__e2e_scroll_samples = samples
    const record = (kind: string) => {
      const header = document.querySelector<HTMLElement>('.header')
      if (!header) return
      const sc =
        document.documentElement.dataset.scroller === 'page'
          ? ((document.scrollingElement as HTMLElement | null) ?? document.documentElement)
          : document.body
      if (!sc) return
      samples.push({
        kind,
        scrollTop: sc.scrollTop,
        headerTop: header.offsetTop,
        headerRectTop: header.getBoundingClientRect().top,
      })
    }
    const origScrollTo = Element.prototype.scrollTo
    if (typeof origScrollTo === 'function') {
      Element.prototype.scrollTo = function (this: Element, ...args: unknown[]) {
        const res = (origScrollTo as (...a: unknown[]) => unknown).apply(this, args)
        if (this === document.scrollingElement || this === document.documentElement || this === document.body) {
          record('scrollTo')
        }
        return res
      }
    }
    window.addEventListener('scroll', () => record('scroll'), { passive: true })
  }, BAND_KEY)

  const phone = await ctx.newPage()
  phone.on('pageerror', err => void (!isAbort(err) && pageErrors.push(err.message)))

  const waitFrames = () =>
    phone.evaluate(
      () => new Promise<void>(r => requestAnimationFrame(() => requestAnimationFrame(() => r()))),
    )

  const waitHistorySettled = async () => {
    await waitFrames()
    await expect
      .poll(
        () =>
          phone.evaluate(() => {
            const w = window as unknown as {
              _history_update_pending?: boolean
              _popstate_scroll_pending?: boolean
              _editor_change_pending?: boolean
            }
            return !w._history_update_pending && !w._popstate_scroll_pending && !w._editor_change_pending
          }),
        { timeout: 5_000 },
      )
      .toBe(true)
    await waitFrames()
  }

  const readState = () =>
    phone.evaluate(() => {
      const header = document.querySelector<HTMLElement>('.header')!
      const scroller = window._scroller!()
      const w = window as unknown as {
        __e2e_scroll_samples?: { kind: string; scrollTop: number; headerTop: number; headerRectTop: number }[]
        _history?: { scrolledToTop?: boolean; editorText?: string; scrollPosition?: number }[]
        _history_index?: number
      }
      const idx = w._history_index ?? -1
      const entry = idx >= 0 ? w._history?.[idx] : undefined
      const topBandVar = document.querySelector<HTMLElement>('.items')!.style.getPropertyValue('--top-band')
      const headerPadTop = getComputedStyle(header.querySelector<HTMLElement>('.header-container')!).paddingTop
      return {
        mode: window._scroller_mode,
        hideEdge: document.documentElement.dataset.scrollerHideEdge ?? null,
        topBandVar,
        headerPadTop,
        headerTop: header.offsetTop,
        headerRectTop: header.getBoundingClientRect().top,
        pageTop: window._page_top?.() ?? null,
        scrollTop: scroller.scrollTop,
        activeId: document.activeElement?.id ?? '',
        historyIndex: idx,
        scrolledToTopMark: entry?.scrolledToTop ?? null,
        samples: (w.__e2e_scroll_samples ?? []).slice(),
      }
    })

  const clearSamples = () =>
    phone.evaluate(() => {
      const w = window as unknown as { __e2e_scroll_samples?: unknown[] }
      if (w.__e2e_scroll_samples) w.__e2e_scroll_samples.length = 0
    })

  const setBand = (px: number) =>
    phone.evaluate(([k, v]) => sessionStorage.setItem(k, String(v)), [BAND_KEY, px] as const)

  const enterPage = async (hideEdge: boolean) => {
    await expect.poll(() => phone.evaluate(() => window._server_confirmed), { timeout: 30_000 }).toBe(true)
    settling = true
    const chooser = await launchScroller(phone)
    if (hideEdge) await chooser.locator('[data-scroller-opt="hide-top-edge"]').check()
    await chooser.locator('[data-scroller-choice="page"]').click()
    await waitForApp(phone)
    settling = false
    await waitFrames()
  }

  const waitPaddingNear = async (expectedHeight: number, label: string) => {
    const expectedPad = 0.85 * expectedHeight
    await expect
      .poll(
        () =>
          phone.evaluate(
            exp => Math.abs(document.querySelector<HTMLElement>('.column:first-child .column-padding')!.offsetHeight - exp),
            expectedPad,
          ),
        { timeout: 10_000, message: `${label}: .column-padding reaches ~${expectedPad}` },
      )
      .toBeLessThanOrEqual(4)
    await waitFrames()
  }

  const mainTodoRowNames = () =>
    phone.evaluate(() => {
      const main = [...document.querySelectorAll('.todoer-widget')].find(
        w => !w.closest('#cache-div, .column.hidden, .super-container.hidden') && !(w as unknown as { _snoozed?: boolean })._snoozed && !(w as unknown as { _delegated?: boolean })._delegated,
      )
      return [...(main?.querySelectorAll('.list > .list-item-container[data-id]') ?? [])].map(
        r => window._item(r.getAttribute('data-id')!, true)?.name ?? null,
      )
    })

  try {
    await prepareAdminPersonal(phone, '/')
    expect(await install(phone, 'todoer'), '/_install todoer').toBeNull()
    await waitAllSaved(phone)
    settling = true
    await phone.reload()
    await waitForApp(phone)
    settling = false
    await expect.poll(() => phone.evaluate(() => window._server_confirmed), { timeout: 30_000 }).toBe(true)
    await expect.poll(() => phone.evaluate(() => window.__hiddenAuthoritative), { timeout: 30_000 }).toBe(true)

    const notes = Array.from({ length: 4 }, (_, i) => {
      const idx = 4 - i
      const lines = Array.from({ length: 30 }, (_, l) => `Line ${l + 1} of top-band filler ${idx}.`).join('\n')
      return `#tb_fill_${idx} #_pin\n${lines}`
    })
    await phone.evaluate(async texts => {
      for (const t of texts) {
        window._create(t)
        await new Promise(r => setTimeout(r, 5))
      }
    }, notes)
    await phone.evaluate(() => (window._item('#todoer') as unknown as { eval: (s: string) => void }).eval('create_pinned_item()'))
    await expect.poll(() => phone.locator('.todoer-widget').count(), { timeout: 30_000 }).toBeGreaterThanOrEqual(1)
    await phone.evaluate(() => {
      window._create('#done completed items')
      window._create('#tb_solo\n#todo solo todo for empty-list top-band check')
    })
    await waitAllSaved(phone)

    // 1. Page mode with hide-top-edge ON and band = 20:
    // 1a. After initial load into Page mode with option ON: header top rests directly at -20
    await setBand(20)
    await enterPage(true)
    const afterLoad = await readState()
    expect([afterLoad.mode, afterLoad.hideEdge], 'Page mode with hide-top-edge active').toEqual(['page', '1'])
    expect(Math.abs(afterLoad.headerRectTop + 20), `Page+hideTopEdge load rests at -20 (got ${afterLoad.headerRectTop.toFixed(1)})`).toBeLessThanOrEqual(2)
    expect(afterLoad.samples.some(s => Math.abs(s.headerRectTop + 20) <= 2), 'load scroll log reached -20').toBe(true)
    expect(
      afterLoad.samples.filter(s => Math.abs(s.headerRectTop) <= 2),
      `load never rested at plain top 0 on the way: ${JSON.stringify(afterLoad.samples)}`,
    ).toEqual([])
    expect(afterLoad.topBandVar, 'band 20 sets --top-band').toBe('20px')
    expect(afterLoad.headerPadTop, 'band 20 keeps plain 10px .header-container padding-top').toBe('10px')

    const clearEmptyNoop = (label: string) =>
      phone.evaluate(() => {
        const ta = document.getElementById('textarea-mindbox') as HTMLTextAreaElement
        let inputs = 0
        const onInput = () => { inputs++ }
        ta.addEventListener('input', onInput)
        const beforeIdx = (window as unknown as { _history_index?: number })._history_index ?? -1
        const beforeActive = document.activeElement?.id ?? ''
        try {
          const cleared = window._mindbox_clear!()
          return {
            cleared,
            inputs,
            value: ta.value,
            activeSame: (document.activeElement?.id ?? '') === beforeActive,
            idxSame: ((window as unknown as { _history_index?: number })._history_index ?? -1) === beforeIdx,
          }
        } finally {
          ta.removeEventListener('input', onInput)
        }
      }).then(res => {
        expect(res, `${label}: _mindbox_clear on empty box does nothing`).toEqual({
          cleared: false,
          inputs: 0,
          value: '',
          activeSame: true,
          idxSame: true,
        })
      })

    const setMindboxForUndo = async (val: string) => {
      await phone.evaluate(t => {
        const ta = document.getElementById('textarea-mindbox') as HTMLTextAreaElement
        ta.blur()
        ta.value = t
        ta.dispatchEvent(new Event('input', { bubbles: true }))
      }, val)
      await waitHistorySettled()
      await focusMindbox(phone)
    }

    // 1a-reset. window._mindbox_clear() (empty no-op, focused clear + undo, unfocused clear without stealing focus),
    // legacy phone Reset dispatch for old clients, populated history above header, and zoom 0.85 rest at -20
    const beforeClearCount = await phone.evaluate(() => window.__items.length)
    await clearEmptyNoop('Page unfocused empty')
    await setMindboxForUndo('#tb_fill_1')
    expect(await phone.evaluate(() => window._mindbox_clear!()), 'Page focused _mindbox_clear returns true').toBe(true)
    await expect(mindbox(phone), 'Page focused _mindbox_clear emptied MindBox').toHaveValue('', { timeout: 5_000 })
    expect(await phone.evaluate(() => document.activeElement?.id ?? ''), 'Page focused _mindbox_clear keeps MindBox focus').toBe('textarea-mindbox')
    await phone.keyboard.press('ControlOrMeta+z')
    await expect(mindbox(phone), 'Page focused _mindbox_clear supports native undo').toHaveValue('#tb_fill_1', { timeout: 5_000 })
    expect(await phone.evaluate(() => window._mindbox_clear!()), 'Page second focused _mindbox_clear clears restored text').toBe(true)
    await expect(mindbox(phone), 'Page MindBox empty after second _mindbox_clear').toHaveValue('', { timeout: 5_000 })
    await waitHistorySettled()
    await clearEmptyNoop('Page focused empty')
    await mindbox(phone).fill('#tb_fill_2')
    await waitHistorySettled()
    expect(
      await phone.evaluate(() => {
        const el = document.querySelector<HTMLElement>('.header .editor .buttons > .button.clear')
        if (!el) return false
        el.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, composed: true, button: 0, buttons: 1 }))
        return true
      }),
      'phone Reset clear selector matched',
    ).toBe(true)
    await expect(mindbox(phone), 'phone Reset dispatch cleared MindBox').toHaveValue('', { timeout: 5_000 })
    await waitHistorySettled()
    expect(await phone.evaluate(() => window.__items.length), 'Clear paths created no item').toBe(beforeClearCount)
    const withHist = await phone.evaluate(() => {
      const header = document.querySelector<HTMLElement>('.header')!
      const hist = [...header.querySelectorAll<HTMLElement>('.history .history-item')].map(e => e.getBoundingClientRect().bottom)
      return {
        headerTop: header.getBoundingClientRect().top,
        histCount: hist.length,
        histMaxBottom: hist.length ? Math.max(...hist) : null,
      }
    })
    expect(withHist.histCount, 'populated history has at least 2 entries').toBeGreaterThanOrEqual(2)
    expect(
      withHist.histMaxBottom ?? 999,
      `populated history stays above header (count=${withHist.histCount}, maxBottom=${withHist.histMaxBottom?.toFixed(1)}, hdr=${withHist.headerTop.toFixed(1)})`,
    ).toBeLessThanOrEqual(withHist.headerTop)
    await mindbox(phone).fill('#tb_fill_1')
    await waitHistorySettled()
    await phone.evaluate(() => (document.activeElement as HTMLElement | null)?.blur?.())
    await waitFrames()
    expect(await phone.evaluate(() => document.activeElement?.id ?? ''), 'premise: unfocused before Page unfocused clear').toBe('')
    expect(await phone.evaluate(() => window._mindbox_clear!()), 'Page unfocused _mindbox_clear returns true').toBe(true)
    await expect(mindbox(phone), 'Page unfocused _mindbox_clear emptied MindBox').toHaveValue('', { timeout: 5_000 })
    expect(await phone.evaluate(() => document.activeElement?.id ?? ''), 'Page unfocused _mindbox_clear does not steal focus').toBe('')
    await waitHistorySettled()
    await phone.evaluate(() => window._scroll_to(window._page_top!()))
    await waitHistorySettled()

    type ResetEntry = { editorText?: string; scrollPosition?: number; final?: boolean; scrolledToTop?: boolean }
    type ResetWin = {
      _history?: ResetEntry[]
      _history_index?: number
      _mindboxApplied?: string
      _editor_change_pending?: boolean
      _mindboxDebounced?: boolean
    }
    const historyIndex = () => phone.evaluate(() => (window as unknown as ResetWin)._history_index ?? -1)
    const goHistory = async (dir: 'back' | 'forward', expectedIdx: number, label: string) => {
      await phone.evaluate(d => (d === 'back' ? history.back() : history.forward()), dir)
      await expect.poll(historyIndex, { timeout: 5_000, message: `${label}: ${dir} reaches index ${expectedIdx}` }).toBe(expectedIdx)
      await waitHistorySettled()
    }

    const checkResetFromScrolledQuery = async (label: string, query: string) => {
      expect(
        await asUser(phone, q => (window._item(q, true) as unknown as { select: () => boolean }).select(), query),
        `${label}: select ${query}`,
      ).toBe(true)
      await waitHistorySettled()
      await phone.evaluate(() => {
        ;(document.activeElement as HTMLElement | null)?.blur?.()
        window._scroll_to(window._page_top!())
      })
      await waitHistorySettled()
      const turn = await asUser(
        phone,
        offset => {
          const w = window as unknown as ResetWin
          const sc = window._scroller!()
          const beforeIdx = w._history_index ?? -1
          const savedBefore = (history.state as ResetEntry | null)?.scrollPosition ?? null
          const pageTop = window._page_top?.() ?? 0
          sc.scrollTop = pageTop + offset
          const liveY = sc.scrollTop
          const acted = window._mindbox_reset!()
          const afterIdx = w._history_index ?? -1
          const departed = beforeIdx >= 0 ? w._history?.[beforeIdx] : undefined
          const current = afterIdx >= 0 ? w._history?.[afterIdx] : undefined
          return {
            acted,
            beforeIdx,
            afterIdx,
            savedBefore,
            liveY,
            appliedAfter: w._mindboxApplied,
            pendingAfter: w._editor_change_pending,
            debouncedAfter: w._mindboxDebounced,
            boxAfter: (document.getElementById('textarea-mindbox') as HTMLTextAreaElement).value,
            departedScroll: departed?.scrollPosition ?? null,
            currentText: current?.editorText ?? null,
            currentFinal: current?.final ?? null,
            currentUpMark: current?.scrolledToTop ?? null,
          }
        },
        250,
      )
      expect(turn.liveY - (turn.savedBefore ?? 0), `${label}: live scroll differs from saved offset before reset`).toBeGreaterThanOrEqual(150)
      expect(turn.acted, `${label}: _mindbox_reset returns true`).toBe(true)
      expect(turn.afterIdx, `${label}: _mindbox_reset advances history index by +1`).toBe(turn.beforeIdx + 1)
      expect(turn.appliedAfter, `${label}: _mindboxApplied is empty immediately`).toBe('')
      expect(turn.pendingAfter, `${label}: _editor_change_pending is false immediately`).toBe(false)
      expect(turn.debouncedAfter, `${label}: _mindboxDebounced is false immediately`).toBe(false)
      expect(turn.boxAfter, `${label}: MindBox is empty immediately`).toBe('')
      expect(turn.currentText, `${label}: reset entry editorText is empty`).toBe('')
      expect(turn.currentFinal, `${label}: reset entry is final`).toBe(true)
      expect(turn.currentUpMark, `${label}: reset entry has no Up mark`).toBeNull()
      expect(
        Math.abs((turn.departedScroll ?? -1) - turn.liveY),
        `${label}: departed entry stamped with live scroll position (saved=${turn.departedScroll}, live=${turn.liveY})`,
      ).toBeLessThanOrEqual(2)

      await waitHistorySettled()
      const atTop = await readState()
      expect(
        Math.abs(atTop.scrollTop - (atTop.pageTop ?? -1)),
        `${label}: viewport settles within 2 px of pageTop() (scrollTop=${atTop.scrollTop.toFixed(1)}, pageTop=${atTop.pageTop})`,
      ).toBeLessThanOrEqual(2)

      await goHistory('back', turn.beforeIdx, label)
      const afterBack = await phone.evaluate(() => ({
        box: (document.getElementById('textarea-mindbox') as HTMLTextAreaElement).value,
        applied: (window as unknown as ResetWin)._mindboxApplied,
        scrollTop: window._scroller!().scrollTop,
      }))
      expect(afterBack.box, `${label}: Back restores query`).toBe(query)
      expect(afterBack.applied, `${label}: Back restores _mindboxApplied`).toBe(query)
      expect(
        Math.abs(afterBack.scrollTop - turn.liveY),
        `${label}: Back restores live scroll offset within 2 px (expected=${turn.liveY.toFixed(1)}, got=${afterBack.scrollTop.toFixed(1)})`,
      ).toBeLessThanOrEqual(2)

      await goHistory('forward', turn.afterIdx, label)
      const afterFwd = await readState()
      expect(await mindbox(phone).inputValue(), `${label}: Forward restores empty MindBox`).toBe('')
      expect(
        await phone.evaluate(() => (window as unknown as ResetWin)._mindboxApplied),
        `${label}: Forward restores empty _mindboxApplied`,
      ).toBe('')
      expect(
        Math.abs(afterFwd.scrollTop - (afterFwd.pageTop ?? -1)),
        `${label}: Forward restores viewport within 2 px of pageTop() (scrollTop=${afterFwd.scrollTop.toFixed(1)}, pageTop=${afterFwd.pageTop})`,
      ).toBeLessThanOrEqual(2)
    }

    // 1a-reset-step. window._mindbox_reset() in Page mode (band 20) plus each branch once:
    await checkResetFromScrolledQuery('Page band 20', '#tb_fill_1')

    // Branch: non-final non-target query at top -> pushes +1, Back restores typed query, Forward restores empty at top
    await focusMindbox(phone)
    await mindbox(phone).fill('tb_fill')
    await waitHistorySettled()
    await phone.evaluate(() => window._scroll_to(window._page_top!()))
    await waitHistorySettled()
    const nonTargetPremise = await phone.evaluate(() => {
      const st = history.state as ResetEntry | null
      return {
        text: st?.editorText ?? null,
        final: st?.final ?? null,
        hasTarget: !!document.querySelector('.container.target'),
        distTop: Math.abs(window._scroller!().scrollTop - (window._page_top?.() ?? 0)),
      }
    })
    expect(nonTargetPremise.text, 'non-target premise: query applied').toBe('tb_fill')
    expect(nonTargetPremise.final, 'non-target premise: entry is not final').toBe(false)
    expect(nonTargetPremise.hasTarget, 'non-target premise: no .container.target').toBe(false)
    expect(nonTargetPremise.distTop, 'non-target premise: at pageTop()').toBeLessThanOrEqual(2)
    const nonTargetTurn = await asUser(phone, () => {
      const w = window as unknown as ResetWin
      const beforeIdx = w._history_index ?? -1
      const acted = window._mindbox_reset!()
      const afterIdx = w._history_index ?? -1
      const current = afterIdx >= 0 ? w._history?.[afterIdx] : undefined
      return {
        acted,
        beforeIdx,
        afterIdx,
        appliedAfter: w._mindboxApplied,
        boxAfter: (document.getElementById('textarea-mindbox') as HTMLTextAreaElement).value,
        currentFinal: current?.final ?? null,
        currentUpMark: current?.scrolledToTop ?? null,
      }
    })
    expect(nonTargetTurn.acted, 'non-target at top: _mindbox_reset returns true').toBe(true)
    expect(nonTargetTurn.afterIdx, 'non-target at top: pushes +1 entry').toBe(nonTargetTurn.beforeIdx + 1)
    expect(nonTargetTurn.appliedAfter, 'non-target at top: _mindboxApplied empty immediately').toBe('')
    expect(nonTargetTurn.boxAfter, 'non-target at top: MindBox empty').toBe('')
    expect(nonTargetTurn.currentFinal, 'non-target at top: entry is final').toBe(true)
    expect(nonTargetTurn.currentUpMark, 'non-target at top: no Up mark').toBeNull()
    await waitHistorySettled()
    await goHistory('back', nonTargetTurn.beforeIdx, 'non-target at top')
    expect(await mindbox(phone).inputValue(), 'non-target at top: Back restores typed query').toBe('tb_fill')
    await goHistory('forward', nonTargetTurn.afterIdx, 'non-target at top')
    expect(await mindbox(phone).inputValue(), 'non-target at top: Forward restores empty').toBe('')
    const nonTargetFwd = await readState()
    expect(Math.abs(nonTargetFwd.scrollTop - (nonTargetFwd.pageTop ?? -1)), 'non-target at top: Forward at pageTop()').toBeLessThanOrEqual(2)

    // Branch: pending text over a target (asserted pending before and cleared immediately after in one asUser turn)
    expect(
      await asUser(phone, () => (window._item('#tb_fill_1', true) as unknown as { select: () => boolean }).select()),
      'pending-text premise: select #tb_fill_1',
    ).toBe(true)
    await waitHistorySettled()
    const pendTextTurn = await asUser(
      phone,
      offset => {
        const w = window as unknown as ResetWin
        const sc = window._scroller!()
        const ta = document.getElementById('textarea-mindbox') as HTMLTextAreaElement
        const beforeIdx = w._history_index ?? -1
        ta.focus({ preventScroll: true })
        ta.setRangeText('x', ta.value.length, ta.value.length, 'end')
        ta.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: 'x' }))
        const pendingBefore = w._editor_change_pending === true
        const debouncedBefore = w._mindboxDebounced === true
        const appliedBefore = w._mindboxApplied
        sc.scrollTop = (window._page_top?.() ?? 0) + offset
        const liveY = sc.scrollTop
        const acted = window._mindbox_reset!()
        const afterIdx = w._history_index ?? -1
        const current = afterIdx >= 0 ? w._history?.[afterIdx] : undefined
        return {
          pendingBefore,
          debouncedBefore,
          appliedBefore,
          liveY,
          acted,
          beforeIdx,
          afterIdx,
          pendingAfter: w._editor_change_pending,
          debouncedAfter: w._mindboxDebounced,
          appliedAfter: w._mindboxApplied,
          boxAfter: ta.value,
          currentFinal: current?.final ?? null,
          currentUpMark: current?.scrolledToTop ?? null,
        }
      },
      250,
    )
    expect(pendTextTurn.pendingBefore, 'pending text over target: debounce pending before reset').toBe(true)
    expect(pendTextTurn.debouncedBefore, 'pending text over target: _mindboxDebounced true before reset').toBe(true)
    expect(pendTextTurn.appliedBefore, 'pending text over target: target still applied before reset').toBe('#tb_fill_1')
    expect(pendTextTurn.acted, 'pending text over target: _mindbox_reset returns true').toBe(true)
    expect(pendTextTurn.pendingAfter, 'pending text over target: pending cleared immediately').toBe(false)
    expect(pendTextTurn.debouncedAfter, 'pending text over target: _mindboxDebounced false immediately').toBe(false)
    expect(pendTextTurn.appliedAfter, 'pending text over target: _mindboxApplied empty immediately').toBe('')
    expect(pendTextTurn.boxAfter, 'pending text over target: MindBox empty immediately').toBe('')
    expect(pendTextTurn.afterIdx, 'pending text over target: advances index by +1').toBe(pendTextTurn.beforeIdx + 1)
    expect(pendTextTurn.currentFinal, 'pending text over target: entry is final').toBe(true)
    expect(pendTextTurn.currentUpMark, 'pending text over target: no Up mark').toBeNull()
    await waitHistorySettled()
    const pendTextTop = await readState()
    expect(Math.abs(pendTextTop.scrollTop - (pendTextTop.pageTop ?? -1)), 'pending text over target: settles at pageTop()').toBeLessThanOrEqual(2)
    await goHistory('back', pendTextTurn.beforeIdx, 'pending text over target')
    expect(await mindbox(phone).inputValue(), 'pending text over target: Back restores target query, discarding draft').toBe('#tb_fill_1')
    expect(Math.abs((await readState()).scrollTop - pendTextTurn.liveY), 'pending text over target: Back restores live scroll offset').toBeLessThanOrEqual(2)
    await goHistory('forward', pendTextTurn.afterIdx, 'pending text over target')
    expect(await mindbox(phone).inputValue(), 'pending text over target: Forward restores empty').toBe('')

    // Branch: pending deletion over a target (textarea empty while target still applied -> +1, no Up mark, immediate clear)
    expect(
      await asUser(phone, () => (window._item('#tb_fill_2', true) as unknown as { select: () => boolean }).select()),
      'pending-deletion premise: select #tb_fill_2',
    ).toBe(true)
    await waitHistorySettled()
    const pendDelTurn = await asUser(
      phone,
      offset => {
        const w = window as unknown as ResetWin
        const sc = window._scroller!()
        const ta = document.getElementById('textarea-mindbox') as HTMLTextAreaElement
        const beforeIdx = w._history_index ?? -1
        ta.focus({ preventScroll: true })
        ta.setRangeText('x', ta.value.length, ta.value.length, 'end')
        ta.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: 'x' }))
        ta.setRangeText('', 0, ta.value.length, 'end')
        ta.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'deleteContentBackward' }))
        const valueBefore = ta.value
        const pendingBefore = w._editor_change_pending === true
        const appliedBefore = w._mindboxApplied
        sc.scrollTop = (window._page_top?.() ?? 0) + offset
        const liveY = sc.scrollTop
        const acted = window._mindbox_reset!()
        const afterIdx = w._history_index ?? -1
        const current = afterIdx >= 0 ? w._history?.[afterIdx] : undefined
        return {
          valueBefore,
          pendingBefore,
          appliedBefore,
          liveY,
          acted,
          beforeIdx,
          afterIdx,
          pendingAfter: w._editor_change_pending,
          debouncedAfter: w._mindboxDebounced,
          appliedAfter: w._mindboxApplied,
          currentFinal: current?.final ?? null,
          currentUpMark: current?.scrolledToTop ?? null,
        }
      },
      250,
    )
    expect(pendDelTurn.valueBefore, 'pending deletion: textarea empty before reset').toBe('')
    expect(pendDelTurn.pendingBefore, 'pending deletion: debounce pending before reset').toBe(true)
    expect(pendDelTurn.appliedBefore, 'pending deletion: target still applied before reset').toBe('#tb_fill_2')
    expect(pendDelTurn.acted, 'pending deletion: _mindbox_reset returns true').toBe(true)
    expect(pendDelTurn.afterIdx, 'pending deletion: advances history index by +1 (not +2)').toBe(pendDelTurn.beforeIdx + 1)
    expect(pendDelTurn.pendingAfter, 'pending deletion: pending cleared immediately').toBe(false)
    expect(pendDelTurn.debouncedAfter, 'pending deletion: _mindboxDebounced false immediately').toBe(false)
    expect(pendDelTurn.appliedAfter, 'pending deletion: _mindboxApplied empty immediately').toBe('')
    expect(pendDelTurn.currentFinal, 'pending deletion: entry is final').toBe(true)
    expect(pendDelTurn.currentUpMark, 'pending deletion: no Up mark').toBeNull()
    await waitHistorySettled()
    const pendDelTop = await readState()
    expect(Math.abs(pendDelTop.scrollTop - (pendDelTop.pageTop ?? -1)), 'pending deletion: settles at pageTop()').toBeLessThanOrEqual(2)
    await goHistory('back', pendDelTurn.beforeIdx, 'pending deletion')
    expect(await mindbox(phone).inputValue(), 'pending deletion: Back restores #tb_fill_2').toBe('#tb_fill_2')
    expect(Math.abs((await readState()).scrollTop - pendDelTurn.liveY), 'pending deletion: Back restores live scroll offset').toBeLessThanOrEqual(2)
    await goHistory('forward', pendDelTurn.afterIdx, 'pending deletion')
    expect(await mindbox(phone).inputValue(), 'pending deletion: Forward restores empty').toBe('')

    // Branch: draft over empty entry below header -> delegates to Up (scrolledToTop: true), undone by Down
    await phone.evaluate(() => {
      ;(document.activeElement as HTMLElement | null)?.blur?.()
      window._scroller!().scrollTop = (window._page_top?.() ?? 0) + 250
    })
    await waitHistorySettled()
    const draftOverEmptyTurn = await asUser(
      phone,
      offset => {
        const w = window as unknown as ResetWin
        const sc = window._scroller!()
        const ta = document.getElementById('textarea-mindbox') as HTMLTextAreaElement
        const beforeIdx = w._history_index ?? -1
        ta.focus({ preventScroll: true })
        ta.setRangeText('tb_draft', 0, ta.value.length, 'end')
        ta.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: 'tb_draft' }))
        const pendingBefore = w._editor_change_pending === true
        const appliedBefore = w._mindboxApplied
        const pageTop = window._page_top?.() ?? 0
        sc.scrollTop = pageTop + offset
        const liveY = sc.scrollTop
        const acted = window._mindbox_reset!()
        const afterIdx = w._history_index ?? -1
        const current = afterIdx >= 0 ? w._history?.[afterIdx] : undefined
        return {
          pendingBefore,
          appliedBefore,
          pageTop,
          liveY,
          acted,
          beforeIdx,
          afterIdx,
          pendingAfter: w._editor_change_pending,
          debouncedAfter: w._mindboxDebounced,
          appliedAfter: w._mindboxApplied,
          boxAfter: ta.value,
          currentFinal: current?.final ?? null,
          currentUpMark: current?.scrolledToTop ?? null,
        }
      },
      250,
    )
    expect(draftOverEmptyTurn.pendingBefore, 'draft over empty: debounce pending before reset').toBe(true)
    expect(draftOverEmptyTurn.appliedBefore, 'draft over empty: applied query empty before reset').toBe('')
    expect(draftOverEmptyTurn.liveY - draftOverEmptyTurn.pageTop, 'draft over empty: started below header').toBeGreaterThanOrEqual(150)
    expect(draftOverEmptyTurn.acted, 'draft over empty: _mindbox_reset returns true').toBe(true)
    expect(draftOverEmptyTurn.pendingAfter, 'draft over empty: pending cleared immediately').toBe(false)
    expect(draftOverEmptyTurn.debouncedAfter, 'draft over empty: _mindboxDebounced false immediately').toBe(false)
    expect(draftOverEmptyTurn.appliedAfter, 'draft over empty: _mindboxApplied empty immediately').toBe('')
    expect(draftOverEmptyTurn.boxAfter, 'draft over empty: MindBox empty immediately').toBe('')
    expect(draftOverEmptyTurn.afterIdx, 'draft over empty: advances index by +1').toBe(draftOverEmptyTurn.beforeIdx + 1)
    expect(draftOverEmptyTurn.currentFinal, 'draft over empty: Up entry is final').toBe(true)
    expect(draftOverEmptyTurn.currentUpMark, 'draft over empty: Up mark set for Down undo').toBe(true)
    await waitHistorySettled()
    const draftAtTop = await readState()
    expect(Math.abs(draftAtTop.scrollTop - (draftAtTop.pageTop ?? -1)), 'draft over empty: settles at pageTop()').toBeLessThanOrEqual(2)
    await phone.keyboard.press('Control+Alt+ArrowDown')
    await expect.poll(historyIndex, { timeout: 5_000, message: 'draft over empty: Down undoes Up to beforeIdx' }).toBe(draftOverEmptyTurn.beforeIdx)
    await waitHistorySettled()
    const afterDraftDown = await readState()
    expect(await mindbox(phone).inputValue(), 'draft over empty: Down keeps empty MindBox').toBe('')
    expect(
      Math.abs(afterDraftDown.scrollTop - draftOverEmptyTurn.liveY),
      `draft over empty: Down restores scrolled offset within 2 px (expected=${draftOverEmptyTurn.liveY.toFixed(1)}, got=${afterDraftDown.scrollTop.toFixed(1)})`,
    ).toBeLessThanOrEqual(2)

    // Branch: empty box at top with Forward available -> zero steps and Forward still works;
    // plus passive call (without user origin) while scrolled down -> returns false, pushes nothing, Forward survives
    await phone.evaluate(() => {
      ;(document.activeElement as HTMLElement | null)?.blur?.()
      window._scroll_to(window._page_top!())
    })
    await waitHistorySettled()
    expect(
      await asUser(phone, () => (window._item('#tb_fill_3', true) as unknown as { select: () => boolean }).select()),
      'forward-branch premise: select #tb_fill_3',
    ).toBe(true)
    await waitHistorySettled()
    const fwdBranchIdx = await historyIndex()
    await goHistory('back', fwdBranchIdx - 1, 'forward-branch setup')
    const emptyAtTopTurn = await asUser(phone, () => {
      const w = window as unknown as ResetWin
      const beforeIdx = w._history_index ?? -1
      const acted = window._mindbox_reset!()
      return { acted, beforeIdx, afterIdx: w._history_index ?? -1 }
    })
    expect(emptyAtTopTurn.acted, 'empty at top with Forward: _mindbox_reset returns false').toBe(false)
    expect(emptyAtTopTurn.afterIdx, 'empty at top with Forward: zero history steps').toBe(emptyAtTopTurn.beforeIdx)

    // Passive refusal and opt-in focus toggle at Page band 20 before Forward (no scroll, no history step)
    const passiveAtTop = await phone.evaluate(() => {
      const w = window as unknown as ResetWin
      const acted = window._mindbox_reset!({ toggleFocus: true })
      return { acted, activeId: document.activeElement?.id ?? '', idx: w._history_index ?? -1 }
    })
    expect(passiveAtTop, 'passive _mindbox_reset({ toggleFocus: true }) at top refuses without focusing or pushing').toEqual({
      acted: false,
      activeId: '',
      idx: emptyAtTopTurn.beforeIdx,
    })
    const beforeOptIn = await readState()
    expect(Math.abs(beforeOptIn.headerRectTop + 20), 'opt-in premise: resting at band -20').toBeLessThanOrEqual(2)
    const optFocusIn = await asUser(phone, () => {
      const w = window as unknown as ResetWin
      const acted = window._mindbox_reset!({ toggleFocus: true })
      return {
        acted,
        activeId: document.activeElement?.id ?? '',
        idx: w._history_index ?? -1,
        scrollTop: window._scroller!().scrollTop,
        headerRectTop: document.querySelector<HTMLElement>('.header')!.getBoundingClientRect().top,
      }
    })
    expect(Math.abs(optFocusIn.scrollTop - beforeOptIn.scrollTop), 'opt-in focus does not scroll page').toBeLessThanOrEqual(1)
    expect(Math.abs(optFocusIn.headerRectTop + 20), `opt-in focus keeps band -20 (got ${optFocusIn.headerRectTop.toFixed(1)})`).toBeLessThanOrEqual(2)
    expect(
      [optFocusIn.acted, optFocusIn.activeId, optFocusIn.idx],
      'opt-in at band 20 focuses MindBox with zero history steps',
    ).toEqual([true, 'textarea-mindbox', beforeOptIn.historyIndex])
    const optFocusOut = await asUser(phone, () => {
      const w = window as unknown as ResetWin
      const acted = window._mindbox_reset!({ toggleFocus: true })
      return { acted, activeId: document.activeElement?.id ?? '', idx: w._history_index ?? -1, scrollTop: window._scroller!().scrollTop }
    })
    expect(
      [optFocusOut.acted, optFocusOut.activeId, optFocusOut.idx],
      'second opt-in at band 20 blurs MindBox with zero history steps',
    ).toEqual([true, '', beforeOptIn.historyIndex])
    expect(Math.abs(optFocusOut.scrollTop - beforeOptIn.scrollTop), 'opt-in blur keeps scroll position').toBeLessThanOrEqual(1)

    await phone.evaluate(() => {
      window._scroller!().scrollTop = (window._page_top?.() ?? 0) + 250
    })
    await waitHistorySettled()
    const passiveReset = await phone.evaluate(() => {
      const w = window as unknown as ResetWin
      const beforeIdx = w._history_index ?? -1
      const beforeY = window._scroller!().scrollTop
      const acted = window._mindbox_reset!()
      return { acted, beforeIdx, afterIdx: w._history_index ?? -1, beforeY, afterY: window._scroller!().scrollTop }
    })
    expect(passiveReset.acted, 'passive _mindbox_reset without user origin returns false').toBe(false)
    expect(passiveReset.afterIdx, 'passive _mindbox_reset adds no history step').toBe(passiveReset.beforeIdx)
    expect(Math.abs(passiveReset.afterY - passiveReset.beforeY), 'passive _mindbox_reset does not scroll').toBeLessThanOrEqual(2)

    await goHistory('forward', fwdBranchIdx, 'empty at top with Forward')
    expect(await mindbox(phone).inputValue(), 'empty at top with Forward: Forward still restores #tb_fill_3').toBe('#tb_fill_3')

    // Pending deletion at top: root attribute stays unset until settled, and toggleFocus settles (+1 history) without blurring
    await phone.evaluate(() => window._scroll_to(window._page_top!()))
    await waitHistorySettled()
    const pendDelAttr = await phone.evaluate(
      () =>
        new Promise<{ value: string; pending: boolean; atTop: boolean; attr: boolean }>(resolve => {
          const w = window as unknown as ResetWin
          const ta = document.getElementById('textarea-mindbox') as HTMLTextAreaElement
          ta.focus({ preventScroll: true })
          ta.setRangeText('x', ta.value.length, ta.value.length, 'end')
          ta.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: 'x' }))
          ta.setRangeText('', 0, ta.value.length, 'end')
          ta.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'deleteContentBackward' }))
          requestAnimationFrame(() =>
            resolve({
              value: ta.value,
              pending: w._editor_change_pending === true,
              atTop: Math.abs(window._scroller!().scrollTop - window._page_top!()) <= 2,
              attr: document.documentElement.hasAttribute('data-mindbox-clear-top'),
            }),
          )
        }),
    )
    expect(pendDelAttr, 'pending deletion at top keeps data-mindbox-clear-top unset').toEqual({ value: '', pending: true, atTop: true, attr: false })
    await waitHistorySettled()
    expect(
      await phone.evaluate(() => document.documentElement.hasAttribute('data-mindbox-clear-top')),
      'settled deletion at top sets data-mindbox-clear-top',
    ).toBe(true)
    expect(
      await asUser(phone, () => (window._item('#tb_fill_3', true) as unknown as { select: () => boolean }).select()),
      'pending-deletion opt-in premise: select #tb_fill_3',
    ).toBe(true)
    await phone.evaluate(() => window._scroll_to(window._page_top!()))
    await waitHistorySettled()
    const pendDelOptIdx = await historyIndex()
    const pendDelOpt = await asUser(phone, () => {
      const w = window as unknown as ResetWin
      const ta = document.getElementById('textarea-mindbox') as HTMLTextAreaElement
      const beforeIdx = w._history_index ?? -1
      ta.focus({ preventScroll: true })
      ta.setRangeText('x', ta.value.length, ta.value.length, 'end')
      ta.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: 'x' }))
      ta.setRangeText('', 0, ta.value.length, 'end')
      ta.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'deleteContentBackward' }))
      const pendingBefore = w._editor_change_pending === true
      const acted = window._mindbox_reset!({ toggleFocus: true })
      return {
        pendingBefore,
        acted,
        pendingAfter: w._editor_change_pending === true,
        appliedAfter: w._mindboxApplied,
        activeId: document.activeElement?.id ?? '',
        beforeIdx,
        afterIdx: w._history_index ?? -1,
      }
    })
    expect(pendDelOpt, 'pending deletion at top with toggleFocus settles (+1 history) without blurring MindBox').toEqual({
      pendingBefore: true,
      acted: true,
      pendingAfter: false,
      appliedAfter: '',
      activeId: 'textarea-mindbox',
      beforeIdx: pendDelOptIdx,
      afterIdx: pendDelOptIdx + 1,
    })
    await phone.evaluate(() => {
      ;(document.activeElement as HTMLElement | null)?.blur?.()
      window._scroll_to(window._page_top!())
    })
    await waitHistorySettled()

    await phone.evaluate(() => void window._create('/_zoom 0.85', { command: true }))
    await expect.poll(() => phone.evaluate(() => parseFloat(getComputedStyle(document.querySelector<HTMLElement>('.items')!).zoom) || 1), { timeout: 10_000 }).toBeCloseTo(0.85, 2)
    await waitFrames()
    const z85 = await readState()
    expect(Math.abs(z85.headerRectTop + 20), `band 20 zoom 0.85 rests at -20 (got ${z85.headerRectTop.toFixed(1)})`).toBeLessThanOrEqual(2)
    await phone.evaluate(() => void window._create('/_zoom', { command: true }))
    await expect.poll(() => phone.evaluate(() => parseFloat(getComputedStyle(document.querySelector<HTMLElement>('.items')!).zoom) || 1), { timeout: 10_000 }).toBeCloseTo(1, 2)
    await waitAllSaved(phone)
    await waitFrames()

    // 1a-item. Item-side MindBox.focus() (util/core.js -> MindBox.scroll_to_header) while resting at -20 keeps -20
    expect(
      await phone.evaluate(() => typeof (window as unknown as { MindBox?: { focus?: unknown } }).MindBox?.focus),
      'premise: #util/core installed and initialized MindBox.focus',
    ).toBe('function')
    await clearSamples()
    await phone.evaluate(() => (window as unknown as { MindBox: { focus: () => void } }).MindBox.focus())
    await waitFrames()
    const afterMindBoxFocus = await readState()
    expect(afterMindBoxFocus.activeId, 'MindBox.focus() focused textarea-mindbox').toBe('textarea-mindbox')
    expect(Math.abs(afterMindBoxFocus.headerRectTop + 20), `MindBox.focus() at -20 leaves page at -20 (got ${afterMindBoxFocus.headerRectTop.toFixed(1)})`).toBeLessThanOrEqual(2)
    await phone.evaluate(() => (document.activeElement as HTMLElement | null)?.blur?.())
    await waitFrames()

    // 1b. Scroll away and back by the app's own way to the top (Ctrl+Alt+ArrowUp -> scrollToTopWithHistory)
    await phone.evaluate(() => {
      const header = document.querySelector<HTMLElement>('.header')!
      window._scroller!().scrollTop = header.offsetTop + 250
    })
    await waitHistorySettled()
    const scrolledAway = await readState()
    expect(scrolledAway.headerRectTop, 'premise: scrolled well below top').toBeLessThanOrEqual(-240)
    const beforeUpIdx = scrolledAway.historyIndex

    await clearSamples()
    await phone.keyboard.press('Control+Alt+ArrowUp')
    await expect.poll(() => readState().then(s => s.historyIndex), { timeout: 5_000 }).toBe(beforeUpIdx + 1)
    await waitHistorySettled()
    const afterTopKey = await readState()
    expect(Math.abs(afterTopKey.headerRectTop + 20), `Page+hideTopEdge Ctrl+Alt+Up rests at -20 (got ${afterTopKey.headerRectTop.toFixed(1)})`).toBeLessThanOrEqual(2)
    expect(afterTopKey.samples.some(s => Math.abs(s.headerRectTop + 20) <= 2), 'scroll-to-top log reached -20').toBe(true)
    expect(
      afterTopKey.samples.filter(s => Math.abs(s.headerRectTop) <= 2),
      `scroll-to-top never rested at plain top 0 on the way: ${JSON.stringify(afterTopKey.samples)}`,
    ).toEqual([])

    // Ctrl+Alt+ArrowDown undoes the Up to exact original index and scroll position within 2 px, then Up returns to -20
    await phone.keyboard.press('Control+Alt+ArrowDown')
    await expect.poll(() => readState().then(s => s.historyIndex), { timeout: 5_000 }).toBe(beforeUpIdx)
    await waitHistorySettled()
    const afterDown = await readState()
    expect(
      Math.abs(afterDown.scrollTop - scrolledAway.scrollTop),
      `Ctrl+Alt+Down restores exact scrollTop within 2 px (before=${scrolledAway.scrollTop.toFixed(1)}, after=${afterDown.scrollTop.toFixed(1)})`,
    ).toBeLessThanOrEqual(2)
    await phone.keyboard.press('Control+Alt+ArrowUp')
    await expect.poll(() => readState().then(s => s.historyIndex), { timeout: 5_000 }).toBe(beforeUpIdx + 1)
    await waitHistorySettled()
    const afterReUp = await readState()
    expect(Math.abs(afterReUp.headerRectTop + 20), `Page+hideTopEdge second Up rests at -20 (got ${afterReUp.headerRectTop.toFixed(1)})`).toBeLessThanOrEqual(2)

    // 1b-ctrl-up (B2). Nonempty focused MindBox with caret at end -> scroll away -> Ctrl+Alt+Up -> Ctrl+Up:
    // caret moves to 0, header stays at -20 within 2 px, Up mark stays true, and history index stays unchanged
    await focusMindbox(phone)
    await mindbox(phone).fill('tb_fill')
    await waitHistorySettled()
    await phone.evaluate(() => {
      const ta = document.getElementById('textarea-mindbox') as HTMLTextAreaElement
      ta.focus()
      ta.setSelectionRange(ta.value.length, ta.value.length)
      const header = document.querySelector<HTMLElement>('.header')!
      window._scroller!().scrollTop = header.offsetTop + 250
    })
    await waitHistorySettled()
    const b2BeforeUp = await readState()
    expect(b2BeforeUp.headerRectTop, 'B2 premise: scrolled below header with MindBox focused').toBeLessThanOrEqual(-240)
    await phone.keyboard.press('Control+Alt+ArrowUp')
    await expect.poll(() => readState().then(s => s.historyIndex), { timeout: 5_000 }).toBe(b2BeforeUp.historyIndex + 1)
    await waitHistorySettled()
    const b2AtTop = await readState()
    expect(Math.abs(b2AtTop.headerRectTop + 20), 'B2 premise: Ctrl+Alt+Up landed at -20').toBeLessThanOrEqual(2)
    expect(b2AtTop.scrolledToTopMark, 'B2 premise: Up mark set before Ctrl+Up').toBe(true)

    await phone.keyboard.press('Control+ArrowUp')
    await waitHistorySettled()
    const b2AfterCtrlUp = await phone.evaluate(() => {
      const ta = document.getElementById('textarea-mindbox') as HTMLTextAreaElement
      const header = document.querySelector<HTMLElement>('.header')!
      const w = window as unknown as { _history?: { scrolledToTop?: boolean }[]; _history_index?: number }
      const idx = w._history_index ?? -1
      return {
        selStart: ta.selectionStart,
        selEnd: ta.selectionEnd,
        textareaRectTop: ta.getBoundingClientRect().top,
        headerRectTop: header.getBoundingClientRect().top,
        upMark: idx >= 0 ? (w._history?.[idx]?.scrolledToTop ?? null) : null,
        historyIndex: idx,
      }
    })
    console.log(
      `[top_band B2 ${browserName}] caret=${b2AfterCtrlUp.selStart},${b2AfterCtrlUp.selEnd} ` +
        `headerRectTop=${b2AfterCtrlUp.headerRectTop.toFixed(2)} textareaRectTop=${b2AfterCtrlUp.textareaRectTop.toFixed(2)} ` +
        `upMark=${b2AfterCtrlUp.upMark} idx=${b2AfterCtrlUp.historyIndex}/${b2AtTop.historyIndex}`,
    )
    expect([b2AfterCtrlUp.selStart, b2AfterCtrlUp.selEnd], 'B2: first Ctrl+Up moves caret to 0').toEqual([0, 0])
    expect(Math.abs(b2AfterCtrlUp.headerRectTop + 20), `B2: Ctrl+Up in focused MindBox keeps header at -20 (got ${b2AfterCtrlUp.headerRectTop.toFixed(1)})`).toBeLessThanOrEqual(2)
    expect(b2AfterCtrlUp.upMark, 'B2: Up mark stays set after first Ctrl+Up').toBe(true)
    expect(b2AfterCtrlUp.historyIndex, 'B2: history index unchanged after first Ctrl+Up').toBe(b2AtTop.historyIndex)

    await mindbox(phone).fill('')
    await waitHistorySettled()
    await phone.evaluate(() => (document.activeElement as HTMLElement | null)?.blur?.())
    await waitFrames()

    // 1b-todoer-done (B1). Completing the sole todo while scrolled below header lands at -20 and counts as resting at top
    await expect.poll(mainTodoRowNames, { message: 'B1 premise: main list holds only #tb_solo', timeout: 10_000 }).toEqual(['#tb_solo'])
    const soloRow = phone.locator('.todoer-widget').first().locator('.list > .list-item-container', { hasText: '#tb_solo' }).locator('.list-item')
    await expect(soloRow, 'B1 premise: #tb_solo row visible').toBeVisible({ timeout: 10_000 })
    await soloRow.click()
    await expect(mindbox(phone), 'B1 premise: MindBox shows #tb_solo').toHaveValue('#tb_solo', { timeout: 10_000 })
    await waitHistorySettled()
    await phone.evaluate(() => {
      const header = document.querySelector<HTMLElement>('.header')!
      window._scroller!().scrollTop = header.offsetTop + 250
      ;(document.activeElement as HTMLElement | null)?.blur?.()
    })
    await waitHistorySettled()
    expect((await readState()).headerRectTop, 'B1 premise: scrolled below header before Done').toBeLessThanOrEqual(-240)
    await phone.keyboard.press('d')
    await expect.poll(mainTodoRowNames, { message: 'B1: main list emptied after solo Done', timeout: 15_000 }).toEqual([])
    await expect.poll(() => phone.evaluate(() => !(window as unknown as { _todoer_bin_busy?: boolean })._todoer_bin_busy), { timeout: 10_000 }).toBe(true)
    await expect(mindbox(phone), 'B1: MindBox cleared after solo Done').toHaveValue('', { timeout: 10_000 })
    await waitHistorySettled()
    const afterTodoDone = await readState()
    expect(Math.abs(afterTodoDone.headerRectTop + 20), `todoer empty-list Done rests at -20 (got ${afterTodoDone.headerRectTop.toFixed(1)})`).toBeLessThanOrEqual(2)
    await phone.keyboard.press('Control+Alt+ArrowUp')
    await waitFrames()
    const afterTodoDoneUp = await readState()
    expect(afterTodoDoneUp.historyIndex, 'todoer empty-list Done counts as resting at top (Ctrl+Alt+Up pushes no extra entry)').toBe(afterTodoDone.historyIndex)
    expect(Math.abs(afterTodoDoneUp.headerRectTop + 20), `todoer empty-list Done stays at -20 after Up (got ${afterTodoDoneUp.headerRectTop.toFixed(1)})`).toBeLessThanOrEqual(2)
    await waitAllSaved(phone)

    // 1c. After a reload back into Page mode with option ON: rests directly at -20 again
    await enterPage(true)
    const afterReload = await readState()
    expect([afterReload.mode, afterReload.hideEdge], 'reloaded into Page+hideTopEdge').toEqual(['page', '1'])
    expect(Math.abs(afterReload.headerRectTop + 20), `Page+hideTopEdge reload rests at -20 (got ${afterReload.headerRectTop.toFixed(1)})`).toBeLessThanOrEqual(2)
    expect(afterReload.samples.some(s => Math.abs(s.headerRectTop + 20) <= 2), 'reload scroll log reached -20').toBe(true)
    expect(
      afterReload.samples.filter(s => Math.abs(s.headerRectTop) <= 2),
      `reload never rested at plain top 0 on the way: ${JSON.stringify(afterReload.samples)}`,
    ).toEqual([])

    // 1d. iOS 85vh padding resize while resting at -20 holds -20; band change + resize while scrolled away
    //     invalidates cached _page_top() without jumping, then Up lands at 0 and subsequent growth holds 0
    expect(afterReload.activeId, 'premise: unfocused after reload').toBe('')
    await phone.setViewportSize({ width: 390, height: 944 })
    await waitPaddingNear(944, 'band resize 944')
    const afterGrow = await readState()
    expect(Math.abs(afterGrow.headerRectTop + 20), `Page+hideTopEdge holds -20 across 85vh growth (got ${afterGrow.headerRectTop.toFixed(1)})`).toBeLessThanOrEqual(2)
    await phone.setViewportSize({ width: 390, height: 844 })
    await waitPaddingNear(844, 'band resize 844')
    const afterShrink = await readState()
    expect(Math.abs(afterShrink.headerRectTop + 20), `Page+hideTopEdge holds -20 across 85vh shrink (got ${afterShrink.headerRectTop.toFixed(1)})`).toBeLessThanOrEqual(2)

    await phone.evaluate(() => {
      const header = document.querySelector<HTMLElement>('.header')!
      window._scroller!().scrollTop = header.offsetTop + 250
    })
    await waitHistorySettled()
    const awayBeforeResize = await readState()
    await setBand(0)
    await phone.setViewportSize({ width: 390, height: 944 })
    await waitPaddingNear(944, 'band-0 invalidate resize 944')
    const awayAfterResize = await readState()
    expect(Math.abs((awayAfterResize.pageTop ?? -1) - awayAfterResize.headerTop), `invalidation on resize updates _page_top() to plain headerTop (pageTop=${awayAfterResize.pageTop}, headerTop=${awayAfterResize.headerTop})`).toBeLessThanOrEqual(1)
    expect(Math.abs(awayAfterResize.scrollTop - awayBeforeResize.scrollTop), 'band change + resize while scrolled away causes no jump').toBeLessThanOrEqual(1)
    await phone.keyboard.press('Control+Alt+ArrowUp')
    await waitHistorySettled()
    const afterBandZeroUp = await readState()
    expect(Math.abs(afterBandZeroUp.headerRectTop), `band changed to 0 takes effect on next top rest (got ${afterBandZeroUp.headerRectTop.toFixed(1)})`).toBeLessThanOrEqual(2)
    expect(afterBandZeroUp.topBandVar, 'band 20->0 clears --top-band').toBe('')
    await phone.setViewportSize({ width: 390, height: 1044 })
    await waitPaddingNear(1044, 'band-0 grow 1044')
    const afterGrowAtZero = await readState()
    expect(Math.abs(afterGrowAtZero.headerRectTop), `band-0 top holds across subsequent growth (got ${afterGrowAtZero.headerRectTop.toFixed(1)})`).toBeLessThanOrEqual(2)
    await phone.setViewportSize({ width: 390, height: 844 })
    await waitPaddingNear(844, 'restore viewport 844')

    // 2. Page mode with hide-top-edge OFF (band seam still 20): plain top 0
    await setBand(20)
    await enterPage(false)
    const optionOff = await readState()
    expect([optionOff.mode, optionOff.hideEdge], 'Page mode with hide-top-edge OFF').toEqual(['page', null])
    expect(Math.abs(optionOff.headerRectTop), `Page option-off rests at plain top 0 (got ${optionOff.headerRectTop.toFixed(1)})`).toBeLessThanOrEqual(2)
    expect(optionOff.topBandVar, 'option-off leaves --top-band unset').toBe('')

    // 3. Body mode (band seam still 20): plain top 0
    settling = true
    await phone.reload()
    await waitForApp(phone)
    settling = false
    await waitFrames()
    const bodyMode = await readState()
    expect(bodyMode.mode, 'plain reload returns to Body mode').toBe('body')
    expect(Math.abs(bodyMode.headerRectTop), `Body mode rests at plain top 0 (got ${bodyMode.headerRectTop.toFixed(1)})`).toBeLessThanOrEqual(2)
    expect(bodyMode.topBandVar, 'Body mode leaves --top-band unset').toBe('')

    // 3b. Old layout (Body mode): _mindbox_clear() and header Clear behave the same (empty no-op, focused + undo, unfocused without stealing focus)
    await clearEmptyNoop('Body unfocused empty')
    await setMindboxForUndo('#tb_fill_1')
    expect(await phone.evaluate(() => window._mindbox_clear!()), 'Body focused _mindbox_clear returns true').toBe(true)
    await expect(mindbox(phone), 'Body focused _mindbox_clear emptied MindBox').toHaveValue('', { timeout: 5_000 })
    expect(await phone.evaluate(() => document.activeElement?.id ?? ''), 'Body focused _mindbox_clear keeps MindBox focus').toBe('textarea-mindbox')
    await phone.keyboard.press('ControlOrMeta+z')
    await expect(mindbox(phone), 'Body focused _mindbox_clear supports native undo').toHaveValue('#tb_fill_1', { timeout: 5_000 })
    await setMindboxForUndo('#tb_fill_1')
    expect(
      await phone.evaluate(() => {
        const el = document.querySelector<HTMLElement>('.header .editor .buttons > .button.clear')
        if (!el) return false
        el.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, composed: true, button: 0, buttons: 1 }))
        return true
      }),
      'Body header Clear selector matched',
    ).toBe(true)
    await expect(mindbox(phone), 'Body header Clear emptied MindBox').toHaveValue('', { timeout: 5_000 })
    expect(await phone.evaluate(() => document.activeElement?.id ?? ''), 'Body header Clear keeps MindBox focus').toBe('textarea-mindbox')
    await phone.keyboard.press('ControlOrMeta+z')
    await expect(mindbox(phone), 'Body header Clear supports native undo').toHaveValue('#tb_fill_1', { timeout: 5_000 })
    await phone.evaluate(() => (document.activeElement as HTMLElement | null)?.blur?.())
    await waitFrames()
    expect(await phone.evaluate(() => document.activeElement?.id ?? ''), 'premise: unfocused before Body unfocused clear').toBe('')
    expect(await phone.evaluate(() => window._mindbox_clear!()), 'Body unfocused _mindbox_clear returns true').toBe(true)
    await expect(mindbox(phone), 'Body unfocused _mindbox_clear emptied MindBox').toHaveValue('', { timeout: 5_000 })
    expect(await phone.evaluate(() => document.activeElement?.id ?? ''), 'Body unfocused _mindbox_clear does not steal focus').toBe('')
    await waitHistorySettled()
    await clearEmptyNoop('Body post-clear empty')
    await checkResetFromScrolledQuery('Body mode', '#tb_fill_1')
    await phone.evaluate(() => (document.activeElement as HTMLElement | null)?.blur?.())
    await waitHistorySettled()

    // 4. Page mode with hide-top-edge ON and band = 0: plain top 0
    await setBand(0)
    await enterPage(true)
    const bandZero = await readState()
    expect([bandZero.mode, bandZero.hideEdge], 'Page+hideTopEdge with band 0').toEqual(['page', '1'])
    expect(Math.abs(bandZero.headerRectTop), `Page+hideTopEdge band=0 rests at plain top 0 (got ${bandZero.headerRectTop.toFixed(1)})`).toBeLessThanOrEqual(2)
    expect(bandZero.topBandVar, 'band 0 leaves --top-band unset').toBe('')

    expect(pageErrors, 'no unexpected pageerrors').toEqual([])
  } finally {
    await ctx.close()
    await cleanupAccount(adminSnapshot)
  }
})

test('WebKit: Page mode with #key_buttons and #todoer keeps native scroll anchoring after header pull and Up/Down across phone zoom 1, HalfSheet band 20, and zoom 0.85', async ({
  browser,
  browserName,
}) => {
  test.skip(browserName !== 'webkit', 'WebKit-only scroll-anchoring regression (run with E2E_WEBKIT=1)')
  const adminSnapshot = await snapshotAccount(ADMIN.uid)
  let settling = false
  const pageErrors: string[] = []
  const isAbort = makeWebKitAbortFilter(browserName, () => settling)

  const waitFrames = (p: Page, n = 5) =>
    p.evaluate(async count => {
      for (let i = 0; i < count; i++) await new Promise(r => requestAnimationFrame(r))
    }, n)

  const waitMeasuredNodes = async (p: Page, label: string) => {
    await expect
      .poll(
        () =>
          p.evaluate(() => {
            const header = document.querySelector<HTMLElement>('.header')
            const itemsEl = document.querySelector<HTMLElement>('.items')
            const refEl = window._item('#tr_ref', true)?.elem as HTMLElement | undefined
            const refCol = refEl?.closest('.column') ?? null
            const firstBox = refCol?.querySelector<HTMLElement>('.super-container:not(.hidden)') ?? null
            const widget = document.querySelector<HTMLElement>(
              '.column:not(.hidden) .super-container:not(.hidden) .todoer-widget',
            )
            return Boolean(
              header &&
                itemsEl &&
                refEl &&
                firstBox &&
                widget &&
                refEl.getBoundingClientRect().height > 0 &&
                widget.getBoundingClientRect().height > 0,
            )
          }),
        { timeout: 15_000, message: `${label}: required DOM nodes mounted and measurable` },
      )
      .toBe(true)
  }

  const probeSynthetic = async (p: Page, label: string, deltaPx = 34) => {
    await waitFrames(p, 4)
    await waitMeasuredNodes(p, `${label} before synthetic grow`)
    const before = await p.evaluate(() => {
      const itemsEl = document.querySelector<HTMLElement>('.items')
      const refEl = window._item('#tr_ref', true)?.elem as HTMLElement | undefined
      const firstBox = refEl?.closest('.column')?.querySelector<HTMLElement>('.super-container:not(.hidden)') ?? null
      if (!itemsEl || !refEl || !firstBox) return null
      return {
        z: parseFloat(getComputedStyle(itemsEl).zoom) || 1,
        refTop: refEl.getBoundingClientRect().top,
        refOff: refEl.offsetTop,
        winY: window.scrollY,
        bodyTop: document.body.scrollTop,
        firstBottom: firstBox.getBoundingClientRect().bottom,
      }
    })
    expect(before, `${label}: pre-grow snapshot`).not.toBeNull()
    expect(before!.bodyTop, `${label}: body.scrollTop stays 0`).toBe(0)
    expect(before!.firstBottom, `${label}: first box wholly above viewport`).toBeLessThan(-20)

    const mutated = await p.evaluate(px => {
      const refEl = window._item('#tr_ref', true)?.elem as HTMLElement | undefined
      const firstBox = refEl?.closest('.column')?.querySelector<HTMLElement>('.super-container:not(.hidden)') ?? null
      if (!firstBox) return false
      firstBox.style.marginTop = `${px}px`
      return true
    }, deltaPx)
    expect(mutated, `${label}: applied synthetic marginTop`).toBe(true)

    try {
      await waitFrames(p, 5)
      await waitMeasuredNodes(p, `${label} after synthetic grow`)
      const grown = await p.evaluate(() => {
        const refEl = window._item('#tr_ref', true)?.elem as HTMLElement | undefined
        if (!refEl) return null
        return {
          refTop: refEl.getBoundingClientRect().top,
          refOff: refEl.offsetTop,
          winY: window.scrollY,
          bodyTop: document.body.scrollTop,
        }
      })
      expect(grown, `${label}: post-grow snapshot`).not.toBeNull()
      return {
        z: before!.z,
        dOff: Math.round((grown!.refOff - before!.refOff) * 10) / 10,
        dRef: Math.round((grown!.refTop - before!.refTop) * 10) / 10,
        dY: Math.round((grown!.winY - before!.winY) * 10) / 10,
        bodyTop: grown!.bodyTop,
      }
    } finally {
      await p.evaluate(() => {
        const refEl = window._item('#tr_ref', true)?.elem as HTMLElement | undefined
        const firstBox = refEl?.closest('.column')?.querySelector<HTMLElement>('.super-container:not(.hidden)') ?? null
        if (firstBox) firstBox.style.marginTop = ''
      })
      await waitFrames(p, 5)
    }
  }

  const STANDING_TODOS = 28
  const todoRows = (p: Page) => p.locator('.todoer-widget').first().locator('.list > .list-item-container')

  const snapTodoer = (p: Page) =>
    p.evaluate(() => {
      const itemsEl = document.querySelector<HTMLElement>('.items')
      const refEl = window._item('#tr_ref', true)?.elem as HTMLElement | undefined
      const widget = document.querySelector<HTMLElement>(
        '.column:not(.hidden) .super-container:not(.hidden) .todoer-widget',
      )
      const pinBox = widget?.closest<HTMLElement>('.super-container') ?? null
      if (!itemsEl || !refEl || !widget || !pinBox) return null
      const refRect = refEl.getBoundingClientRect()
      return {
        mode: window._scroller_mode,
        z: parseFloat(getComputedStyle(itemsEl).zoom) || 1,
        vh: window.innerHeight,
        scrollRoom: document.documentElement.scrollHeight - window.innerHeight - window.scrollY,
        refTop: refRect.top,
        refBottom: refRect.bottom,
        refOff: refEl.offsetTop,
        winY: window.scrollY,
        bodyTop: document.body.scrollTop,
        widgetH: widget.getBoundingClientRect().height,
        widgetBottom: widget.getBoundingClientRect().bottom,
        pinBottom: pinBox.getBoundingClientRect().bottom,
      }
    })

  const diffTodoer = (
    a: NonNullable<Awaited<ReturnType<typeof snapTodoer>>>,
    b: NonNullable<Awaited<ReturnType<typeof snapTodoer>>>,
  ) => ({
    z: a.z,
    dH: Math.round((b.widgetH - a.widgetH) * 10) / 10,
    dOff: Math.round((b.refOff - a.refOff) * 10) / 10,
    dRef: Math.round((b.refTop - a.refTop) * 10) / 10,
    dY: Math.round((b.winY - a.winY) * 10) / 10,
    bodyTop: b.bodyTop,
  })

  const setExtraSnoozed = (p: Page, snoozed: number) =>
    p.evaluate(until => {
      const extra = window._item('#tr_extra', true)
      if (extra) extra.global_store = { _todoer: { snoozed: until } }
    }, snoozed)

  const probeTodoerPair = async (p: Page, label: string) => {
    await waitFrames(p, 4)
    await waitMeasuredNodes(p, `${label} before todoer grow`)
    const before = await snapTodoer(p)
    expect(before, `${label}: pre-todoer snapshot`).not.toBeNull()
    expect(before!.mode, `${label}: active scroller is Page`).toBe('page')
    expect(before!.bodyTop, `${label}: body.scrollTop stays 0 before pair`).toBe(0)
    expect(before!.refTop, `${label}: #tr_ref visible inside viewport`).toBeGreaterThan(20)
    expect(before!.refBottom, `${label}: #tr_ref wholly inside viewport`).toBeLessThan(before!.vh - 20)
    expect(before!.scrollRoom, `${label}: scroll room below viewport`).toBeGreaterThan(200)
    expect(before!.pinBottom, `${label}: whole #_pin well above viewport`).toBeLessThan(-200)
    expect(before!.widgetBottom, `${label}: todoer widget well above viewport`).toBeLessThan(-200)

    let restored = false
    await setExtraSnoozed(p, 0)
    try {
      await expect(todoRows(p)).toHaveCount(STANDING_TODOS + 1, { timeout: 15_000 })
      await waitFrames(p, 5)
      await waitMeasuredNodes(p, `${label} after todoer grow`)
      const grown = await snapTodoer(p)
      expect(grown, `${label}: post-add snapshot`).not.toBeNull()

      await setExtraSnoozed(p, Date.now() + 3_600_000)
      await expect(todoRows(p)).toHaveCount(STANDING_TODOS, { timeout: 15_000 })
      restored = true
      await waitFrames(p, 5)
      await waitMeasuredNodes(p, `${label} after todoer shrink`)
      const shrunk = await snapTodoer(p)
      expect(shrunk, `${label}: post-remove snapshot`).not.toBeNull()
      return { add: diffTodoer(before!, grown!), remove: diffTodoer(grown!, shrunk!) }
    } finally {
      if (!restored) {
        await setExtraSnoozed(p, Date.now() + 3_600_000)
        await expect(todoRows(p)).toHaveCount(STANDING_TODOS, { timeout: 15_000 })
      }
    }
  }

  // Seed real #todoer, real #key_buttons, #_pin, standing todos, filler, and #tr_ref once
  const setupCtx = await browser.newContext()
  const setupPage = await setupCtx.newPage()
  setupPage.on('pageerror', err => void (!isAbort(err) && pageErrors.push(err.message)))
  try {
    await prepareAdminPersonal(setupPage, '/')
    expect(await install(setupPage, 'todoer'), '/_install todoer').toBeNull()
    expect(await install(setupPage, 'key_buttons'), '/_install key_buttons').toBeNull()
    await waitAllSaved(setupPage)
    settling = true
    await setupPage.reload()
    await waitForApp(setupPage)
    settling = false
    await expect.poll(() => setupPage.evaluate(() => window._server_confirmed), { timeout: 30_000 }).toBe(true)
    await setupPage.evaluate(() =>
      (window._item('#todoer') as unknown as { eval: (s: string) => void }).eval('create_pinned_item()'),
    )
    await expect.poll(() => setupPage.locator('.todoer-widget').count(), { timeout: 30_000 }).toBeGreaterThanOrEqual(1)
    await waitAllSaved(setupPage)

    const filler = Array.from({ length: 16 }, (_, i) => {
      const idx = 16 - i
      const lines = Array.from({ length: 6 }, (_, l) => `Line ${l + 1} of anchoring filler note ${idx}.`).join('\n')
      return `#tr_fill_${idx}\n${lines}`
    })
    const notes = [
      ...filler.slice(0, 8),
      '#tr_ref\nReference line below todo list for WebKit anchoring regression check.\nSecond line.\nThird line.',
      ...filler.slice(8),
      ...Array.from({ length: STANDING_TODOS }, (_, i) => {
        const idx = STANDING_TODOS - i
        const tag = String(idx).padStart(2, '0')
        return `#tr_t${tag}\n#todo standing todo item ${idx}`
      }),
      '#tr_extra\n#todo extra toggleable item',
    ]
    await setupPage.evaluate(async texts => {
      for (const t of texts) {
        window._create(t)
        await new Promise(r => setTimeout(r, 5))
      }
    }, notes)
    await waitAllSaved(setupPage)
    await setExtraSnoozed(setupPage, Date.now() + 3_600_000)
    await expect(todoRows(setupPage)).toHaveCount(STANDING_TODOS, { timeout: 15_000 })
    await waitAllSaved(setupPage)
    await expect
      .poll(
        () =>
          setupPage.evaluate(() => {
            const id = window._item('#tr_extra', true)?.saved_id
            return id ? window.__hiddenSettled(`global_store_${id}`) : false
          }),
        { timeout: 15_000 },
      )
      .toBe(true)
  } finally {
    await setupCtx.close()
  }

  const geometries: {
    label: string
    viewport: { width: number; height: number }
    bandPx?: number
    zoom?: number
    overscrollAboveHeader: boolean
  }[] = [
    { label: 'phone_390_z1_overscroll', viewport: { width: 390, height: 844 }, overscrollAboveHeader: true },
    {
      label: 'halfsheet_469_z1_band20_overscroll',
      viewport: { width: 469, height: 649 },
      bandPx: 20,
      overscrollAboveHeader: true,
    },
    { label: 'phone_390_z085', viewport: { width: 390, height: 844 }, zoom: 0.85, overscrollAboveHeader: false },
  ]

  try {
    for (const g of geometries) {
      const ctx = await browser.newContext({
        viewport: g.viewport,
        deviceScaleFactor: 2,
        isMobile: true,
        hasTouch: true,
        userAgent: IPHONE_UA,
      })
      await ctx.addInitScript(
        ({ bandPx }) => {
          Object.defineProperty(Navigator.prototype, 'platform', { get: () => 'iPhone' })
          if (bandPx !== undefined) window._measure_top_band = () => bandPx
        },
        { bandPx: g.bandPx },
      )
      const phone = await ctx.newPage()
      phone.on('pageerror', err => void (!isAbort(err) && pageErrors.push(err.message)))
      try {
        await prepareAdminPersonal(phone, '/')
        await expect.poll(() => phone.evaluate(() => window.__hiddenAuthoritative), { timeout: 30_000 }).toBe(true)
        settling = true
        const chooser = await launchScroller(phone)
        await chooser.locator('[data-scroller-opt="hide-top-edge"]').check()
        await chooser.locator('[data-scroller-choice="page"]').click()
        await waitForApp(phone)
        settling = false

        await expect.poll(() => phone.evaluate(() => window._server_confirmed), { timeout: 30_000 }).toBe(true)
        await expect(todoRows(phone)).toHaveCount(STANDING_TODOS, {
          timeout: 30_000,
        })
        await expect(phone.locator('.key-buttons[data-key-buttons="bar"]')).toBeVisible({ timeout: 20_000 })
        await revealAllItems(phone)

        if (g.zoom && g.zoom !== 1) {
          await phone.evaluate(z => void window._create(`/_zoom ${z}`, { command: true }), g.zoom)
          await expect(phone.locator('.items.zoomed')).toHaveCount(1, { timeout: 10_000 })
          await waitFrames(phone, 4)
        }

        await waitMeasuredNodes(phone, `${g.label} initial setup`)
        const setup = await phone.evaluate(() => {
          const header = document.querySelector<HTMLElement>('.header')
          const refEl = window._item('#tr_ref', true)?.elem as HTMLElement | undefined
          const itemsEl = document.querySelector<HTMLElement>('.items')
          if (!header || !refEl || !itemsEl) return null
          const z = parseFloat(getComputedStyle(itemsEl).zoom) || 1
          const rawHeaderTop = header.offsetTop * z
          const headerTop = window._page_top?.() ?? rawHeaderTop
          const band = Math.round((headerTop - rawHeaderTop) * 10) / 10
          const topBandVar = itemsEl.style.getPropertyValue('--top-band')
          const targetY = Math.max(Math.round(headerTop + 420), Math.round(refEl.offsetTop * z - 260))
          window._scroll_to(targetY)
          return {
            mode: window._scroller_mode,
            coarse: matchMedia('(pointer: coarse)').matches,
            z,
            rawHeaderTop,
            headerTop,
            band,
            topBandVar,
            targetY,
          }
        })
        expect(setup, `${g.label}: setup state`).not.toBeNull()
        expect([setup!.mode, setup!.coarse], `${g.label}: Page mode with coarse pointer`).toEqual(['page', true])
        expect(setup!.z, `${g.label}: achieved zoom`).toBeCloseTo(g.zoom ?? 1, 2)
        expect(setup!.band, `${g.label}: achieved top band`).toBe(g.bandPx ?? 0)
        expect(setup!.topBandVar, `${g.label}: achieved --top-band var`).toBe(g.bandPx ? `${g.bandPx}px` : '')
        await expect
          .poll(
            () =>
              phone.evaluate(() =>
                typeof history.state?.scrollPosition === 'number'
                  ? Math.abs(history.state.scrollPosition - window.scrollY)
                  : 9999,
              ),
            { timeout: 5_000, message: `${g.label}: history scrollPosition settled` },
          )
          .toBeLessThanOrEqual(2)

        const before = await probeSynthetic(phone, `${g.label} before`)
        expect(before.dOff, `${g.label}: before synthetic grew layout`).toBeGreaterThan(20)
        expect(Math.abs(before.dRef), `${g.label}: before synthetic ref steady (dRef=${before.dRef})`).toBeLessThanOrEqual(
          1.5,
        )
        expect(
          Math.abs(before.dY - before.dOff * before.z),
          `${g.label}: before synthetic scrollY absorbed growth`,
        ).toBeLessThanOrEqual(2)

        if (g.overscrollAboveHeader) {
          await waitMeasuredNodes(phone, `${g.label} before overscroll`)
          const pullTarget = await phone.evaluate(() => {
            const header = document.querySelector<HTMLElement>('.header')
            const itemsEl = document.querySelector<HTMLElement>('.items')
            if (!header || !itemsEl) return null
            const z = parseFloat(getComputedStyle(itemsEl).zoom) || 1
            const target = Math.max(0, Math.round(header.offsetTop * z - 5))
            window._scroll_to(target)
            return target
          })
          expect(pullTarget, `${g.label}: pulled 5 px above header`).not.toBeNull()
          await waitFrames(phone, 4)
          const pullAchieved = await phone.evaluate(() => {
            const btn = document.querySelector<HTMLElement>('.header .button')
            return {
              scrollY: window.scrollY,
              btnPaddingTop: parseFloat(btn?.style.paddingTop ?? ''),
            }
          })
          expect(
            Math.abs(pullAchieved.scrollY - pullTarget!),
            `${g.label}: achieved pull scrollY=${pullAchieved.scrollY} near target=${pullTarget}`,
          ).toBeLessThanOrEqual(2)
          expect(
            pullAchieved.scrollY,
            `${g.label}: achieved pull landed above rawHeaderTop=${setup!.rawHeaderTop}`,
          ).toBeLessThan(setup!.rawHeaderTop - 2)
          expect(
            pullAchieved.btnPaddingTop,
            `${g.label}: onScroll shrank .header .button paddingTop at 5 px pull (got ${pullAchieved.btnPaddingTop})`,
          ).toBeGreaterThanOrEqual(7)
          expect(
            pullAchieved.btnPaddingTop,
            `${g.label}: onScroll shrank .header .button paddingTop below 15 px at 5 px pull (got ${pullAchieved.btnPaddingTop})`,
          ).toBeLessThanOrEqual(12)
          await phone.evaluate(y => window._scroll_to(y), setup!.targetY)
          await expect
            .poll(
              () =>
                phone.evaluate(() =>
                  typeof history.state?.scrollPosition === 'number'
                    ? Math.abs(history.state.scrollPosition - window.scrollY)
                    : 9999,
                ),
              { timeout: 5_000, message: `${g.label}: history scrollPosition settled after overscroll` },
            )
            .toBeLessThanOrEqual(2)
        }

        await phone.keyboard.press('Control+Alt+ArrowUp')
        await expect
          .poll(() => phone.evaluate(ht => Math.abs(window.scrollY - ht), setup!.headerTop), { timeout: 5_000 })
          .toBeLessThanOrEqual(3)
        await phone.keyboard.press('Control+Alt+ArrowDown')
        await expect
          .poll(() => phone.evaluate(y => Math.abs(window.scrollY - y), setup!.targetY), { timeout: 5_000 })
          .toBeLessThanOrEqual(3)

        const after = await probeSynthetic(phone, `${g.label} after`)
        const todoer = await probeTodoerPair(phone, `${g.label} todoer`)
        const afterPair = await probeSynthetic(phone, `${g.label} after todoer pair`)
        console.log(
          `[scroller_trial webkit-kb] ${g.label}: before=${JSON.stringify(before)} after=${JSON.stringify(after)} todoer=${JSON.stringify(todoer)} afterPair=${JSON.stringify(afterPair)}`,
        )

        for (const [tag, res] of [
          ['after', after],
          ['after todoer pair', afterPair],
        ] as const) {
          expect(res.dOff, `${g.label}: ${tag} synthetic grew layout`).toBeGreaterThan(20)
          expect(
            Math.abs(res.dRef),
            `${g.label}: ${tag} synthetic growth kept #tr_ref steady (dRef=${res.dRef}, dY=${res.dY})`,
          ).toBeLessThanOrEqual(1.5)
          expect(
            Math.abs(res.dY - res.dOff * res.z),
            `${g.label}: ${tag} synthetic growth absorbed by scrollY (dY=${res.dY}, expected=${(res.dOff * res.z).toFixed(1)})`,
          ).toBeLessThanOrEqual(2)
          expect(res.bodyTop, `${g.label}: ${tag} body.scrollTop stayed 0`).toBe(0)
        }

        for (const [act, dir, res] of [
          ['add', 1, todoer.add],
          ['remove', -1, todoer.remove],
        ] as const) {
          expect(res.dH * dir, `${g.label}: real todoer ${act} changed widget height by one row (dH=${res.dH})`).toBeGreaterThan(12)
          expect(res.dH * dir, `${g.label}: real todoer ${act} bounded to one row (dH=${res.dH})`).toBeLessThan(60)
          expect(
            res.dOff * dir,
            `${g.label}: #tr_ref offsetTop moved with real todoer ${act} (dOff=${res.dOff})`,
          ).toBeGreaterThan(15)
          expect(
            Math.abs(res.dRef),
            `${g.label}: real todoer ${act} kept #tr_ref steady (dRef=${res.dRef}, dY=${res.dY})`,
          ).toBeLessThanOrEqual(1.5)
          expect(
            Math.abs(res.dY - res.dOff * res.z),
            `${g.label}: real todoer ${act} absorbed by scrollY (dY=${res.dY}, expected=${(res.dOff * res.z).toFixed(1)})`,
          ).toBeLessThanOrEqual(2)
          expect(res.bodyTop, `${g.label}: body.scrollTop stayed 0 on todoer ${act}`).toBe(0)
        }
        await waitAllSaved(phone)
        await expect
          .poll(
            () =>
              phone.evaluate(() => {
                const id = window._item('#tr_extra', true)?.saved_id
                return id ? window.__hiddenSettled(`global_store_${id}`) : false
              }),
            { timeout: 15_000 },
          )
          .toBe(true)
      } finally {
        await ctx.close()
      }
    }
    expect(pageErrors, 'no unexpected pageerrors').toEqual([])
  } finally {
    await cleanupAccount(adminSnapshot)
  }
})

test('remembered Page flow: real taps with both options, reload, ?scroller=body override & clean resume, interrupted start, chooser Reset, stale warning, and direct Reset via app modal', async ({
  browser,
  browserName,
}) => {
  const adminSnapshot = await snapshotAccount(ADMIN.uid)
  const aliceSnapshot = await snapshotAccount(ALICE.uid)
  let settling = false
  const pageErrors: string[] = []
  const isAbort = makeWebKitAbortFilter(browserName, () => settling)
  const ctx = await browser.newContext()
  await ctx.addInitScript(() => {
    try {
      if (sessionStorage.getItem('e2e_stall_once') !== '1') return
      sessionStorage.removeItem('e2e_stall_once')
      ;(window as unknown as { _initialize_stall_ms?: number })._initialize_stall_ms = 60_000
    } catch {}
  })
  const page = await ctx.newPage()
  page.on('pageerror', err => void (!isAbort(err) && pageErrors.push(err.message)))
  const chooser = page.locator(`#${SCROLLER_CHOOSER_ID}`)
  const modal = page.locator('.background.visible .modal')

  const waitReady = async () => {
    await expect.poll(() => page.evaluate(() => window._server_confirmed), { timeout: 30_000 }).toBe(true)
    await expect.poll(() => page.evaluate(() => window.__hiddenAuthoritative), { timeout: 30_000 }).toBe(true)
    await waitAllSaved(page)
  }
  const nav = async (url?: string) => {
    settling = true
    if (url) await page.goto(url)
    else await page.reload()
    await waitForApp(page)
    settling = false
    await expect(chooser).toHaveCount(0)
  }
  const openChooser = async () => {
    await waitReady()
    settling = true
    await launchScroller(page)
  }
  const facts = () =>
    page.evaluate(key => {
      const raw = localStorage.getItem(key)
      return {
        mode: window._scroller_mode,
        isRoot: window._scroller?.() === document.scrollingElement,
        isBody: window._scroller?.() === document.body,
        scrollerAttr: document.documentElement.getAttribute('data-scroller'),
        edgeAttr: document.documentElement.getAttribute('data-scroller-hide-edge'),
        backdropAttr: document.documentElement.getAttribute('data-scroller-hide-backdrop'),
        pref: raw ? JSON.parse(raw) : null,
      }
    }, SCROLLER_PREF_KEY)
  const bodyFacts = (pref: unknown) => ({ mode: 'body', isRoot: false, isBody: true, scrollerAttr: null, edgeAttr: null, backdropAttr: null, pref })
  const pageFacts = (edge: boolean, backdrop: boolean, attempt: string | null = null) => ({
    mode: 'page', isRoot: true, isBody: false, scrollerAttr: 'page', edgeAttr: edge ? '1' : null, backdropAttr: backdrop ? '1' : null,
    pref: { v: 1, hideTopEdge: edge, hideModalBackdrop: backdrop, attempt },
  })
  const assertModalSyntheticRefused = async () => {
    expect(
      await page.evaluate(key => {
        const btn = document.querySelector<HTMLElement>('.background.visible .modal .button.confirm')
        btn?.click()
        btn?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }))
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', bubbles: true, cancelable: true }))
        return { visible: Boolean(document.querySelector('.background.visible .modal')), hasPref: localStorage.getItem(key) !== null }
      }, SCROLLER_PREF_KEY),
      'synthetic pointer/key activation refused on direct Reset',
    ).toEqual({ visible: true, hasPref: true })
  }

  try {
    // 1. No saved choice stays in Body with no diagnostic; then Remember Page with both options -> reload in Page
    await prepareAdminPersonal(page, '/')
    expect(await facts(), 'no saved choice runs in Body layout').toEqual(bodyFacts(null))
    const initialLines = await decryptedInstanceConsole(page, ADMIN_SECRET)
    expect(
      initialLines.filter(l => l.text.startsWith('scroller body')),
      'no scroller diagnostic when no choice is saved',
    ).toEqual([])
    await openChooser()
    await expect(chooser.locator('[data-scroller-choice="reset"]')).toHaveCount(0)
    await expect(chooser).toContainText('here')
    await chooser.locator('[data-scroller-opt="hide-top-edge"]').check()
    await chooser.locator('[data-scroller-opt="hide-modal-backdrop"]').check()
    expect(
      await page.evaluate(([id, k]) => {
        document.getElementById(id)?.querySelector<HTMLButtonElement>('[data-scroller-choice="remember"]')?.click()
        return { open: !!document.getElementById(id), pref: localStorage.getItem(k) }
      }, [SCROLLER_CHOOSER_ID, SCROLLER_PREF_KEY] as const),
    ).toEqual({ open: true, pref: null })
    await chooser.locator('[data-scroller-choice="remember"]').click()
    await waitForApp(page)
    settling = false
    await expect.poll(() => facts(), { timeout: 10_000 }).toEqual(pageFacts(true, true))
    await nav()
    await expect.poll(() => facts(), { timeout: 10_000 }).toEqual(pageFacts(true, true))

    // 2. Forced ?scroller=body keeps URL & pref untouched and records exact veto diagnostic; clean / resumes Page
    await nav('/?scroller=body')
    expect(new URL(page.url()).search).toBe('?scroller=body')
    expect(await facts()).toEqual(bodyFacts({ v: 1, hideTopEdge: true, hideModalBackdrop: true, attempt: null }))
    const vetoDiag = (await decryptedInstanceConsole(page, ADMIN_SECRET)).filter(l => l.text.startsWith('scroller body'))
    expect(
      vetoDiag.map(l => ({ level: l.level, item: l.item, text: l.text })),
      '?scroller=body override records one fixed veto warning with null item in decrypted emulator instance',
    ).toEqual([{ level: 'warn', item: null, text: 'scroller body veto' }])
    expect(Object.keys(vetoDiag[0]).sort()).toEqual(['item', 'level', 'text', 'time'])
    expect(typeof vetoDiag[0].time).toBe('number')
    await nav('/')
    await expect.poll(() => facts(), { timeout: 10_000 }).toEqual(pageFacts(true, true))

    // 3. Seed legacy unfinished record; stall A in Page; sibling B and reopen after interrupting A stay in Page with unchanged raw storage
    const legacyRaw = JSON.stringify({ v: 1, hideTopEdge: true, hideModalBackdrop: true, attempt: 'legacy-att-1' })
    await page.evaluate(([k, raw]) => {
      localStorage.setItem(k, raw)
      sessionStorage.setItem('e2e_stall_once', '1')
    }, [SCROLLER_PREF_KEY, legacyRaw] as const)
    settling = true
    await page.reload({ waitUntil: 'domcontentloaded' })
    await expect
      .poll(
        () =>
          page.evaluate(key => ({
            attr: document.documentElement.getAttribute('data-scroller'),
            initStarted: window._init_time > 0,
            raw: localStorage.getItem(key),
            loadingVisible: Boolean(document.querySelector('#sapper > .loading')?.classList.contains('visible')),
          }), SCROLLER_PREF_KEY),
        { timeout: 15_000 },
      )
      .toEqual({ attr: 'page', initStarted: true, raw: legacyRaw, loadingVisible: true })
    const sibling = await ctx.newPage()
    sibling.on('pageerror', err => void (!isAbort(err) && pageErrors.push(err.message)))
    try {
      await sibling.goto('/')
      await waitForApp(sibling)
      expect(
        await sibling.evaluate(key => ({
          mode: window._scroller_mode,
          isRoot: window._scroller?.() === document.scrollingElement,
          scrollerAttr: document.documentElement.getAttribute('data-scroller'),
          edgeAttr: document.documentElement.getAttribute('data-scroller-hide-edge'),
          backdropAttr: document.documentElement.getAttribute('data-scroller-hide-backdrop'),
          raw: localStorage.getItem(key),
        }), SCROLLER_PREF_KEY),
        'second window while first is stalled stays in Page with both switches and unchanged raw storage',
      ).toEqual({ mode: 'page', isRoot: true, scrollerAttr: 'page', edgeAttr: '1', backdropAttr: '1', raw: legacyRaw })
      expect(
        await page.evaluate(() => Boolean(document.querySelector('#sapper > .loading')?.classList.contains('visible'))),
        'first window still stalled while second finished',
      ).toBe(true)
    } finally {
      await sibling.close()
    }
    await nav('/')
    expect(await facts(), 'reopen after interrupted legacy start stays in Page with both switches').toEqual(pageFacts(true, true, 'legacy-att-1'))
    expect(await page.evaluate(k => localStorage.getItem(k), SCROLLER_PREF_KEY), 'reopen leaves legacy raw bytes untouched').toBe(legacyRaw)

    // 4. Chooser pre-fills switches; synthetic Reset refused; real Reset clears + clean reload stays Body and silent
    await openChooser()
    await expect(chooser.locator('[data-scroller-opt="hide-top-edge"]')).toBeChecked()
    await expect(chooser.locator('[data-scroller-opt="hide-modal-backdrop"]')).toBeChecked()
    expect(
      await page.evaluate(([id, k]) => {
        document.getElementById(id)?.querySelector<HTMLButtonElement>('[data-scroller-choice="reset"]')?.click()
        return { open: !!document.getElementById(id), hasPref: localStorage.getItem(k) !== null }
      }, [SCROLLER_CHOOSER_ID, SCROLLER_PREF_KEY] as const),
    ).toEqual({ open: true, hasPref: true })
    await chooser.locator('[data-scroller-choice="reset"]').click()
    await waitForApp(page)
    settling = false
    expect(await facts(), 'Reset load runs in Body layout').toEqual(bodyFacts(null))
    expect(
      (await decryptedInstanceConsole(page, ADMIN_SECRET)).filter(l => l.text.startsWith('scroller body')),
      'Reset load emits no scroller diagnostic',
    ).toEqual([])
    await nav()
    expect(await facts(), 'clean reload after Reset runs in Body layout').toEqual(bodyFacts(null))
    expect(
      (await decryptedInstanceConsole(page, ADMIN_SECRET)).filter(l => l.text.startsWith('scroller body')),
      'clean reload after Reset stays silent',
    ).toEqual([])

    // 5. Stale item alerts once in Page with unchanged preference; direct Reset works right there (keyboard isolation, synthetic refusal, cancel, trusted Enter)
    await openChooser()
    await chooser.locator('[data-scroller-opt="hide-top-edge"]').check()
    await chooser.locator('[data-scroller-choice="remember"]').click()
    await waitForApp(page)
    settling = false
    await waitReady()
    await expect.poll(() => facts(), { timeout: 10_000 }).toEqual(pageFacts(true, false))
    const stalePrefRaw = await page.evaluate(k => localStorage.getItem(k), SCROLLER_PREF_KEY)
    await page.evaluate(() => void window._create('#todoer\n```js\nfunction old() { return document.body.scrollTop }\n```'))
    await waitAllSaved(page)
    await nav()
    await expect(modal.filter({ hasText: '#todoer' })).toBeVisible({ timeout: 10_000 })
    await expect(modal).toContainText('Update them, or use /_scroller to reset to Body, then reload.')
    await expect(modal).not.toContainText('kept pending')
    await expect(modal).not.toContainText('reload for Body')
    expect(await facts()).toEqual(pageFacts(true, false))
    expect(await page.evaluate(k => localStorage.getItem(k), SCROLLER_PREF_KEY)).toBe(stalePrefRaw)
    await page.keyboard.press('Escape')
    await expect(page.locator('.background.visible')).toBeHidden({ timeout: 5_000 })
    await waitReady()

    const initBeforeStaleReset = await page.evaluate(() => window._init_time)
    await runMindboxCommand(page, '/_scroller')
    await expect(modal.filter({ hasText: '#todoer' })).toBeVisible({ timeout: 10_000 })
    expect(await page.evaluate(() => window._init_time)).toBe(initBeforeStaleReset)
    await page.keyboard.press('Space')
    await page.keyboard.type('x')
    expect(await page.evaluate(() => ({ box: (document.getElementById('textarea-mindbox') as HTMLTextAreaElement)?.value, edits: document.querySelectorAll('.container.editing').length }))).toEqual({ box: '', edits: 0 })
    await assertModalSyntheticRefused()
    await page.keyboard.press('Escape')
    await expect(page.locator('.background.visible')).toBeHidden({ timeout: 5_000 })
    expect(await page.evaluate(k => localStorage.getItem(k) !== null, SCROLLER_PREF_KEY), 'cancel preserves pref').toBe(true)

    await runMindboxCommand(page, '/_scroller')
    await expect(modal.filter({ hasText: '#todoer' })).toBeVisible({ timeout: 10_000 })
    await page.keyboard.press('Enter')
    await expect(page.locator('.background.visible')).toBeHidden({ timeout: 5_000 })
    expect(await page.evaluate(k => localStorage.getItem(k), SCROLLER_PREF_KEY), 'trusted Enter clears pref').toBeNull()
    expect(await page.evaluate(() => window._init_time)).toBe(initBeforeStaleReset)
    await deleteItemAndWait(page, '#todoer')

    // 6. Direct Reset from ?scroller=body (trusted pointer click) clears in place; clean / stays Body
    await openChooser()
    await chooser.locator('[data-scroller-choice="remember"]').click()
    await waitForApp(page)
    settling = false
    await expect.poll(() => facts(), { timeout: 10_000 }).toEqual(pageFacts(false, false))
    await nav('/?scroller=body')
    await waitReady()
    const initBeforeUrlReset = await page.evaluate(() => window._init_time)
    await runMindboxCommand(page, '/_scroller')
    await expect(modal.filter({ hasText: '?scroller=body' })).toBeVisible({ timeout: 10_000 })
    await assertModalSyntheticRefused()
    await modal.locator('.button.confirm').click()
    await expect(page.locator('.background.visible')).toBeHidden({ timeout: 5_000 })
    expect(await page.evaluate(() => window._init_time)).toBe(initBeforeUrlReset)
    expect(await page.evaluate(k => localStorage.getItem(k), SCROLLER_PREF_KEY)).toBeNull()
    await nav('/')
    expect(await facts()).toEqual(bodyFacts(null))

    // 6. Other account (Alice) stays in Body and emits no scroller diagnostic even when a pending or ready pref key is present
    const aliceCtx = await browser.newContext()
    const alicePage = await aliceCtx.newPage()
    alicePage.on('pageerror', err => void (!isAbort(err) && pageErrors.push(err.message)))
    const aliceSecret = secretFor(ALICE, 'alice-scroller-silence')
    try {
      await alicePage.goto('/')
      await alicePage.evaluate(secret => {
        localStorage.setItem('mindpage_secret', secret)
        localStorage.setItem('mindpage_kdf', 'off')
      }, aliceSecret)
      await signIn(alicePage, ALICE, '/')
      await waitForApp(alicePage)
      for (const [label, attempt] of [
        ['pending pref', 'att-other-acct'],
        ['ready pref', null],
      ] as const) {
        await alicePage.evaluate(
          ([k, att]) => localStorage.setItem(k, JSON.stringify({ v: 1, hideTopEdge: true, hideModalBackdrop: true, attempt: att })),
          [SCROLLER_PREF_KEY, attempt] as const,
        )
        settling = true
        await alicePage.reload()
        await waitForApp(alicePage)
        settling = false
        expect(
          await alicePage.evaluate(() => ({
            mode: window._scroller_mode,
            isBody: window._scroller?.() === document.body,
            attr: document.documentElement.getAttribute('data-scroller'),
          })),
          `other account (${label}) runs in Body layout`,
        ).toEqual({ mode: 'body', isBody: true, attr: null })
        expect(
          (await decryptedInstanceConsole(alicePage, aliceSecret)).filter(l => l.text.startsWith('scroller body')),
          `other account (${label}) stays silent in decrypted emulator instance`,
        ).toEqual([])
      }
    } finally {
      await aliceCtx.close()
    }
    expect(pageErrors, 'no unexpected pageerrors').toEqual([])
  } finally {
    await ctx.close()
    await cleanupAccount(adminSnapshot)
    await cleanupAccount(aliceSnapshot)
  }
})

test('startup safety: sign-out while chooser waits restarts anonymous in Body, and cached publisher with real Alice auth restarts in Body', async ({
  browser,
  browserName,
}) => {
  const adminSnapshot = await snapshotAccount(ADMIN.uid)
  const aliceSnapshot = await snapshotAccount(ALICE.uid)
  let settling = false
  const pageErrors: string[] = []
  const isAbort = makeWebKitAbortFilter(browserName, () => settling)
  const ctx = await browser.newContext()
  const page = await ctx.newPage()
  page.on('pageerror', err => void (!isAbort(err) && pageErrors.push(err.message)))

  try {
    // 1. Sign out in second window while chooser waits -> null auth restarts in Body before anonymous notebook opens
    await prepareAdminPersonal(page, '/')
    await expect.poll(() => page.evaluate(() => window.__hiddenAuthoritative), { timeout: 30_000 }).toBe(true)
    await waitAllSaved(page)
    const page2 = await ctx.newPage()
    await page2.goto('/')
    await waitForApp(page2)
    settling = true
    const chooser = await launchScroller(page)
    await page2.evaluate(() => window._create('/_signout', { command: true }))
    await expect(page2.getByText('Stay Anonymous', { exact: true })).toBeVisible({ timeout: 30_000 })
    await expect.poll(() => page.evaluate(() => localStorage.getItem('mindpage_user'))).toBeNull()
    await page2.close()
    await chooser.locator('[data-scroller-choice="page"]').click()
    await expect.poll(() => page.evaluate(() => window._init_time > 0).catch(() => false), { timeout: 30_000 }).toBe(true)
    settling = false
    expect(
      await page.evaluate(() => ({ mode: window._scroller_mode, attr: document.documentElement.getAttribute('data-scroller') })),
      'anonymous notebook restarted in Body',
    ).toEqual({ mode: 'body', attr: null })

    // 2. Cached publisher UID + real Alice auth -> cache corrected and restarted in Body before Alice's notebook opens
    const aliceCtx = await browser.newContext()
    const alicePage = await aliceCtx.newPage()
    alicePage.on('pageerror', err => void (!isAbort(err) && pageErrors.push(err.message)))
    try {
      await alicePage.goto('/')
      await alicePage.evaluate(secret => {
        localStorage.setItem('mindpage_secret', secret)
        localStorage.setItem('mindpage_kdf', 'off')
      }, secretFor(ALICE, 'alice-scroller-mismatch'))
      await signIn(alicePage, ALICE, '/')
      await waitForApp(alicePage)
      const anchorText = '#alice_startup_anchor keeps Alice account non-empty'
      await alicePage.evaluate(text => window._create(text), anchorText)
      await waitWritesSettled(alicePage, '#alice_startup_anchor')
      const anchorId = await alicePage.evaluate(() => window._item('#alice_startup_anchor', true)?.saved_id ?? null)
      expect(anchorId, 'Alice anchor item saved').toBeTruthy()
      const anchorDoc = await firestore().collection('items').doc(String(anchorId)).get()
      expect(anchorDoc.exists, 'Alice anchor item committed to emulator').toBe(true)
      expect(typeof anchorDoc.data()?.cipher, 'Alice anchor item is encrypted in emulator').toBe('string')
      const seededPrefRaw = JSON.stringify({ v: 1, hideTopEdge: false, hideModalBackdrop: false, attempt: null })
      await alicePage.evaluate(([pubUid, prefKey, raw]) => {
        localStorage.setItem('mindpage_user', JSON.stringify({ uid: pubUid, email: 'owner@mind.page' }))
        localStorage.setItem(prefKey, raw)
      }, [PUBLISHER_UID, SCROLLER_PREF_KEY, seededPrefRaw] as const)
      const aliceConsole: string[] = []
      const onAliceConsole = (msg: { text: () => string }) => void aliceConsole.push(msg.text())
      alicePage.on('console', onAliceConsole)
      settling = true
      await alicePage.reload()
      const secretInput = alicePage.locator('.background.visible #modal-input')
      await expect.poll(() => alicePage.evaluate(() => window._init_time > 0).catch(() => false), { timeout: 30_000 }).toBe(true)
      await expect(secretInput).toBeVisible({ timeout: 15_000 })
      await expect(
        alicePage.locator('.background.visible .modal'),
        'existing-phrase prompt shown for Alice',
      ).toContainText('Enter your secret phrase:')
      await secretInput.fill('alice-scroller-mismatch')
      await alicePage.keyboard.press('Enter')
      await waitForApp(alicePage)
      await expect(alicePage.locator('.background.visible'), 'secret phrase modal closed after unlock').toBeHidden({
        timeout: 15_000,
      })
      expect(
        await alicePage.evaluate(() => ({
          storedSecret: localStorage.getItem('mindpage_secret'),
          anchorText: window._item('#alice_startup_anchor', true)?.text ?? null,
        })),
        'Alice unlock completed with stored secret and decrypted anchor item',
      ).toEqual({
        storedSecret: secretFor(ALICE, 'alice-scroller-mismatch'),
        anchorText,
      })
      settling = false
      alicePage.off('console', onAliceConsole)
      expect(
        aliceConsole.some(l => l.includes('confirmed account is not the scroller owner: restarting in Body mode')),
        'first load tried Page and logged the non-owner restart warning before final Body',
      ).toBe(true)
      expect(
        await alicePage.evaluate(prefKey => {
          const cached = JSON.parse(localStorage.getItem('mindpage_user') ?? 'null')
          return {
            mode: window._scroller_mode,
            attr: document.documentElement.getAttribute('data-scroller'),
            userUid: window._user?.uid ?? null,
            cachedUid: cached?.uid ?? null,
            prefRaw: localStorage.getItem(prefKey),
          }
        }, SCROLLER_PREF_KEY),
      ).toEqual({ mode: 'body', attr: null, userUid: ALICE.uid, cachedUid: ALICE.uid, prefRaw: seededPrefRaw })
      expect(
        (await decryptedInstanceConsole(alicePage, secretFor(ALICE, 'alice-scroller-mismatch'), 'alice-mismatch-silence')).filter(l =>
          l.text.startsWith('scroller body'),
        ),
        'restarted Alice notebook stays silent despite saved pref',
      ).toEqual([])
    } finally {
      await aliceCtx.close()
    }
    expect(pageErrors, 'no unexpected pageerrors').toEqual([])
  } finally {
    await ctx.close()
    await cleanupAccount(adminSnapshot)
    await cleanupAccount(aliceSnapshot)
  }
})

test('delete hold: blocks /_scroller, beforeunload, and window._reload while IndexedDB commit is held, deduplicates session push overlap, releases on local commit before Write ack, and finishes delete after reload', async ({
  browser,
  browserName,
}) => {
  const adminSnapshot = await snapshotAccount(ADMIN.uid)
  let settling = false
  const pageErrors: string[] = []
  const isAbort = makeWebKitAbortFilter(browserName, () => settling)
  const ctx = await browser.newContext()
  const page = await ctx.newPage()
  page.on('pageerror', err => void (!isAbort(err) && pageErrors.push(err.message)))

  let holdingWrites = false
  let releaseWritesFn: (() => void) | null = null
  let writeFailSafe: ReturnType<typeof setTimeout> | null = null
  const writeGate = new Promise<void>(resolve => (releaseWritesFn = resolve))
  const releaseWrites = () => {
    if (writeFailSafe) clearTimeout(writeFailSafe)
    writeFailSafe = null
    holdingWrites = false
    releaseWritesFn?.()
  }

  try {
    await prepareAdminPersonal(page)
    await page.evaluate(() => {
      window._create('#dh_anchor keeps cached snapshot non-empty')
      window._create('#dh_target delete hold local-commit vs ack boundary')
    })
    await waitWritesSettled(page, '#dh_anchor')
    await waitWritesSettled(page, '#dh_target')
    const { anchorId, savedId, sessionId } = await page.evaluate(async () => {
      const a = window._item('#dh_anchor', true)!
      const t = window._item('#dh_target', true)!
      await window.firebase.firestore.waitForPendingWrites(window.firebase.firestore.getFirestore(window.firebase))
      return { anchorId: String(a.saved_id), savedId: String(t.saved_id), sessionId: String(t.id) }
    })
    expect(sessionId, 'session item.id differs from saved_id').not.toBe(savedId)
    expect((await firestore().collection('items').doc(savedId).get()).exists, 'target settled on emulator').toBe(true)

    const askBeforeUnload = () =>
      page.evaluate(() => {
        const event = document.createEvent('BeforeUnloadEvent')
        event.initEvent('beforeunload', false, true)
        window.dispatchEvent(event)
        return String(event.returnValue ?? '')
      })
    expect(await askBeforeUnload(), 'clean page has no unload prompt').toBe('')

    // Gate 1: hold Write POSTs separately from storage; arm fail-safe when the gate is armed
    await page.route(/Firestore\/Write\/channel/, async (route: Route) => {
      if (holdingWrites && route.request().method() === 'POST') {
        await writeGate
        await route.abort().catch(() => {})
        return
      }
      await route.continue()
    })
    holdingWrites = true
    writeFailSafe = setTimeout(() => releaseWritesFn?.(), 25_000)

    // Gate 2: hold a granted competing IndexedDB readwrite transaction with explicit release and bounded fail-safe
    await page.evaluate(async failSafeMs => {
      const dbs = (await indexedDB.databases()).filter(d => d.name?.startsWith('firestore/'))
      if (!dbs.length) throw new Error('no firestore IndexedDB found')
      let released = false
      const deadline = Date.now() + failSafeMs
      ;(window as unknown as { __dh_release_idb?: () => void }).__dh_release_idb = () => { released = true }
      await Promise.all(
        dbs.map(
          info =>
            new Promise<void>((resolve, reject) => {
              const req = indexedDB.open(info.name!)
              req.onerror = () => reject(req.error)
              req.onsuccess = () => {
                const db = req.result
                const names = Array.from(db.objectStoreNames)
                const tx = db.transaction(names, 'readwrite')
                const store = tx.objectStore(names[0])
                let granted = false
                const pump = () => {
                  if (!granted) { granted = true; resolve() }
                  if (!released && Date.now() < deadline) store.count().onsuccess = pump
                }
                store.count().onsuccess = pump
                tx.oncomplete = () => db.close()
                tx.onabort = () => db.close()
              }
            }),
        ),
      )
    }, 20_000)

    // 1. Delete and try /_scroller in one turn: refused with no invite and unchanged initialization
    const initBefore = await page.evaluate(() => window._init_time)
    const sameTurn = await page.evaluate(
      ([lbl, invKey]) => {
        const it = window._item(lbl, true)
        if (!it) throw new Error(`${lbl} missing`)
        return {
          deleted: it.delete(false),
          scrollerAlert: window._create('/_scroller', { command: true, return_alerts: true }) as string,
          invite: sessionStorage.getItem(invKey),
          initTime: window._init_time,
        }
      },
      ['#dh_target', SCROLLER_INVITE_KEY] as const,
    )
    expect(sameTurn.deleted, 'delete(false) returns true').toBe(true)
    expect(sameTurn.scrollerAlert, '/_scroller refuses pending delete').toContain('pending saves, deletes, commands, or pushes')
    expect(sameTurn.invite, 'no scroller invite written').toBeNull()
    expect(sameTurn.initTime, 'initialization unchanged after /_scroller refusal').toBe(initBefore)

    // 2. After one turn with storage still blocked: unload handler + kept-page notice + session-ID push overlap on Cancel
    await page.evaluate(() => new Promise<void>(r => setTimeout(r, 0)))
    expect(await askBeforeUnload(), 'beforeunload asks while storage is blocked').toBe('Leave with deletes pending?')
    const modal = page.locator('.background.visible .modal')
    await expect(modal, 'delayed kept-page notice opens after cancelled unload').toBeVisible({ timeout: 5_000 })
    await expect(modal).toContainText('When the page was about to go, one delete was pending:')
    await expect(modal.locator('.unsaved-items')).toContainText('#dh_target (being deleted)')
    await modal.locator('.button.confirm', { hasText: /^OK$/ }).click()
    await expect(page.locator('.background.visible')).toBeHidden({ timeout: 5_000 })

    // Take a real _hold_reload on the captured session ID: deduplicates to ONE deleting row; release push before storage
    await page.evaluate(sid => {
      const w = window as unknown as { _hold_reload: (id: string, name: string) => () => void; __dh_release_push?: () => void }
      w.__dh_release_push = w._hold_reload(sid, '#dh_target')
    }, sessionId)
    const reloadCancel = page.evaluate(() => (window as unknown as { _reload: () => Promise<boolean> })._reload())
    await expect(modal, 'window._reload() prompts with single deleting row').toBeVisible({ timeout: 5_000 })
    await expect(modal.locator('.unsaved-items li'), 'session push deduplicates under deleting').toHaveCount(1, { timeout: 5_000 })
    await expect(modal).toContainText('Reload with one delete pending?', { timeout: 5_000 })
    await expect(modal.locator('.unsaved-items li')).toContainText('#dh_target (being deleted)')
    await modal.locator('.button.cancel', { hasText: /^Cancel$/ }).click()
    await expect(page.locator('.background.visible')).toBeHidden({ timeout: 5_000 })
    expect(await reloadCancel, 'Cancel returns false').toBe(false)
    expect(await page.evaluate(() => window._init_time), 'Cancel does not navigate').toBe(initBefore)
    await page.evaluate(() => (window as unknown as { __dh_release_push?: () => void }).__dh_release_push?.())

    // 3. Release storage ONLY (Write POSTs remain blocked): guard clears at local commit while emulator still has item
    await page.evaluate(() => (window as unknown as { __dh_release_idb?: () => void }).__dh_release_idb?.())
    await expect
      .poll(() => askBeforeUnload(), { message: 'guard clears on local commit while Write POSTs stay blocked', timeout: 10_000 })
      .toBe('')
    expect((await firestore().collection('items').doc(savedId).get()).exists, 'emulator still has item before writes unblock').toBe(true)

    const seenDialogs: string[] = []
    const onDialog = async (d: { type: () => string; accept: () => Promise<void> }) => { seenDialogs.push(d.type()); await d.accept() }
    page.on('dialog', onDialog)
    settling = true
    const loadP = page.waitForEvent('load', { timeout: 30_000 })
    await page.evaluate(() => void (window as unknown as { _reload: () => Promise<boolean> })._reload()).catch(() => {})
    await loadP
    page.off('dialog', onDialog)
    expect(seenDialogs, 'no browser dialog on post-commit requested reload').toEqual([])

    await waitForApp(page)
    await expect(page.locator('.loading.visible')).toBeHidden({ timeout: 30_000 })
    expect(await page.evaluate(() => window._init_time), 'new initialization after requested reload').not.toBe(initBefore)
    const afterReload = await page.evaluate(
      ([aId, tId]) => {
        const list = window.__items as unknown as { savedId?: string }[]
        return { anchorPresent: list.some(it => it.savedId === aId), targetPresent: list.some(it => it.savedId === tId) }
      },
      [anchorId, savedId] as const,
    )
    expect(afterReload, 'anchor present and deleted target absent before restoring writes').toEqual({
      anchorPresent: true,
      targetPresent: false,
    })
    expect((await firestore().collection('items').doc(savedId).get()).exists, 'emulator still has item before restoring writes').toBe(true)

    // 4. Restore writes and confirm the queued deletion reaches the emulator
    await page.unroute(/Firestore\/Write\/channel/)
    releaseWrites()
    await expect.poll(() => page.evaluate(() => !!window._server_confirmed), { timeout: 30_000 }).toBe(true)
    settling = false
    await expect
      .poll(async () => (await firestore().collection('items').doc(savedId).get()).exists, {
        message: 'emulator removes item after writes are restored',
        timeout: 30_000,
      })
      .toBe(false)
    expect(pageErrors, 'no unexpected pageerrors').toEqual([])
  } finally {
    await page.evaluate(() => {
      const w = window as unknown as { __dh_release_push?: () => void; __dh_release_idb?: () => void }
      w.__dh_release_push?.()
      w.__dh_release_idb?.()
    }).catch(() => {})
    await page.unroute(/Firestore\/Write\/channel/).catch(() => {})
    releaseWrites()
    await ctx.close()
    await cleanupAccount(adminSnapshot)
  }
})

test('unshare hold: guards same-turn unshare across beforeunload, /_scroller, and window._reload, protects silent private -> shared -> private return and Escape unshare while share is in flight', async ({
  browser,
  browserName,
}) => {
  const adminSnapshot = await snapshotAccount(ADMIN.uid)
  let settling = false
  const pageErrors: string[] = []
  const isAbort = makeWebKitAbortFilter(browserName, () => settling)
  const ctx = await browser.newContext()
  const page = await ctx.newPage()
  page.on('pageerror', err => void (!isAbort(err) && pageErrors.push(err.message)))

  let holdingWrites = false
  let writeGate = Promise.resolve()
  let releaseWritesFn: (() => void) | null = null
  let writeFailSafe: ReturnType<typeof setTimeout> | null = null
  const armWrites = () => {
    if (writeFailSafe) clearTimeout(writeFailSafe)
    writeGate = new Promise<void>(resolve => (releaseWritesFn = resolve))
    holdingWrites = true
    writeFailSafe = setTimeout(() => releaseWrites(), 25_000)
  }
  const releaseWrites = () => {
    if (writeFailSafe) clearTimeout(writeFailSafe)
    writeFailSafe = null
    holdingWrites = false
    const fn = releaseWritesFn
    releaseWritesFn = null
    fn?.()
  }

  try {
    await prepareAdminPersonal(page)
    await page.route(/Firestore\/Write\/channel/, async (route: Route) => {
      if (holdingWrites && route.request().method() === 'POST') {
        const g = writeGate
        await g
        await route.abort().catch(() => {})
        return
      }
      await route.continue()
    })
    await page.evaluate(() => {
      window._create('#uh_anchor keeps cached snapshot non-empty')
      window._create('#uh_target shared secret item for unshare hold')
    })
    await waitWritesSettled(page, '#uh_anchor')
    await waitWritesSettled(page, '#uh_target')
    const savedId = await page.evaluate(() => String(window._item('#uh_target', true)!.saved_id))

    const readTarget = () =>
      page.evaluate(id => {
        const raw = (window.__items as unknown as Record<string, unknown>[]).find(i => i.savedId === id)!
        const unacked = (raw.unackedWrites as Array<{ attr?: { shared?: unknown } }> | undefined) ?? []
        return {
          id: String(raw.id),
          editing: !!raw.editing,
          shared: raw.shared ?? null,
          attrShared: (raw.attr as { shared?: unknown } | null)?.shared ?? null,
          savedAttrShared: (raw.savedAttr as { shared?: unknown } | null)?.shared ?? null,
          textEqSaved: raw.text === raw.savedText,
          saving: !!raw.saving,
          saveTask: !!raw.saveTask,
          saveSeq: Number(raw.saveSeq ?? 0),
          hasSharedTask: !!(raw.tasks as Record<string, unknown> | undefined)?.['_update_attr_async.shared'],
          unackedShared: unacked.map(w => w.attr?.shared ?? null),
        }
      }, savedId)

    const askBeforeUnload = () =>
      page.evaluate(() => {
        const event = document.createEvent('BeforeUnloadEvent')
        event.initEvent('beforeunload', false, true)
        window.dispatchEvent(event)
        return String(event.returnValue ?? '')
      })

    // Settle a real share first and confirm the page is clean afterwards
    await page.evaluate(() => window._item('#uh_target', true)!.share('pub', 0))
    await expect
      .poll(async () => {
        const s = await readTarget()
        const raw = (await firestore().collection('items').doc(savedId).get()).data()
        return !s.hasSharedTask && !s.saveTask && s.unackedShared.length === 0 && s.savedAttrShared != null && raw?.attr?.shared?.keys?.includes('pub') && raw?.cipher == null
      }, { message: 'initial share settled in page and emulator', timeout: 30_000 })
      .toBe(true)
    expect(await askBeforeUnload(), 'clean shared page has no unload prompt').toBe('')

    // 1. Same-turn unshare: unload asks, /_scroller refuses with no invite, and _reload() asks by name
    const initBefore = await page.evaluate(() => window._init_time)
    const sameTurn = await page.evaluate(invKey => {
      const it = window._item('#uh_target', true)!
      it.unshare('pub')
      const ev = document.createEvent('BeforeUnloadEvent')
      ev.initEvent('beforeunload', false, true)
      window.dispatchEvent(ev)
      const scrollerAlert = window._create('/_scroller', { command: true, return_alerts: true }) as string
      const invite = sessionStorage.getItem(invKey)
      ;(window as unknown as { __uh_reload_p?: Promise<boolean> }).__uh_reload_p = (window as unknown as { _reload: () => Promise<boolean> })._reload()
      return { unload: String(ev.returnValue ?? ''), scrollerAlert, invite }
    }, SCROLLER_INVITE_KEY)
    expect(sameTurn.unload, 'same-turn unshare asks on beforeunload').toBe('Discard unsaved changes?')
    expect(sameTurn.scrollerAlert, 'same-turn unshare refuses /_scroller').toContain('pending saves, deletes, commands, or pushes')
    expect(sameTurn.invite, 'same-turn refusal writes no scroller invite').toBeNull()
    const modal = page.locator('.background.visible .modal')
    await expect(modal, 'same-turn _reload() opens named reload question').toContainText('Reload and discard unsaved changes?', { timeout: 5_000 })
    await expect(modal.locator('.unsaved-items li'), 'named question lists #uh_target before timer fires').toHaveText(['#uh_target (not saved)'])
    // Wait past the 400 ms kept-page notice timer while _reload()'s modal is visible so it is suppressed cleanly
    await page.waitForTimeout(450)
    await modal.locator('.button.cancel', { hasText: /^Cancel$/ }).click()
    await expect(page.locator('.background.visible')).toBeHidden({ timeout: 5_000 })
    expect(await page.evaluate(() => (window as unknown as { __uh_reload_p?: Promise<boolean> }).__uh_reload_p), 'Cancel returns false').toBe(false)
    expect(await page.evaluate(() => window._init_time), 'Cancel keeps page loaded').toBe(initBefore)

    // Wait for unshare to finish on page and emulator (private, savedAttr = { shared: null })
    await expect
      .poll(async () => {
        const s = await readTarget()
        const raw = (await firestore().collection('items').doc(savedId).get()).data()
        return !s.hasSharedTask && !s.saveTask && s.unackedShared.length === 0 && s.shared === null && s.savedAttrShared === null && typeof raw?.cipher === 'string' && raw.text === null && raw.attr === null
      }, { message: 'unshare settled as encrypted private item', timeout: 30_000 })
      .toBe(true)
    expect(await askBeforeUnload(), 'guard clears after unshare settles').toBe('')

    // 2. Held Write POSTs: silent private -> shared -> private return stays guarded while live == saved
    armWrites()
    await page.evaluate(() => window._item('#uh_target', true)!.share('pub', 0))
    await expect
      .poll(async () => {
        const s = await readTarget()
        return s.unackedShared.length === 1 && s.unackedShared[0] != null && !s.saving && s.saveTask
      }, { message: 'intermediate shared payload captured in unackedWrites silently', timeout: 10_000 })
      .toBe(true)
    const shareSeq = (await readTarget()).saveSeq
    await page.evaluate(() => window._item('#uh_target', true)!.unshare('pub'))
    await expect
      .poll(async () => {
        const s = await readTarget()
        return !s.hasSharedTask && s.saveSeq > shareSeq && s.saveTask && !s.saving && s.textEqSaved && s.shared === null && s.attrShared === null && s.savedAttrShared === null
      }, { message: 'return unshare queued behind held share with equal live and saved state', timeout: 10_000 })
      .toBe(true)
    expect(await askBeforeUnload(), 'unload warns for queued silent private -> shared -> private return alone').toBe('Discard unsaved changes?')
    await expect(modal, '400 ms kept-page notice names the queued save alone').toBeVisible({ timeout: 5_000 })
    await expect(modal.locator('.unsaved-items li')).toHaveText(['#uh_target (being saved)'])
    await modal.locator('.button.confirm', { hasText: /^OK$/ }).click()
    await expect(page.locator('.background.visible')).toBeHidden({ timeout: 5_000 })

    settling = true
    releaseWrites()
    await expect
      .poll(async () => {
        const s = await readTarget()
        const raw = (await firestore().collection('items').doc(savedId).get()).data()
        return !s.hasSharedTask && !s.saveTask && s.unackedShared.length === 0 && typeof raw?.cipher === 'string' && raw.cipher.length > 0 && raw.text === null && raw.attr === null
      }, { message: 'emulator stores ciphertext with null text and attr after release', timeout: 30_000 })
      .toBe(true)
    settling = false
    expect(await askBeforeUnload(), 'guard clean after private -> shared -> private settles').toBe('')

    // 3. Separate save bug: share held -> open editor -> unshare -> Escape queues return save (not stuck shared)
    armWrites()
    await page.evaluate(() => window._item('#uh_target', true)!.share('pub', 0))
    await expect
      .poll(async () => {
        const s = await readTarget()
        return s.unackedShared.length === 1 && s.unackedShared[0] != null
      }, { message: 'share payload held before editor open', timeout: 10_000 })
      .toBe(true)
    const beforeOpen = await readTarget()
    await page.evaluate(() => (window._item('#uh_target', true) as unknown as { select: () => boolean }).select())
    await page.locator(`#item-${beforeOpen.id}`).click({ timeout: 10_000 })
    await expect.poll(async () => (await readTarget()).editing, { timeout: 10_000 }).toBe(true)
    await page.evaluate(() => window._item('#uh_target', true)!.unshare('pub'))
    await expect
      .poll(async () => {
        const s = await readTarget()
        return !s.hasSharedTask && s.shared === null && s.attrShared === null && s.savedAttrShared === null
      }, { message: 'editor-open unshare mirrored attr = { shared: null }', timeout: 10_000 })
      .toBe(true)
    const seqBeforeEscape = (await readTarget()).saveSeq
    await page.keyboard.press('Escape')
    await expect.poll(async () => (await readTarget()).editing, { timeout: 10_000 }).toBe(false)
    expect((await readTarget()).saveSeq, 'Escape queued return unshare against held share payload').toBeGreaterThan(seqBeforeEscape)

    settling = true
    releaseWrites()
    await expect
      .poll(async () => {
        const s = await readTarget()
        const raw = (await firestore().collection('items').doc(savedId).get()).data()
        return !s.hasSharedTask && !s.saveTask && s.unackedShared.length === 0 && s.savedAttrShared === null && typeof raw?.cipher === 'string' && raw.cipher.length > 0 && raw.text === null && raw.attr === null
      }, { message: 'emulator settles encrypted private after Escape return save', timeout: 30_000 })
      .toBe(true)
    settling = false
    expect(await askBeforeUnload(), 'guard clean after Escape return save settles').toBe('')
    expect(pageErrors, 'no unexpected pageerrors').toEqual([])
  } finally {
    settling = true
    await page.unroute(/Firestore\/Write\/channel/).catch(() => {})
    releaseWrites()
    await ctx.close()
    await cleanupAccount(adminSnapshot)
  }
})

test('command hold: protects enqueue through encryption and IndexedDB commit, releases on failure and on persistent local commit before Write ack, and finishes delivery after reload', async ({
  browser,
  browserName,
}) => {
  const adminSnapshot = await snapshotAccount(ADMIN.uid)
  let settling = false
  const pageErrors: string[] = []
  const isAbort = makeWebKitAbortFilter(browserName, () => settling)
  const ctx = await browser.newContext()
  const page = await ctx.newPage()
  page.on('pageerror', err => void (!isAbort(err) && pageErrors.push(err.message)))

  let holdingWrites = false
  let releaseWritesFn: (() => void) | null = null
  let writeFailSafe: ReturnType<typeof setTimeout> | null = null
  const writeGate = new Promise<void>(resolve => (releaseWritesFn = resolve))
  const releaseWrites = () => {
    if (writeFailSafe) clearTimeout(writeFailSafe)
    writeFailSafe = null
    holdingWrites = false
    releaseWritesFn?.()
  }
  let reloadCancel: Promise<boolean | null> | null = null

  try {
    await prepareAdminPersonal(page)
    await page.evaluate(() => {
      window._create('#ch_anchor keeps cached snapshot non-empty')
    })
    await waitWritesSettled(page, '#ch_anchor')
    const anchorId = await page.evaluate(async () => {
      const a = window._item('#ch_anchor', true)!
      await window.firebase.firestore.waitForPendingWrites(window.firebase.firestore.getFirestore(window.firebase))
      return String(a.saved_id)
    })

    const askBeforeUnload = () =>
      page.evaluate(() => {
        const event = document.createEvent('BeforeUnloadEvent')
        event.initEvent('beforeunload', false, true)
        window.dispatchEvent(event)
        return String(event.returnValue ?? '')
      })
    expect(await askBeforeUnload(), 'clean page has no unload prompt').toBe('')

    // Pre-check: preparation failure (size cap) on a still-signed-in page releases the hold cleanly
    const capErr = await page.evaluate(async taskId => {
      const w = window as unknown as {
        _enqueue_hidden_document: (name: string, item: Record<string, unknown>) => Promise<unknown>
        _readonly: boolean
        _user: { uid: string }
      }
      try {
        await w._enqueue_hidden_document('task_command_oversize', {
          task: taskId,
          id: 'oversize',
          kind: 'takeback',
          body: 'x'.repeat(300_000),
        })
        return { error: null, readonly: w._readonly, uid: w._user?.uid ?? null }
      } catch (e) {
        return { error: String((e as Error)?.message ?? e), readonly: w._readonly, uid: w._user?.uid ?? null }
      }
    }, anchorId)
    expect(capErr.error, 'oversize command rejects before setDoc').toMatch(/document too large/)
    expect(capErr.readonly, 'page remains signed in after size-cap error').toBe(false)
    expect(capErr.uid, 'principal unchanged after size-cap error').toBe(ADMIN.uid)
    expect(await askBeforeUnload(), 'preparation failure leaves unload guard clean').toBe('')

    // Gate 1: hold Write POSTs separately from storage with bounded fail-safe
    await page.route(/Firestore\/Write\/channel/, async (route: Route) => {
      if (holdingWrites && route.request().method() === 'POST') {
        await writeGate
        await route.abort().catch(() => {})
        return
      }
      await route.continue()
    })
    holdingWrites = true
    writeFailSafe = setTimeout(() => releaseWritesFn?.(), 25_000)

    // Gate 2: hold a granted competing IndexedDB readwrite transaction with explicit release and bounded fail-safe
    await page.evaluate(async failSafeMs => {
      const dbs = (await indexedDB.databases()).filter(d => d.name?.startsWith('firestore/'))
      if (!dbs.length) throw new Error('no firestore IndexedDB found')
      let released = false
      const deadline = Date.now() + failSafeMs
      ;(window as unknown as { __ch_release_idb?: () => void }).__ch_release_idb = () => { released = true }
      await Promise.all(
        dbs.map(
          info =>
            new Promise<void>((resolve, reject) => {
              const req = indexedDB.open(info.name!)
              req.onerror = () => reject(req.error)
              req.onsuccess = () => {
                const db = req.result
                const names = Array.from(db.objectStoreNames)
                const tx = db.transaction(names, 'readwrite')
                const store = tx.objectStore(names[0])
                let granted = false
                const pump = () => {
                  if (!granted) { granted = true; resolve() }
                  if (!released && Date.now() < deadline) store.count().onsuccess = pump
                }
                store.count().onsuccess = pump
                tx.oncomplete = () => db.close()
                tx.onabort = () => db.close()
              }
            }),
        ),
      )
    }, 20_000)

    // Gate 3: hold crypto.subtle.encrypt one-shot with explicit release and bounded fail-safe
    await page.evaluate(failSafeMs => {
      const w = window as unknown as { __ch_enc_hit?: boolean; __ch_release_enc?: () => void }
      const subtle = crypto.subtle
      const orig = subtle.encrypt.bind(subtle)
      let released = false
      let releaseFn: (() => void) | null = null
      let timer: ReturnType<typeof setTimeout> | null = null
      const restore = () => {
        if (timer) clearTimeout(timer)
        timer = null
        try { delete (subtle as unknown as { encrypt?: unknown }).encrypt } catch {}
      }
      w.__ch_enc_hit = false
      w.__ch_release_enc = () => {
        released = true
        restore()
        const fn = releaseFn
        releaseFn = null
        fn?.()
      }
      let used = false
      Object.defineProperty(subtle, 'encrypt', {
        configurable: true,
        writable: true,
        value: async (...args: Parameters<SubtleCrypto['encrypt']>) => {
          if (!used) {
            used = true
            restore()
            w.__ch_enc_hit = true
            if (!released) {
              await new Promise<void>(resolve => {
                releaseFn = resolve
                timer = setTimeout(() => {
                  releaseFn = null
                  resolve()
                }, failSafeMs)
              })
            }
          }
          return orig(...args)
        },
      })
    }, 20_000)

    // 1. Same JS turn before any await: start command, require /_scroller refusal with no invite; then verify encryption gate and _reload() question
    const cmdId = 'ch' + Date.now().toString(16)
    const initBefore = await page.evaluate(() => window._init_time)
    const sameTurn = await page.evaluate(
      ([taskId, cid, invKey]) => {
        const w = window as unknown as {
          _enqueue_hidden_document: (name: string, item: Record<string, unknown>) => Promise<{ id: string; written: Promise<unknown> }>
          __ch_doc_id?: string | null
          __ch_written?: string | null
          __ch_err?: string | null
        }
        w.__ch_doc_id = null
        w.__ch_written = null
        w.__ch_err = null
        void w
          ._enqueue_hidden_document('task_command_' + cid, { task: taskId, id: cid, kind: 'takeback', epoch: 0, at: Date.now() })
          .then(
            res => {
              w.__ch_doc_id = res.id
              void res.written.then(
                () => { w.__ch_written = 'resolved' },
                err => { w.__ch_written = 'rejected:' + String((err as Error)?.message ?? err) },
              )
            },
            err => { w.__ch_err = String((err as Error)?.message ?? err) },
          )
        return {
          scrollerAlert: window._create('/_scroller', { command: true, return_alerts: true }) as string,
          invite: sessionStorage.getItem(invKey),
          initTime: window._init_time,
        }
      },
      [anchorId, cmdId, SCROLLER_INVITE_KEY] as const,
    )
    expect(sameTurn.scrollerAlert, 'same-turn /_scroller refuses pending command').toContain('pending saves, deletes, commands, or pushes')
    expect(sameTurn.invite, 'same-turn refusal writes no scroller invite').toBeNull()
    expect(sameTurn.initTime, 'initialization unchanged after /_scroller refusal').toBe(initBefore)

    await expect
      .poll(() => page.evaluate(() => (window as unknown as { __ch_enc_hit?: boolean }).__ch_enc_hit === true), {
        message: 'command reached encryption gate',
        timeout: 10_000,
      })
      .toBe(true)

    const modal = page.locator('.background.visible .modal')
    reloadCancel = page
      .evaluate(() => (window as unknown as { _reload: () => Promise<boolean> })._reload())
      .catch(() => null)
    await expect(modal, 'window._reload() prompts during held encryption').toContainText('Reload with one command pending?', { timeout: 5_000 })
    await expect(modal.locator('.unsaved-items li')).toHaveText(['Agent command (being sent)'])
    await modal.locator('.button.cancel', { hasText: /^Cancel$/ }).click()
    await expect(page.locator('.background.visible')).toBeHidden({ timeout: 5_000 })
    expect(await reloadCancel, 'Cancel returns false').toBe(false)
    reloadCancel = null
    expect(await page.evaluate(() => window._init_time), 'Cancel does not navigate').toBe(initBefore)

    // 2. Release encryption ONLY into blocked IndexedDB: enqueue returns while storage is blocked; unload & kept-page notice list the command
    await page.evaluate(() => (window as unknown as { __ch_release_enc?: () => void }).__ch_release_enc?.())
    await expect
      .poll(() => page.evaluate(() => (window as unknown as { __ch_doc_id?: string | null }).__ch_doc_id ?? null), {
        message: 'enqueue returned doc id while IndexedDB stays blocked',
        timeout: 10_000,
      })
      .toBeTruthy()
    const docId = (await page.evaluate(() => (window as unknown as { __ch_doc_id?: string | null }).__ch_doc_id))!
    expect(await page.evaluate(() => (window as unknown as { __ch_err?: string | null }).__ch_err), 'no enqueue error').toBeNull()
    expect(await page.evaluate(() => (window as unknown as { __ch_written?: string | null }).__ch_written), 'written still pending while storage blocked').toBeNull()

    expect(await askBeforeUnload(), 'beforeunload asks while storage is blocked').toBe('Leave with commands pending?')
    await expect(modal, 'delayed kept-page notice opens after cancelled unload').toBeVisible({ timeout: 5_000 })
    await expect(modal).toContainText('When the page was about to go, one command was pending:')
    await expect(modal.locator('.unsaved-items li')).toHaveText(['Agent command (being sent)'])
    await modal.locator('.button.confirm', { hasText: /^OK$/ }).click()
    await expect(page.locator('.background.visible')).toBeHidden({ timeout: 5_000 })

    // 3. Release storage ONLY (Write POSTs remain blocked): guard clears at local commit while written stays pending and server doc is absent
    await page.evaluate(() => (window as unknown as { __ch_release_idb?: () => void }).__ch_release_idb?.())
    await expect
      .poll(() => askBeforeUnload(), { message: 'guard clears on local commit while Write POSTs stay blocked', timeout: 10_000 })
      .toBe('')
    expect(await page.evaluate(() => (window as unknown as { __ch_written?: string | null }).__ch_written), 'written remains unsettled while Write POSTs are held').toBeNull()
    expect((await firestore().collection('items').doc(docId).get()).exists, 'command absent on emulator before writes unblock').toBe(false)

    const seenDialogs: string[] = []
    const onDialog = async (d: { type: () => string; accept: () => Promise<void> }) => { seenDialogs.push(d.type()); await d.accept() }
    page.on('dialog', onDialog)
    settling = true
    const loadP = page.waitForEvent('load', { timeout: 30_000 })
    await page.evaluate(() => void (window as unknown as { _reload: () => Promise<boolean> })._reload()).catch(() => {})
    await loadP
    page.off('dialog', onDialog)
    expect(seenDialogs, 'no browser dialog on post-commit requested reload').toEqual([])

    await waitForApp(page)
    await expect(page.locator('.loading.visible')).toBeHidden({ timeout: 30_000 })
    expect(await page.evaluate(() => window._init_time), 'new initialization after requested reload').not.toBe(initBefore)
    expect((await firestore().collection('items').doc(docId).get()).exists, 'command still absent on emulator before writes unblock').toBe(false)

    // 4. Restore writes and verify the exact returned document ID and decrypted command payload reach the emulator
    await page.unroute(/Firestore\/Write\/channel/)
    releaseWrites()
    await expect.poll(() => page.evaluate(() => !!window._server_confirmed), { timeout: 30_000 }).toBe(true)
    settling = false
    await expect
      .poll(async () => (await firestore().collection('items').doc(docId).get()).exists, {
        message: 'command document arrives on emulator after writes unblock',
        timeout: 30_000,
      })
      .toBe(true)
    const raw = (await firestore().collection('items').doc(docId).get()).data()!
    expect([raw.hidden, raw.text, raw.user], 'command stored encrypted under owner account').toEqual([true, null, ADMIN.uid])
    const wrapper = JSON.parse(JSON.parse(await decryptWithSecret(raw.cipher as string, ADMIN_SECRET)).text)
    expect(wrapper.name, 'command wrapper name matches command id').toBe('task_command_' + cmdId)
    expect(wrapper.item, 'decrypted command payload preserves id, task, and kind').toMatchObject({
      id: cmdId,
      task: anchorId,
      kind: 'takeback',
      epoch: 0,
    })
    expect(pageErrors, 'no unexpected pageerrors').toEqual([])
  } finally {
    await page
      .evaluate(() => {
        const w = window as unknown as { __ch_release_enc?: () => void; __ch_release_idb?: () => void }
        w.__ch_release_enc?.()
        w.__ch_release_idb?.()
      })
      .catch(() => {})
    if (reloadCancel) {
      await page.locator('.background.visible .modal .button.cancel').click({ timeout: 2_000 }).catch(() => {})
      await reloadCancel.catch(() => null)
    }
    settling = true
    await page.unroute(/Firestore\/Write\/channel/).catch(() => {})
    releaseWrites()
    await ctx.close()
    await cleanupAccount(adminSnapshot)
  }
})

test('voluntary sign-out: asks once in Body and Page for unsaved edits and unsettled deletes/commands past local commit, keeps state on Enter/Cancel, rejects stale consent after account leave, and skips a second browser prompt on Discard', async ({
  browser,
  browserName,
}) => {
  const adminSnapshot = await snapshotAccount(ADMIN.uid)
  let settling = false
  const pageErrors: string[] = []
  const isAbort = makeWebKitAbortFilter(browserName, () => settling)
  const ctx = await browser.newContext()
  const page = await ctx.newPage()
  page.on('pageerror', err => void (!isAbort(err) && pageErrors.push(err.message)))

  let holdingWrites = false
  let releaseWritesFn: (() => void) | null = null
  let writeFailSafe: ReturnType<typeof setTimeout> | null = null
  const writeGate = new Promise<void>(resolve => (releaseWritesFn = resolve))
  const releaseWrites = () => {
    if (writeFailSafe) clearTimeout(writeFailSafe)
    writeFailSafe = null
    holdingWrites = false
    releaseWritesFn?.()
  }

  const DISCARD_MSG = "Signing out can permanently discard changes on this device that haven't reached the server."
  const modal = page.locator('.background.visible .modal')

  const askBeforeUnload = () =>
    page.evaluate(() => {
      const event = document.createEvent('BeforeUnloadEvent')
      event.initEvent('beforeunload', false, true)
      window.dispatchEvent(event)
      return String(event.returnValue ?? '')
    })

  const openAndTypeDraft = async (label: string, suffix: string) => {
    await revealAllItems(page, label)
    const id = await page.evaluate(lbl => window._item(lbl, true)!.id, label)
    const taSel = `.column:not(.hidden) #textarea-${id}`
    if ((await page.locator(taSel).count()) === 0) {
      const box = page.locator(`.column:not(.hidden) #item-${id}`).first()
      await expect(box).toBeVisible({ timeout: 15_000 })
      await box.click({ position: { x: 12, y: 12 } })
    }
    const ta = page.locator(taSel).first()
    await expect(ta).toBeVisible({ timeout: 15_000 })
    await ta.evaluate((el: HTMLTextAreaElement) => {
      el.focus()
      el.setSelectionRange(el.value.length, el.value.length)
    })
    await expect(ta).toBeFocused({ timeout: 15_000 })
    await page.keyboard.type(suffix)
    await expect(ta).toHaveValue(new RegExp(`${suffix.trim()}$`))
    return ta
  }

  const assertDiscardModal = async (label: string) => {
    await expect(modal, `${label}: discard modal visible`).toBeVisible({ timeout: 10_000 })
    await expect(modal, `${label}: discard message`).toContainText(DISCARD_MSG)
    await expect(modal.locator('.button.cancel', { hasText: /^Stay Signed In$/ }), `${label}: safe label`).toBeVisible()
    await expect(modal.locator('.button.extra', { hasText: /^Sign Out & Discard$/ }), `${label}: discard label`).toBeVisible()
  }

  try {
    // 1. Body layout: prepare settled items
    await prepareAdminPersonal(page)
    expect(
      await page.evaluate(() => [window._scroller_mode, document.documentElement.getAttribute('data-scroller')]),
      'starts in Body layout',
    ).toEqual(['body', null])
    await page.evaluate(() => {
      window._create('#so_anchor keeps cached snapshot non-empty')
      window._create('#so_edit settled item for voluntary sign-out')
      window._create('#so_del settled item deleted offline before sign-out')
    })
    await waitWritesSettled(page, '#so_anchor')
    await waitWritesSettled(page, '#so_edit')
    await waitWritesSettled(page, '#so_del')
    const { anchorId, delSavedId } = await page.evaluate(async () => {
      const a = window._item('#so_anchor', true)!
      const d = window._item('#so_del', true)!
      await window.firebase.firestore.waitForPendingWrites(window.firebase.firestore.getFirestore(window.firebase))
      return { anchorId: String(a.saved_id), delSavedId: String(d.saved_id) }
    })
    expect((await firestore().collection('items').doc(delSavedId).get()).exists, '#so_del settled on emulator').toBe(true)

    // 2. Held delete + held agent command past IndexedDB local commit while Write POSTs remain blocked:
    //    reload hold clears (beforeunload === ''), but sign-out STILL asks for both callers and Cancel preserves both writes
    await page.route(/Firestore\/Write\/channel/, async (route: Route) => {
      if (holdingWrites && route.request().method() === 'POST') {
        await writeGate
        await route.abort().catch(() => {})
        return
      }
      await route.continue()
    })
    holdingWrites = true
    writeFailSafe = setTimeout(() => releaseWritesFn?.(), 25_000)

    await page.evaluate(async failSafeMs => {
      const dbs = (await indexedDB.databases()).filter(d => d.name?.startsWith('firestore/'))
      if (!dbs.length) throw new Error('no firestore IndexedDB found')
      let released = false
      const deadline = Date.now() + failSafeMs
      ;(window as unknown as { __so_release_idb?: () => void }).__so_release_idb = () => { released = true }
      await Promise.all(
        dbs.map(
          info =>
            new Promise<void>((resolve, reject) => {
              const req = indexedDB.open(info.name!)
              req.onerror = () => reject(req.error)
              req.onsuccess = () => {
                const db = req.result
                const names = Array.from(db.objectStoreNames)
                const tx = db.transaction(names, 'readwrite')
                const store = tx.objectStore(names[0])
                let granted = false
                const pump = () => {
                  if (!granted) { granted = true; resolve() }
                  if (!released && Date.now() < deadline) store.count().onsuccess = pump
                }
                store.count().onsuccess = pump
                tx.oncomplete = () => db.close()
                tx.onabort = () => db.close()
              }
            }),
        ),
      )
    }, 20_000)

    const cmdId = 'so' + Date.now().toString(16)
    const heldInit = await page.evaluate(() => window._init_time)
    const heldSecret = await page.evaluate(() => localStorage.getItem('mindpage_secret'))
    const cmdDocId = await page.evaluate(
      async ([taskId, cid]) => {
        const it = window._item('#so_del', true)
        if (!it || !it.delete(false)) throw new Error('delete #so_del failed')
        const res = await (
          window as unknown as {
            _enqueue_hidden_document: (name: string, item: Record<string, unknown>) => Promise<{ id: string; written: Promise<unknown> }>
          }
        )._enqueue_hidden_document('task_command_' + cid, { task: taskId, id: cid, kind: 'takeback', epoch: 0, at: Date.now() })
        return res.id
      },
      [anchorId, cmdId] as const,
    )
    expect(cmdDocId, 'queued agent command returned doc id').toBeTruthy()
    await page.evaluate(() => (window as unknown as { __so_release_idb?: () => void }).__so_release_idb?.())
    let sawPreCommitNotice = false
    await expect
      .poll(
        async () => {
          const msg = await askBeforeUnload()
          if (msg) sawPreCommitNotice = true
          return msg
        },
        { message: 'reload hold released at local commit while Write POSTs stay blocked', timeout: 10_000 },
      )
      .toBe('')
    if (sawPreCommitNotice) {
      await expect(modal, 'dismiss kept-page notice armed by pre-commit poll').toBeVisible({ timeout: 5_000 })
      await modal.locator('.button.confirm', { hasText: /^OK$/ }).click()
      await expect(page.locator('.background.visible')).toBeHidden({ timeout: 5_000 })
    }
    expect(
      await page.evaluate(id => (window.__items as unknown as { savedId?: string }[]).some(i => i.savedId === id), delSavedId),
      '#so_del already removed from items list after local commit',
    ).toBe(false)
    expect((await firestore().collection('items').doc(delSavedId).get()).exists, '#so_del still on emulator while writes held').toBe(true)
    expect((await firestore().collection('items').doc(cmdDocId).get()).exists, 'command absent on emulator while writes held').toBe(false)

    await page.locator('img.user').click()
    await assertDiscardModal('held local-commit img.user')
    await page.keyboard.press('Enter')
    await page.waitForTimeout(100)
    await expect(modal, 'plain Enter leaves discard modal open after local commit').toBeVisible()
    await modal.locator('.button.cancel', { hasText: /^Stay Signed In$/ }).click()
    await expect(page.locator('.background.visible')).toBeHidden({ timeout: 5_000 })
    expect(
      await page.evaluate(() => [window._init_time, window._user?.uid, localStorage.getItem('mindpage_secret')]),
      'Cancel after local commit keeps page, account, and keys',
    ).toEqual([heldInit, ADMIN.uid, heldSecret])

    const cmdRet = await page.evaluate(() => window._create('/_signout', { command: true }))
    expect(cmdRet, '/_signout return value stays undefined').toBeUndefined()
    await assertDiscardModal('held local-commit /_signout')
    await page.keyboard.press('Escape')
    await expect(page.locator('.background.visible')).toBeHidden({ timeout: 5_000 })
    expect(await page.evaluate(() => window._init_time), 'Escape on /_signout keeps page').toBe(heldInit)

    await page.unroute(/Firestore\/Write\/channel/)
    releaseWrites()
    await expect
      .poll(async () => (await firestore().collection('items').doc(delSavedId).get()).exists, {
        message: 'queued delete reached emulator after Cancel and write unblock',
        timeout: 30_000,
      })
      .toBe(false)
    await expect
      .poll(async () => (await firestore().collection('items').doc(cmdDocId).get()).exists, {
        message: 'queued command reached emulator after Cancel and write unblock',
        timeout: 30_000,
      })
      .toBe(true)

    // 3. Body layout: dirty edit -> img.user -> plain Enter -> Stay Signed In -> verify draft/account/keys/page
    //    and preserved ordinary beforeunload -> /_signout -> Sign Out & Discard -> zero browser dialogs + anonymous landing
    const bodyTa = await openAndTypeDraft('#so_edit', ' draft-body')
    const bodyStateBefore = await page.evaluate(() => ({
      initTime: window._init_time,
      uid: window._user?.uid ?? null,
      secret: localStorage.getItem('mindpage_secret'),
      cachedUser: localStorage.getItem('mindpage_user'),
      mode: window._scroller_mode,
    }))
    expect(bodyStateBefore.mode, 'still Body layout before sign-out').toBe('body')
    await page.locator('img.user').click()
    await assertDiscardModal('Body img.user')
    await page.keyboard.press('Enter')
    await page.waitForTimeout(100)
    await expect(modal, 'Body: plain Enter does nothing').toBeVisible()
    await modal.locator('.button.cancel', { hasText: /^Stay Signed In$/ }).click()
    await expect(page.locator('.background.visible')).toBeHidden({ timeout: 5_000 })
    await expect(bodyTa, 'Body Cancel preserves exact draft').toHaveValue(/draft-body$/)
    expect(
      await page.evaluate(() => ({
        initTime: window._init_time,
        uid: window._user?.uid ?? null,
        secret: localStorage.getItem('mindpage_secret'),
        cachedUser: localStorage.getItem('mindpage_user'),
        mode: window._scroller_mode,
      })),
      'Body Cancel preserves account, keys, page, and layout',
    ).toEqual(bodyStateBefore)

    // Ordinary unload and kept-page notice are preserved after Cancel
    expect(await askBeforeUnload(), 'ordinary beforeunload still asks after Cancel').toBe('Discard unsaved changes?')
    await expect(modal, 'ordinary kept-page notice still opens after Cancel').toContainText('#so_edit', { timeout: 5_000 })
    await modal.locator('.button.confirm', { hasText: /^OK$/ }).click()
    await expect(page.locator('.background.visible')).toBeHidden({ timeout: 5_000 })

    const bodyDialogs: string[] = []
    const onBodyDialog = (d: { type: () => string; accept: () => Promise<void> }) => {
      bodyDialogs.push(d.type())
      void d.accept()
    }
    page.on('dialog', onBodyDialog)
    const bodyLoad = page.waitForEvent('load', { timeout: 30_000 })
    settling = true
    expect(await page.evaluate(() => window._create('/_signout', { command: true })), 'Body /_signout returns undefined').toBeUndefined()
    await assertDiscardModal('Body /_signout')
    await modal.locator('.button.extra', { hasText: /^Sign Out & Discard$/ }).click()
    await bodyLoad
    settling = false
    page.off('dialog', onBodyDialog)
    expect(bodyDialogs, 'Body Discard reloads with zero browser dialogs').toEqual([])
    await expect(page.getByText('Stay Anonymous', { exact: true })).toBeVisible({ timeout: 30_000 })
    expect(
      await page.evaluate(() => [localStorage.getItem('mindpage_secret'), localStorage.getItem('mindpage_user')]),
      'Body Discard cleared keys and cached user',
    ).toEqual([null, null])

    // 4. Page layout via launchScroller: same edit -> img.user -> plain Enter -> Stay Signed In -> verify state -> /_signout + Discard
    await prepareAdminPersonal(page)
    await expect.poll(() => page.evaluate(() => window.__hiddenAuthoritative), { timeout: 30_000 }).toBe(true)
    await waitAllSaved(page)
    settling = true
    const chooser = await launchScroller(page)
    await chooser.locator('[data-scroller-choice="page"]').click()
    await waitForApp(page)
    settling = false
    expect(
      await page.evaluate(() => [window._scroller_mode, document.documentElement.getAttribute('data-scroller')]),
      'switched into Page layout',
    ).toEqual(['page', 'page'])

    const pageTa = await openAndTypeDraft('#so_edit', ' draft-page')
    const pageStateBefore = await page.evaluate(() => ({
      initTime: window._init_time,
      uid: window._user?.uid ?? null,
      secret: localStorage.getItem('mindpage_secret'),
      cachedUser: localStorage.getItem('mindpage_user'),
      mode: window._scroller_mode,
    }))
    await page.locator('img.user').click()
    await assertDiscardModal('Page img.user')
    await page.keyboard.press('Enter')
    await page.waitForTimeout(100)
    await expect(modal, 'Page: plain Enter does nothing').toBeVisible()
    await modal.locator('.button.cancel', { hasText: /^Stay Signed In$/ }).click()
    await expect(page.locator('.background.visible')).toBeHidden({ timeout: 5_000 })
    await expect(pageTa, 'Page Cancel preserves exact draft').toHaveValue(/draft-page$/)
    expect(
      await page.evaluate(() => ({
        initTime: window._init_time,
        uid: window._user?.uid ?? null,
        secret: localStorage.getItem('mindpage_secret'),
        cachedUser: localStorage.getItem('mindpage_user'),
        mode: window._scroller_mode,
      })),
      'Page Cancel preserves account, keys, page, and Page layout',
    ).toEqual(pageStateBefore)

    const pageDialogs: string[] = []
    const onPageDialog = (d: { type: () => string; accept: () => Promise<void> }) => {
      pageDialogs.push(d.type())
      void d.accept()
    }
    page.on('dialog', onPageDialog)
    const pageLoad = page.waitForEvent('load', { timeout: 30_000 })
    settling = true
    expect(await page.evaluate(() => window._create('/_signout', { command: true })), 'Page /_signout returns undefined').toBeUndefined()
    await assertDiscardModal('Page /_signout')
    await modal.locator('.button.extra', { hasText: /^Sign Out & Discard$/ }).click()
    await pageLoad
    settling = false
    page.off('dialog', onPageDialog)
    expect(pageDialogs, 'Page Discard reloads with zero browser dialogs').toEqual([])
    await expect(page.getByText('Stay Anonymous', { exact: true })).toBeVisible({ timeout: 30_000 })

    // 5. Guard both sides of the human wait: account leaves while discard dialog is open -> stale consent rejected
    await prepareAdminPersonal(page)
    await openAndTypeDraft('#so_edit', ' draft-stale')
    const staleBefore = await page.evaluate(() => ({
      initTime: window._init_time,
      secret: localStorage.getItem('mindpage_secret'),
    }))
    await page.locator('img.user').click()
    await assertDiscardModal('stale-consent img.user')
    await page.evaluate(() =>
      (window.firebase.auth.getAuth(window.firebase) as { signOut: () => Promise<void> }).signOut(),
    )
    await expect
      .poll(() => page.evaluate(() => Boolean((window as unknown as { _notification_account_left?: boolean })._notification_account_left)), {
        message: 'account marked left while discard dialog waited',
        timeout: 15_000,
      })
      .toBe(true)
    await modal.locator('.button.extra', { hasText: /^Sign Out & Discard$/ }).click()
    await expect(modal, 'stale consent rejected; queued expired-session recovery dialog takes over').toContainText(
      'Copy unsaved',
      { timeout: 10_000 },
    )
    expect(
      await page.evaluate(() => ({
        initTime: window._init_time,
        secret: localStorage.getItem('mindpage_secret'),
      })),
      'rejected stale consent did not run signOut() teardown or reload',
    ).toEqual(staleBefore)

    expect(pageErrors, 'no unexpected pageerrors').toEqual([])
  } finally {
    await page.evaluate(() => (window as unknown as { __so_release_idb?: () => void }).__so_release_idb?.()).catch(() => {})
    settling = true
    await page.unroute(/Firestore\/Write\/channel/).catch(() => {})
    releaseWrites()
    await ctx.close()
    await cleanupAccount(adminSnapshot)
  }
})

test('shift recorder: event wiring and visible-reference survival in Body and Page modes', async ({
  browser,
  browserName,
}) => {
  test.setTimeout(180_000)
  test.skip(Date.now() + test.info().timeout >= SHIFT_REC_END_MS, 'shift1 diagnostic expired')
  const adminSnapshot = await snapshotAccount(ADMIN.uid)
  let settling = false
  const pageErrors: string[] = []
  const isAbort = makeWebKitAbortFilter(browserName, () => settling)
  const ctx = await browser.newContext({ viewport: { width: 430, height: 844 } })
  const page = await ctx.newPage()
  const warns: string[] = []
  page.on('pageerror', err => void (!isAbort(err) && pageErrors.push(err.message)))
  page.on('console', msg => { if (msg.type() === 'warning') warns.push(msg.text()) })

  const parseShift = (line: string) => {
    expect(line, 'shift1 line matches full grammar').toMatch(SHIFT_REC_RE)
    expect(line.length, 'shift1 line under 200 chars').toBeLessThan(200)
    const map = Object.fromEntries(line.split(' ').slice(1).map(tok => tok.split('=')))
    return {
      layout: map.l,
      ref: map.r,
      ev: parseInt(map.e, 16),
      val: parseInt(map.v, 16),
      dw: Number(map.dw),
      da: Number(map.da),
      ds: Number(map.ds),
      dv: map.dv.split(',').map(Number),
      m: map.m.split(',').map(Number),
      vc: Number(map.vc),
    }
  }
  const shiftLines = () => warns.filter(l => l.startsWith('shift1 '))

  try {
    await prepareAdminPersonal(page, '/')
    expect(await install(page, 'todoer'), '/_install todoer').toBeNull()
    await waitAllSaved(page)
    settling = true
    await page.reload()
    await waitForApp(page)
    settling = false
    await expect.poll(() => page.evaluate(() => window._server_confirmed), { timeout: 30_000 }).toBe(true)
    await expect.poll(() => page.evaluate(() => window.__hiddenAuthoritative), { timeout: 30_000 }).toBe(true)

    await page.evaluate(() => (window._item('#todoer') as unknown as { eval: (s: string) => void }).eval('create_pinned_item()'))
    await expect.poll(() => page.locator('.todoer-widget').count(), { timeout: 30_000 }).toBeGreaterThanOrEqual(1)
    await waitAllSaved(page)

    const filler = Array.from({ length: 16 }, (_, i) => {
      const idx = 16 - i
      const lines = Array.from({ length: 6 }, (_, l) => `Line ${l + 1} of filler note ${idx} for shift recorder.`).join('\n')
      return `#sr_fill_${idx}\n${lines}`
    })
    const notes = [
      ...filler.slice(0, 8),
      '#sr_ref\nReference card below todo list for shift recorder fixture.\nSecond line of reference card.\nThird line of reference card.',
      ...filler.slice(8),
      '#sr_t7\n#todo seventh standing todo item',
      '#sr_t6\n#todo sixth standing todo item',
      '#sr_t5\n#todo fifth standing todo item',
      '#sr_t4\n#todo fourth standing todo item',
      '#sr_t3\n#todo third standing todo item',
      '#sr_t2\n#todo second standing todo item',
      '#sr_t1\n#todo first standing todo item',
      '#sr_extra\n#note extra toggleable item',
    ]
    await page.evaluate(async texts => {
      for (const t of texts) {
        window._create(t)
        await new Promise(r => setTimeout(r, 5))
      }
    }, notes)
    await waitAllSaved(page)
    await revealAllItems(page, '#sr_ref')
    await expect(page.locator('.todoer-widget').first().locator('.list > .list-item-container')).toHaveCount(7, { timeout: 30_000 })

    const runCardAndRowChecks = async (expectedMode: 'body' | 'page') => {
      const modeCheck = await page.evaluate(() => [window._scroller_mode, document.documentElement.dataset.scroller ?? null])
      expect(modeCheck, `assert window._scroller_mode === ${expectedMode}`).toEqual([expectedMode, expectedMode === 'page' ? 'page' : null])

      // 1. Visible card below widget: position #sr_ref at 0.45 * vpHeight with widget wholly above viewport
      const cardReady = await page.evaluate(() => {
        const refEl = window._item('#sr_ref', true)?.elem
        const widget = document.querySelector<HTMLElement>('.column:not(.hidden) .super-container:not(.hidden) .todoer-widget')
        const scroller = window._scroller?.() ?? document.body
        if (!refEl || !widget) return null
        const targetY = Math.max(0, scroller.scrollTop + refEl.getBoundingClientRect().top - window.innerHeight * 0.42)
        window._scroll_to(targetY)
        window.dispatchEvent(new Event('pointerdown'))
        return { widgetBottom: widget.getBoundingClientRect().bottom, refTop: refEl.getBoundingClientRect().top }
      })
      expect(cardReady, `${expectedMode}: #sr_ref positioned`).toBeTruthy()
      expect(cardReady!.widgetBottom, `${expectedMode}: widget wholly above viewport`).toBeLessThan(-10)
      await page.waitForTimeout(SHIFT_REC_LIMITS.quietMs + 500)

      const countBeforeCard = shiftLines().length
      await page.evaluate(() => {
        const it = window._item('#sr_extra', true) as unknown as { text: string; write: (t: string, m: string) => void }
        const next = it.text.includes('#todo') ? it.text.replace('#todo', '#note') : it.text.replace('#note', '#todo')
        it.write(next, '')
      })
      await expect.poll(() => shiftLines().length, { timeout: 10_000 }).toBe(countBeforeCard + 1)
      const cardLine = shiftLines()[countBeforeCard]
      const cardRec = parseShift(cardLine)
      expect(cardRec.layout, `${expectedMode} card line layout`).toBe(expectedMode)
      expect(cardRec.ref, `${expectedMode} card ref kind`).toBe('card')
      expect(cardRec.ev & SHIFT_EV.widgetChild, `${expectedMode} widget direct childList bit`).toBe(SHIFT_EV.widgetChild)
      expect(cardRec.ev & SHIFT_EV.scroll, `${expectedMode} scroll event wired on active scroller`).toBe(SHIFT_EV.scroll)
      expect(cardRec.val & (SHIFT_VAL.refMissing | SHIFT_VAL.refHidden | SHIFT_VAL.refAmbig | SHIFT_VAL.refReordered), `${expectedMode} card ref valid`).toBe(0)
      expect(Math.abs(cardRec.dw), `${expectedMode} widget delta non-trivial`).toBeGreaterThan(10)
      expect(Math.abs(cardRec.ds), `${expectedMode} compensation scroll measured`).toBeGreaterThan(10)
      expect(Math.abs(cardRec.m[2]), `${expectedMode} compensated card stayed near steady`).toBeLessThanOrEqual(3)

      // 2. Visible row inside main widget: survive full .list rebuild when an earlier row above it is removed
      const rowSetup = await page.evaluate(() => {
        const col = document.querySelector<HTMLElement>('.column:not(.hidden):not(.multi-column)')
        const widget = col?.querySelector<HTMLElement>('.super-container:not(.hidden) .todoer-widget')
        const scroller = window._scroller?.() ?? document.body
        if (!col || !widget) return null
        const rows = Array.from(widget.querySelectorAll<HTMLElement>(':scope > .list > .list-item-container[data-id]'))
        if (rows.length < 4) return null
        const topId = rows[0].getAttribute('data-id')!
        const targetRow = rows[3]
        const targetId = targetRow.getAttribute('data-id')!
        const r = targetRow.getBoundingClientRect()
        const targetY = Math.max(0, scroller.scrollTop + r.top + r.height / 2 - window.innerHeight * 0.45)
        window._scroll_to(targetY)
        const cr = col.getBoundingClientRect()
        const x = Math.max(1, Math.min(window.innerWidth - 2, cr.left + cr.width / 2))
        const hit = document.elementFromPoint(x, window.innerHeight * 0.45)?.closest('.list-item-container')?.getAttribute('data-id') ?? null
        window.dispatchEvent(new Event('pointerdown'))
        return { topId, targetId, hit, count: rows.length }
      })
      expect(rowSetup, `${expectedMode}: main widget rows positioned`).toBeTruthy()
      expect(rowSetup!.hit, `${expectedMode}: point-hit lands on surviving row below top row`).toBe(rowSetup!.targetId)
      expect(rowSetup!.topId).not.toBe(rowSetup!.targetId)
      await page.waitForTimeout(SHIFT_REC_LIMITS.quietMs + 500)

      const countBeforeRow = shiftLines().length
      await page.evaluate(({ topId, fireVp }) => {
        const it = window._item(topId) as unknown as { text: string; write: (t: string, m: string) => void }
        it.write(it.text.replace('#todo', '#note'), '')
        if (fireVp) window.visualViewport?.dispatchEvent(new Event('resize'))
      }, { topId: rowSetup!.topId, fireVp: expectedMode === 'page' })
      await expect.poll(() => shiftLines().length, { timeout: 10_000 }).toBe(countBeforeRow + 1)
      const rowLine = shiftLines()[countBeforeRow]
      const rowRec = parseShift(rowLine)
      expect(rowRec.layout, `${expectedMode} row line layout`).toBe(expectedMode)
      expect(rowRec.ref, `${expectedMode} row ref kind`).toBe('main')
      expect(rowRec.ev & SHIFT_EV.widgetChild, `${expectedMode} row rebuild widgetChild bit`).toBe(SHIFT_EV.widgetChild)
      expect(rowRec.val & (SHIFT_VAL.refMissing | SHIFT_VAL.refHidden | SHIFT_VAL.refAmbig | SHIFT_VAL.refReordered), `${expectedMode} row ref survived .list rebuild cleanly`).toBe(0)
      expect(Math.abs(rowRec.m[1]), `${expectedMode} surviving row shifted when row above removed`).toBeGreaterThanOrEqual(SHIFT_REC_LIMITS.minMovePx)
      if (expectedMode === 'page') {
        expect(rowRec.ev & SHIFT_EV.viewport, 'Page mode visualViewport listener wired').toBe(SHIFT_EV.viewport)
        expect(rowRec.vc, 'Page mode viewport event counted').toBeGreaterThanOrEqual(1)
      }
      for (const l of [cardLine, rowLine]) {
        expect(l).not.toContain('sr_ref')
        expect(l).not.toContain(rowSetup!.targetId)
        expect(l).not.toContain('todoer-widget')
      }
    }

    // ---- Phase 1: Old (Body) layout ----
    await runCardAndRowChecks('body')
    const stored = await decryptedInstanceConsole(page, ADMIN_SECRET, 'shift-rec-body')
    const storedShift = stored.filter(l => l.text.startsWith('shift1 '))
    expect(storedShift.length, 'shift1 lines persisted via warnDiagnostic into encrypted console').toBeGreaterThanOrEqual(2)
    for (const entry of storedShift) expect(entry.text).toMatch(SHIFT_REC_RE)

    // ---- Phase 2: Page layout (same fixture, fresh document) ----
    await waitAllSaved(page)
    settling = true
    const chooser = await launchScroller(page)
    await chooser.locator('[data-scroller-choice="page"]').click()
    await waitForApp(page)
    settling = false
    await expect(chooser).toHaveCount(0)
    await expect.poll(() => page.evaluate(() => window._server_confirmed), { timeout: 30_000 }).toBe(true)
    await revealAllItems(page, '#sr_ref')
    await runCardAndRowChecks('page')

    expect(pageErrors, 'no unexpected pageerrors').toEqual([])
  } finally {
    await ctx.close()
    await cleanupAccount(adminSnapshot)
  }
})

test('Body partial-list row anchor keeps surviving row steady across rebuilds while leaving controls and Page layout untouched', async ({
  browser,
  browserName,
}) => {
  test.setTimeout(180_000)
  const adminSnapshot = await snapshotAccount(ADMIN.uid)
  let settling = false
  const pageErrors: string[] = []
  const isAbort = makeWebKitAbortFilter(browserName, () => settling)
  const ctx = await browser.newContext({ viewport: { width: 430, height: 844 }, hasTouch: true })
  const page = await ctx.newPage()
  page.on('pageerror', err => void (!isAbort(err) && pageErrors.push(err.message)))
  const cdp = browserName === 'chromium' ? await ctx.newCDPSession(page) : null

  type RowAnchorItem = {
    id: string
    saved_id?: string
    text: string
    _global_store: { _todoer?: Record<string, unknown> }
    write: (t: string, m: string) => void
    save_global_store: (opts?: Record<string, unknown>) => void
    eval: (code: string) => unknown
  }
  type ScrollSpyState = {
    writesAtRender: number[]
    writesAfterRender: number[]
    docElWrites: number[]
    afterFired: boolean
    cleanup: () => void
  }
  type TodoerReaderState = {
    touches?: number
    touched?: number
    moved?: number
    timer?: unknown
    held?: Set<unknown>
  }
  type RowAnchorWidget = HTMLElement & {
    _heightHeld?: boolean
    _orderAfterDrag?: unknown
    _dndRefused?: boolean
    _storage_key?: string | null
  }
  type RowAnchorList = HTMLElement & {
    _todoer_touch_press?: boolean
  }
  type ScrollGuardRecord = {
    ready: boolean | null
    scrollerMode: string | null
    scrollerIsBody: boolean
    visibilityState: DocumentVisibilityState
    lastReaderScrollAgeMs: number | null
    readerScrollSeq: number | null
    historyUpdatePending: boolean
    popstateScrollPending: boolean
    editorChangePending: boolean
    modalVisible: boolean
    layoutPending: boolean
    rendered: boolean
    chooserOpen: boolean
    anyItemEditing: boolean | null
    todoerReader: {
      present: boolean
      touches: number
      touchedAgeMs: number | null
      movedAgeMs: number | null
      readerScrolling: boolean
      heldCount: number
      hasTimer: boolean
    }
    todoerWindowsHold: boolean
    todoerScrollHold: boolean
    todoerTouchDisarmed: boolean
    todoerLastReleaseAgeMs: number | null
    widgetHeightHeld: boolean
    widgetOrderAfterDrag: boolean
    widgetDndRefused: boolean
    widgetStorageKey: string | null
    listTouchPress: boolean
    activeTag: string | null
  }
  type RowAnchorWin = {
    _todoer_after_render?: ((wg?: Element) => void) | undefined
    _body_row_anchor_ready?: () => boolean
    _scroller_mode?: string | null
    _scroller?: () => HTMLElement | null
    _last_reader_scroll_time?: number
    _reader_scroll_seq?: number
    _history_update_pending?: boolean
    _popstate_scroll_pending?: boolean
    _editor_change_pending?: boolean
    _modal_visible?: () => boolean
    __layoutPending?: boolean
    __rendered?: boolean
    __items?: { editing?: boolean; composing?: boolean }[]
    _todoer_reader?: TodoerReaderState
    _todoer_windows?: { hold?: unknown } | null
    _todoer_scroll_hold?: unknown
    _todoer_touch_watch?: { disarmed?: boolean } | null
    _todoer_last_release?: number
    _history_index: number
    _item: (ref: string, silent?: boolean) => RowAnchorItem | null
    __raSpy?: ScrollSpyState
    __raReadGuards?: () => ScrollGuardRecord
  }
  type FrameSnap = {
    anchorTop: number | null
    nextTop: number | null
    scrollTop: number
    vpOffsetTop: number
    vpHeight: number
    vpScale: number
    rowCount: number
    anchorIdx: number
    anchorUnique: boolean
    nextUnique: boolean
    listHeight: number
    listTop: number
    listBottom: number
    headBottom: number | null
  }
  type SampleResult = {
    before: FrameSnap
    after: FrameSnap
    f1: FrameSnap
    f2: FrameSnap
    f3: FrameSnap
    settle: FrameSnap
    writesAtRender: number[]
    writesAfterRender: number[]
    docElWrites: number[]
    guards: ScrollGuardRecord
  }
  type Action = 'insert_above' | 'remove_above' | 'insert_below' | 'cross_anchor'

  const MAIN_WIDGET_SEL = '.column:not(.hidden):not(.multi-column) .super-container:not(.hidden) .todoer-widget'

  const installScrollSpy = () =>
    page.evaluate(() => {
      const w = window as unknown as RowAnchorWin
      w.__raSpy?.cleanup()
      const proto = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollTop')
        ? Element.prototype
        : HTMLElement.prototype
      const desc = Object.getOwnPropertyDescriptor(proto, 'scrollTop')!
      const docEl = document.scrollingElement
      const state: ScrollSpyState = {
        writesAtRender: [],
        writesAfterRender: [],
        docElWrites: [],
        afterFired: false,
        cleanup: () => {
          delete (document.body as unknown as Record<string, unknown>).scrollTop
          if (docEl && docEl !== document.body) delete (docEl as unknown as Record<string, unknown>).scrollTop
          delete w._todoer_after_render
          delete w.__raSpy
        },
      }
      Object.defineProperty(document.body, 'scrollTop', {
        configurable: true,
        get() { return desc.get!.call(this) },
        set(v: number) {
          const prev = desc.get!.call(this) as number
          ;(state.afterFired ? state.writesAfterRender : state.writesAtRender).push(Math.round((v - prev) * 100) / 100)
          desc.set!.call(this, v)
        },
      })
      if (docEl && docEl !== document.body) {
        Object.defineProperty(docEl, 'scrollTop', {
          configurable: true,
          get() { return desc.get!.call(this) },
          set(v: number) {
            const prev = desc.get!.call(this) as number
            state.docElWrites.push(Math.round((v - prev) * 100) / 100)
            desc.set!.call(this, v)
          },
        })
      }
      w.__raSpy = state
    })

  const cleanupScrollSpy = () =>
    page.evaluate(() => {
      ;(window as unknown as RowAnchorWin).__raSpy?.cleanup()
    })

  const waitStableFrames = async (n = 2) => {
    const settled = await page.evaluate(
      count =>
        new Promise<boolean>(resolve => {
          const scroller = () => window._scroller?.() ?? document.body
          let stable = 0
          let prevS = scroller().scrollTop
          let prevH = window.visualViewport?.height ?? window.innerHeight
          let prevOff = window.visualViewport?.offsetTop ?? 0
          let guard = 0
          const step = () => {
            guard++
            const s = scroller().scrollTop
            const h = window.visualViewport?.height ?? window.innerHeight
            const off = window.visualViewport?.offsetTop ?? 0
            if (Math.abs(s - prevS) < 0.5 && Math.abs(h - prevH) < 0.5 && Math.abs(off - prevOff) < 0.5) stable++
            else stable = 0
            prevS = s
            prevH = h
            prevOff = off
            if (stable >= count) resolve(true)
            else if (guard >= 30) resolve(false)
            else requestAnimationFrame(step)
          }
          requestAnimationFrame(step)
        }),
      n,
    )
    expect(settled, `scroll and viewport settled within 30 frames (${n} stable frames)`).toBe(true)
  }

  const READY_TIMEOUT_MS = 15_000

  const ensureGuardReader = () =>
    page.evaluate(
      ({ sel, chooserId }) => {
        const w = window as unknown as RowAnchorWin
        if (w.__raReadGuards) return
        w.__raReadGuards = (): ScrollGuardRecord => {
          const now = Date.now()
          const widget = document.querySelector<RowAnchorWidget>(sel)
          const list = widget?.querySelector<RowAnchorList>(':scope > .list') ?? null
          const r = w._todoer_reader
          const touchedAgeMs = r && r.touched && r.touched > 0 ? now - r.touched : null
          const movedAgeMs = r && r.moved && r.moved > 0 ? now - r.moved : null
          const readerScrolling =
            !!r && ((!!r.touches && r.touches > 0 && now - (r.touched ?? 0) < 10_000) || now - (r.moved ?? 0) < 150)
          const lastReaderScroll = w._last_reader_scroll_time ?? 0
          const lastRelease = w._todoer_last_release ?? 0
          return {
            ready: w._body_row_anchor_ready?.() ?? null,
            scrollerMode: w._scroller_mode ?? null,
            scrollerIsBody: (w._scroller?.() ?? document.body) === document.body,
            visibilityState: document.visibilityState,
            lastReaderScrollAgeMs: lastReaderScroll > 0 ? now - lastReaderScroll : null,
            readerScrollSeq: w._reader_scroll_seq ?? null,
            historyUpdatePending: !!w._history_update_pending,
            popstateScrollPending: !!w._popstate_scroll_pending,
            editorChangePending: !!w._editor_change_pending,
            modalVisible: !!w._modal_visible?.(),
            layoutPending: !!w.__layoutPending,
            rendered: !!w.__rendered,
            chooserOpen: !!document.getElementById(chooserId),
            anyItemEditing: Array.isArray(w.__items) ? w.__items.some(it => !!it.editing || !!it.composing) : null,
            todoerReader: {
              present: !!r,
              touches: r?.touches ?? 0,
              touchedAgeMs,
              movedAgeMs,
              readerScrolling,
              heldCount: r?.held?.size ?? 0,
              hasTimer: r?.timer != null,
            },
            todoerWindowsHold: !!w._todoer_windows?.hold,
            todoerScrollHold: !!w._todoer_scroll_hold,
            todoerTouchDisarmed: !!w._todoer_touch_watch?.disarmed,
            todoerLastReleaseAgeMs: lastRelease > 0 ? now - lastRelease : null,
            widgetHeightHeld: !!widget?._heightHeld,
            widgetOrderAfterDrag: !!widget?._orderAfterDrag,
            widgetDndRefused: !!widget?._dndRefused,
            widgetStorageKey: widget?._storage_key ?? null,
            listTouchPress: !!list?._todoer_touch_press,
            activeTag: document.activeElement?.tagName ?? null,
          }
        }
      },
      { sel: MAIN_WIDGET_SEL, chooserId: SCROLLER_CHOOSER_ID },
    )

  const isGuardsReady = (mode: 'body' | 'page', g: ScrollGuardRecord) =>
    mode === 'body'
      ? g.ready === true &&
        !g.historyUpdatePending &&
        !g.popstateScrollPending &&
        !g.editorChangePending &&
        !g.todoerReader.readerScrolling
      : g.ready === false && !g.historyUpdatePending && !g.popstateScrollPending && !g.editorChangePending

  const pollRowAnchorReady = async (mode: 'body' | 'page', label: string) => {
    await ensureGuardReader()
    let lastGuards: ScrollGuardRecord | null = null
    try {
      await expect
        .poll(
          async () => {
            lastGuards = await page.evaluate(() => (window as unknown as RowAnchorWin).__raReadGuards!())
            return isGuardsReady(mode, lastGuards)
          },
          { timeout: READY_TIMEOUT_MS },
        )
        .toBe(true)
    } catch {
      expect(
        false,
        `${label}: row-anchor readiness did not return within ${READY_TIMEOUT_MS} ms (mode=${mode}, guards=${JSON.stringify(lastGuards)})`,
      ).toBe(true)
    }
    return lastGuards!
  }

  const waitRowAnchorReady = async (mode: 'body' | 'page', label: string = mode) => {
    await waitStableFrames(2)
    await pollRowAnchorReady(mode, label)
    await waitStableFrames(2)
    await pollRowAnchorReady(mode, `${label} after settle`)
  }

  const positionPartialList = async (mode: 'body' | 'page', targetIdx = 6, clipPx = 10) => {
    const pos = await page.evaluate(
      ({ sel, idx, clip }) => {
        const list = document.querySelector<HTMLElement>(`${sel} > .list`)
        const scroller = window._scroller?.() ?? document.body
        if (!list) return null
        const rows = Array.from(list.children).filter(
          (e): e is HTMLElement => e.classList.contains('list-item-container') && !!e.getAttribute('data-id'),
        )
        if (rows.length <= idx + 1) return null
        const target = rows[idx]
        const next = rows[idx + 1]
        const r = target.getBoundingClientRect()
        window._scroll_to?.(Math.max((window._page_top?.() ?? 0) + 40, scroller.scrollTop + r.top + clip))
        return { anchorId: target.getAttribute('data-id')!, nextId: next.getAttribute('data-id')! }
      },
      { sel: MAIN_WIDGET_SEL, idx: targetIdx, clip: clipPx },
    )
    expect(pos, `${mode}: positioned partial list`).toBeTruthy()
    await waitRowAnchorReady(mode, `${mode} position`)
    const verify = await page.evaluate(
      ({ sel, anchorId }) => {
        const list = document.querySelector<HTMLElement>(`${sel} > .list`)
        if (!list) return null
        const vv = window.visualViewport
        const vpTop = vv?.offsetTop ?? 0
        const lr = list.getBoundingClientRect()
        const rows = Array.from(list.children).filter(
          (e): e is HTMLElement => e.classList.contains('list-item-container') && !!e.getAttribute('data-id'),
        )
        const ids = rows.map(e => e.getAttribute('data-id')!)
        const topmost = rows.find(e => {
          const r = e.getBoundingClientRect()
          return r.height > 0 && r.width > 0 && r.bottom > vpTop
        })
        const tr = topmost?.getBoundingClientRect()
        return {
          listCrossesTop: lr.top < vpTop && lr.bottom > vpTop,
          topmostId: topmost?.getAttribute('data-id') ?? null,
          clipped: !!tr && tr.top < vpTop && tr.bottom > vpTop,
          unique: ids.filter(id => id === anchorId).length === 1,
          vpScale: vv?.scale ?? 1,
          vpOffsetTop: vpTop,
        }
      },
      { sel: MAIN_WIDGET_SEL, anchorId: pos!.anchorId },
    )
    expect(verify, `${mode}: anchor geometry verified`).toBeTruthy()
    expect(verify!.listCrossesTop, `${mode}: .list crosses visible top`).toBe(true)
    expect(verify!.topmostId, `${mode}: actual unique topmost intersecting row matches target`).toBe(pos!.anchorId)
    expect(verify!.clipped, `${mode}: topmost intersecting row is clipped at visible top`).toBe(true)
    expect(verify!.unique, `${mode}: anchor data-id is unique`).toBe(true)
    expect(Math.abs(verify!.vpScale - 1), `${mode}: unzoomed viewport`).toBeLessThan(0.01)
    expect(Math.abs(verify!.vpOffsetTop), `${mode}: zero visualViewport offsetTop`).toBeLessThan(1)
    return pos!
  }

  const runRebuildSample = async (
    anchorId: string,
    nextId: string,
    action: Action,
    readyMode: 'body' | 'page' | null = null,
    label: string = action,
  ): Promise<SampleResult> => {
    await ensureGuardReader()
    await installScrollSpy()
    try {
      const out = await page.evaluate(
        async ({ sel, aId, nId, act, mode, readyTimeout }): Promise<SampleResult | { timedOut: true; guards: ScrollGuardRecord }> => {
          const w = window as unknown as RowAnchorWin
          const spy = w.__raSpy!
          const readGuards = w.__raReadGuards!
          const readyNow = (g: ScrollGuardRecord): boolean =>
            mode === 'body'
              ? g.ready === true &&
                !g.historyUpdatePending &&
                !g.popstateScrollPending &&
                !g.editorChangePending &&
                !g.todoerReader.readerScrolling
              : g.ready === false && !g.historyUpdatePending && !g.popstateScrollPending && !g.editorChangePending
          let guards = readGuards()
          if (mode !== null && !readyNow(guards)) {
            const deadline = Date.now() + readyTimeout
            while (!readyNow(guards)) {
              if (Date.now() >= deadline) {
                spy.cleanup()
                return { timedOut: true, guards }
              }
              await new Promise(r => setTimeout(r, 25))
              guards = readGuards()
            }
          }
          spy.writesAtRender.length = 0
          spy.writesAfterRender.length = 0
          spy.docElWrites.length = 0
          return await new Promise<SampleResult>((resolve, reject) => {
            const scroller = () => window._scroller?.() ?? document.body
            const mainWidget = document.querySelector<HTMLElement>(sel)
            const snap = (): FrameSnap => {
              const list = mainWidget?.querySelector<HTMLElement>(':scope > .list')
              const vv = window.visualViewport
              const vpOffsetTop = vv?.offsetTop ?? 0
              const vpHeight = vv?.height ?? window.innerHeight
              const vpScale = vv?.scale ?? 1
              const rows = list
                ? Array.from(list.children).filter(
                    (e): e is HTMLElement => e.classList.contains('list-item-container') && !!e.getAttribute('data-id'),
                  )
                : []
              const ids = rows.map(e => e.getAttribute('data-id')!)
              const aIdx = ids.indexOf(aId)
              const aUnique = aIdx >= 0 && ids.lastIndexOf(aId) === aIdx
              const nIdx = ids.indexOf(nId)
              const nUnique = nIdx >= 0 && ids.lastIndexOf(nId) === nIdx
              const aTopRaw = aUnique ? rows[aIdx].getBoundingClientRect().top - vpOffsetTop : null
              const nTopRaw = nUnique ? rows[nIdx].getBoundingClientRect().top - vpOffsetTop : null
              const lr = list?.getBoundingClientRect()
              const hr = rows[0]?.getBoundingClientRect()
              return {
                anchorTop: aTopRaw != null && Number.isFinite(aTopRaw) ? aTopRaw : null,
                nextTop: nTopRaw != null && Number.isFinite(nTopRaw) ? nTopRaw : null,
                scrollTop: scroller().scrollTop,
                vpOffsetTop,
                vpHeight,
                vpScale,
                rowCount: rows.length,
                anchorIdx: aIdx,
                anchorUnique: aUnique,
                nextUnique: nUnique,
                listHeight: lr?.height ?? 0,
                listTop: (lr?.top ?? 0) - vpOffsetTop,
                listBottom: (lr?.bottom ?? 0) - vpOffsetTop,
                headBottom: hr ? hr.bottom - vpOffsetTop : null,
              }
            }

            const before = snap()
            const matchesExpectedChange = (afterSnap: FrameSnap): boolean => {
              if (act === 'insert_above') return afterSnap.rowCount === before.rowCount + 1 && afterSnap.anchorIdx === before.anchorIdx + 1
              if (act === 'remove_above') return afterSnap.rowCount === before.rowCount - 1 && afterSnap.anchorIdx === before.anchorIdx - 1
              if (act === 'insert_below') return afterSnap.rowCount === before.rowCount + 1 && afterSnap.anchorIdx === before.anchorIdx
              return afterSnap.rowCount === before.rowCount && afterSnap.anchorIdx === before.anchorIdx + 1
            }

            const timer = setTimeout(() => {
              spy.cleanup()
              reject(new Error(`timed out waiting for _todoer_after_render on ${act} (guards=${JSON.stringify(guards)})`))
            }, 15_000)

            w._todoer_after_render = (wg?: Element) => {
              if (!mainWidget || wg !== mainWidget) return
              if (spy.afterFired) return
              const after = snap()
              if (!matchesExpectedChange(after)) return
              spy.afterFired = true
              clearTimeout(timer)
              requestAnimationFrame(() => {
                const f1 = snap()
                requestAnimationFrame(() => {
                  const f2 = snap()
                  requestAnimationFrame(() => {
                    const f3 = snap()
                    setTimeout(() => {
                      requestAnimationFrame(() => {
                        const settle = snap()
                        const res: SampleResult = {
                          before,
                          after,
                          f1,
                          f2,
                          f3,
                          settle,
                          writesAtRender: [...spy.writesAtRender],
                          writesAfterRender: [...spy.writesAfterRender],
                          docElWrites: [...spy.docElWrites],
                          guards,
                        }
                        spy.cleanup()
                        resolve(res)
                      })
                    }, 150)
                  })
                })
              })
            }

            try {
              const pinnedId = mainWidget?.closest('.super-container')?.id.slice(16) ?? ''
              const pinItem = pinnedId ? w._item(pinnedId, true) : null
              if (!pinItem) throw new Error('pinned todoer item not found')
              const gs = (pinItem._global_store._todoer ??= {})
              const curStored = String(gs['#todo'] ?? '')
                .split(',')
                .filter(Boolean)

              if (act === 'insert_above') {
                const above = w._item('#ra_above', true)!
                gs['#todo'] = curStored.filter(id => id !== above.saved_id && id !== above.id).join(',')
                above.write(above.text.replace('#note', '#todo'), '')
              } else if (act === 'remove_above') {
                const above = w._item('#ra_above', true)!
                above.write(above.text.replace('#todo', '#note'), '')
              } else if (act === 'insert_below') {
                const below = w._item('#ra_below', true)!
                const sid = below.saved_id ?? below.id
                gs['#todo'] = [...curStored.filter(id => id !== sid), sid].join(',')
                below.write(below.text.replace('#note', '#todo'), '')
              } else {
                const mover = w._item('#ra_t13', true)!
                const sid = mover.saved_id ?? mover.id
                gs['#todo'] = [sid, ...curStored.filter(id => id !== sid)].join(',')
                w._item('#todoer', true)!.eval('_rerender_todoer_widgets()')
              }
            } catch (err) {
              clearTimeout(timer)
              spy.cleanup()
              reject(err)
            }
          })
        },
        { sel: MAIN_WIDGET_SEL, aId: anchorId, nId: nextId, act: action, mode: readyMode, readyTimeout: READY_TIMEOUT_MS },
      )
      if ('timedOut' in out) {
        expect(
          out.timedOut,
          `${label}: row-anchor readiness did not return within ${READY_TIMEOUT_MS} ms just before ${action} (mode=${readyMode}, guards=${JSON.stringify(out.guards)})`,
        ).toBe(false)
        throw new Error(`${label}: row-anchor readiness timed out`)
      }
      return out
    } finally {
      await cleanupScrollSpy()
    }
  }

  const namedFramesOf = (s: SampleResult) =>
    [
      ['after', s.after],
      ['f1', s.f1],
      ['f2', s.f2],
      ['f3', s.f3],
      ['settle', s.settle],
    ] as const

  const deltas = (s: SampleResult) => {
    const r = (v: number | null) => (v == null ? null : Math.round(v * 100) / 100)
    const frames = namedFramesOf(s).map(([, f]) => f)
    return {
      dAnchor: frames.map(f => (f.anchorTop == null || s.before.anchorTop == null ? null : r(f.anchorTop - s.before.anchorTop))),
      dNext: frames.map(f => (f.nextTop == null || s.before.nextTop == null ? null : r(f.nextTop - s.before.nextTop))),
      ds: frames.map(f => r(f.scrollTop - s.before.scrollTop)),
      dw: r(s.after.listHeight - s.before.listHeight),
      writesAtRender: s.writesAtRender,
      writesAfterRender: s.writesAfterRender,
      docElWrites: s.docElWrites,
      guards: s.guards,
    }
  }

  const guardNote = (s: SampleResult) => `guards=${JSON.stringify(s.guards)}`

  const assertViewportAndRows = (s: SampleResult, label: string, steadyPx?: number) => {
    const gn = guardNote(s)
    for (const [k, f] of [['before', s.before] as const, ...namedFramesOf(s)]) {
      expect(Math.abs(f.vpScale - 1), `${label} ${k}: vpScale steady (${gn})`).toBeLessThan(0.01)
      expect(Math.abs(f.vpOffsetTop), `${label} ${k}: vpOffsetTop zero (${gn})`).toBeLessThan(1)
      expect(Math.abs(f.vpHeight - s.before.vpHeight), `${label} ${k}: vpHeight steady (${gn})`).toBeLessThanOrEqual(1)
      expect(f.anchorUnique, `${label} ${k}: anchor row present exactly once (${gn})`).toBe(true)
      expect(f.nextUnique, `${label} ${k}: next row present exactly once (${gn})`).toBe(true)
      expect(typeof f.anchorTop === 'number' && Number.isFinite(f.anchorTop), `${label} ${k}: finite anchorTop (${gn})`).toBe(true)
      expect(typeof f.nextTop === 'number' && Number.isFinite(f.nextTop), `${label} ${k}: finite nextTop (${gn})`).toBe(true)
    }
    if (steadyPx !== undefined) {
      for (const [k, f] of namedFramesOf(s)) {
        expect(Math.abs((f.anchorTop as number) - (s.before.anchorTop as number)), `${label} ${k}: anchor stayed within ${steadyPx} px (${gn})`).toBeLessThanOrEqual(steadyPx)
        expect(Math.abs((f.nextTop as number) - (s.before.nextTop as number)), `${label} ${k}: next visible row stayed within ${steadyPx} px (${gn})`).toBeLessThanOrEqual(steadyPx)
      }
    }
  }

  const assertSignedHold = (s: SampleResult, label: string, sign: 1 | -1) => {
    const d = deltas(s)
    const gn = guardNote(s)
    assertViewportAndRows(s, label, 1.5)
    expect(s.after.rowCount, `${label}: row count delta ${sign} (${gn})`).toBe(s.before.rowCount + sign)
    expect(s.after.anchorIdx, `${label}: anchor index delta ${sign} (${gn})`).toBe(s.before.anchorIdx + sign)
    expect(sign * (s.after.listHeight - s.before.listHeight), `${label}: list height changed (${gn})`).toBeGreaterThan(15)
    const offscreenEdge = sign === 1 ? s.after.headBottom : s.before.headBottom
    expect(typeof offscreenEdge === 'number' && offscreenEdge < 0, `${label}: head row offscreen above (${gn})`).toBe(true)
    expect(s.writesAtRender.length, `${label}: single synchronous scrollTop write (${gn})`).toBe(1)
    expect(sign * s.writesAtRender[0], `${label}: write matches sign (${gn})`).toBeGreaterThan(15)
    expect(s.writesAfterRender, `${label}: zero second correction writes (${gn})`).toEqual([])
    for (const dsVal of d.ds.slice(1)) {
      expect(Math.abs(dsVal! - d.ds[0]!), `${label}: scroll steady across frames and settle (${gn})`).toBeLessThanOrEqual(1)
    }
    return d
  }

  const assertZeroWrites = (s: SampleResult, label: string, { checkDocEl = false, steady = false } = {}) => {
    const gn = guardNote(s)
    assertViewportAndRows(s, label, steady ? 1.5 : undefined)
    expect(s.writesAtRender, `${label}: zero body.scrollTop writes (${gn})`).toEqual([])
    expect(s.writesAfterRender, `${label}: zero later body writes (${gn})`).toEqual([])
    if (checkDocEl) expect(s.docElWrites, `${label}: zero scrollingElement.scrollTop manual writes (${gn})`).toEqual([])
    return deltas(s)
  }

  const syncStoredOrder = async (order: string[] | null) => {
    const out = await page.evaluate(
      ({ sel, ord }) => {
        const w = window as unknown as RowAnchorWin
        const targetOrder =
          ord ??
          Array.from({ length: 18 }, (_, i) => {
            const it = w._item(`#ra_t${String(i + 1).padStart(2, '0')}`, true)!
            return it.saved_id ?? it.id
          })
        for (const lbl of ['#ra_above', '#ra_below']) {
          const it = w._item(lbl, true)!
          if (it.text.includes('#todo')) it.write(it.text.replace('#todo', '#note'), '')
        }
        const pinnedId = document.querySelector(sel)?.closest('.super-container')?.id.slice(16) ?? ''
        const pinItem = w._item(pinnedId, true)!
        ;(pinItem._global_store._todoer ??= {})['#todo'] = targetOrder.join(',')
        pinItem.save_global_store({ invalidate_elem_cache: false })
        w._item('#todoer', true)!.eval('_rerender_todoer_widgets()')
        return targetOrder
      },
      { sel: MAIN_WIDGET_SEL, ord: order },
    )
    await expect(page.locator('.todoer-widget').first().locator('.list > .list-item-container')).toHaveCount(18, {
      timeout: 15_000,
    })
    await waitAllSaved(page)
    return out
  }

  try {
    await prepareAdminPersonal(page, '/')
    expect(await install(page, 'todoer'), '/_install todoer').toBeNull()
    await waitAllSaved(page)
    settling = true
    await page.reload()
    await waitForApp(page)
    settling = false
    await expect.poll(() => page.evaluate(() => window._server_confirmed), { timeout: 30_000 }).toBe(true)
    await expect.poll(() => page.evaluate(() => window.__hiddenAuthoritative), { timeout: 30_000 }).toBe(true)

    await page.evaluate(() => (window._item('#todoer') as unknown as { eval: (s: string) => void }).eval('create_pinned_item()'))
    await expect.poll(() => page.locator('.todoer-widget').count(), { timeout: 30_000 }).toBeGreaterThanOrEqual(1)
    await waitAllSaved(page)

    const notes: string[] = []
    for (let i = 12; i >= 1; i--) {
      const idx = String(i).padStart(2, '0')
      const lines = Array.from({ length: 6 }, (_, l) => `Line ${l + 1} of row anchor filler ${idx}.`).join('\n')
      notes.push(`#ra_fill_${idx}\n${lines}`)
    }
    notes.push('#ra_above\n#note offscreen head toggle item')
    notes.push('#ra_below\n#note tail toggle item below anchor')
    for (let i = 18; i >= 1; i--) {
      const idx = String(i).padStart(2, '0')
      notes.push(`#ra_t${idx}\n#todo standing task ${idx}`)
    }
    await page.evaluate(async texts => {
      for (const t of texts) {
        window._create(t)
        await new Promise(r => setTimeout(r, 5))
      }
    }, notes)
    await waitAllSaved(page)
    await revealAllItems(page, '#ra_fill_12')
    const baseOrder = await syncStoredOrder(null)

    // ---- Phase 1: OLD Body layout (page layout off) ----
    const bodyLayout = await page.evaluate(() => [
      window._scroller_mode,
      document.documentElement.dataset.scroller ?? null,
    ])
    expect(bodyLayout, 'Phase 1 runs in OLD Body layout').toEqual(['body', null])

    const posBody = await positionPartialList('body', 6, 10)

    // 1a. Insert offscreen above clipped anchor (+ sign)
    const bodyIns = await runRebuildSample(posBody.anchorId, posBody.nextId, 'insert_above', 'body', 'body insert_above')
    console.log(`[row_anchor][${browserName}][body][insert_above] ${JSON.stringify(deltas(bodyIns))}`)
    assertSignedHold(bodyIns, 'body insert_above', 1)

    // 1b. Remove offscreen above clipped anchor (- sign)
    await waitRowAnchorReady('body')
    const bodyRem = await runRebuildSample(posBody.anchorId, posBody.nextId, 'remove_above', 'body', 'body remove_above')
    console.log(`[row_anchor][${browserName}][body][remove_above] ${JSON.stringify(deltas(bodyRem))}`)
    assertSignedHold(bodyRem, 'body remove_above', -1)

    // 1c. Below-anchor control: tail growth produces zero manual writes and steady rows
    await waitRowAnchorReady('body')
    const bodyBelow = await runRebuildSample(posBody.anchorId, posBody.nextId, 'insert_below', 'body', 'body insert_below')
    console.log(`[row_anchor][${browserName}][body][insert_below] ${JSON.stringify(deltas(bodyBelow))}`)
    assertZeroWrites(bodyBelow, 'body insert_below', { steady: true })
    expect(bodyBelow.after.rowCount, 'body insert_below: row count +1').toBe(bodyBelow.before.rowCount + 1)
    expect(bodyBelow.after.anchorIdx, 'body insert_below: anchor index unchanged').toBe(bodyBelow.before.anchorIdx)
    expect(bodyBelow.after.listHeight - bodyBelow.before.listHeight, 'body insert_below: list grew').toBeGreaterThan(15)
    await syncStoredOrder(baseOrder)
    await positionPartialList('body', 6, 10)

    // 1d. Cross-anchor control: survivor crossing from below anchor to head produces zero writes
    const bodyCross = await runRebuildSample(posBody.anchorId, posBody.nextId, 'cross_anchor', 'body', 'body cross_anchor')
    const bodyCrossD = assertZeroWrites(bodyCross, 'body cross_anchor')
    console.log(`[row_anchor][${browserName}][body][cross_anchor] ${JSON.stringify(bodyCrossD)}`)
    expect(bodyCross.after.rowCount, 'body cross_anchor: row count unchanged').toBe(bodyCross.before.rowCount)
    expect(bodyCross.after.anchorIdx, 'body cross_anchor: anchor shifted down by 1 slot').toBe(bodyCross.before.anchorIdx + 1)
    expect(bodyCrossD.dAnchor[0], 'body cross_anchor: ordinary reorder moved anchor naturally').toBeGreaterThan(15)
    await syncStoredOrder(baseOrder)
    await positionPartialList('body', 6, 10)

    // 1e. Focused field guard: focused MindBox textarea yields (zero manual writes)
    await page.evaluate(() => { document.getElementById('textarea-mindbox')?.focus({ preventScroll: true }) })
    expect(await page.evaluate(() => document.activeElement?.tagName), 'focused textarea').toBe('TEXTAREA')
    const bodyField = await runRebuildSample(posBody.anchorId, posBody.nextId, 'insert_above', 'body', 'body focused_field')
    console.log(`[row_anchor][${browserName}][body][focused_field] ${JSON.stringify(assertZeroWrites(bodyField, 'body focused_field'))}`)
    expect(bodyField.after.rowCount, 'body focused_field: rebuild ran').toBe(bodyField.before.rowCount + 1)
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur())
    await syncStoredOrder(baseOrder)
    await positionPartialList('body', 6, 10)

    // 1f. Active touch guard: finger down below the list yields (zero manual writes)
    const touchY = await page.evaluate(sel => {
      const lb = document.querySelector<HTMLElement>(`${sel} > .list`)?.getBoundingClientRect().bottom ?? 350
      return Math.min(window.innerHeight - 40, Math.max(400, Math.round(lb + 40)))
    }, MAIN_WIDGET_SEL)
    if (cdp) {
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: 215, y: touchY, id: 1 }] })
    } else {
      await page.evaluate(y => {
        const ts = new Event('touchstart', { bubbles: true, cancelable: true })
        Object.defineProperty(ts, 'touches', { value: [{ identifier: 1, clientX: 215, clientY: y }] })
        window.dispatchEvent(ts)
      }, touchY)
    }
    expect(
      await page.evaluate(() => (window as unknown as RowAnchorWin)._body_row_anchor_ready?.()),
      'body active_touch: route check reports not ready under finger',
    ).toBe(false)
    const bodyTouch = await runRebuildSample(posBody.anchorId, posBody.nextId, 'insert_above', null, 'body active_touch')
    console.log(`[row_anchor][${browserName}][body][active_touch] ${JSON.stringify(assertZeroWrites(bodyTouch, 'body active_touch'))}`)
    expect(bodyTouch.after.rowCount, 'body active_touch: rebuild ran').toBe(bodyTouch.before.rowCount + 1)
    if (cdp) {
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
    } else {
      await page.evaluate(() => {
        const te = new Event('touchend', { bubbles: true, cancelable: true })
        Object.defineProperty(te, 'touches', { value: [] })
        window.dispatchEvent(te)
      })
    }
    await syncStoredOrder(baseOrder)
    await positionPartialList('body', 6, 10)

    // 1g. Real Back restoration: 19-row target-widget rebuild during live history.back() yields and Back restores saved scroll
    const entry0 = await page.evaluate(() => ({
      idx: (window as unknown as RowAnchorWin)._history_index,
      scroll: document.body.scrollTop,
    }))
    await page.keyboard.press('Control+Alt+ArrowUp')
    await expect
      .poll(() => page.evaluate(() => (window as unknown as RowAnchorWin)._history_index), { timeout: 10_000 })
      .toBe(entry0.idx + 1)
    await waitRowAnchorReady('body')
    await page.evaluate(y => window._scroll_to?.(y), entry0.scroll + 52)
    await waitRowAnchorReady('body')

    await installScrollSpy()
    const backRes = await (async () => {
      try {
        return await page.evaluate(
          sel =>
            new Promise<{
              renders: { popPending: boolean; ready: boolean; rowCount: number; writes: number[] }[]
              finalIdx: number
              finalScroll: number
              rowCount: number
            }>((resolve, reject) => {
              const w = window as unknown as RowAnchorWin
              const spy = w.__raSpy!
              const mainWidget = document.querySelector<HTMLElement>(sel)
              const renders: { popPending: boolean; ready: boolean; rowCount: number; writes: number[] }[] = []
              const onPop = () => {
                window.removeEventListener('popstate', onPop)
                const pinnedId = mainWidget?.closest('.super-container')?.id.slice(16) ?? ''
                const pinItem = w._item(pinnedId, true)!
                const above = w._item('#ra_above', true)!
                const gs = (pinItem._global_store._todoer ??= {})
                gs['#todo'] = String(gs['#todo'] ?? '')
                  .split(',')
                  .filter(id => id && id !== above.saved_id && id !== above.id)
                  .join(',')
                above.write(above.text.replace('#note', '#todo'), '')
                w._item('#todoer', true)!.eval('_rerender_todoer_widgets()')
                const waitDone = () => {
                  if (w._popstate_scroll_pending) return void requestAnimationFrame(waitDone)
                  requestAnimationFrame(() => {
                    requestAnimationFrame(() => {
                      clearTimeout(timer)
                      const curList = mainWidget?.querySelector(':scope > .list')
                      const rowCount = curList ? curList.children.length : 0
                      const finalIdx = w._history_index
                      const finalScroll = document.body.scrollTop
                      spy.cleanup()
                      resolve({ renders, finalIdx, finalScroll, rowCount })
                    })
                  })
                }
                requestAnimationFrame(waitDone)
              }
              const timer = setTimeout(() => {
                window.removeEventListener('popstate', onPop)
                spy.cleanup()
                reject(new Error('timed out waiting for real Back restoration'))
              }, 15_000)
              w._todoer_after_render = (wg?: Element) => {
                if (!mainWidget || wg !== mainWidget) return
                const curList = mainWidget.querySelector(':scope > .list')
                renders.push({
                  popPending: !!w._popstate_scroll_pending,
                  ready: w._body_row_anchor_ready?.() === true,
                  rowCount: curList ? curList.children.length : 0,
                  writes: [...spy.writesAtRender, ...spy.writesAfterRender],
                })
              }
              window.addEventListener('popstate', onPop)
              history.back()
            }),
          MAIN_WIDGET_SEL,
        )
      } finally {
        await cleanupScrollSpy()
      }
    })()
    console.log(`[row_anchor][${browserName}][body][real_back] ${JSON.stringify({ entry0, backRes })}`)
    expect(
      backRes.renders.some(r => r.popPending && !r.ready && r.rowCount === 19 && r.writes.length === 0),
      'body real_back: 19-row target-widget rebuild ran during pending Back with readiness false and zero writes',
    ).toBe(true)
    for (const r of backRes.renders) expect(r.writes, 'body real_back: zero manual body.scrollTop writes').toEqual([])
    expect(backRes.rowCount, 'body real_back: offscreen insert landed').toBe(19)
    expect(backRes.finalIdx, 'body real_back: restored entry 0 index').toBe(entry0.idx)
    expect(Math.abs(backRes.finalScroll - entry0.scroll), 'body real_back: restored entry 0 scroll').toBeLessThanOrEqual(2)
    await syncStoredOrder(baseOrder)

    // ---- Phase 2: Page layout control (no manual write; do not require future engines to jump) ----
    settling = true
    const chooser = await launchScroller(page)
    await chooser.locator('[data-scroller-choice="page"]').click()
    await waitForApp(page)
    settling = false
    await expect(chooser).toHaveCount(0)
    await expect.poll(() => page.evaluate(() => window._server_confirmed), { timeout: 30_000 }).toBe(true)
    await revealAllItems(page, '#ra_fill_12')
    await expect(page.locator('.todoer-widget').first().locator('.list > .list-item-container')).toHaveCount(18, {
      timeout: 30_000,
    })

    const pageLayout = await page.evaluate(() => [
      window._scroller_mode,
      document.documentElement.dataset.scroller ?? null,
      (window as unknown as RowAnchorWin)._body_row_anchor_ready?.() ?? null,
    ])
    expect(pageLayout, 'Phase 2 runs in Page layout with Body row-anchor readiness off').toEqual(['page', 'page', false])

    const posPage = await positionPartialList('page', 6, 10)
    const pageIns = await runRebuildSample(posPage.anchorId, posPage.nextId, 'insert_above', 'page', 'page insert_above')
    console.log(`[row_anchor][${browserName}][page][insert_above] ${JSON.stringify(assertZeroWrites(pageIns, 'page insert_above', { checkDocEl: true }))}`)
    expect(pageIns.after.rowCount, 'page insert_above: row count +1').toBe(pageIns.before.rowCount + 1)
    expect(pageIns.after.anchorIdx, 'page insert_above: anchor index +1').toBe(pageIns.before.anchorIdx + 1)

    await waitRowAnchorReady('page')
    const pageRem = await runRebuildSample(posPage.anchorId, posPage.nextId, 'remove_above', 'page', 'page remove_above')
    console.log(`[row_anchor][${browserName}][page][remove_above] ${JSON.stringify(assertZeroWrites(pageRem, 'page remove_above', { checkDocEl: true }))}`)
    expect(pageRem.after.rowCount, 'page remove_above: row count -1').toBe(pageRem.before.rowCount - 1)
    expect(pageRem.after.anchorIdx, 'page remove_above: anchor index -1').toBe(pageRem.before.anchorIdx - 1)

    expect(pageErrors, 'no unexpected pageerrors').toEqual([])
  } finally {
    await ctx.close()
    await cleanupAccount(adminSnapshot)
  }
})
