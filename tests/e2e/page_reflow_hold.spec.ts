import { expect, test, type Browser, type Page } from '@playwright/test'
import { mindbox } from './editor_helpers.js'
import { SCROLLER_CHOOSER_ID } from '../../src/scroller_trial.js'
import { ADMIN, firestore, interceptMindItems, secretFor, signIn, waitForApp } from './helpers.js'

const ADMIN_SECRET = secretFor(ADMIN, 'page-reflow-hold-secret')
const IPHONE_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1'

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

async function focusMindboxNoClick(page: Page) {
  await page.evaluate(() => {
    const el = document.getElementById('textarea-mindbox') as HTMLTextAreaElement | null
    el?.focus({ preventScroll: true })
  })
  await expect(mindbox(page)).toBeFocused({ timeout: 5_000 })
}

async function blurActive(page: Page) {
  await page.evaluate(() => {
    ;(document.activeElement as HTMLElement | null)?.blur?.()
  })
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

async function waitAppliedQuery(page: Page, expectedTrimmed: string) {
  await expect
    .poll(
      () =>
        page.evaluate(() => ((window as unknown as { _mindboxApplied?: string })._mindboxApplied ?? '').trim()),
      { timeout: 15_000, message: `applied query equals ${JSON.stringify(expectedTrimmed)}` },
    )
    .toBe(expectedTrimmed)
}

async function enterPageMode(page: Page) {
  const chooser = page.locator(`#${SCROLLER_CHOOSER_ID}`)
  const refusal = page.locator('.background.visible .modal').filter({ hasText: '/_scroller:' })
  await expect(async () => {
    await focusMindboxNoClick(page)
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
}

async function openPhoneContext(browser: Browser) {
  const ctx = await browser.newContext({
    viewport: { width: 669, height: 931 },
    deviceScaleFactor: 2,
    hasTouch: true,
    userAgent: IPHONE_UA,
  })
  await ctx.addInitScript(() => Object.defineProperty(Navigator.prototype, 'platform', { get: () => 'iPhone' }))
  return ctx
}

const PROSE = 'The quick brown fox jumps over the lazy dog across many wrapped lines of realistic prose text. '.repeat(12)

async function seedTallPage(page: Page) {
  // Created oldest -> newest so #pdr_target sits immediately below the three pinned fillers
  // and #pdr_target_2 sits below #pdr_target. Fixed-height blocks inside the fillers keep
  // target distance and filler shrinks deterministic across Chromium and WebKit.
  const notes = [
    `#pdr_fill_1 #_pin\n\n<div style="height: 750px"></div>\n\n${PROSE}`,
    `#pdr_fill_2 #_pin\n\n<div style="height: 750px"></div>\n\n${PROSE}`,
    `#pdr_fill_3 #_pin\n\n<div style="height: 750px"></div>\n\n${PROSE}`,
    `#pdr_target_2\n\n${PROSE}`,
    `#pdr_target\n\n${PROSE}`,
  ]
  await page.evaluate(async texts => {
    for (const t of texts) {
      window._create(t)
      await new Promise(r => setTimeout(r, 15))
    }
  }, notes)
  await waitAllSaved(page)
}

test('width reflow withholds target scroll while editable is focused outside dialogs, preserves changed-query/explicit/dialog/unfocused/height-only paths, and keeps Body control', async ({
  browser,
  browserName,
}) => {
  const adminSnapshot = await snapshotAccount(ADMIN.uid)
  let settling = false
  const pageErrors: string[] = []
  const isAbort = makeWebKitAbortFilter(browserName, () => settling)
  const ctx = await openPhoneContext(browser)
  const page = await ctx.newPage()
  page.on('pageerror', err => void (!isAbort(err) && pageErrors.push(err.message)))

  const snap = () =>
    page.evaluate(() => {
      const scroller = window._scroller?.() ?? document.body
      const hdr = document.querySelector<HTMLElement>('.header')
      const target = document.querySelector<HTMLElement>('.column:not(.hidden) .super-container.target')
      const vh = window.visualViewport?.height ?? window.innerHeight
      const scrollTop = Math.round(scroller.scrollTop)
      const headerTop = hdr ? Math.round(hdr.offsetTop) : null
      const targetTop = target ? Math.round(target.offsetTop) : null
      const targetId = target?.id.startsWith('super-container-') ? target.id.slice('super-container-'.length) : null
      const targetInBand = targetTop !== null && targetTop >= scrollTop && targetTop <= scrollTop + vh - 200
      const active = document.activeElement as HTMLElement | null
      return {
        scrollTop,
        headerTop,
        targetTop,
        targetId,
        targetInBand,
        activeId: active?.id ?? null,
        clientWidth: document.documentElement.clientWidth,
        innerHeight: window.innerHeight,
        layouts: (window as unknown as { __layoutCount: number }).__layoutCount,
      }
    })

  const itemMover = (id: string) =>
    page.evaluate(itemId => {
      const list = window.__items as unknown as { id: string; mover?: boolean }[]
      return !!list.find(it => it.id === itemId)?.mover
    }, id)

  const scrollToHeader = async () => {
    await page.evaluate(() => {
      const hdr = document.querySelector<HTMLElement>('.header')
      if (hdr) window._scroll_to(hdr.offsetTop)
    })
    await waitFrames(page, 4)
  }

  const waitNoPendingLayout = async () => {
    await expect
      .poll(() => page.evaluate(() => !(window as unknown as { __layoutPending?: boolean }).__layoutPending), {
        timeout: 10_000,
      })
      .toBe(true)
  }

  // Fixed height (931 px) across width turns isolates scrolling from 85vh padding changes.
  let lastWidthAt = 0
  const resizeAndWaitReflow = async (width: number, height = 931) => {
    await waitNoPendingLayout()
    const before = await snap()
    expect(Math.abs(before.clientWidth - width), `resize changes width from ${before.clientWidth} to ${width}`).toBeGreaterThan(4)
    const startedAt = Date.now()
    await page.setViewportSize({ width, height })
    await expect
      .poll(() => page.evaluate(w => Math.abs(document.documentElement.clientWidth - w) <= 4, width), {
        timeout: 10_000,
        message: `clientWidth reached ${width}`,
      })
      .toBe(true)
    await expect
      .poll(() => page.evaluate(b => (window as unknown as { __layoutCount: number }).__layoutCount > b, before.layouts), {
        timeout: 10_000,
        message: `reflow layout ran at width ${width}`,
      })
      .toBe(true)
    lastWidthAt = Date.now()
    await waitFrames(page, 8)
    return startedAt
  }

  // Prime the route's visualViewport resize handler (250 ms checkLayout quiet guard) before
  // setViewportSize so a due 250 ms checkLayout tick cannot see the new clientWidth ahead of
  // the browser's own deferred visualViewport resize event.
  const primeResizeGuard = () =>
    page.evaluate(() => {
      const vv = window.visualViewport
      if (!vv) throw new Error('visualViewport unavailable')
      vv.dispatchEvent(new Event('resize'))
    })

  const resizeAndLayoutOnce = async (width: number, height = 931) => {
    await primeResizeGuard()
    await page.setViewportSize({ width, height })
    const box: { layouts: number | null } = { layouts: null }
    await expect
      .poll(
        async () => {
          box.layouts = await page.evaluate(targetWidth => {
            if (document.documentElement.clientWidth !== targetWidth) {
              window.visualViewport?.dispatchEvent(new Event('resize'))
              return null
            }
            ;(window as unknown as { __layout: () => void }).__layout()
            return (window as unknown as { __layoutCount: number }).__layoutCount
          }, width)
          return box.layouts !== null
        },
        { timeout: 5_000, intervals: [50], message: `clientWidth reached ${width}` },
      )
      .toBe(true)
    lastWidthAt = Date.now()
    return box.layouts!
  }

  const setFillerHeight = (fillId: string, px: number) =>
    page.evaluate(
      ([id, h]) => {
        const container = document.getElementById('super-container-' + id)!.querySelector('.container') as HTMLElement
        const block = container.querySelector('.item > .content div[style]') as HTMLElement
        block.style.height = `${h}px`
        const list = window.__items as unknown as { id: string; height: number }[]
        const rec = list.find(it => it.id === id)!
        rec.height = container.offsetHeight
        return rec.height
      },
      [fillId, px] as const,
    )

  const shrinkFillerAndLayout = async (fillId: string, tId: string, px: number, label: string) => {
    const res = await page.evaluate(
      ([fId, expectedTargetId, h]) => {
        const w = window as unknown as { __layoutCount: number; __layout: () => void }
        const list = window.__items as unknown as {
          id: string
          height: number
          target?: boolean
          lastVisible?: boolean
          column?: number
          pos?: number
          mover?: boolean
        }[]
        const container = document.getElementById('super-container-' + fId)?.querySelector<HTMLElement>('.container') ?? null
        const block = container?.querySelector<HTMLElement>('.item > .content div[style]') ?? null
        const fillRec = list.find(it => it.id === fId) ?? null
        const readTarget = () => {
          const rec = list.find(it => it.id === expectedTargetId) ?? null
          const shown = document.querySelector<HTMLElement>('.column:not(.hidden) .super-container.target')
          const shownId = shown?.id.startsWith('super-container-') ? shown.id.slice('super-container-'.length) : null
          return {
            exists: !!rec,
            id: rec?.id ?? null,
            shown: shownId === expectedTargetId && !!rec?.lastVisible && !!rec?.target,
            column: rec?.column ?? null,
            pos: rec?.pos ?? null,
            mover: !!rec?.mover,
          }
        }
        const layoutsBefore = w.__layoutCount
        const fillerMeasuredBefore = container ? container.offsetHeight : null
        const fillerStoredBefore = fillRec?.height ?? null
        const targetBefore = readTarget()
        if (container && block && fillRec) {
          block.style.height = `${h}px`
          fillRec.height = container.offsetHeight
          w.__layout()
        }
        const layoutsAfter = w.__layoutCount
        const fillerMeasuredAfter = container ? container.offsetHeight : null
        const fillerStoredAfter = fillRec?.height ?? null
        const targetAfter = readTarget()
        return {
          layoutsBefore,
          layoutsAfter,
          fillerMeasuredBefore,
          fillerMeasuredAfter,
          fillerStoredBefore,
          fillerStoredAfter,
          targetExistsBefore: targetBefore.exists,
          targetExistsAfter: targetAfter.exists,
          targetIdBefore: targetBefore.id,
          targetIdAfter: targetAfter.id,
          targetShownBefore: targetBefore.shown,
          targetShownAfter: targetAfter.shown,
          targetColumnBefore: targetBefore.column,
          targetColumnAfter: targetAfter.column,
          targetPosBefore: targetBefore.pos,
          targetPosAfter: targetAfter.pos,
          targetMoverBefore: targetBefore.mover,
          targetMoverAfter: targetAfter.mover,
        }
      },
      [fillId, tId, px] as const,
    )
    expect(res.layoutsAfter, `${label}: exactly one layout pass ran`).toBe(res.layoutsBefore + 1)
    expect(res.fillerMeasuredBefore, `${label}: filler measured height before shrink`).not.toBeNull()
    expect(res.fillerStoredBefore, `${label}: filler stored height before shrink`).not.toBeNull()
    expect(res.fillerMeasuredAfter, `${label}: filler measured height shrank`).toBeLessThan(res.fillerMeasuredBefore!)
    expect(res.fillerStoredAfter, `${label}: filler stored height matched measured height`).toBe(res.fillerMeasuredAfter)
    expect(res.fillerStoredAfter, `${label}: filler stored height shrank`).toBeLessThan(res.fillerStoredBefore!)
    expect(res.targetExistsBefore && res.targetExistsAfter, `${label}: target record exists before and after`).toBe(true)
    expect(res.targetIdBefore, `${label}: target id before shrink`).toBe(tId)
    expect(res.targetIdAfter, `${label}: same target id after shrink`).toBe(res.targetIdBefore)
    expect(res.targetShownBefore && res.targetShownAfter, `${label}: target shown before and after shrink`).toBe(true)
    expect(res.targetColumnBefore, `${label}: target column before shrink`).not.toBeNull()
    expect(res.targetColumnAfter, `${label}: target stayed in same column`).toBe(res.targetColumnBefore)
    expect(res.targetPosBefore, `${label}: target pos before shrink`).not.toBeNull()
    expect(res.targetPosAfter, `${label}: same shown target moved up`).toBeLessThan(res.targetPosBefore!)
    expect(res.targetMoverAfter, `${label}: filler shrink moved target`).toBe(true)
    return res
  }

  const recordScrollCalls = async (fn: () => Promise<unknown>): Promise<number[]> => {
    await page.evaluate(() => {
      const w = window as unknown as {
        __prhScrollCalls?: number[]
        __prhOrigScrollTo?: typeof window.scrollTo
        __prhOrigElemScrollTo?: typeof Element.prototype.scrollTo
      }
      w.__prhScrollCalls = []
      w.__prhOrigScrollTo = window.scrollTo.bind(window)
      w.__prhOrigElemScrollTo = Element.prototype.scrollTo
      window.scrollTo = ((...args: unknown[]) => {
        const y = typeof args[0] === 'object' && args[0] ? (args[0] as ScrollToOptions).top ?? -1 : (args[1] as number) ?? -1
        w.__prhScrollCalls!.push(Math.round(y))
        return (w.__prhOrigScrollTo as (...a: unknown[]) => void)(...args)
      }) as typeof window.scrollTo
      Element.prototype.scrollTo = function (this: Element, ...args: unknown[]) {
        if (this === document.documentElement || this === document.body) {
          const y = typeof args[0] === 'object' && args[0] ? (args[0] as ScrollToOptions).top ?? -1 : (args[1] as number) ?? -1
          w.__prhScrollCalls!.push(Math.round(y))
        }
        return (w.__prhOrigElemScrollTo as (...a: unknown[]) => void).apply(this, args)
      } as typeof Element.prototype.scrollTo
    })
    try {
      await fn()
    } finally {
      await page.evaluate(() => {
        const w = window as unknown as {
          __prhOrigScrollTo?: typeof window.scrollTo
          __prhOrigElemScrollTo?: typeof Element.prototype.scrollTo
        }
        if (w.__prhOrigScrollTo) window.scrollTo = w.__prhOrigScrollTo
        if (w.__prhOrigElemScrollTo) Element.prototype.scrollTo = w.__prhOrigElemScrollTo
      })
    }
    return page.evaluate(() => (window as unknown as { __prhScrollCalls?: number[] }).__prhScrollCalls ?? [])
  }

  const holdRAFs = () =>
    page.evaluate(() => {
      const w = window as unknown as {
        __realRAF?: typeof window.requestAnimationFrame
        __heldRAFs?: FrameRequestCallback[]
      }
      w.__realRAF = window.requestAnimationFrame.bind(window)
      w.__heldRAFs = []
      window.requestAnimationFrame = (cb: FrameRequestCallback) => {
        w.__heldRAFs!.push(cb)
        return w.__heldRAFs!.length
      }
    })

  const releaseRAFs = () =>
    page.evaluate(() => {
      const w = window as unknown as {
        __realRAF?: typeof window.requestAnimationFrame
        __heldRAFs?: FrameRequestCallback[]
      }
      if (w.__realRAF) {
        window.requestAnimationFrame = w.__realRAF
        const cbs = w.__heldRAFs?.splice(0) ?? []
        for (const cb of cbs) window.requestAnimationFrame(cb)
      }
    })

  const heldRAFCount = () =>
    page.evaluate(() => (window as unknown as { __heldRAFs?: FrameRequestCallback[] }).__heldRAFs?.length ?? 0)

  try {
    await prepareAdminPersonal(page, '/')
    await expect.poll(() => page.evaluate(() => window.__hiddenAuthoritative), { timeout: 30_000 }).toBe(true)
    await seedTallPage(page)

    const bodyTargetId = await page.evaluate(() => window._item('#pdr_target', true)?.id ?? '')
    expect(bodyTargetId).toBeTruthy()

    // Phase 1: Body-mode control — unfocused reader gets master's correction on width reflow.
    await focusMindboxNoClick(page)
    await mindbox(page).fill('#pdr_target')
    await waitAppliedQuery(page, '#pdr_target')
    await expect.poll(async () => (await snap()).targetId, { timeout: 10_000 }).toBe(bodyTargetId)
    await blurActive(page)
    await scrollToHeader()
    expect((await snap()).targetInBand, 'Body control premise: target out of band').toBe(false)
    await resizeAndWaitReflow(931, 931)
    await expect.poll(async () => (await snap()).targetInBand, { timeout: 5_000, message: 'Body blurred reader scrolls to target' }).toBe(true)
    await resizeAndWaitReflow(669, 931)

    // Enter Page mode (single sign-in reused for all Page-mode phases).
    settling = true
    await enterPageMode(page)
    settling = false
    await waitFrames(page, 6)
    await expect(page.locator('.loading.visible')).toBeHidden({ timeout: 15_000 })
    await waitNoPendingLayout()

    // Re-read saved Firestore IDs after enterPageMode reloaded the page.
    const targetId = await page.evaluate(() => window._item('#pdr_target', true)?.id ?? '')
    const target2Id = await page.evaluate(() => window._item('#pdr_target_2', true)?.id ?? '')
    const fill1Id = await page.evaluate(() => window._item('#pdr_fill_1', true)?.id ?? '')
    expect(targetId).toBeTruthy()
    expect(target2Id).toBeTruthy()
    expect(fill1Id).toBeTruthy()

    // Helper: leave lastScrolledTarget stamped to target2Id (!== targetId) with #pdr_target stationary
    // outside any width window, so a later filler shrink genuinely sets moved=true on #pdr_target.
    const selectStationaryTargetWithUnstampedId = async () => {
      const waitMs = 2150 - (Date.now() - lastWidthAt)
      if (waitMs > 0) await page.waitForTimeout(waitMs)
      await focusMindboxNoClick(page)
      await mindbox(page).fill('#pdr_target_2')
      await waitAppliedQuery(page, '#pdr_target_2')
      await expect.poll(async () => {
        const s = await snap()
        return s.targetId === target2Id && s.targetInBand
      }, { timeout: 10_000 }).toBe(true)
      await mindbox(page).fill('')
      await waitAppliedQuery(page, '')
      // Soft-touch #pdr_target while target===null so it ranks right below the pinned fillers
      // ahead of the just-selected #pdr_target_2 without touching lastScrolledTarget (target2Id).
      await page.evaluate(() => (window._item('#pdr_target', true) as unknown as { touch: (s: boolean) => void }).touch(false))
      await waitFrames(page, 4)
      await scrollToHeader()
      await focusMindboxNoClick(page)
      await mindbox(page).fill(' ')
      await waitFrames(page, 4)
      // Reveal #pdr_target below the tall pinned fillers so lastVisible=true and lastPos are stamped
      // while target===null (leaving lastScrolledTarget === target2Id !== targetId).
      if (!(await page.evaluate(id => !!document.querySelector(`.column:not(.hidden) #super-container-${id}`), targetId))) {
        await page.locator('.toggle.show').first().click()
      }
      await expect
        .poll(() => page.evaluate(id => !!document.querySelector(`.column:not(.hidden) #super-container-${id}`), targetId), {
          timeout: 10_000,
        })
        .toBe(true)
      await page.evaluate(() => (window as unknown as { __layout: () => void }).__layout())
      await waitFrames(page, 4)
      await scrollToHeader()
      await focusMindboxNoClick(page)
      await mindbox(page).fill('#pdr_target')
      await waitAppliedQuery(page, '#pdr_target')
      await expect.poll(async () => (await snap()).targetId, { timeout: 10_000 }).toBe(targetId)
      await waitFrames(page, 6)
      const s = await snap()
      expect(await itemMover(targetId), 'stationary premise: #pdr_target had mover=false on select').toBe(false)
      expect(s.targetInBand, 'stationary premise: distant target stayed out of band').toBe(false)
      expect(Math.abs(s.scrollTop - s.headerTop!), 'stationary premise: stayed at header').toBeLessThanOrEqual(4)
    }

    // Phase 2: Page-mode unfocused control — blurred reader gets master's correction.
    await focusMindboxNoClick(page)
    await mindbox(page).fill('#pdr_target')
    await waitAppliedQuery(page, '#pdr_target')
    await expect.poll(async () => (await snap()).targetId, { timeout: 10_000 }).toBe(targetId)
    await blurActive(page)
    await scrollToHeader()
    expect((await snap()).targetInBand, 'Page unfocused premise: target out of band').toBe(false)
    await resizeAndWaitReflow(931, 931)
    await expect.poll(async () => (await snap()).targetInBand, { timeout: 5_000, message: 'Page blurred reader scrolls to target' }).toBe(true)

    // Phase 3: Focused width pass with a distant target (fixed height) — withheld, focus survives, zero scrollTo.
    await scrollToHeader()
    await focusMindboxNoClick(page)
    const p3Before = await snap()
    expect(p3Before.activeId, 'Phase 3 premise: MindBox focused').toBe('textarea-mindbox')
    expect(p3Before.targetInBand, 'Phase 3 premise: distant target out of band').toBe(false)
    const p3Calls = await recordScrollCalls(() => resizeAndWaitReflow(669, 931))
    const p3After = await snap()
    expect(p3After.activeId, 'Phase 3: MindBox focus survives width turn').toBe('textarea-mindbox')
    expect(p3After.targetInBand, 'Phase 3: distant target scroll withheld').toBe(false)
    expect(p3Calls, 'Phase 3: zero programmatic scrollTo calls').toEqual([])
    expect(Math.abs(p3After.scrollTop - p3Before.headerTop!), 'Phase 3: scrollTop stayed at header').toBeLessThanOrEqual(4)

    // Phase 4: Focused at dispatch, then blurred before flush — still withheld (pins dispatch-time half).
    await scrollToHeader()
    await focusMindboxNoClick(page)
    const p4Before = await snap()
    expect(p4Before.activeId, 'Phase 4 premise: MindBox focused at dispatch').toBe('textarea-mindbox')
    expect(p4Before.targetInBand, 'Phase 4 premise: target out of band').toBe(false)
    await holdRAFs()
    try {
      await page.setViewportSize({ width: 931, height: 931 })
      await expect.poll(() => page.evaluate(() => document.documentElement.clientWidth), { timeout: 5_000 }).toBe(931)
      await page.evaluate(() => (window as unknown as { __layout: () => void }).__layout())
      lastWidthAt = Date.now()
      await expect.poll(heldRAFCount, { timeout: 5_000, message: 'Phase 4 premise: target scroll queued while focused' }).toBeGreaterThan(0)
      await blurActive(page)
      expect((await snap()).activeId, 'Phase 4 premise: blurred before flush').not.toBe('textarea-mindbox')
    } finally {
      await releaseRAFs()
    }
    await waitFrames(page, 10)
    const p4After = await snap()
    expect(p4After.targetInBand, 'Phase 4: focused at dispatch then blurred before flush stays withheld').toBe(false)
    expect(Math.abs(p4After.scrollTop - p4Before.headerTop!), 'Phase 4: stayed at header after blur before flush').toBeLessThanOrEqual(4)

    // Phase 5a: Held old-width filler move (unchanged query, unstamped ID -> genuine moved=true),
    // width layout and focus arrive before flush — withheld at flush (pins flush-time half).
    await selectStationaryTargetWithUnstampedId()
    await blurActive(page)
    const p5aBefore = await snap()
    expect(p5aBefore.clientWidth, 'Phase 5a premise: starts at old width 931').toBe(931)
    expect(p5aBefore.activeId, 'Phase 5a premise: blurred at old-width dispatch').not.toBe('textarea-mindbox')
    await holdRAFs()
    try {
      const p5aShrink = await shrinkFillerAndLayout(fill1Id, targetId, 200, 'Phase 5a premise')
      expect(p5aShrink.layoutsAfter, 'Phase 5a premise: old-width filler shrink ran as next layout').toBe(p5aBefore.layouts + 1)
      await expect
        .poll(heldRAFCount, { timeout: 5_000, message: 'Phase 5a premise: genuine moved=true queued target scroll at old width' })
        .toBeGreaterThan(0)
      expect((await snap()).layouts, 'Phase 5a premise: old-width filler layout ran').toBe(p5aBefore.layouts + 1)
      await focusMindboxNoClick(page)
      const p5aWidthLayouts = await resizeAndLayoutOnce(669, 931)
      expect(p5aWidthLayouts, 'Phase 5a premise: intervening width layout ran before flush').toBe(p5aBefore.layouts + 2)
    } finally {
      await releaseRAFs()
    }
    await waitFrames(page, 10)
    const p5aAfter = await snap()
    expect(p5aAfter.activeId, 'Phase 5a: MindBox focus survives').toBe('textarea-mindbox')
    expect(p5aAfter.targetInBand, 'Phase 5a: held old-width unchanged filler move withheld once width + focus arrived').toBe(false)
    expect(Math.abs(p5aAfter.scrollTop - p5aBefore.headerTop!), 'Phase 5a: stayed at header').toBeLessThanOrEqual(4)
    await setFillerHeight(fill1Id, 750)
    await page.evaluate(() => (window as unknown as { __layout: () => void }).__layout())
    await waitFrames(page, 6)

    // Phase 5b (Order 2): Paired genuine changed query across the same turn — only navigation reaches target.
    await scrollToHeader()
    await focusMindboxNoClick(page)
    const p5b2Before = await snap()
    expect(p5b2Before.targetId, 'Phase 5b Order 2 premise: starts on #pdr_target').toBe(targetId)
    expect(p5b2Before.targetInBand, 'Phase 5b Order 2 premise: at header').toBe(false)
    await holdRAFs()
    try {
      await mindbox(page).fill('#pdr_target_2')
      await waitAppliedQuery(page, '#pdr_target_2')
      await expect.poll(heldRAFCount, { timeout: 5_000, message: 'Phase 5b Order 2 premise: changed-query scroll queued' }).toBeGreaterThan(0)
      expect((await snap()).layouts, 'Phase 5b Order 2 premise: query layout ran at old width').toBe(p5b2Before.layouts + 1)
      const p5b2WidthLayouts = await resizeAndLayoutOnce(931, 931)
      expect(p5b2WidthLayouts, 'Phase 5b Order 2 premise: width layout ran before query flush').toBe(p5b2Before.layouts + 2)
    } finally {
      await releaseRAFs()
    }
    await waitFrames(page, 10)
    const p5b2After = await snap()
    expect(p5b2After.targetId, 'Phase 5b Order 2: target is #pdr_target_2').toBe(target2Id)
    expect(p5b2After.targetInBand, 'Phase 5b Order 2: changed query reaches target across width turn').toBe(true)
    expect(p5b2After.activeId, 'Phase 5b Order 2: MindBox focus survives').toBe('textarea-mindbox')

    // Phase 5b (Order 1): Genuine changed query applied on the VERY FIRST layout at the new width.
    // Hold the 500 ms MindBox debounce timer, prime checkLayout's 250 ms visualViewport resize guard
    // before resizing, then read the new width/pre-release count and release the held debounce in one
    // evaluation so onEditorChange itself runs the first layout at 669.
    await waitNoPendingLayout()
    await scrollToHeader()
    await focusMindboxNoClick(page)
    const p5b1Before = await snap()
    await page.evaluate(() => {
      const w = window as unknown as {
        __prhSetTimeout?: typeof window.setTimeout
        __prhClearTimeout?: typeof window.clearTimeout
        __prhHeldTimers?: { id: number; cb: (...a: unknown[]) => void; args: unknown[] }[]
        __prhFakeId?: number
        __prhO1Snap?: { layouts: number; width: number } | null
      }
      w.__prhSetTimeout = window.setTimeout.bind(window)
      w.__prhClearTimeout = window.clearTimeout.bind(window)
      w.__prhHeldTimers = []
      w.__prhFakeId = (w.__prhFakeId ?? 1 << 29)
      w.__prhO1Snap = null
      ;(window as unknown as Record<string, unknown>).setTimeout = (cb: (...a: unknown[]) => void, ms?: number, ...args: unknown[]) =>
        ms === 500
          ? (w.__prhHeldTimers!.push({ id: ++w.__prhFakeId!, cb, args }), w.__prhFakeId!)
          : w.__prhSetTimeout!(cb, ms, ...args)
      ;(window as unknown as Record<string, unknown>).clearTimeout = (id?: number) => {
        const idx = w.__prhHeldTimers!.findIndex(h => h.id === id)
        if (idx >= 0) w.__prhHeldTimers!.splice(idx, 1)
        else w.__prhClearTimeout!(id)
      }
    })
    const o1Box: { snap: { preLayouts: number; layouts: number; width: number } | null } = { snap: null }
    try {
      await mindbox(page).fill('#pdr_target')
      await expect
        .poll(() => page.evaluate(() => (window as unknown as { __prhHeldTimers?: unknown[] }).__prhHeldTimers?.length ?? 0), {
          timeout: 5_000,
          message: 'Phase 5b Order 1 premise: MindBox 500 ms debounce timer held',
        })
        .toBeGreaterThan(0)
      expect((await snap()).layouts, 'Phase 5b Order 1 premise: no layout ran before resize').toBe(p5b1Before.layouts)
      // Wait past the 500 ms debounce check before resizing so releasing the held callback runs onEditorChange immediately.
      await page.waitForTimeout(520)
      await primeResizeGuard()
      await page.setViewportSize({ width: 669, height: 931 })
      await expect
        .poll(
          async () => {
            o1Box.snap = await page.evaluate(() => {
              const width = document.documentElement.clientWidth
              if (width !== 669) {
                window.visualViewport?.dispatchEvent(new Event('resize'))
                return null
              }
              const w = window as unknown as {
                __prhSetTimeout?: typeof window.setTimeout
                __prhClearTimeout?: typeof window.clearTimeout
                __prhHeldTimers?: { cb: (...a: unknown[]) => void; args: unknown[] }[]
              }
              const preLayouts = (window as unknown as { __layoutCount: number }).__layoutCount
              if (w.__prhSetTimeout) window.setTimeout = w.__prhSetTimeout
              if (w.__prhClearTimeout) window.clearTimeout = w.__prhClearTimeout
              const late = w.__prhHeldTimers?.splice(0) ?? []
              for (const h of late) h.cb(...h.args)
              return {
                preLayouts,
                layouts: (window as unknown as { __layoutCount: number }).__layoutCount,
                width: document.documentElement.clientWidth,
              }
            })
            return o1Box.snap !== null
          },
          { timeout: 5_000, intervals: [50], message: 'Phase 5b Order 1 premise: clientWidth reached 669' },
        )
        .toBe(true)
      expect(o1Box.snap?.preLayouts, 'Phase 5b Order 1 premise: no resize layout ran before query').toBe(p5b1Before.layouts)
      lastWidthAt = Date.now()
      await waitAppliedQuery(page, '#pdr_target')
      await waitFrames(page, 8)
    } finally {
      await page.evaluate(() => {
        const w = window as unknown as {
          __prhSetTimeout?: typeof window.setTimeout
          __prhClearTimeout?: typeof window.clearTimeout
          __prhHeldTimers?: { cb: (...a: unknown[]) => void; args: unknown[] }[]
        }
        if (w.__prhSetTimeout) window.setTimeout = w.__prhSetTimeout
        if (w.__prhClearTimeout) window.clearTimeout = w.__prhClearTimeout
        const late = w.__prhHeldTimers?.splice(0) ?? []
        for (const h of late) h.cb(...h.args)
      })
    }
    expect(o1Box.snap?.width, 'Phase 5b Order 1 premise: query applied at new width 669').toBe(669)
    expect(o1Box.snap?.layouts, 'Phase 5b Order 1 premise: query triggered first layout at new width').toBe(p5b1Before.layouts + 1)
    const p5b1After = await snap()
    expect(p5b1After.targetId, 'Phase 5b Order 1: target is #pdr_target').toBe(targetId)
    expect(p5b1After.targetInBand, 'Phase 5b Order 1: changed query on first width layout reaches target').toBe(true)
    expect(p5b1After.activeId, 'Phase 5b Order 1: MindBox focus survives').toBe('textarea-mindbox')

    // Phase 6: Mover target AFTER position correction has stopped (reflowCorrecting()=false while
    // Date.now() - widthChangeTime < 2000) — still withheld (pins time-alone condition vs reflowCorrecting).
    await focusMindboxNoClick(page)
    await mindbox(page).fill('#pdr_fill_1')
    await waitAppliedQuery(page, '#pdr_fill_1')
    await expect.poll(async () => (await snap()).targetId, { timeout: 10_000 }).toBe(fill1Id)
    // Reveal #pdr_target below the pinned fillers while #pdr_fill_1 is target so lastVisible=true and lastPos are stamped.
    if (!(await page.evaluate(id => !!document.querySelector(`.column:not(.hidden) #super-container-${id}`), targetId))) {
      await page.locator('.toggle.show').first().click()
    }
    await expect
      .poll(() => page.evaluate(id => !!document.querySelector(`.column:not(.hidden) #super-container-${id}`), targetId), {
        timeout: 10_000,
      })
      .toBe(true)
    await page.evaluate(() => (window as unknown as { __layout: () => void }).__layout())
    await waitFrames(page, 4)
    await scrollToHeader()
    await focusMindboxNoClick(page)
    const p6HeaderTop = (await snap()).headerTop!
    const p6ReflowAt = Date.now()
    await page.setViewportSize({ width: 931, height: 931 })
    await expect.poll(() => page.evaluate(() => document.documentElement.clientWidth), { timeout: 5_000 }).toBe(931)
    await page.evaluate(() => (window as unknown as { __layout: () => void }).__layout())
    lastWidthAt = Date.now()
    await waitFrames(page, 4)
    // Run one settled pass at 931 after prose re-measures so #pdr_target's lastPos is already at its 931 height.
    await page.evaluate(() => (window as unknown as { __layout: () => void }).__layout())
    await waitFrames(page, 4)
    // Depart 200 px above headerTop (MindBox stays in view at y=200 so fill() does not scroll back)
    // so reflowCorrecting() becomes false while still inside 2000 ms.
    const p6Departed = p6HeaderTop - 200
    await page.evaluate(y => window._scroll_to(y), p6Departed)
    await waitFrames(page, 2)
    expect(Math.abs((await snap()).scrollTop - p6Departed), 'Phase 6 premise: departed from reflowScrollTop').toBeLessThanOrEqual(4)
    // Switch to stationary #pdr_target (fill_1 is #_pin, so order is unchanged -> mover=false,
    // reflowCorrecting()=false -> lastScrolledTarget stays fill1Id !== targetId).
    await mindbox(page).fill('#pdr_target')
    await waitAppliedQuery(page, '#pdr_target')
    await expect.poll(async () => (await snap()).targetId, { timeout: 10_000 }).toBe(targetId)
    expect(await itemMover(targetId), 'Phase 6 premise: stationary #pdr_target kept lastScrolledTarget unstamped').toBe(false)
    expect(Math.abs((await snap()).scrollTop - p6Departed), 'Phase 6 premise: still departed from reflowScrollTop before mover').toBeLessThanOrEqual(4)
    // Now shrink filler inside the same 2000 ms window so #pdr_target qualifies via moved=true while reflowCorrecting()=false.
    await shrinkFillerAndLayout(fill1Id, targetId, 200, 'Phase 6 premise')
    expect(Date.now() - p6ReflowAt, 'Phase 6 premise: mover layout ran inside 2000 ms window').toBeLessThan(2000)
    await waitFrames(page, 8)
    const p6After = await snap()
    expect(p6After.targetInBand, 'Phase 6: mover inside 2s window withheld even after position correction stopped').toBe(false)
    expect(Math.abs(p6After.scrollTop - p6Departed), 'Phase 6: stayed at departed scrollTop').toBeLessThanOrEqual(4)
    await setFillerHeight(fill1Id, 750)
    await page.evaluate(() => (window as unknown as { __layout: () => void }).__layout())
    await waitFrames(page, 6)

    // Phase 7a: Dialog input focused during width reflow — NOT withheld (pins dialog exclusion in browser).
    await scrollToHeader()
    await page.evaluate(() => {
      void (window as unknown as { _modal_prompt: (msg: string, def: string) => Promise<unknown> })._modal_prompt(
        'Dialog focus check',
        '',
      )
    })
    await expect(page.locator('#modal-input')).toBeFocused({ timeout: 5_000 })
    expect((await snap()).targetInBand, 'Phase 7a premise: target out of band with dialog input focused').toBe(false)
    await resizeAndWaitReflow(669, 931)
    await expect.poll(async () => (await snap()).targetInBand, { timeout: 5_000, message: 'Phase 7a: dialog input does not withhold target scroll' }).toBe(true)
    await page.evaluate(() => (window as unknown as { _modal_close: () => void })._modal_close())
    await expect(page.locator('.background.visible')).toBeHidden({ timeout: 5_000 })

    // Phase 7b: Explicit navigation (scrollToNewTarget via item.select()) inside 2 s window — NOT withheld.
    await scrollToHeader()
    await focusMindboxNoClick(page)
    const p7bStart = await resizeAndWaitReflow(931, 931)
    expect((await snap()).targetInBand, 'Phase 7b premise: width reflow withheld while MindBox focused').toBe(false)
    expect(Date.now() - p7bStart, 'Phase 7b premise: inside 2s window').toBeLessThan(2000)
    await page.evaluate(() => (window._item('#pdr_target', true) as unknown as { select: () => void }).select())
    await expect.poll(async () => (await snap()).targetInBand, { timeout: 5_000, message: 'Phase 7b: explicit navigation reaches target inside 2s window' }).toBe(true)

    // Phase 7c: Height-only resize starts no width window — focused filler move still scrolls to target.
    await selectStationaryTargetWithUnstampedId()
    expect(Date.now() - lastWidthAt, 'Phase 7c premise: outside previous width window').toBeGreaterThanOrEqual(2000)
    await focusMindboxNoClick(page)
    const p7cBeforeResize = await snap()
    expect(p7cBeforeResize.clientWidth, 'Phase 7c premise: starts at width 931').toBe(931)
    expect(
      await page.evaluate(() => ((window as unknown as { _mindboxApplied?: string })._mindboxApplied ?? '').trim()),
      'Phase 7c premise: query starts on #pdr_target',
    ).toBe('#pdr_target')
    const p7cHeightChangeAt = Date.now()
    await page.setViewportSize({ width: 931, height: 780 })
    await expect.poll(() => page.evaluate(() => window.innerHeight), { timeout: 5_000 }).toBe(780)
    await page.waitForTimeout(320)
    await page.evaluate(() => (window as unknown as { __layout: () => void }).__layout())
    await waitFrames(page, 4)
    const p7cBefore = await snap()
    expect(p7cBefore.clientWidth, 'Phase 7c premise: width unchanged after height-only resize').toBe(p7cBeforeResize.clientWidth)
    expect(
      await page.evaluate(() => ((window as unknown as { _mindboxApplied?: string })._mindboxApplied ?? '').trim()),
      'Phase 7c premise: query unchanged after height-only resize',
    ).toBe('#pdr_target')
    expect(p7cBefore.activeId, 'Phase 7c premise: MindBox still focused after height-only resize').toBe('textarea-mindbox')
    expect(p7cBefore.targetId, 'Phase 7c premise: target unchanged after height-only resize').toBe(targetId)
    expect(p7cBefore.targetInBand, 'Phase 7c premise: target still out of band after height-only resize').toBe(false)
    await shrinkFillerAndLayout(fill1Id, targetId, 200, 'Phase 7c premise')
    expect(Date.now() - p7cHeightChangeAt, 'Phase 7c premise: filler shrink ran within 2000 ms of height change').toBeLessThan(2000)
    let p7cAfter = p7cBefore
    let p7cMovedAt = 0
    await expect
      .poll(
        async () => {
          p7cAfter = await snap()
          p7cMovedAt = Date.now()
          return p7cAfter.targetId === targetId && p7cAfter.targetInBand && p7cAfter.scrollTop > p7cBefore.scrollTop
        },
        { timeout: 5_000, message: 'Phase 7c: height-only resize started no width window so mover scrolled to target' },
      )
      .toBe(true)
    expect(p7cMovedAt - p7cHeightChangeAt, 'Phase 7c: move happened within 2000 ms of height change').toBeLessThan(2000)
    expect(p7cAfter.targetId, 'Phase 7c: same target in band after height-only move').toBe(targetId)
    expect(p7cAfter.targetInBand, 'Phase 7c: target in band after flush').toBe(true)
    expect(p7cAfter.scrollTop, 'Phase 7c: scroll increased to bring target into band').toBeGreaterThan(p7cBefore.scrollTop)
  } finally {
    await ctx.close()
    await cleanupAccount(adminSnapshot)
  }
  expect(pageErrors, 'zero unexpected pageerrors').toEqual([])
})
