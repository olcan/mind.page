import { expect, test, type CDPSession, type Page } from '@playwright/test'
import { asUser, focusMindbox, mindbox } from './editor_helpers.js'
import { SCROLLER_CHOOSER_ID } from '../../src/scroller_trial.js'
import { SWIPE } from '../../src/shell_swipe.js'
import { SWIPE_DIAG_EXPIRY_MS } from '../../src/shell_swipe_diag.js'
import { ADMIN, firestore, interceptMindItems, loadAnonymous, secretFor, signInRecovering, waitForApp } from './helpers.js'

test.describe.configure({ mode: 'serial' })

const ADMIN_SECRET = secretFor(ADMIN, 'shell-swipe-secret')
const IPHONE_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18_0 Mobile/15E148 Safari/604.1'

function makeWebKitAbortFilter(browserName: string, isSettling: () => boolean) {
  const emulatorHost = process.env.FIRESTORE_EMULATOR_HOST ?? '127.0.0.1:8080'
  return (err: Error) =>
    browserName === 'webkit' &&
    isSettling() &&
    (err.message.startsWith(`/${emulatorHost}/google.firestore.v1.Firestore/`) ||
      err.message.startsWith(`Fetch API cannot load http://${emulatorHost}/google.firestore.v1.Firestore/`)) &&
    /\/(Listen|Write)\/channel\?.* due to access control checks\.$/.test(err.message)
}

type AccountSnapshot = { uid: string; userDoc: Record<string, unknown> | null; itemIds: Set<string>; instanceIds: Set<string> }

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
  if (snapshot.userDoc) await db.collection('users').doc(snapshot.uid).set(snapshot.userDoc)
}

async function waitAllSaved(page: Page) {
  await expect
    .poll(
      () =>
        page.evaluate(() => {
          const list = window.__items as unknown as { text?: string; savedText?: string; saving?: boolean; saveTask?: unknown; unackedWrites?: unknown[] }[]
          return Array.isArray(list) && list.every(it => it.text === it.savedText && !it.saving && !it.saveTask && !it.unackedWrites?.length)
        }),
      { timeout: 30_000 },
    )
    .toBe(true)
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

// Installed via addInitScript on every test document so we observe the exact same scroll and
// visualViewport events that src/shell_swipe.ts uses for SWIPE.recentScrollMs.
function installScrollObserver() {
  const w = window as unknown as { __swScrollObs?: { count: number; lastAt: number } }
  if (w.__swScrollObs) return
  const obs = (w.__swScrollObs = { count: 0, lastAt: performance.now() })
  const note = () => {
    obs.count++
    obs.lastAt = performance.now()
  }
  window.addEventListener('scroll', note, { capture: true, passive: true })
  window.visualViewport?.addEventListener('scroll', note, { passive: true })
  window.visualViewport?.addEventListener('resize', note, { passive: true })
}

async function scrollCount(page: Page): Promise<number> {
  return page.evaluate(() => (window as unknown as { __swScrollObs?: { count: number } }).__swScrollObs?.count ?? -1)
}

// Wait until route pending states clear AND zero scroll/visualViewport events have fired for
// at least SWIPE.recentScrollMs + 50 ms (200 ms), guaranteeing the 150 ms moving-view cooldown
// has expired before any negative row runs.
async function waitScrollQuiet(page: Page, quietMs = SWIPE.recentScrollMs + 50): Promise<number> {
  await expect
    .poll(
      () =>
        page.evaluate(() => {
          const w = window as unknown as { _popstate_scroll_pending?: boolean; _history_update_pending?: boolean; __layoutPending?: boolean }
          return !w._popstate_scroll_pending && !w._history_update_pending && !w.__layoutPending && !document.querySelector('.loading.visible')
        }),
      { message: 'route pending flags clear before swipe', timeout: 15_000 },
    )
    .toBe(true)
  return page.evaluate(ms => {
    const w = window as unknown as { __swScrollObs?: { count: number; lastAt: number } }
    if (!w.__swScrollObs) {
      const obs = (w.__swScrollObs = { count: 0, lastAt: performance.now() })
      const note = () => { obs.count++; obs.lastAt = performance.now() }
      window.addEventListener('scroll', note, { capture: true, passive: true })
      window.visualViewport?.addEventListener('scroll', note, { passive: true })
      window.visualViewport?.addEventListener('resize', note, { passive: true })
    }
    return new Promise<number>(resolve => {
      const check = () => {
        const obs = w.__swScrollObs!
        const elapsed = performance.now() - obs.lastAt
        if (elapsed >= ms) resolve(obs.count)
        else setTimeout(check, Math.ceil(ms - elapsed) + 10)
      }
      check()
    })
  }, quietMs)
}

async function scrollAndRecord(page: Page, targetY: number, mode: 'body' | 'page'): Promise<number> {
  await page.evaluate(y => window._scroll_to(y), targetY)
  await expect
    .poll(
      () =>
        page.evaluate(m => {
          const w = window as unknown as { _history?: { scrollPosition?: number }[]; _history_index: number; _history_update_pending?: boolean }
          const st = w._history?.[w._history_index]
          const y = m === 'page' ? window.scrollY : document.body.scrollTop
          return !w._history_update_pending && typeof st?.scrollPosition === 'number' && Math.abs(st.scrollPosition - y) <= 2
        }, mode),
      { message: `scroll position near ${targetY} recorded in ${mode} mode`, timeout: 15_000 },
    )
    .toBe(true)
  await waitScrollQuiet(page)
  const actual = await page.evaluate(m => (m === 'page' ? window.scrollY : document.body.scrollTop), mode)
  expect(Math.abs(actual - targetY), `scroll reached ${targetY} in ${mode} (got ${actual})`).toBeLessThanOrEqual(2)
  return actual
}

async function waitSettledTraversal(page: Page, expectedQuery: string) {
  await expect(mindbox(page)).toHaveValue(expectedQuery, { timeout: 15_000 })
  await waitScrollQuiet(page)
}

const REAL_CONTROL_SELECTOR =
  '.header, .editor, .item-menu, .edit-menu, .state-marks, .button, .toggle, ' +
  'mark, [_clickable], .log-summary, .deps-summary, .dependents-summary, .deps-title, .dependents-title, ' +
  'code[data-tag-link], code[data-command-link], .lc-header, .lc-uncertain, a[href], button, input, textarea'

async function findReadingSpot(page: Page): Promise<{ x: number; y1: number; y2: number }> {
  const spot = await page.evaluate(sel => {
    const headerBottom = document.querySelector('.header')?.getBoundingClientRect().bottom ?? 0
    const minY = Math.max(headerBottom + 30, 140)
    const maxY = window.innerHeight - 100
    for (const y of [minY + 40, minY + 120, minY + 200, minY + 280, minY + 360]) {
      if (y + 60 > maxY) continue
      const x = 180
      const e1 = document.elementFromPoint(x, y)
      const e2 = document.elementFromPoint(x, y + 60)
      const ok = (el: Element | null) => !!el && !!document.querySelector('.items')?.contains(el) && !el.closest(sel)
      if (ok(e1) && ok(e2)) return { x, y1: y, y2: y + 60 }
    }
    return null
  }, REAL_CONTROL_SELECTOR)
  expect(spot, 'found two ordinary reading-content touch points in viewport').toBeTruthy()
  return spot!
}

async function runScrollAndReturnCheck(
  page: Page,
  cdp: CDPSession,
  spot: { x: number; y1: number; y2: number },
  startPos: number,
  mode: 'body' | 'page',
  expectedKey: string,
  label: string,
) {
  const scrollBefore = await waitScrollQuiet(page)
  await page.evaluate(() => {
    const w = window as unknown as { __swTiming?: { startTs: number | null; endTs: number | null; off: () => void } }
    const rec = { startTs: null as number | null, endTs: null as number | null, off: () => {} }
    const onStart = (e: Event) => {
      const te = e as TouchEvent
      if (te.isTrusted && te.touches.length === 2 && rec.startTs === null) rec.startTs = te.timeStamp
    }
    const onEnd = (e: Event) => {
      const te = e as TouchEvent
      if (te.isTrusted && te.touches.length === 0) rec.endTs = te.timeStamp
    }
    window.addEventListener('touchstart', onStart, { capture: true, passive: true })
    window.addEventListener('touchend', onEnd, { capture: true, passive: true })
    rec.off = () => {
      window.removeEventListener('touchstart', onStart, { capture: true })
      window.removeEventListener('touchend', onEnd, { capture: true })
    }
    w.__swTiming = rec
  })
  let midState = { count: -1, returned: -1, sinceScroll: -1, writePending: true }
  try {
    await cdpTwoFingerSwipe(
      cdp,
      spot,
      [{ dx: 30, dy: 0 }, { dx: 60, dy: 0 }, { dx: 95, dy: 0 }],
      {
        midHook: async i => {
          if (i !== 0) return
          midState = await page.evaluate(
            async ({ y, m, before, cooldownMs }) => {
              const setY = (v: number) => (m === 'page' ? window.scrollTo(0, v) : document.body.scrollTo(0, v))
              const getY = () => (m === 'page' ? window.scrollY : document.body.scrollTop)
              setY(y + 25)
              await new Promise<void>(r => requestAnimationFrame(() => r()))
              setY(y)
              const deadline = performance.now() + 400
              return new Promise<{ count: number; returned: number; sinceScroll: number; writePending: boolean }>(resolve => {
                const check = () => {
                  const w = window as unknown as { __swScrollObs?: { count: number; lastAt: number }; _history_update_pending?: boolean }
                  const obs = w.__swScrollObs ?? { count: -1, lastAt: 0 }
                  const returned = getY()
                  const sinceScroll = performance.now() - obs.lastAt
                  const writePending = !!w._history_update_pending
                  const ready = obs.count > before && Math.abs(returned - y) <= 1 && sinceScroll >= cooldownMs && !writePending
                  if (ready || performance.now() >= deadline) resolve({ count: obs.count, returned, sinceScroll, writePending })
                  else setTimeout(check, 8)
                }
                check()
              })
            },
            { y: startPos, m: mode, before: scrollBefore, cooldownMs: SWIPE.recentScrollMs + 10 },
          )
        },
      },
    )
  } finally {
    await page.evaluate(() => (window as unknown as { __swTiming?: { off: () => void } }).__swTiming?.off())
  }
  const gestureMs = await page.evaluate(() => {
    const rec = (window as unknown as { __swTiming?: { startTs: number | null; endTs: number | null } }).__swTiming
    return rec && rec.startTs !== null && rec.endTs !== null ? rec.endTs - rec.startTs : -1
  })
  expect(midState.count, `${label}: premise scroll delivered`).toBeGreaterThan(scrollBefore)
  expect(Math.abs(midState.returned - startPos), `${label}: premise offset restored before lift`).toBeLessThanOrEqual(1)
  expect(midState.sinceScroll, `${label}: premise recentScrollMs expired before lift`).toBeGreaterThanOrEqual(SWIPE.recentScrollMs + 10)
  expect(midState.writePending, `${label}: premise 250 ms write completed before lift (so write guard cannot mask scroll latch)`).toBe(false)
  expect(gestureMs, `${label}: premise gesture duration still within SWIPE.maxMs (${SWIPE.maxMs} ms)`).toBeGreaterThan(0)
  expect(gestureMs, `${label}: premise gesture duration still within SWIPE.maxMs (${SWIPE.maxMs} ms)`).toBeLessThanOrEqual(SWIPE.maxMs)
  await waitScrollQuiet(page)
  const key = await page.evaluate(() => (window as unknown as { navigation: { currentEntry: { key: string } } }).navigation.currentEntry.key)
  expect(key, label).toBe(expectedKey)
}

async function cdpTwoFingerSwipe(
  cdp: CDPSession,
  start: { x: number; y1: number; y2: number },
  steps: ReadonlyArray<{ dx: number; dy: number }>,
  opts: { thirdFingerAtStep?: number; midHook?: (stepIndex: number) => Promise<void> } = {},
) {
  await cdp.send('Input.dispatchTouchEvent', {
    type: 'touchStart',
    touchPoints: [
      { x: start.x, y: start.y1, id: 1 },
      { x: start.x, y: start.y2, id: 2 },
    ],
  })
  let last = { dx: 0, dy: 0 }
  for (let i = 0; i < steps.length; i++) {
    last = steps[i]
    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchMove',
      touchPoints: [
        { x: start.x + last.dx, y: start.y1 + last.dy, id: 1 },
        { x: start.x + last.dx, y: start.y2 + last.dy, id: 2 },
      ],
    })
    if (opts.thirdFingerAtStep === i) {
      await cdp.send('Input.dispatchTouchEvent', {
        type: 'touchStart',
        touchPoints: [
          { x: start.x + last.dx, y: start.y1 + last.dy, id: 1 },
          { x: start.x + last.dx, y: start.y2 + last.dy, id: 2 },
          { x: start.x + last.dx, y: start.y2 + last.dy + 50, id: 3 },
        ],
      })
      await cdp.send('Input.dispatchTouchEvent', {
        type: 'touchEnd',
        touchPoints: [{ x: start.x + last.dx, y: start.y2 + last.dy + 50, id: 3 }],
      })
    }
    if (opts.midHook) await opts.midHook(i)
  }
  // Staggered lift: lift finger 2, then lift finger 1
  await cdp.send('Input.dispatchTouchEvent', {
    type: 'touchEnd',
    touchPoints: [{ x: start.x + last.dx, y: start.y2 + last.dy, id: 2 }],
  })
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
}

async function performSwipe(page: Page, cdp: CDPSession | null, direction: -1 | 1) {
  if (cdp) {
    const spot = await findReadingSpot(page)
    // Physical right (+dx) = Back (-1); physical left (-dx) = Forward (+1)
    const sign = direction === -1 ? 1 : -1
    await cdpTwoFingerSwipe(cdp, spot, [
      { dx: 30 * sign, dy: 0 },
      { dx: 60 * sign, dy: 0 },
      { dx: 90 * sign, dy: 0 },
    ])
    return
  }
  // Playwright WebKit wkInput only exposes Input.dispatchTapEvent (no multi-touch/touchmove command),
  // so WebKit exercises the exact same guarded traversal action through the emulator-lane-only seam.
  await page.evaluate(dir => {
    const fn = (window as unknown as { __shellSwipeTraverse?: (d: number) => boolean }).__shellSwipeTraverse
    if (typeof fn !== 'function') throw new Error('expected emulator-lane __shellSwipeTraverse hook on marked shell')
    fn(dir)
  }, direction)
}

async function launchScroller(page: Page) {
  const chooser = page.locator(`#${SCROLLER_CHOOSER_ID}`)
  const refusal = page.locator('.background.visible .modal').filter({ hasText: '/_scroller:' })
  await expect(async () => {
    if ((await page.evaluate(() => document.activeElement?.id)) !== 'textarea-mindbox') await focusMindbox(page)
    await mindbox(page).fill('/_scroller')
    await page.keyboard.press('Shift+Enter')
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

test('shell swipe restores query and scroll', async ({ browser, browserName }) => {
  const adminSnapshot = await snapshotAccount(ADMIN.uid)
  let settling = false
  const pageErrors: string[] = []
  const isAbort = makeWebKitAbortFilter(browserName, () => settling)

  const ctx = await browser.newContext({
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
    userAgent: IPHONE_UA,
  })
  if (browserName === 'chromium') await ctx.grantPermissions(['local-network-access'])
  await ctx.addInitScript(installScrollObserver)
  await ctx.addInitScript(() => {
    Object.defineProperty(Navigator.prototype, 'platform', { get: () => 'iPhone' })
    Object.defineProperty(window, 'webkit', {
      value: { messageHandlers: { mindPageAuthV1: { postMessage: () => Promise.resolve({ error: 'cancelled' }) } } },
      configurable: true,
    })
  })
  await ctx.route('**/*', async route => {
    const req = route.request()
    const u = new URL(req.url())
    if (req.resourceType() === 'document' && u.pathname === '/' && u.search === '') {
      const res = await route.fetch()
      await route.fulfill({ response: res, body: (await res.text()).replace(/<html(?=[\s>])/, '<html data-mindpage-edges') })
      return
    }
    await route.fallback()
  })

  const page = await ctx.newPage()
  const diagLines: string[] = []
  const onDiagConsole = (msg: { type: () => string; text: () => string }) => {
    if (msg.type() === 'warning' && msg.text().startsWith('swipe1 ')) diagLines.push(msg.text())
  }
  page.on('pageerror', err => void (!isAbort(err) && pageErrors.push(err.message)))
  const cdp = browserName === 'chromium' ? await ctx.newCDPSession(page) : null
  if (cdp) page.on('console', onDiagConsole)

  try {
    const diagStartWall = cdp ? await page.evaluate(() => Date.now()) : SWIPE_DIAG_EXPIRY_MS
    const diagNotExpired = async () =>
      diagStartWall < SWIPE_DIAG_EXPIRY_MS && (await page.evaluate(() => Date.now())) < SWIPE_DIAG_EXPIRY_MS
    expect(await interceptMindItems(page), 'mind.items local checkout required').toBe(true)
    await page.goto('/')
    await page.evaluate(secret => {
      localStorage.setItem('mindpage_github_token', 'e2e-local')
      localStorage.setItem('mindpage_secret', secret)
      localStorage.setItem('mindpage_kdf', 'off')
    }, ADMIN_SECRET)
    settling = true
    await signInRecovering(page, ADMIN, '/')
    await waitForApp(page)
    settling = false
    await expect.poll(() => page.evaluate(() => window._server_confirmed), { timeout: 30_000 }).toBe(true)

    // Seed tall distinct lists for Entry A (full list) and Entry B (#sw_b)
    const filler = (tag: string, n: number) =>
      Array.from({ length: 8 }, (_, k) => `Paragraph ${k + 1} for ${tag} item ${n}: ordinary reading content for shell swipe.`).join('\n\n')
    const notes = [
      `#sw_b Target parent B.\n\n${filler('B-root', 0)}`,
      ...Array.from({ length: 8 }, (_, i) => `#sw_b/${i + 1} Target list B item ${i + 1}.\n\n${filler('B', i + 1)}`),
      ...Array.from({ length: 6 }, (_, i) => `#sw_a_${i + 1} Recent list A item ${i + 1}.\n\n${filler('A', i + 1)}`),
    ]
    await page.evaluate(async texts => {
      for (const t of texts) {
        window._create(t)
        await new Promise(r => setTimeout(r, 5))
      }
    }, notes)
    await waitAllSaved(page)

    // ---- Phase 0: Cross-document neighbor refusal (sameDocument === false) ---------------------
    // Chromium tests sameDocument: false at the EXACT allowed root URL ('/'), pinning sameDocument alone;
    // WebKit navigates from /server_id -> / so entries[cur - 1] is a real another-document entry.
    settling = true
    if (browserName === 'chromium') {
      await Promise.all([
        page.waitForNavigation({ waitUntil: 'load' }),
        page.evaluate(() => (window as unknown as { navigation: { navigate: (u: string, o: object) => void } }).navigation.navigate('/', { history: 'push' })),
      ])
    } else {
      await page.goto('/server_id')
      await page.goto('/')
    }
    await waitForApp(page)
    settling = false
    await expect.poll(() => page.evaluate(() => window._server_confirmed), { timeout: 30_000 }).toBe(true)
    await revealAllItems(page)
    await page.evaluate(() => (window as unknown as { _update_dom: () => Promise<void> })._update_dom())
    const crossScrollsBefore = await waitScrollQuiet(page)

    const crossDocPremise = await page.evaluate(() => {
      const nav = (window as unknown as { navigation: EventTarget & { currentEntry: { index: number; key: string }; entries: () => { key: string; url: string; sameDocument: boolean }[] } }).navigation
      const entries = nav.entries()
      const cur = nav.currentEntry
      const prev = entries[cur.index - 1]
      const w = window as unknown as { __docToken?: string; __crossNavEvents?: number; _editor_change_pending?: boolean; _popstate_scroll_pending?: boolean; _history_update_pending?: boolean }
      w.__docToken = 'alive-doc-1'
      w.__crossNavEvents = 0
      nav.addEventListener('navigate', () => { w.__crossNavEvents = (w.__crossNavEvents ?? 0) + 1 })
      return {
        curIndex: cur.index,
        curKey: cur.key,
        prevSameDoc: prev?.sameDocument ?? null,
        prevUrl: prev?.url ?? null,
        originRoot: location.origin + '/',
        mode: window._scroller_mode,
        marked: document.documentElement.hasAttribute('data-mindpage-edges'),
        guardsClear: !w._editor_change_pending && !w._popstate_scroll_pending && !w._history_update_pending && !document.querySelector('.background.visible') && document.visibilityState === 'visible',
      }
    })
    expect(crossDocPremise.marked, 'premise: marked shell active').toBe(true)
    expect(crossDocPremise.mode, 'premise: Body mode is default').toBe('body')
    expect(crossDocPremise.guardsClear, 'premise: page guards clear before cross-document swipe').toBe(true)
    expect(crossDocPremise.prevSameDoc, 'premise: adjacent back entry is another document').toBe(false)
    if (browserName === 'chromium') {
      expect(crossDocPremise.prevUrl, 'premise: other-document neighbor shares exact allowed root URL').toBe(crossDocPremise.originRoot)
    }

    await performSwipe(page, cdp, -1)
    // Fixed bounded wait: absence of a cross-document reload has no completion event; loopback
    // document commit took ~300-500 ms when the sameDocument guard was mutated, so 800 ms bounds
    // both document unload/commit and any navigate event.
    await page.waitForTimeout(800)
    expect(await scrollCount(page), 'no scroll event masked the cross-document refusal').toBe(crossScrollsBefore)
    const afterCrossDoc = await page.evaluate(() => ({
      token: (window as unknown as { __docToken?: string }).__docToken ?? null,
      key: (window as unknown as { navigation: { currentEntry: { key: string } } }).navigation.currentEntry.key,
      navEvents: (window as unknown as { __crossNavEvents?: number }).__crossNavEvents ?? -1,
    }))
    expect(afterCrossDoc, 'swipe back does nothing when neighbor is another document').toEqual({
      token: 'alive-doc-1',
      key: crossDocPremise.curKey,
      navEvents: 0,
    })

    // ---- Phase 1: Body layout (Page off keeps Body as physical scroll owner) -------------------
    const bodyMetrics = await page.evaluate(() => ({
      headerTop: (document.querySelector('.header') as HTMLElement).offsetTop,
      scrollHeight: document.body.scrollHeight,
      clientHeight: document.body.clientHeight,
      isBody: window._scroller?.() === document.body,
      winY: window.scrollY,
    }))
    expect(bodyMetrics.isBody, 'Body is scroll owner when Page is off').toBe(true)
    expect(bodyMetrics.winY, 'window.scrollY stays 0 in Body mode').toBe(0)

    const aBodyTarget = Math.min(bodyMetrics.scrollHeight - bodyMetrics.clientHeight - 100, bodyMetrics.headerTop + 500)
    expect(aBodyTarget, 'premise: Body Entry A scrollable below header').toBeGreaterThan(bodyMetrics.headerTop + 250)
    const aBodyPos = await scrollAndRecord(page, aBodyTarget, 'body')

    await asUser(page, q => void (window._item(q, true) as unknown as { select: () => boolean }).select(), '#sw_b')
    await expect(mindbox(page)).toHaveValue('#sw_b')
    await page.evaluate(() => (window as unknown as { _update_dom: () => Promise<void> })._update_dom())
    await revealAllItems(page)
    await expect
      .poll(
        () =>
          page.evaluate(() => ({
            hasB: Array.from(document.querySelectorAll('.column:not(.hidden) .super-container:not(.hidden) .item')).some(el => el.textContent?.includes('Target list B')),
            sh: document.body.scrollHeight - document.body.clientHeight,
          })),
        { timeout: 15_000 },
      )
      .toEqual(expect.objectContaining({ hasB: true }))

    const bBodyTarget = await page.evaluate(() => {
      const h = (document.querySelector('.header') as HTMLElement).offsetTop
      return Math.min(document.body.scrollHeight - document.body.clientHeight - 100, h + 1100)
    })
    expect(Math.abs(bBodyTarget - aBodyPos), 'premise: Entry B scroll distinct from Entry A').toBeGreaterThan(250)
    const bBodyPos = await scrollAndRecord(page, bBodyTarget, 'body')

    // 1a. Back & Forward legs restore query and physical Body scroll
    await performSwipe(page, cdp, -1)
    await waitSettledTraversal(page, '')
    const bodyAfterBack = await page.evaluate(() => ({
      bodyTop: document.body.scrollTop,
      winY: window.scrollY,
      query: (document.getElementById('textarea-mindbox') as HTMLTextAreaElement).value,
      hasA: Array.from(document.querySelectorAll('.column:not(.hidden) .super-container:not(.hidden) .item')).some(el => el.textContent?.includes('Recent list A')),
    }))
    expect(bodyAfterBack.query).toBe('')
    expect(bodyAfterBack.hasA).toBe(true)
    expect(Math.abs(bodyAfterBack.bodyTop - aBodyPos), `Body Back scroll ${bodyAfterBack.bodyTop} vs ${aBodyPos}`).toBeLessThanOrEqual(2)
    expect(bodyAfterBack.winY, 'window.scrollY stays 0 on Body Back').toBe(0)

    await performSwipe(page, cdp, 1)
    await waitSettledTraversal(page, '#sw_b')
    const bodyAfterFwd = await page.evaluate(() => ({
      bodyTop: document.body.scrollTop,
      winY: window.scrollY,
      query: (document.getElementById('textarea-mindbox') as HTMLTextAreaElement).value,
    }))
    expect(bodyAfterFwd.query).toBe('#sw_b')
    expect(Math.abs(bodyAfterFwd.bodyTop - bBodyPos), `Body Forward scroll ${bodyAfterFwd.bodyTop} vs ${bBodyPos}`).toBeLessThanOrEqual(2)
    expect(bodyAfterFwd.winY, 'window.scrollY stays 0 on Body Forward').toBe(0)

    // 1b. Settled focused query is fine (never requires blur to swipe)
    await page.evaluate(() => (document.getElementById('textarea-mindbox') as HTMLTextAreaElement).focus({ preventScroll: true }))
    await expect(mindbox(page)).toBeFocused()
    await performSwipe(page, cdp, -1)
    await waitSettledTraversal(page, '')
    await performSwipe(page, cdp, 1)
    await waitSettledTraversal(page, '#sw_b')

    // 1c. Untrusted synthetic touch events ignored in BOTH engines (WebKit forbids `new Touch`, so attach `touches` on Event)
    const untrustedScrollsBefore = await waitScrollQuiet(page)
    const bKey = await page.evaluate(() => (window as unknown as { navigation: { currentEntry: { key: string } } }).navigation.currentEntry.key)
    await page.evaluate(() => {
      const target = document.querySelector('.column:not(.hidden) .super-container:not(.hidden) .item') ?? document.body
      const mk = (type: string, pts: [number, number, number][]) => {
        const ev = new Event(type, { bubbles: true, cancelable: true })
        const list = pts.map(([id, x, y]) => ({ identifier: id, target, clientX: x, clientY: y }))
        Object.defineProperty(ev, 'touches', { value: list })
        Object.defineProperty(ev, 'changedTouches', { value: list })
        return ev
      }
      window.dispatchEvent(mk('touchstart', [[1, 100, 220], [2, 100, 280]]))
      window.dispatchEvent(mk('touchmove', [[1, 190, 220], [2, 190, 280]]))
      window.dispatchEvent(mk('touchend', []))
    })
    // Fixed bounded wait: same-document traverseTo commits in one task/frame (~5-20 ms), so 150 ms bounds an erroneous traversal.
    await page.waitForTimeout(150)
    expect(await scrollCount(page), 'untrusted touch check stayed scroll-quiet').toBe(untrustedScrollsBefore)
    expect(await page.evaluate(() => (window as unknown as { navigation: { currentEntry: { key: string } } }).navigation.currentEntry.key), 'untrusted touch ignored').toBe(bKey)

    // 1d. Real two-finger negative controls in Chromium (pinning scrolling wins, 3:1, reversal, third finger, horizontal scroll region)
    if (cdp) {
      const spot = await findReadingSpot(page)
      const curKey = () => page.evaluate(() => (window as unknown as { navigation: { currentEntry: { key: string } } }).navigation.currentEntry.key)

      // Scrolling wins (scroll Body down and right back to exact original offset mid-swipe;
      // requires scroll delivery, restored offset, expired cooldown, completed 250 ms write, and gesture <= 500 ms)
      await runScrollAndReturnCheck(page, cdp, spot, bBodyPos, 'body', bKey, 'scrolling wins: scroll-then-return rejects swipe')

      // 3:1 direction rule (2.5:1 diagonal: 75 px horizontal, 30 px vertical <= maxVert 40 so only 3:1 rejects)
      const ratioScrolls = await waitScrollQuiet(page)
      await cdpTwoFingerSwipe(cdp, spot, [
        { dx: 30, dy: 12 },
        { dx: 60, dy: 24 },
        { dx: 75, dy: 30 },
      ])
      // Fixed bounded wait: 150 ms bounds any erroneous same-document traverseTo.
      await page.waitForTimeout(150)
      expect({ key: await curKey(), scrolls: await scrollCount(page) }, '3:1 direction rule rejects 2.5:1 diagonal swipe').toEqual({
        key: bKey,
        scrolls: ratioScrolls,
      })

      // Reversal (advance +80, pull back -20 to +60, resume +95)
      const revScrolls = await waitScrollQuiet(page)
      await cdpTwoFingerSwipe(cdp, spot, [
        { dx: 40, dy: 0 },
        { dx: 80, dy: 0 },
        { dx: 60, dy: 0 },
        { dx: 95, dy: 0 },
      ])
      await page.waitForTimeout(150)
      expect({ key: await curKey(), scrolls: await scrollCount(page) }, 'reversal mid-swipe rejects swipe').toEqual({
        key: bKey,
        scrolls: revScrolls,
      })

      // Third finger touches down and lifts mid-swipe
      const thirdScrolls = await waitScrollQuiet(page)
      await cdpTwoFingerSwipe(
        cdp,
        spot,
        [{ dx: 40, dy: 0 }, { dx: 95, dy: 0 }],
        { thirdFingerAtStep: 0 },
      )
      await page.waitForTimeout(150)
      expect({ key: await curKey(), scrolls: await scrollCount(page) }, 'third finger mid-swipe rejects swipe').toEqual({
        key: bKey,
        scrolls: thirdScrolls,
      })

      // Horizontally scrollable region even at its left limit (scrollLeft === 0).
      // Mounted as a fixed overlay child of the visible .item at `spot` so it sits inside .items
      // without changing item height or triggering a layout/scroll pass.
      const hSpot = await page.evaluate(s => {
        const host =
          document.elementFromPoint(s.x, s.y1)?.closest<HTMLElement>('.item') ??
          document.querySelector<HTMLElement>('.column:not(.hidden) .super-container:not(.hidden) .item')!
        const box = document.createElement('div')
        box.id = 'e2e-hscroll-box'
        box.style.cssText = `position:fixed;left:60px;top:${Math.max(120, s.y1 - 20)}px;width:260px;height:120px;overflow-x:auto;z-index:2;background:#111;`
        const inner = document.createElement('div')
        inner.style.cssText = 'width:900px;height:120px;'
        inner.textContent = 'wide horizontal content'
        box.appendChild(inner)
        host.appendChild(box)
        const r = box.getBoundingClientRect()
        const x = Math.round(r.left + 80), y1 = Math.round(r.top + 25), y2 = Math.round(r.top + 85)
        const e1 = document.elementFromPoint(x, y1), e2 = document.elementFromPoint(x, y2)
        return { x, y1, y2, sl: box.scrollLeft, sw: box.scrollWidth, cw: box.clientWidth, inside: box.contains(e1) && box.contains(e2) }
      }, spot)
      const hScrollsBefore = await waitScrollQuiet(page)
      expect(hSpot.sl).toBe(0)
      expect(hSpot.sw).toBeGreaterThan(hSpot.cw + 100)
      expect(hSpot.inside, 'premise: both touch starts hit inside horizontally scrollable box').toBe(true)
      await cdpTwoFingerSwipe(cdp, hSpot, [{ dx: 45, dy: 0 }, { dx: 95, dy: 0 }])
      await page.waitForTimeout(150)
      expect({ key: await curKey(), scrolls: await scrollCount(page) }, 'horizontally scrollable region at scrollLeft=0 rejects swipe').toEqual({
        key: bKey,
        scrolls: hScrollsBefore,
      })
      await page.evaluate(() => document.getElementById('e2e-hscroll-box')?.remove())

      // Real rendered tag control (<mark>): one contact on a real rendered <mark> tag, the other on nearby ordinary text,
      // paired with a successful swipe on nearby ordinary text in the same region (review 47).
      const tagSpot = await page.evaluate(sel => {
        const itemsRoot = document.querySelector('.items')
        const headerBottom = document.querySelector('.header')?.getBoundingClientRect().bottom ?? 0
        const minY = Math.max(headerBottom + 16, 100)
        const maxY = window.innerHeight - 120
        const isOrdinary = (el: Element | null) => !!el && !!itemsRoot?.contains(el) && !el.closest(sel)
        for (const m of Array.from(document.querySelectorAll<HTMLElement>('.column:not(.hidden) .super-container:not(.hidden) .item mark'))) {
          const r = m.getBoundingClientRect()
          if (r.width < 10 || r.height < 8 || r.top < minY || r.bottom > maxY - 120) continue
          const x = Math.round(r.left + r.width / 2), y1 = Math.round(r.top + r.height / 2)
          const hit1 = document.elementFromPoint(x, y1)
          if (!hit1?.closest('mark')) continue
          for (const dy of [55, 70, 90]) {
            const y2 = y1 + dy, y3 = y2 + 60
            if (y3 > window.innerHeight - 40) continue
            const hit2 = document.elementFromPoint(x, y2)
            const hit3 = document.elementFromPoint(x, y3)
            if (isOrdinary(hit2) && isOrdinary(hit3)) {
              return {
                x, y1, y2, y3,
                markTag: hit1.closest('mark')!.tagName,
                markClass: hit1.closest('mark')!.className,
              }
            }
          }
        }
        return null
      }, REAL_CONTROL_SELECTOR)
      expect(tagSpot, 'premise: found real rendered <mark> tag and nearby ordinary text in viewport').toBeTruthy()
      expect(tagSpot!.markTag).toBe('MARK')
      const tagScrollsBefore = await waitScrollQuiet(page)
      await cdpTwoFingerSwipe(cdp, { x: tagSpot!.x, y1: tagSpot!.y1, y2: tagSpot!.y2 }, [
        { dx: 30, dy: 0 },
        { dx: 60, dy: 0 },
        { dx: 95, dy: 0 },
      ])
      await page.waitForTimeout(150)
      expect({ key: await curKey(), scrolls: await scrollCount(page) }, 'real tag control rejects swipe when one contact starts on <mark>').toEqual({
        key: bKey,
        scrolls: tagScrollsBefore,
      })

      // Paired positive: swipe on nearby ordinary text (same x, y2 & y3 right below the <mark>) succeeds
      await cdpTwoFingerSwipe(cdp, { x: tagSpot!.x, y1: tagSpot!.y2, y2: tagSpot!.y3 }, [
        { dx: 30, dy: 0 },
        { dx: 60, dy: 0 },
        { dx: 95, dy: 0 },
      ])
      await waitSettledTraversal(page, '')
      await performSwipe(page, cdp, 1)
      await waitSettledTraversal(page, '#sw_b')
    }

    // 1e. Draft refusal: start at headerTop so focus + insertText scroll nothing, isolating the draft guard
    // from SWIPE.recentScrollMs; assert zero scroll events between insertion and swipe.
    await scrollAndRecord(page, bodyMetrics.headerTop, 'body')
    const draftScrollsBefore = await waitScrollQuiet(page)
    const draftYBefore = await page.evaluate(() => document.body.scrollTop)
    const keyBeforeDraft = await page.evaluate(() => (window as unknown as { navigation: { currentEntry: { key: string } } }).navigation.currentEntry.key)
    await page.evaluate(() => {
      const ta = document.getElementById('textarea-mindbox') as HTMLTextAreaElement
      ta.focus({ preventScroll: true })
      ta.setSelectionRange(ta.value.length, ta.value.length)
    })
    await page.keyboard.insertText(' draft')
    const draftPremise = await page.evaluate(() => ({
      val: (document.getElementById('textarea-mindbox') as HTMLTextAreaElement).value,
      pending: !!(window as unknown as { _editor_change_pending?: boolean })._editor_change_pending,
      focused: document.activeElement?.id === 'textarea-mindbox',
      bodyTop: document.body.scrollTop,
      scrolls: (window as unknown as { __swScrollObs?: { count: number } }).__swScrollObs?.count ?? -1,
    }))
    expect(draftPremise, 'premise: live draft pending in focused MindBox with zero scroll from insertion').toEqual({
      val: '#sw_b draft',
      pending: true,
      focused: true,
      bodyTop: draftYBefore,
      scrolls: draftScrollsBefore,
    })
    await performSwipe(page, cdp, -1)
    // Fixed bounded wait: 150 ms bounds any erroneous same-document traverseTo while staying inside the 500 ms MindBox debounce.
    await page.waitForTimeout(150)
    const afterDraft = await page.evaluate(() => ({
      key: (window as unknown as { navigation: { currentEntry: { key: string } } }).navigation.currentEntry.key,
      val: (document.getElementById('textarea-mindbox') as HTMLTextAreaElement).value,
      focused: document.activeElement?.id === 'textarea-mindbox',
      bodyTop: document.body.scrollTop,
      scrolls: (window as unknown as { __swScrollObs?: { count: number } }).__swScrollObs?.count ?? -1,
    }))
    expect(afterDraft, 'draft refusal: stays on entry, keeps draft and focus untouched, with zero scroll').toEqual({
      key: keyBeforeDraft,
      val: '#sw_b draft',
      focused: true,
      bodyTop: draftYBefore,
      scrolls: draftScrollsBefore,
    })
    // Restore settled #sw_b without leaving a draft
    await page.keyboard.press('Backspace')
    for (let i = 0; i < 5; i++) await page.keyboard.press('Backspace')
    await expect(mindbox(page)).toHaveValue('#sw_b')
    await expect.poll(() => page.evaluate(() => !(window as unknown as { _editor_change_pending?: boolean })._editor_change_pending), { timeout: 10_000 }).toBe(true)
    await page.evaluate(() => (document.getElementById('textarea-mindbox') as HTMLTextAreaElement).blur())
    await scrollAndRecord(page, bBodyPos, 'body')

    // 1e2. Outgoing scroll-position race with controlled time (review 47): hold the route's real 250 ms
    // historyUpdateTimer callback while recentScrollMs (150 ms) expires so ONLY !historyUpdatePending
    // refuses the swipe, then release the write and verify Entry B saves and restores the new offset.
    const bMovedTarget = Math.max(bodyMetrics.headerTop + 120, bBodyPos - 260)
    expect(Math.abs(bMovedTarget - bBodyPos), 'premise: race scroll offset distinct from bBodyPos').toBeGreaterThan(150)
    expect(Math.abs(bMovedTarget - aBodyPos), 'premise: race scroll offset distinct from aBodyPos').toBeGreaterThan(100)
    await waitScrollQuiet(page)
    await page.evaluate(() => {
      const w = window as unknown as {
        __swRace?: { held: (() => void) | null; dummyId: number; restore: () => void }
        _history_update_pending?: boolean
      }
      const origSet = window.setTimeout.bind(window)
      const origClear = window.clearTimeout.bind(window)
      const rec = { held: null as (() => void) | null, dummyId: 987654321, restore: () => {} }
      let restored = false
      rec.restore = () => {
        if (restored) return
        restored = true
        window.setTimeout = origSet
        window.clearTimeout = origClear
      }
      window.setTimeout = ((fn: TimerHandler, delay?: number, ...args: unknown[]) => {
        if (typeof fn === 'function' && delay === 250 && w._history_update_pending && !rec.held) {
          rec.held = () => fn(...args)
          window.setTimeout = origSet
          return rec.dummyId as unknown as ReturnType<typeof setTimeout>
        }
        return origSet(fn, delay, ...args)
      }) as typeof window.setTimeout
      window.clearTimeout = ((id?: ReturnType<typeof setTimeout>) => {
        if (Number(id) === rec.dummyId) {
          rec.held = null
          return
        }
        return origClear(id)
      }) as typeof window.clearTimeout
      w.__swRace = rec
    })
    try {
      await page.evaluate(y => document.body.scrollTo(0, y), bMovedTarget)
      await expect
        .poll(
          () =>
            page.evaluate(() => {
              const w = window as unknown as { __swRace?: { held: (() => void) | null }; _history_update_pending?: boolean }
              return !!w.__swRace?.held && !!w._history_update_pending
            }),
          { message: 'captured real 250 ms historyUpdateTimer callback while historyUpdatePending is true', timeout: 10_000 },
        )
        .toBe(true)
      // Wait only for observed scroll silence > SWIPE.recentScrollMs (150 ms) WITHOUT waiting for the held 250 ms write.
      const racePremise = await page.evaluate(
        ms =>
          new Promise<{ scrolls: number; sinceScroll: number; pending: boolean; bodyTop: number; savedPos: number | null; key: string }>(resolve => {
            const check = () => {
              const w = window as unknown as {
                __swScrollObs?: { count: number; lastAt: number }
                _history_update_pending?: boolean
                _history?: { scrollPosition?: number }[]
                _history_index: number
                navigation: { currentEntry: { key: string } }
              }
              const obs = w.__swScrollObs!
              const elapsed = performance.now() - obs.lastAt
              if (elapsed >= ms) {
                resolve({
                  scrolls: obs.count,
                  sinceScroll: elapsed,
                  pending: !!w._history_update_pending,
                  bodyTop: document.body.scrollTop,
                  savedPos: w._history?.[w._history_index]?.scrollPosition ?? null,
                  key: w.navigation.currentEntry.key,
                })
              } else setTimeout(check, Math.ceil(ms - elapsed) + 10)
            }
            check()
          }),
        SWIPE.recentScrollMs + 50,
      )
      expect(racePremise.pending, 'premise: historyUpdatePending still true after recentScrollMs expired').toBe(true)
      expect(racePremise.sinceScroll, 'premise: recentScrollMs expired before swipe').toBeGreaterThanOrEqual(SWIPE.recentScrollMs + 50)
      expect(Math.abs(racePremise.bodyTop - bMovedTarget), 'premise: Body scrolled to new outgoing offset').toBeLessThanOrEqual(2)
      expect(Math.abs((racePremise.savedPos ?? -1) - bBodyPos), 'premise: old scroll offset still saved while write is pending').toBeLessThanOrEqual(2)

      await performSwipe(page, cdp, -1)
      // Fixed bounded wait: 150 ms bounds any erroneous same-document traverseTo.
      await page.waitForTimeout(150)
      const afterRace = await page.evaluate(() => ({
        key: (window as unknown as { navigation: { currentEntry: { key: string } } }).navigation.currentEntry.key,
        scrolls: (window as unknown as { __swScrollObs?: { count: number } }).__swScrollObs?.count ?? -1,
        pending: !!(window as unknown as { _history_update_pending?: boolean })._history_update_pending,
      }))
      expect(afterRace, 'historyUpdatePending protects outgoing scroll position from swipe').toEqual({
        key: racePremise.key,
        scrolls: racePremise.scrolls,
        pending: true,
      })

      // Release controlled time: let the 250 ms write commit Entry B's new offset
      const savedAfterFlush = await page.evaluate(() => {
        const w = window as unknown as {
          __swRace?: { held: (() => void) | null; restore: () => void }
          _history_update_pending?: boolean
          _history?: { scrollPosition?: number }[]
          _history_index: number
        }
        w.__swRace?.restore()
        w.__swRace?.held?.()
        return { pending: !!w._history_update_pending, savedPos: w._history?.[w._history_index]?.scrollPosition ?? null }
      })
      expect(savedAfterFlush.pending, 'historyUpdatePending cleared once write committed').toBe(false)
      expect(Math.abs((savedAfterFlush.savedPos ?? -1) - bMovedTarget), 'Entry B saved outgoing scroll offset').toBeLessThanOrEqual(2)
    } finally {
      await page.evaluate(() => (window as unknown as { __swRace?: { restore: () => void } }).__swRace?.restore())
    }
    await waitScrollQuiet(page)
    await performSwipe(page, cdp, -1)
    await waitSettledTraversal(page, '')
    await performSwipe(page, cdp, 1)
    await waitSettledTraversal(page, '#sw_b')
    const restoredAfterRace = await page.evaluate(() => document.body.scrollTop)
    expect(Math.abs(restoredAfterRace - bMovedTarget), 'Forward restores Entry B saved outgoing scroll offset').toBeLessThanOrEqual(2)
    await scrollAndRecord(page, bBodyPos, 'body')

    // 1f. Intervening unnamed fragment crossing (must not strand on positionUnknown)
    await performSwipe(page, cdp, -1)
    await waitSettledTraversal(page, '')
    await page.evaluate(() => { location.hash = '#sw_gap' })
    await expect.poll(() => page.evaluate(() => location.hash === '#sw_gap' && history.state?.fragment === true), { timeout: 10_000 }).toBe(true)
    await asUser(page, q => void (window._item(q, true) as unknown as { select: () => boolean }).select(), '#sw_b')
    await expect(mindbox(page)).toHaveValue('#sw_b')
    await page.evaluate(() => (window as unknown as { _update_dom: () => Promise<void> })._update_dom())
    await revealAllItems(page)
    await scrollAndRecord(page, bBodyPos, 'body')

    // Back 1 -> lands on intervening fragment (#sw_gap, positionUnknown = true); Back 2 -> crosses onto Entry A
    await performSwipe(page, cdp, -1)
    await expect.poll(() => page.evaluate(() => location.hash === '#sw_gap' && history.state?.fragment === true), { timeout: 10_000 }).toBe(true)
    await waitScrollQuiet(page)
    await performSwipe(page, cdp, -1)
    await waitSettledTraversal(page, '')
    const afterFragBack = await page.evaluate(() => ({ hash: location.hash, bodyTop: document.body.scrollTop }))
    expect(afterFragBack.hash).toBe('')
    expect(Math.abs(afterFragBack.bodyTop - aBodyPos), 'Back across fragment restores Entry A scroll').toBeLessThanOrEqual(2)

    // Forward 1 -> lands on fragment (#sw_gap); Forward 2 -> crosses onto Entry B
    await performSwipe(page, cdp, 1)
    await expect.poll(() => page.evaluate(() => location.hash === '#sw_gap' && history.state?.fragment === true), { timeout: 10_000 }).toBe(true)
    await waitScrollQuiet(page)
    await performSwipe(page, cdp, 1)
    await waitSettledTraversal(page, '#sw_b')
    const afterFragFwd = await page.evaluate(() => document.body.scrollTop)
    expect(Math.abs(afterFragFwd - bBodyPos), 'Forward across fragment restores Entry B scroll').toBeLessThanOrEqual(2)

    // 1g. Stale owner's return (foreign same-document entry triggers route's stopReturn + .stop-note)
    // Build clean adjacent [Entry A, Entry B], step back to A, overwrite A's state with a stale owner
    // (as editor3.spec.ts's olderEntryBehind does), step forward to B, then swipe Back onto stale A.
    await performSwipe(page, cdp, -1)
    await expect.poll(() => page.evaluate(() => history.state?.fragment === true), { timeout: 10_000 }).toBe(true)
    await waitScrollQuiet(page)
    await performSwipe(page, cdp, -1)
    await waitSettledTraversal(page, '')
    await asUser(page, q => void (window._item(q, true) as unknown as { select: () => boolean }).select(), '#sw_b')
    await expect(mindbox(page)).toHaveValue('#sw_b')
    await page.evaluate(() => (window as unknown as { _update_dom: () => Promise<void> })._update_dom())
    await revealAllItems(page)
    const bStalePos = await scrollAndRecord(page, bBodyPos, 'body')
    await performSwipe(page, cdp, -1)
    await waitSettledTraversal(page, '')
    await page.evaluate(() => history.replaceState({ owner: 'stale-other-account', run: 0, index: 0, editorText: '#foreign' }, ''))
    await performSwipe(page, cdp, 1)
    await waitSettledTraversal(page, '#sw_b')
    const keyBeforeStale = await page.evaluate(() => (window as unknown as { navigation: { currentEntry: { key: string } } }).navigation.currentEntry.key)

    await performSwipe(page, cdp, -1)
    const stopNote = page.locator('.stop-note.visible')
    await expect(stopNote, 'stale owner entry triggers route stop-note return').toBeVisible({ timeout: 10_000 })
    await expect(stopNote).toHaveText('nothing to go back to')
    const afterStale = await page.evaluate(() => ({
      key: (window as unknown as { navigation: { currentEntry: { key: string } } }).navigation.currentEntry.key,
      query: (document.getElementById('textarea-mindbox') as HTMLTextAreaElement).value,
      bodyTop: document.body.scrollTop,
    }))
    expect(afterStale.key, 'returned to held entry key').toBe(keyBeforeStale)
    expect(afterStale.query, 'held query preserved after stale owner return').toBe('#sw_b')
    expect(Math.abs(afterStale.bodyTop - bStalePos), 'held Body scroll preserved after stale owner return').toBeLessThanOrEqual(2)
    await page.keyboard.press('Shift')

    // ---- Phase 2: Page layout (via real /_scroller + tap Page) ---------------------------------
    await asUser(page, () => void window._mindbox_reset!())
    await waitAllSaved(page)
    settling = true
    const chooser = await launchScroller(page)
    await chooser.locator('[data-scroller-choice="page"]').tap()
    await waitForApp(page)
    settling = false
    await expect(chooser).toHaveCount(0)
    await expect.poll(() => page.evaluate(() => window._server_confirmed), { timeout: 30_000 }).toBe(true)
    await revealAllItems(page)

    const pageMetrics = await page.evaluate(() => ({
      mode: window._scroller_mode,
      attr: document.documentElement.dataset.scroller ?? null,
      marked: document.documentElement.hasAttribute('data-mindpage-edges'),
      headerTop: (document.querySelector('.header') as HTMLElement).offsetTop,
      maxScroll: (document.scrollingElement?.scrollHeight ?? 0) - window.innerHeight,
      bodyTop: document.body.scrollTop,
    }))
    expect(pageMetrics.mode).toBe('page')
    expect(pageMetrics.attr).toBe('page')
    expect(pageMetrics.marked).toBe(true)
    expect(pageMetrics.bodyTop, 'body.scrollTop stays 0 in Page mode').toBe(0)

    const aPagePos = await scrollAndRecord(page, Math.min(pageMetrics.maxScroll - 100, pageMetrics.headerTop + 450), 'page')
    await asUser(page, q => void (window._item(q, true) as unknown as { select: () => boolean }).select(), '#sw_b')
    await expect(mindbox(page)).toHaveValue('#sw_b')
    await page.evaluate(() => (window as unknown as { _update_dom: () => Promise<void> })._update_dom())
    await revealAllItems(page)
    const bPageTarget = await page.evaluate(() => {
      const h = (document.querySelector('.header') as HTMLElement).offsetTop
      return Math.min((document.scrollingElement?.scrollHeight ?? 0) - window.innerHeight - 100, h + 1050)
    })
    const bPagePos = await scrollAndRecord(page, bPageTarget, 'page')

    // 2a. Page Back & Forward legs restore query and physical Page scroll
    await performSwipe(page, cdp, -1)
    await waitSettledTraversal(page, '')
    const pageAfterBack = await page.evaluate(() => ({
      winY: window.scrollY,
      rootTop: document.scrollingElement?.scrollTop ?? -1,
      bodyTop: document.body.scrollTop,
    }))
    expect(Math.abs(pageAfterBack.winY - aPagePos), `Page Back window.scrollY ${pageAfterBack.winY} vs ${aPagePos}`).toBeLessThanOrEqual(2)
    expect(Math.abs(pageAfterBack.rootTop - aPagePos), 'Page Back scrollingElement.scrollTop matches').toBeLessThanOrEqual(2)
    expect(pageAfterBack.bodyTop, 'Page Back keeps body.scrollTop at 0').toBe(0)

    if (cdp && (await diagNotExpired())) await page.waitForTimeout(1050)
    await performSwipe(page, cdp, 1)
    await waitSettledTraversal(page, '#sw_b')
    const pageAfterFwd = await page.evaluate(() => ({
      winY: window.scrollY,
      rootTop: document.scrollingElement?.scrollTop ?? -1,
      bodyTop: document.body.scrollTop,
    }))
    expect(Math.abs(pageAfterFwd.winY - bPagePos), `Page Forward window.scrollY ${pageAfterFwd.winY} vs ${bPagePos}`).toBeLessThanOrEqual(2)
    expect(Math.abs(pageAfterFwd.rootTop - bPagePos), 'Page Forward scrollingElement.scrollTop matches').toBeLessThanOrEqual(2)
    expect(pageAfterFwd.bodyTop, 'Page Forward keeps body.scrollTop at 0').toBe(0)

    // 2b. Scrolling wins in Page mode too, plus route diagnostic lines through warnDiagnostic (Chromium)
    if (cdp) {
      const pageKey = await page.evaluate(() => (window as unknown as { navigation: { currentEntry: { key: string } } }).navigation.currentEntry.key)
      const spot = await findReadingSpot(page)
      if (await diagNotExpired()) await page.waitForTimeout(1050)
      await runScrollAndReturnCheck(page, cdp, spot, bPagePos, 'page', pageKey, 'Page mode scrolling wins')
      if (await diagNotExpired()) {
        await page.waitForTimeout(1050)
        await cdpTwoFingerSwipe(cdp, spot, [{ dx: 20, dy: 0 }]) // 4th pair (short refusal) closes trial at cap
      }
      const diagEndWall = await page.evaluate(() => Date.now())
      const pageDiag = () => {
        const armIdx = diagLines.findIndex(l => l.startsWith('swipe1 arm lay=page '))
        return armIdx >= 0 ? diagLines.slice(armIdx) : []
      }
      if (diagStartWall < SWIPE_DIAG_EXPIRY_MS && diagEndWall < SWIPE_DIAG_EXPIRY_MS) {
        await expect.poll(() => pageDiag().length, { message: 'armed + 4 pairs + closing line emitted', timeout: 5_000 }).toBe(6)
        const bodyDiag = diagLines.slice(0, diagLines.findIndex(l => l.startsWith('swipe1 arm lay=page ')))
        expect(bodyDiag.some(l => /^swipe1 arm lay=body nav=1 b=[01] f=[01]$/.test(l)), 'Body document emitted armed line').toBe(true)
        expect(bodyDiag.some(l => /^swipe1 close why=(cap|time|hide|end) /.test(l)), 'Body document emitted closing line').toBe(true)
        const lines = pageDiag()
        expect(lines[0]).toMatch(/^swipe1 arm lay=page nav=1 b=[01] f=[01]$/)
        expect(lines[1], 'stepped Back pair recorded').toMatch(/^swipe1 pair ph=trav why=trav_fin dir=b /)
        expect(lines[2], 'stepped Forward pair recorded').toMatch(/^swipe1 pair ph=trav why=trav_fin dir=f /)
        expect(lines[3], 'refused scroll pair recorded').toMatch(/^swipe1 pair ph=trk why=scroll .* sc=1 /)
        expect(lines[4], 'refused short pair recorded').toMatch(/^swipe1 pair ph=trk why=short dir=b /)
        expect(lines[5], 'closing line follows 4th pair').toMatch(/^swipe1 close why=cap ts=\d+ te=\d+ p=4 rec=4 sup=0$/)
        for (const l of lines) expect(l.length, `line under 200 chars: ${l}`).toBeLessThan(200)
        expect(await page.evaluate(() => document.querySelector('.console')?.textContent ?? ''), 'diagnostic lines bypass app console UI').not.toContain('swipe1 ')
        await cdpTwoFingerSwipe(cdp, spot, [{ dx: 20, dy: 0 }])
        await page.waitForTimeout(150)
        expect(pageDiag().length, 'no further lines emitted after close').toBe(6)
      } else if (diagStartWall >= SWIPE_DIAG_EXPIRY_MS) {
        expect(diagLines, 'trial started at or after expiry emits zero swipe1 lines').toEqual([])
      } else {
        for (const l of diagLines) {
          expect(l).toMatch(/^swipe1 (arm |pair |close )/)
          expect(l.length, `line under 200 chars: ${l}`).toBeLessThan(200)
        }
        expect(await page.evaluate(() => document.querySelector('.console')?.textContent ?? ''), 'diagnostic lines bypass app console UI').not.toContain('swipe1 ')
      }
      page.off('console', onDiagConsole)
    }

    // ---- Phase 3: Unmarked browser (nothing attached, nothing happens) -------------------------
    const unmarkedCtx = await browser.newContext({
      viewport: { width: 390, height: 844 },
      isMobile: true,
      hasTouch: true,
      userAgent: IPHONE_UA,
    })
    await unmarkedCtx.addInitScript(installScrollObserver)
    await unmarkedCtx.addInitScript(() => Object.defineProperty(Navigator.prototype, 'platform', { get: () => 'iPhone' }))
    const unmarked = await unmarkedCtx.newPage()
    const unmarkedDiag: string[] = []
    unmarked.on('console', msg => { if (msg.type() === 'warning' && msg.text().startsWith('swipe1 ')) unmarkedDiag.push(msg.text()) })
    unmarked.on('pageerror', err => void pageErrors.push(err.message))
    const unmarkedCdp = browserName === 'chromium' ? await unmarkedCtx.newCDPSession(unmarked) : null
    try {
      await loadAnonymous(unmarked)
      const unmarkedFlags = await unmarked.evaluate(() => ({
        marked: document.documentElement.hasAttribute('data-mindpage-edges'),
        hook: typeof (window as unknown as { __shellSwipeTraverse?: unknown }).__shellSwipeTraverse,
      }))
      expect(unmarkedFlags, 'unmarked browser has neither shell mark nor swipe hook').toEqual({
        marked: false,
        hook: 'undefined',
      })
      await asUser(unmarked, q => void (window._item(q, true) as unknown as { select: () => boolean }).select(), '#MindPage')
      await expect(mindbox(unmarked)).toHaveValue('#MindPage')
      await unmarked.evaluate(() => (window as unknown as { _update_dom: () => Promise<void> })._update_dom())
      const unmarkedScrollsBefore = await waitScrollQuiet(unmarked)
      const beforeUnmarked = await unmarked.evaluate(() => ({
        key: (window as unknown as { navigation: { currentEntry: { key: string } } }).navigation.currentEntry.key,
        idx: (window as unknown as { _history_index: number })._history_index,
        query: (document.getElementById('textarea-mindbox') as HTMLTextAreaElement).value,
      }))
      if (unmarkedCdp) {
        const spot = await findReadingSpot(unmarked)
        await cdpTwoFingerSwipe(unmarkedCdp, spot, [{ dx: 30, dy: 0 }, { dx: 60, dy: 0 }, { dx: 95, dy: 0 }])
        // Fixed bounded wait: 150 ms bounds any erroneous same-document traverseTo on an unmarked browser.
        await unmarked.waitForTimeout(150)
        expect(await scrollCount(unmarked), 'unmarked swipe produced no scroll event').toBe(unmarkedScrollsBefore)
      }
      const afterUnmarked = await unmarked.evaluate(() => ({
        key: (window as unknown as { navigation: { currentEntry: { key: string } } }).navigation.currentEntry.key,
        idx: (window as unknown as { _history_index: number })._history_index,
        query: (document.getElementById('textarea-mindbox') as HTMLTextAreaElement).value,
      }))
      expect(afterUnmarked, 'unmarked browser does nothing on two-finger swipe').toEqual(beforeUnmarked)
      expect(unmarkedDiag, 'unmarked browser emits zero swipe1 diagnostic lines').toEqual([])
    } finally {
      if (unmarkedCdp) await unmarkedCdp.detach().catch(() => {})
      await unmarkedCtx.close()
    }

    expect(pageErrors, 'no unexpected pageerrors').toEqual([])
  } finally {
    if (cdp) await cdp.detach().catch(() => {})
    await ctx.close()
    await cleanupAccount(adminSnapshot)
  }
})
