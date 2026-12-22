import { expect, test, type Browser, type Page } from '@playwright/test'
import { mindbox } from './editor_helpers.js'
import { SCROLLER_CHOOSER_ID } from '../../src/scroller_trial.js'
import { ADMIN, firestore, interceptMindItems, secretFor, signIn, waitForApp } from './helpers.js'

const ADMIN_SECRET = secretFor(ADMIN, 'page-dialog-cover-secret')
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

const PROSE = 'The quick brown fox jumps over the lazy dog across many wrapped lines of realistic prose text. '.repeat(28)
const TALL_TARGET_LINES = Array.from({ length: 14 }, (_, i) => `Target item body paragraph ${i + 1}: ${'line content '.repeat(8)}`).join(
  '\n\n',
)

async function seedTallPage(page: Page) {
  // Created oldest -> newest so #pdr_target sits immediately below the pinned fillers at index 3
  // and #pdr_target_2 sits below #pdr_target (preventing end clamping on landscape turns).
  const notes = [
    `#pdr_fill_1 #_pin\n\n${PROSE}`,
    `#pdr_fill_2 #_pin\n\n${PROSE}`,
    `#pdr_fill_3 #_pin\n\n${PROSE}`,
    `#pdr_target_2\n\n${PROSE}`,
    `#pdr_target\n\n${TALL_TARGET_LINES}`,
  ]
  await page.evaluate(async texts => {
    for (const t of texts) {
      window._create(t)
      await new Promise(r => setTimeout(r, 15))
    }
  }, notes)
  await waitAllSaved(page)
}

test('Page mode dialog cover spans the glass across mocked visualViewport offsets, blocks page scroll, clamps on shrink and tall unstyled content, follows window-only scroll on focused prompts, and cleans up on close', async ({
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

  const setGap = (gap: number, top: number, dispatchEvents = true) =>
    page.evaluate(
      ([g, t, fire]) => {
        const v = window.visualViewport
        if (!v) return
        if (g === 0) {
          delete (v as unknown as { height?: number }).height
          delete (v as unknown as { offsetTop?: number }).offsetTop
        } else {
          Object.defineProperty(v, 'height', { configurable: true, get: () => window.innerHeight - g })
          Object.defineProperty(v, 'offsetTop', { configurable: true, get: () => g })
        }
        document.documentElement.scrollTop = t
        if (fire) {
          v.dispatchEvent(new Event('resize'))
          v.dispatchEvent(new Event('scroll'))
        }
      },
      [gap, top, dispatchEvents] as const,
    )

  const readCover = () =>
    page.evaluate(() => {
      const bg = document.querySelector<HTMLElement>('.background')
      const modal = bg?.querySelector<HTMLElement>('.modal')
      if (!bg || !modal) return null
      const bgStyle = getComputedStyle(bg)
      const bgRect = bg.getBoundingClientRect()
      const modalRect = modal.getBoundingClientRect()
      const hitLow = document.elementFromPoint(334, window.innerHeight - 70)
      return {
        visible: bg.classList.contains('visible'),
        position: bgStyle.position,
        visibility: bgStyle.visibility,
        touchAction: bgStyle.touchAction,
        inlineTop: bg.style.top,
        inlineHeight: bg.style.height,
        bgRect: {
          top: bgRect.top,
          left: bgRect.left,
          right: bgRect.right,
          bottom: bgRect.bottom,
          width: bgRect.width,
          height: bgRect.height,
        },
        modalRect: {
          top: modalRect.top,
          bottom: modalRect.bottom,
          height: modalRect.height,
        },
        modalCenterX: (modalRect.left + modalRect.right) / 2,
        modalCenterY: (modalRect.top + modalRect.bottom) / 2,
        vw: window.innerWidth,
        vh: window.innerHeight,
        scrollY: window.scrollY,
        scrollHeight: document.documentElement.scrollHeight,
        lowBandCovered: !!hitLow && (hitLow === bg || bg.contains(hitLow)),
      }
    })

  const wheelAndMeasure = async (x: number, y: number, dx: number, dy: number, innerSel?: string) => {
    const before = await page.evaluate(sel => {
      const el = sel ? document.querySelector<HTMLElement>(sel) : null
      return {
        pageY: window.scrollY,
        innerTop: el?.scrollTop ?? null,
        innerLeft: el?.scrollLeft ?? null,
      }
    }, innerSel ?? null)
    await page.mouse.move(x, y)
    await page.mouse.wheel(dx, dy)
    await waitFrames(page, 6)
    const after = await page.evaluate(sel => {
      const el = sel ? document.querySelector<HTMLElement>(sel) : null
      return {
        pageY: window.scrollY,
        innerTop: el?.scrollTop ?? null,
        innerLeft: el?.scrollLeft ?? null,
      }
    }, innerSel ?? null)
    return {
      pageDelta: Math.abs(after.pageY - before.pageY),
      before,
      after,
    }
  }

  const probeTouchDrag = (targetSel: string, x: number, yStart: number, yEnd: number) =>
    page.evaluate(
      ([sel, cx, y0, y1]) => {
        const el = document.querySelector<HTMLElement>(sel)
        if (!el) return false
        const dispatchTouch = (type: string, y: number) => {
          if (typeof Touch === 'function' && typeof TouchEvent === 'function') {
            try {
              const t = new Touch({
                identifier: 1,
                target: el,
                clientX: cx,
                clientY: y,
                pageX: cx,
                pageY: y + window.scrollY,
              })
              const ev = new TouchEvent(type, { bubbles: true, cancelable: true, touches: [t], changedTouches: [t] })
              el.dispatchEvent(ev)
              return ev.defaultPrevented
            } catch {
              // WebKit exposes Touch as a non-constructible interface; fall through to synthetic event
            }
          }
          const ev = new Event(type, { bubbles: true, cancelable: true })
          const list = [{ clientX: cx, clientY: y }]
          Object.defineProperty(ev, 'touches', { value: list })
          Object.defineProperty(ev, 'changedTouches', { value: list })
          el.dispatchEvent(ev)
          return ev.defaultPrevented
        }
        dispatchTouch('touchstart', y0)
        return dispatchTouch('touchmove', y1)
      },
      [targetSel, x, yStart, yEnd] as const,
    )

  try {
    await prepareAdminPersonal(page, '/')
    await expect.poll(() => page.evaluate(() => window.__hiddenAuthoritative), { timeout: 30_000 }).toBe(true)
    await seedTallPage(page)

    settling = true
    await enterPageMode(page)
    settling = false
    await waitFrames(page, 6)

    const naturalScrollHeight = await page.evaluate(() => document.documentElement.scrollHeight)
    expect(naturalScrollHeight, 'seeded page is taller than two viewports').toBeGreaterThan(2200)

    // 1. Open short dismissible dialog at offset 186 (bottom fifth)
    await setGap(186, 1200)
    await page.evaluate(() => {
      ;(window as unknown as { _modal: (msg: string, opts?: Record<string, unknown>) => unknown })._modal(
        'Page cover probe dialog',
      )
    })
    await expect(page.locator('.background.visible')).toBeVisible({ timeout: 5_000 })

    const checkAtOffset = async (label: string, expectedW = 669, expectedH = 931, maxExtent = naturalScrollHeight) => {
      await expect
        .poll(
          async () => {
            const c = await readCover()
            if (!c || !c.visible) return false
            return (
              Math.abs(c.bgRect.top) <= 2 &&
              Math.abs(c.bgRect.left) <= 2 &&
              Math.abs(c.bgRect.width - expectedW) <= 2 &&
              Math.abs(c.bgRect.height - expectedH) <= 2 &&
              c.lowBandCovered
            )
          },
          { message: `${label}: cover matches glass`, timeout: 5_000 },
        )
        .toBe(true)
      const c = (await readCover())!
      expect(c.position, 'page-mode dialog cover uses position:absolute').toBe('absolute')
      expect(Math.abs(c.bgRect.top), `${label}: cover top at 0`).toBeLessThanOrEqual(2)
      expect(Math.abs(c.bgRect.bottom - expectedH), `${label}: cover bottom at glass bottom`).toBeLessThanOrEqual(2)
      expect(Math.abs(c.bgRect.width - expectedW), `${label}: cover width equals viewport`).toBeLessThanOrEqual(2)
      expect(Math.abs(c.modalCenterX - expectedW / 2), `${label}: modal horizontally centred`).toBeLessThanOrEqual(4)
      expect(Math.abs(c.modalCenterY - expectedH / 2), `${label}: modal vertically centred on glass`).toBeLessThanOrEqual(4)
      expect(c.lowBandCovered, `${label}: bottom band covered by dialog backdrop`).toBe(true)
      expect(c.scrollHeight, `${label}: cover adds no scroll tail`).toBeLessThanOrEqual(maxExtent + 2)
      return c
    }

    await checkAtOffset('offset 186')

    // 2. Offset 469 (half glass): wheel + touch over backdrop AND over short modal do not scroll page
    await setGap(469, 1500)
    const at469 = await checkAtOffset('offset 469')
    expect(at469.touchAction, 'cover disables native touch panning on backdrop').toBe('none')

    const centerIsModal = await page.evaluate(() => {
      const m = document.querySelector<HTMLElement>('.background.visible .modal')
      const hit = document.elementFromPoint(334, 465)
      return !!m && !!hit && (hit === m || m.contains(hit))
    })
    expect(centerIsModal, 'short modal center point hits .modal').toBe(true)
    const wBackdropDown = await wheelAndMeasure(100, 860, 0, 300)
    const wBackdropUp = await wheelAndMeasure(100, 860, 0, -300)
    const wShortModalDown = await wheelAndMeasure(334, 465, 0, 300)
    const wShortModalUp = await wheelAndMeasure(334, 465, 0, -300)
    const tBackdrop = await probeTouchDrag('.background.visible', 120, 860, 700)
    console.log(
      `[scroll-guard ${browserName}] short: backdropWheelDown=${wBackdropDown.pageDelta} backdropWheelUp=${wBackdropUp.pageDelta} shortModalDown=${wShortModalDown.pageDelta} shortModalUp=${wShortModalUp.pageDelta} backdropTouchPrevented=${tBackdrop}`,
    )
    expect(
      wBackdropDown.pageDelta,
      'wheel down over open page-mode dialog cover does not scroll page',
    ).toBeLessThanOrEqual(1)
    expect(
      wBackdropUp.pageDelta,
      'wheel up over open page-mode dialog cover does not scroll page',
    ).toBeLessThanOrEqual(1)
    expect(wShortModalDown.pageDelta, 'wheel down over short non-overflowing modal does not scroll page').toBeLessThanOrEqual(1)
    expect(wShortModalUp.pageDelta, 'wheel up over short non-overflowing modal does not scroll page').toBeLessThanOrEqual(1)
    expect(tBackdrop, 'touch drag over open page-mode dialog cover is prevented').toBe(true)

    // 3. True silent displacement (no scroll, no events): drain queued task from setGap,
    // prove 14px displacement persists past macrotasks, then let a bounded late check restore it.
    await setGap(469, 1500, true)
    await page.evaluate(
      () => new Promise<void>(resolve => setTimeout(() => requestAnimationFrame(() => resolve()), 20)),
    )
    await checkAtOffset('before silent displacement')
    const displacedTop = await page.evaluate(
      () =>
        new Promise<number>(resolve => {
          const bg = document.querySelector<HTMLElement>('.background.visible')
          if (bg) bg.style.top = `${(parseFloat(bg.style.top) || 0) + 14}px`
          setTimeout(() => {
            const r = bg?.getBoundingClientRect()
            resolve(r ? r.top : NaN)
          }, 20)
        }),
    )
    expect(
      Math.abs(displacedTop - 14),
      'silent 14px displacement persists after queued task drain (before late check)',
    ).toBeLessThanOrEqual(2)
    await checkAtOffset('bounded late check restored silent 14px displacement')

    // Resize while open
    await page.setViewportSize({ width: 669, height: 844 })
    await checkAtOffset('resized to 844 while open', 669, 844)
    await page.setViewportSize({ width: 669, height: 931 })
    await checkAtOffset('restored to 931 while open', 669, 931)

    // 4. Offset 0 (unshifted frame)
    await setGap(0, 1000)
    await checkAtOffset('offset 0')

    // 5. Scroll-guard matrix across caller-capped modal, horizontal <pre>, .delete-list, .shortcuts-menu, .unsaved-items
    const openDialog = async (content: string, opts: Record<string, unknown> = {}) => {
      await page.evaluate(
        ([c, o]) => {
          ;(window as unknown as { _modal_close: () => void })._modal_close()
          ;(window as unknown as { _modal: (msg: string, opts?: Record<string, unknown>) => unknown })._modal(c, o)
        },
        [content, opts] as const,
      )
      await expect(page.locator('.background.visible .modal')).toBeVisible({ timeout: 5_000 })
      await setGap(469, 1200)
      await checkAtOffset('matrix dialog at offset 469')
    }

    const checkInnerBox = async (name: string, sel: string, checkHorizontal = false) => {
      const box = await page.evaluate(s => {
        const el = document.querySelector<HTMLElement>(s)
        if (!el) return null
        const r = el.getBoundingClientRect()
        return {
          x: Math.round((r.left + r.right) / 2),
          y: Math.round((r.top + r.bottom) / 2),
          canY: el.scrollHeight > el.clientHeight + 10,
          canX: el.scrollWidth > el.clientWidth + 10,
        }
      }, sel)
      expect(box?.canY, `${name}: overflows vertically`).toBe(true)
      // Outer top edge: wheel up at scrollTop=0 must not move page
      const wTopEdge = await wheelAndMeasure(box!.x, box!.y, 0, -240, sel)
      // Inner scroll down must move inner container without moving page
      const wInner = await wheelAndMeasure(box!.x, box!.y, 0, 180, sel)
      // Jump inner container to bottom edge and wheel further down: must not move page
      await page.evaluate(s => {
        const el = document.querySelector<HTMLElement>(s)
        if (el) el.scrollTop = el.scrollHeight
      }, sel)
      const wBotEdge = await wheelAndMeasure(box!.x, box!.y, 0, 240, sel)
      let wHorizDelta = 0
      let horizInnerDelta = 0
      if (checkHorizontal) {
        expect(box?.canX, `${name}: overflows horizontally`).toBe(true)
        const wHorizLeftEdge = await wheelAndMeasure(box!.x, box!.y, -180, 0, sel)
        const wHoriz = await wheelAndMeasure(box!.x, box!.y, 180, 0, sel)
        horizInnerDelta = (wHoriz.after.innerLeft ?? 0) - (wHoriz.before.innerLeft ?? 0)
        expect(horizInnerDelta, `${name}: horizontal wheel scrolls box`).toBeGreaterThan(0)
        wHorizDelta = Math.max(wHorizLeftEdge.pageDelta, wHoriz.pageDelta)
      }
      console.log(
        `[scroll-guard ${browserName}] ${name}: topEdgePageDelta=${wTopEdge.pageDelta} innerDelta=${(wInner.after.innerTop ?? 0) - (wInner.before.innerTop ?? 0)} innerPageDelta=${wInner.pageDelta} botEdgePageDelta=${wBotEdge.pageDelta} horizInnerDelta=${horizInnerDelta} horizPageDelta=${wHorizDelta}`,
      )
      expect(wTopEdge.pageDelta, `${name}: outer top-edge wheel does not scroll page`).toBeLessThanOrEqual(1)
      expect(wInner.after.innerTop ?? 0, `${name}: inner wheel scrolls box`).toBeGreaterThan(wInner.before.innerTop ?? 0)
      expect(wInner.pageDelta, `${name}: inner wheel does not scroll page`).toBeLessThanOrEqual(1)
      expect(wBotEdge.pageDelta, `${name}: outer bottom-edge wheel does not scroll page`).toBeLessThanOrEqual(1)
      expect(wHorizDelta, `${name}: horizontal wheel does not scroll page`).toBeLessThanOrEqual(1)
    }

    // 5a. Tighter caller cap preserved (max-height: 240px)
    const fortyLines = Array.from({ length: 40 }, (_, i) => `caller capped dialog line ${i + 1}`).join('\n')
    await openDialog(fortyLines, { cancel: 'Close', background: 'cancel', style: 'max-height: 240px; overflow-y: auto' })
    const capped = (await readCover())!
    expect(capped.modalRect.height, 'tighter caller max-height: 240px is preserved').toBeLessThanOrEqual(242)
    await checkInnerBox('caller-capped', '.background.visible .modal')

    // 5b. Horizontal + vertical <pre>
    const widePre =
      '```text\n' + Array.from({ length: 30 }, (_, i) => `line_${i + 1}_` + 'abcdefghij'.repeat(18)).join('\n') + '\n```'
    await openDialog(widePre, { cancel: 'Close', background: 'cancel' })
    await page.evaluate(() => {
      const pre = document.querySelector<HTMLElement>('.background.visible .modal pre')
      const code = pre?.querySelector<HTMLElement>('code')
      if (pre) {
        pre.style.whiteSpace = 'pre'
        pre.style.wordBreak = 'normal'
      }
      if (code) {
        code.style.whiteSpace = 'pre'
        code.style.wordBreak = 'normal'
      }
    })
    await checkInnerBox('horizontal-pre', '.background.visible .modal pre', true)

    // 5c. .delete-list inside flex modal (matching index.svelte:9868)
    const delRows = Array.from({ length: 50 }, (_, i) => `<div>delete row ${i + 1}</div>`).join('')
    await openDialog(`Delete items?\n\n<div class="delete-list">${delRows}</div>`, {
      cancel: 'Cancel',
      confirm: 'Delete',
      background: 'cancel',
      style: 'display: flex; flex-direction: column; max-height: calc(100vh - 20px); max-height: calc(100dvh - 20px)',
    })
    await checkInnerBox('delete-list', '.background.visible .modal .delete-list')

    // 5d. .shortcuts-menu (matching shortcuts.js:42)
    const scRows = Array.from({ length: 50 }, (_, i) => `<div>shortcut entry ${i + 1}</div>`).join('')
    await openDialog(`<div class="shortcuts-menu" style="text-align:left;max-height:70vh;overflow-y:auto">${scRows}</div>`, {
      cancel: 'Close',
      background: 'cancel',
    })
    await checkInnerBox('shortcuts-menu', '.background.visible .modal .shortcuts-menu')

    // 5e. .unsaved-items (matching unsaved_list.ts:67)
    const unsavedRows = Array.from({ length: 40 }, (_, i) => `<li>unsaved item ${i + 1}</li>`).join('')
    await openDialog(
      `Unsaved edits:<ul class="unsaved-items" style="text-align:left;margin:10px 0 0 0;padding-left:22px;max-height:40vh;overflow-y:auto">${unsavedRows}</ul>`,
      { cancel: 'Close', background: 'cancel' },
    )
    await checkInnerBox('unsaved-items', '.background.visible .modal .unsaved-items')

    // 6. B4: at page end, unstyled tall dialog with buttons + inner scroll to last button + underlying content shrinks while open
    await page.evaluate(() => {
      ;(window as unknown as { _modal_close: () => void })._modal_close()
      const col = document.querySelector<HTMLElement>('.column:not(.hidden)')
      if (col) {
        const tail = document.createElement('div')
        tail.id = 'pdr-tail-spacer'
        tail.style.height = '600px'
        col.appendChild(tail)
      }
    })
    const naturalWithTail = await page.evaluate(() => document.documentElement.scrollHeight)
    expect(naturalWithTail, 'tail spacer increased natural page height').toBeGreaterThanOrEqual(naturalScrollHeight + 550)

    await setGap(469, naturalWithTail - 931)
    const unstyledTallContent = Array.from(
      { length: 48 },
      (_, i) => `Unstyled tall dialog paragraph ${i + 1}: testing bounded default scrolling in Page mode.`,
    ).join('\n\n')
    await page.evaluate(content => {
      ;(window as unknown as { _modal: (msg: string, opts?: Record<string, unknown>) => unknown })._modal(content, {
        cancel: 'Cancel',
        confirm: 'Reach Bottom Button',
        background: 'cancel',
      })
    }, unstyledTallContent)
    await expect(page.locator('.background.visible .modal')).toBeVisible({ timeout: 5_000 })
    const b4Open = await checkAtOffset('B4 unstyled tall dialog at page end', 669, 931, naturalWithTail)
    expect(b4Open.modalRect.height, 'B4: unstyled tall modal is bounded to cover height').toBeLessThanOrEqual(932)
    await checkInnerBox('unstyled-tall', '.background.visible .modal')

    // Verify last button is reachable inside the modal after scrolling to its bottom
    const lastBtnInView = await page.evaluate(() => {
      const m = document.querySelector<HTMLElement>('.background.visible .modal')
      const btn = m?.querySelector<HTMLElement>('.button.confirm')
      const bg = document.querySelector<HTMLElement>('.background.visible')
      if (!m || !btn || !bg) return false
      m.scrollTop = m.scrollHeight
      const br = btn.getBoundingClientRect()
      const gr = bg.getBoundingClientRect()
      return br.height > 0 && br.top >= gr.top - 2 && br.bottom <= gr.bottom + 2
    })
    expect(lastBtnInView, 'B4: unstyled tall dialog last button reached by scrolling inside modal').toBe(true)

    // Shrink trailing page content by 600px while dialog stays open at the page end
    await page.evaluate(() => {
      const tail = document.getElementById('pdr-tail-spacer')
      if (tail) tail.style.height = '0px'
    })
    const expectedNaturalAfterShrink = naturalWithTail - 600
    await expect
      .poll(() => page.evaluate(() => document.documentElement.scrollHeight), {
        message: 'B4: cover re-clamps when trailing page content shrinks while open',
        timeout: 5_000,
      })
      .toBeLessThanOrEqual(expectedNaturalAfterShrink + 4)

    const liveAfterShrink = await page.evaluate(() => {
      const bg = document.querySelector<HTMLElement>('.background.visible')
      const hitBottom = document.elementFromPoint(334, window.innerHeight - 20)
      return {
        scrollHeight: document.documentElement.scrollHeight,
        bottomHitCovered: !!bg && !!hitBottom && (hitBottom === bg || bg.contains(hitBottom)),
      }
    })
    expect(liveAfterShrink.bottomHitCovered, 'B4: bottom hit test still covered after underlying shrink').toBe(true)

    // 7. Close dialog via cancel button or backdrop tap and verify live extent matched new natural extent
    await page.evaluate(() => {
      ;(window as unknown as { _modal_close: () => void })._modal_close()
      document.getElementById('pdr-tail-spacer')?.remove()
    })
    await expect(page.locator('.background.visible')).toBeHidden({ timeout: 5_000 })
    const naturalAfterClose = await page.evaluate(() => document.documentElement.scrollHeight)
    expect(
      Math.abs(liveAfterShrink.scrollHeight - naturalAfterClose),
      'B4: live document extent while open matched new natural extent after shrink',
    ).toBeLessThanOrEqual(4)

    // 8. B5: long-open focused prompt (past the last 1500ms late check) followed by a window-only
    // scroll that changes nothing of visualViewport: cover follows after motion settles, bottom
    // hit testing + tap still hit the backdrop, and the prompt input keeps focus.
    await setGap(0, 1000)
    await page.evaluate(() => {
      ;(window as unknown as { _modal: (msg: string, opts?: Record<string, unknown>) => unknown })._modal(
        'B5 long-open focused prompt',
        {
          input: 'keep focus',
          confirm: 'OK',
          cancel: 'Cancel',
          background: 'block',
        },
      )
    })
    const promptInput = page.locator('#modal-input')
    await expect(promptInput).toBeVisible({ timeout: 5_000 })
    await promptInput.focus()
    await expect(promptInput, 'B5: prompt input is focused').toBeFocused({ timeout: 5_000 })
    await checkAtOffset('B5 prompt opened at 1000')

    // Wait past the 1500ms final late check so no open/resize late timer remains pending.
    await page.waitForTimeout(1750)
    expect(
      await page.evaluate(() => document.activeElement?.id),
      'B5: prompt input stays focused past last late check',
    ).toBe('modal-input')

    // Scroll document 1000 -> 1150 -> 1300 with no visualViewport offset/height change or events.
    const b5Scroll = await page.evaluate(
      () =>
        new Promise<{
          winScrolls: number
          vvScrolls: number
          vvResizes: number
          scrollY: number
          vvOffsetTop: number | null
          vvHeight: number | null
        }>(resolve => {
          const w = window as unknown as {
            __b5InputBlurs?: number
            __b5BlurListener?: () => void
            _scroll_to: (top: number) => void
          }
          w.__b5InputBlurs = 0
          const inp = document.getElementById('modal-input')
          const onBlur = () => {
            w.__b5InputBlurs = (w.__b5InputBlurs ?? 0) + 1
          }
          w.__b5BlurListener = onBlur
          inp?.addEventListener('blur', onBlur)

          let winScrolls = 0
          let vvScrolls = 0
          let vvResizes = 0
          const vv = window.visualViewport
          const onWinScroll = () => {
            winScrolls++
          }
          const onVvScroll = () => {
            vvScrolls++
          }
          const onVvResize = () => {
            vvResizes++
          }
          window.addEventListener('scroll', onWinScroll, { passive: true })
          vv?.addEventListener('scroll', onVvScroll)
          vv?.addEventListener('resize', onVvResize)

          w._scroll_to(1150)
          setTimeout(() => {
            w._scroll_to(1300)
            requestAnimationFrame(() =>
              requestAnimationFrame(() => {
                window.removeEventListener('scroll', onWinScroll)
                vv?.removeEventListener('scroll', onVvScroll)
                vv?.removeEventListener('resize', onVvResize)
                resolve({
                  winScrolls,
                  vvScrolls,
                  vvResizes,
                  scrollY: Math.round(window.scrollY),
                  vvOffsetTop: vv ? Math.round(vv.offsetTop) : null,
                  vvHeight: vv ? Math.round(vv.height) : null,
                })
              }),
            )
          }, 40)
        }),
    )
    expect(b5Scroll.scrollY, 'B5: window._scroll_to moved scrollY to 1300').toBeGreaterThanOrEqual(1298)
    expect(b5Scroll.scrollY, 'B5: window._scroll_to moved scrollY to 1300 (upper bound)').toBeLessThanOrEqual(1302)
    expect(b5Scroll.winScrolls, 'B5: window scroll fired').toBeGreaterThan(0)
    expect(b5Scroll.vvScrolls, 'B5: visualViewport scroll did not fire').toBe(0)
    expect(b5Scroll.vvResizes, 'B5: visualViewport resize did not fire').toBe(0)
    expect(b5Scroll.vvOffsetTop, 'B5: visualViewport offsetTop unchanged').toBe(0)
    expect(b5Scroll.vvHeight, 'B5: visualViewport height unchanged').toBe(931)

    const b5Settled = await checkAtOffset('B5: focused prompt cover follows after window-only scroll settles')

    const b5After = await page.evaluate(() => {
      const w = window as unknown as {
        __b5InputBlurs?: number
        __b5BlurListener?: () => void
        __b5BgTaps?: number
        __b5BgTapListener?: (e: Event) => void
      }
      const inp = document.getElementById('modal-input')
      if (inp && w.__b5BlurListener) inp.removeEventListener('blur', w.__b5BlurListener)
      const bg = document.querySelector<HTMLElement>('.background.visible')
      const hitBottom = document.elementFromPoint(334, window.innerHeight - 20)
      const hitTap = document.elementFromPoint(334, 860)
      w.__b5BgTaps = 0
      const onTap = (e: Event) => {
        if (bg && (e.target === bg || (e.target instanceof Node && bg.contains(e.target)))) {
          w.__b5BgTaps = (w.__b5BgTaps ?? 0) + 1
        }
      }
      w.__b5BgTapListener = onTap
      bg?.addEventListener('click', onTap, true)
      return {
        activeId: document.activeElement?.id ?? '',
        inputBlurs: w.__b5InputBlurs ?? 0,
        bottomHitIsBackdrop: !!bg && hitBottom === bg,
        tapHitIsBackdrop: !!bg && hitTap === bg,
      }
    })
    console.log(
      `[B5 ${browserName}] winScrolls=${b5Scroll.winScrolls} vvScrolls=${b5Scroll.vvScrolls} scrollY=${b5Scroll.scrollY} bgTop=${Math.round(b5Settled.bgRect.top)} activeId=${b5After.activeId} inputBlurs=${b5After.inputBlurs} bottomHit=${b5After.bottomHitIsBackdrop} tapHit=${b5After.tapHitIsBackdrop}`,
    )
    expect(b5After.activeId, 'B5: prompt input retains focus after cover follows').toBe('modal-input')
    expect(b5After.inputBlurs, 'B5: prompt input did not blur across window scroll and cover placement').toBe(0)
    expect(b5After.bottomHitIsBackdrop, 'B5: bottom hit test hits dialog backdrop after scroll').toBe(true)
    expect(b5After.tapHitIsBackdrop, 'B5: bottom tap target hits dialog backdrop after scroll').toBe(true)

    await page.touchscreen.tap(334, 860)
    await waitFrames(page, 4)
    const b5TapState = await page.evaluate(() => {
      const w = window as unknown as {
        __b5BgTaps?: number
        __b5BgTapListener?: (e: Event) => void
      }
      const bg = document.querySelector<HTMLElement>('.background')
      if (bg && w.__b5BgTapListener) bg.removeEventListener('click', w.__b5BgTapListener, true)
      return {
        bgTaps: w.__b5BgTaps ?? 0,
        visible: !!document.querySelector('.background.visible'),
        editingCount: document.querySelectorAll('.container.editing').length,
      }
    })
    expect(b5TapState.bgTaps, 'B5: bottom tap delivered to dialog backdrop').toBeGreaterThanOrEqual(1)
    expect(b5TapState.visible, 'B5: blocking prompt stays open after bottom backdrop tap').toBe(true)
    expect(b5TapState.editingCount, 'B5: bottom tap did not open underlying item').toBe(0)

    await page.evaluate(() => {
      ;(window as unknown as { _modal_close: () => void })._modal_close()
    })
    await expect(page.locator('.background.visible')).toBeHidden({ timeout: 5_000 })

    // 9. Tap in the bottom band (860 px) closes a dismissible dialog without opening an underlying item
    await setGap(469, 1200)
    await page.evaluate(() => {
      ;(window as unknown as { _modal: (msg: string, opts?: Record<string, unknown>) => unknown })._modal(
        'Dismiss via bottom-band tap',
      )
    })
    await checkAtOffset('before bottom-band tap')
    await page.touchscreen.tap(334, 860)
    await expect(page.locator('.background.visible')).toBeHidden({ timeout: 5_000 })
    const afterClose = (await readCover())!
    expect(afterClose.visible, 'dialog hidden after bottom-band tap').toBe(false)
    expect(afterClose.position, 'closed cover returns to fixed').toBe('fixed')
    expect(afterClose.inlineTop, 'closed cover clears inline top').toBe('')
    expect(afterClose.inlineHeight, 'closed cover clears inline height').toBe('')
    expect(await page.evaluate(() => document.querySelectorAll('.container.editing').length), 'bottom-band tap did not open underlying item').toBe(0)

    // 10. Page scrolls freely again after dialog closes
    await setGap(0, 1000)
    const beforeFreeY = await page.evaluate(() => window.scrollY)
    await page.mouse.move(100, 400)
    await page.mouse.wheel(0, 300)
    await expect
      .poll(() => page.evaluate(() => window.scrollY), { message: 'page scrolls again after dialog closes', timeout: 5_000 })
      .toBeGreaterThan(beforeFreeY + 100)

    expect(pageErrors, 'no unexpected pageerrors').toEqual([])
  } finally {
    try {
      await ctx.close()
    } catch {}
    await cleanupAccount(adminSnapshot)
  }
})
