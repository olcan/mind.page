// Multi-tab IndexedDB queue-failure reproduction, immediate recovery warning, and fault-note tokens
// (runs in both Chromium and WebKit under E2E_WEBKIT=1 at phone width 469x844).
import { expect, test, type Browser, type Locator, type Page } from '@playwright/test'
import { firestore, loadUser, secretFor, waitForApp, waitWritesSettled, type TestUser } from './helpers.js'

const USER: TestUser = { uid: 'fb_queue_e2e', displayName: 'FB Queue Test', email: 'fb_queue@e2e.test' }
const SECRET = secretFor(USER, 'fb queue test phrase')
const PHONE_VIEWPORT = { width: 469, height: 844 }
const MSG_LOST = 'Connection to Indexed Database server lost. Refresh the page to try again'

type FailMode = 'sync_tx_and_open' | 'tx_throw_open_onerror_unknown'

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
}

async function assertVisibleAndUncovered(
  stage: string,
  targets: readonly (readonly [string, Locator])[],
  viewport: { width: number; height: number } = PHONE_VIEWPORT,
  scrollIntoView = false
) {
  for (const [label, loc] of targets) {
    await expect(loc, `${stage}: ${label} visible`).toBeVisible({ timeout: 5_000 })
    if (scrollIntoView) await loc.scrollIntoViewIfNeeded()
    const box = (await loc.boundingBox())!
    expect(box, `${stage}: ${label} has bounding box`).toBeTruthy()
    expect(box.x, `${stage}: ${label} left edge in viewport`).toBeGreaterThanOrEqual(0)
    expect(box.x + box.width, `${stage}: ${label} right edge in viewport`).toBeLessThanOrEqual(viewport.width + 0.5)
    expect(box.y, `${stage}: ${label} top edge in viewport`).toBeGreaterThanOrEqual(0)
    expect(box.y + box.height, `${stage}: ${label} bottom edge in viewport`).toBeLessThanOrEqual(viewport.height + 0.5)
    const hitInside = await loc.evaluate(el => {
      const r = el.getBoundingClientRect()
      const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)
      return !!hit && (el === hit || el.contains(hit))
    })
    expect(hitInside, `${stage}: ${label} is uncovered at center point`).toBe(true)
  }
}

function trackDialogs(page: Page): string[] {
  const seen: string[] = []
  page.on('dialog', dialog => {
    seen.push(dialog.type())
    void dialog.accept()
  })
  return seen
}

async function setVisibility(page: Page, state: 'hidden' | 'visible') {
  await page.evaluate(s => {
    Object.defineProperty(document, 'visibilityState', { get: () => s, configurable: true })
    document.dispatchEvent(new Event('visibilitychange'))
  }, state)
}

// Test-only patch inside the page simulating WebKit losing its IndexedDB server connection:
// - sync_tx_and_open: both IDBDatabase.prototype.transaction and IDBFactory.prototype.open throw
//   DOMException('UnknownError'). SimpleDb.On() does not wrap synchronous throws from open(), so
//   raw DOMException escapes IndexedDbTransactionError handlers and kills AsyncQueue permanently.
// - tx_throw_open_onerror_unknown: transaction throws UnknownError and open() fails asynchronously
//   via IDBOpenDBRequest.onerror so SimpleDb wraps both into IndexedDbTransactionError (retried).
async function breakIndexedDB(page: Page, mode: FailMode, errMsg = MSG_LOST, errName = 'UnknownError') {
  await page.evaluate(
    ([m, msg, name]) => {
      const makeErr = () => new DOMException(msg, name)
      if (m === 'sync_tx_and_open') {
        IDBDatabase.prototype.transaction = function () {
          throw makeErr()
        }
        IDBFactory.prototype.open = function () {
          throw makeErr()
        }
        return
      }
      IDBDatabase.prototype.transaction = function () {
        throw makeErr()
      }
      IDBFactory.prototype.open = function () {
        const target = new EventTarget() as unknown as Record<string, unknown>
        target.error = makeErr()
        target.result = undefined
        target.readyState = 'done'
        target.source = null
        target.transaction = null
        target.onsuccess = null
        target.onerror = null
        target.onblocked = null
        target.onupgradeneeded = null
        setTimeout(() => {
          const ev = new Event('error')
          Object.defineProperty(ev, 'target', { value: target })
          if (typeof target.onerror === 'function') (target.onerror as (e: Event) => void)(ev)
          ;(target as unknown as EventTarget).dispatchEvent(ev)
        }, 0)
        return target as unknown as IDBOpenDBRequest
      }
    },
    [mode, errMsg, errName] as const
  )
}

async function openPhonePair(browser: Browser) {
  const context = await browser.newContext({
    viewport: PHONE_VIEWPORT,
    hasTouch: true,
    isMobile: true,
  })
  await context.addInitScript(sec => {
    if (window === window.top && location.protocol.startsWith('http')) {
      localStorage.setItem('mindpage_secret', sec)
      localStorage.setItem('mindpage_kdf', 'off')
    }
  }, SECRET)

  const page1 = await context.newPage()
  let listen1 = 0
  await page1.route(/Firestore\/Listen\/channel/, route => {
    listen1++
    return route.continue().catch(() => {})
  })
  await loadUser(page1, USER)
  await waitForApp(page1)

  await page1.evaluate(() => {
    if (!window._item('#queue_note', true)) void window._create('#queue_note\ninitial body')
  })
  await waitWritesSettled(page1, '#queue_note')

  const page2 = await context.newPage()
  let listen2 = 0
  await page2.route(/Firestore\/Listen\/channel/, route => {
    listen2++
    return route.continue().catch(() => {})
  })
  await page2.goto('/')
  await waitForApp(page2)
  await expect
    .poll(() => page2.evaluate(() => window._server_current === true && !!window._item('#queue_note', true)), {
      timeout: 30_000,
    })
    .toBe(true)

  expect(listen1, 'page1 holds primary Firestore lease (Watch Listen opened)').toBeGreaterThan(0)
  expect(listen2, 'page2 is secondary Firestore client (0 Listen streams)').toBe(0)

  await page1.evaluate(() => sessionStorage.removeItem('mindpage_fault_notes'))
  await page2.evaluate(() => sessionStorage.removeItem('mindpage_fault_notes'))

  return { context, page1, page2 }
}

test.beforeAll(() => cleanAccount(USER.uid))
test.afterAll(() => cleanAccount(USER.uid))

test('primary queue failure at phone width: warns once with visible sign, Later keeps sign, post-failure edit listed as unsaved, deliberate Reload reports new prior-fault tokens', async ({
  browser,
}) => {
  const { context, page1 } = await openPhonePair(browser)
  try {
    const before = await page1.evaluate(() => window._init_time)
    const seedId = await page1.evaluate(() => window._item('#queue_note', true)!.saved_id!)
    const localId = await page1.evaluate(() => window._item('#queue_note', true)!.id)

    // Visibility cycle without pagehide (iPhone backgrounding sends visibilitychange, not pagehide)
    await setVisibility(page1, 'hidden')
    await page1.waitForTimeout(150)
    await setVisibility(page1, 'visible')
    expect(
      await page1.evaluate(() => sessionStorage.getItem('mindpage_fault_notes')),
      'ordinary visibility cycle writes nothing to sessionStorage'
    ).toBeNull()

    // Break IndexedDB on the primary page and trigger a real Watch snapshot failure
    await breakIndexedDB(page1, 'sync_tx_and_open')
    await firestore().collection('items').doc(seedId).update({ updated: Date.now(), queue_probe: 'p1' })

    // 1. Sign text is visible at phone width (469 px) and fits inside the viewport
    const signText = page1.locator('.pagehide-note span')
    await expect(signText, 'queue-failure sign text is visible at phone width').toBeVisible({ timeout: 15_000 })
    await expect(signText).toHaveText('Saving has stopped. Copy edits.')
    await expect(page1.locator('.sync-sign'), 'queue-failure recovery suppresses passive sync sign').toHaveCount(0)
    const signBox = (await page1.locator('.pagehide-note').boundingBox())!
    expect(signBox.x, 'sign fits left edge at 469 px width').toBeGreaterThanOrEqual(0)
    expect(signBox.x + signBox.width, 'sign fits right edge at 469 px width').toBeLessThanOrEqual(PHONE_VIEWPORT.width + 0.5)

    // 2. Safe recovery modal opens with plain-words queue-failure message, Later + deliberate Reload
    const modal = page1.locator('.background.visible .modal')
    await expect(modal, 'queue-failure recovery question opens immediately').toBeVisible({ timeout: 10_000 })
    await expect(modal).toContainText('Saving has stopped in this window after an internal error of its data store')
    const laterBtn = page1.locator('.button.cancel', { hasText: /^Later$/ })
    const reloadBtn = page1.locator('.button.extra', { hasText: /^Reload$/ })
    await expect(laterBtn).toBeVisible()
    await expect(reloadBtn).toBeVisible()

    // Plain Enter does not reload or dismiss
    await page1.keyboard.press('Enter')
    await page1.waitForTimeout(200)
    await expect(modal, 'plain Enter stays inert on queue-failure modal').toBeVisible()
    expect(await page1.evaluate(() => window._init_time), 'no reload on plain Enter').toBe(before)

    // Trigger additional dead-queue operations (generating b815 assertions), then dismiss with Later
    await expect
      .poll(
        () =>
          page1.evaluate(() => {
            try {
              ;(window._item('#queue_note') as any).write('#queue_note\nb815 trigger', '')
            } catch {}
            const raw = sessionStorage.getItem('mindpage_fault_notes')
            const rec = raw ? (JSON.parse(raw) as Record<string, { count: number }>) : {}
            return rec['sdk:assert:b815']?.count ?? 0
          }),
        { message: 'dead queue logged b815 assertions', timeout: 10_000 }
      )
      .toBeGreaterThanOrEqual(1)

    await laterBtn.click()
    await expect(page1.locator('.background.visible'), 'question shown once (no second modal queued after b815s)').toBeHidden()
    await expect(signText, 'Later keeps the red sign visible').toBeVisible()
    await expect(page1.locator('.pagehide-note button', { hasText: /^Review & reload$/ })).toBeVisible()
    await expect(page1.locator('.sync-sign'), 'passive sync sign stays suppressed after Later on queue failure').toHaveCount(0)
    expect(await page1.evaluate(() => window._init_time), 'no reload after Later').toBe(before)

    // 3. Edit an item AFTER the failure; reopening via the sign lists the edit as unsaved
    const paragraph = page1.locator(`#item-${localId} p`).first()
    const pBox = (await paragraph.boundingBox())!
    await paragraph.click({ position: { x: pBox.width / 2, y: pBox.height / 2 } })
    const textarea = page1.locator(`#textarea-${localId}`)
    await expect(textarea, 'item editor opens after Later').toBeVisible({ timeout: 10_000 })
    await textarea.pressSequentially(' unsaved after failure')
    await expect(textarea).toHaveValue(/unsaved after failure/)

    await page1.locator('.pagehide-note button', { hasText: /^Review & reload$/ }).click()
    await expect(modal, 'sign action reopens queue-failure question').toBeVisible({ timeout: 5_000 })
    await expect(modal.locator('.unsaved-items'), 'post-failure edit is listed as unsaved').toContainText('#queue_note')

    // 4. Deliberate Reload -> fresh page emits one prior-faults warning with all new tokens (<= 200 chars)
    const priorWarns: string[] = []
    page1.on('console', msg => {
      if (msg.type() === 'warning' && msg.text().includes('prior faults:')) priorWarns.push(msg.text())
    })
    const seenDialogs = trackDialogs(page1)
    const loadEv = page1.waitForEvent('load')
    await reloadBtn.click().catch(() => {})
    await loadEv
    await waitForApp(page1)

    expect(seenDialogs, 'no browser beforeunload prompt after deliberate Reload').toEqual([])
    expect(await page1.evaluate(() => window._init_time), 'page reloaded cleanly').toBeGreaterThan(before)
    expect(priorWarns.length, 'fresh page emits exactly one prior-faults warning').toBe(1)
    const line = priorWarns[0]!
    expect(line.length, 'prior-faults line fits 200-char console record bound').toBeLessThanOrEqual(200)
    expect(line, 'includes dlg:queue token').toContain('dlg:queue x1')
    expect(line, 'includes sdk:unhandled:idb token').toContain('sdk:unhandled:idb x1')
    expect(line, 'includes sdk:assert:b815 token').toMatch(/sdk:assert:b815 x\d+/)
    expect(line, 'includes visibility bucket token (not vis:none)').toMatch(/vis:(?:0-5s|5-30s|30s-2m):0-10s x1/)
    expect(line.indexOf('dlg:queue'), 'dialogs appear before fatal SDK lines').toBeLessThan(line.indexOf('sdk:unhandled:idb'))
    expect(line.indexOf('sdk:unhandled:idb'), 'fatal SDK lines appear before vis timing').toBeLessThan(line.indexOf('vis:'))
    expect(
      await page1.evaluate(() => sessionStorage.getItem('mindpage_fault_notes')),
      'fault-notes key cleared on reload'
    ).toBeNull()

    // Reloaded client saves normally again
    await page1.evaluate(() => {
      ;(window._item('#queue_note') as any).write('#queue_note\nsaved after reload', '')
    })
    await waitWritesSettled(page1, '#queue_note')
  } finally {
    await context.close()
  }
})

test('secondary queue failure warns once with vis:none, and an already-answered recovery question suppresses a second dialog', async ({
  browser,
}) => {
  const { context, page1, page2 } = await openPhonePair(browser)
  try {
    // 1a. Break IndexedDB on secondary page with UnknownError + neutral message: one-shot queue name read gives n-unknown
    const neutralMsg = 'The connection is closing.'
    await breakIndexedDB(page2, 'sync_tx_and_open', neutralMsg, 'UnknownError')
    await page1.evaluate(() => {
      ;(window._item('#queue_note') as any).write('#queue_note\nremote from primary for secondary', '')
    })
    await waitWritesSettled(page1, '#queue_note')

    const signText2 = page2.locator('.pagehide-note span')
    await expect(signText2, 'secondary shows queue-failure sign at phone width').toBeVisible({ timeout: 15_000 })
    const modal2 = page2.locator('.background.visible .modal')
    await expect(modal2, 'secondary opens queue-failure question').toBeVisible({ timeout: 10_000 })
    await page2.locator('.button.cancel', { hasText: /^Later$/ }).click()
    await expect(page2.locator('.background.visible'), 'secondary modal closes cleanly (one prompt)').toBeHidden()
    await expect(signText2, 'secondary sign stays after Later').toBeVisible()

    // Reload secondary deliberately and verify vis:none + dlg:queue + other + n-unknown (no str, no raw text)
    const priorWarns2: string[] = []
    const onConsole2 = (msg: { type(): string; text(): string }) => {
      if (msg.type() === 'warning' && msg.text().includes('prior faults:')) priorWarns2.push(msg.text())
    }
    page2.on('console', onConsole2)
    await page2.locator('.pagehide-note button', { hasText: /^Review & reload$/ }).click()
    await expect(modal2).toBeVisible({ timeout: 5_000 })
    const load2 = page2.waitForEvent('load')
    await page2.locator('.button.extra', { hasText: /^Reload$/ }).click().catch(() => {})
    await load2
    await waitForApp(page2)

    expect(priorWarns2.length, 'secondary emits one prior-faults line after reload').toBe(1)
    expect(priorWarns2[0]).toContain('dlg:queue x1 (')
    expect(priorWarns2[0]).toContain('sdk:unhandled:other x1 (')
    expect(priorWarns2[0]).toContain('sdk:unhandled:n-unknown x1 (')
    expect(priorWarns2[0]).not.toContain('sdk:unhandled:str')
    expect(priorWarns2[0]).toContain('vis:none x1 (')
    expect(priorWarns2[0]).not.toContain(neutralMsg)
    expect(priorWarns2[0]!.length).toBeLessThanOrEqual(200)

    // 1b. Separate fallback case: an unlisted error name falls back to sdk:unhandled:str and still prompts once
    priorWarns2.length = 0
    const unlistedName = 'CustomUnlistedError'
    await breakIndexedDB(page2, 'sync_tx_and_open', neutralMsg, unlistedName)
    await page1.evaluate(() => {
      ;(window._item('#queue_note') as any).write('#queue_note\nremote fallback check for secondary', '')
    })
    await waitWritesSettled(page1, '#queue_note')

    await expect(signText2, 'fallback case shows queue-failure sign').toBeVisible({ timeout: 15_000 })
    await expect(modal2, 'fallback case opens one queue-failure question').toBeVisible({ timeout: 10_000 })
    await page2.locator('.button.cancel', { hasText: /^Later$/ }).click()
    await expect(page2.locator('.background.visible'), 'fallback modal closes cleanly (one prompt)').toBeHidden()
    await page2.locator('.pagehide-note button', { hasText: /^Review & reload$/ }).click()
    await expect(modal2).toBeVisible({ timeout: 5_000 })
    const loadFallback = page2.waitForEvent('load')
    await page2.locator('.button.extra', { hasText: /^Reload$/ }).click().catch(() => {})
    await loadFallback
    await waitForApp(page2)

    expect(priorWarns2.length, 'fallback reload emits one prior-faults line').toBe(1)
    expect(priorWarns2[0]).toContain('dlg:queue x1 (')
    expect(priorWarns2[0]).toContain('sdk:unhandled:other x1 (')
    expect(priorWarns2[0]).toContain('sdk:unhandled:str x1 (')
    expect(priorWarns2[0]).not.toContain('sdk:unhandled:n-')
    expect(priorWarns2[0]).toContain('vis:none x1 (')
    expect(priorWarns2[0]).not.toContain(unlistedName)
    expect(priorWarns2[0]).not.toContain(neutralMsg)
    expect(priorWarns2[0]!.length).toBeLessThanOrEqual(200)

    // 2. If a recovery question was ALREADY answered (persisted pageshow -> Later), a subsequent queue failure
    // opens NO second question and writes no dlg:queue, while still recording sdk:unhandled:idb and vis:none.
    await page2.evaluate(() => {
      const item = window.__items.find(i => i.labelText == '#queue_note') as unknown as { text: string }
      item.text += ' (dirty)'
      window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }))
    })
    await expect(modal2, 'initial restore recovery question opens').toBeVisible({ timeout: 10_000 })
    await page2.locator('.button.cancel', { hasText: /^Later$/ }).click()
    await expect(page2.locator('.background.visible')).toBeHidden()
    await expect(page2.locator('.pagehide-note span')).toHaveText('Saving may have stopped. Copy edits.')

    await breakIndexedDB(page2, 'sync_tx_and_open')
    await page1.evaluate(() => {
      ;(window._item('#queue_note') as any).write('#queue_note\nsecond remote edit after restore Later', '')
    })
    await waitWritesSettled(page1, '#queue_note')

    await expect
      .poll(
        () =>
          page2.evaluate(() => {
            const raw = sessionStorage.getItem('mindpage_fault_notes')
            return raw ? Object.keys(JSON.parse(raw) as Record<string, unknown>) : []
          }),
        { message: 'secondary recorded sdk:unhandled:idb after prior recovery question', timeout: 15_000 }
      )
      .toContain('sdk:unhandled:idb')

    await expect(page2.locator('.background.visible'), 'no second recovery question opened').toBeHidden()
    const keysAfter = await page2.evaluate(() => Object.keys(JSON.parse(sessionStorage.getItem('mindpage_fault_notes') || '{}')))
    expect(keysAfter, 'timing token still recorded once').toContain('vis:none')
    expect(keysAfter, 'no dlg:queue recorded when question was suppressed').not.toContain('dlg:queue')
  } finally {
    await context.close()
  }
})

test('wrapped IndexedDbTransactionError is caught and retried without killing the queue or showing the failure warning', async ({
  browser,
}) => {
  const { context, page1 } = await openPhonePair(browser)
  try {
    const seedId = await page1.evaluate(() => window._item('#queue_note', true)!.saved_id!)
    const unhandled: string[] = []
    page1.on('console', msg => {
      if (msg.text().includes('INTERNAL UNHANDLED ERROR') || msg.text().includes('(ID: b815)')) unhandled.push(msg.text())
    })

    await breakIndexedDB(page1, 'tx_throw_open_onerror_unknown')
    await page1.evaluate(() => {
      ;(window._item('#queue_note') as any).write('#queue_note\nwrapped idb edit', '')
    })
    await firestore().collection('items').doc(seedId).update({ updated: Date.now(), queue_probe: 'wrapped' })
    await page1.waitForTimeout(5_000)

    expect(unhandled, 'wrapped IndexedDbTransactionError never kills AsyncQueue').toEqual([])
    await expect(page1.locator('.pagehide-note'), 'no false failure sign').toBeHidden()
    await expect(page1.locator('.background.visible'), 'no false failure modal').toBeHidden()
    const keys = await page1.evaluate(() => Object.keys(JSON.parse(sessionStorage.getItem('mindpage_fault_notes') || '{}')))
    expect(keys, 'recoverable write error noted as sdk:idb:unavailable').toContain('sdk:idb:unavailable')
    expect(keys, 'no dlg:queue recorded').not.toContain('dlg:queue')
    expect(keys.filter(k => k.startsWith('sdk:unhandled:')), 'no sdk:unhandled recorded').toEqual([])
  } finally {
    await context.close()
  }
})

test('queue failure with owed hidden app state: late arrival updates once before reload, Later keeps sign and debt, reopening lists visible row and buttons at phone width, deliberate Reload stays clean', async ({
  browser,
}) => {
  const { context, page1 } = await openPhonePair(browser)
  try {
    // Default body layout must stay covered
    expect(
      await page1.evaluate(() => [window._scroller_mode, document.documentElement.getAttribute('data-scroller')]),
      'runs in default body layout'
    ).toEqual(['body', null])

    const seedId = await page1.evaluate(() => window._item('#queue_note', true)!.saved_id!)
    const storeName = `global_store_${seedId}`

    // Seed a real hidden store on #queue_note and wait until settled on the server and locally
    await page1.evaluate(() => {
      ;(window._item('#queue_note', true)!.global_store as any).v = 1
    })
    await expect
      .poll(() => page1.evaluate(n => window.__hiddenSettled(n), storeName), { timeout: 15_000 })
      .toBe(true)

    const before = await page1.evaluate(() => window._init_time)
    const modal = page1.locator('.background.visible .modal')
    const list = modal.locator('.unsaved-items')
    const laterBtn = modal.locator('.button.cancel', { hasText: /^Later$/ })
    const reloadBtn = modal.locator('.button.extra', { hasText: /^Reload$/ })
    const signText = page1.locator('.pagehide-note span')
    const reopenBtn = page1.locator('.pagehide-note button', { hasText: /^Review & reload$/ })

    const assertPhoneRowAndButtonsVisible = async (stage: string) => {
      const hiddenRow = list.locator('li', { hasText: /^Hidden app state \(save unconfirmed\)$/ })
      await assertVisibleAndUncovered(stage, [
        ['hidden row', hiddenRow],
        ['Later button', laterBtn],
        ['Reload button', reloadBtn],
      ])
    }

    // Kill primary queue with neutral UnknownError right after hide
    await page1.evaluate(() => {
      const makeErr = () => new DOMException('Connection closed', 'UnknownError')
      IDBDatabase.prototype.transaction = function () {
        throw makeErr()
      }
      IDBFactory.prototype.open = function () {
        throw makeErr()
      }
      Object.defineProperty(document, 'visibilityState', { get: () => 'hidden', configurable: true })
      document.dispatchEvent(new Event('visibilitychange'))
    })
    await firestore().collection('items').doc(seedId).update({ updated: Date.now(), queue_probe: 'hidden_late' })

    // Initial recovery prompt opens with NO unsaved list (store is still settled at snapshot time)
    await expect(modal, 'initial queue-failure recovery prompt opens').toBeVisible({ timeout: 15_000 })
    await expect(list, 'no unsaved list before late hidden save').toHaveCount(0)
    await expect(signText).toHaveText('Saving has stopped. Copy edits.')

    // Late arrival while recovery prompt is VISIBLE: mutate the real seeded hidden store -> fails on dead queue and becomes owed
    await page1.evaluate(() => {
      ;(window._item('#queue_note', true)!.global_store as any).v = 2
    })
    await expect
      .poll(() => page1.evaluate(n => window.__hiddenSettled(n), storeName), { timeout: 10_000 })
      .toBe(false)
    await expect
      .poll(
        () =>
          page1.evaluate(() => {
            const raw = sessionStorage.getItem('mindpage_fault_notes')
            return raw ? Object.keys(JSON.parse(raw) as Record<string, unknown>) : []
          }),
        { timeout: 10_000 }
      )
      .toContain('dlg:save-hidden:other')

    // Click Reload on the stale initial question -> intercepted BEFORE bypass, does NOT reload,
    // shows queued save-hidden failure alert (if ahead in modal queue) and the updated recovery question once
    await reloadBtn.click()
    await expect(modal, 'save-hidden alert or updated recovery prompt opens without reloading').toBeVisible({ timeout: 10_000 })
    expect(await page1.evaluate(() => window._init_time), 'late arrival prevented premature reload').toBe(before)
    if ((await modal.textContent())?.includes('Could not save hidden state for')) {
      // _modal_alert shows no OK button; clicking the backdrop dismisses it
      await page1.mouse.click(5, 5)
    }
    await expect(modal, 'updated recovery prompt opens once with hidden app state row').toContainText(
      'Saving has stopped in this window',
      { timeout: 10_000 }
    )
    expect(await list.locator('li').allTextContents()).toEqual(['Hidden app state (save unconfirmed)'])
    const updatedModalText = (await modal.textContent()) ?? ''
    expect(updatedModalText, 'updated modal does not leak store name').not.toContain(storeName)
    expect(updatedModalText, 'updated modal does not leak item id').not.toContain(seedId)
    expect(updatedModalText, 'hidden-only notice says hidden app state cannot be copied').toContain(
      'Hidden app state cannot be copied (it has no note text).'
    )
    await expect(modal.locator('.button.copy'), 'no Copy unsaved button when only hidden state is owed').toHaveCount(0)
    await assertPhoneRowAndButtonsVisible('updated late-arrival prompt')

    // Choose Later: modal closes, red sign stays visible, actual hidden debt remains owed
    await laterBtn.click()
    await expect(page1.locator('.background.visible'), 'modal closed after Later').toBeHidden()
    await expect(signText, 'red sign remains visible after Later').toBeVisible()
    await expect(reopenBtn, 'Review & reload button remains visible after Later').toBeVisible()
    expect(await page1.evaluate(n => window.__hiddenSettled(n), storeName), 'actual hidden debt stays owed after Later').toBe(false)

    // Take 13 distinct reload holds on synthetic IDs with long wrapping names so the list overflows 40vh at phone width
    await page1.evaluate(() => {
      const hold = (window as any)._hold_reload as (id: string, name: string) => () => void
      for (let i = 1; i <= 13; i++) {
        hold(
          `e2e_wrap_hold_${i}`,
          `Long wrapping push hold entry number ${i} with enough words to wrap across multiple lines on a phone`
        )
      }
    })

    // Reopen notice from the red sign: hidden warning is first and visible without scrolling above the 12 capped holds + "and 1 more"
    await reopenBtn.click()
    await expect(modal, 'reopened recovery prompt is visible').toBeVisible({ timeout: 5_000 })
    const reopenedRows = await list.locator('li').allTextContents()
    expect(reopenedRows[0], 'hidden app state warning is the first row').toBe('Hidden app state (save unconfirmed)')
    expect(reopenedRows[reopenedRows.length - 1], 'omitted count stays last').toBe('and 1 more')
    expect(reopenedRows.length, 'hidden row + 12 named holds + omitted count').toBe(14)
    expect(
      await list.evaluate(el => ({ scrollTop: el.scrollTop, overflows: el.scrollHeight > el.clientHeight })),
      'list overflows 40vh at phone width without scrolling'
    ).toEqual({ scrollTop: 0, overflows: true })
    await assertPhoneRowAndButtonsVisible('reopened prompt')

    // One deliberate Reload: reloads immediately in one click, zero browser beforeunload dialog, prior-faults logged
    const priorWarns: string[] = []
    page1.on('console', msg => {
      if (msg.type() === 'warning' && msg.text().includes('prior faults:')) priorWarns.push(msg.text())
    })
    const seenDialogs = trackDialogs(page1)
    const loadEv = page1.waitForEvent('load')
    await reloadBtn.click().catch(() => {})
    await loadEv
    await waitForApp(page1)

    expect(seenDialogs, 'no browser beforeunload prompt after deliberate Reload').toEqual([])
    expect(await page1.evaluate(() => window._init_time), 'page reloaded cleanly').toBeGreaterThan(before)
    expect(priorWarns.length, 'fresh page emits one prior-faults line').toBe(1)
    expect(priorWarns[0]).toContain('dlg:queue x1')
    expect(priorWarns[0]).toContain('dlg:save-hidden:other x1')
    expect(priorWarns[0]).toContain('sdk:unhandled:n-unknown x1')
    expect(priorWarns[0]).toContain('sdk:unhandled:other x1')

    // Warning does not pretend to save: reloaded page holds the pre-failure seeded value v=1, settled
    await expect
      .poll(() => page1.evaluate(() => (window._item('#queue_note', true) as any)?._global_store?.v ?? null), { timeout: 15_000 })
      .toBe(1)
    await expect
      .poll(() => page1.evaluate(n => window.__hiddenSettled(n), storeName), { timeout: 15_000 })
      .toBe(true)
  } finally {
    await context.close()
  }
})

test('recovery notice Copy unsaved: live copy, excluded command, single in-flight write, keyboard recovery without stale Reload, refusal focus and narrow reachability', async ({
  browser,
  browserName,
}) => {
  const { context, page1 } = await openPhonePair(browser)
  try {
    await page1.bringToFront()
    if (browserName === 'chromium') {
      await context.grantPermissions(['clipboard-read', 'clipboard-write'])
    }

    // Default body layout (notice shares Modal.svelte markup across body and page layouts; Page mode has its own cover/touch handling)
    expect(
      await page1.evaluate(() => [window._scroller_mode, document.documentElement.getAttribute('data-scroller')]),
      'runs in default body layout'
    ).toEqual(['body', null])

    // Seed two fresh notes right before breaking IndexedDB
    await page1.evaluate(() => {
      if (!window._item('#copy_open_note', true)) void window._create('#copy_open_note\ninitial open body')
    })
    await waitWritesSettled(page1, '#copy_open_note')
    await page1.evaluate(() => {
      if (!window._item('#copy_unsaved_note', true)) void window._create('#copy_unsaved_note\ninitial second body')
    })
    await waitWritesSettled(page1, '#copy_unsaved_note')

    const before = await page1.evaluate(() => window._init_time)
    const seedId = await page1.evaluate(() => window._item('#queue_note', true)!.saved_id!)
    const queueLocalId = await page1.evaluate(() => window._item('#queue_note', true)!.id)
    const openLocalId = await page1.evaluate(() => window._item('#copy_open_note', true)!.id)

    // Force a real queue failure on the primary page
    await breakIndexedDB(page1, 'sync_tx_and_open')
    await firestore().collection('items').doc(seedId).update({ updated: Date.now(), queue_probe: 'copy_unsaved' })

    const modal = page1.locator('.background.visible .modal')
    const laterBtn = modal.locator('.button.cancel', { hasText: /^Later$/ })
    const reloadBtn = modal.locator('.button.extra', { hasText: /^Reload$/ })
    const copyBtn = modal.locator('.button.copy', { hasText: /^Copy unsaved$/ })
    const copyStatus = modal.locator('.copy-status')
    const fallbackField = modal.locator('textarea.copy-fallback')
    const reopenBtn = page1.locator('.pagehide-note button', { hasText: /^Review & reload$/ })
    const mindboxEl = page1.locator('#textarea-mindbox')

    // Nothing unsaved yet: no Copy unsaved button and no scope/excluded note
    await expect(modal, 'initial recovery notice opens').toBeVisible({ timeout: 15_000 })
    await expect(copyBtn, 'Copy unsaved absent when nothing is unsaved').toHaveCount(0)
    await expect(modal).not.toContainText('Copy includes current note text and the top box.')
    await laterBtn.click()
    await expect(page1.locator('.background.visible'), 'notice closes after Later').toBeHidden()

    // Excluded sensitive top-box command alone: Copy button absent, notice states exclusion without echoing argument
    const fakeSecretArg = 'fake_proxy_arg_9911'
    await page1.evaluate(() => (document.getElementById('textarea-mindbox') as HTMLTextAreaElement).focus())
    await mindboxEl.fill(`/_proxy_secret ${fakeSecretArg}`)
    await expect
      .poll(() =>
        page1.evaluate(() => [
          (document.getElementById('textarea-mindbox') as HTMLTextAreaElement).value,
          (window as unknown as { _editor_change_pending?: boolean })._editor_change_pending,
        ])
      )
      .toEqual([`/_proxy_secret ${fakeSecretArg}`, false])

    await reopenBtn.click()
    await expect(modal, 'notice reopens with excluded top-box command').toBeVisible({ timeout: 5_000 })
    await expect(modal, 'excluded top-box command is announced').toContainText('Top-box command excluded.')
    expect((await modal.textContent()) ?? '', 'excluded command argument never echoed in notice').not.toContain(
      fakeSecretArg
    )
    await expect(copyBtn, 'Copy unsaved absent when only an excluded top-box command is present').toHaveCount(0)
    await laterBtn.click()
    await expect(page1.locator('.background.visible')).toBeHidden()

    // 1. Reveal #copy_open_note via MindBox and open its editor with a typed draft (real U+200B ZWSPs)
    await page1.evaluate(() => (document.getElementById('textarea-mindbox') as HTMLTextAreaElement).focus())
    await mindboxEl.fill('#copy_open_note')
    const paragraph = page1.locator(`#item-${openLocalId} p`).first()
    await expect(paragraph, 'open-editor target note is visible').toBeVisible({ timeout: 10_000 })
    const pBox = (await paragraph.boundingBox())!
    await paragraph.click({ position: { x: pBox.width / 2, y: pBox.height / 2 } })
    const itemTextarea = page1.locator(`#textarea-${openLocalId}`)
    await expect(itemTextarea, 'open editor textarea is visible').toBeVisible({ timeout: 10_000 })
    const editorSuffix = ' open draft https://example.com/path/with-long-segment-for-zwsp'
    await itemTextarea.pressSequentially(editorSuffix)
    await expect(itemTextarea).toHaveValue(/with-long-segment-for-zwsp/)

    const openEditorState = await page1.evaluate(id => {
      const it = window.__items.find(i => i.id === id) as unknown as {
        editing?: boolean
        text?: string
        editorText?: string
      }
      return {
        editing: !!it?.editing,
        text: it?.text ?? '',
        editorText: it?.editorText ?? '',
        hasZwsp: (it?.editorText ?? '').includes('\u200B'),
      }
    }, openLocalId)
    expect(openEditorState.editing, 'item editor stays open').toBe(true)
    expect(openEditorState.hasZwsp, 'open editor holds real U+200B zero-width spaces').toBe(true)
    const openDraftRaw = openEditorState.editorText.replaceAll('\u200B', '')
    expect(openDraftRaw, 'open editor draft differs from saved note text').not.toBe(openEditorState.text)

    // 2. Ordinary top-box draft typed into MindBox (also gets real U+200B ZWSPs)
    const topBoxDraft = 'top box draft https://example.com/top-box-long-segment'
    await page1.evaluate(() => (document.getElementById('textarea-mindbox') as HTMLTextAreaElement).focus())
    await mindboxEl.fill('')
    await mindboxEl.pressSequentially(topBoxDraft)
    await expect
      .poll(() =>
        page1.evaluate(() => [
          (document.getElementById('textarea-mindbox') as HTMLTextAreaElement).value.replaceAll('\u200B', ''),
          (window as unknown as { _editor_change_pending?: boolean })._editor_change_pending,
        ])
      )
      .toEqual([topBoxDraft, false])

    // 3. Unsaved closed note + push-only hold on already-saved #queue_note (listed, but omitted from copy)
    const secondUnsavedText = '#copy_unsaved_note\nunsaved note body after stop'
    await page1.evaluate(
      ([text, qId]) => {
        ;(window._item('#copy_unsaved_note') as any).write(text, '')
        ;(window as unknown as { _hold_reload: (id: string, name: string) => () => void })._hold_reload(qId, '#queue_note')
      },
      [secondUnsavedText, queueLocalId] as const
    )

    // Prepare clipboard readback BEFORE reopening (verify nothing writes before activation)
    if (browserName === 'chromium') {
      await page1.evaluate(() => navigator.clipboard.writeText('before-tap-sentinel'))
      await expect.poll(() => page1.evaluate(() => navigator.clipboard.readText())).toBe('before-tap-sentinel')
    } else {
      await page1.evaluate(() => {
        const w = window as unknown as { __e2e_copied?: Array<{ text: string; active: boolean | null }> }
        w.__e2e_copied = []
        Object.defineProperty(navigator, 'clipboard', {
          configurable: true,
          value: {
            writeText: (text: string) => {
              w.__e2e_copied!.push({
                text,
                active: 'userActivation' in navigator ? !!navigator.userActivation?.isActive : null,
              })
              return Promise.resolve()
            },
          },
        })
      })
    }

    // Reopen recovery notice via the red sign
    await reopenBtn.click()
    await expect(modal, 'recovery notice reopens with unsaved list').toBeVisible({ timeout: 5_000 })
    const listRows = await modal.locator('.unsaved-items li').allTextContents()
    expect(listRows.length, 'open editor, unsaved note, and push-only hold are all listed').toBe(3)
    expect(listRows[0], 'open editor note listed first in notice order').toContain('#copy_open_note')
    expect(listRows[1], 'unsaved note listed second in notice order').toContain('#copy_unsaved_note')
    expect(listRows[2], 'already-saved push hold listed third').toContain('#queue_note (not pushed yet)')
    await expect(modal, 'scope line is explicit before tap').toContainText(
      'Copy includes current note text and the top box.'
    )
    await expect(modal).not.toContainText('Top-box command excluded.')
    await expect(copyStatus, 'no status line before tapping Copy unsaved').toHaveCount(0)
    await expect(fallbackField, 'no fallback field before tapping Copy unsaved').toHaveCount(0)

    await assertVisibleAndUncovered('phone notice before tap', [
      ['Copy unsaved', copyBtn],
      ['Later', laterBtn],
      ['Reload', reloadBtn],
    ])

    // Opt-in screenshot only when COPY_UNSAVED_SCREENSHOT is set
    if (process.env.COPY_UNSAVED_SCREENSHOT) {
      await page1.screenshot({ path: process.env.COPY_UNSAVED_SCREENSHOT })
    }

    // Unlit plain Enter neither writes to clipboard nor reloads or closes the notice
    await page1.keyboard.press('Enter')
    await page1.waitForTimeout(200)
    await expect(modal, 'plain unlit Enter leaves notice open').toBeVisible()
    expect(await page1.evaluate(() => window._init_time), 'plain unlit Enter does not reload').toBe(before)
    if (browserName === 'chromium') {
      expect(await page1.evaluate(() => navigator.clipboard.readText()), 'no clipboard write on unlit Enter').toBe(
        'before-tap-sentinel'
      )
    } else {
      expect(
        await page1.evaluate(() => (window as unknown as { __e2e_copied?: unknown[] }).__e2e_copied?.length ?? -1),
        'no clipboard write on unlit Enter'
      ).toBe(0)
    }

    // Change one body while the notice is already open to catch snapshotting at show time
    const liveSecondText = `${secondUnsavedText}\nlive change while notice open`
    await page1.evaluate(text => {
      const it = window.__items.find(i => i.labelText === '#copy_unsaved_note') as unknown as { text: string }
      it.text = text
    }, liveSecondText)

    const expectedBundle = [
      `=== #copy_open_note ===\n${openDraftRaw}`,
      `=== #copy_unsaved_note ===\n${liveSecondText}`,
      `=== top box ===\n${topBoxDraft}`,
    ].join('\n\n')
    expect(expectedBundle.includes('\u200B'), 'expected bundle has no ZWSPs').toBe(false)

    // Case 1: Real tap copies live bundle (without push-only #queue_note), stays open with short status
    await copyBtn.tap()
    await expect(copyStatus, 'copied status is visible in the notice').toBeVisible({ timeout: 5_000 })

    if (browserName === 'chromium') {
      await expect
        .poll(() => page1.evaluate(() => navigator.clipboard.readText()), {
          message: 'clipboard holds live unsaved bundle in list order with open-editor draft and top box',
          timeout: 5_000,
        })
        .toBe(expectedBundle)
    } else {
      const writes = await page1.evaluate(
        () => (window as unknown as { __e2e_copied?: Array<{ text: string; active: boolean | null }> }).__e2e_copied ?? []
      )
      expect(writes.length, 'exactly one clipboard write after tap').toBe(1)
      expect(writes[0]!.text, 'clipboard received live unsaved bundle').toBe(expectedBundle)
      if (writes[0]!.active !== null) expect(writes[0]!.active, 'WebKit tap carried transient user activation').toBe(true)
    }

    expect(expectedBundle, 'push-only already-saved note omitted from copy').not.toContain('#queue_note')
    expect(expectedBundle, 'excluded command secret never enters bundle').not.toContain(fakeSecretArg)
    await expect(copyStatus).toHaveText('Text copied.')
    await expect(fallbackField, 'no fallback textarea on clipboard success').toHaveCount(0)
    await expect(modal, 'notice stays open after tapping Copy unsaved').toBeVisible()
    await expect(page1.locator('.pagehide-note span')).toHaveText('Saving has stopped. Copy edits.')
    expect(await page1.evaluate(() => window._init_time), 'Copy unsaved does not reload').toBe(before)

    // Case 2: Controlled pending write — stale Reload disarmed on non-focusing click, "Copying…" replaces old status,
    // second tap blocked while pending, Later stays usable, and held rejection across Later + reopen is ignored
    await page1.evaluate(() => {
      const w = window as unknown as {
        __e2e_clip?: {
          calls: number
          lastText: string
          mode: 'defer' | 'reject'
          rejectors: Array<(err: unknown) => void>
          resolvers: Array<() => void>
        }
      }
      const state = {
        calls: 0,
        lastText: '',
        mode: 'defer' as 'defer' | 'reject',
        rejectors: [] as Array<(err: unknown) => void>,
        resolvers: [] as Array<() => void>,
      }
      w.__e2e_clip = state
      Object.defineProperty(navigator, 'clipboard', {
        configurable: true,
        value: {
          writeText: (text: string) => {
            state.calls++
            state.lastText = text
            if (state.mode === 'reject') {
              return Promise.reject(new DOMException('Clipboard permission denied', 'NotAllowedError'))
            }
            return new Promise<void>((resolve, reject) => {
              state.resolvers.push(resolve)
              state.rejectors.push(reject)
            })
          },
        },
      })
    })

    // Three Right presses highlight Reload; a non-focusing click on Copy disarms Reload so Enter does not reload
    await page1.keyboard.press('ArrowRight')
    await page1.keyboard.press('ArrowRight')
    await page1.keyboard.press('ArrowRight')
    await expect(modal.locator('.button.extra.lit'), 'three Right presses highlight Reload').toHaveCount(1)

    await copyBtn.dispatchEvent('click')
    await expect(modal.locator('.button.lit'), 'Copy click without focus disarms stale Reload highlight').toHaveCount(0)
    await expect(copyStatus, 'pending retry replaces old status with Copying…').toBeVisible({ timeout: 5_000 })
    await expect(copyStatus).toHaveText('Copying…')
    expect(
      await page1.evaluate(() => (window as unknown as { __e2e_clip: { calls: number } }).__e2e_clip.calls),
      'one clipboard write started'
    ).toBe(1)

    // Plain Enter now does NOT invoke stale Reload and does NOT start a second write
    await page1.keyboard.press('Enter')
    await page1.waitForTimeout(200)
    await expect(modal, 'Enter after Copy click does not trigger stale Reload').toBeVisible()
    expect(await page1.evaluate(() => window._init_time), 'no stale Reload on Enter').toBe(before)
    expect(
      await page1.evaluate(() => (window as unknown as { __e2e_clip: { calls: number } }).__e2e_clip.calls),
      'Enter does not issue a duplicate write'
    ).toBe(1)

    // Second tap while first write is still pending is ignored
    await copyBtn.tap()
    expect(
      await page1.evaluate(() => (window as unknown as { __e2e_clip: { calls: number } }).__e2e_clip.calls),
      'second tap blocked while a write is already pending'
    ).toBe(1)
    await expect(copyStatus).toHaveText('Copying…')

    // Later stays usable while a write is pending; reopening ignores the held rejection from the closed notice
    await laterBtn.click()
    await expect(page1.locator('.background.visible'), 'Later closes notice while write is pending').toBeHidden()
    await reopenBtn.click()
    await expect(modal, 'notice reopens cleanly').toBeVisible({ timeout: 5_000 })
    await expect(copyStatus, 'reopened notice starts with no status').toHaveCount(0)
    await expect(fallbackField, 'reopened notice starts with no fallback field').toHaveCount(0)

    await page1.evaluate(() => {
      const clip = (window as unknown as { __e2e_clip: { rejectors: Array<(err: unknown) => void> } }).__e2e_clip
      clip.rejectors.shift()?.(new DOMException('Late rejection from closed notice', 'NotAllowedError'))
    })
    await page1.waitForTimeout(150)
    await expect(copyStatus, 'late rejection from prior notice ignored after reopen').toHaveCount(0)
    await expect(fallbackField, 'late rejection opens no fallback after reopen').toHaveCount(0)

    // Case 3: Refusal from keyboard — Arrow + Enter, focused Space once, focused Enter once, actual focus & selection,
    // and narrower-width reachability after refusal
    await page1.evaluate(() => {
      const clip = (window as unknown as { __e2e_clip: { calls: number; mode: 'defer' | 'reject' } }).__e2e_clip
      clip.calls = 0
      clip.mode = 'reject'
    })

    const assertFieldFocusedAndSelected = async (stage: string) => {
      const state = await fallbackField.evaluate(el => {
        const ta = el as HTMLTextAreaElement
        return {
          focused: document.activeElement === ta,
          readOnly: ta.readOnly,
          selectedAll: ta.selectionStart === 0 && ta.selectionEnd === ta.value.length && ta.value.length > 0,
        }
      })
      expect(state, `${stage}: product focuses and selects readonly fallback field`).toEqual({
        focused: true,
        readOnly: true,
        selectedAll: true,
      })
    }

    // Arrow to Copy + Enter triggers one write, clears highlight, focuses & selects fallback field
    await page1.keyboard.press('ArrowRight')
    await expect(modal.locator('.button.copy.lit'), 'first ArrowRight highlights Copy unsaved').toHaveCount(1)
    await page1.keyboard.press('Enter')
    await expect(copyStatus, 'refusal status is visible in the notice').toBeVisible({ timeout: 5_000 })
    await expect(copyStatus).toHaveText('Could not copy to the clipboard. Select and copy the text below:')
    await expect(fallbackField, 'fallback selectable field is visible on refusal').toBeVisible({ timeout: 5_000 })
    await expect(fallbackField, 'fallback field holds exact live bundle').toHaveValue(expectedBundle)
    await expect(modal.locator('.button.lit'), 'Copy highlight cleared after activation').toHaveCount(0)
    await assertFieldFocusedAndSelected('arrow + Enter refusal')
    expect(
      await page1.evaluate(() => (window as unknown as { __e2e_clip: { calls: number } }).__e2e_clip.calls),
      'arrow + Enter issued exactly one write'
    ).toBe(1)

    // Plain Enter while fallback field is focused neither retries Copy nor reloads
    await page1.keyboard.press('Enter')
    await page1.waitForTimeout(150)
    expect(
      await page1.evaluate(() => (window as unknown as { __e2e_clip: { calls: number } }).__e2e_clip.calls),
      'Enter in fallback field does not retry Copy'
    ).toBe(1)
    expect(await page1.evaluate(() => window._init_time), 'Enter in fallback field does not reload').toBe(before)

    // Focused Space and focused Enter on Copy button each activate exactly once and re-focus/select the field on refusal
    await copyBtn.focus()
    await page1.keyboard.press('Space')
    await expect
      .poll(() => page1.evaluate(() => (window as unknown as { __e2e_clip: { calls: number } }).__e2e_clip.calls))
      .toBe(2)
    await assertFieldFocusedAndSelected('focused Space refusal')

    await copyBtn.focus()
    await page1.keyboard.press('Enter')
    await expect
      .poll(() => page1.evaluate(() => (window as unknown as { __e2e_clip: { calls: number } }).__e2e_clip.calls))
      .toBe(3)
    await assertFieldFocusedAndSelected('focused Enter refusal')

    // Controls remain reachable inside a narrower phone width (320x568) after refusal
    const narrowViewport = { width: 320, height: 568 }
    await page1.setViewportSize(narrowViewport)
    await assertVisibleAndUncovered(
      'narrow refusal reachability (320x568)',
      [
        ['refusal status', copyStatus],
        ['fallback field', fallbackField],
        ['Copy unsaved', copyBtn],
        ['Later', laterBtn],
        ['Reload', reloadBtn],
      ],
      narrowViewport,
      true
    )
    await page1.setViewportSize(PHONE_VIEWPORT)

    // Later closes the notice and clears the fallback; window._reload still lists both notes and asks before reloading
    await laterBtn.click()
    await expect(page1.locator('.background.visible'), 'notice closes after Later').toBeHidden()
    await expect(page1.locator('textarea.copy-fallback'), 'fallback cleared on close').toHaveCount(0)
    await expect(reopenBtn, 'Review & reload sign stays visible').toBeVisible()

    const reloadPromptResult = page1.evaluate(() => (window as unknown as { _reload: () => Promise<boolean> })._reload())
    await expect(modal, 'window._reload still asks before reloading').toBeVisible({ timeout: 5_000 })
    const reloadList = modal.locator('.unsaved-items')
    await expect(reloadList, 'reload question lists open-editor note').toContainText('#copy_open_note')
    await expect(reloadList, 'reload question lists unsaved note').toContainText('#copy_unsaved_note')
    await modal.locator('.button.cancel', { hasText: /^Cancel$/ }).click()
    expect(await reloadPromptResult, 'cancelled reload request returns false').toBe(false)
    await expect(page1.locator('.background.visible')).toBeHidden()
    expect(await page1.evaluate(() => window._init_time), 'cancelled reload does not reload').toBe(before)

    // Deliberate Reload from the recovery notice reloads cleanly with no browser beforeunload prompt
    await reopenBtn.click()
    await expect(modal).toBeVisible({ timeout: 5_000 })
    const seenDialogs = trackDialogs(page1)
    const loadEv = page1.waitForEvent('load')
    await reloadBtn.click().catch(() => {})
    await loadEv
    await waitForApp(page1)

    expect(seenDialogs, 'no browser beforeunload prompt after deliberate Reload').toEqual([])
    expect(await page1.evaluate(() => window._init_time), 'page reloaded cleanly').toBeGreaterThan(before)
  } finally {
    await context.close()
  }
})
