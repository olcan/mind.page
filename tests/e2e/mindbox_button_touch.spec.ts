import { expect, test, type Browser, type CDPSession, type Page } from '@playwright/test'
import { mindbox } from './editor_helpers.js'
import { firestore, secretFor, signInRecovering, type TestUser } from './helpers.js'

const TOUCH_USER: TestUser = {
  uid: 'mindbox_touch_e2e',
  displayName: 'MindBox Touch',
  email: 'mindbox_touch@e2e.test',
}
const TOUCH_SECRET = secretFor(TOUCH_USER, 'mindbox-button-touch-secret')
const IPHONE_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18_0 Mobile/15E148 Safari/604.1'

async function cleanupUserDocs(uid: string): Promise<void> {
  const db = firestore()
  const [itemsSnap, instSnap] = await Promise.all([
    db.collection('items').where('user', '==', uid).get(),
    db.collection('instances').where('user', '==', uid).get(),
  ])
  const refs = [...itemsSnap.docs.map(d => d.ref), ...instSnap.docs.map(d => d.ref)]
  for (let i = 0; i < refs.length; i += 400) {
    const batch = db.batch()
    for (const ref of refs.slice(i, i + 400)) batch.delete(ref)
    await batch.commit()
  }
  await db.collection('users').doc(uid).delete().catch(() => {})
}

async function openTouchPage(browser: Browser, markShell: boolean) {
  const pageErrors: string[] = []
  const ctx = await browser.newContext({
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
    userAgent: IPHONE_UA,
  })
  await ctx.grantPermissions(['local-network-access'])
  await ctx.addInitScript(
    ({ mark, sec }) => {
      if (window === window.top && location.protocol.startsWith('http')) {
        localStorage.setItem('mindpage_secret', sec)
        localStorage.setItem('mindpage_kdf', 'off')
      }
      Object.defineProperty(Navigator.prototype, 'platform', { get: () => 'iPhone' })
      const handlers: Record<string, unknown> = {
        mindPageHapticV1: {
          postMessage: (word: unknown) => {
            ;((window as unknown as { __haptics?: unknown[] }).__haptics ??= []).push(word)
          },
        },
      }
      if (mark) {
        handlers.mindPageAuthV1 = { postMessage: () => Promise.resolve({ error: 'cancelled' }) }
      }
      Object.defineProperty(window, 'webkit', { value: { messageHandlers: handlers }, configurable: true })
    },
    { mark: markShell, sec: TOUCH_SECRET },
  )
  if (markShell) {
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
  }
  const page = await ctx.newPage()
  page.on('pageerror', err => pageErrors.push(err.message))
  const cdp = await ctx.newCDPSession(page)
  await signInRecovering(page, TOUCH_USER, '/')
  await expect(page.locator('#sapper > .loading')).not.toHaveClass(/visible/, { timeout: 15_000 })
  await expect(page.locator('.sync-sign')).toHaveCount(0, { timeout: 10_000 })
  await page.evaluate(() => {
    const w = window as unknown as {
      __blockButtonMouse?: boolean
      __btnMouseCounts?: { mousedown: number; mouseup: number; click: number }
      __headerClicks?: number
    }
    w.__blockButtonMouse = false
    w.__btnMouseCounts = { mousedown: 0, mouseup: 0, click: 0 }
    w.__headerClicks = 0
    for (const type of ['mousedown', 'mouseup', 'click'] as const) {
      window.addEventListener(
        type,
        e => {
          const btn = (e.target as Element | null)?.closest?.('.header .editor .buttons .button')
          if (!btn) return
          if (w.__blockButtonMouse) {
            e.preventDefault()
            e.stopImmediatePropagation()
            return
          }
          w.__btnMouseCounts![type] += 1
        },
        { capture: true },
      )
    }
    document.querySelector('.header')?.addEventListener('click', () => {
      w.__headerClicks = (w.__headerClicks ?? 0) + 1
    })
  })
  return { ctx, page, cdp, pageErrors }
}

async function resetCounters(page: Page, blockButtonMouse: boolean) {
  await page.evaluate(block => {
    const w = window as unknown as {
      __blockButtonMouse?: boolean
      __haptics?: unknown[]
      __btnMouseCounts?: { mousedown: number; mouseup: number; click: number }
      __headerClicks?: number
      _mindbox_event?: unknown
    }
    w.__blockButtonMouse = block
    if (w.__haptics) w.__haptics.length = 0
    w.__btnMouseCounts = { mousedown: 0, mouseup: 0, click: 0 }
    w.__headerClicks = 0
    w._mindbox_event = undefined
  }, blockButtonMouse)
}

async function readCounters(page: Page) {
  return page.evaluate(() => {
    const w = window as unknown as {
      __haptics?: unknown[]
      __btnMouseCounts?: { mousedown: number; mouseup: number; click: number }
      __headerClicks?: number
      _mindbox_event?: { code?: unknown; isTrusted?: unknown } | null
    }
    return {
      haptics: [...(w.__haptics ?? [])],
      mouse: { ...(w.__btnMouseCounts ?? { mousedown: 0, mouseup: 0, click: 0 }) },
      headerClicks: w.__headerClicks ?? 0,
      mindboxEvent: w._mindbox_event ? { code: w._mindbox_event.code, isTrusted: w._mindbox_event.isTrusted } : null,
    }
  })
}

async function buttonPoint(page: Page, selector: string): Promise<{ x: number; y: number }> {
  const pt = await page.evaluate(sel => {
    const el = document.querySelector<HTMLElement>(sel)
    if (!el) return null
    const r = el.getBoundingClientRect()
    const visTop = Math.max(0, r.top)
    const visBottom = Math.min(window.innerHeight, r.bottom)
    return { x: Math.round((r.left + r.right) / 2), y: Math.round((visTop + visBottom) / 2) }
  }, selector)
  expect(pt, `${selector} visible`).not.toBeNull()
  return pt!
}

async function typeMindbox(page: Page, text: string) {
  const focused = await page.evaluate(() => document.activeElement?.id === 'textarea-mindbox')
  if (!focused) {
    await page.locator('.header .backdrop').first().tap()
    await expect(mindbox(page)).toBeFocused()
  }
  await mindbox(page).fill('')
  await page.keyboard.type(text)
  await expect(mindbox(page)).toHaveValue(text)
  await page.evaluate(() => {
    const w = window as unknown as { _scroller?: () => HTMLElement; _page_top?: () => number }
    const sc = w._scroller ? w._scroller() : document.body
    sc.scrollTo(0, w._page_top ? w._page_top() : 0)
  })
}

async function cdpTap(cdp: CDPSession, x: number, y: number, id = 1) {
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y, id }] })
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
}

async function closeCreatedEditor(page: Page) {
  const cancelBtn = page.locator('.container.editing .edit-menu .button.cancel').first()
  if ((await cancelBtn.count()) > 0) {
    await cancelBtn.click()
    await expect(page.locator('.container.editing')).toHaveCount(0, { timeout: 10_000 })
  }
}

async function countMatchingItems(page: Page, text: string): Promise<number> {
  return page.evaluate(
    want => ((window.__items ?? []) as unknown as { text?: string }[]).filter(it => it.text?.trim() === want).length,
    text,
  )
}

test('marked native shell: MindBox Clear and Create act on qualifying touch when mouse is lost, without double action', async ({
  browser,
}) => {
  await cleanupUserDocs(TOUCH_USER.uid)
  const db = firestore()
  await db.collection('items').doc('mt-tall-1').set({
    user: TOUCH_USER.uid,
    text: '#_pin #mt_tall\n<div style="height:1400px">tall</div>',
    time: Date.now(),
  })

  const marked = await openTouchPage(browser, true)
  let unmarked: Awaited<ReturnType<typeof openTouchPage>> | null = null
  try {
    const { page, cdp } = marked
    const clearSel = '.header .editor .buttons > .button.clear'
    const createSel = '.header .editor .buttons > .button.create'

    // A. Lost mouse delivery (mousedown/mouseup/click blocked before buttons): must fail on old page, pass with preview.
    await typeMindbox(page, 'clear blocked mouse')
    await resetCounters(page, true)
    const clearPt = await buttonPoint(page, clearSel)
    await cdpTap(cdp, clearPt.x, clearPt.y)
    await expect(mindbox(page), 'marked shell Clear acts on qualifying touch when mouse is blocked').toHaveValue('', {
      timeout: 3_000,
    })
    await expect(mindbox(page), 'Clear keeps focus on MindBox').toBeFocused()
    expect((await readCounters(page)).haptics, 'Clear blocked-mouse tap emits one light haptic').toEqual(['light'])
    await page.keyboard.press('ControlOrMeta+z')
    await expect(mindbox(page), 'one undo restores cleared MindBox text').toHaveValue('clear blocked mouse')
    await expect(mindbox(page), 'MindBox stays focused after undo').toBeFocused()

    await typeMindbox(page, 'created blocked mouse')
    await resetCounters(page, true)
    const createPt = await buttonPoint(page, createSel)
    await cdpTap(cdp, createPt.x, createPt.y)
    await expect
      .poll(() => countMatchingItems(page, 'created blocked mouse'), {
        message: 'marked shell Create creates one item on qualifying touch when mouse is blocked',
        timeout: 5_000,
      })
      .toBe(1)
    await expect(page.locator('.container.editing textarea').first(), 'Create moves focus to new item editor').toBeFocused()
    const createBlockedStats = await readCounters(page)
    expect(createBlockedStats.mindboxEvent, 'Create preserves trusted Enter semantics').toEqual({
      code: 'Enter',
      isTrusted: true,
    })
    expect(createBlockedStats.haptics, 'Create blocked-mouse tap emits one light haptic').toEqual(['light'])
    await closeCreatedEditor(page)

    // Create can still run commands when mouse is blocked.
    await typeMindbox(page, '/_haptics')
    await resetCounters(page, true)
    const cmdCreatePt = await buttonPoint(page, createSel)
    await cdpTap(cdp, cmdCreatePt.x, cmdCreatePt.y)
    await expect(page.locator('.background.visible .modal'), 'Create runs /_haptics command').toContainText('Haptics: on.')
    await page.keyboard.press('Escape')
    await expect(page.locator('.background.visible')).toHaveCount(0)

    // B. Normal unblocked touchscreen taps: single execution (no double Clear / double Create, no trailing mouse).
    await typeMindbox(page, 'clear normal tap')
    await resetCounters(page, false)
    const normClearPt = await buttonPoint(page, clearSel)
    await cdpTap(cdp, normClearPt.x, normClearPt.y)
    await expect(mindbox(page)).toHaveValue('')
    await expect(mindbox(page)).toBeFocused()
    const normClearStats = await readCounters(page)
    expect(normClearStats.haptics).toEqual(['light'])
    expect(normClearStats.mouse.mousedown, 'prevented touchend suppresses trailing mousedown on Clear').toBe(0)
    expect(normClearStats.mouse.click, 'no click reaches Clear after prevented touchend').toBe(0)
    expect(normClearStats.headerClicks, 'no click bubbles to header on Clear').toBe(0)
    await page.keyboard.press('ControlOrMeta+z')
    await expect(mindbox(page), 'single undo restores normal-tap Clear').toHaveValue('clear normal tap')

    await typeMindbox(page, 'created normal tap')
    await resetCounters(page, false)
    const normCreatePt = await buttonPoint(page, createSel)
    await cdpTap(cdp, normCreatePt.x, normCreatePt.y)
    await expect.poll(() => countMatchingItems(page, 'created normal tap')).toBe(1)
    await page.waitForTimeout(150)
    expect(await countMatchingItems(page, 'created normal tap'), 'normal Create tap does not double-create').toBe(1)
    const normCreateStats = await readCounters(page)
    expect(normCreateStats.mindboxEvent).toEqual({ code: 'Enter', isTrusted: true })
    expect(normCreateStats.haptics).toEqual(['light'])
    expect(normCreateStats.mouse.mousedown, 'prevented touchend suppresses trailing mousedown on Create').toBe(0)
    expect(normCreateStats.headerClicks).toBe(0)
    await closeCreatedEditor(page)

    // C. Rejected sequences (blocked mouse exposes any false touch activation).
    await typeMindbox(page, 'keep rejected')
    await resetCounters(page, true)
    const rejPt = await buttonPoint(page, clearSel)

    // Drag out (>= 8 px) and back to original point.
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: rejPt.x, y: rejPt.y, id: 1 }] })
    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchMove',
      touchPoints: [{ x: rejPt.x - 14, y: rejPt.y, id: 1 }],
    })
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: rejPt.x, y: rejPt.y, id: 1 }] })
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
    await expect(mindbox(page), 'drag out and back is rejected').toHaveValue('keep rejected')

    // Second contact lands and lifts elsewhere before first contact lifts.
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: rejPt.x, y: rejPt.y, id: 1 }] })
    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchStart',
      touchPoints: [
        { x: rejPt.x, y: rejPt.y, id: 1 },
        { x: 100, y: 400, id: 2 },
      ],
    })
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [{ x: rejPt.x, y: rejPt.y, id: 1 }] })
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
    await expect(mindbox(page), 'second contact elsewhere is rejected').toHaveValue('keep rejected')

    // Hold >= 500 ms.
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: rejPt.x, y: rejPt.y, id: 1 }] })
    await page.waitForTimeout(560)
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
    await expect(mindbox(page), 'hold >= 500 ms is rejected').toHaveValue('keep rejected')

    // Scroll during touch.
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: rejPt.x, y: rejPt.y, id: 1 }] })
    await page.evaluate(() => {
      const w = window as unknown as { _scroller?: () => HTMLElement; _page_top?: () => number }
      const sc = w._scroller ? w._scroller() : document.body
      sc.scrollTo(0, (w._page_top ? w._page_top() : 0) + 24)
    })
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
    await expect(mindbox(page), 'scroll during touch is rejected').toHaveValue('keep rejected')
    await page.evaluate(() => {
      const w = window as unknown as { _scroller?: () => HTMLElement; _page_top?: () => number }
      const sc = w._scroller ? w._scroller() : document.body
      sc.scrollTo(0, w._page_top ? w._page_top() : 0)
    })

    // Touch cancel.
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: rejPt.x, y: rejPt.y, id: 1 }] })
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchCancel', touchPoints: [] })
    await expect(mindbox(page), 'touchcancel is rejected').toHaveValue('keep rejected')

    // Non-cancelable touchend: does not act on touch, leaves mouse path alone.
    await page.evaluate(() => {
      const w = window as unknown as { __origCancelable?: PropertyDescriptor; __forceNonCancelable?: boolean }
      const desc = Object.getOwnPropertyDescriptor(Event.prototype, 'cancelable')!
      w.__origCancelable = desc
      w.__forceNonCancelable = true
      Object.defineProperty(Event.prototype, 'cancelable', {
        configurable: true,
        get() {
          if (w.__forceNonCancelable && this.type === 'touchend') return false
          return desc.get?.call(this) ?? false
        },
      })
    })
    try {
      await resetCounters(page, true)
      await cdpTap(cdp, rejPt.x, rejPt.y)
      await expect(mindbox(page), 'non-cancelable touchend does not act on touch').toHaveValue('keep rejected')
      await resetCounters(page, false)
      await cdpTap(cdp, rejPt.x, rejPt.y)
      await expect(mindbox(page), 'non-cancelable touchend falls back cleanly to mouse path').toHaveValue('')
      expect((await readCounters(page)).mouse.mousedown, 'mouse path ran once on non-cancelable end').toBe(1)
    } finally {
      await page.evaluate(() => {
        const w = window as unknown as { __origCancelable?: PropertyDescriptor; __forceNonCancelable?: boolean }
        w.__forceNonCancelable = false
        if (w.__origCancelable) Object.defineProperty(Event.prototype, 'cancelable', w.__origCancelable)
      })
    }

    // D. Real mouse, scripted mouse, click shielding, and unmarked page unchanged.
    await typeMindbox(page, 'clear by mouse')
    await resetCounters(page, false)
    const mouseClearPt = await buttonPoint(page, clearSel)
    await page.mouse.click(mouseClearPt.x, mouseClearPt.y)
    await expect(mindbox(page)).toHaveValue('')
    await expect(mindbox(page)).toBeFocused()
    expect((await readCounters(page)).headerClicks, 'click shielding stops header click on real mouse').toBe(0)
    await page.keyboard.press('ControlOrMeta+z')
    await expect(mindbox(page)).toHaveValue('clear by mouse')

    // Scripted mouse event still clears.
    await page.evaluate(sel => {
      document.querySelector<HTMLElement>(sel)?.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true }))
    }, clearSel)
    await expect(mindbox(page), 'scripted mousedown still clears').toHaveValue('')

    await typeMindbox(page, 'created by mouse')
    await resetCounters(page, false)
    const mouseCreatePt = await buttonPoint(page, createSel)
    await page.mouse.click(mouseCreatePt.x, mouseCreatePt.y)
    await expect.poll(() => countMatchingItems(page, 'created by mouse')).toBe(1)
    const mouseCreateStats = await readCounters(page)
    expect(mouseCreateStats.mindboxEvent).toEqual({ code: 'Enter', isTrusted: true })
    expect(mouseCreateStats.headerClicks).toBe(0)
    await closeCreatedEditor(page)

    // Unmarked page: touch preview stays inactive; normal mouse path works unchanged.
    unmarked = await openTouchPage(browser, false)
    await typeMindbox(unmarked.page, 'unmarked stay')
    await resetCounters(unmarked.page, true)
    const unmClearPt = await buttonPoint(unmarked.page, clearSel)
    await cdpTap(unmarked.cdp, unmClearPt.x, unmClearPt.y)
    await unmarked.page.waitForTimeout(150)
    await expect(mindbox(unmarked.page), 'unmarked page does not activate touch-end path when mouse is blocked').toHaveValue(
      'unmarked stay',
    )
    await resetCounters(unmarked.page, false)
    await cdpTap(unmarked.cdp, unmClearPt.x, unmClearPt.y)
    await expect(mindbox(unmarked.page), 'unmarked page still clears via mouse path').toHaveValue('')
    expect((await readCounters(unmarked.page)).mouse.mousedown).toBe(1)

    expect(marked.pageErrors, 'marked page errors').toEqual([])
    expect(unmarked.pageErrors, 'unmarked page errors').toEqual([])
  } finally {
    await marked.ctx.close().catch(() => {})
    if (unmarked) await unmarked.ctx.close().catch(() => {})
    await cleanupUserDocs(TOUCH_USER.uid)
  }
})
