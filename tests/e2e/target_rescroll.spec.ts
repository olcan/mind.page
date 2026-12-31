import { expect, test, type Browser, type Page } from '@playwright/test'
import { focusMindbox, mindbox } from './editor_helpers.js'
import { ADMIN, firestore, install, interceptMindItems, secretFor, signIn, waitForApp } from './helpers.js'

const ADMIN_SECRET = secretFor(ADMIN, 'target-rescroll-secret')
const TARGET_LABEL = '#tr_parent/questions'
const PARENT_LABEL = '#tr_parent'
const PIN_LABEL = '#tr_pin'
const HELD_IMG_URL = 'https://e2e-held.invalid/pending.svg'
const TINY_SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10"/></svg>'

type AccountSnapshot = {
  uid: string
  userDoc: Record<string, unknown> | null
  itemIds: Set<string>
  instanceIds: Set<string>
}

type ItemRecord = {
  id: string
  height?: number
  layoutHeight?: number
  pos?: number
  rendered?: boolean
  editing?: boolean
  text?: string
  savedText?: string
  saving?: boolean
  saveTask?: unknown
  unackedWrites?: unknown[]
}

type ViewState = {
  scrollerMode: string | null
  scrollTop: number
  targetTop: number | null
  targetHeight: number | null
  targetHeadingRectTop: number | null
  targetLabel: string | null
  viewportHeight: number
  inBand: boolean
  topBlockText: string | null
  topBlockRectTop: number | null
  mainRowCount: number
  hideIndex: number
  targetIndex: number | null
  targetPos: number | null
  pinnedHeight: number | null
  pinnedLayoutHeight: number | null
  parentHeight: number | null
  parentLayoutHeight: number | null
  unrenderedVisible: number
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
          const list = window.__items as unknown as ItemRecord[]
          return (
            Array.isArray(list) &&
            list.every(it => it.text === it.savedText && !it.saving && !it.saveTask && !it.unackedWrites?.length)
          )
        }),
      { timeout: 30_000 },
    )
    .toBe(true)
}

async function waitAppReady(page: Page) {
  await waitForApp(page)
  await expect.poll(() => page.evaluate(() => window._server_confirmed), { timeout: 30_000 }).toBe(true)
  await expect.poll(() => page.evaluate(() => window.__hiddenAuthoritative), { timeout: 30_000 }).toBe(true)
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
  await waitAppReady(page)
}

async function enterPageMode(page: Page) {
  const chooser = page.locator('#scroller-trial-chooser')
  const refusal = page.locator('.background.visible .modal').filter({ hasText: '/_scroller:' })
  await expect(async () => {
    await focusMindbox(page)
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
  await waitAppReady(page)
  await expect.poll(() => page.evaluate(() => window._scroller_mode), { timeout: 15_000 }).toBe('page')
}

async function waitSettled(page: Page) {
  await page.evaluate(() => (window as unknown as { _update_dom?: () => Promise<void> })._update_dom?.())
  await expect
    .poll(
      () =>
        page.evaluate(() => {
          const w = window as unknown as { __layoutPending?: boolean; _history_update_pending?: boolean }
          return !w.__layoutPending && !w._history_update_pending
        }),
      { timeout: 15_000 },
    )
    .toBe(true)
}

function buildTallTargetText(label: string): string {
  const blocks: string[] = [label]
  for (let i = 1; i <= 45; i++) {
    const tag = `TR_BLOCK_${String(i).padStart(2, '0')}`
    blocks.push(
      `${tag} Long reading paragraph number ${i} inside the target item so the reader can scroll several screens down below the target header.`,
    )
  }
  return blocks.join('\n\n')
}

async function readView(page: Page): Promise<ViewState> {
  return page.evaluate(
    ([parentLabel, pinLabel]) => {
      const scroller = window._scroller?.() ?? document.body
      const target = document.querySelector<HTMLElement>('.column:not(.hidden) .super-container.target')
      const vh = window.visualViewport?.height ?? window.innerHeight
      const mainWidget = [...document.querySelectorAll<HTMLElement>('.todoer-widget')].find(
        w =>
          !w.closest('#cache-div') &&
          !(w as unknown as { _snoozed?: boolean })._snoozed &&
          !(w as unknown as { _delegated?: boolean })._delegated,
      )
      const mainRowCount = mainWidget ? mainWidget.querySelectorAll(':scope > .list > .list-item-container').length : 0
      const blocks = target ? [...target.querySelectorAll<HTMLElement>('.item > .content p')] : []
      let topBlockText: string | null = null
      let topBlockRectTop: number | null = null
      for (const p of blocks) {
        const r = p.getBoundingClientRect()
        if (r.bottom > 4 && r.top < vh) {
          const match = (p.textContent ?? '').match(/TR_BLOCK_\d+/)
          topBlockText = match ? match[0] : (p.textContent ?? '').trim().slice(0, 40)
          topBlockRectTop = Math.round(r.top)
          break
        }
      }
      const targetId = target?.id.startsWith('super-container-') ? target.id.slice('super-container-'.length) : null
      const items = window.__items as unknown as ItemRecord[]
      const targetIndex = targetId ? items.findIndex(it => it.id === targetId) : null
      const targetItem = targetIndex != null && targetIndex >= 0 ? items[targetIndex] : null
      const pinnedContainer = mainWidget?.closest<HTMLElement>('.super-container')
      const pinnedId = pinnedContainer?.id.startsWith('super-container-')
        ? pinnedContainer.id.slice('super-container-'.length)
        : (window._item(pinLabel, true)?.id ?? null)
      const pinnedItem = pinnedId ? items.find(it => it.id === pinnedId) : null
      const parentId = window._item(parentLabel, true)?.id ?? null
      const parentItem = parentId ? items.find(it => it.id === parentId) : null
      const scrollTop = Math.round(scroller.scrollTop)
      const targetTop = target ? Math.round(target.offsetTop) : null
      const targetLabelEl = target?.querySelector<HTMLElement>('mark.label') ?? null
      const targetLabel = targetLabelEl?.title?.toLowerCase() ?? null
      const targetHeadingRectTop = target ? Math.round(target.getBoundingClientRect().top) : null
      const inBand = targetTop != null && targetTop >= scroller.scrollTop && targetTop <= scroller.scrollTop + vh - 200
      const unrenderedVisible = items.slice(0, window.__hideIndex).filter(it => !it.rendered && !it.editing).length
      return {
        scrollerMode: window._scroller_mode ?? null,
        scrollTop,
        targetTop,
        targetHeight: target ? Math.round(target.offsetHeight) : null,
        targetHeadingRectTop,
        targetLabel,
        viewportHeight: Math.round(vh),
        inBand,
        topBlockText,
        topBlockRectTop,
        mainRowCount,
        hideIndex: window.__hideIndex,
        targetIndex,
        targetPos: targetItem?.pos ?? null,
        pinnedHeight: pinnedItem?.height ?? null,
        pinnedLayoutHeight: pinnedItem?.layoutHeight ?? null,
        parentHeight: parentItem?.height ?? null,
        parentLayoutHeight: parentItem?.layoutHeight ?? null,
        unrenderedVisible,
      }
    },
    [PARENT_LABEL, PIN_LABEL] as const,
  )
}

async function seedFoldedFixture(page: Page, mode: 'body' | 'page' = 'body') {
  await prepareAdminPersonal(page, '/')
  const targetText = buildTallTargetText(TARGET_LABEL)
  await page.evaluate(
    async ([pinLabel, parentLabel, targetLabel, tText]) => {
      window._create(`${pinLabel} #_pin\nPinned header spacer.`)
      await new Promise(r => setTimeout(r, 15))
      window._create(tText)
      await new Promise(r => setTimeout(r, 15))
      window._create(`${parentLabel}\nParent linking to ${targetLabel} for reading.`)
    },
    [PIN_LABEL, PARENT_LABEL, TARGET_LABEL, targetText] as const,
  )
  await waitAllSaved(page)
  if (mode === 'page') {
    await enterPageMode(page)
  } else {
    await page.reload()
    await waitAppReady(page)
  }
}

async function openFoldedTargetByTagClick(page: Page, expectedMode: 'body' | 'page' = 'body') {
  await focusMindbox(page)
  await mindbox(page).fill(PARENT_LABEL)
  await expect
    .poll(
      () => page.evaluate(() => ((window as unknown as { _mindboxApplied?: string })._mindboxApplied ?? '').trim().toLowerCase()),
      { timeout: 15_000 },
    )
    .toBe(PARENT_LABEL)
  await page.evaluate(() => {
    ;(document.activeElement as HTMLElement | null)?.blur?.()
  })
  await waitSettled(page)

  const preClick = await page.evaluate(
    ([parentLabel, targetLabel]) => {
      const items = window.__items as unknown as ItemRecord[]
      const targetId = window._item(targetLabel, true)?.id ?? null
      const parentId = window._item(parentLabel, true)?.id ?? null
      return {
        parentId,
        targetId,
        oldHideIndex: window.__hideIndex,
        targetIndex: targetId ? items.findIndex(it => it.id === targetId) : -1,
      }
    },
    [PARENT_LABEL, TARGET_LABEL] as const,
  )
  expect(preClick.parentId, 'parent item id').toBeTruthy()
  expect(preClick.targetIndex, `target folded past old hideIndex (${preClick.oldHideIndex}) before tag click`).toBeGreaterThanOrEqual(
    preClick.oldHideIndex,
  )

  const tagMark = page.locator(`.column:not(.hidden) #super-container-${preClick.parentId} mark[title="${TARGET_LABEL}"]`).first()
  await expect(tagMark, 'parent item tag mark visible before click').toBeVisible({ timeout: 15_000 })
  await tagMark.click()

  await expect
    .poll(
      () =>
        page.evaluate(() => ({
          applied: ((window as unknown as { _mindboxApplied?: string })._mindboxApplied ?? '').trim().toLowerCase(),
          targetLabel:
            (document.querySelector('.column:not(.hidden) .super-container.target mark.label') as HTMLElement | null)?.title?.toLowerCase() ??
            null,
        })),
      { timeout: 15_000 },
    )
    .toEqual({ applied: TARGET_LABEL, targetLabel: TARGET_LABEL })
  await waitSettled(page)

  const opened = await readView(page)
  expect(opened.scrollerMode, `${expectedMode} layout active`).toBe(expectedMode)
  expect(opened.targetIndex, `new shown rank (${opened.targetIndex}) crosses old cutoff (${preClick.oldHideIndex})`).toBeGreaterThanOrEqual(
    preClick.oldHideIndex,
  )
  expect(opened.targetIndex, `target shown (< ${opened.hideIndex}) after click`).toBeLessThan(opened.hideIndex)
  expect(opened.targetHeight ?? 0, 'target item taller than viewport').toBeGreaterThan(opened.viewportHeight * 2)
  return { preClick, opened }
}

async function wheelDownInsideTarget(page: Page, minPastTop = 900, waitHistorySettled = true) {
  const before = await page.evaluate(() => {
    const scroller = window._scroller?.() ?? document.body
    const target = document.querySelector<HTMLElement>('.column:not(.hidden) .super-container.target')
    return {
      seq: ((window as unknown as { _reader_scroll_seq?: number })._reader_scroll_seq ?? 0) as number,
      scrollTop: scroller.scrollTop,
      targetTop: target?.offsetTop ?? 0,
    }
  })
  await page.mouse.move(640, 400)
  for (let i = 0; i < 8; i++) {
    await page.mouse.wheel(0, 220)
    const curTop = await page.evaluate(() => (window._scroller?.() ?? document.body).scrollTop)
    if (curTop >= before.targetTop + minPastTop) break
  }
  await expect
    .poll(() => page.evaluate(() => ((window as unknown as { _reader_scroll_seq?: number })._reader_scroll_seq ?? 0) as number), {
      message: 'wheel bumped readerScrollSeq',
      timeout: 10_000,
    })
    .toBeGreaterThan(before.seq)
  await expect
    .poll(() => page.evaluate(() => (window._scroller?.() ?? document.body).scrollTop), {
      message: `wheel moved root past targetTop + ${minPastTop}`,
      timeout: 10_000,
    })
    .toBeGreaterThanOrEqual(before.targetTop + minPastTop)
  if (waitHistorySettled) await waitSettled(page)
}

async function growParentAndMeasure(page: Page, addPx: number, tag: string) {
  const heightBefore = (await readView(page)).parentHeight ?? 0
  await page.evaluate(
    ([parentLabel, px, marker]) => {
      const parent = window._item(parentLabel, true)
      if (!parent) throw new Error(`missing ${parentLabel}`)
      parent.write(`${parent.text}\n\n<div style="height:${px}px">${marker}</div>`, '')
    },
    [PARENT_LABEL, addPx, tag] as const,
  )
  await expect
    .poll(() => readView(page).then(s => s.parentHeight ?? 0), {
      message: `parent measured height grew by ~${addPx} px (${tag})`,
      timeout: 15_000,
    })
    .toBeGreaterThanOrEqual(heightBefore + addPx - 20)
}

async function layoutAndFlush(page: Page) {
  await page.evaluate(() => (window as unknown as { __layout?: () => void }).__layout?.())
  await page.evaluate(() => (window as unknown as { _update_dom?: () => Promise<void> })._update_dom?.())
  await waitSettled(page)
}

async function attachHeldImageRoute(page: Page) {
  let release!: () => void
  const gate = new Promise<void>(resolve => {
    release = resolve
  })
  await page.route(`${HELD_IMG_URL}*`, async route => {
    await gate
    await route.fulfill({ status: 200, contentType: 'image/svg+xml', headers: { 'Cache-Control': 'no-store' }, body: TINY_SVG })
  })
  return { release }
}

async function markPinUnrendered(page: Page, ver: number) {
  await page.evaluate(
    ([pinLabel, url, v]) => {
      const pin = window._item(pinLabel, true)
      if (!pin) throw new Error(`missing ${pinLabel}`)
      pin.write(`${pinLabel} #_pin\nPinned spacer.\n\n<img src="${url}?v=${v}" width="10" height="10" alt="">`, '')
    },
    [PIN_LABEL, HELD_IMG_URL, ver] as const,
  )
  await expect
    .poll(() => readView(page).then(s => s.unrenderedVisible), {
      message: 'pinned item held unrendered so renderingVisibleItems becomes true',
      timeout: 15_000,
    })
    .toBeGreaterThan(0)
}

async function clearPinUnrendered(page: Page) {
  await page.evaluate(pinLabel => {
    const pin = window._item(pinLabel, true)
    if (!pin) throw new Error(`missing ${pinLabel}`)
    pin.write(`${pinLabel} #_pin\nPinned header spacer.`, '')
  }, PIN_LABEL)
  await expect
    .poll(() => readView(page).then(s => s.unrenderedVisible), {
      message: 'pinned item returned to rendered state',
      timeout: 15_000,
    })
    .toBe(0)
  await layoutAndFlush(page)
}

test('Body: reply notice row in pinned todoer keeps reading position inside tall target', async ({ browser }) => {
  test.setTimeout(180_000)
  const adminSnapshot = await snapshotAccount(ADMIN.uid)
  const ctx1 = await browser.newContext({ viewport: { width: 1280, height: 800 } })
  const ctx2 = await browser.newContext({ viewport: { width: 1280, height: 800 } })
  const page1 = await ctx1.newPage()
  const page2 = await ctx2.newPage()
  page1.setDefaultTimeout(20_000)
  page2.setDefaultTimeout(20_000)
  const errors: string[] = []
  page1.on('pageerror', err => void errors.push(`p1: ${err.message}`))
  page2.on('pageerror', err => void errors.push(`p2: ${err.message}`))

  try {
    await prepareAdminPersonal(page1, '/')
    expect(await install(page1, 'todoer'), '/_install todoer').toBeNull()
    await waitAllSaved(page1)
    await page1.reload()
    await waitAppReady(page1)

    await page1.evaluate(() => (window._item('#todoer') as unknown as { eval: (s: string) => void }).eval('create_pinned_item()'))
    await expect.poll(() => page1.locator('.todoer-widget').count(), { timeout: 30_000 }).toBe(2)
    await waitAllSaved(page1)
    await expect
      .poll(
        () =>
          page1.evaluate(() => {
            const st = (window._item('#todoer') as unknown as { _global_store?: { rows_since?: number; bells_base?: unknown } })?._global_store
            return (st?.rows_since ?? 0) > 0 && !!st?.bells_base
          }),
        { timeout: 30_000 },
      )
      .toBe(true)

    const targetText = buildTallTargetText(TARGET_LABEL)
    await page1.evaluate(
      async ([parentLabel, targetLabel, tText]) => {
        window._create('#tr_todo_1\n#todo first standing todo item')
        await new Promise(r => setTimeout(r, 15))
        window._create('#tr_todo_2\n#todo second standing todo item')
        await new Promise(r => setTimeout(r, 15))
        window._create('#tr_chat/2 #_chat #_agent/vault\n<<user>> please check status')
        await new Promise(r => setTimeout(r, 15))
        window._create(tText)
        await new Promise(r => setTimeout(r, 15))
        window._create(`${parentLabel}\nParent linking to ${targetLabel} for reading.`)
      },
      [PARENT_LABEL, TARGET_LABEL, targetText] as const,
    )
    await waitAllSaved(page1)
    await page1.reload()
    await waitAppReady(page1)
    await expect.poll(() => readView(page1).then(s => s.mainRowCount), { message: 'standing todos drawn', timeout: 30_000 }).toBe(2)

    await prepareAdminPersonal(page2, '/')
    await expect.poll(() => page2.evaluate(lbl => !!window._item(lbl, true)?.saved_id, TARGET_LABEL), { timeout: 30_000 }).toBe(true)

    await page1.bringToFront()
    await openFoldedTargetByTagClick(page1, 'body')
    await wheelDownInsideTarget(page1, 900)

    const before = await readView(page1)
    expect(before.topBlockText, 'visible reading block before reply').toMatch(/^TR_BLOCK_\d+$/)
    expect(before.pinnedHeight, 'pinned todoer height before reply').not.toBeNull()
    expect(before.targetPos, 'targetPos before reply').not.toBeNull()

    const chatId = await page1.evaluate(() => window._item('#tr_chat/2', true)?.id ?? null)
    expect(chatId, 'chat item id on page1').toBeTruthy()
    await page2.evaluate(() => {
      const chat = window._item('#tr_chat/2', true)
      if (!chat) throw new Error('missing #tr_chat/2 on page2')
      chat.write(
        "#tr_chat/2 #_chat #_agent/vault\n<<user>> please check status\n<<agent('vault/default · run cd34ef56 · 1s')>>\n<!--inert-->\nReply published for chat 2.\n<!--/inert-->",
        '',
      )
    })
    await waitAllSaved(page2)

    await expect
      .poll(
        () =>
          page1.evaluate(
            ([id, beforePinnedHeight]) => {
              const mainWidget = [...document.querySelectorAll<HTMLElement>('.todoer-widget')].find(
                w =>
                  !w.closest('#cache-div') &&
                  !(w as unknown as { _snoozed?: boolean })._snoozed &&
                  !(w as unknown as { _delegated?: boolean })._delegated,
              )
              const rows = mainWidget ? mainWidget.querySelectorAll(':scope > .list > .list-item-container').length : 0
              const replyRow = mainWidget?.querySelector(
                `:scope > .list > .list-item-container[data-waits="reply"][data-id="${id}"]`,
              )
              const pinnedContainer = mainWidget?.closest<HTMLElement>('.super-container')
              const pinnedId = pinnedContainer?.id.startsWith('super-container-')
                ? pinnedContainer.id.slice('super-container-'.length)
                : null
              const items = window.__items as unknown as ItemRecord[]
              const pinnedHeight = pinnedId ? (items.find(it => it.id === pinnedId)?.height ?? 0) : 0
              return {
                rows,
                hasChatReplyRow: !!replyRow,
                grew: pinnedHeight > beforePinnedHeight,
              }
            },
            [chatId!, before.pinnedHeight!] as const,
          ),
        { message: 'reply row for #tr_chat/2 rendered in main widget and pinned height measured larger', timeout: 30_000 },
      )
      .toEqual({ rows: 3, hasChatReplyRow: true, grew: true })

    await layoutAndFlush(page1)

    const after = await readView(page1)
    expect(errors, 'no pageerrors').toEqual([])
    expect(after.pinnedHeight ?? 0, 'premise: pinned height grew').toBeGreaterThan(before.pinnedHeight!)
    expect(after.pinnedLayoutHeight, 'premise: layout used larger measured pinned height').toBe(after.pinnedHeight)
    expect(after.targetPos ?? 0, 'premise: target column position shifted down').toBeGreaterThan(before.targetPos!)

    expect(after.targetLabel, 'same highlighted target').toBe(TARGET_LABEL)
    expect(
      after.topBlockText,
      `top text stayed ${before.topBlockText} (before scrollTop=${before.scrollTop}, targetTop=${before.targetTop}; after scrollTop=${after.scrollTop}, targetTop=${after.targetTop})`,
    ).toBe(before.topBlockText)
    expect(
      Math.abs((after.topBlockRectTop ?? 0) - (before.topBlockRectTop ?? 0)),
      `near-constant viewport offset (${before.topBlockRectTop} -> ${after.topBlockRectTop})`,
    ).toBeLessThanOrEqual(15)
    expect(after.scrollTop, 'target heading stayed above viewport').toBeGreaterThan(after.targetTop! + 200)
  } finally {
    await ctx2.close().catch(() => {})
    await ctx1.close().catch(() => {})
    await cleanupAccount(adminSnapshot)
  }
})

async function withFixturePage(
  browser: Browser,
  mode: 'body' | 'page',
  fn: (page: Page, errors: string[]) => Promise<void>,
) {
  const adminSnapshot = await snapshotAccount(ADMIN.uid)
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } })
  const page = await ctx.newPage()
  page.setDefaultTimeout(20_000)
  const errors: string[] = []
  page.on('pageerror', err => void errors.push(err.message))
  try {
    await seedFoldedFixture(page, mode)
    await openFoldedTargetByTagClick(page, mode)
    await fn(page, errors)
    expect(errors, 'no pageerrors').toEqual([])
  } finally {
    await ctx.close().catch(() => {})
    await cleanupAccount(adminSnapshot)
  }
}

for (const mode of ['body', 'page'] as const) {
  test(`${mode === 'body' ? 'Body' : 'Page'}: fixed-width growth above tall target keeps heading above viewport`, async ({
    browser,
  }) => {
    test.setTimeout(180_000)
    await withFixturePage(browser, mode, async page => {
      await wheelDownInsideTarget(page, 900)
      const before = await readView(page)
      expect(before.targetPos, 'targetPos before growth').not.toBeNull()

      await growParentAndMeasure(page, 400, `grow-${mode}`)
      await layoutAndFlush(page)

      const after = await readView(page)
      expect(after.parentLayoutHeight, 'premise: layout used larger measured parent height').toBe(after.parentHeight)
      expect(after.targetPos ?? 0, 'premise: target moved down by ~400 px').toBeGreaterThanOrEqual(before.targetPos! + 350)
      expect(after.targetLabel, 'same highlighted target').toBe(TARGET_LABEL)
      expect(
        after.scrollTop,
        `[${mode}] heading stayed above viewport after 400 px growth (before scrollTop=${before.scrollTop}, targetTop=${before.targetTop}; after scrollTop=${after.scrollTop}, targetTop=${after.targetTop})`,
      ).toBeGreaterThan(after.targetTop! + 200)
      expect(after.targetHeadingRectTop ?? 0, `[${mode}] target heading rect stayed above viewport`).toBeLessThan(-200)
    })
  })
}

test('focused: wheel departure between layout dispatch and flush cancels pull', async ({ browser }) => {
  test.setTimeout(180_000)
  await withFixturePage(browser, 'body', async page => {
    const before = await readView(page)
    // Hold requestAnimationFrame BEFORE growing #tr_parent so neither write()'s onEditorChange
    // nor __layout() can flush update_dom() and stamp lastScrolledTarget before wheeling away.
    await page.evaluate(() => {
      const w = window as unknown as {
        __trOrigRaf?: typeof requestAnimationFrame
        __trRafQueue?: FrameRequestCallback[]
      }
      w.__trOrigRaf = window.requestAnimationFrame.bind(window)
      w.__trRafQueue = []
      window.requestAnimationFrame = (cb => {
        w.__trRafQueue!.push(cb)
        return w.__trRafQueue!.length
      }) as typeof requestAnimationFrame
    })
    try {
      await growParentAndMeasure(page, 250, 'dispatch-flush')
      const heldCount = await page.evaluate(
        () =>
          new Promise<number>(resolve => {
            const w = window as unknown as {
              __trRafQueue?: FrameRequestCallback[]
              __layout?: () => void
            }
            w.__layout?.()
            setTimeout(() => resolve(w.__trRafQueue?.length ?? 0), 0)
          }),
      )
      expect(heldCount, 'premise: layout queued update_dom() frame callback at dispatch').toBeGreaterThan(0)

      const dispatched = await readView(page)
      expect(dispatched.targetPos ?? 0, 'premise: targetPos shifted at dispatch').toBeGreaterThanOrEqual(before.targetPos! + 200)

      // Wheel away while update_dom() is still queued, then release the held frames.
      await wheelDownInsideTarget(page, 800, false)
      const beforeFlush = await readView(page)

      await page.evaluate(() => {
        const w = window as unknown as {
          __trOrigRaf?: typeof requestAnimationFrame
          __trRafQueue?: FrameRequestCallback[]
        }
        if (w.__trOrigRaf) {
          window.requestAnimationFrame = w.__trOrigRaf
          delete w.__trOrigRaf
        }
        const f1 = (w.__trRafQueue ?? []).splice(0)
        for (const cb of f1) cb(performance.now())
      })
      await waitSettled(page)

      const after = await readView(page)
      expect(after.targetLabel, 'same highlighted target after held flush').toBe(TARGET_LABEL)
      expect(after.targetTop, 'targetTop present after held flush').not.toBeNull()
      expect(
        after.scrollTop,
        `dispatch-to-flush wheel departure cancelled pull (beforeFlush=${beforeFlush.scrollTop}, after=${after.scrollTop}, targetTop=${after.targetTop})`,
      ).toBeGreaterThan(after.targetTop! + 200)
    } finally {
      await page.evaluate(() => {
        const w = window as unknown as { __trOrigRaf?: typeof requestAnimationFrame }
        if (w.__trOrigRaf) {
          window.requestAnimationFrame = w.__trOrigRaf
          delete w.__trOrigRaf
        }
      })
    }
  })
})

test('focused: already-stamped target during rendering does not pull after wheel departure', async ({ browser }) => {
  test.setTimeout(180_000)
  await withFixturePage(browser, 'body', async page => {
    const held = await attachHeldImageRoute(page)
    try {
      // Stamp lastScrolledTarget === target.id via a genuine mover before departing.
      await growParentAndMeasure(page, 120, 'stamp-target')
      await layoutAndFlush(page)

      await wheelDownInsideTarget(page, 900)

      // Control with renderingVisibleItems === false: already-stamped target stays put.
      const stampedBefore = await readView(page)
      await growParentAndMeasure(page, 220, 'stamped-quiet')
      await layoutAndFlush(page)
      const stampedQuiet = await readView(page)
      expect(stampedQuiet.targetLabel, 'premise: same highlighted target in quiet check').toBe(TARGET_LABEL)
      expect(stampedQuiet.targetTop, 'premise: targetTop present in quiet check').not.toBeNull()
      expect(stampedQuiet.targetPos ?? 0, 'premise: stamped quiet layout moved target').toBeGreaterThanOrEqual(stampedBefore.targetPos! + 180)
      expect(stampedQuiet.scrollTop, 'premise: stamped target without rendering stayed put').toBeGreaterThan(stampedQuiet.targetTop! + 200)

      // Hold #_pin unrendered (renderingVisibleItems === true) and grow above target again.
      await markPinUnrendered(page, 1)
      const renderBefore = await readView(page)
      await growParentAndMeasure(page, 220, 'stamped-rendering')
      await layoutAndFlush(page)

      const after = await readView(page)
      expect(after.targetLabel, 'same highlighted target after rendering pass').toBe(TARGET_LABEL)
      expect(after.targetTop, 'targetTop present after rendering pass').not.toBeNull()
      expect(after.unrenderedVisible, 'premise: visible item remained unrendered during pass').toBeGreaterThan(0)
      expect(after.targetPos ?? 0, 'premise: targetPos shifted during rendering pass').toBeGreaterThanOrEqual(renderBefore.targetPos! + 180)
      expect(
        after.scrollTop,
        `already-stamped target during rendering stayed above viewport (before=${renderBefore.scrollTop}, after=${after.scrollTop}, targetTop=${after.targetTop})`,
      ).toBeGreaterThan(after.targetTop! + 200)
    } finally {
      held.release()
    }
  })
})

test('focused control: nested wheel without root movement still allows genuine mover', async ({ browser }) => {
  test.setTimeout(180_000)
  await withFixturePage(browser, 'body', async page => {
    const box = await page.evaluate(() => {
      const content = document.querySelector<HTMLElement>('.column:not(.hidden) .super-container.target .item > .content')!
      const pre = document.createElement('pre')
      pre.id = 'tr-nested-wheel'
      pre.style.cssText =
        'position:absolute;top:0;right:0;width:220px;height:60px;overflow-y:auto;overscroll-behavior:contain;z-index:10;margin:0;padding:4px'
      pre.textContent = Array.from({ length: 24 }, (_, i) => `nested line ${i + 1}`).join('\n')
      content.style.position = 'relative'
      content.appendChild(pre)
      const r = pre.getBoundingClientRect()
      return {
        x: Math.round((r.left + r.right) / 2),
        y: Math.round((r.top + r.bottom) / 2),
        seq: ((window as unknown as { _reader_scroll_seq?: number })._reader_scroll_seq ?? 0) as number,
        rootTop: (window._scroller?.() ?? document.body).scrollTop,
      }
    })
    await page.mouse.move(box.x, box.y)
    await page.mouse.wheel(0, 120)
    await expect
      .poll(
        () =>
          page.evaluate(
            seqBefore => {
              const pre = document.getElementById('tr-nested-wheel')
              return (((window as unknown as { _reader_scroll_seq?: number })._reader_scroll_seq ?? 0) as number) > seqBefore && (pre?.scrollTop ?? 0) > 0
            },
            box.seq,
          ),
        { message: 'nested wheel scrolled <pre> and bumped readerScrollSeq', timeout: 5_000 },
      )
      .toBe(true)

    const rootAfterNested = await page.evaluate(() => {
      document.getElementById('tr-nested-wheel')?.remove()
      return (window._scroller?.() ?? document.body).scrollTop
    })
    expect(Math.abs(rootAfterNested - box.rootTop), 'premise: root scrollTop unchanged by nested wheel').toBeLessThanOrEqual(1)

    const before = await readView(page)
    await growParentAndMeasure(page, 850, 'nested-mover')
    await layoutAndFlush(page)

    const after = await readView(page)
    expect(after.targetPos ?? 0, 'premise: target pushed out of old band').toBeGreaterThanOrEqual(before.targetPos! + 800)
    expect(after.inBand, 'genuine mover still scrolled target back into band after nested wheel').toBe(true)
  })
})

test('focused control: re-jump via same-item select, Down fallback, and target 0 clears departure', async ({ browser }) => {
  test.setTimeout(180_000)
  await withFixturePage(browser, 'body', async page => {
    const held = await attachHeldImageRoute(page)
    try {
      // 1. Same-item selectItem clears departure (lastScrolledTarget still unset).
      await wheelDownInsideTarget(page, 900)
      await page.evaluate(lbl => {
        ;(window._item(lbl, true) as unknown as { select: () => void }).select()
      }, TARGET_LABEL)
      await expect.poll(() => readView(page).then(s => s.inBand), { message: 'same-item select returned to target', timeout: 10_000 }).toBe(true)
      await waitSettled(page)
      await growParentAndMeasure(page, 850, 'rejump-select')
      await layoutAndFlush(page)
      expect((await readView(page)).inBand, 'mover scrolls after same-item select reset').toBe(true)

      // 2. Two-modifier Down fallback clears departure and does not count its own landing as departure.
      await wheelDownInsideTarget(page, 900)
      await page.keyboard.press('Control+Meta+ArrowDown')
      await expect.poll(() => readView(page).then(s => s.inBand), { message: 'Down fallback returned to target', timeout: 10_000 }).toBe(true)
      await waitSettled(page)
      // Hold #tr_pin unrendered so moved === true via renderingVisibleItems even with lastScrolledTarget stamped.
      await markPinUnrendered(page, 2)
      await growParentAndMeasure(page, 850, 'rejump-down')
      await layoutAndFlush(page)
      expect((await readView(page)).inBand, 'mover scrolls after Down fallback reset').toBe(true)
      await clearPinUnrendered(page)

      // 3. Target 0 clears departure and does not count its own landing as departure.
      await wheelDownInsideTarget(page, 900)
      await page.evaluate(() => {
        ;(document.activeElement as HTMLElement | null)?.blur?.()
      })
      await page.keyboard.press('0')
      await expect.poll(() => readView(page).then(s => s.inBand), { message: 'target 0 returned to target', timeout: 10_000 }).toBe(true)
      await waitSettled(page)
      await markPinUnrendered(page, 3)
      await growParentAndMeasure(page, 850, 'rejump-zero')
      await layoutAndFlush(page)
      expect((await readView(page)).inBand, 'mover scrolls after target 0 reset').toBe(true)
    } finally {
      held.release()
    }
  })
})

test('focused control: growth followed by resize still runs width correction after departure', async ({ browser }) => {
  test.setTimeout(180_000)
  await withFixturePage(browser, 'body', async page => {
    await wheelDownInsideTarget(page, 900)

    const before = await readView(page)
    // Grow by 250 px (<= 300 px) so height is measured without triggering a pre-resize layout,
    // then change viewport width so moved && reflowCorrecting() hold simultaneously.
    await growParentAndMeasure(page, 250, 'mixed-width-mover')
    await page.setViewportSize({ width: 1180, height: 800 })
    await expect
      .poll(
        () =>
          readView(page).then(s => ({
            movedDown: (s.targetPos ?? 0) >= (before.targetPos ?? 0) + 200,
            inBand: s.inBand,
          })),
        { message: 'width reflow ran with mover and brought target into band', timeout: 15_000 },
      )
      .toEqual({ movedDown: true, inBand: true })
    await waitSettled(page)
  })
})
