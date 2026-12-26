import { expect, test, type Browser, type CDPSession, type Page } from '@playwright/test'
import { encryptWithSecret } from '../../src/crypto.js'
import { SCROLLER_CHOOSER_ID } from '../../src/scroller_trial.js'
import { mindbox } from './editor_helpers.js'
import { ADMIN, firestore, secretFor, signIn, waitForApp } from './helpers.js'

const ADMIN_SECRET = secretFor(ADMIN, 'collapse-scroll-secret')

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

async function waitFrames(page: Page, count = 6) {
  await page.evaluate(
    n =>
      new Promise<void>(resolve => {
        let left = n
        const step = () => {
          if (--left <= 0) resolve()
          else requestAnimationFrame(step)
        }
        requestAnimationFrame(step)
      }),
    count,
  )
}

async function waitLayoutSettled(page: Page, minLayouts = 0) {
  await expect
    .poll(
      () =>
        page.evaluate(min => {
          const w = window as unknown as { __layoutCount?: number; __layoutPending?: boolean }
          return !w.__layoutPending && (w.__layoutCount ?? 0) >= min
        }, minLayouts),
      { timeout: 15_000, message: `layout settled (count >= ${minLayouts})` },
    )
    .toBe(true)
  await waitFrames(page, 4)
}

async function prepareAdminPersonal(page: Page, url = '/') {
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

async function enterPageMode(page: Page) {
  const chooser = page.locator(`#${SCROLLER_CHOOSER_ID}`)
  const refusal = page.locator('.background.visible .modal').filter({ hasText: '/_scroller:' })
  await expect(async () => {
    await page.evaluate(() => {
      const el = document.getElementById('textarea-mindbox') as HTMLTextAreaElement | null
      el?.focus({ preventScroll: true })
    })
    await expect(mindbox(page)).toBeFocused({ timeout: 5_000 })
    await mindbox(page).fill('/_scroller')
    await page.keyboard.press('Shift+Enter')
    await expect(chooser.or(refusal).first()).toBeVisible({ timeout: 15_000 })
    if (await refusal.isVisible()) {
      await page.keyboard.press('Escape')
      await expect(page.locator('.background.visible')).toBeHidden({ timeout: 5_000 })
      throw new Error('refused')
    }
  }).toPass({ timeout: 30_000 })
  await chooser.locator('[data-scroller-choice="page"]').click()
  await waitForApp(page)
  await expect.poll(() => page.evaluate(() => window._scroller_mode), { timeout: 15_000 }).toBe('page')
  await revealAllItems(page)
  await waitLayoutSettled(page)
}

async function revealAllItems(page: Page) {
  for (let i = 0; i < 6; i++) {
    const clicked = await page.evaluate(() => {
      const btn = document.querySelector<HTMLElement>('.toggle.show')
      if (!btn) return false
      btn.click()
      return true
    })
    if (!clicked) break
    await page.waitForTimeout(50)
  }
}

async function seedNotes(page: Page, notes: string[]) {
  await page.evaluate(async texts => {
    for (const t of texts) {
      window._create(t)
      await new Promise(r => setTimeout(r, 15))
    }
  }, notes)
  await waitAllSaved(page)
  await revealAllItems(page)
  await waitLayoutSettled(page)
}

async function tapPoint(page: Page, cdp: CDPSession | null, x: number, y: number) {
  if (cdp) {
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y, id: 1 }] })
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
  } else {
    await page.mouse.click(x, y)
  }
}

async function visiblePointIn(page: Page, selector: string): Promise<{ x: number; y: number }> {
  const pt = await page.evaluate(sel => {
    const el = document.querySelector<HTMLElement>(sel)
    if (!el) return null
    const vh = window.visualViewport?.height ?? window.innerHeight
    const r = el.getBoundingClientRect()
    const top = Math.max(r.top + 8, 40)
    const bottom = Math.min(r.bottom - 8, vh - 40)
    if (bottom <= top || r.width <= 4) return null
    const x = Math.round(r.left + r.width / 2)
    const y = Math.round((top + bottom) / 2)
    const hit = document.elementFromPoint(x, y)
    if (!hit || (!el.contains(hit) && !hit.contains(el))) return null
    return { x, y }
  }, selector)
  expect(pt, `visible hit-testable point inside ${selector}`).toBeTruthy()
  return pt!
}

type ItemGeom = {
  mode: string
  scrollTop: number
  vh: number
  layouts: number
  pending: boolean
  readerSeq: number
  itemOffsetTop: number
  itemRect: { top: number; bottom: number; height: number }
  cardRect: { top: number; bottom: number; height: number; width: number }
  firstLineRect: { top: number; bottom: number; height: number; width: number }
}

async function itemIdByLabel(page: Page, label: string): Promise<string> {
  const id = await page.evaluate(lbl => {
    const item = window._item(lbl, true) as { id?: string } | null
    return item?.id ?? null
  }, label)
  expect(id, `item exists for ${label}`).toBeTruthy()
  return id!
}

async function itemSavedIdByLabel(page: Page, label: string): Promise<string> {
  const id = await page.evaluate(lbl => {
    const item = window._item(lbl, true) as { id?: string } | null
    if (!item?.id) return null
    const list = window.__items as unknown as { id?: string; savedId?: string }[]
    const rec = list.find(it => it.id === item.id)
    return rec?.savedId ?? null
  }, label)
  expect(id, `savedId exists for ${label}`).toBeTruthy()
  return id!
}

async function readGeometry(page: Page, itemId: string): Promise<ItemGeom> {
  const geom = await page.evaluate(id => {
    const w = window as unknown as {
      _scroller?: () => HTMLElement
      _scroller_mode?: string
      __layoutCount?: number
      __layoutPending?: boolean
      _reader_scroll_seq?: number
    }
    const scroller = w._scroller?.() ?? document.body
    const superEl = document.querySelector<HTMLElement>(`.column:not(.hidden) #super-container-${id}`)
    const cardEl = superEl?.querySelector<HTMLElement>(':scope > .container')
    const itemEl = superEl?.querySelector<HTMLElement>(`#item-${id}`)
    const firstLine = itemEl?.querySelector<HTMLElement>('.content mark.label')
    if (!superEl || !cardEl || !firstLine) return null
    const ir = superEl.getBoundingClientRect()
    const cr = cardEl.getBoundingClientRect()
    const fr = firstLine.getBoundingClientRect()
    return {
      mode: w._scroller_mode ?? 'unknown',
      scrollTop: scroller.scrollTop,
      vh: window.visualViewport?.height ?? window.innerHeight,
      layouts: w.__layoutCount ?? 0,
      pending: !!w.__layoutPending,
      readerSeq: w._reader_scroll_seq ?? 0,
      itemOffsetTop: superEl.offsetTop,
      itemRect: { top: ir.top, bottom: ir.bottom, height: ir.height },
      cardRect: { top: cr.top, bottom: cr.bottom, height: cr.height, width: cr.width },
      firstLineRect: { top: fr.top, bottom: fr.bottom, height: fr.height, width: fr.width },
    }
  }, itemId)
  expect(geom, `geometry for item ${itemId}`).toBeTruthy()
  return geom!
}

async function scrollAndWaitQuiet(page: Page, y: number) {
  await page.evaluate(dest => window._scroll_to(dest), y)
  await waitFrames(page, 4)
  // Wait past tryLayout's 500 ms lastScrollTime guard so the tap's own layout fires cleanly without extra deferral.
  await page.waitForTimeout(550)
  await waitLayoutSettled(page)
}

async function startScrollTrace(page: Page) {
  await page.evaluate(() => {
    const w = window as unknown as {
      _scroller?: () => HTMLElement
      __csTrace?: { values: number[]; stop: () => void }
    }
    w.__csTrace?.stop()
    const scroller = w._scroller?.() ?? document.body
    const values: number[] = [scroller.scrollTop]
    const record = () => {
      const top = scroller.scrollTop
      if (Math.abs(top - values[values.length - 1]) > 0.5) values.push(top)
    }
    let raf = 0
    let active = true
    const step = () => {
      if (!active) return
      record()
      raf = requestAnimationFrame(step)
    }
    window.addEventListener('scroll', record, { capture: true, passive: true })
    scroller.addEventListener('scroll', record, { passive: true })
    raf = requestAnimationFrame(step)
    w.__csTrace = {
      values,
      stop: () => {
        active = false
        cancelAnimationFrame(raf)
        window.removeEventListener('scroll', record, { capture: true })
        scroller.removeEventListener('scroll', record)
        record()
      },
    }
  })
}

async function finishScrollTraceAndAssertOnce(
  page: Page,
  beforeScrollTop: number,
  afterScrollTop: number,
  label: string,
) {
  await page.waitForTimeout(1000)
  const values = await page.evaluate(() => {
    const w = window as unknown as { __csTrace?: { values: number[]; stop: () => void } }
    w.__csTrace?.stop()
    const out = w.__csTrace?.values ?? []
    delete w.__csTrace
    return out
  })
  const plateaus: number[] = []
  for (const v of values) {
    if (!plateaus.length || Math.abs(v - plateaus[plateaus.length - 1]) > 1) plateaus.push(v)
  }
  expect(
    plateaus.length,
    `${label}: scroll moved in exactly one step with no reversal or second jump (plateaus=${JSON.stringify(plateaus)})`,
  ).toBe(2)
  expect(Math.abs(plateaus[0] - beforeScrollTop), `${label}: trace started at pre-tap scrollTop`).toBeLessThanOrEqual(1)
  expect(Math.abs(plateaus[1] - afterScrollTop), `${label}: trace ended at settled scrollTop`).toBeLessThanOrEqual(1)
  expect(plateaus[1], `${label}: single jump moved upward`).toBeLessThan(plateaus[0] - 100)
}

function makeTallInertBody(lines = 90): string {
  return Array.from(
    { length: lines },
    (_, i) => `Reply paragraph ${i + 1}: detail line inside a tall agent reply.`,
  ).join('\n\n')
}

function makeInertNote(label: string, body: string, preamble = ''): string {
  return `${label} first line of ${label.split(' ')[0].slice(1)}\n${preamble}<!--inert-->\n${body}\n<!--/inert-->`
}

function makeCodeToggleNote(label: string, bodyHeight = 2200): string {
  const closed =
    `<span class="cs-code-closed" style="display:none;cursor:pointer" ` +
    `onclick="event.stopPropagation();event.preventDefault();const c=this.closest('.container');c.querySelector('.cs-code-open').style.display='block';this.style.display='none';window._item_hooks?.[c.dataset.itemId]?.resize('toggle')">` +
    `show code section</span>`
  const open =
    `<div class="cs-code-open" style="cursor:pointer" ` +
    `onclick="event.stopPropagation();event.preventDefault();const c=this.closest('.container');this.style.display='none';c.querySelector('.cs-code-closed').style.display='inline';window._item_hooks?.[c.dataset.itemId]?.resize('toggle')">` +
    `<div style="height:${bodyHeight}px;background:rgba(255,255,255,0.04)">tall item-code toggle body</div>` +
    `</div>`
  return `${label} first line of item-code toggle\n\n${closed}\n${open}`
}

const FILLER_TOP = [
  '#cs_top_1 #_pin\n\n<div style="height: 600px"></div>',
  '#cs_top_2 #_pin\n\n<div style="height: 600px"></div>',
]

const FILLER_BOTTOM = [
  '#cs_bot_3\n\n<div style="height: 900px"></div>',
  '#cs_bot_2\n\n<div style="height: 900px"></div>',
  '#cs_bot_1\n\n<div style="height: 900px"></div>',
]

async function runInLayouts(
  browser: Browser,
  browserName: string,
  notes: string[],
  modes: readonly ('body' | 'page')[],
  run: (ctx: { page: Page; cdp: CDPSession | null; mode: 'body' | 'page' }) => Promise<void>,
) {
  const adminSnapshot = await snapshotAccount(ADMIN.uid)
  let settling = false
  const pageErrors: string[] = []
  const isAbort = makeWebKitAbortFilter(browserName, () => settling)
  const context = await browser.newContext({ viewport: { width: 430, height: 844 }, hasTouch: true })
  const page = await context.newPage()
  page.on('pageerror', err => void (!isAbort(err) && pageErrors.push(err.message)))
  const cdp = browserName === 'chromium' ? await context.newCDPSession(page) : null
  try {
    await prepareAdminPersonal(page)
    await seedNotes(page, notes)
    if (modes.includes('body')) {
      expect(await page.evaluate(() => window._scroller_mode), 'Body layout active').toBe('body')
      await run({ page, cdp, mode: 'body' })
    }
    if (modes.includes('page')) {
      await enterPageMode(page)
      expect(await page.evaluate(() => window._scroller_mode), 'Page layout active').toBe('page')
      await run({ page, cdp, mode: 'page' })
    }
  } finally {
    settling = true
    await context.close()
    await cleanupAccount(adminSnapshot)
  }
  expect(pageErrors, 'no uncaught page errors').toEqual([])
}

async function runInBothLayouts(
  browser: Browser,
  browserName: string,
  notes: string[],
  run: (ctx: { page: Page; cdp: CDPSession | null; mode: 'body' | 'page' }) => Promise<void>,
) {
  await runInLayouts(browser, browserName, notes, ['body', 'page'], run)
}

for (const targetMode of ['body', 'page'] as const) {
  test(`collapse off-screen brings item into view once in ${targetMode === 'body' ? 'Body' : 'Page'} layout (inert section and item-code toggle)`, async ({
    browser,
    browserName,
  }) => {
    const notes = [
      ...FILLER_TOP,
      ...FILLER_BOTTOM,
      makeCodeToggleNote('#cs_code_toggle'),
      makeInertNote('#cs_reply', makeTallInertBody(90)),
    ]
    await runInLayouts(browser, browserName, notes, [targetMode], async ({ page, cdp, mode }) => {
      // 1) Inert section (agent reply): open, scroll deep inside, tap to collapse.
      const replyId = await itemIdByLabel(page, '#cs_reply')
      const headGeom = await readGeometry(page, replyId)
      await scrollAndWaitQuiet(page, headGeom.itemOffsetTop - 120)
      const openPt = await visiblePointIn(page, `#item-${replyId} .inert-block .inert-line`)
      await tapPoint(page, cdp, openPt.x, openPt.y)
      await expect(page.locator(`#item-${replyId} .inert-block.opened`)).toBeVisible({ timeout: 5_000 })
      await waitLayoutSettled(page)

      const opened = await readGeometry(page, replyId)
      expect(opened.itemRect.height, `${mode}: opened inert item is tall`).toBeGreaterThan(1800)

      // Scroll deep inside the tall open reply so the item's top sits far above the viewport.
      await scrollAndWaitQuiet(page, opened.itemOffsetTop + 1300)
      const beforeInert = await readGeometry(page, replyId)
      expect(
        beforeInert.itemRect.top,
        `${mode}: premise — inert item top is above viewport before collapse`,
      ).toBeLessThan(-1000)

      const collapsePt = await visiblePointIn(page, `#item-${replyId} .inert-block`)
      await startScrollTrace(page)
      await tapPoint(page, cdp, collapsePt.x, collapsePt.y)
      await expect(page.locator(`#item-${replyId} .inert-block.closed`)).toBeVisible({ timeout: 5_000 })
      await waitLayoutSettled(page, beforeInert.layouts + 1)

      const afterInert = await readGeometry(page, replyId)
      console.info(
        `[collapse_scroll ${browserName} ${mode} inert] before scrollTop=${beforeInert.scrollTop.toFixed(1)} rect=${JSON.stringify(beforeInert.itemRect)} -> after scrollTop=${afterInert.scrollTop.toFixed(1)} rect=${JSON.stringify(afterInert.itemRect)} firstLine=${JSON.stringify(afterInert.firstLineRect)}`,
      )
      expect(afterInert.firstLineRect.height, `${mode}: inert item first line has positive height`).toBeGreaterThan(0)
      expect(afterInert.firstLineRect.width, `${mode}: inert item first line has positive width`).toBeGreaterThan(0)
      expect(afterInert.firstLineRect.top, `${mode}: inert item first line top inside viewport`).toBeGreaterThanOrEqual(
        0,
      )
      expect(
        afterInert.firstLineRect.bottom,
        `${mode}: inert item first line bottom inside viewport`,
      ).toBeLessThanOrEqual(afterInert.vh)
      await finishScrollTraceAndAssertOnce(page, beforeInert.scrollTop, afterInert.scrollTop, `${mode} inert`)

      // 2) Item-code toggle (`resize('toggle')`): starts open, scroll deep inside, tap to collapse.
      const codeId = await itemIdByLabel(page, '#cs_code_toggle')
      const codeOpen = await readGeometry(page, codeId)
      expect(codeOpen.itemRect.height, `${mode}: item-code toggle starts tall`).toBeGreaterThan(1800)

      await scrollAndWaitQuiet(page, codeOpen.itemOffsetTop + 1300)
      const beforeCode = await readGeometry(page, codeId)
      expect(
        beforeCode.itemRect.top,
        `${mode}: premise — item-code toggle top is above viewport before collapse`,
      ).toBeLessThan(-1000)

      const codePt = await visiblePointIn(page, `#item-${codeId} .cs-code-open`)
      await startScrollTrace(page)
      await tapPoint(page, cdp, codePt.x, codePt.y)
      await expect(page.locator(`#item-${codeId} .cs-code-open`)).toBeHidden({ timeout: 5_000 })
      await waitLayoutSettled(page, beforeCode.layouts + 1)

      const afterCode = await readGeometry(page, codeId)
      console.info(
        `[collapse_scroll ${browserName} ${mode} code-toggle] before scrollTop=${beforeCode.scrollTop.toFixed(1)} rect=${JSON.stringify(beforeCode.itemRect)} -> after scrollTop=${afterCode.scrollTop.toFixed(1)} rect=${JSON.stringify(afterCode.itemRect)} firstLine=${JSON.stringify(afterCode.firstLineRect)}`,
      )
      expect(afterCode.firstLineRect.height, `${mode}: code-toggle first line has positive height`).toBeGreaterThan(0)
      expect(afterCode.firstLineRect.width, `${mode}: code-toggle first line has positive width`).toBeGreaterThan(0)
      expect(afterCode.firstLineRect.top, `${mode}: code-toggle first line top inside viewport`).toBeGreaterThanOrEqual(
        0,
      )
      expect(
        afterCode.firstLineRect.bottom,
        `${mode}: code-toggle first line bottom inside viewport`,
      ).toBeLessThanOrEqual(afterCode.vh)
      await finishScrollTraceAndAssertOnce(page, beforeCode.scrollTop, afterCode.scrollTop, `${mode} code-toggle`)
    })
  })
}

test('control: collapse that leaves the item in view keeps scroll unchanged in Body and Page layouts', async ({
  browser,
  browserName,
}) => {
  const notes = [...FILLER_TOP, ...FILLER_BOTTOM, makeInertNote('#cs_inview', makeTallInertBody(80))]
  await runInBothLayouts(browser, browserName, notes, async ({ page, cdp, mode }) => {
    const id = await itemIdByLabel(page, '#cs_inview')
    const initial = await readGeometry(page, id)
    await scrollAndWaitQuiet(page, initial.itemOffsetTop - 120)

    const openPt = await visiblePointIn(page, `#item-${id} .inert-block .inert-line`)
    await tapPoint(page, cdp, openPt.x, openPt.y)
    await expect(page.locator(`#item-${id} .inert-block.opened`)).toBeVisible({ timeout: 5_000 })
    await waitLayoutSettled(page)

    // Place the item in the viewport's lower 200 px with the whole closed card visible.
    const opened = await readGeometry(page, id)
    await scrollAndWaitQuiet(page, opened.itemOffsetTop - (opened.vh - 150))
    const before = await readGeometry(page, id)
    expect(before.itemRect.top, `${mode}: premise — item top sits in lower 200 px of viewport`).toBeGreaterThan(
      before.vh - 200,
    )
    expect(before.itemRect.top, `${mode}: premise — item top sits inside viewport`).toBeLessThan(before.vh - 90)

    const collapsePt = await visiblePointIn(page, `#item-${id} .inert-block`)
    await tapPoint(page, cdp, collapsePt.x, collapsePt.y)
    await expect(page.locator(`#item-${id} .inert-block.closed`)).toBeVisible({ timeout: 5_000 })
    await waitLayoutSettled(page, before.layouts + 1)
    await page.waitForTimeout(400)

    const after = await readGeometry(page, id)
    console.info(
      `[collapse_scroll_b2 ${browserName} ${mode} lower-200] before scrollTop=${before.scrollTop.toFixed(1)} card=${JSON.stringify(before.cardRect)} -> after scrollTop=${after.scrollTop.toFixed(1)} card=${JSON.stringify(after.cardRect)}`,
    )
    expect(after.cardRect.height, `${mode}: closed card has positive height`).toBeGreaterThan(0)
    expect(after.cardRect.top, `${mode}: whole closed card top inside viewport`).toBeGreaterThanOrEqual(0)
    expect(after.cardRect.bottom, `${mode}: whole closed card bottom inside viewport`).toBeLessThanOrEqual(after.vh)
    expect(
      Math.abs(after.scrollTop - before.scrollTop),
      `${mode}: in-view collapse keeps scroll unchanged within 1 px`,
    ).toBeLessThanOrEqual(1)
  })
})

test('control: expand keeps scroll unchanged in Body and Page layouts even when item top is above viewport', async ({
  browser,
  browserName,
}) => {
  const preamble = '<div style="height: 1100px">tall preamble above collapsed section</div>\n\n'
  const notes = [...FILLER_TOP, ...FILLER_BOTTOM, makeInertNote('#cs_expand', makeTallInertBody(80), preamble)]
  await runInBothLayouts(browser, browserName, notes, async ({ page, cdp, mode }) => {
    const id = await itemIdByLabel(page, '#cs_expand')
    const initial = await readGeometry(page, id)
    // Scroll down past the tall preamble so item top is far ABOVE viewport while the collapsed head line is in view.
    await scrollAndWaitQuiet(page, initial.itemOffsetTop + 900)
    const before = await readGeometry(page, id)
    expect(before.itemRect.top, `${mode}: premise — item top is above viewport before expand`).toBeLessThan(-700)

    const headPt = await visiblePointIn(page, `#item-${id} .inert-block .inert-line`)
    await tapPoint(page, cdp, headPt.x, headPt.y)
    await expect(page.locator(`#item-${id} .inert-block.opened`)).toBeVisible({ timeout: 5_000 })
    await waitLayoutSettled(page, before.layouts + 1)
    await page.waitForTimeout(400)

    const after = await readGeometry(page, id)
    expect(after.itemRect.height, `${mode}: item grew on expand`).toBeGreaterThan(before.itemRect.height + 1000)
    expect(
      Math.abs(after.scrollTop - before.scrollTop),
      `${mode}: expand keeps scroll unchanged within 1 px`,
    ).toBeLessThanOrEqual(1)

    // Collapse the same section while the 1,100 px preamble remains above the viewport: the closed line
    // stays visible at the bottom of the item, so scroll must stay unchanged.
    const collapsePt = await visiblePointIn(page, `#item-${id} .inert-block`)
    await tapPoint(page, cdp, collapsePt.x, collapsePt.y)
    await expect(page.locator(`#item-${id} .inert-block.closed`)).toBeVisible({ timeout: 5_000 })
    await waitLayoutSettled(page, after.layouts + 1)
    await page.waitForTimeout(400)

    const afterCollapse = await readGeometry(page, id)
    const closedLine = await page.evaluate(itemId => {
      const el = document.querySelector<HTMLElement>(`#item-${itemId} .inert-block .inert-line`)
      if (!el) return null
      const r = el.getBoundingClientRect()
      return { top: r.top, bottom: r.bottom, height: r.height, width: r.width }
    }, id)
    console.info(
      `[collapse_scroll_b2 ${browserName} ${mode} preamble-collapse] before scrollTop=${after.scrollTop.toFixed(1)} -> after scrollTop=${afterCollapse.scrollTop.toFixed(1)} card=${JSON.stringify(afterCollapse.cardRect)} closedLine=${JSON.stringify(closedLine)}`,
    )
    expect(
      Math.abs(afterCollapse.scrollTop - after.scrollTop),
      `${mode}: preamble collapse keeps scroll unchanged within 1 px`,
    ).toBeLessThanOrEqual(1)
    expect(closedLine, `${mode}: closed inert line exists`).toBeTruthy()
    expect(closedLine!.height, `${mode}: closed inert line has positive height`).toBeGreaterThan(0)
    expect(closedLine!.top, `${mode}: closed inert line top remains inside viewport`).toBeGreaterThanOrEqual(0)
    expect(closedLine!.bottom, `${mode}: closed inert line bottom remains inside viewport`).toBeLessThanOrEqual(
      afterCollapse.vh,
    )
  })
})

test('sub-300 px collapse off-screen brings item into view without queuing a layout pass in Body and Page layouts', async ({
  browser,
  browserName,
}) => {
  const bodyHeight = 180
  const notes = [...FILLER_TOP, ...FILLER_BOTTOM, makeCodeToggleNote('#cs_small_toggle', bodyHeight)]
  await runInBothLayouts(browser, browserName, notes, async ({ page, cdp, mode }) => {
    const id = await itemIdByLabel(page, '#cs_small_toggle')
    const opened = await readGeometry(page, id)
    const cardTopInDoc = opened.scrollTop + opened.cardRect.top
    const estClosedHeight = opened.cardRect.height - bodyHeight
    expect(estClosedHeight, `${mode}: premise — open card taller than toggle body`).toBeGreaterThan(40)

    // Scroll so the closed card will sit wholly above the viewport while the open toggle body still peeks in.
    await scrollAndWaitQuiet(page, cardTopInDoc + estClosedHeight + 50)
    const before = await readGeometry(page, id)
    expect(before.pending, `${mode}: premise — settled fixture has no pending layout`).toBe(false)
    expect(before.cardRect.top, `${mode}: premise — card top above viewport`).toBeLessThan(0)
    expect(before.cardRect.bottom, `${mode}: premise — open toggle body peeks into viewport`).toBeGreaterThan(60)
    expect(
      before.cardRect.bottom - bodyHeight,
      `${mode}: premise — shrinking by ${bodyHeight} px moves closed card wholly above viewport`,
    ).toBeLessThan(0)

    const togglePt = await visiblePointIn(page, `#item-${id} .cs-code-open`)
    await startScrollTrace(page)
    await tapPoint(page, cdp, togglePt.x, togglePt.y)
    await expect(page.locator(`#item-${id} .cs-code-open`)).toBeHidden({ timeout: 5_000 })
    await expect
      .poll(() => page.evaluate(() => (window._scroller?.() ?? document.body).scrollTop), {
        timeout: 5_000,
        message: `${mode}: sub-300 px off-screen collapse scrolls upward`,
      })
      .toBeLessThan(before.scrollTop - 100)
    // Wait past tryLayout's 250 ms timer and confirm no reversal or second jump over 1 s.
    const settledTop = await page.evaluate(() => (window._scroller?.() ?? document.body).scrollTop)
    await finishScrollTraceAndAssertOnce(page, before.scrollTop, settledTop, `${mode} sub-300`)

    const after = await readGeometry(page, id)
    const shrink = before.cardRect.height - after.cardRect.height
    console.info(
      `[collapse_scroll_b2 ${browserName} ${mode} sub-300] shrink=${shrink.toFixed(1)} before scrollTop=${before.scrollTop.toFixed(1)} card=${JSON.stringify(before.cardRect)} -> after scrollTop=${after.scrollTop.toFixed(1)} card=${JSON.stringify(after.cardRect)} firstLine=${JSON.stringify(after.firstLineRect)} layouts=${before.layouts}->${after.layouts}`,
    )
    expect(shrink, `${mode}: actual shrink is positive`).toBeGreaterThan(100)
    expect(shrink, `${mode}: actual shrink is under 300 px`).toBeLessThan(300)
    expect(after.scrollTop, `${mode}: sub-300 px collapse moved scroll upward`).toBeLessThan(before.scrollTop - 100)
    expect(after.firstLineRect.height, `${mode}: first line has positive height`).toBeGreaterThan(0)
    expect(after.firstLineRect.width, `${mode}: first line has positive width`).toBeGreaterThan(0)
    expect(after.firstLineRect.top, `${mode}: first line top inside viewport`).toBeGreaterThanOrEqual(0)
    expect(after.firstLineRect.bottom, `${mode}: first line bottom inside viewport`).toBeLessThanOrEqual(after.vh)
    expect(after.pending, `${mode}: settled sub-300 px collapse queued no layout pass`).toBe(false)
    expect(after.layouts, `${mode}: settled sub-300 px collapse ran no layout pass`).toBe(before.layouts)
  })
})

test('control: remote collapse with no tap keeps scroll unchanged in Body and Page layouts', async ({
  browser,
  browserName,
}) => {
  const tallText = makeInertNote('#cs_remote', makeTallInertBody(90))
  const shortText = makeInertNote('#cs_remote', 'Short remote replacement line.')
  const notes = [...FILLER_TOP, ...FILLER_BOTTOM, tallText]
  await runInBothLayouts(browser, browserName, notes, async ({ page, cdp, mode }) => {
    const id = await itemIdByLabel(page, '#cs_remote')
    const docId = await itemSavedIdByLabel(page, '#cs_remote')
    // Ensure the doc holds the tall text at the start of each layout pass (Page reloads after Body shrank it).
    if (mode === 'page') {
      const tallCipher = await encryptWithSecret(JSON.stringify({ text: tallText, attr: null }), ADMIN_SECRET)
      await firestore().collection('items').doc(docId).update({ cipher: tallCipher, text: null, attr: null })
      await expect
        .poll(
          () =>
            page.evaluate(([lbl, want]) => (window._item(lbl, true) as { text?: string } | null)?.text === want, [
              '#cs_remote',
              tallText,
            ] as const),
          {
            timeout: 15_000,
          },
        )
        .toBe(true)
      await waitLayoutSettled(page)
    }

    const headGeom = await readGeometry(page, id)
    await scrollAndWaitQuiet(page, headGeom.itemOffsetTop - 120)
    const openPt = await visiblePointIn(page, `#item-${id} .inert-block .inert-line`)
    await tapPoint(page, cdp, openPt.x, openPt.y)
    await expect(page.locator(`#item-${id} .inert-block.opened`)).toBeVisible({ timeout: 5_000 })
    await waitLayoutSettled(page)

    const opened = await readGeometry(page, id)
    expect(opened.itemRect.height, `${mode}: premise — remote target is tall when open`).toBeGreaterThan(1800)

    await scrollAndWaitQuiet(page, opened.itemOffsetTop + 1300)
    const before = await readGeometry(page, id)
    expect(before.itemRect.top, `${mode}: premise — item top is far above viewport before remote shrink`).toBeLessThan(
      -1000,
    )

    // Deliver a remote shrink directly via Firestore (no tap on the page).
    const shortCipher = await encryptWithSecret(JSON.stringify({ text: shortText, attr: null }), ADMIN_SECRET)
    await firestore().collection('items').doc(docId).update({ cipher: shortCipher, text: null, attr: null })
    await expect
      .poll(
        () =>
          page.evaluate(([lbl, want]) => (window._item(lbl, true) as { text?: string } | null)?.text === want, [
            '#cs_remote',
            shortText,
          ] as const),
        {
          timeout: 15_000,
        },
      )
      .toBe(true)
    await waitLayoutSettled(page, before.layouts + 1)
    await page.waitForTimeout(400)

    const after = await readGeometry(page, id)
    expect(after.itemRect.height, `${mode}: remote update shrank item`).toBeLessThan(before.itemRect.height - 1500)
    expect(
      Math.abs(after.scrollTop - before.scrollTop),
      `${mode}: remote collapse keeps scroll unchanged within 1 px`,
    ).toBeLessThanOrEqual(1)
  })
})

test('control: reader scroll before layout pass runs wins over collapse in Body and Page layouts', async ({
  browser,
  browserName,
}) => {
  const notes = [...FILLER_TOP, ...FILLER_BOTTOM, makeInertNote('#cs_reader_wins', makeTallInertBody(90))]
  await runInBothLayouts(browser, browserName, notes, async ({ page, cdp, mode }) => {
    const id = await itemIdByLabel(page, '#cs_reader_wins')
    const headGeom = await readGeometry(page, id)
    await scrollAndWaitQuiet(page, headGeom.itemOffsetTop - 120)

    const openPt = await visiblePointIn(page, `#item-${id} .inert-block .inert-line`)
    await tapPoint(page, cdp, openPt.x, openPt.y)
    await expect(page.locator(`#item-${id} .inert-block.opened`)).toBeVisible({ timeout: 5_000 })
    await waitLayoutSettled(page)

    const opened = await readGeometry(page, id)
    await scrollAndWaitQuiet(page, opened.itemOffsetTop + 1300)
    const before = await readGeometry(page, id)
    expect(before.itemRect.top, `${mode}: premise — item top far above viewport`).toBeLessThan(-1000)

    const collapsePt = await visiblePointIn(page, `#item-${id} .inert-block`)
    await tapPoint(page, cdp, collapsePt.x, collapsePt.y)
    await expect(page.locator(`#item-${id} .inert-block.closed`)).toBeVisible({ timeout: 5_000 })

    // Verify layout is still pending (has not run yet) when the reader's own wheel scroll arrives.
    const mid = await readGeometry(page, id)
    expect(mid.pending, `${mode}: premise — layout pass is pending when reader scrolls`).toBe(true)
    expect(mid.layouts, `${mode}: premise — layout pass has not yet run`).toBe(before.layouts)

    await page.mouse.move(215, 420)
    await page.mouse.wheel(0, 180)
    await expect
      .poll(
        () =>
          page.evaluate(() => ({
            seq: (window as unknown as { _reader_scroll_seq?: number })._reader_scroll_seq ?? 0,
            top: (window._scroller?.() ?? document.body).scrollTop,
          })),
        { timeout: 5_000, message: `${mode}: reader wheel scrolled page` },
      )
      .toEqual({
        seq: expect.any(Number),
        top: expect.any(Number),
      })
    await expect
      .poll(() => page.evaluate(() => (window as unknown as { _reader_scroll_seq?: number })._reader_scroll_seq ?? 0), {
        timeout: 5_000,
      })
      .toBeGreaterThan(before.readerSeq)
    await expect
      .poll(() => page.evaluate(() => (window._scroller?.() ?? document.body).scrollTop), { timeout: 5_000 })
      .toBeGreaterThan(before.scrollTop + 40)

    // Let wheel finish before tryLayout's 500 ms post-scroll deferral expires, then snapshot the reader's position.
    await page.waitForTimeout(150)
    const readerPos = await readGeometry(page, id)
    expect(readerPos.layouts, `${mode}: premise — layout still deferred while reader settled`).toBe(before.layouts)

    await waitLayoutSettled(page, before.layouts + 1)
    await page.waitForTimeout(400)

    const after = await readGeometry(page, id)
    expect(
      Math.abs(after.scrollTop - readerPos.scrollTop),
      `${mode}: reader scroll wins — scroll stays within 1 px of where reader scrolled`,
    ).toBeLessThanOrEqual(1)

    // Also verify typing after a collapse tap before the layout pass runs cancels the collapse scroll.
    const headAgain = await readGeometry(page, id)
    await scrollAndWaitQuiet(page, headAgain.itemOffsetTop - 120)
    const reopenPt = await visiblePointIn(page, `#item-${id} .inert-block .inert-line`)
    await tapPoint(page, cdp, reopenPt.x, reopenPt.y)
    await expect(page.locator(`#item-${id} .inert-block.opened`)).toBeVisible({ timeout: 5_000 })
    await waitLayoutSettled(page)

    const reopened = await readGeometry(page, id)
    await scrollAndWaitQuiet(page, reopened.itemOffsetTop + 1300)
    const beforeKey = await readGeometry(page, id)
    expect(beforeKey.itemRect.top, `${mode}: premise — item top far above viewport before typed control`).toBeLessThan(
      -1000,
    )

    const collapsePt2 = await visiblePointIn(page, `#item-${id} .inert-block`)
    await tapPoint(page, cdp, collapsePt2.x, collapsePt2.y)
    await expect(page.locator(`#item-${id} .inert-block.closed`)).toBeVisible({ timeout: 5_000 })
    const midKey = await readGeometry(page, id)
    expect(midKey.pending, `${mode}: premise — layout pending when reader types`).toBe(true)
    expect(midKey.layouts, `${mode}: premise — layout not yet run before keypress`).toBe(beforeKey.layouts)

    await page.keyboard.press('Shift')
    await waitLayoutSettled(page, beforeKey.layouts + 1)
    await page.waitForTimeout(400)

    const afterKey = await readGeometry(page, id)
    expect(
      Math.abs(afterKey.scrollTop - beforeKey.scrollTop),
      `${mode}: reader keypress before layout cancels collapse scroll within 1 px`,
    ).toBeLessThanOrEqual(1)
  })
})

test('2026-11-20 focus rule: after a toggle tap with an editor focused, the page follows no caret in Body and Page layouts', async ({
  browser,
  browserName,
}) => {
  // Created oldest -> newest so #cs_focus_toggle renders ABOVE #cs_focus_editor: expanding #cs_focus_toggle
  // moves #cs_focus_editor down (setting its `mover` flag), so only `toggleResized` prevents scrolling to its caret.
  const notes = [
    ...FILLER_TOP,
    ...FILLER_BOTTOM,
    '#cs_focus_editor editable note with enough text for a caret\n\nsecond line of editable note',
    makeInertNote('#cs_focus_toggle #_pin', makeTallInertBody(60)),
  ]
  await runInBothLayouts(browser, browserName, notes, async ({ page, cdp, mode }) => {
    const toggleId = await itemIdByLabel(page, '#cs_focus_toggle')
    const editorId = await itemIdByLabel(page, '#cs_focus_editor')

    // Open the editor on #cs_focus_editor.
    const edGeom = await readGeometry(page, editorId)
    await scrollAndWaitQuiet(page, edGeom.itemOffsetTop - 120)
    await page.locator(`#item-${editorId} p`).first().click()
    await expect(page.locator(`#textarea-${editorId}`)).toBeFocused({ timeout: 5_000 })
    await waitLayoutSettled(page)

    // Scroll to show #cs_focus_toggle's collapsed head line in view while keeping the editor focused with a caret.
    const togGeom = await readGeometry(page, toggleId)
    await scrollAndWaitQuiet(page, togGeom.itemOffsetTop - 120)
    await page.evaluate(id => {
      const ta = document.getElementById(`textarea-${id}`) as HTMLTextAreaElement
      ta.focus({ preventScroll: true })
      ta.setSelectionRange(4, 4)
    }, editorId)
    await waitFrames(page, 2)

    const before = await readGeometry(page, toggleId)
    expect(
      await page.evaluate(() => document.activeElement?.id ?? null),
      `${mode}: premise — editor has focus before toggle tap`,
    ).toBe(`textarea-${editorId}`)

    // Tap to expand #cs_focus_toggle: pushes #cs_focus_editor far below the viewport and marks it a mover.
    const headPt = await visiblePointIn(page, `#item-${toggleId} .inert-block .inert-line`)
    await tapPoint(page, cdp, headPt.x, headPt.y)
    await expect(page.locator(`#item-${toggleId} .inert-block.opened`)).toBeVisible({ timeout: 5_000 })
    await waitLayoutSettled(page, before.layouts + 1)
    await page.waitForTimeout(400)

    const after = await readGeometry(page, toggleId)
    const activeAfter = await page.evaluate(() => document.activeElement?.id ?? null)
    const editorOffsetTop = await page.evaluate(id => {
      const el = document.querySelector<HTMLElement>(`.column:not(.hidden) #super-container-${id}`)
      return el?.offsetTop ?? null
    }, editorId)
    expect(
      editorOffsetTop,
      `${mode}: premise — expanded toggle pushed editor past original viewport bottom`,
    ).toBeGreaterThan(before.scrollTop + before.vh)
    expect(activeAfter, `${mode}: editor kept keyboard focus after toggle tap`).toBe(`textarea-${editorId}`)
    expect(
      Math.abs(after.scrollTop - before.scrollTop),
      `${mode}: page followed no caret after toggle tap (scroll unchanged within 1 px)`,
    ).toBeLessThanOrEqual(1)
  })
})
