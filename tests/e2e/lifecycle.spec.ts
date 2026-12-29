import { mkdirSync } from 'fs'
import http from 'http'
import { resolve } from 'path'
import { expect, test, type Page, type Route } from '@playwright/test'
import { SCROLLER_PREF_KEY } from '../../src/scroller_trial.js'
import { focusMindbox, mindbox } from './editor_helpers.js'
import { ADMIN, ALICE, FAKE_GITHUB_TOKEN, adminAuth, customToken, firestore, install, interceptMindItems, laneProjectId, loadAdmin, loadAnonymous, loadUser, secretFor, waitForApp, waitWritesSettled, type TestUser } from './helpers.js'
import { savedId } from './editor_helpers.js'
import { isEmulatorChannel400, timeoutWithWait } from './lifecycle_helpers.js'
import { sanitizeText } from '../../src/console_record.js'
import { WAKE_TRACE_END_MS } from '../../src/wake_trace.js'

// the PAGE-CACHE RESTORE (see src/page_lifecycle.ts and onPageShow in index.svelte): the browser
// fires pagehide when it parks a page in its back/forward cache (a back navigation; on iOS every
// background tab Safari suspends), the Firestore SDK's own pagehide handler runs on its client
// there (on iPhone WebKit and Safari 14-16 a restricted queue where every later operation hangs;
// elsewhere a shutdown() that takes the tab out of the multi-tab protocol), and nothing restarts
// it at pageshow — so the app reloads a restored page, or asks first when an edit is unsaved.
// playwright's chromium runs with the back/forward cache disabled, so the first three rows
// dispatch the restore's own event (a persisted pageshow) on the loaded page: the browser's part
// is the SDK's contract, the app's handler is what they pin; the last row dispatches the pagehide
// itself and witnesses the dead client

// the restore's event, dispatched in-page; the handler's reload destroys the evaluation context
// mid-call, which is expected
const restore = (page: Page) =>
  page
    .evaluate(() => void window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })))
    .catch(() => {})

// a reload is a new visit: the anonymous choice is asked again (see loadAnonymous)
async function reloaded(page: Page) {
  await page.getByText('Stay Anonymous', { exact: true }).click({ timeout: 60_000 })
  await waitForApp(page)
}

// an item's save state by its label: an item exists client-side before its write completes, with
// saving set and savedText empty until the emulator acknowledged the write (onSaveDone)
const saveState = (page: Page, name: string) =>
  page.evaluate(name => {
    const id = window._item(name, true)?.id
    const item = window.__items.find(item => item.id == id)
    return item && { saving: item.saving, savedText: item.savedText }
  }, name)

// deletes a row's item (delete(false) skips the confirm prompt, the suite's convention) and waits
// for the deletion to reach the emulator, since the app's deleteDoc is fire-and-forget
async function deleteSettled(page: Page, name: string) {
  const id = await page.evaluate(name => {
    const item = window._item(name, true)
    const id = item?.saved_id // read first: the handle's getters throw once the item is gone
    item?.delete(false)
    return id
  }, name)
  expect(id, `${name} had been saved`).toBeTruthy()
  await expect.poll(async () => (await firestore().doc(`items/${id}`).get()).exists, { timeout: 30_000 }).toBe(false)
}

// the browser's own dialogs, by type, as they open (a beforeunload discard prompt would be one):
// playwright accepts an unhandled beforeunload dialog itself, which is why no row ever saw one,
// and handles nothing once a listener is attached, so this one accepts them
function dialogs(page: Page): string[] {
  const seen: string[] = []
  page.on('dialog', dialog => {
    seen.push(dialog.type())
    void dialog.accept()
  })
  return seen
}

test('a restored page reloads itself, and the reload notes the restore in its init log', async ({ page }) => {
  await loadAnonymous(page)
  const before = await page.evaluate(() => window._init_time)
  const logs: string[] = []
  page.on('console', msg => logs.push(msg.text()))
  const load = page.waitForEvent('load')
  await restore(page)
  await load
  await reloaded(page)
  expect(await page.evaluate(() => window._init_time), 'a new initialization').toBeGreaterThan(before)
  expect(logs.join('\n')).toMatch(/restored from the page cache/)
  expect(logs.join('\n')).toMatch(/reloaded after a page-cache restore/)
  // the stamp the restored page wrote before reloading, readable on the reloaded page
  expect(await page.evaluate(() => window._restored_reload_at), 'the restore stamp').toBeGreaterThan(0)
  // visible + focus + persisted pageshow dispatched in one evaluation after pagehide: ONE clean reload, no warning
  const before2 = await page.evaluate(() => window._init_time)
  const load2 = page.waitForEvent('load')
  await page
    .evaluate(() => {
      window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true }))
      document.dispatchEvent(new Event('visibilitychange'))
      window.dispatchEvent(new Event('focus'))
      window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }))
    })
    .catch(() => {})
  await load2
  await reloaded(page)
  expect(await page.evaluate(() => window._init_time), 'one clean reload from combined return events').toBeGreaterThan(before2)
})

test('with an unsaved edit the restore asks first, and Reload then reloads', async ({ page }) => {
  await loadAnonymous(page)
  const before = await page.evaluate(() => window._init_time)
  await page.evaluate(() => {
    const item = window.__items[0] as unknown as { text: string }
    item.text += ' (unsaved)'
  })
  await restore(page)
  // the modal's own buttons (the seeded account has an item with a `Reload` link of its own)
  const reload = page.locator('.button.extra', { hasText: /^Reload$/ })
  await expect(reload).toBeVisible()
  await expect(page.locator('.button.cancel', { hasText: /^Later$/ })).toBeVisible()
  await page.keyboard.press('Enter')
  await page.waitForTimeout(200)
  await expect(reload, 'plain Enter does not reload or dismiss persisted restore prompt').toBeVisible()
  expect(await page.evaluate(() => window._init_time), 'no reload while asking').toBe(before)
  const load = page.waitForEvent('load')
  const seen = dialogs(page) // the modal's Reload confirmed the discard: the browser must not ask again
  await reload.click().catch(() => {}) // the confirm reloads on mousedown; the click's tail may find the page gone
  await load
  expect(seen, 'no browser discard prompt after the modal').toEqual([])
  await reloaded(page)
  expect(await page.evaluate(() => window._init_time), 'a new initialization').toBeGreaterThan(before)
})

test('with an open editor holding typed text the restore asks first, and Later keeps the text without a reload', async ({
  page,
}) => {
  await loadAdmin(page)
  const before = await page.evaluate(() => window._init_time)
  // an item of this row's own, brought into view and opened for editing the way a user does (a
  // click on its text), so the typed text lives where the editor puts it — item.editorText, while
  // item.text stays as saved until editing ends — which the restore's unsaved predicate must read
  // (the everyday phone case: type, switch apps, come back)
  const TEXT = '#e2e_restore_typed a note under edit while the tab is away'
  await page.evaluate(text => void window._create(text), TEXT)
  await focusMindbox(page)
  await mindbox(page).pressSequentially('#e2e_restore_typed')
  await expect
    .poll(() => page.evaluate(() => !!window._item('#e2e_restore_typed', true)?.elem), { timeout: 10_000 })
    .toBe(true)
  const id = await page.evaluate(() => window._item('#e2e_restore_typed')!.id)
  // saved before the edit begins, so the only unsaved thing on the page is the typed text (an
  // in-flight save would make the item's text differ from its saved text and mask the editor case)
  await expect
    .poll(
      () =>
        page.evaluate(id => {
          const item = window.__items.find(item => item.id == id)!
          return !item.saving && item.savedText
        }, id),
      { timeout: 30_000 }
    )
    .toBe(TEXT)
  const paragraph = page.locator(`#item-${id} p`).first()
  const box = (await paragraph.boundingBox())!
  await paragraph.click({ position: { x: box.width / 2, y: box.height / 2 } })
  const textarea = page.locator(`#textarea-${id}`)
  await expect(textarea).toBeVisible()
  // typed at the caret (its position is the editor's business; the text's presence is the witness)
  await textarea.pressSequentially(' typed, not yet saved ')
  await expect(textarea).toHaveValue(/typed, not yet saved/)
  await restore(page)
  const later = page.locator('.button.cancel', { hasText: /^Later$/ })
  await expect(later).toBeVisible()
  await expect(page.locator('.button.extra', { hasText: /^Reload$/ })).toBeVisible()
  expect(await page.evaluate(() => window._init_time), 'no reload while asking').toBe(before)
  await later.click()
  await expect(later).toBeHidden()
  const sign = page.locator('.pagehide-note')
  await expect(sign, 'persistent sign shown after original persisted restore prompt Later').toBeVisible()
  await expect(sign.getByRole('button', { name: /^Review & reload$/ })).toBeVisible()
  await expect(textarea, 'the editor is still open').toBeVisible()
  await expect(textarea, 'with the typed text').toHaveValue(/typed, not yet saved/)
  expect(await page.evaluate(() => window._init_time), 'no reload after Later').toBe(before)
  // the row's item, deleted with its editor open (deleteItem takes the item whatever its state)
  await deleteSettled(page, '#e2e_restore_typed')
})

// the DEAD CLIENT itself, under an iPhone UA (the rows above dispatch only the restore's own
// event): playwright's chromium dispatches the pagehide, the handler that runs on it is the SDK's
// real one, and the UA is what selects its restricted branch — isSafari(), `Safari` without
// `Chrome`, plus /(?:Version|Mobile)\/1[456]/, which every iPhone WebKit UA matches through the
// frozen `Mobile/15E148` token. what the row proves: after the pagehide a write never settles and
// nothing says so (no error, no modal), and the reload the restore makes brings a live client
// back at the price the modal names — the write the dead client never sent is gone. what it does
// not prove: that the iPhone fires the pagehide when it suspends a tab (WebKit's side, see
// src/page_lifecycle.ts). the app's own UA switch (isIOS in index.svelte: navigator.platform, or
// `Mac` in the UA plus a touch document) stays off in this touchless desktop chromium, asserted
// in the row, so the steps run the desktop code paths
test.describe('under an iPhone UA', () => {
  test.use({
    userAgent:
      'Mozilla/5.0 (iPhone; CPU iPhone OS 17_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.6 Mobile/15E148 Safari/604.1',
  })

  test('a pagehide leaves the client dead — a write never settles, silently — and the restore brings a live one', async (
    { page },
    testInfo
  ) => {
    const CONTROL = '#e2e_dead_client/control a write that settles on the live client'
    const DEAD = '#e2e_dead_client/dead a write the dead client never sends'
    const AFTER = '#e2e_dead_client/after a write that settles on the reloaded client'
      // the account's external images cannot resolve in this sandbox; served as a 1x1 png so neither
      // their failure nor their one retry (Item.svelte) lands in this row's error list
    await page.route(/^https?:\/\/(?!(?:[\w-]+\.)*localhost|127\.0\.0\.1)/, route =>
      route.request().resourceType() == 'image'
        ? route.fulfill({ status: 200, contentType: 'image/png', body: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII', 'base64') })
        : route.continue(),
    )
    await loadAdmin(page)
    const before = await page.evaluate(() => window._init_time)
    // the app's own UA switch stays off: the steps run the desktop code paths (isIOS's inputs as the
    // app reads them; the UA override leaves navigator.platform and the touchless document the host's)
    expect(
      await page.evaluate(
        () =>
          ['iPad Simulator', 'iPhone Simulator', 'iPod Simulator', 'iPad', 'iPhone', 'iPod'].includes(navigator.platform) ||
          (navigator.userAgent.includes('Mac') && 'ontouchend' in document)
      ),
      'isIOS off'
    ).toBe(false)
    // an emulator 400 on Write/channel RID=rpc plus the route's throwing fetch wrapper makes
    // Closure WebChannel run three same-SID retries: Xc schedules
    // n * (5000 + floor(random() * 10000)) ms for n = 0, 1, 2 (15,000-44,997 ms of scheduled delay
    // plus requests, reopening, handshake and acknowledgement; see vault issue "Lifecycle Dead
    // Client Row Timed Out After A Slow Control Write"); healthy saves still return early
    const SAVE_MS = 60_000
    const saveBudget = timeoutWithWait(testInfo.timeout, 2 * (SAVE_MS - 30_000))
    if (saveBudget > 0) testInfo.setTimeout(saveBudget)
    // the CONTROL: a write that settles first, timed, so the "never settles" below is not a slow
    // emulator: the dead write's wait is derived from what the control needed
    const started = Date.now()
    await page.evaluate(text => void window._create(text), CONTROL)
    await expect.poll(() => saveState(page, '#e2e_dead_client/control'), { timeout: SAVE_MS }).toEqual({
      saving: false,
      savedText: CONTROL,
    })
    const controlMs = Date.now() - started
    // listening before the pagehide: every pageerror and every app/SDK console.error counts; let
    // through only Chromium's exact network-resource 400 diagnostic on the configured Firestore
    // emulator's Listen/Write WebChannel (the emulator occasionally answers 400 on an idle/closed
    // backchannel under full-gate load, logging a browser resource error during a long wait)
    const emulatorHost = process.env.FIRESTORE_EMULATOR_HOST ?? '127.0.0.1:8080'
    const projectId = laneProjectId()
    const errors: string[] = []
    page.on('pageerror', e => errors.push(String(e)))
    page.on('console', msg => {
      if (msg.type() != 'error') return
      const loc = msg.location()
      if (isEmulatorChannel400({ text: msg.text(), location: loc, argsCount: msg.args().length }, { emulatorHost, projectId }))
        return
      errors.push(loc.url ? `${msg.text()} (${loc.url})` : msg.text())
    })
    // the SDK's own pagehide handler runs here: the zombie mark, then (this UA) the restricted queue
    await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true })))
    await page.evaluate(text => void window._create(text), DEAD)
    const waitMs = Math.min(SAVE_MS, Math.max(5_000, 5 * controlMs)) // five times what the control needed up to 12 s, capped at SAVE_MS above 12 s
    // add the derived wait to a finite configured timeout so the rest of the row keeps its original
    // budget (default 180_000 + waitMs after the two save-budget deltas above), and leave an
    // unlimited timeout (0) unlimited (`controlMs` includes `_create` plus the save poll; above
    // 12 s the fivefold comparison is capped at `SAVE_MS` so a slow startup retry costs at most 60 s)
    const nextTimeout = timeoutWithWait(testInfo.timeout, waitMs)
    if (nextTimeout > 0) testInfo.setTimeout(nextTimeout)
    await page.waitForTimeout(waitMs)
    expect(
      await saveState(page, '#e2e_dead_client/dead'),
      `the write never settles (control settled in ${controlMs} ms, waited ${waitMs} ms)`
    ).toEqual({ saving: true, savedText: '' })
    await expect(page.locator('.background.visible'), 'no modal').toBeHidden()
    expect(errors, 'no error').toEqual([])
    // short return without a persisted pageshow and without any lease error: the post-pagehide
    // warning still shows (restricted queue logs no lease line); Later keeps the page alive and
    // leaves the persistent sign visible until the persisted restore below
    const warns: string[] = []
    page.on('console', msg => {
      if (msg.type() == 'warning') warns.push(msg.text())
    })
    await setVisibility(page, 'hidden')
    await setVisibility(page, 'visible', 1_000)
    const warning = page.locator('.background.visible .modal')
    await expect(warning, 'post-pagehide warning shows on short non-persisted return').toBeVisible({ timeout: 5_000 })
    await expect(warning.getByText(/The browser put this window away and brought it back/i)).toBeVisible()
    await expect(warning).toContainText('#e2e_dead_client/dead')
    expect(errors, 'still no error or lease line').toEqual([])
    expect(warns.join('\n')).toMatch(/pagehide return: signal=visible persisted=true after=\d+s branch=restricted/)
    await page.locator('.button.cancel', { hasText: /^Later$/ }).click()
    await expect(page.locator('.background.visible')).toBeHidden()
    const sign = page.locator('.pagehide-note')
    await expect(sign).toBeVisible()
    expect(warns.join('\n')).toMatch(/pagehide return choice: later/)
    // a late persisted pageshow after Later must NOT queue a second dialog or auto-reload
    await restore(page)
    await page.waitForTimeout(250)
    await expect(page.locator('.background.visible'), 'no second modal on late persisted restore').toBeHidden()
    expect(await page.evaluate(() => window._init_time), 'no reload on late persisted restore').toBe(before)
    // deliberate reopen via the persistent sign lists the hung write and reloads cleanly
    await sign.getByRole('button', { name: /^Review & reload$/ }).click()
    const reload = page.locator('.button.extra', { hasText: /^Reload$/ })
    await expect(reload).toBeVisible()
    await expect(page.locator('.background.visible .modal')).toContainText('#e2e_dead_client/dead')
    const load = page.waitForEvent('load')
    const seen = dialogs(page) // the modal's Reload confirmed the discard: the browser must not ask again
    await reload.click().catch(() => {}) // the confirm reloads on mousedown; the click's tail may find the page gone
    await load
    expect(seen, 'no browser discard prompt after the modal').toEqual([])
    await waitForApp(page) // signed in, the reload asks no anonymous choice
    expect(await page.evaluate(() => window._init_time), 'a new initialization').toBeGreaterThan(before)
    // the live client: the write the dead client never sent is gone, the control is there, and a
    // new write settles
    expect(await page.evaluate(() => window._item('#e2e_dead_client/dead', true)), 'the lost write').toBeNull()
    expect(await page.evaluate(() => !!window._item('#e2e_dead_client/control', true)), 'the control').toBe(true)
    await page.evaluate(text => void window._create(text), AFTER)
    await expect.poll(() => saveState(page, '#e2e_dead_client/after'), { timeout: SAVE_MS }).toEqual({
      saving: false,
      savedText: AFTER,
    })
    for (const name of ['#e2e_dead_client/control', '#e2e_dead_client/after']) await deleteSettled(page, name)
  })
})

test('post-pagehide non-persisted return warns over a MindBox draft, ignores Enter, blocks follow-up probe/restore prompts, shows persistent sign, and saves after deliberate Reload', async ({
  page,
}) => {
  await installDeferredFirstInstanceRead(page)
  await loadReturning(page)
  await instanceRecorded(page)
  await waitAllItemsClean(page)
  const CLEAN = '#e2e_clean_probe_item clean saved item'
  await page.evaluate(text => void window._create(text), CLEAN)
  await expect.poll(() => saveState(page, '#e2e_clean_probe_item'), { timeout: 30_000 }).toEqual({
    saving: false,
    savedText: CLEAN,
  })
  const before = await page.evaluate(() => window._init_time)
  let loads = 0
  page.on('load', () => loads++)
  const warns: string[] = []
  page.on('console', msg => {
    if (msg.type() == 'warning') warns.push(msg.text())
  })
  // Spy on item[0].savedText reads to prove ordinary input visits ZERO items
  await page.evaluate(() => {
    const it = window.__items[0] as unknown as Record<string, unknown>
    let val = it.savedText
    ;(window as any).__e2e_saved_reads = 0
    Object.defineProperty(it, 'savedText', {
      configurable: true,
      get: () => {
        ;(window as any).__e2e_saved_reads++
        return val
      },
      set: v => {
        val = v
      },
    })
  })
  const DRAFT = 'draft only in MindBox before pagehide'
  await focusMindbox(page)
  await mindbox(page).pressSequentially(DRAFT)
  await page.evaluate(() => window.dispatchEvent(new Event('focus')))
  expect(await page.evaluate(() => (window as any).__e2e_saved_reads), 'zero item visits on ordinary typing/focus').toBe(0)
  await expect(mindbox(page)).toHaveValue(DRAFT)
  expect(
    await page.evaluate(() =>
      window.__items.every(it => {
        const r = it as unknown as { text?: string; saveTask?: unknown; unackedWrites?: unknown[] }
        return !it.saving && !r.saveTask && !r.unackedWrites?.length && r.text == it.savedText
      })
    ),
    'every existing item is clean with no pending save'
  ).toBe(true)

  // Qualify for the 30-min resume probe AND defer its instance read, then return after pagehide
  await page.evaluate(() => {
    window._probe_timeout_ms = 1_500
    ;(window as any).__e2e_defer_first = true
    window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: false }))
  })
  await setVisibility(page, 'hidden')
  await setVisibility(page, 'visible', 1_830_000)

  const modal = page.locator('.background.visible .modal')
  await expect(modal, 'warning dialog shows on non-persisted return').toBeVisible({ timeout: 5_000 })
  await expect(modal.getByText(/The browser put this window away and brought it back/i)).toBeVisible()
  await expect(modal).toContainText(/top box/i)
  if (process.env.E2E_WARNING_SHOT) await page.screenshot({ path: process.env.E2E_WARNING_SHOT })
  expect(await page.evaluate(() => window._init_time), 'no auto-reload over MindBox draft').toBe(before)
  expect(warns.join('\n')).toMatch(/pagehide return: signal=visible persisted=false after=\d+s branch=shutdown/)
  expect(warns.join('\n')).not.toContain(DRAFT)

  // Enter while warning is open must NOT reload or discard
  await page.keyboard.press('Enter')
  await page.waitForTimeout(250)
  await expect(modal, 'Enter neither reloads nor dismisses warning').toBeVisible()
  expect(await page.evaluate(() => window._init_time), 'Enter did not reload').toBe(before)

  // Later dismisses safely, preserves MindBox draft, shows persistent sign
  await page.locator('.button.cancel', { hasText: /^Later$/ }).click()
  await expect(page.locator('.background.visible')).toBeHidden()
  await expect(mindbox(page), 'Later keeps MindBox draft before Enter').toHaveValue(DRAFT)
  expect(warns.join('\n')).toMatch(/pagehide return choice: later/)
  const sign = page.locator('.pagehide-note')
  await expect(sign, 'persistent sign shown after Later').toBeVisible()
  await expect(sign).toContainText('Saving may have stopped. Copy edits.')
  await expect(page.locator('.sync-sign'), 'recovery notice suppresses passive sync sign after Later').toHaveCount(0)

  // Wait out the hanging resume probe timeout AND dispatch a late persisted pageshow:
  // probe records 'timeout', but ONE question total and NO reload (even on Enter)
  await expect.poll(() => page.evaluate(() => (window._instance.probe as any)?.outcome), { timeout: 6_000 }).toBe('timeout')
  await expect(page.locator('.sync-sign'), 'passive sync sign stays suppressed after probe timeout under recovery').toHaveCount(0)
  await restore(page)
  await page.waitForTimeout(250)
  await expect(page.locator('.background.visible'), 'no second prompt after probe timeout or late restore').toBeHidden()
  await expect(mindbox(page), 'MindBox draft still intact before Enter').toHaveValue(DRAFT)
  await page.keyboard.press('Enter')
  await page.waitForTimeout(200)
  expect(await page.evaluate(() => window._init_time), 'no reload after timeout, late restore, or Enter').toBe(before)
  expect(loads, 'still zero reloads').toBe(0)

  // After Later and another pagehide, ordinary input still causes zero item visits
  await page.evaluate(() => {
    ;(window as any).__e2e_saved_reads = 0
    window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: false }))
    window.dispatchEvent(new Event('focus'))
  })
  await page.keyboard.press('a')
  expect(await page.evaluate(() => (window as any).__e2e_saved_reads), 'zero item visits after Later + second hide').toBe(0)

  // Reopen via persistent sign works from focused keyboard (Space and Enter, without triggering
  // window shortcuts or opening a target item editor) and lists both the reload hold and the exact
  // equal-text pending fixture item freshly
  await page.evaluate(() => {
    const cleanId = window._item('#e2e_clean_probe_item', true)!.id
    const it = window.__items.find(x => x.id == cleanId) as unknown as { saving: boolean }
    it.saving = true // equal-text pending save on the exact fixture item
    ;(window as any)._hold_reload('e2e_missing_hold_id', '#e2e_held_push')
  })
  const signBtn = sign.getByRole('button', { name: /^Review & reload$/ })
  await signBtn.focus()
  await page.keyboard.press('Space')
  await expect(modal, 'Space on focused Review & reload opens dialog').toBeVisible()
  await page.keyboard.press('Enter')
  await page.waitForTimeout(200)
  await expect(modal, 'plain Enter stays inert after Space open').toBeVisible()
  await page.keyboard.press('Escape')
  await expect(page.locator('.background.visible')).toBeHidden()
  await signBtn.focus()
  await page.keyboard.press('Enter')
  await expect(modal, 'Enter on focused Review & reload opens dialog').toBeVisible()
  expect(
    await page.evaluate(() => document.querySelectorAll('.item textarea').length),
    'Enter on focused sign button did not open a target item editor'
  ).toBe(0)
  const listText = await modal.locator('.unsaved-items').innerText()
  expect(listText).toContain('#e2e_held_push (not pushed yet)')
  expect(listText).toContain('#e2e_clean_probe_item (being saved)')

  // Deliberate Reload reloads exactly once and restores a saving client
  const load = page.waitForEvent('load', { timeout: 20_000 })
  await page.locator('.button.extra', { hasText: /^Reload$/ }).click().catch(() => {})
  await load
  await waitForApp(page)
  expect(loads, 'deliberate Reload reloads once').toBe(1)
  expect(await page.evaluate(() => window._init_time), 'fresh initialization after Reload').toBeGreaterThan(before)
  expect(warns.join('\n')).toMatch(/pagehide return choice: reload/)
  await expect(sign, 'persistent sign gone after reload').toBeHidden()

  const SAVED = '#e2e_after_pagehide_reload saved cleanly after deliberate reload'
  await page.evaluate(text => void window._create(text), SAVED)
  await expect.poll(() => saveState(page, '#e2e_after_pagehide_reload'), { timeout: 30_000 }).toEqual({
    saving: false,
    savedText: SAVED,
  })
  for (const name of ['#e2e_clean_probe_item', '#e2e_after_pagehide_reload']) await deleteSettled(page, name)
})

// THE RESUME PROBE (2026-09-30, see src/page_lifecycle.ts and onVisibilityChange in index.svelte):
// the hypothesis that a page suspended without a page-cache park (a home-screen web app on iOS)
// fires no persisted pageshow when it returns, so after a long enough hide the page reads its own
// instance record from the server with a deadline. the three probe rows drive the page's own
// visibility events (document.visibilityState overridden, the hide's length set on the record:
// playwright's chromium never hides the page); the pending-write row is telemetry alone. all on a
// returning personal account (the anonymous account of the admin load
// publishes no instance record, and the probe reads the page's own; a first sign-in's secret
// prompt and the upgrade prompt would sit over the page, see tests/e2e/personal.spec.ts)
const PHRASE = 'correct horse battery staple'

// a hidden document written by ANOTHER client (the bridge's store writes: the app's hidden document
// shape, v0), as tests/e2e/tasks.spec.ts writes them
async function writeHiddenStore(id: string, name: string, item: unknown) {
  const { encryptWithSecret } = await import('../../src/crypto.js')
  const time = Date.now()
  const cipher = await encryptWithSecret(JSON.stringify({ hidden: true, time, attr: null, text: JSON.stringify({ name, item }) }), secretFor(ALICE, PHRASE))
  await firestore().collection('items').doc(id).set({ user: ALICE.uid, time, hidden: true, text: null, attr: null, cipher })
}

async function loadReturning(page: Page) {
  await page.goto('/')
  await page.evaluate(secret => {
    localStorage.setItem('mindpage_secret', secret)
    localStorage.setItem('mindpage_kdf', 'off') // no encryption-upgrade prompt either (the legacy override, as the personal lane's v0 rows)
  }, secretFor(ALICE, PHRASE))
  await loadUser(page, ALICE)
  await waitForApp(page)
}

// the heartbeat's first write (the record the probe reads; a read of a missing record is denied
// by the rules, which the probe reports as an error, never a timeout)
async function instanceRecorded(page: Page): Promise<string> {
  const instanceId = await page.evaluate(() => window._instance_id)
  expect(instanceId, 'signed in').toBeTruthy()
  await expect.poll(async () => (await firestore().doc(`instances/${instanceId}`).get()).exists, { timeout: 30_000 }).toBe(true)
  return instanceId!
}

// Waits until startup hidden-store (`focus`), item saves, and pending Firestore writes settle
// locally (`instanceRecorded` proves server presence only; the client can still await ack)
async function waitForStartupSettled(page: Page): Promise<void> {
  await expect
    .poll(
      () =>
        page.evaluate(
          () =>
            window.__hiddenAuthoritative &&
            window.__hiddenSettled('focus') &&
            window.__items.every(i => i.savedId && !i.saving)
        ),
      { timeout: 15_000 }
    )
    .toBe(true)
  await page.evaluate(() =>
    Promise.race([
      window.firebase.firestore.waitForPendingWrites(window.firebase.firestore.getFirestore(window.firebase)),
      new Promise((_, reject) => setTimeout(() => reject(new Error('timed out waiting for startup writes')), 10_000)),
    ])
  )
}

const instanceRecord = async (instanceId: string) => (await firestore().doc(`instances/${instanceId}`).get()).data() ?? {}

// the page's visibility as the app reads it, then the event; a hide's length is set on the record
// (hidden_time moved back), since nothing here waits real seconds
const setVisibility = (page: Page, state: 'hidden' | 'visible', hiddenForMs = 0) =>
  page.evaluate(
    ({ state, hiddenForMs }) => {
      Object.defineProperty(document, 'visibilityState', { get: () => state, configurable: true })
      if (state == 'visible' && hiddenForMs) window._instance.hidden_time = Date.now() - hiddenForMs
      document.dispatchEvent(new Event('visibilitychange'))
    },
    { state, hiddenForMs },
  )

test('a live page turning visible after a long hide probes, publishes the facts and reloads nothing; a short hide probes nothing', async ({
  page,
}) => {
  await loadReturning(page)
  const before = await page.evaluate(() => window._init_time)
  const instanceId = await instanceRecorded(page)
  const logs: string[] = []
  page.on('console', msg => logs.push(msg.text()))
  await setVisibility(page, 'hidden')
  await setVisibility(page, 'visible', 600_000) // a short hide (ten minutes: a laptop's nap): nothing
  await page.waitForTimeout(500)
  expect(await page.evaluate(() => window._instance.probe), 'no probe after a short hide').toBeNull()
  await setVisibility(page, 'hidden')
  await setVisibility(page, 'visible', 1_860_000) // 31 minutes: a long hide
  // the facts ride the instance record, published at once (the heartbeat restarted by the probe)
  await expect.poll(async () => (await instanceRecord(instanceId)).probe?.outcome, { timeout: 30_000 }).toBe('ok')
  const record = await instanceRecord(instanceId)
  expect(record.probe.hidden_ms).toBeGreaterThanOrEqual(1_860_000)
  expect(record.probe.hidden_ms).toBeLessThan(1_861_000)
  expect(record.probe.ms).toBeGreaterThanOrEqual(0)
  expect(record.sync_time, 'a current server revision received').toBeGreaterThan(0)
  expect(record.hidden_time).toBeGreaterThan(0)
  expect(record.visible_time).toBeGreaterThan(record.hidden_time)
  expect(record.reloaded, 'no recovery reload produced this page').toBeNull()
  expect(await page.evaluate(() => window._init_time), 'no reload').toBe(before)
  await expect(page.locator('.background.visible'), 'no modal').toBeHidden()
  expect(logs.join('\n')).not.toMatch(/resume probe/)
})

test('a resume while offline defers the check, and the online event runs it while the page is visible', async ({
  page,
  context,
}) => {
  await loadReturning(page)
  const instanceId = await instanceRecorded(page)
  await setVisibility(page, 'hidden')
  await context.setOffline(true) // navigator.onLine false, the offline event
  await setVisibility(page, 'visible', 1_890_000)
  await page.waitForTimeout(500)
  expect(await page.evaluate(() => window._instance.probe), 'deferred: no probe offline').toBeNull()
  await context.setOffline(false) // the online event: the deferred check runs now (after the grace)
  await expect.poll(() => page.evaluate(() => (window._instance.probe as any)?.outcome), { timeout: 30_000 }).toBe('ok')
  expect(await page.evaluate(() => (window._instance.probe as any).hidden_ms)).toBeGreaterThanOrEqual(1_890_000)
  await expect.poll(async () => (await instanceRecord(instanceId)).probe?.outcome, { timeout: 30_000 }).toBe('ok')
})

test('a local write pending is no server-sync observation: the sync time waits for the acknowledged revision', async ({
  page,
}) => {
  await loadReturning(page)
  await instanceRecorded(page)
  const t0 = await page.evaluate(() => window._instance.sync_time)
  expect(t0).toBeGreaterThan(0)
  // the write's acknowledgement held back 1.5 s at the network (the Write channel's requests
  // alone: the Listen stream is untouched), while the SDK's local overlay of the pending write
  // arrives at once with fromCache false and hasPendingWrites true (review 0 R3)
  await page.route(/Firestore\/Write\/channel/, async route => {
    if (route.request().method() == 'POST') await new Promise(r => setTimeout(r, 1_500))
    await route.continue()
  })
  const TEXT = '#e2e_sync_time a local write, pending'
  await page.evaluate(text => void window._create(text), TEXT)
  await page.waitForTimeout(400) // the overlay has arrived, the acknowledgement has not
  expect(await page.evaluate(() => window._instance.sync_time), 'unchanged by the overlay').toBe(t0)
  await expect.poll(() => saveState(page, '#e2e_sync_time'), { timeout: 30_000 }).toEqual({ saving: false, savedText: TEXT })
  await expect.poll(() => page.evaluate(() => window._instance.sync_time), 'the acknowledged revision').toBeGreaterThan(t0)
  await page.unroute(/Firestore\/Write\/channel/)
  await deleteSettled(page, '#e2e_sync_time')
})

test.describe('under an iPhone UA', () => {
  test.use({
    userAgent:
      'Mozilla/5.0 (iPhone; CPU iPhone OS 17_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.6 Mobile/15E148 Safari/604.1',
  })

  test('a dead client: an attempt the page hid before its deadline recovers nothing; the next show, its hide short, runs the pending check afresh, which gets no answer and reloads, noting the probe', async ({
    page,
  }) => {
    await installDeferredFirstInstanceRead(page)
    await loadReturning(page)
    const before = await page.evaluate(() => window._init_time)
    await instanceRecorded(page)
    const logs: string[] = []
    page.on('console', msg => logs.push(msg.text()))
    // defer each attempt's instance read rather than firing pagehide (which takes the post-pagehide
    // warning path); a short deadline keeps the stale-attempt and retry timeout fast
    await page.evaluate(() => {
      window._probe_timeout_ms = 2_000
      ;(window as any).__e2e_defer_first = true
    })
    // an attempt invalidated by a hide before its deadline (review 0 R2): no reload, no prompt
    await setVisibility(page, 'hidden')
    await setVisibility(page, 'visible', 1_830_000)
    await expect.poll(() => page.evaluate(() => (window as any).__e2e_first_deferred), { timeout: 5_000 }).toBe(true)
    await setVisibility(page, 'hidden')
    await page.waitForTimeout(3_000) // past the deadline
    expect(await page.evaluate(() => window._init_time), 'no reload from a stale attempt').toBe(before)
    await expect(page.locator('.background.visible'), 'no modal from a stale attempt').toBeHidden()
    expect(await page.evaluate(() => window._instance.probe), 'a stale attempt records nothing').toBeNull()
    // the next show after a SHORT hide (a one-second app switch): the check of the 1830 s hide is
    // still pending (review 1 R4), so a fresh attempt with a fresh deadline runs for it, gets no
    // answer, and the page reloads (nothing is unsaved on this returning account; the dead-client
    // row above covers the prompt over a hung write); the reload destroys the evaluation context
    // mid-call, which is expected
    await page.evaluate(() => {
      ;(window as any).__e2e_first_deferred = false
      ;(window as any).__e2e_defer_first = true
    })
    const load = page.waitForEvent('load', { timeout: 20_000 })
    await setVisibility(page, 'visible', 1_000).catch(() => {})
    await load
    await waitForApp(page) // signed in, the reload asks no anonymous choice
    expect(await page.evaluate(() => window._init_time), 'a new initialization').toBeGreaterThan(before)
    expect(logs.join('\n')).toMatch(/resume probe: no answer in \d+ ms \(hidden 183\d{4} ms\): reloading to resume sync/)
    expect(logs.join('\n')).toMatch(/reloaded after a resume probe got no answer \(the page had been hidden 1830 s/)
    expect(await page.evaluate(() => window._probe_reload_at), 'the probe stamp').toBeGreaterThan(0)
    // the reloaded page's instance record (a new one: a new initialization) says why it reloaded
    const instanceId = await instanceRecorded(page)
    await expect.poll(async () => (await instanceRecord(instanceId)).reloaded?.reason, { timeout: 30_000 }).toBe('probe')
    const record = await instanceRecord(instanceId)
    expect(record.reloaded.hidden_ms).toBeGreaterThanOrEqual(1_830_000)
    expect(record.reloaded.hidden_ms).toBeLessThan(1_831_000)
    expect(record.reloaded.ms).toBeGreaterThanOrEqual(2_000)
  })
})

// THE LIVE SERVER SIGNAL (2026-09-26): `_server_confirmed` is sticky (one current server
// revision applied), so a tab that lost its stream keeps it; `_server_current` follows the
// latest items snapshot instead and drops when the SDK notices the dead stream (it raises a
// metadata-only snapshot from the cache once its online state goes offline, within seconds of
// the first failed request), rising again with the catch-up. item code that writes a store
// from its copies waits for both (the todoer's order save and unsnooze sweep)
test('the live server signal drops while offline and rises with the reconnect; the confirmation stays', async ({ page }) => {
  await loadAnonymous(page)
  await expect.poll(() => page.evaluate(() => [window._server_confirmed, window._server_current]), { timeout: 30_000 }).toEqual([true, true])
  await page.context().setOffline(true)
  try {
    await expect.poll(() => page.evaluate(() => window._server_current), { timeout: 30_000 }).toBe(false)
    expect(await page.evaluate(() => window._server_confirmed), 'the confirmation is sticky').toBe(true)
    await expect(page.locator('.sync-sign'), 'anonymous notebook never shows passive sync sign offline').toHaveCount(0)
  } finally {
    await page.context().setOffline(false)
  }
  await expect.poll(() => page.evaluate(() => window._server_current), { timeout: 60_000 }).toBe(true)
  await expect(page.locator('.sync-sign'), 'anonymous notebook stays silent after reconnect').toHaveCount(0)
})

// a child created by Ctrl+Enter on a unique label (`<label>/0`, editing and focused) and deleted at
// once by Ctrl+Backspace (2026-09-26, the owner's report): the child's textarea blurs while its DOM
// is removed, with its component already paused, and reading the `index` prop there logged
// Svelte's derived_inert warning; and the layout's edit-scroll callback, dispatched while the child
// was focused and run after two animation frames, resolved the deleted id to `items[undefined].id`
// (an uncaught TypeError in a promise). The frames are HELD across the delete so that callback runs
// against the deleted child on purpose, whatever the machine's timing
test('a child created by Ctrl+Enter and deleted at once by Ctrl+Backspace leaves no error and no warning', async ({ page }) => {
  await loadAdmin(page)
  const seen = dialogs(page)
  const errors: string[] = []
  page.on('pageerror', err => errors.push(err.message))
  const warnings: string[] = []
  page.on('console', msg => void (msg.type() == 'warning' && warnings.push(msg.text())))
  const PARENT = '#e2e_parent'
  const CHILD = `${PARENT}/0`
  await page.evaluate(text => void window._create(text), `${PARENT}\nthe parent of a child`)
  await expect.poll(() => savedId(page, PARENT), { timeout: 30_000 }).toBeTruthy()
  // the parent targeted by name, the box blurred (a todoer row click): Ctrl+Enter goes to the window
  await page.evaluate(name => (window as any).MindBox.set(name, { scroll: true }), PARENT)
  await page.waitForTimeout(500)
  await page.evaluate(() => (document.activeElement as HTMLElement)?.blur?.())
  await page.keyboard.press('Control+Enter')
  await expect.poll(() => page.evaluate(child => (document.activeElement as HTMLTextAreaElement)?.value?.startsWith(child) ?? false, CHILD), { timeout: 10_000 }).toBe(true)
  await expect.poll(() => savedId(page, CHILD), { timeout: 30_000 }).toBeTruthy()
  const childId = (await savedId(page, CHILD))!
  await page.waitForTimeout(1000) // the creation's own layouts settle (250 ms retries while editing)
  // hold the animation frames: update_dom (the app's only requestAnimationFrame user) resolves
  // only when they run, so every callback it dispatches from here stays pending
  await page.evaluate(() => {
    const w = window as any
    w.__held = []
    w.__raf = w.requestAnimationFrame
    w.requestAnimationFrame = (cb: FrameRequestCallback) => (w.__held.push(cb), 0)
  })
  // the child grows past the layout threshold: the layout that follows (250 ms after the last edit
  // settles for 500 ms) sees the focused child and dispatches the edit-scroll callback
  await page.keyboard.type('\n'.repeat(20))
  await page.waitForTimeout(1500)
  expect(await page.evaluate(() => (window as any).__held.length), 'a layout dispatched while the child was focused').toBeGreaterThan(0)
  await page.keyboard.press('Control+Backspace') // the delete from the child's own editor
  await expect.poll(() => page.evaluate(child => window._item(child, true)?.id ?? null, CHILD), { timeout: 10_000 }).toBeNull()
  await expect.poll(async () => (await firestore().doc(`items/${childId}`).get()).exists, { timeout: 30_000 }).toBe(false)
  // the held frames run now: the pending callback meets the deleted child
  await page.evaluate(() => {
    const w = window as any
    w.requestAnimationFrame = w.__raf
    for (const cb of w.__held.splice(0)) cb(performance.now())
  })
  await page.waitForTimeout(1000)
  expect(errors, 'no page error').toEqual([])
  expect(warnings.filter(w => w.includes('derived_inert')), 'no inert-derived read').toEqual([])
  expect(await page.evaluate(() => (window as any).MindBox.get().trim()), 'the parent targeted again').toBe(PARENT)
  expect(seen, 'no dialog').toEqual([])
  await deleteSettled(page, PARENT)
})

// THE STARTUP RACE (2026-09-30, the owner's iPhone, read over the tethered inspector): a hidden
// document changed by another client within the first seconds of a launch (the bridge's status
// heartbeat and the task projections rewrite an item's store every few seconds) arrived between
// the first snapshot and the index build; the receipt path's admission read the hidden and the
// visible index before initialization had built them and threw inside the firestore callback,
// and the thrown receipt's authority lease never settled, so no later revision confirmed the
// corpus for that page's lifetime (the pusher, the updater, the sharer and the todoer's writers
// waited for the server-confirmed corpus; a relaunch that saw no early change confirmed). the row
// owns a real item with two hidden stores, stalls the build through the seam on a cached launch
// (the first snapshot from the persistent cache, the confirmation needing a later current receipt)
// and, meanwhile, rewrites one store as the bridge does and turns the other VISIBLE (review 4 R5:
// a cached hidden document's visible modification received during initialization was admitted
// blind and lost until initialization published its raw hidden membership)
test('a server change arriving during initialization neither throws nor blocks the server confirmation', async ({ page }) => {
  await loadReturning(page)
  const NAME = '#e2e_startup_race'
  await page.evaluate(text => void window._create(text), `${NAME} the store owner`)
  await expect.poll(() => savedId(page, NAME), { timeout: 30_000 }).toBeTruthy()
  const ownerId = (await savedId(page, NAME))!
  const STORE_A = 'e2e-startup-race-store-a' // rewritten during the stall, stays hidden
  const STORE_H = 'e2e-startup-race-store-h' // turned visible during the stall
  const UNHIDDEN = '#e2e_startup_race_h'
  await writeHiddenStore(STORE_A, `global_store_${ownerId}`, { beat: 0 })
  await writeHiddenStore(STORE_H, `global_store_e2e_startup_race_h`, { shadow: true })
  await page.waitForTimeout(1_500) // both delivered before the relaunch (the cache holds them)
  const errors: string[] = []
  page.on('pageerror', e => errors.push(String(e)))
  await page.addInitScript(() => void (window._initialize_stall_ms = 2_500))
  try {
    await page.reload() // the first snapshot comes from the persistent cache now
    for (let beat = 1; beat <= 4; beat++) {
      await writeHiddenStore(STORE_A, `global_store_${ownerId}`, { beat }) // lands while the build stalls
      await page.waitForTimeout(200)
    }
    const { encryptWithSecret } = await import('../../src/crypto.js')
    await firestore()
      .collection('items')
      .doc(STORE_H)
      .set({
        user: ALICE.uid,
        time: Date.now(),
        hidden: false,
        text: null,
        attr: null,
        cipher: await encryptWithSecret(JSON.stringify({ text: `${UNHIDDEN} unhidden during initialization`, attr: null }), secretFor(ALICE, PHRASE)),
      })
    await waitForApp(page)
    await expect.poll(() => page.evaluate(() => window._server_confirmed), { timeout: 30_000 }).toBe(true)
    expect(errors, 'no uncaught error in the listener').toEqual([])
    // the same-side rewrites applied: the store holds the last beat
    await expect.poll(() => page.evaluate(name => (window._item(name, true) as any)?.global_store?.beat, NAME), { timeout: 30_000 }).toBe(4)
    // the transition applied on both sides: the visible item exists, the cached wrapper is gone
    await expect.poll(() => page.evaluate(name => window._item(name, true)?.text ?? null, UNHIDDEN), { timeout: 30_000 }).toContain('unhidden during initialization')
    expect(await page.evaluate(() => window._items().filter(item => item.global_store?.shadow).length), 'no item carries the shadow store').toBe(0)
  } finally {
    await firestore().collection('items').doc(STORE_A).delete()
    await firestore().collection('items').doc(STORE_H).delete()
  }
})

// THE UNSAVED ITEMS BY NAME (src/unsaved_list.ts, table-tested; listUnsavedIfKept and reloadOnRequest
// in index.svelte). The browser's own discard box shows its fixed words and tells the page nothing of
// its answer, so the app lists the unsaved items in a dialog of its own once the page was KEPT (after
// its wait, UNSAVED_NOTICE_MS), and in its own reload question. A name is the item's label, else the
// first words of its text: here of the text TYPED into an open editor, which the page shows nowhere as
// markup, so whatever the list makes of it is the list's own doing. The last step dispatches a pagehide
// on the live page (a page that is left gets no list), which ends the page's client as in the dead
// client's row above: the row's items are deleted at the emulator
test("the browser's discard box, cancelled, is followed by the app's list of the unsaved items by name, and the app's own reload question lists them", async ({
  page,
}) => {
  const LABEL = '#e2e_unsaved_named'
  const NAMED = `${LABEL} a note whose text will differ from its saved one`
  const PLAIN = 'e2e unsaved plain words, an item with no name of its own'
  const LOGS = ['#e2e_unsaved_log the first entry', '#e2e_unsaved_log the second entry'] // two items under ONE label
  // each within the name's length (src/unsaved_list.ts, UNSAVED_NAME_MAX), so the list shows it whole
  const HOSTILE = [
    `<img src=x onerror="window.__hit=1"> https://evil.example/b`,
    `[a](https://evil.example/a) ![p](https://evil.example/p)`,
    `<script>window.__hit=1</script> <b>b</b> & "q" 'q' \`c\` #tag`,
  ]
  const QUIET = 400 + 700 // the app's wait before its list, and room after it
  await loadAdmin(page)
  const before = await page.evaluate(() => window._init_time)
  const seen: string[] = [] // the browser's own dialogs, by type: each is dismissed (a discard box: cancelled)
  page.on('dialog', dialog => {
    seen.push(dialog.type())
    void dialog.dismiss()
  })
  const errors: string[] = []
  page.on('pageerror', err => void errors.push(err.message))
  await page.evaluate(texts => texts.forEach(text => void window._create(text)), [NAMED, PLAIN, ...LOGS])
  const records = () =>
    page.evaluate(
      texts =>
        texts.map(text => {
          const item = (window.__items as any[]).find(item => item.text == text)
          return item && !item.saving && item.savedId && item.savedText == text ? ([item.id, item.savedId] as [string, string]) : null
        }),
      [NAMED, PLAIN, ...LOGS]
    )
  await expect.poll(async () => (await records()).every(Boolean), { message: 'the four items saved', timeout: 30_000 }).toBe(true)
  const [[named, namedDoc], [plain, plainDoc], [logA, logADoc], [logB, logBDoc]] = (await records()) as [string, string][]
  // an item without a label of its own is named by its words and the reference that selects it
  const typed = (text: string) => `${text} (id:${plainDoc}) (being edited)`
  try {
    // the named item's text differs from its saved text; the plain one's editor is opened the way a user
    // does (a click on its text) and holds the typed text
    await page.evaluate(id => void ((window.__items as any[]).find(item => item.id == id).text += ' (changed)'), named)
    await focusMindbox(page)
    await mindbox(page).pressSequentially('e2e unsaved plain')
    const paragraph = page.locator(`#item-${plain} p`).first()
    await expect(paragraph).toBeVisible({ timeout: 10_000 })
    const box = (await paragraph.boundingBox())!
    await paragraph.click({ position: { x: box.width / 2, y: box.height / 2 } })
    const textarea = page.locator(`#textarea-${plain}`)
    await expect(textarea).toBeVisible()
    // the page asked for the browser's box as a navigation asks it, with nothing navigating: the page is kept
    const ask = (times = 1) =>
      page.evaluate(times => {
        let answer = ''
        for (let i = 0; i < times; i++) {
          const event = document.createEvent('BeforeUnloadEvent')
          event.initEvent('beforeunload', false, true)
          window.dispatchEvent(event)
          answer = event.returnValue
        }
        return answer
      }, times)
    const modal = page.locator('.modal')
    const list = modal.locator('.unsaved-items')
    const ok = modal.locator('.button.confirm', { hasText: /^OK$/ })
    const rows = async () => (await list.locator('li').allTextContents()).sort()
    const focused = () => page.evaluate(() => document.activeElement?.id ?? null)

    // 1. a kept page lists both items, each with what would be lost of it; a typed text is shown as its
    // characters: no element of its own, no link made of its addresses, nothing run
    for (const text of HOSTILE) {
      await textarea.fill(text)
      expect(await ask(), 'the app asks for the browser\'s box').toBe('Discard unsaved changes?')
      await expect(list, 'the list follows, after the app\'s wait').toBeVisible({ timeout: 10_000 })
      await expect(modal).toContainText('When the page was about to go, 2 items had unsaved changes:')
      expect(await rows(), text).toEqual([`${LABEL} (not saved)`, typed(text)].sort())
      expect(
        await page.evaluate(() => [document.querySelectorAll('.modal a, .modal img, .modal script, .modal b, .modal code').length, (window as any).__hit ?? null]),
        `the typed text as its characters: ${text}`
      ).toEqual([0, null])
      await ok.click()
      await expect(modal).toBeHidden()
      expect(await focused(), 'the editor has the focus back').toBe(`textarea-${plain}`)
    }

    // 1b. what the box was about is taken AT THE ASK: an item that is saved before the list shows is still
    // named, as it was then (its text is the saved one again by the time the app's wait is over)
    await textarea.fill('typed while another item settles')
    await page.evaluate(id => {
      const event = document.createEvent('BeforeUnloadEvent')
      event.initEvent('beforeunload', false, true)
      window.dispatchEvent(event)
      const item = (window.__items as any[]).find(item => item.id == id)
      item.__changed = item.text
      item.text = item.savedText
    }, named)
    await expect(list).toBeVisible({ timeout: 10_000 })
    expect(await rows(), 'the list as it was at the ask').toEqual([`${LABEL} (not saved)`, typed('typed while another item settles')].sort())
    await ok.click()
    await expect(modal).toBeHidden()
    await page.evaluate(id => void ((item: any) => (item.text = item.__changed))((window.__items as any[]).find(item => item.id == id)), named)

    // 1c. two items under one label are told apart: each by its own words and its own reference
    await page.evaluate(ids => ids.forEach(id => void ((window.__items as any[]).find(item => item.id == id).text += ' (changed)')), [logA, logB])
    expect(await ask()).toBe('Discard unsaved changes?')
    await expect(list).toBeVisible({ timeout: 10_000 })
    await expect(modal).toContainText('4 items had unsaved changes:')
    expect(await rows(), 'each entry of the log by its words and its reference').toEqual(
      [
        `${LABEL} (not saved)`,
        typed('typed while another item settles'),
        `${LOGS[0]} (changed) (id:${logADoc}) (not saved)`,
        `${LOGS[1]} (changed) (id:${logBDoc}) (not saved)`,
      ].sort()
    )
    await ok.click()
    await expect(modal).toBeHidden()
    await page.evaluate(ids => ids.forEach(id => void ((item: any) => (item.text = item.savedText))((window.__items as any[]).find(item => item.id == id))), [logA, logB])

    // 2. one list for a burst of asks (each ask starts the one wait anew; and a list that is up keeps a
    // second one away, step 3)
    expect(await ask(3)).toBe('Discard unsaved changes?')
    await expect(list).toBeVisible({ timeout: 10_000 })
    await ok.click()
    await expect(modal).toBeHidden()
    await page.waitForTimeout(QUIET)
    await expect(modal, 'no second list').toBeHidden()

    // 3. no list for an ask while another dialog of the app is up: not over it, and not after it either
    // (the app shows a dialog asked for under another one once that one is closed)
    await page.evaluate(() => void (window as any)._modal('another dialog', { confirm: 'Fine' }))
    await expect(modal).toContainText('another dialog')
    expect(await ask()).toBe('Discard unsaved changes?')
    await page.waitForTimeout(QUIET)
    await expect(modal, 'the other dialog stands').toContainText('another dialog')
    await modal.locator('.button.confirm', { hasText: /^Fine$/ }).click()
    await expect(modal, 'no list follows the other dialog').toBeHidden()
    await page.waitForTimeout(QUIET)
    await expect(modal, 'no list follows the other dialog, also after the wait').toBeHidden()

    // 4. the browser's REAL box, cancelled (the listener above dismisses it): the page stays and lists
    await textarea.fill('typed for the real box')
    await page.evaluate(() => void setTimeout(() => location.reload()))
    await expect(list, 'the list after the real box was cancelled').toBeVisible({ timeout: 10_000 })
    expect([seen, await page.evaluate(() => window._init_time)], 'one discard box of the browser, and no reload').toEqual([['beforeunload'], before])
    expect(await rows()).toEqual([`${LABEL} (not saved)`, typed('typed for the real box')].sort())
    await ok.click()
    await expect(modal).toBeHidden()

    // 5. the app's own reload question lists them under its words; cancelled, the page stays
    const answer = page.evaluate(() => (window as any)._reload() as Promise<boolean>)
    await expect(modal).toContainText('Reload and discard unsaved changes?')
    expect(await rows()).toEqual([`${LABEL} (not saved)`, typed('typed for the real box')].sort())
    await modal.locator('.button.cancel', { hasText: /^Cancel$/ }).click()
    expect(await answer, 'cancelled: no reload').toBe(false)
    await expect(modal).toBeHidden()
    expect([seen, await page.evaluate(() => window._init_time)], 'no further box of the browser, and no reload').toEqual([['beforeunload'], before])

    // 6. a page that is left gets no list: the pagehide drops the wait, also after two asks (each ask
    // starts the one wait anew, so that none is left behind for the pagehide to miss). The last step:
    // see above
    await page.evaluate(() => {
      for (let i = 0; i < 2; i++) {
        const event = document.createEvent('BeforeUnloadEvent')
        event.initEvent('beforeunload', false, true)
        window.dispatchEvent(event)
      }
      window.dispatchEvent(new PageTransitionEvent('pagehide'))
    })
    await page.waitForTimeout(QUIET)
    await expect(modal, 'no list on a page that was left').toBeHidden() // (the dialog's last content stays in the document, hidden)
    expect(errors, 'no uncaught error').toEqual([])
  } finally {
    for (const doc of [namedDoc, plainDoc, logADoc, logBDoc]) await firestore().collection('items').doc(doc).delete()
  }
})

// RELOAD HOLDS (window._hold_reload in index.svelte, pushing state in src/unsaved_list.ts): while a
// hold stands (taken here by the test standing in for #pusher), beforeunload answers with "Leave with
// pushes pending?" and the kept page shows the pending pushes; window._reload() asks before reloading
// with the same list; mixed lists show each held item that is also unsaved once; and once every hold
// is released and nothing is unsaved, beforeunload stays quiet and window._reload() reloads at once
test('reload holds ask on beforeunload and window._reload(), show markup as text, deduplicate with unsaved items, and release cleanly', async ({
  page,
}) => {
  const HELD_LABEL = '#e2e_hold_saved'
  const OTHER_LABEL = '#e2e_hold_other'
  const HELD_TEXT = `${HELD_LABEL} a saved item with a pending push`
  const OTHER_TEXT = `${OTHER_LABEL} another saved item`
  const GONE_NAME = '<img src=x onerror="window.__hit=1"> <b>gone</b> https://evil.example/a'
  await loadAdmin(page)
  const before = await page.evaluate(() => window._init_time)
  const seen: string[] = []
  page.on('dialog', dialog => {
    seen.push(dialog.type())
    void dialog.dismiss()
  })
  const errors: string[] = []
  page.on('pageerror', err => void errors.push(err.message))
  await page.evaluate(texts => texts.forEach(text => void window._create(text)), [HELD_TEXT, OTHER_TEXT])
  const records = () =>
    page.evaluate(
      texts =>
        texts.map(text => {
          const item = (window.__items as any[]).find(item => item.text == text)
          return item && !item.saving && item.savedId && item.savedText == text ? ([item.id, item.savedId] as [string, string]) : null
        }),
      [HELD_TEXT, OTHER_TEXT]
    )
  await expect.poll(async () => (await records()).every(Boolean), { message: 'the two items saved', timeout: 30_000 }).toBe(true)
  const [[heldId, heldDoc], [otherId, otherDoc]] = (await records()) as [string, string][]
  const ask = () =>
    page.evaluate(() => {
      const event = document.createEvent('BeforeUnloadEvent')
      event.initEvent('beforeunload', false, true)
      window.dispatchEvent(event)
      return event.returnValue
    })
  const modal = page.locator('.modal')
  const list = modal.locator('.unsaved-items')
  const ok = modal.locator('.button.confirm', { hasText: /^OK$/ })
  const rows = async () => (await list.locator('li').allTextContents()).sort()
  try {
    expect(await page.evaluate(() => typeof (window as any)._hold_reload), 'the app exposes window._hold_reload').toBe('function')
    // take two holds on the saved item (must appear once) and one on a gone id whose name has markup
    await page.evaluate(
      ([id, gone]) => {
        const hold = (window as any)._hold_reload
        ;(window as any).__e2e_holds = [hold(id, 'fallback-ignored'), hold(id, 'duplicate-ignored'), hold('e2e_missing_item_id', gone)]
      },
      [heldId, GONE_NAME] as const
    )

    // 1. pushes only: beforeunload asks "Leave with pushes pending?" and the kept page shows both names
    expect(await ask(), 'beforeunload asks for pending pushes').toBe('Leave with pushes pending?')
    await expect(list, 'the kept-page notice lists the pending pushes').toBeVisible({ timeout: 10_000 })
    await expect(modal).toContainText('When the page was about to go, 2 pushes were pending:')
    expect(await rows(), 'both held items listed once each as not pushed yet').toEqual(
      [`${HELD_LABEL} (not pushed yet)`, `${GONE_NAME} (not pushed yet)`].sort()
    )
    expect(
      await page.evaluate(() => [document.querySelectorAll('.modal a, .modal img, .modal script, .modal b, .modal code').length, (window as any).__hit ?? null]),
      'markup and address in a hold name are shown as characters'
    ).toEqual([0, null])
    await ok.click()
    await expect(modal).toBeHidden()

    // 2. releasing the first token of the saved item twice leaves its sibling token standing;
    // window._reload() still asks "Reload with 2 pushes pending?" with the same list, and Cancel keeps the page
    await page.evaluate(() => {
      const holds = (window as any).__e2e_holds as (() => void)[]
      holds[0]()
      holds[0]() // releasing twice is harmless and must not release the second token for the same item
    })
    const firstReload = page.evaluate(() => (window as any)._reload() as Promise<boolean>)
    await expect(modal).toContainText('Reload with 2 pushes pending?')
    expect(await rows(), 'saved item stays listed under its second token').toEqual(
      [`${HELD_LABEL} (not pushed yet)`, `${GONE_NAME} (not pushed yet)`].sort()
    )
    await modal.locator('.button.cancel', { hasText: /^Cancel$/ }).click()
    expect(await firstReload, 'cancelled reload keeps the page').toBe(false)
    await expect(modal).toBeHidden()
    expect(await page.evaluate(() => window._init_time), 'page did not reload').toBe(before)

    // 3. mixed: make both the held item and the other item unsaved; the held item that is also unsaved is listed once
    await page.evaluate(
      ids => ids.forEach(id => void ((window.__items as any[]).find(item => item.id == id).text += ' (changed)')),
      [heldId, otherId]
    )
    expect(await ask(), 'beforeunload uses the unsaved string when text is unsaved').toBe('Discard unsaved changes?')
    await expect(list).toBeVisible({ timeout: 10_000 })
    await expect(modal).toContainText('When the page was about to go, 3 items had unsaved changes or pending pushes:')
    expect(await rows(), 'mixed list names the held+unsaved item once').toEqual(
      [`${HELD_LABEL} (not saved)`, `${OTHER_LABEL} (not saved)`, `${GONE_NAME} (not pushed yet)`].sort()
    )
    await ok.click()
    await expect(modal).toBeHidden()

    const mixedReload = page.evaluate(() => (window as any)._reload() as Promise<boolean>)
    await expect(modal).toContainText('Reload and discard unsaved changes?')
    expect(await rows()).toEqual(
      [`${HELD_LABEL} (not saved)`, `${OTHER_LABEL} (not saved)`, `${GONE_NAME} (not pushed yet)`].sort()
    )
    await modal.locator('.button.cancel', { hasText: /^Cancel$/ }).click()
    expect(await mixedReload, 'cancelled mixed reload keeps the page').toBe(false)
    await expect(modal).toBeHidden()

    // 4. restore unsaved texts and release the remaining holds: beforeunload stays quiet and
    // window._reload() reloads at once
    await page.evaluate(
      ids => {
        for (const id of ids) {
          const item = (window.__items as any[]).find(item => item.id == id)
          item.text = item.savedText
        }
        const holds = (window as any).__e2e_holds as (() => void)[]
        holds[1]()
        holds[2]()
      },
      [heldId, otherId]
    )
    expect(await ask(), 'beforeunload is not answered once all holds are released').toBe('')
    await page.evaluate(() => void setTimeout(() => void (window as any)._reload()))
    await expect
      .poll(() => page.evaluate(since => window._init_time > since, before).catch(() => false), {
        message: 'window._reload() reloaded at once',
        timeout: 30_000,
      })
      .toBe(true)
    await waitForApp(page)
    expect([seen, errors], 'no browser dialog and no uncaught error').toEqual([[], []])
  } finally {
    for (const doc of [heldDoc, otherDoc]) await firestore().collection('items').doc(doc).delete()
  }
})

// THE RELOAD LOADING OVERLAY (reloadPage in index.svelte): whenever the app itself starts a reload
// without a browser beforeunload prompt standing in front of it, the loading overlay shows over the
// dimmed page (visible and translucent, with its spinner) until the new document arrives — and
// clears itself by a 20 s fail-safe if the navigation fails and the old page stays. While a
// main-frame navigation request is held, protocol evaluations wait and WebKit pauses
// requestAnimationFrame, whereas the page's short setInterval and page.exposeFunction binding keep
// running in both Chromium and WebKit; the row observes the live overlay DOM state through that
// binding while the document request is held, then verifies both completion and failure
test('an app-started reload shows the translucent loading overlay while waiting and clears it if the reload fails', async ({
  page,
}) => {
  type OverlaySample = {
    initTime: number | undefined
    visible: boolean
    translucent: boolean
    display: string
    bg: string
    spinner: boolean
    items: number
    modalVisible: boolean
  }
  const errors: string[] = []
  page.on('pageerror', err => void errors.push(err.message))
  let latestSample: OverlaySample | null = null
  let sampleSeq = 0
  let sampleWaiter: (() => void) | null = null
  await page.exposeFunction('__e2e_reload_overlay_sample', (sample: OverlaySample) => {
    latestSample = sample
    sampleSeq++
    sampleWaiter?.()
  })

  const watchOverlay = () =>
    page.evaluate(() => {
      const w = window as unknown as {
        __e2e_reload_overlay_sample: (sample: OverlaySample) => void
        __e2e_overlay_timer?: ReturnType<typeof setInterval>
      }
      if (w.__e2e_overlay_timer !== undefined) return
      const report = () => {
        const el = document.querySelector('#sapper > .loading')
        const cs = el ? getComputedStyle(el) : null
        w.__e2e_reload_overlay_sample({
          initTime: window._init_time,
          visible: !!el?.classList.contains('visible'),
          translucent: !!el?.classList.contains('translucent'),
          display: cs?.display ?? '',
          bg: cs?.backgroundColor ?? '',
          spinner: !!el?.querySelector('div'),
          items: document.querySelectorAll('.super-container').length,
          modalVisible: !!document.querySelector('.background.visible'),
        })
      }
      report()
      w.__e2e_overlay_timer = setInterval(report, 25)
    })

  const stopWatchingOverlay = () =>
    page.evaluate(() => {
      const w = window as unknown as { __e2e_overlay_timer?: ReturnType<typeof setInterval> }
      if (w.__e2e_overlay_timer !== undefined) {
        clearInterval(w.__e2e_overlay_timer)
        delete w.__e2e_overlay_timer
      }
    })

  const sampleAfterHold = async () => {
    const seqAtHold = sampleSeq
    await new Promise<void>((resolve, reject) => {
      const deadline = setTimeout(() => {
        sampleWaiter = null
        reject(new Error('timed out waiting for overlay sample while reload request was held'))
      }, 10_000)
      const check = () => {
        if (sampleSeq >= seqAtHold + 2) {
          clearTimeout(deadline)
          sampleWaiter = null
          resolve()
        }
      }
      sampleWaiter = check
      check()
    })
    return latestSample!
  }

  let activeHold: { release: () => Promise<void> } | null = null
  const releaseActiveHold = async () => {
    const h = activeHold
    activeHold = null
    await h?.release()
  }
  const armDocumentHold = async () => {
    const target = page.url().split('#')[0]
    const match = (u: URL) => u.href.split('#')[0] == target
    let hit!: () => void
    let fail!: (err: Error) => void
    const held = new Promise<void>((resolve, reject) => {
      hit = resolve
      fail = reject
    })
    const deadline = setTimeout(() => fail(new Error('timed out waiting for reload document request')), 10_000)
    held.catch(() => {})
    let settle!: (action: 'continue' | 'abort') => void
    const decision = new Promise<'continue' | 'abort'>(r => (settle = r))
    let handlerDone!: () => void
    const settled = new Promise<void>(r => (handlerDone = r))
    let intercepted = false
    let finished = false
    const handler = async (route: Route) => {
      if (!route.request().isNavigationRequest() || intercepted) {
        await route.continue()
        return
      }
      intercepted = true
      clearTimeout(deadline)
      hit()
      const action = await decision
      if (action == 'abort') await route.abort('aborted').catch(() => {})
      else await route.continue().catch(() => {})
      await page.unroute(match, handler).catch(() => {})
      handlerDone()
    }
    await page.route(match, handler)
    const finish = async (action: 'continue' | 'abort') => {
      clearTimeout(deadline)
      if (!finished) {
        finished = true
        settle(action)
      }
      if (intercepted) await settled
      else await page.unroute(match, handler).catch(() => {})
    }
    const hold = { held, release: () => finish('continue'), abort: () => finish('abort') }
    activeHold = hold
    return hold
  }

  // one-shot read of the overlay's classes (never retried, so a stuck overlay cannot wait out the 20 s fail-safe)
  const overlayClasses = () =>
    page.evaluate(() => {
      const el = document.querySelector('#sapper > .loading')
      return { visible: !!el?.classList.contains('visible'), translucent: !!el?.classList.contains('translucent') }
    })

  const assertOverlayHeld = (sample: OverlaySample, expectedInitTime: number, label: string) => {
    expect(sample.visible, `${label}: loading overlay is visible while reload is held`).toBe(true)
    expect(sample.translucent, `${label}: loading overlay is translucent while reload is held`).toBe(true)
    expect(sample.display, `${label}: loading overlay is displayed`).toBe('flex')
    expect(sample.bg, `${label}: loading overlay dims the page`).toBe('rgba(17, 17, 17, 0.75)')
    expect(sample.spinner, `${label}: loading overlay renders its spinner`).toBe(true)
    expect(sample.initTime, `${label}: old page is still there while reload is held`).toBe(expectedInitTime)
    expect(sample.items, `${label}: old page items remain in the DOM behind the overlay`).toBeGreaterThan(0)
  }

  const modal = page.locator('.modal')

  try {
    await loadAnonymous(page)

    // 1. window._reload() on a clean page: translucent overlay shows while document request is held,
    // and disappears after the new page loads
    let before = await page.evaluate(() => window._init_time)
    await watchOverlay()
    let hold = await armDocumentHold()
    // do not await evaluate before hold.held: a fast reload can enter pending-navigation before CDP replies
    let trigger = page.evaluate(() => void setTimeout(() => void (window as any)._reload())).catch(() => {})
    await hold.held
    assertOverlayHeld(await sampleAfterHold(), before, 'window._reload()')
    let load = page.waitForEvent('load')
    await hold.release()
    activeHold = null
    await trigger
    await load
    await reloaded(page)
    expect(await page.evaluate(() => window._init_time), 'window._reload() loaded a new page').toBeGreaterThan(before)
    expect(await overlayClasses(), 'overlay clears after window._reload()').toEqual({ visible: false, translucent: false })

    // 2. the /_reload command: same behavior
    before = await page.evaluate(() => window._init_time)
    await watchOverlay()
    hold = await armDocumentHold()
    trigger = page.evaluate(() => void setTimeout(() => void window._create('/_reload', { command: true }))).catch(() => {})
    await hold.held
    assertOverlayHeld(await sampleAfterHold(), before, '/_reload')
    load = page.waitForEvent('load')
    await hold.release()
    activeHold = null
    await trigger
    await load
    await reloaded(page)
    expect(await page.evaluate(() => window._init_time), '/_reload loaded a new page').toBeGreaterThan(before)
    expect(await overlayClasses(), 'overlay clears after /_reload').toEqual({ visible: false, translucent: false })

    // 3. with an unsaved edit: (a) /_reload asks in the app's modal (through reloadOnRequest) with
    // no native beforeunload dialog and no overlay, and Cancel keeps the page;
    // (b) window._reload() asks in the app's modal first with no overlay behind it, and shows the
    // overlay once Reload is confirmed
    before = await page.evaluate(() => window._init_time)
    await page.evaluate(() => {
      const item = window.__items[0] as unknown as { text: string }
      item.text += ' (unsaved)'
    })
    const seenDialogs: string[] = []
    const onDialog = (dialog: { type: () => string; dismiss: () => Promise<void> }) => {
      seenDialogs.push(dialog.type())
      void dialog.dismiss()
    }
    page.on('dialog', onDialog)
    await page.evaluate(() => void setTimeout(() => void window._create('/_reload', { command: true })))
    await expect(modal, '/_reload asks in the app modal on unsaved edit').toContainText('Reload and discard unsaved changes?', {
      timeout: 10_000,
    })
    await expect(modal.locator('.unsaved-items'), '/_reload modal lists the unsaved item').toBeVisible({ timeout: 5_000 })
    expect(await overlayClasses(), 'no overlay behind /_reload modal on unsaved edit').toEqual({ visible: false, translucent: false })
    await modal.locator('.button.cancel', { hasText: /^Cancel$/ }).click()
    await expect(modal).toBeHidden()
    page.off('dialog', onDialog)
    expect([seenDialogs, await page.evaluate(() => window._init_time)], '/_reload kept the page via app Cancel with no native dialog').toEqual([
      [],
      before,
    ])
    expect(await overlayClasses(), 'no overlay after cancelled /_reload').toEqual({ visible: false, translucent: false })

    const reloadPrompt = page.evaluate(() => (window as any)._reload() as Promise<boolean>)
    await expect(modal, 'window._reload() asks first on unsaved edit').toContainText('Reload and discard unsaved changes?')
    expect(await overlayClasses(), 'no overlay stands behind the reload question').toEqual({ visible: false, translucent: false })
    // install the controlled clock (unpaused) before the reload so step 4 starts with it active
    await page.clock.install()
    await watchOverlay()
    hold = await armDocumentHold()
    const confirmReload = modal.locator('.button.confirm', { hasText: /^Reload$/ })
    const clickReload = confirmReload.click().catch(() => {})
    await hold.held
    const confirmedSample = await sampleAfterHold()
    assertOverlayHeld(confirmedSample, before, 'confirmed window._reload()')
    expect(confirmedSample.modalVisible, 'confirmation modal closed before reload waited').toBe(false)
    load = page.waitForEvent('load')
    await hold.release()
    activeHold = null
    await clickReload
    await reloadPrompt.catch(() => {})
    await load
    await reloaded(page)
    expect(await page.evaluate(() => window._init_time), 'confirmed window._reload() loaded a new page').toBeGreaterThan(before)

    // 4. navigation fails (aborted document request): old page stays, the 20 s fail-safe clears
    // the overlay under the controlled clock without waiting in real time, and beforeunload
    // protects the rescued page again once the bypass resets
    before = await page.evaluate(() => window._init_time)
    await watchOverlay()
    hold = await armDocumentHold()
    trigger = page.evaluate(() => void setTimeout(() => void (window as any)._reload())).catch(() => {})
    await hold.held
    assertOverlayHeld(await sampleAfterHold(), before, 'aborted window._reload()')
    await hold.abort()
    activeHold = null
    await trigger
    // wait for Chromium to finish aborting the navigation and unblock renderer evaluation
    await expect.poll(() => page.evaluate(() => window._init_time), { timeout: 10_000 }).toBe(before)
    await stopWatchingOverlay()
    expect(await overlayClasses(), 'overlay stays up right after the navigation aborts').toEqual({ visible: true, translucent: true })
    await page.clock.fastForward(15_000)
    expect(await overlayClasses(), 'overlay still stands before the 20 s fail-safe').toEqual({ visible: true, translucent: true })
    await page.clock.fastForward(6_000)
    expect(await overlayClasses(), 'overlay clears once the 20 s fail-safe fires').toEqual({ visible: false, translucent: false })
    expect(await page.evaluate(() => window._init_time), 'old page is still there after the fail-safe').toBe(before)
    const beforeUnloadAfterAbort = await page.evaluate(() => {
      const release = (window as any)._hold_reload('after-abort', 'after-abort')
      try {
        const event = document.createEvent('BeforeUnloadEvent')
        event.initEvent('beforeunload', false, true)
        window.dispatchEvent(event)
        return event.returnValue
      } finally {
        release()
      }
    })
    expect(beforeUnloadAfterAbort, 'beforeunload protects the rescued page again after the fail-safe').toBe('Leave with pushes pending?')
    expect(errors, 'no uncaught page error').toEqual([])
  } finally {
    await releaseActiveHold()
    await stopWatchingOverlay().catch(() => {})
  }
})

// THE QUESTION BEFORE A LARGE WRITE INTO AN ITEM (Item.write: "Write N characters ... into ...?") stands at 512 KB
// since 2026-11-30 (the owner: "let's double the item size limit (that todoer now exceeds)"): an installed item's
// update is such a write, and the todoer's text, about 347,000 characters, was asked about at every update while
// the line stood at 256 KB. A text of the old line's length and one a character under the new line are written
// without a question; one AT the line is asked about, and a refusal writes nothing. The new line is the WHOLE-ITEM
// write's alone: a typed block's write (the default type is a Run's output, which an asynchronous Run writes through
// this same function) is asked about at 256 KB as before
test('a write of 256 KB into an item is not asked about; one of 512 KB asks first, and a refusal writes nothing', async ({ page }) => {
  await loadAdmin(page)
  const asked: string[] = []
  page.on('dialog', dialog => {
    asked.push(`${dialog.type()}: ${dialog.message()}`)
    void (dialog.type() == 'beforeunload' ? dialog.accept() : dialog.dismiss())
  })
  const BIG = '#e2e_big_write'
  await page.evaluate(text => void window._create(text), `${BIG}\na small item`)
  await expect.poll(() => savedId(page, BIG), { timeout: 30_000 }).toBeTruthy()
  // a text of exactly `length` characters under the item's label, in short lines, ending in a letter; what the
  // write answered, and whether the item then holds that text or the one it held before
  const write = (length: number) =>
    page.evaluate(
      ([name, length]) => {
        const item = window._item(name, true)!
        const before = item.text
        const head = `${name}\n`
        const text = head + ('x'.repeat(63) + '\n').repeat(Math.ceil(length / 64)).slice(0, length - head.length - 1) + 'x'
        const accepted = item.write(text, '')
        return [text.length, accepted, item.text === text ? 'written' : item.text === before ? 'as before' : 'other']
      },
      [BIG, length] as const
    )
  expect(await write(256 * 1024), '256 KB, where the line stood: written, nothing asked').toEqual([262144, true, 'written'])
  expect(await write(512 * 1024 - 1), 'one character under 512 KB: written, nothing asked').toEqual([524287, true, 'written'])
  expect(asked, 'no question so far').toEqual([])
  expect(await write(512 * 1024), '512 KB: asked first, and the refusal writes nothing').toEqual([524288, false, 'as before'])
  expect(asked, 'the one question, with the size and the item').toEqual([`confirm: Write 524288 characters (type '') into ${BIG}?`])
  // a block's write of 256 KB, with the default type: asked about as before, and the refusal writes nothing
  expect(
    await page.evaluate(
      ([name, length]) => {
        const item = window._item(name, true)!
        const before = item.text
        return [item.write('y'.repeat(length)), item.text === before]
      },
      [BIG, 256 * 1024] as const
    ),
    "a block's write of 256 KB: refused at its question, the item as it was"
  ).toEqual([false, true])
  expect(asked.slice(1), "the block's own question, at the old line").toEqual([`confirm: Write 262144 characters (type '_output') into ${BIG}?`])
  await deleteSettled(page, BIG)
})

// THE WAKE NUDGE (2026-12-14, see src/page_lifecycle.ts and nudgeWake in index.svelte):
// after a hide of at least 20 s while online and signed in, the page reads its own instance record
// from the server (`getDocFromServer`) and, if still unsettled after 3 s, restarts Firestore's
// streams via a synthetic window `online` event (BrowserConnectivityMonitor -> restartNetwork,
// guarded against our own onOnline). Never reloads, never prompts, never shows UI.

async function writeAliceItem(id: string, text: string) {
  const { encryptWithSecret } = await import('../../src/crypto.js')
  const time = Date.now()
  const cipher = await encryptWithSecret(JSON.stringify({ time, attr: null, text }), secretFor(ALICE, PHRASE))
  await firestore().collection('items').doc(id).set({ user: ALICE.uid, time, text: null, attr: null, cipher })
}

function completeFramesEnd(text: string): number {
  let pos = 0
  while (pos < text.length) {
    const nl = text.indexOf('\n', pos)
    if (nl === -1) break
    const len = Number(text.slice(pos, nl))
    if (!Number.isFinite(len) || len < 0 || nl + 1 + len > text.length) break
    pos = nl + 1 + len
  }
  return pos
}

function parseWebChannelPayloads(postData: string | null): Record<string, any>[] {
  if (!postData) return []
  const out: Record<string, any>[] = []
  for (const [k, v] of new URLSearchParams(postData)) {
    if (!k.endsWith('___data__')) continue
    try {
      out.push(JSON.parse(v))
    } catch {}
  }
  return out
}

// Holds a loaded Listen WebChannel's open backchannel GET without bytes and blocks every later
// request of that channel (same SID), with no `offline` or `online` event, while letting any new
// channel (handshake without SID or a fresh SID) through once `release()` is called
async function installSilentCut(page: Page, opts?: { proxyFresh?: boolean }) {
  const proxyFresh = opts?.proxyFresh === true
  const pattern = /Firestore\/Listen\/channel/
  let refusedDeadGetCb: ((count: number, url: string) => void) | null = null
  let currentSid: string | null = null
  let deadSid: string | null = null
  let armed = false
  let failing = false
  let failNewHandshakes = false
  let stallNewAfterOpen = false
  let stalledNewSid: string | null = null
  let released = false
  let stopped = false
  let handshakes = 0
  let failedHandshakes = 0
  let refuseDeadGetStatus: number | null = null
  let refusedDeadGets = 0
  let targetFails = 0
  let resolveFails: (() => void) | null = null
  let heldGetReady = false
  let resolveHeldGet = () => {}
  const heldGetPromise = new Promise<void>(r => (resolveHeldGet = r))
  const heldDeadRoutes: Route[] = []
  const heldNewRoutes: Route[] = []

  type ActiveGet = {
    sid: string
    route: Route
    reqOut: http.ClientRequest
    hasData: () => boolean
    flushNow: () => void
    detachToHold: () => void
    failNow: () => void
    noopNow: () => void
  }
  let activeGet: ActiveGet | null = null

  const markHeldGet = () => {
    if (!heldGetReady) {
      heldGetReady = true
      resolveHeldGet()
    }
  }

  await page.route(pattern, async route => {
    if (stopped) return route.abort().catch(() => {})
    const req = route.request()
    const url = req.url()
    const params = new URL(url).searchParams
    const sid = params.get('SID')

    if (req.method() === 'POST') {
      if (!sid) handshakes++
      if (failing) {
        if (!sid) {
          failedHandshakes++
          if (targetFails > 0 && failedHandshakes >= targetFails && resolveFails) {
            const r = resolveFails
            resolveFails = null
            r()
          }
        }
        const origin = req.headers()['origin'] || new URL(page.url()).origin
        return route
          .fulfill({ status: 503, headers: { 'access-control-allow-origin': origin, 'access-control-allow-credentials': 'true' }, body: '' })
          .catch(() => {})
      }
      if (armed && sid && sid === deadSid) {
        if (refuseDeadGetStatus !== null) return route.continue().catch(() => {})
        heldDeadRoutes.push(route)
        return
      }
      if (armed && failNewHandshakes && !sid) {
        failedHandshakes++
        const origin = req.headers()['origin'] || new URL(page.url()).origin
        return route
          .fulfill({ status: 503, headers: { 'access-control-allow-origin': origin, 'access-control-allow-credentials': 'true' }, body: '' })
          .catch(() => {})
      }
      if (armed && stallNewAfterOpen) {
        if (!sid) return route.continue().catch(() => {})
        if (!stalledNewSid) stalledNewSid = sid
        if (sid === stalledNewSid) {
          heldNewRoutes.push(route)
          return
        }
        return route.continue().catch(() => {})
      }
      if (armed && !released) {
        heldNewRoutes.push(route)
        return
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
          headers: { 'content-type': 'text/plain; charset=utf-8', 'access-control-allow-origin': origin, 'access-control-allow-credentials': 'true' },
          body: `${frame.length}\n${frame}`,
        })
        .catch(() => {})
    }
    if (armed && sid === deadSid) {
      if (refuseDeadGetStatus !== null && params.get('RID') === 'rpc') {
        refusedDeadGets++
        refusedDeadGetCb?.(refusedDeadGets, url)
        const origin = req.headers()['origin'] || new URL(page.url()).origin
        return route
          .fulfill({
            status: refuseDeadGetStatus,
            headers: {
              'content-type': 'text/plain; charset=utf-8',
              'access-control-allow-origin': origin,
              'access-control-allow-credentials': 'true',
              vary: 'Origin',
            },
            body: 'Unknown SID',
          })
          .catch(() => {})
      }
      heldDeadRoutes.push(route)
      markHeldGet()
      return
    }
    if (armed && stallNewAfterOpen) {
      if (sid && sid !== deadSid) {
        if (!stalledNewSid) stalledNewSid = sid
        if (sid === stalledNewSid) {
          heldNewRoutes.push(route)
          return
        }
      }
      return route.continue().catch(() => {})
    }
    if (armed && released && !proxyFresh) return route.continue().catch(() => {})
    if (armed && !released) {
      heldNewRoutes.push(route)
      return
    }

    if (sid) currentSid = sid
    const reqHeaders: Record<string, string> = {}
    for (const [k, v] of Object.entries(req.headers())) {
      if (k.toLowerCase() !== 'accept-encoding') reqHeaders[k] = v
    }
    let textSoFar = ''
    let resStatus = 200
    let resHeaders: Record<string, string> = {}
    let finished = false
    let flushTimer: ReturnType<typeof setTimeout> | undefined

    const fulfillFrames = () => {
      if (finished) return
      const end = completeFramesEnd(textSoFar)
      if (end <= 0) return
      finished = true
      clearTimeout(flushTimer)
      if (activeGet?.route === route) activeGet = null
      reqOut.destroy()
      void route.fulfill({ status: resStatus, headers: resHeaders, body: Buffer.from(textSoFar.slice(0, end), 'utf8') }).catch(() => {})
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
        if (activeGet?.route === route) activeGet = null
        void route.fulfill({ status: resStatus, headers: resHeaders, body: Buffer.from(textSoFar, 'utf8') }).catch(() => {})
      })
      res.on('error', () => {
        if (finished) return
        finished = true
        clearTimeout(flushTimer)
        if (activeGet?.route === route) activeGet = null
        void route.abort().catch(() => {})
      })
    })
    reqOut.on('error', () => {
      if (finished) return
      finished = true
      clearTimeout(flushTimer)
      if (activeGet?.route === route) activeGet = null
      void route.abort().catch(() => {})
    })

    const entry: ActiveGet = {
      sid: sid ?? '',
      route,
      reqOut,
      hasData: () => textSoFar.length > 0,
      flushNow: () => (completeFramesEnd(textSoFar) > 0 ? fulfillFrames() : entry.detachToHold()),
      detachToHold: () => {
        if (finished) return
        finished = true
        clearTimeout(flushTimer)
        if (activeGet?.route === route) activeGet = null
        reqOut.destroy()
        heldDeadRoutes.push(route)
        markHeldGet()
      },
      failNow: () => {
        if (finished) return
        finished = true
        clearTimeout(flushTimer)
        if (activeGet?.route === route) activeGet = null
        reqOut.destroy()
        const origin = req.headers()['origin'] || new URL(page.url()).origin
        const nextAid = Number(params.get('AID') || 0) + 1
        const frame = JSON.stringify([[nextAid, ['stop']]])
        void route
          .fulfill({
            status: 200,
            headers: { 'content-type': 'text/plain; charset=utf-8', 'access-control-allow-origin': origin, 'access-control-allow-credentials': 'true' },
            body: `${frame.length}\n${frame}`,
          })
          .catch(() => {})
      },
      noopNow: () => {
        if (finished) return
        finished = true
        clearTimeout(flushTimer)
        if (activeGet?.route === route) activeGet = null
        reqOut.destroy()
        const origin = req.headers()['origin'] || new URL(page.url()).origin
        const nextAid = Number(params.get('AID') || 0) + 1
        const frame = JSON.stringify([[nextAid, ['noop']]])
        void route
          .fulfill({
            status: 200,
            headers: { 'content-type': 'text/plain; charset=utf-8', 'access-control-allow-origin': origin, 'access-control-allow-credentials': 'true' },
            body: `${frame.length}\n${frame}`,
          })
          .catch(() => {})
      },
    }
    activeGet = entry
  })

  return {
    async arm() {
      armed = true
      deadSid = currentSid
      if (activeGet && activeGet.sid === deadSid) {
        if (activeGet.hasData()) activeGet.flushNow()
        else activeGet.detachToHold()
      }
      await Promise.race([
        heldGetPromise,
        new Promise<void>((_, reject) => setTimeout(() => reject(new Error('timed out waiting for open Listen GET')), 10_000)),
      ])
    },
    async failToOffline(fails: number) {
      armed = true
      failing = true
      failedHandshakes = 0
      targetFails = fails
      const done = new Promise<void>(r => (resolveFails = r))
      if (activeGet) activeGet.failNow()
      await Promise.race([
        done,
        new Promise<void>((_, reject) => setTimeout(() => reject(new Error(`timed out waiting for ${fails} failed handshakes`)), 60_000)),
      ])
    },
    failNew() {
      failedHandshakes = 0
      failNewHandshakes = true
      stallNewAfterOpen = false
      stalledNewSid = null
      released = false
    },
    stallNew() {
      failNewHandshakes = false
      stallNewAfterOpen = true
      stalledNewSid = null
      released = false
    },
    release() {
      failing = false
      failNewHandshakes = false
      stallNewAfterOpen = false
      stalledNewSid = null
      released = true
      for (const r of heldNewRoutes.splice(0)) void r.continue().catch(() => {})
    },
    holdForRefusal() {
      armed = true
      released = true
      refuseDeadGetStatus = null
      refusedDeadGets = 0
      deadSid = currentSid
      if (activeGet && activeGet.sid === deadSid) {
        if (activeGet.hasData()) activeGet.flushNow()
        else activeGet.detachToHold()
      }
    },
    refuseHeldGets(status: number) {
      refuseDeadGetStatus = status
      if (activeGet && activeGet.sid === deadSid) activeGet.noopNow()
      for (const r of heldDeadRoutes.splice(0)) {
        const req = r.request()
        if (req.method() === 'GET') {
          const origin = req.headers()['origin'] || new URL(page.url()).origin
          const nextAid = Number(new URL(req.url()).searchParams.get('AID') || 0) + 1
          const frame = JSON.stringify([[nextAid, ['noop']]])
          void r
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
        } else {
          void r.continue().catch(() => {})
        }
      }
    },
    restoreProxied() {
      armed = false
      failing = false
      failNewHandshakes = false
      stallNewAfterOpen = false
      stalledNewSid = null
      refuseDeadGetStatus = null
      released = true
      deadSid = null
      for (const r of heldDeadRoutes.splice(0)) {
        const req = r.request()
        if (req.method() === 'GET') {
          const origin = req.headers()['origin'] || new URL(page.url()).origin
          const aid = Number(new URL(req.url()).searchParams.get('AID') || 0)
          const frame = JSON.stringify([[aid, ['noop']]])
          void r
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
        } else {
          void r.continue().catch(() => {})
        }
      }
      for (const r of heldNewRoutes.splice(0)) void r.continue().catch(() => {})
    },
    restore() {
      armed = false
      failing = false
      failNewHandshakes = false
      stallNewAfterOpen = false
      stalledNewSid = null
      refuseDeadGetStatus = null
      released = true
      deadSid = null
      for (const r of [...heldDeadRoutes.splice(0), ...heldNewRoutes.splice(0)]) void r.continue().catch(() => {})
    },
    nudgeHeldGetsToNextHeld() {
      refuseDeadGetStatus = null
      if (activeGet && activeGet.sid === deadSid) activeGet.noopNow()
      for (const r of heldDeadRoutes.splice(0)) {
        const req = r.request()
        if (req.method() === 'GET') {
          const origin = req.headers()['origin'] || new URL(page.url()).origin
          const nextAid = Number(new URL(req.url()).searchParams.get('AID') || 0) + 1
          const frame = JSON.stringify([[nextAid, ['noop']]])
          void r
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
        } else {
          void r.continue().catch(() => {})
        }
      }
    },
    failHeldDeadGetsNow(status: number) {
      refuseDeadGetStatus = status
      if (activeGet && activeGet.sid === deadSid) activeGet.noopNow()
      for (const r of heldDeadRoutes.splice(0)) {
        const req = r.request()
        if (req.method() === 'GET' && new URL(req.url()).searchParams.get('RID') === 'rpc') {
          refusedDeadGets++
          refusedDeadGetCb?.(refusedDeadGets, req.url())
          const origin = req.headers()['origin'] || new URL(page.url()).origin
          void r
            .fulfill({
              status,
              headers: {
                'content-type': 'text/plain; charset=utf-8',
                'access-control-allow-origin': origin,
                'access-control-allow-credentials': 'true',
                vary: 'Origin',
              },
              body: 'Unknown SID',
            })
            .catch(() => {})
        } else {
          void r.continue().catch(() => {})
        }
      }
    },
    onRefusedDeadGet(cb: ((count: number, url: string) => void) | null) {
      refusedDeadGetCb = cb
    },
    stats: () => ({
      deadSid,
      currentSid,
      hasActiveGet: activeGet !== null,
      heldDeadGets: heldDeadRoutes.length,
      handshakes,
      failedHandshakes,
      stalledNewSid,
      refusedDeadGets,
    }),
    async stop() {
      stopped = true
      if (activeGet) {
        const g = activeGet
        activeGet = null
        g.reqOut.destroy()
        await g.route.abort().catch(() => {})
      }
      for (const r of [...heldDeadRoutes.splice(0), ...heldNewRoutes.splice(0)]) await r.abort().catch(() => {})
      await page.unroute(pattern).catch(() => {})
    },
  }
}

// Smallest emulation under which `navigator.platform === 'iPhone' && navigator.standalone === true` holds without changing UA
const asPhoneApp = (page: Page) =>
  page.addInitScript(() => {
    Object.defineProperty(navigator, 'platform', { get: () => 'iPhone', configurable: true })
    Object.defineProperty(navigator, 'standalone', { get: () => true, configurable: true })
  })

// Same iPhone platform without Home Screen standalone (an iPhone browser tab)
const asPhoneBrowser = (page: Page) =>
  page.addInitScript(() => {
    Object.defineProperty(navigator, 'platform', { get: () => 'iPhone', configurable: true })
    Object.defineProperty(navigator, 'standalone', { get: () => false, configurable: true })
  })

test('wake nudge: a silent cut after a 3-minute hide stalls with the switch on and recovers via restart without reloading', async ({
  page,
}) => {
  await asPhoneApp(page)
  const sentinelId = `e2e_wake_cut_${Date.now()}`
  const label = `#${sentinelId}`
  const initial = `${label}\ninitial`
  const updated = `${label}\nupdated_after_wake`
  await writeAliceItem(sentinelId, initial)
  const cut = await installSilentCut(page)
  const pageErrors: string[] = []
  const debugLogs: string[] = []
  page.on('pageerror', e => pageErrors.push(e.message))
  page.on('console', msg => {
    if (msg.type() === 'debug') debugLogs.push(msg.text())
  })
  try {
    await loadReturning(page)
    const instanceId = await instanceRecorded(page)
    await expect.poll(() => page.evaluate(l => window._item(l, true)?.text ?? '', label), { timeout: 15_000 }).toBe(initial)
    const before = await page.evaluate(() => window._init_time)
    await cut.arm()
    await writeAliceItem(sentinelId, updated)
    cut.release()

    // 1. With the switch on (the released path): still no fresh data 6 seconds after return
    const handshakesAtCut = cut.stats().handshakes
    await page.evaluate(() => {
      window._wake_nudge_off = true
    })
    await setVisibility(page, 'hidden')
    await setVisibility(page, 'visible', 180_000)
    await page.waitForTimeout(6_000)
    expect(await page.evaluate(l => window._item(l, true)?.text ?? '', label), 'still stale 6 s after return with switch on').toBe(initial)
    expect(await page.evaluate(() => window._wake_nudge ?? null), 'switch disables the nudge').toBeNull()
    expect(cut.stats().handshakes, 'no restart while switch is on').toBe(handshakesAtCut)

    // 2. With the nudge and restart enabled: sentinel arrives within 8 seconds, outcome is
    // restart, no reload; window._server_current stays true AT the moment of the restart and after it
    await page.evaluate(() => {
      window._wake_nudge_off = false
      window._wake_nudge_restart = true
      ;(window as any).__e2e_current_at_restart = []
      window.addEventListener('online', () => (window as any).__e2e_current_at_restart.push(window._server_current))
    })
    await setVisibility(page, 'hidden')
    await setVisibility(page, 'visible', 180_000)
    await expect.poll(() => page.evaluate(l => window._item(l, true)?.text ?? '', label), { timeout: 8_000 }).toBe(updated)
    const nudge = await page.evaluate(() => window._wake_nudge)
    expect(nudge?.outcome, 'nudge restarted the streams').toBe('restart')
    expect(nudge?.hidden_ms).toBeGreaterThanOrEqual(180_000)
    expect(nudge?.ms).toBeGreaterThanOrEqual(2_500)
    expect(await page.evaluate(() => (window as any).__e2e_current_at_restart), 'server-current at restart dispatch').toEqual([true])
    expect(cut.stats().handshakes, 'one new Listen handshake after restart').toBe(handshakesAtCut + 1)
    expect(await page.evaluate(() => window._init_time), 'no reload').toBe(before)
    expect(await page.evaluate(() => window._server_current), 'still server-current after restart').toBe(true)

    // Both log lines appear in exact order (no duplicates or reversal) in console.debug and in the app console
    const restartRe = /^wake: away 3m; no answer in \d+\.\d s; restart requested$/
    const followupRe = /^wake: the read after the restart completed in \d+\.\d s$/
    const wakeLines = () => debugLogs.filter(l => l.startsWith('wake: '))
    await expect.poll(() => wakeLines().length, { timeout: 10_000 }).toBe(2)
    const [firstLine, secondLine] = wakeLines()
    expect(firstLine, 'first wake log line').toMatch(restartRe)
    expect(secondLine, 'second follow-up wake log line').toMatch(followupRe)
    await page.locator('.header .status .console-summary').click()
    const consoleWakeEls = page.locator('.header .status .console .console-debug', { hasText: /^wake: / })
    await expect(consoleWakeEls, 'exactly two wake lines in app console').toHaveCount(2)
    await expect(consoleWakeEls.nth(0), 'first wake line visible in app console').toBeVisible()
    await expect(consoleWakeEls.nth(0), 'first wake line text matches').toHaveText(firstLine)
    await expect(consoleWakeEls.nth(1), 'follow-up wake line visible in app console').toBeVisible()
    await expect(consoleWakeEls.nth(1), 'follow-up wake line text matches').toHaveText(secondLine)

    // The window's saved record carries the restart wake with the follow-up result as `late`
    await expect
      .poll(
        async () =>
          (await instanceRecord(instanceId)).wakes?.find((w: any) => w?.time === nudge?.time)?.late?.outcome ?? null,
        { timeout: 10_000 }
      )
      .toBe('ok')
    const savedWake = (await instanceRecord(instanceId)).wakes.find((w: any) => w?.time === nudge?.time)
    expect(savedWake.outcome, 'saved wake outcome is restart').toBe('restart')
    expect(savedWake.trigger, 'saved wake trigger is timer').toBe('timer')
    expect(savedWake.late?.outcome, 'saved wake late outcome is ok').toBe('ok')
    expect(savedWake.late?.ms, 'saved wake late.ms counts from attempt start (>= restart ms)').toBeGreaterThanOrEqual(savedWake.ms)
    expect(pageErrors, 'no pageerror').toEqual([])
  } finally {
    await cut.stop()
    await firestore().collection('items').doc(sentinelId).delete().catch(() => {})
  }
})

test('wake nudge: a healthy channel after a 3-minute hide settles ok with no stream restart', async ({ page }) => {
  await installServerReadSpy(page)
  let handshakes = 0
  page.on('request', req => {
    if (req.method() === 'POST' && /Firestore\/Listen\/channel/.test(req.url()) && !new URL(req.url()).searchParams.get('SID')) {
      handshakes++
    }
  })
  await loadReturning(page)
  const instanceId = await instanceRecorded(page)
  await expect.poll(() => page.evaluate(() => window._server_confirmed && window._server_current), { timeout: 15_000 }).toBe(true)
  await expect(page.locator('.sync-sign'), 'quiet healthy notebook starts silent').toHaveCount(0)
  const before = await page.evaluate(() => window._init_time)

  // Observe the DOM through a normal save (create + edit) to catch any sync-sign flash
  const saveLabel = `#e2e_sync_save_${Date.now()}`
  let savedDocId: string | null = null
  let refusedDeletes = 0
  try {
    await page.evaluate(() => {
      ;(window as any).__e2e_sync_sign_flashes = []
      const obs = new MutationObserver(() => {
        const el = document.querySelector('.sync-sign')
        if (el) (window as any).__e2e_sync_sign_flashes.push(`${el.className}:${el.textContent ?? ''}`)
      })
      obs.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['class'], characterData: true })
      ;(window as any).__e2e_sync_sign_obs = obs
    })
    await page.evaluate(l => void window._create(`${l}\nfirst save`), saveLabel)
    await expect.poll(async () => (savedDocId = await savedId(page, saveLabel)), { timeout: 15_000 }).toBeTruthy()
    await waitWritesSettled(page, saveLabel)
    await page.evaluate(l => window._item(l, true)?.write(`${l}\nsecond save`, ''), saveLabel)
    await waitWritesSettled(page, saveLabel)
    await page.waitForTimeout(150)
    expect(
      await page.evaluate(() => (window as any).__e2e_sync_sign_flashes as string[]),
      'normal saves never flash .sync-sign'
    ).toEqual([])
    await deleteSettled(page, saveLabel)
    savedDocId = null
    await waitForStartupSettled(page)
    await expect.poll(() => page.evaluate(() => window._server_current), { timeout: 10_000 }).toBe(true)
  } finally {
    await page.evaluate(() => (window as any).__e2e_sync_sign_obs?.disconnect?.()).catch(() => {})
    if (savedDocId) {
      await firestore().collection('items').doc(savedDocId).delete().catch(() => { refusedDeletes++ })
    }
  }
  expect(refusedDeletes, 'cleanup delete accepted').toBe(0)

  const handshakesBefore = handshakes
  await page.evaluate(() => {
    ;(window as any).__e2e_server_reads = []
  })
  await setVisibility(page, 'hidden')
  await setVisibility(page, 'visible', 180_000)
  await expect.poll(() => page.evaluate(() => window._wake_nudge?.outcome ?? null), { timeout: 5_000 }).toBe('ok')
  await expect(page.locator('.sync-sign.checked'), 'healthy wake confirms green').toBeVisible({ timeout: 5_000 })
  await expect(page.locator('.sync-sign .sync-sign-label'), 'healthy wake green shows Synced in <1s or seconds').toHaveText(
    /^Synced in (<1s|\d+s)$/
  )
  await expect(page.locator('.sync-sign'), 'healthy wake green expires cleanly').toHaveCount(0, { timeout: 5_000 })
  const nudge = await page.evaluate(() => window._wake_nudge!)
  expect(nudge.hidden_ms).toBeGreaterThanOrEqual(180_000)
  expect(nudge.ms).toBeLessThan(3_000)

  // Second wake read and two standalone probe reads in the same load must each ask for a fresh items/<id>, never instances/<id>
  await page.waitForTimeout(5)
  await setVisibility(page, 'hidden')
  await setVisibility(page, 'visible', 180_000)
  await expect
    .poll(
      () =>
        page.evaluate(
          prev => (window._wake_nudge && window._wake_nudge.time !== prev ? window._wake_nudge.outcome : null),
          nudge.time
        ),
      { timeout: 5_000 }
    )
    .toBe('ok')
  expect(await page.evaluate(() => window._probe_liveness(1_860_000)), 'first standalone probe ok').toBe('ok')
  expect(await page.evaluate(() => window._probe_liveness(1_860_000)), 'second standalone probe ok').toBe('ok')
  const reads = await page.evaluate(() => (window as any).__e2e_server_reads as string[])
  expect(reads, 'two wake reads and two standalone probe reads').toHaveLength(4)
  for (const p of reads) {
    expect(p, 'wake/probe read targets a random items document').toMatch(/^items\/[^/]+$/)
    expect(p, 'wake/probe read never targets own instance document').not.toBe(`instances/${instanceId}`)
  }
  expect(new Set(reads.slice(0, 2)).size, 'two wake reads ask for two distinct documents').toBe(2)
  expect(new Set(reads.slice(2, 4)).size, 'two standalone probe reads ask for two distinct documents').toBe(2)
  expect(new Set(reads).size, 'all four wake/probe reads are distinct').toBe(4)

  await page.waitForTimeout(300)
  expect(handshakes, 'no new Listen channel handshake on a healthy stream').toBe(handshakesBefore)
  expect(await page.evaluate(() => window._init_time), 'no reload').toBe(before)
})

test('wake nudge: a 31-minute hide on a silent cut restarts with the switch on, answers the shared probe and delivers live edits without reloading', async ({
  page,
}) => {
  await asPhoneApp(page)
  await installServerReadSpy(page)
  const sentinelId = `e2e_wake_31m_${Date.now()}`
  const label = `#${sentinelId}`
  const initial = `${label}\ninitial`
  const updated = `${label}\nupdated_after_31m_wake`
  await writeAliceItem(sentinelId, initial)
  const cut = await installSilentCut(page)
  const pageErrors: string[] = []
  page.on('pageerror', e => pageErrors.push(e.message))

  try {
    await loadReturning(page)
    const instanceId = await instanceRecorded(page)
    await expect.poll(() => page.evaluate(l => window._item(l, true)?.text ?? '', label), { timeout: 15_000 }).toBe(initial)
    const before = await page.evaluate(() => window._init_time)
    await cut.arm()
    await writeAliceItem(sentinelId, updated)
    cut.release()
    const handshakesAtCut = cut.stats().handshakes

    await page.evaluate(() => {
      window._wake_nudge_restart = true
      ;(window as any).__e2e_server_reads = []
      ;(window as any).__e2e_online_dispatches = 0
      ;(window as any).__e2e_reads_at_restart = []
      window.addEventListener('online', () => {
        ;(window as any).__e2e_online_dispatches++
        ;(window as any).__e2e_reads_at_restart.push((window as any).__e2e_server_reads.slice())
      })
    })

    await setVisibility(page, 'hidden')
    await setVisibility(page, 'visible', 1_860_000)
    await expect(page.locator('.sync-sign.checking:not(.warn):not(.rejected)'), 'sign shows neutral Waiting during 31m silent cut before restart').toBeVisible({ timeout: 3_000 })
    await expect(page.locator('.sync-sign .sync-sign-label')).toHaveText('Waiting for sync…')
    await expect(page.locator('.sync-sign')).toHaveText(/^Waiting for sync…( [12]s)?$/)

    // Restart runs at 3 s while the 30-min probe waits on the shared read -> replacement stream
    // resolves the shared read, settles probe ok, delivers the live edit, and confirms green before expiring
    await expect.poll(() => page.evaluate(l => window._item(l, true)?.text ?? '', label), { timeout: 10_000 }).toBe(updated)
    await expect(page.locator('.sync-sign'), 'sign clears after replacement stream delivers update').toHaveCount(0, { timeout: 10_000 })
    await expect.poll(() => page.evaluate(() => (window._instance.probe as any)?.outcome ?? null), { timeout: 10_000 }).toBe('ok')
    const nudge = await page.evaluate(() => window._wake_nudge)
    expect(nudge?.outcome, 'restart ran while probe was pending').toBe('restart')
    expect(nudge?.hidden_ms).toBeGreaterThanOrEqual(1_860_000)
    expect(nudge?.ms).toBeGreaterThanOrEqual(2_500)
    expect(nudge?.ms, 'restarted well under 20 s').toBeLessThan(10_000)

    const probe = (await page.evaluate(() => window._instance.probe)) as {
      time: number
      outcome: string
      hidden_ms: number
      ms: number
    }
    expect(probe.outcome, 'shared probe settled ok').toBe('ok')
    expect(probe.hidden_ms).toBeGreaterThanOrEqual(1_860_000)
    expect(probe.ms, 'probe answered well under 20 s').toBeLessThan(10_000)
    expect(Math.abs(probe.time - nudge!.time), 'probe and wake pair within 1 s').toBeLessThanOrEqual(1_000)

    expect(await page.evaluate(() => (window as any).__e2e_online_dispatches), 'one synthetic online dispatched').toBe(1)
    const readsBeforeRestart = await page.evaluate(() => (window as any).__e2e_reads_at_restart as string[][])
    expect(readsBeforeRestart, 'one online snapshot').toHaveLength(1)
    expect(
      readsBeforeRestart[0].filter(p => /^items\/[^/]+$/.test(p)),
      'one fresh items/ server read at the caller before the restart'
    ).toHaveLength(1)
    expect(
      readsBeforeRestart[0].filter(p => p.endsWith(`instances/${instanceId}`)),
      'no instance document read before the restart'
    ).toEqual([])
    expect(cut.stats().handshakes, 'one fresh Listen handshake').toBe(handshakesAtCut + 1)
    expect(await page.evaluate(() => window._init_time), 'no reload').toBe(before)

    await expect
      .poll(
        async () => (await instanceRecord(instanceId)).wakes?.find((w: any) => w?.time === nudge?.time)?.late?.outcome ?? null,
        { timeout: 10_000 }
      )
      .toBe('ok')
    const saved = await instanceRecord(instanceId)
    const savedWake = saved.wakes.find((w: any) => w?.time === nudge?.time)
    expect(savedWake.outcome).toBe('restart')
    expect(savedWake.trigger).toBe('timer')
    expect(savedWake.late?.outcome).toBe('ok')
    expect(savedWake.late?.ms, 'follow-up answered well under 20 s').toBeLessThan(10_000)
    expect(saved.probe?.outcome).toBe('ok')
    expect(pageErrors, 'no pageerror').toEqual([])
  } finally {
    await cut.stop()
    await firestore().collection('items').doc(sentinelId).delete().catch(() => {})
  }
})

test('wake nudge: accepted trade during a 31-minute check — failed replacement handshake ends probe as error without reload; stalled-after-open replacement times out from wake and reloads', async ({
  page,
}) => {
  await asPhoneApp(page)
  const pageErrors: string[] = []
  const logs: string[] = []
  page.on('pageerror', e => pageErrors.push(e.message))
  page.on('console', msg => logs.push(msg.text()))

  // 1. Replacement fails its handshake (503) -> carried client goes offline and rejects the
  //    shared read as unavailable, ending the check as `error` well before deadline with no reload
  const cut1 = await installSilentCut(page)
  try {
    await loadReturning(page)
    await instanceRecorded(page)
    await waitForStartupSettled(page)
    const before = await page.evaluate(() => window._init_time)
    await cut1.arm()
    cut1.failNew()
    const handshakesAtCut = cut1.stats().handshakes

    await page.evaluate(() => {
      window._wake_nudge_restart = true
      window._probe_timeout_ms = 8_000
    })

    await setVisibility(page, 'hidden')
    await setVisibility(page, 'visible', 1_860_000)

    await expect.poll(() => page.evaluate(() => (window._instance.probe as any)?.outcome ?? null), { timeout: 10_000 }).toBe('error')
    const nudge = await page.evaluate(() => window._wake_nudge)
    const probe = (await page.evaluate(() => window._instance.probe)) as { outcome: string; hidden_ms: number; ms: number }
    expect(nudge?.outcome, 'restart ran before handshake failure').toBe('restart')
    expect(nudge?.ms, 'timer restart waited the 3 s threshold').toBeGreaterThanOrEqual(2_500)
    expect(cut1.stats().handshakes, 'replacement handshake attempted').toBeGreaterThanOrEqual(handshakesAtCut + 1)
    expect(probe.outcome, 'failed replacement handshake ends probe as error').toBe('error')
    expect(probe.hidden_ms).toBeGreaterThanOrEqual(1_860_000)
    expect(probe.ms, 'failed only after the 3 s restart').toBeGreaterThanOrEqual(2_500)
    expect(probe.ms, 'ended well before the shortened 8 s timeout').toBeLessThan(7_000)
    expect(logs.join('\n')).toMatch(/wake: away 31m; no answer in \d+\.\d s; restart requested/)
    expect(await page.evaluate(() => window._init_time), 'no reload on probe error').toBe(before)
  } finally {
    await cut1.stop()
  }

  // 2. Replacement opens its Listen handshake and then stays silent -> check keeps its deadline
  //    from the WAKE (5.5 s, not reset at the 3 s restart), times out and reloads
  logs.length = 0
  const cut2 = await installSilentCut(page)
  try {
    await loadReturning(page)
    await instanceRecorded(page)
    await waitForStartupSettled(page)
    const before = await page.evaluate(() => window._init_time)
    await cut2.arm()
    cut2.stallNew()
    const handshakesAtCut = cut2.stats().handshakes

    await page.evaluate(() => {
      window._wake_nudge_restart = true
      window._probe_timeout_ms = 5_500
    })

    const load = page.waitForEvent('load', { timeout: 15_000 })
    await setVisibility(page, 'hidden')
    await setVisibility(page, 'visible', 1_860_000)
    await expect.poll(() => cut2.stats().stalledNewSid, { timeout: 6_000 }).not.toBeNull()
    expect(cut2.stats().handshakes, 'one replacement Listen handshake opened').toBe(handshakesAtCut + 1)
    await load
    await waitForApp(page)

    expect(await page.evaluate(() => window._init_time), 'reloaded after stalled replacement').toBeGreaterThan(before)
    expect(await page.evaluate(() => window._probe_reload_at), 'probe reload stamp set').toBeGreaterThan(0)
    const newInstanceId = await instanceRecorded(page)
    await expect.poll(async () => (await instanceRecord(newInstanceId)).reloaded?.reason, { timeout: 15_000 }).toBe('probe')
    const rec = await instanceRecord(newInstanceId)
    expect(rec.reloaded.hidden_ms).toBeGreaterThanOrEqual(1_860_000)
    expect(rec.reloaded.ms, 'timed out at >= 5.5 s from wake').toBeGreaterThanOrEqual(5_300)
    expect(rec.reloaded.ms, 'timed out from wake rather than 5.5 s after 3 s restart').toBeLessThan(7_500)
    expect(logs.join('\n')).toMatch(/wake: away 31m; no answer in \d+\.\d s; restart requested/)
    expect(logs.join('\n')).toMatch(/resume probe: no answer in \d+ ms \(hidden 186\d{4} ms\): reloading to resume sync/)
    expect(pageErrors, 'no pageerror').toEqual([])
  } finally {
    await cut2.stop()
  }
})

// Proxies Write/channel GET responses so a test can let an update POST reach and commit on the
// emulator while holding the acknowledgement frame on that Write channel's GET, then release it
async function installWriteAckHold(page: Page, target: string | ((docName: string) => boolean), reusable = false) {
  const match = typeof target == 'function' ? target : (name: string) => name.endsWith(`/documents/items/${target}`)
  const pattern = /Firestore\/Write\/channel/
  let currentSid: string | null = null
  let heldSid: string | null = null
  let holding = false
  let released = false
  let stopped = false
  let itemWritePosts = 0
  const flushHolders: (() => void)[] = []
  const activeReqs = new Set<http.ClientRequest>()
  const activeRoutes = new Set<Route>()

  await page.route(pattern, async route => {
    if (stopped) return route.abort().catch(() => {})
    const req = route.request()
    const url = req.url()
    const sid = new URL(url).searchParams.get('SID')

    if (req.method() === 'POST') {
      const updatesItem = parseWebChannelPayloads(req.postData()).some(
        obj => Array.isArray(obj?.writes) && obj.writes.some((w: any) => match(String(w?.update?.name ?? '')))
      )
      if (updatesItem) itemWritePosts++
      return route.continue().catch(() => {})
    }

    if (sid) currentSid = sid
    // After release, or on any fresh Write channel opened after a restart, stream directly
    if (released || (heldSid && sid !== heldSid)) return route.continue().catch(() => {})
    const reqHeaders: Record<string, string> = {}
    for (const [k, v] of Object.entries(req.headers())) {
      if (k.toLowerCase() !== 'accept-encoding') reqHeaders[k] = v
    }
    let textSoFar = ''
    let resStatus = 200
    let resHeaders: Record<string, string> = {}
    let finished = false
    let flushTimer: ReturnType<typeof setTimeout> | undefined
    activeRoutes.add(route)

    const fulfillFrames = () => {
      if (finished) return
      if (holding && sid === heldSid) return
      const end = completeFramesEnd(textSoFar)
      if (end <= 0) return
      finished = true
      clearTimeout(flushTimer)
      activeRoutes.delete(route)
      activeReqs.delete(reqOut)
      reqOut.destroy()
      void route.fulfill({ status: resStatus, headers: resHeaders, body: Buffer.from(textSoFar.slice(0, end), 'utf8') }).catch(() => {})
    }

    flushHolders.push(() => {
      if (finished) return
      if (completeFramesEnd(textSoFar) > 0) fulfillFrames()
    })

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
        if (holding && sid === heldSid) return
        if (completeFramesEnd(textSoFar) > 0 && !flushTimer) flushTimer = setTimeout(fulfillFrames, 15)
      })
      res.on('end', () => {
        if (finished) return
        if (holding && sid === heldSid) return
        finished = true
        clearTimeout(flushTimer)
        activeRoutes.delete(route)
        activeReqs.delete(reqOut)
        void route.fulfill({ status: resStatus, headers: resHeaders, body: Buffer.from(textSoFar, 'utf8') }).catch(() => {})
      })
      res.on('error', () => {
        if (finished) return
        finished = true
        clearTimeout(flushTimer)
        activeRoutes.delete(route)
        activeReqs.delete(reqOut)
        void route.abort().catch(() => {})
      })
    })
    activeReqs.add(reqOut)
    reqOut.on('error', () => {
      if (finished) return
      finished = true
      clearTimeout(flushTimer)
      activeRoutes.delete(route)
      activeReqs.delete(reqOut)
      void route.abort().catch(() => {})
    })
  })

  return {
    hold() {
      released = false
      holding = true
      heldSid = currentSid
    },
    release() {
      holding = false
      if (!reusable) released = true
      heldSid = null
      for (const fn of flushHolders.splice(0)) fn()
    },
    posts: () => itemWritePosts,
    currentSid: () => currentSid,
    heldSid: () => heldSid,
    async stop() {
      stopped = true
      for (const r of activeReqs) r.destroy()
      activeReqs.clear()
      for (const r of activeRoutes) await r.abort().catch(() => {})
      activeRoutes.clear()
      await page.unroute(pattern).catch(() => {})
    },
  }
}

test('wake nudge: a save whose acknowledgement is held holds the restart so a newer server edit is not overwritten', async ({ page }) => {
  await asPhoneApp(page)
  const itemId = `e2e_wake_write_${Date.now()}`
  const LABEL = `#${itemId}`
  const INITIAL = `${LABEL}\ninitial`
  const X = `${LABEL}\nclient edit X`
  const Y = `${LABEL}\nother writer edit Y`
  await writeAliceItem(itemId, INITIAL)

  const cut = await installSilentCut(page)
  const writeAck = await installWriteAckHold(page, itemId)
  const { decryptWithSecret } = await import('../../src/crypto.js')
  const serverText = async () => {
    const snap = await firestore().doc(`items/${itemId}`).get()
    expect(snap.exists, 'item exists on server').toBe(true)
    return JSON.parse(await decryptWithSecret(snap.data()!.cipher, secretFor(ALICE, PHRASE))).text as string
  }

  try {
    await loadReturning(page)
    await instanceRecorded(page)
    await expect.poll(() => page.evaluate(l => window._item(l, true)?.text ?? '', LABEL), { timeout: 15_000 }).toBe(INITIAL)
    const before = await page.evaluate(() => window._init_time)

    const pageErrors: string[] = []
    const consoleErrors: string[] = []
    const emulatorHost = process.env.FIRESTORE_EMULATOR_HOST ?? '127.0.0.1:8080'
    const projectId = laneProjectId()
    page.on('pageerror', e => pageErrors.push(e.message))
    page.on('console', msg => {
      if (msg.type() !== 'error') return
      if (isEmulatorChannel400({ text: msg.text(), location: msg.location(), argsCount: msg.args().length }, { emulatorHost, projectId })) return
      consoleErrors.push(msg.text())
    })

    await cut.arm()
    cut.release()
    const handshakesAtCut = cut.stats().handshakes
    writeAck.hold()

    // Client updates existing item to X: POST reaches the emulator and commits X, while GET ACK is held
    await page.evaluate(([l, text]) => void window._item(l, true)!.write(text, ''), [LABEL, X] as const)
    await expect.poll(serverText, { timeout: 10_000 }).toBe(X)
    expect(await saveState(page, LABEL), 'client save is still awaiting acknowledgement').toEqual({ saving: true, savedText: INITIAL })
    expect(writeAck.posts(), 'write sent once so far').toBe(1)

    // Another writer sets Y on the server before the client's acknowledgement arrives
    await writeAliceItem(itemId, Y)
    expect(await serverText(), 'server now holds Y').toBe(Y)

    // Return after a 3-minute hide and cross the 3-second nudge mark without toggling connectivity
    await page.evaluate(() => {
      window._wake_nudge_restart = true
      ;(window as any).__e2e_online_dispatches = 0
      window.addEventListener('online', () => (window as any).__e2e_online_dispatches++)
    })
    await setVisibility(page, 'hidden')
    await setVisibility(page, 'visible', 180_000)
    await expect.poll(() => page.evaluate(() => window._wake_nudge?.outcome ?? null), { timeout: 8_000 }).toBe('held')

    // Release the held Write GET acknowledgement so the client's update settles
    writeAck.release()
    await expect.poll(() => saveState(page, LABEL), { timeout: 10_000 }).toEqual({ saving: false, savedText: X })

    // Assert server stayed at Y (not overwritten by a replayed X), write sent once, outcome held, zero dispatches
    expect(await serverText(), 'server ends at Y (not overwritten by a replayed X)').toBe(Y)
    const nudge = await page.evaluate(() => window._wake_nudge)
    expect(nudge?.outcome, 'restart held while write in flight').toBe('held')
    expect(nudge?.reason, 'held specifically for the save or read under way').toBe('a save or read under way')
    expect(await page.evaluate(() => (window as any).__e2e_online_dispatches), 'zero synthetic online dispatches').toBe(0)
    expect(writeAck.posts(), 'item write sent once only').toBe(1)
    expect(cut.stats().handshakes, 'no Listen stream restart').toBe(handshakesAtCut)
    expect(await page.evaluate(() => window._init_time), 'no reload').toBe(before)
    expect(pageErrors, 'no pageerror').toEqual([])
    expect(consoleErrors, 'no console error').toEqual([])
  } finally {
    await writeAck.stop()
    await cut.stop()
    await firestore().collection('items').doc(itemId).delete().catch(() => {})
  }
})

test('wake nudge: an offline client waiting out backoff fails fast as unavailable and restarts well before 3 s', async ({ page }) => {
  await asPhoneApp(page)
  const sentinelId = `e2e_wake_backoff_${Date.now()}`
  const label = `#${sentinelId}`
  const initial = `${label}\ninitial`
  const updated = `${label}\nupdated_after_backoff_restart`
  await writeAliceItem(sentinelId, initial)
  const cut = await installSilentCut(page)
  const pageErrors: string[] = []
  page.on('pageerror', e => pageErrors.push(e.message))
  try {
    await loadReturning(page)
    await instanceRecorded(page)
    await expect.poll(() => page.evaluate(l => window._item(l, true)?.text ?? '', label), { timeout: 15_000 }).toBe(initial)
    expect(await page.evaluate(() => window._server_current)).toBe(true)
    const before = await page.evaluate(() => window._init_time)

    // Bring Firestore to OnlineState.Offline with the minimum failures (1 failed handshake after
    // closing the open stream drops `_server_current` to false) WITHOUT any browser `offline` event
    await setVisibility(page, 'hidden')
    await cut.failToOffline(1)
    await expect.poll(() => page.evaluate(() => window._server_current), { timeout: 10_000 }).toBe(false)
    await writeAliceItem(sentinelId, updated)
    const handshakesAtOffline = cut.stats().handshakes

    await page.evaluate(() => {
      window._wake_nudge_restart = true
      ;(window as any).__e2e_online_dispatches = 0
      window.addEventListener('online', () => (window as any).__e2e_online_dispatches++)
    })
    cut.release()
    await setVisibility(page, 'visible', 180_000)
    await expect.poll(() => page.evaluate(l => window._item(l, true)?.text ?? '', label), { timeout: 2_000 }).toBe(updated)
    const nudge = await page.evaluate(() => window._wake_nudge)
    expect(nudge?.outcome, 'fast unavailable rejection triggered immediate restart').toBe('restart')
    expect(nudge?.ms, 'restarted within 1 s (not waiting for the 3 s timer)').toBeLessThan(1_000)
    expect(await page.evaluate(() => (window as any).__e2e_online_dispatches), 'synthetic online event dispatched once').toBe(1)
    expect(await page.evaluate(() => window._server_current), 'back to server-current').toBe(true)
    expect(cut.stats().handshakes, 'one new Listen handshake after restart').toBe(handshakesAtOffline + 1)
    expect(await page.evaluate(() => window._init_time), 'no reload').toBe(before)
    expect(pageErrors, 'no pageerror').toEqual([])
  } finally {
    await cut.stop()
    await firestore().collection('items').doc(sentinelId).delete().catch(() => {})
  }
})

test('wake nudge: a hidden save under way holds the restart until it settles', async ({ page }) => {
  await asPhoneApp(page)
  const ts = Date.now()
  const itemId = `e2e_wake_hidden_owner_${ts}`
  const storeDocId = `e2e_wake_hidden_store_${ts}`
  const LABEL = `#${itemId}`
  await writeAliceItem(itemId, `${LABEL}\nowner`)
  await writeHiddenStore(storeDocId, `global_store_${itemId}`, { v: 0 })

  const cut = await installSilentCut(page)
  const writeAck = await installWriteAckHold(page, storeDocId)
  const { decryptWithSecret } = await import('../../src/crypto.js')
  const serverStore = async () => {
    const snap = await firestore().doc(`items/${storeDocId}`).get()
    expect(snap.exists, 'hidden store exists on server').toBe(true)
    const outer = JSON.parse(await decryptWithSecret(snap.data()!.cipher, secretFor(ALICE, PHRASE)))
    return JSON.parse(outer.text) as { name: string; item: { v: number } }
  }

  try {
    await loadReturning(page)
    const instanceId = await instanceRecorded(page)
    await expect.poll(() => page.evaluate(l => (window._item(l, true) as any)?._global_store?.v ?? null, LABEL), { timeout: 15_000 }).toBe(0)
    await waitForStartupSettled(page)
    const before = await page.evaluate(() => window._init_time)
    const pageErrors: string[] = []
    page.on('pageerror', e => pageErrors.push(e.message))

    await cut.arm()
    cut.release()
    const handshakesAtCut = cut.stats().handshakes
    writeAck.hold()

    await page.evaluate(() => {
      window._wake_nudge_restart = true
      ;(window as any).__e2e_online_dispatches = 0
      window.addEventListener('online', () => (window as any).__e2e_online_dispatches++)
    })
    // Hide before starting the hidden write so hide samples zero while woke samples the held write
    await setVisibility(page, 'hidden')
    // Trigger a hidden store write whose Write GET acknowledgement is held (owed in hiddenPersistence)
    await page.evaluate(l => void ((window._item(l, true)!.global_store as any).v = 1), LABEL)
    await expect.poll(() => writeAck.posts(), { timeout: 10_000 }).toBe(1)

    await setVisibility(page, 'visible', 180_000)
    await expect.poll(() => page.evaluate(() => window._wake_nudge?.outcome ?? null), { timeout: 8_000 }).toBe('held')
    const nudge = await page.evaluate(() => window._wake_nudge!)
    expect(nudge.reason, 'held specifically for the hidden save').toBe('a save or read under way')
    expect(await page.evaluate(() => (window as any).__e2e_online_dispatches), 'no restart dispatched while hidden write is owed').toBe(0)
    expect(cut.stats().handshakes, 'no Listen stream restart').toBe(handshakesAtCut)
    expect(await page.evaluate(() => window._init_time), 'no reload').toBe(before)

    writeAck.release()
    expect((await serverStore()).item.v, 'hidden store payload committed cleanly').toBe(1)
    expect(writeAck.posts(), 'hidden write sent once only').toBe(1)

    // Publish instance record and verify distinct hide (zero) vs woke (held write) and trigger
    await page.evaluate(() => {
      localStorage.setItem('mindpage_device_name', 'wake-diag-hidden')
      window.dispatchEvent(new Event('storage'))
    })
    await expect.poll(async () => (await instanceRecord(instanceId)).device_name ?? null, { timeout: 10_000 }).toBe('wake-diag-hidden')
    const rec = await instanceRecord(instanceId)
    expect(Array.isArray(rec.wakes) ? rec.wakes.length : -1, 'instance doc holds one wake entry').toBe(1)
    const entry = rec.wakes[0]
    expect(entry.time, 'entry time matches wake attempt').toBe(nudge.time)
    expect(entry.outcome, 'entry outcome').toBe('held')
    expect(entry.reason, 'entry reason').toBe('a save or read under way')
    expect(entry.trigger, 'entry trigger recorded').toBe('timer')
    expect(entry.hide, 'hide sampled before the write started').toEqual({ ops: 0, owes: false })
    expect(entry.woke?.owes, 'woke saw owed hidden save').toBe(true)
    expect(entry.woke?.ops, 'woke saw in-flight tracked write').toBeGreaterThanOrEqual(1)
    expect(pageErrors, 'no pageerror').toEqual([])
  } finally {
    await page.evaluate(() => localStorage.removeItem('mindpage_device_name')).catch(() => {})
    await writeAck.stop()
    await cut.stop()
    for (const id of [itemId, storeDocId]) await firestore().collection('items').doc(id).delete().catch(() => {})
  }
})

test('owed hidden app state warns on unload, reloadPage overlay, window._reload() (Cancel and queued late arrival), restore, stays quiet for focus alone and after release or sign-out', async ({
  page,
}) => {
  await asPhoneApp(page)
  const ts = Date.now()
  const itemId = `e2e_hidden_warn_owner_${ts}`
  const storeDocId = `e2e_hidden_warn_store_${ts}`
  const LABEL = `#${itemId}`
  const STORE_NAME = `global_store_${itemId}`
  await writeAliceItem(itemId, `${LABEL}\nowner`)
  await writeHiddenStore(storeDocId, STORE_NAME, { v: 0 })

  const { decryptWithSecret } = await import('../../src/crypto.js')
  const secret = secretFor(ALICE, PHRASE)
  const serverStore = async () => {
    const snap = await firestore().doc(`items/${storeDocId}`).get()
    expect(snap.exists, 'hidden store exists on server').toBe(true)
    const outer = JSON.parse(await decryptWithSecret(snap.data()!.cipher, secret))
    return JSON.parse(outer.text) as { name: string; item: { v: number } }
  }
  const findFocusDocId = async (): Promise<string> => {
    const snap = await firestore().collection('items').where('user', '==', ALICE.uid).where('hidden', '==', true).get()
    for (const doc of snap.docs) {
      const cipher = doc.data()?.cipher
      if (!cipher) continue
      try {
        const outer = JSON.parse(await decryptWithSecret(cipher, secret))
        const parsed = JSON.parse(outer.text) as { name?: string }
        if (parsed.name == 'focus') return doc.id
      } catch {}
    }
    throw new Error('focus hidden doc not found for ALICE')
  }

  let activeTargetId = storeDocId
  const writeAck = await installWriteAckHold(page, name => name.endsWith(`/documents/items/${activeTargetId}`), true)
  const pageErrors: string[] = []
  page.on('pageerror', e => pageErrors.push(e.message))

  const askUnload = () =>
    page.evaluate(() => {
      const event = document.createEvent('BeforeUnloadEvent')
      event.initEvent('beforeunload', false, true)
      window.dispatchEvent(event)
      return event.returnValue
    })
  const overlayClasses = () =>
    page.evaluate(() => {
      const el = document.querySelector('#sapper > .loading')
      return { visible: !!el?.classList.contains('visible'), translucent: !!el?.classList.contains('translucent') }
    })

  try {
    await loadReturning(page)
    await expect
      .poll(() => page.evaluate(l => (window._item(l, true) as any)?._global_store?.v ?? null, LABEL), { timeout: 15_000 })
      .toBe(0)
    await waitForStartupSettled(page)
    await expect.poll(() => page.evaluate(n => window.__hiddenSettled(n), STORE_NAME), { timeout: 10_000 }).toBe(true)

    // Default body layout must stay covered
    expect(
      await page.evaluate(() => [window._scroller_mode, document.documentElement.getAttribute('data-scroller')]),
      'runs in default body layout'
    ).toEqual(['body', null])

    const modal = page.locator('.background.visible .modal')
    const list = modal.locator('.unsaved-items')
    const okBtn = modal.locator('.button.confirm', { hasText: /^OK$/ })
    const before = await page.evaluate(() => window._init_time)

    // 1. Focus-only owed write does NOT trigger beforeunload (excludes mobile focus hint alone)
    const focusDocId = await findFocusDocId()
    activeTargetId = focusDocId
    const postsBeforeFocus = writeAck.posts()
    writeAck.hold()
    await page.evaluate(() => {
      localStorage.setItem('mindpage_focus_index', String(Date.now() + 60_000))
      ;(window as any)._focus()
    })
    await expect.poll(() => writeAck.posts(), { timeout: 10_000 }).toBeGreaterThan(postsBeforeFocus)
    expect(await page.evaluate(() => window.__hiddenSettled('focus')), 'focus write is actively owed').toBe(false)
    expect(await page.evaluate(n => window.__hiddenSettled(n), STORE_NAME), 'app store still settled').toBe(true)
    expect(await askUnload(), 'focus-only owed state does not prompt on beforeunload').toBe('')
    await page.waitForTimeout(550)
    await expect(modal, 'no kept-page notice for focus-only debt').toBeHidden()
    writeAck.release()
    await expect.poll(() => page.evaluate(() => window.__hiddenSettled('focus')), { timeout: 10_000 }).toBe(true)

    // 2. Hidden-only app-store debt (Write ack held): beforeunload + kept-page notice + window._reload() Cancel + clean after release
    activeTargetId = storeDocId
    const postsBeforeStore1 = writeAck.posts()
    writeAck.hold()
    await page.evaluate(l => void ((window._item(l, true)!.global_store as any).v = 1), LABEL)
    await expect.poll(() => writeAck.posts(), { timeout: 10_000 }).toBeGreaterThan(postsBeforeStore1)
    expect(await page.evaluate(n => window.__hiddenSettled(n), STORE_NAME), 'store write is actively owed').toBe(false)

    // 2a. Hidden-only beforeunload and kept-page notice
    expect(await askUnload(), 'hidden-only debt asks on beforeunload').toBe('Leave with work pending?')
    await expect(list, 'kept-page notice lists hidden app state').toBeVisible({ timeout: 10_000 })
    await expect(modal).toContainText('When the page was about to go, hidden app state was not confirmed saved:')
    expect(await list.locator('li').allTextContents()).toEqual(['Hidden app state (save unconfirmed)'])
    const noticeText = (await modal.textContent()) ?? ''
    expect(noticeText, 'no store doc id leaked').not.toContain(storeDocId)
    expect(noticeText, 'no store name leaked').not.toContain(STORE_NAME)
    await okBtn.click()
    await expect(modal).toBeHidden()

    // 2b. Hidden-only window._reload() asks and Cancel keeps the page
    const hiddenReload = page.evaluate(() => (window as any)._reload() as Promise<boolean>)
    await expect(modal, 'window._reload() prompts for hidden-only debt').toContainText('Reload with hidden app state unconfirmed?', {
      timeout: 10_000,
    })
    expect(await list.locator('li').allTextContents()).toEqual(['Hidden app state (save unconfirmed)'])
    expect(await overlayClasses(), 'no loading overlay while reload modal is open').toEqual({ visible: false, translucent: false })
    await modal.locator('.button.cancel', { hasText: /^Cancel$/ }).click()
    expect(await hiddenReload, 'cancelled hidden-only reload returns false').toBe(false)
    await expect(modal).toBeHidden()
    expect(await page.evaluate(() => window._init_time), 'no reload after Cancel').toBe(before)

    // 2c. Release Write ack -> settled and clean on beforeunload
    writeAck.release()
    await expect.poll(() => page.evaluate(n => window.__hiddenSettled(n), STORE_NAME), { timeout: 10_000 }).toBe(true)
    expect((await serverStore()).item.v, 'hidden store v=1 committed').toBe(1)
    expect(await askUnload(), 'beforeunload stays quiet after release').toBe('')
    await page.waitForTimeout(550)
    await expect(modal, 'no kept-page notice after release').toBeHidden()

    // 3. Late arrival on window._reload() while its question is QUEUED behind another modal
    const postsBeforeStore2 = writeAck.posts()
    writeAck.hold()
    await page.evaluate(() => {
      ;(window as any).__e2eReleasePush = (window as any)._hold_reload('e2e_late_push', 'late push')
      ;(window as any)._modal('blocker before reload question', { confirm: 'OK' })
    })
    await expect(modal, 'blocker modal is visible').toContainText('blocker before reload question', { timeout: 5_000 })
    const queuedReload = page.evaluate(() => (window as any)._reload() as Promise<boolean>)
    // Hidden work arrives while window._reload()'s question is still queued behind the blocker
    await page.evaluate(l => void ((window._item(l, true)!.global_store as any).v = 2), LABEL)
    await expect.poll(() => writeAck.posts(), { timeout: 10_000 }).toBeGreaterThan(postsBeforeStore2)
    expect(await page.evaluate(n => window.__hiddenSettled(n), STORE_NAME), 'late hidden write is owed').toBe(false)

    await okBtn.click()
    await expect(modal, 'queued reload question opens with its pre-arrival push-only snapshot').toContainText(
      'Reload with one push pending?',
      { timeout: 10_000 }
    )
    expect(await list.locator('li').allTextContents()).toEqual(['late push (not pushed yet)'])
    // Clicking Reload must intercept before bypass, NOT navigate, and show the updated question once
    await modal.locator('.button.confirm', { hasText: /^Reload$/ }).click()
    await expect(modal, 'updated reload question opens once with mixed work heading (no imprecise count)').toContainText(
      'Reload with work pending?',
      { timeout: 10_000 }
    )
    expect(await page.evaluate(() => window._init_time), 'late arrival stopped reload before navigation').toBe(before)
    expect((await list.locator('li').allTextContents()).sort()).toEqual(
      ['Hidden app state (save unconfirmed)', 'late push (not pushed yet)'].sort()
    )
    await modal.locator('.button.cancel', { hasText: /^Cancel$/ }).click()
    expect(await queuedReload, 'cancelling updated late-arrival question returns false').toBe(false)
    await expect(modal).toBeHidden()
    await page.evaluate(() => (window as any).__e2eReleasePush?.())
    writeAck.release()
    await expect.poll(() => page.evaluate(n => window.__hiddenSettled(n), STORE_NAME), { timeout: 10_000 }).toBe(true)

    // 4. Persisted pageshow restore with hidden-only debt asks instead of reloading, and deliberate Reload bypasses beforeunload
    const postsBeforeStore3 = writeAck.posts()
    writeAck.hold()
    await page.evaluate(l => void ((window._item(l, true)!.global_store as any).v = 3), LABEL)
    await expect.poll(() => writeAck.posts(), { timeout: 10_000 }).toBeGreaterThan(postsBeforeStore3)
    expect(await page.evaluate(n => window.__hiddenSettled(n), STORE_NAME), 'store v=3 owed before restore').toBe(false)

    await restore(page)
    await expect(modal, 'restore prompts instead of silent reload when hidden app state is owed').toContainText(
      'MindPage was restored from the browser',
      { timeout: 10_000 }
    )
    expect(await list.locator('li').allTextContents()).toEqual(['Hidden app state (save unconfirmed)'])
    expect(await page.evaluate(() => window._init_time), 'restore did not silently reload').toBe(before)

    const seenAfterConfirm = dialogs(page)
    const loadAfterRestore = page.waitForEvent('load')
    await modal.locator('.button.extra', { hasText: /^Reload$/ }).click().catch(() => {})
    await loadAfterRestore
    writeAck.release()
    await waitForApp(page)
    expect(seenAfterConfirm, 'confirmed Reload keeps the beforeunload bypass').toEqual([])
    const afterRestoreInit = await page.evaluate(() => window._init_time)
    expect(afterRestoreInit, 'confirmed Reload loaded a fresh page').toBeGreaterThan(before)

    // 5. reloadPage() overlay decision with hidden-only debt: unconfirmed /_clear_cache reload triggers beforeunload and does NOT paint a stuck overlay
    // Let the reloaded Write channel finish its initial handshake and drain replayed/startup writes before rearming the hold
    await waitForStartupSettled(page)
    await expect.poll(() => page.evaluate(n => window.__hiddenSettled(n), STORE_NAME), { timeout: 15_000 }).toBe(true)
    const postsBeforeOverlay = writeAck.posts()
    writeAck.hold()
    await page.evaluate(l => void ((window._item(l, true)!.global_store as any).v = 4), LABEL)
    await expect.poll(() => writeAck.posts(), { timeout: 10_000 }).toBeGreaterThan(postsBeforeOverlay)
    expect(await page.evaluate(n => window.__hiddenSettled(n), STORE_NAME), 'store v=4 owed before /_clear_cache').toBe(false)

    const overlayDialogs: string[] = []
    page.removeAllListeners('dialog')
    page.once('dialog', d => {
      overlayDialogs.push(d.type())
      void d.dismiss()
    })
    await page.evaluate(() => void window._create('/_clear_cache', { command: true }))
    await expect.poll(() => overlayDialogs, { timeout: 15_000 }).toEqual(['beforeunload'])
    expect(await overlayClasses(), 'reloadPage leaves loading overlay hidden when beforeunload can ask for hidden state').toEqual({
      visible: false,
      translucent: false,
    })
    expect(await page.evaluate(() => window._init_time), 'dismissed beforeunload kept page').toBe(afterRestoreInit)

    // 6. Explicit sign-out asks once before discarding owed hidden state, then reloads with NO browser beforeunload prompt
    writeAck.release()
    page.removeAllListeners('dialog')
    page.once('dialog', d => void d.accept())
    await page.reload()
    await waitForApp(page)
    await waitForStartupSettled(page)
    await expect.poll(() => page.evaluate(n => window.__hiddenSettled(n), STORE_NAME), { timeout: 15_000 }).toBe(true)
    const postsBeforeSignOut = writeAck.posts()
    writeAck.hold()
    await page.evaluate(l => void ((window._item(l, true)!.global_store as any).v = 5), LABEL)
    await expect.poll(() => writeAck.posts(), { timeout: 10_000 }).toBeGreaterThan(postsBeforeSignOut)
    expect(await page.evaluate(n => window.__hiddenSettled(n), STORE_NAME), 'store v=5 owed before sign-out').toBe(false)

    const signOutDialogs: string[] = []
    page.removeAllListeners('dialog')
    page.on('dialog', d => {
      signOutDialogs.push(d.type())
      void d.accept()
    })
    const loadAfterSignOut = page.waitForEvent('load')
    await page.evaluate(() => void window._create('/_signout', { command: true }))
    const discardModal = page.locator('.background.visible .modal')
    await expect(discardModal, 'voluntary /_signout asks before discarding owed hidden state').toContainText(
      "Signing out can permanently discard changes on this device that haven't reached the server.",
      { timeout: 10_000 },
    )
    await expect(discardModal.locator('.button.cancel', { hasText: /^Stay Signed In$/ })).toBeVisible()
    await discardModal.locator('.button.extra', { hasText: /^Sign Out & Discard$/ }).click()
    await loadAfterSignOut
    expect(signOutDialogs, 'explicit sign-out triggers no beforeunload prompt for cleared hidden state').toEqual([])
    await expect(page.getByText('Stay Anonymous', { exact: true })).toBeVisible({ timeout: 30_000 })
    expect(pageErrors, 'no pageerror').toEqual([])
  } finally {
    await page.evaluate(() => localStorage.removeItem('mindpage_focus_index')).catch(() => {})
    await writeAck.stop()
    for (const id of [itemId, storeDocId]) await firestore().collection('items').doc(id).delete().catch(() => {})
  }
})

test('wake nudge: outside an iPhone, a silent cut holds the restart with zero dispatches and logs the reason', async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'platform', { get: () => 'MacIntel', configurable: true })
  })
  const cut = await installSilentCut(page)
  const debugLogs: string[] = []
  page.on('console', msg => {
    if (msg.type() === 'debug') debugLogs.push(msg.text())
  })
  try {
    await loadReturning(page)
    const instanceId = await instanceRecorded(page)
    expect(await page.evaluate(() => navigator.platform), 'explicit non-iPhone platform').toBe('MacIntel')
    const before = await page.evaluate(() => window._init_time)
    await cut.arm()
    cut.release()
    await page.evaluate(() => {
      window._wake_nudge_restart = true
      ;(window as any).__e2e_online_dispatches = 0
      window.addEventListener('online', () => (window as any).__e2e_online_dispatches++)
    })
    await setVisibility(page, 'hidden')
    await setVisibility(page, 'visible', 180_000)
    await expect.poll(() => page.evaluate(() => window._wake_nudge?.outcome ?? null), { timeout: 8_000 }).toBe('held')
    const nudge = await page.evaluate(() => window._wake_nudge)
    expect(nudge?.reason, 'published hold token stays unchanged').toBe("not the phone's app")
    expect(await page.evaluate(() => (window as any).__e2e_online_dispatches), 'zero synthetic online dispatches').toBe(0)
    expect(await page.evaluate(() => window._init_time), 'no reload').toBe(before)
    const heldRe = /^wake: away 3m; no answer in \d+\.\d s; restart held \(not an iPhone\)$/
    const wakeLines = debugLogs.filter(l => l.startsWith('wake: '))
    expect(wakeLines.length, 'exactly one wake log line').toBe(1)
    expect(wakeLines[0], 'held log line with corrected human-readable reason').toMatch(heldRe)
    await expect
      .poll(async () => (await instanceRecord(instanceId)).wakes?.at(-1)?.reason ?? null, { timeout: 10_000 })
      .toBe("not the phone's app")
  } finally {
    await cut.stop()
  }
})

test("wake nudge: in an iPhone browser (not standalone), a closed peer tab's unacknowledged edit stays un-replayed, clean solo wakes measure dry restart with zero dispatches even with the switch on, and recovery skips the nudge", async ({
  page,
  context,
}) => {
  await asPhoneBrowser(page)
  await installServerReadSpy(page)
  const itemId = `e2e_wake_browser_${Date.now()}`
  const label = `#${itemId}`
  const INITIAL = `${label}\ninitial`
  const X = `${label}\npeer_tab_edit_X`
  const Y = `${label}\nother_device_edit_Y`
  await writeAliceItem(itemId, INITIAL)

  const cut = await installSilentCut(page)
  const writeAck = await installWriteAckHold(page, itemId)
  const { decryptWithSecret } = await import('../../src/crypto.js')
  const serverText = async () => {
    const snap = await firestore().doc(`items/${itemId}`).get()
    expect(snap.exists, 'item exists on server').toBe(true)
    return JSON.parse(await decryptWithSecret(snap.data()!.cipher, secretFor(ALICE, PHRASE))).text as string
  }
  const waitWritesClean = () =>
    page.evaluate(() =>
      Promise.race([
        window.firebase.firestore.waitForPendingWrites(window.firebase.firestore.getFirestore(window.firebase)),
        new Promise((_, reject) => setTimeout(() => reject(new Error('timed out waiting for pending writes')), 10_000)),
      ])
    )
  const pageErrors: string[] = []
  const consoleErrors: string[] = []
  const debugLogs: string[] = []
  const emulatorHost = process.env.FIRESTORE_EMULATOR_HOST ?? '127.0.0.1:8080'
  const projectId = laneProjectId()
  let peer: Page | null = null
  const tabLockCount = () =>
    page.evaluate(async () => (await navigator.locks.query()).held?.filter(l => l.name?.startsWith('mindpage-tab:')).length ?? 0)
  try {
    await loadReturning(page)
    const instanceId = await instanceRecorded(page)
    const wakeItemReads = () =>
      page.evaluate(() => ((window as any).__e2e_server_reads as string[]).filter(p => /^items\/[^/]+$/.test(p)))
    const instanceReadCount = () =>
      page.evaluate(
        id => ((window as any).__e2e_server_reads as string[]).filter(p => p === `instances/${id}`).length,
        instanceId
      )
    await expect.poll(() => page.evaluate(l => window._item(l, true)?.text ?? '', label), { timeout: 15_000 }).toBe(INITIAL)
    await waitForStartupSettled(page)
    page.on('pageerror', e => pageErrors.push(e.message))
    page.on('console', msg => {
      if (msg.type() === 'debug') debugLogs.push(msg.text())
      if (msg.type() !== 'error') return
      if (isEmulatorChannel400({ text: msg.text(), location: msg.location(), argsCount: msg.args().length }, { emulatorHost, projectId })) return
      consoleErrors.push(msg.text())
    })
    expect(
      await page.evaluate(() => ({ platform: navigator.platform, standalone: (navigator as { standalone?: unknown }).standalone })),
      'emulated iPhone browser tab (not standalone)'
    ).toEqual({ platform: 'iPhone', standalone: false })
    const before = await page.evaluate(() => window._init_time)

    await cut.arm()
    cut.release()
    const handshakesAtCut = cut.stats().handshakes
    await page.evaluate(() => {
      ;(window as any).__e2e_online_dispatches = 0
      window.addEventListener('online', () => (window as any).__e2e_online_dispatches++)
    })

    // 1. Released default (switch off): held as restart-off (not platform), measures dry restart with zero dispatches
    await setVisibility(page, 'hidden')
    await setVisibility(page, 'visible', 180_000)
    await expect.poll(() => page.evaluate(() => window._wake_nudge?.outcome ?? null), { timeout: 8_000 }).toBe('held')
    const nudge1 = await page.evaluate(() => window._wake_nudge!)
    expect(nudge1.reason, 'iPhone browser holds for switch off, not platform').toBe('the restart is off')
    await expect.poll(() => page.evaluate(() => window._wake_nudge_measure?.dry?.outcome ?? null), { timeout: 5_000 }).toBe('restart')
    expect((await wakeItemReads()).length, 'server-read spy saw the wake items/ read').toBeGreaterThanOrEqual(1)
    expect(await instanceReadCount(), 'wake read never targets instances/<id>').toBe(0)
    expect(await page.evaluate(() => (window as any).__e2e_online_dispatches), 'zero dispatches with switch off').toBe(0)
    expect(cut.stats().handshakes, 'no Listen stream restart with switch off').toBe(handshakesAtCut)
    await waitWritesClean()

    // 2. Even with window._wake_nudge_restart = true, an open peer tab B yields dry held (another window) and zero dispatches
    peer = await context.newPage()
    await peer.goto('/')
    await waitForApp(peer)
    await expect.poll(() => peer!.evaluate(l => window._item(l, true)?.text ?? '', label), { timeout: 15_000 }).toBe(INITIAL)
    await expect.poll(tabLockCount, { timeout: 15_000 }).toBe(2)
    await waitWritesClean()
    await page.evaluate(() => {
      window._wake_nudge_restart = true
    })
    await setVisibility(page, 'hidden')
    await setVisibility(page, 'visible', 180_000)
    await expect
      .poll(
        () =>
          page.evaluate(
            prev => (window._wake_nudge && window._wake_nudge.time !== prev ? window._wake_nudge.outcome : null),
            nudge1.time
          ),
        { timeout: 8_000 }
      )
      .toBe('held')
    const nudge2 = await page.evaluate(() => window._wake_nudge!)
    expect(nudge2.reason, 'browser stays measurement-only even with switch on').toBe('the restart is off')
    await expect
      .poll(
        () =>
          page.evaluate(
            t => (window._wake_nudge_measure?.time === t ? window._wake_nudge_measure.dry : null),
            nudge2.time
          ),
        { timeout: 5_000 }
      )
      .toMatchObject({ outcome: 'held', reason: 'another window' })
    expect(await page.evaluate(() => (window as any).__e2e_online_dispatches), 'zero dispatches while second tab is open').toBe(0)
    await waitWritesClean()

    // 3. Peer tab B writes X through A's connection (ACK held on A), B closes after commit, another device writes Y;
    //    A wakes alone with the switch ON: dry check holds for pending writes, ZERO dispatches, X sent once, final Y preserved
    writeAck.hold()
    await peer.evaluate(([l, text]) => void window._item(l, true)!.write(text, ''), [label, X] as const)
    await expect.poll(serverText, { timeout: 10_000 }).toBe(X)
    expect(writeAck.posts(), 'A actually sent B edit once').toBe(1)
    expect((await saveState(page, label))?.saving, 'A has no local item save of its own').toBeFalsy()

    await peer.close()
    peer = null
    await expect.poll(tabLockCount, { timeout: 10_000 }).toBe(1)

    await writeAliceItem(itemId, Y)
    expect(await serverText(), 'server now holds Y').toBe(Y)

    await setVisibility(page, 'hidden')
    await setVisibility(page, 'visible', 180_000)
    await expect
      .poll(
        () =>
          page.evaluate(
            prev => (window._wake_nudge && window._wake_nudge.time !== prev ? window._wake_nudge.outcome : null),
            nudge2.time
          ),
        { timeout: 8_000 }
      )
      .toBeTruthy()
    const nudge3 = await page.evaluate(() => window._wake_nudge!)
    await expect
      .poll(
        () =>
          page.evaluate(
            t => (window._wake_nudge_measure?.time === t ? window._wake_nudge_measure.dry?.outcome ?? null : null),
            nudge3.time
          ),
        { timeout: 5_000 }
      )
      .toBeTruthy()
    const dry3 = await page.evaluate(() => window._wake_nudge_measure?.dry ?? null)

    writeAck.release()
    await waitWritesClean()
    expect(
      {
        outcome: nudge3.outcome,
        reason: nudge3.reason ?? null,
        dryOutcome: dry3?.outcome ?? null,
        dryReason: dry3?.outcome === 'held' ? dry3.reason : null,
        dispatches: await page.evaluate(() => (window as any).__e2e_online_dispatches),
        handshakes: cut.stats().handshakes,
        posts: writeAck.posts(),
        server: await serverText(),
      },
      'closed peer unacknowledged write stayed un-replayed (one send of X, final Y, zero dispatches, dry pending-writes hold)'
    ).toEqual({
      outcome: 'held',
      reason: 'the restart is off',
      dryOutcome: 'held',
      dryReason: 'could not confirm pending writes cleared',
      dispatches: 0,
      handshakes: handshakesAtCut,
      posts: 1,
      server: Y,
    })

    // 4. Clean solo wake in the iPhone browser EVEN WITH THE SWITCH SET: records dry restart with ZERO dispatches
    await setVisibility(page, 'hidden')
    await setVisibility(page, 'visible', 180_000)
    await expect
      .poll(
        () =>
          page.evaluate(
            prev => (window._wake_nudge && window._wake_nudge.time !== prev ? window._wake_nudge.outcome : null),
            nudge3.time
          ),
        { timeout: 8_000 }
      )
      .toBe('held')
    const nudge4 = await page.evaluate(() => window._wake_nudge!)
    expect(nudge4.reason, 'clean solo browser wake still does not dispatch even with switch on').toBe('the restart is off')
    await expect
      .poll(
        () =>
          page.evaluate(
            t => (window._wake_nudge_measure?.time === t ? window._wake_nudge_measure.dry?.outcome ?? null : null),
            nudge4.time
          ),
        { timeout: 5_000 }
      )
      .toBe('restart')
    expect(await page.evaluate(() => (window as any).__e2e_online_dispatches), 'zero synthetic online dispatches on clean solo browser wake').toBe(0)
    expect(cut.stats().handshakes, 'no Listen stream restart on clean solo browser wake').toBe(handshakesAtCut)
    expect(writeAck.posts(), 'X still sent once only').toBe(1)
    expect(await page.evaluate(() => window._init_time), 'no reload').toBe(before)

    // Exact filtered wake console sequence across all four phases (order and count, no duplicates or reordering)
    const wakeLines = () => debugLogs.filter(l => l.startsWith('wake: '))
    await expect.poll(() => wakeLines().length, { timeout: 10_000 }).toBe(8)
    const lines = wakeLines()
    const restartOffRe = /^wake: away 3m; no answer in \d+\.\d s; restart held \(the restart is off\)$/
    expect(lines[0], 'log 0: switch-off hold').toMatch(restartOffRe)
    expect(lines[1], 'log 1: switch-off dry restart').toBe('wake: with the proposed write check it would have requested a restart')
    expect(lines[2], 'log 2: open-peer hold').toMatch(restartOffRe)
    expect(lines[3], 'log 3: open-peer dry hold').toBe('wake: with the proposed write check it would have held (another window)')
    expect(lines[4], 'log 4: closed-peer hold').toMatch(restartOffRe)
    expect(lines[5], 'log 5: closed-peer dry pending-writes hold').toBe(
      'wake: with the proposed write check it would have held (could not confirm pending writes cleared)'
    )
    expect(lines[6], 'log 6: clean solo hold with switch on').toMatch(restartOffRe)
    expect(lines[7], 'log 7: clean solo dry restart with switch on').toBe(
      'wake: with the proposed write check it would have requested a restart'
    )

    // 5. Recovery return skips the wake nudge (verified via installServerReadSpy: zero increment across 3m return, no sleep)
    const readsBeforeRecovery = await wakeItemReads()
    expect(readsBeforeRecovery.length, 'earlier wake items/ reads were observed by spy').toBeGreaterThanOrEqual(4)
    expect(new Set(readsBeforeRecovery).size, 'every wake read used a distinct items/<id>').toBe(readsBeforeRecovery.length)
    expect(await instanceReadCount(), 'zero instance document reads across all four wakes').toBe(0)
    await page.evaluate(() => {
      window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: false }))
    })
    await setVisibility(page, 'hidden')
    await setVisibility(page, 'visible', 180_000)
    await expect(page.locator('.background.visible .modal'), 'recovery warning opens on post-pagehide return').toBeVisible({ timeout: 5_000 })
    expect((await wakeItemReads()).length, 'zero new wake server reads across recovery return').toBe(readsBeforeRecovery.length)
    expect(await page.evaluate(() => window._wake_nudge?.time ?? null), 'no wake nudge started while recovering').toBe(nudge4.time)
    expect(await page.evaluate(() => (window as any).__e2e_online_dispatches), 'zero dispatches throughout').toBe(0)
    expect(pageErrors, 'no pageerror').toEqual([])
    expect(consoleErrors, 'no console error').toEqual([])
  } finally {
    if (peer) await peer.close().catch(() => {})
    await writeAck.stop()
    await cut.stop()
    await firestore().collection('items').doc(itemId).delete().catch(() => {})
  }
})

// Defers only the FIRST items/<id> getDocFromServer call (wake/probe read) after `__e2e_defer_first = true`
function installDeferredFirstInstanceRead(page: Page) {
  return page.addInitScript(() => {
    ;(window as any).__e2e_defer_first = false
    ;(window as any).__e2e_first_deferred = false
    ;(window as any).__e2e_reject_first = null
    let fb: any
    Object.defineProperty(window, 'firebase', {
      configurable: true,
      get: () => fb,
      set(v) {
        fb = v
        let fs: any
        Object.defineProperty(fb, 'firestore', {
          configurable: true,
          get: () => fs,
          set(f) {
            fs = f
            let raw: any
            Object.defineProperty(fs, 'getDocFromServer', {
              configurable: true,
              enumerable: true,
              get: () =>
                raw &&
                function (this: unknown, ref: any, ...rest: unknown[]) {
                  const p = ref?.path ?? String(ref)
                  if ((window as any).__e2e_defer_first && p.startsWith('items/')) {
                    ;(window as any).__e2e_defer_first = false
                    ;(window as any).__e2e_first_deferred = true
                    return new Promise((_, reject) => {
                      ;(window as any).__e2e_reject_first = reject
                    })
                  }
                  return raw.call(this, ref, ...rest)
                },
              set(fn) {
                raw = fn
              },
            })
          },
        })
      },
    })
  })
}

test('wake nudge: in the phone app with the released default, a silent cut holds with the restart off and zero dispatches', async ({
  page,
}) => {
  await asPhoneApp(page)
  const cut = await installSilentCut(page)
  const debugLogs: string[] = []
  page.on('console', msg => {
    if (msg.type() === 'debug') debugLogs.push(msg.text())
  })
  try {
    await loadReturning(page)
    await instanceRecorded(page)
    await waitForStartupSettled(page)
    const before = await page.evaluate(() => window._init_time)
    await cut.arm()
    cut.release()
    const handshakesAtCut = cut.stats().handshakes
    await page.evaluate(() => {
      ;(window as any).__e2e_online_dispatches = 0
      window.addEventListener('online', () => (window as any).__e2e_online_dispatches++)
    })
    // window._wake_nudge_restart is intentionally unset (the released default)
    await setVisibility(page, 'hidden')
    await setVisibility(page, 'visible', 180_000)
    await expect.poll(() => page.evaluate(() => window._wake_nudge?.outcome ?? null), { timeout: 8_000 }).toBe('held')
    const nudge = await page.evaluate(() => window._wake_nudge)
    expect(nudge?.reason, 'released default holds timer restart').toBe('the restart is off')
    expect(await page.evaluate(() => (window as any).__e2e_online_dispatches), 'zero synthetic online dispatches').toBe(0)
    expect(cut.stats().handshakes, 'no Listen stream restart').toBe(handshakesAtCut)
    expect(await page.evaluate(() => window._init_time), 'no reload').toBe(before)
    await expect.poll(() => page.evaluate(() => window._wake_nudge_measure?.dry?.outcome ?? null), { timeout: 5_000 }).toBe('restart')
    const heldRe = /^wake: away 3m; no answer in \d+\.\d s; restart held \(the restart is off\)$/
    const wakeLines = () => debugLogs.filter(l => l.startsWith('wake: '))
    await expect.poll(() => wakeLines().length, { timeout: 5_000 }).toBe(2)
    expect(wakeLines()[0], 'held log line with reason').toMatch(heldRe)
    expect(wakeLines()[1], 'dry decision log line').toBe('wake: with the proposed write check it would have requested a restart')
    expect(await page.evaluate(() => window._wake_nudge_measure?.time), 'measure.time matches nudge.time').toBe(nudge?.time)
  } finally {
    await cut.stop()
  }
})

test('wake nudge: in the phone app with the released default, an unavailable rejection holds with the restart off and zero dispatches', async ({
  page,
}) => {
  await asPhoneApp(page)
  await installDeferredFirstInstanceRead(page)
  const pageErrors: string[] = []
  const debugLogs: string[] = []
  page.on('pageerror', e => pageErrors.push(e.message))
  page.on('console', msg => {
    if (msg.type() === 'debug') debugLogs.push(msg.text())
  })
  await loadReturning(page)
  await instanceRecorded(page)
  await waitForStartupSettled(page)
  const before = await page.evaluate(() => window._init_time)
  await page.evaluate(() => {
    ;(window as any).__e2e_online_dispatches = 0
    window.addEventListener('online', () => (window as any).__e2e_online_dispatches++)
    ;(window as any).__e2e_defer_first = true
  })
  // window._wake_nudge_restart is intentionally unset (the released default)
  await setVisibility(page, 'hidden')
  await setVisibility(page, 'visible', 180_000)
  await expect.poll(() => page.evaluate(() => (window as any).__e2e_first_deferred), { timeout: 5_000 }).toBe(true)
  await page.evaluate(async () => {
    ;(window as any).__e2e_reject_first({ code: 'unavailable' })
    await navigator.locks?.query?.()
  })
  await expect(page.locator('.sync-sign.rejected:not(.warn):not(.checking)'), 'unavailable rejection shows orange .rejected class').toBeVisible({ timeout: 5_000 })
  await expect(page.locator('.sync-sign.rejected .sync-sign-label')).toHaveText('Sync check unsuccessful')
  await expect.poll(() => page.evaluate(() => window._wake_nudge?.outcome ?? null), { timeout: 5_000 }).toBe('held')
  const nudge = await page.evaluate(() => window._wake_nudge)
  expect(nudge?.reason, 'released default holds unavailable restart').toBe('the restart is off')
  expect(await page.evaluate(() => (window as any).__e2e_online_dispatches), 'zero synthetic online dispatches').toBe(0)
  expect(await page.evaluate(() => window._init_time), 'no reload').toBe(before)
  await expect.poll(() => page.evaluate(() => window._wake_nudge_measure?.dry?.outcome ?? null), { timeout: 5_000 }).toBe('restart')
  const wakeLines = () => debugLogs.filter(l => l.startsWith('wake: '))
  await expect.poll(() => wakeLines().length, { timeout: 5_000 }).toBe(2)
  expect(wakeLines()[0], 'held log line for unavailable').toBe(
    'wake: away 3m; the read failed (unavailable); restart held (the restart is off)'
  )
  expect(wakeLines()[1], 'dry decision log line for unavailable').toBe(
    'wake: with the proposed write check it would have requested a restart'
  )
  expect(await page.evaluate(() => window._wake_nudge_measure?.time), 'measure.time matches nudge.time').toBe(nudge?.time)
  expect(pageErrors, 'no pageerror').toEqual([])
})

test('wake nudge: another open window holds the restart until that window closes', async ({ page, context }) => {
  await asPhoneApp(page)
  const sentinelId = `e2e_wake_peer_${Date.now()}`
  const label = `#${sentinelId}`
  const initial = `${label}\ninitial`
  const updated = `${label}\nupdated_after_peer_closed`
  await writeAliceItem(sentinelId, initial)
  const cut = await installSilentCut(page)
  let peer: Page | null = null
  const tabLockCount = () =>
    page.evaluate(async () => (await navigator.locks.query()).held?.filter(l => l.name?.startsWith('mindpage-tab:')).length ?? 0)
  try {
    await loadReturning(page)
    await instanceRecorded(page)
    await expect.poll(() => page.evaluate(l => window._item(l, true)?.text ?? '', label), { timeout: 15_000 }).toBe(initial)
    const before = await page.evaluate(() => window._init_time)

    // Open a second window of the same origin so it holds a second mindpage-tab: lock
    peer = await context.newPage()
    await peer.goto('/')
    await expect.poll(tabLockCount, { timeout: 15_000 }).toBe(2)

    await cut.arm()
    await writeAliceItem(sentinelId, updated)
    cut.release()
    await page.evaluate(() => {
      window._wake_nudge_restart = true
      ;(window as any).__e2e_online_dispatches = 0
      window.addEventListener('online', () => (window as any).__e2e_online_dispatches++)
    })

    // 1. With another window open: restart is held with reason `another window` and zero dispatches
    await setVisibility(page, 'hidden')
    await setVisibility(page, 'visible', 180_000)
    await expect.poll(() => page.evaluate(() => window._wake_nudge?.outcome ?? null), { timeout: 8_000 }).toBe('held')
    expect(await page.evaluate(() => window._wake_nudge?.reason ?? null)).toBe('another window')
    expect(await page.evaluate(() => (window as any).__e2e_online_dispatches), 'zero dispatches while another window is open').toBe(0)
    expect(await page.evaluate(l => window._item(l, true)?.text ?? '', label), 'still stale while held').toBe(initial)

    // 2. Close the second window, confirm its tab lock is gone, then the next return restarts
    await peer.close()
    peer = null
    await expect.poll(tabLockCount, { timeout: 10_000 }).toBe(1)

    await setVisibility(page, 'hidden')
    await setVisibility(page, 'visible', 180_000)
    await expect.poll(() => page.evaluate(l => window._item(l, true)?.text ?? '', label), { timeout: 8_000 }).toBe(updated)
    expect(await page.evaluate(() => window._wake_nudge?.outcome ?? null)).toBe('restart')
    expect(await page.evaluate(() => (window as any).__e2e_online_dispatches), 'one dispatch once alone').toBe(1)
    expect(await page.evaluate(() => window._init_time), 'no reload').toBe(before)
  } finally {
    if (peer) await peer.close().catch(() => {})
    await cut.stop()
    await firestore().collection('items').doc(sentinelId).delete().catch(() => {})
  }
})

test('wake nudge: a standalone probe taking over cancels an active nudge so a late unavailable rejection records and dispatches nothing', async ({
  page,
}) => {
  await asPhoneApp(page)
  await installDeferredFirstInstanceRead(page)
  const pageErrors: string[] = []
  page.on('pageerror', e => pageErrors.push(e.message))
  await loadReturning(page)
  await instanceRecorded(page)
  const before = await page.evaluate(() => window._init_time)
  await page.evaluate(() => {
    window._wake_nudge_restart = true
    ;(window as any).__e2e_online_dispatches = 0
    window.addEventListener('online', () => (window as any).__e2e_online_dispatches++)
    ;(window as any).__e2e_defer_first = true
  })

  // 1. Start a nudge whose first read is deferred
  await setVisibility(page, 'hidden')
  await setVisibility(page, 'visible', 180_000)
  await expect.poll(() => page.evaluate(() => (window as any).__e2e_first_deferred), { timeout: 5_000 }).toBe(true)

  // 2. Standalone probe takes over, then reject the older nudge's deferred read as `unavailable`
  // (which WOULD dispatch a fast restart under `_wake_nudge_restart = true` if not cancelled)
  const probeOutcome = await page.evaluate(async () => {
    const p = window._probe_liveness(1_860_000)
    ;(window as any).__e2e_reject_first({ code: 'unavailable' })
    const outcome = await p
    await navigator.locks?.query?.() // flush any lock query that an uncancelled nudge would have started
    return outcome
  })
  expect(probeOutcome, 'standalone probe ends ok').toBe('ok')
  expect(await page.evaluate(() => window._wake_nudge ?? null), 'cancelled nudge recorded nothing').toBeNull()
  expect(await page.evaluate(() => (window as any).__e2e_online_dispatches), 'cancelled nudge dispatched nothing').toBe(0)
  expect(await page.evaluate(() => window._init_time), 'no reload').toBe(before)
  expect(pageErrors, 'no pageerror').toEqual([])
})
test('wake measure: with the switch off on the phone app, a silent cut logs held, dry would-have-restarted, and late answer when the cut ends without reloading or dispatching online', async ({
  page,
}) => {
  await asPhoneApp(page)
  const sentinelId = `e2e_sync_cut_${Date.now()}`
  const sentinelLabel = `#${sentinelId}`
  const sentinelInitial = `${sentinelLabel}\nbefore cut`
  const sentinelUpdated = `${sentinelLabel}\nremote behind cut`
  const localLabel = `#e2e_sync_local_${Date.now()}`
  let localSavedId: string | null = null
  let refusedDeletes = 0
  await writeAliceItem(sentinelId, sentinelInitial)
  const cut = await installSilentCut(page)
  const pageErrors: string[] = []
  const debugLogs: string[] = []
  page.on('pageerror', e => pageErrors.push(e.message))
  page.on('console', msg => {
    if (msg.type() === 'debug') debugLogs.push(msg.text())
  })
  try {
    await loadReturning(page)
    const instanceId = await instanceRecorded(page)
    await expect.poll(() => page.evaluate(l => window._item(l, true)?.text ?? '', sentinelLabel), { timeout: 15_000 }).toBe(sentinelInitial)
    await waitForStartupSettled(page)
    const before = await page.evaluate(() => window._init_time)
    await cut.arm()
    await writeAliceItem(sentinelId, sentinelUpdated)
    cut.release()
    const handshakesAtCut = cut.stats().handshakes
    await page.evaluate(() => {
      ;(window as any).__e2e_online_dispatches = 0
      window.addEventListener('online', () => (window as any).__e2e_online_dispatches++)
    })
    // Switch intentionally OFF (released default)
    await setVisibility(page, 'hidden')
    await setVisibility(page, 'visible', 180_000)
    await expect(page.locator('.sync-sign.checking:not(.warn):not(.rejected)'), 'sign shows neutral Waiting while silent cut holds wake read').toBeVisible({ timeout: 2_500 })
    await expect(page.locator('.sync-sign .sync-sign-label')).toHaveText('Waiting for sync…')
    await expect(page.locator('.sync-sign')).toHaveText(/^Waiting for sync…( [12]s)?$/)
    expect(await page.evaluate(() => window._server_current), '_server_current stays true during silent cut (pins shortcut 1)').toBe(true)
    await expect(page.locator('.sync-sign.warn:not(.checking):not(.rejected)'), 'sign escalates to yellow .warn after 3 s').toBeVisible({ timeout: 5_000 })
    await expect(page.locator('.sync-sign.warn .sync-sign-label')).toHaveText('Waiting for sync…')
    await expect(page.locator('.sync-sign.warn .sync-sign-elapsed')).toHaveText(/^ \d+s$/)
    await expect(page.locator('.sync-sign.warn .sync-sign-elapsed')).toHaveAttribute('aria-hidden', 'true')
    await expect.poll(() => page.evaluate(() => window._wake_nudge?.outcome ?? null), { timeout: 8_000 }).toBe('held')
    await expect.poll(() => page.evaluate(() => window._wake_nudge_measure?.dry?.outcome ?? null), { timeout: 5_000 }).toBe('restart')

    const nudge = await page.evaluate(() => window._wake_nudge!)
    expect(nudge.reason, 'held because restart is off').toBe('the restart is off')
    const wakeLines = () => debugLogs.filter(l => l.startsWith('wake: '))
    await expect.poll(() => wakeLines().length, { timeout: 5_000 }).toBe(2)
    expect(wakeLines()[0], 'held log line').toMatch(/^wake: away 3m; no answer in \d+\.\d s; restart held \(the restart is off\)$/)
    expect(wakeLines()[1], 'dry line says would have requested a restart').toBe(
      'wake: with the proposed write check it would have requested a restart'
    )
    expect(await page.evaluate(() => (window as any).__e2e_online_dispatches), 'no online dispatch before cut ends').toBe(0)
    expect(cut.stats().handshakes, 'no Listen stream restart before cut ends').toBe(handshakesAtCut)

    // Dry publication writes the instance record immediately (no storage event needed)
    await expect
      .poll(async () => (await instanceRecord(instanceId)).wakes?.[0]?.dry?.outcome ?? null, { timeout: 10_000 })
      .toBe('restart')
    const first = await instanceRecord(instanceId)
    expect(Array.isArray(first.wakes) ? first.wakes.length : -1, 'instance doc holds one wake entry').toBe(1)
    const entry1 = first.wakes[0]
    expect(entry1.time, 'entry time matches wake attempt').toBe(nudge.time)
    expect(entry1.hidden_ms, 'entry hidden_ms recorded').toBeGreaterThanOrEqual(180_000)
    expect(entry1.outcome, 'entry outcome').toBe('held')
    expect(entry1.reason, 'entry hold reason').toBe('the restart is off')
    expect(entry1.trigger, 'entry trigger recorded').toBe('timer')
    expect(entry1.ms, 'entry ms').toBeGreaterThanOrEqual(2_500)
    expect(entry1.hide, 'hide sampled').toEqual({ ops: 0, owes: false })
    expect(entry1.woke, 'woke sampled').toEqual({ ops: 0, owes: false })
    expect(entry1.dry?.trigger, 'dry trigger').toBe('timer')
    expect(entry1.dry?.outcome, 'dry outcome').toBe('restart')
    expect(entry1.late, 'late not settled yet while cut').toBeUndefined()

    // A successful local write while Listen is still cut must NOT clear the warning
    await page.evaluate(l => void window._create(`${l}\nlocal write while cut`), localLabel)
    await expect.poll(async () => (localSavedId = await savedId(page, localLabel)), { timeout: 15_000 }).toBeTruthy()
    await expect.poll(async () => (await firestore().doc(`items/${localSavedId}`).get()).exists, { timeout: 15_000 }).toBe(true)
    await waitWritesSettled(page, localLabel)
    await expect(page.locator('.sync-sign.warn:not(.checking):not(.rejected)'), 'yellow warning survives successful local writes during cut').toBeVisible()
    await expect(page.locator('.sync-sign.warn .sync-sign-label')).toHaveText('Waiting for sync…')
    expect(await page.evaluate(l => window._item(l, true)?.text ?? '', sentinelLabel), 'remote edit still missing behind cut').toBe(sentinelInitial)

    // Watch DOM (children, class, and text) so any disappearance OR premature switch to green
    // before the remote edit lands is caught
    await page.evaluate(l => {
      ;(window as any).__e2e_premature_sync_sign = []
      const check = () => {
        if (window._item(l, true)?.text === (window as any).__e2e_expected_updated) return
        const el = document.querySelector<HTMLElement>('.sync-sign')
        const label = el?.querySelector('.sync-sign-label')?.textContent ?? ''
        if (
          !el ||
          !el.classList.contains('warn') ||
          el.classList.contains('checking') ||
          el.classList.contains('rejected') ||
          el.classList.contains('checked') ||
          label !== 'Waiting for sync…'
        ) {
          ;(window as any).__e2e_premature_sync_sign.push(el ? `${el.className}:${el.textContent ?? ''}` : 'absent')
        }
      }
      const obs = new MutationObserver(check)
      obs.observe(document.body, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['class'],
        characterData: true,
      })
      ;(window as any).__e2e_catchup_obs = obs
    }, sentinelLabel)
    await page.evaluate(u => { ;(window as any).__e2e_expected_updated = u }, sentinelUpdated)

    // End the silent cut so the original wake read settles on its own and remote edit arrives
    cut.restore()
    await expect(page.locator('.sync-sign.checked'), 'late catch-up confirms green').toBeVisible({ timeout: 15_000 })
    await expect(page.locator('.sync-sign .sync-sign-label')).toHaveText(/^Synced in \d+[smh]$/)
    await expect(page.locator('.sync-sign .sync-sign-elapsed')).toHaveCount(0)
    expect(await page.evaluate(l => window._item(l, true)?.text ?? '', sentinelLabel), 'remote edit already landed when green appeared').toBe(sentinelUpdated)
    await expect.poll(() => page.evaluate(() => window._wake_nudge_measure?.late?.outcome ?? null), { timeout: 15_000 }).toBe('ok')
    await expect(page.locator('.sync-sign'), 'green confirmation clears after 2 s').toHaveCount(0, { timeout: 6_000 })
    expect(
      await page.evaluate(() => {
        ;(window as any).__e2e_catchup_obs?.disconnect?.()
        return (window as any).__e2e_premature_sync_sign as string[]
      }),
      'warning stayed up (never cleared or switched to green) before remote edit landed'
    ).toEqual([])
    await expect.poll(() => wakeLines().length, { timeout: 5_000 }).toBe(3)
    expect(wakeLines()[2], 'late answer line after cut ends').toMatch(/^wake: the server answered \d+\.\d s after the wake$/)

    const measure = await page.evaluate(() => window._wake_nudge_measure)
    expect(measure?.time, 'measure belongs to this wake attempt').toBe(nudge.time)
    expect(measure?.dry?.outcome).toBe('restart')
    expect(measure?.late?.outcome).toBe('ok')
    expect(measure?.late?.ms).toBeGreaterThanOrEqual(2_500)

    // Late answer republishes and updates the same entry in place (no storage event needed)
    await expect
      .poll(async () => (await instanceRecord(instanceId)).wakes?.[0]?.late?.outcome ?? null, { timeout: 10_000 })
      .toBe('ok')
    const second = await instanceRecord(instanceId)
    expect(Array.isArray(second.wakes) ? second.wakes.length : -1, 'late result updated the same entry rather than appending').toBe(1)
    const entry2 = second.wakes[0]
    expect(entry2.time, 'same entry time').toBe(nudge.time)
    expect(entry2.trigger, 'trigger preserved after late merge').toBe('timer')
    expect(entry2.late?.outcome, 'late outcome written to emulator doc').toBe('ok')
    expect(entry2.late?.ms, 'late ms recorded').toBeGreaterThanOrEqual(2_500)
    expect(entry2.dry?.outcome, 'dry result preserved after late merge').toBe('restart')
    expect(entry2.hide, 'hide preserved').toEqual({ ops: 0, owes: false })
    expect(entry2.woke, 'woke preserved').toEqual({ ops: 0, owes: false })
    expect(await page.evaluate(() => (window as any).__e2e_online_dispatches), 'zero synthetic online dispatches').toBe(0)
    expect(await page.evaluate(() => window._init_time), 'page never reloaded').toBe(before)
    expect(pageErrors, 'no pageerror').toEqual([])
  } finally {
    await cut.stop()
    await page.evaluate(() => (window as any).__e2e_catchup_obs?.disconnect?.()).catch(() => {})
    await firestore().collection('items').doc(sentinelId).delete().catch(() => { refusedDeletes++ })
    if (localSavedId) await firestore().collection('items').doc(localSavedId).delete().catch(() => { refusedDeletes++ })
  }
  expect(refusedDeletes, 'all cleanup deletes accepted').toBe(0)
})

test('wake measure: a raw-SDK write with held acknowledgement keeps the page counter zero and makes the dry decision hold for pending writes', async ({
  page,
}) => {
  await asPhoneApp(page)
  const itemId = `e2e_wake_raw_write_${Date.now()}`
  const LABEL = `#${itemId}`
  const INITIAL = `${LABEL}\ninitial`
  const X = `${LABEL}\nraw sdk edit X`
  const Y = `${LABEL}\nother writer edit Y`
  await writeAliceItem(itemId, INITIAL)

  const cut = await installSilentCut(page)
  const writeAck = await installWriteAckHold(page, itemId)
  const { encryptWithSecret, decryptWithSecret } = await import('../../src/crypto.js')
  const serverText = async () => {
    const snap = await firestore().doc(`items/${itemId}`).get()
    expect(snap.exists, 'item exists on server').toBe(true)
    return JSON.parse(await decryptWithSecret(snap.data()!.cipher, secretFor(ALICE, PHRASE))).text as string
  }

  try {
    await loadReturning(page)
    await instanceRecorded(page)
    await expect.poll(() => page.evaluate(l => window._item(l, true)?.text ?? '', LABEL), { timeout: 15_000 }).toBe(INITIAL)
    const before = await page.evaluate(() => window._init_time)

    const pageErrors: string[] = []
    const consoleErrors: string[] = []
    const debugLogs: string[] = []
    const emulatorHost = process.env.FIRESTORE_EMULATOR_HOST ?? '127.0.0.1:8080'
    const projectId = laneProjectId()
    page.on('pageerror', e => pageErrors.push(e.message))
    page.on('console', msg => {
      if (msg.type() === 'debug') debugLogs.push(msg.text())
      if (msg.type() !== 'error') return
      if (isEmulatorChannel400({ text: msg.text(), location: msg.location(), argsCount: msg.args().length }, { emulatorHost, projectId })) return
      consoleErrors.push(msg.text())
    })

    // Wait for any startup writes (e.g. initial hidden store) to settle so `serverOpsInFlight`
    // and `hiddenPersistence.owesAny()` are zero before holding the Write channel
    await page.evaluate(() =>
      Promise.race([
        window.firebase.firestore.waitForPendingWrites(window.firebase.firestore.getFirestore(window.firebase)),
        new Promise((_, reject) => setTimeout(() => reject(new Error('timed out waiting for startup writes')), 10_000)),
      ])
    )
    await cut.arm()
    cut.release()
    const handshakesAtCut = cut.stats().handshakes
    writeAck.hold()

    // Submit an edit through the exposed raw SDK so the page's own serverOpsInFlight counter stays 0
    const writeTime = Date.now()
    const cipherX = await encryptWithSecret(JSON.stringify({ time: writeTime, attr: null, text: X }), secretFor(ALICE, PHRASE))
    await page.evaluate(
      ([id, uid, time, cipher]) => {
        const fs = window.firebase.firestore
        const db = fs.getFirestore(window.firebase)
        ;(window as any).__e2e_raw_write = fs.setDoc(fs.doc(db, 'items', id), { user: uid, time, text: null, attr: null, cipher })
        ;(window as any).__e2e_online_dispatches = 0
        window.addEventListener('online', () => (window as any).__e2e_online_dispatches++)
      },
      [itemId, ALICE.uid, writeTime, cipherX] as const
    )
    await expect.poll(serverText, { timeout: 10_000 }).toBe(X)
    expect(writeAck.posts(), 'raw write sent once so far').toBe(1)
    expect((await saveState(page, LABEL))?.saving, 'page own item save was not started').toBeFalsy()

    // Another writer sets Y on the server before the client's acknowledgement arrives
    await writeAliceItem(itemId, Y)
    expect(await serverText(), 'server now holds Y').toBe(Y)

    // Switch intentionally OFF: wake triggers held (the restart is off), then dry decision holds for pending writes
    await setVisibility(page, 'hidden')
    await setVisibility(page, 'visible', 180_000)
    await expect.poll(() => page.evaluate(() => window._wake_nudge?.outcome ?? null), { timeout: 8_000 }).toBe('held')
    await expect.poll(() => page.evaluate(() => window._wake_nudge_measure?.dry?.outcome ?? null), { timeout: 5_000 }).toBe('held')

    const nudge = await page.evaluate(() => window._wake_nudge)
    const measure = await page.evaluate(() => window._wake_nudge_measure)
    expect(nudge?.reason, 'primary outcome held because restart is off').toBe('the restart is off')
    expect(measure?.time, 'measure belongs to this wake attempt').toBe(nudge?.time)
    expect(measure?.dry?.outcome === 'held' ? measure.dry.reason : null, 'dry decision held by waitForPendingWrites').toBe(
      'could not confirm pending writes cleared'
    )
    expect('beat' in (measure?.dry ?? {}), 'non-own pending write carries no beat after startup own write drained').toBe(false)
    expect('prior' in (measure?.dry ?? {}), 'fresh pending-writes hold carries no prior').toBe(false)
    const wakeLines = () => debugLogs.filter(l => l.startsWith('wake: '))
    await expect.poll(() => wakeLines().length, { timeout: 5_000 }).toBe(2)
    expect(wakeLines()[0], 'held log line').toMatch(/^wake: away 3m; no answer in \d+\.\d s; restart held \(the restart is off\)$/)
    expect(wakeLines()[1], 'dry line says pending writes could not be confirmed').toBe(
      'wake: with the proposed write check it would have held (could not confirm pending writes cleared)'
    )
    expect(await page.evaluate(() => (window as any).__e2e_online_dispatches), 'zero synthetic online dispatches').toBe(0)
    expect(cut.stats().handshakes, 'no Listen stream restart').toBe(handshakesAtCut)
    expect(await page.evaluate(() => window._init_time), 'page never reloaded').toBe(before)

    // Release the held Write GET acknowledgement so the raw write settles cleanly
    writeAck.release()
    await page.evaluate(() =>
      Promise.race([
        (window as any).__e2e_raw_write,
        new Promise((_, reject) => setTimeout(() => reject(new Error('timed out waiting for raw write to settle')), 10_000)),
      ])
    )
    expect(await serverText(), 'server stays at Y (not overwritten by a replayed X)').toBe(Y)
    expect(writeAck.posts(), 'raw write sent once only').toBe(1)
    expect(pageErrors, 'no pageerror').toEqual([])
    expect(consoleErrors, 'no console error').toEqual([])
  } finally {
    await writeAck.stop()
    await cut.stop()
    await firestore().collection('items').doc(itemId).delete().catch(() => {})
  }
})

test('wake measure: an unacknowledged own record write records beat on the pending-writes hold and persists it', async ({ page }) => {
  await asPhoneApp(page)
  let instanceId: string | null = null
  const cut = await installSilentCut(page)
  const writeAck = await installWriteAckHold(page, name => !!instanceId && name.endsWith(`/documents/instances/${instanceId}`))
  const pageErrors: string[] = []
  const consoleErrors: string[] = []
  page.on('pageerror', e => pageErrors.push(e.message))

  try {
    await loadReturning(page)
    instanceId = await instanceRecorded(page)
    await waitForStartupSettled(page)
    const emulatorHost = process.env.FIRESTORE_EMULATOR_HOST ?? '127.0.0.1:8080'
    const projectId = laneProjectId()
    page.on('console', msg => {
      if (msg.type() !== 'error') return
      if (isEmulatorChannel400({ text: msg.text(), location: msg.location(), argsCount: msg.args().length }, { emulatorHost, projectId })) return
      consoleErrors.push(msg.text())
    })

    await cut.arm()
    cut.release()
    writeAck.hold()

    const beforeWrite = await page.evaluate(() => Date.now())
    await page.evaluate(() => {
      localStorage.setItem('mindpage_device_name', 'wake-beat-1')
      window.dispatchEvent(new Event('storage'))
    })
    await expect.poll(() => writeAck.posts(), { timeout: 10_000 }).toBe(1)
    const writeSentAt = await page.evaluate(() => (window._instance as { update_time?: number }).update_time!)
    expect(writeSentAt, 'instance write stamped update_time').toBeGreaterThanOrEqual(beforeWrite)

    await setVisibility(page, 'hidden')
    await setVisibility(page, 'visible', 160_000)
    await expect.poll(() => page.evaluate(() => window._wake_nudge?.outcome ?? null), { timeout: 8_000 }).toBe('held')
    await expect.poll(() => page.evaluate(() => window._wake_nudge_measure?.dry?.outcome ?? null), { timeout: 5_000 }).toBe('held')

    const snap = await page.evaluate(() => ({
      nudge: window._wake_nudge!,
      wakes: (window._instance.wakes ?? []) as any[],
      now: Date.now(),
    }))
    expect(snap.nudge.reason).toBe('the restart is off')
    expect(snap.wakes.length, 'one wake entry recorded').toBe(1)
    const dry = snap.wakes[0].dry
    expect(dry?.outcome, 'dry outcome').toBe('held')
    expect(dry?.reason, 'dry reason').toBe('could not confirm pending writes cleared')
    expect('prior' in dry, 'no prior on fresh hold').toBe(false)
    expect(typeof dry?.beat, 'numeric beat recorded').toBe('number')
    expect(Number.isInteger(dry.beat), 'beat is an integer').toBe(true)
    const holdAt = snap.nudge.time + snap.nudge.ms + dry.ms
    expect(dry.beat, 'beat covers write wait through hold').toBeGreaterThanOrEqual(holdAt - writeSentAt - 100)
    expect(dry.beat, 'beat bounded by captured write and dry times').toBeLessThanOrEqual(snap.now - beforeWrite + 100)

    writeAck.release()
    cut.restore()
    await expect.poll(() => page.evaluate(() => window._wake_nudge_measure?.late?.outcome ?? null), { timeout: 20_000 }).toBe('ok')
    await page.evaluate(() => {
      localStorage.setItem('mindpage_device_name', 'wake-beat-pub')
      window.dispatchEvent(new Event('storage'))
    })
    await expect.poll(async () => (await instanceRecord(instanceId!)).device_name ?? null, { timeout: 15_000 }).toBe('wake-beat-pub')
    const rec = await instanceRecord(instanceId)
    expect(rec.wakes?.[0]?.dry?.outcome, 'persisted dry outcome').toBe('held')
    expect(rec.wakes?.[0]?.dry?.reason, 'persisted dry reason').toBe('could not confirm pending writes cleared')
    expect(rec.wakes?.[0]?.dry?.beat, 'persisted dry beat').toBe(dry.beat)
    expect('prior' in (rec.wakes?.[0]?.dry ?? {}), 'persisted entry has no prior').toBe(false)
    expect(pageErrors, 'no pageerror').toEqual([])
    expect(consoleErrors, 'no console error').toEqual([])
  } finally {
    await page.evaluate(() => localStorage.removeItem('mindpage_device_name')).catch(() => {})
    await writeAck.stop()
    await cut.stop()
  }
})

test('wake publish: a slow wake recorded while the connection is held survives a reload and lands on the old window record', async ({
  page,
}) => {
  await asPhoneApp(page)
  const cut = await installSilentCut(page)
  const probeItemId = 'e2e_start_ms_probe'
  const pageErrors: string[] = []
  page.on('pageerror', e => pageErrors.push(e.message))

  let phase: 'pass' | 'hold-old' | 'hold-new' = 'pass'
  const oldWrites: Route[] = []
  const newWrites: Route[] = []
  const writePattern = /Firestore\/Write\/channel/
  await page.route(writePattern, async route => {
    if (phase === 'pass') return route.continue().catch(() => {})
    if (phase === 'hold-old') {
      oldWrites.push(route)
      return
    }
    newWrites.push(route)
  })
  const onMainNav = (frame: ReturnType<Page['mainFrame']>) => {
    if (frame !== page.mainFrame()) return
    page.off('framenavigated', onMainNav)
    phase = 'hold-new'
    for (const r of oldWrites.splice(0)) void r.abort().catch(() => {})
  }

  try {
    await loadReturning(page)
    const oldInstanceId = await instanceRecorded(page)
    const oldInitTime = await page.evaluate(() => window._init_time)
    await waitForStartupSettled(page)
    expect((await instanceRecord(oldInstanceId)).wakes ?? [], 'no wake recorded before cut').toEqual([])

    // Hold both Listen and Write channels so neither the wake read nor the queued instance write can reach the server
    await cut.arm()
    phase = 'hold-old'

    await setVisibility(page, 'hidden')
    await setVisibility(page, 'visible', 180_000)
    await expect.poll(() => page.evaluate(() => window._wake_nudge?.outcome ?? null), { timeout: 8_000 }).toBe('held')
    await expect.poll(() => page.evaluate(() => window._wake_nudge_measure?.dry?.outcome ?? null), { timeout: 5_000 }).toBe('restart')

    const nudge = await page.evaluate(() => window._wake_nudge!)
    expect(nudge.reason, 'primary outcome held because restart is off').toBe('the restart is off')

    // Positive local witness: Firestore's instances listener reflects the locally queued write in window._instances
    await expect
      .poll(
        () =>
          page.evaluate(
            ([initTime, wakeTime]) => {
              const self = ((window as any)._instances as any[] | undefined)?.find(i => i?.init_time === initTime)
              const w = self?.wakes?.find((e: any) => e?.time === wakeTime)
              return w ? { outcome: w.outcome, dry: w.dry?.outcome ?? null } : null
            },
            [oldInitTime, nudge.time] as const
          ),
        { timeout: 5_000 }
      )
      .toEqual({ outcome: 'held', dry: 'restart' })
    expect((await instanceRecord(oldInstanceId)).wakes ?? [], 'nothing reached the server before reload').toEqual([])

    // Switch route generation on main-frame navigation and abort old-page Writes there; keep new Writes held through server absence check
    page.on('framenavigated', onMainNav)
    await page.reload({ waitUntil: 'domcontentloaded' })
    expect(phase, 'main-frame navigation switched route generation').toBe('hold-new')
    expect((await instanceRecord(oldInstanceId)).wakes ?? [], 'still absent on server until new page connects').toEqual([])

    // Release new-page Writes while Listen stays cut: cached reload publishes its initial record without start_ms
    phase = 'pass'
    for (const r of newWrites.splice(0)) void r.continue().catch(() => {})
    await waitForApp(page)
    const newInstanceId = await instanceRecorded(page)
    expect(newInstanceId, 'reloaded page creates a new window record').not.toBe(oldInstanceId)
    expect(
      (await instanceRecord(newInstanceId)).start_ms,
      'cached reload omits start_ms while Listen is cut'
    ).toBeUndefined()

    // Restore Listen: first non-cache items receipt sets start_ms once, carried to server by ordinary publish
    cut.restore()
    await expect
      .poll(() => page.evaluate(() => (window._instance as { start_ms?: number }).start_ms), { timeout: 15_000 })
      .toBeGreaterThanOrEqual(0)
    const firstStartMs = await page.evaluate(() => (window._instance as { start_ms?: number }).start_ms!)
    expect(Number.isInteger(firstStartMs), 'start_ms is a rounded integer').toBe(true)

    await page.evaluate(() => {
      localStorage.setItem('mindpage_device_name', 'start-ms-check')
      window.dispatchEvent(new Event('storage'))
    })
    await expect
      .poll(async () => (await instanceRecord(newInstanceId)).start_ms ?? null, { timeout: 15_000 })
      .toBe(firstStartMs)

    // A later non-cache items receipt leaves start_ms unchanged in memory and on the server
    await writeAliceItem(probeItemId, '#e2e_start_ms_probe\nlater server receipt')
    await expect
      .poll(() => page.evaluate(() => !!window._item('#e2e_start_ms_probe', true)), { timeout: 15_000 })
      .toBe(true)
    await page.evaluate(() => {
      localStorage.removeItem('mindpage_device_name')
      window.dispatchEvent(new Event('storage'))
    })
    await expect
      .poll(async () => (await instanceRecord(newInstanceId)).device_name ?? null, { timeout: 15_000 })
      .toBeNull()
    expect(
      await page.evaluate(() => (window._instance as { start_ms?: number }).start_ms),
      'in-memory start_ms unchanged by later receipt'
    ).toBe(firstStartMs)
    expect(
      (await instanceRecord(newInstanceId)).start_ms,
      'saved start_ms unchanged by later receipt'
    ).toBe(firstStartMs)

    // The OLD window record on the server now carries the wake facts queued before reload (and its own start_ms)
    await expect
      .poll(async () => ((await instanceRecord(oldInstanceId)).wakes ?? []).length, { timeout: 15_000 })
      .toBe(1)
    const oldRec = await instanceRecord(oldInstanceId)
    expect(
      typeof oldRec.start_ms === 'number' && Number.isInteger(oldRec.start_ms) && oldRec.start_ms >= 0,
      'cold start carries start_ms on its saved record'
    ).toBe(true)
    const entry = oldRec.wakes[0]
    expect(entry.time, 'persisted wake time matches').toBe(nudge.time)
    expect(entry.hidden_ms, 'persisted hidden_ms').toBeGreaterThanOrEqual(180_000)
    expect(entry.outcome, 'persisted outcome').toBe('held')
    expect(entry.reason, 'persisted reason').toBe('the restart is off')
    expect(entry.trigger, 'persisted trigger').toBe('timer')
    expect(entry.dry?.outcome, 'persisted dry outcome').toBe('restart')
    expect(entry.dry?.trigger, 'persisted dry trigger').toBe('timer')
    expect(pageErrors, 'no pageerror').toEqual([])
  } finally {
    page.off('framenavigated', onMainNav)
    phase = 'pass'
    for (const r of [...oldWrites.splice(0), ...newWrites.splice(0)]) await r.abort().catch(() => {})
    await page.unroute(writePattern).catch(() => {})
    await page.evaluate(() => localStorage.removeItem('mindpage_device_name')).catch(() => {})
    await firestore().doc(`items/${probeItemId}`).delete().catch(() => {})
    await cut.stop()
  }
})

// ---- RESUME HOLD SERVER-CONFIRMED EARLY RELEASE (2026-12-15; shared windows 2026-12-18) ----
// After a forced >90 s clock gap, todoer.js starts its 2-minute RESUME_HOLD_MS hold and asks
// `window._server_check()` (src/page_lifecycle.ts createServerCheck). When every participating
// `mindpage-tab:` window in the browser carries this build's revision (`mindpage-tab:r2:`, checked
// before asking and again after in-sync), the server answers a fresh missing-item
// `getDocFromServer(doc(collection(db, 'items')))` (not existing), and `onSnapshotsInSync` fires
// after that answer, the hold ends early (in a solo or shared window) so due todos unsnooze at
// once. With an older-build window open in the same browser, or while the connection is cut, the
// 2-minute hold stands.

async function loadTodoerAccount(page: Page, user: TestUser) {
  expect(await interceptMindItems(page), 'local mind.items checkout available').toBe(true)
  await page.goto('/')
  await page.evaluate(
    ([secret, token]) => {
      localStorage.setItem('mindpage_secret', secret)
      localStorage.setItem('mindpage_kdf', 'off')
      localStorage.setItem('mindpage_github_token', token)
    },
    [secretFor(user, PHRASE), FAKE_GITHUB_TOKEN] as const
  )
  await loadUser(page, user)
  await waitForApp(page)
  expect(await install(page, 'todoer'), '/_install todoer').toBeNull()
  await expect
    .poll(() => page.evaluate(() => window.__items.every(item => item.savedId && !item.saving)), { timeout: 60_000 })
    .toBe(true)
  await page.reload()
  await waitForApp(page)
  await expect.poll(() => page.evaluate(() => window._server_current === true && !!window._item('#todoer', true)), { timeout: 30_000 }).toBe(true)
  await instanceRecorded(page)
}

async function serverHiddenStore(name: string, user: TestUser): Promise<any> {
  const { decryptWithSecret } = await import('../../src/crypto.js')
  const secret = secretFor(user, PHRASE)
  const snap = await firestore().collection('items').where('user', '==', user.uid).where('hidden', '==', true).get()
  for (const doc of snap.docs) {
    try {
      const plain = JSON.parse(await decryptWithSecret(doc.data().cipher, secret))
      const wrapper = JSON.parse(plain.text)
      if (wrapper.name == name) return wrapper.item
    } catch {}
  }
  return null
}

// Reads the item's snoozed value explicitly without defaulting a missing item to 0
const readTodoSnoozed = (page: Page, label: string) =>
  page.evaluate(l => {
    const it = window._item(l, true) as any
    if (!it || !it._global_store?._todoer) return null
    return it._global_store._todoer.snoozed as number
  }, label)

// Creates a snoozed todo and confirms its hidden store committed on the server (decrypted poll)
async function createSnoozedTodo(page: Page, label: string, snoozedAt: number, user: TestUser): Promise<string> {
  await page.evaluate(l => void window._create(`${l}\n#todo resume hold test`), label)
  await expect.poll(() => savedId(page, label), { timeout: 30_000 }).toBeTruthy()
  const id = (await savedId(page, label))!
  await page.evaluate(
    ([l, at]) => {
      const it = window._item(l) as any
      it.global_store._todoer = { ...(it._global_store?._todoer ?? {}), snoozed: at }
    },
    [label, snoozedAt] as const
  )
  await expect
    .poll(() => serverHiddenStore(`global_store_${id}`, user).then(s => s?._todoer?.snoozed ?? null), { timeout: 15_000 })
    .toBe(snoozedAt)
  await expect.poll(() => readTodoSnoozed(page, label), { timeout: 15_000 }).toBe(snoozedAt)
  return id
}

// Moves an existing snoozed todo to past-due while temporarily held (no gap), confirming the
// decrypted store on the server so no deferred save races with the next step
async function commitDueSnooze(page: Page, label: string, todoId: string, user: TestUser): Promise<number> {
  const dueAt = Date.now() - 1_000
  await page.evaluate(
    ([l, at]) => {
      const store = (window._item('#todoer') as any).store
      store.last_tick = Date.now()
      store.hold_until = Date.now() + 5 * 60_000
      const it = window._item(l) as any
      it.global_store._todoer = { ...(it._global_store?._todoer ?? {}), snoozed: at }
    },
    [label, dueAt] as const
  )
  await expect
    .poll(() => serverHiddenStore(`global_store_${todoId}`, user).then(s => s?._todoer?.snoozed ?? null), { timeout: 15_000 })
    .toBe(dueAt)
  await expect.poll(() => readTodoSnoozed(page, label), { timeout: 15_000 }).toBe(dueAt)
  return dueAt
}

// Forces a >90 s clock gap in todoer.store and triggers a sweep turn via `focus`
function forceResumeGap(page: Page, gapMs = 120_000): Promise<number> {
  return page.evaluate(gap => {
    const store = (window._item('#todoer') as any).store
    const now = Date.now()
    store.last_tick = now - gap
    store.hold_until = 0
    window.dispatchEvent(new Event('focus'))
    return now
  }, gapMs)
}

// Spies on firebase.firestore.getDocFromServer BEFORE index.svelte destructures it (same pattern
// as the wake nudge read spy above) to record every caller document path
async function installServerReadSpy(page: Page) {
  await page.addInitScript(() => {
    ;(window as any).__e2e_server_reads = []
    let fb: any
    Object.defineProperty(window, 'firebase', {
      configurable: true,
      get: () => fb,
      set(v) {
        fb = v
        let fs: any
        Object.defineProperty(fb, 'firestore', {
          configurable: true,
          get: () => fs,
          set(f) {
            fs = f
            let raw: any
            Object.defineProperty(fs, 'getDocFromServer', {
              configurable: true,
              enumerable: true,
              get: () =>
                raw &&
                function (this: unknown, ref: any, ...rest: unknown[]) {
                  ;(window as any).__e2e_server_reads.push(ref?.path ?? String(ref))
                  return raw.call(this, ref, ...rest)
                },
              set(fn) {
                raw = fn
              },
            })
          },
        })
      },
    })
  })
}

// Runs one definite sweep turn directly and checks the positive next-tick delay `_sweep()` returns
async function runSweepTurn(page: Page): Promise<number> {
  const delay = await page.evaluate(() => (window._item('#todoer') as any).eval('_sweep()') as number)
  expect(delay, '_sweep() returned a valid positive next-tick delay').toBeGreaterThan(0)
  expect(delay, '_sweep() returned a delay within the 60 s sweep period').toBeLessThanOrEqual(60_000)
  return delay
}

test('resume hold: after a forced gap, a due snoozed todo unsnoozes within a few seconds instead of waiting 2 minutes', async ({
  page,
}) => {
  const user: TestUser = { uid: 'rh_measure_e2e', displayName: 'RH Measure', email: 'rh_measure@e2e.test' }
  const label = '#rh_m_todo'
  const infos: string[] = []
  page.on('console', msg => {
    if (msg.type() === 'info') infos.push(msg.text())
  })
  await loadTodoerAccount(page, user)
  await expect.poll(() => page.evaluate(() => window._primary), { timeout: 15_000 }).toBe(true)

  const todoId = await createSnoozedTodo(page, label, Date.now() + 60 * 60_000, user)
  await commitDueSnooze(page, label, todoId, user)

  infos.length = 0
  const startedAt = await forceResumeGap(page)
  await expect.poll(() => infos.find(l => l.startsWith('todoer: writers held until ')), { timeout: 5_000 }).toBeTruthy()
  await expect
    .poll(
      async () => {
        const snoozed = await readTodoSnoozed(page, label)
        const holdRemainingMs = await page.evaluate(() => Math.max(0, ((window._item('#todoer') as any).store.hold_until ?? 0) - Date.now()))
        return { snoozed, holdRemainingMs }
      },
      { message: 'due todo unsnoozes within a few seconds after forced gap (hold must not stand at 2 minutes)', timeout: 8_000 }
    )
    .toEqual({ snoozed: 0, holdRemainingMs: 0 })

  const releasedMs = Date.now() - startedAt
  const releaseLine = infos.find(l => /^todoer: writers released after \d+\.\d s, the server answered$/.test(l))
  expect(releaseLine, `release info line logged (infos=${JSON.stringify(infos)})`).toBeTruthy()
  await expect
    .poll(() => serverHiddenStore(`global_store_${todoId}`, user).then(s => s?._todoer?.snoozed ?? null), { timeout: 15_000 })
    .toBe(0)
  console.log(`RH_MEASURE_RELEASE_MS=${releasedMs} LINE=${releaseLine}`)
})

test('resume hold: during a silent cut, local activity and an older-build peer lock veto release; a new quiet gap releases with a fresh item path', async ({
  page,
}) => {
  const user: TestUser = { uid: 'rh_cut_e2e', displayName: 'RH Cut', email: 'rh_cut@e2e.test' }
  const todoLabel = '#rh_cut_todo'
  const editLabel = '#rh_cut_edit'
  const delLabel = '#rh_cut_del'
  const infos: string[] = []
  page.on('console', msg => {
    if (msg.type() === 'info') infos.push(msg.text())
  })
  await installServerReadSpy(page)
  const cut = await installSilentCut(page)
  try {
    await loadTodoerAccount(page, user)
    await expect.poll(() => page.evaluate(() => window._primary), { timeout: 15_000 }).toBe(true)

    await page.evaluate(
      ([e, d]) => {
        void window._create(`${e}\ninitial edit item`)
        void window._create(`${d}\ninitial delete item`)
      },
      [editLabel, delLabel] as const
    )
    await expect.poll(() => savedId(page, editLabel), { timeout: 30_000 }).toBeTruthy()
    await expect.poll(() => savedId(page, delLabel), { timeout: 30_000 }).toBeTruthy()
    const delId = (await savedId(page, delLabel))!
    const instId = (await page.evaluate(() => window._instance_id))!

    const todoId = await createSnoozedTodo(page, todoLabel, Date.now() + 60 * 60_000, user)
    const dueAt = await commitDueSnooze(page, todoLabel, todoId, user)

    // Observe each check outcome invoked by todoer's hold without altering behavior
    await page.evaluate(() => {
      const orig = window._server_check!
      const results: Array<boolean | 'pending'> = []
      ;(window as any).__rh_checks = results
      window._server_check = () => {
        const idx = results.length
        results.push('pending')
        const p = orig()
        void p.then(v => {
          results[idx] = v
        })
        return p
      }
    })

    await cut.arm()
    infos.length = 0
    const readsBefore1 = await page.evaluate(() => ((window as any).__e2e_server_reads as string[]).length)
    await forceResumeGap(page)
    await expect.poll(() => infos.find(l => l.startsWith('todoer: writers held until ')), { timeout: 5_000 }).toBeTruthy()
    await expect
      .poll(
        () =>
          page.evaluate(n => {
            const reads = ((window as any).__e2e_server_reads as string[]).slice(n)
            return { checks: [...(window as any).__rh_checks], itemsReads: reads.filter(r => r.startsWith('items/')) }
          }, readsBefore1),
        { message: 'hold question started and issued a fresh items read while cut', timeout: 10_000 }
      )
      .toEqual({ checks: ['pending'], itemsReads: [expect.stringMatching(/^items\/[^/]+$/)] })
    const firstPath = await page.evaluate(
      n => ((window as any).__e2e_server_reads as string[]).slice(n).find(r => r.startsWith('items/'))!,
      readsBefore1
    )

    // 1. REAL local edit via write(newText, ''): assert acceptance and savedText updated on Write channel while Listen stays cut
    const editedText = `${editLabel}\nedited locally during cut`
    const writeAccepted = await page.evaluate(([e, txt]) => window._item(e)!.write(txt, ''), [editLabel, editedText] as const)
    expect(writeAccepted, 'item.write() accepted').toBe(true)
    await expect.poll(() => saveState(page, editLabel), { timeout: 15_000 }).toEqual({ saving: false, savedText: editedText })

    // 2. Local delete: assert deletion persisted on server while Listen stays cut
    await page.evaluate(d => void window._item(d)!.delete(false), delLabel)
    await expect.poll(async () => (await firestore().doc(`items/${delId}`).get()).exists, { timeout: 15_000 }).toBe(false)

    // 3. Write to the page's own instance document: assert persisted on server while Listen stays cut
    const stampedAt = Date.now()
    await page.evaluate(async ts => {
      const fs = window.firebase.firestore
      const db = fs.getFirestore(window.firebase)
      await fs.setDoc(fs.doc(db, 'instances', window._instance_id!), { ...window._instance, update_time: ts })
    }, stampedAt)
    expect((await firestore().doc(`instances/${instId}`).get()).data()?.update_time, 'instance write persisted while Listen cut').toBe(stampedAt)

    // Complete a definite sweep turn and verify the question is still pending and the 2-minute hold stands
    await runSweepTurn(page)
    expect(await page.evaluate(() => (window as any).__rh_checks[0]), 'hold question stays pending through local writes').toBe('pending')
    const duringCut = {
      snoozed: await readTodoSnoozed(page, todoLabel),
      holdRemainingMs: await page.evaluate(() => ((window._item('#todoer') as any).store.hold_until ?? 0) - Date.now()),
    }
    expect(duringCut.snoozed, 'todo stays snoozed while cut').toBe(dueAt)
    expect(duringCut.holdRemainingMs, '2-minute hold stands while cut').toBeGreaterThan(90_000)
    expect(
      infos.filter(l => l.startsWith('todoer: writers released ')),
      'no early release while cut'
    ).toEqual([])

    // Wiring check for the post-in-sync peer-revision guard: hold an older-build tab lock (without
    // `r2:`) while the hold's own question is pending under the cut, restore Listen, and require
    // THAT check to end `false`
    await page.evaluate(
      () =>
        new Promise<void>(acquired => {
          void navigator.locks.request('mindpage-tab:legacy-veto', { mode: 'shared' }, () => {
            acquired()
            return new Promise<void>(release => {
              ;(window as any).__rh_release_legacy = release
            })
          })
        })
    )
    cut.restore()
    await expect
      .poll(() => page.evaluate(() => (window as any).__rh_checks[0]), {
        message: 'pending check settles to false after older-build peer lock and Listen restore',
        timeout: 15_000,
      })
      .toBe(false)
    await runSweepTurn(page)
    expect(await readTodoSnoozed(page, todoLabel), 'todo stays snoozed after peer-lock-vetoed check').toBe(dueAt)
    expect(
      await page.evaluate(() => ((window._item('#todoer') as any).store.hold_until ?? 0) - Date.now()),
      '2-minute hold still stands after peer-lock-vetoed check'
    ).toBeGreaterThan(90_000)
    expect(
      infos.filter(l => l.startsWith('todoer: writers released ')),
      'no early release after peer-lock-vetoed check'
    ).toEqual([])

    // Release the older-build lock, confirm it is gone, then force a NEW gap -> releases early with a DIFFERENT items path
    await page.evaluate(() => {
      ;(window as any).__rh_release_legacy?.()
      delete (window as any).__rh_release_legacy
    })
    await expect
      .poll(
        () =>
          page.evaluate(async () =>
            (await navigator.locks.query()).held?.some(l => l.name === 'mindpage-tab:legacy-veto') ?? false
          ),
        { timeout: 10_000 }
      )
      .toBe(false)
    infos.length = 0
    const readsBefore2 = await page.evaluate(() => ((window as any).__e2e_server_reads as string[]).length)
    await forceResumeGap(page)
    await expect.poll(() => infos.find(l => l.startsWith('todoer: writers held until ')), { timeout: 5_000 }).toBeTruthy()
    await expect
      .poll(() => page.evaluate(() => (window as any).__rh_checks[1]), { timeout: 15_000 })
      .toBe(true)
    await expect
      .poll(() => infos.find(l => /^todoer: writers released after \d+\.\d s, the server answered$/.test(l)), { timeout: 15_000 })
      .toBeTruthy()
    await expect.poll(() => readTodoSnoozed(page, todoLabel), { timeout: 10_000 }).toBe(0)
    await expect
      .poll(() => serverHiddenStore(`global_store_${todoId}`, user).then(s => s?._todoer?.snoozed ?? null), { timeout: 15_000 })
      .toBe(0)

    const secondPaths = await page.evaluate(
      n => ((window as any).__e2e_server_reads as string[]).slice(n).filter(r => r.startsWith('items/')),
      readsBefore2
    )
    expect(secondPaths.length, 'second gap issued a fresh items read').toBeGreaterThanOrEqual(1)
    const secondPath = secondPaths[0]
    expect(secondPath, 'second question uses an items document path').toMatch(/^items\/[^/]+$/)
    expect(secondPath, 'two questions use two different items document paths').not.toBe(firstPath)
  } finally {
    await page.evaluate(() => (window as any).__rh_release_legacy?.()).catch(() => {})
    await cut.stop()
  }
})

test('resume hold: with two windows in one browser context, the hold ends early in both while an older-build lock vetoes release', async ({
  page,
  context,
}) => {
  const user: TestUser = { uid: 'rh_multi_e2e', displayName: 'RH Multi', email: 'rh_multi@e2e.test' }
  const label = '#rh_multi_todo'
  const infos1: string[] = []
  page.on('console', msg => {
    if (msg.type() === 'info') infos1.push(msg.text())
  })
  await loadTodoerAccount(page, user)
  await expect.poll(() => page.evaluate(() => window._primary), { timeout: 15_000 }).toBe(true)
  const todoId = await createSnoozedTodo(page, label, Date.now() + 60 * 60_000, user)

  // Open a second tab in the same browser context: Tab 1 keeps the Firestore primary lease,
  // while Tab 2 is the Firestore secondary (zero Listen requests) and focused MindPage primary
  const page2 = await context.newPage()
  let page2ListenRequests = 0
  await page2.route(/Firestore\/Listen\/channel/, route => {
    page2ListenRequests++
    return route.continue().catch(() => {})
  })
  const infos2: string[] = []
  page2.on('console', msg => {
    if (msg.type() === 'info') infos2.push(msg.text())
  })
  try {
    expect(await interceptMindItems(page2), 'local mind.items checkout for secondary tab').toBe(true)
    await page2.goto('/')
    await waitForApp(page2)
    await expect
      .poll(() => page2.evaluate(l => window._server_current === true && !!window._item('#todoer', true) && !!window._item(l, true), label), {
        timeout: 30_000,
      })
      .toBe(true)
    await instanceRecorded(page2)
    await page2.bringToFront()
    await page2.evaluate(() => void window.dispatchEvent(new Event('focus')))
    await expect.poll(() => page2.evaluate(() => window._primary), { timeout: 15_000 }).toBe(true)
    await expect.poll(() => page.evaluate(() => window._primary), { timeout: 15_000 }).toBe(false)
    expect(page2ListenRequests, 'asking window is a Firestore secondary tab (no Listen stream of its own)').toBe(0)

    // Both windows hold revision-tagged tab locks in the same browser context
    await expect
      .poll(
        () =>
          page2.evaluate(async () => {
            const snap = await navigator.locks.query()
            return (snap.held ?? []).filter(l => l.name?.startsWith('mindpage-tab:r2:')).length
          }),
        { timeout: 10_000 }
      )
      .toBe(2)

    // 1. Secondary tab (Tab 2) ends its hold early and unsnoozes the due todo with Tab 1 still open
    await commitDueSnooze(page2, label, todoId, user)
    infos2.length = 0
    await forceResumeGap(page2)
    await expect.poll(() => infos2.find(l => l.startsWith('todoer: writers held until ')), { timeout: 5_000 }).toBeTruthy()
    await expect
      .poll(() => infos2.find(l => /^todoer: writers released after \d+\.\d s, the server answered$/.test(l)), { timeout: 15_000 })
      .toBeTruthy()
    await expect.poll(() => readTodoSnoozed(page2, label), { timeout: 10_000 }).toBe(0)
    await expect
      .poll(() => serverHiddenStore(`global_store_${todoId}`, user).then(s => s?._todoer?.snoozed ?? null), { timeout: 15_000 })
      .toBe(0)
    expect(page2ListenRequests, 'secondary tab released early without opening a Listen stream of its own').toBe(0)

    // 2. Connection holder (Tab 1) also ends its hold early after a gap with Tab 2 still open
    infos1.length = 0
    await forceResumeGap(page)
    await expect.poll(() => infos1.find(l => l.startsWith('todoer: writers held until ')), { timeout: 5_000 }).toBeTruthy()
    await expect
      .poll(() => infos1.find(l => /^todoer: writers released after \d+\.\d s, the server answered$/.test(l)), { timeout: 15_000 })
      .toBeTruthy()
    expect(
      await page.evaluate(() => ((window._item('#todoer') as any).store.hold_until ?? 0) - Date.now()),
      'holder tab hold ended early while Tab 2 is still open'
    ).toBeLessThanOrEqual(0)

    // 3. With an older-build lock (without `r2:`) in the same browser, early release is vetoed and
    //    the 2-minute hold stands; releasing it restores early release on the next gap
    const dueAt2 = await commitDueSnooze(page2, label, todoId, user)
    await page.evaluate(
      () =>
        new Promise<void>(acquired => {
          void navigator.locks.request('mindpage-tab:1766000000-old', { mode: 'shared' }, () => {
            acquired()
            return new Promise<void>(release => {
              ;(window as any).__rh_release_old = release
            })
          })
        })
    )
    infos2.length = 0
    await forceResumeGap(page2)
    await expect.poll(() => infos2.find(l => l.startsWith('todoer: writers held until ')), { timeout: 5_000 }).toBeTruthy()
    expect(await page2.evaluate(() => window._server_check!()), 'with an older-build lock held, _server_check answers false').toBe(false)
    await runSweepTurn(page2)
    expect(infos2.filter(l => l.startsWith('todoer: writers released ')), 'no early release with an older-build lock').toEqual([])
    expect(
      await page2.evaluate(() => ((window._item('#todoer') as any).store.hold_until ?? 0) - Date.now()),
      '2-minute hold stands with an older-build lock'
    ).toBeGreaterThan(90_000)
    expect(await readTodoSnoozed(page2, label), 'todo stays snoozed with an older-build lock').toBe(dueAt2)

    await page.evaluate(() => {
      ;(window as any).__rh_release_old?.()
      delete (window as any).__rh_release_old
    })
    await expect
      .poll(
        () =>
          page2.evaluate(async () =>
            (await navigator.locks.query()).held?.some(l => l.name === 'mindpage-tab:1766000000-old') ?? false
          ),
        { timeout: 10_000 }
      )
      .toBe(false)

    infos2.length = 0
    await forceResumeGap(page2)
    await expect.poll(() => infos2.find(l => l.startsWith('todoer: writers held until ')), { timeout: 5_000 }).toBeTruthy()
    await expect
      .poll(() => infos2.find(l => /^todoer: writers released after \d+\.\d s, the server answered$/.test(l)), { timeout: 15_000 })
      .toBeTruthy()
    await expect.poll(() => readTodoSnoozed(page2, label), { timeout: 10_000 }).toBe(0)
    await expect
      .poll(() => serverHiddenStore(`global_store_${todoId}`, user).then(s => s?._todoer?.snoozed ?? null), { timeout: 15_000 })
      .toBe(0)
    expect(page2ListenRequests, 'secondary tab stayed secondary throughout').toBe(0)
  } finally {
    await page.evaluate(() => (window as any).__rh_release_old?.()).catch(() => {})
    await page2.close().catch(() => {})
  }
})

test('resume hold: hostile 2026-09-25 row — another window snoozes the todo while this window is cut; after release the newer snooze is not overwritten', async ({
  page,
  browser,
}) => {
  const user: TestUser = { uid: 'rh_hostile_e2e', displayName: 'RH Hostile', email: 'rh_hostile@e2e.test' }
  const label = '#rh_hostile_todo'
  const infos: string[] = []
  page.on('console', msg => {
    if (msg.type() === 'info') infos.push(msg.text())
  })
  const cut = await installSilentCut(page)
  const context2 = await browser.newContext()
  const page2 = await context2.newPage()
  try {
    await loadTodoerAccount(page, user)
    await expect.poll(() => page.evaluate(() => window._primary), { timeout: 15_000 }).toBe(true)
    const todoId = await createSnoozedTodo(page, label, Date.now() + 60 * 60_000, user)

    // Second independent window (separate browser context: each window alone in its own browser)
    expect(await interceptMindItems(page2), 'local mind.items checkout for second window').toBe(true)
    await page2.goto('/')
    await page2.evaluate(
      ([secret, token]) => {
        localStorage.setItem('mindpage_secret', secret)
        localStorage.setItem('mindpage_kdf', 'off')
        localStorage.setItem('mindpage_github_token', token)
      },
      [secretFor(user, PHRASE), FAKE_GITHUB_TOKEN] as const
    )
    await loadUser(page2, user)
    await waitForApp(page2)
    await expect
      .poll(() => page2.evaluate(l => window._server_current === true && !!window._item(l, true), label), { timeout: 30_000 })
      .toBe(true)

    // Keep window 1 as MindPage primary so its sweep actively runs after release
    await page.bringToFront()
    await page.evaluate(() => {
      const orig = document.hasFocus.bind(document)
      document.hasFocus = () => false
      window.dispatchEvent(new Event('blur'))
      document.hasFocus = orig
      window.dispatchEvent(new Event('focus'))
    })
    await expect.poll(() => page.evaluate(() => window._primary), { timeout: 15_000 }).toBe(true)
    await expect.poll(() => page2.evaluate(() => window._primary), { timeout: 15_000 }).toBe(false)

    const dueAt = await commitDueSnooze(page, label, todoId, user)

    // Silently cut window 1; while cut, window 2 snoozes the same todo again into the future
    await cut.arm()
    const newerSnooze = Date.now() + 2 * 60 * 60_000
    await page2.evaluate(
      ([l, at]) => {
        const it = window._item(l) as any
        it.global_store._todoer = { ...(it._global_store?._todoer ?? {}), snoozed: at }
      },
      [label, newerSnooze] as const
    )
    await expect
      .poll(() => serverHiddenStore(`global_store_${todoId}`, user).then(s => s?._todoer?.snoozed ?? null), { timeout: 15_000 })
      .toBe(newerSnooze)

    // Window 1 still has the stale past-due snooze; force a >90 s gap while cut
    expect(await readTodoSnoozed(page, label)).toBe(dueAt)
    infos.length = 0
    await forceResumeGap(page)
    await expect.poll(() => infos.find(l => l.startsWith('todoer: writers held until ')), { timeout: 5_000 }).toBeTruthy()
    await runSweepTurn(page)
    expect(await readTodoSnoozed(page, label)).toBe(dueAt)

    // Restore window 1's connection: hold releases, catch-up lands, newer snooze must NOT be overwritten
    cut.restore()
    await expect
      .poll(() => infos.find(l => /^todoer: writers released after \d+\.\d s, the server answered$/.test(l)), { timeout: 15_000 })
      .toBeTruthy()
    await expect.poll(() => readTodoSnoozed(page, label), { timeout: 15_000 }).toBe(newerSnooze)
    await expect.poll(() => page.evaluate(() => window._primary && window._server_current), { timeout: 10_000 }).toBe(true)
    await runSweepTurn(page)

    expect(await readTodoSnoozed(page, label), 'window 1 keeps newer snooze').toBe(newerSnooze)
    expect(
      await serverHiddenStore(`global_store_${todoId}`, user).then(s => s?._todoer?.snoozed ?? null),
      'server keeps newer snooze (not overwritten)'
    ).toBe(newerSnooze)
    expect(await readTodoSnoozed(page2, label), 'window 2 keeps newer snooze').toBe(newerSnooze)
  } finally {
    await cut.stop()
    await context2.close().catch(() => {})
  }
})

test('encrypted console record: warns/errors before and after wake ride heartbeat, debug flood changes neither record nor master get_log', async ({
  page,
}) => {
  const itemId = 'e2e_console_probe_item'
  const fakeSecret = 'FAKE_QUERY_SECRET_98765'
  const pageErrors: string[] = []
  page.on('pageerror', e => pageErrors.push(e.message))

  let instanceId: string | null = null
  let instanceWrites = 0
  page.on('request', req => {
    if (req.method() !== 'POST' || !/Firestore\/Write\/channel/.test(req.url()) || !instanceId) return
    for (const obj of parseWebChannelPayloads(req.postData())) {
      if (!Array.isArray(obj?.writes)) continue
      for (const w of obj.writes) {
        if (String(w?.update?.name ?? '').endsWith(`/documents/instances/${instanceId}`)) instanceWrites++
      }
    }
  })

  await writeAliceItem(
    itemId,
    '#e2e_console_probe\n```js\nfunction emit_probe() {\n' +
      `  console.warn("probe warn https://alice:s3cr3t@example.test/api?key=${fakeSecret} tail")\n` +
      '  console.error("probe error boom")\n' +
      '}\nfunction emit_post_wake() {\n' +
      '  console.warn("post-wake warn /search?lang=fr done")\n' +
      '}\n```'
  )

  try {
    await loadReturning(page)
    instanceId = await instanceRecorded(page)
    await expect
      .poll(
        () =>
          page.evaluate(
            () =>
              window.__hiddenAuthoritative &&
              !!window._item('#e2e_console_probe', true) &&
              window.__items.every(i => i.savedId && !i.saving)
          ),
        { timeout: 15_000 }
      )
      .toBe(true)

    await page.evaluate(() => (window._item('#e2e_console_probe') as any).eval('emit_probe()'))

    // Publish next heartbeat via sibling-tab device_name storage event
    await page.evaluate(() => {
      localStorage.setItem('mindpage_device_name', 'console-rec-1')
      window.dispatchEvent(new Event('storage'))
    })
    await expect.poll(async () => (await instanceRecord(instanceId!)).device_name ?? null, { timeout: 15_000 }).toBe('console-rec-1')
    await page.evaluate(() =>
      Promise.race([
        window.firebase.firestore.waitForPendingWrites(window.firebase.firestore.getFirestore(window.firebase)),
        new Promise((_, reject) => setTimeout(() => reject(new Error('timed out waiting for heartbeat write')), 10_000)),
      ])
    )

    const rec1 = await instanceRecord(instanceId)
    expect(typeof rec1.console, 'stored record carries encrypted console string').toBe('string')
    expect(rec1.console.length, 'encrypted console respects 24,000-char bound').toBeLessThanOrEqual(24_000)
    const rawDoc1 = JSON.stringify(rec1)
    expect(rawDoc1, 'query secret never appears in clear').not.toContain(fakeSecret)
    expect(rawDoc1, 'userinfo never appears in clear').not.toContain('alice:s3cr3t')
    expect(rawDoc1, 'warning words never appear in clear').not.toContain('probe warn')
    expect(rawDoc1, 'error words never appear in clear').not.toContain('probe error boom')

    const { decryptWithSecret } = await import('../../src/crypto.js')
    type DecryptedLine = { time: number; level: string; item: string | null; text: string }
    const lines1 = JSON.parse(await decryptWithSecret(rec1.console, secretFor(ALICE, PHRASE))) as DecryptedLine[]
    expect(Array.isArray(lines1) && lines1.length > 0, 'decrypted console lines non-empty').toBe(true)
    for (const line of lines1) {
      expect(Object.keys(line).sort()).toEqual(['item', 'level', 'text', 'time'])
      expect(['warn', 'error']).toContain(line.level)
    }
    const preWakeWarn = lines1.find(l => l.level === 'warn' && l.item === '#e2e_console_probe')
    expect(preWakeWarn?.text, 'pre-wake warning decrypted with userinfo and query stripped').toBe('probe warn https://example.test/api tail')
    expect(typeof preWakeWarn?.time).toBe('number')
    expect(JSON.stringify(lines1), 'query secret and userinfo stripped before encryption').not.toMatch(new RegExp(`${fakeSecret}|alice:s3cr3t`))
    expect(lines1.find(l => l.level === 'error' && l.item === '#e2e_console_probe')?.text, 'error decrypted').toBe('probe error boom')

    // Wake (hidden -> shown, 30 s hide: triggers wakeNudge's immediate write, no probeLiveness write)
    const writesBeforeWake = instanceWrites
    await setVisibility(page, 'hidden')
    await setVisibility(page, 'visible', 30_000)
    await expect.poll(() => page.evaluate(() => window._wake_nudge?.outcome ?? null), { timeout: 15_000 }).toBe('ok')
    await expect.poll(() => instanceWrites, { timeout: 10_000 }).toBe(writesBeforeWake + 1)
    await page.evaluate(() =>
      Promise.race([
        window.firebase.firestore.waitForPendingWrites(window.firebase.firestore.getFirestore(window.firebase)),
        new Promise((_, reject) => setTimeout(() => reject(new Error('timed out waiting for wake write')), 10_000)),
      ])
    )
    await page.evaluate(() => (window._item('#e2e_console_probe') as any).eval('emit_post_wake()'))
    await page.evaluate(() =>
      Promise.race([
        window.firebase.firestore.waitForPendingWrites(window.firebase.firestore.getFirestore(window.firebase)),
        new Promise((_, reject) => setTimeout(() => reject(new Error('timed out waiting after post-wake warn')), 10_000)),
      ])
    )
    expect(instanceWrites, 'zero extra writes from post-wake warning itself').toBe(writesBeforeWake + 1)
    const recWake = await instanceRecord(instanceId)
    expect(recWake.device_name, 'stored doc device_name unchanged').toBe('console-rec-1')
    expect(recWake.wakes?.at(-1)?.outcome, 'wake outcome written by immediate wake publish').toBe('ok')
    expect(recWake.wakes?.at(-1)?.time, 'wake time matches window._wake_nudge').toBe(
      await page.evaluate(() => window._wake_nudge?.time ?? null)
    )

    // Next heartbeat carries both pre-wake and post-wake warnings with their times and item
    await page.evaluate(() => {
      localStorage.setItem('mindpage_device_name', 'console-rec-2')
      window.dispatchEvent(new Event('storage'))
    })
    await expect.poll(async () => (await instanceRecord(instanceId!)).device_name ?? null, { timeout: 15_000 }).toBe('console-rec-2')
    expect(instanceWrites, 'exactly one heartbeat write after post-wake warning').toBe(writesBeforeWake + 2)

    const rec2 = await instanceRecord(instanceId)
    expect(typeof rec2.console).toBe('string')
    expect(rec2.console.length).toBeLessThanOrEqual(24_000)
    const lines2 = JSON.parse(await decryptWithSecret(rec2.console, secretFor(ALICE, PHRASE))) as DecryptedLine[]
    for (const line of lines2) expect(['warn', 'error']).toContain(line.level)
    const w1 = lines2.find(l => l.level === 'warn' && l.item === '#e2e_console_probe' && l.text === 'probe warn https://example.test/api tail')
    const w2 = lines2.find(l => l.level === 'warn' && l.item === '#e2e_console_probe' && l.text === 'post-wake warn /search done')
    expect(w1, 'pre-wake warning present').toBeTruthy()
    expect(w2, 'post-wake warning present with no-scheme query stripped').toBeTruthy()
    expect(w1!.time, 'pre-wake warning predates visible_time').toBeLessThanOrEqual(rec2.visible_time)
    expect(w2!.time, 'post-wake warning at/after visible_time').toBeGreaterThanOrEqual(rec2.visible_time)
    expect(lines2.some(l => l.level === 'error' && l.item === '#e2e_console_probe' && l.text === 'probe error boom'), 'earlier error kept').toBe(true)

    // Flood 10,010 debug lines: console record must not change at all, and get_log must match master's exact cut
    const floodCheck = await page.evaluate(() => {
      const probe = window._item('#e2e_console_probe') as any
      const beforeLen = probe.get_log({ since: 1, level: 'debug', source: 'any' }).length
      for (let i = 0; i < 10_010; i++) console.debug(`flood-${i}`)
      const after: string[] = probe.get_log({ since: 1, level: 'debug', source: 'any' })
      return {
        beforeLen,
        afterLen: after.length,
        first: after[0],
        last: after[after.length - 1],
        hasStartupOrWarn: after.some(l => l.includes('loaded client') || l.includes('probe warn')),
      }
    })
    expect(floodCheck.beforeLen).toBeGreaterThan(0)
    expect(floodCheck.beforeLen).toBeLessThan(5_000)
    expect(floodCheck.afterLen, 'master cut drops first 5,000 entries cleanly').toBe(floodCheck.beforeLen + 10_010 - 5_000)
    expect(floodCheck.first, 'first remaining entry matches master slice(5000)').toBe(`DEBUG: flood-${5_000 - floodCheck.beforeLen}`)
    expect(floodCheck.last, 'last entry is final flood line').toBe('DEBUG: flood-10009')
    expect(floodCheck.hasStartupOrWarn, 'master cut keeps no startup head in consoleLog').toBe(false)

    await page.evaluate(() => {
      localStorage.setItem('mindpage_device_name', 'console-rec-3')
      window.dispatchEvent(new Event('storage'))
    })
    await expect.poll(async () => (await instanceRecord(instanceId!)).device_name ?? null, { timeout: 15_000 }).toBe('console-rec-3')
    const rec3 = await instanceRecord(instanceId)
    const lines3 = JSON.parse(await decryptWithSecret(rec3.console, secretFor(ALICE, PHRASE))) as DecryptedLine[]
    expect(lines3, '10,010 debug lines change nothing in the decrypted console record').toEqual(lines2)
    expect(pageErrors, 'no pageerror').toEqual([])
  } finally {
    await page.evaluate(() => localStorage.removeItem('mindpage_device_name')).catch(() => {})
    await firestore().doc(`items/${itemId}`).delete().catch(() => {})
  }
})

test('busy-time warning: keeps item logs clean, strips prose after İ, names dispatched tasks, and logs when hidden', async ({
  page,
}) => {
  const holderId = 'e2e_busy_holder_item'
  const busyId = 'e2e_busy_probe_item'
  const cleanLabel = '#İstanbul/İzmir%c%s%o'
  const pageErrors: string[] = []
  const busyWarns: { text: string; argsCount: number }[] = []
  const tickerWarns: { text: string; argsCount: number }[] = []
  const tickerSample = 'key buttons: the page did not respond for 1050 ms, until 12:00:00; box 1250 ms since tick'
  page.on('pageerror', e => pageErrors.push(e.message))
  page.on('console', msg => {
    if (msg.type() !== 'warning') return
    if (msg.text().includes('app: busy ')) busyWarns.push({ text: msg.text(), argsCount: msg.args().length })
    if (msg.text().includes('key buttons: the page did not respond'))
      tickerWarns.push({ text: msg.text(), argsCount: msg.args().length })
  })

  await writeAliceItem(
    holderId,
    '#e2e_busy_holder #_async\n```js\nawait new Promise(resolve => { window.__releaseBusyHolder = resolve })\n```'
  )
  await writeAliceItem(
    busyId,
    `${cleanLabel} travel\n\`\`\`js\nfunction busy_step() { window.__advanceBusyClock(1200) }\n\`\`\``
  )

  const { decryptWithSecret } = await import('../../src/crypto.js')
  type DecryptedLine = { time: number; level: string; item: string | null; text: string }
  let cleanupRefusals = 0

  try {
    await page.addInitScript(() => {
      const origConfirm = window.confirm.bind(window)
      window.confirm = ((msg?: string) => {
        if (msg === 'e2e-box-secret-question' && typeof (window as any).__advanceBusyClock === 'function') {
          ;(window as any).__advanceBusyClock(700)
          return false
        }
        return origConfirm(msg)
      }) as typeof window.confirm
    })
    await loadReturning(page)
    const instanceId = await instanceRecorded(page)
    await expect
      .poll(
        () =>
          page.evaluate(
            ({ hId, bId }) =>
              window.__hiddenAuthoritative &&
              !!window._item(hId, true) &&
              !!window._item(bId, true) &&
              window.__items.every(i => i.savedId && !i.saving),
            { hId: holderId, bId: busyId }
          ),
        { timeout: 15_000 }
      )
      .toBe(true)

    // Scoped test clock: advances performance.now() on demand without real 1.2 s spins or reload
    await page.evaluate(() => {
      const origDesc = Object.getOwnPropertyDescriptor(performance, 'now')
      const origNow = performance.now.bind(performance)
      let offset = 10_000 // > 2 s past startup so startup steps slid out of the window
      ;(window as any).__restoreBusyClock = () => {
        if (origDesc) Object.defineProperty(performance, 'now', origDesc)
        else delete (performance as any).now
        delete (window as any).__advanceBusyClock
        delete (window as any).__restoreBusyClock
      }
      ;(window as any).__advanceBusyClock = (ms: number) => {
        offset += ms
      }
      Object.defineProperty(performance, 'now', {
        value: () => origNow() + offset,
        configurable: true,
        writable: true,
      })
    })

    // Phase 1 (visible): hold item A's async run open while item B's dispatched task keeps the page busy
    // and an ordinary empty-stack sentinel warning runs, then let A finish and inspect A's _log.
    await page.evaluate(hId => {
      ;(window as any).__releaseBusyHolder = null
      ;(window as any).__holderDone = false
      Promise.resolve((window._item(hId) as any).eval('', { async: true })).finally(() => {
        ;(window as any).__holderDone = true
      })
    }, holderId)
    await expect.poll(() => page.evaluate(() => typeof (window as any).__releaseBusyHolder === 'function'), { timeout: 15_000 }).toBe(true)

    const dialogAccessor = await page.evaluate(() => {
      const desc = Object.getOwnPropertyDescriptor(window, '_dialog_ms')
      const diagDesc = Object.getOwnPropertyDescriptor(window, '_warn_diagnostic')
      return {
        before: window._dialog_ms,
        hasGetter: typeof desc?.get === 'function',
        hasSetter: desc?.set !== undefined,
        configurable: desc?.configurable,
        hasWarnDiag: typeof diagDesc?.value === 'function',
        warnDiagWritable: diagDesc?.writable,
        warnDiagConfigurable: diagDesc?.configurable,
      }
    })
    expect(dialogAccessor, 'read-only _dialog_ms accessor and _warn_diagnostic entry point').toEqual({
      before: 0,
      hasGetter: true,
      hasSetter: false,
      configurable: false,
      hasWarnDiag: true,
      warnDiagWritable: false,
      warnDiagConfigurable: false,
    })

    await page.evaluate(
      ({ bId, sample }) => {
        console.warn('e2e-busy-sentinel')
        window._warn_diagnostic?.(sample)
        ;(window as any).__busyTaskDone = false
        ;(window as any).__confirmReturn = undefined
        const t = (window._item(bId) as any).dispatch_task(
          'busy_probe',
          () => {
            ;(window as any).__confirmReturn = window.confirm('e2e-box-secret-question')
            ;(window as any).__advanceBusyClock(500)
          },
          0
        )
        t._on_done = () => {
          ;(window as any).__busyTaskDone = true
        }
      },
      { bId: busyId, sample: tickerSample }
    )
    await expect.poll(() => page.evaluate(() => (window as any).__busyTaskDone), { timeout: 15_000 }).toBe(true)

    await page.evaluate(() => (window as any).__releaseBusyHolder())
    await expect.poll(() => page.evaluate(() => (window as any).__holderDone), { timeout: 15_000 }).toBe(true)
    await expect
      .poll(
        () =>
          page.evaluate(hId => {
            const it = window.__items.find(i => i.id == hId) as any
            return !!it && !it.running && !it.saving && !it.saveTask && !it.unackedWrites?.length
          }, holderId),
        { timeout: 15_000 }
      )
      .toBe(true)

    const logA = await page.evaluate(hId => (window._item(hId) as any).read('_log') as string, holderId)
    const confirmRet = await page.evaluate(() => (window as any).__confirmReturn)
    const boxAfter = await page.evaluate(() => window._dialog_ms)
    expect(confirmRet, 'wrapped confirm preserves false return value').toBe(false)
    expect(typeof boxAfter, '_dialog_ms stays numeric').toBe('number')
    expect(Math.round(boxAfter!), '_dialog_ms records stubbed confirm duration (rounded)').toBeGreaterThanOrEqual(700)
    expect(boxAfter!, '_dialog_ms stays bounded to dialog duration').toBeLessThan(1000)

    expect(logA, 'item A _log keeps the ordinary empty-stack sentinel').toContain('e2e-busy-sentinel')
    expect(logA, 'busy diagnostic never enters item A _log').not.toContain('app: busy')
    expect(logA, 'app busy box suffix never enters item A _log').not.toContain('(box ')
    expect(logA, 'ticker diagnostic via _warn_diagnostic never enters item A _log').not.toContain('; box ')
    expect(logA, 'dialog message never leaks into item A _log').not.toContain('e2e-box-secret-question')
    expect(tickerWarns, '_warn_diagnostic emits ticker line once as single-arg native warn').toEqual([
      { text: tickerSample, argsCount: 1 },
    ])
    expect(logA, 'item B label never leaks into item A _log').not.toContain('İstanbul')
    expect(logA, 'item B label never leaks into item A _log').not.toContain('İzmir')

    expect(busyWarns.length, 'dispatched task logs exactly one busy warning').toBe(1)
    expect(busyWarns[0].argsCount, 'single-arg native warn prevents format-string substitution').toBe(1)
    const visibleLine = busyWarns[0].text
    expect(visibleLine.length, 'line stays within 200-char console record bound').toBeLessThanOrEqual(200)
    const visibleMatch = visibleLine.match(
      /^app: busy \d+ ms: #İstanbul\/İzmir%c%s%o x[12] (\d+) ms(?:; .+)? \(box (\d+) ms\)$/
    )
    expect(visibleMatch, `names only the actual label and carries (box N ms): ${visibleLine}`).not.toBeNull()
    expect(Number(visibleMatch![2]), 'box suffix matches _dialog_ms delta').toBe(Math.round(boxAfter!))
    expect(visibleLine).not.toContain('e2e-box-secret-question')
    expect(visibleLine).not.toContain('#İstanbul/İzmir%c%s%o t')
    expect(visibleLine).not.toContain('of the last 2 s')
    expect(visibleLine).not.toMatch(/\(window hidden\)$/)

    // Publish heartbeat and verify the encrypted console record carries the busy line once + sentinel
    await page.evaluate(() => {
      localStorage.setItem('mindpage_device_name', 'busy-rec-1')
      window.dispatchEvent(new Event('storage'))
    })
    await expect.poll(async () => (await instanceRecord(instanceId)).device_name ?? null, { timeout: 15_000 }).toBe(
      'busy-rec-1'
    )
    await page.evaluate(() =>
      Promise.race([
        window.firebase.firestore.waitForPendingWrites(window.firebase.firestore.getFirestore(window.firebase)),
        new Promise((_, reject) => setTimeout(() => reject(new Error('timed out waiting for busy-rec-1')), 10_000)),
      ])
    )
    const rec1 = await instanceRecord(instanceId)
    expect(typeof rec1.console).toBe('string')
    const lines1 = JSON.parse(await decryptWithSecret(rec1.console, secretFor(ALICE, PHRASE))) as DecryptedLine[]
    const recBusy1 = lines1.filter(l => l.level === 'warn' && l.text.startsWith('app: busy '))
    expect(recBusy1.length, 'console record holds exactly one busy line').toBe(1)
    expect(recBusy1[0].item, 'busy line carries null item').toBeNull()
    expect(recBusy1[0].text, 'console record stores exact plain-text line').toBe(visibleLine)
    const recTicker1 = lines1.filter(l => l.level === 'warn' && l.text === tickerSample)
    expect(recTicker1.length, 'console record holds exactly one ticker line via _warn_diagnostic').toBe(1)
    expect(recTicker1[0].item, 'ticker diagnostic carries null item').toBeNull()
    expect(JSON.stringify(lines1), 'dialog message never leaks into console record').not.toContain(
      'e2e-box-secret-question'
    )
    expect(lines1.some(l => l.level === 'warn' && l.text === 'e2e-busy-sentinel'), 'sentinel recorded too').toBe(true)

    // Phase 2 (hidden, same page after advancing past 60 s quiet period): real layout + invoke while hidden
    busyWarns.length = 0
    await setVisibility(page, 'hidden')
    await page.evaluate(bId => {
      ;(window as any).__advanceBusyClock(65_000)
      ;(window as any).__layout()
      ;(window as any).__busyHiddenDone = false
      setTimeout(() => {
        ;(window._item(bId) as any).invoke(() => {
          ;(window as any).__advanceBusyClock(1200)
        })
        ;(window as any).__busyHiddenDone = true
      }, 0)
    }, busyId)
    await expect.poll(() => page.evaluate(() => (window as any).__busyHiddenDone), { timeout: 15_000 }).toBe(true)

    expect(busyWarns.length, 'hidden page logs exactly one busy warning').toBe(1)
    expect(busyWarns[0].argsCount).toBe(1)
    const hiddenLine = busyWarns[0].text
    expect(hiddenLine.length).toBeLessThanOrEqual(200)
    expect(hiddenLine, 'hidden warning carries (box 0 ms) before (window hidden)').toMatch(
      /^app: busy \d+ ms: #İstanbul\/İzmir%c%s%o x1 (\d+) ms(?:; .+)? \(box 0 ms\) \(window hidden\)$/
    )
    expect(await page.evaluate(() => window._dialog_ms), 'hidden phase adds no dialog time').toBe(boxAfter)

    await page.evaluate(() => {
      localStorage.setItem('mindpage_device_name', 'busy-rec-2')
      window.dispatchEvent(new Event('storage'))
    })
    await expect.poll(async () => (await instanceRecord(instanceId)).device_name ?? null, { timeout: 15_000 }).toBe(
      'busy-rec-2'
    )
    await page.evaluate(() =>
      Promise.race([
        window.firebase.firestore.waitForPendingWrites(window.firebase.firestore.getFirestore(window.firebase)),
        new Promise((_, reject) => setTimeout(() => reject(new Error('timed out waiting for busy-rec-2')), 10_000)),
      ])
    )
    const rec2 = await instanceRecord(instanceId)
    expect(typeof rec2.console).toBe('string')
    const lines2 = JSON.parse(await decryptWithSecret(rec2.console, secretFor(ALICE, PHRASE))) as DecryptedLine[]
    const recBusy2 = lines2.filter(l => l.level === 'warn' && l.text.startsWith('app: busy '))
    expect(recBusy2.length, 'hidden busy warning recorded alongside earlier visible one').toBe(2)
    expect(recBusy2[1].item).toBeNull()
    expect(recBusy2[1].text).toBe(hiddenLine)
    expect(pageErrors, 'no pageerror').toEqual([])
  } finally {
    await page.evaluate(() => {
      delete (window as any).__confirmReturn
      ;(window as any).__restoreBusyClock?.()
    }).catch(() => {})
    await page.evaluate(() => localStorage.removeItem('mindpage_device_name')).catch(() => {})
    for (const id of [holderId, busyId]) {
      await firestore()
        .doc(`items/${id}`)
        .delete()
        .catch(() => {
          cleanupRefusals++
        })
    }
  }
  expect(cleanupRefusals, 'server cleanup deleted fixtures cleanly').toBe(0)
})

test('fault notes: a dismissed restore prompt survives reload as one warning, clears the key, and a second reload prints nothing', async ({
  page,
}) => {
  await loadAnonymous(page)
  const pageErrors: string[] = []
  page.on('pageerror', e => pageErrors.push(e.message))
  await page.evaluate(() => {
    const item = window.__items[0] as unknown as { text: string }
    item.text += ' (unsaved)'
  })
  await restore(page)
  const later = page.locator('.button.cancel', { hasText: /^Later$/ })
  await expect(later).toBeVisible()
  await later.click()
  await expect(later).toBeHidden()

  const warns1: string[] = []
  page.on('console', msg => {
    if (msg.type() === 'warning' && msg.text().includes('prior faults:')) warns1.push(msg.text())
  })
  await page.reload()
  await reloaded(page)
  expect(warns1.length, 'first reload emits one prior-fault warning').toBe(1)
  expect(warns1[0], 'warning carries the restore dialog token with age').toMatch(
    /^app: prior faults: dlg:restore x1 \(\d+s\)$/
  )
  expect(
    await page.evaluate(() => sessionStorage.getItem('mindpage_fault_notes')),
    'fault-note key cleared at load'
  ).toBeNull()
  const appLog = await page.evaluate(
    () => (window._item(window.__items[0].id) as any).get_log({ since: 0, level: 'warn', source: 'any' }) as string[]
  )
  expect(appLog.filter(l => l.includes('prior faults:')), 'warning entered the wrapped startup replay log').toEqual([
    `WARNING: ${warns1[0]}`,
  ])

  warns1.length = 0
  await page.reload()
  await reloaded(page)
  expect(warns1, 'second reload prints no prior-fault warning').toEqual([])
  expect(
    await page.evaluate(() => sessionStorage.getItem('mindpage_fault_notes')),
    'fault-note key stays absent after second reload'
  ).toBeNull()
  expect(pageErrors, 'no pageerror').toEqual([])
})

test('fetch pass-through: initial Listen/Write backchannel 400 reopens without t=2 while later AID, 503, and non-channel fetches still throw', async ({
  page,
  browserName,
}) => {
  const emulatorHost = process.env.FIRESTORE_EMULATOR_HOST ?? '127.0.0.1:8080'
  const escapedHost = emulatorHost.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const channelRe = new RegExp(`^http://${escapedHost}/google\\.firestore\\.v1\\.Firestore/(Write|Listen)/channel(?:\\?|$)`)
  const DUMMY_SID = 'e2e_fetch_pass_control_sid'
  const LABEL = '#e2e_fetch_pass_init'
  const TEXT = `${LABEL} write settled after initial channel 400`
  const projectId = laneProjectId()
  const databaseParam = encodeURIComponent(`projects/${projectId}/databases/(default)`)
  const oneByOnePng = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII',
    'base64'
  )

  // Stub offline external images, fonts, and the seeded YouTube iframe so reload produces no unrelated network console errors
  await page.route(/^https?:\/\/(?!(?:[\w-]+\.)*localhost|127\.0\.0\.1)/, route => {
    const req = route.request()
    if (req.resourceType() === 'image') return route.fulfill({ status: 200, contentType: 'image/png', body: oneByOnePng })
    if (req.url().startsWith('https://fonts.googleapis.com/'))
      return route.fulfill({ status: 200, contentType: 'text/css', body: '' })
    if (req.resourceType() === 'document' && req.url().startsWith('https://www.youtube.com/embed/'))
      return route.fulfill({ status: 200, contentType: 'text/html', body: '' })
    if (req.url().startsWith('https://apis.google.com/js/api.js'))
      return route.abort()
    return route.continue()
  })

  await loadAdmin(page)
  const appOrigin = new URL(page.url()).origin
  const corsHeaders = {
    'access-control-allow-credentials': 'true',
    'access-control-allow-origin': appOrigin,
    'access-control-expose-headers': 'x-client-wire-protocol, x-http-session-id, x-http-initial-response',
    vary: 'Origin',
  }
  const directControls = [
    {
      name: 'later-AID 400 stays thrown with exact status and body',
      url: `http://${emulatorHost}/google.firestore.v1.Firestore/Write/channel?VER=8&database=${databaseParam}&RID=rpc&SID=${DUMMY_SID}&AID=1&CI=0&TYPE=xmlhttp&t=1`,
      status: 400,
      body: 'e2e-later-aid-400-body',
    },
    {
      name: 'first-GET 503 stays thrown with exact status and body',
      url: `http://${emulatorHost}/google.firestore.v1.Firestore/Listen/channel?VER=8&database=${databaseParam}&RID=rpc&SID=${DUMMY_SID}&AID=0&CI=0&TYPE=xmlhttp&t=1`,
      status: 503,
      body: 'e2e-first-get-503-body',
    },
    {
      name: 'non-channel error stays thrown with exact status and body',
      url: `${appOrigin}/__e2e_fetch_pass_non_channel__`,
      status: 418,
      body: 'e2e-non-channel-418-body',
    },
  ]
  const controlByUrl = new Map(directControls.map(ctrl => [ctrl.url, ctrl]))

  type ChanState = {
    firstSid: string | null
    refusedDispatched: number
    observed400: number
    freshOpen200: boolean
    replacementGet200Sid: string | null
  }
  const channels: Record<'Write' | 'Listen', ChanState> = {
    Write: { firstSid: null, refusedDispatched: 0, observed400: 0, freshOpen200: false, replacementGet200Sid: null },
    Listen: { firstSid: null, refusedDispatched: 0, observed400: 0, freshOpen200: false, replacementGet200Sid: null },
  }
  const consoleErrors: string[] = []
  const jsConsoleErrors: string[] = []
  const pageErrors: string[] = []
  let reloading = false
  let armed = false
  let createdId: string | null = null
  let cleanupRefusals = 0

  const classify = (req: { url(): string; method(): string }) => {
    const raw = req.url()
    if (!channelRe.test(raw)) return null
    const url = new URL(raw)
    const chan: 'Write' | 'Listen' = url.pathname.endsWith('/Write/channel') ? 'Write' : 'Listen'
    const method = req.method()
    const sid = url.searchParams.get('SID')
    const isBackchannel = method === 'GET' && url.searchParams.get('RID') === 'rpc' && !!sid
    return { chan, method, sid, isBackchannel, isControl: sid === DUMMY_SID }
  }

  page.on('framenavigated', frame => {
    if (reloading && !armed && frame === page.mainFrame()) armed = true
  })
  page.on('pageerror', e => pageErrors.push(String(e)))
  page.on('console', msg => {
    if (!armed || msg.type() !== 'error') return
    const loc = msg.location()
    if (msg.args().length > 0) jsConsoleErrors.push(msg.text())
    if (isEmulatorChannel400({ text: msg.text(), location: loc, argsCount: msg.args().length }, { emulatorHost, projectId }))
      return
    if (
      browserName === 'webkit' &&
      msg.args().length === 0 &&
      loc.lineNumber === 0 &&
      loc.columnNumber === 0 &&
      ((loc.url === '' && msg.text().startsWith('Failed to preconnect to https://fonts.gstatic.com/')) ||
        (loc.url.startsWith('https://apis.google.com/js/api.js') && msg.text().startsWith('Failed to load resource')))
    )
      return
    consoleErrors.push(loc.url ? `${msg.text()} (${loc.url})` : msg.text())
  })

  // Count ALL dispatched requests (including canceled ones) on each channel's refused first SID
  page.on('request', req => {
    if (!armed) return
    const c = classify(req)
    if (!c || c.isControl || !c.isBackchannel || !c.sid) return
    const st = channels[c.chan]
    st.firstSid ??= c.sid
    if (c.sid === st.firstSid) st.refusedDispatched++
  })

  // Record observed HTTP statuses separately from route interception
  page.on('response', res => {
    if (!armed) return
    const c = classify(res.request())
    if (!c || c.isControl) return
    const st = channels[c.chan]
    if (c.isBackchannel && c.sid) {
      st.firstSid ??= c.sid
      if (c.sid === st.firstSid) {
        if (res.status() === 400) st.observed400++
      } else if (res.status() === 200 && st.replacementGet200Sid === null) {
        st.replacementGet200Sid = c.sid
      }
    } else if (c.method === 'POST' && !c.sid && st.firstSid !== null && res.status() === 200) {
      st.freshOpen200 = true
    }
  })

  await page.route(channelRe, async route => {
    if (!armed) return route.continue()
    const req = route.request()
    const ctrl = controlByUrl.get(req.url())
    if (ctrl) {
      return route.fulfill({
        status: ctrl.status,
        headers: { ...corsHeaders, 'content-type': 'text/plain' },
        body: ctrl.body,
      })
    }
    const c = classify(req)
    if (c && !c.isControl && c.isBackchannel && c.sid) {
      const st = channels[c.chan]
      st.firstSid ??= c.sid
      if (c.sid === st.firstSid) return route.fulfill({ status: 400, headers: corsHeaders, body: '' })
    }
    return route.continue()
  })

  await page.route(directControls[2].url, route =>
    route.fulfill({
      status: directControls[2].status,
      headers: { 'content-type': 'text/plain' },
      body: directControls[2].body,
    })
  )

  try {
    reloading = true
    await page.reload({ waitUntil: 'load' })
    expect(armed, 'reload armed channel interception').toBe(true)

    // Poll until either channel dispatches a second attempt on its refused SID (failing early at
    // t=2 before WebChannel's long backoffs) or both channels recover, then assert once
    const recovered = (st: ChanState) => st.observed400 >= 1 && st.freshOpen200 && st.replacementGet200Sid !== null
    await expect
      .poll(
        () =>
          channels.Write.refusedDispatched > 1 ||
          channels.Listen.refusedDispatched > 1 ||
          (recovered(channels.Write) && recovered(channels.Listen)),
        { message: 'Write and Listen recovered (or retried on refused SID)', timeout: 30_000, intervals: [25, 25, 50] }
      )
      .toBe(true)

    for (const chan of ['Write', 'Listen'] as const) {
      expect(channels[chan].refusedDispatched, `${chan} refused SID must not dispatch a second attempt (t=2)`).toBe(1)
      expect(channels[chan].observed400, `${chan} observed HTTP 400 on refused SID`).toBe(1)
      expect(channels[chan].freshOpen200, `${chan} opened a fresh SID with HTTP 200`).toBe(true)
      expect(channels[chan].replacementGet200Sid, `${chan} replacement GET returned HTTP 200 on a new SID`).not.toBeNull()
      expect(channels[chan].replacementGet200Sid, `${chan} replacement SID differs from refused SID`).not.toBe(
        channels[chan].firstSid
      )
    }

    await waitForApp(page)
    await expect.poll(() => page.evaluate(() => window._server_confirmed), { timeout: 30_000 }).toBe(true)

    await page.evaluate(t => void window._create(t), TEXT)
    await waitWritesSettled(page, LABEL)
    createdId = await savedId(page, LABEL)
    expect(createdId, 'created item has saved_id').toBeTruthy()
    const snap = await firestore().collection('items').doc(createdId!).get()
    expect(snap.exists, `items/${createdId} exists in Firestore`).toBe(true)
    expect(snap.data()?.text, 'Firestore text matches admin write').toBe(TEXT)
    expect(consoleErrors, 'no console error outside emulator channel 400').toEqual([])

    // Direct controls on the same page with the real built wrapper: later-AID 400, first-GET 503,
    // and non-channel HTTP error must all throw with exact `.resp.status` and `.body`
    const probeFetch = async (url: string) =>
      page.evaluate(async targetUrl => {
        try {
          const resp = await window.fetch(new Request(targetUrl, { method: 'GET' }))
          return { threw: false, status: resp.status, body: await resp.text() }
        } catch (e: any) {
          return {
            threw: true,
            status: e?.resp?.status ?? null,
            body: typeof e?.body === 'string' ? e.body : null,
          }
        }
      }, url)

    for (const ctrl of directControls) {
      expect(await probeFetch(ctrl.url), ctrl.name).toEqual({
        threw: true,
        status: ctrl.status,
        body: ctrl.body,
      })
    }

    expect(jsConsoleErrors, 'no JS console.error').toEqual([])
    expect(pageErrors, 'no pageerror').toEqual([])
  } finally {
    await page.evaluate(l => window._item(l, true)?.delete(false), LABEL).catch(() => {})
    if (createdId) {
      await firestore()
        .collection('items')
        .doc(createdId)
        .delete()
        .catch(() => {
          cleanupRefusals++
        })
    }
  }
  expect(cleanupRefusals, 'server cleanup deleted fixture cleanly').toBe(0)
})

const AUTH_EMU_HOST = process.env.FIREBASE_AUTH_EMULATOR_HOST ?? '127.0.0.1:9099'
const FS_EMU_HOST = process.env.FIRESTORE_EMULATOR_HOST ?? '127.0.0.1:8080'

async function countFirestoreMutations(page: Page): Promise<number> {
  return page.evaluate(async () => {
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
      } finally {
        db.close()
      }
    }
    return total
  })
}

async function cleanupTestAccount(uid: string): Promise<number> {
  let refusals = 0
  const db = firestore()
  for (const col of ['items', 'history', 'instances']) {
    const snap = await db.collection(col).where('user', '==', uid).get().catch(() => null)
    if (!snap) {
      refusals++
      continue
    }
    for (const d of snap.docs) {
      await d.ref.delete().catch(() => {
        refusals++
      })
    }
  }
  await db.collection('users').doc(uid).delete().catch(() => {
    refusals++
  })
  await adminAuth().deleteUser(uid).catch(e => {
    if (e?.code !== 'auth/user-not-found') refusals++
  })
  return refusals
}

const dropSecrets = (page: Page) => page.evaluate(() => { localStorage.removeItem('mindpage_secret'); localStorage.removeItem('mindpage_key1') })
const drainWrites = (page: Page) => page.evaluate(() => window.firebase.firestore.waitForPendingWrites(window.firebase.firestore.getFirestore(window.firebase)))
// Waits for startup /_welcome (or other async create) to land and every item to settle through
// onSaveDone, then drains Firestore's queue (waitForPendingWrites misses writes not yet enqueued
// by getDoc/encryptItem and resolves before post-ack async onSaveDone decryption clears saving).
async function waitAllItemsClean(page: Page, minItems = 1): Promise<void> {
  await expect
    .poll(
      () =>
        page.evaluate(
          min =>
            window.__items.length >= min &&
            (window.__items as any[]).every(
              it => !!it.savedId && !it.saving && !it.saveTask && !it.unackedWrites?.length && it.text == it.savedText
            ),
          minItems
        ),
      { timeout: 30_000 }
    )
    .toBe(true)
  await drainWrites(page)
}
const afterModalKey = (page: Page) => page.evaluate(() => new Promise<void>(r => setTimeout(() => requestAnimationFrame(() => r()), 0)))
const currentAuthUid = (page: Page) => page.evaluate(() => (window.firebase.auth.getAuth(window.firebase) as { currentUser?: { uid?: string } | null }).currentUser?.uid ?? null)

const enterPhraseModal = async (page: Page, prompt: RegExp, value: string, button: string) => {
  await expect(page.getByText(prompt)).toBeVisible({ timeout: 60_000 })
  await page.fill('#modal-input', value)
  await page.locator('.modal .button.confirm', { hasText: button }).click()
}

const cancelToDiscard = async (page: Page) => {
  await page.locator('.modal .button.cancel', { hasText: 'Sign Out' }).click()
  const modal = page.locator('.background.visible .modal')
  await expect(modal).toContainText('permanently')
  return modal
}

async function withAuthRefusalAccount(
  page: Page,
  u: TestUser,
  body: (ctl: { setBlockWrites: (v: boolean) => void }) => Promise<void>
) {
  const pageErrors: string[] = []
  page.on('pageerror', e => pageErrors.push(String(e)))
  const writeRe = new RegExp(`^http://${FS_EMU_HOST.replace(/\./g, '\\.')}/google\\.firestore\\.v1\\.Firestore/Write/channel`)
  let blockWrites = false
  let cleanupRefusals = 0
  try {
    await cleanupTestAccount(u.uid)
    await page.route(writeRe, route => (blockWrites ? route.abort('failed') : route.continue()))
    await body({ setBlockWrites: v => { blockWrites = v } })
    expect(pageErrors, 'no pageerror').toEqual([])
  } finally {
    blockWrites = false
    await page.unroute(writeRe).catch(() => {})
    cleanupRefusals = await cleanupTestAccount(u.uid)
  }
  expect(cleanupRefusals, 'server cleanup clean').toBe(0)
}

test('auth refusal startup: disabled user signs out cleanly while quota and server errors keep the session', async ({ page }) => {
  const u: TestUser = { uid: 'e2e_auth_refusal_start', displayName: 'Auth Start', email: 'auth_start@e2e.test' }
  const lookupUrl = `http://${AUTH_EMU_HOST}/identitytoolkit.googleapis.com/v1/accounts:lookup*`
  await withAuthRefusalAccount(page, u, async () => {
    await page.goto('/')
    await page.evaluate(sec => { localStorage.setItem('mindpage_secret', sec); localStorage.setItem('mindpage_kdf', 'off') }, secretFor(u, 'auth startup test phrase'))
    await loadUser(page, u)
    await waitForApp(page)
    const cors = { 'access-control-allow-origin': new URL(page.url()).origin, 'access-control-allow-credentials': 'true', vary: 'Origin' }

    for (const [name, status, message] of [
      ['500 INTERNAL_ERROR', 500, 'INTERNAL_ERROR'],
      ['429 QUOTA_EXCEEDED', 429, 'QUOTA_EXCEEDED'],
      ['400 TOO_MANY_ATTEMPTS_TRY_LATER', 400, 'TOO_MANY_ATTEMPTS_TRY_LATER'],
    ] as const) {
      let seen = 0
      await page.route(lookupUrl, route => { seen++; return route.fulfill({ status, contentType: 'application/json', headers: cors, body: JSON.stringify({ error: { code: status, message } }) }) })
      await page.reload()
      await waitForApp(page)
      expect(seen, `${name} intercepted`).toBeGreaterThanOrEqual(1)
      expect([await page.evaluate(() => window._user?.uid ?? null), await currentAuthUid(page)], `${name} keeps session`).toEqual([u.uid, u.uid])
      await page.unroute(lookupUrl)
    }

    await adminAuth().updateUser(u.uid, { disabled: true })
    await page.reload()
    await expect(page.getByText(/MindPage could not sign you in/)).toBeVisible({ timeout: 30_000 })
    expect(await currentAuthUid(page), 'disabled user cleared').toBeNull()
    await page.locator('.modal .button.cancel', { hasText: 'Cancel' }).click()
    await expect(page.getByText('Stay Anonymous', { exact: true })).toBeVisible({ timeout: 30_000 })
  })
})

test('auth refusal mid-session and ask-first: holds reload for queued save, keeps unsent work on Later/Reload/Back, discards only on Sign Out & Discard', async ({ page }) => {
  const u: TestUser = { uid: 'e2e_auth_refusal_mid', displayName: 'Auth Mid', email: 'auth_mid@e2e.test' }
  const phrase = 'auth mid test phrase'
  const tokenUrl = `http://${AUTH_EMU_HOST}/securetoken.googleapis.com/v1/token*`
  await withAuthRefusalAccount(page, u, async ({ setBlockWrites }) => {
    try {
      await loadUser(page, u)
      await enterPhraseModal(page, /Choose a .*secret phrase/, phrase, 'Continue')
      await enterPhraseModal(page, /Confirm your new secret phrase/, phrase, 'Confirm')
      await waitForApp(page)
      await expect.poll(() => page.evaluate(() => window._server_confirmed), { timeout: 30_000 }).toBe(true)
      await waitAllItemsClean(page)

      const textA = '#ar_edit initial synced'
      const textB = '#ar_edit held intermediate B'
      await page.evaluate(a => { window._create(a); window._create('#ar_del initial synced') }, textA)
      await waitWritesSettled(page, '#ar_edit')
      await waitWritesSettled(page, '#ar_del')
      await drainWrites(page)

      const editId = (await page.evaluate(() => window._item('#ar_edit')?.saved_id ?? null))!
      const delId = (await page.evaluate(() => window._item('#ar_del')?.saved_id ?? null))!
      const preEditCipher = (await firestore().collection('items').doc(editId).get()).data()!.cipher

      // Hold 1: save A -> B (held unacked), then save B -> A (queued in saveTask behind B).
      // item.text === item.savedText === A while saveTask holds the queued return write; external-auth
      // recovery must open before any reload or native beforeunload dialog.
      setBlockWrites(true)
      await page.evaluate(b => { window._item('#ar_edit')!.write(b, '') }, textB)
      await expect.poll(() => page.evaluate(id => ((window.__items as any[]).find(x => x.savedId === id)?.unackedWrites ?? []).length, editId)).toBe(1)
      await page.evaluate(a => { window._item('#ar_edit')!.write(a, '') }, textA)
      expect(
        await page.evaluate(id => {
          const it = (window.__items as any[]).find(x => x.savedId === id)
          return { text: it.text, saved: it.savedText, waiting: !!it.saveTask, unacked: (it.unackedWrites ?? []).length }
        }, editId),
        'queued save A behind held B while saveTask is pending'
      ).toEqual({ text: textA, saved: textA, waiting: true, unacked: 1 })
      expect((await firestore().collection('items').doc(editId).get()).data()!.cipher, 'server unchanged while write B is held').toBe(preEditCipher)

      // Mend 2: also create a brand-new item while writes are held, wait for its first version to reach
      // local storage (savedId still null), then open its editor and type a distinct unsaved suffix.
      const mutsBeforeCreate = await countFirestoreMutations(page)
      await page.evaluate(() => window._create('#ar_new first local version'))
      await expect.poll(() => countFirestoreMutations(page), { timeout: 15_000 }).toBeGreaterThan(mutsBeforeCreate)
      const newLocalId = (await page.evaluate(() => {
        const it = (window.__items as any[]).find(x => typeof x.text === 'string' && x.text.includes('#ar_new first local version'))
        return it && !it.savedId ? (it.id as string) : null
      }))!
      expect(newLocalId, 'pending create has local id and null savedId').toBeTruthy()
      const newPara = page.locator(`#item-${newLocalId} p`).first()
      const newBox = (await newPara.boundingBox())!
      await newPara.click({ position: { x: newBox.width / 2, y: newBox.height / 2 } })
      const newTextarea = page.locator(`#textarea-${newLocalId}`)
      await expect(newTextarea, 'pending create editor opened').toBeVisible()
      const UNSAVED_SUFFIX = ' UNSAVED_CREATE_SUFFIX_99'
      await newTextarea.pressSequentially(UNSAVED_SUFFIX)
      await expect(newTextarea).toHaveValue(new RegExp(UNSAVED_SUFFIX.trim()))

      const beforeInit = await page.evaluate(() => window._init_time)
      const seenDialogs: string[] = []
      const onDialog = (d: { type: () => string; dismiss: () => Promise<void> }) => { seenDialogs.push(d.type()); void d.dismiss() }
      page.on('dialog', onDialog)
      const cors = { 'access-control-allow-origin': new URL(page.url()).origin, 'access-control-allow-credentials': 'true', vary: 'Origin' }
      await page.route(tokenUrl, route => route.fulfill({ status: 400, contentType: 'application/json', headers: cors, body: JSON.stringify({ error: { code: 400, message: 'TOKEN_EXPIRED' } }) }))
      const refreshCode = await page.evaluate(async () => {
        const auth = window.firebase.auth.getAuth(window.firebase) as { currentUser: { getIdToken: (f: boolean) => Promise<string> } }
        try { await auth.currentUser.getIdToken(true); return null } catch (e: any) { return e?.code ?? String(e) }
      })
      expect(refreshCode).toBe('auth/user-token-expired')

      // Recovery modal opens BEFORE any navigation (no automatic reload, no beforeunload, no loading cover)
      const recModal = page.locator('.background.visible .modal')
      await expect(recModal, 'non-destructive recovery prompt opens before any navigation').toContainText('Your sign-in ended in this window', { timeout: 10_000 })
      expect([await page.evaluate(() => window._init_time), seenDialogs], 'no navigation and no beforeunload').toEqual([beforeInit, []])
      await expect(page.locator('#sapper > .loading')).not.toHaveClass(/visible/)
      page.off('dialog', onDialog)

      // Later keeps text A AND the pending create's open editor + unsaved suffix accessible AFTER the
      // account switch propagates through Firestore (stopIngress in onAccountLeft must freeze removals).
      await recModal.locator('.button.cancel', { hasText: 'Later' }).click()
      await expect(page.locator('.pagehide-note')).toContainText('Sign-in ended. Copy drafts.')
      await page.waitForTimeout(1000)
      expect(await page.evaluate(() => window._item('#ar_edit', true)?.text ?? ''), 'text A accessible after Later').toBe(textA)
      await expect(newTextarea, 'pending create editor stays open after account switch propagates').toBeVisible({ timeout: 2_000 })
      await expect(newTextarea, 'pending create unsaved suffix survives account switch').toHaveValue(new RegExp(UNSAVED_SUFFIX.trim()))
      await page.locator('.pagehide-note button').click()
      await expect(recModal).toContainText('Your sign-in ended in this window')
      await recModal.locator('.button.extra', { hasText: 'Reload' }).click()
      await expect(page.getByText(/MindPage could not sign you in/)).toBeVisible({ timeout: 30_000 })
      await page.unroute(tokenUrl)

      // Sign back in directly and wait for the passphrase prompt (no swallowed navigation timeout)
      const tok = await customToken(u)
      await page.evaluate(t => {
        localStorage.removeItem('mindpage_user')
        sessionStorage.setItem('mindpage_signin_pending', '1')
        document.cookie = '__session=signin_pending;max-age=600;path=/;samesite=lax'
        void window.firebase.auth.signInWithCustomToken(window.firebase.auth.getAuth(window.firebase), t)
      }, tok)
      await expect(page.getByText(/Enter your secret phrase/)).toBeVisible({ timeout: 30_000 })

      // Ask-first: plain Enter never discards (verified right after deferred key handler); Escape, backdrop, Back stay safe
      const discardModal = await cancelToDiscard(page)
      await page.keyboard.press('Enter')
      await afterModalKey(page)
      await expect(discardModal, 'Enter keeps discard modal open').toBeVisible({ timeout: 500 })
      expect(await currentAuthUid(page), 'Enter did not sign out').toBe(u.uid)
      await expect(discardModal.locator('.button.extra', { hasText: 'Sign Out & Discard' })).toBeVisible()

      await page.keyboard.press('Escape')
      await expect(page.getByText(/Enter your secret phrase/)).toBeVisible({ timeout: 10_000 })
      await cancelToDiscard(page)
      await page.mouse.click(5, 5)
      await expect(page.getByText(/Enter your secret phrase/)).toBeVisible({ timeout: 10_000 })
      await cancelToDiscard(page)
      await page.locator('.modal .button.cancel', { hasText: 'Back' }).click()
      await expect(page.getByText(/Enter your secret phrase/)).toBeVisible({ timeout: 10_000 })

      // Unblock writes and enter phrase -> persisted write B flushes to emulator (with exact text B)
      setBlockWrites(false)
      await enterPhraseModal(page, /Enter your secret phrase/, phrase, 'Continue')
      await waitForApp(page)
      await drainWrites(page)
      expect((await firestore().collection('items').doc(editId).get()).data()!.cipher, 'persisted write reached emulator').not.toBe(preEditCipher)
      expect(await page.evaluate(() => window._item('#ar_edit', true)?.text ?? ''), 'persisted write B survived reload and drained').toBe(textB)

      // Lone pending delete: Sign Out & Discard empties IndexedDB and leaves the server item intact
      setBlockWrites(true)
      await page.evaluate(() => window._item('#ar_del')!.delete(false))
      await expect.poll(() => countFirestoreMutations(page), { timeout: 15_000 }).toBeGreaterThanOrEqual(1)
      expect((await firestore().collection('items').doc(delId).get()).exists, 'delete still unsent').toBe(true)
      await dropSecrets(page)
      page.once('dialog', d => d.accept())
      await page.reload()
      await expect(page.getByText(/Enter your secret phrase/)).toBeVisible({ timeout: 30_000 })
      await cancelToDiscard(page)
      page.once('framenavigated', () => setBlockWrites(false))
      await page.locator('.modal .button.extra', { hasText: 'Sign Out & Discard' }).click()
      await expect(page.getByText('Stay Anonymous', { exact: true })).toBeVisible({ timeout: 30_000 })
      expect(await countFirestoreMutations(page), 'Sign Out & Discard emptied IndexedDB').toBe(0)
      expect((await firestore().collection('items').doc(delId).get()).exists, 'discarded delete did not sync').toBe(true)
    } finally {
      await page.unroute(tokenUrl).catch(() => {})
    }
  })
})

test('failed decryption on Reload: clears keys without marking notebook ready, retries after canceled reload, and keeps pending work', async ({ page }) => {
  const u: TestUser = { uid: 'e2e_auth_decrypt_hold', displayName: 'Auth Decrypt', email: 'auth_decrypt@e2e.test' }
  const phrase = 'auth decrypt hold phrase'
  await withAuthRefusalAccount(page, u, async ({ setBlockWrites }) => {
    await page.goto('/')
    await page.evaluate(sec => { localStorage.setItem('mindpage_secret', sec); localStorage.setItem('mindpage_kdf', 'off') }, secretFor(u, phrase))
    await loadUser(page, u)
    await waitForApp(page)
    await waitAllItemsClean(page)
    await page.evaluate(() => window._create('#ar_dec initial secret'))
    await waitWritesSettled(page, '#ar_dec')
    await drainWrites(page)
    const decId = (await page.evaluate(() => window._item('#ar_dec')?.saved_id ?? null))!
    const preCipher = (await firestore().collection('items').doc(decId).get()).data()!.cipher
    const fixtureIds = (await firestore().collection('items').where('user', '==', u.uid).get()).docs.map(d => d.id).sort()

    setBlockWrites(true)
    await page.evaluate(() => window._item('#ar_dec')!.write('#ar_dec queued edit', ''))
    await expect.poll(() => countFirestoreMutations(page), { timeout: 15_000 }).toBeGreaterThanOrEqual(1)
    await dropSecrets(page)
    page.once('dialog', d => d.accept())
    await page.reload()
    await enterPhraseModal(page, /Enter your secret phrase/, 'wrong phrase', 'Continue')
    const errModal = page.locator('.background.visible .modal')
    await expect(errModal).toContainText('Unable to access your account', { timeout: 30_000 })

    // Cancel Reload via beforeunload Stay (exercises reloadPage's mayAskBeforeUnload branch + L5437 onFail)
    const initLogs: string[] = []
    page.on('console', m => { if (/^(?:\[\d+ms\] )?(?:initialized|synchronized) /.test(m.text())) initLogs.push(m.text()) })
    const preMuts = await countFirestoreMutations(page)
    await page.clock.install()
    let stayed = false
    page.once('dialog', async d => { stayed = d.type() === 'beforeunload'; await d.dismiss() })
    await page.evaluate(() => { (window as any).__e2eReleaseHold = (window as any)._hold_reload('e2e-stay', 'stay') })
    await errModal.locator('.button.cancel', { hasText: 'Reload' }).click()
    await expect.poll(() => stayed, { message: 'beforeunload canceled Reload', timeout: 10_000 }).toBe(true)
    await page.clock.fastForward(200)

    // Hold 2: keys cleared, notebook NOT marked ready, no /_welcome or instance write dispatched
    expect(await page.evaluate(() => localStorage.getItem('mindpage_secret')), 'keys cleared on Reload').toBeNull()
    await expect(page.locator('#sapper > .loading'), 'loading cover stays up (not marked ready)').toHaveClass(/visible/)
    expect(initLogs, 'no initialized/synchronized log after failed decrypt').toEqual([])
    expect(
      (await page.evaluate(() => (window.__items as any[]).map(x => x.savedId ?? x.id))).sort(),
      'no stray /_welcome item added to in-page list'
    ).toEqual(fixtureIds)
    expect(await countFirestoreMutations(page), 'no instance or welcome write queued').toBe(preMuts)

    // Stranded page retry: dismiss kept-page unsaved notice, then 20 s fail-safe re-opens encryptionError modal
    await page.clock.fastForward(300)
    await expect(page.locator('.modal .button.confirm', { hasText: /^OK$/ })).toBeVisible({ timeout: 5_000 })
    await page.locator('.modal .button.confirm', { hasText: /^OK$/ }).click()
    await page.clock.fastForward(20_500)
    await expect(errModal, 'stranded page re-opens working retry dialog').toContainText('Unable to access your account', { timeout: 5_000 })

    // Release hold and click Reload -> reloads cleanly -> right phrase flushes queued edit with no /_welcome
    await page.evaluate(() => { (window as any).__e2eReleaseHold?.() })
    await errModal.locator('.button.cancel', { hasText: 'Reload' }).click()
    setBlockWrites(false)
    await enterPhraseModal(page, /Enter your secret phrase/, phrase, 'Continue')
    await waitForApp(page)
    await drainWrites(page)
    expect((await firestore().collection('items').doc(decId).get()).data()!.cipher, 'queued edit flushed after recovery').not.toBe(preCipher)
    expect(await page.evaluate(() => window._item('#ar_dec', true)?.text ?? '')).toContain('#ar_dec queued edit')
    expect(
      (await firestore().collection('items').where('user', '==', u.uid).get()).docs.map(d => d.id).sort(),
      'only original fixture items exist on server (no extra /_welcome copy)'
    ).toEqual(fixtureIds)
  })
})

test('auth refusal departure: holds top-box draft and publisher edit, and auto-reloads a clean page', async ({ page }) => {
  const u: TestUser = { uid: 'e2e_auth_refusal_depart', displayName: 'Auth Depart', email: 'auth_depart@e2e.test' }
  const phrase = 'auth depart test phrase'
  const tokenUrl = `http://${AUTH_EMU_HOST}/securetoken.googleapis.com/v1/token*`
  await withAuthRefusalAccount(page, u, async () => {
    const expireSession = async () => {
      const cors = { 'access-control-allow-origin': new URL(page.url()).origin, 'access-control-allow-credentials': 'true', vary: 'Origin' }
      await page.route(tokenUrl, route => route.fulfill({ status: 400, contentType: 'application/json', headers: cors, body: JSON.stringify({ error: { code: 400, message: 'TOKEN_EXPIRED' } }) }))
      const code = await page.evaluate(async () => {
        const auth = window.firebase.auth.getAuth(window.firebase) as { currentUser: { getIdToken: (f: boolean) => Promise<string> } }
        try { await auth.currentUser.getIdToken(true); return null } catch (e: any) { return e?.code ?? String(e) }
      })
      expect(code).toBe('auth/user-token-expired')
    }
    try {
      await page.goto('/')
      await page.evaluate(sec => { localStorage.setItem('mindpage_secret', sec); localStorage.setItem('mindpage_kdf', 'off') }, secretFor(u, phrase))
      await loadUser(page, u)
      await waitForApp(page)
      await waitAllItemsClean(page)

      // Part A (Mend 1a): top MindBox draft alone with every item clean holds reload and survives Later
      expect(
        await page.evaluate(() =>
          (window.__items as any[]).every(it => !it.saving && !it.saveTask && !it.unackedWrites?.length && it.text == it.savedText)
        ),
        'all items clean before top-box draft'
      ).toBe(true)
      const TOP_DRAFT = 'top box draft only before refusal'
      await focusMindbox(page)
      await mindbox(page).pressSequentially(TOP_DRAFT)
      await expect(mindbox(page)).toHaveValue(TOP_DRAFT)
      const beforeBox = await page.evaluate(() => window._init_time)
      const boxDialogs: string[] = []
      const onBoxDialog = (d: { type: () => string; dismiss: () => Promise<void> }) => { boxDialogs.push(d.type()); void d.dismiss() }
      page.on('dialog', onBoxDialog)
      await expireSession()
      const recModal = page.locator('.background.visible .modal')
      await expect(recModal, 'top-box draft alone opens non-destructive recovery before navigation').toContainText('Your sign-in ended in this window', { timeout: 10_000 })
      expect([await page.evaluate(() => window._init_time), boxDialogs], 'no reload and no beforeunload over top-box draft').toEqual([beforeBox, []])
      page.off('dialog', onBoxDialog)
      await recModal.locator('.button.cancel', { hasText: 'Later' }).click()
      await expect(mindbox(page), 'top-box draft survives Later').toHaveValue(TOP_DRAFT)
      await page.unroute(tokenUrl)

      // Part B (control): clean personal page (empty MindBox, clean items) still reloads automatically
      await page.locator('.pagehide-note button').click()
      await recModal.locator('.button.extra', { hasText: 'Reload' }).click()
      await expect(page.getByText(/MindPage could not sign you in/)).toBeVisible({ timeout: 30_000 })
      await page.evaluate(sec => { localStorage.setItem('mindpage_secret', sec); localStorage.setItem('mindpage_kdf', 'off') }, secretFor(u, phrase))
      await loadUser(page, u)
      await waitForApp(page)
      await drainWrites(page)
      await expect(mindbox(page)).toHaveValue('')
      await expireSession()
      await expect(page.getByText(/MindPage could not sign you in/), 'clean personal page auto-reloads on refusal').toBeVisible({ timeout: 30_000 })
      await page.unroute(tokenUrl)

      // Part C (Mend 1b): signed-in publisher editing anonymous notebook holds reload on refusal
      await loadAdmin(page)
      await expect(mindbox(page), 'top box empty so Part C isolates publisher check').toHaveValue('')
      await page.evaluate(() => { (window.__items[0] as unknown as { text: string }).text += ' (publisher unsaved)' })
      const beforeAdmin = await page.evaluate(() => window._init_time)
      const adminDialogs: string[] = []
      const onAdminDialog = (d: { type: () => string; dismiss: () => Promise<void> }) => { adminDialogs.push(d.type()); void d.dismiss() }
      page.on('dialog', onAdminDialog)
      await expireSession()
      await expect(recModal, 'signed-in publisher edit opens non-destructive recovery before navigation').toContainText('Your sign-in ended in this window', { timeout: 10_000 })
      expect([await page.evaluate(() => window._init_time), adminDialogs], 'no reload and no beforeunload for publisher edit').toEqual([beforeAdmin, []])
      page.off('dialog', onAdminDialog)
      await recModal.locator('.button.cancel', { hasText: 'Later' }).click()
      expect(await page.evaluate(() => (window.__items[0] as unknown as { text: string }).text), 'publisher edit survives Later').toContain('(publisher unsaved)')
    } finally {
      await page.unroute(tokenUrl).catch(() => {})
    }
  })
})

test('wake trace: slow return emits one bounded wake1 line with held write untouched, silent on fast return, and counts later-AID Listen GET 400s', async ({
  page,
}) => {
  await asPhoneApp(page)
  const suffix = String(Date.now())
  const itemId = `e2e_wake_trace_write_${suffix}`
  const replyId = `e2e_wake_trace_reply_${suffix}`
  const LABEL = `#${itemId}`
  const REPLY_LABEL = `#${replyId}`
  const INITIAL = `${LABEL}\ninitial`
  const X = `${LABEL}\nclient edit X`
  const Y = `${LABEL}\nother writer edit Y`
  const REPLY_V1 = `${REPLY_LABEL}\nreply v1`
  const REPLY_V2 = `${REPLY_LABEL}\nreply v2 arrived`
  await writeAliceItem(itemId, INITIAL)
  await writeAliceItem(replyId, REPLY_V1)

  const cut = await installSilentCut(page)
  const writeAck = await installWriteAckHold(page, itemId)
  const { decryptWithSecret } = await import('../../src/crypto.js')
  const serverText = async (id: string) => {
    const snap = await firestore().doc(`items/${id}`).get()
    expect(snap.exists, `item ${id} exists on server`).toBe(true)
    return JSON.parse(await decryptWithSecret(snap.data()!.cipher, secretFor(ALICE, PHRASE))).text as string
  }

  const WAKE1_RE =
    /^wake1 v=\d{1,13} r=(?:\d{1,5}|-) a=(?:\d{1,5}|-) s=(?:\d{1,5}|-) p=(?:\d{1,5}|-) k=[cm-] end=(?:ok|err|lim|hide|off|can) sh=[01] pl=(?:iph|ipa|ipo|mac|win|lin|oth) st=[01u] w=(?:[1-9]\d?|-|u) pr=[01-] iw=(?:-|[pe]|\d{1,5}) ch=(?:-|[LW][GPO][ilto][sn](?:2|3|400|4x|5x|ox|e|u):[1-9]\d{0,2}(?:,[LW][GPO][ilto][sn](?:2|3|400|4x|5x|ox|e|u):[1-9]\d{0,2})*(?:,\+[1-9]\d{0,2})?)$/

  const parseWake1 = (line: string) => {
    const fields: Record<string, string> = {}
    for (const part of line.slice('wake1 '.length).split(' ')) {
      const idx = part.indexOf('=')
      if (idx > 0) fields[part.slice(0, idx)] = part.slice(idx + 1)
    }
    return fields
  }

  const pageErrors: string[] = []
  const jsConsoleErrors: string[] = []
  const unexpectedResourceErrors: string[] = []
  const warnLines: string[] = []
  const emulatorHost = process.env.FIRESTORE_EMULATOR_HOST ?? '127.0.0.1:8080'
  const projectId = laneProjectId()
  let cleanupRefusals = 0

  try {
    await loadReturning(page)
    const instanceId = await instanceRecorded(page)
    await expect.poll(() => page.evaluate(l => window._item(l, true)?.text ?? '', LABEL), { timeout: 15_000 }).toBe(INITIAL)
    await expect.poll(() => page.evaluate(l => window._item(l, true)?.text ?? '', REPLY_LABEL), { timeout: 15_000 }).toBe(REPLY_V1)
    await waitForStartupSettled(page)

    const browserNow = () => page.evaluate(() => Date.now())
    // Runs in default old (Body) layout
    expect(
      await page.evaluate(() => [window._scroller_mode, document.documentElement.getAttribute('data-scroller')]),
      'runs in default Body layout'
    ).toEqual(['body', null])

    const beforeInit = await page.evaluate(() => window._init_time)
    page.on('pageerror', e => pageErrors.push(e.message))
    page.on('console', msg => {
      if (msg.type() === 'warning') warnLines.push(msg.text())
      if (msg.type() !== 'error') return
      const loc = msg.location()
      if (msg.args().length > 0) {
        jsConsoleErrors.push(msg.text())
        return
      }
      if (isEmulatorChannel400({ text: msg.text(), location: loc, argsCount: 0 }, { emulatorHost, projectId })) return
      // WebKit formats network-level 400 resource errors with slightly different status text
      if (
        msg.text().includes('status of 400') &&
        loc.url.startsWith(`http://${emulatorHost}/google.firestore.v1.Firestore/`) &&
        loc.url.includes('RID=rpc')
      ) {
        return
      }
      unexpectedResourceErrors.push(loc.url ? `${msg.text()} (${loc.url})` : msg.text())
    })

    let phase3Sid: string | null = null
    let phase3Browser400s = 0
    page.on('response', resp => {
      if (!phase3Sid || resp.status() !== 400 || resp.request().method() !== 'GET') return
      try {
        const u = new URL(resp.url())
        const sids = u.searchParams.getAll('SID')
        const rids = u.searchParams.getAll('RID')
        const aids = u.searchParams.getAll('AID')
        if (
          u.pathname === '/google.firestore.v1.Firestore/Listen/channel' &&
          sids.length === 1 &&
          sids[0] === phase3Sid &&
          rids.length === 1 &&
          rids[0] === 'rpc' &&
          aids.length === 1 &&
          /^[1-9]\d*$/.test(aids[0]) &&
          !u.searchParams.getAll('TYPE').some(t => t.toLowerCase() === 'terminate')
        ) {
          void resp.finished().then(
            () => {
              phase3Browser400s++
            },
            () => {}
          )
        }
      } catch {}
    })

    const wake1Lines = () => warnLines.filter(l => l.startsWith('wake1 '))

    // Phase 1: held Write acknowledgement + silent Listen cut + changed reply + recovery
    const p1Start = await browserNow()
    await cut.arm()
    cut.release()
    const phase1Sid = cut.stats().deadSid
    const handshakesAtCut = cut.stats().handshakes
    writeAck.hold()

    await page.evaluate(([l, t]) => void window._item(l, true)!.write(t, ''), [LABEL, X] as const)
    await expect.poll(() => serverText(itemId), { timeout: 10_000 }).toBe(X)
    expect(await saveState(page, LABEL), 'client save is still awaiting acknowledgement').toEqual({
      saving: true,
      savedText: INITIAL,
    })
    expect(writeAck.posts(), 'write sent once so far').toBe(1)

    await writeAliceItem(itemId, Y)
    await writeAliceItem(replyId, REPLY_V2)

    await page.evaluate(() => {
      ;(window as any).__e2e_online_dispatches = 0
      window.addEventListener('online', () => (window as any).__e2e_online_dispatches++)
    })
    await setVisibility(page, 'hidden')
    await setVisibility(page, 'visible', 180_000)
    await expect.poll(() => page.evaluate(() => window._wake_nudge?.outcome ?? null), { timeout: 8_000 }).toBe('held')
    const nudge1 = await page.evaluate(() => window._wake_nudge!)
    expect(wake1Lines(), 'no wake1 line before read settles, limit, or hide').toEqual([])

    cut.restoreProxied()
    await expect.poll(() => page.evaluate(l => window._item(l, true)?.text ?? '', REPLY_LABEL), { timeout: 15_000 }).toBe(
      REPLY_V2
    )
    // Confirm read settled BEFORE releasing the held Write acknowledgement so f1.iw is deterministic
    await expect.poll(() => page.evaluate(() => window._wake_nudge_measure?.late?.outcome ?? null), { timeout: 15_000 }).toBe(
      'ok'
    )
    writeAck.release()
    await expect.poll(() => saveState(page, LABEL), { timeout: 15_000 }).toEqual({ saving: false, savedText: Y })
    const p1End = await browserNow()
    expect(await serverText(itemId), 'server stays at Y (held write not replayed)').toBe(Y)
    expect(writeAck.posts(), 'write sent once only').toBe(1)
    expect(cut.stats().handshakes, 'no Listen stream restart').toBe(handshakesAtCut)
    expect(await page.evaluate(() => (window as any).__e2e_online_dispatches), 'zero synthetic online dispatches').toBe(0)

    const assertPhase1Line = (line1: string) => {
      expect(line1.length, 'line1 strictly under 200 chars').toBeLessThan(200)
      expect(sanitizeText(line1), 'line1 passes console_record sanitizeText unchanged').toBe(line1)
      expect(line1, 'line1 matches strict wake1 grammar').toMatch(WAKE1_RE)
      for (const bad of [phase1Sid ?? 'NO_SID', ALICE.uid, '127.0.0.1', 'http', itemId, replyId, 'Firestore']) {
        expect(line1, `line1 omits ${bad}`).not.toContain(bad)
      }
      const f1 = parseWake1(line1)
      expect(f1.end).toBe('ok')
      expect(f1.sh).toBe('0')
      expect(f1.pl).toBe('iph')
      expect(f1.st).toBe('1')
      expect(f1.pr).toBe('0')
      expect(f1.iw, 'instances write cannot show fulfilled while Write ACK is held').toMatch(/^(?:p|-)$/)
      expect(Number(f1.a), 'read answer past 3s mark').toBeGreaterThanOrEqual(2_500)
      expect(f1.k, 'first non-cache receipt carried doc changes').toBe('c')
      expect(Number(f1.s), 'receipt time recorded').toBeGreaterThanOrEqual(2_500)
      expect(Number(f1.p), 'ordered apply >= receipt').toBeGreaterThanOrEqual(Number(f1.s))
      expect(f1.ch, 'Listen channel activity recorded').toMatch(/L[GPO][ilto][sn]/)
    }
    if (p1End < WAKE_TRACE_END_MS) {
      await expect.poll(() => wake1Lines().length, { timeout: 5_000 }).toBe(1)
      assertPhase1Line(wake1Lines()[0])
    } else if (p1Start >= WAKE_TRACE_END_MS) {
      await page.evaluate(() => new Promise(r => setTimeout(r, 200)))
      expect(wake1Lines(), 'zero wake1 lines at or after end date').toEqual([])
    } else {
      await page.evaluate(() => new Promise(r => setTimeout(r, 200)))
      expect(wake1Lines().length, 'straddling Phase 1 emits at most 1 wake1 line').toBeLessThanOrEqual(1)
      if (wake1Lines().length === 1) assertPhase1Line(wake1Lines()[0])
    }

    // warnDiagnostic bypasses item consoleLog / get_log and adds no field to instance.wakes
    const itemLog = await page.evaluate(
      l => (window._item(l, true) as any).get_log({ since: 0, level: 'warn', source: 'any' }) as string[],
      REPLY_LABEL
    )
    expect(itemLog.filter(l => l.includes('wake1 ')), 'wake1 stays out of item get_log').toEqual([])
    await expect.poll(async () => (await instanceRecord(instanceId)).wakes?.length ?? 0, { timeout: 10_000 }).toBeGreaterThanOrEqual(1)
    const wakeKeys = Object.keys((await instanceRecord(instanceId)).wakes[0]).sort()
    for (const k of wakeKeys) {
      expect(['dry', 'hidden_ms', 'hide', 'late', 'ms', 'outcome', 'reason', 'time', 'trigger', 'woke']).toContain(k)
    }

    // Phase 2: fast healthy return (<3s) emits zero additional wake1 lines
    const countAfterP1 = wake1Lines().length
    await setVisibility(page, 'hidden')
    await setVisibility(page, 'visible', 180_000)
    await expect
      .poll(
        () => page.evaluate(prev => (window._wake_nudge && window._wake_nudge.time > prev ? window._wake_nudge.outcome : null), nudge1.time),
        { timeout: 10_000 }
      )
      .toBe('ok')
    const nudge2 = await page.evaluate(() => window._wake_nudge!)
    await page.evaluate(() => new Promise(r => setTimeout(r, 150)))
    expect(wake1Lines().length, 'fast return emits no wake1 line').toBe(countAfterP1)

    // Phase 3: later-AID Listen backchannel GET HTTP 400 on pre-hide SID crosses 3s and closes on hide
    const beforeP3 = wake1Lines().length
    await expect.poll(() => cut.stats().hasActiveGet, { timeout: 10_000 }).toBe(true)
    cut.holdForRefusal()
    phase3Sid = cut.stats().deadSid
    expect(phase3Sid, 'captured pre-hide Listen SID in test harness').toBeTruthy()
    const p3Start = await browserNow()
    await setVisibility(page, 'hidden')
    await setVisibility(page, 'visible', 180_000)
    cut.refuseHeldGets(400)
    await expect
      .poll(
        () => page.evaluate(prev => (window._wake_nudge && window._wake_nudge.time > prev ? window._wake_nudge.outcome : null), nudge2.time),
        { timeout: 10_000 }
      )
      .toBe('held')
    const nudge3 = await page.evaluate(() => window._wake_nudge!)
    // Healthy Write stream acknowledges the post-slow instances write while Listen GETs return 400
    await expect
      .poll(async () => ((await instanceRecord(instanceId)).wakes ?? []).some((w: { time?: number }) => w.time === nudge3.time), {
        timeout: 10_000,
      })
      .toBe(true)
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('timed out waiting for Phase 3 instance write ack')), 10_000)
      drainWrites(page).then(
        () => {
          clearTimeout(timer)
          resolve()
        },
        err => {
          clearTimeout(timer)
          reject(err)
        }
      )
    })
    await expect.poll(() => phase3Browser400s, { timeout: 10_000 }).toBeGreaterThanOrEqual(2)
    await page.evaluate(() => Promise.resolve())
    await setVisibility(page, 'hidden')
    const p3End = await browserNow()

    const assertPhase3Line = (line2: string) => {
      expect(line2.length, 'line2 strictly under 200 chars').toBeLessThan(200)
      expect(sanitizeText(line2), 'line2 passes console_record sanitizeText unchanged').toBe(line2)
      expect(line2, 'line2 matches strict wake1 grammar').toMatch(WAKE1_RE)
      for (const bad of [phase3Sid!, ALICE.uid, '127.0.0.1', 'http', itemId, replyId, 'Firestore']) {
        expect(line2, `line2 omits ${bad}`).not.toContain(bad)
      }
      const f2 = parseWake1(line2)
      expect(f2.end).toBe('hide')
      expect(f2.a).toBe('-')
      expect(f2.sh).toBe('0')
      expect(f2.pl).toBe('iph')
      expect(f2.st).toBe('1')
      expect(f2.iw, 'records Write acknowledgement ms during Listen 400 stall').toMatch(/^\d{4,5}$/)
      expect(Number(f2.iw), 'iw elapsed ms is after the 3s slow mark').toBeGreaterThanOrEqual(2_500)
      expect(f2.ch, 'counts refused later-AID same-session Listen GET 400s').toMatch(/LGls400:[2-9]/)
    }
    if (p3End < WAKE_TRACE_END_MS) {
      await expect.poll(() => wake1Lines().length, { timeout: 5_000 }).toBe(beforeP3 + 1)
      assertPhase3Line(wake1Lines()[beforeP3])
    } else if (p3Start >= WAKE_TRACE_END_MS) {
      await page.evaluate(() => new Promise(r => setTimeout(r, 200)))
      expect(wake1Lines().length, 'zero additional wake1 lines at or after end date').toBe(beforeP3)
    } else {
      await page.evaluate(() => new Promise(r => setTimeout(r, 200)))
      expect(wake1Lines().length, 'straddling Phase 3 emits at most 1 wake1 line').toBeGreaterThanOrEqual(beforeP3)
      expect(wake1Lines().length, 'straddling Phase 3 emits at most 1 wake1 line').toBeLessThanOrEqual(beforeP3 + 1)
      if (wake1Lines().length === beforeP3 + 1) assertPhase3Line(wake1Lines()[beforeP3])
    }

    expect(await page.evaluate(() => window._init_time), 'page never reloaded').toBe(beforeInit)
    expect(pageErrors, 'no pageerror').toEqual([])
    expect(jsConsoleErrors, 'no JS console error').toEqual([])
    expect(unexpectedResourceErrors, 'no unexpected resource error').toEqual([])
  } finally {
    await writeAck.stop()
    await cut.stop()
    for (const id of [itemId, replyId]) {
      try {
        await firestore().collection('items').doc(id).delete()
      } catch {
        cleanupRefusals++
      }
    }
  }
  expect(cleanupRefusals, 'server-side fixture cleanup had zero refusals').toBe(0)
})

// pictures of the sync sign states, written only where SYNC_SIGN_SHOTS names a directory for them
const SYNC_SIGN_SHOTS = process.env.SYNC_SIGN_SHOTS
const syncSignShot = async (page: Page, name: string) => {
  if (!SYNC_SIGN_SHOTS) return
  mkdirSync(SYNC_SIGN_SHOTS, { recursive: true })
  await page.screenshot({ path: resolve(SYNC_SIGN_SHOTS, `${name}.png`) })
}
const SYNC_SIGN_PHONE_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.5 Mobile/15E148 Safari/604.1'

function isWebKitReloadAbort(browserName: string, settling: () => boolean, err: Error) {
  const host = process.env.FIRESTORE_EMULATOR_HOST ?? '127.0.0.1:8080'
  return (
    browserName === 'webkit' &&
    settling() &&
    (err.message.startsWith(`/${host}/google.firestore.v1.Firestore/`) ||
      err.message.startsWith(`Fetch API cannot load http://${host}/google.firestore.v1.Firestore/`)) &&
    /\/(Listen|Write)\/channel\?.* due to access control checks\.$/.test(err.message)
  )
}

test('sync sign: passive look, fixed placement, top-bar blocking, focus/typing/scroll, and controls across Body and Page layouts at desktop, narrow touch, and top inset', async ({
  browser,
  browserName,
}) => {
  test.setTimeout(240_000)
  const secret = secretFor(ADMIN, 'sync-sign-look-secret')
  const { encryptWithSecret } = await import('../../src/crypto.js')
  const prefix = `e2e_sync_look_${Date.now()}`
  const createdIds: string[] = []
  let refusedDeletes = 0
  const baseTime = Date.now()

  for (let i = 0; i < 18; i++) {
    const id = `${prefix}_${i}`
    const time = baseTime - i * 60_000
    const body = `#${id}\nNote ${i + 1} for sync sign layout and scroll verification across Body and Page scrollers.\n\nParagraph two adds vertical body height so both desktop columns scroll well past the header.\n\nParagraph three ensures scrolled screenshots show live notes filling the viewport behind the fixed top overlay.`
    const cipher = await encryptWithSecret(JSON.stringify({ time, attr: null, text: body }), secret)
    await firestore().collection('items').doc(id).set({ user: ADMIN.uid, time, text: null, attr: null, cipher })
    createdIds.push(id)
  }

  try {
    const combos: readonly { layout: 'body' | 'page'; kind: 'desktop' | 'narrow'; insetTop: number; hideTopEdge: boolean }[] = [
      { layout: 'body', kind: 'desktop', insetTop: 0, hideTopEdge: false },
      { layout: 'body', kind: 'narrow', insetTop: 0, hideTopEdge: false },
      { layout: 'page', kind: 'desktop', insetTop: 0, hideTopEdge: false },
      { layout: 'page', kind: 'narrow', insetTop: 0, hideTopEdge: true },
      ...(browserName === 'chromium'
        ? [{ layout: 'page' as const, kind: 'narrow' as const, insetTop: 59, hideTopEdge: false }]
        : []),
    ]

    for (const { layout, kind, insetTop, hideTopEdge } of combos) {
      const shotTag = insetTop > 0 ? `${layout}_${kind}_inset${insetTop}` : `${layout}_${kind}`
      const viewport = kind === 'desktop' ? { width: 1280, height: 720 } : { width: 390, height: 844 }
      const context = await browser.newContext(
        kind === 'desktop'
          ? { viewport, deviceScaleFactor: 2 }
          : { viewport, deviceScaleFactor: 2, isMobile: true, hasTouch: true, userAgent: SYNC_SIGN_PHONE_UA }
      )
      if (insetTop > 0) await context.grantPermissions(['local-network-access'])
      const page = await context.newPage()
      const cdp = insetTop > 0 || (browserName === 'chromium' && kind === 'narrow') ? await context.newCDPSession(page) : null
      let settling = false
      const pageErrors: string[] = []
      page.on('dialog', d => void (d.type() === 'beforeunload' ? d.accept() : d.dismiss()))
      page.on('pageerror', e => void (!isWebKitReloadAbort(browserName, () => settling, e) && pageErrors.push(e.message)))

      const listenRoute = (route: Route) => route.abort('internetdisconnected')
      let listenBlocked = false
      const setListenBlocked = async (block: boolean) => {
        if (block === listenBlocked) return
        listenBlocked = block
        if (block) await page.route(/Firestore\/Listen\/channel/, listenRoute)
        else await page.unroute(/Firestore\/Listen\/channel/, listenRoute)
      }

      try {
        await installDeferredFirstInstanceRead(page)
        await page.addInitScript(
          ([sec, uid, prefKey, wantPage, wantHideEdge]) => {
            localStorage.setItem('mindpage_secret', sec)
            localStorage.setItem('mindpage_kdf', 'off')
            localStorage.setItem('mindpage_user', JSON.stringify({ uid }))
            if (wantPage) {
              localStorage.setItem(
                prefKey,
                JSON.stringify({ v: 1, hideTopEdge: wantHideEdge, hideModalBackdrop: false, attempt: null })
              )
            } else {
              localStorage.removeItem(prefKey)
            }
          },
          [secret, ADMIN.uid, SCROLLER_PREF_KEY, layout === 'page', hideTopEdge] as const
        )

        settling = true
        await loadUser(page, ADMIN)
        await waitForApp(page)
        // the saved Page preference yields to a pending sign-in marker (`scroller body stamp`), and
        // the load that signs in carries that marker whenever the helper sets it after the app's
        // first auth answer: Page is entered by one ordinary load after sign-in, as in the older rows
        if (layout === 'page') {
          if (insetTop > 0) {
            const isRoot = (url: URL) => url.pathname === '/'
            const markDoc = async (route: Route) => {
              if (route.request().resourceType() === 'document') {
                const res = await route.fetch()
                await route.fulfill({
                  response: res,
                  body: (await res.text()).replace(/<html(?=[\s>])/, '<html data-mindpage-edges'),
                })
                return
              }
              await route.fallback()
            }
            await page.route(isRoot, markDoc)
            try {
              await page.reload()
            } finally {
              await page.unroute(isRoot, markDoc)
            }
            await waitForApp(page)
          } else {
            await page.reload()
            await waitForApp(page)
          }
        }
        if (cdp && insetTop > 0) {
          await cdp.send('Emulation.setSafeAreaInsetsOverride', {
            insets: { top: insetTop, left: 0, right: 0, bottom: 0 },
          })
          await expect
            .poll(
              () =>
                page.evaluate(() => {
                  const probe = document.createElement('div')
                  probe.style.cssText =
                    'position:fixed;visibility:hidden;pointer-events:none;padding-top:env(safe-area-inset-top,0px)'
                  document.body.appendChild(probe)
                  const top = Math.round(parseFloat(getComputedStyle(probe).paddingTop))
                  probe.remove()
                  return top
                }),
              { message: `${shotTag}: CSS env(safe-area-inset-top) live`, timeout: 10_000 }
            )
            .toBe(insetTop)
        }
        settling = false

        await expect
          .poll(() => page.evaluate(() => window._server_confirmed && window._server_current), { timeout: 20_000 })
          .toBe(true)
        await expect(page.locator('.sync-sign'), `${shotTag}: clean load stays silent`).toHaveCount(0)

        const waitQuerySettled = async (q: string) => {
          await expect
            .poll(
              () =>
                page.evaluate(
                  expected =>
                    (window as any)._mindboxApplied === expected &&
                    !(window as any)._editor_change_pending &&
                    !(window as any).__layoutPending,
                  q
                ),
              { message: `${shotTag}: query ${JSON.stringify(q)} settled`, timeout: 10_000 }
            )
            .toBe(true)
        }

        const ensureNotesExpandedAndScrollable = async () => {
          if ((await page.locator('.toggle.show').count()) > 0) {
            await page.locator('.toggle.show').first().click()
          }
          await expect
            .poll(
              () =>
                page.evaluate(isPage => {
                  const scroller = isPage ? document.documentElement : document.body
                  const header = document.querySelector<HTMLElement>('.header')
                  const headerDocTop = header ? Math.round(header.getBoundingClientRect().top + scroller.scrollTop) : 0
                  const headerHeight = header ? Math.round(header.getBoundingClientRect().height) : 90
                  const maxScrollTop = scroller.scrollHeight - scroller.clientHeight
                  return (
                    !(window as any).__layoutPending &&
                    !document.querySelector('.toggle.show') &&
                    maxScrollTop > headerDocTop + headerHeight + 100
                  )
                }, layout === 'page'),
              { message: `${shotTag}: notes expanded with offscreen scroll room`, timeout: 10_000 }
            )
            .toBe(true)
        }

        await ensureNotesExpandedAndScrollable()

        const mode = await page.evaluate(() => ({
          scrollerMode: window._scroller_mode,
          attr: document.documentElement.getAttribute('data-scroller'),
          hideEdge: document.documentElement.getAttribute('data-scroller-hide-edge'),
          topEdgeDisplay: (() => {
            const el = document.querySelector<HTMLElement>('.top-edge')
            return el ? getComputedStyle(el).display : null
          })(),
          isBody: (window as any)._scroller?.() === document.body,
          isRoot: (window as any)._scroller?.() === document.documentElement,
        }))
        expect(mode.scrollerMode, `${shotTag}: window._scroller_mode matches layout`).toBe(layout)
        if (layout === 'body') {
          expect({ attr: mode.attr, isBody: mode.isBody, isRoot: mode.isRoot }, 'Body layout active').toEqual({
            attr: null,
            isBody: true,
            isRoot: false,
          })
        } else {
          expect({ attr: mode.attr, isBody: mode.isBody, isRoot: mode.isRoot }, 'Page layout active').toEqual({
            attr: 'page',
            isBody: false,
            isRoot: true,
          })
          if (hideTopEdge) {
            expect(mode.hideEdge, `${shotTag}: data-scroller-hide-edge active`).toBe('1')
            expect(mode.topEdgeDisplay, `${shotTag}: .top-edge hidden`).toBe('none')
          }
        }

        const readUnmarkedVeil = () =>
          page.evaluate(() => {
            const root = document.documentElement
            const hadEdges = root.hasAttribute('data-mindpage-edges')
            if (hadEdges) root.removeAttribute('data-mindpage-edges')
            const veil = document.querySelector<HTMLElement>('.top-veil')
            const out = veil
              ? (() => {
                  const cs = getComputedStyle(veil)
                  return {
                    height: Math.round(veil.getBoundingClientRect().height),
                    backgroundColor: cs.backgroundColor,
                    backdropFilter: cs.backdropFilter,
                  }
                })()
              : null
            if (hadEdges) root.setAttribute('data-mindpage-edges', '')
            return out
          })

        if (insetTop > 0) {
          const veilSilent = await readUnmarkedVeil()
          expect(veilSilent, `${shotTag}: unmarked .top-veil frosted when sign is silent`).not.toBeNull()
          expect(veilSilent!.height, `${shotTag}: .top-veil matches top inset`).toBe(insetTop)
          expect(veilSilent!.backdropFilter, `${shotTag}: .top-veil blurs when sign is silent`).toContain('blur(')
          expect(veilSilent!.backgroundColor, `${shotTag}: .top-veil tinted when sign is silent`).not.toBe(
            'rgba(0, 0, 0, 0)'
          )
        }

        const scrollToPos = async (scrolled: boolean) => {
          await page.evaluate(
            ([wantScrolled, isPage]) => {
              const scroller = isPage ? document.documentElement : document.body
              const header = document.querySelector<HTMLElement>('.header')
              const headerDocTop = header ? Math.round(header.getBoundingClientRect().top + scroller.scrollTop) : 0
              const headerHeight = header ? Math.round(header.getBoundingClientRect().height) : 90
              scroller.scrollTop = wantScrolled ? headerDocTop + headerHeight + 480 : headerDocTop
            },
            [scrolled, layout === 'page'] as const
          )
          await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))))
          const metrics = await page.evaluate(isPage => {
            const scroller = isPage ? document.documentElement : document.body
            const header = document.querySelector<HTMLElement>('.header')?.getBoundingClientRect()
            return { scrollTop: scroller.scrollTop, headerTop: header?.top ?? 0, headerBottom: header?.bottom ?? 0 }
          }, layout === 'page')
          if (scrolled) {
            expect(metrics.scrollTop, `${shotTag}: scroller moved down`).toBeGreaterThan(100)
            expect(metrics.headerBottom, `${shotTag}: header scrolled out of viewport`).toBeLessThan(0)
          } else {
            expect(metrics.headerTop, `${shotTag}: header at top of viewport`).toBeGreaterThanOrEqual(-2)
            expect(metrics.headerTop, `${shotTag}: header near top of viewport`).toBeLessThan(80)
            expect(metrics.headerBottom, `${shotTag}: header visible at top`).toBeGreaterThan(0)
          }
        }

        const assertSignGeometry = async (
          expectedClass: 'checking' | 'warn' | 'rejected' | 'failed' | 'stopped' | 'checked',
          expectedLabel: string | RegExp,
          expectedElapsed: RegExp | null,
          scrolled: boolean
        ) => {
          const others = (['checking', 'warn', 'rejected', 'failed', 'stopped', 'checked'] as const).filter(c => c !== expectedClass)
          const sign = page.locator(`.sync-sign.${expectedClass}${others.map(c => `:not(.${c})`).join('')}`)
          await expect(sign, `${shotTag}/${scrolled ? 'scrolled' : 'top'}: .${expectedClass} visible`).toBeVisible({
            timeout: 6_000,
          })
          await expect(sign.locator('.sync-sign-label')).toHaveText(expectedLabel)
          if (expectedElapsed) {
            await expect(sign.locator('.sync-sign-elapsed')).toHaveText(expectedElapsed)
            await expect(sign.locator('.sync-sign-elapsed')).toHaveAttribute('aria-hidden', 'true')
          } else {
            await expect(sign.locator('.sync-sign-elapsed')).toHaveCount(0)
          }
          await expect(sign).toBeInViewport()
          const info = await page.evaluate(inset => {
            const el = document.querySelector<HTMLElement>('.sync-sign')!
            const stack = el.parentElement as HTMLElement | null
            const span = el.firstElementChild as HTMLElement | null
            const btn = el.querySelector<HTMLButtonElement>('button.sync-sign-dismiss')
            const r = el.getBoundingClientRect()
            const stackRect = stack?.getBoundingClientRect() ?? null
            const sr = span?.getBoundingClientRect() ?? null
            const br = btn?.getBoundingClientRect() ?? null
            const cs = getComputedStyle(el)
            const scs = stack ? getComputedStyle(stack) : null
            const bcs = btn ? getComputedStyle(btn) : null
            const bandCenterY = inset + (r.bottom - inset) / 2
            const hitBand = document.elementFromPoint(r.left + r.width / 2, bandCenterY)
            const hitInset = inset > 0 ? document.elementFromPoint(r.left + r.width / 2, inset / 2) : hitBand
            return {
              left: r.left,
              right: r.right,
              top: r.top,
              bottom: r.bottom,
              width: r.width,
              height: r.height,
              vw: window.innerWidth,
              vh: window.innerHeight,
              position: cs.position,
              stackIsParent: stack?.classList.contains('top-status-stack') === true,
              stackPosition: scs?.position ?? null,
              stackPointerEvents: scs?.pointerEvents ?? null,
              stackTop: stackRect?.top ?? -1,
              stackLeft: stackRect?.left ?? -1,
              stackWidth: stackRect?.width ?? -1,
              stackHeight: stackRect?.height ?? -1,
              pointerEvents: cs.pointerEvents,
              touchAction: cs.touchAction,
              backgroundColor: cs.backgroundColor,
              tabIndex: el.tabIndex,
              btnType: btn?.getAttribute('type') ?? null,
              btnName: btn?.getAttribute('aria-label') ?? null,
              btnTabIndex: btn?.tabIndex ?? -1,
              btnTouchAction: bcs?.touchAction ?? null,
              btnHeight: br?.height ?? -1,
              btnMatchesBar:
                !!br &&
                Math.abs(br.left - r.left) <= 1 &&
                Math.abs(br.top - r.top) <= 1 &&
                Math.abs(br.width - r.width) <= 1 &&
                Math.abs(br.height - r.height) <= 1,
              hitIsButton: hitBand === btn,
              hitInsetIsButton: hitInset === btn,
              span: sr
                ? { left: sr.left, right: sr.right, top: sr.top, bottom: sr.bottom, width: sr.width, height: sr.height }
                : null,
            }
          }, insetTop)
          expect(info.stackIsParent, `${shotTag}: actual parent is .top-status-stack`).toBe(true)
          expect(info.stackPosition, `${shotTag}: actual parent .top-status-stack is fixed`).toBe('fixed')
          expect(info.stackPointerEvents, `${shotTag}: stack passes pointer events outside rows`).toBe('none')
          expect(Math.abs(info.stackTop), `${shotTag}: stack flush with top viewport edge`).toBeLessThanOrEqual(0.5)
          expect(Math.abs(info.stackLeft), `${shotTag}: stack flush with left viewport edge`).toBeLessThanOrEqual(0.5)
          expect(Math.abs(info.stackWidth - info.vw), `${shotTag}: stack full viewport width`).toBeLessThanOrEqual(1)
          expect(Math.abs(info.stackHeight - info.height), `${shotTag}: stack height matches single row`).toBeLessThanOrEqual(1)
          expect(info.position, `${shotTag}: sync row is relative inside fixed stack`).toBe('relative')
          expect(info.pointerEvents, `${shotTag}: blocks pointer events`).toBe('auto')
          expect(info.touchAction, `${shotTag}: blocks touch scrolling on bar`).toBe('none')
          expect(info.tabIndex, `${shotTag}: status container itself not focusable`).toBe(-1)
          expect(info.btnType, `${shotTag}: full-size type=button dismiss control`).toBe('button')
          expect(info.btnName, `${shotTag}: accessible dismiss name`).toBe('Dismiss sync message')
          expect(info.btnTabIndex, `${shotTag}: dismiss button keyboard focusable`).toBe(0)
          expect(info.btnTouchAction, `${shotTag}: dismiss button preserves touch-action: none`).toBe('none')
          expect(info.btnMatchesBar, `${shotTag}: dismiss button fills entire sync row`).toBe(true)
          expect(Math.abs(info.btnHeight - info.height), `${shotTag}: dismiss button confined to sync row height`).toBeLessThanOrEqual(1)
          expect(info.hitIsButton, `${shotTag}: elementFromPoint at band hits dismiss button`).toBe(true)
          expect(info.hitInsetIsButton, `${shotTag}: elementFromPoint at inset hits dismiss button`).toBe(true)
          expect(Math.abs(info.top), `${shotTag}: row fixed along top edge`).toBeLessThanOrEqual(0.5)
          expect(Math.abs(info.left), `${shotTag}: flush with left viewport edge`).toBeLessThanOrEqual(0.5)
          expect(Math.abs(info.right - info.vw), `${shotTag}: flush with right viewport edge`).toBeLessThanOrEqual(0.5)
          expect(Math.abs(info.width - info.vw), `${shotTag}: full viewport width`).toBeLessThanOrEqual(1)
          expect(Math.abs(info.height - (insetTop + 28)), `${shotTag}: row height is inset + 28 px band`).toBeLessThanOrEqual(2)
          expect(info.bottom, `${shotTag}: fits bottom viewport edge`).toBeLessThanOrEqual(info.vh + 0.5)
          expect(info.span, `${shotTag}: child span present`).not.toBeNull()
          const s = info.span!
          expect(s.height, `${shotTag}: single-line text height`).toBeGreaterThan(8)
          expect(s.height, `${shotTag}: single-line text height cap`).toBeLessThanOrEqual(24)
          expect(s.left, `${shotTag}: words inside left viewport`).toBeGreaterThanOrEqual(0)
          expect(s.right, `${shotTag}: words inside right viewport`).toBeLessThanOrEqual(info.vw + 0.5)
          expect(s.top, `${shotTag}: words below top inset`).toBeGreaterThanOrEqual(insetTop - 0.5)
          expect(s.bottom, `${shotTag}: words inside bar bottom`).toBeLessThanOrEqual(info.bottom + 0.5)
          expect(Math.abs((s.left + s.right) / 2 - info.vw / 2), `${shotTag}: words horizontally centred`).toBeLessThanOrEqual(2)
          const bandCenter = insetTop + (info.bottom - insetTop) / 2
          expect(Math.abs((s.top + s.bottom) / 2 - bandCenter), `${shotTag}: words vertically centred in band`).toBeLessThanOrEqual(2)
          return info
        }

        const assertVeilYielded = async (label: string) => {
          if (insetTop <= 0) return
          const veil = await readUnmarkedVeil()
          expect(veil, `${shotTag} (${label}): .top-veil still mounted while sign shows`).not.toBeNull()
          expect(veil!.height, `${shotTag} (${label}): .top-veil height untouched while yielding`).toBe(insetTop)
          expect(veil!.backdropFilter, `${shotTag} (${label}): .top-veil yields blur while sign shows`).toBe('none')
          expect(veil!.backgroundColor, `${shotTag} (${label}): .top-veil yields tint while sign shows`).toBe('rgba(0, 0, 0, 0)')
        }

        const assertVeilRestored = async (label: string) => {
          if (insetTop <= 0) return
          const veil = await readUnmarkedVeil()
          expect(veil, `${shotTag} (${label}): .top-veil mounted after sign leaves`).not.toBeNull()
          expect(veil!.height, `${shotTag} (${label}): .top-veil height intact after sign leaves`).toBe(insetTop)
          expect(veil!.backdropFilter, `${shotTag} (${label}): .top-veil regains blur after sign leaves`).toContain('blur(')
          expect(veil!.backgroundColor, `${shotTag} (${label}): .top-veil regains tint after sign leaves`).not.toBe('rgba(0, 0, 0, 0)')
        }

        const takeShots = async (
          pos: 'top' | 'scrolled',
          state: 'neutral' | 'yellow' | 'orange' | 'checked' | 'stopped'
        ) => {
          await syncSignShot(page, `sync_sign_${browserName}_${shotTag}_${pos}_${state}`)
        }

        const setOfflineState = async (offline: boolean) => {
          await context.setOffline(offline)
          // Playwright WebKit blocks network on setOffline() without always flipping navigator.onLine
          // or firing window offline/online events; dispatch only when the browser did not flip itself.
          const needSynthetic = await page.evaluate(wantOff => navigator.onLine === wantOff, offline)
          if (needSynthetic) {
            await page.evaluate(wantOff => {
              Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => !wantOff })
              window.dispatchEvent(new Event(wantOff ? 'offline' : 'online'))
            }, offline)
          }
        }

        const pressAt = async (x: number, y: number) => {
          if (kind === 'narrow') await page.touchscreen.tap(x, y)
          else await page.mouse.click(x, y)
        }

        const readEditorState = () =>
          page.evaluate(isPage => {
            const scroller = isPage ? document.documentElement : document.body
            const ta = document.getElementById('textarea-mindbox') as HTMLTextAreaElement
            const ed = ta.closest('.editor') as HTMLElement
            return {
              activeId: document.activeElement?.id ?? document.activeElement?.tagName ?? '',
              value: ta.value,
              selStart: ta.selectionStart,
              selEnd: ta.selectionEnd,
              editorFocused: ed.classList.contains('focused'),
              taVisibility: getComputedStyle(ta).visibility,
              scrollTop: scroller.scrollTop,
            }
          }, layout === 'page')

        // 1. Offline · edits may be unsent (top + scrolled), wheel checks BEFORE dismissal, then press 1 dismisses Offline
        await setListenBlocked(true)
        await setOfflineState(true)
        await scrollToPos(false)
        const topOff = await assertSignGeometry('warn', 'Offline · edits may be unsent', null, false)
        await assertVeilYielded('offline')
        await scrollToPos(true)
        const scrOff = await assertSignGeometry('warn', 'Offline · edits may be unsent', null, true)
        expect(Math.abs(scrOff.top - topOff.top), `${shotTag}: fixed vertical spot across scroll`).toBeLessThanOrEqual(1.5)
        expect(Math.abs(scrOff.height - topOff.height), `${shotTag}: fixed height across scroll`).toBeLessThanOrEqual(1.5)

        // Arm editor state & scroll down, verify wheel behavior while bar is up, then tap bar to dismiss
        await scrollToPos(false)
        await page.evaluate(() => (document.getElementById('textarea-mindbox') as HTMLTextAreaElement)?.focus({ preventScroll: true }))
        await expect(mindbox(page), `${shotTag}: MindBox focused before bar press`).toBeFocused()
        await mindbox(page).fill('')
        await page.keyboard.type('sync sign')
        await waitQuerySettled('sync sign')
        await page.evaluate(() => {
          const ta = document.getElementById('textarea-mindbox') as HTMLTextAreaElement
          ta.setSelectionRange(0, 4)
        })
        await scrollToPos(true)
        const beforeScr = await readEditorState()
        expect(beforeScr.activeId, `${shotTag}: MindBox still focused after scroll`).toBe('textarea-mindbox')
        expect([beforeScr.selStart, beforeScr.selEnd], `${shotTag}: selection armed`).toEqual([0, 4])
        expect(beforeScr.editorFocused, `${shotTag}: editor focused class`).toBe(true)
        expect(beforeScr.taVisibility, `${shotTag}: textarea visible`).toBe('visible')
        expect(beforeScr.scrollTop, `${shotTag}: scrolled before bar press`).toBeGreaterThan(100)

        const cx = scrOff.left + scrOff.width / 2
        const cy = insetTop + (scrOff.bottom - insetTop) / 2
        if (kind === 'desktop') {
          await page.mouse.move(cx, cy)
          await page.mouse.wheel(0, 160)
          if (layout === 'page') {
            await expect
              .poll(() => page.evaluate(() => document.documentElement.scrollTop), {
                message: `${shotTag}: mouse wheel over bar scrolls Page scroller`,
                timeout: 5_000,
              })
              .toBeGreaterThan(beforeScr.scrollTop + 20)
          } else {
            await page.waitForTimeout(250)
            const bodyAfterBarWheel = await page.evaluate(() => document.body.scrollTop)
            expect(
              Math.abs(bodyAfterBarWheel - beforeScr.scrollTop),
              `${shotTag}: mouse wheel over bar does not chain into Body scroller`
            ).toBeLessThanOrEqual(1)
            await page.mouse.move(cx, Math.ceil(scrOff.bottom) + 40)
            await page.mouse.wheel(0, 160)
            await expect
              .poll(() => page.evaluate(() => document.body.scrollTop), {
                message: `${shotTag}: mouse wheel below bar scrolls Body scroller`,
                timeout: 5_000,
              })
              .toBeGreaterThan(beforeScr.scrollTop + 20)
          }
          await scrollToPos(true)
        }

        const beforePressScr = await readEditorState()
        const dismissEvType = kind === 'narrow' ? 'touchend' : 'click'
        await page.evaluate(evType => {
          ;(window as any).__e2e_sign_clicks = []
          window.addEventListener(
            evType,
            e => {
              const t = e.target as Element | null
              ;(window as any).__e2e_sign_clicks.push(t?.matches?.('.sync-sign button.sync-sign-dismiss') === true)
            },
            { capture: true, once: true }
          )
        }, dismissEvType)
        await pressAt(cx, cy)
        await expect(page.locator('.sync-sign'), `${shotTag}: tap dismisses Offline`).toHaveCount(0, { timeout: 5_000 })
        await assertVeilRestored('after offline dismiss')
        const afterScr = await readEditorState()
        const scrHitSign = await page.evaluate(() => (window as any).__e2e_sign_clicks as boolean[])
        expect(scrHitSign[0], `${shotTag}: ${dismissEvType} landed on .sync-sign dismiss button`).toBe(true)
        expect(afterScr.activeId, `${shotTag}: dismiss press keeps editor focused`).toBe('textarea-mindbox')
        expect(afterScr.value, `${shotTag}: dismiss press keeps editor value`).toBe('sync sign')
        expect([afterScr.selStart, afterScr.selEnd], `${shotTag}: dismiss press keeps selection`).toEqual([0, 4])
        expect(afterScr.editorFocused, `${shotTag}: dismiss press keeps editor focused state`).toBe(true)
        expect(afterScr.taVisibility, `${shotTag}: dismiss press keeps textarea visible`).toBe('visible')
        expect(Math.abs(afterScr.scrollTop - beforePressScr.scrollTop), `${shotTag}: dismiss press keeps scroll position`).toBeLessThanOrEqual(1)

        // 2. Neutral Waiting for sync… (coming online resets dismissal) with counting elapsed time
        await scrollToPos(false)
        await setOfflineState(false)
        await expect(
          page.locator('.sync-sign.checking:not(.warn):not(.rejected):not(.failed) .sync-sign-elapsed'),
          `${shotTag}: neutral Waiting counts seconds`
        ).toHaveText(/^ [12]s$/, { timeout: 2_500 })
        await assertSignGeometry('checking', 'Waiting for sync…', /^ [12]s$/, false)
        if (kind === 'narrow' && insetTop === 0) await takeShots('top', 'neutral')

        // 3. Yellow Waiting for sync… (escalates to .warn at 3 s with counting elapsed) -> press 2 over .header .user blocks sign-out & dismisses
        await expect(
          page.locator('.sync-sign.warn:not(.checking):not(.rejected):not(.failed) .sync-sign-label'),
          `${shotTag}: escalates to yellow .warn at 3 s`
        ).toHaveText('Waiting for sync…', { timeout: 6_000 })
        const yellowInfo = await assertSignGeometry('warn', 'Waiting for sync…', /^ \d+s$/, false)
        const yRgb = yellowInfo.backgroundColor.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/)
        expect(yRgb, `${shotTag}: yellow bar has rgb`).not.toBeNull()
        expect(Number(yRgb![1]), `${shotTag}: yellow R high`).toBeGreaterThan(200)
        expect(Number(yRgb![2]), `${shotTag}: yellow G high`).toBeGreaterThan(180)
        expect(Number(yRgb![3]), `${shotTag}: yellow B low`).toBeLessThan(90)
        if (kind === 'narrow' && insetTop === 0) await takeShots('top', 'yellow')

        await page.evaluate(() => {
          const ta = document.getElementById('textarea-mindbox') as HTMLTextAreaElement
          ta.focus({ preventScroll: true })
          ta.setSelectionRange(0, 4)
        })
        const beforeTop = await readEditorState()
        const coverPts = await page.evaluate(inset => {
          const bar = document.querySelector<HTMLElement>('.sync-sign')!.getBoundingClientRect()
          const user = document.querySelector<HTMLElement>('.header .user')!.getBoundingClientRect()
          const ed = document.querySelector<HTMLElement>('.header .editor')!.getBoundingClientRect()
          const ux = user.left + user.width / 2
          const uy = Math.max(bar.top + 4, Math.min(bar.bottom - 4, inset + 14))
          const hitUser = document.elementFromPoint(ux, uy)
          const signEl = document.querySelector<HTMLElement>('.sync-sign')!
          const belowX = ed.left + ed.width / 2
          const belowY = Math.ceil(bar.bottom) + 8
          const hitBelow = document.elementFromPoint(belowX, belowY)
          return {
            userOverlapsBar: user.top < bar.bottom && user.bottom > bar.top && uy >= user.top && uy <= user.bottom,
            ux,
            uy,
            hitOverUserIsSign: hitUser === signEl || signEl.contains(hitUser),
            belowX,
            belowY,
            belowInsideEditor: belowY > bar.bottom && belowY < ed.bottom,
            hitBelowIsSign: hitBelow === signEl || signEl.contains(hitBelow),
          }
        }, insetTop)
        expect(coverPts.userOverlapsBar, `${shotTag}: .header .user sits under bar at top`).toBe(true)
        expect(coverPts.hitOverUserIsSign, `${shotTag}: bar covers .header .user`).toBe(true)
        await pressAt(coverPts.ux, coverPts.uy)
        await expect(page.locator('.sync-sign'), `${shotTag}: tap over .header .user dismisses yellow Waiting for sync…`).toHaveCount(0, {
          timeout: 5_000,
        })
        await expect(page.locator('.background.visible'), `${shotTag}: dismiss tap blocked .header .user (no modal)`).toHaveCount(0)
        const afterTop = await readEditorState()
        expect(afterTop.activeId, `${shotTag}: bar dismiss over control keeps editor focused`).toBe('textarea-mindbox')
        expect(afterTop.value, `${shotTag}: bar dismiss over control keeps value`).toBe('sync sign')
        expect([afterTop.selStart, afterTop.selEnd], `${shotTag}: bar dismiss over control keeps selection`).toEqual([0, 4])
        expect(afterTop.editorFocused, `${shotTag}: bar dismiss over control keeps editor state`).toBe(true)
        expect(afterTop.taVisibility, `${shotTag}: bar dismiss over control keeps textarea visible`).toBe('visible')
        expect(Math.abs(afterTop.scrollTop - beforeTop.scrollTop), `${shotTag}: bar dismiss over control keeps scroll`).toBeLessThanOrEqual(1)

        // 4. Below-bar interaction + First tap over covered Clear dismisses & preserves draft/focus/selection; second tap at SAME point clears
        await setOfflineState(true)
        await expect(page.locator('.sync-sign.warn .sync-sign-label')).toHaveText('Offline · edits may be unsent', { timeout: 4_000 })
        await page.evaluate(() => (document.activeElement as HTMLElement)?.blur?.())
        await expect(mindbox(page), `${shotTag}: MindBox blurred before below-bar press`).not.toBeFocused()
        expect(coverPts.belowInsideEditor, `${shotTag}: point just below bar lies inside MindBox`).toBe(true)
        expect(coverPts.hitBelowIsSign, `${shotTag}: point just below bar is outside sign`).toBe(false)
        await pressAt(coverPts.belowX, coverPts.belowY)
        await expect(mindbox(page), `${shotTag}: press just below bar focuses MindBox`).toBeFocused()
        await mindbox(page).fill('')
        await page.keyboard.type('typing stays live')
        await expect(mindbox(page), `${shotTag}: typing unaffected by sign`).toHaveValue('typing stays live')
        await expect(mindbox(page)).toBeFocused()
        await page.locator('.header .status .console-summary').click()
        await expect(page.locator('.header .status .console'), `${shotTag}: header console control stays usable`).toBeVisible()
        await page.locator('.header .status .console').click()
        await expect(page.locator('.header .status .console')).toBeHidden()
        await waitQuerySettled('typing stays live')

        await scrollToPos(false)
        await page.evaluate(() => {
          const ta = document.getElementById('textarea-mindbox') as HTMLTextAreaElement
          ta.focus({ preventScroll: true })
          ta.setSelectionRange(0, 6)
        })
        const coveredButtons = await page.evaluate(inset => {
          const signEl = document.querySelector<HTMLElement>('.sync-sign')!
          const bar = signEl.getBoundingClientRect()
          const createBtn = document.querySelector<HTMLElement>('.header .editor .buttons .button.create')!
          const clearBtn = document.querySelector<HTMLElement>('.header .editor .buttons .button.clear')!
          const cr = createBtn.getBoundingClientRect()
          const cl = clearBtn.getBoundingClientRect()
          const cxClear = cl.left + cl.width / 2
          const cyClear = Math.max(inset + 4, Math.min(bar.bottom - 4, cl.bottom - 8))
          const hit = document.elementFromPoint(cxClear, cyClear)
          return {
            barBottom: bar.bottom,
            createBottom: cr.bottom,
            clearBottom: cl.bottom,
            clearClearable: clearBtn.classList.contains('clearable'),
            cxClear,
            cyClear,
            clearCoversPoint: cyClear >= cl.top && cyClear <= cl.bottom,
            hitIsSign: hit === signEl || signEl.contains(hit),
          }
        }, insetTop)
        expect(coveredButtons.clearClearable, `${shotTag}: Clear armed while draft nonempty`).toBe(true)
        expect(coveredButtons.createBottom, `${shotTag}: Create sits inside bar band at top`).toBeLessThanOrEqual(
          coveredButtons.barBottom + 0.5
        )
        expect(coveredButtons.clearBottom, `${shotTag}: Clear sits inside bar band at top`).toBeLessThanOrEqual(
          coveredButtons.barBottom + 0.5
        )
        expect(coveredButtons.clearCoversPoint, `${shotTag}: covered Clear point lies on Clear`).toBe(true)
        expect(coveredButtons.hitIsSign, `${shotTag}: bar intercepts covered Clear at top`).toBe(true)
        // First tap over covered Clear: dismisses bar, preserves draft, focus, and selection
        await pressAt(coveredButtons.cxClear, coveredButtons.cyClear)
        await expect(page.locator('.sync-sign'), `${shotTag}: first tap over Clear dismisses bar`).toHaveCount(0, { timeout: 5_000 })
        const afterFirstClearTap = await readEditorState()
        expect(afterFirstClearTap.activeId, `${shotTag}: first tap over Clear keeps MindBox focused`).toBe('textarea-mindbox')
        expect(afterFirstClearTap.value, `${shotTag}: first tap over Clear preserves draft`).toBe('typing stays live')
        expect([afterFirstClearTap.selStart, afterFirstClearTap.selEnd], `${shotTag}: first tap over Clear preserves selection`).toEqual([0, 6])
        // Second tap at the EXACT same point now reaches Clear and empties the draft
        const hitAfterDismiss = await page.evaluate(([x, y]) => {
          const hit = document.elementFromPoint(x, y)
          const clearBtn = document.querySelector<HTMLElement>('.header .editor .buttons .button.clear')
          return !!clearBtn && (hit === clearBtn || clearBtn.contains(hit))
        }, [coveredButtons.cxClear, coveredButtons.cyClear] as const)
        expect(hitAfterDismiss, `${shotTag}: Clear is now exposed at the same point`).toBe(true)
        await pressAt(coveredButtons.cxClear, coveredButtons.cyClear)
        await expect(mindbox(page), `${shotTag}: second tap at same point clears draft`).toHaveValue('')
        await page.evaluate(() => (document.activeElement as HTMLElement)?.blur?.())
        await waitQuerySettled('')
        await ensureNotesExpandedAndScrollable()

        // 5. Reconnect -> trigger a rejected wake check for orange (.rejected) with count + screenshot, then clean wake confirms green (.checked)
        await setListenBlocked(false)
        await setOfflineState(false)
        await expect
          .poll(() => page.evaluate(() => window._server_confirmed === true && window._server_current === true), {
            message: `${shotTag}: Listen stream reconnected with confirmed+current flags`,
            timeout: 20_000,
          })
          .toBe(true)
        await scrollToPos(false)
        await page.evaluate(() => {
          ;(window as any).__e2e_defer_first = true
          ;(window as any).__e2e_first_deferred = false
        })
        await setVisibility(page, 'hidden')
        await setVisibility(page, 'visible', 30_000)
        await expect.poll(() => page.evaluate(() => (window as any).__e2e_first_deferred), { timeout: 5_000 }).toBe(true)
        await expect(page.locator('.sync-sign.checking .sync-sign-elapsed')).toHaveText(/^ [12]s$/, { timeout: 3_000 })
        await page.evaluate(() => void (window as any).__e2e_reject_first({ code: 'unavailable' }))
        const orangeInfo = await assertSignGeometry('rejected', 'Sync check unsuccessful', /^ \d+s$/, false)
        const oRgb = orangeInfo.backgroundColor.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/)
        expect(oRgb, `${shotTag}: orange bar has rgb`).not.toBeNull()
        expect(Number(oRgb![1]), `${shotTag}: orange R high`).toBeGreaterThan(200)
        expect(Number(oRgb![2]), `${shotTag}: orange G distinct below yellow`).toBeLessThan(Number(yRgb![2]) - 50)
        expect(Number(oRgb![2]), `${shotTag}: orange G distinct above red`).toBeGreaterThan(95)
        expect(Number(oRgb![3]), `${shotTag}: orange B low`).toBeLessThan(60)
        await assertVeilYielded('rejected')
        if (kind === 'narrow' && insetTop === 0) await takeShots('top', 'orange')
        await pressAt(orangeInfo.left + orangeInfo.width / 2, insetTop + (orangeInfo.bottom - insetTop) / 2)
        await expect(page.locator('.sync-sign'), `${shotTag}: tap dismisses orange rejected bar`).toHaveCount(0, { timeout: 5_000 })
        await assertVeilRestored('after orange dismiss')

        // 5b. Clean wake clears rejected doubt and confirms green (.checked), veil yields & restores, screenshot, then dismiss
        const prevWakeTime = await page.evaluate(() => {
          ;(window as any).__e2e_green_appeared_at = null
          const obs = new MutationObserver(() => {
            if (document.querySelector('.sync-sign.checked')) {
              ;(window as any).__e2e_green_appeared_at = performance.now()
              obs.disconnect()
            }
          })
          obs.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['class'] })
          ;(window as any).__e2e_green_obs = obs
          return ((window as any)._wake_nudge?.time as number | undefined) ?? 0
        })
        await setVisibility(page, 'hidden')
        await setVisibility(page, 'visible', 30_000)
        await expect
          .poll(
            () =>
              page.evaluate(prev => {
                const wake = (window as any)._wake_nudge as { time?: number; outcome?: string } | undefined
                return (
                  window._server_confirmed === true &&
                  window._server_current === true &&
                  (wake?.time ?? 0) > prev &&
                  wake?.outcome === 'ok'
                )
              }, prevWakeTime),
            {
              message: `${shotTag}: fresh wake answered ok with confirmed+current flags`,
              timeout: 15_000,
              intervals: [50, 100, 100],
            }
          )
          .toBe(true)
        const greenInfo = await assertSignGeometry('checked', /^Synced in (<1s|\d+[smh])$/, null, false)
        const rgba = greenInfo.backgroundColor.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/)
        expect(rgba, `${shotTag}: green bar has numeric rgb background`).not.toBeNull()
        expect(Number(rgba![2]), `${shotTag}: green tint dominates red`).toBeGreaterThan(Number(rgba![1]))
        expect(Number(rgba![2]), `${shotTag}: green tint dominates blue`).toBeGreaterThan(Number(rgba![3]))
        await assertVeilYielded('checked')
        if (kind === 'narrow' && insetTop === 0) await takeShots('top', 'checked')
        await page.evaluate(evType => {
          ;(window as any).__e2e_green_obs?.disconnect?.()
          const rec = {
            hitButton: false,
            clickAt: null as number | null,
            presentOnNextRender: null as boolean | null,
            goneAt: null as number | null,
            appearedAt: (window as any).__e2e_green_appeared_at as number | null,
          }
          ;(window as any).__e2e_green_dismiss = rec
          window.addEventListener(
            evType,
            e => {
              const t = e.target as Element | null
              rec.hitButton = t?.matches?.('.sync-sign.checked button.sync-sign-dismiss') === true
              rec.clickAt = performance.now()
              requestAnimationFrame(() => {
                rec.presentOnNextRender = document.querySelector('.sync-sign') !== null
                rec.goneAt = performance.now()
              })
            },
            { capture: true, once: true }
          )
        }, dismissEvType)
        await pressAt(greenInfo.left + greenInfo.width / 2, insetTop + (greenInfo.bottom - insetTop) / 2)
        await expect
          .poll(() => page.evaluate(() => (window as any).__e2e_green_dismiss.presentOnNextRender as boolean | null), {
            message: `${shotTag}: green dismiss click fired and reached next render`,
            timeout: 500,
            intervals: [20, 50, 50],
          })
          .not.toBeNull()
        const greenDismiss = await page.evaluate(
          () =>
            (window as any).__e2e_green_dismiss as {
              hitButton: boolean
              clickAt: number | null
              presentOnNextRender: boolean | null
              goneAt: number | null
              appearedAt: number | null
            }
        )
        expect(greenDismiss.hitButton, `${shotTag}: tap hit green dismiss button`).toBe(true)
        expect(greenDismiss.presentOnNextRender, `${shotTag}: green bar gone on next render after tap`).toBe(false)
        expect(greenDismiss.appearedAt, `${shotTag}: observed green mount timestamp`).not.toBeNull()
        expect(greenDismiss.goneAt, `${shotTag}: observed next render timestamp`).not.toBeNull()
        expect(greenDismiss.clickAt, `${shotTag}: observed click timestamp`).not.toBeNull()
        expect(
          greenDismiss.goneAt! - greenDismiss.appearedAt!,
          `${shotTag}: green bar dismissed well before 2s expiry`
        ).toBeLessThan(1_500)
        await expect(page.locator('.sync-sign'), `${shotTag}: green bar stays absent`).toHaveCount(0, { timeout: 250 })
        await assertVeilRestored('after green dismiss')

        // 5c. Short real CDP touch starting on green above armed Clear and ending after expiry must NOT leak mousedown/click to Clear
        if (browserName === 'chromium' && kind === 'narrow' && insetTop === 0 && cdp) {
          await scrollToPos(false)
          const edBox5c = (await page.locator('.header .editor').first().boundingBox())!
          await page.mouse.click(edBox5c.x + edBox5c.width / 2, edBox5c.y + Math.min(edBox5c.height - 6, 40))
          await expect(mindbox(page), `${shotTag}: MindBox focused for straddling touch check`).toBeFocused()
          await mindbox(page).fill('')
          await page.keyboard.type('touch keep draft')
          await expect(mindbox(page), `${shotTag}: draft armed for straddling touch`).toHaveValue('touch keep draft')
          await waitQuerySettled('touch keep draft')
          await scrollToPos(false)
          await page.evaluate(() => {
            const ta = document.getElementById('textarea-mindbox') as HTMLTextAreaElement
            ta.focus({ preventScroll: true })
            ta.setSelectionRange(0, 5)
            ;(window as any).__e2e_straddle_mount_at = null
            const obs = new MutationObserver(() => {
              if (document.querySelector('.sync-sign.checked') && (window as any).__e2e_straddle_mount_at === null) {
                ;(window as any).__e2e_straddle_mount_at = performance.now()
                obs.disconnect()
              }
            })
            obs.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['class'] })
            ;(window as any).__e2e_straddle_obs = obs
          })
          await setVisibility(page, 'hidden')
          await setVisibility(page, 'visible', 30_000)
          await expect(page.locator('.sync-sign.checked'), `${shotTag}: green visible before straddling touch`).toBeVisible({
            timeout: 10_000,
          })
          const straddlePt = await page.evaluate(() => {
            const signEl = document.querySelector<HTMLElement>('.sync-sign.checked')!
            const bar = signEl.getBoundingClientRect()
            const clearBtn = document.querySelector<HTMLElement>('.header .editor .buttons .button.clear')!
            const cl = clearBtn.getBoundingClientRect()
            const x = Math.round(cl.left + cl.width / 2)
            const y = Math.round(Math.max(4, Math.min(bar.bottom - 4, cl.bottom - 8)))
            const hit = document.elementFromPoint(x, y)
            return {
              x,
              y,
              clearClearable: clearBtn.classList.contains('clearable'),
              clearBottom: cl.bottom,
              barBottom: bar.bottom,
              hitIsDismissBtn: hit?.matches?.('.sync-sign.checked button.sync-sign-dismiss') === true,
            }
          })
          expect(straddlePt.clearClearable, `${shotTag}: Clear armed before straddling touch`).toBe(true)
          expect(straddlePt.clearBottom, `${shotTag}: Clear sits inside bar band before straddling touch`).toBeLessThanOrEqual(
            straddlePt.barBottom + 0.5
          )
          expect(straddlePt.hitIsDismissBtn, `${shotTag}: green dismiss button covers Clear before straddling touch`).toBe(true)

          // Wait until ~1,650 ms after green mount (~350 ms scheduling margin before 2,000 ms expiry) for a short touch straddling expiry
          await page.evaluate(
            () =>
              new Promise<void>(resolve => {
                ;(window as any).__e2e_straddle_obs?.disconnect?.()
                const mountAt = (window as any).__e2e_straddle_mount_at as number | null
                const waitMs = mountAt === null ? 0 : Math.max(0, 1_650 - (performance.now() - mountAt))
                setTimeout(resolve, waitMs)
              })
          )
          const beforeDown = await page.evaluate(
            ([x, y]) => {
              const hit = document.elementFromPoint(x, y)
              const rec = { mousedownOnClear: 0, clickOnClear: 0 }
              const onMd = (e: Event) => {
                if ((e.target as Element | null)?.closest?.('.button.clear')) rec.mousedownOnClear++
              }
              const onCk = (e: Event) => {
                if ((e.target as Element | null)?.closest?.('.button.clear')) rec.clickOnClear++
              }
              window.addEventListener('mousedown', onMd, { capture: true })
              window.addEventListener('click', onCk, { capture: true })
              ;(window as any).__e2e_straddle_clear_evs = rec
              ;(window as any).__e2e_straddle_cleanup = () => {
                window.removeEventListener('mousedown', onMd, { capture: true })
                window.removeEventListener('click', onCk, { capture: true })
              }
              return {
                greenPresent: Boolean(document.querySelector('.sync-sign.checked')),
                hitIsDismissBtn: hit?.matches?.('.sync-sign.checked button.sync-sign-dismiss') === true,
              }
            },
            [straddlePt.x, straddlePt.y] as const
          )
          expect(beforeDown.greenPresent, `${shotTag}: green still mounted at touchStart`).toBe(true)
          expect(beforeDown.hitIsDismissBtn, `${shotTag}: dismiss button still at touchStart point`).toBe(true)

          await cdp.send('Input.dispatchTouchEvent', {
            type: 'touchStart',
            touchPoints: [{ x: straddlePt.x, y: straddlePt.y, radiusX: 4, radiusY: 4, force: 1, id: 1 }],
          })
          await expect(page.locator('.sync-sign'), `${shotTag}: green expires while touch is held down`).toHaveCount(0, {
            timeout: 4_000,
          })
          const clearExposedWhileDown = await page.evaluate(
            ([x, y]) => {
              const hit = document.elementFromPoint(x, y)
              const clearBtn = document.querySelector<HTMLElement>('.header .editor .buttons .button.clear')
              return !!clearBtn && (hit === clearBtn || clearBtn.contains(hit))
            },
            [straddlePt.x, straddlePt.y] as const
          )
          expect(clearExposedWhileDown, `${shotTag}: Clear is exposed at touch point before release`).toBe(true)
          await page.waitForTimeout(20)
          await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
          // Watch through compatibility mouse events
          await page.waitForTimeout(350)

          const clearEvs = await page.evaluate(() => {
            ;(window as any).__e2e_straddle_cleanup?.()
            return (window as any).__e2e_straddle_clear_evs as { mousedownOnClear: number; clickOnClear: number }
          })
          const afterStraddle = await readEditorState()
          expect(afterStraddle.value, `${shotTag}: straddling touch over green preserves draft`).toBe('touch keep draft')
          expect(afterStraddle.activeId, `${shotTag}: straddling touch over green keeps MindBox focused`).toBe('textarea-mindbox')
          expect([afterStraddle.selStart, afterStraddle.selEnd], `${shotTag}: straddling touch over green preserves selection`).toEqual([
            0, 5,
          ])
          expect(clearEvs.mousedownOnClear, `${shotTag}: no mousedown reaches Clear after straddling touch`).toBe(0)
          expect(clearEvs.clickOnClear, `${shotTag}: no click reaches Clear after straddling touch`).toBe(0)

          // Separate immediate tap at the exact same exposed point must still clear
          await cdp.send('Input.dispatchTouchEvent', {
            type: 'touchStart',
            touchPoints: [{ x: straddlePt.x, y: straddlePt.y, radiusX: 4, radiusY: 4, force: 1, id: 2 }],
          })
          await page.waitForTimeout(30)
          await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
          await expect(mindbox(page), `${shotTag}: separate immediate tap at exposed Clear empties draft`).toHaveValue('')
          await page.evaluate(() => (document.activeElement as HTMLElement)?.blur?.())
          await waitQuerySettled('')
          await ensureNotesExpandedAndScrollable()
        }

        // 6. Uncovered terminal stop shows red Sync stopped (distinct from orange), dismisses by tap, and returns on foreground return
        await page.evaluate(() => {
          ;(window as any)._disable_sync = true
        })
        await firestore().collection('items').doc(createdIds[0]!).update({ time: Date.now() })
        await scrollToPos(false)
        const stoppedInfo = await assertSignGeometry('stopped', 'Sync stopped', null, false)
        const rRgb = stoppedInfo.backgroundColor.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/)
        expect(rRgb, `${shotTag}: red stopped bar has rgb`).not.toBeNull()
        expect(Number(rRgb![2]), `${shotTag}: red G distinct below orange`).toBeLessThan(Number(oRgb![2]) - 30)
        await scrollToPos(true)
        await assertSignGeometry('stopped', 'Sync stopped', null, true)
        if (browserName === 'chromium' && kind === 'narrow' && insetTop === 0 && cdp) {
          const sx = Math.round(stoppedInfo.left + stoppedInfo.width / 2)
          const sy = Math.round(insetTop + (stoppedInfo.bottom - insetTop) / 2)
          // Dragged-off touch must NOT dismiss
          await cdp.send('Input.dispatchTouchEvent', {
            type: 'touchStart',
            touchPoints: [{ x: sx, y: sy, radiusX: 4, radiusY: 4, force: 1, id: 10 }],
          })
          await cdp.send('Input.dispatchTouchEvent', {
            type: 'touchMove',
            touchPoints: [{ x: sx, y: sy + 120, radiusX: 4, radiusY: 4, force: 1, id: 10 }],
          })
          await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
          await page.waitForTimeout(100)
          await expect(page.locator('.sync-sign.stopped'), `${shotTag}: dragged-off touch does not dismiss`).toHaveCount(1)
          // Two-finger touch must NOT dismiss
          await cdp.send('Input.dispatchTouchEvent', {
            type: 'touchStart',
            touchPoints: [{ x: sx - 20, y: sy, radiusX: 4, radiusY: 4, force: 1, id: 11 }],
          })
          await cdp.send('Input.dispatchTouchEvent', {
            type: 'touchStart',
            touchPoints: [
              { x: sx - 20, y: sy, radiusX: 4, radiusY: 4, force: 1, id: 11 },
              { x: sx + 20, y: sy, radiusX: 4, radiusY: 4, force: 1, id: 12 },
            ],
          })
          await cdp.send('Input.dispatchTouchEvent', {
            type: 'touchEnd',
            touchPoints: [{ x: sx - 20, y: sy, radiusX: 4, radiusY: 4, force: 1, id: 11 }],
          })
          await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
          await page.waitForTimeout(100)
          await expect(page.locator('.sync-sign.stopped'), `${shotTag}: two-finger touch does not dismiss`).toHaveCount(1)
          // Cancelled touch must NOT dismiss
          await cdp.send('Input.dispatchTouchEvent', {
            type: 'touchStart',
            touchPoints: [{ x: sx, y: sy, radiusX: 4, radiusY: 4, force: 1, id: 13 }],
          })
          await cdp.send('Input.dispatchTouchEvent', { type: 'touchCancel', touchPoints: [] })
          await page.waitForTimeout(100)
          await expect(page.locator('.sync-sign.stopped'), `${shotTag}: cancelled touch does not dismiss`).toHaveCount(1)
        }
        await pressAt(stoppedInfo.left + stoppedInfo.width / 2, insetTop + (stoppedInfo.bottom - insetTop) / 2)
        await expect(page.locator('.sync-sign'), `${shotTag}: tap dismisses Sync stopped`).toHaveCount(0, { timeout: 5_000 })
        await setVisibility(page, 'hidden')
        await setVisibility(page, 'visible', 1_000)
        await expect(page.locator('.sync-sign.stopped .sync-sign-label'), `${shotTag}: Sync stopped returns on next foreground return`).toHaveText(
          'Sync stopped',
          { timeout: 5_000 }
        )

        expect(pageErrors, `${browserName}/${shotTag}: zero pageerrors`).toEqual([])
      } finally {
        await setListenBlocked(false).catch(() => {})
        await context.setOffline(false).catch(() => {})
        await context.close()
      }
    }
  } finally {
    for (const id of createdIds) {
      await firestore().collection('items').doc(id).delete().catch(() => {
        refusedDeletes++
      })
    }
  }
  expect(refusedDeletes, 'all look-row cleanup deletes accepted').toBe(0)
})

test('sync sign: honest endings across old Body (Page off) and Page layouts — held write ack, reload hold, and controlled failure through dismissal', async ({
  browser,
  browserName,
}) => {
  test.setTimeout(180_000)
  const { decryptWithSecret, encryptWithSecret } = await import('../../src/crypto.js')
  const secret = secretFor(ADMIN, 'sync-sign-look-secret')
  const baseId = `e2e_sync_honest_${Date.now()}`
  const createdIds: string[] = []
  const historyItemIds: string[] = []
  let refusedDeletes = 0

  try {
    for (const layout of ['body', 'page'] as const) {
      const itemId = `${baseId}_${layout}`
      const LABEL = `#${itemId}`
      const INITIAL = `${LABEL}\ninitial`
      const EDITED = `${LABEL}\nedited while ack held`
      const cipher = await encryptWithSecret(JSON.stringify({ time: Date.now(), attr: null, text: INITIAL }), secret)
      await firestore().collection('items').doc(itemId).set({ user: ADMIN.uid, time: Date.now(), text: null, attr: null, cipher })
      createdIds.push(itemId)

      const serverText = async () => {
        const snap = await firestore().doc(`items/${itemId}`).get()
        expect(snap.exists, `${layout}: item exists on server`).toBe(true)
        return JSON.parse(await decryptWithSecret(snap.data()!.cipher, secret)).text as string
      }

      const context = await browser.newContext({ viewport: { width: 1280, height: 720 }, deviceScaleFactor: 2 })
      const page = await context.newPage()
      let settling = true
      const pageErrors: string[] = []
      const warns: string[] = []
      page.on('dialog', d => void (d.type() === 'beforeunload' ? d.accept() : d.dismiss()))
      page.on('pageerror', e => void (!isWebKitReloadAbort(browserName, () => settling, e) && pageErrors.push(e.message)))
      page.on('console', msg => {
        if (msg.type() === 'warning') warns.push(msg.text())
      })

      const writeAck = await installWriteAckHold(page, itemId, true)
      try {
        await installDeferredFirstInstanceRead(page)
        await page.addInitScript(
          ([sec, uid, prefKey, wantPage]) => {
            localStorage.setItem('mindpage_secret', sec)
            localStorage.setItem('mindpage_kdf', 'off')
            localStorage.setItem('mindpage_user', JSON.stringify({ uid }))
            if (wantPage) {
              localStorage.setItem(prefKey, JSON.stringify({ v: 1, hideTopEdge: false, hideModalBackdrop: false, attempt: null }))
            } else {
              localStorage.removeItem(prefKey)
            }
          },
          [secret, ADMIN.uid, SCROLLER_PREF_KEY, layout === 'page'] as const,
        )

        await loadUser(page, ADMIN)
        await waitForApp(page)
        if (layout === 'page') {
          await page.reload()
          await waitForApp(page)
        }
        settling = false

        // FIRST ASSERTION: explicitly verify old Body layout with Page off (body scrolls) vs Page layout on
        if (layout === 'body') {
          expect(
            await page.evaluate(() => ({
              mode: window._scroller_mode,
              dataScroller: document.documentElement.getAttribute('data-scroller'),
              bodyOverflowY: getComputedStyle(document.body).overflowY,
            })),
            'old Body layout with page layout off: window._scroller_mode is body, data-scroller is unset, and body scrolls',
          ).toEqual({ mode: 'body', dataScroller: null, bodyOverflowY: 'auto' })
        } else {
          expect(
            await page.evaluate(() => ({
              mode: window._scroller_mode,
              dataScroller: document.documentElement.getAttribute('data-scroller'),
              bodyOverflowY: getComputedStyle(document.body).overflowY,
            })),
            'Page layout on: window._scroller_mode is page, data-scroller is page, and body overflow is visible',
          ).toEqual({ mode: 'page', dataScroller: 'page', bodyOverflowY: 'visible' })
        }

        await instanceRecorded(page)
        await expect.poll(() => page.evaluate(l => window._item(l, true)?.text ?? '', LABEL), { timeout: 15_000 }).toBe(INITIAL)
        await expect.poll(() => page.evaluate(() => window._server_confirmed && window._server_current), { timeout: 15_000 }).toBe(true)
        await expect(page.locator('.sync-sign'), `${layout}: clean start silent`).toHaveCount(0)

        // Full transition observer: records every visible class, label, elapsed, secondary, and absence from before each action
        type SignTraceEvent = {
          readonly cls: string
          readonly label: string
          readonly elapsed: string
          readonly secondary: string
        } | null
        await page.evaluate(() => {
          const readCurrent = () => {
            const el = document.querySelector<HTMLElement>('.sync-sign')
            if (!el) return null
            return {
              cls: Array.from(el.classList).sort().join(' '),
              label: el.querySelector('.sync-sign-label')?.textContent ?? '',
              elapsed: el.querySelector('.sync-sign-elapsed')?.textContent ?? '',
              secondary: el.querySelector('.sync-sign-secondary')?.textContent ?? '',
            }
          }
          const initial = readCurrent()
          const tracker = {
            wasChecked: !!initial && initial.cls.split(' ').includes('checked'),
            greenTransitions: 0,
            lastKey: JSON.stringify(initial),
            events: [] as Array<ReturnType<typeof readCurrent>>,
          }
          ;(window as any).__e2e_sync_honest_tracker = tracker
          const sample = () => {
            const cur = readCurrent()
            const isChecked = !!cur && cur.cls.split(' ').includes('checked')
            if (isChecked && !tracker.wasChecked) tracker.greenTransitions++
            tracker.wasChecked = isChecked
            const key = JSON.stringify(cur)
            if (key !== tracker.lastKey) {
              tracker.lastKey = key
              tracker.events.push(cur)
            }
          }
          const obs = new MutationObserver(sample)
          obs.observe(document.body, {
            childList: true,
            subtree: true,
            attributes: true,
            attributeFilter: ['class'],
            characterData: true,
          })
          ;(window as any).__e2e_sync_honest_obs = obs
        })
        const resetSignTrace = () =>
          page.evaluate(() => {
            const el = document.querySelector<HTMLElement>('.sync-sign')
            const cur = el
              ? {
                  cls: Array.from(el.classList).sort().join(' '),
                  label: el.querySelector('.sync-sign-label')?.textContent ?? '',
                  elapsed: el.querySelector('.sync-sign-elapsed')?.textContent ?? '',
                  secondary: el.querySelector('.sync-sign-secondary')?.textContent ?? '',
                }
              : null
            const tracker = (window as any).__e2e_sync_honest_tracker
            tracker.greenTransitions = 0
            tracker.wasChecked = !!cur && cur.cls.split(' ').includes('checked')
            tracker.lastKey = JSON.stringify(cur)
            tracker.events = []
          })
        const resetGreenCount = resetSignTrace
        const readSignTrace = () =>
          page.evaluate(() => {
            const tracker = (window as any).__e2e_sync_honest_tracker
            return {
              greenTransitions: tracker.greenTransitions as number,
              events: tracker.events as SignTraceEvent[],
            }
          })
        const readGreenCount = async () => (await readSignTrace()).greenTransitions

        const runCleanWake = async () => {
          const prev = await page.evaluate(() => window._wake_nudge?.time ?? 0)
          await setVisibility(page, 'hidden')
          await setVisibility(page, 'visible', 180_000)
          await expect
            .poll(
              () => page.evaluate(p => (window._wake_nudge && window._wake_nudge.time !== p ? window._wake_nudge.outcome : null), prev),
              { timeout: 10_000 },
            )
            .toBe('ok')
        }

        const waitSignLabel = page.locator('.sync-sign:not(.rejected):not(.failed):not(.stopped):not(.checked):not(.unsaved) .sync-sign-label')
        const unsavedSignLabel = page.locator(
          '.sync-sign.unsaved:not(.checking):not(.warn):not(.rejected):not(.failed):not(.stopped):not(.checked) .sync-sign-label',
        )
        const greenSignLabel = page.locator('.sync-sign.checked:not(.checking):not(.warn):not(.rejected):not(.failed):not(.stopped):not(.unsaved) .sync-sign-label')
        const failedSign = page.locator('.sync-sign.failed:not(.checking):not(.warn):not(.rejected):not(.stopped):not(.checked):not(.unsaved)')

        // Non-invasive snapshot receipt observer on window._server_current (route sets false at onReceipt and true at onApplied)
        await page.evaluate(() => {
          let current = window._server_current
          const obs = { receiptDrops: 0, appliedRises: 0 }
          ;(window as any).__e2e_receipt_obs = obs
          Object.defineProperty(window, '_server_current', {
            configurable: true,
            enumerable: true,
            get: () => current,
            set: (next: boolean) => {
              current = next
              if (next === false) obs.receiptDrops++
              else if (next === true) obs.appliedRises++
            },
          })
        })
        const readReceiptObs = () =>
          page.evaluate(() => ({ ...(window as any).__e2e_receipt_obs }) as { receiptDrops: number; appliedRises: number })

        // 0. Ordinary held write past the old 500 ms grace BEFORE runCleanWake:
        //    proves page received and applied the pending-write snapshot (receiptDrops & appliedRises increment),
        //    holds past 500 ms, releases, proves confirming snapshot arrival, and requires complete silence throughout
        const ORDINARY_EDITED = `${LABEL}\nordinary edit past old 500 ms grace`
        await resetSignTrace()
        await page.evaluate(() => {
          const obs = (window as any).__e2e_receipt_obs
          obs.receiptDrops = 0
          obs.appliedRises = 0
        })
        writeAck.hold()
        await page.evaluate(([l, text]) => void window._item(l, true)!.write(text, ''), [LABEL, ORDINARY_EDITED] as const)
        await expect
          .poll(async () => {
            const obs = await readReceiptObs()
            return obs.receiptDrops >= 1 && obs.appliedRises >= 1
          }, { timeout: 10_000 })
          .toBe(true)
        await expect.poll(serverText, { timeout: 10_000 }).toBe(ORDINARY_EDITED)
        expect(await saveState(page, LABEL), `${layout}: ordinary write awaiting ack after page snapshot receipt`).toEqual({
          saving: true,
          savedText: INITIAL,
        })
        const heldReceiptAt = await page.evaluate(() => performance.now())
        await expect
          .poll(() => page.evaluate(t0 => performance.now() - t0 >= 800, heldReceiptAt), { timeout: 5_000 })
          .toBe(true)
        expect(await saveState(page, LABEL), `${layout}: still awaiting ack past old 500 ms grace`).toEqual({
          saving: true,
          savedText: INITIAL,
        })
        await expect(page.locator('.sync-sign'), `${layout}: ordinary held write stays silent past 500 ms`).toHaveCount(0)

        const preReleaseDrops = (await readReceiptObs()).receiptDrops
        writeAck.release()
        await expect.poll(() => saveState(page, LABEL), { timeout: 10_000 }).toEqual({
          saving: false,
          savedText: ORDINARY_EDITED,
        })
        await expect
          .poll(async () => (await readReceiptObs()).receiptDrops > preReleaseDrops, { timeout: 10_000 })
          .toBe(true)
        await expect.poll(() => page.evaluate(() => window._server_current), { timeout: 10_000 }).toBe(true)
        await expect(page.locator('.sync-sign'), `${layout}: ordinary write settlement stays silent`).toHaveCount(0)
        expect(await readSignTrace(), `${layout}: zero flashes or green across ordinary held write before runCleanWake`).toEqual({
          greenTransitions: 0,
          events: [],
        })

        // 0b. Old Body (Page off) BEFORE first forced wake: observe from before opening the existing saved item,
        //     type one real key, spend one real interval just past 10 s (never repeated in Page), retain focus,
        //     selection, draft, and unchanged saved text with zero sign transitions, then revert and close cleanly
        if (layout === 'body') {
          const existingId = await page.evaluate(l => window._item(l, true)?.id ?? '', LABEL)
          expect(existingId, 'body: existing saved item id found').toBeTruthy()
          expect(await saveState(page, LABEL), 'body: existing item clean before opening').toEqual({
            saving: false,
            savedText: ORDINARY_EDITED,
          })

          // Observe every sync-sign transition from BEFORE selecting and opening the existing saved item
          await resetSignTrace()
          await expect(page.locator('.sync-sign'), 'body: silent before opening existing item').toHaveCount(0)

          await focusMindbox(page)
          await mindbox(page).fill(LABEL)
          const existingPara = page.locator(`#item-${existingId} p`).first()
          await expect(existingPara, 'body: existing saved item visible before opening').toBeVisible({ timeout: 5_000 })
          const clickPos = await page.evaluate(id => {
            const root = document.querySelector(`#item-${id} .content`)
            if (!root) return null
            const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
            let node: Text | null
            while ((node = walker.nextNode() as Text | null)) {
              if (!node.parentElement?.closest('mark') && node.textContent?.includes('ordinary edit')) {
                const range = document.createRange()
                range.selectNodeContents(node)
                const r = range.getBoundingClientRect()
                return { x: r.left + r.width / 2, y: r.top + r.height / 2 }
              }
            }
            return null
          }, existingId)
          expect(clickPos, 'body: plain text node found inside existing saved item').not.toBeNull()
          await page.mouse.click(clickPos!.x, clickPos!.y)
          const existingTextarea = page.locator(`#textarea-${existingId}`)
          await expect(existingTextarea, 'body: existing saved item editor opens').toBeVisible({ timeout: 5_000 })
          await expect(existingTextarea, 'body: existing saved item editor focused').toBeFocused({ timeout: 5_000 })
          await expect(existingTextarea, 'body: existing saved item editor holds saved text').toHaveValue(ORDINARY_EDITED)

          const readExistingEditor = () =>
            existingTextarea.evaluate(el => {
              const ta = el as HTMLTextAreaElement
              return {
                value: ta.value,
                focused: document.activeElement === ta,
                start: ta.selectionStart,
                end: ta.selectionEnd,
              }
            })
          const beforeKey = await readExistingEditor()
          expect(beforeKey.focused, 'body: existing editor focused before real key').toBe(true)
          expect(beforeKey.start, 'body: caret collapsed before real key').toBe(beforeKey.end)

          const expectedDraft =
            ORDINARY_EDITED.slice(0, beforeKey.start) + '!' + ORDINARY_EDITED.slice(beforeKey.end)
          const expectedCaret = beforeKey.start + 1
          await page.keyboard.type('!')
          expect(await readExistingEditor(), 'body: focus, selection, and draft immediately after real key').toEqual({
            value: expectedDraft,
            focused: true,
            start: expectedCaret,
            end: expectedCaret,
          })
          expect(await saveState(page, LABEL), 'body: saved text unchanged immediately after real key').toEqual({
            saving: false,
            savedText: ORDINARY_EDITED,
          })

          // One real interval in old Body just past 10 s (SYNC_SIGN_ORDINARY_MS = 10,000 ms), never repeated in Page
          const draftTypedAt = await page.evaluate(() => performance.now())
          await expect
            .poll(() => page.evaluate(t0 => performance.now() - t0 >= 10_200, draftTypedAt), { timeout: 15_000 })
            .toBe(true)

          await expect(page.locator('.sync-sign'), 'body: existing saved draft stays silent past 10 s without wake').toHaveCount(0)
          expect(await readSignTrace(), 'body: zero sync-sign transitions from before open through > 10 s draft hold').toEqual({
            greenTransitions: 0,
            events: [],
          })
          expect(await readExistingEditor(), 'body: focus, selection, and draft retained past 10 s').toEqual({
            value: expectedDraft,
            focused: true,
            start: expectedCaret,
            end: expectedCaret,
          })
          expect(await saveState(page, LABEL), 'body: saved text unchanged and not saving past 10 s').toEqual({
            saving: false,
            savedText: ORDINARY_EDITED,
          })
          expect(await serverText(), 'body: server text unchanged past 10 s').toBe(ORDINARY_EDITED)

          await page.keyboard.press('Backspace')
          expect(await readExistingEditor(), 'body: Backspace reverts draft while keeping focus and selection').toEqual({
            value: ORDINARY_EDITED,
            focused: true,
            start: beforeKey.start,
            end: beforeKey.start,
          })
          await page.keyboard.press('Escape')
          await expect(existingTextarea, 'body: Escape closes reverted editor cleanly').toHaveCount(0, { timeout: 5_000 })
          await expect(page.locator('.sync-sign'), 'body: closing reverted editor stays silent').toHaveCount(0)
          expect(
            await readSignTrace(),
            'body: zero sync-sign transitions across open -> type -> > 10 s hold -> Backspace -> Escape',
          ).toEqual({
            greenTransitions: 0,
            events: [],
          })
          expect(await saveState(page, LABEL), 'body: saved text unchanged after revert and close').toEqual({
            saving: false,
            savedText: ORDINARY_EDITED,
          })
          expect(await serverText(), 'body: server text unchanged after revert and close').toBe(ORDINARY_EDITED)
          await focusMindbox(page)
          await mindbox(page).fill('')
          await mindbox(page).blur()
          await expect(mindbox(page)).not.toBeFocused()
        }

        // 1. Held write ack through visible wait barrier -> zero early green -> release -> ONE green transition after both proofs
        await resetSignTrace()
        writeAck.hold()
        await page.evaluate(([l, text]) => void window._item(l, true)!.write(text, ''), [LABEL, EDITED] as const)
        await expect.poll(serverText, { timeout: 10_000 }).toBe(EDITED)
        expect(await saveState(page, LABEL), `${layout}: write awaiting ack`).toEqual({
          saving: true,
          savedText: ORDINARY_EDITED,
        })

        await runCleanWake()
        await expect(waitSignLabel, `${layout}: held write ack reaches visible Waiting for sync…`).toBeVisible({ timeout: 4_000 })
        await expect(waitSignLabel, `${layout}: held write ack text`).toHaveText('Waiting for sync…', { timeout: 4_000 })
        expect(await readGreenCount(), `${layout}: zero early green while write ack is held`).toBe(0)

        writeAck.release()
        await expect.poll(() => saveState(page, LABEL), { timeout: 10_000 }).toEqual({ saving: false, savedText: EDITED })
        await expect.poll(() => page.evaluate(() => window._server_current), { timeout: 10_000 }).toBe(true)
        await expect(greenSignLabel, `${layout}: releasing held write ack earns visible green`).toBeVisible({ timeout: 5_000 })
        await expect(greenSignLabel, `${layout}: releasing held write ack text`).toHaveText(/^Synced in (<1s|\d+[smh])$/, {
          timeout: 5_000,
        })
        await expect(page.locator('.sync-sign'), `${layout}: green expires cleanly after held write`).toHaveCount(0, { timeout: 5_000 })
        expect(await readGreenCount(), `${layout}: exactly one green transition after held write settles`).toBe(1)

        // 2. Opaque reload hold (moved out of retired green2 block) through visible wait barrier -> zero early green -> release -> ONE green transition
        await resetSignTrace()
        await page.evaluate(() => {
          ;(window as any).__e2e_honest_release = (window as any)._hold_reload('e2e-honest-hold', 'hold')
        })
        await runCleanWake()
        await expect(waitSignLabel, `${layout}: reload hold reaches visible Waiting for sync…`).toBeVisible({ timeout: 4_000 })
        await expect(waitSignLabel, `${layout}: reload hold text`).toHaveText('Waiting for sync…', { timeout: 4_000 })
        expect(await readGreenCount(), `${layout}: zero early green while reload hold is active`).toBe(0)

        await page.evaluate(() => {
          ;(window as any).__e2e_honest_release?.()
          delete (window as any).__e2e_honest_release
        })
        await expect(greenSignLabel, `${layout}: releasing reload hold earns visible green`).toBeVisible({ timeout: 5_000 })
        await expect(greenSignLabel, `${layout}: releasing reload hold text`).toHaveText(/^Synced in (<1s|\d+[smh])$/, {
          timeout: 5_000,
        })
        await expect(page.locator('.sync-sign'), `${layout}: green expires cleanly after reload hold`).toHaveCount(0, { timeout: 5_000 })
        expect(await readGreenCount(), `${layout}: exactly one green transition after reload hold releases`).toBe(1)

        // 2b. Old Body (Page off) skipped-save round trip -> visible neutral .unsaved "Found unsaved item changes" without seconds,
        //     zero green, local restoration on skip_save revert, clean expiry, zero late green, and unchanged server text
        if (layout === 'body') {
          const SKIP_SAVED = `${LABEL}\nunsaved skip_save edit`
          await resetSignTrace()
          await page.evaluate(
            ([l, text]) => {
              const handle = window._item(l, true) as {
                write: (text: string, type?: string, options?: { skip_save?: boolean }) => boolean
              } | null
              if (!handle?.write(text, '', { skip_save: true })) throw new Error('skip_save edit refused')
            },
            [LABEL, SKIP_SAVED] as const,
          )
          expect(await saveState(page, LABEL), `${layout}: skip_save write leaves item unsaved without saving`).toEqual({
            saving: false,
            savedText: EDITED,
          })
          expect(await page.evaluate(l => window._item(l, true)?.text ?? '', LABEL)).toBe(SKIP_SAVED)

          await runCleanWake()
          await expect(unsavedSignLabel, `${layout}: skip_save edit shows visible .unsaved label`).toBeVisible({ timeout: 4_000 })
          await expect(unsavedSignLabel, `${layout}: skip_save edit shows Found unsaved item changes`).toHaveText(
            'Found unsaved item changes',
            { timeout: 4_000 },
          )
          await expect(page.locator('.sync-sign.unsaved .sync-sign-elapsed'), `${layout}: skip_save unsaved has no seconds`).toHaveCount(0)
          expect(await readGreenCount(), `${layout}: zero early green while skip_save edit is unsaved`).toBe(0)

          await page.evaluate(
            ([l, text]) => {
              const handle = window._item(l, true) as {
                write: (text: string, type?: string, options?: { skip_save?: boolean }) => boolean
              } | null
              if (!handle?.write(text, '', { skip_save: true })) throw new Error('skip_save revert refused')
            },
            [LABEL, EDITED] as const,
          )
          expect(await page.evaluate(l => window._item(l, true)?.text ?? '', LABEL), `${layout}: skip_save revert restores local text`).toBe(
            EDITED,
          )
          expect(await saveState(page, LABEL), `${layout}: skip_save revert keeps item clean without writing`).toEqual({
            saving: false,
            savedText: EDITED,
          })
          await expect(page.locator('.sync-sign'), `${layout}: unsaved result expires cleanly after skip_save revert`).toHaveCount(0, {
            timeout: 5_000,
          })
          expect(await readGreenCount(), `${layout}: zero late green after skip_save revert`).toBe(0)
          expect(await serverText(), `${layout}: skip_save round trip never wrote to server`).toBe(EDITED)
        }

        // 2c. Both layouts (old Body with Page off AND Page): Create blank item, await ack + history, leave open,
        //     earn clean wake green, type one real key while green -> immediate removal, wake with draft -> visible
        //     neutral .unsaved without seconds, preserved value/focus/selection, expiry, and zero late green
        {
          const priorIds = await page.evaluate(() => (window.__items as any[]).map(it => it.id as string))
          await focusMindbox(page)
          await mindbox(page).fill('')
          await page.locator('.header .editor .buttons .button.create').click()

          let blankInfo: { id: string; savedId: string } | null = null
          await expect
            .poll(
              async () => {
                blankInfo = await page.evaluate(existing => {
                  const found = (window.__items as any[]).find(
                    it => !existing.includes(it.id) && it.editing === true && typeof it.savedId === 'string' && !it.saving && it.savedText === '',
                  )
                  return found ? { id: String(found.id), savedId: String(found.savedId) } : null
                }, priorIds)
                return blankInfo
              },
              { timeout: 15_000 },
            )
            .not.toBeNull()
          const blankLocalId = blankInfo!.id
          const blankSavedId = blankInfo!.savedId
          createdIds.push(blankSavedId)
          historyItemIds.push(blankSavedId)

          // Await history doc on server AND settled current stream
          await expect
            .poll(async () => (await firestore().collection('history').where('item', '==', blankSavedId).get()).size, {
              timeout: 15_000,
            })
            .toBeGreaterThanOrEqual(1)
          await expect.poll(() => page.evaluate(() => window._server_current), { timeout: 10_000 }).toBe(true)

          const blankTextarea = page.locator(`#textarea-${blankLocalId}`)
          await expect(blankTextarea, `${layout}: blank item editor is visible`).toBeVisible({ timeout: 5_000 })
          await expect(blankTextarea, `${layout}: blank item editor is focused`).toBeFocused({ timeout: 5_000 })
          await expect(blankTextarea, `${layout}: blank item editor starts empty`).toHaveValue('')

          // Clean wake with untouched open blank editor -> earns visible green
          await resetSignTrace()
          await runCleanWake()
          await expect(greenSignLabel, `${layout}: clean wake with open blank editor earns visible green`).toBeVisible({ timeout: 5_000 })
          await expect(greenSignLabel, `${layout}: clean wake green text`).toHaveText(/^Synced in (<1s|\d+[smh])$/, { timeout: 5_000 })
          const greenSeenAt = await page.evaluate(() => performance.now())

          // Type ONE real key while green is live -> checks real Svelte binding order and removes green immediately
          await expect(blankTextarea, `${layout}: blank editor still focused before typing`).toBeFocused()
          await page.keyboard.type('x')
          await expect(page.locator('.sync-sign'), `${layout}: typing one key during live green removes green immediately`).toHaveCount(0, {
            timeout: 1_500,
          })
          const clearElapsedMs = await page.evaluate(t0 => performance.now() - t0, greenSeenAt)
          expect(clearElapsedMs, `${layout}: green cleared well before 2 s natural expiry`).toBeLessThan(1_200)

          const readEditorState = () =>
            blankTextarea.evaluate(el => {
              const ta = el as HTMLTextAreaElement
              return {
                value: ta.value,
                focused: document.activeElement === ta,
                start: ta.selectionStart,
                end: ta.selectionEnd,
              }
            })
          expect(await readEditorState(), `${layout}: editor value/focus/selection after typing one key`).toEqual({
            value: 'x',
            focused: true,
            start: 1,
            end: 1,
          })

          // Wake with open draft -> brief neutral .unsaved without seconds, preserved value/focus/selection, expiry, no late green
          await resetSignTrace()
          await runCleanWake()
          await expect(unsavedSignLabel, `${layout}: wake with open draft shows visible .unsaved label`).toBeVisible({ timeout: 4_000 })
          await expect(unsavedSignLabel, `${layout}: wake with open draft text`).toHaveText('Found unsaved item changes', {
            timeout: 4_000,
          })
          await expect(page.locator('.sync-sign.unsaved .sync-sign-elapsed'), `${layout}: .unsaved shows no seconds`).toHaveCount(0)
          const unsavedBg = await page
            .locator('.sync-sign.unsaved')
            .evaluate(el => getComputedStyle(el).backgroundColor)
          const uRgb = unsavedBg.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/)
          expect(uRgb, `${layout}: .unsaved bar has numeric rgb`).not.toBeNull()
          expect(Math.abs(Number(uRgb![1]) - Number(uRgb![2])), `${layout}: .unsaved tint is neutral (R≈G)`).toBeLessThan(25)
          expect(Math.abs(Number(uRgb![2]) - Number(uRgb![3])), `${layout}: .unsaved tint is neutral (G≈B)`).toBeLessThan(25)

          expect(await readEditorState(), `${layout}: value/focus/selection preserved while .unsaved is visible`).toEqual({
            value: 'x',
            focused: true,
            start: 1,
            end: 1,
          })
          await expect(page.locator('.sync-sign'), `${layout}: .unsaved expires cleanly`).toHaveCount(0, { timeout: 5_000 })
          expect(await readEditorState(), `${layout}: value/focus/selection preserved after .unsaved expiry`).toEqual({
            value: 'x',
            focused: true,
            start: 1,
            end: 1,
          })

          const draftTrace = await readSignTrace()
          expect(draftTrace.greenTransitions, `${layout}: zero green transitions on wake with open draft`).toBe(0)
          expect(
            draftTrace.events.some(
              ev => ev !== null && ev.cls.split(' ').includes('unsaved') && ev.label === 'Found unsaved item changes' && ev.elapsed === '',
            ),
            `${layout}: observer recorded neutral .unsaved without seconds`,
          ).toBe(true)

          // Revert via real Backspace and verify zero late green
          await page.keyboard.press('Backspace')
          await expect(blankTextarea, `${layout}: Backspace reverts draft to empty`).toHaveValue('')
          await expect(page.locator('.sync-sign'), `${layout}: reverting open draft stays silent`).toHaveCount(0)
          expect(await readGreenCount(), `${layout}: zero late green after Backspace revert`).toBe(0)

          // Remove blank test item via server delete so Step 3 starts with zero open drafts
          await firestore().collection('items').doc(blankSavedId).delete()
          await expect
            .poll(
              () => page.evaluate(sid => !(window.__items as any[]).some(it => it.savedId === sid), blankSavedId),
              { timeout: 10_000 },
            )
            .toBe(true)
          await expect.poll(() => page.evaluate(() => window._server_current), { timeout: 10_000 }).toBe(true)
          await focusMindbox(page)
          await mindbox(page).fill('')
        }

        // 3. Controlled failure (permission-denied wake refusal) through dismissal -> red Sync check failed, fixed stack parent,
        //    zero green transitions, dismiss clears cleanly, and fresh clean wake earns green again
        await resetGreenCount()
        await page.evaluate(() => {
          ;(window as any).__e2e_defer_first = true
          ;(window as any).__e2e_first_deferred = false
        })
        await setVisibility(page, 'hidden')
        await setVisibility(page, 'visible', 30_000)
        await expect.poll(() => page.evaluate(() => (window as any).__e2e_first_deferred), { timeout: 5_000 }).toBe(true)
        await expect(waitSignLabel, `${layout}: deferred wake shows Waiting for sync… before failure`).toHaveText('Waiting for sync…', {
          timeout: 3_000,
        })
        await page.evaluate(() => void (window as any).__e2e_reject_first({ code: 'permission-denied' }))
        await expect(failedSign.locator('.sync-sign-label'), `${layout}: terminal wake refusal surfaces red Sync check failed`).toHaveText(
          'Sync check failed',
          { timeout: 5_000 },
        )
        const failInfo = await page.evaluate(() => {
          const el = document.querySelector<HTMLElement>('.sync-sign.failed')!
          const stack = el.parentElement as HTMLElement | null
          const r = el.getBoundingClientRect()
          return {
            bg: getComputedStyle(el).backgroundColor,
            stackFixed: stack?.classList.contains('top-status-stack') === true && getComputedStyle(stack).position === 'fixed',
            x: r.left + r.width / 2,
            y: r.top + r.height / 2,
          }
        })
        expect(failInfo.stackFixed, `${layout}: failed bar sits inside fixed .top-status-stack`).toBe(true)
        const fRgb = failInfo.bg.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/)
        expect(fRgb, `${layout}: failed bar has numeric rgb`).not.toBeNull()
        expect(Number(fRgb![1]), `${layout}: failed bar red dominates green`).toBeGreaterThan(Number(fRgb![2]) + 100)
        expect(await readGreenCount(), `${layout}: zero green transitions on controlled failure`).toBe(0)

        await page.mouse.click(failInfo.x, failInfo.y)
        await expect(page.locator('.sync-sign'), `${layout}: clicking failed bar dismisses it`).toHaveCount(0, { timeout: 5_000 })
        expect(await readGreenCount(), `${layout}: dismissal never promotes failed check to green`).toBe(0)

        // Fresh clean wake after dismissal earns one green and expires cleanly
        await runCleanWake()
        await expect(greenSignLabel, `${layout}: fresh clean wake after dismissed failure earns green`).toHaveText(
          /^Synced in (<1s|\d+[smh])$/,
          { timeout: 5_000 },
        )
        await expect(page.locator('.sync-sign'), `${layout}: post-recovery green expires cleanly`).toHaveCount(0, { timeout: 5_000 })
        expect(await readGreenCount(), `${layout}: one green transition on fresh check after dismissal`).toBe(1)

        // Retired green2 producer emits zero green1/green2 console warnings
        expect(
          warns.filter(l => l.startsWith('green1 ') || l.startsWith('green2 ')),
          `${layout}: zero retired green1/green2 lines emitted`,
        ).toEqual([])
        expect(pageErrors, `${browserName}/${layout}: zero pageerrors`).toEqual([])

        await page.evaluate(() => {
          ;(window as any).__e2e_sync_honest_obs?.disconnect?.()
        })
      } finally {
        await writeAck.stop().catch(() => {})
        await context.close()
      }
    }
  } finally {
    for (const id of createdIds) {
      await firestore().collection('items').doc(id).delete().catch(() => {
        refusedDeletes++
      })
    }
    for (const itemId of historyItemIds) {
      const snaps = await firestore().collection('history').where('item', '==', itemId).get().catch(() => null)
      if (snaps) {
        for (const docSnap of snaps.docs) {
          await docSnap.ref.delete().catch(() => {})
        }
      }
    }
  }
  expect(refusedDeletes, 'cleanup deletes accepted').toBe(0)
})

test('sync sign: keyboard dismiss with visible focus, press spanning tick vs escalation and expiry, and unmarked inset diagnostic exclusion across Body and Page layouts', async ({
  browser,
  browserName,
}) => {
  test.setTimeout(180_000)
  const secret = secretFor(ADMIN, 'sync-sign-look-secret')
  const { encryptWithSecret } = await import('../../src/crypto.js')
  const itemId = `e2e_sync_tap_${Date.now()}`
  const cipher = await encryptWithSecret(
    JSON.stringify({ time: Date.now(), attr: null, text: `#${itemId}\nSync sign tap & keyboard verification.` }),
    secret
  )
  await firestore().collection('items').doc(itemId).set({ user: ADMIN.uid, time: Date.now(), text: null, attr: null, cipher })
  let refusedDeletes = 0

  try {
    for (const layout of ['body', 'page'] as const) {
      const context = await browser.newContext({ viewport: { width: 1280, height: 720 }, deviceScaleFactor: 2 })
      const page = await context.newPage()
      let settling = false
      const pageErrors: string[] = []
      page.on('dialog', d => void (d.type() === 'beforeunload' ? d.accept() : d.dismiss()))
      page.on('pageerror', e => void (!isWebKitReloadAbort(browserName, () => settling, e) && pageErrors.push(e.message)))
      const listenRoute = (route: Route) => route.abort('internetdisconnected')
      let listenBlocked = false
      const setListenBlocked = async (block: boolean) => {
        if (block === listenBlocked) return
        listenBlocked = block
        if (block) await page.route(/Firestore\/Listen\/channel/, listenRoute)
        else await page.unroute(/Firestore\/Listen\/channel/, listenRoute)
      }
      const setOfflineState = async (offline: boolean) => {
        await context.setOffline(offline)
        const needSynthetic = await page.evaluate(wantOff => navigator.onLine === wantOff, offline)
        if (needSynthetic) {
          await page.evaluate(wantOff => {
            Object.defineProperty(navigator, 'onLine', { configurable: true, get: () => !wantOff })
            window.dispatchEvent(new Event(wantOff ? 'offline' : 'online'))
          }, offline)
        }
      }

      try {
        await installDeferredFirstInstanceRead(page)
        await page.addInitScript(
          ([sec, uid, prefKey, wantPage]) => {
            localStorage.setItem('mindpage_secret', sec)
            localStorage.setItem('mindpage_kdf', 'off')
            localStorage.setItem('mindpage_user', JSON.stringify({ uid }))
            if (wantPage) {
              localStorage.setItem(prefKey, JSON.stringify({ v: 1, hideTopEdge: false, hideModalBackdrop: false, attempt: null }))
            } else {
              localStorage.removeItem(prefKey)
            }
          },
          [secret, ADMIN.uid, SCROLLER_PREF_KEY, layout === 'page'] as const
        )
        settling = true
        await loadUser(page, ADMIN)
        await waitForApp(page)
        if (layout === 'page') {
          await page.reload()
          await waitForApp(page)
        }
        settling = false
        await expect.poll(() => page.evaluate(() => window._server_confirmed && window._server_current), { timeout: 20_000 }).toBe(true)
        expect(await page.evaluate(() => window._scroller_mode), `${layout}: window._scroller_mode`).toBe(layout)

        // 1. Keyboard activation (Enter and Space) with visible keyboard focus
        await setListenBlocked(true)
        await setOfflineState(true)
        const btn = page.getByRole('button', { name: 'Dismiss sync message' })
        await expect(btn, `${layout}: dismiss button visible`).toBeVisible({ timeout: 5_000 })
        // Enter keyboard focus modality with Tab, then focus the dismiss button and verify :focus-visible outline
        await page.keyboard.press('Tab')
        await btn.focus()
        await expect(btn, `${layout}: dismiss button focused`).toBeFocused()
        const focusLook = await btn.evaluate(el => {
          const cs = getComputedStyle(el)
          return {
            matchesFocusVisible: el.matches(':focus-visible'),
            outlineStyle: cs.outlineStyle,
            outlineWidth: parseFloat(cs.outlineWidth),
          }
        })
        expect(focusLook.matchesFocusVisible, `${layout}: keyboard focus matches :focus-visible`).toBe(true)
        expect(focusLook.outlineStyle, `${layout}: visible focus outline style`).not.toBe('none')
        expect(focusLook.outlineWidth, `${layout}: visible focus outline width`).toBeGreaterThanOrEqual(2)
        await page.keyboard.press('Enter')
        await expect(page.locator('.sync-sign'), `${layout}: Enter dismisses bar`).toHaveCount(0, { timeout: 5_000 })

        // Space dismisses Checking and does not type a space into MindBox
        await setOfflineState(false)
        await expect(btn, `${layout}: Checking reappears on online`).toBeVisible({ timeout: 5_000 })
        await page.keyboard.press('Tab')
        await btn.focus()
        await page.keyboard.press('Space')
        await expect(page.locator('.sync-sign'), `${layout}: Space dismisses Checking`).toHaveCount(0, { timeout: 5_000 })
        await expect(mindbox(page), `${layout}: Space on button did not type into MindBox`).toHaveValue('')

        // 2. Press spanning a tick (1s -> 2s) STILL dismisses Checking
        await setOfflineState(true)
        await expect(page.locator('.sync-sign.warn')).toBeVisible({ timeout: 4_000 })
        await setOfflineState(false)
        await expect(page.locator('.sync-sign.checking .sync-sign-elapsed')).toHaveText(' 1s', { timeout: 3_000 })
        const tickBox = (await page.locator('.sync-sign').boundingBox())!
        await page.mouse.move(tickBox.x + tickBox.width / 2, tickBox.y + tickBox.height / 2)
        await page.mouse.down()
        await expect(page.locator('.sync-sign.checking .sync-sign-elapsed'), `${layout}: tick fires during press`).toHaveText(
          ' 2s',
          { timeout: 2_500 }
        )
        await page.mouse.up()
        await expect(page.locator('.sync-sign'), `${layout}: press spanning a tick still dismisses`).toHaveCount(0, { timeout: 5_000 })

        // 3. Press spanning neutral -> yellow (3 s, same waiting message) DOES dismiss,
        //    and dismissing neutral survives 3 s yellow without reappearing
        await setOfflineState(true)
        await expect(page.locator('.sync-sign.warn')).toBeVisible({ timeout: 4_000 })
        await setOfflineState(false)
        await expect(page.locator('.sync-sign.checking .sync-sign-elapsed')).toHaveText(' 2s', { timeout: 3_500 })
        const escBox = (await page.locator('.sync-sign').boundingBox())!
        await page.mouse.move(escBox.x + escBox.width / 2, escBox.y + escBox.height / 2)
        await page.mouse.down()
        await expect(
          page.locator('.sync-sign.warn:not(.checking):not(.rejected):not(.failed) .sync-sign-label'),
          `${layout}: turns yellow during press`
        ).toHaveText('Waiting for sync…', { timeout: 3_500 })
        await page.mouse.up()
        await expect(page.locator('.sync-sign'), `${layout}: press spanning neutral -> yellow still dismisses`).toHaveCount(0, {
          timeout: 5_000,
        })

        // 3b. Dismiss neutral waiting on a deferred wake -> stays dismissed past 3 s yellow -> surfaces ONCE on orange rejection
        await setListenBlocked(false)
        await expect
          .poll(() => page.evaluate(() => window._server_confirmed === true && window._server_current === true), { timeout: 20_000 })
          .toBe(true)
        await page.evaluate(() => {
          ;(window as any).__e2e_defer_first = true
          ;(window as any).__e2e_first_deferred = false
        })
        await setVisibility(page, 'hidden')
        await setVisibility(page, 'visible', 30_000)
        await expect.poll(() => page.evaluate(() => (window as any).__e2e_first_deferred), { timeout: 5_000 }).toBe(true)
        await expect(page.locator('.sync-sign.checking:not(.warn):not(.rejected):not(.failed)')).toBeVisible({ timeout: 2_500 })
        const dismBox = (await page.locator('.sync-sign').boundingBox())!
        await page.mouse.click(dismBox.x + dismBox.width / 2, dismBox.y + dismBox.height / 2)
        await expect(page.locator('.sync-sign'), `${layout}: neutral waiting dismissed`).toHaveCount(0, { timeout: 5_000 })
        await page.waitForTimeout(3_100)
        await expect(page.locator('.sync-sign'), `${layout}: dismissed waiting stays hidden past 3 s yellow`).toHaveCount(0)
        await page.evaluate(() => void (window as any).__e2e_reject_first({ code: 'unavailable' }))
        const orangeBackLabel = page.locator('.sync-sign.rejected:not(.warn):not(.checking):not(.failed) .sync-sign-label')
        await expect(orangeBackLabel, `${layout}: orange rejection brings dismissed bar back (visible)`).toBeVisible({ timeout: 5_000 })
        await expect(
          orangeBackLabel,
          `${layout}: orange rejection brings dismissed bar back`
        ).toHaveText('Sync check unsuccessful', { timeout: 5_000 })
        await expect(page.locator('.sync-sign.rejected .sync-sign-elapsed')).toHaveText(/^ \d+s$/)
        await page.mouse.click(dismBox.x + dismBox.width / 2, dismBox.y + dismBox.height / 2)
        await expect(page.locator('.sync-sign')).toHaveCount(0, { timeout: 5_000 })

        // 3c. Press spanning waiting -> orange rejection over covered Clear:
        // must NOT dismiss replacement orange bar AND must NOT reach Clear/editor
        await page.evaluate(isPage => {
          const scroller = isPage ? document.documentElement : document.body
          const header = document.querySelector<HTMLElement>('.header')
          scroller.scrollTop = header ? Math.round(header.getBoundingClientRect().top + scroller.scrollTop) : 0
        }, layout === 'page')
        const edBox = (await page.locator('.header .editor').first().boundingBox())!
        await page.mouse.click(edBox.x + edBox.width / 2, edBox.y + Math.min(edBox.height - 6, 40))
        await expect(mindbox(page), `${layout}: MindBox focused for rejection press check`).toBeFocused()
        await mindbox(page).fill('')
        await page.keyboard.type('keep draft')
        await expect(mindbox(page)).toHaveValue('keep draft')
        await page.evaluate(() => {
          const ta = document.getElementById('textarea-mindbox') as HTMLTextAreaElement
          ta.setSelectionRange(0, 4)
          ;(window as any).__e2e_defer_first = true
          ;(window as any).__e2e_first_deferred = false
        })
        await setVisibility(page, 'hidden')
        await setVisibility(page, 'visible', 30_000)
        await expect.poll(() => page.evaluate(() => (window as any).__e2e_first_deferred), { timeout: 5_000 }).toBe(true)
        await expect(page.locator('.sync-sign.checking:not(.warn):not(.rejected):not(.failed)')).toBeVisible({ timeout: 2_500 })
        const clearPt = await page.evaluate(() => {
          const bar = document.querySelector<HTMLElement>('.sync-sign')!.getBoundingClientRect()
          const cl = document.querySelector<HTMLElement>('.header .editor .buttons .button.clear')!.getBoundingClientRect()
          return { x: cl.left + cl.width / 2, y: Math.max(4, Math.min(bar.bottom - 4, cl.bottom - 8)) }
        })
        await page.mouse.move(clearPt.x, clearPt.y)
        await page.mouse.down()
        await page.evaluate(() => void (window as any).__e2e_reject_first({ code: 'unavailable' }))
        const orangePressLabel = page.locator('.sync-sign.rejected:not(.warn):not(.checking):not(.failed) .sync-sign-label')
        await expect(orangePressLabel, `${layout}: rejects to orange during press (visible)`).toBeVisible({ timeout: 3_500 })
        await expect(
          orangePressLabel,
          `${layout}: rejects to orange during press`
        ).toHaveText('Sync check unsuccessful', { timeout: 3_500 })
        await page.mouse.up()
        await page.waitForTimeout(200)
        await expect(
          page.locator('.sync-sign.rejected .sync-sign-label'),
          `${layout}: press started on neutral waiting does NOT dismiss replacement orange bar`
        ).toHaveText('Sync check unsuccessful')
        await expect(mindbox(page), `${layout}: press spanning rejection did not clear draft`).toHaveValue('keep draft')

        // 3d. Press spanning waiting -> red terminal failure (permission-denied) over covered Clear:
        // must NOT dismiss replacement red bar AND must NOT reach Clear/editor; a fresh tap then dismisses red
        await page.mouse.click(dismBox.x + dismBox.width / 2, dismBox.y + dismBox.height / 2)
        await expect(page.locator('.sync-sign'), `${layout}: fresh tap dismisses orange before red press check`).toHaveCount(0, {
          timeout: 5_000,
        })
        await page.evaluate(() => {
          ;(window as any).__e2e_defer_first = true
          ;(window as any).__e2e_first_deferred = false
        })
        await setVisibility(page, 'hidden')
        await setVisibility(page, 'visible', 30_000)
        await expect.poll(() => page.evaluate(() => (window as any).__e2e_first_deferred), { timeout: 5_000 }).toBe(true)
        await expect(page.locator('.sync-sign.checking:not(.warn):not(.rejected):not(.failed)')).toBeVisible({ timeout: 2_500 })
        await page.mouse.move(clearPt.x, clearPt.y)
        await page.mouse.down()
        await page.evaluate(() => void (window as any).__e2e_reject_first({ code: 'permission-denied' }))
        await expect(
          page.locator('.sync-sign.failed:not(.warn):not(.checking):not(.rejected) .sync-sign-label'),
          `${layout}: rejects to red Sync check failed during press`
        ).toHaveText('Sync check failed', { timeout: 3_500 })
        await page.mouse.up()
        await expect(
          page.locator('.sync-sign.failed .sync-sign-label'),
          `${layout}: press started on neutral waiting does NOT dismiss replacement red bar`
        ).toHaveText('Sync check failed')
        await expect(mindbox(page), `${layout}: press spanning terminal failure did not clear draft`).toHaveValue('keep draft')
        await page.mouse.click(dismBox.x + dismBox.width / 2, dismBox.y + dismBox.height / 2)
        await expect(page.locator('.sync-sign'), `${layout}: fresh tap dismisses red Sync check failed`).toHaveCount(0, {
          timeout: 5_000,
        })

        // 4. Press spanning green expiry over covered Clear must NOT reach Clear/editor
        await setVisibility(page, 'hidden')
        await setVisibility(page, 'visible', 30_000)
        await expect(page.locator('.sync-sign.checked'), `${layout}: green visible before expiry press`).toBeVisible({ timeout: 10_000 })
        await page.mouse.move(clearPt.x, clearPt.y)
        await page.mouse.down()
        await expect(page.locator('.sync-sign'), `${layout}: green expires while pointer held down`).toHaveCount(0, { timeout: 5_000 })
        await page.mouse.up()
        await page.waitForTimeout(150)
        await expect(mindbox(page), `${layout}: press spanning green expiry did not clear draft`).toHaveValue('keep draft')

        expect(pageErrors, `${browserName}/${layout}: zero pageerrors`).toEqual([])
      } finally {
        await setListenBlocked(false).catch(() => {})
        await context.setOffline(false).catch(() => {})
        await context.close()
      }
    }

    // 5. Unmarked top-inset diagnostic exclusion (Chromium with CDP safe-area inset + real /t/ unmarked translucent boot)
    if (browserName === 'chromium') {
      const context = await browser.newContext({
        viewport: { width: 390, height: 844 },
        deviceScaleFactor: 2,
        isMobile: true,
        hasTouch: true,
        userAgent: SYNC_SIGN_PHONE_UA,
      })
      await context.grantPermissions(['local-network-access'])
      const page = await context.newPage()
      const cdp = await context.newCDPSession(page)
      const pageErrors: string[] = []
      page.on('dialog', d => void (d.type() === 'beforeunload' ? d.accept() : d.dismiss()))
      page.on('pageerror', e => pageErrors.push(e.message))
      try {
        await page.addInitScript(
          ([sec, uid]) => {
            localStorage.setItem('mindpage_secret', sec)
            localStorage.setItem('mindpage_kdf', 'off')
            localStorage.setItem('mindpage_user', JSON.stringify({ uid }))
            Object.defineProperty(navigator, 'standalone', { configurable: true, get: () => true })
          },
          [secret, ADMIN.uid] as const
        )
        await loadUser(page, ADMIN)
        await waitForApp(page)
        await page.goto('/t/')
        await waitForApp(page)
        await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: { top: 59, left: 0, right: 0, bottom: 0 } })
        await expect
          .poll(
            () =>
              page.evaluate(() => ({
                translucent: document.documentElement.dataset.translucent,
                marked: document.documentElement.hasAttribute('data-mindpage-edges'),
                veilH: Math.round(document.querySelector<HTMLElement>('.top-veil')?.getBoundingClientRect().height ?? 0),
              })),
            { timeout: 10_000 }
          )
          .toEqual({ translucent: 'active', marked: false, veilH: 59 })

        // Show Offline, tap inside the 59 px top inset -> dismisses bar, does NOT open diagnostic modal or spend the one-time notice
        await context.setOffline(true)
        await expect(page.locator('.sync-sign.warn')).toBeVisible({ timeout: 5_000 })
        await page.touchscreen.tap(195, 24)
        await expect(page.locator('.sync-sign'), 'inset tap dismisses bar').toHaveCount(0, { timeout: 5_000 })
        await page.waitForTimeout(200)
        await expect(page.locator('.background.visible'), 'bar tap inside top inset does not trigger inset diagnostic').toHaveCount(0)

        // Second tap at the same inset point with bar gone DOES trigger the one-time diagnostic (proving it was not spent)
        await page.touchscreen.tap(195, 24)
        await expect(page.locator('.background.visible .modal'), 'diagnostic still fires once bar is gone').toContainText(
          "a tap was received in the status bar's strip, 24 px from the top",
          { timeout: 5_000 }
        )
        expect(pageErrors, 'chromium/inset-diag: zero pageerrors').toEqual([])
      } finally {
        await context.setOffline(false).catch(() => {})
        await context.close()
      }
    }
  } finally {
    await firestore().collection('items').doc(itemId).delete().catch(() => {
      refusedDeletes++
    })
  }
  expect(refusedDeletes, 'tap-row cleanup delete accepted').toBe(0)
})

test('early _warn_diagnostic parser stub hands off to the locked route hook and encrypted console record', async ({ page, context, browserName }) => {
  const { decryptWithSecret } = await import('../../src/crypto.js')
  type DecryptedLine = { time: number; level: string; item: string | null; text: string }

  const earlyLines = [
    'wkstop1 at=1001 seq=1',
    'wkstop1 at=1002 seq=2',
    'wkstop1 at=1003 seq=3',
    'wkstop1 at=1004 ' + 'a'.repeat(184),
  ]
  const invalidPrefixLine = 'early non-wkstop diagnostic'
  const overlongLine = 'wkstop1 at=1000 ' + 'x'.repeat(185)
  const excessLine = 'wkstop1 at=1005 seq=5'
  const staleLine = 'wkstop1 at=1006 stale'
  const lateLine = 'late generic diagnostic after boot'
  expect(earlyLines[3].length, '4th early line hits exact 200-char bound').toBe(200)
  expect(overlongLine.length, 'overlong early line is 201 chars').toBe(201)

  const emulatorHost = process.env.FIRESTORE_EMULATOR_HOST ?? '127.0.0.1:8080'
  let reloading = false
  const pageErrors: string[] = []
  const isWebKitAbort = (err: Error) =>
    browserName === 'webkit' &&
    reloading &&
    (err.message.startsWith(`/${emulatorHost}/google.firestore.v1.Firestore/`) ||
      err.message.startsWith(`Fetch API cannot load http://${emulatorHost}/google.firestore.v1.Firestore/`)) &&
    /\/(Listen|Write)\/channel\?.* due to access control checks\.$/.test(err.message)
  page.on('pageerror', err => void (!isWebKitAbort(err) && pageErrors.push(err.message)))

  const injectedCalls = [invalidPrefixLine, overlongLine, ...earlyLines, excessLine]
  const injectedScript = `<script>(() => {
    const desc = Object.getOwnPropertyDescriptor(window, '_warn_diagnostic')
    const lines = ${JSON.stringify(injectedCalls)}
    const dispatch = line => { try{if(typeof window._warn_diagnostic==='function'){var r=window._warn_diagnostic(line);if(r&&typeof r.catch==='function')r.catch(function(){});}}catch(_){}return true; }
    const results = lines.map(dispatch)
    window.__e2e_old_stub = desc && desc.value
    window.__e2e_early_diag = {
      readyState: document.readyState,
      hasUserProp: Object.getOwnPropertyDescriptor(window, '_user') !== undefined,
      stubDesc: desc ? {
        hasValue: typeof desc.value === 'function',
        hasTake: typeof desc.value?.take === 'function',
        writable: desc.writable,
        configurable: desc.configurable,
        enumerable: desc.enumerable,
      } : null,
      results,
    }
  })()</script>`

  let interceptReload = false
  let injectedDoc = false
  let sapperFound = false

  try {
    const waitClean = async () => {
      await expect
        .poll(
          () => page.evaluate(() => window.__hiddenAuthoritative && window.__items.every(i => i.savedId && !i.saving)),
          { timeout: 15_000 }
        )
        .toBe(true)
      await page.evaluate(() =>
        Promise.race([
          window.firebase.firestore.waitForPendingWrites(window.firebase.firestore.getFirestore(window.firebase)),
          new Promise((_, reject) => setTimeout(() => reject(new Error('timed out waiting for startup writes')), 10_000)),
        ])
      )
    }

    reloading = true
    await loadReturning(page)
    reloading = false
    const firstInstanceId = await instanceRecorded(page)
    await waitClean()

    if (browserName === 'chromium') await context.grantPermissions(['local-network-access'])
    await page.addInitScript(() => {
      Object.defineProperty(window, 'webkit', {
        value: { messageHandlers: { mindPageAuthV1: { postMessage: () => Promise.resolve({ error: 'cancelled' }) } } },
        configurable: true,
      })
    })
    await page.route('**/*', async route => {
      const req = route.request()
      const u = new URL(req.url())
      if (interceptReload && req.resourceType() === 'document' && u.pathname === '/' && u.search === '') {
        interceptReload = false
        const res = await route.fetch()
        const raw = await res.text()
        sapperFound = raw.includes('<div id="sapper"')
        const body = raw
          .replace(/<html(?=[\s>])/, '<html data-mindpage-edges')
          .replace('<div id="sapper"', `${injectedScript}<div id="sapper"`)
        injectedDoc = true
        await route.fulfill({ response: res, body })
        return
      }
      await route.fallback()
    })

    interceptReload = true
    reloading = true
    await page.reload()
    await waitForApp(page)
    reloading = false

    const secondInstanceId = await instanceRecorded(page)
    expect(secondInstanceId, 'signed-in reload creates a new instance').not.toBe(firstInstanceId)
    await waitClean()

    expect(injectedDoc && sapperFound, 'reload response marked and early script injected before #sapper').toBe(true)
    expect(await page.evaluate(() => window._scroller_mode), 'runs in Body layout').toBe('body')

    const earlyProbe = await page.evaluate(() => (window as any).__e2e_early_diag)
    expect(earlyProbe, 'calls ran while HTML was parsing and before route installed _user').toEqual({
      readyState: 'loading',
      hasUserProp: false,
      stubDesc: { hasValue: true, hasTake: true, writable: false, configurable: true, enumerable: false },
      results: injectedCalls.map(() => true),
    })

    const postHook = await page.evaluate(stale => {
      const d = Object.getOwnPropertyDescriptor(window, '_warn_diagnostic')
      const oldStub = (window as any).__e2e_old_stub
      oldStub?.(stale)
      const secondTake = typeof oldStub?.take === 'function' ? oldStub.take() : 'missing'
      return {
        fn: typeof d?.value === 'function',
        replaced: d?.value !== oldStub,
        hasTake: typeof (d?.value as any)?.take !== 'undefined',
        writable: d?.writable,
        configurable: d?.configurable,
        enumerable: d?.enumerable,
        secondTake,
      }
    }, staleLine)
    expect(postHook, 'real hook replaced stub, locked all flags, and detached old stub reference').toEqual({
      fn: true,
      replaced: true,
      hasTake: false,
      writable: false,
      configurable: false,
      enumerable: false,
      secondTake: [],
    })

    await page.evaluate(line => window._warn_diagnostic?.(line), lateLine)

    const deviceTag = 'wkstop-hook-stub-e2e'
    await page.evaluate(tag => {
      localStorage.setItem('mindpage_device_name', tag)
      window.dispatchEvent(new Event('storage'))
    }, deviceTag)
    await expect.poll(async () => (await instanceRecord(secondInstanceId)).device_name ?? null, { timeout: 15_000 }).toBe(deviceTag)
    await page.evaluate(() =>
      Promise.race([
        window.firebase.firestore.waitForPendingWrites(window.firebase.firestore.getFirestore(window.firebase)),
        new Promise((_, reject) => setTimeout(() => reject(new Error('timed out waiting for wkstop-hook-stub-e2e')), 10_000)),
      ])
    )

    const rec = await instanceRecord(secondInstanceId)
    expect(typeof rec.console, 'new instance record carries encrypted console').toBe('string')
    const lines = JSON.parse(await decryptWithSecret(rec.console, secretFor(ALICE, PHRASE))) as DecryptedLine[]
    const tracked = new Set([...earlyLines, invalidPrefixLine, overlongLine, excessLine, staleLine, lateLine])
    const matched = lines
      .filter(l => tracked.has(l.text) || l.text.startsWith('wkstop1 '))
      .map(l => ({ level: l.level, item: l.item, text: l.text }))
    expect(matched, 'new instance console record keeps exact ordered early lines and late generic call').toEqual([
      ...earlyLines.map(text => ({ level: 'warn', item: null, text })),
      { level: 'warn', item: null, text: lateLine },
    ])
    expect(pageErrors, 'no unexpected pageerror').toEqual([])
  } finally {
    await page.unroute('**/*').catch(() => {})
    await page.evaluate(() => {
      localStorage.removeItem('mindpage_device_name')
      delete (window as any).__e2e_early_diag
      delete (window as any).__e2e_old_stub
    }).catch(() => {})
  }
})

test('wake trial: owner shell and iPhone web single-pass Listen GET 400 recovery with held write, changed reply, off controls, failed replacement, hidden confirmation, and peer safety (Body and Page)', async ({
  browser,
  browserName,
}) => {
  test.setTimeout(360_000)
  const secret = secretFor(ADMIN, 'sync-sign-look-secret')
  const { decryptWithSecret, encryptWithSecret } = await import('../../src/crypto.js')
  const emulatorHost = process.env.FIRESTORE_EMULATOR_HOST ?? '127.0.0.1:8080'
  const projectId = laneProjectId()
  const oneByOnePng = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII',
    'base64'
  )

  const writeOwnerItem = async (id: string, textBody: string) => {
    const time = Date.now()
    const cipher = await encryptWithSecret(JSON.stringify({ time, attr: null, text: textBody }), secret)
    await firestore().collection('items').doc(id).set({ user: ADMIN.uid, time, text: null, attr: null, cipher })
  }
  const serverText = async (id: string) => {
    const snap = await firestore().doc(`items/${id}`).get()
    expect(snap.exists, `item ${id} exists on server`).toBe(true)
    return JSON.parse(await decryptWithSecret(snap.data()!.cipher, secret)).text as string
  }
  const runMindboxCmd = async (page: Page, cmd: string, via: 'create' | 'toolbar' = 'create') => {
    const signBtn = page.locator('.sync-sign .sync-sign-dismiss')
    if (await signBtn.isVisible().catch(() => false)) {
      await signBtn.click().catch(() => {})
      await expect(page.locator('.sync-sign')).toHaveCount(0, { timeout: 5_000 })
    }
    if ((await page.evaluate(() => document.activeElement?.id)) !== 'textarea-mindbox') {
      await focusMindbox(page)
    }
    await mindbox(page).fill(cmd)
    if (via === 'toolbar') {
      // Exact synthetic Shift+Enter sequence sent by key_buttons.js Create/Done toolbar
      await page.evaluate(() => {
        const ta = document.getElementById('textarea-mindbox')!
        for (const [type, init] of [
          ['keydown', { key: 'Shift', code: 'ShiftLeft', shiftKey: true, bubbles: true, cancelable: true, composed: true }],
          ['keydown', { key: 'Enter', code: 'Enter', shiftKey: true, bubbles: true, cancelable: true, composed: true }],
          ['keyup', { key: 'Enter', code: 'Enter', shiftKey: true, bubbles: true, cancelable: true, composed: true }],
          ['keyup', { key: 'Shift', code: 'ShiftLeft', shiftKey: false, bubbles: true, cancelable: true, composed: true }],
        ] as const) {
          ta.dispatchEvent(new KeyboardEvent(type, init))
        }
      })
    } else {
      await page.locator('.header-container .button.create').click()
    }
    const modal = page.locator('.background.visible .modal')
    await expect(modal, `${cmd}: modal opens`).toBeVisible({ timeout: 10_000 })
    const msg = (await modal.innerText()).trim()
    await page.keyboard.press('Escape')
    await expect(page.locator('.background.visible'), `${cmd}: modal closes`).toBeHidden({ timeout: 10_000 })
    return msg
  }

  const createdIds: string[] = []
  let cleanupRefusals = 0

  const cases: readonly {
    label: string
    mode: 'shell' | 'web'
    standalone: boolean
    layout: 'body' | 'page'
  }[] = [
    { label: 'shell/body', mode: 'shell', standalone: false, layout: 'body' },
    { label: 'shell/page', mode: 'shell', standalone: false, layout: 'page' },
    { label: 'web-ordinary/body', mode: 'web', standalone: false, layout: 'body' },
    { label: 'web-standalone/page', mode: 'web', standalone: true, layout: 'page' },
  ]

  try {
    for (const c of cases) {
      const { layout, mode, standalone } = c
      const tagPrefix = c.label
      const suffix = `${c.label.replace(/[^a-z0-9]+/gi, '_')}_${Date.now()}`
      const itemId = `e2e_wt_write_${suffix}`
      const replyId = `e2e_wt_reply_${suffix}`
      const hiddenOwnerId = `e2e_wt_hidden_${suffix}`
      const peerItemId = `e2e_wt_peer_${suffix}`
      const LABEL = `#${itemId}`
      const REPLY_LABEL = `#${replyId}`
      const HIDDEN_LABEL = `#${hiddenOwnerId}`
      const PEER_LABEL = `#${peerItemId}`
      const HIDDEN_STORE = `global_store_${hiddenOwnerId}`
      const INITIAL = `${LABEL}\ninitial`
      const X = `${LABEL}\nclient edit X`
      const Y = `${LABEL}\nother writer edit Y`
      const REPLY_V1_LINE = 'reply v1'
      const REPLY_V2_LINE = 'reply v2 arrived'
      const REPLY_V1 = `${REPLY_LABEL} #_pin\n${REPLY_V1_LINE}`
      const REPLY_V2 = `${REPLY_LABEL} #_pin\n${REPLY_V2_LINE}`
      const REPLY_V3 = `${REPLY_LABEL} #_pin\nreply v3 after recovery`
      const HIDDEN_TEXT = `${HIDDEN_LABEL}\nhidden store owner`
      const PEER_V1 = `${PEER_LABEL}\npeer v1`
      const PEER_SEC = `${PEER_LABEL}\npeer v1b secondary wake`
      const PEER_HEALTHY = `${PEER_LABEL}\npeer v1c healthy primary`
      const PEER_V2 = `${PEER_LABEL}\npeer v2 saved`

      await writeOwnerItem(itemId, INITIAL)
      await writeOwnerItem(replyId, REPLY_V1)
      await writeOwnerItem(hiddenOwnerId, HIDDEN_TEXT)
      await writeOwnerItem(peerItemId, PEER_V1)
      createdIds.push(itemId, replyId, hiddenOwnerId, peerItemId)

      const context = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2 })
      const externalPings: string[] = []
      const unexpectedExternal: string[] = []
      await context.route(/^https?:\/\/(?!(?:[\w-]+\.)*localhost|127\.0\.0\.1)/, route => {
        const req = route.request()
        const url = req.url()
        if (/^https?:\/\/www\.google\.com\/images\/cleardot\.gif(?:\?|$)/.test(url)) {
          externalPings.push(url)
          if (mode === 'web') return route.abort()
          return route.fulfill({ status: 200, contentType: 'image/png', body: oneByOnePng })
        }
        if (req.resourceType() === 'image') {
          return route.fulfill({ status: 200, contentType: 'image/png', body: oneByOnePng })
        }
        if (url.startsWith('https://fonts.googleapis.com/')) {
          return route.fulfill({ status: 200, contentType: 'text/css', body: '' })
        }
        if (url.startsWith('https://apis.google.com/js/api.js')) {
          return route.abort()
        }
        unexpectedExternal.push(`${req.method()} ${url}`)
        return route.abort()
      })

      await context.addInitScript(
        ([sec, uid, prefKey, wantPage, isShell, isStandalone]) => {
          Object.defineProperty(navigator, 'platform', { get: () => 'iPhone', configurable: true })
          Object.defineProperty(navigator, 'standalone', { get: () => isStandalone, configurable: true })
          if (isShell) {
            Object.defineProperty(window, 'webkit', {
              value: { messageHandlers: { mindPageAuthV1: { postMessage: () => Promise.resolve({ error: 'cancelled' }) } } },
              configurable: true,
            })
          }
          localStorage.setItem('mindpage_secret', sec)
          localStorage.setItem('mindpage_kdf', 'off')
          localStorage.setItem('mindpage_user', JSON.stringify({ uid }))
          if (wantPage) {
            localStorage.setItem(prefKey, JSON.stringify({ v: 1, hideTopEdge: false, hideModalBackdrop: false, attempt: null }))
          } else {
            localStorage.removeItem(prefKey)
          }
        },
        [secret, ADMIN.uid, SCROLLER_PREF_KEY, layout === 'page', mode === 'shell', standalone] as const
      )

      const page = await context.newPage()
      let settling = false
      let allowFailedReplacement503 = false
      const pageErrors: string[] = []
      const jsConsoleErrors: string[] = []
      const unexpectedResourceErrors: string[] = []
      const attachLogChecks = (p: Page, tag: string) => {
        p.on('dialog', d => void (d.type() === 'beforeunload' ? d.accept() : d.dismiss()))
        p.on('pageerror', e => void (!isWebKitReloadAbort(browserName, () => settling, e) && pageErrors.push(`${tag}: ${e.message}`)))
        p.on('console', msg => {
          if (msg.type() !== 'error') return
          const loc = msg.location()
          if (msg.args().length > 0) {
            if (allowFailedReplacement503 && msg.text().includes(`persisting hidden item '${HIDDEN_STORE}' failed:`)) {
              return
            }
            jsConsoleErrors.push(`${tag}: ${msg.text()}`)
            return
          }
          if (isEmulatorChannel400({ text: msg.text(), location: loc, argsCount: 0 }, { emulatorHost, projectId })) return
          if (
            msg.text().includes('status of 400') &&
            loc.url.startsWith(`http://${emulatorHost}/google.firestore.v1.Firestore/`) &&
            loc.url.includes('RID=rpc')
          ) {
            return
          }
          if (
            allowFailedReplacement503 &&
            msg.text().includes('503') &&
            loc.url.startsWith(`http://${emulatorHost}/google.firestore.v1.Firestore/Listen/channel`)
          ) {
            return
          }
          if (
            mode === 'web' &&
            /^https?:\/\/www\.google\.com\/images\/cleardot\.gif(?:\?|$)/.test(loc.url) &&
            msg.text().startsWith('Failed to load resource')
          ) {
            return
          }
          if (browserName === 'webkit' && msg.text().startsWith('Failed to preconnect to https://fonts.gstatic.com/')) {
            return
          }
          unexpectedResourceErrors.push(`${tag}: ${loc.url ? `${msg.text()} (${loc.url})` : msg.text()}`)
        })
      }
      attachLogChecks(page, 'p1')
      let p1ListenReqs = 0
      let p2ListenReqs = 0
      page.on('request', req => {
        if (req.url().includes('/google.firestore.v1.Firestore/Listen/channel')) p1ListenReqs++
      })

      const cut = await installSilentCut(page, { proxyFresh: true })
      const writeAck = await installWriteAckHold(page, itemId, true)

      let page2: Page | null = null
      try {
        settling = true
        await loadUser(page, ADMIN)
        await waitForApp(page)
        if (layout === 'page') {
          await page.reload()
          await waitForApp(page)
        }
        settling = false
        await expect.poll(() => page.evaluate(l => window._item(l, true)?.text ?? '', LABEL), { timeout: 15_000 }).toBe(INITIAL)
        await expect.poll(() => page.evaluate(l => window._item(l, true)?.text ?? '', REPLY_LABEL), { timeout: 15_000 }).toBe(REPLY_V1)
        await waitForStartupSettled(page)
        expect(await page.evaluate(() => window._scroller_mode), `${tagPrefix}: p1 window._scroller_mode`).toBe(layout)
        if (mode === 'shell') {
          expect(
            await page.evaluate(() => ({
              platform: navigator.platform,
              standalone: (navigator as { standalone?: unknown }).standalone,
              hasAuth: !!(window as unknown as { webkit?: { messageHandlers?: { mindPageAuthV1?: unknown } } }).webkit?.messageHandlers?.mindPageAuthV1,
              hasPush: !!(window as unknown as { webkit?: { messageHandlers?: { mindPagePushV1?: unknown; mindPagePushV2?: unknown } } }).webkit?.messageHandlers?.mindPagePushV1,
            })),
            `${tagPrefix}: owner shell context with standalone=false, auth handler present, and no push bridge`
          ).toEqual({ platform: 'iPhone', standalone: false, hasAuth: true, hasPush: false })
        } else {
          expect(
            await page.evaluate(() => ({
              platform: navigator.platform,
              standalone: (navigator as { standalone?: unknown }).standalone,
              hasAuth: !!(window as unknown as { webkit?: { messageHandlers?: { mindPageAuthV1?: unknown } } }).webkit?.messageHandlers?.mindPageAuthV1,
            })),
            `${tagPrefix}: owner iPhone web context with auth handler absent`
          ).toEqual({ platform: 'iPhone', standalone, hasAuth: false })
        }

        // Peer window in same context (shared multi-tab connection, w=2)
        page2 = await context.newPage()
        attachLogChecks(page2, 'p2')
        page2.on('request', req => {
          if (req.url().includes('/google.firestore.v1.Firestore/Listen/channel')) p2ListenReqs++
        })
        settling = true
        await page2.goto('/')
        await waitForApp(page2)
        settling = false
        await expect.poll(() => page2!.evaluate(l => window._item(l, true)?.text ?? '', REPLY_LABEL), { timeout: 15_000 }).toBe(REPLY_V1)
        await expect.poll(() => page2!.evaluate(l => window._item(l, true)?.text ?? '', PEER_LABEL), { timeout: 15_000 }).toBe(PEER_V1)
        expect(await page2.evaluate(() => window._scroller_mode), `${tagPrefix}: p2 window._scroller_mode`).toBe(layout)
        if (mode === 'web') {
          expect(
            await page2.evaluate(() => ({
              platform: navigator.platform,
              standalone: (navigator as { standalone?: unknown }).standalone,
              hasAuth: !!(window as unknown as { webkit?: { messageHandlers?: { mindPageAuthV1?: unknown } } }).webkit?.messageHandlers?.mindPageAuthV1,
            })),
            `${tagPrefix}: p2 iPhone web context with auth handler absent`
          ).toEqual({ platform: 'iPhone', standalone, hasAuth: false })
        }

        const beforeInit = await page.evaluate(() => window._init_time)
        const beforeInit2 = await page2.evaluate(() => window._init_time)
        for (const p of [page, page2]) {
          await p.evaluate(() => {
            ;(window as unknown as { __e2e_online_dispatches?: number }).__e2e_online_dispatches = 0
            window.addEventListener('online', () => {
              const w = window as unknown as { __e2e_online_dispatches?: number }
              w.__e2e_online_dispatches = (w.__e2e_online_dispatches ?? 0) + 1
            })
          })
        }

        // Phase A: Check BOTH initial statuses before any return (both default ON with no `on` command),
        // observe which page actually holds the Listen feed (p1 primary, p2 secondary), wake the enabled
        // secondary alone while p1 holds the feed, then switch p2 off and exercise a healthy primary return.
        await expect.poll(() => cut.stats().hasActiveGet, { timeout: 10_000 }).toBe(true)
        expect(p1ListenReqs, `${tagPrefix}: p1 (primary) sends Listen traffic`).toBeGreaterThan(0)
        expect(p2ListenReqs, `${tagPrefix}: p2 (secondary) sends zero local Listen traffic`).toBe(0)

        const statusDefault = await runMindboxCmd(page, '/_wake_trial status')
        expect(statusDefault, `${tagPrefix}: primary defaults ON with no result`).toBe(
          'Wake trial: on. Last armed wake: none.'
        )
        await expect(mindbox(page), `${tagPrefix}: MindBox cleared after status`).toHaveValue('')
        expect(
          await page2.evaluate(() => window._create('/_wake_trial status', { command: true, return_alerts: true })),
          `${tagPrefix}: secondary defaults ON with no result`
        ).toBe('Wake trial: on. Last armed wake: none.')

        // Boundary 2a: Wake enabled secondary (p2) alone while primary (p1) holds the Listen feed
        const secHandshakesBefore = cut.stats().handshakes
        const secSidBefore = cut.stats().currentSid
        const secPingsBefore = externalPings.length
        const secWakeBefore2 = await page2.evaluate(() => window._wake_nudge?.time ?? 0)
        await setVisibility(page2, 'hidden')
        await writeOwnerItem(peerItemId, PEER_SEC)
        await setVisibility(page2, 'visible', 180_000)
        await expect
          .poll(
            () =>
              page2!.evaluate(prev => {
                const n = window._wake_nudge
                if (!n || n.time <= prev) return null
                if (n.outcome === 'ok') return 'ok'
                const m = window._wake_nudge_measure
                return m && m.time === n.time ? (m.late?.outcome ?? null) : null
              }, secWakeBefore2),
            { timeout: 10_000 }
          )
          .toBe('ok')
        await expect.poll(() => page2!.evaluate(l => window._item(l, true)?.text ?? '', PEER_LABEL), { timeout: 10_000 }).toBe(PEER_SEC)
        await expect.poll(() => page.evaluate(l => window._item(l, true)?.text ?? '', PEER_LABEL), { timeout: 10_000 }).toBe(PEER_SEC)
        expect(p2ListenReqs, `${tagPrefix}: secondary wake sent zero local Listen requests`).toBe(0)
        expect(cut.stats().handshakes, `${tagPrefix}: secondary wake did not reopen primary Listen`).toBe(secHandshakesBefore)
        expect(cut.stats().currentSid, `${tagPrefix}: secondary wake kept primary Listen SID`).toBe(secSidBefore)
        expect(externalPings.length, `${tagPrefix}: secondary wake caused zero connectivity pings`).toBe(secPingsBefore)
        expect(
          await page2.evaluate(() => window._create('/_wake_trial status', { command: true, return_alerts: true })),
          `${tagPrefix}: secondary wake did not arm or use a pass`
        ).toBe('Wake trial: on. Last armed wake: none.')
        expect(
          await page.evaluate(() => window._create('/_wake_trial status', { command: true, return_alerts: true })),
          `${tagPrefix}: primary remained unarmed during secondary wake`
        ).toBe('Wake trial: on. Last armed wake: none.')
        expect(await page.evaluate(() => window._init_time), `${tagPrefix}: p1 no reload on secondary wake`).toBe(beforeInit)
        expect(await page2.evaluate(() => window._init_time), `${tagPrefix}: p2 no reload on secondary wake`).toBe(beforeInit2)
        expect(
          await page.evaluate(() => (window as unknown as { __e2e_online_dispatches?: number }).__e2e_online_dispatches),
          `${tagPrefix}: p1 zero synthetic online on secondary wake`
        ).toBe(0)
        expect(
          await page2.evaluate(() => (window as unknown as { __e2e_online_dispatches?: number }).__e2e_online_dispatches),
          `${tagPrefix}: p2 zero synthetic online on secondary wake`
        ).toBe(0)

        // Boundary 2b: Switch peer (p2) OFF and exercise a healthy primary (p1) return
        expect(
          await page2.evaluate(() => window._create('/_wake_trial off', { command: true, return_alerts: true })),
          `${tagPrefix}: peer switched off programmatically`
        ).toBe('Wake trial: off in this window until reload. Last armed wake: none.')
        await expect.poll(() => cut.stats().hasActiveGet, { timeout: 10_000 }).toBe(true)
        const healthyHandshakesBefore = cut.stats().handshakes
        const healthySidBefore = cut.stats().currentSid
        const healthyPingsBefore = externalPings.length
        const healthyWakeBefore = await page.evaluate(() => window._wake_nudge?.time ?? 0)
        await setVisibility(page, 'hidden')
        await writeOwnerItem(peerItemId, PEER_HEALTHY)
        await setVisibility(page, 'visible', 180_000)
        await expect
          .poll(
            () =>
              page.evaluate(prev => {
                const n = window._wake_nudge
                if (!n || n.time <= prev) return null
                if (n.outcome === 'ok') return 'ok'
                const m = window._wake_nudge_measure
                return m && m.time === n.time ? (m.late?.outcome ?? null) : null
              }, healthyWakeBefore),
            { timeout: 10_000 }
          )
          .toBe('ok')
        await expect.poll(() => page.evaluate(l => window._item(l, true)?.text ?? '', PEER_LABEL), { timeout: 10_000 }).toBe(PEER_HEALTHY)
        await expect.poll(() => page2!.evaluate(l => window._item(l, true)?.text ?? '', PEER_LABEL), { timeout: 10_000 }).toBe(PEER_HEALTHY)
        expect(p1ListenReqs, `${tagPrefix}: p1 holds Listen traffic on healthy return`).toBeGreaterThan(0)
        expect(p2ListenReqs, `${tagPrefix}: p2 still sends zero local Listen traffic`).toBe(0)
        expect(cut.stats().handshakes, `${tagPrefix}: healthy primary return did not reopen Listen`).toBe(healthyHandshakesBefore)
        expect(cut.stats().currentSid, `${tagPrefix}: healthy primary return kept Listen SID`).toBe(healthySidBefore)
        expect(externalPings.length, `${tagPrefix}: healthy primary return caused zero connectivity pings`).toBe(healthyPingsBefore)
        const statusAfterHealthy = await runMindboxCmd(page, '/_wake_trial status')
        const healthyMatch = statusAfterHealthy.match(
          /^Wake trial: on\. Last armed wake: (\d{13}) \([^)]+\), pass not used\.$/
        )
        expect(healthyMatch, `${tagPrefix}: healthy primary return armed without using pass (${statusAfterHealthy})`).not.toBeNull()
        const healthyStatusWakeTime = Number(healthyMatch![1])
        expect(await page.evaluate(() => window._init_time), `${tagPrefix}: p1 no reload on healthy return`).toBe(beforeInit)
        expect(await page2.evaluate(() => window._init_time), `${tagPrefix}: p2 no reload on healthy return`).toBe(beforeInit2)
        expect(
          await page.evaluate(() => (window as unknown as { __e2e_online_dispatches?: number }).__e2e_online_dispatches),
          `${tagPrefix}: p1 zero synthetic online on healthy return`
        ).toBe(0)
        expect(
          await page2.evaluate(() => (window as unknown as { __e2e_online_dispatches?: number }).__e2e_online_dispatches),
          `${tagPrefix}: p2 zero synthetic online on healthy return`
        ).toBe(0)

        // Fresh wake and traffic baselines AFTER healthy primary return so its answer cannot satisfy Phase B
        const offWakeTime = await page.evaluate(() => window._wake_nudge?.time ?? 0)
        expect(offWakeTime, `${tagPrefix}: fresh wake baseline advances past healthy return`).toBeGreaterThan(healthyWakeBefore)
        const pingsBeforePhaseB = externalPings.length
        const p1ListenBeforePhaseB = p1ListenReqs

        // Phase B: Automatic ON recovery (with neither `on` command submitted on p1 and p2 left OFF) ->
        // held Write ACK + changed reply + single-pass Listen GET 400 recovery
        await expect.poll(() => cut.stats().hasActiveGet, { timeout: 10_000 }).toBe(true)

        const writeSidBefore = writeAck.currentSid()
        expect(writeSidBefore, `${tagPrefix}: Write channel SID established before hold`).toBeTruthy()
        writeAck.hold()
        await page.evaluate(([l, t]) => void window._item(l, true)!.write(t, ''), [LABEL, X] as const)
        await expect.poll(() => serverText(itemId), { timeout: 10_000 }).toBe(X)
        expect(await saveState(page, LABEL), `${tagPrefix}: client save still awaiting held Write ACK`).toEqual({
          saving: true,
          savedText: INITIAL,
        })
        expect(writeAck.posts(), `${tagPrefix}: X sent once so far`).toBe(1)

        // Establish the Listen cut BEFORE either external edit so the old Listen cannot deliver Y or V2 before hide
        await cut.arm()
        cut.holdForRefusal()
        const onDeadSid = cut.stats().deadSid
        const handshakesBefore = cut.stats().handshakes
        expect(onDeadSid, `${layout}: captured pre-hide Listen SID for ON recovery`).toBeTruthy()

        let failOnSecondOldGet!: (err: Error) => void
        const secondOldGetGuard = new Promise<never>((_, reject) => {
          failOnSecondOldGet = reject
        })
        cut.onRefusedDeadGet((count, url) => {
          if (count >= 2) {
            failOnSecondOldGet(new Error(`${layout}: dispatched ${count} old-SID Listen GETs while wake trial ON (${url})`))
          }
        })
        const raceGuard = async <T>(p: Promise<T>): Promise<T> => Promise.race([p, secondOldGetGuard])
        const replyBody = (p: Page) =>
          p.locator(`.column:not(.hidden) .super-container:not(.hidden) > .container[data-item-id="${replyId}"] .item > .content`)

        await setVisibility(page, 'hidden')
        await writeOwnerItem(itemId, Y)
        await writeOwnerItem(replyId, REPLY_V2)

        // Both windows must still hold V1 (unseen V2) before the wake return and refusal
        expect(await page.evaluate(l => window._item(l, true)?.text ?? '', REPLY_LABEL), `${layout}: p1 model still V1 before wake`).toBe(REPLY_V1)
        expect(await page2!.evaluate(l => window._item(l, true)?.text ?? '', REPLY_LABEL), `${layout}: p2 model still V1 before wake`).toBe(REPLY_V1)
        await expect(replyBody(page), `${layout}: p1 rendered reply still V1 before wake`).toContainText(REPLY_V1_LINE)
        await expect(replyBody(page), `${layout}: p1 rendered reply does not show V2 before wake`).not.toContainText(REPLY_V2_LINE)
        await expect(replyBody(page2!), `${layout}: p2 rendered reply still V1 before wake`).toContainText(REPLY_V1_LINE)
        await expect(replyBody(page2!), `${layout}: p2 rendered reply does not show V2 before wake`).not.toContainText(REPLY_V2_LINE)

        await setVisibility(page, 'visible', 180_000)
        cut.refuseHeldGets(400)

        // Require fresh Listen, successful read, and rendered + visible V2 reply (plus model checks) on p1 and peer p2 BEFORE releasing Write ACK
        await raceGuard(expect.poll(() => cut.stats().handshakes, { timeout: 10_000 }).toBeGreaterThan(handshakesBefore))
        await raceGuard(
          expect.poll(() => cut.stats().currentSid, { timeout: 10_000 }).not.toBe(onDeadSid)
        )
        await raceGuard(
          expect
            .poll(
              () =>
                page.evaluate(prev => {
                  const n = window._wake_nudge
                  if (!n || n.time <= prev) return null
                  if (n.outcome === 'ok') return 'ok'
                  const m = window._wake_nudge_measure
                  return m && m.time === n.time ? (m.late?.outcome ?? null) : null
                }, offWakeTime),
              { timeout: 10_000 }
            )
            .toBe('ok')
        )
        await raceGuard(expect(replyBody(page), `${layout}: p1 rendered reply shows V2 before Write ACK release`).toContainText(REPLY_V2_LINE, { timeout: 10_000 }))
        await raceGuard(expect(replyBody(page), `${layout}: p1 rendered reply is visible before Write ACK release`).toBeVisible({ timeout: 10_000 }))
        await raceGuard(expect(replyBody(page2!), `${layout}: p2 rendered reply shows V2 before Write ACK release`).toContainText(REPLY_V2_LINE, { timeout: 10_000 }))
        await raceGuard(expect(replyBody(page2!), `${layout}: p2 rendered reply is visible before Write ACK release`).toBeVisible({ timeout: 10_000 }))
        await raceGuard(
          expect.poll(() => page.evaluate(l => window._item(l, true)?.text ?? '', REPLY_LABEL), { timeout: 10_000 }).toBe(REPLY_V2)
        )
        await raceGuard(
          expect.poll(() => page2!.evaluate(l => window._item(l, true)?.text ?? '', REPLY_LABEL), { timeout: 10_000 }).toBe(REPLY_V2)
        )
        cut.onRefusedDeadGet(null)

        expect(cut.stats().refusedDeadGets, `${layout}: exactly one old-SID Listen GET 400 dispatched`).toBe(1)
        expect(writeAck.posts(), `${layout}: X still sent only once before release`).toBe(1)
        expect((await saveState(page, LABEL))?.saving, `${layout}: client write still awaiting held ACK`).toBe(true)

        const statusAfterUse = await runMindboxCmd(page, '/_wake_trial status')
        const usedMatch = statusAfterUse.match(
          /^Wake trial: on\. Last armed wake: (\d{13}) \([^)]+\), pass used in (\d{1,4}) ms\.$/
        )
        expect(usedMatch, `${tagPrefix}: local status reports single pass used (${statusAfterUse})`).not.toBeNull()
        expect(Number(usedMatch![1]), `${tagPrefix}: Phase B wake time advances past healthy return`).toBeGreaterThan(healthyStatusWakeTime)
        expect(Number(usedMatch![2]), `${tagPrefix}: pass elapsed ms < 5000`).toBeLessThan(5_000)
        for (const forbidden of [onDeadSid!, ADMIN.uid, 'http', itemId, replyId]) {
          expect(statusAfterUse, `${tagPrefix}: status omits ${forbidden}`).not.toContain(forbidden)
        }
        expect(p1ListenReqs, `${tagPrefix}: Phase B Listen traffic observed on p1`).toBeGreaterThan(p1ListenBeforePhaseB)
        expect(p2ListenReqs, `${tagPrefix}: p2 still sent zero local Listen traffic`).toBe(0)
        expect(externalPings.length - pingsBeforePhaseB, `${tagPrefix}: Google connectivity ping intercepted locally during Phase B`).toBeGreaterThanOrEqual(1)
        for (const pingUrl of externalPings.slice(pingsBeforePhaseB)) {
          expect(pingUrl).toMatch(/^https?:\/\/www\.google\.com\/images\/cleardot\.gif\?/)
          for (const forbidden of [onDeadSid!, ADMIN.uid, itemId, replyId, 'client edit']) {
            expect(pingUrl, `${layout}: ping omits ${forbidden}`).not.toContain(forbidden)
          }
        }

        // Release held Write ACK -> intervening Y stands on server and both windows, same Write session, X sent once
        writeAck.release()
        await expect.poll(() => saveState(page, LABEL), { timeout: 15_000 }).toEqual({ saving: false, savedText: Y })
        expect(await serverText(itemId), `${layout}: server stays at intervening Y`).toBe(Y)
        expect(writeAck.posts(), `${layout}: X sent once total`).toBe(1)
        expect(writeAck.currentSid(), `${layout}: Write channel kept the exact same SID`).toBe(writeSidBefore)
        await expect.poll(() => page2!.evaluate(l => window._item(l, true)?.text ?? '', LABEL), { timeout: 10_000 }).toBe(Y)

        // Peer stayed OFF through recovery, saves cleanly, and can be switched ON manually afterward
        expect(
          await page2.evaluate(() => window._create('/_wake_trial status', { command: true, return_alerts: true })),
          `${layout}: peer remained OFF through recovery`
        ).toBe('Wake trial: off in this window until reload. Last armed wake: none.')
        await page2.evaluate(([l, t]) => void window._item(l, true)!.write(t, ''), [PEER_LABEL, PEER_V2] as const)
        await expect.poll(() => serverText(peerItemId), { timeout: 10_000 }).toBe(PEER_V2)
        await expect.poll(() => page.evaluate(l => window._item(l, true)?.text ?? '', PEER_LABEL), { timeout: 10_000 }).toBe(PEER_V2)
        const peerOnMsg = await runMindboxCmd(page2, '/_wake_trial on')
        expect(peerOnMsg, `${layout}: manual ON in peer succeeds`).toBe('Wake trial: on. Last armed wake: none.')
        await expect(mindbox(page2), `${layout}: peer MindBox cleared after manual on`).toHaveValue('')

        expect(await page.evaluate(() => window._init_time), `${layout}: p1 never reloaded`).toBe(beforeInit)
        expect(await page2.evaluate(() => window._init_time), `${layout}: p2 never reloaded`).toBe(beforeInit2)
        expect(
          await page.evaluate(() => (window as unknown as { __e2e_online_dispatches?: number }).__e2e_online_dispatches),
          `${layout}: zero synthetic online dispatches`
        ).toBe(0)

        // Phase C: Failed replacement + hidden-save confirmation recovery + switch OFF (unpersisted)
        await expect.poll(() => cut.stats().hasActiveGet, { timeout: 10_000 }).toBe(true)
        allowFailedReplacement503 = true
        cut.holdForRefusal()
        cut.failNew()
        let failOnSecondOldGetC!: (err: Error) => void
        const secondOldGetGuardC = new Promise<never>((_, reject) => {
          failOnSecondOldGetC = reject
        })
        cut.onRefusedDeadGet((count, url) => {
          if (count >= 2) {
            failOnSecondOldGetC(new Error(`${layout}/PhaseC: dispatched ${count} old-SID Listen GETs (${url})`))
          }
        })
        await setVisibility(page, 'hidden')
        await setVisibility(page, 'visible', 180_000)
        cut.refuseHeldGets(400)
        await Promise.race([
          expect.poll(() => cut.stats().failedHandshakes, { timeout: 10_000 }).toBeGreaterThanOrEqual(1),
          secondOldGetGuardC,
        ])
        cut.onRefusedDeadGet(null)
        expect(cut.stats().refusedDeadGets, `${layout}/PhaseC: only one old-SID 400 pass`).toBe(1)

        // Start a brand-new hidden store save while replacement Listen fails -> yields unavailable & awaits confirmation
        await page.evaluate(l => void ((window._item(l, true)!.global_store as { v?: number }).v = 7), HIDDEN_LABEL)
        const hiddenAlert = page.locator('.background.visible .modal')
        await expect(hiddenAlert, `${layout}: failed replacement yields unavailable hidden-save alert`).toContainText(
          `Could not save hidden state for ${hiddenOwnerId}:`,
          { timeout: 20_000 }
        )
        expect(await page.evaluate(n => window.__hiddenSettled(n), HIDDEN_STORE), `${layout}: hidden save unconfirmed during failed replacement`).toBe(false)
        await page.keyboard.press('Escape')
        await expect(page.locator('.background.visible'), `${layout}: hidden-save alert dismissed`).toBeHidden({ timeout: 5_000 })

        // Restore Listen -> replacement connects, automatic retryUnavailable confirms & commits hidden save, and remote reply arrives
        cut.release()
        await expect.poll(() => page.evaluate(n => window.__hiddenSettled(n), HIDDEN_STORE), { timeout: 20_000 }).toBe(true)
        allowFailedReplacement503 = false
        await writeOwnerItem(replyId, REPLY_V3)
        await expect.poll(() => page.evaluate(l => window._item(l, true)?.text ?? '', REPLY_LABEL), { timeout: 15_000 }).toBe(REPLY_V3)
        await expect.poll(() => page2!.evaluate(l => window._item(l, true)?.text ?? '', REPLY_LABEL), { timeout: 15_000 }).toBe(REPLY_V3)
        const hiddenSnap = await firestore().collection('items').where('user', '==', ADMIN.uid).where('hidden', '==', true).get()
        let foundStoreV: number | null = null
        for (const docSnap of hiddenSnap.docs) {
          try {
            const outer = JSON.parse(await decryptWithSecret(docSnap.data().cipher, secret))
            const inner = JSON.parse(outer.text)
            if (inner.name === HIDDEN_STORE) {
              foundStoreV = inner.item?.v ?? null
              createdIds.push(docSnap.id)
            }
          } catch {}
        }
        expect(foundStoreV, `${layout}: hidden store committed to server after replacement recovered`).toBe(7)

        // Phase D: Switch OFF via toolbar synthetic Shift+Enter keeps timestamped last result in this
        // window, OFF refusal control retries old SID (>= 2 GETs, no fresh Listen), and reload from OFF
        // returns to automatic ON with no result.
        const offMsg = await runMindboxCmd(page, '/_wake_trial off', 'toolbar')
        expect(offMsg, `${layout}: toolbar synthetic Shift+Enter off keeps timestamped last result`).toMatch(
          /^Wake trial: off in this window until reload\. Last armed wake: \d{13} \([^)]+\), pass (?:used in \d{1,4} ms|not used)\.$/
        )
        await expect(mindbox(page), `${layout}: MindBox cleared after synthetic toolbar off`).toHaveValue('')
        expect(await page.evaluate(() => window._init_time), `${layout}: still zero reloads before explicit reload`).toBe(beforeInit)

        await expect.poll(() => cut.stats().hasActiveGet, { timeout: 10_000 }).toBe(true)
        const handshakesBeforeOff = cut.stats().handshakes
        cut.holdForRefusal()
        expect(cut.stats().deadSid, `${layout}: captured pre-hide Listen SID for OFF control`).toBeTruthy()
        await setVisibility(page, 'hidden')
        await setVisibility(page, 'visible', 180_000)
        cut.refuseHeldGets(400)
        await expect.poll(() => cut.stats().refusedDeadGets, { timeout: 10_000 }).toBeGreaterThanOrEqual(2)
        expect(cut.stats().handshakes, `${layout}: OFF control did not reopen Listen on first 400`).toBe(handshakesBeforeOff)
        expect(await runMindboxCmd(page, '/_wake_trial status'), `${tagPrefix}: OFF wake did not alter local result`).toBe(offMsg)
        // Focus and non-persisted pageshow must NOT re-enable the switch once turned off
        await page.evaluate(() => {
          window.dispatchEvent(new Event('focus'))
          window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: false }))
        })
        expect(await runMindboxCmd(page, '/_wake_trial status'), `${tagPrefix}: focus and non-persisted pageshow keep trial OFF`).toBe(offMsg)
        cut.restoreProxied()

        settling = true
        await page.reload()
        await waitForApp(page)
        settling = false
        expect(await runMindboxCmd(page, '/_wake_trial status'), `${tagPrefix}: reload from OFF defaults back ON with no result`).toBe(
          'Wake trial: on. Last armed wake: none.'
        )

        if (c.label === 'web-ordinary/body') {
          // A notebook opened at another address (/0/) stays off for that page's lifetime,
          // even if history.replaceState later rewrites the path to `/`.
          settling = true
          await page.goto('/0/')
          await waitForApp(page)
          settling = false
          expect(await page.evaluate(() => location.pathname), `${tagPrefix}: opened at /0/`).toBe('/0/')
          for (const cmd of ['/_wake_trial status', '/_wake_trial on']) {
            expect(
              await page.evaluate(s => window._create(s, { command: true, return_alerts: true }), cmd),
              `${tagPrefix}: ${cmd} rejected at /0/`
            ).toBe('Wake trial requires your signed-in notebook opened at the main address on an iPhone.')
          }
          await page.evaluate(() => history.replaceState(null, '', '/'))
          expect(await page.evaluate(() => location.pathname), `${tagPrefix}: URL rewritten to /`).toBe('/')
          for (const cmd of ['/_wake_trial status', '/_wake_trial on']) {
            expect(
              await page.evaluate(s => window._create(s, { command: true, return_alerts: true }), cmd),
              `${tagPrefix}: ${cmd} stays rejected for page life after replaceState to /`
            ).toBe('Wake trial requires your signed-in notebook opened at the main address on an iPhone.')
          }
        }

        expect(unexpectedExternal, `${tagPrefix}: zero unexpected external requests`).toEqual([])
        expect(pageErrors, `${layout}: zero pageerrors`).toEqual([])
        expect(jsConsoleErrors, `${layout}: zero JS console errors`).toEqual([])
        expect(unexpectedResourceErrors, `${layout}: zero unexpected resource errors`).toEqual([])
      } finally {
        cut.onRefusedDeadGet(null)
        await writeAck.stop().catch(() => {})
        await cut.stop().catch(() => {})
        await page2?.close().catch(() => {})
        await context.close().catch(() => {})
      }
    }

    // Rejected desktop-owner (explicit desktop platform, no auth handler) and non-owner (ALICE in iPhone shell) controls
    for (const kind of ['desktop-owner', 'non-owner'] as const) {
      const rejUser = kind === 'non-owner' ? ALICE : ADMIN
      const rejSecret = kind === 'non-owner' ? secretFor(ALICE, PHRASE) : secret
      const rejCtx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2 })
      try {
        await rejCtx.addInitScript(
          ([sec, isShell]) => {
            localStorage.setItem('mindpage_secret', sec)
            localStorage.setItem('mindpage_kdf', 'off')
            if (isShell) {
              Object.defineProperty(navigator, 'platform', { get: () => 'iPhone', configurable: true })
              Object.defineProperty(navigator, 'standalone', { get: () => false, configurable: true })
              Object.defineProperty(window, 'webkit', {
                value: { messageHandlers: { mindPageAuthV1: { postMessage: () => Promise.resolve({ error: 'cancelled' }) } } },
                configurable: true,
              })
            } else {
              Object.defineProperty(navigator, 'platform', { get: () => 'MacIntel', configurable: true })
            }
          },
          [rejSecret, kind === 'non-owner'] as const
        )
        const rejPage = await rejCtx.newPage()
        await loadUser(rejPage, rejUser)
        await waitForApp(rejPage)
        if (kind === 'desktop-owner') {
          expect(
            await rejPage.evaluate(() => ({
              platform: navigator.platform,
              hasAuth: !!(window as unknown as { webkit?: { messageHandlers?: { mindPageAuthV1?: unknown } } }).webkit?.messageHandlers?.mindPageAuthV1,
            })),
            'desktop-owner control runs on explicit desktop platform without auth handler'
          ).toEqual({ platform: 'MacIntel', hasAuth: false })
        }
        for (const cmd of ['/_wake_trial status', '/_wake_trial on']) {
          expect(
            await rejPage.evaluate(c => window._create(c, { command: true, return_alerts: true }), cmd),
            `${kind}: ${cmd} rejected`
          ).toBe('Wake trial requires your signed-in notebook opened at the main address on an iPhone.')
        }
      } finally {
        await rejCtx.close().catch(() => {})
      }
    }
  } finally {
    for (const id of createdIds) {
      try {
        await firestore().collection('items').doc(id).delete()
      } catch {
        cleanupRefusals++
      }
    }
  }
  expect(cleanupRefusals, 'server-side fixture cleanup had zero refusals').toBe(0)
})

test('wake trial: pagehide clears an outstanding attempt on iPhone web (SDK restricted UA + iPhone platform), restore prompt and reload win, with no stale pass or re-arm on pageshow', async ({
  browser,
  browserName,
}) => {
  test.setTimeout(180_000)
  const secret = secretFor(ADMIN, 'sync-sign-look-secret')
  const { encryptWithSecret } = await import('../../src/crypto.js')
  const emulatorHost = process.env.FIRESTORE_EMULATOR_HOST ?? '127.0.0.1:8080'
  const projectId = laneProjectId()
  const oneByOnePng = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII',
    'base64'
  )
  const itemId = `e2e_wt_pagehide_${Date.now()}`
  const LABEL = `#${itemId}`
  const INITIAL = `${LABEL}\ninitial before pagehide`
  const cipher = await encryptWithSecret(JSON.stringify({ time: Date.now(), attr: null, text: INITIAL }), secret)
  await firestore().collection('items').doc(itemId).set({ user: ADMIN.uid, time: Date.now(), text: null, attr: null, cipher })

  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 2,
    userAgent:
      'Mozilla/5.0 (iPhone; CPU iPhone OS 17_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.6 Mobile/15E148 Safari/604.1',
  })
  const externalPings: string[] = []
  const unexpectedExternal: string[] = []
  await context.route(/^https?:\/\/(?!(?:[\w-]+\.)*localhost|127\.0\.0\.1)/, route => {
    const req = route.request()
    const url = req.url()
    if (/^https?:\/\/www\.google\.com\/images\/cleardot\.gif(?:\?|$)/.test(url)) {
      externalPings.push(url)
      return route.abort()
    }
    if (req.resourceType() === 'image') {
      return route.fulfill({ status: 200, contentType: 'image/png', body: oneByOnePng })
    }
    if (url.startsWith('https://fonts.googleapis.com/')) {
      return route.fulfill({ status: 200, contentType: 'text/css', body: '' })
    }
    if (url.startsWith('https://apis.google.com/js/api.js')) {
      return route.abort()
    }
    unexpectedExternal.push(`${req.method()} ${url}`)
    return route.abort()
  })

  await context.addInitScript(
    ([sec, uid, prefKey]) => {
      Object.defineProperty(navigator, 'platform', { get: () => 'iPhone', configurable: true })
      Object.defineProperty(navigator, 'standalone', { get: () => false, configurable: true })
      localStorage.setItem('mindpage_secret', sec)
      localStorage.setItem('mindpage_kdf', 'off')
      localStorage.setItem('mindpage_user', JSON.stringify({ uid }))
      localStorage.removeItem(prefKey)
    },
    [secret, ADMIN.uid, SCROLLER_PREF_KEY] as const
  )

  const page = await context.newPage()
  let settling = false
  const pageErrors: string[] = []
  const jsConsoleErrors: string[] = []
  const unexpectedResourceErrors: string[] = []
  page.on('dialog', d => void (d.type() === 'beforeunload' ? d.accept() : d.dismiss()))
  page.on('pageerror', e => void (!isWebKitReloadAbort(browserName, () => settling, e) && pageErrors.push(e.message)))
  page.on('console', msg => {
    if (msg.type() !== 'error') return
    const loc = msg.location()
    if (msg.args().length > 0) {
      jsConsoleErrors.push(msg.text())
      return
    }
    if (isEmulatorChannel400({ text: msg.text(), location: loc, argsCount: 0 }, { emulatorHost, projectId })) return
    if (
      msg.text().includes('status of 400') &&
      loc.url.startsWith(`http://${emulatorHost}/google.firestore.v1.Firestore/`) &&
      loc.url.includes('RID=rpc')
    ) {
      return
    }
    if (
      loc.url.startsWith('https://apis.google.com/js/api.js') &&
      msg.text().startsWith('Failed to load resource')
    ) {
      return
    }
    if (browserName === 'webkit' && msg.text().startsWith('Failed to preconnect to https://fonts.gstatic.com/')) {
      return
    }
    unexpectedResourceErrors.push(loc.url ? `${msg.text()} (${loc.url})` : msg.text())
  })

  const cut = await installSilentCut(page, { proxyFresh: true })
  let cleanupRefusals = 0
  try {
    settling = true
    await loadUser(page, ADMIN)
    await waitForApp(page)
    settling = false
    await expect.poll(() => page.evaluate(l => window._item(l, true)?.text ?? '', LABEL), { timeout: 15_000 }).toBe(INITIAL)
    await waitForStartupSettled(page)
    expect(await page.evaluate(() => window._scroller_mode), 'runs in old Body layout').toBe('body')
    expect(
      await page.evaluate(() => ({
        platform: navigator.platform,
        standalone: (navigator as { standalone?: unknown }).standalone,
        hasAuth: !!(window as unknown as { webkit?: { messageHandlers?: { mindPageAuthV1?: unknown } } }).webkit?.messageHandlers?.mindPageAuthV1,
        hasSafariMobileUa: /Mobile\/15E148/.test(navigator.userAgent) && navigator.userAgent.includes('Safari') && !navigator.userAgent.includes('Chrome'),
      })),
      'enabled iPhone web context with both SDK restricted UA and iPhone platform and no auth handler'
    ).toEqual({ platform: 'iPhone', standalone: false, hasAuth: false, hasSafariMobileUa: true })
    expect(
      await page.evaluate(() => window._create('/_wake_trial status', { command: true, return_alerts: true })),
      'auto-enabled on iPhone web with no command'
    ).toBe('Wake trial: on. Last armed wake: none.')

    // Part 1: Outstanding armed attempt + unsaved edit -> pagehide clears attempt -> in-flight 400 gets NO stale pass ->
    // persisted pageshow opens the normal restore prompt -> Later keeps no re-arm -> Review & reload recovers cleanly.
    await expect.poll(() => cut.stats().hasActiveGet, { timeout: 10_000 }).toBe(true)
    const beforeInit1 = await page.evaluate(() => window._init_time)
    await cut.arm()
    cut.holdForRefusal()
    await expect.poll(() => cut.stats().heldDeadGets, { timeout: 5_000 }).toBeGreaterThanOrEqual(1)
    const handshakesBefore1 = cut.stats().handshakes
    const pingsBefore1 = externalPings.length

    await setVisibility(page, 'hidden')
    await setVisibility(page, 'visible', 180_000)
    expect(
      await page.evaluate(() => window._create('/_wake_trial status', { command: true, return_alerts: true })),
      'attempt is armed before pagehide'
    ).toMatch(/^Wake trial: on\. Last armed wake: \d{13} \([^)]+\), pass not used\.$/)

    // Start a matching Listen GET DURING the armed attempt and hold it in flight across pagehide
    cut.nudgeHeldGetsToNextHeld()
    await expect.poll(() => cut.stats().heldDeadGets, { timeout: 5_000 }).toBeGreaterThanOrEqual(1)

    // Create an unsaved edit so persisted pageshow opens the normal restore prompt instead of auto-reloading immediately
    await page.evaluate(label => {
      const id = window._item(label, true)!.id
      const item = window.__items.find(it => it.id == id) as unknown as { text: string }
      item.text += ' (unsaved)'
    }, LABEL)

    await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true })))
    cut.failHeldDeadGetsNow(400)
    await expect.poll(() => cut.stats().refusedDeadGets, { timeout: 5_000 }).toBeGreaterThanOrEqual(1)
    await page.waitForTimeout(400)
    expect(cut.stats().handshakes, 'no stale pass or Listen reopen after pagehide').toBe(handshakesBefore1)
    expect(externalPings.length, 'no connectivity ping after pagehide').toBe(pingsBefore1)
    expect(await page.evaluate(() => window._init_time), 'no reload yet before pageshow').toBe(beforeInit1)

    // Persisted pageshow -> normal restore prompt wins, with no re-arm
    await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })))
    const laterBtn = page.locator('.button.cancel', { hasText: /^Later$/ })
    const reloadBtn = page.locator('.button.extra', { hasText: /^Reload$/ })
    await expect(laterBtn, 'restore prompt shows Later').toBeVisible({ timeout: 5_000 })
    await expect(reloadBtn, 'restore prompt shows Reload').toBeVisible()
    await expect(page.locator('.background.visible .modal')).toContainText(/restored from the browser's page cache/i)
    await laterBtn.click()
    await expect(laterBtn).toBeHidden()
    const sign = page.locator('.pagehide-note')
    await expect(sign, 'persistent recovery sign visible after Later').toBeVisible()
    expect(await page.evaluate(() => window._init_time), 'page stays alive after Later').toBe(beforeInit1)
    for (const cmd of ['/_wake_trial status', '/_wake_trial on']) {
      expect(
        await page.evaluate(c => window._create(c, { command: true, return_alerts: true }), cmd),
        `after pagehide + pageshow, ${cmd} is rejected`
      ).toBe('Wake trial requires your signed-in notebook opened at the main address on an iPhone.')
    }
    expect(cut.stats().handshakes, 'no re-arm or Listen reopen after pageshow').toBe(handshakesBefore1)
    expect(externalPings.length, 'still no connectivity ping after pageshow').toBe(pingsBefore1)

    // Deliberate Review & reload brings back a fresh page
    cut.restoreProxied()
    await sign.getByRole('button', { name: /^Review & reload$/ }).click()
    await expect(reloadBtn).toBeVisible()
    settling = true
    const load1 = page.waitForEvent('load')
    await reloadBtn.click().catch(() => {})
    await load1
    await waitForApp(page)
    settling = false
    await waitForStartupSettled(page)
    expect(await page.evaluate(() => window._init_time), 'new initialization after deliberate reload').toBeGreaterThan(beforeInit1)
    expect(
      await page.evaluate(() => window._create('/_wake_trial status', { command: true, return_alerts: true })),
      'fresh page after reload starts ON with no result'
    ).toBe('Wake trial: on. Last armed wake: none.')

    // Part 2: Non-persisted pageshow and focus while OFF must NOT re-enable the trial
    expect(
      await page.evaluate(() => window._create('/_wake_trial off', { command: true, return_alerts: true })),
      'switched off before non-persisted pageshow check'
    ).toBe('Wake trial: off in this window until reload. Last armed wake: none.')
    await page.evaluate(() => {
      window.dispatchEvent(new Event('focus'))
      window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: false }))
    })
    expect(
      await page.evaluate(() => window._create('/_wake_trial status', { command: true, return_alerts: true })),
      'non-persisted pageshow and focus did not re-enable trial'
    ).toBe('Wake trial: off in this window until reload. Last armed wake: none.')
    expect(
      await page.evaluate(() => window._create('/_wake_trial on', { command: true, return_alerts: true })),
      're-enabled manually for clean pagehide reload check'
    ).toBe('Wake trial: on. Last armed wake: none.')

    // Part 3: Clean page (no unsaved edit) with an outstanding armed attempt -> pagehide clears attempt ->
    // in-flight 400 gets NO stale pass -> persisted pageshow triggers normal reload.
    await expect.poll(() => cut.stats().hasActiveGet, { timeout: 10_000 }).toBe(true)
    const beforeInit2 = await page.evaluate(() => window._init_time)
    await cut.arm()
    cut.holdForRefusal()
    await expect.poll(() => cut.stats().heldDeadGets, { timeout: 5_000 }).toBeGreaterThanOrEqual(1)
    const handshakesBefore2 = cut.stats().handshakes
    const pingsBefore2 = externalPings.length

    await setVisibility(page, 'hidden')
    await setVisibility(page, 'visible', 180_000)
    expect(
      await page.evaluate(() => window._create('/_wake_trial status', { command: true, return_alerts: true })),
      'clean page attempt is armed before pagehide'
    ).toMatch(/^Wake trial: on\. Last armed wake: \d{13} \([^)]+\), pass not used\.$/)

    cut.nudgeHeldGetsToNextHeld()
    await expect.poll(() => cut.stats().heldDeadGets, { timeout: 5_000 }).toBeGreaterThanOrEqual(1)

    await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true })))
    cut.failHeldDeadGetsNow(400)
    await expect.poll(() => cut.stats().refusedDeadGets, { timeout: 5_000 }).toBeGreaterThanOrEqual(1)
    await page.waitForTimeout(400)
    expect(cut.stats().handshakes, 'clean page: no stale pass or Listen reopen after pagehide').toBe(handshakesBefore2)
    expect(externalPings.length, 'clean page: no connectivity ping after pagehide').toBe(pingsBefore2)

    settling = true
    const load2 = page.waitForEvent('load')
    await restore(page)
    await load2
    cut.restoreProxied()
    await waitForApp(page)
    settling = false
    await waitForStartupSettled(page)
    expect(await page.evaluate(() => window._init_time), 'clean page: normal reload won on persisted pageshow').toBeGreaterThan(beforeInit2)
    expect(
      await page.evaluate(() => window._create('/_wake_trial status', { command: true, return_alerts: true })),
      'clean page: reloaded page starts ON with no result'
    ).toBe('Wake trial: on. Last armed wake: none.')

    expect(unexpectedExternal, 'zero unexpected external requests').toEqual([])
    expect(pageErrors, 'zero pageerrors').toEqual([])
    expect(jsConsoleErrors, 'zero JS console errors').toEqual([])
    expect(unexpectedResourceErrors, 'zero unexpected resource errors').toEqual([])
  } finally {
    await cut.stop().catch(() => {})
    await context.close().catch(() => {})
    try {
      await firestore().collection('items').doc(itemId).delete()
    } catch {
      cleanupRefusals++
    }
  }
  expect(cleanupRefusals, 'server-side fixture cleanup had zero refusals').toBe(0)
})

// PERSONAL NOTEBOOK BURST: 120 distinct visible encrypted adds committed together from another
// client onto a settled returning notebook in the old Body layout (page layout off), on a final
// entry with Forward available. Counts actual Firestore listener deliveries, native history
// attempts and throws in this document; verifies all IDs, completion of the burst receipt, zero
// application or page errors, no red sync sign, final orderHash in browser and session history,
// zero pushes, bounded rank replacements (one within a single 250 ms interval, or bounded by
// elapsed intervals with scroll and router counted separately), and intact Forward
test('personal notebook burst: 120 visible encrypted remote adds coalesce passive history updates without throwing or breaking Forward', async ({
  page,
}) => {
  type HistCall = {
    t: number
    kind: 'replaceState' | 'pushState'
    category: 'router' | 'push' | 'rank' | 'scroll' | 'other'
    index: number | null
    editorText: string | null
    orderHash: string | null
    threw: boolean
    errorName: string
    errorMessage: string
  }
  type DeliveryRec = {
    t: number
    fromCache: boolean
    hasPendingWrites: boolean
    addedIds: string[]
    modifiedCount: number
    removedCount: number
    totalChanges: number
  }
  type AppliedRec = {
    t: number
    count: number
    fromCache: boolean
    text: string
  }
  type BurstProbe = {
    history: HistCall[]
    deliveries: DeliveryRec[]
    applied: AppliedRec[]
  }

  await page.addInitScript(() => {
    const rec: BurstProbe = { history: [], deliveries: [], applied: [] }
    ;(window as unknown as { __e2e_hist_burst?: BurstProbe }).__e2e_hist_burst = rec
    const classify = (
      kind: 'replaceState' | 'pushState',
      prev: Record<string, unknown> | null,
      next: Record<string, unknown> | null,
    ): HistCall['category'] => {
      if (!next || typeof next.owner !== 'string') return 'router'
      if (kind === 'pushState') return 'push'
      if (next.unknown === true) return 'other'
      if (
        prev &&
        prev.owner === next.owner &&
        prev.run === next.run &&
        prev.index === next.index &&
        prev.editorText === next.editorText
      ) {
        if (prev.orderHash !== next.orderHash) return 'rank'
        if (
          prev.scrollPosition !== next.scrollPosition ||
          prev.scrollBase !== next.scrollBase ||
          prev.scrolledToTop !== next.scrolledToTop
        )
          return 'scroll'
      }
      return 'other'
    }
    for (const kind of ['replaceState', 'pushState'] as const) {
      const real = History.prototype[kind]
      History.prototype[kind] = function (this: History, ...args: Parameters<History['replaceState']>) {
        const prev = (history.state && typeof history.state === 'object' ? history.state : null) as Record<
          string,
          unknown
        > | null
        const next = (args[0] && typeof args[0] === 'object' ? args[0] : null) as Record<string, unknown> | null
        const entry: HistCall = {
          t: performance.now(),
          kind,
          category: classify(kind, prev, next),
          index: typeof next?.index === 'number' ? next.index : null,
          editorText: typeof next?.editorText === 'string' ? next.editorText : null,
          orderHash: typeof next?.orderHash === 'string' ? next.orderHash : null,
          threw: false,
          errorName: '',
          errorMessage: '',
        }
        rec.history.push(entry)
        try {
          return real.apply(this, args)
        } catch (err) {
          const e = err as { name?: string; message?: string } | null
          entry.threw = true
          entry.errorName = typeof e?.name === 'string' ? e.name : ''
          entry.errorMessage = typeof e?.message === 'string' ? e.message : String(err)
          throw err
        }
      }
    }
    const origDebug = console.debug.bind(console)
    console.debug = (...args: unknown[]) => {
      if (typeof args[0] === 'string') {
        const m = args[0].match(/^applied (\d+) remote changes? \((server|cache)/)
        if (m) {
          rec.applied.push({
            t: performance.now(),
            count: Number(m[1]),
            fromCache: m[2] === 'cache',
            text: args[0],
          })
        }
      }
      return origDebug(...args)
    }
    let fbVal: unknown
    Object.defineProperty(window, 'firebase', {
      configurable: true,
      enumerable: true,
      get: () => fbVal,
      set(v: unknown) {
        fbVal = v
        if (v && typeof v === 'object') {
          let fsVal: unknown
          Object.defineProperty(v, 'firestore', {
            configurable: true,
            enumerable: true,
            get: () => fsVal,
            set(f: unknown) {
              fsVal = f
              if (f && typeof f === 'object') {
                let snapVal: unknown
                Object.defineProperty(f, 'onSnapshot', {
                  configurable: true,
                  enumerable: true,
                  get: () => snapVal,
                  set(fn: unknown) {
                    if (typeof fn !== 'function') {
                      snapVal = fn
                      return
                    }
                    snapVal = (...args: unknown[]) => {
                      const opts = args[1] as { includeMetadataChanges?: boolean } | null
                      const cb = args[2]
                      if (opts && opts.includeMetadataChanges === true && typeof cb === 'function') {
                        args[2] = (snap: {
                          metadata?: { fromCache?: boolean; hasPendingWrites?: boolean }
                          docChanges: () => { type: string; doc: { id: string } }[]
                        }) => {
                          try {
                            const changes = snap.docChanges()
                            const addedIds: string[] = []
                            let modifiedCount = 0
                            let removedCount = 0
                            for (const c of changes) {
                              if (c.type === 'added') addedIds.push(c.doc.id)
                              else if (c.type === 'modified') modifiedCount++
                              else if (c.type === 'removed') removedCount++
                            }
                            rec.deliveries.push({
                              t: performance.now(),
                              fromCache: !!snap.metadata?.fromCache,
                              hasPendingWrites: !!snap.metadata?.hasPendingWrites,
                              addedIds,
                              modifiedCount,
                              removedCount,
                              totalChanges: changes.length,
                            })
                          } catch {}
                          return cb(snap)
                        }
                      }
                      return (fn as (...a: unknown[]) => unknown)(...args)
                    }
                  },
                })
              }
            },
          })
        }
      },
    })
  })

  const pageErrors: string[] = []
  const applyErrors: string[] = []
  const jsConsoleErrors: string[] = []
  page.on('pageerror', err => void pageErrors.push(err.message))
  page.on('console', msg => {
    if (msg.type() !== 'error') return
    const text = msg.text()
    if (text.includes('could not apply remote change')) applyErrors.push(text)
    if (msg.args().length > 0) jsConsoleErrors.push(text)
  })

  const runTag = `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`
  const foldSeedIds = Array.from({ length: 10 }, (_, i) => `e2e_hist_fold_${runTag}_${String(i).padStart(2, '0')}`)
  const burstIds = Array.from({ length: 120 }, (_, i) => `e2e_hist_burst_${runTag}_${String(i).padStart(3, '0')}`)
  let cleanupRefusals = 0

  try {
    // Seed 10 older items in 3 time tiers (2 at -2h, 4 at -2d, 4 at -5d) so entry 0 has a real
    // automatic fold and a .toggle.show expansion that grows +1 on each of the 120 arriving adds
    {
      const { encryptWithSecret } = await import('../../src/crypto.js')
      const secret = secretFor(ALICE, PHRASE)
      const now0 = Date.now()
      const offsets = [
        2 * 3600_000,
        2 * 3600_000 + 1_000,
        2 * 86400_000,
        2 * 86400_000 + 1_000,
        2 * 86400_000 + 2_000,
        2 * 86400_000 + 3_000,
        5 * 86400_000,
        5 * 86400_000 + 1_000,
        5 * 86400_000 + 2_000,
        5 * 86400_000 + 3_000,
      ]
      const seedBatch = firestore().batch()
      for (let i = 0; i < foldSeedIds.length; i++) {
        const time = now0 - offsets[i]
        const itemText = `#e2e_burst_fold_${runTag}_${i} older item ${i}`
        const cipher = await encryptWithSecret(JSON.stringify({ time, attr: null, text: itemText }), secret)
        seedBatch.set(firestore().collection('items').doc(foldSeedIds[i]), {
          user: ALICE.uid,
          time,
          text: null,
          attr: null,
          cipher,
        })
      }
      await seedBatch.commit()
    }

    await loadReturning(page)
    jsConsoleErrors.length = 0
    await page.evaluate(key => localStorage.removeItem(key), SCROLLER_PREF_KEY)
    expect(
      await page.evaluate(() => ({
        mode: window._scroller_mode,
        dataScroller: document.documentElement.getAttribute('data-scroller'),
      })),
      'old Body layout with page layout off',
    ).toEqual({ mode: 'body', dataScroller: null })

    await instanceRecorded(page)
    await expect
      .poll(
        () =>
          page.evaluate(
            () =>
              window._server_confirmed &&
              window._server_current &&
              window.__hiddenAuthoritative &&
              window.__items.length > 0 &&
              window.__items.every(i => i.savedId && !i.saving),
          ),
        { message: 'settled returning notebook with saved initial items', timeout: 20_000 },
      )
      .toBe(true)
    await page.evaluate(() =>
      Promise.race([
        window.firebase.firestore.waitForPendingWrites(window.firebase.firestore.getFirestore(window.firebase)),
        new Promise((_, reject) => setTimeout(() => reject(new Error('timed out waiting for startup writes')), 10_000)),
      ]),
    )
    await expect(page.locator('.sync-sign'), 'settled returning notebook starts silent').toHaveCount(0)
    await expect
      .poll(
        () =>
          page.evaluate(
            () => !(window as unknown as { _history_update_pending?: boolean })._history_update_pending && !(window as unknown as { _editor_change_pending?: boolean })._editor_change_pending,
          ),
        { timeout: 10_000 },
      )
      .toBe(true)

    // Move to a second entry and Back so the starting entry is final with Forward available
    const AHEAD = '#e2e_burst_ahead'
    await focusMindbox(page)
    await mindbox(page).pressSequentially(AHEAD)
    await expect
      .poll(
        () =>
          page.evaluate(() => {
            const w = window as unknown as { _history_update_pending?: boolean; _editor_change_pending?: boolean }
            return {
              index: history.state?.index,
              editorText: history.state?.editorText,
              pending: !!w._history_update_pending || !!w._editor_change_pending,
            }
          }),
        { timeout: 15_000 },
      )
      .toEqual({ index: 1, editorText: AHEAD, pending: false })

    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur?.())
    await page.goBack()
    await expect
      .poll(
        () =>
          page.evaluate(() => {
            const w = window as unknown as { _history_update_pending?: boolean; _popstate_scroll_pending?: boolean }
            return {
              index: history.state?.index,
              editorText: history.state?.editorText,
              final: history.state?.final,
              pending: !!w._history_update_pending || !!w._popstate_scroll_pending,
            }
          }),
        { timeout: 15_000 },
      )
      .toEqual({ index: 0, editorText: '', final: true, pending: false })

    // Expand the fold once past the automatic cutoff (leaving older tier still folded) so the
    // 120 arriving adds exercise preserveExpandedHideIndex (+1 per add)
    const autoHideIndex = await page.evaluate(() => (window as unknown as { __hideIndex: number }).__hideIndex)
    const totalBeforeBurst = await page.evaluate(() => window.__items.length)
    expect(autoHideIndex, 'burst premise: automatic fold hides older seeded items').toBeLessThan(totalBeforeBurst)
    await page.locator('.toggle.show').first().click()
    await expect
      .poll(
        () =>
          page.evaluate(
            prev => {
              const w = window as unknown as { __hideIndex: number; _history_update_pending?: boolean }
              return w.__hideIndex > prev && history.state?.hideIndex === w.__hideIndex && !w._history_update_pending
            },
            autoHideIndex,
          ),
        { message: 'expanded fold committed before 120-add burst', timeout: 10_000 },
      )
      .toBe(true)

    const before = await page.evaluate(() => {
      const rec = (window as unknown as { __e2e_hist_burst: BurstProbe }).__e2e_hist_burst
      const hideIndex = (window as unknown as { __hideIndex: number }).__hideIndex
      return {
        histLen: rec.history.length,
        deliveriesLen: rec.deliveries.length,
        appliedLen: rec.applied.length,
        orderHash: history.state?.orderHash as string,
        run: history.state?.run as number,
        hideIndex,
        totalItems: window.__items.length,
        tailId: window.__items[hideIndex - 1]?.id as string,
      }
    })
    expect(before.hideIndex, 'burst premise: expanded fold stays strictly below total items').toBeLessThan(before.totalItems)

    // Commit 120 distinct visible encrypted adds together from another client
    const { encryptWithSecret } = await import('../../src/crypto.js')
    const secret = secretFor(ALICE, PHRASE)
    const baseTime = Date.now() + 60_000
    const encrypted = await Promise.all(
      burstIds.map(async (id, i) => {
        const time = baseTime + i
        const text = `#e2e_burst_${runTag}_${i} personal burst item ${i}`
        const cipher = await encryptWithSecret(JSON.stringify({ time, attr: null, text }), secret)
        return { id, time, cipher }
      }),
    )
    const batch = firestore().batch()
    for (const row of encrypted) {
      batch.set(firestore().collection('items').doc(row.id), {
        user: ALICE.uid,
        time: row.time,
        text: null,
        attr: null,
        cipher: row.cipher,
      })
    }
    await batch.commit()

    // Wait together for all 120 distinct delivered IDs, presence in __items, the matching server
    // batch summary, _server_current, and idle history state
    await expect
      .poll(
        () =>
          page.evaluate(
            ({ ids, appliedSince, deliveriesSince }) => {
              const rec = (window as unknown as { __e2e_hist_burst: BurstProbe }).__e2e_hist_burst
              const idSet = new Set(ids)
              const delivered = new Set<string>()
              for (const d of rec.deliveries.slice(deliveriesSince)) {
                if (d.fromCache) continue
                for (const id of d.addedIds) if (idSet.has(id)) delivered.add(id)
              }
              const itemIds = new Set(window.__items.map(item => item.id))
              let present = 0
              for (const id of ids) if (itemIds.has(id)) present++
              const serverApplied = rec.applied.slice(appliedSince).filter(a => !a.fromCache)
              const appliedServer = serverApplied.reduce((sum, a) => sum + a.count, 0)
              const w = window as unknown as { _history_update_pending?: boolean }
              return {
                delivered: delivered.size,
                present,
                // Aggregate server summary count since baseline; fixture IDs are verified independently by delivered & present
                aggregateServerApplied: serverApplied.length > 0 && appliedServer >= ids.length,
                serverCurrent: !!window._server_current,
                histPending: !!w._history_update_pending,
              }
            },
            { ids: burstIds, appliedSince: before.appliedLen, deliveriesSince: before.deliveriesLen },
          ),
        { message: '120 burst adds delivered, present, aggregate server applied, current, and idle', timeout: 45_000 },
      )
      .toEqual({ delivered: 120, present: 120, aggregateServerApplied: true, serverCurrent: true, histPending: false })

    // Allow one extra interval so any late failure or stray timer surfaces before measuring
    await page.waitForTimeout(350)

    const report = await page.evaluate(
      ({ ids, histSince, deliveriesSince, appliedSince }) => {
        const rec = (window as unknown as { __e2e_hist_burst: BurstProbe }).__e2e_hist_burst
        const idSet = new Set(ids)
        const docHist = rec.history
        const burstHist = docHist.slice(histSince)
        const countByCat = (list: HistCall[]) => ({
          total: list.length,
          replaceState: list.filter(c => c.kind === 'replaceState').length,
          ownedReplaceState: list.filter(c => c.kind === 'replaceState' && c.category !== 'router').length,
          pushState: list.filter(c => c.kind === 'pushState').length,
          rank: list.filter(c => c.category === 'rank').length,
          scroll: list.filter(c => c.category === 'scroll').length,
          push: list.filter(c => c.category === 'push').length,
          router: list.filter(c => c.category === 'router').length,
          other: list.filter(c => c.category === 'other').length,
          throws: list.filter(c => c.threw).length,
          rankThrows: list.filter(c => c.category === 'rank' && c.threw).length,
          scrollThrows: list.filter(c => c.category === 'scroll' && c.threw).length,
          throwNames: [...new Set(list.filter(c => c.threw).map(c => `${c.errorName}:${c.errorMessage}`))],
        })
        const burstDeliveries = rec.deliveries
          .slice(deliveriesSince)
          .filter(d => d.addedIds.some(id => idSet.has(id)))
        const deliveredIds = new Set<string>()
        for (const d of burstDeliveries) {
          for (const id of d.addedIds) if (idSet.has(id)) deliveredIds.add(id)
        }
        const serverBurstDeliveries = burstDeliveries.filter(d => !d.fromCache)
        const burstApplied = rec.applied.slice(appliedSince).filter(a => !a.fromCache)
        const firstDeliveryT = burstDeliveries.length ? burstDeliveries[0].t : 0
        const lastAppliedT = burstApplied.length ? burstApplied[burstApplied.length - 1].t : firstDeliveryT
        const burstSpanMs = Math.max(0, lastAppliedT - firstDeliveryT)
        const itemIds = new Set(window.__items.map(item => item.id))
        const missingIds = ids.filter(id => !itemIds.has(id))
        const w = window as unknown as {
          _hash: (s: string) => string
          _history: ({ orderHash?: string; index?: number; final?: boolean; editorText?: string } | undefined)[]
          _history_index: number
        }
        const expectedOrderHash = w._hash(window.__items.map(item => item.id).join())
        const sessionCopy = w._history[w._history_index]
        const syncEl = document.querySelector('.sync-sign')
        return {
          doc: countByCat(docHist),
          burst: countByCat(burstHist),
          listenerCallbacks: burstDeliveries.length,
          serverListenerCallbacks: serverBurstDeliveries.length,
          deliveredIds: deliveredIds.size,
          appliedServerTotal: burstApplied.reduce((s, a) => s + a.count, 0),
          burstSpanMs: Math.round(burstSpanMs),
          missingCount: missingIds.length,
          expectedOrderHash,
          browserState: {
            index: history.state?.index,
            run: history.state?.run,
            editorText: history.state?.editorText,
            final: history.state?.final,
            orderHash: history.state?.orderHash,
          },
          sessionCopy: sessionCopy
            ? {
                index: sessionCopy.index,
                editorText: sessionCopy.editorText,
                final: sessionCopy.final,
                orderHash: sessionCopy.orderHash,
              }
            : null,
          serverCurrent: !!window._server_current,
          syncSignClass: syncEl ? syncEl.className : null,
          syncSignText: syncEl ? syncEl.textContent : null,
        }
      },
      {
        ids: burstIds,
        histSince: before.histLen,
        deliveriesSince: before.deliveriesLen,
        appliedSince: before.appliedLen,
      },
    )

    console.log(
      '[personal-burst-counts]',
      JSON.stringify({
        ...report,
        pageErrors: pageErrors.length,
        applyErrors: applyErrors.length,
        jsConsoleErrors: jsConsoleErrors.length,
      }),
    )

    expect(report.deliveredIds, 'all 120 distinct burst adds delivered by Firestore listener').toBe(120)
    expect(report.serverListenerCallbacks, 'at least one server listener delivery carried burst adds').toBeGreaterThanOrEqual(1)
    expect(report.missingCount, 'all 120 burst IDs present in items').toBe(0)
    expect(report.appliedServerTotal, 'burst receipt application completed for all 120 adds').toBeGreaterThanOrEqual(120)
    expect(report.serverCurrent, 'burst receipt settled and raised _server_current').toBe(true)
    expect(report.doc.throws, 'zero native history throws in document').toBe(0)
    expect(applyErrors, 'zero remote change application errors').toEqual([])
    expect(pageErrors, 'zero uncaught page errors').toEqual([])
    expect(jsConsoleErrors, 'zero unexpected JS console errors').toEqual([])
    await expect(page.locator('.sync-sign.failed, .sync-sign.stopped'), 'no failed or stopped sync sign after burst').toHaveCount(0)
    expect(report.browserState, 'final browser history entry updated in place with final orderHash').toEqual({
      index: 0,
      run: before.run,
      editorText: '',
      final: true,
      orderHash: report.expectedOrderHash,
    })
    expect(report.browserState.orderHash, 'orderHash advanced past pre-burst order').not.toBe(before.orderHash)
    expect(report.sessionCopy, 'session history copy matches final browser state').toEqual({
      index: 0,
      editorText: '',
      final: true,
      orderHash: report.expectedOrderHash,
    })
    const afterFold = await page.evaluate(() => ({
      hideIndex: (window as unknown as { __hideIndex: number }).__hideIndex,
      stateHideIndex: history.state?.hideIndex as number | undefined,
      tailIdAtNewFold: window.__items[(window as unknown as { __hideIndex: number }).__hideIndex - 1]?.id as string,
      totalItems: window.__items.length,
    }))
    expect(afterFold.hideIndex, 'growing expanded fold advanced by all 120 adds').toBe(before.hideIndex + 120)
    expect(afterFold.stateHideIndex, 'committed history.state.hideIndex matches grown fold').toBe(before.hideIndex + 120)
    expect(afterFold.tailIdAtNewFold, 'pre-burst tail item remains at the grown fold edge').toBe(before.tailId)
    expect(afterFold.hideIndex, 'oldest seeded items remain folded below grown cutoff').toBeLessThan(afterFold.totalItems)
    expect(report.burst.pushState, 'zero native pushes during burst').toBe(0)
    expect(report.burst.rank, 'at least one rank replacement persisted final order').toBeGreaterThanOrEqual(1)
    const maxRankAttempts = report.burstSpanMs < 240 ? 1 : Math.floor((report.burstSpanMs + 10) / 250) + 1
    expect(
      report.burst.ownedReplaceState,
      `all owned replacements (${report.burst.ownedReplaceState}: rank=${report.burst.rank}, scroll=${report.burst.scroll}, other=${report.burst.other}, router=${report.burst.router}) bounded by 250 ms intervals over ${report.burstSpanMs} ms`,
    ).toBeLessThanOrEqual(maxRankAttempts)

    // Verify Forward is intact
    await page.goForward()
    await expect(mindbox(page), 'Forward still restores the ahead query').toHaveValue(AHEAD, { timeout: 10_000 })
    expect(
      await page.evaluate(() => [history.state?.index, history.state?.editorText]),
      'Forward landed on entry 1 intact',
    ).toEqual([1, AHEAD])
  } finally {
    await page.close().catch(() => {})
    const allCleanupIds = [...foldSeedIds, ...burstIds]
    for (let i = 0; i < allCleanupIds.length; i += 100) {
      try {
        const delBatch = firestore().batch()
        for (const id of allCleanupIds.slice(i, i + 100)) delBatch.delete(firestore().collection('items').doc(id))
        await delBatch.commit()
      } catch {
        cleanupRefusals++
      }
    }
  }
  expect(cleanupRefusals, 'server cleanup deleted all 120 burst docs cleanly').toBe(0)
})

// CONTROLLED-TIME FAST CHECKS for passive history coalescing and refusal containment (old Body
// layout, page layout off): overlapping bursts (250 ms non-restarting timer), same-order user
// click while a remote reorder is pending (must compare against pending view so Forward is kept)
// and same-order remote modify, hidden-only traffic (zero history writes), forced WebKit-style
// rate-limit SecurityError refusal (bookkeeping intact, session copy uncommitted until native
// success, warn once, at most one delayed retry), and stale cancellation on traversal and
// superseding writes
test('history passive coalescing fast checks: overlapping bursts, same order, hidden-only traffic, forced refusal, and stale cancellation on controlled time', async ({
  page,
}) => {
  type CtlCall = {
    kind: 'replaceState' | 'pushState'
    index: number | null
    editorText: string | null
    orderHash: string | null
    scrollPosition: number | null
    scrolledToTop: boolean | null
    threw: boolean
  }
  type HistCtl = {
    calls: CtlCall[]
    failNext: number
    failMsg: string
    warns: string[]
  }

  await page.addInitScript(() => {
    const ctl: HistCtl = {
      calls: [],
      failNext: 0,
      failMsg: 'Attempt to use history.replaceState() more than 100 times per 10 seconds',
      warns: [],
    }
    ;(window as unknown as { __e2e_hist_ctl?: HistCtl }).__e2e_hist_ctl = ctl
    for (const kind of ['replaceState', 'pushState'] as const) {
      const real = History.prototype[kind]
      History.prototype[kind] = function (this: History, ...args: Parameters<History['replaceState']>) {
        const next = (args[0] && typeof args[0] === 'object' ? args[0] : null) as Record<string, unknown> | null
        const isOwned = !!next && typeof next.owner === 'string' && next.unknown !== true
        const rec: CtlCall = {
          kind,
          index: typeof next?.index === 'number' ? next.index : null,
          editorText: typeof next?.editorText === 'string' ? next.editorText : null,
          orderHash: typeof next?.orderHash === 'string' ? next.orderHash : null,
          scrollPosition: typeof next?.scrollPosition === 'number' ? next.scrollPosition : null,
          scrolledToTop: typeof next?.scrolledToTop === 'boolean' ? next.scrolledToTop : null,
          threw: false,
        }
        if (isOwned) ctl.calls.push(rec)
        if (kind === 'replaceState' && isOwned && ctl.failNext > 0) {
          ctl.failNext--
          rec.threw = true
          throw new DOMException(ctl.failMsg, 'SecurityError')
        }
        try {
          return real.apply(this, args)
        } catch (err) {
          rec.threw = true
          throw err
        }
      }
    }
    const origWarn = console.warn.bind(console)
    console.warn = (...args: unknown[]) => {
      const text = args.map(a => (typeof a === 'string' ? a : String(a))).join(' ')
      if (/rate[- ]limit|replaceState/i.test(text)) ctl.warns.push(text)
      return origWarn(...args)
    }
  })

  const pageErrors: string[] = []
  const applyErrors: string[] = []
  page.on('pageerror', err => void pageErrors.push(err.message))
  page.on('console', msg => {
    if (msg.type() === 'error' && msg.text().includes('could not apply remote change')) applyErrors.push(msg.text())
  })

  const runTag = `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`
  const createdIds: string[] = []
  let cleanupRefusals = 0

  const addVisible = async (suffix: string, text: string, time = Date.now() + 120_000) => {
    const id = `e2e_fast_${runTag}_${suffix}`
    createdIds.push(id)
    const { encryptWithSecret } = await import('../../src/crypto.js')
    const cipher = await encryptWithSecret(JSON.stringify({ time, attr: null, text }), secretFor(ALICE, PHRASE))
    await firestore().collection('items').doc(id).set({ user: ALICE.uid, time, text: null, attr: null, cipher })
    return { id, time }
  }

  // Pump incoming Firestore emulator deliveries under a paused clock using zero-advance ticks
  // (plus at most 20 ms total across the whole wait if an internal timer needs a 1 ms nudge) so
  // I/O stalls can never advance fake time across a 250 ms passive history window
  const waitRemoteUnderPause = async (pred: () => Promise<boolean>, label: string) => {
    const deadline = Date.now() + 20_000
    let iters = 0
    let nudged = 0
    while (Date.now() < deadline) {
      if (await pred()) return
      await new Promise(r => setTimeout(r, 20))
      await page.clock.runFor(0)
      iters++
      if (iters % 10 === 0 && nudged < 20) {
        await page.clock.runFor(1)
        nudged++
      }
    }
    throw new Error(`timed out under paused clock waiting for ${label}`)
  }

  const readState = () =>
    page.evaluate(() => {
      const w = window as unknown as {
        __e2e_hist_ctl: HistCtl
        _hash: (s: string) => string
        _history: ({ orderHash?: string; index?: number; final?: boolean; editorText?: string; scrollPosition?: number } | undefined)[]
        _history_index: number
        _history_update_pending?: boolean
      }
      const orderShown = w._hash(window.__items.map(i => i.id).join())
      const session = w._history[w._history_index]
      return {
        callsLen: w.__e2e_hist_ctl.calls.length,
        warnsLen: w.__e2e_hist_ctl.warns.length,
        pending: !!w._history_update_pending,
        orderShown,
        browser: {
          index: history.state?.index,
          editorText: history.state?.editorText,
          final: history.state?.final,
          orderHash: history.state?.orderHash,
          scrollPosition: history.state?.scrollPosition,
        },
        session: session
          ? {
              index: session.index,
              editorText: session.editorText,
              final: session.final,
              orderHash: session.orderHash,
              scrollPosition: session.scrollPosition,
            }
          : null,
      }
    })

  const callsSince = (n: number) =>
    page.evaluate(idx => (window as unknown as { __e2e_hist_ctl: HistCtl }).__e2e_hist_ctl.calls.slice(idx), n)

  try {
    await page.clock.install()
    const seedLabel = `#e2e_fast_seed_${runTag}`
    const seed = await addVisible('seed', `${seedLabel} anchor item for fast checks`, Date.now() - 10_000)

    await loadReturning(page)
    await page.evaluate(key => localStorage.removeItem(key), SCROLLER_PREF_KEY)
    expect(
      await page.evaluate(() => ({
        mode: window._scroller_mode,
        dataScroller: document.documentElement.getAttribute('data-scroller'),
      })),
      'old Body layout with page layout off',
    ).toEqual({ mode: 'body', dataScroller: null })

    await instanceRecorded(page)
    await expect
      .poll(
        () =>
          page.evaluate(
            id =>
              window._server_confirmed &&
              window._server_current &&
              window.__hiddenAuthoritative &&
              window.__items.some(i => i.id === id) &&
              window.__items.every(i => i.savedId && !i.saving),
            seed.id,
          ),
        { message: 'settled returning notebook with seed item', timeout: 20_000 },
      )
      .toBe(true)

    // Move onto a NON-launch final entry (#seedLabel at index 1) with Forward available (#ahead at index 2)
    await page.evaluate(() => {
      const btn = Object.assign(document.createElement('button'), { id: 'e2e-fast-btn', textContent: 'act' })
      Object.assign(btn.style, { position: 'fixed', top: '40px', left: '40px', zIndex: '1000' })
      btn.addEventListener('click', () => {
        const fn = (window as unknown as { __e2e_fast_click?: () => void }).__e2e_fast_click
        fn?.()
      })
      document.body.appendChild(btn)
    })
    const trustedClick = async (setup: () => void | Promise<void>) => {
      await setup()
      await page.locator('#e2e-fast-btn').click()
    }
    await trustedClick(() =>
      page.evaluate(label => {
        ;(window as unknown as { __e2e_fast_click?: () => void }).__e2e_fast_click = () => {
          ;(window._item(label) as unknown as { select: () => void }).select()
        }
      }, seedLabel),
    )
    await expect
      .poll(() => page.evaluate(() => [history.state?.index, history.state?.editorText, history.state?.final]), { timeout: 10_000 })
      .toEqual([1, seedLabel, true])

    const AHEAD = `#e2e_fast_ahead_${runTag}`
    await focusMindbox(page)
    await mindbox(page).fill(AHEAD)
    await expect
      .poll(
        () =>
          page.evaluate(() => {
            const w = window as unknown as { _history_update_pending?: boolean; _editor_change_pending?: boolean }
            return [history.state?.index, history.state?.editorText, !!w._history_update_pending || !!w._editor_change_pending]
          }),
        { timeout: 10_000 },
      )
      .toEqual([2, AHEAD, false])

    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur?.())
    await page.goBack()
    await expect
      .poll(
        () =>
          page.evaluate(() => {
            const w = window as unknown as { _history_update_pending?: boolean; _popstate_scroll_pending?: boolean }
            return [history.state?.index, history.state?.editorText, history.state?.final, !!w._history_update_pending || !!w._popstate_scroll_pending]
          }),
        { timeout: 10_000 },
      )
      .toEqual([1, seedLabel, true, false])

    const seedTime = () =>
      page.evaluate(
        id => (window.__items.find(i => i.id === id) as unknown as { time: number }).time,
        seed.id,
      )
    const seedTimeAfterBack = await seedTime()

    // Freeze the controlled clock from here
    await page.clock.pauseAt(Date.now() + 1_000)
    const nowTime = () => page.evaluate(() => Date.now())

    // (A0) HIDDEN-LOG RESTART: a remote reorder whose first pass promotes an unpromoted editing
    // #log item past a toggle boundary (restarting onEditorChange at line 4651) still carries
    // `remote = true` into the second pass so it defers instead of writing immediately
    const logMatch1 = await addVisible('logm1', `#e2e_fast_logm1_${runTag} matching ${seedLabel}`, Date.now() + 180_001)
    const logMatch2 = await addVisible('logm2', `#e2e_fast_logm2_${runTag} matching ${seedLabel}`, Date.now() + 180_002)
    const logMatch3 = await addVisible('logm3', `#e2e_fast_logm3_${runTag} matching ${seedLabel}`, Date.now() + 180_003)
    await waitRemoteUnderPause(
      () =>
        page.evaluate(
          ids => ids.every(id => window.__items.some(i => i.id === id)),
          [logMatch1.id, logMatch2.id, logMatch3.id],
        ),
      'logMatch1..3',
    )
    const logNonMatch = await addVisible('lognm', `#e2e_fast_lognm_${runTag} non-matching anchor`, Date.now() + 170_000)
    await waitRemoteUnderPause(() => page.evaluate(id => window.__items.some(i => i.id === id), logNonMatch.id), 'logNonMatch')
    const hiddenLog = await addVisible('logh', `#e2e_fast_logh_${runTag} #_log hidden editor`, Date.now() - 365 * 24 * 3600 * 1000)
    await waitRemoteUnderPause(() => page.evaluate(id => window.__items.some(i => i.id === id), hiddenLog.id), 'hiddenLog')
    await page.clock.runFor(300)
    const logStart = await readState()
    await page.evaluate(id => {
      const it = window.__items.find(i => i.id === id) as unknown as { editing: boolean; editingPromoted: boolean }
      it.editing = true
      it.editingPromoted = false
    }, hiddenLog.id)
    const logTrig = await addVisible('logt', `#e2e_fast_logt_${runTag} trigger hidden-log restart`, Date.now() + 190_000)
    await waitRemoteUnderPause(() => page.evaluate(id => window.__items.some(i => i.id === id), logTrig.id), 'logTrig')
    expect(
      await page.evaluate(id => (window.__items.find(i => i.id === id) as unknown as { editingPromoted: boolean }).editingPromoted, hiddenLog.id),
      'A0 premise: remote add took the hidden-log restart path (editingPromoted flipped to true)',
    ).toBe(true)
    expect(await callsSince(logStart.callsLen), 'A0: restarted remote pass deferred instead of writing immediately').toEqual([])
    expect((await readState()).pending, 'A0: pending history write armed after hidden-log restart').toBe(true)
    await page.clock.runFor(260)
    expect((await callsSince(logStart.callsLen)).length, 'A0: restarted remote pass committed once after 250 ms').toBe(1)
    await page.evaluate(id => {
      const it = window.__items.find(i => i.id === id) as unknown as { editing: boolean; editingPromoted: boolean }
      it.editing = false
      it.editingPromoted = false
    }, hiddenLog.id)

    // (A) OVERLAPPING BURSTS: first add arms 250 ms timer, second add at +100 ms updates proposal
    // WITHOUT restarting the timer, single commit fires at 250 ms from first add
    const aStart = await readState()
    const a1 = await addVisible('a1', `#e2e_fast_a1_${runTag} burst one`, Date.now() + 200_000)
    await waitRemoteUnderPause(() => page.evaluate(id => window.__items.some(i => i.id === id), a1.id), 'fast_a1')
    const tA1 = await nowTime()
    const afterA1 = await readState()
    expect(await seedTime(), 'A1: remote add preserves kept seed time after Back').toBe(seedTimeAfterBack)
    expect(afterA1.pending, 'A1: passive remote reorder leaves pending write armed').toBe(true)
    expect(await callsSince(aStart.callsLen), 'A1: zero native history writes before 250 ms').toEqual([])
    expect(afterA1.browser.orderHash, 'A1: browser state still holds pre-burst hash before flush').toBe(aStart.browser.orderHash)

    await page.clock.runFor(100)
    const a2 = await addVisible('a2', `#e2e_fast_a2_${runTag} burst two`, Date.now() + 200_001)
    await waitRemoteUnderPause(() => page.evaluate(id => window.__items.some(i => i.id === id), a2.id), 'fast_a2')
    const afterA2 = await readState()
    expect(await seedTime(), 'A2: second remote add preserves kept seed time after Back').toBe(seedTimeAfterBack)
    expect(afterA2.pending, 'A2: still pending inside original 250 ms window').toBe(true)
    expect(await callsSince(aStart.callsLen), 'A2: still zero native writes before 250 ms from A1').toEqual([])

    // Advance past 250 ms from A1 (still well before 250 ms from A2, proving timer was NOT restarted)
    const remainA = Math.max(1, tA1 + 255 - (await nowTime()))
    await page.clock.runFor(remainA)
    const flushedA = await readState()
    const aCalls = await callsSince(aStart.callsLen)
    expect(aCalls.length, 'A: overlapping burst flushed in exactly 1 native replaceState').toBe(1)
    expect(aCalls[0].kind, 'A: flush used replaceState, not pushState').toBe('replaceState')
    expect(flushedA.pending, 'A: pending cleared after flush').toBe(false)
    expect(flushedA.browser.orderHash, 'A: browser state holds latest orderHash of A1+A2').toBe(flushedA.orderShown)
    expect(flushedA.session?.orderHash, 'A: session copy matches latest orderHash').toBe(flushedA.orderShown)
    expect(flushedA.browser.final, 'A: entry stays final').toBe(true)

    // (B) SAME ORDER:
    // Helper for the repeated same-order trusted touch of the leading item (index 0)
    const touchLeadingItem = () =>
      trustedClick(() =>
        page.evaluate(() => {
          ;(window as unknown as { __e2e_fast_click?: () => void }).__e2e_fast_click = () => {
            ;(window._item(window.__items[0].id) as unknown as { touch: () => void }).touch()
          }
        }),
      )
    const verifyForwardIntact = async (label: string) => {
      await page.goForward()
      await waitRemoteUnderPause(
        () => page.evaluate(ahead => history.state?.index === 2 && history.state?.editorText === ahead, AHEAD),
        `${label}: Forward to original AHEAD`,
      )
      await page.clock.runFor(300)
      const fwd = await readState()
      expect([fwd.browser.index, fwd.browser.editorText], `${label}: original Forward destination intact`).toEqual([2, AHEAD])
      await page.goBack()
      await waitRemoteUnderPause(
        () => page.evaluate(lbl => history.state?.index === 1 && history.state?.editorText === lbl, seedLabel),
        `${label}: Back to entry 1`,
      )
      await page.clock.runFor(300)
    }

    // B1 (Order 1): from clean baseline, while a remote reorder (b1) is pending on a non-launch
    // final entry, a same-order user click compares against the displayed view so it does NOT push
    // or lose Forward
    const bStart = await readState()
    expect([bStart.pending, bStart.browser.index, bStart.browser.orderHash], 'B1 premise: clean baseline on entry 1').toEqual([
      false,
      1,
      bStart.orderShown,
    ])
    const b1 = await addVisible('b1', `#e2e_fast_b1_${runTag} pending before click`, Date.now() + 200_002)
    await waitRemoteUnderPause(() => page.evaluate(id => window.__items.some(i => i.id === id), b1.id), 'fast_b1')
    const beforeClickB1 = await readState()
    expect(beforeClickB1.pending, 'B1: b1 reorder is pending').toBe(true)
    await touchLeadingItem()
    const afterClickB1 = await readState()
    expect(afterClickB1.orderShown, 'B1: shown order unchanged after same-order click').toBe(beforeClickB1.orderShown)
    expect(afterClickB1.browser.index, 'B1: same-order user click did not push a new entry').toBe(1)
    expect(
      (await callsSince(bStart.callsLen)).filter(c => c.kind === 'pushState').length,
      'B1: zero pushState calls on same-order click during pending reorder',
    ).toBe(0)
    await page.clock.runFor(260)
    const flushedB1 = await readState()
    expect(flushedB1.pending, 'B1: pending flushed cleanly after 250 ms').toBe(false)
    expect(flushedB1.browser.orderHash, 'B1: entry holds b1 orderHash').toBe(flushedB1.orderShown)
    await verifyForwardIntact('B1')

    // B2: remote modify that changes text without changing time or order writes zero history
    const b2Start = await readState()
    const { encryptWithSecret } = await import('../../src/crypto.js')
    const modCipher = await encryptWithSecret(
      JSON.stringify({ time: b1.time, attr: null, text: `#e2e_fast_b1_${runTag} same-order text edit` }),
      secretFor(ALICE, PHRASE),
    )
    await firestore().collection('items').doc(b1.id).update({ cipher: modCipher })
    await waitRemoteUnderPause(
      () => page.evaluate(id => window.__items.find(i => i.id === id)?.savedText?.includes('same-order text edit') ?? false, b1.id),
      'fast_b1_modify',
    )
    await page.clock.runFor(500)
    expect(await callsSince(b2Start.callsLen), 'B2: same-order remote modify performs zero history writes').toEqual([])

    // (C) HIDDEN-ONLY TRAFFIC: hidden add, modify (waiting for v === 2 before delete), and delete perform zero history writes
    const cStart = await readState()
    const hiddenId = `e2e_fast_hidden_${runTag}`
    const hiddenName = `global_store_${seed.id}`
    createdIds.push(hiddenId)
    await writeHiddenStore(hiddenId, hiddenName, { v: 1 })
    await waitRemoteUnderPause(
      () =>
        page.evaluate(
          ([n, id]) => window.__hiddenSettled(n) && (window._item(id) as unknown as { _global_store?: { v?: number } })._global_store?.v === 1,
          [hiddenName, seed.id] as const,
        ),
      'hidden add v=1',
    )
    await page.clock.runFor(500)
    await writeHiddenStore(hiddenId, hiddenName, { v: 2 })
    await waitRemoteUnderPause(
      () => page.evaluate(id => (window._item(id) as unknown as { _global_store?: { v?: number } })._global_store?.v === 2, seed.id),
      'hidden modify v=2',
    )
    await page.clock.runFor(500)
    await firestore().collection('items').doc(hiddenId).delete()
    await waitRemoteUnderPause(() => page.evaluate(n => !window.__hiddenSettled(n), hiddenName), 'hidden remove')
    createdIds.pop()
    await page.clock.runFor(500)
    expect(await callsSince(cStart.callsLen), 'C: hidden-only add/modify/remove perform zero history writes').toEqual([])
    expect((await readState()).pending, 'C: no pending history write from hidden traffic').toBe(false)

    // (D) FORCED REFUSAL: WebKit-style rate-limit SecurityError on passive write is contained,
    // warns once, leaves session copy uncommitted until native success, and allows at most one
    // delayed retry of a still-current proposal
    const d1Start = await readState()
    await page.evaluate(() => {
      ;(window as unknown as { __e2e_hist_ctl: HistCtl }).__e2e_hist_ctl.failNext = 1
    })
    const d1 = await addVisible('d1', `#e2e_fast_d1_${runTag} refused once`, Date.now() + 200_003)
    await waitRemoteUnderPause(() => page.evaluate(id => window.__items.some(i => i.id === id), d1.id), 'fast_d1')
    await page.clock.runFor(260)
    const afterRefusal1 = await readState()
    const d1CallsAfterFail = await callsSince(d1Start.callsLen)
    expect(d1CallsAfterFail.length, 'D1: first flush attempted once and threw').toBe(1)
    expect(d1CallsAfterFail[0].threw, 'D1: injected SecurityError fired').toBe(true)
    expect(afterRefusal1.browser.orderHash, 'D1: browser state stayed at prior hash on refusal').toBe(d1Start.browser.orderHash)
    expect(afterRefusal1.session?.orderHash, 'D1: session copy did not commit on failed native call').toBe(d1Start.session?.orderHash)
    expect(afterRefusal1.warnsLen, 'D1: warned once on rate-limit refusal').toBe(1)
    expect(afterRefusal1.pending, 'D1: single delayed retry is armed').toBe(true)

    await page.clock.runFor(10_200)
    const afterRetry1 = await readState()
    const d1CallsAfterRetry = await callsSince(d1Start.callsLen)
    expect(d1CallsAfterRetry.length, 'D1: single delayed retry ran once and succeeded').toBe(2)
    expect(d1CallsAfterRetry[1].threw, 'D1: delayed retry succeeded').toBe(false)
    expect(afterRetry1.pending, 'D1: pending cleared after successful retry').toBe(false)
    expect(afterRetry1.browser.orderHash, 'D1: browser state updated after retry').toBe(afterRetry1.orderShown)
    expect(afterRetry1.session?.orderHash, 'D1: session copy committed after retry success').toBe(afterRetry1.orderShown)

    // D2: repeated refusal allows at most ONE retry (no infinite retry loop) and still warns once
    const d2Start = await readState()
    expect([d2Start.pending, d2Start.browser.index, d2Start.browser.orderHash], 'D2 premise: clean baseline on entry 1').toEqual([
      false,
      1,
      d2Start.orderShown,
    ])
    await page.evaluate(() => {
      ;(window as unknown as { __e2e_hist_ctl: HistCtl }).__e2e_hist_ctl.failNext = 5
    })
    const d2 = await addVisible('d2', `#e2e_fast_d2_${runTag} refused twice`, Date.now() + 200_004)
    await waitRemoteUnderPause(() => page.evaluate(id => window.__items.some(i => i.id === id), d2.id), 'fast_d2')
    await page.clock.runFor(260)
    await page.clock.runFor(10_200)
    await page.clock.runFor(30_000)
    const afterD2 = await readState()
    const d2Calls = await callsSince(d2Start.callsLen)
    expect(d2Calls.length, 'D2: initial attempt plus at most one delayed retry (2 attempts total)').toBe(2)
    expect(afterD2.pending, 'D2: pending stops after single retry is refused').toBe(false)
    expect(afterD2.warnsLen, 'D2: still warned only once across repeated refusals').toBe(1)
    await page.evaluate(() => {
      ;(window as unknown as { __e2e_hist_ctl: HistCtl }).__e2e_hist_ctl.failNext = 0
    })

    // Order 3 (retry exhaustion without traversal): refusals are off, pending is null, browser
    // still holds the pre-D2 hash; a same-order trusted touch compares against the displayed view,
    // makes zero pushes, and keeps the original Forward destination intact
    expect(afterD2.browser.orderHash, 'Order 3 premise: browser still holds stale pre-D2 hash').toBe(d2Start.browser.orderHash)
    expect(afterD2.browser.orderHash, 'Order 3 premise: displayed order differs from stale browser hash').not.toBe(afterD2.orderShown)
    const order3CallsStart = afterD2.callsLen
    await touchLeadingItem()
    const afterOrder3 = await readState()
    expect(afterOrder3.orderShown, 'Order 3: shown order unchanged after same-order click').toBe(afterD2.orderShown)
    expect(
      (await callsSince(order3CallsStart)).filter(c => c.kind === 'pushState').length,
      'Order 3: zero pushState calls after retry exhaustion',
    ).toBe(0)
    expect(afterOrder3.browser.index, 'Order 3: remained on entry 1').toBe(1)
    await verifyForwardIntact('Order 3')

    // D3: passive scroll timer refusal is contained without pageerror
    const d3Start = await readState()
    await page.evaluate(() => {
      ;(window as unknown as { __e2e_hist_ctl: HistCtl }).__e2e_hist_ctl.failNext = 1
      document.body.scrollTop = 120
      document.body.dispatchEvent(new Event('scroll'))
    })
    await page.clock.runFor(260)
    const d3Calls = await callsSince(d3Start.callsLen)
    expect(d3Calls.some(c => c.threw), 'D3: scroll timer hit injected rate-limit refusal without throwing uncaught').toBe(true)
    await page.clock.runFor(10_200)
    // Return entry 1 to headerTop (matching AHEAD) so Order 2's Back restore triggers no correcting scroll
    await page.evaluate(() => {
      const h = (document.querySelector('.header') as HTMLElement).offsetTop
      document.body.scrollTop = h
      document.body.dispatchEvent(new Event('scroll'))
    })
    await page.clock.runFor(300)

    // (E) STALE CANCELLATION:
    // Establish a clean baseline on entry 1 (flushed browser hash === displayed orderHash) before E1
    const e1Base = await addVisible('e1base', `#e2e_fast_e1base_${runTag} clean baseline for E1`, Date.now() + 200_004)
    await waitRemoteUnderPause(() => page.evaluate(id => window.__items.some(i => i.id === id), e1Base.id), 'fast_e1base')
    await page.clock.runFor(260)

    // E1: traversal (Forward) before 250 ms cancels pending write so it never replays onto entry 2
    const e1Start = await readState()
    expect([e1Start.pending, e1Start.browser.index, e1Start.browser.orderHash], 'E1 premise: clean baseline on entry 1').toEqual([
      false,
      1,
      e1Start.orderShown,
    ])
    const e1 = await addVisible('e1', `#e2e_fast_e1_${runTag} cancelled by forward`, Date.now() + 200_005)
    await waitRemoteUnderPause(() => page.evaluate(id => window.__items.some(i => i.id === id), e1.id), 'fast_e1')
    expect((await readState()).pending, 'E1: pending armed on entry 1 before Forward').toBe(true)
    const beforeFwdCalls = (await readState()).callsLen
    await page.goForward()
    await waitRemoteUnderPause(
      () => page.evaluate(ahead => history.state?.index === 2 && history.state?.editorText === ahead, AHEAD),
      'Forward onto entry 2',
    )
    await page.clock.runFor(11_000)
    const afterE1 = await readState()
    const e1PostFwdCalls = await callsSince(beforeFwdCalls)
    expect(afterE1.browser.index, 'E1: Forward reached entry 2 (also proves B1 kept Forward intact)').toBe(2)
    expect(afterE1.browser.editorText, 'E1: entry 2 query untouched by stale pending write').toBe(AHEAD)
    expect(
      e1PostFwdCalls.filter(c => c.editorText === seedLabel).length,
      'E1: stale entry-1 proposal never replayed after Forward',
    ).toBe(0)
    expect(e1Start.browser.index, 'E1 premise: started on entry 1').toBe(1)

    // Order 2 (Forward before timer -> Back restore -> same-order trusted touch before E2 adds
    // anything): e1 remains in __items while restore suppressed recording so browser still holds
    // e1Start's old hash; touching the leading item compares against the displayed view, makes zero
    // pushes, and keeps original Forward destination AHEAD intact
    await page.goBack()
    await waitRemoteUnderPause(
      () => page.evaluate(lbl => history.state?.index === 1 && history.state?.editorText === lbl, seedLabel),
      'Back onto entry 1',
    )
    await page.clock.runFor(300)
    const beforeOrder2 = await readState()
    expect(beforeOrder2.pending, 'Order 2 premise: no pending timer after Forward+Back restore').toBe(false)
    expect(beforeOrder2.browser.orderHash, 'Order 2 premise: browser still holds stale pre-E1 hash').toBe(e1Start.browser.orderHash)
    expect(beforeOrder2.browser.orderHash, 'Order 2 premise: restored displayed order differs from stale browser hash').not.toBe(
      beforeOrder2.orderShown,
    )
    await touchLeadingItem()
    const afterOrder2 = await readState()
    expect(afterOrder2.orderShown, 'Order 2: shown order unchanged after same-order click').toBe(beforeOrder2.orderShown)
    expect(
      (await callsSince(beforeOrder2.callsLen)).filter(c => c.kind === 'pushState').length,
      'Order 2: zero pushState calls after Forward+Back restore',
    ).toBe(0)
    expect(afterOrder2.browser.index, 'Order 2: remained on entry 1').toBe(1)
    await verifyForwardIntact('Order 2')

    // E2: superseding user push before 250 ms flushes pending on departed entry and leaves no stale timer
    const e2 = await addVisible('e2', `#e2e_fast_e2_${runTag} flushed before push referencing ${seedLabel}`, Date.now() + 200_006)
    await waitRemoteUnderPause(() => page.evaluate(id => window.__items.some(i => i.id === id), e2.id), 'fast_e2')
    const pendingE2 = await readState()
    expect(pendingE2.pending, 'E2: pending armed before superseding push').toBe(true)
    const NEXT_Q = `#e2e_fast_e2_${runTag}`
    await trustedClick(() =>
      page.evaluate(q => {
        ;(window as unknown as { __e2e_fast_click?: () => void }).__e2e_fast_click = () => {
          ;(window._item(q) as unknown as { select: () => void }).select()
        }
      }, NEXT_Q),
    )
    await page.clock.runFor(10)
    const afterPushE2 = await readState()
    expect(afterPushE2.browser.index, 'E2: user action pushed entry 2').toBe(2)
    expect(afterPushE2.browser.editorText?.trim(), 'E2: entry 2 holds selected query').toBe(NEXT_Q)
    const departedCopy = await page.evaluate(
      () => (window as unknown as { _history: ({ orderHash?: string } | undefined)[] })._history[1]?.orderHash,
    )
    expect(departedCopy, 'E2: departed entry 1 flushed pending orderHash before push').toBe(pendingE2.orderShown)
    const postPushCount = afterPushE2.callsLen
    await page.clock.runFor(11_000)
    const postPushCalls = await callsSince(postPushCount)
    expect(
      postPushCalls.filter(c => c.index === 1 || c.editorText === seedLabel),
      'E2: zero stale entry-1 writes fired after superseding push',
    ).toEqual([])
    const finalE2 = await readState()
    expect(finalE2.pending, 'E2: all history updates settled after push').toBe(false)
    expect(finalE2.browser.index, 'E2: browser remained on entry 2').toBe(2)
    expect(finalE2.browser.editorText?.trim(), 'E2: entry 2 query stayed intact').toBe(NEXT_Q)

    // Deliberate plain tag click on seedLabel from e2 still soft-touches seed
    const seedTimeBeforeClick = await seedTime()
    await page.clock.runFor(1_000)
    const seedTagMark = page.locator(`#item-${e2.id} mark[title="${seedLabel}"]`).first()
    await expect(seedTagMark, 'premise: e2 renders clickable tag mark for seedLabel').toBeVisible({ timeout: 5_000 })
    await seedTagMark.click()
    await page.clock.runFor(10)
    expect(await seedTime(), 'deliberate plain tag click soft-touches seed').toBeGreaterThan(seedTimeBeforeClick)

    // (F) BACK RESTORE DATA (Requirement 4):
    // F1 (growing expanded fold): expand past automatic fold to N, insert 1 remote item ahead
    // so hideIndex grows to N+1, go Back before flush, Forward restores N+1 and post-change tail ID
    await page.clock.runFor(300)
    const f1EntryIndex = await page.evaluate(() => history.state?.index as number)
    const f1EntryQuery = await page.evaluate(() => history.state?.editorText as string)
    const f1PrevIndex = f1EntryIndex - 1
    const f1AutoFold = await page.evaluate(() => (window as unknown as { __hideIndex: number }).__hideIndex)
    await page.locator('.toggle.show').first().click()
    await page.clock.runFor(10)
    const f1Expanded = await page.evaluate(() => ({
      hideIndex: (window as unknown as { __hideIndex: number }).__hideIndex,
      stateHideIndex: history.state?.hideIndex as number | undefined,
      total: window.__items.length,
      tailId: window.__items[(window as unknown as { __hideIndex: number }).__hideIndex - 1]?.id as string,
      pending: !!(window as unknown as { _history_update_pending?: boolean })._history_update_pending,
    }))
    expect(f1Expanded.hideIndex, 'F1 premise: expanded fold exceeds automatic fold').toBeGreaterThan(f1AutoFold)
    expect(f1Expanded.hideIndex, 'F1 premise: items remain hidden past expanded fold').toBeLessThan(f1Expanded.total)
    expect(f1Expanded.stateHideIndex, 'F1 premise: expanded fold committed').toBe(f1Expanded.hideIndex)
    expect(f1Expanded.pending, 'F1 premise: settled before insert').toBe(false)
    await page.clock.runFor(500)
    const gf1 = await addVisible('gf1', `#e2e_fast_gf1_${runTag} matching ${seedLabel}`, Date.now() + 200_010)
    await waitRemoteUnderPause(() => page.evaluate(id => window.__items.some(i => i.id === id), gf1.id), 'fast_gf1')
    const f1BeforeBack = await page.evaluate(() => ({
      hideIndex: (window as unknown as { __hideIndex: number }).__hideIndex,
      stateHideIndex: history.state?.hideIndex as number | undefined,
      tailIdAtNew: window.__items[(window as unknown as { __hideIndex: number }).__hideIndex - 1]?.id as string,
      pending: !!(window as unknown as { _history_update_pending?: boolean })._history_update_pending,
      callsLen: (window as unknown as { __e2e_hist_ctl: HistCtl }).__e2e_hist_ctl.calls.length,
    }))
    expect(f1BeforeBack.pending, 'F1 premise: pending rank write armed before Back').toBe(true)
    expect(f1BeforeBack.hideIndex, 'F1 premise: hideIndex grew to N+1 before Back').toBe(f1Expanded.hideIndex + 1)
    expect(f1BeforeBack.stateHideIndex, 'F1 premise: browser entry still holds uncommitted N').toBe(f1Expanded.hideIndex)
    expect(f1BeforeBack.tailIdAtNew, 'F1 premise: old tail moved to index N').toBe(f1Expanded.tailId)
    await page.goBack()
    await waitRemoteUnderPause(
      () => page.evaluate(idx => history.state?.index === idx, f1PrevIndex),
      'F1 Back before flush',
    )
    await page.clock.runFor(300)
    const f1BackCalls = await callsSince(f1BeforeBack.callsLen)
    expect(
      f1BackCalls.filter(c => c.index === f1EntryIndex || c.editorText === f1EntryQuery),
      'F1: departed proposal never flushed onto Back destination',
    ).toEqual([])
    await page.goForward()
    await waitRemoteUnderPause(
      () => page.evaluate(idx => history.state?.index === idx, f1EntryIndex),
      'F1 Forward onto entry',
    )
    await page.clock.runFor(300)
    const f1AfterFwd = await page.evaluate(() => ({
      hideIndex: (window as unknown as { __hideIndex: number }).__hideIndex,
      tailIdAtNew: window.__items[(window as unknown as { __hideIndex: number }).__hideIndex - 1]?.id as string,
      orderShown: (window as unknown as { _hash: (s: string) => string })._hash(window.__items.map(i => i.id).join()),
      statePos: history.state?.scrollPosition as number | undefined,
      maxScroll: document.body.scrollHeight - window.innerHeight,
      headerTop: (document.querySelector('.header') as HTMLElement).offsetTop,
      callsLen: (window as unknown as { __e2e_hist_ctl: HistCtl }).__e2e_hist_ctl.calls.length,
    }))
    expect(f1AfterFwd.hideIndex, 'F1: Forward restores grown fold N+1').toBe(f1Expanded.hideIndex + 1)
    expect(f1AfterFwd.tailIdAtNew, 'F1: post-change tail ID sits at index N').toBe(f1Expanded.tailId)
    await expect(
      page.locator(`.container[data-item-id="${f1Expanded.tailId}"]`),
      'F1: post-change tail item is visible after Forward',
    ).toBeVisible()

    // F1 subsequent scroll write (Round 6 item 2): before another rank, force a distinct scroll,
    // witness a successful stamp carrying grown hideIndex + corresponding order in BOTH native and
    // session copies, then traverse Back+Forward again and verify the tail stays visible
    const f1ScrollTarget =
      f1AfterFwd.statePos !== undefined && f1AfterFwd.statePos >= 40
        ? f1AfterFwd.statePos - 25
        : Math.min(Math.max(f1AfterFwd.headerTop, 40), Math.max(0, f1AfterFwd.maxScroll))
    expect(f1ScrollTarget, 'F1 scroll premise: distinct target scroll position').not.toBe(f1AfterFwd.statePos)
    await page.evaluate(y => {
      document.body.scrollTop = y
      document.body.dispatchEvent(new Event('scroll'))
    }, f1ScrollTarget)
    await page.clock.runFor(300)
    const f1ScrollCalls = await callsSince(f1AfterFwd.callsLen)
    expect(
      f1ScrollCalls.some(c => c.kind === 'replaceState' && !c.threw),
      'F1 scroll: witnessed a successful replaceState stamp',
    ).toBe(true)
    const f1AfterScroll = await page.evaluate(idx => {
      const sess = (window as unknown as { _history: Record<number, { hideIndex?: number; orderHash?: string; scrollPosition?: number }> })._history[idx]
      return {
        nativeHide: history.state?.hideIndex as number | undefined,
        nativeOrder: history.state?.orderHash as string | undefined,
        nativePos: history.state?.scrollPosition as number | undefined,
        sessionHide: sess?.hideIndex,
        sessionOrder: sess?.orderHash,
        sessionPos: sess?.scrollPosition,
      }
    }, f1EntryIndex)
    expect(f1AfterScroll, 'F1 scroll: both copies carry grown fold N+1, post-change order, and new scroll').toEqual({
      nativeHide: f1Expanded.hideIndex + 1,
      nativeOrder: f1AfterFwd.orderShown,
      nativePos: f1ScrollTarget,
      sessionHide: f1Expanded.hideIndex + 1,
      sessionOrder: f1AfterFwd.orderShown,
      sessionPos: f1ScrollTarget,
    })
    await page.goBack()
    await waitRemoteUnderPause(
      () => page.evaluate(idx => history.state?.index === idx, f1PrevIndex),
      'F1 second Back after scroll stamp',
    )
    await page.clock.runFor(300)
    await page.goForward()
    await waitRemoteUnderPause(
      () => page.evaluate(idx => history.state?.index === idx, f1EntryIndex),
      'F1 second Forward after scroll stamp',
    )
    await page.clock.runFor(300)
    const f1AfterSecondFwd = await page.evaluate(() => ({
      hideIndex: (window as unknown as { __hideIndex: number }).__hideIndex,
      tailIdAtNew: window.__items[(window as unknown as { __hideIndex: number }).__hideIndex - 1]?.id as string,
    }))
    expect(f1AfterSecondFwd.hideIndex, 'F1: grown fold N+1 survives scroll stamp + second traversal').toBe(f1Expanded.hideIndex + 1)
    expect(f1AfterSecondFwd.tailIdAtNew, 'F1: tail ID stays at index N after scroll stamp + second traversal').toBe(f1Expanded.tailId)
    await expect(
      page.locator(`.container[data-item-id="${f1Expanded.tailId}"]`),
      'F1: tail item stays visible after scroll stamp + second traversal',
    ).toBeVisible()

    // F2 (unsaved soft-touched time dropped by remote save): soft-touch A above B, remote save
    // sets A below B (dropping A from unsavedTimes), go Back before flush, Forward keeps A's new
    // saved time and post-change order (does NOT reapply obsolete soft-touched time)
    await page.clock.runFor(500)
    const utALabel = `#e2e_fast_uta_${runTag}`
    const utBLabel = `#e2e_fast_utb_${runTag}`
    const utA = await addVisible('uta', `${utALabel} matching ${seedLabel} soft-touch target`, Date.now() + 200_020)
    await waitRemoteUnderPause(() => page.evaluate(id => window.__items.some(i => i.id === id), utA.id), 'fast_utA')
    await page.clock.runFor(500)
    const utB = await addVisible('utb', `${utBLabel} matching ${seedLabel} newer sibling`, Date.now() + 200_025)
    await waitRemoteUnderPause(() => page.evaluate(id => window.__items.some(i => i.id === id), utB.id), 'fast_utB')
    await page.clock.runFor(300)
    // Soft-touch utA via select, then return to seedLabel so utA ranks ABOVE utB by unsaved time
    await page.clock.runFor(1_000)
    await trustedClick(() =>
      page.evaluate(lbl => {
        ;(window as unknown as { __e2e_fast_click?: () => void }).__e2e_fast_click = () => {
          ;(window._item(lbl) as unknown as { select: () => void }).select()
        }
      }, utALabel),
    )
    await page.clock.runFor(10)
    await trustedClick(() =>
      page.evaluate(lbl => {
        ;(window as unknown as { __e2e_fast_click?: () => void }).__e2e_fast_click = () => {
          ;(window._item(lbl) as unknown as { select: () => void }).select()
        }
      }, seedLabel),
    )
    await page.clock.runFor(10)
    const f2Start = await page.evaluate(
      ([aId, bId]) => {
        const a = window.__items.find(i => i.id === aId) as unknown as { time: number; savedTime: number; index: number }
        const b = window.__items.find(i => i.id === bId) as unknown as { time: number; savedTime: number; index: number }
        const unsaved = (history.state?.unsavedTimes as { id: string; time: number }[] | undefined) ?? []
        return {
          entryIndex: history.state?.index as number,
          aTime: a.time,
          aSaved: a.savedTime,
          aIdx: a.index,
          bTime: b.time,
          bIdx: b.index,
          hasUnsavedA: unsaved.some(u => u.id === aId),
        }
      },
      [utA.id, utB.id] as const,
    )
    expect(f2Start.aIdx, 'F2 premise: soft-touched A ranks above B').toBeLessThan(f2Start.bIdx)
    expect(f2Start.hasUnsavedA, 'F2 premise: committed entry carries A in unsavedTimes').toBe(true)
    const droppedTime = Math.min(f2Start.aSaved, f2Start.bTime) - 60_000
    const droppedCipher = await encryptWithSecret(
      JSON.stringify({ time: droppedTime, attr: null, text: `${utALabel} matching ${seedLabel} saved below B` }),
      secretFor(ALICE, PHRASE),
    )
    await firestore().collection('items').doc(utA.id).update({ time: droppedTime, cipher: droppedCipher })
    await waitRemoteUnderPause(
      () => page.evaluate(([id, t]) => (window.__items.find(i => i.id === id) as unknown as { savedTime?: number } | undefined)?.savedTime === t, [utA.id, droppedTime] as const),
      'fast_utA_saved_below',
    )
    const f2BeforeBack = await page.evaluate(
      ([aId, bId]) => {
        const a = window.__items.find(i => i.id === aId) as unknown as { time: number; savedTime: number; index: number }
        const b = window.__items.find(i => i.id === bId) as unknown as { index: number }
        return {
          pending: !!(window as unknown as { _history_update_pending?: boolean })._history_update_pending,
          aTime: a.time,
          aIdx: a.index,
          bIdx: b.index,
        }
      },
      [utA.id, utB.id] as const,
    )
    expect(f2BeforeBack.pending, 'F2 premise: pending write armed after remote save').toBe(true)
    expect(f2BeforeBack.aTime, 'F2 premise: A took its new saved time').toBe(droppedTime)
    expect(f2BeforeBack.bIdx, 'F2 premise: B now ranks above A').toBeLessThan(f2BeforeBack.aIdx)
    await page.goBack()
    await waitRemoteUnderPause(
      () => page.evaluate(idx => history.state?.index === idx, f2Start.entryIndex - 1),
      'F2 Back before flush',
    )
    await page.clock.runFor(300)
    await page.goForward()
    await waitRemoteUnderPause(
      () => page.evaluate(idx => history.state?.index === idx, f2Start.entryIndex),
      'F2 Forward onto entry',
    )
    await page.clock.runFor(300)
    const f2AfterFwd = await page.evaluate(
      ([aId, bId]) => {
        const a = window.__items.find(i => i.id === aId) as unknown as { time: number; savedTime: number; index: number }
        const b = window.__items.find(i => i.id === bId) as unknown as { index: number }
        return { aTime: a.time, aSaved: a.savedTime, aIdx: a.index, bIdx: b.index }
      },
      [utA.id, utB.id] as const,
    )
    expect(f2AfterFwd.aTime, 'F2: Forward keeps A new saved time (does not reapply obsolete soft-touch)').toBe(droppedTime)
    expect(f2AfterFwd.aSaved, 'F2: A savedTime stays at droppedTime').toBe(droppedTime)
    expect(f2AfterFwd.bIdx, 'F2: post-change order keeps B above A after Forward').toBeLessThan(f2AfterFwd.aIdx)

    // F2 subsequent scroll write (Round 6 item 2): force a distinct scroll before another rank,
    // witness a successful stamp in both copies dropping obsolete unsaved A + carrying post-change
    // order, then traverse Back+Forward again and verify A's saved time and B above A survive
    const f2ScrollInfo = await page.evaluate(() => ({
      orderShown: (window as unknown as { _hash: (s: string) => string })._hash(window.__items.map(i => i.id).join()),
      statePos: history.state?.scrollPosition as number | undefined,
      maxScroll: document.body.scrollHeight - window.innerHeight,
      headerTop: (document.querySelector('.header') as HTMLElement).offsetTop,
      callsLen: (window as unknown as { __e2e_hist_ctl: HistCtl }).__e2e_hist_ctl.calls.length,
    }))
    const f2ScrollTarget =
      f2ScrollInfo.statePos !== undefined && f2ScrollInfo.statePos >= 45
        ? f2ScrollInfo.statePos - 30
        : Math.min(Math.max(f2ScrollInfo.headerTop, 45), Math.max(0, f2ScrollInfo.maxScroll))
    expect(f2ScrollTarget, 'F2 scroll premise: distinct target scroll position').not.toBe(f2ScrollInfo.statePos)
    await page.evaluate(y => {
      document.body.scrollTop = y
      document.body.dispatchEvent(new Event('scroll'))
    }, f2ScrollTarget)
    await page.clock.runFor(300)
    const f2ScrollCalls = await callsSince(f2ScrollInfo.callsLen)
    expect(
      f2ScrollCalls.some(c => c.kind === 'replaceState' && !c.threw),
      'F2 scroll: witnessed a successful replaceState stamp',
    ).toBe(true)
    const f2AfterScroll = await page.evaluate(
      ([idx, aId]) => {
        const sess = (window as unknown as {
          _history: Record<number, { orderHash?: string; scrollPosition?: number; unsavedTimes?: { id: string; time: number }[] }>
        })._history[idx]
        const natUnsaved = (history.state?.unsavedTimes as { id: string; time: number }[] | undefined) ?? []
        const sessUnsaved = sess?.unsavedTimes ?? []
        return {
          nativeOrder: history.state?.orderHash as string | undefined,
          nativePos: history.state?.scrollPosition as number | undefined,
          nativeHasObsoleteA: natUnsaved.some(u => u.id === aId),
          sessionOrder: sess?.orderHash,
          sessionPos: sess?.scrollPosition,
          sessionHasObsoleteA: sessUnsaved.some(u => u.id === aId),
        }
      },
      [f2Start.entryIndex, utA.id] as const,
    )
    expect(f2AfterScroll, 'F2 scroll: both copies drop obsolete unsaved A and carry post-change order + new scroll').toEqual({
      nativeOrder: f2ScrollInfo.orderShown,
      nativePos: f2ScrollTarget,
      nativeHasObsoleteA: false,
      sessionOrder: f2ScrollInfo.orderShown,
      sessionPos: f2ScrollTarget,
      sessionHasObsoleteA: false,
    })
    await page.goBack()
    await waitRemoteUnderPause(
      () => page.evaluate(idx => history.state?.index === idx, f2Start.entryIndex - 1),
      'F2 second Back after scroll stamp',
    )
    await page.clock.runFor(300)
    await page.goForward()
    await waitRemoteUnderPause(
      () => page.evaluate(idx => history.state?.index === idx, f2Start.entryIndex),
      'F2 second Forward after scroll stamp',
    )
    await page.clock.runFor(300)
    const f2AfterSecondFwd = await page.evaluate(
      ([aId, bId]) => {
        const a = window.__items.find(i => i.id === aId) as unknown as { time: number; savedTime: number; index: number }
        const b = window.__items.find(i => i.id === bId) as unknown as { index: number }
        return { aTime: a.time, aSaved: a.savedTime, aIdx: a.index, bIdx: b.index }
      },
      [utA.id, utB.id] as const,
    )
    expect(f2AfterSecondFwd.aTime, 'F2: A new saved time survives scroll stamp + second traversal').toBe(droppedTime)
    expect(f2AfterSecondFwd.aSaved, 'F2: A savedTime stays at droppedTime after second traversal').toBe(droppedTime)
    expect(f2AfterSecondFwd.bIdx, 'F2: B stays above A after scroll stamp + second traversal').toBeLessThan(f2AfterSecondFwd.aIdx)

    // F3 (reader scroll -> remote rank -> Back before either timer -> Forward restores live position/base)
    // Add two tall matching items and expand fold so the page has >400 px scroll headroom below header
    const tallBody = Array.from({ length: 18 }, (_, i) => `tall line ${i}`).join('\n')
    const tall1 = await addVisible('tall1', `#e2e_fast_tall1_${runTag} matching ${seedLabel}\n${tallBody}`, Date.now() + 200_030)
    const tall2 = await addVisible('tall2', `#e2e_fast_tall2_${runTag} matching ${seedLabel}\n${tallBody}`, Date.now() + 200_031)
    await waitRemoteUnderPause(
      () => page.evaluate(ids => ids.every(id => window.__items.some(i => i.id === id)), [tall1.id, tall2.id]),
      'tall1..2',
    )
    await page.clock.runFor(300)
    if ((await page.locator('.toggle.show').count()) > 0) {
      await page.locator('.toggle.show').first().click()
      await page.clock.runFor(300)
    }
    // Pin committed baseline at headerTop so live and committed positions are genuinely distinct (>=120 px)
    await page.evaluate(() => {
      const h = (document.querySelector('.header') as HTMLElement).offsetTop
      document.body.scrollTop = h
      document.body.dispatchEvent(new Event('scroll'))
    })
    await page.clock.runFor(300)
    const f3Geom = await page.evaluate(() => {
      const headerTop = (document.querySelector('.header') as HTMLElement).offsetTop
      return {
        entryIndex: history.state?.index as number,
        headerTop,
        committedPos: history.state?.scrollPosition as number | undefined,
        maxScroll: document.body.scrollHeight - window.innerHeight,
      }
    })
    const targetScrollF3 = Math.min(f3Geom.headerTop + 220, f3Geom.maxScroll - 20)
    expect(targetScrollF3 - f3Geom.headerTop, 'F3 premise: sufficient scroll headroom below header').toBeGreaterThanOrEqual(120)
    await page.evaluate(y => {
      document.body.scrollTop = y
      document.body.dispatchEvent(new Event('scroll'))
    }, targetScrollF3)
    const f3ScrollBeforeRank = await page.evaluate(() => ({
      scrollTop: document.body.scrollTop,
      statePos: history.state?.scrollPosition as number | undefined,
    }))
    expect(Math.abs(f3ScrollBeforeRank.scrollTop - targetScrollF3), 'F3 premise: reader scrolled to targetScrollF3').toBeLessThanOrEqual(2)
    expect(f3ScrollBeforeRank.statePos, 'F3 premise: scroll timer has not committed yet').not.toBe(targetScrollF3)
    await page.clock.runFor(10)
    const sc4c = await addVisible('sc4c', `#e2e_fast_sc4c_${runTag} matching ${seedLabel}`, Date.now() + 200_040)
    await waitRemoteUnderPause(() => page.evaluate(id => window.__items.some(i => i.id === id), sc4c.id), 'fast_sc4c')
    // Capture the live scroll position right before Back (place-keeping can shift scrollTop by
    // sc4c's height once it renders above the viewport, and uncommittedRestores tracks it live)
    const f3LiveBeforeBack = await page.evaluate(() => ({
      scrollTop: document.body.scrollTop,
      headerTop: (document.querySelector('.header') as HTMLElement).offsetTop,
      statePos: history.state?.scrollPosition as number | undefined,
    }))
    expect(f3LiveBeforeBack.scrollTop, 'F3 premise: live scroll stayed at or past reader scroll').toBeGreaterThanOrEqual(targetScrollF3 - 2)
    expect(
      Math.abs(f3LiveBeforeBack.scrollTop - (f3LiveBeforeBack.statePos ?? -1)),
      'F3 premise: live and committed positions are genuinely distinct (>=120 px)',
    ).toBeGreaterThanOrEqual(120)
    await page.goBack()
    await waitRemoteUnderPause(
      () => page.evaluate(idx => history.state?.index === idx, f3Geom.entryIndex - 1),
      'F3 Back before either timer',
    )
    await page.clock.runFor(300)
    // Hold Forward's restore frames (Round 6 item 2) while an intervening remote rank arrives:
    // record()'s shown must read the validated held position, never overwriting it with the stale committed position
    await page.evaluate(() => {
      const w = window as unknown as {
        __f3RealRaf?: typeof window.requestAnimationFrame
        __f3HeldRafs?: FrameRequestCallback[]
        __f3HoldRaf?: boolean
      }
      w.__f3RealRaf = window.requestAnimationFrame.bind(window)
      w.__f3HeldRafs = []
      w.__f3HoldRaf = true
      window.requestAnimationFrame = (cb: FrameRequestCallback) => {
        if (w.__f3HoldRaf) {
          w.__f3HeldRafs!.push(cb)
          return w.__f3HeldRafs!.length
        }
        return w.__f3RealRaf!(cb)
      }
    })
    let f3MidId = ''
    try {
      await page.goForward()
      await waitRemoteUnderPause(
        () =>
          page.evaluate(
            idx =>
              history.state?.index === idx &&
              !!(window as unknown as { _popstate_scroll_pending?: boolean })._popstate_scroll_pending,
            f3Geom.entryIndex,
          ),
        'F3 Forward restore frames held',
      )
      const f3HeldViewport = await page.evaluate(() => document.body.scrollTop)
      expect(
        Math.abs(f3HeldViewport - f3LiveBeforeBack.scrollTop),
        `F3 premise: departed viewport (${f3HeldViewport}) is distinct from held restore position (${f3LiveBeforeBack.scrollTop})`,
      ).toBeGreaterThanOrEqual(100)
      // Dispatch a body scroll while restore frames are held before the early frame lands (Round 7 item 3):
      // its 250 ms timer must NOT commit the departed viewport over the good held position
      await page.evaluate(() => {
        document.body.dispatchEvent(new Event('scroll'))
      })
      const f3Mid = await addVisible('f3mid', `#e2e_fast_f3mid_${runTag} matching ${seedLabel} during held restore`, Date.now() + 200_045)
      f3MidId = f3Mid.id
      await waitRemoteUnderPause(() => page.evaluate(id => window.__items.some(i => i.id === id), f3MidId), 'fast_f3mid')
      // Let BOTH the scroll timer and the intervening passive rank timer come due with frames still held
      await page.clock.runFor(300)
      const f3BeforeRelease = await page.evaluate(idx => {
        const sess = (window as unknown as { _history: Record<number, { scrollPosition?: number }> })._history[idx]
        return {
          popPending: !!(window as unknown as { _popstate_scroll_pending?: boolean })._popstate_scroll_pending,
          nativePos: history.state?.scrollPosition as number | undefined,
          sessionPos: sess?.scrollPosition,
        }
      }, f3Geom.entryIndex)
      expect(
        f3BeforeRelease.popPending,
        'F3 premise: restore frames stayed held through both 250 ms timers',
      ).toBe(true)
      expect(
        Math.abs((f3BeforeRelease.nativePos ?? -1) - f3LiveBeforeBack.scrollTop),
        `F3 before release: native scrollPosition kept held ${f3LiveBeforeBack.scrollTop} (got ${f3BeforeRelease.nativePos}, departed viewport was ${f3HeldViewport})`,
      ).toBeLessThanOrEqual(4)
      expect(
        Math.abs((f3BeforeRelease.sessionPos ?? -1) - f3LiveBeforeBack.scrollTop),
        `F3 before release: session scrollPosition kept held ${f3LiveBeforeBack.scrollTop} (got ${f3BeforeRelease.sessionPos}, departed viewport was ${f3HeldViewport})`,
      ).toBeLessThanOrEqual(4)
    } finally {
      await page.evaluate(() => {
        const w = window as unknown as {
          __f3RealRaf?: typeof window.requestAnimationFrame
          __f3HeldRafs?: FrameRequestCallback[]
          __f3HoldRaf?: boolean
        }
        w.__f3HoldRaf = false
        if (w.__f3RealRaf) window.requestAnimationFrame = w.__f3RealRaf
        const q = (w.__f3HeldRafs ?? []).splice(0)
        for (const cb of q) window.requestAnimationFrame(cb)
      })
    }
    await page.clock.runFor(300)
    const f3AfterFwd = await page.evaluate(
      ([origBase, idx]) => {
        const curBase = (document.querySelector('.header') as HTMLElement).offsetTop
        const sess = (window as unknown as { _history: Record<number, { scrollPosition?: number }> })._history[idx]
        return {
          scrollTop: document.body.scrollTop,
          baseDelta: curBase - origBase,
          nativePos: history.state?.scrollPosition as number | undefined,
          sessionPos: sess?.scrollPosition,
        }
      },
      [f3LiveBeforeBack.headerTop, f3Geom.entryIndex] as const,
    )
    expect(
      Math.abs((f3AfterFwd.nativePos ?? -1) - f3LiveBeforeBack.scrollTop),
      `F3: intervening rank during held restore kept good held scrollPosition in native state (got ${f3AfterFwd.nativePos}, expected ${f3LiveBeforeBack.scrollTop}, stale was ${f3LiveBeforeBack.statePos})`,
    ).toBeLessThanOrEqual(4)
    expect(
      Math.abs((f3AfterFwd.sessionPos ?? -1) - f3LiveBeforeBack.scrollTop),
      `F3: intervening rank during held restore kept good held scrollPosition in session state (got ${f3AfterFwd.sessionPos}, expected ${f3LiveBeforeBack.scrollTop})`,
    ).toBeLessThanOrEqual(4)
    expect(
      Math.abs(f3AfterFwd.scrollTop - (f3LiveBeforeBack.scrollTop + f3AfterFwd.baseDelta)),
      `F3: Forward restores adjusted live position (got ${f3AfterFwd.scrollTop}, expected ${f3LiveBeforeBack.scrollTop + f3AfterFwd.baseDelta})`,
    ).toBeLessThanOrEqual(4)

    // F4 (rank -> scroll -> Cmd-click before either timer): generic push merges live scroll
    // position onto the departed entry on departure unless a restore still owns it
    await page.clock.runFor(300)
    const preScrollF4 = await page.evaluate(async () => {
      const body = document.body
      const h = (document.querySelector('.header') as HTMLElement).offsetTop
      const from = body.scrollTop
      const heard = new Promise<Event>(resolve => body.addEventListener('scroll', resolve, { once: true }))
      body.scrollTop = h
      if (body.scrollTop === from || Math.abs(body.scrollTop - h) > 2) throw new Error('F4 setup did not move to header')
      if (!(await heard).isTrusted) throw new Error('F4 setup expected browser scroll')
      return h
    })
    await page.clock.runFor(300)
    const f4Start = await readState()
    expect(f4Start.pending, 'F4 premise: settled before rank').toBe(false)
    expect(
      typeof f4Start.browser.scrollPosition === 'number'
        ? Math.abs(f4Start.browser.scrollPosition - preScrollF4)
        : Number.NaN,
      `F4 premise: browser saved setup scrollPosition (got ${f4Start.browser.scrollPosition}, expected ${preScrollF4})`,
    ).toBeLessThanOrEqual(2)
    expect(
      typeof f4Start.session?.scrollPosition === 'number'
        ? Math.abs(f4Start.session.scrollPosition - preScrollF4)
        : Number.NaN,
      `F4 premise: session saved setup scrollPosition (got ${f4Start.session?.scrollPosition}, expected ${preScrollF4})`,
    ).toBeLessThanOrEqual(2)
    await page.clock.runFor(500)
    // Remotely bump an already-rendered matching item (logMatch1, height > 0 so renderingVisibleItems
    // stays false and no .loading overlay covers the viewport) above sc4c
    const f4BumpTime = (await nowTime()) + 500_000
    const f4BumpCipher = await encryptWithSecret(
      JSON.stringify({ time: f4BumpTime, attr: null, text: `#e2e_fast_logm1_${runTag} matching ${seedLabel} bumped` }),
      secretFor(ALICE, PHRASE),
    )
    await firestore().collection('items').doc(logMatch1.id).update({ time: f4BumpTime, cipher: f4BumpCipher })
    await waitRemoteUnderPause(
      () => page.evaluate(([id, t]) => (window.__items.find(i => i.id === id) as unknown as { savedTime?: number } | undefined)?.savedTime === t, [logMatch1.id, f4BumpTime] as const),
      'fast_f4_bump',
    )
    const f4AfterRank = await readState()
    expect(f4AfterRank.pending, 'F4 premise: rank write pending with pre-scroll position').toBe(true)
    expect(f4AfterRank.orderShown, 'F4 premise: remote bump changed shown orderHash').not.toBe(f4Start.orderShown)
    expect(
      f4AfterRank.browser.orderHash,
      'F4 premise: browser orderHash stayed at baseline before rank write commits',
    ).toBe(f4Start.orderShown)
    expect(
      f4AfterRank.session?.orderHash,
      'F4 premise: session orderHash stayed at baseline before rank write commits',
    ).toBe(f4Start.orderShown)
    const postScrollF4 = preScrollF4 + 140
    await page.evaluate(y => {
      document.body.scrollTop = y
      document.body.dispatchEvent(new Event('scroll'))
    }, postScrollF4)
    expect(await page.locator('.loading.visible').count(), 'F4 premise: no loading overlay covering viewport').toBe(0)
    // Pick a visible matching item at index >= 2 with time < previous item whose number button is
    // strictly inside the viewport (so locator.click does not scroll) and hit-testable
    const cmdTarget = await page.evaluate(() => {
      for (let i = 2; i < window.__items.length; i++) {
        const cur = window.__items[i] as unknown as { id: string; time: number; matching: boolean; log: boolean }
        const prev = window.__items[i - 1] as unknown as { time: number; matching: boolean; target: boolean }
        if (!cur.matching || cur.log || prev.target || !prev.matching || cur.time >= prev.time) continue
        const btn = document.querySelector(`.column:not(.hidden) .container[data-item-id="${cur.id}"] .button.index`) as HTMLElement | null
        if (!btn) continue
        const r = btn.getBoundingClientRect()
        const cx = r.left + r.width / 2
        const cy = r.top + r.height / 2
        if (
          r.width > 0 &&
          r.height > 0 &&
          r.top >= 20 &&
          r.bottom <= window.innerHeight - 20 &&
          document.elementFromPoint(cx, cy)?.closest('.button.index') === btn
        ) {
          return { id: cur.id }
        }
      }
      return null
    })
    expect(cmdTarget, 'F4 premise: found in-viewport matching item below a newer matching item for Cmd-click').not.toBeNull()
    await page
      .locator(`.column:not(.hidden) .container[data-item-id="${cmdTarget!.id}"] .button.index`)
      .click({ modifiers: ['Meta'] })
    await page.clock.runFor(10)
    const f4AfterCmd = await page.evaluate(
      depIdx => {
        const w = window as unknown as {
          _history: ({ orderHash?: string; scrollPosition?: number; scrollBase?: number } | undefined)[]
        }
        return {
          curIndex: history.state?.index as number,
          departed: w._history[depIdx] ?? null,
        }
      },
      f4Start.browser.index!,
    )
    expect(f4AfterCmd.curIndex, 'F4: Cmd-click pushed a new entry').toBe(f4Start.browser.index! + 1)
    expect(f4AfterCmd.departed?.orderHash, 'F4: departed entry kept post-rank orderHash').toBe(f4AfterRank.orderShown)
    expect(
      Math.abs((f4AfterCmd.departed?.scrollPosition ?? -1) - postScrollF4),
      `F4: departed entry merged live scrollPosition (got ${f4AfterCmd.departed?.scrollPosition}, expected ${postScrollF4})`,
    ).toBeLessThanOrEqual(2)
    await page.goBack()
    await waitRemoteUnderPause(
      () => page.evaluate(idx => history.state?.index === idx, f4Start.browser.index!),
      'F4 Back onto departed entry',
    )
    await page.clock.runFor(300)
    const f4Restored = await page.evaluate(
      origBase => ({
        scrollTop: document.body.scrollTop,
        baseDelta: (document.querySelector('.header') as HTMLElement).offsetTop - origBase,
      }),
      preScrollF4,
    )
    expect(
      Math.abs(f4Restored.scrollTop - (postScrollF4 + f4Restored.baseDelta)),
      `F4: Back restores adjusted live position from Cmd-click departure (got ${f4Restored.scrollTop}, expected ${postScrollF4 + f4Restored.baseDelta})`,
    ).toBeLessThanOrEqual(4)

    // (G) REFUSAL CONTAINMENT FOR PASSIVE CALLERS AND RELOAD FLUSH (Requirement 5):
    // G1: passive timer _item(q).select() under rate-limit refusal skips the unnecessary departure
    // scroll stamp, applies the query cleanly with zero uncaught errors, does NOT record B's
    // fold/position against committed A across Back+Forward before retry, while an active user click
    // still propagates its refusal
    await page.clock.runFor(300)
    const g1Base = await page.evaluate(() => ({
      index: history.state?.index as number,
      query: history.state?.editorText as string,
      hideIndex: (window as unknown as { __hideIndex: number }).__hideIndex,
      stateHide: history.state?.hideIndex as number | undefined,
      scrollPos: history.state?.scrollPosition as number | undefined,
      headerTop: (document.querySelector('.header') as HTMLElement).offsetTop,
    }))
    expect(g1Base.scrollPos, 'G1 premise: committed A holds scrolled position below header').toBeGreaterThan(g1Base.headerTop + 80)
    await page.evaluate(() => {
      const ctl = (window as unknown as { __e2e_hist_ctl: HistCtl }).__e2e_hist_ctl
      ctl.failMsg = 'Attempt to use history.replaceState() more than 100 times per 10 seconds'
      ctl.failNext = 2
    })
    await page.evaluate(lbl => {
      setTimeout(() => {
        ;(window._item(lbl) as unknown as { select: () => void }).select()
      }, 0)
    }, utBLabel)
    await page.clock.runFor(5)
    expect(pageErrors, 'G1: passive timer select() did not throw uncaught under rate-limit refusal').toEqual([])
    expect(
      await page.evaluate(() => (window as unknown as { _mindboxApplied?: string })._mindboxApplied),
      'G1: passive timer select() applied target query despite refusal',
    ).toBe(utBLabel)
    // Traverse Back+Forward before retry: A must reopen with A's own fold and scroll position,
    // NOT with refused cross-query B's fields
    await page.evaluate(() => {
      ;(window as unknown as { __e2e_hist_ctl: HistCtl }).__e2e_hist_ctl.failNext = 0
    })
    await page.goBack()
    await waitRemoteUnderPause(
      () => page.evaluate(idx => history.state?.index === idx, g1Base.index - 1),
      'G1 Back before retry',
    )
    await page.clock.runFor(300)
    await page.goForward()
    await waitRemoteUnderPause(
      () => page.evaluate(idx => history.state?.index === idx, g1Base.index),
      'G1 Forward back onto A before retry',
    )
    await page.clock.runFor(300)
    const g1AfterTraversal = await page.evaluate(origBase => {
      const curBase = (document.querySelector('.header') as HTMLElement).offsetTop
      return {
        applied: (window as unknown as { _mindboxApplied?: string })._mindboxApplied,
        hideIndex: (window as unknown as { __hideIndex: number }).__hideIndex,
        scrollTop: document.body.scrollTop,
        baseDelta: curBase - origBase,
      }
    }, g1Base.headerTop)
    expect(g1AfterTraversal.applied, 'G1: Forward restored committed query A').toBe(g1Base.query)
    expect(g1AfterTraversal.hideIndex, 'G1: Forward kept A fold (not refused cross-query B fold)').toBe(g1Base.hideIndex)
    expect(
      Math.abs(g1AfterTraversal.scrollTop - ((g1Base.scrollPos ?? 0) + g1AfterTraversal.baseDelta)),
      `G1: Forward kept A scroll position (got ${g1AfterTraversal.scrollTop}, expected ${(g1Base.scrollPos ?? 0) + g1AfterTraversal.baseDelta})`,
    ).toBeLessThanOrEqual(4)

    // G1b: refused clearing of scrolledToTop (Round 6 item 3): Up -> scroll away -> rate-limit refusal
    // -> return to top by hand -> Back+Forward before retry -> Down must NOT undo Up again
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur?.())
    await page.keyboard.press('Control+Meta+ArrowUp')
    await page.clock.runFor(50)
    const g1Up = await page.evaluate(() => ({
      index: history.state?.index as number,
      editorText: history.state?.editorText as string | undefined,
      scrolledToTop: history.state?.scrolledToTop as boolean | undefined,
      headerTop: (document.querySelector('.header') as HTMLElement).offsetTop,
      scrollTop: document.body.scrollTop,
    }))
    expect(g1Up.index, 'G1b premise: Up pushed a new entry').toBe(g1Base.index + 1)
    expect(g1Up.scrolledToTop, 'G1b premise: Up entry carries scrolledToTop=true').toBe(true)
    const g1UpCallsStart = (await readState()).callsLen
    await page.evaluate(() => {
      const ctl = (window as unknown as { __e2e_hist_ctl: HistCtl }).__e2e_hist_ctl
      ctl.failMsg = 'Attempt to use history.replaceState() more than 100 times per 10 seconds'
      ctl.failNext = 2
    })
    await page.evaluate(y => {
      document.body.scrollTop = y
      document.body.dispatchEvent(new Event('scroll'))
    }, g1Up.headerTop + 120)
    await page.clock.runFor(5)
    const g1UpCalls = await callsSince(g1UpCallsStart)
    expect(
      g1UpCalls.some(
        c =>
          c.kind === 'replaceState' &&
          c.threw &&
          c.index === g1Up.index &&
          c.editorText === g1Up.editorText &&
          c.scrolledToTop === false,
      ),
      'G1b premise: refused replaceState proposed scrolledToTop=false for this Up index and query',
    ).toBe(true)
    const g1UpAfterRefusalCalls = (await readState()).callsLen
    expect(await page.evaluate(() => history.state?.scrolledToTop), 'G1b premise: browser state still holds scrolledToTop=true').toBe(true)
    // Return to top by hand before retry, then Back + Forward before retry
    await page.evaluate(y => {
      document.body.scrollTop = y
      document.body.dispatchEvent(new Event('scroll'))
    }, g1Up.headerTop)
    await page.clock.runFor(5)
    await page.evaluate(() => {
      ;(window as unknown as { __e2e_hist_ctl: HistCtl }).__e2e_hist_ctl.failNext = 0
    })
    await page.goBack()
    await waitRemoteUnderPause(
      () => page.evaluate(idx => history.state?.index === idx, g1Base.index),
      'G1b Back before retry',
    )
    await page.clock.runFor(300)
    await page.goForward()
    await waitRemoteUnderPause(
      () => page.evaluate(idx => history.state?.index === idx, g1Up.index),
      'G1b Forward onto Up entry before retry',
    )
    // Advance just enough for Forward's rAF scroll restore (before any 250 ms timer commits)
    await page.clock.runFor(50)
    const g1UpBeforeDown = await page.evaluate(upIdx => {
      const w = window as unknown as {
        _popstate_scroll_pending?: boolean
        _mindboxApplied?: string
        _history: Record<number, { editorText?: string; scrollPosition?: number; scrollBase?: number; scrolledToTop?: boolean }>
      }
      const headerTop = (document.querySelector('.header') as HTMLElement).offsetTop
      const scrollTop = document.body.scrollTop
      const prev = w._history[upIdx - 1]
      const prevAdjustedTop =
        typeof prev?.scrollPosition === 'number'
          ? prev.scrollPosition + (typeof prev.scrollBase === 'number' ? headerTop - prev.scrollBase : 0)
          : null
      return {
        index: history.state?.index as number | undefined,
        popPending: !!w._popstate_scroll_pending,
        headerTop,
        scrollTop,
        applied: w._mindboxApplied,
        storedQuery: history.state?.editorText as string | undefined,
        prevQuery: prev?.editorText,
        prevAdjustedTop,
        nativeScrolledToTop: history.state?.scrolledToTop as boolean | undefined,
        sessionScrolledToTop: w._history[upIdx]?.scrolledToTop,
      }
    }, g1Up.index)
    expect(g1UpBeforeDown.index, 'G1b premise: still on Up index before Down').toBe(g1Up.index)
    expect(g1UpBeforeDown.popPending, 'G1b premise: restore scroll finished before Down').toBe(false)
    expect(
      Math.abs(g1UpBeforeDown.scrollTop - g1UpBeforeDown.headerTop),
      `G1b premise: live position within 2 px of header (scrollTop=${g1UpBeforeDown.scrollTop}, headerTop=${g1UpBeforeDown.headerTop})`,
    ).toBeLessThanOrEqual(2)
    expect(g1UpBeforeDown.applied, 'G1b premise: applied query matches Up query').toBe(g1Up.editorText)
    expect(g1UpBeforeDown.storedQuery, 'G1b premise: stored query matches Up query').toBe(g1Up.editorText)
    expect(g1UpBeforeDown.prevQuery, 'G1b premise: previous entry holds same query').toBe(g1Up.editorText)
    expect(
      g1UpBeforeDown.prevAdjustedTop ?? -Infinity,
      'G1b premise: previous entry of this query sits below the header',
    ).toBeGreaterThan(g1UpBeforeDown.scrollTop + 2)
    expect(g1UpBeforeDown.nativeScrolledToTop, 'G1b premise: native scrolledToTop is still true before Down').toBe(true)
    expect(g1UpBeforeDown.sessionScrolledToTop, 'G1b premise: session scrolledToTop is still true before Down').toBe(true)
    const g1UpSinceRefusal = await callsSince(g1UpAfterRefusalCalls)
    expect(
      g1UpSinceRefusal.filter(c => c.kind === 'replaceState' && !c.threw && c.index === g1Up.index),
      'G1b premise: no successful Up replacement since the refusal',
    ).toEqual([])
    await page.evaluate(() => {
      const w = window as unknown as {
        __g1bBackCalls?: number
        __g1bHadOwnBack?: boolean
        __g1bOrigBack?: typeof history.back
      }
      w.__g1bBackCalls = 0
      w.__g1bHadOwnBack = Object.prototype.hasOwnProperty.call(history, 'back')
      w.__g1bOrigBack = history.back
      history.back = function (this: History) {
        w.__g1bBackCalls = (w.__g1bBackCalls ?? 0) + 1
        return w.__g1bOrigBack!.call(this)
      }
    })
    let g1bBackCalls = -1
    try {
      await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur?.())
      await page.keyboard.press('Control+Meta+ArrowDown')
      await page.clock.runFor(300)
      g1bBackCalls = await page.evaluate(() => (window as unknown as { __g1bBackCalls?: number }).__g1bBackCalls ?? -1)
    } finally {
      await page.evaluate(() => {
        const w = window as unknown as {
          __g1bHadOwnBack?: boolean
          __g1bOrigBack?: typeof history.back
        }
        if (w.__g1bHadOwnBack && w.__g1bOrigBack) history.back = w.__g1bOrigBack
        else delete (history as unknown as { back?: unknown }).back
        delete w.__g1bHadOwnBack
        delete w.__g1bOrigBack
      })
    }
    expect(g1bBackCalls, 'G1b: Down issued zero history.back requests').toBe(0)
    expect(
      await page.evaluate(() => history.state?.index as number),
      'G1b: Down did NOT undo Up again after refused scrolledToTop clear + traversal',
    ).toBe(g1Up.index)
    await page.goBack()
    await waitRemoteUnderPause(
      () => page.evaluate(idx => history.state?.index === idx, g1Base.index),
      'G1b return to base entry before user click check',
    )
    await page.clock.runFor(300)

    // User click select() still preserves active errors
    await page.evaluate(() => {
      const ctl = (window as unknown as { __e2e_hist_ctl: HistCtl }).__e2e_hist_ctl
      ctl.failMsg = 'Attempt to use history.replaceState() more than 100 times per 10 seconds'
      ctl.failNext = 1
      ;(window as unknown as { __g1UserErr?: string | null }).__g1UserErr = null
    })
    await trustedClick(() =>
      page.evaluate(lbl => {
        ;(window as unknown as { __e2e_fast_click?: () => void }).__e2e_fast_click = () => {
          try {
            ;(window._item(lbl) as unknown as { select: () => void }).select()
          } catch (err) {
            ;(window as unknown as { __g1UserErr?: string | null }).__g1UserErr = (err as Error)?.message ?? String(err)
          }
        }
      }, utBLabel),
    )
    expect(
      await page.evaluate(() => (window as unknown as { __g1UserErr?: string | null }).__g1UserErr),
      'G1: active user click select() still propagates refusal error',
    ).toContain('more than 100 times per 10 seconds')
    await page.evaluate(() => {
      ;(window as unknown as { __e2e_hist_ctl: HistCtl }).__e2e_hist_ctl.failNext = 0
    })
    await page.clock.runFor(300)

    // G1c: cross-query refusal exhausted through retry (Round 7 item 4):
    // traversal before scroll still reopens A, while staying on B and scrolling commits B as a whole
    const g1cStart = await page.evaluate(() => ({
      index: history.state?.index as number,
      query: history.state?.editorText as string | undefined,
      headerTop: (document.querySelector('.header') as HTMLElement).offsetTop,
    }))
    expect(g1cStart.index, 'G1c premise: still on committed entry A index').toBe(g1Base.index)
    expect(g1cStart.query, 'G1c premise: still on committed query A').toBe(g1Base.query)

    // Part 1: exhaust retry (two attempts through idle), then traverse Back+Forward before scroll -> A reopens
    const g1cCalls1 = (await readState()).callsLen
    await page.evaluate(() => {
      const ctl = (window as unknown as { __e2e_hist_ctl: HistCtl }).__e2e_hist_ctl
      ctl.failMsg = 'Attempt to use history.replaceState() more than 100 times per 10 seconds'
      ctl.failNext = 10
    })
    await page.evaluate(lbl => {
      setTimeout(() => {
        ;(window._item(lbl) as unknown as { select: () => void }).select()
      }, 0)
    }, utBLabel)
    await page.clock.runFor(5)
    await page.clock.runFor(10_200)
    await page.evaluate(() => {
      ;(window as unknown as { __e2e_hist_ctl: HistCtl }).__e2e_hist_ctl.failNext = 0
    })
    const g1cPart1Calls = await callsSince(g1cCalls1)
    expect(
      g1cPart1Calls.filter(c => c.kind === 'replaceState' && c.threw && c.editorText === utBLabel).length,
      'G1c part 1: at least two refused attempts for B (initial + retry)',
    ).toBeGreaterThanOrEqual(2)
    expect(
      g1cPart1Calls.filter(c => c.kind === 'replaceState' && !c.threw).length,
      'G1c part 1: zero successful writes during refusal window',
    ).toBe(0)
    expect(
      await page.evaluate(() => ({
        nativeQuery: history.state?.editorText as string | undefined,
        applied: (window as unknown as { _mindboxApplied?: string })._mindboxApplied,
      })),
      'G1c part 1: after retry exhaustion B stays displayed while A remains committed',
    ).toEqual({ nativeQuery: g1Base.query, applied: utBLabel })
    await page.goBack()
    await waitRemoteUnderPause(
      () => page.evaluate(idx => history.state?.index === idx, g1Base.index - 1),
      'G1c Back before scroll',
    )
    await page.clock.runFor(300)
    await page.goForward()
    await waitRemoteUnderPause(
      () => page.evaluate(idx => history.state?.index === idx, g1Base.index),
      'G1c Forward reopens A',
    )
    await page.clock.runFor(300)
    expect(
      await page.evaluate(() => ({
        applied: (window as unknown as { _mindboxApplied?: string })._mindboxApplied,
        nativeQuery: history.state?.editorText as string | undefined,
        hideIndex: (window as unknown as { __hideIndex: number }).__hideIndex,
      })),
      'G1c part 1: traversal before scroll after exhaustion reopens A cleanly',
    ).toEqual({ applied: g1Base.query, nativeQuery: g1Base.query, hideIndex: g1Base.hideIndex })

    // Part 2: stay on B through retry exhaustion, then scroll on B commits B as a whole
    const g1cCalls2 = (await readState()).callsLen
    await page.evaluate(() => {
      const ctl = (window as unknown as { __e2e_hist_ctl: HistCtl }).__e2e_hist_ctl
      ctl.failMsg = 'Attempt to use history.replaceState() more than 100 times per 10 seconds'
      ctl.failNext = 10
    })
    await page.evaluate(lbl => {
      setTimeout(() => {
        ;(window._item(lbl) as unknown as { select: () => void }).select()
      }, 0)
    }, utBLabel)
    await page.clock.runFor(5)
    await page.clock.runFor(10_200)
    const g1cPart2Calls = await callsSince(g1cCalls2)
    expect(
      g1cPart2Calls.filter(c => c.kind === 'replaceState' && c.threw && c.editorText === utBLabel).length,
      'G1c part 2: at least two refused attempts for B through exhaustion',
    ).toBeGreaterThanOrEqual(2)
    expect(
      g1cPart2Calls.filter(c => c.kind === 'replaceState' && !c.threw).length,
      'G1c part 2: zero successful writes during refusal window',
    ).toBe(0)
    expect(
      await page.evaluate(() => ({
        nativeQuery: history.state?.editorText as string | undefined,
        applied: (window as unknown as { _mindboxApplied?: string })._mindboxApplied,
      })),
      'G1c part 2: before scroll A is still committed and B is displayed',
    ).toEqual({ nativeQuery: g1Base.query, applied: utBLabel })
    const g1cScrollY = Math.max(0, g1cStart.headerTop - 80)
    await page.evaluate(y => {
      ;(window as unknown as { __e2e_hist_ctl: HistCtl }).__e2e_hist_ctl.failNext = 0
      document.body.scrollTop = y
      document.body.dispatchEvent(new Event('scroll'))
    }, g1cScrollY)
    await page.clock.runFor(300)
    const g1cAfterScroll = await page.evaluate(idx => {
      const sess = (window as unknown as { _history: Record<number, { editorText?: string; scrollPosition?: number }> })._history[idx]
      return {
        nativeQuery: history.state?.editorText as string | undefined,
        nativePos: history.state?.scrollPosition as number | undefined,
        sessionQuery: sess?.editorText,
        sessionPos: sess?.scrollPosition,
      }
    }, g1Base.index)
    expect(g1cAfterScroll.nativeQuery, 'G1c part 2: scroll after exhaustion commits B query natively (not A)').toBe(utBLabel)
    expect(g1cAfterScroll.sessionQuery, 'G1c part 2: scroll after exhaustion commits B query in session').toBe(utBLabel)
    expect(
      Math.abs((g1cAfterScroll.nativePos ?? -1) - g1cScrollY),
      `G1c part 2: native scrollPosition matches B scroll (got ${g1cAfterScroll.nativePos}, expected ${g1cScrollY})`,
    ).toBeLessThanOrEqual(4)
    expect(
      Math.abs((g1cAfterScroll.sessionPos ?? -1) - g1cScrollY),
      `G1c part 2: session scrollPosition matches B scroll (got ${g1cAfterScroll.sessionPos}, expected ${g1cScrollY})`,
    ).toBeLessThanOrEqual(4)

    // G2: upgradeSettledQuery (id:<tabId> -> id:<savedId>) under rate-limit refusal is passive so
    // it still invokes _on_search listeners instead of aborting before notifyMindboxListeners
    const g2ListenText = [
      `#e2e_fast_g2l_${runTag} #_listen`,
      '```js',
      'function _on_search(text) { (window.__g2Searches ??= []).push(text) }',
      '```',
    ].join('\n')
    const g2Listen = await addVisible('g2l', g2ListenText, Date.now() + 200_060)
    await waitRemoteUnderPause(() => page.evaluate(id => window.__items.some(i => i.id === id), g2Listen.id), 'fast_g2l')
    await page.clock.runFor(300)
    const unnamedMarker = `e2e_fast_unnamed_${runTag}`
    await focusMindbox(page)
    await mindbox(page).fill(`${unnamedMarker} body for savedId upgrade`)
    const g2CallsStart = (await readState()).callsLen
    await page.evaluate(() => {
      const w = window as unknown as { __g2Searches?: string[]; __e2e_hist_ctl: HistCtl }
      w.__g2Searches = []
      w.__e2e_hist_ctl.failMsg = 'Attempt to use history.replaceState() more than 100 times per 10 seconds'
      w.__e2e_hist_ctl.failNext = 1
    })
    await page.locator('.header-container .button.create').click()
    await waitRemoteUnderPause(
      () =>
        page.evaluate(marker => {
          const it = window.__items.find(i => i.savedText?.includes(marker))
          return !!(it?.savedId && (window as unknown as { _mindboxApplied?: string })._mindboxApplied === 'id:' + it.savedId)
        }, unnamedMarker),
      'G2 unnamed creation savedId upgrade',
    )
    const g2SavedId = await page.evaluate(
      marker => window.__items.find(i => i.savedText?.includes(marker))?.savedId as string,
      unnamedMarker,
    )
    createdIds.push(g2SavedId)
    await page.clock.runFor(10)
    const g2Calls = await callsSince(g2CallsStart)
    expect(
      g2Calls.some(c => c.threw && c.editorText === `id:${g2SavedId}`),
      'G2 premise: upgradeSettledQuery hit injected rate-limit refusal',
    ).toBe(true)
    expect(
      await page.evaluate(() => (window as unknown as { __g2Searches?: string[] }).__g2Searches ?? []),
      'G2: upgradeSettledQuery still delivered _on_search after passive rate-limit refusal',
    ).toContain(`id:${g2SavedId}`)
    await page.evaluate(id => {
      ;(window as unknown as { __e2e_hist_ctl: HistCtl }).__e2e_hist_ctl.failNext = 0
      const it = window.__items.find(i => i.savedId === id) as unknown as { editing?: boolean } | undefined
      if (it) it.editing = false
    }, g2SavedId)
    await page.clock.runFor(10_200)

    // G3: reloadPage() flush inside try: a propagated non-rate-limit error immediately clears the
    // loading overlay and restores beforeunload discard protection (never stuck until 20 s timeout)
    // and rethrows
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur?.())
    await waitRemoteUnderPause(
      () => page.evaluate(() => window.__items.every(i => i.savedId && !i.saving)),
      'G3 all saves settled before _reload()',
    )
    const g3Item = await addVisible('g3', `#e2e_fast_g3_${runTag} pending before reload flush`, Date.now() + 200_070)
    await waitRemoteUnderPause(() => page.evaluate(id => window.__items.some(i => i.id === id), g3Item.id), 'fast_g3')
    expect((await readState()).pending, 'G3 premise: pending write armed before _reload()').toBe(true)
    expect(await page.locator('.loading.visible').count(), 'G3 premise: no loading overlay before _reload()').toBe(0)
    const g3Res = await page.evaluate(async () => {
      const ctl = (window as unknown as { __e2e_hist_ctl: HistCtl }).__e2e_hist_ctl
      ctl.failMsg = 'A history state object with URL cannot be created in a document with origin'
      ctl.failNext = 1
      let threw = false
      let errMsg = ''
      try {
        await (window as unknown as { _reload: () => Promise<boolean> })._reload()
      } catch (err) {
        threw = true
        errMsg = (err as Error)?.message ?? String(err)
      } finally {
        ctl.failNext = 0
        ctl.failMsg = 'Attempt to use history.replaceState() more than 100 times per 10 seconds'
      }
      const overlayVisible = document.querySelectorAll('.loading.visible').length > 0
      // Probe beforeunload discard protection immediately (must NOT still be bypassed by reloading_after_restore)
      const probeItem = window.__items[0] as unknown as { editing: boolean; editorText: string; text: string }
      const prevEditing = probeItem.editing
      const prevEditorText = probeItem.editorText
      probeItem.editing = true
      probeItem.editorText = probeItem.text + ' unsaved_g3_probe'
      const ev = document.createEvent('BeforeUnloadEvent')
      ev.initEvent('beforeunload', false, true)
      window.dispatchEvent(ev)
      const discardResponse = ev.returnValue
      probeItem.editing = prevEditing
      probeItem.editorText = prevEditorText
      return {
        threw,
        errMsg,
        overlayVisible,
        discardResponse,
        pending: !!(window as unknown as { _history_update_pending?: boolean })._history_update_pending,
      }
    })
    await page.clock.runFor(50)
    expect(g3Res.threw, 'G3: non-rate-limit flush error rethrown from reloadPage').toBe(true)
    expect(g3Res.errMsg, 'G3: rethrown error is the non-rate-limit SecurityError').toContain('cannot be created in a document with origin')
    expect(g3Res.overlayVisible, 'G3: loading overlay cleared immediately on flush error').toBe(false)
    await expect(page.locator('.loading.visible'), 'G3: loading overlay stays cleared after render tick').toHaveCount(0)
    expect(g3Res.discardResponse, 'G3: beforeunload returns exact discard prompt immediately').toBe('Discard unsaved changes?')
    expect(g3Res.pending, 'G3: pending history cancelled on flush error').toBe(false)

    expect(pageErrors, 'zero uncaught page errors across all fast checks').toEqual([])
    expect(applyErrors, 'zero remote apply errors across all fast checks').toEqual([])
    await expect(page.locator('.sync-sign.failed, .sync-sign.stopped'), 'no red sync sign').toHaveCount(0)
  } finally {
    await page.close().catch(() => {})
    if (createdIds.length) {
      try {
        const delBatch = firestore().batch()
        for (const id of createdIds) delBatch.delete(firestore().collection('items').doc(id))
        await delBatch.commit()
      } catch {
        cleanupRefusals++
      }
    }
  }
  expect(cleanupRefusals, 'server cleanup deleted all fast-check docs cleanly').toBe(0)
})
