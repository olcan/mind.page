// Multi-tab terminal listener errors (items + instances): recovery prompt, persistent sign,
// pre-initialization handling, _primary latch across focus changes, and unchanged shutdown/permission paths.
// Runs in both Chromium and WebKit (E2E_WEBKIT=1).
import { expect, test, type Browser, type BrowserContext, type Page } from '@playwright/test'
import { customToken, firestore, loadUser, secretFor, waitForApp, waitWritesSettled, type TestUser } from './helpers.js'

const USER: TestUser = { uid: 'fb_listener_e2e', displayName: 'FB Listener Test', email: 'fb_listener@e2e.test' }
const PREINIT_USER: TestUser = {
  uid: 'fb_listener_preinit_e2e',
  displayName: 'FB Preinit Test',
  email: 'fb_listener_preinit@e2e.test',
}
const BLOCKED_USER: TestUser = {
  uid: 'fb_listener_blocked_e2e',
  displayName: 'FB Blocked Test',
  email: 'fb_listener_blocked@e2e.test',
}
const SECRET = secretFor(USER, 'fb listener test phrase')
const PREINIT_SECRET = secretFor(PREINIT_USER, 'fb listener preinit phrase')
const BLOCKED_SECRET = secretFor(BLOCKED_USER, 'fb listener blocked phrase')
const PHONE_VIEWPORT = { width: 469, height: 844 }
const SIGN_TEXT = 'Sync stopped. Copy unsaved edits.'
const SECRET_ERR_SENTINEL = 'SECRET_LISTENER_ERROR_DETAIL_DO_NOT_STORE'

async function cleanAccount(uid: string) {
  const db = firestore()
  for (const col of ['items', 'history', 'instances'] as const) {
    const docs = (await db.collection(col).where('user', '==', uid).get()).docs
    for (let i = 0; i < docs.length; i += 400) {
      const batch = db.batch()
      for (const doc of docs.slice(i, i + 400)) batch.delete(doc.ref)
      await batch.commit()
    }
  }
  await db.collection('users').doc(uid).delete().catch(() => {})
  await db.collection('blocked_users').doc(uid).delete().catch(() => {})
}

function trackDialogs(page: Page): string[] {
  const seen: string[] = []
  page.on('dialog', dialog => {
    seen.push(dialog.type())
    void dialog.accept()
  })
  return seen
}

type SharedTargetInfo = {
  persistenceKey: string
  clientKey: string
  itemsTargetId: number | null
  instancesTargetId: number | null
}

async function readPersistenceKey(page: Page): Promise<string> {
  let key = ''
  await expect
    .poll(
      async () => {
        key = await page.evaluate(() => {
          for (let i = 0; i < localStorage.length; i++) {
            const k = localStorage.key(i)
            if (k?.startsWith('firestore_online_state_')) return k.slice('firestore_online_state_'.length)
          }
          return ''
        })
        return key
      },
      { message: 'Firestore persistenceKey present in localStorage', timeout: 15_000 }
    )
    .not.toBe('')
  return key
}

async function readClientKeys(page: Page, persistenceKey: string): Promise<string[]> {
  return page.evaluate(pk => {
    const prefix = `firestore_clients_${pk}_`
    const out: string[] = []
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i)
      if (k?.startsWith(prefix)) out.push(k)
    }
    return out.sort()
  }, persistenceKey)
}

async function readClientTargets(
  page: Page,
  persistenceKey: string,
  excludeClientKeys: string[],
  requireBoth: { items?: boolean; instances?: boolean } = { items: true, instances: true }
): Promise<SharedTargetInfo> {
  let result: SharedTargetInfo = { persistenceKey, clientKey: '', itemsTargetId: null, instancesTargetId: null }
  await expect
    .poll(
      async () => {
        result = await page.evaluate(
          async ([pk, excluded]) => {
            const prefix = `firestore_clients_${pk}_`
            const ex = new Set(excluded)
            let clientKey = ''
            let activeIds: number[] = []
            for (let i = 0; i < localStorage.length; i++) {
              const k = localStorage.key(i)
              if (!k?.startsWith(prefix) || ex.has(k)) continue
              const raw = localStorage.getItem(k)
              if (!raw) continue
              try {
                const parsed = JSON.parse(raw) as { activeTargetIds?: number[] }
                if (Array.isArray(parsed.activeTargetIds) && parsed.activeTargetIds.length > 0) {
                  clientKey = k
                  activeIds = parsed.activeTargetIds
                  break
                }
              } catch {}
            }
            if (!clientKey) return { persistenceKey: pk, clientKey: '', itemsTargetId: null, instancesTargetId: null }
            const records = await new Promise<Array<{ targetId: number; canonicalId?: string }>>((resolve, reject) => {
              const req = indexedDB.open(`${pk}main`)
              req.onerror = () => reject(req.error)
              req.onsuccess = () => {
                const db = req.result
                const tx = db.transaction('targets', 'readonly')
                const getAll = tx.objectStore('targets').getAll()
                getAll.onerror = () => {
                  db.close()
                  reject(getAll.error)
                }
                getAll.onsuccess = () => {
                  db.close()
                  resolve((getAll.result as Array<{ targetId: number; canonicalId?: string }>) ?? [])
                }
              }
            })
            const byId = new Map<number, string>()
            for (const r of records) if (typeof r.targetId === 'number') byId.set(r.targetId, String(r.canonicalId ?? ''))
            let itemsTargetId: number | null = null
            let instancesTargetId: number | null = null
            for (const id of activeIds) {
              const cid = byId.get(id) ?? ''
              if (cid.startsWith('items|')) itemsTargetId = id
              else if (cid.startsWith('instances|')) instancesTargetId = id
            }
            return { persistenceKey: pk, clientKey, itemsTargetId, instancesTargetId }
          },
          [persistenceKey, excludeClientKeys] as const
        )
        const okItems = !requireBoth.items || result.itemsTargetId !== null
        const okInstances = !requireBoth.instances || result.instancesTargetId !== null
        return !!result.clientKey && okItems && okInstances
      },
      { message: 'secondary client targets registered in shared WebStorage and IndexedDB', timeout: 20_000 }
    )
    .toBe(true)
  return result
}

// Writes the Firestore SDK's own shared WebStorage QueryTargetMetadata "rejected" record from the
// primary page so the secondary page receives a real cross-tab storage event and terminates that
// single listener via WebStorageSharedClientState -> syncEngineApplyTargetState.
async function rejectTargetFromPeer(
  peer: Page,
  persistenceKey: string,
  targetId: number,
  code = 'internal',
  message = SECRET_ERR_SENTINEL
) {
  await peer.evaluate(
    ([pk, tid, c, m]) => {
      localStorage.setItem(
        `firestore_targets_${pk}_${tid}`,
        JSON.stringify({
          state: 'rejected',
          updateTimeMs: Date.now(),
          error: { code: c, message: m },
        })
      )
    },
    [persistenceKey, targetId, code, message] as const
  )
}

async function openAccountPair(
  browser: Browser,
  { phone = true }: { phone?: boolean } = {}
): Promise<{
  context: BrowserContext
  page1: Page
  page2: Page
  persistenceKey: string
  targets2: SharedTargetInfo
}> {
  const context = await browser.newContext(
    phone ? { viewport: PHONE_VIEWPORT, hasTouch: true, isMobile: true } : { viewport: { width: 1024, height: 768 } }
  )
  const page1 = await context.newPage()
  let listen1 = 0
  await page1.route(/Firestore\/Listen\/channel/, route => {
    listen1++
    return route.continue().catch(() => {})
  })
  await page1.addInitScript(sec => {
    if (window === window.top && location.protocol.startsWith('http')) {
      localStorage.setItem('mindpage_secret', sec)
      localStorage.setItem('mindpage_kdf', 'off')
    }
  }, SECRET)
  await loadUser(page1, USER)
  await waitForApp(page1)

  await page1.evaluate(() => {
    if (!window._item('#listener_note', true)) void window._create('#listener_note\ninitial body')
  })
  await waitWritesSettled(page1, '#listener_note')

  const persistenceKey = await readPersistenceKey(page1)
  const page1Clients = await readClientKeys(page1, persistenceKey)
  expect(page1Clients.length, 'page1 registered its client key').toBeGreaterThanOrEqual(1)

  const page2 = await context.newPage()
  let listen2 = 0
  await page2.route(/Firestore\/Listen\/channel/, route => {
    listen2++
    return route.continue().catch(() => {})
  })
  await page2.goto('/')
  await waitForApp(page2)
  await expect
    .poll(() => page2.evaluate(() => window._server_current === true && !!window._item('#listener_note', true)), {
      timeout: 30_000,
    })
    .toBe(true)

  expect(listen1, 'page1 holds primary Firestore lease (Watch Listen opened)').toBeGreaterThan(0)
  expect(listen2, 'page2 is secondary Firestore client (0 Listen streams)').toBe(0)

  const targets2 = await readClientTargets(page1, persistenceKey, page1Clients)
  expect(targets2.itemsTargetId).not.toBeNull()
  expect(targets2.instancesTargetId).not.toBeNull()
  expect(targets2.itemsTargetId).not.toBe(targets2.instancesTargetId)

  await page1.evaluate(() => sessionStorage.removeItem('mindpage_fault_notes'))
  await page2.evaluate(() => sessionStorage.removeItem('mindpage_fault_notes'))

  return { context, page1, page2, persistenceKey, targets2 }
}

test.beforeAll(async () => {
  await cleanAccount(USER.uid)
  await cleanAccount(PREINIT_USER.uid)
  await cleanAccount(BLOCKED_USER.uid)
})

test.afterAll(async () => {
  await cleanAccount(USER.uid)
  await cleanAccount(PREINIT_USER.uid)
  await cleanAccount(BLOCKED_USER.uid)
})

test('items listener terminal error at 469 px: stops ingress, prompts once with persistent sign, Later keeps sign without auto-reload, reload logs dlg:listener', async ({
  browser,
}) => {
  const { context, page1, page2, persistenceKey, targets2 } = await openAccountPair(browser, { phone: true })
  try {
    // Reveal #listener_note on page2 (fresh loads collapse items under `.toggle.show`)
    const showToggle = page2.locator('.toggle.show')
    if (await showToggle.isVisible()) await showToggle.click()
    const before = await page2.evaluate(() => window._init_time)
    const localId = await page2.evaluate(() => window._item('#listener_note', true)!.id)
    await expect(page2.locator(`#item-${localId} p`).first()).toBeVisible({ timeout: 10_000 })
    let page2Loads = 0
    page2.on('load', () => page2Loads++)

    // Reject page2's items target via the Firestore SDK's shared target state from page1
    await rejectTargetFromPeer(page1, persistenceKey, targets2.itemsTargetId!)

    // 1. Sign is visible at 469 px width and fits inside the viewport
    const signText = page2.locator('.pagehide-note span')
    await expect(signText, 'listener-error sign text is visible at 469 px width').toBeVisible({ timeout: 15_000 })
    await expect(signText).toHaveText(SIGN_TEXT)
    const signBox = (await page2.locator('.pagehide-note').boundingBox())!
    const textBox = (await signText.boundingBox())!
    const btnBox = (await page2.locator('.pagehide-note button').boundingBox())!
    expect(signBox.x, 'sign fits left edge at 469 px').toBeGreaterThanOrEqual(0)
    expect(signBox.x + signBox.width, 'sign fits right edge at 469 px').toBeLessThanOrEqual(PHONE_VIEWPORT.width + 0.5)
    expect(textBox.x, 'sign text inside sign left edge').toBeGreaterThanOrEqual(signBox.x - 0.5)
    expect(btnBox.x + btnBox.width, 'sign button inside sign right edge').toBeLessThanOrEqual(
      signBox.x + signBox.width + 0.5
    )
    expect(signBox.height, 'sign stays compact (no word-per-line squishing) at 469 px').toBeLessThanOrEqual(64)

    // 2. Ingress stopped permanently and _server_current cleared
    expect(await page2.evaluate(() => window._server_current), '_server_current cleared on items listener error').toBe(
      false
    )

    // 3. Recovery modal opens once with Later + deliberate Reload, and accurate non-queue wording
    const modal = page2.locator('.background.visible .modal')
    await expect(modal, 'recovery modal opens on items listener error').toBeVisible({ timeout: 10_000 })
    const modalText = (await modal.innerText()).trim()
    expect(modalText).toContain('Live sync stopped in this window after a listener error')
    expect(modalText).toContain('Copy any unsaved edits, then reload.')
    expect(modalText).not.toContain('Saving has stopped')
    expect(modalText).not.toContain('edits can no longer be saved')
    expect(modalText.toLowerCase()).not.toContain('whole queue')
    const laterBtn = modal.locator('.button.cancel', { hasText: /^Later$/ })
    const reloadBtn = modal.locator('.button.extra', { hasText: /^Reload$/ })
    await expect(laterBtn).toBeVisible()
    await expect(reloadBtn).toBeVisible()
    await expect(modal.locator('.button.confirm')).toHaveCount(0)

    // Pressing Enter does not trigger Reload (canConfirm is false; Reload is deliberate)
    await page2.keyboard.press('Enter')
    await page2.waitForTimeout(300)
    expect(page2Loads, 'Enter does not auto-reload').toBe(0)
    await expect(modal, 'modal stays open after Enter').toBeVisible()

    // 4. Later closes modal, keeps persistent sign visible, and nothing reloads by itself
    await laterBtn.click()
    await expect(page2.locator('.background.visible'), 'modal closes on Later').toBeHidden()
    await expect(signText, 'Later keeps persistent sign visible').toBeVisible()
    await expect(page2.locator('.pagehide-note button', { hasText: /^Review & reload$/ })).toBeVisible()

    if (process.env.LISTENER_SHOT_PATH) {
      await page2.screenshot({ path: process.env.LISTENER_SHOT_PATH })
    }

    // Remote change written by page1 must NOT arrive on page2 after items ingress stopped
    await page1.evaluate(() => {
      ;(window._item('#listener_note') as any).write('#listener_note\nremote after items listener stopped', '')
    })
    await waitWritesSettled(page1, '#listener_note')
    await page2.waitForTimeout(1_500)
    expect(page2Loads, 'nothing reloads by itself after Later').toBe(0)
    expect(await page2.evaluate(() => window._init_time), 'init_time unchanged (no auto-reload)').toBe(before)
    expect(
      await page2.evaluate(() => window._item('#listener_note', true)?.text ?? ''),
      'remote change does not apply after items listener error stopped ingress'
    ).not.toContain('remote after items listener stopped')
    expect(await page2.evaluate(() => window._server_current)).toBe(false)

    // 5. Losing the second listener (instances) after recoveryPrompt is already set opens NO second prompt
    //    and leaves dlg:listener count at 1, while still latching _primary to false
    await rejectTargetFromPeer(page1, persistenceKey, targets2.instancesTargetId!)
    await expect
      .poll(() => page2.evaluate(() => window._primary), { timeout: 10_000 })
      .toBe(false)
    await page2.waitForTimeout(400)
    await expect(page2.locator('.background.visible'), 'no second modal queued when instances also fails').toBeHidden()

    // Check raw sessionStorage record: bare dlg:listener x1 only, no error message/name/stack
    const rawFaultNotes = await page2.evaluate(() => sessionStorage.getItem('mindpage_fault_notes') ?? '')
    expect(rawFaultNotes).toContain('"dlg:listener":{"count":1,')
    expect(rawFaultNotes).not.toContain(SECRET_ERR_SENTINEL)
    expect(rawFaultNotes).not.toContain('internal')

    // 6. Post-error edit is listed as unsaved when reopening via the sign; deliberate Reload logs dlg:listener x1
    const paragraph = page2.locator(`#item-${localId} p`).first()
    const pBox = (await paragraph.boundingBox())!
    await paragraph.click({ position: { x: pBox.width / 2, y: pBox.height / 2 } })
    const textarea = page2.locator(`#textarea-${localId}`)
    await expect(textarea, 'item editor opens after Later').toBeVisible({ timeout: 10_000 })
    await textarea.pressSequentially(' unsaved local edit')
    await expect(textarea).toHaveValue(/unsaved local edit/)

    await page2.locator('.pagehide-note button', { hasText: /^Review & reload$/ }).click()
    await expect(modal, 'sign button reopens recovery prompt').toBeVisible({ timeout: 5_000 })
    await expect(modal.locator('.unsaved-items'), 'unsaved local edit listed before reload').toContainText(
      '#listener_note'
    )

    const priorWarns: string[] = []
    page2.on('console', msg => {
      if (msg.type() === 'warning' && msg.text().includes('prior faults:')) priorWarns.push(msg.text())
    })
    const seenDialogs = trackDialogs(page2)
    const loadEv = page2.waitForEvent('load')
    await reloadBtn.click().catch(() => {})
    await loadEv
    await waitForApp(page2)

    expect(seenDialogs, 'no browser beforeunload prompt on deliberate Reload').toEqual([])
    expect(await page2.evaluate(() => window._init_time)).toBeGreaterThan(before)
    expect(priorWarns.length, 'reloaded page emits one prior-faults warning').toBe(1)
    expect(priorWarns[0]).toContain('dlg:listener x1')
    expect(priorWarns[0]).not.toContain(SECRET_ERR_SENTINEL)
    expect(priorWarns[0]!.length).toBeLessThanOrEqual(200)
    expect(await page2.evaluate(() => sessionStorage.getItem('mindpage_fault_notes'))).toBeNull()
  } finally {
    await context.close()
  }
})

test('items listener terminal error before initialization (before first snapshot and during initialize): sign and prompt work above loading overlay without listing raw items', async ({
  browser,
}) => {
  const context = await browser.newContext({ viewport: PHONE_VIEWPORT, hasTouch: true, isMobile: true })
  try {
    // Part A: Before first snapshot completes (window._init_time === undefined) on a normal `/` load.
    // page1 signs in on a fixed shared query so it holds the Firestore primary SDK lease without ever
    // caching the full `items` query; pausing page1's Listen channel leaves page2's full `items`
    // listener waiting in snapshotDecision -> wait_for_server until page1 rejects its target.
    const page1 = await context.newPage()
    await page1.addInitScript(sec => {
      if (window === window.top && location.protocol.startsWith('http')) {
        localStorage.setItem('mindpage_secret', sec)
        localStorage.setItem('mindpage_kdf', 'off')
      }
    }, PREINIT_SECRET)
    const preToken = await customToken(PREINIT_USER)
    await page1.goto('/?shared=preinit_holder')
    await page1.waitForFunction(() => !!window.firebase?.auth?.signInWithCustomToken, null, { timeout: 30_000 })
    await page1.evaluate(t => {
      sessionStorage.setItem('mindpage_signin_pending', '1')
      document.cookie = '__session=signin_pending;max-age=600'
      ;(window as unknown as Record<string, unknown>).__preinit_submitted = true
      void window.firebase.auth.signInWithCustomToken(window.firebase.auth.getAuth(window.firebase), t)
    }, preToken)
    // Wait for page1's post-signin reload as PREINIT_USER before reading its lease/targets
    await expect
      .poll(
        () =>
          page1
            .evaluate(
              uid => window._user?.uid === uid && !(window as unknown as Record<string, unknown>).__preinit_submitted,
              PREINIT_USER.uid
            )
            .catch(() => false),
        { message: 'page1 reloaded as PREINIT_USER', timeout: 30_000 }
      )
      .toBe(true)

    const persistenceKey = await readPersistenceKey(page1)
    const page1Targets = await readClientTargets(page1, persistenceKey, [], { items: true, instances: true })
    const page1Clients = await readClientKeys(page1, persistenceKey)
    expect(page1Targets.itemsTargetId).not.toBeNull()

    // Remove mindpage_secret from localStorage (page1 keeps it in memory) so page2 takes
    // snapshotDecision -> wait_for_server on any cached first snapshot (even if a hidden doc exists)
    await page1.evaluate(() => localStorage.removeItem('mindpage_secret'))
    const pauseListen = (route: import('@playwright/test').Route) => route.abort()
    await page1.route(/Firestore\/Listen\/channel/, pauseListen)

    const page2 = await context.newPage()
    let page2Loads = 0
    page2.on('load', () => page2Loads++)
    await page2.goto('/')

    const targets2 = await readClientTargets(page1, persistenceKey, page1Clients, { items: true, instances: false })
    expect(targets2.itemsTargetId).not.toBeNull()
    expect(targets2.itemsTargetId).not.toBe(page1Targets.itemsTargetId)
    await expect(page2.locator('.loading.visible'), 'loading overlay visible before initialization').toBeVisible()
    expect(
      await page2.evaluate(() => window._init_time),
      'page2 has not started initialization yet (waiting for server first snapshot)'
    ).toBeUndefined()

    await rejectTargetFromPeer(page1, persistenceKey, targets2.itemsTargetId!)

    const signText = page2.locator('.pagehide-note span')
    const modal = page2.locator('.background.visible .modal')
    await expect(signText, 'sign visible before initialization').toBeVisible({ timeout: 15_000 })
    await expect(signText).toHaveText(SIGN_TEXT)
    await expect(modal, 'prompt opens above loading overlay before initialization').toBeVisible({ timeout: 10_000 })
    await expect(modal).toContainText('Live sync stopped in this window after a listener error')
    await expect(modal.locator('.unsaved-items')).toHaveCount(0)

    await modal.locator('.button.cancel', { hasText: /^Later$/ }).click()
    await expect(page2.locator('.background.visible')).toBeHidden()
    await expect(page2.locator('.loading.visible'), 'loading overlay still up after Later pre-init').toBeVisible()
    await expect(signText, 'sign stays visible above loading overlay after Later').toBeVisible()
    const signBox = (await page2.locator('.pagehide-note').boundingBox())!
    expect(signBox.x).toBeGreaterThanOrEqual(0)
    expect(signBox.x + signBox.width).toBeLessThanOrEqual(PHONE_VIEWPORT.width + 0.5)
    expect(signBox.height).toBeLessThanOrEqual(64)

    await page2.waitForTimeout(1_200)
    expect(page2Loads, 'no auto-reload before initialization').toBe(1) // initial goto only

    // Restore Listen and mindpage_secret so deliberate Reload initializes cleanly and logs dlg:listener x1
    await page1.unroute(/Firestore\/Listen\/channel/, pauseListen)
    await page1.evaluate(sec => localStorage.setItem('mindpage_secret', sec), PREINIT_SECRET)
    const priorWarns: string[] = []
    page2.on('console', msg => {
      if (msg.type() === 'warning' && msg.text().includes('prior faults:')) priorWarns.push(msg.text())
    })
    await page2.locator('.pagehide-note button', { hasText: /^Review & reload$/ }).click()
    await expect(modal).toBeVisible({ timeout: 5_000 })
    const reloadEv = page2.waitForEvent('load')
    await modal.locator('.button.extra', { hasText: /^Reload$/ }).click().catch(() => {})
    await reloadEv
    await waitForApp(page2)
    expect(priorWarns.length).toBe(1)
    expect(priorWarns[0]).toContain('dlg:listener x1')

    // Ensure at least one encrypted item is saved for Part B
    await page2.evaluate(() => {
      if (!window._item('#preinit_note', true)) void window._create('#preinit_note\nencrypted body')
    })
    await waitWritesSettled(page2, '#preinit_note')
    await page2.close()

    // Part B: During initialize() while raw/encrypted items are in window.__items (processed === false)
    const clientsBeforeB = await readClientKeys(page1, persistenceKey)
    const page3 = await context.newPage()
    await page3.addInitScript(() => {
      ;(window as unknown as Record<string, unknown>)._initialize_stall_ms = 30_000
    })
    await page3.goto('/')
    await expect
      .poll(() => page3.evaluate(() => (window.__items?.length ?? 0) > 0 && window._init_time != null), {
        timeout: 20_000,
      })
      .toBe(true)
    await expect(page3.locator('.loading.visible'), 'loading overlay visible while initialize() stalled').toBeVisible()

    const targets3 = await readClientTargets(page1, persistenceKey, clientsBeforeB, { items: true, instances: false })
    await rejectTargetFromPeer(page1, persistenceKey, targets3.itemsTargetId!)

    const modal3 = page3.locator('.background.visible .modal')
    await expect(page3.locator('.pagehide-note span')).toHaveText(SIGN_TEXT, { timeout: 15_000 })
    await expect(modal3).toBeVisible({ timeout: 10_000 })
    await expect(modal3).toContainText('Live sync stopped in this window after a listener error')
    await expect(
      modal3.locator('.unsaved-items'),
      'raw uninitialized items during initialize() are not listed as unsaved'
    ).toHaveCount(0)
    await modal3.locator('.button.cancel', { hasText: /^Later$/ }).click()
    await expect(page3.locator('.background.visible')).toBeHidden()
    await expect(page3.locator('.pagehide-note span')).toBeVisible()
    await page3.close()
  } finally {
    await context.close()
  }
})

test('instances listener terminal error: prompts once with sign, keeps app _primary false across focus changes while items listener stays live', async ({
  browser,
}) => {
  // Desktop context (no touch -> ios === false) exercises BOTH onFocus() and focus() paths
  const { context, page1, page2, persistenceKey, targets2 } = await openAccountPair(browser, { phone: false })
  try {
    // Make page2 app-_primary while remaining SDK-secondary (distinct from the SDK lease)
    await page2.bringToFront()
    await page2.locator('.header').click()
    await page2.evaluate(() => {
      window.dispatchEvent(new Event('focus'))
      window.dispatchEvent(new Event('mousedown'))
    })
    await expect
      .poll(() => page2.evaluate(() => window._primary), {
        message: 'page2 becomes app _primary before instances listener fails',
        timeout: 15_000,
      })
      .toBe(true)

    const before = await page2.evaluate(() => window._init_time)
    let page2Loads = 0
    page2.on('load', () => page2Loads++)

    // Reject ONLY page2's instances target
    await rejectTargetFromPeer(page1, persistenceKey, targets2.instancesTargetId!)

    // 1. Prompt + persistent sign appear once, and _primary becomes false immediately
    const signText = page2.locator('.pagehide-note span')
    const modal = page2.locator('.background.visible .modal')
    await expect(signText, 'sign appears on instances listener loss').toBeVisible({ timeout: 15_000 })
    await expect(signText).toHaveText(SIGN_TEXT)
    await expect(modal, 'prompt opens on instances listener loss').toBeVisible({ timeout: 10_000 })
    expect(await page2.evaluate(() => window._primary), '_primary cleared immediately on instances listener error').toBe(
      false
    )

    await modal.locator('.button.cancel', { hasText: /^Later$/ }).click()
    await expect(page2.locator('.background.visible')).toBeHidden()
    await expect(signText, 'sign stays visible after Later').toBeVisible()

    // 2. Focus changes (blur/focus, bringToFront across tabs, clicks/mousedown/keydown) MUST keep _primary false
    await page1.bringToFront()
    await page1.locator('.header').click()
    await page2.bringToFront()
    await page2.locator('.header').click()
    await page2.evaluate(() => {
      window.dispatchEvent(new Event('blur'))
      window.dispatchEvent(new Event('focus'))
      window.dispatchEvent(new Event('focusin'))
      window.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }))
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Shift', code: 'ShiftLeft', bubbles: true }))
    })
    await page2.waitForTimeout(500)
    expect(
      await page2.evaluate(() => window._primary),
      'app _primary stays false across focus, focusin, mousedown, and keydown after instances listener error'
    ).toBe(false)
    expect(page2Loads, 'no auto-reload after instances listener error').toBe(0)
    expect(await page2.evaluate(() => window._init_time)).toBe(before)

    // 3. items listener was NOT stopped by instances listener error
    expect(await page2.evaluate(() => window._server_current)).toBe(true)
    const remoteText = '#listener_note\nstill receiving items after instances loss'
    await page1.evaluate(t => {
      ;(window._item('#listener_note') as any).write(t, '')
    }, remoteText)
    await waitWritesSettled(page1, '#listener_note')
    await expect
      .poll(() => page2.evaluate(() => window._item('#listener_note', true)?.text ?? ''), { timeout: 15_000 })
      .toBe(remoteText)
    expect(await page2.evaluate(() => window._primary), '_primary remains false after unrelated item update').toBe(false)

    // 4. Deliberate Reload logs dlg:listener x1 and restores _primary behavior
    const priorWarns: string[] = []
    page2.on('console', msg => {
      if (msg.type() === 'warning' && msg.text().includes('prior faults:')) priorWarns.push(msg.text())
    })
    await page2.locator('.pagehide-note button', { hasText: /^Review & reload$/ }).click()
    await expect(modal).toBeVisible({ timeout: 5_000 })
    const reloadEv = page2.waitForEvent('load')
    await modal.locator('.button.extra', { hasText: /^Reload$/ }).click().catch(() => {})
    await reloadEv
    await waitForApp(page2)

    expect(priorWarns.length).toBe(1)
    expect(priorWarns[0]).toContain('dlg:listener x1')
    await page2.bringToFront()
    await page2.locator('.header').click()
    await expect.poll(() => page2.evaluate(() => window._primary), { timeout: 15_000 }).toBe(true)
  } finally {
    await context.close()
  }
})

test('shutdown and permission-denied listener paths stay unchanged (no Sync stopped sign, no dlg:listener)', async ({
  browser,
}) => {
  // Part A: Shutdown path (clearing IndexedDB persistence from peer tab fires "Firestore shutting down"
  // on both instances and items listeners of page2)
  const { context, page1, page2 } = await openAccountPair(browser, { phone: true })
  try {
    await page1.evaluate(async () => {
      const fb = (window as unknown as Record<string, any>).firebase
      const db = fb.firestore.getFirestore(fb)
      await fb.firestore.terminate(db)
      void fb.firestore.clearIndexedDbPersistence(db).catch(() => {})
    })

    const modal2 = page2.locator('.background.visible .modal')
    await expect(modal2, 'shutdown modal opens on cache clear from peer tab').toBeVisible({ timeout: 15_000 })
    await expect(modal2).toContainText("MindPage's local data store was shut down")
    await expect(modal2.locator('.button.confirm', { hasText: /^Reload$/ })).toBeVisible()
    await expect(page2.locator('.pagehide-note'), 'no Sync stopped sign on shutdown path').toHaveCount(0)
    const keys = await page2.evaluate(() =>
      Object.keys(JSON.parse(sessionStorage.getItem('mindpage_fault_notes') || '{}'))
    )
    expect(keys, 'shutdown path records dlg:shutdown').toContain('dlg:shutdown')
    expect(keys, 'shutdown path does not record dlg:listener').not.toContain('dlg:listener')
  } finally {
    await context.close()
  }

  // Part B: Permission-denied path (blocked_users/<uid> rejects both instances and items listeners).
  // Mend 3: mistaken sign-in to blocked B while A has a queued edit in the same browser store must
  // NEVER discard on Enter, Escape, or backdrop click — only explicit Sign Out & Discard clears it.
  const SURVIVOR_A: TestUser = { uid: 'fb_listener_blocked_a', displayName: 'Blocked Survivor A', email: 'blocked_a@e2e.test' }
  const SURVIVOR_A_SECRET = secretFor(SURVIVOR_A, 'blocked survivor a phrase')
  const fsHost = process.env.FIRESTORE_EMULATOR_HOST ?? '127.0.0.1:8080'
  const writeRe = new RegExp(`^http://${fsHost.replace(/\./g, '\\.')}/google\\.firestore\\.v1\\.Firestore/Write/channel`)
  const countMuts = (p: Page) =>
    p.evaluate(async () => {
      const dbs = await indexedDB.databases()
      let total = 0
      for (const info of dbs) {
        if (!info.name?.startsWith('firestore/')) continue
        const db = await new Promise<IDBDatabase>((resolve, reject) => {
          const req = indexedDB.open(info.name!)
          req.onsuccess = () => resolve(req.result)
          req.onerror = () => reject(req.error)
        })
        try {
          if (!db.objectStoreNames.contains('mutations')) continue
          total += await new Promise<number>((resolve, reject) => {
            const tx = db.transaction('mutations', 'readonly')
            const req = tx.objectStore('mutations').count()
            req.onsuccess = () => resolve(req.result)
            req.onerror = () => reject(req.error)
          })
        } finally { db.close() }
      }
      return total
    })
  const authUid = (p: Page) =>
    p.evaluate(() => (window.firebase.auth.getAuth(window.firebase) as { currentUser?: { uid?: string } | null }).currentUser?.uid ?? null)

  await cleanAccount(SURVIVOR_A.uid)
  await firestore().collection('blocked_users').doc(BLOCKED_USER.uid).set({ time: Date.now() })
  const blockedCtx = await browser.newContext({ viewport: PHONE_VIEWPORT, hasTouch: true, isMobile: true })
  let blockWrites = false
  try {
    await blockedCtx.route(writeRe, route => (blockWrites ? route.abort('failed') : route.continue()))
    // 1. Seed A with one synced item, then queue an unsent edit in IndexedDB
    const pageA = await blockedCtx.newPage()
    await pageA.goto('/')
    await pageA.evaluate(sec => { localStorage.setItem('mindpage_secret', sec); localStorage.setItem('mindpage_kdf', 'off') }, SURVIVOR_A_SECRET)
    await loadUser(pageA, SURVIVOR_A)
    await waitForApp(pageA)
    await pageA.evaluate(() => window._create('#blk_a initial synced'))
    await waitWritesSettled(pageA, '#blk_a')
    await pageA.evaluate(() => window.firebase.firestore.waitForPendingWrites(window.firebase.firestore.getFirestore(window.firebase)))
    const itemAId = (await pageA.evaluate(() => window._item('#blk_a')?.saved_id ?? null))!
    const preCipherA = (await firestore().collection('items').doc(itemAId).get()).data()!.cipher
    blockWrites = true
    await pageA.evaluate(() => window._item('#blk_a')!.write('#blk_a queued from A', ''))
    await expect.poll(() => countMuts(pageA), { timeout: 15_000 }).toBeGreaterThanOrEqual(1)
    expect((await firestore().collection('items').doc(itemAId).get()).data()!.cipher, 'A edit still unsent').toBe(preCipherA)
    pageA.once('dialog', d => d.accept())
    await pageA.close({ runBeforeUnload: true })

    // 2. Mistaken sign-in to blocked B in the same browser context (same IndexedDB holding A's write)
    const blockedPage = await blockedCtx.newPage()
    const token = await customToken(BLOCKED_USER)
    await blockedPage.goto('/')
    await blockedPage.waitForFunction(() => !!window.firebase?.auth?.signInWithCustomToken, null, { timeout: 30_000 })
    await blockedPage.evaluate(([t, sec]) => {
      localStorage.setItem('mindpage_secret', sec)
      localStorage.setItem('mindpage_kdf', 'off')
      sessionStorage.setItem('mindpage_signin_pending', '1')
      document.cookie = '__session=signin_pending;max-age=600'
      void window.firebase.auth.signInWithCustomToken(window.firebase.auth.getAuth(window.firebase), t)
    }, [token, BLOCKED_SECRET])

    const modal = blockedPage.locator('.background.visible .modal')
    await expect(modal, 'permission-denied activation modal opens for blocked account').toBeVisible({ timeout: 20_000 })
    await expect(modal).toContainText('Your personal account requires activation')
    await expect(modal.locator('.button.confirm'), 'blocked notice has no default confirm discard').toHaveCount(0)
    await expect(modal.locator('.button.cancel', { hasText: /^Retry$/ })).toBeVisible()
    await expect(modal.locator('.button.extra', { hasText: /^Sign Out & Discard$/ })).toBeVisible()
    await expect(blockedPage.locator('.pagehide-note'), 'no Sync stopped sign on permission-denied path').toHaveCount(0)
    const keys = await blockedPage.evaluate(() =>
      Object.keys(JSON.parse(sessionStorage.getItem('mindpage_fault_notes') || '{}'))
    )
    expect(keys, 'permission-denied path does not record dlg:listener').not.toContain('dlg:listener')

    // Plain Enter does nothing; B stays signed in and A's queued write survives
    await blockedPage.keyboard.press('Enter')
    await blockedPage.evaluate(() => new Promise<void>(r => setTimeout(() => requestAnimationFrame(() => r()), 0)))
    await expect(modal, 'Enter keeps blocked activation modal open').toBeVisible({ timeout: 500 })
    expect(await authUid(blockedPage), 'Enter did not sign out').toBe(BLOCKED_USER.uid)
    expect(await countMuts(blockedPage), 'Enter kept A queued write').toBeGreaterThanOrEqual(1)

    // Escape retries without signing out or clearing A's queued write
    const navEsc = blockedPage.waitForEvent('load', { timeout: 20_000 })
    await blockedPage.keyboard.press('Escape')
    await navEsc
    await expect(modal, 'Escape retries and re-shows activation modal').toContainText('Your personal account requires activation', { timeout: 20_000 })
    expect(await authUid(blockedPage), 'Escape did not sign out').toBe(BLOCKED_USER.uid)
    expect(await countMuts(blockedPage), 'Escape kept A queued write').toBeGreaterThanOrEqual(1)

    // Backdrop click retries without signing out or clearing A's queued write
    const navBg = blockedPage.waitForEvent('load', { timeout: 20_000 })
    await blockedPage.mouse.click(5, 5)
    await navBg
    await expect(modal, 'backdrop click retries and re-shows activation modal').toContainText('Your personal account requires activation', { timeout: 20_000 })
    expect(await authUid(blockedPage), 'backdrop click did not sign out').toBe(BLOCKED_USER.uid)
    expect(await countMuts(blockedPage), 'backdrop click kept A queued write').toBeGreaterThanOrEqual(1)

    // Only explicit Sign Out & Discard signs out and empties IndexedDB
    blockedPage.once('framenavigated', () => { blockWrites = false })
    await modal.locator('.button.extra', { hasText: /^Sign Out & Discard$/ }).click()
    await expect(blockedPage.getByText('Stay Anonymous', { exact: true })).toBeVisible({ timeout: 30_000 })
    expect(await countMuts(blockedPage), 'explicit Sign Out & Discard emptied IndexedDB').toBe(0)
    expect((await firestore().collection('items').doc(itemAId).get()).data()!.cipher, 'A discarded edit did not sync').toBe(preCipherA)
  } finally {
    blockWrites = false
    await blockedCtx.close()
    await cleanAccount(SURVIVOR_A.uid)
    await firestore().collection('blocked_users').doc(BLOCKED_USER.uid).delete().catch(() => {})
  }
})
