import { expect, test, type Page } from '@playwright/test'
import { focusMindbox, mindbox } from './editor_helpers.js'
import { ALICE, firestore, laneProjectId, loadAdmin, loadAnonymous, loadUser, secretFor, waitForApp } from './helpers.js'
import { savedId } from './editor_helpers.js'
import { isEmulatorChannel400, timeoutWithWait } from './lifecycle_helpers.js'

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
  const reload = page.locator('.button.confirm', { hasText: /^Reload$/ })
  await expect(reload).toBeVisible()
  await expect(page.locator('.button.cancel', { hasText: /^Later$/ })).toBeVisible()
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
  await expect(page.locator('.button.confirm', { hasText: /^Reload$/ })).toBeVisible()
  expect(await page.evaluate(() => window._init_time), 'no reload while asking').toBe(before)
  await later.click()
  await expect(later).toBeHidden()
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
    // the CONTROL: a write that settles first, timed, so the "never settles" below is not a slow
    // emulator: the dead write's wait is derived from what the control needed
    const started = Date.now()
    await page.evaluate(text => void window._create(text), CONTROL)
    await expect.poll(() => saveState(page, '#e2e_dead_client/control'), { timeout: 30_000 }).toEqual({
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
    const waitMs = Math.max(5_000, 5 * controlMs) // at least five times what the control needed, by construction
    // add the derived wait to a finite configured timeout so the rest of the row keeps its original
    // budget, and leave an unlimited timeout (0) unlimited (`controlMs` spans the awaited `_create`
    // plus the 30 s save poll, so `waitMs` is not bounded to 150 s)
    const nextTimeout = timeoutWithWait(testInfo.timeout, waitMs)
    if (nextTimeout > 0) testInfo.setTimeout(nextTimeout)
    await page.waitForTimeout(waitMs)
    expect(
      await saveState(page, '#e2e_dead_client/dead'),
      `the write never settles (control settled in ${controlMs} ms, waited ${waitMs} ms)`
    ).toEqual({ saving: true, savedText: '' })
    await expect(page.locator('.background.visible'), 'no modal').toBeHidden()
    expect(errors, 'no error').toEqual([])
    // the restore: the hung write is an unsaved edit, so the app asks first; Reload reloads
    await restore(page)
    const reload = page.locator('.button.confirm', { hasText: /^Reload$/ })
    await expect(reload).toBeVisible()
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
    await expect.poll(() => saveState(page, '#e2e_dead_client/after'), { timeout: 30_000 }).toEqual({
      saving: false,
      savedText: AFTER,
    })
    for (const name of ['#e2e_dead_client/control', '#e2e_dead_client/after']) await deleteSettled(page, name)
  })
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
    await loadReturning(page)
    const before = await page.evaluate(() => window._init_time)
    await instanceRecorded(page)
    const logs: string[] = []
    page.on('console', msg => logs.push(msg.text()))
    // the SDK's own pagehide handler: the zombie mark, then (this UA) the restricted queue where
    // every later operation hangs (see the dead-client row above); a short deadline, since the
    // probe hangs for good on this client
    await page.evaluate(() => {
      window._probe_timeout_ms = 2_000
      window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true }))
    })
    // an attempt invalidated by a hide before its deadline (review 0 R2): no reload, no prompt
    await setVisibility(page, 'hidden')
    await setVisibility(page, 'visible', 1_830_000)
    await page.waitForTimeout(300) // the attempt is pending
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
  } finally {
    await page.context().setOffline(false)
  }
  await expect.poll(() => page.evaluate(() => window._server_current), { timeout: 60_000 }).toBe(true)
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

// THE QUESTION BEFORE A LARGE WRITE INTO AN ITEM (Item.write: "Write N bytes ... into ...?") stands at 512 KB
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
  expect(asked, 'the one question, with the size and the item').toEqual([`confirm: Write 524288 bytes (type '') into ${BIG}?`])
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
  expect(asked.slice(1), "the block's own question, at the old line").toEqual([`confirm: Write 262144 bytes (type '_output') into ${BIG}?`])
  await deleteSettled(page, BIG)
})

